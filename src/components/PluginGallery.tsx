/**
 * [INPUT]: pluginStore 提供目录、筛选和安全状态。PluginArtwork 绘制封面与图标。
 * [OUTPUT]: PluginGallery 按实际栏宽展示可筛选的插件与安装操作。
 * [POS]: 发现页只读清单。安装、打开、导入、权限审阅由 PluginMarketplaceView 执行。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { canLaunchPluginDirectly, formatMetricCount, loadPluginMarketplace, marketplaceAuthorFilter,
  marketplaceCategory, marketplaceEntries, marketplaceQuery, marketplaceSort, marketplaceTab,
  openPluginSettings, pluginIcon, pluginDisplayName, pluginSafeMode, pluginsLoading, pluginsLoadError } from "../store/pluginStore";
import type { InstalledPluginV2, PluginRegistryEntry } from "../types";
import { t } from "../utils/i18n";
import { sipButtonTransition } from "../utils/motion";
import { SIP_ACCENT } from "../utils/tokens";
import { ArrowUpRight, Check, Download, Ico, Search, Settings, X } from "./Icons";
import { PAPER_CATALOG, PluginFeature, PluginPortrait } from "./PluginArtwork";
import { SipButton } from "./SipButton";
import { SipIconButton } from "./SipChrome";
import { SipTooltip } from "./SipTooltip";

const CATEGORIES = [
  "all",
  "export",
  "catalog",
  "feed",
  "import",
  "sync",
  "comic",
  "translate",
  "assistant",
  "automation",
] as const;
const SORTS: Array<"installs" | "views" | "recent"> = ["installs", "views", "recent"];

export function PluginGallery(p: {
  installed: () => Record<string, InstalledPluginV2>;
  busy: () => string | null;
  importing: () => string | null;
  open: (plugin: InstalledPluginV2) => void;
  details: (entry: PluginRegistryEntry) => void;
  install: (entry: PluginRegistryEntry) => void;
  runImport: (plugin: InstalledPluginV2) => void;
}) {
  const width = signal(990);
  const columns = () => width() >= 910 ? 3 : width() >= 585 ? 2 : 1;
  const cardWidth = () => Math.floor((width() + 14) / columns()) - 14;
  const visibleEntries = computed(() => {
    const author = marketplaceAuthorFilter().trim().toLowerCase();
    if (!author) return marketplaceEntries();
    return marketplaceEntries().filter(
      (entry) => (entry.author ?? "").trim().toLowerCase() === author,
    );
  });

  const showSpotlight = computed(
    () =>
      marketplaceCategory() === "all" &&
      !marketplaceQuery().trim() &&
      !marketplaceAuthorFilter().trim() &&
      visibleEntries().length > 0,
  );

  const spotlightEntry = computed<PluginRegistryEntry | null>(() => {
    const list = visibleEntries();
    if (list.length === 0) return null;
    return (
      list.find((e) => e.id === PAPER_CATALOG) ??
      list.find((e) => e.category === "catalog") ??
      list[0]
    );
  });

  function categoryLabel(category: string): string {
    switch (category) {
      case "export":
        return t("plugins.categories.export");
      case "catalog":
        return t("plugins.categories.catalog");
      case "feed":
        return t("plugins.categories.feed");
      case "import":
        return t("plugins.categories.import");
      case "sync":
        return t("plugins.categories.sync");
      case "comic":
        return t("plugins.categories.comic");
      case "translate":
        return t("plugins.categories.translate");
      case "assistant":
        return t("plugins.categories.assistant");
      case "automation":
        return t("plugins.categories.automation");
      default:
        return t("plugins.categories.all");
    }
  }


  const featured = () => spotlightEntry()!;
  const installed = () => p.installed()[featured().id];
  const launch = () => Boolean(installed() && canLaunchPluginDirectly(installed()!));
  function reset() {
    marketplaceAuthorFilter.set("");
    marketplaceCategory.set("all");
    marketplaceQuery.set("");
    void loadPluginMarketplace();
  }
  return (
    <View class="gap-4" onLayout={e => { if (e.bounds.size.width > 0) width.set(Math.floor(e.bounds.size.width)); }}>
      <View class="flex-row items-center flex-wrap justify-between gap-3">
        <View class="flex-row items-center gap-2">
          <Text class="text-[22px] font-bold text-foreground">{t("plugins.exploreTitle")}</Text>
          <Text class="text-[13px] font-medium text-muted-foreground tabular-nums">{visibleEntries().length}</Text>
        </View>
        <View class="flex-row items-center gap-2 flex-wrap">
          <View
            class="flex-row items-center gap-1.5 px-2.5 rounded-lg border border-border bg-background h-[32px]"
            style={{ width: width() < 780 ? 198 : 268 }}
          >
            <Ico icon={Search} size={13} class="text-muted-foreground shrink-0" />
            <Input
              testID="plugins-search-input"
              value={marketplaceQuery()}
              onChange={(e) => {
                const v = e.value;
                marketplaceQuery.set(v);
                void loadPluginMarketplace({ query: v });
              }}
              placeholder={t("plugins.searchPlaceholder")}
              class="flex-1 min-w-0 text-[12.5px] text-foreground bg-transparent"
            />
            <If when={Boolean(marketplaceQuery())}>
              <View
                testID="market-clear-query" role="button"
                onPress={() => {
                  marketplaceQuery.set("");
                  void loadPluginMarketplace({ query: "" });
                }}
                style={{ cursor: "pointer" }}
                class="p-0.5 rounded hover:bg-accent"
              >
                <Ico icon={X} size={11.5} class="text-muted-foreground" />
              </View>
            </If>
          </View>

          <View class="flex-row items-center rounded-lg bg-muted p-0.5">
            {SORTS.map((s) => {
              const active = () => marketplaceSort() === s;
              return (
                <View
                  role="button"
                  onPress={() => {
                    marketplaceSort.set(s);
                    void loadPluginMarketplace({ sort: s });
                  }}
                  style={{ cursor: "pointer", borderCurve: "continuous" }}
                  class={`px-2 py-1 rounded-md ${active() ? "bg-background shadow-xs" : "hover:bg-background/45"}`}
                >
                  <Text class={`text-[11.5px] ${active() ? "text-foreground font-medium" : "text-muted-foreground"}`}>
                    {t(`plugins.sort.${s}`)}
                  </Text>
                </View>
              );
            })}
          </View>
        </View>
      </View>
      <If when={showSpotlight() && spotlightEntry() !== null}>
        <PluginFeature width={width}
          title={() => installed() && pluginDisplayName(installed()!) !== featured().name
            ? pluginDisplayName(installed()!) : featured().id === PAPER_CATALOG ? t("plugins.paperTitle") : featured().name}
          subtitle={() => featured().id === PAPER_CATALOG ? t("plugins.paperLine") : featured().tagline || featured().description}
          action={() => installed() ? launch() ? t("plugins.openPluginFull") : t("plugins.configure")
            : pluginSafeMode().safeMode ? t("plugins.viewDetails") : p.busy() === featured().id ? t("plugins.installing") : t("plugins.install")}
          disabled={() => !installed() && !!p.busy()}
          showSettings={launch}
          onDetail={() => p.details(featured())}
          onAction={() => {
            const record = installed();
            if (record) launch() ? p.open(record) : openPluginSettings(record);
            else if (pluginSafeMode().safeMode) p.details(featured());
            else p.install(featured());
          }}
          onSettings={() => openPluginSettings(installed()!)}
          onBuild={() => marketplaceTab.set("build")} />
      </If>
      <View class="flex-row flex-wrap items-center gap-1">
        {CATEGORIES.map((cat) => {
          const active = () => marketplaceCategory() === cat;
          return (
            <View
              testID={`plugins-cat-${cat}`}
              role="button"
              onPress={() => {
                marketplaceCategory.set(cat);
                void loadPluginMarketplace({ category: cat });
              }}
              style={{ cursor: "pointer", borderCurve: "continuous", ...sipButtonTransition() }}
              class={`${width() < 730 ? "px-2" : "px-2.5"} py-1.5 rounded-full shrink-0 ${
                active()
                  ? "bg-foreground"
                  : "hover:bg-muted"
              }`}
            >
              <Text
                class={`text-[12.5px] font-medium ${
                  active() ? "text-background" : "text-muted-foreground"
                }`}
              >
                {t(`plugins.categories.${cat}`)}
              </Text>
            </View>
          );
        })}
      </View>
      <If when={Boolean(marketplaceAuthorFilter().trim())}>
        <View class="flex-row items-center">
          <View
            testID="plugins-clear-author-filter"
            role="button"
            onPress={() => marketplaceAuthorFilter.set("")}
            style={{ cursor: "pointer", borderCurve: "continuous" }}
            class="flex-row items-center gap-1 px-2.5 py-1 rounded-full bg-accent border border-foreground/15 hover:opacity-90 active:opacity-75"
          >
            <Text class={`text-[12px] font-medium ${SIP_ACCENT.text}`}>
              {t("plugins.authorFilterBadge", { author: marketplaceAuthorFilter() })}
            </Text>
            <Ico icon={X} size={12} class={SIP_ACCENT.icon} />
          </View>
        </View>
      </If>

      {/* 插件列表 */}
      <If when={!pluginsLoading() && visibleEntries().length === 0}>
        <View class="py-16 items-center gap-3">
          <Text class="text-[13.5px] text-muted-foreground">{pluginsLoadError() || t("plugins.emptyBrowse")}</Text>
          <SipButton testID="plugins-reset" variant="secondary" label={pluginsLoadError() ? t("plugins.catalog.retry") : t("plugins.resetBrowse")} onPress={reset} />
        </View>
      </If>

      <View class="flex-row flex-wrap" style={{ gap: 14 }}>
        <Each of={visibleEntries()}>
          {(entry) => {
            const e = () => entry();

            const inst = () => p.installed()[e().id];
            const busy = () => p.busy() === e().id;
            const launchable = () => Boolean(inst() && canLaunchPluginDirectly(inst()!));
            const canImportNow = () =>
              Boolean(
                inst() &&
                  inst()!.enabled &&
                  !pluginSafeMode().safeMode &&
                  inst()!.manifest.capabilities.includes("importer"),
              );
            const metaFooter = () => {
              const base =
                e().installs > 0
                  ? t("plugins.installsCount", { count: formatMetricCount(e().installs) })
                  : `v${e().version}`;
              return categoryLabel(e().category) + " · " + base;
            };
            return (
              <View
                testID={`plugin-card-${e().id}`}
                class="rounded-2xl border border-border/85 bg-card p-4 justify-between gap-3 hover:border-foreground/25 hover:bg-muted/25"
                style={{
                  width: cardWidth(),
                  borderCurve: "continuous",
                  ...sipButtonTransition(),
                }}
              >
                <View class="gap-3">
                  <View class="flex-row items-center gap-3">
                    <View role="button" accessibilityLabel={e().name} style={{ cursor: "pointer" }}
                      onPress={() => p.details(e())} class="active:opacity-75">
                      <PluginPortrait id={e().id} icon={(inst() && pluginIcon(inst()!)) || e().icon} category={e().category} />
                    </View>
                    <View class="flex-1 min-w-0 gap-1">
                      <View role="button" style={{ cursor: "pointer" }} onPress={() => p.details(e())} class="active:opacity-75">
                        <Text class="text-[15px] font-semibold text-foreground line-clamp-2">
                          {inst() ? pluginDisplayName(inst()!) : e().name}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1.5">
                        <View role="button" testID={`plugin-author-filter-${e().id}`}
                          onPress={() => marketplaceAuthorFilter.set(e().author)} style={{ cursor: "pointer" }}
                          class="rounded min-w-0 hover:bg-accent active:opacity-75" >
                          <Text class="text-[11.5px] text-muted-foreground line-clamp-1">{e().author}</Text>
                        </View>
                        <If when={e().officialStarter}>
                          <Text class="text-[10.5px] text-muted-foreground font-medium shrink-0">{t("plugins.officialBadge")}</Text>
                        </If>
                      </View>
                    </View>
                  </View>

                  <View
                    style={{ cursor: "pointer", minHeight: 40 }}
                    onPress={() => void p.details(e())}
                  >
                    <Text class="text-[13px] text-muted-foreground leading-[20px] line-clamp-2">
                      {e().tagline || e().description}
                    </Text>
                  </View>
                </View>

                <View class="flex-row items-center justify-between gap-2 pt-0.5">
                  <If when={Boolean(inst())}>
                    <View class="flex-row items-center gap-1">
                      <Ico icon={Check} size={13} class="text-blue-600 dark:text-blue-300" />
                      <Text class="text-[11.5px] font-medium text-blue-600 dark:text-blue-300">{t("plugins.installedBadge")}</Text>
                    </View>
                  </If>
                  <Text class="text-[11.5px] text-muted-foreground/85 tabular-nums line-clamp-1 flex-1">
                    {inst() ? "" : metaFooter()}
                  </Text>

                  <If when={Boolean(inst())}>
                    <View class="flex-row items-center gap-1 shrink-0">
                      <If when={launchable()}>
                        <SipButton
                          testID={`plugin-open-${e().id}`}
                          variant="secondary"
                          size="sm"
                          icon={ArrowUpRight}
                          label={t("plugins.openPlugin")}
                          onPress={() => p.open(inst()!)}
                        />
                        <SipIconButton
                          testID={`plugin-config-${e().id}`}
                          icon={Settings}
                          tooltip={t("plugins.configure")}
                          onPress={() => openPluginSettings(inst()!)}
                        />
                      </If>
                      <If when={!launchable() && canImportNow()}>
                        <SipButton
                          testID={`plugin-import-run-${e().id}`}
                          variant="secondary"
                          size="sm"
                          icon={Download}
                          loading={() => p.importing() === e().id}
                          label={t("plugins.runImportShort")}
                          onPress={() => void p.runImport(inst()!)}
                        />
                        <SipIconButton
                          testID={`plugin-config-${e().id}`}
                          icon={Settings}
                          tooltip={t("plugins.configure")}
                          onPress={() => openPluginSettings(inst()!)}
                        />
                      </If>
                      <If when={!launchable() && !canImportNow()}>
                        <SipButton
                          testID={`plugin-config-${e().id}`}
                          variant="secondary"
                          size="sm"
                          icon={Settings}
                          label={t("plugins.configure")}
                          onPress={() => openPluginSettings(inst()!)}
                        />
                      </If>
                    </View>
                  </If>
                  <If when={!inst()}>
                    <View
                      class="shrink-0"
                      tooltip={
                        pluginSafeMode().safeMode ? (
                          <SipTooltip label={t("plugins.safeMode.turnOffFirst")} />
                        ) : undefined
                      }
                    >
                      <SipButton
                        testID={`plugin-install-${e().id}`}
                        variant="primary"
                        size="sm"
                        loading={() => busy()}
                        disabled={() => pluginSafeMode().safeMode}
                        label={() => (busy() ? t("plugins.installing") : t("plugins.install"))}
                        onPress={() => void p.install(e())}
                      />
                    </View>
                  </If>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}
