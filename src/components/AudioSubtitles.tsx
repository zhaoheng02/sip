/**
 * [INPUT]: MediaWorkspace 提供校准段落、试听时间和跳转。audioCues 配对双语句子。WordCard 提供 LookupSentence、openWordCard 与 PronounceButton。
 * [OUTPUT]: 未识别的音频区间显示转写状态。AudioSubtitles 与通用 DesktopSubtitleWindow（及播客包装 DesktopSubtitles）按行共用字幕字体和英文字体设置，通过 desktopSubtitleOwner 确保全局唯一悬浮字幕窗。导出 podcastDesktopCaption 供 GlobalMiniPlayer 播客模式复用。桌面字幕默认使用自适应深色半透明胶囊底板（支持切换透明无底），句间静音不关窗并显式持久化拖动位置（仅完全离屏时拉回），悬停带 350ms 移出宽限期并提供播放、倍速、字号 A-/A+、底板切换与调色控件。双端英文行均支持点词查词、发音与收藏（桌面端原地弹出迷你词卡并导出 desktopWordCardVisible）。主窗口随听字幕悬停微岛使用 Monitor 图标弹出，去除卡片顶部干扰 Tooltip，弹出后互斥显示收回提示条。
 * [POS]: 音频双栏视图优先显示完整当前句。共用字幕偏好与译文，不请求转写，也不启动第二个播放器。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, colorScheme, computed, signal, Storage, Text, View } from "nsh";
import { ColorArea, ColorPicker, ColorSlider, ColorSwatch } from "nsh/base";
import { currentWindow, displays, Window, type Display, type WindowState } from "nsh/desktop";
import type { JSX } from "nsh/jsx-runtime";
import { sipApi } from "../api/client";
import type { EpisodeDetail, TranscriptSegment, VocabLookupResult } from "../types";
import { companionPrefs, notify, sipSettings, updateSipTypography, vocabBook } from "../store/appStore";
import { audioCues, captionLines, type AudioCue } from "../utils/audioCues";
import { isNonChineseText } from "../utils/bilingual";
import { bumpKnownWordsTick } from "../utils/difficultWords";
import { resolveEnglishFontFamily, resolveEnglishFontSize, resolveFontFamily } from "../utils/fonts";
import { formatClock } from "../utils/format";
import { hudDisplay } from "../utils/hudPlacement";
import { t } from "../utils/i18n";
import { isDarkHex, normalizeSubColor, SUB_COLOR_SWATCHES } from "../utils/subtitleColors";
import { isLiveGap } from "../utils/subtitlePieces";
import { isCjk } from "../utils/subtitleText";
import { activeThemePalette } from "../utils/tokens";
import { Bookmark, Check, ChevronLeft, Ico, Layers, Minus, Monitor, Palette, Plus, RotateCcw, X } from "./Icons";
import { formatRate, MAX_PLAYBACK_RATE, MEDIA_RATES, MIN_PLAYBACK_RATE, stepRate } from "./PlaybackControls";
import { SipSpinner } from "./SipArt";
import { SipIconButton } from "./SipChrome";
import { SipTooltip } from "./SipTooltip";
import {
  englishTerm,
  LookupSentence,
  openWordCard,
  PronounceButton,
  wordCardsEnabled,
  type WordSource,
} from "./WordCard";

interface AudioTimeline {
  detail: () => EpisodeDetail;
  lines: () => TranscriptSegment[];
  index: () => number;
  time: () => number;
  isTranscribing?: () => boolean;
}

const SUB_FONT_MIN = 12;
const SUB_FONT_MAX = 32;
const HOVER_LINGER_MS = 350;

function audioTrack(props: AudioTimeline, compact: () => boolean) {
  // 进度条拖动只预览。处在无声片段时不把上句一直留在屏幕上。
  const row = computed(() => {
    const playing = props.index();
    if (playing >= 0) return playing;
    const lines = props.lines();
    const at = props.time();
    let lo = 0, hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lines[mid].start < at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  });
  const cues = (i: number) => audioCues(
    props.lines()[i], props.detail().zh?.[i], props.detail().study, compact(),
  );
  const current = computed(() => cues(row()));
  const following = computed(() => cues(row() + 1));
  const piece = computed(() => {
    const parts = current();
    if (parts.length < 2) return 0;
    const at = props.time();
    let i = 0;
    while (i + 1 < parts.length && parts[i + 1].start <= at) ++i;
    return i;
  });
  const now = computed(() => current()[piece()]);
  const seg = computed(() => props.lines()[row()]);
  const waiting = computed(() => props.index() < 0 && props.time() > 0);
  const inLiveGap = computed(() => {
    if (props.index() >= 0 || !props.isTranscribing?.()) return false;
    const lines = props.lines();
    const heard = lines.reduce((m, s) => Math.max(m, s.end), 0);
    return isLiveGap(lines, heard, props.time());
  });
  const next = computed(() => current()[piece() + 1] ?? following()[0]);
  const nextSeg = computed(() => (current()[piece() + 1] ? props.lines()[row()] : props.lines()[row() + 1]));
  return { now, seg, waiting, next, nextSeg, inLiveGap };
}

function cueWordSource(detail: EpisodeDetail, cue: AudioCue, seg?: TranscriptSegment): WordSource {
  const ep = detail.episode;
  return {
    sentence: cue.orig,
    sentenceZh: cue.zh,
    episodeId: ep.id,
    episodeTitle: ep.title,
    showTitle: detail.show?.title || ep.showTitle || "",
    start: cue.start,
    end: Math.max(cue.start, seg?.end ?? cue.start),
  };
}

function subtitleLines(cue: AudioCue) {
  return captionLines(cue, sipSettings().subtitleMode, sipSettings().subtitleOrder !== "orig-first");
}

function usesEnglishFont(text: string) {
  return (!isCjk(text) && /[a-z]/i.test(text)) || isNonChineseText(text);
}

function canLookupLine(text: string) {
  return wordCardsEnabled() && /[A-Za-z]/.test(text);
}

function subtitleFontFamily(foreign: boolean) {
  const font = companionPrefs().subtitleFont;
  return foreign ? resolveEnglishFontFamily(sipSettings().englishFontFamily, font) : resolveFontFamily(font);
}

function subtitleFontSize(nominal: number, foreign: boolean) {
  return foreign ? resolveEnglishFontSize(nominal, sipSettings().englishFontSizeOffset, SUB_FONT_MIN, SUB_FONT_MAX) : nominal;
}

function cycleSubtitleMode() {
  const current = sipSettings().subtitleMode || "bilingual";
  const next = current === "bilingual" ? "zh" : current === "zh" ? "en" : "bilingual";
  void updateSipTypography({ subtitleMode: next });
}

function subtitleModeLabel() {
  const current = sipSettings().subtitleMode || "bilingual";
  if (current === "zh") return t("reader.modeZh");
  if (current === "en") return t("reader.modeOriginal");
  return t("reader.modeBilingual");
}

function stepSubFont(delta: number) {
  const current = sipSettings().subtitleFontSize || 15;
  const next = Math.max(SUB_FONT_MIN, Math.min(SUB_FONT_MAX, current + delta));
  if (next !== current) void updateSipTypography({ subtitleFontSize: next });
}

const colorKey = "sip.desktopSubtitles.color.v1";
const backdropKey = "sip.desktopSubtitles.backdrop.v1";
const autoFloatKey = "sip.desktopSubtitles.autoFloat.v1";
const posKey = "sip.desktopSubtitles.pos.v1";

export type DesktopBackdropMode = "pill" | "transparent";
export interface DesktopSubtitlePos {
  x: number;
  y: number;
  displayId?: string;
}

const savedColor = signal<string | undefined>(undefined);
const backdropMode = signal<DesktopBackdropMode>("pill");
const autoFloatEnabled = signal(true);
const savedPos = signal<DesktopSubtitlePos | null>(null);
let prefsLoaded = false;

function parseSavedPos(raw: string | null | undefined): DesktopSubtitlePos | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Partial<DesktopSubtitlePos>;
    if (typeof obj.x === "number" && Number.isFinite(obj.x) && typeof obj.y === "number" && Number.isFinite(obj.y)) {
      return {
        x: Math.round(obj.x),
        y: Math.round(obj.y),
        displayId: typeof obj.displayId === "string" ? obj.displayId : undefined,
      };
    }
  } catch {
    // ignore invalid stored position
  }
  return null;
}

function loadDesktopPrefs() {
  if (prefsLoaded) return;
  prefsLoaded = true;
  void Storage.getItem(colorKey).then(value => {
    if (!savedColor()) savedColor.set(normalizeSubColor(value));
  }).catch(() => { prefsLoaded = false; });
  void Storage.getItem(backdropKey).then(value => {
    if (value === "pill" || value === "transparent") backdropMode.set(value);
  }).catch(() => { prefsLoaded = false; });
  void Storage.getItem(autoFloatKey).then(value => {
    if (value === "0" || value === "1") autoFloatEnabled.set(value === "1");
  }).catch(() => { prefsLoaded = false; });
  void Storage.getItem(posKey).then(value => {
    const parsed = parseSavedPos(value);
    if (parsed && !savedPos()) savedPos.set(parsed);
  }).catch(() => { prefsLoaded = false; });
}

export function desktopBackdropMode(): DesktopBackdropMode {
  loadDesktopPrefs();
  return backdropMode();
}

export function toggleDesktopBackdrop() {
  loadDesktopPrefs();
  const next: DesktopBackdropMode = backdropMode() === "pill" ? "transparent" : "pill";
  backdropMode.set(next);
  void Storage.setItem(backdropKey, next).catch(() => {});
}

export function desktopAutoFloat(): boolean {
  loadDesktopPrefs();
  return autoFloatEnabled();
}

export function setDesktopAutoFloat(enabled: boolean) {
  loadDesktopPrefs();
  autoFloatEnabled.set(enabled);
  void Storage.setItem(autoFloatKey, enabled ? "1" : "0").catch(() => {});
}

// -------- 桌面悬浮字幕原地迷你词卡状态 --------
interface DesktopWordState {
  term: string;
  source: WordSource;
  loading: boolean;
  result: VocabLookupResult | null;
  failed: boolean;
  saving: boolean;
  saved: boolean;
}

const desktopWord = signal<DesktopWordState | null>(null);
let desktopLookupVer = 0;

export function desktopWordCardVisible(): boolean {
  return desktopWord() !== null;
}

function closeDesktopWordCard() {
  desktopLookupVer++;
  desktopWord.set(null);
}

function isWordAlreadySaved(term: string): boolean {
  const key = term.trim().toLowerCase();
  if (!key) return false;
  return (vocabBook()?.words ?? []).some(
    w => w.word.trim().toLowerCase() === key || (w.forms ?? []).some(f => f.trim().toLowerCase() === key),
  );
}

function openDesktopWordCard(src: WordSource, selected: string) {
  if (!wordCardsEnabled()) return;
  const term = englishTerm(selected);
  if (!term) return;
  const ticket = ++desktopLookupVer;
  desktopWord.set({
    term,
    source: src,
    loading: true,
    result: null,
    failed: false,
    saving: false,
    saved: isWordAlreadySaved(term),
  });
  void sipApi.lookupVocab(term, src.sentence.slice(0, 420)).then(entry => {
    if (ticket !== desktopLookupVer) return;
    const resolved = entry.word || term;
    desktopWord.set({
      term: resolved,
      source: src,
      loading: false,
      result: entry.source !== "manual" ? entry : null,
      failed: entry.source === "manual",
      saving: false,
      saved: isWordAlreadySaved(resolved) || isWordAlreadySaved(term),
    });
  }).catch(() => {
    if (ticket !== desktopLookupVer) return;
    const cur = desktopWord();
    if (cur) desktopWord.set({ ...cur, loading: false, failed: true });
  });
}

async function saveDesktopWord() {
  const cur = desktopWord();
  if (!cur || cur.loading || cur.saving || cur.saved) return;
  const ticket = desktopLookupVer;
  desktopWord.set({ ...cur, saving: true });
  try {
    const entry = cur.result;
    const book = await sipApi.addVocabWord({
      sentence: cur.source.sentence,
      episodeId: cur.source.episodeId,
      episodeTitle: cur.source.episodeTitle,
      showTitle: cur.source.showTitle,
      start: cur.source.start,
      end: cur.source.end,
      word: entry?.word || cur.term,
      surface: cur.term,
      ipa: entry?.ipa,
      tag: entry?.tag,
      meaning: entry?.meaning?.trim() || "待补充释义",
    });
    vocabBook.set(book);
    bumpKnownWordsTick();
    if (ticket === desktopLookupVer) {
      desktopWord.set({ ...cur, saving: false, saved: true });
    }
    notify(t("media.savedToVocab"));
  } catch {
    if (ticket === desktopLookupVer) {
      desktopWord.set({ ...cur, saving: false });
    }
    notify("收藏失败，请重试", "error");
  }
}

function openFullWordCardFromDesktop() {
  const cur = desktopWord();
  if (!cur) return;
  const { source, term } = cur;
  closeDesktopWordCard();
  openWordCard(source, term);
  Window.get("main")?.focus();
}

function rectVisibleOnAny(x: number, y: number, w: number, h: number, allScreens: readonly Display[]) {
  return allScreens.some(d => {
    const a = d.visibleBounds ?? d.bounds;
    const overlapW = Math.min(x + w, a.origin.x + a.size.width) - Math.max(x, a.origin.x);
    const overlapH = Math.min(y + h, a.origin.y + a.size.height) - Math.max(y, a.origin.y);
    return overlapW >= 40 && overlapH >= 24;
  });
}

function createLingerHover(onLeave: () => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  cleanup(clear);
  return {
    cancel: clear,
    schedule: () => {
      clear();
      timer = setTimeout(() => {
        timer = null;
        onLeave();
      }, HOVER_LINGER_MS);
    },
  };
}

function DesktopColorPicker(props: {
  compact: () => boolean;
  color: () => string;
  preview: (color: string) => void;
}) {
  const swatches = [...SUB_COLOR_SWATCHES, { id: "black", hex: "#14161a" }];
  const thumb = "w-3.5 h-3.5 rounded-full border-2 border-white shadow-sm";
  return <ColorPicker class={props.compact() ? "items-center gap-1" : "flex-row items-center gap-2"}
    value={props.color()} format="hex"
    onChange={({ formatted }) => props.preview(formatted)}
    onChangeEnd={({ formatted }) => {
      const color = normalizeSubColor(formatted);
      if (!color) return;
      savedColor.set(color);
      void Storage.setItem(colorKey, color).catch(() => notify(t("media.colorSaveFailed"), "error"));
    }}>
    <View class={props.compact() ? "flex-row gap-1" : "flex-row gap-2"}>
      <Each of={swatches}>{swatch =>
        <ColorSwatch testID={"desktop-color-" + swatch().id} color={swatch().hex}
          class="w-6 h-6 items-center justify-center rounded-full border border-black/15"
          style={{ cursor: "pointer" }}>
          <If when={props.color() === swatch().hex}>
            <Ico icon={Check} size={14} class={isDarkHex(swatch().hex) ? "text-white" : "text-black"} />
          </If>
        </ColorSwatch>
      }</Each>
    </View>
    <View class="flex-row items-center gap-2">
      <ColorArea testID="desktop-color-area" accessibilityLabel={t("media.saturationBrightness")}
        class={props.compact() ? "w-24 h-8" : "w-28 h-8"} panelClass="rounded-md" thumbClass={thumb} fillThumb />
      <ColorSlider testID="desktop-color-hue" accessibilityLabel={t("media.hue")} channel="hue"
        class={(props.compact() ? "w-24" : "w-28") + " h-7 justify-center px-2"} trackClass="h-3 rounded-full" thumbClass={thumb} fillThumb />
    </View>
  </ColorPicker>;
}

function FontStepButton(props: {
  testID: string;
  label: string;
  accessibilityLabel: string;
  disabled: () => boolean;
  onPress: () => void;
}) {
  return <View testID={props.testID} role="button"
    accessibilityLabel={props.accessibilityLabel}
    accessibilityState={{ disabled: props.disabled() }}
    tooltip={<SipTooltip label={props.accessibilityLabel} placement="top" disabled={props.disabled} />}
    onPress={() => { if (!props.disabled()) props.onPress(); }}
    style={{ cursor: props.disabled() ? "default" : "pointer", opacity: props.disabled() ? 0.4 : 1 }}
    class="h-[24px] min-w-[26px] px-1.5 items-center justify-center rounded-md border border-border bg-card hover:bg-accent active:opacity-75">
    <Text class="text-[11px] font-medium text-foreground">{props.label}</Text>
  </View>;
}

function DesktopMiniWordCard(props: { compact: () => boolean }) {
  const state = desktopWord;
  return <If when={state()}>{w =>
    <View testID="desktop-word-card" desktop={{ windowDrag: false }}
      class="rounded-2xl border border-border bg-card px-3.5 py-2.5 shadow-lg gap-1.5"
      style={{ maxWidth: props.compact() ? 304 : 420, minWidth: props.compact() ? 248 : 300 }}>
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
          <Text testID="desktop-word-term" class="text-[14px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
            {w().result?.word || w().term}
          </Text>
          <If when={Boolean(w().result?.ipa)}>
            <Text class="text-[11.5px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
              {w().result?.ipa}
            </Text>
          </If>
          <PronounceButton word={w().result?.word || w().term} testID="desktop-word-pronounce" />
        </View>
        <SipIconButton testID="desktop-word-close" icon={X} iconSize={14}
          accessibilityLabel="关闭词卡" onPress={closeDesktopWordCard} />
      </View>
      <If when={w().loading} else={
        <Text testID="desktop-word-meaning" class="text-[12.5px] leading-snug text-foreground" style={{ numberOfLines: 3 }}>
          {w().result?.meaning?.trim() || (w().failed ? "暂无释义，可打开完整词卡补充" : "暂无释义")}
        </Text>
      }>
        <View class="flex-row items-center gap-2 py-0.5">
          <SipSpinner size={12} color="rgba(233,111,26,0.9)" trackColor="rgba(233,111,26,0.2)" />
          <Text class="text-[12px] text-muted-foreground">{t("media.lookingUpWord")}</Text>
        </View>
      </If>
      <View class="flex-row items-center justify-end gap-2 pt-0.5">
        <View testID="desktop-word-full" role="button"
          accessibilityLabel={t("media.fullWordCard")}
          onPress={openFullWordCardFromDesktop}
          style={{ cursor: "pointer" }}
          class="h-[26px] px-2.5 items-center justify-center rounded-lg border border-border bg-muted/60 hover:bg-accent active:opacity-75">
          <Text class="text-[11.5px] font-medium text-foreground">{t("media.fullWordCard")}</Text>
        </View>
        <View testID="desktop-word-save" role="button"
          accessibilityLabel={t(w().saved ? "media.savedToVocab" : "media.saveToVocab")}
          accessibilityState={{ disabled: w().loading || w().saving || w().saved, selected: w().saved }}
          onPress={() => void saveDesktopWord()}
          style={{
            cursor: w().loading || w().saving || w().saved ? "default" : "pointer",
            opacity: w().loading ? 0.5 : 1,
          }}
          class={w().saved
            ? "h-[26px] flex-row items-center gap-1 px-2.5 rounded-lg bg-sip-dot/15"
            : "h-[26px] flex-row items-center gap-1 px-2.5 rounded-lg bg-foreground hover:opacity-90 active:opacity-75"}>
          <If when={w().saving} else={
            <Ico icon={w().saved ? Check : Bookmark} size={12}
              class={w().saved ? "text-sip-accent" : "text-background"} />
          }>
            <SipSpinner size={11} color="#ffffff" trackColor="rgba(255,255,255,0.25)" />
          </If>
          <Text class={w().saved ? "text-[11.5px] font-medium text-sip-accent" : "text-[11.5px] font-medium text-background"}>
            {t(w().saved ? "media.savedToVocab" : "media.saveToVocab")}
          </Text>
        </View>
      </View>
    </View>
  }</If>;
}

export const desktopSubtitleOwner = signal<"media" | "mini" | null>(null);

export interface DesktopSubtitleWindowProps {
  lines: () => string[];
  wordSource: () => WordSource | null;
  playbackControls: () => JSX.Element;
  paused: () => boolean;
  rate: () => number;
  rates?: readonly number[];
  changeRate: (rate: number) => void;
  close: () => void;
}

export function podcastDesktopCaption(
  detail: () => EpisodeDetail | null,
  lines: () => TranscriptSegment[],
  index: () => number,
  time: () => number
): { lines: () => string[]; wordSource: () => WordSource | null } {
  const row = computed(() => {
    const playing = index();
    if (playing >= 0) return playing;
    const list = lines();
    const at = time();
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].start < at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  });
  const current = computed(() => {
    const det = detail();
    if (!det) return [];
    const r = row();
    return audioCues(lines()[r], det.zh?.[r], det.study, true);
  });
  const piece = computed(() => {
    const parts = current();
    if (parts.length < 2) return 0;
    const at = time();
    let i = 0;
    while (i + 1 < parts.length && parts[i + 1].start <= at) ++i;
    return i;
  });
  const now = computed(() => current()[piece()]);
  const seg = computed(() => lines()[row()]);
  return {
    lines: computed(() => {
      const cue = index() >= 0 ? now() : undefined;
      return cue ? subtitleLines(cue) : [];
    }),
    wordSource: computed(() => {
      const det = detail();
      const cue = index() >= 0 ? now() : undefined;
      return det && cue ? cueWordSource(det, cue, seg()) : null;
    }),
  };
}

export function DesktopSubtitleWindow(props: DesktopSubtitleWindowProps) {
  const allScreens = displays();
  const screen = hudDisplay(allScreens, currentWindow().state()?.display?.id);
  if (!screen) return null;
  loadDesktopPrefs();
  cleanup(closeDesktopWordCard);
  const { origin, size } = screen.visibleBounds ?? screen.bounds;
  const width = Math.min(820, Math.floor(size.width * 0.9));
  // 恢复的浮窗宽度与当前显示器宽度可以不同。工具栏以实测值分行。
  const panelWidth = signal(width);
  const compact = computed(() => panelWidth() < 580);
  const rateList = () => props.rates ?? MEDIA_RATES;
  const rates = computed(() => {
    const list = rateList();
    if (list.length <= 4) return [list];
    const half = Math.ceil(list.length / 2);
    return [list.slice(0, half), list.slice(half)];
  });
  const fallbackPosition = {
    x: Math.round(origin.x + (size.width - width) / 2),
    y: Math.round(origin.y + Math.max(0, size.height - (width < 580 ? 280 : 224))),
  };
  const persisted = savedPos();
  const initialPosition = persisted && rectVisibleOnAny(persisted.x, persisted.y, width, 90, allScreens)
    ? { x: persisted.x, y: persisted.y }
    : fallbackPosition;

  let posTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSavedX = persisted?.x ?? initialPosition.x;
  let lastSavedY = persisted?.y ?? initialPosition.y;
  cleanup(() => {
    if (posTimer !== null) {
      clearTimeout(posTimer);
      posTimer = null;
    }
  });

  function persistPos(x: number, y: number, displayId?: string) {
    const rx = Math.round(x);
    const ry = Math.round(y);
    if (Math.abs(rx - lastSavedX) < 2 && Math.abs(ry - lastSavedY) < 2) return;
    lastSavedX = rx;
    lastSavedY = ry;
    const next: DesktopSubtitlePos = { x: rx, y: ry, displayId };
    savedPos.set(next);
    if (posTimer !== null) clearTimeout(posTimer);
    posTimer = setTimeout(() => {
      posTimer = null;
      void Storage.setItem(posKey, JSON.stringify(next)).catch(() => {});
    }, 250);
  }

  function fitPanel({ bounds }: Pick<WindowState, "bounds">) {
    const panel = Window.get("desktop-subtitles");
    const screens = displays();
    const display = panel?.state()?.display ?? screen;
    if (!panel || !display) return;
    const area = display.visibleBounds ?? display.bounds;
    const { x, y } = bounds.origin;
    const maxW = Math.floor(area.size.width * 0.9);
    const needsResize = bounds.size.width > maxW;
    const visible = rectVisibleOnAny(x, y, bounds.size.width, bounds.size.height, screens);
    if (!visible || needsResize) {
      const w = Math.min(bounds.size.width, maxW);
      const left = Math.max(area.origin.x, Math.min(x, area.origin.x + area.size.width - w));
      const top = Math.max(area.origin.y, Math.min(y, area.origin.y + area.size.height - bounds.size.height));
      panel.setBounds({ origin: { x: left, y: top }, size: { width: w } });
      persistPos(left, top, display.id);
      return;
    }
    persistPos(x, y, display.id);
  }

  const lines = props.lines;
  const wordSrc = props.wordSource;
  const baseFont = () => sipSettings().subtitleFontSize || 15;
  const fontSize = () => Math.min(26, baseFont() + 6);
  function desktopSize(text: string, index: number, foreign: boolean) {
    const requested = subtitleFontSize(fontSize() - index * 3, foreign);
    if (!compact()) return requested;
    // 窄屏每种语言至多三行。按字宽估算上限，为英文整词折行留余量。
    const units = Math.max(1, text.length * (foreign ? 0.57 : 1));
    const fit = Math.floor((panelWidth() - 36) * 2.8 / units);
    return Math.min(requested, Math.max(13, Math.min(21, fit)));
  }
  const menu = signal<"playback" | "rate" | "color" | null>(null);
  const toolbar = computed(() => {
    if (desktopWord()) return null;
    return menu() ?? (props.paused() && !lines().length ? "playback" : null);
  });
  const preview = signal<string | undefined>(undefined);
  const ink = () => preview() ?? savedColor() ?? "#ffffff";
  const pillOn = () => backdropMode() === "pill";
  const outline = computed(() => {
    if (pillOn()) {
      return isDarkHex(ink())
        ? "0 1px 2px rgba(255,255,255,0.4)"
        : "0 1px 2px rgba(0,0,0,0.45)";
    }
    const edge = isDarkHex(ink()) ? "rgba(255,255,255,0.98)" : "rgba(0,0,0,0.98)";
    const glow = isDarkHex(ink()) ? "rgba(255,255,255,0.75)" : "rgba(0,0,0,0.75)";
    return `0 0 2px ${edge}, 0 1px 4px ${edge}, 0 0 8px ${glow}`;
  });
  const lineColor = (index: number) => {
    const base = ink();
    if (pillOn() && index > 0 && base.toLowerCase() === "#ffffff") {
      return "rgba(255, 255, 255, 0.82)";
    }
    return base;
  };
  const backdropTooltip = () =>
    t(pillOn() ? "media.desktopBackdropTransparent" : "media.desktopBackdropPill");

  const hover = createLingerHover(() => {
    if (desktopWord()) return;
    menu.set(null);
    preview.set(undefined);
  });

  function showPlayback() {
    hover.cancel();
    preview.set(undefined);
    menu.set("playback");
  }

  function handleClose() {
    closeDesktopWordCard();
    props.close();
  }

  function controlExtras() {
    return <>
      <View testID="desktop-rate" role="button" accessibilityLabel={t("media.playbackRate")}
        tooltip={<SipTooltip label={t("media.playbackRate")} placement="top" />}
        onPress={() => menu.set("rate")} style={{ cursor: "pointer" }}
        class="h-[26px] min-w-[36px] px-2 items-center justify-center rounded-md border border-border bg-card hover:bg-accent active:opacity-75">
        <Text class="text-[11px] font-mono text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{formatRate(props.rate())}</Text>
      </View>
      <FontStepButton testID="desktop-font-dec" label="A-"
        accessibilityLabel={t("media.smallerSubFont")}
        disabled={() => baseFont() <= SUB_FONT_MIN}
        onPress={() => stepSubFont(-1)} />
      <FontStepButton testID="desktop-font-inc" label="A+"
        accessibilityLabel={t("media.largerSubFont")}
        disabled={() => baseFont() >= SUB_FONT_MAX}
        onPress={() => stepSubFont(1)} />
      <SipIconButton testID="desktop-backdrop-toggle" icon={Layers} iconSize={15}
        active={pillOn} tooltipPlacement="top"
        tooltip={backdropTooltip}
        accessibilityLabel={backdropTooltip()}
        iconClass={() => pillOn() ? "text-sip-accent" : "text-muted-foreground"}
        onPress={toggleDesktopBackdrop} />
      <SipIconButton testID="desktop-color" icon={Palette} iconSize={16}
        tooltipPlacement="top" tooltip={t("media.captionColor")}
        accessibilityLabel={t("media.captionColor")} onPress={() => menu.set("color")} />
    </>;
  }

  return <Window id="desktop-subtitles" kind="panel" title={t("media.desktopSubtitles")}
    open={true} onOpenChange={handleClose}
    display={screen.id} defaultPosition={initialPosition} defaultSize={{ width, height: 128 }}
    sizeToContent="height" onBoundsChange={fitPanel} frame="none" transparent shadow={false}
    level="floating" workspaces="all" focusable={false} activate={false} resizable={false} taskbar={false}>
    <View testID="desktop-panel"
      onMouseEnter={() => { hover.cancel(); if (!menu() && !desktopWord()) showPlayback(); }}
      onLayout={event => panelWidth.set(event.bounds.size.width)}
      onMouseLeave={hover.schedule}>
      <View class={(desktopWord() ? "pb-1.5" : toolbar() === "rate" ? "min-h-[54px] pb-1.5" : compact() ? "h-[88px]" : "h-[54px]") + " items-center justify-center"}>
        <If when={desktopWord()} else={
          <If when={toolbar()}>
            <View testID="desktop-controls" desktop={{ windowDrag: false }}
              class={(compact() ? "gap-1 px-1.5" : "gap-1.5 px-2") +
                " py-1.5 items-center rounded-2xl border border-border bg-sidebar shadow-sm " +
                (compact() ? "flex-col" : "flex-row")}>
              <If when={toolbar() === "playback"} else={
                <View class="flex-row items-center gap-1.5">
                  <SipIconButton testID="desktop-return" icon={ChevronLeft}
                    accessibilityLabel={t("media.playbackControls")} onPress={showPlayback} />
                  <If when={toolbar() === "rate"}>
                    <View class="flex-col items-center gap-1">
                      <View class="flex-row items-center gap-1.5">
                        <View
                          testID="desktop-rate-dec"
                          role="button"
                          accessibilityLabel="减慢 0.05 倍"
                          style={{ cursor: props.rate() <= MIN_PLAYBACK_RATE ? "default" : "pointer", opacity: props.rate() <= MIN_PLAYBACK_RATE ? 0.35 : 1 }}
                          onPress={() => { if (props.rate() > MIN_PLAYBACK_RATE) props.changeRate(stepRate(props.rate(), -1)); }}
                          class="w-6 h-6 rounded-md border border-border bg-card items-center justify-center hover:bg-accent active:opacity-75"
                        >
                          <Ico icon={Minus} size={11} class="text-foreground" />
                        </View>
                        <Text class="text-xs font-semibold text-foreground min-w-[44px] text-center" style={{ fontVariant: ["tabular-nums"] }}>
                          {formatRate(props.rate())}
                        </Text>
                        <View
                          testID="desktop-rate-inc"
                          role="button"
                          accessibilityLabel="加快 0.05 倍"
                          style={{ cursor: props.rate() >= MAX_PLAYBACK_RATE ? "default" : "pointer", opacity: props.rate() >= MAX_PLAYBACK_RATE ? 0.35 : 1 }}
                          onPress={() => { if (props.rate() < MAX_PLAYBACK_RATE) props.changeRate(stepRate(props.rate(), 1)); }}
                          class="w-6 h-6 rounded-md border border-border bg-card items-center justify-center hover:bg-accent active:opacity-75"
                        >
                          <Ico icon={Plus} size={11} class="text-foreground" />
                        </View>
                      </View>
                      <Each of={rates()}>{row =>
                        <View class="flex-row items-center gap-0.5">
                          <Each of={row()}>{rate =>
                            <View testID={"desktop-rate-" + rate()} role="button" accessibilityLabel={formatRate(rate())}
                              accessibilityState={{ selected: Math.abs(rate() - props.rate()) < 0.001 }} style={{ cursor: "pointer" }}
                              onPress={() => { props.changeRate(rate()); showPlayback(); }}
                              class={Math.abs(rate() - props.rate()) < 0.001
                                ? "h-6 px-2 rounded-md justify-center bg-sip-dot/15 active:opacity-75"
                                : "h-6 px-2 rounded-md justify-center hover:bg-accent active:opacity-75"}>
                              <Text class={Math.abs(rate() - props.rate()) < 0.001 ? "text-[11px] text-sip-accent font-semibold" : "text-[11px] text-foreground"} style={{ fontVariant: ["tabular-nums"] }}>
                                {formatRate(rate())}
                              </Text>
                            </View>
                          }</Each>
                        </View>
                      }</Each>
                    </View>
                  </If>
                  <If when={toolbar() === "color"}>
                    <DesktopColorPicker compact={compact} color={ink} preview={color => preview.set(color)} />
                  </If>
                  <View class="h-4 w-px bg-border" />
                  <SipIconButton testID="desktop-subtitle-close" icon={X} iconSize={15}
                    tooltipPlacement="top" tooltip={t("media.hideDesktopSubs")}
                    accessibilityLabel={t("media.hideDesktopSubs")} onPress={handleClose} />
                </View>
              }>
                <If when={compact()} else={
                  <>
                    {props.playbackControls()}
                    {controlExtras()}
                    <View class="h-4 w-px bg-border" />
                    <SipIconButton testID="desktop-subtitle-close" icon={X} iconSize={15}
                      tooltipPlacement="top" tooltip={t("media.hideDesktopSubs")}
                      accessibilityLabel={t("media.hideDesktopSubs")} onPress={handleClose} />
                  </>
                }>
                  <View class="flex-row items-center gap-1">
                    {props.playbackControls()}
                    <View class="h-4 w-px bg-border" />
                    <SipIconButton testID="desktop-subtitle-close" icon={X} iconSize={15}
                      tooltipPlacement="top" tooltip={t("media.hideDesktopSubs")}
                      accessibilityLabel={t("media.hideDesktopSubs")} onPress={handleClose} />
                  </View>
                  <View class="flex-row items-center gap-1">
                    {controlExtras()}
                  </View>
                </If>
              </If>
            </View>
          </If>
        }>
          <DesktopMiniWordCard compact={compact} />
        </If>
      </View>
      <View testID="desktop-current" accessibilityLabel={lines().join(" ")}
        desktop={{ windowDrag: true }} style={{ cursor: "grab", minHeight: compact() ? 66 : 74 }}
        class={compact() ? "items-center justify-center px-2 pb-2" : "items-center justify-center px-6 pb-2"}>
        <If when={lines().length > 0}>
          <View testID="desktop-pill"
            class={pillOn()
              ? (compact() ? "max-w-full rounded-2xl px-3.5 py-2 gap-1 shadow-md" : "max-w-full rounded-2xl px-5 py-2.5 gap-1 shadow-md")
              : (compact() ? "max-w-full px-1 py-0.5 gap-1" : "max-w-full px-2 py-0.5 gap-1")}
            style={pillOn()
              ? { backgroundColor: "rgba(18, 20, 24, 0.82)", borderWidth: 1, borderColor: "rgba(255, 255, 255, 0.14)" }
              : undefined}>
            <Each of={lines()}>{(line, index) => {
              const foreign = computed(() => usesEnglishFont(line()));
              const size = () => desktopSize(line(), index(), foreign());
              const lookup = () => canLookupLine(line()) && Boolean(wordSrc());
              return <If when={lookup()} else={
                <Text class={index() === 0 ? "text-center font-medium" : "text-center"}
                  adjustsFontSizeToFit minimumFontScale={0.7}
                  style={{
                    fontFamily: subtitleFontFamily(foreign()),
                    fontSize: size(),
                    color: lineColor(index()), textShadow: outline(), numberOfLines: compact() ? 3 : 2,
                  }}>{line()}</Text>
              }>
                <View desktop={{ windowDrag: false }} style={{ cursor: "pointer" }}>
                  <LookupSentence
                    testID={"desktop-words-" + index()}
                    text={line()}
                    source={wordSrc()!}
                    selectable={false}
                    textAlign="center"
                    family={subtitleFontFamily(foreign())}
                    fontSize={size()}
                    lineHeight={Math.round(size() * 1.38)}
                    fontWeight={index() === 0 ? "500" : "400"}
                    color={lineColor(index())}
                    textShadow={outline()}
                    onWordPress={(term, src) => openDesktopWordCard(src, term)}
                  />
                </View>
              </If>;
            }}</Each>
          </View>
        </If>
      </View>
    </View>
  </Window>;
}

export function DesktopSubtitles(props: AudioTimeline & {
  playbackControls: () => JSX.Element;
  paused: () => boolean;
  rate: () => number;
  changeRate: (rate: number) => void;
  close: () => void;
}) {
  const caption = podcastDesktopCaption(props.detail, props.lines, props.index, props.time);
  return <DesktopSubtitleWindow
    lines={caption.lines}
    wordSource={caption.wordSource}
    playbackControls={props.playbackControls}
    paused={props.paused}
    rate={props.rate}
    changeRate={props.changeRate}
    close={props.close}
  />;
}

export function AudioSubtitles(props: AudioTimeline & {
  seek: (at: number) => void;
  floating?: () => boolean;
  canPopOut?: () => boolean;
  onPopOut?: () => void;
  onDock?: () => void;
}) {
  const width = signal(600);
  const height = signal(360);
  const toolbarHovered = signal(false);
  const hover = createLingerHover(() => toolbarHovered.set(false));
  const compact = computed(() => width() < 510 || height() < 255);
  const { now, seg, waiting, next, nextSeg, inLiveGap } = audioTrack(props, compact);
  const currentHeight = signal(140);
  const baseFont = () => sipSettings().subtitleFontSize || 15;
  const toolbarSlotH = computed(() => (compact() ? 26 : 30));
  const toolbarGap = computed(() => (compact() ? 2 : 4));
  let lastWordPressAt = 0;
  // 以排版后的实际高度为准。先尊重用户开关，再在空间足够时展示下一句预读。
  const showNext = computed(
    () =>
      sipSettings().audioSubtitlesShowNext !== false &&
      height() - toolbarSlotH() - currentHeight() >= (width() < 460 ? 208 : 178)
  );

  function Caption(p: { cue: () => AudioCue; segment: () => TranscriptSegment | undefined; preview?: boolean }) {
    const pair = computed(() => subtitleLines(p.cue()));
    const upcoming = () => Boolean(p.preview) || waiting();
    const action = () => t(upcoming() ? "media.nextSentence" : "media.replaySentence");
    const stamp = () => formatClock(p.cue().start);
    const wordSrc = computed(() => cueWordSource(props.detail(), p.cue(), p.segment()));

    const sizeLimit = computed(() => {
      if (p.preview) return 18;
      const bodyH = Math.max(40, height() - toolbarSlotH() - toolbarGap() - 30);
      const maxSize = compact() ? 22 : 31;
      if (bodyH >= 8 * maxSize * 1.5 + 46) return maxSize;
      // 预留微岛、时间戳和间距。按中英文字宽估算行数，大字号优先在窄屏换行。
      const available = Math.max(1, (Math.min(700, width()) - 24) * 0.85);
      const widths = pair().map(s => s.length * (usesEnglishFont(s) ? 0.58 : 1));
      for (let size = maxSize; size > 12; --size) {
        const rows = widths.reduce((n, em) => n + Math.min(4, Math.ceil(em * size / available)), 0);
        if (rows * Math.round(size * 1.5) + 46 <= bodyH) return size;
      }
      return 12;
    });

    function Line(l: { second?: boolean }) {
      const text = () => pair()[l.second ? 1 : 0] ?? "";
      const foreign = computed(() => usesEnglishFont(text()));
      const size = computed(() => {
        const base = baseFont();
        const emphasis = p.preview ? 0 : compact() ? 4 : 7;
        const nominal = l.second ? base + (p.preview ? -1 : 1) : base + emphasis;
        return Math.min(subtitleFontSize(nominal, foreign()), sizeLimit());
      });
      const testID = "audio-" + (p.preview ? "next" : "current") + (l.second ? "-secondary" : "-primary");
      const lineWeight = l.second || upcoming() ? "400" : "500";
      const lookup = () => canLookupLine(text());
      return <If when={lookup()} else={
        <Text
          testID={testID}
          class={l.second || upcoming() ? "text-muted-foreground text-center" : "text-foreground text-center"}
          adjustsFontSizeToFit minimumFontScale={0.72}
          style={{
            fontFamily: subtitleFontFamily(foreign()),
            fontSize: size(), lineHeight: Math.round(size() * 1.5),
            fontWeight: lineWeight,
            numberOfLines: p.preview ? 3 : 4,
          }}>{text()}</Text>
      }>
        <LookupSentence
          testID={testID}
          text={text()}
          source={wordSrc()}
          selectable={false}
          textAlign="center"
          family={subtitleFontFamily(foreign())}
          fontSize={size()}
          lineHeight={Math.round(size() * 1.5)}
          fontWeight={lineWeight}
          color={l.second || upcoming() ? activeThemePalette(colorScheme()).muted : undefined}
          onWordPress={(term, src) => {
            lastWordPressAt = Date.now();
            openWordCard(src, term);
          }}
        />
      </If>;
    }

    return <View testID={p.preview ? "audio-next" : "audio-current"} role="button"
      accessibilityLabel={action() + " " + stamp() + " " + pair().join(" ")}
      onPress={() => {
        if (Date.now() - lastWordPressAt < 250) return;
        props.seek(p.cue().start);
      }}
      onLayout={e => { if (!p.preview) currentHeight.set(Math.ceil(e.bounds.size.height)); }}
      style={{ cursor: "pointer", flexShrink: 0, maxWidth: p.preview ? 620 : 700 }}
      class="w-full items-center rounded-xl py-2 px-3 gap-1.5 hover:bg-accent active:opacity-75">
      <View class="flex-row items-center gap-1">
        <If when={!upcoming()} else={<Text class="text-[11px] text-muted-foreground">{t("media.nextSentence")}</Text>}>
          <Ico icon={RotateCcw} size={12} class="text-sip-accent" />
        </If>
        <Text class={upcoming() ? "text-[11px] font-mono text-muted-foreground" : "text-[12px] font-mono font-medium text-sip-accent"}>
          {stamp()}
        </Text>
      </View>
      <Line />
      <If when={Boolean(pair()[1])}><Line second /></If>
    </View>;
  }

  return <View testID="audio-subtitles" class="flex-1 min-h-0 items-center justify-start overflow-hidden"
    style={{ paddingTop: 6, paddingBottom: 12 }}
    onMouseEnter={() => { hover.cancel(); toolbarHovered.set(true); }}
    onMouseLeave={hover.schedule}
    onLayout={e => {
      width.set(Math.round(e.bounds.size.width));
      height.set(Math.round(e.bounds.size.height));
    }}>
    <If when={!props.floating?.()} else={
      <View testID="audio-floating-placeholder"
        class="mt-6 flex-row items-center gap-3 rounded-2xl border border-border bg-muted/60 px-4 py-2.5">
        <Text class="text-[12.5px] text-muted-foreground">{t("media.floatingOnDesktop")}</Text>
        <View testID="desktop-subtitle-dock" role="button"
          accessibilityLabel={t("media.dockDesktopSubs")}
          onPress={() => props.onDock?.()}
          style={{ cursor: "pointer" }}
          class="rounded-lg border border-border bg-card px-2.5 py-1 hover:bg-accent active:opacity-75">
          <Text class="text-[12px] font-medium text-sip-accent">{t("media.dockDesktopSubs")}</Text>
        </View>
      </View>
    }>
      {/* 固定预留微岛高度，悬停显示时绝不引起字幕正文上下跳动 */}
      <View class="w-full items-center justify-center" style={{ height: toolbarSlotH(), flexShrink: 0, marginBottom: toolbarGap() }}>
        <If when={toolbarHovered()}>
          <View testID="audio-subtitle-toolbar"
            class="flex-row items-center gap-1.5 rounded-xl border border-border bg-card px-2 py-1 shadow-sm">
            <FontStepButton testID="audio-sub-font-dec" label="A-"
              accessibilityLabel={t("media.smallerSubFont")}
              disabled={() => baseFont() <= SUB_FONT_MIN}
              onPress={() => stepSubFont(-1)} />
            <Text testID="audio-sub-font-value" class="min-w-[32px] text-center text-[11px] font-mono text-muted-foreground">
              {baseFont()}px
            </Text>
            <FontStepButton testID="audio-sub-font-inc" label="A+"
              accessibilityLabel={t("media.largerSubFont")}
              disabled={() => baseFont() >= SUB_FONT_MAX}
              onPress={() => stepSubFont(1)} />
            <View class="h-3.5 w-px bg-border mx-0.5" />
            <View testID="audio-sub-mode-cycle" role="button"
              accessibilityLabel={t("media.subtitleLanguage")}
              tooltip={<SipTooltip label={t("media.subtitleLanguage")} placement="top" />}
              onPress={cycleSubtitleMode}
              style={{ cursor: "pointer" }}
              class="h-[24px] px-2 items-center justify-center rounded-md border border-border bg-card hover:bg-accent active:opacity-75">
              <Text class="text-[11px] font-medium text-foreground">{subtitleModeLabel()}</Text>
            </View>
            <If when={props.canPopOut?.()}>
              <View class="h-3.5 w-px bg-border mx-0.5" />
              <SipIconButton testID="desktop-subtitle-toggle" icon={Monitor} iconSize={15}
                tooltipPlacement="top" tooltip={t("media.popOutSubs")}
                accessibilityLabel={t("media.popOutSubs")}
                iconClass="text-muted-foreground"
                onPress={() => props.onPopOut?.()} />
            </If>
          </View>
        </If>
      </View>
      <If
        when={!inLiveGap()}
        else={
          <View
            testID="audio-live-gap"
            class="flex-row items-center gap-2 rounded-full border border-border/70 bg-muted/60 px-3.5 py-1.5"
          >
            <SipSpinner size={12} color="rgba(233,111,26,0.9)" trackColor="rgba(233,111,26,0.2)" />
            <Text class="text-[12px] text-muted-foreground">{t("liveAsr.current")}</Text>
          </View>
        }
      >
        <If when={now()}>{cue => <Caption cue={cue} segment={seg} />}</If>
        <If when={showNext() && !waiting() && now() ? next() : null}>{cue =>
          <View class="w-full items-center" style={{ marginTop: Math.min(22, Math.max(10, Math.round(height() * 0.04))) }}>
            <Caption cue={cue} segment={nextSeg} preview />
          </View>
        }</If>
      </If>
    </If>
  </View>;
}
