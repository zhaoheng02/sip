//! [INPUT]: 私人云盘、媒体库实际播放时钟、原译字幕、精读与可选的最近一轮问答。
//! [OUTPUT]: 与书页共用设备编号。统计上次同步以后的本机节目变更。按音频匹配，补空字幕和精读。问答先预览再接入本机伴读。
//! [POS]: 与书籍和订阅共用云盘传输。持锁时不请求网络。接收时保留来源时间。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::{listening::*, state::SipState, webdav_client::SyncTransport};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use subcast_core::{
    db,
    model::{Segment, now_ms},
};

pub fn pending_count(c:&Connection,since:i64,lessons:bool)->Result<usize>{
    let mut stmt=c.prepare("SELECT DISTINCT e.audio_url FROM episodes e WHERE e.audio_url LIKE 'https://%' AND e.id IN (
        SELECT episode_id FROM sync_episodes WHERE updated_at>?1 UNION SELECT episode_id FROM transcripts WHERE created_at>?1
        UNION SELECT episode_id FROM sync_blobs WHERE updated_at>?1 AND (kind='article' OR (kind='chat' AND ?2)))")?;
    let mut count=0;
    for v in stmt.query_map(params![since,lessons],|r|r.get::<_,String>(0))?{
        if identity(&v?).is_some(){count+=1;}
    }
    Ok(count)
}
pub(crate) fn device(c: &Connection) -> Result<String> {
    let key = "sip_listening_device";
    if let Some(id) = db::get_setting(c, key)?.filter(|s| token(s)) {
        return Ok(id);
    }
    let id: String = c.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?;
    db::set_setting(c, key, &id)?;
    Ok(id)
}

struct Episode {
    id: String,
    key: String,
    position: f64,
    duration: f64,
    stamp: i64,
    manual: bool,
}
fn episodes(c: &Connection, export: bool) -> Result<Vec<Episode>> {
    let mut stmt=c.prepare("SELECT e.id,e.audio_url,e.progress,e.duration,e.watched_override,p.updated_at,p.progress
        FROM episodes e LEFT JOIN sync_episodes p ON p.episode_id=e.id
        LEFT JOIN transcripts t ON t.episode_id=e.id
        WHERE e.audio_url LIKE 'https://%' AND (NOT ?1 OR t.created_at IS NOT NULL OR p.updated_at IS NOT NULL OR e.progress>0 OR
        EXISTS(SELECT 1 FROM blobs b WHERE b.episode_id=e.id AND b.kind IN ('chat','article','qiaomu-deep')))
        ORDER BY max(ifnull(p.updated_at,0),ifnull(t.created_at,0)) DESC,e.published DESC,e.id LIMIT 50000")?;
    let mut rows = stmt.query([export])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let url: String = row.get(1)?;
        let Some(key) = identity(&url) else { continue };
        let position: f64 = row.get(2)?;
        let duration = row.get::<_, Option<f64>>(3)?.unwrap_or_default();
        let synced: Option<f64> = row.get(6)?;
        let manual = row.get::<_, Option<String>>(4)?.is_some()
            || (synced.is_some() && synced != Some(position));
        let stamp = if manual || duration <= 0. || position > duration {
            0
        } else {
            row.get::<_, Option<i64>>(5)?
                .unwrap_or(i64::from(position > 0.))
        };
        out.push(Episode {
            id: row.get(0)?,
            key,
            position,
            duration,
            stamp,
            manual,
        });
    }
    Ok(out)
}
fn last_pair(c: &Connection, id: &str) -> Result<Option<Pair>> {
    let Some(raw) = db::get_blob(c, id, "chat")? else {
        return Ok(None);
    };
    let turns: Vec<subcast_core::ai::ChatTurn> = serde_json::from_str(&raw)?;
    let Some(p) = turns
        .windows(2)
        .rev()
        .find(|p| p[0].role == "user" && p[1].role == "assistant")
    else {
        return Ok(None);
    };
    let stamp = c
        .query_row(
            "SELECT updated_at FROM sync_blobs WHERE episode_id=? AND kind='chat'",
            [id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(1);
    let q = p[0].content.trim();
    let a = p[1].content.trim();
    if q.is_empty()
        || q.len() > 8192
        || a.is_empty()
        || a.len() > 32000
        || a.contains("<think>")
        || q.contains("data:image/")
        || a.contains("data:image/")
    {
        return Ok(None);
    }
    Ok(Some(Pair {
        stamp,
        question: q.into(),
        answer: a.into(),
    }))
}
fn lines(c: &Connection, id: &str) -> Result<Vec<Line>> {
    let Some(t) = db::get_transcript(c, id)? else {
        return Ok(vec![]);
    };
    let alt: Vec<Option<String>> = db::get_blob(c, id, "zh")?
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    Ok(t.segments
        .into_iter()
        .enumerate()
        .map(|(i, s)| Line {
            start: s.start,
            end: s.end,
            text: s.text,
            alt: alt.get(i).cloned().flatten().unwrap_or_default(),
        })
        .collect())
}
fn local(c: &Connection, ep: &Episode, lessons: bool) -> Result<Track> {
    let id = &ep.id;
    let mut t = Track {
        duration: ep.duration,
        position: ep.position,
        stamp: ep.stamp,
        lines: lines(c, id)?,
        ..Default::default()
    };
    if !t.lines.is_empty() {
        t.topics = db::get_blob(c, id, "listening-topics")?
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        t.essay = db::get_blob(c, id, "qiaomu-deep")?
            .or(db::get_blob(c, id, "article")?)
            .or(db::get_blob(c, id, "listening-essay")?)
            .unwrap_or_default();
    }
    if lessons {
        t.pair = last_pair(c, id)?;
    }
    Ok(t)
}
fn packet(c: &Connection, device: &str, lessons: bool, r: &mut Receipt) -> Result<Vec<u8>> {
    let mut batch = Batch::new(device);
    let mut seen = HashSet::new();
    for ep in episodes(c, true)? {
        if seen.insert(ep.key.clone()) {
            let t = local(c, &ep, lessons)?;
            batch.push(ep.key, t, now_ms(), r)?;
        }
    }
    batch.encode()
}
fn supplement(c: &Connection, ep: &Episode, old: &Track, t: &Track, r: &mut Receipt) -> Result<()> {
    if t.lines.is_empty() {
        return Ok(());
    }
    if !old.lines.is_empty() && !same(&old.lines, &t.lines) {
        r.skipped += 1;
        return Ok(());
    }
    let id = &ep.id;
    let mut changed = false;
    if old.lines.is_empty() {
        let segments: Vec<_> = t
            .lines
            .iter()
            .map(|l| Segment {
                start: l.start,
                end: l.end,
                text: l.text.clone(),
                words: None,
                speaker: None,
            })
            .collect();
        // 不调用重转写入口，避免删除本机已有的提纲、问答或标注。
        c.execute("INSERT OR REPLACE INTO transcripts(episode_id,source,language,segments,created_at) VALUES(?1,'private-sync','und',?2,?3)",params![id,serde_json::to_string(&segments)?,now_ms()])?;
        changed = true;
    }
    let mut added = false;
    let zh: Vec<Option<&str>> = t
        .lines
        .iter()
        .enumerate()
        .map(|(i, l)| {
            if let Some(prev) = old.lines.get(i).filter(|p| !p.alt.trim().is_empty()) {
                Some(prev.alt.as_str())
            } else if !l.alt.trim().is_empty() {
                added = true;
                Some(l.alt.as_str())
            } else {
                None
            }
        })
        .collect();
    if added {
        db::set_blob(c, id, "zh", &serde_json::to_string(&zh)?)?;
        changed = true;
    }
    if changed {
        r.captions += 1;
    }
    if old.topics.is_empty() && !t.topics.is_empty() {
        db::set_blob(
            c,
            id,
            "listening-topics",
            &serde_json::to_string(&t.topics)?,
        )?;
        r.studies += 1;
    }
    if old.essay.is_empty() && !t.essay.is_empty() {
        db::set_blob(c, id, "listening-essay", &t.essay)?;
        r.studies += 1;
    }
    Ok(())
}
fn receive_lesson(c: &Connection, id: &str, p: &Pair, r: &mut Receipt) -> Result<()> {
    let prior = pending(c, id)?;
    if prior
        .as_ref()
        .is_some_and(|v| v["stamp"].as_i64().unwrap_or(0) >= p.stamp)
    {
        return Ok(());
    }
    if let Some(old) = last_pair(c, id)? {
        if old.stamp >= p.stamp || (old.question == p.question && old.answer == p.answer) {
            return Ok(());
        }
    }
    let digest = hash(serde_json::to_vec(&(id, p.stamp, &p.question, &p.answer))?);
    if db::get_blob(c, id, "listening-seen")?.as_ref() == Some(&digest) {
        return Ok(());
    }
    db::set_blob(
        c,
        id,
        "listening-pending",
        &json!({"question":p.question,"answer":p.answer,"stamp":p.stamp,"digest":digest})
            .to_string(),
    )?;
    r.lessons += 1;
    Ok(())
}
pub fn pending(c: &Connection, id: &str) -> Result<Option<Value>> {
    Ok(db::get_blob(c, id, "listening-pending")?.and_then(|s| serde_json::from_str(&s).ok()))
}
pub fn resolve(c: &Connection, id: &str, digest: &str, accept: bool) -> Result<Value> {
    let tx = c.unchecked_transaction()?;
    let p = pending(&tx, id)?.ok_or_else(|| anyhow::anyhow!("待接续问答已更新"))?;
    ensure!(
        token(digest) && p["digest"] == digest,
        "问答已改变，请重新打开本集"
    );
    let mut turns: Vec<subcast_core::ai::ChatTurn> =
        serde_json::from_str(&db::get_blob(&tx, id, "chat")?.unwrap_or_else(|| "[]".into()))?;
    if accept {
        for (role, field) in [("user", "question"), ("assistant", "answer")] {
            turns.push(subcast_core::ai::ChatTurn {
                role: role.into(),
                content: p[field].as_str().unwrap_or_default().to_owned(),
                model: None,
            });
        }
        db::set_blob(&tx, id, "chat", &serde_json::to_string(&turns)?)?;
    }
    db::set_blob(&tx, id, "listening-seen", digest)?;
    db::delete_blob(&tx, id, "listening-pending")?;
    tx.commit()?;
    Ok(json!({"chat":turns}))
}
pub fn article(c: &Connection, id: &str) -> Result<Option<String>> {
    if let Some(text) = db::get_blob(c, id, "listening-essay")? {
        return Ok(Some(text));
    }
    let Some(raw) = db::get_blob(c, id, "listening-topics")? else {
        return Ok(None);
    };
    let topics: Vec<Topic> = serde_json::from_str(&raw)?;
    let cues = lines(c, id)?;
    let mut out = String::new();
    for t in topics {
        let Some(l) = cues.get(t.index) else {
            return Ok(None);
        };
        let s = l.start as usize;
        out.push_str(&format!(
            "## {:02}:{:02}:{:02}  {}\n\n{}\n\n",
            s / 3600,
            (s / 60) % 60,
            s % 60,
            t.title,
            t.point
        ));
        if !t.meaning.is_empty() {
            out.push_str(&format!("**{}**  {}\n\n", t.term, t.meaning));
        }
    }
    Ok((!out.is_empty()).then_some(out))
}
fn merge(
    c: &Connection,
    items: BTreeMap<String, Track>,
    lessons: bool,
    r: &mut Receipt,
) -> Result<()> {
    let tx = c.unchecked_transaction()?;
    let mut found = HashSet::new();
    for ep in episodes(&tx, false)? {
        let Some(t) = items.get(&ep.key) else {
            continue;
        };
        found.insert(ep.key.clone());
        let old = local(&tx, &ep, false)?;
        if old.duration > 0. && t.duration > 0. && !compatible(old.duration, t.duration) {
            r.skipped += 1;
            continue;
        }
        let mut baseline = Track {
            position: old.position,
            stamp: old.stamp,
            duration: old.duration,
            ..Default::default()
        };
        if baseline.duration <= 0. {
            baseline.duration = t.duration
        }
        if !ep.manual && t.newer(&baseline) {
            if ep.duration <= 0. {
                tx.execute(
                    "UPDATE episodes SET duration=? WHERE id=?",
                    params![t.duration, ep.id],
                )?;
            }
            db::apply_sync_episode_raw(&tx, &ep.id, t.position, None, t.stamp)?;
            r.positions += 1;
        }
        supplement(&tx, &ep, &old, t, r)?;
        if let (true, Some(pair)) = (lessons, t.pair.as_ref()) {
            receive_lesson(&tx, &ep.id, pair, r)?;
        }
    }
    r.skipped += items.len() - found.len();
    tx.commit()?;
    Ok(())
}

pub async fn run(state: &SipState, client: &SyncTransport, lessons: bool) -> Result<Receipt> {
    let own = device(&state.subcast.db.lock())?;
    let mut r = Receipt::default();
    let mut prior = None;
    let _ = client.ensure_root_dir().await?;
    for dir in ["_sip", "_sip/v2", FOLDER] {
        client.listening_guard(dir)?;
        client.ensure_dir(dir).await?;
    }
    let mut paths = Vec::new();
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
        if let Some(id) = entry.name.strip_suffix(".gz").filter(|id| token(id)) {
            ensure!(entry.size <= CAP as i64, "听读文件过大");
            paths.push(id.to_string());
        }
    }
    ensure!(paths.len() <= PEERS, "听读设备过多");
    paths.sort();
    let mut budget = 4 * CAP;
    for pid in paths {
        let Some(bytes) = client.listening_file(&path(&pid)).await? else {
            continue;
        };
        ensure!(bytes.len() <= budget, "听读数据超过本次上限");
        budget -= bytes.len();
        if pid == own {
            prior = Some(bytes);
            continue;
        }
        let items = decode(&pid, &bytes, now_ms(), &mut r)?;
        merge(&state.subcast.db.lock(), items, lessons, &mut r)?;
    }
    let bytes = packet(&state.subcast.db.lock(), &own, lessons, &mut r)?;
    if prior.as_ref() != Some(&bytes) {
        let target = path(&own);
        client.listening_guard(&target)?;
        client
            .put_bytes(&target, bytes.clone(), "application/octet-stream")
            .await?;
        ensure!(
            client.listening_file(&target).await?.as_ref() == Some(&bytes),
            "未能核对播客副本，请重试"
        );
    }
    Ok(r)
}

#[cfg(test)]
#[path="podcast_exchange_tests.rs"]
mod tests;
