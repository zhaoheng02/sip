/**
 * [INPUT]: PluginArtwork 绘制用户所选插件图标。pluginStore (installedPlugins, pluginSafeMode, pluginRegistries, enableCommunityPlugins, disableCommunityPlugins, loadPluginMarketplace, refreshInstalledPluginsQuietly, openPluginCatalog, openPluginSettings, upsertInstalledLocal, canBatchSyncHighlights, pluginConfiguredSummary, pluginUsageHint), comicStore (openComicBrowser), sipApi, appStore (selectChannel, notify), SipDialog, SipButton, Icons, settingAnchor
 * [OUTPUT]: exports SettingsPluginsPanel — dedicated Settings › 插件 management panel with Safe Mode gate, quick actions (Marketplace, AI Studio, Install local folder, Install from URL), installed plugin management (Comic browser, Sync highlights, Browse catalog, Settings, Enable/Disable, Uninstall), decentralized Registry management, and collapsible runtime diagnostics logs
 * [POS]: Mounted as Settings › 插件 inside SettingsView
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { PluginPortrait } from "./PluginArtwork";
import { Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import { loadHighlights, notify, personalFeeds, selectChannel } from "../store/appStore";
import { openComicBrowser } from "../store/comicStore";
import {
  canBatchSyncHighlights,
  disableCommunityPlugins,
  enableCommunityPlugins,
  installedPlugins,
  isPluginShownInSidebar,
  loadPluginMarketplace,
  openPluginCatalog,
  openPluginSettings,
  pluginConfiguredSummary,
  pluginDisplayName,
  pluginIcon,
  pluginRegistries,
  pluginSafeMode,
  pluginUsageHint,
  refreshInstalledPluginsQuietly,
  supportsSidebarPin,
  updatePluginSidebarPrefs,
  upsertInstalledLocal,
} from "../store/pluginStore";
import type { InstalledPluginV2, PluginRunLogEntry } from "../types";
import { t } from "../utils/i18n";
import { SIP_ACCENT } from "../utils/tokens";
import {
  AlertCircle,
  Blocks,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Code2,
  Download,
  FolderOpen,
  Globe,
  Ico,
  Link2,
  Plus,
  RefreshCw,
  Rss,
  Settings,
  Terminal,
  Trash2,
} from "./Icons";
import { settingAnchor } from "./SettingsJump";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";

function runtimeTierLabel(runtime: string): string {
  if (runtime === "recipe") return t("plugins.tierRecipe");
  if (runtime === "cli-json") return t("plugins.tierCli");
  return t("plugins.tierSandbox");
}

function extractInstallTarget(raw: string): { url: string; sha256?: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("sip://install-plugin")) {
    const qIdx = trimmed.indexOf("?");
    if (qIdx !== -1) {
      const params = new URLSearchParams(trimmed.slice(qIdx + 1));
      const manifest = params.get("manifest") ?? trimmed;
      const sha256 = params.get("sha256")?.trim() || undefined;
      return { url: manifest, sha256 };
    }
  }
  return { url: trimmed };
}

export function SettingsPluginsPanel() {
  const safeBusy = signal(false);
  const importing = signal(false);
  const refreshing = signal(false);
  const busyPluginId = signal<string | null>(null);
  const syncingPluginId = signal<string | null>(null);
  const fetchingFeedId = signal<string | null>(null);
  const importingPluginId = signal<string | null>(null);
  const uninstallTarget = signal<InstalledPluginV2 | null>(null);
  const uninstallBusy = signal(false);

  const urlModalOpen = signal(false);
  const urlInput = signal("");
  const urlBusy = signal(false);
  const urlError = signal<string | null>(null);

  const regName = signal("");
  const regUrl = signal("");
  const regAdding = signal(false);
  const regError = signal<string | null>(null);

  const logsOpen = signal(false);
  const logsLoading = signal(false);
  const logsError = signal<string | null>(null);
  const runLogs = signal<PluginRunLogEntry[]>([]);

  void refreshInstalledPluginsQuietly();

  async function loadRunLogs() {
    if (logsLoading()) return;
    logsLoading.set(true);
    logsError.set(null);
    try {
      const res = await sipApi.pluginRunLogs();
      runLogs.set(Array.isArray(res.logs) ? res.logs : []);
    } catch (e) {
      logsError.set(e instanceof Error ? e.message : String(e));
    } finally {
      logsLoading.set(false);
    }
  }

  function toggleLogs() {
    const next = !logsOpen();
    logsOpen.set(next);
    if (next) void loadRunLogs();
  }

  async function handleToggleSafeMode() {
    safeBusy.set(true);
    try {
      if (pluginSafeMode().safeMode) {
        await enableCommunityPlugins();
        notify(t("plugins.safeMode.enabledToast"));
      } else {
        await disableCommunityPlugins();
        notify(t("plugins.safeMode.title"));
      }
    } catch (e) {
      notify(String(e), "error");
    } finally {
      safeBusy.set(false);
    }
  }

  async function handleImportLocal() {
    try {
      const picked = await sipApi.pickLocalFolder("选择含 manifest.json 的插件目录");
      if (!picked.path) return;
      importing.set(true);
      const inst = await sipApi.pluginInstallLocalDir(picked.path);
      upsertInstalledLocal(inst);
      await loadPluginMarketplace();
      notify(`已安装本地插件：${inst.manifest.name}`);
      if (inst.manifest.settingsSchema.length > 0) {
        openPluginSettings(inst, { modal: true });
      }
    } catch (e) {
      notify(String(e), "error");
    } finally {
      importing.set(false);
    }
  }

  async function handleInstallFromUrl() {
    const { url, sha256 } = extractInstallTarget(urlInput());
    if (!url.startsWith("https://")) {
      urlError.set("请填写有效的 HTTPS manifest.json 链接");
      return;
    }
    urlBusy.set(true);
    urlError.set(null);
    try {
      const inst = await sipApi.installCommunityPlugin({
        manifestUrl: url,
        expectedSha256: sha256,
        consentAndEnable: false,
      });
      upsertInstalledLocal(inst);
      urlModalOpen.set(false);
      urlInput.set("");
      await loadPluginMarketplace();
      notify(`已安装：${inst.manifest.name}`);
      if (inst.manifest.settingsSchema.length > 0) {
        openPluginSettings(inst, { modal: true });
      }
    } catch (e) {
      urlError.set(e instanceof Error ? e.message : String(e));
    } finally {
      urlBusy.set(false);
    }
  }

  async function handleTogglePlugin(plugin: InstalledPluginV2) {
    busyPluginId.set(plugin.manifest.id);
    try {
      const updated = await sipApi.toggleCommunityPlugin(plugin.manifest.id, !plugin.enabled);
      upsertInstalledLocal(updated);
    } catch (e) {
      notify(String(e), "error");
    } finally {
      busyPluginId.set(null);
    }
  }

  async function handleSyncHighlights(plugin: InstalledPluginV2) {
    if (syncingPluginId()) return;
    syncingPluginId.set(plugin.manifest.id);
    try {
      const res = await sipApi.runPluginExport({
        pluginId: plugin.manifest.id,
        targetKind: "highlights_batch",
      });
      notify(
        typeof res.data?.message === "string"
          ? res.data.message
          : `已同步到 ${plugin.manifest.name}`,
      );
    } catch (e) {
      notify(`同步失败：${e instanceof Error ? e.message : String(e)}`, "error");
    } finally {
      syncingPluginId.set(null);
    }
  }

  async function handleFetchFeed(plugin: InstalledPluginV2) {
    if (fetchingFeedId()) return;
    fetchingFeedId.set(plugin.manifest.id);
    try {
      const res = await sipApi.fetchPluginFeed(plugin.manifest.id);
      const boot = await sipApi.bootstrap().catch(() => null);
      if (boot?.personalFeeds) personalFeeds.set(boot.personalFeeds);
      await loadPluginMarketplace();
      notify(res.message || `已拉取 ${res.fetched} 篇（新增 ${res.added} 篇）`);
    } catch (e) {
      notify(`拉取失败：${e instanceof Error ? e.message : String(e)}`, "error");
    } finally {
      fetchingFeedId.set(null);
    }
  }

  async function handleRunImport(plugin: InstalledPluginV2) {
    if (importingPluginId()) return;
    importingPluginId.set(plugin.manifest.id);
    try {
      const res = await sipApi.runPluginImport(plugin.manifest.id, false);
      const boot = await sipApi.bootstrap().catch(() => null);
      if (boot?.personalFeeds) personalFeeds.set(boot.personalFeeds);
      void loadHighlights();
      await loadPluginMarketplace();
      notify(
        res.message ||
          `已导入文章 ${res.articlesAdded} 篇、划线 ${res.highlightsImported} 条`,
      );
    } catch (e) {
      notify(`导入失败：${e instanceof Error ? e.message : String(e)}`, "error");
    } finally {
      importingPluginId.set(null);
    }
  }

  async function handleConfirmUninstall() {
    const target = uninstallTarget();
    if (!target) return;
    uninstallBusy.set(true);
    try {
      await sipApi.uninstallCommunityPlugin(target.manifest.id);
      uninstallTarget.set(null);
      await loadPluginMarketplace();
      notify(`已卸载：${target.manifest.name}`);
    } catch (e) {
      notify(String(e), "error");
    } finally {
      uninstallBusy.set(false);
    }
  }

  async function handleRefreshRegistries() {
    refreshing.set(true);
    try {
      await sipApi.refreshPluginRegistries();
      await loadPluginMarketplace();
      notify("已刷新插件源目录");
    } catch (e) {
      notify(String(e), "error");
    } finally {
      refreshing.set(false);
    }
  }

  async function handleAddRegistry() {
    const url = regUrl().trim();
    if (!url.startsWith("https://") && !url.startsWith("http://127.0.0.1")) {
      regError.set("插件源地址必须使用 HTTPS");
      return;
    }
    regAdding.set(true);
    regError.set(null);
    try {
      await sipApi.addPluginRegistry({ name: regName().trim(), url });
      regName.set("");
      regUrl.set("");
      await loadPluginMarketplace();
      notify("已添加插件源");
    } catch (e) {
      regError.set(e instanceof Error ? e.message : String(e));
    } finally {
      regAdding.set(false);
    }
  }

  return (
    <View testID="settings-plugins-panel" ref={settingAnchor("plugins")} class="gap-5">
      {/* Card 1: Overview, Safe Mode & Quick Add */}
      <View class="rounded-2xl border border-border bg-card p-5 gap-4">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <Ico icon={Blocks} size={16} class={SIP_ACCENT.icon} />
            <Text class="text-[15px] font-semibold text-foreground">{t("plugins.settingsCard.title")}</Text>
          </View>
          <Text class="text-[11.5px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
            {t("plugins.settingsCard.installedBadge", { count: installedPlugins().length })}
          </Text>
        </View>

        <Text class="text-[12.5px] text-muted-foreground leading-relaxed">
          {t("plugins.settingsCard.desc")}
        </Text>

        {/* Safe Mode Bar */}
        <View class="rounded-xl bg-muted/60 p-3.5 flex-row flex-wrap items-center justify-between gap-3">
          <View class="flex-1 min-w-[220px] gap-0.5">
            <View class="flex-row items-center gap-1.5">
              <Ico
                icon={AlertCircle}
                size={14}
                class={pluginSafeMode().safeMode ? SIP_ACCENT.icon : "text-emerald-600"}
              />
              <Text class="text-[13px] font-medium text-foreground">
                {pluginSafeMode().safeMode
                  ? t("plugins.safeMode.title")
                  : t("plugins.safeMode.enabledToast")}
              </Text>
            </View>
            <Text class="text-[12px] text-muted-foreground leading-snug">
              {pluginSafeMode().safeMode
                ? t("plugins.safeMode.desc")
                : t("plugins.perms.liability")}
            </Text>
          </View>
          <SipButton
            testID="settings-plugins-safe-toggle"
            variant={pluginSafeMode().safeMode ? "primary" : "ghost"}
            loading={() => safeBusy()}
            label={() =>
              safeBusy()
                ? t("plugins.safeMode.enabling")
                : pluginSafeMode().safeMode
                  ? t("plugins.safeMode.enable")
                  : t("plugins.safeMode.turnBackOn")
            }
            onPress={() => void handleToggleSafeMode()}
          />
        </View>

        {/* Quick Actions */}
        <View class="flex-row flex-wrap items-center gap-2">
          <SipButton
            testID="settings-open-plugins-btn"
            variant="primary"
            icon={Blocks}
            label={t("plugins.settingsCard.openMarket")}
            onPress={() =>
              void selectChannel({ mode: "plugins", tab: "browse", label: t("plugins.title") })
            }
          />
          <SipButton
            testID="settings-open-plugins-build-btn"
            variant="secondary"
            icon={Code2}
            label={t("plugins.settingsCard.openBuild")}
            onPress={() =>
              void selectChannel({ mode: "plugins", tab: "build", label: t("plugins.title") })
            }
          />
          <SipButton
            testID="settings-import-local-plugin-btn"
            variant="secondary"
            icon={FolderOpen}
            loading={() => importing()}
            label={() =>
              importing() ? t("plugins.installing") : t("plugins.installLocalDir")
            }
            onPress={() => void handleImportLocal()}
          />
          <SipButton
            testID="settings-install-url-plugin-btn"
            variant="secondary"
            icon={Link2}
            label={t("plugins.installFromUrl")}
            onPress={() => {
              urlError.set(null);
              urlModalOpen.set(true);
            }}
          />
        </View>
      </View>

      {/* Card 2: Installed Plugins Management */}
      <View testID="settings-installed-plugins" class="rounded-2xl border border-border bg-card p-5 gap-3.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-[14.5px] font-semibold text-foreground">{t("plugins.tabs.installed")}</Text>
          <Text class="text-[12px] text-muted-foreground">
            {t("plugins.settingsCard.installedBadge", { count: installedPlugins().length })}
          </Text>
        </View>

        <If when={installedPlugins().length === 0}>
          <View class="rounded-xl bg-muted/40 py-8 px-5 items-center gap-2">
            <Text class="text-[13.5px] font-medium text-foreground">{t("plugins.emptyInstalled")}</Text>
            <Text class="text-[12px] text-muted-foreground text-center leading-relaxed">
              {t("plugins.emptyInstalledDesc")}
            </Text>
            <View class="flex-row items-center gap-2 pt-2">
              <SipButton
                variant="primary"
                label={t("plugins.settingsCard.openMarket")}
                onPress={() =>
                  void selectChannel({ mode: "plugins", tab: "browse", label: t("plugins.title") })
                }
              />
              <SipButton
                variant="secondary"
                icon={FolderOpen}
                label={t("plugins.importLocal")}
                onPress={() => void handleImportLocal()}
              />
            </View>
          </View>
        </If>

        <View class="gap-2.5">
          <Each of={installedPlugins()}>
            {(plugin) => {
              const p = () => plugin();
              const summary = () => pluginConfiguredSummary(p());
              const canSync = () => canBatchSyncHighlights(p()) && p().enabled && !pluginSafeMode().safeMode;
              return (
                <View
                  testID={`settings-installed-plugin-${p().manifest.id}`}
                  class="rounded-xl border border-border bg-background p-4 gap-2.5"
                >
                  <View class="flex-row flex-wrap items-start justify-between gap-3">
                    <View class="flex-1 min-w-[200px] gap-1">
                      <View class="flex-row flex-wrap items-center gap-2">
                        <PluginPortrait id={p().manifest.id} icon={pluginIcon(p())} category={p().manifest.category} size={25} />
                        <Text class="text-[14px] font-semibold text-foreground">{pluginDisplayName(p())}</Text>
                        <If when={pluginDisplayName(p()) !== p().manifest.name}>
                          <Text class="text-[11px] text-muted-foreground">
                            {t("plugins.sidebar.originalName", { name: p().manifest.name })}
                          </Text>
                        </If>
                        <Text class="text-[11.5px] text-muted-foreground">v{p().manifest.version}</Text>
                        <Text class="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                          {runtimeTierLabel(p().manifest.runtime)}
                        </Text>
                        <Text
                          class={`text-[11px] px-2 py-0.5 rounded-full ${
                            p().enabled
                              ? "bg-emerald-500/10 text-emerald-700"
                              : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {p().enabled ? "已启用" : "已停用"}
                        </Text>
                      </View>
                      <Text class="text-[12px] text-muted-foreground leading-snug">
                        {p().manifest.tagline}
                      </Text>
                      <If when={summary() !== null}>
                        <Text class="text-[11.5px] text-foreground/75 line-clamp-1">
                          目标目录：{summary()}
                        </Text>
                      </If>
                      <Text class="text-[11.5px] text-muted-foreground leading-snug">
                        {pluginUsageHint(p().manifest.capabilities, p().manifest.exportTargets)}
                      </Text>
                    </View>

                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <If when={canSync()}>
                        <SipButton
                          testID={`settings-sync-plugin-${p().manifest.id}`}
                          variant="secondary"
                          icon={RefreshCw}
                          loading={() => syncingPluginId() === p().manifest.id}
                          label={() =>
                            syncingPluginId() === p().manifest.id
                              ? t("plugins.syncingHighlights")
                              : t("plugins.syncHighlightsNow")
                          }
                          onPress={() => void handleSyncHighlights(p())}
                        />
                      </If>
                      <If when={p().manifest.capabilities.includes("comic") && p().enabled && !pluginSafeMode().safeMode}>
                        <SipButton
                          testID={`settings-open-comic-${p().manifest.id}`}
                          variant="primary"
                          icon={BookOpen}
                          label={t("plugins.openComicBrowser")}
                          onPress={() => openComicBrowser(p().manifest.id)}
                        />
                      </If>
                      <If when={p().manifest.capabilities.includes("catalog")}>
                        <SipButton
                          variant="secondary"
                          icon={FolderOpen}
                          label={t("plugins.openCatalog")}
                          onPress={() => openPluginCatalog(p())}
                        />
                      </If>
                      <If when={p().manifest.capabilities.includes("feed") && p().enabled && !pluginSafeMode().safeMode}>
                        <SipButton
                          testID={`settings-fetch-feed-${p().manifest.id}`}
                          variant="secondary"
                          icon={RefreshCw}
                          loading={() => fetchingFeedId() === p().manifest.id}
                          label={() =>
                            fetchingFeedId() === p().manifest.id
                              ? t("plugins.fetchingFeed")
                              : t("plugins.fetchFeedNow")
                          }
                          onPress={() => void handleFetchFeed(p())}
                        />
                        <SipButton
                          variant="ghost"
                          icon={Rss}
                          label={t("plugins.openPluginFeed")}
                          onPress={() =>
                            void selectChannel({
                              mode: "personal",
                              feedId: `plugin-${p().manifest.id}`,
                              label: p().manifest.name,
                            })
                          }
                        />
                      </If>
                      <If when={p().manifest.capabilities.includes("importer") && p().enabled && !pluginSafeMode().safeMode}>
                        <SipButton
                          testID={`settings-run-import-${p().manifest.id}`}
                          variant="secondary"
                          icon={Download}
                          loading={() => importingPluginId() === p().manifest.id}
                          label={() =>
                            importingPluginId() === p().manifest.id
                              ? t("plugins.runningImport")
                              : t("plugins.runImportNow")
                          }
                          onPress={() => void handleRunImport(p())}
                        />
                      </If>
                      <If when={supportsSidebarPin(p()) && p().enabled && !pluginSafeMode().safeMode}>
                        <SipButton
                          testID={`settings-sidebar-toggle-${p().manifest.id}`}
                          variant="ghost"
                          label={() =>
                            isPluginShownInSidebar(p())
                              ? t("plugins.sidebar.pinnedBadge")
                              : t("plugins.sidebar.pinToSidebar")
                          }
                          onPress={() => {
                            const next = !isPluginShownInSidebar(p());
                            void updatePluginSidebarPrefs(p(), { visible: next })
                              .then(() =>
                                notify(
                                  next
                                    ? t("plugins.sidebar.pinnedBadge")
                                    : t("plugins.sidebar.hiddenToast", {
                                        name: pluginDisplayName(p()),
                                      }),
                                ),
                              )
                              .catch((e) => notify(String(e), "error"));
                          }}
                        />
                      </If>
                      <SipButton
                        testID={`settings-config-plugin-${p().manifest.id}`}
                        variant="secondary"
                        icon={Settings}
                        label={t("plugins.configure")}
                        onPress={() => openPluginSettings(p())}
                      />
                      <SipButton
                        variant="ghost"
                        label={() => (p().enabled ? "停用" : "启用")}
                        loading={() => busyPluginId() === p().manifest.id}
                        onPress={() => void handleTogglePlugin(p())}
                      />
                      <SipButton
                        variant="ghost"
                        icon={Trash2}
                        label={t("plugins.uninstall")}
                        onPress={() => uninstallTarget.set(p())}
                      />
                    </View>
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </View>

      {/* Card 3: Decentralized Registries */}
      <View class="rounded-2xl border border-border bg-card p-5 gap-3.5">
        <View class="flex-row items-center justify-between gap-2">
          <View class="gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">{t("plugins.registries.title")}</Text>
            <Text class="text-[12px] text-muted-foreground">{t("plugins.registries.desc")}</Text>
          </View>
          <SipButton
            variant="ghost"
            icon={RefreshCw}
            loading={() => refreshing()}
            label={() => (refreshing() ? t("plugins.refreshing") : t("plugins.refresh"))}
            onPress={() => void handleRefreshRegistries()}
          />
        </View>

        <View class="flex-row flex-wrap items-center gap-2">
          <Input
            value={regName()}
            onChange={(e) => regName.set(e.value)}
            placeholder={t("plugins.registries.namePlaceholder")}
            class="w-[160px] px-3 py-2 rounded-xl border border-border bg-background text-[12.5px] text-foreground"
          />
          <Input
            value={regUrl()}
            onChange={(e) => regUrl.set(e.value)}
            placeholder={t("plugins.registries.urlPlaceholder")}
            class="flex-1 min-w-[220px] px-3 py-2 rounded-xl border border-border bg-background text-[12.5px] text-foreground"
          />
          <SipButton
            variant="primary"
            icon={Plus}
            loading={() => regAdding()}
            label={() => (regAdding() ? t("plugins.registries.adding") : t("plugins.registries.add"))}
            onPress={() => void handleAddRegistry()}
          />
        </View>
        <If when={regError() !== null}>
          <Text class="text-[12px] text-destructive">{regError()}</Text>
        </If>

        <View class="gap-2">
          <Each of={pluginRegistries()}>
            {(reg) => {
              const r = () => reg();
              return (
                <View class="rounded-xl border border-border bg-background p-3 flex-row flex-wrap items-center justify-between gap-2.5">
                  <View class="flex-1 min-w-[200px] gap-0.5">
                    <View class="flex-row items-center gap-2">
                      <Ico icon={Globe} size={13} class="text-muted-foreground" />
                      <Text class="text-[13px] font-medium text-foreground">{r().name}</Text>
                      <If when={r().builtin}>
                        <Text class="text-[10.5px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                          {t("plugins.registries.builtin")}
                        </Text>
                      </If>
                      <Text class="text-[11px] text-muted-foreground">
                        {t("plugins.registries.count", { count: r().pluginCount })}
                      </Text>
                    </View>
                    <Text class="text-[11.5px] text-muted-foreground line-clamp-1">{r().url}</Text>
                    <If when={!!r().lastError}>
                      <Text class="text-[11px] text-destructive">{r().lastError}</Text>
                    </If>
                  </View>
                  <View class="flex-row items-center gap-1.5">
                    <SipButton
                      variant="ghost"
                      label={() => (r().enabled ? "已启用" : "已停用")}
                      onPress={() =>
                        void sipApi
                          .togglePluginRegistry(r().id, !r().enabled)
                          .then(() => loadPluginMarketplace())
                          .catch((e) => notify(String(e), "error"))
                      }
                    />
                    <If when={!r().builtin}>
                      <SipButton
                        variant="ghost"
                        icon={Trash2}
                        label={t("plugins.registries.remove")}
                        onPress={() =>
                          void sipApi
                            .removePluginRegistry(r().id)
                            .then(() => loadPluginMarketplace())
                            .catch((e) => notify(String(e), "error"))
                        }
                      />
                    </If>
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </View>

      {/* Card 4: Collapsible Runtime Diagnostics Logs */}
      <View testID="settings-plugin-logs-card" class="rounded-2xl border border-border bg-card p-5 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <View
            role="button"
            testID="settings-plugin-logs-toggle"
            onPress={toggleLogs}
            style={{ cursor: "pointer" }}
            class="flex-1 flex-row items-center gap-2 py-0.5 rounded-lg hover:bg-accent/50 active:opacity-75"
          >
            <Ico icon={Terminal} size={15} class="text-muted-foreground" />
            <Text class="text-[14.5px] font-semibold text-foreground">
              {t("plugins.logs.title")}
            </Text>
            <Ico
              icon={logsOpen() ? ChevronUp : ChevronDown}
              size={14}
              class="text-muted-foreground"
            />
          </View>
          <If when={logsOpen()}>
            <SipButton
              testID="settings-plugin-logs-refresh"
              variant="ghost"
              icon={RefreshCw}
              loading={() => logsLoading()}
              label={() =>
                logsLoading() ? t("plugins.refreshing") : t("plugins.logs.refresh")
              }
              onPress={() => void loadRunLogs()}
            />
          </If>
        </View>

        <If when={logsOpen()}>
          <View class="gap-2 pt-1">
            <If when={logsError() !== null}>
              <View class="p-3 rounded-xl bg-destructive/10">
                <Text class="text-[12px] text-destructive">{logsError()}</Text>
              </View>
            </If>
            <If when={!logsLoading() && !logsError() && runLogs().length === 0}>
              <Text class="text-[12.5px] text-muted-foreground py-3">
                {t("plugins.logs.empty")}
              </Text>
            </If>
            <If when={runLogs().length > 0}>
              <Scroll style={{ maxHeight: 280 }}>
                <View class="gap-1.5 pr-1">
                  <Each of={runLogs()}>
                    {(entry) => {
                      const row = () => entry();
                      return (
                        <View class="rounded-xl border border-border bg-background px-3 py-2 gap-1">
                          <View class="flex-row flex-wrap items-center justify-between gap-2">
                            <View class="flex-row items-center gap-2 min-w-0 flex-1">
                              <Text
                                class={`text-[10.5px] px-1.5 py-0.5 rounded-full shrink-0 ${
                                  row().ok
                                    ? "bg-emerald-500/10 text-emerald-700"
                                    : "bg-destructive/10 text-destructive"
                                }`}
                              >
                                {row().ok ? t("plugins.logs.ok") : t("plugins.logs.fail")}
                              </Text>
                              <Text class="text-[12px] font-medium text-foreground line-clamp-1">
                                {row().action}
                              </Text>
                              <Text class="text-[11px] text-muted-foreground line-clamp-1">
                                {row().pluginId}
                              </Text>
                            </View>
                            <Text class="text-[11px] font-mono text-muted-foreground shrink-0">
                              {`${row().durationMs} ms`}
                            </Text>
                          </View>
                          <If when={Boolean(row().errorCode || row().errorMessage)}>
                            <Text class="text-[11.5px] text-destructive leading-snug">
                              {[row().errorCode, row().errorMessage].filter(Boolean).join(" · ")}
                            </Text>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </Scroll>
            </If>
          </View>
        </If>
      </View>

      {/* Install from URL Dialog */}
      <If when={urlModalOpen()}>
        <SipDialog
          open={true}
          onClose={() => urlModalOpen.set(false)}
          width={500}
          title={t("plugins.installFromUrl")}
          subtitle={t("plugins.perms.liability")}
        >
          <View class="gap-3">
            <Input
              value={urlInput()}
              onChange={(e) => urlInput.set(e.value)}
              placeholder={t("plugins.installUrlPlaceholder")}
              class="px-3 py-2 rounded-xl border border-border bg-background text-[13px] text-foreground"
            />
            <If when={urlError() !== null}>
              <Text class="text-[12px] text-destructive">{urlError()}</Text>
            </If>
            <View class="flex-row justify-end gap-2">
              <SipButton variant="ghost" label="取消" onPress={() => urlModalOpen.set(false)} />
              <SipButton
                variant="primary"
                loading={() => urlBusy()}
                label={t("plugins.installUrlConfirm")}
                onPress={() => void handleInstallFromUrl()}
              />
            </View>
          </View>
        </SipDialog>
      </If>

      {/* Uninstall Confirm Dialog */}
      <If when={uninstallTarget() !== null}>
        <SipDialog
          open={true}
          onClose={() => uninstallTarget.set(null)}
          width={420}
          title={t("plugins.uninstallTitle")}
          subtitle={t("plugins.uninstallDesc", { name: uninstallTarget()!.manifest.name })}
        >
          <View class="flex-row justify-end gap-2">
            <SipButton variant="ghost" label="取消" onPress={() => uninstallTarget.set(null)} />
            <SipButton
              variant="danger"
              loading={() => uninstallBusy()}
              label={() => (uninstallBusy() ? t("plugins.uninstalling") : t("plugins.uninstall"))}
              onPress={() => void handleConfirmUninstall()}
            />
          </View>
        </SipDialog>
      </If>
    </View>
  );
}
