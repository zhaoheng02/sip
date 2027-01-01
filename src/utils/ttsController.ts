/**
 * [INPUT]: desktopFiles 提供本机路径或文件操作文案。depends on AudioPlayer and signal from "nsh", sipApi from ../api/client, unifiedSettings and sipSettings from ../store/appStore, ttsCatalog, and ttsText
 * [OUTPUT]: exports singleton sipTts (SipTtsController), TtsSessionMeta, TtsSessionActions, TtsSpan, isOfflineTtsEngine, buildWindowRange, and onBeforeTtsStart hook providing single-active-session coordination, offline stitched window playback across all offline models (local/system/macos/neutts/m5) with exact sentence spans, double-buffered preloaded AudioPlayer, sequential single-flight prefetching, 60ms span polling, window-local instant seeking, persistent cross-page session metadata/actions with detachCallbacks/attachCallbacks/updateSessionMeta, sleep timer, Now Playing hook, LRU caching, live rate adjustment, and lossless voice audition/preview
 * [POS]: Central TTS playback controller shared by BookReaderWorkspace, DeepReader, ArticleReader, and TtsVoicePopover
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { localFilePath, toFileUrl } from "./desktopFiles";
import { safeDisposeAudioPlayer } from "./safeAudioDispose";
import { compileSpeech, engineSupportsScripts, speechPlan } from "./speechPlan";
import { AudioPlayer, signal } from "nsh";
import { sipApi } from "../api/client";
import { sipSettings, unifiedSettings } from "../store/appStore";
import {
  SYSTEM_TTS_ENGINE,
  getRecentTtsChoices,
  persistRecentTtsChoices,
  prependRecentChoice,
  resolveActiveTtsProfile,
  systemVoices,
  ttsPreviewKey,
  type TtsProfile,
} from "./ttsCatalog";
import {
  detectDocumentIsEnglish,
  normalizeSpeechPronunciation,
  rememberTtsProgress,
} from "./ttsText";

export type TtsPlaybackState = "idle" | "loading" | "playing" | "paused" | "ended" | "error";

export interface TtsItem {
  text: string;
  cfi?: string;
  page?: number;
  id?: string;
}

export interface TtsOwnerCallbacks {
  onSegment?: (item: TtsItem, index: number) => void | Promise<void>;
  onProgress?: (ratio: number) => void;
  onClearHighlight?: () => void;
  onNeedNextSection?: () => void;
  hasNextSection?: () => boolean;
}

export interface TtsNowPlayingMeta {
  title: string;
  subtitle?: string;
}

export interface TtsSessionMeta {
  kind: "article" | "book" | "deep";
  title: string;
  subtitle?: string;
  cover?: string | null;
  articleId?: string;
  sourceKind?: string;
  articleVersion?: "original" | "rewrite" | "translation";
  readingSide?: boolean;
  readingBlocks?: number[];
  bookId?: string;
  episodeId?: string;
}

export interface TtsSessionActions {
  language?: {
    current: () => "orig" | "zh" | undefined;
    select: (side: "orig" | "zh") => void;
  };
  onLocate?: () => void;
  onReadFromHere?: () => void;
  onRestart?: () => void;
  spotlight?: () => boolean;
  onToggleSpotlight?: () => void;
  onProfileChange?: (profile: TtsProfile) => void;
  isViewingSource?: () => boolean;
}

export interface TtsStartOptions {
  ownerId: string;
  items: TtsItem[];
  index?: number;
  rate?: number;
  paused?: boolean;
  follow?: boolean;
  profile?: TtsProfile;
  progressKey?: string;
  fingerprint?: string;
  selectionOnly?: boolean;
  nowPlaying?: TtsNowPlayingMeta;
  meta?: TtsSessionMeta;
  actions?: TtsSessionActions;
  callbacks?: TtsOwnerCallbacks;
}

interface SavedPreviewSession {
  ownerId: string;
  items: TtsItem[];
  index: number;
  rate: number;
  profile: TtsProfile;
  wasRunning: boolean;
  progressKey?: string;
  fingerprint?: string;
  selectionOnly?: boolean;
  nowPlaying?: TtsNowPlayingMeta;
  meta?: TtsSessionMeta;
  actions?: TtsSessionActions;
  callbacks?: TtsOwnerCallbacks;
}

export interface TtsSpan {
  index: number;
  start: number;
  end: number;
}

interface TtsWindowEntry {
  url: string;
  seconds: number;
  spans: TtsSpan[];
}

interface ActiveWindowState {
  startIdx: number;
  endIdx: number;
  spans: TtsSpan[];
  profileKey: string;
}

interface PreloadedWindowState {
  gen: number;
  startIdx: number;
  endIdx: number;
  spans: TtsSpan[];
  url: string;
  profileKey: string;
  player: AudioPlayer;
}

const MAX_AUDIO_CACHE = 120;
const MAX_WINDOW_CACHE = 60;
const MAX_WINDOW_SENTENCES = 4;
const MAX_WINDOW_CHARS = 220;
const PREVIEW_OWNER_ID = "__tts_preview__";

export function isOfflineTtsEngine(engine: string): boolean {
  return (
    engine === "local" ||
    engine === "system" ||
    engine === "macos" ||
    engine === "neutts" ||
    engine === "m5"
  );
}

function resolveEffectiveEngineId(prof: TtsProfile): string {
  return prof.engine === "local" ? prof.model || "local" : prof.engine;
}

function isSystemProfile(prof: TtsProfile): boolean {
  return prof.engine === "macos" || prof.engine === "system";
}

export function buildWindowRange(
  list: ReadonlyArray<Pick<TtsItem, "text">>,
  startIdx: number,
  isFirstWindow: boolean,
  _offline = true,
  engineId?: string
): { startIdx: number; endIdx: number; texts: string[] } {
  if (!list[startIdx]) {
    return { startIdx, endIdx: startIdx - 1, texts: [] };
  }
  if (isFirstWindow) {
    return { startIdx, endIdx: startIdx, texts: [list[startIdx].text] };
  }
  const texts: string[] = [];
  let totalChars = 0;
  let endIdx = startIdx - 1;
  for (let i = startIdx; i < list.length && texts.length < MAX_WINDOW_SENTENCES; i++) {
    const t = list[i].text;
    if (engineId && engineId !== "system" && engineId !== "macos") {
      const compiled = compileSpeech(t, engineId);
      if (compiled.kind === "speak" && !engineSupportsScripts(engineId, compiled.scripts, compiled.spoken)) {
        if (texts.length === 0) {
          texts.push(t);
          endIdx = i;
        }
        break;
      }
    }
    const len = t.length;
    if (texts.length > 0 && totalChars + len > MAX_WINDOW_CHARS) break;
    texts.push(t);
    totalChars += len;
    endIdx = i;
  }
  return { startIdx, endIdx, texts };
}

const beforeStartListeners = new Set<(ownerId: string) => void>();

/**
 * Registers a listener invoked immediately before TTS starts or resumes audio playback.
 * Used by global media audio playback to enforce single-audio-source mutual exclusion without circular imports.
 */
export function onBeforeTtsStart(fn: (ownerId: string) => void): () => void {
  beforeStartListeners.add(fn);
  return () => {
    beforeStartListeners.delete(fn);
  };
}

function notifyBeforeTtsStart(ownerId: string): void {
  for (const fn of beforeStartListeners) {
    try {
      fn(ownerId);
    } catch {
      // ignore listener errors
    }
  }
}

const FIXED_RATE_TTS_ENGINES = new Set(["neutts", "m5", "deepseek", "qwen"]);

export function ttsSupportsSpeedAbove2(engine: string, model?: string): boolean {
  if (FIXED_RATE_TTS_ENGINES.has(engine)) return false;
  if (engine === "local" && (model === "pokka" || model === "pokka-full")) return false;
  return true;
}

export function splitTtsPlaybackRate(
  targetRate: number,
  engine: string,
  model?: string
): { synthRate: number; playRate: number } {
  const safe = Number.isFinite(targetRate)
    ? Number((Math.round(Math.max(0.5, Math.min(3.0, targetRate)) * 20) / 20).toFixed(2))
    : 1.0;
  if (!ttsSupportsSpeedAbove2(engine, model) || safe <= 2.0) {
    return {
      synthRate: 1.0,
      playRate: Math.max(0.5, Math.min(2.0, safe)),
    };
  }
  return {
    synthRate: 1.5,
    playRate: Math.min(2.0, Number((safe / 1.5).toFixed(4))),
  };
}

function initialRate(): number {
  const fromSip = Number(sipSettings().readRate);
  if (Number.isFinite(fromSip) && fromSip >= 0.5 && fromSip <= 3) {
    return Number((Math.round(fromSip * 20) / 20).toFixed(2));
  }
  const fromSub = Number((unifiedSettings()?.subcast as Record<string, unknown> | undefined)?.ttsRate);
  if (Number.isFinite(fromSub) && fromSub >= 0.5 && fromSub <= 3) {
    return Number((Math.round(fromSub * 20) / 20).toFixed(2));
  }
  return 1.0;
}

export class SipTtsController {
  readonly ownerId = signal<string | null>(null);
  readonly state = signal<TtsPlaybackState>("idle");
  readonly items = signal<TtsItem[]>([]);
  readonly index = signal(0);
  readonly rate = signal(1.0);
  readonly error = signal<string | null>(null);
  readonly follow = signal(true);
  readonly awayFromReader = signal(false);
  readonly profile = signal<TtsProfile>(resolveActiveTtsProfile());
  readonly previewingVoice = signal<string | null>(null);
  readonly sleepMode = signal<"off" | "minutes" | "endOfChapter">("off");
  readonly sleepRemainingSec = signal<number | null>(null);
  readonly sessionMeta = signal<TtsSessionMeta | null>(null);
  readonly sessionActions = signal<TtsSessionActions | null>(null);

  private player: AudioPlayer | null = null;
  private generation = 0;
  private m5Cost = 0;
  private cache = new Map<string, string>();
  private pending = new Map<string, Promise<string>>();
  private windowCache = new Map<string, TtsWindowEntry>();
  private windowPending = new Map<string, Promise<TtsWindowEntry>>();
  private activeWindow: ActiveWindowState | null = null;
  private preloaded: PreloadedWindowState | null = null;
  private prefetchingWindowKey: string | null = null;
  private prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  private callbacks: TtsOwnerCallbacks | undefined;
  private progressKey: string | undefined;
  private fingerprint: string | undefined;
  private selectionOnly = false;
  private deferred = false;
  private savedForPreview: SavedPreviewSession | null = null;
  private documentIsEnglish = false;
  private nowPlayingMeta: TtsNowPlayingMeta | undefined;
  private sleepInterval: ReturnType<typeof setInterval> | null = null;
  private progressInterval: ReturnType<typeof setInterval> | null = null;
  private progressUnsub: (() => void) | null = null;
  private lastAudioTime = 0;
  private lastAudioTickAt = 0;
  private hasNativeProgressTick = false;
  private continuationLoadTimer: ReturnType<typeof setTimeout> | null = null;
  private lastReportedProgress = -1;
  private onSleepStopped: (() => void) | undefined;
  private consecutiveOfflineErrors = 0;
  private sessionSystemFallback = false;
  private activeSynthRate = 1.0;

  private playbackRatesFor(prof: TtsProfile = this.profile()): { synthRate: number; playRate: number } {
    return splitTtsPlaybackRate(this.rate(), prof.engine, prof.model);
  }

  private systemFallbackProfile(): TtsProfile {
    return {
      engine: SYSTEM_TTS_ENGINE,
      voice: this.pickDefaultSystemVoice(),
      protocol: "system",
    };
  }

  private async rescueOfflineSentence(gen: number, startIdx: number, endIdx: number, prof: TtsProfile): Promise<void> {
    if (gen !== this.generation) return;
    const list = this.items();
    const item = list[startIdx];
    if (!item) {
      this.index.set(endIdx + 1);
      void this.playCurrent(gen, { continuation: true, isFirstWindow: false });
      return;
    }
    this.releaseActivePlayer();
    // 窗口失败先降级为仅合成首句，不连累同窗口其余段落
    if (endIdx > startIdx) {
      try {
        const single = await this.synthesizeWindow(prof, [item.text]);
        if (gen !== this.generation) return;
        const { playRate } = this.playbackRatesFor(prof);
        const audio = new AudioPlayer(single.url, { rate: playRate });
        await this.activateWindowPlayer(gen, audio, prof, startIdx, startIdx, single.spans);
        return;
      } catch {
        // fall through to invisible system fallback
      }
    }
    this.consecutiveOfflineErrors++;
    if (this.consecutiveOfflineErrors >= 3) {
      this.sessionSystemFallback = true;
    }
    const sysProf = this.systemFallbackProfile();
    try {
      const sysEntry = await this.synthesizeWindow(sysProf, [item.text]);
      if (gen !== this.generation) return;
      const { playRate } = this.playbackRatesFor(sysProf);
      const audio = new AudioPlayer(sysEntry.url, { rate: playRate });
      await this.activateWindowPlayer(gen, audio, sysProf, startIdx, startIdx, sysEntry.spans);
    } catch {
      if (gen !== this.generation) return;
      // 极端情况下绝不死锁，推进至下一段
      this.index.set(startIdx + 1);
      void this.playCurrent(gen, { continuation: true, isFirstWindow: false });
    }
  }

  constructor() {
    this.rate.set(initialRate());
  }

  private profileKey(profile: TtsProfile): string {
    return JSON.stringify([
      profile.engine,
      profile.voice,
      profile.engine === "m5" ? "0718f4d8-tn2" : profile.model || "",
      profile.resource || "",
      profile.baseUrl || "",
    ]);
  }

  private cacheKey(profile: TtsProfile, text: string, synthRate = 1.0): string {
    return JSON.stringify([
      profile.engine,
      profile.voice,
      profile.model || "",
      profile.resource || "",
      profile.baseUrl || "",
      text,
      ...(synthRate === 1.0 ? [] : [synthRate]),
    ]);
  }

  private windowCacheKey(profile: TtsProfile, texts: string[], synthRate = 1.0): string {
    return JSON.stringify([
      this.profileKey(profile),
      ...texts,
      ...(synthRate === 1.0 ? [] : [`r:${synthRate}`]),
    ]);
  }

  private setCache(key: string, fileUrl: string): void {
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, fileUrl);
    if (this.cache.size > MAX_AUDIO_CACHE) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  private setWindowCache(key: string, entry: TtsWindowEntry): void {
    if (this.windowCache.has(key)) this.windowCache.delete(key);
    this.windowCache.set(key, entry);
    if (this.windowCache.size > MAX_WINDOW_CACHE) {
      const oldest = this.windowCache.keys().next().value;
      if (oldest !== undefined) this.windowCache.delete(oldest);
    }
  }

  private stopProgressPolling(): void {
    if (this.progressUnsub) {
      try {
        this.progressUnsub();
      } catch {
        // ignore unsubscribe errors
      }
      this.progressUnsub = null;
    }
    if (this.progressInterval) {
      clearInterval(this.progressInterval);
      this.progressInterval = null;
    }
    this.lastReportedProgress = -1;
    this.lastAudioTime = 0;
    this.lastAudioTickAt = 0;
    this.hasNativeProgressTick = false;
  }

  private applyAudioProgressTime(cur: number, duration?: number): void {
    if (!Number.isFinite(cur) || cur < 0) return;
    const activeWin = this.activeWindow;
    if (activeWin && activeWin.spans.length > 1) {
      let localIdx = 0;
      for (let i = activeWin.spans.length - 1; i >= 0; i--) {
        if (cur >= activeWin.spans[i].start - 0.03) {
          localIdx = i;
          break;
        }
      }
      const span = activeWin.spans[localIdx];
      const globalIdx = activeWin.startIdx + localIdx;
      if (globalIdx !== this.index()) {
        this.index.set(globalIdx);
        this.recordProgress(globalIdx, false, false);
        this.syncNowPlaying("playing");
        this.lastReportedProgress = -1;
        const item = this.items()[globalIdx];
        if (item) void this.callbacks?.onSegment?.(item, globalIdx);
      }
      if (this.callbacks?.onProgress) {
        const spanDur = Math.max(0.05, span.end - span.start);
        const ratio = Math.max(0, Math.min(1, (cur - span.start) / spanDur));
        if (Math.abs(ratio - this.lastReportedProgress) >= 0.04 || ratio === 0) {
          this.lastReportedProgress = ratio;
          this.callbacks.onProgress(ratio);
        }
      }
      return;
    }

    if (!this.callbacks?.onProgress) return;
    const dur = Number(duration);
    if (!Number.isFinite(dur) || dur <= 0) return;
    const ratio = Math.max(0, Math.min(1, cur / dur));
    if (Math.abs(ratio - this.lastReportedProgress) >= 0.04 || ratio === 0) {
      this.lastReportedProgress = ratio;
      this.callbacks.onProgress(ratio);
    }
  }

  private startProgressPolling(gen: number, audio: AudioPlayer): void {
    this.stopProgressPolling();
    const win = this.activeWindow;
    const multiSpan = Boolean(win && win.spans.length > 1);
    if (!this.callbacks?.onProgress && !multiSpan) return;
    const anyAudioInit = audio as unknown as { currentTime?: number; duration?: number };
    const initCur = Number(anyAudioInit.currentTime);
    this.lastAudioTime = Number.isFinite(initCur) && initCur > 0 ? initCur : 0;
    this.lastAudioTickAt = Date.now();
    this.hasNativeProgressTick = false;

    if (typeof audio.on === "function") {
      try {
        this.progressUnsub = audio.on("progress", (ev) => {
          if (gen !== this.generation || this.player !== audio || this.state() !== "playing") return;
          const evCur = Number(ev?.currentTime);
          if (!Number.isFinite(evCur) || evCur < 0) return;
          this.lastAudioTime = evCur;
          this.lastAudioTickAt = Date.now();
          this.hasNativeProgressTick = true;
          this.applyAudioProgressTime(evCur, ev?.duration ?? anyAudioInit.duration);
        });
      } catch {
        this.progressUnsub = null;
      }
    }

    this.progressInterval = setInterval(() => {
      if (gen !== this.generation || this.player !== audio || this.state() !== "playing") {
        this.stopProgressPolling();
        return;
      }
      const anyAudio = audio as unknown as { currentTime?: number; duration?: number };
      const rawCur = Number(anyAudio.currentTime);
      if (Number.isFinite(rawCur) && rawCur >= 0 && rawCur !== this.lastAudioTime) {
        this.lastAudioTime = rawCur;
        this.lastAudioTickAt = Date.now();
      }
      const playRate = this.playbackRatesFor(this.profile()).playRate;
      const deltaSec =
        this.hasNativeProgressTick || this.lastAudioTime > 0
          ? Math.min(0.28, Math.max(0, (Date.now() - this.lastAudioTickAt) / 1000) * playRate)
          : 0;
      const dur = Number(anyAudio.duration);
      const est =
        Number.isFinite(dur) && dur > 0
          ? Math.min(dur, this.lastAudioTime + deltaSec)
          : this.lastAudioTime + deltaSec;
      this.applyAudioProgressTime(est, dur);
    }, 60);
  }

  private syncNowPlaying(state: "playing" | "paused" | "stopped"): void {
    if (this.ownerId() === PREVIEW_OWNER_ID) return;
    try {
      void sipApi
        .updateTtsNowPlaying({
          state,
          title: this.nowPlayingMeta?.title || "Sip · 细品",
          subtitle: this.nowPlayingMeta?.subtitle || "",
          index: this.index(),
          total: this.items().length,
          rate: this.rate(),
        })
        .catch(() => {});
    } catch {
      // ignore in headless test environments
    }
  }

  setSleepTimer(option: "off" | "endOfChapter" | number, onStopped?: () => void): void {
    if (this.sleepInterval) {
      clearInterval(this.sleepInterval);
      this.sleepInterval = null;
    }
    if (onStopped) this.onSleepStopped = onStopped;
    if (option === "off") {
      this.sleepMode.set("off");
      this.sleepRemainingSec.set(null);
      return;
    }
    if (option === "endOfChapter") {
      this.sleepMode.set("endOfChapter");
      this.sleepRemainingSec.set(null);
      return;
    }
    const mins = Math.max(1, Math.min(480, Math.round(Number(option) || 15)));
    this.sleepMode.set("minutes");
    this.sleepRemainingSec.set(mins * 60);
    this.sleepInterval = setInterval(() => {
      const rem = this.sleepRemainingSec();
      if (rem === null || rem <= 1) {
        this.setSleepTimer("off");
        this.stop();
        this.onSleepStopped?.();
      } else {
        this.sleepRemainingSec.set(rem - 1);
      }
    }, 1000);
  }

  private clearContinuationLoadTimer(): void {
    if (this.continuationLoadTimer !== null) {
      clearTimeout(this.continuationLoadTimer);
      this.continuationLoadTimer = null;
    }
  }

  private hasCachedAudio(profile: TtsProfile, text: string): boolean {
    const normalized = normalizeSpeechPronunciation(text, {
      isEnglishDocument: this.documentIsEnglish,
    });
    const spokenText = speechPlan(normalized, profile.engine).spoken;
    return this.cache.has(this.cacheKey(profile, spokenText, this.playbackRatesFor(profile).synthRate));
  }

  private clearPrefetchTimer(): void {
    if (this.prefetchTimer !== null) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
  }

  private disposePreloaded(): void {
    this.clearPrefetchTimer();
    const pre = this.preloaded;
    this.preloaded = null;
    this.prefetchingWindowKey = null;
    if (pre) {
      safeDisposeAudioPlayer(pre.player);
    }
  }

  private releaseActivePlayer(): void {
    this.clearContinuationLoadTimer();
    this.stopProgressPolling();
    this.activeWindow = null;
    const old = this.player;
    this.player = null;
    if (old) {
      safeDisposeAudioPlayer(old);
    }
  }

  private releasePlayer(): void {
    this.releaseActivePlayer();
    this.disposePreloaded();
  }

  private pickDefaultSystemVoice(): string {
    const voices = systemVoices();
    const preferEn = this.documentIsEnglish;
    const rank = (v: { lang: string; quality: string }) => {
      const langOk = preferEn ? /^en/i.test(v.lang) : /^zh/i.test(v.lang);
      const q = v.quality === "premium" ? 0 : v.quality === "enhanced" ? 1 : 2;
      return (langOk ? 0 : 10) + q;
    };
    const sorted = [...voices].sort((a, b) => rank(a) - rank(b));
    if (sorted.length > 0 && rank(sorted[0]) < 10) {
      return sorted[0].id;
    }
    return SYSTEM_TTS_ENGINE === "macos" ? (preferEn ? "Samantha" : "Tingting") : "";
  }

  private async synthesizeOne(profile: TtsProfile, text: string, prefetch = false): Promise<string> {
    const normalized = normalizeSpeechPronunciation(text, {
      isEnglishDocument: this.documentIsEnglish,
    });
    const spokenText = speechPlan(normalized, profile.engine).spoken;
    const { synthRate } = this.playbackRatesFor(profile);
    const key = this.cacheKey(profile, spokenText, synthRate);
    const cached = this.cache.get(key);
    if (cached) return cached;
    const inflight = this.pending.get(key);
    if (inflight) return inflight;

    const system = profile.engine === "macos" || profile.engine === "system";
    const resolvedVoice = profile.voice || (system ? this.pickDefaultSystemVoice() : "");

    const started = Date.now();
    const promise = sipApi
      .synthesizeBookTts({
        text: spokenText,
        engine: system ? SYSTEM_TTS_ENGINE : profile.engine,
        voice: resolvedVoice,
        // Synthesize at 1.0x for <=2.0x (instant cache hit & live scaling), 1.5x for >2.0x (reaches 3.0x within AudioPlayer [0.5, 2.0]).
        rate: synthRate,
        protocol: profile.protocol,
        // 仅 M5 更换语种控制序列，旧 WAV 不能与新读法共用缓存。
        model: profile.engine === "m5" ? "0718f4d8-tn2" : profile.model,
        baseUrl: profile.baseUrl,
        resource: profile.resource,
        ...(prefetch ? { prefetch: true } : {}),
      })
      .catch((err) => {
        if (!system || !resolvedVoice) throw err;
        return sipApi.synthesizeBookTts({
          engine: SYSTEM_TTS_ENGINE,
          text: spokenText,
          rate: synthRate,
          ...(prefetch ? { prefetch: true } : {}),
        });
      })
      .then((res) => {
        if (profile.engine === "m5" && res.seconds && res.seconds > 0) {
          const elapsed = (Date.now() - started) / 1000;
          if (elapsed > 0.1) {
            const ratio = Math.min(2, elapsed / res.seconds);
            this.m5Cost = this.m5Cost ? this.m5Cost * 0.65 + ratio * 0.35 : ratio;
          }
        }
        const rawPath = res.filePath || res.path;
        if (!rawPath) throw new Error("没有生成音频");
        const url = toFileUrl(rawPath);
        this.setCache(key, url);
        return url;
      })
      .finally(() => {
        if (this.pending.get(key) === promise) this.pending.delete(key);
      });

    this.pending.set(key, promise);
    return promise;
  }

  private async synthesizeWindow(profile: TtsProfile, texts: string[], prefetch = false): Promise<TtsWindowEntry> {
    if (texts.length === 1) {
      const url = await this.synthesizeOne(profile, texts[0], prefetch);
      return { url, seconds: 0, spans: [{ index: 0, start: 0, end: 0 }] };
    }
    const spokenTexts = texts.map((t) => {
      const normalized = normalizeSpeechPronunciation(t, {
        isEnglishDocument: this.documentIsEnglish,
      });
      return speechPlan(normalized, profile.engine).spoken;
    });
    const { synthRate } = this.playbackRatesFor(profile);
    const key = this.windowCacheKey(profile, spokenTexts, synthRate);
    const cached = this.windowCache.get(key);
    if (cached) return cached;
    const inflight = this.windowPending.get(key);
    if (inflight) return inflight;

    const system = profile.engine === "macos" || profile.engine === "system";
    const resolvedVoice = profile.voice || (system ? this.pickDefaultSystemVoice() : "");
    const started = Date.now();

    const promise = sipApi
      .synthesizeBookTtsWindow({
        texts: spokenTexts,
        engine: system ? SYSTEM_TTS_ENGINE : profile.engine,
        voice: resolvedVoice,
        // Synthesize at 1.0x for <=2.0x (instant live scaling), 1.5x for >2.0x (reaches 3.0x cleanly).
        rate: synthRate,
        protocol: profile.protocol,
        model: profile.engine === "m5" ? "0718f4d8-tn2" : profile.model,
        baseUrl: profile.baseUrl,
        resource: profile.resource,
        ...(prefetch ? { prefetch: true } : {}),
      })
      .then((res) => {
        if (profile.engine === "m5" && res.seconds && res.seconds > 0) {
          const elapsed = (Date.now() - started) / 1000;
          if (elapsed > 0.1) {
            const ratio = Math.min(2, elapsed / res.seconds);
            this.m5Cost = this.m5Cost ? this.m5Cost * 0.65 + ratio * 0.35 : ratio;
          }
        }
        const rawPath = res.filePath || res.path;
        if (!rawPath) throw new Error("没有生成音频");
        const url = toFileUrl(rawPath);
        const spans =
          Array.isArray(res.spans) && res.spans.length === spokenTexts.length
            ? res.spans
            : [{ index: 0, start: 0, end: Number(res.seconds) || 0 }];
        const entry: TtsWindowEntry = {
          url,
          seconds: Number(res.seconds) || 0,
          spans,
        };
        this.setWindowCache(key, entry);
        return entry;
      })
      .finally(() => {
        if (this.windowPending.get(key) === promise) this.windowPending.delete(key);
      });

    this.windowPending.set(key, promise);
    return promise;
  }

  private prefetchNextWindow(gen: number, prof: TtsProfile, nextStartIdx: number): void {
    if (this.ownerId() === PREVIEW_OWNER_ID) return;
    if (this.sessionSystemFallback) return;
    const list = this.items();
    const activeEngineId = resolveEffectiveEngineId(prof);
    let scan = nextStartIdx;
    while (list[scan]) {
      const normalized = normalizeSpeechPronunciation(list[scan].text, {
        isEnglishDocument: this.documentIsEnglish,
      });
      if (compileSpeech(normalized, activeEngineId).kind === "speak") break;
      scan++;
    }
    if (!list[scan]) return;
    const offline = isOfflineTtsEngine(prof.engine);
    if (offline && !isSystemProfile(prof)) {
      const firstCompiled = compileSpeech(
        normalizeSpeechPronunciation(list[scan].text, { isEnglishDocument: this.documentIsEnglish }),
        activeEngineId
      );
      if (
        firstCompiled.kind === "speak" &&
        !engineSupportsScripts(activeEngineId, firstCompiled.scripts, firstCompiled.spoken)
      ) {
        return;
      }
    }
    const range = buildWindowRange(list, scan, false, offline, activeEngineId);
    if (!range.texts.length) return;
    const profKey = this.profileKey(prof);
    const inflightKey = `${gen}:${profKey}:${range.startIdx}:${range.endIdx}`;
    if (
      this.preloaded &&
      this.preloaded.gen === gen &&
      this.preloaded.profileKey === profKey &&
      this.preloaded.startIdx === range.startIdx &&
      this.preloaded.endIdx === range.endIdx
    ) {
      return;
    }
    if (this.prefetchingWindowKey === inflightKey) return;
    this.clearPrefetchTimer();
    this.prefetchingWindowKey = inflightKey;

    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = null;
      if (gen !== this.generation || this.ownerId() === PREVIEW_OWNER_ID) {
        if (this.prefetchingWindowKey === inflightKey) this.prefetchingWindowKey = null;
        return;
      }
      if (this.profileKey(this.profile()) !== profKey) {
        if (this.prefetchingWindowKey === inflightKey) this.prefetchingWindowKey = null;
        return;
      }
      void this.synthesizeWindow(prof, range.texts, true)
        .then((entry) => {
          if (this.prefetchingWindowKey === inflightKey) {
            this.prefetchingWindowKey = null;
          }
          if (gen !== this.generation || this.ownerId() === PREVIEW_OWNER_ID) return;
          if (this.profileKey(this.profile()) !== profKey) return;
          if (this.activeWindow && range.startIdx !== this.activeWindow.endIdx + 1) return;
          if (
            this.preloaded &&
            this.preloaded.gen === gen &&
            this.preloaded.startIdx === range.startIdx
          ) {
            return;
          }
          this.disposePreloaded();
          const { playRate } = this.playbackRatesFor(prof);
          const nextPlayer = new AudioPlayer(entry.url, { rate: playRate });
          this.preloaded = {
            gen,
            startIdx: range.startIdx,
            endIdx: range.endIdx,
            spans: entry.spans,
            url: entry.url,
            profileKey: profKey,
            player: nextPlayer,
          };
          // Short-dialogue lookahead for cloud engines: warm disk cache for one more sentence
          if (!offline && range.texts[0] && range.texts[0].length < 40) {
            let scan2 = range.endIdx + 1;
            while (list[scan2]) {
              const norm2 = normalizeSpeechPronunciation(list[scan2].text, {
                isEnglishDocument: this.documentIsEnglish,
              });
              if (compileSpeech(norm2, activeEngineId).kind === "speak") break;
              scan2++;
            }
            if (list[scan2]) {
              void this.synthesizeOne(prof, list[scan2].text, true).catch(() => {});
            }
          }
        })
        .catch(() => {
          if (this.prefetchingWindowKey === inflightKey) {
            this.prefetchingWindowKey = null;
          }
        });
    }, 550);
  }

  /**
   * Ensures a TTS segment is synthesized and cached on disk without affecting active playback.
   * Returns the raw local filesystem path (without `file://`).
   */
  async ensureSegmentFile(profile: TtsProfile, text: string): Promise<string> {
    const url = await this.synthesizeOne(profile, text);
    return localFilePath(url);
  }

  private recordProgress(idx: number, ended = false, immediate = false): void {
    if (this.ownerId() === PREVIEW_OWNER_ID) return;
    if (!this.progressKey || !this.fingerprint || this.selectionOnly) return;
    rememberTtsProgress(this.progressKey, this.fingerprint, idx, ended, immediate);
  }

  private recordRecentVoice(prof: TtsProfile): void {
    if (this.ownerId() === PREVIEW_OWNER_ID) return;
    const { list, changed } = prependRecentChoice(getRecentTtsChoices(), prof);
    if (changed) {
      void persistRecentTtsChoices(list).catch(() => {
        // non-fatal
      });
    }
  }

  isOwner(id: string): boolean {
    return this.ownerId() === id;
  }

  attachCallbacks(
    expectedOwnerId: string,
    callbacks?: TtsOwnerCallbacks,
    actions?: TtsSessionActions
  ): boolean {
    if (this.ownerId() === expectedOwnerId) {
      this.callbacks = callbacks;
      this.sessionActions.set(actions ?? null);
      return true;
    }
    if (this.savedForPreview?.ownerId === expectedOwnerId) {
      this.savedForPreview.callbacks = callbacks;
      this.savedForPreview.actions = actions;
      this.sessionActions.set(actions ?? null);
      return true;
    }
    return false;
  }

  detachCallbacks(expectedOwnerId: string): void {
    if (this.ownerId() === expectedOwnerId) {
      this.stopProgressPolling();
      this.callbacks = undefined;
      this.sessionActions.set(null);
      return;
    }
    if (this.savedForPreview?.ownerId === expectedOwnerId) {
      this.savedForPreview.callbacks = undefined;
      this.savedForPreview.actions = undefined;
      this.sessionActions.set(null);
    }
  }

  updateSessionMeta(expectedOwnerId: string, patch: Partial<TtsSessionMeta>): void {
    if (this.ownerId() === expectedOwnerId) {
      const cur = this.sessionMeta();
      if (cur) this.sessionMeta.set({ ...cur, ...patch });
      return;
    }
    if (this.savedForPreview?.ownerId === expectedOwnerId) {
      if (this.savedForPreview.meta) {
        this.savedForPreview.meta = { ...this.savedForPreview.meta, ...patch };
      }
      const cur = this.sessionMeta();
      if (cur) this.sessionMeta.set({ ...cur, ...patch });
    }
  }

  start(opts: TtsStartOptions): void {
    if (opts.ownerId !== PREVIEW_OWNER_ID) {
      this.savedForPreview = null;
      this.previewingVoice.set(null);
      this.sessionMeta.set(opts.meta ?? null);
      this.sessionActions.set(opts.actions ?? null);
    }
    this.generation++;
    this.releasePlayer();
    if (this.ownerId() && this.ownerId() !== opts.ownerId) {
      this.callbacks?.onClearHighlight?.();
    }

    const prof = opts.profile ?? resolveActiveTtsProfile();
    const clampedIdx = Math.max(0, Math.min(opts.index ?? 0, Math.max(0, opts.items.length - 1)));
    const nextRate =
      typeof opts.rate === "number" && opts.rate >= 0.5 && opts.rate <= 3
        ? Number((Math.round(opts.rate * 20) / 20).toFixed(2))
        : this.rate();

    this.ownerId.set(opts.ownerId);
    this.items.set(opts.items);
    this.index.set(clampedIdx);
    this.rate.set(nextRate);
    this.profile.set(prof);
    this.error.set(null);
    this.follow.set(opts.follow ?? true);
    this.awayFromReader.set(false);
    this.callbacks = opts.callbacks;
    this.progressKey = opts.progressKey;
    this.fingerprint = opts.fingerprint;
    this.selectionOnly = Boolean(opts.selectionOnly);
    this.nowPlayingMeta = opts.nowPlaying;
    this.deferred = Boolean(opts.paused);
    this.consecutiveOfflineErrors = 0;
    this.sessionSystemFallback = false;
    this.documentIsEnglish = detectDocumentIsEnglish(
      opts.items
        .slice(0, 60)
        .map((x) => x.text)
        .join(" ")
    );

    if (opts.items.length === 0) {
      this.state.set("idle");
      return;
    }

    if (opts.paused) {
      this.state.set("paused");
      const currentItem = opts.items[clampedIdx];
      if (currentItem) {
        void this.callbacks?.onSegment?.(currentItem, clampedIdx);
      }
      return;
    }

    notifyBeforeTtsStart(opts.ownerId);
    void this.playCurrent(this.generation, { isFirstWindow: true });
  }

  private async activateWindowPlayer(
    gen: number,
    audio: AudioPlayer,
    prof: TtsProfile,
    startIdx: number,
    endIdx: number,
    spans: TtsSpan[]
  ): Promise<void> {
    const profKey = this.profileKey(prof);
    this.player = audio;
    this.activeWindow = { startIdx, endIdx, spans, profileKey: profKey };
    this.index.set(startIdx);
    this.recordProgress(startIdx, false, false);

    // Trigger highlighting non-blockingly so playback starts immediately.
    const startItem = this.items()[startIdx];
    if (startItem) void this.callbacks?.onSegment?.(startItem, startIdx);

    const { synthRate, playRate } = this.playbackRatesFor(prof);
    this.activeSynthRate = synthRate;
    audio.rate = playRate;
    audio.on("end", () => {
      if (gen !== this.generation || this.player !== audio) return;
      const nextIdx = endIdx + 1;
      const userProf = this.profile();
      const userProfKey = this.profileKey(userProf);
      const pre = this.preloaded;
      if (
        pre &&
        pre.gen === gen &&
        pre.profileKey === userProfKey &&
        pre.startIdx === nextIdx
      ) {
        this.preloaded = null;
        this.releaseActivePlayer();
        void this.activateWindowPlayer(
          gen,
          pre.player,
          userProf,
          pre.startIdx,
          pre.endIdx,
          pre.spans
        );
        return;
      }
      this.index.set(nextIdx);
      void this.playCurrent(gen, { continuation: true, isFirstWindow: false });
    });
    audio.on("error", (err) => {
      if (gen !== this.generation || this.player !== audio) return;
      if (isOfflineTtsEngine(prof.engine) && !isSystemProfile(prof) && this.ownerId() !== PREVIEW_OWNER_ID) {
        void this.rescueOfflineSentence(gen, startIdx, endIdx, prof);
        return;
      }
      this.releasePlayer();
      this.state.set("error");
      this.error.set(err?.message || "音频播放失败");
    });

    if (this.state() === "paused") return;
    try {
      await audio.play();
    } catch (e) {
      if (gen !== this.generation || this.player !== audio) return;
      if (isOfflineTtsEngine(prof.engine) && !isSystemProfile(prof) && this.ownerId() !== PREVIEW_OWNER_ID) {
        void this.rescueOfflineSentence(gen, startIdx, endIdx, prof);
        return;
      }
      this.releasePlayer();
      this.state.set("error");
      this.error.set(String(e instanceof Error ? e.message : e));
      return;
    }
    if (gen !== this.generation || this.player !== audio) {
      safeDisposeAudioPlayer(audio);
      return;
    }
    if (this.state() === "paused") {
      audio.pause();
      return;
    }

    if (isOfflineTtsEngine(prof.engine) && !isSystemProfile(prof)) {
      this.consecutiveOfflineErrors = 0;
    }
    this.state.set("playing");
    this.syncNowPlaying("playing");
    this.startProgressPolling(gen, audio);
    this.recordRecentVoice(this.profile());

    // Single-flight sequential prefetch for the next window across all engines.
    if (this.ownerId() !== PREVIEW_OWNER_ID) {
      this.prefetchNextWindow(gen, this.profile(), endIdx + 1);
    }
  }

  private async playCurrent(
    gen: number,
    opts?: { continuation?: boolean; isFirstWindow?: boolean }
  ): Promise<void> {
    if (gen !== this.generation) return;
    this.releaseActivePlayer();
    this.error.set(null);
    this.deferred = false;
    this.consecutiveOfflineErrors = 0;
    this.sessionSystemFallback = false;

    const list = this.items();
    const prof = this.profile();
    const activeOwner = this.ownerId();
    const activeEngineId = resolveEffectiveEngineId(prof);
    let idx = this.index();
    while (list[idx]) {
      const normalized = normalizeSpeechPronunciation(list[idx].text, {
        isEnglishDocument: this.documentIsEnglish,
      });
      if (compileSpeech(normalized, activeEngineId).kind === "speak") break;
      idx++;
    }
    if (idx !== this.index()) this.index.set(idx);
    const item = list[idx];
    if (!item) {
      this.disposePreloaded();
      if (this.sleepMode() === "endOfChapter") {
        this.setSleepTimer("off");
        this.callbacks?.onClearHighlight?.();
        this.recordProgress(0, true, true);
        this.state.set("ended");
        this.syncNowPlaying("stopped");
        this.onSleepStopped?.();
        return;
      }
      if (this.callbacks?.hasNextSection?.()) {
        this.state.set("loading");
        this.callbacks.onNeedNextSection?.();
        return;
      }
      this.callbacks?.onClearHighlight?.();
      this.recordProgress(0, true, true);
      this.state.set("ended");
      this.syncNowPlaying("stopped");
      if (this.ownerId() === PREVIEW_OWNER_ID) {
        this.stopPreview();
      }
      return;
    }

    const offline = isOfflineTtsEngine(prof.engine) && activeOwner !== PREVIEW_OWNER_ID;
    const isFirst = Boolean(opts?.isFirstWindow);
    let effectiveProf = prof;
    let forceSingle = false;
    if (offline && !isSystemProfile(prof)) {
      if (this.sessionSystemFallback) {
        effectiveProf = this.systemFallbackProfile();
      } else {
        const normalizedFirst = normalizeSpeechPronunciation(item.text, {
          isEnglishDocument: this.documentIsEnglish,
        });
        const compiledFirst = compileSpeech(normalizedFirst, activeEngineId);
        if (
          compiledFirst.kind === "speak" &&
          !engineSupportsScripts(activeEngineId, compiledFirst.scripts, compiledFirst.spoken)
        ) {
          effectiveProf = this.systemFallbackProfile();
          forceSingle = true;
        }
      }
    }
    const effectiveEngineId = resolveEffectiveEngineId(effectiveProf);
    const range = buildWindowRange(
      list,
      idx,
      isFirst || forceSingle,
      offline,
      effectiveEngineId
    );
    const cached =
      range.texts.length === 1
        ? this.hasCachedAudio(effectiveProf, range.texts[0])
        : this.windowCache.has(
            this.windowCacheKey(
              effectiveProf,
              range.texts.map((t) =>
                speechPlan(
                  normalizeSpeechPronunciation(t, { isEnglishDocument: this.documentIsEnglish }),
                  effectiveProf.engine
                ).spoken
              ),
              this.playbackRatesFor(effectiveProf).synthRate
            )
          );

    if (opts?.continuation) {
      if (!cached) {
        this.continuationLoadTimer = setTimeout(() => {
          this.continuationLoadTimer = null;
          if (gen === this.generation && this.state() === "playing" && !this.player) {
            this.state.set("loading");
          }
        }, 1000);
      }
    } else {
      this.state.set("loading");
    }
    if (activeOwner) notifyBeforeTtsStart(activeOwner);
    this.recordProgress(idx, false, false);

    try {
      const winEntry = await this.synthesizeWindow(effectiveProf, range.texts);
      this.clearContinuationLoadTimer();
      if (gen !== this.generation) return;

      const { playRate } = this.playbackRatesFor(effectiveProf);
      const audio = new AudioPlayer(winEntry.url, { rate: playRate });
      await this.activateWindowPlayer(
        gen,
        audio,
        effectiveProf,
        range.startIdx,
        range.endIdx,
        winEntry.spans
      );
    } catch (e) {
      this.clearContinuationLoadTimer();
      if (gen !== this.generation) return;
      if (offline && !isSystemProfile(effectiveProf)) {
        void this.rescueOfflineSentence(gen, range.startIdx, range.endIdx, effectiveProf);
        return;
      }
      if (offline && isSystemProfile(effectiveProf)) {
        this.index.set(range.endIdx + 1);
        void this.playCurrent(gen, { continuation: true, isFirstWindow: false });
        return;
      }
      // Graceful cloud multi-sentence window fallback: retry single first sentence once before failing
      if (!offline && range.texts.length > 1) {
        try {
          const single = await this.synthesizeWindow(effectiveProf, [item.text]);
          if (gen !== this.generation) return;
          const { playRate } = this.playbackRatesFor(effectiveProf);
          const audio = new AudioPlayer(single.url, { rate: playRate });
          await this.activateWindowPlayer(gen, audio, effectiveProf, range.startIdx, range.startIdx, single.spans);
          return;
        } catch {
          if (gen !== this.generation) return;
        }
      }
      this.releasePlayer();
      this.state.set("error");
      this.error.set(String(e instanceof Error ? e.message : e));
    }
  }

  /**
   * Seeks to a sentence index. Preserves paused state unless forcePlay is true.
   * Performs an instant zero-rebuild seek when the target sentence is inside the active stitched window.
   */
  seek(targetIndex: number, opts?: { forcePlay?: boolean }): void {
    const list = this.items();
    if (!list.length || !Number.isFinite(targetIndex)) return;
    const clamped = Math.max(0, Math.min(list.length - 1, Math.trunc(targetIndex)));
    const keepPaused = !opts?.forcePlay && this.state() === "paused";

    const activeWin = this.activeWindow;
    if (
      activeWin &&
      this.player &&
      !this.deferred &&
      this.state() !== "error" &&
      clamped >= activeWin.startIdx &&
      clamped <= activeWin.endIdx
    ) {
      const localIdx = clamped - activeWin.startIdx;
      const span = activeWin.spans[localIdx];
      if (span) {
        let seeked = false;
        try {
          this.player.seek(span.start);
          seeked = true;
        } catch {
          // fall through to window rebuild below
        }
        if (seeked) {
          this.index.set(clamped);
          this.error.set(null);
          this.lastReportedProgress = -1;
          this.lastAudioTime = span.start;
          this.lastAudioTickAt = Date.now();
          this.recordProgress(clamped, false, false);
          const item = list[clamped];
          if (item) void this.callbacks?.onSegment?.(item, clamped);
          if (!keepPaused && this.state() === "paused") {
            const activeOwner = this.ownerId();
            if (activeOwner) notifyBeforeTtsStart(activeOwner);
            const gen = this.generation;
            this.state.set("playing");
            this.syncNowPlaying("playing");
            this.startProgressPolling(gen, this.player);
            void this.player.play().catch((err) => {
              if (gen !== this.generation) return;
              this.state.set("error");
              this.error.set(String(err?.message || err));
            });
          }
          return;
        }
      }
    }

    this.generation++;
    this.releasePlayer();
    this.index.set(clamped);
    this.error.set(null);

    if (keepPaused) {
      this.deferred = true;
      this.state.set("paused");
      this.recordProgress(clamped, false, false);
      const item = list[clamped];
      if (item) void this.callbacks?.onSegment?.(item, clamped);
    } else {
      this.deferred = false;
    this.consecutiveOfflineErrors = 0;
    this.sessionSystemFallback = false;
      void this.playCurrent(this.generation, { isFirstWindow: true });
    }
  }

  skip(delta: number): void {
    this.seek(this.index() + delta);
  }

  playIndex(targetIndex: number): void {
    this.seek(targetIndex, { forcePlay: true });
  }

  pause(): void {
    const s = this.state();
    if (s !== "playing" && s !== "loading") return;
    this.clearContinuationLoadTimer();
    this.clearPrefetchTimer();
    this.stopProgressPolling();
    this.state.set("paused");
    this.player?.pause();
    this.syncNowPlaying("paused");
    if (s === "loading") {
      this.deferred = true;
    }
  }

  toggle(): void {
    const s = this.state();
    if (s === "ended") {
      this.playIndex(0);
      return;
    }
    if (s === "error") {
      this.playIndex(this.index());
      return;
    }
    if (s === "playing" || s === "loading") {
      this.pause();
      return;
    }
    if (s === "paused") {
      const activeOwner = this.ownerId();
      if (activeOwner) notifyBeforeTtsStart(activeOwner);
      if (this.deferred || !this.player) {
        this.deferred = false;
    this.consecutiveOfflineErrors = 0;
    this.sessionSystemFallback = false;
        void this.playCurrent(this.generation, { isFirstWindow: true });
        return;
      }
      const gen = this.generation;
      this.state.set("playing");
      this.syncNowPlaying("playing");
      if (this.player) this.startProgressPolling(gen, this.player);
      void this.player.play().catch((err) => {
        if (gen !== this.generation) return;
        this.state.set("error");
        this.error.set(String(err?.message || err));
      });
    }
  }

  setRate(next: number): void {
    const raw = Number.isFinite(Number(next)) ? Number(next) : 1.0;
    const clamped = Number((Math.round(Math.max(0.5, Math.min(3.0, raw)) * 20) / 20).toFixed(2));
    this.rate.set(clamped);
    const { synthRate, playRate } = this.playbackRatesFor(this.profile());
    if (this.ownerId() && synthRate !== this.activeSynthRate) {
      this.activeSynthRate = synthRate;
      this.disposePreloaded();
      const st = this.state();
      if (st === "playing" || st === "loading") {
        this.generation++;
        this.releaseActivePlayer();
        void this.playCurrent(this.generation, { isFirstWindow: true });
        return;
      }
      if (st === "paused") {
        this.deferred = true;
        this.releaseActivePlayer();
        return;
      }
    }
    if (this.player) {
      this.player.rate = playRate;
    }
    if (this.preloaded) {
      this.preloaded.player.rate = playRate;
    }
  }

  /**
   * Applies a newly selected voice/engine/model to the active session.
   * If currently auditioning a preview, restores the suspended session with the new profile
   * and resumes playback if it was running before preview.
   * Otherwise preserves paused state if currently paused.
   */
  applyProfile(nextProfile: TtsProfile): void {
    this.profile.set(nextProfile);
    this.consecutiveOfflineErrors = 0;
    this.sessionSystemFallback = false;
    if (this.ownerId() === PREVIEW_OWNER_ID) {
      this.previewingVoice.set(null);
      const saved = this.savedForPreview;
      this.savedForPreview = null;
      if (saved) {
        this.start({
          ...saved,
          profile: nextProfile,
          paused: !saved.wasRunning,
        });
      } else {
        this.stop(PREVIEW_OWNER_ID);
      }
      return;
    }
    if (this.savedForPreview) {
      this.savedForPreview.profile = nextProfile;
    }
    if (!this.ownerId()) return;
    const wasPaused = this.state() === "paused";
    const idx = this.index();
    this.generation++;
    this.clearPrefetchTimer();
    this.releasePlayer();
    this.error.set(null);
    if (wasPaused) {
      this.deferred = true;
      this.state.set("paused");
    } else if (this.state() === "playing" || this.state() === "loading" || this.state() === "error") {
      this.state.set("loading");
      void this.playCurrent(this.generation, { isFirstWindow: true });
    } else {
      this.index.set(idx);
    }
  }

  setFollow(next: boolean): void {
    this.follow.set(next);
    if (next) {
      this.awayFromReader.set(false);
      const item = this.items()[this.index()];
      if (item) void this.callbacks?.onSegment?.(item, this.index());
    }
  }

  markManualScroll(): void {
    if (this.follow()) {
      this.follow.set(false);
      this.awayFromReader.set(true);
    }
  }

  /**
   * Lossless voice audition: suspends current reading session (if any), plays sample,
   * and restores the previous session in paused state when finished or stopped.
   */
  startPreview(profile: TtsProfile, sampleText = "细品慢读，不离开书页，留下一条真正有用的笔记。"): void {
    const previewKey = ttsPreviewKey(profile);
    if (this.ownerId() === PREVIEW_OWNER_ID && this.previewingVoice() === previewKey && this.state() !== "ended") {
      this.stopPreview();
      return;
    }

    const curOwner = this.ownerId();
    if (curOwner && curOwner !== PREVIEW_OWNER_ID && !this.savedForPreview && this.items().length > 0) {
      const curState = this.state();
      this.savedForPreview = {
        ownerId: curOwner,
        items: this.items(),
        index: this.index(),
        rate: this.rate(),
        profile: this.profile(),
        wasRunning: curState === "playing" || curState === "loading",
        progressKey: this.progressKey,
        fingerprint: this.fingerprint,
        selectionOnly: this.selectionOnly,
        nowPlaying: this.nowPlayingMeta,
        meta: this.sessionMeta() ?? undefined,
        actions: this.sessionActions() ?? undefined,
        callbacks: this.callbacks,
      };
    }

    this.previewingVoice.set(previewKey);
    this.start({
      ownerId: PREVIEW_OWNER_ID,
      items: [{ text: sampleText }],
      index: 0,
      rate: 1.0,
      profile,
    });
  }

  /**
   * Unified whole-row interaction:
   * - Clicking the currently previewing voice stops the preview (retaining the selected profile).
   * - While actively reading aloud (or previewing over a running session), seamlessly switches live playback.
   * - While paused/idle/ended/error, selects the profile and immediately starts a lossless sample preview.
   */
  selectAndAudition(profile: TtsProfile, sampleText: string): void {
    const previewKey = ttsPreviewKey(profile);
    if (this.ownerId() === PREVIEW_OWNER_ID && this.previewingVoice() === previewKey && this.state() !== "ended") {
      this.stopPreview();
      return;
    }
    const curOwner = this.ownerId();
    const curState = this.state();
    const liveReading =
      (curOwner !== null && curOwner !== PREVIEW_OWNER_ID && (curState === "playing" || curState === "loading")) ||
      (curOwner === PREVIEW_OWNER_ID && Boolean(this.savedForPreview?.wasRunning));
    if (liveReading && curOwner !== PREVIEW_OWNER_ID) {
      const cur = this.profile();
      if (cur.engine === profile.engine && cur.voice === profile.voice && (cur.model ?? "") === (profile.model ?? "")) {
        return;
      }
      this.applyProfile(profile);
      return;
    }
    if (liveReading) {
      this.applyProfile(profile);
      return;
    }
    this.applyProfile(profile);
    this.startPreview(profile, sampleText);
  }

  stopPreview(): void {
    this.previewingVoice.set(null);
    if (this.ownerId() !== PREVIEW_OWNER_ID) return;
    const saved = this.savedForPreview;
    this.savedForPreview = null;
    if (saved) {
      this.start({
        ...saved,
        paused: true,
      });
    } else {
      this.stop(PREVIEW_OWNER_ID);
    }
  }

  stop(expectedOwnerId?: string): void {
    if (expectedOwnerId && this.ownerId() !== expectedOwnerId) {
      if (this.savedForPreview?.ownerId === expectedOwnerId) {
        this.savedForPreview = null;
      }
      return;
    }
    this.generation++;
    this.releasePlayer();
    this.callbacks?.onClearHighlight?.();
    this.recordProgress(this.index(), this.state() === "ended", true);
    this.callbacks = undefined;
    this.progressKey = undefined;
    this.fingerprint = undefined;
    this.selectionOnly = false;
    this.nowPlayingMeta = undefined;
    this.deferred = false;
    this.consecutiveOfflineErrors = 0;
    this.sessionSystemFallback = false;
    this.savedForPreview = null;
    this.previewingVoice.set(null);
    this.ownerId.set(null);
    this.items.set([]);
    this.index.set(0);
    this.error.set(null);
    this.awayFromReader.set(false);
    this.sessionMeta.set(null);
    this.sessionActions.set(null);
    this.state.set("idle");
    this.syncNowPlaying("stopped");
  }
}

export const sipTts = new SipTtsController();
