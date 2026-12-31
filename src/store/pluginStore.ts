/**
 * [INPUT]: sipApi, notify, selectChannel, Plugin types
 * [OUTPUT]: 解析插件图标偏好，生成带设计指引的改造提示词。reactive plugin marketplace state, Safe Mode gate, installed plugin lookup helpers (enabledExportersFor, enabledCatalogPlugins), and modal target signals
 * [POS]: Central client store for Sip desktop community plugin marketplace (sip-plugin/v2)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal } from "nsh";
import { sipApi } from "../api/client";
import { selectChannel } from "./appStore";
import type {
  InstalledPluginV2,
  PluginCatalogFilterSpec,
  PluginCatalogHero,
  PluginCatalogItem,
  PluginCatalogLayout,
  PluginCatalogNotice,
  PluginCatalogPageAction,
  PluginCatalogSection,
  PluginCatalogSortOption,
  PluginCatalogTab,
  PluginCatalogViewConfig,
  PluginMarketplaceTab,
  PluginRegistryEntry,
  PluginRegistrySource,
  PluginSafeModeState,
} from "../types";
import { t } from "../utils/i18n";

export const pluginSafeMode = signal<PluginSafeModeState>({ safeMode: true, consentedAt: null });
export const pluginRegistries = signal<PluginRegistrySource[]>([]);
export const marketplaceEntries = signal<PluginRegistryEntry[]>([]);
export const installedPlugins = signal<InstalledPluginV2[]>([]);
export const pluginsLoading = signal(false);
export const pluginsLoaded = signal(false);
export const pluginsLoadError = signal<string | null>(null);

export const pluginSettingsTarget = signal<InstalledPluginV2 | null>(null);
export const pluginCatalogTarget = signal<InstalledPluginV2 | null>(null);
export const pluginDetailTarget = signal<PluginRegistryEntry | null>(null);
export const pendingPluginInstallUrl = signal<string | null>(null);

export type PendingPluginDeepLink =
  | { kind: "install"; pluginId?: string; manifestUrl?: string; sha256?: string }
  | { kind: "registry"; url: string; name?: string };

export const pendingPluginDeepLink = signal<PendingPluginDeepLink | null>(null);

const VALID_MARKETPLACE_TABS = new Set<PluginMarketplaceTab>([
  "browse",
  "installed",
  "build",
  "registries",
]);

export function parseSipPluginDeepLink(
  rawUrl: string,
):
  | { action: "open"; tab: PluginMarketplaceTab; category?: string }
  | { action: "install"; pluginId?: string; manifestUrl?: string; sha256?: string }
  | { action: "registry"; url: string; name?: string }
  | null {
  const trimmed = rawUrl.trim();
  if (!/^sip:\/\//i.test(trimmed)) return null;
  const withoutScheme = trimmed.replace(/^sip:\/\//i, "");
  const qIdx = withoutScheme.indexOf("?");
  const routePart = (qIdx === -1 ? withoutScheme : withoutScheme.slice(0, qIdx))
    .replace(/\/+$/, "")
    .toLowerCase();
  const params = new URLSearchParams(qIdx === -1 ? "" : withoutScheme.slice(qIdx + 1));

  if (routePart === "open-plugins") {
    const rawTab = (params.get("tab") ?? "browse").toLowerCase() as PluginMarketplaceTab;
    const tab = VALID_MARKETPLACE_TABS.has(rawTab) ? rawTab : "browse";
    const category = params.get("category")?.trim() || undefined;
    return { action: "open", tab, category };
  }

  if (routePart === "install-plugin") {
    const pluginId = params.get("pluginId")?.trim() || params.get("id")?.trim() || undefined;
    const manifestUrl = params.get("manifest")?.trim() || params.get("manifestUrl")?.trim() || undefined;
    const sha256 = params.get("sha256")?.trim() || undefined;
    if (!pluginId && !manifestUrl) return null;
    return { action: "install", pluginId, manifestUrl, sha256 };
  }

  if (routePart === "add-registry") {
    const url = params.get("url")?.trim() ?? "";
    if (!url.startsWith("https://") && !url.startsWith("http://127.0.0.1")) return null;
    const name = params.get("name")?.trim() || undefined;
    return { action: "registry", url, name };
  }

  return null;
}

export function handleSipPluginDeepLink(rawUrl: string): boolean {
  const parsed = parseSipPluginDeepLink(rawUrl);
  if (!parsed) return false;
  if (parsed.action === "open") {
    marketplaceTab.set(parsed.tab);
    if (parsed.category) marketplaceCategory.set(parsed.category);
    void selectChannel({
      mode: "plugins",
      tab: parsed.tab,
      category: parsed.category,
      label: t("plugins.title"),
    });
    return true;
  }
  if (parsed.action === "install") {
    pendingPluginDeepLink.set({
      kind: "install",
      pluginId: parsed.pluginId,
      manifestUrl: parsed.manifestUrl,
      sha256: parsed.sha256,
    });
    return true;
  }
  if (parsed.action === "registry") {
    marketplaceTab.set("registries");
    void selectChannel({
      mode: "plugins",
      tab: "registries",
      label: t("plugins.title"),
    });
    pendingPluginDeepLink.set({
      kind: "registry",
      url: parsed.url,
      name: parsed.name,
    });
    return true;
  }
  return false;
}

export const marketplaceTab = signal<PluginMarketplaceTab>("browse");
export const marketplaceCategory = signal<string>("all");
export const marketplaceAuthorFilter = signal<string>("");
export const marketplaceQuery = signal<string>("");
export const marketplaceSort = signal<"installs" | "views" | "recent">("installs");

export const PLUGIN_ICON_KEY = "_sipIcon";
export function pluginIcon(plugin: InstalledPluginV2) {
  const custom = plugin.settings?.[PLUGIN_ICON_KEY];
  return typeof custom === "string" && custom ? custom : plugin.manifest.icon;
}

export const PLUGIN_SIDEBAR_VISIBLE_KEY = "_sidebarVisible";
export const PLUGIN_SIDEBAR_NAME_KEY = "_sidebarName";

export function supportsSidebarPin(plugin: InstalledPluginV2): boolean {
  const caps = plugin.manifest.capabilities ?? [];
  return caps.includes("catalog") || caps.includes("comic") || caps.includes("feed");
}

export function isPluginShownInSidebar(plugin: InstalledPluginV2): boolean {
  if (!plugin.enabled || pluginSafeMode().safeMode || !supportsSidebarPin(plugin)) {
    return false;
  }
  const custom = plugin.settings?.[PLUGIN_SIDEBAR_VISIBLE_KEY];
  if (typeof custom === "boolean") return custom;
  const caps = plugin.manifest.capabilities ?? [];
  // Catalog and comic plugins pin to Sidebar by default; feed plugins opt in via settings.
  return caps.includes("catalog") || caps.includes("comic");
}

export function pluginDisplayName(plugin: InstalledPluginV2): string {
  const custom = plugin.settings?.[PLUGIN_SIDEBAR_NAME_KEY];
  if (typeof custom === "string" && custom.trim()) {
    return custom.trim();
  }
  return plugin.manifest.name;
}

export function canLaunchPluginDirectly(plugin: InstalledPluginV2): boolean {
  if (!plugin.enabled || pluginSafeMode().safeMode) return false;
  const caps = plugin.manifest.capabilities ?? [];
  return caps.includes("catalog") || caps.includes("comic") || caps.includes("feed");
}

export async function updatePluginSidebarPrefs(
  plugin: InstalledPluginV2,
  patch: { visible?: boolean; name?: string },
): Promise<InstalledPluginV2> {
  const nextSettings: Record<string, unknown> = { ...(plugin.settings ?? {}) };
  if (typeof patch.visible === "boolean") {
    nextSettings[PLUGIN_SIDEBAR_VISIBLE_KEY] = patch.visible;
  }
  if (patch.name !== undefined) {
    const clean = patch.name.trim();
    if (clean) nextSettings[PLUGIN_SIDEBAR_NAME_KEY] = clean;
    else delete nextSettings[PLUGIN_SIDEBAR_NAME_KEY];
  }
  const updated = await sipApi.savePluginSettings(plugin.manifest.id, nextSettings, {});
  upsertInstalledLocal(updated);
  return updated;
}

export const enabledCatalogPlugins = computed(() =>
  pluginSafeMode().safeMode
    ? []
    : installedPlugins().filter(
        (p) => p.enabled && p.manifest.capabilities.includes("catalog"),
      ),
);

export const sidebarCatalogPlugins = computed(() =>
  enabledCatalogPlugins().filter(isPluginShownInSidebar),
);

export const enabledComicPlugins = computed(() =>
  pluginSafeMode().safeMode
    ? []
    : installedPlugins().filter(
        (p) => p.enabled && p.manifest.capabilities.includes("comic"),
      ),
);

export const sidebarComicPlugins = computed(() =>
  enabledComicPlugins().filter(isPluginShownInSidebar),
);

export const sidebarFeedPlugins = computed(() =>
  pluginSafeMode().safeMode
    ? []
    : installedPlugins().filter(
        (p) =>
          p.enabled &&
          p.manifest.capabilities.includes("feed") &&
          !p.manifest.capabilities.includes("catalog") &&
          isPluginShownInSidebar(p),
      ),
);

export const enabledTranslatorPlugins = computed(() =>
  pluginSafeMode().safeMode
    ? []
    : installedPlugins().filter(
        (p) => p.enabled && p.manifest.capabilities.includes("translator"),
      ),
);

export const enabledAssistantToolPlugins = computed(() =>
  pluginSafeMode().safeMode
    ? []
    : installedPlugins().filter(
        (p) => p.enabled && p.manifest.capabilities.includes("assistant_tool"),
      ),
);

export const enabledHookPlugins = computed(() =>
  pluginSafeMode().safeMode
    ? []
    : installedPlugins().filter(
        (p) => p.enabled && p.manifest.capabilities.includes("hook"),
      ),
);

export function buildRemixPrompt(entry: PluginRegistryEntry): string {
  const caps = entry.capabilities.join(", ");
  const repo = entry.repository || entry.manifestUrl || entry.homepage || "";
  return [
    `请帮我基于 Sip 插件「${entry.name}」(${entry.id}, v${entry.version}) 做一个符合 sip-plugin/v2.2 规范的魔改版本。`,
    repo ? `原插件地址：${repo}` : "",
    `原插件能力：${caps}`,
    `原插件简介：${entry.tagline || entry.description}`,
    "",
    t("plugins.iconGuide"),
    "请先运行 `sip plugin skill` 读取最新开发规范与「优秀插件设计指南」，然后：",
    "1. 拉取或参考原插件 manifest.json 与入口脚本，保留已有权限最小化原则；",
    "2. 修改成我需要的新插件 ID、名称与功能逻辑，并按需利用声明式布局/封面/tabs/filters/hero/notice 提升体验；",
    "3. 若返回 coverUrl / gallery，确保图片 CDN 域名已写入 `permissions.domains`（防盗链头放入 `defaultHeaders` / `coverHeaders`）；",
    "4. 运行 `sip plugin validate` 与 `sip plugin test` 验证通过（确认无图片域名拦截警告）；",
    "5. 告诉我本地插件文件夹路径，以便我在 Sip 插件市场点「从本地文件夹安装」。",
  ]
    .filter(Boolean)
    .join("\n");
}

export function enabledExportersFor(
  targetKind: "article" | "highlight" | "highlights_batch" | "book_notes",
): InstalledPluginV2[] {
  if (pluginSafeMode().safeMode) return [];
  return installedPlugins().filter((p) => {
    if (!p.enabled || !p.manifest.capabilities.includes("exporter")) return false;
    const targets = p.manifest.exportTargets ?? [];
    return targets.length === 0 || targets.includes(targetKind);
  });
}

let backgroundRemoteSynced = false;
let browseRequest = 0;

export async function loadPluginMarketplace(opts?: {
  query?: string;
  category?: string;
  sort?: "installs" | "views" | "recent";
}) {
  const request = ++browseRequest;
  const q = opts?.query ?? marketplaceQuery();
  const cat = opts?.category ?? marketplaceCategory();
  const sort = opts?.sort ?? marketplaceSort();
  pluginsLoading.set(true);
  pluginsLoadError.set(null);
  try {
    const res = await sipApi.browsePluginMarketplace({ query: q, category: cat, sort });
    if (request !== browseRequest) return;
    pluginSafeMode.set(res.safeMode);
    pluginRegistries.set(res.registries);
    marketplaceEntries.set(res.entries);
    installedPlugins.set(res.installed);
    pluginsLoaded.set(true);
    if (!backgroundRemoteSynced && typeof sipApi.refreshPluginRegistries === "function") {
      backgroundRemoteSynced = true;
      void sipApi
        .refreshPluginRegistries()
        .then(() => refreshInstalledPluginsQuietly())
        .catch(() => {
          // Offline or unreachable registry keeps built-in plugins ready.
        });
    }
  } catch (err) {
    if (request === browseRequest) pluginsLoadError.set(err instanceof Error ? err.message : String(err));
  } finally {
    if (request === browseRequest) pluginsLoading.set(false);
  }
}

export async function enableCommunityPlugins() {
  const st = await sipApi.setPluginSafeMode(false);
  pluginSafeMode.set(st);
  await loadPluginMarketplace();
}

export async function disableCommunityPlugins() {
  const st = await sipApi.setPluginSafeMode(true);
  pluginSafeMode.set(st);
  await loadPluginMarketplace();
}

export async function refreshInstalledPluginsQuietly() {
  const request = browseRequest;
  try {
    const res = await sipApi.browsePluginMarketplace({
      query: marketplaceQuery(),
      category: marketplaceCategory(),
      sort: marketplaceSort(),
    });
    if (request !== browseRequest) return;
    pluginSafeMode.set(res.safeMode);
    pluginRegistries.set(res.registries);
    marketplaceEntries.set(res.entries);
    installedPlugins.set(res.installed);
    pluginsLoaded.set(true);
  } catch {
    // Non-blocking startup hydration
  }
}

let pluginSettingsPageOpener: ((plugin: InstalledPluginV2) => void) | null = null;

export function registerPluginSettingsPageOpener(
  opener: ((plugin: InstalledPluginV2) => void) | null,
) {
  pluginSettingsPageOpener = opener;
}

export function openPluginSettings(
  plugin: InstalledPluginV2,
  opts?: { modal?: boolean },
) {
  if (!opts?.modal && pluginSettingsPageOpener) {
    pluginSettingsTarget.set(null);
    pluginSettingsPageOpener(plugin);
    return;
  }
  pluginSettingsTarget.set(plugin);
}

export function openPluginSettingsPage(plugin: InstalledPluginV2) {
  openPluginSettings(plugin, { modal: false });
}

export interface PluginCatalogTrailCrumb {
  path: string;
  label: string;
}

export interface PluginCatalogSession {
  trail: PluginCatalogTrailCrumb[];
  forwardStack: PluginCatalogTrailCrumb[][];
  rootFolders: PluginCatalogItem[];
  items: PluginCatalogItem[];
  pageTitle: string;
  pageSubtitle: string;
  hasMore: boolean;
  nextCursor: string | null;
  query: string;
  searchActive: boolean;
  searchLabel: string;
  searchPage: number;
  selectedId: string | null;
  activeTag: string;
  onlyUnimported: boolean;
  layoutMode: PluginCatalogLayout;
  layoutPinned: boolean;
  viewConfig: PluginCatalogViewConfig;
  tabs: PluginCatalogTab[];
  sections: PluginCatalogSection[];
  pageActions: PluginCatalogPageAction[];
  filters: PluginCatalogFilterSpec[];
  activeFilters: Record<string, string>;
  sortOptions: PluginCatalogSortOption[];
  activeSort: string;
  hero: PluginCatalogHero | null;
  notice: PluginCatalogNotice | null;
  importedBooks: Record<string, string>;
  loaded: boolean;
}

export const pluginCatalogSessions = signal<Record<string, PluginCatalogSession>>({});

export function createEmptyCatalogSession(rootPath: string, rootLabel: string): PluginCatalogSession {
  return {
    trail: [{ path: rootPath, label: rootLabel }],
    forwardStack: [],
    rootFolders: [],
    items: [],
    pageTitle: rootLabel,
    pageSubtitle: "",
    hasMore: false,
    nextCursor: null,
    query: "",
    searchActive: false,
    searchLabel: "",
    searchPage: 1,
    selectedId: null,
    activeTag: "all",
    onlyUnimported: false,
    layoutMode: "list",
    layoutPinned: false,
    viewConfig: {},
    tabs: [],
    sections: [],
    pageActions: [],
    filters: [],
    activeFilters: {},
    sortOptions: [],
    activeSort: "",
    hero: null,
    notice: null,
    importedBooks: {},
    loaded: false,
  };
}

export function getPluginCatalogSession(
  pluginId: string,
  rootPath: string,
  rootLabel: string,
): PluginCatalogSession {
  return pluginCatalogSessions()[pluginId] ?? createEmptyCatalogSession(rootPath, rootLabel);
}

export function patchPluginCatalogSession(
  pluginId: string,
  rootPath: string,
  rootLabel: string,
  updater: (prev: PluginCatalogSession) => PluginCatalogSession,
): PluginCatalogSession {
  let nextSession!: PluginCatalogSession;
  pluginCatalogSessions.update((map) => {
    const prev = map[pluginId] ?? createEmptyCatalogSession(rootPath, rootLabel);
    nextSession = updater(prev);
    return { ...map, [pluginId]: nextSession };
  });
  return nextSession;
}

export function getInstalledPluginById(pluginId: string): InstalledPluginV2 | null {
  return installedPlugins().find((p) => p.manifest.id === pluginId) ?? null;
}

export function openPluginCatalog(plugin: InstalledPluginV2, opts?: { path?: string }) {
  pluginCatalogTarget.set(null);
  void selectChannel({
    mode: "plugin-catalog",
    pluginId: plugin.manifest.id,
    path: opts?.path,
    label: pluginDisplayName(plugin),
  });
}

export function upsertInstalledLocal(updated: InstalledPluginV2) {
  installedPlugins.update((list) => {
    const idx = list.findIndex((p) => p.manifest.id === updated.manifest.id);
    if (idx === -1) return [...list, updated];
    const next = list.slice();
    next[idx] = updated;
    return next;
  });
  const curTarget = pluginSettingsTarget();
  if (curTarget && curTarget.manifest.id === updated.manifest.id) {
    pluginSettingsTarget.set(updated);
  }
}

export function formatMetricCount(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1)}w`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n ?? 0);
}

export function pluginUsageHint(capabilities: string[], exportTargets?: string[]): string {
  if (capabilities.includes("comic")) {
    return t("plugins.usageComic");
  }
  if (capabilities.includes("translator")) {
    return t("plugins.usageTranslator");
  }
  if (capabilities.includes("assistant_tool")) {
    return t("plugins.usageAssistantTool");
  }
  if (capabilities.includes("hook")) {
    return t("plugins.usageHook");
  }
  if (capabilities.includes("exporter")) {
    const targets = exportTargets ?? [];
    if (targets.length > 0 && !targets.includes("article") && !targets.includes("book_notes")) {
      return t("plugins.usageExporterHighlights");
    }
    return t("plugins.usageExporter");
  }
  if (capabilities.includes("catalog")) {
    return t("plugins.usageCatalog");
  }
  if (capabilities.includes("feed")) {
    return t("plugins.usageFeed");
  }
  if (capabilities.includes("importer")) {
    return t("plugins.usageImporter");
  }
  return t("plugins.usageDefault");
}

export function canBatchSyncHighlights(plugin: InstalledPluginV2): boolean {
  if (!plugin.manifest.capabilities.includes("exporter")) return false;
  const targets = plugin.manifest.exportTargets ?? [];
  return targets.length === 0 || targets.includes("highlights_batch");
}

export function pluginConfiguredSummary(plugin: InstalledPluginV2): string | null {
  for (const field of plugin.manifest.settingsSchema) {
    if (field.kind === "directory") {
      const val = plugin.settings[field.key];
      if (typeof val === "string" && val.trim()) {
        const sub = plugin.settings["subfolder"];
        if (typeof sub === "string" && sub.trim()) {
          return `${val.trim()} / ${sub.trim()}`;
        }
        return val.trim();
      }
    }
  }
  return null;
}

export function pluginMarketplaceTitle(): string {
  return t("plugins.title");
}
