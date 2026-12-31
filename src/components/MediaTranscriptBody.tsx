/**
 * [INPUT]: knowledge 按当前来源提供划线。List 回收字幕行。study 共享查找、校准、跟读与循环。restoreTranscript 交换两版字幕。TranscriptionControls 提供换引擎重转和任务操作。recognition 读取模型、语言和可用引擎。SelectionBar 显示整句与选段工具。WordCard 保存字幕原句、译文和起止时间。Popup/SipPopoverCard 提供顶栏「更多」自定义下拉菜单。SIP_ACCENT 提供品牌橙。使用 Overlay、signal、Text、View, appStore, types, utils/format, Icons, SipPixelFriend
 * [OUTPUT]: 实时字幕按播放位置跟随。手动滚动后可回到当前句。复制和导出与音轨、校准分组显示。字幕工具条去底线轻浮，未翻译提示收进圆角小卡，底部「回到当前句」升级为单层浅色玻璃胶囊（含循环分割线）。区分转写与翻译失败。长节目按小时显示时间。右侧字幕文稿跟随全局正文字号（较长文正文收敛 2px），不随视频画面字幕字号联动。exports MediaTranscriptBody reusable synced bilingual transcript view with compact overflow toolbar, progressive-disclosure transcription & quote actions
 * [POS]: Shared transcript view mounted inside MediaCompanionPanel (side mode) or directly below player (below mode)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { t as tr } from "../utils/i18n";
import { highlightsForSource } from "../store/knowledge";
import { EngineDialog, TranscriptionCraftStage, TranscriptionProgress } from "./TranscriptionControls";
import { recognition, supportsFastAlignToggle } from "../store/transcription";
import { SelectionBar } from "./SelectionTools";
import { mediaPassage,translateTool } from "../store/selection";
import { parseHighlightColor } from "../utils/textHighlights";
import { createProgrammaticScrollGuard, extractWheelDelta, isVerticalWheelIntent, resolveTranscriptFollowTarget } from "../utils/scrollFollowIntent";
import { isUpcomingOrLiveError } from "../utils/subtitlePieces";
import { ShadowingBar } from "./ShadowingBar";
import { LookupSentence, openWordCard, wordCardsEnabled } from "./WordCard";
import { isAnalyzableEnglishSentence, openSentenceAnalysis } from "./SentenceAnalysisDialog";
import { ENGLISH_LEVEL_OPTIONS, knownWordsTick } from "../utils/difficultWords";
import {
  buildScannedWordLookup,
  buildTranscriptScanSample,
  buildWordHighlightKindMap,
  extractSentenceGlossWords,
  isEnglishLearningTranscript,
  isPrimarilyChineseTranscript,
} from "../utils/mediaEnglishStudy";
import { activeThemePalette, SIP_ACCENT, SIP_BACKDROP } from "../utils/tokens";
import { cleanup, Clipboard, colorScheme, Overlay,type Bounds, computed, List, signal, Text, View,effect,untracked,type ListRef } from "nsh";
import {Input} from "nsh/base";
import { sipApi } from "../api/client";
import { alignBarOpen, anchorTimeMap, effectiveOffset, formatOffset, playbackTime, playhead, timedLines, finding, findTick, loopLine, shadowMode, matches, pane, editLine, missing, activeMediaWordHighlights } from "../store/study";
import { MediaAlignBar } from "./MediaAlignBar";
import { cancelCuePolish, polishEpisodeTranscript, polishState } from "../utils/cuePolish";
import { needsSentencing } from "../utils/cueSentencing";
import {Search,ChevronUp,ChevronDown,X} from "./Icons";
import {
  activeEpisodeDetail,
  activeTasks,
  applyEpisodeStudyDetail,
  cancelTranslateEpisode,
  fetchOfficialTranscript,
  getMediaAiJob,
  restoreTranscript,
  companionPrefs,
  episodeLoading,
  notify,
  openSettingsPage,
  proofreadActiveEpisode,
  retranslateEpisodeLine,
  selectedEpisodeId,
  sipSettings,
  startEpisodeTranscribe,
  transcriptFetchErrors,
  translateActiveEpisode,
  unifiedSettings,
  updateSipTypography,
} from "../store/appStore";
import type { EnglishLevel, EpisodeDetail, ScannedWordItem } from "../types";
import { isNonChineseText } from "../utils/bilingual";
import {
  resolveEnglishFontFamily,
  resolveEnglishFontSize,
  resolveFontFamily,
} from "../utils/fonts";
import { formatClock } from "../utils/format";
import {
  BookOpen,
  Check,
  Compass,
  Copy,
  Cpu,
  Download,
  Ellipsis,
  Feather,
  GitBranch,
  Highlighter,
  Ico,
  ImageIcon,
  Languages,
  PenLine,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Subtitles,
} from "./Icons";
import { Popup, popupAnchor, SipPopoverCard } from "./Popup";
import { SipPixelFriend } from "./SipPixelFriend";
import { SipSpinner } from "./SipArt";
import { SipButton } from "./SipButton";

export interface MediaTranscriptBodyProps {
  detail: () => EpisodeDetail;
  activeSegmentIndex: () => number;
  currentTime?: () => number;
  isPlaying?: () => boolean;
  onTogglePlay?: () => void;
  autoFetchingSub: () => boolean;
  enginePickerOpen: () => boolean;
  setEnginePickerOpen: (v: boolean) => void;
  onSeek: (sec: number) => void;
  embedded?: boolean;
  onRegisterSelectForTest?: (fn: (idx: number, text: string, bounds?: Bounds | null) => void) => void;
}

export function MediaTranscriptBody(props: MediaTranscriptBodyProps) {
  // 点操作按钮会先清空系统选区。保留明确可见的选段，直到用户切换或改用整句。
  const excerpt = signal<{episode:string;index:number;text:string}|null>(null);
  const anchor=signal<Bounds|null>(null);
  const savedColors=computed(()=>{
    const id=props.detail().episode.id;
    const result=new Map<number,string>();
    for(const h of highlightsForSource(id)){
      if(h.sourceKind==="media"&&h.sourceId===id&&h.timestampSec!=null){
        const start=h.anchorJson?.includes('"start"')?h.positionOrder:h.timestampSec;
        if(start!=null&&!result.has(start))result.set(start,parseHighlightColor(h.color,h.note).dot);
      }
    }
    return result;
  });
  const selectedLineIdx = signal<number | null>(null);
  const toolsVisible = signal(false);
  const current = computed(() => recognition(unifiedSettings()));
  const retranslatingIdx = signal<number | null>(null);
  const startingTranscribe = signal(false);
  const restoring = signal(false);
  const changing = () => {
    const epId = props.detail().episode.id;
    return Boolean(
      translateTask() ||
      retranslatingIdx() !== null ||
      getMediaAiJob("deep", epId) ||
      getMediaAiJob("guide", epId) ||
      startingTranscribe() ||
      restoring()
    );
  };

  async function restore() {
    const {episode, previousTranscript} = props.detail();
    if (!previousTranscript || changing() || transcribeTask()) return;
    restoring.set(true);
    try {
      if (await restoreTranscript(episode.id, previousTranscript)) {
        selectedLineIdx.set(null);
        toolsVisible.set(false);
        excerpt.set(null);
      }
    } finally { restoring.set(false); }
  }

  const activeFontFamily = computed(() => resolveFontFamily(companionPrefs().subtitleFont));
  const activeEnglishFontFamily = computed(() =>
    resolveEnglishFontFamily(sipSettings().englishFontFamily, companionPrefs().subtitleFont)
  );
  const subMode = computed(() => sipSettings().subtitleMode || "bilingual");
  const zhFirst = computed(() => (sipSettings().subtitleOrder || "zh-first") === "zh-first");
  // 右侧字幕文稿跟随全局正文字号（较长文正文收敛 2px 适配伴读栏宽度），不随视频画面字幕字号联动
  const transcriptFontSize = computed(() =>
    Math.max(12, Math.min(24, (sipSettings().fontSize || 17) - 2))
  );
  const origFontForLine = (txt: string) =>
    isNonChineseText(txt) ? activeEnglishFontFamily() : activeFontFamily();
  const origSizeForLine = (txt: string, hasZh: boolean) => {
    const base = hasZh ? Math.max(12, transcriptFontSize() - 2) : transcriptFontSize();
    return isNonChineseText(txt)
      ? resolveEnglishFontSize(base, sipSettings().englishFontSizeOffset, 11, 28)
      : base;
  };

  const translateTask = computed(() => {
    const id = props.detail().episode.id;
    return activeTasks().find((t) => t.id === `translate:${id}` && !t.done) ?? null;
  });

  const transcribeTask = computed(() => {
    const id = props.detail().episode.id;
    return activeTasks().find((t) => t.id === `transcribe:${id}` && !t.done) ?? null;
  });

  const proofreadTask = computed(() => {
    const id = props.detail().episode.id;
    return activeTasks().find((t) => t.id === `proofread:${id}` && !t.done) ?? null;
  });

  const failedTranscribeError = computed(() => {
    const id = props.detail().episode.id;
    const failedTaskErr = activeTasks().find((t) => t.id === `transcribe:${id}` && t.done && t.error)?.error;
    const fetchErr = transcriptFetchErrors()[id];
    const msg = failedTaskErr || fetchErr || "";
    return msg && !isUpcomingOrLiveError(msg) ? msg : null;
  });

  const failedTranslateError = computed(() => {
    const id = props.detail().episode.id;
    return activeTasks().find((t) => t.id === `translate:${id}` && t.done && t.error)?.error ?? null;
  });

  const cancellingTranslate = signal(false);
  const startingTranslate = signal<"google" | "llm" | null>(null);

  const upcomingLiveMsg = computed(() => {
    const id = props.detail().episode.id;
    const failedTaskErr = activeTasks().find((t) => t.id === `transcribe:${id}` && t.done && t.error)?.error;
    const fetchErr = transcriptFetchErrors()[id];
    const msg = failedTaskErr || fetchErr || "";
    return isUpcomingOrLiveError(msg) ? msg : null;
  });
  const recheckingUpcoming = signal(false);
  const copiedAll = signal(false);
  const moreMenuOpen = signal(false);
  const moreMenuAnchor = popupAnchor();
  const vocabMenuOpen = signal(false);
  const vocabMenuAnchor = popupAnchor();
  const scannedWords = signal<ScannedWordItem[]>([]);

  const isChineseOrigTranscript = computed(() =>
    isPrimarilyChineseTranscript(props.detail().transcript?.segments ?? [])
  );
  const isEnglishOrigTranscript = computed(() =>
    isEnglishLearningTranscript(props.detail().transcript?.segments ?? [])
  );
  const effectiveEnglishLevel = computed<EnglishLevel>(
    () => (sipSettings().englishLevel as EnglishLevel) || "cet6"
  );
  const EMPTY_HIGHLIGHT_MAP = new Map<string, "vocab" | "difficult">();
  const scannedWordLookup = computed(() => buildScannedWordLookup(scannedWords()));
  const wordHighlightKinds = computed(() => buildWordHighlightKindMap(scannedWords()));

  let scanSeq = 0;
  let lastScanScopeKey = "";
  const scannedWindowKeys = new Set<string>();
  const accumulatedWordsByKey = new Map<string, ScannedWordItem>();
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    if (scanTimer !== undefined) {
      clearTimeout(scanTimer);
      scanTimer = undefined;
    }
    if (untracked(() => activeMediaWordHighlights().size > 0)) {
      activeMediaWordHighlights.set(EMPTY_HIGHLIGHT_MAP);
    }
  });

  effect(() => {
    const det = props.detail();
    const segs = det.transcript?.segments ?? [];
    const level = effectiveEnglishLevel();
    const tick = knownWordsTick();
    const isEn = isEnglishOrigTranscript();
    const focusIdx = selectedLineIdx() ?? props.activeSegmentIndex();
    if (!isEn || level === "off" || segs.length === 0) {
      lastScanScopeKey = "";
      scannedWindowKeys.clear();
      accumulatedWordsByKey.clear();
      if (untracked(() => scannedWords().length > 0)) scannedWords.set([]);
      if (untracked(() => activeMediaWordHighlights().size > 0)) {
        activeMediaWordHighlights.set(EMPTY_HIGHLIGHT_MAP);
      }
      return;
    }
    const scopeKey = `${det.episode.id}:${det.study?.revision ?? ""}:${level}:${tick}`;
    if (scopeKey !== lastScanScopeKey) {
      lastScanScopeKey = scopeKey;
      scannedWindowKeys.clear();
      accumulatedWordsByKey.clear();
    }
    const sample = buildTranscriptScanSample(segs, focusIdx);
    if (scannedWindowKeys.has(sample.key)) return;
    if (scanTimer !== undefined) clearTimeout(scanTimer);
    const seq = ++scanSeq;
    const targetScope = scopeKey;
    const targetWinKey = sample.key;
    scanTimer = setTimeout(() => {
      if (typeof sipApi.scanDifficultWords !== "function") return;
      void Promise.resolve(sipApi.scanDifficultWords(sample.text, level))
        .then((res) => {
          if (seq !== scanSeq || targetScope !== lastScanScopeKey) return;
          scannedWindowKeys.add(targetWinKey);
          const incoming = Array.isArray(res?.words) ? res.words : [];
          for (const w of incoming) {
            const k = `${w.kind}:${(w.lemma || w.surface).trim().toLowerCase()}`;
            if (!accumulatedWordsByKey.has(k) && accumulatedWordsByKey.size < 480) {
              accumulatedWordsByKey.set(k, w);
            }
          }
          const nextList = Array.from(accumulatedWordsByKey.values());
          scannedWords.set(nextList);
          activeMediaWordHighlights.set(buildWordHighlightKindMap(nextList));
        })
        .catch(() => {
          if (seq !== scanSeq) return;
        });
    }, 80);
  });

  async function copyAllTranscript() {
    const segs = props.detail().transcript?.segments ?? [];
    const zh = props.detail().zh;
    const text = segs
      .map((s, i) => {
        const tStr = formatClock(timeAt(s.start));
        const lineZh = zh?.[i]?.trim();
        return lineZh ? `[${tStr}] ${s.text}\n${lineZh}` : `[${tStr}] ${s.text}`;
      })
      .join("\n\n");
    if (!text) return;
    await Clipboard.write({ text });
    copiedAll.set(true);
    notify("已复制全部字幕");
    setTimeout(() => copiedAll.set(false), 1800);
  }

  const hasZhTranslation = computed(() => {
    const zh = props.detail().zh;
    return Boolean(zh && zh.some((line) => Boolean(line && line.trim())));
  });

  const zhEngineLabel = computed(() => {
    const eng = props.detail().zhEngine;
    if (eng === "ted") return "TED 官方中字";
    if (eng === "bilibili") return "B 站官方字幕";
    if (eng === "shared") return "社区共享双语";
    if (eng === "llm") return "AI 语境精翻";
    if (eng === "google") return "免费极速翻译";
    if (eng === "youtube") return "YouTube 官方中字";
    if (hasZhTranslation()) return "中英双语字幕";
    return "暂无中文对照";
  });

  async function start(skipShared:boolean,choice?:string,languageOverride?:string,fastModeOverride?:boolean,autoProofreadOverride?:boolean) {
    if(startingTranscribe()||transcribeTask())return;
    const selected=recognition(unifiedSettings(),choice);
    const {engine,model}=selected;
    const language=languageOverride||selected.language;
    const fastMode = fastModeOverride ?? selected.fastMode;
    const autoProofread = autoProofreadOverride ?? selected.autoProofread;
    if (!skipShared && !choice && (selected.unavailable || (engine === "local" && !selected.installed))) {
      startingTranscribe.set(true);
      try {
        await fetchOfficialTranscript(props.detail().episode.id);
        const cur = activeEpisodeDetail();
        if (cur?.episode.id === props.detail().episode.id && (cur.transcript?.segments?.length ?? 0) > 0) {
          return;
        }
      } finally {
        startingTranscribe.set(false);
      }
      openSettingsPage("asr");
      return;
    }
    if(choice && selected.unavailable){openSettingsPage("asr");return;}
    if(engine==="local" && !selected.installed){ openSettingsPage("asr"); return; }
    startingTranscribe.set(true);
    try {
      await startEpisodeTranscribe(props.detail().episode.id,{engine,model,language,fastMode,autoProofread},skipShared);
    } finally {startingTranscribe.set(false);}
  }

  const isLiveTranscript = computed(() => props.detail().transcript?.source === "live");
  const timedSegs = computed(() => timedLines(props.detail()));
  const listRef = signal<ListRef | null>(null);
  let lastFollowedKey = "";
  let lastFollowedIdx = -1;
  let lastLayoutKey = "";
  let viewableMin = -1;
  let viewableMax = -1;
  let settleTimer1: ReturnType<typeof setTimeout> | undefined;
  let settleTimer2: ReturnType<typeof setTimeout> | undefined;
  function clearSettleTimers() {
    if (settleTimer1 !== undefined) { clearTimeout(settleTimer1); settleTimer1 = undefined; }
    if (settleTimer2 !== undefined) { clearTimeout(settleTimer2); settleTimer2 = undefined; }
  }
  cleanup(() => {
    clearSettleTimers();
    listRef.set(null);
  });
  const scrollGuard = createProgrammaticScrollGuard();
  const query=signal(""),hit=signal(0),follow=signal(true);
  const results=computed(()=>matches(props.detail().transcript?.segments??[],props.detail().zh,query()));
  const lacks=computed(()=>
    translateTask() || transcribeTask() || !hasZhTranslation()
      ? 0
      : missing(props.detail()).length
  );
  const timeAt=(v:number)=>playbackTime(v,props.detail().study);
  const hasHourTimestamp = computed(() => {
    const segs = props.detail().transcript?.segments ?? [];
    if (segs.length === 0) return false;
    return timeAt(segs[segs.length - 1].start) >= 3600;
  });
  const followTargetIndex = computed(() =>
    resolveTranscriptFollowTarget({
      segments: timedSegs(),
      activeIndex: props.activeSegmentIndex(),
      currentTime: props.currentTime?.() ?? playhead(),
      isTranscribing: Boolean(transcribeTask()),
    })
  );
  const target=()=>finding()&&query().trim()?results()[hit()]:-1;
  function focusLine(i:number, animated = false, forceSettle = false): boolean {
    const l = listRef();
    const count = props.detail().transcript?.segments.length ?? 0;
    if (!l || i < 0 || i >= count) return false;
    clearSettleTimers();
    scrollGuard.markProgrammatic();
    l.scrollToIndex({index:i,animated,viewPosition:0.38});
    const scheduleSettle = (delayMs: number) => setTimeout(() => {
      if (listRef() !== l || !follow() || finding()) return;
      const curTarget = untracked(() => followTargetIndex());
      const curSearch = untracked(() => target());
      if (curTarget !== i && curSearch !== i) return;
      const outside = viewableMin === -1 || i < viewableMin || i > viewableMax;
      if (forceSettle || outside) {
        scrollGuard.markProgrammatic();
        l.scrollToIndex({index:i,animated:false,viewPosition:0.38});
      }
    }, delayMs);
    settleTimer1 = scheduleSettle(110);
    settleTimer2 = scheduleSettle(280);
    return true;
  }
  function step(dir:number){
    const count=results().length;
    if(count){hit.set((hit()+dir+count)%count);focusLine(results()[hit()]);}
  }
  effect(()=>{
    void findTick();
    if(finding()){clearSettleTimers();lastFollowedKey="";lastFollowedIdx=-1;}
    if(!finding()){query.set("");hit.set(0);}
  });
  effect(()=>{
    const j=target();
    if(j!==undefined&&j>=0){lastFollowedKey="";lastFollowedIdx=-1;untracked(()=>focusLine(j, false));}
  });
  effect(()=>{
    const l = listRef();
    if(!l || finding() || !follow()) return;
    const i=followTargetIndex();
    if(i>=0)untracked(()=>{
      const epId = props.detail().episode.id;
      const fk = epId + ":" + i;
      if (fk !== lastFollowedKey) {
        const smooth = lastFollowedKey.startsWith(epId + ":") && lastFollowedIdx >= 0 && Math.abs(i - lastFollowedIdx) <= 6;
        if (focusLine(i, smooth)) {
          lastFollowedKey = fk;
          lastFollowedIdx = i;
        }
      }
    });
  });
  effect(() => {
    const det = props.detail();
    const segCount = det.transcript?.segments.length ?? 0;
    const zh = det.zh;
    let translatedCount = 0;
    if (zh) {
      for (let idx = 0; idx < zh.length; idx++) {
        if (zh[idx]?.trim()) translatedCount++;
      }
    }
    const layoutKey = `${det.episode.id}:${segCount}:${translatedCount}:${subMode()}:${transcriptFontSize()}:${isLiveTranscript() ? 1 : 0}`;
    if (layoutKey === lastLayoutKey) return;
    const hadPrevious = lastLayoutKey.startsWith(det.episode.id + ":");
    lastLayoutKey = layoutKey;
    if (!hadPrevious || !listRef() || !follow() || finding()) return;
    untracked(() => {
      const idx = followTargetIndex();
      if (idx >= 0) focusLine(idx, false, true);
    });
  });
  let key="";
  let lastEpId="";
  effect(()=>{
    const d=props.detail(),next=d.episode.id+":"+d.study?.revision;
    if(d.episode.id!==lastEpId){lastEpId=d.episode.id;alignBarOpen.set(false);}
    if(next===key)return;
    key=next;clearSettleTimers();lastFollowedKey="";lastFollowedIdx=-1;lastLayoutKey="";viewableMin=-1;viewableMax=-1;anchor.set(null);query.set("");hit.set(0);selectedLineIdx.set(null);toolsVisible.set(false);excerpt.set(null);loopLine.set(null);follow.set(true);
  });
  const anchoring = signal(false);
  async function anchorCueHere(refStart: number) {
    if (anchoring()) return;
    const det = props.detail();
    const curId = det.episode.id;
    const segs = det.transcript?.segments ?? [];
    const totalDur = Math.max(det.episode.duration ?? 0, segs.length ? segs[segs.length - 1].end : 0, 60);
    const playSec = props.currentTime?.() ?? playhead();
    const nextMap = anchorTimeMap(det.study, refStart, playSec, totalDur);
    anchoring.set(true);
    try {
      const updated = await sipApi.study<EpisodeDetail>(curId, "save_map", {
        revision: det.study?.revision,
        map: nextMap,
      });
      if (selectedEpisodeId() !== curId) return;
      applyEpisodeStudyDetail(updated);
      notify(`已对齐到此处（偏移 ${formatOffset(effectiveOffset(updated.study, refStart))}）`);
    } catch (e) {
      notify(String(e).replace(/^Error:\s*/, "") || "对齐失败");
    } finally {
      anchoring.set(false);
    }
  }
  function selectSegment(i: number, text: string, b?: Bounds | null) {
    clearSettleTimers();
    follow.set(false);
    excerpt.set({ episode: props.detail().episode.id, index: i, text });
    selectedLineIdx.set(i);
    toolsVisible.set(true);
    anchor.set(b ?? null);
  }
  props.onRegisterSelectForTest?.(selectSegment);
  function renderSegments() {
    const det = props.detail;
    const initialIdx = untracked(() => {
      const t = followTargetIndex();
      return t > 0 ? t : undefined;
    });
    return (
      <List class="flex-1" smoothWheel testID="subtitle-list" contentClass="px-2 py-2 gap-1" ref={r=>{listRef.set(r);}}
        each={det().transcript?.segments??[]} estimatedItemSize={86} keyExtractor={(_,i)=>String(i)}
        initialScrollIndex={initialIdx}
        onViewableItemsChange={info => {
          const items = info.viewableItems;
          if (!items || items.length === 0) return;
          let min = Number.POSITIVE_INFINITY;
          let max = -1;
          for (const item of items) {
            if (typeof item.index === "number") {
              if (item.index < min) min = item.index;
              if (item.index > max) max = item.index;
            }
          }
          if (max >= 0) { viewableMin = min; viewableMax = max; }
        }}
        onScrollDragStart={()=>{clearSettleTimers();scrollGuard.clear();follow.set(false);lastFollowedKey="";lastFollowedIdx=-1;anchor.set(null);}}
        onWheel={(e: any)=>{
          const { deltaX, deltaY } = extractWheelDelta(e);
          if(!isVerticalWheelIntent({deltaX, deltaY}))return;
          clearSettleTimers();scrollGuard.clear();follow.set(false);lastFollowedKey="";lastFollowedIdx=-1;anchor.set(null);
        }}
        footer={
          <If when={Boolean(transcribeTask()) && isLiveTranscript()}>
            <View class="flex-row items-center justify-center gap-2 py-4 px-3">
              <SipSpinner size={12} color={SIP_ACCENT.mark} trackColor="rgba(233,111,26,0.2)" />
              <Text class="text-[11.5px] text-muted-foreground">{tr("liveAsr.next")}</Text>
            </View>
          </If>
        }>
          {(seg, idx) => {
            const zhLine = () => det().zh?.[idx()] ?? null;
            const isPlayingLine = () => props.activeSegmentIndex() === idx();
            const isFocused = () => selectedLineIdx() === idx();
            const term = () => {
              const saved = excerpt();
              return saved?.episode===det().episode.id && saved.index===idx() && (seg().text.includes(saved.text)||zhLine()?.includes(saved.text))
                ? saved.text : "";
            };
            const quote = () => term() || seg().text;
            const select=(text:string,b?:Bounds|null)=>selectSegment(idx(),text,b);
            const dismissOverlay=()=>anchor.set(null);
            const closeSelectionTools=()=>{anchor.set(null);excerpt.set(null);toolsVisible.set(false);};
            const passage=()=>mediaPassage(det(),idx(),quote());
            const controls=(inline:boolean)=><SelectionBar inline={inline} prefix={"subtitle-"+idx()} passage={passage}
              close={closeSelectionTools} canLookup={/[a-zA-Z]/.test(quote())}/>;
            const source = () => ({
              sentence:seg().text, sentenceZh:zhLine()||undefined,
              episodeId:det().episode.id,episodeTitle:det().episode.title,
              showTitle:det().show?.title||det().episode.showTitle||"",
              start:seg().start,end:seg().end,
            });
            const prevSpeaker = () => {
              const i = idx();
              if (i <= 0) return "";
              return det().transcript?.segments[i - 1]?.speaker ?? "";
            };
            const showSpeaker = () => Boolean(seg().speaker) && seg().speaker !== prevSpeaker();
            const timeStr = () => formatClock(timeAt(seg().start));
            const toggleLineFocus = () => {
              if (alignBarOpen()) {
                void anchorCueHere(seg().start);
                return;
              }
              anchor.set(null);
              excerpt.set(null);
              if (selectedLineIdx() === idx() && !toolsVisible()) {
                toolsVisible.set(true);
                return;
              }
              const next = selectedLineIdx() === idx() ? null : idx();
              selectedLineIdx.set(next);
              toolsVisible.set(next !== null);
            };
            return (
              <View
                class={
                  target()===idx()
                    ? "rounded-xl bg-sip-dot/[0.08] dark:bg-sip-dot/[0.15] px-3 py-2 gap-1.5"
                    : isPlayingLine()
                      ? "rounded-xl bg-sip-dot/[0.045] dark:bg-sip-dot/[0.10] px-3 py-2 gap-1.5"
                      : isFocused()
                        ? "rounded-xl bg-muted/45 dark:bg-muted/55 px-3 py-2 gap-1.5"
                        : "rounded-xl px-3 py-2 hover:bg-accent/45 gap-1.5"
                }
              >
                <View class="flex-row gap-2.5 items-start">
                  <View role="button" testID={`subtitle-line-${idx()}`} accessibilityLabel={alignBarOpen() ? "将这句对齐到当前播放位置" : "从 "+timeStr()+" 播放"}
                    style={{ cursor: "pointer", flexShrink: 0 }}
                    class="py-0.5 px-1 -ml-1 hover:bg-accent rounded active:opacity-70" onPress={()=>{
                      if (alignBarOpen()) {
                        void anchorCueHere(seg().start);
                        return;
                      }
                      anchor.set(null);excerpt.set(null);selectedLineIdx.set(idx());toolsVisible.set(true);
                      lastFollowedKey = det().episode.id + ":" + idx();
                      lastFollowedIdx = idx();
                      follow.set(true);
                      props.onSeek(timeAt(seg().start));
                    }}>
                  <Text
                    class={
                      isPlayingLine()
                        ? "text-[11.5px] font-mono font-semibold text-sip-accent pt-0.5"
                        : "text-[11.5px] font-mono text-muted-foreground pt-0.5"
                    }
                    style={{ width: hasHourTimestamp() ? 54 : 42, fontVariant: ["tabular-nums"] }}
                  >
                    {timeStr()}
                  </Text>
                  <If when={savedColors().get(seg().start)}>{color=>
                    <View class="h-0.5 rounded-full mt-0.5" style={{width:26,backgroundColor:color()}}/>}
                  </If>
                  </View>
                  <View class="flex-1 gap-1">
                    <If when={showSpeaker()}>
                      <Text class="text-[11px] font-medium text-muted-foreground">
                        {seg().speaker}
                      </Text>
                    </If>

                    <If when={zhFirst() && subMode() !== "en" && Boolean(zhLine())}><View selectable style={{ cursor: "pointer" }} onPress={toggleLineFocus} onSelectionChange={e=>{if(e.dragging)follow.set(false);else if(e.text.trim())select(e.text.trim(),e.pageBounds);}}>
                      <Text
                        testID={`subtitle-zh-${idx()}`}
                        class="text-foreground"
                        style={{
                          fontSize: transcriptFontSize(),
                          lineHeight: Math.round(
                            transcriptFontSize() * companionPrefs().subtitleLineHeight
                          ),
                          fontFamily: activeFontFamily(),
                        }}
                      >
                        {zhLine()}
                      </Text>
                    </View></If>

                    <If when={subMode() !== "zh" || !zhLine()}>
                      <If when={!alignBarOpen() && wordCardsEnabled() && /[A-Za-z]/.test(seg().text)}
                        else={<View selectable={!alignBarOpen()} style={{ cursor: "pointer" }} onPress={()=>{
                          if (alignBarOpen()) {
                            void anchorCueHere(seg().start);
                            return;
                          }
                          follow.set(false);selectedLineIdx.set(idx());toolsVisible.set(true);
                        }} onSelectionChange={e=>{
                        if (alignBarOpen()) return;
                        if(e.dragging){follow.set(false);return;}
                        const text=e.text.trim();
                        if(text)select(text,e.pageBounds);
                      }}>
                      <Text
                        testID={`subtitle-orig-${idx()}`}
                        class={
                          zhFirst() && Boolean(zhLine())
                            ? "text-muted-foreground"
                            : "text-foreground"
                        }
                        style={{
                          fontFamily: origFontForLine(seg().text),
                          fontSize: origSizeForLine(seg().text, zhFirst() && Boolean(zhLine())),
                          lineHeight: Math.round(
                            origSizeForLine(seg().text, zhFirst() && Boolean(zhLine())) * 1.55
                          ),
                        }}
                      >
                        {seg().text}
                      </Text>
                      </View>}>
                        <LookupSentence testID={"subtitle-words-"+idx()} text={seg().text} source={source()}
                          wordHighlights={isEnglishOrigTranscript() ? wordHighlightKinds() : undefined}
                          color={zhFirst() && Boolean(zhLine()) ? activeThemePalette(colorScheme()).muted : undefined}
                          family={origFontForLine(seg().text)} fontSize={origSizeForLine(seg().text, zhFirst() && Boolean(zhLine()))}
                          onSelecting={()=>follow.set(false)} onSelected={select}/>
                      </If>
                    </If>

                    <If when={!zhFirst() && subMode() !== "en" && Boolean(zhLine())}><View selectable style={{ cursor: "pointer" }} onPress={toggleLineFocus} onSelectionChange={e=>{if(e.dragging)follow.set(false);else if(e.text.trim())select(e.text.trim(),e.pageBounds);}}>
                      <Text
                        testID={`subtitle-zh-${idx()}`}
                        class="text-muted-foreground"
                        style={{
                          fontSize: transcriptFontSize(),
                          lineHeight: Math.round(
                            transcriptFontSize() * companionPrefs().subtitleLineHeight
                          ),
                          fontFamily: activeFontFamily(),
                        }}
                      >
                        {zhLine()}
                      </Text>
                    </View></If>

                    <If when={(isPlayingLine() || isFocused()) && isEnglishOrigTranscript() && effectiveEnglishLevel() !== "off"}>
                      {(() => {
                        const glosses = () => extractSentenceGlossWords(seg().text, scannedWordLookup(), 4);
                        return (
                          <If when={glosses().length > 0}>
                            <View testID={`subtitle-glosses-${idx()}`} class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                              <Each of={glosses()}>
                                {(item) => (
                                  <View
                                    role="button"
                                    style={{ cursor: "pointer" }}
                                    onPress={() => openWordCard(source(), item().surface)}
                                    class={
                                      item().kind === "vocab"
                                        ? "flex-row items-center gap-1 rounded-md px-1.5 py-0.5 bg-[#FEF3C7] dark:bg-[#433114] hover:opacity-85 active:opacity-75"
                                        : "flex-row items-center gap-1 rounded-md px-1.5 py-0.5 bg-secondary/75 border border-border/60 hover:bg-accent active:opacity-75"
                                    }
                                  >
                                    <Text
                                      class={
                                        item().kind === "vocab"
                                          ? "text-[11px] font-semibold text-[#92400E] dark:text-[#FCD34D]"
                                          : "text-[11px] font-semibold text-[#1E40AF] dark:text-[#93C5FD]"
                                      }
                                    >
                                      {item().surface}
                                    </Text>
                                    <If when={Boolean(item().meaning)}>
                                      <Text
                                        class={
                                          item().kind === "vocab"
                                            ? "text-[10.5px] text-[#78350F] dark:text-[#FDE68A] max-w-[144px] line-clamp-1"
                                            : "text-[10.5px] text-muted-foreground max-w-[144px] line-clamp-1"
                                        }
                                      >
                                        {item().meaning}
                                      </Text>
                                    </If>
                                  </View>
                                )}
                              </Each>
                            </View>
                          </If>
                        );
                      })()}
                    </If>
                  </View>
                </View>

                <If when={isFocused() && !!term() && term()!==seg().text}>
                  <View class="flex-row items-center gap-2">
                    <Text class="flex-1 min-w-0 text-[11px] line-clamp-1 text-muted-foreground">选中「{term()}」</Text>
                    <View role="button" testID={`subtitle-whole-${idx()}`} style={{cursor:"pointer"}}
                      class="px-2 py-0.5 rounded-md hover:bg-accent active:opacity-75" onPress={()=>excerpt.set(null)}>
                      <Text class="text-[11px] text-sip-accent">改用整句</Text>
                    </View>
                  </View>
                </If>
                <If when={isFocused()}>
                  <View class="flex-row flex-wrap items-center gap-1 pt-0.5">
                    <SipButton size="xs" variant="ghost" testID={"loop-"+idx()} label={()=>loopLine()===idx()?"取消循环":"单句循环"}
                      onPress={()=>{if(loopLine()===idx()){loopLine.set(null);return;}shadowMode.set(false);loopLine.set(idx());props.onSeek(timeAt(seg().start));}}/>
                    <If when={isAnalyzableEnglishSentence(seg().text)}>
                      <SipButton
                        size="xs"
                        variant="ghost"
                        icon={GitBranch}
                        testID={"syntax-" + idx()}
                        label="语法拆解"
                        onPress={() => openSentenceAnalysis(mediaPassage(det(), idx(), seg().text))}
                      />
                    </If>
                    <If when={!isLiveTranscript()}>
                      <SipButton size="xs" variant="ghost" label="校订" testID={"edit-"+idx()} onPress={()=>{editLine.set(idx());pane.set("校订");}}/>
                      <SipButton size="xs" variant="ghost" label="校准" onPress={()=>{editLine.set(idx());pane.set("校准");}}/>
                    </If>
                    <If when={translateTool.enabled() && !isChineseOrigTranscript() && !term() && !translateTask() && !transcribeTask()}>
                    <View
                      onPress={async () => {
                        if (retranslatingIdx() !== null) return;
                        retranslatingIdx.set(idx());
                        try {
                          await retranslateEpisodeLine(det().episode.id, idx());
                        } finally {
                          retranslatingIdx.set(null);
                        }
                      }}
                      role="button"
                      style={{ cursor: "pointer" }}
                      class="flex-row items-center gap-1 rounded-md px-2 py-0.5 hover:bg-accent active:opacity-75"
                    >
                      <If
                        when={retranslatingIdx() === idx()}
                        else={<Ico icon={RefreshCw} size={11} class={SIP_ACCENT.icon} />}
                      >
                        <SipSpinner size={11} color={SIP_ACCENT.mark} />
                      </If>
                      <Text class="text-[11px] text-muted-foreground">
                        {retranslatingIdx() === idx() ? "翻译中…" : zhLine()?"重译":"补译"}
                      </Text>
                    </View>
                    </If>
                  </View>
                  <If when={toolsVisible()}>
                    <If when={anchor()} else={controls(true)}>
                      <Overlay anchor={anchor()} placement="top" margin={12} offset={8} onPressOutside={dismissOverlay} onCancel={dismissOverlay}>
                        {controls(false)}
                      </Overlay>
                    </If>
                  </If>
                </If>
              </View>
            );
          }}
      </List>
    );
  }

  return (
    <View class={"flex-1 flex-col overflow-hidden"}>
      <If when={props.enginePickerOpen() && !transcribeTask()}>
        <EngineDialog existing={!!props.detail().transcript} close={()=>props.setEnginePickerOpen(false)}
          start={(engine,language,fastMode,autoProofread)=>void start(true,engine,language,fastMode,autoProofread)}/>
      </If>
      <If
        when={props.detail().transcript && props.detail().transcript!.segments.length > 0}
        else={
          <View class={props.embedded ? "items-center justify-center py-10 px-6 gap-3.5" : "flex-1 items-center justify-center px-6 gap-4"}>
            <If when={!transcribeTask()}>
              <If
                when={episodeLoading()}
                else={
              <If
                when={upcomingLiveMsg()}
                else={
                  <>
                    <SipPixelFriend kind="transcript" compact />
                    <Text class="text-[14px] font-medium text-foreground text-center">
                      {props.autoFetchingSub() ? "正在查找字幕…" : "暂无字幕"}
                    </Text>
                    <If
                      when={Boolean(failedTranscribeError())}
                      else={
                        <Text class="text-[12px] text-muted-foreground text-center max-w-[300px]">
                          {(() => {
                            const cur = current();
                            if (cur.engine === "local" && !cur.installed) return "下载本机模型，或配置云端识别服务";
                            const base = cur.unavailable ? "云端未配置，使用" + cur.label : "优先使用平台已有字幕，找不到时使用" + cur.label;
                            const withAlign = supportsFastAlignToggle(cur.engine, cur.model)
                              ? `${base} · ${cur.fastMode ? "快速模式" : "精准模式"}`
                              : base;
                            return cur.autoProofread
                              ? `${withAlign} + AI 语境精校`
                              : withAlign;
                          })()}
                        </Text>
                      }
                    >
                      <View class="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2 max-w-[340px]">
                        <Text class="text-[11.5px] leading-[17px] text-red-700 dark:text-red-300 text-center">
                          {failedTranscribeError()}
                        </Text>
                      </View>
                    </If>
                    <SipButton
                      testID="start-transcription"
                      label={
                        failedTranscribeError()
                          ? "重试识别字幕"
                          : current().engine==="local"&&!current().installed?"选择识别模型":"开始识别字幕"
                      }
                      loadingLabel="正在识别字幕…"
                      icon={failedTranscribeError() ? RefreshCw : Cpu}
                      size="md"
                      variant="primary"
                      loading={() => startingTranscribe() || Boolean(transcribeTask())}
                      onPress={()=>start(false)}
                    />
                    <View
                      onPress={() => props.setEnginePickerOpen(!props.enginePickerOpen())}
                      role="button"
                      style={{ cursor: "pointer" }}
                      class="rounded-md px-2 py-1 hover:bg-accent active:opacity-75"
                    >
                      <Text class="text-[12px] text-sip-accent">
                        切换识别引擎
                      </Text>
                    </View>
                  </>
                }
              >
                {(msg) => {
                  const notStarted = msg().includes("尚未开始") || /live event will begin|premieres in/i.test(msg());
                  return (
                    <View testID="upcoming-live-card" class="items-center gap-3 max-w-[340px]">
                      <SipPixelFriend kind="transcript" compact />
                      <Text class="text-[14px] font-semibold text-foreground text-center">
                        {notStarted ? "直播或首映尚未开始" : "直播或首映尚未结束"}
                      </Text>
                      <Text class="text-[12px] text-muted-foreground text-center leading-relaxed">
                        播完后点击「重新检查」即可获取字幕
                      </Text>
                      <View class="rounded-lg border border-border bg-muted/60 px-3 py-1.5">
                        <Text class="text-[11px] text-muted-foreground text-center">{msg()}</Text>
                      </View>
                      <SipButton
                        testID="upcoming-recheck-btn"
                        size="md"
                        variant="primary"
                        icon={RefreshCw}
                        label="重新检查"
                        loading={() => recheckingUpcoming()}
                        loadingLabel="检查中…"
                        onPress={async () => {
                          recheckingUpcoming.set(true);
                          try {
                            await fetchOfficialTranscript(props.detail().episode.id);
                          } finally {
                            recheckingUpcoming.set(false);
                          }
                        }}
                      />
                    </View>
                  );
                }}
              </If>
                }
              >
                <View class="py-10 items-center gap-2.5">
                  <SipSpinner size={18} color={SIP_ACCENT.mark} trackColor="rgba(233,111,26,0.2)" />
                  <Text class="text-[12px] text-muted-foreground">正在加载节目字幕…</Text>
                </View>
              </If>
            </If>
            <If when={transcribeTask()}>
              {(task) => (
                <TranscriptionCraftStage
                  task={task}
                  engineLabel={current().label}
                  durationLabel={
                    props.detail().episode.duration
                      ? formatClock(props.detail().episode.duration!)
                      : undefined
                  }
                  episodeNotes={() => props.detail().episode.notes}
                  durationSec={() => props.detail().episode.duration ?? 0}
                  isPlaying={props.isPlaying}
                  onTogglePlay={props.onTogglePlay}
                  onSeek={props.onSeek}
                  compact={props.embedded}
                />
              )}
            </If>
          </View>
        }
      >
        <View class={"flex-1 flex-col overflow-hidden relative"}>
          <If when={transcribeTask()}>{task=><View class="px-2.5 pt-2"><TranscriptionProgress task={task}
            liveCount={() => isLiveTranscript() ? (props.detail().transcript?.segments.length ?? 0) : 0}
            coveredSec={() => {
              const segs = props.detail().transcript?.segments;
              if (!isLiveTranscript() || !segs?.length) return 0;
              return segs.reduce((m, s) => Math.max(m, s.end), 0);
            }}
            durationSec={() => props.detail().episode.duration ?? 0}
          /></View>}</If>
          <If when={!transcribeTask()}>
            <If when={proofreadTask()}>
              {(task) => (
                <View class="px-2.5 pt-2">
                  <View class="px-3 py-2 gap-1.5 rounded-lg bg-secondary border border-border/60">
                    <View class="flex-row items-center gap-1.5">
                      <Text class="flex-1 min-w-0 line-clamp-1 text-[12px] text-muted-foreground">
                        {task().message || "正在进行 AI 语境精校…"}
                      </Text>
                      <Text class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                        {`${Math.max(0, Math.min(100, Math.round(task().progress * 100)))}%`}
                      </Text>
                    </View>
                    <View class="h-1 rounded-full bg-black/[0.07] dark:bg-white/[0.1] overflow-hidden">
                      <View
                        class="h-full rounded-full bg-sip-dot"
                        style={{ width: `${Math.max(0, Math.min(100, Math.round(task().progress * 100)))}%` }}
                      />
                    </View>
                  </View>
                </View>
              )}
            </If>
          </If>

          {/* Compact single-row transcript toolbar (40px) or inline search bar */}
          <If when={finding()} else={
            <View
              class="flex-row items-center justify-between gap-1.5 px-2.5 pt-1.5 pb-1"
              style={{ minHeight: 36, flexShrink: 0 }}
            >
              <View class="flex-row items-center gap-1 min-w-0">
                <SipButton
                  size="xs"
                  label="搜索"
                  icon={Search}
                  variant="ghost"
                  testID="sub-find"
                  tooltip="搜索字幕"
                  tooltipShortcut="⌘F"
                  onPress={() => {
                    moreMenuOpen.set(false);
                    vocabMenuOpen.set(false);
                    finding.set(true);
                  }}
                />
                <If when={!isChineseOrigTranscript() && hasZhTranslation()}>
                  <SipButton
                    size="xs"
                    testID="sub-bilingual-mode"
                    variant={() => (subMode() === "en" ? "accent" : "ghost")}
                    label={() => (subMode() === "en" ? "仅英" : subMode() === "zh" ? "仅中" : "双语")}
                    tooltip="切换双语 / 仅英文 / 仅中文对照"
                    onPress={() => {
                      const next = subMode() === "bilingual" ? "en" : subMode() === "en" ? "zh" : "bilingual";
                      void updateSipTypography({ subtitleMode: next });
                    }}
                  />
                </If>
                <If when={isEnglishOrigTranscript()}>
                  <View ref={vocabMenuAnchor.ref}>
                    <SipButton
                      size="xs"
                      icon={BookOpen}
                      testID="sub-vocab-level"
                      variant={() => (effectiveEnglishLevel() !== "off" ? "secondary" : "ghost")}
                      label={() => {
                        const cur = ENGLISH_LEVEL_OPTIONS.find((o) => o.id === effectiveEnglishLevel());
                        return !cur || cur.id === "off" ? "生词" : cur.id === "vocab_only" ? "生词本" : cur.label;
                      }}
                      tooltip="离线生词提示与生词本回显等级"
                      onPress={() => {
                        moreMenuOpen.set(false);
                        vocabMenuOpen.set(!vocabMenuOpen());
                      }}
                    />
                  </View>
                </If>
              </View>
              <If when={vocabMenuOpen()}>
                <Popup anchor={vocabMenuAnchor} align="start" close={() => vocabMenuOpen.set(false)}>
                  <SipPopoverCard testID="sub-vocab-menu" style={{ width: 232 }} class="p-1.5 gap-0.5">
                    <View class="px-2.5 py-1 border-b border-border/60 mb-0.5">
                      <Text class="text-[11px] font-medium text-muted-foreground">
                        英语精听生词提示（离线毫秒级）
                      </Text>
                    </View>
                    <Each of={ENGLISH_LEVEL_OPTIONS}>
                      {(opt) => {
                        const active = () => effectiveEnglishLevel() === opt().id;
                        return (
                          <View
                            role="button"
                            testID={`sub-vocab-opt-${opt().id}`}
                            style={{ cursor: "pointer" }}
                            class={
                              active()
                                ? "flex-row items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 bg-sip-dot/12"
                                : "flex-row items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                            }
                            onPress={() => {
                              vocabMenuOpen.set(false);
                              void updateSipTypography({ englishLevel: opt().id });
                            }}
                          >
                            <View class="flex-1 min-w-0">
                              <Text class={active() ? "text-[12px] font-semibold text-sip-accent" : "text-[12px] font-medium text-foreground"}>
                                {opt().label}
                              </Text>
                              <Text class="text-[10.5px] text-muted-foreground line-clamp-1">{opt().desc}</Text>
                            </View>
                            <If when={active()}>
                              <Ico icon={Check} size={13} class="text-sip-accent" />
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </SipPopoverCard>
                </Popup>
              </If>
              <View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}>
                <SipButton
                  size="xs"
                  label="章节"
                  variant="ghost"
                  testID="sub-chapters"
                  onPress={() => {
                    moreMenuOpen.set(false);
                    editLine.set(null);
                    pane.set("章节");
                  }}
                />
                <SipButton
                  size="xs"
                  label={() => (shadowMode() ? "结束跟读" : "跟读")}
                  variant={() => (shadowMode() ? "accent" : "ghost")}
                  testID="sub-shadow"
                  onPress={() => {
                    moreMenuOpen.set(false);
                    loopLine.set(null);
                    shadowMode.set(!shadowMode());
                    if (shadowMode()) notify("每句结束后暂停，按空格继续");
                  }}
                />
                <If when={lacks() > 0}>
                  <SipButton
                    size="xs"
                    label={() => `补译 ${lacks()}`}
                    variant="accent"
                    testID="sub-repair-badge"
                    tooltip="补译缺失句子"
                    onPress={() => {
                      moreMenuOpen.set(false);
                      editLine.set(null);
                      pane.set("字幕");
                    }}
                  />
                </If>
                <View ref={moreMenuAnchor.ref}>
                  <SipButton
                    size="xs"
                    icon={Ellipsis}
                    label=""
                    variant={() => (moreMenuOpen() ? "secondary" : "ghost")}
                    testID="sub-more"
                    tooltip="更多字幕操作"
                    onPress={() => moreMenuOpen.set(!moreMenuOpen())}
                  />
                </View>
              </View>
              <If when={moreMenuOpen()}>
                <Popup anchor={moreMenuAnchor} align="end" close={() => moreMenuOpen.set(false)}>
                  <SipPopoverCard testID="sub-more-menu" style={{ width: 216 }} class="p-1.5 gap-0.5">
                    <View class="px-2.5 py-1.5 border-b border-border/60 mb-0.5 flex-row items-center justify-between gap-2">
                      <Text
                        class="text-[11px] font-medium text-muted-foreground"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {`共 ${props.detail().transcript?.segments.length ?? 0} 句`}
                      </Text>
                      <If when={Boolean(props.detail().transcript?.language)}>
                        <Text class="text-[10.5px] text-muted-foreground uppercase">
                          {props.detail().transcript?.language ?? ""}
                        </Text>
                      </If>
                    </View>
                    <View
                      role="button"
                      testID="sub-copy-all"
                      style={{ cursor: "pointer" }}
                      class="flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                      onPress={() => {
                        moreMenuOpen.set(false);
                        void copyAllTranscript();
                      }}
                    >
                      <If
                        when={copiedAll()}
                        else={<Ico icon={Copy} size={13} class="text-muted-foreground" />}
                      >
                        <Ico icon={Check} size={13} class="text-sip-accent" />
                      </If>
                      <Text class="text-[12px] text-foreground flex-1">
                        {copiedAll() ? "已复制全部字幕" : "复制全部字幕"}
                      </Text>
                    </View>
                    <View
                      role="button"
                      testID="sub-export"
                      style={{ cursor: "pointer" }}
                      class="flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                      onPress={() => {
                        moreMenuOpen.set(false);
                        editLine.set(null);
                        pane.set("导出");
                      }}
                    >
                      <Ico icon={Download} size={13} class="text-muted-foreground" />
                      <Text class="text-[12px] text-foreground flex-1">导出字幕</Text>
                    </View>
                    <View class="h-px bg-border/60 my-1" />
                    <View
                      role="button"
                      testID="sub-source"
                      style={{ cursor: "pointer" }}
                      class="flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                      onPress={() => {
                        moreMenuOpen.set(false);
                        editLine.set(null);
                        pane.set("字幕");
                      }}
                    >
                      <Ico icon={Subtitles} size={13} class="text-muted-foreground" />
                      <Text class="text-[12px] text-foreground flex-1">
                        {lacks() > 0 ? `字幕来源与补译 (${lacks()})` : "字幕来源与音轨"}
                      </Text>
                    </View>
                    <View
                      role="button"
                      testID="sub-calibrate"
                      style={{ cursor: "pointer" }}
                      class="flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                      onPress={() => {
                        moreMenuOpen.set(false);
                        alignBarOpen.set(true);
                      }}
                    >
                      <Ico icon={SlidersHorizontal} size={13} class="text-muted-foreground" />
                      <Text class="text-[12px] text-foreground flex-1">校准字幕时间</Text>
                      <If when={Math.abs(effectiveOffset(props.detail().study)) >= 0.05}>
                        <Text class="text-[10.5px] font-mono text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                          {formatOffset(effectiveOffset(props.detail().study))}
                        </Text>
                      </If>
                    </View>
                    <View
                      role="button"
                      testID="sub-polish"
                      style={{ cursor: polishState()?.episodeId === props.detail().episode.id ? "default" : "pointer" }}
                      class={
                        polishState()?.episodeId === props.detail().episode.id
                          ? "flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 opacity-50"
                          : "flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                      }
                      onPress={() => {
                        if (polishState()?.episodeId === props.detail().episode.id) return;
                        moreMenuOpen.set(false);
                        void polishEpisodeTranscript(props.detail());
                      }}
                    >
                      <Ico icon={Feather} size={13} class="text-muted-foreground" />
                      <Text class="text-[12px] text-foreground flex-1">AI 优化标点与断句</Text>
                      <If when={needsSentencing(props.detail().transcript?.segments ?? [])}>
                        <Text class="text-[10.5px] font-medium text-sip-accent">推荐</Text>
                      </If>
                    </View>
                    <If when={!transcribeTask()}>
                      <View class="h-px bg-border/60 my-1" />
                      <View
                        role="button"
                        testID="sub-proofread"
                        style={{ cursor: proofreadTask() ? "default" : "pointer" }}
                        class={
                          proofreadTask()
                            ? "flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 opacity-50"
                            : "flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                        }
                        onPress={() => {
                          if (proofreadTask()) return;
                          moreMenuOpen.set(false);
                          void proofreadActiveEpisode(props.detail().episode.id);
                        }}
                      >
                        <If
                          when={Boolean(proofreadTask())}
                          else={<Ico icon={PenLine} size={13} class="text-muted-foreground" />}
                        >
                          <SipSpinner size={12} color={SIP_ACCENT.mark} />
                        </If>
                        <Text class="text-[12px] text-foreground flex-1">
                          {proofreadTask() ? "正在语境精校…" : "AI 语境精校"}
                        </Text>
                      </View>
                      <View
                        role="button"
                        testID="asr-redo"
                        style={{ cursor: changing() ? "default" : "pointer" }}
                        class={
                          changing()
                            ? "flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 opacity-50"
                            : "flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                        }
                        onPress={() => {
                          if (changing()) return;
                          moreMenuOpen.set(false);
                          props.setEnginePickerOpen(true);
                        }}
                      >
                        <If
                          when={startingTranscribe()}
                          else={<Ico icon={RefreshCw} size={13} class="text-muted-foreground" />}
                        >
                          <SipSpinner size={12} color={SIP_ACCENT.mark} />
                        </If>
                        <Text class="text-[12px] text-foreground flex-1">
                          {startingTranscribe() ? "正在启动识别…" : "重新识别字幕"}
                        </Text>
                      </View>
                    </If>
                    <If when={!transcribeTask() && props.detail().previousTranscript}>
                      <View
                        role="button"
                        testID="asr-restore"
                        style={{ cursor: changing() ? "default" : "pointer" }}
                        class={
                          changing()
                            ? "flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 opacity-50"
                            : "flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                        }
                        onPress={() => {
                          if (changing()) return;
                          moreMenuOpen.set(false);
                          void restore();
                        }}
                      >
                        <Ico icon={RotateCcw} size={13} class="text-muted-foreground" />
                        <Text class="text-[12px] text-foreground flex-1">
                          {restoring() ? "正在恢复…" : "恢复上一版字幕"}
                        </Text>
                      </View>
                    </If>
                  </SipPopoverCard>
                </Popup>
              </If>
            </View>
          }>
            <View
              class="flex-row items-center px-2.5 gap-1 border-b border-border"
              style={{ height: 40, flexShrink: 0 }}
            >
              <Input autoFocus testID="sub-query" value={query()} placeholder="搜索原文和译文" onChange={e=>{hit.set(0);query.set(e.value);}}
                onSubmit={()=>step(1)} class="flex-1 rounded-md px-2 py-1 text-[12px] bg-muted text-foreground"/>
              <Text class="text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                {results().length?hit()+1:0}/{results().length}
              </Text>
              <SipButton size="xs" label="" icon={ChevronUp} variant="ghost" tooltip="上一处匹配" accessibilityLabel="上一处匹配" disabled={() => results().length <= 1} onPress={()=>step(-1)}/>
              <SipButton size="xs" label="" icon={ChevronDown} testID="sub-next" variant="ghost" tooltip="下一处匹配" accessibilityLabel="下一处匹配" disabled={() => results().length <= 1} onPress={()=>step(1)}/>
              <SipButton size="xs" label="" icon={X} testID="sub-close" variant="ghost" tooltip="关闭搜索" accessibilityLabel="关闭搜索" onPress={()=>finding.set(false)}/>
            </View>
          </If>

          {/* Inline zero-jitter alignment bar */}
          <If when={alignBarOpen()}>
            <MediaAlignBar detail={props.detail} />
          </If>

          {/* Inline AI punctuation/sentencing polish strip */}
          <If when={polishState()?.episodeId === props.detail().episode.id}>
            <View class="mx-2.5 mt-1 mb-1 px-3 py-2 rounded-xl border border-border bg-secondary gap-1.5" style={{ flexShrink: 0 }}>
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                  <SipSpinner size={12} color={SIP_ACCENT.mark} />
                  <Text class="text-[11.5px] text-foreground line-clamp-1">
                    {polishState()?.label ?? "正在优化标点与断句…"}
                  </Text>
                </View>
                <SipButton size="xs" variant="ghost" label="取消" onPress={cancelCuePolish} />
              </View>
              <View class="h-1 rounded-full bg-black/[0.07] dark:bg-white/[0.1] overflow-hidden">
                <View
                  class="h-full rounded-full bg-sip-dot"
                  style={{ width: `${Math.max(4, Math.min(100, Math.round((polishState()?.progress ?? 0) * 100)))}%` }}
                />
              </View>
            </View>
          </If>

          {/* Compact status banner: only visible during active streaming translation or when untranslated */}
          <If when={translateTask()}>
            {(task) => (
              <View class="px-3 py-1.5 border-b border-border bg-sip-dot/[0.05] dark:bg-sip-dot/[0.10] gap-1" style={{ flexShrink: 0 }}>
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="flex-1 min-w-0 line-clamp-1 text-[11.5px] font-medium text-sip-accent">
                    {task().stage === "queued"
                      ? task().message
                      : `正在流式翻译：${task().message}`}
                  </Text>
                  <View class="flex-row items-center gap-2" style={{ flexShrink: 0 }}>
                    <Text class="text-[11px] font-mono text-sip-accent" style={{ fontVariant: ["tabular-nums"] }}>
                      {`${Math.round(task().progress * 100)}%`}
                    </Text>
                    <SipButton
                      size="xs"
                      variant="ghost"
                      label="取消"
                      loading={() => cancellingTranslate()}
                      loadingLabel="取消中…"
                      onPress={async () => {
                        cancellingTranslate.set(true);
                        try {
                          await cancelTranslateEpisode(props.detail().episode.id);
                        } finally {
                          cancellingTranslate.set(false);
                        }
                      }}
                    />
                  </View>
                </View>
                <View class="h-1 rounded-full bg-sip-dot/20 overflow-hidden">
                  <View
                    class="h-full rounded-full bg-sip-dot"
                    style={{ width: `${Math.max(6, Math.round(task().progress * 100))}%` }}
                  />
                </View>
              </View>
            )}
          </If>

          <If when={!translateTask() && Boolean(failedTranslateError())}>
            <View class="px-3 py-2 border-b border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 flex-row items-center justify-between gap-2" style={{ flexShrink: 0 }}>
              <Text class="flex-1 min-w-0 line-clamp-2 text-[11.5px] text-red-700 dark:text-red-300">
                {`翻译失败：${failedTranslateError()}`}
              </Text>
              <View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}>
                <SipButton
                  size="xs"
                  variant="secondary"
                  label="重试"
                  loading={() => startingTranslate() === "google"}
                  onPress={async () => {
                    startingTranslate.set("google");
                    try {
                      await translateActiveEpisode(props.detail().episode.id, "google", false);
                    } finally {
                      startingTranslate.set(null);
                    }
                  }}
                />
                <SipButton
                  size="xs"
                  variant="ghost"
                  label="AI 设置"
                  onPress={() => openSettingsPage("ai")}
                />
              </View>
            </View>
          </If>

          <If when={!translateTask() && !transcribeTask() && !hasZhTranslation() && !isChineseOrigTranscript()}>
            <View class="mx-2.5 mb-1.5 px-3 py-1.5 rounded-xl border border-border bg-card flex-row items-center justify-between gap-2" style={{ flexShrink: 0 }}>
              <Text class="text-[11.5px] text-muted-foreground line-clamp-1">
                {zhEngineLabel()}
              </Text>
              <View class="flex-row items-center gap-1.5">
                <SipButton
                  size="xs"
                  variant="secondary"
                  icon={Languages}
                  label="免费极速"
                  loading={() => startingTranslate() === "google"}
                  disabled={() => startingTranslate() !== null}
                  onPress={async () => {
                    startingTranslate.set("google");
                    try {
                      await translateActiveEpisode(props.detail().episode.id, "google", false);
                    } finally {
                      startingTranslate.set(null);
                    }
                  }}
                />
                <SipButton
                  size="xs"
                  variant="primary"
                  icon={Feather}
                  label="AI 语境精翻"
                  loading={() => startingTranslate() === "llm"}
                  disabled={() => startingTranslate() !== null}
                  onPress={async () => {
                    startingTranslate.set("llm");
                    try {
                      await translateActiveEpisode(props.detail().episode.id, "llm", false, "fast");
                    } finally {
                      startingTranslate.set(null);
                    }
                  }}
                />
              </View>
            </View>
          </If>
          <ShadowingBar
            activeIndex={() => Math.max(0, props.activeSegmentIndex())}
            activeText={() => {
              const i = Math.max(0, props.activeSegmentIndex());
              return props.detail().transcript?.segments[i]?.text ?? "";
            }}
            activeDuration={() => {
              const i = Math.max(0, props.activeSegmentIndex());
              const s = props.detail().transcript?.segments[i];
              return s ? Math.max(1, s.end - s.start) : 3;
            }}
            onReplaySentence={() => {
              const i = Math.max(0, props.activeSegmentIndex());
              const s = props.detail().transcript?.segments[i];
              if (s) props.onSeek(timeAt(s.start));
            }}
            onNextSentence={() => {
              const segs = props.detail().transcript?.segments ?? [];
              const next = Math.min(segs.length - 1, Math.max(0, props.activeSegmentIndex()) + 1);
              const s = segs[next];
              if (s) props.onSeek(timeAt(s.start));
            }}
          />
          {renderSegments()}
          {/* Floating single-layer frosted pill for Jump-to-Active / Stop-Loop (zero layout push) */}
          <If when={!follow()&&!finding() || loopLine()!==null}>
            <View
              class="absolute left-0 right-0 flex-row justify-center"
              style={{ bottom: 14, pointerEvents: "box-none" }}
            >
              <View
                macos={SIP_BACKDROP.popover}
                class="flex-row items-center rounded-full border border-border bg-card shadow-md overflow-hidden"
              >
                <If when={!follow()&&!finding()}>
                  <View
                    testID="sub-follow"
                    role="button"
                    accessibilityLabel="回到当前句"
                    style={{ cursor: "pointer" }}
                    class="flex-row items-center gap-1.5 px-3 py-1.5 hover:bg-accent active:opacity-75"
                    onPress={()=>{
                      const targetIdx = resolveTranscriptFollowTarget({
                        segments: timedSegs(),
                        activeIndex: props.activeSegmentIndex(),
                        currentTime: props.currentTime?.() ?? playhead(),
                        isTranscribing: Boolean(transcribeTask()),
                        forceNearest: true,
                      });
                      lastFollowedKey = "";
                      lastFollowedIdx = -1;
                      follow.set(true);
                      if (targetIdx >= 0 && followTargetIndex() < 0) {
                        focusLine(targetIdx, false, true);
                      }
                    }}
                  >
                    <Ico icon={Compass} size={12.5} class="text-muted-foreground" />
                    <Text class="text-[12px] font-medium text-foreground">回到当前句</Text>
                  </View>
                </If>
                <If when={!follow()&&!finding() && loopLine()!==null}>
                  <View class="bg-border" style={{ width: 1, height: 14, flexShrink: 0 }} />
                </If>
                <If when={loopLine()!==null}>
                  <View
                    role="button"
                    accessibilityLabel="结束循环"
                    style={{ cursor: "pointer" }}
                    class="flex-row items-center px-2.5 py-1.5 hover:bg-accent active:opacity-75"
                    onPress={()=>loopLine.set(null)}
                  >
                    <Text class="text-[12px] text-muted-foreground">结束循环</Text>
                  </View>
                </If>
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
