//! [INPUT]: 依赖 net::client / net::direct 代理感知客户端、asr::Resampler、vad::find_silence_cut 与 symphonia。
//! [OUTPUT]: 提供并发 HTTP Range 分片下载、国内 CDN 直连选路、跨轮断点续传、低速/停滞重连、速度平滑格式化、MP4 faststart 探测及边下边解码的 StreamingPartSource / decode_16k_streaming。
//! [POS]: 通用音频/模型下载与流式转写底座，被 asr::download 与 ops::transcribe_inner 复用。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::net;
use anyhow::{anyhow, bail, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, watch};

const DOMESTIC_DIRECT_SUFFIXES: &[&str] = &[
    "xyzcdn.net",
    "xiaoyuzhoufm.com",
    "xmcdn.com",
    "ximalaya.com",
    "lizhi.fm",
    "qtfm.cn",
    "qingting.fm",
    "music.126.net",
    "bilivideo.com",
    "bilivideo.cn",
    "hdslb.com",
    "aliyuncs.com",
    "myqcloud.com",
    "hf-mirror.com",
    "doubanio.com",
    "bdstatic.com",
    "baidupcs.com",
];

fn extract_host(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let after_scheme = trimmed.split_once("://").map(|(_, rest)| rest).unwrap_or(trimmed);
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let host_port = authority.rsplit_once('@').map(|(_, hp)| hp).unwrap_or(authority);
    let host = if let Some(rest) = host_port.strip_prefix('[') {
        rest.split(']').next()?
    } else {
        host_port.split(':').next()?
    };
    let low = host.trim().to_ascii_lowercase();
    (!low.is_empty()).then_some(low)
}

/// Returns true for local loopback addresses and domestic China CDNs that are faster direct than routed through an overseas proxy.
pub fn should_prefer_direct(url: &str) -> bool {
    let Some(host) = extract_host(url) else {
        return false;
    };
    if matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1") {
        return true;
    }
    DOMESTIC_DIRECT_SUFFIXES
        .iter()
        .any(|suf| host == *suf || host.ends_with(&format!(".{suf}")))
}

fn choose_client(prefer_direct: bool, use_fallback: bool) -> reqwest::Client {
    if prefer_direct ^ use_fallback {
        net::direct()
    } else {
        net::client()
    }
}

/// Exponentially smoothed download throughput tracker.
pub struct SpeedTracker {
    started_at: Instant,
    last_at: Instant,
    last_bytes: u64,
    ema_bps: f64,
}

impl Default for SpeedTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl SpeedTracker {
    pub fn new() -> Self {
        let now = Instant::now();
        Self {
            started_at: now,
            last_at: now,
            last_bytes: 0,
            ema_bps: 0.0,
        }
    }

    /// Updates with cumulative bytes received and returns smoothed bytes/second.
    pub fn update(&mut self, received: u64) -> f64 {
        let now = Instant::now();
        let dt = now.duration_since(self.last_at).as_secs_f64();
        if dt >= 0.2 {
            let db = received.saturating_sub(self.last_bytes) as f64;
            let inst = db / dt;
            if self.ema_bps <= 0.0 {
                self.ema_bps = inst;
            } else {
                self.ema_bps = 0.35 * inst + 0.65 * self.ema_bps;
            }
            self.last_at = now;
            self.last_bytes = received;
        } else if self.ema_bps <= 0.0 && received > 0 {
            let total_dt = now.duration_since(self.started_at).as_secs_f64();
            if total_dt >= 0.1 {
                self.ema_bps = received as f64 / total_dt;
            }
        }
        self.ema_bps
    }
}

fn format_bytes(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.0} KB", bytes as f64 / 1024.0)
    }
}

fn format_speed(bps: f64) -> Option<String> {
    if bps < 1024.0 {
        None
    } else if bps >= 1024.0 * 1024.0 {
        Some(format!("{:.1} MB/s", bps / (1024.0 * 1024.0)))
    } else {
        Some(format!("{:.0} KB/s", bps / 1024.0))
    }
}

/// Formats human-readable download progress text such as `正在下载音频 42% · 12.3 MB / 29.5 MB · 2.4 MB/s`.
pub fn format_download_status(prefix: &str, got: u64, total: Option<u64>, speed_bps: f64) -> String {
    let speed = format_speed(speed_bps);
    let mut parts = Vec::with_capacity(3);
    if let Some(t) = total.filter(|&v| v > 0) {
        let pct = ((got as f64 / t as f64) * 100.0).clamp(0.0, 100.0).round() as u64;
        parts.push(format!("{prefix} {pct}%"));
        parts.push(format!("{} / {}", format_bytes(got.min(t)), format_bytes(t)));
    } else {
        parts.push(format!("{prefix} {}", format_bytes(got)));
    }
    if let Some(s) = speed {
        parts.push(s);
    }
    parts.join(" · ")
}

#[derive(Clone, Debug)]
pub struct DownloadOptions {
    pub chunk_size: u64,
    pub parallel_min_bytes: u64,
    pub concurrency: usize,
    pub stall_timeout: Duration,
    pub low_speed_limit_bps: u64,
    pub low_speed_window: Duration,
    pub keep_partial_on_interrupt: bool,
    pub skip_range_probe: bool,
    pub headers: Vec<(String, String)>,
}

impl Default for DownloadOptions {
    fn default() -> Self {
        Self {
            chunk_size: 2 * 1024 * 1024,
            parallel_min_bytes: 4 * 1024 * 1024,
            concurrency: 6,
            stall_timeout: Duration::from_secs(15),
            low_speed_limit_bps: 24 * 1024,
            low_speed_window: Duration::from_secs(12),
            keep_partial_on_interrupt: true,
            skip_range_probe: false,
            headers: Vec::new(),
        }
    }
}

#[derive(Debug)]
pub struct ProbeInfo {
    pub final_url: String,
    pub total: Option<u64>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub supports_range: bool,
    pub used_fallback_client: bool,
    pub(crate) full_response: Option<reqwest::Response>,
}

#[derive(Clone, Debug, Default)]
pub struct DownloadProgress {
    pub contiguous: u64,
    pub received: u64,
    pub total: Option<u64>,
    pub done: bool,
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
struct ResumeMeta {
    url: String,
    total: u64,
    etag: Option<String>,
    last_modified: Option<String>,
    chunk_size: u64,
    done_chunks: Vec<bool>,
}

/// Returns hidden sidecar paths (`.<filename>.part` and `.<filename>.part.meta`) so `offline::list` ignores them.
pub fn sidecar_paths(dest: &Path) -> (PathBuf, PathBuf) {
    let fname = dest.file_name().and_then(|s| s.to_str()).unwrap_or("audio");
    let part = dest.with_file_name(format!(".{fname}.part"));
    let meta = dest.with_file_name(format!(".{fname}.part.meta"));
    (part, meta)
}

/// Best-effort cleanup of stale hidden `.part` / `.part.meta` sidecar files in `dir`.
pub fn cleanup_stale_partials(dir: &Path, max_age: Duration) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in rd.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if !s.starts_with('.') || (!s.ends_with(".part") && !s.ends_with(".part.meta") && !s.ends_with(".meta.tmp")) {
            continue;
        }
        let stale = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > max_age);
        if stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn header_str(headers: &reqwest::header::HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn parse_content_range_total(val: &str) -> Option<u64> {
    let (_, rest) = val.rsplit_once('/')?;
    let trimmed = rest.trim();
    if trimmed == "*" {
        return None;
    }
    trimmed.parse::<u64>().ok()
}

fn apply_headers(mut req: reqwest::RequestBuilder, headers: &[(String, String)]) -> reqwest::RequestBuilder {
    for (k, v) in headers {
        req = req.header(k.as_str(), v.as_str());
    }
    req
}

/// Probes HTTP Range support, final redirected URL, content length, and validators using `Range: bytes=0-0`.
/// If the server ignores `Range` and replies `200 OK`, the response is preserved in `full_response` so callers avoid a second request.
pub async fn probe_range(url: &str, opts: &DownloadOptions, cancel: &AtomicBool) -> Result<ProbeInfo> {
    if cancel.load(Ordering::Relaxed) {
        bail!("已取消");
    }
    let prefer_direct = should_prefer_direct(url);
    let mut last_err = anyhow!("下载失败");

    for fallback in [false, true] {
        if cancel.load(Ordering::Relaxed) {
            bail!("已取消");
        }
        let client = choose_client(prefer_direct, fallback);
        let req = apply_headers(client.get(url).header("Range", "bytes=0-0"), &opts.headers);
        let res = match tokio::time::timeout(Duration::from_secs(15), req.send()).await {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                last_err = e.into();
                continue;
            }
            Err(_) => {
                last_err = anyhow!("连接超时");
                continue;
            }
        };
        let status = res.status().as_u16();
        if status == 206 {
            let final_url = res.url().to_string();
            let total = header_str(res.headers(), "content-range").and_then(|v| parse_content_range_total(&v));
            let etag = header_str(res.headers(), "etag");
            let last_modified = header_str(res.headers(), "last-modified");
            drop(res);
            return Ok(ProbeInfo {
                final_url,
                total,
                etag,
                last_modified,
                supports_range: total.is_some(),
                used_fallback_client: fallback,
                full_response: None,
            });
        }
        if status == 200 {
            let final_url = res.url().to_string();
            let total = res.content_length();
            let etag = header_str(res.headers(), "etag");
            let last_modified = header_str(res.headers(), "last-modified");
            return Ok(ProbeInfo {
                final_url,
                total,
                etag,
                last_modified,
                supports_range: false,
                used_fallback_client: fallback,
                full_response: Some(res),
            });
        }
        if status == 416 {
            let req_plain = apply_headers(client.get(url), &opts.headers);
            if let Ok(Ok(r2)) = tokio::time::timeout(Duration::from_secs(15), req_plain.send()).await {
                if r2.status().is_success() {
                    let final_url = r2.url().to_string();
                    let total = r2.content_length();
                    let etag = header_str(r2.headers(), "etag");
                    let last_modified = header_str(r2.headers(), "last-modified");
                    return Ok(ProbeInfo {
                        final_url,
                        total,
                        etag,
                        last_modified,
                        supports_range: false,
                        used_fallback_client: fallback,
                        full_response: Some(r2),
                    });
                }
            }
        }
        last_err = anyhow!("下载失败（{}）", status);
        if status != 403 && status != 429 && status < 500 {
            break;
        }
    }
    Err(last_err)
}

fn validators_compatible(old: Option<&str>, new: Option<&str>) -> bool {
    match (old, new) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    }
}

fn contiguous_bytes(done_chunks: &[bool], chunk_size: u64, total: u64) -> u64 {
    let mut prefix = 0usize;
    for &d in done_chunks {
        if !d {
            break;
        }
        prefix += 1;
    }
    ((prefix as u64).saturating_mul(chunk_size)).min(total)
}

fn save_meta(path: &Path, meta: &ResumeMeta) {
    let Ok(json) = serde_json::to_vec(meta) else {
        return;
    };
    let tmp = path.with_file_name(format!(
        "{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("meta")
    ));
    if std::fs::write(&tmp, json).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

fn load_meta(path: &Path) -> Option<ResumeMeta> {
    let data = std::fs::read(path).ok()?;
    serde_json::from_slice(&data).ok()
}

fn chunk_bounds(idx: usize, chunk_size: u64, total: u64) -> (u64, u64) {
    let start = idx as u64 * chunk_size;
    let end = (start + chunk_size - 1).min(total - 1);
    (start, end)
}

fn completed_bytes(done_chunks: &[bool], chunk_size: u64, total: u64) -> u64 {
    done_chunks
        .iter()
        .enumerate()
        .filter(|(_, d)| **d)
        .map(|(idx, _)| {
            let (s, e) = chunk_bounds(idx, chunk_size, total);
            e - s + 1
        })
        .sum()
}

#[allow(clippy::too_many_arguments)]
async fn fetch_chunk_with_retry(
    orig_url: &str,
    final_url: &str,
    prefer_direct: bool,
    initial_fallback: bool,
    start: u64,
    end: u64,
    opts: &DownloadOptions,
    cancel: &AtomicBool,
    inflight: &AtomicU64,
) -> Result<Vec<u8>> {
    let expected = (end - start + 1) as usize;
    let mut use_fallback = initial_fallback;
    let mut target_url = final_url.to_string();
    let mut last_err = anyhow!("下载失败");

    for attempt in 0..4u64 {
        if cancel.load(Ordering::Relaxed) {
            bail!("已取消");
        }
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(300 * attempt)).await;
        }
        let client = choose_client(prefer_direct, use_fallback);
        let req = apply_headers(
            client.get(&target_url).header("Range", format!("bytes={start}-{end}")),
            &opts.headers,
        );
        let res = match tokio::time::timeout(opts.stall_timeout, req.send()).await {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                last_err = e.into();
                use_fallback = !use_fallback;
                continue;
            }
            Err(_) => {
                last_err = anyhow!("下载连接超时");
                use_fallback = !use_fallback;
                continue;
            }
        };
        let status = res.status().as_u16();
        if status != 206 && !(status == 200 && start == 0 && res.content_length() == Some(expected as u64)) {
            if status == 403 || status == 410 {
                // Signed CDN redirect may have expired; fall back to original URL.
                target_url = orig_url.to_string();
            }
            last_err = anyhow!("下载失败（{}）", status);
            use_fallback = !use_fallback;
            if status < 500 && status != 429 && status != 403 && status != 410 && attempt >= 1 {
                break;
            }
            continue;
        }

        let mut buf = Vec::with_capacity(expected);
        let mut added = 0u64;
        let mut stream = res.bytes_stream();
        let started = Instant::now();
        let mut failed_mid = false;

        loop {
            if cancel.load(Ordering::Relaxed) {
                inflight.fetch_sub(added, Ordering::Relaxed);
                bail!("已取消");
            }
            let next = match tokio::time::timeout(opts.stall_timeout, stream.next()).await {
                Ok(item) => item,
                Err(_) => {
                    last_err = anyhow!("下载停滞超时");
                    failed_mid = true;
                    break;
                }
            };
            let Some(chunk_res) = next else {
                break;
            };
            match chunk_res {
                Ok(bytes) => {
                    let take = bytes.len().min(expected.saturating_sub(buf.len()));
                    buf.extend_from_slice(&bytes[..take]);
                    let n = take as u64;
                    added += n;
                    inflight.fetch_add(n, Ordering::Relaxed);
                    // Only abort slow sockets on earlier retries so legitimately slow links still finish on attempt 3.
                    if attempt < 3 {
                        let elapsed = started.elapsed();
                        if elapsed >= opts.low_speed_window {
                            let avg_bps = (buf.len() as f64 / elapsed.as_secs_f64()) as u64;
                            if avg_bps < opts.low_speed_limit_bps {
                                last_err = anyhow!("下载速度过慢，正在重试");
                                failed_mid = true;
                                break;
                            }
                        }
                    }
                    if buf.len() >= expected {
                        break;
                    }
                }
                Err(e) => {
                    last_err = e.into();
                    failed_mid = true;
                    break;
                }
            }
        }

        inflight.fetch_sub(added, Ordering::Relaxed);
        if failed_mid {
            use_fallback = !use_fallback;
            continue;
        }
        if buf.len() != expected {
            last_err = anyhow!("分片不完整（{} / {}）", buf.len(), expected);
            use_fallback = !use_fallback;
            continue;
        }
        return Ok(buf);
    }

    Err(last_err)
}

pub async fn download_file(
    url: &str,
    dest: &Path,
    cancel: &AtomicBool,
    opts: DownloadOptions,
    progress: impl FnMut(u64, Option<u64>),
) -> Result<()> {
    download_file_with_watch(url, dest, cancel, opts, None, progress, None).await
}

/// Downloads `url` into `dest` using parallel HTTP Range chunks (with persistent resume) when supported,
/// or a single-stream fallback otherwise. Optional `watch_tx` broadcasts contiguous prefix bytes for streaming decode.
pub async fn download_file_with_watch(
    url: &str,
    dest: &Path,
    cancel: &AtomicBool,
    opts: DownloadOptions,
    pre_probe: Option<ProbeInfo>,
    progress: impl FnMut(u64, Option<u64>),
    watch_tx: Option<watch::Sender<DownloadProgress>>,
) -> Result<()> {
    if let Some(dir) = dest.parent() {
        tokio::fs::create_dir_all(dir).await?;
    }
    let probe = match pre_probe {
        Some(p) => p,
        None if opts.skip_range_probe => ProbeInfo {
            final_url: url.to_string(),
            total: None,
            etag: None,
            last_modified: None,
            supports_range: false,
            used_fallback_client: false,
            full_response: None,
        },
        None => match probe_range(url, &opts, cancel).await {
            Ok(p) => p,
            Err(e) => {
                if let Some(tx) = &watch_tx {
                    let _ = tx.send(DownloadProgress {
                        error: Some(e.to_string()),
                        ..Default::default()
                    });
                }
                return Err(e);
            }
        },
    };

    if probe.supports_range {
        if let Some(total) = probe.total.filter(|&t| t >= opts.parallel_min_bytes) {
            return download_parallel(url, dest, probe, total, cancel, opts, progress, watch_tx).await;
        }
    }

    download_single(url, dest, probe, cancel, opts, progress, watch_tx).await
}

#[allow(clippy::too_many_arguments)]
async fn download_parallel(
    url: &str,
    dest: &Path,
    probe: ProbeInfo,
    total: u64,
    cancel: &AtomicBool,
    opts: DownloadOptions,
    mut progress: impl FnMut(u64, Option<u64>),
    watch_tx: Option<watch::Sender<DownloadProgress>>,
) -> Result<()> {
    let (part_path, meta_path) = sidecar_paths(dest);
    let chunk_size = opts.chunk_size.max(64 * 1024);
    let num_chunks = total.div_ceil(chunk_size) as usize;

    let reusable = if opts.keep_partial_on_interrupt {
        load_meta(&meta_path).filter(|m| {
            m.url == url
                && m.total == total
                && m.chunk_size == chunk_size
                && m.done_chunks.len() == num_chunks
                && validators_compatible(m.etag.as_deref(), probe.etag.as_deref())
                && validators_compatible(m.last_modified.as_deref(), probe.last_modified.as_deref())
                && std::fs::metadata(&part_path).is_ok_and(|md| md.len() == total)
        })
    } else {
        None
    };

    let meta = match reusable {
        Some(m) => m,
        None => {
            let f = std::fs::File::create(&part_path)?;
            f.set_len(total)?;
            let fresh = ResumeMeta {
                url: url.to_string(),
                total,
                etag: probe.etag.clone(),
                last_modified: probe.last_modified.clone(),
                chunk_size,
                done_chunks: vec![false; num_chunks],
            };
            if opts.keep_partial_on_interrupt {
                save_meta(&meta_path, &fresh);
            }
            fresh
        }
    };

    let initial_done = completed_bytes(&meta.done_chunks, chunk_size, total);
    let initial_contig = contiguous_bytes(&meta.done_chunks, chunk_size, total);
    let queue_vec: VecDeque<usize> = meta
        .done_chunks
        .iter()
        .enumerate()
        .filter(|(_, d)| !**d)
        .map(|(i, _)| i)
        .collect();

    let queue = Arc::new(parking_lot::Mutex::new(queue_vec));
    let meta_state = Arc::new(parking_lot::Mutex::new(meta));
    let done_bytes = Arc::new(AtomicU64::new(initial_done));
    let inflight_bytes = Arc::new(AtomicU64::new(0));
    let file_handle = Arc::new(std::sync::Mutex::new(
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&part_path)?,
    ));

    progress(initial_done.min(total), Some(total));
    if let Some(tx) = &watch_tx {
        let _ = tx.send(DownloadProgress {
            contiguous: initial_contig,
            received: initial_done.min(total),
            total: Some(total),
            done: false,
            error: None,
        });
    }

    let prefer_direct = should_prefer_direct(url);
    let final_url = Arc::new(probe.final_url);
    let orig_url = Arc::new(url.to_string());
    let opts_arc = Arc::new(opts);
    let aborted = Arc::new(AtomicBool::new(false));
    let reporter_done = Arc::new(AtomicBool::new(false));

    let worker_count = opts_arc.concurrency.clamp(1, num_chunks.max(1));

    let workers_fut = futures_util::future::try_join_all((0..worker_count).map(|_| {
        let queue = &queue;
        let meta_state = &meta_state;
        let meta_path = &meta_path;
        let done_bytes = &done_bytes;
        let inflight_bytes = &inflight_bytes;
        let file_handle = &file_handle;
        let final_url = &final_url;
        let orig_url = &orig_url;
        let opts_ref = opts_arc.as_ref();
        let watch_tx = &watch_tx;
        let aborted = &aborted;
        let initial_fallback = probe.used_fallback_client;

        async move {
            loop {
                if cancel.load(Ordering::Relaxed) {
                    aborted.store(true, Ordering::Relaxed);
                    bail!("已取消");
                }
                if aborted.load(Ordering::Relaxed) {
                    bail!("下载已中止");
                }
                let idx = { queue.lock().pop_front() };
                let Some(idx) = idx else {
                    break;
                };
                let (start, end) = chunk_bounds(idx, chunk_size, total);
                let data = match fetch_chunk_with_retry(
                    orig_url,
                    final_url,
                    prefer_direct,
                    initial_fallback,
                    start,
                    end,
                    opts_ref,
                    cancel,
                    inflight_bytes,
                )
                .await
                {
                    Ok(d) => d,
                    Err(e) => {
                        aborted.store(true, Ordering::Relaxed);
                        return Err(e);
                    }
                };
                let len = data.len() as u64;
                let fh = file_handle.clone();
                tokio::task::spawn_blocking(move || -> Result<()> {
                    let mut f = fh.lock().map_err(|_| anyhow!("写入文件锁异常"))?;
                    f.seek(SeekFrom::Start(start))?;
                    f.write_all(&data)?;
                    Ok(())
                })
                .await??;

                let cur_done = done_bytes.fetch_add(len, Ordering::Relaxed) + len;
                let contig = {
                    let mut m = meta_state.lock();
                    m.done_chunks[idx] = true;
                    if opts_ref.keep_partial_on_interrupt {
                        save_meta(meta_path, &m);
                    }
                    contiguous_bytes(&m.done_chunks, chunk_size, total)
                };
                if let Some(tx) = watch_tx {
                    let cur_rec = (cur_done + inflight_bytes.load(Ordering::Relaxed)).min(total);
                    let _ = tx.send(DownloadProgress {
                        contiguous: contig,
                        received: cur_rec,
                        total: Some(total),
                        done: false,
                        error: None,
                    });
                }
            }
            Ok::<(), anyhow::Error>(())
        }
    }));

    let reporter_fut = async {
        while !reporter_done.load(Ordering::Relaxed) {
            tokio::time::sleep(Duration::from_millis(200)).await;
            if reporter_done.load(Ordering::Relaxed) {
                break;
            }
            let rec = (done_bytes.load(Ordering::Relaxed) + inflight_bytes.load(Ordering::Relaxed)).min(total);
            progress(rec, Some(total));
        }
        progress(done_bytes.load(Ordering::Relaxed).min(total), Some(total));
    };

    let (res, _) = tokio::join!(
        async {
            let r = workers_fut.await;
            reporter_done.store(true, Ordering::Relaxed);
            r
        },
        reporter_fut
    );

    if let Err(err) = res {
        {
            let m = meta_state.lock();
            if opts_arc.keep_partial_on_interrupt {
                save_meta(&meta_path, &m);
            }
        }
        drop(file_handle);
        if !opts_arc.keep_partial_on_interrupt {
            let _ = tokio::fs::remove_file(&part_path).await;
            let _ = tokio::fs::remove_file(&meta_path).await;
        }
        if let Some(tx) = &watch_tx {
            let _ = tx.send(DownloadProgress {
                contiguous: {
                    let m = meta_state.lock();
                    contiguous_bytes(&m.done_chunks, chunk_size, total)
                },
                received: done_bytes.load(Ordering::Relaxed).min(total),
                total: Some(total),
                done: false,
                error: Some(err.to_string()),
            });
        }
        return Err(err);
    }

    {
        let fh = file_handle.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            let mut f = fh.lock().map_err(|_| anyhow!("写入文件锁异常"))?;
            f.flush()?;
            Ok(())
        })
        .await??;
    }
    drop(file_handle);

    let _ = tokio::fs::remove_file(&meta_path).await;
    tokio::fs::rename(&part_path, dest).await?;
    if let Some(tx) = &watch_tx {
        let _ = tx.send(DownloadProgress {
            contiguous: total,
            received: total,
            total: Some(total),
            done: true,
            error: None,
        });
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Debug, Clone)]
struct SingleResumeMeta {
    url: String,
    total: Option<u64>,
    etag: Option<String>,
    last_modified: Option<String>,
}

#[allow(clippy::too_many_arguments)]
async fn download_single(
    url: &str,
    dest: &Path,
    mut probe: ProbeInfo,
    cancel: &AtomicBool,
    opts: DownloadOptions,
    mut progress: impl FnMut(u64, Option<u64>),
    watch_tx: Option<watch::Sender<DownloadProgress>>,
) -> Result<()> {
    let (part_path, meta_path) = sidecar_paths(dest);
    let prefer_direct = should_prefer_direct(url);
    let mut use_fallback = probe.used_fallback_client;
    let mut target_url = probe.final_url.clone();
    let mut total = probe.total;
    let mut received = 0u64;

    if opts.keep_partial_on_interrupt && probe.supports_range {
        if let Ok(raw) = std::fs::read(&meta_path) {
            if let Ok(m) = serde_json::from_slice::<SingleResumeMeta>(&raw) {
                if m.url == url
                    && validators_compatible(m.etag.as_deref(), probe.etag.as_deref())
                    && validators_compatible(m.last_modified.as_deref(), probe.last_modified.as_deref())
                {
                    if let Ok(md) = std::fs::metadata(&part_path) {
                        if md.len() > 0 && total.is_none_or(|t| md.len() <= t) {
                            received = md.len();
                        }
                    }
                }
            }
        }
    }

    let mut initial_resp = if received == 0 {
        probe.full_response.take()
    } else {
        None
    };

    let mut last_err = anyhow!("下载失败");

    for attempt in 0..4u64 {
        if cancel.load(Ordering::Relaxed) {
            if !opts.keep_partial_on_interrupt {
                let _ = tokio::fs::remove_file(&part_path).await;
                let _ = tokio::fs::remove_file(&meta_path).await;
            }
            if let Some(tx) = &watch_tx {
                let _ = tx.send(DownloadProgress {
                    contiguous: received,
                    received,
                    total,
                    done: false,
                    error: Some("已取消".to_string()),
                });
            }
            bail!("已取消");
        }
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(350 * attempt)).await;
        }

        let res = if let Some(r) = initial_resp.take() {
            r
        } else {
            let client = choose_client(prefer_direct, use_fallback);
            let mut req = apply_headers(client.get(&target_url), &opts.headers);
            if received > 0 {
                req = req.header("Range", format!("bytes={received}-"));
            }
            match tokio::time::timeout(opts.stall_timeout, req.send()).await {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    last_err = e.into();
                    use_fallback = !use_fallback;
                    continue;
                }
                Err(_) => {
                    last_err = anyhow!("连接超时");
                    use_fallback = !use_fallback;
                    continue;
                }
            }
        };

        let status = res.status().as_u16();
        if !res.status().is_success() {
            if received > 0 && status == 416 {
                received = 0;
                let _ = tokio::fs::remove_file(&part_path).await;
                let _ = tokio::fs::remove_file(&meta_path).await;
                continue;
            }
            if status == 403 || status == 410 {
                target_url = url.to_string();
            }
            last_err = anyhow!("下载失败（{}）", status);
            use_fallback = !use_fallback;
            if status < 500 && status != 429 && status != 403 && status != 410 && attempt >= 1 {
                break;
            }
            continue;
        }

        let is_partial = status == 206;
        if !is_partial {
            received = 0;
            total = res.content_length().or(total);
        } else if total.is_none() {
            total = res.content_length().map(|len| received + len);
        }

        if opts.keep_partial_on_interrupt {
            let sm = SingleResumeMeta {
                url: url.to_string(),
                total,
                etag: probe.etag.clone(),
                last_modified: probe.last_modified.clone(),
            };
            if let Ok(json) = serde_json::to_vec(&sm) {
                let _ = std::fs::write(&meta_path, json);
            }
        }

        let mut file = if is_partial && received > 0 {
            use tokio::io::AsyncSeekExt;
            let mut f = tokio::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .open(&part_path)
                .await?;
            f.seek(SeekFrom::Start(received)).await?;
            f
        } else {
            tokio::fs::File::create(&part_path).await?
        };

        let mut stream = res.bytes_stream();
        let started = Instant::now();
        let attempt_start_bytes = received;
        let mut last_emit = Instant::now();
        let mut last_emit_bytes = received;
        let mut failed_mid = false;

        loop {
            if cancel.load(Ordering::Relaxed) {
                file.flush().await?;
                drop(file);
                if !opts.keep_partial_on_interrupt {
                    let _ = tokio::fs::remove_file(&part_path).await;
                    let _ = tokio::fs::remove_file(&meta_path).await;
                }
                if let Some(tx) = &watch_tx {
                    let _ = tx.send(DownloadProgress {
                        contiguous: received,
                        received,
                        total,
                        done: false,
                        error: Some("已取消".to_string()),
                    });
                }
                bail!("已取消");
            }
            let next = match tokio::time::timeout(opts.stall_timeout, stream.next()).await {
                Ok(item) => item,
                Err(_) => {
                    last_err = anyhow!("下载停滞超时");
                    failed_mid = true;
                    break;
                }
            };
            let Some(chunk_res) = next else {
                break;
            };
            match chunk_res {
                Ok(bytes) => {
                    file.write_all(&bytes).await?;
                    received += bytes.len() as u64;
                    if last_emit.elapsed() >= Duration::from_millis(200)
                        || received.saturating_sub(last_emit_bytes) >= 128 * 1024
                    {
                        file.flush().await?;
                        progress(received, total);
                        if let Some(tx) = &watch_tx {
                            let _ = tx.send(DownloadProgress {
                                contiguous: received,
                                received,
                                total,
                                done: false,
                                error: None,
                            });
                        }
                        last_emit = Instant::now();
                        last_emit_bytes = received;
                    }
                    if attempt < 3 {
                        let elapsed = started.elapsed();
                        if elapsed >= opts.low_speed_window {
                            let got_this = received.saturating_sub(attempt_start_bytes);
                            let avg_bps = (got_this as f64 / elapsed.as_secs_f64()) as u64;
                            if avg_bps < opts.low_speed_limit_bps {
                                last_err = anyhow!("下载速度过慢，正在重试");
                                failed_mid = true;
                                break;
                            }
                        }
                    }
                }
                Err(e) => {
                    last_err = e.into();
                    failed_mid = true;
                    break;
                }
            }
        }

        file.flush().await?;
        drop(file);

        if failed_mid {
            use_fallback = !use_fallback;
            continue;
        }
        if let Some(t) = total {
            if received < t {
                last_err = anyhow!("下载不完整");
                use_fallback = !use_fallback;
                continue;
            }
        }

        let _ = tokio::fs::remove_file(&meta_path).await;
        tokio::fs::rename(&part_path, dest).await?;
        progress(received, total);
        if let Some(tx) = &watch_tx {
            let _ = tx.send(DownloadProgress {
                contiguous: received,
                received,
                total: total.or(Some(received)),
                done: true,
                error: None,
            });
        }
        return Ok(());
    }

    if !opts.keep_partial_on_interrupt {
        let _ = tokio::fs::remove_file(&part_path).await;
        let _ = tokio::fs::remove_file(&meta_path).await;
    }
    if let Some(tx) = &watch_tx {
        let _ = tx.send(DownloadProgress {
            contiguous: received,
            received,
            total,
            done: false,
            error: Some(last_err.to_string()),
        });
    }
    Err(last_err)
}

/// Checks whether an audio file prefix can be decoded sequentially as bytes arrive.
/// For MP4/M4A/MOV, returns `true` only when the `moov` atom starts before `mdat` (faststart).
pub fn is_streamable_prefix(ext: &str, head: &[u8]) -> bool {
    let low = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    match low.as_str() {
        "mp3" | "aac" | "ogg" | "wav" | "flac" => true,
        "m4a" | "mp4" | "mov" => {
            let mut pos = 0usize;
            while pos + 8 <= head.len() {
                let size32 = u32::from_be_bytes([
                    head[pos],
                    head[pos + 1],
                    head[pos + 2],
                    head[pos + 3],
                ]) as u64;
                let kind = &head[pos + 4..pos + 8];
                let (box_size, hdr_len) = if size32 == 1 {
                    if pos + 16 > head.len() {
                        return false;
                    }
                    let ext_size = u64::from_be_bytes([
                        head[pos + 8],
                        head[pos + 9],
                        head[pos + 10],
                        head[pos + 11],
                        head[pos + 12],
                        head[pos + 13],
                        head[pos + 14],
                        head[pos + 15],
                    ]);
                    (ext_size, 16u64)
                } else if size32 == 0 {
                    break;
                } else {
                    (size32, 8u64)
                };
                if box_size < hdr_len {
                    return false;
                }
                if kind == b"moov" {
                    return true;
                }
                if kind == b"mdat" {
                    return false;
                }
                let next = (pos as u64).saturating_add(box_size);
                if next > head.len() as u64 {
                    return false;
                }
                pos = next as usize;
            }
            false
        }
        _ => false,
    }
}

/// Blocking `Read` / `MediaSource` that tails a `.part` file up to `DownloadProgress::contiguous`.
pub struct StreamingPartSource {
    file: std::fs::File,
    pos: u64,
    total: Option<u64>,
    rx: watch::Receiver<DownloadProgress>,
    cancel: Arc<AtomicBool>,
    rt: tokio::runtime::Handle,
}

impl StreamingPartSource {
    pub fn open(
        part_path: &Path,
        total: Option<u64>,
        rx: watch::Receiver<DownloadProgress>,
        cancel: Arc<AtomicBool>,
        rt: tokio::runtime::Handle,
    ) -> Result<Self> {
        let file = std::fs::File::open(part_path)?;
        Ok(Self {
            file,
            pos: 0,
            total,
            rx,
            cancel,
            rt,
        })
    }
}

impl Read for StreamingPartSource {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        loop {
            if self.cancel.load(Ordering::Relaxed) {
                return Err(std::io::Error::new(ErrorKind::Interrupted, "已取消"));
            }
            let st = self.rx.borrow().clone();
            if self.pos < st.contiguous {
                let avail = (st.contiguous - self.pos) as usize;
                let want = buf.len().min(avail);
                self.file.seek(SeekFrom::Start(self.pos))?;
                let n = self.file.read(&mut buf[..want])?;
                if n > 0 {
                    self.pos += n as u64;
                    return Ok(n);
                }
                if st.done {
                    return Ok(0);
                }
            } else if st.done {
                return Ok(0);
            } else if let Some(err) = st.error {
                return Err(std::io::Error::other(err));
            }

            let wait_res = self
                .rt
                .block_on(async { tokio::time::timeout(Duration::from_millis(200), self.rx.changed()).await });
            if let Ok(Err(_closed)) = wait_res {
                let final_st = self.rx.borrow().clone();
                if self.pos < final_st.contiguous {
                    continue;
                }
                if let Some(err) = final_st.error {
                    return Err(std::io::Error::other(err));
                }
                return Ok(0);
            }
        }
    }
}

impl Seek for StreamingPartSource {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let contig = self.rx.borrow().contiguous;
        let next = match pos {
            SeekFrom::Start(p) => p,
            SeekFrom::Current(d) => {
                if d >= 0 {
                    self.pos.saturating_add(d as u64)
                } else {
                    self.pos.saturating_sub(d.unsigned_abs())
                }
            }
            SeekFrom::End(_) => {
                return Err(std::io::Error::new(
                    ErrorKind::Unsupported,
                    "流式下载不支持从末尾定位",
                ));
            }
        };
        if next > contig {
            return Err(std::io::Error::new(
                ErrorKind::UnexpectedEof,
                "目标字节尚未下载",
            ));
        }
        self.pos = next;
        Ok(self.pos)
    }
}

impl MediaSource for StreamingPartSource {
    fn is_seekable(&self) -> bool {
        false
    }

    fn byte_len(&self) -> Option<u64> {
        self.total
    }
}

pub struct DecodedBatch {
    pub index: usize,
    pub offset_secs: f64,
    pub samples: Vec<f32>,
}

/// Decodes a progressively downloaded `.part` file in a single pass and emits silence-aligned 16 kHz mono batches.
/// Returns total decoded duration in seconds.
#[allow(clippy::too_many_arguments)]
pub fn decode_16k_streaming(
    part_path: PathBuf,
    ext: Option<String>,
    total: Option<u64>,
    mut rx: watch::Receiver<DownloadProgress>,
    cancel: Arc<AtomicBool>,
    rt: tokio::runtime::Handle,
    first_batch_secs: f64,
    batch_secs: f64,
    max_batch_secs: f64,
    tx: mpsc::Sender<DecodedBatch>,
) -> Result<f64> {
    use symphonia::core::{
        audio::SampleBuffer,
        codecs::{DecoderOptions, CODEC_TYPE_NULL},
        errors::Error,
        formats::FormatOptions,
        meta::MetadataOptions,
        probe::Hint,
    };

    // Wait until the `.part` file exists and has initial data.
    loop {
        if cancel.load(Ordering::Relaxed) {
            bail!("已取消");
        }
        let st = rx.borrow().clone();
        if part_path.is_file() && (st.contiguous > 0 || st.done) {
            break;
        }
        if st.done {
            bail!("未找到音频文件");
        }
        if let Some(err) = st.error {
            bail!("{err}");
        }
        let _ = rt.block_on(async { tokio::time::timeout(Duration::from_millis(150), rx.changed()).await });
    }

    let source = StreamingPartSource::open(&part_path, total, rx, cancel.clone(), rt.clone())?;
    let mss = MediaSourceStream::new(Box::new(source), Default::default());
    let mut hint = Hint::new();
    if let Some(ref e) = ext {
        if !e.is_empty() {
            hint.with_extension(e);
        }
    }
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| anyhow!("无法识别音频格式：{e}"))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL && t.codec_params.sample_rate.is_some())
        .ok_or_else(|| anyhow!("没有音轨"))?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| anyhow!("不支持的音频编码：{e}"))?;

    let mut resampler: Option<crate::asr::Resampler> = None;
    let mut buf: Option<SampleBuffer<f32>> = None;
    let mut mono: Vec<f32> = Vec::new();
    let mut pending: Vec<f32> = Vec::new();
    let mut batch_index = 0usize;
    let mut offset_secs = 0.0f64;

    let first_target = first_batch_secs.max(4.0);
    let first_max = (first_target * 1.5).max(first_target + 5.0);
    let next_target = batch_secs.max(10.0);
    let next_max = max_batch_secs.max(next_target + 2.0);

    loop {
        if cancel.load(Ordering::Relaxed) {
            bail!("已取消");
        }
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(e)) if e.kind() == ErrorKind::UnexpectedEof => break,
            Err(Error::IoError(e)) if e.kind() == ErrorKind::Interrupted => bail!("已取消"),
            Err(Error::ResetRequired) => break,
            Err(e) => return Err(anyhow!("读取音频失败：{e}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(Error::DecodeError(_)) => continue,
            Err(e) => return Err(anyhow!("解码失败：{e}")),
        };
        let spec = *decoded.spec();
        let channels = spec.channels.count().max(1);
        if buf.as_ref().is_none_or(|b| b.capacity() < decoded.capacity() * channels) {
            buf = Some(SampleBuffer::new(decoded.capacity() as u64, spec));
        }
        let b = buf.as_mut().unwrap();
        b.copy_interleaved_ref(decoded);
        mono.clear();
        mono.extend(
            b.samples()
                .chunks(channels)
                .map(|frame| frame.iter().sum::<f32>() / channels as f32),
        );
        let r = resampler.get_or_insert_with(|| crate::asr::Resampler::new(spec.rate, 16_000));
        for &x in &mono {
            r.push(x);
        }
        r.take_ready(&mut pending);

        let (cur_target, cur_max) = if batch_index == 0 {
            (first_target, first_max)
        } else {
            (next_target, next_max)
        };
        let target_samples = (cur_target * 16_000.0) as usize;
        if pending.len() >= target_samples {
            let pending_secs = pending.len() as f64 / 16_000.0;
            let cut = if pending_secs >= cur_max {
                pending.len()
            } else {
                crate::vad::find_silence_cut(
                    &pending,
                    16_000,
                    cur_target * 0.7,
                    pending_secs,
                    cur_target,
                )
            };
            let batch: Vec<f32> = pending.drain(..cut).collect();
            let dur = batch.len() as f64 / 16_000.0;
            if rt
                .block_on(tx.send(DecodedBatch {
                    index: batch_index,
                    offset_secs,
                    samples: batch,
                }))
                .is_err()
            {
                bail!("已取消");
            }
            offset_secs += dur;
            batch_index += 1;
        }
    }

    if let Some(r) = resampler {
        let tail = r.finish();
        pending.extend_from_slice(&tail);
    }
    if !pending.is_empty() {
        let dur = pending.len() as f64 / 16_000.0;
        let _ = rt.block_on(tx.send(DecodedBatch {
            index: batch_index,
            offset_secs,
            samples: pending,
        }));
        offset_secs += dur;
    }

    Ok(offset_secs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_http_req(stream: &mut tokio::net::TcpStream) -> String {
        let mut buf = vec![0u8; 4096];
        let mut out = Vec::new();
        loop {
            let n = stream.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
            if out.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    fn parse_range_header(req: &str) -> Option<(u64, Option<u64>)> {
        for line in req.lines() {
            if let Some((k, v)) = line.split_once(':') {
                if k.eq_ignore_ascii_case("range") {
                    let spec = v.trim().strip_prefix("bytes=")?;
                    let (a, b) = spec.split_once('-')?;
                    let start = a.parse::<u64>().ok()?;
                    let end = if b.is_empty() { None } else { b.parse::<u64>().ok() };
                    return Some((start, end));
                }
            }
        }
        None
    }

    #[test]
    fn prefer_direct_routing_rules() {
        assert!(should_prefer_direct("https://media.xyzcdn.net/ep/1.m4a"));
        assert!(should_prefer_direct("https://aod.cos.tx.xmcdn.com/group1/1.mp3"));
        assert!(should_prefer_direct("https://hf-mirror.com/repo/model.gguf"));
        assert!(should_prefer_direct("http://127.0.0.1:8080/audio.mp3"));
        assert!(should_prefer_direct("http://localhost:9000/a.wav"));
        assert!(!should_prefer_direct("https://traffic.megaphone.fm/test.mp3"));
        assert!(!should_prefer_direct("https://cdn.simplecast.com/audio/ep.mp3"));
        assert!(!should_prefer_direct("https://rr1---sn-a5mlrnld.googlevideo.com/videoplayback"));
    }

    #[test]
    fn speed_status_formatting() {
        let s = format_download_status("正在下载音频", 12 * 1024 * 1024, Some(24 * 1024 * 1024), 2.5 * 1024.0 * 1024.0);
        assert_eq!(s, "正在下载音频 50% · 12.0 MB / 24.0 MB · 2.5 MB/s");
        let s2 = format_download_status("正在下载音频", 512 * 1024, None, 0.0);
        assert_eq!(s2, "正在下载音频 512 KB");
    }

    #[test]
    fn is_streamable_prefix_detects_faststart_and_tail_moov() {
        assert!(is_streamable_prefix("mp3", b"ID3\x04"));
        assert!(is_streamable_prefix("wav", b"RIFF"));
        assert!(is_streamable_prefix("ogg", b"OggS"));

        // ftyp (16 bytes) + moov (12 bytes) + mdat (16 bytes) => faststart!
        let mut fast = Vec::new();
        fast.extend_from_slice(&16u32.to_be_bytes());
        fast.extend_from_slice(b"ftyp");
        fast.extend_from_slice(&[0u8; 8]);
        fast.extend_from_slice(&12u32.to_be_bytes());
        fast.extend_from_slice(b"moov");
        fast.extend_from_slice(&[0u8; 4]);
        fast.extend_from_slice(&16u32.to_be_bytes());
        fast.extend_from_slice(b"mdat");
        fast.extend_from_slice(&[0u8; 8]);
        assert!(is_streamable_prefix("m4a", &fast));

        // ftyp (16 bytes) + mdat (16 bytes) + moov (12 bytes) => tail moov!
        let mut tail = Vec::new();
        tail.extend_from_slice(&16u32.to_be_bytes());
        tail.extend_from_slice(b"ftyp");
        tail.extend_from_slice(&[0u8; 8]);
        tail.extend_from_slice(&16u32.to_be_bytes());
        tail.extend_from_slice(b"mdat");
        tail.extend_from_slice(&[0u8; 8]);
        tail.extend_from_slice(&12u32.to_be_bytes());
        tail.extend_from_slice(b"moov");
        tail.extend_from_slice(&[0u8; 4]);
        assert!(!is_streamable_prefix("m4a", &tail));
    }

    #[tokio::test]
    async fn parallel_range_download_and_checksum() {
        let payload: Arc<Vec<u8>> = Arc::new((0..(512 * 1024)).map(|i| (i * 31 % 251) as u8).collect());
        let range_hits = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let srv_payload = payload.clone();
        let srv_hits = range_hits.clone();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let data = srv_payload.clone();
                let hits = srv_hits.clone();
                tokio::spawn(async move {
                    let req = read_http_req(&mut sock).await;
                    if let Some((s, e_opt)) = parse_range_header(&req) {
                        hits.fetch_add(1, Ordering::Relaxed);
                        let end = e_opt.unwrap_or(data.len() as u64 - 1).min(data.len() as u64 - 1);
                        let slice = &data[s as usize..=end as usize];
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {s}-{end}/{}\r\nContent-Length: {}\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n",
                            data.len(),
                            slice.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(slice).await;
                    } else {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(&data).await;
                    }
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("ep.bin");
        let opts = DownloadOptions {
            chunk_size: 64 * 1024,
            parallel_min_bytes: 128 * 1024,
            concurrency: 4,
            ..Default::default()
        };
        let url = format!("http://{addr}/ep.bin");
        download_file(&url, &dest, &AtomicBool::new(false), opts, |_, _| {}).await.unwrap();
        srv.abort();

        let got = std::fs::read(&dest).unwrap();
        assert_eq!(got, *payload);
        assert!(range_hits.load(Ordering::Relaxed) >= 8);
        let (part, meta) = sidecar_paths(&dest);
        assert!(!part.exists());
        assert!(!meta.exists());
    }

    #[tokio::test]
    async fn parallel_download_resumes_after_cancel() {
        let payload: Arc<Vec<u8>> = Arc::new((0..(512 * 1024)).map(|i| (i * 17 % 241) as u8).collect());
        let served_chunks = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let cancel = Arc::new(AtomicBool::new(false));
        let srv_payload = payload.clone();
        let srv_served = served_chunks.clone();
        let srv_cancel = cancel.clone();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let data = srv_payload.clone();
                let served = srv_served.clone();
                let cancel_flag = srv_cancel.clone();
                tokio::spawn(async move {
                    let req = read_http_req(&mut sock).await;
                    if let Some((s, e_opt)) = parse_range_header(&req) {
                        let end = e_opt.unwrap_or(data.len() as u64 - 1).min(data.len() as u64 - 1);
                        let slice = &data[s as usize..=end as usize];
                        let n = if slice.len() > 1 {
                            served.fetch_add(1, Ordering::Relaxed) + 1
                        } else {
                            0
                        };
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {s}-{end}/{}\r\nContent-Length: {}\r\nETag: \"r1\"\r\nConnection: close\r\n\r\n",
                            data.len(),
                            slice.len()
                        );
                        if n == 4 && !cancel_flag.swap(true, Ordering::Relaxed) {
                            // Guaranteed after chunks 1..=3 finished and saved in `.part.meta`.
                            let _ = sock.write_all(hdr.as_bytes()).await;
                            let _ = sock.write_all(&slice[..1]).await;
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            return;
                        }
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(slice).await;
                    }
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("resume.bin");
        let opts = DownloadOptions {
            chunk_size: 64 * 1024,
            parallel_min_bytes: 128 * 1024,
            concurrency: 1,
            keep_partial_on_interrupt: true,
            ..Default::default()
        };
        let url = format!("http://{addr}/resume.bin");
        let first = download_file(&url, &dest, &cancel, opts.clone(), |_, _| {}).await;
        assert!(first.is_err());

        let (part, meta) = sidecar_paths(&dest);
        assert!(part.exists());
        assert!(meta.exists());

        let hits_before_resume = served_chunks.load(Ordering::Relaxed);
        assert!(hits_before_resume >= 3 && hits_before_resume < 8);
        served_chunks.store(0, Ordering::Relaxed);

        let cancel2 = AtomicBool::new(false);
        download_file(&url, &dest, &cancel2, opts, |_, _| {}).await.unwrap();
        srv.abort();

        let resume_hits = served_chunks.load(Ordering::Relaxed);
        assert_eq!(resume_hits, 5, "should only fetch the 5 remaining chunks on resume");
        assert_eq!(std::fs::read(&dest).unwrap(), *payload);
        assert!(!part.exists());
        assert!(!meta.exists());
    }

    #[tokio::test]
    async fn single_stream_fallback_when_range_ignored() {
        let payload: Arc<Vec<u8>> = Arc::new((0..(200 * 1024)).map(|i| (i % 253) as u8).collect());
        let requests = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let srv_payload = payload.clone();
        let srv_reqs = requests.clone();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let data = srv_payload.clone();
                let reqs = srv_reqs.clone();
                tokio::spawn(async move {
                    let _ = read_http_req(&mut sock).await;
                    reqs.fetch_add(1, Ordering::Relaxed);
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        data.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&data).await;
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("single.bin");
        let url = format!("http://{addr}/single.bin");
        download_file(&url, &dest, &AtomicBool::new(false), DownloadOptions::default(), |_, _| {})
            .await
            .unwrap();
        srv.abort();

        assert_eq!(requests.load(Ordering::Relaxed), 1, "should reuse probe 200 OK response");
        assert_eq!(std::fs::read(&dest).unwrap(), *payload);
    }

    #[tokio::test]
    async fn stall_timeout_triggers_retry_and_succeeds() {
        let payload: Arc<Vec<u8>> = Arc::new((0..(64 * 1024)).map(|i| (i % 199) as u8).collect());
        let req_count = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let srv_payload = payload.clone();
        let srv_cnt = req_count.clone();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let data = srv_payload.clone();
                let cnt = srv_cnt.clone();
                tokio::spawn(async move {
                    let req = read_http_req(&mut sock).await;
                    let n = cnt.fetch_add(1, Ordering::Relaxed);
                    if n == 0 && parse_range_header(&req).is_some() {
                        // Reply 206 for probe quickly.
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/{}\r\nContent-Length: 1\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(&data[..1]).await;
                    } else if n == 1 {
                        // Stall mid-body beyond stall_timeout.
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(&data[..1024]).await;
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    } else {
                        let start = parse_range_header(&req).map(|(s, _)| s as usize).unwrap_or(0);
                        let slice = &data[start..];
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len() - 1,
                            data.len(),
                            slice.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(slice).await;
                    }
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("stall.bin");
        let opts = DownloadOptions {
            stall_timeout: Duration::from_millis(300),
            ..Default::default()
        };
        let url = format!("http://{addr}/stall.bin");
        download_file(&url, &dest, &AtomicBool::new(false), opts, |_, _| {}).await.unwrap();
        srv.abort();

        assert_eq!(std::fs::read(&dest).unwrap(), *payload);
        assert!(req_count.load(Ordering::Relaxed) >= 3);
    }

    #[tokio::test]
    async fn streaming_part_source_emits_first_batch_before_download_finishes() {
        let rate = 16_000usize;
        let total_secs = 70usize;
        let samples: Vec<f32> = (0..(rate * total_secs))
            .map(|i| ((i as f32 * 0.05).sin()) * 0.25)
            .collect();
        let wav = crate::cloud::wav_bytes(&samples, rate as u32);
        let dir = tempfile::tempdir().unwrap();
        let part = dir.path().join(".stream.wav.part");

        let split = wav.len() / 2;
        std::fs::write(&part, &wav[..split]).unwrap();

        let (watch_tx, watch_rx) = watch::channel(DownloadProgress {
            contiguous: split as u64,
            received: split as u64,
            total: Some(wav.len() as u64),
            done: false,
            error: None,
        });
        let (batch_tx, mut batch_rx) = mpsc::channel(4);
        let cancel = Arc::new(AtomicBool::new(false));
        let rt = tokio::runtime::Handle::current();

        let wav_len = wav.len() as u64;
        let dec_part = part.clone();
        let dec_cancel = cancel.clone();
        let dec_handle = tokio::task::spawn_blocking(move || {
            decode_16k_streaming(
                dec_part,
                Some("wav".to_string()),
                Some(wav_len),
                watch_rx,
                dec_cancel,
                rt,
                20.0,
                25.0,
                35.0,
                batch_tx,
            )
        });

        // Batch 0 MUST arrive while the second half is still missing.
        let first = tokio::time::timeout(Duration::from_secs(5), batch_rx.recv())
            .await
            .expect("first batch timed out before download completed")
            .expect("batch channel closed early");
        assert_eq!(first.index, 0);
        assert!((first.offset_secs - 0.0).abs() < 1e-6);
        assert!(first.samples.len() >= 14 * rate);

        // Now finish writing the second half and mark done.
        {
            let mut f = std::fs::OpenOptions::new().write(true).open(&part).unwrap();
            f.seek(SeekFrom::Start(split as u64)).unwrap();
            f.write_all(&wav[split..]).unwrap();
            f.flush().unwrap();
        }
        let _ = watch_tx.send(DownloadProgress {
            contiguous: wav.len() as u64,
            received: wav.len() as u64,
            total: Some(wav.len() as u64),
            done: true,
            error: None,
        });

        let mut total_samples = first.samples.len();
        while let Some(b) = batch_rx.recv().await {
            total_samples += b.samples.len();
        }
        let total_dur = dec_handle.await.unwrap().unwrap();
        assert!((total_dur - total_secs as f64).abs() < 0.5, "got {total_dur}");
        assert!(
            ((total_samples as f64 / rate as f64) - total_secs as f64).abs() < 0.5,
            "samples mismatch"
        );
    }
}
