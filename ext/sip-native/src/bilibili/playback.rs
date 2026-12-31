//! [INPUT]: bilibili.rs 登记播放请求。book_server 限定镜像来源。
//! [OUTPUT]: register 与 lookup 按原地址索引。Entry::send 合并续签并重试一次。
//! [POS]: 仅续签渐进式 MP4。播放器始终使用同一回环地址。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{bili_wbi_get, build_ordered_cdn_candidates, collect_durl_urls, probe_bili_media_url};
use crate::book_server::allowed_proxy_referer;
use parking_lot::Mutex;
use reqwest::{RequestBuilder, Response, Url};
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub(super) const PLAY_URL: &str = "https://api.bilibili.com/x/player/wbi/playurl";
const COOLDOWN: Duration = Duration::from_secs(30);
const MAX_STREAMS: usize = 64;

// Only native resolutions can register a stream. Never derive WBI requests from
// a loopback caller's filename or query parameters.
static STREAMS: Mutex<VecDeque<Arc<Entry>>> = Mutex::new(VecDeque::new());

pub(super) struct Track {
    params: Vec<(&'static str, String)>,
    quality: Option<u64>,
    size: Option<u64>,
}

impl Track {
    pub(super) fn new(params: Vec<(&'static str, String)>, data: &Value) -> Self {
        Self {
            params,
            quality: data["quality"].as_u64(),
            size: data["durl"][0]["size"].as_u64(),
        }
    }

    fn candidates(&self, original: &Url, data: &Value) -> Vec<String> {
        let segment = &data["durl"][0];
        // Byte offsets are only meaningful within the same representation.
        if self.quality != data["quality"].as_u64() || self.size != segment["size"].as_u64() {
            return Vec::new();
        }
        build_ordered_cdn_candidates(&collect_durl_urls(segment))
            .into_iter()
            .filter(|url| {
                allowed_proxy_referer(url) == Some(super::BILI_REFERER)
                    && Url::parse(url).is_ok_and(|u| u.path() == original.path())
            })
            .collect()
    }

    async fn refresh(&self, original: &str, rejected: &str) -> Option<String> {
        let original = Url::parse(original).ok()?;
        let response = bili_wbi_get(PLAY_URL, &self.params).await.ok()?;
        if response["code"].as_i64() != Some(0) {
            return None;
        }
        for url in self
            .candidates(&original, &response["data"])
            .into_iter()
            .take(5)
        {
            if url != rejected && probe_bili_media_url(&url).await {
                return Some(url);
            }
        }
        None
    }
}

struct State {
    url: String,
    last_attempt: Option<Instant>,
}

pub(crate) struct Entry {
    original: String,
    track: Track,
    state: tokio::sync::Mutex<State>,
}

pub(super) fn register(url: &str, track: Track) {
    let mut streams = STREAMS.lock();
    if streams.iter().any(|entry| entry.original == url) {
        return;
    }
    if streams.len() == MAX_STREAMS {
        streams.pop_front();
    }
    streams.push_back(Arc::new(Entry {
        original: url.to_owned(),
        track,
        state: tokio::sync::Mutex::new(State {
            url: url.to_owned(),
            last_attempt: None,
        }),
    }));
}

pub(crate) fn lookup(url: &str) -> Option<Arc<Entry>> {
    let mut streams = STREAMS.lock();
    let index = streams.iter().position(|entry| entry.original == url)?;
    let entry = streams.remove(index)?;
    streams.push_back(entry.clone());
    Some(entry)
}

impl Entry {
    pub(crate) async fn send(
        &self,
        request: impl Fn(&str) -> RequestBuilder,
    ) -> reqwest::Result<Response> {
        self.send_with(request, async |rejected| {
            self.track.refresh(&self.original, rejected).await
        })
        .await
    }

    async fn send_with(
        &self,
        request: impl Fn(&str) -> RequestBuilder,
        refresh: impl AsyncFnOnce(&str) -> Option<String>,
    ) -> reqwest::Result<Response> {
        let url = self.state.lock().await.url.clone();
        let response = request(&url).send().await?;
        let status = response.status().as_u16();
        if !matches!(status, 401 | 403 | 410) {
            return Ok(response);
        }

        // Serialize only renewal. Late failures for an old URL reuse the winner.
        let mut state = self.state.lock().await;
        if state.url == url {
            if state.last_attempt.is_some_and(|at| at.elapsed() < COOLDOWN) {
                return Ok(response);
            }
            let fresh = tokio::time::timeout(Duration::from_secs(20), refresh(&url)).await;
            state.last_attempt = Some(Instant::now());
            let Ok(Some(fresh)) = fresh else {
                eprintln!("[media-proxy] Bilibili HTTP {status}, refresh failed");
                return Ok(response);
            };
            state.url = fresh;
            eprintln!("[media-proxy] Bilibili HTTP {status}, refreshed");
        }
        let retry = request(&state.url);
        drop(state);
        drop(response);
        retry.send().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    #[test]
    fn only_same_representation_on_allowed_mirrors() {
        let original = Url::parse("https://a.bilivideo.com/movie.mp4?old").unwrap();
        let mirror = "https://b.bilivideo.com/movie.mp4?new";
        let mut data = json!({"quality": 64, "durl": [{"size": 100, "url": mirror,
            "backup_url": ["https://b.bilivideo.com/other.mp4", "https://example.org/movie.mp4"]}]});
        let track = Track::new(vec![], &data);
        assert_eq!(track.candidates(&original, &data), [mirror]);
        data["quality"] = json!(32);
        assert!(track.candidates(&original, &data).is_empty());
        data["quality"] = json!(64);
        data["durl"][0]["size"] = json!(99);
        assert!(track.candidates(&original, &data).is_empty());
    }

    async fn fixture() -> (TcpListener, Arc<Entry>, reqwest::Client) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/movie?old", listener.local_addr().unwrap());
        register(&url, Track::new(vec![], &Value::Null));
        let entry = lookup(&url).unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        (listener, entry, client)
    }

    async fn reply(listener: &TcpListener, expected: &str, status: u16) {
        let (socket, _) = listener.accept().await.unwrap();
        let mut stream = BufReader::new(socket);
        let mut line = String::new();
        stream.read_line(&mut line).await.unwrap();
        assert!(line.starts_with(expected), "{line}");
        let mut range = false;
        loop {
            line.clear();
            assert!(stream.read_line(&mut line).await.unwrap() > 0);
            if line == "\r\n" {
                break;
            }
            range |= line.trim().eq_ignore_ascii_case("range: bytes=827260928-");
        }
        if expected.starts_with("GET") {
            assert!(range);
        }
        let payload = if status == 206 {
            "Content-Range: bytes 827260928-827260929/827260930\r\nContent-Length: 2\r\n\r\nok"
        } else {
            "Content-Length: 0\r\n\r\n"
        };
        stream
            .write_all(
                format!("HTTP/1.1 {status} Test\r\nConnection: close\r\n{payload}").as_bytes(),
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn concurrent_ranges_share_refresh_and_later_head_uses_new_url() {
        let (listener, entry, client) = fixture().await;
        let attempts = AtomicUsize::new(0);
        let get = |url: &str| client.get(url).header("Range", "bytes=827260928-");
        let renew = async |url: &str| {
            attempts.fetch_add(1, Ordering::SeqCst);
            Some(url.replace("?old", "?new"))
        };
        let server = async {
            reply(&listener, "GET /movie?old", 403).await;
            reply(&listener, "GET /movie?old", 410).await;
            reply(&listener, "GET /movie?new", 206).await;
            reply(&listener, "GET /movie?new", 206).await;
            reply(&listener, "HEAD /movie?new", 200).await;
        };
        let player = async {
            let (a, b) = tokio::join!(entry.send_with(get, renew), entry.send_with(get, renew));
            for response in [a.unwrap(), b.unwrap()] {
                assert_eq!(response.status(), 206);
                assert_eq!(
                    response.headers()["content-range"],
                    "bytes 827260928-827260929/827260930"
                );
                assert_eq!(response.text().await.unwrap(), "ok");
            }
            assert_eq!(
                entry.send(|url| client.head(url)).await.unwrap().status(),
                200
            );
            assert_eq!(attempts.load(Ordering::SeqCst), 1);
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(server, player);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn failed_refresh_and_rejected_retry_are_rate_limited() {
        let (listener, entry, client) = fixture().await;
        let get = |url: &str| client.get(url).header("Range", "bytes=827260928-");
        let server = async {
            for status in [500, 401, 401, 403] {
                reply(&listener, "GET /movie?old", status).await;
            }
            reply(&listener, "GET /movie?new", 410).await;
            reply(&listener, "GET /movie?new", 403).await;
        };
        let player = async {
            let unexpected = async |_: &str| panic!("unexpected refresh");
            assert_eq!(
                entry.send_with(get, unexpected).await.unwrap().status(),
                500
            );
            assert_eq!(
                entry.send_with(get, async |_| None).await.unwrap().status(),
                401
            );
            assert_eq!(
                entry.send_with(get, unexpected).await.unwrap().status(),
                401
            );
            entry.state.lock().await.last_attempt = Some(Instant::now() - COOLDOWN);
            let renew = async |url: &str| Some(url.replace("?old", "?new"));
            assert_eq!(entry.send_with(get, renew).await.unwrap().status(), 410);
            assert_eq!(
                entry.send_with(get, unexpected).await.unwrap().status(),
                403
            );
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(server, player);
        })
        .await
        .unwrap();
    }
}
