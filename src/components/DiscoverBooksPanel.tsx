/**
 * [INPUT]: 助理的选版动作显式提交书名。可从微信书目带入书名。所选版本交给 shelfHost 校验。BookEditionResults 展示跨库合并版本。GutenbergShelf 首屏展示编辑书单与荐语。离线书目入口跟在书格后。bookEditions 关联同书号的荐语。公版书目按需安装。bookSearch 共享简繁别名与按需补搜。BookSearchState 按书源隔离查询与反馈。depends on nsh primitives (Clipboard, Image, openUrl, Scroll, computed, effect, signal, Text, View, InputRef), Input from "nsh/base", sipApi, appStore, bookStore, hackerBooks, labs (isQiaomuEbookEnabled), DiscoverNetSourcesTab, Icons, SipButton, SipSpinner
 * [OUTPUT]: exports DiscoverBooksPanel — search-first unified book discovery panel with hero search bar, clipboard book-source import banner, scoped multi-source search results (user-added Legado network sources, Project Gutenberg public-domain EPUBs, Hacker Books rankings/HN reviews, and Labs-gated Qiaomu Ebook Library), and clean browse tabs (including on-demand WeReadChartsPanel)
 * [POS]: 书架内的「发现好书」与全局发现页共用书源和搜索。详情在书目下展开。导航由宿主提供。BookSourceManagerModal 由 SipShell 统一挂载。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { GutenbergShelf } from "./GutenbergShelf";
import { BookEditionResults } from "./BookEditionResults";
import { collectWorks } from "../utils/bookEditions";
import { catalogTerm, publicCatalogs } from "../utils/publicBooks";
import { gutenbergOnShelf, matchingPicks } from "../utils/gutenbergShelf";
import { t } from "../utils/i18n";
import { bookTerms, createAliasLookup, searchVariants } from "../utils/bookSearch";
import { createHorizontalMenuScroll } from "../utils/horizontalMenuScroll";
import { cleanup, Clipboard, computed, effect, Image, openUrl, Scroll, signal, Text, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import { notify, pendingDiscoverBookQuery } from "../store/appStore";
import {
  books,
  bookPlugins,
  bookPluginsLoaded,
  bookServer,
  bookSources,
  bookSourcesLoaded,
  bookSourceSummary,
  discoverBookTab,
  openBookReader,
  openPluginManager,
  openSourceManager,
  opdsCatalogs,
  pendingNetSourceSearch,
  reloadBookPlugins,
  reloadBooks,
  reloadBookSources,
  sourceManagerOpen,
} from "../store/bookStore";
import type {
  ExternalBookCandidate,
  GutenbergResult,
  HackerBookEntry,
  LegadoSearchCandidate,
  LegadoSearchGroup,
  QiaomuEbookCandidate,
} from "../types";
import { isNetBookSourcesEnabled, isQiaomuEbookEnabled } from "../utils/labs";
import { BookSearchState, createBookSearch } from "./BookSearchState";
import { DiscoverNetSourcesTab, NetSearchResultsPanel } from "./DiscoverNetSourcesTab";
import { WeReadChartsPanel } from "./WeReadChartsPanel";
import {
  ExternalBookResultsSection,
  type ExternalSearchBucket,
} from "./DiscoverExternalResults";
import { loadCatalog, visibleBooks, type Catalog, type Ranking } from "./hackerBooks";
import {
  ArrowLeft,
  Blocks,
  BookOpen,
  Download,
  ExternalLink,
  Ico,
  Layers,
  Link2,
  Search,
  X,
} from "./Icons";
import { SipSpinner } from "./SipArt";
import { SipButton } from "./SipButton";

interface HbDetail {
  id: string;
  dz?: string;
  desc?: string;
  stance?: { r?: number; n?: number; c?: number };
  why?: { why?: string[]; fit?: string; warn?: string };
  comments?: { id: number; by?: string; x: string; zh?: string; sv?: string }[];
  related?: string[];
}

type SearchScope = "all" | "net" | "gutenberg" | "hackerbooks" | "qiaomu";
type NetPhase = "idle" | "pending" | "done" | "failed";

const LEGAL_PUBLIC_CATALOGS = [
  ["Standard Ebooks", "https://standardebooks.org/ebooks"],
  ["维基文库", "https://zh.wikisource.org/"],
  ["Open Library", "https://openlibrary.org/"],
] as const;

import {word,linkEdition} from "../shelfHost"
import type {Volume} from "../shelfPlan"
export function DiscoverBooksPanel(p:{origin?:Volume}={}) {
  const origin=p.origin
  const sourceTab = discoverBookTab;
  const sharedQuery = signal("");
  const searchSubmitted = signal(false);
  const searchScope = signal<SearchScope>("all");
  const searchFocused = signal(false);
  let searchInputRef: InputRef | null = null;
  let composing = false;

  const qiaomuVisible = () => isQiaomuEbookEnabled();
  const netSourcesVisible = () => !origin && isNetBookSourcesEnabled();

  // Keep Qiaomu & NetBookSources completely hidden/inactive when Labs flags are off
  effect(() => {
    if (!qiaomuVisible()) {
      if (sourceTab() === "qiaomu") sourceTab.set("gutenberg");
      if (searchScope() === "qiaomu") searchScope.set("all");
    }
    if (!netSourcesVisible()) {
      if (sourceTab() === "net") sourceTab.set("gutenberg");
      if (searchScope() === "net") searchScope.set("all");
      clipUrl.set("");
    }
  });

  // ── Clipboard Book-Source Link Banner ──────────────────────────────────────
  const clipUrl = signal("");
  const clipDismissed = signal(false);
  const clipImporting = signal(false);

  async function detectClipboardSource() {
    try {
      const text = (await Clipboard.readText()).trim();
      if (
        /^https?:\/\/.+(shuyuan|\.json(\?.*)?)$/i.test(text) ||
        text.includes("raw.githubusercontent.com") ||
        /^https?:\/\/github\.com\/[^/\s]+\/[^/\s]+(\/(blob|tree)\/.+)?\/?$/i.test(text)
      ) {
        clipUrl.set(text);
      }
    } catch {
      // clipboard unavailable
    }
  }

  async function importClipboardDirect() {
    const u = clipUrl();
    if (!u || clipImporting()) return;
    clipImporting.set(true);
    try {
      const res = await sipApi.importBookSources({ url: u });
      bookSources.set(res.sources);
      bookSourceSummary.set(res.summary);
      clipDismissed.set(true);
      notify(`✓ 已导入 ${res.added + res.updated} 个书源`);
      if (searchSubmitted() && sharedQuery().trim()) {
        void runNetSearch();
      }
    } catch (e) {
      notify(`导入剪贴板链接失败：${String(e)}`, "error");
    } finally {
      clipImporting.set(false);
    }
  }

  // ── 1. Hacker Books State ──────────────────────────────────────────────────
  const catalog = signal<Catalog | null>(null);
  const hbLoading = signal(true);
  const hbTopics = computed(() => catalog()?.topics ?? []);
  const hbView = signal<Ranking>("best");
  const hbTopic = signal<string>("");
  const hbTopicMenu = createHorizontalMenuScroll(() => hbTopic() || "__all__");
  const hbLists = signal<{ want: string[]; read: string[] }>({ want: [], read: [] });
  const hbDetailBook = signal<HackerBookEntry | null>(null);
  const hbDetailData = signal<HbDetail | null>(null);
  const hbDetailLoading = signal(false);

  // ── 2. Project Gutenberg State ─────────────────────────────────────────────
  const aliasLookup = createAliasLookup(q => sipApi.bookAliases(q));
  const extraNames = signal<string[]>([]);
  let generation = 0;
  cleanup(() => { generation++; netVersion++; extSearchVersion++; });
  function isCurrent(q: string, ticket: number) {
    return generation === ticket && sharedQuery().trim() === q;
  }
  const aiBusy = signal(false);
  const aiGutenberg = signal<GutenbergResult[]>([]);
  const aiBuckets = signal<ExternalSearchBucket[]>([]);
  const imported = signal<Record<string,string>>({});
  const liveImports = computed(() => {
    const ids = new Set(books().map(b => b.id));
    return Object.fromEntries(Object.entries(imported()).filter(([,id]) => ids.has(id)));
  });
  const originalTerm = (q: string) => catalogTerm(publicCatalogs[0].url,q);
  const alternativeNames = computed(() =>
    bookTerms(sharedQuery(), extraNames()).slice(1, 4).join(" · ")
  );
  const gut = createBookSearch<GutenbergResult>(sharedQuery, async q => {
    const term = catalogTerm("https://www.gutenberg.org/",q);
    const terms = [...new Set([q,...bookTerms(q),originalTerm(q)])].filter(x => x !== term);
    return sipApi.gutenbergSearch(term, terms);
  });
  const indexCount = signal(0);
  let installing = false;
  const indexing = signal(false);
  const indexError = signal(false);
  let disposed = false;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { disposed = true; clearTimeout(statusTimer); });
  async function checkIndex() {
    try {
      const status = await sipApi.gutenbergCatalogStatus();
      if (disposed || installing) return;
      indexCount.set(status.count);
      indexing.set(status.busy);
      if (status.busy) statusTimer = setTimeout(() => void checkIndex(), 2000);
    } catch { /* 旧内核仍能在线搜索。 */ }
  }
  void checkIndex();

  async function installIndex() {
    if (indexing()) return;
    installing = true;
    indexing.set(true);
    indexError.set(false);
    try {
      const status = await sipApi.installGutenbergCatalog();
      if (disposed) return;
      indexCount.set(status.count);
      if (searchSubmitted() && (searchScope() === "all" || searchScope() === "gutenberg")) {
        gut.reset();
        void gut.run();
      }
    } catch {
      if (!disposed) indexError.set(true);
    } finally {
      installing = false;
      if (!disposed) indexing.set(false);
    }
  }
  const renderIndex = () => (
    <View class="flex-row items-center flex-wrap gap-2">
      <Text class="flex-1 text-[12px] text-muted-foreground">
        {indexError() ? t("bookSearch.failed") : indexCount()
          ? t("bookSearch.ready", { n: indexCount() }) : t("bookSearch.size")}
      </Text>
      <SipButton testID="gutenberg-index-install" size="xs" variant="secondary"
        icon={Download} label={indexCount() ? t("bookSearch.update") : t("bookSearch.install")}
        loading={indexing} loadingLabel={t("bookSearch.building")} safetyTimeoutMs={0}
        onPress={() => void installIndex()} />
    </View>
  );

  const gutDownloadingId = signal<string | null>(null);
  const gutImportedMap = computed(() => gutenbergOnShelf(books()));

  // ── 3. Network Book Sources (Legado) State ─────────────────────────────────
  const netPhase = signal<NetPhase>("idle");
  const netGroups = signal<LegadoSearchGroup[]>([]);
  const netSearchedCount = signal(0);
  const netError = signal("");
  let netVersion = 0;
  let netActiveQuery = "";
  const netAddingKey = signal<string | null>(null);
  const netOpeningKey = signal<string | null>(null);
  const netAddedMap = signal<Record<string, string>>({});

  effect(() => {
    const nq = pendingNetSourceSearch();
    if (nq !== null) {
      pendingNetSourceSearch.set(null);
      if (!netSourcesVisible()) return;
      setQuery(nq);
      searchSubmitted.set(true);
      searchScope.set("net");
      sourceTab.set("net");
      void runNetSearch();
    }
  });

  async function addAndOpenNetCandidate(key: string, cand: LegadoSearchCandidate, existingId?: string | null) {
    const knownId = existingId || netAddedMap()[key];
    if (knownId) {
      void openBookReader(knownId);
      return;
    }
    if (netOpeningKey() || netAddingKey()) return;
    netOpeningKey.set(key);
    try {
      const res = await sipApi.addBookFromSource({
        sourceUrl: cand.sourceUrl,
        bookUrl: cand.bookUrl,
        title: cand.name,
        author: cand.author,
        intro: cand.intro,
        coverUrl: cand.coverUrl,
      });
      netAddedMap.update((m) => ({ ...m, [key]: res.bookId }));
      await reloadBooks();
      if (res.autoSwitchedFrom) {
        notify(`原榜单链接已失效，已自动从「${res.sourceName || "其他书源"}」打开《${res.title}》`);
      }
      await openBookReader(res.bookId);
    } catch (e) {
      notify(`打开书籍失败：${String(e).replace(/^Error:\s*/i, "")}`, "error");
    } finally {
      netOpeningKey.set(null);
    }
  }

  function resetNetSearch() {
    netVersion++;
    netActiveQuery = "";
    netPhase.set("idle");
    netGroups.set([]);
    netSearchedCount.set(0);
    netError.set("");
  }

  async function runNetSearch() {
    const q = sharedQuery().trim();
    if (!netSourcesVisible() || !q || bookSourceSummary().total === 0) return;
    if (netActiveQuery === q && netPhase() === "pending") return;
    const ticket = ++netVersion;
    netActiveQuery = q;
    netPhase.set("pending");
    netGroups.set([]);
    netSearchedCount.set(0);
    netError.set("");
    try {
      let count = 0;
      const res = await searchVariants<LegadoSearchGroup>(q, async term => {
        const response = await sipApi.searchBookSources(term, 8);
        count = Math.max(count, response.searchedSources);
        return { results: response.groups };
      }, group => group.key, () => ticket === netVersion && netSourcesVisible() && sharedQuery().trim() === q);
      if (ticket !== netVersion || sharedQuery().trim() !== q) return;
      netGroups.set(res.results);
      netSearchedCount.set(count);
      netPhase.set("done");
    } catch (e) {
      if (ticket !== netVersion || sharedQuery().trim() !== q) return;
      netError.set(String(e || ""));
      netPhase.set("failed");
    }
  }

  async function addNetCandidate(key: string, cand: LegadoSearchCandidate) {
    if (netAddingKey()) return;
    netAddingKey.set(key);
    try {
      const res = await sipApi.addBookFromSource({
        sourceUrl: cand.sourceUrl,
        bookUrl: cand.bookUrl,
        title: cand.name,
        author: cand.author,
        intro: cand.intro,
        coverUrl: cand.coverUrl,
      });
      netAddedMap.update((m) => ({ ...m, [key]: res.bookId }));
      await reloadBooks();
      if (res.autoSwitchedFrom) {
        notify(`原榜单链接已失效，已自动从「${res.sourceName || "其他书源"}」加入《${res.title}》（${res.chapterCount} 章）`);
      } else {
        notify(`✓ 《${res.title}》已加入书架（${res.chapterCount} 章）`);
      }
    } catch (e) {
      notify(`加入书架失败：${String(e).replace(/^Error:\s*/i, "")}`, "error");
    } finally {
      netAddingKey.set(null);
    }
  }

  // ── 5. External Book Plugins & OPDS 1.2 State ──────────────────────────────
  const extBuckets = signal<ExternalSearchBucket[]>([]);
  let extSearchVersion = 0;
  const visibleSource = (b: ExternalSearchBucket) => b.kind === "opds"
    ? opdsCatalogs().some(c => c.enabled && c.id === b.id)
    : searchScope() === "all" && bookPlugins().some(p => p.enabled && p.manifest.id === b.id);
  const visibleBuckets = computed(() => extBuckets().filter(visibleSource));
  const works = computed(() => {
    const picks = searchSubmitted() && sharedQuery().trim() ? matchingPicks(sharedQuery(),"all","all")
      .slice(0,25).map(b => ({...b,format:"epub",coverUrl:"",pageUrl:""})) : [];
    return collectWorks([...gut.results(),...picks,...aiGutenberg()],
      [...visibleBuckets(),...aiBuckets().filter(visibleSource)],gutImportedMap(),liveImports(),sharedQuery());
  });
  const canExpand = () => sharedQuery().trim().length <= 64 && /[\u3400-\u9fff]/.test(sharedQuery()) && sharedQuery().trim().length >= 2
    && gut.phase() !== "idle" && /[\u3400-\u9fff]/.test(originalTerm(sharedQuery())) && !extraNames().length
    && !gut.busy() && !visibleBuckets().some(b => b.phase === "pending");
  async function supplement() {
    if (aiBusy()) return;
    const ticket = generation, q = sharedQuery().trim(), ver = extSearchVersion;
    const valid = () => isCurrent(q,ticket) && ver === extSearchVersion;
    aiBusy.set(true);
    try {
      const names = await aliasLookup.get(q);
      if (!valid()) return;
      const term = names.find(n => /[a-z]/i.test(n) && !/[\u3400-\u9fff]/.test(n));
      if (!term) { aliasLookup.reset(); notify(t("publicBooks.noAlias")); return; }
      extraNames.set([term]);
      const sources = visibleBuckets().filter(b => b.kind === "opds" && b.phase === "done" && !b.authRequired);
      const responses = await Promise.allSettled([
        sipApi.gutenbergSearch(term).then(r => { if (valid()) aiGutenberg.set(r.results); }),
        ...sources.map(async b => {
          const r = await sipApi.searchOpdsCatalog(b.id,term);
          if (valid()) aiBuckets.update(rows => [...rows,{...b,results:r.results}]);
        }),
      ]);
      if (valid() && responses.every(r => r.status === "rejected")) {
        extraNames.set([]);
        notify(t("publicBooks.failed"),"error");
      }
    } finally { if (valid()) aiBusy.set(false); }
  }


  async function detectClipboardPluginManifest() {
    try {
      const text = (await Clipboard.readText()).trim();
      if (
        text.startsWith("sip://install-book-plugin?") ||
        /^https?:\/\/.+\.sip-book-plugin\.json(\?.*)?$/i.test(text)
      ) {
        if (!clipUrl()) clipUrl.set(text);
      }
    } catch {
      // clipboard unavailable
    }
  }

  function resetExternalSearch() {
    extSearchVersion++;
    extBuckets.set([]);
  }

  function runExternalBucketSearch(bucket: ExternalSearchBucket, q: string, version: number) {
    const trimmed = q.trim();
    if (!trimmed) return;
    extBuckets.update((list) =>
      list.map((b) =>
        b.key === bucket.key
          ? { ...b, phase: "pending", error: undefined, authRequired: false }
          : b
      )
    );
    const url = opdsCatalogs().find(c => c.id === bucket.id)?.url || "";
    const term = catalogTerm(url,trimmed);
    const req = bucket.kind === "opds" && publicCatalogs.some(c => c.url.replace(/\/+$/, "") === url.replace(/\/+$/, ""))
      ? sipApi.searchOpdsCatalog(bucket.id,term).then(r => ({...r,authRequired:false,error:""}))
      : searchVariants<ExternalBookCandidate>(
      term,
      term => bucket.kind === "plugin"
        ? sipApi.searchBookPlugin({ id: bucket.id, query: term, page: 1, limit: 20 })
        : sipApi.searchOpdsCatalog(bucket.id, term),
      item => item.downloadUrl || item.id,
      () => version === extSearchVersion && sharedQuery().trim() === trimmed,
    );
    void req
      .then((res) => {
        if (version !== extSearchVersion) return;
        extBuckets.update((list) =>
          list.map((b) =>
            b.key === bucket.key
              ? {
                  ...b,
                  phase: res.error && !res.results.length ? "failed" : "done",
                  results: res.results ?? [],
                  authRequired: Boolean(res.authRequired),
                  error: res.error,
                }
              : b
          )
        );
      })
      .catch((e) => {
        if (version !== extSearchVersion) return;
        extBuckets.update((list) =>
          list.map((b) =>
            b.key === bucket.key
              ? { ...b, phase: "failed", results: [], error: String(e) }
              : b
          )
        );
      });
  }

  async function runAllExternalSearches(q: string, onlyCatalogs = false) {
    const ver = ++extSearchVersion;
    aiBuckets.set([]);
    aiGutenberg.set([]);
    extraNames.set([]);
    aiBusy.set(false);
    // 每次检索重读插件列表：命令行或 MCP 装好、停用的插件无需重启即可生效。
    await reloadBookPlugins();
    if (ver !== extSearchVersion || sharedQuery().trim() !== q) return;
    const enabledPlugins = onlyCatalogs ? [] : bookPlugins().filter((p) => p.enabled);
    // 已保存的古腾堡预设复用同屏的本地结果，保留用户配置。
    const enabledOpds = opdsCatalogs().filter(c => c.enabled &&
      !/^https?:\/\/(?:www\.)?gutenberg\.org\/ebooks(?:\/search)?\.opds\/?$/i.test(c.url));
    const buckets: ExternalSearchBucket[] = [
      ...enabledPlugins.map((p) => ({
        key: `plugin:${p.manifest.id}`,
        id: p.manifest.id,
        kind: "plugin" as const,
        name: p.manifest.name,
        phase: "pending" as const,
        results: [],
      })),
      ...enabledOpds.map((c) => ({
        key: `opds:${c.id}`,
        id: c.id,
        kind: "opds" as const,
        name: c.name,
        accountScoped: !!c.username || !!c.hasPassword,
        phase: "pending" as const,
        results: [],
      })),
    ];
    extBuckets.set(buckets);
    for (const b of buckets) {
      runExternalBucketSearch(b, q, ver);
    }
  }

  effect(() => {
    if (!bookPluginsLoaded()) {
      void reloadBookPlugins();
    }
    void detectClipboardPluginManifest();
  });

  // ── 4. Qiaomu Ebook Library (Labs-gated) State ─────────────────────────────
  const qmChecked = signal(false);
  const qmActivated = signal(false);
  const qmProfile = signal<Record<string, unknown> | null>(null);
  const qmCodeInput = signal("");
  const qmActivating = signal(false);
  const qm = createBookSearch<QiaomuEbookCandidate>(sharedQuery, q => {
    const ticket = generation;
    return searchVariants<QiaomuEbookCandidate>(q, term => sipApi.qiaomuEbookSearch(term),
      item => item.id, () => isCurrent(q, ticket) && qiaomuVisible() && qmActivated());
  });
  const qmFormatFilter = signal("all");
  const qmDownloadingId = signal<string | null>(null);
  const qmImportedMap = signal<Record<string, string>>({});

  async function ensureQiaomuStatus() {
    if (!qiaomuVisible() || qmChecked()) return;
    qmChecked.set(true);
    try {
      const st = await sipApi.qiaomuEbookStatus();
      qmActivated.set(st.activated);
      qmProfile.set(st.profile ?? null);
    } catch {
      qmActivated.set(false);
    }
  }

  effect(() => {
    if (qiaomuVisible() && (sourceTab() === "qiaomu" || searchScope() === "qiaomu")) {
      void ensureQiaomuStatus();
    }
  });

  // ── Query & Unified Search Controller ──────────────────────────────────────
  function setQuery(q: string) {
    const trimmed = q.trim();
    if (sharedQuery().trim() !== trimmed) {
      generation++;
      aliasLookup.reset();
      extraNames.set([]);
      aiGutenberg.set([]);
      aiBuckets.set([]);
      aiBusy.set(false);
      gut.reset();
      qm.reset();
      resetNetSearch();
      resetExternalSearch();
      hbDetailBook.set(null);
      if (trimmed === "") {
        searchSubmitted.set(false);
      }
    }
    sharedQuery.set(q);
  }

  function clearSearchAndBrowse() {
    setQuery("");
    searchSubmitted.set(false);
  }

  function runUnifiedSearch(preferredScope?: SearchScope) {
    const q = sharedQuery().trim();
    if (!q) return;

    let scope: SearchScope;
    if (preferredScope) {
      scope = preferredScope === "qiaomu" && !qiaomuVisible() ? "all" : preferredScope;
    } else if (searchSubmitted()) {
      scope = searchScope() === "qiaomu" && !qiaomuVisible() ? "all" : searchScope();
    } else {
      const tab = sourceTab();
      if (tab === "net") scope = "net";
      else if (tab === "gutenberg") scope = "gutenberg";
      else if (tab === "qiaomu" && qiaomuVisible()) scope = "qiaomu";
      else scope = "all";
    }

    searchScope.set(scope);
    searchSubmitted.set(true);

    if (scope === "all") {
      if (netSourcesVisible() && bookSourceSummary().total > 0) void runNetSearch();
      void gut.run();
      void runAllExternalSearches(q);
      if (qiaomuVisible()) {
        void ensureQiaomuStatus().then(() => {
          if (qiaomuVisible() && qmActivated() && sharedQuery().trim() === q && searchSubmitted()) {
            void qm.run();
          }
        });
      }
    } else if (scope === "net" && netSourcesVisible()) {
      if (bookSourceSummary().total > 0) void runNetSearch();
      if (gut.phase() === "idle") void gut.run();
    } else if (scope === "gutenberg") {
      void gut.run();
      void runAllExternalSearches(q,true);
      if (netSourcesVisible() && bookSourceSummary().total > 0 && netPhase() === "idle") void runNetSearch();
    } else if (scope === "qiaomu" && qiaomuVisible()) {
      void ensureQiaomuStatus().then(() => {
        if (qiaomuVisible() && qmActivated() && sharedQuery().trim() === q && searchSubmitted()) {
          void qm.run();
        }
      });
    }
  }

  function switchSearchScope(next: SearchScope) {
    if (next === "qiaomu" && !qiaomuVisible()) return;
    if (next === "net" && !netSourcesVisible()) return;
    searchScope.set(next);
    const q = sharedQuery().trim();
    if (!q) return;
    if (next === "all" || next === "gutenberg") {
      if (!extBuckets().length || (next === "all" && bookPlugins().some(p => p.enabled && !extBuckets().some(b => b.kind === "plugin" && b.id === p.manifest.id)))) {
        void runAllExternalSearches(q,next === "gutenberg");
      }
    }
    if (netSourcesVisible() && (next === "all" || next === "net") && bookSourceSummary().total > 0 && netPhase() === "idle") {
      void runNetSearch();
    }
    if ((next === "all" || next === "gutenberg") && gut.phase() === "idle") {
      void gut.run();
    }
    if ((next === "all" || next === "qiaomu") && qiaomuVisible()) {
      void ensureQiaomuStatus().then(() => {
        if (
          qiaomuVisible() &&
          qmActivated() &&
          sharedQuery().trim() === q &&
          searchSubmitted() &&
          qm.phase() === "idle"
        ) {
          void qm.run();
        }
      });
    }
  }

  // Handle external deep-link query from Discover / Command palette
  effect(() => {
    const pq = pendingDiscoverBookQuery();
    if (pq !== null) {
      pendingDiscoverBookQuery.set(null);
      if (typeof pq !== "string") {
        sourceTab.set("gutenberg");
        setQuery(pq.title);
        runUnifiedSearch("all");
        return;
      }
      sourceTab.set("hackerbooks");
      setQuery(pq);
      searchSubmitted.set(false);
      hbView.set("best");
      hbTopic.set("");
    }
  });

  // Auto-run network search right after user imports sources from modal while searching
  let wasManagerOpen = sourceManagerOpen();
  effect(() => {
    const isOpen = sourceManagerOpen();
    if (wasManagerOpen && !isOpen) {
      if (
        searchSubmitted() &&
        sharedQuery().trim() &&
        bookSourceSummary().total > 0 &&
        netPhase() === "idle"
      ) {
        void runNetSearch();
      }
    }
    wasManagerOpen = isOpen;
  });

  // Initial mount loads
  async function ensureHackerBooksLoaded() {
    hbLoading.set(true);
    try {
      const [data, lists] = await Promise.all([loadCatalog(), sipApi.hackerbooksLists()]);
      hbLists.set(lists);
      catalog.set(data);
    } catch {
      catalog.set(null);
    } finally {
      hbLoading.set(false);
    }
  }

  void ensureHackerBooksLoaded();
  let netBootstrapped = false;
  effect(() => {
    if (!netSourcesVisible() || netBootstrapped) return;
    netBootstrapped = true;
    if (!bookSourcesLoaded()) {
      void reloadBookSources();
    }
    void detectClipboardSource();
  });

  const visibleHbBooks = visibleBooks(catalog, sharedQuery, hbTopic, hbView, hbLists, extraNames);
  const emptyList = () => hbView() === "mine" && !hbLists().want.length && !hbLists().read.length;

  const usableSourceCount = computed(
    () => bookSourceSummary().fast + bookSourceSummary().stable
  );

  const anyRemoteSearchBusy = computed(() => {
    if (!searchSubmitted()) return false;
    const scope = searchScope();
    if (scope === "net") return netPhase() === "pending";
    if (scope === "gutenberg") return gut.busy() || visibleBuckets().some(b => b.phase === "pending");
    if (scope === "qiaomu") return qm.busy();
    if (scope === "hackerbooks") return false;
    const extBusy = extBuckets().some((b) => b.phase === "pending");
    return netPhase() === "pending" || gut.busy() || extBusy || (qiaomuVisible() && qm.busy());
  });

  const filteredQmResults = computed(() => {
    const f = qmFormatFilter();
    return qm.results().filter((r) => f === "all" || r.format.toLowerCase() === f);
  });

  const heroPlaceholder = () =>
    sourceTab() === "gutenberg" && !searchSubmitted() ? t("gutenbergShelf.hint") :
    !netSourcesVisible()
      ? "搜书名或作者（公版书库与精选书单）…"
      : bookSourceSummary().total > 0
        ? "搜书名或作者，同时查找网络书源、公版书库与书单…"
        : "搜书名或作者（公版书库与书单；添加网络书源可搜更多书）…";

  async function openHbDetail(book: HackerBookEntry) {
    if (hbDetailBook()?.id === book.id) {
      hbDetailBook.set(null);
      return;
    }
    hbDetailBook.set(book);
    hbDetailData.set(null);
    hbDetailLoading.set(true);
    try {
      const res = await sipApi.hackerbooksFetch("detail", book.id);
      if (hbDetailBook()?.id === book.id) hbDetailData.set(res.data as HbDetail);
    } catch (e) {
      notify(`加载图书详情失败：${String(e)}`, "error");
    } finally {
      if (hbDetailBook()?.id === book.id) hbDetailLoading.set(false);
    }
  }

  async function toggleHbList(workId: string, kind: "want" | "read") {
    try {
      const next = await sipApi.hackerbooksToggleList(workId, kind);
      hbLists.set(next);
    } catch (e) {
      notify(`更新清单失败：${String(e)}`, "error");
    }
  }

  async function downloadGutenberg(item: Pick<GutenbergResult, "id" | "title" | "author">) {
    if (gutDownloadingId()) return;
    gutDownloadingId.set(item.id);
    try {
      const res = await sipApi.gutenbergDownload(item.id, item.title, item.author);
      await reloadBooks();
      notify(t("gutenbergShelf.added", { title: res.book.title }));
    } catch (e) {
      notify(t("gutenbergShelf.failed", { error: String(e) }), "error");
    } finally {
      gutDownloadingId.set(null);
    }
  }

  async function downloadQiaomu(item: QiaomuEbookCandidate) {
    if (qmDownloadingId()) return;
    qmDownloadingId.set(item.id);
    try {
      const res = await sipApi.qiaomuEbookDownload({
        candidateId: item.id,
        title: item.title,
        author: item.author,
      });
      qmImportedMap.update((m) => ({ ...m, [item.id]: res.book.id }));
      await reloadBooks();
      if(origin)await linkEdition(origin,res.book.id)
      else notify(`已加入书架：《${res.book.title}》`);
    } catch (e) {
      notify(`下载失败：${String(e)}`, "error");
    } finally {
      qmDownloadingId.set(null);
    }
  }

  // ── Reusable Sub-Blocks ────────────────────────────────────────────────────
  const inlineHbDetail = (item: () => HackerBookEntry) => (
    <If when={hbDetailBook()?.id === item().id ? hbDetailBook() : null}>
      {(b) => (
        <View class="border-t border-border bg-sidebar p-5 gap-3.5">
          <View class="flex-row items-start justify-between gap-3">
            <View class="flex-1 min-w-0 gap-1">
              <Text class="text-[16px] font-bold text-foreground">
                {b().tz || b().t}
              </Text>
              <Text class="text-[12px] text-muted-foreground">
                {(b().a || []).join(", ")} {b().y ? `· ${b().y}` : ""}
              </Text>
            </View>
            <View
              testID="hb-detail-close"
              onPress={() => hbDetailBook.set(null)}
              role="button"
              style={{ cursor: "pointer" }}
              class="p-1 rounded hover:bg-accent active:opacity-75"
            >
              <Ico icon={X} size={15} class="text-muted-foreground" />
            </View>
          </View>

          <View class="flex-row flex-wrap gap-2">
            <If when={netSourcesVisible()}>
              <If
                when={bookSourceSummary().total > 0}
                else={
                  <SipButton
                    label="添加书源搜此书"
                    icon={Layers}
                    variant="primary"
                    size="sm"
                    onPress={openSourceManager}
                  />
                }
              >
                <SipButton
                  label="在网络书源搜"
                  icon={Search}
                  variant="primary"
                  size="sm"
                  onPress={() => {
                    setQuery(b().tz || b().t);
                    runUnifiedSearch("net");
                  }}
                />
              </If>
            </If>
            <SipButton
              label="搜公版书"
              icon={Search}
              variant="secondary"
              size="sm"
              onPress={() => {
                setQuery([b().t, b().a?.[0]].filter(Boolean).join(" "));
                runUnifiedSearch("gutenberg");
              }}
            />
            <If when={qiaomuVisible()}>
              <SipButton
                label="在乔木书库搜"
                icon={Search}
                variant="secondary"
                size="sm"
                onPress={() => {
                  setQuery(b().tz || b().t);
                  runUnifiedSearch("qiaomu");
                }}
              />
            </If>
            <SipButton
              label="豆瓣读书"
              icon={ExternalLink}
              variant="secondary"
              size="sm"
              onPress={() =>
                void openUrl(
                  `https://www.douban.com/search?cat=1001&q=${encodeURIComponent(b().tz || b().t)}`
                )
              }
            />
            <SipButton
              label="微信读书"
              icon={ExternalLink}
              variant="secondary"
              size="sm"
              onPress={() =>
                void openUrl(
                  `https://weread.qq.com/web/search/global?keyword=${encodeURIComponent(b().tz || b().t)}`
                )
              }
            />
          </View>

          <If when={hbDetailLoading()}>
            <View class="py-4 flex-row items-center gap-2">
              <SipSpinner size={14} />
              <Text class="text-[12px] text-muted-foreground">正在加载 HN 读者评论与阅读建议…</Text>
            </View>
          </If>

          <If when={!hbDetailLoading() ? hbDetailData() : null}>
            {(det) => (
              <View class="gap-3">
                <If when={Boolean(det().dz || det().desc)}>
                  <Text class="text-[12.5px] leading-[20px] text-foreground">
                    {det().dz || det().desc}
                  </Text>
                </If>
                <If when={Boolean(det().why?.why?.length)}>
                  <View class="rounded-xl bg-card border border-border p-3.5 gap-1.5">
                    <Text class="text-[12px] font-semibold text-foreground">
                      为什么值得一读
                    </Text>
                    <Each of={det().why?.why || []}>
                      {(pt) => (
                        <Text class="text-[12px] leading-[18px] text-muted-foreground">
                          • {pt()}
                        </Text>
                      )}
                    </Each>
                  </View>
                </If>
                <If when={Boolean(det().comments?.length)}>
                  <View class="gap-2">
                    <Text class="text-[12px] font-semibold text-foreground">
                      Hacker News 精选书评
                    </Text>
                    <Each of={(det().comments || []).slice(0, 3)}>
                      {(c) => (
                        <View class="rounded-xl bg-card border border-border p-3 gap-1">
                          <Text class="text-[11px] font-medium text-muted-foreground">
                            {c().by || "HN 读者"} {c().sv === "c" ? "· 批判视角" : "· 推荐"}
                          </Text>
                          <Text class="text-[12px] leading-[19px] text-foreground">
                            {c().zh || c().x}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            )}
          </If>
        </View>
      )}
    </If>
  );

  const renderHbRows = () => (
    <View class="rounded-2xl border border-border overflow-hidden bg-card">
      <Each of={visibleHbBooks()}>
        {(item) => {
          const isWant = () => hbLists().want.includes(item().id);
          const isRead = () => hbLists().read.includes(item().id);
          const coverUrl = () =>
            bookServer() && (item().c ?? 0) > 0
              ? `${bookServer()!.baseUrl}/hackerbooks/${item().c}`
              : "";
          return (
            <View class="border-b border-border">
              <View class="flex-row items-center gap-3.5 px-4 py-3 hover:bg-accent">
                <View
                  testID={`hb-book-${item().id}`}
                  onPress={() => void openHbDetail(item())}
                  role="button"
                  style={{ cursor: "pointer" }}
                  class="flex-1 min-w-0 flex-row items-center gap-3.5 active:opacity-75"
                >
                  <View
                    class="rounded-md overflow-hidden bg-muted items-center justify-center"
                    style={{ width: 42, height: 60, flexShrink: 0 }}
                  >
                    <If
                      when={Boolean(coverUrl())}
                      else={<Ico icon={BookOpen} size={16} class="text-muted-foreground" />}
                    >
                      <Image src={coverUrl()} style={{ width: 42, height: 60 }} class="object-cover" />
                    </If>
                  </View>
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="line-clamp-1 text-[13.5px] font-semibold text-foreground">
                      {item().tz || item().t}
                      {item().tz && item().tz !== item().t ? ` · ${item().t}` : ""}
                    </Text>
                    <Text class="line-clamp-1 text-[11.5px] text-muted-foreground">
                      {(item().a || []).join(", ")}
                      {item().y ? ` · ${item().y}` : ""}
                      {item().u ? ` · HN ${item().u} 次提及` : ""}
                    </Text>
                    <If when={Boolean(item().w)}>
                      <Text class="line-clamp-1 text-[11.5px] text-muted-foreground">{item().w}</Text>
                    </If>
                  </View>
                </View>
                <View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
                  <View
                    onPress={() => void toggleHbList(item().id, "want")}
                    role="button"
                    style={{ cursor: "pointer" }}
                    class={
                      isWant()
                        ? "rounded-md border border-transparent bg-sip-dot/12 px-2 py-1 active:opacity-75"
                        : "rounded-md border border-border px-2 py-1 hover:bg-muted active:opacity-75"
                    }
                  >
                    <Text
                      class={
                        isWant()
                          ? "text-[11px] font-semibold text-sip-accent"
                          : "text-[11px] text-muted-foreground"
                      }
                    >
                      {isWant() ? "✓ 想读" : "想读"}
                    </Text>
                  </View>
                  <View
                    onPress={() => void toggleHbList(item().id, "read")}
                    role="button"
                    style={{ cursor: "pointer" }}
                    class={
                      isRead()
                        ? "rounded-md border border-transparent bg-primary px-2 py-1 active:opacity-75"
                        : "rounded-md border border-border px-2 py-1 hover:bg-muted active:opacity-75"
                    }
                  >
                    <Text
                      class={
                        isRead()
                          ? "text-[11px] font-medium text-primary-foreground"
                          : "text-[11px] text-muted-foreground"
                      }
                    >
                      {isRead() ? "✓ 读过" : "读过"}
                    </Text>
                  </View>
                </View>
              </View>
              {inlineHbDetail(item)}
            </View>
          );
        }}
      </Each>
    </View>
  );

  const renderGutenbergResults = () => (
    <View class="gap-3">
      <If when={!indexCount() || indexError()}>{renderIndex()}</If>
      <If when={works().length > 0}>
        <BookEditionResults link={origin?id=>linkEdition(origin,id):undefined} rows={works} imported={(key,id) => imported.update(m => ({...m,[key]:id}))} />
      </If>
      <If when={visibleBuckets().some(b => b.phase === "pending") || gut.busy()}>
        <Text class="text-[12px] text-muted-foreground">{t("publicBooks.searching")} {[
          ...(gut.busy() ? ["Project Gutenberg"] : []),
          ...visibleBuckets().filter(b => b.phase === "pending").map(b => b.name)
        ].join(" · ")}</Text>
      </If>
      <ExternalBookResultsSection buckets={() => visibleBuckets().filter(b => b.phase === "failed" || b.authRequired)}
        onRetryBucket={b => runExternalBucketSearch(b,sharedQuery(),extSearchVersion)} />
      <If when={gut.phase() === "failed" && (works().length > 0 || visibleBuckets().some(b => b.phase === "failed"))}>
        <SipButton label={t("publicBooks.retry")} onPress={gut.run} size="xs" variant="ghost" />
      </If>
      <If when={!works().length && !visibleBuckets().some(b => b.phase === "pending" || b.phase === "failed")
        && !gut.busy() && gut.phase() !== "idle" && !aiBusy()}>
        <BookSearchState phase={gut.phase} retry={gut.run} reset={clearSearchAndBrowse} />
      </If>
      <If when={canExpand() || aiBusy()}>
        <View class="flex-row items-center gap-2 flex-wrap">
          <SipButton testID="book-ai-supplement" label={t("publicBooks.ai")} loading={aiBusy}
            size="xs" variant="secondary" onPress={() => void supplement()} />
          <Text class="text-[11px] text-muted-foreground">{t("publicBooks.privacy")}</Text>
        </View>
      </If>
    </View>
  );

  const renderQiaomuActivation = () => (
    <View class="rounded-2xl border border-border bg-muted p-6 gap-3 max-w-[560px]">
      <Text class="text-[14px] font-semibold text-foreground">
        激活乔木书库（可选）
      </Text>
      <Text class="text-[12px] leading-[19px] text-muted-foreground">
        输入 QM- 开头的激活码，即可搜索并导入书籍。激活码保存在本机。
      </Text>
      <View class="flex-row items-center gap-2 mt-1">
        <View class="flex-1 min-w-0">
          <Input
            value={qmCodeInput()}
            onChange={(e) => qmCodeInput.set(e.value)}
            placeholder="QM-XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
            class="h-9 rounded-lg border border-border bg-card px-3 text-[12.5px] text-foreground"
          />
        </View>
        <SipButton
          label="激活"
          loadingLabel="验证中…"
          loading={() => qmActivating()}
          size="sm"
          variant="primary"
          onPress={async () => {
            qmActivating.set(true);
            try {
              const res = await sipApi.qiaomuEbookActivate(qmCodeInput());
              qmActivated.set(res.activated);
              qmProfile.set(res.profile ?? null);
              qmCodeInput.set("");
              notify("乔木书库已激活");
            } catch (e) {
              notify(String(e), "error");
            } finally {
              qmActivating.set(false);
            }
          }}
        />
      </View>
    </View>
  );

  const renderQiaomuStatusBar = () => (
    <View class="flex-row items-center justify-between flex-wrap gap-2 rounded-xl border border-border bg-muted px-4 py-2.5">
      <Text class="text-[12px] text-muted-foreground">
        乔木书库已连接
        {qmProfile()?.remainingToday !== undefined
          ? ` · 今日剩余额度：${String(qmProfile()?.remainingToday)}`
          : ""}
      </Text>
      <View class="flex-row items-center flex-wrap gap-2">
        {["all", "epub", "pdf", "mobi", "azw3"].map((fmt) => (
          <View
            onPress={() => qmFormatFilter.set(fmt)}
            role="button"
            style={{ cursor: "pointer" }}
            class={
              qmFormatFilter() === fmt
                ? "rounded border border-transparent bg-primary px-2 py-0.5"
                : "rounded border border-border hover:bg-accent px-2 py-0.5 active:opacity-75"
            }
          >
            <Text
              class={
                qmFormatFilter() === fmt
                  ? "text-[10.5px] font-medium text-primary-foreground uppercase"
                  : "text-[10.5px] text-muted-foreground uppercase"
              }
            >
              {fmt === "all" ? "全部" : fmt}
            </Text>
          </View>
        ))}
        <SipButton
          label="退出激活"
          size="xs"
          variant="secondary"
          onPress={async () => {
            await sipApi.qiaomuEbookLogout();
            qmActivated.set(false);
            qm.reset();
            notify("已清除乔木书库凭证");
          }}
        />
      </View>
    </View>
  );

  const renderQiaomuResults = () => (
    <View class="gap-3">
      <If when={filteredQmResults().length === 0 && qm.phase() !== "idle"}>
        <BookSearchState
          phase={qm.phase}
          retry={qm.run}
          title={qm.results().length ? "没有这种格式的图书" : undefined}
          hint={qm.results().length ? "其他格式下有匹配的图书。" : undefined}
          action={qm.results().length ? "显示全部格式" : undefined}
          reset={() => (qm.results().length ? qmFormatFilter.set("all") : clearSearchAndBrowse())}
        />
      </If>
      <If when={filteredQmResults().length > 0}>
        <View class="rounded-2xl border border-border overflow-hidden bg-card">
          <Each of={filteredQmResults()}>
            {(item) => {
              const importedId = () => qmImportedMap()[item().id];
              const busy = () => qmDownloadingId() === item().id;
              return (
                <View class="flex-row items-center gap-3.5 px-4 py-3 border-b border-border hover:bg-accent">
                  <View
                    class="rounded overflow-hidden bg-muted items-center justify-center"
                    style={{ width: 42, height: 60, flexShrink: 0 }}
                  >
                    <If
                      when={Boolean(item().coverUrl)}
                      else={<Ico icon={BookOpen} size={15} class="text-muted-foreground" />}
                    >
                      <Image src={item().coverUrl!} style={{ width: 42, height: 60 }} class="object-cover" />
                    </If>
                  </View>
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="line-clamp-1 text-[13.5px] font-semibold text-foreground">
                      {item().title}
                    </Text>
                    <Text class="line-clamp-1 text-[11.5px] text-muted-foreground">
                      {item().author || "未知作者"} · {item().format.toUpperCase()}
                      {item().size ? ` · ${item().size}` : ""}
                      {item().year ? ` · ${item().year}` : ""}
                    </Text>
                  </View>
                  <View style={{ flexShrink: 0 }}>
                    <If
                      when={Boolean(importedId())}
                      else={
                        <SipButton
                          label={origin?word("confirm"):"下载入架"}
                          loadingLabel="下载校验中…"
                          loading={() => busy()}
                          icon={Download}
                          size="sm"
                          variant="primary"
                          disabled={() => Boolean(qmDownloadingId()) && !busy()}
                          onPress={() => void downloadQiaomu(item())}
                        />
                      }
                    >
                      <SipButton
                        label={origin?word("link"):"打开阅读"}
                        icon={BookOpen}
                        size="sm"
                        variant="secondary"
                        onPress={() => origin?void linkEdition(origin,importedId()!).catch(e=>notify(String(e),"error")):void openBookReader(importedId()!)}
                      />
                    </If>
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );

  // Scope labels / counts
  const netScopeMeta = () => {
    if (bookSourceSummary().total === 0) return "未添加";
    if (netPhase() === "pending") return "…";
    if (netPhase() === "done") return String(netGroups().length);
    return "";
  };
  const gutScopeMeta = () => {
    if (gut.busy() || visibleBuckets().some(b => b.phase === "pending")) return "…";
    if (gut.phase() === "done") return String(works().length);
    return "";
  };
  const qmScopeMeta = () => {
    if (!qmActivated()) return "未激活";
    if (qm.phase() === "pending") return "…";
    if (qm.phase() === "done") return String(filteredQmResults().length);
    return "";
  };

  if(origin){sharedQuery.set(origin.title);runUnifiedSearch('all')}
  return (
    <View testID="discover-books-panel" class="gap-5 relative">
      {/* ── Always-Visible Hero Search Bar ─────────────────────────────────── */}
      <View class="gap-2.5">
        <View class="flex-row items-center gap-2">
          <View
            class={
              searchFocused()
                ? "flex-1 min-w-0 h-10 flex-row items-center gap-2 rounded-xl border border-sip-dot/45 bg-card pl-3 pr-1.5"
                : "flex-1 min-w-0 h-10 flex-row items-center gap-2 rounded-xl border border-border bg-card pl-3 pr-1.5"
            }
          >
            <Ico icon={Search} size={15} class="text-muted-foreground" />
            <Input
              ref={(ref) => {
                searchInputRef = ref;
              }}
              testID="discover-book-query"
              value={sharedQuery()}
              placeholder={heroPlaceholder()}
              accessibilityLabel="搜索图书"
              onFocus={() => searchFocused.set(true)}
              onBlur={() => {
                searchFocused.set(false);
                composing = false;
              }}
              onCompositionChange={(e) => {
                composing = e.composing;
              }}
              onChange={(e) => setQuery(e.value)}
              onSubmit={() => {
                if (!composing) runUnifiedSearch();
              }}
              class="flex-1 min-w-0 text-[13px] text-foreground"
            />
            <If when={sharedQuery() !== ""}>
              <View
                testID="discover-book-query-clear"
                onPress={() => {
                  setQuery("");
                  searchInputRef?.focus();
                }}
                role="button"
                accessibilityLabel="清空搜索"
                style={{ cursor: "pointer" }}
                class="w-7 h-7 items-center justify-center rounded-lg hover:bg-accent active:opacity-75"
              >
                <Ico icon={X} size={13} class="text-muted-foreground" />
              </View>
            </If>
          </View>

          <View style={{ flexShrink: 0 }}>
            <SipButton
              testID="discover-book-search-btn"
              size="md"
              label="搜索"
              loading={anyRemoteSearchBusy}
              disabled={() => !sharedQuery().trim()}
              icon={Search}
              variant="primary"
              onPress={() => runUnifiedSearch()}
            />
          </View>

          <If when={netSourcesVisible()}>
            <View style={{ flexShrink: 0 }}>
              <SipButton
                testID="discover-manage-sources-btn"
                size="md"
                label={() =>
                  bookSourceSummary().total === 0
                    ? "添加书源"
                    : `管理书源 (${usableSourceCount()}/${bookSourceSummary().total})`
                }
                icon={Layers}
                variant="secondary"
                onPress={openSourceManager}
              />
            </View>
          </If>

          <View style={{ flexShrink: 0 }}>
            <SipButton
              testID="discover-manage-plugins-btn"
              size="md"
              label={t("publicBooks.manage")}
              icon={Blocks}
              variant="secondary"
              onPress={() => openPluginManager()}
            />
          </View>
        </View>

        {/* Clipboard Book-Source or Plugin Manifest Link Banner */}
        <If when={Boolean(clipUrl()) && !clipDismissed() && (clipUrl().startsWith("sip://install-book-plugin?") || clipUrl().includes(".sip-book-plugin.json"))}>
          <View class="flex-row items-center justify-between gap-2 rounded-xl border border-sip-dot/25 bg-sip-dot/[0.06] px-3.5 py-2">
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <Ico icon={Link2} size={13.5} class="text-sip-accent" />
              <Text class="text-[12px] text-foreground line-clamp-1 flex-1 min-w-0">
                检测到剪贴板中的外部书库插件清单：{clipUrl()}
              </Text>
            </View>
            <View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
              <SipButton
                label="预检安装"
                size="xs"
                variant="primary"
                onPress={() => {
                  clipDismissed.set(true);
                  openPluginManager(clipUrl());
                }}
              />
              <SipButton
                label="忽略"
                size="xs"
                variant="ghost"
                onPress={() => clipDismissed.set(true)}
              />
            </View>
          </View>
        </If>

        {/* Clipboard Book-Source Link Banner */}
        <If when={netSourcesVisible() && Boolean(clipUrl()) && !clipDismissed() && !clipUrl().startsWith("sip://install-book-plugin?") && !clipUrl().includes(".sip-book-plugin.json")}>
          <View class="flex-row items-center justify-between gap-2 rounded-xl border border-sip-dot/25 bg-sip-dot/[0.06] px-3.5 py-2">
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <Ico icon={Link2} size={13.5} class="text-sip-accent" />
              <Text class="text-[12px] text-foreground line-clamp-1 flex-1 min-w-0">
                检测到剪贴板中的书源链接：{clipUrl()}
              </Text>
            </View>
            <View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
              <SipButton
                label="直接导入"
                loadingLabel="导入中…"
                loading={clipImporting}
                size="xs"
                variant="primary"
                onPress={() => void importClipboardDirect()}
              />
              <SipButton
                label="忽略"
                size="xs"
                variant="ghost"
                onPress={() => clipDismissed.set(true)}
              />
            </View>
          </View>
        </If>
      </View>

      {/* ── VIEW MODE 1: ACTIVE SEARCH RESULTS ─────────────────────────────── */}
      <If when={searchSubmitted() && Boolean(sharedQuery().trim())}>
        <View class="gap-5">
          <If when={Boolean(alternativeNames())}>
            <Text class="text-[12px] text-muted-foreground line-clamp-1">
              {t("bookSearch.also")} {alternativeNames()}
            </Text>
          </If>
          {/* Scope Pills + Back to Browse */}
          <View class="flex-row items-center justify-between flex-wrap gap-2">
            <View class="flex-row items-center flex-wrap gap-1.5">
              {(
                [
                  { id: "all" as const, label: "全部结果", meta: () => "" },
                  ...(netSourcesVisible()
                    ? [{ id: "net" as const, label: "网络书源", meta: netScopeMeta }]
                    : []),
                  { id: "gutenberg" as const, label: "公版书库", meta: gutScopeMeta },
                  {
                    id: "hackerbooks" as const,
                    label: "精选书单",
                    meta: () => String(visibleHbBooks().length),
                  },
                  ...(qiaomuVisible()
                    ? [{ id: "qiaomu" as const, label: "乔木书库", meta: qmScopeMeta }]
                    : []),
                ] as const
              ).map((pill) => {
                const active = () => searchScope() === pill.id;
                return (
                  <View
                    testID={`discover-scope-${pill.id}`}
                    onPress={() => switchSearchScope(pill.id)}
                    role="button"
                    style={{ cursor: "pointer" }}
                    class={
                      active()
                        ? "h-7 px-3 rounded-full bg-primary flex-row items-center gap-1.5"
                        : "h-7 px-3 rounded-full bg-secondary flex-row items-center gap-1.5 hover:bg-accent active:opacity-75"
                    }
                  >
                    <Text
                      class={
                        active()
                          ? "text-[12px] font-medium text-primary-foreground"
                          : "text-[12px] text-muted-foreground"
                      }
                    >
                      {pill.label}
                    </Text>
                    <If when={Boolean(pill.meta())}>
                      <Text
                        class={
                          active()
                            ? "text-[11px] text-primary-foreground/80"
                            : "text-[11px] text-muted-foreground"
                        }
                      >
                        {pill.meta()}
                      </Text>
                    </If>
                  </View>
                );
              })}
            </View>

            <SipButton
              testID="discover-search-back"
              label="返回浏览"
              icon={ArrowLeft}
              size="xs"
              variant="ghost"
              onPress={clearSearchAndBrowse}
            />
          </View>

          {/* All-Scope Unified Sections */}
          <If when={searchScope() === "all"}>
            <View class="gap-6">
              {/* 1. Network Book Sources (Labs-gated) */}
              <If when={netSourcesVisible()}>
                <View class="gap-2.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-[13px] font-semibold text-foreground">网络书源</Text>
                    <If when={bookSourceSummary().total > 0}>
                      <Text class="text-[11.5px] text-muted-foreground">
                        {usableSourceCount()}/{bookSourceSummary().total} 个可用
                      </Text>
                    </If>
                  </View>
                  <NetSearchResultsPanel
                    query={sharedQuery}
                    phase={netPhase}
                    searchedCount={netSearchedCount}
                    error={netError}
                    groups={netGroups}
                    addingKey={netAddingKey}
                    openingKey={netOpeningKey}
                    addedMap={netAddedMap}
                    onAdd={(k, cand) => void addNetCandidate(k, cand)}
                    onOpen={(k, cand, id) => void addAndOpenNetCandidate(k, cand, id)}
                    onRetry={() => void runNetSearch()}
                  />
                </View>
              </If>

              {/* 2. Qiaomu Ebook Library (Labs only) */}
              <If when={qiaomuVisible()}>
                <View class="gap-2.5">
                  <Text class="text-[13px] font-semibold text-foreground">乔木书库</Text>
                  <If when={qmActivated()} else={renderQiaomuActivation()}>
                    <View class="gap-2.5">
                      {renderQiaomuStatusBar()}
                      {renderQiaomuResults()}
                    </View>
                  </If>
                </View>
              </If>

              {/* 3. Public-Domain Gutenberg */}
              <View class="gap-2.5">
                <Text class="text-[13px] font-semibold text-foreground">
                  {t("publicBooks.results")}
                </Text>
                {renderGutenbergResults()}
              </View>

              {/* 4. Hacker Books */}
              <View class="gap-2.5">
                <Text class="text-[13px] font-semibold text-foreground">
                  精选书单 · Hacker Books
                </Text>
                <If
                  when={!hbLoading() && visibleHbBooks().length > 0}
                  else={
                    <If
                      when={hbLoading()}
                      else={
                        <View class="rounded-2xl border border-border bg-card py-7 px-4 items-center justify-center">
                          <Text class="text-[12.5px] text-muted-foreground">
                            精选书单中未找到匹配书目
                          </Text>
                        </View>
                      }
                    >
                      <View class="rounded-2xl border border-border bg-card py-7 flex-row items-center justify-center gap-2">
                        <SipSpinner size={15} />
                        <Text class="text-[12.5px] text-muted-foreground">正在查找精选书单…</Text>
                      </View>
                    </If>
                  }
                >
                  {renderHbRows()}
                </If>
              </View>
            </View>
          </If>

          {/* Single-Scope: Network Book Sources */}
          <If when={searchScope() === "net" && netSourcesVisible()}>
            <NetSearchResultsPanel
              query={sharedQuery}
              phase={netPhase}
              searchedCount={netSearchedCount}
              error={netError}
              groups={netGroups}
              addingKey={netAddingKey}
              openingKey={netOpeningKey}
              addedMap={netAddedMap}
              onAdd={(k, cand) => void addNetCandidate(k, cand)}
              onOpen={(k, cand, id) => void addAndOpenNetCandidate(k, cand, id)}
              onRetry={() => void runNetSearch()}
            />
          </If>

          {/* Single-Scope: Public-Domain Gutenberg */}
          <If when={searchScope() === "gutenberg"}>
            {renderGutenbergResults()}
          </If>

          {/* Single-Scope: Hacker Books */}
          <If when={searchScope() === "hackerbooks"}>
            <If
              when={!hbLoading() && visibleHbBooks().length > 0}
              else={
                <BookSearchState
                  phase={() => (hbLoading() ? "pending" : catalog() ? "done" : "failed")}
                  retry={ensureHackerBooksLoaded}
                  failureHint="内置书目或个人清单读取失败，请重试。"
                  title="精选书单中未找到匹配的图书"
                  hint="换个关键词，或返回浏览全部精选推荐。"
                  action="返回浏览"
                  reset={clearSearchAndBrowse}
                />
              }
            >
              {renderHbRows()}
            </If>
          </If>

          {/* Single-Scope: Qiaomu Ebook Library (Labs only) */}
          <If when={searchScope() === "qiaomu" && qiaomuVisible()}>
            <If when={qmActivated()} else={renderQiaomuActivation()}>
              <View class="gap-3">
                {renderQiaomuStatusBar()}
                {renderQiaomuResults()}
              </View>
            </If>
          </If>
        </View>
      </If>

      {/* ── VIEW MODE 2: BROWSE MODE ───────────────────────────────────────── */}
      <If when={!searchSubmitted() || !sharedQuery().trim()}>
        <View class="gap-4">
          {/* Clean Segmented Tab Bar */}
          <View class="flex-row items-center">
            <View class="flex-row flex-wrap items-center gap-1 rounded-xl bg-muted p-0.5">
              {(
                [
                  { id: "gutenberg" as const, label: t("gutenbergShelf.tab"), badge: () => "" },
                  { id: "hackerbooks" as const, label: "精选书单", badge: () => "" },
                  { id: "weread" as const, label: "微信读书", badge: () => "" },
                  ...(netSourcesVisible()
                    ? [
                        {
                          id: "net" as const,
                          label: "网络书源",
                          badge: () =>
                            bookSourceSummary().total > 0 ? String(bookSourceSummary().total) : "",
                        },
                      ]
                    : []),
                  ...(qiaomuVisible()
                    ? [{ id: "qiaomu" as const, label: "乔木书库", badge: () => "" }]
                    : []),
                ] as const
              ).map((tab) => {
                const active = () => sourceTab() === tab.id;
                return (
                  <View
                    testID={`discover-tab-${tab.id}`}
                    accessibilityState={{ selected: active() }}
                    onPress={() => {
                      sourceTab.set(tab.id);
                      if (tab.id === "qiaomu") void ensureQiaomuStatus();
                    }}
                    role="button"
                    style={{ cursor: "pointer" }}
                    class={
                      active()
                        ? "rounded-lg bg-card border border-border/60 px-3 py-1.5 flex-row items-center gap-1.5"
                        : "rounded-lg hover:bg-accent px-3 py-1.5 flex-row items-center gap-1.5 active:opacity-75"
                    }
                  >
                    <Text
                      class={
                        active()
                          ? "text-[12.5px] font-medium text-foreground"
                          : "text-[12.5px] text-muted-foreground"
                      }
                    >
                      {tab.label}
                    </Text>
                    <If when={Boolean(tab.badge())}>
                      <Text class="text-[11px] text-muted-foreground">
                        {tab.badge()}
                      </Text>
                    </If>
                  </View>
                );
              })}
            </View>
          </View>

          {/* ── BROWSE 1: 精选书单 (Hacker Books) ──────────────────────────── */}
          <If when={sourceTab() === "hackerbooks"}>
            <View class="gap-3.5">
              {/* Live typing hint to launch cross-source search */}
              <If when={Boolean(sharedQuery().trim())}>
                <View class="flex-row items-center justify-between gap-3 rounded-xl border border-border bg-secondary/50 px-3.5 py-2">
                  <Text class="text-[12px] text-muted-foreground flex-1 min-w-0 line-clamp-1">
                    {netSourcesVisible()
                      ? `按回车在网络书源与公版书库中全源搜索「${sharedQuery().trim()}」`
                      : `按回车在公版书库与精选书单中搜索「${sharedQuery().trim()}」`}
                  </Text>
                  <View style={{ flexShrink: 0 }}>
                    <SipButton
                      label="全源搜索"
                      size="xs"
                      variant="primary"
                      icon={Search}
                      onPress={() => runUnifiedSearch("all")}
                    />
                  </View>
                </View>
              </If>

              {/* Views + Topic Strip */}
              <View class="flex-row items-center gap-2 flex-wrap">
                {(
                  [
                    ["best", "值得读"],
                    ["top", "最多人提"],
                    ["lindy", "经典常青"],
                    ["foryou", "为你推荐（本地）"],
                    ["mine", `我的清单 (${hbLists().want.length + hbLists().read.length})`],
                  ] as const
                ).map(([k, lbl]) => (
                  <View
                    onPress={() => hbView.set(k)}
                    role="button"
                    style={{ cursor: "pointer" }}
                    class={
                      hbView() === k
                        ? "rounded-md border border-sip-dot/30 bg-sip-dot/[0.08] px-2.5 py-1"
                        : "rounded-md border border-border hover:bg-accent px-2.5 py-1 active:opacity-75"
                    }
                  >
                    <Text
                      class={
                        hbView() === k
                          ? "text-[11.5px] font-semibold text-sip-accent"
                          : "text-[11.5px] text-muted-foreground"
                      }
                    >
                      {lbl}
                    </Text>
                  </View>
                ))}
              </View>

              <If when={hbTopics().length > 0}>
                <Scroll
                  horizontal
                  fadingEdgeLength={18}
                  ref={hbTopicMenu.scrollRef}
                  onLayout={hbTopicMenu.onViewportLayout}
                  onScroll={hbTopicMenu.onScroll}
                  onScrollEnd={hbTopicMenu.onScrollEnd}
                >
                  <View class="flex-row items-center" style={{ gap: 6 }} onLayout={hbTopicMenu.onContentLayout}>
                  <View
                    onPress={() => hbTopic.set("")}
                    onLayout={hbTopicMenu.onItemLayout("__all__")}
                    role="button"
                    style={{ cursor: "pointer", flexShrink: 0 }}
                    class={
                      !hbTopic()
                        ? "rounded-full bg-primary px-2.5 py-1"
                        : "rounded-full bg-muted hover:bg-accent px-2.5 py-1 active:opacity-75"
                    }
                  >
                    <Text
                      class={
                        !hbTopic()
                          ? "text-[11px] font-medium text-primary-foreground"
                          : "text-[11px] text-muted-foreground"
                      }
                    >
                      全部主题
                    </Text>
                  </View>
                  <Each of={hbTopics()}>
                    {(tp) => (
                      <View
                        onPress={() => hbTopic.set(hbTopic() === tp().slug ? "" : tp().slug)}
                        onLayout={(e) => hbTopicMenu.onItemLayout(tp().slug)(e)}
                        role="button"
                        style={{ cursor: "pointer", flexShrink: 0 }}
                        class={
                          hbTopic() === tp().slug
                            ? "rounded-full bg-primary px-2.5 py-1"
                            : "rounded-full bg-muted hover:bg-accent px-2.5 py-1 active:opacity-75"
                        }
                      >
                        <Text
                          class={
                            hbTopic() === tp().slug
                              ? "text-[11px] font-medium text-primary-foreground"
                              : "text-[11px] text-muted-foreground"
                          }
                        >
                          {tp().name}
                        </Text>
                      </View>
                    )}
                  </Each>
                  </View>
                </Scroll>
              </If>

              <If when={hbLoading()}>
                <View class="py-10 flex-row items-center justify-center gap-2">
                  <SipSpinner size={18} />
                  <Text class="text-[12.5px] text-muted-foreground">正在加载 Hacker Books 精选书单…</Text>
                </View>
              </If>

              <If when={!hbLoading() && visibleHbBooks().length === 0}>
                <BookSearchState
                  phase={() => (catalog() ? "done" : "failed")}
                  retry={ensureHackerBooksLoaded}
                  failureHint="内置书目或个人清单读取失败，请重试。"
                  title={emptyList() ? "清单里还没有书" : "未找到匹配的图书"}
                  hint={
                    emptyList()
                      ? "在榜单里点「想读」或「读过」，就能在这里找到它。"
                      : "换个关键词，或查看全部主题下的推荐。"
                  }
                  action={emptyList() ? "去看榜单" : "清除筛选"}
                  reset={() => {
                    setQuery("");
                    hbTopic.set("");
                    hbView.set("best");
                  }}
                />
              </If>

              <If when={!hbLoading() && visibleHbBooks().length > 0}>
                {renderHbRows()}
              </If>
            </View>
          </If>

          {/* ── BROWSE 1.5: 微信读书榜单 (免登录公开榜单) ────────────────── */}
          <If when={sourceTab() === "weread"}>
            <WeReadChartsPanel
              query={sharedQuery}
              onClearQuery={() => setQuery("")}
              onSearchLibraries={(term, scope) => {
                setQuery(term);
                runUnifiedSearch(scope ?? "all");
              }}
              netSourcesVisible={netSourcesVisible}
              hasNetSources={() => bookSourceSummary().total > 0}
              qiaomuVisible={qiaomuVisible}
              onOpenSourceManager={openSourceManager}
            />
          </If>

          {/* ── BROWSE 2: 网络书源 (Labs-gated) ────────────────────────────── */}
          <If when={sourceTab() === "net" && netSourcesVisible()}>
            <DiscoverNetSourcesTab />
          </If>

          {/* ── BROWSE 3: 公版书库 (Project Gutenberg) ─────────────────────── */}
          <If when={sourceTab() === "gutenberg"}>
            <View class="gap-4">
              <GutenbergShelf query={sharedQuery} clear={clearSearchAndBrowse}
                imported={id => gutImportedMap().get(id)} busy={gutDownloadingId}
                download={downloadGutenberg} read={id => void openBookReader(id)} />
              {renderIndex()}
              <View class="gap-3">
                <View class="gap-2 pt-1 border-t border-border/70">
                  <Text class="text-[11.5px] font-medium text-muted-foreground">
                    {t("gutenbergShelf.more")}
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    {LEGAL_PUBLIC_CATALOGS.map(([name, url]) => (
                      <View
                        onPress={() => void openUrl(url)}
                        role="button"
                        style={{ cursor: "pointer" }}
                        class="flex-row items-center gap-1 rounded-lg border border-border bg-card px-3 py-1.5 hover:bg-accent active:opacity-75"
                      >
                        <Text class="text-[12px] text-foreground">{name}</Text>
                        <Ico icon={ExternalLink} size={11} class="text-muted-foreground" />
                      </View>
                    ))}
                  </View>
                </View>
              </View>
            </View>
          </If>

          {/* ── BROWSE 4: 乔木书库 (Labs-only) ─────────────────────────────── */}
          <If when={sourceTab() === "qiaomu" && qiaomuVisible()}>
            <View class="gap-4">
              <If when={!qmActivated()}>{renderQiaomuActivation()}</If>
              <If when={qmActivated()}>
                <View class="gap-3">
                  {renderQiaomuStatusBar()}
                  <View class="rounded-2xl border border-border bg-secondary/40 p-6 gap-1.5">
                    <Text class="text-[13.5px] font-semibold text-foreground">
                      在顶部搜索框输入书名或作者
                    </Text>
                    <Text class="text-[12px] text-muted-foreground">
                      按下回车或点击「搜索」，即可检索乔木书库并一键下载入架。
                    </Text>
                  </View>
                </View>
              </If>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
