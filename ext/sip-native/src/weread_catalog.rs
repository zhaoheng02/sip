//! [INPUT]: 匿名公开微信读书榜单分类或检索关键词。
//! [OUTPUT]: /books/discovery/weread-catalog 路由返回统一书籍列表（含封面 HTTPS 归一化、推荐值、在读人数与分页）并带 5 分钟内存缓存。
//! [POS]: 仅访问免登录公开接口，不携带任何账号凭据或 cookie；供桌面端「发现图书」浏览并跳转跨库搜索。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use anyhow::{anyhow, bail, ensure, Result};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use reqwest::{redirect::Policy, Url};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

const MAX_BODY: usize = 2 << 20;
const TTL: Duration = Duration::from_secs(300);
const MAX_CACHE: usize = 48;
const MOBILE_UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

static CACHE: Lazy<Mutex<HashMap<String, (Instant, Value)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn field_str<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

fn trim_chars(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        trimmed.chars().take(max_chars).collect()
    }
}

fn allowed_category(cat: &str) -> bool {
    matches!(
        cat,
        "all"
            | "rising"
            | "newbook"
            | "hot_search"
            | "newrating_publish"
            | "newrating_potential_publish"
    )
}

fn normalize_cover(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let upgraded = if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        trimmed.to_string()
    };
    let Ok(url) = Url::parse(&upgraded) else {
        return String::new();
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return String::new();
    }
    let Some(host) = url.host_str() else {
        return String::new();
    };
    let host = host.to_ascii_lowercase();
    if host == "weread.qq.com"
        || host.ends_with(".weread.qq.com")
        || host.ends_with(".myqcloud.com")
    {
        url.into()
    } else {
        String::new()
    }
}

fn parse_response(raw: &Value, offset: usize) -> Value {
    let books = raw["books"].as_array().cloned().unwrap_or_default();
    let count = books.len();
    let items: Vec<Value> = books
        .into_iter()
        .filter_map(|entry| {
            let info = entry.get("bookInfo").unwrap_or(&entry);
            let id = field_str(info, "bookId");
            let title = field_str(info, "title");
            if id.is_empty() || title.is_empty() {
                return None;
            }
            Some(json!({
                "id": id,
                "title": trim_chars(title, 200),
                "author": trim_chars(field_str(info, "author"), 120),
                "cover": normalize_cover(field_str(info, "cover")),
                "intro": trim_chars(field_str(info, "intro"), 500),
                "category": trim_chars(field_str(info, "category"), 80),
                "rating": info["newRating"].as_u64().unwrap_or(0),
                "readingCount": entry["readingCount"].as_u64().unwrap_or(0),
                "publisher": trim_chars(field_str(info, "publisher"), 120),
                "rank": entry["searchIdx"].as_u64().unwrap_or(0),
            }))
        })
        .collect();
    let has_more =
        raw["hasMore"].as_u64().unwrap_or(0) == 1 || raw["hasMore"].as_bool().unwrap_or(false);
    let total = raw["totalCount"].as_u64().unwrap_or(0);
    json!({
        "items": items,
        "hasMore": has_more && count > 0,
        "nextOffset": offset.saturating_add(count),
        "total": total,
    })
}

fn cache_get(key: &str) -> Option<Value> {
    let guard = CACHE.lock();
    let (at, val) = guard.get(key)?;
    (at.elapsed() < TTL).then(|| val.clone())
}

fn cache_put(key: String, value: Value) {
    let mut guard = CACHE.lock();
    if guard.len() >= MAX_CACHE {
        guard.retain(|_, (at, _)| at.elapsed() < TTL);
        if guard.len() >= MAX_CACHE {
            if let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest);
            }
        }
    }
    guard.insert(key, (Instant::now(), value));
}

fn build_request_spec(body: &Value) -> Result<(String, Url, usize)> {
    match field_str(body, "action") {
        "list" => {
            let category = field_str(body, "category");
            ensure!(allowed_category(category), "不支持的榜单分类");
            let offset = body["offset"].as_u64().unwrap_or(0).min(200) as usize;
            let url = Url::parse(&format!(
                "https://weread.qq.com/web/bookListInCategory/{category}?maxIndex={offset}&rank=1"
            ))?;
            Ok((format!("list:{category}:{offset}"), url, offset))
        }
        "search" => {
            let query = field_str(body, "query");
            let len = query.chars().count();
            ensure!((1..=80).contains(&len), "请输入 1 到 80 个字的关键词");
            let offset = body["offset"].as_u64().unwrap_or(0).min(100) as usize;
            let mut url = Url::parse("https://weread.qq.com/web/search/global")?;
            url.query_pairs_mut()
                .append_pair("keyword", query)
                .append_pair("maxIdx", &offset.to_string())
                .append_pair("count", "20");
            Ok((format!("search:{query}:{offset}"), url, offset))
        }
        _ => bail!("未知微信读书目录操作"),
    }
}

async fn fetch_json(url: Url) -> Result<Value> {
    let builder = reqwest::Client::builder()
        .user_agent(MOBILE_UA)
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(15))
        .referer(false)
        .redirect(Policy::none())
        .gzip(true)
        .brotli(true);
    let client = crate::http_client::build_with_proxy(builder)
        .map_err(|_| anyhow!("网络服务暂不可用"))?;
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|_| anyhow!("微信读书暂时无法访问，请检查网络后重试"))?;
    ensure!(resp.status().is_success(), "微信读书返回异常状态");
    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| anyhow!("微信读书暂时无法访问，请检查网络后重试"))?
    {
        ensure!(bytes.len().saturating_add(chunk.len()) <= MAX_BODY, "响应体超过限制");
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| anyhow!("微信读书数据格式异常"))
}

pub async fn request(body: &Value) -> Result<Value> {
    let (cache_key, url, offset) = build_request_spec(body)?;
    if let Some(hit) = cache_get(&cache_key) {
        return Ok(hit);
    }
    let raw = fetch_json(url).await?;
    let parsed = parse_response(&raw, offset);
    cache_put(cache_key, parsed.clone());
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_category_and_query() {
        assert!(build_request_spec(&json!({"action":"list","category":"../evil"})).is_err());
        assert!(build_request_spec(&json!({"action":"search","query":""})).is_err());
        assert!(build_request_spec(&json!({"action":"search","query":"字".repeat(81)})).is_err());
        assert!(build_request_spec(&json!({"action":"unknown"})).is_err());

        let (key, url, offset) =
            build_request_spec(&json!({"action":"list","category":"rising","offset":999})).unwrap();
        assert_eq!(key, "list:rising:200");
        assert_eq!(offset, 200);
        assert_eq!(
            url.as_str(),
            "https://weread.qq.com/web/bookListInCategory/rising?maxIndex=200&rank=1"
        );
    }

    #[test]
    fn parses_synthetic_weread_payload() {
        let raw = json!({
            "hasMore": 1,
            "totalCount": 40,
            "books": [
                {
                    "readingCount": 1234,
                    "searchIdx": 1,
                    "bookInfo": {
                        "bookId": "330001",
                        "title": "三体全集（全三册）",
                        "author": "刘慈欣",
                        "cover": "http://cdn.weread.qq.com/cover/a.jpg",
                        "intro": "科幻巨著",
                        "category": "文学-科幻",
                        "newRating": 930,
                        "publisher": "重庆出版社"
                    }
                },
                {
                    "readingCount": 10,
                    "bookInfo": {
                        "bookId": "330002",
                        "title": "无效封面",
                        "cover": "https://evil.example/c.jpg"
                    }
                },
                {
                    "bookInfo": {
                        "bookId": "330003",
                        "title": "含凭据封面",
                        "cover": "https://user:pass@cdn.weread.qq.com/cover/b.jpg"
                    }
                },
                { "bookInfo": { "title": "缺编号跳过" } }
            ]
        });
        let parsed = parse_response(&raw, 20);
        assert_eq!(parsed["hasMore"], true);
        assert_eq!(parsed["nextOffset"], 24);
        assert_eq!(parsed["total"], 40);
        let items = parsed["items"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["cover"], "https://cdn.weread.qq.com/cover/a.jpg");
        assert_eq!(items[0]["rating"], 930);
        assert_eq!(items[0]["readingCount"], 1234);
        assert_eq!(items[1]["cover"], "");
        assert_eq!(items[2]["cover"], "");
    }
}
