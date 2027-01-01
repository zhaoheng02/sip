/**
 * [INPUT]: PaperJournal 绘制热榜、列表与等待反馈。PaperLibrary 提供论文首页和短标题。pluginStore (pluginCatalogSessions, enabledCatalogPlugins, getInstalledPluginById, openPluginCatalog, openPluginSettings, loadPluginMarketplace), bookStore (books, reloadBooks, openBookReader, openBookshelf), appStore (activeChannel, sidebarVisible, notify, selectChannel, takeBrowseStep), pluginCatalogFormat, SipButton, SipChrome (SipIconButton), SipArt (SipSpinner), SipTooltip, Popup, Icons
 * [OUTPUT]: exports PluginCatalogView & CatalogFinder — full-canvas Obsidian-grade catalog workspace with declarative views (list/grid/bookshelf/gallery), cover rendering across all modes, tabs/hero/notice/filters/sort strips, clickable breadcrumbs, Back/Forward history, tag/unimported filtering, rich right detail inspector (gallery/rating/actions), and direct Import & Read flow into BookReader
 * [POS]: Full-width Studio view inside SipShell when activeChannel().mode === "plugin-catalog"
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { DailyCover, PaperList, PaperWait } from "./PaperJournal";
import { PaperLibrary, paperTopic } from "./PaperLibrary";
import { PAPER_CATALOG } from "./PluginArtwork";
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  Image,
  openUrl,
  Scroll,
  signal,
  Text,
  View,
  windowSize,
  type InputRef,
} from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import {
  activeChannel,
  notify,
  notifyFileSaved,
  selectChannel,
  sidebarVisible,
  takeBrowseStep,
} from "../store/appStore";
import {
  books,
  openBookReader,
  openBookshelf,
  reloadBooks,
} from "../store/bookStore";
import {
  createEmptyCatalogSession,
  enabledCatalogPlugins,
  getInstalledPluginById,
  getPluginCatalogSession,
  loadPluginMarketplace,
  openPluginCatalog,
  openPluginSettings,
  patchPluginCatalogSession,
  pluginDisplayName,
  pluginsLoaded,
  type PluginCatalogSession,
  type PluginCatalogTrailCrumb,
} from "../store/pluginStore";
import type {
  BookItem,
  InstalledPluginV2,
  PluginCatalogActionResult,
  PluginCatalogBreadcrumb,
  PluginCatalogFilterSpec,
  PluginCatalogHero,
  PluginCatalogItem,
  PluginCatalogLayout,
  PluginCatalogNotice,
  PluginCatalogPageAction,
  PluginCatalogSection,
  PluginCatalogSortOption,
  PluginCatalogTab,
  PluginCatalogVariant,
  PluginCatalogViewConfig,
} from "../types";
import { t } from "../utils/i18n";
import {
  coverBoxFor,
  findMatchingShelfBook,
  formatCopyableSummary,
  humanizeCatalogPath,
  mergeCatalogItemDetail,
  normalizeCatalogItem,
  resolveCatalogViewConfig,
  shortFolderLabel,
} from "../utils/pluginCatalogFormat";
import { sipButtonTransition, sipPressStyle } from "../utils/motion";
import { createHorizontalMenuScroll } from "../utils/horizontalMenuScroll";
import { SIP_ACCENT, SIP_LAYOUT } from "../utils/tokens";
import {
  AlertCircle,
  ArrowLeft,
  Blocks,
  BookMarked,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Ico,
  Info,
  LayoutGrid,
  LayoutList,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
  Star,
  X,
} from "./Icons";
import { Popup, popupAnchor, SipPopoverCard } from "./Popup";
import { SipSpinner } from "./SipArt";
import { SipButton } from "./SipButton";
import { SipIconButton } from "./SipChrome";
import { SipTooltip } from "./SipTooltip";

export interface CatalogFinder {
  focusSearch: () => void;
  cancel: () => boolean;
  stepItem: (delta: -1 | 1) => void;
}

function getRootPath(plugin: InstalledPluginV2 | null): string {
  const raw = plugin?.settings?.rootPath;
  return typeof raw === "string" && raw.trim() ? raw.trim() : "/";
}

function extractListPayload(data: Record<string, unknown> | undefined) {
  const rawItems = Array.isArray(data?.items) ? (data!.items as PluginCatalogItem[]) : [];
  const rawTitle = typeof data?.title === "string" ? data.title.trim() : "";
  const rawSubtitle = typeof data?.subtitle === "string" ? data.subtitle.trim() : "";
  const rawLayout = typeof data?.layout === "string" ? data.layout.trim() : undefined;
  const rawView =
    data?.view && typeof data.view === "object" && !Array.isArray(data.view)
      ? (data.view as PluginCatalogViewConfig)
      : undefined;
  const rawSearchPlaceholder =
    typeof data?.searchPlaceholder === "string" ? data.searchPlaceholder.trim() : undefined;
  const tabs: PluginCatalogTab[] = Array.isArray(data?.tabs)
    ? (data!.tabs as PluginCatalogTab[]).filter(
        (tb) => tb && typeof tb.label === "string" && tb.label.trim() && typeof tb.path === "string" && tb.path.trim(),
      )
    : [];
  const filters: PluginCatalogFilterSpec[] = Array.isArray(data?.filters)
    ? (data!.filters as PluginCatalogFilterSpec[]).filter(
        (f) => f && typeof f.key === "string" && f.key.trim() && Array.isArray(f.options) && f.options.length > 0,
      )
    : [];
  const sortOptions: PluginCatalogSortOption[] = Array.isArray(data?.sortOptions)
    ? (data!.sortOptions as PluginCatalogSortOption[]).filter(
        (s) => s && typeof s.value === "string" && typeof s.label === "string" && s.label.trim(),
      )
    : [];
  const hero: PluginCatalogHero | null =
    data?.hero && typeof data.hero === "object" && !Array.isArray(data.hero)
      ? (data.hero as PluginCatalogHero)
      : null;
  const notice: PluginCatalogNotice | null =
    data?.notice && typeof data.notice === "object" && !Array.isArray(data.notice) && typeof (data.notice as PluginCatalogNotice).text === "string" && (data.notice as PluginCatalogNotice).text.trim()
      ? (data.notice as PluginCatalogNotice)
      : null;
  const sections: PluginCatalogSection[] = Array.isArray(data?.sections)
    ? (data!.sections as PluginCatalogSection[]).filter(
        (sec) => sec && typeof sec.title === "string" && Array.isArray(sec.items) && sec.items.length > 0,
      )
    : [];
  const pageActions: PluginCatalogPageAction[] = Array.isArray(data?.pageActions)
    ? (data!.pageActions as PluginCatalogPageAction[]).filter(
        (act) => act && typeof act.label === "string" && act.label.trim() && typeof act.actionId === "string" && act.actionId.trim(),
      )
    : [];
  const hasMore = Boolean(data?.hasMore);
  const nextCursor =
    typeof data?.nextCursor === "string" && data.nextCursor.trim()
      ? data.nextCursor.trim()
      : null;
  const breadcrumbs: PluginCatalogBreadcrumb[] = Array.isArray(data?.breadcrumbs)
    ? (data!.breadcrumbs as PluginCatalogBreadcrumb[]).filter(
        (b) => b && typeof b.label === "string" && typeof b.path === "string",
      )
    : [];
  return {
    rawItems,
    rawTitle,
    rawSubtitle,
    rawLayout,
    rawView,
    rawSearchPlaceholder,
    tabs,
    sections,
    pageActions,
    filters,
    sortOptions,
    hero,
    notice,
    hasMore,
    nextCursor,
    breadcrumbs,
  };
}

function stableFiltersKey(filters?: Record<string, string>): string {
  if (!filters) return "";
  return Object.keys(filters)
    .sort()
    .map((k) => `${k}=${filters[k] ?? ""}`)
    .join("&");
}

function mergeDefaultFilters(
  specs: PluginCatalogFilterSpec[],
  current: Record<string, string>,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const spec of specs) {
    const existing = current[spec.key];
    if (existing !== undefined && spec.options.some((o) => o.value === existing)) {
      next[spec.key] = existing;
    } else if (spec.defaultValue !== undefined) {
      next[spec.key] = spec.defaultValue;
    } else if (spec.options[0]) {
      next[spec.key] = spec.options[0].value;
    }
  }
  return next;
}

function extractTopTags(items: PluginCatalogItem[], limit = 6): string[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const item of items) {
    if (item.isFolder) continue;
    const norm = normalizeCatalogItem(item);
    for (const tag of norm.tags) {
      const key = tag.toLowerCase();
      const prev = counts.get(key);
      if (prev) prev.count += 1;
      else counts.set(key, { label: tag, count: 1 });
    }
  }
  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map((x) => x.label);
}

function extractImportedBookId(res: Record<string, unknown> | undefined): string | null {
  const bookObj = res?.book as Record<string, unknown> | undefined;
  if (bookObj && typeof bookObj.id === "string" && bookObj.id.trim()) return bookObj.id.trim();
  if (typeof res?.bookId === "string" && res.bookId.trim()) return res.bookId.trim();
  if (typeof res?.id === "string" && res.id.trim()) return res.id.trim();
  return null;
}

export function PluginCatalogView(props: {
  onToggleNavigation?: () => void;
  register?: (finder: CatalogFinder | null) => void;
} = {}) {
  const loading = signal(false);
  const loadingMore = signal(false);
  const error = signal<string | null>(null);
  const importingId = signal<string | null>(null);
  const openingReaderId = signal<string | null>(null);
  const downloadingId = signal<string | null>(null);
  const downloadedId = signal<string | null>(null);
  const copiedId = signal<string | null>(null);
  const detailLoadingId = signal<string | null>(null);
  const detailRevision = signal(0);
  const selectedVariantId = signal<string | null>(null);
  const busyActionId = signal<string | null>(null);
  const switcherOpen = signal(false);
  const switcherAnchor = popupAnchor();
  let searchInputRef: InputRef | null = null;
  let reqSeq = 0;
  let detailSeq = 0;
  const pendingPaper = signal<{ path: string; label: string; since: number } | null>(null);
  let retryPaper: (() => void) | null = null;

  // 懒加载单条详情缓存（点击列表条目时触发 catalogDetail，避免 N+1 预拉）
  const detailCache = new Map<string, PluginCatalogItem>();
  const detailUnsupportedPlugins = new Set<string>();

  function stopWait() {
    ++reqSeq;
    pendingPaper.set(null);
    loading.set(false);
    loadingMore.set(false);
    error.set(null);
    retryPaper = null;
  }

  // 按插件 + 设置指纹 + 目录路径共享在途请求与内存缓存，切换秒开并支持后台静默更新。
  type CatalogRes = Awaited<ReturnType<typeof sipApi.listPluginCatalog>>;
  const catalogCache = new Map<string, { until: number; res: CatalogRes }>();
  const inflightCatalog = new Map<string, Promise<CatalogRes>>();
  let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function settingsSignature(p: InstalledPluginV2): string {
    const s = p.settings ?? {};
    return `${String(s.bilingualTitles ?? "")}|${String(s.maxResults ?? "")}|${String(s.defaultView ?? "")}`;
  }

  function cacheKeyFor(
    p: InstalledPluginV2,
    path: string,
    filters?: Record<string, string>,
    sort?: string,
  ): string {
    return `${p.manifest.id}::${settingsSignature(p)}::${path}::${stableFiltersKey(filters)}::${sort ?? ""}`;
  }

  function memoryTtlMs(pid: string, path: string): number {
    if (pid === PAPER_CATALOG && path === "hf:daily") return 300_000;
    if (pid === PAPER_CATALOG && path.startsWith("cat:")) return 900_000;
    return 3_600_000;
  }

  function requestCatalog(
    p: InstalledPluginV2,
    path: string,
    force = false,
    queryOpts?: { filters?: Record<string, string>; sort?: string },
  ): Promise<CatalogRes> {
    const key = cacheKeyFor(p, path, queryOpts?.filters, queryOpts?.sort);
    if (!force) {
      const existing = inflightCatalog.get(key);
      if (existing) return existing;
    }
    const wirePath = force && p.manifest.id === PAPER_CATALOG && path !== "/" && !path.includes("?")
      ? `${path}?refresh=1`
      : path;
    const task = sipApi.listPluginCatalog(p.manifest.id, wirePath, undefined, queryOpts);
    inflightCatalog.set(key, task);
    void task.then(
      (res) => {
        if (inflightCatalog.get(key) === task) inflightCatalog.delete(key);
        if (res.ok && extractListPayload(res.data).rawItems.length > 0) {
          catalogCache.set(key, { until: Date.now() + memoryTtlMs(p.manifest.id, path), res });
        }
      },
      () => {
        if (inflightCatalog.get(key) === task) inflightCatalog.delete(key);
      },
    );
    return task;
  }

  function applyCatalogResponse(
    targetPlugin: InstalledPluginV2,
    path: string,
    res: CatalogRes,
    opts?: {
      label?: string;
      trail?: PluginCatalogTrailCrumb[];
      preserveForward?: boolean;
      append?: boolean;
    },
  ) {
    const rPath = getRootPath(targetPlugin);
    const rLabel = pluginDisplayName(targetPlugin);
    const pid = targetPlugin.manifest.id;
    const append = Boolean(opts?.append);
    const parsed = extractListPayload(res.data);
    const isRoot = path === rPath || path === "/";
    const fallbackTitle = opts?.label || humanizeCatalogPath(path, rLabel);
    const hasCustomDisplayName =
      pluginDisplayName(targetPlugin) !== targetPlugin.manifest.name;
    const pageTitle =
      isRoot && hasCustomDisplayName
        ? rLabel
        : parsed.rawTitle || (isRoot ? rLabel : fallbackTitle);
    const hasMore = Boolean(parsed.hasMore || parsed.nextCursor);

    patchPluginCatalogSession(pid, rPath, rLabel, (prev) => {
      let nextTrail: PluginCatalogTrailCrumb[];
      if (!isRoot && parsed.breadcrumbs.length > 0) {
        nextTrail = parsed.breadcrumbs.map((b, i) => ({
          path: b.path,
          label: i === 0 ? rLabel : b.label,
        }));
      } else if (opts?.trail) {
        nextTrail = opts.trail;
      } else if (isRoot) {
        nextTrail = [{ path: rPath, label: rLabel }];
      } else {
        const existingIdx = prev.trail.findIndex((c) => c.path === path);
        if (existingIdx >= 0) {
          nextTrail = prev.trail.slice(0, existingIdx + 1);
        } else {
          nextTrail = [...prev.trail, { path, label: fallbackTitle }];
        }
      }

      const nextItems = append ? [...prev.items, ...parsed.rawItems] : parsed.rawItems;
      const nextRootFolders =
        !append && isRoot
          ? parsed.rawItems.filter((it) => it.isFolder)
          : prev.rootFolders;

      const resolvedView = resolveCatalogViewConfig(
        targetPlugin.manifest.catalog,
        parsed.rawView,
        parsed.rawLayout,
        parsed.rawSearchPlaceholder,
        nextItems,
      );
      const nextLayout: PluginCatalogLayout =
        !prev.layoutPinned && !append ? resolvedView.layout : prev.layoutMode;
      const nextTabs = parsed.tabs.length > 0 ? parsed.tabs : isRoot ? [] : prev.tabs;
      const nextFilters = append ? prev.filters : parsed.filters;
      const nextActiveFilters = append
        ? prev.activeFilters
        : mergeDefaultFilters(nextFilters, prev.activeFilters);
      const nextSortOptions = append ? prev.sortOptions : parsed.sortOptions;
      const nextActiveSort = append
        ? prev.activeSort
        : nextSortOptions.some((o) => o.value === prev.activeSort)
          ? prev.activeSort
          : nextSortOptions[0]?.value ?? "";

      const sectionItemIds = new Set<string>();
      for (const sec of parsed.sections) {
        for (const it of sec.items) {
          if (!it.isFolder) sectionItemIds.add(it.id);
        }
      }
      const nextSelectedId = append
        ? prev.selectedId
        : parsed.rawItems.some((it) => !it.isFolder && it.id === prev.selectedId) ||
            (prev.selectedId && sectionItemIds.has(prev.selectedId))
          ? prev.selectedId
          : null;

      return {
        ...prev,
        trail: nextTrail,
        forwardStack: opts?.preserveForward ? prev.forwardStack : append ? prev.forwardStack : [],
        rootFolders: nextRootFolders,
        items: nextItems,
        pageTitle,
        pageSubtitle: parsed.rawSubtitle || "",
        hasMore,
        nextCursor: parsed.nextCursor,
        searchActive: false,
        searchLabel: "",
        searchPage: 1,
        selectedId: nextSelectedId,
        activeTag: append ? prev.activeTag : "all",
        layoutMode: nextLayout,
        viewConfig: resolvedView,
        tabs: nextTabs,
        sections: append ? prev.sections : parsed.sections,
        pageActions: append ? prev.pageActions : parsed.pageActions,
        filters: nextFilters,
        activeFilters: nextActiveFilters,
        sortOptions: nextSortOptions,
        activeSort: nextActiveSort,
        hero: append ? prev.hero : parsed.hero,
        notice: append ? prev.notice : parsed.notice,
        loaded: true,
      };
    });
  }

  function schedulePaperPrefetch(targetPlugin: InstalledPluginV2, currentPath: string) {
    if (targetPlugin.manifest.id !== PAPER_CATALOG) return;
    if (currentPath !== "/" && currentPath !== "hf:daily") return;
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
    prefetchTimer = setTimeout(() => {
      prefetchTimer = null;
      if (disposed || channelPluginId() !== PAPER_CATALOG) return;
      const targets = ["curated:five-star", "curated:sections", "oa-field:17"];
      void (async () => {
        for (const tp of targets) {
          if (disposed || channelPluginId() !== PAPER_CATALOG) return;
          const k = cacheKeyFor(targetPlugin, tp);
          const hit = catalogCache.get(k);
          if (hit && hit.until > Date.now()) continue;
          try {
            await requestCatalog(targetPlugin, tp, false);
          } catch {
            // 静默预热失败不影响当前浏览
          }
        }
      })();
    }, 500);
  }

  let copiedTimer: ReturnType<typeof setTimeout> | null = null;
  let downloadedTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    disposed = true;
    ++reqSeq;
    if (copiedTimer) clearTimeout(copiedTimer);
    if (downloadedTimer) clearTimeout(downloadedTimer);
    if (prefetchTimer) clearTimeout(prefetchTimer);
  });

  const channelPluginId = computed(() => {
    const ch = activeChannel();
    return ch.mode === "plugin-catalog" ? ch.pluginId : "";
  });

  const channelRequestedPath = computed(() => {
    const ch = activeChannel();
    return ch.mode === "plugin-catalog" ? ch.path : undefined;
  });

  const plugin = computed<InstalledPluginV2 | null>(() => {
    const id = channelPluginId();
    return id ? getInstalledPluginById(id) : null;
  });

  const rootPath = computed(() => getRootPath(plugin()));
  const rootLabel = computed(() => (plugin() ? pluginDisplayName(plugin()!) : ""));

  const session = computed<PluginCatalogSession>(() => {
    const id = channelPluginId();
    if (!id) return createEmptyCatalogSession("/", "");
    return getPluginCatalogSession(id, rootPath(), rootLabel());
  });

  const currentCrumb = computed<PluginCatalogTrailCrumb>(() => {
    const tr = session().trail;
    return tr[tr.length - 1] ?? { path: rootPath(), label: rootLabel() };
  });

  const activeQuickKey = computed(() => {
    const pend = pendingPaper();
    if (pend) return pend.path;
    if (session().searchActive) return "";
    if (session().tabs.length > 0) {
      const curPath = currentCrumb().path;
      const hit = session().tabs.find((tb) => tb.path === curPath);
      return hit ? hit.path : "";
    }
    if (currentCrumb().path === rootPath()) return "__overview__";
    const match = session().rootFolders.find((folder) => {
      const fPath = folder.path || folder.id;
      return currentCrumb().path === fPath || session().trail.some((c) => c.path === fPath);
    });
    return match ? match.path || match.id : "";
  });
  const quickNavMenu = createHorizontalMenuScroll(() => activeQuickKey());

  const canGoBack = computed(() => !!pendingPaper() || session().trail.length > 1 || session().searchActive);
  const canGoForward = computed(() => session().forwardStack.length > 0);
  const paneWidth = signal(windowSize().width || 1240);
  const isWideForInspector = computed(() => paneWidth() >= 880);
  const paper = () => channelPluginId() === PAPER_CATALOG;

  const allSectionItems = computed<PluginCatalogItem[]>(() => {
    const out: PluginCatalogItem[] = [];
    for (const sec of session().sections) {
      for (const it of sec.items) out.push(it);
    }
    return out;
  });

  const normalizedMap = computed(() => {
    void detailRevision();
    const pid = channelPluginId();
    const m: Record<string, ReturnType<typeof normalizeCatalogItem>> = {};
    const combinedList = [...session().items, ...allSectionItems()];
    for (const rawItem of combinedList) {
      const item = detailCache.get(`${pid}::${rawItem.id}`) ?? rawItem;
      // 热榜把简介和作者合在 author 中。短句也应单独显示。
      const raw = item.author || "";
      const split = raw.lastIndexOf(" · ");
      const combined = paper() && currentCrumb().path === "hf:daily" && !session().searchActive &&
        !item.summary && !item.description && split > 0 && /[。！？.!?…]$/.test(raw.slice(0, split));
      m[item.id] = normalizeCatalogItem(combined
        ? { ...item, summary: raw.slice(0, split), author: raw.slice(split + 3) } : item);
    }
    return m;
  });

  const matchedBookMap = computed(() => {
    const m: Record<string, BookItem | null> = {};
    const shelf = books();
    const imported = session().importedBooks;
    for (const item of [...session().items, ...allSectionItems()]) {
      if (item.isFolder) continue;
      m[item.id] = findMatchingShelfBook(item, shelf, imported);
    }
    return m;
  });

  const allFolders = computed(() => session().items.filter((i) => i.isFolder));
  const allFileItems = computed(() => session().items.filter((i) => !i.isFolder));
  const paperHome = computed(() => paper() && !session().searchActive &&
    currentCrumb().path === rootPath() && allFileItems().length === 0 &&
    allFolders().some(folder => paperTopic(folder).source !== ""));
  const daily = () => paper() && !session().searchActive && currentCrumb().path === "hf:daily";
  const showDaily = () => pendingPaper() ? pendingPaper()?.path === "hf:daily" : daily();
  const keepDaily = () => daily() && pendingPaper()?.path === "hf:daily" && session().items.length > 0;
  const blocking = () => loading() && !keepDaily();
  const topTags = computed(() => extractTopTags(session().items, 6));

  const visibleFileItems = computed(() => {
    const tag = session().activeTag;
    const onlyUnimported = session().onlyUnimported;
    const norm = normalizedMap();
    const matched = matchedBookMap();
    return allFileItems().filter((item) => {
      if (onlyUnimported && matched[item.id]) return false;
      if (tag !== "all") {
        const tags = norm[item.id]?.tags ?? [];
        if (!tags.some((tg) => tg.toLowerCase() === tag.toLowerCase())) return false;
      }
      return true;
    });
  });

  const selectedItem = computed<PluginCatalogItem | null>(() => {
    void detailRevision();
    const sid = session().selectedId;
    if (!sid) return null;
    const base =
      allFileItems().find((i) => i.id === sid) ??
      allSectionItems().find((i) => !i.isFolder && i.id === sid) ??
      null;
    if (!base) return null;
    return detailCache.get(`${channelPluginId()}::${sid}`) ?? base;
  });

  const selectedIndex = computed(() => {
    const sid = session().selectedId;
    if (!sid) return -1;
    return visibleFileItems().findIndex((i) => i.id === sid);
  });

  const detailOpen = computed(() => selectedItem() !== null);
  const activeView = computed(() =>
    resolveCatalogViewConfig(
      plugin()?.manifest.catalog,
      session().viewConfig,
      undefined,
      session().viewConfig.searchPlaceholder,
      session().items,
    ),
  );
  const coverFitClass = computed(() =>
    activeView().coverFit === "contain" ? "object-contain" : "object-cover",
  );
  const searchHint = computed(
    () =>
      activeView().searchPlaceholder ||
      plugin()?.manifest.catalog?.searchPlaceholder ||
      t("plugins.catalog.searchPlaceholder"),
  );
  const primaryActionText = (item: PluginCatalogItem, norm: ReturnType<typeof normalizeCatalogItem>) =>
    norm.actionLabel || activeView().primaryActionLabel || t("plugins.catalog.importShort");

  function patchSession(updater: (prev: PluginCatalogSession) => PluginCatalogSession) {
    const id = channelPluginId();
    if (!id) return;
    patchPluginCatalogSession(id, rootPath(), rootLabel(), updater);
  }

  async function fetchDirectory(
    targetPlugin: InstalledPluginV2,
    path: string,
    opts?: {
      label?: string;
      trail?: PluginCatalogTrailCrumb[];
      preserveForward?: boolean;
      cursor?: string;
      force?: boolean;
      append?: boolean;
      filters?: Record<string, string>;
      sort?: string;
    },
  ) {
    const seq = ++reqSeq;
    const rPath = getRootPath(targetPlugin);
    const rLabel = pluginDisplayName(targetPlugin);
    const pid = targetPlugin.manifest.id;
    const append = Boolean(opts?.append && opts?.cursor);
    const queryOpts =
      opts?.filters !== undefined || opts?.sort !== undefined
        ? { filters: opts?.filters, sort: opts?.sort }
        : undefined;
    const key = cacheKeyFor(targetPlugin, path, queryOpts?.filters, queryOpts?.sort);

    // 命中内存缓存：0ms 瞬切无闪烁，若已过期则后台 SWR 静默刷新。
    if (!append && !opts?.cursor && !opts?.force) {
      const cached = catalogCache.get(key);
      if (cached) {
        retryPaper = null;
        pendingPaper.set(null);
        loading.set(false);
        loadingMore.set(false);
        error.set(null);
        applyCatalogResponse(targetPlugin, path, cached.res, opts);
        schedulePaperPrefetch(targetPlugin, path);
        if (cached.until <= Date.now()) {
          void requestCatalog(targetPlugin, path, false, queryOpts).then(
            (fresh) => {
              if (disposed || seq !== reqSeq || channelPluginId() !== pid) return;
              if (fresh.ok && extractListPayload(fresh.data).rawItems.length > 0) {
                applyCatalogResponse(targetPlugin, path, fresh, { ...opts, preserveForward: true });
              }
            },
            () => { /* 保留现有缓存 */ },
          );
        }
        return;
      }
    }

    retryPaper = null;
    pendingPaper.set(pid === PAPER_CATALOG && !append ? {
      path, since: Date.now(), label: path === "hf:daily" ? t("plugins.paperFetchDaily")
        : t("plugins.paperFetch", { title: opts?.label || rLabel }),
    } : null);
    if (append) loadingMore.set(true);
    else loading.set(true);
    error.set(null);

    try {
      const res = await (opts?.cursor
        ? sipApi.listPluginCatalog(pid, path, opts.cursor, queryOpts)
        : requestCatalog(targetPlugin, path, Boolean(opts?.force), queryOpts));
      if (seq !== reqSeq || channelPluginId() !== pid) return;
      applyCatalogResponse(targetPlugin, path, res, { ...opts, append });
      if (!append && !opts?.cursor) schedulePaperPrefetch(targetPlugin, path);
    } catch (e) {
      if (seq !== reqSeq || channelPluginId() !== pid) return;
      if (pid === PAPER_CATALOG) retryPaper = () => void fetchDirectory(targetPlugin, path, opts);
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === reqSeq) {
        pendingPaper.set(null);
        loading.set(false);
        loadingMore.set(false);
      }
    }
  }

  async function runSearch(
    rawQuery?: string,
    page = 1,
    append = false,
    overrideOpts?: { filters?: Record<string, string>; sort?: string },
  ) {
    const p = plugin();
    if (!p) return;
    const q = (rawQuery ?? session().query).trim();
    if (!q) {
      const cur = currentCrumb();
      await fetchDirectory(p, cur.path, { label: cur.label, preserveForward: true });
      return;
    }
    const seq = ++reqSeq;
    const pid = p.manifest.id;
    const rPath = getRootPath(p);
    const rLabel = p.manifest.name;
    const filters = overrideOpts?.filters ?? session().activeFilters;
    const sort = overrideOpts?.sort ?? (session().activeSort || undefined);
    retryPaper = null;
    pendingPaper.set(pid === PAPER_CATALOG && !append ? {
      path: "@search", since: Date.now(), label: t("plugins.paperQuery", { query: q }),
    } : null);
    if (append) loadingMore.set(true);
    else loading.set(true);
    error.set(null);
    patchSession((prev) => ({ ...prev, query: q }));
    try {
      const res = await sipApi.searchPluginCatalog(pid, q, page, { filters, sort });
      if (seq !== reqSeq || channelPluginId() !== pid) return;
      const parsed = extractListPayload(res.data);
      const hasMore = Boolean(parsed.hasMore || parsed.nextCursor);
      patchPluginCatalogSession(pid, rPath, rLabel, (prev) => {
        const nextItems = append ? [...prev.items, ...parsed.rawItems] : parsed.rawItems;
        const resolvedView = resolveCatalogViewConfig(
          p.manifest.catalog,
          parsed.rawView,
          parsed.rawLayout,
          parsed.rawSearchPlaceholder,
          nextItems,
        );
        const nextFilters = append ? prev.filters : parsed.filters.length > 0 ? parsed.filters : prev.filters;
        const nextSortOptions = append ? prev.sortOptions : parsed.sortOptions.length > 0 ? parsed.sortOptions : prev.sortOptions;
        return {
          ...prev,
          items: nextItems,
          pageTitle: parsed.rawTitle || t("plugins.catalog.searchResultTitle", { query: q }),
          pageSubtitle: parsed.rawSubtitle || "",
          hasMore,
          nextCursor: parsed.nextCursor,
          searchActive: true,
          searchLabel: q,
          searchPage: page,
          selectedId: append ? prev.selectedId : null,
          activeTag: append ? prev.activeTag : "all",
          layoutMode: !prev.layoutPinned && !append ? resolvedView.layout : prev.layoutMode,
          viewConfig: resolvedView,
          sections: append ? prev.sections : parsed.sections,
          pageActions: append ? prev.pageActions : parsed.pageActions,
          filters: nextFilters,
          activeFilters: append ? prev.activeFilters : mergeDefaultFilters(nextFilters, filters),
          sortOptions: nextSortOptions,
          activeSort: append ? prev.activeSort : sort || nextSortOptions[0]?.value || "",
          hero: append ? prev.hero : parsed.hero,
          notice: append ? prev.notice : parsed.notice,
          loaded: true,
        };
      });
    } catch (e) {
      if (seq !== reqSeq || channelPluginId() !== pid) return;
      if (pid === PAPER_CATALOG) retryPaper = () => void runSearch(q, page, append, overrideOpts);
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === reqSeq) {
        pendingPaper.set(null);
        loading.set(false);
        loadingMore.set(false);
      }
    }
  }

  function applyFilterChange(key: string, value: string) {
    const p = plugin();
    if (!p) return;
    const nextFilters = { ...session().activeFilters, [key]: value };
    const nextSort = session().activeSort || undefined;
    patchSession((prev) => ({ ...prev, activeFilters: nextFilters }));
    if (session().searchActive && session().searchLabel) {
      void runSearch(session().searchLabel, 1, false, { filters: nextFilters, sort: nextSort });
      return;
    }
    const cur = currentCrumb();
    void fetchDirectory(p, cur.path, {
      label: cur.label,
      trail: session().trail,
      preserveForward: true,
      force: true,
      filters: nextFilters,
      sort: nextSort,
    });
  }

  function applySortChange(value: string) {
    const p = plugin();
    if (!p) return;
    const nextFilters = session().activeFilters;
    patchSession((prev) => ({ ...prev, activeSort: value }));
    if (session().searchActive && session().searchLabel) {
      void runSearch(session().searchLabel, 1, false, { filters: nextFilters, sort: value });
      return;
    }
    const cur = currentCrumb();
    void fetchDirectory(p, cur.path, {
      label: cur.label,
      trail: session().trail,
      preserveForward: true,
      force: true,
      filters: nextFilters,
      sort: value,
    });
  }

  function jumpToTab(tab: PluginCatalogTab) {
    const p = plugin();
    if (!p) return;
    void fetchDirectory(p, tab.path, {
      label: tab.label,
      trail: tab.path === rootPath()
        ? [{ path: rootPath(), label: rootLabel() }]
        : [{ path: rootPath(), label: rootLabel() }, { path: tab.path, label: tab.label }],
    });
  }

  function enterFolder(item: PluginCatalogItem) {
    const p = plugin();
    if (!p) return;
    const nextPath = item.path || item.id;
    const label = normalizeCatalogItem(item).title;
    const curTrail = session().trail;
    const nextTrail =
      session().searchActive || nextPath === rootPath()
        ? [{ path: rootPath(), label: rootLabel() }, ...(nextPath === rootPath() ? [] : [{ path: nextPath, label }])]
        : [...curTrail, { path: nextPath, label }];
    void fetchDirectory(p, nextPath, { label, trail: nextTrail });
  }

  function jumpToRootFolder(item: PluginCatalogItem) {
    const p = plugin();
    if (!p) return;
    const nextPath = item.path || item.id;
    const label = normalizeCatalogItem(item).title;
    void fetchDirectory(p, nextPath, {
      label,
      trail: [
        { path: rootPath(), label: rootLabel() },
        { path: nextPath, label },
      ],
    });
  }

  function jumpToCrumb(index: number) {
    const p = plugin();
    if (!p) return;
    const tr = session().trail;
    if (index < 0 || index >= tr.length) return;
    const target = tr[index];
    const nextTrail = tr.slice(0, index + 1);
    const popped = tr.slice(index + 1).length > 0 ? [tr] : [];
    patchSession((prev) => ({
      ...prev,
      forwardStack: popped.length ? [...popped, ...prev.forwardStack] : prev.forwardStack,
    }));
    void fetchDirectory(p, target.path, {
      label: target.label,
      trail: nextTrail,
      preserveForward: true,
    });
  }

  function goBack() {
    if (pendingPaper()) return stopWait();
    const p = plugin();
    if (!p) {
      const prevPoint = takeBrowseStep("back");
      if (prevPoint) void selectChannel(prevPoint.channel, { restore: prevPoint });
      return;
    }
    const s = session();
    if (s.searchActive) {
      const cur = currentCrumb();
      void fetchDirectory(p, cur.path, {
        label: cur.label,
        trail: s.trail,
        preserveForward: true,
      });
      return;
    }
    if (s.trail.length <= 1) {
      const prevPoint = takeBrowseStep("back");
      if (prevPoint) void selectChannel(prevPoint.channel, { restore: prevPoint });
      return;
    }
    const nextTrail = s.trail.slice(0, -1);
    const target = nextTrail[nextTrail.length - 1];
    patchSession((prev) => ({
      ...prev,
      forwardStack: [prev.trail, ...prev.forwardStack.slice(0, 15)],
    }));
    void fetchDirectory(p, target.path, {
      label: target.label,
      trail: nextTrail,
      preserveForward: true,
    });
  }

  function goForward() {
    const p = plugin();
    if (!p) return;
    const stack = session().forwardStack;
    if (stack.length === 0) return;
    const [nextTrail, ...rest] = stack;
    const target = nextTrail[nextTrail.length - 1];
    patchSession((prev) => ({ ...prev, forwardStack: rest }));
    void fetchDirectory(p, target.path, {
      label: target.label,
      trail: nextTrail,
      preserveForward: true,
    });
  }

  function refreshCurrent() {
    const p = plugin();
    if (!p) return;
    if (session().searchActive && session().searchLabel) {
      void runSearch(session().searchLabel);
      return;
    }
    const cur = currentCrumb();
    void fetchDirectory(p, cur.path, {
      label: cur.label,
      trail: session().trail,
      preserveForward: true,
      force: true,
    });
  }

  function clearSearch() {
    patchSession((prev) => ({ ...prev, query: "" }));
    if (session().searchActive) {
      const p = plugin();
      if (!p) return;
      const cur = currentCrumb();
      void fetchDirectory(p, cur.path, {
        label: cur.label,
        trail: session().trail,
        preserveForward: true,
      });
    }
  }

  function loadMore() {
    const p = plugin();
    if (!p || loadingMore() || !session().hasMore) return;
    if (session().searchActive && session().searchLabel) {
      void runSearch(session().searchLabel, (session().searchPage || 1) + 1, true);
      return;
    }
    const cursor = session().nextCursor;
    if (!cursor) return;
    const cur = currentCrumb();
    void fetchDirectory(p, cur.path, {
      label: cur.label,
      trail: session().trail,
      preserveForward: true,
      cursor,
      append: true,
    });
  }

  async function importItem(item: PluginCatalogItem, openAfter: boolean, variant?: PluginCatalogVariant | null) {
    const p = plugin();
    if (!p || importingId() || openingReaderId()) return;
    if (openAfter) openingReaderId.set(item.id);
    else importingId.set(item.id);
    try {
      const importOpts = variant
        ? { format: variant.format, variantId: variant.id }
        : undefined;
      const res = await sipApi.importPluginCatalogItem(p.manifest.id, item.id, item.name, importOpts);
      const bookId = extractImportedBookId(res);
      if (bookId) {
        patchSession((prev) => ({
          ...prev,
          importedBooks: { ...prev.importedBooks, [item.id]: bookId },
        }));
      }
      await reloadBooks();
      if (openAfter && bookId) {
        await openBookReader(bookId);
        return;
      }
      const n = normalizeCatalogItem(item);
      notify(`已加入书架：${n.title}`);
      if (openAfter && !bookId) {
        const matched = findMatchingShelfBook(item, books(), session().importedBooks);
        if (matched) await openBookReader(matched.id);
      }
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
    } finally {
      importingId.set(null);
      openingReaderId.set(null);
    }
  }

  async function triggerCatalogAction(
    actionId: string,
    opts?: {
      item?: PluginCatalogItem;
      payload?: Record<string, unknown>;
      key?: string;
    },
  ) {
    const p = plugin();
    if (!p || !actionId || busyActionId()) return;
    const busyKey = opts?.key || actionId;
    busyActionId.set(busyKey);
    try {
      const res = await sipApi.runPluginCatalogAction(p.manifest.id, {
        actionId,
        itemId: opts?.item?.id,
        item: opts?.item,
        path: currentCrumb().path,
        payload: opts?.payload ?? {},
      });
      const out = (res.data ?? {}) as PluginCatalogActionResult;
      if (out.message || out.toast) {
        notify(String(out.message || out.toast), out.ok === false ? "error" : undefined);
      }
      if (out.copyText) {
        await Clipboard.writeText(out.copyText).catch(() => {});
        if (!out.message && !out.toast) notify(t("plugins.catalog.copied"));
      }
      if (out.patchItem) {
        const targetId = out.patchItem.id || opts?.item?.id;
        if (targetId) {
          const cacheKey = `${p.manifest.id}::${targetId}`;
          const prevCached = detailCache.get(cacheKey);
          const baseItem =
            prevCached ??
            opts?.item ??
            allFileItems().find((i) => i.id === targetId) ??
            allSectionItems().find((i) => i.id === targetId);
          if (baseItem) {
            detailCache.set(cacheKey, mergeCatalogItemDetail(baseItem, out.patchItem as Record<string, unknown>));
            detailRevision.update((v) => v + 1);
          }
          patchSession((prev) => ({
            ...prev,
            items: prev.items.map((it) =>
              it.id === targetId ? mergeCatalogItemDetail(it, out.patchItem as Record<string, unknown>) : it,
            ),
            sections: prev.sections.map((sec) => ({
              ...sec,
              items: sec.items.map((it) =>
                it.id === targetId ? mergeCatalogItemDetail(it, out.patchItem as Record<string, unknown>) : it,
              ),
            })),
          }));
        }
      }
      if (out.notice !== undefined) {
        patchSession((prev) => ({ ...prev, notice: out.notice ?? null }));
      }
      if (out.hero !== undefined) {
        patchSession((prev) => ({ ...prev, hero: out.hero ?? null }));
      }
      if (out.openUrl) {
        void openUrl(out.openUrl);
      }
      if (out.searchQuery && out.searchQuery.trim()) {
        await runSearch(out.searchQuery.trim());
        return;
      }
      if (out.navigatePath && out.navigatePath.trim()) {
        await fetchDirectory(p, out.navigatePath.trim(), {
          trail: [{ path: rootPath(), label: rootLabel() }, { path: out.navigatePath.trim(), label: out.navigatePath.trim() }],
          force: true,
        });
        return;
      }
      if (out.refresh) {
        catalogCache.clear();
        refreshCurrent();
      }
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
    } finally {
      if (busyActionId() === busyKey) busyActionId.set(null);
    }
  }

  function buildSuggestedFilename(title: string, ext: string): string {
    const cleanExt = ext.trim().replace(/^\./, "").toLowerCase() || "pdf";
    const safe = (title || "Sip-Paper")
      .replace(/[\/\\:*?"<>|]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80)
      .replace(/\.+$/, "");
    const suffix = `.${cleanExt}`;
    const stem = safe.toLowerCase().endsWith(suffix)
      ? safe.slice(0, -suffix.length).trim()
      : safe;
    return `${stem || "Sip-Paper"}${suffix}`;
  }

  async function downloadItem(item: PluginCatalogItem, variant?: PluginCatalogVariant | null) {
    const p = plugin();
    if (!p || downloadingId()) return;
    const n = normalizeCatalogItem(item);
    const ext = (variant?.format || item.format || n.formatLabel || "pdf").toLowerCase().replace(/^\./, "");
    const defaultName = buildSuggestedFilename(n.title || item.name, ext);
    let picked: { path: string | null };
    try {
      picked = await sipApi.pickSaveFile({
        prompt: t("plugins.catalog.downloadPaperPrompt"),
        defaultName,
      });
    } catch (e) {
      notify(t("plugins.catalog.downloadFailed", { error: String(e).replace(/^Error:\s*/i, "") }), "error");
      return;
    }
    if (!picked?.path) return;
    downloadingId.set(item.id);
    try {
      const existing = findMatchingShelfBook(item, books(), session().importedBooks);
      let res: { ok: boolean; path: string; bytes: number } | null = null;
      if (existing && (existing.filePath || existing.remotePath)) {
        try {
          res = await sipApi.saveBookAs(existing.id, picked.path);
        } catch {
          res = null;
        }
      }
      if (!res) {
        res = await sipApi.downloadPluginCatalogItem(p.manifest.id, item.id, item.name, {
          format: variant?.format,
          variantId: variant?.id,
          targetPath: picked.path,
        });
      }
      downloadedId.set(item.id);
      if (downloadedTimer) clearTimeout(downloadedTimer);
      downloadedTimer = setTimeout(() => {
        if (downloadedId() === item.id) downloadedId.set(null);
      }, 2000);
      notifyFileSaved(t("plugins.catalog.paperSaved", { path: res.path }), res.path);
    } catch (e) {
      notify(t("plugins.catalog.downloadFailed", { error: String(e).replace(/^Error:\s*/i, "") }), "error");
    } finally {
      if (downloadingId() === item.id) downloadingId.set(null);
    }
  }

  function copySummary(item: PluginCatalogItem) {
    const p = plugin();
    if (!p) return;
    const text = formatCopyableSummary(item, p.manifest.name);
    void Clipboard.writeText(text)
      .then(() => {
        copiedId.set(item.id);
        if (copiedTimer) clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => copiedId.set(null), 1800);
        notify(t("plugins.catalog.copied"));
      })
      .catch(() => {});
  }

  function stepItem(delta: -1 | 1) {
    const list = visibleFileItems();
    if (list.length === 0) return;
    const idx = selectedIndex();
    if (idx === -1) {
      patchSession((prev) => ({ ...prev, selectedId: list[delta > 0 ? 0 : list.length - 1].id }));
      return;
    }
    const nextIdx = Math.max(0, Math.min(list.length - 1, idx + delta));
    patchSession((prev) => ({ ...prev, selectedId: list[nextIdx].id }));
  }

  // Register Finder for global Mod+F / Esc / J / K bindings in SipShell.
  props.register?.({
    focusSearch: () => searchInputRef?.focus(),
    cancel: () => {
      if (pendingPaper()) { stopWait(); return true; }
      if (selectedItem()) {
        patchSession((prev) => ({ ...prev, selectedId: null }));
        return true;
      }
      if (session().searchActive || session().query) {
        clearSearch();
        return true;
      }
      if (session().trail.length > 1) {
        goBack();
        return true;
      }
      return false;
    },
    stepItem,
  });
  cleanup(() => props.register?.(null));

  // Ensure plugins are hydrated when opened directly.
  effect(() => {
    if (!pluginsLoaded()) {
      void loadPluginMarketplace();
    }
  });

  // Load initial directory or requested path when switching catalog plugin.
  let lastLoadedKey = "";
  effect(() => {
    const p = plugin();
    if (!p) return;
    const reqPath = channelRequestedPath();
    const key = `${p.manifest.id}::${reqPath ?? ""}`;
    if (key === lastLoadedKey) return;
    if (lastLoadedKey) stopWait();
    lastLoadedKey = key;
    const s = getPluginCatalogSession(p.manifest.id, getRootPath(p), p.manifest.name);
    if (reqPath && reqPath !== s.trail[s.trail.length - 1]?.path) {
      void fetchDirectory(p, reqPath, {
        label: humanizeCatalogPath(reqPath, p.manifest.name),
      });
    } else if (!s.loaded) {
      void fetchDirectory(p, getRootPath(p), {
        label: p.manifest.name,
        trail: [{ path: getRootPath(p), label: p.manifest.name }],
      });
    }
  });

  // On-demand lazy catalogDetail fetch when the user clicks an item.
  effect(() => {
    const pid = channelPluginId();
    const sid = session().selectedId;
    selectedVariantId.set(null);
    if (!pid || !sid || detailUnsupportedPlugins.has(pid)) {
      detailLoadingId.set(null);
      return;
    }
    const cacheKey = `${pid}::${sid}`;
    if (detailCache.has(cacheKey)) {
      detailLoadingId.set(null);
      return;
    }
    const base =
      allFileItems().find((i) => i.id === sid) ??
      allSectionItems().find((i) => !i.isFolder && i.id === sid) ??
      null;
    if (!base) return;
    const seq = ++detailSeq;
    detailLoadingId.set(sid);
    void sipApi
      .getPluginCatalogDetail(pid, sid, base as unknown as Record<string, unknown>)
      .then((res) => {
        if (disposed || seq !== detailSeq || channelPluginId() !== pid) return;
        const data = (res.data ?? {}) as Record<string, unknown>;
        if (data.supported === false) {
          detailUnsupportedPlugins.add(pid);
          return;
        }
        detailCache.set(cacheKey, mergeCatalogItemDetail(base, data));
        detailRevision.update((v) => v + 1);
      })
      .catch(() => {
        // 详情按需加载失败不阻塞右侧面板，保留列表已有信息
      })
      .finally(() => {
        if (seq === detailSeq) detailLoadingId.set(null);
      });
  });

  function renderDetailPane(item: PluginCatalogItem, overlay: boolean) {
    const n = () => normalizedMap()[item.id] ?? normalizeCatalogItem(item);
    const matched = () => matchedBookMap()[item.id] ?? null;
    const isImporting = () => importingId() === item.id;
    const isOpening = () => openingReaderId() === item.id;
    const isCopied = () => copiedId() === item.id;
    const isDownloading = () => downloadingId() === item.id;
    const isDownloaded = () => downloadedId() === item.id;
    const isDetailLoading = () => detailLoadingId() === item.id;
    const activeVariant = () => {
      const list = n().variants;
      if (list.length === 0) return null;
      const vid = selectedVariantId();
      return list.find((v) => v.id === vid) ?? list[0];
    };
    const total = () => visibleFileItems().length;
    const idx = () => selectedIndex();

    return (
      <View
        testID="catalog-detail-pane"
        class={
          overlay
            ? "absolute inset-0 bg-background flex-col z-20"
            : "border-l border-border bg-card/45 flex-col shrink-0"
        }
        style={overlay ? undefined : { width: paneWidth() >= 1160 ? 428 : 378 }}
      >
        {/* Inspector Top Bar */}
        <View class="px-4 py-2.5 border-b border-border flex-row items-center justify-between gap-2 shrink-0">
          <View class="flex-row items-center gap-1.5">
            <If when={idx() >= 0 && total() > 0}>
              <Text class="text-[12px] text-muted-foreground tabular-nums mr-1">
                {t("plugins.catalog.itemIndex", { current: idx() + 1, total: total() })}
              </Text>
            </If>
            <SipIconButton
              icon={ChevronUp}
              tooltip={t("plugins.catalog.prevItem")}
              disabled={() => idx() <= 0}
              onPress={() => stepItem(-1)}
            />
            <SipIconButton
              icon={ChevronDown}
              tooltip={t("plugins.catalog.nextItem")}
              disabled={() => idx() === -1 || idx() >= total() - 1}
              onPress={() => stepItem(1)}
            />
          </View>
          <SipIconButton
            testID="catalog-detail-close"
            icon={X}
            tooltip={t("plugins.settings.close")}
            onPress={() => patchSession((prev) => ({ ...prev, selectedId: null }))}
          />
        </View>

        {/* Inspector Body */}
        <Scroll class="flex-1 min-h-0">
          <View class="px-5 py-4 gap-4">
            <If when={Boolean(n().coverUrl)}>
              <View class="rounded-xl overflow-hidden border border-border bg-muted items-center justify-center">
                <Image
                  src={n().coverUrl}
                  style={{ width: "100%", height: coverBoxFor(activeView().coverAspect, "detail").height }}
                  class="object-contain"
                />
              </View>
            </If>

            <If when={isDetailLoading()}>
              <View class="flex-row items-center gap-2 px-3 py-2 rounded-lg bg-muted/60">
                <SipSpinner size={12} />
                <Text class="text-[12px] text-muted-foreground">
                  {t("plugins.catalog.loadingDetail")}
                </Text>
              </View>
            </If>

            <If when={n().detailNotice !== null}>
              <View
                class={`flex-row items-center gap-2 rounded-lg px-3 py-2 border ${
                  n().detailNotice?.tone === "warning"
                    ? "bg-amber-500/10 border-amber-500/25"
                    : "bg-accent/55 border-border/60"
                }`}
              >
                <Ico icon={Info} size={13} class="text-muted-foreground shrink-0" />
                <Text class="text-[12px] leading-[18px] text-foreground/85 flex-1 min-w-0">
                  {n().detailNotice?.text}
                </Text>
              </View>
            </If>

            {/* Status & Badges Row */}
            <View class="flex-row items-center flex-wrap gap-1.5">
              <If when={Boolean(n().formatLabel)}>
                <View class="px-2 py-0.5 rounded-md bg-muted">
                  <Text class="text-[11px] font-medium text-foreground/80">{n().formatLabel}</Text>
                </View>
              </If>
              <If when={Boolean(n().badge)}>
                <View class="px-2 py-0.5 rounded-md bg-sip-dot/12">
                  <Text class={`text-[11px] font-semibold ${SIP_ACCENT.text}`}>{n().badge}</Text>
                </View>
              </If>
              <If when={Boolean(n().rating)}>
                <View class="flex-row items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/12">
                  <Ico icon={Star} size={11} class="text-amber-600 dark:text-amber-400" />
                  <Text class="text-[11px] font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                    {n().rating}
                  </Text>
                </View>
              </If>
              <If when={Boolean(n().stats)}>
                <View class="px-2 py-0.5 rounded-md bg-muted">
                  <Text class="text-[11px] text-muted-foreground tabular-nums">{n().stats}</Text>
                </View>
              </If>
              <If when={Boolean(n().publishedAt)}>
                <View class="px-2 py-0.5 rounded-md bg-muted">
                  <Text class="text-[11px] text-muted-foreground tabular-nums">{n().publishedAt}</Text>
                </View>
              </If>
              <If when={Boolean(matched())}>
                <View class="flex-row items-center gap-1 px-2 py-0.5 rounded-md bg-blue-500/12">
                  <Ico icon={Check} size={11} class="text-blue-600 dark:text-blue-400" />
                  <Text class="text-[11px] font-medium text-blue-700 dark:text-blue-300">
                    {t("plugins.catalog.inShelfBadge")}
                  </Text>
                </View>
              </If>
            </View>

            {/* Full Untruncated Title & Subtitle */}
            <View class="gap-1.5">
              <Text
                class="text-[17px] font-semibold leading-[25px] text-foreground"
              >
                {n().title}
              </Text>
              <If when={Boolean(n().subtitle)}>
                <Text
                  class="text-[13px] leading-[20px] text-muted-foreground"
                >
                  {n().subtitle}
                </Text>
              </If>
            </View>

            {/* Authors */}
            <If when={Boolean(n().authors)}>
              <Text class="text-[12.5px] leading-[19px] text-foreground/75">
                {n().authors}
              </Text>
            </If>

            {/* Tags */}
            <If when={n().tags.length > 0}>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={n().tags}>
                  {(tag) => (
                    <View class="px-2 py-0.5 rounded-full bg-accent/65 border border-border/50">
                      <Text class="text-[11px] text-foreground/75">{tag()}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            {/* Recommendation Reason Card (Soft rounded surface, ZERO left vertical bar) */}
            <If when={Boolean(n().reason)}>
              <View class="rounded-xl bg-accent/55 border border-border/60 p-3.5 gap-1.5">
                <Text class="text-[11.5px] font-semibold text-foreground/80">
                  {t("plugins.catalog.reasonLabel")}
                </Text>
                <Text
                  class="text-[13px] leading-[22px] text-foreground/90"
                >
                  {n().reason}
                </Text>
              </View>
            </If>

            {/* Full Summary / Abstract */}
            <If when={Boolean(n().summary)}>
              <View class="gap-1.5">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-[11.5px] font-semibold text-muted-foreground">
                    {t("plugins.catalog.summaryLabel")}
                  </Text>
                  <If when={paper()}>
                    <SipIconButton
                      testID="catalog-detail-copy-summary-icon"
                      icon={isCopied() ? Check : Copy}
                      size="sm"
                      tooltip={() => (isCopied() ? t("plugins.catalog.copied") : t("plugins.catalog.copySummary"))}
                      onPress={() => copySummary(item)}
                    />
                  </If>
                </View>
                <Text
                  class="text-[13px] leading-[23px] text-foreground/90"
                >
                  {n().summary}
                </Text>
              </View>
            </If>

            {/* Detail Preview Gallery */}
            <If when={n().gallery.length > 0}>
              <View class="gap-1.5">
                <Text class="text-[11.5px] font-semibold text-muted-foreground">
                  {t("plugins.catalog.galleryLabel")}
                </Text>
                <Scroll horizontal={true} fadingEdgeLength={16}>
                  <View class="flex-row gap-2.5 pb-1">
                    <Each of={n().gallery}>
                      {(img) => (
                        <View class="gap-1 shrink-0" style={{ width: 160 }}>
                          <View class="rounded-lg overflow-hidden border border-border bg-muted" style={{ width: 160, height: 108 }}>
                            <Image
                              src={img().url}
                              style={{ width: 160, height: 108 }}
                              class="object-cover"
                            />
                          </View>
                          <If when={Boolean(img().caption)}>
                            <Text class="text-[11px] text-muted-foreground line-clamp-1">
                              {img().caption}
                            </Text>
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>
                </Scroll>
              </View>
            </If>

            {/* Structured Metadata */}
            <If when={n().meta.length > 0}>
              <View class="gap-1.5">
                <Text class="text-[11.5px] font-semibold text-muted-foreground">
                  {t("plugins.catalog.metaLabel")}
                </Text>
                <View class="rounded-xl border border-border/70 bg-background/60 p-3 gap-2">
                  <Each of={n().meta}>
                    {(field) => (
                      <View class="flex-row items-start justify-between gap-3">
                        <Text class="text-[12px] text-muted-foreground shrink-0">
                          {field().label}
                        </Text>
                        <Text
                          class="text-[12px] text-foreground/85 text-right flex-1 min-w-0"
                        >
                          {field().value}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              </View>
            </If>
          </View>
        </Scroll>

        {/* Sticky Inspector Action Footer */}
        <View class="px-5 py-3.5 border-t border-border bg-background/95 gap-2 shrink-0">
          <If when={!matched() && n().variants.length > 1}>
            <View class="flex-row items-center flex-wrap gap-1.5 pb-1">
              <Text class="text-[11px] text-muted-foreground mr-1">
                {t("plugins.catalog.formatsLabel")}
              </Text>
              <Each of={n().variants}>
                {(v) => {
                  const active = () => activeVariant()?.id === v().id;
                  return (
                    <View
                      role="button"
                      onPress={() => selectedVariantId.set(v().id)}
                      style={{ cursor: "pointer", borderCurve: "continuous" }}
                      class={`px-2 py-0.5 rounded-md border ${
                        active()
                          ? "bg-foreground border-foreground"
                          : "bg-muted/50 border-border hover:bg-accent"
                      }`}
                    >
                      <Text
                        class={`text-[11px] font-medium ${
                          active() ? "text-background" : "text-foreground/85"
                        }`}
                      >
                        {v().size ? `${v().label} · ${v().size}` : v().label}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
          <If
            when={Boolean(matched())}
            else={
              <If when={item.supported !== false}>
                <View
                  testID="catalog-detail-import-read"
                  role="button"
                  onPress={() => {
                    if (!isOpening() && !isImporting()) void importItem(item, true, activeVariant());
                  }}
                  activeStyle={sipPressStyle(isOpening() || isImporting(), 0.985)}
                  style={{
                    cursor: isOpening() || isImporting() ? "default" : "pointer",
                    borderCurve: "continuous",
                    ...sipButtonTransition(),
                  }}
                  class={`flex-row items-center justify-center gap-2 rounded-xl px-4 py-2.5 bg-foreground text-background hover:opacity-90 ${
                    isOpening() || isImporting() ? "opacity-75" : ""
                  }`}
                >
                  <If
                    when={isOpening()}
                    else={<Ico icon={BookOpen} size={14} class="text-background" />}
                  >
                    <SipSpinner size={13} color="#FFFFFF" />
                  </If>
                  <Text class="text-[13px] font-medium text-background">
                    {isOpening()
                      ? t("plugins.catalog.importingAndOpen")
                      : t("plugins.catalog.importAndRead")}
                  </Text>
                </View>
              </If>
            }
          >
            <View
              testID="catalog-detail-open-reader"
              role="button"
              onPress={() => {
                const bk = matched();
                if (bk) void openBookReader(bk.id);
              }}
              activeStyle={sipPressStyle(false, 0.985)}
              style={{
                cursor: "pointer",
                borderCurve: "continuous",
                ...sipButtonTransition(),
              }}
              class="flex-row items-center justify-center gap-2 rounded-xl px-4 py-2.5 bg-foreground hover:opacity-90"
            >
              <Ico icon={BookOpen} size={14} class="text-background" />
              <Text class="text-[13px] font-medium text-background">
                {t("plugins.catalog.readNow")}
              </Text>
            </View>
          </If>

          <View class="flex-row items-center gap-2 flex-wrap">
            <If
              when={Boolean(matched())}
              else={
                <If when={item.supported !== false}>
                  <SipButton
                    testID="catalog-detail-import-only"
                    variant="secondary"
                    size="sm"
                    icon={Download}
                    loading={isImporting}
                    disabled={() => isOpening() || isImporting()}
                    label={n().actionLabel || activeView().primaryActionLabel || t("plugins.catalog.addToShelfOnly")}
                    onPress={() => void importItem(item, false, activeVariant())}
                  />
                </If>
              }
            >
              <SipButton
                variant="secondary"
                size="sm"
                icon={FolderOpen}
                label={t("plugins.catalog.openInShelf")}
                onPress={() => openBookshelf("all")}
              />
            </If>
            <If when={Boolean(n().webUrl)}>
              <SipButton
                variant="ghost"
                size="sm"
                icon={ExternalLink}
                label={t("plugins.catalog.openWeb")}
                onPress={() => void openUrl(n().webUrl)}
              />
            </If>
            <If
              when={paper() && item.supported !== false}
              else={
                <SipButton
                  variant="ghost"
                  size="sm"
                  icon={isCopied() ? Check : Copy}
                  label={() => (isCopied() ? t("plugins.catalog.copied") : t("plugins.catalog.copySummary"))}
                  onPress={() => copySummary(item)}
                />
              }
            >
              <SipButton
                testID="catalog-detail-download-paper"
                variant="ghost"
                size="sm"
                icon={isDownloaded() ? Check : Download}
                loading={isDownloading}
                disabled={isDownloading}
                label={() =>
                  isDownloading()
                    ? t("plugins.catalog.downloadingPaper")
                    : isDownloaded()
                      ? t("plugins.catalog.paperDownloaded")
                      : t("plugins.catalog.downloadPaper")
                }
                onPress={() => void downloadItem(item, activeVariant())}
              />
            </If>
            <Each of={n().actions}>
              {(act) => {
                const actionBusyKey = () => `item:${item.id}:${act().id || act().actionId || act().label}`;
                return (
                  <SipButton
                    variant="ghost"
                    size="sm"
                    loading={() => Boolean(act().actionId) && busyActionId() === actionBusyKey()}
                    disabled={() => Boolean(act().actionId) && busyActionId() !== null}
                    icon={act().webUrl ? ExternalLink : act().copyText ? Copy : RefreshCw}
                    label={act().label}
                    onPress={() => {
                      const a = act();
                      if (a.actionId) {
                        void triggerCatalogAction(a.actionId, {
                          item,
                          payload: a.payload,
                          key: actionBusyKey(),
                        });
                      } else if (a.webUrl) {
                        void openUrl(a.webUrl);
                      } else if (a.copyText) {
                        void Clipboard.writeText(a.copyText)
                          .then(() => notify(t("plugins.catalog.copied")))
                          .catch(() => {});
                      }
                    }}
                  />
                );
              }}
            </Each>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View testID="plugin-catalog-view" onLayout={e => paneWidth.set(e.bounds.size.width)} class="flex-1 min-w-0 h-full flex-col bg-background">
      {/* Top Unified Workspace Header */}
      <View
        desktop={{ windowDrag: true }}
        class="flex-row items-center justify-between gap-3 border-b border-border pr-4 shrink-0"
        style={{
          height: SIP_LAYOUT.TOP_BAR_H,
          paddingLeft: sidebarVisible() ? 14 : SIP_LAYOUT.TRAFFIC_LIGHT_SAFE_LEFT,
        }}
      >
        {/* Left: Navigation & Clickable Breadcrumbs */}
        <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
          <If when={!sidebarVisible() && Boolean(props.onToggleNavigation)}>
            <SipIconButton
              icon={PanelLeftOpen}
              tooltip="展开侧栏"
              onPress={() => props.onToggleNavigation?.()}
            />
          </If>
          <SipIconButton
            testID="catalog-back-btn"
            icon={ChevronLeft}
            tooltip={t("plugins.catalog.back")}
            disabled={() => !canGoBack()}
            onPress={goBack}
          />
          <SipIconButton
            testID="catalog-forward-btn"
            icon={ChevronRight}
            tooltip={t("plugins.catalog.forward")}
            disabled={() => !canGoForward()}
            onPress={goForward}
          />

          <View class="flex-row items-center gap-1 ml-1 flex-1 min-w-0 overflow-hidden">
            <Each of={paper() && paneWidth() < 800 ? session().trail.slice(0, 1) : session().trail}>
              {(crumb, index) => {
                const isLast = () => index() === session().trail.length - 1 && !session().searchActive;
                return (
                  <View class="flex-row items-center gap-1 min-w-0" style={{ flexShrink: paper() || isLast() ? 1 : 0 }}>
                    <If when={index() > 0}>
                      <Ico icon={ChevronRight} size={13} class="text-muted-foreground/60 shrink-0" />
                    </If>
                    <View
                      testID={`catalog-crumb-${index()}`}
                      role="button"
                      onPress={() => {
                        if (!isLast()) jumpToCrumb(index());
                      }}
                      style={{ cursor: isLast() ? "default" : "pointer", borderCurve: "continuous" }}
                      class={`px-1.5 py-1 rounded-md min-w-0 shrink ${
                        isLast() ? "" : "hover:bg-accent active:opacity-75"
                      }`}
                    >
                      <Text
                        class={`text-[13px] line-clamp-1 ${
                          isLast()
                            ? "font-semibold text-foreground"
                            : "font-medium text-muted-foreground"
                        }`}
                      >
                        {index() === 0 ? rootLabel() : paper() && crumb().path === "hf:daily" ? "Hugging Face" : crumb().label || rootLabel()}
                      </Text>
                    </View>
                  </View>
                );
              }}
            </Each>
            <If when={session().searchActive}>
              <Ico icon={ChevronRight} size={13} class="text-muted-foreground/60 shrink-0" />
              <Text class="text-[13px] font-semibold text-foreground line-clamp-1 px-1">
                {t("plugins.catalog.searchResultShort", { query: session().searchLabel })}
              </Text>
            </If>
          </View>
        </View>

        {/* Right: Switcher, Search, Refresh, Settings, Market */}
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={enabledCatalogPlugins().length > 1}>
            <View ref={switcherAnchor.ref}>
              <SipButton
                variant="ghost"
                size="sm"
                icon={ChevronDown}
                label={t("plugins.catalog.switchPlugin")}
                onPress={() => switcherOpen.update((v) => !v)}
              />
            </View>
            <If when={switcherOpen()}>
              <Popup anchor={switcherAnchor} align="end" close={() => switcherOpen.set(false)}>
                <SipPopoverCard class="p-1.5 gap-0.5" style={{ minWidth: 220 }}>
                  <Each of={enabledCatalogPlugins()}>
                    {(p) => {
                      const active = () => p().manifest.id === channelPluginId();
                      return (
                        <View
                          role="button"
                          onPress={() => {
                            switcherOpen.set(false);
                            openPluginCatalog(p());
                          }}
                          style={{ cursor: "pointer", borderCurve: "continuous" }}
                          class={`flex-row items-center justify-between gap-2 px-2.5 py-2 rounded-lg ${
                            active() ? "bg-accent" : "hover:bg-accent/55"
                          }`}
                        >
                          <Text class="text-[12.5px] font-medium text-foreground line-clamp-1 flex-1">
                            {p().manifest.name}
                          </Text>
                          <If when={active()}>
                            <Ico icon={Check} size={13} class={SIP_ACCENT.icon} />
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </SipPopoverCard>
              </Popup>
            </If>
          </If>

          <If when={Boolean(plugin())}>
            <If when={!paperHome()}>
            <View class="flex-row items-center gap-1 rounded-lg border border-border bg-muted/45 px-2.5 h-[30px]" style={{ width: paneWidth() < 760 ? 140 : 220 }}>
              <Ico icon={Search} size={13} class="text-muted-foreground shrink-0" />
              <Input
                ref={(r) => {
                  searchInputRef = r;
                }}
                testID="catalog-search-input"
                value={session().query}
                onChange={(e) => patchSession((prev) => ({ ...prev, query: e.value }))}
                onSubmit={() => void runSearch()}
                placeholder={searchHint()}
                class="flex-1 min-w-0 text-[12.5px] text-foreground bg-transparent"
              />
              <If when={Boolean(session().query) || session().searchActive}>
                <View
                  role="button"
                  onPress={clearSearch}
                  tooltip={<SipTooltip label={t("plugins.catalog.clearSearch")} placement="bottom" />}
                  style={{ cursor: "pointer" }}
                  class="p-0.5 rounded hover:bg-accent"
                >
                  <Ico icon={X} size={12} class="text-muted-foreground" />
                </View>
              </If>
            </View>
            <SipButton
              testID="catalog-search-btn"
              variant="secondary"
              size="sm"
              loading={() => loading() && session().searchActive}
              label={t("plugins.catalog.search")}
              onPress={() => void runSearch()}
            />
            </If>
            <SipIconButton
              testID="catalog-refresh-btn"
              icon={RefreshCw}
              tooltip={t("plugins.catalog.refresh")}
              disabled={loading}
              onPress={refreshCurrent}
            />
            <SipIconButton
              testID="catalog-settings-btn"
              icon={Settings}
              tooltip={t("plugins.configure")}
              onPress={() => {
                const p = plugin();
                if (p) openPluginSettings(p);
              }}
            />
            <SipIconButton
              icon={Blocks}
              tooltip={t("plugins.title")}
              onPress={() =>
                void selectChannel({ mode: "plugins", tab: "installed", label: t("plugins.title") })
              }
            />
          </If>
        </View>
      </View>

      {/* Missing Plugin Empty Fallback */}
      <If when={!plugin()}>
        <View class="flex-1 items-center justify-center p-8 gap-3">
          <Text class="text-[14px] text-muted-foreground">
            {t("plugins.catalog.pluginMissing")}
          </Text>
          <SipButton
            variant="primary"
            icon={Blocks}
            label={t("plugins.catalog.backToMarket")}
            onPress={() =>
              void selectChannel({ mode: "plugins", tab: "installed", label: t("plugins.title") })
            }
          />
        </View>
      </If>

      <If when={Boolean(plugin())}>
        {/* Persistent Quick-Nav Collection Strip */}
        <If when={(!paperHome() || !!pendingPaper()) && (session().tabs.length > 0 || session().rootFolders.length > 0)}>
          <View
            testID="catalog-quick-nav"
            class="border-b border-border bg-background/85 px-5 py-2 shrink-0"
          >
            <Scroll
              horizontal={true}
              fadingEdgeLength={18}
              ref={quickNavMenu.scrollRef}
              onLayout={quickNavMenu.onViewportLayout}
              onScroll={quickNavMenu.onScroll}
              onScrollEnd={quickNavMenu.onScrollEnd}
            >
              <View class="flex-row items-center gap-1.5" onLayout={quickNavMenu.onContentLayout}>
                <If
                  when={session().tabs.length > 0}
                  else={
                    <>
                      <View
                        testID="catalog-quick-overview"
                        role="button"
                        onLayout={quickNavMenu.onItemLayout("__overview__")}
                        onPress={() => {
                          const p = plugin();
                          if (p) {
                            void fetchDirectory(p, rootPath(), {
                              label: rootLabel(),
                              trail: [{ path: rootPath(), label: rootLabel() }],
                            });
                          }
                        }}
                        style={{ cursor: "pointer", borderCurve: "continuous", ...sipButtonTransition() }}
                        class={`px-3 py-1 rounded-full shrink-0 ${
                          !pendingPaper() && !session().searchActive && currentCrumb().path === rootPath()
                            ? "bg-foreground text-background"
                            : "bg-muted/60 text-foreground/80 hover:bg-accent"
                        }`}
                      >
                        <Text
                          class={`text-[12px] font-medium ${
                            !pendingPaper() && !session().searchActive && currentCrumb().path === rootPath()
                              ? "text-background"
                              : "text-foreground/80"
                          }`}
                        >
                          {t("plugins.catalog.overview")}
                        </Text>
                      </View>

                      <Each of={session().rootFolders}>
                        {(folder) => {
                          const fPath = () => folder().path || folder().id;
                          const active = () => pendingPaper() ? pendingPaper()?.path === fPath() :
                            !session().searchActive &&
                            (currentCrumb().path === fPath() ||
                              session().trail.some((c) => c.path === fPath()));
                          return (
                            <View
                              testID={`catalog-quick-${folder().id}`}
                              role="button"
                              onLayout={(e) => quickNavMenu.onItemLayout(fPath())(e)}
                              onPress={() => jumpToRootFolder(folder())}
                              style={{ cursor: "pointer", borderCurve: "continuous", ...sipButtonTransition() }}
                              class={`px-3 py-1 rounded-full shrink-0 ${
                                active()
                                  ? "bg-foreground"
                                  : "bg-muted/60 hover:bg-accent"
                              }`}
                            >
                              <Text
                                class={`text-[12px] font-medium ${
                                  active() ? "text-background" : "text-foreground/80"
                                }`}
                              >
                                {paper() ? paperTopic(folder()).title : shortFolderLabel(normalizeCatalogItem(folder()).title)}
                              </Text>
                            </View>
                          );
                        }}
                      </Each>
                    </>
                  }
                >
                  <Each of={session().tabs}>
                    {(tab) => {
                      const active = () => !session().searchActive && currentCrumb().path === tab().path;
                      return (
                        <View
                          testID={`catalog-tab-${tab().id}`}
                          role="button"
                          onLayout={(e) => quickNavMenu.onItemLayout(tab().path)(e)}
                          onPress={() => jumpToTab(tab())}
                          style={{ cursor: "pointer", borderCurve: "continuous", ...sipButtonTransition() }}
                          class={`flex-row items-center gap-1.5 px-3 py-1 rounded-full shrink-0 ${
                            active()
                              ? "bg-foreground"
                              : "bg-muted/60 hover:bg-accent"
                          }`}
                        >
                          <Text
                            class={`text-[12px] font-medium ${
                              active() ? "text-background" : "text-foreground/80"
                            }`}
                          >
                            {tab().label}
                          </Text>
                          <If when={Boolean(tab().badge)}>
                            <Text
                              class={`text-[10.5px] font-semibold ${
                                active() ? "text-background/80" : "text-muted-foreground"
                              }`}
                            >
                              {tab().badge}
                            </Text>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </If>
              </View>
            </Scroll>
          </View>
        </If>

        {/* Main Split Workspace */}
        <View class="flex-1 min-h-0 flex-row relative overflow-hidden">
          {/* Left / Center Browse Pane */}
          <View class="flex-1 min-w-0 flex-col">
            <If when={showDaily()}>
              <View class="px-6 pt-4 shrink-0"><DailyCover /></View>
            </If>
            <If when={!paperHome() && !(paper() && blocking())}>
            <View class="px-6 pt-4 pb-3 flex-row items-end justify-between gap-4 flex-wrap shrink-0">
              <View class="gap-1 flex-1 min-w-[200px]">
                <View class="flex-row items-center gap-2 flex-wrap">
                  <If when={daily()} else={
                    <Text class="text-[19px] font-semibold tracking-tight text-foreground">{session().pageTitle || rootLabel()}</Text>
                  }>
                    <Text class="text-[13px] font-medium text-muted-foreground tabular-nums">
                      {t("plugins.paperCount", { count: visibleFileItems().length })}
                    </Text>
                  </If>
                  <If when={!daily() && !loading() && session().items.length > 0}>
                    <View class="px-2 py-0.5 rounded-full bg-muted">
                      <Text class="text-[11px] text-muted-foreground tabular-nums">
                        {t("plugins.catalog.count", {
                          count: allFolders().length + visibleFileItems().length,
                        })}
                      </Text>
                    </View>
                  </If>
                  <If when={session().searchActive}>
                    <View
                      role="button"
                      onPress={clearSearch}
                      style={{ cursor: "pointer", borderCurve: "continuous" }}
                      class="flex-row items-center gap-1 px-2 py-0.5 rounded-full bg-accent hover:opacity-85"
                    >
                      <Ico icon={ArrowLeft} size={11} class="text-foreground/80" />
                      <Text class="text-[11px] font-medium text-foreground/80">
                        {t("plugins.catalog.backToDir")}
                      </Text>
                    </View>
                  </If>
                </View>
                <If when={!daily() && Boolean(session().pageSubtitle)}>
                  <Text class="text-[12.5px] leading-[18px] text-muted-foreground">
                    {session().pageSubtitle}
                  </Text>
                </If>
              </View>

              {/* Right Controls: Page Actions, Unimported Toggle & Layout Switch */}
              <If when={allFileItems().length > 0 || session().pageActions.length > 0}>
                <View class="flex-row items-center gap-2 shrink-0 flex-wrap">
                  <Each of={session().pageActions}>
                    {(pa) => (
                      <SipButton
                        variant={pa().variant === "ghost" ? "ghost" : "secondary"}
                        size="xs"
                        loading={() => busyActionId() === `page:${pa().id}`}
                        disabled={() => busyActionId() !== null}
                        label={pa().label}
                        onPress={() =>
                          void triggerCatalogAction(pa().actionId, {
                            payload: pa().payload,
                            key: `page:${pa().id}`,
                          })
                        }
                      />
                    )}
                  </Each>
                  <If when={allFileItems().length > 0 && activeView().showUnimportedFilter}>
                    <View
                      testID="catalog-filter-unimported"
                      role="button"
                      onPress={() =>
                        patchSession((prev) => ({ ...prev, onlyUnimported: !prev.onlyUnimported }))
                      }
                      style={{ cursor: "pointer", borderCurve: "continuous", ...sipButtonTransition() }}
                      class={`px-2.5 py-1 rounded-lg border ${
                        session().onlyUnimported
                          ? "bg-foreground border-foreground"
                          : "bg-card border-border hover:bg-accent/50"
                      }`}
                    >
                      <Text
                        class={`text-[12px] font-medium ${
                          session().onlyUnimported ? "text-background" : "text-foreground/80"
                        }`}
                      >
                        {t("plugins.catalog.onlyUnimported")}
                      </Text>
                    </View>
                  </If>

                  <If when={allFileItems().length > 0 && activeView().showLayoutSwitcher}>
                    <View class="flex-row items-center rounded-lg bg-muted p-0.5">
                      <View
                        testID="catalog-layout-list"
                        role="button"
                        tooltip={<SipTooltip label={t("plugins.catalog.viewList")} placement="bottom" />}
                        onPress={() => patchSession((prev) => ({ ...prev, layoutMode: "list", layoutPinned: true }))}
                        style={{ cursor: "pointer", borderCurve: "continuous" }}
                        class={`p-1.5 rounded-md ${
                          session().layoutMode === "list" ? "bg-background shadow-xs" : "hover:bg-background/40"
                        }`}
                      >
                        <Ico icon={LayoutList} size={13.5} class="text-foreground/80" />
                      </View>
                      <View
                        testID="catalog-layout-grid"
                        role="button"
                        tooltip={<SipTooltip label={t("plugins.catalog.viewGrid")} placement="bottom" />}
                        onPress={() => patchSession((prev) => ({ ...prev, layoutMode: "grid", layoutPinned: true }))}
                        style={{ cursor: "pointer", borderCurve: "continuous" }}
                        class={`p-1.5 rounded-md ${
                          session().layoutMode === "grid" ? "bg-background shadow-xs" : "hover:bg-background/40"
                        }`}
                      >
                        <Ico icon={LayoutGrid} size={13.5} class="text-foreground/80" />
                      </View>
                      <View
                        testID="catalog-layout-bookshelf"
                        role="button"
                        tooltip={<SipTooltip label={t("plugins.catalog.viewBookshelf")} placement="bottom" />}
                        onPress={() => patchSession((prev) => ({ ...prev, layoutMode: "bookshelf", layoutPinned: true }))}
                        style={{ cursor: "pointer", borderCurve: "continuous" }}
                        class={`p-1.5 rounded-md ${
                          session().layoutMode === "bookshelf" ? "bg-background shadow-xs" : "hover:bg-background/40"
                        }`}
                      >
                        <Ico icon={BookMarked} size={13.5} class="text-foreground/80" />
                      </View>
                    </View>
                  </If>
                </View>
              </If>
            </View>

            {/* Server-side Declarative Filters & Sort Strip */}
            <If when={session().filters.length > 0 || session().sortOptions.length > 0}>
              <View class="px-6 pb-2.5 gap-2 shrink-0">
                <Each of={session().filters}>
                  {(filterSpec) => (
                    <View class="flex-row items-center flex-wrap gap-1.5">
                      <Text class="text-[11.5px] text-muted-foreground mr-1 shrink-0">
                        {filterSpec().label}
                      </Text>
                      <Each of={filterSpec().options}>
                        {(opt) => {
                          const active = () => (session().activeFilters[filterSpec().key] ?? filterSpec().defaultValue ?? filterSpec().options[0]?.value) === opt().value;
                          return (
                            <View
                              role="button"
                              onPress={() => applyFilterChange(filterSpec().key, opt().value)}
                              style={{ cursor: "pointer", borderCurve: "continuous" }}
                              class={`px-2.5 py-0.5 rounded-full ${
                                active() ? "bg-foreground" : "bg-muted/60 hover:bg-accent"
                              }`}
                            >
                              <Text
                                class={`text-[11.5px] font-medium ${
                                  active() ? "text-background" : "text-foreground/80"
                                }`}
                              >
                                {opt().label}
                              </Text>
                            </View>
                          );
                        }}
                      </Each>
                    </View>
                  )}
                </Each>
                <If when={session().sortOptions.length > 0}>
                  <View class="flex-row items-center flex-wrap gap-1.5">
                    <Text class="text-[11.5px] text-muted-foreground mr-1 shrink-0">
                      {t("plugins.catalog.sortLabel")}
                    </Text>
                    <Each of={session().sortOptions}>
                      {(opt) => {
                        const active = () => (session().activeSort || session().sortOptions[0]?.value) === opt().value;
                        return (
                          <View
                            role="button"
                            onPress={() => applySortChange(opt().value)}
                            style={{ cursor: "pointer", borderCurve: "continuous" }}
                            class={`px-2.5 py-0.5 rounded-full ${
                              active() ? "bg-sip-dot/14" : "bg-muted/60 hover:bg-accent"
                            }`}
                          >
                            <Text
                              class={`text-[11.5px] font-medium ${
                                active() ? SIP_ACCENT.text : "text-muted-foreground"
                              }`}
                            >
                              {opt().label}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </View>
            </If>

            {/* Tag Filter Chips Row */}
            <If when={topTags().length > 1}>
              <View class="px-6 pb-3 flex-row flex-wrap items-center gap-1.5 shrink-0">
                <View
                  role="button"
                  onPress={() => patchSession((prev) => ({ ...prev, activeTag: "all" }))}
                  style={{ cursor: "pointer", borderCurve: "continuous" }}
                  class={`px-2.5 py-0.5 rounded-full ${
                    session().activeTag === "all"
                      ? "bg-sip-dot/14"
                      : "bg-muted/60 hover:bg-accent"
                  }`}
                >
                  <Text
                    class={`text-[11.5px] font-medium ${
                      session().activeTag === "all" ? SIP_ACCENT.text : "text-muted-foreground"
                    }`}
                  >
                    {t("plugins.categories.all")}
                  </Text>
                </View>
                <Each of={topTags()}>
                  {(tag) => {
                    const active = () => session().activeTag.toLowerCase() === tag().toLowerCase();
                    return (
                      <View
                        role="button"
                        onPress={() => patchSession((prev) => ({ ...prev, activeTag: tag() }))}
                        style={{ cursor: "pointer", borderCurve: "continuous" }}
                        class={`px-2.5 py-0.5 rounded-full ${
                          active() ? "bg-sip-dot/14" : "bg-muted/60 hover:bg-accent"
                        }`}
                      >
                        <Text
                          class={`text-[11.5px] font-medium ${
                            active() ? SIP_ACCENT.text : "text-muted-foreground"
                          }`}
                        >
                          {tag()}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>

            </If>
            {/* Scrollable Body */}
            <Scroll class="flex-1 min-h-0">
              <View class="px-6 pb-8 gap-5">
                {/* Declarative Notice Banner (Soft rounded surface, ZERO left vertical bar) */}
                <If when={!blocking() && session().notice !== null}>
                  {(() => {
                    const nt = () => session().notice!;
                    const toneCls = () =>
                      nt().tone === "warning"
                        ? "bg-amber-500/12 border-amber-500/25"
                        : nt().tone === "success"
                          ? "bg-emerald-500/12 border-emerald-500/25"
                          : "bg-accent/60 border-border/70";
                    const iconCls = () =>
                      nt().tone === "warning"
                        ? "text-amber-600 dark:text-amber-400"
                        : nt().tone === "success"
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-foreground/75";
                    return (
                      <View
                        testID="catalog-notice-banner"
                        class={`flex-row items-center justify-between gap-3 rounded-xl border px-4 py-3 ${toneCls()}`}
                        style={{ borderCurve: "continuous" }}
                      >
                        <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                          <Ico
                            icon={nt().tone === "warning" ? AlertCircle : nt().tone === "success" ? Check : Info}
                            size={15}
                            class={`${iconCls()} shrink-0`}
                          />
                          <Text class="text-[12.5px] leading-[19px] text-foreground/90 flex-1 min-w-0">
                            {nt().text}
                          </Text>
                        </View>
                        <If when={Boolean(nt().actionLabel && nt().action)}>
                          <SipButton
                            variant="secondary"
                            size="xs"
                            loading={() => nt().action === "catalog-action" && busyActionId() === `notice:${nt().actionId || ""}`}
                            label={nt().actionLabel!}
                            onPress={() => {
                              const act = nt().action;
                              if (act === "open-settings") {
                                const p = plugin();
                                if (p) openPluginSettings(p);
                              } else if (act === "refresh") {
                                refreshCurrent();
                              } else if (act === "open-url" && nt().url) {
                                void openUrl(nt().url!);
                              } else if (act === "catalog-action" && nt().actionId) {
                                void triggerCatalogAction(nt().actionId!, {
                                  payload: nt().payload,
                                  key: `notice:${nt().actionId}`,
                                });
                              }
                            }}
                          />
                        </If>
                      </View>
                    );
                  })()}
                </If>

                {/* Declarative Hero Feature Card */}
                <If when={!blocking() && session().hero !== null && Boolean(session().hero?.title || session().hero?.subtitle || session().hero?.coverUrl)}>
                  {(() => {
                    const hr = () => session().hero!;
                    return (
                      <View
                        testID="catalog-hero-card"
                        class="flex-row items-center gap-4 rounded-2xl border border-border bg-card p-5"
                        style={{ borderCurve: "continuous" }}
                      >
                        <If when={Boolean(hr().coverUrl)}>
                          <View class="rounded-xl overflow-hidden border border-border bg-muted shrink-0" style={{ width: 92, height: 124 }}>
                            <Image
                              src={hr().coverUrl!}
                              style={{ width: 92, height: 124 }}
                              class={coverFitClass()}
                            />
                          </View>
                        </If>
                        <View class="flex-1 min-w-0 gap-2">
                          <View class="flex-row items-center gap-2 flex-wrap">
                            <If when={Boolean(hr().badge)}>
                              <View class="px-2 py-0.5 rounded-md bg-sip-dot/12">
                                <Text class={`text-[11px] font-semibold ${SIP_ACCENT.text}`}>{hr().badge}</Text>
                              </View>
                            </If>
                            <If when={Boolean(hr().title)}>
                              <Text class="text-[17px] font-semibold text-foreground">{hr().title}</Text>
                            </If>
                          </View>
                          <If when={Boolean(hr().subtitle)}>
                            <Text class="text-[13px] leading-[20px] text-muted-foreground line-clamp-2">
                              {hr().subtitle}
                            </Text>
                          </If>
                          <If when={Boolean(hr().stats?.length)}>
                            <View class="flex-row flex-wrap gap-2 pt-0.5">
                              <Each of={hr().stats ?? []}>
                                {(st) => (
                                  <View class="px-2.5 py-1 rounded-lg bg-muted/70 flex-row items-center gap-1.5">
                                    <Text class="text-[11px] text-muted-foreground">{st().label}</Text>
                                    <Text class="text-[11.5px] font-semibold text-foreground tabular-nums">{st().value}</Text>
                                  </View>
                                )}
                              </Each>
                            </View>
                          </If>
                          <If when={Boolean(hr().action?.label)}>
                            <View class="pt-1 flex-row">
                              <SipButton
                                variant="primary"
                                size="sm"
                                loading={() => Boolean(hr().action?.actionId) && busyActionId() === `hero:${hr().action?.actionId || ""}`}
                                label={hr().action!.label}
                                onPress={() => {
                                  const a = hr().action!;
                                  if (a.actionId) {
                                    void triggerCatalogAction(a.actionId, {
                                      payload: a.payload,
                                      key: `hero:${a.actionId}`,
                                    });
                                  } else if (a.path) {
                                    const p = plugin();
                                    if (p) {
                                      void fetchDirectory(p, a.path, {
                                        label: a.label,
                                        trail: [{ path: rootPath(), label: rootLabel() }, { path: a.path, label: a.label }],
                                      });
                                    }
                                  } else if (a.webUrl) {
                                    void openUrl(a.webUrl);
                                  }
                                }}
                              />
                            </View>
                          </If>
                        </View>
                      </View>
                    );
                  })()}
                </If>

                {/* Error State */}
                <If when={error() !== null}>
                  <View class="p-4 rounded-xl bg-destructive/10 gap-3">
                    <Text class="text-[13px] text-destructive leading-[20px]">{error()}</Text>
                    <View class="flex-row items-center gap-2">
                      <SipButton
                        variant="secondary"
                        size="sm"
                        icon={RefreshCw}
                        label={t("plugins.catalog.retry")}
                        testID="catalog-retry"
                        onPress={() => (retryPaper ?? refreshCurrent)()}
                      />
                      <SipButton
                        variant="ghost"
                        size="sm"
                        icon={Settings}
                        label={t("plugins.catalog.checkSettings")}
                        onPress={() => {
                          const p = plugin();
                          if (p) openPluginSettings(p);
                        }}
                      />
                    </View>
                  </View>
                </If>

                <If when={paperHome() && !loading()}>
                  <PaperLibrary folders={allFolders} width={paneWidth} enter={enterFolder}
                    title={() => rootLabel() === plugin()?.manifest.name ? t("plugins.paperTitle") : rootLabel()}
                    query={() => session().query} change={query => patchSession(prev => ({ ...prev, query }))}
                    input={ref => { searchInputRef = ref; }} submit={() => void runSearch()} />
                </If>
                {/* Loading State */}
                <If when={!!pendingPaper()}>
                  <PaperWait since={() => pendingPaper()?.since ?? Date.now()} label={() => pendingPaper()?.label || ""}
                    compact={keepDaily} stop={stopWait} />
                </If>
                <If when={loading() && !pendingPaper()}>
                  <View class="items-center justify-center py-20 gap-3">
                    <SipSpinner size={22} />
                    <Text class="text-[13px] text-muted-foreground">
                      {session().searchActive
                        ? t("plugins.catalog.searching")
                        : t("plugins.catalog.loadingDir")}
                    </Text>
                  </View>
                </If>

                {/* Empty State */}
                <If
                  when={
                    !loading() &&
                    !error() &&
                    session().sections.length === 0 &&
                    allFolders().length === 0 &&
                    visibleFileItems().length === 0
                  }
                >
                  <View class="items-center justify-center py-20 gap-3">
                    <Text class="text-[13.5px] text-muted-foreground">
                      {activeView().emptyTitle || t("plugins.catalog.empty")}
                    </Text>
                    <If when={Boolean(activeView().emptyHint)}>
                      <Text class="text-[12.5px] text-muted-foreground/80">
                        {activeView().emptyHint}
                      </Text>
                    </If>
                    <If when={session().activeTag !== "all" || session().onlyUnimported || session().searchActive}>
                      <SipButton
                        variant="secondary"
                        size="sm"
                        label={t("plugins.catalog.clearSearch")}
                        onPress={() => {
                          patchSession((prev) => ({
                            ...prev,
                            activeTag: "all",
                            onlyUnimported: false,
                          }));
                          if (session().searchActive) clearSearch();
                        }}
                      />
                    </If>
                  </View>
                </If>

                {/* Declarative Editorial Sections / Horizontal Book-Cover Shelves */}
                <If when={!paperHome() && !blocking() && session().sections.length > 0}>
                  <View class="gap-5">
                    <Each of={session().sections}>
                      {(sec) => (
                        <View testID={`catalog-section-${sec().id}`} class="gap-2.5">
                          <View class="flex-row items-end justify-between gap-3">
                            <View class="gap-0.5 flex-1 min-w-0">
                              <Text class="text-[15px] font-semibold text-foreground">
                                {sec().title}
                              </Text>
                              <If when={Boolean(sec().subtitle)}>
                                <Text class="text-[12px] text-muted-foreground">
                                  {sec().subtitle}
                                </Text>
                              </If>
                            </View>
                            <If when={Boolean(sec().viewAllPath)}>
                              <SipButton
                                variant="ghost"
                                size="xs"
                                icon={ChevronRight}
                                label={sec().viewAllLabel || t("plugins.catalog.viewAll")}
                                onPress={() => {
                                  const p = plugin();
                                  const target = sec().viewAllPath!;
                                  if (p) {
                                    void fetchDirectory(p, target, {
                                      label: sec().title,
                                      trail: [{ path: rootPath(), label: rootLabel() }, { path: target, label: sec().title }],
                                    });
                                  }
                                }}
                              />
                            </If>
                          </View>

                          <Scroll horizontal={true} fadingEdgeLength={20}>
                            <View class="flex-row gap-3 pb-1">
                              <Each of={sec().items}>
                                {(item) => {
                                  const norm = () => normalizedMap()[item().id] ?? normalizeCatalogItem(item());
                                  const isSelected = () => session().selectedId === item().id;
                                  return (
                                    <View
                                      testID={`catalog-section-item-${item().id}`}
                                      role="button"
                                      onPress={() =>
                                        patchSession((prev) => ({ ...prev, selectedId: item().id }))
                                      }
                                      style={{
                                        width: 142,
                                        cursor: "pointer",
                                        borderCurve: "continuous",
                                        ...sipButtonTransition(),
                                      }}
                                      class={`rounded-xl border p-2 gap-2 shrink-0 ${
                                        isSelected()
                                          ? "bg-accent/70 border-foreground/20"
                                          : "bg-card border-border hover:bg-accent/35"
                                      }`}
                                    >
                                      <View
                                        class="rounded-lg overflow-hidden border border-border/60 bg-muted items-center justify-center"
                                        style={{ width: "100%", height: 186 }}
                                      >
                                        <If
                                          when={Boolean(norm().coverUrl)}
                                          else={
                                            <View class="p-2.5 items-center justify-center gap-1.5">
                                              <Text class="text-[10px] font-semibold text-muted-foreground">
                                                {norm().formatLabel || "BOOK"}
                                              </Text>
                                              <Text class="text-[12px] font-semibold text-foreground/85 text-center line-clamp-3">
                                                {norm().title}
                                              </Text>
                                            </View>
                                          }
                                        >
                                          <Image
                                            src={norm().coverUrl}
                                            style={{ width: "100%", height: 186 }}
                                            class={coverFitClass()}
                                          />
                                        </If>
                                      </View>
                                      <View class="gap-0.5 px-0.5">
                                        <Text class="text-[12.5px] font-semibold leading-[17px] text-foreground line-clamp-2">
                                          {norm().title}
                                        </Text>
                                        <Text class="text-[11px] text-muted-foreground line-clamp-1">
                                          {norm().authors || norm().publishedAt || norm().formatLabel || ""}
                                        </Text>
                                      </View>
                                    </View>
                                  );
                                }}
                              </Each>
                            </View>
                          </Scroll>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>

                {/* Folders Grid */}
                <If when={!paperHome() && !loading() && allFolders().length > 0}>
                  <View class="gap-2.5">
                    <If when={allFileItems().length > 0}>
                      <Text class="text-[11.5px] font-semibold text-muted-foreground">
                        {t("plugins.catalog.foldersSection")}
                      </Text>
                    </If>
                    <View class="flex-row flex-wrap gap-3">
                      <Each of={allFolders()}>
                        {(folder) => {
                          const norm = () => normalizedMap()[folder().id] ?? normalizeCatalogItem(folder());
                          const countLabel = () =>
                            folder().itemCount
                              ? t("plugins.catalog.count", { count: folder().itemCount! })
                              : folder().size || "";
                          return (
                            <View
                              testID={`catalog-folder-${folder().id}`}
                              role="button"
                              onPress={() => enterFolder(folder())}
                              activeStyle={sipPressStyle(false, 0.99)}
                              style={{
                                cursor: "pointer",
                                borderCurve: "continuous",
                                flexGrow: 1,
                                flexBasis: detailOpen() ? 240 : 280,
                                maxWidth: detailOpen() ? 420 : 460,
                                ...sipButtonTransition(),
                              }}
                              class="rounded-xl border border-border bg-card hover:bg-accent/40 p-4 gap-2.5"
                            >
                              <View class="flex-row items-center justify-between gap-2">
                                <If
                                  when={Boolean(norm().coverUrl)}
                                  else={
                                    <View class="w-8 h-8 rounded-lg bg-accent/80 items-center justify-center">
                                      <Ico icon={FolderOpen} size={16} class={SIP_ACCENT.icon} />
                                    </View>
                                  }
                                >
                                  {(() => {
                                    const box = coverBoxFor(activeView().coverAspect, "folder");
                                    return (
                                      <View
                                        class="rounded-lg overflow-hidden border border-border/60 bg-muted shrink-0"
                                        style={{ width: box.width, height: box.height }}
                                      >
                                        <Image
                                          src={norm().coverUrl}
                                          style={{ width: box.width, height: box.height }}
                                          class={coverFitClass()}
                                        />
                                      </View>
                                    );
                                  })()}
                                </If>
                                <View class="flex-row items-center gap-1.5">
                                  <If when={Boolean(countLabel())}>
                                    <View class="px-2 py-0.5 rounded-full bg-muted">
                                      <Text class="text-[11px] text-muted-foreground tabular-nums">
                                        {countLabel()}
                                      </Text>
                                    </View>
                                  </If>
                                  <Ico icon={ChevronRight} size={14} class="text-muted-foreground/60" />
                                </View>
                              </View>
                              <View class="gap-1">
                                <Text class="text-[14.5px] font-semibold leading-[21px] text-foreground line-clamp-2">
                                  {norm().title}
                                </Text>
                                <If when={Boolean(norm().summary || norm().authors)}>
                                  <Text class="text-[12.5px] leading-[19px] text-muted-foreground line-clamp-3">
                                    {norm().summary || norm().authors}
                                  </Text>
                                </If>
                              </View>
                            </View>
                          );
                        }}
                      </Each>
                    </View>
                  </View>
                </If>

                {/* File / Paper / Book Items */}
                <If when={!blocking() && visibleFileItems().length > 0}>
                  <View class="gap-2.5">
                    <If when={allFolders().length > 0}>
                      <Text class="text-[11.5px] font-semibold text-muted-foreground">
                        {t("plugins.catalog.itemsSection")}
                      </Text>
                    </If>

                    <If
                      when={session().layoutMode === "list"}
                      else={
                        <If
                          when={session().layoutMode === "bookshelf"}
                          else={
                            <If
                              when={session().layoutMode === "gallery"}
                              else={
                                /* Card Grid Mode (supports side-cover & top-cover cleanly!) */
                                <View class="flex-row flex-wrap gap-3">
                                  <Each of={visibleFileItems()}>
                                    {(item) => {
                                      const norm = () => normalizedMap()[item().id] ?? normalizeCatalogItem(item());
                                      const matched = () => matchedBookMap()[item().id] ?? null;
                                      const isSelected = () => session().selectedId === item().id;
                                      const isBusy = () => importingId() === item().id || openingReaderId() === item().id;
                                      const useTopCover = () =>
                                        Boolean(norm().coverUrl) &&
                                        (activeView().cardStyle === "top-cover" || activeView().coverAspect === "landscape");
                                      const useSideCover = () => Boolean(norm().coverUrl) && !useTopCover();
                                      return (
                                        <View
                                          testID={`catalog-card-${item().id}`}
                                          style={{
                                            flexGrow: 1,
                                            flexBasis: detailOpen() ? 250 : 280,
                                            maxWidth: detailOpen() ? 400 : 440,
                                            borderCurve: "continuous",
                                            ...sipButtonTransition(),
                                          }}
                                          class={`rounded-xl border p-4 justify-between gap-3 ${
                                            isSelected()
                                              ? "bg-accent/70 border-foreground/20"
                                              : "bg-card border-border hover:bg-accent/35"
                                          }`}
                                        >
                                          <View
                                            role="button"
                                            onPress={() =>
                                              patchSession((prev) => ({ ...prev, selectedId: item().id }))
                                            }
                                            style={{ cursor: "pointer" }}
                                            class="gap-2.5"
                                          >
                                            <If when={useTopCover()}>
                                              {(() => {
                                                const box = coverBoxFor(activeView().coverAspect, "grid-top");
                                                return (
                                                  <View
                                                    class="rounded-lg overflow-hidden border border-border/60 bg-muted"
                                                    style={{ width: box.width, height: box.height }}
                                                  >
                                                    <Image
                                                      src={norm().coverUrl}
                                                      style={{ width: box.width, height: box.height }}
                                                      class={coverFitClass()}
                                                    />
                                                  </View>
                                                );
                                              })()}
                                            </If>

                                            <If
                                              when={useSideCover()}
                                              else={
                                                <View class="gap-2">
                                                  <View class="flex-row items-center justify-between gap-2">
                                                    <View class="px-1.5 py-0.5 rounded bg-muted">
                                                      <Text class="text-[10.5px] font-semibold text-muted-foreground">
                                                        {norm().formatLabel || "DOC"}
                                                      </Text>
                                                    </View>
                                                    <View class="flex-row items-center gap-1.5">
                                                      <If when={Boolean(norm().rating)}>
                                                        <View class="flex-row items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/12">
                                                          <Ico icon={Star} size={10} class="text-amber-600 dark:text-amber-400" />
                                                          <Text class="text-[10.5px] font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                                                            {norm().rating}
                                                          </Text>
                                                        </View>
                                                      </If>
                                                      <If when={Boolean(norm().badge)}>
                                                        <View class="px-1.5 py-0.5 rounded bg-sip-dot/12">
                                                          <Text class={`text-[10.5px] font-semibold ${SIP_ACCENT.text}`}>
                                                            {norm().badge}
                                                          </Text>
                                                        </View>
                                                      </If>
                                                    </View>
                                                  </View>
                                                  <Text class="text-[14px] font-semibold leading-[20px] text-foreground line-clamp-2">
                                                    {norm().title}
                                                  </Text>
                                                  <If when={Boolean(norm().reason || norm().summary || norm().subtitle)}>
                                                    <Text class="text-[12px] leading-[18px] text-muted-foreground line-clamp-3">
                                                      {norm().reason || norm().summary || norm().subtitle}
                                                    </Text>
                                                  </If>
                                                </View>
                                              }
                                            >
                                              {(() => {
                                                const box = coverBoxFor(activeView().coverAspect, "grid-side");
                                                return (
                                                  <View class="flex-row items-start gap-3">
                                                    <View
                                                      class="rounded-lg overflow-hidden border border-border/60 bg-muted shrink-0"
                                                      style={{ width: box.width, height: box.height }}
                                                    >
                                                      <Image
                                                        src={norm().coverUrl}
                                                        style={{ width: box.width, height: box.height }}
                                                        class={coverFitClass()}
                                                      />
                                                    </View>
                                                    <View class="flex-1 min-w-0 gap-1.5">
                                                      <View class="flex-row items-center justify-between gap-1.5 flex-wrap">
                                                        <View class="px-1.5 py-0.5 rounded bg-muted">
                                                          <Text class="text-[10px] font-semibold text-muted-foreground">
                                                            {norm().formatLabel || "DOC"}
                                                          </Text>
                                                        </View>
                                                        <View class="flex-row items-center gap-1">
                                                          <If when={Boolean(norm().rating)}>
                                                            <View class="flex-row items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/12">
                                                              <Ico icon={Star} size={10} class="text-amber-600 dark:text-amber-400" />
                                                              <Text class="text-[10px] font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                                                                {norm().rating}
                                                              </Text>
                                                            </View>
                                                          </If>
                                                          <If when={Boolean(norm().badge)}>
                                                            <View class="px-1.5 py-0.5 rounded bg-sip-dot/12">
                                                              <Text class={`text-[10px] font-semibold ${SIP_ACCENT.text}`}>
                                                                {norm().badge}
                                                              </Text>
                                                            </View>
                                                          </If>
                                                        </View>
                                                      </View>
                                                      <Text class="text-[13.5px] font-semibold leading-[19px] text-foreground line-clamp-2">
                                                        {norm().title}
                                                      </Text>
                                                      <If when={Boolean(norm().authors || norm().subtitle)}>
                                                        <Text class="text-[11.5px] text-muted-foreground line-clamp-1">
                                                          {norm().authors || norm().subtitle}
                                                        </Text>
                                                      </If>
                                                      <If when={Boolean(norm().reason || norm().summary)}>
                                                        <Text class="text-[11.5px] leading-[17px] text-muted-foreground/90 line-clamp-2">
                                                          {norm().reason || norm().summary}
                                                        </Text>
                                                      </If>
                                                    </View>
                                                  </View>
                                                );
                                              })()}
                                            </If>
                                          </View>

                                          <View class="flex-row items-center justify-between gap-2 pt-1.5 border-t border-border/50">
                                            <Text class="text-[11px] text-muted-foreground line-clamp-1 flex-1">
                                              {[norm().publishedAt, norm().stats, norm().tags[0]].filter(Boolean).join(" · ") || norm().authors}
                                            </Text>
                                            <If
                                              when={Boolean(matched())}
                                              else={
                                                <If when={item().supported !== false}>
                                                  <SipButton
                                                    variant="secondary"
                                                    size="xs"
                                                    icon={Download}
                                                    loading={isBusy}
                                                    label={primaryActionText(item(), norm())}
                                                    onPress={() => void importItem(item(), false)}
                                                  />
                                                </If>
                                              }
                                            >
                                              <SipButton
                                                variant="secondary"
                                                size="xs"
                                                icon={BookOpen}
                                                label={t("plugins.catalog.readShort")}
                                                onPress={() => {
                                                  const bk = matched();
                                                  if (bk) void openBookReader(bk.id);
                                                }}
                                              />
                                            </If>
                                          </View>
                                        </View>
                                      );
                                    }}
                                  </Each>
                                </View>
                              }
                            >
                              {/* Gallery Wide Visual Mode */}
                              <View class="flex-row flex-wrap gap-3.5">
                                <Each of={visibleFileItems()}>
                                  {(item) => {
                                    const norm = () => normalizedMap()[item().id] ?? normalizeCatalogItem(item());
                                    const matched = () => matchedBookMap()[item().id] ?? null;
                                    const isSelected = () => session().selectedId === item().id;
                                    const isBusy = () => importingId() === item().id || openingReaderId() === item().id;
                                    const box = coverBoxFor(activeView().coverAspect, "gallery");
                                    return (
                                      <View
                                        style={{
                                          flexGrow: 1,
                                          flexBasis: detailOpen() ? 260 : 300,
                                          maxWidth: 460,
                                          borderCurve: "continuous",
                                          ...sipButtonTransition(),
                                        }}
                                        class={`rounded-xl border overflow-hidden justify-between ${
                                          isSelected()
                                            ? "bg-accent/70 border-foreground/20"
                                            : "bg-card border-border hover:bg-accent/35"
                                        }`}
                                      >
                                        <View
                                          role="button"
                                          onPress={() =>
                                            patchSession((prev) => ({ ...prev, selectedId: item().id }))
                                          }
                                          style={{ cursor: "pointer" }}
                                        >
                                          <If
                                            when={Boolean(norm().coverUrl)}
                                            else={
                                              <View
                                                class="bg-muted items-center justify-center px-4"
                                                style={{ width: "100%", height: box.height }}
                                              >
                                                <Text class="text-[12px] font-semibold text-muted-foreground">
                                                  {norm().formatLabel || "PREVIEW"}
                                                </Text>
                                              </View>
                                            }
                                          >
                                            <Image
                                              src={norm().coverUrl}
                                              style={{ width: "100%", height: box.height }}
                                              class={coverFitClass()}
                                            />
                                          </If>
                                          <View class="p-3.5 gap-1.5">
                                            <Text class="text-[14px] font-semibold leading-[20px] text-foreground line-clamp-2">
                                              {norm().title}
                                            </Text>
                                            <If when={Boolean(norm().summary || norm().subtitle)}>
                                              <Text class="text-[12px] leading-[18px] text-muted-foreground line-clamp-2">
                                                {norm().summary || norm().subtitle}
                                              </Text>
                                            </If>
                                          </View>
                                        </View>
                                        <View class="flex-row items-center justify-between gap-2 px-3.5 pb-3 pt-1">
                                          <Text class="text-[11px] text-muted-foreground line-clamp-1 flex-1">
                                            {[norm().authors, norm().publishedAt, norm().tags[0]].filter(Boolean).join(" · ")}
                                          </Text>
                                          <If
                                            when={Boolean(matched())}
                                            else={
                                              <If when={item().supported !== false}>
                                                <SipButton
                                                  variant="secondary"
                                                  size="xs"
                                                  icon={Download}
                                                  loading={isBusy}
                                                  label={primaryActionText(item(), norm())}
                                                  onPress={() => void importItem(item(), false)}
                                                />
                                              </If>
                                            }
                                          >
                                            <SipButton
                                              variant="secondary"
                                              size="xs"
                                              icon={BookOpen}
                                              label={t("plugins.catalog.readShort")}
                                              onPress={() => {
                                                const bk = matched();
                                                if (bk) void openBookReader(bk.id);
                                              }}
                                            />
                                          </If>
                                        </View>
                                      </View>
                                    );
                                  }}
                                </Each>
                              </View>
                            </If>
                          }
                        >
                          {/* Bookshelf Cover-First Mode */}
                          <View class="flex-row flex-wrap gap-3.5">
                            <Each of={visibleFileItems()}>
                              {(item) => {
                                const norm = () => normalizedMap()[item().id] ?? normalizeCatalogItem(item());
                                const matched = () => matchedBookMap()[item().id] ?? null;
                                const isSelected = () => session().selectedId === item().id;
                                const isBusy = () => importingId() === item().id || openingReaderId() === item().id;
                                const box = coverBoxFor(activeView().coverAspect, "bookshelf");
                                return (
                                  <View
                                    testID={`catalog-shelf-${item().id}`}
                                    style={{
                                      flexGrow: 1,
                                      flexBasis: detailOpen() ? 148 : 162,
                                      maxWidth: 210,
                                      borderCurve: "continuous",
                                      ...sipButtonTransition(),
                                    }}
                                    class={`rounded-xl border p-2.5 justify-between gap-2 ${
                                      isSelected()
                                        ? "bg-accent/70 border-foreground/20"
                                        : "bg-card border-border hover:bg-accent/35"
                                    }`}
                                  >
                                    <View
                                      role="button"
                                      onPress={() =>
                                        patchSession((prev) => ({ ...prev, selectedId: item().id }))
                                      }
                                      style={{ cursor: "pointer" }}
                                      class="gap-2"
                                    >
                                      <View
                                        class="rounded-lg overflow-hidden border border-border/70 bg-muted items-center justify-center"
                                        style={{ width: "100%", height: box.height }}
                                      >
                                        <If
                                          when={Boolean(norm().coverUrl)}
                                          else={
                                            <View class="p-3 items-center justify-center gap-2">
                                              <View class="px-2 py-0.5 rounded bg-background/80">
                                                <Text class="text-[10px] font-semibold text-muted-foreground">
                                                  {norm().formatLabel || "BOOK"}
                                                </Text>
                                              </View>
                                              <Text class="text-[12.5px] font-semibold leading-[18px] text-foreground/85 text-center line-clamp-4">
                                                {norm().title}
                                              </Text>
                                            </View>
                                          }
                                        >
                                          <Image
                                            src={norm().coverUrl}
                                            style={{ width: "100%", height: box.height }}
                                            class={coverFitClass()}
                                          />
                                        </If>
                                      </View>
                                      <View class="gap-0.5 px-0.5">
                                        <Text class="text-[13px] font-semibold leading-[18px] text-foreground line-clamp-2">
                                          {norm().title}
                                        </Text>
                                        <Text class="text-[11px] text-muted-foreground line-clamp-1">
                                          {[norm().authors, norm().publishedAt].filter(Boolean).join(" · ") || norm().tags[0] || ""}
                                        </Text>
                                      </View>
                                    </View>
                                    <View class="flex-row items-center justify-between gap-1.5 pt-1 px-0.5 border-t border-border/40">
                                      <View class="flex-row items-center gap-1 min-w-0">
                                        <Text class="text-[10px] font-semibold text-muted-foreground">
                                          {norm().formatLabel || "DOC"}
                                        </Text>
                                        <If when={Boolean(norm().rating)}>
                                          <View class="flex-row items-center gap-0.5">
                                            <Ico icon={Star} size={10} class="text-amber-600 dark:text-amber-400" />
                                            <Text class="text-[10px] font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                                              {norm().rating}
                                            </Text>
                                          </View>
                                        </If>
                                      </View>
                                      <If
                                        when={Boolean(matched())}
                                        else={
                                          <If when={item().supported !== false}>
                                            <SipButton
                                              variant="secondary"
                                              size="xs"
                                              icon={Download}
                                              loading={isBusy}
                                              label={primaryActionText(item(), norm())}
                                              onPress={() => void importItem(item(), false)}
                                            />
                                          </If>
                                        }
                                      >
                                        <SipButton
                                          variant="secondary"
                                          size="xs"
                                          icon={BookOpen}
                                          label={t("plugins.catalog.readShort")}
                                          onPress={() => {
                                            const bk = matched();
                                            if (bk) void openBookReader(bk.id);
                                          }}
                                        />
                                      </If>
                                    </View>
                                  </View>
                                );
                              }}
                            </Each>
                          </View>
                        </If>
                      }
                    >
                      <If when={paper()} else={
                        <View class="gap-2">
                          <Each of={visibleFileItems()}>
                            {(item) => {
                              const norm = () => normalizedMap()[item().id] ?? normalizeCatalogItem(item());
                              const matched = () => matchedBookMap()[item().id] ?? null;
                              const isSelected = () => session().selectedId === item().id;
                              const isBusy = () => importingId() === item().id || openingReaderId() === item().id;
                              const metaLine = () =>
                                [norm().authors, norm().publishedAt, norm().stats]
                                  .filter(Boolean)
                                  .join(" · ");
                              const box = coverBoxFor(activeView().coverAspect, "list");

                              return (
                                <View
                                  class={`flex-row items-center gap-3 px-4 py-3.5 rounded-xl border ${
                                    isSelected()
                                      ? "bg-accent/70 border-foreground/20"
                                      : "bg-card border-border hover:bg-accent/35"
                                  }`}
                                  style={{ borderCurve: "continuous", ...sipButtonTransition() }}
                                >
                                  {/* Selectable main content area (sibling of action button) */}
                                  <View
                                    testID={`catalog-item-${item().id}`}
                                    role="button"
                                    onPress={() =>
                                      patchSession((prev) => ({ ...prev, selectedId: item().id }))
                                    }
                                    style={{ cursor: "pointer" }}
                                    class="flex-row items-start gap-3 flex-1 min-w-0"
                                  >
                                    <If
                                      when={Boolean(norm().coverUrl)}
                                      else={
                                        <View class="w-[40px] h-[50px] rounded-md bg-muted border border-border/60 items-center justify-center shrink-0 mt-0.5">
                                          <Text class="text-[10px] font-semibold text-muted-foreground">
                                            {norm().formatLabel || "DOC"}
                                          </Text>
                                        </View>
                                      }
                                    >
                                      <View
                                        class="rounded-md overflow-hidden border border-border/60 bg-muted shrink-0"
                                        style={{ width: box.width, height: box.height }}
                                      >
                                        <Image
                                          src={norm().coverUrl}
                                          style={{ width: box.width, height: box.height }}
                                          class={coverFitClass()}
                                        />
                                      </View>
                                    </If>

                                    <View class="flex-1 min-w-0 gap-1">
                                      <View class="flex-row items-start gap-2">
                                        <Text style={{ fontSize: 14, lineHeight: 20 }} class="font-semibold text-foreground line-clamp-2 flex-1 min-w-0">
                                          {norm().title}
                                        </Text>
                                        <If when={Boolean(norm().rating)}>
                                          <View class="flex-row items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/12 shrink-0 mt-0.5">
                                            <Ico icon={Star} size={10} class="text-amber-600 dark:text-amber-400" />
                                            <Text class="text-[10.5px] font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                                              {norm().rating}
                                            </Text>
                                          </View>
                                        </If>
                                        <If when={Boolean(norm().badge)}>
                                          <View class="px-1.5 py-0.5 rounded bg-sip-dot/12 shrink-0 mt-0.5">
                                            <Text class={`text-[10.5px] font-semibold ${SIP_ACCENT.text}`}>
                                              {norm().badge}
                                            </Text>
                                          </View>
                                        </If>
                                      </View>

                                      <If when={Boolean(norm().subtitle)}>
                                        <Text class="text-[12.5px] leading-[18px] text-muted-foreground line-clamp-1">
                                          {norm().subtitle}
                                        </Text>
                                      </If>

                                      <If when={Boolean(norm().reason || norm().summary)}>
                                        <Text class="text-[12.5px] leading-[19px] text-foreground/75 line-clamp-2">
                                          {norm().reason || norm().summary}
                                        </Text>
                                      </If>

                                      <If when={Boolean(metaLine()) || norm().tags.length > 0}>
                                        <View class="flex-row items-center flex-wrap gap-x-2 gap-y-1 pt-0.5">
                                          <If when={Boolean(metaLine())}>
                                            <Text class="text-[11.5px] text-muted-foreground line-clamp-1">
                                              {metaLine()}
                                            </Text>
                                          </If>
                                          <Each of={norm().tags.slice(0, 2)}>
                                            {(tag) => (
                                              <View class="px-1.5 py-0 rounded bg-muted">
                                                <Text class="text-[10.5px] text-muted-foreground">
                                                  {tag()}
                                                </Text>
                                              </View>
                                            )}
                                          </Each>
                                        </View>
                                      </If>
                                    </View>
                                  </View>

                                  {/* Calm Right Action */}
                                  <View class="shrink-0">
                                    <If
                                      when={Boolean(matched())}
                                      else={
                                        <If when={item().supported !== false}>
                                          <SipButton
                                            testID={`catalog-row-import-${item().id}`}
                                            variant="secondary"
                                            size="sm"
                                            icon={Download}
                                            loading={isBusy}
                                            label={primaryActionText(item(), norm())}
                                            onPress={() => void importItem(item(), false)}
                                          />
                                        </If>
                                      }
                                    >
                                      <SipButton
                                        testID={`catalog-row-read-${item().id}`}
                                        variant="secondary"
                                        size="sm"
                                        icon={BookOpen}
                                        label={t("plugins.catalog.readShort")}
                                        onPress={() => {
                                          const bk = matched();
                                          if (bk) void openBookReader(bk.id);
                                        }}
                                      />
                                    </If>
                                  </View>
                                </View>
                              );
                            }}
                          </Each>
                        </View>
                      }>
                        <PaperList items={visibleFileItems}
                          normal={item => normalizedMap()[item.id] ?? normalizeCatalogItem(item)}
                          rank={item => allFileItems().indexOf(item) + 1}
                          selected={item => session().selectedId === item.id}
                          busy={item => importingId() === item.id || openingReaderId() === item.id}
                          saved={item => !!matchedBookMap()[item.id]}
                          inspect={item => patchSession(prev => ({ ...prev, selectedId: item.id }))}
                          open={item => { const book = matchedBookMap()[item.id]; if (book) void openBookReader(book.id); }}
                          add={item => void importItem(item, false)} />
                      </If>
                    </If>
                  </View>
                </If>

                {/* Pagination Footer */}
                <If when={!blocking() && session().hasMore}>
                  <View class="items-center pt-2">
                    <SipButton
                      testID="catalog-load-more"
                      variant="secondary"
                      loading={loadingMore}
                      label={() =>
                        loadingMore()
                          ? t("plugins.catalog.loadingMore")
                          : t("plugins.catalog.loadMore")
                      }
                      onPress={loadMore}
                    />
                  </View>
                </If>
              </View>
            </Scroll>
          </View>

          {/* Right Detail / Preview Inspector Pane */}
          <If when={!(paper() && blocking()) && selectedItem() !== null && isWideForInspector()}>
            {(() => renderDetailPane(selectedItem()!, false))()}
          </If>
          <If when={!(paper() && blocking()) && selectedItem() !== null && !isWideForInspector()}>
            {(() => renderDetailPane(selectedItem()!, true))()}
          </If>
        </View>
      </If>
    </View>
  );
}
