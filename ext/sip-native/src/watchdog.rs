/**
 * [INPUT]: parking_lot, chrono, serde, serde_json, zip, crate::diagnostics, crate::state::SipState
 * [OUTPUT]: exports ensure_started, record_heartbeat, record_breadcrumb, RpcGuard, watchdog_status, export_diagnostic_bundle, sanitize_token, scrub_sensitive_text, write_stall_snapshot, export_diagnostic_bundle_to_path
 * [POS]: Zero-PII independent OS-thread hang/CPU-spike watchdog, ring-buffer flight recorder, and one-click diagnostic ZIP bundle exporter.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use anyhow::{anyhow, Result};
use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(not(test))]
use std::sync::OnceLock;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const MAX_BREADCRUMBS: usize = 120;
const MAX_STALL_INCIDENTS: usize = 5;
#[cfg(not(test))]
const STALL_COOLDOWN: Duration = Duration::from_secs(300);
#[cfg(not(test))]
const WATCHDOG_TICK: Duration = Duration::from_secs(2);
#[cfg(not(test))]
const HEARTBEAT_STALL_THRESHOLD: Duration = Duration::from_secs(8);
#[cfg(not(test))]
const JS_LAG_STALL_MS: u64 = 2000;
#[cfg(not(test))]
const CPU_SPIKE_PCT: f64 = 150.0;
#[cfg(not(test))]
const CPU_SPIKE_STREAK_LIMIT: u32 = 2;
const MAX_SAMPLE_BYTES: usize = 256 * 1024;
const MAX_CRASH_REPORT_BYTES: usize = 512 * 1024;
const MAX_LOG_TAIL_LINES: usize = 500;
const MAX_CRASH_REPORTS: usize = 2;

static RPC_SEQ: AtomicU64 = AtomicU64::new(1);
#[cfg(not(test))]
static WATCHDOG_STARTED: OnceLock<()> = OnceLock::new();
static WATCHDOG: LazyLock<Mutex<WatchdogInner>> = LazyLock::new(|| Mutex::new(WatchdogInner::default()));

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHeartbeatState {
    pub route: String,
    pub inspector_open: bool,
    pub inspector_tab: String,
    pub book_format: String,
    pub js_lag_ms: u64,
    pub foreground: bool,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Breadcrumb {
    pub ts: String,
    pub kind: String,
    pub tag: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InflightRpcInfo {
    pub id: u64,
    pub route: String,
    pub elapsed_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchdogStallEntry {
    pub file_name: String,
    pub timestamp: String,
    pub kind: String,
    pub summary: String,
    pub has_sample: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchdogStatus {
    pub open_fds: usize,
    pub inflight_rpcs: Vec<InflightRpcInfo>,
    pub last_cpu_pct: f64,
    pub last_rss_mb: f64,
    pub stalls: Vec<WatchdogStallEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticBundleResult {
    pub ok: bool,
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub stall_count: usize,
    pub crash_report_count: usize,
    pub summary_text: String,
}

#[derive(Debug)]
struct ActiveRpc {
    route: String,
    started: Instant,
}

struct WatchdogInner {
    ui: UiHeartbeatState,
    last_heartbeat: Option<Instant>,
    inflight: HashMap<u64, ActiveRpc>,
    breadcrumbs: VecDeque<Breadcrumb>,
    last_cpu_pct: f64,
    last_rss_mb: f64,
}

impl Default for WatchdogInner {
    fn default() -> Self {
        Self {
            ui: UiHeartbeatState::default(),
            last_heartbeat: None,
            inflight: HashMap::new(),
            breadcrumbs: VecDeque::new(),
            last_cpu_pct: 0.0,
            last_rss_mb: 0.0,
        }
    }
}

/// Strictly keep only safe ASCII metadata characters so no book title, prompt,
/// or user text can ever enter breadcrumbs, heartbeats, or stall snapshots.
pub fn sanitize_token(raw: &str, max_len: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_len));
    for ch in raw.chars() {
        if out.len() >= max_len {
            break;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '/' | '-') {
            out.push(ch);
        }
    }
    out
}

/// Redacts home paths, bearer tokens, secret query params, and API key shapes.
pub fn scrub_sensitive_text(raw: &str) -> String {
    let s = redact_home_paths(raw);
    let s = redact_bearer_tokens(&s);
    let s = redact_secret_kv(&s);
    redact_sk_keys(&s)
}

fn redact_home_paths(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while !rest.is_empty() {
        let next_mac = rest.find("/Users/");
        let next_lin = rest.find("/home/");
        let next_win = rest.find("C:\\Users\\");
        let picked = [
            next_mac.map(|i| (i, "/Users/", '/')),
            next_lin.map(|i| (i, "/home/", '/')),
            next_win.map(|i| (i, "C:\\Users\\", '\\')),
        ]
        .into_iter()
        .flatten()
        .min_by_key(|(i, _, _)| *i);

        let Some((idx, prefix, sep)) = picked else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..idx]);
        let after = &rest[idx + prefix.len()..];
        let name_end = after
            .find(|c: char| c == sep || c.is_whitespace() || matches!(c, '"' | '\'' | ':' | ',' | ')' | ']'))
            .unwrap_or(after.len());
        if name_end > 0 {
            out.push('~');
            rest = &after[name_end..];
        } else {
            out.push_str(prefix);
            rest = after;
        }
    }
    out
}

fn redact_bearer_tokens(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let lower = input.to_ascii_lowercase();
    let needle = "bearer ";
    let mut pos = 0usize;
    while let Some(rel) = lower[pos..].find(needle) {
        let idx = pos + rel;
        out.push_str(&input[pos..idx + needle.len()]);
        let after = idx + needle.len();
        let tok_len = input[after..]
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';' | ')' | '}'))
            .unwrap_or(input.len() - after);
        if tok_len > 0 {
            out.push_str("[REDACTED]");
            pos = after + tok_len;
        } else {
            pos = after;
        }
    }
    out.push_str(&input[pos..]);
    out
}

fn redact_secret_kv(input: &str) -> String {
    let keys = [
        "api_key=",
        "apikey=",
        "token=",
        "password=",
        "secret=",
        "cookie=",
        "authorization=",
    ];
    let mut current = input.to_string();
    for key in keys {
        let lower = current.to_ascii_lowercase();
        if !lower.contains(key) {
            continue;
        }
        let mut rebuilt = String::with_capacity(current.len());
        let mut pos = 0usize;
        while let Some(rel) = lower[pos..].find(key) {
            let idx = pos + rel;
            // Avoid matching inside unrelated identifiers like `monkey=`.
            let boundary_ok = idx == 0
                || !current.as_bytes()[idx - 1].is_ascii_alphanumeric();
            rebuilt.push_str(&current[pos..idx + key.len()]);
            let after = idx + key.len();
            if !boundary_ok {
                pos = after;
                continue;
            }
            let val_len = current[after..]
                .find(|c: char| c.is_whitespace() || matches!(c, '&' | '"' | '\'' | ',' | ';' | ')' | '}'))
                .unwrap_or(current.len() - after);
            if val_len > 0 {
                rebuilt.push_str("[REDACTED]");
                pos = after + val_len;
            } else {
                pos = after;
            }
        }
        rebuilt.push_str(&current[pos..]);
        current = rebuilt;
    }
    current
}

fn redact_sk_keys(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut pos = 0usize;
    while let Some(rel) = input[pos..].find("sk-") {
        let idx = pos + rel;
        let boundary_ok = idx == 0
            || !input.as_bytes()[idx - 1].is_ascii_alphanumeric();
        out.push_str(&input[pos..idx]);
        let after = idx + 3;
        let rest_len = input[after..]
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
            .count();
        if boundary_ok && rest_len >= 12 {
            out.push_str("sk-[REDACTED]");
            pos = after + rest_len;
        } else {
            out.push_str("sk-");
            pos = after;
        }
    }
    out.push_str(&input[pos..]);
    out
}

fn should_skip_rpc_breadcrumb(route: &str) -> bool {
    matches!(
        route,
        "/diagnostics/heartbeat" | "/diagnostics/watchdog-status" | "/ai/stream"
    )
}

pub struct RpcGuard {
    id: u64,
    route: String,
    started: Instant,
    track_breadcrumb: bool,
}

impl RpcGuard {
    pub fn enter(route: &str) -> Self {
        let id = RPC_SEQ.fetch_add(1, Ordering::Relaxed);
        let safe_route = sanitize_token(route, 64);
        let started = Instant::now();
        let track_breadcrumb = !should_skip_rpc_breadcrumb(&safe_route);
        if track_breadcrumb {
            let mut guard = WATCHDOG.lock();
            guard.inflight.insert(
                id,
                ActiveRpc {
                    route: safe_route.clone(),
                    started,
                },
            );
        }
        Self {
            id,
            route: safe_route,
            started,
            track_breadcrumb,
        }
    }
}

impl Drop for RpcGuard {
    fn drop(&mut self) {
        if !self.track_breadcrumb {
            return;
        }
        let elapsed_ms = self.started.elapsed().as_millis() as u64;
        let mut guard = WATCHDOG.lock();
        guard.inflight.remove(&self.id);
        push_breadcrumb_locked(
            &mut guard.breadcrumbs,
            "rpc",
            &self.route,
            Some(&format!("{elapsed_ms}ms")),
        );
    }
}

fn push_breadcrumb_locked(
    queue: &mut VecDeque<Breadcrumb>,
    kind: &str,
    tag: &str,
    detail: Option<&str>,
) {
    queue.push_back(Breadcrumb {
        ts: Utc::now().format("%H:%M:%S").to_string(),
        kind: sanitize_token(kind, 24),
        tag: sanitize_token(tag, 64),
        detail: detail.map(|d| sanitize_token(d, 48)).filter(|d| !d.is_empty()),
    });
    while queue.len() > MAX_BREADCRUMBS {
        queue.pop_front();
    }
}

pub fn record_breadcrumb(kind: &str, detail: Option<&str>) {
    let mut guard = WATCHDOG.lock();
    push_breadcrumb_locked(&mut guard.breadcrumbs, kind, kind, detail);
}

pub fn record_heartbeat(payload: &Value) {
    let route = sanitize_token(payload.get("route").and_then(Value::as_str).unwrap_or(""), 32);
    let inspector_open = payload.get("inspectorOpen").and_then(Value::as_bool).unwrap_or(false);
    let inspector_tab = sanitize_token(
        payload.get("inspectorTab").and_then(Value::as_str).unwrap_or(""),
        24,
    );
    let book_format = sanitize_token(
        payload.get("bookFormat").and_then(Value::as_str).unwrap_or(""),
        16,
    );
    let js_lag_ms = payload.get("jsLagMs").and_then(Value::as_u64).unwrap_or(0).min(3_600_000);
    let foreground = payload.get("foreground").and_then(Value::as_bool).unwrap_or(true);
    let mut guard = WATCHDOG.lock();
    let route_changed = guard.ui.route != route
        || guard.ui.inspector_open != inspector_open
        || guard.ui.inspector_tab != inspector_tab
        || guard.ui.book_format != book_format;
    guard.ui = UiHeartbeatState {
        route: route.clone(),
        inspector_open,
        inspector_tab: inspector_tab.clone(),
        book_format: book_format.clone(),
        js_lag_ms,
        foreground,
        updated_at_ms: Utc::now().timestamp_millis(),
    };
    guard.last_heartbeat = Some(Instant::now());
    if route_changed {
        let tag = format!(
            "{}:{}:{}",
            route,
            if inspector_open { "open" } else { "closed" },
            inspector_tab
        );
        push_breadcrumb_locked(&mut guard.breadcrumbs, "ui", &tag, (!book_format.is_empty()).then_some(book_format.as_str()));
    }
}

pub fn ensure_started(data_dir: PathBuf) {
    #[cfg(not(test))]
    {
        if crate::state::is_headless_cli_mode() {
            return;
        }
        if WATCHDOG_STARTED.set(()).is_err() {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("sip-watchdog".into())
            .spawn(move || watchdog_loop(data_dir));
    }
    #[cfg(test)]
    {
        let _ = data_dir;
    }
}

#[cfg(not(test))]
fn watchdog_loop(data_dir: PathBuf) {
    let mut last_capture: Option<Instant> = None;
    let mut tick_count: u64 = 0;
    let mut high_cpu_streak: u32 = 0;

    loop {
        std::thread::sleep(WATCHDOG_TICK);
        tick_count = tick_count.wrapping_add(1);

        let sample_metrics_now = tick_count % 3 == 0;
        let (cpu_pct, rss_mb) = if sample_metrics_now {
            sample_process_cpu_rss()
        } else {
            let g = WATCHDOG.lock();
            (g.last_cpu_pct, g.last_rss_mb)
        };
        if sample_metrics_now {
            let mut g = WATCHDOG.lock();
            g.last_cpu_pct = cpu_pct;
            g.last_rss_mb = rss_mb;
            if cpu_pct >= CPU_SPIKE_PCT {
                high_cpu_streak = high_cpu_streak.saturating_add(1);
            } else {
                high_cpu_streak = 0;
            }
        }

        let can_capture = last_capture
            .map(|t| t.elapsed() >= STALL_COOLDOWN)
            .unwrap_or(true);
        if !can_capture {
            continue;
        }

        let trigger = {
            let g = WATCHDOG.lock();
            let ui_stall = if g.ui.foreground {
                match g.last_heartbeat {
                    Some(last) if last.elapsed() >= HEARTBEAT_STALL_THRESHOLD => {
                        Some(("ui_stall", format!("heartbeat_gap={}ms", last.elapsed().as_millis())))
                    }
                    Some(_) if g.ui.js_lag_ms >= JS_LAG_STALL_MS => {
                        Some(("ui_stall", format!("js_lag={}ms", g.ui.js_lag_ms)))
                    }
                    _ => None,
                }
            } else {
                None
            };
            if let Some(t) = ui_stall {
                Some(t)
            } else if high_cpu_streak >= CPU_SPIKE_STREAK_LIMIT {
                Some(("cpu_spike", format!("cpu={cpu_pct:.1}%")))
            } else {
                None
            }
        };

        if let Some((kind, reason)) = trigger {
            last_capture = Some(Instant::now());
            high_cpu_streak = 0;
            let open_fds = count_open_fds();
            let snapshot = build_flight_recorder_json(Some(kind), Some(&reason), cpu_pct, rss_mb, open_fds);
            let sample_text = capture_macos_sample_scrubbed();
            let _ = write_stall_snapshot(&data_dir, kind, &snapshot, sample_text.as_deref());
        }
    }
}

fn stalls_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("diagnostics").join("stalls")
}

pub fn write_stall_snapshot(
    data_dir: &Path,
    kind: &str,
    snapshot: &Value,
    sample_text: Option<&str>,
) -> Result<PathBuf> {
    let dir = stalls_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let safe_kind = sanitize_token(kind, 24);
    let stamp = Utc::now().format("%Y%m%d-%H%M%S-%3f");
    let json_path = dir.join(format!("stall-{stamp}-{safe_kind}.json"));
    let body = serde_json::to_vec_pretty(snapshot)?;
    fs::write(&json_path, body)?;

    if let Some(sample) = sample_text {
        let sample_path = dir.join(format!("sample-{stamp}-{safe_kind}.txt"));
        let trimmed: String = sample.chars().take(MAX_SAMPLE_BYTES).collect();
        let _ = fs::write(&sample_path, scrub_sensitive_text(&trimmed));
    }

    prune_old_stalls(&dir);
    Ok(json_path)
}

fn prune_old_stalls(dir: &Path) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut json_files: Vec<String> = rd
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("stall-") && name.ends_with(".json") {
                Some(name)
            } else {
                None
            }
        })
        .collect();
    json_files.sort();
    if json_files.len() <= MAX_STALL_INCIDENTS {
        return;
    }
    let remove_count = json_files.len() - MAX_STALL_INCIDENTS;
    for old_json in json_files.into_iter().take(remove_count) {
        let _ = fs::remove_file(dir.join(&old_json));
        let stem = old_json.trim_start_matches("stall-").trim_end_matches(".json");
        let _ = fs::remove_file(dir.join(format!("sample-{stem}.txt")));
    }
}

pub fn count_open_fds() -> usize {
    #[cfg(target_os = "macos")]
    {
        fs::read_dir("/dev/fd").map(|rd| rd.count()).unwrap_or(0)
    }
    #[cfg(target_os = "linux")]
    {
        fs::read_dir("/proc/self/fd").map(|rd| rd.count()).unwrap_or(0)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        0
    }
}

#[cfg(not(test))]
fn sample_process_cpu_rss() -> (f64, f64) {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let pid = std::process::id().to_string();
        let Ok(out) = std::process::Command::new("ps")
            .args(["-p", &pid, "-o", "%cpu=,rss="])
            .output()
        else {
            return (0.0, 0.0);
        };
        if !out.status.success() {
            return (0.0, 0.0);
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let mut parts = text.split_whitespace();
        let cpu = parts.next().and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
        let rss_kb = parts.next().and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
        (cpu, (rss_kb / 1024.0 * 10.0).round() / 10.0)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        (0.0, 0.0)
    }
}

#[cfg(not(test))]
fn capture_macos_sample_scrubbed() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let pid = std::process::id().to_string();
        let out_file = std::env::temp_dir().join(format!("sip-sample-{pid}.txt"));
        let mut child = std::process::Command::new("/usr/bin/sample")
            .args([&pid, "1", "-mayDie", "-file"])
            .arg(&out_file)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .ok()?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(80));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
            }
        }
        let raw = fs::read_to_string(&out_file).ok();
        let _ = fs::remove_file(&out_file);
        raw.map(|text| {
            let capped: String = text.chars().take(MAX_SAMPLE_BYTES).collect();
            scrub_sensitive_text(&capped)
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn build_flight_recorder_json(
    kind: Option<&str>,
    reason: Option<&str>,
    cpu_pct: f64,
    rss_mb: f64,
    open_fds: usize,
) -> Value {
    let g = WATCHDOG.lock();
    let mut inflight: Vec<InflightRpcInfo> = g
        .inflight
        .iter()
        .map(|(id, rpc)| InflightRpcInfo {
            id: *id,
            route: rpc.route.clone(),
            elapsed_ms: rpc.started.elapsed().as_millis() as u64,
        })
        .collect();
    inflight.sort_by(|a, b| b.elapsed_ms.cmp(&a.elapsed_ms));
    let recent_limit = if kind.is_some() { 60 } else { MAX_BREADCRUMBS };
    let skip = g.breadcrumbs.len().saturating_sub(recent_limit);
    let breadcrumbs: Vec<Breadcrumb> = g.breadcrumbs.iter().skip(skip).cloned().collect();
    json!({
        "appVersion": crate::APP_VERSION,
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "pid": std::process::id(),
        "capturedAt": Utc::now().to_rfc3339(),
        "kind": kind.unwrap_or("live"),
        "reason": reason.unwrap_or(""),
        "cpuPct": cpu_pct,
        "rssMb": rss_mb,
        "openFds": open_fds,
        "ui": g.ui,
        "inflightRpcs": inflight,
        "breadcrumbs": breadcrumbs,
    })
}

pub fn list_stall_entries(data_dir: &Path) -> Vec<WatchdogStallEntry> {
    let dir = stalls_dir(data_dir);
    let Ok(rd) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    for item in rd.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        if !name.starts_with("stall-") || !name.ends_with(".json") {
            continue;
        }
        let stem = name.trim_start_matches("stall-").trim_end_matches(".json");
        let has_sample = dir.join(format!("sample-{stem}.txt")).is_file();
        let (ts, kind, summary) = fs::read_to_string(item.path())
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .map(|v| {
                let ts = v.get("capturedAt").and_then(Value::as_str).unwrap_or("").to_string();
                let kind = v.get("kind").and_then(Value::as_str).unwrap_or("stall").to_string();
                let reason = v.get("reason").and_then(Value::as_str).unwrap_or("");
                let cpu = v.get("cpuPct").and_then(Value::as_f64).unwrap_or(0.0);
                let fds = v.get("openFds").and_then(Value::as_u64).unwrap_or(0);
                let summary = format!("{} · CPU {:.0}% · FD {}", reason, cpu, fds);
                (ts, kind, summary)
            })
            .unwrap_or_else(|| (stem.to_string(), "stall".to_string(), String::new()));
        entries.push(WatchdogStallEntry {
            file_name: name,
            timestamp: ts,
            kind,
            summary,
            has_sample,
        });
    }
    entries.sort_by(|a, b| b.file_name.cmp(&a.file_name));
    entries
}

pub fn watchdog_status(data_dir: &Path) -> WatchdogStatus {
    let open_fds = count_open_fds();
    let (inflight_rpcs, last_cpu_pct, last_rss_mb) = {
        let g = WATCHDOG.lock();
        let mut rpcs: Vec<InflightRpcInfo> = g
            .inflight
            .iter()
            .map(|(id, rpc)| InflightRpcInfo {
                id: *id,
                route: rpc.route.clone(),
                elapsed_ms: rpc.started.elapsed().as_millis() as u64,
            })
            .collect();
        rpcs.sort_by(|a, b| b.elapsed_ms.cmp(&a.elapsed_ms));
        (rpcs, g.last_cpu_pct, g.last_rss_mb)
    };
    WatchdogStatus {
        open_fds,
        inflight_rpcs,
        last_cpu_pct,
        last_rss_mb,
        stalls: list_stall_entries(data_dir),
    }
}

fn read_log_tail_scrubbed(log_path: &Path, max_lines: usize) -> String {
    let Ok(mut file) = File::open(log_path) else {
        return "（未找到运行日志）\n".to_string();
    };
    let max_bytes: u64 = 512 * 1024;
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len > max_bytes {
        let _ = file.seek(SeekFrom::Start(len - max_bytes));
    }
    let mut bytes = Vec::new();
    let _ = file.read_to_end(&mut bytes);
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    let tail = lines[start..].join("\n");
    format!("{}\n", scrub_sensitive_text(&tail))
}

fn collect_recent_sip_crash_reports() -> Vec<(String, String)> {
    #[cfg(target_os = "macos")]
    {
        let mut roots = vec![PathBuf::from("/Library/Logs/DiagnosticReports")];
        if let Some(home) = std::env::var_os("HOME") {
            roots.push(PathBuf::from(home).join("Library/Logs/DiagnosticReports"));
        }
        let cutoff = std::time::SystemTime::now()
            .checked_sub(Duration::from_secs(14 * 24 * 3600))
            .unwrap_or(std::time::UNIX_EPOCH);
        let mut candidates = Vec::new();
        for root in roots {
            let Ok(rd) = fs::read_dir(&root) else {
                continue;
            };
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let lower = name.to_ascii_lowercase();
                if !lower.starts_with("sip") {
                    continue;
                }
                if !(lower.ends_with(".ips") || lower.ends_with(".diag") || lower.ends_with(".spin")) {
                    continue;
                }
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                if !meta.is_file() {
                    continue;
                }
                let Ok(mtime) = meta.modified() else {
                    continue;
                };
                if mtime < cutoff {
                    continue;
                }
                candidates.push((mtime, name, entry.path()));
            }
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0));
        let mut out = Vec::new();
        for (_, name, path) in candidates.into_iter().take(MAX_CRASH_REPORTS) {
            if let Ok(raw) = fs::read(&path) {
                let slice_end = raw.len().min(MAX_CRASH_REPORT_BYTES);
                let scrubbed = scrub_sensitive_text(&String::from_utf8_lossy(&raw[..slice_end]));
                out.push((name, scrubbed));
            }
        }
        out
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

fn default_export_dir(data_dir: &Path) -> PathBuf {
    if let Some(home) = std::env::var_os("HOME") {
        let dl = PathBuf::from(home).join("Downloads");
        if dl.is_dir() {
            return dl;
        }
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let dl = PathBuf::from(profile).join("Downloads");
        if dl.is_dir() {
            return dl;
        }
    }
    data_dir.join("diagnostics").join("exports")
}

pub fn export_diagnostic_bundle_to_path(
    output_path: &Path,
    data_dir: &Path,
    doctor_markdown: &str,
    doctor_ok: bool,
    rearview_text: &str,
    crash_reports: &[(String, String)],
) -> Result<DiagnosticBundleResult> {
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = File::create(output_path)?;
    let mut zip = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let readme = format!(
        "Sip 问题诊断包（已脱敏）\n\
         版本：{} ({}/{})\n\
         生成时间：{}\n\n\
         本压缩包仅包含排查卡顿、高 CPU 与服务异常所需的技术状态信息：\n\
         - doctor-report.md：Sip Doctor 环境与数据库健康检查\n\
         - flight-recorder.json：当前页面状态、在途接口耗时与最近匿名操作轨迹\n\
         - rearview-snapshot.txt：Rearview 封闭词表足迹快照\n\
         - stalls/：看门狗自动捕获的卡顿/高 CPU 现场与系统线程调用栈\n\
         - app-log-tail.txt：运行日志末尾 500 行（已脱敏用户名与令牌）\n\
         - system-crash-reports/：近期系统诊断报告副本（如有，已脱敏）\n\n\
         不包含书名、正文、笔记、提问内容、API Key 或登录令牌。\n",
        crate::APP_VERSION,
        std::env::consts::OS,
        std::env::consts::ARCH,
        Utc::now().to_rfc3339()
    );
    zip.start_file("README.txt", opts)?;
    zip.write_all(readme.as_bytes())?;

    zip.start_file("doctor-report.md", opts)?;
    zip.write_all(scrub_sensitive_text(doctor_markdown).as_bytes())?;

    let open_fds = count_open_fds();
    let (cpu_pct, rss_mb) = {
        let g = WATCHDOG.lock();
        (g.last_cpu_pct, g.last_rss_mb)
    };
    let flight = build_flight_recorder_json(None, None, cpu_pct, rss_mb, open_fds);
    zip.start_file("flight-recorder.json", opts)?;
    zip.write_all(serde_json::to_vec_pretty(&flight)?.as_slice())?;

    zip.start_file("rearview-snapshot.txt", opts)?;
    zip.write_all(scrub_sensitive_text(rearview_text).as_bytes())?;

    let log_tail = read_log_tail_scrubbed(&data_dir.join("logs").join("app.log"), MAX_LOG_TAIL_LINES);
    zip.start_file("app-log-tail.txt", opts)?;
    zip.write_all(log_tail.as_bytes())?;

    let mut stall_count = 0usize;
    let sdir = stalls_dir(data_dir);
    if let Ok(rd) = fs::read_dir(&sdir) {
        let mut names: Vec<(String, PathBuf)> = rd
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if p.is_file() {
                    Some((e.file_name().to_string_lossy().into_owned(), p))
                } else {
                    None
                }
            })
            .collect();
        names.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, path) in names {
            if name.starts_with("stall-") && name.ends_with(".json") {
                stall_count += 1;
            }
            if let Ok(raw) = fs::read(&path) {
                let scrubbed = scrub_sensitive_text(&String::from_utf8_lossy(&raw));
                zip.start_file(format!("stalls/{name}"), opts)?;
                zip.write_all(scrubbed.as_bytes())?;
            }
        }
    }

    for (name, content) in crash_reports {
        let safe_name = name.replace(['/', '\\'], "_");
        zip.start_file(format!("system-crash-reports/{safe_name}"), opts)?;
        zip.write_all(content.as_bytes())?;
    }

    zip.finish()?;
    let size_bytes = fs::metadata(output_path).map(|m| m.len()).unwrap_or(0);
    let file_name = output_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .ok_or_else(|| anyhow!("诊断包文件名无效"))?;
    let summary_text = format!(
        "Sip 诊断摘要\n版本：{} ({}/{})\n自检状态：{}\n打开句柄：{}\n卡顿/高占用快照：{} 份\n系统崩溃报告：{} 份\n附件：{}",
        crate::APP_VERSION,
        std::env::consts::OS,
        std::env::consts::ARCH,
        if doctor_ok { "正常" } else { "存在异常" },
        open_fds,
        stall_count,
        crash_reports.len(),
        file_name
    );

    Ok(DiagnosticBundleResult {
        ok: true,
        path: output_path.to_string_lossy().into_owned(),
        file_name,
        size_bytes,
        stall_count,
        crash_report_count: crash_reports.len(),
        summary_text,
    })
}

pub fn export_diagnostic_bundle(state: &crate::state::SipState) -> Result<DiagnosticBundleResult> {
    let report = crate::diagnostics::run_diagnostics(state);
    let rearview_text = state.rearview.format_snapshot_text(200);
    let crash_reports = collect_recent_sip_crash_reports();
    let stamp = Utc::now().format("%Y%m%d-%H%M%S");
    let export_dir = default_export_dir(&state.data_dir);
    let file_name = format!("Sip-诊断包-{stamp}.zip");
    let out_path = export_dir.join(file_name);
    export_diagnostic_bundle_to_path(
        &out_path,
        &state.data_dir,
        &report.markdown,
        report.ok,
        &rearview_text,
        &crash_reports,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::ZipArchive;

    #[test]
    fn sanitize_token_strips_cjk_spaces_and_caps_length() {
        assert_eq!(sanitize_token("book-reader/ai:epub 秘密书名", 64), "book-reader/ai:epub");
        assert_eq!(sanitize_token("abcdef123456", 6), "abcdef");
    }

    #[test]
    fn scrub_sensitive_text_redacts_paths_tokens_and_keys() {
        let input = "path=/Users/alice/Documents/secret.pdf Authorization: Bearer my_secret_tok?token=abc123&api_key=xyz789 key=sk-abcdefghijklmnop";
        let out = scrub_sensitive_text(input);
        assert!(!out.contains("alice"), "got: {out}");
        assert!(out.contains("~/Documents/secret.pdf"), "got: {out}");
        assert!(!out.contains("my_secret_tok"), "got: {out}");
        assert!(!out.contains("abc123"), "got: {out}");
        assert!(!out.contains("xyz789"), "got: {out}");
        assert!(!out.contains("sk-abcdefghijklmnop"), "got: {out}");
        assert!(out.contains("[REDACTED]"), "got: {out}");
    }

    #[test]
    fn rpc_guard_tracks_and_skips_noisy_routes() {
        {
            let _g = RpcGuard::enter("/diagnostics/heartbeat");
            let g = WATCHDOG.lock();
            assert!(!g.inflight.values().any(|r| r.route == "/diagnostics/heartbeat"));
        }
        let marker_route = "/test/watchdog-rpc-check";
        {
            let _g = RpcGuard::enter(marker_route);
            let g = WATCHDOG.lock();
            assert!(g.inflight.values().any(|r| r.route == marker_route));
        }
        let g = WATCHDOG.lock();
        assert!(!g.inflight.values().any(|r| r.route == marker_route));
        assert!(g.breadcrumbs.iter().any(|b| b.tag == marker_route));
    }

    #[test]
    fn write_stall_snapshot_retains_at_most_five() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..7 {
            let snap = json!({
                "capturedAt": format!("2026-12-30T00:00:0{i}Z"),
                "kind": "cpu_spike",
                "reason": "cpu=210%",
                "cpuPct": 210.0,
                "openFds": 42
            });
            write_stall_snapshot(
                dir.path(),
                "cpu_spike",
                &snap,
                Some("Call graph:\n  /Users/bob/app\n"),
            )
            .unwrap();
            std::thread::sleep(Duration::from_millis(5));
        }
        let entries = list_stall_entries(dir.path());
        assert_eq!(entries.len(), MAX_STALL_INCIDENTS);
        assert!(entries.iter().all(|e| e.has_sample));
    }

    #[test]
    fn export_diagnostic_bundle_contains_expected_scrubbed_files() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        fs::create_dir_all(&log_dir).unwrap();
        fs::write(
            log_dir.join("app.log"),
            "INFO start /Users/carol/app\nWARN bearer secret_tok_99\n",
        )
        .unwrap();
        let snap = json!({
            "capturedAt": "2026-12-30T00:00:00Z",
            "kind": "ui_stall",
            "reason": "heartbeat_gap=9000ms",
            "cpuPct": 195.0,
            "openFds": 88
        });
        write_stall_snapshot(dir.path(), "ui_stall", &snap, Some("stack /Users/carol/bin")).unwrap();

        let out_zip = dir.path().join("bundle.zip");
        let res = export_diagnostic_bundle_to_path(
            &out_zip,
            dir.path(),
            "# Report\npath=/Users/carol/db",
            true,
            "# Rearview\nok=1\n",
            &[("Sip-test.ips".into(), "crash /Users/carol/x".into())],
        )
        .unwrap();
        assert!(res.ok);
        assert_eq!(res.stall_count, 1);
        assert_eq!(res.crash_report_count, 1);
        assert!(res.size_bytes > 0);

        let f = File::open(&out_zip).unwrap();
        let mut archive = ZipArchive::new(f).unwrap();
        let mut names = Vec::new();
        for i in 0..archive.len() {
            names.push(archive.by_index(i).unwrap().name().to_string());
        }
        for required in [
            "README.txt",
            "doctor-report.md",
            "flight-recorder.json",
            "rearview-snapshot.txt",
            "app-log-tail.txt",
            "system-crash-reports/Sip-test.ips",
        ] {
            assert!(names.iter().any(|n| n == required), "missing {required} in {names:?}");
        }
        assert!(names.iter().any(|n| n.starts_with("stalls/stall-")));
        assert!(names.iter().any(|n| n.starts_with("stalls/sample-")));

        let mut log_buf = String::new();
        archive.by_name("app-log-tail.txt").unwrap().read_to_string(&mut log_buf).unwrap();
        assert!(!log_buf.contains("carol"));
        assert!(!log_buf.contains("secret_tok_99"));
    }
}
