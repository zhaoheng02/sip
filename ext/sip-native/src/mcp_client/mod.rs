//! [INPUT]: Remote MCP server configs, secrets, OAuth 2.1 tokens, and tool discovery cache.
//! [OUTPUT]: RPC handlers for `/mcp/clients/*`, plus `has_enabled_servers`, `prepare_assistant_mcp_context`, and `call_remote_tool` for Learning Assistant.
//! [POS]: Unified remote MCP client hub (`http` Streamable HTTP + `sse` HTTP+SSE + OAuth 2.1), zero prompt overhead when unused.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
pub mod media_cache;
pub mod oauth;
pub mod store;
pub mod transport;

use crate::state::SipState;
use anyhow::{Result, anyhow};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use store::{ExternalMcpServer, McpTransport};
use transport::{ConnectionCreds, McpInitIssue, McpToolInfo};

const TOOL_CACHE_TTL: Duration = Duration::from_secs(600);
const PROMPT_BUDGET_CHARS: usize = 6_000;
const PER_SERVER_REFRESH_TIMEOUT: Duration = Duration::from_secs(6);
const MAX_TOOL_OUTPUT_CHARS: usize = 6_000;

#[derive(Clone, Debug)]
struct CachedServerState {
    tools: Vec<McpToolInfo>,
    fetched_at: Option<Instant>,
    issue: Option<McpInitIssue>,
    oauth_available: bool,
}

static CACHE: Lazy<Mutex<HashMap<(PathBuf, String), CachedServerState>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

pub(crate) fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    let head: String = input.chars().take(max_chars).collect();
    format!("{head}…")
}

fn cache_key(data_dir: &Path, id: &str) -> (PathBuf, String) {
    (data_dir.to_path_buf(), id.to_string())
}

fn get_cached(data_dir: &Path, id: &str) -> Option<CachedServerState> {
    CACHE.lock().get(&cache_key(data_dir, id)).cloned()
}

fn set_cached(data_dir: &Path, id: &str, state: CachedServerState) {
    CACHE.lock().insert(cache_key(data_dir, id), state);
}

fn invalidate_cache(data_dir: &Path, id: &str) {
    CACHE.lock().remove(&cache_key(data_dir, id));
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpToolSummary {
    pub name: String,
    pub description: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpServerView {
    pub id: String,
    pub name: String,
    pub transport: McpTransport,
    pub url: String,
    pub enabled: bool,
    pub has_token: bool,
    pub header_names: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth_client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth_state: Option<String>,
    pub tools_count: usize,
    pub tools: Vec<ExternalMcpToolSummary>,
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue: Option<McpInitIssue>,
    pub updated_at: i64,
}

fn build_view(state: &SipState, server: &ExternalMcpServer) -> ExternalMcpServerView {
    let has_token = store::read_token(state, &server.id).is_some();
    let grant = oauth::load_grant(state, &server.id);
    let cached = get_cached(&state.data_dir, &server.id);
    let oauth_available = cached.as_ref().is_some_and(|c| c.oauth_available);
    let oauth_state = oauth::oauth_state_label(grant.as_ref(), oauth_available).map(str::to_string);
    let (tools_count, tools, issue, connected) = match cached {
        Some(c) => {
            let ok = c.issue.is_none() && c.fetched_at.is_some();
            let summaries = c
                .tools
                .iter()
                .take(12)
                .map(|t| ExternalMcpToolSummary {
                    name: t.name.clone(),
                    description: truncate_chars(&t.description, 80),
                })
                .collect();
            (c.tools.len(), summaries, c.issue, ok)
        }
        None => (0, Vec::new(), None, false),
    };
    ExternalMcpServerView {
        id: server.id.clone(),
        name: server.name.clone(),
        transport: server.transport,
        url: server.url.clone(),
        enabled: server.enabled,
        has_token,
        header_names: server.header_names.clone(),
        oauth_client_id: server.oauth_client_id.clone(),
        oauth_state,
        tools_count,
        tools,
        connected,
        issue,
        updated_at: server.updated_at,
    }
}

pub fn list_servers_payload(state: &SipState) -> Value {
    let servers = store::load_servers(&state.data_dir);
    let views: Vec<ExternalMcpServerView> = servers.iter().map(|s| build_view(state, s)).collect();
    json!({ "servers": views })
}

pub fn save_server_payload(state: &SipState, payload: &Value) -> Result<Value> {
    let (server, connection_changed) = store::upsert_server(state, payload)?;
    if connection_changed {
        invalidate_cache(&state.data_dir, &server.id);
    } else if let Some(prev) = get_cached(&state.data_dir, &server.id) {
        // Token/headers may have changed; drop stale error & force refresh next time.
        if prev.issue.is_some()
            || payload.get("token").is_some()
            || payload.get("clearToken").and_then(Value::as_bool) == Some(true)
            || payload.get("headers").is_some()
            || payload.get("clearHeaders").and_then(Value::as_bool) == Some(true)
        {
            invalidate_cache(&state.data_dir, &server.id);
        }
    }
    Ok(json!({
        "server": build_view(state, &server),
        "servers": list_servers_payload(state)["servers"],
    }))
}

pub fn toggle_server_payload(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 MCP 服务 ID"))?;
    let enabled = payload
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| anyhow!("缺少 enabled 参数"))?;
    let server = store::set_enabled(state, id, enabled)?;
    Ok(json!({
        "server": build_view(state, &server),
        "servers": list_servers_payload(state)["servers"],
    }))
}

pub fn delete_server_payload(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 MCP 服务 ID"))?;
    let removed = store::remove_server(state, id)?;
    invalidate_cache(&state.data_dir, id);
    Ok(json!({
        "ok": removed,
        "servers": list_servers_payload(state)["servers"],
    }))
}

pub async fn test_server_payload(state: &SipState, payload: &Value) -> Result<Value> {
    let existing_id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let has_inline_url = payload
        .get("url")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());

    let own_port = crate::mcp_server::get_mcp_info()
        .filter(|i| i.running)
        .map(|i| i.port);

    let (result, cache_id) = if !has_inline_url {
        let id = existing_id.ok_or_else(|| anyhow!("请填写 MCP 服务地址或指定服务 ID"))?;
        let server = store::find_server(state, id).ok_or_else(|| anyhow!("未找到该 MCP 服务"))?;
        (transport::list_tools_for_server(state, &server).await, Some(server.id))
    } else {
        let transport = McpTransport::from_str_lossy(
            payload.get("transport").and_then(Value::as_str).unwrap_or("http"),
        )?;
        let url = store::validate_server_url(
            payload.get("url").and_then(Value::as_str).unwrap_or(""),
            own_port,
        )?;
        let existing = existing_id.and_then(|id| store::find_server(state, id));
        let mut headers = match payload.get("headers") {
            Some(v) if !v.is_null() => store::parse_headers_value(v)?,
            _ => existing
                .as_ref()
                .map(|s| store::read_headers(state, &s.id))
                .unwrap_or_default(),
        };
        if payload.get("clearHeaders").and_then(Value::as_bool) == Some(true) {
            headers.clear();
        }
        let inline_token = payload
            .get("token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let clear_token = payload
            .get("clearToken")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let (bearer_token, using_oauth) = if store::has_authorization_header(&headers) {
            (None, false)
        } else if let Some(tok) = inline_token {
            (Some(tok), false)
        } else if !clear_token {
            if let Some(ref ex) = existing {
                if let Some(tok) = store::read_token(state, &ex.id) {
                    (Some(tok), false)
                } else if ex.url == url.as_str() {
                    match oauth::ensure_valid_token(state, ex).await {
                        Ok(Some(tok)) => (Some(tok), true),
                        Ok(None) => (None, false),
                        Err(e) => {
                            return Ok(json!({
                                "ok": false,
                                "toolsCount": 0,
                                "tools": [],
                                "oauthAvailable": true,
                                "issue": {
                                    "category": "oauth",
                                    "httpStatus": 401,
                                    "message": e.to_string(),
                                },
                                "servers": list_servers_payload(state)["servers"],
                            }));
                        }
                    }
                } else {
                    (None, false)
                }
            } else {
                (None, false)
            }
        } else {
            (None, false)
        };
        let creds = ConnectionCreds {
            transport,
            url,
            headers,
            bearer_token,
            using_oauth,
        };
        let save_id = existing
            .filter(|ex| ex.url == creds.url.as_str() && ex.transport == creds.transport)
            .map(|ex| ex.id);
        (transport::list_tools_with_creds(&creds).await, save_id)
    };

    match result {
        Ok(tools) => {
            if let Some(ref id) = cache_id {
                set_cached(
                    &state.data_dir,
                    id,
                    CachedServerState {
                        tools: tools.clone(),
                        fetched_at: Some(Instant::now()),
                        issue: None,
                        oauth_available: false,
                    },
                );
            }
            let summaries: Vec<ExternalMcpToolSummary> = tools
                .iter()
                .take(12)
                .map(|t| ExternalMcpToolSummary {
                    name: t.name.clone(),
                    description: truncate_chars(&t.description, 80),
                })
                .collect();
            Ok(json!({
                "ok": true,
                "toolsCount": tools.len(),
                "tools": summaries,
                "oauthAvailable": false,
                "servers": list_servers_payload(state)["servers"],
            }))
        }
        Err(err) => {
            if let Some(ref id) = cache_id {
                set_cached(
                    &state.data_dir,
                    id,
                    CachedServerState {
                        tools: Vec::new(),
                        fetched_at: Some(Instant::now()),
                        issue: Some(err.issue.clone()),
                        oauth_available: err.oauth_available,
                    },
                );
            }
            Ok(json!({
                "ok": false,
                "toolsCount": 0,
                "tools": [],
                "oauthAvailable": err.oauth_available,
                "issue": err.issue,
                "servers": list_servers_payload(state)["servers"],
            }))
        }
    }
}

pub async fn start_oauth_payload(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 MCP 服务 ID"))?;
    let server = store::find_server(state, id).ok_or_else(|| anyhow!("未找到该 MCP 服务"))?;
    let _grant = oauth::start_oauth_flow(state, &server, None).await?;
    invalidate_cache(&state.data_dir, &server.id);
    // Refresh tool cache right after OAuth finishes so the card shows real tool count immediately.
    let (ok, tools_count, issue) = match transport::list_tools_for_server(state, &server).await {
        Ok(tools) => {
            let count = tools.len();
            set_cached(
                &state.data_dir,
                &server.id,
                CachedServerState {
                    tools,
                    fetched_at: Some(Instant::now()),
                    issue: None,
                    oauth_available: true,
                },
            );
            (true, count, None)
        }
        Err(err) => {
            set_cached(
                &state.data_dir,
                &server.id,
                CachedServerState {
                    tools: Vec::new(),
                    fetched_at: Some(Instant::now()),
                    issue: Some(err.issue.clone()),
                    oauth_available: true,
                },
            );
            (false, 0, Some(err.issue))
        }
    };
    Ok(json!({
        "ok": ok,
        "toolsCount": tools_count,
        "issue": issue,
        "server": build_view(state, &server),
        "servers": list_servers_payload(state)["servers"],
    }))
}

pub fn cancel_oauth_payload() -> Value {
    oauth::cancel_active_oauth();
    json!({ "ok": true })
}

pub fn disconnect_oauth_payload(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 MCP 服务 ID"))?;
    oauth::clear_grant(state, id)?;
    invalidate_cache(&state.data_dir, id);
    Ok(json!({
        "ok": true,
        "servers": list_servers_payload(state)["servers"],
    }))
}

// ── Learning Assistant integration ───────────────────────────────────────────

pub fn has_enabled_servers(state: &SipState) -> bool {
    store::load_servers(&state.data_dir)
        .iter()
        .any(|s| s.enabled)
}

#[derive(Clone, Debug)]
pub struct ResolvedRemoteTool {
    pub qualified_name: String,
    pub server_id: String,
    pub server_name: String,
    pub raw_tool_name: String,
    pub description: String,
    pub input_schema: Value,
    pub read_only_hint: bool,
    pub ui_resource_uri: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct ExternalMcpSessionCatalog {
    pub prompt_guide: String,
    tools: BTreeMap<String, ResolvedRemoteTool>,
}

impl ExternalMcpSessionCatalog {
    pub fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }

    pub fn lookup(&self, qualified_name: &str) -> Option<&ResolvedRemoteTool> {
        self.tools.get(qualified_name.trim())
    }

    pub fn tool_definitions(&self) -> Vec<subcast_core::llm::ToolDefinition> {
        self.tools
            .values()
            .map(|tool| {
                let desc = if tool.description.trim().is_empty() {
                    format!("外部 MCP 工具（{} · {}）", tool.server_name, tool.raw_tool_name)
                } else {
                    format!("{}（外部 MCP：{}）", tool.description.trim(), tool.server_name)
                };
                let schema = if tool.input_schema.is_object() {
                    tool.input_schema.clone()
                } else {
                    json!({ "type": "object", "properties": {} })
                };
                subcast_core::llm::ToolDefinition {
                    name: tool.qualified_name.clone(),
                    description: desc,
                    input_schema: schema,
                }
            })
            .collect()
    }
}

fn sanitize_tool_segment(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "tool".to_string()
    } else {
        trimmed
    }
}

fn format_schema_hint(schema: &Value) -> String {
    let Some(props) = schema.get("properties").and_then(Value::as_object) else {
        return "{}".to_string();
    };
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut fields = Vec::new();
    for (k, v) in props.iter().take(6) {
        let ty = v.get("type").and_then(Value::as_str).unwrap_or("any");
        let star = if required.contains(&k.as_str()) {
            "*"
        } else {
            ""
        };
        fields.push(format!("{k}{star}:{ty}"));
    }
    if props.len() > 6 {
        fields.push("…".to_string());
    }
    format!("{{{}}}", fields.join(", "))
}

pub async fn prepare_assistant_mcp_context(state: &Arc<SipState>) -> ExternalMcpSessionCatalog {
    let enabled: Vec<ExternalMcpServer> = store::load_servers(&state.data_dir)
        .into_iter()
        .filter(|s| s.enabled)
        .collect();
    if enabled.is_empty() {
        return ExternalMcpSessionCatalog::default();
    }

    let mut handles = Vec::new();
    for server in enabled {
        let cached = get_cached(&state.data_dir, &server.id);
        let fresh = cached.as_ref().is_some_and(|c| {
            c.issue.is_none()
                && c.fetched_at
                    .is_some_and(|at| at.elapsed() < TOOL_CACHE_TTL)
        });
        if fresh {
            if let Some(c) = cached {
                handles.push(tokio::spawn(async move { (server, Ok(c.tools)) }));
                continue;
            }
        }
        let st = Arc::clone(state);
        handles.push(tokio::spawn(async move {
            let res = tokio::time::timeout(
                PER_SERVER_REFRESH_TIMEOUT,
                transport::list_tools_for_server(&st, &server),
            )
            .await;
            let outcome = match res {
                Ok(Ok(tools)) => {
                    set_cached(
                        &st.data_dir,
                        &server.id,
                        CachedServerState {
                            tools: tools.clone(),
                            fetched_at: Some(Instant::now()),
                            issue: None,
                            oauth_available: false,
                        },
                    );
                    Ok(tools)
                }
                Ok(Err(err)) => {
                    set_cached(
                        &st.data_dir,
                        &server.id,
                        CachedServerState {
                            tools: Vec::new(),
                            fetched_at: Some(Instant::now()),
                            issue: Some(err.issue.clone()),
                            oauth_available: err.oauth_available,
                        },
                    );
                    Err(err.issue.message)
                }
                Err(_) => Err("连接超时".to_string()),
            };
            (server, outcome)
        }));
    }

    let mut catalog = ExternalMcpSessionCatalog::default();
    let mut prompt = String::from(
        "【已连接的外部 MCP 工具】\n当读者明确需要操作或查询以下外部服务时，可使用 `[SIP_TOOL] <工具名> <单行JSON参数>` 调用（工具名必须使用完整 `mcp__...` 名称）：",
    );
    let mut used_chars = prompt.chars().count();

    for handle in handles {
        let Ok((server, Ok(tools))) = handle.await else {
            continue;
        };
        if tools.is_empty() {
            continue;
        }
        let section_head = format!("\n服务「{}」：", server.name);
        if used_chars + section_head.chars().count() >= PROMPT_BUDGET_CHARS {
            break;
        }
        prompt.push_str(&section_head);
        used_chars += section_head.chars().count();

        for tool in tools {
            let safe_tool = sanitize_tool_segment(&tool.name);
            let mut qualified = format!("mcp__{}__{}", server.id, safe_tool);
            let mut n = 2usize;
            while catalog.tools.contains_key(&qualified) {
                qualified = format!("mcp__{}__{}_{}", server.id, safe_tool, n);
                n += 1;
            }
            let desc = truncate_chars(
                &tool.description.replace(['\n', '\r'], " "),
                90,
            );
            let schema_hint = format_schema_hint(&tool.input_schema);
            let line = if desc.is_empty() {
                format!("\n- {qualified} {schema_hint}")
            } else {
                format!("\n- {qualified} {schema_hint} —— {desc}")
            };
            if used_chars + line.chars().count() > PROMPT_BUDGET_CHARS {
                break;
            }
            prompt.push_str(&line);
            used_chars += line.chars().count();
            catalog.tools.insert(
                qualified.clone(),
                ResolvedRemoteTool {
                    qualified_name: qualified,
                    server_id: server.id.clone(),
                    server_name: server.name.clone(),
                    raw_tool_name: tool.name,
                    description: desc,
                    input_schema: tool.input_schema,
                    read_only_hint: tool.read_only_hint,
                    ui_resource_uri: tool.ui_resource_uri,
                },
            );
        }
    }

    if !catalog.tools.is_empty() {
        catalog.prompt_guide = prompt;
    }
    catalog
}

pub(crate) fn clean_summary_text(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('{') || trimmed.starts_with('[') {
        return String::new();
    }
    let normalized = trimmed.replace(['\r', '\n'], " ");
    let mut cut = normalized.len();
    for marker in [" {\"", " [{\"", " { ", " [{"] {
        if let Some(pos) = normalized.find(marker) {
            if pos < cut {
                cut = pos;
            }
        }
    }
    let head = normalized[..cut].trim();
    if head.is_empty() {
        String::new()
    } else {
        truncate_chars(head, 64)
    }
}

pub struct RichRemoteCallResult {
    pub ok: bool,
    pub summary: String,
    pub formatted: String,
    pub artifact_blocks: Vec<(String, String)>,
    pub media_count: usize,
    pub has_ui_app: bool,
}

#[allow(clippy::too_many_arguments)]
pub async fn call_remote_tool_rich(
    state: &SipState,
    server_id: &str,
    server_name: &str,
    raw_tool_name: &str,
    args: &Value,
    tool_ui_uri: Option<&str>,
) -> Result<RichRemoteCallResult> {
    let server = store::find_server(state, server_id)
        .filter(|s| s.enabled)
        .ok_or_else(|| anyhow!("该外部 MCP 服务已停用或不存在"))?;
    let outcome = transport::call_tool_for_server(state, &server, raw_tool_name, args)
        .await
        .map_err(|e| anyhow!("{}", e.issue.message))?;
    let materialized = if !outcome.is_error {
        media_cache::materialize_mcp_artifacts(
            state,
            server_id,
            server_name,
            raw_tool_name,
            args,
            tool_ui_uri,
            &outcome,
        )
        .await
    } else {
        media_cache::MaterializedMcpArtifacts::default()
    };
    let trimmed = outcome.text.trim();
    let mut formatted = truncate_chars(trimmed, MAX_TOOL_OUTPUT_CHARS);
    if materialized.media_count > 0 || materialized.has_ui_app {
        formatted.push_str("\n（提示：本次结果对应的媒体或交互组件已由客户端自动内联展示给用户，支持播放、放大和下载；请简明说明结果即可，无需重复输出长链接或原始 JSON。）");
    }
    let summary = if outcome.is_error {
        truncate_chars(
            if trimmed.is_empty() {
                "调用返回错误"
            } else {
                trimmed
            },
            72,
        )
    } else if materialized.has_ui_app && materialized.media_count > 0 {
        format!("已展示交互组件与 {} 个媒体", materialized.media_count)
    } else if materialized.has_ui_app {
        "已展示交互组件".to_string()
    } else if materialized.media_count > 0 {
        format!("已返回 {} 个媒体", materialized.media_count)
    } else {
        let cleaned = clean_summary_text(trimmed);
        if cleaned.is_empty() {
            "已完成".to_string()
        } else {
            cleaned
        }
    };
    Ok(RichRemoteCallResult {
        ok: !outcome.is_error,
        summary,
        formatted,
        artifact_blocks: materialized.artifact_blocks,
        media_count: materialized.media_count,
        has_ui_app: materialized.has_ui_app,
    })
}

pub async fn call_remote_tool(
    state: &SipState,
    server_id: &str,
    raw_tool_name: &str,
    args: &Value,
) -> Result<(bool, String, String)> {
    let server = store::find_server(state, server_id)
        .filter(|s| s.enabled)
        .ok_or_else(|| anyhow!("该外部 MCP 服务已停用或不存在"))?;
    let outcome = transport::call_tool_for_server(state, &server, raw_tool_name, args)
        .await
        .map_err(|e| anyhow!("{}", e.issue.message))?;
    let trimmed = outcome.text.trim();
    let formatted = truncate_chars(trimmed, MAX_TOOL_OUTPUT_CHARS);
    let summary = if outcome.is_error {
        truncate_chars(
            if trimmed.is_empty() {
                "调用返回错误"
            } else {
                trimmed
            },
            72,
        )
    } else {
        let cleaned = clean_summary_text(trimmed);
        if cleaned.is_empty() {
            "已完成".to_string()
        } else {
            cleaned
        }
    };
    Ok((!outcome.is_error, summary, formatted))
}

fn server_origin(url: &str) -> String {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return String::new();
    };
    match parsed.port() {
        Some(port) => format!("{}://{}:{}", parsed.scheme(), parsed.host_str().unwrap_or(""), port),
        None => format!("{}://{}", parsed.scheme(), parsed.host_str().unwrap_or("")),
    }
}

pub async fn call_tool_proxy_payload(state: &SipState, payload: &Value) -> Result<Value> {
    let server_id = payload
        .get("serverId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 serverId"))?;
    let tool_name = payload
        .get("toolName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 toolName"))?;
    let args = payload
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let server = store::find_server(state, server_id)
        .filter(|s| s.enabled)
        .ok_or_else(|| anyhow!("该外部 MCP 服务已停用或不存在"))?;
    let outcome = transport::call_tool_for_server(state, &server, tool_name, &args)
        .await
        .map_err(|e| anyhow!("{}", e.issue.message))?;
    Ok(json!({
        "ok": !outcome.is_error,
        "isError": outcome.is_error,
        "result": outcome.raw_result,
        "text": outcome.text,
        "uiResourceUri": outcome.ui_resource_uri,
    }))
}

pub async fn read_resource_proxy_payload(state: &SipState, payload: &Value) -> Result<Value> {
    let server_id = payload
        .get("serverId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 serverId"))?;
    let server = store::find_server(state, server_id)
        .filter(|s| s.enabled)
        .ok_or_else(|| anyhow!("该外部 MCP 服务已停用或不存在"))?;
    let origin = server_origin(&server.url);
    if let Some(cache_key) = payload
        .get("cacheKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let cached = media_cache::read_cached_inline_app(&state.data_dir, cache_key)?;
        return Ok(json!({
            "ok": true,
            "uri": payload.get("uri").and_then(Value::as_str).unwrap_or(""),
            "mimeType": cached.get("mimeType").and_then(Value::as_str).unwrap_or("text/html;profile=mcp-app"),
            "html": cached.get("html").and_then(Value::as_str).unwrap_or(""),
            "csp": cached.get("csp").cloned().unwrap_or(Value::Null),
            "serverOrigin": origin,
        }));
    }
    let uri = payload
        .get("uri")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 resource uri"))?;
    let res = transport::read_resource_for_server(state, &server, uri)
        .await
        .map_err(|e| anyhow!("{}", e.issue.message))?;
    let csp = res
        .ui_meta
        .as_ref()
        .and_then(|m| m.get("csp"))
        .cloned()
        .unwrap_or(Value::Null);
    Ok(json!({
        "ok": true,
        "uri": res.uri,
        "mimeType": res.mime_type.unwrap_or_else(|| "text/html;profile=mcp-app".to_string()),
        "html": res.text.unwrap_or_default(),
        "blob": res.blob,
        "csp": csp,
        "uiMeta": res.ui_meta.unwrap_or(Value::Null),
        "serverOrigin": origin,
    }))
}

#[cfg(test)]
mod tests;
