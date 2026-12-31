# Sip 桌面端社区插件市场（`sip-plugin/v2.2`）

> 完整协议规范、Manifest Schema、沙箱 SDK、票据化代理与本地 `.cbz` 说明请参阅：[PLUGIN-PROTOCOL.md](PLUGIN-PROTOCOL.md)。

## 设计理念

1. **Agent 优先、零 UI 负担**：插件只编写纯数据逻辑（`main.js`）并声明 `settingsSchema`，Sip 原生界面统一渲染设置表单（含 `multi-select`、`tags` 与 `dynamicOptionsAction`）、文件选择器、加载状态与就近反馈。
2. **Obsidian 式去中心化社区 + 责任隔离**：
   - 客户端默认开启**安全模式**，只有用户主动确认风险后才启用社区插件。
   - 社区索引目录只存元数据、固定 Tag/Commit 链接与 `sha256`，不托管第三方代码、不中转流量。
   - 提交者通过自有 GitHub 仓库与 PR 承担代码和合规责任，配合公开下架通道。
3. **安全隔离与资源可控**：
   - 漫画远程图片通过票据化回环代理 `/plugin-asset` 转发并剥离原始请求头，落地于 `plugin-comic-cache/`（200 MB LRU 缓存）。
   - 本地 `.cbz` 归档支持 `ComicInfo.xml` 元数据并经 `/cbz-page/<bookId>/<index>?token=<tok>` 按页流式读取。
4. **移动端兼容预留**：插件可在 `manifest.json` 声明 `mobileCompatible: true`，未来移动端可通过同步仅复用兼容的纯网络/声明式插件元数据与非敏感配置。

## 9 大能力槽位

| 槽位 | 说明 | 代表场景 |
| --- | --- | --- |
| `exporter` | 单条/批量导出 | Notion、Obsidian、Flomo、飞书、Anki、Webhook |
| `catalog` | 目录与网盘浏览器 | OpenList/AList、OPDS 1.2、私有书库、网盘（支持富化 `CatalogItem` 与游标分页） |
| `feed` | 自定义内容源 | 无 RSS 站点、专栏、私人收藏夹 |
| `importer` | 增量导入文章与划线 | Raindrop、Cubox、Readwise、Telegram 收藏 |
| `sync` | 增量同步 | 外部知识库双向同步 |
| `comic` | 漫画浏览、搜索与章节阅读 | 合法漫画源接入（`comicBrowse` / `comicSearch` / `comicDetail` / `comicChapterPages`） |
| `translator` | 批量翻译与术语查词 | 自定义翻译/词典服务（`translateBatch` / `lookupTerm`） |
| `assistant_tool` | 学习助理工具扩展 | 按需调用的外部查询与整理工具（`listTools` / `callTool`） |
| `hook` | 入库改写与事件响应 | `transformContent` 与白名单 `hookEvents` 通知（`onEvent`） |

## v2.2 关键新增能力

- **Manifest 新增可选字段**：`protocolVersion`（`"2.2"`）、`minSipVersion`、`fundingUrl`（仅 HTTPS）、`hookEvents`。
- **表单控件扩展**：`settingsSchema[].kind` 新增 `"multi-select"` 与 `"tags"`，支持可选 `dynamicOptionsAction`。
- **沙箱 SDK 扩展**：
  - `sip.http.fetch` 新增 `responseType: "base64"`（返回 `bodyBase64`）与代理感知。
  - `sip.html.select(html, cssSelector)`（基于 `dom_query`，最多 500 条）。
  - `sip.xml.parse(xml)`（基于 `roxmltree`，深度 ≤ 32 / 节点 ≤ 5000）。
  - `sip.utils.hmacSha256(key, data)`（小写十六进制 HMAC-SHA256）。
  - `ctx.protocolVersion === "2.2"`。
- **结构化错误码**：约定抛出 `NOT_CONFIGURED:`、`AUTH_EXPIRED:`、`RATE_LIMITED:`、`UPSTREAM_ERROR:` 前缀以便宿主就近引导恢复。
- **CLI 脚手架与契约测试**：`sip plugin init --kind` 已覆盖全部 9 种能力，`sip plugin test` 内置 v2.2 形状断言与预设 fixture。

## 小白 3 步用 Agent 写插件 / 魔改插件

1. 打开 Sip「社区插件市场」->「AI 写插件」（或对已有插件点击「用 AI 魔改」）。
2. 选择场景或写一句话需求，点击「一键复制发给我的 Agent」。
3. Agent 自动执行 `sip plugin skill -> init -> validate -> test -> install -> pack -> publish`。

## 相关目录

- `docs/PLUGIN-PROTOCOL.md`：`sip-plugin/v2.2` 完整协议规范与 Schema 参考
- `plugins-marketplace/official-plugins/`：内置官方参考插件（Notion、Obsidian、OpenList/OPDS）
- `plugins-marketplace/registry/`：社区索引 JSON、责任政策、PR 模板与 CI 校验脚本
- `plugins-marketplace/worker/`：Cloudflare Worker + D1 统计与 CDN 缓存代理
- `plugins-marketplace/web/index.html`：独立静态网页市场
- `plugins-marketplace/skills/sip-plugin-dev/SKILL.md`：Agent Skill
