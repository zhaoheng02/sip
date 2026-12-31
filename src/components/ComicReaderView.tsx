/**
 * [INPUT]: comicStore (activeComicSession, spreads, reading mode, fit mode, HUD toggle, chapter nav, CBZ download, AI translate), nsh (Image, Scroll, keymap, windowSize), Icons, SipButton, SipTooltip
 * [OUTPUT]: exports ComicReaderView — immersive dark-canvas comic reader supporting seamless webtoon scroll, RTL Japanese manga double-page spreads, LTR Western double-page spreads, ±3 page preloading, wide-spread auto solo detection, quiet HUD, keyboard navigation, AI page translation card, and CBZ saving
 * [POS]: Dedicated full-window reader rendered inside SipShell when activeChannel().mode === "comic-reader"
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, effect, Image, keymap, Scroll, signal, Text, View, windowSize, type ScrollRef } from "nsh";
import {
  activeComicSession,
  closeComicReader,
  comicAiNote,
  comicChapterKey,
  comicFirstPageSingle,
  comicFitMode,
  comicHudVisible,
  comicPageIndex,
  comicReadingMode,
  comicReaderLoading,
  comicSpreadMode,
  comicSpreads,
  downloadChapterAsCbz,
  downloadedChapterIds,
  downloadingChapterId,
  findSpreadIndexForPage,
  getAdjacentChapter,
  goNextChapter,
  goNextSpread,
  goPrevChapter,
  goPrevSpread,
  jumpToComicPage,
  markWidePage,
  runComicAiPageTranslate,
  type ComicPage,
  type ComicReadingDirection,
} from "../store/comicStore";
import { sipColorTransition, sipIconPressStyle } from "../utils/motion";
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Download,
  Ico,
  Languages,
  Maximize2,
  Minimize2,
  Rows2,
  X,
} from "./Icons";
import { SipButton } from "./SipButton";
import { SipTooltip } from "./SipTooltip";

const READING_MODES: Array<{ id: ComicReadingDirection; label: string }> = [
  { id: "webtoon", label: "条漫" },
  { id: "rtl", label: "日漫 RTL" },
  { id: "ltr", label: "美漫 LTR" },
];

function cycleReadingMode() {
  const cur = comicReadingMode();
  const next: ComicReadingDirection =
    cur === "webtoon" ? "rtl" : cur === "rtl" ? "ltr" : "webtoon";
  comicReadingMode.set(next);
}

function toggleFitMode() {
  comicFitMode.update((prev) => (prev === "width" ? "height" : "width"));
}

function toggleHud() {
  comicHudVisible.update((v) => !v);
}

export function ComicReaderView() {
  const viewportW = signal(windowSize().width || 1100);
  const viewportH = signal(windowSize().height || 760);
  const pageAspects = signal<Record<number, number>>({});
  const scrubberWidth = signal(320);
  let webtoonScrollRef: ScrollRef | null = null;
  let lastSessionKey = "";

  const session = activeComicSession;
  const pages = computed(() => session()?.pages ?? []);
  const totalPages = computed(() => pages().length);
  const spreads = comicSpreads;

  const activeSpreadIdx = computed(() =>
    findSpreadIndexForPage(spreads(), comicPageIndex()),
  );
  const activeSpread = computed<ComicPage[]>(() => spreads()[activeSpreadIdx()] ?? []);

  const preloadUrls = computed<string[]>(() => {
    const list = pages();
    if (list.length === 0) return [];
    const cur = comicPageIndex();
    const out: string[] = [];
    for (let offset = -3; offset <= 3; offset++) {
      if (offset === 0) continue;
      const target = list[cur + offset];
      if (target?.url && !out.includes(target.url)) out.push(target.url);
    }
    return out;
  });

  const progressFraction = computed(() => {
    const total = totalPages();
    if (total <= 1) return total === 1 ? 1 : 0;
    return Math.max(0, Math.min(1, comicPageIndex() / (total - 1)));
  });

  const chapterKey = computed(() => {
    const s = session();
    if (!s || s.source !== "plugin" || !s.pluginId) return "";
    return comicChapterKey(s.pluginId, s.seriesId, s.chapterId);
  });

  const isDownloaded = computed(() => {
    const k = chapterKey();
    return Boolean(k && downloadedChapterIds()[k]);
  });

  const isDownloading = computed(() => {
    const k = chapterKey();
    return Boolean(k && downloadingChapterId() === k);
  });

  const hasPrevChapter = computed(() => Boolean(getAdjacentChapter("prev")));
  const hasNextChapter = computed(() => Boolean(getAdjacentChapter("next")));

  const webtoonColWidth = computed(() => {
    const vw = Math.max(360, viewportW());
    if (comicFitMode() === "height") {
      const vh = Math.max(420, viewportH());
      return Math.min(vw - 24, Math.round(vh * 0.72));
    }
    return Math.min(vw, 860);
  });

  // Reset scroll position when switching chapter in webtoon mode.
  effect(() => {
    const s = session();
    const key = s ? `${s.seriesId}::${s.chapterId}` : "";
    if (key && key !== lastSessionKey) {
      lastSessionKey = key;
      pageAspects.set({});
      if (comicReadingMode() === "webtoon" && webtoonScrollRef) {
        webtoonScrollRef.scrollTo({ y: 0, animated: false });
      }
    }
  });

  // Keyboard shortcuts strictly active while reader is mounted and not editing text.
  effect(() => {
    if (!session()) return;
    return keymap.bind(
      {
        left: () => {
          if (comicReadingMode() === "rtl") goNextSpread();
          else goPrevSpread();
        },
        right: () => {
          if (comicReadingMode() === "rtl") goPrevSpread();
          else goNextSpread();
        },
        space: () => goNextSpread(),
        "shift+space": () => goPrevSpread(),
        escape: () => closeComicReader(),
        m: () => cycleReadingMode(),
        f: () => toggleFitMode(),
        h: () => toggleHud(),
      },
      { when: "notEditing" },
    );
  });

  function recordImageMetrics(page: ComicPage, width: number, height: number) {
    if (width <= 0 || height <= 0) return;
    const ratio = width / height;
    pageAspects.update((prev) => {
      if (prev[page.index] && Math.abs(prev[page.index] - ratio) < 0.01) return prev;
      return { ...prev, [page.index]: ratio };
    });
    if (ratio > 1.15) {
      markWidePage(page.index);
    }
  }

  function handleWebtoonScroll(scrollY: number) {
    const list = pages();
    if (list.length === 0) return;
    const colW = webtoonColWidth();
    const aspects = pageAspects();
    let acc = 0;
    let found = 0;
    const probeY = Math.max(0, scrollY + viewportH() * 0.3);
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const known =
        aspects[p.index] ??
        (p.width && p.height && p.height > 0 ? p.width / p.height : 0.7);
      const h = colW / Math.max(0.2, known);
      if (probeY <= acc + h) {
        found = p.index;
        break;
      }
      acc += h;
      found = p.index;
    }
    jumpToComicPage(found);
  }

  function pagedImageSize(page: ComicPage, isDouble: boolean): { width: number; height: number } {
    const vw = Math.max(360, viewportW() - 24);
    const vh = Math.max(320, viewportH() - 24);
    const known =
      pageAspects()[page.index] ??
      (page.width && page.height && page.height > 0 ? page.width / page.height : 0.7);
    const slotW = isDouble ? Math.floor((vw - 4) / 2) : vw;
    if (comicFitMode() === "width") {
      const w = slotW;
      const h = Math.round(w / Math.max(0.2, known));
      return { width: w, height: h };
    }
    const h = vh;
    const naturalW = Math.round(h * Math.max(0.2, known));
    if (naturalW <= slotW) return { width: naturalW, height: h };
    return { width: slotW, height: Math.round(slotW / Math.max(0.2, known)) };
  }

  function handleCanvasZonePress(zone: "left" | "center" | "right") {
    if (zone === "center") {
      toggleHud();
      return;
    }
    const isRtl = comicReadingMode() === "rtl";
    if (zone === "left") {
      if (isRtl) goNextSpread();
      else goPrevSpread();
    } else {
      if (isRtl) goPrevSpread();
      else goNextSpread();
    }
  }

  function handleScrubPress(offsetX: number) {
    const total = totalPages();
    const w = scrubberWidth();
    if (total <= 1 || w <= 0) return;
    const ratio = Math.max(0, Math.min(1, offsetX / w));
    jumpToComicPage(Math.round(ratio * (total - 1)));
  }

  const hudBg = "rgba(14, 15, 18, 0.88)";
  const hudBorder = "rgba(255, 255, 255, 0.12)";

  return (
    <View
      testID="comic-reader-view"
      class="flex-1 relative"
      style={{ backgroundColor: "#0e0f12" }}
      onLayout={(e) => {
        if (e.bounds.size.width > 0) viewportW.set(Math.floor(e.bounds.size.width));
        if (e.bounds.size.height > 0) viewportH.set(Math.floor(e.bounds.size.height));
      }}
    >
      <If
        when={session() !== null && !comicReaderLoading()}
        else={
          <View class="flex-1 items-center justify-center gap-3">
            <Text class="text-[13.5px]" style={{ color: "rgba(255,255,255,0.72)" }}>
              {comicReaderLoading() ? "正在加载漫画页面…" : "未打开漫画"}
            </Text>
            <If when={!comicReaderLoading()}>
              <SipButton
                variant="secondary"
                size="sm"
                icon={ArrowLeft}
                label="返回"
                onPress={closeComicReader}
              />
            </If>
          </View>
        }
      >
        {(() => {
          const s = session()!;
          return (
            <View class="flex-1 relative">
              {/* ── Webtoon Mode: Seamless Vertical Scroll ── */}
              <If when={comicReadingMode() === "webtoon"}>
                <Scroll
                  ref={(el) => {
                    webtoonScrollRef = el;
                  }}
                  class="flex-1"
                  onScroll={(e) => handleWebtoonScroll(e.offset.y)}
                >
                  <View
                    role="button"
                    onPress={toggleHud}
                    style={{ cursor: "pointer" }}
                    class="w-full items-center py-0"
                  >
                    <View
                      style={{ width: webtoonColWidth(), gap: 0 }}
                      class="items-center"
                    >
                      {pages().map((page) => {
                        const h = () => {
                          const ratio =
                            pageAspects()[page.index] ??
                            (page.width && page.height && page.height > 0
                              ? page.width / page.height
                              : 0.7);
                          return Math.round(webtoonColWidth() / Math.max(0.2, ratio));
                        };
                        return (
                          <Image
                            src={page.url}
                            fadeDuration={80}
                            onLoad={(e) =>
                              recordImageMetrics(page, e.size.width, e.size.height)
                            }
                            style={{ width: webtoonColWidth(), height: h() }}
                            class="object-contain"
                          />
                        );
                      })}
                    </View>
                  </View>
                </Scroll>
              </If>

              {/* ── Paged Mode: RTL / LTR Single or Double Spread ── */}
              <If when={comicReadingMode() !== "webtoon"}>
                <View class="flex-1 items-center justify-center relative overflow-hidden">
                  <View
                    testID="comic-spread-stage"
                    style={{ flexDirection: "row", gap: activeSpread().length > 1 ? 2 : 0 }}
                    class="items-center justify-center"
                  >
                    {activeSpread().map((page) => {
                      const dims = () => pagedImageSize(page, activeSpread().length > 1);
                      return (
                        <Image
                          src={page.url}
                          fadeDuration={90}
                          onLoad={(e) =>
                            recordImageMetrics(page, e.size.width, e.size.height)
                          }
                          style={{ width: dims().width, height: dims().height }}
                          class="object-contain"
                        />
                      );
                    })}
                  </View>

                  {/* Transparent Tap Zones (Left / Center / Right) */}
                  <View class="absolute inset-0 flex-row">
                    <View
                      role="button"
                      testID="comic-zone-left"
                      onPress={() => handleCanvasZonePress("left")}
                      style={{ cursor: "pointer", width: "30%" }}
                      class="h-full"
                    />
                    <View
                      role="button"
                      testID="comic-zone-center"
                      onPress={() => handleCanvasZonePress("center")}
                      style={{ cursor: "pointer", width: "40%" }}
                      class="h-full"
                    />
                    <View
                      role="button"
                      testID="comic-zone-right"
                      onPress={() => handleCanvasZonePress("right")}
                      style={{ cursor: "pointer", width: "30%" }}
                      class="h-full"
                    />
                  </View>

                  {/* Lightweight hidden ±3 page preload strip */}
                  <View
                    style={{
                      position: "absolute",
                      width: 1,
                      height: 1,
                      opacity: 0,
                      overflow: "hidden",
                      pointerEvents: "none",
                    }}
                  >
                    {preloadUrls().map((url) => (
                      <Image src={url} style={{ width: 1, height: 1 }} />
                    ))}
                  </View>
                </View>
              </If>

              {/* ── AI Page Translation / Note Card ── */}
              <If when={comicAiNote() !== null}>
                {(() => {
                  const note = comicAiNote()!;
                  return (
                    <View
                      testID="comic-ai-note-card"
                      class="absolute right-4 rounded-xl px-4 py-3 border shadow-xl"
                      style={{
                        bottom: comicHudVisible() ? 76 : 20,
                        maxWidth: 360,
                        backgroundColor: hudBg,
                        borderColor: hudBorder,
                      }}
                    >
                      <View class="flex-row items-start justify-between gap-3">
                        <View class="flex-1 min-w-0 gap-1">
                          <View class="flex-row items-center gap-1.5">
                            <Ico icon={Languages} size={13} class="text-white" />
                            <Text class="text-[12px] font-medium text-white">AI 译页</Text>
                          </View>
                          <Text
                            class="text-[12px] leading-[18px]"
                            style={{
                              color: note.error
                                ? "#fca5a5"
                                : "rgba(255, 255, 255, 0.85)",
                            }}
                          >
                            {note.error || note.text}
                          </Text>
                        </View>
                        <View
                          role="button"
                          onPress={() => comicAiNote.set(null)}
                          style={{ cursor: "pointer" }}
                          class="p-0.5 rounded hover:opacity-80 active:opacity-60"
                        >
                          <Ico icon={X} size={13} class="text-white" />
                        </View>
                      </View>
                    </View>
                  );
                })()}
              </If>

              {/* ── Top Translucent HUD Bar ── */}
              <If when={comicHudVisible()}>
                <View
                  testID="comic-reader-top-hud"
                  class="absolute top-0 left-0 right-0 px-4 py-2.5 flex-row items-center justify-between gap-3 border-b"
                  style={{ backgroundColor: hudBg, borderColor: hudBorder }}
                >
                  {/* Left: Back + Title */}
                  <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                    <View
                      role="button"
                      testID="comic-reader-back-btn"
                      onPress={closeComicReader}
                      activeStyle={sipIconPressStyle(false)}
                      tooltip={<SipTooltip label="返回" shortcut="Esc" />}
                      style={{ cursor: "pointer" }}
                      class="flex-row items-center gap-1 px-2 py-1 rounded-lg hover:bg-white/10"
                    >
                      <Ico icon={ArrowLeft} size={15} class="text-white" />
                      <Text class="text-[12.5px] font-medium text-white">返回</Text>
                    </View>
                    <View class="flex-1 min-w-0">
                      <Text class="text-[13px] font-semibold text-white line-clamp-1">
                        {s.seriesTitle}
                      </Text>
                      <Text
                        class="text-[11px] line-clamp-1"
                        style={{ color: "rgba(255,255,255,0.68)" }}
                      >
                        {s.chapterTitle}
                      </Text>
                    </View>
                  </View>

                  {/* Center: Mode, Spread, Cover Offset, Fit */}
                  <View class="flex-row items-center gap-1.5">
                    <View
                      class="flex-row items-center rounded-lg p-0.5 border"
                      style={{ borderColor: hudBorder, backgroundColor: "rgba(255,255,255,0.06)" }}
                    >
                      {READING_MODES.map((m) => {
                        const active = () => comicReadingMode() === m.id;
                        return (
                          <View
                            role="button"
                            testID={`comic-mode-${m.id}`}
                            onPress={() => comicReadingMode.set(m.id)}
                            style={[{ cursor: "pointer" }, sipColorTransition(110)]}
                            class={`px-2 py-1 rounded-md ${active() ? "bg-white/20" : "hover:bg-white/10"}`}
                          >
                            <Text
                              class={`text-[11.5px] ${active() ? "text-white font-medium" : "text-white/70"}`}
                            >
                              {m.label}
                            </Text>
                          </View>
                        );
                      })}
                    </View>

                    <If when={comicReadingMode() !== "webtoon"}>
                      <View
                        role="button"
                        testID="comic-spread-toggle"
                        onPress={() =>
                          comicSpreadMode.update((v) => (v === "single" ? "double" : "single"))
                        }
                        tooltip={<SipTooltip label="切换单双页" />}
                        style={{ cursor: "pointer", borderColor: hudBorder }}
                        class="flex-row items-center gap-1 px-2 py-1 rounded-lg border hover:bg-white/10 active:opacity-75"
                      >
                        <Ico
                          icon={comicSpreadMode() === "double" ? Columns2 : Rows2}
                          size={13}
                          class="text-white"
                        />
                        <Text class="text-[11.5px] text-white">
                          {comicSpreadMode() === "double" ? "双页" : "单页"}
                        </Text>
                      </View>

                      <If when={comicSpreadMode() === "double"}>
                        <View
                          role="button"
                          testID="comic-cover-offset-toggle"
                          onPress={() => comicFirstPageSingle.update((v) => !v)}
                          style={{
                            cursor: "pointer",
                            borderColor: hudBorder,
                            backgroundColor: comicFirstPageSingle()
                              ? "rgba(255,255,255,0.18)"
                              : "transparent",
                          }}
                          class="px-2 py-1 rounded-lg border hover:bg-white/10 active:opacity-75"
                        >
                          <Text class="text-[11.5px] text-white">首页单页</Text>
                        </View>
                      </If>
                    </If>

                    <View
                      role="button"
                      testID="comic-fit-toggle"
                      onPress={toggleFitMode}
                      tooltip={<SipTooltip label="切换适宽/适高" shortcut="F" />}
                      style={{ cursor: "pointer", borderColor: hudBorder }}
                      class="flex-row items-center gap-1 px-2 py-1 rounded-lg border hover:bg-white/10 active:opacity-75"
                    >
                      <Ico
                        icon={comicFitMode() === "width" ? Maximize2 : Minimize2}
                        size={13}
                        class="text-white"
                      />
                      <Text class="text-[11.5px] text-white">
                        {comicFitMode() === "width" ? "适宽" : "适高"}
                      </Text>
                    </View>
                  </View>

                  {/* Right: Chapter Nav, AI Translate, Save CBZ */}
                  <View class="flex-row items-center gap-1.5">
                    <If when={s.source === "plugin" && s.chapters.length > 1}>
                      <View
                        role="button"
                        testID="comic-prev-chapter-btn"
                        onPress={() => {
                          if (hasPrevChapter()) void goPrevChapter();
                        }}
                        style={{
                          cursor: hasPrevChapter() ? "pointer" : "default",
                          opacity: hasPrevChapter() ? 1 : 0.4,
                          borderColor: hudBorder,
                        }}
                        class="px-2 py-1 rounded-lg border hover:bg-white/10 active:opacity-75"
                      >
                        <Text class="text-[11.5px] text-white">上一话</Text>
                      </View>
                      <View
                        role="button"
                        testID="comic-next-chapter-btn"
                        onPress={() => {
                          if (hasNextChapter()) void goNextChapter();
                        }}
                        style={{
                          cursor: hasNextChapter() ? "pointer" : "default",
                          opacity: hasNextChapter() ? 1 : 0.4,
                          borderColor: hudBorder,
                        }}
                        class="px-2 py-1 rounded-lg border hover:bg-white/10 active:opacity-75"
                      >
                        <Text class="text-[11.5px] text-white">下一话</Text>
                      </View>
                    </If>

                    <View
                      role="button"
                      testID="comic-ai-translate-btn"
                      onPress={() => {
                        if (!comicAiNote()?.loading) void runComicAiPageTranslate();
                      }}
                      style={{
                        cursor: comicAiNote()?.loading ? "default" : "pointer",
                        opacity: comicAiNote()?.loading ? 0.65 : 1,
                        borderColor: hudBorder,
                      }}
                      class="flex-row items-center gap-1 px-2 py-1 rounded-lg border hover:bg-white/10 active:opacity-75"
                    >
                      <Ico icon={Languages} size={13} class="text-white" />
                      <Text class="text-[11.5px] text-white">
                        {comicAiNote()?.loading ? "翻译中…" : "AI 译页"}
                      </Text>
                    </View>

                    <If when={s.source === "plugin" && Boolean(s.pluginId)}>
                      <View
                        role="button"
                        testID="comic-reader-cbz-btn"
                        onPress={() => {
                          if (isDownloading() || isDownloaded()) return;
                          void downloadChapterAsCbz({
                            pluginId: s.pluginId!,
                            seriesId: s.seriesId,
                            seriesTitle: s.seriesTitle,
                            chapterId: s.chapterId,
                            chapterTitle: s.chapterTitle,
                            authors: s.authors,
                            readingDirection: comicReadingMode(),
                          });
                        }}
                        style={{
                          cursor: isDownloading() || isDownloaded() ? "default" : "pointer",
                          borderColor: hudBorder,
                        }}
                        class="flex-row items-center gap-1 px-2 py-1 rounded-lg border hover:bg-white/10 active:opacity-75"
                      >
                        <Ico
                          icon={isDownloaded() ? Check : Download}
                          size={13}
                          class="text-white"
                        />
                        <Text class="text-[11.5px] text-white">
                          {isDownloaded() ? "已入书架" : isDownloading() ? "保存中…" : "存为 CBZ"}
                        </Text>
                      </View>
                    </If>
                  </View>
                </View>
              </If>

              {/* ── Bottom Translucent HUD Bar ── */}
              <If when={comicHudVisible()}>
                <View
                  testID="comic-reader-bottom-hud"
                  class="absolute bottom-0 left-0 right-0 px-4 py-2.5 flex-row items-center gap-3 border-t"
                  style={{ backgroundColor: hudBg, borderColor: hudBorder }}
                >
                  <View
                    role="button"
                    testID="comic-prev-page-btn"
                    onPress={goPrevSpread}
                    style={{ cursor: "pointer", borderColor: hudBorder }}
                    class="flex-row items-center gap-0.5 px-2 py-1 rounded-lg border hover:bg-white/10 active:opacity-75"
                  >
                    <Ico icon={ChevronLeft} size={14} class="text-white" />
                    <Text class="text-[11.5px] text-white">上一页</Text>
                  </View>

                  <Text
                    testID="comic-page-counter"
                    class="text-[12px] font-medium text-white tabular-nums"
                    style={{ minWidth: 56 }}
                  >
                    {totalPages() > 0 ? `${comicPageIndex() + 1} / ${totalPages()}` : "0 / 0"}
                  </Text>

                  {/* Clickable Progress Scrubber */}
                  <View
                    testID="comic-scrubber-track"
                    role="button"
                    onLayout={(e) => {
                      if (e.bounds.size.width > 0) {
                        scrubberWidth.set(Math.floor(e.bounds.size.width));
                      }
                    }}
                    onPress={(e) => {
                      if (typeof e?.position?.x === "number") {
                        handleScrubPress(e.position.x);
                      } else {
                        goNextSpread();
                      }
                    }}
                    style={{ cursor: "pointer", height: 22 }}
                    class="flex-1 justify-center"
                  >
                    <View
                      class="w-full rounded-full overflow-hidden"
                      style={{ height: 5, backgroundColor: "rgba(255,255,255,0.18)" }}
                    >
                      <View
                        class="h-full rounded-full"
                        style={{
                          width: `${Math.round(progressFraction() * 100)}%`,
                          backgroundColor: "#f59e56",
                        }}
                      />
                    </View>
                  </View>

                  <Text
                    class="text-[11.5px] tabular-nums"
                    style={{ color: "rgba(255,255,255,0.72)", minWidth: 36, textAlign: "right" }}
                  >
                    {`${Math.round(progressFraction() * 100)}%`}
                  </Text>

                  <View
                    role="button"
                    testID="comic-next-page-btn"
                    onPress={goNextSpread}
                    style={{ cursor: "pointer", borderColor: hudBorder }}
                    class="flex-row items-center gap-0.5 px-2 py-1 rounded-lg border hover:bg-white/10 active:opacity-75"
                  >
                    <Text class="text-[11.5px] text-white">下一页</Text>
                    <Ico icon={ChevronRight} size={14} class="text-white" />
                  </View>

                  <Text
                    class="text-[11px]"
                    style={{ color: "rgba(255,255,255,0.48)" }}
                  >
                    {comicReadingMode() === "rtl"
                      ? "← 下一页 · → 上一页 · M 切换模式"
                      : "← 上一页 · → 下一页 · M 切换模式"}
                  </Text>
                </View>
              </If>
            </View>
          );
        })()}
      </If>
    </View>
  );
}
