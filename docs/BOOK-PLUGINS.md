# Sip 外部书库插件与 OPDS 1.2 接入指南

提交公版书库搜索时，Sip 默认查询古腾堡和 Fireside Folio。目录和文件由原站提供。可在「书库与插件」停用或移除 Fireside Folio，已下载的书仍在本机。请按所在地的许可范围使用作品。

输入中文时，Sip 先从本机别名和简繁字表选择各站的检索词。已启用的书库会收到检索词。只有点击「AI 补搜原名」才会将关键词发给伴读模型。补搜只追加候选。模型不挑版本，也不下载书。

同一古腾堡书号的镜像只列一次。同名、同作者、同语言的版本折叠在一起。点版本数可查看来源、语种和格式。选中某一版下载失败后，可重试或手动换版。

从「添加公共书库」可一键添加英文 Wikisource、Unglue.it、textos.info、Wolne Lektury 和 The Anarchist Library。无搜索接口时只筛选已取回的目录页。Unglue.it 采用 EPUB 子目录。

命令行用 `sip books search 傲慢与偏见 --source public`。MCP 用 `sip_discover_web`，指定 `platform=books` 和 `book_source=public`。这两个入口只联搜古腾堡和已启用的匿名 Fireside。用返回的 `editions` 中的 `source` 和 `id` 指定下载版本。私有 OPDS 账号不参与。

还可自行扩展以下两类书源。

1. **OPDS 1.2 标准书库**：无需写代码，直接添加任意公开公版书库或 NAS/Docker 自建书库。
2. **外部命令行插件（`sip-book-plugin/v1`）**：只需一份几十行的 JSON 清单，即可把任意支持 JSON 输出的命令行书库工具接入「发现好书」。

---

## 一、OPDS 1.2 书库（推荐日常读者）

OPDS 1.2 是电子书阅读器通用的开放目录标准（Atom XML）。打开 Sip 的 **「发现好书」→「书库与插件」→「OPDS 1.2 书库」** 即可添加。

### 常见公开与自建书库

| 名称 | 示例地址 | 认证与配置说明 |
| --- | --- | --- |
| **Project Gutenberg（公版书库）** | `https://www.gutenberg.org/ebooks/search.opds/` | 已内置，无需重复添加 |
| **Fireside Folio** | `https://firesidefolio.com/opds/catalog` | 默认启用，可移除后再添加 |
| **Standard Ebooks（精排公版）** | `https://standardebooks.org/feeds/opds` | 按官方要求填写会员邮箱。Sip 使用自己的客户端标识 |
| **Calibre 内容服务器（本机）** | `http://127.0.0.1:8080/opds` | 在 Calibre 桌面端点击「连接/共享 → 启动内容服务器」 |
| **Calibre-Web（NAS / Docker）** | `http://127.0.0.1:8083/opds` | 将 `127.0.0.1` 替换为 NAS 局域网 IP；若开启鉴权需填账号密码 |
| **Kavita（NAS 书库）** | `http://127.0.0.1:5000/api/opds/YOUR_API_KEY` | 在 Kavita 账号设置页复制专属 OPDS 订阅地址 |
| **Komga（NAS 书库）** | `http://127.0.0.1:25600/opds/v1.2/catalog` | 填写 Komga 登录邮箱与密码 |

> 提示：OPDS 根目录通常是「导航目录」（返回多个子分类），测试时只要返回 HTTP 200 且包含有效 Atom 目录即视为连通。

---

## 二、30 秒用 AI 生成一个 Sip 插件清单

如果你找到一个好用的开源命令行书库工具（支持搜索输出 JSON、下载输出文件路径），把下面这段提示词连同工具的 GitHub 地址或 `--help` 输出发给任意大模型，即可直接生成合法的 `.sip-book-plugin.json`：

```text
请帮我把下面这个命令行书库工具封装成 Sip 的 sip-book-plugin/v1 插件清单 JSON。

要求：
1. 输出纯 JSON，字段严格遵循以下结构：
   - schemaVersion: 1
   - id: 小写字母/数字/连字符/下划线（2~48 位）
   - name, version, description, homepage, author, license
   - kind: "cli-json"
   - runtime: { binaryName, detectInPath, githubRelease?: { repo, tag: "latest", checksumsAsset, binaryPathInArchive, assets: { "darwin-arm64", "darwin-x86_64", "windows-x86_64", "windows-arm64", "linux-x86_64", "linux-arm64" } } }
     （资产名支持 {tag}、{version} 和 * 通配符）
   - auth?: { checkArgs, loginTerminalCommand（禁止 ; | ` $( 换行）, loginHint, quotaFields?: { used, limit, remaining, accountName, accountEmail } }
   - commands:
     - versionArgs?: string[]
     - search: { args（支持 {query} {limit} {page} {format}）, optionalFlags?: { format: [...] }, itemsPath, pagePath?, totalPagesPath?, fields: { id, title, authors?, year?, language?, format?, size?, coverUrl?, publisher?, description? } }
     - download: { args（支持 {id} {dir}）, pathField, sizeField? }
2. 只调用工具自身的 JSON 子命令，不要拼接 shell。
3. 目标工具信息如下：
[在这里粘贴工具的 GitHub 仓库链接或命令行帮助文档]
```

---

## 三、`sip-book-plugin/v1` 字段规范

### 顶层字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `schemaVersion` | 是 | 固定为 `1` |
| `id` | 是 | 唯一标识，匹配 `^[a-z0-9][a-z0-9_-]{1,47}$` |
| `name` | 是 | 在界面与搜索结果中显示的插件名称 |
| `version` | 是 | 清单版本号（如 `1.0.0`） |
| `kind` | 是 | 固定为 `"cli-json"` |
| `description` | 否 | 一句话说明插件用途与数据来源 |
| `homepage` | 否 | 上游项目地址 |
| `author` / `license` | 否 | 作者与开源协议 |
| `runtime` | 是 | 可执行程序探测与自动下载配置 |
| `auth` | 否 | 可选的登录状态探测与终端登录引导 |
| `commands` | 是 | 搜索与下载命令模板及 JSON 字段映射 |

### `runtime`

- `binaryName`：可执行文件名（不允许包含 `/`、`\` 或 `..`）。
- `detectInPath`：为 `true` 时，预检阶段会先检查本机是否已安装该命令并允许直接复用。macOS 从访达或 Dock 启动的应用只继承系统 `PATH`，因此 Sip 在 `PATH` 之后还会查找 `~/.local/bin`、`~/bin`、`~/.cargo/bin`、`~/go/bin`、`/opt/homebrew/bin` 和 `/usr/local/bin`。在 macOS / Unix 上执行插件时，子进程 `PATH` 也会补齐这些目录以及插件程序所在目录，以便使用 `#!/usr/bin/env` 的脚本类插件正常运行。
- 用命令行或 MCP 安装、停用插件后，「发现好书」下一次检索即会读取新的插件列表，无需重启。
- `githubRelease`（可选）：
  - `repo`：`owner/repo` 格式。
  - `tag`：`"latest"` 或指定 tag。
  - `checksumsAsset`：强烈建议填写（如 `"checksums.txt"`），安装前会强制校验下载包的 **SHA-256**，校验失败直接中止安装。
  - `assets`：按平台键映射资产文件名模板（`darwin-arm64`、`darwin-x86_64`、`windows-x86_64`、`windows-arm64`、`linux-x86_64`、`linux-arm64`），支持 `{tag}`（完整 tag）、`{version}`（去除开头 `v`）和 `*` 通配符。
  - `binaryPathInArchive`：压缩包内可执行文件路径提示。

### `commands` 占位符

Sip 直接以参数数组启动子进程，**不经过 shell 解释**，杜绝命令注入：

- `commands.search.args`：`{query}`、`{limit}`、`{page}`、`{format}`。
- `commands.download.args`：`{id}`、`{dir}`（Sip 每次创建的临时隔离目录）。
- JSON 路径映射支持点号访问，例如 `"data.items"`、`"meta.total_pages"`；`authors` 同时兼容字符串和字符串数组。

---

## 四、合法最小示例（本地测试用）

保存为 `demo.sip-book-plugin.json`，即可在 Sip 的「选择清单…」中导入体验：

```json
{
  "schemaVersion": 1,
  "id": "local-demo-catalog",
  "name": "本地示例书库",
  "version": "1.0.0",
  "description": "演示 sip-book-plugin/v1 协议的最小合法插件清单。",
  "homepage": "https://github.com/joeseesun/sip",
  "author": "Example",
  "license": "MIT",
  "kind": "cli-json",
  "runtime": {
    "binaryName": "demo-book-cli",
    "detectInPath": true
  },
  "commands": {
    "versionArgs": ["--version"],
    "search": {
      "args": ["search", "{query}", "--json", "--limit", "{limit}", "--page", "{page}"],
      "itemsPath": "books",
      "pagePath": "page",
      "totalPagesPath": "total_pages",
      "fields": {
        "id": "id",
        "title": "title",
        "authors": "authors",
        "year": "year",
        "format": "format",
        "size": "size",
        "coverUrl": "cover"
      }
    },
    "download": {
      "args": ["download", "{id}", "--dir", "{dir}", "--json"],
      "pathField": "path"
    }
  }
}
```

命令行工具只需保证：
- `demo-book-cli search "关键词" --json --limit 20 --page 1` 返回：
  `{"books":[{"id":"1","title":"示例书籍","authors":["作者"],"format":"epub"}],"page":1,"total_pages":1}`
- `demo-book-cli download "1" --dir "/tmp/xxx" --json` 把文件写入 `/tmp/xxx/` 并返回：
  `{"path":"/tmp/xxx/demo.epub"}`

---

## 五、分发给他人一键安装

1. 将 `<name>.sip-book-plugin.json` 托管到任意公开的 HTTPS 地址（如独立 GitHub 仓库的 Raw 链接）。
2. 生成一键安装链接（把 `manifest` 参数做 URL 编码）：

```text
sip://install-book-plugin?manifest=https%3A%2F%2Fraw.githubusercontent.com%2F<user>%2F<repo>%2Fmain%2F<name>.sip-book-plugin.json
```

3. 用户复制该链接后打开 Sip 的「发现好书」，顶部横幅会自动检测并提示「预检安装」，或粘贴到「书库与插件」输入框中预检。

---

## 六、安全机制说明

- **显式确认**：安装前必须展示插件来源仓库、平台安装包与校验状态，需用户主动勾选确认。
- **SHA-256 强制校验**：只要清单声明了 `checksumsAsset`，哈希不匹配会立即中止安装。
- **零 Shell 注入**：搜索、状态检查与下载统一以参数数组直接调用可执行文件；`loginTerminalCommand` 拒绝 `;`、`|`、`` ` ``、`$(` 与换行符。
- **隔离下载目录**：插件只能把下载文件写入 `<sip_data_dir>/plugin-downloads/<job>/`，导入书架后立即清理临时目录，拒绝越界路径。
- **密码隔离**：Sip 永远不采集、不保存第三方插件的账号密码；需要登录时由用户在系统终端自行完成。
