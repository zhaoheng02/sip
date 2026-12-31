/**
 * [INPUT]: embedded official starter plugins via include_str!, reqwest, storage, security, state::SipState
 * [OUTPUT]: manages bundled + decentralized remote registries, marketplace browse/search/sort, anonymous views/installs metrics, preview, SHA-256 verified install, update, and uninstall
 * [POS]: Marketplace registry subsystem for sip-plugin/v2
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use super::schema::{
    InstalledPlugin, PluginManifestV2, PluginRuntime, PluginStatsEntry, PluginValidationReport,
    RegistryDocument, RegistryEntry, RegistrySource, OFFICIAL_REGISTRY_ID,
};
use super::security::{
    compute_bundle_sha256, sha256_hex, validate_manifest, validate_remote_url_pinned,
    MAX_MANIFEST_BYTES, MAX_SCRIPT_BYTES,
};
use super::storage::{
    build_installed_view, delete_plugin_secrets, get_safe_mode_state, list_installed_plugins,
    list_registries, load_installed_records, remove_plugin_files, save_installed_records,
    save_registries, write_plugin_files, InstalledRecord,
};
use crate::state::SipState;
use anyhow::{anyhow, ensure, Result};
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

const BUNDLED_REGISTRY_JSON: &str =
    include_str!("../../../../plugins-marketplace/registry/registry.json");

const NOTION_MANIFEST: &str =
    include_str!("../../../../plugins-marketplace/official-plugins/notion-exporter/manifest.json");
const NOTION_SCRIPT: &str =
    include_str!("../../../../plugins-marketplace/official-plugins/notion-exporter/main.js");
const NOTION_README: &str =
    include_str!("../../../../plugins-marketplace/official-plugins/notion-exporter/README.md");

const OBSIDIAN_MANIFEST: &str =
    include_str!("../../../../plugins-marketplace/official-plugins/obsidian-exporter/manifest.json");
const OBSIDIAN_SCRIPT: &str =
    include_str!("../../../../plugins-marketplace/official-plugins/obsidian-exporter/main.js");
const OBSIDIAN_README: &str =
    include_str!("../../../../plugins-marketplace/official-plugins/obsidian-exporter/README.md");

const OPENLIST_MANIFEST: &str =
    include_str!("../../../../plugins-marketplace/official-plugins/openlist-opds-catalog/manifest.json");
const OPENLIST_SCRIPT: &str =
    include_str!("../../../../plugins-marketplace/official-plugins/openlist-opds-catalog/main.js");
const OPENLIST_README: &str =
    include_str!("../../../../plugins-marketplace/official-plugins/openlist-opds-catalog/README.md");

const CACHE_ENTRIES_KV: &str = "plugins_v2_registry_cache";
const CACHE_STATS_KV: &str = "plugins_v2_stats_cache";
const LOCAL_METRICS_KV: &str = "plugins_v2_local_metrics";

pub fn bundled_starter_bundle(id: &str) -> Option<(&'static str, &'static str, &'static str)> {
    match id {
        "notion-exporter" => Some((NOTION_MANIFEST, NOTION_SCRIPT, NOTION_README)),
        "obsidian-exporter" => Some((OBSIDIAN_MANIFEST, OBSIDIAN_SCRIPT, OBSIDIAN_README)),
        "openlist-opds-catalog" => Some((OPENLIST_MANIFEST, OPENLIST_SCRIPT, OPENLIST_README)),
        _ => None,
    }
}

pub fn bundled_registry_entries() -> Vec<RegistryEntry> {
    let Ok(doc) = serde_json::from_str::<RegistryDocument>(BUNDLED_REGISTRY_JSON) else {
        return Vec::new();
    };
    doc.plugins
        .into_iter()
        .map(|mut e| {
            e.registry_id = OFFICIAL_REGISTRY_ID.to_string();
            e.registry_name = doc.name.clone();
            e.official_starter = true;
            e
        })
        .collect()
}

fn load_cached_entries(state: &SipState) -> Vec<RegistryEntry> {
    let mut entries = bundled_registry_entries();
    let cached: Vec<RegistryEntry> = state
        .rss_read()
        .get_kv(CACHE_ENTRIES_KV)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    for item in cached {
        if let Some(existing) = entries
            .iter_mut()
            .find(|e| e.id == item.id && e.registry_id == item.registry_id)
        {
            *existing = item;
        } else {
            entries.push(item);
        }
    }
    entries
}

fn load_merged_stats(state: &SipState) -> HashMap<String, PluginStatsEntry> {
    let mut stats: HashMap<String, PluginStatsEntry> = state
        .rss_read()
        .get_kv(CACHE_STATS_KV)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let local: HashMap<String, PluginStatsEntry> = state
        .rss_read()
        .get_kv(LOCAL_METRICS_KV)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    for (id, loc) in local {
        let e = stats.entry(id).or_default();
        e.views = e.views.saturating_add(loc.views);
        e.installs = e.installs.saturating_add(loc.installs);
        if loc.updated_at > e.updated_at {
            e.updated_at = loc.updated_at;
        }
    }
    stats
}

fn bump_local_metric(state: &SipState, id: &str, is_install: bool) {
    let mut local: HashMap<String, PluginStatsEntry> = state
        .rss_read()
        .get_kv(LOCAL_METRICS_KV)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let entry = local.entry(id.to_string()).or_default();
    if is_install {
        entry.installs = entry.installs.saturating_add(1);
    } else {
        entry.views = entry.views.saturating_add(1);
    }
    entry.updated_at = chrono::Utc::now().timestamp();
    if let Ok(s) = serde_json::to_string(&local) {
        let _ = state.rss_db.lock().set_kv(LOCAL_METRICS_KV, &s);
    }
}

pub fn browse_marketplace(state: &SipState, query: &str, category: &str, sort: &str) -> Value {
    let safe_mode = get_safe_mode_state(state);
    let registries = list_registries(state);
    let stats = load_merged_stats(state);
    let installed = list_installed_plugins(state);
    let installed_versions: HashMap<String, String> = installed
        .iter()
        .map(|p| (p.manifest.id.clone(), p.manifest.version.clone()))
        .collect();

    let enabled_registry_ids: std::collections::HashSet<String> = registries
        .iter()
        .filter(|r| r.enabled)
        .map(|r| r.id.clone())
        .collect();

    let q = query.trim().to_ascii_lowercase();
    let cat = category.trim().to_ascii_lowercase();

    let mut items: Vec<RegistryEntry> = load_cached_entries(state)
        .into_iter()
        .filter(|e| enabled_registry_ids.contains(&e.registry_id))
        .filter(|e| cat.is_empty() || cat == "all" || e.category.eq_ignore_ascii_case(&cat))
        .filter(|e| {
            if q.is_empty() {
                return true;
            }
            let hay = format!(
                "{} {} {} {} {}",
                e.name,
                e.tagline,
                e.description,
                e.author,
                e.tags.join(" ")
            )
            .to_ascii_lowercase();
            hay.contains(&q)
        })
        .map(|mut e| {
            if let Some(st) = stats.get(&e.id) {
                e.views = st.views;
                e.installs = st.installs;
            }
            e
        })
        .collect();

    match sort {
        "views" => items.sort_by(|a, b| b.views.cmp(&a.views).then_with(|| a.name.cmp(&b.name))),
        "recent" => items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.name.cmp(&b.name))),
        _ => items.sort_by(|a, b| b.installs.cmp(&a.installs).then_with(|| b.views.cmp(&a.views)).then_with(|| a.name.cmp(&b.name))),
    }

    let mut enriched_installed = installed;
    for inst in &mut enriched_installed {
        if let Some(reg_item) = items.iter().find(|e| e.id == inst.manifest.id) {
            if reg_item.version != inst.manifest.version {
                inst.has_update = true;
                inst.latest_version = Some(reg_item.version.clone());
            }
        }
    }

    json!({
        "safeMode": safe_mode,
        "registries": registries,
        "entries": items,
        "installed": enriched_installed,
        "installedCount": installed_versions.len(),
    })
}

fn http_client_for(url: &str) -> Client {
    if url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost") {
        crate::http_client::direct_client()
    } else {
        crate::http_client::client()
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum UncachedFallback<'a> {
    UseManifestUrl(&'a str),
    RefreshRegistry,
}

pub(super) fn resolve_uncached_fallback<'a>(manifest_url: Option<&'a str>) -> UncachedFallback<'a> {
    match manifest_url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(url) => UncachedFallback::UseManifestUrl(url),
        None => UncachedFallback::RefreshRegistry,
    }
}

pub(super) fn verify_expected_plugin_id(expected_id: &str, report: &PluginValidationReport) -> Result<()> {
    if let Some(ref m) = report.manifest {
        ensure!(
            m.id == expected_id,
            "插件 ID 不匹配：链接期望 {expected_id}，实际清单为 {}",
            m.id
        );
    }
    Ok(())
}

fn report_remote_metric(state: &SipState, plugin_id: &str, kind: &str) {
    let client_id = sha256_hex(format!("sip-client:{}", state.data_dir.display()).as_bytes())[..16].to_string();
    let endpoints: Vec<String> = list_registries(state)
        .into_iter()
        .filter(|r| r.enabled)
        .filter_map(|r| r.stats_url)
        .filter_map(|stats_url| {
            let parsed = reqwest::Url::parse(stats_url.trim()).ok()?;
            let origin = parsed.origin().ascii_serialization();
            if origin == "null" {
                return None;
            }
            Some(format!("{origin}/api/metrics/{kind}"))
        })
        .collect();
    if endpoints.is_empty() {
        return;
    }
    let pid = plugin_id.to_string();
    let handle = state.rt.handle().clone();
    handle.spawn(async move {
        for url in endpoints {
            let client = http_client_for(&url);
            let _ = client
                .post(&url)
                .timeout(Duration::from_secs(6))
                .json(&json!({ "pluginId": pid, "clientId": client_id }))
                .send()
                .await;
        }
    });
}

pub fn record_plugin_view(state: &SipState, plugin_id: &str) -> Value {
    bump_local_metric(state, plugin_id, false);
    report_remote_metric(state, plugin_id, "view");
    let readme = bundled_starter_bundle(plugin_id).map(|(_, _, r)| r.to_string());
    let stats = load_merged_stats(state);
    let st = stats.get(plugin_id).cloned().unwrap_or_default();
    json!({
        "ok": true,
        "pluginId": plugin_id,
        "views": st.views,
        "installs": st.installs,
        "readme": readme,
    })
}

pub async fn refresh_registries(state: &SipState) -> Result<Value> {
    let mut registries = list_registries(state);
    let mut fetched_entries = Vec::new();
    let mut merged_stats: HashMap<String, PluginStatsEntry> = HashMap::new();

    for reg in &mut registries {
        if !reg.enabled {
            continue;
        }
        let client = http_client_for(&reg.url);
        match client.get(&reg.url).timeout(Duration::from_secs(15)).send().await {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(text) = resp.text().await {
                    if let Ok(doc) = serde_json::from_str::<RegistryDocument>(&text) {
                        reg.last_synced_at = Some(chrono::Utc::now().timestamp_millis());
                        reg.last_error = None;
                        reg.plugin_count = doc.plugins.len();
                        for mut entry in doc.plugins {
                            entry.registry_id = reg.id.clone();
                            entry.registry_name = reg.name.clone();
                            fetched_entries.push(entry);
                        }
                    } else {
                        reg.last_error = Some("索引 JSON 格式无效".to_string());
                    }
                }
            }
            Ok(resp) => {
                if reg.builtin {
                    reg.last_error = None;
                    reg.plugin_count = bundled_registry_entries().len();
                } else {
                    reg.last_error = Some(format!("HTTP {}", resp.status().as_u16()));
                }
            }
            Err(e) => {
                if reg.builtin {
                    reg.last_error = None;
                    reg.plugin_count = bundled_registry_entries().len();
                } else {
                    reg.last_error = Some(e.to_string());
                }
            }
        }

        if let Some(ref stats_url) = reg.stats_url {
            if let Ok(resp) = client.get(stats_url).send().await {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        if let Some(obj) = val.get("stats").and_then(Value::as_object) {
                            for (id, v) in obj {
                                if let Ok(st) = serde_json::from_value::<PluginStatsEntry>(v.clone()) {
                                    merged_stats.insert(id.clone(), st);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    save_registries(state, &registries)?;
    if !fetched_entries.is_empty() {
        let _ = state
            .rss_db
            .lock()
            .set_kv(CACHE_ENTRIES_KV, &serde_json::to_string(&fetched_entries)?);
    }
    if !merged_stats.is_empty() {
        let _ = state
            .rss_db
            .lock()
            .set_kv(CACHE_STATS_KV, &serde_json::to_string(&merged_stats)?);
    }

    Ok(browse_marketplace(state, "", "all", "installs"))
}

pub fn add_registry(
    state: &SipState,
    name: &str,
    url: &str,
    stats_url: Option<&str>,
) -> Result<Vec<RegistrySource>> {
    let clean_url = url.trim();
    ensure!(
        clean_url.starts_with("https://") || clean_url.starts_with("http://127.0.0.1"),
        "插件源地址必须使用 HTTPS"
    );
    let mut list = list_registries(state);
    ensure!(
        !list.iter().any(|r| r.url == clean_url),
        "该插件源已添加"
    );
    let id = format!("reg-{}", &sha256_hex(clean_url.as_bytes())[..10]);
    let display = if name.trim().is_empty() {
        clean_url.to_string()
    } else {
        name.trim().to_string()
    };
    list.push(RegistrySource {
        id,
        name: display,
        url: clean_url.to_string(),
        stats_url: stats_url.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        enabled: true,
        builtin: false,
        last_synced_at: None,
        last_error: None,
        plugin_count: 0,
    });
    save_registries(state, &list)?;
    Ok(list)
}

pub fn toggle_registry(state: &SipState, id: &str, enabled: bool) -> Result<Vec<RegistrySource>> {
    let mut list = list_registries(state);
    let reg = list
        .iter_mut()
        .find(|r| r.id == id)
        .ok_or_else(|| anyhow!("未找到插件源：{id}"))?;
    reg.enabled = enabled;
    save_registries(state, &list)?;
    Ok(list)
}

pub fn remove_registry(state: &SipState, id: &str) -> Result<Vec<RegistrySource>> {
    let mut list = list_registries(state);
    let before = list.len();
    list.retain(|r| !(r.id == id && !r.builtin));
    ensure!(list.len() < before, "官方默认插件源不能删除或目标不存在");
    save_registries(state, &list)?;
    Ok(list)
}

pub fn read_local_plugin_bundle(dir: &Path) -> Result<(String, Option<String>, PluginValidationReport)> {
    let manifest_path = dir.join("manifest.json");
    let manifest_raw = std::fs::read_to_string(&manifest_path)
        .map_err(|e| anyhow!("未找到 manifest.json（{e}）"))?;
    ensure!(
        manifest_raw.len() <= MAX_MANIFEST_BYTES,
        "manifest.json 超过 256 KB 上限"
    );
    let manifest: PluginManifestV2 = serde_json::from_str(&manifest_raw)
        .map_err(|e| anyhow!("manifest.json 解析失败：{e}"))?;
    let script_js = if manifest.runtime == PluginRuntime::JsSandbox {
        let script_path = dir.join(&manifest.entry);
        let code = std::fs::read_to_string(&script_path)
            .map_err(|e| anyhow!("未找到入口脚本 {}（{e}）", manifest.entry))?;
        ensure!(code.len() <= MAX_SCRIPT_BYTES, "入口脚本超过 512 KB 上限");
        Some(code)
    } else {
        None
    };
    let report = validate_manifest(&manifest, &manifest_raw, script_js.as_deref());
    Ok((manifest_raw, script_js, report))
}

async fn fetch_remote_plugin_bundle(
    manifest_url: &str,
    script_url_override: Option<&str>,
    expected_sha256: Option<&str>,
) -> Result<(String, Option<String>, PluginValidationReport)> {
    validate_remote_url_pinned(manifest_url, "manifestUrl")?;
    let client = http_client_for(manifest_url);
    let manifest_resp = client.get(manifest_url).timeout(Duration::from_secs(20)).send().await?;
    ensure!(
        manifest_resp.status().is_success(),
        "拉取插件清单失败（HTTP {}）",
        manifest_resp.status().as_u16()
    );
    let manifest_raw = manifest_resp.text().await?;
    ensure!(
        manifest_raw.len() <= MAX_MANIFEST_BYTES,
        "远端 manifest.json 超过 256 KB 上限"
    );
    let manifest: PluginManifestV2 = serde_json::from_str(&manifest_raw)
        .map_err(|e| anyhow!("远端 manifest.json 解析失败：{e}"))?;
    let script_js = if manifest.runtime == PluginRuntime::JsSandbox {
        let script_url = if let Some(ov) = script_url_override {
            ov.to_string()
        } else {
            let base = reqwest::Url::parse(manifest_url)?;
            base.join(&manifest.entry)?.to_string()
        };
        validate_remote_url_pinned(&script_url, "scriptUrl")?;
        let script_resp = http_client_for(&script_url)
            .get(&script_url)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        ensure!(
            script_resp.status().is_success(),
            "拉取入口脚本失败（HTTP {}）",
            script_resp.status().as_u16()
        );
        let code = script_resp.text().await?;
        ensure!(code.len() <= MAX_SCRIPT_BYTES, "远端脚本超过 512 KB 上限");
        Some(code)
    } else {
        None
    };
    let report = validate_manifest(&manifest, &manifest_raw, script_js.as_deref());
    if let Some(expected) = expected_sha256.filter(|s| !s.trim().is_empty()) {
        ensure!(
            report.sha256.eq_ignore_ascii_case(expected.trim()),
            "SHA-256 校验失败：期望 {expected}，实际 {}",
            report.sha256
        );
    }
    Ok((manifest_raw, script_js, report))
}

pub async fn preview_plugin(state: &SipState, payload: &Value) -> Result<PluginValidationReport> {
    if let Some(local_path) = payload.get("localPath").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        let (_, _, report) = read_local_plugin_bundle(Path::new(local_path.trim()))?;
        return Ok(report);
    }
    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let manifest_url = payload
        .get("manifestUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let expected = payload.get("expectedSha256").and_then(Value::as_str);

    if let Some(pid) = plugin_id {
        if let Some((m, s, _)) = bundled_starter_bundle(pid) {
            let manifest: PluginManifestV2 = serde_json::from_str(m)?;
            return Ok(validate_manifest(&manifest, m, Some(s)));
        }
        let cached = load_cached_entries(state);
        if let Some(entry) = cached.into_iter().find(|e| e.id == pid) {
            let (_, _, report) = fetch_remote_plugin_bundle(
                &entry.manifest_url,
                entry.script_url.as_deref(),
                Some(&entry.sha256),
            )
            .await?;
            return Ok(report);
        }
        // Deep-link fallback: sip://install-plugin carries pluginId + manifestUrl + sha256
        // even before the local registry cache has refreshed from remote.
        match resolve_uncached_fallback(manifest_url) {
            UncachedFallback::UseManifestUrl(url) => {
                let (_, _, report) = fetch_remote_plugin_bundle(url, None, expected).await?;
                verify_expected_plugin_id(pid, &report)?;
                return Ok(report);
            }
            UncachedFallback::RefreshRegistry => {
                let _ = refresh_registries(state).await;
                if let Some(entry) = load_cached_entries(state).into_iter().find(|e| e.id == pid) {
                    let (_, _, report) = fetch_remote_plugin_bundle(
                        &entry.manifest_url,
                        entry.script_url.as_deref(),
                        Some(&entry.sha256),
                    )
                    .await?;
                    return Ok(report);
                }
                return Err(anyhow!("未找到插件：{pid}"));
            }
        }
    }
    let url = manifest_url.ok_or_else(|| anyhow!("请提供 pluginId、localPath 或 manifestUrl"))?;
    let (_, _, report) = fetch_remote_plugin_bundle(url, None, expected).await?;
    Ok(report)
}

pub async fn install_plugin(state: &SipState, payload: &Value) -> Result<InstalledPlugin> {
    let allow_in_safe_mode = payload
        .get("consentAndEnable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if get_safe_mode_state(state).safe_mode {
        if allow_in_safe_mode {
            super::storage::set_safe_mode(state, false)?;
        } else {
            return Err(anyhow!("请先在插件市场确认风险并开启社区插件"));
        }
    }

    let plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let manifest_url = payload
        .get("manifestUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let expected = payload.get("expectedSha256").and_then(Value::as_str);

    let (manifest_raw, script_js, report, source_kind, source_ref) =
        if let Some(local_path) = payload.get("localPath").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
            let (m, s, r) = read_local_plugin_bundle(Path::new(local_path.trim()))?;
            (m, s, r, "local".to_string(), local_path.trim().to_string())
        } else if let Some(pid) = plugin_id {
            if let Some((m, s, _)) = bundled_starter_bundle(pid) {
                let manifest: PluginManifestV2 = serde_json::from_str(m)?;
                let r = validate_manifest(&manifest, m, Some(s));
                (m.to_string(), Some(s.to_string()), r, "builtin".to_string(), pid.to_string())
            } else if let Some(entry) = load_cached_entries(state).into_iter().find(|e| e.id == pid) {
                let (m, s, r) = fetch_remote_plugin_bundle(
                    &entry.manifest_url,
                    entry.script_url.as_deref(),
                    Some(&entry.sha256),
                )
                .await?;
                (m, s, r, "registry".to_string(), entry.manifest_url)
            } else {
                match resolve_uncached_fallback(manifest_url) {
                    UncachedFallback::UseManifestUrl(url) => {
                        let (m, s, r) = fetch_remote_plugin_bundle(url, None, expected).await?;
                        verify_expected_plugin_id(pid, &r)?;
                        (m, s, r, "url".to_string(), url.to_string())
                    }
                    UncachedFallback::RefreshRegistry => {
                        let _ = refresh_registries(state).await;
                        let entry = load_cached_entries(state)
                            .into_iter()
                            .find(|e| e.id == pid)
                            .ok_or_else(|| anyhow!("目录中未找到插件：{pid}"))?;
                        let (m, s, r) = fetch_remote_plugin_bundle(
                            &entry.manifest_url,
                            entry.script_url.as_deref(),
                            Some(&entry.sha256),
                        )
                        .await?;
                        (m, s, r, "registry".to_string(), entry.manifest_url)
                    }
                }
            }
        } else {
            let raw_url = manifest_url
                .ok_or_else(|| anyhow!("请提供 pluginId、localPath 或 manifestUrl"))?;
            let (m, s, r) = fetch_remote_plugin_bundle(raw_url, None, expected).await?;
            (m, s, r, "url".to_string(), raw_url.to_string())
        };

    ensure!(
        report.valid,
        "插件未通过安全校验：{}",
        report.errors.join("；")
    );
    let manifest = report
        .manifest
        .ok_or_else(|| anyhow!("插件清单缺失"))?;
    let sha = compute_bundle_sha256(&manifest_raw, script_js.as_deref());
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
        existing.source_kind = source_kind;
        existing.source_ref = source_ref;
        existing.sha256 = sha;
        existing.enabled = true;
        existing.clone()
    } else {
        let created = InstalledRecord {
            manifest: manifest.clone(),
            enabled: true,
            installed_at: now,
            updated_at: now,
            source_kind,
            source_ref,
            sha256: sha,
            last_status: None,
        };
        records.push(created.clone());
        created
    };
    save_installed_records(state, &records)?;
    bump_local_metric(state, &manifest.id, true);
    report_remote_metric(state, &manifest.id, "install");
    Ok(build_installed_view(state, &rec))
}

pub async fn update_plugin(state: &SipState, id: &str) -> Result<InstalledPlugin> {
    install_plugin(state, &json!({ "pluginId": id })).await
}

pub fn uninstall_plugin(state: &SipState, id: &str) -> Result<Value> {
    let mut records = load_installed_records(state);
    let before = records.len();
    records.retain(|r| r.manifest.id != id);
    ensure!(records.len() < before, "未找到已安装的插件：{id}");
    save_installed_records(state, &records)?;
    remove_plugin_files(&state.data_dir, id);
    let _ = delete_plugin_secrets(&state.data_dir, id);
    Ok(json!({ "ok": true, "id": id }))
}
