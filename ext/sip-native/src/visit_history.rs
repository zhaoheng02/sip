/**
 * [INPUT]: rss_db (articles, read_state, bookmarks, kv_settings), subcast.db (shows, episodes, listens, blobs), book_db (books), book_server::cover_url
 * [OUTPUT]: visit_history SQLite table (1000-row cap) with one-time backfill, live visit/progress recorders for articles/podcasts/videos/books, filtered/searchable paginated list with counts, single remove, and scoped clear
 * [POS]: Durable cross-modality reading and visit history store in ext/sip-native powering /history/{list,remove,clear,record}
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::book_db::BookItem;
use crate::rss_db::RssArticle;
use crate::state::SipState;
use anyhow::{anyhow, Result};
use chrono::{NaiveDate, TimeZone};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const MAX_VISIT_HISTORY_ROWS: usize = 1000;
const KV_BACKFILLED: &str = "visit_history_backfilled_v1";

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisitHistoryItem {
    pub item_key: String,
    pub kind: String,
    pub item_id: String,
    pub title: String,
    pub source_name: String,
    pub source_id: String,
    pub cover_url: String,
    pub link: String,
    pub origin: String,
    pub visited_at: i64,
    pub progress: f64,
    pub position_sec: f64,
    pub duration_sec: f64,
    pub page: i64,
    pub total_pages: i64,
    pub chapter: String,
    pub completed: bool,
    pub is_bookmarked: bool,
    #[serde(default)]
    pub summary: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisitHistoryCounts {
    pub all: i64,
    pub article: i64,
    pub podcast: i64,
    pub video: i64,
    pub book: i64,
    pub unfinished: i64,
}

pub fn item_key(kind: &str, item_id: &str) -> String {
    format!("{kind}:{item_id}")
}

pub fn normalize_ms(ts: i64) -> i64 {
    if ts > 0 && ts < 10_000_000_000 {
        ts * 1000
    } else {
        ts
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn ensure_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS visit_history (
            item_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            item_id TEXT NOT NULL,
            title TEXT NOT NULL,
            source_name TEXT NOT NULL DEFAULT '',
            source_id TEXT NOT NULL DEFAULT '',
            cover_url TEXT NOT NULL DEFAULT '',
            link TEXT NOT NULL DEFAULT '',
            origin TEXT NOT NULL DEFAULT '',
            visited_at INTEGER NOT NULL,
            progress REAL NOT NULL DEFAULT 0.0,
            position_sec REAL NOT NULL DEFAULT 0.0,
            duration_sec REAL NOT NULL DEFAULT 0.0,
            page INTEGER NOT NULL DEFAULT 0,
            total_pages INTEGER NOT NULL DEFAULT 0,
            chapter TEXT NOT NULL DEFAULT '',
            completed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_visit_history_visited
            ON visit_history(visited_at DESC, item_key ASC);
        CREATE INDEX IF NOT EXISTS idx_visit_history_kind
            ON visit_history(kind, visited_at DESC);
        ",
    )?;
    let _ = conn.execute(
        "ALTER TABLE visit_history ADD COLUMN summary TEXT NOT NULL DEFAULT ''",
        [],
    );
    Ok(())
}

fn strip_html_plain(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(600));
    let mut in_tag = false;
    let mut prev_space = true;
    for ch in raw.chars() {
        match ch {
            '<' => {
                in_tag = true;
                if !prev_space {
                    out.push(' ');
                    prev_space = true;
                }
            }
            '>' => in_tag = false,
            _ if in_tag => {}
            c if c.is_whitespace() => {
                if !prev_space {
                    out.push(' ');
                    prev_space = true;
                }
            }
            c => {
                out.push(c);
                prev_space = false;
                if out.chars().count() >= 320 {
                    break;
                }
            }
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn excerpt_from_article_fields(summary: &str, content_html: Option<&str>) -> String {
    let s = strip_html_plain(summary);
    if s.chars().count() >= 80 {
        return s.chars().take(260).collect();
    }
    if let Some(html) = content_html {
        let body = strip_html_plain(html);
        if body.chars().count() > s.chars().count() {
            return body.chars().take(260).collect();
        }
    }
    s.chars().take(260).collect()
}

fn classify_episode_kind(video_id: Option<&str>, platform: Option<&str>, link: Option<&str>) -> &'static str {
    if video_id.is_some_and(|v| !v.trim().is_empty()) {
        return "video";
    }
    if let Some(p) = platform.map(|s| s.trim().to_ascii_lowercase()) {
        if matches!(p.as_str(), "youtube" | "bilibili" | "vimeo" | "twitter" | "ted") {
            return "video";
        }
    }
    if let Some(u) = link.map(|s| s.trim().to_ascii_lowercase()) {
        if u.contains("youtube.com/watch")
            || u.contains("youtu.be/")
            || u.contains("bilibili.com/video")
            || u.contains("ted.com/talks")
        {
            return "video";
        }
    }
    "podcast"
}

fn compute_episode_completed(progress_sec: f64, duration_sec: f64, watched_override: Option<&str>) -> bool {
    match watched_override {
        Some("done") => true,
        Some("unseen") => false,
        _ => duration_sec > 0.0 && progress_sec >= duration_sec * 0.92,
    }
}

fn compute_episode_ratio(progress_sec: f64, duration_sec: f64, completed: bool) -> f64 {
    if completed {
        return 1.0;
    }
    if duration_sec > 0.0 && progress_sec > 0.0 {
        (progress_sec / duration_sec).clamp(0.0, 0.99)
    } else {
        0.0
    }
}

fn article_display_title(article: &RssArticle) -> String {
    article
        .rewrite_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| article.title_zh.as_deref().map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| article.title.trim())
        .to_string()
}

fn day_hour_to_ms(day: &str, hour: i64, fallback_ms: i64) -> i64 {
    let Ok(date) = NaiveDate::parse_from_str(day.trim(), "%Y-%m-%d") else {
        return fallback_ms;
    };
    let h = hour.clamp(0, 23) as u32;
    if let Some(naive_dt) = date.and_hms_opt(h, 0, 0) {
        if let Some(dt) = chrono::Local.from_local_datetime(&naive_dt).earliest() {
            return dt.timestamp_millis().min(now_ms());
        }
        return naive_dt.and_utc().timestamp_millis().min(now_ms());
    }
    fallback_ms
}

fn prune_excess(conn: &Connection) -> Result<()> {
    conn.execute(
        "DELETE FROM visit_history
         WHERE item_key NOT IN (
             SELECT item_key FROM visit_history
             ORDER BY visited_at DESC, item_key ASC
             LIMIT ?1
         )",
        params![MAX_VISIT_HISTORY_ROWS as i64],
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn upsert_ignore(
    conn: &Connection,
    kind: &str,
    item_id: &str,
    title: &str,
    source_name: &str,
    source_id: &str,
    cover_url: &str,
    link: &str,
    origin: &str,
    visited_at: i64,
    progress: f64,
    position_sec: f64,
    duration_sec: f64,
    page: i64,
    total_pages: i64,
    chapter: &str,
    completed: bool,
) -> Result<()> {
    let id = item_id.trim();
    if id.is_empty() || visited_at <= 0 {
        return Ok(());
    }
    let key = item_key(kind, id);
    let clean_title = if title.trim().is_empty() { id } else { title.trim() };
    conn.execute(
        "INSERT OR IGNORE INTO visit_history(
            item_key, kind, item_id, title, source_name, source_id, cover_url, link, origin,
            visited_at, progress, position_sec, duration_sec, page, total_pages, chapter, completed
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
        params![
            key,
            kind,
            id,
            clean_title,
            source_name.trim(),
            source_id.trim(),
            cover_url.trim(),
            link.trim(),
            origin.trim(),
            normalize_ms(visited_at),
            progress.clamp(0.0, 1.0),
            position_sec.max(0.0),
            duration_sec.max(0.0),
            page.max(0),
            total_pages.max(0),
            chapter.trim(),
            i64::from(completed),
        ],
    )?;
    Ok(())
}

fn backfill_articles(conn: &Connection) -> Result<()> {
    let mut stmt = conn.prepare(
        "SELECT a.id,
                COALESCE(NULLIF(a.rewrite_title,''), NULLIF(a.title_zh,''), a.title),
                COALESCE(NULLIF(a.source_name,''), a.source_id),
                a.source_id,
                COALESCE(a.image,''),
                COALESCE(a.link,''),
                COALESCE(a.origin,''),
                r.read_at
         FROM read_state r
         JOIN articles a ON a.id = r.article_id
         ORDER BY r.read_at DESC
         LIMIT 600",
    )?;
    let rows: Vec<(String, String, String, String, String, String, String, i64)> = stmt
        .query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
            ))
        })?
        .filter_map(|r| r.ok())
        .collect();
    drop(stmt);
    for (id, title, source_name, source_id, cover_url, link, origin, read_at) in rows {
        let _ = upsert_ignore(
            conn,
            "article",
            &id,
            &title,
            &source_name,
            &source_id,
            &cover_url,
            &link,
            &origin,
            normalize_ms(read_at),
            1.0,
            0.0,
            0.0,
            0,
            0,
            "",
            true,
        );
    }
    Ok(())
}

struct BackfillEpisode {
    id: String,
    kind: &'static str,
    title: String,
    source_name: String,
    source_id: String,
    cover_url: String,
    link: String,
    origin: String,
    visited_at: i64,
    progress_sec: f64,
    duration_sec: f64,
    completed: bool,
}

fn collect_backfill_episodes(state: &SipState, show_names: &BTreeMap<String, String>) -> Vec<BackfillEpisode> {
    let conn = state.subcast.db.lock();
    let mut listen_times: HashMap<String, (String, i64)> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT episode_id, day, hour FROM listens ORDER BY day DESC, hour DESC",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        }) {
            for (ep_id, day, hour) in rows.flatten() {
                listen_times.entry(ep_id).or_insert((day, hour));
            }
        }
    }
    let now = now_ms();
    let mut out = Vec::new();
    let sql = "SELECT e.id,
                      COALESCE(NULLIF(e.user_title,''), e.title),
                      e.show_id,
                      COALESCE(s.title,''),
                      COALESCE(NULLIF(e.cover,''), COALESCE(s.cover,'')),
                      COALESCE(e.link,''),
                      COALESCE(e.origin,''),
                      e.video_id,
                      e.platform,
                      COALESCE(e.published, 0),
                      COALESCE(e.duration, 0.0),
                      COALESCE(e.progress, 0.0),
                      e.watched_override
               FROM episodes e
               LEFT JOIN shows s ON s.id = e.show_id
               WHERE e.progress > 0 OR e.watched_override = 'done'
                  OR EXISTS (SELECT 1 FROM listens l WHERE l.episode_id = e.id)";
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, Option<String>>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, i64>(9)?,
                r.get::<_, f64>(10)?,
                r.get::<_, f64>(11)?,
                r.get::<_, Option<String>>(12)?,
            ))
        }) {
            for (
                id,
                title,
                show_id,
                show_title,
                cover_url,
                link,
                origin,
                video_id,
                platform,
                published,
                duration_sec,
                progress_sec,
                watched_override,
            ) in rows.flatten()
            {
                let kind = classify_episode_kind(
                    video_id.as_deref(),
                    platform.as_deref(),
                    Some(link.as_str()),
                );
                let fallback_ms = if published > 0 {
                    normalize_ms(published).min(now)
                } else {
                    now - 86_400_000 * 7
                };
                let visited_at = listen_times
                    .get(&id)
                    .map(|(day, hour)| day_hour_to_ms(day, *hour, fallback_ms))
                    .unwrap_or(fallback_ms);
                let completed = compute_episode_completed(
                    progress_sec,
                    duration_sec,
                    watched_override.as_deref(),
                );
                let source_name = show_names
                    .get(&show_id)
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| {
                        if show_title.trim().is_empty() {
                            if origin == "local" {
                                "本地导入".to_string()
                            } else {
                                "音视频".to_string()
                            }
                        } else {
                            show_title
                        }
                    });
                out.push(BackfillEpisode {
                    id,
                    kind,
                    title,
                    source_name,
                    source_id: show_id,
                    cover_url,
                    link,
                    origin,
                    visited_at,
                    progress_sec,
                    duration_sec,
                    completed,
                });
            }
        }
    }
    out.sort_by(|a, b| b.visited_at.cmp(&a.visited_at));
    out.truncate(300);
    out
}

pub fn ensure_backfilled(state: &SipState) -> Result<()> {
    let (already, show_names) = {
        let db = state.rss_db.lock();
        ensure_schema(db.conn())?;
        let done = db.get_kv(KV_BACKFILLED).as_deref() == Some("1");
        let names = if done {
            BTreeMap::new()
        } else {
            db.get_media_show_names()
        };
        (done, names)
    };
    if already {
        return Ok(());
    }

    let episodes = collect_backfill_episodes(state, &show_names);
    let books: Vec<BookItem> = state
        .book_db
        .lock()
        .list_books()
        .unwrap_or_default()
        .into_iter()
        .filter(|b| b.last_read_at > 0)
        .collect();
    let mut books = books;
    books.sort_by(|a, b| b.last_read_at.cmp(&a.last_read_at));
    books.truncate(150);

    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_schema(conn)?;
    let _ = backfill_articles(conn);
    for ep in episodes {
        let ratio = compute_episode_ratio(ep.progress_sec, ep.duration_sec, ep.completed);
        let _ = upsert_ignore(
            conn,
            ep.kind,
            &ep.id,
            &ep.title,
            &ep.source_name,
            &ep.source_id,
            &ep.cover_url,
            &ep.link,
            &ep.origin,
            ep.visited_at,
            ratio,
            ep.progress_sec,
            ep.duration_sec,
            0,
            0,
            "",
            ep.completed,
        );
    }
    for bk in books {
        let completed = bk.status == "finished" || bk.progress_fraction >= 0.99;
        let _ = upsert_ignore(
            conn,
            "book",
            &bk.id,
            &bk.title,
            &bk.author,
            &bk.source_tag,
            "",
            "",
            &bk.format,
            normalize_ms(bk.last_read_at),
            if completed { 1.0 } else { bk.progress_fraction },
            0.0,
            0.0,
            bk.last_page,
            bk.total_pages,
            &bk.current_chapter,
            completed,
        );
    }
    let _ = prune_excess(conn);
    let _ = db.set_kv(KV_BACKFILLED, "1");
    Ok(())
}

#[inline(never)]
pub fn record_article_visit(
    state: &SipState,
    article: &RssArticle,
    progress_opt: Option<f64>,
    completed_opt: Option<bool>,
) -> Result<()> {
    if article.id.trim().is_empty() || article.id.starts_with("preview:") {
        return Ok(());
    }
    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_schema(conn)?;
    let key = item_key("article", &article.id);
    let title = article_display_title(article);
    let source_name = if article.source_name.trim().is_empty() {
        article.source_id.as_str()
    } else {
        article.source_name.as_str()
    };
    let cover_url = article.image.as_deref().unwrap_or("");
    let summary = excerpt_from_article_fields(&article.summary, article.content_html.as_deref());
    let visited_at = now_ms();
    let init_progress = progress_opt.unwrap_or(0.0).clamp(0.0, 1.0);
    let init_completed = completed_opt.unwrap_or(false) || init_progress >= 0.95;

    conn.execute(
        "INSERT INTO visit_history(
            item_key, kind, item_id, title, source_name, source_id, cover_url, link, origin,
            visited_at, progress, position_sec, duration_sec, page, total_pages, chapter, completed, summary
         ) VALUES (?1,'article',?2,?3,?4,?5,?6,?7,?8,?9,?10,0.0,0.0,0,0,'',?11,?14)
         ON CONFLICT(item_key) DO UPDATE SET
            title = CASE WHEN excluded.title != '' THEN excluded.title ELSE visit_history.title END,
            source_name = CASE WHEN excluded.source_name != '' THEN excluded.source_name ELSE visit_history.source_name END,
            source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE visit_history.source_id END,
            cover_url = CASE WHEN excluded.cover_url != '' THEN excluded.cover_url ELSE visit_history.cover_url END,
            link = CASE WHEN excluded.link != '' THEN excluded.link ELSE visit_history.link END,
            origin = CASE WHEN excluded.origin != '' THEN excluded.origin ELSE visit_history.origin END,
            visited_at = MAX(visit_history.visited_at, excluded.visited_at),
            progress = CASE WHEN ?12 IS NOT NULL THEN MAX(visit_history.progress, excluded.progress) ELSE visit_history.progress END,
            completed = CASE
                WHEN ?13 IS NOT NULL THEN MAX(visit_history.completed, excluded.completed)
                WHEN excluded.progress >= 0.95 THEN 1
                ELSE visit_history.completed
            END,
            summary = CASE WHEN length(excluded.summary) > length(visit_history.summary) THEN excluded.summary ELSE visit_history.summary END",
        params![
            key,
            article.id.trim(),
            title,
            source_name.trim(),
            article.source_id.trim(),
            cover_url.trim(),
            article.link.trim(),
            article.origin.trim(),
            visited_at,
            init_progress,
            i64::from(init_completed),
            progress_opt,
            completed_opt.map(i64::from),
            summary,
        ],
    )?;
    let _ = prune_excess(conn);
    Ok(())
}

#[inline(never)]
pub fn mark_article_completed(state: &SipState, article_id: &str, completed: bool) -> Result<()> {
    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_schema(conn)?;
    let key = item_key("article", article_id.trim());
    conn.execute(
        "UPDATE visit_history
         SET completed = ?2,
             progress = CASE WHEN ?2 = 1 THEN 1.0 WHEN progress >= 0.99 THEN 0.0 ELSE progress END
         WHERE item_key = ?1",
        params![key, i64::from(completed)],
    )?;
    Ok(())
}

struct EpisodeSnapshot {
    id: String,
    kind: &'static str,
    title: String,
    show_id: String,
    show_title: String,
    cover_url: String,
    link: String,
    origin: String,
    progress_sec: f64,
    duration_sec: f64,
    watched_override: Option<String>,
}

fn load_episode_snapshot(state: &SipState, episode_id: &str) -> Option<EpisodeSnapshot> {
    let conn = state.subcast.db.lock();
    let ep = subcast_core::db::get_episode_resolved(&conn, episode_id).ok()??;
    let show = subcast_core::db::get_show(&conn, &ep.show_id).ok().flatten();
    let show_title = show
        .as_ref()
        .map(|s| s.title.clone())
        .or(ep.show_title.clone())
        .unwrap_or_default();
    let cover_url = ep
        .cover
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| show.as_ref().and_then(|s| s.cover.clone()))
        .unwrap_or_default();
    let kind = classify_episode_kind(
        ep.video_id.as_deref(),
        ep.platform.as_deref(),
        ep.link.as_deref(),
    );
    Some(EpisodeSnapshot {
        id: ep.id,
        kind,
        title: ep.title,
        show_id: ep.show_id,
        show_title,
        cover_url,
        link: ep.link.unwrap_or_default(),
        origin: ep.origin,
        progress_sec: ep.progress,
        duration_sec: ep.duration.unwrap_or(0.0),
        watched_override: ep.watched_override,
    })
}

fn upsert_episode_snapshot(
    state: &SipState,
    ep: &EpisodeSnapshot,
    seconds_override: Option<f64>,
    duration_override: Option<f64>,
    completed_override: Option<bool>,
) -> Result<()> {
    let position_sec = seconds_override.unwrap_or(ep.progress_sec).max(0.0);
    let duration_sec = duration_override
        .filter(|d| d.is_finite() && *d > 0.0)
        .unwrap_or(ep.duration_sec)
        .max(0.0);
    let completed = completed_override.unwrap_or_else(|| {
        compute_episode_completed(position_sec, duration_sec, ep.watched_override.as_deref())
    });
    let progress = compute_episode_ratio(position_sec, duration_sec, completed);

    let db = state.rss_db.lock();
    let show_names = db.get_media_show_names();
    let source_name = show_names
        .get(&ep.show_id)
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if ep.show_title.trim().is_empty() {
                if ep.origin == "local" {
                    "本地导入".to_string()
                } else {
                    "音视频".to_string()
                }
            } else {
                ep.show_title.clone()
            }
        });
    let conn = db.conn();
    ensure_schema(conn)?;
    let key = item_key(ep.kind, &ep.id);
    let visited_at = now_ms();
    conn.execute(
        "INSERT INTO visit_history(
            item_key, kind, item_id, title, source_name, source_id, cover_url, link, origin,
            visited_at, progress, position_sec, duration_sec, page, total_pages, chapter, completed
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,0,0,'',?14)
         ON CONFLICT(item_key) DO UPDATE SET
            kind = excluded.kind,
            title = CASE WHEN excluded.title != '' THEN excluded.title ELSE visit_history.title END,
            source_name = CASE WHEN excluded.source_name != '' THEN excluded.source_name ELSE visit_history.source_name END,
            source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE visit_history.source_id END,
            cover_url = CASE WHEN excluded.cover_url != '' THEN excluded.cover_url ELSE visit_history.cover_url END,
            link = CASE WHEN excluded.link != '' THEN excluded.link ELSE visit_history.link END,
            origin = CASE WHEN excluded.origin != '' THEN excluded.origin ELSE visit_history.origin END,
            visited_at = MAX(visit_history.visited_at, excluded.visited_at),
            progress = excluded.progress,
            position_sec = excluded.position_sec,
            duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE visit_history.duration_sec END,
            completed = excluded.completed",
        params![
            key,
            ep.kind,
            ep.id,
            ep.title.trim(),
            source_name.trim(),
            ep.show_id.trim(),
            ep.cover_url.trim(),
            ep.link.trim(),
            ep.origin.trim(),
            visited_at,
            progress,
            position_sec,
            duration_sec,
            i64::from(completed),
        ],
    )?;
    let _ = prune_excess(conn);
    Ok(())
}

#[inline(never)]
pub fn record_episode_visit(state: &SipState, episode_id: &str) -> Result<()> {
    if let Some(ep) = load_episode_snapshot(state, episode_id) {
        upsert_episode_snapshot(state, &ep, None, None, None)?;
    }
    Ok(())
}

#[inline(never)]
pub fn update_episode_progress(
    state: &SipState,
    episode_id: &str,
    seconds: f64,
    duration: Option<f64>,
    completed: bool,
) -> Result<()> {
    if let Some(ep) = load_episode_snapshot(state, episode_id) {
        upsert_episode_snapshot(
            state,
            &ep,
            Some(seconds),
            duration,
            if completed { Some(true) } else { None },
        )?;
    }
    Ok(())
}

#[inline(never)]
pub fn update_episode_watched(
    state: &SipState,
    episode_id: &str,
    watched: Option<&str>,
) -> Result<()> {
    if let Some(ep) = load_episode_snapshot(state, episode_id) {
        let completed_override = match watched {
            Some("done") => Some(true),
            Some("unseen") => Some(false),
            _ => None,
        };
        let db = state.rss_db.lock();
        let conn = db.conn();
        ensure_schema(conn)?;
        let key = item_key(ep.kind, &ep.id);
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM visit_history WHERE item_key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?;
        drop(db);
        if exists.is_some() {
            upsert_episode_snapshot(state, &ep, None, None, completed_override)?;
        }
    }
    Ok(())
}

#[inline(never)]
pub fn record_book_visit(state: &SipState, book: &BookItem) -> Result<()> {
    if book.id.trim().is_empty() {
        return Ok(());
    }
    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_schema(conn)?;
    let key = item_key("book", &book.id);
    let completed = book.status == "finished" || book.progress_fraction >= 0.99;
    let progress = if completed {
        1.0
    } else {
        book.progress_fraction.clamp(0.0, 0.99)
    };
    conn.execute(
        "INSERT INTO visit_history(
            item_key, kind, item_id, title, source_name, source_id, cover_url, link, origin,
            visited_at, progress, position_sec, duration_sec, page, total_pages, chapter, completed
         ) VALUES (?1,'book',?2,?3,?4,?5,'','',?6,?7,?8,0.0,0.0,?9,?10,?11,?12)
         ON CONFLICT(item_key) DO UPDATE SET
            title = CASE WHEN excluded.title != '' THEN excluded.title ELSE visit_history.title END,
            source_name = CASE WHEN excluded.source_name != '' THEN excluded.source_name ELSE visit_history.source_name END,
            source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE visit_history.source_id END,
            origin = CASE WHEN excluded.origin != '' THEN excluded.origin ELSE visit_history.origin END,
            visited_at = MAX(visit_history.visited_at, excluded.visited_at),
            progress = MAX(visit_history.progress, excluded.progress),
            page = CASE WHEN excluded.page > 0 THEN excluded.page ELSE visit_history.page END,
            total_pages = CASE WHEN excluded.total_pages > 0 THEN excluded.total_pages ELSE visit_history.total_pages END,
            chapter = CASE WHEN excluded.chapter != '' THEN excluded.chapter ELSE visit_history.chapter END,
            completed = MAX(visit_history.completed, excluded.completed)",
        params![
            key,
            book.id.trim(),
            book.title.trim(),
            book.author.trim(),
            book.source_tag.trim(),
            book.format.trim(),
            now_ms(),
            progress,
            book.last_page.max(0),
            book.total_pages.max(0),
            book.current_chapter.trim(),
            i64::from(completed),
        ],
    )?;
    let _ = prune_excess(conn);
    Ok(())
}

#[inline(never)]
pub fn update_book_progress(
    state: &SipState,
    book_id: &str,
    fraction: f64,
    page: i64,
    total_pages: i64,
    chapter: &str,
) -> Result<()> {
    let book = state.book_db.lock().get_book(book_id).ok().flatten();
    if let Some(bk) = book {
        let mut updated = bk;
        updated.progress_fraction = fraction.max(updated.progress_fraction);
        updated.last_page = page;
        if total_pages > 0 {
            updated.total_pages = total_pages;
        }
        if !chapter.trim().is_empty() {
            updated.current_chapter = chapter.trim().to_string();
        }
        if fraction >= 0.99 {
            updated.status = "finished".to_string();
        }
        record_book_visit(state, &updated)?;
    }
    Ok(())
}

#[inline(never)]
pub fn record_from_payload(state: &SipState, payload: &Value) -> Result<Value> {
    let kind = payload
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("article")
        .trim();
    let item_id = payload
        .get("itemId")
        .or_else(|| payload.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 itemId"))?;
    match kind {
        "article" => {
            let progress = payload.get("progress").and_then(Value::as_f64);
            let completed = payload.get("completed").and_then(Value::as_bool);
            if let Some(article) = state.rss_read().get_article(item_id)? {
                record_article_visit(state, &article, progress, completed)?;
            } else {
                let db = state.rss_db.lock();
                let conn = db.conn();
                ensure_schema(conn)?;
                let key = item_key("article", item_id);
                let p = progress.unwrap_or(0.0).clamp(0.0, 1.0);
                let done = completed.unwrap_or(false) || p >= 0.95;
                conn.execute(
                    "UPDATE visit_history
                     SET progress = MAX(progress, ?2),
                         completed = CASE WHEN ?3 = 1 THEN 1 ELSE completed END,
                         visited_at = MAX(visited_at, ?4)
                     WHERE item_key = ?1",
                    params![key, p, i64::from(done), now_ms()],
                )?;
            }
        }
        "podcast" | "video" => {
            record_episode_visit(state, item_id)?;
        }
        "book" => {
            if let Some(bk) = state.book_db.lock().get_book(item_id)? {
                record_book_visit(state, &bk)?;
            }
        }
        _ => {}
    }
    Ok(json!({ "ok": true }))
}

fn load_matching_rows(conn: &Connection, query: &str) -> Result<Vec<VisitHistoryItem>> {
    let trimmed = query.trim();
    let sql = if trimmed.is_empty() {
        "SELECT item_key, kind, item_id, title, source_name, source_id, cover_url, link, origin,
                visited_at, progress, position_sec, duration_sec, page, total_pages, chapter, completed, summary
         FROM visit_history
         ORDER BY visited_at DESC, item_key ASC"
            .to_string()
    } else {
        "SELECT item_key, kind, item_id, title, source_name, source_id, cover_url, link, origin,
                visited_at, progress, position_sec, duration_sec, page, total_pages, chapter, completed, summary
         FROM visit_history
         WHERE lower(title) LIKE lower(?1)
            OR lower(source_name) LIKE lower(?1)
            OR lower(chapter) LIKE lower(?1)
            OR lower(link) LIKE lower(?1)
            OR lower(summary) LIKE lower(?1)
         ORDER BY visited_at DESC, item_key ASC"
            .to_string()
    };
    let mut stmt = conn.prepare(&sql)?;
    let mapper = |r: &rusqlite::Row<'_>| {
        Ok(VisitHistoryItem {
            item_key: r.get(0)?,
            kind: r.get(1)?,
            item_id: r.get(2)?,
            title: r.get(3)?,
            source_name: r.get(4)?,
            source_id: r.get(5)?,
            cover_url: r.get(6)?,
            link: r.get(7)?,
            origin: r.get(8)?,
            visited_at: r.get(9)?,
            progress: r.get(10)?,
            position_sec: r.get(11)?,
            duration_sec: r.get(12)?,
            page: r.get(13)?,
            total_pages: r.get(14)?,
            chapter: r.get(15)?,
            completed: r.get::<_, i64>(16)? != 0,
            is_bookmarked: false,
            summary: r.get(17)?,
        })
    };
    let rows = if trimmed.is_empty() {
        stmt.query_map([], mapper)?.filter_map(|r| r.ok()).collect()
    } else {
        let pattern = format!("%{trimmed}%");
        stmt.query_map(params![pattern], mapper)?
            .filter_map(|r| r.ok())
            .collect()
    };
    Ok(rows)
}

#[inline(never)]
pub fn list(state: &SipState, payload: &Value) -> Result<Value> {
    let _ = ensure_backfilled(state);
    let kind_filter = payload
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("all")
        .trim()
        .to_ascii_lowercase();
    let query = payload.get("query").and_then(Value::as_str).unwrap_or("");
    let unfinished_only = payload
        .get("unfinishedOnly")
        .or_else(|| payload.get("unfinished_only"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let limit = payload
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(60)
        .clamp(1, 200) as usize;
    let offset = payload.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;

    let all_rows = {
        let db = state.rss_db.lock();
        ensure_schema(db.conn())?;
        load_matching_rows(db.conn(), query)?
    };

    let mut counts = VisitHistoryCounts::default();
    for item in &all_rows {
        counts.all += 1;
        match item.kind.as_str() {
            "article" => counts.article += 1,
            "podcast" => counts.podcast += 1,
            "video" => counts.video += 1,
            "book" => counts.book += 1,
            _ => {}
        }
        if !item.completed {
            counts.unfinished += 1;
        }
    }

    let filtered: Vec<VisitHistoryItem> = all_rows
        .into_iter()
        .filter(|item| {
            if kind_filter != "all" && !kind_filter.is_empty() && item.kind != kind_filter {
                return false;
            }
            if unfinished_only && item.completed {
                return false;
            }
            true
        })
        .collect();

    let total = filtered.len();
    let mut page_items: Vec<VisitHistoryItem> =
        filtered.into_iter().skip(offset).take(limit).collect();

    let has_books = page_items.iter().any(|i| i.kind == "book");
    let book_covers: HashSet<String> = if has_books {
        state
            .book_db
            .lock()
            .list_books()
            .unwrap_or_default()
            .into_iter()
            .filter(|b| b.cover_path.as_deref().is_some_and(|p| !p.trim().is_empty()))
            .map(|b| b.id)
            .collect()
    } else {
        HashSet::new()
    };

    let (bookmarked_articles, article_summaries): (HashSet<String>, HashMap<String, String>) = {
        let art_ids: Vec<String> = page_items
            .iter()
            .filter(|i| i.kind == "article")
            .map(|i| i.item_id.clone())
            .collect();
        if art_ids.is_empty() {
            (HashSet::new(), HashMap::new())
        } else {
            let db = state.rss_db.lock();
            let mut set = HashSet::new();
            let mut summaries = HashMap::new();
            for id in art_ids {
                if db.article_is_bookmarked(&id).unwrap_or(false) {
                    set.insert(id.clone());
                }
                if let Ok(Some((sum, html))) = db.conn().query_row(
                    "SELECT COALESCE(summary,''), content_html FROM articles WHERE id = ?1",
                    params![&id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                ).optional() {
                    let rich = excerpt_from_article_fields(&sum, html.as_deref());
                    if !rich.is_empty() {
                        summaries.insert(id, rich);
                    }
                }
            }
            (set, summaries)
        }
    };

    let fav_episodes: HashSet<String> = {
        let ep_ids: Vec<String> = page_items
            .iter()
            .filter(|i| i.kind == "podcast" || i.kind == "video")
            .map(|i| i.item_id.clone())
            .collect();
        if ep_ids.is_empty() {
            HashSet::new()
        } else {
            let conn = state.subcast.db.lock();
            let mut set = HashSet::new();
            for id in ep_ids {
                if subcast_core::db::get_blob(&conn, &id, "fav")
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some("1")
                {
                    set.insert(id);
                }
            }
            set
        }
    };

    for item in &mut page_items {
        match item.kind.as_str() {
            "book" => {
                if book_covers.contains(&item.item_id) {
                    item.cover_url = state.book_server.cover_url(&item.item_id);
                }
            }
            "article" => {
                item.is_bookmarked = bookmarked_articles.contains(&item.item_id);
                if item.summary.chars().count() < 80 {
                    if let Some(rich) = article_summaries.get(&item.item_id) {
                        if rich.chars().count() > item.summary.chars().count() {
                            item.summary = rich.clone();
                        }
                    }
                }
            }
            "podcast" | "video" => {
                item.is_bookmarked = fav_episodes.contains(&item.item_id);
            }
            _ => {}
        }
    }

    let has_more = offset + page_items.len() < total;
    Ok(json!({
        "items": page_items,
        "total": total,
        "hasMore": has_more,
        "counts": counts,
    }))
}

#[inline(never)]
pub fn remove(state: &SipState, payload: &Value) -> Result<Value> {
    let key = payload
        .get("itemKey")
        .or_else(|| payload.get("item_key"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 itemKey"))?;
    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_schema(conn)?;
    let deleted = conn.execute("DELETE FROM visit_history WHERE item_key = ?1", params![key])?;
    Ok(json!({ "ok": true, "removed": deleted > 0 }))
}

#[inline(never)]
pub fn clear(state: &SipState, payload: &Value) -> Result<Value> {
    let kind = payload
        .get("kind")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s != "all");
    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_schema(conn)?;
    let deleted = if let Some(k) = kind {
        conn.execute("DELETE FROM visit_history WHERE kind = ?1", params![k])?
    } else {
        conn.execute("DELETE FROM visit_history", [])?
    };
    let _ = db.set_kv(KV_BACKFILLED, "1");
    Ok(json!({ "ok": true, "cleared": deleted }))
}

#[inline(never)]
pub fn dispatch(state: &SipState, path: &str, payload: &Value) -> Result<Value> {
    match path {
        "/history/list" => list(state, payload),
        "/history/remove" => remove(state, payload),
        "/history/clear" => clear(state, payload),
        "/history/record" => record_from_payload(state, payload),
        _ => Err(anyhow!("未知历史接口：{path}")),
    }
}

#[inline(never)]
pub fn dispatch_json(path: &str, body: &str) -> Result<String> {
    let state = SipState::global()?;
    let payload: Value = if body.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(body).map_err(|e| anyhow!("请求 JSON 解析失败：{e}"))?
    };
    let val = dispatch(&state, path, &payload)?;
    Ok(serde_json::to_string(&val)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_state(name: &str) -> (tempfile::TempDir, SipState) {
        let dir = tempfile::Builder::new().prefix(name).tempdir().unwrap();
        let state = crate::test_state::make_test_state(dir.path());
        (dir, state)
    }

    fn sample_article(id: &str, title: &str, source_name: &str) -> RssArticle {
        RssArticle {
            id: id.to_string(),
            source_id: "src-1".to_string(),
            source_name: source_name.to_string(),
            origin: "personal".to_string(),
            title: title.to_string(),
            link: format!("https://example.com/{id}"),
            published_ts: 1_700_000_000,
            ..Default::default()
        }
    }

    #[test]
    fn records_filters_searches_and_removes_without_deleting_source() -> Result<()> {
        let (_dir, state) = new_state("visit-history");
        let art1 = sample_article("a1", "SpaceX 轨道卫星计划", "小互");
        let art2 = sample_article("a2", "Rust 异步运行时深析", "技术周刊");
        state.rss_db.lock().upsert_articles(&[art1.clone(), art2.clone()])?;

        record_article_visit(&state, &art1, None, None)?;
        record_article_visit(&state, &art2, Some(1.0), Some(true))?;

        let all = list(&state, &json!({}))?;
        assert_eq!(all["total"], 2);
        assert_eq!(all["counts"]["article"], 2);
        assert_eq!(all["counts"]["unfinished"], 1);

        let unfinished = list(&state, &json!({ "unfinishedOnly": true }))?;
        assert_eq!(unfinished["total"], 1);
        assert_eq!(unfinished["items"][0]["itemId"], "a1");

        let searched = list(&state, &json!({ "query": "spacex" }))?;
        assert_eq!(searched["total"], 1);
        assert_eq!(searched["items"][0]["itemId"], "a1");

        remove(&state, &json!({ "itemKey": "article:a1" }))?;
        let after = list(&state, &json!({}))?;
        assert_eq!(after["total"], 1);
        assert!(state.rss_read().get_article("a1")?.is_some());

        clear(&state, &json!({ "kind": "article" }))?;
        assert_eq!(list(&state, &json!({}))?["total"], 0);
        Ok(())
    }

    #[test]
    fn backfill_imports_read_articles_and_caps_rows() -> Result<()> {
        let (_dir, state) = new_state("visit-history-backfill");
        let art = sample_article("b1", "往期精读文章", "乔木精选");
        {
            let mut db = state.rss_db.lock();
            db.upsert_articles(&[art.clone()])?;
            db.set_read("b1", true)?;
        }
        let res = list(&state, &json!({}))?;
        assert_eq!(res["total"], 1);
        assert_eq!(res["items"][0]["itemId"], "b1");
        assert_eq!(res["items"][0]["completed"], true);

        let db = state.rss_db.lock();
        ensure_schema(db.conn())?;
        for i in 0..1025 {
            upsert_ignore(
                db.conn(),
                "article",
                &format!("cap-{i}"),
                &format!("Cap {i}"),
                "Feed",
                "f1",
                "",
                "",
                "personal",
                1_700_000_000_000 + i,
                0.2,
                0.0,
                0.0,
                0,
                0,
                "",
                false,
            )?;
        }
        prune_excess(db.conn())?;
        let count: i64 =
            db.conn()
                .query_row("SELECT COUNT(*) FROM visit_history", [], |r| r.get(0))?;
        assert_eq!(count, MAX_VISIT_HISTORY_ROWS as i64);
        Ok(())
    }

    #[test]
    fn classifies_podcast_and_video_correctly() {
        assert_eq!(classify_episode_kind(Some("yt123"), None, None), "video");
        assert_eq!(classify_episode_kind(None, Some("bilibili"), None), "video");
        assert_eq!(
            classify_episode_kind(None, None, Some("https://www.youtube.com/watch?v=abc")),
            "video"
        );
        assert_eq!(
            classify_episode_kind(None, Some("xiaoyuzhou"), Some("https://xiaoyuzhoufm.com/ep/1")),
            "podcast"
        );
    }

    #[test]
    fn preserves_higher_progress_and_completed_on_reopen() -> Result<()> {
        let (_dir, state) = new_state("visit-history-reopen");
        let art = sample_article("r1", "长文阅读", "Blog");
        record_article_visit(&state, &art, Some(0.65), Some(false))?;
        record_article_visit(&state, &art, None, None)?;
        let res = list(&state, &json!({}))?;
        let prog = res["items"][0]["progress"].as_f64().unwrap_or(0.0);
        assert!((prog - 0.65).abs() < 0.001);
        assert_eq!(res["items"][0]["completed"], false);

        mark_article_completed(&state, "r1", true)?;
        record_article_visit(&state, &art, None, None)?;
        let res2 = list(&state, &json!({}))?;
        assert_eq!(res2["items"][0]["completed"], true);
        Ok(())
    }
}
