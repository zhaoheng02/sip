/**
 * [INPUT]: serde, serde_json
 * [OUTPUT]: 清单和市场条目传递本地图标名。defines sip-plugin/v2 manifest (incl. optional catalog declarative view config), permissions, settings schema, registry, installed plugin, validation report, and execution result types
 * [POS]: Shared contract between Rust plugin engine, sip CLI, and TSX UI
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

pub const PLUGIN_SCHEMA_VERSION: u32 = 2;
pub const OFFICIAL_REGISTRY_ID: &str = "sip-official-community";
pub const DEFAULT_REMOTE_REGISTRY_URL: &str =
    "https://sip-plugins.qiaomu.ai/registry.json";
pub const DEFAULT_REMOTE_STATS_URL: &str =
    "https://sip-plugins.qiaomu.ai/stats.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PluginRuntime {
    Recipe,
    JsSandbox,
    CliJson,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginCapability {
    Exporter,
    Catalog,
    Feed,
    Importer,
    Sync,
    Comic,
    Translator,
    AssistantTool,
    Hook,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PluginFsScope {
    #[default]
    None,
    UserPickedDir,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPermissions {
    #[serde(default)]
    pub domains: Vec<String>,
    #[serde(default)]
    pub local_network: bool,
    #[serde(default)]
    pub fs: PluginFsScope,
    #[serde(default)]
    pub secrets: Vec<String>,
    #[serde(default)]
    pub data_scopes: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SettingSelectOption {
    pub value: String,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SettingFieldKind {
    String,
    Url,
    Number,
    Textarea,
    Secret,
    Directory,
    Boolean,
    Select,
    MultiSelect,
    Tags,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingFieldSpec {
    pub key: String,
    pub label: String,
    #[serde(default)]
    pub description: String,
    pub kind: SettingFieldKind,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub default: Option<Value>,
    #[serde(default)]
    pub placeholder: Option<String>,
    #[serde(default)]
    pub options: Vec<SettingSelectOption>,
    #[serde(default)]
    pub dynamic_options_action: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCatalogConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_layout: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_aspect: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_fit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_style: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_action_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_unimported_filter: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifestV2 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub tagline: String,
    #[serde(default)]
    pub description: String,
    pub version: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub repository: String,
    #[serde(default = "default_category")]
    pub category: String,
    pub runtime: PluginRuntime,
    #[serde(default = "default_entry")]
    pub entry: String,
    #[serde(default)]
    pub capabilities: Vec<PluginCapability>,
    #[serde(default)]
    pub export_targets: Vec<String>,
    #[serde(default)]
    pub mobile_compatible: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub permissions: PluginPermissions,
    #[serde(default)]
    pub settings_schema: Vec<SettingFieldSpec>,
    #[serde(default)]
    pub protocol_version: Option<String>,
    #[serde(default)]
    pub min_sip_version: Option<String>,
    #[serde(default)]
    pub funding_url: Option<String>,
    #[serde(default)]
    pub hook_events: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<PluginCatalogConfig>,
}

fn default_category() -> String {
    "export".to_string()
}

fn default_entry() -> String {
    "main.js".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub tagline: String,
    #[serde(default)]
    pub description: String,
    pub version: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub repository: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub license: String,
    #[serde(default = "default_category")]
    pub category: String,
    pub runtime: PluginRuntime,
    #[serde(default)]
    pub capabilities: Vec<PluginCapability>,
    #[serde(default)]
    pub export_targets: Vec<String>,
    #[serde(default)]
    pub mobile_compatible: bool,
    #[serde(default)]
    pub permissions: PluginPermissions,
    pub manifest_url: String,
    #[serde(default)]
    pub script_url: Option<String>,
    pub sha256: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub official_starter: bool,
    #[serde(default)]
    pub registry_id: String,
    #[serde(default)]
    pub registry_name: String,
    #[serde(default)]
    pub views: u64,
    #[serde(default)]
    pub installs: u64,
    #[serde(default)]
    pub protocol_version: Option<String>,
    #[serde(default)]
    pub min_sip_version: Option<String>,
    #[serde(default)]
    pub funding_url: Option<String>,
    #[serde(default)]
    pub hook_events: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<PluginCatalogConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryDocument {
    pub schema_version: u32,
    pub registry_id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub policy_url: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub plugins: Vec<RegistryEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrySource {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub stats_url: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub builtin: bool,
    #[serde(default)]
    pub last_synced_at: Option<i64>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub plugin_count: usize,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStatsEntry {
    #[serde(default)]
    pub views: u64,
    #[serde(default)]
    pub installs: u64,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPlugin {
    pub manifest: PluginManifestV2,
    pub enabled: bool,
    pub installed_at: i64,
    pub updated_at: i64,
    pub source_kind: String, // "registry" | "url" | "local" | "builtin"
    #[serde(default)]
    pub source_ref: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub has_update: bool,
    #[serde(default)]
    pub latest_version: Option<String>,
    #[serde(default)]
    pub settings: HashMap<String, Value>,
    #[serde(default)]
    pub configured_secrets: Vec<String>,
    #[serde(default)]
    pub last_status: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginValidationReport {
    pub valid: bool,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    pub sha256: String,
    #[serde(default)]
    pub manifest: Option<PluginManifestV2>,
    #[serde(default)]
    pub script_bytes: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeModeState {
    pub safe_mode: bool,
    #[serde(default)]
    pub consented_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginExecutionResult {
    pub ok: bool,
    pub data: Value,
    #[serde(default)]
    pub logs: Vec<String>,
    pub elapsed_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCompatiblePluginSnapshot {
    pub schema_version: u32,
    pub exported_at: i64,
    pub plugins: Vec<MobilePluginEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobilePluginEntry {
    pub id: String,
    pub version: String,
    pub name: String,
    pub runtime: PluginRuntime,
    pub capabilities: Vec<PluginCapability>,
    pub source_ref: String,
    pub sha256: String,
    pub enabled: bool,
    pub settings: HashMap<String, Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComicProgressRecord {
    pub plugin_id: String,
    pub series_id: String,
    #[serde(default)]
    pub series_title: Option<String>,
    #[serde(default)]
    pub cover_url: Option<String>,
    pub chapter_id: String,
    #[serde(default)]
    pub chapter_title: Option<String>,
    pub page_index: usize,
    pub total_pages: usize,
    #[serde(default)]
    pub reading_mode: Option<String>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CbzPageInfo {
    pub index: usize,
    pub name: String,
    pub url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CbzManifest {
    pub book_id: String,
    pub title: String,
    #[serde(default)]
    pub series: Option<String>,
    #[serde(default)]
    pub writer: Option<String>,
    pub reading_direction: String,
    pub page_count: usize,
    pub pages: Vec<CbzPageInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRunLogEntry {
    pub id: String,
    pub plugin_id: String,
    pub action: String,
    pub ok: bool,
    pub elapsed_ms: u64,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    pub timestamp_ms: i64,
}
