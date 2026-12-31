/**
 * [INPUT]: sipApi (/history/{list,remove,clear,record}), appStore navigation/detail actions, bookStore::openBookReader, i18n
 * [OUTPUT]: Reactive visit history store (historyItems, counts, filters, query, pagination, selection) and actions (openHistoryHub, loadVisitHistory, loadMoreVisitHistory, openHistoryItem, removeHistoryItem, clearHistory, resetHistoryFilters)
 * [POS]: State layer for Desktop「最近浏览」3-pane history view, keeping list order stable while opening items in the right pane
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal } from "nsh";
import { sipApi } from "../api/client";
import type {
  VisitHistoryCounts,
  VisitHistoryItem,
  VisitHistoryKind,
} from "../types";
import { t } from "../utils/i18n";

export type HistoryKindFilter = "all" | VisitHistoryKind;

const EMPTY_COUNTS: VisitHistoryCounts = {
  all: 0,
  article: 0,
  podcast: 0,
  video: 0,
  book: 0,
  unfinished: 0,
};

const PAGE_SIZE = 60;

export const historyItems = signal<VisitHistoryItem[]>([]);
export const historyTotal = signal(0);
export const historyHasMore = signal(false);
export const historyCounts = signal<VisitHistoryCounts>({ ...EMPTY_COUNTS });
export const historyLoading = signal(false);
export const historyLoadingMore = signal(false);
export const historyError = signal<string | null>(null);
export const historyKind = signal<HistoryKindFilter>("all");
export const historyUnfinishedOnly = signal(false);
export const historyQuery = signal("");
export const selectedHistoryKey = signal<string | null>(null);
export const historyDetailKind = signal<"article" | "episode" | null>(null);

let reqSeq = 0;
let lastReportedProgress = new Map<string, number>();

export async function loadVisitHistory(reset = true): Promise<void> {
  const seq = ++reqSeq;
  const offset = reset ? 0 : historyItems().length;
  if (reset) {
    historyLoading.set(true);
    historyError.set(null);
  } else {
    if (historyLoadingMore() || !historyHasMore()) return;
    historyLoadingMore.set(true);
  }
  try {
    const res = await sipApi.listVisitHistory({
      kind: historyKind(),
      query: historyQuery().trim(),
      unfinishedOnly: historyUnfinishedOnly(),
      limit: PAGE_SIZE,
      offset,
    });
    if (seq !== reqSeq) return;
    const incoming = Array.isArray(res.items) ? res.items : [];
    historyItems.set(reset ? incoming : [...historyItems(), ...incoming]);
    historyTotal.set(typeof res.total === "number" ? res.total : incoming.length);
    historyHasMore.set(Boolean(res.hasMore));
    historyCounts.set(res.counts ?? { ...EMPTY_COUNTS });
    historyError.set(null);
  } catch (err) {
    if (seq !== reqSeq) return;
    historyError.set(String(err));
  } finally {
    if (seq === reqSeq) {
      historyLoading.set(false);
      historyLoadingMore.set(false);
    }
  }
}

export function loadMoreVisitHistory(): Promise<void> {
  return loadVisitHistory(false);
}

export function setHistoryKind(next: HistoryKindFilter): void {
  if (historyKind() === next) return;
  historyKind.set(next);
  void loadVisitHistory(true);
}

export function toggleHistoryUnfinished(): void {
  historyUnfinishedOnly.update((v) => !v);
  void loadVisitHistory(true);
}

export function setHistoryQuery(next: string): void {
  historyQuery.set(next);
  void loadVisitHistory(true);
}

export function resetHistoryFilters(): void {
  historyKind.set("all");
  historyUnfinishedOnly.set(false);
  historyQuery.set("");
  void loadVisitHistory(true);
}

export function resetHistorySelection(): void {
  selectedHistoryKey.set(null);
  historyDetailKind.set(null);
}

export function reportArticleVisitProgress(
  articleId: string,
  fraction: number,
): void {
  if (!articleId || !Number.isFinite(fraction) || fraction <= 0) return;
  const clamped = Math.min(1, Math.max(0, fraction));
  const prev = lastReportedProgress.get(articleId) ?? 0;
  const crossedFinish = clamped >= 0.95 && prev < 0.95;
  if (!crossedFinish && clamped - prev < 0.1) return;
  lastReportedProgress.set(articleId, clamped);
  if (lastReportedProgress.size > 300) {
    const first = lastReportedProgress.keys().next().value;
    if (first) lastReportedProgress.delete(first);
  }
  void sipApi
    .recordVisitHistory({
      kind: "article",
      itemId: articleId,
      progress: clamped,
      completed: clamped >= 0.95 ? true : undefined,
    })
    .catch(() => {});
}

export async function openHistoryHub(): Promise<void> {
  const { selectChannel } = await import("./appStore");
  await selectChannel({ mode: "history", label: t("nav.visitHistory") });
}

export async function openHistoryItem(item: VisitHistoryItem): Promise<void> {
  selectedHistoryKey.set(item.itemKey);
  if (item.kind === "book") {
    const { openBookReader } = await import("./bookStore");
    await openBookReader(item.itemId);
    return;
  }
  if (item.kind === "podcast" || item.kind === "video") {
    historyDetailKind.set("episode");
    const { openEpisode } = await import("./appStore");
    await openEpisode(item.itemId);
    return;
  }
  historyDetailKind.set("article");
  const { openArticle } = await import("./appStore");
  await openArticle(item.itemId, { keepReturnStack: true });
}

export async function removeHistoryItem(itemKey: string): Promise<boolean> {
  const prevItems = historyItems();
  const prevTotal = historyTotal();
  const prevCounts = historyCounts();
  const target = prevItems.find((i) => i.itemKey === itemKey);
  if (!target) return false;

  historyItems.set(prevItems.filter((i) => i.itemKey !== itemKey));
  historyTotal.set(Math.max(0, prevTotal - 1));
  historyCounts.set({
    all: Math.max(0, prevCounts.all - 1),
    article: Math.max(0, prevCounts.article - (target.kind === "article" ? 1 : 0)),
    podcast: Math.max(0, prevCounts.podcast - (target.kind === "podcast" ? 1 : 0)),
    video: Math.max(0, prevCounts.video - (target.kind === "video" ? 1 : 0)),
    book: Math.max(0, prevCounts.book - (target.kind === "book" ? 1 : 0)),
    unfinished: Math.max(0, prevCounts.unfinished - (target.completed ? 0 : 1)),
  });
  if (selectedHistoryKey() === itemKey) {
    resetHistorySelection();
  }

  try {
    await sipApi.removeVisitHistory(itemKey);
    const { notify } = await import("./appStore");
    notify(t("history.removedToast"));
    return true;
  } catch (err) {
    historyItems.set(prevItems);
    historyTotal.set(prevTotal);
    historyCounts.set(prevCounts);
    const { notify } = await import("./appStore");
    notify(String(err), "error");
    return false;
  }
}

export async function clearHistory(kind?: HistoryKindFilter): Promise<boolean> {
  try {
    await sipApi.clearVisitHistory(kind && kind !== "all" ? kind : undefined);
    if (!kind || kind === "all" || kind === historyKind()) {
      resetHistorySelection();
    }
    await loadVisitHistory(true);
    const { notify } = await import("./appStore");
    notify(t("history.clearedToast"));
    return true;
  } catch (err) {
    const { notify } = await import("./appStore");
    notify(String(err), "error");
    return false;
  }
}
