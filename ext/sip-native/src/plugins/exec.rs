/**
 * [INPUT]: sandbox, storage, book_import, rss_db, book_db, state::SipState
 * [OUTPUT]: bridges real Sip articles/highlights/book notes/catalogs/feeds to installed sandbox plugins, imports downloaded catalog books into bookshelf, and generates beginner-friendly Agent prompts
 * [POS]: Runtime execution bridge for sip-plugin/v2
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use super::comic;
use super::registry::read_local_plugin_bundle;
use super::sandbox::{
    execute_js_action_with_limits, parse_plugin_error_code, SandboxEnv, MAX_HTTP_CALLS,
};
use super::schema::{
    InstalledPlugin, PluginCapability, PluginExecutionResult, PluginRunLogEntry, PluginRuntime,
    SettingFieldKind,
};
use super::security::{compute_bundle_sha256, scrub_secrets, sha256_hex};
use super::storage::{
    build_installed_view, get_safe_mode_state, load_installed_records, load_plugin_secrets,
    load_plugin_settings, read_plugin_script, save_installed_records, update_plugin_last_status,
    write_plugin_files, GlobalPluginKv, InstalledRecord,
};
use crate::book_import::import_book_from_path;
use crate::rss_db::{HighlightItem, PersonalFeed, RssArticle};
use crate::state::SipState;
use anyhow::{anyhow, ensure, Result};
use parking_lot::Mutex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

const RUN_LOG_CAP: usize = 120;
static RUN_LOG_SEQ: AtomicU64 = AtomicU64::new(1);

fn run_log_store() -> &'static Mutex<VecDeque<PluginRunLogEntry>> {
    static STORE: OnceLock<Mutex<VecDeque<PluginRunLogEntry>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(VecDeque::with_capacity(RUN_LOG_CAP)))
}

fn push_run_log(entry: PluginRunLogEntry) {
    let mut guard = run_log_store().lock();
    if guard.len() >= RUN_LOG_CAP {
        guard.pop_front();
    }
    guard.push_back(entry);
}

pub fn record_plugin_run_log(
    plugin_id: &str,
    action: &str,
    ok: bool,
    elapsed_ms: u64,
    error_raw: Option<&str>,
    secrets: &[String],
) -> PluginRunLogEntry {
    let seq = RUN_LOG_SEQ.fetch_add(1, Ordering::Relaxed);
    let ts = chrono::Utc::now().timestamp_millis();
    let (error_code, error_message) = if ok {
        (None, None)
    } else {
        let scrubbed = error_raw
            .map(|e| scrub_secrets(e, secrets))
            .unwrap_or_else(|| "未知错误".to_string());
        let code = parse_plugin_error_code(&scrubbed);
        (code, Some(scrubbed))
    };
    let entry = PluginRunLogEntry {
        id: format!("log-{ts}-{seq}"),
        plugin_id: plugin_id.to_string(),
        action: action.to_string(),
        ok,
        elapsed_ms,
        error_code,
        error_message,
        timestamp_ms: ts,
    };
    push_run_log(entry.clone());
    entry
}

pub fn list_plugin_run_logs(plugin_id: Option<&str>, limit: usize) -> Vec<PluginRunLogEntry> {
    let cap = if limit == 0 { 50 } else { limit.min(RUN_LOG_CAP) };
    let filter = plugin_id.map(str::trim).filter(|s| !s.is_empty());
    let guard = run_log_store().lock();
    guard
        .iter()
        .rev()
        .filter(|e| filter.map_or(true, |pid| e.plugin_id == pid))
        .take(cap)
        .cloned()
        .collect()
}

fn resolve_enabled_record(state: &SipState, plugin_id: &str) -> Result<InstalledRecord> {
    ensure!(
        !get_safe_mode_state(state).safe_mode,
        "当前处于安全模式，请先在插件市场开启社区插件"
    );
    let rec = load_installed_records(state)
        .into_iter()
        .find(|r| r.manifest.id == plugin_id)
        .ok_or_else(|| anyhow!("插件未安装：{plugin_id}"))?;
    ensure!(rec.enabled, "插件已停用：{plugin_id}");
    ensure!(
        rec.manifest.runtime == PluginRuntime::JsSandbox,
        "该操作仅支持 js-sandbox 插件"
    );
    Ok(rec)
}

fn build_env(state: &SipState, rec: &InstalledRecord) -> Result<SandboxEnv> {
    let script = read_plugin_script(&state.data_dir, &rec.manifest)?;
    let mut settings = load_plugin_settings(state, &rec.manifest.id);
    let secrets = load_plugin_secrets(&state.data_dir, &rec.manifest.id);
    let mut secret_values = Vec::new();
    for (k, v) in secrets {
        if !v.trim().is_empty() {
            secret_values.push(v.clone());
            settings.insert(k, Value::String(v));
        }
    }

    let user_dir = rec
        .manifest
        .settings_schema
        .iter()
        .find(|f| f.kind == SettingFieldKind::Directory)
        .and_then(|f| settings.get(&f.key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    Ok(SandboxEnv {
        manifest: rec.manifest.clone(),
        script,
        settings,
        secret_values,
        user_dir,
        rt_handle: Some(state.rt.handle().clone()),
        kv: Arc::new(GlobalPluginKv::new(&rec.manifest.id)),
        offline: false,
    })
}

pub fn run_plugin_action_with_limits(
    state: &SipState,
    plugin_id: &str,
    action: &str,
    payload: &Value,
    max_http_calls: usize,
) -> Result<PluginExecutionResult> {
    let rec = resolve_enabled_record(state, plugin_id)?;
    let env = build_env(state, &rec)?;
    let started = Instant::now();
    let res = execute_js_action_with_limits(&env, action, payload, max_http_calls);
    let fallback_elapsed = started.elapsed().as_millis() as u64;
    match &res {
        Ok(ok_res) => {
            record_plugin_run_log(
                plugin_id,
                action,
                true,
                ok_res.elapsed_ms,
                None,
                &env.secret_values,
            );
            let msg = ok_res
                .data
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("执行成功");
            update_plugin_last_status(state, plugin_id, msg);
        }
        Err(err) => {
            let raw = err.to_string();
            let logged = record_plugin_run_log(
                plugin_id,
                action,
                false,
                fallback_elapsed,
                Some(&raw),
                &env.secret_values,
            );
            let msg = logged.error_message.as_deref().unwrap_or(&raw);
            update_plugin_last_status(state, plugin_id, &format!("失败：{msg}"));
        }
    }
    res
}

pub fn run_plugin_action(
    state: &SipState,
    plugin_id: &str,
    action: &str,
    payload: &Value,
) -> Result<PluginExecutionResult> {
    run_plugin_action_with_limits(state, plugin_id, action, payload, MAX_HTTP_CALLS)
}

pub fn test_plugin_connection(state: &SipState, plugin_id: &str) -> Result<PluginExecutionResult> {
    run_plugin_action(state, plugin_id, "testConnection", &json!({}))
}

fn load_export_item(state: &SipState, target_kind: &str, target_id: &str) -> Result<Value> {
    match target_kind {
        "article" => {
            let db = state.rss_read();
            let art = db
                .get_article(target_id)?
                .ok_or_else(|| anyhow!("未找到文章：{target_id}"))?;
            let md = art
                .content_html
                .as_deref()
                .map(|h| htmd::convert(h).unwrap_or_else(|_| art.summary.clone()))
                .unwrap_or_else(|| art.summary.clone());
            let highlights: Vec<Value> = db
                .list_highlights(None, None)
                .unwrap_or_default()
                .into_iter()
                .filter(|h| h.source_id == target_id)
                .map(|h| {
                    json!({
                        "quoteOrig": h.quote_orig,
                        "quoteZh": h.quote_zh,
                        "note": h.note,
                    })
                })
                .collect();
            Ok(json!({
                "kind": "article",
                "id": art.id,
                "title": art.title,
                "url": art.link,
                "author": art.source_name,
                "tags": art.labels,
                "markdown": md,
                "highlights": highlights,
            }))
        }
        "highlight" => {
            let hl = state
                .rss_read()
                .get_highlight(target_id)?
                .ok_or_else(|| anyhow!("未找到划线：{target_id}"))?;
            Ok(json!({
                "kind": "highlight",
                "id": hl.id,
                "title": if hl.source_title.trim().is_empty() { "Sip 划线".to_string() } else { hl.source_title },
                "url": hl.source_url,
                "tags": hl.tags,
                "quoteOrig": hl.quote_orig,
                "quoteZh": hl.quote_zh,
                "note": hl.note,
            }))
        }
        "highlights_batch" => {
            let items: Vec<Value> = state
                .rss_read()
                .list_highlights_limit(200)?
                .into_iter()
                .map(|hl| {
                    json!({
                        "kind": "highlight",
                        "id": hl.id,
                        "title": hl.source_title,
                        "url": hl.source_url,
                        "tags": hl.tags,
                        "quoteOrig": hl.quote_orig,
                        "quoteZh": hl.quote_zh,
                        "note": hl.note,
                    })
                })
                .collect();
            Ok(json!({ "items": items }))
        }
        "book_notes" => {
            let book = state
                .book_db
                .lock()
                .get_book(target_id)?
                .ok_or_else(|| anyhow!("未找到书籍：{target_id}"))?;
            let highlights: Vec<Value> = state
                .rss_read()
                .list_highlights(Some("book"), None)
                .unwrap_or_default()
                .into_iter()
                .filter(|h| h.source_id == target_id)
                .map(|h| {
                    json!({
                        "quoteOrig": h.quote_orig,
                        "quoteZh": h.quote_zh,
                        "note": h.note,
                    })
                })
                .collect();
            Ok(json!({
                "kind": "book_notes",
                "id": book.id,
                "title": book.title,
                "author": book.author,
                "tags": ["book", "notes"],
                "highlights": highlights,
            }))
        }
        other => Err(anyhow!("暂不支持的导出目标类型：{other}")),
    }
}

pub fn run_export(state: &SipState, payload: &Value) -> Result<PluginExecutionResult> {
    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("缺少 pluginId"))?;
    let target_kind = payload
        .get("targetKind")
        .and_then(Value::as_str)
        .unwrap_or("article");
    let target_id = payload
        .get("targetId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let item = if let Some(inline) = payload.get("item") {
        inline.clone()
    } else {
        load_export_item(state, target_kind, target_id)?
    };
    let action = if target_kind == "highlights_batch" {
        "exportBatch"
    } else {
        "exportItem"
    };
    run_plugin_action(state, plugin_id, action, &item)
}

pub fn run_catalog_list(
    state: &SipState,
    plugin_id: &str,
    path: &str,
    cursor: Option<&str>,
    filters: Option<&Value>,
    sort: Option<&str>,
) -> Result<PluginExecutionResult> {
    let rec = resolve_enabled_record(state, plugin_id)?;
    let mut res = run_plugin_action(
        state,
        plugin_id,
        "catalogList",
        &json!({
            "path": path,
            "cursor": cursor,
            "filters": filters.cloned().unwrap_or_else(|| json!({})),
            "sort": sort,
        }),
    )?;
    comic::rewrite_catalog_covers_with_logs(
        state,
        plugin_id,
        &rec.manifest.permissions,
        &mut res.data,
        &mut res.logs,
    );
    Ok(res)
}

pub fn run_catalog_search(
    state: &SipState,
    plugin_id: &str,
    query: &str,
    page: u64,
    filters: Option<&Value>,
    sort: Option<&str>,
) -> Result<PluginExecutionResult> {
    let rec = resolve_enabled_record(state, plugin_id)?;
    let mut res = run_plugin_action(
        state,
        plugin_id,
        "catalogSearch",
        &json!({
            "query": query,
            "page": page,
            "filters": filters.cloned().unwrap_or_else(|| json!({})),
            "sort": sort,
        }),
    )?;
    comic::rewrite_catalog_covers_with_logs(
        state,
        plugin_id,
        &rec.manifest.permissions,
        &mut res.data,
        &mut res.logs,
    );
    Ok(res)
}

pub fn run_catalog_detail(
    state: &SipState,
    plugin_id: &str,
    item_id: &str,
    item: Option<&Value>,
) -> Result<PluginExecutionResult> {
    let rec = resolve_enabled_record(state, plugin_id)?;
    let res = run_plugin_action(
        state,
        plugin_id,
        "catalogDetail",
        &json!({
            "id": item_id,
            "item": item.cloned().unwrap_or(Value::Null),
        }),
    );
    let mut res = match res {
        Ok(ok) => ok,
        Err(e) if e.to_string().contains("插件未导出方法：catalogDetail") => {
            return Ok(PluginExecutionResult {
                ok: true,
                data: json!({ "supported": false }),
                logs: Vec::new(),
                elapsed_ms: 0,
            });
        }
        Err(e) => return Err(e),
    };
    comic::rewrite_catalog_covers_with_logs(
        state,
        plugin_id,
        &rec.manifest.permissions,
        &mut res.data,
        &mut res.logs,
    );
    Ok(res)
}

pub fn run_catalog_action(
    state: &SipState,
    plugin_id: &str,
    payload: &Value,
) -> Result<PluginExecutionResult> {
    let rec = resolve_enabled_record(state, plugin_id)?;
    let mut res = run_plugin_action(state, plugin_id, "catalogAction", payload)?;
    comic::rewrite_catalog_covers_with_logs(
        state,
        plugin_id,
        &rec.manifest.permissions,
        &mut res.data,
        &mut res.logs,
    );
    Ok(res)
}

async fn fetch_catalog_download_bytes(
    state: &SipState,
    plugin_id: &str,
    item_id: &str,
    file_name: &str,
    format: Option<&str>,
    variant_id: Option<&str>,
) -> Result<(Vec<u8>, String)> {
    let rec = resolve_enabled_record(state, plugin_id)?;
    let resolved = run_plugin_action(
        state,
        plugin_id,
        "catalogResolveDownload",
        &json!({
            "id": item_id,
            "name": file_name,
            "format": format,
            "variantId": variant_id,
        }),
    )?;
    let url_raw = resolved
        .data
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("插件未返回有效的下载直链"))?;
    let parsed_url = reqwest::Url::parse(url_raw)?;
    super::security::check_domain_allowed(&parsed_url, &rec.manifest.permissions)?;

    let mut headers = HeaderMap::new();
    if let Some(obj) = resolved.data.get("headers").and_then(Value::as_object) {
        for (k, v) in obj {
            if let (Ok(hk), Ok(hv)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(v.as_str().unwrap_or("")),
            ) {
                headers.insert(hk, hv);
            }
        }
    }

    let safe_name = resolved
        .data
        .get("fileName")
        .and_then(Value::as_str)
        .unwrap_or(file_name)
        .replace(['/', '\\', '\0'], "_");
    let client = Client::builder().timeout(Duration::from_secs(90)).build()?;
    let resp = client.get(parsed_url).headers(headers).send().await?;
    ensure!(
        resp.status().is_success(),
        "下载文件失败（HTTP {}）",
        resp.status().as_u16()
    );
    let bytes = resp.bytes().await?;
    ensure!(
        bytes.len() <= 200 * 1024 * 1024,
        "下载文件超过 200 MB 上限"
    );
    Ok((bytes.to_vec(), safe_name))
}

pub async fn run_catalog_download(
    state: &SipState,
    plugin_id: &str,
    item_id: &str,
    file_name: &str,
    format: Option<&str>,
    variant_id: Option<&str>,
    target_path: Option<&str>,
) -> Result<Value> {
    let (bytes, safe_name) =
        fetch_catalog_download_bytes(state, plugin_id, item_id, file_name, format, variant_id)
            .await?;
    let ext = Path::new(&safe_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            format
                .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "pdf".to_string());
    let dest = if let Some(raw_target) = target_path.map(str::trim).filter(|s| !s.is_empty()) {
        let target = crate::desktop_files::local_path(raw_target)?;
        crate::desktop_files::save_bytes_to_path(&bytes, &target, &ext)?
    } else {
        let downloads = crate::desktop_files::export_folder("", "")?;
        let raw_stem = Path::new(&safe_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(file_name);
        let stem = crate::desktop_files::safe_stem(raw_stem, "Sip-Paper", 80);
        crate::desktop_files::save_named(bytes.as_slice(), &downloads, &stem, &ext)?
    };
    Ok(json!({
        "ok": true,
        "path": dest.to_string_lossy(),
        "bytes": bytes.len(),
    }))
}

pub async fn run_catalog_import(
    state: &SipState,
    plugin_id: &str,
    item_id: &str,
    file_name: &str,
    format: Option<&str>,
    variant_id: Option<&str>,
) -> Result<Value> {
    let (bytes, safe_name) =
        fetch_catalog_download_bytes(state, plugin_id, item_id, file_name, format, variant_id)
            .await?;
    let job_dir = state
        .data_dir
        .join("plugin-downloads")
        .join(format!("cat-{}", chrono::Utc::now().timestamp_millis()));
    std::fs::create_dir_all(&job_dir)?;
    let dest = job_dir.join(if safe_name.trim().is_empty() {
        "book.epub"
    } else {
        safe_name.trim()
    });
    std::fs::write(&dest, &bytes)?;

    let imported = import_book_from_path(state, &dest.to_string_lossy(), false);
    let _ = std::fs::remove_dir_all(&job_dir);
    imported
}

pub const PLUGIN_FEED_URL_PREFIX: &str = "sip-plugin://";
const FEED_CURSOR_KV_PREFIX: &str = "plugins_v2_feed_cursor:";
const IMPORT_CURSOR_KV_PREFIX: &str = "plugins_v2_import_cursor:";

pub fn is_plugin_feed_url(url: &str) -> bool {
    url.trim().starts_with(PLUGIN_FEED_URL_PREFIX)
}

pub fn plugin_feed_id(plugin_id: &str) -> String {
    format!("plugin-{}", plugin_id.trim())
}

fn short_id_hash(raw: &str) -> String {
    super::security::sha256_hex(raw.as_bytes())[..16].to_string()
}

fn escape_html_text(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn render_inline_md(raw: &str) -> String {
    let escaped = escape_html_text(raw);
    let mut out = String::with_capacity(escaped.len());
    let mut rest = escaped.as_str();
    while let Some(open_b) = rest.find('[') {
        out.push_str(&rest[..open_b]);
        let after_b = &rest[open_b + 1..];
        if let Some(close_b) = after_b.find("](") {
            let label = &after_b[..close_b];
            let after_lp = &after_b[close_b + 2..];
            if let Some(close_p) = after_lp.find(')') {
                let href = after_lp[..close_p].trim();
                if href.starts_with("https://") || href.starts_with("http://") {
                    out.push_str("<a href=\"");
                    out.push_str(href);
                    out.push_str("\" target=\"_blank\" rel=\"noopener noreferrer\">");
                    out.push_str(label);
                    out.push_str("</a>");
                    rest = &after_lp[close_p + 1..];
                    continue;
                }
            }
        }
        out.push('[');
        rest = after_b;
    }
    out.push_str(rest);
    out
}

pub(super) fn render_plugin_body_html(
    html: Option<&str>,
    markdown: Option<&str>,
) -> Option<String> {
    if let Some(h) = html.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(h.to_string());
    }
    let md = markdown.map(str::trim).filter(|s| !s.is_empty())?;
    let mut out: Vec<String> = Vec::new();
    let mut in_list = false;
    let close_list = |out: &mut Vec<String>, in_list: &mut bool| {
        if *in_list {
            out.push("</ul>".to_string());
            *in_list = false;
        }
    };
    for raw_line in md.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            close_list(&mut out, &mut in_list);
            continue;
        }
        if let Some(h) = line.strip_prefix("### ") {
            close_list(&mut out, &mut in_list);
            out.push(format!("<h3>{}</h3>", render_inline_md(h.trim())));
        } else if let Some(h) = line.strip_prefix("## ") {
            close_list(&mut out, &mut in_list);
            out.push(format!("<h2>{}</h2>", render_inline_md(h.trim())));
        } else if let Some(h) = line.strip_prefix("# ") {
            close_list(&mut out, &mut in_list);
            out.push(format!("<h1>{}</h1>", render_inline_md(h.trim())));
        } else if let Some(q) = line.strip_prefix("> ") {
            close_list(&mut out, &mut in_list);
            out.push(format!("<blockquote><p>{}</p></blockquote>", render_inline_md(q.trim())));
        } else if let Some(li) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")) {
            if !in_list {
                out.push("<ul>".to_string());
                in_list = true;
            }
            out.push(format!("<li>{}</li>", render_inline_md(li.trim())));
        } else {
            close_list(&mut out, &mut in_list);
            out.push(format!("<p>{}</p>", render_inline_md(line)));
        }
    }
    close_list(&mut out, &mut in_list);
    Some(out.join("\n"))
}

pub(super) fn parse_inbound_timestamp_ms(val: Option<&Value>) -> i64 {
    let now = chrono::Utc::now().timestamp_millis();
    let Some(v) = val else { return now };
    if let Some(n) = v.as_i64() {
        if n <= 0 {
            return now;
        }
        return if n < 10_000_000_000 { n * 1000 } else { n };
    }
    if let Some(raw) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(raw) {
            return dt.timestamp_millis();
        }
        if let Ok(dt) = chrono::DateTime::parse_from_rfc2822(raw) {
            return dt.timestamp_millis();
        }
        if let Ok(nd) = chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S") {
            return nd.and_utc().timestamp_millis();
        }
        if let Ok(d) = chrono::NaiveDate::parse_from_str(raw, "%Y-%m-%d") {
            return d
                .and_hms_opt(0, 0, 0)
                .map(|dt| dt.and_utc().timestamp_millis())
                .unwrap_or(now);
        }
    }
    now
}

fn opt_non_empty(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

pub(super) fn build_inbound_article(
    plugin_id: &str,
    feed_id: &str,
    feed_title: &str,
    raw: &Value,
) -> Option<RssArticle> {
    let title = opt_non_empty(raw.get("title")).unwrap_or_default();
    let link = opt_non_empty(raw.get("url"))
        .or_else(|| opt_non_empty(raw.get("link")))
        .unwrap_or_default();
    if title.is_empty() && link.is_empty() {
        return None;
    }
    let ext_key = opt_non_empty(raw.get("id"))
        .or_else(|| opt_non_empty(raw.get("externalId")))
        .or_else(|| if !link.is_empty() { Some(link.clone()) } else { None })
        .unwrap_or_else(|| title.clone());
    let art_id = format!("plugin:{plugin_id}:{}", short_id_hash(&ext_key));
    let html = raw.get("html").or_else(|| raw.get("contentHtml")).and_then(Value::as_str);
    let md = raw.get("markdown").or_else(|| raw.get("contentMarkdown")).and_then(Value::as_str);
    let content_html = render_plugin_body_html(html, md);
    let summary = opt_non_empty(raw.get("summary"))
        .or_else(|| opt_non_empty(raw.get("excerpt")))
        .or_else(|| md.map(|s| s.chars().take(240).collect()))
        .unwrap_or_default();
    let published = opt_non_empty(raw.get("publishedAt")).or_else(|| opt_non_empty(raw.get("published")));
    let published_ts = parse_inbound_timestamp_ms(
        raw.get("publishedAt")
            .or_else(|| raw.get("publishedTs"))
            .or_else(|| raw.get("published")),
    );
    let tags: Vec<String> = raw
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    Some(RssArticle {
        id: art_id,
        source_id: feed_id.to_string(),
        source_name: opt_non_empty(raw.get("author")).unwrap_or_else(|| feed_title.to_string()),
        origin: "personal".to_string(),
        title: if title.is_empty() { link.clone() } else { title },
        title_zh: opt_non_empty(raw.get("titleZh")),
        summary,
        link,
        image: opt_non_empty(raw.get("image")).or_else(|| opt_non_empty(raw.get("coverUrl"))),
        audio_url: opt_non_empty(raw.get("audioUrl")),
        video_url: opt_non_empty(raw.get("videoUrl")),
        published,
        published_ts,
        content_html,
        labels: tags,
        ..Default::default()
    })
}

pub(super) fn build_inbound_highlight(
    plugin_id: &str,
    default_source_id: &str,
    raw: &Value,
) -> Option<HighlightItem> {
    let quote_orig = opt_non_empty(raw.get("quoteOrig"))
        .or_else(|| opt_non_empty(raw.get("text")))
        .or_else(|| opt_non_empty(raw.get("quote")))
        .unwrap_or_default();
    let quote_zh = opt_non_empty(raw.get("quoteZh")).unwrap_or_default();
    if quote_orig.is_empty() && quote_zh.is_empty() {
        return None;
    }
    let source_url = opt_non_empty(raw.get("sourceUrl"))
        .or_else(|| opt_non_empty(raw.get("url")))
        .unwrap_or_default();
    let ext_raw = opt_non_empty(raw.get("externalId"))
        .or_else(|| opt_non_empty(raw.get("id")))
        .unwrap_or_else(|| format!("{quote_orig}|{source_url}"));
    let hl_id = format!("hl:plugin:{plugin_id}:{}", short_id_hash(&ext_raw));
    let external_id = format!("plugin:{plugin_id}:{ext_raw}");
    let tags: Vec<String> = raw
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    Some(HighlightItem {
        id: hl_id,
        source_kind: opt_non_empty(raw.get("sourceKind")).unwrap_or_else(|| "web_clip".to_string()),
        source_id: opt_non_empty(raw.get("sourceId")).unwrap_or_else(|| default_source_id.to_string()),
        source_title: opt_non_empty(raw.get("sourceTitle"))
            .or_else(|| opt_non_empty(raw.get("title")))
            .unwrap_or_else(|| "外部导入".to_string()),
        source_author: opt_non_empty(raw.get("sourceAuthor"))
            .or_else(|| opt_non_empty(raw.get("author")))
            .unwrap_or_default(),
        source_url,
        quote_orig,
        quote_zh,
        note: opt_non_empty(raw.get("note")).unwrap_or_default(),
        time_label: opt_non_empty(raw.get("timeLabel")).unwrap_or_default(),
        timestamp_sec: raw.get("timestampSec").and_then(Value::as_f64),
        created_at: parse_inbound_timestamp_ms(raw.get("createdAt")),
        color: opt_non_empty(raw.get("color")).unwrap_or_default(),
        tags,
        anchor_json: "{}".to_string(),
        position_order: raw.get("positionOrder").and_then(Value::as_f64).unwrap_or(0.0),
        external_id,
        color_updated_at: 0,
        range_updated_at: 0,
        note_updated_at: 0,
        quote_zh_updated_at: 0,
    })
}

pub fn run_feed_fetch(
    state: &SipState,
    plugin_id: &str,
    cursor: Option<&str>,
) -> Result<Value> {
    let rec = resolve_enabled_record(state, plugin_id)?;
    let kv_key = format!("{FEED_CURSOR_KV_PREFIX}{plugin_id}");
    let effective_cursor = cursor
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| state.rss_read().get_kv(&kv_key).filter(|s| !s.trim().is_empty()));

    let res = run_plugin_action(
        state,
        plugin_id,
        "feedFetchItems",
        &json!({ "cursor": effective_cursor, "limit": 50 }),
    )?;

    let feed_id = plugin_feed_id(plugin_id);
    let feed_url = format!("{PLUGIN_FEED_URL_PREFIX}{plugin_id}");
    let feed_title = opt_non_empty(res.data.get("feedTitle")).unwrap_or_else(|| rec.manifest.name.clone());
    let group_name = opt_non_empty(res.data.get("groupName")).unwrap_or_else(|| "插件订阅".to_string());
    let site_url = opt_non_empty(res.data.get("siteUrl")).or_else(|| {
        if rec.manifest.homepage.trim().is_empty() {
            None
        } else {
            Some(rec.manifest.homepage.clone())
        }
    });
    let avatar_url = opt_non_empty(res.data.get("avatarUrl"));
    let next_cursor = opt_non_empty(res.data.get("nextCursor"));
    let now_ms = chrono::Utc::now().timestamp_millis();

    let feed = PersonalFeed {
        id: feed_id.clone(),
        title: feed_title.clone(),
        url: feed_url,
        group_name,
        site_url,
        updated_at: now_ms,
        last_error: None,
        unread_count: 0,
        feed_kind: "rss".to_string(),
        platform: "plugin".to_string(),
        handle: plugin_id.to_string(),
        avatar_url,
        created_at: now_ms,
        article_count: 0,
        latest_published_ts: 0,
    };

    let raw_items = res
        .data
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let articles: Vec<RssArticle> = raw_items
        .iter()
        .filter_map(|it| build_inbound_article(plugin_id, &feed_id, &feed_title, it))
        .collect();
    let fetched = articles.len();

    let added = {
        let mut db = state.rss_db.lock();
        db.upsert_personal_feed(&feed)?;
        let inserted = if articles.is_empty() {
            0
        } else {
            db.upsert_articles(&articles)?
        };
        if let Some(c) = &next_cursor {
            let _ = db.set_kv(&kv_key, c);
        }
        let _ = db.set_personal_feed_error(&feed_id, None);
        inserted
    };

    let status_msg = opt_non_empty(res.data.get("message"))
        .unwrap_or_else(|| format!("已拉取 {fetched} 篇（新增 {added} 篇）"));
    update_plugin_last_status(state, plugin_id, &status_msg);

    Ok(json!({
        "ok": true,
        "feedId": feed_id,
        "feedTitle": feed_title,
        "fetched": fetched,
        "added": added,
        "nextCursor": next_cursor,
        "message": status_msg,
        "logs": res.logs,
        "elapsedMs": res.elapsed_ms,
    }))
}

pub fn refresh_plugin_feed(state: &SipState, feed: &PersonalFeed) -> Result<(usize, usize)> {
    let plugin_id = feed
        .url
        .trim()
        .strip_prefix(PLUGIN_FEED_URL_PREFIX)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("无效的插件订阅地址：{}", feed.url))?;
    match run_feed_fetch(state, plugin_id, None) {
        Ok(val) => {
            let fetched = val.get("fetched").and_then(Value::as_u64).unwrap_or(0) as usize;
            let added = val.get("added").and_then(Value::as_u64).unwrap_or(0) as usize;
            Ok((fetched, added))
        }
        Err(e) => {
            let msg = e.to_string();
            let _ = state.rss_db.lock().set_personal_feed_error(&feed.id, Some(&msg));
            Err(e)
        }
    }
}

pub fn run_inbound_import(
    state: &SipState,
    plugin_id: &str,
    reset_cursor: bool,
) -> Result<Value> {
    let rec = resolve_enabled_record(state, plugin_id)?;
    let kv_key = format!("{IMPORT_CURSOR_KV_PREFIX}{plugin_id}");
    let effective_cursor = if reset_cursor {
        None
    } else {
        state.rss_read().get_kv(&kv_key).filter(|s| !s.trim().is_empty())
    };

    let res = run_plugin_action(
        state,
        plugin_id,
        "importBatch",
        &json!({ "cursor": effective_cursor, "limit": 100 }),
    )?;

    let feed_id = plugin_feed_id(plugin_id);
    let feed_url = format!("{PLUGIN_FEED_URL_PREFIX}{plugin_id}");
    let feed_title = opt_non_empty(res.data.get("feedTitle")).unwrap_or_else(|| rec.manifest.name.clone());
    let group_name = opt_non_empty(res.data.get("groupName")).unwrap_or_else(|| "插件导入".to_string());
    let next_cursor = opt_non_empty(res.data.get("nextCursor"));
    let has_more = res
        .data
        .get("hasMore")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| next_cursor.is_some());
    let now_ms = chrono::Utc::now().timestamp_millis();

    let raw_articles = res
        .data
        .get("articles")
        .or_else(|| res.data.get("items"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut articles: Vec<RssArticle> = Vec::new();
    let mut bookmarked_ids: Vec<String> = Vec::new();
    for raw in &raw_articles {
        if let Some(art) = build_inbound_article(plugin_id, &feed_id, &feed_title, raw) {
            if raw.get("bookmarked").and_then(Value::as_bool).unwrap_or(false) {
                bookmarked_ids.push(art.id.clone());
            }
            articles.push(art);
        }
    }

    let raw_highlights = res
        .data
        .get("highlights")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let highlights: Vec<HighlightItem> = raw_highlights
        .iter()
        .filter_map(|raw| build_inbound_highlight(plugin_id, &feed_id, raw))
        .collect();

    let articles_fetched = articles.len();
    let mut highlights_imported = 0usize;
    let articles_added = {
        let mut db = state.rss_db.lock();
        let added = if !articles.is_empty() {
            let feed = PersonalFeed {
                id: feed_id.clone(),
                title: feed_title.clone(),
                url: feed_url,
                group_name,
                site_url: if rec.manifest.homepage.trim().is_empty() {
                    None
                } else {
                    Some(rec.manifest.homepage.clone())
                },
                updated_at: now_ms,
                last_error: None,
                unread_count: 0,
                feed_kind: "rss".to_string(),
                platform: "plugin".to_string(),
                handle: plugin_id.to_string(),
                avatar_url: opt_non_empty(res.data.get("avatarUrl")),
                created_at: now_ms,
                article_count: 0,
                latest_published_ts: 0,
            };
            db.upsert_personal_feed(&feed)?;
            let count = db.upsert_articles(&articles)?;
            for bid in &bookmarked_ids {
                let _ = db.set_bookmark(bid, true);
            }
            count
        } else {
            0
        };
        for hl in &highlights {
            if db.insert_highlight(hl).is_ok() {
                highlights_imported += 1;
            }
        }
        if let Some(c) = &next_cursor {
            let _ = db.set_kv(&kv_key, c);
        }
        added
    };

    let status_msg = opt_non_empty(res.data.get("message")).unwrap_or_else(|| {
        format!(
            "已导入文章 {articles_added}/{articles_fetched} 篇、划线 {highlights_imported} 条"
        )
    });
    update_plugin_last_status(state, plugin_id, &status_msg);

    Ok(json!({
        "ok": true,
        "feedId": feed_id,
        "articlesFetched": articles_fetched,
        "articlesAdded": articles_added,
        "highlightsImported": highlights_imported,
        "hasMore": has_more,
        "nextCursor": next_cursor,
        "message": status_msg,
        "logs": res.logs,
        "elapsedMs": res.elapsed_ms,
    }))
}

pub fn run_sync(state: &SipState, plugin_id: &str, payload: &Value) -> Result<PluginExecutionResult> {
    run_plugin_action(state, plugin_id, "syncPush", payload)
}

// ── Translator, Assistant Tools, Hooks, Dynamic Settings, Local Install ──────

pub fn run_translate_batch(
    state: &SipState,
    plugin_id: &str,
    texts: &[String],
    from: Option<&str>,
    to: &str,
) -> Result<Value> {
    let res = run_plugin_action(
        state,
        plugin_id,
        "translateBatch",
        &json!({
            "texts": texts,
            "from": from,
            "to": to,
        }),
    )?;
    let translations: Vec<String> = res
        .data
        .get("translations")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|v| v.as_str().map(String::from).unwrap_or_else(|| v.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let detected_lang = res.data.get("detectedLang").cloned().unwrap_or(Value::Null);
    Ok(json!({
        "translations": translations,
        "detectedLang": detected_lang,
    }))
}

pub fn run_lookup_term(
    state: &SipState,
    plugin_id: &str,
    term: &str,
    context: Option<&str>,
    target_lang: Option<&str>,
) -> Result<Value> {
    let res = run_plugin_action(
        state,
        plugin_id,
        "lookupTerm",
        &json!({
            "term": term,
            "context": context,
            "targetLang": target_lang,
        }),
    )?;
    Ok(res.data)
}

pub fn run_assistant_list_tools(state: &SipState, plugin_id: Option<&str>) -> Result<Value> {
    if get_safe_mode_state(state).safe_mode {
        return Ok(json!({ "tools": [] }));
    }
    let filter_id = plugin_id.map(str::trim).filter(|s| !s.is_empty());
    let records = load_installed_records(state);
    let mut tools = Vec::new();
    for rec in records {
        if !rec.enabled || rec.manifest.runtime != PluginRuntime::JsSandbox {
            continue;
        }
        if let Some(fid) = filter_id {
            if rec.manifest.id != fid {
                continue;
            }
        } else if !rec
            .manifest
            .capabilities
            .contains(&PluginCapability::AssistantTool)
        {
            continue;
        }
        if let Ok(res) = run_plugin_action(state, &rec.manifest.id, "listTools", &json!({})) {
            let list = res
                .data
                .get("tools")
                .and_then(Value::as_array)
                .or_else(|| res.data.as_array());
            if let Some(arr) = list {
                for item in arr {
                    let Some(name) = item.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    tools.push(json!({
                        "pluginId": rec.manifest.id,
                        "pluginName": rec.manifest.name,
                        "name": name,
                        "description": item.get("description").and_then(Value::as_str).unwrap_or(""),
                        "parametersSchema": item.get("parametersSchema").cloned().unwrap_or(Value::Null),
                    }));
                }
            }
        }
    }
    Ok(json!({ "tools": tools }))
}

pub fn run_assistant_call_tool(
    state: &SipState,
    plugin_id: &str,
    name: &str,
    arguments: &Value,
) -> Result<PluginExecutionResult> {
    run_plugin_action(
        state,
        plugin_id,
        "callTool",
        &json!({
            "name": name,
            "arguments": arguments,
        }),
    )
}

pub fn run_hook_transform(
    state: &SipState,
    plugin_id: &str,
    item: &Value,
) -> Result<PluginExecutionResult> {
    run_plugin_action(state, plugin_id, "transformItem", item)
}

pub fn run_hook_event(
    state: &SipState,
    plugin_id: &str,
    event: &str,
    data: &Value,
) -> Result<PluginExecutionResult> {
    run_plugin_action(
        state,
        plugin_id,
        "onEvent",
        &json!({
            "event": event,
            "data": data,
        }),
    )
}

pub fn dispatch_plugin_hooks_async(state: Arc<SipState>, event: &str, data: Value) {
    if get_safe_mode_state(&state).safe_mode {
        return;
    }
    let targets: Vec<String> = load_installed_records(&state)
        .into_iter()
        .filter(|r| {
            r.enabled
                && r.manifest.runtime == PluginRuntime::JsSandbox
                && r.manifest.capabilities.contains(&PluginCapability::Hook)
                && r.manifest.hook_events.iter().any(|e| e == event)
        })
        .map(|r| r.manifest.id)
        .collect();
    if targets.is_empty() {
        return;
    }
    let event_name = event.to_string();
    std::thread::spawn(move || {
        for pid in targets {
            let _ = run_hook_event(&state, &pid, &event_name, &data);
        }
    });
}

pub fn run_dynamic_setting_options(
    state: &SipState,
    plugin_id: &str,
    action: &str,
) -> Result<Value> {
    let trimmed = action.trim();
    ensure!(!trimmed.is_empty(), "缺少动态选项 action");
    let res = run_plugin_action(state, plugin_id, trimmed, &json!({}))?;
    let options = res
        .data
        .get("options")
        .and_then(Value::as_array)
        .cloned()
        .or_else(|| res.data.as_array().cloned())
        .unwrap_or_default();
    Ok(json!({ "options": options }))
}

pub fn install_local_plugin_dir(state: &SipState, dir_path: &str) -> Result<InstalledPlugin> {
    let trimmed = dir_path.trim();
    ensure!(!trimmed.is_empty(), "缺少插件目录路径 dirPath");
    let dir = Path::new(trimmed);
    ensure!(dir.is_dir(), "目录不存在：{trimmed}");
    let (manifest_raw, script_js, report) = read_local_plugin_bundle(dir)?;
    ensure!(
        report.valid,
        "插件未通过安全校验：{}",
        report.errors.join("；")
    );
    let manifest = report.manifest.ok_or_else(|| anyhow!("插件清单缺失"))?;
    let sha = compute_bundle_sha256(&manifest_raw, script_js.as_deref());
    let expected_sha = sha256_hex(
        format!(
            "{manifest_raw}{}",
            script_js
                .as_deref()
                .map(|s| format!("\n---\n{s}"))
                .unwrap_or_default()
        )
        .as_bytes(),
    );
    ensure!(sha == expected_sha, "本地插件包 SHA-256 校验失败");

    if get_safe_mode_state(state).safe_mode {
        super::storage::set_safe_mode(state, false)?;
    }
    write_plugin_files(
        &state.data_dir,
        &manifest.id,
        &manifest_raw,
        &manifest.entry,
        script_js.as_deref(),
    )?;

    let now = chrono::Utc::now().timestamp_millis();
    let mut records = load_installed_records(state);
    let rec = if let Some(existing) = records.iter_mut().find(|r| r.manifest.id == manifest.id) {
        existing.manifest = manifest.clone();
        existing.updated_at = now;
        existing.source_kind = "local".to_string();
        existing.source_ref = trimmed.to_string();
        existing.sha256 = sha;
        existing.enabled = true;
        existing.clone()
    } else {
        let created = InstalledRecord {
            manifest: manifest.clone(),
            enabled: true,
            installed_at: now,
            updated_at: now,
            source_kind: "local".to_string(),
            source_ref: trimmed.to_string(),
            sha256: sha,
            last_status: None,
        };
        records.push(created.clone());
        created
    };
    save_installed_records(state, &records)?;
    Ok(build_installed_view(state, &rec))
}

pub fn build_agent_prompt(scenario: &str, idea: &str) -> String {
    let custom = if idea.trim().is_empty() {
        match scenario {
            "obsidian" => "将文章、划线和读书笔记导出到我亲选的本地 Obsidian/Logseq 文件夹",
            "openlist" => "接入我的自建 OpenList/AList 网盘或私有网盘，浏览目录并一键导入电子书",
            "opds" => "接入我的私有 OPDS 1.2 书库，支持搜索和下载 EPUB",
            "feed" => "抓取某个没有 RSS 的网站/专栏，转成 Sip 阅读流",
            "import" => "将外部工具（如 Raindrop / Cubox / Readwise / Telegram 收藏 / Notion 待读表）的文章与划线增量导入 Sip",
            "comic" => "接入合法公开漫画或绘本源，实现浏览、搜索、章节详情、分页图片代理与下载为 CBZ 书架漫画",
            "translator" => "接入自定义翻译引擎或专业术语词典，提供批量翻译与划词释义",
            "assistant_tool" => "为学习助理新增自定义工具（listTools / callTool），扩展问答与资料查询能力",
            "hook" => "监听文章入库、划线创建、已读与导书事件（onArticleIngest/onHighlightCreated/onArticleRead/onBookImported），自动执行轻量化加工或同步",
            "remix" => "基于现有开源插件快速改造/二次创作：保留安全白名单与沙箱结构，调整目标站点解析与输出字段",
            _ => "将文章、划线和读书笔记一键导出到 Notion / Flomo / 飞书等外部服务",
        }
    } else {
        idea.trim()
    };

    let kind_hint = match scenario {
        "openlist" | "opds" => "catalog",
        "feed" => "feed",
        "import" => "importer",
        "comic" => "comic",
        "translator" => "translator",
        "assistant_tool" => "assistant_tool",
        "hook" => "hook",
        "remix" => "exporter",
        _ => "exporter",
    };

    format!(
        r#"请帮我为 Sip（细品）桌面端设计并开发一个体验出色的社区插件（sip-plugin/v2.2），需求如下：
{custom}

请全程自主完成以下步骤（我是零基础用户，能自动完成的事不要让我手写代码）：
1. 先运行 `sip plugin skill` 读取完整的 Sip 插件开发规范、「优秀插件设计指南」与安全规则。
2. 运行 `sip plugin init my-{kind_hint}-plugin --kind {kind_hint}` 生成脚手架。
3. 编写 `manifest.json`（只声明最小必需权限：`domains` 白名单、`localNetwork`、`fs: "none" | "user-picked-dir"`、`secrets`、可选 `fundingUrl` / `hookEvents`；如果是 `catalog` 插件，记得配置 `manifest.catalog` 默认 `defaultLayout`/`coverAspect`/`cardStyle`/`searchPlaceholder` 等）。
4. 编写纯 JS 数据逻辑 `main.js`（注意沙箱为同步 Boa JS，禁止 `async/await`、`Promise`、`fetch` 与 Node API，统一使用 `sip.http.fetch` / `sip.html.select` / `sip.xml.parse` / `sip.utils.hmacSha256` / `sip.kv` / `sip.fs`；不要写 UI，不要使用 eval / new Function / require / import / child_process）。
   - 如果包含列表/浏览界面，请充分使用声明式字段让界面像原生一样灵活好用：选择合适的 `view.layout`（`list` / `grid` / `bookshelf` / `gallery`）、定制 `searchPlaceholder`、`tabs` 分类条、`sections` 横向精选书架、`filters`/`sortOptions` 筛选排序、`hero`/`notice` 状态与额度横幅、`pageActions` 工具栏按钮，以及条目级的 `coverUrl`、`gallery`、`subtitle`、`summary`、`reason`、`badge`、`rating`、`tags`、`meta`、`variants`（多格式下载）、`actions`。
   - **按需详情与自定义交互**：实现 `catalogDetail(ctx, {{ id, item }})` 在用户点击单条时懒加载完整简介/多格式/预览图（避免列表页 N+1 拉详情）；实现 `catalogAction(ctx, {{ actionId, itemId?, item?, path?, payload? }})` 处理收藏、搜同作者、查额度、清缓存等按钮（可返回 `message` / `patchItem` / `notice` / `hero` / `searchQuery` / `navigatePath` / `refresh`）。
   - **用户个性化**：善用 `settingsSchema`（如 `defaultView`、语言偏好、是否开启首页精选书架等）把视觉和内容偏好交给用户自定义。
   - **封面图避坑**：`catalog` 与 `comic` 返回的 `coverUrl` / `hero.coverUrl` / `gallery` / `sections[].items[].coverUrl` 都会走宿主 `/plugin-asset` 代理，必须是完整 `http(s)://` 链接，并且**一定要把图片 CDN 域名加入 `permissions.domains`**；需要认证或防盗链头时放在 `defaultHeaders` 或 `coverHeaders`。
   - 做好数据清洗（解码或剥离 HTML 标签、用 `sip.kv` 缓存热点数据避免超出单次 16 次 HTTP 限制）与结构化错误处理（`NOT_CONFIGURED:` / `AUTH_EXPIRED:` / `RATE_LIMITED:` / `UPSTREAM_ERROR:`）。
5. 运行 `sip plugin validate ./my-{kind_hint}-plugin` 确保安全扫描和校验通过。
6. 运行 `sip plugin test ./my-{kind_hint}-plugin`（并对目标核心 action 逐个测试，检查是否出现图片 CDN 域名拦截警告），确保在真实 Rust Boa 沙箱中验证通过。
7. 运行 `sip plugin install ./my-{kind_hint}-plugin` 本地试装到我的 Sip 桌面端。
8. 最后运行 `sip plugin pack ./my-{kind_hint}-plugin` 生成 SHA-256 与 `registryEntry`。若我同意上架社区市场，可将插件推送到我公开 GitHub 仓库的固定 Tag 后，直接 POST 到 `https://sip-plugins.qiaomu.ai/api/submissions`（JSON 含 `manifestUrl` 与 `liabilityAccepted: true`），或运行 `sip plugin publish` 发起 PR（注明合规与法律责任由提交者本人承担）。

如果需要我提供 API Token、服务地址或选择目录，请用简短大白话向我确认。"#
    )
}
