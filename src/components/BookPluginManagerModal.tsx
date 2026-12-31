/**
 * [INPUT]: publicCatalogs 仅保留响应快且支持搜索的公共书库并区分推荐与折叠。古腾堡已内置，不重复添加网络预设。bookStore (bookPlugins, opdsCatalogs, pluginManagerOpen, pluginManagerInitialTab, pendingPluginManifestUrl, reloadBookPlugins, shelfDiscoverOpen), sipApi, Picker, Clipboard, openUrl, SipDialog, SipButton, Icons
 * [OUTPUT]: exports BookPluginManagerModal — 3-tab neutral external book provider plugin installer, redesigned OPDS 1.2 catalog manager (top-mounted custom OPDS quick-connect form with 4 self-hosted template chips, paste button, progressive auth/name section, auto-fill feedTitle, local discovery strip, featured public catalogs + collapsible niche/foreign catalogs), and built-in offline developer guide
 * [POS]: 发现好书与书架共用弹窗。优先展示已保存目录。公共目录无需安装插件。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { publicCatalogs } from "../utils/publicBooks";
import { t } from "../utils/i18n";
import { Clipboard, effect, openUrl, Picker, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import { notify, selectChannel } from "../store/appStore";
import {
  bookPlugins,
  opdsCatalogs,
  pendingPluginManifestUrl,
  pluginManagerInitialTab,
  pluginManagerOpen,
  reloadBookPlugins,
  shelfDiscoverOpen,
} from "../store/bookStore";
import type { BookPluginPreview, BookPluginStatus, OpdsCatalog } from "../types";
import {
  Blocks,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Code2,
  Copy,
  ExternalLink,
  FolderOpen,
  Ico,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  X,
} from "./Icons";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";

const STANDARD_EBOOKS_URL = "https://standardebooks.org/feeds/opds";
const publicHints: Record<string, () => string> = {
  fireside: () => t("publicBooks.fireside"),
  textos: () => t("publicBooks.textos"),
  wolne: () => t("publicBooks.wolne"),
  anarchist: () => t("publicBooks.anarchist"),
};
const featuredPublicCatalogs = publicCatalogs.filter((c) => c.featured);
const morePublicCatalogs = publicCatalogs.filter((c) => !c.featured);
const catalogAddress = (url: string) => url.trim().replace(/\/+$/, "")
  .replace(/^https:\/\/firesidefolio\.com\/opds\/catalog\/epub$/, publicCatalogs[0].url);

const PLUGIN_DOCS_URL = "https://github.com/joeseesun/sip/blob/main/docs/BOOK-PLUGINS.md";

const AI_PLUGIN_PROMPT = `请帮我把下面这个命令行书库工具封装成 Sip 的 sip-book-plugin/v1 插件清单 JSON。

要求：
1. 输出纯 JSON，严格遵循以下字段：
   - schemaVersion: 1
   - id: 小写字母/数字/连字符/下划线（2~48 位）
   - name, version, description, homepage, author, license
   - kind: "cli-json"
   - runtime: { binaryName, detectInPath, githubRelease?: { repo, tag: "latest", checksumsAsset, binaryPathInArchive, assets: { "darwin-arm64", "darwin-x86_64", "windows-x86_64", "windows-arm64", "linux-x86_64", "linux-arm64" } } }
     （资产名支持 {tag}、{version} 和 * 通配符）
   - auth?: { checkArgs, loginTerminalCommand（禁止 ; | \` $( 换行）, loginHint, quotaFields?: { used, limit, remaining, accountName, accountEmail } }
   - commands:
     - versionArgs?: string[]
     - search: { args（支持 {query} {limit} {page} {format}）, optionalFlags?: { format: [...] }, itemsPath, pagePath?, totalPagesPath?, fields: { id, title, authors?, year?, language?, format?, size?, coverUrl?, publisher?, description? } }
     - download: { args（支持 {id} {dir}）, pathField, sizeField? }
2. 只调用工具自身的 JSON 子命令，不要拼接 shell。
3. 目标工具信息如下：
[在这里粘贴工具的 GitHub 仓库链接或 --help 输出]`;

const MANIFEST_TEMPLATE_JSON = JSON.stringify(
  {
    schemaVersion: 1,
    id: "my-book-cli",
    name: "示例书库插件",
    version: "1.0.0",
    description: "替换为该命令行书库工具的简短说明。",
    homepage: "https://example.com",
    author: "Your Name",
    license: "MIT",
    kind: "cli-json",
    runtime: {
      binaryName: "my-book-cli",
      detectInPath: true,
    },
    commands: {
      versionArgs: ["--version"],
      search: {
        args: ["search", "{query}", "--json", "--limit", "{limit}", "--page", "{page}"],
        itemsPath: "books",
        pagePath: "page",
        totalPagesPath: "total_pages",
        fields: {
          id: "id",
          title: "title",
          authors: "authors",
          year: "year",
          format: "format",
          size: "size",
          coverUrl: "cover",
        },
      },
      download: {
        args: ["download", "{id}", "--dir", "{dir}", "--json"],
        pathField: "path",
      },
    },
  },
  null,
  2
);

interface OpdsTemplate {
  id: string;
  label: string;
  name: string;
  url: string;
  needsAuth: boolean;
  hint: string;
}

const OPDS_TEMPLATES: readonly OpdsTemplate[] = [
  {
    id: "calibre",
    label: "Calibre",
    name: "Calibre 内容服务器",
    url: "http://127.0.0.1:8080/opds",
    needsAuth: false,
    hint: "在 Calibre 顶部点击「连接/共享 → 启动内容服务器」即可直连；连局域网电脑请替换 IP。",
  },
  {
    id: "calibre-web",
    label: "Calibre-Web",
    name: "Calibre-Web",
    url: "http://192.168.1.x:8083/opds",
    needsAuth: false,
    hint: "请将 IP 替换为你的 NAS 局域网地址；若开启鉴权请展开下方填写账号密码。",
  },
  {
    id: "komga",
    label: "Komga",
    name: "Komga",
    url: "http://192.168.1.x:25600/opds/v1.2/catalog",
    needsAuth: true,
    hint: "请替换为你的 Komga 地址，并在下方填写登录邮箱与密码。",
  },
  {
    id: "kavita",
    label: "Kavita",
    name: "Kavita",
    url: "http://192.168.1.x:5000/api/opds/YOUR_API_KEY",
    needsAuth: false,
    hint: "在 Kavita「账号设置 → 3rd Party Clients」复制专属 OPDS 地址直接粘贴。",
  },
];

function formatSize(bytes?: number): string {
  if (!bytes) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatOpdsTestSummary(res: {
  entryCount: number;
  navCount?: number;
  hasSearch: boolean;
  feedTitle?: string;
}): string {
  const parts: string[] = [];
  if (res.feedTitle) parts.push(`「${res.feedTitle}」`);
  if (res.entryCount > 0) parts.push(`${res.entryCount} 本直链书籍`);
  if ((res.navCount ?? 0) > 0) parts.push(`${res.navCount} 个分类目录`);
  if (res.entryCount === 0 && (res.navCount ?? 0) === 0) parts.push("目录为空");
  parts.push(res.hasSearch ? "支持搜索" : "仅支持目录浏览");
  return `✓ 连接成功 · ${parts.join(" · ")}`;
}

export function BookPluginManagerModal() {
  const tab = signal<"plugins" | "opds" | "guide">("opds");

  // Plugin state
  const manifestUrl = signal("");
  const previewing = signal(false);
  const preview = signal<BookPluginPreview | null>(null);
  const previewSource = signal<{ url?: string; json?: string } | null>(null);
  const accepted = signal(false);
  const useSystemBinary = signal(false);
  const installing = signal(false);
  const statusMap = signal<Record<string, BookPluginStatus>>({});
  const checkingId = signal<string | null>(null);
  const statusNote = signal<string | null>(null);
  const statusTone = signal<"ok" | "err">("ok");
  const copiedKey = signal<string | null>(null);

  // OPDS state
  const opdsName = signal("");
  const opdsUrl = signal("");
  const opdsUser = signal("");
  const opdsPass = signal("");
  const opdsPresetHint = signal<string | null>(null);
  const opdsTesting = signal(false);
  const opdsSaving = signal(false);
  const opdsNote = signal<string | null>(null);
  const opdsTone = signal<"ok" | "err">("ok");
  const opdsRowTestingId = signal<string | null>(null);
  const opdsRowNotes = signal<Record<string, { ok: boolean; text: string }>>({});
  const localOpdsFound = signal<
    {
      name: string;
      url: string;
      requiresAuth: boolean;
      entryCount: number;
      navCount: number;
      hasSearch: boolean;
    }[]
  >([]);
  const localOpdsScanning = signal(false);
  const localOpdsScanned = signal(false);
  const showOpdsAdvanced = signal(false);
  const showMorePublicOpds = signal(false);
  const quickAddingUrl = signal<string | null>(null);

  const isOpdsSaved = (url: string) =>
    opdsCatalogs().some((c) => catalogAddress(c.url) === catalogAddress(url));

  async function scanLocalOpds() {
    if (localOpdsScanning()) return;
    localOpdsScanning.set(true);
    try {
      const res = await sipApi.discoverLocalOpds();
      localOpdsFound.set(res.found ?? []);
      localOpdsScanned.set(true);
    } catch {
      localOpdsScanned.set(true);
    } finally {
      localOpdsScanning.set(false);
    }
  }

  async function quickAddOpds(name: string, url: string, verify = false) {
    if (quickAddingUrl()) return;
    quickAddingUrl.set(url);
    opdsNote.set(null);
    try {
      if (verify) await sipApi.testOpdsCatalog({ url });
      const res = await sipApi.saveOpdsCatalog({ name, url, enabled: true });
      bookPlugins.set(res.plugins);
      opdsCatalogs.set(res.opdsCatalogs);
      notify(`✓ 已添加 OPDS 书库：${name}`);
    } catch (e) {
      notify(`添加失败：${String(e)}`, "error");
    } finally {
      quickAddingUrl.set(null);
    }
  }

  const busy = () => previewing() || installing() || opdsTesting() || opdsSaving();

  async function copyWithFeedback(key: string, text: string, msg: string) {
    await Clipboard.write({ text });
    copiedKey.set(key);
    notify(msg);
    setTimeout(() => {
      if (copiedKey() === key) copiedKey.set(null);
    }, 1800);
  }

  effect(() => {
    if (!pluginManagerOpen()) return;
    statusNote.set(null);
    opdsNote.set(null);
    opdsPresetHint.set(null);
    localOpdsScanned.set(false);
    void reloadBookPlugins().then(() => {
      for (const p of bookPlugins()) {
        void checkStatus(p.manifest.id);
      }
    });
    const pending = pendingPluginManifestUrl();
    const initialTab = pluginManagerInitialTab();
    if (pending) {
      pendingPluginManifestUrl.set(null);
      pluginManagerInitialTab.set(null);
      tab.set("plugins");
      manifestUrl.set(pending);
      void runPreview({ url: pending });
    } else if (initialTab) {
      pluginManagerInitialTab.set(null);
      tab.set(initialTab);
    }
  });

  effect(() => {
    if (pluginManagerOpen() && tab() === "opds" && !localOpdsScanned() && !localOpdsScanning()) {
      void scanLocalOpds();
    }
  });

  async function runPreview(src: { url?: string; json?: string }) {
    if (previewing()) return;
    previewing.set(true);
    preview.set(null);
    accepted.set(false);
    statusNote.set(null);
    try {
      const res = await sipApi.previewBookPlugin(src);
      preview.set(res);
      previewSource.set(src);
      useSystemBinary.set(Boolean(res.detectedPathBinary));
    } catch (e) {
      statusTone.set("err");
      statusNote.set(String(e));
    } finally {
      previewing.set(false);
    }
  }

  async function pickLocalManifest() {
    if (previewing()) return;
    const picked = await Picker.pickFiles({
      multiple: false,
      maxSize: 2 * 1024 * 1024,
      filters: [{ name: "插件清单 JSON", extensions: ["json"] }],
    }).catch(() => []);
    const first = picked[0];
    if (!first || first.status !== "read" || !first.file) return;
    const txt = await first.file.text();
    void runPreview({ json: txt });
  }

  async function confirmInstall() {
    const src = previewSource();
    const pv = preview();
    if (!src || !pv || installing() || !accepted()) return;
    installing.set(true);
    statusNote.set(null);
    try {
      const res = await sipApi.installBookPlugin({
        ...src,
        acceptedDisclaimer: true,
        useSystemBinary: useSystemBinary(),
      });
      bookPlugins.set(res.plugins);
      preview.set(null);
      previewSource.set(null);
      manifestUrl.set("");
      accepted.set(false);
      statusTone.set("ok");
      statusNote.set(`✓ 已安装插件「${res.plugin.manifest.name}」（${res.plugin.installedVersion}）`);
      notify(`✓ 已安装外部书库插件：${res.plugin.manifest.name}`);
      void checkStatus(res.plugin.manifest.id);
    } catch (e) {
      statusTone.set("err");
      statusNote.set(String(e));
    } finally {
      installing.set(false);
    }
  }

  async function checkStatus(id: string) {
    checkingId.set(id);
    try {
      const st = await sipApi.checkBookPluginStatus(id);
      statusMap.update((m) => ({ ...m, [id]: st }));
    } catch (e) {
      statusMap.update((m) => ({
        ...m,
        [id]: { ok: false, loggedIn: false, error: String(e) },
      }));
    } finally {
      checkingId.set(null);
    }
  }

  async function pickCustomBinary(id: string) {
    try {
      const { path } = await sipApi.pickAgentExecutable("选择插件可执行文件");
      if (!path) return;
      const res = await sipApi.setBookPluginBinary(id, path);
      bookPlugins.set(res.plugins);
      notify("✓ 已更新插件可执行文件路径");
      void checkStatus(id);
    } catch (e) {
      notify(`更新失败：${String(e)}`, "error");
    }
  }

  function applyOpdsTemplate(tpl: OpdsTemplate) {
    opdsName.set(tpl.name);
    opdsUrl.set(tpl.url);
    opdsPresetHint.set(tpl.hint);
    opdsNote.set(null);
    if (tpl.needsAuth) showOpdsAdvanced.set(true);
  }

  function applyStandardEbooks() {
    opdsName.set("Standard Ebooks");
    opdsUrl.set(STANDARD_EBOOKS_URL);
    opdsPresetHint.set("需要 Standard Ebooks 赞助会员邮箱作为「用户名」，密码留空。");
    opdsNote.set(null);
    showOpdsAdvanced.set(true);
  }

  async function pasteOpdsUrl() {
    try {
      const text = (await Clipboard.readText()).trim();
      if (!text) {
        opdsTone.set("err");
        opdsNote.set("剪贴板里没有文字");
        return;
      }
      opdsUrl.set(text);
      opdsPresetHint.set(null);
      opdsNote.set(null);
    } catch {
      opdsTone.set("err");
      opdsNote.set("请在输入框中直接粘贴地址");
    }
  }

  async function testOpds() {
    if (!opdsUrl().trim() || opdsTesting()) return;
    opdsTesting.set(true);
    opdsNote.set(null);
    try {
      const res = await sipApi.testOpdsCatalog({
        url: opdsUrl().trim(),
        username: opdsUser().trim(),
        password: opdsPass(),
      });
      if (!opdsName().trim() && res.feedTitle?.trim()) {
        opdsName.set(res.feedTitle.trim());
      }
      opdsTone.set("ok");
      opdsNote.set(formatOpdsTestSummary(res));
    } catch (e) {
      const msg = String(e);
      if (/账号|认证|401|403/.test(msg)) showOpdsAdvanced.set(true);
      opdsTone.set("err");
      opdsNote.set(msg);
    } finally {
      opdsTesting.set(false);
    }
  }

  async function testSavedOpds(cat: OpdsCatalog) {
    if (opdsRowTestingId()) return;
    opdsRowTestingId.set(cat.id);
    try {
      const res = await sipApi.testOpdsCatalog({
        id: cat.id,
        url: cat.url,
        username: cat.username,
      });
      opdsRowNotes.update((m) => ({
        ...m,
        [cat.id]: { ok: true, text: formatOpdsTestSummary(res) },
      }));
    } catch (e) {
      opdsRowNotes.update((m) => ({
        ...m,
        [cat.id]: { ok: false, text: String(e) },
      }));
    } finally {
      opdsRowTestingId.set(null);
    }
  }

  async function saveOpds() {
    if (!opdsUrl().trim() || opdsSaving()) return;
    opdsSaving.set(true);
    opdsNote.set(null);
    try {
      const res = await sipApi.saveOpdsCatalog({
        name: opdsName().trim(),
        url: opdsUrl().trim(),
        username: opdsUser().trim(),
        password: opdsPass(),
        enabled: true,
      });
      bookPlugins.set(res.plugins);
      opdsCatalogs.set(res.opdsCatalogs);
      opdsName.set("");
      opdsUrl.set("");
      opdsUser.set("");
      opdsPass.set("");
      opdsPresetHint.set(null);
      opdsTone.set("ok");
      opdsNote.set("✓ 已保存，现在可在「发现好书」中检索此书库");
      notify("✓ 已保存 OPDS 书库");
    } catch (e) {
      opdsTone.set("err");
      opdsNote.set(String(e));
    } finally {
      opdsSaving.set(false);
    }
  }

  function openDiscoverFromModal() {
    pluginManagerOpen.set(false);
    shelfDiscoverOpen.set(true);
  }

  function openMarketplaceFromBookModal(targetTab: "browse" | "build", category?: string) {
    pluginManagerOpen.set(false);
    shelfDiscoverOpen.set(false);
    void selectChannel({
      mode: "plugins",
      tab: targetTab,
      category,
      label: t("plugins.title"),
    });
  }

  return (
    <If when={pluginManagerOpen()}>
      <SipDialog
        width={720}
        height={650}
        maxWidth="94%"
        title="外部书库与插件管理"
        bodyClass="p-0 flex-1 flex-col overflow-hidden"
        closeDisabled={busy}
        onClose={() => pluginManagerOpen.set(false)}
        footerRight={
          <View class="flex-row items-center gap-2">
            <SipButton
              label="完整开发文档"
              icon={ExternalLink}
              variant="ghost"
              onPress={() => void openUrl(PLUGIN_DOCS_URL)}
            />
            <SipButton
              label="关闭"
              variant="secondary"
              disabled={busy}
              onPress={() => pluginManagerOpen.set(false)}
            />
          </View>
        }
      >
        {/* Neutral top 3-tab bar + quick doc link */}
        <View class="flex-row items-center justify-between gap-2 px-5 pt-3.5 pb-2.5 border-b border-border bg-background">
          <View class="flex-row items-center gap-1.5">
            {(
              [
                ["plugins", "外部书库插件"],
                ["opds", "OPDS 1.2 书库"],
                ["guide", "开发与接入指南"],
              ] as const
            ).map(([id, label]) => (
              <View
                role="button"
                onPress={() => tab.set(id)}
                style={{ cursor: "pointer" }}
                class={
                  tab() === id
                    ? "rounded-lg bg-sip-dot/12 px-3 py-1.5"
                    : "rounded-lg px-3 py-1.5 hover:bg-accent active:opacity-75"
                }
              >
                <Text
                  class={
                    tab() === id
                      ? "text-[12.5px] font-semibold text-sip-accent"
                      : "text-[12.5px] font-medium text-muted-foreground"
                  }
                >
                  {label}
                </Text>
              </View>
            ))}
          </View>
          <SipButton
            label="去发现好书"
            icon={Search}
            size="xs"
            variant="ghost"
            onPress={openDiscoverFromModal}
          />
        </View>

        <Scroll class="flex-1" contentStyle={{ padding: 18, gap: 14 }}>
          {/* ── TAB 1: EXTERNAL CLI-JSON PLUGINS ───────────────────────────── */}
          <If when={tab() === "plugins"}>
            <View class="rounded-xl border border-border bg-card p-3.5 gap-2.5">
              <View class="flex-row items-center gap-2">
                <Ico icon={Blocks} size={15} class="text-sip-accent" />
                <Text class="text-[13px] font-semibold text-foreground">
                  内置社区插件市场（推荐）
                </Text>
              </View>
              <Text class="text-[12px] leading-[18px] text-muted-foreground">
                连接 OpenList / AList 网盘、OPDS 书库，或将阅读内容导出到 Obsidian / Notion，可直接在 Sip 内置的社区插件市场浏览并一键安装，也支持让 AI Agent 一句话生成新插件（sip-plugin/v2）。
              </Text>
              <View class="flex-row flex-wrap items-center gap-2">
                <SipButton
                  testID="book-modal-open-plugin-market"
                  label="打开书库插件市场"
                  icon={Blocks}
                  size="sm"
                  variant="primary"
                  onPress={() => openMarketplaceFromBookModal("browse", "catalog")}
                />
                <SipButton
                  label="AI 写插件"
                  icon={Code2}
                  size="sm"
                  variant="secondary"
                  onPress={() => openMarketplaceFromBookModal("build")}
                />
              </View>
            </View>

            <Text class="text-[11.5px] leading-[17px] text-muted-foreground">
              下方仅用于导入第三方命令行书库工具清单（sip-book-plugin/v1）。Sip 不托管任何第三方盗版或私有书库内容，所有外部来源均由你自行授权添加。
            </Text>

            <View class="rounded-xl border border-border bg-muted p-3.5 gap-2.5">
              <View class="flex-row items-center gap-2">
                <View class="flex-1">
                  <Input
                    value={manifestUrl()}
                    onChange={(e) => manifestUrl.set(e.value)}
                    onSubmit={() => void runPreview({ url: manifestUrl().trim() })}
                    placeholder="粘贴插件清单 URL 或 sip://install-book-plugin?manifest=..."
                    class="h-8 rounded-lg border border-border bg-card px-3 text-[12px] text-foreground"
                  />
                </View>
                <SipButton
                  label="预检"
                  variant="primary"
                  size="sm"
                  loading={previewing}
                  disabled={() => !manifestUrl().trim()}
                  onPress={() => void runPreview({ url: manifestUrl().trim() })}
                />
                <SipButton
                  label="选择清单…"
                  icon={FolderOpen}
                  variant="secondary"
                  size="sm"
                  disabled={previewing}
                  onPress={() => void pickLocalManifest()}
                />
              </View>
              <If when={Boolean(statusNote())}>
                <Text
                  class={
                    statusTone() === "ok"
                      ? "text-[12px] text-foreground"
                      : "text-[12px] text-[#B91C1C] dark:text-[#F87171]"
                  }
                >
                  {statusNote()}
                </Text>
              </If>
            </View>

            {/* Preview & Explicit Consent Card */}
            <If when={Boolean(preview())}>
              {() => {
                const pv = preview()!;
                return (
                  <View class="rounded-xl border border-sip-dot/30 bg-card p-4 gap-3">
                    <View class="flex-row items-start justify-between gap-2">
                      <View class="gap-0.5 flex-1">
                        <Text class="text-[14px] font-semibold text-foreground">
                          {pv.manifest.name} · v{pv.manifest.version}
                        </Text>
                        <Text class="text-[11.5px] text-muted-foreground">
                          ID：{pv.manifest.id} · 协议：{pv.manifest.license || "未注明"} · 作者：{pv.manifest.author || "第三方"}
                        </Text>
                      </View>
                      <If when={pv.release.hasChecksumVerification}>
                        <View class="rounded-full bg-[#15803D]/12 px-2 py-0.5">
                          <Text class="text-[11px] font-medium text-foreground">
                            SHA-256 校验
                          </Text>
                        </View>
                      </If>
                    </View>
                    <If when={Boolean(pv.manifest.description)}>
                      <Text class="text-[12px] leading-[18px] text-foreground/85">
                        {pv.manifest.description}
                      </Text>
                    </If>
                    <View class="rounded-lg bg-muted p-2.5 gap-1">
                      <Text class="text-[11.5px] text-muted-foreground">
                        上游来源：{pv.release.repo || pv.manifest.homepage || "本地"} {pv.release.tag ? `(${pv.release.tag})` : ""}
                      </Text>
                      <If when={Boolean(pv.release.assetName)}>
                        <Text class="text-[11.5px] text-muted-foreground">
                          当前平台 ({pv.platform}) 安装包：{pv.release.assetName} {pv.release.assetSize ? `· ${formatSize(pv.release.assetSize)}` : ""}
                        </Text>
                      </If>
                      <If when={Boolean(pv.detectedPathBinary)}>
                        <View
                          role="button"
                          onPress={() => useSystemBinary.update((v) => !v)}
                          style={{ cursor: "pointer" }}
                          class="flex-row items-center gap-1.5 pt-1"
                        >
                          <View
                            class={
                              useSystemBinary()
                                ? "w-3.5 h-3.5 rounded bg-sip-dot items-center justify-center"
                                : "w-3.5 h-3.5 rounded border border-border bg-card"
                            }
                          >
                            <If when={useSystemBinary()}>
                              <Ico icon={Check} size={10} class="text-white" />
                            </If>
                          </View>
                          <Text class="text-[11.5px] text-foreground">
                            复用本机已安装程序（{pv.detectedPathBinary}）
                          </Text>
                        </View>
                      </If>
                      <If when={!pv.release.ok && !pv.detectedPathBinary}>
                        <Text class="text-[11.5px] text-[#B91C1C] dark:text-[#F87171]">
                          {pv.release.error}
                        </Text>
                      </If>
                    </View>

                    <View
                      role="button"
                      onPress={() => accepted.update((v) => !v)}
                      style={{ cursor: "pointer" }}
                      class="flex-row items-center gap-2"
                    >
                      <View
                        class={
                          accepted()
                            ? "w-4 h-4 rounded bg-sip-dot items-center justify-center"
                            : "w-4 h-4 rounded border border-border bg-card"
                        }
                      >
                        <If when={accepted()}>
                          <Ico icon={Check} size={11} class="text-white" />
                        </If>
                      </View>
                      <Text class="text-[11.5px] text-muted-foreground flex-1">
                        我了解该插件由第三方提供，内容来源与合规责任由我自行承担，Sip 仅在本机按指令调用该程序。
                      </Text>
                    </View>

                    <View class="flex-row items-center justify-end gap-2">
                      <SipButton label="取消" size="sm" variant="secondary" disabled={installing} onPress={() => preview.set(null)} />
                      <SipButton
                        label={pv.alreadyInstalled ? "重新安装" : "同意并安装"}
                        loadingLabel="下载校验中…"
                        size="sm"
                        variant="primary"
                        loading={installing}
                        disabled={() => !accepted() || (!pv.release.ok && !useSystemBinary())}
                        onPress={() => void confirmInstall()}
                      />
                    </View>
                  </View>
                );
              }}
            </If>

            {/* 3-Step Rich Empty State */}
            <If when={bookPlugins().length === 0 && !preview()}>
              <View class="rounded-xl border border-border bg-card p-5 gap-4">
                <View class="gap-1">
                  <Text class="text-[13.5px] font-semibold text-foreground">
                    3 步接入外部书库插件
                  </Text>
                  <Text class="text-[11.5px] text-muted-foreground">
                    没有现成插件？可以直接复制下方 AI 提示词，把任意命令行书库工具 30 秒变成 Sip 插件。
                  </Text>
                </View>

                <View class="gap-2.5">
                  {(
                    [
                      ["1", "获取插件清单", "从社区或自己编写一份 .sip-book-plugin.json 文件或链接。"],
                      ["2", "预检并确认安全", "粘贴链接点「预检」或「选择清单…」，核对来源仓库与 SHA-256 校验。"],
                      ["3", "直接搜书入库", "安装完成后自动接入「发现好书」，一键搜索下载并打开阅读。"],
                    ] as const
                  ).map(([num, title, desc]) => (
                    <View class="flex-row items-start gap-2.5">
                      <View class="w-5 h-5 rounded-full bg-muted items-center justify-center" style={{ flexShrink: 0, marginTop: 1 }}>
                        <Text class="text-[11px] font-semibold text-foreground">{num}</Text>
                      </View>
                      <View class="flex-1 gap-0.5">
                        <Text class="text-[12.5px] font-medium text-foreground">{title}</Text>
                        <Text class="text-[11.5px] text-muted-foreground">{desc}</Text>
                      </View>
                    </View>
                  ))}
                </View>

                <View class="flex-row flex-wrap items-center gap-2 pt-1 border-t border-border">
                  <SipButton
                    label={() => (copiedKey() === "ai-prompt" ? "已复制 AI 提示词" : "复制 AI 生成插件 Prompt")}
                    icon={Copy}
                    size="xs"
                    variant="primary"
                    onPress={() => void copyWithFeedback("ai-prompt", AI_PLUGIN_PROMPT, "已复制 AI 生成插件 Prompt，可直接粘贴给任意大模型")}
                  />
                  <SipButton
                    label={() => (copiedKey() === "tpl" ? "已复制模板" : "复制 JSON 模板")}
                    icon={Code2}
                    size="xs"
                    variant="secondary"
                    onPress={() => void copyWithFeedback("tpl", MANIFEST_TEMPLATE_JSON, "已复制最小合法插件清单模板")}
                  />
                  <SipButton
                    label="查看开发指南"
                    size="xs"
                    variant="ghost"
                    onPress={() => tab.set("guide")}
                  />
                </View>
              </View>
            </If>

            {/* Installed Plugins List */}
            <Each of={bookPlugins()}>
              {(item) => {
                const st = () => statusMap()[item().manifest.id];
                return (
                  <View class="rounded-xl border border-border bg-card p-3.5 gap-2.5">
                    <View class="flex-row items-start justify-between gap-3">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <View class="flex-row items-center gap-2">
                          <Text class="text-[13.5px] font-semibold text-foreground">
                            {item().manifest.name}
                          </Text>
                          <Text class="text-[11px] text-muted-foreground">
                            {item().installedVersion} · {item().binarySource === "system" ? "系统程序" : item().binarySource === "custom" ? "自定义路径" : "托管副本"}
                          </Text>
                        </View>
                        <Text class="text-[11.5px] text-muted-foreground line-clamp-1">
                          {item().binaryPath}
                        </Text>
                        <If when={Boolean(st())}>
                          <Text
                            class={
                              st()?.loggedIn
                                ? "text-[11.5px] text-foreground"
                                : "text-[11.5px] text-[#B91C1C] dark:text-[#F87171]"
                            }
                          >
                            {st()?.loggedIn
                              ? `✓ 已连接${st()?.accountName ? ` · ${st()?.accountName}` : ""}${
                                  st()?.quotaRemaining != null && st()?.quotaLimit != null
                                    ? ` · 今日剩余 ${st()?.quotaRemaining}/${st()?.quotaLimit}`
                                    : ""
                                }`
                              : st()?.error || "未登录，请点击「终端登录」完成认证"}
                          </Text>
                        </If>
                      </View>
                      <SipButton
                        size="xs"
                        label={() => (item().enabled ? "已启用" : "已停用")}
                        variant={() => (item().enabled ? "accent" : "secondary")}
                        onPress={async () => {
                          const res = await sipApi.toggleBookPlugin(item().manifest.id, !item().enabled);
                          bookPlugins.set(res.plugins);
                        }}
                      />
                    </View>

                    <View class="flex-row flex-wrap items-center gap-2">
                      <SipButton
                        label="去搜书"
                        icon={Search}
                        size="xs"
                        variant="primary"
                        onPress={openDiscoverFromModal}
                      />
                      <SipButton
                        label="刷新状态"
                        icon={RefreshCw}
                        size="xs"
                        variant="secondary"
                        loading={() => checkingId() === item().manifest.id}
                        onPress={() => void checkStatus(item().manifest.id)}
                      />
                      <If when={Boolean(item().manifest.auth?.loginTerminalCommand)}>
                        <SipButton
                          label="终端登录"
                          icon={Terminal}
                          size="xs"
                          variant="secondary"
                          onPress={async () => {
                            try {
                              const res = await sipApi.openBookPluginLoginTerminal(item().manifest.id);
                              if (res.opened) {
                                notify("已打开终端，请按提示完成登录");
                              } else {
                                await Clipboard.write({ text: res.command });
                                notify("已复制登录命令，请粘贴到终端执行");
                              }
                            } catch (e) {
                              notify(String(e), "error");
                            }
                          }}
                        />
                        <SipButton
                          label="复制命令"
                          icon={Copy}
                          size="xs"
                          variant="ghost"
                          onPress={async () => {
                            const tpl = item().manifest.auth?.loginTerminalCommand || "";
                            const cmd = tpl.replace("{bin}", `'${item().binaryPath}'`);
                            await Clipboard.write({ text: cmd });
                            notify("已复制终端登录命令");
                          }}
                        />
                      </If>
                      <SipButton
                        label="更换程序…"
                        icon={FolderOpen}
                        size="xs"
                        variant="ghost"
                        onPress={() => void pickCustomBinary(item().manifest.id)}
                      />
                      <SipButton
                        label="卸载"
                        icon={Trash2}
                        size="xs"
                        variant="ghost"
                        onPress={async () => {
                          const res = await sipApi.uninstallBookPlugin(item().manifest.id, true);
                          bookPlugins.set(res.plugins);
                          notify(`已卸载插件：${item().manifest.name}`);
                        }}
                      />
                    </View>
                  </View>
                );
              }}
            </Each>
          </If>

          {/* ── TAB 2: OPDS 1.2 CATALOGS ───────────────────────────────────── */}
          <If when={tab() === "opds"}>
            {/* Primary: Connect Custom OPDS / Calibre / NAS */}
            <View class="rounded-xl border border-border bg-muted p-3.5 gap-2.5">
              <View class="gap-0.5">
                <Text class="text-[13px] font-semibold text-foreground">
                  连接我的书库（Calibre / NAS / OPDS）
                </Text>
                <Text class="text-[11.5px] text-muted-foreground">
                  选一个模板或直接粘贴地址，局域网可用 HTTP。
                </Text>
              </View>

              <View class="flex-row flex-wrap gap-1.5">
                {OPDS_TEMPLATES.map((tpl) => {
                  const selected = () => opdsUrl().trim() === tpl.url;
                  return (
                    <View
                      role="button"
                      testID={`opds-tpl-${tpl.id}`}
                      onPress={() => applyOpdsTemplate(tpl)}
                      style={{ cursor: "pointer" }}
                      class={
                        selected()
                          ? "rounded-full border border-sip-accent/50 bg-sip-dot/12 px-2.5 py-1 active:opacity-75"
                          : "rounded-full border border-border bg-card px-2.5 py-1 hover:bg-accent active:opacity-75"
                      }
                    >
                      <Text
                        class={
                          selected()
                            ? "text-[11.5px] font-semibold text-sip-accent"
                            : "text-[11.5px] font-medium text-foreground"
                        }
                      >
                        {tpl.label}
                      </Text>
                    </View>
                  );
                })}
              </View>

              <View class="flex-row gap-2 items-center">
                <View class="flex-1 flex-row items-center h-9 rounded-lg border border-border bg-card pl-2.5 pr-1 gap-1">
                  <View class="flex-1">
                    <Input
                      testID="opds-url-input"
                      value={opdsUrl()}
                      onChange={(e) => {
                        opdsUrl.set(e.value);
                        opdsPresetHint.set(null);
                      }}
                      placeholder="粘贴 OPDS 地址，如 http://192.168.1.x:8083/opds"
                      class="h-8 bg-transparent text-[12px] text-foreground"
                    />
                  </View>
                  <View
                    role="button"
                    testID="opds-paste-btn"
                    accessibilityLabel={opdsUrl() ? "清除地址" : "粘贴地址"}
                    style={{ cursor: "pointer", width: 26, height: 26 }}
                    class="items-center justify-center rounded-md hover:bg-accent active:opacity-75"
                    onPress={() => {
                      if (opdsUrl()) {
                        opdsUrl.set("");
                        opdsPresetHint.set(null);
                        opdsNote.set(null);
                      } else {
                        void pasteOpdsUrl();
                      }
                    }}
                  >
                    <Ico
                      icon={opdsUrl() ? X : ClipboardPaste}
                      size={13}
                      class="text-muted-foreground"
                    />
                  </View>
                </View>
                <SipButton
                  label="测试"
                  loadingLabel="测试中…"
                  size="sm"
                  variant="secondary"
                  loading={opdsTesting}
                  disabled={() => !opdsUrl().trim()}
                  onPress={() => void testOpds()}
                />
                <SipButton
                  label="保存"
                  loadingLabel="保存中…"
                  size="sm"
                  variant="primary"
                  loading={opdsSaving}
                  disabled={() => !opdsUrl().trim()}
                  onPress={() => void saveOpds()}
                />
              </View>

              <If when={Boolean(opdsPresetHint())}>
                <Text class="text-[11.5px] text-muted-foreground">
                  {opdsPresetHint()}
                </Text>
              </If>

              <View
                role="button"
                testID="opds-auth-toggle"
                onPress={() => showOpdsAdvanced.update((v) => !v)}
                style={{ cursor: "pointer" }}
                class="flex-row items-center gap-1 self-start rounded-md px-1 py-0.5 hover:bg-accent active:opacity-75"
              >
                <Text class="text-[11.5px] font-medium text-muted-foreground">
                  需要账号密码 / 自定义名称
                </Text>
                <Ico
                  icon={showOpdsAdvanced() ? ChevronUp : ChevronDown}
                  size={13}
                  class="text-muted-foreground"
                />
              </View>

              <If when={showOpdsAdvanced()}>
                <View class="flex-row gap-2">
                  <View style={{ width: 170 }}>
                    <Input
                      testID="opds-name-input"
                      value={opdsName()}
                      onChange={(e) => opdsName.set(e.value)}
                      placeholder="名称（留空自动读取）"
                      class="h-8 rounded-lg border border-border bg-card px-2.5 text-[12px] text-foreground"
                    />
                  </View>
                  <View class="flex-1">
                    <Input
                      testID="opds-user-input"
                      value={opdsUser()}
                      onChange={(e) => opdsUser.set(e.value)}
                      placeholder="用户名 / 会员邮箱（可选）"
                      class="h-8 rounded-lg border border-border bg-card px-2.5 text-[12px] text-foreground"
                    />
                  </View>
                  <View class="flex-1">
                    <Input
                      testID="opds-pass-input"
                      value={opdsPass()}
                      masked
                      onChange={(e) => opdsPass.set(e.value)}
                      placeholder="密码（可选）"
                      class="h-8 rounded-lg border border-border bg-card px-2.5 text-[12px] text-foreground"
                    />
                  </View>
                </View>
              </If>

              <If when={Boolean(opdsNote())}>
                <Text
                  class={
                    opdsTone() === "ok"
                      ? "text-[12px] text-foreground"
                      : "text-[12px] text-[#B91C1C] dark:text-[#F87171]"
                  }
                >
                  {opdsNote()}
                </Text>
              </If>
            </View>

            {/* Compact Local Auto-Discovery Strip */}
            <View class="rounded-xl border border-border bg-card px-3.5 py-2.5 gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[12px] font-medium text-foreground">
                  {localOpdsFound().length > 0
                    ? `本机探测到 ${localOpdsFound().length} 个可用书库`
                    : localOpdsScanned() && !localOpdsScanning()
                    ? "未探测到本机运行的 Calibre / Calibre-Web / Komga"
                    : "本机书库自动探测"}
                </Text>
                <SipButton
                  label="重新扫描"
                  loadingLabel="扫描中…"
                  icon={RefreshCw}
                  size="xs"
                  variant="secondary"
                  loading={localOpdsScanning}
                  onPress={() => void scanLocalOpds()}
                />
              </View>
              <If when={localOpdsFound().length > 0}>
                <View class="gap-1.5">
                  <Each of={localOpdsFound()}>
                    {(item) => {
                      const added = () => isOpdsSaved(item().url);
                      return (
                        <View class="rounded-lg border border-border bg-muted px-3 py-2 flex-row items-center justify-between gap-2">
                          <View class="flex-1 min-w-0 gap-0.5">
                            <Text class="text-[12.5px] font-medium text-foreground line-clamp-1">
                              {item().name}
                              {item().requiresAuth ? "（需账号登录）" : ""}
                            </Text>
                            <Text class="text-[11px] text-muted-foreground line-clamp-1">
                              {item().url}
                            </Text>
                          </View>
                          <If
                            when={added()}
                            else={
                              <SipButton
                                label={item().requiresAuth ? "填入并登录" : "一键添加"}
                                size="xs"
                                variant="primary"
                                loading={() => quickAddingUrl() === item().url}
                                onPress={() => {
                                  if (item().requiresAuth) {
                                    opdsName.set(item().name);
                                    opdsUrl.set(item().url);
                                    opdsPresetHint.set("检测到该本机服务需要鉴权，请填写用户名与密码后点「保存」。");
                                    showOpdsAdvanced.set(true);
                                  } else {
                                    void quickAddOpds(item().name, item().url);
                                  }
                                }}
                              />
                            }
                          >
                            <Text class="text-[11.5px] font-medium text-foreground">
                              ✓ 已添加
                            </Text>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>
            </View>

            {/* Featured Public Catalogs + Collapsible Niche/Foreign Catalogs */}
            <View class="gap-2">
              <Text class="text-[12px] font-semibold text-foreground">
                推荐公共书库
              </Text>
              <Text class="text-[11.5px] text-muted-foreground">
                {t("bookSearch.builtin")}
              </Text>
              <View class="gap-1.5">
                {featuredPublicCatalogs.map((c) => {
                  const added = () => isOpdsSaved(c.url);
                  return (
                    <View class="rounded-xl border border-border bg-card px-3 py-2 flex-row gap-3 items-center">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-[13px] text-foreground font-medium">{c.name}</Text>
                        <Text class="text-[11.5px] text-muted-foreground">{publicHints[c.id]()}</Text>
                      </View>
                      <SipButton
                        testID={"public-add-" + c.id}
                        size="xs"
                        variant="secondary"
                        done={added}
                        doneLabel="已添加"
                        label={t("publicBooks.add")}
                        loading={() => quickAddingUrl() === c.url}
                        disabled={() => added() || (!!quickAddingUrl() && quickAddingUrl() !== c.url)}
                        onPress={() => {
                          if (!added()) void quickAddOpds(c.name, c.url, true);
                        }}
                      />
                    </View>
                  );
                })}
                <View class="rounded-xl border border-border bg-card px-3 py-2 flex-row gap-3 items-center">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-[13px] text-foreground font-medium">Standard Ebooks</Text>
                    <Text class="text-[11.5px] text-muted-foreground">精排英文公版 · 需赞助会员邮箱</Text>
                  </View>
                  <SipButton
                    testID="opds-preset-standardebooks"
                    size="xs"
                    variant="secondary"
                    done={() => isOpdsSaved(STANDARD_EBOOKS_URL)}
                    doneLabel="已添加"
                    label="会员登录"
                    disabled={() => isOpdsSaved(STANDARD_EBOOKS_URL)}
                    onPress={() => {
                      if (!isOpdsSaved(STANDARD_EBOOKS_URL)) applyStandardEbooks();
                    }}
                  />
                </View>
              </View>

              <View
                role="button"
                testID="opds-more-public"
                onPress={() => showMorePublicOpds.update((v) => !v)}
                style={{ cursor: "pointer" }}
                class="flex-row items-center justify-between rounded-lg px-2 py-1.5 hover:bg-accent active:opacity-75"
              >
                <Text class="text-[12px] font-medium text-muted-foreground">
                  {`更多小众与外语书库（${morePublicCatalogs.length}）`}
                </Text>
                <Ico
                  icon={showMorePublicOpds() ? ChevronUp : ChevronDown}
                  size={14}
                  class="text-muted-foreground"
                />
              </View>

              <If when={showMorePublicOpds()}>
                <View class="gap-1.5">
                  {morePublicCatalogs.map((c) => {
                    const added = () => isOpdsSaved(c.url);
                    return (
                      <View class="rounded-xl border border-border bg-card px-3 py-2 flex-row gap-3 items-center">
                        <View class="flex-1 min-w-0 gap-0.5">
                          <Text class="text-[13px] text-foreground font-medium">{c.name}</Text>
                          <Text class="text-[11.5px] text-muted-foreground">{publicHints[c.id]()}</Text>
                        </View>
                        <SipButton
                          testID={"public-add-" + c.id}
                          size="xs"
                          variant="secondary"
                          done={added}
                          doneLabel="已添加"
                          label={t("publicBooks.add")}
                          loading={() => quickAddingUrl() === c.url}
                          disabled={() => added() || (!!quickAddingUrl() && quickAddingUrl() !== c.url)}
                          onPress={() => {
                            if (!added()) void quickAddOpds(c.name, c.url, true);
                          }}
                        />
                      </View>
                    );
                  })}
                </View>
              </If>
            </View>

            <If when={opdsCatalogs().length > 0}>
              <View class="gap-2">
                <Text class="text-[12px] font-semibold text-foreground">
                  已连接的书库
                </Text>
                <Each of={opdsCatalogs()}>
                  {(cat) => {
                    const rowNote = () => opdsRowNotes()[cat().id];
                    return (
                      <View class="rounded-xl border border-border bg-card p-3 gap-1.5">
                        <View class="flex-row items-center justify-between gap-3">
                          <View class="flex-1 min-w-0 gap-0.5">
                            <Text class="text-[13px] font-semibold text-foreground line-clamp-1">{cat().name}</Text>
                            <Text class="text-[11.5px] text-muted-foreground line-clamp-1">{cat().url}</Text>
                          </View>
                          <View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
                            <SipButton
                              size="xs"
                              label={() => (cat().enabled ? "已启用" : "已停用")}
                              variant={() => (cat().enabled ? "accent" : "secondary")}
                              onPress={async () => {
                                const res = await sipApi.toggleOpdsCatalog(cat().id, !cat().enabled);
                                bookPlugins.set(res.plugins);
                                opdsCatalogs.set(res.opdsCatalogs);
                              }}
                            />
                            <SipButton
                              label="测试"
                              size="xs"
                              variant="secondary"
                              loading={() => opdsRowTestingId() === cat().id}
                              onPress={() => void testSavedOpds(cat())}
                            />
                            <SipButton
                              label="删除"
                              icon={Trash2}
                              size="xs"
                              variant="ghost"
                              onPress={async () => {
                                const res = await sipApi.deleteOpdsCatalog(cat().id);
                                bookPlugins.set(res.plugins);
                                opdsCatalogs.set(res.opdsCatalogs);
                                notify(`已移除 OPDS 书库：${cat().name}`);
                              }}
                            />
                          </View>
                        </View>
                        <If when={Boolean(rowNote())}>
                          <Text
                            class={
                              rowNote()?.ok
                                ? "text-[11.5px] text-foreground"
                                : "text-[11.5px] text-[#B91C1C] dark:text-[#F87171]"
                            }
                          >
                            {rowNote()?.text}
                          </Text>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>
          </If>

          {/* ── TAB 3: OFFLINE DEVELOPER & USER GUIDE ──────────────────────── */}
          <If when={tab() === "guide"}>
            <View class="rounded-xl border border-border bg-card p-4 gap-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[13.5px] font-semibold text-foreground">
                  两种插件协议怎么选？
                </Text>
                <SipButton
                  label="前往 AI 写插件"
                  icon={Blocks}
                  size="xs"
                  variant="primary"
                  onPress={() => openMarketplaceFromBookModal("build")}
                />
              </View>
              <View class="gap-1.5">
                <Text class="text-[12px] leading-[18px] text-muted-foreground">
                  • 社区插件市场（sip-plugin/v2，推荐）：内置在 Sip 中，沙箱运行无需命令行环境；覆盖网盘/书库浏览、文章与划线导出及自定义源，可在「AI 写插件」里复制一句话给 Agent 自动编写并上架。
                </Text>
                <Text class="text-[12px] leading-[18px] text-muted-foreground">
                  • 命令行书库插件（sip-book-plugin/v1）：适合把已有的本机命令行搜书/下载工具（输出 JSON）接入电子书架联搜，即下方指南所介绍的协议。
                </Text>
              </View>
            </View>

            <View class="rounded-xl border border-border bg-card p-4 gap-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[13.5px] font-semibold text-foreground">
                  用 AI 30 秒生成任意命令行书库插件
                </Text>
                <SipButton
                  label={() => (copiedKey() === "guide-ai" ? "已复制" : "复制 AI 提示词")}
                  icon={Copy}
                  size="xs"
                  variant="primary"
                  onPress={() => void copyWithFeedback("guide-ai", AI_PLUGIN_PROMPT, "已复制 AI 提示词")}
                />
              </View>
              <Text class="text-[12px] leading-[18px] text-muted-foreground">
                只要某个命令行书库工具支持 JSON 输出（搜书返回列表、下载返回文件路径），把上方提示词和工具的 GitHub 地址或 --help 输出发给任意大模型，即可生成标准的 .sip-book-plugin.json 清单。
              </Text>
            </View>

            <View class="rounded-xl border border-border bg-card p-4 gap-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[13.5px] font-semibold text-foreground">
                  sip-book-plugin/v1 协议核心字段
                </Text>
                <SipButton
                  label={() => (copiedKey() === "guide-tpl" ? "已复制" : "复制 JSON 模板")}
                  icon={Code2}
                  size="xs"
                  variant="secondary"
                  onPress={() => void copyWithFeedback("guide-tpl", MANIFEST_TEMPLATE_JSON, "已复制 JSON 模板")}
                />
              </View>
              <View class="gap-1.5">
                {(
                  [
                    ["schemaVersion / kind", "固定为 1 和 \"cli-json\""],
                    ["runtime.binaryName", "程序名；配置 githubRelease 可自动按平台拉取并校验 SHA-256"],
                    ["auth（可选）", "声明状态探测参数与终端登录命令，Sip 永不采集密码"],
                    ["commands.search", "支持 {query} / {limit} / {page} / {format} 占位符及点号字段映射"],
                    ["commands.download", "支持 {id} / {dir} 占位符，将文件输出至隔离目录后自动入库"],
                  ] as const
                ).map(([k, v]) => (
                  <View class="flex-row items-start gap-2">
                    <Text class="text-[11.5px] font-medium text-foreground" style={{ width: 150, flexShrink: 0 }}>
                      {k}
                    </Text>
                    <Text class="text-[11.5px] text-muted-foreground flex-1">{v}</Text>
                  </View>
                ))}
              </View>
            </View>

            <View class="rounded-xl border border-border bg-muted p-4 gap-1.5">
              <Text class="text-[12.5px] font-semibold text-foreground">安全与合规边界</Text>
              <Text class="text-[11.5px] leading-[18px] text-muted-foreground">
                • 强制核验上游 checksums 文件的 SHA-256，哈希不匹配立即中止安装。{"\n"}
                • 搜索与下载全程以参数数组直接执行，不经过 shell 解释，杜绝命令注入。{"\n"}
                • 每次下载都限制在独立临时目录，入库后立即清理。{"\n"}
                • 如需分享插件给他人，可托管至任意 HTTPS 地址，并用 sip://install-book-plugin?manifest=编码后的URL 一键唤起 Sip 预检。
              </Text>
            </View>

            <View class="flex-row justify-end">
              <SipButton
                label="在 GitHub 打开完整文档"
                icon={ExternalLink}
                size="sm"
                variant="secondary"
                onPress={() => void openUrl(PLUGIN_DOCS_URL)}
              />
            </View>
          </If>
        </Scroll>
      </SipDialog>
    </If>
  );
}
