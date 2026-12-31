---
name: sip-plugin-dev
description: 开发、测试、打包并提交 Sip（细品）桌面端社区插件（sip-plugin/v2.2，兼容 v2）。支持 exporter、catalog、feed、importer、sync、comic、translator、assistant_tool 与 hook 九种无 UI 沙箱插件。
---

# Sip 插件开发与提交指南（Agent-First · `sip-plugin/v2.2`）

你正在为用户开发或魔改一个 **Sip（细品）社区插件（`sip-plugin/v2.2`）**。用户可能是零基础小白，请全程自主完成代码编写、校验、真实沙箱契约测试、本地试装与打包发布指引，只在需要用户提供 Token/仓库地址或确认风险时再简短提问。

完整协议规范见仓库内 `docs/PLUGIN-PROTOCOL.md`。

## 选择图标

先读用户在创作工坊选择的 `icon`，原样写入 `manifest.json` 顶层。没有指定时按用途选一个。插画用 `sip:observatory` 等，线性图标用 `lucide:book-open` 等。只用 `sip plugin skill` 末尾的名称（源码见 `plugins-marketplace/icons.json`）。不要写 URL、文件路径、SVG 或表情。用 `sip plugin validate` 校验，核对 `pack` 的 `registryEntry.icon` 与清单一致。

Lucide 的完整示例为 `"icon": "lucide:book-open@cobalt"`。只给 Lucide 添加一个 `@背景名`。从下方风格表（源码 `plugins-marketplace/icon-styles.json`）的键中取值。若用户要求随机方案，固定符号，抽取六个不重复的背景供比较。确认后固化完整字符串，运行时不随机。原创插画自带背景。

用户未指定图标时，先在 153 枚 `sip:` 插画里按用途找最贴切的物件。例如播客用 `sip:podcast`、听书用 `sip:headphones`、自动化用 `sip:bot`、云端下载用 `sip:cloud-download`。阅读、媒体、工具、生活四组插画自带构图与颜色，直接使用完整名称。需要自选背景时再比较 Lucide 方案。只使用末尾实际列出的名称。说明选择理由。

1. 用一句话说清插件最常做的事，选一个能直接联想到它的物件。论文检索可用天文台，书签整理可用书签，推送可用纸飞机。
2. 对照同类插件避免撞图。先定轮廓，再比较背景。如果选 Lucide，保留图形，比较六种不同的明度、色相和纹样。
3. 在浅底和深底分别查看 64、32、18 像素预览。淘汰小尺寸时轮廓粘连、线条消失和反差不足的方案。说明实际检查的尺寸和未验证项。
4. 将最易辨认的方案写入清单。不得替换用户已确认的图形或背景。此选择只影响插件，不修改 Sip 应用图标。

## 核心原则

1. **零 UI 代码**：插件只写纯数据逻辑（`main.js`）+ `manifest.json` 的 `settingsSchema`，Sip 会自动渲染原生设置表单、按钮、进度与就近反馈。
   - `settingsSchema[].kind` 支持：`string`、`url`、`number`、`textarea`、`secret`、`directory`、`boolean`、`select`、`multi-select`（v2.2）、`tags`（v2.2）。
   - 支持可选 `dynamicOptionsAction` 动态拉取选项列表。
2. **最小权限沙箱**：
   - `permissions.domains`：只声明插件真正需要的精确域名（例如 `["api.notion.com"]`）。只有接入任意自建地址时才可填 `["*"]`。
   - `permissions.localNetwork`：仅当需要访问局域网 NAS / 本机服务时设为 `true`。
   - `permissions.fs`：仅 `"none"` 或 `"user-picked-dir"`（用户通过系统选择器亲选的单个目录，严禁越界或软链接逃逸）。
   - `permissions.secrets`：所有 Token / 密码必须声明为 `kind: "secret"` 的设置项并列入 `permissions.secrets`，禁止硬编码。
3. **v2.2 Manifest 可选字段**（保持 `schemaVersion: 2`）：
   - `protocolVersion`: 新插件建议声明 `"2.2"`。
   - `minSipVersion`: 最低客户端版本（可选）。
   - `fundingUrl`: 赞助链接（仅允许 `https://`）。
   - `hookEvents`: 仅 `hook` 插件使用，白名单为 `["onArticleIngest", "onHighlightCreated", "onArticleRead", "onBookImported"]`。
4. **结构化错误码**：需要向宿主传达可恢复错误时，抛出以下标准前缀：
   - `new Error("NOT_CONFIGURED: ...")`
   - `new Error("AUTH_EXPIRED: ...")`
   - `new Error("RATE_LIMITED: ...")`
   - `new Error("UPSTREAM_ERROR: ...")`
5. **禁止危险 API**：严禁使用 `eval()`、`new Function()`、`import()`、`require()`、`process.`、`child_process`。
6. **合规与责任边界**：仅开发合法、不绕过付费墙、不侵权的插件。提交到社区市场时必须由提交者本人通过 GitHub PR 或自动收录接口签署作者责任声明。

## 沙箱宿主 API（`globalThis.sip` 与 `ctx`）

`ctx` 结构：`{ pluginId, version, protocolVersion: "2.2", settings, userDir }`

- `sip.http.fetch({ url, method?, headers?, body?, responseType?: "text" | "base64" })` → `{ ok, status, url, headers, body, bodyBase64? }`
  - 同步返回，支持系统代理、域名白名单、重定向跳点校验（≤ 5 跳）、单次最多 16 次请求、16 MB 上限。
- `sip.html.select(html, cssSelector)` → `[{ text, html, attrs }]`（基于 `dom_query`，最多返回 500 条）
- `sip.xml.parse(xml)` → `{ tag, attrs, text, children }`（基于 `roxmltree`，最大深度 32 / 节点数 5000）
- `sip.fs.writeText(relPath, content)` / `readText(relPath)` / `exists(relPath)` / `mkdir(relPath)` / `listDir(relPath)`
  - 仅在 `permissions.fs === "user-picked-dir"` 且用户已授权目录后可用。
- `sip.kv.get(key)` / `sip.kv.set(key, value)` / `sip.kv.delete(key)`
  - 按 `pluginId` 隔离的持久化键值存储（测试时为内存隔离）。
- `sip.log.info(msg)` / `warn(msg)` / `error(msg)`
  - 执行日志（宿主自动脱敏所有 Secret，最多 80 条）。
- `sip.utils.slugify(str)` / `sha256(str)` / `hmacSha256(key, data)` / `base64Encode(str)` / `base64Decode(str)`

## 必须导出的钩子（挂载到 `globalThis.plugin` 或 `module.exports`）

- 通用：`testConnection(ctx)` → `{ ok: true, message: "..." }`
- `exporter`：`exportItem(ctx, item)`、`exportBatch(ctx, { items })`
  - `item` 字段：`{ kind, id, title, url, author, tags, quoteOrig, quoteZh, note, markdown, highlights }`
- `catalog`：`catalogList(ctx, { path?, cursor?, filters?, sort? })`、`catalogSearch(ctx, { query, page?, cursor?, filters?, sort? })`、`catalogDetail?(ctx, { id, item })`、`catalogAction?(ctx, { actionId, itemId?, item?, path?, payload? })`、`catalogResolveDownload(ctx, { id, name?, format?, variantId? })`
  - 页面级声明式字段：`{ path, title?, subtitle?, layout?, view?, searchPlaceholder?, tabs?, hero?, notice?, sections?, pageActions?, filters?, sortOptions?, breadcrumbs?: [{ label, path }], items: [...], hasMore?, nextCursor? }`。
  - `CatalogItem` 富化字段：`id`、`name`（或 `title`）、`isFolder`、`coverUrl`、`gallery`、`subtitle`、`summary`、`reason`、`language`、`badge`、`rating`、`tags`、`year`、`format`/`formats`、`variants`、`publishedAt`、`stats`、`webUrl`、`itemCount`、`meta: [{ label, value }]`、`actions`、`actionLabel`、`detailNotice`。
  - 宿主自动把 `catalog` 与 `comic` 的 `coverUrl`、`hero.coverUrl`、`gallery`、`sections[].items[].coverUrl` 重写为票据化代理 `/plugin-asset?ticket=...&token=...`（200 MB LRU 缓存于 `plugin-comic-cache/`）并剥离原始请求头。
- `feed`：`feedFetchItems(ctx, { cursor?, limit? })` → `{ feedTitle?, groupName?, siteUrl?, avatarUrl?, items: [{ id, title, url, author?, summary?, html?, markdown?, image?, audioUrl?, videoUrl?, tags?, publishedAt? }], nextCursor? }`
  - Sip 会自动创建/维护虚拟订阅源 `sip-plugin://<pluginId>`，接入「全部订阅」和定时/手动刷新，并按确定性 `id` 去重入库。
- `importer`：`importBatch(ctx, { cursor?, limit? })` → `{ feedTitle?, groupName?, articles: [...], highlights: [...], nextCursor?, hasMore }`
  - Sip 按确定性 ID 与 `externalId` 幂等写入文章、收藏和知识本划线，自动保存游标实现增量同步。
- `sync`：`syncPush(ctx, payload)`、`syncPull(ctx, payload)`
- `comic`（v2.2）：
  - `comicBrowse(ctx, { page?, category?, sort?, filters? })` → `{ items, hasMore?, nextCursor?, defaultHeaders? }`
  - `comicSearch(ctx, { query, page?, filters? })` → `{ items, hasMore?, nextCursor?, defaultHeaders? }`
  - `comicDetail(ctx, { seriesId })` → `{ id, title, altTitles?, coverUrl?, description?, authors?, tags?, status?, readingDirection?: "webtoon"|"rtl"|"ltr", chapters: [{ id, title, number?, volume?, language?, publishedAt? }] }`
  - `comicChapterPages(ctx, { seriesId, chapterId })` → `{ chapterId, readingDirection?, defaultHeaders?, pages: [{ index, url, headers?, width?, height? }] }`
  - 宿主自动把 `coverUrl` 与 `pages[].url` 重写为票据化代理 `/plugin-asset?ticket=...&token=...`（200 MB LRU 缓存于 `plugin-comic-cache/`）并剥离原始请求头。
- `translator`（v2.2）：
  - `translateBatch(ctx, { texts, from?, to })` → `{ translations, detectedLang? }`
  - `lookupTerm(ctx, { term, context?, targetLang? })` → `{ term, phonetic?, summary, definitions?: [{ pos?, meaning, example? }], extraMarkdown? }`
- `assistant_tool`（v2.2）：
  - `listTools(ctx, {})` → `{ tools: [{ name, description, parametersSchema? }] }`
  - `callTool(ctx, { name, arguments })` → `{ content, markdown?, data? }`
- `hook`（v2.2）：
  - `transformContent(ctx, { item })` → `{ item }`
  - `onEvent(ctx, { event, data })` → `{ ok, summary? }`

## 优秀插件设计指南（Agent Design Playbook）

写一个「能跑」的插件很容易，写一个让用户觉得像 Sip 原生内建一样的插件，请遵守以下设计准则：

### 1. 先选对能力槽位与组合
- **浏览/搜索/导入书库、网盘、论文库、资料馆** → `catalog`
- **定时抓文章/更新流（无 RSS 站点）** → `feed`
- **把外部收藏/划线增量导入 Sip** → `importer`
- **把文章/划线/读书笔记导出到第三方** → `exporter`
- **漫画/绘本分话阅读 + 本地 CBZ** → `comic`
- **自定义翻译/术语查词** → `translator`
- **给学习助理加自定义工具** → `assistant_tool`
- **入库加工与事件自动化** → `hook`
- 同一插件可以在 `capabilities` 中按需组合多个能力（例如 `["catalog", "feed"]` 或 `["exporter", "hook"]`），但只申请最小必需权限。

### 2. 把 `catalog` 做成高度灵活、原生质感的工作台
不要只吐一个光秃秃的 `{ items: [...] }`！请善用以下声明式能力：

1. **在 `manifest.json` 声明默认外观（`catalog` 字段）**，并在页面返回中用 `view` 按需覆盖：
   - `layout` / `defaultLayout`：
     - `"bookshelf"`（书架/封面墙）：最适合电子书、杂志、Z-Library、Calibre 等有竖版封面的书库；
     - `"grid"`（封面卡片）：兼顾封面、评分、作者与简介，适合图书、播客、专题；
     - `"list"`（编辑列表）：适合论文、文档、高密度文本检索；
     - `"gallery"`（宽图画廊）：适合摄影、设计、视频、横向配图内容。
   - `coverAspect`：`"book"` | `"portrait"` | `"square"` | `"landscape"` | `"auto"`
   - `coverFit`：`"cover"` | `"contain"`
   - `cardStyle`：`"side-cover"`（左封右文，适合书） | `"top-cover"`（上图下文，适合横图） | `"compact"`
   - `searchPlaceholder`：**务必改成贴合业务的提示**（如 `"搜索书名、作者、ISBN…"`，不要留通用的论文占位语）。
   - `primaryActionLabel`：自定义主操作按钮文字（如 `"加入书架"`）。
   - `showUnimportedFilter` / `showLayoutSwitcher`：按需控制筛选和布局切换按钮。
2. **用顶层结构组织「首页 / 总览」**：
   - `tabs: [{ id, label, path, badge? }]`：固定顶部快捷分类条（如 `总览 / 推荐 / 热门 / 收藏 / 下载历史`）。
   - `hero: { title, subtitle, badge?, coverUrl?, stats?: [{ label, value }], action?: { label, path?, webUrl?, actionId?, payload? } }`：首页焦点横幅或账号/额度概览卡。
   - `notice: { tone?: "info"|"warning"|"success", text, actionLabel?, action?: "open-settings"|"refresh"|"open-url"|"catalog-action", actionId?, payload?, url? }`：非致命状态提示（如每日下载额度提醒、未登录引导、缓存说明）。
   - `sections: [{ id, title, subtitle?, viewAllPath?, viewAllLabel?, layout?: "row"|"bookshelf"|"grid"|"list", items }]`：在总览页渲染多条**横向滑动封面书架**（如「为你推荐」「当下热门」），让用户一打开就有逛书店的惊喜感！
   - `filters: [{ key, label, defaultValue?, options: [{ value, label }] }]` 与 `sortOptions: [{ value, label }]`：宿主渲染筛选/排序条并在点击后回传 `input.filters` 与 `input.sort`。
   - `pageActions: [{ id, label, actionId, payload?, variant? }]`：右上角自定义工具按钮（如「刷新缓存」「查看额度」）。
3. **让条目信息丰满且干净**：
   - `coverUrl`（封面）、`gallery`（详情页横向预览图数组，支持字符串或 `{ url, caption? }`）、`rating`（评分胶囊）、`badge`（角标）、`tags`、`publishedAt`、`stats`、`meta: [{ label, value }]`。
   - `variants: [{ id, label, format?, size? }]`：同一本书有 EPUB / PDF / MOBI 多格式时，让用户在详情面板直接选格式再导入，宿主把 `variantId` 和 `format` 传回 `catalogResolveDownload`。
   - `actions: [{ id?, label, webUrl?, copyText?, actionId?, payload? }]`：扩展详情面板按钮（如「搜同作者」「复制引用」「查看原站」）。

### 3. 两大高阶交互钩子（彻底告别 N+1 预拉）
- **`catalogDetail(ctx, { id, item })`（按需懒加载单条详情）**：
  - 用户点击某本书/某一条目打开右侧详情面板时，宿主才调用 `catalogDetail`。
  - 返回需要补充/覆盖的字段（如 `summary`、`meta`、`gallery`、`variants`、`actions`、`detailNotice`），宿主会自动与列表项合并并缓存。
  - **最佳实践**：列表页只返基础信息 + `coverUrl` 保证秒开，重接口（完整简介、多版本文件、截图）放到 `catalogDetail` 按需拉取，既快又省 HTTP 配额！
- **`catalogAction(ctx, { actionId, itemId?, item?, path?, payload? })`（自定义按钮回调）**：
  - 可返回任意组合：`{ ok, message?, toast?, refresh?, navigatePath?, searchQuery?, openUrl?, copyText?, patchItem?, notice?, hero? }`。
  - 例：用户点「搜同作者」返回 `{ ok: true, searchQuery: author }`；点「刷新缓存」清理 `sip.kv` 返回 `{ ok: true, message: "已刷新", refresh: true }`；点「收藏」返回 `{ ok: true, patchItem: { id, badge: "已收藏" } }`。

### 4. 封面图与防盗链避坑铁律（最容易踩坑！）
1. `catalog` 和 `comic` 返回的所有 `coverUrl`、`hero.coverUrl`、`gallery`、`sections[].items[].coverUrl` 都会经宿主 `/plugin-asset` 票据代理并缓存。
2. **图片 CDN 域名必须写入 `manifest.json` 的 `permissions.domains`**！主站 API 和封面图 CDN 往往是不同域名，漏写会被宿主安全拦截置空并输出 `[warn]`。
3. 必须返回完整 `http(s)://` 绝对 URL（禁止返回相对路径 `/cover/1.jpg`）。
4. 需要 Basic 认证、`Referer`、`Cookie` 或 `User-Agent` 防盗链头时，放到顶层 `defaultHeaders` 或单条 `coverHeaders`；宿主代为请求，并在返回前端前自动剥离敏感头。
5. 开发完成务必运行 `sip plugin test` 检查目标 `catalogList` / `catalogSearch` / `catalogDetail` 输出中是否出现图片域名拦截警告！

### 5. 工程与个性化最佳实践
- **把偏好交给用户**：用 `settingsSchema` 暴露 `defaultView`（`bookshelf`/`grid`/`list`）、`preferredLanguage`、`showOverviewShelves` 等实用个性化项，配合 `select` / `multi-select` / `tags` / `boolean` / `secret`。
- **清洗脏数据**：解码 HTML/XML 实体（如 `&#34;`、`&#x27;`、`&amp;`、`&nbsp;`），剥离简介里残留的 HTML 标签。
- **善用 `sip.kv` 缓存**：单次沙箱执行最多 16 次 HTTP 请求，对推荐/热门等高频目录做短时 TTL 缓存，既防超限又让切换秒开。
- **严格同步 ES5 风格 Boa JS**：沙箱不支持 `async/await`、`Promise`、`fetch` 或 Node API，所有网络请求一律同步调用 `sip.http.fetch`。
- **优雅降级**：非关键子请求失败时返回空数组或 `notice` 提醒，不要让单个接口抖动弄崩整个总览页。

## 本地 `.cbz` 归档规范（参考）

本地 `.cbz` 为 ZIP 压缩包，内含自然排序图片（`.jpg/.jpeg/.png/.webp/.gif/.avif`）与可选 `ComicInfo.xml`（识别 `Title`、`Series`、`Writer`、`Manga=YesAndRightToLeft` -> `rtl`、`Format=Webtoon` -> `webtoon`）。宿主通过 `GET /cbz-page/<bookId>/<index>?token=<tok>` 按页流式读取。

## 标准端到端命令流（使用本机 `sip` CLI）

```bash
# 1. 初始化脚手架
# 可选 --kind: exporter | catalog | feed | importer | sync | comic | translator | assistant_tool | hook
sip plugin init my-plugin --kind comic

# 2. 静态校验 manifest、权限与安全扫描
sip plugin validate ./my-plugin

# 3. 在真实 Sip Rust Boa 沙箱中试跑并自动执行 v2.2 契约断言（加 --offline 禁用外网）
sip plugin test ./my-plugin --action comicBrowse --config '{}'
sip plugin test ./my-plugin --action comicDetail
sip plugin test ./my-plugin --action comicChapterPages

# 4. 本地试装到用户的 Sip 桌面端立即体验
sip plugin install ./my-plugin

# 5. 计算 SHA-256 并生成社区索引条目 + sip:// 一键安装链接
sip plugin pack ./my-plugin --repo <owner>/<repo> --tag v1.0.0

# 6. 提交到社区市场（方式 A：自动化收录接口，推送固定 Tag 后分钟级上线）
curl -X POST https://sip-plugins.qiaomu.ai/api/submissions \
  -H "Content-Type: application/json" \
  -d '{"manifestUrl":"https://raw.githubusercontent.com/<owner>/<repo>/<tag>/manifest.json","repository":"https://github.com/<owner>/<repo>","liabilityAccepted":true}'

# 或方式 B：生成 GitHub PR 提交流程（加 --dry-run 可先预览）
sip plugin publish ./my-plugin --repo <owner>/<repo> --tag v1.0.0 --dry-run
```

## 交付给用户时的汇报规范

完成后用大白话简短说明：
1. 插件放在哪个目录、有哪些配置项、声明了哪些权限；
2. `sip plugin validate` 与 `sip plugin test`（含契约校验）的真实结果；
3. 如果需要上架社区市场，引导用户建一个公开 GitHub 仓库打固定 Tag 后提 PR 或提交收录接口（提醒法律与合规责任由提交者自行承担）。
