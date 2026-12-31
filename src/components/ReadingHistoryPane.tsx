/**
 * [INPUT]: historyStore signals/actions, historyGroups pure helpers, SipDialog, SipEmptyState, SipTooltip, SipButton, SipSpinner, nsh/desktop Menu, formatRelativeTime, i18n
 * [OUTPUT]: ReadingHistoryPane refined 3-pane chronological visit history list with live search, modality filters, unfinished toggle, progress bars, single removal, scoped clear dialog, and pagination
 * [POS]: Middle-column pane rendered by SipShell when activeChannel().mode === "history"; keeps list order stable while opening articles/episodes in the right pane
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, computed, Image, Scroll, signal, Text, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import {
  clearHistory,
  historyCounts,
  historyError,
  historyHasMore,
  historyItems,
  historyKind,
  historyLoading,
  historyLoadingMore,
  historyQuery,
  historyTotal,
  historyUnfinishedOnly,
  loadMoreVisitHistory,
  loadVisitHistory,
  openHistoryItem,
  removeHistoryItem,
  resetHistoryFilters,
  selectedHistoryKey,
  setHistoryKind,
  setHistoryQuery,
  toggleHistoryUnfinished,
  type HistoryKindFilter,
} from "../store/historyStore";
import type { VisitHistoryItem } from "../types";
import { formatRelativeTime } from "../utils/format";
import {
  groupHistoryByDate,
  historyDisplayCopy,
  historyProgressFraction,
  historyStatusParts,
  type HistoryDateBucket,
} from "../utils/historyGroups";
import { t } from "../utils/i18n";
import { SIP_ACCENT } from "../utils/tokens";
import {
  BookOpen,
  Check,
  FileText,
  Headphones,
  Ico,
  Play,
  Search,
  Trash2,
  X,
} from "./Icons";
import { SipSpinner } from "./SipArt";
import { SipButton } from "./SipButton";
import { SipIconButton } from "./SipChrome";
import { SipDialog } from "./SipDialog";
import { SipEmptyState } from "./SipEmptyState";
import { SipTooltip } from "./SipTooltip";

function bucketLabel(bucket: HistoryDateBucket): string {
  switch (bucket) {
    case "today":
      return t("history.bucketToday");
    case "yesterday":
      return t("history.bucketYesterday");
    case "week":
      return t("history.bucketWeek");
    case "earlier":
      return t("history.bucketEarlier");
  }
}

function kindLabel(kind: HistoryKindFilter): string {
  switch (kind) {
    case "article":
      return t("history.filterArticle");
    case "podcast":
      return t("history.filterPodcast");
    case "video":
      return t("history.filterVideo");
    case "book":
      return t("history.filterBook");
    default:
      return t("history.filterAll");
  }
}

function formatStatusLabel(item: VisitHistoryItem): string {
  const parts = historyStatusParts(item);
  switch (parts.key) {
    case "read":
      return t("history.statusRead");
    case "listened":
      return t("history.statusListened");
    case "watched":
      return t("history.statusWatched");
    case "finishedBook":
      return t("history.statusFinishedBook");
    case "readPct":
      return t("history.statusReadPct", { pct: parts.percent ?? 0 });
    case "bookPage":
      return t("history.statusBookPage", {
        page: parts.page ?? 0,
        total: parts.totalPages ?? 0,
      });
    case "listenedAt":
      return t("history.statusListenedAt", { pos: parts.position ?? "0:00" });
    case "listenedAtTotal":
      return t("history.statusListenedAtTotal", {
        pos: parts.position ?? "0:00",
        dur: parts.duration ?? "0:00",
      });
    case "watchedAt":
      return t("history.statusWatchedAt", { pos: parts.position ?? "0:00" });
    case "watchedAtTotal":
      return t("history.statusWatchedAtTotal", {
        pos: parts.position ?? "0:00",
        dur: parts.duration ?? "0:00",
      });
    default:
      return t("history.statusVisited");
  }
}

function HistoryThumb(props: { item: VisitHistoryItem }) {
  const imgFailed = signal(false);
  const hasImage = () =>
    Boolean(props.item.coverUrl?.trim()) &&
    !imgFailed() &&
    (props.item.coverUrl.startsWith("http://") ||
      props.item.coverUrl.startsWith("https://"));

  const isBook = props.item.kind === "book";
  const isMedia = props.item.kind === "podcast" || props.item.kind === "video";
  if (!isBook && !isMedia && !hasImage()) {
    return null;
  }
  const w = isBook ? 34 : 42;
  const h = isBook ? 46 : 42;

  return (
    <View
      style={{ width: 42, height: h, flexShrink: 0 }}
      class="items-center justify-center relative"
    >
      <View
        style={{ width: w, height: h }}
        class={
          isBook
            ? "rounded-[5px] overflow-hidden border border-border/70 bg-foreground/[0.045] items-center justify-center"
            : "rounded-[9px] overflow-hidden border border-border/50 bg-foreground/[0.04] items-center justify-center"
        }
      >
        <If
          when={hasImage()}
          else={
            <Ico
              icon={
                isBook
                  ? BookOpen
                  : props.item.kind === "podcast"
                    ? Headphones
                    : props.item.kind === "video"
                      ? Play
                      : FileText
              }
              size={isBook ? 16 : 17}
              class="text-muted-foreground/80"
            />
          }
        >
          <Image
            src={props.item.coverUrl}
            style={{ width: w, height: h }}
            class="object-cover"
            onError={() => imgFailed.set(true)}
          />
        </If>
      </View>
      <If when={isMedia}>
        <View
          style={{ width: 17, height: 17, right: -2, bottom: -2 }}
          class="absolute rounded-full bg-background border border-border items-center justify-center shadow-sm"
        >
          <Ico
            icon={props.item.kind === "podcast" ? Headphones : Play}
            size={9.5}
            class="text-foreground/80"
          />
        </View>
      </If>
    </View>
  );
}

function HistoryRow(props: { item: VisitHistoryItem }) {
  const hovered = signal(false);
  const active = () => selectedHistoryKey() === props.item.itemKey;
  const parts = () => historyStatusParts(props.item);
  const ratio = () => historyProgressFraction(props.item);
  const copy = () => historyDisplayCopy(props.item);
  const statusText = () => formatStatusLabel(props.item);
  const sourceText = () => {
    const src = props.item.sourceName?.trim();
    const rel = formatRelativeTime(Math.floor(props.item.visitedAt / 1000));
    return src ? `${src} · ${rel}` : rel;
  };

  function openMenu(e: { pagePosition: { x: number; y: number } }) {
    const items: MenuItem[] = [
      {
        label: t("history.openItem"),
        onSelect: () => void openHistoryItem(props.item),
      },
      { type: "separator" },
      {
        label: t("history.removeItem"),
        destructive: true,
        onSelect: () => void removeHistoryItem(props.item.itemKey),
      },
    ];
    Menu.popup(items, e.pagePosition);
  }

  return (
    <View
      testID={`history-row-${props.item.itemKey}`}
      role="button"
      accessibilityLabel={props.item.title}
      accessibilityState={{ selected: active() }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onPress={() => void openHistoryItem(props.item)}
      onContextMenu={openMenu}
      style={{ cursor: "pointer" }}
      class={
        active()
          ? "flex-row items-start gap-2.5 rounded-xl px-2.5 py-2.5 bg-sip-dot/[0.085] dark:bg-sip-dot/[0.16] active:opacity-80"
          : "flex-row items-start gap-2.5 rounded-xl px-2.5 py-2.5 hover:bg-black/[0.035] dark:hover:bg-white/[0.05] active:bg-black/[0.06] dark:active:bg-white/[0.09]"
      }
    >
      <HistoryThumb item={props.item} />
      <View class="flex-1 min-w-0 gap-1">
        <Text class={copy().headlineLines >= 3 ? "text-[13.5px] leading-[19px] font-semibold text-foreground line-clamp-3" : "text-[13.5px] leading-[18.5px] font-semibold text-foreground line-clamp-2"}>
          {copy().headline}
        </Text>
        <If when={Boolean(copy().excerpt)}>
          <Text class={copy().excerptLines >= 3 ? "text-[12px] leading-[17px] text-muted-foreground line-clamp-3" : "text-[12px] leading-[17px] text-muted-foreground line-clamp-2"}>
            {copy().excerpt}
          </Text>
        </If>
        <Text class="text-[11.5px] leading-[16px] text-muted-foreground line-clamp-1">
          {sourceText()}
        </Text>
        <View class="flex-row items-center gap-2 pt-0.5">
          <If when={parts().mode === "progress" && ratio() > 0}>
            <View
              style={{ width: 52, height: 3, flexShrink: 0 }}
              class="rounded-full bg-foreground/[0.1] overflow-hidden"
            >
              <View
                style={{
                  width: `${Math.round(ratio() * 100)}%` as `${number}%`,
                  height: 3,
                }}
                class="rounded-full bg-sip-dot"
              />
            </View>
          </If>
          <If when={parts().mode === "completed"}>
            <View class="flex-row items-center gap-1 rounded-full bg-foreground/[0.055] px-1.5 py-0.5">
              <Ico icon={Check} size={10} class="text-muted-foreground" />
              <Text class="text-[10.5px] font-medium text-muted-foreground leading-[13px]">
                {statusText()}
              </Text>
            </View>
          </If>
          <If when={parts().mode !== "completed"}>
            <Text
              class={
                parts().mode === "progress"
                  ? `text-[11px] font-medium tabular-nums ${SIP_ACCENT.text} line-clamp-1`
                  : "text-[11px] text-muted-foreground/85 line-clamp-1"
              }
            >
              {statusText()}
            </Text>
          </If>
        </View>
      </View>
      {/* Reserved fixed slot prevents any horizontal hover jitter */}
      <View
        style={{
          width: 24,
          height: 24,
          flexShrink: 0,
          opacity: hovered() || active() ? 1 : 0,
          cursor: "pointer",
        }}
        class="items-center justify-center rounded-md hover:bg-foreground/[0.08] active:opacity-70"
        role="button"
        testID={`history-remove-${props.item.itemKey}`}
        accessibilityLabel={t("history.removeItem")}
        tooltip={<SipTooltip label={() => t("history.removeItem")} />}
        onPress={() => {
          void removeHistoryItem(props.item.itemKey);
        }}
      >
        <Ico icon={X} size={12.5} class="text-muted-foreground" />
      </View>
    </View>
  );
}

export function ReadingHistoryPane(props: {
  width: number;
  registerFinder?: (finder: { focus: () => void } | null) => void;
}) {
  const draft = signal(historyQuery());
  const clearOpen = signal(false);
  let inputRef: InputRef | null = null;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;

  props.registerFinder?.({ focus: () => inputRef?.focus() });
  cleanup(() => {
    props.registerFinder?.(null);
    if (searchTimer) clearTimeout(searchTimer);
  });

  function onQueryChange(value: string) {
    draft.set(value);
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      setHistoryQuery(value);
    }, 160);
  }

  function clearQueryNow() {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    draft.set("");
    setHistoryQuery("");
    inputRef?.focus();
  }

  const grouped = computed(() => groupHistoryByDate(historyItems()));
  const hasFilters = computed(
    () =>
      historyKind() !== "all" ||
      historyUnfinishedOnly() ||
      historyQuery().trim().length > 0,
  );

  const kindChips: readonly { id: HistoryKindFilter; count: () => number }[] = [
    { id: "all", count: () => historyCounts().all },
    { id: "article", count: () => historyCounts().article },
    { id: "podcast", count: () => historyCounts().podcast },
    { id: "video", count: () => historyCounts().video },
    { id: "book", count: () => historyCounts().book },
  ];

  return (
    <View
      testID="reading-history-pane"
      style={{ width: props.width, flexShrink: 0 }}
      class="h-full bg-background border-r border-border flex-col overflow-hidden"
    >
      {/* Header */}
      <View class="px-3.5 pt-3 pb-2.5 gap-2.5 border-b border-border/80 bg-background">
        <View class="flex-row items-center justify-between gap-2" style={{ height: 28 }}>
          <View class="flex-row items-baseline gap-2 min-w-0">
            <Text class="text-[15px] font-semibold text-foreground line-clamp-1">
              {t("history.title")}
            </Text>
            <If when={historyTotal() > 0}>
              <Text class="text-[12px] tabular-nums text-muted-foreground">
                {historyTotal()}
              </Text>
            </If>
          </View>
          <SipIconButton
            testID="history-clear-btn"
            icon={Trash2}
            iconSize={14}
            tooltip={() => t("history.clearTooltip")}
            disabled={() => historyCounts().all === 0}
            onPress={() => clearOpen.set(true)}
          />
        </View>

        {/* Search Input */}
        <View
          class="flex-row items-center gap-2 rounded-lg px-2.5 border border-foreground/10 bg-foreground/[0.025]"
          style={{ height: 32 }}
        >
          <Ico icon={Search} size={13.5} class="text-muted-foreground" />
          <Input
            testID="history-search-input"
            ref={(el: InputRef | null) => {
              inputRef = el;
            }}
            value={draft()}
            onChange={(e) => onQueryChange(e.value)}
            placeholder={t("history.searchPlaceholder")}
            class="flex-1 min-w-0 text-[12.5px] text-foreground bg-transparent"
            style={{ height: 28 }}
          />
          <If when={draft().length > 0}>
            <View
              testID="history-search-clear"
              role="button"
              accessibilityLabel="清空搜索"
              onPress={clearQueryNow}
              style={{ width: 20, height: 20, cursor: "pointer" }}
              class="items-center justify-center rounded-md hover:bg-foreground/[0.08] active:opacity-70"
            >
              <Ico icon={X} size={12} class="text-muted-foreground" />
            </View>
          </If>
        </View>

        {/* Filter Chips */}
        <View class="flex-row flex-wrap items-center gap-1.5">
          {kindChips.map((chip) => {
            const active = () => historyKind() === chip.id;
            return (
              <View
                testID={`history-filter-${chip.id}`}
                role="button"
                accessibilityState={{ selected: active() }}
                onPress={() => setHistoryKind(chip.id)}
                style={{ cursor: "pointer", height: 25 }}
                class={
                  active()
                    ? "flex-row items-center gap-1 rounded-full px-2.5 bg-foreground text-background active:opacity-80"
                    : "flex-row items-center gap-1 rounded-full px-2.5 bg-foreground/[0.05] text-foreground/80 hover:bg-foreground/[0.09] active:opacity-75"
                }
              >
                <Text
                  class={
                    active()
                      ? "text-[11.5px] font-semibold text-background"
                      : "text-[11.5px] font-medium text-foreground/80"
                  }
                >
                  {kindLabel(chip.id)}
                </Text>
                <If when={chip.count() > 0 && chip.id !== "all"}>
                  <Text
                    class={
                      active()
                        ? "text-[10.5px] tabular-nums text-background/80"
                        : "text-[10.5px] tabular-nums text-muted-foreground"
                    }
                  >
                    {chip.count()}
                  </Text>
                </If>
              </View>
            );
          })}
          <View
            testID="history-unfinished-toggle"
            role="button"
            accessibilityState={{ selected: historyUnfinishedOnly() }}
            onPress={toggleHistoryUnfinished}
            style={{ cursor: "pointer", height: 25 }}
            class={
              historyUnfinishedOnly()
                ? "flex-row items-center gap-1 rounded-full px-2.5 bg-sip-dot/[0.14] border border-sip-dot/30 active:opacity-80"
                : "flex-row items-center gap-1 rounded-full px-2.5 border border-border bg-background hover:bg-foreground/[0.04] active:opacity-75"
            }
          >
            <If when={historyUnfinishedOnly()}>
              <Ico icon={Check} size={11} class={SIP_ACCENT.text} />
            </If>
            <Text
              class={
                historyUnfinishedOnly()
                  ? `text-[11.5px] font-semibold ${SIP_ACCENT.text}`
                  : "text-[11.5px] font-medium text-muted-foreground"
              }
            >
              {t("history.unfinishedOnly")}
            </Text>
            <If when={historyCounts().unfinished > 0}>
              <Text
                class={
                  historyUnfinishedOnly()
                    ? `text-[10.5px] tabular-nums ${SIP_ACCENT.text}`
                    : "text-[10.5px] tabular-nums text-muted-foreground"
                }
              >
                {historyCounts().unfinished}
              </Text>
            </If>
          </View>
        </View>
      </View>

      {/* Content */}
      <Scroll smoothWheel class="flex-1 min-h-0" contentClass="px-2 py-2 gap-3">
        <If
          when={historyLoading() && historyItems().length === 0}
          else={
            <If
              when={Boolean(historyError()) && historyItems().length === 0}
              else={
                <If
                  when={historyItems().length > 0}
                  else={
                    <SipEmptyState
                      compact
                      kind={hasFilters() ? "compass" : "read"}
                      title={
                        hasFilters()
                          ? t("history.noMatchTitle")
                          : t("history.emptyTitle")
                      }
                      hint={
                        hasFilters()
                          ? t("history.noMatchHint")
                          : t("history.emptyHint")
                      }
                      primaryAction={
                        hasFilters()
                          ? {
                              label: t("history.resetFilters"),
                              testID: "history-reset-filters",
                              onPress: () => {
                                draft.set("");
                                resetHistoryFilters();
                              },
                            }
                          : undefined
                      }
                    />
                  }
                >
                  <View class="gap-3.5 pb-4">
                    {grouped().map((group) => (
                      <View class="gap-1">
                        <View class="flex-row items-center justify-between px-2.5 py-1">
                          <Text class="text-[11.5px] font-semibold text-muted-foreground">
                            {bucketLabel(group.bucket)}
                          </Text>
                          <Text class="text-[11px] tabular-nums text-muted-foreground/75">
                            {group.items.length}
                          </Text>
                        </View>
                        <View class="gap-0.5">
                          {group.items.map((item) => (
                            <HistoryRow item={item} />
                          ))}
                        </View>
                      </View>
                    ))}

                    <If
                      when={historyHasMore()}
                      else={
                        <View class="items-center py-2">
                          <Text class="text-[11.5px] tabular-nums text-muted-foreground/75">
                            {t("history.loadedAll", { count: historyTotal() })}
                          </Text>
                        </View>
                      }
                    >
                      <View class="px-2 pt-1 items-center">
                        <SipButton
                          testID="history-load-more"
                          variant="secondary"
                          loading={historyLoadingMore}
                          onPress={() => void loadMoreVisitHistory()}
                          label={t("history.loadMore")}
                        />
                      </View>
                    </If>
                  </View>
                </If>
              }
            >
              <View class="p-4 items-center gap-2">
                <Text class="text-[12.5px] text-destructive line-clamp-2">
                  {historyError()}
                </Text>
                <SipButton
                  variant="secondary"
                  label="重试"
                  onPress={() => void loadVisitHistory(true)}
                />
              </View>
            </If>
          }
        >
          <View class="py-12 items-center justify-center">
            <SipSpinner size={18} color={SIP_ACCENT.mark} />
          </View>
        </If>
      </Scroll>

      {/* Clear Confirmation Dialog */}
      <SipDialog
        open={clearOpen}
        onClose={() => clearOpen.set(false)}
        title={t("history.clearTitle")}
        size="sm"
        role="alertdialog"
        testID="history-clear-dialog"
        footerRight={
          <View class="flex-row items-center gap-2">
            <SipButton
              variant="secondary"
              label={t("history.cancel")}
              onPress={() => clearOpen.set(false)}
            />
            <If when={historyKind() !== "all"}>
              <SipButton
                variant="secondary"
                testID="history-clear-filtered-confirm"
                label={t("history.clearFiltered", {
                  kind: kindLabel(historyKind()),
                })}
                onPress={() => {
                  const k = historyKind();
                  clearOpen.set(false);
                  void clearHistory(k);
                }}
              />
            </If>
            <SipButton
              variant="danger"
              testID="history-clear-all-confirm"
              label={t("history.clearAll")}
              onPress={() => {
                clearOpen.set(false);
                void clearHistory("all");
              }}
            />
          </View>
        }
      >
        <Text class="text-[13px] leading-[20px] text-muted-foreground">
          {t("history.clearDesc")}
        </Text>
      </SipDialog>
    </View>
  );
}
