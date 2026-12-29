/**
 * [INPUT]: depends on AudioPlayer/computed/signal from "nsh", sipApi from ../api/client, toFileUrl from ../utils/desktopFiles, activeEpisodeDetail/notify from ./appStore, effectiveSubtitleTargetLang/isChineseDominantTranscript from ./study, MediaVoicePreset from ../utils/ttsCatalog, and EpisodeDetail/TranscriptSegment from ../types
 * [OUTPUT]: exports mediaAudioTrack, dubPreparing, dubSpeakingIdx, dubAdaptiveVideoRate, selectMediaAudioTrack, syncMediaDubClock, notifyMediaDubSeek, stopMediaDubAudioOnly, and disposeMediaDubSession for true native-feeling multi-language video/podcast audio track playback
 * [POS]: Unified audio-track dubbing engine fused into MediaWorkspace's transport clock (video plays continuously with original stream muted at 0, pitch-preserved dynamic speech rate fitting, 8-sentence lookahead disk-cached MP3 prefetching, and elastic slow-glide at dense sentence boundaries so speech never overlaps, truncates, or freezes video)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { AudioPlayer, computed, signal } from "nsh";
import { sipApi } from "../api/client";
import type { EpisodeDetail, TranscriptSegment } from "../types";
import { toFileUrl } from "../utils/desktopFiles";
import type { MediaVoicePreset } from "../utils/ttsCatalog";
import { activeEpisodeDetail, notify } from "./appStore";
import { effectiveSubtitleTargetLang, isChineseDominantTranscript } from "./study";

/** Active dubbed audio track preset, or `null` when playing the video's original raw audio (`原声`). */
export const mediaAudioTrack = signal<MediaVoicePreset | null>(null);
export const isMediaDubActive = computed(() => mediaAudioTrack() !== null);
export const dubPreparing = signal(false);
export const dubSpeakingIdx = signal(-1);
/** Optional temporary video playback rate override when a dense sentence needs ~0.3-0.7s extra room to finish cleanly without pausing video. */
export const dubAdaptiveVideoRate = signal<number | null>(null);

const linesMemCache = new Map<string, string[]>();
const mp3FileCache = new Map<string, string>();
const mp3Inflight = new Map<string, Promise<string>>();
const MAX_MP3_MEM_CACHE = 240;

let activeEpisodeId = "";
let activeTrackLines: string[] = [];
let activeTrackKey = "";
let linesLoadingPromise: Promise<string[]> | null = null;

let dubPlayer: AudioPlayer | null = null;
let dubPausedMidSentence = false;
let lastCompletedIdx = -1;
let lastClockSec = -1;
let justSeeked = false;
let sessionGen = 0;

function clampRate(v: number): number {
  if (!Number.isFinite(v)) return 1.0;
  return Math.min(2.0, Math.max(0.5, Math.round(v * 100) / 100));
}

function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return 1.0;
  return Math.min(1.0, Math.max(0.0, v));
}

function mp3Key(voice: string, text: string): string {
  return `${voice}::${text.trim()}`;
}

function rememberMp3(key: string, fileUrl: string): void {
  if (mp3FileCache.has(key)) mp3FileCache.delete(key);
  mp3FileCache.set(key, fileUrl);
  if (mp3FileCache.size > MAX_MP3_MEM_CACHE) {
    const oldest = mp3FileCache.keys().next().value;
    if (oldest !== undefined) mp3FileCache.delete(oldest);
  }
}

async function ensureDubMp3(voice: string, rawText: string): Promise<string> {
  const clean = rawText.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const key = mp3Key(voice, clean);
  const hit = mp3FileCache.get(key);
  if (hit) return hit;
  const existing = mp3Inflight.get(key);
  if (existing) return existing;
  const job = sipApi
    .synthesizeBookTts({
      engine: "edge",
      protocol: "edge",
      voice,
      text: clean,
      rate: 1.0,
    })
    .then((res) => {
      const path = res.filePath || res.path || "";
      if (!path) throw new Error("未返回语音文件路径");
      const url = toFileUrl(path);
      rememberMp3(key, url);
      return url;
    })
    .finally(() => {
      mp3Inflight.delete(key);
    });
  mp3Inflight.set(key, job);
  return job;
}

function prefetchLookahead(voice: string, lines: string[], fromIdx: number, count = 8): void {
  if (!lines.length || fromIdx < 0) return;
  const end = Math.min(lines.length, fromIdx + count);
  const indices: number[] = [];
  for (let i = fromIdx; i < end; i++) {
    const txt = (lines[i] || "").trim();
    if (!txt) continue;
    if (!mp3FileCache.has(mp3Key(voice, txt))) {
      indices.push(i);
    }
  }
  if (!indices.length) return;
  // 3-way parallel lookahead synthesis so upcoming sentences are always warm on local SSD
  let cursor = 0;
  const worker = async () => {
    while (cursor < indices.length) {
      const idx = indices[cursor++];
      const txt = lines[idx];
      if (!txt) continue;
      try {
        await ensureDubMp3(voice, txt);
      } catch {
        // transient prefetch error; retried on demand if needed
      }
    }
  };
  for (let w = 0; w < Math.min(3, indices.length); w++) {
    void worker();
  }
}

function releaseDubPlayer(): void {
  const old = dubPlayer;
  dubPlayer = null;
  dubPausedMidSentence = false;
  dubSpeakingIdx.set(-1);
  dubAdaptiveVideoRate.set(null);
  if (old) {
    try {
      old.pause();
      old.dispose();
    } catch {
      // ignore dispose errors
    }
  }
}

export async function resolveDubLinesForDetail(
  detail: EpisodeDetail,
  targetLang: string
): Promise<string[]> {
  const epId = detail.episode.id;
  const segs = detail.transcript?.segments ?? [];
  if (!segs.length) return [];

  const low = targetLang.trim().toLowerCase();
  const origIsZh = isChineseDominantTranscript(detail);
  const rawOrigLang = (detail.transcript?.language || "").trim().toLowerCase();
  if (
    (low.startsWith("zh") && origIsZh) ||
    (!origIsZh && low === "en" && (!rawOrigLang || rawOrigLang.startsWith("en"))) ||
    (rawOrigLang && (rawOrigLang === low || rawOrigLang.startsWith(low + "-")))
  ) {
    return segs.map((s) => s.text.trim());
  }

  const curTarget = effectiveSubtitleTargetLang(detail).toLowerCase();
  const zh = detail.zh;
  const validZhCount = zh ? zh.filter((s) => Boolean(s && s.trim())).length : 0;
  if (
    zh &&
    zh.length >= segs.length &&
    validZhCount >= Math.max(1, Math.floor(segs.length * 0.85)) &&
    (curTarget === low || (curTarget.startsWith("zh") && low.startsWith("zh")))
  ) {
    return segs.map((s, i) => (zh[i]?.trim() ? zh[i]!.trim() : s.text.trim()));
  }

  const cacheKey = `${epId}::${low}::${segs.length}`;
  const mem = linesMemCache.get(cacheKey);
  if (mem && mem.length === segs.length) return mem;

  const res = await sipApi.translateEpisodeTtsLines(epId, targetLang, false);
  const lines = segs.map((s, i) => (res.lines[i]?.trim() ? res.lines[i]!.trim() : s.text.trim()));
  linesMemCache.set(cacheKey, lines);

  // Backfill EpisodeDetail.zh if untranslated and matching primary bilingual target
  const cur = activeEpisodeDetail();
  if (
    cur &&
    cur.episode.id === epId &&
    (!cur.zh || !cur.zh.some((x) => Boolean(x && x.trim()))) &&
    (curTarget === low || (curTarget.startsWith("zh") && low.startsWith("zh")))
  ) {
    activeEpisodeDetail.set({
      ...cur,
      zh: lines,
      zhEngine: res.source || "google",
      zhLang: res.lang || targetLang,
    });
  }
  return lines;
}

function findSegmentForTime(segs: TranscriptSegment[], t: number): number {
  if (!segs.length) return -1;
  // Binary / linear scan for segment owning [seg.start - 0.06, nextStart)
  for (let i = 0; i < segs.length; i++) {
    const start = segs[i].start;
    const nextStart = i + 1 < segs.length ? segs[i + 1].start : Math.max(segs[i].end + 0.8, start + 3.0);
    if (t >= start - 0.06 && t < nextStart) {
      return i;
    }
  }
  return -1;
}

export function notifyMediaDubSeek(targetSec?: number): void {
  sessionGen++;
  releaseDubPlayer();
  lastCompletedIdx = -1;
  justSeeked = true;
  if (typeof targetSec === "number" && Number.isFinite(targetSec)) {
    lastClockSec = targetSec;
  }
}

export function stopMediaDubAudioOnly(): void {
  sessionGen++;
  releaseDubPlayer();
  lastCompletedIdx = -1;
  lastClockSec = -1;
  justSeeked = true;
}

export function resetMediaDubForEpisodeChange(newEpisodeId: string | null): void {
  stopMediaDubAudioOnly();
  activeEpisodeId = newEpisodeId || "";
  activeTrackLines = [];
  activeTrackKey = "";
  linesLoadingPromise = null;
  dubPreparing.set(false);
}

export function disposeMediaDubSession(): void {
  resetMediaDubForEpisodeChange(null);
}

export async function selectMediaAudioTrack(
  preset: MediaVoicePreset | null,
  ctx: {
    detail: EpisodeDetail | null;
    timedSegs: TranscriptSegment[];
    currentTime: number;
    paused: boolean;
    startPlayback: () => void;
  }
): Promise<void> {
  sessionGen++;
  const myGen = sessionGen;
  releaseDubPlayer();
  lastCompletedIdx = -1;
  justSeeked = true;

  if (!preset) {
    mediaAudioTrack.set(null);
    activeTrackLines = [];
    activeTrackKey = "";
    dubPreparing.set(false);
    return;
  }

  mediaAudioTrack.set(preset);
  const det = ctx.detail;
  if (!det || !det.transcript || !det.transcript.segments.length) {
    dubPreparing.set(false);
    if (det && ctx.paused) ctx.startPlayback();
    return;
  }

  const epId = det.episode.id;
  const trackKey = `${epId}::${preset.targetLang}::${det.transcript.segments.length}`;
  dubPreparing.set(true);
  try {
    const lines = await resolveDubLinesForDetail(det, preset.targetLang);
    if (myGen !== sessionGen || mediaAudioTrack()?.id !== preset.id) return;
    activeEpisodeId = epId;
    activeTrackKey = trackKey;
    activeTrackLines = lines;

    const segs = ctx.timedSegs.length ? ctx.timedSegs : det.transcript.segments;
    let startIdx = findSegmentForTime(segs, ctx.currentTime);
    if (startIdx < 0) {
      startIdx = segs.findIndex((s) => s.start >= ctx.currentTime);
      if (startIdx < 0) startIdx = 0;
    }
    // Warm current sentence MP3 first so video + voice start instantaneously with zero silence gap
    if (lines[startIdx]) {
      await ensureDubMp3(preset.voice, lines[startIdx]).catch(() => {});
    }
    if (myGen !== sessionGen || mediaAudioTrack()?.id !== preset.id) return;
    prefetchLookahead(preset.voice, lines, startIdx, 8);
    dubPreparing.set(false);

    if (ctx.paused) {
      ctx.startPlayback();
    }
  } catch (e) {
    if (myGen === sessionGen) {
      dubPreparing.set(false);
      notify(`准备 ${preset.label} 音轨失败：${String(e)}`, "error");
    }
  }
}

export function syncMediaDubClock(params: {
  detail: EpisodeDetail | null;
  timedSegs: TranscriptSegment[];
  currentTime: number;
  paused: boolean;
  buffering: boolean;
  baseRate: number;
  volume: number;
}): void {
  const preset = mediaAudioTrack();
  if (!preset) return;
  const det = params.detail;
  const segs = params.timedSegs;
  if (!det || !segs.length) return;

  const epId = det.episode.id;
  const expectedKey = `${epId}::${preset.targetLang}::${segs.length}`;

  // Lazy-hydrate lines if user switched to a new episode while keeping an active dubbed audio track
  if (activeTrackKey !== expectedKey || activeTrackLines.length !== segs.length) {
    if (!linesLoadingPromise && !dubPreparing()) {
      const reqGen = sessionGen;
      dubPreparing.set(true);
      linesLoadingPromise = resolveDubLinesForDetail(det, preset.targetLang)
        .then((lines) => {
          if (reqGen === sessionGen && mediaAudioTrack()?.id === preset.id) {
            activeEpisodeId = epId;
            activeTrackKey = expectedKey;
            activeTrackLines = lines;
            const curIdx = Math.max(0, findSegmentForTime(segs, params.currentTime));
            prefetchLookahead(preset.voice, lines, curIdx, 8);
          }
          return lines;
        })
        .catch(() => [])
        .finally(() => {
          linesLoadingPromise = null;
          dubPreparing.set(false);
        });
    }
    return;
  }

  if (dubPlayer) {
    try {
      dubPlayer.volume = clampVolume(params.volume);
    } catch {
      // ignore
    }
  }

  // Pause dubbed voice in exact lockstep whenever video pauses or buffers
  if (params.paused || params.buffering) {
    dubAdaptiveVideoRate.set(null);
    if (dubPlayer && !dubPausedMidSentence) {
      try {
        dubPlayer.pause();
        dubPausedMidSentence = true;
      } catch {
        // ignore
      }
    }
    return;
  }

  const t = params.currentTime;
  const jumped = lastClockSec >= 0 && Math.abs(t - lastClockSec) > 1.35;
  lastClockSec = t;

  if (jumped) {
    sessionGen++;
    releaseDubPlayer();
    lastCompletedIdx = -1;
    justSeeked = true;
  }

  // Resume mid-sentence cleanly if unpaused within the same segment window
  if (dubPlayer && dubPausedMidSentence) {
    const curIdx = dubSpeakingIdx();
    const seg = curIdx >= 0 ? segs[curIdx] : undefined;
    const nextStart =
      curIdx >= 0 && curIdx + 1 < segs.length
        ? segs[curIdx + 1].start
        : (seg?.end ?? t) + 1.5;
    if (seg && t >= seg.start - 0.35 && t <= nextStart + 0.6) {
      dubPausedMidSentence = false;
      void dubPlayer.play().catch(() => {
        releaseDubPlayer();
      });
      return;
    }
    releaseDubPlayer();
  }

  // While a sentence is actively speaking, apply smooth elastic video pacing if dense speech needs ~0.3-0.7s extra room
  if (dubPlayer) {
    const curIdx = dubSpeakingIdx();
    if (curIdx >= 0 && curIdx < segs.length) {
      const seg = segs[curIdx];
      const nextStart = curIdx + 1 < segs.length ? segs[curIdx + 1].start : seg.end + 1.0;
      const segEnd = seg.end > seg.start + 0.35 ? seg.end : nextStart;
      const guardPoint = Math.min(segEnd, nextStart) - 0.18;
      if (t >= guardPoint) {
        const slow = clampRate(Math.max(0.5, params.baseRate * 0.5));
        if (dubAdaptiveVideoRate() !== slow) {
          dubAdaptiveVideoRate.set(slow);
        }
      }
    }
    return;
  }

  // No dubbed sentence currently playing -> restore normal user video rate
  if (dubAdaptiveVideoRate() !== null) {
    dubAdaptiveVideoRate.set(null);
  }

  const idx = findSegmentForTime(segs, t);
  if (idx < 0 || idx === lastCompletedIdx) return;

  const seg = segs[idx];
  const nextStart = idx + 1 < segs.length ? segs[idx + 1].start : Math.max(seg.end, seg.start + 3.5);
  const span = Math.max(0.8, nextStart - seg.start);

  // If entering mid-segment during continuous playback (not an explicit seek), avoid cramming a full sentence into <28% tail
  if (!justSeeked && lastCompletedIdx >= 0 && t - seg.start > Math.max(1.8, span * 0.72)) {
    lastCompletedIdx = idx;
    return;
  }
  justSeeked = false;

  const text = (activeTrackLines[idx] || "").trim();
  if (!text) {
    lastCompletedIdx = idx;
    return;
  }

  prefetchLookahead(preset.voice, activeTrackLines, idx + 1, 8);
  void startDubSegmentPlayback({
    gen: sessionGen,
    episodeId: epId,
    preset,
    idx,
    text,
    segStart: seg.start,
    nextStart,
    launchClockT: t,
    baseRate: params.baseRate,
    volume: params.volume,
  });
}

async function startDubSegmentPlayback(opts: {
  gen: number;
  episodeId: string;
  preset: MediaVoicePreset;
  idx: number;
  text: string;
  segStart: number;
  nextStart: number;
  launchClockT: number;
  baseRate: number;
  volume: number;
}): Promise<void> {
  dubSpeakingIdx.set(opts.idx);
  let fileUrl = "";
  try {
    fileUrl = await ensureDubMp3(opts.preset.voice, opts.text);
  } catch {
    if (opts.gen === sessionGen) {
      lastCompletedIdx = opts.idx;
      dubSpeakingIdx.set(-1);
    }
    return;
  }
  if (
    !fileUrl ||
    opts.gen !== sessionGen ||
    activeEpisodeId !== opts.episodeId ||
    mediaAudioTrack()?.id !== opts.preset.id
  ) {
    if (opts.gen === sessionGen) dubSpeakingIdx.set(-1);
    return;
  }

  // Estimate initial rate before `load` fires, then refine to exact MP3 duration in `load`
  const availTimelineSec = Math.max(0.95, opts.nextStart - Math.max(opts.segStart, lastClockSec));
  const estWords = opts.text.split(/\s+/).length;
  const estChars = [...opts.text].length;
  const isLatin = /[A-Za-z]/.test(opts.text) && estWords >= 3;
  const estNaturalDur = isLatin ? estWords / 2.65 : estChars / 4.3;
  const initRate = clampRate(
    Math.min(
      Math.max(1.5, opts.baseRate * 1.42),
      Math.max(opts.baseRate * 0.96, (estNaturalDur / availTimelineSec) * opts.baseRate)
    )
  );

  const player = new AudioPlayer(fileUrl, {
    rate: initRate,
    volume: clampVolume(opts.volume),
  });
  dubPlayer = player;
  dubPausedMidSentence = false;

  player.on("load", (l) => {
    if (dubPlayer !== player || opts.gen !== sessionGen) return;
    if (Number.isFinite(l.duration) && l.duration > 0.15) {
      const nowT = lastClockSec >= opts.segStart ? lastClockSec : opts.launchClockT;
      const remTimeline = Math.max(0.85, opts.nextStart - nowT);
      // Exact wall-clock fit: l.duration / ttsRate <= (remTimeline / baseRate) * 0.96
      const ideal = ((l.duration / remTimeline) * opts.baseRate) / 0.96;
      const minR = Math.max(0.5, opts.baseRate * 0.95);
      const maxR = Math.min(2.0, Math.max(1.52, opts.baseRate * 1.45));
      try {
        player.rate = clampRate(Math.min(maxR, Math.max(minR, ideal)));
      } catch {
        // ignore
      }
    }
  });

  player.on("end", () => {
    if (dubPlayer !== player) return;
    lastCompletedIdx = opts.idx;
    releaseDubPlayer();
  });

  player.on("error", () => {
    if (dubPlayer !== player) return;
    lastCompletedIdx = opts.idx;
    releaseDubPlayer();
  });

  try {
    await player.play();
  } catch {
    if (dubPlayer === player) {
      lastCompletedIdx = opts.idx;
      releaseDubPlayer();
    }
  }
}
