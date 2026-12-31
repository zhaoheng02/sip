//! [INPUT]: 本地已提交搜索、学习配置开关、真实阅读/播客收听/划线、其他会话提问与新入库未读文章或剪藏。
//! [OUTPUT]: xiaowai_watch 处理 search/clear/dismiss/peek，本地提取短期与长期反复出现的兴趣，返回延伸阅读、可选摘录与独立的本机匹配依据。
//! [POS]: 零云调用、无长锁与全表扫描。遵守回顾与跨会话开关，关闭时停用并清理额外索引，不归因用户观点。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{
    SipState, assistant_dir, atomic_write, continuity, dialogue, heartbeat::local_start,
    load_config, passages, profile, read_messages, recall, sessions, truncate_chars,
};
use crate::{
    ambient_brain::strip_markup_and_urls,
    knowledge::normalize_match_url,
    reading_preferences::{SOURCE_MUTE_MS, effective_events, is_source_mute, normalize_ts_ms},
    recommend_terms::tokenize_with_concepts,
    rss_db::RssArticle,
};
use anyhow::{Result, anyhow};
use chrono::{DateTime, Days, Local, NaiveDate};
use parking_lot::Mutex;
use regex::Regex;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::{HashMap, HashSet}, fs, io::ErrorKind, path::{Path, PathBuf}, sync::LazyLock};
use unicode_segmentation::UnicodeSegmentation;

const DAY_MS: i64 = 86_400_000;
const SHORT_DAYS: i64 = 14;
const SEARCH_ACTIVE_DAYS: i64 = 30;
const LONG_DAYS: u64 = 180;
const CANDIDATE_FRESH_DAYS: i64 = 30;
const MAX_QUERY_CHARS: usize = 80;
const MAX_SEARCHES: usize = 24;
const MAX_DISMISSED: usize = 256;
const MAX_OTHER_SESSIONS: usize = 32;
const MAX_SESSION_QUESTIONS: usize = 48;
const BODY_BUDGET: usize = passages::MAX_ARTICLE_BYTES;
const SCAN_BUDGET: usize = 2 * BODY_BUDGET;
static WATCH_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedSearch { query: String, at: i64 }

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatchStore {
    #[serde(default)] searches: Vec<SavedSearch>,
    #[serde(default)] dismissed: HashMap<String, i64>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum SignalKind { Search, Question, Highlight, Read, Listen }

struct Signal {
    kind: SignalKind,
    day: NaiveDate,
    origin_key: String,
    label: String,
    terms: HashSet<String>,
    concepts: HashSet<String>,
    phrases: Vec<String>,
}

#[derive(Default)]
struct TermStats {
    short_weight: f64,
    days: HashSet<NaiveDate>,
    origins: HashSet<String>,
    kinds: HashSet<SignalKind>,
}
impl TermStats {
    fn recurring(&self) -> bool { self.origins.len() >= 2 && (self.days.len() >= 2 || self.kinds.len() >= 2) }
    fn active(&self) -> bool { self.short_weight >= 1.4 || self.recurring() }
}

#[derive(Clone, Copy)]
enum Lang { ZhCn, ZhTw, Ja, En }

impl Lang {
    fn parse(raw: &str) -> Self {
        let low = raw.trim().to_ascii_lowercase();
        if low.starts_with("ja") { Self::Ja }
        else if low.starts_with("en") { Self::En }
        else if low.contains("tw") || low.contains("hk") || low.contains("hant") { Self::ZhTw }
        else { Self::ZhCn }
    }
    fn prefix(self, kind: SignalKind) -> &'static str {
        const TABLE: [[&str; 5]; 4] = [
            ["搜索", "提问", "划线", "阅读", "收听"],
            ["搜尋", "提問", "劃線", "閱讀", "收聽"],
            ["検索", "質問", "ハイライト", "既読", "聴取"],
            ["Search", "Question", "Highlight", "Read", "Listened"],
        ];
        TABLE[self as usize][kind as usize]
    }
    fn reason(self, topic: &str, title: &str, quote: &str) -> String {
        let heading = match self {
            Self::ZhCn => "延伸阅读",
            Self::ZhTw => "延伸閱讀",
            Self::Ja => "あわせて読みたい記事",
            Self::En => "Related reading",
        };
        // 只从读者可见的文章文本取主题，保留原文大小写。搜索和提问留在展开的依据里。
        let topic = topic.trim();
        if (2..=24).contains(&topic.chars().count()) && !topic.contains(['\n', '\r', '？', '?']) {
            let key = topic.to_ascii_lowercase();
            for text in [title, quote] {
                let lower = text.to_ascii_lowercase();
                if profile::contains_topic(&lower, &key)
                    && let Some(pos) = lower.find(&key)
                {
                    return format!("{heading} · {}", &text[pos..pos + key.len()]);
                }
            }
        }
        heading.into()
    }
}

fn watch_path(data_dir: &Path) -> PathBuf { assistant_dir(data_dir).join("xiaowai_watch.json") }
fn erase_store(data_dir: &Path) -> Result<()> {
    match fs::remove_file(watch_path(data_dir)) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}
fn load_store(data_dir: &Path) -> WatchStore {
    fs::read(watch_path(data_dir)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
fn save_store(data_dir: &Path, store: &WatchStore) -> Result<()> {
    if store.searches.is_empty() && store.dismissed.is_empty() {
        return erase_store(data_dir);
    }
    atomic_write(&watch_path(data_dir), &serde_json::to_string(store)?)
}

fn is_sensitive(text: &str) -> bool {
    static SENSITIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)身份[证證]|住址|手机号|手机号码|電話號碼|银行卡|銀行卡|賬號|[账帳]号|病历|病歷|确诊|確診|抑郁|憂鬱|自杀|自殺|",
            r"(?i)https?://|[a-z0-9.+_-]+@[a-z0-9.-]+|password|api[_ -]?key|sk-[a-z0-9_-]{12,}|私密|不要记录|不要記錄|保密|离婚|離婚|密码|密碼|验证码|驗證碼|",
            r"\b(?:diagnosis|suicide|self.harm|depression|divorce|private|confidential|passport|secret|token|ssn|credit\s*card)\b|",
            r"\b(?:gh[po]_[a-z0-9]{12,}|xox[baprs]-[a-z0-9-]{10,}|akia[0-9a-z]{12,})\b|",
            r"秘密|個人情報|診断|パスワード|(?:\d[\s-]?){10,}"
        )).unwrap()
    });
    SENSITIVE.is_match(text)
}

fn collapse_ws(raw: &str) -> String { raw.split_whitespace().collect::<Vec<_>>().join(" ") }
fn normalize_key(text: &str) -> String { collapse_ws(text).to_lowercase() }
fn search_strings(store: &WatchStore) -> Vec<String> { store.searches.iter().map(|s| s.query.clone()).collect() }

fn sanitize_query(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || is_sensitive(trimmed)
        || continuity::refuses(trimmed) || dialogue::skip_recall(trimmed)
    { return None; }
    let compact: String = collapse_ws(&continuity::clean(trimmed, MAX_QUERY_CHARS)).chars().take(MAX_QUERY_CHARS).collect();
    let compact = compact.trim().to_string();
    if compact.chars().count() < 2 || is_sensitive(&compact) { return None; }
    (!continuity::terms(&compact).is_empty() || compact.chars().filter(|c| c.is_alphanumeric()).count() >= 2).then_some(compact)
}

fn url_key(link: &str) -> Option<String> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let url = normalize_match_url(link);
    if url.is_empty() { return None; }
    let mut hasher = DefaultHasher::new();
    url.hash(&mut hasher);
    Some(format!("url:{}", hasher.finish()))
}

fn is_dismissed(store: &WatchStore, article_id: &str) -> bool {
    let bare = article_id.strip_prefix("article:").or_else(|| article_id.strip_prefix("watch:")).unwrap_or(article_id);
    store.dismissed.contains_key(bare)
        || store.dismissed.contains_key(&format!("article:{bare}"))
        || store.dismissed.contains_key(&format!("watch:{bare}"))
}

fn extract_concepts(text: &str) -> HashSet<String> {
    let lower = text.to_lowercase();
    let mut set: HashSet<String> = tokenize_with_concepts(&lower).into_keys().filter(|k| k.starts_with("concept:")).collect();
    for aliases in [
        &["spaced repetition", "间隔重复", "间隔复习", "間隔複習", "遗忘曲线", "遺忘曲線", "エビングハウス"][..],
        &["shadowing", "シャドーイング", "跟读", "跟讀", "影子练习"],
        &["filter bubble", "echo chamber", "信息茧房", "同温层", "回音室"],
        &["coastal wetland", "沿海湿地", "沿海濕地", "滨海湿地"],
    ] {
        if aliases.iter().any(|a| lower.contains(a)) { set.insert(format!("alias:{}", aliases[0])); }
    }
    set
}

fn extract_phrases(raw: &str, is_search: bool) -> Vec<String> {
    let mut out = Vec::new();
    let compact = collapse_ws(raw);
    let clen = compact.chars().count();
    if is_search && clen <= 48 && ((compact.is_ascii() && clen >= 3) || (!compact.is_ascii() && clen >= 2)) {
        out.push(compact.clone());
    }
    for part in compact.split(['，', '。', '、', '？', '！', '；', '：', ',', '.', '?', '!', ';', ':', '(', ')', '（', '）', '《', '》', '「', '」', '"', '|', '｜', '/']) {
        let p = part.trim();
        let len = p.chars().count();
        let has_cjk = p.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
        let valid = if has_cjk { (3..=24).contains(&len) && !continuity::terms(p).is_empty() }
            else { (4..=36).contains(&len) && (is_search || p.contains(' ') || len >= 6) };
        if valid && !out.iter().any(|e| e.eq_ignore_ascii_case(p)) { out.push(p.to_string()); }
        if out.len() >= 4 { break; }
    }
    out
}

fn build_signal(kind: SignalKind, day: NaiveDate, origin_key: String, label: String, text: String) -> Option<Signal> {
    if is_sensitive(&text) || continuity::refuses(&text) { return None; }
    let clean_text = continuity::clean(&text, 360);
    if clean_text.is_empty() { return None; }
    let (terms, concepts, phrases) = (continuity::terms(&clean_text), extract_concepts(&clean_text), extract_phrases(&label, kind == SignalKind::Search));
    if terms.is_empty() && phrases.is_empty() && concepts.is_empty() { return None; }
    Some(Signal { kind, day, origin_key, label: truncate_chars(&label, 64), terms, concepts, phrases })
}

#[derive(Default)]
struct Exclusions {
    items: HashSet<(String, String)>,
    sources: HashSet<String>,
    read_ids: HashSet<String>,
    read_urls: HashSet<String>,
    withdrawn: HashSet<String>,
    avoid_topics: String,
}
impl Exclusions {
    fn skips_article(&self, a: &RssArticle) -> bool {
        let url = normalize_match_url(&a.link);
        a.is_read || self.read_ids.contains(&a.id) || self.sources.contains(&a.source_id)
            || self.items.contains(&("article".into(), a.id.clone()))
            || (!url.is_empty() && self.read_urls.contains(&url))
    }
}

fn collect_signals(state: &SipState, store: &WatchStore, cfg: &super::AssistantConfig, now: &DateTime<Local>) -> (Vec<Signal>, Exclusions) {
    let (now_ms, today) = (now.timestamp_millis(), now.date_naive());
    let start_day = today.checked_sub_days(Days::new(LONG_DAYS)).unwrap_or(today);
    let start_ms = local_start(start_day).unwrap_or(now_ms - LONG_DAYS as i64 * DAY_MS);
    let end_ms = now_ms + 1;
    let (mut signals, mut excl) = (Vec::new(), Exclusions::default());

    for s in &store.searches {
        if let Some(day) = continuity::local_day(s.at)
            && (today - day).num_days() <= LONG_DAYS as i64 && normalize_ts_ms(s.at) <= now_ms
            && let Some(sig) = build_signal(SignalKind::Search, day, format!("search:{}", normalize_key(&s.query)), s.query.clone(), s.query.clone())
        { signals.push(sig); }
    }

    excl.avoid_topics = profile::reading_topics(state).1;
    {
        let db = state.rss_read();
        for ev in effective_events(&db.list_recent_behavior_events(LONG_DAYS as i64, 4000).unwrap_or_default()) {
            if is_source_mute(ev) {
                if now_ms.saturating_sub(ev.created_at) < SOURCE_MUTE_MS { excl.sources.insert(ev.source_id.clone()); }
            } else if ev.event_type == "not_interested" {
                excl.items.insert((ev.item_kind.clone(), ev.item_id.clone()));
            }
        }
        if let Ok(mut stmt) = db.conn().prepare_cached(
            "WITH activity(day,id) AS (
                SELECT day,item_id FROM study_pulse WHERE day BETWEEN ?1 AND ?2 AND modality IN ('article','social') AND seconds>=12
                UNION SELECT date(created_at/1000,'unixepoch','localtime'),item_id FROM behavior_events
                 WHERE created_at>=?3 AND created_at<?4 AND item_kind='article' AND (event_type='complete' OR event_type='more_like' OR (event_type='dwell' AND value>=15))
             ) SELECT e.day,a.id,a.source_id,substr(a.title,1,200),substr(COALESCE(a.title_zh,''),1,200),substr(a.summary,1,260),a.link
               FROM activity e JOIN articles a ON a.id=e.id ORDER BY e.day DESC,a.id LIMIT 120",
        ) && let Ok(rows) = stmt.query_map(params![start_day.to_string(), today.to_string(), start_ms, end_ms], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?, r.get::<_, String>(6)?))
        }) {
            for (date, id, source, title, title_zh, summary, link) in rows.flatten() {
                if excl.sources.contains(&source) || excl.items.contains(&("article".into(), id.clone())) { continue; }
                excl.read_ids.insert(id.clone());
                let norm_url = normalize_match_url(&link);
                if !norm_url.is_empty() { excl.read_urls.insert(norm_url); }
                let orig = if !title.trim().is_empty() { title.trim() } else { title_zh.trim() };
                if let Ok(day) = date.parse() && !orig.is_empty()
                    && let Some(sig) = build_signal(SignalKind::Read, day, format!("article:{id}"), orig.into(), format!("{title} {title_zh} {summary}"))
                { signals.push(sig); }
            }
        }
        if let Ok(mut stmt) = db.conn().prepare_cached(
            "SELECT id,created_at,source_kind,source_id,substr(source_title,1,160),substr(COALESCE(NULLIF(trim(quote_orig),''),quote_zh,''),1,320),
                    substr(COALESCE(note,''),1,200),COALESCE(time_label,''),COALESCE(source_url,'')
             FROM highlights WHERE deleted_at IS NULL AND ((created_at>=?1 AND created_at<?2) OR (created_at>=?1/1000 AND created_at<(?2+999)/1000))
             ORDER BY CASE WHEN created_at<10000000000 THEN created_at*1000 ELSE created_at END DESC,id LIMIT 120",
        ) && let Ok(rows) = stmt.query_map([start_ms, end_ms], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?, r.get::<_, String>(6)?, r.get::<_, String>(7)?, r.get::<_, String>(8)?))
        }) {
            for (id, at, kind, source, title, quote, note, time_label, source_url) in rows.flatten() {
                if continuity::skip_mark(&time_label, &source_url) || excl.sources.contains(&source) || excl.items.contains(&(kind.clone(), source.clone())) { continue; }
                let Some(day) = continuity::local_day(at) else { continue };
                if (today - day).num_days() > LONG_DAYS as i64 || normalize_ts_ms(at) > now_ms { continue; }
                let label = if !title.trim().is_empty() { title.trim().into() } else { quote.trim().into() };
                let origin = if source.is_empty() { format!("highlight:{id}") } else { format!("{kind}:{source}") };
                if let Some(sig) = build_signal(SignalKind::Highlight, day, origin, label, format!("{title} {quote} {note}")) { signals.push(sig); }
            }
        }
    }

    {
        let db = state.subcast.db.lock();
        if let Ok(mut stmt) = db.prepare_cached(
            "WITH played AS (SELECT day,episode_id,SUM(seconds) AS duration FROM listens WHERE day BETWEEN ?1 AND ?2 AND seconds>0 GROUP BY day,episode_id HAVING SUM(seconds)>=60)
             SELECT p.day,e.id,e.show_id,substr(COALESCE(NULLIF(e.user_title,''),e.title),1,200),substr(COALESCE(s.title,''),1,80)
               FROM played p JOIN episodes e ON e.id=p.episode_id LEFT JOIN shows s ON s.id=e.show_id ORDER BY p.day DESC,p.duration DESC,e.id LIMIT 80",
        ) && let Ok(rows) = stmt.query_map([start_day.to_string(), today.to_string()], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?))
        }) {
            for (date, id, show, title, show_title) in rows.flatten() {
                if excl.sources.contains(&show) || excl.items.contains(&("media".into(), id.clone())) || excl.items.contains(&("episode".into(), id.clone())) { continue; }
                if let Ok(day) = date.parse() && let Some(sig) = build_signal(SignalKind::Listen, day, format!("media:{id}"), title.clone(), format!("{title} {show_title}")) {
                    signals.push(sig);
                }
            }
        }
    }

    if cfg.cross_session_enabled && let Ok(index) = sessions::read(&state.data_dir) {
        let mut count = 0usize;
        let ids = std::iter::once(&index.active).chain(index.others.iter().map(|row| &row.id));
        for id in ids.filter(|id| !cfg.private_sessions.contains(id)).take(MAX_OTHER_SESSIONS) {
            if count >= MAX_SESSION_QUESTIONS { break; }
            let Ok(messages) = read_messages(&sessions::folder(&state.data_dir, id).join("messages.json")) else { continue };
            for m in messages.iter().filter(|m| m.role == "user" && continuity::refuses(&m.content)) {
                excl.withdrawn.extend(continuity::terms(&m.content));
            }
            for pair in messages.windows(2).rev() {
                if count >= MAX_SESSION_QUESTIONS { break; }
                let Some(turn) = continuity::pair(&pair[0], &pair[1]) else { continue };
                if recall::requests_save(&turn.question) || continuity::refuses(&turn.question) || dialogue::skip_recall(&turn.question)
                    || is_sensitive(&turn.question) || pair.iter().any(|m| m.content.contains("```sip-") || m.content.contains("<think>"))
                { continue; }
                let Some(day) = continuity::local_day(turn.at) else { continue };
                if (today - day).num_days() > LONG_DAYS as i64 || normalize_ts_ms(turn.at) > now_ms { continue; }
                if let Some(sig) = build_signal(SignalKind::Question, day, format!("session:{}:{}", id, pair[0].id), turn.question.clone(), turn.question) {
                    signals.push(sig);
                    count += 1;
                }
            }
        }
    }

    if !excl.withdrawn.is_empty() { signals.retain(|s| s.terms.is_disjoint(&excl.withdrawn)); }
    (signals, excl)
}

fn build_term_stats(signals: &[Signal], today: NaiveDate) -> HashMap<String, TermStats> {
    let mut stats: HashMap<String, TermStats> = HashMap::new();
    for s in signals {
        let age = (today - s.day).num_days().max(0);
        let base = match s.kind {
            SignalKind::Search => 3.2, SignalKind::Question => 2.5, SignalKind::Highlight => 2.4,
            SignalKind::Read => 1.7, SignalKind::Listen => 1.6,
        };
        let in_short = age <= if s.kind == SignalKind::Search { SEARCH_ACTIVE_DAYS } else { SHORT_DAYS };
        let short_w = if in_short { base / (1.0 + age as f64 / 7.0) } else { 0.0 };
        for term in &s.terms {
            let e = stats.entry(term.clone()).or_default();
            e.short_weight += short_w;
            e.days.insert(s.day);
            e.origins.insert(s.origin_key.clone());
            e.kinds.insert(s.kind);
        }
    }
    stats
}

fn load_candidates(state: &SipState, store: &WatchStore, excl: &Exclusions, now_ms: i64) -> Vec<RssArticle> {
    let (mut pool, fetched_map) = {
        let db = state.rss_read();
        let clips = db.list_articles(Some("obsidian"), None, None, None, false, true, None, 40).unwrap_or_default();
        let unread = db.list_articles(Some("all"), None, None, None, false, true, None, 80).unwrap_or_default();
        let mut seen = HashSet::new();
        let mut pool: Vec<RssArticle> = clips.into_iter().chain(unread).filter(|a| {
            !excl.skips_article(a) && !is_dismissed(store, &a.id) && url_key(&a.link).is_none_or(|k| !store.dismissed.contains_key(&k)) && seen.insert(a.id.clone())
                && (!a.title.trim().is_empty() || a.title_zh.as_deref().is_some_and(|s| !s.trim().is_empty()))
        }).collect();
        let mut fetched_map = HashMap::new();
        if !pool.is_empty()
            && let Ok(keys) = serde_json::to_string(&pool.iter().map(|a| a.id.as_str()).collect::<Vec<_>>())
            && let Ok(mut stmt) = db.conn().prepare_cached(
                "SELECT idx.key, a.fetched_at, CASE WHEN octet_length(a.content_html) BETWEEN 1 AND ?2 THEN a.content_html ELSE NULL END
                 FROM json_each(?1) AS idx JOIN articles a ON a.id = idx.value",
            )
            && let Ok(mut rows) = stmt.query(params![keys, passages::MAX_ARTICLE_BYTES])
        {
            let (mut remaining, mut scanned) = (BODY_BUDGET, 0usize);
            while let Ok(Some(row)) = rows.next() {
                let Ok(index) = row.get::<_, usize>(0) else { continue };
                fetched_map.insert(index, row.get::<_, i64>(1).unwrap_or(0));
                if scanned < SCAN_BUDGET && let Ok(Some(body)) = row.get::<_, Option<String>>(2) {
                    scanned += body.len();
                    if body.len() <= remaining { remaining -= body.len(); pool[index].content_html = Some(body); }
                }
            }
        }
        (pool, fetched_map)
    };
    let cutoff = now_ms - CANDIDATE_FRESH_DAYS * DAY_MS;
    pool.drain(..).enumerate().filter_map(|(idx, art)| {
        let fresh_ts = normalize_ts_ms(art.published_ts).max(normalize_ts_ms(fetched_map.get(&idx).copied().unwrap_or(0)));
        (fresh_ts == 0 || fresh_ts >= cutoff).then_some(art)
    }).collect()
}

fn match_signal(
    signal: &Signal, stats: &HashMap<String, TermStats>, cand_lower: &str, cand_title_lower: &str,
    cand_terms: &HashSet<String>, cand_concepts: &HashSet<String>, today: NaiveDate,
) -> Option<(f64, String)> {
    let age = (today - signal.day).num_days().max(0);
    let in_short = age <= if signal.kind == SignalKind::Search { SEARCH_ACTIVE_DAYS } else { SHORT_DAYS };
    let matched_phrase = signal.phrases.iter().find(|p| profile::contains_topic(cand_lower, &p.to_lowercase())).cloned();
    let active_shared: Vec<&String> = signal.terms.iter().filter(|t| cand_terms.contains(*t) && stats.get(*t).is_some_and(TermStats::active)).collect();
    let recurring = active_shared.iter().any(|t| stats.get(*t).is_some_and(TermStats::recurring));
    if !in_short && !recurring { return None; } // 超出短期窗口仅保留长期反复出现的兴趣
    let shared_w: usize = active_shared.iter().map(|t| if t.is_ascii() && t.len() >= 6 { 2 } else { 1 }).sum();
    let shared_concepts: Vec<&String> = signal.concepts.iter().filter(|c| cand_concepts.contains(*c)).collect();
    let strong = matched_phrase.is_some() || shared_w >= 2 || shared_concepts.iter().any(|c| c.starts_with("alias:"))
        || (signal.kind == SignalKind::Search && !shared_concepts.is_empty() && !active_shared.is_empty());
    if !strong { return None; }

    let title_hit = matched_phrase.as_deref().is_some_and(|p| profile::contains_topic(cand_title_lower, &p.to_lowercase()))
        || active_shared.iter().any(|t| cand_title_lower.contains(t.as_str()));
    let kind_base = match signal.kind {
        SignalKind::Search => 4.2, SignalKind::Question => 3.2, SignalKind::Highlight => 3.0,
        SignalKind::Read => 2.2, SignalKind::Listen => 2.1,
    };
    let score = kind_base + if in_short { 1.5 / (1.0 + age as f64 / 7.0) } else { 0.5 }
        + if matched_phrase.is_some() { 2.4 } else { 0.0 } + if recurring { 1.6 } else { 0.0 }
        + if title_hit { 1.4 } else { 0.0 } + (shared_w.min(6) as f64) * 0.55;
    let topic = matched_phrase.unwrap_or_else(|| {
        if signal.kind == SignalKind::Search { signal.label.clone() }
        else { active_shared.iter().max_by_key(|t| (t.chars().count(), t.as_str())).map(|t| (*t).clone()).unwrap_or_else(|| signal.label.clone()) }
    });
    Some((score, topic))
}

fn best_sentence(text: &str, terms: &HashSet<String>, phrase: &str) -> Option<String> {
    let phrase_low = phrase.to_lowercase();
    let mut best: Option<(usize, String)> = None;
    for raw in text.split_sentence_bounds() {
        let s = collapse_ws(raw);
        if !(10..=passages::MAX_QUOTE_CHARS).contains(&s.chars().count()) || s.contains("://") { continue; }
        let low = s.to_lowercase();
        let mut hits = terms.iter().filter(|t| low.contains(t.as_str())).count();
        if !phrase_low.is_empty() && profile::contains_topic(&low, &phrase_low) { hits += 3; }
        if hits > 0 && best.as_ref().is_none_or(|(b, _)| hits > *b) { best = Some((hits, s)); }
    }
    best.map(|(_, s)| s)
}

fn extract_quote(article: &RssArticle, topics_md: &str, avoid: &str, matched_terms: &HashSet<String>, topic: &str) -> String {
    let focus = profile::Focus { more: topics_md, less: avoid, feedback: None };
    if let Some(q) = passages::topical_quote(article, focus, false) { return q; }
    if let Some(body) = article.content_html.as_deref()
        && let Some(q) = best_sentence(&strip_markup_and_urls(body, 6000), matched_terms, topic)
    { return q; }
    let summary = strip_markup_and_urls(&article.summary, 600);
    if let Some(q) = best_sentence(&summary, matched_terms, topic) { return q; }
    if let Some(q) = passages::starting_quote(article, topics_md) { return q; }
    if !summary.is_empty() { return truncate_chars(&summary, passages::MAX_QUOTE_CHARS); }
    String::new()
}

fn peek(state: &SipState, language: &str) -> Result<Value> {
    let cfg = load_config(&state.data_dir);
    if !cfg.learning_history_enabled || cfg.private_sessions.iter().any(|id| id == "0") {
        return Ok(json!({ "item": null, "searches": [] }));
    }
    let store = {
        let _guard = WATCH_LOCK.lock();
        load_store(&state.data_dir)
    };
    let searches = search_strings(&store);
    let now = Local::now();
    let (now_ms, today) = (now.timestamp_millis(), now.date_naive());
    let (signals, excl) = collect_signals(state, &store, &cfg, &now);
    if signals.is_empty() { return Ok(json!({ "item": null, "searches": searches })); }
    let stats = build_term_stats(&signals, today);
    let candidates = load_candidates(state, &store, &excl, now_ms);
    if candidates.is_empty() { return Ok(json!({ "item": null, "searches": searches })); }

    let (lang, avoid_focus) = (Lang::parse(language), profile::Focus { more: "", less: &excl.avoid_topics, feedback: None });
    let mut best: Option<(f64, Value)> = None;
    for art in &candidates {
        let orig_title = if !art.title.trim().is_empty() { art.title.trim() }
            else { art.title_zh.as_deref().or(art.rewrite_title.as_deref()).unwrap_or("").trim() };
        if orig_title.is_empty() || is_sensitive(orig_title) { continue; }
        let summary_plain = strip_markup_and_urls(&art.summary, 420);
        if is_sensitive(&summary_plain) { continue; }
        if !excl.avoid_topics.is_empty()
            && (profile::matching_topic(&excl.avoid_topics, orig_title, art.title_zh.as_deref(), &summary_plain).is_some()
                || passages::topical_quote(art, avoid_focus, true).is_some())
        { continue; }
        let body_plain = art.content_html.as_deref().map(|b| strip_markup_and_urls(b, 4000)).unwrap_or_default();
        let title_both = format!("{} {}", orig_title, art.title_zh.as_deref().unwrap_or(""));
        let combined = format!("{title_both} {summary_plain} {body_plain}");
        let cand_terms = continuity::terms(&combined);
        if !excl.withdrawn.is_empty() && !cand_terms.is_disjoint(&excl.withdrawn) { continue; }
        let (cand_lower, cand_title_lower, cand_concepts) = (combined.to_lowercase(), title_both.to_lowercase(), extract_concepts(&combined));

        let mut hits: Vec<(f64, &Signal, String)> = signals.iter().filter_map(|sig| {
            match_signal(sig, &stats, &cand_lower, &cand_title_lower, &cand_terms, &cand_concepts, today)
                .map(|(sc, topic)| (sc, sig, topic))
        }).collect();
        if hits.is_empty() { continue; }
        hits.sort_by(|a, b| b.0.total_cmp(&a.0));

        let (top_score, _, top_topic) = &hits[0];
        let (mut origins, mut labels, mut matched_terms, mut topic_lines) = (HashSet::new(), Vec::new(), HashSet::new(), Vec::new());
        let mut extra_bonus = 0.0;
        for (sc, sig, topic) in &hits {
            matched_terms.extend(sig.terms.intersection(&cand_terms).cloned());
            if !topic_lines.contains(topic) && (2..=40).contains(&topic.chars().count()) { topic_lines.push(topic.clone()); }
            if origins.insert(sig.origin_key.clone()) {
                if labels.len() < 3 {
                    let entry = format!("{} · {}", lang.prefix(sig.kind), sig.label);
                    if !labels.contains(&entry) { labels.push(entry); }
                }
                if origins.len() > 1 { extra_bonus += (sc * 0.25).min(1.2); }
            }
        }
        let total = *top_score + extra_bonus.min(3.0) + if art.origin == "obsidian" { 0.3 } else { 0.0 };
        if best.as_ref().is_some_and(|(s, _)| total <= *s) { continue; }
        let topics_md = topic_lines.iter().map(|t| format!("- {t}")).collect::<Vec<_>>().join("\n");
        let quote = extract_quote(art, &topics_md, &excl.avoid_topics, &matched_terms, top_topic);
        best = Some((total, json!({
            "id": art.id, "title": orig_title,
            "reason": lang.reason(top_topic, orig_title, &quote),
            "quote": quote, "articleId": art.id, "signals": labels,
        })));
    }
    Ok(json!({ "item": best.map(|(_, item)| item), "searches": searches }))
}

pub fn xiaowai_watch(state: &SipState, payload: &Value) -> Result<Value> {
    let action = payload["action"].as_str().unwrap_or("").trim();
    if action == "peek" { return peek(state, payload["language"].as_str().unwrap_or("zh-CN")); }
    if action == "clear" {
        let _guard = WATCH_LOCK.lock();
        erase_store(&state.data_dir)?;
        return Ok(json!({ "ok": true, "searches": [] }));
    }
    if !matches!(action, "search" | "dismiss" | "clearSearches" | "list") { return Err(anyhow!("不支持的小歪观察操作：{action}")); }
    let id = payload["id"].as_str().unwrap_or("").trim();
    let url = if action == "dismiss" && !id.is_empty() {
        state.rss_read().get_article(id)?.and_then(|a| url_key(&a.link))
    } else { None };
    let _guard = WATCH_LOCK.lock();
    let cfg = load_config(&state.data_dir);
    if !cfg.learning_history_enabled {
        erase_store(&state.data_dir)?;
        return Ok(if action == "search" { json!({ "ok": true, "searches": [] }) } else { json!({ "ok": true }) });
    }
    let mut store = load_store(&state.data_dir);
    if action == "clearSearches" {
        store.searches.clear();
        save_store(&state.data_dir, &store)?;
    }
    if matches!(action, "clearSearches" | "list") {
        return Ok(json!({"ok": true, "searches": search_strings(&store)}));
    }
    if action == "search" {
        if let Some(raw) = payload["query"].as_str() && let Some(query) = sanitize_query(raw) {
            let key = normalize_key(&query);
            store.searches.retain(|s| normalize_key(&s.query) != key);
            store.searches.insert(0, SavedSearch { query, at: chrono::Utc::now().timestamp_millis() });
            store.searches.truncate(MAX_SEARCHES);
            save_store(&state.data_dir, &store)?;
        }
        return Ok(json!({ "ok": true, "searches": search_strings(&store) }));
    }
    if !id.is_empty() {
        if let Some(key) = url { store.dismissed.insert(key, chrono::Utc::now().timestamp_millis()); }
        store.dismissed.insert(id.to_string(), chrono::Utc::now().timestamp_millis());
        if store.dismissed.len() > MAX_DISMISSED {
            let mut entries: Vec<_> = store.dismissed.into_iter().collect();
            entries.sort_by_key(|(_, ts)| std::cmp::Reverse(*ts));
            entries.truncate(MAX_DISMISSED);
            store.dismissed = entries.into_iter().collect();
        }
        save_store(&state.data_dir, &store)?;
    }
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
#[path = "watch_tests.rs"]
mod tests;
