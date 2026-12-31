//! [INPUT]: sip-native 的 cli 特性。
//! [OUTPUT]: 将命令行交给 run_cli。
//! [POS]: 未安装桌面应用时的独立 Cargo 入口。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
fn main() {
    sip_native::run_cli()
}
