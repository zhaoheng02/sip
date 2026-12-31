//! [INPUT]: External MCP client configuration CRUD, URL/header validation, self-loopback guard, and 0600 secret slot isolation via `SipState`.
//! [OUTPUT]: `McpTransport`, `ExternalMcpServer`, `store_token/headers/oauth` helpers, `load_servers`/`save_server`/`toggle_server`/`delete_server`.
//! [POS]: Persistence & validation layer for `mcp_client` (zero secrets stored in `mcp-clients.json`).
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::state::SipState;
use anyhow::{Result, anyhow};
use once_cell::sync::Lazy;
use regex::Regex;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

const CONFIG_FILE_NAME: &str = "mcp-clients.json";
const MAX_ID_LEN: usize = 40;
const MAX_NAME_LEN: usize = 60;
const MAX_URL_LEN: usize = 2048;
const MAX_HEADERS: usize = 24;
const ID_PREFIX: &str = "mcp_";

static ID_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-z0-9][a-z0-9_-]{0,39}$").expect("valid mcp id regex"));
static HEADER_NAME_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$").expect("valid header regex"));

const RESERVED_IDS: &[&str] = &["sip", "__proto__", "constructor", "prototype"];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
    #[default]
    Http,
    Sse,
}

impl McpTransport {
    pub fn from_str_lossy(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "http" | "streamable-http" | "streamable_http" => Ok(Self::Http),
            "sse" => Ok(Self::Sse),
            other => Err(anyhow!("不支持的 MCP 协议：{other}（仅支持 http / sse）")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Sse => "sse",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpServer {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub transport: McpTransport,
    pub url: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub header_names: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth_client_id: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpClientConfigFile {
    #[serde(default)]
    servers: Vec<ExternalMcpServer>,
}

pub fn token_slot(id: &str) -> String {
    format!("mcp_client_token::{id}")
}

pub fn headers_slot(id: &str) -> String {
    format!("mcp_client_headers::{id}")
}

pub fn oauth_slot(id: &str) -> String {
    format!("mcp_client_oauth::{id}")
}

fn config_path(data_dir: &Path) -> PathBuf {
    data_dir.join(CONFIG_FILE_NAME)
}

fn atomic_write_private(path: &Path, body: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_extension(format!("json.tmp.{}.{}", std::process::id(), nanos));
    std::fs::write(&tmp, body)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(())
}

pub fn load_servers(data_dir: &Path) -> Vec<ExternalMcpServer> {
    let path = config_path(data_dir);
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<McpClientConfigFile>(&raw)
        .map(|cfg| cfg.servers)
        .unwrap_or_default()
}

pub fn save_servers_file(data_dir: &Path, servers: &[ExternalMcpServer]) -> Result<()> {
    let payload = McpClientConfigFile {
        servers: servers.to_vec(),
    };
    let raw = serde_json::to_string_pretty(&payload)?;
    atomic_write_private(&config_path(data_dir), &raw)
}

pub fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && !RESERVED_IDS.contains(&id)
        && ID_RE.is_match(id)
}

fn slugify(name: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in name.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "server".to_string()
    } else {
        trimmed
    }
}

pub fn generate_unique_id(name: &str, existing: &[ExternalMcpServer]) -> String {
    let used: HashSet<&str> = existing.iter().map(|s| s.id.as_str()).collect();
    let max_slug = MAX_ID_LEN - ID_PREFIX.len() - 4;
    let slug: String = slugify(name).chars().take(max_slug).collect();
    let base = format!("{ID_PREFIX}{}", slug.trim_matches('-'));
    let base = if base == ID_PREFIX || !is_valid_id(&base) {
        format!("{ID_PREFIX}server")
    } else {
        base
    };
    if !used.contains(base.as_str()) {
        return base;
    }
    let mut n = 2usize;
    loop {
        let suffix = format!("-{n}");
        let keep = MAX_ID_LEN.saturating_sub(suffix.len());
        let stem: String = base.chars().take(keep).collect();
        let candidate = format!("{}{}", stem.trim_matches('-'), suffix);
        if !used.contains(candidate.as_str()) {
            return candidate;
        }
        n += 1;
    }
}

pub fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']');
    h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1" || h == "::1"
}

pub fn validate_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("请填写服务名称"));
    }
    if trimmed.chars().count() > MAX_NAME_LEN {
        return Err(anyhow!("服务名称不能超过 {MAX_NAME_LEN} 个字符"));
    }
    Ok(trimmed.to_string())
}

pub fn validate_server_url(raw: &str, own_mcp_port: Option<u16>) -> Result<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("请填写 MCP 服务地址"));
    }
    if trimmed.len() > MAX_URL_LEN {
        return Err(anyhow!("服务地址过长"));
    }
    let parsed = Url::parse(trimmed).map_err(|_| anyhow!("服务地址不是合法的 URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(anyhow!("服务地址必须以 http:// 或 https:// 开头"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(anyhow!("服务地址不能包含内嵌账号或密码"));
    }
    if parsed.fragment().is_some() {
        return Err(anyhow!("服务地址不能包含 # 锚点"));
    }
    if let (Some(port), Some(host)) = (own_mcp_port, parsed.host_str()) {
        if is_loopback_host(host) && parsed.port_or_known_default() == Some(port) {
            return Err(anyhow!("不能将 Sip 自己的本机 MCP 服务添加为外部 MCP"));
        }
    }
    Ok(parsed)
}

fn is_printable_ascii(value: &str) -> bool {
    value.bytes().all(|b| (0x20..=0x7E).contains(&b))
}

pub fn validate_headers_map(raw: &BTreeMap<String, String>) -> Result<BTreeMap<String, String>> {
    if raw.len() > MAX_HEADERS {
        return Err(anyhow!("自定义请求头数量不能超过 {MAX_HEADERS} 个"));
    }
    let mut cleaned = BTreeMap::new();
    for (k, v) in raw {
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        if !HEADER_NAME_RE.is_match(key) {
            return Err(anyhow!("请求头名称不合法：{key}"));
        }
        if !is_printable_ascii(v) {
            return Err(anyhow!("请求头 {key} 的值仅支持可打印 ASCII 字符"));
        }
        cleaned.insert(key.to_string(), v.trim().to_string());
    }
    Ok(cleaned)
}

pub fn parse_headers_value(val: &Value) -> Result<BTreeMap<String, String>> {
    let Some(obj) = val.as_object() else {
        return Err(anyhow!("自定义请求头格式必须是对象"));
    };
    let mut map = BTreeMap::new();
    for (k, v) in obj {
        let Some(s) = v.as_str() else {
            return Err(anyhow!("请求头 {k} 的值必须是字符串"));
        };
        map.insert(k.clone(), s.to_string());
    }
    validate_headers_map(&map)
}

pub fn read_token(state: &SipState, id: &str) -> Option<String> {
    state.reload_local_api_key(&token_slot(id))
}

pub fn read_headers(state: &SipState, id: &str) -> BTreeMap<String, String> {
    let Some(raw) = state.reload_local_api_key(&headers_slot(id)) else {
        return BTreeMap::new();
    };
    serde_json::from_str::<BTreeMap<String, String>>(&raw).unwrap_or_default()
}

pub fn has_authorization_header(headers: &BTreeMap<String, String>) -> bool {
    headers
        .keys()
        .any(|k| k.eq_ignore_ascii_case("authorization"))
}

pub fn clear_server_secrets(state: &SipState, id: &str) -> Result<()> {
    let t = token_slot(id);
    let h = headers_slot(id);
    let o = oauth_slot(id);
    state.set_local_api_keys(&[(&t, ""), (&h, ""), (&o, "")])
}

pub fn upsert_server(
    state: &SipState,
    payload: &Value,
) -> Result<(ExternalMcpServer, bool)> {
    let own_port = crate::mcp_server::get_mcp_info()
        .filter(|i| i.running)
        .map(|i| i.port);
    let mut servers = load_servers(&state.data_dir);
    let requested_id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let name = validate_name(payload.get("name").and_then(Value::as_str).unwrap_or(""))?;
    let transport = McpTransport::from_str_lossy(
        payload.get("transport").and_then(Value::as_str).unwrap_or("http"),
    )?;
    let url = validate_server_url(
        payload.get("url").and_then(Value::as_str).unwrap_or(""),
        own_port,
    )?
    .to_string();
    let oauth_client_id = payload
        .get("oauthClientId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let enabled_opt = payload.get("enabled").and_then(Value::as_bool);

    let token_val = payload.get("token").and_then(Value::as_str).map(str::trim);
    let clear_token = payload
        .get("clearToken")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let headers_update = match payload.get("headers") {
        Some(v) if !v.is_null() => Some(parse_headers_value(v)?),
        _ => None,
    };
    let clear_headers = payload
        .get("clearHeaders")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let now = chrono::Utc::now().timestamp_millis();
    let (server, connection_changed) = if let Some(id) = requested_id {
        if !is_valid_id(id) {
            return Err(anyhow!("无效的 MCP 服务 ID"));
        }
        let idx = servers
            .iter()
            .position(|s| s.id == id)
            .ok_or_else(|| anyhow!("未找到要编辑的 MCP 服务"))?;
        let existing = &mut servers[idx];
        let changed = existing.url != url
            || existing.transport != transport
            || existing.oauth_client_id != oauth_client_id;
        existing.name = name;
        existing.transport = transport;
        existing.url = url;
        existing.oauth_client_id = oauth_client_id;
        if let Some(en) = enabled_opt {
            existing.enabled = en;
        }
        existing.updated_at = now;
        if clear_headers {
            existing.header_names.clear();
        } else if let Some(ref map) = headers_update {
            existing.header_names = map.keys().cloned().collect();
        }
        (existing.clone(), changed)
    } else {
        let id = generate_unique_id(&name, &servers);
        let header_names = if clear_headers {
            Vec::new()
        } else {
            headers_update
                .as_ref()
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default()
        };
        let created = ExternalMcpServer {
            id,
            name,
            transport,
            url,
            enabled: enabled_opt.unwrap_or(true),
            header_names,
            oauth_client_id,
            created_at: now,
            updated_at: now,
        };
        servers.push(created.clone());
        (created, false)
    };

    // Persist metadata first, then update secrets atomically in keys.local.json.
    save_servers_file(&state.data_dir, &servers)?;

    let mut key_updates: Vec<(String, String)> = Vec::new();
    if clear_token {
        key_updates.push((token_slot(&server.id), String::new()));
    } else if let Some(tok) = token_val.filter(|s| !s.is_empty()) {
        key_updates.push((token_slot(&server.id), tok.to_string()));
    }

    if clear_headers {
        key_updates.push((headers_slot(&server.id), String::new()));
    } else if let Some(map) = headers_update {
        if map.is_empty() {
            key_updates.push((headers_slot(&server.id), String::new()));
        } else {
            key_updates.push((headers_slot(&server.id), serde_json::to_string(&map)?));
        }
    }

    if connection_changed {
        key_updates.push((oauth_slot(&server.id), String::new()));
    }

    if !key_updates.is_empty() {
        let refs: Vec<(&str, &str)> = key_updates
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        state.set_local_api_keys(&refs)?;
    }

    Ok((server, connection_changed))
}

pub fn set_enabled(state: &SipState, id: &str, enabled: bool) -> Result<ExternalMcpServer> {
    let mut servers = load_servers(&state.data_dir);
    let idx = servers
        .iter()
        .position(|s| s.id == id)
        .ok_or_else(|| anyhow!("未找到该 MCP 服务"))?;
    servers[idx].enabled = enabled;
    servers[idx].updated_at = chrono::Utc::now().timestamp_millis();
    let updated = servers[idx].clone();
    save_servers_file(&state.data_dir, &servers)?;
    Ok(updated)
}

pub fn remove_server(state: &SipState, id: &str) -> Result<bool> {
    let mut servers = load_servers(&state.data_dir);
    let before = servers.len();
    servers.retain(|s| s.id != id);
    if servers.len() == before {
        return Ok(false);
    }
    save_servers_file(&state.data_dir, &servers)?;
    let _ = clear_server_secrets(state, id);
    Ok(true)
}

pub fn find_server(state: &SipState, id: &str) -> Option<ExternalMcpServer> {
    load_servers(&state.data_dir)
        .into_iter()
        .find(|s| s.id == id)
}
