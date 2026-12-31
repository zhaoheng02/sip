//! [INPUT]: 本机快捷提示词、上次合并结果和每台设备的独立副本。
//! [OUTPUT]: 每条指令单独合并。删除保留版本，旧设备不能复活原文。
//! [POS]: 桌面与移动共用格式。只接受提示词字段，不传模型配置。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

pub const FOLDER: &str = "_sip/v2/prompts";
pub const MAX_BYTES: usize = 4 * 1024 * 1024;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
struct Prompt {
    id: String,
    title: String,
    body: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    slash: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    category: String,
    #[serde(default = "all")]
    scope: String,
    #[serde(default)]
    builtin: bool,
}
fn all() -> String {
    "all".into()
}
impl Prompt {
    fn valid(&self) -> bool {
        [&self.id, &self.title, &self.body]
            .iter()
            .zip([96, 120, 8000])
            .all(|(s, n)| !s.trim().is_empty() && s.chars().count() <= n)
            && self.slash.chars().count() <= 40
            && self.category.chars().count() <= 40
            && matches!(self.scope.as_str(), "all" | "assistant" | "book" | "article" | "media")
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
struct Change {
    at: i64,
    author: String,
    deleted: bool,
    item: Option<Prompt>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    version: u8,
    entries: BTreeMap<String, Change>,
    order: (i64, String, Vec<String>),
}
pub fn valid_id(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|v| v.is_ascii_digit() || matches!(v, b'a'..=b'f'))
}
impl Snapshot {
    pub fn decode(bytes: &[u8], now: i64) -> Result<Self> {
        ensure!(bytes.len() <= MAX_BYTES, "快捷提示词副本过大");
        let data: Self = serde_json::from_slice(bytes)?;
        let sane = |at: i64, id: &str| at > 0 && at <= now + 300_000 && valid_id(id);
        ensure!(
            data.version == 1
                && data.entries.len() <= 10000
                && data.order.2.len() <= 60
                && sane(data.order.0, &data.order.1)
                && data.order.2.iter().all(|id| data.entries.contains_key(id))
                && data
                    .entries
                    .iter()
                    .all(|(id, c)| (1..=96).contains(&id.chars().count())
                        && sane(c.at, &c.author)
                        && c.item
                            .as_ref()
                            .map_or(c.deleted, |p| !c.deleted && p.valid() && &p.id == id)),
            "快捷提示词副本无效"
        );
        Ok(data)
    }
    fn list(&self) -> Vec<Prompt> {
        let mut rows: Vec<_> = self
            .entries
            .values()
            .filter_map(|c| c.item.clone())
            .collect();
        rows.sort_by_key(|p| {
            self.order
                .2
                .iter()
                .position(|id| id == &p.id)
                .unwrap_or(usize::MAX)
        });
        rows
    }
    pub fn values(&self) -> Result<Value> {
        let rows = self.list();
        ensure!(
            rows.len() <= 60,
            "合并后超过 60 条快捷提示词，请先精简后重试"
        );
        Ok(serde_json::to_value(rows)?)
    }
    pub fn local(raw: Option<Value>, base: Option<Self>, device: &str, now: i64) -> Result<Self> {
        let defaults: Vec<Prompt> = serde_json::from_str(include_str!("prompt_defaults.json"))?;
        let current: Vec<Prompt> = match raw {
            Some(v) => serde_json::from_value(v)?,
            None => defaults.clone(),
        };
        let ids: Vec<_> = current.iter().map(|p| p.id.clone()).collect();
        ensure!(
            valid_id(device)
                && current.len() <= 60
                && current.iter().all(Prompt::valid)
                && ids.iter().collect::<HashSet<_>>().len() == ids.len(),
            "请检查快捷提示词的内容、数量和编号"
        );
        // 首次同步的默认值使用最低版本，不能覆盖别处已经改过的条目。
        let mut data = base.unwrap_or_else(|| Self {
            version: 1,
            order: (
                1,
                device.into(),
                defaults.iter().map(|p| p.id.clone()).collect(),
            ),
            entries: defaults
                .into_iter()
                .map(|p| {
                    (
                        p.id.clone(),
                        Change {
                            at: 1,
                            author: device.into(),
                            deleted: false,
                            item: Some(p),
                        },
                    )
                })
                .collect(),
        });
        let old = data.list();
        for p in &old {
            if !ids.contains(&p.id) {
                let c = data.entries.get_mut(&p.id).unwrap();
                *c = Change {
                    at: now.max(c.at + 1),
                    author: device.into(),
                    deleted: true,
                    item: None,
                };
            }
        }
        for p in current {
            let prior = data.entries.get(&p.id);
            if prior.and_then(|c| c.item.as_ref()) != Some(&p) {
                let at = prior.map_or(now, |c| now.max(c.at + 1));
                data.entries.insert(
                    p.id.clone(),
                    Change {
                        at,
                        author: device.into(),
                        deleted: false,
                        item: Some(p),
                    },
                );
            }
        }
        if old.iter().map(|p| &p.id).ne(ids.iter()) {
            data.order = (now.max(data.order.0 + 1), device.into(), ids);
        }
        Ok(data)
    }
    pub fn merge(&mut self, other: Self) {
        self.order = std::cmp::max(self.order.clone(), other.order);
        for (id, c) in other.entries {
            if self.entries.get(&id).is_none_or(|v| v < &c) {
                self.entries.insert(id, c);
            }
        }
    }
    pub fn encode(&self) -> Result<Vec<u8>> {
        let bytes = serde_json::to_vec(self)?;
        ensure!(
            bytes.len() <= MAX_BYTES && self.entries.len() <= 10000,
            "快捷提示词副本过大"
        );
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const MAC: &str = "11111111111111111111111111111111";
    const PHONE: &str = "22222222222222222222222222222222";
    #[test]
    fn prompt_sync_roundtrip() -> Result<()> {
        let row = json!({"id":"custom","scope":"media","category":"访谈","title":"复盘","body":"找反例","slash":"review","builtin":false});
        let mac = Snapshot::local(Some(json!([row])), None, MAC, 100)?;
        let mut phone = Snapshot::local(None, None, PHONE, 200)?;
        phone.merge(Snapshot::decode(&mac.encode()?, 201)?);
        assert_eq!(phone.values()?, json!([row]));
        let mut edit = phone.values()?;
        edit[0]["body"] = json!("举例");
        let edited = Snapshot::local(Some(edit.clone()), Some(phone), PHONE, 300)?;
        let mut copy = mac.clone();
        copy.merge(edited);
        assert_eq!(copy.values()?, edit);
        let mut empty = Snapshot::local(Some(json!([])), Some(copy), MAC, 400)?;
        empty.merge(mac);
        assert_eq!(empty.values()?, json!([]));
        assert!(!String::from_utf8(empty.encode()?)?.contains("举例"));
        Ok(())
    }
    #[test]
    fn prompt_sync_parallel_edits_and_bad_input() -> Result<()> {
        let base = Snapshot::local(None, None, MAC, 100)?;
        let mut a = base.values()?;
        let mut b = a.clone();
        a[0]["title"] = json!("甲");
        b[1]["title"] = json!("乙");
        let mut x = Snapshot::local(Some(a), Some(base.clone()), MAC, 110)?;
        let mut y = Snapshot::local(Some(b), Some(base), PHONE, 120)?;
        y.merge(x.clone());
        x.merge(y.clone());
        assert_eq!(x, y);
        assert_eq!(x.values()?[0]["title"], "甲");
        assert_eq!(x.values()?[1]["title"], "乙");
        assert!(Snapshot::decode(b"{}", 120).is_err());
        assert!(
            Snapshot::local(
                Some(json!([{"id":"x","title":"a","body":"b","apiKey":"private"}])),
                None,
                MAC,
                100
            )
            .is_err()
        );
        Ok(())
    }
}
