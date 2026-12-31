//! [INPUT]: Remote MCP server URL, optional `WWW-Authenticate` header, optional preconfigured `client_id`, and `SipState` key slots.
//! [OUTPUT]: Standard MCP OAuth 2.1 flow (RFC 9728 protected resource discovery, RFC 8414 auth server discovery, RFC 7591 DCR, PKCE S256 loopback callback, single-flight refresh, cancel, and disconnect).
//! [POS]: OAuth engine for `mcp_client`, adapted from Cindy's `oauth.ts` pattern using Sip's existing `reqwest` + `tokio` + `subcast_core::oauth` helpers.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::store::{self, ExternalMcpServer};
use crate::http_client;
use crate::state::SipState;
use anyhow::{Result, anyhow};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;

const MAX_METADATA_BYTES: usize = 256 * 1024;
const OAUTH_TIMEOUT: Duration = Duration::from_secs(180);
const REFRESH_SKEW_MS: i64 = 60_000;

static ACTIVE_GEN: AtomicU64 = AtomicU64::new(0);
static CANCEL_NOTIFY: Lazy<Notify> = Lazy::new(Notify::new);
static REFRESH_LOCKS: Lazy<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static PARAM_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*"([^"]*)""#).expect("valid regex"));

#[cfg(test)]
type BrowserHook = Box<dyn Fn(&str) -> Result<()> + Send + Sync>;
#[cfg(test)]
static TEST_BROWSER_HOOK: Lazy<Mutex<Option<BrowserHook>>> = Lazy::new(|| Mutex::new(None));

#[cfg(test)]
pub fn set_test_browser_hook(hook: Option<BrowserHook>) {
    *TEST_BROWSER_HOOK.lock() = hook;
}

fn open_browser(url: &str) -> Result<()> {
    #[cfg(test)]
    {
        if let Some(hook) = TEST_BROWSER_HOOK.lock().as_ref() {
            return hook(url);
        }
    }
    subcast_core::oauth::open_system_browser(url)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOAuthGrant {
    pub client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_at_ms: i64,
    pub issuer: String,
    pub token_endpoint: String,
    pub resource: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default)]
    pub needs_relogin: bool,
}

#[derive(Clone, Debug, Default)]
pub struct WwwAuthenticateChallenge {
    pub resource_metadata: Option<String>,
    pub scope: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct ProtectedResourceMetadata {
    #[serde(default)]
    resource: Option<String>,
    #[serde(default)]
    authorization_servers: Vec<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct AuthServerMetadata {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    #[serde(default)]
    registration_endpoint: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    token_type: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    scope: Option<String>,
}

pub fn load_grant(state: &SipState, id: &str) -> Option<McpOAuthGrant> {
    let raw = state.reload_local_api_key(&store::oauth_slot(id))?;
    serde_json::from_str::<McpOAuthGrant>(&raw).ok()
}

pub fn save_grant(state: &SipState, id: &str, grant: &McpOAuthGrant) -> Result<()> {
    let json = serde_json::to_string(grant)?;
    state.set_local_api_key(&store::oauth_slot(id), &json)
}

pub fn clear_grant(state: &SipState, id: &str) -> Result<()> {
    state.set_local_api_key(&store::oauth_slot(id), "")
}

pub fn oauth_state_label(grant: Option<&McpOAuthGrant>, oauth_available: bool) -> Option<&'static str> {
    match grant {
        Some(g) if g.needs_relogin => Some("needs_relogin"),
        Some(g) if !g.access_token.trim().is_empty() => Some("connected"),
        _ if oauth_available => Some("available"),
        _ => None,
    }
}

pub fn parse_www_authenticate(header_val: &str) -> WwwAuthenticateChallenge {
    let mut out = WwwAuthenticateChallenge::default();
    for cap in PARAM_RE.captures_iter(header_val) {
        let key = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let val = cap.get(2).map(|m| m.as_str()).unwrap_or("").trim();
        if val.is_empty() {
            continue;
        }
        if key.eq_ignore_ascii_case("resource_metadata") {
            out.resource_metadata = Some(val.to_string());
        } else if key.eq_ignore_ascii_case("scope") {
            out.scope = Some(val.to_string());
        }
    }
    out
}

fn origin_string(url: &Url) -> String {
    match url.port() {
        Some(p) => format!("{}://{}:{}", url.scheme(), url.host_str().unwrap_or(""), p),
        None => format!("{}://{}", url.scheme(), url.host_str().unwrap_or("")),
    }
}

fn server_is_loopback(server: &Url) -> bool {
    server.host_str().is_some_and(store::is_loopback_host)
}

fn check_endpoint(server: &Url, raw: &str) -> Result<Url> {
    let url = Url::parse(raw).map_err(|_| anyhow!("OAuth 端点 URL 不合法"))?;
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(anyhow!("OAuth 端点 URL 包含不允许的成分"));
    }
    if server_is_loopback(server) {
        if origin_string(&url) != origin_string(server) {
            return Err(anyhow!("本机测试 OAuth 端点必须与服务同源"));
        }
    } else if url.scheme() != "https" {
        return Err(anyhow!("远程 OAuth 端点必须使用 HTTPS"));
    }
    Ok(url)
}

fn oauth_http_client(timeout: Duration) -> Result<reqwest::Client> {
    http_client::build_with_proxy(
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none()),
    )
}

async fn fetch_json_bounded(client: &reqwest::Client, url: &Url) -> Result<Value> {
    let mut resp = client
        .get(url.clone())
        .header("Accept", "application/json")
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(anyhow!("HTTP {}", resp.status().as_u16()));
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if buf.len() + chunk.len() > MAX_METADATA_BYTES {
            return Err(anyhow!("OAuth 元数据响应超过大小限制"));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&buf)?)
}

async fn discover_protected_resource(
    client: &reqwest::Client,
    server: &Url,
    challenge: &WwwAuthenticateChallenge,
) -> Option<ProtectedResourceMetadata> {
    let mut candidates: Vec<Url> = Vec::new();
    if let Some(rm) = &challenge.resource_metadata {
        if let Ok(u) = check_endpoint(server, rm) {
            if origin_string(&u) == origin_string(server) {
                candidates.push(u);
            }
        }
    }
    let origin = origin_string(server);
    let path = server.path();
    if !path.is_empty() && path != "/" {
        let p = format!("{origin}/.well-known/oauth-protected-resource{path}");
        if let Ok(u) = Url::parse(&p) {
            candidates.push(u);
        }
    }
    if let Ok(u) = Url::parse(&format!("{origin}/.well-known/oauth-protected-resource")) {
        candidates.push(u);
    }
    for cand in candidates {
        if check_endpoint(server, cand.as_str()).is_err() {
            continue;
        }
        if let Ok(val) = fetch_json_bounded(client, &cand).await {
            if let Ok(meta) = serde_json::from_value::<ProtectedResourceMetadata>(val) {
                return Some(meta);
            }
        }
    }
    None
}

async fn discover_auth_server(
    client: &reqwest::Client,
    server: &Url,
    issuer: &str,
) -> Result<AuthServerMetadata> {
    let issuer_url = check_endpoint(server, issuer)?;
    let issuer_trimmed = issuer_url.as_str().trim_end_matches('/');
    let origin = origin_string(&issuer_url);
    let issuer_path = issuer_url.path().trim_end_matches('/');
    let mut candidates = Vec::new();
    if !issuer_path.is_empty() {
        candidates.push(format!(
            "{origin}/.well-known/oauth-authorization-server{issuer_path}"
        ));
        candidates.push(format!(
            "{origin}/.well-known/openid-configuration{issuer_path}"
        ));
        candidates.push(format!("{issuer_trimmed}/.well-known/openid-configuration"));
    } else {
        candidates.push(format!("{origin}/.well-known/oauth-authorization-server"));
        candidates.push(format!("{origin}/.well-known/openid-configuration"));
    }
    for raw in candidates {
        let Ok(url) = check_endpoint(server, &raw) else {
            continue;
        };
        if let Ok(val) = fetch_json_bounded(client, &url).await {
            if let Ok(meta) = serde_json::from_value::<AuthServerMetadata>(val) {
                // Validate required endpoints.
                let _ = check_endpoint(server, &meta.authorization_endpoint)?;
                let _ = check_endpoint(server, &meta.token_endpoint)?;
                return Ok(meta);
            }
        }
    }
    Err(anyhow!("未能发现该 MCP 服务的 OAuth 授权元数据"))
}

pub async fn probe_oauth_available(server: &Url) -> bool {
    let Ok(client) = oauth_http_client(Duration::from_secs(3)) else {
        return false;
    };
    let empty = WwwAuthenticateChallenge::default();
    if discover_protected_resource(&client, server, &empty)
        .await
        .is_some()
    {
        return true;
    }
    let origin = origin_string(server);
    discover_auth_server(&client, server, &origin)
        .await
        .is_ok()
}

pub fn cancel_active_oauth() {
    ACTIVE_GEN.fetch_add(1, Ordering::SeqCst);
    CANCEL_NOTIFY.notify_waiters();
}

async fn register_dynamic_client(
    client: &reqwest::Client,
    server: &Url,
    registration_endpoint: &str,
    redirect_uri: &str,
) -> Result<(String, Option<String>)> {
    let reg_url = check_endpoint(server, registration_endpoint)?;
    let body = json!({
        "client_name": "Sip",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    });
    let resp = client.post(reg_url).json(&body).send().await?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let txt = resp.text().await.unwrap_or_default();
        return Err(anyhow!(
            "动态注册 OAuth 客户端失败（HTTP {status}）：{}",
            super::truncate_chars(txt.trim(), 120)
        ));
    }
    let val: Value = resp.json().await?;
    let client_id = val
        .get("client_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("OAuth 动态注册未返回 client_id"))?
        .to_string();
    let client_secret = val
        .get("client_secret")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Ok((client_id, client_secret))
}

fn parse_query_params(raw: &str) -> HashMap<String, Vec<String>> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let key = urlencoding::decode(k).map(|s| s.into_owned()).unwrap_or_else(|_| k.to_string());
        let val = urlencoding::decode(v).map(|s| s.into_owned()).unwrap_or_else(|_| v.to_string());
        map.entry(key).or_default().push(val);
    }
    map
}

fn callback_html(ok: bool, message: &str) -> String {
    let color = if ok { "#0f766e" } else { "#b91c1c" };
    let title = if ok { "授权完成" } else { "授权未完成" };
    format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>{title}</title></head>\
         <body style=\"font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#faf9f7;color:#1c1917;display:flex;align-items:center;justify-content:center;min-height:92vh;margin:0;\">\
         <div style=\"max-width:380px;background:#fff;border:1px solid #e7e5e4;border-radius:16px;padding:28px 24px;text-align:center;\">\
         <h1 style=\"font-size:18px;margin:0 0 10px;color:{color};\">{title}</h1>\
         <p style=\"font-size:13px;line-height:1.6;color:#57534e;margin:0;\">{message}</p>\
         </div></body></html>"
    )
}

async fn wait_for_callback(
    listener: TcpListener,
    expected_state: &str,
    my_gen: u64,
) -> Result<String> {
    let deadline = tokio::time::Instant::now() + OAUTH_TIMEOUT;
    loop {
        if ACTIVE_GEN.load(Ordering::SeqCst) != my_gen {
            return Err(anyhow!("已取消 OAuth 授权"));
        }
        let accept_fut = listener.accept();
        let sleep_fut = tokio::time::sleep_until(deadline);
        let cancel_fut = CANCEL_NOTIFY.notified();
        let (mut socket, _) = tokio::select! {
            res = accept_fut => res?,
            _ = cancel_fut => {
                if ACTIVE_GEN.load(Ordering::SeqCst) != my_gen {
                    return Err(anyhow!("已取消 OAuth 授权"));
                }
                continue;
            }
            _ = sleep_fut => return Err(anyhow!("等待浏览器授权超时，请重试")),
        };
        let mut buf = [0u8; 8192];
        let n = match tokio::time::timeout(Duration::from_secs(5), socket.read(&mut buf)).await {
            Ok(Ok(n)) if n > 0 => n,
            _ => continue,
        };
        let req = String::from_utf8_lossy(&buf[..n]);
        let first_line = req.lines().next().unwrap_or("");
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("");
        let target = parts.next().unwrap_or("");
        if method != "GET" || !target.starts_with("/callback") {
            let _ = socket
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            continue;
        }
        let query = target.split_once('?').map(|x| x.1).unwrap_or("");
        let params = parse_query_params(query);
        let state_ok = params
            .get("state")
            .is_some_and(|vals| vals.len() == 1 && vals[0] == expected_state);
        if !state_ok {
            let body = callback_html(false, "安全校验失败（state 不匹配），请回到 Sip 重新发起授权。");
            let resp = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = socket.write_all(resp.as_bytes()).await;
            continue;
        }
        if let Some(err) = params.get("error").and_then(|v| v.first()) {
            let desc = params
                .get("error_description")
                .and_then(|v| v.first())
                .map(String::as_str)
                .unwrap_or(err.as_str());
            let body = callback_html(false, "你已取消或拒绝授权，可关闭此页面并返回 Sip。");
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = socket.write_all(resp.as_bytes()).await;
            return Err(anyhow!("OAuth 授权失败：{desc}"));
        }
        let code = params
            .get("code")
            .and_then(|vals| (vals.len() == 1).then(|| vals[0].clone()))
            .filter(|s| !s.is_empty());
        if let Some(code) = code {
            let body = callback_html(true, "已成功连接到 Sip，可以关闭此页面并返回应用。");
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = socket.write_all(resp.as_bytes()).await;
            return Ok(code);
        }
        let body = callback_html(false, "回调中缺少授权码，请回到 Sip 重试。");
        let resp = format!(
            "HTTP/1.1 400 Bad Request\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = socket.write_all(resp.as_bytes()).await;
    }
}

fn default_resource_url(server: &Url) -> String {
    let mut u = server.clone();
    u.set_query(None);
    u.set_fragment(None);
    u.to_string()
}

pub async fn start_oauth_flow(
    state: &SipState,
    server: &ExternalMcpServer,
    challenge_hint: Option<WwwAuthenticateChallenge>,
) -> Result<McpOAuthGrant> {
    let server_url = Url::parse(&server.url)?;
    let client = oauth_http_client(Duration::from_secs(15))?;
    let challenge = match challenge_hint {
        Some(c) => c,
        None => super::transport::probe_www_authenticate(&server_url).await,
    };

    let prm = discover_protected_resource(&client, &server_url, &challenge).await;
    let resource = prm
        .as_ref()
        .and_then(|m| m.resource.as_deref())
        .filter(|s| check_endpoint(&server_url, s).is_ok())
        .map(str::to_string)
        .unwrap_or_else(|| default_resource_url(&server_url));
    let issuer = prm
        .as_ref()
        .and_then(|m| m.authorization_servers.first())
        .cloned()
        .unwrap_or_else(|| origin_string(&server_url));
    let meta = discover_auth_server(&client, &server_url, &issuer).await?;

    let scope = challenge.scope.clone().or_else(|| {
        prm.as_ref()
            .filter(|m| !m.scopes_supported.is_empty())
            .map(|m| m.scopes_supported.join(" "))
    });

    // Cancel any previous in-flight OAuth flow before opening a new one.
    let my_gen = ACTIVE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    CANCEL_NOTIFY.notify_waiters();

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");

    let (client_id, client_secret) = if let Some(cid) = server
        .oauth_client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        (cid.to_string(), None)
    } else if let Some(reg_ep) = meta.registration_endpoint.as_deref() {
        register_dynamic_client(&client, &server_url, reg_ep, &redirect_uri).await?
    } else {
        return Err(anyhow!(
            "该服务不支持免注册动态 OAuth 客户端，请在「高级选项」填写 OAuth Client ID 或直接填入 Bearer Token"
        ));
    };

    let oauth_state = subcast_core::oauth::random_base64url(32)?;
    let verifier = subcast_core::oauth::random_base64url(32)?;
    let challenge_s256 = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));

    let mut auth_url = check_endpoint(&server_url, &meta.authorization_endpoint)?;
    {
        let mut pairs = auth_url.query_pairs_mut();
        pairs.append_pair("response_type", "code");
        pairs.append_pair("client_id", &client_id);
        pairs.append_pair("redirect_uri", &redirect_uri);
        pairs.append_pair("code_challenge", &challenge_s256);
        pairs.append_pair("code_challenge_method", "S256");
        pairs.append_pair("state", &oauth_state);
        pairs.append_pair("resource", &resource);
        if let Some(ref sc) = scope {
            pairs.append_pair("scope", sc);
        }
    }

    open_browser(auth_url.as_str())?;
    let code = wait_for_callback(listener, &oauth_state, my_gen).await?;

    let token_url = check_endpoint(&server_url, &meta.token_endpoint)?;
    let mut form = vec![
        ("grant_type", "authorization_code".to_string()),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("client_id", client_id.clone()),
        ("code_verifier", verifier),
        ("resource", resource.clone()),
    ];
    if let Some(ref cs) = client_secret {
        form.push(("client_secret", cs.clone()));
    }
    let resp = client.post(token_url).form(&form).send().await?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let txt = resp.text().await.unwrap_or_default();
        return Err(anyhow!(
            "换取 OAuth 令牌失败（HTTP {status}）：{}",
            super::truncate_chars(txt.trim(), 120)
        ));
    }
    let tok: TokenResponse = resp.json().await?;
    if let Some(ref tt) = tok.token_type {
        if !tt.eq_ignore_ascii_case("bearer") {
            return Err(anyhow!("不支持的 OAuth 令牌类型：{tt}"));
        }
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    let expires_at_ms = tok
        .expires_in
        .filter(|v| *v > 0)
        .map(|sec| now_ms + sec * 1000)
        .unwrap_or(0);

    let grant = McpOAuthGrant {
        client_id,
        client_secret,
        access_token: tok.access_token,
        refresh_token: tok.refresh_token,
        expires_at_ms,
        issuer: meta.issuer,
        token_endpoint: meta.token_endpoint,
        resource,
        scope: tok.scope.or(scope),
        needs_relogin: false,
    };
    save_grant(state, &server.id, &grant)?;
    Ok(grant)
}

fn lock_for_server(server_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = REFRESH_LOCKS.lock();
    Arc::clone(
        map.entry(server_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

fn is_permanent_refresh_error(status: u16, body: &str) -> bool {
    if matches!(status, 400 | 401 | 403) {
        if body.contains("invalid_grant")
            || body.contains("invalid_client")
            || body.contains("unauthorized_client")
            || status == 401
        {
            return true;
        }
    }
    false
}

async fn refresh_grant_locked(
    state: &SipState,
    server: &ExternalMcpServer,
    force: bool,
) -> Result<Option<String>> {
    let Some(mut grant) = load_grant(state, &server.id) else {
        return Ok(None);
    };
    if grant.needs_relogin {
        return Err(anyhow!("OAuth 授权已失效，请重新授权"));
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    let needs_refresh =
        force || (grant.expires_at_ms > 0 && now_ms + REFRESH_SKEW_MS >= grant.expires_at_ms);
    if !needs_refresh {
        return Ok(Some(grant.access_token));
    }
    let Some(refresh_token) = grant.refresh_token.clone().filter(|s| !s.is_empty()) else {
        if force {
            grant.needs_relogin = true;
            let _ = save_grant(state, &server.id, &grant);
            return Err(anyhow!("OAuth 授权已过期，请重新授权"));
        }
        return Ok(Some(grant.access_token));
    };

    let server_url = Url::parse(&server.url)?;
    let token_url = check_endpoint(&server_url, &grant.token_endpoint)?;
    let client = oauth_http_client(Duration::from_secs(15))?;
    let mut form = vec![
        ("grant_type", "refresh_token".to_string()),
        ("refresh_token", refresh_token),
        ("client_id", grant.client_id.clone()),
        ("resource", grant.resource.clone()),
    ];
    if let Some(ref cs) = grant.client_secret {
        form.push(("client_secret", cs.clone()));
    }
    let resp = match client.post(token_url).form(&form).send().await {
        Ok(r) => r,
        Err(e) => return Err(anyhow!("刷新 OAuth 令牌失败：{e}")),
    };
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        if is_permanent_refresh_error(status, &body) {
            grant.needs_relogin = true;
            let _ = save_grant(state, &server.id, &grant);
            return Err(anyhow!("OAuth 授权已失效，请重新授权"));
        }
        return Err(anyhow!("刷新 OAuth 令牌失败（HTTP {status}）"));
    }
    let tok: TokenResponse = resp.json().await?;
    grant.access_token = tok.access_token.clone();
    if let Some(rt) = tok.refresh_token.filter(|s| !s.is_empty()) {
        grant.refresh_token = Some(rt);
    }
    grant.expires_at_ms = tok
        .expires_in
        .filter(|v| *v > 0)
        .map(|sec| chrono::Utc::now().timestamp_millis() + sec * 1000)
        .unwrap_or(0);
    grant.needs_relogin = false;
    save_grant(state, &server.id, &grant)?;
    Ok(Some(tok.access_token))
}

pub async fn ensure_valid_token(
    state: &SipState,
    server: &ExternalMcpServer,
) -> Result<Option<String>> {
    let lock = lock_for_server(&server.id);
    let _guard = lock.lock().await;
    refresh_grant_locked(state, server, false).await
}

pub async fn force_refresh_on_401(
    state: &SipState,
    server: &ExternalMcpServer,
) -> Result<Option<String>> {
    let lock = lock_for_server(&server.id);
    let _guard = lock.lock().await;
    refresh_grant_locked(state, server, true).await
}
