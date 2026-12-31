/**
 * [INPUT]: comicStore (sources, browse/search/detail/progress/download), appStore (sidebarVisible, selectChannel), Icons, SipButton, SipTooltip, tokens
 * [OUTPUT]: exports ComicBrowserView — full-width adaptive comic source browser, responsive 2:3 cover grid with progress badges, and rich Series Detail view with chapter list & CBZ offline download
 * [POS]: Dedicated Studio View rendered inside SipShell when activeChannel().mode === "comics"
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, effect, Image, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { selectChannel, sidebarVisible } from "../store/appStore";
import {
  activeComicPluginId,
  chapterSortOrder,
  closeComicDetail,
  comicBrowseHasMore,
  comicBrowseItems,
  comicChapterKey,
  comicDetailError,
  comicDetailLoading,
  comicError,
  comicLoading,
  comicProgressKey,
  comicProgressMap,
  comicSearchQuery,
  comicSourcePlugins,
  downloadChapterAsCbz,
  downloadedChapterIds,
  downloadingChapterId,
  loadComicBrowse,
  loadComicProgressList,
  openComicDetail,
  openPluginComicChapter,
  searchComics,
  selectedComicDetail,
  sortComicChapters,
  type ComicReadingDirection,
  type ComicSeries,
} from "../store/comicStore";
import { t } from "../utils/i18n";
import { sipColorTransition, sipIconPressStyle } from "../utils/motion";
import { SIP_ACCENT } from "../utils/tokens";
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpDown,
  Blocks,
  BookOpen,
  Check,
  Download,
  Ico,
  ImageIcon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  X,
} from "./Icons";
import { SipButton } from "./SipButton";
import { SipTooltip } from "./SipTooltip";

function directionLabel(dir?: ComicReadingDirection): string {
  if (dir === "rtl") return "日漫 RTL";
  if (dir === "ltr") return "美漫 LTR";
  if (dir === "webtoon") return "条漫";
  return "";
}

function ComicCover(props: {
  url?: string;
  title: string;
  width: number;
  height: number;
  rounded?: string;
}) {
  const failed = signal("");
  const canShow = () => Boolean(props.url) && failed() !== props.url;
  return (
    <View
      class={`items-center justify-center overflow-hidden bg-muted ${props.rounded ?? "rounded-lg"}`}
      style={{ width: props.width, height: props.height, flexShrink: 0 }}
    >
      <If
        when={canShow()}
        else={
          <View class="w-full h-full items-center justify-center gap-1.5 px-2 bg-card">
            <Ico icon={ImageIcon} size={22} class="text-muted-foreground" />
            <Text
              class="text-[11px] text-muted-foreground text-center leading-[15px] line-clamp-2"
            >
              {props.title}
            </Text>
          </View>
        }
      >
        <Image
          src={props.url!}
          fadeDuration={120}
          onError={() => failed.set(props.url || "")}
          style={{ width: props.width, height: props.height }}
          class="object-cover"
        />
      </If>
    </View>
  );
}

function openComicMarketplace() {
  void selectChannel({
    mode: "plugins",
    tab: "browse",
    category: "comic",
    label: t("plugins.title"),
  });
}

function SeriesDetailPane() {
  const detail = computed(() => selectedComicDetail());
  const pluginId = computed(() => activeComicPluginId() ?? comicSourcePlugins()[0]?.manifest.id ?? "");
  const orderedChapters = computed(() => {
    const d = detail();
    if (!d) return [];
    return sortComicChapters(d.chapters ?? [], chapterSortOrder());
  });
  const ascChapters = computed(() => {
    const d = detail();
    if (!d) return [];
    return sortComicChapters(d.chapters ?? [], "asc");
  });
  const progress = computed(() => {
    const d = detail();
    const pid = pluginId();
    if (!d || !pid) return null;
    return comicProgressMap()[comicProgressKey(pid, d.id)] ?? null;
  });

  function startOrResume() {
    const d = detail();
    const pid = pluginId();
    if (!d || !pid) return;
    const prog = progress();
    if (prog) {
      const target = d.chapters.find((c) => c.id === prog.chapterId);
      if (target) {
        void openPluginComicChapter(pid, d, target, prog.pageIndex);
        return;
      }
    }
    const first = ascChapters()[0];
    if (first) {
      void openPluginComicChapter(pid, d, first, 0);
    }
  }

  return (
    <If when={detail()}>
      {(d) => (
        <View testID="comic-detail-view" class="gap-5">
          <View class="flex-row items-center justify-between gap-3">
            <SipButton
              testID="comic-detail-back-btn"
              variant="ghost"
              size="sm"
              icon={ArrowLeft}
              label="返回列表"
              onPress={closeComicDetail}
            />
            <If when={Boolean(directionLabel(d().readingDirection))}>
              <View class="px-2.5 py-1 rounded-full bg-card border border-border">
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {directionLabel(d().readingDirection)}
                </Text>
              </View>
            </If>
          </View>

          <View class="flex-row flex-wrap gap-6 rounded-2xl border border-border bg-card p-5">
            <ComicCover
              url={d().coverUrl}
              title={d().title}
              width={168}
              height={240}
              rounded="rounded-xl"
            />
            <View class="flex-1 min-w-[260px] gap-3 justify-between">
              <View class="gap-2.5">
                <View class="gap-1">
                  <Text class="text-[20px] font-semibold text-foreground leading-[28px]">
                    {d().title}
                  </Text>
                  <If when={Boolean(d().altTitles?.length)}>
                    <Text class="text-[12px] text-muted-foreground line-clamp-1">
                      {d().altTitles!.join(" / ")}
                    </Text>
                  </If>
                </View>

                <View class="flex-row flex-wrap items-center gap-2">
                  <If when={Boolean(d().authors?.length)}>
                    <Text class="text-[12.5px] text-foreground">
                      {d().authors!.join("、")}
                    </Text>
                  </If>
                  <If when={Boolean(d().status)}>
                    <View class="px-2 py-0.5 rounded-md bg-background border border-border">
                      <Text class="text-[11px] text-muted-foreground">{d().status}</Text>
                    </View>
                  </If>
                  <If when={Boolean(directionLabel(d().readingDirection))}>
                    <View class="px-2 py-0.5 rounded-md bg-background border border-border">
                      <Text class="text-[11px] text-muted-foreground">
                        {directionLabel(d().readingDirection)}
                      </Text>
                    </View>
                  </If>
                </View>

                <If when={Boolean(d().tags?.length)}>
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    {d().tags!.slice(0, 10).map((tag) => (
                      <View class="px-2 py-0.5 rounded-full bg-muted">
                        <Text class="text-[11px] text-muted-foreground">{tag}</Text>
                      </View>
                    ))}
                  </View>
                </If>

                <If when={Boolean(d().description)}>
                  <Text
                    class="text-[13px] text-muted-foreground leading-[20px] line-clamp-6"
                  >
                    {d().description}
                  </Text>
                </If>
              </View>

              <View class="flex-row flex-wrap items-center gap-3 pt-1">
                <SipButton
                  testID="comic-primary-read-btn"
                  variant="primary"
                  size="md"
                  icon={BookOpen}
                  disabled={() => (d().chapters?.length ?? 0) === 0}
                  label={() => (progress() ? "继续阅读" : "开始阅读")}
                  onPress={startOrResume}
                />
                <If when={progress() !== null}>
                  <Text class="text-[12px] text-muted-foreground">
                    上次读至：{progress()!.chapterTitle || progress()!.chapterId} · 第 {progress()!.pageIndex + 1} 页
                  </Text>
                </If>
              </View>
            </View>
          </View>

          <View class="gap-2.5">
            <View class="flex-row items-center justify-between gap-2 px-0.5">
              <Text class="text-[14px] font-semibold text-foreground">
                章节列表（{d().chapters?.length ?? 0}）
              </Text>
              <SipButton
                testID="comic-chapter-sort-btn"
                variant="ghost"
                size="xs"
                icon={ArrowUpDown}
                label={() => (chapterSortOrder() === "desc" ? "当前倒序" : "当前正序")}
                onPress={() =>
                  chapterSortOrder.update((prev) => (prev === "desc" ? "asc" : "desc"))
                }
              />
            </View>

            <If
              when={orderedChapters().length > 0}
              else={
                <View class="rounded-xl border border-border bg-card px-4 py-8 items-center">
                  <Text class="text-[13px] text-muted-foreground">暂无可读章节</Text>
                </View>
              }
            >
              <View class="rounded-xl border border-border bg-card overflow-hidden">
                {orderedChapters().map((ch, idx) => {
                  const key = () => comicChapterKey(pluginId(), d().id, ch.id);
                  const isCurrent = () => progress()?.chapterId === ch.id;
                  const isDownloading = () => downloadingChapterId() === key();
                  const isDownloaded = () => Boolean(downloadedChapterIds()[key()]);
                  return (
                    <View
                      class={`flex-row items-center justify-between gap-3 px-4 py-2.5 ${idx > 0 ? "border-t border-border" : ""} ${isCurrent() ? "bg-accent/70" : "hover:bg-accent/60"}`}
                      style={sipColorTransition(120)}
                    >
                      <View
                        role="button"
                        testID={`comic-chapter-row-${ch.id}`}
                        onPress={() => {
                          const start = isCurrent() ? progress()!.pageIndex : 0;
                          void openPluginComicChapter(pluginId(), d(), ch, start);
                        }}
                        style={{ cursor: "pointer" }}
                        class="flex-1 min-w-0 flex-row items-center gap-2.5 py-0.5 active:opacity-75"
                      >
                        <Text
                          class={`text-[13px] shrink line-clamp-1 ${isCurrent() ? `${SIP_ACCENT.text} font-medium` : "text-foreground"}`}
                        >
                          {ch.title}
                        </Text>
                        <If when={Boolean(ch.language)}>
                          <Text class="text-[11px] text-muted-foreground">{ch.language}</Text>
                        </If>
                        <If when={isCurrent()}>
                          <Text class={`text-[11px] ${SIP_ACCENT.text}`}>
                            第 {progress()!.pageIndex + 1} 页
                          </Text>
                        </If>
                        <If when={Boolean(ch.publishedAt)}>
                          <Text class="text-[11px] text-muted-foreground">{ch.publishedAt}</Text>
                        </If>
                      </View>

                      <SipButton
                        testID={`comic-download-cbz-${ch.id}`}
                        variant={isDownloaded() ? "success" : "secondary"}
                        size="xs"
                        icon={isDownloaded() ? Check : Download}
                        loading={isDownloading}
                        loadingLabel="保存中…"
                        done={isDownloaded}
                        doneLabel="已入书架"
                        label="存为 CBZ"
                        onPress={() =>
                          void downloadChapterAsCbz({
                            pluginId: pluginId(),
                            seriesId: d().id,
                            seriesTitle: d().title,
                            chapterId: ch.id,
                            chapterTitle: ch.title,
                            authors: d().authors,
                            readingDirection: d().readingDirection,
                          })
                        }
                      />
                    </View>
                  );
                })}
              </View>
            </If>
          </View>
        </View>
      )}
    </If>
  );
}

export function ComicBrowserView() {
  const searchDraft = signal(comicSearchQuery());
  const containerWidth = signal(0);
  const lastDetailTarget = signal<{ pluginId: string; seriesId: string } | null>(null);

  const sources = comicSourcePlugins;
  const currentPluginId = computed(
    () => activeComicPluginId() ?? sources()[0]?.manifest.id ?? null,
  );

  // Sync local search draft when store query changes externally.
  effect(() => {
    const q = comicSearchQuery();
    if (q === "" && searchDraft() !== "") {
      searchDraft.set("");
    }
  });

  // Load initial browse items if a comic plugin becomes available and list is empty.
  effect(() => {
    const pid = currentPluginId();
    if (!pid) return;
    if (comicBrowseItems().length === 0 && !comicLoading() && !comicError()) {
      void loadComicProgressList(pid);
      void loadComicBrowse({ reset: true, page: 1, pluginId: pid });
    }
  });

  const gridMetrics = computed(() => {
    const usable = Math.max(320, containerWidth() > 0 ? containerWidth() : 960);
    const gap = 14;
    const minCard = 158;
    const cols = Math.max(2, Math.min(7, Math.floor((usable + gap) / (minCard + gap))));
    const cardW = Math.floor((usable - gap * (cols - 1)) / cols);
    const coverH = Math.round(cardW * 1.45);
    return { cols, gap, cardW, coverH };
  });

  function submitSearch() {
    void searchComics(searchDraft());
  }

  function clearSearch() {
    searchDraft.set("");
    void searchComics("");
  }

  function progressBadge(series: ComicSeries): string | null {
    const pid = currentPluginId();
    if (!pid) return null;
    const prog = comicProgressMap()[comicProgressKey(pid, series.id)];
    if (!prog) return null;
    const chLabel = prog.chapterTitle?.trim();
    if (chLabel) return `读至 ${chLabel}`;
    return `读至第 ${prog.pageIndex + 1} 页`;
  }

  return (
    <View testID="comic-browser-view" class="flex-1 bg-background">
      {/* Header Bar */}
      <View class="h-[46px] px-4 border-b border-border flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2.5 min-w-0">
          <View
            role="button"
            onPress={() => sidebarVisible.update((v) => !v)}
            activeStyle={sipIconPressStyle(false)}
            tooltip={
              <SipTooltip
                label={() =>
                  sidebarVisible() ? t("common.collapseSidebar") : t("common.expandSidebar")
                }
              />
            }
            style={{ cursor: "pointer" }}
            class="p-1.5 rounded-md hover:bg-accent"
          >
            <Ico
              icon={sidebarVisible() ? PanelLeftClose : PanelLeftOpen}
              size={15}
              class="text-muted-foreground"
            />
          </View>

          <View class="flex-row items-center gap-1.5">
            <Ico icon={ImageIcon} size={15} class={SIP_ACCENT.icon} />
            <Text class="text-[14.5px] font-semibold text-foreground">漫画</Text>
          </View>

          <If when={sources().length > 0}>
            <View class="flex-row items-center gap-1">
              {sources().map((plugin) => {
                const active = () => currentPluginId() === plugin.manifest.id;
                return (
                  <View
                    testID={`comic-source-pill-${plugin.manifest.id}`}
                    role="button"
                    onPress={() => {
                      if (active()) return;
                      closeComicDetail();
                      searchDraft.set("");
                      comicSearchQuery.set("");
                      void loadComicProgressList(plugin.manifest.id);
                      void loadComicBrowse({ reset: true, page: 1, pluginId: plugin.manifest.id });
                    }}
                    style={[{ cursor: "pointer" }, sipColorTransition(120)]}
                    class={`px-2.5 py-1 rounded-lg active:opacity-75 ${active() ? "bg-accent" : "hover:bg-accent/60"}`}
                  >
                    <Text
                      class={`text-[12px] ${active() ? `${SIP_ACCENT.text} font-medium` : "text-muted-foreground"}`}
                    >
                      {plugin.manifest.name}
                    </Text>
                  </View>
                );
              })}
            </View>
          </If>
        </View>

        <View class="flex-row items-center gap-1.5">
          <If when={sources().length > 0}>
            <View class="flex-row items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 h-[30px] w-[220px]">
              <Ico icon={Search} size={13} class="text-muted-foreground" />
              <Input
                testID="comic-search-input"
                value={searchDraft()}
                onChange={(e) => searchDraft.set(e.value)}
                onSubmit={submitSearch}
                placeholder="搜索漫画…"
                class="flex-1 text-[12.5px] text-foreground bg-transparent"
              />
              <If when={searchDraft().length > 0}>
                <View
                  role="button"
                  testID="comic-search-clear-btn"
                  onPress={clearSearch}
                  style={{ cursor: "pointer" }}
                  class="p-0.5 rounded hover:bg-accent active:opacity-70"
                >
                  <Ico icon={X} size={12} class="text-muted-foreground" />
                </View>
              </If>
            </View>
            <SipButton
              testID="comic-refresh-btn"
              variant="ghost"
              size="sm"
              icon={RefreshCw}
              loading={comicLoading}
              label="刷新"
              onPress={() => void loadComicBrowse({ reset: true, page: 1 })}
            />
          </If>

          <SipButton
            testID="comic-install-source-btn"
            variant="secondary"
            size="sm"
            icon={Blocks}
            label="安装漫画源"
            onPress={openComicMarketplace}
          />
        </View>
      </View>

      {/* Main Content */}
      <Scroll class="flex-1">
        <View
          class="w-full max-w-[1160px] self-center px-6 py-6 gap-5"
          onLayout={(e) => {
            if (e.bounds.size.width > 0) {
              containerWidth.set(Math.max(320, Math.floor(e.bounds.size.width - 48)));
            }
          }}
        >
          {/* Empty state when no comic plugin installed */}
          <If when={sources().length === 0}>
            <View
              testID="comics-empty-no-plugins"
              class="w-full max-w-[560px] self-center rounded-2xl border border-border bg-card p-8 mt-8 items-center gap-4"
            >
              <View class="w-12 h-12 rounded-2xl bg-muted items-center justify-center">
                <Ico icon={ImageIcon} size={22} class={SIP_ACCENT.icon} />
              </View>
              <View class="items-center gap-1.5">
                <Text class="text-[16px] font-semibold text-foreground text-center">
                  尚未安装漫画源插件
                </Text>
                <Text class="text-[13px] text-muted-foreground text-center leading-[20px]">
                  支持接入 Komga、Kavita 自建书库与 MangaDex 开放 API 等合规漫画源，阅读进度保存在本机。
                </Text>
              </View>
              <View class="flex-row items-center gap-2 pt-1">
                <SipButton
                  testID="comics-go-marketplace-btn"
                  variant="primary"
                  size="md"
                  icon={Blocks}
                  label="去插件市场安装"
                  onPress={openComicMarketplace}
                />
              </View>
              <Text class="text-[12px] text-muted-foreground text-center">
                本地 CBZ 漫画也可在电子书架直接打开
              </Text>
            </View>
          </If>

          {/* Error Banner */}
          <If when={Boolean(comicError() || comicDetailError())}>
            <View
              testID="comics-error-banner"
              class="rounded-xl border border-red-200/70 dark:border-red-900/45 bg-red-50/70 dark:bg-red-950/35 px-4 py-3 flex-row items-center justify-between gap-3"
            >
              <View class="flex-row items-center gap-2 flex-1 min-w-0">
                <Ico icon={AlertCircle} size={15} class="text-red-600 dark:text-red-400" />
                <Text class="text-[12.5px] text-red-700 dark:text-red-300 shrink">
                  {comicDetailError() || comicError()}
                </Text>
              </View>
              <SipButton
                testID="comics-retry-btn"
                variant="secondary"
                size="xs"
                icon={RefreshCw}
                label="重试"
                onPress={() => {
                  const target = lastDetailTarget();
                  if (comicDetailError() && target) {
                    void openComicDetail(target.pluginId, target.seriesId);
                  } else if (comicDetailError()) {
                    comicDetailError.set(null);
                  } else {
                    void loadComicBrowse({ reset: true, page: 1 });
                  }
                }}
              />
            </View>
          </If>

          {/* Detail loading */}
          <If when={comicDetailLoading()}>
            <View class="py-12 items-center justify-center">
              <Text class="text-[13px] text-muted-foreground">正在加载漫画详情…</Text>
            </View>
          </If>

          {/* Series Detail Pane */}
          <If when={sources().length > 0 && !comicDetailLoading() && selectedComicDetail() !== null}>
            <SeriesDetailPane />
          </If>

          {/* Browse / Search Grid */}
          <If when={sources().length > 0 && !comicDetailLoading() && selectedComicDetail() === null}>
            <If when={comicSearchQuery().trim().length > 0}>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[13px] text-muted-foreground">
                  搜索：{comicSearchQuery().trim()}（{comicBrowseItems().length}）
                </Text>
                <SipButton
                  variant="ghost"
                  size="xs"
                  icon={X}
                  label="清除搜索"
                  onPress={clearSearch}
                />
              </View>
            </If>

            <If when={comicLoading() && comicBrowseItems().length === 0}>
              <View class="py-16 items-center justify-center">
                <Text class="text-[13px] text-muted-foreground">正在加载漫画列表…</Text>
              </View>
            </If>

            <If when={!comicLoading() && comicBrowseItems().length === 0 && !comicError()}>
              <View class="rounded-2xl border border-border bg-card py-14 px-6 items-center gap-2">
                <Ico icon={ImageIcon} size={22} class="text-muted-foreground" />
                <Text class="text-[14px] font-medium text-foreground">
                  {comicSearchQuery().trim() ? "没有匹配的漫画" : "当前漫画源暂无内容"}
                </Text>
                <Text class="text-[12px] text-muted-foreground">
                  {comicSearchQuery().trim() ? "换个关键词试试" : "点右上角刷新或切换其他漫画源"}
                </Text>
              </View>
            </If>

            <If when={comicBrowseItems().length > 0}>
              <View
                testID="comic-cover-grid"
                class="flex-row flex-wrap"
                style={{ gap: gridMetrics().gap }}
              >
                {comicBrowseItems().map((series) => {
                  const badge = () => progressBadge(series);
                  return (
                    <View
                      role="button"
                      testID={`comic-card-${series.id}`}
                      onPress={() => {
                        const pid = currentPluginId();
                        if (pid) {
                          lastDetailTarget.set({ pluginId: pid, seriesId: series.id });
                          void openComicDetail(pid, series.id);
                        }
                      }}
                      style={[
                        { width: gridMetrics().cardW, cursor: "pointer" },
                        sipColorTransition(130),
                      ]}
                      class="rounded-xl border border-border bg-card hover:bg-accent/55 active:opacity-85 overflow-hidden"
                    >
                      <View class="relative">
                        <ComicCover
                          url={series.coverUrl}
                          title={series.title}
                          width={gridMetrics().cardW}
                          height={gridMetrics().coverH}
                          rounded="rounded-none"
                        />
                        <If when={Boolean(series.status)}>
                          <View class="absolute top-2 left-2 px-1.5 py-0.5 rounded-md bg-black/65">
                            <Text class="text-[10px] font-medium text-white">
                              {series.status}
                            </Text>
                          </View>
                        </If>
                        <If when={Boolean(badge())}>
                          <View
                            class="absolute bottom-2 left-2 px-2 py-0.5 rounded-md"
                            style={{
                              maxWidth: gridMetrics().cardW - 16,
                              backgroundColor: "rgba(0,0,0,0.72)",
                            }}
                          >
                            <Text class="text-[10.5px] font-medium text-white line-clamp-1">
                              {badge()}
                            </Text>
                          </View>
                        </If>
                      </View>
                      <View class="px-2.5 py-2 gap-0.5">
                        <Text
                          class="text-[13px] font-medium text-foreground leading-[18px] line-clamp-2"
                        >
                          {series.title}
                        </Text>
                        <If when={Boolean(series.latestChapter || series.subtitle)}>
                          <Text
                            class="text-[11px] text-muted-foreground leading-[15px] line-clamp-1"
                          >
                            {series.latestChapter || series.subtitle}
                          </Text>
                        </If>
                      </View>
                    </View>
                  );
                })}
              </View>

              <If when={comicBrowseHasMore()}>
                <View class="items-center pt-2">
                  <SipButton
                    testID="comic-load-more-btn"
                    variant="secondary"
                    size="md"
                    loading={comicLoading}
                    loadingLabel="加载中…"
                    label="加载更多"
                    onPress={() => void loadComicBrowse({ reset: false })}
                  />
                </View>
              </If>
            </If>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
