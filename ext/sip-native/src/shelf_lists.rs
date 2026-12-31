//! [INPUT]: 书架提交单次变更。同步适配器提供各设备的条目版本。
//! [OUTPUT]: 逐项合并书单、成员和想读顺序。关联和本机编号不出设备。
//! [POS]: 书架独立存储。与两端 sync_v2 共用同一份协议。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use anyhow::{ensure, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sip_sync_core::is_valid_sha256;
use std::collections::BTreeMap;

pub const DOMAIN: &str = "book_lists";
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Entry {
    at: i64,
    rev: String,
    value: String,
}
pub type Records = BTreeMap<String, Entry>;

fn shared(k: &str) -> bool {
    let list = |s: &str| {
        !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    match k.split(':').collect::<Vec<_>>().as_slice() {
        ["list", id] => list(id),
        ["in", id, hash] => list(id) && is_valid_sha256(hash),
        ["want", hash] => is_valid_sha256(hash),
        _ => false,
    }
}
fn valid(k: &str, v: &str) -> bool {
    k.len() <= 1024
        && v.len() <= 1024
        && !v.chars().any(char::is_control)
        && (v.is_empty()
            || if k.starts_with("in:") {
                v == "1"
            } else if k.starts_with("want:") {
                v.parse::<i64>().is_ok()
            } else if k.starts_with("list:") {
                !v.trim().is_empty() && v.chars().count() <= 100
            } else {
                true
            })
}
fn setup(conn: &Connection) -> Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS shelf_lists(k TEXT PRIMARY KEY,at INTEGER NOT NULL,rev TEXT NOT NULL,value TEXT NOT NULL)")?;
    Ok(())
}
fn read(conn: &Connection) -> Result<Records> {
    let mut q = conn.prepare("SELECT k,at,rev,value FROM shelf_lists ORDER BY k")?;
    let rows = q.query_map([], |r| {
        Ok((
            r.get(0)?,
            Entry {
                at: r.get(1)?,
                rev: r.get(2)?,
                value: r.get(3)?,
            },
        ))
    })?;
    Ok(rows.collect::<rusqlite::Result<Records>>()?)
}
fn put(conn: &Connection, k: &str, e: &Entry) -> Result<()> {
    conn.execute("INSERT INTO shelf_lists VALUES(?,?,?,?) ON CONFLICT(k) DO UPDATE SET at=excluded.at,rev=excluded.rev,value=excluded.value
        WHERE (excluded.at,excluded.rev)>(shelf_lists.at,shelf_lists.rev)",params![k,e.at,e.rev,e.value])?;
    Ok(())
}
pub fn exchange(conn: &Connection, peers: Vec<Records>) -> Result<Records> {
    setup(conn)?;
    let tx = conn.unchecked_transaction()?;
    for peer in peers {
        for (k, e) in peer {
            if shared(&k)
                && valid(&k, &e.value)
                && sip_sync_core::is_valid_device_id(&e.rev)
                && e.at > 0
                && e.at < 9007199254740991
            {
                put(&tx, &k, &e)?;
            }
        }
    }
    let mut out = read(&tx)?;
    tx.commit()?;
    out.retain(|k, _| shared(k));
    Ok(out)
}
// 空字符串为删除记录。撤销只回放仍属于本次操作的条目。
pub fn request(conn: &Connection, body: &Value) -> Result<Value> {
    setup(conn)?;
    let tx = conn.unchecked_transaction()?;
    let mut undo = BTreeMap::<String, String>::new();
    let changes = body["changes"].as_object();
    let rev: String = tx.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?;
    if let Some(changes) = changes {
        let before = read(&tx)?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis() as i64;
        let at = before.values().fold(now, |n, e| n.max(e.at + 1));
        for (key, val) in changes {
            let value = val.as_str().unwrap_or_default();
            ensure!(val.is_string() && valid(key, value), "书单数据不正确");
            let old = before.get(key);
            if let Some(expected) = body["only"].as_str() {
                if old.map(|e| e.rev.as_str()) != Some(expected) {
                    continue;
                }
            }
            let previous = old.map(|e| e.value.as_str()).unwrap_or_default();
            if previous == value {
                continue;
            }
            undo.insert(key.clone(), previous.to_string());
            put(
                &tx,
                key,
                &Entry {
                    at,
                    rev: rev.clone(),
                    value: value.to_string(),
                },
            )?;
        }
    }
    let values: BTreeMap<_, _> = read(&tx)?
        .into_iter()
        .filter(|(_, e)| !e.value.is_empty())
        .map(|(k, e)| (k, e.value))
        .collect();
    tx.commit()?;
    Ok(json!({"values":values,"undo":undo,"rev":rev}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shelf_lists_two_devices_and_private_links() -> Result<()> {
        let a = Connection::open_in_memory()?;
        let b = Connection::open_in_memory()?;
        let member = format!("in:one:{}", "a".repeat(64));
        let want = format!("want:{}", "b".repeat(64));
        let saved = request(
            &a,
            &json!({"changes":{"list:one":"小说", (member.clone()):"1","link:wr-1":"private","in:one:wr-1":"1"}}),
        )?;
        request(&b, &json!({"changes":{(want.clone()):"123"}}))?;
        let snapshot = exchange(&a, vec![])?;
        assert_eq!(snapshot.len(), 2);
        let merged = exchange(&b, vec![snapshot.clone()])?;
        assert_eq!(merged.len(), 3);
        request(&b, &json!({"changes":{"list:one":"短篇"}}))?;
        exchange(&a, vec![exchange(&b, vec![])?])?;
        let r = request(&a, &json!({"changes":saved["undo"],"only":saved["rev"]}))?;
        assert_eq!(r["values"]["list:one"], "短篇");
        assert_eq!(r["values"][&want], "123");
        assert!(r["values"].get(&member).is_none());
        let final_state = exchange(&b, vec![exchange(&a, vec![snapshot])?])?;
        assert_eq!(final_state[&member].value, "");
        Ok(())
    }
}
