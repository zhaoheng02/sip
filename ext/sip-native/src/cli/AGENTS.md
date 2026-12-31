# ext/sip-native/src/cli/
> L2 | Parent: ../../AGENTS.md

mod.rs: 从独立 CLI 或 Mac 宿主接收参数。帮助中隐藏代理值。先处理快速命令，再打开独立的无窗口状态。退出前回收预热代理。
cmd/: 注册并执行命令。复用原生检索、转写、学习和导出服务。
resolver.rs: 统一解析标准输入、本机文件、网址和内容编号。多项匹配时保留候选。
content.rs: 先读取原文与字幕，再补入已有精读和笔记。MCP 请求原文时跳过译文轨。按首、中、尾构造引用片段。
exit.rs: 将代理退出、取消、输入和网络错误映射为命令行退出码。
output.rs: 区分人读、JSON、JSONL 与静默输出。隔离进度和结果。

[PROTOCOL]: Update this header on change, then check AGENTS.md
