# Obsidian 导出器（sip-plugin/v2 官方参考插件）

将 Sip 中的文章、金句和读书笔记直接导出为结构清晰的 Markdown 文件（支持 YAML Frontmatter），兼容 Obsidian、Logseq 与任意本地笔记库。

## 权限说明

- 零网络请求（`domains: []`）。
- 仅在用户通过系统文件夹选择器授权的单个目录内读写，禁止越界路径和软链接逃逸。
- 无需任何 API Key 或账号登录。
