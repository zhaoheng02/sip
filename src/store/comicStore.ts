/**
 * [INPUT]: sipApi (pluginComic*, getCbzManifest, pluginTranslateBatch), pluginStore (installedPlugins, pluginSafeMode), appStore (notify, selectChannel), bookStore (reloadBooks)
 * [OUTPUT]: reactive comic browser/reader store, pure buildComicPageSpreads / findSpreadIndexForPage helpers, openComicBrowser, openLocalCbzComic, activeComicSession, chapter download & debounced progress sync
 * [POS]: Central client store for Sip native comic browser and reader (webtoon + RTL manga + LTR double-page spreads + local CBZ)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal } from "nsh";
import { sipApi } from "../api/client";
import type { InstalledPluginV2 } from "../types";
import { notify, selectChannel } from "./appStore";
import { reloadBooks } from "./bookStore";
import { installedPlugins, pluginSafeMode } from "./pluginStore";

export type ComicReadingDirection = "webtoon" | "rtl" | "ltr";
export type ComicSpreadMode = "single" | "double";
export type ComicFitMode = "width" | "height";

export interface ComicSeries {
  id: string;
  title: string;
  altTitles?: string[];
  coverUrl?: string;
  subtitle?: string;
  description?: string;
  authors?: string[];
  tags?: string[];
  status?: string;
  readingDirection?: ComicReadingDirection;
  latestChapter?: string;
}

export interface ComicChapter {
  id: string;
  title: string;
  number?: string | number;
  volume?: string | number;
  language?: string;
  publishedAt?: string;
}

export interface ComicSeriesDetail extends ComicSeries {
  chapters: ComicChapter[];
}

export interface ComicPage {
  index: number;
  url: string;
  width?: number;
  height?: number;
}

export interface ComicProgress {
  pluginId: string;
  seriesId: string;
  seriesTitle?: string;
  coverUrl?: string;
  chapterId: string;
  chapterTitle?: string;
  pageIndex: number;
  totalPages: number;
  readingMode?: ComicReadingDirection;
  updatedAt?: string | number;
}

export interface CbzManifest {
  bookId: string;
  title: string;
  series?: string;
  writer?: string;
  readingDirection: ComicReadingDirection;
  pageCount: number;
  pages: { index: number; name: string; url: string }[];
}

export interface ComicSession {
  source: "plugin" | "local-cbz";
  pluginId?: string;
  bookId?: string;
  seriesId: string;
  seriesTitle: string;
  coverUrl?: string;
  authors?: string[];
  chapterId: string;
  chapterTitle: string;
  chapters: ComicChapter[];
  pages: ComicPage[];
  returnMode: "comics" | "books";
}

export interface ComicAiNote {
  loading: boolean;
  text: string;
  error?: string;
}

interface ComicListResponse {
  items: ComicSeries[];
  hasMore?: boolean;
  nextCursor?: string;
}

interface ComicPagesResponse {
  chapterId: string;
  readingDirection?: ComicReadingDirection;
  pages: ComicPage[];
}

interface ComicDownloadCbzResponse {
  bookId: string;
  title: string;
  pageCount: number;
  path: string;
}

interface ComicSipApi {
  pluginComicBrowse(args: {
    pluginId: string;
    page?: number;
    category?: string;
    sort?: string;
    filters?: Record<string, unknown>;
  }): Promise<ComicListResponse>;
  pluginComicSearch(args: {
    pluginId: string;
    query: string;
    page?: number;
    filters?: Record<string, unknown>;
  }): Promise<ComicListResponse>;
  pluginComicDetail(args: {
    pluginId: string;
    seriesId: string;
  }): Promise<ComicSeriesDetail>;
  pluginComicPages(args: {
    pluginId: string;
    seriesId: string;
    chapterId: string;
  }): Promise<ComicPagesResponse>;
  pluginComicProgressSave(args: {
    pluginId: string;
    seriesId: string;
    seriesTitle?: string;
    coverUrl?: string;
    chapterId: string;
    chapterTitle?: string;
    pageIndex: number;
    totalPages: number;
    readingMode?: ComicReadingDirection;
  }): Promise<{ ok: boolean }>;
  pluginComicProgressGet(args: {
    pluginId: string;
    seriesId: string;
  }): Promise<ComicProgress | null>;
  pluginComicProgressList(args: {
    pluginId?: string;
  }): Promise<ComicProgress[]>;
  pluginComicDownloadCbz(args: {
    pluginId: string;
    seriesId: string;
    seriesTitle: string;
    chapterId: string;
    chapterTitle: string;
    authors?: string[];
    readingDirection?: ComicReadingDirection;
  }): Promise<ComicDownloadCbzResponse>;
  getCbzManifest(bookId: string): Promise<CbzManifest>;
  pluginTranslateBatch(args: {
    pluginId: string;
    texts: string[];
    from?: string;
    to: string;
  }): Promise<{ translations: string[]; detectedLang?: string }>;
}

function api(): ComicSipApi {
  return sipApi as unknown as ComicSipApi;
}

function switchChannel(next: Record<string, unknown>) {
  void selectChannel(next as unknown as Parameters<typeof selectChannel>[0]);
}

export function comicProgressKey(pluginId: string, seriesId: string): string {
  return `${pluginId}::${seriesId}`;
}

export function comicChapterKey(pluginId: string, seriesId: string, chapterId: string): string {
  return `${pluginId}::${seriesId}::${chapterId}`;
}

/**
 * Pure spread builder for paged and vertical comic reading.
 *
 * RTL flexbox note:
 * In `flexDirection: "row"`, index 0 renders on the LEFT and index 1 renders on the RIGHT.
 * Japanese manga (RTL) reads right-to-left, so lower index `pages[i]` MUST sit on the RIGHT
 * and higher index `pages[i + 1]` MUST sit on the LEFT -> emit `[pages[i + 1], pages[i]]`.
 */
export function buildComicPageSpreads<T extends { index: number }>(
  pages: T[],
  mode: ComicReadingDirection,
  spread: ComicSpreadMode,
  firstPageSingle: boolean,
  wideIndices: ReadonlySet<number>,
): T[][] {
  if (pages.length === 0) return [];
  if (mode === "webtoon" || spread === "single") {
    return pages.map((p) => [p]);
  }
  const result: T[][] = [];
  let i = 0;
  while (i < pages.length) {
    const cur = pages[i];
    if (firstPageSingle && i === 0) {
      result.push([cur]);
      i = 1;
      continue;
    }
    if (wideIndices.has(cur.index)) {
      result.push([cur]);
      i += 1;
      continue;
    }
    const next = pages[i + 1];
    if (next && !wideIndices.has(next.index)) {
      result.push(mode === "rtl" ? [next, cur] : [cur, next]);
      i += 2;
    } else {
      result.push([cur]);
      i += 1;
    }
  }
  return result;
}

export function findSpreadIndexForPage<T extends { index: number }>(
  spreads: T[][],
  pageIndex: number,
): number {
  if (spreads.length === 0) return 0;
  const exact = spreads.findIndex((sp) => sp.some((p) => p.index === pageIndex));
  if (exact >= 0) return exact;
  let closest = 0;
  let bestDist = Infinity;
  for (let i = 0; i < spreads.length; i++) {
    for (const p of spreads[i]) {
      const dist = Math.abs(p.index - pageIndex);
      if (dist < bestDist) {
        bestDist = dist;
        closest = i;
      }
    }
  }
  return closest;
}

function parseChapterNumber(ch: ComicChapter, fallbackIdx: number): number {
  if (typeof ch.number === "number" && Number.isFinite(ch.number)) return ch.number;
  if (typeof ch.number === "string") {
    const n = Number.parseFloat(ch.number);
    if (Number.isFinite(n)) return n;
  }
  const match = ch.title.match(/(\d+(?:\.\d+)?)/);
  if (match) {
    const n = Number.parseFloat(match[1]);
    if (Number.isFinite(n)) return n;
  }
  return fallbackIdx;
}

export function sortComicChapters(chapters: ComicChapter[], order: "asc" | "desc"): ComicChapter[] {
  const indexed = chapters.map((ch, idx) => ({ ch, idx, num: parseChapterNumber(ch, idx) }));
  indexed.sort((a, b) => (a.num !== b.num ? a.num - b.num : a.idx - b.idx));
  if (order === "desc") indexed.reverse();
  return indexed.map((row) => row.ch);
}

// ── Reactive Plugin Lookups ───────────────────────────────────────────────────

export const comicSourcePlugins = computed<InstalledPluginV2[]>(() =>
  pluginSafeMode().safeMode
    ? []
    : installedPlugins().filter(
        (p) => p.enabled && (p.manifest.capabilities as string[]).includes("comic"),
      ),
);

export const comicTranslatorPlugins = computed<InstalledPluginV2[]>(() =>
  pluginSafeMode().safeMode
    ? []
    : installedPlugins().filter(
        (p) => p.enabled && (p.manifest.capabilities as string[]).includes("translator"),
      ),
);

// ── Browser Signals ───────────────────────────────────────────────────────────

export const activeComicPluginId = signal<string | null>(null);
export const comicBrowseItems = signal<ComicSeries[]>([]);
export const comicBrowsePage = signal(1);
export const comicBrowseHasMore = signal(false);
export const comicSearchQuery = signal("");
export const comicLoading = signal(false);
export const comicError = signal<string | null>(null);

export const selectedComicDetail = signal<ComicSeriesDetail | null>(null);
export const comicDetailLoading = signal(false);
export const comicDetailError = signal<string | null>(null);

export const comicProgressMap = signal<Record<string, ComicProgress>>({});
export const chapterSortOrder = signal<"asc" | "desc">("desc");
export const downloadingChapterId = signal<string | null>(null);
export const downloadedChapterIds = signal<Record<string, string>>({});

// ── Reader Signals ────────────────────────────────────────────────────────────

export const activeComicSession = signal<ComicSession | null>(null);
export const comicReaderLoading = signal(false);
export const comicReadingMode = signal<ComicReadingDirection>("webtoon");
export const comicSpreadMode = signal<ComicSpreadMode>("single");
export const comicFirstPageSingle = signal(true);
export const comicFitMode = signal<ComicFitMode>("width");
export const comicPageIndex = signal(0);
export const comicWideIndices = signal<ReadonlySet<number>>(new Set());
export const comicHudVisible = signal(true);
export const comicAiNote = signal<ComicAiNote | null>(null);

export const comicSpreads = computed(() => {
  const session = activeComicSession();
  if (!session) return [] as ComicPage[][];
  return buildComicPageSpreads(
    session.pages,
    comicReadingMode(),
    comicSpreadMode(),
    comicFirstPageSingle(),
    comicWideIndices(),
  );
});

let browseReqSeq = 0;
let detailReqSeq = 0;
let chapterReqSeq = 0;
let saveProgressTimer: ReturnType<typeof setTimeout> | null = null;

function resolvePluginId(preferred?: string): string | null {
  const plugins = comicSourcePlugins();
  if (preferred && plugins.some((p) => p.manifest.id === preferred)) return preferred;
  const cur = activeComicPluginId();
  if (cur && plugins.some((p) => p.manifest.id === cur)) return cur;
  return plugins[0]?.manifest.id ?? null;
}

export function clearComicProgressTimer() {
  if (saveProgressTimer) {
    clearTimeout(saveProgressTimer);
    saveProgressTimer = null;
  }
}

export function flushComicProgress() {
  clearComicProgressTimer();
  const session = activeComicSession();
  if (!session || session.source !== "plugin" || !session.pluginId) return;
  if (session.pages.length === 0) return;
  const pageIndex = Math.max(0, Math.min(session.pages.length - 1, comicPageIndex()));
  const totalPages = session.pages.length;
  const readingMode = comicReadingMode();
  const payload: ComicProgress = {
    pluginId: session.pluginId,
    seriesId: session.seriesId,
    seriesTitle: session.seriesTitle,
    coverUrl: session.coverUrl,
    chapterId: session.chapterId,
    chapterTitle: session.chapterTitle,
    pageIndex,
    totalPages,
    readingMode,
    updatedAt: Date.now(),
  };
  comicProgressMap.update((prev) => ({
    ...prev,
    [comicProgressKey(session.pluginId!, session.seriesId)]: payload,
  }));
  void api()
    .pluginComicProgressSave({
      pluginId: session.pluginId,
      seriesId: session.seriesId,
      seriesTitle: session.seriesTitle,
      coverUrl: session.coverUrl,
      chapterId: session.chapterId,
      chapterTitle: session.chapterTitle,
      pageIndex,
      totalPages,
      readingMode,
    })
    .catch(() => {
      // Progress save is best-effort; keep local optimistic state.
    });
}

export function scheduleSaveComicProgress() {
  const session = activeComicSession();
  if (!session || session.source !== "plugin" || !session.pluginId) return;
  clearComicProgressTimer();
  saveProgressTimer = setTimeout(() => {
    saveProgressTimer = null;
    flushComicProgress();
  }, 600);
}

export async function loadComicProgressList(pluginId?: string): Promise<void> {
  try {
    const list = await api().pluginComicProgressList({ pluginId });
    if (!Array.isArray(list)) return;
    comicProgressMap.update((prev) => {
      const next = { ...prev };
      for (const item of list) {
        if (item?.pluginId && item?.seriesId) {
          next[comicProgressKey(item.pluginId, item.seriesId)] = item;
        }
      }
      return next;
    });
  } catch {
    // Non-fatal hydration failure
  }
}

export async function loadComicBrowse(opts?: {
  reset?: boolean;
  page?: number;
  pluginId?: string;
}): Promise<void> {
  const pid = resolvePluginId(opts?.pluginId);
  if (!pid) {
    activeComicPluginId.set(null);
    comicBrowseItems.set([]);
    comicBrowseHasMore.set(false);
    comicLoading.set(false);
    return;
  }
  activeComicPluginId.set(pid);
  const reset = opts?.reset ?? false;
  const targetPage = opts?.page ?? (reset ? 1 : comicBrowsePage() + 1);
  const seq = ++browseReqSeq;
  comicLoading.set(true);
  comicError.set(null);
  try {
    const q = comicSearchQuery().trim();
    const res = q
      ? await api().pluginComicSearch({ pluginId: pid, query: q, page: targetPage })
      : await api().pluginComicBrowse({ pluginId: pid, page: targetPage });
    if (seq !== browseReqSeq) return;
    const items = Array.isArray(res?.items) ? res.items : [];
    comicBrowsePage.set(targetPage);
    comicBrowseHasMore.set(Boolean(res?.hasMore));
    comicBrowseItems.update((prev) => (reset ? items : [...prev, ...items]));
  } catch (err) {
    if (seq !== browseReqSeq) return;
    comicError.set(err instanceof Error ? err.message : String(err));
  } finally {
    if (seq === browseReqSeq) comicLoading.set(false);
  }
}

export async function searchComics(query: string): Promise<void> {
  comicSearchQuery.set(query);
  selectedComicDetail.set(null);
  comicDetailError.set(null);
  await loadComicBrowse({ reset: true, page: 1 });
}

export function openComicBrowser(pluginId?: string): void {
  const resolved = resolvePluginId(pluginId);
  if (resolved) activeComicPluginId.set(resolved);
  selectedComicDetail.set(null);
  comicDetailError.set(null);
  switchChannel({ mode: "comics", pluginId: resolved ?? undefined, label: "漫画" });
  if (resolved) {
    void loadComicProgressList(resolved);
    void loadComicBrowse({ reset: true, page: 1, pluginId: resolved });
  }
}

export async function openComicDetail(pluginId: string, seriesId: string): Promise<void> {
  const seq = ++detailReqSeq;
  comicDetailLoading.set(true);
  comicDetailError.set(null);
  try {
    const [detail, progress] = await Promise.all([
      api().pluginComicDetail({ pluginId, seriesId }),
      api().pluginComicProgressGet({ pluginId, seriesId }).catch(() => null),
    ]);
    if (seq !== detailReqSeq) return;
    selectedComicDetail.set(detail);
    if (progress) {
      comicProgressMap.update((prev) => ({
        ...prev,
        [comicProgressKey(pluginId, seriesId)]: progress,
      }));
    }
  } catch (err) {
    if (seq !== detailReqSeq) return;
    comicDetailError.set(err instanceof Error ? err.message : String(err));
  } finally {
    if (seq === detailReqSeq) comicDetailLoading.set(false);
  }
}

export function closeComicDetail(): void {
  detailReqSeq++;
  selectedComicDetail.set(null);
  comicDetailError.set(null);
  comicDetailLoading.set(false);
}

export async function openPluginComicChapter(
  pluginId: string,
  series: ComicSeriesDetail | ComicSeries,
  chapter: ComicChapter,
  startPage = 0,
): Promise<void> {
  const seq = ++chapterReqSeq;
  flushComicProgress();
  comicReaderLoading.set(true);
  comicAiNote.set(null);
  try {
    const res = await api().pluginComicPages({
      pluginId,
      seriesId: series.id,
      chapterId: chapter.id,
    });
    if (seq !== chapterReqSeq) return;
    const pages = Array.isArray(res?.pages) ? res.pages : [];
    const savedProgress = comicProgressMap()[comicProgressKey(pluginId, series.id)];
    const mode: ComicReadingDirection =
      res?.readingDirection ??
      series.readingDirection ??
      (savedProgress?.chapterId === chapter.id ? savedProgress.readingMode : undefined) ??
      "webtoon";
    const chapters =
      "chapters" in series && Array.isArray(series.chapters) ? series.chapters : [chapter];
    const clampedStart = Math.max(0, Math.min(Math.max(0, pages.length - 1), startPage));

    comicReadingMode.set(mode);
    comicWideIndices.set(
      new Set(
        pages
          .filter((p) => p.width && p.height && p.width / p.height > 1.15)
          .map((p) => p.index),
      ),
    );
    comicPageIndex.set(clampedStart);
    comicHudVisible.set(true);
    activeComicSession.set({
      source: "plugin",
      pluginId,
      seriesId: series.id,
      seriesTitle: series.title,
      coverUrl: series.coverUrl,
      authors: series.authors,
      chapterId: chapter.id,
      chapterTitle: chapter.title,
      chapters,
      pages,
      returnMode: "comics",
    });
    switchChannel({ mode: "comic-reader", label: series.title });
    scheduleSaveComicProgress();
  } catch (err) {
    if (seq !== chapterReqSeq) return;
    notify(`加载章节失败：${err instanceof Error ? err.message : String(err)}`, "error");
  } finally {
    if (seq === chapterReqSeq) comicReaderLoading.set(false);
  }
}

export async function openLocalCbzComic(book: {
  id: string;
  title: string;
  author?: string;
  coverUrl?: string;
}): Promise<void> {
  const seq = ++chapterReqSeq;
  flushComicProgress();
  comicReaderLoading.set(true);
  comicAiNote.set(null);
  try {
    const manifest = await api().getCbzManifest(book.id);
    if (seq !== chapterReqSeq) return;
    const pages: ComicPage[] = (manifest.pages ?? []).map((p, idx) => ({
      index: typeof p.index === "number" ? p.index : idx,
      url: p.url,
    }));
    comicReadingMode.set(manifest.readingDirection || "rtl");
    comicWideIndices.set(new Set());
    comicPageIndex.set(0);
    comicHudVisible.set(true);
    activeComicSession.set({
      source: "local-cbz",
      bookId: book.id,
      seriesId: book.id,
      seriesTitle: manifest.series || manifest.title || book.title,
      coverUrl: book.coverUrl,
      authors: manifest.writer ? [manifest.writer] : book.author ? [book.author] : undefined,
      chapterId: book.id,
      chapterTitle: manifest.title || book.title,
      chapters: [],
      pages,
      returnMode: "books",
    });
    switchChannel({ mode: "comic-reader", label: manifest.title || book.title });
  } catch (err) {
    if (seq !== chapterReqSeq) return;
    notify(`打开 CBZ 失败：${err instanceof Error ? err.message : String(err)}`, "error");
  } finally {
    if (seq === chapterReqSeq) comicReaderLoading.set(false);
  }
}

export function closeComicReader(): void {
  flushComicProgress();
  const session = activeComicSession();
  const returnMode = session?.returnMode ?? "comics";
  const pluginId = session?.pluginId ?? activeComicPluginId() ?? undefined;
  activeComicSession.set(null);
  comicAiNote.set(null);
  if (returnMode === "books") {
    switchChannel({ mode: "books", label: "电子书架" });
  } else {
    switchChannel({ mode: "comics", pluginId, label: "漫画" });
  }
}

export function jumpToComicPage(index: number): void {
  const session = activeComicSession();
  if (!session || session.pages.length === 0) return;
  const clamped = Math.max(0, Math.min(session.pages.length - 1, Math.round(index)));
  if (comicPageIndex() === clamped) return;
  comicPageIndex.set(clamped);
  scheduleSaveComicProgress();
}

export function goNextSpread(): void {
  const session = activeComicSession();
  if (!session || session.pages.length === 0) return;
  const mode = comicReadingMode();
  if (mode === "webtoon" || comicSpreadMode() === "single") {
    const next = comicPageIndex() + 1;
    if (next < session.pages.length) {
      jumpToComicPage(next);
    } else {
      notify("已是本话最后一页");
    }
    return;
  }
  const spreads = comicSpreads();
  const curIdx = findSpreadIndexForPage(spreads, comicPageIndex());
  if (curIdx + 1 < spreads.length) {
    const nextSpread = spreads[curIdx + 1];
    const targetPage = Math.min(...nextSpread.map((p) => p.index));
    jumpToComicPage(targetPage);
  } else {
    notify("已是本话最后一页");
  }
}

export function goPrevSpread(): void {
  const session = activeComicSession();
  if (!session || session.pages.length === 0) return;
  const mode = comicReadingMode();
  if (mode === "webtoon" || comicSpreadMode() === "single") {
    const prev = comicPageIndex() - 1;
    if (prev >= 0) {
      jumpToComicPage(prev);
    } else {
      notify("已是本话第一页");
    }
    return;
  }
  const spreads = comicSpreads();
  const curIdx = findSpreadIndexForPage(spreads, comicPageIndex());
  if (curIdx - 1 >= 0) {
    const prevSpread = spreads[curIdx - 1];
    const targetPage = Math.min(...prevSpread.map((p) => p.index));
    jumpToComicPage(targetPage);
  } else {
    notify("已是本话第一页");
  }
}

export function getAdjacentChapter(direction: "prev" | "next"): ComicChapter | null {
  const session = activeComicSession();
  if (!session || session.source !== "plugin" || session.chapters.length <= 1) return null;
  const ordered = sortComicChapters(session.chapters, "asc");
  const idx = ordered.findIndex((c) => c.id === session.chapterId);
  if (idx === -1) return null;
  const targetIdx = direction === "next" ? idx + 1 : idx - 1;
  return ordered[targetIdx] ?? null;
}

export async function goNextChapter(): Promise<void> {
  const session = activeComicSession();
  const next = getAdjacentChapter("next");
  if (!session || !session.pluginId || !next) {
    notify("没有下一话了");
    return;
  }
  await openPluginComicChapter(
    session.pluginId,
    {
      id: session.seriesId,
      title: session.seriesTitle,
      coverUrl: session.coverUrl,
      authors: session.authors,
      readingDirection: comicReadingMode(),
      chapters: session.chapters,
    },
    next,
    0,
  );
}

export async function goPrevChapter(): Promise<void> {
  const session = activeComicSession();
  const prev = getAdjacentChapter("prev");
  if (!session || !session.pluginId || !prev) {
    notify("没有上一话了");
    return;
  }
  await openPluginComicChapter(
    session.pluginId,
    {
      id: session.seriesId,
      title: session.seriesTitle,
      coverUrl: session.coverUrl,
      authors: session.authors,
      readingDirection: comicReadingMode(),
      chapters: session.chapters,
    },
    prev,
    0,
  );
}

export function markWidePage(index: number): void {
  const cur = comicWideIndices();
  if (cur.has(index)) return;
  const next = new Set(cur);
  next.add(index);
  comicWideIndices.set(next);
}

export async function downloadChapterAsCbz(params: {
  pluginId: string;
  seriesId: string;
  seriesTitle: string;
  chapterId: string;
  chapterTitle: string;
  authors?: string[];
  readingDirection?: ComicReadingDirection;
}): Promise<void> {
  const key = comicChapterKey(params.pluginId, params.seriesId, params.chapterId);
  if (downloadingChapterId()) return;
  downloadingChapterId.set(key);
  try {
    const res = await api().pluginComicDownloadCbz(params);
    downloadedChapterIds.update((prev) => ({ ...prev, [key]: res.bookId }));
    notify(`已存入书架：${res.title}`);
    void reloadBooks().catch(() => {});
  } catch (err) {
    notify(`存为 CBZ 失败：${err instanceof Error ? err.message : String(err)}`, "error");
  } finally {
    downloadingChapterId.set(null);
  }
}

export async function runComicAiPageTranslate(): Promise<void> {
  const session = activeComicSession();
  if (!session || comicAiNote()?.loading) return;
  const translators = comicTranslatorPlugins();
  if (translators.length === 0) {
    comicAiNote.set({
      loading: false,
      text: "尚未安装翻译插件。可前往插件市场启用翻译源，用于将漫画标题、章节与对白译为中文。",
    });
    return;
  }
  const pageNum = comicPageIndex() + 1;
  const texts = [
    session.seriesTitle,
    session.chapterTitle,
  ].filter(Boolean);
  comicAiNote.set({ loading: true, text: `正在翻译第 ${pageNum} 页信息…` });
  try {
    const res = await api().pluginTranslateBatch({
      pluginId: translators[0].manifest.id,
      texts,
      to: "zh-CN",
    });
    const translated = Array.isArray(res?.translations) ? res.translations : [];
    const summary = translated.filter(Boolean).join(" · ") || session.chapterTitle;
    comicAiNote.set({
      loading: false,
      text: `第 ${pageNum} 页（${translators[0].manifest.name}）：${summary}`,
    });
  } catch (err) {
    comicAiNote.set({
      loading: false,
      text: "",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
