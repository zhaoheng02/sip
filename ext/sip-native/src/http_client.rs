/**
 * [INPUT]: depends on subcast_core::net::{effective_proxy, refresh_system_proxy}, reqwest::ClientBuilder, parking_lot::RwLock
 * [OUTPUT]: exports client(), stream_client(), direct_client(), build_with_proxy(), invalidate(), proxy/retryable/feed error helpers, and SOCKS/NoProxy helpers
 * [POS]: Dynamic proxy-aware HTTP client hub for ext/sip-native so OS/app proxy switches take effect within 5s across RSS, Social, WebDAV, BookMeta, and Cards
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use anyhow::Result;
use once_cell::sync::Lazy;
use parking_lot::RwLock;
use std::time::{Duration, Instant};

const CACHE_TTL: Duration = Duration::from_secs(5);
const SIP_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Sip/0.1 Chrome/131.0.0.0 Safari/537.36";

struct CachedClient {
    proxy_key: String,
    checked_at: Option<Instant>,
    client: Option<reqwest::Client>,
    stream_client: Option<reqwest::Client>,
}

static STATE: Lazy<RwLock<CachedClient>> = Lazy::new(|| {
    RwLock::new(CachedClient {
        proxy_key: String::new(),
        checked_at: None,
        client: None,
        stream_client: None,
    })
});

static FALLBACK_DIRECT: Lazy<reqwest::Client> = Lazy::new(|| {
    base_builder()
        .no_proxy()
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

static FALLBACK_STREAM_DIRECT: Lazy<reqwest::Client> = Lazy::new(|| {
    stream_base_builder()
        .no_proxy()
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

fn base_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .user_agent(SIP_UA)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(18))
        .timeout(Duration::from_secs(24))
        .pool_idle_timeout(Duration::from_secs(15))
        .tcp_keepalive(Duration::from_secs(30))
        .gzip(true)
        .brotli(true)
}

/// Streaming client builder for media proxy / long audio-video transfers:
/// no overall request timeout (which would cut off long Range streams at 24s),
/// and no transparent gzip/brotli decoding so byte-range lengths stay exact.
fn stream_base_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .user_agent(SIP_UA)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .pool_idle_timeout(Duration::from_secs(30))
        .tcp_keepalive(Duration::from_secs(30))
        .no_gzip()
        .no_brotli()
        .no_deflate()
}

/// Rewrites `socks5://` and `socks4://` to remote-DNS variants so reqwest resolves hostnames on the proxy side.
pub fn for_reqwest_proxy(url: &str) -> String {
    let trimmed = url.trim();
    if let Some((scheme, rest)) = trimmed.split_once("://") {
        if scheme.eq_ignore_ascii_case("socks5") {
            return format!("socks5h://{rest}");
        }
        if scheme.eq_ignore_ascii_case("socks4") {
            return format!("socks4a://{rest}");
        }
    }
    trimmed.to_string()
}

fn no_proxy_rules() -> Option<reqwest::NoProxy> {
    let mut items = vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "::1".to_string(),
    ];
    for key in ["NO_PROXY", "no_proxy"] {
        if let Ok(raw) = std::env::var(key) {
            for part in raw.split(',') {
                let p = part.trim();
                if !p.is_empty() && !items.iter().any(|x| x == p) {
                    items.push(p.to_string());
                }
            }
        }
    }
    reqwest::NoProxy::from_string(&items.join(","))
}

/// Applies the active explicit or OS system proxy (from `subcast_core::net::effective_proxy`) onto `builder`.
pub fn apply_proxy(mut builder: reqwest::ClientBuilder, proxy_url: &str) -> reqwest::ClientBuilder {
    builder = builder.no_proxy();
    let trimmed = proxy_url.trim();
    if !trimmed.is_empty() {
        let target = for_reqwest_proxy(trimmed);
        if let Ok(p) = reqwest::Proxy::all(&target) {
            builder = builder.proxy(p.no_proxy(no_proxy_rules()));
        }
    }
    builder
}

/// Builds a custom `reqwest::Client` using the currently active proxy configuration.
pub fn build_with_proxy(builder: reqwest::ClientBuilder) -> Result<reqwest::Client> {
    let proxy_url = subcast_core::net::effective_proxy();
    Ok(apply_proxy(builder, &proxy_url).build()?)
}

/// Returns the shared proxy-aware `reqwest::Client`, refreshing when TTL expires or proxy changes.
pub fn client() -> reqwest::Client {
    {
        let st = STATE.read();
        if let (Some(at), Some(c)) = (st.checked_at, &st.client) {
            if at.elapsed() < CACHE_TTL {
                return c.clone();
            }
        }
    }

    let proxy_url = subcast_core::net::effective_proxy();
    let now = Instant::now();
    {
        let st = STATE.read();
        if st.proxy_key == proxy_url {
            if let Some(c) = st.client.clone() {
                drop(st);
                let mut w = STATE.write();
                if w.proxy_key == proxy_url {
                    w.checked_at = Some(now);
                    if let Some(existing) = &w.client {
                        return existing.clone();
                    }
                }
                return c;
            }
        }
    }

    let built = apply_proxy(base_builder(), &proxy_url)
        .build()
        .unwrap_or_else(|_| FALLBACK_DIRECT.clone());
    let mut w = STATE.write();
    if w.proxy_key != proxy_url {
        w.stream_client = None;
    }
    w.proxy_key = proxy_url;
    w.checked_at = Some(now);
    w.client = Some(built.clone());
    built
}

/// Returns a proxy-aware `reqwest::Client` tuned for long-lived media streaming (no total timeout).
pub fn stream_client() -> reqwest::Client {
    {
        let st = STATE.read();
        if let (Some(at), Some(c)) = (st.checked_at, &st.stream_client) {
            if at.elapsed() < CACHE_TTL {
                return c.clone();
            }
        }
    }

    let proxy_url = subcast_core::net::effective_proxy();
    let now = Instant::now();
    {
        let st = STATE.read();
        if st.proxy_key == proxy_url {
            if let Some(c) = st.stream_client.clone() {
                drop(st);
                let mut w = STATE.write();
                if w.proxy_key == proxy_url {
                    w.checked_at = Some(now);
                    if let Some(existing) = &w.stream_client {
                        return existing.clone();
                    }
                }
                return c;
            }
        }
    }

    let built = apply_proxy(stream_base_builder(), &proxy_url)
        .build()
        .unwrap_or_else(|_| FALLBACK_STREAM_DIRECT.clone());
    let mut w = STATE.write();
    if w.proxy_key != proxy_url {
        w.client = None;
    }
    w.proxy_key = proxy_url;
    w.checked_at = Some(now);
    w.stream_client = Some(built.clone());
    built
}

/// Returns a direct (no-proxy) `reqwest::Client` for proxy-refused fallback recovery.
pub fn direct_client() -> reqwest::Client {
    FALLBACK_DIRECT.clone()
}

fn error_chain_text(err: &reqwest::Error) -> String {
    let mut cause: &dyn std::error::Error = err;
    let mut text = err.to_string().to_lowercase();
    while let Some(next) = cause.source() {
        text.push(' ');
        text.push_str(&next.to_string().to_lowercase());
        cause = next;
    }
    text
}

pub fn is_proxy_refused(err: &reqwest::Error) -> bool {
    let text = error_chain_text(err);
    text.contains("refused")
        || text.contains("os error 61")
        || text.contains("os error 111")
        || text.contains("os error 10061")
}

pub fn is_retryable_error(err: &reqwest::Error) -> bool {
    let text = error_chain_text(err);
    err.is_timeout()
        || text.contains("reset")
        || text.contains("broken pipe")
        || text.contains("unexpected eof")
        || text.contains("connection closed")
        || text.contains("incomplete message")
        || text.contains("incompletemessage")
}

fn classify_feed_error_parts(is_timeout: bool, is_connect: bool, text: &str) -> String {
    if is_timeout {
        return "连接订阅源超时，请检查网络或代理后重试".to_string();
    }
    let low = text.to_lowercase();
    if low.contains("tls")
        || low.contains("ssl")
        || low.contains("certificate")
        || low.contains("handshake")
        || low.contains("unknownissuer")
    {
        return "订阅源安全连接验证失败，请稍后重试".to_string();
    }
    if low.contains("dns") || low.contains("failed to lookup") || low.contains("nodename") {
        return "无法解析订阅源域名，请检查网络".to_string();
    }
    if is_connect {
        return "无法连接订阅源，请检查网络或代理后重试".to_string();
    }
    "无法读取订阅源，请稍后再试".to_string()
}

/// Maps a `reqwest::Error` from a feed fetch to a concise Chinese message without echoing URLs.
pub fn classify_feed_error(err: &reqwest::Error) -> String {
    let text = error_chain_text(err);
    classify_feed_error_parts(err.is_timeout(), err.is_connect(), &text)
}

/// Clears the cached client so the next request immediately picks up updated proxy settings.
pub fn invalidate() {
    subcast_core::net::refresh_system_proxy();
    let mut w = STATE.write();
    w.checked_at = None;
    w.client = None;
    w.stream_client = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_socks_schemes_for_remote_dns() {
        assert_eq!(for_reqwest_proxy("socks5://127.0.0.1:1080"), "socks5h://127.0.0.1:1080");
        assert_eq!(for_reqwest_proxy("SOCKS5://127.0.0.1:1080"), "socks5h://127.0.0.1:1080");
        assert_eq!(for_reqwest_proxy("socks4://127.0.0.1:1080"), "socks4a://127.0.0.1:1080");
        assert_eq!(for_reqwest_proxy("http://127.0.0.1:7897"), "http://127.0.0.1:7897");
    }

    #[test]
    fn invalidation_clears_cached_client() {
        let _ = client();
        let _ = stream_client();
        assert!(STATE.read().client.is_some());
        assert!(STATE.read().stream_client.is_some());
        invalidate();
        assert!(STATE.read().client.is_none());
        assert!(STATE.read().stream_client.is_none());
        let _ = client();
        let _ = stream_client();
        assert!(STATE.read().client.is_some());
        assert!(STATE.read().stream_client.is_some());
    }

    #[test]
    fn direct_client_and_feed_error_classifiers_work() {
        let _ = direct_client();
        assert_eq!(
            classify_feed_error_parts(true, false, "operation timed out"),
            "连接订阅源超时，请检查网络或代理后重试"
        );
        assert_eq!(
            classify_feed_error_parts(false, false, "invalid peer certificate: UnknownIssuer"),
            "订阅源安全连接验证失败，请稍后重试"
        );
        assert_eq!(
            classify_feed_error_parts(false, false, "failed to lookup address information"),
            "无法解析订阅源域名，请检查网络"
        );
        assert_eq!(
            classify_feed_error_parts(false, true, "connection refused"),
            "无法连接订阅源，请检查网络或代理后重试"
        );
        assert_eq!(
            classify_feed_error_parts(false, false, "other"),
            "无法读取订阅源，请稍后再试"
        );
    }
}
