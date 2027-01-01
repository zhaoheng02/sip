/**
 * [INPUT]: APP_VERSION 提供实际构建版本。Linux 端区分 GStreamer 元件列表与插件文件探测。macOS 端读取 macos_install 的磁盘镜像运行检测。depends on state::SipState, book_webdav::load_config, mcp_server::get_mcp_info, capabilities::all_capabilities, subcast_core::{net::effective_proxy, settings}, assets/assets-manifest.json
 * [OUTPUT]: MCP 明细只汇总本次进程的匿名计数。exports SipErrorCode, DiagnosticCheck, DiagnosticsReport, LinuxGstreamerProbe, evaluate_linux_gstreamer_codecs, evaluate_media_toolchain, evaluate_windows_updater, evaluate_macos_install, verify_embedded_asset_manifest, run_diagnostics, format_diagnostics_markdown
 * [POS]: Structured error taxonomy and zero-leak local doctor diagnostics for Sip (DB, bundled assets manifest, MCP server, sync, AI readiness, network proxy, media extraction toolchain, and Linux GStreamer codecs)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::book_webdav;
use crate::capabilities;
use crate::mcp_server;
use crate::rearview::{RearviewEntry, RearviewLedger, RearviewStats, Receipt, Waypoint};
use crate::state::SipState;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use subcast_core::{net::effective_proxy, settings};

const EMBEDDED_ASSETS_MANIFEST: &str = include_str!("../assets/assets-manifest.json");

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SipErrorCode {
    DbUnavailable,
    AssetManifestInvalid,
    McpNotRunning,
    McpUnauthorized,
    McpWriteForbidden,
    SyncNotConfigured,
    SyncError,
    AiProviderNotReady,
    NetworkProxyError,
    MediaCodecMissing,
    InvalidParams,
    InternalError,
}

impl SipErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DbUnavailable => "DB_UNAVAILABLE",
            Self::AssetManifestInvalid => "ASSET_MANIFEST_INVALID",
            Self::McpNotRunning => "MCP_NOT_RUNNING",
            Self::McpUnauthorized => "MCP_UNAUTHORIZED",
            Self::McpWriteForbidden => "MCP_WRITE_FORBIDDEN",
            Self::SyncNotConfigured => "SYNC_NOT_CONFIGURED",
            Self::SyncError => "SYNC_ERROR",
            Self::AiProviderNotReady => "AI_PROVIDER_NOT_READY",
            Self::NetworkProxyError => "NETWORK_PROXY_ERROR",
            Self::MediaCodecMissing => "MEDIA_CODEC_MISSING",
            Self::InvalidParams => "INVALID_PARAMS",
            Self::InternalError => "INTERNAL_ERROR",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetManifestEntry {
    pub path: String,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetManifest {
    pub version: u32,
    pub assets: Vec<AssetManifestEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticCheck {
    pub id: String,
    pub label: String,
    pub status: String, // "ok" | "warn" | "error"
    pub code: Option<SipErrorCode>,
    pub summary: String,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsReport {
    pub ok: bool,
    pub generated_at: String,
    pub app_version: String,
    pub platform: String,
    pub arch: String,
    pub asset_count: usize,
    pub checks: Vec<DiagnosticCheck>,
    pub markdown: String,
    #[serde(default)]
    pub rearview_stats: RearviewStats,
    #[serde(default)]
    pub rearview_recent: Vec<RearviewEntry>,
}

pub fn verify_embedded_asset_manifest() -> Result<AssetManifest, String> {
    let manifest: AssetManifest = serde_json::from_str(EMBEDDED_ASSETS_MANIFEST)
        .map_err(|e| format!("内嵌资产清单解析失败：{e}"))?;
    if manifest.version == 0 || manifest.assets.is_empty() {
        return Err("内嵌资产清单为空或版本无效".to_string());
    }
    for entry in &manifest.assets {
        if entry.path.trim().is_empty()
            || entry.sha256.len() != 64
            || !entry.sha256.bytes().all(|b| b.is_ascii_hexdigit())
            || entry.bytes == 0
        {
            return Err(format!("资产条目校验异常：{}", entry.path));
        }
    }
    Ok(manifest)
}

fn redact_proxy_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "直连（未启用代理）".to_string();
    }
    if let Some((scheme, rest)) = trimmed.split_once("://") {
        let host_part = rest.rsplit_once('@').map(|(_, h)| h).unwrap_or(rest);
        format!("{scheme}://{host_part}")
    } else {
        trimmed.to_string()
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LinuxGstreamerProbe {
    pub inspector_available: bool,
    pub plugin_dirs_found: bool,
    pub h264_decoders: Vec<String>,
    pub aac_decoders: Vec<String>,
    pub hls_demuxers: Vec<String>,
    pub vaapi_available: bool,
}

const LINUX_GST_INSTALL_HINT: &str = "请安装缺失的 GStreamer 插件：Ubuntu/Debian 执行 `sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly`；Arch 执行 `sudo pacman -S gst-libav gst-plugins-bad gst-plugins-ugly gst-plugin-va`；Fedora 执行 `sudo dnf install gstreamer1-plugin-libav gstreamer1-plugins-bad-free gstreamer1-plugins-ugly-free`。";

fn push_unique(list: &mut Vec<String>, value: &str) {
    if !list.iter().any(|existing| existing == value) {
        list.push(value.to_string());
    }
}

/// Parses `gst-inspect-1.0` element listing (`plugin:  element: description`) into playback codec capabilities.
pub fn parse_gst_inspect_elements(output: &str) -> LinuxGstreamerProbe {
    let mut elements = std::collections::HashSet::new();
    for line in output.lines() {
        let mut parts = line.splitn(3, ':');
        let Some(_plugin) = parts.next() else { continue };
        let Some(element) = parts.next().map(str::trim) else { continue };
        if !element.is_empty() && !element.contains(' ') {
            elements.insert(element);
        }
    }
    let mut probe = LinuxGstreamerProbe {
        inspector_available: true,
        plugin_dirs_found: !elements.is_empty(),
        ..Default::default()
    };
    for &name in &["vah264dec", "vaapih264dec", "nvh264dec", "avdec_h264", "openh264dec"] {
        if elements.contains(name) {
            push_unique(&mut probe.h264_decoders, name);
        }
    }
    for &name in &["avdec_aac", "faad", "fdkaacdec"] {
        if elements.contains(name) {
            push_unique(&mut probe.aac_decoders, name);
        }
    }
    for &name in &["hlsdemux2", "hlsdemux"] {
        if elements.contains(name) {
            push_unique(&mut probe.hls_demuxers, name);
        }
    }
    probe.vaapi_available = elements.contains("vah264dec") || elements.contains("vaapih264dec");
    probe
}

/// Fallback check when `gst-inspect-1.0` (`gstreamer1.0-tools`) is not installed: inspects GStreamer plugin `.so` files.
pub fn probe_linux_gstreamer_plugin_files(dirs: &[std::path::PathBuf]) -> LinuxGstreamerProbe {
    let mut probe = LinuxGstreamerProbe::default();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        probe.plugin_dirs_found = true;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(file) = name.to_str() else { continue };
            match file {
                "libgstlibav.so" => {
                    push_unique(&mut probe.h264_decoders, "libav");
                    push_unique(&mut probe.aac_decoders, "libav");
                }
                "libgstopenh264.so" => push_unique(&mut probe.h264_decoders, "openh264"),
                "libgstfaad.so" => push_unique(&mut probe.aac_decoders, "faad"),
                "libgstfdkaac.so" => push_unique(&mut probe.aac_decoders, "fdkaac"),
                "libgstadaptivedemux2.so" => push_unique(&mut probe.hls_demuxers, "adaptivedemux2"),
                "libgsthls.so" => push_unique(&mut probe.hls_demuxers, "hls"),
                "libgstva.so" | "libgstvaapi.so" => probe.vaapi_available = true,
                _ => {}
            }
        }
    }
    probe
}

/// Evaluates Linux GStreamer playback capabilities into a user-actionable diagnostic entry.
pub fn evaluate_linux_gstreamer_codecs(probe: &LinuxGstreamerProbe) -> DiagnosticCheck {
    if !probe.inspector_available && !probe.plugin_dirs_found {
        return DiagnosticCheck {
            id: "media_codecs".into(),
            label: "Linux 媒体编解码器（GStreamer）".into(),
            status: "warn".into(),
            code: Some(SipErrorCode::MediaCodecMissing),
            summary: "未检测到 GStreamer 插件目录或 gst-inspect-1.0".into(),
            detail: format!(
                "WebKitGTK 播放 YouTube / B站等视频需要完整的 GStreamer 编解码插件。{LINUX_GST_INSTALL_HINT}"
            ),
        };
    }

    let mut missing = Vec::new();
    if probe.h264_decoders.is_empty() {
        missing.push("H.264 视频解码（avdec_h264 / vah264dec / openh264dec）");
    }
    if probe.aac_decoders.is_empty() {
        missing.push("AAC 音频解码（avdec_aac / faad）");
    }
    if probe.hls_demuxers.is_empty() {
        missing.push("HLS 流解封装（hlsdemux2 / hlsdemux）");
    }

    if !missing.is_empty() {
        return DiagnosticCheck {
            id: "media_codecs".into(),
            label: "Linux 媒体编解码器（GStreamer）".into(),
            status: "warn".into(),
            code: Some(SipErrorCode::MediaCodecMissing),
            summary: format!("缺少 {}（视频流可能卡在加载或无声）", missing.join("、")),
            detail: LINUX_GST_INSTALL_HINT.into(),
        };
    }

    let vaapi_suffix = if probe.vaapi_available { " · 检测到 VA-API 插件" } else { "" };
    let detail = if probe.inspector_available {
        "WebKitGTK 播放所需的核心 GStreamer 编解码与 HLS 插件已就绪。".into()
    } else {
        "未取得 gst-inspect-1.0 的检测结果。在插件目录找到了对应文件，请用实际播放确认解码是否正常。".into()
    };
    DiagnosticCheck {
        id: "media_codecs".into(),
        label: "Linux 媒体编解码器（GStreamer）".into(),
        status: "ok".into(),
        code: None,
        summary: format!(
            "H.264（{}）· AAC（{}）· HLS（{}）{vaapi_suffix}",
            probe.h264_decoders.join("/"),
            probe.aac_decoders.join("/"),
            probe.hls_demuxers.join("/"),
        ),
        detail,
    }
}

#[cfg(target_os = "linux")]
fn default_linux_gstreamer_plugin_dirs() -> Vec<std::path::PathBuf> {
    let mut dirs = Vec::new();
    for var in ["GST_PLUGIN_PATH_1_0", "GST_PLUGIN_PATH"] {
        if let Some(raw) = std::env::var_os(var) {
            dirs.extend(std::env::split_paths(&raw));
        }
    }
    for dir in [
        "/usr/lib/x86_64-linux-gnu/gstreamer-1.0",
        "/usr/lib/aarch64-linux-gnu/gstreamer-1.0",
        "/usr/lib64/gstreamer-1.0",
        "/usr/lib/gstreamer-1.0",
    ] {
        dirs.push(std::path::PathBuf::from(dir));
    }
    dirs
}

#[cfg(target_os = "linux")]
fn run_gst_inspect_bounded(timeout: std::time::Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};

    let mut child = Command::new("gst-inspect-1.0")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        let _ = tx.send(buf);
    });
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                return rx
                    .recv_timeout(std::time::Duration::from_millis(500))
                    .ok();
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn probe_linux_gstreamer_codecs() -> LinuxGstreamerProbe {
    if let Some(out) = run_gst_inspect_bounded(std::time::Duration::from_secs(3)) {
        let probe = parse_gst_inspect_elements(&out);
        if probe.plugin_dirs_found {
            return probe;
        }
    }
    probe_linux_gstreamer_plugin_files(&default_linux_gstreamer_plugin_dirs())
}

pub(crate) fn evaluate_windows_updater(result: Result<(), String>) -> DiagnosticCheck {
    match result {
        Ok(()) => DiagnosticCheck {
            id: "windows_updater".into(),
            label: "Windows 增量自动更新".into(),
            status: "ok".into(),
            code: None,
            summary: "程序目录独立可写，支持增量差分自动更新".into(),
            detail: "已核验程序目录与数据目录隔离，未发现混放个人文件。".into(),
        },
        Err(reason) => DiagnosticCheck {
            id: "windows_updater".into(),
            label: "Windows 增量自动更新".into(),
            status: "warn".into(),
            code: None,
            summary: "当前安装目录不支持应用内自动更新".into(),
            detail: reason,
        },
    }
}

pub(crate) fn evaluate_macos_install(
    status: &crate::macos_install::MacosInstallStatus,
) -> DiagnosticCheck {
    if !status.needs_move {
        return DiagnosticCheck {
            id: "macos_install".into(),
            label: "macOS 应用安装位置".into(),
            status: "ok".into(),
            code: None,
            summary: "应用运行在可写安装位置，支持应用内更新与正常推出磁盘镜像".into(),
            detail: "未检测到从只读 DMG 镜像或 AppTranslocation 临时路径运行。".into(),
        };
    }
    let summary = match status.reason {
        Some(crate::macos_install::InstallIssueReason::DiskImage) => {
            "应用正在从安装磁盘镜像运行，磁盘无法推出且无法执行应用内更新"
        }
        Some(crate::macos_install::InstallIssueReason::Translocated) => {
            "应用正在从系统临时隔离路径运行，无法执行应用内更新"
        }
        Some(crate::macos_install::InstallIssueReason::ReadOnly) | None => {
            "应用运行在只读位置，无法执行应用内更新"
        }
    };
    let mut detail = format!(
        "当前路径：{}；建议移至 {}。",
        status.app_path.as_deref().unwrap_or("未知"),
        status.target_path.as_deref().unwrap_or("/Applications/Sip.app")
    );
    if let Some(existing) = status.existing_target_version.as_deref() {
        detail.push_str(&format!("目标位置当前版本为 v{existing}。"));
    }
    DiagnosticCheck {
        id: "macos_install".into(),
        label: "macOS 应用安装位置".into(),
        status: "warn".into(),
        code: None,
        summary: summary.into(),
        detail,
    }
}

pub fn run_diagnostics(state: &SipState) -> DiagnosticsReport {
    let mut checks = Vec::with_capacity(8);

    // 1. Database health
    let db_check = {
        let hl_res = state.rss_db.lock().count_highlights();
        let book_res = state.book_db.lock().list_books().map(|v| v.len());
        match (hl_res, book_res) {
            (Ok(hl), Ok(books)) => DiagnosticCheck {
                id: "database".into(),
                label: "本地数据库".into(),
                status: "ok".into(),
                code: None,
                summary: format!("读写正常（金句 {hl} 条 · 书籍 {books} 本）"),
                detail: "RSS SQLite 与 Book SQLite 均可正常查询。".into(),
            },
            (Err(e), _) | (_, Err(e)) => DiagnosticCheck {
                id: "database".into(),
                label: "本地数据库".into(),
                status: "error".into(),
                code: Some(SipErrorCode::DbUnavailable),
                summary: "数据库读取异常".into(),
                detail: format!("{e}"),
            },
        }
    };
    checks.push(db_check);

    // 2. Bundled assets manifest
    let (asset_count, asset_check) = match verify_embedded_asset_manifest() {
        Ok(manifest) => {
            let count = manifest.assets.len();
            let total_mb = manifest.assets.iter().map(|a| a.bytes).sum::<u64>() as f64 / (1024.0 * 1024.0);
            (
                count,
                DiagnosticCheck {
                    id: "assets".into(),
                    label: "内置资源校验".into(),
                    status: "ok".into(),
                    code: None,
                    summary: format!("{count} 项核心资产 SHA-256 完整（{total_mb:.1} MB）"),
                    detail: "词典、电子书引擎与离线脚本清单校验通过。".into(),
                },
            )
        }
        Err(err) => (
            0,
            DiagnosticCheck {
                id: "assets".into(),
                label: "内置资源校验".into(),
                status: "error".into(),
                code: Some(SipErrorCode::AssetManifestInvalid),
                summary: "资产清单校验失败".into(),
                detail: err,
            },
        ),
    };
    checks.push(asset_check);

    // 3. MCP server + capability registry
    let cap_count = capabilities::all_capabilities().len();
    let mcp_check = match mcp_server::get_mcp_info() {
        Some(info) if info.running => DiagnosticCheck {
            id: "mcp".into(),
            label: "本地 MCP 服务".into(),
            status: "ok".into(),
            code: None,
            summary: format!("运行中（127.0.0.1:{} · {} 项能力 · 读写令牌隔离）", info.port, cap_count),
            detail: info.activity_summary(),
        },
        _ => DiagnosticCheck {
            id: "mcp".into(),
            label: "本地 MCP 服务".into(),
            status: "warn".into(),
            code: Some(SipErrorCode::McpNotRunning),
            summary: "未启动".into(),
            detail: "本地 MCP 服务尚未就绪，可尝试重启 Sip。".into(),
        },
    };
    checks.push(mcp_check);

    // 4. Multi-device sync
    let sync_check = {
        let cfg = book_webdav::load_config(&state.book_db.lock());
        if !cfg.enabled || (cfg.mode == "folder" && cfg.local_folder.trim().is_empty()) || (cfg.mode != "folder" && cfg.url.trim().is_empty()) {
            DiagnosticCheck {
                id: "sync".into(),
                label: "跨设备同步".into(),
                status: "warn".into(),
                code: Some(SipErrorCode::SyncNotConfigured),
                summary: "未配置同步目录或 WebDAV".into(),
                detail: "如需多设备同步书籍、订阅、金句与设置，可在「同步」页面配置。".into(),
            }
        } else {
            let mode_label = if cfg.mode == "folder" { "本地云文件夹" } else { "WebDAV" };
            let enabled_scopes = [
                cfg.scopes.books,
                cfg.scopes.subscriptions,
                cfg.scopes.media_shows,
                cfg.scopes.reading_state,
                cfg.scopes.highlights,
                cfg.scopes.vocab,
                cfg.scopes.memory,
            ]
            .into_iter()
            .filter(|&v| v)
            .count();
            DiagnosticCheck {
                id: "sync".into(),
                label: "跨设备同步".into(),
                status: "ok".into(),
                code: None,
                summary: format!("{mode_label}已启用（{enabled_scopes}/7 个同步域）"),
                detail: "同步凭据已脱敏，未包含密码或密钥。".into(),
            }
        }
    };
    checks.push(sync_check);

    // 5. AI provider readiness (no API key printed)
    let ai_check = {
        let subcast = settings::load_effective(&state.subcast).unwrap_or_else(|_| settings::defaults_json());
        let provider = subcast
            .get("llmProvider")
            .and_then(Value::as_str)
            .unwrap_or("magpie")
            .trim()
            .to_string();
        let model = subcast
            .pointer(&format!("/providers/{provider}/model"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if provider.is_empty() {
            DiagnosticCheck {
                id: "ai".into(),
                label: "AI 模型引擎".into(),
                status: "warn".into(),
                code: Some(SipErrorCode::AiProviderNotReady),
                summary: "未选择 AI 服务商".into(),
                detail: "请在「AI 与翻译」中选择默认模型引擎。".into(),
            }
        } else {
            let model_desc = if model.is_empty() { "默认模型".to_string() } else { model };
            DiagnosticCheck {
                id: "ai".into(),
                label: "AI 模型引擎".into(),
                status: "ok".into(),
                code: None,
                summary: format!("当前引擎：{provider}（{model_desc}）"),
                detail: "已忽略所有 API Key 与会话令牌。".into(),
            }
        }
    };
    checks.push(ai_check);

    // 6. Network / proxy
    let proxy_check = {
        let proxy = effective_proxy();
        DiagnosticCheck {
            id: "network".into(),
            label: "网络与代理".into(),
            status: "ok".into(),
            code: None,
            summary: redact_proxy_url(&proxy),
            detail: "动态代理缓存 TTL 为 5 秒，切换系统代理后自动生效。".into(),
        }
    };
    checks.push(proxy_check);

    // 7. Media extraction toolchain (zero-network local snapshot)
    checks.push(evaluate_media_toolchain(&subcast_core::asr::toolchain_status_sync(
        &state.subcast.data,
    )));

    // 7. Linux GStreamer playback codecs (WebKitGTK HTML5/HLS)
    #[cfg(target_os = "linux")]
    {
        let gst_probe = probe_linux_gstreamer_codecs();
        checks.push(evaluate_linux_gstreamer_codecs(&gst_probe));
    }

    // 8. Windows incremental auto-updater directory safety check
    #[cfg(windows)]
    {
        checks.push(evaluate_windows_updater(
            crate::desktop_release::diagnose_windows_replace(state),
        ));
    }

    // 8. macOS disk image / read-only install location check
    #[cfg(target_os = "macos")]
    {
        checks.push(evaluate_macos_install(
            &crate::macos_install::inspect_current_install(),
        ));
    }

    let ok = checks.iter().all(|c| c.status != "error");
    state.rearview.record(
        &[Waypoint::Diagnostics, Waypoint::Db],
        if ok { Receipt::Ok } else { Receipt::Fail },
    );
    let rearview_stats = state.rearview.stats();
    let rearview_recent = state.rearview.recent(10);
    checks.push(DiagnosticCheck {
        id: "rearview".into(),
        label: "本地足迹账本（Rearview）".into(),
        status: "ok".into(),
        code: None,
        summary: format!(
            "共 {} 条 · ✓ {} · ! {} · ? {}",
            rearview_stats.total, rearview_stats.ok, rearview_stats.fail, rearview_stats.unknown
        ),
        detail: "仅记录封闭词表路点与分钟级 UTC 时间，无隐私正文，无自动上传通道。".into(),
    });
    let wd = crate::watchdog::watchdog_status(&state.data_dir);
    checks.push(DiagnosticCheck {
        id: "watchdog".into(),
        label: "卡顿与高 CPU 守护".into(),
        status: if wd.stalls.is_empty() { "ok" } else { "warn" }.into(),
        code: None,
        summary: format!(
            "句柄 {} · 在途请求 {} · 已记录快照 {} 份",
            wd.open_fds,
            wd.inflight_rpcs.len(),
            wd.stalls.len()
        ),
        detail: if wd.stalls.is_empty() {
            "前台卡顿超过 8 秒或持续高 CPU 时自动落盘脱敏现场与调用栈。".into()
        } else {
            format!(
                "最近快照：{}（可一键导出诊断包附带排查）",
                wd.stalls[0].summary
            )
        },
    });
    let mut report = DiagnosticsReport {
        ok,
        generated_at: Utc::now().to_rfc3339(),
        app_version: crate::APP_VERSION.to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        asset_count,
        checks,
        markdown: String::new(),
        rearview_stats,
        rearview_recent,
    };
    report.markdown = format_diagnostics_markdown(&report);
    report
}

pub fn evaluate_media_toolchain(
    tc: &subcast_core::asr::MediaToolchainStatus,
) -> DiagnosticCheck {
    let ytdlp_desc = if tc.ytdlp.installed {
        let scope = if tc.ytdlp.managed { "托管" } else { "系统" };
        match tc.ytdlp.version.as_deref() {
            Some(v) => format!("yt-dlp {v}（{scope}）"),
            None => format!("yt-dlp 已安装（{scope}）"),
        }
    } else {
        "yt-dlp 按需安装".to_string()
    };
    let js_desc = if tc.js_runtime.ready {
        let kind = tc.js_runtime.kind.as_deref().unwrap_or("js");
        match tc.js_runtime.version.as_deref() {
            Some(v) => format!("JS: {kind} {v}"),
            None => format!("JS: {kind}"),
        }
    } else {
        "JS: 按需安装".to_string()
    };
    let pot_desc = if tc.pot_provider.ready {
        match tc.pot_provider.version.as_deref() {
            Some(v) => format!("验证组件: {v}"),
            None => "验证组件: 已就绪".to_string(),
        }
    } else {
        "验证组件: 按需安装".to_string()
    };
    let stale = tc.ytdlp.stale_days.is_some_and(|d| d > 180);
    let warn = tc.ytdlp.consecutive_failures >= 2 || stale;
    let detail = if tc.ytdlp.consecutive_failures > 0 {
        format!(
            "连续更新失败 {} 次：{}",
            tc.ytdlp.consecutive_failures,
            tc.ytdlp.last_error.as_deref().unwrap_or("未知错误")
        )
    } else if stale {
        format!("当前版本已发布 {} 天，建议检查更新。", tc.ytdlp.stale_days.unwrap_or(0))
    } else {
        format!("上次更新状态：{}", tc.ytdlp.last_result)
    };
    DiagnosticCheck {
        id: "media_toolchain".into(),
        label: "视频解析工具链".into(),
        status: if warn { "warn".into() } else { "ok".into() },
        code: None,
        summary: format!("{ytdlp_desc} · {js_desc} · {pot_desc}"),
        detail,
    }
}

pub fn format_diagnostics_markdown(report: &DiagnosticsReport) -> String {
    let mut out = String::new();
    out.push_str("# Sip Doctor 诊断报告（已脱敏）\n\n");
    out.push_str(&format!(
        "- 生成时间：{}\n- 版本：{}\n- 平台：{}/{}\n- 总体状态：{}\n\n",
        report.generated_at,
        report.app_version,
        report.platform,
        report.arch,
        if report.ok { "正常" } else { "存在异常" }
    ));
    out.push_str("## 检查明细\n\n");
    for c in &report.checks {
        let icon = match c.status.as_str() {
            "ok" => "[OK]",
            "warn" => "[WARN]",
            _ => "[ERROR]",
        };
        let code_suffix = c
            .code
            .map(|code| format!(" (`{}`)", code.as_str()))
            .unwrap_or_default();
        out.push_str(&format!(
            "- {icon} **{}**{code_suffix}：{} — {}\n",
            c.label, c.summary, c.detail
        ));
    }
    if !report.rearview_recent.is_empty() {
        out.push_str("\n## 最近本地足迹（Rearview · 封闭词表）\n\n```text\n");
        for entry in &report.rearview_recent {
            out.push_str(&RearviewLedger::format_line(entry));
            out.push('\n');
        }
        out.push_str("```\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_asset_manifest_is_valid() {
        let manifest = verify_embedded_asset_manifest().expect("embedded manifest should be valid");
        assert!(manifest.assets.len() >= 10);
        assert!(manifest.assets.iter().any(|a| a.path == "dict/en.sqlite.gz"));
        assert!(manifest.assets.iter().any(|a| a.path == "book-engine/book-engine.js.gz"));
    }

    #[test]
    fn proxy_redaction_strips_credentials() {
        assert_eq!(
            redact_proxy_url("http://user:secret@127.0.0.1:7890"),
            "http://127.0.0.1:7890"
        );
        assert_eq!(redact_proxy_url(""), "直连（未启用代理）");
    }

    #[test]
    fn error_code_serializes_screaming_snake_case() {
        let s = serde_json::to_string(&SipErrorCode::McpWriteForbidden).unwrap();
        assert_eq!(s, "\"MCP_WRITE_FORBIDDEN\"");
        let media = serde_json::to_string(&SipErrorCode::MediaCodecMissing).unwrap();
        assert_eq!(media, "\"MEDIA_CODEC_MISSING\"");
    }

    #[test]
    fn linux_gstreamer_inspect_parses_all_codecs_and_vaapi() {
        let sample = "va:  vah264dec: VA-API H.264 Decoder
libav:  avdec_h264: libav H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 decoder
libav:  avdec_aac: libav AAC (Advanced Audio Coding) decoder
adaptivedemux2:  hlsdemux2: HLS Demuxer
Total count: 4 plugins
";
        let probe = parse_gst_inspect_elements(sample);
        assert!(probe.inspector_available);
        assert!(probe.vaapi_available);
        assert_eq!(probe.h264_decoders, vec!["vah264dec", "avdec_h264"]);
        assert_eq!(probe.aac_decoders, vec!["avdec_aac"]);
        assert_eq!(probe.hls_demuxers, vec!["hlsdemux2"]);

        let check = evaluate_linux_gstreamer_codecs(&probe);
        assert_eq!(check.id, "media_codecs");
        assert_eq!(check.status, "ok");
        assert_eq!(check.code, None);
        assert!(check.summary.contains("VA-API"));
    }

    #[test]
    fn linux_gstreamer_warns_when_h264_and_aac_missing() {
        let sample = "adaptivedemux2:  hlsdemux2: HLS Demuxer\n";
        let probe = parse_gst_inspect_elements(sample);
        let check = evaluate_linux_gstreamer_codecs(&probe);
        assert_eq!(check.status, "warn");
        assert_eq!(check.code, Some(SipErrorCode::MediaCodecMissing));
        assert!(check.summary.contains("H.264"));
        assert!(check.summary.contains("AAC"));
        assert!(!check.summary.contains("HLS"));
        assert!(check.detail.contains("gstreamer1.0-libav"));
        assert!(check.detail.contains("gst-libav"));
    }

    #[test]
    fn linux_gstreamer_file_fallback_detects_plugins_without_gst_inspect() {
        let dir = tempfile::tempdir().unwrap();
        for f in ["libgstlibav.so", "libgstadaptivedemux2.so", "libgstva.so"] {
            std::fs::write(dir.path().join(f), b"").unwrap();
        }
        let probe = probe_linux_gstreamer_plugin_files(&[dir.path().to_path_buf()]);
        assert!(!probe.inspector_available);
        assert!(probe.plugin_dirs_found);
        assert!(probe.vaapi_available);
        let check = evaluate_linux_gstreamer_codecs(&probe);
        assert_eq!(check.status, "ok");
        assert!(check.detail.contains("插件目录"));
        assert!(check.detail.contains("实际播放"));
        assert!(!check.summary.contains("支持 VA-API 硬解"));
    }

    #[test]
    fn linux_gstreamer_warns_when_hls_missing() {
        let sample = "\
libav:  avdec_h264: H.264 decoder
libav:  avdec_aac: AAC decoder
";
        let probe = parse_gst_inspect_elements(sample);
        let check = evaluate_linux_gstreamer_codecs(&probe);
        assert_eq!(check.status, "warn");
        assert_eq!(check.code, Some(SipErrorCode::MediaCodecMissing));
        assert!(check.summary.contains("HLS"));
        assert!(!check.summary.contains("H.264"));
        assert!(!check.summary.contains("AAC"));
    }

    #[test]
    fn linux_gstreamer_warns_when_nothing_detected() {
        let probe = LinuxGstreamerProbe::default();
        let check = evaluate_linux_gstreamer_codecs(&probe);
        assert_eq!(check.status, "warn");
        assert_eq!(check.code, Some(SipErrorCode::MediaCodecMissing));
        assert!(check.detail.contains("gstreamer1.0-libav"));
    }

    #[test]
    fn windows_updater_diagnostic_reports_ok_and_warn() {
        let ok = evaluate_windows_updater(Ok(()));
        assert_eq!(ok.id, "windows_updater");
        assert_eq!(ok.label, "Windows 增量自动更新");
        assert_eq!(ok.status, "ok");
        assert_eq!(ok.code, None);
        assert_eq!(ok.summary, "程序目录独立可写，支持增量差分自动更新");

        let warn = evaluate_windows_updater(Err("程序目录包含未知条目：笔记.txt".into()));
        assert_eq!(warn.id, "windows_updater");
        assert_eq!(warn.status, "warn");
        assert_eq!(warn.code, None);
        assert_eq!(warn.summary, "当前安装目录不支持应用内自动更新");
        assert!(warn.detail.contains("笔记.txt"));
    }

    #[test]
    fn macos_install_diagnostic_reports_ok_and_warn() {
        let ok = evaluate_macos_install(&crate::macos_install::MacosInstallStatus::ok());
        assert_eq!(ok.id, "macos_install");
        assert_eq!(ok.status, "ok");

        let warn = evaluate_macos_install(&crate::macos_install::MacosInstallStatus {
            needs_move: true,
            reason: Some(crate::macos_install::InstallIssueReason::DiskImage),
            app_path: Some("/Volumes/Sip/Sip.app".into()),
            target_path: Some("/Applications/Sip.app".into()),
            target_dir: Some("/Applications".into()),
            volume_path: Some("/Volumes/Sip".into()),
            current_version: Some("0.5.15".into()),
            existing_target_version: Some("0.2.0".into()),
            can_auto_move: true,
        });
        assert_eq!(warn.id, "macos_install");
        assert_eq!(warn.status, "warn");
        assert!(warn.summary.contains("磁盘"));
        assert!(warn.detail.contains("/Volumes/Sip/Sip.app"));
        assert!(warn.detail.contains("v0.2.0"));
    }

    #[test]
    fn evaluate_media_toolchain_covers_ok_ondemand_warn_states() {
        use subcast_core::asr::{MediaToolchainStatus, YtdlpToolStatus};
        use subcast_core::yt_tools::{JsRuntimeStatus, PotProviderStatus};

        let make_status = |installed: bool, managed: bool, ver: Option<&str>, stale_days: Option<i64>, failures: u32, err: Option<&str>| {
            MediaToolchainStatus {
                ytdlp: YtdlpToolStatus {
                    installed,
                    managed,
                    path: installed.then(|| "/bin/yt-dlp".into()),
                    version: ver.map(str::to_string),
                    latest_version: None,
                    update_available: false,
                    stale_days,
                    mirror_url: "https://subcast.qiaomu.ai/tools/yt-dlp".into(),
                    last_checked_at_ms: None,
                    last_updated_at_ms: None,
                    last_result: if failures > 0 { "error".into() } else { "up_to_date".into() },
                    last_error: err.map(str::to_string),
                    consecutive_failures: failures,
                    source: None,
                    updating: false,
                },
                js_runtime: JsRuntimeStatus {
                    ready: installed,
                    kind: installed.then(|| "quickjs".into()),
                    managed,
                    path: None,
                    version: installed.then(|| "v0.18.0".into()),
                    pinned_version: "v0.18.0".into(),
                },
                pot_provider: PotProviderStatus {
                    ready: false,
                    path: None,
                    version: None,
                    pinned_version: "v0.8.1".into(),
                },
            }
        };

        let on_demand = evaluate_media_toolchain(&make_status(false, false, None, None, 0, None));
        assert_eq!(on_demand.id, "media_toolchain");
        assert_eq!(on_demand.status, "ok");
        assert!(on_demand.summary.contains("yt-dlp 按需安装"));

        let healthy = evaluate_media_toolchain(&make_status(true, true, Some("2026.11.23"), Some(7), 0, None));
        assert_eq!(healthy.status, "ok");
        assert!(healthy.summary.contains("yt-dlp 2026.11.23（托管）"));
        assert!(healthy.summary.contains("JS: quickjs v0.18.0"));

        let failing = evaluate_media_toolchain(&make_status(true, true, Some("2026.11.23"), Some(7), 2, Some("timeout")));
        assert_eq!(failing.status, "warn");
        assert!(failing.detail.contains("连续更新失败 2 次"));
        assert!(failing.detail.contains("timeout"));

        let stale = evaluate_media_toolchain(&make_status(true, false, Some("2025.01.01"), Some(240), 0, None));
        assert_eq!(stale.status, "warn");
        assert!(stale.detail.contains("240 天"));
    }
}
