/**
 * [INPUT]: reqwest, zip, roxmltree, parking_lot, rss_db, book_db, book_import, security, exec, state::SipState
 * [OUTPUT]: ticketed /plugin-asset proxy tickets, comic/catalog cover & gallery URL rewriting with deduplicated domain diagnostics, check_catalog_image_domains helper, comic sandbox actions, SQLite comic reading progress, CBZ chapter packager, ComicInfo.xml parser, natural sort, and single-page random-access CBZ reader
 * [POS]: Comic & image-proxy subsystem for sip-plugin/v2.2
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use super::exec::run_plugin_action_with_limits;
use super::sandbox::EXTENDED_HTTP_CALLS;
use super::schema::{CbzManifest, CbzPageInfo, ComicProgressRecord, PluginExecutionResult, PluginPermissions};
use super::security::{check_domain_allowed, sha256_hex};
use super::storage::load_installed_records;
use crate::book_db::BookDb;
use crate::book_import::import_book_from_path;
use crate::rss_db::RssDb;
use crate::state::SipState;
use anyhow::{anyhow, ensure, Result};
use parking_lot::Mutex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::Url;
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const MAX_TICKETS: usize = 4_096;
const TICKET_TTL: Duration = Duration::from_secs(30 * 60);
pub const MAX_COMIC_PAGE_BYTES: usize = 25 * 1024 * 1024;
pub const PLUGIN_COMIC_CACHE_DIR: &str = "plugin-comic-cache";
pub const MAX_COMIC_CACHE_BYTES: u64 = 200 * 1024 * 1024;
const COMIC_PROGRESS_KV_PREFIX: &str = "plugins_v2_comic_progress:";

static TICKET_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug)]
pub struct PluginAssetTicket {
    pub plugin_id: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub created_at: Instant,
}

fn ticket_store() -> &'static Mutex<HashMap<String, PluginAssetTicket>> {
    static STORE: OnceLock<Mutex<HashMap<String, PluginAssetTicket>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_ticket_id(plugin_id: &str, url: &str) -> String {
    let seq = TICKET_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
    let nanos = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
    let raw = format!("{plugin_id}:{url}:{nanos}:{seq}");
    format!("tk_{}", &sha256_hex(raw.as_bytes())[..24])
}

fn prune_tickets(map: &mut HashMap<String, PluginAssetTicket>) {
    let now = Instant::now();
    map.retain(|_, v| now.duration_since(v.created_at) < TICKET_TTL);
    if map.len() >= MAX_TICKETS {
        let mut entries: Vec<(String, Instant)> = map
            .iter()
            .map(|(k, v)| (k.clone(), v.created_at))
            .collect();
        entries.sort_by_key(|(_, ts)| *ts);
        let drop_count = map.len() + 1 - MAX_TICKETS;
        for (k, _) in entries.into_iter().take(drop_count) {
            map.remove(&k);
        }
    }
}

pub fn mint_plugin_asset_url_parts(
    port: u16,
    token: &str,
    plugin_id: &str,
    perms: &PluginPermissions,
    raw_url: &str,
    headers: Vec<(String, String)>,
) -> Result<String> {
    let trimmed = raw_url.trim();
    let parsed = Url::parse(trimmed).map_err(|_| anyhow!("无效的资源 URL：{trimmed}"))?;
    check_domain_allowed(&parsed, perms)?;

    let ticket_id = next_ticket_id(plugin_id, parsed.as_str());
    {
        let mut store = ticket_store().lock();
        prune_tickets(&mut store);
        store.insert(
            ticket_id.clone(),
            PluginAssetTicket {
                plugin_id: plugin_id.to_string(),
                url: parsed.to_string(),
                headers,
                created_at: Instant::now(),
            },
        );
    }

    Ok(format!(
        "http://127.0.0.1:{port}/plugin-asset?ticket={}&token={}",
        urlencoding::encode(&ticket_id),
        urlencoding::encode(token)
    ))
}

pub fn mint_plugin_asset_url(
    state: &SipState,
    plugin_id: &str,
    perms: &PluginPermissions,
    raw_url: &str,
    headers: Vec<(String, String)>,
) -> Result<String> {
    mint_plugin_asset_url_parts(
        state.book_server.port,
        &state.book_server.token,
        plugin_id,
        perms,
        raw_url,
        headers,
    )
}

pub fn resolve_plugin_asset_ticket(ticket_id: &str) -> Option<PluginAssetTicket> {
    let mut store = ticket_store().lock();
    let entry = store.get(ticket_id)?.clone();
    if Instant::now().duration_since(entry.created_at) >= TICKET_TTL {
        store.remove(ticket_id);
        return None;
    }
    Some(entry)
}

fn extract_headers_map(val: Option<&Value>) -> Vec<(String, String)> {
    let Some(obj) = val.and_then(Value::as_object) else {
        return Vec::new();
    };
    obj.iter()
        .filter_map(|(k, v)| {
            let key = k.trim();
            if key.is_empty() {
                return None;
            }
            let value = match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            Some((key.to_string(), value))
        })
        .collect()
}

fn merge_headers(
    base: &[(String, String)],
    override_hdrs: &[(String, String)],
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = base.to_vec();
    for (k, v) in override_hdrs {
        if let Some(existing) = out.iter_mut().find(|(ek, _)| ek.eq_ignore_ascii_case(k)) {
            existing.1 = v.clone();
        } else {
            out.push((k.clone(), v.clone()));
        }
    }
    out
}

fn record_image_block_warning(
    diagnostics: &mut Option<&mut Vec<String>>,
    seen_warnings: &mut HashSet<String>,
    err: &anyhow::Error,
) {
    let Some(logs) = diagnostics.as_mut() else {
        return;
    };
    let key = err.to_string();
    if seen_warnings.insert(key.clone()) {
        logs.push(format!(
            "[warn] 图片地址已被安全拦截（{key}）。请确认 coverUrl/gallery 为完整 http(s):// 链接，并将图片 CDN 域名加入 manifest.json 的 permissions.domains。"
        ));
    }
}

fn rewrite_node_with_ports(
    port: u16,
    token: &str,
    plugin_id: &str,
    perms: &PluginPermissions,
    val: &mut Value,
    inherited_headers: &[(String, String)],
    diagnostics: &mut Option<&mut Vec<String>>,
    seen_warnings: &mut HashSet<String>,
) {
    match val {
        Value::Object(map) => {
            let default_hdrs = extract_headers_map(map.remove("defaultHeaders").as_ref());
            let item_hdrs = extract_headers_map(map.remove("headers").as_ref());
            let cover_hdrs = extract_headers_map(map.remove("coverHeaders").as_ref());

            let base_merged = merge_headers(inherited_headers, &default_hdrs);
            let url_headers = merge_headers(&base_merged, &item_hdrs);
            let effective_cover_headers = if cover_hdrs.is_empty() {
                url_headers.clone()
            } else {
                merge_headers(&url_headers, &cover_hdrs)
            };

            if let Some(Value::String(raw_cover)) = map.get("coverUrl").cloned() {
                let trimmed = raw_cover.trim();
                if !trimmed.is_empty() && !trimmed.contains("/plugin-asset?") {
                    match mint_plugin_asset_url_parts(
                        port,
                        token,
                        plugin_id,
                        perms,
                        trimmed,
                        effective_cover_headers.clone(),
                    ) {
                        Ok(proxied) => {
                            map.insert("coverUrl".to_string(), Value::String(proxied));
                        }
                        Err(err) => {
                            record_image_block_warning(diagnostics, seen_warnings, &err);
                            map.insert("coverUrl".to_string(), Value::Null);
                        }
                    }
                }
            }

            if let Some(Value::Array(gallery)) = map.get_mut("gallery") {
                let mut rewritten_gallery = Vec::with_capacity(gallery.len());
                for entry in gallery.drain(..) {
                    match entry {
                        Value::String(raw_url) => {
                            let trimmed = raw_url.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            if trimmed.contains("/plugin-asset?") {
                                rewritten_gallery.push(Value::String(trimmed.to_string()));
                                continue;
                            }
                            match mint_plugin_asset_url_parts(
                                port,
                                token,
                                plugin_id,
                                perms,
                                trimmed,
                                effective_cover_headers.clone(),
                            ) {
                                Ok(proxied) => rewritten_gallery.push(Value::String(proxied)),
                                Err(err) => {
                                    record_image_block_warning(diagnostics, seen_warnings, &err);
                                }
                            }
                        }
                        Value::Object(mut gmap) => {
                            let g_hdrs = extract_headers_map(gmap.remove("headers").as_ref());
                            let _ = gmap.remove("coverHeaders");
                            let _ = gmap.remove("defaultHeaders");
                            let merged = if g_hdrs.is_empty() {
                                effective_cover_headers.clone()
                            } else {
                                merge_headers(&effective_cover_headers, &g_hdrs)
                            };
                            if let Some(Value::String(raw_url)) = gmap.get("url").cloned() {
                                let trimmed = raw_url.trim();
                                if !trimmed.is_empty() && !trimmed.contains("/plugin-asset?") {
                                    match mint_plugin_asset_url_parts(
                                        port,
                                        token,
                                        plugin_id,
                                        perms,
                                        trimmed,
                                        merged,
                                    ) {
                                        Ok(proxied) => {
                                            gmap.insert("url".to_string(), Value::String(proxied));
                                            rewritten_gallery.push(Value::Object(gmap));
                                        }
                                        Err(err) => {
                                            record_image_block_warning(diagnostics, seen_warnings, &err);
                                        }
                                    }
                                } else if !trimmed.is_empty() {
                                    rewritten_gallery.push(Value::Object(gmap));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                *gallery = rewritten_gallery;
            }

            if let Some(Value::Array(pages)) = map.get_mut("pages") {
                for page in pages.iter_mut() {
                    if let Value::Object(pmap) = page {
                        let page_hdrs = extract_headers_map(pmap.remove("headers").as_ref());
                        let _ = pmap.remove("coverHeaders");
                        let _ = pmap.remove("defaultHeaders");
                        let merged = merge_headers(&url_headers, &page_hdrs);
                        if let Some(Value::String(raw_url)) = pmap.get("url").cloned() {
                            let trimmed = raw_url.trim();
                            if !trimmed.is_empty() && !trimmed.contains("/plugin-asset?") {
                                match mint_plugin_asset_url_parts(
                                    port,
                                    token,
                                    plugin_id,
                                    perms,
                                    trimmed,
                                    merged,
                                ) {
                                    Ok(proxied) => {
                                        pmap.insert("url".to_string(), Value::String(proxied));
                                    }
                                    Err(err) => {
                                        record_image_block_warning(diagnostics, seen_warnings, &err);
                                        pmap.insert("url".to_string(), Value::String(String::new()));
                                    }
                                }
                            }
                        }
                    }
                }
            }

            for (k, child) in map.iter_mut() {
                if k == "pages" || k == "coverUrl" || k == "gallery" {
                    continue;
                }
                rewrite_node_with_ports(
                    port,
                    token,
                    plugin_id,
                    perms,
                    child,
                    &url_headers,
                    diagnostics,
                    seen_warnings,
                );
            }
        }
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                rewrite_node_with_ports(
                    port,
                    token,
                    plugin_id,
                    perms,
                    item,
                    inherited_headers,
                    diagnostics,
                    seen_warnings,
                );
            }
        }
        _ => {}
    }
}

pub fn rewrite_comic_value_with_ports(
    port: u16,
    token: &str,
    plugin_id: &str,
    perms: &PluginPermissions,
    data: &mut Value,
) {
    let mut seen = HashSet::new();
    let mut none_logs = None;
    rewrite_node_with_ports(port, token, plugin_id, perms, data, &[], &mut none_logs, &mut seen);
}

pub fn rewrite_comic_value(
    state: &SipState,
    plugin_id: &str,
    perms: &PluginPermissions,
    data: &mut Value,
) {
    rewrite_comic_value_with_ports(
        state.book_server.port,
        &state.book_server.token,
        plugin_id,
        perms,
        data,
    );
}

pub fn rewrite_catalog_covers(
    state: &SipState,
    plugin_id: &str,
    perms: &PluginPermissions,
    data: &mut Value,
) {
    rewrite_comic_value(state, plugin_id, perms, data);
}

pub fn rewrite_catalog_covers_with_logs(
    state: &SipState,
    plugin_id: &str,
    perms: &PluginPermissions,
    data: &mut Value,
    logs: &mut Vec<String>,
) {
    let mut seen = HashSet::new();
    let mut diag = Some(logs);
    rewrite_node_with_ports(
        state.book_server.port,
        &state.book_server.token,
        plugin_id,
        perms,
        data,
        &[],
        &mut diag,
        &mut seen,
    );
}

/// Pure diagnostic helper (no book_server needed) used by `sip plugin test` to catch
/// invalid or non-allowlisted `coverUrl` / `gallery` URLs before shipping.
pub fn check_catalog_image_domains(perms: &PluginPermissions, data: &Value) -> Vec<String> {
    fn walk(
        perms: &PluginPermissions,
        val: &Value,
        seen: &mut HashSet<String>,
        warnings: &mut Vec<String>,
    ) {
        let mut check_url = |raw: &str| {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.contains("/plugin-asset?") {
                return;
            }
            let res = Url::parse(trimmed)
                .map_err(|_| anyhow!("无效的资源 URL：{trimmed}"))
                .and_then(|parsed| check_domain_allowed(&parsed, perms));
            if let Err(err) = res {
                let key = err.to_string();
                if seen.insert(key.clone()) {
                    warnings.push(format!(
                        "图片地址将被宿主安全拦截并置空（{key}）。请确认 coverUrl/gallery 为完整 http(s):// 链接，并将图片 CDN 域名加入 manifest.json 的 permissions.domains。"
                    ));
                }
            }
        };
        match val {
            Value::Object(map) => {
                if let Some(Value::String(raw_cover)) = map.get("coverUrl") {
                    check_url(raw_cover);
                }
                if let Some(Value::Array(gallery)) = map.get("gallery") {
                    for entry in gallery {
                        match entry {
                            Value::String(raw_url) => check_url(raw_url),
                            Value::Object(gmap) => {
                                if let Some(Value::String(raw_url)) = gmap.get("url") {
                                    check_url(raw_url);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                for (k, child) in map {
                    if k == "coverUrl" || k == "gallery" {
                        continue;
                    }
                    walk(perms, child, seen, warnings);
                }
            }
            Value::Array(arr) => {
                for item in arr {
                    walk(perms, item, seen, warnings);
                }
            }
            _ => {}
        }
    }

    let mut seen = HashSet::new();
    let mut warnings = Vec::new();
    walk(perms, data, &mut seen, &mut warnings);
    warnings
}

fn find_plugin_perms(state: &SipState, plugin_id: &str) -> Result<PluginPermissions> {
    load_installed_records(state)
        .into_iter()
        .find(|r| r.manifest.id == plugin_id)
        .map(|r| r.manifest.permissions)
        .ok_or_else(|| anyhow!("插件未安装：{plugin_id}"))
}

pub fn run_comic_browse(state: &SipState, payload: &Value) -> Result<PluginExecutionResult> {
    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 pluginId"))?;
    let perms = find_plugin_perms(state, plugin_id)?;
    let input = json!({
        "page": payload.get("page").cloned().unwrap_or(json!(1)),
        "category": payload.get("category").cloned().unwrap_or(Value::Null),
        "sort": payload.get("sort").cloned().unwrap_or(Value::Null),
        "filters": payload.get("filters").cloned().unwrap_or(Value::Null),
    });
    let mut res = run_plugin_action_with_limits(
        state,
        plugin_id,
        "comicBrowse",
        &input,
        EXTENDED_HTTP_CALLS,
    )?;
    rewrite_comic_value(state, plugin_id, &perms, &mut res.data);
    Ok(res)
}

pub fn run_comic_search(state: &SipState, payload: &Value) -> Result<PluginExecutionResult> {
    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 pluginId"))?;
    let query = payload.get("query").and_then(Value::as_str).unwrap_or("");
    let perms = find_plugin_perms(state, plugin_id)?;
    let input = json!({
        "query": query,
        "page": payload.get("page").cloned().unwrap_or(json!(1)),
        "filters": payload.get("filters").cloned().unwrap_or(Value::Null),
    });
    let mut res = run_plugin_action_with_limits(
        state,
        plugin_id,
        "comicSearch",
        &input,
        EXTENDED_HTTP_CALLS,
    )?;
    rewrite_comic_value(state, plugin_id, &perms, &mut res.data);
    Ok(res)
}

pub fn run_comic_detail(state: &SipState, payload: &Value) -> Result<PluginExecutionResult> {
    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 pluginId"))?;
    let series_id = payload
        .get("seriesId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 seriesId"))?;
    let perms = find_plugin_perms(state, plugin_id)?;
    let mut res = run_plugin_action_with_limits(
        state,
        plugin_id,
        "comicDetail",
        &json!({ "seriesId": series_id }),
        EXTENDED_HTTP_CALLS,
    )?;
    rewrite_comic_value(state, plugin_id, &perms, &mut res.data);
    Ok(res)
}

pub fn run_comic_pages(state: &SipState, payload: &Value) -> Result<PluginExecutionResult> {
    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 pluginId"))?;
    let series_id = payload
        .get("seriesId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let chapter_id = payload
        .get("chapterId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 chapterId"))?;
    let perms = find_plugin_perms(state, plugin_id)?;
    let mut res = run_plugin_action_with_limits(
        state,
        plugin_id,
        "comicChapterPages",
        &json!({ "seriesId": series_id, "chapterId": chapter_id }),
        EXTENDED_HTTP_CALLS,
    )?;
    rewrite_comic_value(state, plugin_id, &perms, &mut res.data);
    Ok(res)
}

// ── Comic Reading Progress (SQLite KV) ───────────────────────────────────────

fn progress_kv_key(plugin_id: &str, series_id: &str) -> String {
    format!("{COMIC_PROGRESS_KV_PREFIX}{plugin_id}:{series_id}")
}

pub fn save_comic_progress_in_db(db: &mut RssDb, record: &ComicProgressRecord) -> Result<()> {
    let key = progress_kv_key(&record.plugin_id, &record.series_id);
    db.set_kv(&key, &serde_json::to_string(record)?)
}

pub fn get_comic_progress_in_db(
    db: &RssDb,
    plugin_id: &str,
    series_id: &str,
) -> Option<ComicProgressRecord> {
    let key = progress_kv_key(plugin_id, series_id);
    db.get_kv(&key)
        .and_then(|s| serde_json::from_str::<ComicProgressRecord>(&s).ok())
}

pub fn list_comic_progress_in_db(db: &RssDb, plugin_id: Option<&str>) -> Vec<ComicProgressRecord> {
    let prefix = match plugin_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pid) => format!("{COMIC_PROGRESS_KV_PREFIX}{pid}:"),
        None => COMIC_PROGRESS_KV_PREFIX.to_string(),
    };
    let mut items: Vec<ComicProgressRecord> = db
        .list_kv_keys_with_prefix(&prefix)
        .into_iter()
        .filter_map(|k| db.get_kv(&k))
        .filter_map(|raw| serde_json::from_str::<ComicProgressRecord>(&raw).ok())
        .collect();
    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    items
}

pub fn save_comic_progress(state: &SipState, payload: &Value) -> Result<Value> {
    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 pluginId"))?
        .to_string();
    let series_id = payload
        .get("seriesId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 seriesId"))?
        .to_string();
    let chapter_id = payload
        .get("chapterId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 chapterId"))?
        .to_string();
    let record = ComicProgressRecord {
        plugin_id,
        series_id,
        series_title: payload
            .get("seriesTitle")
            .and_then(Value::as_str)
            .map(String::from),
        cover_url: payload
            .get("coverUrl")
            .and_then(Value::as_str)
            .map(String::from),
        chapter_id,
        chapter_title: payload
            .get("chapterTitle")
            .and_then(Value::as_str)
            .map(String::from),
        page_index: payload.get("pageIndex").and_then(Value::as_u64).unwrap_or(0) as usize,
        total_pages: payload
            .get("totalPages")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        reading_mode: payload
            .get("readingMode")
            .and_then(Value::as_str)
            .map(String::from),
        updated_at: chrono::Utc::now().timestamp_millis(),
    };
    save_comic_progress_in_db(&mut state.rss_db.lock(), &record)?;
    Ok(json!({ "ok": true }))
}

pub fn get_comic_progress(state: &SipState, payload: &Value) -> Result<Value> {
    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 pluginId"))?;
    let series_id = payload
        .get("seriesId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 seriesId"))?;
    let rec = get_comic_progress_in_db(&state.rss_read(), plugin_id, series_id);
    Ok(match rec {
        Some(r) => serde_json::to_value(r)?,
        None => Value::Null,
    })
}

pub fn list_comic_progress(state: &SipState, payload: &Value) -> Value {
    let plugin_id = payload.get("pluginId").and_then(Value::as_str);
    let list = list_comic_progress_in_db(&state.rss_read(), plugin_id);
    serde_json::to_value(list).unwrap_or_else(|_| Value::Array(vec![]))
}

// ── Comic Asset Disk Cache (used by book_server /plugin-asset) ───────────────

pub fn comic_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(PLUGIN_COMIC_CACHE_DIR)
}

fn cache_file_path(data_dir: &Path, url: &str) -> PathBuf {
    comic_cache_dir(data_dir).join(sha256_hex(url.as_bytes()))
}

pub fn read_comic_cache(data_dir: &Path, url: &str) -> Option<Vec<u8>> {
    let path = cache_file_path(data_dir, url);
    std::fs::read(&path).ok()
}

pub fn write_comic_cache_atomic(data_dir: &Path, url: &str, bytes: &[u8]) {
    if bytes.is_empty() || bytes.len() > MAX_COMIC_PAGE_BYTES {
        return;
    }
    let dir = comic_cache_dir(data_dir);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let target = cache_file_path(data_dir, url);
    let tmp = target.with_extension(format!("tmp-{}", std::process::id()));
    if std::fs::write(&tmp, bytes).is_ok() {
        let _ = std::fs::rename(&tmp, &target);
    } else {
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    evict_comic_cache_if_needed(&dir, MAX_COMIC_CACHE_BYTES);
}

fn evict_comic_cache_if_needed(dir: &Path, max_bytes: u64) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total = 0u64;
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            let len = meta.len();
            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            total = total.saturating_add(len);
            files.push((p, len, mtime));
        }
    }
    if total <= max_bytes {
        return;
    }
    files.sort_by_key(|(_, _, mt)| *mt);
    for (p, len, _) in files {
        if total <= max_bytes {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

// ── Image MIME, Natural Sort, ComicInfo.xml, & Random-Access CBZ ─────────────

pub fn detect_image_mime(name: &str, bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        return "image/png";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if brand == b"avif" || brand == b"avis" || brand == b"mif1" {
            return "image/avif";
        }
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        _ => "image/jpeg",
    }
}

fn mime_to_ext(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/avif" => "avif",
        _ => "jpg",
    }
}

pub fn is_comic_image_entry(name: &str) -> bool {
    if name.ends_with('/') || name.starts_with("__MACOSX/") || name.contains("/__MACOSX/") {
        return false;
    }
    let file_name = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if file_name.is_empty() || file_name.starts_with('.') {
        return false;
    }
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp" | "gif" | "avif")
}

pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut ia = a.chars().peekable();
    let mut ib = b.chars().peekable();
    loop {
        match (ia.peek(), ib.peek()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ca), Some(cb)) if ca.is_ascii_digit() && cb.is_ascii_digit() => {
                let mut na = String::new();
                while let Some(&c) = ia.peek() {
                    if c.is_ascii_digit() {
                        na.push(c);
                        ia.next();
                    } else {
                        break;
                    }
                }
                let mut nb = String::new();
                while let Some(&c) = ib.peek() {
                    if c.is_ascii_digit() {
                        nb.push(c);
                        ib.next();
                    } else {
                        break;
                    }
                }
                let sa = na.trim_start_matches('0');
                let sb = nb.trim_start_matches('0');
                let sa = if sa.is_empty() { "0" } else { sa };
                let sb = if sb.is_empty() { "0" } else { sb };
                match sa.len().cmp(&sb.len()).then_with(|| sa.cmp(sb)) {
                    Ordering::Equal => match na.len().cmp(&nb.len()) {
                        Ordering::Equal => {}
                        ord => return ord,
                    },
                    ord => return ord,
                }
            }
            (Some(_), Some(_)) => {
                let ca = ia.next().unwrap().to_ascii_lowercase();
                let cb = ib.next().unwrap().to_ascii_lowercase();
                match ca.cmp(&cb) {
                    Ordering::Equal => {}
                    ord => return ord,
                }
            }
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ComicInfoMeta {
    pub title: Option<String>,
    pub series: Option<String>,
    pub writer: Option<String>,
    pub reading_direction: Option<String>,
}

pub fn parse_comic_info_xml(xml: &str) -> ComicInfoMeta {
    let Ok(doc) = roxmltree::Document::parse(xml) else {
        return ComicInfoMeta::default();
    };
    let mut meta = ComicInfoMeta::default();
    let mut manga_val: Option<String> = None;
    let mut format_val: Option<String> = None;
    for child in doc.root_element().children().filter(|n| n.is_element()) {
        let text = child.text().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
        match child.tag_name().name() {
            "Title" => meta.title = text,
            "Series" => meta.series = text,
            "Writer" => meta.writer = text,
            "Manga" => manga_val = text,
            "Format" => format_val = text,
            _ => {}
        }
    }
    if let Some(ref fmt) = format_val {
        if fmt.to_ascii_lowercase().contains("webtoon") {
            meta.reading_direction = Some("webtoon".to_string());
        }
    }
    if meta.reading_direction.is_none() {
        if let Some(ref m) = manga_val {
            let low = m.to_ascii_lowercase();
            if low.contains("righttoleft") || low == "yes" {
                meta.reading_direction = Some("rtl".to_string());
            } else if low == "no" {
                meta.reading_direction = Some("ltr".to_string());
            }
        }
    }
    meta
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn build_comic_info_xml(
    series: &str,
    title: &str,
    writer: &str,
    page_count: usize,
    reading_direction: &str,
) -> String {
    let mut extra = String::new();
    match reading_direction {
        "rtl" => extra.push_str("  <Manga>YesAndRightToLeft</Manga>\n"),
        "webtoon" => extra.push_str("  <Format>Webtoon</Format>\n"),
        _ => extra.push_str("  <Manga>No</Manga>\n"),
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<ComicInfo>\n  <Series>{}</Series>\n  <Title>{}</Title>\n  <Writer>{}</Writer>\n  <PageCount>{page_count}</PageCount>\n{extra}</ComicInfo>\n",
        escape_xml(series),
        escape_xml(title),
        escape_xml(writer),
    )
}

pub fn list_cbz_image_entries(path: &Path) -> Result<(Vec<String>, ComicInfoMeta)> {
    let file = File::open(path).map_err(|e| anyhow!("无法打开 CBZ 文件：{e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| anyhow!("解析 CBZ 失败：{e}"))?;
    let mut images = Vec::new();
    let mut meta = ComicInfoMeta::default();
    for i in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(i) else {
            continue;
        };
        let name = entry.name().to_string();
        if name.eq_ignore_ascii_case("ComicInfo.xml")
            || name.to_ascii_lowercase().ends_with("/comicinfo.xml")
        {
            let mut xml = String::new();
            if entry.read_to_string(&mut xml).is_ok() {
                meta = parse_comic_info_xml(&xml);
            }
            continue;
        }
        if is_comic_image_entry(&name) {
            images.push(name);
        }
    }
    images.sort_by(|a, b| natural_cmp(a, b));
    Ok((images, meta))
}

pub fn read_cbz_page_bytes_from_path(path: &Path, index: usize) -> Result<(Vec<u8>, &'static str)> {
    let file = File::open(path).map_err(|e| anyhow!("无法打开 CBZ 文件：{e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| anyhow!("解析 CBZ 失败：{e}"))?;
    let mut images = Vec::new();
    for i in 0..archive.len() {
        let Ok(entry) = archive.by_index_raw(i) else {
            continue;
        };
        let name = entry.name().to_string();
        if is_comic_image_entry(&name) {
            images.push(name);
        }
    }
    images.sort_by(|a, b| natural_cmp(a, b));
    let target_name = images
        .get(index)
        .ok_or_else(|| anyhow!("页码越界：{index}（共 {} 页）", images.len()))?;
    let mut entry = archive
        .by_name(target_name)
        .map_err(|e| anyhow!("读取 CBZ 页面失败：{e}"))?;
    let mut buf = Vec::new();
    entry
        .by_ref()
        .take((MAX_COMIC_PAGE_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| anyhow!("解压 CBZ 页面失败：{e}"))?;
    ensure!(buf.len() <= MAX_COMIC_PAGE_BYTES, "单页图片超过 25 MB 上限");
    let mime = detect_image_mime(target_name, &buf);
    Ok((buf, mime))
}

pub fn read_cbz_page_bytes_from_db(
    book_db: &Arc<Mutex<BookDb>>,
    book_id: &str,
    index: usize,
) -> Result<(Vec<u8>, &'static str)> {
    let file_path = {
        let db = book_db.lock();
        db.get_book(book_id)?
            .ok_or_else(|| anyhow!("书籍不存在：{book_id}"))?
            .file_path
    };
    read_cbz_page_bytes_from_path(Path::new(&file_path), index)
}

pub fn get_cbz_manifest(state: &SipState, book_id: &str) -> Result<CbzManifest> {
    let book = state
        .book_db
        .lock()
        .get_book(book_id)?
        .ok_or_else(|| anyhow!("书籍不存在：{book_id}"))?;
    let (images, meta) = list_cbz_image_entries(Path::new(&book.file_path))?;
    let port = state.book_server.port;
    let tok = urlencoding::encode(&state.book_server.token);
    let enc_id = urlencoding::encode(book_id);
    let pages: Vec<CbzPageInfo> = images
        .iter()
        .enumerate()
        .map(|(idx, name)| CbzPageInfo {
            index: idx,
            name: name.clone(),
            url: format!("http://127.0.0.1:{port}/cbz-page/{enc_id}/{idx}?token={tok}"),
        })
        .collect();
    let title = meta.title.clone().unwrap_or_else(|| book.title.clone());
    let writer = meta.writer.clone().or_else(|| {
        let a = book.author.trim();
        if a.is_empty() { None } else { Some(a.to_string()) }
    });
    let reading_direction = meta
        .reading_direction
        .unwrap_or_else(|| "ltr".to_string());
    Ok(CbzManifest {
        book_id: book.id,
        title,
        series: meta.series,
        writer,
        reading_direction,
        page_count: pages.len(),
        pages,
    })
}

// ── Download Comic Chapter -> CBZ -> Import into Bookshelf ───────────────────

pub async fn download_comic_chapter_cbz(state: &SipState, payload: &Value) -> Result<Value> {
    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 pluginId"))?;
    let series_id = payload
        .get("seriesId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let series_title = payload
        .get("seriesTitle")
        .and_then(Value::as_str)
        .unwrap_or("Comic")
        .trim();
    let chapter_id = payload
        .get("chapterId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 chapterId"))?;
    let chapter_title = payload
        .get("chapterTitle")
        .and_then(Value::as_str)
        .unwrap_or(chapter_id)
        .trim();
    let authors = payload
        .get("authors")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        })
        .or_else(|| {
            payload
                .get("authors")
                .and_then(Value::as_str)
                .map(String::from)
        })
        .unwrap_or_default();
    let reading_direction = payload
        .get("readingDirection")
        .and_then(Value::as_str)
        .unwrap_or("ltr")
        .to_ascii_lowercase();

    let perms = find_plugin_perms(state, plugin_id)?;
    let pages_res = run_comic_pages(
        state,
        &json!({
            "pluginId": plugin_id,
            "seriesId": series_id,
            "chapterId": chapter_id,
        }),
    )?;
    let raw_pages = pages_res
        .data
        .get("pages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    ensure!(!raw_pages.is_empty(), "该章节没有返回任何图片页面");

    let client = crate::http_client::client();
    let mut downloaded: Vec<(Vec<u8>, &'static str)> = Vec::with_capacity(raw_pages.len());

    for (idx, p) in raw_pages.iter().enumerate() {
        let p_url = p
            .get("url")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow!("第 {} 页缺少图片地址", idx + 1))?;
        let (target_url, hdrs) = if let Ok(parsed) = Url::parse(p_url) {
            if let Some((_, tk)) = parsed.query_pairs().find(|(k, _)| k == "ticket") {
                let ticket = resolve_plugin_asset_ticket(&tk)
                    .ok_or_else(|| anyhow!("第 {} 页图片票据已过期，请重试", idx + 1))?;
                (ticket.url, ticket.headers)
            } else {
                (p_url.to_string(), Vec::new())
            }
        } else {
            (p_url.to_string(), Vec::new())
        };

        let parsed_target = Url::parse(&target_url)?;
        check_domain_allowed(&parsed_target, &perms)?;

        let mut hmap = HeaderMap::new();
        for (k, v) in hdrs {
            if let (Ok(hk), Ok(hv)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(&v),
            ) {
                hmap.insert(hk, hv);
            }
        }
        let resp = client
            .get(parsed_target)
            .headers(hmap)
            .timeout(Duration::from_secs(45))
            .send()
            .await
            .map_err(|e| anyhow!("下载第 {} 页失败：{e}", idx + 1))?;
        ensure!(
            resp.status().is_success(),
            "下载第 {} 页失败（HTTP {}）",
            idx + 1,
            resp.status().as_u16()
        );
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| anyhow!("读取第 {} 页失败：{e}", idx + 1))?;
        ensure!(
            bytes.len() <= MAX_COMIC_PAGE_BYTES,
            "第 {} 页图片超过 25 MB 上限",
            idx + 1
        );
        let mime = detect_image_mime(&target_url, &bytes);
        downloaded.push((bytes.to_vec(), mime));
    }

    let safe_base = format!("{series_title} - {chapter_title}")
        .replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|', '\0'], "_")
        .trim()
        .to_string();
    let file_name = if safe_base.is_empty() {
        "chapter.cbz".to_string()
    } else {
        format!("{safe_base}.cbz")
    };
    let job_dir = state
        .data_dir
        .join("plugin-downloads")
        .join(format!("cbz-{}", chrono::Utc::now().timestamp_millis()));
    std::fs::create_dir_all(&job_dir)?;
    let cbz_path = job_dir.join(&file_name);

    {
        let out_file = File::create(&cbz_path)?;
        let mut writer = ZipWriter::new(out_file);
        let xml_opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let effective_dir = pages_res
            .data
            .get("readingDirection")
            .and_then(Value::as_str)
            .unwrap_or(&reading_direction);
        let comic_info = build_comic_info_xml(
            series_title,
            chapter_title,
            &authors,
            downloaded.len(),
            effective_dir,
        );
        writer.start_file("ComicInfo.xml", xml_opts)?;
        writer.write_all(comic_info.as_bytes())?;

        let img_opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        for (idx, (bytes, mime)) in downloaded.iter().enumerate() {
            let ext = mime_to_ext(mime);
            writer.start_file(format!("{:04}.{ext}", idx + 1), img_opts)?;
            writer.write_all(bytes)?;
        }
        writer.finish()?;
    }

    let imported = import_book_from_path(state, &cbz_path.to_string_lossy(), false)?;
    let _ = std::fs::remove_dir_all(&job_dir);

    let book_obj = imported.get("book").cloned().unwrap_or(Value::Null);
    let book_id = book_obj
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let title = book_obj
        .get("title")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| format!("{series_title} - {chapter_title}"));
    let final_path = book_obj
        .get("filePath")
        .or_else(|| book_obj.get("file_path"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    Ok(json!({
        "bookId": book_id,
        "title": title,
        "pageCount": downloaded.len(),
        "path": final_path,
    }))
}

#[allow(dead_code)]
fn _unused_map_guard(_m: Map<String, Value>) {}
