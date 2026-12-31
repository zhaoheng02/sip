//! [INPUT]: Extracted MCP tool media (`RemoteUrl` / `Base64`), inline MCP-UI HTML, and `SipState::data_dir`.
//! [OUTPUT]: `materialize_mcp_artifacts` (persists media under `data_dir/mcp-media/` & inline HTML under `data_dir/mcp-apps-cache/` and emits `sip-image`, `sip-video`, `sip-audio`, `sip-file`, `sip-mcp-app` fenced blocks) and `read_cached_inline_app`.
//! [POS]: Persistent cache and artifact adapter between external MCP tool outputs and Sip's native chat cards / MCP Apps host.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::transport::{ExtractedMcpMedia, McpMediaSource, RemoteCallOutcome};
use crate::http_client;
use crate::state::SipState;
use anyhow::{Context, Result, anyhow};
use base64::Engine;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;

const MEDIA_DIR_NAME: &str = "mcp-media";
const APPS_CACHE_DIR_NAME: &str = "mcp-apps-cache";
const FETCH_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_CONCURRENT_FETCHES: usize = 4;
const MAX_IMAGE_BYTES: usize = 25 * 1024 * 1024;
const MAX_AUDIO_BYTES: usize = 60 * 1024 * 1024;
const MAX_VIDEO_BYTES: usize = 120 * 1024 * 1024;
const MAX_FILE_BYTES: usize = 50 * 1024 * 1024;
const MAX_TOOL_RESULT_JSON_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Default)]
pub struct MaterializedMcpArtifacts {
    /// `(dedup_key, fenced_markdown_block)` entries to append to assistant reply.
    pub artifact_blocks: Vec<(String, String)>,
    pub media_count: usize,
    pub has_ui_app: bool,
}

fn media_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(MEDIA_DIR_NAME)
}

fn apps_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(APPS_CACHE_DIR_NAME)
}

fn hash_hex_16(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex::encode(&digest[..8])
}

fn max_bytes_for_kind(kind: &str) -> usize {
    match kind {
        "image" => MAX_IMAGE_BYTES,
        "audio" => MAX_AUDIO_BYTES,
        "video" => MAX_VIDEO_BYTES,
        _ => MAX_FILE_BYTES,
    }
}

fn sniff_ext_for_kind(bytes: &[u8], content_type: Option<&str>, url_or_name: &str, kind: &str) -> (&'static str, &'static str) {
    if kind == "file" {
        if bytes.starts_with(b"%PDF") {
            return ("application/pdf", "pdf");
        }
        if bytes.len() >= 4 && bytes.starts_with(&[0x50, 0x4B, 0x03, 0x04]) {
            let lower = url_or_name.to_ascii_lowercase();
            if lower.contains(".docx") {
                return ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx");
            }
            if lower.contains(".xlsx") {
                return ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx");
            }
            if lower.contains(".pptx") {
                return ("application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx");
            }
            if lower.contains(".epub") {
                return ("application/epub+zip", "epub");
            }
            return ("application/zip", "zip");
        }
        if let Some(ct_raw) = content_type {
            let ct = ct_raw.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
            match ct.as_str() {
                "application/pdf" => return ("application/pdf", "pdf"),
                "application/zip" | "application/x-zip-compressed" => return ("application/zip", "zip"),
                "text/csv" => return ("text/csv", "csv"),
                "model/gltf-binary" => return ("model/gltf-binary", "glb"),
                "audio/midi" => return ("audio/midi", "mid"),
                "text/plain" => return ("text/plain", "txt"),
                "application/json" => return ("application/json", "json"),
                _ => {}
            }
        }
        let lower_path = reqwest::Url::parse(url_or_name)
            .ok()
            .map(|u| u.path().to_ascii_lowercase())
            .unwrap_or_else(|| url_or_name.split(['?', '#']).next().unwrap_or("").to_ascii_lowercase());
        for (suffix, pair) in [
            (".pdf", ("application/pdf", "pdf")),
            (".zip", ("application/zip", "zip")),
            (".tar.gz", ("application/gzip", "tar.gz")),
            (".gz", ("application/gzip", "gz")),
            (".csv", ("text/csv", "csv")),
            (".glb", ("model/gltf-binary", "glb")),
            (".gltf", ("model/gltf+json", "gltf")),
            (".mid", ("audio/midi", "mid")),
            (".midi", ("audio/midi", "midi")),
            (".srt", ("text/plain", "srt")),
            (".vtt", ("text/vtt", "vtt")),
            (".docx", ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx")),
            (".xlsx", ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx")),
            (".pptx", ("application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx")),
            (".epub", ("application/epub+zip", "epub")),
        ] {
            if lower_path.ends_with(suffix) {
                return pair;
            }
        }
        return ("application/octet-stream", "bin");
    }
    crate::media_save::detect_media_mime_and_ext(bytes, content_type, url_or_name, kind)
}

fn find_cached_file(dir: &Path, key: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    let prefix = format!("{key}.");
    for entry in entries.flatten() {
        let name = entry.file_name();
        if let Some(s) = name.to_str() {
            if s.starts_with(&prefix) && entry.path().is_file() {
                return Some(entry.path());
            }
        }
    }
    None
}

fn write_bytes_atomic(dir: &Path, key: &str, ext: &str, bytes: &[u8]) -> Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let target = dir.join(format!("{key}.{ext}"));
    if target.is_file() {
        return Ok(target);
    }
    let tmp = tempfile::Builder::new()
        .prefix(".mcp-")
        .suffix(".part")
        .tempfile_in(dir)?;
    std::fs::write(tmp.path(), bytes)?;
    tmp.persist(&target).map_err(|e| e.error)?;
    Ok(target)
}

async fn persist_remote_url(
    dir: &Path,
    url: &str,
    kind: &str,
    hint_mime: Option<&str>,
) -> Option<(PathBuf, String, String, u64)> {
    if !crate::media_save::is_allowed_fetch_url(url, 0) {
        return None;
    }
    let key = hash_hex_16(url);
    if let Some(existing) = find_cached_file(dir, &key) {
        let size = std::fs::metadata(&existing).ok().map(|m| m.len()).unwrap_or(0);
        if size > 0 {
            let ext = existing
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("bin")
                .to_ascii_lowercase();
            let mime = hint_mime
                .map(str::to_string)
                .unwrap_or_else(|| sniff_ext_for_kind(&[], None, &existing.to_string_lossy(), kind).0.to_string());
            return Some((existing, mime, ext, size));
        }
    }

    let client = http_client::build_with_proxy(
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .timeout(FETCH_TIMEOUT),
    )
    .ok()?;
    let mut resp = client
        .get(url)
        .header("Accept", "*/*")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let limit = max_bytes_for_kind(kind);
    if resp.content_length().is_some_and(|cl| cl as usize > limit) {
        return None;
    }
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| hint_mime.map(str::to_string));

    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if buf.len() + chunk.len() > limit {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    if buf.is_empty() {
        return None;
    }
    // Avoid caching HTML error pages as image/audio/video.
    if kind != "file" {
        if let Some(ref c) = ct {
            let lower = c.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
            if lower == "text/html" || lower == "application/json" || lower == "application/xhtml+xml" {
                return None;
            }
        }
    }
    let (mime, ext) = sniff_ext_for_kind(&buf, ct.as_deref(), url, kind);
    let path = write_bytes_atomic(dir, &key, ext, &buf).ok()?;
    Some((path, mime.to_string(), ext.to_string(), buf.len() as u64))
}

fn persist_base64(
    dir: &Path,
    data: &str,
    mime_hint: &str,
    kind: &str,
) -> Option<(PathBuf, String, String, u64)> {
    let cleaned = data
        .trim()
        .split_once(',')
        .map(|(_, body)| body)
        .unwrap_or(data.trim());
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned)
        .ok()?;
    if bytes.is_empty() || bytes.len() > max_bytes_for_kind(kind) {
        return None;
    }
    let (mime, ext) = sniff_ext_for_kind(&bytes, Some(mime_hint), "", kind);
    let key = hash_hex_16(&hex::encode(Sha256::digest(&bytes)));
    let path = write_bytes_atomic(dir, &key, ext, &bytes).ok()?;
    Some((path, mime.to_string(), ext.to_string(), bytes.len() as u64))
}

pub fn save_inline_app_cache(
    data_dir: &Path,
    html: &str,
    mime_type: Option<&str>,
    csp: Option<&Value>,
) -> Result<String> {
    let key = format!("app-{}", hash_hex_16(html));
    let dir = apps_cache_dir(data_dir);
    std::fs::create_dir_all(&dir)?;
    let target = dir.join(format!("{key}.json"));
    let payload = json!({
        "html": html,
        "mimeType": mime_type.unwrap_or("text/html;profile=mcp-app"),
        "csp": csp.cloned().unwrap_or(Value::Null),
    });
    let bytes = serde_json::to_vec(&payload)?;
    let tmp = tempfile::Builder::new()
        .prefix(".app-")
        .suffix(".part")
        .tempfile_in(&dir)?;
    std::fs::write(tmp.path(), &bytes)?;
    tmp.persist(&target).map_err(|e| e.error)?;
    Ok(key)
}

pub fn read_cached_inline_app(data_dir: &Path, cache_key: &str) -> Result<Value> {
    let clean = cache_key.trim();
    if clean.is_empty()
        || !clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(anyhow!("无效的 MCP App 缓存键"));
    }
    let path = apps_cache_dir(data_dir).join(format!("{clean}.json"));
    let raw = std::fs::read_to_string(&path).with_context(|| "本地 MCP App 缓存已失效或不存在")?;
    let val: Value = serde_json::from_str(&raw)?;
    Ok(val)
}

fn trim_tool_result_for_storage(raw: &Value) -> Value {
    let serialized = serde_json::to_string(raw).unwrap_or_default();
    if serialized.len() <= MAX_TOOL_RESULT_JSON_BYTES {
        return raw.clone();
    }
    // Preserve structuredContent + metadata if available, stripping oversized base64 blobs
    let mut trimmed = serde_json::Map::new();
    if let Some(is_err) = raw.get("isError") {
        trimmed.insert("isError".to_string(), is_err.clone());
    }
    if let Some(meta) = raw.get("_meta") {
        trimmed.insert("_meta".to_string(), meta.clone());
    }
    if let Some(sc) = raw.get("structuredContent") {
        let sc_str = serde_json::to_string(sc).unwrap_or_default();
        if sc_str.len() <= MAX_TOOL_RESULT_JSON_BYTES {
            trimmed.insert("structuredContent".to_string(), sc.clone());
        }
    }
    if let Some(content) = raw.get("content").and_then(Value::as_array) {
        let compact: Vec<Value> = content
            .iter()
            .filter_map(|block| {
                let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
                if kind == "text" {
                    Some(block.clone())
                } else {
                    None
                }
            })
            .collect();
        if !compact.is_empty() {
            trimmed.insert("content".to_string(), Value::Array(compact));
        }
    }
    Value::Object(trimmed)
}

fn infer_aspect_ratio(width: Option<u32>, height: Option<u32>, explicit: Option<&str>) -> String {
    if let Some(r) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        if matches!(r, "1:1" | "3:4" | "4:3" | "16:9" | "9:16") {
            return r.to_string();
        }
    }
    if let (Some(w), Some(h)) = (width, height) {
        if w > 0 && h > 0 {
            let ratio = w as f64 / h as f64;
            if ratio >= 1.55 {
                return "16:9".to_string();
            }
            if ratio >= 1.15 {
                return "4:3".to_string();
            }
            if ratio <= 0.65 {
                return "9:16".to_string();
            }
            if ratio <= 0.88 {
                return "3:4".to_string();
            }
        }
    }
    "1:1".to_string()
}

fn guess_file_name(url_or_title: Option<&str>, ext: &str, fallback: &str) -> String {
    let raw = url_or_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback);
    let base = raw.rsplit('/').next().unwrap_or(raw);
    let clean = base.split(['?', '#']).next().unwrap_or(base).trim();
    if clean.is_empty() {
        format!("{fallback}.{ext}")
    } else if clean.contains('.') || ext.is_empty() {
        clean.to_string()
    } else {
        format!("{clean}.{ext}")
    }
}

#[derive(Clone, Debug)]
struct CachedMediaEntry {
    item: ExtractedMcpMedia,
    local_path: Option<PathBuf>,
    file_url: String,
    remote_url: Option<String>,
    mime_type: String,
    ext: String,
    size_bytes: u64,
}

#[allow(clippy::too_many_arguments)]
pub async fn materialize_mcp_artifacts(
    state: &SipState,
    server_id: &str,
    server_name: &str,
    raw_tool_name: &str,
    tool_args: &Value,
    tool_ui_uri: Option<&str>,
    outcome: &RemoteCallOutcome,
) -> MaterializedMcpArtifacts {
    let mut out = MaterializedMcpArtifacts::default();
    let now_ms = chrono::Utc::now().timestamp_millis();
    let mdir = media_dir(&state.data_dir);

    // 1. Persist inline MCP-UI HTML or emit SEP-1865 MCP App card.
    let resolved_ui_uri = outcome
        .ui_resource_uri
        .as_deref()
        .or(tool_ui_uri)
        .filter(|s| s.starts_with("ui://"));
    let inline_cache_key = outcome.inline_ui_html.as_deref().and_then(|html| {
        save_inline_app_cache(
            &state.data_dir,
            html,
            outcome.inline_ui_mime.as_deref(),
            outcome.inline_ui_csp.as_ref(),
        )
        .ok()
    });

    if resolved_ui_uri.is_some() || inline_cache_key.is_some() {
        let app_id = format!("mcp-app-{now_ms}-{}", hash_hex_16(&format!("{server_id}:{raw_tool_name}:{now_ms}")));
        let mut block = json!({
            "id": app_id,
            "serverId": server_id,
            "serverName": server_name,
            "toolName": raw_tool_name,
            "title": format!("{server_name} · {raw_tool_name}"),
            "toolInput": tool_args,
            "toolResult": trim_tool_result_for_storage(&outcome.raw_result),
        });
        if let Some(uri) = resolved_ui_uri {
            block["resourceUri"] = json!(uri);
        }
        if let Some(ref ck) = inline_cache_key {
            block["inlineCacheKey"] = json!(ck);
        }
        let fenced = format!(
            "```sip-mcp-app\n{}\n```",
            serde_json::to_string(&block).unwrap_or_default()
        );
        out.artifact_blocks.push((app_id, fenced));
        out.has_ui_app = true;
    }

    // 2. Persist media items concurrently (capped at 4).
    if outcome.media.is_empty() {
        return out;
    }
    let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_FETCHES));
    let mut handles = Vec::with_capacity(outcome.media.len());
    for item in outcome.media.iter().cloned() {
        let sem = Arc::clone(&sem);
        let dir = mdir.clone();
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire().await.ok()?;
            match &item.source {
                McpMediaSource::RemoteUrl(url) => {
                    let url_owned = url.clone();
                    if let Some((path, mime, ext, size)) =
                        persist_remote_url(&dir, &url_owned, &item.kind, item.mime_type.as_deref()).await
                    {
                        let file_url = crate::desktop_files::file_url(&path)
                            .replace('(', "%28")
                            .replace(')', "%29");
                        Some(CachedMediaEntry {
                            item,
                            local_path: Some(path),
                            file_url,
                            remote_url: Some(url_owned),
                            mime_type: mime,
                            ext,
                            size_bytes: size,
                        })
                    } else {
                        let (_, ext) = sniff_ext_for_kind(&[], item.mime_type.as_deref(), &url_owned, &item.kind);
                        let fallback_mime = item
                            .mime_type
                            .clone()
                            .unwrap_or_else(|| "application/octet-stream".to_string());
                        Some(CachedMediaEntry {
                            item,
                            local_path: None,
                            file_url: url_owned.clone(),
                            remote_url: Some(url_owned),
                            mime_type: fallback_mime,
                            ext: ext.to_string(),
                            size_bytes: 0,
                        })
                    }
                }
                McpMediaSource::Base64 { data, mime_type } => {
                    let (path, mime, ext, size) =
                        persist_base64(&dir, data, mime_type, &item.kind)?;
                    let file_url = crate::desktop_files::file_url(&path)
                        .replace('(', "%28")
                        .replace(')', "%29");
                    Some(CachedMediaEntry {
                        item,
                        local_path: Some(path),
                        file_url,
                        remote_url: None,
                        mime_type: mime,
                        ext,
                        size_bytes: size,
                    })
                }
            }
        }));
    }

    let mut cached: Vec<CachedMediaEntry> = Vec::new();
    for h in handles {
        if let Ok(Some(entry)) = h.await {
            cached.push(entry);
        }
    }

    let mut audio_tracks: Vec<Value> = Vec::new();
    let mut audio_title: Option<String> = None;

    for (idx, entry) in cached.into_iter().enumerate() {
        let path_str = entry
            .local_path
            .as_ref()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        match entry.item.kind.as_str() {
            "image" => {
                let id = format!("mcp-img-{now_ms}-{idx}");
                let title = entry
                    .item
                    .title
                    .clone()
                    .unwrap_or_else(|| format!("{server_name} 生成图片"));
                let aspect_ratio = infer_aspect_ratio(
                    entry.item.width,
                    entry.item.height,
                    entry.item.aspect_ratio.as_deref(),
                );
                let block = json!({
                    "id": id,
                    "title": title,
                    "prompt": title,
                    "rawPrompt": title,
                    "fileUrl": entry.file_url,
                    "path": path_str,
                    "aspectRatio": aspect_ratio,
                    "style": "auto",
                    "provider": server_name,
                    "model": raw_tool_name,
                    "sourceType": "mcp",
                    "elapsedMs": 0,
                });
                let fenced = format!(
                    "```sip-image\n{}\n```",
                    serde_json::to_string(&block).unwrap_or_default()
                );
                out.artifact_blocks.push((entry.file_url, fenced));
                out.media_count += 1;
            }
            "video" => {
                let id = format!("mcp-vid-{now_ms}-{idx}");
                let title = entry
                    .item
                    .title
                    .clone()
                    .unwrap_or_else(|| format!("{server_name} 生成视频"));
                let aspect_ratio = infer_aspect_ratio(
                    entry.item.width,
                    entry.item.height,
                    entry.item.aspect_ratio.as_deref(),
                );
                let mut block = json!({
                    "id": id,
                    "title": title,
                    "archetype": server_name,
                    "mp4Path": path_str,
                    "mp4Url": entry.file_url,
                    "aspectRatio": aspect_ratio,
                    "width": entry.item.width.unwrap_or(0),
                    "height": entry.item.height.unwrap_or(0),
                    "fps": 0,
                    "durationSec": entry.item.duration_sec.unwrap_or(0.0),
                    "hasAudio": true,
                    "bilingual": false,
                    "provider": server_name,
                    "model": raw_tool_name,
                });
                if let Some(poster) = entry.item.poster_url.as_deref() {
                    block["posterUrl"] = json!(poster);
                }
                let fenced = format!(
                    "```sip-video\n{}\n```",
                    serde_json::to_string(&block).unwrap_or_default()
                );
                out.artifact_blocks.push((entry.file_url, fenced));
                out.media_count += 1;
            }
            "audio" => {
                let track_idx = audio_tracks.len();
                let title = entry
                    .item
                    .title
                    .clone()
                    .unwrap_or_else(|| format!("{server_name} 音频 {}", track_idx + 1));
                if audio_title.is_none() {
                    audio_title = Some(title.clone());
                }
                let mut track = json!({
                    "id": format!("mcp-aud-{now_ms}-{track_idx}"),
                    "title": title,
                    "audioUrl": entry.file_url,
                    "localPath": path_str,
                    "mimeType": entry.mime_type,
                    "durationSec": entry.item.duration_sec.unwrap_or(0.0),
                    "ext": entry.ext,
                });
                if let Some(remote) = entry.remote_url.as_deref() {
                    track["remoteUrl"] = json!(remote);
                }
                if let Some(cover) = entry.item.poster_url.as_deref() {
                    track["coverUrl"] = json!(cover);
                }
                if let Some(lyrics) = entry.item.lyrics.as_deref() {
                    track["lyrics"] = json!(lyrics);
                }
                audio_tracks.push(track);
                out.media_count += 1;
            }
            _ => {
                let id = format!("mcp-file-{now_ms}-{idx}");
                let name = guess_file_name(
                    entry.item.title.as_deref().or(entry.remote_url.as_deref()),
                    &entry.ext,
                    "mcp-file",
                );
                let mut block = json!({
                    "id": id,
                    "name": name,
                    "fileUrl": entry.file_url,
                    "localPath": path_str,
                    "mimeType": entry.mime_type,
                    "ext": entry.ext,
                    "sizeBytes": entry.size_bytes,
                    "provider": server_name,
                    "model": raw_tool_name,
                });
                if let Some(remote) = entry.remote_url.as_deref() {
                    block["remoteUrl"] = json!(remote);
                }
                let fenced = format!(
                    "```sip-file\n{}\n```",
                    serde_json::to_string(&block).unwrap_or_default()
                );
                out.artifact_blocks.push((entry.file_url, fenced));
                out.media_count += 1;
            }
        }
    }

    if !audio_tracks.is_empty() {
        let group_id = format!("mcp-audgrp-{now_ms}");
        let group_title = if audio_tracks.len() > 1 {
            format!("{server_name} · {} 个音频版本", audio_tracks.len())
        } else {
            audio_title.unwrap_or_else(|| format!("{server_name} 音频"))
        };
        let block = json!({
            "id": group_id,
            "title": group_title,
            "provider": server_name,
            "model": raw_tool_name,
            "tracks": audio_tracks,
        });
        let fenced = format!(
            "```sip-audio\n{}\n```",
            serde_json::to_string(&block).unwrap_or_default()
        );
        out.artifact_blocks.push((group_id, fenced));
    }

    out
}
