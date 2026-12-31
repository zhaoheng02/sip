//! [INPUT]: Remote MCP endpoint URL, transport (`http` / `sse`), auth headers/tokens, and JSON-RPC 2.0 requests.
//! [OUTPUT]: `list_tools`, `call_tool`, `probe_www_authenticate`, `McpToolInfo`, `McpInitIssue`, and `RemoteCallOutcome`.
//! [POS]: Wire transport layer implementing MCP Streamable HTTP (`2025-03-26`) and HTTP+SSE (`2024-11-05`) with 401 OAuth detection.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::oauth::{self, WwwAuthenticateChallenge};
use super::store::{self, ExternalMcpServer, McpTransport};
use crate::http_client;
use crate::state::SipState;
use anyhow::{Result, anyhow};
use reqwest::Url;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::str::FromStr;
use std::time::Duration;

const PROTOCOL_VERSION: &str = "2025-03-26";
const MCP_APPS_EXT_KEY: &str = "io.modelcontextprotocol/ui";
const MCP_APPS_MIME_TYPE: &str = "text/html;profile=mcp-app";
const MAX_TOOLS_PER_SERVER: usize = 64;
const MAX_TOOL_PAGES: usize = 3;
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const LIST_TIMEOUT: Duration = Duration::from_secs(10);
const RESOURCE_TIMEOUT: Duration = Duration::from_secs(20);
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
const STREAM_READ_TIMEOUT: Duration = Duration::from_secs(90);

pub(crate) fn client_initialize_params() -> Value {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": {
            "extensions": {
                MCP_APPS_EXT_KEY: {
                    "mimeTypes": [MCP_APPS_MIME_TYPE]
                }
            }
        },
        "clientInfo": { "name": "Sip", "version": crate::APP_VERSION }
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub input_schema: Value,
    #[serde(default)]
    pub read_only_hint: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_resource_uri: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpInitIssue {
    pub category: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    pub message: String,
}

#[derive(Clone, Debug)]
pub struct ConnectionCreds {
    pub transport: McpTransport,
    pub url: Url,
    pub headers: BTreeMap<String, String>,
    pub bearer_token: Option<String>,
    pub using_oauth: bool,
}

#[derive(Clone, Debug)]
pub struct HandshakeError {
    pub issue: McpInitIssue,
    pub oauth_available: bool,
    pub challenge: Option<WwwAuthenticateChallenge>,
}

impl std::fmt::Display for HandshakeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.issue.message)
    }
}

impl std::error::Error for HandshakeError {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum McpMediaSource {
    RemoteUrl(String),
    Base64 { data: String, mime_type: String },
}

#[derive(Clone, Debug)]
pub struct ExtractedMcpMedia {
    /// "image" | "video" | "audio" | "file"
    pub kind: String,
    pub source: McpMediaSource,
    pub mime_type: Option<String>,
    pub title: Option<String>,
    pub poster_url: Option<String>,
    pub duration_sec: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub aspect_ratio: Option<String>,
    pub lyrics: Option<String>,
}

#[derive(Clone, Debug)]
pub struct RemoteResourceContent {
    pub uri: String,
    pub mime_type: Option<String>,
    pub text: Option<String>,
    pub blob: Option<String>,
    pub ui_meta: Option<Value>,
}

#[derive(Clone, Debug)]
pub struct RemoteCallOutcome {
    pub is_error: bool,
    pub text: String,
    pub raw_result: Value,
    pub ui_resource_uri: Option<String>,
    pub inline_ui_html: Option<String>,
    pub inline_ui_mime: Option<String>,
    pub inline_ui_csp: Option<Value>,
    pub media: Vec<ExtractedMcpMedia>,
}

fn build_client(timeout: Duration) -> Result<reqwest::Client> {
    http_client::build_with_proxy(
        reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(timeout),
    )
}

fn build_stream_rpc_client() -> Result<reqwest::Client> {
    http_client::build_with_proxy(
        reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(STREAM_READ_TIMEOUT),
    )
}

fn apply_headers(
    mut req: reqwest::RequestBuilder,
    creds: &ConnectionCreds,
    session_id: Option<&str>,
) -> reqwest::RequestBuilder {
    let mut header_map = HeaderMap::new();
    for (k, v) in &creds.headers {
        if let (Ok(name), Ok(val)) = (HeaderName::from_str(k), HeaderValue::from_str(v)) {
            header_map.insert(name, val);
        }
    }
    if !store::has_authorization_header(&creds.headers) {
        if let Some(tok) = creds.bearer_token.as_deref().filter(|s| !s.is_empty()) {
            if let Ok(val) = HeaderValue::from_str(&format!("Bearer {tok}")) {
                header_map.insert(reqwest::header::AUTHORIZATION, val);
            }
        }
    }
    if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
        if let Ok(val) = HeaderValue::from_str(sid) {
            header_map.insert("mcp-session-id", val);
        }
    }
    req = req.headers(header_map);
    req
}

pub async fn build_creds_for_server(
    state: &SipState,
    server: &ExternalMcpServer,
) -> Result<ConnectionCreds, HandshakeError> {
    let url = Url::parse(&server.url).map_err(|_| HandshakeError {
        issue: McpInitIssue {
            category: "network".into(),
            http_status: None,
            message: "服务地址不合法".into(),
        },
        oauth_available: false,
        challenge: None,
    })?;
    let headers = store::read_headers(state, &server.id);
    if store::has_authorization_header(&headers) {
        return Ok(ConnectionCreds {
            transport: server.transport,
            url,
            headers,
            bearer_token: None,
            using_oauth: false,
        });
    }
    if let Some(tok) = store::read_token(state, &server.id) {
        return Ok(ConnectionCreds {
            transport: server.transport,
            url,
            headers,
            bearer_token: Some(tok),
            using_oauth: false,
        });
    }
    match oauth::ensure_valid_token(state, server).await {
        Ok(Some(tok)) => Ok(ConnectionCreds {
            transport: server.transport,
            url,
            headers,
            bearer_token: Some(tok),
            using_oauth: true,
        }),
        Ok(None) => Ok(ConnectionCreds {
            transport: server.transport,
            url,
            headers,
            bearer_token: None,
            using_oauth: false,
        }),
        Err(e) => Err(HandshakeError {
            issue: McpInitIssue {
                category: "oauth".into(),
                http_status: Some(401),
                message: e.to_string(),
            },
            oauth_available: true,
            challenge: None,
        }),
    }
}

pub async fn probe_www_authenticate(url: &Url) -> WwwAuthenticateChallenge {
    let Ok(client) = build_client(Duration::from_secs(4)) else {
        return WwwAuthenticateChallenge::default();
    };
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": client_initialize_params()
    });
    let resp = client
        .post(url.clone())
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await;
    if let Ok(r) = resp {
        if let Some(val) = r.headers().get(reqwest::header::WWW_AUTHENTICATE) {
            if let Ok(s) = val.to_str() {
                return oauth::parse_www_authenticate(s);
            }
        }
    }
    WwwAuthenticateChallenge::default()
}

async fn read_body_bounded(mut resp: reqwest::Response) -> Result<String> {
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(anyhow!("MCP 响应体积过大"));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn classify_401(
    url: &Url,
    www_auth: Option<&str>,
    using_oauth: bool,
) -> HandshakeError {
    let challenge = www_auth.map(oauth::parse_www_authenticate);
    let oauth_available = using_oauth
        || challenge
            .as_ref()
            .is_some_and(|c| c.resource_metadata.is_some())
        || oauth::probe_oauth_available(url).await;
    HandshakeError {
        issue: McpInitIssue {
            category: if oauth_available {
                "oauth".into()
            } else {
                "unauthorized".into()
            },
            http_status: Some(401),
            message: if oauth_available {
                "需要完成 OAuth 授权".into()
            } else {
                "鉴权失败（HTTP 401），请检查 Token 或请求头".into()
            },
        },
        oauth_available,
        challenge,
    }
}

fn net_err(msg: String) -> HandshakeError {
    HandshakeError {
        issue: McpInitIssue {
            category: "network".into(),
            http_status: None,
            message: msg,
        },
        oauth_available: false,
        challenge: None,
    }
}

fn server_err(status: Option<u16>, msg: String) -> HandshakeError {
    HandshakeError {
        issue: McpInitIssue {
            category: "server".into(),
            http_status: status,
            message: msg,
        },
        oauth_available: false,
        challenge: None,
    }
}

async fn http_post_rpc(
    client: &reqwest::Client,
    creds: &ConnectionCreds,
    session_id: Option<&str>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<(Value, Option<String>), HandshakeError> {
    let body = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    let req = apply_headers(
        client
            .post(creds.url.clone())
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", PROTOCOL_VERSION),
        creds,
        session_id,
    )
    .json(&body);
    let resp = req
        .send()
        .await
        .map_err(|e| net_err(format!("连接失败：{}", super::truncate_chars(&e.to_string(), 100))))?;
    let status = resp.status();
    if status.as_u16() == 401 {
        let www = resp
            .headers()
            .get(reqwest::header::WWW_AUTHENTICATE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        return Err(classify_401(&creds.url, www.as_deref(), creds.using_oauth).await);
    }
    let next_sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !status.is_success() {
        let txt = read_body_bounded(resp).await.unwrap_or_default();
        return Err(server_err(
            Some(status.as_u16()),
            format!(
                "服务返回 HTTP {}：{}",
                status.as_u16(),
                super::truncate_chars(txt.trim(), 100)
            ),
        ));
    }
    let parsed = if content_type.contains("text/event-stream") {
        let mut reader = SseReader::new(resp);
        loop {
            match reader.next_event().await? {
                Some((_, data)) => {
                    let trimmed = data.trim();
                    if trimmed.is_empty() || trimmed == "[DONE]" {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    if val.get("id").and_then(Value::as_u64) == Some(id) {
                        break val;
                    }
                }
                None => {
                    return Err(server_err(
                        None,
                        "SSE 响应中未找到对应的 JSON-RPC 结果".into(),
                    ));
                }
            }
        }
    } else {
        let text = read_body_bounded(resp)
            .await
            .map_err(|e| net_err(format!("读取响应失败：{e}")))?;
        serde_json::from_str::<Value>(&text)
            .map_err(|e| server_err(None, format!("响应 JSON 解析失败：{e}")))?
    };
    if let Some(err) = parsed.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("未知错误");
        return Err(server_err(None, format!("MCP 错误：{msg}")));
    }
    Ok((parsed, next_sid))
}

async fn http_send_initialized(
    client: &reqwest::Client,
    creds: &ConnectionCreds,
    session_id: Option<&str>,
) {
    let body = json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
        "params": {}
    });
    let _ = apply_headers(
        client
            .post(creds.url.clone())
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", PROTOCOL_VERSION),
        creds,
        session_id,
    )
    .json(&body)
    .send()
    .await;
}

pub(crate) fn extract_ui_resource_uri(value: &Value) -> Option<String> {
    let meta = value.get("_meta")?;
    meta.get("ui")
        .and_then(|ui| ui.get("resourceUri"))
        .and_then(Value::as_str)
        .or_else(|| meta.get("ui/resourceUri").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| s.starts_with("ui://"))
        .map(str::to_string)
}

fn parse_tools_array(result: &Value) -> Vec<McpToolInfo> {
    let Some(arr) = result.get("tools").and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let name = item.get("name").and_then(Value::as_str)?.trim();
            if name.is_empty() {
                return None;
            }
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let input_schema = item
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object" }));
            let read_only_hint = item
                .get("annotations")
                .and_then(|a| a.get("readOnlyHint"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let ui_resource_uri = extract_ui_resource_uri(item);
            Some(McpToolInfo {
                name: name.to_string(),
                description,
                input_schema,
                read_only_hint,
                ui_resource_uri,
            })
        })
        .collect()
}

fn classify_media_kind(mime: Option<&str>, url: Option<&str>, hint: Option<&str>) -> Option<&'static str> {
    if let Some(m) = mime.map(|s| s.split(';').next().unwrap_or("").trim().to_ascii_lowercase()) {
        if m.starts_with("image/") {
            return Some("image");
        }
        if m.starts_with("video/") {
            return Some("video");
        }
        if m.starts_with("audio/") {
            return Some("audio");
        }
        if matches!(
            m.as_str(),
            "application/pdf"
                | "application/zip"
                | "application/x-zip-compressed"
                | "application/x-tar"
                | "application/gzip"
                | "application/octet-stream"
                | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
                | "model/gltf-binary"
                | "audio/midi"
                | "text/csv"
        ) {
            return Some("file");
        }
    }
    if let Some(u) = url {
        let lower_path = reqwest::Url::parse(u.trim())
            .ok()
            .map(|parsed| parsed.path().to_ascii_lowercase())
            .unwrap_or_else(|| {
                u.split(['?', '#'])
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase()
            });
        for ext in [".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".bmp"] {
            if lower_path.ends_with(ext) {
                return Some("image");
            }
        }
        for ext in [".mp4", ".mov", ".webm", ".mkv", ".m4v"] {
            if lower_path.ends_with(ext) {
                return Some("video");
            }
        }
        for ext in [".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus"] {
            if lower_path.ends_with(ext) {
                return Some("audio");
            }
        }
        for ext in [
            ".pdf", ".zip", ".tar", ".gz", ".csv", ".glb", ".gltf", ".mid", ".midi", ".srt",
            ".vtt", ".docx", ".xlsx", ".pptx", ".epub",
        ] {
            if lower_path.ends_with(ext) {
                return Some("file");
            }
        }
    }
    if let Some(h) = hint.map(|s| s.to_ascii_lowercase()) {
        if h.contains("image") || h.contains("photo") || h.contains("picture") {
            return Some("image");
        }
        if h.contains("video") || h.contains("mp4") || h.contains("movie") {
            return Some("video");
        }
        if h.contains("audio") || h.contains("music") || h.contains("song") || h.contains("speech") || h.contains("voice") || h.contains("mp3") {
            return Some("audio");
        }
    }
    None
}

fn is_http_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.starts_with("https://") || trimmed.starts_with("http://")
}

fn push_media_dedup(out: &mut Vec<ExtractedMcpMedia>, seen: &mut std::collections::HashSet<String>, item: ExtractedMcpMedia) {
    let key = match &item.source {
        McpMediaSource::RemoteUrl(u) => format!("u:{u}"),
        McpMediaSource::Base64 { data, mime_type } => {
            use sha2::{Digest, Sha256};
            let h = Sha256::digest(data.as_bytes());
            format!("b:{mime_type}:{}", hex::encode(&h[..8]))
        }
    };
    if seen.insert(key) && out.len() < 16 {
        out.push(item);
    }
}

fn str_field(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(s) = map.get(*k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            return Some(s.to_string());
        }
    }
    None
}

fn f64_field(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<f64> {
    for k in keys {
        if let Some(v) = map.get(*k) {
            if let Some(n) = v.as_f64().filter(|n| n.is_finite() && *n > 0.0) {
                return Some(n);
            }
            if let Some(s) = v.as_str() {
                if let Ok(n) = s.trim().parse::<f64>() {
                    if n.is_finite() && n > 0.0 {
                        return Some(n);
                    }
                }
            }
        }
    }
    None
}

fn u32_field(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<u32> {
    f64_field(map, keys).map(|n| n.round() as u32)
}

fn scan_value_for_media(
    val: &Value,
    depth: usize,
    budget: &mut usize,
    out: &mut Vec<ExtractedMcpMedia>,
    seen: &mut std::collections::HashSet<String>,
) {
    if depth > 6 || *budget == 0 || out.len() >= 16 {
        return;
    }
    *budget -= 1;
    match val {
        Value::Array(arr) => {
            for item in arr.iter().take(48) {
                scan_value_for_media(item, depth + 1, budget, out, seen);
            }
        }
        Value::Object(map) => {
            let title = str_field(map, &["title", "label", "name", "filename", "fileName"]);
            let mime = str_field(map, &["mimeType", "mime_type", "contentType", "content_type", "mime"]);
            let type_hint = str_field(map, &["type", "kind", "mediaType", "media_type", "outputType", "output_type"]);
            let poster = str_field(map, &["poster", "posterUrl", "poster_url", "cover", "coverUrl", "cover_url", "thumbnail", "thumbnailUrl", "thumbnail_url", "image_url_cover"])
                .filter(|s| is_http_url(s));
            let duration_sec = f64_field(map, &["durationSec", "duration_sec", "duration", "lengthSec", "length_sec"]);
            let width = u32_field(map, &["width", "w"]);
            let height = u32_field(map, &["height", "h"]);
            let aspect_ratio = str_field(map, &["aspectRatio", "aspect_ratio", "ratio"]);
            let lyrics = str_field(map, &["lyrics", "lyric"]);

            // Check explicit typed URL keys first
            for (keys, forced_kind) in [
                (&["audioUrl", "audio_url", "mp3Url", "mp3_url", "wavUrl", "wav_url"][..], "audio"),
                (&["videoUrl", "video_url", "mp4Url", "mp4_url"][..], "video"),
                (&["imageUrl", "image_url", "imgUrl", "img_url"][..], "image"),
                (&["fileUrl", "file_url", "downloadUrl", "download_url"][..], ""),
                (&["url", "src", "href", "mediaUrl", "media_url", "outputUrl", "output_url"][..], ""),
            ] {
                for key in keys {
                    if let Some(u) = map.get(*key).and_then(Value::as_str).map(str::trim).filter(|s| is_http_url(s)) {
                        let resolved_kind = if !forced_kind.is_empty() {
                            Some(forced_kind)
                        } else {
                            classify_media_kind(mime.as_deref(), Some(u), type_hint.as_deref())
                        };
                        if let Some(kind) = resolved_kind {
                            push_media_dedup(
                                out,
                                seen,
                                ExtractedMcpMedia {
                                    kind: kind.to_string(),
                                    source: McpMediaSource::RemoteUrl(u.to_string()),
                                    mime_type: mime.clone(),
                                    title: title.clone(),
                                    poster_url: if kind == "image" { None } else { poster.clone() },
                                    duration_sec,
                                    width,
                                    height,
                                    aspect_ratio: aspect_ratio.clone(),
                                    lyrics: if kind == "audio" { lyrics.clone() } else { None },
                                },
                            );
                        }
                    }
                }
            }

            // Recurse into nested fields (skip poster/thumbnail scalar strings already read)
            for (k, v) in map {
                if matches!(k.as_str(), "poster" | "posterUrl" | "poster_url" | "thumbnail" | "thumbnailUrl" | "thumbnail_url") {
                    continue;
                }
                if matches!(v, Value::Object(_) | Value::Array(_)) {
                    scan_value_for_media(v, depth + 1, budget, out, seen);
                }
            }
        }
        _ => {}
    }
}

pub(crate) fn format_call_result(result: &Value) -> RemoteCallOutcome {
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let ui_resource_uri = extract_ui_resource_uri(result);
    let mut inline_ui_html: Option<String> = None;
    let mut inline_ui_mime: Option<String> = None;
    let mut inline_ui_csp: Option<Value> = None;
    let mut media: Vec<ExtractedMcpMedia> = Vec::new();
    let mut seen_media = std::collections::HashSet::new();
    let mut parts = Vec::new();

    if let Some(content) = result.get("content").and_then(Value::as_array) {
        for block in content {
            let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "text" => {
                    if let Some(t) = block.get("text").and_then(Value::as_str) {
                        parts.push(t.to_string());
                    }
                }
                "resource" => {
                    if let Some(res) = block.get("resource") {
                        let mime = res.get("mimeType").and_then(Value::as_str).map(str::trim);
                        let uri = res.get("uri").and_then(Value::as_str).map(str::trim);
                        let is_html_ui = mime
                            .is_some_and(|m| m.to_ascii_lowercase().starts_with("text/html"));
                        if is_html_ui {
                            if let Some(html_text) = res.get("text").and_then(Value::as_str) {
                                if inline_ui_html.is_none() && !html_text.trim().is_empty() {
                                    inline_ui_html = Some(html_text.to_string());
                                    inline_ui_mime = mime.map(str::to_string);
                                    inline_ui_csp = res
                                        .get("_meta")
                                        .and_then(|m| m.get("ui"))
                                        .and_then(|u| u.get("csp"))
                                        .cloned();
                                }
                                parts.push("[返回了交互式 HTML 组件]".to_string());
                                continue;
                            }
                        }
                        if let Some(blob) = res.get("blob").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                            let kind_str = classify_media_kind(mime, uri, None).unwrap_or("file");
                            let resolved_mime = mime.unwrap_or("application/octet-stream").to_string();
                            push_media_dedup(
                                &mut media,
                                &mut seen_media,
                                ExtractedMcpMedia {
                                    kind: kind_str.to_string(),
                                    source: McpMediaSource::Base64 {
                                        data: blob.trim().to_string(),
                                        mime_type: resolved_mime.clone(),
                                    },
                                    mime_type: Some(resolved_mime),
                                    title: uri.and_then(|u| u.rsplit('/').next()).map(str::to_string),
                                    poster_url: None,
                                    duration_sec: None,
                                    width: None,
                                    height: None,
                                    aspect_ratio: None,
                                    lyrics: None,
                                },
                            );
                            parts.push(format!("[返回了 {kind_str} 资源]"));
                        } else if let Some(t) = res.get("text").and_then(Value::as_str) {
                            parts.push(t.to_string());
                        } else if let Some(u) = uri {
                            if is_http_url(u) {
                                if let Some(k) = classify_media_kind(mime, Some(u), None) {
                                    push_media_dedup(
                                        &mut media,
                                        &mut seen_media,
                                        ExtractedMcpMedia {
                                            kind: k.to_string(),
                                            source: McpMediaSource::RemoteUrl(u.to_string()),
                                            mime_type: mime.map(str::to_string),
                                            title: u.rsplit('/').next().map(|s| s.split('?').next().unwrap_or(s).to_string()),
                                            poster_url: None,
                                            duration_sec: None,
                                            width: None,
                                            height: None,
                                            aspect_ratio: None,
                                            lyrics: None,
                                        },
                                    );
                                }
                            }
                            parts.push(format!("[resource] {u}"));
                        }
                    }
                }
                "resource_link" => {
                    if let Some(uri) = block.get("uri").and_then(Value::as_str) {
                        let name = block.get("name").and_then(Value::as_str).unwrap_or(uri);
                        let mime = block.get("mimeType").and_then(Value::as_str).map(str::trim);
                        if is_http_url(uri) {
                            if let Some(k) = classify_media_kind(mime, Some(uri), None) {
                                push_media_dedup(
                                    &mut media,
                                    &mut seen_media,
                                    ExtractedMcpMedia {
                                        kind: k.to_string(),
                                        source: McpMediaSource::RemoteUrl(uri.to_string()),
                                        mime_type: mime.map(str::to_string),
                                        title: Some(name.to_string()),
                                        poster_url: None,
                                        duration_sec: None,
                                        width: None,
                                        height: None,
                                        aspect_ratio: None,
                                        lyrics: None,
                                    },
                                );
                            }
                        }
                        parts.push(format!("[{name}]({uri})"));
                    }
                }
                "image" => {
                    let mime = block
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .unwrap_or("image/png");
                    if let Some(data) = block
                        .get("data")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        push_media_dedup(
                            &mut media,
                            &mut seen_media,
                            ExtractedMcpMedia {
                                kind: "image".to_string(),
                                source: McpMediaSource::Base64 {
                                    data: data.to_string(),
                                    mime_type: mime.to_string(),
                                },
                                mime_type: Some(mime.to_string()),
                                title: None,
                                poster_url: None,
                                duration_sec: None,
                                width: None,
                                height: None,
                                aspect_ratio: None,
                                lyrics: None,
                            },
                        );
                    }
                    parts.push("[返回了一张图片]".to_string());
                }
                "audio" => {
                    let mime = block
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .unwrap_or("audio/mpeg");
                    if let Some(data) = block
                        .get("data")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        push_media_dedup(
                            &mut media,
                            &mut seen_media,
                            ExtractedMcpMedia {
                                kind: "audio".to_string(),
                                source: McpMediaSource::Base64 {
                                    data: data.to_string(),
                                    mime_type: mime.to_string(),
                                },
                                mime_type: Some(mime.to_string()),
                                title: None,
                                poster_url: None,
                                duration_sec: None,
                                width: None,
                                height: None,
                                aspect_ratio: None,
                                lyrics: None,
                            },
                        );
                    }
                    parts.push("[返回了一段音频]".to_string());
                }
                _ => {}
            }
        }
    }

    if let Some(sc) = result.get("structuredContent") {
        let mut budget = 256usize;
        scan_value_for_media(sc, 0, &mut budget, &mut media, &mut seen_media);
    }

    let text = if !parts.is_empty() {
        let joined = parts.join("\n");
        if let Some(sc) = result.get("structuredContent") {
            let sc_str = serde_json::to_string(sc).unwrap_or_default();
            if !sc_str.is_empty() && sc_str != "{}" && sc_str != "null" && joined.chars().count() < 1600 {
                let sc_preview = super::truncate_chars(&sc_str, 1800);
                format!("{joined}\n{sc_preview}")
            } else {
                joined
            }
        } else {
            joined
        }
    } else if let Some(sc) = result.get("structuredContent") {
        serde_json::to_string(sc).unwrap_or_default()
    } else {
        serde_json::to_string(result).unwrap_or_default()
    };

    RemoteCallOutcome {
        is_error,
        text,
        raw_result: result.clone(),
        ui_resource_uri,
        inline_ui_html,
        inline_ui_mime,
        inline_ui_csp,
        media,
    }
}

fn parse_resource_content(uri: &str, result: &Value) -> RemoteResourceContent {
    let first = result
        .get("contents")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first());
    if let Some(item) = first {
        RemoteResourceContent {
            uri: item
                .get("uri")
                .and_then(Value::as_str)
                .unwrap_or(uri)
                .to_string(),
            mime_type: item
                .get("mimeType")
                .and_then(Value::as_str)
                .map(str::to_string),
            text: item.get("text").and_then(Value::as_str).map(str::to_string),
            blob: item.get("blob").and_then(Value::as_str).map(str::to_string),
            ui_meta: item
                .get("_meta")
                .and_then(|m| m.get("ui"))
                .cloned(),
        }
    } else {
        RemoteResourceContent {
            uri: uri.to_string(),
            mime_type: None,
            text: None,
            blob: None,
            ui_meta: None,
        }
    }
}

async fn http_list_tools(creds: &ConnectionCreds) -> Result<Vec<McpToolInfo>, HandshakeError> {
    let client = build_client(LIST_TIMEOUT).map_err(|e| net_err(e.to_string()))?;
    let init_params = client_initialize_params();
    let (_, sid) = http_post_rpc(&client, creds, None, 1, "initialize", init_params).await?;
    http_send_initialized(&client, creds, sid.as_deref()).await;

    let mut tools = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0..MAX_TOOL_PAGES {
        let params = match &cursor {
            Some(c) => json!({ "cursor": c }),
            None => json!({}),
        };
        let (resp, _) =
            http_post_rpc(&client, creds, sid.as_deref(), (page + 2) as u64, "tools/list", params)
                .await?;
        let result = resp.get("result").unwrap_or(&Value::Null);
        tools.extend(parse_tools_array(result));
        if tools.len() >= MAX_TOOLS_PER_SERVER {
            tools.truncate(MAX_TOOLS_PER_SERVER);
            break;
        }
        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    Ok(tools)
}

async fn http_call_tool(
    creds: &ConnectionCreds,
    tool_name: &str,
    args: &Value,
) -> Result<RemoteCallOutcome, HandshakeError> {
    let client = build_stream_rpc_client().map_err(|e| net_err(e.to_string()))?;
    tokio::time::timeout(CALL_TIMEOUT, async {
        let init_params = client_initialize_params();
        let (_, sid) = http_post_rpc(&client, creds, None, 1, "initialize", init_params).await?;
        http_send_initialized(&client, creds, sid.as_deref()).await;
        let params = json!({
            "name": tool_name,
            "arguments": if args.is_object() { args.clone() } else { json!({}) }
        });
        let (resp, _) =
            http_post_rpc(&client, creds, sid.as_deref(), 2, "tools/call", params).await?;
        Ok(format_call_result(resp.get("result").unwrap_or(&Value::Null)))
    })
    .await
    .map_err(|_| net_err(format!("调用工具 {tool_name} 超时（超过 {} 秒）", CALL_TIMEOUT.as_secs())))?
}

async fn http_read_resource(
    creds: &ConnectionCreds,
    uri: &str,
) -> Result<RemoteResourceContent, HandshakeError> {
    let client = build_client(RESOURCE_TIMEOUT).map_err(|e| net_err(e.to_string()))?;
    let init_params = client_initialize_params();
    let (_, sid) = http_post_rpc(&client, creds, None, 1, "initialize", init_params).await?;
    http_send_initialized(&client, creds, sid.as_deref()).await;
    let params = json!({ "uri": uri });
    let (resp, _) =
        http_post_rpc(&client, creds, sid.as_deref(), 2, "resources/read", params).await?;
    Ok(parse_resource_content(uri, resp.get("result").unwrap_or(&Value::Null)))
}

struct SseReader {
    resp: reqwest::Response,
    buf: String,
}

impl SseReader {
    fn new(resp: reqwest::Response) -> Self {
        Self {
            resp,
            buf: String::new(),
        }
    }

    async fn next_event(&mut self) -> Result<Option<(String, String)>, HandshakeError> {
        loop {
            if let Some(pos) = find_sse_separator(&self.buf) {
                let block = self.buf[..pos.0].to_string();
                self.buf.drain(..pos.0 + pos.1);
                let mut event_name = "message".to_string();
                let mut data_lines: Vec<String> = Vec::new();
                for raw in block.lines() {
                    let line = raw.trim_end_matches('\r');
                    if line.starts_with(':') {
                        continue;
                    }
                    if let Some(rest) = line.strip_prefix("event:") {
                        event_name = rest.trim().to_string();
                    } else if let Some(rest) = line.strip_prefix("data:") {
                        data_lines.push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
                    }
                }
                if !data_lines.is_empty() {
                    return Ok(Some((event_name, data_lines.join("\n"))));
                }
                continue;
            }
            match self.resp.chunk().await {
                Ok(Some(chunk)) => {
                    if self.buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
                        return Err(server_err(None, "SSE 事件流超出大小限制".into()));
                    }
                    self.buf.push_str(&String::from_utf8_lossy(&chunk));
                }
                Ok(None) => return Ok(None),
                Err(e) => return Err(net_err(format!("SSE 流中断：{e}"))),
            }
        }
    }
}

fn find_sse_separator(buf: &str) -> Option<(usize, usize)> {
    let lf = buf.find("\n\n").map(|i| (i, 2));
    let crlf = buf.find("\r\n\r\n").map(|i| (i, 4));
    match (lf, crlf) {
        (Some(a), Some(b)) => Some(if a.0 <= b.0 { a } else { b }),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

async fn open_sse_session(
    creds: &ConnectionCreds,
    timeout: Duration,
) -> Result<(reqwest::Client, SseReader, Url), HandshakeError> {
    // No overall request timeout on the long-lived SSE stream; callers wrap waits with tokio::time::timeout.
    let stream_client = http_client::build_with_proxy(
        reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(timeout)
            .no_gzip()
            .no_brotli(),
    )
    .map_err(|e| net_err(e.to_string()))?;
    let post_client = build_client(timeout).map_err(|e| net_err(e.to_string()))?;

    let resp = apply_headers(
        stream_client
            .get(creds.url.clone())
            .header("Accept", "text/event-stream"),
        creds,
        None,
    )
    .send()
    .await
    .map_err(|e| net_err(format!("连接 SSE 失败：{}", super::truncate_chars(&e.to_string(), 100))))?;
    let status = resp.status();
    if status.as_u16() == 401 {
        let www = resp
            .headers()
            .get(reqwest::header::WWW_AUTHENTICATE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        return Err(classify_401(&creds.url, www.as_deref(), creds.using_oauth).await);
    }
    if !status.is_success() {
        return Err(server_err(
            Some(status.as_u16()),
            format!("SSE 连接返回 HTTP {}", status.as_u16()),
        ));
    }

    let mut reader = SseReader::new(resp);
    let ep_data = tokio::time::timeout(CONNECT_TIMEOUT, async {
        loop {
            match reader.next_event().await? {
                Some((ev, data)) if ev == "endpoint" => return Ok(data),
                Some(_) => continue,
                None => return Err(server_err(None, "SSE 连接在返回 endpoint 前已关闭".into())),
            }
        }
    })
    .await
    .map_err(|_| net_err("等待 SSE endpoint 超时".into()))??;

    let endpoint = creds
        .url
        .join(ep_data.trim())
        .map_err(|_| server_err(None, "SSE 返回的 endpoint 地址不合法".into()))?;
    if !matches!(endpoint.scheme(), "http" | "https") {
        return Err(server_err(None, "SSE endpoint 协议不合法".into()));
    }
    Ok((post_client, reader, endpoint))
}

async fn sse_rpc(
    client: &reqwest::Client,
    reader: &mut SseReader,
    endpoint: &Url,
    creds: &ConnectionCreds,
    id: u64,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, HandshakeError> {
    let body = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    let resp = apply_headers(
        client
            .post(endpoint.clone())
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream"),
        creds,
        None,
    )
    .json(&body)
    .send()
    .await
    .map_err(|e| net_err(format!("发送 SSE 请求失败：{e}")))?;
    let status = resp.status();
    if status.as_u16() == 401 {
        let www = resp
            .headers()
            .get(reqwest::header::WWW_AUTHENTICATE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        return Err(classify_401(&creds.url, www.as_deref(), creds.using_oauth).await);
    }
    if !status.is_success() {
        let txt = read_body_bounded(resp).await.unwrap_or_default();
        return Err(server_err(
            Some(status.as_u16()),
            format!(
                "SSE 请求返回 HTTP {}：{}",
                status.as_u16(),
                super::truncate_chars(txt.trim(), 100)
            ),
        ));
    }
    let text = read_body_bounded(resp).await.unwrap_or_default();
    if !text.trim().is_empty() {
        if let Ok(inline) = serde_json::from_str::<Value>(&text) {
            if inline.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(err) = inline.get("error") {
                    let msg = err.get("message").and_then(Value::as_str).unwrap_or("未知错误");
                    return Err(server_err(None, format!("MCP 错误：{msg}")));
                }
                return Ok(inline);
            }
        }
    }
    tokio::time::timeout(timeout, async {
        loop {
            match reader.next_event().await? {
                Some((_, data)) => {
                    let Ok(val) = serde_json::from_str::<Value>(data.trim()) else {
                        continue;
                    };
                    if val.get("id").and_then(Value::as_u64) == Some(id) {
                        if let Some(err) = val.get("error") {
                            let msg = err.get("message").and_then(Value::as_str).unwrap_or("未知错误");
                            return Err(server_err(None, format!("MCP 错误：{msg}")));
                        }
                        return Ok(val);
                    }
                }
                None => return Err(server_err(None, "SSE 连接在返回结果前已关闭".into())),
            }
        }
    })
    .await
    .map_err(|_| net_err("等待 SSE 响应超时".into()))?
}

async fn sse_send_initialized(client: &reqwest::Client, endpoint: &Url, creds: &ConnectionCreds) {
    let body = json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
        "params": {}
    });
    let _ = apply_headers(
        client
            .post(endpoint.clone())
            .header("Content-Type", "application/json"),
        creds,
        None,
    )
    .json(&body)
    .send()
    .await;
}

async fn sse_list_tools(creds: &ConnectionCreds) -> Result<Vec<McpToolInfo>, HandshakeError> {
    let (client, mut reader, endpoint) = open_sse_session(creds, LIST_TIMEOUT).await?;
    let init_params = client_initialize_params();
    let _ = sse_rpc(&client, &mut reader, &endpoint, creds, 1, "initialize", init_params, LIST_TIMEOUT).await?;
    sse_send_initialized(&client, &endpoint, creds).await;
    let mut tools = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0..MAX_TOOL_PAGES {
        let params = match &cursor {
            Some(c) => json!({ "cursor": c }),
            None => json!({}),
        };
        let resp = sse_rpc(
            &client,
            &mut reader,
            &endpoint,
            creds,
            (page + 2) as u64,
            "tools/list",
            params,
            LIST_TIMEOUT,
        )
        .await?;
        let result = resp.get("result").unwrap_or(&Value::Null);
        tools.extend(parse_tools_array(result));
        if tools.len() >= MAX_TOOLS_PER_SERVER {
            tools.truncate(MAX_TOOLS_PER_SERVER);
            break;
        }
        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    Ok(tools)
}

async fn sse_call_tool(
    creds: &ConnectionCreds,
    tool_name: &str,
    args: &Value,
) -> Result<RemoteCallOutcome, HandshakeError> {
    let (client, mut reader, endpoint) = open_sse_session(creds, STREAM_READ_TIMEOUT).await?;
    let init_params = client_initialize_params();
    let _ = sse_rpc(&client, &mut reader, &endpoint, creds, 1, "initialize", init_params, LIST_TIMEOUT).await?;
    sse_send_initialized(&client, &endpoint, creds).await;
    let params = json!({
        "name": tool_name,
        "arguments": if args.is_object() { args.clone() } else { json!({}) }
    });
    let resp = sse_rpc(&client, &mut reader, &endpoint, creds, 2, "tools/call", params, CALL_TIMEOUT).await?;
    Ok(format_call_result(resp.get("result").unwrap_or(&Value::Null)))
}

async fn sse_read_resource(
    creds: &ConnectionCreds,
    uri: &str,
) -> Result<RemoteResourceContent, HandshakeError> {
    let (client, mut reader, endpoint) = open_sse_session(creds, RESOURCE_TIMEOUT).await?;
    let init_params = client_initialize_params();
    let _ = sse_rpc(&client, &mut reader, &endpoint, creds, 1, "initialize", init_params, LIST_TIMEOUT).await?;
    sse_send_initialized(&client, &endpoint, creds).await;
    let params = json!({ "uri": uri });
    let resp = sse_rpc(&client, &mut reader, &endpoint, creds, 2, "resources/read", params, RESOURCE_TIMEOUT).await?;
    Ok(parse_resource_content(uri, resp.get("result").unwrap_or(&Value::Null)))
}

pub async fn list_tools_with_creds(creds: &ConnectionCreds) -> Result<Vec<McpToolInfo>, HandshakeError> {
    match creds.transport {
        McpTransport::Http => http_list_tools(creds).await,
        McpTransport::Sse => sse_list_tools(creds).await,
    }
}

pub async fn list_tools_for_server(
    state: &SipState,
    server: &ExternalMcpServer,
) -> Result<Vec<McpToolInfo>, HandshakeError> {
    let creds = build_creds_for_server(state, server).await?;
    match list_tools_with_creds(&creds).await {
        Ok(tools) => Ok(tools),
        Err(err) if creds.using_oauth && err.issue.http_status == Some(401) => {
            let refreshed = oauth::force_refresh_on_401(state, server)
                .await
                .map_err(|e| HandshakeError {
                    issue: McpInitIssue {
                        category: "oauth".into(),
                        http_status: Some(401),
                        message: e.to_string(),
                    },
                    oauth_available: true,
                    challenge: err.challenge.clone(),
                })?;
            let Some(new_tok) = refreshed else {
                return Err(err);
            };
            let mut retry_creds = creds;
            retry_creds.bearer_token = Some(new_tok);
            list_tools_with_creds(&retry_creds).await
        }
        Err(err) => Err(err),
    }
}

async fn call_tool_with_creds(
    creds: &ConnectionCreds,
    tool_name: &str,
    args: &Value,
) -> Result<RemoteCallOutcome, HandshakeError> {
    match creds.transport {
        McpTransport::Http => http_call_tool(creds, tool_name, args).await,
        McpTransport::Sse => sse_call_tool(creds, tool_name, args).await,
    }
}

async fn read_resource_with_creds(
    creds: &ConnectionCreds,
    uri: &str,
) -> Result<RemoteResourceContent, HandshakeError> {
    match creds.transport {
        McpTransport::Http => http_read_resource(creds, uri).await,
        McpTransport::Sse => sse_read_resource(creds, uri).await,
    }
}

pub async fn read_resource_for_server(
    state: &SipState,
    server: &ExternalMcpServer,
    uri: &str,
) -> Result<RemoteResourceContent, HandshakeError> {
    let creds = build_creds_for_server(state, server).await?;
    match read_resource_with_creds(&creds, uri).await {
        Ok(res) => Ok(res),
        Err(err) if creds.using_oauth && err.issue.http_status == Some(401) => {
            let refreshed = oauth::force_refresh_on_401(state, server)
                .await
                .map_err(|e| HandshakeError {
                    issue: McpInitIssue {
                        category: "oauth".into(),
                        http_status: Some(401),
                        message: e.to_string(),
                    },
                    oauth_available: true,
                    challenge: err.challenge.clone(),
                })?;
            let Some(new_tok) = refreshed else {
                return Err(err);
            };
            let mut retry_creds = creds;
            retry_creds.bearer_token = Some(new_tok);
            read_resource_with_creds(&retry_creds, uri).await
        }
        Err(err) => Err(err),
    }
}

pub async fn call_tool_for_server(
    state: &SipState,
    server: &ExternalMcpServer,
    tool_name: &str,
    args: &Value,
) -> Result<RemoteCallOutcome, HandshakeError> {
    let creds = build_creds_for_server(state, server).await?;
    match call_tool_with_creds(&creds, tool_name, args).await {
        Ok(res) => Ok(res),
        Err(err) if creds.using_oauth && err.issue.http_status == Some(401) => {
            let refreshed = oauth::force_refresh_on_401(state, server)
                .await
                .map_err(|e| HandshakeError {
                    issue: McpInitIssue {
                        category: "oauth".into(),
                        http_status: Some(401),
                        message: e.to_string(),
                    },
                    oauth_available: true,
                    challenge: err.challenge.clone(),
                })?;
            let Some(new_tok) = refreshed else {
                return Err(err);
            };
            let mut retry_creds = creds;
            retry_creds.bearer_token = Some(new_tok);
            call_tool_with_creds(&retry_creds, tool_name, args).await
        }
        Err(err) => Err(err),
    }
}
