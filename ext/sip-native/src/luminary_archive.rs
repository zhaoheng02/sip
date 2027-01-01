//! [INPUT]: depends on state::SipState, http_client, walk_translation, rusqlite, regex, html_escape, serde_json, luminaries::{needs_zh_translation, fnv1a_hex, now_ms}
//! [OUTPUT]: 统一「人物全档案协议（qiaomu-luminary-archive v1）」后端引擎：支持 qiaomu_archive（elon.qiaomu.ai）、silicon_valley_tech（altman/jensen/elon/jobs/thiel/bezos）、jensentalks 三种数据源解析、多源按 YouTube ID 去重互补合并、SQLite + FTS5 本地毫秒级检索、按需分页双语翻译与单期中文精读/时间戳逐字稿缓存。exports ensure_tables, archive_counts, LuminaryArchiveSource, sync, query_episodes, query_quotes, query_predictions, fetch_content
//! [POS]: Native Rust archive engine backing the 5-tab editorial Luminary monograph view
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{http_client, state::SipState};
use anyhow::{anyhow, Result};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

const ARCHIVE_SYNC_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const ARCHIVE_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryArchiveSource {
    /// "qiaomu_archive" | "silicon_valley_tech" | "jensentalks"
    pub kind: String,
    pub base_url: String,
    pub label: String,
    pub lang: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryArchiveEpisode {
    pub id: String,
    pub person_id: String,
    pub dedup_key: String,
    pub source_kind: String,
    pub slug: Option<String>,
    pub youtube_id: Option<String>,
    pub title: String,
    pub title_zh: Option<String>,
    pub channel: Option<String>,
    pub date_str: Option<String>,
    pub year: Option<i64>,
    pub duration_sec: Option<i64>,
    pub kind: Option<String>,
    pub tags: Vec<String>,
    pub description: Option<String>,
    pub url: String,
    pub thumbnail_url: Option<String>,
    pub deepread_url: Option<String>,
    pub transcript_url: Option<String>,
    pub has_transcript: bool,
    pub has_deepread: bool,
    pub is_pick: bool,
    pub pick_why: Option<String>,
    pub pick_why_zh: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryArchiveQuote {
    pub id: String,
    pub person_id: String,
    pub text_en: String,
    pub text_zh: Option<String>,
    pub year: Option<i64>,
    pub date_str: Option<String>,
    pub kind: Option<String>,
    pub source_title: Option<String>,
    pub source_url: Option<String>,
    pub youtube_id: Option<String>,
    pub timestamp_sec: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryArchivePrediction {
    pub id: String,
    pub person_id: String,
    pub claim_en: String,
    pub claim_zh: Option<String>,
    pub quote_en: Option<String>,
    pub said_date: Option<String>,
    pub deadline: Option<String>,
    /// "kept" | "late" | "missed" | "open"
    pub status: String,
    pub topic: Option<String>,
    pub outcome_en: Option<String>,
    pub outcome_zh: Option<String>,
    pub source_title: Option<String>,
    pub source_url: Option<String>,
    pub is_auto: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryArchiveTheme {
    pub key: String,
    pub title: String,
    pub title_en: Option<String>,
    pub intro: String,
    pub count: i64,
    pub peak_year: Option<i64>,
    pub freq_by_year: Vec<(i64, f64)>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryArchiveEssay {
    pub id: String,
    pub title: String,
    pub title_zh: Option<String>,
    /// "tribute" | "philosophy" | "criticism" | "essay"
    pub stance: String,
    pub summary: Option<String>,
    pub url: String,
    pub source_label: Option<String>,
    pub published_date: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryArchiveMentionedBook {
    pub title: String,
    pub title_zh: Option<String>,
    pub author: Option<String>,
    pub year: Option<i64>,
    pub note: Option<String>,
    pub quote_en: Option<String>,
    pub episode_title: Option<String>,
    pub episode_url: Option<String>,
    pub cover_url: Option<String>,
    pub detail_url: Option<String>,
    pub mention_count: Option<i64>,
    pub search_query: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryArchiveMentionedMovie {
    pub title: String,
    pub title_zh: Option<String>,
    pub meta: Option<String>,
    pub note: Option<String>,
    pub quote_en: Option<String>,
    pub episode_title: Option<String>,
    pub episode_url: Option<String>,
    pub poster_url: Option<String>,
    pub detail_url: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryArchiveSummary {
    pub person_id: String,
    pub synced_at: i64,
    pub total_episodes: usize,
    pub total_deepreads: usize,
    pub total_transcripts: usize,
    pub total_quotes: usize,
    pub total_predictions: usize,
    pub total_auto_predictions: usize,
    pub total_themes: usize,
    pub total_essays: usize,
    pub total_mentioned_books: usize,
    pub total_mentioned_movies: usize,
    pub sources: Vec<LuminaryArchiveSource>,
    pub themes: Vec<LuminaryArchiveTheme>,
    pub essays: Vec<LuminaryArchiveEssay>,
    pub mentioned_books: Vec<LuminaryArchiveMentionedBook>,
    pub mentioned_movies: Vec<LuminaryArchiveMentionedMovie>,
    pub years: Vec<i64>,
    pub kinds: Vec<String>,
    pub top_tags: Vec<(String, i64)>,
}

#[derive(Default)]
struct ParsedArchiveBundle {
    episodes: Vec<LuminaryArchiveEpisode>,
    quotes: Vec<LuminaryArchiveQuote>,
    predictions: Vec<LuminaryArchivePrediction>,
    auto_predictions: Vec<LuminaryArchivePrediction>,
    themes: Vec<LuminaryArchiveTheme>,
    essays: Vec<LuminaryArchiveEssay>,
    mentioned_books: Vec<LuminaryArchiveMentionedBook>,
    mentioned_movies: Vec<LuminaryArchiveMentionedMovie>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn fnv1a_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn needs_zh_translation(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return false;
    }
    let mut has_ascii_alpha = false;
    let mut non_ws = 0usize;
    let mut cjk = 0usize;
    for ch in t.chars() {
        if ch.is_whitespace() {
            continue;
        }
        non_ws += 1;
        if ch.is_ascii_alphabetic() {
            has_ascii_alpha = true;
        }
        if ('\u{4e00}'..='\u{9fff}').contains(&ch) || ('\u{3400}'..='\u{4dbf}').contains(&ch) {
            cjk += 1;
        }
    }
    if !has_ascii_alpha || non_ws == 0 {
        return false;
    }
    (cjk as f64) / (non_ws as f64) < 0.25
}

pub fn ensure_tables(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS luminary_archive_episodes (
            id TEXT PRIMARY KEY,
            person_id TEXT NOT NULL,
            dedup_key TEXT NOT NULL,
            source_kind TEXT NOT NULL,
            slug TEXT,
            youtube_id TEXT,
            title TEXT NOT NULL,
            title_zh TEXT,
            channel TEXT,
            date_str TEXT,
            year INTEGER,
            duration_sec INTEGER,
            kind TEXT,
            tags_json TEXT NOT NULL DEFAULT '[]',
            description TEXT,
            url TEXT NOT NULL,
            thumbnail_url TEXT,
            deepread_url TEXT,
            transcript_url TEXT,
            has_transcript INTEGER NOT NULL DEFAULT 0,
            has_deepread INTEGER NOT NULL DEFAULT 0,
            is_pick INTEGER NOT NULL DEFAULT 0,
            pick_why TEXT,
            pick_why_zh TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_lae_person_year ON luminary_archive_episodes(person_id, year DESC, date_str DESC);
        CREATE INDEX IF NOT EXISTS idx_lae_person_dedup ON luminary_archive_episodes(person_id, dedup_key);

        CREATE VIRTUAL TABLE IF NOT EXISTS luminary_archive_episodes_fts USING fts5(
            person_id UNINDEXED,
            episode_id UNINDEXED,
            title,
            title_zh,
            channel,
            tags,
            description
        );

        CREATE TABLE IF NOT EXISTS luminary_archive_quotes (
            id TEXT PRIMARY KEY,
            person_id TEXT NOT NULL,
            text_en TEXT NOT NULL,
            text_zh TEXT,
            year INTEGER,
            date_str TEXT,
            kind TEXT,
            source_title TEXT,
            source_url TEXT,
            youtube_id TEXT,
            timestamp_sec INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_laq_person_year ON luminary_archive_quotes(person_id, year DESC);

        CREATE TABLE IF NOT EXISTS luminary_archive_predictions (
            id TEXT PRIMARY KEY,
            person_id TEXT NOT NULL,
            claim_en TEXT NOT NULL,
            claim_zh TEXT,
            quote_en TEXT,
            said_date TEXT,
            deadline TEXT,
            status TEXT NOT NULL DEFAULT 'open',
            topic TEXT,
            outcome_en TEXT,
            outcome_zh TEXT,
            source_title TEXT,
            source_url TEXT,
            is_auto INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_lap_person_status ON luminary_archive_predictions(person_id, is_auto, status);

        CREATE TABLE IF NOT EXISTS luminary_archive_extras (
            person_id TEXT PRIMARY KEY,
            themes_json TEXT NOT NULL DEFAULT '[]',
            essays_json TEXT NOT NULL DEFAULT '[]',
            mentioned_books_json TEXT NOT NULL DEFAULT '[]',
            mentioned_movies_json TEXT NOT NULL DEFAULT '[]',
            sources_json TEXT NOT NULL DEFAULT '[]',
            synced_at INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS luminary_archive_content_cache (
            cache_key TEXT PRIMARY KEY,
            person_id TEXT NOT NULL,
            content_type TEXT NOT NULL,
            title TEXT,
            title_zh TEXT,
            body_markdown TEXT,
            segments_json TEXT,
            video_url TEXT,
            source_url TEXT,
            fetched_at INTEGER NOT NULL DEFAULT 0
        );
        ",
    )?;
    Ok(())
}

pub fn archive_counts(conn: &Connection) -> HashMap<String, usize> {
    let mut map = HashMap::new();
    let Ok(mut stmt) =
        conn.prepare("SELECT person_id, COUNT(*) FROM luminary_archive_episodes GROUP BY person_id")
    else {
        return map;
    };
    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
        for row in rows.flatten() {
            if row.1 > 0 {
                map.insert(row.0, row.1 as usize);
            }
        }
    }
    map
}

fn resolve_url(base: &str, raw: &str) -> String {
    let trimmed = html_escape::decode_html_entities(raw.trim()).into_owned();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return trimmed;
    }
    let clean_base = base.trim_end_matches('/');
    if trimmed.starts_with('/') {
        format!("{clean_base}{trimmed}")
    } else {
        format!("{clean_base}/{trimmed}")
    }
}

fn strip_tags_and_decode(raw: &str) -> String {
    static RE_TAGS: OnceLock<Regex> = OnceLock::new();
    static RE_WS: OnceLock<Regex> = OnceLock::new();
    let re_tags = RE_TAGS.get_or_init(|| Regex::new(r"(?s)<[^>]+>").unwrap());
    let re_ws = RE_WS.get_or_init(|| Regex::new(r"\s+").unwrap());
    let no_tags = re_tags.replace_all(raw, " ");
    let decoded = html_escape::decode_html_entities(&no_tags);
    re_ws.replace_all(decoded.trim(), " ").into_owned()
}

fn parse_year(date_str: Option<&str>) -> Option<i64> {
    static RE_YEAR: OnceLock<Regex> = OnceLock::new();
    let re = RE_YEAR.get_or_init(|| Regex::new(r"\b(19[7-9]\d|20[0-4]\d)\b").unwrap());
    date_str
        .and_then(|s| re.captures(s))
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<i64>().ok())
}

fn normalize_url_dedup(url: &str) -> String {
    let lower = url.trim().to_ascii_lowercase();
    let no_proto = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .unwrap_or(&lower);
    let no_www = no_proto.strip_prefix("www.").unwrap_or(no_proto);
    no_www.trim_end_matches('/').to_string()
}

fn make_dedup_key(youtube_id: Option<&str>, url: &str) -> String {
    if let Some(vid) = youtube_id.map(str::trim).filter(|s| !s.is_empty()) {
        format!("yt:{}", vid.to_ascii_lowercase())
    } else {
        format!("url:{}", normalize_url_dedup(url))
    }
}

fn normalize_prediction_status(raw: &str) -> String {
    let low = raw.trim().to_ascii_lowercase();
    match low.as_str() {
        "kept" | "true" | "achieved" | "done" | "已兑现" | "兑现" => "kept".to_string(),
        "late" | "delayed" | "partial" | "迟到" | "延期" => "late".to_string(),
        "missed" | "false" | "failed" | "broken" | "未兑现" | "落空" => "missed".to_string(),
        _ => "open".to_string(),
    }
}

fn normalize_kind(raw: &str) -> String {
    let trimmed = raw.trim();
    match trimmed.to_ascii_lowercase().as_str() {
        "interview" | "fireside" | "fireside chat" => "访谈".to_string(),
        "keynote" | "conference" | "talk" | "speech" | "lecture" | "commencement" => {
            "演讲".to_string()
        }
        "podcast" => "播客".to_string(),
        "testimony" | "hearing" | "deposition" => "听证会".to_string(),
        "panel" => "圆桌".to_string(),
        "earnings" | "launch" | "demo" => "发布会".to_string(),
        "tv" | "television" | "news" => "电视".to_string(),
        "" => "访谈".to_string(),
        _ => trimmed.to_string(),
    }
}

fn capture_inner(re: &Regex, text: &str) -> Option<String> {
    re.captures(text)
        .and_then(|c| c.get(1))
        .map(|m| strip_tags_and_decode(m.as_str()))
        .filter(|s| !s.is_empty())
}

fn capture_attr(re: &Regex, text: &str) -> Option<String> {
    re.captures(text)
        .and_then(|c| c.get(1))
        .map(|m| html_escape::decode_html_entities(m.as_str().trim()).into_owned())
        .filter(|s| !s.is_empty())
}

// ============================================================================
// Pure Parsers: 1. qiaomu_archive (e.g. https://elon.qiaomu.ai)
// ============================================================================

fn parse_qiaomu_episodes(person_id: &str, base: &str, json_str: &str) -> Vec<LuminaryArchiveEpisode> {
    let Ok(val) = serde_json::from_str::<Value>(json_str) else {
        return Vec::new();
    };
    let arr = val
        .get("episodes")
        .and_then(Value::as_array)
        .or_else(|| val.as_array());
    let Some(items) = arr else {
        return Vec::new();
    };
    let clean_base = base.trim_end_matches('/');
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let slug = item.get("s").and_then(Value::as_str).map(str::trim).unwrap_or("");
        let title = item.get("t").and_then(Value::as_str).map(str::trim).unwrap_or("");
        if slug.is_empty() && title.is_empty() {
            continue;
        }
        let title_zh = item
            .get("zh")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let date_str = item
            .get("d")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let year = parse_year(date_str.as_deref());
        let yt = item
            .get("y")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let channel = item
            .get("ch")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let kind = item
            .get("k")
            .and_then(Value::as_str)
            .map(normalize_kind)
            .filter(|s| !s.is_empty());
        let tags: Vec<String> = item
            .get("a")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let duration_sec = item.get("sec").and_then(Value::as_i64).filter(|d| *d > 0);
        let has_transcript = item.get("tr").and_then(Value::as_bool).unwrap_or(false);
        let has_deepread = item.get("r").and_then(Value::as_i64).unwrap_or(0) == 1
            || item.get("r").and_then(Value::as_bool).unwrap_or(false);
        let is_pick = item.get("pick").and_then(Value::as_i64).unwrap_or(0) == 1
            || item.get("pick").and_then(Value::as_bool).unwrap_or(false);
        let url = if let Some(ref y) = yt {
            format!("https://www.youtube.com/watch?v={y}")
        } else {
            format!("{clean_base}/ep/{slug}/")
        };
        let thumbnail_url = yt
            .as_ref()
            .map(|y| format!("https://i.ytimg.com/vi/{y}/hqdefault.jpg"));
        let deepread_url = if has_deepread && !slug.is_empty() {
            Some(format!("{clean_base}/ep/{slug}/index.md"))
        } else {
            None
        };
        let dedup_key = make_dedup_key(yt.as_deref(), &url);
        let id = format!("{person_id}:ep:{}", fnv1a_hex(&dedup_key));
        out.push(LuminaryArchiveEpisode {
            id,
            person_id: person_id.to_string(),
            dedup_key,
            source_kind: "qiaomu_archive".to_string(),
            slug: if slug.is_empty() { None } else { Some(slug.to_string()) },
            youtube_id: yt,
            title: if title.is_empty() {
                title_zh.clone().unwrap_or_default()
            } else {
                title.to_string()
            },
            title_zh,
            channel,
            date_str,
            year,
            duration_sec,
            kind,
            tags,
            description: None,
            url,
            thumbnail_url,
            deepread_url,
            transcript_url: None,
            has_transcript,
            has_deepread,
            is_pick,
            pick_why: None,
            pick_why_zh: None,
        });
    }
    out
}

fn parse_qiaomu_quotes_html(person_id: &str, base: &str, html: &str) -> Vec<LuminaryArchiveQuote> {
    static RE_SEC: OnceLock<Regex> = OnceLock::new();
    static RE_LI: OnceLock<Regex> = OnceLock::new();
    static RE_ZH: OnceLock<Regex> = OnceLock::new();
    static RE_EN: OnceLock<Regex> = OnceLock::new();
    static RE_SRC_TXT: OnceLock<Regex> = OnceLock::new();
    static RE_SRC_HREF: OnceLock<Regex> = OnceLock::new();

    let re_sec = RE_SEC.get_or_init(|| {
        Regex::new(r#"(?s)<section[^>]*class="[^"]*qy-year[^"]*"[^>]*id="y(\d{4})"[^>]*>(.*?)</section>"#).unwrap()
    });
    let re_li = RE_LI.get_or_init(|| Regex::new(r"(?s)<li>(.*?)</li>").unwrap());
    let re_zh = RE_ZH.get_or_init(|| Regex::new(r#"(?s)<p[^>]*class="[^"]*q-zh[^"]*"[^>]*>(.*?)</p>"#).unwrap());
    let re_en = RE_EN.get_or_init(|| Regex::new(r#"(?s)<p[^>]*class="[^"]*q-en[^"]*"[^>]*>(.*?)</p>"#).unwrap());
    let re_src_txt = RE_SRC_TXT.get_or_init(|| Regex::new(r#"(?s)<span[^>]*class="[^"]*qy-src-text[^"]*"[^>]*>(.*?)</span>"#).unwrap());
    let re_src_href = RE_SRC_HREF.get_or_init(|| Regex::new(r#"(?s)<a[^>]*class="[^"]*qy-src[^"]*"[^>]*href="([^"]+)"#).unwrap());

    let mut out = Vec::new();
    for sec in re_sec.captures_iter(html) {
        let year = sec.get(1).and_then(|m| m.as_str().parse::<i64>().ok());
        let body = sec.get(2).map(|m| m.as_str()).unwrap_or("");
        for li in re_li.captures_iter(body) {
            let chunk = li.get(1).map(|m| m.as_str()).unwrap_or("");
            let text_zh = capture_inner(re_zh, chunk);
            let text_en = capture_inner(re_en, chunk)
                .or_else(|| text_zh.clone())
                .unwrap_or_default();
            if text_en.is_empty() && text_zh.is_none() {
                continue;
            }
            let source_title = capture_inner(re_src_txt, chunk);
            let source_url = capture_attr(re_src_href, chunk).map(|u| resolve_url(base, &u));
            let key = format!("{person_id}:q:{}:{}", year.unwrap_or(0), text_en);
            out.push(LuminaryArchiveQuote {
                id: format!("{person_id}:q:{}", fnv1a_hex(&key)),
                person_id: person_id.to_string(),
                text_en,
                text_zh,
                year,
                date_str: year.map(|y| y.to_string()),
                kind: None,
                source_title,
                source_url,
                youtube_id: None,
                timestamp_sec: None,
            });
        }
    }
    out
}

fn parse_qiaomu_predictions_html(
    person_id: &str,
    base: &str,
    html: &str,
) -> Vec<LuminaryArchivePrediction> {
    static RE_CARD: OnceLock<Regex> = OnceLock::new();
    static RE_TOPIC: OnceLock<Regex> = OnceLock::new();
    static RE_SAID: OnceLock<Regex> = OnceLock::new();
    static RE_CLAIM: OnceLock<Regex> = OnceLock::new();
    static RE_QUOTE: OnceLock<Regex> = OnceLock::new();
    static RE_OUTCOME: OnceLock<Regex> = OnceLock::new();
    static RE_SRC: OnceLock<Regex> = OnceLock::new();

    let re_card = RE_CARD.get_or_init(|| {
        Regex::new(r#"(?s)<article[^>]*class="[^"]*pr-card[^"]*st-([a-z]+)[^"]*"[^>]*>(.*?)</article>"#).unwrap()
    });
    let re_topic = RE_TOPIC.get_or_init(|| Regex::new(r#"(?s)<span[^>]*class="[^"]*pr-topic[^"]*"[^>]*>(.*?)</span>"#).unwrap());
    let re_said = RE_SAID.get_or_init(|| Regex::new(r#"(?s)<time[^>]*class="[^"]*pr-said[^"]*"[^>]*>(.*?)</time>"#).unwrap());
    let re_claim = RE_CLAIM.get_or_init(|| Regex::new(r#"(?s)<p[^>]*class="[^"]*pr-claim[^"]*"[^>]*>(.*?)</p>"#).unwrap());
    let re_quote = RE_QUOTE.get_or_init(|| Regex::new(r#"(?s)<blockquote[^>]*class="[^"]*pr-quote[^"]*"[^>]*>(.*?)</blockquote>"#).unwrap());
    let re_outcome = RE_OUTCOME.get_or_init(|| Regex::new(r#"(?s)<p[^>]*class="[^"]*pr-outcome[^"]*"[^>]*>(.*?)</p>"#).unwrap());
    let re_src = RE_SRC.get_or_init(|| Regex::new(r#"(?s)<p[^>]*class="[^"]*pr-src[^"]*"[^>]*>.*?<a[^>]*href="([^"]+)"[^>]*>(.*?)</a>"#).unwrap());

    let mut out = Vec::new();
    for cap in re_card.captures_iter(html) {
        let status = normalize_prediction_status(cap.get(1).map(|m| m.as_str()).unwrap_or("open"));
        let chunk = cap.get(2).map(|m| m.as_str()).unwrap_or("");
        let claim_zh = capture_inner(re_claim, chunk);
        let quote_en = capture_inner(re_quote, chunk);
        let claim_en = quote_en
            .clone()
            .or_else(|| claim_zh.clone())
            .unwrap_or_default();
        if claim_en.is_empty() && claim_zh.is_none() {
            continue;
        }
        let outcome_zh = capture_inner(re_outcome, chunk).map(|s| {
            s.strip_prefix("结果：")
                .or_else(|| s.strip_prefix("结果:"))
                .unwrap_or(&s)
                .trim()
                .to_string()
        });
        let (source_url, source_title) = match re_src.captures(chunk) {
            Some(sc) => (
                sc.get(1).map(|m| resolve_url(base, m.as_str())),
                sc.get(2).map(|m| strip_tags_and_decode(m.as_str())),
            ),
            None => (None, None),
        };
        let said_date = capture_inner(re_said, chunk).map(|s| {
            s.trim_end_matches('说').trim().to_string()
        });
        let topic = capture_inner(re_topic, chunk);
        let key = format!("{person_id}:p:{}:{claim_en}", said_date.as_deref().unwrap_or(""));
        out.push(LuminaryArchivePrediction {
            id: format!("{person_id}:p:{}", fnv1a_hex(&key)),
            person_id: person_id.to_string(),
            claim_en,
            claim_zh,
            quote_en,
            said_date,
            deadline: None,
            status,
            topic,
            outcome_en: None,
            outcome_zh,
            source_title,
            source_url,
            is_auto: false,
        });
    }
    out
}

fn parse_qiaomu_themes_html(html: &str) -> Vec<LuminaryArchiveTheme> {
    static RE_CARD: OnceLock<Regex> = OnceLock::new();
    static RE_H2: OnceLock<Regex> = OnceLock::new();
    static RE_EN: OnceLock<Regex> = OnceLock::new();
    static RE_P: OnceLock<Regex> = OnceLock::new();
    static RE_META: OnceLock<Regex> = OnceLock::new();
    static RE_COUNT: OnceLock<Regex> = OnceLock::new();
    static RE_PEAK: OnceLock<Regex> = OnceLock::new();

    let re_card = RE_CARD.get_or_init(|| {
        Regex::new(r#"(?s)<article[^>]*class="[^"]*th-card[^"]*"[^>]*id="([^"]+)"[^>]*>(.*?)</article>"#).unwrap()
    });
    let re_h2 = RE_H2.get_or_init(|| Regex::new(r"(?s)<h2[^>]*>(.*?)</h2>").unwrap());
    let re_en = RE_EN.get_or_init(|| Regex::new(r#"(?s)<span[^>]*lang="en"[^>]*>(.*?)</span>"#).unwrap());
    let re_p = RE_P.get_or_init(|| Regex::new(r"(?s)<p>(.*?)</p>").unwrap());
    let re_meta = RE_META.get_or_init(|| Regex::new(r#"(?s)<p[^>]*class="[^"]*th-meta[^"]*"[^>]*>(.*?)</p>"#).unwrap());
    let re_count = RE_COUNT.get_or_init(|| Regex::new(r"(\d+)\s*次").unwrap());
    let re_peak = RE_PEAK.get_or_init(|| Regex::new(r"(19\d\d|20\d\d)\s*年").unwrap());

    let mut out = Vec::new();
    for cap in re_card.captures_iter(html) {
        let key = cap.get(1).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
        let chunk = cap.get(2).map(|m| m.as_str()).unwrap_or("");
        if key.is_empty() {
            continue;
        }
        let h2_raw = re_h2.captures(chunk).and_then(|c| c.get(1)).map(|m| m.as_str()).unwrap_or("");
        let title_en = capture_inner(re_en, h2_raw);
        let title_no_en = re_en.replace_all(h2_raw, "");
        let title = strip_tags_and_decode(&title_no_en);
        let intro = capture_inner(re_p, chunk).unwrap_or_default();
        let meta = capture_inner(re_meta, chunk).unwrap_or_default();
        let count = re_count
            .captures(&meta)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<i64>().ok())
            .unwrap_or(0);
        let peak_year = re_peak
            .captures(&meta)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<i64>().ok());
        if !title.is_empty() {
            out.push(LuminaryArchiveTheme {
                key,
                title,
                title_en,
                intro,
                count,
                peak_year,
                freq_by_year: Vec::new(),
            });
        }
    }
    out
}

fn parse_qiaomu_stats_books_movies_html(
    base: &str,
    html: &str,
) -> (Vec<LuminaryArchiveMentionedBook>, Vec<LuminaryArchiveMentionedMovie>) {
    static RE_LI: OnceLock<Regex> = OnceLock::new();
    static RE_B: OnceLock<Regex> = OnceLock::new();
    static RE_EN: OnceLock<Regex> = OnceLock::new();
    static RE_NOTE: OnceLock<Regex> = OnceLock::new();
    static RE_META: OnceLock<Regex> = OnceLock::new();
    static RE_QUOTE: OnceLock<Regex> = OnceLock::new();
    static RE_PH_SRC: OnceLock<Regex> = OnceLock::new();
    static RE_EX_HREF: OnceLock<Regex> = OnceLock::new();
    static RE_IMG: OnceLock<Regex> = OnceLock::new();
    static RE_HB: OnceLock<Regex> = OnceLock::new();
    static RE_CV: OnceLock<Regex> = OnceLock::new();
    static RE_MORE: OnceLock<Regex> = OnceLock::new();

    let re_li = RE_LI.get_or_init(|| Regex::new(r#"(?s)<li[^>]*class="bk"[^>]*>(.*?)</li>"#).unwrap());
    let re_b = RE_B.get_or_init(|| Regex::new(r#"(?s)<div[^>]*class="bk-h"[^>]*>.*?<b>(.*?)</b>"#).unwrap());
    let re_en = RE_EN.get_or_init(|| Regex::new(r#"(?s)<div[^>]*class="bk-h"[^>]*>.*?<span[^>]*lang="en"[^>]*>(.*?)</span>"#).unwrap());
    let re_note = RE_NOTE.get_or_init(|| Regex::new(r#"(?s)<p[^>]*class="bk-note"[^>]*>(.*?)</p>"#).unwrap());
    let re_meta = RE_META.get_or_init(|| Regex::new(r#"(?s)<small[^>]*class="mv-meta"[^>]*>(.*?)</small>"#).unwrap());
    let re_quote = RE_QUOTE.get_or_init(|| Regex::new(r#"(?s)<span[^>]*class="ph-s"[^>]*>(.*?)</span>"#).unwrap());
    let re_ph_src = RE_PH_SRC.get_or_init(|| Regex::new(r#"(?s)<span[^>]*class="ph-src"[^>]*>(.*?)</span>"#).unwrap());
    let re_ex_href = RE_EX_HREF.get_or_init(|| Regex::new(r#"(?s)<a[^>]*class="bk-ex"[^>]*href="([^"]+)"#).unwrap());
    let re_img = RE_IMG.get_or_init(|| Regex::new(r#"(?s)<img[^>]*class="bk-img"[^>]*src="([^"]+)"#).unwrap());
    let re_hb = RE_HB.get_or_init(|| Regex::new(r#"(?s)<a[^>]*class="bk-hb"[^>]*href="([^"]+)"#).unwrap());
    let re_cv = RE_CV.get_or_init(|| Regex::new(r#"(?s)<a[^>]*class="bk-cv"[^>]*href="([^"]+)"#).unwrap());
    let re_more = RE_MORE.get_or_init(|| Regex::new(r#"(?s)<a[^>]*class="bk-more"[^>]*>\s*(\d+)"#).unwrap());

    let books_idx = html.find("书单").or_else(|| html.find(r#"class="bk-list""#));
    let movies_idx = html.find("片单").or_else(|| html.find("mv-list"));

    let books_slice = match (books_idx, movies_idx) {
        (Some(bs), Some(ms)) if ms > bs => &html[bs..ms],
        (Some(bs), _) => &html[bs..],
        _ => "",
    };
    let movies_slice = match movies_idx {
        Some(ms) => {
            let tail = &html[ms..];
            match tail.find("</section>") {
                Some(end) => &tail[..end],
                None => tail,
            }
        }
        None => "",
    };

    let mut books = Vec::new();
    for li in re_li.captures_iter(books_slice) {
        let chunk = li.get(1).map(|m| m.as_str()).unwrap_or("");
        let title_zh = capture_inner(re_b, chunk).map(|s| {
            s.trim_matches(|c| c == '《' || c == '》').trim().to_string()
        });
        let title = capture_inner(re_en, chunk)
            .or_else(|| title_zh.clone())
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        let search_query = title_zh.clone().unwrap_or_else(|| title.clone());
        let mention_count = re_more
            .captures(chunk)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<i64>().ok());
        books.push(LuminaryArchiveMentionedBook {
            title,
            title_zh,
            author: None,
            year: None,
            note: capture_inner(re_note, chunk),
            quote_en: capture_inner(re_quote, chunk),
            episode_title: capture_inner(re_ph_src, chunk).map(|s| {
                s.trim_start_matches('▶').trim().to_string()
            }),
            episode_url: capture_attr(re_ex_href, chunk).map(|u| resolve_url(base, &u)),
            cover_url: capture_attr(re_img, chunk).map(|u| resolve_url(base, &u)),
            detail_url: capture_attr(re_hb, chunk).map(|u| resolve_url(base, &u)),
            mention_count,
            search_query,
        });
    }

    let mut movies = Vec::new();
    for li in re_li.captures_iter(movies_slice) {
        let chunk = li.get(1).map(|m| m.as_str()).unwrap_or("");
        let title_zh = capture_inner(re_b, chunk).map(|s| {
            s.trim_matches(|c| c == '《' || c == '》').trim().to_string()
        });
        let title = capture_inner(re_en, chunk)
            .or_else(|| title_zh.clone())
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        movies.push(LuminaryArchiveMentionedMovie {
            title,
            title_zh,
            meta: capture_inner(re_meta, chunk),
            note: capture_inner(re_note, chunk),
            quote_en: capture_inner(re_quote, chunk),
            episode_title: capture_inner(re_ph_src, chunk).map(|s| {
                s.trim_start_matches('▶').trim().to_string()
            }),
            episode_url: capture_attr(re_ex_href, chunk).map(|u| resolve_url(base, &u)),
            poster_url: capture_attr(re_img, chunk).map(|u| resolve_url(base, &u)),
            detail_url: capture_attr(re_cv, chunk).map(|u| resolve_url(base, &u)),
        });
    }

    (books, movies)
}

// ============================================================================
// Pure Parsers: 2. silicon_valley_tech (e.g. https://silicon-valley.tech/altman)
// ============================================================================

fn first_localized_str(val: Option<&Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        let t = s.trim();
        return if t.is_empty() { None } else { Some(t.to_string()) };
    }
    if let Some(arr) = v.as_array() {
        return arr
            .first()
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
    }
    None
}

fn parse_sv_bundle(
    person_id: &str,
    base: &str,
    videos_json: Option<&str>,
    picks_json: Option<&str>,
    sayings_json: Option<&str>,
    promises_json: Option<&str>,
    predictions_auto_json: Option<&str>,
    themes_json: Option<&str>,
    books_json: Option<&str>,
) -> ParsedArchiveBundle {
    let clean_base = base.trim_end_matches('/');
    let mut bundle = ParsedArchiveBundle::default();

    let mut picks_map: HashMap<String, String> = HashMap::new();
    if let Some(raw) = picks_json {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) {
            for p in arr {
                let vid_raw = p.get("v").and_then(Value::as_str).unwrap_or("").trim();
                let vid = vid_raw
                    .strip_prefix("yt-")
                    .unwrap_or(vid_raw)
                    .to_ascii_lowercase();
                if vid.is_empty() {
                    continue;
                }
                if let Some(why) = first_localized_str(p.get("why")) {
                    picks_map.insert(vid, why);
                } else {
                    picks_map.insert(vid, String::new());
                }
            }
        }
    }

    if let Some(raw) = videos_json {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) {
            for v in arr {
                let platform = v.get("p").and_then(Value::as_str).unwrap_or("yt").trim();
                let raw_id = v.get("id").and_then(Value::as_str).unwrap_or("").trim();
                let title = v.get("t").and_then(Value::as_str).unwrap_or("").trim();
                if raw_id.is_empty() || title.is_empty() {
                    continue;
                }
                let is_yt = platform == "yt";
                let youtube_id = if is_yt {
                    Some(raw_id.to_string())
                } else {
                    None
                };
                let url = if is_yt {
                    format!("https://www.youtube.com/watch?v={raw_id}")
                } else if let Some(u) = v.get("url").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    u.to_string()
                } else {
                    format!("{clean_base}/#v-{platform}-{raw_id}")
                };
                let thumbnail_url = youtube_id
                    .as_ref()
                    .map(|y| format!("https://i.ytimg.com/vi/{y}/hqdefault.jpg"));
                let has_transcript = v.get("tr").and_then(Value::as_bool).unwrap_or(false);
                let transcript_url = if has_transcript {
                    Some(format!("{clean_base}/data/t/{raw_id}.json"))
                } else {
                    None
                };
                let date_str = v
                    .get("d")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let year = parse_year(date_str.as_deref());
                let tags: Vec<String> = v
                    .get("a")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(|s| s.trim().to_ascii_lowercase())
                            .filter(|s| !s.is_empty())
                            .collect()
                    })
                    .unwrap_or_default();
                let pick_why_opt = picks_map.get(&raw_id.to_ascii_lowercase()).cloned();
                let is_pick = pick_why_opt.is_some();
                let pick_why = pick_why_opt.filter(|s| !s.is_empty());
                let dedup_key = make_dedup_key(youtube_id.as_deref(), &url);
                let id = format!("{person_id}:ep:{}", fnv1a_hex(&dedup_key));
                bundle.episodes.push(LuminaryArchiveEpisode {
                    id,
                    person_id: person_id.to_string(),
                    dedup_key,
                    source_kind: "silicon_valley_tech".to_string(),
                    slug: None,
                    youtube_id,
                    title: title.to_string(),
                    title_zh: None,
                    channel: v
                        .get("ch")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from),
                    date_str,
                    year,
                    duration_sec: v.get("sec").and_then(Value::as_i64).filter(|d| *d > 0),
                    kind: v
                        .get("k")
                        .and_then(Value::as_str)
                        .map(normalize_kind)
                        .filter(|s| !s.is_empty()),
                    tags,
                    description: v
                        .get("ev")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from),
                    url,
                    thumbnail_url,
                    deepread_url: None,
                    transcript_url,
                    has_transcript,
                    has_deepread: false,
                    is_pick,
                    pick_why,
                    pick_why_zh: None,
                });
            }
        }
    }

    if let Some(raw) = sayings_json {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) {
            for s in arr {
                let text_en = s.get("t").and_then(Value::as_str).unwrap_or("").trim();
                if text_en.is_empty() {
                    continue;
                }
                let date_str = s
                    .get("d")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(String::from);
                let year = parse_year(date_str.as_deref());
                let raw_u = s
                    .get("u")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|x| !x.is_empty());
                let source_url = raw_u.map(|u| resolve_url(clean_base, u));
                let youtube_id = s
                    .get("v")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(|x| x.strip_prefix("yt-").unwrap_or(x).to_string());
                let ts = s
                    .get("ts")
                    .and_then(Value::as_f64)
                    .filter(|x| *x >= 0.0)
                    .map(|x| x as i64);
                let key = format!("{person_id}:svq:{}:{text_en}", date_str.as_deref().unwrap_or(""));
                bundle.quotes.push(LuminaryArchiveQuote {
                    id: format!("{person_id}:q:{}", fnv1a_hex(&key)),
                    person_id: person_id.to_string(),
                    text_en: text_en.to_string(),
                    text_zh: None,
                    year,
                    date_str,
                    kind: s.get("k").and_then(Value::as_str).map(String::from),
                    source_title: s
                        .get("src")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|x| !x.is_empty())
                        .map(String::from),
                    source_url,
                    youtube_id,
                    timestamp_sec: ts,
                });
            }
        }
    }

    if let Some(raw) = promises_json {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) {
            for p in arr {
                let claim_en = first_localized_str(p.get("claim")).unwrap_or_default();
                let quote_en = p
                    .get("quote")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(String::from);
                if claim_en.is_empty() && quote_en.is_none() {
                    continue;
                }
                let status = normalize_prediction_status(
                    p.get("status").and_then(Value::as_str).unwrap_or("open"),
                );
                let said_date = p
                    .get("said")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(String::from);
                let deadline = p
                    .get("deadline")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(String::from);
                let key = format!("{person_id}:svp:{}:{claim_en}", said_date.as_deref().unwrap_or(""));
                bundle.predictions.push(LuminaryArchivePrediction {
                    id: format!("{person_id}:p:{}", fnv1a_hex(&key)),
                    person_id: person_id.to_string(),
                    claim_en,
                    claim_zh: None,
                    quote_en,
                    said_date,
                    deadline,
                    status,
                    topic: p.get("topic").and_then(Value::as_str).map(String::from),
                    outcome_en: first_localized_str(p.get("outcome")),
                    outcome_zh: None,
                    source_title: p
                        .get("src")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|x| !x.is_empty())
                        .map(String::from),
                    source_url: p
                        .get("url")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|x| !x.is_empty())
                        .map(String::from),
                    is_auto: false,
                });
            }
        }
    }

    if let Some(raw) = predictions_auto_json {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) {
            for p in arr {
                let claim_en = p.get("t").and_then(Value::as_str).unwrap_or("").trim();
                if claim_en.is_empty() {
                    continue;
                }
                let said_date = p
                    .get("d")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(String::from);
                let deadline = p
                    .get("y")
                    .and_then(|v| {
                        v.as_i64()
                            .map(|n| n.to_string())
                            .or_else(|| v.as_str().map(String::from))
                    })
                    .filter(|x| !x.is_empty());
                let key = format!("{person_id}:svpa:{}:{claim_en}", said_date.as_deref().unwrap_or(""));
                bundle.auto_predictions.push(LuminaryArchivePrediction {
                    id: format!("{person_id}:pa:{}", fnv1a_hex(&key)),
                    person_id: person_id.to_string(),
                    claim_en: claim_en.to_string(),
                    claim_zh: None,
                    quote_en: Some(claim_en.to_string()),
                    said_date,
                    deadline,
                    status: "open".to_string(),
                    topic: p.get("k").and_then(Value::as_str).map(String::from),
                    outcome_en: None,
                    outcome_zh: None,
                    source_title: p
                        .get("src")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|x| !x.is_empty())
                        .map(String::from),
                    source_url: p
                        .get("u")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|x| !x.is_empty())
                        .map(String::from),
                    is_auto: true,
                });
            }
        }
    }

    if let Some(raw) = themes_json {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) {
            for th in arr {
                let key = th.get("key").and_then(Value::as_str).unwrap_or("").trim();
                let title_en = first_localized_str(th.get("title")).unwrap_or_default();
                if key.is_empty() || title_en.is_empty() {
                    continue;
                }
                let intro = first_localized_str(th.get("intro")).unwrap_or_default();
                let count = th.get("n").and_then(Value::as_i64).unwrap_or(0);
                let mut freq_map: BTreeMap<i64, f64> = BTreeMap::new();
                if let Some(obj) = th.get("freq").and_then(Value::as_object) {
                    for (yk, yv) in obj {
                        if let (Ok(yr), Some(fv)) = (yk.parse::<i64>(), yv.as_f64()) {
                            freq_map.insert(yr, fv);
                        }
                    }
                }
                let peak_year = freq_map
                    .iter()
                    .max_by(|a, b| a.1.partial_cmp(b.1).unwrap_or(std::cmp::Ordering::Equal))
                    .map(|(y, _)| *y);
                let freq_by_year: Vec<(i64, f64)> = freq_map.into_iter().collect();
                bundle.themes.push(LuminaryArchiveTheme {
                    key: key.to_string(),
                    title: title_en.clone(),
                    title_en: Some(title_en),
                    intro,
                    count,
                    peak_year,
                    freq_by_year,
                });
            }
        }
    }

    if let Some(raw) = books_json {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) {
            for b in arr {
                let title = b.get("title").and_then(Value::as_str).unwrap_or("").trim();
                if title.is_empty() {
                    continue;
                }
                let cite = b.get("cites").and_then(Value::as_array).and_then(|c| c.first());
                let (quote_en, episode_url) = match cite {
                    Some(c) => {
                        let vid = c.get("vid").and_then(Value::as_str).unwrap_or("").trim();
                        let t = c.get("t").and_then(Value::as_f64).unwrap_or(0.0) as i64;
                        let url = if !vid.is_empty() {
                            if t > 0 {
                                Some(format!("https://www.youtube.com/watch?v={vid}&t={t}s"))
                            } else {
                                Some(format!("https://www.youtube.com/watch?v={vid}"))
                            }
                        } else {
                            None
                        };
                        (
                            c.get("quote")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(String::from),
                            url,
                        )
                    }
                    None => (None, None),
                };
                let mention_count = b
                    .get("cites")
                    .and_then(Value::as_array)
                    .map(|c| c.len() as i64)
                    .filter(|n| *n > 0);
                bundle.mentioned_books.push(LuminaryArchiveMentionedBook {
                    title: title.to_string(),
                    title_zh: None,
                    author: b
                        .get("author")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from),
                    year: b.get("year").and_then(Value::as_i64),
                    note: first_localized_str(b.get("why")),
                    quote_en,
                    episode_title: None,
                    episode_url,
                    cover_url: None,
                    detail_url: None,
                    mention_count,
                    search_query: title.to_string(),
                });
            }
        }
    }

    bundle
}

// ============================================================================
// Pure Parsers: 3. jensentalks (https://www.jensentalks.com)
// ============================================================================

fn unescape_js_template_literal(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let ch_start = i;
        let Some(ch) = raw[i..].chars().next() else {
            break;
        };
        if ch == '\\' && i + 1 < bytes.len() {
            let nxt = raw[i + 1..].chars().next().unwrap();
            match nxt {
                '\\' | '`' | '$' => {
                    out.push(nxt);
                    i += 2;
                }
                'n' => {
                    out.push('\n');
                    i += 2;
                }
                'r' => {
                    out.push('\r');
                    i += 2;
                }
                't' => {
                    out.push('\t');
                    i += 2;
                }
                'x' if i + 4 <= bytes.len() => {
                    if let Ok(code) = u8::from_str_radix(&raw[i + 2..i + 4], 16) {
                        out.push(code as char);
                        i += 4;
                    } else {
                        out.push('\\');
                        out.push('x');
                        i += 2;
                    }
                }
                'u' if i + 6 <= bytes.len() => {
                    if let Ok(code) = u32::from_str_radix(&raw[i + 2..i + 6], 16) {
                        if let Some(c) = char::from_u32(code) {
                            out.push(c);
                            i += 6;
                            continue;
                        }
                    }
                    out.push('\\');
                    out.push('u');
                    i += 2;
                }
                _ => {
                    out.push('\\');
                    out.push(nxt);
                    i += 1 + nxt.len_utf8();
                }
            }
        } else {
            out.push(ch);
            i = ch_start + ch.len_utf8();
        }
    }
    out
}

fn find_jensentalks_browser_js_path(homepage_html: &str) -> Option<String> {
    static RE_JS: OnceLock<Regex> = OnceLock::new();
    let re = RE_JS.get_or_init(|| Regex::new(r#"/_astro/VideoBrowser\.[^"'\s<>]+\.js"#).unwrap());
    re.find(homepage_html).map(|m| m.as_str().to_string())
}

fn parse_jensentalks_js_videos(person_id: &str, base: &str, js_body: &str) -> Vec<LuminaryArchiveEpisode> {
    let marker = "JSON.parse(`";
    let Some(start_marker) = js_body.find(marker) else {
        return Vec::new();
    };
    let start = start_marker + marker.len();
    let Some(end_rel) = js_body[start..].find("]`)") else {
        return Vec::new();
    };
    let raw_tpl = &js_body[start..start + end_rel + 1];
    let json_text = unescape_js_template_literal(raw_tpl);
    let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&json_text) else {
        return Vec::new();
    };
    let clean_base = base.trim_end_matches('/');
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let slug = item.get("id").and_then(Value::as_str).unwrap_or("").trim();
        let title = item.get("title").and_then(Value::as_str).unwrap_or("").trim();
        if title.is_empty() {
            continue;
        }
        let source = item.get("source").and_then(Value::as_str).unwrap_or("").trim();
        let source_id = item
            .get("sourceId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let youtube_id = if source == "youtube" {
            source_id.map(String::from)
        } else {
            None
        };
        let url = item
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("{clean_base}/video/{slug}"));
        let thumbnail_url = item
            .get("thumbnail")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| s.starts_with("http"))
            .map(String::from)
            .or_else(|| {
                youtube_id
                    .as_ref()
                    .map(|y| format!("https://i.ytimg.com/vi/{y}/hqdefault.jpg"))
            });
        let date_str = item
            .get("date")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let year = parse_year(date_str.as_deref());
        let tags: Vec<String> = item
            .get("tags")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let kind = tags.first().map(|t| normalize_kind(t));
        let dedup_key = make_dedup_key(youtube_id.as_deref(), &url);
        let id = format!("{person_id}:ep:{}", fnv1a_hex(&dedup_key));
        out.push(LuminaryArchiveEpisode {
            id,
            person_id: person_id.to_string(),
            dedup_key,
            source_kind: "jensentalks".to_string(),
            slug: if slug.is_empty() { None } else { Some(slug.to_string()) },
            youtube_id,
            title: title.to_string(),
            title_zh: None,
            channel: item
                .get("event")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
            date_str,
            year,
            duration_sec: item.get("duration").and_then(Value::as_i64).filter(|d| *d > 0),
            kind,
            tags,
            description: item
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.replace("\r\n", " ").replace('\n', " ")),
            url,
            thumbnail_url,
            deepread_url: None,
            transcript_url: None,
            has_transcript: false,
            has_deepread: false,
            is_pick: false,
            pick_why: None,
            pick_why_zh: None,
        });
    }
    out
}

fn extract_lead_paragraph(html: &str) -> Option<String> {
    static RE_P: OnceLock<Regex> = OnceLock::new();
    let re_p = RE_P.get_or_init(|| Regex::new(r"(?s)<p[^>]*>(.*?)</p>").unwrap());
    for cap in re_p.captures_iter(html) {
        let txt = strip_tags_and_decode(cap.get(1).map(|m| m.as_str()).unwrap_or(""));
        if txt.len() >= 70 {
            let truncated: String = txt.chars().take(180).collect();
            return Some(if txt.chars().count() > 180 {
                format!("{truncated}…")
            } else {
                truncated
            });
        }
    }
    None
}

fn parse_jensentalks_criticism_html(base: &str, html: &str) -> Vec<LuminaryArchiveEssay> {
    static RE_A: OnceLock<Regex> = OnceLock::new();
    let re_a = RE_A.get_or_init(|| {
        Regex::new(r#"(?s)<a[^>]*href="(https?://[^"]+)"[^>]*>(.*?)</a>"#).unwrap()
    });
    let mut essays = Vec::new();
    let mut seen = HashSet::new();
    essays.push(LuminaryArchiveEssay {
        id: format!("jt:criticism:{}", fnv1a_hex(base)),
        title: "Criticism & Controversy".to_string(),
        title_zh: Some("争议与批评档案（Jensen Talks）".to_string()),
        stance: "criticism".to_string(),
        summary: extract_lead_paragraph(html)
            .or_else(|| Some("汇总对管理风格、公司文化与治理争议的外部报道与批评。".to_string())),
        url: format!("{}/criticism", base.trim_end_matches('/')),
        source_label: Some("Jensen Talks".to_string()),
        published_date: None,
    });
    let clean_host = base
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    for cap in re_a.captures_iter(html) {
        let url = html_escape::decode_html_entities(cap.get(1).map(|m| m.as_str()).unwrap_or("")).into_owned();
        if url.is_empty()
            || url.to_ascii_lowercase().contains(&clean_host)
            || url.contains("youtube.com")
            || url.contains("youtu.be")
            || url.contains("wikimedia.org")
        {
            continue;
        }
        let title = strip_tags_and_decode(cap.get(2).map(|m| m.as_str()).unwrap_or(""));
        if title.chars().count() < 12 || !seen.insert(url.clone()) {
            continue;
        }
        let host = reqwest::Url::parse(&url)
            .ok()
            .and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_string()));
        essays.push(LuminaryArchiveEssay {
            id: format!("jt:press:{}", fnv1a_hex(&url)),
            title,
            title_zh: None,
            stance: "criticism".to_string(),
            summary: None,
            url,
            source_label: host,
            published_date: None,
        });
    }
    essays
}

// ============================================================================
// Multi-Source Merge & Deduplication
// ============================================================================

fn normalize_episode_title_key(raw: &str) -> String {
    raw.trim()
        .chars()
        .flat_map(|c| c.to_lowercase())
        .filter(|c| c.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(c))
        .collect()
}

fn title_date_dedup_key(date_str: Option<&str>, title: &str) -> Option<String> {
    let d = date_str?.trim();
    if d.len() < 8 {
        return None;
    }
    let tk = normalize_episode_title_key(title);
    if tk.chars().count() < 8 {
        return None;
    }
    Some(format!("{d}::{tk}"))
}

fn merge_bundles(bundles: Vec<ParsedArchiveBundle>) -> ParsedArchiveBundle {
    let mut merged = ParsedArchiveBundle::default();
    let mut ep_index: HashMap<String, usize> = HashMap::new();
    let mut title_date_index: HashMap<String, usize> = HashMap::new();
    let mut theme_index: HashMap<String, usize> = HashMap::new();

    for b in bundles {
        for ep in b.episodes {
            let td_key = title_date_dedup_key(ep.date_str.as_deref(), &ep.title);
            let existing_idx = ep_index
                .get(&ep.dedup_key)
                .copied()
                .or_else(|| td_key.as_ref().and_then(|k| title_date_index.get(k).copied()));
            if let Some(idx) = existing_idx {
                let dst = &mut merged.episodes[idx];
                if dst.title_zh.is_none() {
                    dst.title_zh = ep.title_zh;
                }
                if dst.slug.is_none() {
                    dst.slug = ep.slug;
                }
                if dst.youtube_id.is_none() {
                    if let Some(ref yt) = ep.youtube_id {
                        if dst.url.contains("elon.qiaomu.ai/ep/") || dst.url.contains("silicon-valley.tech") {
                            dst.url = format!("https://www.youtube.com/watch?v={yt}");
                        }
                        if dst.thumbnail_url.is_none() {
                            dst.thumbnail_url = Some(format!("https://i.ytimg.com/vi/{yt}/hqdefault.jpg"));
                        }
                    }
                    dst.youtube_id = ep.youtube_id;
                }
                if dst.channel.is_none() {
                    dst.channel = ep.channel;
                }
                if dst.date_str.is_none() {
                    dst.date_str = ep.date_str;
                }
                if dst.year.is_none() {
                    dst.year = ep.year;
                }
                if dst.duration_sec.is_none() {
                    dst.duration_sec = ep.duration_sec;
                }
                if dst.kind.is_none() {
                    dst.kind = ep.kind;
                }
                if dst.description.is_none() {
                    dst.description = ep.description;
                }
                if dst.thumbnail_url.is_none() {
                    dst.thumbnail_url = ep.thumbnail_url;
                }
                if dst.deepread_url.is_none() {
                    dst.deepread_url = ep.deepread_url;
                }
                if dst.transcript_url.is_none() {
                    dst.transcript_url = ep.transcript_url;
                }
                if dst.pick_why.is_none() {
                    dst.pick_why = ep.pick_why;
                }
                if dst.pick_why_zh.is_none() {
                    dst.pick_why_zh = ep.pick_why_zh;
                }
                dst.has_transcript = dst.has_transcript || ep.has_transcript;
                dst.has_deepread = dst.has_deepread || ep.has_deepread;
                dst.is_pick = dst.is_pick || ep.is_pick;
                for tag in ep.tags {
                    if !dst.tags.iter().any(|t| t.eq_ignore_ascii_case(&tag)) {
                        dst.tags.push(tag);
                    }
                }
                ep_index.entry(ep.dedup_key).or_insert(idx);
                if let Some(k) = td_key {
                    title_date_index.entry(k).or_insert(idx);
                }
            } else {
                let idx = merged.episodes.len();
                ep_index.insert(ep.dedup_key.clone(), idx);
                if let Some(k) = td_key {
                    title_date_index.insert(k, idx);
                }
                merged.episodes.push(ep);
            }
        }

        if merged.quotes.is_empty() && !b.quotes.is_empty() {
            merged.quotes = b.quotes;
        }
        if merged.predictions.is_empty() && !b.predictions.is_empty() {
            merged.predictions = b.predictions;
        }
        if merged.auto_predictions.is_empty() && !b.auto_predictions.is_empty() {
            merged.auto_predictions = b.auto_predictions;
        }
        for th in b.themes {
            let k = th.key.to_ascii_lowercase();
            if let Some(&idx) = theme_index.get(&k) {
                let dst = &mut merged.themes[idx];
                if dst.freq_by_year.is_empty() && !th.freq_by_year.is_empty() {
                    dst.freq_by_year = th.freq_by_year;
                }
                if dst.peak_year.is_none() {
                    dst.peak_year = th.peak_year;
                }
                if dst.count == 0 {
                    dst.count = th.count;
                }
            } else {
                theme_index.insert(k, merged.themes.len());
                merged.themes.push(th);
            }
        }
        merged.essays.extend(b.essays);
        if merged.mentioned_books.is_empty() && !b.mentioned_books.is_empty() {
            merged.mentioned_books = b.mentioned_books;
        }
        if merged.mentioned_movies.is_empty() && !b.mentioned_movies.is_empty() {
            merged.mentioned_movies = b.mentioned_movies;
        }
    }

    merged
}

// ============================================================================
// HTTP Fetch Helpers
// ============================================================================

async fn fetch_text_opt(url: String) -> Option<String> {
    let client = http_client::client();
    let resp = client
        .get(&url)
        .header(reqwest::header::USER_AGENT, ARCHIVE_UA)
        .header(
            reqwest::header::ACCEPT,
            "application/json,text/html,text/plain,*/*",
        )
        .timeout(std::time::Duration::from_secs(25))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.text().await.ok()
}

async fn fetch_source(person_id: &str, src: &LuminaryArchiveSource) -> ParsedArchiveBundle {
    let base = src.base_url.trim_end_matches('/');
    match src.kind.as_str() {
        "qiaomu_archive" => {
            let (ep_j, q_h, p_h, th_h, st_h) = tokio::join!(
                fetch_text_opt(format!("{base}/data/episodes.json")),
                fetch_text_opt(format!("{base}/quotes/")),
                fetch_text_opt(format!("{base}/predictions/")),
                fetch_text_opt(format!("{base}/themes/")),
                fetch_text_opt(format!("{base}/stats/")),
            );
            let mut b = ParsedArchiveBundle::default();
            if let Some(j) = ep_j {
                b.episodes = parse_qiaomu_episodes(person_id, base, &j);
            }
            if let Some(h) = q_h {
                b.quotes = parse_qiaomu_quotes_html(person_id, base, &h);
            }
            if let Some(h) = p_h {
                b.predictions = parse_qiaomu_predictions_html(person_id, base, &h);
            }
            if let Some(h) = th_h {
                b.themes = parse_qiaomu_themes_html(&h);
            }
            if let Some(h) = st_h {
                let (books, movies) = parse_qiaomu_stats_books_movies_html(base, &h);
                b.mentioned_books = books;
                b.mentioned_movies = movies;
            }
            b
        }
        "silicon_valley_tech" => {
            let (v_j, pk_j, s_j, pr_j, pa_j, th_j, bk_j) = tokio::join!(
                fetch_text_opt(format!("{base}/data/videos.json")),
                fetch_text_opt(format!("{base}/data/picks.json")),
                fetch_text_opt(format!("{base}/data/sayings.json")),
                fetch_text_opt(format!("{base}/data/promises.json")),
                fetch_text_opt(format!("{base}/data/predictions_auto.json")),
                fetch_text_opt(format!("{base}/data/themes.json")),
                fetch_text_opt(format!("{base}/data/books.json")),
            );
            parse_sv_bundle(
                person_id,
                base,
                v_j.as_deref(),
                pk_j.as_deref(),
                s_j.as_deref(),
                pr_j.as_deref(),
                pa_j.as_deref(),
                th_j.as_deref(),
                bk_j.as_deref(),
            )
        }
        "jensentalks" => {
            let (home_h, trib_h, phil_h, crit_h) = tokio::join!(
                fetch_text_opt(format!("{base}/")),
                fetch_text_opt(format!("{base}/tribute")),
                fetch_text_opt(format!("{base}/philosophy")),
                fetch_text_opt(format!("{base}/criticism")),
            );
            let mut b = ParsedArchiveBundle::default();
            if let Some(hh) = home_h {
                if let Some(js_path) = find_jensentalks_browser_js_path(&hh) {
                    if let Some(js_body) = fetch_text_opt(format!("{base}{js_path}")).await {
                        b.episodes = parse_jensentalks_js_videos(person_id, base, &js_body);
                    }
                }
            }
            if let Some(h) = trib_h {
                b.essays.push(LuminaryArchiveEssay {
                    id: format!("jt:tribute:{}", fnv1a_hex(base)),
                    title: "Jensen Huang: A Life in Computing".to_string(),
                    title_zh: Some("计算人生：黄仁勋生平礼赞（Jensen Talks）".to_string()),
                    stance: "tribute".to_string(),
                    summary: extract_lead_paragraph(&h),
                    url: format!("{base}/tribute"),
                    source_label: Some("Jensen Talks".to_string()),
                    published_date: None,
                });
            }
            if let Some(h) = phil_h {
                b.essays.push(LuminaryArchiveEssay {
                    id: format!("jt:philosophy:{}", fnv1a_hex(base)),
                    title: "The Mind of Jensen Huang".to_string(),
                    title_zh: Some("黄仁勋的思维体系与管理哲学（Jensen Talks）".to_string()),
                    stance: "philosophy".to_string(),
                    summary: extract_lead_paragraph(&h),
                    url: format!("{base}/philosophy"),
                    source_label: Some("Jensen Talks".to_string()),
                    published_date: None,
                });
            }
            if let Some(h) = crit_h {
                b.essays.extend(parse_jensentalks_criticism_html(base, &h));
            }
            b
        }
        _ => ParsedArchiveBundle::default(),
    }
}

async fn translate_batch_safe(state: &SipState, title: &str, texts: Vec<String>) -> Vec<Option<String>> {
    if texts.is_empty() {
        return Vec::new();
    }
    let count = texts.len();
    match tokio::time::timeout(
        std::time::Duration::from_secs(12),
        crate::walk_translation::translate_lines_batch(state, title, "", &texts, false),
    )
    .await
    {
        Ok((translated, _engine)) if translated.len() == count => translated,
        _ => vec![None; count],
    }
}

// ============================================================================
// SQLite Read / Write Helpers
// ============================================================================

fn read_archive_sources_for_person(conn: &Connection, person_id: &str) -> Result<Vec<LuminaryArchiveSource>> {
    let profile_json: String = conn
        .query_row(
            "SELECT profile_json FROM luminary_profiles WHERE id = ?1",
            params![person_id],
            |r| r.get(0),
        )
        .map_err(|_| anyhow!("未找到该人物档案：{person_id}"))?;
    let val: Value = serde_json::from_str(&profile_json).unwrap_or_else(|_| json!({}));
    Ok(val
        .get("archiveSources")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default())
}

fn read_summary_from_db(conn: &Connection, person_id: &str) -> Result<Option<LuminaryArchiveSummary>> {
    let row: Option<(String, String, String, String, String, i64)> = conn
        .query_row(
            "SELECT themes_json, essays_json, mentioned_books_json, mentioned_movies_json, sources_json, synced_at
             FROM luminary_archive_extras WHERE person_id = ?1",
            params![person_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()?;
    let Some((th_j, es_j, bk_j, mv_j, sr_j, synced_at)) = row else {
        return Ok(None);
    };
    let (total_episodes, total_deepreads, total_transcripts): (i64, i64, i64) = conn.query_row(
        "SELECT COUNT(*),
                COALESCE(SUM(CASE WHEN has_deepread = 1 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN has_transcript = 1 THEN 1 ELSE 0 END), 0)
         FROM luminary_archive_episodes WHERE person_id = ?1",
        params![person_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let total_quotes: i64 = conn.query_row(
        "SELECT COUNT(*) FROM luminary_archive_quotes WHERE person_id = ?1",
        params![person_id],
        |r| r.get(0),
    )?;
    let (total_predictions, total_auto_predictions): (i64, i64) = conn.query_row(
        "SELECT COALESCE(SUM(CASE WHEN is_auto = 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN is_auto = 1 THEN 1 ELSE 0 END), 0)
         FROM luminary_archive_predictions WHERE person_id = ?1",
        params![person_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    let mut years = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT year FROM luminary_archive_episodes
             WHERE person_id = ?1 AND year IS NOT NULL ORDER BY year DESC",
        )?;
        let rows = stmt.query_map(params![person_id], |r| r.get::<_, i64>(0))?;
        for y in rows.flatten() {
            years.push(y);
        }
    }
    let mut kinds = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT kind, COUNT(*) AS c FROM luminary_archive_episodes
             WHERE person_id = ?1 AND kind IS NOT NULL AND kind != ''
             GROUP BY kind ORDER BY c DESC LIMIT 12",
        )?;
        let rows = stmt.query_map(params![person_id], |r| r.get::<_, String>(0))?;
        for k in rows.flatten() {
            kinds.push(k);
        }
    }
    let mut tag_counts: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT tags_json FROM luminary_archive_episodes WHERE person_id = ?1",
        )?;
        let rows = stmt.query_map(params![person_id], |r| r.get::<_, String>(0))?;
        for raw in rows.flatten() {
            if let Ok(tags) = serde_json::from_str::<Vec<String>>(&raw) {
                for t in tags {
                    *tag_counts.entry(t).or_insert(0) += 1;
                }
            }
        }
    }
    let mut top_tags: Vec<(String, i64)> = tag_counts.into_iter().collect();
    top_tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    top_tags.truncate(16);

    let themes: Vec<LuminaryArchiveTheme> = serde_json::from_str(&th_j).unwrap_or_default();
    let essays: Vec<LuminaryArchiveEssay> = serde_json::from_str(&es_j).unwrap_or_default();
    let mentioned_books: Vec<LuminaryArchiveMentionedBook> =
        serde_json::from_str(&bk_j).unwrap_or_default();
    let mentioned_movies: Vec<LuminaryArchiveMentionedMovie> =
        serde_json::from_str(&mv_j).unwrap_or_default();
    let sources: Vec<LuminaryArchiveSource> = serde_json::from_str(&sr_j).unwrap_or_default();

    Ok(Some(LuminaryArchiveSummary {
        person_id: person_id.to_string(),
        synced_at,
        total_episodes: total_episodes as usize,
        total_deepreads: total_deepreads as usize,
        total_transcripts: total_transcripts as usize,
        total_quotes: total_quotes as usize,
        total_predictions: total_predictions as usize,
        total_auto_predictions: total_auto_predictions as usize,
        total_themes: themes.len(),
        total_essays: essays.len(),
        total_mentioned_books: mentioned_books.len(),
        total_mentioned_movies: mentioned_movies.len(),
        sources,
        themes,
        essays,
        mentioned_books,
        mentioned_movies,
        years,
        kinds,
        top_tags,
    }))
}

fn write_bundle_to_db(
    conn: &Connection,
    person_id: &str,
    sources: &[LuminaryArchiveSource],
    bundle: &ParsedArchiveBundle,
) -> Result<()> {
    let tx = conn.unchecked_transaction()?;

    // Preserve cached translations across re-syncs
    let mut cached_ep_zh: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
    {
        let mut stmt = tx.prepare(
            "SELECT dedup_key, title_zh, pick_why_zh FROM luminary_archive_episodes
             WHERE person_id = ?1 AND (title_zh IS NOT NULL OR pick_why_zh IS NOT NULL)",
        )?;
        let rows = stmt.query_map(params![person_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
        })?;
        for r in rows.flatten() {
            cached_ep_zh.insert(r.0, (r.1, r.2));
        }
    }
    let mut cached_q_zh: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = tx.prepare(
            "SELECT id, text_zh FROM luminary_archive_quotes
             WHERE person_id = ?1 AND text_zh IS NOT NULL AND text_zh != ''",
        )?;
        let rows = stmt.query_map(params![person_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        for r in rows.flatten() {
            cached_q_zh.insert(r.0, r.1);
        }
    }
    let mut cached_p_zh: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
    {
        let mut stmt = tx.prepare(
            "SELECT id, claim_zh, outcome_zh FROM luminary_archive_predictions
             WHERE person_id = ?1 AND (claim_zh IS NOT NULL OR outcome_zh IS NOT NULL)",
        )?;
        let rows = stmt.query_map(params![person_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        for r in rows.flatten() {
            cached_p_zh.insert(r.0, (r.1, r.2));
        }
    }

    tx.execute("DELETE FROM luminary_archive_episodes_fts WHERE person_id = ?1", params![person_id])?;
    tx.execute("DELETE FROM luminary_archive_episodes WHERE person_id = ?1", params![person_id])?;
    tx.execute("DELETE FROM luminary_archive_quotes WHERE person_id = ?1", params![person_id])?;
    tx.execute("DELETE FROM luminary_archive_predictions WHERE person_id = ?1", params![person_id])?;

    for ep in &bundle.episodes {
        let prev = cached_ep_zh.get(&ep.dedup_key);
        let title_zh = ep
            .title_zh
            .clone()
            .or_else(|| prev.and_then(|p| p.0.clone()));
        let pick_why_zh = ep
            .pick_why_zh
            .clone()
            .or_else(|| prev.and_then(|p| p.1.clone()));
        let tags_json = serde_json::to_string(&ep.tags).unwrap_or_else(|_| "[]".into());
        let tags_text = ep.tags.join(" ");
        tx.execute(
            "INSERT OR REPLACE INTO luminary_archive_episodes (
                id, person_id, dedup_key, source_kind, slug, youtube_id, title, title_zh,
                channel, date_str, year, duration_sec, kind, tags_json, description, url,
                thumbnail_url, deepread_url, transcript_url, has_transcript, has_deepread,
                is_pick, pick_why, pick_why_zh
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                ?17, ?18, ?19, ?20, ?21,
                ?22, ?23, ?24
             )",
            params![
                ep.id,
                person_id,
                ep.dedup_key,
                ep.source_kind,
                ep.slug,
                ep.youtube_id,
                ep.title,
                title_zh,
                ep.channel,
                ep.date_str,
                ep.year,
                ep.duration_sec,
                ep.kind,
                tags_json,
                ep.description,
                ep.url,
                ep.thumbnail_url,
                ep.deepread_url,
                ep.transcript_url,
                if ep.has_transcript { 1 } else { 0 },
                if ep.has_deepread { 1 } else { 0 },
                if ep.is_pick { 1 } else { 0 },
                ep.pick_why,
                pick_why_zh,
            ],
        )?;
        tx.execute(
            "INSERT INTO luminary_archive_episodes_fts (person_id, episode_id, title, title_zh, channel, tags, description)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                person_id,
                ep.id,
                ep.title,
                title_zh.as_deref().unwrap_or(""),
                ep.channel.as_deref().unwrap_or(""),
                tags_text,
                ep.description.as_deref().unwrap_or(""),
            ],
        )?;
    }

    for q in &bundle.quotes {
        let text_zh = q.text_zh.clone().or_else(|| cached_q_zh.get(&q.id).cloned());
        tx.execute(
            "INSERT OR REPLACE INTO luminary_archive_quotes (
                id, person_id, text_en, text_zh, year, date_str, kind,
                source_title, source_url, youtube_id, timestamp_sec
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                q.id,
                person_id,
                q.text_en,
                text_zh,
                q.year,
                q.date_str,
                q.kind,
                q.source_title,
                q.source_url,
                q.youtube_id,
                q.timestamp_sec,
            ],
        )?;
    }

    for p in bundle.predictions.iter().chain(bundle.auto_predictions.iter()) {
        let prev = cached_p_zh.get(&p.id);
        let claim_zh = p.claim_zh.clone().or_else(|| prev.and_then(|x| x.0.clone()));
        let outcome_zh = p.outcome_zh.clone().or_else(|| prev.and_then(|x| x.1.clone()));
        tx.execute(
            "INSERT OR REPLACE INTO luminary_archive_predictions (
                id, person_id, claim_en, claim_zh, quote_en, said_date, deadline,
                status, topic, outcome_en, outcome_zh, source_title, source_url, is_auto
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                p.id,
                person_id,
                p.claim_en,
                claim_zh,
                p.quote_en,
                p.said_date,
                p.deadline,
                p.status,
                p.topic,
                p.outcome_en,
                outcome_zh,
                p.source_title,
                p.source_url,
                if p.is_auto { 1 } else { 0 },
            ],
        )?;
    }

    let now = now_ms();
    tx.execute(
        "INSERT OR REPLACE INTO luminary_archive_extras (
            person_id, themes_json, essays_json, mentioned_books_json, mentioned_movies_json, sources_json, synced_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            person_id,
            serde_json::to_string(&bundle.themes).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&bundle.essays).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&bundle.mentioned_books).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&bundle.mentioned_movies).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(sources).unwrap_or_else(|_| "[]".into()),
            now,
        ],
    )?;

    tx.commit()?;
    Ok(())
}

// ============================================================================
// Public Async RPC Endpoints
// ============================================================================

pub async fn sync(state: &SipState, payload: &Value) -> Result<Value> {
    let person_id = payload
        .get("personId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 personId"))?;
    let force = payload.get("force").and_then(Value::as_bool).unwrap_or(false);

    let (sources, cached) = {
        let db = state.rss_db.lock();
        let conn = db.conn();
        crate::luminaries::ensure_seeded(conn)?;
        ensure_tables(conn)?;
        let sources = read_archive_sources_for_person(conn, person_id)?;
        let cached = read_summary_from_db(conn, person_id)?;
        (sources, cached)
    };

    if sources.is_empty() {
        return Ok(json!({ "summary": Value::Null, "cached": true }));
    }

    if !force {
        if let Some(ref sum) = cached {
            if sum.total_episodes > 0 && now_ms() - sum.synced_at < ARCHIVE_SYNC_TTL_MS {
                return Ok(json!({ "summary": sum, "cached": true }));
            }
        }
    }

    let mut bundles = Vec::with_capacity(sources.len());
    for src in &sources {
        bundles.push(fetch_source(person_id, src).await);
    }
    let mut merged = merge_bundles(bundles);
    if merged.episodes.is_empty() {
        if let Some(sum) = cached {
            return Ok(json!({ "summary": sum, "cached": true }));
        }
        return Err(anyhow!("暂未能从归档源拉取到数据，请稍后重试"));
    }

    // Lightly translate themes / top picks / mentioned book notes when English-only
    let mut trans_slots: Vec<(u8, usize)> = Vec::new();
    let mut trans_inputs: Vec<String> = Vec::new();
    for (idx, th) in merged.themes.iter().enumerate() {
        if needs_zh_translation(&th.title) {
            trans_slots.push((1, idx));
            trans_inputs.push(th.title.clone());
        }
        if needs_zh_translation(&th.intro) {
            trans_slots.push((2, idx));
            trans_inputs.push(th.intro.clone());
        }
    }
    for (idx, ep) in merged.episodes.iter().enumerate() {
        if ep.is_pick && ep.pick_why_zh.is_none() {
            if let Some(ref why) = ep.pick_why {
                if needs_zh_translation(why) {
                    trans_slots.push((3, idx));
                    trans_inputs.push(why.clone());
                }
            }
        }
    }
    for (idx, bk) in merged.mentioned_books.iter().enumerate() {
        if bk.title_zh.is_none() && needs_zh_translation(&bk.title) {
            trans_slots.push((4, idx));
            trans_inputs.push(bk.title.clone());
        }
        if let Some(ref note) = bk.note {
            if needs_zh_translation(note) {
                trans_slots.push((5, idx));
                trans_inputs.push(note.clone());
            }
        }
    }
    if !trans_inputs.is_empty() {
        let translated = translate_batch_safe(state, person_id, trans_inputs).await;
        for ((kind, idx), maybe_zh) in trans_slots.into_iter().zip(translated.into_iter()) {
            let Some(zh) = maybe_zh.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
                continue;
            };
            match kind {
                1 => merged.themes[idx].title = zh,
                2 => merged.themes[idx].intro = zh,
                3 => merged.episodes[idx].pick_why_zh = Some(zh),
                4 => merged.mentioned_books[idx].title_zh = Some(zh),
                5 => merged.mentioned_books[idx].note = Some(zh),
                _ => {}
            }
        }
    }

    let summary = {
        let db = state.rss_db.lock();
        let conn = db.conn();
        ensure_tables(conn)?;
        write_bundle_to_db(conn, person_id, &sources, &merged)?;
        read_summary_from_db(conn, person_id)?
    };
    Ok(json!({ "summary": summary, "cached": false }))
}

fn build_fts_query(raw: &str) -> String {
    raw.split_whitespace()
        .map(|tok| tok.replace('"', "").trim().to_string())
        .filter(|tok| !tok.is_empty())
        .map(|tok| format!("\"{tok}\"*"))
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn query_episodes_inner(
    conn: &Connection,
    person_id: &str,
    query: &str,
    year: Option<i64>,
    kind: Option<&str>,
    tag: Option<&str>,
    picks_only: bool,
    has_deepread: bool,
    sort: &str,
    offset: i64,
    limit: i64,
) -> Result<(i64, Vec<LuminaryArchiveEpisode>)> {
    let order_sql = match sort {
        "oldest" => "e.year ASC, e.date_str ASC, e.title ASC",
        "longest" => "COALESCE(e.duration_sec, 0) DESC, e.year DESC, e.date_str DESC",
        _ => "COALESCE(e.year, 0) DESC, COALESCE(e.date_str, '') DESC, e.is_pick DESC",
    };

    let build_filters = |use_fts: bool, use_like: bool| -> (String, Vec<rusqlite::types::Value>) {
        let mut clauses = vec!["e.person_id = ?".to_string()];
        let mut params_v = vec![rusqlite::types::Value::Text(person_id.to_string())];
        if let Some(y) = year {
            clauses.push("e.year = ?".to_string());
            params_v.push(rusqlite::types::Value::Integer(y));
        }
        if let Some(k) = kind.map(str::trim).filter(|s| !s.is_empty()) {
            clauses.push("e.kind = ?".to_string());
            params_v.push(rusqlite::types::Value::Text(k.to_string()));
        }
        if let Some(t) = tag.map(str::trim).filter(|s| !s.is_empty()) {
            clauses.push("LOWER(e.tags_json) LIKE ?".to_string());
            params_v.push(rusqlite::types::Value::Text(format!("%\"{}\"", t.to_ascii_lowercase()) + "%"));
        }
        if picks_only {
            clauses.push("e.is_pick = 1".to_string());
        }
        if has_deepread {
            clauses.push("e.has_deepread = 1".to_string());
        }
        if use_fts {
            clauses.push(
                "e.id IN (SELECT episode_id FROM luminary_archive_episodes_fts WHERE person_id = ? AND luminary_archive_episodes_fts MATCH ?)".to_string(),
            );
            params_v.push(rusqlite::types::Value::Text(person_id.to_string()));
            params_v.push(rusqlite::types::Value::Text(build_fts_query(query)));
        } else if use_like {
            let pat = format!("%{}%", query.trim().to_ascii_lowercase());
            clauses.push(
                "(LOWER(e.title) LIKE ? OR LOWER(COALESCE(e.title_zh,'')) LIKE ? OR LOWER(COALESCE(e.channel,'')) LIKE ? OR LOWER(COALESCE(e.tags_json,'')) LIKE ? OR LOWER(COALESCE(e.description,'')) LIKE ?)".to_string(),
            );
            for _ in 0..5 {
                params_v.push(rusqlite::types::Value::Text(pat.clone()));
            }
        }
        (clauses.join(" AND "), params_v)
    };

    let q_trimmed = query.trim();
    let (where_sql, params_v) = if q_trimmed.is_empty() {
        build_filters(false, false)
    } else {
        let is_cjk = q_trimmed
            .chars()
            .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
        if is_cjk {
            build_filters(false, true)
        } else {
            let fts = build_fts_query(q_trimmed);
            if fts.is_empty() {
                build_filters(false, false)
            } else {
                let (w, p) = build_filters(true, false);
                let cnt_sql = format!("SELECT COUNT(*) FROM luminary_archive_episodes e WHERE {w}");
                let cnt = conn
                    .query_row(&cnt_sql, rusqlite::params_from_iter(p.iter()), |r| r.get::<_, i64>(0))
                    .unwrap_or(0);
                if cnt > 0 {
                    (w, p)
                } else {
                    build_filters(false, true)
                }
            }
        }
    };

    let total_sql = format!("SELECT COUNT(*) FROM luminary_archive_episodes e WHERE {where_sql}");
    let total: i64 = conn.query_row(&total_sql, rusqlite::params_from_iter(params_v.iter()), |r| r.get(0))?;

    let mut page_params = params_v;
    page_params.push(rusqlite::types::Value::Integer(limit));
    page_params.push(rusqlite::types::Value::Integer(offset));
    let rows_sql = format!(
        "SELECT e.id, e.person_id, e.dedup_key, e.source_kind, e.slug, e.youtube_id,
                e.title, e.title_zh, e.channel, e.date_str, e.year, e.duration_sec,
                e.kind, e.tags_json, e.description, e.url, e.thumbnail_url,
                e.deepread_url, e.transcript_url, e.has_transcript, e.has_deepread,
                e.is_pick, e.pick_why, e.pick_why_zh
         FROM luminary_archive_episodes e
         WHERE {where_sql}
         ORDER BY {order_sql}
         LIMIT ? OFFSET ?"
    );
    let mut stmt = conn.prepare(&rows_sql)?;
    let mapped = stmt.query_map(rusqlite::params_from_iter(page_params.iter()), |r| {
        let tags_json: String = r.get(13)?;
        Ok(LuminaryArchiveEpisode {
            id: r.get(0)?,
            person_id: r.get(1)?,
            dedup_key: r.get(2)?,
            source_kind: r.get(3)?,
            slug: r.get(4)?,
            youtube_id: r.get(5)?,
            title: r.get(6)?,
            title_zh: r.get(7)?,
            channel: r.get(8)?,
            date_str: r.get(9)?,
            year: r.get(10)?,
            duration_sec: r.get(11)?,
            kind: r.get(12)?,
            tags: serde_json::from_str(&tags_json).unwrap_or_default(),
            description: r.get(14)?,
            url: r.get(15)?,
            thumbnail_url: r.get(16)?,
            deepread_url: r.get(17)?,
            transcript_url: r.get(18)?,
            has_transcript: r.get::<_, i64>(19)? != 0,
            has_deepread: r.get::<_, i64>(20)? != 0,
            is_pick: r.get::<_, i64>(21)? != 0,
            pick_why: r.get(22)?,
            pick_why_zh: r.get(23)?,
        })
    })?;
    let mut items = Vec::new();
    for row in mapped {
        items.push(row?);
    }
    Ok((total, items))
}

pub async fn query_episodes(state: &SipState, payload: &Value) -> Result<Value> {
    let person_id = payload
        .get("personId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 personId"))?;
    let query = payload.get("query").and_then(Value::as_str).unwrap_or("");
    let year = payload.get("year").and_then(Value::as_i64).filter(|y| *y > 1900);
    let kind = payload.get("kind").and_then(Value::as_str);
    let tag = payload.get("tag").and_then(Value::as_str);
    let picks_only = payload.get("picksOnly").and_then(Value::as_bool).unwrap_or(false);
    let has_deepread = payload.get("hasDeepread").and_then(Value::as_bool).unwrap_or(false);
    let sort = payload.get("sort").and_then(Value::as_str).unwrap_or("newest");
    let offset = payload.get("offset").and_then(Value::as_i64).unwrap_or(0).max(0);
    let limit = payload.get("limit").and_then(Value::as_i64).unwrap_or(24).clamp(1, 100);
    let translate = payload.get("translate").and_then(Value::as_bool).unwrap_or(true);

    let (total, mut items) = {
        let db = state.rss_db.lock();
        let conn = db.conn();
        ensure_tables(conn)?;
        query_episodes_inner(
            conn, person_id, query, year, kind, tag, picks_only, has_deepread, sort, offset, limit,
        )?
    };

    if translate && !items.is_empty() {
        let slots: Vec<usize> = items
            .iter()
            .enumerate()
            .filter(|(_, e)| e.title_zh.is_none() && needs_zh_translation(&e.title))
            .map(|(i, _)| i)
            .collect();
        if !slots.is_empty() {
            let texts: Vec<String> = slots.iter().map(|&i| items[i].title.clone()).collect();
            let translated = translate_batch_safe(state, person_id, texts).await;
            let mut updates = Vec::new();
            for (slot, maybe_zh) in slots.into_iter().zip(translated.into_iter()) {
                if let Some(zh) = maybe_zh.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                    items[slot].title_zh = Some(zh.clone());
                    updates.push((items[slot].id.clone(), zh));
                }
            }
            if !updates.is_empty() {
                let db = state.rss_db.lock();
                let conn = db.conn();
                for (id, zh) in updates {
                    let _ = conn.execute(
                        "UPDATE luminary_archive_episodes SET title_zh = ?1 WHERE id = ?2",
                        params![zh, id],
                    );
                }
            }
        }
    }

    for item in &mut items {
        if let Some(raw) = item.thumbnail_url.as_deref().map(str::trim).filter(|s| s.starts_with("http://") || s.starts_with("https://")) {
            item.thumbnail_url = Some(state.book_server.cached_thumb_url(raw));
        } else if let Some(ref yt) = item.youtube_id.as_deref().filter(|s| !s.is_empty()) {
            let yt_url = format!("https://i.ytimg.com/vi/{yt}/hqdefault.jpg");
            item.thumbnail_url = Some(state.book_server.cached_thumb_url(&yt_url));
        }
    }

    Ok(json!({
        "total": total,
        "items": items,
        "offset": offset,
        "limit": limit,
    }))
}

pub async fn query_quotes(state: &SipState, payload: &Value) -> Result<Value> {
    let person_id = payload
        .get("personId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 personId"))?;
    let query = payload.get("query").and_then(Value::as_str).unwrap_or("").trim();
    let year = payload.get("year").and_then(Value::as_i64).filter(|y| *y > 1900);
    let offset = payload.get("offset").and_then(Value::as_i64).unwrap_or(0).max(0);
    let limit = payload.get("limit").and_then(Value::as_i64).unwrap_or(20).clamp(1, 100);
    let translate = payload.get("translate").and_then(Value::as_bool).unwrap_or(true);

    let (total, mut items, years) = {
        let db = state.rss_db.lock();
        let conn = db.conn();
        ensure_tables(conn)?;
        let mut clauses = vec!["person_id = ?".to_string()];
        let mut params_v = vec![rusqlite::types::Value::Text(person_id.to_string())];
        if let Some(y) = year {
            clauses.push("year = ?".to_string());
            params_v.push(rusqlite::types::Value::Integer(y));
        }
        if !query.is_empty() {
            let pat = format!("%{}%", query.to_ascii_lowercase());
            clauses.push("(LOWER(text_en) LIKE ? OR LOWER(COALESCE(text_zh,'')) LIKE ? OR LOWER(COALESCE(source_title,'')) LIKE ?)".to_string());
            for _ in 0..3 {
                params_v.push(rusqlite::types::Value::Text(pat.clone()));
            }
        }
        let where_sql = clauses.join(" AND ");
        let total: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM luminary_archive_quotes WHERE {where_sql}"),
            rusqlite::params_from_iter(params_v.iter()),
            |r| r.get(0),
        )?;
        let mut page_p = params_v;
        page_p.push(rusqlite::types::Value::Integer(limit));
        page_p.push(rusqlite::types::Value::Integer(offset));
        let mut stmt = conn.prepare(&format!(
            "SELECT id, person_id, text_en, text_zh, year, date_str, kind,
                    source_title, source_url, youtube_id, timestamp_sec
             FROM luminary_archive_quotes
             WHERE {where_sql}
             ORDER BY COALESCE(year, 0) DESC, rowid ASC
             LIMIT ? OFFSET ?"
        ))?;
        let rows = stmt.query_map(rusqlite::params_from_iter(page_p.iter()), |r| {
            Ok(LuminaryArchiveQuote {
                id: r.get(0)?,
                person_id: r.get(1)?,
                text_en: r.get(2)?,
                text_zh: r.get(3)?,
                year: r.get(4)?,
                date_str: r.get(5)?,
                kind: r.get(6)?,
                source_title: r.get(7)?,
                source_url: r.get(8)?,
                youtube_id: r.get(9)?,
                timestamp_sec: r.get(10)?,
            })
        })?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        let mut ystmt = conn.prepare(
            "SELECT DISTINCT year FROM luminary_archive_quotes WHERE person_id = ?1 AND year IS NOT NULL ORDER BY year DESC",
        )?;
        let years: Vec<i64> = ystmt
            .query_map(params![person_id], |r| r.get(0))?
            .flatten()
            .collect();
        (total, items, years)
    };

    if translate && !items.is_empty() {
        let slots: Vec<usize> = items
            .iter()
            .enumerate()
            .filter(|(_, q)| q.text_zh.is_none() && needs_zh_translation(&q.text_en))
            .map(|(i, _)| i)
            .collect();
        if !slots.is_empty() {
            let texts: Vec<String> = slots.iter().map(|&i| items[i].text_en.clone()).collect();
            let translated = translate_batch_safe(state, person_id, texts).await;
            let mut updates = Vec::new();
            for (slot, maybe_zh) in slots.into_iter().zip(translated.into_iter()) {
                if let Some(zh) = maybe_zh.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                    items[slot].text_zh = Some(zh.clone());
                    updates.push((items[slot].id.clone(), zh));
                }
            }
            if !updates.is_empty() {
                let db = state.rss_db.lock();
                let conn = db.conn();
                for (id, zh) in updates {
                    let _ = conn.execute(
                        "UPDATE luminary_archive_quotes SET text_zh = ?1 WHERE id = ?2",
                        params![zh, id],
                    );
                }
            }
        }
    }

    Ok(json!({
        "total": total,
        "items": items,
        "years": years,
    }))
}

pub async fn query_predictions(state: &SipState, payload: &Value) -> Result<Value> {
    let person_id = payload
        .get("personId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 personId"))?;
    let status_filter = payload
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all");
    let include_auto = payload.get("includeAuto").and_then(Value::as_bool).unwrap_or(false);
    let offset = payload.get("offset").and_then(Value::as_i64).unwrap_or(0).max(0);
    let limit = payload.get("limit").and_then(Value::as_i64).unwrap_or(30).clamp(1, 100);
    let translate = payload.get("translate").and_then(Value::as_bool).unwrap_or(true);

    let (counts, total, mut items) = {
        let db = state.rss_db.lock();
        let conn = db.conn();
        ensure_tables(conn)?;
        let auto_clause = if include_auto { "1=1" } else { "is_auto = 0" };
        let mut c_stmt = conn.prepare(&format!(
            "SELECT status, COUNT(*) FROM luminary_archive_predictions
             WHERE person_id = ?1 AND {auto_clause} GROUP BY status"
        ))?;
        let mut kept = 0i64;
        let mut late = 0i64;
        let mut missed = 0i64;
        let mut open = 0i64;
        for row in c_stmt.query_map(params![person_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?.flatten() {
            match row.0.as_str() {
                "kept" => kept += row.1,
                "late" => late += row.1,
                "missed" => missed += row.1,
                _ => open += row.1,
            }
        }
        let all_count = kept + late + missed + open;

        let mut clauses = vec!["person_id = ?".to_string(), auto_clause.to_string()];
        let mut params_v = vec![rusqlite::types::Value::Text(person_id.to_string())];
        if let Some(st) = status_filter {
            clauses.push("status = ?".to_string());
            params_v.push(rusqlite::types::Value::Text(normalize_prediction_status(st)));
        }
        let where_sql = clauses.join(" AND ");
        let total: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM luminary_archive_predictions WHERE {where_sql}"),
            rusqlite::params_from_iter(params_v.iter()),
            |r| r.get(0),
        )?;
        let mut page_p = params_v;
        page_p.push(rusqlite::types::Value::Integer(limit));
        page_p.push(rusqlite::types::Value::Integer(offset));
        let mut stmt = conn.prepare(&format!(
            "SELECT id, person_id, claim_en, claim_zh, quote_en, said_date, deadline,
                    status, topic, outcome_en, outcome_zh, source_title, source_url, is_auto
             FROM luminary_archive_predictions
             WHERE {where_sql}
             ORDER BY is_auto ASC, COALESCE(said_date, '') DESC, rowid ASC
             LIMIT ? OFFSET ?"
        ))?;
        let rows = stmt.query_map(rusqlite::params_from_iter(page_p.iter()), |r| {
            Ok(LuminaryArchivePrediction {
                id: r.get(0)?,
                person_id: r.get(1)?,
                claim_en: r.get(2)?,
                claim_zh: r.get(3)?,
                quote_en: r.get(4)?,
                said_date: r.get(5)?,
                deadline: r.get(6)?,
                status: r.get(7)?,
                topic: r.get(8)?,
                outcome_en: r.get(9)?,
                outcome_zh: r.get(10)?,
                source_title: r.get(11)?,
                source_url: r.get(12)?,
                is_auto: r.get::<_, i64>(13)? != 0,
            })
        })?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        (
            json!({ "all": all_count, "kept": kept, "late": late, "missed": missed, "open": open }),
            total,
            items,
        )
    };

    if translate && !items.is_empty() {
        let mut slots: Vec<(u8, usize)> = Vec::new();
        let mut texts: Vec<String> = Vec::new();
        for (i, p) in items.iter().enumerate() {
            if p.claim_zh.is_none() && needs_zh_translation(&p.claim_en) {
                slots.push((1, i));
                texts.push(p.claim_en.clone());
            }
            if p.outcome_zh.is_none() {
                if let Some(ref o) = p.outcome_en {
                    if needs_zh_translation(o) {
                        slots.push((2, i));
                        texts.push(o.clone());
                    }
                }
            }
        }
        if !texts.is_empty() {
            let translated = translate_batch_safe(state, person_id, texts).await;
            let mut updates: Vec<(u8, String, String)> = Vec::new();
            for ((field, idx), maybe_zh) in slots.into_iter().zip(translated.into_iter()) {
                if let Some(zh) = maybe_zh.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                    if field == 1 {
                        items[idx].claim_zh = Some(zh.clone());
                    } else {
                        items[idx].outcome_zh = Some(zh.clone());
                    }
                    updates.push((field, items[idx].id.clone(), zh));
                }
            }
            if !updates.is_empty() {
                let db = state.rss_db.lock();
                let conn = db.conn();
                for (field, id, zh) in updates {
                    if field == 1 {
                        let _ = conn.execute(
                            "UPDATE luminary_archive_predictions SET claim_zh = ?1 WHERE id = ?2",
                            params![zh, id],
                        );
                    } else {
                        let _ = conn.execute(
                            "UPDATE luminary_archive_predictions SET outcome_zh = ?1 WHERE id = ?2",
                            params![zh, id],
                        );
                    }
                }
            }
        }
    }

    Ok(json!({
        "total": total,
        "counts": counts,
        "items": items,
    }))
}

fn parse_transcript_segments(json_body: &str) -> Vec<Value> {
    let Ok(val) = serde_json::from_str::<Value>(json_body) else {
        return Vec::new();
    };
    let Some(segs) = val.get("segs").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(segs.len());
    for seg in segs {
        match seg {
            Value::Array(arr) if arr.len() >= 2 => {
                let sec = arr[0].as_f64().unwrap_or(0.0).max(0.0) as i64;
                let text = arr[1].as_str().unwrap_or("").trim();
                if !text.is_empty() {
                    out.push(json!({ "sec": sec, "text": text }));
                }
            }
            Value::String(s) => {
                let text = s.trim();
                if !text.is_empty() {
                    out.push(json!({ "sec": -1, "text": text }));
                }
            }
            Value::Object(obj) => {
                let sec = obj
                    .get("t")
                    .or_else(|| obj.get("sec"))
                    .and_then(Value::as_f64)
                    .map(|v| v.max(0.0) as i64)
                    .unwrap_or(-1);
                let text = obj
                    .get("text")
                    .or_else(|| obj.get("s"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if !text.is_empty() {
                    out.push(json!({ "sec": sec, "text": text }));
                }
            }
            _ => {}
        }
    }
    out
}

pub async fn fetch_content(state: &SipState, payload: &Value) -> Result<Value> {
    let person_id = payload
        .get("personId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 personId"))?;
    let episode_id = payload
        .get("episodeId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少 episodeId"))?;
    let mode = payload
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("deepread")
        .trim();
    let mode = if mode == "transcript" { "transcript" } else { "deepread" };
    let cache_key = format!("{episode_id}:{mode}");

    let (cached, ep_meta) = {
        let db = state.rss_db.lock();
        let conn = db.conn();
        ensure_tables(conn)?;
        let cached: Option<(Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT title, title_zh, body_markdown, segments_json, video_url, source_url
                 FROM luminary_archive_content_cache WHERE cache_key = ?1",
                params![cache_key],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .optional()?;
        let ep_meta: Option<(String, Option<String>, String, Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT title, title_zh, url, deepread_url, transcript_url
                 FROM luminary_archive_episodes WHERE id = ?1 AND person_id = ?2",
                params![episode_id, person_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        (cached, ep_meta)
    };

    if let Some((title, title_zh, body_md, segs_j, video_url, source_url)) = cached {
        let segments: Value = segs_j
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_else(|| json!([]));
        return Ok(json!({
            "mode": mode,
            "title": title.unwrap_or_default(),
            "titleZh": title_zh,
            "markdown": body_md,
            "segments": segments,
            "videoUrl": video_url,
            "sourceUrl": source_url,
            "cached": true,
        }));
    }

    let Some((title, title_zh, video_url, deepread_url, transcript_url)) = ep_meta else {
        return Err(anyhow!("未找到该期档案记录"));
    };

    let target_url = if mode == "deepread" {
        deepread_url.ok_or_else(|| anyhow!("该期暂无中文精读"))?
    } else {
        transcript_url.ok_or_else(|| anyhow!("该期暂无逐字稿"))?
    };

    let body = fetch_text_opt(target_url.clone())
        .await
        .ok_or_else(|| anyhow!("拉取内容失败，请检查网络后重试"))?;

    let (markdown, segments_val, segs_json) = if mode == "deepread" {
        (Some(body), json!([]), "[]".to_string())
    } else {
        let segs = parse_transcript_segments(&body);
        let j = serde_json::to_string(&segs).unwrap_or_else(|_| "[]".into());
        (None, Value::Array(segs), j)
    };

    {
        let db = state.rss_db.lock();
        let conn = db.conn();
        let _ = conn.execute(
            "INSERT OR REPLACE INTO luminary_archive_content_cache (
                cache_key, person_id, content_type, title, title_zh, body_markdown,
                segments_json, video_url, source_url, fetched_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                cache_key,
                person_id,
                mode,
                title,
                title_zh,
                markdown,
                segs_json,
                video_url,
                target_url,
                now_ms(),
            ],
        );
    }

    Ok(json!({
        "mode": mode,
        "title": title,
        "titleZh": title_zh,
        "markdown": markdown,
        "segments": segments_val,
        "videoUrl": video_url,
        "sourceUrl": target_url,
        "cached": false,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        ensure_tables(&conn).unwrap();
        conn
    }

    #[test]
    fn parses_qiaomu_archive_endpoints() {
        let eps = parse_qiaomu_episodes(
            "elon-musk",
            "https://elon.qiaomu.ai",
            r#"{"updated":"2026-11-16","episodes":[{"s":"zip2-1998","t":"Elon on Zip2","zh":"1998谈Zip2","d":"1998","y":"DUhM2-mAdEk","ch":"PodiumVC","k":"访谈","a":["startups"],"sec":287,"tr":true,"r":1,"pick":1}]}"#,
        );
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0].youtube_id.as_deref(), Some("DUhM2-mAdEk"));
        assert!(eps[0].has_deepread && eps[0].has_transcript && eps[0].is_pick);
        assert_eq!(eps[0].deepread_url.as_deref(), Some("https://elon.qiaomu.ai/ep/zip2-1998/index.md"));

        let qhtml = r#"<section class="qy-year" id="y2026"><ol><li><blockquote class="qy-quote bi"><p class="q-zh">不只是宇航员。</p><p class="q-en" lang="en">Not just astronauts.</p></blockquote><p class="qy-meta"><span class="qy-src-text">AP News</span><a class="qy-src" href="/ep/zip2-1998/">来源</a></p></li></ol></section>"#;
        let quotes = parse_qiaomu_quotes_html("elon-musk", "https://elon.qiaomu.ai", qhtml);
        assert_eq!(quotes.len(), 1);
        assert_eq!(quotes[0].year, Some(2026));
        assert_eq!(quotes[0].text_zh.as_deref(), Some("不只是宇航员。"));
        assert_eq!(quotes[0].source_url.as_deref(), Some("https://elon.qiaomu.ai/ep/zip2-1998/"));

        let phtml = r#"<article class="pr-card st-kept"><div class="pr-head"><span class="pr-status">已兑现</span><span class="pr-topic">Tesla</span><time class="pr-said">2006年8月 说</time></div><p class="pr-claim">秘密宏图</p><blockquote class="pr-quote">Build sports car.</blockquote><p class="pr-outcome"><b>结果：</b>完成。</p><p class="pr-src">出处：<a href="https://tesla.com/blog">Tesla blog</a></p></article>"#;
        let preds = parse_qiaomu_predictions_html("elon-musk", "https://elon.qiaomu.ai", phtml);
        assert_eq!(preds.len(), 1);
        assert_eq!(preds[0].status, "kept");
        assert_eq!(preds[0].outcome_zh.as_deref(), Some("完成。"));

        let thtml = r#"<article class="th-card" id="ai"><h2>人工智能 <span lang="en">Artificial intelligence</span></h2><p>他推动AI安全。</p><p class="th-meta">他谈过 32 次这个主题 · 高峰在 2014 年</p></article>"#;
        let themes = parse_qiaomu_themes_html(thtml);
        assert_eq!(themes.len(), 1);
        assert_eq!(themes[0].key, "ai");
        assert_eq!(themes[0].count, 32);
        assert_eq!(themes[0].peak_year, Some(2014));

        let shtml = r#"<h2>马斯克书单</h2><ol class="bk-list"><li class="bk"><img class="bk-img" src="/assets/books/1.webp"><div class="bk-h"><b>《银河系漫游指南》</b><span lang="en">Hitchhiker's Guide</span></div><p class="bk-note">问对问题</p><a class="bk-ex" href="/ep/zip2-1998/?t=10"><span class="ph-s">Douglas Adams</span><span class="ph-src">▶ 2023 · DealBook</span></a><a class="bk-more" href="/search">35 场视频里提到过</a><a class="bk-hb" href="https://hackerbooks.qiaomu.ai/book/1">黑客书架</a></li></ol><h2>马斯克片单</h2><ol class="bk-list mv-list"><li class="bk"><a class="bk-cv" href="https://douban.com/1"><img class="bk-img" src="/assets/movies/1.webp"></a><div class="bk-h"><b>《星际迷航》</b><span lang="en">Star Trek</span><small class="mv-meta">1966 · 剧集</small></div><p class="bk-note">最爱</p><a class="bk-ex" href="/ep/zip2-1998/"><span class="ph-s">Make Star Trek real.</span><span class="ph-src">2026 · Dimon</span></a></li></ol>"#;
        let (books, movies) = parse_qiaomu_stats_books_movies_html("https://elon.qiaomu.ai", shtml);
        assert_eq!(books.len(), 1);
        assert_eq!(books[0].mention_count, Some(35));
        assert_eq!(books[0].cover_url.as_deref(), Some("https://elon.qiaomu.ai/assets/books/1.webp"));
        assert_eq!(movies.len(), 1);
        assert_eq!(movies[0].meta.as_deref(), Some("1966 · 剧集"));
    }

    #[test]
    fn parses_sv_bundle_and_jensentalks_and_merges() {
        let sv = parse_sv_bundle(
            "jensen-huang",
            "https://silicon-valley.tech/jensen",
            Some(r#"[{"p":"yt","id":"abc123XYZ00","t":"Jensen GTC","ch":"NVIDIA","sec":3600,"d":"2025-03-18","k":"keynote","a":["ai","gpu"],"tr":true}]"#),
            Some(r#"[{"v":"yt-abc123XYZ00","why":["Classic GTC keynote."]}]"#),
            Some(r#"[{"id":"s0","t":"AI is tap water.","d":"2025","src":"Talk"}]"#),
            Some(r#"[{"said":"2020-01-01","deadline":"2022","status":"late","topic":"gpu","claim":["Next GPU on schedule."],"outcome":["Shipped later."]}]"#),
            Some(r#"[{"d":"2026-08-31","y":2027,"t":"Huge year ahead.","k":"v","src":"Q2"}]"#),
            Some(r#"[{"key":"ai","title":["The AI era"],"intro":["Deep learning bet."],"n":27,"freq":{"2023":197.3,"2024":172.0}}]"#),
            Some(r#"[{"title":"The Innovator's Dilemma","author":"Christensen","year":1997,"why":["Influenced Jensen."],"cites":[{"vid":"abc123XYZ00","t":120.5,"quote":"Read it"}]}]"#),
        );
        assert_eq!(sv.episodes.len(), 1);
        assert!(sv.episodes[0].is_pick && sv.episodes[0].has_transcript);
        assert_eq!(sv.quotes.len(), 1);
        assert_eq!(sv.predictions.len(), 1);
        assert_eq!(sv.auto_predictions.len(), 1);
        assert_eq!(sv.themes[0].freq_by_year.len(), 2);
        assert_eq!(sv.mentioned_books[0].episode_url.as_deref(), Some("https://www.youtube.com/watch?v=abc123XYZ00&t=120s"));

        let js = r#"var x=JSON.parse(`[{"id":"2025-gtc","title":"Jensen GTC\xA02025","date":"2025-03-18","source":"youtube","sourceId":"abc123XYZ00","url":"https://www.youtube.com/watch?v=abc123XYZ00","duration":3600,"description":"Keynote \\"AI\\" talk","tags":["gtc","keynote"]}]`);"#;
        let jt_eps = parse_jensentalks_js_videos("jensen-huang", "https://www.jensentalks.com", js);
        assert_eq!(jt_eps.len(), 1);
        assert!(jt_eps[0].title.contains("2025"));
        assert_eq!(jt_eps[0].tags, vec!["gtc", "keynote"]);

        let mut jt = ParsedArchiveBundle::default();
        jt.episodes = jt_eps;
        let merged = merge_bundles(vec![jt, sv]);
        assert_eq!(merged.episodes.len(), 1, "should deduplicate by youtube_id");
        assert!(merged.episodes[0].has_transcript && merged.episodes[0].is_pick);
        assert!(merged.episodes[0].tags.contains(&"ai".to_string()));
        assert_eq!(merged.quotes.len(), 1);

        let conn = mem_db();
        let src = vec![LuminaryArchiveSource {
            kind: "jensentalks".into(),
            base_url: "https://www.jensentalks.com".into(),
            label: "Jensen Talks".into(),
            lang: "en".into(),
        }];
        write_bundle_to_db(&conn, "jensen-huang", &src, &merged).unwrap();
        let (total, found) = query_episodes_inner(&conn, "jensen-huang", "GTC", None, None, None, false, false, "newest", 0, 20).unwrap();
        assert_eq!(total, 1);
        assert_eq!(found[0].youtube_id.as_deref(), Some("abc123XYZ00"));

        let segs = parse_transcript_segments(r#"{"mode":"podcast","segs":[[12.5,"Hello world"],[40,"Second line"]]}"#);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0]["sec"].as_i64(), Some(12));
    }

    #[test]
    fn merge_bundles_deduplicates_same_date_and_title_without_youtube_id() {
        let b1 = ParsedArchiveBundle {
            episodes: vec![LuminaryArchiveEpisode {
                id: "ep1".into(),
                person_id: "elon-musk".into(),
                dedup_key: "url:elon.qiaomu.ai/ep/cybertruck".into(),
                source_kind: "qiaomu_archive".into(),
                title: "Cybertruck talk with Joe Rogan and The Rock".into(),
                date_str: Some("2023-11-15".into()),
                url: "https://elon.qiaomu.ai/ep/cybertruck/".into(),
                deepread_url: Some("https://elon.qiaomu.ai/ep/cybertruck/index.md".into()),
                has_deepread: true,
                has_transcript: false,
                ..Default::default()
            }],
            ..Default::default()
        };
        let b2 = ParsedArchiveBundle {
            episodes: vec![LuminaryArchiveEpisode {
                id: "ep2".into(),
                person_id: "elon-musk".into(),
                dedup_key: "yt:abc123def45".into(),
                source_kind: "silicon_valley_tech".into(),
                youtube_id: Some("abc123def45".into()),
                title: "Cybertruck talk with Joe Rogan and The Rock!".into(),
                date_str: Some("2023-11-15".into()),
                url: "https://www.youtube.com/watch?v=abc123def45".into(),
                has_deepread: false,
                has_transcript: true,
                ..Default::default()
            }],
            ..Default::default()
        };
        let merged = merge_bundles(vec![b1, b2]);
        assert_eq!(merged.episodes.len(), 1);
        let ep = &merged.episodes[0];
        assert!(ep.has_deepread);
        assert!(ep.has_transcript);
        assert_eq!(ep.youtube_id.as_deref(), Some("abc123def45"));
        assert_eq!(ep.url, "https://www.youtube.com/watch?v=abc123def45");
        assert!(ep.thumbnail_url.as_deref().unwrap_or("").contains("abc123def45"));
    }

    #[test]
    #[ignore = "live network smoke test against elon.qiaomu.ai, jensentalks.com, silicon-valley.tech"]
    fn live_smoke_fetches_elon_jensen_altman() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let elon = fetch_source(
                "elon-musk",
                &LuminaryArchiveSource {
                    kind: "qiaomu_archive".into(),
                    base_url: "https://elon.qiaomu.ai".into(),
                    label: "马斯克全访谈".into(),
                    lang: "zh-CN".into(),
                },
            )
            .await;
            println!(
                "ELON: eps={}, deepreads={}, quotes={}, preds={}, themes={}, books={}, movies={}",
                elon.episodes.len(),
                elon.episodes.iter().filter(|e| e.has_deepread).count(),
                elon.quotes.len(),
                elon.predictions.len(),
                elon.themes.len(),
                elon.mentioned_books.len(),
                elon.mentioned_movies.len(),
            );
            assert!(elon.episodes.len() >= 500, "elon episodes too few");
            assert!(elon.quotes.len() >= 300, "elon quotes too few");
            assert!(elon.predictions.len() >= 15, "elon predictions too few");
            assert!(elon.themes.len() >= 6, "elon themes too few");
            assert!(elon.mentioned_books.len() >= 15, "elon books too few");

            let jt = fetch_source(
                "jensen-huang",
                &LuminaryArchiveSource {
                    kind: "jensentalks".into(),
                    base_url: "https://www.jensentalks.com".into(),
                    label: "Jensen Talks".into(),
                    lang: "en".into(),
                },
            )
            .await;
            println!(
                "JENSEN (jensentalks): eps={}, essays={}",
                jt.episodes.len(),
                jt.essays.len(),
            );
            assert!(jt.episodes.len() >= 300, "jensentalks episodes too few");
            assert!(jt.essays.len() >= 3, "jensentalks essays too few");

            let sv_jensen = fetch_source(
                "jensen-huang",
                &LuminaryArchiveSource {
                    kind: "silicon_valley_tech".into(),
                    base_url: "https://silicon-valley.tech/jensen".into(),
                    label: "SV Jensen".into(),
                    lang: "en".into(),
                },
            )
            .await;
            let merged_j = merge_bundles(vec![jt, sv_jensen]);
            println!(
                "JENSEN (merged): eps={}, transcripts={}, quotes={}, preds={}, auto_preds={}, themes={}",
                merged_j.episodes.len(),
                merged_j.episodes.iter().filter(|e| e.has_transcript).count(),
                merged_j.quotes.len(),
                merged_j.predictions.len(),
                merged_j.auto_predictions.len(),
                merged_j.themes.len(),
            );
            assert!(merged_j.episodes.len() >= 400);
            assert!(merged_j.quotes.len() >= 300);

            let alt = fetch_source(
                "sam-altman",
                &LuminaryArchiveSource {
                    kind: "silicon_valley_tech".into(),
                    base_url: "https://silicon-valley.tech/altman".into(),
                    label: "SV Altman".into(),
                    lang: "en".into(),
                },
            )
            .await;
            println!(
                "ALTMAN: eps={}, transcripts={}, quotes={}, preds={}, books={}",
                alt.episodes.len(),
                alt.episodes.iter().filter(|e| e.has_transcript).count(),
                alt.quotes.len(),
                alt.predictions.len(),
                alt.mentioned_books.len(),
            );
            assert!(alt.episodes.len() >= 100);
            assert!(alt.quotes.len() >= 100);
            assert!(alt.predictions.len() >= 20);
        });
    }
}
