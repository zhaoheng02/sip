/**
 * [INPUT]: state::SipState, rss_db KV, serde_json, std::fs
 * [OUTPUT]: persists Safe Mode consent, installed plugins, registries, non-secret settings, isolated plugin_secrets.json (0600 on Unix), plugin files under <data_dir>/plugins/<id>/, and exports mobileCompatible snapshots
 * [POS]: Storage layer for sip-plugin/v2
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use super::sandbox::KvBackend;
use super::schema::{
    InstalledPlugin, MobileCompatiblePluginSnapshot, MobilePluginEntry, PluginManifestV2,
    RegistrySource, SafeModeState, DEFAULT_REMOTE_REGISTRY_URL, DEFAULT_REMOTE_STATS_URL,
    OFFICIAL_REGISTRY_ID,
};
use crate::state::SipState;
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const SAFE_MODE_KV_KEY: &str = "plugins_v2_safe_mode";
const INSTALLED_KV_KEY: &str = "plugins_v2_installed";
const REGISTRIES_KV_KEY: &str = "plugins_v2_registries";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledRecord {
    pub manifest: PluginManifestV2,
    pub enabled: bool,
    pub installed_at: i64,
    pub updated_at: i64,
    pub source_kind: String,
    #[serde(default)]
    pub source_ref: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub last_status: Option<String>,
}

pub fn plugins_root(data_dir: &Path) -> PathBuf {
    data_dir.join("plugins")
}

pub fn plugin_dir(data_dir: &Path, id: &str) -> PathBuf {
    plugins_root(data_dir).join(id)
}

fn secrets_path(data_dir: &Path) -> PathBuf {
    data_dir.join("plugin_secrets.json")
}

fn load_all_secrets(data_dir: &Path) -> HashMap<String, HashMap<String, String>> {
    let path = secrets_path(data_dir);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return HashMap::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_all_secrets(
    data_dir: &Path,
    map: &HashMap<String, HashMap<String, String>>,
) -> Result<()> {
    let path = secrets_path(data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let body = serde_json::to_string_pretty(map)?;
    std::fs::write(&path, body)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn load_plugin_secrets(data_dir: &Path, id: &str) -> HashMap<String, String> {
    load_all_secrets(data_dir).remove(id).unwrap_or_default()
}

pub fn delete_plugin_secrets(data_dir: &Path, id: &str) -> Result<()> {
    let mut all = load_all_secrets(data_dir);
    if all.remove(id).is_some() {
        save_all_secrets(data_dir, &all)?;
    }
    Ok(())
}

pub fn get_safe_mode_state(state: &SipState) -> SafeModeState {
    let raw = state.rss_read().get_kv(SAFE_MODE_KV_KEY);
    match raw.and_then(|s| serde_json::from_str::<SafeModeState>(&s).ok()) {
        Some(st) => st,
        None => SafeModeState {
            safe_mode: true,
            consented_at: None,
        },
    }
}

pub fn set_safe_mode(state: &SipState, safe_mode: bool) -> Result<SafeModeState> {
    let next = SafeModeState {
        safe_mode,
        consented_at: if safe_mode {
            None
        } else {
            Some(chrono::Utc::now().timestamp_millis())
        },
    };
    state
        .rss_db
        .lock()
        .set_kv(SAFE_MODE_KV_KEY, &serde_json::to_string(&next)?)?;
    Ok(next)
}

pub fn load_installed_records(state: &SipState) -> Vec<InstalledRecord> {
    state
        .rss_read()
        .get_kv(INSTALLED_KV_KEY)
        .and_then(|s| serde_json::from_str::<Vec<InstalledRecord>>(&s).ok())
        .unwrap_or_default()
}

pub fn save_installed_records(state: &SipState, list: &[InstalledRecord]) -> Result<()> {
    state
        .rss_db
        .lock()
        .set_kv(INSTALLED_KV_KEY, &serde_json::to_string(list)?)?;
    Ok(())
}

pub fn settings_kv_key(id: &str) -> String {
    format!("plugins_v2_settings:{id}")
}

pub fn load_plugin_settings(state: &SipState, id: &str) -> HashMap<String, Value> {
    state
        .rss_read()
        .get_kv(&settings_kv_key(id))
        .and_then(|s| serde_json::from_str::<HashMap<String, Value>>(&s).ok())
        .unwrap_or_default()
}

pub fn build_installed_view(state: &SipState, rec: &InstalledRecord) -> InstalledPlugin {
    let settings = load_plugin_settings(state, &rec.manifest.id);
    let secrets = load_plugin_secrets(&state.data_dir, &rec.manifest.id);
    let mut configured_secrets: Vec<String> = secrets
        .iter()
        .filter(|(_, v)| !v.trim().is_empty())
        .map(|(k, _)| k.clone())
        .collect();
    configured_secrets.sort();
    InstalledPlugin {
        manifest: rec.manifest.clone(),
        enabled: rec.enabled,
        installed_at: rec.installed_at,
        updated_at: rec.updated_at,
        source_kind: rec.source_kind.clone(),
        source_ref: rec.source_ref.clone(),
        sha256: rec.sha256.clone(),
        has_update: false,
        latest_version: None,
        settings,
        configured_secrets,
        last_status: rec.last_status.clone(),
    }
}

pub fn list_installed_plugins(state: &SipState) -> Vec<InstalledPlugin> {
    load_installed_records(state)
        .iter()
        .map(|r| build_installed_view(state, r))
        .collect()
}

pub fn set_plugin_enabled(state: &SipState, id: &str, enabled: bool) -> Result<InstalledPlugin> {
    if enabled && get_safe_mode_state(state).safe_mode {
        return Err(anyhow!("请先在插件市场开启社区插件（关闭安全模式）"));
    }
    let mut list = load_installed_records(state);
    let rec = list
        .iter_mut()
        .find(|r| r.manifest.id == id)
        .ok_or_else(|| anyhow!("未找到已安装的插件：{id}"))?;
    rec.enabled = enabled;
    rec.updated_at = chrono::Utc::now().timestamp_millis();
    let view = build_installed_view(state, rec);
    save_installed_records(state, &list)?;
    Ok(view)
}

pub fn save_plugin_settings(
    state: &SipState,
    id: &str,
    settings: HashMap<String, Value>,
    secret_updates: HashMap<String, String>,
) -> Result<InstalledPlugin> {
    let list = load_installed_records(state);
    let rec = list
        .iter()
        .find(|r| r.manifest.id == id)
        .ok_or_else(|| anyhow!("未找到已安装的插件：{id}"))?;

    let secret_keys: std::collections::HashSet<&str> = rec
        .manifest
        .settings_schema
        .iter()
        .filter(|f| f.kind == super::schema::SettingFieldKind::Secret)
        .map(|f| f.key.as_str())
        .chain(rec.manifest.permissions.secrets.iter().map(String::as_str))
        .collect();

    let mut clean_settings = HashMap::new();
    for (k, v) in settings {
        if secret_keys.contains(k.as_str()) {
            continue;
        }
        clean_settings.insert(k, v);
    }

    state
        .rss_db
        .lock()
        .set_kv(&settings_kv_key(id), &serde_json::to_string(&clean_settings)?)?;

    if !secret_updates.is_empty() {
        let mut all = load_all_secrets(&state.data_dir);
        let entry = all.entry(id.to_string()).or_default();
        for (k, v) in secret_updates {
            if !secret_keys.contains(k.as_str()) {
                continue;
            }
            if v.trim().is_empty() {
                entry.remove(&k);
            } else {
                entry.insert(k, v.trim().to_string());
            }
        }
        save_all_secrets(&state.data_dir, &all)?;
    }

    Ok(build_installed_view(state, rec))
}

pub fn update_plugin_last_status(state: &SipState, id: &str, status: &str) {
    let mut list = load_installed_records(state);
    if let Some(rec) = list.iter_mut().find(|r| r.manifest.id == id) {
        rec.last_status = Some(status.to_string());
        let _ = save_installed_records(state, &list);
    }
}

pub fn write_plugin_files(
    data_dir: &Path,
    id: &str,
    manifest_raw: &str,
    entry_name: &str,
    script_js: Option<&str>,
) -> Result<()> {
    let dir = plugin_dir(data_dir, id);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("manifest.json"), manifest_raw)?;
    if let Some(code) = script_js {
        std::fs::write(dir.join(entry_name), code)?;
    }
    Ok(())
}

pub fn read_plugin_script(data_dir: &Path, manifest: &PluginManifestV2) -> Result<String> {
    let path = plugin_dir(data_dir, &manifest.id).join(&manifest.entry);
    std::fs::read_to_string(&path).map_err(|e| anyhow!("读取插件脚本失败：{e}"))
}

pub fn remove_plugin_files(data_dir: &Path, id: &str) {
    let dir = plugin_dir(data_dir, id);
    if dir.exists() {
        let _ = std::fs::remove_dir_all(dir);
    }
}

pub fn default_official_registry() -> RegistrySource {
    RegistrySource {
        id: OFFICIAL_REGISTRY_ID.to_string(),
        name: "Sip 官方参考与社区目录".to_string(),
        url: DEFAULT_REMOTE_REGISTRY_URL.to_string(),
        stats_url: Some(DEFAULT_REMOTE_STATS_URL.to_string()),
        enabled: true,
        builtin: true,
        last_synced_at: None,
        last_error: None,
        plugin_count: 3,
    }
}

pub fn list_registries(state: &SipState) -> Vec<RegistrySource> {
    let mut list = state
        .rss_read()
        .get_kv(REGISTRIES_KV_KEY)
        .and_then(|s| serde_json::from_str::<Vec<RegistrySource>>(&s).ok())
        .unwrap_or_default();
    if !list.iter().any(|r| r.id == OFFICIAL_REGISTRY_ID) {
        list.insert(0, default_official_registry());
    }
    list
}

pub fn save_registries(state: &SipState, list: &[RegistrySource]) -> Result<()> {
    state
        .rss_db
        .lock()
        .set_kv(REGISTRIES_KV_KEY, &serde_json::to_string(list)?)?;
    Ok(())
}

pub struct GlobalPluginKv {
    pub plugin_id: String,
}

impl GlobalPluginKv {
    pub fn new(plugin_id: &str) -> Self {
        Self {
            plugin_id: plugin_id.to_string(),
        }
    }

    fn key(&self, k: &str) -> String {
        format!("plugins_v2_kv:{}:{k}", self.plugin_id)
    }
}

impl KvBackend for GlobalPluginKv {
    fn get(&self, key: &str) -> Option<String> {
        SipState::global()
            .ok()
            .and_then(|s| s.rss_read().get_kv(&self.key(key)))
    }

    fn set(&self, key: &str, value: &str) {
        if let Ok(s) = SipState::global() {
            let _ = s.rss_db.lock().set_kv(&self.key(key), value);
        }
    }

    fn delete(&self, key: &str) {
        if let Ok(s) = SipState::global() {
            let _ = s.rss_db.lock().set_kv(&self.key(key), "");
        }
    }
}

pub fn export_mobile_compatible_snapshot(state: &SipState) -> MobileCompatiblePluginSnapshot {
    let plugins = list_installed_plugins(state)
        .into_iter()
        .filter(|p| p.manifest.mobile_compatible)
        .map(|p| MobilePluginEntry {
            id: p.manifest.id,
            version: p.manifest.version,
            name: p.manifest.name,
            runtime: p.manifest.runtime,
            capabilities: p.manifest.capabilities,
            source_ref: p.source_ref,
            sha256: p.sha256,
            enabled: p.enabled,
            settings: p.settings,
        })
        .collect();
    MobileCompatiblePluginSnapshot {
        schema_version: 2,
        exported_at: chrono::Utc::now().timestamp_millis(),
        plugins,
    }
}
