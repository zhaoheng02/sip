# ext/sip-native/src/cli/cmd/
> L2 | Parent: ../AGENTS.md

plugin.rs: skill 输出图标与风格。init 按能力预选图标。pack 保留清单选择。
mod.rs: 用 clap 注册子命令。把解析后的参数、状态和输出模式交给各模块。
do_cmd.rs: 先按中英文命令规则分派。无法确定时请求模型规划。
export.rs: 导出电子书、字幕、划线、词汇与订阅文件。复用 Kindle 与 Anki 接口。
fetch.rs: 抓取单篇内容，批量剪藏和订阅预览。提供订阅与订阅包命令。
hub.rs: 按作品列出古腾堡与 Fireside 版本。汇集多来源研究、简报与探索结果。复用书架和导出链路。
manage.rs: 更新节目和文章状态、标签、笔记。按推荐条件选文。
ops.rs: 将命令接到能力、诊断、RPC 与 MCP。工具名与权限来自统一注册表。标准输入只读协议。按需分页正文。
pipe.rs: 在抓取、转写、总结、翻译、制卡与导出之间传递同一内容。
process.rs: 解析目标后执行问答、翻译、转写与制卡。支持流式输出。
search.rs: 并行检索平台与本地资料。处理分类、排序和结果订阅。

[PROTOCOL]: Update this header on change, then check AGENTS.md
