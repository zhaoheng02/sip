/**
 * [INPUT]: 静态预载 firstTouch 和 briefingVideo，避免分包回引。模拟热榜延时、刷新失败与恢复。合成论文目录与插件图标。Renders PluginMarketplaceView, PluginCatalogView, and PluginSettingsModal with deterministic in-memory sipApi stubs.
 * [OUTPUT]: Isolated test fixture for PluginMarketplace.test.tsx (zero disk/network side effects).
 * [POS]: Test fixture in tests/
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { mount, UrlScheme, View } from "nsh";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import { PluginCatalogView } from "../src/components/PluginCatalogView";
import { PluginDeepLinkModal } from "../src/components/PluginDeepLinkModal";
import { PluginMarketplaceView } from "../src/components/PluginMarketplaceView";
import { PluginSettingsModal } from "../src/components/PluginSettingsModal";
import { books } from "../src/store/bookStore";
import { handleSipPluginDeepLink } from "../src/store/pluginStore";
import { activeChannel } from "../src/store/appStore";
import type {
  BookItem,
  InstalledPluginV2,
  PluginRegistryEntry,
  PluginRegistrySource,
  PluginSafeModeState,
} from "../src/types";
import { applySipUiLanguage } from "../src/utils/i18n";

import { applySipAppearance } from "../src/utils/tokens";
applySipAppearance();
applySipUiLanguage("zh-CN");
activeChannel.set({ mode: "plugins", tab: "browse", label: "社区插件市场" });
UrlScheme.on("open", ({ url }) => {
  handleSipPluginDeepLink(url);
});

let safeMode: PluginSafeModeState = { safeMode: true, consentedAt: null };
let registries: PluginRegistrySource[] = [
  {
    id: "sip-official-community",
    name: "Sip 官方参考与社区目录",
    url: "https://sip-plugins.qiaomu.ai/registry.json",
    statsUrl: "https://sip-plugins.qiaomu.ai/stats.json",
    enabled: true,
    builtin: true,
    lastSyncedAt: null,
    lastError: null,
    pluginCount: 3,
  },
];

const entries: PluginRegistryEntry[] = [
  {
    id: "notion-exporter",
    name: "Notion 导出器",
    tagline: "将文章、金句与读书笔记一键写入指定 Notion 数据库。",
    description: "官方参考插件：通过 Notion API 导出结构化页面。",
    version: "1.0.0",
    author: "Sip Community",
    repository: "https://github.com/joeseesun/sip",
    homepage: "https://github.com/joeseesun/sip",
    license: "MIT",
    category: "export",
    runtime: "js-sandbox",
    capabilities: ["exporter"],
    exportTargets: ["article", "highlight", "highlights_batch", "book_notes"],
    mobileCompatible: true,
    permissions: {
      domains: ["api.notion.com"],
      localNetwork: false,
      fs: "none",
      secrets: ["notionToken"],
      dataScopes: ["article", "highlight", "book"],
    },
    manifestUrl: "https://raw.githubusercontent.com/joeseesun/sip/v0.5.12/plugins-marketplace/official-plugins/notion-exporter/manifest.json",
    scriptUrl: "https://raw.githubusercontent.com/joeseesun/sip/v0.5.12/plugins-marketplace/official-plugins/notion-exporter/main.js",
    sha256: "3658b94ee828347ec42c7edf33c932fc92529b6d8ff1679bc593d41460abe56d",
    updatedAt: "2026-12-29",
    tags: ["notion", "export"],
    officialStarter: true,
    registryId: "sip-official-community",
    registryName: "Sip 官方参考与社区目录",
    views: 42,
    installs: 18,
  },
  {
    id: "obsidian-exporter",
    name: "Obsidian 导出器",
    tagline: "将文章、划线与读书笔记以 Markdown 写入你亲选的 Vault 目录。",
    description: "官方参考插件：零网络请求，严格限制在用户亲选目录。",
    version: "1.0.0",
    author: "Sip Community",
    repository: "https://github.com/joeseesun/sip",
    homepage: "https://github.com/joeseesun/sip",
    license: "MIT",
    category: "export",
    runtime: "js-sandbox",
    capabilities: ["exporter"],
    exportTargets: ["article", "highlight", "highlights_batch", "book_notes"],
    mobileCompatible: false,
    permissions: {
      domains: [],
      localNetwork: false,
      fs: "user-picked-dir",
      secrets: [],
      dataScopes: ["article", "highlight", "book"],
    },
    manifestUrl: "https://raw.githubusercontent.com/joeseesun/sip/v0.5.12/plugins-marketplace/official-plugins/obsidian-exporter/manifest.json",
    scriptUrl: "https://raw.githubusercontent.com/joeseesun/sip/v0.5.12/plugins-marketplace/official-plugins/obsidian-exporter/main.js",
    sha256: "8f7af0177fc083318cee680aa58f0e96ac4e3b081a74f5f0d654ebea57589d1d",
    updatedAt: "2026-12-29",
    tags: ["obsidian", "markdown"],
    officialStarter: true,
    registryId: "sip-official-community",
    registryName: "Sip 官方参考与社区目录",
    views: 65,
    installs: 29,
  },
  {
    id: "openlist-opds-catalog",
    name: "OpenList / OPDS 书库浏览器",
    tagline: "浏览自建 OpenList/AList 网盘或任意 OPDS 1.2 书库。",
    description: "官方参考插件：目录浏览、搜索与一键导入书架。",
    version: "1.0.0",
    author: "Sip Community",
    repository: "https://github.com/joeseesun/sip",
    homepage: "https://github.com/joeseesun/sip",
    license: "MIT",
    category: "catalog",
    runtime: "js-sandbox",
    capabilities: ["catalog"],
    exportTargets: [],
    mobileCompatible: true,
    permissions: {
      domains: ["*"],
      localNetwork: true,
      fs: "none",
      secrets: ["token", "password"],
      dataScopes: [],
    },
    manifestUrl: "https://raw.githubusercontent.com/joeseesun/sip/v0.5.12/plugins-marketplace/official-plugins/openlist-opds-catalog/manifest.json",
    scriptUrl: "https://raw.githubusercontent.com/joeseesun/sip/v0.5.12/plugins-marketplace/official-plugins/openlist-opds-catalog/main.js",
    sha256: "f92b01d34f5e83003f06d804e6203cc9eecba08ef185888d63aacae27b098014",
    updatedAt: "2026-12-29",
    tags: ["openlist", "opds"],
    officialStarter: true,
    registryId: "sip-official-community",
    registryName: "Sip 官方参考与社区目录",
    views: 31,
    installs: 12,
  },
];

function sample(id: string, name: string, icon: string, category: string, tagline: string, installs: number): PluginRegistryEntry {
  return {
    ...entries[2], id, name, icon, category, tagline, description: tagline,
    author: "林砚舟 (linyan-dev)", officialStarter: false, installs, tags: [id, category],
    capabilities: category === "catalog" ? ["catalog"] : category === "comic" ? ["comic"] : ["exporter"],
  };
}
entries.push(
  sample("arxiv-paper-catalog", "全学科经典与前沿论文库", "sip:observatory", "catalog", "浏览 AI 热榜与跨学科经典，查看双语标题和中文简介，一键将 PDF 加入书架。", 24),
  sample("webhook-pusher", "Webhook 推送", "sip:plane", "export", "将文章和读书笔记发送到你的飞书群、企业微信或自定义 Webhook。", 11),
  sample("komga-kavita-comic", "Komga / Kavita 私有漫画库", "sip:comic", "comic", "连接自建漫画服务，浏览封面并按章节阅读。", 10),
  sample("cubox-importer", "Cubox 收藏与划线导入器", "sip:archive", "import", "将收藏的文章、划线与批注导入细品。", 8),
  sample("hf-daily-papers-feed", "Hugging Face 每日论文", "sip:sunrise", "feed", "每天从社区热榜发现值得关注的机器学习论文。", 6),
  sample("open-manga-atlas", "MangaDex 开放漫画图谱", "sip:column", "comic", "查看漫画目录与新章节。", 5),
);
registries[0].pluginCount = entries.length;
let installed: InstalledPluginV2[] = [];
sipApi.refreshPluginRegistries = () => sipApi.browsePluginMarketplace({});

sipApi.browsePluginMarketplace = async (opts) => {
  const cat = opts?.category ?? "all";
  const q = (opts?.query ?? "").trim().toLowerCase();
  const sort = opts?.sort ?? "installs";
  let list = entries.filter((e) => {
    if (cat !== "all" && e.category !== cat) return false;
    if (!q) return true;
    return [e.name, e.tagline, e.author, ...e.tags].join(" ").toLowerCase().includes(q);
  });
  list = list.slice().sort((a, b) => {
    if (sort === "views") return b.views - a.views;
    if (sort === "recent") return b.updatedAt.localeCompare(a.updatedAt);
    return b.installs - a.installs;
  });
  return {
    safeMode,
    registries: registries.slice(),
    entries: list,
    installed: installed.slice(),
    installedCount: installed.length,
  };
};

sipApi.setPluginSafeMode = async (next) => {
  safeMode = { safeMode: next, consentedAt: next ? null : Date.now() };
  return safeMode;
};

sipApi.recordPluginView = async (id) => {
  const entry = entries.find((e) => e.id === id);
  if (entry) entry.views += 1;
  return { ok: true, pluginId: id, views: entry?.views ?? 1, installs: entry?.installs ?? 0, readme: "参考说明" };
};

sipApi.installCommunityPlugin = async (payload) => {
  const entry = entries.find((e) => e.id === payload.pluginId)!;
  entry.installs += 1;
  const record: InstalledPluginV2 = {
    manifest: {
      schemaVersion: 2,
      id: entry.id,
      icon: entry.icon,
      name: entry.name,
      tagline: entry.tagline,
      description: entry.description,
      version: entry.version,
      author: entry.author,
      license: entry.license,
      homepage: entry.homepage,
      repository: entry.repository,
      category: entry.category,
      runtime: entry.runtime,
      entry: "main.js",
      capabilities: entry.capabilities,
      exportTargets: entry.exportTargets,
      mobileCompatible: entry.mobileCompatible,
      tags: entry.tags,
      permissions: entry.permissions,
      settingsSchema:
        entry.id === "obsidian-exporter"
          ? [
              {
                key: "vaultDir",
                label: "Obsidian Vault 目录",
                description: "选择要写入笔记的本地目录",
                kind: "directory",
                required: true,
              },
              {
                key: "subfolder",
                label: "子文件夹",
                description: "相对目录名称",
                kind: "string",
                default: "Sip Clips",
              },
            ]
          : [],
    },
    enabled: true,
    installedAt: Date.now(),
    updatedAt: Date.now(),
    sourceKind: "builtin",
    sourceRef: entry.id,
    sha256: entry.sha256,
    hasUpdate: false,
    settings: { subfolder: "Sip Clips" },
    configuredSecrets: [],
  };
  installed = [...installed.filter((p) => p.manifest.id !== entry.id), record];
  return record;
};

sipApi.savePluginSettings = async (id, settings) => {
  installed = installed.map((p) => (p.manifest.id === id ? { ...p, settings } : p));
  return installed.find((p) => p.manifest.id === id)!;
};

sipApi.testCommunityPlugin = async () => ({
  ok: true,
  data: { ok: true, message: "目录可写（子文件夹：Sip Clips）" },
  logs: ["[INFO] Verified writable vault subfolder: Sip Clips"],
  elapsedMs: 12,
});

sipApi.discoverObsidianVaults = async () => ({
  vaults: [
    { name: "我的知识库", path: "/Users/test/Obsidian/MyVault", suggestedFolders: [] },
    { name: "Work Vault", path: "/Users/test/Obsidian/WorkVault", suggestedFolders: [] },
  ],
});

sipApi.runPluginExport = async () => ({
  ok: true,
  data: { ok: true, message: "已同步 3 条划线到 Obsidian" },
  logs: [],
  elapsedMs: 18,
});

sipApi.uninstallCommunityPlugin = async (id) => {
  installed = installed.filter((p) => p.manifest.id !== id);
  return { ok: true, id };
};

sipApi.addPluginRegistry = async (payload) => {
  const created: PluginRegistrySource = {
    id: `reg-custom-${registries.length}`,
    name: payload.name || payload.url,
    url: payload.url,
    enabled: true,
    builtin: false,
    pluginCount: 0,
  };
  registries = [...registries, created];
  return { registries: registries.slice() };
};

sipApi.removePluginRegistry = async (id) => {
  registries = registries.filter((r) => !(r.id === id && !r.builtin));
  return { registries: registries.slice() };
};

sipApi.previewCommunityPlugin = async (payload) => {
  const entry = entries.find((e) => e.id === payload.pluginId) ?? entries[0];
  return {
    valid: true,
    errors: [],
    warnings: entry.permissions.fs === "user-picked-dir" ? ["插件申请写入你通过系统选择器亲选的单个本地目录"] : [],
    sha256: payload.expectedSha256 ?? entry.sha256,
    scriptBytes: 2048,
    manifest: {
      schemaVersion: 2,
      id: entry.id,
      icon: entry.icon,
      name: entry.name,
      tagline: entry.tagline,
      description: entry.description,
      version: entry.version,
      author: entry.author,
      license: entry.license,
      homepage: entry.homepage,
      repository: entry.repository,
      category: entry.category,
      runtime: entry.runtime,
      entry: "main.js",
      capabilities: entry.capabilities,
      exportTargets: entry.exportTargets,
      mobileCompatible: entry.mobileCompatible,
      tags: entry.tags,
      permissions: entry.permissions,
      settingsSchema:
        entry.id === "obsidian-exporter"
          ? [
              {
                key: "vaultDir",
                label: "Obsidian Vault 目录",
                description: "选择要写入笔记的本地目录",
                kind: "directory",
                required: true,
              },
            ]
          : [],
    },
  };
};

let dailyCalls = 0;
sipApi.listPluginCatalog = async (_id, path = "/") => {
  const cleanPath = path.split("?")[0];
  if (_id === "arxiv-paper-catalog" && cleanPath === "hf:daily") {
    const call = ++dailyCalls;
    const elapsedMs = call === 1 ? 1400 : 350;
    await new Promise(resolve => setTimeout(resolve, elapsedMs));
    if (call === 2) throw new Error("模拟热榜更新失败");
    const rows = [
      ["cast", "Cast：通过本地化协同定位，实现高效的多代理 LLM 服务", "Cast: Locality-Aware Co-location for Efficient Multi-Agent LLM Serving", "多代理系统在不断增长的上下文中反复调用同一代理，为前缀 KV 复用创造了大量机会。", "Seungjae Lim, Sukmin Cho, Sumin Lee", "5 赞"],
      ["dacapo", "DaCapo：分钟级视频中的实时角色替换", "DaCapo: Real-Time Character Replacement for Minute-Scale Videos", "将视频中的人物替换为参考角色，同时保持动作、灯光、旁观者和口型同步。", "Shengrong Gu, Peiyuan Gan, Yequan Bie", "8 赞"],
      ["slalom", "SLALOM：视频流定位和长期对象映射", "SLALOM: Streaming Localization And Long-term Object Mapping", "前馈 3D 重建模型根据 RGB 视频估计相机运动和场景几何形状，但通常缺乏单个对象的持久表示。", "Tom Fischer, Xiaojie Zhang, Lukas Rosenberg Schmid", "2 赞"],
      ["flash", "FlashVLM：恒定时间视图变换器", "FlashVLM: A Constant-Time View Transformer", "在多视图表示学习中，探索更高效的多视图编码方法。", "Byeonghyeon Lee, Seungbeom Lee, Sangmin Woo", "7 赞"],
      ["help", "对用户有帮助，对他人无害吗？", "Helpful to the User, Harmless to Others?", "当用户目标和第三方利益发生冲突时，如何评估网络代理的表现？", "JiHyuk Bun, Jungmyung Vwi, Geewook Kim", "4 赞"],
    ];
    return { ok: true, elapsedMs, logs: [], data: {
      path, title: "今日前沿 · HuggingFace AI 论文热榜",
      items: rows.map(([id, name, subtitle, summary, author, stats]) => ({
        id: "arxiv:" + id + (call >= 3 ? "-updated" : ""), name: name + " | " + subtitle,
        author: summary + " · " + author, size: stats + " · 2612.12345", format: "pdf", isFolder: false
      })),
    } };
  }
  if (_id === "arxiv-paper-catalog" && path === "/") {
    const topics = [
      ["hf:daily", "今日前沿", "每天更新社区点赞最高的最新 AI 论文（自动双语）"],
      ["curated:five-star", "五星经典", "从 2025 AI 必读合集精选出的 5 星奠基之作，含中文推荐理由"],
      ["curated:sections", "必读合集", "LLM / 推理 / RAG / Agent / 代码 / 多模态 / 语音 / 扩散 / 微调"],
      ["oa:fields", "各行各业", "经济金融、商管、心理学、医学、生物、物理、数学、能源等开放 PDF"],
      ["arxiv:cats", "实时前沿", "按 cs.AI / cs.CL / cs.LG / cs.CV / q-fin / econ / physics 等实时浏览"],
    ];
    return { ok: true, elapsedMs: 1, logs: [], data: {
      path, items: topics.map(([id, name, author]) => ({ id, name, author, isFolder: true, path: id })),
    } };
  }
  if (path === "curated:five-star") {
    return {
      ok: true,
      elapsedMs: 12,
      logs: [],
      data: {
        path: "curated:five-star",
        title: "必读经典 · 5 星核心 AI 论文",
        subtitle: "奠定现代大模型范式的必读论文。",
        breadcrumbs: [
          { label: "OpenList / OPDS 书库浏览器", path: "/" },
          { label: "5 星核心必读", path: "curated:five-star" },
        ],
        items: [
          {
            id: "gh-pdf:GPT1.pdf",
            name: "GPT-1",
            subtitle: "开创性地证明了无监督预训练 + 有监督微调的范式在 NLP 任务上的有效性",
            summary: "我们展示了在多样化未标注语料上先进行生成式预训练，再在各下游任务上进行判别式微调，可以大幅提升自然语言理解表现。",
            reason: "奠定了现代大语言模型的基础范式，是理解后续 GPT 系列演进的必读历史性论文。",
            badge: "5★ 必读",
            tags: ["前沿大语言模型", "GPT 系列"],
            webUrl: "https://github.com/joeseesun/AI_Papers_2025",
            format: "pdf",
            isFolder: false,
            author: "Alec Radford 等",
            meta: [{ label: "所属专题", value: "前沿大语言模型" }],
          },
          {
            id: "gh-pdf:GPT2.pdf",
            name: "GPT-2",
            subtitle: "展示了更大规模语言模型的零样本学习能力",
            summary: "Language Models are Unsupervised Multitask Learners.",
            reason: "提出语言模型即多任务学习器的重要观点。",
            badge: "5★ 必读",
            tags: ["前沿大语言模型"],
            format: "pdf",
            isFolder: false,
          },
        ],
        hasMore: false,
      },
    };
  }
  return {
    ok: true,
    elapsedMs: 10,
    logs: [],
    data: {
      path: "/",
      title: "OpenList / OPDS 书库浏览器",
      subtitle: "浏览精选合集、网盘或私有书库。",
      breadcrumbs: [{ label: "OpenList / OPDS 书库浏览器", path: "/" }],
      items: [
        {
          id: "curated:five-star",
          name: "必读经典 · 5 星核心 AI 论文",
          isFolder: true,
          path: "curated:five-star",
          summary: "从经典合集中精选出的 5 星奠基之作，附完整中文推荐理由。",
          size: "2 篇",
          supported: true,
        },
        {
          id: "hf:daily",
          name: "今日前沿 · HuggingFace AI 论文热榜",
          isFolder: true,
          path: "hf:daily",
          summary: "每天更新社区点赞最高的最新 AI 论文。",
          supported: true,
        },
      ],
      hasMore: false,
    },
  };
};

sipApi.searchPluginCatalog = async (_id, query) => ({
  ok: true,
  elapsedMs: 8,
  logs: [],
  data: {
    path: `search:${query}`,
    title: `搜索“${query}”`,
    items: [
      {
        id: "gh-pdf:GPT1.pdf",
        name: "GPT-1",
        subtitle: "无监督预训练范式",
        format: "pdf",
        isFolder: false,
      },
    ],
    hasMore: false,
  },
});

const fixtureBooks: BookItem[] = [];
sipApi.listBooks = async () => ({ books: fixtureBooks.slice() } as unknown as Awaited<ReturnType<typeof sipApi.listBooks>>);
sipApi.importPluginCatalogItem = async (_id, itemId, fileName) => {
  const newBook = {
    id: `imported-${itemId}`,
    title: fileName,
    fileName,
    author: "Test Author",
    format: "pdf",
    status: "unread",
    progressFraction: 0,
    lastPage: 1,
    lastCfi: "",
    lastReadAt: 0,
    createdAt: Date.now(),
    metaUpdatedAt: Date.now(),
  } as unknown as BookItem;
  fixtureBooks.push(newBook);
  books.set(fixtureBooks.slice());
  return { book: newBook };
};

sipApi.getPluginAgentPrompt = async (scenario, idea) => ({
  prompt: `sip-plugin/v2 开发指令 [${scenario}]：${idea || "默认模板"}\n请运行 sip plugin skill 与 sip plugin validate / test。`,
});

mount(() => (
  <Window id="plugin-fixture" title="Plugin Marketplace Fixture" defaultSize={{ width: 1240, height: 820 }}>
    <View class="flex-1 bg-background">
      <If
        when={activeChannel().mode === "plugin-catalog"}
        else={<PluginMarketplaceView />}
      >
        <PluginCatalogView />
      </If>
      <PluginSettingsModal />
      <PluginDeepLinkModal />
    </View>
  </Window>
));
