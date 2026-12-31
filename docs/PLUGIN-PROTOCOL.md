# Sip 插件协议规范（`sip-plugin/v2.2`）

本文档是 **Sip（细品）桌面端插件协议 `sip-plugin/v2.2`** 的权威契约说明，涵盖沙箱执行架构、`manifest.json` 完整 Schema、9 大能力槽位接口、`globalThis.sip` 宿主 SDK、票据化图片代理与本地 `.cbz` 漫画阅读协议、结构化错误码、安全模型以及 Agent 开发/魔改工作流。

> 向后兼容说明：`sip-plugin/v2.2` 保持 `schemaVersion: 2`，所有新增字段、能力槽位与 SDK 辅助函数均为增量扩展，既有 `sip-plugin/v2` 插件无需修改即可继续运行。

---

## 1. 架构总览

插件只编写纯数据逻辑（`main.js`）并在 `manifest.json` 声明元数据、权限与 `settingsSchema`；原生表单渲染、Secret 加密保存、代理转发、防盗链图片缓存与本地归档读取均由 Sip Rust 宿主统一承担。

```mermaid
flowchart LR
    UI["Sip 原生界面 / 学习助理 / 命令行"] --> Host["Sip Rust 插件宿主"]
    Host -->|"校验 SHA-256 / 权限 / 安全模式"| Sandbox["Boa JS 隔离沙箱 (main.js)"]
    Sandbox -->|"sip.http.fetch (白名单 + 代理)"| Upstream["外部站点 / API"]
    Sandbox -->|"sip.fs (仅 user-picked-dir)"| UserDir["用户亲选本地目录"]
    Sandbox -->|"sip.kv (按 pluginId 隔离)"| KV["SQLite 插件键值存储"]
    Host -->|"重写 coverUrl / pages[].url 并剥离 headers"| Proxy["回环图片代理 /plugin-asset"]
    Proxy -->|"ticket + token 校验"| Cache["200 MB LRU 缓存 (plugin-comic-cache/)"]
    Cache --> Upstream
    UI -->|"随机访问本地归档"| CBZ["回环漫画端点 /cbz-page"]
    CBZ --> Archive["本地 .cbz ZIP + ComicInfo.xml"]
```

---

## 2. Manifest 完整 Schema（`manifest.json`）

`manifest.json` 大小上限为 **256 KB**，入口脚本（`entry`，默认 `main.js`）大小上限为 **512 KB**。

### 2.1 顶层字段

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | `number` | 是 | 固定为 `2`（兼容所有 v2 / v2.2 插件） |
| `protocolVersion` | `string` | 否 | 协议版本标识，v2.2 插件声明 `"2.2"` |
| `minSipVersion` | `string` | 否 | 最低要求的 Sip 客户端版本（例如 `"1.5.0"`） |
| `id` | `string` | 是 | 唯一标识，匹配 `^[a-z0-9][a-z0-9_-]{1,47}$` |
| `name` | `string` | 是 | 展示名称 |
| `tagline` | `string` | 否 | 一句话简介 |
| `description` | `string` | 否 | 详细说明与数据来源说明 |
| `version` | `string` | 是 | 插件语义化版本号（如 `"1.0.0"`） |
| `author` | `string` | 否 | 作者或维护组织 |
| `license` | `string` | 否 | 开源协议标识（如 `"MIT"`） |
| `homepage` | `string` | 否 | 项目或说明主页 URL |
| `repository` | `string` | 否 | 源码仓库 URL |
| `fundingUrl` | `string` | 否 | 赞助链接（仅允许 `https://`） |
| `category` | `string` | 否 | 市场分类：`export` / `catalog` / `feed` / `import` / `sync` / `comic` / `translator` / `assistant` / `hook` |
| `runtime` | `string` | 是 | `"js-sandbox"` / `"recipe"` / `"cli-json"`（社区插件推荐 `"js-sandbox"`） |
| `entry` | `string` | 否 | 默认 `"main.js"`，严禁包含 `/`、`\` 或 `..` |
| `capabilities` | `string[]` | 是 | 至少声明 1 项，取值见第 3 节的 9 大能力槽位 |
| `exportTargets` | `string[]` | 否 | `exporter` 适用目标，如 `["article", "highlight", "highlights_batch", "book_notes"]` |
| `hookEvents` | `string[]` | 否 | `hook` 插件订阅的事件白名单（仅允许 `"onArticleIngest"`、`"onHighlightCreated"`、`"onArticleRead"`、`"onBookImported"`） |
| `catalog` | `object` | 否 | `catalog` 插件默认展示配置（`defaultLayout`、`coverAspect`、`coverFit`、`cardStyle`、`searchPlaceholder`、`primaryActionLabel`、`showUnimportedFilter`） |
| `mobileCompatible` | `boolean` | 否 | 是否兼容未来移动端同步复用 |
| `tags` | `string[]` | 否 | 检索标签 |
| `permissions` | `object` | 否 | 最小权限声明，见 2.2 |
| `settingsSchema` | `array` | 否 | 声明式设置表单项，见 2.3 |

### 2.2 `permissions`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `domains` | `string[]` | 允许访问的域名白名单（支持精确域名、`*.example.com` 或高风险通配 `"*"`） |
| `localNetwork` | `boolean` | 是否允许访问局域网 / 回环地址（仅自建 NAS、OPDS 等场景启用） |
| `fs` | `"none" \| "user-picked-dir"` | 文件系统范围，默认为 `"none"`；启用时仅限用户通过系统选择器亲选的单个目录 |
| `secrets` | `string[]` | 敏感字段 `key` 列表，宿主用于加密存储与日志脱敏 |
| `dataScopes` | `string[]` | 声明访问的本地数据范围（如 `"article"`、`"highlight"`、`"book"`） |

### 2.3 `settingsSchema[]`

```json
{
  "key": "events",
  "label": "监听事件",
  "description": "选择需要触发 onEvent 的宿主事件",
  "kind": "multi-select",
  "required": false,
  "default": ["onArticleIngest"],
  "placeholder": "",
  "options": [
    { "value": "onArticleIngest", "label": "文章入库" },
    { "value": "onHighlightCreated", "label": "新增划线" }
  ],
  "dynamicOptionsAction": "listAvailableOptions"
}
```

支持的 `kind` 取值（`kebab-case`）：

- 基础类型：`"string"`、`"url"`、`"number"`、`"textarea"`、`"secret"`、`"directory"`、`"boolean"`、`"select"`
- v2.2 新增：
  - `"multi-select"`：多选列表，值为 `string[]`
  - `"tags"`：自由标签数组，值为 `string[]`
- v2.2 新增可选字段：
  - `dynamicOptionsAction`：指定插件导出的方法名，由宿主按需调用以动态拉取 `options: [{ value, label }]`

---

## 3. 9 大能力槽位（`PluginCapability`）

所有能力槽位名统一使用 `snake_case`：

| 能力槽位 | 定位 | 导出钩子 |
| --- | --- | --- |
| `exporter` | 单条/批量导出 | `exportItem`、`exportBatch` |
| `catalog` | 外部书库/目录浏览器 | `catalogList`、`catalogSearch`、`catalogDetail`（可选）、`catalogAction`（可选）、`catalogResolveDownload` |
| `feed` | 自定义订阅内容源 | `feedFetchItems` |
| `importer` | 增量导入文章与划线 | `importBatch` |
| `sync` | 双向增量同步 | `syncPush`、`syncPull` |
| `comic` | 漫画浏览、搜索、章节与阅读页 | `comicBrowse`、`comicSearch`、`comicDetail`、`comicChapterPages` |
| `translator` | 批量翻译与术语查词 | `translateBatch`、`lookupTerm` |
| `assistant_tool` | 学习助理外部只读/扩展工具 | `listTools`、`callTool` |
| `hook` | 入库内容改写与宿主事件响应 | `transformContent`、`onEvent` |

插件同时支持 `globalThis.plugin = { ... }` 或 `module.exports = { ... }` 两种导出风格。所有插件均应实现通用健康检查钩子：

```js
function testConnection(ctx) {
  return { ok: true, message: "连接正常" };
}
```

### 3.1 `exporter`

- `exportItem(ctx, item)` → `{ ok, message?, url?, externalId? }`
  - `item`：`{ kind, id, title, url, author, tags, quoteOrig, quoteZh, note, markdown, highlights }`
- `exportBatch(ctx, { items })` → `{ ok, count?, message? }`

### 3.2 `catalog`

- `catalogList(ctx, { path?, cursor?, filters?, sort? })`
  - 返回：`{ path, title?, subtitle?, layout?, view?, searchPlaceholder?, tabs?, hero?, notice?, sections?, pageActions?, filters?, sortOptions?, breadcrumbs?: [{ label, path }], items: CatalogItem[], hasMore?, nextCursor?, defaultHeaders? }`
- `catalogSearch(ctx, { query, page?, cursor?, filters?, sort? })`
  - 返回结构同 `catalogList`（可按需返回 `filters`/`sortOptions`/`notice`/`view`）。
- `catalogDetail(ctx, { id, item })`（可选，推荐）
  - 用户点击某条打开右侧详情面板时才按需调用，避免在列表页 N+1 预拉详情。
  - 返回可覆盖/补充的条目字段：`{ name?, title?, subtitle?, summary?, description?, reason?, author?, coverUrl?, gallery?, rating?, badge?, stats?, publishedAt?, tags?, meta?, variants?, actions?, actionLabel?, webUrl?, detailNotice?, defaultHeaders? }`。
- `catalogAction(ctx, { actionId, itemId?, item?, path?, payload? })`（可选）
  - 响应工具栏 `pageActions`、横幅 `hero.action`/`notice`、条目 `actions` 中的自定义 `actionId`。
  - 返回：`{ ok?, message?, toast?, refresh?, navigatePath?, searchQuery?, openUrl?, copyText?, patchItem?, notice?, hero? }`。
- `catalogResolveDownload(ctx, { id, name?, format?, variantId? })` → `{ url, fileName, headers? }`

**声明式界面与布局字段**：

- `view`（及 `manifest.catalog` 默认值）：
  - `layout` / `defaultLayout`：`"list" | "grid" | "bookshelf" | "gallery"`（兼容别名 `"editorial"` → `"list"`、`"shelf"` → `"bookshelf"`、`"auto"` → 有 ≥40% 封面时默认 `"grid"`）
  - `coverAspect`：`"book" | "portrait" | "square" | "landscape" | "auto"`
  - `coverFit`：`"cover" | "contain"`
  - `cardStyle`：`"side-cover" | "top-cover" | "compact"`
  - `searchPlaceholder`、`primaryActionLabel`、`emptyTitle`、`emptyHint`、`showUnimportedFilter`、`showLayoutSwitcher`
- `tabs`：`[{ id, label, path, badge? }]`（顶部快捷分类导航）
- `hero`：`{ title?, subtitle?, badge?, coverUrl?, stats?: [{ label, value }], action?: { label, path?, webUrl?, actionId?, payload? } }`
- `notice`：`{ tone?: "info"|"warning"|"success", text, actionLabel?, action?: "open-settings"|"refresh"|"open-url"|"catalog-action", url?, actionId?, payload? }`
- `sections`：`[{ id, title, subtitle?, viewAllPath?, viewAllLabel?, layout?: "row"|"bookshelf"|"grid"|"list", items: CatalogItem[] }]`
- `pageActions`：`[{ id, label, actionId, payload?, variant?: "secondary"|"ghost" }]`
- `filters`：`[{ key, label, defaultValue?, options: [{ value, label }] }]`
- `sortOptions`：`[{ value, label }]`

**富化 `CatalogItem` 可选字段（v2.2 扩展）**：

- 基础字段：`id`、`name`（或 `title`）、`isFolder`、`path`、`author`、`size`、`format`、`supported`、`downloadUrl`
- 展示与交互字段：
  - `coverUrl?: string`、`gallery?: Array<string | { url, caption?, headers? }>`
  - `subtitle?: string`、`summary?: string`、`description?: string`、`reason?: string`
  - `language?: string`、`badge?: string`、`rating?: string | number`、`tags?: string[]`、`year?: number`、`formats?: string[]`
  - `publishedAt?: string`、`stats?: string`、`webUrl?: string`、`itemCount?: number`、`meta?: [{ label, value }]`
  - `variants?: [{ id, label, format?, size? }]`（多格式下载选择）
  - `actions?: [{ id?, label, webUrl?, copyText?, actionId?, payload? }]`
  - `actionLabel?: string`、`detailNotice?: Notice`
- 分页字段：`hasMore?: boolean`、`nextCursor?: string | null`

### 3.3 `feed`

- `feedFetchItems(ctx, { cursor?, limit? })`
  - 返回：`{ feedTitle?, groupName?, siteUrl?, avatarUrl?, items: [{ id, title, url, author?, summary?, html?, markdown?, image?, audioUrl?, videoUrl?, tags?, publishedAt? }], nextCursor? }`
  - 宿主维护虚拟订阅源 `sip-plugin://<pluginId>`，按确定性 `id` 幂等去重入库。

### 3.4 `importer`

- `importBatch(ctx, { cursor?, limit? })`
  - 返回：`{ feedTitle?, groupName?, articles: [{ id, title, url, markdown?, html?, bookmarked?, tags?, publishedAt? }], highlights: [{ externalId, sourceTitle, sourceUrl, quoteOrig, quoteZh?, note?, tags?, color?, createdAt? }], nextCursor?, hasMore }`
  - 按确定性 `id` / `externalId` 幂等写入并持久化增量游标。

### 3.5 `sync`

- `syncPush(ctx, payload)` → `{ ok, message?, cursor? }`
- `syncPull(ctx, payload)` → `{ ok, items?, cursor?, hasMore? }`

### 3.6 `comic`（v2.2 新增）

- `comicBrowse(ctx, { page?, category?, sort?, filters? })`
  - 返回：`{ items: CatalogItem[], hasMore?: boolean, nextCursor?: string | null, defaultHeaders?: Record<string, string> }`
- `comicSearch(ctx, { query, page?, filters? })`
  - 返回：`{ items: CatalogItem[], hasMore?: boolean, nextCursor?: string | null, defaultHeaders?: Record<string, string> }`
- `comicDetail(ctx, { seriesId })`
  - 返回：
    ```json
    {
      "id": "series-1",
      "title": "标题",
      "altTitles": ["Alias"],
      "coverUrl": "https://example.com/cover.jpg",
      "description": "简介",
      "authors": ["作者"],
      "tags": ["sci-fi"],
      "status": "ongoing",
      "readingDirection": "webtoon",
      "chapters": [
        {
          "id": "ch-1",
          "title": "第 1 话",
          "number": 1,
          "volume": 1,
          "language": "zh",
          "publishedAt": "2026-01-01"
        }
      ]
    }
    ```
  - `readingDirection` 取值：`"webtoon" | "rtl" | "ltr"`。
- `comicChapterPages(ctx, { seriesId, chapterId })`
  - 返回：
    ```json
    {
      "chapterId": "ch-1",
      "readingDirection": "webtoon",
      "defaultHeaders": { "Referer": "https://example.com/" },
      "pages": [
        { "index": 0, "url": "https://example.com/1.jpg", "headers": {}, "width": 800, "height": 1200 }
      ]
    }
    ```
  - 宿主在返回前端前自动重写 `coverUrl` 与 `pages[].url` 为票据化回环代理 URL，并**剥离原始 `headers` / `defaultHeaders`**（详见第 5 节）。

### 3.7 `translator`（v2.2 新增）

- `translateBatch(ctx, { texts: string[], from?, to })`
  - 返回：`{ translations: string[], detectedLang?: string }`
  - 契约要求：`translations.length` 应与输入 `texts.length` 保持一致。
- `lookupTerm(ctx, { term, context?, targetLang? })`
  - 返回：
    ```json
    {
      "term": "serendipity",
      "phonetic": "/ˌserənˈdɪpəti/",
      "summary": "意外发现珍奇事物的运气",
      "definitions": [
        { "pos": "n.", "meaning": "机缘巧合", "example": "It was pure serendipity." }
      ],
      "extraMarkdown": "补充词源或搭配说明"
    }
    ```

### 3.8 `assistant_tool`（v2.2 新增）

- `listTools(ctx, {})`
  - 返回：
    ```json
    {
      "tools": [
        {
          "name": "tool_name",
          "description": "简洁清晰的工具说明",
          "parametersSchema": { "type": "object", "properties": {}, "required": [] }
        }
      ]
    }
    ```
- `callTool(ctx, { name, arguments })`
  - 返回：`{ content: string, markdown?: string, data?: any }`

### 3.9 `hook`（v2.2 新增）

- `transformContent(ctx, { item })`
  - 返回：`{ item }`（返回变换后的内容对象）
- `onEvent(ctx, { event, data })`
  - `event` 取值受 `manifest.hookEvents` 白名单限制：`"onArticleIngest"`、`"onHighlightCreated"`、`"onArticleRead"`、`"onBookImported"`。
  - 返回：`{ ok: boolean, summary?: string }`

---

## 4. 沙箱运行时 SDK（`globalThis.sip` 与 `ctx`）

### 4.1 回调上下文 `ctx`

每次调用钩子时，宿主注入以下上下文：

```json
{
  "pluginId": "my-plugin",
  "version": "1.0.0",
  "protocolVersion": "2.2",
  "settings": { "...": "..." },
  "userDir": "/path/to/user/picked/dir or null"
}
```

### 4.2 `sip.http`

- `sip.http.fetch({ url, method?, headers?, body?, responseType?: "text" | "base64" })`
  - 同步返回：`{ ok, status, url, headers, body, bodyBase64? }`
  - 遵循系统代理配置，强制校验 `permissions.domains` 与 `permissions.localNetwork`（含每一次重定向跳点，最多 5 跳）。
  - 单次执行最多 **16 次** HTTP 调用；单响应体积上限 **16 MB**；连接超时 **8 秒**、总超时 **20 秒**。
  - 当 `responseType: "base64"` 时，返回二进制响应的 Base64 编码字符串字段 `bodyBase64`。

### 4.3 `sip.html`（v2.2 新增，基于 `dom_query`）

- `sip.html.select(html, cssSelector)` → `[{ text, html, attrs }]`
  - 使用 Rust 原生 `dom_query` 解析 HTML 并匹配 CSS 选择器。
  - 单次最多返回 **500 条**匹配结果，避免内存膨胀。

### 4.4 `sip.xml`（v2.2 新增，基于 `roxmltree`）

- `sip.xml.parse(xml)` → `{ tag, attrs, text, children }`
  - 使用 Rust 原生 `roxmltree` 安全解析 XML（如 OPDS、Atom、`ComicInfo.xml`），不执行外部实体。
  - 安全上限：最大嵌套深度 **32**、最大节点数 **5000**。

### 4.5 `sip.fs`（受限路径沙箱）

仅在 `permissions.fs === "user-picked-dir"` 且用户已通过系统选择器授权目录时可用，严禁绝对路径、`..` 遍历或符号链接逃逸：

- `sip.fs.writeText(relPath, content)` → `boolean`
- `sip.fs.readText(relPath)` → `string`
- `sip.fs.exists(relPath)` → `boolean`
- `sip.fs.mkdir(relPath)` → `boolean`
- `sip.fs.listDir(relPath)` → `string[]`

### 4.6 `sip.kv`

按 `pluginId` 隔离的持久化键值存储（`sip plugin test` 时使用内存隔离实现）：

- `sip.kv.get(key)` → `string | null`
- `sip.kv.set(key, value)` → `void`
- `sip.kv.delete(key)` → `void`

### 4.7 `sip.log`

所有日志输出均会自动将 `permissions.secrets` 及 `kind: "secret"` 设置值脱敏为 `***`，单次执行最多保留 **80 条**：

- `sip.log.info(msg)`
- `sip.log.warn(msg)`
- `sip.log.error(msg)`

### 4.8 `sip.utils`

- `sip.utils.slugify(str)` → `string`
- `sip.utils.sha256(str)` → 小写十六进制 SHA-256 字符串
- `sip.utils.hmacSha256(key, data)` → 小写十六进制 HMAC-SHA256 字符串（v2.2 新增）
- `sip.utils.base64Encode(str)` → `string`
- `sip.utils.base64Decode(str)` → `string`

---

## 5. 票据化图片代理与本地 `.cbz` 协议

### 5.1 远程图片代理：`/plugin-asset`（同时适用于 `catalog` 与 `comic`）

第三方书库与漫画站点普遍依赖 `Referer` / `Cookie` / `Authorization` / `User-Agent` 等防盗链或认证请求头，且封面图常托管在独立 CDN 域名。为了避免把敏感头或任意远程代理能力暴露给前端渲染层：

1. 插件在 `catalogList` / `catalogSearch` / `catalogDetail` / `catalogAction` 与 `comicBrowse` / `comicSearch` / `comicDetail` / `comicChapterPages` 返回原始 `coverUrl`、`hero.coverUrl`、`gallery`、`pages[].url` 与可选 `defaultHeaders` / `coverHeaders` / `pages[].headers`。
2. **重要域名规则**：宿主会严格校验每个图片 URL 是否命中 `manifest.json` 的 `permissions.domains`（且为完整 `http(s)://` 地址）。未在白名单内的图片地址会被安全拦截并置为 `null`，同时在运行日志与 `sip plugin test` 输出中打印 `[warn]` 诊断提示（按域名去重）。
3. Rust 宿主登记短时票据（绑定目标 URL、域名白名单校验结果与请求头），将对外 URL 统一重写为：
   ```text
   GET /plugin-asset?ticket=<ticket>&token=<tok>
   ```
4. 宿主在返回前端前**剥离原始 `headers`、`coverHeaders` 与 `defaultHeaders`**，确保前端永远不接触插件请求头。
5. 代理响应落地于 **`plugin-comic-cache/`** 目录，采用 **200 MB LRU 缓存** 自动淘汰。

### 5.2 本地 `.cbz` 规范与端点：`/cbz-page`

本地 `.cbz` 为标准 ZIP 归档：

- 仅索引常见图片格式（忽略大小写）：`.jpg`、`.jpeg`、`.png`、`.webp`、`.gif`、`.avif`。
- 页面按文件名**自然排序**（`page2.jpg` 排在 `page10.jpg` 之前）。
- 可选根目录元数据文件 `ComicInfo.xml`，宿主识别以下字段：
  - `Title` / `Series`：作品标题与系列名
  - `Writer`：作者
  - `Manga=YesAndRightToLeft` → 阅读方向推导为 `"rtl"`
  - `Format=Webtoon` → 阅读方向推导为 `"webtoon"`
- 渲染层通过回环端点按页随机流式读取：
  ```text
  GET /cbz-page/<bookId>/<index>?token=<tok>
  ```

---

## 6. 结构化错误码约定

当插件需要向宿主和界面明确传达可恢复错误时，请在 `main.js` 中抛出带标准前缀的 `Error`：

```js
throw new Error("NOT_CONFIGURED: 请先在插件设置中填写 API Key");
throw new Error("AUTH_EXPIRED: 登录凭据已过期，请更新 Cookie 或 Token");
throw new Error("RATE_LIMITED: 上游接口限流，请稍后再试");
throw new Error("UPSTREAM_ERROR: 数据源响应异常（HTTP 502）");
```

| 前缀 | 含义 | 宿主推荐交互 |
| --- | --- | --- |
| `NOT_CONFIGURED:` | 缺少必要设置项或授权目录 | 引导用户打开该插件设置页 |
| `AUTH_EXPIRED:` | API Key / Token / Cookie 失效或 401/403 | 提示更新密钥或重新授权 |
| `RATE_LIMITED:` | 上游 429 或配额耗尽 | 退避重试并提示稍候 |
| `UPSTREAM_ERROR:` | 上游 5xx、网络异常或参数/结构异常 | 就近展示错误摘要，支持重试 |

---

## 7. 安全模型、安全模式与沙箱限额

- **安全模式（Safe Mode）**：桌面端默认开启，用户显式确认风险提示后才允许启用第三方社区插件。
- **静态安全扫描**：`sip plugin validate` 与安装流程共同拦截以下禁用模式：
  - `eval()`、`new Function`、`import()`、`require()`、`process.`、`child_process`
- **固定版本与完整性校验**：社区市场 `manifestUrl` 与 `scriptUrl` 必须使用 `https://`，严禁指向浮动分支（`main` / `master` / `HEAD`），必须指向固定 Git Tag 或 Commit 并核验 `sha256`。
- **SSRF 与路径隔离**：
  - 未声明 `localNetwork: true` 时拦截所有回环与私有内网地址。
  - 文件系统权限默认关闭，即使开启 `user-picked-dir` 也会对最深已存在祖先执行 `canonicalize`，彻底阻断软链接逃逸。
- **Boa 沙箱资源上限**：
  - 循环迭代上限：`500,000`
  - 递归深度上限：`128`
  - 单次执行 HTTP 调用上限：`16`
  - 单次 HTTP 响应体积上限：`16 MB`
  - HTTP 连接/总超时：`8s` / `20s`，最大重定向 `5` 跳
  - 日志条数上限：`80`（自动脱敏 `secrets`）
  - `sip.html.select` 最大返回节点：`500`
  - `sip.xml.parse` 最大深度 / 节点数：`32` / `5000`
- **Origin / Token 防护**：`/plugin-asset` 与 `/cbz-page` 均受回环会话 `token` 与 `Host`/`Origin` 守卫保护。

---

## 8. Agent 创作与「用 AI 魔改」工作流

### 8.1 从零创建并测试（`sip` CLI）

```bash
# 0. 让 Agent 读取官方开发技能说明
sip plugin skill

# 1. 初始化脚手架（支持全部 9 种能力）
sip plugin init my-plugin --kind comic

# 2. 静态校验 manifest、权限与禁用 API，输出 SHA-256
sip plugin validate ./my-plugin

# 3. 在真实 Boa 沙箱运行并执行契约校验（加 --offline 可禁用外网）
sip plugin test ./my-plugin --action comicBrowse --config '{}'
sip plugin test ./my-plugin --action comicDetail
sip plugin test ./my-plugin --action comicChapterPages

# 4. 安装到本机 Sip 桌面端体验（首次在干净数据目录加 --consent）
sip plugin install ./my-plugin

# 5. 生成社区索引条目与 sip:// 一键安装链接
sip plugin pack ./my-plugin --repo <owner>/<repo> --tag v1.0.0

# 6. 发起社区市场收录 PR（加 --dry-run 可先预览）
sip plugin publish ./my-plugin --repo <owner>/<repo> --tag v1.0.0 --dry-run
```

`sip plugin test` 会针对 v2.2 动作自动执行轻量级契约校验（例如校验 `comicBrowse.items`、`comicDetail.chapters`、`comicChapterPages.pages`、`translateBatch.translations`、`lookupTerm.{term,summary}`、`listTools.tools`、`callTool.content`、`transformContent.item`、`onEvent.ok`），在 JSON 输出中附带 `contractOk` / `contractErrors` / `contractWarnings`。

### 8.2 「用 AI 魔改」已有插件

1. 在 Sip 插件管理页选择已安装插件，点击「用 AI 魔改」（或直接定位到插件本地目录）。
2. 将当前插件目录路径、`manifest.json`、目标改动需求与 `sip plugin skill` 一并交给 Agent。
3. Agent 在本地副本修改 `main.js` / `manifest.json` 后，依次运行 `sip plugin validate` → `sip plugin test --action <action>`（验证真实沙箱行为与契约断言通过）→ `sip plugin install <dir>` 覆盖本地试装。
4. 如需回馈社区，请 fork 或推送至自有仓库并打固定 Tag，再通过 `sip plugin pack` / `sip plugin publish` 提交。

---

## 9. 版本演进与兼容性保证

- **双字段版本机制**：
  - `schemaVersion: 2`：表示 Manifest 基础骨架版本，保障旧客户端能够反序列化并展示基本元数据。
  - `protocolVersion: "2.2"`：表示插件依赖的扩展能力协议版本，供宿主做能力提示与版本门控（可配合 `minSipVersion`）。
- **增量演进原则**：v2.2 不重命名、不移除任何 v2 既有字段、钩子或 SDK 方法；未声明新字段的 v2 插件默认保持原有行为。
- **社区索引条目（`registryEntry`）**：`sip plugin pack` 会将 `protocolVersion`、`minSipVersion`、`fundingUrl`、`hookEvents`（若存在）透传至索引条目，供市场与客户端安装前展示。
- **移动端预留**：声明 `mobileCompatible: true` 的纯网络插件可被导出至跨端同步快照（仅含元数据、固定链接、`sha256` 与非敏感设置项），不包含本地路径与明文密钥。

## 插件图标

在 manifest.json 顶层声明可选字符串 `icon`。例如 `"icon": "sip:observatory"` 或 `"icon": "lucide:headphones@denim"`。从 [图标目录](../plugins-marketplace/icons.json) 选择。仅 Lucide 可接一个 `@` 和 [背景名](../plugins-marketplace/icon-styles.json)，省略背景时用 cobalt。禁止外链、路径和自定义 SVG。

插画名以 `sip:` 开头。例如播放器用 `sip:headphones`，播客用 `sip:podcast`。图集按名称查找，清单不记录坐标。执行 `sip plugin skill` 获取本版名单。确认图形与用途匹配后，在明暗背景检查小尺寸。用 `sip plugin validate` 校验清单，核对 `sip plugin pack` 输出的 `registryEntry.icon`。用户可在插件设置保存个人图标。设置键 `_sipIcon` 只影响自己的展示，清空即恢复清单选择。不要在 settingsSchema 占用该键。
