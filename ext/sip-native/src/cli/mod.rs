/**
 * [INPUT]: crate::APP_VERSION 提供命令行版本。clap::Parser, crate::state::{set_headless_cli_mode, SipState}, subcast_core::agents, cmd::Commands
 * [OUTPUT]: 帮助只展示代理变量名。Shared CLI entry point with instant completions, headless SipState boot, Ctrl+C cancel, warm agent cleanup and semantic exit codes
 * [POS]: Headless commands for packaged Sip and the standalone sip-cli binary
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
mod cmd;
mod content;
mod exit;
mod output;
mod resolver;

use clap::{CommandFactory, Parser};
use cmd::Commands;
use exit::{CliError, CANCELLED};
use output::{Mode, Out};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Parser)]
#[command(
    name = "sip",
    bin_name = "sip",
    version = crate::APP_VERSION,
    about = "Sip (细品) CLI — lightning-fast retrieval, acquisition, and grounded AI processing across podcasts, video, RSS, social, web, books & highlights",
    long_about = None
)]
pub struct Cli {
    /// Output machine-readable JSON on stdout
    #[arg(long, global = true, conflicts_with = "jsonl")]
    pub json: bool,

    /// Stream progress events on stderr and result on stdout as JSON Lines
    #[arg(long, global = true, conflicts_with = "json")]
    pub jsonl: bool,

    /// Suppress non-essential stdout/stderr output
    #[arg(short, long, global = true)]
    pub quiet: bool,

    /// Never prompt for confirmation
    #[arg(long, global = true)]
    pub no_input: bool,

    /// Override Sip data directory (defaults to ~/Library/Application Support/ai.qiaomu.sip)
    #[arg(long, env = "SIP_DATA_DIR", global = true)]
    pub data_dir: Option<PathBuf>,

    /// Override HTTP/SOCKS proxy URL (or empty string for direct)
    #[arg(long, env = "SIP_PROXY", hide_env_values = true, global = true)]
    pub proxy: Option<String>,

    /// Enable OS Keychain reads for API keys
    #[arg(long, env = "SIP_USE_KEYCHAIN", global = true)]
    pub use_keychain: bool,

    #[command(subcommand)]
    pub command: Commands,
}

/// Run before NSH creates a window. Even help and completions must exit here.
pub(super) fn run(args: impl Iterator<Item = std::ffi::OsString>) -> ! {
    let argv = std::iter::once(std::ffi::OsString::from("sip")).chain(args);
    let cli = match Cli::try_parse_from(argv) {
        Ok(c) => c,
        Err(err) => {
            let code = if err.use_stderr() { exit::USAGE } else { exit::OK };
            let _ = err.print();
            std::process::exit(code);
        }
    };

    // Instant completion & skill generation without touching DBs
    match &cli.command {
        Commands::Completions { shell } => {
            let mut cmd = Cli::command();
            clap_complete::generate(*shell, &mut cmd, "sip", &mut std::io::stdout());
            std::process::exit(exit::OK);
        }
        Commands::Skill { format } => {
            cmd::ops::print_skill_doc(format);
            std::process::exit(exit::OK);
        }
        Commands::Plugin { command } => {
            let mode = if cli.quiet {
                Mode::Quiet
            } else if cli.jsonl {
                Mode::Jsonl
            } else if cli.json {
                Mode::Json
            } else {
                Mode::Human
            };
            let out = Out { mode };
            if let Some(res) = cmd::plugin::try_run_instant(command, out) {
                match res {
                    Ok(()) => std::process::exit(exit::OK),
                    Err(err) => {
                        let ce = CliError::from_anyhow(err);
                        out.print_error(ce.code, ce.kind, &ce.message);
                        std::process::exit(ce.code);
                    }
                }
            }
        }
        _ => {}
    }

    let mode = if cli.quiet {
        Mode::Quiet
    } else if cli.jsonl {
        Mode::Jsonl
    } else if cli.json {
        Mode::Json
    } else {
        Mode::Human
    };
    let out = Out { mode };

    if let Some(ref dir) = cli.data_dir {
        // SAFETY: Called once on main thread before SipState/Tokio initialization.
        unsafe {
            std::env::set_var("SIP_DATA_DIR", dir);
        }
    }
    if let Some(ref proxy) = cli.proxy {
        let _ = subcast_core::net::set_proxy(proxy);
    }
    if cli.use_keychain {
        // SAFETY: Called once on main thread before SipState/Tokio initialization.
        unsafe {
            std::env::set_var("SIP_USE_KEYCHAIN", "1");
        }
    }

    // Never bind MCP port 41937, loopback book server, or Obsidian watcher in CLI mode
    crate::state::set_headless_cli_mode(true);

    let state = match crate::state::SipState::global() {
        Ok(s) => s,
        Err(err) => {
            let ce = CliError::from_anyhow(err);
            out.print_error(ce.code, ce.kind, &ce.message);
            std::process::exit(ce.code);
        }
    };

    let rt = &state.rt;
    let cancelled = Arc::new(AtomicBool::new(false));
    {
        let flag = Arc::clone(&cancelled);
        let sc = Arc::clone(&state.subcast);
        rt.spawn(async move {
            if tokio::signal::ctrl_c().await.is_ok() {
                flag.store(true, Ordering::SeqCst);
                sc.cancel_all();
            }
        });
    }

    let res = rt.block_on(cmd::dispatch(cli.command, &state, out));
    // process::exit skips destructors. Close the process-wide agent pool on
    // success, errors and cancellation while the runtime can still reap children.
    rt.block_on(subcast_core::agents::shutdown_pool(
        std::time::Duration::from_secs(2),
    ));
    if cancelled.load(Ordering::SeqCst) {
        let ce = CliError::cancelled();
        out.print_error(ce.code, ce.kind, &ce.message);
        std::process::exit(CANCELLED);
    }
    match res {
        Ok(()) => std::process::exit(exit::OK),
        Err(err) => {
            out.print_error(err.code, err.kind, &err.message);
            std::process::exit(err.code);
        }
    }
}
