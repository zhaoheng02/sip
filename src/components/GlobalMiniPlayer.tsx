/**
 * [INPUT]: depends on nsh primitives (Canvas, cleanup, colorScheme, computed, effect, Image, PanResponder, reduceMotion, signal, Storage, Text, View, type ViewRef, windowSize), Input from "nsh/base", isAvailable from "nsh/desktop", globalAudio store (incl. globalEpisodeDetail), briefingAudio store, briefingVideo store, study/playback subtitle helpers, appStore, bookStore, firstTouch, sipTts, AudioSubtitles (DesktopSubtitleWindow, desktopSubtitleOwner, podcastDesktopCaption), WordCard types, floatingPlayerPos helpers, formatClock, i18n, SIP_ACCENT/SIP_BACKDROP/SIP_LAYOUT/activeThemePalette/currentThemeId, Icons, SipArt (SipSpinner), Popup, RateMenu, TtsVoicePopover, and SipTooltip
 * [OUTPUT]: exports GlobalMiniPlayer — Two-Tier Studio Precision Card (方案 D) draggable floating mini player supporting Podcast Episode mode, Daily Briefing mode, and unified pure-floating Read-Aloud mode (articles, books, deep reads) with flicker-free steady Play/Pause button (400ms cold-start hysteresis), unified manual DesktopSubtitleWindow toggle (Monitor icon across all three modes), live sentence scrubbing, speed, language toggle, voice picker, sleep timer inside more menu with clickable Tier 2 countdown badge, follow/locate, more menu (including 朗读时高亮当前短句 toggle), and collapsing into a circular Cover + 60fps Canvas progress ring orb
 * [POS]: Mounted globally in SipShell so podcast, briefing audio, and article/book/deep read-aloud persist seamlessly across Learning Assistant and all other Sip views
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  Canvas,
  cleanup,
  colorScheme,
  computed,
  effect,
  Image,
  PanResponder,
  reduceMotion,
  signal,
  Storage,
  Text,
  View,
  type ViewRef,
  windowSize,
} from "nsh";
import { Input } from "nsh/base";
import { isAvailable as hasDesktopWindows } from "nsh/desktop";
import {
  BRIEFING_TTS_OWNER,
  briefingAudioExportDone,
  briefingAudioExporting,
  briefingAudioExportStage,
  briefingAudioSegments,
  currentBriefingSegment,
  exportBriefingAudio,
  isBriefingAudioActive,
  isBriefingAudioPlaying,
  nextBriefingSegment,
  prevBriefingSegment,
  stopBriefingAudio,
  togglePauseBriefingAudio,
} from "../store/briefingAudio";
import { openBriefingPictorial } from "../store/briefingVideo";
import {
  globalAudioBuffering,
  globalAudioDuration,
  globalAudioPlaying,
  globalAudioRate,
  globalAudioResolving,
  globalAudioResolvingMeta,
  globalAudioTime,
  globalEpisode,
  globalEpisodeDetail,
  isGlobalEpisodeActive,
  openGlobalEpisodeDetail,
  seekGlobalEpisode,
  setGlobalAudioRate,
  skipGlobalEpisode,
  stopGlobalEpisode,
  toggleGlobalEpisodePlay,
} from "../store/globalAudio";
import {
  articleVersion,
  notify,
  openArticleFromCommand,
  openEpisodeFromCommand,
  openSettingsPage,
  selectChannel,
  updateSipTypography,
} from "../store/appStore";
import { openBookReader } from "../store/bookStore";
import { pendingMediaCompanionTab } from "../store/firstTouch";
import { subtitleAt } from "../store/playback";
import { timedLines } from "../store/study";
import {
  clampDragFrame,
  clampFloatingPlayerPos,
  commitDragToFloatingPos,
  DEFAULT_FLOATING_PLAYER_POS,
  FLOATING_CARD_EXPANDED_H,
  FLOATING_CARD_EXPANDED_W,
  FLOATING_PLAYER_BORDER,
  FLOATING_PLAYER_COLLAPSED_SIZE,
  FLOATING_PLAYER_MARGIN,
  FLOATING_PLAYER_ORB_SIZE,
  FLOATING_PLAYER_PILL_PAD,
  parseFloatingPlayerPos,
  type FloatingPlayerPos,
} from "../utils/floatingPlayerPos";
import { formatClock } from "../utils/format";
import { resolvedUiLocale, t } from "../utils/i18n";
import { formatTtsVoiceLabel, loadSystemVoices, saveSpeechOption, speechHighlight, systemVoices } from "../utils/ttsCatalog";
import { sipTts, ttsSupportsSpeedAbove2 } from "../utils/ttsController";
import {
  activeThemePalette,
  currentThemeId,
  SIP_ACCENT,
  SIP_BACKDROP,
  SIP_LAYOUT,
} from "../utils/tokens";
import {
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  Clapperboard,
  Clock,
  Compass,
  Download,
  Ellipsis,
  Eye,
  FileText,
  Headphones,
  Highlighter,
  Ico,
  Maximize2,
  Minus,
  Monitor,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Settings,
  SkipBack,
  SkipForward,
  Subtitles,
  X,
} from "./Icons";
import { sipButtonTransition, sipIconPressStyle } from "../utils/motion";
import { PLAYBACK_RATES, RateMenu } from "./PlaybackControls";
import { Popup, popupAnchor, SipPopoverCard } from "./Popup";
import { DesktopSubtitleWindow, desktopSubtitleOwner, podcastDesktopCaption } from "./AudioSubtitles";
import { SipSpinner } from "./SipArt";
import { SipTooltip } from "./SipTooltip";
import { TtsVoicePopover } from "./TtsVoicePopover";
import type { WordSource } from "./WordCard";

const MINI_POS_KEY = "sip.briefing.mini.pos.v1";
const MINI_PIN_KEY = "sip.briefing.mini.pinned.v1";
const INNER_MEDALLION_SIZE = 34;

function formatSleepCountdown(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

export function GlobalMiniPlayer(props: { walking: () => boolean }) {
  const mode = computed<"episode" | "briefing" | "readAloud" | null>(() => {
    if (isGlobalEpisodeActive()) return "episode";
    if (isBriefingAudioActive()) return "briefing";
    if (
      sipTts.sessionMeta() &&
      sipTts.state() !== "idle" &&
      sipTts.ownerId() !== BRIEFING_TTS_OWNER
    ) {
      return "readAloud";
    }
    return null;
  });

  const posState = signal<{ pos: FloatingPlayerPos; custom: boolean }>({
    pos: DEFAULT_FLOATING_PLAYER_POS,
    custom: false,
  });
  const expanded = signal(true);
  const orbHovered = signal(false);
  const draggingPos = signal(false);
  const dragLivePos = signal<{ left: number; bottom: number } | null>(null);
  const seekDragIndex = signal<number | null>(null);
  const seekDragFrac = signal<number | null>(null);
  const brokenImgUrl = signal("");

  const voiceAnchor = popupAnchor();
  const sleepAnchor = popupAnchor();
  const langAnchor = popupAnchor();
  const moreAnchor = popupAnchor();
  const voiceOpen = signal(false);
  const sleepOpen = signal(false);
  const langOpen = signal(false);
  const moreOpen = signal(false);
  const rateOpen = signal(false);
  const miniDesktopSubsOn = signal(false);
  const sessionPlayedOnce = signal(false);
  const slowColdLoading = signal(false);
  const customMinutes = signal("25");
  const anyPopupOpen = () =>
    voiceOpen() || sleepOpen() || langOpen() || moreOpen() || rateOpen();

  let pillRef: ViewRef | null = null;
  let hydrated = false;
  let seekDragging = false;
  let seekTrackW = 0;
  let seekStartX = 0;
  let suppressPressUntil = 0;
  let dragOriginLeft = 0;
  let dragOriginBottom = 0;
  let dragBoxW = FLOATING_PLAYER_COLLAPSED_SIZE;
  let dragBoxH = FLOATING_PLAYER_COLLAPSED_SIZE;

  if (!hydrated) {
    hydrated = true;
    try {
      void Storage.getItem(MINI_POS_KEY)
        .then((raw) => {
          posState.set(parseFloatingPlayerPos(raw));
        })
        .catch(() => {});
      void Storage.getItem(MINI_PIN_KEY)
        .then((raw) => {
          if (raw === "0") expanded.set(false);
          else if (raw === "1") expanded.set(true);
        })
        .catch(() => {});
    } catch {
      // Ignore in headless environments without Storage
    }
  }

  cleanup(() => {
    dragLivePos.set(null);
    draggingPos.set(false);
    seekDragIndex.set(null);
    seekDragFrac.set(null);
    seekDragging = false;
    voiceOpen.set(false);
    sleepOpen.set(false);
    langOpen.set(false);
    moreOpen.set(false);
    rateOpen.set(false);
    miniDesktopSubsOn.set(false);
    if (desktopSubtitleOwner() === "mini") desktopSubtitleOwner.set(null);
    pillRef = null;
  });

  const topSafeMargin = SIP_LAYOUT.TITLEBAR_SAFE_H + 8;

  const viewport = () => {
    const ws = windowSize();
    return {
      width: Math.max(360, ws.width || 1280),
      height: Math.max(320, ws.height || 820),
    };
  };

  // Briefing / Read-Aloud derived state
  const isEpisode = () => mode() === "episode";
  const isReadAloud = () => mode() === "readAloud";
  const isPreviewing = () => isReadAloud() && sipTts.ownerId() === "__tts_preview__";
  const readMeta = () => sipTts.sessionMeta();
  const readActions = () => sipTts.sessionActions();

  const segments = () => briefingAudioSegments();
  const total = () =>
    isReadAloud() ? (isPreviewing() ? 0 : sipTts.items().length) : segments().length;
  const idx = () => Math.max(0, Math.min(sipTts.index(), Math.max(0, total() - 1)));
  const displayIdx = () => seekDragIndex() ?? idx();
  const displaySegment = () => {
    const list = segments();
    if (list.length === 0) return currentBriefingSegment();
    return list[Math.max(0, Math.min(displayIdx(), list.length - 1))] ?? currentBriefingSegment();
  };

  // Shared active state across episode, briefing & readAloud
  const loading = () =>
    isEpisode() ? (globalAudioResolving() || globalAudioBuffering()) : sipTts.state() === "loading";
  const playing = () => {
    if (isEpisode()) return globalAudioPlaying() && !globalAudioResolving();
    if (isReadAloud()) return !isPreviewing() && (sipTts.state() === "playing" || sipTts.state() === "loading");
    return isBriefingAudioPlaying();
  };

  // Steady Play/Pause button hysteresis: never flicker on continuation or brief buffers.
  const sessionKey = computed(() =>
    isEpisode()
      ? `ep:${globalEpisode()?.id || ""}`
      : isReadAloud()
        ? `tts:${sipTts.ownerId() || ""}`
        : mode() === "briefing"
          ? "briefing"
          : ""
  );
  let lastSessionKey = "";
  effect(() => {
    const key = sessionKey();
    if (key !== lastSessionKey) {
      lastSessionKey = key;
      sessionPlayedOnce.set(false);
      slowColdLoading.set(false);
    }
    if (!key) return;
    const activePlaying = isEpisode()
      ? globalAudioPlaying() && !globalAudioResolving() && !globalAudioBuffering()
      : sipTts.state() === "playing";
    if (activePlaying) {
      sessionPlayedOnce.set(true);
      slowColdLoading.set(false);
      return;
    }
    if (!sessionPlayedOnce() && loading() && !isPreviewing()) {
      const timer = setTimeout(() => {
        slowColdLoading.set(true);
      }, 400);
      cleanup(() => clearTimeout(timer));
    } else {
      slowColdLoading.set(false);
    }
  });
  const showToggleSpinner = () => slowColdLoading() && !isPreviewing();

  // Unified manual Desktop Subtitles (single window coordinated with MediaWorkspace).
  effect(() => {
    if (!mode()) {
      miniDesktopSubsOn.set(false);
      if (desktopSubtitleOwner() === "mini") desktopSubtitleOwner.set(null);
    } else if (desktopSubtitleOwner() === "media" && miniDesktopSubsOn()) {
      miniDesktopSubsOn.set(false);
    }
  });
  const toggleMiniDesktopSubs = () => {
    if (Date.now() < suppressPressUntil) return;
    const next = !miniDesktopSubsOn();
    if (next) {
      desktopSubtitleOwner.set("mini");
      miniDesktopSubsOn.set(true);
    } else {
      miniDesktopSubsOn.set(false);
      if (desktopSubtitleOwner() === "mini") desktopSubtitleOwner.set(null);
    }
  };
  const closeMiniDesktopSubs = () => {
    miniDesktopSubsOn.set(false);
    if (desktopSubtitleOwner() === "mini") desktopSubtitleOwner.set(null);
  };
  const epTimedLines = computed(() => {
    const d = globalEpisodeDetail();
    return d ? timedLines({ transcript: d.transcript, study: d.study } as Parameters<typeof timedLines>[0]) : [];
  });
  const epSubIndex = computed(() => subtitleAt(epTimedLines())(globalAudioTime()));
  const epCaption = podcastDesktopCaption(globalEpisodeDetail, epTimedLines, epSubIndex, globalAudioTime);
  const desktopSubLines = computed<string[]>(() => {
    if (isEpisode()) return epCaption.lines();
    if (isReadAloud()) {
      const text = sipTts.items()[displayIdx()]?.text?.trim() || "";
      return text ? [text] : [];
    }
    const seg = displaySegment();
    const text = seg?.text?.trim() || seg?.label?.trim() || "";
    return text ? [text] : [];
  });
  const desktopSubWordSource = computed<WordSource | null>(() => {
    if (isEpisode()) return epCaption.wordSource();
    const line = desktopSubLines()[0];
    if (!line) return null;
    if (isReadAloud()) {
      const meta = readMeta();
      return {
        sentence: line,
        episodeId: meta?.kind === "book" ? `book:${meta.bookId || "book"}` : `article:${meta?.articleId || "read"}`,
        episodeTitle: meta?.title || "",
        showTitle: meta?.subtitle || "",
        start: 0,
        end: 0,
      };
    }
    const seg = displaySegment();
    return {
      sentence: line,
      episodeId: "briefing",
      episodeTitle: seg?.label || "今日早报",
      showTitle: "今日早报",
      start: 0,
      end: 0,
    };
  });
  const DESKTOP_SUB_RATES = PLAYBACK_RATES;

  const readAloudStatusText = () => {
    if (isPreviewing()) return "试听中";
    switch (sipTts.state()) {
      case "loading":
        return sessionPlayedOnce() ? "缓冲中" : "准备中";
      case "playing":
        return "朗读中";
      case "paused":
        return "已暂停";
      case "error":
        return "重试";
      case "ended":
        return "读完了";
      default:
        return "就绪";
    }
  };

  const sleepBadge = () => {
    const modeVal = sipTts.sleepMode();
    if (modeVal === "endOfChapter") return "本章";
    const rem = sipTts.sleepRemainingSec();
    if (modeVal === "minutes" && rem !== null) return formatSleepCountdown(rem);
    return "";
  };

  const epDur = () => Math.max(0, globalAudioDuration() || globalEpisode()?.durationSec || 0);
  const epDisplayTime = () => {
    const frac = seekDragFrac();
    if (frac !== null && epDur() > 0) return frac * epDur();
    return globalAudioTime();
  };

  const progressFraction = () => {
    if (isEpisode()) {
      const frac = seekDragFrac();
      if (frac !== null) return frac;
      const d = epDur();
      if (d <= 0) return 0;
      return Math.min(1, Math.max(0, globalAudioTime() / d));
    }
    const tCount = total();
    if (tCount <= 0) return 0;
    if (isReadAloud()) {
      return tCount <= 1 ? 1 : Math.min(1, Math.max(0, displayIdx() / (tCount - 1)));
    }
    return Math.min(1, Math.max(0, (displayIdx() + 1) / tCount));
  };

  const cardWidth = () =>
    Math.min(FLOATING_CARD_EXPANDED_W, Math.max(300, viewport().width - FLOATING_PLAYER_MARGIN * 2));
  const currentBox = () => ({
    width: expanded() ? cardWidth() : FLOATING_PLAYER_COLLAPSED_SIZE,
    height: expanded() ? FLOATING_CARD_EXPANDED_H : FLOATING_PLAYER_COLLAPSED_SIZE,
  });

  const clampedPos = () => {
    const st = posState();
    const effectiveBottom = !st.custom && props.walking() ? 94 : st.pos.bottomY;
    const effectivePos: FloatingPlayerPos = {
      ...st.pos,
      bottomY: effectiveBottom,
    };
    return clampFloatingPlayerPos(effectivePos, viewport(), currentBox(), {
      margin: FLOATING_PLAYER_MARGIN,
      topSafeMargin,
    });
  };

  const openAbove = () => clampedPos().bottomY < viewport().height / 2;

  const setExpandedAnimated = (next: boolean) => {
    if (expanded() === next) return;
    if (!next) {
      voiceOpen.set(false);
      sleepOpen.set(false);
      langOpen.set(false);
      moreOpen.set(false);
      rateOpen.set(false);
    }
    if (!reduceMotion()) {
      pillRef?.animateLayout({
        type: "spring",
        stiffness: 360,
        damping: 36,
        mass: 1,
      });
    }
    expanded.set(next);
    try {
      void Storage.setItem(MINI_PIN_KEY, next ? "1" : "0").catch(() => {});
    } catch {
      // Ignore in headless environments without Storage
    }
  };

  const jumpToCurrentTarget = () => {
    if (Date.now() < suppressPressUntil) return;
    if (isEpisode()) {
      void openGlobalEpisodeDetail();
      return;
    }
    if (isReadAloud()) {
      const actions = readActions();
      const meta = readMeta();
      if (actions?.isViewingSource?.()) {
        sipTts.setFollow(true);
        actions.onLocate?.();
        return;
      }
      if (meta?.kind === "article" && meta.articleId) {
        const ver = meta.articleVersion;
        void openArticleFromCommand(meta.articleId, meta.sourceKind, { keepReturnStack: true }).then(() => {
          if (ver) articleVersion.set(ver);
        });
        return;
      }
      if (meta?.kind === "book" && meta.bookId) {
        const curItem = isPreviewing() ? undefined : sipTts.items()[sipTts.index()];
        void openBookReader(meta.bookId, {
          targetCfi: curItem?.cfi,
          targetPage: curItem?.page,
          keepReturnStack: true,
        });
        return;
      }
      if (meta?.kind === "deep" && meta.episodeId) {
        pendingMediaCompanionTab.set({ episodeId: meta.episodeId, tab: "deep" });
        void openEpisodeFromCommand(meta.episodeId, { keepReturnStack: true });
      }
      return;
    }
    const seg = currentBriefingSegment();
    if (seg?.articleId) {
      sipTts.pause();
      void openArticleFromCommand(seg.articleId);
      return;
    }
    void selectChannel({ mode: "recommend", label: "今日细品" });
  };

  const handleTogglePlay = () => {
    if (Date.now() < suppressPressUntil) return;
    if (isEpisode()) {
      toggleGlobalEpisodePlay();
      return;
    }
    if (isReadAloud()) {
      if (isPreviewing()) {
        sipTts.stopPreview();
        return;
      }
      sipTts.toggle();
      return;
    }
    togglePauseBriefingAudio();
  };

  const handleOrbPress = () => {
    if (Date.now() < suppressPressUntil) return;
    setExpandedAnimated(true);
  };

  const posPan = PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponderCapture: (_e, g) =>
      !seekDragging && !anyPopupOpen() && Math.hypot(g.dx, g.dy) >= 5,
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: () => {
      const box = currentBox();
      dragBoxW = box.width;
      dragBoxH = box.height;
      const resolved = clampedPos();
      dragOriginLeft = resolved.left;
      dragOriginBottom = resolved.bottomY;
      suppressPressUntil = Date.now() + 260;
      draggingPos.set(true);
      dragLivePos.set({ left: dragOriginLeft, bottom: dragOriginBottom });
    },
    onPanResponderMove: (_e, g) => {
      const frame = clampDragFrame(
        dragOriginLeft + g.dx,
        dragOriginBottom - g.dy,
        viewport(),
        { width: dragBoxW, height: dragBoxH },
        { margin: FLOATING_PLAYER_MARGIN, topSafeMargin }
      );
      dragLivePos.set(frame);
    },
    onPanResponderRelease: () => {
      const frame = dragLivePos() ?? {
        left: dragOriginLeft,
        bottom: dragOriginBottom,
      };
      const nextPos = commitDragToFloatingPos(
        frame,
        viewport(),
        { width: dragBoxW, height: dragBoxH },
        { margin: FLOATING_PLAYER_MARGIN, topSafeMargin }
      );
      posState.set({ pos: nextPos, custom: true });
      try {
        void Storage.setItem(MINI_POS_KEY, JSON.stringify(nextPos)).catch(() => {});
      } catch {
        // Ignore in headless environments without Storage
      }
      dragLivePos.set(null);
      draggingPos.set(false);
      suppressPressUntil = Date.now() + 220;
    },
    onPanResponderTerminate: () => {
      const frame = dragLivePos();
      if (frame) {
        const nextPos = commitDragToFloatingPos(
          frame,
          viewport(),
          { width: dragBoxW, height: dragBoxH },
          { margin: FLOATING_PLAYER_MARGIN, topSafeMargin }
        );
        posState.set({ pos: nextPos, custom: true });
        try {
          void Storage.setItem(MINI_POS_KEY, JSON.stringify(nextPos)).catch(() => {});
        } catch {
          // Ignore in headless environments without Storage
        }
      }
      dragLivePos.set(null);
      draggingPos.set(false);
      suppressPressUntil = Date.now() + 220;
    },
  });

  const xToSegmentIndex = (x: number): number => {
    const tCount = total();
    if (tCount <= 1 || seekTrackW <= 0) return 0;
    const frac = Math.min(1, Math.max(0, x / seekTrackW));
    return Math.round(frac * (tCount - 1));
  };

  const xToFraction = (x: number): number => {
    if (seekTrackW <= 0) return 0;
    return Math.min(1, Math.max(0, x / seekTrackW));
  };

  const seekPan = PanResponder.create({
    onStartShouldSetPanResponder: () =>
      expanded() && (isEpisode() ? epDur() > 0 : total() > 1),
    onMoveShouldSetPanResponder: () =>
      expanded() && (isEpisode() ? epDur() > 0 : total() > 1),
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: (e) => {
      seekDragging = true;
      seekStartX = e.nativeEvent.locationX;
      if (isEpisode()) seekDragFrac.set(xToFraction(seekStartX));
      else seekDragIndex.set(xToSegmentIndex(seekStartX));
    },
    onPanResponderMove: (_e, g) => {
      if (isEpisode()) seekDragFrac.set(xToFraction(seekStartX + g.dx));
      else seekDragIndex.set(xToSegmentIndex(seekStartX + g.dx));
    },
    onPanResponderRelease: () => {
      if (isEpisode()) {
        const frac = seekDragFrac();
        seekDragFrac.set(null);
        seekDragging = false;
        suppressPressUntil = Date.now() + 180;
        if (frac !== null && epDur() > 0) seekGlobalEpisode(frac * epDur());
      } else {
        const target = seekDragIndex();
        seekDragIndex.set(null);
        seekDragging = false;
        suppressPressUntil = Date.now() + 180;
        if (target !== null) sipTts.seek(target);
      }
    },
    onPanResponderTerminate: () => {
      seekDragIndex.set(null);
      seekDragFrac.set(null);
      seekDragging = false;
    },
  });

  const activeImage = () => {
    const img = isEpisode()
      ? (globalEpisode()?.cover?.trim() || globalAudioResolvingMeta()?.cover?.trim())
      : isReadAloud()
        ? readMeta()?.cover?.trim()
        : displaySegment()?.image?.trim();
    if (!img || img === brokenImgUrl()) return "";
    return img;
  };

  const hasCover = () => Boolean(activeImage());

  const titleLabel = () => {
    if (isEpisode()) {
      const ep = globalEpisode();
      if (ep) return ep.titleZh || ep.title || "";
      return globalAudioResolvingMeta()?.title || t("player.loadingEpisode");
    }
    if (isReadAloud()) {
      return readMeta()?.title || "正在朗读…";
    }
    return displaySegment()?.label || "正在播报今日细品…";
  };

  const subtitleLabel = () => {
    if (isEpisode()) {
      return globalEpisode()?.showTitle?.trim() || "播客音频";
    }
    if (isReadAloud()) {
      const err = sipTts.error();
      if (err) return err;
      if (isPreviewing()) return "正在试听音色…";
      const curText = sipTts.items()[displayIdx()]?.text?.trim();
      if (curText) return curText;
      return readMeta()?.subtitle?.trim() || "朗读中";
    }
    const seg = displaySegment();
    return [seg?.tag || "今日细品", seg?.sourceName].filter(Boolean).join(" · ");
  };

  const jumpTooltipLabel = () => {
    if (isEpisode()) return t("player.backToDetail");
    if (isReadAloud()) {
      if (readActions()?.isViewingSource?.()) return "定位到当前朗读句";
      const kind = readMeta()?.kind;
      if (kind === "book") return "回到原书";
      if (kind === "deep") return "回到精读";
      return "回到原文";
    }
    return currentBriefingSegment()?.articleId ? "暂停并阅读原文" : "打开今日细品";
  };

  const orbOverlayBg = () => {
    if (!hasCover()) return "transparent";
    if (loading()) return "rgba(14, 14, 18, 0.48)";
    if (orbHovered()) return "rgba(14, 14, 18, 0.54)";
    if (playing()) return "rgba(14, 14, 18, 0.14)";
    return "rgba(14, 14, 18, 0.44)";
  };

  const controlsTooltipDisabled = () => !expanded() || draggingPos() || anyPopupOpen();

  const iconBtnClass =
    "w-[26px] h-[26px] rounded-full items-center justify-center hover:bg-accent active:opacity-75";

  return (
    <>
    <If when={mode() !== null}>
      <View
        ref={(el) => {
          pillRef = el;
        }}
        testID={
          isEpisode()
            ? "global-mini-player"
            : isReadAloud()
              ? "read-mini-player"
              : "briefing-mini-player"
        }
        macos={SIP_BACKDROP.popover}
        {...posPan.panHandlers}
        style={(() => {
          const live = dragLivePos();
          const side = posState().pos.side;
          const clamped = clampedPos();
          const exp = expanded();
          return {
            ...(live
              ? { left: live.left, bottom: live.bottom }
              : side === "left"
                ? { left: clamped.edgeX, bottom: clamped.bottomY }
                : { right: clamped.edgeX, bottom: clamped.bottomY }),
            boxSizing: "border-box",
            width: exp ? cardWidth() : FLOATING_PLAYER_COLLAPSED_SIZE,
            height: exp ? FLOATING_CARD_EXPANDED_H : FLOATING_PLAYER_COLLAPSED_SIZE,
            borderRadius: exp ? 18 : FLOATING_PLAYER_COLLAPSED_SIZE / 2,
            paddingHorizontal: exp ? 14 : FLOATING_PLAYER_PILL_PAD,
            paddingVertical: exp ? 11 : FLOATING_PLAYER_PILL_PAD,
            borderWidth: FLOATING_PLAYER_BORDER,
            cursor: draggingPos() ? "grabbing" : "grab",
          };
        })()}
        class={
          draggingPos()
            ? "absolute z-40 border-sip-dot/28 bg-popover shadow-2xl justify-center"
            : "absolute z-40 border-border/80 bg-popover shadow-2xl justify-center"
        }
      >
        <If
          when={expanded()}
          else={
            /* Collapsed: Circular Cover + 60fps Canvas Progress Ring Orb */
            <View
              testID={
                isEpisode()
                  ? "global-mini-orb"
                  : isReadAloud()
                    ? "read-mini-orb"
                    : "briefing-mini-toggle"
              }
              onPress={handleOrbPress}
              onMouseEnter={() => orbHovered.set(true)}
              onMouseLeave={() => orbHovered.set(false)}
              role="button"
              accessibilityLabel={
                isEpisode()
                  ? "展开精听卡"
                  : isReadAloud()
                    ? "展开朗读卡"
                    : "展开早报播控卡"
              }
              tooltip={
                <SipTooltip
                  label={() => {
                    const label = titleLabel();
                    return label ? `展开 · ${label}` : "展开播控卡";
                  }}
                  placement="top"
                  disabled={draggingPos}
                />
              }
              style={{
                width: FLOATING_PLAYER_ORB_SIZE,
                height: FLOATING_PLAYER_ORB_SIZE,
                cursor: draggingPos() ? "grabbing" : "pointer",
              }}
              class="rounded-full items-center justify-center relative active:opacity-80"
            >
              <Canvas
                style={{
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: FLOATING_PLAYER_ORB_SIZE,
                  height: FLOATING_PLAYER_ORB_SIZE,
                  pointerEvents: "none",
                }}
                draw={(cx) => {
                  void currentThemeId();
                  const scheme = colorScheme();
                  const dragging = draggingPos();
                  const frac = progressFraction();
                  const accent = SIP_ACCENT.mark;
                  const size = FLOATING_PLAYER_ORB_SIZE;
                  const c = size / 2;
                  const r = 19.5;

                  cx.clearRect(0, 0, size, size);
                  cx.lineCap = "round";
                  cx.lineWidth = dragging ? 2.4 : 2.1;

                  cx.strokeStyle =
                    scheme === "dark"
                      ? dragging
                        ? "rgba(255, 255, 255, 0.28)"
                        : "rgba(255, 255, 255, 0.14)"
                      : dragging
                        ? "rgba(20, 22, 26, 0.24)"
                        : "rgba(20, 22, 26, 0.12)";
                  cx.beginPath();
                  cx.arc(c, c, r, 0, Math.PI * 2);
                  cx.stroke();

                  if (frac > 0) {
                    cx.strokeStyle = accent;
                    cx.beginPath();
                    cx.arc(c, c, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
                    cx.stroke();
                  }
                }}
              />

              <View
                style={{ width: INNER_MEDALLION_SIZE, height: INNER_MEDALLION_SIZE }}
                class="rounded-full overflow-hidden items-center justify-center relative bg-primary"
              >
                <If when={hasCover()}>
                  <Image
                    src={activeImage()}
                    onError={() => brokenImgUrl.set(activeImage())}
                    style={{
                      width: INNER_MEDALLION_SIZE,
                      height: INNER_MEDALLION_SIZE,
                      objectFit: "cover",
                    }}
                  />
                </If>
                <View
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: INNER_MEDALLION_SIZE,
                    height: INNER_MEDALLION_SIZE,
                    backgroundColor: orbOverlayBg(),
                    transitionProperty: reduceMotion() ? "none" : "background-color, opacity",
                    transitionDuration: 140,
                  }}
                  class="items-center justify-center"
                >
                  <If
                    when={loading()}
                    else={
                      <If
                        when={orbHovered()}
                        else={
                          <If
                            when={playing()}
                            else={
                              <Ico
                                icon={Play}
                                size={13.5}
                                class={hasCover() ? "text-white" : "text-primary-foreground"}
                              />
                            }
                          >
                            <If when={!hasCover()}>
                              <Ico
                                icon={Headphones}
                                size={14}
                                class="text-primary-foreground"
                              />
                            </If>
                          </If>
                        }
                      >
                        <Ico
                          icon={Maximize2}
                          size={13}
                          class={hasCover() ? "text-white" : "text-primary-foreground"}
                        />
                      </If>
                    }
                  >
                    <SipSpinner
                      size={14}
                      color={hasCover() ? "#FFFFFF" : activeThemePalette(colorScheme()).btnFg}
                    />
                  </If>
                </View>
              </View>
            </View>
          }
        >
          {/* Expanded: Two-Tier Studio Precision Card (方案 D) */}
          <View class="flex-1 justify-between gap-1.5">
            {/* Tier 1: Square Cover + Title/Subtitle + ArrowUpRight / Minus / X */}
            <View class="flex-row items-center gap-2.5">
              <View
                role="button"
                onPress={jumpToCurrentTarget}
                accessibilityLabel={jumpTooltipLabel()}
                style={{
                  width: 42,
                  height: 42,
                  borderRadius: 9,
                  flexShrink: 0,
                  overflow: "hidden",
                  cursor: draggingPos() ? "grabbing" : "pointer",
                }}
                class="bg-secondary border border-border/55 items-center justify-center active:opacity-80"
              >
                <If
                  when={hasCover()}
                  else={
                    <Ico
                      icon={
                        isEpisode()
                          ? Headphones
                          : isReadAloud()
                            ? readMeta()?.kind === "book"
                              ? BookOpen
                              : readMeta()?.kind === "deep"
                                ? Headphones
                                : FileText
                            : BookOpen
                      }
                      size={18}
                      class="text-muted-foreground"
                    />
                  }
                >
                  <Image
                    src={activeImage()}
                    onError={() => brokenImgUrl.set(activeImage())}
                    style={{ width: 42, height: 42, objectFit: "cover" }}
                  />
                </If>
              </View>

              <View
                role="button"
                onPress={jumpToCurrentTarget}
                style={{ cursor: draggingPos() ? "grabbing" : "pointer", minWidth: 0 }}
                class="flex-1 gap-0.5 hover:opacity-75 active:opacity-60"
              >
                <Text class="text-[13px] leading-[18px] font-semibold text-foreground line-clamp-1">
                  {titleLabel()}
                </Text>
                <Text
                  class={
                    isReadAloud() && Boolean(sipTts.error())
                      ? "text-[11px] leading-[15px] text-[#B91C1C] line-clamp-1"
                      : "text-[11px] leading-[15px] text-muted-foreground line-clamp-1"
                  }
                >
                  {subtitleLabel()}
                </Text>
              </View>

              <View class="flex-row items-center gap-0.5 self-start" style={{ flexShrink: 0 }}>
                <View
                  testID={
                    isEpisode() || isReadAloud()
                      ? "global-mini-jump"
                      : "briefing-mini-jump"
                  }
                  onPress={jumpToCurrentTarget}
                  role="button"
                  accessibilityLabel={jumpTooltipLabel()}
                  tooltip={
                    <SipTooltip
                      label={jumpTooltipLabel}
                      placement="top"
                      disabled={controlsTooltipDisabled}
                    />
                  }
                  activeStyle={sipIconPressStyle(false)}
                  style={{ cursor: "pointer", ...sipButtonTransition() }}
                  class="w-[26px] h-[26px] rounded-full items-center justify-center hover:bg-sip-dot/12 active:opacity-75"
                >
                  <Ico icon={ArrowUpRight} size={14} class={SIP_ACCENT.text} />
                </View>

                <View
                  testID={
                    isEpisode() || isReadAloud()
                      ? "global-mini-collapse"
                      : "briefing-mini-collapse"
                  }
                  onPress={() => setExpandedAnimated(false)}
                  role="button"
                  accessibilityLabel="收起为悬浮球"
                  tooltip={<SipTooltip label="收起为悬浮球" placement="top" disabled={controlsTooltipDisabled} />}
                  activeStyle={sipIconPressStyle(false)}
                  style={{ cursor: "pointer", ...sipButtonTransition() }}
                  class={iconBtnClass}
                >
                  <Ico icon={Minus} size={14} class="text-muted-foreground" />
                </View>

                <View
                  testID={
                    isEpisode()
                      ? "global-mini-close"
                      : isReadAloud()
                        ? "read-stop"
                        : "briefing-mini-close"
                  }
                  onPress={() => {
                    voiceOpen.set(false);
                    sleepOpen.set(false);
                    langOpen.set(false);
                    moreOpen.set(false);
                    rateOpen.set(false);
                    if (isEpisode()) stopGlobalEpisode();
                    else if (isReadAloud()) sipTts.stop();
                    else stopBriefingAudio();
                  }}
                  role="button"
                  accessibilityLabel={
                    isEpisode()
                      ? t("player.stopEpisode")
                      : isReadAloud()
                        ? "停止朗读"
                        : "停止早报"
                  }
                  tooltip={
                    <SipTooltip
                      label={() =>
                        isEpisode()
                          ? t("player.stopEpisode")
                          : isReadAloud()
                            ? "停止朗读"
                            : "停止早报"
                      }
                      placement="top"
                      disabled={controlsTooltipDisabled}
                    />
                  }
                  activeStyle={sipIconPressStyle(false)}
                  style={{ cursor: "pointer", ...sipButtonTransition() }}
                  class={iconBtnClass}
                >
                  <Ico icon={X} size={13.5} class="text-muted-foreground" />
                </View>
              </View>
            </View>

            {/* Tier 2: Full-Width Precision Scrubber + Flanking Clocks */}
            <View class="flex-row items-center gap-2">
              <If
                when={isReadAloud()}
                else={
                  <Text
                    style={{ width: 46, flexShrink: 0 }}
                    class="text-[10.5px] leading-[14px] tabular-nums text-muted-foreground"
                  >
                    {isEpisode()
                      ? formatClock(epDisplayTime())
                      : `${displayIdx() + 1}/${Math.max(1, total())}`}
                  </Text>
                }
              >
                <View
                  role="button"
                  onPress={jumpToCurrentTarget}
                  style={{ flexShrink: 0, cursor: "pointer" }}
                  class="rounded px-0.5 hover:bg-accent/50 active:opacity-75"
                >
                  <Text class={`text-[10.5px] leading-[14px] font-medium tabular-nums ${SIP_ACCENT.text}`}>
                    {`${readAloudStatusText()} · ${total() > 0 ? displayIdx() + 1 : 0} / ${total()}`}
                  </Text>
                </View>
              </If>

              <If when={isReadAloud() && Boolean(sleepBadge())}>
                <View
                  testID="read-sleep-badge"
                  role="button"
                  accessibilityLabel={`睡眠定时 · ${sleepBadge()}`}
                  tooltip={<SipTooltip label="调整睡眠定时" placement="top" disabled={controlsTooltipDisabled} />}
                  onPress={() => {
                    if (Date.now() < suppressPressUntil) return;
                    moreOpen.set(false);
                    sleepOpen.update((v) => !v);
                  }}
                  style={{ flexShrink: 0, cursor: "pointer" }}
                  class="flex-row items-center gap-0.5 rounded-full bg-sip-dot/12 px-1.5 py-0.5 hover:bg-sip-dot/20 active:opacity-75"
                >
                  <Ico icon={Clock} size={10} class={SIP_ACCENT.icon} />
                  <Text class={`text-[10px] leading-[12px] font-medium tabular-nums ${SIP_ACCENT.text}`}>
                    {sleepBadge()}
                  </Text>
                </View>
              </If>

              <View
                testID={
                  isEpisode()
                    ? "global-mini-seek"
                    : isReadAloud()
                      ? "read-seek"
                      : "briefing-mini-seek"
                }
                role="adjustable"
                accessibilityLabel={
                  isEpisode()
                    ? "播客播放进度"
                    : isReadAloud()
                      ? "朗读句子进度"
                      : "早报播报段落进度"
                }
                accessibilityValue={
                  isEpisode()
                    ? { min: 0, max: Math.max(1, Math.round(epDur())), now: Math.round(epDisplayTime()) }
                    : { min: 1, max: Math.max(1, total()), now: displayIdx() + 1 }
                }
                tooltip={
                  <SipTooltip
                    label={() =>
                      isEpisode()
                        ? `${formatClock(epDisplayTime())} / ${epDur() > 0 ? formatClock(epDur()) : "--:--"}`
                        : isReadAloud()
                          ? `第 ${total() > 0 ? displayIdx() + 1 : 0}/${total()} 句${total() > 1 ? " · 拖动跳转" : ""}`
                          : `第 ${displayIdx() + 1}/${Math.max(1, total())} 段${total() > 1 ? " · 拖动切换" : ""}`
                    }
                    placement="top"
                    disabled={controlsTooltipDisabled}
                  />
                }
                {...seekPan.panHandlers}
                onLayout={(e) => {
                  seekTrackW = e.bounds.size.width;
                }}
                style={{
                  cursor: (isEpisode() ? epDur() > 0 : total() > 1) ? "pointer" : "default",
                }}
                class="flex-1 py-1.5 justify-center"
              >
                <View class="h-[4px] rounded-full bg-border/85 overflow-hidden">
                  <View
                    class={`h-full rounded-full ${SIP_ACCENT.dotBg}`}
                    style={{ width: `${Math.round(progressFraction() * 100)}%` }}
                  />
                </View>
              </View>

              <If when={!isReadAloud()}>
                <Text
                  style={{ width: 46, flexShrink: 0, textAlign: "right" }}
                  class="text-[10.5px] leading-[14px] tabular-nums text-muted-foreground line-clamp-1"
                >
                  {isEpisode()
                    ? epDur() > 0
                      ? formatClock(epDur())
                      : "--:--"
                    : `共 ${Math.max(1, total())} 段`}
                </Text>
              </If>
            </View>

            {/* Tier 3: Balanced 3-Column Transport */}
            <If when={!isReadAloud() && !isEpisode()}>
                <View class="flex-row items-center">
                  <View class="flex-1 flex-row items-center gap-1">
                    <View
                      testID="briefing-mini-pictorial"
                      onPress={() => {
                        if (Date.now() < suppressPressUntil) return;
                        openBriefingPictorial();
                      }}
                      role="button"
                      accessibilityLabel="打开实时画报模式"
                      tooltip={<SipTooltip label="实时画报模式" placement="top" disabled={controlsTooltipDisabled} />}
                      activeStyle={sipIconPressStyle(false)}
                      style={{ cursor: "pointer", ...sipButtonTransition() }}
                      class={iconBtnClass}
                    >
                      <Ico icon={Clapperboard} size={13.5} class="text-muted-foreground" />
                    </View>

                    <View
                      testID="briefing-mini-download"
                      onPress={() => {
                        if (Date.now() < suppressPressUntil) return;
                        void exportBriefingAudio();
                      }}
                      role="button"
                      accessibilityLabel={
                        briefingAudioExporting()
                          ? "取消下载早报音频"
                          : briefingAudioExportDone()
                            ? "已保存早报音频"
                            : "下载完整早报音频"
                      }
                      tooltip={
                        <SipTooltip
                          label={() =>
                            briefingAudioExporting()
                              ? `${briefingAudioExportStage() || "正在生成…"}（点击取消）`
                              : briefingAudioExportDone()
                                ? "已保存至「下载」"
                                : "下载完整早报音频"
                          }
                          placement="top"
                          disabled={controlsTooltipDisabled}
                        />
                      }
                      activeStyle={sipIconPressStyle(false)}
                      style={{ cursor: "pointer", ...sipButtonTransition() }}
                      class={iconBtnClass}
                    >
                      <If
                        when={briefingAudioExporting()}
                        else={
                          <If
                            when={briefingAudioExportDone()}
                            else={<Ico icon={Download} size={13.5} class="text-muted-foreground" />}
                          >
                            <Ico icon={Check} size={13.5} class="text-emerald-600 dark:text-emerald-400" />
                          </If>
                        }
                      >
                        <SipSpinner size={12.5} />
                      </If>
                    </View>
                  </View>

                  <View class="flex-row items-center gap-2.5">
                    <View
                      testID="briefing-mini-prev"
                      onPress={prevBriefingSegment}
                      role="button"
                      accessibilityLabel="上一条"
                      tooltip={<SipTooltip label="上一条" placement="top" disabled={controlsTooltipDisabled} />}
                      activeStyle={sipIconPressStyle(idx() <= 0)}
                      style={{
                        cursor: idx() > 0 ? "pointer" : "default",
                        opacity: idx() > 0 ? 1 : 0.35,
                        ...sipButtonTransition(),
                      }}
                      class="w-[28px] h-[28px] rounded-full items-center justify-center hover:bg-accent active:opacity-75"
                    >
                      <Ico icon={SkipBack} size={14} class="text-foreground" />
                    </View>

                    <View
                      testID="briefing-mini-toggle"
                      onPress={handleTogglePlay}
                      role="button"
                      accessibilityLabel={loading() ? "正在加载早报" : playing() ? "暂停早报" : "继续播报"}
                      tooltip={
                        <SipTooltip
                          label={() => (loading() ? "正在准备…" : playing() ? "暂停" : "继续播报")}
                          placement="top"
                          disabled={controlsTooltipDisabled}
                        />
                      }
                      activeStyle={sipIconPressStyle(false)}
                      style={{
                        width: 34,
                        height: 34,
                        backgroundColor: SIP_ACCENT.mark,
                        cursor: "pointer",
                        ...sipButtonTransition(),
                      }}
                      class="rounded-full items-center justify-center hover:opacity-90 active:opacity-75"
                    >
                      <If
                        when={showToggleSpinner()}
                        else={
                          <Ico
                            icon={playing() ? Pause : Play}
                            size={14}
                            class="text-white"
                          />
                        }
                      >
                        <SipSpinner size={14} color="#FFFFFF" />
                      </If>
                    </View>

                    <View
                      testID="briefing-mini-next"
                      onPress={nextBriefingSegment}
                      role="button"
                      accessibilityLabel="下一条"
                      tooltip={<SipTooltip label="下一条" placement="top" disabled={controlsTooltipDisabled} />}
                      activeStyle={sipIconPressStyle(idx() + 1 >= total())}
                      style={{
                        cursor: idx() + 1 < total() ? "pointer" : "default",
                        opacity: idx() + 1 < total() ? 1 : 0.35,
                        ...sipButtonTransition(),
                      }}
                      class="w-[28px] h-[28px] rounded-full items-center justify-center hover:bg-accent active:opacity-75"
                    >
                      <Ico icon={SkipForward} size={14} class="text-foreground" />
                    </View>
                  </View>

                  <View class="flex-1 flex-row items-center justify-end gap-0.5">
                    <If when={hasDesktopWindows}>
                      <View
                        testID="briefing-desktop-subs"
                        role="button"
                        accessibilityLabel={miniDesktopSubsOn() ? "收回桌面字幕" : "弹出桌面字幕"}
                        accessibilityState={{ selected: miniDesktopSubsOn() }}
                        tooltip={
                          <SipTooltip
                            label={() => (miniDesktopSubsOn() ? "收回桌面字幕" : "弹出桌面字幕")}
                            placement="top"
                            disabled={controlsTooltipDisabled}
                          />
                        }
                        activeStyle={sipIconPressStyle(false)}
                        style={{ cursor: "pointer", ...sipButtonTransition() }}
                        class={
                          miniDesktopSubsOn()
                            ? "w-[26px] h-[26px] rounded-full items-center justify-center bg-sip-dot/12 hover:bg-sip-dot/20 active:opacity-75"
                            : iconBtnClass
                        }
                        onPress={toggleMiniDesktopSubs}
                      >
                        <Ico
                          icon={Monitor}
                          size={13.5}
                          class={miniDesktopSubsOn() ? SIP_ACCENT.icon : "text-muted-foreground"}
                        />
                      </View>
                    </If>
                    <View
                      onPress={jumpToCurrentTarget}
                      role="button"
                      accessibilityLabel="查看原文"
                      tooltip={<SipTooltip label="查看原文" placement="top" disabled={controlsTooltipDisabled} />}
                      activeStyle={sipIconPressStyle(false)}
                      style={{ cursor: "pointer", ...sipButtonTransition() }}
                      class={iconBtnClass}
                    >
                      <Ico icon={BookOpen} size={13.5} class="text-muted-foreground" />
                    </View>
                  </View>
                </View>
            </If>
            <If when={isEpisode()}>
              <View class="flex-row items-center">
                <View class="flex-1 flex-row items-center">
                  <RateMenu
                    testID="global-mini-rate"
                    pill
                    align="start"
                    above={openAbove()}
                    rate={globalAudioRate}
                    change={setGlobalAudioRate}
                    onOpen={(v) => rateOpen.set(v)}
                    tooltipDisabled={controlsTooltipDisabled}
                    capHint={() => (globalAudioRate() > 2 ? "当前音频内核最高 2.0×" : null)}
                  />
                </View>

                <View class="flex-row items-center gap-2.5">
                  <View
                    testID="global-mini-back15"
                    onPress={() => skipGlobalEpisode(-15)}
                    role="button"
                    accessibilityLabel={t("player.skipBack15")}
                    tooltip={<SipTooltip label={() => t("player.skipBack15")} placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class="w-[28px] h-[28px] rounded-full items-center justify-center hover:bg-accent active:opacity-75"
                  >
                    <Ico icon={RotateCcw} size={14} class="text-foreground" />
                  </View>

                  <View
                    testID="global-mini-toggle"
                    onPress={handleTogglePlay}
                    role="button"
                    accessibilityLabel={loading() ? "正在缓冲音频" : playing() ? "暂停" : "继续播放"}
                    tooltip={
                      <SipTooltip
                        label={() => (loading() ? "正在缓冲…" : playing() ? "暂停" : "继续播放")}
                        placement="top"
                        disabled={controlsTooltipDisabled}
                      />
                    }
                    activeStyle={sipIconPressStyle(false)}
                    style={{
                      width: 34,
                      height: 34,
                      backgroundColor: SIP_ACCENT.mark,
                      cursor: "pointer",
                      ...sipButtonTransition(),
                    }}
                    class="rounded-full items-center justify-center hover:opacity-90 active:opacity-75"
                  >
                    <If
                      when={showToggleSpinner()}
                      else={
                        <Ico
                          icon={playing() ? Pause : Play}
                          size={14}
                          class="text-white"
                        />
                      }
                    >
                      <SipSpinner size={14} color="#FFFFFF" />
                    </If>
                  </View>

                  <View
                    testID="global-mini-fwd30"
                    onPress={() => skipGlobalEpisode(30)}
                    role="button"
                    accessibilityLabel={t("player.skipForward30")}
                    tooltip={<SipTooltip label={() => t("player.skipForward30")} placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class="w-[28px] h-[28px] rounded-full items-center justify-center hover:bg-accent active:opacity-75"
                  >
                    <Ico icon={RotateCw} size={14} class="text-foreground" />
                  </View>
                </View>

                <View class="flex-1 flex-row items-center justify-end gap-0.5">
                  <If when={hasDesktopWindows && epTimedLines().length > 0}>
                    <View
                      testID="global-mini-desktop-subs"
                      role="button"
                      accessibilityLabel={miniDesktopSubsOn() ? "收回桌面字幕" : "弹出桌面字幕"}
                      accessibilityState={{ selected: miniDesktopSubsOn() }}
                      tooltip={
                        <SipTooltip
                          label={() => (miniDesktopSubsOn() ? "收回桌面字幕" : "弹出桌面字幕")}
                          placement="top"
                          disabled={controlsTooltipDisabled}
                        />
                      }
                      activeStyle={sipIconPressStyle(false)}
                      style={{ cursor: "pointer", ...sipButtonTransition() }}
                      class={
                        miniDesktopSubsOn()
                          ? "w-[26px] h-[26px] rounded-full items-center justify-center bg-sip-dot/12 hover:bg-sip-dot/20 active:opacity-75"
                          : iconBtnClass
                      }
                      onPress={toggleMiniDesktopSubs}
                    >
                      <Ico
                        icon={Monitor}
                        size={13.5}
                        class={miniDesktopSubsOn() ? SIP_ACCENT.icon : "text-muted-foreground"}
                      />
                    </View>
                  </If>
                  <View
                    onPress={jumpToCurrentTarget}
                    role="button"
                    accessibilityLabel="查看字幕与精读"
                    tooltip={<SipTooltip label="查看字幕与精读" placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class={iconBtnClass}
                  >
                    <Ico icon={Subtitles} size={14} class="text-muted-foreground" />
                  </View>
                </View>
              </View>
            </If>
            <If when={isReadAloud()}>
              {/* Tier 3 (Read-Aloud): Rate + Optional Lang | Prev / Play / Next | Voice / Sleep / Follow / More */}
              <View class="flex-row items-center justify-between gap-1">
                <View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}>
                  <RateMenu
                    rate={sipTts.rate}
                    reading
                    align="start"
                    above={openAbove()}
                    onOpen={(v) => rateOpen.set(v)}
                    tooltipDisabled={controlsTooltipDisabled}
                    capHint={() =>
                      sipTts.rate() > 2 && !ttsSupportsSpeedAbove2(sipTts.profile().engine, sipTts.profile().model)
                        ? "当前音色内核最高 2.0×"
                        : null
                    }
                    change={(r) => {
                      sipTts.setRate(r);
                      void updateSipTypography({ readRate: r });
                    }}
                  />
                  <If when={Boolean(readActions()?.language?.current())}>
                    <View
                      ref={langAnchor.ref}
                      testID="read-language"
                      role="button"
                      accessibilityLabel={`${t("speech.language")} · ${readActions()?.language?.current() === "zh" ? t("speech.chinese") : t("reader.modeOriginal")}`}
                      accessibilityState={{ expanded: langOpen() }}
                      tooltip={
                        <SipTooltip
                          label={() => t("speech.language")}
                          placement="top"
                          disabled={() => controlsTooltipDisabled() || langOpen()}
                        />
                      }
                      style={{
                        cursor: "pointer",
                        height: 26,
                        paddingHorizontal: resolvedUiLocale() === "en" ? 6 : 6,
                      }}
                      class="flex-row items-center justify-center gap-0.5 rounded-md border border-border bg-card hover:bg-accent active:opacity-75"
                      onPress={() => langOpen.update((v) => !v)}
                    >
                      <Text class="text-[11px] font-medium text-foreground">
                        {readActions()?.language?.current() === "zh"
                          ? t("speech.chinese")
                          : t("reader.modeOriginal")}
                      </Text>
                      <Ico icon={ChevronDown} size={10} class="text-muted-foreground" />
                    </View>
                  </If>
                </View>

                <View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}>
                  <View
                    testID="read-prev"
                    onPress={() => {
                      if (Date.now() < suppressPressUntil || isPreviewing()) return;
                      if (idx() > 0) sipTts.skip(-1);
                    }}
                    role="button"
                    accessibilityLabel="上一句"
                    tooltip={<SipTooltip label="上一句" placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(idx() <= 0 || isPreviewing())}
                    style={{
                      cursor: idx() > 0 && !isPreviewing() ? "pointer" : "default",
                      opacity: idx() > 0 && !isPreviewing() ? 1 : 0.35,
                      ...sipButtonTransition(),
                    }}
                    class="w-[26px] h-[26px] rounded-full items-center justify-center hover:bg-accent active:opacity-75"
                  >
                    <Ico icon={SkipBack} size={13.5} class="text-foreground" />
                  </View>

                  <View
                    testID="read-toggle"
                    onPress={handleTogglePlay}
                    role="button"
                    accessibilityLabel={
                      isPreviewing()
                        ? "停止试听"
                        : loading()
                          ? "正在准备朗读"
                          : playing()
                            ? "暂停朗读"
                            : sipTts.state() === "ended"
                              ? "重新朗读"
                              : sipTts.state() === "error"
                                ? "重试朗读"
                                : "继续朗读"
                    }
                    tooltip={
                      <SipTooltip
                        label={() =>
                          isPreviewing()
                            ? "停止试听"
                            : loading()
                              ? "正在准备…"
                              : playing()
                                ? "暂停"
                                : sipTts.state() === "ended"
                                  ? "重新朗读"
                                  : sipTts.state() === "error"
                                    ? "重试"
                                    : "继续朗读"
                        }
                        placement="top"
                        disabled={controlsTooltipDisabled}
                      />
                    }
                    activeStyle={sipIconPressStyle(false)}
                    style={{
                      width: 32,
                      height: 32,
                      backgroundColor: SIP_ACCENT.mark,
                      cursor: "pointer",
                      ...sipButtonTransition(),
                    }}
                    class="rounded-full items-center justify-center hover:opacity-90 active:opacity-75"
                  >
                    <If
                      when={showToggleSpinner()}
                      else={
                        <Ico
                          icon={
                            playing()
                              ? Pause
                              : sipTts.state() === "ended" || sipTts.state() === "error"
                                ? RotateCcw
                                : Play
                          }
                          size={13.5}
                          class="text-white"
                        />
                      }
                    >
                      <SipSpinner size={13} color="#FFFFFF" />
                    </If>
                  </View>

                  <View
                    testID="read-next"
                    onPress={() => {
                      if (Date.now() < suppressPressUntil || isPreviewing()) return;
                      if (idx() + 1 < total()) sipTts.skip(1);
                    }}
                    role="button"
                    accessibilityLabel="下一句"
                    tooltip={<SipTooltip label="下一句" placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(idx() + 1 >= total() || isPreviewing())}
                    style={{
                      cursor: idx() + 1 < total() && !isPreviewing() ? "pointer" : "default",
                      opacity: idx() + 1 < total() && !isPreviewing() ? 1 : 0.35,
                      ...sipButtonTransition(),
                    }}
                    class="w-[26px] h-[26px] rounded-full items-center justify-center hover:bg-accent active:opacity-75"
                  >
                    <Ico icon={SkipForward} size={13.5} class="text-foreground" />
                  </View>
                </View>

                <View class="flex-row items-center gap-0.5" style={{ flexShrink: 0 }}>
                  <If when={hasDesktopWindows}>
                    <View
                      testID="read-desktop-subs"
                      role="button"
                      accessibilityLabel={miniDesktopSubsOn() ? "收回桌面字幕" : "弹出桌面字幕"}
                      accessibilityState={{ selected: miniDesktopSubsOn() }}
                      tooltip={
                        <SipTooltip
                          label={() => (miniDesktopSubsOn() ? "收回桌面字幕" : "弹出桌面字幕")}
                          placement="top"
                          disabled={controlsTooltipDisabled}
                        />
                      }
                      activeStyle={sipIconPressStyle(false)}
                      style={{ cursor: "pointer", ...sipButtonTransition() }}
                      class={
                        miniDesktopSubsOn()
                          ? "w-[26px] h-[26px] rounded-full items-center justify-center bg-sip-dot/12 hover:bg-sip-dot/20 active:opacity-75"
                          : iconBtnClass
                      }
                      onPress={toggleMiniDesktopSubs}
                    >
                      <Ico
                        icon={Monitor}
                        size={13.5}
                        class={miniDesktopSubsOn() ? SIP_ACCENT.icon : "text-muted-foreground"}
                      />
                    </View>
                  </If>

                  <View
                    ref={voiceAnchor.ref}
                    testID="read-voice"
                    role="button"
                    accessibilityLabel="切换朗读音色"
                    tooltip={
                      <SipTooltip
                        label={() => `切换音色与引擎 · ${formatTtsVoiceLabel(sipTts.profile().engine, sipTts.profile().voice, systemVoices(), sipTts.profile().model)}`}
                        placement="top"
                        disabled={() => controlsTooltipDisabled() || voiceOpen()}
                      />
                    }
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class={iconBtnClass}
                    onPress={() => {
                      if (Date.now() < suppressPressUntil) return;
                      loadSystemVoices();
                      voiceOpen.update((v) => !v);
                    }}
                  >
                    <Ico icon={Headphones} size={13.5} class="text-muted-foreground" />
                  </View>

                  <View
                    testID="read-follow"
                    role="button"
                    accessibilityLabel={sipTts.follow() ? "正在跟随朗读" : "定位朗读"}
                    tooltip={
                      <SipTooltip
                        label={() =>
                          sipTts.follow() ? "正在跟随（手动滚动自动解除）" : "定位朗读"
                        }
                        placement="top"
                        disabled={controlsTooltipDisabled}
                      />
                    }
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class={
                      sipTts.follow()
                        ? "w-[26px] h-[26px] rounded-full items-center justify-center bg-sip-dot/12 hover:bg-sip-dot/20 active:opacity-75"
                        : iconBtnClass
                    }
                    onPress={() => {
                      if (Date.now() < suppressPressUntil) return;
                      if (!sipTts.follow()) {
                        sipTts.setFollow(true);
                        jumpToCurrentTarget();
                      } else {
                        sipTts.setFollow(false);
                      }
                    }}
                  >
                    <Ico
                      icon={Compass}
                      size={13.5}
                      class={sipTts.follow() ? SIP_ACCENT.icon : "text-muted-foreground"}
                    />
                  </View>

                  <View
                    ref={moreAnchor.ref}
                    testID="read-more"
                    role="button"
                    accessibilityLabel="更多朗读选项"
                    tooltip={
                      <SipTooltip
                        label="更多选项"
                        placement="top"
                        disabled={() => controlsTooltipDisabled() || moreOpen()}
                      />
                    }
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class={iconBtnClass}
                    onPress={() => {
                      if (Date.now() < suppressPressUntil) return;
                      moreOpen.update((v) => !v);
                    }}
                  >
                    <Ico icon={Ellipsis} size={13.5} class="text-muted-foreground" />
                  </View>
                </View>
              </View>
            </If>
          </View>
        </If>

        {/* Read-Aloud Popovers anchored outside overflow clipping */}
        <If when={isReadAloud() && langOpen()}>
          <Popup anchor={langAnchor} above={openAbove()} align="end" close={() => langOpen.set(false)}>
            <SipPopoverCard class="w-[152px] p-1">
              {(["orig", "zh"] as const).map((side) => {
                const selected = () => readActions()?.language?.current() === side;
                const text = () => (side === "zh" ? t("speech.zh") : t("speech.orig"));
                return (
                  <View
                    role="button"
                    testID={`speech-side-${side}`}
                    accessibilityLabel={text()}
                    accessibilityState={{ selected: selected() }}
                    class="flex-row items-center justify-between h-8 rounded-lg px-3 hover:bg-accent active:opacity-75"
                    style={{ cursor: "pointer" }}
                    onPress={() => {
                      langOpen.set(false);
                      readActions()?.language?.select(side);
                    }}
                  >
                    <Text
                      class={
                        selected()
                          ? "text-[13px] font-semibold text-foreground"
                          : "text-[13px] text-muted-foreground"
                      }
                    >
                      {text()}
                    </Text>
                    <If when={selected()}>
                      <Ico icon={Check} size={13} class={SIP_ACCENT.icon} />
                    </If>
                  </View>
                );
              })}
            </SipPopoverCard>
          </Popup>
        </If>

        <If when={isReadAloud() && voiceOpen()}>
          <Popup anchor={voiceAnchor} above={openAbove()} align="end" close={() => voiceOpen.set(false)}>
            <TtsVoicePopover
              close={() => voiceOpen.set(false)}
              onSelectProfile={readActions()?.onProfileChange}
            />
          </Popup>
        </If>

        <If when={isReadAloud() && sleepOpen()}>
          <Popup anchor={moreAnchor} above={openAbove()} align="end" close={() => sleepOpen.set(false)}>
            <SipPopoverCard class="w-[216px] p-2 gap-1">
              <Text class="px-2 py-1 text-[11px] font-medium text-muted-foreground">睡眠定时停止</Text>
              {(
                [
                  ["off", "关闭"],
                  [15, "15 分钟"],
                  [30, "30 分钟"],
                  [60, "60 分钟"],
                  ["endOfChapter", "播完本章"],
                ] as const
              ).map(([opt, label]) => {
                const active = () => {
                  if (opt === "off") return sipTts.sleepMode() === "off";
                  if (opt === "endOfChapter") return sipTts.sleepMode() === "endOfChapter";
                  return false;
                };
                return (
                  <View
                    role="button"
                    testID={`read-sleep-${opt}`}
                    style={{ cursor: "pointer" }}
                    class={
                      active()
                        ? "rounded-lg px-2.5 h-8 flex-row items-center justify-between bg-sip-dot/12"
                        : "rounded-lg px-2.5 h-8 flex-row items-center justify-between hover:bg-accent active:opacity-75"
                    }
                    onPress={() => {
                      sipTts.setSleepTimer(opt, () =>
                        notify(
                          opt === "endOfChapter"
                            ? "本章已朗读完毕，已按定时停止"
                            : "已按睡眠定时停止朗读"
                        )
                      );
                      sleepOpen.set(false);
                    }}
                  >
                    <Text
                      class={
                        active()
                          ? `text-[12px] font-medium ${SIP_ACCENT.text}`
                          : "text-[12px] text-foreground"
                      }
                    >
                      {label}
                    </Text>
                  </View>
                );
              })}
              <View class="pt-1 mt-0.5 border-t border-border/60 flex-row items-center gap-1.5 px-1">
                <Input
                  value={customMinutes()}
                  onChange={(e) => customMinutes.set(e.value.replace(/[^\d]/g, "").slice(0, 3))}
                  placeholder="分钟"
                  class="flex-1 h-7 rounded-md border border-border bg-background px-2 text-[12px] text-foreground"
                />
                <View
                  role="button"
                  testID="read-sleep-custom-apply"
                  style={{ cursor: "pointer" }}
                  class="h-7 px-2.5 rounded-md bg-primary items-center justify-center hover:opacity-90 active:opacity-75"
                  onPress={() => {
                    const mins = Number(customMinutes());
                    if (!Number.isFinite(mins) || mins < 1 || mins > 480) {
                      notify("请输入 1–480 分钟", "error");
                      return;
                    }
                    sipTts.setSleepTimer(mins, () => notify("已按睡眠定时停止朗读"));
                    sleepOpen.set(false);
                  }}
                >
                  <Text class="text-[11px] font-medium text-primary-foreground">定时</Text>
                </View>
              </View>
            </SipPopoverCard>
          </Popup>
        </If>

        <If when={isReadAloud() && moreOpen()}>
          <Popup anchor={moreAnchor} above={openAbove()} align="end" close={() => moreOpen.set(false)}>
            <SipPopoverCard class="w-[196px] p-1 gap-0.5">
              <If when={Boolean(readActions()?.onToggleSpotlight)}>
                <View
                  role="button"
                  testID="read-spotlight"
                  style={{ cursor: "pointer" }}
                  class={
                    readActions()?.spotlight?.()
                      ? "rounded-lg px-2.5 h-8 flex-row items-center gap-2 bg-sip-dot/12"
                      : "rounded-lg px-2.5 h-8 flex-row items-center gap-2 hover:bg-accent active:opacity-75"
                  }
                  onPress={() => {
                    moreOpen.set(false);
                    readActions()?.onToggleSpotlight?.();
                  }}
                >
                  <Ico
                    icon={Eye}
                    size={13.5}
                    class={readActions()?.spotlight?.() ? SIP_ACCENT.icon : "text-muted-foreground"}
                  />
                  <Text class="text-[12.5px] text-foreground">
                    {readActions()?.spotlight?.() ? "关闭聚光灯" : "聚光灯模式"}
                  </Text>
                </View>
              </If>
              <If when={Boolean(readActions()?.onReadFromHere)}>
                <View
                  role="button"
                  style={{ cursor: "pointer" }}
                  class="rounded-lg px-2.5 h-8 flex-row items-center gap-2 hover:bg-accent active:opacity-75"
                  onPress={() => {
                    moreOpen.set(false);
                    readActions()?.onReadFromHere?.();
                  }}
                >
                  <Ico icon={BookOpen} size={13.5} class="text-muted-foreground" />
                  <Text class="text-[12.5px] text-foreground">从当前页读</Text>
                </View>
              </If>
              <View
                role="button"
                testID="read-speech-highlight"
                accessibilityLabel={t("speech.highlight")}
                accessibilityState={{ selected: speechHighlight() }}
                style={{ cursor: "pointer" }}
                class={
                  speechHighlight()
                    ? "rounded-lg px-2.5 h-8 flex-row items-center justify-between gap-2 bg-sip-dot/12 hover:bg-sip-dot/20 active:opacity-75"
                    : "rounded-lg px-2.5 h-8 flex-row items-center justify-between gap-2 hover:bg-accent active:opacity-75"
                }
                onPress={() => {
                  const next = !speechHighlight();
                  moreOpen.set(false);
                  void saveSpeechOption({ sipSpeechHighlight: next })
                    .then(() => notify(next ? "已开启朗读高亮" : "已关闭朗读高亮"))
                    .catch(() => notify(t("speech.failed"), "error"));
                }}
              >
                <View class="flex-row items-center gap-2 min-w-0">
                  <Ico
                    icon={Highlighter}
                    size={13.5}
                    class={speechHighlight() ? SIP_ACCENT.icon : "text-muted-foreground"}
                  />
                  <Text class="text-[12.5px] text-foreground">{t("speech.highlight")}</Text>
                </View>
                <If when={speechHighlight()}>
                  <Ico icon={Check} size={13} class={SIP_ACCENT.icon} />
                </If>
              </View>
              <View
                role="button"
                testID="read-sleep"
                accessibilityLabel={sleepBadge() ? `睡眠定时 · ${sleepBadge()}` : "睡眠定时"}
                style={{ cursor: "pointer" }}
                class={
                  sleepBadge()
                    ? "rounded-lg px-2.5 h-8 flex-row items-center justify-between gap-2 bg-sip-dot/12 hover:bg-sip-dot/20 active:opacity-75"
                    : "rounded-lg px-2.5 h-8 flex-row items-center justify-between gap-2 hover:bg-accent active:opacity-75"
                }
                onPress={() => {
                  moreOpen.set(false);
                  sleepOpen.set(true);
                }}
              >
                <View class="flex-row items-center gap-2 min-w-0">
                  <Ico
                    icon={Clock}
                    size={13.5}
                    class={sleepBadge() ? SIP_ACCENT.icon : "text-muted-foreground"}
                  />
                  <Text class="text-[12.5px] text-foreground">睡眠定时</Text>
                </View>
                <If when={Boolean(sleepBadge())}>
                  <Text class={`text-[11px] font-medium tabular-nums ${SIP_ACCENT.text}`}>
                    {sleepBadge()}
                  </Text>
                </If>
              </View>
              <View
                role="button"
                style={{ cursor: "pointer" }}
                class="rounded-lg px-2.5 h-8 flex-row items-center gap-2 hover:bg-accent active:opacity-75"
                onPress={() => {
                  moreOpen.set(false);
                  if (readActions()?.onRestart) readActions()!.onRestart!();
                  else sipTts.playIndex(0);
                }}
              >
                <Ico icon={RotateCcw} size={13.5} class="text-muted-foreground" />
                <Text class="text-[12.5px] text-foreground">从头朗读</Text>
              </View>
              <View
                role="button"
                style={{ cursor: "pointer" }}
                class="rounded-lg px-2.5 h-8 flex-row items-center gap-2 hover:bg-accent active:opacity-75"
                onPress={() => {
                  moreOpen.set(false);
                  openSettingsPage("tts");
                }}
              >
                <Ico icon={Settings} size={13.5} class="text-muted-foreground" />
                <Text class="text-[12.5px] text-foreground">朗读与音色设置</Text>
              </View>
            </SipPopoverCard>
          </Popup>
        </If>
      </View>
    </If>
    <If when={hasDesktopWindows && miniDesktopSubsOn() && mode() !== null && desktopSubtitleOwner() === "mini"}>
      <DesktopSubtitleWindow
        lines={desktopSubLines}
        wordSource={desktopSubWordSource}
        paused={() => !playing()}
        rate={() => (isEpisode() ? globalAudioRate() : sipTts.rate())}
        rates={DESKTOP_SUB_RATES}
        changeRate={(r) => {
          if (isEpisode()) {
            setGlobalAudioRate(r);
          } else {
            sipTts.setRate(r);
            void updateSipTypography({ readRate: r });
          }
        }}
        playbackControls={() => (
          <View class="flex-row items-center gap-1">
            <View
              role="button"
              accessibilityLabel={isEpisode() ? t("player.skipBack15") : "上一句"}
              style={{ cursor: "pointer" }}
              class="w-7 h-7 rounded-full items-center justify-center hover:bg-accent active:opacity-75"
              onPress={() => {
                if (isEpisode()) skipGlobalEpisode(-15);
                else if (isReadAloud()) {
                  if (idx() > 0) sipTts.skip(-1);
                } else prevBriefingSegment();
              }}
            >
              <Ico icon={isEpisode() ? RotateCcw : SkipBack} size={13.5} class="text-foreground" />
            </View>
            <View
              role="button"
              accessibilityLabel={playing() ? "暂停" : "播放"}
              style={{ cursor: "pointer", backgroundColor: SIP_ACCENT.mark }}
              class="w-7 h-7 rounded-full items-center justify-center hover:opacity-90 active:opacity-75"
              onPress={handleTogglePlay}
            >
              <Ico icon={playing() ? Pause : Play} size={13} class="text-white" />
            </View>
            <View
              role="button"
              accessibilityLabel={isEpisode() ? t("player.skipForward30") : "下一句"}
              style={{ cursor: "pointer" }}
              class="w-7 h-7 rounded-full items-center justify-center hover:bg-accent active:opacity-75"
              onPress={() => {
                if (isEpisode()) skipGlobalEpisode(30);
                else if (isReadAloud()) {
                  if (idx() + 1 < total()) sipTts.skip(1);
                } else nextBriefingSegment();
              }}
            >
              <Ico icon={isEpisode() ? RotateCw : SkipForward} size={13.5} class="text-foreground" />
            </View>
          </View>
        )}
        close={closeMiniDesktopSubs}
      />
    </If>
    </>
  );
}
