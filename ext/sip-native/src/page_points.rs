//! [INPUT]: 阅读器交付书籍内容摘要、公开文章链接、原句与阅读比例。
//! [OUTPUT]: 只为已合并的进度文件发送摘要回执。每台设备只发送自己的原句与位置。本地书页断点。仅显式授权的目录接收和发送本机书页。
//! [POS]: 两端共用冲突规则。保留原生 CFI、页码、标注和媒体时钟。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::listening::{hash, token};
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
pub const FOLDER: &str = "_sip/v2/reading";
pub const CAP: usize = 2 * 1024 * 1024;
const MAX: usize = 1500;
fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Point {
    stamp: i64,
    fraction: f64,
    before: String,
    quote: String,
    after: String,
    page: u32,
}
impl Point {
    fn valid(&self) -> bool {
        (0.0..=1.0).contains(&self.fraction)
            && self.stamp > 0
            && self.stamp <= now() + 300000
            && self.before.len() <= 128
            && self.quote.len() <= 384
            && self.after.len() <= 128
            && self.page <= 100000
            && (!self.quote.trim().is_empty() || self.fraction > 0. || self.page > 0)
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Packet {
    v: u8,
    device: String,
    items: BTreeMap<String, Point>,
}
fn identity(p: &Value) -> Option<String> {
    if let Some(id) = p["book"].as_str() {
        let short = id.get(..32)?;
        return token(short).then(|| hash(format!("book:{short}")));
    }
    let mut u = crate::listening_url(p["url"].as_str()?)?;
    if !matches!(u.scheme(), "https" | "http")
        || u.password().is_some()
        || !u.username().is_empty()
        || !u.host_str()?.contains('.')
    {
        return None;
    }
    u.set_fragment(None);
    let args: Vec<_> = u
        .query_pairs()
        .filter(|(k, _)| !k.starts_with("utm_") && !matches!(&**k, "fbclid" | "gclid"))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if args.iter().any(|(k, _)| {
        matches!(
            k.to_lowercase().as_str(),
            "token" | "key" | "secret" | "auth" | "access_token" | "signature"
        )
    }) {
        return None;
    }
    u.set_query(None);
    if !args.is_empty() {
        u.query_pairs_mut().extend_pairs(args);
    }
    Some(hash(format!("url:{u}")))
}
fn setup(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS sip_page_points(k TEXT PRIMARY KEY,stamp INTEGER NOT NULL,device TEXT NOT NULL,body TEXT NOT NULL,local INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS sip_page_recent ON sip_page_points(local,stamp DESC);")?;
    Ok(())
}
fn put(db: &Connection, k: &str, p: &Point, device: &str, local: bool) -> Result<usize> {
    Ok(db.execute("INSERT INTO sip_page_points VALUES(?,?,?,?,?) ON CONFLICT(k) DO UPDATE SET stamp=excluded.stamp,device=excluded.device,body=excluded.body,local=excluded.local WHERE (excluded.stamp,excluded.device)>(stamp,device)",params![k,p.stamp,device,serde_json::to_string(p)?,local])?)
}
pub fn rpc(db: &Connection, p: &Value) -> Result<Value> {
    let Some(k) = identity(p) else {
        return Ok(Value::Null);
    };
    setup(db)?;
    if let Some(point) = p.get("save") {
        let point: Point = serde_json::from_value(point.clone())?;
        ensure!(point.valid(), "无效的阅读位置");
        if put(db, &k, &point, "local", true)? == 0 {
            return Ok(Value::Null);
        }
        return Ok(json!({"point":point,"local":true}));
    }
    let row: Option<(String, bool)> = db
        .query_row(
            "SELECT body,local FROM sip_page_points WHERE k=?",
            [k],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((body, local)) = row else {
        return Ok(Value::Null);
    };
    let point: Point = serde_json::from_str(&body)?;
    Ok(json!({"point":point,"local":local}))
}
pub fn path(id: &str) -> String {
    format!("{FOLDER}/{id}.json")
}
pub fn encode(db: &Connection, id: &str) -> Result<Vec<u8>> {
    setup(db)?;
    ensure!(token(id), "无效设备编号");
    let mut stmt = db.prepare(
        "SELECT k,body FROM sip_page_points WHERE local=1 ORDER BY stamp DESC,k LIMIT ?",
    )?;
    let mut packet = Packet {
        v: 1,
        device: id.to_owned(),
        items: BTreeMap::new(),
    };
    let mut budget = CAP - 256;
    for row in stmt.query_map([MAX], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })? {
        let (k, b) = row?;
        if b.len() + 40 > budget {
            break;
        }
        budget -= b.len() + 40;
        packet.items.insert(k, serde_json::from_str(&b)?);
    }
    let bytes = serde_json::to_vec(&packet)?;
    ensure!(bytes.len() <= CAP, "阅读位置超限");
    Ok(bytes)
}
pub fn merge(db: &Connection, id: &str, b: &[u8]) -> Result<usize> {
    ensure!(b.len() <= CAP && token(id), "阅读副本超限");
    let p: Packet = serde_json::from_slice(b)?;
    ensure!(
        p.v == 1
            && p.device == id
            && p.items.len() <= MAX
            && p.items.iter().all(|(k, v)| token(k) && v.valid()),
        "阅读副本不完整或时钟异常"
    );
    setup(db)?;
    let tx = db.unchecked_transaction()?;
    let mut count = 0;
    for (k, v) in p.items {
        count += put(&tx, &k, &v, id, false)?;
    }
    tx.commit()?;
    Ok(count)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn two_platforms_and_rewind() -> Result<()> {
        let a = Connection::open_in_memory()?;
        let b = Connection::open_in_memory()?;
        let id = hash("one");
        let mut v = json!({"url":"https://example.org/essay?utm_source=share#chapter","save":{"fraction":0.71,"quote":"读到这里","before":"上文","after":"下文","stamp":now()-200,"page":0}});
        rpc(&a, &v)?;
        let data = encode(&a, &id)?;
        assert!(!String::from_utf8_lossy(&data).contains("example.org"));
        assert_eq!(merge(&b, &id, &data)?, 1);
        assert_eq!(merge(&b, &id, &data)?, 0);
        let read = json!({"url":"https://example.org/essay"});
        assert_eq!(rpc(&b, &read)?["point"]["quote"], "读到这里");
        assert!(!String::from_utf8_lossy(&encode(&b, &hash("two"))?).contains("读到这里"));
        v["save"]["fraction"] = json!(0.15);
        v["save"]["stamp"] = json!(now());
        rpc(&b, &v)?;
        assert_eq!(merge(&b, &id, &data)?, 0);
        let copy = encode(&b, &hash("two"))?;
        assert_eq!(merge(&a, &hash("two"), &copy)?, 1);
        assert_eq!(rpc(&a, &read)?["point"]["fraction"], 0.15);
        assert!(merge(&a, &hash("wrong"), &copy).is_err());
        assert_eq!(
            identity(&json!({"book":"a".repeat(64)})),
            identity(&json!({"book":"a".repeat(32)}))
        );
        assert!(identity(&json!({"url":"https://example.org/post?token=hidden"})).is_none());
        Ok(())
    }
}
// 回执独立于旧版严格校验的阅读副本。只包含设备编号和已提交的文件摘要。
fn receipt_path(device: &str) -> String {
    format!("{FOLDER}/{device}.ack.json")
}

fn acknowledges(data: &[u8], own: &str, digest: &str) -> bool {
    data.len() <= 4096
        && serde_json::from_slice::<BTreeMap<String, String>>(data)
            .is_ok_and(|map| map.len() <= 32 && map.get(own).is_some_and(|v| v == digest))
}

#[test]
fn receipt_matches_exact_reading_copy() {
    let own = hash("my device");
    let digest = hash("25%");
    let receipt = serde_json::to_vec(&BTreeMap::from([(own.clone(), digest.clone())])).unwrap();
    assert!(acknowledges(&receipt, &own, &digest));
    assert!(!acknowledges(&receipt, &own, &hash("75%")));
    assert!(!acknowledges(&receipt, &hash("another device"), &digest));
    assert!(!acknowledges(b"{}", &own, &digest));
}

pub async fn exchange(
    state: &crate::state::SipState,
    client: &crate::webdav_client::SyncTransport,
) -> Result<(usize, Option<bool>)> {
    let own = crate::podcast_exchange::device(&state.subcast.db.lock())?;
    let _ = client.ensure_root_dir().await?;
    for dir in ["_sip", "_sip/v2", FOLDER] {
        client.listening_guard(dir)?;
        client.ensure_dir(dir).await?;
    }
    let mut count = 0;
    let mut prior = None;
    let mut receipts = BTreeMap::new();
    let mut answers = Vec::new();
    let mut peers = 0;
    let entries = match client.propfind(FOLDER, "1").await {
        Ok(list) => list,
        Err(first_err) => {
            let msg = format!("{first_err:#}");
            if msg.contains("404") || msg.contains("409") || msg.contains("找不到") {
                let _ = client.ensure_root_dir().await?;
                for dir in ["_sip", "_sip/v2", FOLDER] {
                    client.listening_guard(dir)?;
                    client.ensure_dir(dir).await?;
                }
                client.propfind(FOLDER, "1").await?
            } else {
                return Err(first_err);
            }
        }
    };
    for entry in entries {
        if entry.is_dir {
            continue;
        }
        if let Some(id) = entry.name.strip_suffix(".ack.json").filter(|id| token(id)) {
            if let crate::webdav_client::SyncTransport::WebDav(dav) = client {
                if entry.size <= 4096 && answers.len() < 32 {
                    if let Ok(Some(data)) = dav.check_file(&receipt_path(id)).await {
                        answers.push((id.to_string(), data));
                    }
                }
            }
            continue;
        }
        let Some(id) = entry.name.strip_suffix(".json").filter(|n| token(n)) else {
            continue;
        };
        peers += 1;
        ensure!(
            peers <= 32 && entry.size <= CAP as i64,
            "阅读设备或副本超限"
        );
        let Some(bytes) = client.listening_file(&path(id)).await? else {
            continue;
        };
        if id == own {
            prior = Some(bytes);
            continue;
        }
        count += merge(state.book_db.lock().conn(), id, &bytes)?;
        receipts.insert(id.to_string(), hash(&bytes));
    }
    let packet = encode(state.book_db.lock().conn(), &own)?;
    if prior.as_ref() != Some(&packet) {
        let file = path(&own);
        client.listening_guard(&file)?;
        client
            .put_bytes(&file, packet.clone(), "application/json")
            .await?;
        ensure!(
            client.listening_file(&file).await?.as_ref() == Some(&packet),
            "阅读副本回读失败"
        );
    }
    let mut confirmed = None;
    if matches!(client, crate::webdav_client::SyncTransport::WebDav(_)) {
        let digest = hash(&packet);
        if !serde_json::from_slice::<Packet>(&packet)?.items.is_empty() {
            confirmed =
                Some(answers.iter().any(|(id, data)| {
                    receipts.contains_key(id) && acknowledges(data, &own, &digest)
                }));
        }
        let data = serde_json::to_vec(&receipts)?;
        if !receipts.is_empty() && !answers.iter().any(|(id, old)| id == &own && old == &data) {
            client
                .put_bytes(&receipt_path(&own), data, "application/json")
                .await?;
        }
    }
    Ok((count, confirmed))
}

// 只在本机把标识映射回现有文章和书籍。分开持锁，避免跨库反向等待。
pub fn shelf(state: &crate::state::SipState) -> Result<Value> {
    let mut saved = BTreeMap::new();
    let mut recent = Vec::new();
    {
        let books = state.book_db.lock();
        let db = books.conn();
        setup(db)?;
        let mut s =
            db.prepare("SELECT k,body FROM sip_page_points ORDER BY stamp DESC LIMIT 300")?;
        for row in s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (k, b) = row?;
            saved.insert(k, serde_json::from_str::<Point>(&b)?);
        }
        let mut s=db.prepare("SELECT id,title,file_hash,last_read_at,progress_fraction,current_chapter FROM books ORDER BY last_read_at DESC LIMIT 300")?;
        for row in s.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, f64>(4)?,
                r.get::<_, String>(5)?,
            ))
        })? {
            let (id, title, key, mut stamp, mut fraction, mut line) = row?;
            if let Some(pt) = identity(&json!({"book":key}))
                .and_then(|k| saved.get(&k))
                .filter(|p| p.stamp > stamp)
            {
                stamp = pt.stamp;
                fraction = pt.fraction;
                line = pt.quote.clone();
            }
            if stamp > 0 && fraction > 0. && fraction < 0.985 {
                recent.push(json!({"id":id,"title":title,"book":true,"stamp":stamp,"fraction":fraction,"line":line}));
            }
        }
    }
    let db = state.rss_db.lock();
    let mut ranked = Vec::new();
    let mut stmt=db.conn().prepare("SELECT a.id,a.title,a.link,a.origin,m.reading_minutes,r.read_at FROM articles a LEFT JOIN article_meta m ON m.article_id=a.id LEFT JOIN read_state r ON r.article_id=a.id WHERE a.link!='' AND a.origin!='social' ORDER BY a.published_ts DESC LIMIT 500")?;
    let mut articles = vec![];
    for row in stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Option<i64>>(4)?.unwrap_or_default(),
            r.get::<_, Option<i64>>(5)?,
        ))
    })? {
        let (id, title, link, origin, mins, visited) = row?;
        if let Some(p) = identity(&json!({"url":link})).and_then(|k| saved.get(&k)) {
            if p.fraction > 0. && p.fraction < 0.985 {
                recent.push(json!({"id":id,"title":title,"book":false,"stamp":p.stamp,"fraction":p.fraction,"line":p.quote,"origin":origin}));
            }
        } else if visited.is_none() && articles.len() < 100 {
            articles.push((id, title, origin, mins));
        }
    }
    let mut lengths = db
        .conn()
        .prepare("SELECT length(content_html) FROM articles WHERE id=?")?;
    for (id, title, origin, mut mins) in articles {
        if mins <= 0 {
            let n = lengths
                .query_row([&id], |r| r.get::<_, Option<i64>>(0))?
                .unwrap_or_default();
            if n < 120 {
                continue;
            }
            mins = (n + 599) / 600;
        }
        if (1..=30).contains(&mins) {
            ranked.push(json!({"id":id,"title":title,"origin":origin,"minutes":mins}));
        }
    }
    recent.sort_by_key(|v| std::cmp::Reverse(v["stamp"].as_i64()));
    recent.truncate(3);
    Ok(json!({"recent":recent,"short":ranked}))
}
