/**
 * [INPUT]: icons.json 提供脚手架和 Agent 可选图标。clap, serde_json, crate::plugins::{registry, sandbox, schema, security}, crate::state::SipState
 * [OUTPUT]: Agent-First `sip plugin` subcommands (skill, init, validate, test, install, list, remove, pack, publish) with sip-plugin/v2.2 scaffolds & contract checks
 * [POS]: CLI developer loop inside ext/sip-native/src/cli/cmd/plugin.rs
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::cli::exit::CliError;
use crate::cli::output::Out;
use crate::plugins::registry::{install_plugin, read_local_plugin_bundle, uninstall_plugin};
use crate::plugins::sandbox::{execute_js_action, MemoryKv, SandboxEnv};
use crate::plugins::schema::SettingFieldKind;
use crate::plugins::storage::list_installed_plugins;
use crate::state::SipState;
use anyhow::{anyhow, Result};
use clap::{Args, Subcommand};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

const PLUGIN_SKILL_MD: &str =
    include_str!("../../../../../plugins-marketplace/skills/sip-plugin-dev/SKILL.md");

#[derive(Subcommand)]
pub enum PluginCommand {
    /// Print the official Agent Skill guide (sip-plugin-dev SKILL.md)
    Skill,
    /// Scaffold a new sip-plugin/v2.2 plugin directory
    Init(InitArgs),
    /// Statically validate manifest.json, permissions, JS safety rules, and compute SHA-256
    Validate(PathArgs),
    /// Execute a plugin inside Sip's real Boa JS sandbox with realistic fixtures and contract checks
    Test(TestArgs),
    /// Compute SHA-256 and emit bundle + registryEntry + sip:// install URL
    Pack(PackArgs),
    /// Generate (or open via gh CLI) a community registry PR with responsibility checklist
    Publish(PublishArgs),
    /// Install a plugin from a local directory, plugin ID, or HTTPS manifest URL
    Install(InstallArgs),
    /// List installed sip-plugin/v2 & v2.2 plugins
    List,
    /// Uninstall an installed plugin by ID
    Remove { id: String },
}

#[derive(Args)]
pub struct InitArgs {
    /// Plugin ID (lowercase alphanumeric, hyphen, underscore; 2-48 chars)
    pub id: String,
    /// Capability kind: exporter | catalog | feed | importer | sync | comic | translator | assistant_tool | hook
    #[arg(long, default_value = "exporter")]
    pub kind: String,
    /// Output parent directory (defaults to current working directory)
    #[arg(long)]
    pub dir: Option<PathBuf>,
}

#[derive(Args)]
pub struct PathArgs {
    /// Path to plugin directory containing manifest.json
    pub path: PathBuf,
}

#[derive(Args)]
pub struct TestArgs {
    /// Path to plugin directory containing manifest.json
    pub path: PathBuf,
    /// Hook method to invoke (defaults to testConnection)
    #[arg(long, default_value = "testConnection")]
    pub action: String,
    /// Input JSON string or path to a JSON file
    #[arg(long)]
    pub input: Option<String>,
    /// Plugin settings JSON string
    #[arg(long)]
    pub config: Option<String>,
    /// Authorized directory path for plugins declaring user-picked-dir
    #[arg(long)]
    pub user_dir: Option<PathBuf>,
    /// Allow real HTTP requests to declared domains (defaults to true unless --offline is set)
    #[arg(long)]
    pub offline: bool,
}

#[derive(Args)]
pub struct PackArgs {
    /// Path to plugin directory containing manifest.json
    pub path: PathBuf,
    /// Optional pinned repository (owner/repo) for generating URLs
    #[arg(long)]
    pub repo: Option<String>,
    /// Optional immutable release tag (e.g. v1.0.0)
    #[arg(long, default_value = "v1.0.0")]
    pub tag: String,
}

#[derive(Args)]
pub struct PublishArgs {
    /// Path to plugin directory
    pub path: PathBuf,
    /// GitHub repo hosting the plugin (owner/repo)
    #[arg(long)]
    pub repo: Option<String>,
    /// Immutable git tag (e.g. v1.0.0)
    #[arg(long, default_value = "v1.0.0")]
    pub tag: String,
    /// Target community registry repo (owner/repo)
    #[arg(long, default_value = "joeseesun/sip")]
    pub registry_repo: String,
    /// Print commands and PR payload without opening gh PR
    #[arg(long)]
    pub dry_run: bool,
}

#[derive(Args)]
pub struct InstallArgs {
    /// Local directory path, official plugin ID, or HTTPS manifest.json URL
    pub source: String,
    /// Automatically confirm Safe Mode opt-in when installing on a fresh data dir
    #[arg(long)]
    pub consent: bool,
}

/// Fast zero-DB execution path for developer commands. Returns true if handled and should exit.
pub fn try_run_instant(cmd: &PluginCommand, out: Out) -> Option<Result<()>> {
    match cmd {
        PluginCommand::Skill => {
            println!("{PLUGIN_SKILL_MD}\n## 内置图标名称（icon）\n{}",
                include_str!("../../../../../plugins-marketplace/icons.json"));
            println!("## Lucide 背景（@ 后使用对象键名）\n{}",
                include_str!("../../../../../plugins-marketplace/icon-styles.json"));
            Some(Ok(()))
        }
        PluginCommand::Init(args) => Some(run_init(args, out)),
        PluginCommand::Validate(args) => Some(run_validate(&args.path, out)),
        PluginCommand::Test(args) => Some(run_test(args, out)),
        PluginCommand::Pack(args) => Some(run_pack(args, out)),
        PluginCommand::Publish(args) => Some(run_publish(args, out)),
        _ => None,
    }
}

fn emit(out: Out, val: &Value, human: &str) {
    out.ok(val, || println!("{human}"));
}

pub async fn dispatch(cmd: PluginCommand, state: &Arc<SipState>, out: Out) -> Result<(), CliError> {
    if let Some(res) = try_run_instant(&cmd, out) {
        return res.map_err(CliError::from_anyhow);
    }
    match cmd {
        PluginCommand::Install(args) => {
            let src = args.source.trim();
            let payload = if src.starts_with("https://") || src.starts_with("http://") {
                json!({ "manifestUrl": src, "consentAndEnable": args.consent })
            } else if Path::new(src).exists() {
                let abs = std::fs::canonicalize(src).unwrap_or_else(|_| PathBuf::from(src));
                json!({ "localPath": abs.to_string_lossy(), "consentAndEnable": args.consent })
            } else {
                json!({ "pluginId": src, "consentAndEnable": args.consent })
            };
            let inst = install_plugin(state, &payload)
                .await
                .map_err(CliError::from_anyhow)?;
            let val = serde_json::to_value(inst).unwrap_or_else(|_| json!({}));
            emit(out, &val, &format!("已安装插件：{}", val["manifest"]["id"].as_str().unwrap_or(src)));
            Ok(())
        }
        PluginCommand::List => {
            let items = list_installed_plugins(state);
            let val = json!({ "plugins": items });
            let summary = if items.is_empty() {
                "当前尚未安装任何社区插件。".to_string()
            } else {
                items
                    .iter()
                    .map(|p| format!("{} v{} [{}]", p.manifest.id, p.manifest.version, if p.enabled { "已启用" } else { "已停用" }))
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            emit(out, &val, &summary);
            Ok(())
        }
        PluginCommand::Remove { id } => {
            let res = uninstall_plugin(state, &id).map_err(CliError::from_anyhow)?;
            emit(out, &res, &format!("已卸载插件：{id}"));
            Ok(())
        }
        _ => Ok(()),
    }
}

fn run_init(args: &InitArgs, out: Out) -> Result<()> {
    let id = args.id.trim().to_ascii_lowercase();
    let kind = args.kind.trim().to_ascii_lowercase();
    if !matches!(
        kind.as_str(),
        "exporter"
            | "catalog"
            | "feed"
            | "importer"
            | "sync"
            | "comic"
            | "translator"
            | "assistant_tool"
            | "hook"
    ) {
        return Err(anyhow!(
            "不支持的插件类型：{kind}（可选：exporter / catalog / feed / importer / sync / comic / translator / assistant_tool / hook）"
        ));
    }
    let root = args.dir.clone().unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let target = root.join(&id);
    std::fs::create_dir_all(&target)?;

    let category = match kind.as_str() {
        "catalog" => "catalog",
        "feed" => "feed",
        "importer" => "import",
        "sync" => "sync",
        "comic" => "comic",
        "translator" => "translate",
        "assistant_tool" => "assistant",
        "hook" => "automation",
        _ => "export",
    };

    let is_v22 = matches!(kind.as_str(), "comic" | "translator" | "assistant_tool" | "hook");
    let secrets = if kind == "translator" {
        json!(["apiKey"])
    } else {
        json!([])
    };
    let settings_schema = match kind.as_str() {
        "comic" => json!([
            {
                "key": "endpoint",
                "label": "漫画站地址",
                "description": "按需修改为你的合法漫画数据源地址（启用联网前请在 permissions.domains 声明域名）",
                "kind": "url",
                "default": ""
            },
            {
                "key": "preferredLanguages",
                "label": "优先语言",
                "description": "按优先级过滤章节语言标签",
                "kind": "tags",
                "default": ["zh", "en"]
            },
            {
                "key": "defaultSort",
                "label": "默认排序",
                "description": "浏览列表默认排序方式",
                "kind": "select",
                "default": "popular",
                "options": [
                    { "value": "popular", "label": "热门" },
                    { "value": "latest", "label": "最新" }
                ]
            }
        ]),
        "translator" => json!([
            {
                "key": "endpoint",
                "label": "翻译接口地址",
                "description": "自定义翻译或词典 API 地址（启用联网前请在 permissions.domains 声明域名）",
                "kind": "url",
                "default": ""
            },
            {
                "key": "apiKey",
                "label": "API Key",
                "description": "翻译服务密钥（宿主持久化加密保存，日志自动脱敏）",
                "kind": "secret",
                "default": ""
            },
            {
                "key": "glossaryTags",
                "label": "术语标签",
                "description": "希望优先保留原文或特定译法的领域标签",
                "kind": "tags",
                "default": []
            }
        ]),
        "assistant_tool" => json!([
            {
                "key": "endpoint",
                "label": "工具服务地址",
                "description": "可选：外部只读查询服务地址",
                "kind": "url",
                "default": ""
            },
            {
                "key": "enabledTools",
                "label": "启用的工具",
                "description": "选择允许学习助理调用的子工具",
                "kind": "multi-select",
                "default": ["echo_note"],
                "options": [
                    { "value": "echo_note", "label": "回显笔记（示例）" }
                ]
            }
        ]),
        "hook" => json!([
            {
                "key": "events",
                "label": "监听事件",
                "description": "选择需要触发 onEvent 的宿主事件",
                "kind": "multi-select",
                "default": ["onArticleIngest", "onHighlightCreated"],
                "options": [
                    { "value": "onArticleIngest", "label": "文章入库" },
                    { "value": "onHighlightCreated", "label": "新增划线" },
                    { "value": "onArticleRead", "label": "文章已读" },
                    { "value": "onBookImported", "label": "电子书导入" }
                ]
            },
            {
                "key": "tagPrefix",
                "label": "自动标签前缀",
                "description": "transformContent 自动补全标签时使用的前缀",
                "kind": "string",
                "default": "auto"
            }
        ]),
        _ => json!([
            {
                "key": "endpoint",
                "label": "服务地址",
                "description": "按需修改为你的目标接口或目录",
                "kind": "string",
                "default": ""
            }
        ]),
    };

    let mut manifest = json!({
        "schemaVersion": 2,
        "id": id,
        "name": format!("{id} 插件"),
        "icon": match kind.as_str() {
            "catalog" => "sip:book", "feed" => "lucide:rss",
            "importer" => "sip:archive", "comic" => "sip:comic",
            "translator" => "lucide:languages", "assistant_tool" => "lucide:message-square",
            "hook" => "lucide:zap", "sync" => "lucide:folder-sync",
            _ => "sip:plane",
        },
        "tagline": format!("自定义 {kind} 插件（由 sip plugin init 生成）"),
        "description": "请在此补充插件用途与数据来源说明。",
        "version": "1.0.0",
        "author": "Your Name",
        "license": "MIT",
        "category": category,
        "runtime": "js-sandbox",
        "entry": "main.js",
        "capabilities": [kind],
        "exportTargets": if kind == "exporter" { json!(["article", "highlight", "highlights_batch", "book_notes"]) } else { json!([]) },
        "mobileCompatible": false,
        "permissions": {
            "domains": [],
            "localNetwork": false,
            "fs": "none",
            "secrets": secrets,
            "dataScopes": if kind == "exporter" { json!(["article", "highlight", "book"]) } else { json!([]) }
        },
        "settingsSchema": settings_schema
    });
    if is_v22 {
        if let Some(obj) = manifest.as_object_mut() {
            obj.insert("protocolVersion".to_string(), json!("2.2"));
            if kind == "hook" {
                obj.insert(
                    "hookEvents".to_string(),
                    json!(["onArticleIngest", "onHighlightCreated"]),
                );
            }
            if kind == "catalog" {
                obj.insert(
                    "catalog".to_string(),
                    json!({
                        "defaultLayout": "bookshelf",
                        "coverAspect": "book",
                        "coverFit": "cover",
                        "cardStyle": "side-cover",
                        "searchPlaceholder": "搜索书名、作者或关键词…",
                        "primaryActionLabel": "加入书架",
                        "showUnimportedFilter": true
                    }),
                );
            }
        }
    }

    let script = match kind.as_str() {
        "catalog" => r#"// sip-plugin/v2.2 declarative catalog template (MIT)
// 1. 若返回 coverUrl / hero.coverUrl / gallery，请将图片 CDN 域名加入 manifest.json 的 permissions.domains；
// 2. 需要防盗链或 Basic 认证请求头时，放到顶层 defaultHeaders 或单条 coverHeaders（宿主自动剥离）；
// 3. 用 catalogDetail 按需懒加载单条详情，避免列表页 N+1 拉取；用 catalogAction 响应自定义按钮。

function testConnection(ctx) {
  return { ok: true, message: "目录插件已就绪（当前为离线示例数据）" };
}

function catalogList(ctx, input) {
  var path = (input && input.path) || "/";
  var sampleBook = {
    id: "demo-book-1",
    name: "示例书籍：星海笔记",
    author: "Sip Sample",
    format: "epub",
    year: 2026,
    rating: "4.8",
    badge: "精选",
    coverUrl: "https://example.com/covers/demo-book-1.jpg",
    summary: "演示声明式书架、封面代理、懒加载详情与自定义按钮。",
    tags: ["示例", "精选"],
    isFolder: false
  };
  return {
    path: path,
    title: path === "/" ? "精选书库" : path,
    breadcrumbs: [{ label: "精选书库", path: "/" }],
    view: { layout: "bookshelf", coverAspect: "book", cardStyle: "side-cover" },
    tabs: [
      { id: "overview", label: "总览", path: "/" },
      { id: "popular", label: "热门", path: "/popular" }
    ],
    pageActions: [
      { id: "clear-cache", label: "刷新缓存", actionId: "clear-cache", variant: "ghost" }
    ],
    filters: [
      {
        key: "lang",
        label: "语言",
        defaultValue: "all",
        options: [
          { value: "all", label: "全部" },
          { value: "zh", label: "中文" }
        ]
      }
    ],
    sortOptions: [
      { value: "default", label: "默认" },
      { value: "year_desc", label: "最新出版" }
    ],
    hero: path === "/" ? {
      badge: "书库总览",
      title: "精选推荐书架",
      subtitle: "将你的合法书库接入 Sip 书架与全文阅读工作台。",
      coverUrl: sampleBook.coverUrl,
      stats: [{ label: "示例条目", value: "1" }],
      action: { label: "逛热门", path: "/popular" }
    } : undefined,
    sections: path === "/" ? [
      { id: "featured", title: "为你推荐", viewAllPath: "/popular", layout: "row", items: [sampleBook] }
    ] : undefined,
    defaultHeaders: { Referer: "https://example.com/" },
    items: [sampleBook],
    hasMore: false
  };
}

function catalogSearch(ctx, input) {
  var q = String((input && input.query) || "").trim();
  if (!q) return catalogList(ctx, { path: "/" });
  return {
    path: "search:" + q,
    title: "搜索：" + q,
    breadcrumbs: [{ label: "精选书库", path: "/" }, { label: "搜索：" + q, path: "search:" + q }],
    items: [],
    hasMore: false
  };
}

function catalogDetail(ctx, input) {
  var id = (input && input.id) || "";
  return {
    id: id,
    summary: "这是通过 catalogDetail 按需懒加载的完整简介。",
    meta: [{ label: "来源", value: "示例书库" }],
    variants: [
      { id: "epub", label: "EPUB", format: "epub", size: "1.2 MB" },
      { id: "pdf", label: "PDF", format: "pdf", size: "4.8 MB" }
    ],
    actions: [
      { id: "by-author", label: "搜同作者", actionId: "search-author", payload: { author: "Sip Sample" } }
    ]
  };
}

function catalogAction(ctx, input) {
  var actionId = (input && input.actionId) || "";
  if (actionId === "clear-cache") {
    return { ok: true, message: "已清空缓存并刷新", refresh: true };
  }
  if (actionId === "search-author") {
    var author = (input && input.payload && input.payload.author) || "";
    return { ok: true, searchQuery: author };
  }
  return { ok: false, message: "未知操作：" + actionId };
}

function catalogResolveDownload(ctx, input) {
  throw new Error("NOT_CONFIGURED: 请实现 catalogResolveDownload 返回 { url, fileName }");
}

globalThis.plugin = {
  testConnection,
  catalogList,
  catalogSearch,
  catalogDetail,
  catalogAction,
  catalogResolveDownload
};
"#,
        "feed" => r#"// sip-plugin/v2 feed template
function testConnection(ctx) {
  return { ok: true, message: "内容源插件已就绪" };
}
function feedFetchItems(ctx, input) {
  return {
    feedTitle: "我的自定义内容源",
    groupName: "插件订阅",
    items: [],
    nextCursor: null
  };
}
globalThis.plugin = { testConnection, feedFetchItems };
"#,
        "importer" => r#"// sip-plugin/v2 importer template (inbound articles & highlights)
function testConnection(ctx) {
  return { ok: true, message: "导入插件已就绪" };
}
function importBatch(ctx, input) {
  var cursor = (input && input.cursor) || null;
  return {
    feedTitle: "外部导入",
    groupName: "插件导入",
    articles: [],
    highlights: [],
    nextCursor: cursor,
    hasMore: false
  };
}
globalThis.plugin = { testConnection, importBatch };
"#,
        "sync" => r#"// sip-plugin/v2 sync template
function testConnection(ctx) {
  return { ok: true, message: "同步插件已就绪" };
}
function syncPush(ctx, payload) {
  return { ok: true, message: "同步完成" };
}
globalThis.plugin = { testConnection, syncPush };
"#,
        "comic" => r#"// sip-plugin/v2.2 comic template (MIT)
// 接入真实站点时：
// 1. 在 manifest.json 的 permissions.domains 声明目标域名；
// 2. 使用 sip.http.fetch 拉取页面，并用 sip.html.select / sip.xml.parse 解析结构；
// 3. 图片代理与防盗链头（defaultHeaders / pages[].headers）由 Sip 宿主自动重写与缓存；
// 4. 异常请按约定抛出结构化错误前缀：NOT_CONFIGURED: / AUTH_EXPIRED: / RATE_LIMITED: / UPSTREAM_ERROR:

function parseSampleChapters(html) {
  var nodes = sip.html.select(html, "a.chapter");
  var out = [];
  for (var i = 0; i < nodes.length; i++) {
    var attrs = nodes[i].attrs || {};
    out.push({
      id: attrs["data-id"] || ("ch-" + (i + 1)),
      title: nodes[i].text || ("Chapter " + (i + 1)),
      number: i + 1,
      language: attrs["data-lang"] || "zh"
    });
  }
  return out;
}

function parseComicInfoSummary(xmlText) {
  var doc = sip.xml.parse(xmlText);
  var children = (doc && doc.children) || [];
  var info = {};
  for (var i = 0; i < children.length; i++) {
    info[children[i].tag] = children[i].text || "";
  }
  return info;
}

function testConnection(ctx) {
  var endpoint = (ctx.settings && ctx.settings.endpoint) || "";
  return {
    ok: true,
    message: endpoint ? ("漫画源已就绪：" + endpoint) : "漫画示例插件已就绪（当前为离线示例数据）"
  };
}

function comicBrowse(ctx, input) {
  var page = (input && input.page) || 1;
  return {
    items: [
      {
        id: "sample-series-1",
        title: "示例漫画：星海书屋",
        subtitle: "第 " + page + " 页 · 离线示例",
        coverUrl: "https://example.com/covers/sample-1.jpg",
        language: "zh",
        badge: "连载",
        tags: ["示例", "sci-fi"],
        year: 2026
      }
    ],
    hasMore: false,
    nextCursor: null,
    defaultHeaders: { Referer: "https://example.com/" }
  };
}

function comicSearch(ctx, input) {
  var query = String((input && input.query) || "").trim();
  if (!query) {
    return { items: [], hasMore: false };
  }
  return comicBrowse(ctx, input);
}

function comicDetail(ctx, input) {
  var seriesId = (input && input.seriesId) || "sample-series-1";
  var sampleHtml = '<div class="chapters"><a class="chapter" data-id="ch-1" data-lang="zh">第 1 话 启程</a><a class="chapter" data-id="ch-2" data-lang="zh">第 2 话 航迹</a></div>';
  var sampleXml = '<ComicInfo><Title>示例漫画：星海书屋</Title><Writer>Sip Sample</Writer><Format>Webtoon</Format></ComicInfo>';
  var meta = parseComicInfoSummary(sampleXml);
  return {
    id: seriesId,
    title: meta.Title || "示例漫画：星海书屋",
    altTitles: ["Starlight Library"],
    coverUrl: "https://example.com/covers/sample-1.jpg",
    description: "演示 sip.html.select 与 sip.xml.parse 解析结果的示例详情。",
    authors: [meta.Writer || "Sip Sample"],
    tags: ["示例"],
    status: "ongoing",
    readingDirection: meta.Format === "Webtoon" ? "webtoon" : "rtl",
    chapters: parseSampleChapters(sampleHtml)
  };
}

function comicChapterPages(ctx, input) {
  var chapterId = (input && input.chapterId) || "ch-1";
  if (!chapterId) {
    throw new Error("UPSTREAM_ERROR: 缺少 chapterId");
  }
  return {
    chapterId: chapterId,
    readingDirection: "webtoon",
    defaultHeaders: { Referer: "https://example.com/" },
    pages: [
      { index: 0, url: "https://example.com/pages/1.jpg", width: 800, height: 1200 },
      { index: 1, url: "https://example.com/pages/2.jpg", width: 800, height: 1200 }
    ]
  };
}

globalThis.plugin = {
  testConnection,
  comicBrowse,
  comicSearch,
  comicDetail,
  comicChapterPages
};
"#,
        "translator" => r#"// sip-plugin/v2.2 translator template (MIT)
// 接入真实翻译/词典 API 时：
// 1. 在 manifest.json 的 permissions.domains 声明接口域名；
// 2. 使用 sip.http.fetch 发送请求，并按 HTTP 状态抛出结构化错误：
//    401/403 -> AUTH_EXPIRED: ..., 429 -> RATE_LIMITED: ..., 5xx -> UPSTREAM_ERROR: ...

function mapHttpError(status, detail) {
  if (status === 401 || status === 403) {
    return new Error("AUTH_EXPIRED: API Key 无效或已过期（HTTP " + status + "）");
  }
  if (status === 429) {
    return new Error("RATE_LIMITED: 请求过于频繁（HTTP 429）");
  }
  return new Error("UPSTREAM_ERROR: 服务返回异常（HTTP " + status + "）" + (detail ? (" " + detail) : ""));
}

function testConnection(ctx) {
  var endpoint = (ctx.settings && ctx.settings.endpoint) || "";
  var apiKey = (ctx.settings && ctx.settings.apiKey) || "";
  if (endpoint && !apiKey) {
    throw new Error("NOT_CONFIGURED: 已填写接口地址，请继续配置 apiKey");
  }
  return {
    ok: true,
    message: endpoint ? "翻译服务配置已就绪" : "翻译示例插件已就绪（当前为离线示例模式）"
  };
}

function translateBatch(ctx, input) {
  var texts = (input && Array.isArray(input.texts)) ? input.texts : [];
  var to = (input && input.to) || "zh-CN";
  var from = (input && input.from) || "auto";
  var endpoint = (ctx.settings && ctx.settings.endpoint) || "";

  if (endpoint) {
    var apiKey = (ctx.settings && ctx.settings.apiKey) || "";
    if (!apiKey) {
      throw new Error("NOT_CONFIGURED: 请先在插件设置中填写 API Key");
    }
    var resp = sip.http.fetch({
      url: endpoint,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + apiKey
      },
      body: JSON.stringify({ texts: texts, from: from, to: to })
    });
    if (!resp.ok) {
      throw mapHttpError(resp.status, "");
    }
    var parsed = JSON.parse(resp.body || "{}");
    return {
      translations: parsed.translations || texts,
      detectedLang: parsed.detectedLang || (from === "auto" ? "en" : from)
    };
  }

  var out = [];
  for (var i = 0; i < texts.length; i++) {
    out.push("[" + to + "] " + String(texts[i]));
  }
  return {
    translations: out,
    detectedLang: from === "auto" ? "en" : from
  };
}

function lookupTerm(ctx, input) {
  var term = String((input && input.term) || "").trim();
  if (!term) {
    throw new Error("UPSTREAM_ERROR: term 不能为空");
  }
  return {
    term: term,
    phonetic: "",
    summary: "示例释义：请接入真实词典 API 以返回权威解释（" + term + "）",
    definitions: [
      {
        pos: "n.",
        meaning: "示例词义条目",
        example: (input && input.context) || ""
      }
    ],
    extraMarkdown: "- 来源：`" + ctx.pluginId + "`（protocol " + (ctx.protocolVersion || "2.2") + "）"
  };
}

globalThis.plugin = { testConnection, translateBatch, lookupTerm };
"#,
        "assistant_tool" => r#"// sip-plugin/v2.2 assistant_tool template (MIT)
// 供 Sip 学习助理发现并按需调用的只读工具集合。

var TOOL_DEFS = [
  {
    name: "echo_note",
    description: "回显并规范化整理一段阅读笔记文本（示例工具）",
    parametersSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "需要整理的笔记正文" }
      },
      required: ["text"]
    }
  }
];

function testConnection(ctx) {
  return { ok: true, message: "学习助理工具插件已就绪（共 " + TOOL_DEFS.length + " 个工具）" };
}

function listTools(ctx, input) {
  var enabled = (ctx.settings && Array.isArray(ctx.settings.enabledTools))
    ? ctx.settings.enabledTools
    : null;
  var tools = [];
  for (var i = 0; i < TOOL_DEFS.length; i++) {
    if (!enabled || enabled.indexOf(TOOL_DEFS[i].name) >= 0) {
      tools.push(TOOL_DEFS[i]);
    }
  }
  return { tools: tools };
}

function callTool(ctx, input) {
  var name = (input && input.name) || "";
  var args = (input && input.arguments) || {};
  if (name === "echo_note") {
    var text = String(args.text || "").trim();
    if (!text) {
      throw new Error("UPSTREAM_ERROR: 缺少参数 text");
    }
    var slug = sip.utils.slugify(text.slice(0, 32));
    return {
      content: "已整理笔记：" + text,
      markdown: "**整理结果**\n\n" + text + "\n\n- 标识：`" + slug + "`",
      data: { slug: slug, length: text.length }
    };
  }
  throw new Error("UPSTREAM_ERROR: 未知工具 " + name);
}

globalThis.plugin = { testConnection, listTools, callTool };
"#,
        "hook" => r#"// sip-plugin/v2.2 hook template (MIT)
// 监听内容入库转换（transformContent）与宿主事件通知（onEvent）。

function testConnection(ctx) {
  var events = (ctx.settings && Array.isArray(ctx.settings.events))
    ? ctx.settings.events
    : [];
  return { ok: true, message: "钩子插件已就绪（监听 " + events.length + " 类事件）" };
}

function transformContent(ctx, input) {
  var item = (input && input.item) || {};
  var prefix = ((ctx.settings && ctx.settings.tagPrefix) || "auto").trim();
  var tags = Array.isArray(item.tags) ? item.tags.slice() : [];
  if (prefix) {
    var tag = prefix + ":" + (sip.utils.slugify(item.author || "sip") || "sip");
    if (tags.indexOf(tag) < 0) {
      tags.push(tag);
    }
  }
  var next = {};
  var keys = Object.keys(item);
  for (var i = 0; i < keys.length; i++) {
    next[keys[i]] = item[keys[i]];
  }
  next.tags = tags;
  return { item: next };
}

function onEvent(ctx, input) {
  var eventName = (input && input.event) || "unknown";
  var data = (input && input.data) || {};
  sip.log.info("hook event: " + eventName);
  return {
    ok: true,
    summary: "已处理事件 " + eventName + (data.id ? (" (" + data.id + ")") : "")
  };
}

globalThis.plugin = { testConnection, transformContent, onEvent };
"#,
        _ => r#"// sip-plugin/v2 exporter template
function testConnection(ctx) {
  sip.log.info("Testing exporter plugin");
  return { ok: true, message: "导出插件已就绪" };
}
function exportItem(ctx, item) {
  return { ok: true, message: "已处理：" + (item && item.title ? item.title : "untitled") };
}
function exportBatch(ctx, payload) {
  var items = (payload && payload.items) || [];
  return { ok: true, count: items.length, message: "已批量处理 " + items.length + " 条" };
}
globalThis.plugin = { testConnection, exportItem, exportBatch };
"#,
    };

    std::fs::write(target.join("manifest.json"), serde_json::to_string_pretty(&manifest)?)?;
    std::fs::write(target.join("main.js"), script)?;
    let protocol_label = if is_v22 { "sip-plugin/v2.2" } else { "sip-plugin/v2" };
    std::fs::write(
        target.join("README.md"),
        format!("# {id}\n\nSip `{protocol_label}` {kind} 插件。\n"),
    )?;

    let val = json!({ "ok": true, "path": target.to_string_lossy(), "id": id, "kind": kind });
    emit(out, &val, &format!("已创建插件脚手架：{}", target.display()));
    Ok(())
}

fn run_validate(path: &Path, out: Out) -> Result<()> {
    let (_, _, report) = read_local_plugin_bundle(path)?;
    let val = serde_json::to_value(&report)?;
    let summary = if report.valid {
        format!(
            "校验通过 ✓\nSHA-256: {}\n脚本大小: {} 字节",
            report.sha256, report.script_bytes
        )
    } else {
        format!("校验失败：\n- {}", report.errors.join("\n- "))
    };
    emit(out, &val, &summary);
    if !report.valid {
        return Err(anyhow!("插件校验未通过"));
    }
    Ok(())
}

fn default_fixture_for_action(action: &str) -> Value {
    match action {
        "exportItem" => json!({
            "kind": "article",
            "id": "fixture-article-1",
            "title": "Sip Sandbox Test Article",
            "url": "https://example.com/article",
            "author": "Sip",
            "tags": ["test", "sip"],
            "quoteOrig": "Great tools stay out of your way.",
            "note": "Test highlight note",
            "markdown": "Hello from `sip plugin test`!"
        }),
        "exportBatch" => json!({
            "items": [
                { "kind": "highlight", "title": "Item 1", "quoteOrig": "Quote 1", "note": "Note 1" },
                { "kind": "highlight", "title": "Item 2", "quoteOrig": "Quote 2", "note": "Note 2" }
            ]
        }),
        "catalogList" => json!({ "path": "/" }),
        "catalogSearch" => json!({ "query": "rust", "page": 1 }),
        "catalogDetail" => json!({ "id": "demo-book-1", "item": { "id": "demo-book-1", "name": "Demo Book" } }),
        "catalogAction" => json!({ "actionId": "clear-cache", "path": "/" }),
        "feedFetchItems" => json!({ "cursor": null, "limit": 10 }),
        "importBatch" => json!({ "cursor": null, "limit": 20 }),
        "comicBrowse" => json!({ "page": 1, "category": "all", "sort": "popular", "filters": {} }),
        "comicSearch" => json!({ "query": "starlight", "page": 1, "filters": {} }),
        "comicDetail" => json!({ "seriesId": "sample-series-1" }),
        "comicChapterPages" => json!({ "seriesId": "sample-series-1", "chapterId": "ch-1" }),
        "translateBatch" => json!({
            "texts": ["Hello world", "Reading expands the mind."],
            "from": "en",
            "to": "zh-CN"
        }),
        "lookupTerm" => json!({
            "term": "serendipity",
            "context": "It was pure serendipity finding this book.",
            "targetLang": "zh-CN"
        }),
        "listTools" => json!({}),
        "callTool" => json!({
            "name": "echo_note",
            "arguments": { "text": "Hello from sip plugin test" }
        }),
        "transformContent" => json!({
            "item": {
                "id": "fixture-article-1",
                "title": "Sip Hook Test Article",
                "url": "https://example.com/post",
                "author": "Sip",
                "tags": ["test"],
                "markdown": "Sample article body."
            }
        }),
        "onEvent" => json!({
            "event": "onHighlightCreated",
            "data": {
                "id": "fixture-hl-1",
                "sourceTitle": "Sip Hook Test Article",
                "quoteOrig": "Great tools stay out of your way.",
                "note": "Test note"
            }
        }),
        _ => json!({}),
    }
}

fn check_action_contract(action: &str, payload: &Value, data: &Value) -> (Vec<String>, Vec<String>) {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();

    match action {
        "testConnection" => {
            match data.as_object() {
                None => warnings.push("testConnection 建议返回对象 { ok: boolean, message?: string }".to_string()),
                Some(obj) => {
                    if !matches!(obj.get("ok"), Some(Value::Bool(_))) {
                        warnings.push("testConnection 返回值缺少布尔字段 ok".to_string());
                    }
                }
            }
        }
        "catalogList" | "catalogSearch" => {
            match data.as_object() {
                None => errors.push(format!("{action} 必须返回 JSON 对象")),
                Some(obj) => {
                    if !matches!(obj.get("items"), Some(Value::Array(_))) {
                        errors.push(format!("{action} 必须返回 items 数组"));
                    }
                }
            }
        }
        "catalogDetail" => {
            if !data.is_object() {
                errors.push("catalogDetail 必须返回 JSON 对象".to_string());
            }
        }
        "catalogAction" => {
            if !data.is_object() {
                errors.push("catalogAction 必须返回 JSON 对象".to_string());
            }
        }
        "comicBrowse" | "comicSearch" => {
            match data.as_object() {
                None => errors.push(format!("{action} 必须返回 JSON 对象")),
                Some(obj) => match obj.get("items").and_then(Value::as_array) {
                    None => errors.push(format!("{action} 必须返回 items 数组")),
                    Some(items) => {
                        for (idx, it) in items.iter().enumerate() {
                            if it.get("id").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                                warnings.push(format!("{action}.items[{idx}] 缺少字符串 id"));
                            }
                            if it.get("title").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                                warnings.push(format!("{action}.items[{idx}] 缺少字符串 title"));
                            }
                        }
                    }
                },
            }
        }
        "comicDetail" => {
            match data.as_object() {
                None => errors.push("comicDetail 必须返回 JSON 对象".to_string()),
                Some(obj) => {
                    if obj.get("id").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                        errors.push("comicDetail 缺少字符串 id".to_string());
                    }
                    if obj.get("title").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                        errors.push("comicDetail 缺少字符串 title".to_string());
                    }
                    match obj.get("chapters").and_then(Value::as_array) {
                        None => errors.push("comicDetail 必须返回 chapters 数组".to_string()),
                        Some(chapters) => {
                            for (idx, ch) in chapters.iter().enumerate() {
                                if ch.get("id").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                                    warnings.push(format!("comicDetail.chapters[{idx}] 缺少字符串 id"));
                                }
                                if ch.get("title").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                                    warnings.push(format!("comicDetail.chapters[{idx}] 缺少字符串 title"));
                                }
                            }
                        }
                    }
                }
            }
        }
        "comicChapterPages" => {
            match data.as_object() {
                None => errors.push("comicChapterPages 必须返回 JSON 对象".to_string()),
                Some(obj) => {
                    if obj.get("chapterId").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                        errors.push("comicChapterPages 缺少字符串 chapterId".to_string());
                    }
                    match obj.get("pages").and_then(Value::as_array) {
                        None => errors.push("comicChapterPages 必须返回 pages 数组".to_string()),
                        Some(pages) => {
                            for (idx, pg) in pages.iter().enumerate() {
                                if !pg.get("index").map(Value::is_number).unwrap_or(false) {
                                    warnings.push(format!("comicChapterPages.pages[{idx}] 缺少数值 index"));
                                }
                                if pg.get("url").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                                    warnings.push(format!("comicChapterPages.pages[{idx}] 缺少字符串 url"));
                                }
                            }
                        }
                    }
                }
            }
        }
        "translateBatch" => {
            match data.as_object() {
                None => errors.push("translateBatch 必须返回 JSON 对象".to_string()),
                Some(obj) => match obj.get("translations").and_then(Value::as_array) {
                    None => errors.push("translateBatch 必须返回 translations 数组".to_string()),
                    Some(tr) => {
                        if let Some(in_texts) = payload.get("texts").and_then(Value::as_array) {
                            if tr.len() != in_texts.len() {
                                warnings.push(format!(
                                    "translateBatch.translations 长度（{}）与输入 texts 长度（{}）不一致",
                                    tr.len(),
                                    in_texts.len()
                                ));
                            }
                        }
                    }
                },
            }
        }
        "lookupTerm" => {
            match data.as_object() {
                None => errors.push("lookupTerm 必须返回 JSON 对象".to_string()),
                Some(obj) => {
                    if obj.get("term").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                        errors.push("lookupTerm 缺少非空字符串 term".to_string());
                    }
                    if !matches!(obj.get("summary"), Some(Value::String(_))) {
                        errors.push("lookupTerm 缺少字符串 summary".to_string());
                    }
                }
            }
        }
        "listTools" => {
            match data.as_object() {
                None => errors.push("listTools 必须返回 JSON 对象".to_string()),
                Some(obj) => match obj.get("tools").and_then(Value::as_array) {
                    None => errors.push("listTools 必须返回 tools 数组".to_string()),
                    Some(tools) => {
                        for (idx, tool) in tools.iter().enumerate() {
                            if tool.get("name").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                                warnings.push(format!("listTools.tools[{idx}] 缺少字符串 name"));
                            }
                            if tool.get("description").and_then(Value::as_str).map(str::is_empty).unwrap_or(true) {
                                warnings.push(format!("listTools.tools[{idx}] 缺少字符串 description"));
                            }
                        }
                    }
                },
            }
        }
        "callTool" => {
            match data.as_object() {
                None => errors.push("callTool 必须返回 JSON 对象".to_string()),
                Some(obj) => {
                    let has_content = matches!(obj.get("content"), Some(Value::String(_)));
                    let has_markdown = matches!(obj.get("markdown"), Some(Value::String(_)));
                    if !has_content && !has_markdown {
                        errors.push("callTool 必须返回字符串 content（或 markdown）".to_string());
                    }
                }
            }
        }
        "transformContent" => {
            match data.as_object() {
                None => errors.push("transformContent 必须返回 JSON 对象".to_string()),
                Some(obj) => {
                    if !matches!(obj.get("item"), Some(Value::Object(_))) {
                        errors.push("transformContent 必须返回 item 对象".to_string());
                    }
                }
            }
        }
        "onEvent" => {
            match data.as_object() {
                None => errors.push("onEvent 必须返回 JSON 对象".to_string()),
                Some(obj) => {
                    if !matches!(obj.get("ok"), Some(Value::Bool(_))) {
                        errors.push("onEvent 必须返回布尔字段 ok".to_string());
                    }
                }
            }
        }
        _ => {}
    }

    (errors, warnings)
}

fn run_test(args: &TestArgs, out: Out) -> Result<()> {
    let (_, script_opt, report) = read_local_plugin_bundle(&args.path)?;
    if !report.valid {
        return Err(anyhow!("校验未通过：{}", report.errors.join("；")));
    }
    let manifest = report.manifest.ok_or_else(|| anyhow!("manifest 缺失"))?;
    let script = script_opt.ok_or_else(|| anyhow!("缺少入口脚本"))?;

    let settings: HashMap<String, Value> = if let Some(ref raw) = args.config {
        serde_json::from_str(raw).map_err(|e| anyhow!("--config JSON 解析失败：{e}"))?
    } else {
        HashMap::new()
    };
    let secret_values: Vec<String> = manifest
        .settings_schema
        .iter()
        .filter(|f| f.kind == SettingFieldKind::Secret)
        .filter_map(|f| settings.get(&f.key).and_then(Value::as_str).map(str::to_string))
        .collect();

    let payload = if let Some(ref raw) = args.input {
        let p = Path::new(raw);
        if p.exists() {
            let text = std::fs::read_to_string(p)?;
            serde_json::from_str(&text)?
        } else {
            serde_json::from_str(raw)?
        }
    } else {
        default_fixture_for_action(&args.action)
    };

    let env = SandboxEnv {
        manifest,
        script,
        settings,
        secret_values,
        user_dir: args.user_dir.clone(),
        rt_handle: None,
        kv: Arc::new(MemoryKv::new()),
        offline: args.offline,
    };

    let res = execute_js_action(&env, &args.action, &payload)?;
    let (contract_errors, mut contract_warnings) =
        check_action_contract(&args.action, &payload, &res.data);
    if matches!(
        args.action.as_str(),
        "catalogList"
            | "catalogSearch"
            | "catalogDetail"
            | "catalogAction"
            | "comicBrowse"
            | "comicSearch"
            | "comicDetail"
    ) {
        contract_warnings.extend(crate::plugins::comic::check_catalog_image_domains(
            &env.manifest.permissions,
            &res.data,
        ));
    }
    let mut val = serde_json::to_value(&res)?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert("contractOk".to_string(), Value::Bool(contract_errors.is_empty()));
        if !contract_errors.is_empty() {
            obj.insert("contractErrors".to_string(), json!(contract_errors));
        }
        if !contract_warnings.is_empty() {
            obj.insert("contractWarnings".to_string(), json!(contract_warnings));
        }
    }
    let mut summary = format!(
        "沙箱测试完成（{} ms）\n结果: {}",
        res.elapsed_ms,
        serde_json::to_string_pretty(&res.data)?
    );
    if !contract_errors.is_empty() {
        summary.push_str(&format!("\n契约错误:\n- {}", contract_errors.join("\n- ")));
    }
    if !contract_warnings.is_empty() {
        summary.push_str(&format!("\n契约警告:\n- {}", contract_warnings.join("\n- ")));
    }
    emit(out, &val, &summary);
    if !contract_errors.is_empty() {
        return Err(anyhow!("契约校验未通过：{}", contract_errors.join("；")));
    }
    Ok(())
}

fn build_registry_entry(path: &Path, repo: Option<&str>, tag: &str) -> Result<(Value, String)> {
    let (manifest_raw, _, report) = read_local_plugin_bundle(path)?;
    if !report.valid {
        return Err(anyhow!("校验未通过：{}", report.errors.join("；")));
    }
    let m = report.manifest.ok_or_else(|| anyhow!("manifest 缺失"))?;
    let base_repo = repo.unwrap_or("<owner>/<repo>");
    let manifest_url = format!("https://raw.githubusercontent.com/{base_repo}/{tag}/manifest.json");
    let script_url = format!("https://raw.githubusercontent.com/{base_repo}/{tag}/{}", m.entry);
    let mut entry = json!({
        "id": m.id,
        "name": m.name,
        "tagline": m.tagline,
        "description": m.description,
        "version": m.version,
        "author": m.author,
        "repository": format!("https://github.com/{base_repo}"),
        "homepage": m.homepage,
        "license": m.license,
        "category": m.category,
        "runtime": m.runtime,
        "capabilities": m.capabilities,
        "exportTargets": m.export_targets,
        "mobileCompatible": m.mobile_compatible,
        "permissions": m.permissions,
        "manifestUrl": manifest_url,
        "scriptUrl": script_url,
        "sha256": report.sha256,
        "updatedAt": chrono::Utc::now().format("%Y-%m-%d").to_string(),
        "tags": m.tags
    });
    if let Ok(raw_json) = serde_json::from_str::<Value>(&manifest_raw) {
        if let (Some(src), Some(dst)) = (raw_json.as_object(), entry.as_object_mut()) {
            for key in ["icon", "protocolVersion", "minSipVersion", "fundingUrl", "hookEvents"] {
                if let Some(v) = src.get(key) {
                    if !v.is_null() {
                        dst.insert(key.to_string(), v.clone());
                    }
                }
            }
        }
    }
    let deep_link = format!(
        "sip://install-plugin?manifest={}&sha256={}",
        urlencoding::encode(&manifest_url),
        report.sha256
    );
    Ok((entry, deep_link))
}

fn run_pack(args: &PackArgs, out: Out) -> Result<()> {
    let (entry, deep_link) = build_registry_entry(&args.path, args.repo.as_deref(), &args.tag)?;
    let bundle = json!({
        "ok": true,
        "sha256": entry["sha256"],
        "installUrl": deep_link,
        "registryEntry": entry,
    });
    let bundle_path = args.path.join("plugin-bundle.json");
    std::fs::write(&bundle_path, serde_json::to_string_pretty(&bundle)?)?;
    emit(
        out,
        &bundle,
        &format!(
            "打包完成：{}\nSHA-256: {}\n一键安装链接: {}",
            bundle_path.display(),
            bundle["sha256"].as_str().unwrap_or(""),
            deep_link
        ),
    );
    Ok(())
}

fn run_publish(args: &PublishArgs, out: Out) -> Result<()> {
    let (entry, deep_link) = build_registry_entry(&args.path, args.repo.as_deref(), &args.tag)?;
    let id = entry["id"].as_str().unwrap_or("plugin");
    let version = entry["version"].as_str().unwrap_or("1.0.0");
    let pr_body = format!(
        "## 新增/更新社区插件：{id} v{version}\n\n```json\n{}\n```\n\n## 作者责任确认\n- [x] 我确认该插件由我原创或已获合法授权，不含盗版源、绕过付费墙或恶意代码。\n- [x] `manifestUrl` 与 `scriptUrl` 均指向不可变固定 Tag `{}` 并校验 `sha256`。\n- [x] 我同意该插件引发的一切合规与法律责任由提交者本人承担。\n",
        serde_json::to_string_pretty(&entry)?,
        args.tag
    );

    if args.dry_run || args.repo.is_none() {
        let val = json!({
            "ok": true,
            "dryRun": true,
            "registryRepo": args.registry_repo,
            "installUrl": deep_link,
            "registryEntry": entry,
            "prBody": pr_body,
        });
        emit(out, &val, &format!("已生成社区提交材料（dry-run）：\n{pr_body}"));
        return Ok(());
    }

    let gh_status = Command::new("gh")
        .args(["pr", "create", "--repo", &args.registry_repo, "--title", &format!("feat(registry): add {id} v{version}"), "--body", &pr_body])
        .status();
    match gh_status {
        Ok(st) if st.success() => {
            emit(out, &json!({ "ok": true, "installUrl": deep_link }), "已发起社区插件市场 PR。");
            Ok(())
        }
        _ => {
            let val = json!({
                "ok": true,
                "ghAvailable": false,
                "registryEntry": entry,
                "prBody": pr_body,
                "installUrl": deep_link,
            });
            emit(out, &val, &format!("未直接创建 PR（请先登录 `gh auth login` 或手动提交），已输出完整条目：\n{pr_body}"));
            Ok(())
        }
    }
}

#[cfg(test)]
mod icon_tests {
    use super::*;

    #[test]
    fn plugin_icons_survive_init_and_pack() {
        let tmp = tempfile::tempdir().unwrap();
        let out = Out { mode: crate::cli::output::Mode::Quiet };
        let id = "paper-test";
        run_init(&InitArgs {
            id: id.into(),
            kind: "catalog".into(),
            dir: Some(tmp.path().to_owned()),
        }, out).unwrap();
        let dir = tmp.path().join(id);
        let path = dir.join("manifest.json");
        let mut manifest: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(manifest["icon"], "sip:book");
        manifest["icon"] = json!("lucide:book-open@ink");
        std::fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let (entry, _) = build_registry_entry(&dir, Some("example/paper-test"), "v1.0.0").unwrap();
        assert_eq!(entry["icon"], manifest["icon"]);
    }
}
