//! [INPUT]: 两端公开音频的本机地址、真实断点、逐字稿、提纲和已授权的最近问答。
//! [OUTPUT]: v2 听读域。设备只写自己的压缩快照。按音频摘要和时长匹配。
//! [POS]: 桌面与移动端共用此文件。各平台自行校验目录授权和写入本机资料。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use anyhow::{Result, ensure};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::Read,
};

pub const FOLDER: &str = "_sip/v2/listening";
pub const CAP: usize = 40 * 1024 * 1024;
pub const PEERS: usize = 32;
pub fn token(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
pub fn path(device: &str) -> String {
    format!("{FOLDER}/{device}.gz")
}
pub fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))[..32].to_owned()
}

// 不发送 URL、标题、私有订阅凭证或媒体文件。不归并不同的 CDN 路径。
pub fn identity(raw: &str) -> Option<String> {
    let u = super::listening_url(raw)?;
    let host = u.host_str()?;
    if u.scheme() != "https"
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || u.port().is_some()
        || !host.contains('.')
        || host.parse::<std::net::IpAddr>().is_ok()
        || host.starts_with('[')
        || host.split('.').any(|s| {
            matches!(
                s,
                "internal" | "local" | "localhost" | "private" | "lan" | "test"
            )
        })
        || u.query_pairs().any(|(k, v)| {
            !matches!(&*k, "updated" | "v" | "t")
                || v.len() > 16
                || !v.bytes().all(|c| c.is_ascii_digit())
        })
        || u.path().split('/').any(|s| {
            matches!(
                s.to_ascii_lowercase().as_str(),
                "private" | "token" | "auth" | "signed" | "premium" | "secret"
            ) || (s.len() >= 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        })
    {
        return None;
    }
    Some(hash(u.as_str()))
}
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct Line {
    pub start: f64,
    pub end: f64,
    pub text: String,
    #[serde(default)]
    pub alt: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct Topic {
    pub index: usize,
    pub title: String,
    pub point: String,
    #[serde(default)]
    pub term: String,
    #[serde(default)]
    pub meaning: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Pair {
    pub stamp: i64,
    pub question: String,
    pub answer: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Track {
    pub duration: f64,
    pub position: f64,
    pub stamp: i64,
    pub lines: Vec<Line>,
    pub topics: Vec<Topic>,
    pub essay: String,
    pub pair: Option<Pair>,
}
pub fn compatible(a: f64, b: f64) -> bool {
    a > 0. && b > 0. && (a - b).abs() <= 60f64.max(a.max(b) * 0.05)
}
pub fn same(a: &[Line], b: &[Line]) -> bool {
    !a.is_empty()
        && a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| {
            x.text.trim() == y.text.trim()
                && (x.start - y.start).abs() < 0.05
                && (x.end - y.end).abs() < 0.25
        })
}
impl Track {
    pub fn validate(&self, now: i64) -> bool {
        let d = self.duration;
        (0.0..=604800.).contains(&d)
            && (0.0..=604800.).contains(&self.position)
            && (self.stamp == 0
                || ((1..=now + 300_000).contains(&self.stamp) && self.position <= d && d > 0.))
            && self.lines.len() <= 20000
            && self.lines.windows(2).all(|w| w[0].start <= w[1].start)
            && self.lines.iter().all(|l| {
                l.start >= 0.
                    && l.end >= l.start
                    && l.end <= 604800.
                    && (d == 0. || l.start <= d + 60.)
                    && !l.text.trim().is_empty()
                    && l.text.len() <= 8192
                    && l.alt.len() <= 8192
            })
            && self.topics.len() <= 768
            && self.topics.windows(2).all(|w| w[0].index < w[1].index)
            && self.topics.iter().all(|t| {
                t.index < self.lines.len()
                    && !t.title.trim().is_empty()
                    && !t.point.trim().is_empty()
                    && t.title.len() <= 512
                    && t.point.len() <= 4096
                    && t.term.len() <= 512
                    && t.meaning.len() <= 2048
            })
            && self.essay.len() <= 512 * 1024
            && self.pair.as_ref().is_none_or(|p| {
                (1..=now + 300_000).contains(&p.stamp)
                    && (1..=8192).contains(&p.question.len())
                    && (1..=32000).contains(&p.answer.len())
            })
    }
    pub fn active(&self) -> bool {
        self.stamp > 0 || !self.lines.is_empty() || self.pair.is_some() || !self.essay.is_empty()
    }
    pub fn newer(&self, old: &Track) -> bool {
        self.stamp > 0
            && (self.stamp, self.position) > (old.stamp, old.position)
            && compatible(self.duration, old.duration)
    }
}
#[derive(Default, Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub peers: usize,
    pub positions: usize,
    pub captions: usize,
    pub studies: usize,
    pub lessons: usize,
    pub skipped: usize,
    pub sent: usize,
}
#[derive(Serialize, Deserialize)]
struct Packet {
    format: String,
    device: String,
    items: BTreeMap<String, Track>,
}
pub struct Batch {
    packet: Packet,
    left: usize,
}
impl Batch {
    pub fn new(id: &str) -> Self {
        Self {
            packet: Packet {
                format: "sip-listening-v2".into(),
                device: id.into(),
                items: BTreeMap::new(),
            },
            left: CAP - 2048,
        }
    }
    pub fn push(&mut self, key: String, mut t: Track, now: i64, r: &mut Receipt) -> Result<()> {
        if !t.active() {
            return Ok(());
        }
        if !token(&key) || !t.validate(now) || self.packet.items.len() >= 2000 {
            r.skipped += 1;
            return Ok(());
        }
        let mut len = serde_json::to_vec(&t)?.len() + 40;
        if len > self.left {
            r.skipped += 1;
            t.lines.clear();
            t.topics.clear();
            t.essay.clear();
            len = serde_json::to_vec(&t)?.len() + 40;
            if !t.active() || len > self.left {
                return Ok(());
            }
        }
        self.left -= len;
        self.packet.items.insert(key, t);
        r.sent = self.packet.items.len();
        Ok(())
    }
    pub fn encode(self) -> Result<Vec<u8>> {
        ensure!(token(&self.packet.device), "无效设备编号");
        let mut w = GzEncoder::new(Vec::new(), Compression::fast());
        serde_json::to_writer(&mut w, &self.packet)?;
        let bytes = w.finish()?;
        ensure!(bytes.len() <= CAP, "播客包过大");
        Ok(bytes)
    }
}
pub fn decode(id: &str, raw: &[u8], now: i64, r: &mut Receipt) -> Result<BTreeMap<String, Track>> {
    ensure!(token(id) && raw.len() <= CAP, "播客文件无效");
    let mut buf = Vec::new();
    GzDecoder::new(raw)
        .take((CAP + 1) as u64)
        .read_to_end(&mut buf)?;
    ensure!(buf.len() <= CAP, "播客文件过大");
    let mut p: Packet = serde_json::from_slice(&buf)?;
    ensure!(
        p.device == id && p.format == "sip-listening-v2" && p.items.len() <= 2000,
        "播客设备信息不一致"
    );
    p.items.retain(|k, v| {
        let ok = token(k) && v.validate(now);
        if !ok {
            r.skipped += 1
        }
        ok
    });
    r.peers += 1;
    Ok(p.items)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn packet_identity_clock_and_limits() -> Result<()> {
        let id = hash("mac");
        let k = identity("https://example.org/test.mp3").unwrap();
        for u in [
            "https://127.0.0.1/a",
            "https://example.org/a?access_token=hidden",
            "file:///test",
            "https://user:secret@example.org/file",
        ] {
            assert!(identity(u).is_none())
        }
        let mut r = Receipt::default();
        let mut b = Batch::new(&id);
        let t = Track {
            duration: 200.,
            stamp: 20,
            position: 10.,
            ..Default::default()
        };
        assert!(t.newer(&Track {
            duration: 200.,
            stamp: 15,
            position: 90.,
            ..Default::default()
        }));
        assert!(!t.newer(&Track {
            duration: 900.,
            ..Default::default()
        }));
        b.push(k.clone(), t, 30, &mut r)?;
        let raw = b.encode()?;
        assert!(decode(&hash("pad"), &raw, 30, &mut r).is_err());
        assert_eq!(decode(&id, &raw, 30, &mut r)?[&k].position, 10.);
        Ok(())
    }
}
