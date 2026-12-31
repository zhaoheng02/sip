/**
 * [INPUT]: PluginGallery、PluginArtwork、pluginStore, comicStore (openComicBrowser), sipApi, appStore (sidebarVisible, notify, readerReturnStack, returnToPreviousArticle), Clipboard, openUrl, SipDialog, SipButton, SipTooltip, Icons
 * [OUTPUT]: exports PluginMarketplaceView — 4-tab desktop community plugin marketplace (Discover with Safe Mode gate, author filter & v2.2 categories, Installed with comic browser launcher & local folder install, AI Agent Studio with comic/translator/assistant_tool/hook scenarios, Decentralized Registries)
 * [POS]: Full-width Studio view inside SipShell when activeChannel().mode === "plugins"
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { PluginGallery } from "./PluginGallery";
import { PluginIconPicker, PluginPortrait } from "./PluginArtwork";
import { untracked, Clipboard, computed, effect, openUrl, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import {
  activeChannel,
  loadHighlights,
  notify,
  openSettingsPage,
  personalFeeds,
  readerReturnStack,
  returnToPreviousArticle,
  selectChannel,
  sidebarVisible,
} from "../store/appStore";
import { openComicBrowser } from "../store/comicStore";
import { createHorizontalMenuScroll } from "../utils/horizontalMenuScroll";
import {
  buildRemixPrompt,
  canBatchSyncHighlights,
  canLaunchPluginDirectly,
  disableCommunityPlugins,
  enableCommunityPlugins,
  formatMetricCount,
  installedPlugins,
  isPluginShownInSidebar,
  loadPluginMarketplace,
  marketplaceCategory,
  marketplaceTab,
  openPluginCatalog,
  openPluginSettings,
  pluginConfiguredSummary,
  pluginDetailTarget,
  pluginDisplayName,
  pluginIcon,
  pluginRegistries,
  pluginSafeMode,
  pluginUsageHint,
  supportsSidebarPin,
  updatePluginSidebarPrefs,
  upsertInstalledLocal,
} from "../store/pluginStore";
import type {
  InstalledPluginV2,
  PluginMarketplaceTab,
  PluginRegistryEntry,
  PluginValidationReport,
} from "../types";
import { t } from "../utils/i18n";
import { sipButtonTransition } from "../utils/motion";
import { SIP_ACCENT, SIP_LAYOUT } from "../utils/tokens";
import { ReaderReturnButton } from "./AmbientRecallCards";
import {
  AlertCircle,
  ArrowUpRight,
  BookOpen,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  Heart,
  Ico,
  Blocks,
  Link2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Rss,
  Settings,
  Terminal,
  Trash2,
  X,
} from "./Icons";
import { Popup, popupAnchor, SipPopoverCard } from "./Popup";
import { SipButton } from "./SipButton";
import { SipIconButton } from "./SipChrome";
import { SipDialog } from "./SipDialog";
import { SipTooltip } from "./SipTooltip";

const AGENT_SCENARIOS = [
  { id: "notion", label: "导出到 Notion / Flomo / 飞书" },
  { id: "obsidian", label: "导出到 Obsidian / 本地文件夹" },
  { id: "openlist", label: "接入网盘 / OpenList / AList" },
  { id: "opds", label: "接入私有 OPDS 书库" },
  { id: "feed", label: "抓取网站自定义内容源" },
  { id: "import", label: "导入外部文章与划线（Raindrop / Readwise / Telegram 收藏）" },
  { id: "comic", label: "接入漫画源（comic）" },
  { id: "translator", label: "接入翻译 / 查词插件（translator）" },
  { id: "assistant_tool", label: "添加助理工具（assistant_tool）" },
  { id: "hook", label: "添加自动化钩子（hook）" },
] as const;

export function PluginMarketplaceView() {
  const paneWidth = signal(1000);
  const enablingSafe = signal(false);
  const refreshing = signal(false);
  const busyPluginId = signal<string | null>(null);
  const syncingPluginId = signal<string | null>(null);
  const fetchingFeedId = signal<string | null>(null);
  const importingPluginId = signal<string | null>(null);
  const detailReadme = signal<string>("");
  const uninstallTarget = signal<InstalledPluginV2 | null>(null);
  const uninstallBusy = signal(false);

  // URL install dialog & Install menu state
  const urlModalOpen = signal(false);
  const urlInput = signal("");
  const urlBusy = signal(false);
  const urlError = signal<string | null>(null);
  const installMenuOpen = signal(false);
  const installMenuAnchor = popupAnchor();

  // AI Agent Studio state
  const agentScenario = signal("notion");
  const agentIdea = signal("");
  const agentBase = signal<{ scenario: string; idea: string; prompt: string } | null>(null);
  const agentIcon = signal("");
  const agentPromptText = computed(() => {
    const base = agentBase();
    if (!base || base.scenario !== agentScenario() || base.idea !== agentIdea()) return "";
    const guide = agentIcon()
      ? t("plugins.iconInstruction") + ' `"icon": "' + agentIcon() + '"`'
      : t("plugins.iconGuide");
    return base.prompt + "\n\n" + guide;
  });
  let promptRequest = 0;
  const copiedPrompt = signal(false);
  const copiedSkillCmd = signal(false);
  const copiedPublishPrompt = signal(false);
  const copiedRemixId = signal<string | null>(null);
  const validatingLocal = signal(false);
  const installingLocalDir = signal(false);
  const localReport = signal<{ path: string; report: PluginValidationReport } | null>(null);

  // Registry add state
  const regName = signal("");
  const regUrl = signal("");
  const regAdding = signal(false);
  const regError = signal<string | null>(null);

  const installedById = computed(() => {
    const map: Record<string, InstalledPluginV2> = {};
    for (const p of installedPlugins()) map[p.manifest.id] = p;
    return map;
  });
  const tabMenu = createHorizontalMenuScroll(() => marketplaceTab());

  function openInstalledPlugin(plugin: InstalledPluginV2) {
    const caps = plugin.manifest.capabilities ?? [];
    if (caps.includes("catalog")) {
      openPluginCatalog(plugin);
      return;
    }
    if (caps.includes("comic")) {
      openComicBrowser(plugin.manifest.id);
      return;
    }
    if (caps.includes("feed")) {
      void selectChannel({
        mode: "personal",
        feedId: `plugin-${plugin.manifest.id}`,
        label: pluginDisplayName(plugin),
      });
    }
  }

  effect(() => {
    const ch = activeChannel();
    if (ch.mode === "plugins") {
      if (ch.tab) marketplaceTab.set(ch.tab);
      if (ch.category) marketplaceCategory.set(ch.category);
      untracked(() => void loadPluginMarketplace());
    }
  });

  effect(() => {
    const scenario = agentScenario();
    const idea = agentIdea();
    const request = ++promptRequest;
    void sipApi
      .getPluginAgentPrompt(scenario, idea)
      .then((res) => { if (request === promptRequest) agentBase.set({ scenario, idea, prompt: res.prompt }); })
      .catch(() => {});
  });

  async function handleEnableSafeMode() {
    enablingSafe.set(true);
    try {
      await enableCommunityPlugins();
      notify(t("plugins.safeMode.enabledToast"));
    } catch (e) {
      notify(String(e), "error");
    } finally {
      enablingSafe.set(false);
    }
  }

  async function handleRefresh() {
    refreshing.set(true);
    try {
      await sipApi.refreshPluginRegistries();
      await loadPluginMarketplace();
    } catch (e) {
      notify(String(e), "error");
    } finally {
      refreshing.set(false);
    }
  }

  async function handleOpenDetail(entry: PluginRegistryEntry) {
    pluginDetailTarget.set(entry);
    detailReadme.set("");
    try {
      const res = await sipApi.recordPluginView(entry.id);
      if (res.readme) detailReadme.set(res.readme);
      await loadPluginMarketplace();
    } catch {
      // Non-fatal
    }
  }

  async function handleInstallEntry(entry: PluginRegistryEntry) {
    if (busyPluginId()) return;
    busyPluginId.set(entry.id);
    try {
      const inst = await sipApi.installCommunityPlugin({
        pluginId: entry.id,
        consentAndEnable: false,
      });
      upsertInstalledLocal(inst);
      await loadPluginMarketplace();
      notify(`已安装：${entry.name}`);
      if (inst.manifest.settingsSchema.length > 0) {
        openPluginSettings(inst, { modal: true });
      }
    } catch (e) {
      notify(String(e), "error");
    } finally {
      busyPluginId.set(null);
    }
  }

  async function handleToggleInstalled(plugin: InstalledPluginV2) {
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

  async function handleInstallLocalDir() {
    if (installingLocalDir()) return;
    try {
      const picked = await sipApi.pickLocalFolder("选择含 manifest.json 的插件目录");
      if (!picked.path) return;
      installingLocalDir.set(true);
      const inst = await sipApi.pluginInstallLocalDir(picked.path);
      upsertInstalledLocal(inst);
      await loadPluginMarketplace();
      notify(`已安装本地插件：${inst.manifest.name}`);
      if (inst.manifest.settingsSchema.length > 0) {
        openPluginSettings(inst, { modal: true });
      }
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
    } finally {
      installingLocalDir.set(false);
    }
  }

  async function handleCopyRemix(entry: PluginRegistryEntry) {
    const prompt = buildRemixPrompt(entry);
    await Clipboard.write({ text: prompt });
    copiedRemixId.set(entry.id);
    notify(t("plugins.remixCopied"));
    setTimeout(() => {
      if (copiedRemixId() === entry.id) copiedRemixId.set(null);
    }, 1800);
  }

  async function handleImportLocalPlugin() {
    try {
      const picked = await sipApi.pickLocalFolder("选择含 manifest.json 的插件目录");
      if (!picked.path) return;
      validatingLocal.set(true);
      const report = await sipApi.validateLocalPlugin(picked.path);
      localReport.set({ path: picked.path, report });
      if (report.valid && marketplaceTab() === "installed") {
        const inst = await sipApi.installCommunityPlugin({
          localPath: picked.path,
          consentAndEnable: pluginSafeMode().safeMode,
        });
        await loadPluginMarketplace();
        notify(`已安装本地插件：${inst.manifest.name}`);
      }
    } catch (e) {
      notify(String(e), "error");
    } finally {
      validatingLocal.set(false);
    }
  }

  async function handleInstallLocalValidated() {
    const cur = localReport();
    if (!cur || !cur.report.valid) return;
    busyPluginId.set(cur.report.manifest?.id ?? "local");
    try {
      const inst = await sipApi.installCommunityPlugin({
        localPath: cur.path,
        consentAndEnable: true,
      });
      await loadPluginMarketplace();
      notify(`已安装：${inst.manifest.name}`);
      marketplaceTab.set("installed");
    } catch (e) {
      notify(String(e), "error");
    } finally {
      busyPluginId.set(null);
    }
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
      urlModalOpen.set(false);
      urlInput.set("");
      await loadPluginMarketplace();
      notify(`已安装：${inst.manifest.name}`);
    } catch (e) {
      urlError.set(e instanceof Error ? e.message : String(e));
    } finally {
      urlBusy.set(false);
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

  function tierLabel(runtime: string): string {
    if (runtime === "recipe") return t("plugins.tierRecipe");
    if (runtime === "cli-json") return t("plugins.tierCli");
    return t("plugins.tierSandbox");
  }

  async function copyPrompt() {
    const text = agentPromptText();
    if (!text) return;
    await Clipboard.write({ text });
    copiedPrompt.set(true);
    notify(t("plugins.build.copiedPrompt"));
    setTimeout(() => copiedPrompt.set(false), 1800);
  }

  async function copySkillCmd() {
    await Clipboard.write({ text: "sip plugin skill" });
    copiedSkillCmd.set(true);
    notify(t("plugins.build.copiedSkillCmd"));
    setTimeout(() => copiedSkillCmd.set(false), 1800);
  }

  async function copyPublishPrompt() {
    const publishPrompt = `请把我刚开发好的 Sip 插件（sip-plugin/v2）上架到 Sip 社区插件市场：
1. 先运行 sip plugin validate 和 sip plugin test 确认全部通过。
2. 确保插件代码已推送到我的公开 GitHub 仓库并打好固定版本 Tag（例如 v1.0.0，禁止使用 main/master 浮动链接）。
3. 在我确认承担插件合规与法律责任后，调用：
   curl -X POST https://sip-plugins.qiaomu.ai/api/submissions -H "Content-Type: application/json" -d '{"manifestUrl":"https://raw.githubusercontent.com/<owner>/<repo>/<tag>/manifest.json","repository":"https://github.com/<owner>/<repo>","liabilityAccepted":true}'
4. 把返回的 SHA-256 和 sip://install-plugin 一键安装链接发给我。`;
    await Clipboard.write({ text: publishPrompt });
    copiedPublishPrompt.set(true);
    notify("已复制给 Agent 一键上架的指令");
    setTimeout(() => copiedPublishPrompt.set(false), 1800);
  }

  return (
    <View testID="plugin-marketplace-view" onLayout={e => paneWidth.set(e.bounds.size.width)} class="flex-1 flex-col bg-background overflow-hidden">
      {/* Top Bar */}
      <View
        desktop={{ windowDrag: true }}
        class="flex-row items-center justify-between border-b border-border bg-background pr-4"
        style={{
          height: SIP_LAYOUT.TOP_BAR_H,
          paddingLeft: sidebarVisible() ? 16 : SIP_LAYOUT.TRAFFIC_LIGHT_SAFE_LEFT,
        }}
      >
        <View class="flex-row items-center gap-3 min-w-0 flex-1">
          <View
            onPress={() => sidebarVisible.update((v) => !v)}
            role="button"
            accessibilityLabel={sidebarVisible() ? t("common.collapseSidebar") : t("common.expandSidebar")}
            tooltip={<SipTooltip label={() => (sidebarVisible() ? t("common.collapseSidebar") : t("common.expandSidebar"))} />}
            style={{ cursor: "pointer" }}
            class="p-1.5 rounded-md hover:bg-accent active:opacity-75"
          >
            <Ico icon={sidebarVisible() ? PanelLeftClose : PanelLeftOpen} size={15} class="text-muted-foreground" />
          </View>
          <If when={readerReturnStack().length > 0}>
            <ReaderReturnButton
              title={() => readerReturnStack()[readerReturnStack().length - 1]?.title ?? ""}
              depth={() => readerReturnStack().length}
              onPress={() => void returnToPreviousArticle()}
            />
          </If>
          <If when={paneWidth() >= 900}><View class="flex-row items-center gap-1.5">
            <Ico icon={Blocks} size={15} class={SIP_ACCENT.icon} />
            <Text class="text-[14.5px] font-semibold text-foreground">{t("plugins.title")}</Text>
          </View></If>

          <Scroll
            horizontal={true}
            class="min-w-0"
            fadingEdgeLength={16}
            ref={tabMenu.scrollRef}
            onLayout={tabMenu.onViewportLayout}
            onScroll={tabMenu.onScroll}
            onScrollEnd={tabMenu.onScrollEnd}
          ><View class="flex-row items-center gap-1" onLayout={tabMenu.onContentLayout}>
            {(["browse", "installed", "build", "registries"] as PluginMarketplaceTab[]).map((tabId) => {
              const active = () => marketplaceTab() === tabId;
              const labelKey =
                tabId === "browse"
                  ? "plugins.tabs.browse"
                  : tabId === "installed"
                    ? "plugins.tabs.installed"
                    : tabId === "build"
                      ? "plugins.tabs.build"
                      : "plugins.tabs.registries";
              return (
                <View
                  testID={`plugins-tab-${tabId}`}
                  role="button"
                  onLayout={tabMenu.onItemLayout(tabId)}
                  onPress={() => marketplaceTab.set(tabId)}
                  style={{ cursor: "pointer", flexShrink: 0 }}
                  class={`px-2.5 py-1 rounded-lg ${active() ? "bg-accent" : "hover:bg-accent"}`}
                >
                  <Text class={`text-[12.5px] ${active() ? `${SIP_ACCENT.text} font-medium` : "text-muted-foreground"}`}>
                    {t(labelKey)}
                    {tabId === "installed" && installedPlugins().length > 0 ? ` (${installedPlugins().length})` : ""}
                  </Text>
                </View>
              );
            })}
          </View></Scroll>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <View ref={installMenuAnchor.ref}>
            <SipButton
              testID="plugins-install-menu-btn"
              variant="secondary"
              size="sm"
              icon={Plus}
              label={t("plugins.installMenu")}
              onPress={() => installMenuOpen.update((v) => !v)}
            />
          </View>
          <If when={installMenuOpen()}>
            <Popup anchor={installMenuAnchor} align="end" close={() => installMenuOpen.set(false)}>
              <SipPopoverCard class="p-1.5 gap-0.5" style={{ minWidth: 204 }}>
                <View
                  testID="plugins-install-local-dir-btn"
                  role="button"
                  onPress={() => {
                    installMenuOpen.set(false);
                    void handleInstallLocalDir();
                  }}
                  style={{ cursor: "pointer", borderCurve: "continuous" }}
                  class="flex-row items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-accent/70 active:opacity-75"
                >
                  <Ico icon={FolderOpen} size={14} class="text-muted-foreground" />
                  <Text class="text-[12.5px] font-medium text-foreground">
                    {t("plugins.installLocalDir")}
                  </Text>
                </View>
                <View
                  role="button"
                  onPress={() => {
                    installMenuOpen.set(false);
                    urlError.set(null);
                    urlModalOpen.set(true);
                  }}
                  style={{ cursor: "pointer", borderCurve: "continuous" }}
                  class="flex-row items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-accent/70 active:opacity-75"
                >
                  <Ico icon={Link2} size={14} class="text-muted-foreground" />
                  <Text class="text-[12.5px] font-medium text-foreground">
                    {t("plugins.installFromUrl")}
                  </Text>
                </View>
              </SipPopoverCard>
            </Popup>
          </If>
          <SipIconButton
            icon={RefreshCw}
            tooltip={() => (refreshing() ? t("plugins.refreshing") : t("plugins.refresh"))}
            disabled={() => refreshing()}
            onPress={() => void handleRefresh()}
          />
          <SipIconButton
            icon={Settings}
            tooltip={t("plugins.openSettings")}
            onPress={() => openSettingsPage("plugins")}
          />
          <SipIconButton
            icon={ExternalLink}
            tooltip={t("plugins.openWebStore")}
            onPress={() => void openUrl("https://sip-plugins.qiaomu.ai")}
          />
        </View>
      </View>

      {/* Main Content */}
      <Scroll class="flex-1">
        <View class="w-full max-w-[1180px] self-center px-6 py-5 gap-4">
          {/* ── TAB 1: DISCOVER MARKETPLACE ── */}
          <If when={marketplaceTab() === "browse"}>
            <If when={pluginSafeMode().safeMode}>
              <View
                testID="plugins-safe-mode-card"
                class="rounded-2xl border border-border bg-card p-5 gap-3"
              >
                <View class="flex-row items-center gap-2">
                  <Ico icon={AlertCircle} size={17} class={SIP_ACCENT.icon} />
                  <Text class="text-[15px] font-semibold text-foreground">{t("plugins.safeMode.title")}</Text>
                </View>
                <Text class="text-[13px] text-muted-foreground leading-relaxed">
                  {t("plugins.safeMode.desc")}
                </Text>
                <View class="flex-row items-center gap-2 pt-1">
                  <SipButton
                    testID="plugins-enable-safe-mode-btn"
                    variant="primary"
                    loading={() => enablingSafe()}
                    label={() => (enablingSafe() ? t("plugins.safeMode.enabling") : t("plugins.safeMode.enable"))}
                    onPress={() => void handleEnableSafeMode()}
                  />
                </View>
              </View>
            </If>

            <PluginGallery installed={installedById} busy={busyPluginId} importing={importingPluginId}
              open={openInstalledPlugin} details={handleOpenDetail} install={handleInstallEntry} runImport={handleRunImport} />
          </If>

          {/* ── TAB 2: INSTALLED ── */}
          <If when={marketplaceTab() === "installed"}>
            <View class="flex-row flex-wrap items-center justify-between gap-3">
              <View class="flex-row items-center gap-2">
                <SipButton
                  variant="secondary"
                  icon={FolderOpen}
                  loading={() => installingLocalDir()}
                  label={() =>
                    installingLocalDir()
                      ? t("plugins.installing")
                      : t("plugins.installLocalDir")
                  }
                  onPress={() => void handleInstallLocalDir()}
                />
                <SipButton
                  variant="secondary"
                  icon={Link2}
                  label={t("plugins.installFromUrl")}
                  onPress={() => {
                    urlError.set(null);
                    urlModalOpen.set(true);
                  }}
                />
              </View>
              <If when={!pluginSafeMode().safeMode}>
                <SipButton
                  variant="ghost"
                  label={t("plugins.safeMode.turnBackOn")}
                  onPress={() => void disableCommunityPlugins()}
                />
              </If>
            </View>

            <If when={installedPlugins().length === 0}>
              <View class="rounded-2xl border border-border bg-card py-14 px-6 items-center gap-2">
                <Text class="text-[14.5px] font-medium text-foreground">{t("plugins.emptyInstalled")}</Text>
                <Text class="text-[13px] text-muted-foreground">{t("plugins.emptyInstalledDesc")}</Text>
                <View class="flex-row items-center gap-2 pt-3">
                  <SipButton variant="primary" label={t("plugins.tabs.browse")} onPress={() => marketplaceTab.set("browse")} />
                  <SipButton variant="secondary" label={t("plugins.tabs.build")} onPress={() => marketplaceTab.set("build")} />
                </View>
              </View>
            </If>

            <View class="gap-3">
              <Each of={installedPlugins()}>
                {(plugin) => {
                  const p = () => plugin();

                  const summary = () => pluginConfiguredSummary(p());
                  const canSync = () => canBatchSyncHighlights(p()) && p().enabled && !pluginSafeMode().safeMode;
                  return (
                    <View
                      testID={`installed-plugin-${p().manifest.id}`}
                      class="rounded-2xl border border-border bg-card p-4 flex-row flex-wrap items-center justify-between gap-4"
                      style={{ borderCurve: "continuous" }}
                    >
                      <View class="flex-1 min-w-[240px] flex-row items-start gap-3">
                        <PluginPortrait id={p().manifest.id} category={p().manifest.category} icon={pluginIcon(p())} />
                        <View class="flex-1 min-w-0 gap-1">
                          <View class="flex-row flex-wrap items-center gap-2">
                            <Text class="text-[14.5px] font-semibold text-foreground">
                              {pluginDisplayName(p())}
                            </Text>
                            <If when={pluginDisplayName(p()) !== p().manifest.name}>
                              <Text class="text-[11px] text-muted-foreground">
                                {t("plugins.sidebar.originalName", { name: p().manifest.name })}
                              </Text>
                            </If>
                            <Text class="text-[11.5px] text-muted-foreground">v{p().manifest.version}</Text>
                            <Text
                              class={`text-[11px] px-2 py-0.5 rounded-full ${
                                p().enabled
                                  ? "bg-blue-500/10 text-blue-700 dark:text-blue-300"
                                  : "bg-muted text-muted-foreground"
                              }`}
                            >
                              {p().enabled ? "已启用" : "已停用"}
                            </Text>
                          </View>
                          <Text class="text-[12.5px] text-muted-foreground">{p().manifest.tagline}</Text>
                          <If when={summary() !== null}>
                            <Text class="text-[11.5px] text-foreground/75 line-clamp-1">
                              目标目录：{summary()}
                            </Text>
                          </If>
                          <Text class="text-[11.5px] text-muted-foreground leading-snug">
                            {pluginUsageHint(p().manifest.capabilities, p().manifest.exportTargets)}
                          </Text>
                          <If when={!!p().lastStatus}>
                            <Text class="text-[11.5px] text-muted-foreground">{p().lastStatus}</Text>
                          </If>
                        </View>
                      </View>

                      <View class="flex-row flex-wrap items-center gap-2">
                        <If when={supportsSidebarPin(p()) && p().enabled && !pluginSafeMode().safeMode}>
                          <SipButton
                            testID={`installed-sidebar-toggle-${p().manifest.id}`}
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
                        <If when={canSync()}>
                          <SipButton
                            testID={`installed-sync-${p().manifest.id}`}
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
                            testID={`installed-open-comic-${p().manifest.id}`}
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
                            testID={`installed-fetch-feed-${p().manifest.id}`}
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
                            testID={`installed-run-import-${p().manifest.id}`}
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
                        <SipButton
                          testID={`installed-settings-${p().manifest.id}`}
                          variant="secondary"
                          icon={Settings}
                          label={t("plugins.configure")}
                          onPress={() => openPluginSettings(p())}
                        />
                        <SipButton
                          variant="ghost"
                          label={() => (p().enabled ? "停用" : "启用")}
                          loading={() => busyPluginId() === p().manifest.id}
                          onPress={() => void handleToggleInstalled(p())}
                        />
                        <SipButton
                          variant="ghost"
                          icon={Trash2}
                          label={t("plugins.uninstall")}
                          onPress={() => uninstallTarget.set(p())}
                        />
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          {/* ── TAB 3: AI AGENT STUDIO ── */}
          <If when={marketplaceTab() === "build"}>
            <View class="rounded-2xl border border-border bg-card p-6 gap-4">
              <View class="flex-row items-center gap-2">
                <Ico icon={Code2} size={18} class={SIP_ACCENT.icon} />
                <Text class="text-[16px] font-semibold text-foreground">{t("plugins.build.title")}</Text>
              </View>
              <Text class="text-[13px] text-muted-foreground leading-relaxed">
                {t("plugins.build.desc")}
              </Text>

              <View class="flex-row flex-wrap gap-1.5">
                {AGENT_SCENARIOS.map((sc) => {
                  const active = () => agentScenario() === sc.id;
                  return (
                    <View
                      testID={`agent-scenario-${sc.id}`}
                      role="button"
                      onPress={() => { agentScenario.set(sc.id); copiedPrompt.set(false); }}
                      style={{ cursor: "pointer" }}
                      class={`px-3 py-1.5 rounded-full ${active() ? "bg-accent" : "bg-muted/70 hover:bg-muted"}`}
                    >
                      <Text class={`text-[12.5px] ${active() ? `${SIP_ACCENT.text} font-medium` : "text-muted-foreground"}`}>
                        {sc.label}
                      </Text>
                    </View>
                  );
                })}
              </View>

              <PluginIconPicker value={agentIcon} change={(v) => { agentIcon.set(v); copiedPrompt.set(false); }} />
              <Input
                testID="agent-idea-input"
                value={agentIdea()}
                onChange={(e) => { agentIdea.set(e.value); copiedPrompt.set(false); }}
                placeholder={t("plugins.build.ideaPlaceholder")}
                class="px-3.5 py-2.5 rounded-xl border border-border bg-background text-[13px] text-foreground"
              />

              <View class="flex-row flex-wrap items-center gap-2.5">
                <SipButton
                  testID="agent-copy-prompt-btn" disabled={() => !agentPromptText()}
                  variant="primary"
                  icon={copiedPrompt() ? Check : Copy}
                  label={copiedPrompt() ? t("plugins.build.copiedPrompt") : t("plugins.build.copyPrompt")}
                  onPress={() => void copyPrompt()}
                />
                <SipButton
                  variant="secondary"
                  icon={copiedSkillCmd() ? Check : Terminal}
                  label={() => (copiedSkillCmd() ? t("plugins.build.copiedSkillCmd") : t("plugins.build.copySkillCmd"))}
                  onPress={() => void copySkillCmd()}
                />
                <SipButton
                  variant="secondary"
                  icon={copiedPublishPrompt() ? Check : ExternalLink}
                  label={() => (copiedPublishPrompt() ? "已复制上架指令" : "复制给 Agent 一键上架")}
                  onPress={() => void copyPublishPrompt()}
                />
              </View>

              <View class="rounded-xl bg-muted/50 border border-border p-4">
                <Text testID="agent-instructions" class="text-[12px] text-foreground leading-relaxed">{agentPromptText()}</Text>
              </View>
            </View>

            <View class="rounded-2xl border border-border bg-card p-6 gap-3">
              <Text class="text-[15px] font-semibold text-foreground">{t("plugins.build.validateTitle")}</Text>
              <Text class="text-[13px] text-muted-foreground">{t("plugins.build.validateDesc")}</Text>
              <View class="flex-row items-center gap-2">
                <SipButton
                  variant="secondary"
                  icon={FolderOpen}
                  loading={() => validatingLocal()}
                  label={() => (validatingLocal() ? t("plugins.build.validating") : t("plugins.build.pickFolder"))}
                  onPress={() => void handleImportLocalPlugin()}
                />
              </View>

              <If when={localReport() !== null}>
                <View
                  class={`rounded-xl p-4 gap-2 ${
                    localReport()!.report.valid ? "bg-blue-500/10" : "bg-destructive/10"
                  }`}
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2">
                      <Ico
                        icon={localReport()!.report.valid ? CheckCircle2 : AlertCircle}
                        size={15}
                        class={localReport()!.report.valid ? "text-blue-600" : "text-destructive"}
                      />
                      <Text class={`text-[13px] font-medium ${localReport()!.report.valid ? "text-blue-700 dark:text-blue-300" : "text-destructive"}`}>
                        {localReport()!.report.valid ? t("plugins.build.validOk") : t("plugins.build.validFail")}
                      </Text>
                    </View>
                    <If when={localReport()!.report.valid}>
                      <SipButton
                        variant="primary"
                        label={t("plugins.build.installLocalNow")}
                        loading={() => busyPluginId() !== null}
                        onPress={() => void handleInstallLocalValidated()}
                      />
                    </If>
                  </View>
                  <Text class="text-[11.5px] text-muted-foreground">
                    SHA-256: {localReport()!.report.sha256}
                  </Text>
                  <Each of={localReport()!.report.errors}>
                    {(err) => <Text class="text-[12px] text-destructive">• {err()}</Text>}
                  </Each>
                  <Each of={localReport()!.report.warnings}>
                    {(warn) => <Text class="text-[12px] text-muted-foreground">• {warn()}</Text>}
                  </Each>
                </View>
              </If>
            </View>
          </If>

          {/* ── TAB 4: REGISTRIES ── */}
          <If when={marketplaceTab() === "registries"}>
            <View class="rounded-2xl border border-border bg-card p-6 gap-4">
              <View class="gap-1">
                <Text class="text-[15.5px] font-semibold text-foreground">{t("plugins.registries.title")}</Text>
                <Text class="text-[13px] text-muted-foreground">{t("plugins.registries.desc")}</Text>
              </View>

              <View class="flex-row flex-wrap items-center gap-2">
                <Input
                  testID="registry-name-input"
                  value={regName()}
                  onChange={(e) => regName.set(e.value)}
                  placeholder={t("plugins.registries.namePlaceholder")}
                  class="w-[180px] px-3 py-2 rounded-xl border border-border bg-background text-[13px] text-foreground"
                />
                <Input
                  testID="registry-url-input"
                  value={regUrl()}
                  onChange={(e) => regUrl.set(e.value)}
                  placeholder={t("plugins.registries.urlPlaceholder")}
                  class="flex-1 min-w-[240px] px-3 py-2 rounded-xl border border-border bg-background text-[13px] text-foreground"
                />
                <SipButton
                  testID="registry-add-btn"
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

              <View class="gap-2.5 pt-2">
                <Each of={pluginRegistries()}>
                  {(reg) => {
                    const r = () => reg();
                    return (
                      <View class="rounded-xl border border-border bg-background p-4 flex-row flex-wrap items-center justify-between gap-3">
                        <View class="flex-1 min-w-[220px] gap-0.5">
                          <View class="flex-row items-center gap-2">
                            <Ico icon={Globe} size={14} class="text-muted-foreground" />
                            <Text class="text-[13.5px] font-medium text-foreground">{r().name}</Text>
                            <If when={r().builtin}>
                              <Text class="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                                {t("plugins.registries.builtin")}
                              </Text>
                            </If>
                            <Text class="text-[11px] text-muted-foreground">
                              {t("plugins.registries.count", { count: r().pluginCount })}
                            </Text>
                          </View>
                          <Text class="text-[12px] text-muted-foreground line-clamp-1">
                            {r().url}
                          </Text>
                          <If when={!!r().lastError}>
                            <Text class="text-[11.5px] text-destructive">{r().lastError}</Text>
                          </If>
                        </View>
                        <View class="flex-row items-center gap-2">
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
          </If>
        </View>
      </Scroll>

      {/* Plugin Detail & Permissions Audit Dialog */}
      <If when={pluginDetailTarget() !== null}>
        {(() => {
          const entry = pluginDetailTarget()!;

          const inst = () => installedById()[entry.id];
          const launchable = () => Boolean(inst() && canLaunchPluginDirectly(inst()!));
          return (
            <SipDialog
              open={true}
              onClose={() => pluginDetailTarget.set(null)}
              testID="plugin-detail-dialog"
              width={560}
              title={`${inst() ? pluginDisplayName(inst()!) : entry.name} v${entry.version}`}
              subtitle={`${entry.author} · ${entry.license || "MIT"} · ${t("plugins.viewsCount", { count: formatMetricCount(entry.views) })} · ${t("plugins.installsCount", { count: formatMetricCount(entry.installs) })}`}
            >
              <View class="gap-4">
                <View class="flex-row flex-wrap items-center gap-2">
                  <PluginPortrait id={entry.id} icon={inst() ? pluginIcon(inst()!) : entry.icon} category={entry.category} size={40} />
                  <If when={Boolean(entry.protocolVersion)}>
                    <Text class="text-[11px] px-2 py-0.5 rounded-full bg-muted text-foreground/80">
                      {entry.protocolVersion}
                    </Text>
                  </If>
                  <If when={Boolean(entry.fundingUrl)}>
                    <View
                      role="button"
                      testID="plugin-detail-funding-btn"
                      onPress={() => void openUrl(entry.fundingUrl!)}
                      style={{ cursor: "pointer" }}
                      class="flex-row items-center gap-1 px-2.5 py-0.5 rounded-full bg-muted hover:bg-accent active:opacity-75"
                    >
                      <Ico icon={Heart} size={11.5} class={SIP_ACCENT.icon} />
                      <Text class="text-[11px] text-foreground">{t("plugins.fundAuthor")}</Text>
                    </View>
                  </If>
                </View>

                <Text class="text-[13px] text-foreground leading-relaxed">{entry.description || entry.tagline}</Text>

                <View class="rounded-xl bg-muted/50 p-3.5 gap-1">
                  <Text class="text-[12px] font-semibold text-foreground">{t("plugins.whereToUseTitle")}</Text>
                  <Text class="text-[12px] text-muted-foreground leading-relaxed">
                    {pluginUsageHint(entry.capabilities, entry.exportTargets)}
                  </Text>
                </View>

                <View class="rounded-xl bg-muted/60 p-4 gap-1.5">
                  <Text class="text-[12.5px] font-semibold text-foreground">{t("plugins.perms.title")}</Text>
                  <Text class="text-[12px] text-muted-foreground">
                    {t("plugins.perms.runtime")}：{tierLabel(entry.runtime)}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground">
                    {t("plugins.perms.domains")}：
                    {entry.permissions.domains.length > 0
                      ? entry.permissions.domains.join(", ")
                      : t("plugins.perms.domainsNone")}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground">
                    {t("plugins.perms.localNet")}：
                    {entry.permissions.localNetwork ? t("plugins.perms.localNetYes") : t("plugins.perms.localNetNo")}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground">
                    {t("plugins.perms.fs")}：
                    {entry.permissions.fs === "user-picked-dir" ? t("plugins.perms.fsPicked") : t("plugins.perms.fsNone")}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground">
                    {t("plugins.perms.sha")}：{entry.sha256.slice(0, 18)}…
                  </Text>
                  <Text class="text-[11.5px] text-muted-foreground pt-1">{t("plugins.perms.liability")}</Text>
                </View>

                <If when={!!detailReadme()}>
                  <Scroll style={{ maxHeight: 150 }}>
                    <Text class="text-[12px] text-muted-foreground leading-relaxed">{detailReadme()}</Text>
                  </Scroll>
                </If>

                <View class="flex-row flex-wrap items-center justify-between gap-2 pt-2 border-t border-border">
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <If when={!!entry.repository}>
                      <SipButton
                        variant="ghost"
                        icon={ExternalLink}
                        label="查看仓库"
                        onPress={() => void openUrl(entry.repository)}
                      />
                    </If>
                    <SipButton
                      testID="plugin-detail-remix-btn"
                      variant="secondary"
                      icon={copiedRemixId() === entry.id ? Check : Copy}
                      label={() =>
                        copiedRemixId() === entry.id
                          ? t("plugins.remixCopied")
                          : t("plugins.remixWithAi")
                      }
                      onPress={() => void handleCopyRemix(entry)}
                    />
                  </View>
                  <View class="flex-row items-center gap-2">
                    <SipButton variant="ghost" label="关闭" onPress={() => pluginDetailTarget.set(null)} />
                    <If when={Boolean(inst())}>
                      <If when={launchable()}>
                        <SipButton
                          testID="plugin-detail-open-btn"
                          variant="primary"
                          icon={ArrowUpRight}
                          label={t("plugins.openPluginFull")}
                          onPress={() => {
                            const target = inst()!;
                            pluginDetailTarget.set(null);
                            openInstalledPlugin(target);
                          }}
                        />
                        <SipButton
                          variant="secondary"
                          icon={Settings}
                          label={t("plugins.configure")}
                          onPress={() => {
                            const target = inst()!;
                            pluginDetailTarget.set(null);
                            openPluginSettings(target);
                          }}
                        />
                      </If>
                      <If when={!launchable()}>
                        <SipButton
                          variant="primary"
                          icon={Settings}
                          label={t("plugins.configure")}
                          onPress={() => {
                            pluginDetailTarget.set(null);
                            openPluginSettings(inst()!);
                          }}
                        />
                      </If>
                    </If>
                    <If when={!inst()}>
                      <SipButton
                        variant="primary"
                        disabled={() => pluginSafeMode().safeMode}
                        loading={() => busyPluginId() === entry.id}
                        label={() => (busyPluginId() === entry.id ? t("plugins.installing") : t("plugins.install"))}
                        onPress={() => void handleInstallEntry(entry)}
                      />
                    </If>
                  </View>
                </View>
              </View>
            </SipDialog>
          );
        })()}
      </If>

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
