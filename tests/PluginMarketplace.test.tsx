/**
 * [INPUT]: PluginMarketplaceFixture.tsx with deterministic in-memory sipApi stubs.
 * [OUTPUT]: 验证热榜等待、复用、失败重试、插画检索、图标草稿、复制指令、市场布局和论文检索。verifies Obsidian-style Safe Mode gate, browsing/filtering/permissions audit, installing obsidian-exporter with declarative Picker-First settings, AI Agent Studio prompt generation, and custom registry management.
 * [POS]: Headless NSH UI test suite for Sip Desktop Plugin Marketplace (sip-plugin/v2).
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import { parseSipPluginDeepLink } from "../src/store/pluginStore";

test("桌面插件市场完整流程：安全模式闸门、分类筛选、权限核对、安装配置、AI 写插件与自定义插件源", async () => {
  using app = await open("./PluginMarketplaceFixture.tsx", { locale: "zh-CN" });
  await app.setViewport(1240, 820);

  // 首次使用需明确启用，三款内置插件可浏览。
  await app.waitFor("id:plugin-marketplace-view");
  await app.waitFor("id:plugins-safe-mode-card");
  await app.waitFor("id:plugin-card-notion-exporter");
  await app.waitFor("id:plugin-card-obsidian-exporter");
  await app.waitFor("id:plugin-card-openlist-opds-catalog");

  // 2. Enable community plugins explicitly.
  await app.press("id:plugins-enable-safe-mode-btn");
  for (let i = 0; i < 20 && app.shows("id:plugins-safe-mode-card"); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(app.shows("id:plugins-safe-mode-card")).toBe(false);

  // 3. Filter by catalog category.
  await app.press("id:plugins-cat-catalog");
  await app.waitFor("id:plugin-card-openlist-opds-catalog");
  for (let i = 0; i < 20 && app.shows("id:plugin-card-notion-exporter"); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(app.shows("id:plugin-card-notion-exporter")).toBe(false);
  await app.press("id:plugins-cat-all");
  await app.waitFor("id:plugin-card-obsidian-exporter");

  // 4. Open detail dialog to audit permissions.
  await app.press("text:Obsidian 导出器");
  await app.waitFor("id:plugin-detail-dialog");
  await app.waitFor("text:权限与安全核对");
  await app.press("text:关闭");

  // 5. Install Obsidian exporter and verify declarative settings modal opens with auto-detected vault chips + Picker-First folder button.
  await app.press("id:plugin-install-obsidian-exporter");
  await app.waitFor("id:plugin-settings-dialog");
  await app.waitFor("id:plugin-pick-dir-vaultDir");
  await app.waitFor("id:plugin-vault-chip-0");
  await app.waitFor("text:我的知识库");
  // Required validation catches empty vaultDir before choosing a vault.
  await app.press("id:plugin-save-btn");
  await app.waitFor("id:plugin-validation-error");
  // Clicking auto-detected vault chip selects it, test stays open with proximity result.
  await app.press("id:plugin-vault-chip-0");
  await app.press("id:plugin-test-btn");
  await app.waitFor("id:plugin-test-result");
  // Clicking Save & Done saves and automatically closes the settings dialog.
  await app.press("id:plugin-save-btn");
  for (let i = 0; i < 20 && app.shows("id:plugin-settings-dialog"); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(app.shows("id:plugin-settings-dialog")).toBe(false);

  // 6. Verify Installed tab shows installed plugin with vault path & one-click highlight sync.
  await app.press("id:plugins-tab-installed");
  await app.waitFor("id:installed-plugin-obsidian-exporter");
  await app.waitFor("text:目标目录：/Users/test/Obsidian/MyVault / Sip Clips");
  await app.waitFor("id:installed-sync-obsidian-exporter");
  await app.press("id:installed-sync-obsidian-exporter");

  // 7. Verify AI Agent Studio tab updates prompt dynamically for scenario + custom idea.
  await app.press("id:plugins-tab-build");
  await app.waitFor("id:agent-scenario-openlist");
  await app.press("id:agent-scenario-openlist");
  await app.type("id:agent-idea-input", "接入我的阿里云盘书库");
  await app.waitFor("text:接入我的阿里云盘书库");
  await app.press("id:agent-copy-prompt-btn");

  // 8. Verify Registries tab supports adding and removing a custom HTTPS registry.
  await app.press("id:plugins-tab-registries");
  await app.type("id:registry-name-input", "团队私有源");
  await app.type("id:registry-url-input", "https://example.com/registry.json");
  await app.press("id:registry-add-btn");
  await app.waitFor("text:团队私有源");
  await app.press("text:移除");
  for (let i = 0; i < 20 && app.shows("text:团队私有源"); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(app.shows("text:团队私有源")).toBe(false);
});

test("sip:// 深链解析与一键安装弹窗流程正常工作", async () => {
  const parsedInstall = parseSipPluginDeepLink(
    "sip://install-plugin?pluginId=obsidian-exporter&manifest=https%3A%2F%2Fexample.com%2Fmanifest.json&sha256=abcdef"
  );
  expect(parsedInstall).toEqual({
    action: "install",
    pluginId: "obsidian-exporter",
    manifestUrl: "https://example.com/manifest.json",
    sha256: "abcdef",
  });
  expect(parseSipPluginDeepLink("sip://open-plugins?tab=build&category=export")).toEqual({
    action: "open",
    tab: "build",
    category: "export",
  });
  expect(parseSipPluginDeepLink("https://evil.com")).toBeNull();

  using app = await open("./PluginMarketplaceFixture.tsx", {
    locale: "zh-CN",
    urlScheme:
      "sip://install-plugin?pluginId=obsidian-exporter&manifest=https%3A%2F%2Fexample.com%2Fmanifest.json&sha256=8f7af0177fc083318cee680aa58f0e96ac4e3b081a74f5f0d654ebea57589d1d",
  });
  await app.setViewport(1240, 820);
  await app.waitFor("id:plugin-deeplink-dialog");
  await app.waitFor("text:权限与安全核对");
  await app.press("id:plugin-deeplink-confirm-btn");
  await app.waitFor("id:plugin-marketplace-view");
  await app.waitFor("id:plugin-settings-dialog");
  await app.waitFor("id:plugin-pick-dir-vaultDir");
  await app.waitFor("id:plugin-vault-chip-0");
});

test("目录插件全幅工作台：集合卡片、面包屑前进后退、详情栏完整展示与仅加入书架闭环", async () => {
  using app = await open("./PluginMarketplaceFixture.tsx", { locale: "zh-CN" });
  await app.setViewport(1240, 820);

  await app.waitFor("id:plugin-marketplace-view");
  await app.press("id:plugins-enable-safe-mode-btn");
  for (let i = 0; i < 20 && app.shows("id:plugins-safe-mode-card"); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }

  // Install catalog plugin and open full-width workspace.
  await app.press("id:plugin-install-openlist-opds-catalog");
  await app.press("id:plugins-tab-installed");
  await app.waitFor("id:installed-plugin-openlist-opds-catalog");
  await app.press("text:浏览目录");

  // Full workspace opens with root collection cards & quick-nav strip.
  await app.waitFor("id:plugin-catalog-view");
  await app.waitFor("id:catalog-quick-nav");
  await app.waitFor("id:catalog-folder-curated:five-star");

  // Drill into folder -> human-readable breadcrumb shown (never raw "curated:five-star").
  await app.press("id:catalog-folder-curated:five-star");
  await app.waitFor("id:catalog-item-gh-pdf:GPT1.pdf");
  await app.waitFor("text:5 星核心必读");

  // Select paper -> right detail pane shows full untruncated reason & summary.
  await app.press("id:catalog-item-gh-pdf:GPT1.pdf");
  await app.waitFor("id:catalog-detail-pane");
  await app.waitFor("text:奠定了现代大语言模型的基础范式，是理解后续 GPT 系列演进的必读历史性论文。");

  // Add to shelf without leaving catalog -> primary button flips to Read now.
  await app.press("id:catalog-detail-import-only");
  await app.waitFor("id:catalog-detail-open-reader");

  // In-catalog Back & Forward navigation work cleanly.
  await app.press("id:catalog-back-btn");
  await app.waitFor("id:catalog-folder-hf:daily");
  await app.press("id:catalog-forward-btn");
  await app.waitFor("id:catalog-item-gh-pdf:GPT1.pdf");
});

test("发现市场直开已安装插件、自定义前台显示名称与侧栏显隐开关", async () => {
  using app = await open("./PluginMarketplaceFixture.tsx", { locale: "zh-CN" });
  await app.setViewport(1240, 820);

  await app.waitFor("id:plugin-marketplace-view");
  await app.press("id:plugins-enable-safe-mode-btn");
  for (let i = 0; i < 20 && app.shows("id:plugins-safe-mode-card"); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }

  // Install catalog plugin and stay on Discover tab -> direct Open button appears.
  await app.press("id:plugin-install-openlist-opds-catalog");
  await app.waitFor("id:plugin-open-openlist-opds-catalog");

  // Open settings directly from the card gear button, customize display name & toggle sidebar pin.
  await app.press("id:plugin-config-openlist-opds-catalog");
  await app.waitFor("id:plugin-settings-dialog");
  await app.waitFor("id:plugin-sidebar-visible-switch");
  await app.waitFor("id:plugin-sidebar-name-input");
  await app.type("id:plugin-sidebar-name-input", "论文库");
  await app.press("id:plugin-save-btn");
  for (let i = 0; i < 20 && app.shows("id:plugin-settings-dialog"); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }

  // Card immediately reflects custom display name and opens directly into PluginCatalogView.
  await app.waitFor("text:论文库");
  await app.press("id:plugin-open-openlist-opds-catalog");
  await app.waitFor("id:plugin-catalog-view");
  await app.waitFor("text:论文库");
});

async function capture(app: Awaited<ReturnType<typeof open>>, name: string) {
  try {
    await app.screenshot(".nsh/market-" + name + ".png");
  } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
}

test("插画市场与论文库：宽窄布局、检索、专题与详情", async () => {
  using app = await open("./PluginMarketplaceFixture.tsx", { locale: "zh-CN" });
  await app.setViewport(1114, 860);
  await app.waitFor("id:plugins-enable-safe-mode-btn");
  await app.press("id:plugins-enable-safe-mode-btn");
  await app.waitFor("id:plugin-install-arxiv-paper-catalog");
  await app.press("id:market-feature-action");
  await app.waitFor("id:plugin-open-arxiv-paper-catalog");
  await capture(app, "home");
  const first = app.layout("id:plugin-card-obsidian-exporter")!;
  const third = app.layout("id:plugin-card-notion-exporter")!;
  expect(Math.abs(first.y - third.y)).toBeLessThan(2);
  await app.setViewport(720, 820);
  await capture(app, "narrow");
  expect(app.layout("id:plugin-card-notion-exporter")!.y).toBeGreaterThan(app.layout("id:plugin-card-obsidian-exporter")!.y);
  await app.setViewport(1114, 860);
  await app.setColorScheme("dark");
  await capture(app, "dark");
  await app.setColorScheme("light");
  await app.type("id:plugins-search-input", "zero-results-sip");
  await app.waitFor("id:plugins-reset");
  await app.press("id:plugins-reset");
  await app.waitFor("id:market-feature-action");
  await app.press("id:market-feature-action");
  await app.waitFor("id:paper-library");
  await capture(app, "papers");
  await app.type("id:catalog-search-input", "GPT");
  await app.press("id:catalog-search-btn");
  await app.waitFor("id:catalog-item-gh-pdf:GPT1.pdf");
  await app.press("id:catalog-back-btn");
  await app.waitFor("id:paper-library");
  await app.press("id:catalog-folder-curated:five-star");
  await app.waitFor("id:catalog-item-gh-pdf:GPT1.pdf");
  await app.press("id:catalog-item-gh-pdf:GPT1.pdf");
  await app.waitFor("id:catalog-detail-pane");
  await capture(app, "reading");
  await app.press("id:catalog-detail-import-only");
  await app.waitFor("id:catalog-detail-open-reader");
});

test("插画市场图标：骰子保留图形，确认后写入指令", async () => {
  using app = await open("./PluginMarketplaceFixture.tsx", { locale: "zh-CN" });
  await app.setViewport(1114, 860);
  await app.waitFor("id:market-studio");
  await app.press("id:market-studio");
  await app.waitFor("id:plugin-design");
  await app.press("id:plugin-design");
  await app.waitFor("id:plugin-icon-sip:headphones");
  await capture(app, "gallery");
  await app.press("id:plugin-art-dice");
  expect(app.shows("text:sip:book")).toBe(false);
  await app.press("id:plugin-group-life");
  await app.press("id:plugin-icon-sip:bike");
  await capture(app, "life");
  await app.press("id:plugin-group-reading");
  await app.press("id:plugin-icon-sip:feather");
  await capture(app, "reading-icons");
  await app.press("id:plugin-group-media");
  await app.press("id:plugin-icon-sip:podcast");
  await capture(app, "media");
  await app.press("id:plugin-group-tools");
  await app.press("id:plugin-icon-sip:rocket");
  await capture(app, "tools");
  await app.type("id:plugin-icon-search", "耳机");
  await app.waitFor("id:plugin-icon-sip:headphones");
  expect(app.shows("id:plugin-icon-sip:bike")).toBe(false);
  await app.press("id:plugin-icon-sip:headphones");
  await app.press("id:plugin-group-lucide");
  await app.press("id:plugin-icon-lucide:headphones");
  await app.press("id:plugin-icon-dice");
  await app.waitFor("id:plugin-theme-plum");
  await capture(app, "designer");
  await app.press("id:plugin-theme-plum");
  await app.press("id:plugin-icon-apply");
  await app.waitFor("text:lucide:headphones@plum");
  await app.press("id:plugin-design");
  await app.press("id:plugin-group-featured");
  await app.press("id:plugin-icon-sip:book");
  await app.press("id:plugin-designer-cancel");
  await app.waitFor("text:lucide:headphones@plum");
});

test("图标偏好保存并重开，开发指令包含自动设计方法与明确选择", async () => {
  using app = await open("./PluginMarketplaceFixture.tsx", { locale: "zh-CN" });
  await app.setViewport(1114, 860);
  await app.waitFor("id:plugins-enable-safe-mode-btn");
  await app.press("id:plugins-enable-safe-mode-btn");
  await app.press("id:plugin-install-openlist-opds-catalog");
  await app.waitFor("id:plugin-config-openlist-opds-catalog");
  await app.press("id:plugin-config-openlist-opds-catalog");
  await app.press("id:plugin-design");
  await app.press("id:plugin-icon-sip:column");
  await app.press("id:plugin-icon-apply");
  await app.press("id:plugin-save-btn");
  await app.press("id:plugin-config-openlist-opds-catalog");
  await app.waitFor("text:sip:column");
  await app.press("id:plugin-save-btn");
  await app.press("id:plugins-tab-build");
  await app.waitFor("id:agent-instructions");
  await app.press("id:agent-copy-prompt-btn");
  expect(app.clipboard()).toContain("六种不同背景");
  await app.press("id:plugin-design");
  await app.press("id:plugin-group-tools");
  await app.press("id:plugin-icon-sip:telescope");
  await app.press("id:plugin-icon-apply");
  await app.press("id:agent-copy-prompt-btn");
  expect(app.clipboard()).toContain('"icon": "sip:telescope"');
  expect(app.clipboard()).toContain("registryEntry.icon");
  expect(app.clipboard()?.includes("lucide:book-open@cobalt")).toBe(false);
});

test("插画市场论文热榜：停止等待、复用请求、保留列表刷新与重试", async () => {
  using app = await open("./PluginMarketplaceFixture.tsx", { locale: "zh-CN" });
  await app.setViewport(1114, 860);
  await app.waitFor("id:plugins-enable-safe-mode-btn");
  await app.press("id:plugins-enable-safe-mode-btn");
  await app.waitFor("id:plugin-install-arxiv-paper-catalog");
  await app.press("id:market-feature-action");
  await app.waitFor("id:plugin-open-arxiv-paper-catalog");
  await app.press("id:market-feature-action");
  await app.waitFor("id:paper-library");
  await app.press("id:catalog-folder-hf:daily");
  await app.waitFor("id:paper-stop");
  await capture(app, "waiting");
  await app.press("id:paper-stop");
  await app.waitFor("id:paper-library");
  await app.press("id:catalog-folder-hf:daily");
  await app.waitFor("id:catalog-item-arxiv:cast");
  await capture(app, "daily");
  await app.setColorScheme("dark");
  await capture(app, "daily-dark");
  await app.setViewport(640, 790);
  await capture(app, "daily-narrow");
  const root = app.layout("id:catalog-crumb-0")!;
  expect(root.x + root.width).toBeLessThan(app.layout("id:catalog-search-input")!.x);
  await app.press("id:catalog-quick-overview");
  await app.waitFor("id:paper-library");
  await app.press("id:catalog-folder-hf:daily");
  await app.waitFor("id:catalog-item-arxiv:cast");
  await app.press("id:catalog-refresh-btn");
  await app.waitFor("id:paper-stop");
  expect(app.shows("id:catalog-item-arxiv:cast")).toBe(true);
  await app.waitFor("id:catalog-retry");
  expect(app.shows("id:catalog-item-arxiv:cast")).toBe(true);
  await app.press("id:catalog-retry");
  await app.waitFor("id:catalog-item-arxiv:cast-updated");
  expect(app.shows("id:paper-wait")).toBe(false);
  await app.press("id:catalog-refresh-btn");
  await app.waitFor("id:paper-stop");
  await app.press("id:catalog-quick-overview");
  await app.waitFor("id:paper-library");
  await new Promise(r => setTimeout(r, 450));
  expect(app.shows("id:paper-library")).toBe(true);
});
