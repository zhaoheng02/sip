//! [INPUT]: 命令行参数和同目录的 Sip。解析符号链接后拒绝自指。
//! [OUTPUT]: 用 exec 交给 Sip 执行。保留管道、信号与退出码。
//! [POS]: macOS 整包的轻量入口。独立用 rustc 编译，不链接后端。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use std::{
    env, fs, io,
    os::unix::{fs::MetadataExt, process::CommandExt},
    process::Command,
};

fn main() -> io::Result<()> {
    let launcher = env::current_exe()?.canonicalize()?;
    let app = launcher.with_file_name("Sip");
    // 大小写不敏感的磁盘上，单独复制为 sip 后，Sip 会指回启动器。
    let own = fs::metadata(launcher)?;
    let target = fs::metadata(&app)?;
    if own.dev() == target.dev() && own.ino() == target.ino() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "sip-cli cannot launch itself. Link to sip-cli inside Sip.app.",
        ));
    }
    let mut command = Command::new(app);
    let mut args = env::args_os().skip(1).peekable();
    // 转写子进程与独立命令行沿用同一入口。
    if !args.peek().is_some_and(|arg| arg == "--asr-worker") {
        command.arg("--sip-cli");
    }
    // 替换当前进程。脚本和 MCP 继续读写原有管道。
    Err(command.args(args).exec())
}
