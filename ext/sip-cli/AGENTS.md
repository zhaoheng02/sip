# ext/sip-cli/
> L2 | Parent: ../../AGENTS.md

Cargo.toml: 独立命令行开启 sip-native 的 cli 特性。packaged 测试自己模拟宿主。
Cargo.lock: 固定独立命令行的依赖。
launcher.rs: Mac 应用内的轻量启动器。解析符号链接后用 exec 运行同目录的 Sip。直接分派转写子进程。按设备号和文件号拒绝自指。
src/main.rs: 调用 sip_native::run_cli。独立运行时无需 Sip.app。
tests/packaged.rs: 比较两个入口的输出和退出码。验证代理脱敏、启动器自指、独立书库、转写分派、MCP 工具名、读写边界与分页。
tests/agent_exit.rs: 运行真实的命令行与模拟代理。核对进程退出与临时目录清理。

共享命令的实现见 [sip-native/src/cli](../sip-native/src/cli/AGENTS.md)。

[PROTOCOL]: Update this header on change, then check AGENTS.md
