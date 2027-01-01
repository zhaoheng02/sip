/**
 * [INPUT]: depends on state::SipState, rss_db::RssDb, luminary_wikidata, http_client, youtube, bilibili, ted, media, everyinfra, social_discover, book_meta, rusqlite, serde_json, assets/luminaries-catalog.json
 * [OUTPUT]: 提供「群星闪耀时（Luminaries）」人物追踪模块：内置 15 位官方精选标杆人物种子与云端增量热更新（index.json + people/{qid}.json，兼容回退 catalog.json，无损保留关注/隐藏/自定义人物与条目）、Wikidata 实体解析与无 LLM 维基基线档案、AI 杂志级档案升级与图书校验、跨平台本地检索、本地文章/书籍提及反查、手动收录链接与隐藏/移除。exports ensure_tables, dispatch routes (list, detail, follow, create, delete, refresh, add_item, remove_item, sync_cloud, local_mentions, generate_wiki)
 * [POS]: Native backend engine for Luminaries role-model tracking, reusing Sip's existing multi-platform search and SQLite rss_db/book_db
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::{
    book_meta, everyinfra, http_client, luminary_wikidata, media, rss_api, social_discover,
    state::SipState, ted, x_client, youtube,
};
use subcast_core::{llm, ops, settings};
use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

const EMBEDDED_CATALOG: &str = include_str!("../assets/luminaries-catalog.json");
const DEFAULT_CLOUD_URL: &str = "https://rss.qiaomu.ai/api/luminaries/catalog.json";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LuminaryTimelineNode {
    pub year: String,
    pub event: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LuminaryOfficialSource {
    pub label: String,
    pub platform: String,
    pub url: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LuminaryAltSource {
    pub label: String,
    pub platform: String,
    pub url: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryMetric {
    pub label: String,
    pub value: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryMentalModel {
    pub title: String,
    pub desc: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryFeatureChapter {
    pub heading: String,
    pub lead: Option<String>,
    pub paragraphs: Vec<String>,
    pub pull_quote: Option<String>,
    pub image_url: Option<String>,
    pub image_caption: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryDossier {
    pub metrics: Vec<LuminaryMetric>,
    pub summary: Vec<String>,
    pub mental_models: Vec<LuminaryMentalModel>,
    pub mermaid_title: String,
    pub mermaid_code: String,
    pub source_url: Option<String>,
    pub ai_generated: bool,
    pub updated_at: i64,
    pub feature_lead: Option<String>,
    pub feature_read_time: Option<String>,
    pub feature_chapters: Vec<LuminaryFeatureChapter>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryBook {
    pub title: String,
    pub title_zh: Option<String>,
    pub author: String,
    pub year: Option<i64>,
    /// "authored" | "about" | "discovered"
    pub relation: String,
    pub blurb: String,
    pub cover_url: Option<String>,
    pub rating: Option<f64>,
    pub search_query: String,
    pub source: Option<String>,
    pub detail_url: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryItem {
    pub id: String,
    pub person_id: String,
    /// "firsthand" | "observer"
    pub tab: String,
    /// "video" | "podcast" | "article" | "book" | "social"
    pub media_type: String,
    pub platform: String,
    pub title: String,
    pub title_zh: Option<String>,
    pub url: String,
    pub thumbnail_url: Option<String>,
    pub alt_sources: Vec<LuminaryAltSource>,
    pub author_or_host: Option<String>,
    pub published_year: Option<i64>,
    pub published_at: i64,
    pub duration: Option<String>,
    pub featured: bool,
    pub why_watch: Option<String>,
    pub takeaways: Vec<String>,
    pub themes: Vec<String>,
    /// "editorial" | "auto" | "user"
    pub curation_source: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminarySeedPerson {
    pub id: String,
    pub slug: String,
    pub qid: Option<String>,
    pub name: String,
    pub name_en: String,
    pub aliases: Vec<String>,
    pub tagline: String,
    pub domain: String,
    pub status: String,
    pub avatar_url: Option<String>,
    pub bio: String,
    pub signature_quote: Option<String>,
    pub themes: Vec<String>,
    pub timeline: Vec<LuminaryTimelineNode>,
    pub official_sources: Vec<LuminaryOfficialSource>,
    pub dossier: Option<LuminaryDossier>,
    pub books: Vec<LuminaryBook>,
    pub archive_sources: Vec<crate::luminary_archive::LuminaryArchiveSource>,
    pub items: Vec<LuminaryItem>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryCatalogFile {
    pub version: String,
    pub updated_at: String,
    pub people: Vec<LuminarySeedPerson>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminarySummary {
    pub id: String,
    pub slug: String,
    pub qid: Option<String>,
    pub name: String,
    pub name_en: String,
    pub aliases: Vec<String>,
    pub tagline: String,
    pub domain: String,
    pub status: String,
    pub origin: String,
    pub local_only: bool,
    pub enrichment_level: String,
    pub avatar_url: Option<String>,
    pub signature_quote: Option<String>,
    pub themes: Vec<String>,
    pub followed: bool,
    pub followed_at: i64,
    pub firsthand_count: i64,
    pub observer_count: i64,
    pub featured_count: i64,
    pub has_archive: bool,
    pub archive_episode_count: usize,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryDetail {
    pub id: String,
    pub slug: String,
    pub qid: Option<String>,
    pub name: String,
    pub name_en: String,
    pub aliases: Vec<String>,
    pub tagline: String,
    pub domain: String,
    pub status: String,
    pub origin: String,
    pub local_only: bool,
    pub enrichment_level: String,
    pub avatar_url: Option<String>,
    pub bio: String,
    pub signature_quote: Option<String>,
    pub themes: Vec<String>,
    pub timeline: Vec<LuminaryTimelineNode>,
    pub official_sources: Vec<LuminaryOfficialSource>,
    pub dossier: Option<LuminaryDossier>,
    pub books: Vec<LuminaryBook>,
    pub archive_sources: Vec<crate::luminary_archive::LuminaryArchiveSource>,
    pub followed: bool,
    pub followed_at: i64,
    pub cloud_version: String,
    pub synced_at: i64,
    pub updated_at: i64,
    pub items: Vec<LuminaryItem>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn normalize_url_key(url: &str) -> String {
    let u = url.trim().to_ascii_lowercase();
    let no_proto = u
        .strip_prefix("https://")
        .or_else(|| u.strip_prefix("http://"))
        .unwrap_or(&u);
    let no_www = no_proto.strip_prefix("www.").unwrap_or(no_proto);
    no_www.trim_end_matches('/').to_string()
}

fn slugify(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        let hash = fnv1a_hex(raw.trim());
        format!("custom-{hash}")
    } else {
        trimmed
    }
}

fn fnv1a_hex(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:012x}")
}

fn infer_platform(url: &str, media_type: &str) -> String {
    let low = url.to_ascii_lowercase();
    if low.contains("youtube.com") || low.contains("youtu.be") {
        "youtube".to_string()
    } else if low.contains("bilibili.com") || low.contains("b23.tv") {
        "bilibili".to_string()
    } else if low.contains("ted.com") {
        "ted".to_string()
    } else if low.contains("x.com/") || low.contains("twitter.com/") {
        "x".to_string()
    } else if low.contains("podcasts.apple.com")
        || low.contains("xiaoyuzhoufm.com")
        || low.contains("spotify.com/show")
        || low.contains("spotify.com/episode")
        || low.contains("acquired.fm")
        || low.contains("founderspodcast.com")
        || low.contains("redcircle.com")
        || media_type == "podcast"
    {
        "podcast".to_string()
    } else if low.contains("douban.com/subject") || low.contains("goodreads.com") || low.contains("amazon.com") || media_type == "book" {
        "book".to_string()
    } else {
        "web".to_string()
    }
}

fn extract_youtube_video_id(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    let cand = if host == "youtu.be" || host.ends_with(".youtu.be") {
        parsed
            .path_segments()
            .and_then(|mut s| s.next())
            .map(String::from)
    } else if host == "youtube.com" || host.ends_with(".youtube.com") {
        if let Some(v) = parsed
            .query_pairs()
            .find(|(k, _)| k == "v")
            .map(|(_, v)| v.to_string())
        {
            Some(v)
        } else {
            let segs: Vec<&str> = parsed
                .path_segments()
                .map(|s| s.collect())
                .unwrap_or_default();
            if segs.len() >= 2 && matches!(segs[0], "live" | "shorts" | "embed") {
                Some(segs[1].to_string())
            } else {
                None
            }
        }
    } else {
        None
    }?;
    let id = cand.split('&').next().unwrap_or("").trim();
    if id.len() >= 6 && id.len() <= 20 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        Some(id.to_string())
    } else {
        None
    }
}

fn needs_proxy_host(raw_url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(raw_url) else {
        return false;
    };
    let Some(host) = parsed.host_str().map(|h| h.to_ascii_lowercase()) else {
        return false;
    };
    [
        "hdslb.com",
        "doubanio.com",
        "douban.com",
        "tedcdn.com",
        "xyzcdn.net",
        "xiaoyuzhoufm.com",
    ]
    .iter()
    .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

fn resolve_item_thumbnail(
    item: &LuminaryItem,
    book_server: &crate::book_server::BookAssetServer,
) -> Option<String> {
    let mut raw = item
        .thumbnail_url
        .as_deref()
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map(String::from);
    if raw.is_none() {
        if let Some(vid) = extract_youtube_video_id(&item.url) {
            raw = Some(format!("https://i.ytimg.com/vi/{vid}/hqdefault.jpg"));
        } else {
            for alt in &item.alt_sources {
                if let Some(vid) = extract_youtube_video_id(&alt.url) {
                    raw = Some(format!("https://i.ytimg.com/vi/{vid}/hqdefault.jpg"));
                    break;
                }
            }
        }
    }
    raw.map(|u| book_server.cached_thumb_url(&u))
}

fn resolve_avatar_url(
    raw: Option<String>,
    book_server: &crate::book_server::BookAssetServer,
) -> Option<String> {
    let s = raw?.trim().to_string();
    if s.is_empty() {
        return None;
    }
    if let Some(file) = s.strip_prefix("luminary-avatar://") {
        let clean = file.trim_start_matches('/');
        if !clean.is_empty() {
            return Some(book_server.luminary_avatar_url(clean));
        }
    }
    if needs_proxy_host(&s) {
        Some(book_server.proxy_image_url(&s))
    } else {
        Some(s)
    }
}

fn hydrate_summaries_avatars(
    people: &mut [LuminarySummary],
    book_server: &crate::book_server::BookAssetServer,
) {
    for p in people {
        p.avatar_url = resolve_avatar_url(p.avatar_url.take(), book_server);
    }
}

fn hydrate_detail_thumbnails(
    detail: &mut LuminaryDetail,
    book_server: &crate::book_server::BookAssetServer,
) {
    for item in &mut detail.items {
        item.thumbnail_url = resolve_item_thumbnail(item, book_server);
    }
    for book in &mut detail.books {
        if let Some(cov) = book.cover_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            book.cover_url = Some(book_server.cached_thumb_url(cov));
        }
    }
    detail.avatar_url = resolve_avatar_url(detail.avatar_url.take(), book_server);
    if let Some(dos) = detail.dossier.as_mut() {
        for ch in &mut dos.feature_chapters {
            if let Some(img) = ch.image_url.clone() {
                if needs_proxy_host(&img) {
                    ch.image_url = Some(book_server.proxy_image_url(&img));
                }
            }
        }
    }
}

fn hydrate_books_json_covers(val: &mut Value, book_server: &crate::book_server::BookAssetServer) {
    if let Some(arr) = val.get_mut("books").and_then(Value::as_array_mut) {
        for book in arr {
            let raw = book
                .get("coverUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            if let Some(url) = raw {
                if !url.starts_with("http://127.0.0.1:") {
                    book["coverUrl"] = Value::String(book_server.cached_thumb_url(&url));
                }
            }
        }
    }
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

fn trad_to_simp_char(ch: char) -> char {
    match ch {
        '與' => '与', '誕' => '诞', '傳' => '传', '億' => '亿', '萬' => '万',
        '國' => '国', '學' => '学', '書' => '书', '語' => '语', '錄' => '录',
        '經' => '经', '濟' => '济', '網' => '网', '機' => '机', '電' => '电',
        '達' => '达', '歐' => '欧', '亞' => '亚', '馬' => '马', '黃' => '黄',
        '張' => '张', '鳴' => '鸣', '點' => '点', '說' => '说', '讀' => '读',
        '談' => '谈', '開' => '开', '發' => '发', '變' => '变', '義' => '义',
        '實' => '实', '業' => '业', '問' => '问', '題' => '题', '觀' => '观',
        '則' => '则', '資' => '资', '創' => '创', '領' => '领', '導' => '导',
        '權' => '权', '極' => '极', '紀' => '纪', '記' => '记', '財' => '财',
        '富' => '富', '智' => '智', '慧' => '慧', '憶' => '忆', '難' => '难',
        '個' => '个', '時' => '时', '代' => '代', '這' => '这', '為' => '为',
        '進' => '进', '對' => '对', '應' => '应', '無' => '无', '長' => '长',
        '論' => '论', '東' => '东', '華' => '华', '寶' => '宝', '典' => '典',
        '貝' => '贝', '爾' => '尔', '埃' => '埃', '隆' => '隆', '斯' => '斯',
        _ => ch,
    }
}

fn normalize_book_title_key(raw: &str) -> String {
    let head = raw
        .split([':', '：', '（', '(', '—', '–'])
        .next()
        .unwrap_or(raw);
    head.trim()
        .chars()
        .map(trad_to_simp_char)
        .flat_map(|c| c.to_lowercase())
        .filter(|c| c.is_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(c))
        .collect()
}

fn normalize_book_full_text(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(trad_to_simp_char)
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn person_book_tokens(detail: &LuminaryDetail) -> (Vec<String>, Vec<String>) {
    let mut name_tokens: Vec<String> = Vec::new();
    let mut org_tokens: Vec<String> = Vec::new();
    let push_tok = |target: &mut Vec<String>, s: &str| {
        let norm = normalize_book_full_text(s);
        let trimmed = norm.trim();
        if trimmed.is_empty() {
            return;
        }
        let is_cjk = trimmed
            .chars()
            .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
        let len = trimmed.chars().count();
        if (is_cjk && len < 2) || (!is_cjk && len < 4) {
            return;
        }
        if matches!(trimmed, "ai" | "ceo" | "cto" | "llm" | "gpt" | "open" | "tech") {
            return;
        }
        if !target.iter().any(|x| x == trimmed) {
            target.push(trimmed.to_string());
        }
    };

    push_tok(&mut name_tokens, &detail.name);
    push_tok(&mut name_tokens, &detail.name_en);
    for a in &detail.aliases {
        push_tok(&mut name_tokens, a);
    }
    // Also add concise Chinese surname/last-part variants when applicable
    match detail.id.as_str() {
        "sam-altman" => {
            for t in ["奥特曼", "阿尔特曼", "sam altman"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["openai"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "dario-amodei" => {
            for t in ["达里奥", "阿莫代伊", "dario amodei"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["anthropic"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "elon-musk" => {
            for t in ["马斯克", "elon musk"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["tesla", "spacex", "特斯拉"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "jensen-huang" => {
            for t in ["黄仁勋", "jensen huang"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["nvidia", "英伟达", "輝達"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "paul-graham" => {
            for t in ["保罗·格雷厄姆", "格雷厄姆", "paul graham"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["y combinator"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "zhang-yiming" => {
            for t in ["张一鸣", "zhang yiming"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["字节跳动", "bytedance", "tiktok"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "charlie-munger" => {
            for t in ["芒格", "munger", "charlie munger"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["berkshire", "伯克希尔"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "ray-dalio" => {
            for t in ["达利欧", "瑞·达利欧", "dalio", "ray dalio"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["bridgewater", "桥水"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "stephen-schwarzman" => {
            for t in ["苏世民", "schwarzman"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["blackstone", "黑石"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "duan-yongping" => {
            for t in ["段永平", "duan yongping"] {
                push_tok(&mut name_tokens, t);
            }
            for t in ["步步高", "大道段永平"] {
                push_tok(&mut org_tokens, t);
            }
        }
        "lee-kuan-yew" => {
            for t in ["李光耀", "lee kuan yew"] {
                push_tok(&mut name_tokens, t);
            }
        }
        "jocko-willink" => {
            for t in ["jocko", "威林克", "willink", "jocko willink"] {
                push_tok(&mut name_tokens, t);
            }
        }
        _ => {}
    }
    (name_tokens, org_tokens)
}

fn book_matches_person(detail: &LuminaryDetail, title: &str, author: &str) -> bool {
    let title_norm = normalize_book_full_text(title);
    let author_norm = normalize_book_full_text(author);
    let junk = ["summary of", "workbook", "study guide", "key takeaways", "analysis of", "trivia", "coloring book"];
    if junk.iter().any(|j| title_norm.contains(j)) {
        return false;
    }
    let (name_tokens, org_tokens) = person_book_tokens(detail);
    if name_tokens.iter().any(|t| author_norm.contains(t)) {
        return true;
    }
    if name_tokens.iter().any(|t| title_norm.contains(t)) {
        return true;
    }
    if org_tokens.iter().any(|t| title_norm.contains(t)) {
        return true;
    }
    false
}

fn title_overlap_tokens(raw: &str) -> HashSet<String> {
    let norm = normalize_book_full_text(raw);
    let mut set = HashSet::new();
    for kw in [
        "奥特曼", "altman", "openai", "anthropic", "amodei", "达里奥", "马斯克", "musk",
        "spacex", "tesla", "特斯拉", "黄仁勋", "nvidia", "英伟达", "格雷厄姆", "graham",
        "张一鸣", "字节", "bytedance", "tiktok", "芒格", "munger", "达利欧", "dalio",
        "苏世民", "schwarzman", "黑石", "blackstone", "段永平", "李光耀", "willink", "威林克",
        "诞生", "optimist", "乐观主义者", "empire", "帝国", "原则", "principles",
    ] {
        if norm.contains(kw) {
            let canon = match kw {
                "altman" => "奥特曼",
                "optimist" => "乐观主义者",
                "empire" => "帝国",
                "principles" => "原则",
                "amodei" => "达里奥",
                "musk" => "马斯克",
                "tesla" => "特斯拉",
                "nvidia" => "英伟达",
                "graham" => "格雷厄姆",
                "bytedance" => "字节",
                "munger" => "芒格",
                "dalio" => "达利欧",
                "schwarzman" => "苏世民",
                "blackstone" => "黑石",
                "willink" => "威林克",
                other => other,
            };
            set.insert(canon.to_string());
        }
    }
    set
}

fn is_duplicate_book(
    existing: &[LuminaryBook],
    title: &str,
    author: &str,
    year: Option<i64>,
) -> bool {
    let new_key = normalize_book_title_key(title);
    let new_full_norm = normalize_book_full_text(title).replace([' ', '.', '·', '・', '-', '_', '、', '，', ','], "");
    let new_author_norm = normalize_book_full_text(author);
    let new_kws = title_overlap_tokens(title);

    for b in existing {
        let ex_title_key = normalize_book_title_key(&b.title);
        if !new_key.is_empty() && new_key == ex_title_key {
            return true;
        }
        if let Some(tz) = &b.title_zh {
            let ex_zh_key = normalize_book_title_key(tz);
            if !new_key.is_empty() && new_key == ex_zh_key {
                return true;
            }
            if !ex_zh_key.is_empty() && new_full_norm.contains(&ex_zh_key) && ex_zh_key.chars().count() >= 4 {
                return true;
            }
        }
        if !ex_title_key.is_empty() && new_full_norm.contains(&ex_title_key) && ex_title_key.chars().count() >= 4 {
            return true;
        }
        let ex_author_norm = normalize_book_full_text(&b.author);
        if year.is_some() && year == b.year {
            let author_last = ex_author_norm.split_whitespace().last().unwrap_or("");
            if author_last.len() >= 4 && new_author_norm.contains(author_last) {
                return true;
            }
            let combined_ex = format!("{} {}", b.title, b.title_zh.as_deref().unwrap_or(""));
            let ex_kws = title_overlap_tokens(&combined_ex);
            let common = new_kws.intersection(&ex_kws).count();
            if common >= 2 {
                // Distinguish genuinely distinct books on the same person/company in the same year
                // (e.g. "Empire of AI" vs "The Optimist" both mention OpenAI in 2025).
                let both_optimist_or_altman = (new_kws.contains("乐观主义者") || new_kws.contains("诞生") || new_kws.contains("奥特曼"))
                    && (ex_kws.contains("乐观主义者") || ex_kws.contains("奥特曼"))
                    && new_kws.contains("openai")
                    && ex_kws.contains("openai");
                let same_sub_brand = new_kws.contains("帝国") && ex_kws.contains("帝国");
                if both_optimist_or_altman && !new_kws.contains("帝国") && !ex_kws.contains("帝国") {
                    return true;
                }
                if same_sub_brand {
                    return true;
                }
            }
        }
    }
    false
}

fn format_duration_secs(secs: i64) -> Option<String> {
    if secs <= 0 {
        return None;
    }
    let h = secs / 3600;
    let m = (secs % 3600) / 60;
    if h > 0 {
        Some(format!("{h}h {m:02}m"))
    } else {
        Some(format!("{m}m"))
    }
}

fn normalize_tab(raw: &str) -> &'static str {
    if raw.eq_ignore_ascii_case("observer") {
        "observer"
    } else {
        "firsthand"
    }
}

fn normalize_media_type(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "video" => "video",
        "podcast" | "audio" => "podcast",
        "book" => "book",
        "social" => "social",
        _ => "article",
    }
}

fn normalize_domain(raw: &str) -> &'static str {
    match raw.trim() {
        "ai-tech" => "ai-tech",
        "business-invest" => "business-invest",
        "builders-thinkers" => "builders-thinkers",
        "leadership-state" => "leadership-state",
        _ => "builders-thinkers",
    }
}

fn clean_rss_origin(state: &SipState) -> String {
    let raw = state.rss_db.lock().get_sip_settings().rss_origin;
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        "https://rss.qiaomu.ai".to_string()
    } else {
        trimmed.to_string()
    }
}

fn non_empty_qid(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

fn infer_enrichment_level(origin: &str, extra: &Value, local_only: bool) -> String {
    if let Some(level) = extra
        .get("enrichmentLevel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return level.to_string();
    }
    if local_only {
        return "local".to_string();
    }
    if origin == "official" {
        return "editorial".to_string();
    }
    if let Some(dos) = extra.get("dossier").filter(|v| !v.is_null()) {
        if dos.get("aiGenerated").and_then(Value::as_bool).unwrap_or(false) {
            return "ai".to_string();
        }
        let has_summary = dos
            .get("summary")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty());
        let has_chapters = dos
            .get("featureChapters")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty());
        if has_summary || has_chapters {
            return "wiki".to_string();
        }
    }
    "placeholder".to_string()
}

fn sanitize_dossier_image_urls(dossier: &mut LuminaryDossier, allowed_images: &HashSet<String>) {
    for ch in &mut dossier.feature_chapters {
        if let Some(ref raw) = ch.image_url {
            if !allowed_images.contains(raw.trim()) {
                ch.image_url = None;
                ch.image_caption = None;
            }
        }
    }
}

fn is_qid_in_cloud_index(conn: &Connection, qid: &str) -> bool {
    if !luminary_wikidata::is_valid_qid(qid) {
        return false;
    }
    let Some(raw) = get_meta(conn, "cloud_index_v1") else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let arr = val
        .get("people")
        .and_then(Value::as_array)
        .or_else(|| val.as_array());
    arr.is_some_and(|items| {
        items.iter().any(|item| {
            item.get("qid")
                .and_then(Value::as_str)
                .is_some_and(|q| q.eq_ignore_ascii_case(qid))
        })
    })
}

fn upsert_luminary_items(
    tx: &rusqlite::Transaction<'_>,
    person_id: &str,
    items: &[LuminaryItem],
    now: i64,
) -> Result<()> {
    for item in items {
        if item.id.trim().is_empty() || item.url.trim().is_empty() || item.title.trim().is_empty() {
            continue;
        }
        let alt_json = serde_json::to_string(&item.alt_sources).unwrap_or_else(|_| "[]".into());
        let takeaways_json = serde_json::to_string(&item.takeaways).unwrap_or_else(|_| "[]".into());
        let themes_json = serde_json::to_string(&item.themes).unwrap_or_else(|_| "[]".into());
        let tab = normalize_tab(&item.tab);
        let media_type = normalize_media_type(&item.media_type);
        let platform = if item.platform.trim().is_empty() {
            infer_platform(&item.url, media_type)
        } else {
            item.platform.trim().to_ascii_lowercase()
        };
        let published_at = item
            .published_year
            .filter(|y| *y > 1900 && *y < 2100)
            .map(|y| (y - 1970) * 31_557_600_000)
            .unwrap_or(item.published_at);

        tx.execute(
            "INSERT INTO luminary_items (
                id, person_id, tab, media_type, platform, title, title_zh, url,
                thumbnail_url, alt_sources_json, author_or_host, published_year, published_at,
                duration, featured, why_watch, takeaways_json, themes_json,
                curation_source, hidden, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, 'editorial', 0, ?19)
             ON CONFLICT(id) DO UPDATE SET
                tab = excluded.tab,
                media_type = excluded.media_type,
                platform = excluded.platform,
                title = excluded.title,
                title_zh = excluded.title_zh,
                url = excluded.url,
                thumbnail_url = excluded.thumbnail_url,
                alt_sources_json = excluded.alt_sources_json,
                author_or_host = excluded.author_or_host,
                published_year = excluded.published_year,
                published_at = excluded.published_at,
                duration = excluded.duration,
                featured = excluded.featured,
                why_watch = excluded.why_watch,
                takeaways_json = excluded.takeaways_json,
                themes_json = excluded.themes_json
             WHERE luminary_items.curation_source = 'editorial'",
            params![
                item.id,
                person_id,
                tab,
                media_type,
                platform,
                item.title,
                item.title_zh,
                item.url,
                item.thumbnail_url,
                alt_json,
                item.author_or_host,
                item.published_year,
                published_at,
                item.duration,
                if item.featured { 1 } else { 0 },
                item.why_watch,
                takeaways_json,
                themes_json,
                now,
            ],
        )?;
    }
    Ok(())
}

fn merge_single_cloud_person(
    conn: &Connection,
    p: &LuminarySeedPerson,
    version: &str,
    force_follow: bool,
) -> Result<String> {
    if p.id.trim().is_empty() || p.name.trim().is_empty() {
        return Err(anyhow!("云端人物档案缺少 id 或 name"));
    }
    let now = now_ms();
    let qid = p.qid.as_deref().unwrap_or("").trim().to_string();
    let aliases_json = serde_json::to_string(&p.aliases).unwrap_or_else(|_| "[]".into());
    let slug = if p.slug.trim().is_empty() {
        p.id.clone()
    } else {
        p.slug.clone()
    };
    let status = if p.status == "classic" { "classic" } else { "active" };
    let profile_json = json!({
        "avatarUrl": p.avatar_url,
        "bio": p.bio,
        "signatureQuote": p.signature_quote,
        "themes": p.themes,
        "timeline": p.timeline,
        "officialSources": p.official_sources,
        "dossier": p.dossier,
        "books": p.books,
        "archiveSources": p.archive_sources,
        "localOnly": false,
        "enrichmentLevel": "editorial",
    })
    .to_string();

    let tx = conn.unchecked_transaction()?;
    let existing_by_qid: Option<(String, String)> = if !qid.is_empty() {
        tx.query_row(
            "SELECT id, origin FROM luminary_profiles WHERE qid = ?1 LIMIT 1",
            params![qid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
    } else {
        None
    };

    let target_id = if let Some((existing_id, _origin)) = existing_by_qid {
        tx.execute(
            "UPDATE luminary_profiles SET
                slug = ?2,
                name = ?3,
                name_en = ?4,
                aliases_json = ?5,
                tagline = ?6,
                domain = ?7,
                status = ?8,
                origin = 'official',
                qid = ?9,
                profile_json = ?10,
                cloud_version = ?11,
                synced_at = ?12,
                updated_at = ?12,
                followed = CASE WHEN ?13 = 1 THEN 1 ELSE followed END,
                followed_at = CASE WHEN ?13 = 1 AND followed_at = 0 THEN ?12 ELSE followed_at END
             WHERE id = ?1",
            params![
                existing_id,
                slug,
                p.name,
                p.name_en,
                aliases_json,
                p.tagline,
                normalize_domain(&p.domain),
                status,
                qid,
                profile_json,
                version,
                now,
                if force_follow { 1 } else { 0 },
            ],
        )?;
        existing_id
    } else {
        let follow_val = if force_follow { 1 } else { 0 };
        let follow_at = if force_follow { now } else { 0 };
        tx.execute(
            "INSERT INTO luminary_profiles (
                id, slug, name, name_en, aliases_json, tagline, domain, status,
                origin, followed, followed_at, profile_json, cloud_version, synced_at, updated_at, qid
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'official', ?9, ?10, ?11, ?12, ?13, ?13, ?14)
             ON CONFLICT(id) DO UPDATE SET
                slug = excluded.slug,
                name = excluded.name,
                name_en = excluded.name_en,
                aliases_json = excluded.aliases_json,
                tagline = excluded.tagline,
                domain = excluded.domain,
                status = excluded.status,
                origin = 'official',
                qid = CASE WHEN excluded.qid != '' THEN excluded.qid ELSE luminary_profiles.qid END,
                profile_json = excluded.profile_json,
                cloud_version = excluded.cloud_version,
                synced_at = excluded.synced_at,
                updated_at = excluded.updated_at,
                followed = CASE WHEN ?9 = 1 THEN 1 ELSE luminary_profiles.followed END,
                followed_at = CASE WHEN ?9 = 1 AND luminary_profiles.followed_at = 0 THEN excluded.updated_at ELSE luminary_profiles.followed_at END
             WHERE luminary_profiles.origin = 'official' OR excluded.qid != ''",
            params![
                p.id,
                slug,
                p.name,
                p.name_en,
                aliases_json,
                p.tagline,
                normalize_domain(&p.domain),
                status,
                follow_val,
                follow_at,
                profile_json,
                version,
                now,
                qid,
            ],
        )?;
        p.id.clone()
    };

    upsert_luminary_items(&tx, &target_id, &p.items, now)?;
    tx.commit()?;
    Ok(target_id)
}

pub fn ensure_tables(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS luminary_profiles (
            id TEXT PRIMARY KEY,
            slug TEXT NOT NULL,
            name TEXT NOT NULL,
            name_en TEXT NOT NULL DEFAULT '',
            aliases_json TEXT NOT NULL DEFAULT '[]',
            tagline TEXT NOT NULL DEFAULT '',
            domain TEXT NOT NULL DEFAULT 'builders-thinkers',
            status TEXT NOT NULL DEFAULT 'active',
            origin TEXT NOT NULL DEFAULT 'official',
            followed INTEGER NOT NULL DEFAULT 0,
            followed_at INTEGER NOT NULL DEFAULT 0,
            profile_json TEXT NOT NULL DEFAULT '{}',
            cloud_version TEXT NOT NULL DEFAULT '',
            synced_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS luminary_items (
            id TEXT PRIMARY KEY,
            person_id TEXT NOT NULL,
            tab TEXT NOT NULL,
            media_type TEXT NOT NULL,
            platform TEXT NOT NULL DEFAULT 'web',
            title TEXT NOT NULL,
            title_zh TEXT,
            url TEXT NOT NULL,
            thumbnail_url TEXT,
            alt_sources_json TEXT NOT NULL DEFAULT '[]',
            author_or_host TEXT,
            published_year INTEGER,
            published_at INTEGER NOT NULL DEFAULT 0,
            duration TEXT,
            featured INTEGER NOT NULL DEFAULT 0,
            why_watch TEXT,
            takeaways_json TEXT NOT NULL DEFAULT '[]',
            themes_json TEXT NOT NULL DEFAULT '[]',
            curation_source TEXT NOT NULL DEFAULT 'editorial',
            hidden INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_luminary_items_person_tab
            ON luminary_items (person_id, tab, hidden);
        CREATE TABLE IF NOT EXISTS luminary_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        ",
    )?;
    let _ = conn.execute("ALTER TABLE luminary_items ADD COLUMN thumbnail_url TEXT", []);
    let _ = conn.execute(
        "ALTER TABLE luminary_profiles ADD COLUMN qid TEXT NOT NULL DEFAULT ''",
        [],
    );
    let _ = conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_luminary_profiles_qid ON luminary_profiles(qid)",
        [],
    );
    crate::luminary_archive::ensure_tables(conn)?;
    Ok(())
}

fn get_meta(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM luminary_meta WHERE key = ?1",
        params![key],
        |r| r.get(0),
    )
    .optional()
    .ok()
    .flatten()
}

fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO luminary_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

fn merge_catalog_into_db(conn: &Connection, catalog: &LuminaryCatalogFile, meta_key: &str) -> Result<usize> {
    let now = now_ms();
    let mut merged_people = 0usize;
    let tx = conn.unchecked_transaction()?;
    for p in &catalog.people {
        if p.id.trim().is_empty() || p.name.trim().is_empty() {
            continue;
        }
        let aliases_json = serde_json::to_string(&p.aliases).unwrap_or_else(|_| "[]".into());
        let profile_extra = json!({
            "avatarUrl": p.avatar_url,
            "bio": p.bio,
            "signatureQuote": p.signature_quote,
            "themes": p.themes,
            "timeline": p.timeline,
            "officialSources": p.official_sources,
            "dossier": p.dossier,
            "books": p.books,
            "archiveSources": p.archive_sources,
            "localOnly": false,
            "enrichmentLevel": "editorial",
        });
        let profile_json = profile_extra.to_string();
        let slug = if p.slug.trim().is_empty() {
            p.id.clone()
        } else {
            p.slug.clone()
        };
        let status = if p.status == "classic" { "classic" } else { "active" };
        let qid = p.qid.as_deref().unwrap_or("").trim().to_string();

        tx.execute(
            "INSERT INTO luminary_profiles (
                id, slug, name, name_en, aliases_json, tagline, domain, status,
                origin, followed, followed_at, profile_json, cloud_version, synced_at, updated_at, qid
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'official', 0, 0, ?9, ?10, ?11, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
                slug = excluded.slug,
                name = excluded.name,
                name_en = excluded.name_en,
                aliases_json = excluded.aliases_json,
                tagline = excluded.tagline,
                domain = excluded.domain,
                status = excluded.status,
                qid = CASE WHEN excluded.qid != '' THEN excluded.qid ELSE luminary_profiles.qid END,
                profile_json = excluded.profile_json,
                cloud_version = excluded.cloud_version,
                synced_at = excluded.synced_at,
                updated_at = excluded.updated_at
             WHERE luminary_profiles.origin = 'official'",
            params![
                p.id,
                slug,
                p.name,
                p.name_en,
                aliases_json,
                p.tagline,
                normalize_domain(&p.domain),
                status,
                profile_json,
                catalog.version,
                now,
                qid,
            ],
        )?;

        upsert_luminary_items(&tx, &p.id, &p.items, now)?;
        merged_people += 1;
    }
    tx.execute(
        "INSERT INTO luminary_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![meta_key, catalog.version],
    )?;
    tx.commit()?;
    Ok(merged_people)
}

pub fn ensure_seeded(conn: &Connection) -> Result<()> {
    ensure_tables(conn)?;
    let catalog: LuminaryCatalogFile = serde_json::from_str(EMBEDDED_CATALOG)
        .map_err(|e| anyhow!("解析内置群星目录失败：{e}"))?;
    let existing_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM luminary_profiles", [], |r| r.get(0))
        .unwrap_or(0);
    let current_seed = get_meta(conn, "seed_version").unwrap_or_default();
    if existing_count == 0 || current_seed != catalog.version {
        merge_catalog_into_db(conn, &catalog, "seed_version")?;
    }
    Ok(())
}

fn read_summaries(conn: &Connection) -> Result<Vec<LuminarySummary>> {
    let archive_map = crate::luminary_archive::archive_counts(conn);
    let mut stmt = conn.prepare(
        "SELECT
            p.id, p.slug, p.name, p.name_en, p.aliases_json, p.tagline, p.domain,
            p.status, p.origin, p.followed, p.followed_at, p.profile_json, p.updated_at,
            (SELECT COUNT(*) FROM luminary_items i WHERE i.person_id = p.id AND i.hidden = 0 AND i.tab = 'firsthand'),
            (SELECT COUNT(*) FROM luminary_items i WHERE i.person_id = p.id AND i.hidden = 0 AND i.tab = 'observer'),
            (SELECT COUNT(*) FROM luminary_items i WHERE i.person_id = p.id AND i.hidden = 0 AND i.featured = 1),
            p.qid
         FROM luminary_profiles p
         ORDER BY
            CASE WHEN p.origin = 'official' THEN 0 ELSE 1 END,
            CASE p.domain
                WHEN 'ai-tech' THEN 0
                WHEN 'business-invest' THEN 1
                WHEN 'builders-thinkers' THEN 2
                ELSE 3
            END,
            p.followed DESC,
            p.rowid ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let aliases_json: String = r.get(4)?;
        let profile_json: String = r.get(11)?;
        let extra: Value = serde_json::from_str(&profile_json).unwrap_or_else(|_| json!({}));
        let aliases: Vec<String> = serde_json::from_str(&aliases_json).unwrap_or_default();
        let themes: Vec<String> = extra
            .get("themes")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let id: String = r.get(0)?;
        let origin: String = r.get(8)?;
        let qid_raw: String = r.get(16).unwrap_or_default();
        let local_only = extra
            .get("localOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let enrichment_level = infer_enrichment_level(&origin, &extra, local_only);
        let archive_sources: Vec<crate::luminary_archive::LuminaryArchiveSource> = extra
            .get("archiveSources")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let archive_episode_count = archive_map.get(&id).copied().unwrap_or(0);
        let has_archive = !archive_sources.is_empty() || archive_episode_count > 0;
        Ok(LuminarySummary {
            id,
            slug: r.get(1)?,
            qid: non_empty_qid(&qid_raw),
            name: r.get(2)?,
            name_en: r.get(3)?,
            aliases,
            tagline: r.get(5)?,
            domain: r.get(6)?,
            status: r.get(7)?,
            origin,
            local_only,
            enrichment_level,
            followed: r.get::<_, i64>(9)? != 0,
            followed_at: r.get(10)?,
            avatar_url: extra.get("avatarUrl").and_then(Value::as_str).map(String::from),
            signature_quote: extra.get("signatureQuote").and_then(Value::as_str).map(String::from),
            themes,
            updated_at: r.get(12)?,
            firsthand_count: r.get(13)?,
            observer_count: r.get(14)?,
            featured_count: r.get(15)?,
            has_archive,
            archive_episode_count,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn read_detail(conn: &Connection, person_id: &str) -> Result<LuminaryDetail> {
    let mut profile: LuminaryDetail = conn
        .query_row(
            "SELECT id, slug, name, name_en, aliases_json, tagline, domain, status, origin,
                    followed, followed_at, profile_json, cloud_version, synced_at, updated_at, qid
             FROM luminary_profiles WHERE id = ?1",
            params![person_id],
            |r| {
                let aliases_json: String = r.get(4)?;
                let profile_json: String = r.get(11)?;
                let extra: Value = serde_json::from_str(&profile_json).unwrap_or_else(|_| json!({}));
                let origin: String = r.get(8)?;
                let qid_raw: String = r.get(15).unwrap_or_default();
                let local_only = extra
                    .get("localOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let enrichment_level = infer_enrichment_level(&origin, &extra, local_only);
                Ok(LuminaryDetail {
                    id: r.get(0)?,
                    slug: r.get(1)?,
                    qid: non_empty_qid(&qid_raw),
                    name: r.get(2)?,
                    name_en: r.get(3)?,
                    aliases: serde_json::from_str(&aliases_json).unwrap_or_default(),
                    tagline: r.get(5)?,
                    domain: r.get(6)?,
                    status: r.get(7)?,
                    origin,
                    local_only,
                    enrichment_level,
                    followed: r.get::<_, i64>(9)? != 0,
                    followed_at: r.get(10)?,
                    avatar_url: extra.get("avatarUrl").and_then(Value::as_str).map(String::from),
                    bio: extra.get("bio").and_then(Value::as_str).unwrap_or("").to_string(),
                    signature_quote: extra.get("signatureQuote").and_then(Value::as_str).map(String::from),
                    themes: extra
                        .get("themes")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default(),
                    timeline: extra
                        .get("timeline")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default(),
                    official_sources: extra
                        .get("officialSources")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default(),
                    dossier: extra
                        .get("dossier")
                        .and_then(|v| serde_json::from_value(v.clone()).ok()),
                    books: extra
                        .get("books")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default(),
                    archive_sources: extra
                        .get("archiveSources")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default(),
                    cloud_version: r.get(12)?,
                    synced_at: r.get(13)?,
                    updated_at: r.get(14)?,
                    items: Vec::new(),
                })
            },
        )
        .map_err(|_| anyhow!("未找到该人物档案：{person_id}"))?;

    let mut stmt = conn.prepare(
        "SELECT id, person_id, tab, media_type, platform, title, title_zh, url,
                thumbnail_url, alt_sources_json, author_or_host, published_year, published_at,
                duration, featured, why_watch, takeaways_json, themes_json,
                curation_source, created_at
         FROM luminary_items
         WHERE person_id = ?1 AND hidden = 0
         ORDER BY featured DESC, COALESCE(published_year, 0) DESC, published_at DESC, created_at DESC",
    )?;
    let rows = stmt.query_map(params![person_id], |r| {
        let alt_json: String = r.get(9)?;
        let takeaways_json: String = r.get(16)?;
        let themes_json: String = r.get(17)?;
        Ok(LuminaryItem {
            id: r.get(0)?,
            person_id: r.get(1)?,
            tab: r.get(2)?,
            media_type: r.get(3)?,
            platform: r.get(4)?,
            title: r.get(5)?,
            title_zh: r.get(6)?,
            url: r.get(7)?,
            thumbnail_url: r.get(8)?,
            alt_sources: serde_json::from_str(&alt_json).unwrap_or_default(),
            author_or_host: r.get(10)?,
            published_year: r.get(11)?,
            published_at: r.get(12)?,
            duration: r.get(13)?,
            featured: r.get::<_, i64>(14)? != 0,
            why_watch: r.get(15)?,
            takeaways: serde_json::from_str(&takeaways_json).unwrap_or_default(),
            themes: serde_json::from_str(&themes_json).unwrap_or_default(),
            curation_source: r.get(18)?,
            created_at: r.get(19)?,
        })
    })?;
    for row in rows {
        profile.items.push(row?);
    }
    Ok(profile)
}

fn classify_discovered_tab(title: &str, author: &str, person_names: &[String]) -> &'static str {
    let low_t = title.to_lowercase();
    let low_a = author.to_lowercase();
    let observer_hints = [
        "acquired", "founders podcast", "explained", "biography", "profile",
        "story of", "analysis", "breakdown", "book summary", "book review",
        "传记", "深度解析", "起底", "拆解", "人物特写", "书评", "商业史", "晚点", "评传", "读懂",
    ];
    if observer_hints.iter().any(|h| low_t.contains(h) || low_a.contains(h)) {
        return "observer";
    }
    for n in person_names {
        let nl = n.trim().to_lowercase();
        if nl.len() >= 2 && low_a.contains(&nl) {
            return "firsthand";
        }
    }
    let firsthand_hints = [
        "interview", "podcast", "talk", "speech", "keynote", "q&a", "commencement",
        "conversation with", "fireside", "ted", "stanford", "annual meeting",
        "访谈", "演讲", "对话", "专访", "股东会", "股东大会", "内部讲话", "致辞", "公开课", "问答",
    ];
    if firsthand_hints.iter().any(|h| low_t.contains(h)) {
        "firsthand"
    } else {
        "observer"
    }
}

fn existing_url_keys(conn: &Connection, person_id: &str) -> HashSet<String> {
    let mut set = HashSet::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT url, alt_sources_json FROM luminary_items WHERE person_id = ?1",
    ) {
        if let Ok(rows) = stmt.query_map(params![person_id], |r| {
            let url: String = r.get(0)?;
            let alts: String = r.get(1)?;
            Ok((url, alts))
        }) {
            for row in rows.flatten() {
                set.insert(normalize_url_key(&row.0));
                if let Ok(parsed) = serde_json::from_str::<Vec<LuminaryAltSource>>(&row.1) {
                    for a in parsed {
                        set.insert(normalize_url_key(&a.url));
                    }
                }
            }
        }
    }
    set
}

fn build_search_queries(detail: &LuminaryDetail) -> Vec<String> {
    let mut out = Vec::new();
    let en = detail.name_en.trim();
    let zh = detail.name.trim();
    let is_classic = detail.status == "classic";
    let en_suffix = if is_classic {
        "interview documentary"
    } else {
        "interview"
    };
    let zh_suffix = if is_classic {
        "访谈 纪录片"
    } else {
        "演讲 访谈"
    };
    if !en.is_empty() {
        out.push(format!("{en} {en_suffix}"));
    } else if !zh.is_empty() {
        out.push(format!("{zh} {zh_suffix}"));
    }
    if !zh.is_empty() && zh != en {
        out.push(format!("{zh} {zh_suffix}"));
    }
    out
}

pub async fn discover_items_for_person(
    state: &SipState,
    person_id: &str,
) -> Result<(usize, Value)> {
    let detail = {
        let db = state.rss_db.lock();
        ensure_seeded(db.conn())?;
        read_detail(db.conn(), person_id)?
    };
    let queries = build_search_queries(&detail);
    let primary_q = queries
        .first()
        .cloned()
        .unwrap_or_else(|| detail.name.clone());
    let zh_q = if !detail.name.trim().is_empty() {
        if detail.status == "classic" {
            format!("{} 访谈 纪录片", detail.name.trim())
        } else {
            format!("{} 访谈 演讲", detail.name.trim())
        }
    } else {
        primary_q.clone()
    };
    let en_base = if !detail.name_en.trim().is_empty() {
        detail.name_en.trim().to_string()
    } else {
        detail.name.trim().to_string()
    };

    let mut names_for_match = vec![detail.name.clone(), detail.name_en.clone()];
    names_for_match.extend(detail.aliases.clone());

    let use_ei = everyinfra::is_configured(state);
    let (yt_res, bili_res, ted_res, pod_res, hn_res, web_res) = tokio::join!(
        youtube::search(state, &primary_q, "video", 8),
        crate::bilibili::search(state, &zh_q, "video", 6),
        ted::search(state, &en_base, 4),
        media::search_media(state, &en_base, None, Some("podcast")),
        social_discover::search_hn_posts(&en_base, "relevance", 6),
        async {
            if use_ei {
                everyinfra::search_web_tool(state, "web", &format!("{en_base} interview essay"), 6).await
            } else {
                Ok(Vec::new())
            }
        }
    );

    let mut candidates: Vec<LuminaryItem> = Vec::new();
    let now = now_ms();

    if let Ok(val) = &yt_res {
        if let Some(arr) = val["results"].as_array() {
            for row in arr {
                let vid = row["videoId"].as_str().unwrap_or("").trim();
                let title = row["title"].as_str().unwrap_or("").trim();
                let url = row["feedUrl"]
                    .as_str()
                    .map(String::from)
                    .or_else(|| (!vid.is_empty()).then(|| format!("https://www.youtube.com/watch?v={vid}")));
                let Some(url) = url else { continue };
                if title.is_empty() {
                    continue;
                }
                let author = row["author"].as_str().unwrap_or("YouTube").to_string();
                let dur = row["duration"].as_i64().and_then(format_duration_secs);
                let thumb = row["thumbnailUrl"]
                    .as_str()
                    .or_else(|| row["thumbnail"].as_str())
                    .filter(|s| s.starts_with("http"))
                    .map(String::from)
                    .or_else(|| (!vid.is_empty()).then(|| format!("https://i.ytimg.com/vi/{vid}/hqdefault.jpg")));
                let tab = classify_discovered_tab(title, &author, &names_for_match);
                candidates.push(LuminaryItem {
                    id: format!("auto-{person_id}-yt-{}", fnv1a_hex(&url)),
                    person_id: person_id.to_string(),
                    tab: tab.to_string(),
                    media_type: "video".to_string(),
                    platform: "youtube".to_string(),
                    title: title.to_string(),
                    title_zh: None,
                    url,
                    thumbnail_url: thumb,
                    author_or_host: Some(author),
                    duration: dur,
                    curation_source: "auto".to_string(),
                    created_at: now,
                    ..Default::default()
                });
            }
        }
    }

    if let Ok(val) = &bili_res {
        if let Some(arr) = val["results"].as_array() {
            for row in arr {
                let title = row["title"].as_str().unwrap_or("").trim();
                let Some(url) = row["feedUrl"].as_str().map(String::from) else { continue };
                if title.is_empty() {
                    continue;
                }
                let author = row["author"].as_str().unwrap_or("B站").to_string();
                let dur = row["duration"].as_i64().and_then(format_duration_secs);
                let thumb = row["thumbnailUrl"]
                    .as_str()
                    .or_else(|| row["thumbnail"].as_str())
                    .or_else(|| row["pic"].as_str())
                    .or_else(|| row["coverUrl"].as_str())
                    .filter(|s| s.starts_with("http"))
                    .map(String::from);
                let tab = classify_discovered_tab(title, &author, &names_for_match);
                candidates.push(LuminaryItem {
                    id: format!("auto-{person_id}-bili-{}", fnv1a_hex(&url)),
                    person_id: person_id.to_string(),
                    tab: tab.to_string(),
                    media_type: "video".to_string(),
                    platform: "bilibili".to_string(),
                    title: title.to_string(),
                    title_zh: Some(title.to_string()),
                    url,
                    thumbnail_url: thumb,
                    author_or_host: Some(author),
                    duration: dur,
                    curation_source: "auto".to_string(),
                    created_at: now,
                    ..Default::default()
                });
            }
        }
    }

    if let Ok(val) = &ted_res {
        if let Some(arr) = val["results"].as_array() {
            for row in arr {
                let title = row["title"].as_str().unwrap_or("").trim();
                let Some(url) = row["feedUrl"].as_str().map(String::from) else { continue };
                if title.is_empty() {
                    continue;
                }
                let author = row["author"].as_str().unwrap_or("TED").to_string();
                let dur = row["duration"].as_i64().and_then(format_duration_secs);
                let thumb = row["thumbnailUrl"]
                    .as_str()
                    .or_else(|| row["thumbnail"].as_str())
                    .or_else(|| row["coverUrl"].as_str())
                    .filter(|s| s.starts_with("http"))
                    .map(String::from);
                candidates.push(LuminaryItem {
                    id: format!("auto-{person_id}-ted-{}", fnv1a_hex(&url)),
                    person_id: person_id.to_string(),
                    tab: "firsthand".to_string(),
                    media_type: "video".to_string(),
                    platform: "ted".to_string(),
                    title: title.to_string(),
                    title_zh: None,
                    url,
                    thumbnail_url: thumb,
                    author_or_host: Some(author),
                    duration: dur,
                    curation_source: "auto".to_string(),
                    created_at: now,
                    ..Default::default()
                });
            }
        }
    }

    if let Ok(val) = &pod_res {
        if let Some(arr) = val["results"].as_array() {
            for row in arr.iter().take(4) {
                let title = row["title"].as_str().unwrap_or("").trim();
                let Some(url) = row["feedUrl"].as_str().or_else(|| row["input"].as_str()).map(String::from) else {
                    continue;
                };
                if title.is_empty() || !url.starts_with("http") {
                    continue;
                }
                let author = row["author"].as_str().unwrap_or("播客").to_string();
                let thumb = row["artwork"]
                    .as_str()
                    .or_else(|| row["thumbnailUrl"].as_str())
                    .or_else(|| row["thumbnail"].as_str())
                    .or_else(|| row["coverUrl"].as_str())
                    .filter(|s| s.starts_with("http"))
                    .map(String::from);
                let tab = classify_discovered_tab(title, &author, &names_for_match);
                candidates.push(LuminaryItem {
                    id: format!("auto-{person_id}-pod-{}", fnv1a_hex(&url)),
                    person_id: person_id.to_string(),
                    tab: tab.to_string(),
                    media_type: "podcast".to_string(),
                    platform: "podcast".to_string(),
                    title: title.to_string(),
                    title_zh: None,
                    url,
                    thumbnail_url: thumb,
                    author_or_host: Some(author),
                    curation_source: "auto".to_string(),
                    created_at: now,
                    ..Default::default()
                });
            }
        }
    }

    for item in hn_res {
        let title = item.title.trim();
        if title.is_empty() || !item.url.starts_with("http") {
            continue;
        }
        let tab = classify_discovered_tab(title, &item.author, &names_for_match);
        candidates.push(LuminaryItem {
            id: format!("auto-{person_id}-hn-{}", fnv1a_hex(&item.url)),
            person_id: person_id.to_string(),
            tab: tab.to_string(),
            media_type: "article".to_string(),
            platform: "web".to_string(),
            title: title.to_string(),
            title_zh: None,
            url: item.url,
            author_or_host: if item.author.is_empty() { None } else { Some(item.author) },
            curation_source: "auto".to_string(),
            created_at: now,
            ..Default::default()
        });
    }

    if let Ok(web_items) = web_res {
        for item in web_items {
            let title = item.title.trim();
            if title.is_empty() || !item.url.starts_with("http") {
                continue;
            }
            let tab = classify_discovered_tab(title, &item.author, &names_for_match);
            let media_type = if item.url.contains("youtube.com") || item.url.contains("bilibili.com") {
                "video"
            } else {
                "article"
            };
            candidates.push(LuminaryItem {
                id: format!("auto-{person_id}-web-{}", fnv1a_hex(&item.url)),
                person_id: person_id.to_string(),
                tab: tab.to_string(),
                media_type: media_type.to_string(),
                platform: infer_platform(&item.url, media_type),
                title: title.to_string(),
                title_zh: None,
                url: item.url,
                author_or_host: if item.author.is_empty() { None } else { Some(item.author) },
                curation_source: "auto".to_string(),
                created_at: now,
                ..Default::default()
            });
        }
    }

    // Batch-translate English titles on newly discovered candidates before persisting
    let to_translate_idx: Vec<usize> = candidates
        .iter()
        .enumerate()
        .filter(|(_, c)| c.title_zh.is_none() && needs_zh_translation(&c.title))
        .map(|(i, _)| i)
        .collect();
    if !to_translate_idx.is_empty() {
        let texts: Vec<String> = to_translate_idx
            .iter()
            .map(|&i| candidates[i].title.clone())
            .collect();
        if let Ok((translated, _engine)) = tokio::time::timeout(
            std::time::Duration::from_secs(12),
            crate::walk_translation::translate_lines_batch(
                state,
                &detail.name,
                &detail.name_en,
                &texts,
                false,
            ),
        )
        .await
        {
            for (slot, maybe_zh) in to_translate_idx.into_iter().zip(translated.into_iter()) {
                if let Some(zh) = maybe_zh.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                    candidates[slot].title_zh = Some(zh);
                }
            }
        }
    }

    let db = state.rss_db.lock();
    let conn = db.conn();
    let mut seen = existing_url_keys(conn, person_id);
    let mut added = 0usize;
    let tx = conn.unchecked_transaction()?;
    for item in candidates {
        let key = normalize_url_key(&item.url);
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        tx.execute(
            "INSERT OR IGNORE INTO luminary_items (
                id, person_id, tab, media_type, platform, title, title_zh, url,
                thumbnail_url, alt_sources_json, author_or_host, published_year, published_at,
                duration, featured, why_watch, takeaways_json, themes_json,
                curation_source, hidden, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '[]', ?10, NULL, 0, ?11, 0, NULL, '[]', '[]', 'auto', 0, ?12)",
            params![
                item.id,
                item.person_id,
                item.tab,
                item.media_type,
                item.platform,
                item.title,
                item.title_zh,
                item.url,
                item.thumbnail_url,
                item.author_or_host,
                item.duration,
                item.created_at,
            ],
        )?;
        added += 1;
    }
    tx.execute(
        "UPDATE luminary_profiles SET updated_at = ?2 WHERE id = ?1",
        params![person_id, now],
    )?;
    tx.commit()?;

    let sources_ok = json!({
        "youtube": yt_res.is_ok(),
        "bilibili": bili_res.is_ok(),
        "ted": ted_res.is_ok(),
        "podcast": pod_res.is_ok(),
        "web": use_ei,
    });
    Ok((added, sources_ok))
}

pub fn list(state: &SipState) -> Result<Value> {
    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_seeded(conn)?;
    let mut people = read_summaries(conn)?;
    hydrate_summaries_avatars(&mut people, &state.book_server);
    let cloud_synced_at = get_meta(conn, "cloud_synced_at")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let catalog_version = get_meta(conn, "cloud_version")
        .or_else(|| get_meta(conn, "seed_version"))
        .unwrap_or_default();
    Ok(json!({
        "people": people,
        "cloudSyncedAt": cloud_synced_at,
        "catalogVersion": catalog_version,
    }))
}

pub fn detail(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少人物 id"))?;
    let db = state.rss_db.lock();
    ensure_seeded(db.conn())?;
    let mut detail = read_detail(db.conn(), id)?;
    hydrate_detail_thumbnails(&mut detail, &state.book_server);
    Ok(json!({ "person": detail }))
}

pub fn set_follow(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少人物 id"))?;
    let followed = payload
        .get("followed")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let now = now_ms();
    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_seeded(conn)?;
    let changed = conn.execute(
        "UPDATE luminary_profiles SET followed = ?2, followed_at = ?3 WHERE id = ?1",
        params![id, if followed { 1 } else { 0 }, if followed { now } else { 0 }],
    )?;
    if changed == 0 {
        return Err(anyhow!("未找到该人物档案：{id}"));
    }
    let mut people = read_summaries(conn)?;
    hydrate_summaries_avatars(&mut people, &state.book_server);
    Ok(json!({ "ok": true, "id": id, "followed": followed, "people": people }))
}

pub async fn create_custom(state: &SipState, payload: &Value) -> Result<Value> {
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("请输入人物名称"))?;
    let mut name_en = payload
        .get("nameEn")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let tagline = payload
        .get("tagline")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("自定义追踪人物")
        .to_string();
    let mut domain = normalize_domain(
        payload
            .get("domain")
            .and_then(Value::as_str)
            .unwrap_or("builders-thinkers"),
    )
    .to_string();
    let auto_discover = payload
        .get("autoDiscover")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let local_only = payload
        .get("localOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let from_cloud_req = payload
        .get("fromCloud")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut qid = payload
        .get("qid")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| luminary_wikidata::is_valid_qid(s))
        .unwrap_or("")
        .to_string();
    let mut status = match payload.get("status").and_then(Value::as_str) {
        Some("classic") => "classic".to_string(),
        _ => "active".to_string(),
    };
    let mut avatar_url: Option<String> = payload
        .get("avatarUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let mut official_sources: Vec<LuminaryOfficialSource> = payload
        .get("officialSources")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let mut bio = payload
        .get("bio")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("由你创建的人物档案，支持一键跨平台检索访谈、演讲、播客与深度文章。")
        .to_string();
    let mut aliases: Vec<String> = payload
        .get("aliases")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    if !aliases.iter().any(|a| a.eq_ignore_ascii_case(name)) {
        aliases.push(name.to_string());
    }
    if !name_en.is_empty() && !aliases.iter().any(|a| a.eq_ignore_ascii_case(&name_en)) {
        aliases.push(name_en.clone());
    }

    let rss_origin = clean_rss_origin(state);

    // Check whether this QID already exists in the cached cloud index
    let in_cloud_index = {
        let db = state.rss_db.lock();
        let _ = ensure_seeded(db.conn());
        !qid.is_empty() && is_qid_in_cloud_index(db.conn(), &qid)
    };

    // Cloud fast-path: pull full editorial dossier directly from rss_origin if available
    if !local_only && !qid.is_empty() && (from_cloud_req || in_cloud_index) {
        let cloud_person_url = format!("{rss_origin}/api/luminaries/people/{qid}.json");
        if let Ok(resp) = http_client::client()
            .get(&cloud_person_url)
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    let person_val = val.get("person").unwrap_or(&val);
                    if let Ok(seed) = serde_json::from_value::<LuminarySeedPerson>(person_val.clone()) {
                        let version = val
                            .get("version")
                            .and_then(Value::as_str)
                            .unwrap_or("cloud-person");
                        let db = state.rss_db.lock();
                        if let Ok(merged_id) = merge_single_cloud_person(db.conn(), &seed, version, true) {
                            let mut detail = read_detail(db.conn(), &merged_id)?;
                            hydrate_detail_thumbnails(&mut detail, &state.book_server);
                            let mut people = read_summaries(db.conn())?;
                            hydrate_summaries_avatars(&mut people, &state.book_server);
                            return Ok(json!({
                                "person": detail,
                                "people": people,
                                "addedCount": seed.items.len(),
                                "sources": json!({ "cloud": true }),
                                "fromCloud": true,
                            }));
                        }
                    }
                }
            }
        }
    }

    // Public QID / exact-match auto-hydration (skipped completely for localOnly profiles)
    let mut initial_dossier: Option<LuminaryDossier> = None;
    let mut resolved_sitelinks = 0usize;
    if !local_only {
        let has_explicit_qid = !qid.is_empty();
        if let Some(cand) = luminary_wikidata::resolve_best_single_entity(
            name,
            &name_en,
            has_explicit_qid.then_some(qid.as_str()),
            !has_explicit_qid,
        )
        .await
        {
            resolved_sitelinks = cand.sitelinks;
            if qid.is_empty() && luminary_wikidata::is_valid_qid(&cand.qid) {
                qid = cand.qid.clone();
            }
            if name_en.is_empty() && !cand.name_en.is_empty() {
                name_en = cand.name_en.clone();
            }
            for a in cand.aliases {
                if !aliases.iter().any(|x| x.eq_ignore_ascii_case(&a)) {
                    aliases.push(a);
                }
            }
            if payload.get("status").and_then(Value::as_str).is_none() {
                status = cand.status.clone();
            }
            if payload.get("domain").and_then(Value::as_str).is_none() || domain == "builders-thinkers" {
                domain = cand.domain.clone();
            }
            if avatar_url.is_none() {
                avatar_url = cand.avatar_url.clone();
            }
            if official_sources.is_empty() && !cand.official_sources.is_empty() {
                official_sources = cand.official_sources.clone();
            }
            if payload.get("bio").and_then(Value::as_str).is_none() && !cand.description.is_empty() {
                bio = cand.description.clone();
            }
        }

        if has_explicit_qid || !qid.is_empty() {
            if let Some(bundle) = luminary_wikidata::fetch_wikipedia_dossier_bundle(
                name,
                &name_en,
                (!qid.is_empty()).then_some(qid.as_str()),
            )
            .await
            {
                if avatar_url.is_none() {
                    avatar_url = bundle.lead_image.clone();
                }
                initial_dossier = Some(luminary_wikidata::build_baseline_dossier_from_wiki(
                    &bundle,
                    name,
                    now_ms(),
                ));
            }

            // Anonymous demand ping for notable public entities not yet in cloud
            let already_cloud = {
                let db = state.rss_db.lock();
                is_qid_in_cloud_index(db.conn(), &qid)
            };
            if luminary_wikidata::is_valid_qid(&qid) && resolved_sitelinks >= 3 && !already_cloud {
                luminary_wikidata::spawn_demand_ping(
                    rss_origin.clone(),
                    qid.clone(),
                    name.to_string(),
                );
            }
        }
    }

    let enrichment_level = if local_only {
        "local"
    } else if initial_dossier.is_some() {
        "wiki"
    } else {
        "placeholder"
    };

    let base_slug = slugify(if !name_en.is_empty() { &name_en } else { name });
    let id = format!("custom-{base_slug}-{}", &fnv1a_hex(&format!("{name}:{name_en}"))[..6]);
    let now = now_ms();
    let profile_json = json!({
        "avatarUrl": avatar_url,
        "bio": bio,
        "signatureQuote": Value::Null,
        "themes": [],
        "timeline": [],
        "officialSources": official_sources,
        "dossier": initial_dossier,
        "localOnly": local_only,
        "enrichmentLevel": enrichment_level,
    })
    .to_string();

    {
        let db = state.rss_db.lock();
        let conn = db.conn();
        ensure_seeded(conn)?;
        conn.execute(
            "INSERT INTO luminary_profiles (
                id, slug, name, name_en, aliases_json, tagline, domain, status,
                origin, followed, followed_at, profile_json, cloud_version, synced_at, updated_at, qid
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'custom', 1, ?9, ?10, '', 0, ?9, ?11)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                name_en = excluded.name_en,
                aliases_json = excluded.aliases_json,
                tagline = excluded.tagline,
                domain = excluded.domain,
                status = excluded.status,
                qid = CASE WHEN excluded.qid != '' THEN excluded.qid ELSE luminary_profiles.qid END,
                profile_json = excluded.profile_json,
                followed = 1,
                updated_at = excluded.updated_at",
            params![
                id,
                base_slug,
                name,
                name_en,
                serde_json::to_string(&aliases).unwrap_or_else(|_| "[]".into()),
                tagline,
                domain,
                status,
                now,
                profile_json,
                qid,
            ],
        )?;
    }

    let (added_count, sources_ok) = if auto_discover && !local_only {
        discover_items_for_person(state, &id)
            .await
            .unwrap_or((0, json!({})))
    } else {
        (0, json!({}))
    };

    let db = state.rss_db.lock();
    let mut detail = read_detail(db.conn(), &id)?;
    hydrate_detail_thumbnails(&mut detail, &state.book_server);
    let mut people = read_summaries(db.conn())?;
    hydrate_summaries_avatars(&mut people, &state.book_server);
    Ok(json!({
        "person": detail,
        "people": people,
        "addedCount": added_count,
        "sources": sources_ok,
        "fromCloud": false,
    }))
}

pub fn delete_custom(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少人物 id"))?;
    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_seeded(conn)?;
    let origin: Option<String> = conn
        .query_row(
            "SELECT origin FROM luminary_profiles WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    match origin.as_deref() {
        Some("custom") => {
            conn.execute("DELETE FROM luminary_items WHERE person_id = ?1", params![id])?;
            conn.execute("DELETE FROM luminary_profiles WHERE id = ?1", params![id])?;
        }
        Some(_) => return Err(anyhow!("官方精选人物不支持删除，可取消关注")),
        None => return Err(anyhow!("未找到该人物档案")),
    }
    let mut people = read_summaries(conn)?;
    hydrate_summaries_avatars(&mut people, &state.book_server);
    Ok(json!({ "ok": true, "deletedId": id, "people": people }))
}

pub async fn refresh(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少人物 id"))?;
    let (added_count, sources_ok) = discover_items_for_person(state, id).await?;
    let db = state.rss_db.lock();
    let mut detail = read_detail(db.conn(), id)?;
    hydrate_detail_thumbnails(&mut detail, &state.book_server);
    let mut people = read_summaries(db.conn())?;
    hydrate_summaries_avatars(&mut people, &state.book_server);
    Ok(json!({
        "addedCount": added_count,
        "sources": sources_ok,
        "person": detail,
        "people": people,
    }))
}

pub fn add_item(state: &SipState, payload: &Value) -> Result<Value> {
    let person_id = payload
        .get("personId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少人物 id"))?;
    let url = payload
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .ok_or_else(|| anyhow!("请输入有效的 http/https 链接"))?;
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("请输入标题"))?;
    let tab = normalize_tab(payload.get("tab").and_then(Value::as_str).unwrap_or("firsthand"));
    let media_type = normalize_media_type(
        payload.get("mediaType").and_then(Value::as_str).unwrap_or("article"),
    );
    let platform = infer_platform(url, media_type);
    let why_watch = payload
        .get("whyWatch")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let author_or_host = payload
        .get("authorOrHost")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let published_year = payload.get("publishedYear").and_then(Value::as_i64);
    let now = now_ms();
    let id = format!("user-{person_id}-{}", fnv1a_hex(&format!("{url}:{now}")));

    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_seeded(conn)?;
    conn.execute(
        "INSERT INTO luminary_items (
            id, person_id, tab, media_type, platform, title, title_zh, url,
            thumbnail_url, alt_sources_json, author_or_host, published_year, published_at,
            duration, featured, why_watch, takeaways_json, themes_json,
            curation_source, hidden, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, NULL, '[]', ?8, ?9, ?10, NULL, 0, ?11, '[]', '[]', 'user', 0, ?10)",
        params![
            id,
            person_id,
            tab,
            media_type,
            platform,
            title,
            url,
            author_or_host,
            published_year,
            now,
            why_watch,
        ],
    )?;
    let mut detail = read_detail(conn, person_id)?;
    hydrate_detail_thumbnails(&mut detail, &state.book_server);
    let mut people = read_summaries(conn)?;
    hydrate_summaries_avatars(&mut people, &state.book_server);
    Ok(json!({ "ok": true, "id": id, "person": detail, "people": people }))
}

pub fn remove_item(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少条目 id"))?;
    let db = state.rss_db.lock();
    let conn = db.conn();
    ensure_seeded(conn)?;
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT person_id, curation_source FROM luminary_items WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((person_id, source)) = row else {
        return Err(anyhow!("未找到该条目"));
    };
    if source == "editorial" {
        conn.execute(
            "UPDATE luminary_items SET hidden = 1 WHERE id = ?1",
            params![id],
        )?;
    } else {
        conn.execute("DELETE FROM luminary_items WHERE id = ?1", params![id])?;
    }
    let mut detail = read_detail(conn, &person_id)?;
    hydrate_detail_thumbnails(&mut detail, &state.book_server);
    let mut people = read_summaries(conn)?;
    hydrate_summaries_avatars(&mut people, &state.book_server);
    Ok(json!({ "ok": true, "person": detail, "people": people }))
}

pub async fn sync_cloud(state: &SipState) -> Result<Value> {
    let env_override = std::env::var("SIP_LUMINARIES_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let rss_origin = clean_rss_origin(state);
    let (prev_etag, prev_index_etag) = {
        let db = state.rss_db.lock();
        ensure_seeded(db.conn())?;
        (
            get_meta(db.conn(), "cloud_etag"),
            get_meta(db.conn(), "cloud_index_etag"),
        )
    };

    let client = http_client::client();

    // Try incremental index.json + people/{qid}.json when no explicit catalog URL override is set
    if env_override.is_none() {
        let index_url = format!("{rss_origin}/api/luminaries/index.json");
        let mut idx_req = client
            .get(&index_url)
            .timeout(std::time::Duration::from_secs(5));
        if let Some(etag) = prev_index_etag.filter(|s| !s.is_empty()) {
            idx_req = idx_req.header("If-None-Match", etag);
        }
        if let Ok(resp) = idx_req.send().await {
            if resp.status() == reqwest::StatusCode::NOT_MODIFIED {
                let db = state.rss_db.lock();
                let _ = set_meta(db.conn(), "cloud_synced_at", &now_ms().to_string());
                let mut people = read_summaries(db.conn())?;
                hydrate_summaries_avatars(&mut people, &state.book_server);
                return Ok(json!({ "synced": true, "unchanged": true, "people": people }));
            }
            if resp.status().is_success() {
                let new_etag = resp
                    .headers()
                    .get("etag")
                    .and_then(|v| v.to_str().ok())
                    .map(String::from);
                if let Ok(body) = resp.text().await {
                    if let Ok(idx_val) = serde_json::from_str::<Value>(&body) {
                        let entries_opt = idx_val
                            .get("people")
                            .and_then(Value::as_array)
                            .or_else(|| idx_val.as_array());
                        if let Some(entries) = entries_opt {
                            let idx_version = idx_val
                                .get("version")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let to_fetch: Vec<(String, String)> = {
                                let db = state.rss_db.lock();
                                let conn = db.conn();
                                let _ = set_meta(conn, "cloud_index_v1", &body);
                                if let Some(ref tag) = new_etag {
                                    let _ = set_meta(conn, "cloud_index_etag", tag);
                                }
                                let mut pending = Vec::new();
                                for entry in entries {
                                    let qid = entry
                                        .get("qid")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .trim()
                                        .to_string();
                                    if !luminary_wikidata::is_valid_qid(&qid) {
                                        continue;
                                    }
                                    let ver = entry
                                        .get("version")
                                        .or_else(|| entry.get("sha"))
                                        .and_then(Value::as_str)
                                        .unwrap_or(&idx_version)
                                        .to_string();
                                    let row: Option<(String, String)> = conn
                                        .query_row(
                                            "SELECT origin, cloud_version FROM luminary_profiles WHERE qid = ?1 LIMIT 1",
                                            params![qid],
                                            |r| Ok((r.get(0)?, r.get(1)?)),
                                        )
                                        .optional()
                                        .ok()
                                        .flatten();
                                    let needs = match row {
                                        None => true,
                                        Some((origin, cur_ver)) => {
                                            origin == "custom" || (!ver.is_empty() && cur_ver != ver)
                                        }
                                    };
                                    if needs {
                                        pending.push((qid, ver));
                                    }
                                }
                                pending
                            };

                            let mut merged_people = 0usize;
                            for chunk in to_fetch.chunks(6) {
                                let mut set = tokio::task::JoinSet::new();
                                for (qid, ver) in chunk {
                                    let url = format!("{rss_origin}/api/luminaries/people/{qid}.json");
                                    let ver_c = ver.clone();
                                    let client_c = client.clone();
                                    set.spawn(async move {
                                        let resp = client_c
                                            .get(&url)
                                            .timeout(std::time::Duration::from_secs(5))
                                            .send()
                                            .await
                                            .ok()?;
                                        if !resp.status().is_success() {
                                            return None;
                                        }
                                        let val = resp.json::<Value>().await.ok()?;
                                        let p_val = val.get("person").unwrap_or(&val);
                                        let seed = serde_json::from_value::<LuminarySeedPerson>(p_val.clone()).ok()?;
                                        Some((seed, ver_c))
                                    });
                                }
                                let mut fetched = Vec::new();
                                while let Some(res) = set.join_next().await {
                                    if let Ok(Some(pair)) = res {
                                        fetched.push(pair);
                                    }
                                }
                                if !fetched.is_empty() {
                                    let db = state.rss_db.lock();
                                    for (seed, ver) in fetched {
                                        if merge_single_cloud_person(db.conn(), &seed, &ver, false).is_ok() {
                                            merged_people += 1;
                                        }
                                    }
                                }
                            }

                            let db = state.rss_db.lock();
                            let _ = set_meta(db.conn(), "cloud_synced_at", &now_ms().to_string());
                            if !idx_version.is_empty() {
                                let _ = set_meta(db.conn(), "cloud_version", &idx_version);
                            }
                            let mut people = read_summaries(db.conn())?;
                            hydrate_summaries_avatars(&mut people, &state.book_server);
                            return Ok(json!({
                                "synced": true,
                                "mergedPeople": merged_people,
                                "catalogVersion": idx_version,
                                "people": people,
                            }));
                        }
                    }
                }
            }
        }
    }

    let cloud_url = env_override
        .unwrap_or_else(|| format!("{rss_origin}/api/luminaries/catalog.json"));
    let _ = DEFAULT_CLOUD_URL;

    let mut req = client
        .get(&cloud_url)
        .timeout(std::time::Duration::from_secs(5));
    if let Some(etag) = prev_etag.filter(|s| !s.is_empty()) {
        req = req.header("If-None-Match", etag);
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(_) => {
            let db = state.rss_db.lock();
            let mut people = read_summaries(db.conn())?;
            hydrate_summaries_avatars(&mut people, &state.book_server);
            return Ok(json!({ "synced": false, "fallback": true, "people": people }));
        }
    };

    if resp.status() == reqwest::StatusCode::NOT_MODIFIED {
        let db = state.rss_db.lock();
        let _ = set_meta(db.conn(), "cloud_synced_at", &now_ms().to_string());
        let mut people = read_summaries(db.conn())?;
        hydrate_summaries_avatars(&mut people, &state.book_server);
        return Ok(json!({ "synced": true, "unchanged": true, "people": people }));
    }
    if !resp.status().is_success() {
        let db = state.rss_db.lock();
        let mut people = read_summaries(db.conn())?;
        hydrate_summaries_avatars(&mut people, &state.book_server);
        return Ok(json!({ "synced": false, "fallback": true, "people": people }));
    }

    let etag = resp
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let body = match resp.text().await {
        Ok(t) => t,
        Err(_) => {
            let db = state.rss_db.lock();
            let mut people = read_summaries(db.conn())?;
            hydrate_summaries_avatars(&mut people, &state.book_server);
            return Ok(json!({ "synced": false, "fallback": true, "people": people }));
        }
    };
    let catalog: LuminaryCatalogFile = match serde_json::from_str::<LuminaryCatalogFile>(&body) {
        Ok(c) if !c.people.is_empty() => c,
        _ => {
            let db = state.rss_db.lock();
            let mut people = read_summaries(db.conn())?;
            hydrate_summaries_avatars(&mut people, &state.book_server);
            return Ok(json!({ "synced": false, "fallback": true, "people": people }));
        }
    };

    let db = state.rss_db.lock();
    let conn = db.conn();
    let merged = merge_catalog_into_db(conn, &catalog, "cloud_version")?;
    let _ = set_meta(conn, "cloud_synced_at", &now_ms().to_string());
    if let Some(tag) = etag {
        let _ = set_meta(conn, "cloud_etag", &tag);
    }
    let mut people = read_summaries(conn)?;
    hydrate_summaries_avatars(&mut people, &state.book_server);
    Ok(json!({
        "synced": true,
        "mergedPeople": merged,
        "catalogVersion": catalog.version,
        "people": people,
    }))
}

// ── V2: Live Feed (FxEmbed + X Cookie + Blog RSS + Bluesky Top Mentions) ─────

fn extract_x_handle(sources: &[LuminaryOfficialSource]) -> Option<String> {
    for src in sources {
        if src.platform.eq_ignore_ascii_case("x")
            || src.url.contains("x.com/")
            || src.url.contains("twitter.com/")
        {
            let clean = src.url.trim().trim_end_matches('/');
            if let Some(last) = clean.rsplit('/').next() {
                let h = last.trim_start_matches('@').split('?').next().unwrap_or("");
                if !h.is_empty() && !h.eq_ignore_ascii_case("x.com") && !h.eq_ignore_ascii_case("twitter.com") {
                    return Some(h.to_string());
                }
            }
        }
    }
    None
}

fn parse_fxtwitter_profile(v: &Value, handle: &str) -> Option<Value> {
    let user = v.get("user")?;
    let screen_name = user.get("screen_name").and_then(Value::as_str).unwrap_or(handle);
    Some(json!({
        "handle": screen_name,
        "name": user.get("name").and_then(Value::as_str).unwrap_or(screen_name),
        "bio": user.get("description").and_then(Value::as_str).unwrap_or(""),
        "followers": user.get("followers").and_then(Value::as_i64).unwrap_or(0),
        "tweets": user.get("tweets").and_then(Value::as_i64).unwrap_or(0),
        "avatarUrl": user.get("avatar_url").and_then(Value::as_str),
        "url": user.get("url").and_then(Value::as_str).unwrap_or(&format!("https://x.com/{screen_name}")),
    }))
}

fn parse_bsky_posts(v: &Value) -> Vec<Value> {
    let Some(arr) = v.get("posts").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut items: Vec<(i64, Value)> = Vec::new();
    for post in arr {
        let uri = post.get("uri").and_then(Value::as_str).unwrap_or("");
        let author = post.get("author").unwrap_or(&Value::Null);
        let handle = author.get("handle").and_then(Value::as_str).unwrap_or("");
        let display_name = author
            .get("displayName")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(handle);
        let avatar = author.get("avatar").and_then(Value::as_str);
        let record = post.get("record").unwrap_or(&Value::Null);
        let text = record.get("text").and_then(Value::as_str).unwrap_or("").trim();
        if text.is_empty() {
            continue;
        }
        let created_at = record.get("createdAt").and_then(Value::as_str).unwrap_or("");
        let likes = post.get("likeCount").and_then(Value::as_i64).unwrap_or(0);
        let reposts = post.get("repostCount").and_then(Value::as_i64).unwrap_or(0);
        let url = uri
            .rsplit('/')
            .next()
            .filter(|r| !r.is_empty() && !handle.is_empty())
            .map(|rkey| format!("https://bsky.app/profile/{handle}/post/{rkey}"))
            .unwrap_or_default();
        items.push((
            likes,
            json!({
                "text": text.chars().take(280).collect::<String>(),
                "authorName": display_name,
                "authorHandle": handle,
                "avatarUrl": avatar,
                "url": url,
                "likes": likes,
                "reposts": reposts,
                "createdAt": created_at,
            }),
        ));
    }
    items.sort_by(|a, b| b.0.cmp(&a.0));
    items.into_iter().take(4).map(|(_, v)| v).collect()
}

pub async fn live_feed(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少人物 id"))?;
    let force = payload.get("force").and_then(Value::as_bool).unwrap_or(false);
    let cache_key = format!("live:v4:{id}");
    let now = now_ms();

    let (detail, cached) = {
        let db = state.rss_db.lock();
        ensure_seeded(db.conn())?;
        let d = read_detail(db.conn(), id)?;
        let c = if !force {
            get_meta(db.conn(), &cache_key).and_then(|s| serde_json::from_str::<Value>(&s).ok())
        } else {
            None
        };
        (d, c)
    };
    if let Some(val) = cached {
        let ts = val.get("fetchedAt").and_then(Value::as_i64).unwrap_or(0);
        if now - ts < 15 * 60 * 1000 {
            return Ok(val);
        }
    }

    let x_handle = extract_x_handle(&detail.official_sources);
    let rss_source = detail
        .official_sources
        .iter()
        .find(|s| s.platform.eq_ignore_ascii_case("rss") || s.url.ends_with(".rss") || s.url.ends_with(".xml") || s.url.ends_with(".atom"))
        .cloned();
    let bsky_query = if !detail.name_en.trim().is_empty() {
        detail.name_en.trim().to_string()
    } else {
        detail.name.trim().to_string()
    };
    let x_signed_in = x_client::has_x_cookie_configured(state);
    let client = http_client::client();

    let fx_fut = async {
        let Some(ref h) = x_handle else { return None };
        let url = format!("https://api.fxtwitter.com/{}", urlencoding::encode(h));
        let resp = client
            .get(&url)
            .header("User-Agent", "SipReader/1.0")
            .timeout(std::time::Duration::from_secs(6))
            .send()
            .await
            .ok()?;
        let body: Value = resp.json().await.ok()?;
        parse_fxtwitter_profile(&body, h)
    };

    let x_posts_fut = async {
        let Some(ref h) = x_handle else { return Vec::new() };
        if !x_signed_in {
            return Vec::new();
        }
        let feed_id = format!("luminary-x-{id}");
        match tokio::time::timeout(
            std::time::Duration::from_secs(8),
            x_client::fetch_x_user_via_cookie(state, &feed_id, h, false),
        )
        .await
        {
            Ok(Ok((_name, _avatar, articles))) => articles
                .into_iter()
                .take(4)
                .map(|a| {
                    json!({
                        "id": a.id,
                        "text": a.summary.chars().take(420).collect::<String>(),
                        "title": a.title,
                        "url": a.link,
                        "publishedAt": a.published_ts,
                    })
                })
                .collect(),
            _ => Vec::new(),
        }
    };

    let blog_fut = async {
        let Some(src) = rss_source else { return Vec::new() };
        let resp = match client
            .get(&src.url)
            .header("User-Agent", "SipReader/1.0")
            .timeout(std::time::Duration::from_secs(7))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            _ => return Vec::new(),
        };
        let Ok(xml) = resp.text().await else { return Vec::new() };
        let feed_id = format!("luminary-rss-{id}");
        match rss_api::parse_feed_xml(&feed_id, &src.url, &src.label, &xml) {
            Ok((_title, _site, articles)) => articles
                .into_iter()
                .take(8)
                .map(|a| {
                    json!({
                        "title": a.title,
                        "url": a.link,
                        "summary": a.summary.chars().take(240).collect::<String>(),
                        "publishedAt": a.published_ts,
                        "sourceName": src.label,
                    })
                })
                .collect(),
            Err(_) => Vec::new(),
        }
    };

    let bsky_fut = async {
        let url = format!(
            "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?q={}&sort=top&limit=10",
            urlencoding::encode(&bsky_query)
        );
        let resp = match client
            .get(&url)
            .header("User-Agent", "Mozilla/5.0")
            .header("Accept", "application/json")
            .timeout(std::time::Duration::from_secs(6))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            _ => return Vec::new(),
        };
        let Ok(body) = resp.json::<Value>().await else { return Vec::new() };
        parse_bsky_posts(&body)
    };

    let (mut x_profile, mut x_posts, mut blog_posts, mut bluesky_posts) =
        tokio::join!(fx_fut, x_posts_fut, blog_fut, bsky_fut);

    // Full bilingual batch translation (configured AI model first, Google Translate fallback)
    #[derive(Clone, Copy)]
    enum FeedSlot {
        XBio,
        XPost(usize),
        BlogTitle(usize),
        BlogSummary(usize),
        Bsky(usize),
    }
    let mut slots: Vec<FeedSlot> = Vec::new();
    let mut batch: Vec<String> = Vec::new();

    if let Some(ref xp) = x_profile {
        if let Some(bio) = xp.get("bio").and_then(Value::as_str).filter(|s| needs_zh_translation(s)) {
            slots.push(FeedSlot::XBio);
            batch.push(bio.to_string());
        }
    }
    for (i, p) in x_posts.iter().enumerate() {
        let txt = p.get("text").and_then(Value::as_str).unwrap_or("");
        if needs_zh_translation(txt) {
            slots.push(FeedSlot::XPost(i));
            batch.push(txt.to_string());
        }
    }
    for (i, b) in blog_posts.iter().enumerate() {
        let title = b.get("title").and_then(Value::as_str).unwrap_or("");
        if needs_zh_translation(title) {
            slots.push(FeedSlot::BlogTitle(i));
            batch.push(title.to_string());
        }
        let summary = b.get("summary").and_then(Value::as_str).unwrap_or("");
        if needs_zh_translation(summary) {
            slots.push(FeedSlot::BlogSummary(i));
            batch.push(summary.to_string());
        }
    }
    for (i, b) in bluesky_posts.iter().enumerate() {
        let txt = b.get("text").and_then(Value::as_str).unwrap_or("");
        if needs_zh_translation(txt) {
            slots.push(FeedSlot::Bsky(i));
            batch.push(txt.to_string());
        }
    }

    let mut translation_engine = String::new();
    if !batch.is_empty() {
        if let Ok((translated, raw_engine)) = tokio::time::timeout(
            std::time::Duration::from_secs(25),
            crate::walk_translation::translate_lines_batch(
                state,
                &detail.name,
                &detail.name_en,
                &batch,
                force,
            ),
        )
        .await
        {
            translation_engine = match raw_engine.as_str() {
                "model" => "ai".to_string(),
                "free" => "google".to_string(),
                other => other.to_string(),
            };
            for (slot, maybe_zh) in slots.into_iter().zip(translated.into_iter()) {
                let Some(zh) = maybe_zh.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
                    continue;
                };
                match slot {
                    FeedSlot::XBio => {
                        if let Some(obj) = x_profile.as_mut().and_then(Value::as_object_mut) {
                            obj.insert("bioZh".to_string(), json!(zh));
                        }
                    }
                    FeedSlot::XPost(i) => {
                        if let Some(obj) = x_posts.get_mut(i).and_then(Value::as_object_mut) {
                            obj.insert("textZh".to_string(), json!(zh));
                        }
                    }
                    FeedSlot::BlogTitle(i) => {
                        if let Some(obj) = blog_posts.get_mut(i).and_then(Value::as_object_mut) {
                            obj.insert("titleZh".to_string(), json!(zh));
                        }
                    }
                    FeedSlot::BlogSummary(i) => {
                        if let Some(obj) = blog_posts.get_mut(i).and_then(Value::as_object_mut) {
                            obj.insert("summaryZh".to_string(), json!(zh));
                        }
                    }
                    FeedSlot::Bsky(i) => {
                        if let Some(obj) = bluesky_posts.get_mut(i).and_then(Value::as_object_mut) {
                            obj.insert("textZh".to_string(), json!(zh));
                        }
                    }
                }
            }
        }
    }

    let out = json!({
        "personId": id,
        "fetchedAt": now,
        "xSignedIn": x_signed_in,
        "xHandle": x_handle,
        "xProfile": x_profile,
        "xPosts": x_posts,
        "blogPosts": blog_posts,
        "blueskyPosts": bluesky_posts,
        "translationEngine": (!translation_engine.is_empty()).then_some(translation_engine),
    });

    {
        let db = state.rss_db.lock();
        let _ = set_meta(db.conn(), &cache_key, &out.to_string());
    }
    Ok(out)
}

// ── V2: Books Enrichment (Douban + OpenLibrary + Google Books) ───────────────

pub async fn books(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少人物 id"))?;
    let force = payload.get("force").and_then(Value::as_bool).unwrap_or(false);
    let cache_key = format!("books:v4:{id}");
    let now = now_ms();

    let (detail, cached) = {
        let db = state.rss_db.lock();
        ensure_seeded(db.conn())?;
        let d = read_detail(db.conn(), id)?;
        let c = if !force {
            get_meta(db.conn(), &cache_key).and_then(|s| serde_json::from_str::<Value>(&s).ok())
        } else {
            None
        };
        (d, c)
    };
    if let Some(mut val) = cached {
        let ts = val.get("fetchedAt").and_then(Value::as_i64).unwrap_or(0);
        if now - ts < 24 * 60 * 60 * 1000 {
            hydrate_books_json_covers(&mut val, &state.book_server);
            return Ok(val);
        }
    }

    let mut enriched: Vec<LuminaryBook> = Vec::new();

    for mut b in detail.books.clone() {
        // Keep raw upstream URLs in SQLite cache so port/token changes across restarts never break covers.
        if let Some(existing_cov) = b.cover_url.as_deref().map(str::trim) {
            if existing_cov.is_empty() {
                b.cover_url = None;
            }
        }
        let q = if !b.search_query.trim().is_empty() {
            b.search_query.clone()
        } else {
            b.title.clone()
        };
        if b.cover_url.as_deref().unwrap_or("").is_empty() || b.rating.is_none() {
            if let Ok(res) = tokio::time::timeout(
                std::time::Duration::from_secs(7),
                book_meta::search_book_metadata(&q, None),
            )
            .await
            .unwrap_or(Ok(json!({})))
            {
                if let Some(cands) = res.get("candidates").and_then(Value::as_array) {
                    if let Some(best) = cands
                        .iter()
                        .find(|c| {
                            let cov = c["coverUrl"].as_str().unwrap_or("");
                            let t = c["title"].as_str().unwrap_or("");
                            !cov.is_empty()
                                && (book_matches_person(&detail, t, c["author"].as_str().unwrap_or(""))
                                    || normalize_book_title_key(t) == normalize_book_title_key(&b.title)
                                    || b.title_zh
                                        .as_deref()
                                        .is_some_and(|tz| normalize_book_title_key(t) == normalize_book_title_key(tz)))
                        })
                        .or_else(|| cands.iter().find(|c| {
                            let t = c["title"].as_str().unwrap_or("");
                            normalize_book_title_key(t) == normalize_book_title_key(&b.title)
                        }))
                    {
                        if b.cover_url.as_deref().unwrap_or("").is_empty() {
                            let cov = best["coverUrl"].as_str().unwrap_or("").trim();
                            if !cov.is_empty() {
                                b.cover_url = Some(cov.to_string());
                            }
                        }
                        if b.rating.is_none() {
                            let r = best["rating"].as_f64().unwrap_or(0.0);
                            if r > 0.0 {
                                b.rating = Some(r);
                            }
                        }
                        if b.blurb.trim().is_empty() {
                            let desc = best["description"].as_str().unwrap_or("").trim();
                            if !desc.is_empty() {
                                b.blurb = desc.chars().take(160).collect();
                            }
                        }
                        if b.source.is_none() {
                            b.source = best["sourceLabel"].as_str().map(String::from);
                        }
                        if b.detail_url.is_none() {
                            b.detail_url = best["detailUrl"].as_str().filter(|s| !s.is_empty()).map(String::from);
                        }
                    }
                }
            }
        }
        enriched.push(b);
    }

    // Discover strictly relevant books via Douban + OpenLibrary + Google Books
    let zh_q = detail.name.trim().to_string();
    let en_q = detail.name_en.trim().to_string();
    let (res_zh, res_en) = tokio::join!(
        async {
            if zh_q.is_empty() {
                return None;
            }
            tokio::time::timeout(
                std::time::Duration::from_secs(8),
                book_meta::search_book_metadata(&zh_q, None),
            )
            .await
            .ok()
            .and_then(Result::ok)
        },
        async {
            if en_q.is_empty() || en_q.eq_ignore_ascii_case(&zh_q) {
                return None;
            }
            tokio::time::timeout(
                std::time::Duration::from_secs(8),
                book_meta::search_book_metadata(&en_q, None),
            )
            .await
            .ok()
            .and_then(Result::ok)
        }
    );

    let mut discovered_cands: Vec<Value> = Vec::new();
    for res in [res_zh, res_en].into_iter().flatten() {
        if let Some(arr) = res.get("candidates").and_then(Value::as_array) {
            discovered_cands.extend(arr.iter().cloned());
        }
    }

    for c in discovered_cands {
        if enriched.len() >= 12 {
            break;
        }
        let title = c["title"].as_str().unwrap_or("").trim();
        let author = c["author"].as_str().unwrap_or("").trim();
        if title.is_empty() {
            continue;
        }
        if !book_matches_person(&detail, title, author) {
            continue;
        }
        let year = c["year"]
            .as_str()
            .and_then(|y| y.chars().take(4).collect::<String>().parse::<i64>().ok());
        if is_duplicate_book(&enriched, title, author, year) {
            continue;
        }
        let cov = c["coverUrl"].as_str().unwrap_or("");
        let desc = c["description"].as_str().unwrap_or("").trim();
        let rating = c["rating"].as_f64().filter(|r| *r > 0.0);
        enriched.push(LuminaryBook {
            title: title.to_string(),
            title_zh: None,
            author: author.to_string(),
            year,
            relation: "discovered".to_string(),
            blurb: desc.chars().take(140).collect(),
            cover_url: (!cov.trim().is_empty()).then(|| cov.trim().to_string()),
            rating,
            search_query: title.to_string(),
            source: c["sourceLabel"].as_str().map(String::from),
            detail_url: c["detailUrl"].as_str().filter(|s| !s.is_empty()).map(String::from),
        });
    }

    enriched.sort_by(|a, b| {
        let rank = |r: &str| match r {
            "authored" => 0u8,
            "about" => 1u8,
            _ => 2u8,
        };
        rank(&a.relation)
            .cmp(&rank(&b.relation))
            .then_with(|| {
                let a_cov = !a.cover_url.as_deref().unwrap_or("").is_empty();
                let b_cov = !b.cover_url.as_deref().unwrap_or("").is_empty();
                b_cov.cmp(&a_cov)
            })
            .then_with(|| b.rating.unwrap_or(0.0).total_cmp(&a.rating.unwrap_or(0.0)))
    });

    let mut out = json!({
        "personId": id,
        "fetchedAt": now,
        "books": enriched,
    });
    {
        let db = state.rss_db.lock();
        let _ = set_meta(db.conn(), &cache_key, &out.to_string());
    }
    hydrate_books_json_covers(&mut out, &state.book_server);
    Ok(out)
}

// ── V2: AI-Beautified Wikipedia Dossier Generation ───────────────────────────

fn strip_json_fence(raw: &str) -> &str {
    let t = raw.trim();
    if let Some(rest) = t.strip_prefix("```json").or_else(|| t.strip_prefix("```")) {
        return rest.trim().strip_suffix("```").unwrap_or(rest).trim();
    }
    t
}

pub async fn generate_wiki(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少人物 id"))?;
    let refresh_items = payload
        .get("refreshItems")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut detail = {
        let db = state.rss_db.lock();
        ensure_seeded(db.conn())?;
        read_detail(db.conn(), id)?
    };
    let initial_item_count = detail.items.len();
    let had_name_en = !detail.name_en.trim().is_empty();
    let mut enriched_from_wikidata = false;
    let mut newly_discovered_name_en = false;
    let mut validated_books_count = 0usize;
    let mut verified_new_books: Vec<LuminaryBook> = Vec::new();
    let now = now_ms();

    // Upgrade legacy/incomplete public profiles from Wikidata
    if !detail.local_only
        && (detail.qid.as_deref().unwrap_or("").is_empty()
            || detail.avatar_url.as_deref().unwrap_or("").is_empty()
            || detail.name_en.trim().is_empty())
    {
        if let Some(cand) = luminary_wikidata::resolve_best_single_entity(
            &detail.name,
            &detail.name_en,
            detail.qid.as_deref(),
            false,
        )
        .await
        {
            enriched_from_wikidata = true;
            if detail.qid.as_deref().unwrap_or("").is_empty()
                && luminary_wikidata::is_valid_qid(&cand.qid)
            {
                detail.qid = Some(cand.qid.clone());
            }
            if detail.name_en.trim().is_empty() && !cand.name_en.is_empty() {
                detail.name_en = cand.name_en.clone();
                if !had_name_en {
                    newly_discovered_name_en = true;
                }
            }
            for a in cand.aliases {
                if !detail.aliases.iter().any(|x| x.eq_ignore_ascii_case(&a)) {
                    detail.aliases.push(a);
                }
            }
            detail.status = cand.status.clone();
            if detail.domain.trim().is_empty() || detail.domain == "builders-thinkers" {
                detail.domain = cand.domain.clone();
            }
            if detail.avatar_url.as_deref().unwrap_or("").is_empty() {
                detail.avatar_url = cand.avatar_url.clone();
            }
            for src in cand.official_sources {
                if !detail
                    .official_sources
                    .iter()
                    .any(|s| s.url.eq_ignore_ascii_case(&src.url))
                {
                    detail.official_sources.push(src);
                }
            }
            if (detail.bio.trim().is_empty() || detail.bio.contains("由你创建的人物档案"))
                && !cand.description.is_empty()
            {
                detail.bio = cand.description.clone();
            }
        }
    }

    let wiki_bundle = if detail.local_only {
        None
    } else {
        luminary_wikidata::fetch_wikipedia_dossier_bundle(
            &detail.name,
            &detail.name_en,
            detail.qid.as_deref(),
        )
        .await
    };

    let mut allowed_images: HashSet<String> = HashSet::new();
    if let Some(ref existing_dos) = detail.dossier {
        for ch in &existing_dos.feature_chapters {
            if let Some(ref u) = ch.image_url {
                let t = u.trim();
                if !t.is_empty() {
                    allowed_images.insert(t.to_string());
                }
            }
        }
    }
    let mut wiki_image_list: Vec<String> = Vec::new();
    if let Some(ref bundle) = wiki_bundle {
        if let Some(ref lead) = bundle.lead_image {
            allowed_images.insert(lead.trim().to_string());
            if !wiki_image_list.contains(lead) {
                wiki_image_list.push(lead.clone());
            }
        }
        for img in &bundle.gallery_images {
            allowed_images.insert(img.trim().to_string());
            if !wiki_image_list.contains(img) {
                wiki_image_list.push(img.clone());
            }
        }
        if detail.avatar_url.as_deref().unwrap_or("").is_empty() {
            detail.avatar_url = bundle.lead_image.clone();
        }
    }

    let source_text = wiki_bundle
        .as_ref()
        .map(|b| b.extract.clone())
        .unwrap_or_else(|| {
            format!(
                "{}（{}）。{}。{}",
                detail.name, detail.name_en, detail.tagline, detail.bio
            )
        });
    let wiki_url = wiki_bundle.as_ref().map(|b| b.url.clone());

    let mut dossier = detail.dossier.clone().unwrap_or_default();
    let resolved = settings::resolve_chat_provider(&state.subcast, None, None)
        .ok()
        .filter(settings::provider_ready);

    let mut enrichment_level = detail.enrichment_level.clone();
    if let Some(prov) = resolved {
        let images_hint = if wiki_image_list.is_empty() {
            "无（所有 imageUrl 必须为 null）".to_string()
        } else {
            wiki_image_list.join("\n")
        };
        let system = "你是《经济学人》和《纽约客》水准的中文人物特写编辑。严格基于用户提供的维基百科正文与 Wikidata 事实输出合法 JSON，不要输出任何解释或 markdown 代码围栏。\n禁用空洞 AI 套话（如：传奇一生、颠覆性、深刻影响、赋能、划时代、无可比拟）。语言克制、具体、有事实密度，并包含一章平衡讨论其争议、张力或时代局限。\nJSON 结构：\n{\n  \"metrics\": [{\"label\":\"4字内\",\"value\":\"10字内\"}],\n  \"summary\": [\"中文导读段1\", \"中文导读段2\"],\n  \"mentalModels\": [{\"title\":\"核心思维标题\",\"desc\":\"一句具体解释\"}],\n  \"mermaidTitle\": \"图解标题\",\n  \"mermaidCode\": \"flowchart LR\\n  A[\\\"节点1\\\"] --> B[\\\"节点2\\\"]\",\n  \"featureLead\": \"一句克制有力的人物导语\",\n  \"featureChapters\": [{\"heading\":\"章节标题\",\"paragraphs\":[\"段落\"],\"pullQuote\":\"可为null\",\"imageUrl\":\"必须严格来自提供的图片列表或null\",\"imageCaption\":\"图注或null\"}],\n  \"recommendedBooks\": [{\"title\":\"书名\",\"author\":\"作者\",\"year\":2020,\"relation\":\"authored或about\",\"blurb\":\"一句具体说明\"}]\n}\n要求：\n- metrics 恰好 4 项，summary 2-3 段，mentalModels 3-4 项，featureChapters 3-4 章。\n- mermaidCode 使用 flowchart LR，节点标签用双引号包裹、不超过 14 字、共 5-7 个节点，禁止 HTML 标签。\n- imageUrl 只能逐字使用给定图片列表中的 URL 或为 null，严禁编造。\n- recommendedBooks 最多 6 本真实出版书籍，不确定的不要写。";
        let user_msg = format!(
            "人物：{} ({})\n状态：{}\n定位：{}\n可用 Wikimedia 图片列表：\n{}\n资料正文：\n{}",
            detail.name,
            detail.name_en,
            detail.status,
            detail.tagline,
            images_hint,
            source_text.chars().take(7500).collect::<String>()
        );
        let req_id = format!("luminary-wiki-{id}-{now}");
        let sink = state.stream_sink(None);
        if let Ok(raw) = tokio::time::timeout(
            std::time::Duration::from_secs(40),
            ops::llm_chat(
                &state.subcast,
                &req_id,
                &prov.provider,
                system,
                &[llm::Message {
                    role: "user".to_string(),
                    content: user_msg,
                }],
                Some(2400),
                None,
                None,
                &sink,
            ),
        )
        .await
        .unwrap_or_else(|_| Err(anyhow!("timeout")))
        {
            if let Ok(parsed) = serde_json::from_str::<Value>(strip_json_fence(&raw)) {
                if let Ok(metrics) =
                    serde_json::from_value::<Vec<LuminaryMetric>>(parsed["metrics"].clone())
                {
                    if !metrics.is_empty() {
                        dossier.metrics = metrics;
                    }
                }
                if let Ok(summary) =
                    serde_json::from_value::<Vec<String>>(parsed["summary"].clone())
                {
                    if !summary.is_empty() {
                        dossier.summary = summary;
                    }
                }
                if let Ok(models) = serde_json::from_value::<Vec<LuminaryMentalModel>>(
                    parsed["mentalModels"].clone(),
                ) {
                    if !models.is_empty() {
                        dossier.mental_models = models;
                    }
                }
                if let Some(mt) = parsed["mermaidTitle"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                {
                    dossier.mermaid_title = mt.trim().to_string();
                }
                if let Some(mc) = parsed["mermaidCode"]
                    .as_str()
                    .filter(|s| s.contains("flowchart"))
                {
                    dossier.mermaid_code = mc.trim().to_string();
                }
                if let Some(lead) = parsed["featureLead"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    dossier.feature_lead = Some(lead.to_string());
                }
                if let Ok(chapters) = serde_json::from_value::<Vec<LuminaryFeatureChapter>>(
                    parsed["featureChapters"].clone(),
                ) {
                    if !chapters.is_empty() {
                        dossier.feature_chapters = chapters;
                    }
                }
                sanitize_dossier_image_urls(&mut dossier, &allowed_images);
                dossier.ai_generated = true;
                enrichment_level = "ai".to_string();

                // Verify recommendedBooks concurrently against real book metadata APIs
                if let Some(rec_arr) = parsed.get("recommendedBooks").and_then(Value::as_array) {
                    let mut set = tokio::task::JoinSet::new();
                    for item in rec_arr.iter().take(6) {
                        let title = item["title"].as_str().unwrap_or("").trim().to_string();
                        if title.is_empty() {
                            continue;
                        }
                        let author = item["author"].as_str().unwrap_or("").trim().to_string();
                        let blurb = item["blurb"].as_str().unwrap_or("").trim().to_string();
                        let relation = if item["relation"].as_str() == Some("authored") {
                            "authored".to_string()
                        } else {
                            "about".to_string()
                        };
                        let year_hint = item["year"].as_i64();
                        let detail_snap = detail.clone();
                        set.spawn(async move {
                            let res = tokio::time::timeout(
                                std::time::Duration::from_secs(7),
                                book_meta::search_book_metadata(&title, None),
                            )
                            .await
                            .ok()?
                            .ok()?;
                            let cands = res.get("candidates").and_then(Value::as_array)?;
                            let title_key = normalize_book_title_key(&title);
                            let best = cands.iter().find(|c| {
                                let ct = c["title"].as_str().unwrap_or("");
                                let ca = c["author"].as_str().unwrap_or("");
                                !ct.trim().is_empty()
                                    && (book_matches_person(&detail_snap, ct, ca)
                                        || (!title_key.is_empty()
                                            && normalize_book_title_key(ct) == title_key))
                            })?;
                            let real_title = best["title"].as_str().unwrap_or("").trim();
                            let real_author = best["author"].as_str().unwrap_or(&author).trim();
                            if !book_matches_person(&detail_snap, real_title, real_author)
                                && !book_matches_person(&detail_snap, &title, real_author)
                            {
                                return None;
                            }
                            let real_year = best["year"]
                                .as_str()
                                .and_then(|y| y.chars().take(4).collect::<String>().parse::<i64>().ok())
                                .or(year_hint);
                            let cov = best["coverUrl"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(String::from);
                            let rating = best["rating"].as_f64().filter(|r| *r > 0.0);
                            Some(LuminaryBook {
                                title: real_title.to_string(),
                                title_zh: None,
                                author: real_author.to_string(),
                                year: real_year,
                                relation,
                                blurb: if blurb.is_empty() {
                                    best["description"]
                                        .as_str()
                                        .unwrap_or("")
                                        .chars()
                                        .take(140)
                                        .collect()
                                } else {
                                    blurb
                                },
                                cover_url: cov,
                                rating,
                                search_query: real_title.to_string(),
                                source: best["sourceLabel"].as_str().map(String::from),
                                detail_url: best["detailUrl"]
                                    .as_str()
                                    .filter(|s| !s.is_empty())
                                    .map(String::from),
                            })
                        });
                    }
                    while let Some(res) = set.join_next().await {
                        if let Ok(Some(book)) = res {
                            verified_new_books.push(book);
                        }
                    }
                }
            }
        }
    } else if let Some(ref bundle) = wiki_bundle {
        dossier = luminary_wikidata::build_baseline_dossier_from_wiki(bundle, &detail.name, now);
        enrichment_level = "wiki".to_string();
    }

    if let Some(u) = wiki_url {
        dossier.source_url = Some(u);
    }
    dossier.updated_at = now;

    // Persist upgraded profile, dossier, and verified books
    {
        let db = state.rss_db.lock();
        let conn = db.conn();
        let raw_profile: String = conn
            .query_row(
                "SELECT profile_json FROM luminary_profiles WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "{}".into());
        let mut profile_val: Value = serde_json::from_str(&raw_profile).unwrap_or_else(|_| json!({}));

        let mut merged_books = detail.books.clone();
        for b in verified_new_books {
            if !is_duplicate_book(&merged_books, &b.title, &b.author, b.year) {
                merged_books.push(b);
                validated_books_count += 1;
            }
        }

        if let Some(obj) = profile_val.as_object_mut() {
            obj.insert(
                "dossier".to_string(),
                serde_json::to_value(&dossier).unwrap_or(Value::Null),
            );
            obj.insert(
                "enrichmentLevel".to_string(),
                Value::String(enrichment_level.clone()),
            );
            if let Some(ref av) = detail.avatar_url {
                obj.insert("avatarUrl".to_string(), Value::String(av.clone()));
            }
            if !detail.bio.is_empty() {
                obj.insert("bio".to_string(), Value::String(detail.bio.clone()));
            }
            if !detail.official_sources.is_empty() {
                obj.insert(
                    "officialSources".to_string(),
                    serde_json::to_value(&detail.official_sources).unwrap_or(json!([])),
                );
            }
            if validated_books_count > 0 {
                obj.insert(
                    "books".to_string(),
                    serde_json::to_value(&merged_books).unwrap_or(json!([])),
                );
            }
        }
        conn.execute(
            "UPDATE luminary_profiles SET
                name_en = ?2,
                aliases_json = ?3,
                domain = ?4,
                status = ?5,
                qid = ?6,
                profile_json = ?7,
                updated_at = ?8
             WHERE id = ?1",
            params![
                id,
                detail.name_en,
                serde_json::to_string(&detail.aliases).unwrap_or_else(|_| "[]".into()),
                detail.domain,
                detail.status,
                detail.qid.as_deref().unwrap_or(""),
                profile_val.to_string(),
                now,
            ],
        )?;
        if validated_books_count > 0 {
            let _ = conn.execute(
                "DELETE FROM luminary_meta WHERE key = ?1",
                params![format!("books:v4:{id}")],
            );
        }
    }

    let added_items = if refresh_items
        || (!detail.local_only && (initial_item_count < 4 || newly_discovered_name_en))
    {
        discover_items_for_person(state, id)
            .await
            .map(|(n, _)| n)
            .unwrap_or(0)
    } else {
        0
    };

    let db = state.rss_db.lock();
    let mut updated_detail = read_detail(db.conn(), id)?;
    hydrate_detail_thumbnails(&mut updated_detail, &state.book_server);
    let mut people = read_summaries(db.conn())?;
    hydrate_summaries_avatars(&mut people, &state.book_server);
    Ok(json!({
        "ok": true,
        "aiGenerated": dossier.ai_generated,
        "enrichedFromWikidata": enriched_from_wikidata,
        "addedItems": added_items,
        "validatedBooks": validated_books_count,
        "person": updated_detail,
        "people": people,
    }))
}

pub fn local_mentions(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("缺少人物 id"))?;

    let terms: Vec<String> = {
        let db = state.rss_db.lock();
        ensure_seeded(db.conn())?;
        let d = read_detail(db.conn(), id)?;
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for raw in std::iter::once(d.name.as_str())
            .chain(std::iter::once(d.name_en.as_str()))
            .chain(d.aliases.iter().map(String::as_str))
        {
            let t = raw.trim();
            if t.chars().count() < 2 {
                continue;
            }
            let key = t.to_ascii_lowercase();
            if seen.insert(key) {
                out.push(t.to_string());
                if out.len() >= 8 {
                    break;
                }
            }
        }
        out
    };

    if terms.is_empty() {
        return Ok(json!({
            "personId": id,
            "articles": [],
            "books": [],
        }));
    }

    let patterns: Vec<String> = terms.iter().map(|t| format!("%{t}%")).collect();

    // Query RSS articles matching any alias
    let (articles, book_hl_counts, hl_book_ids) = {
        let db = state.rss_read();
        let conn = db.conn();
        let where_clause = (1..=patterns.len())
            .map(|i| {
                format!(
                    "(a.title LIKE ?{i} OR COALESCE(a.title_zh, '') LIKE ?{i} OR a.summary LIKE ?{i})"
                )
            })
            .collect::<Vec<_>>()
            .join(" OR ");
        let sql = format!(
            "SELECT a.id, a.title, a.title_zh, a.source_name, a.link, a.published_ts,
                    (rs.article_id IS NOT NULL) AS is_read,
                    (bm.article_id IS NOT NULL) AS is_starred
             FROM articles a
             LEFT JOIN read_state rs ON rs.article_id = a.id
             LEFT JOIN bookmarks bm ON bm.article_id = a.id
             WHERE {where_clause}
             ORDER BY a.published_ts DESC
             LIMIT 6"
        );
        let mut arts = Vec::new();
        if let Ok(mut stmt) = conn.prepare(&sql) {
            let params_iter = rusqlite::params_from_iter(patterns.iter());
            if let Ok(rows) = stmt.query_map(params_iter, |r| {
                let title: String = r.get(1)?;
                let title_zh: Option<String> = r.get(2)?;
                let display_title = title_zh
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(title);
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "title": display_title,
                    "feedTitle": r.get::<_, String>(3)?,
                    "url": r.get::<_, String>(4)?,
                    "publishedAt": r.get::<_, i64>(5)?,
                    "read": r.get::<_, i64>(6)? != 0,
                    "starred": r.get::<_, i64>(7)? != 0,
                }))
            }) {
                for row in rows.flatten() {
                    arts.push(row);
                }
            }
        }

        let hl_counts = db.count_highlights_by_kind("book").unwrap_or_default();
        let hl_where = (1..=patterns.len())
            .map(|i| {
                format!(
                    "(source_title LIKE ?{i} OR source_author LIKE ?{i} OR quote_orig LIKE ?{i} OR quote_zh LIKE ?{i} OR note LIKE ?{i})"
                )
            })
            .collect::<Vec<_>>()
            .join(" OR ");
        let hl_sql = format!(
            "SELECT DISTINCT source_id FROM highlights WHERE source_kind = 'book' AND source_id != '' AND ({hl_where}) LIMIT 12"
        );
        let mut matched_ids = Vec::new();
        if let Ok(mut stmt) = conn.prepare(&hl_sql) {
            let params_iter = rusqlite::params_from_iter(patterns.iter());
            if let Ok(rows) = stmt.query_map(params_iter, |r| r.get::<_, String>(0)) {
                for row in rows.flatten() {
                    matched_ids.push(row);
                }
            }
        }
        (arts, hl_counts, matched_ids)
    };

    // Query local books matching title, author, or highlight hits
    let books = {
        let book_db = state.book_db.lock();
        let conn = book_db.conn();
        let mut clauses: Vec<String> = (1..=patterns.len())
            .map(|i| format!("(title LIKE ?{i} OR author LIKE ?{i})"))
            .collect();
        let mut bind_vals: Vec<String> = patterns.clone();
        if !hl_book_ids.is_empty() {
            let base = bind_vals.len();
            let placeholders = (1..=hl_book_ids.len())
                .map(|j| format!("?{}", base + j))
                .collect::<Vec<_>>()
                .join(", ");
            clauses.push(format!("id IN ({placeholders})"));
            bind_vals.extend(hl_book_ids.into_iter());
        }
        let sql = format!(
            "SELECT id, title, author, format, progress_fraction
             FROM books
             WHERE {}
             ORDER BY last_read_at DESC, added_at DESC
             LIMIT 6",
            clauses.join(" OR ")
        );
        let mut out = Vec::new();
        if let Ok(mut stmt) = conn.prepare(&sql) {
            let params_iter = rusqlite::params_from_iter(bind_vals.iter());
            if let Ok(rows) = stmt.query_map(params_iter, |r| {
                let bid: String = r.get(0)?;
                let hl_count = book_hl_counts.get(&bid).copied().unwrap_or(0);
                Ok(json!({
                    "id": bid,
                    "title": r.get::<_, String>(1)?,
                    "author": r.get::<_, String>(2)?,
                    "format": r.get::<_, String>(3)?,
                    "progress": r.get::<_, f64>(4)?,
                    "highlightCount": hl_count,
                }))
            }) {
                for row in rows.flatten() {
                    out.push(row);
                }
            }
        }
        out
    };

    Ok(json!({
        "personId": id,
        "articles": articles,
        "books": books,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        ensure_seeded(&conn).unwrap();
        conn
    }

    #[test]
    fn seed_catalog_has_15_complete_luminaries() {
        let conn = mem_conn();
        let people = read_summaries(&conn).unwrap();
        assert_eq!(people.len(), 15, "expected 15 seeded luminaries");
        let archive_count = people.iter().filter(|p| p.has_archive).count();
        assert_eq!(archive_count, 6, "expected 6 archive-backed luminaries");
        for p in &people {
            assert!(p.firsthand_count >= 5, "{} firsthand count too low: {}", p.id, p.firsthand_count);
            assert!(p.observer_count >= 2, "{} observer count too low: {}", p.id, p.observer_count);
            let d = read_detail(&conn, &p.id).unwrap();
            assert!(!d.bio.is_empty(), "{} missing bio", p.id);
            assert!(d.timeline.len() >= 6, "{} timeline too short: {}", p.id, d.timeline.len());
            assert!(
                d.avatar_url.as_deref().is_some_and(|s| s.starts_with("http") || s.starts_with("luminary-avatar://")),
                "{} missing avatar_url",
                p.id
            );
            let dos = d.dossier.expect("expected v4 dossier");
            assert!(dos.mermaid_code.contains("flowchart"), "{} missing mermaid flowchart", p.id);
            assert!(dos.summary.len() >= 2, "{} summary too short", p.id);
            assert!(dos.mental_models.len() >= 4, "{} mental models too few", p.id);
            assert!(
                dos.feature_lead.as_deref().is_some_and(|s| !s.trim().is_empty()),
                "{} missing feature_lead",
                p.id
            );
            assert!(
                dos.feature_chapters.len() >= 4,
                "{} feature_chapters too few: {}",
                p.id,
                dos.feature_chapters.len()
            );
            let chapters_with_img = dos
                .feature_chapters
                .iter()
                .filter(|c| {
                    c.image_url.as_deref().is_some_and(|s| s.starts_with("http"))
                        && c.image_caption.as_deref().is_some_and(|s| !s.trim().is_empty())
                })
                .count();
            assert!(
                chapters_with_img >= 2,
                "{} needs >= 2 illustrated chapters, got {}",
                p.id,
                chapters_with_img
            );
            assert!(d.items.len() >= 15, "{} total items too low: {}", p.id, d.items.len());
            let media_items: Vec<_> = d.items.iter().filter(|i| i.media_type == "video" || i.media_type == "podcast").collect();
            let article_items: Vec<_> = d.items.iter().filter(|i| i.media_type == "article" || i.media_type == "social").collect();
            let featured_items: Vec<_> = d.items.iter().filter(|i| i.featured).collect();
            assert!(media_items.len() >= 8, "{} media count too low: {}", p.id, media_items.len());
            assert!(article_items.len() >= 5, "{} article count too low: {}", p.id, article_items.len());
            assert!(featured_items.len() >= 5, "{} featured count too low: {}", p.id, featured_items.len());
            for mi in &media_items {
                let has_thumb = mi.thumbnail_url.as_deref().is_some_and(|s| s.starts_with("http"))
                    || extract_youtube_video_id(&mi.url).is_some()
                    || mi.alt_sources.iter().any(|a| extract_youtube_video_id(&a.url).is_some());
                assert!(has_thumb, "{} media item {} missing thumbnail_url and youtube id", p.id, mi.id);
            }
            for b in &d.books {
                let has_cov = b.cover_url.as_deref().is_some_and(|s| s.starts_with("http://") || s.starts_with("https://"));
                assert!(has_cov, "{} book '{}' missing http(s) cover_url", p.id, b.title);
            }
            if p.id == "sam-altman" {
                for b in &d.books {
                    assert!(!b.title.contains("The Worlds I See"), "unrelated book leaked into sam-altman");
                }
            }
            if p.id == "dario-amodei" {
                for b in &d.books {
                    assert!(!b.title.contains("Co-Intelligence"), "unrelated book leaked into dario-amodei");
                    assert!(!b.title.contains("Alignment Problem"), "unrelated book leaked into dario-amodei");
                }
            }
            assert!(
                d.official_sources.iter().any(|s| s.platform == "wikipedia"),
                "{} missing wikipedia source",
                p.id
            );
        }
    }

    #[test]
    fn book_filter_and_cross_edition_dedup() {
        let conn = mem_conn();
        let d = read_detail(&conn, "sam-altman").unwrap();
        assert!(book_matches_person(&d, "The Optimist: Sam Altman, OpenAI, and the Race to Invent the Future", "Keach Hagey"));
        assert!(book_matches_person(&d, "Empire of AI: Dreams and Nightmares in Sam Altman's OpenAI", "Karen Hao"));
        assert!(!book_matches_person(&d, "我看见的世界", "Fei-Fei Li"));
        assert!(!book_matches_person(&d, "The Worlds I See", "Fei-Fei Li"));
        assert!(!book_matches_person(&d, "Summary of Sam Altman Biography", "QuickRead"));

        let existing = vec![
            LuminaryBook {
                title: "The Optimist: Sam Altman, OpenAI, and the Race to Invent the Future".into(),
                title_zh: Some("乐观主义者：山姆·奥特曼与 OpenAI".into()),
                author: "Keach Hagey".into(),
                year: Some(2025),
                relation: "about".into(),
                ..Default::default()
            },
        ];
        assert!(is_duplicate_book(&existing, "山姆.奥特曼與OpenAI的誕生", "基琪.哈吉", Some(2025)));
        assert!(!is_duplicate_book(&existing, "Empire of AI: Dreams and Nightmares in Sam Altman's OpenAI", "Karen Hao", Some(2025)));
    }

    #[test]
    fn youtube_id_and_translation_detection() {
        assert_eq!(extract_youtube_video_id("https://www.youtube.com/watch?v=jvqFAi7vkBc&t=10s").as_deref(), Some("jvqFAi7vkBc"));
        assert_eq!(extract_youtube_video_id("https://youtu.be/5MWT_doo68k").as_deref(), Some("5MWT_doo68k"));
        assert_eq!(extract_youtube_video_id("https://www.youtube.com/live/dQw4w9WgXcQ").as_deref(), Some("dQw4w9WgXcQ"));
        assert_eq!(extract_youtube_video_id("https://www.bilibili.com/video/BV1xx"), None);

        assert!(needs_zh_translation("This is an urgent moment for AI."));
        assert!(needs_zh_translation("The Gentle Singularity"));
        assert!(!needs_zh_translation("人工智能时代的思考与展望"));
        assert!(!needs_zh_translation("2026-12-24"));
        assert!(!needs_zh_translation("   "));
    }

    #[test]
    fn parses_fxtwitter_and_bluesky_payloads() {
        let fx = json!({
            "user": {
                "screen_name": "sama",
                "name": "Sam Altman",
                "description": "OpenAI",
                "followers": 6626424,
                "tweets": 8101,
                "url": "https://x.com/sama"
            }
        });
        let prof = parse_fxtwitter_profile(&fx, "sama").unwrap();
        assert_eq!(prof["followers"].as_i64(), Some(6626424));

        let bsky = json!({
            "posts": [
                {
                    "uri": "at://did:plc:abc/app.bsky.feed.post/xyz123",
                    "author": { "handle": "alice.bsky.social", "displayName": "Alice" },
                    "record": { "text": "Great interview", "createdAt": "2026-12-30T00:00:00Z" },
                    "likeCount": 42,
                    "repostCount": 7
                }
            ]
        });
        let parsed = parse_bsky_posts(&bsky);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["url"].as_str(), Some("https://bsky.app/profile/alice.bsky.social/post/xyz123"));
        assert_eq!(parsed[0]["likes"].as_i64(), Some(42));
    }

    #[test]
    fn reseed_preserves_follow_hidden_and_custom_items() {
        let conn = mem_conn();
        conn.execute(
            "UPDATE luminary_profiles SET followed = 1, followed_at = 12345 WHERE id = 'sam-altman'",
            [],
        )
        .unwrap();
        let first_item_id: String = conn
            .query_row(
                "SELECT id FROM luminary_items WHERE person_id = 'sam-altman' AND curation_source = 'editorial' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute(
            "UPDATE luminary_items SET hidden = 1 WHERE id = ?1",
            params![first_item_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO luminary_items (id, person_id, tab, media_type, platform, title, url, curation_source, hidden, created_at)
             VALUES ('user-keep-1', 'sam-altman', 'firsthand', 'article', 'web', 'My Note', 'https://example.com/note', 'user', 0, 999)",
            [],
        )
        .unwrap();

        let catalog: LuminaryCatalogFile = serde_json::from_str(EMBEDDED_CATALOG).unwrap();
        merge_catalog_into_db(&conn, &catalog, "cloud_version").unwrap();

        let followed: i64 = conn
            .query_row(
                "SELECT followed FROM luminary_profiles WHERE id = 'sam-altman'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(followed, 1);

        let hidden: i64 = conn
            .query_row(
                "SELECT hidden FROM luminary_items WHERE id = ?1",
                params![first_item_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hidden, 1);

        let user_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM luminary_items WHERE id = 'user-keep-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(user_exists, 1);
    }

    #[test]
    fn classify_tabs_accurately() {
        let names = vec!["Jensen Huang".to_string(), "黄仁勋".to_string()];
        assert_eq!(
            classify_discovered_tab("NVIDIA CEO Jensen Huang | Acquired", "Acquired", &names),
            "observer"
        );
        assert_eq!(
            classify_discovered_tab("Jensen Huang Interview at Stanford GSB", "Stanford GSB", &names),
            "firsthand"
        );
        assert_eq!(
            classify_discovered_tab("黄仁勋深度解析：AI 霸权之路", "某财经频道", &names),
            "observer"
        );
    }

    #[test]
    fn build_search_queries_distinguishes_classic_and_active() {
        let active = LuminaryDetail {
            name: "山姆·奥特曼".into(),
            name_en: "Sam Altman".into(),
            status: "active".into(),
            ..Default::default()
        };
        let active_q = build_search_queries(&active);
        assert_eq!(active_q[0], "Sam Altman interview");
        assert_eq!(active_q[1], "山姆·奥特曼 演讲 访谈");

        let classic = LuminaryDetail {
            name: "李小龙".into(),
            name_en: "Bruce Lee".into(),
            status: "classic".into(),
            ..Default::default()
        };
        let classic_q = build_search_queries(&classic);
        assert_eq!(classic_q[0], "Bruce Lee interview documentary");
        assert_eq!(classic_q[1], "李小龙 访谈 纪录片");
    }

    #[test]
    fn sanitize_dossier_image_urls_enforces_whitelist() {
        let mut allowed = HashSet::new();
        allowed.insert("https://upload.wikimedia.org/valid.jpg".to_string());
        let mut dossier = LuminaryDossier {
            feature_chapters: vec![
                LuminaryFeatureChapter {
                    heading: "Valid".into(),
                    image_url: Some("https://upload.wikimedia.org/valid.jpg".into()),
                    image_caption: Some("Verified caption".into()),
                    ..Default::default()
                },
                LuminaryFeatureChapter {
                    heading: "Hallucinated".into(),
                    image_url: Some("https://evil.example.com/fake.jpg".into()),
                    image_caption: Some("Fake caption".into()),
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        sanitize_dossier_image_urls(&mut dossier, &allowed);
        assert_eq!(
            dossier.feature_chapters[0].image_url.as_deref(),
            Some("https://upload.wikimedia.org/valid.jpg")
        );
        assert_eq!(
            dossier.feature_chapters[0].image_caption.as_deref(),
            Some("Verified caption")
        );
        assert!(dossier.feature_chapters[1].image_url.is_none());
        assert!(dossier.feature_chapters[1].image_caption.is_none());
    }

    #[test]
    fn merge_single_cloud_person_upgrades_custom_and_preserves_user_state() {
        let conn = mem_conn();
        conn.execute(
            "INSERT INTO luminary_profiles (
                id, slug, name, name_en, aliases_json, tagline, domain, status,
                origin, followed, followed_at, profile_json, cloud_version, synced_at, updated_at, qid
             ) VALUES ('custom-bruce', 'bruce-lee', '李小龙', 'Bruce Lee', '[]', 'Custom', 'builders-thinkers', 'classic',
                'custom', 1, 55555, '{\"localOnly\":false,\"enrichmentLevel\":\"wiki\"}', '', 0, 55555, 'Q16397')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO luminary_items (id, person_id, tab, media_type, platform, title, url, curation_source, hidden, created_at)
             VALUES ('user-bruce-1', 'custom-bruce', 'firsthand', 'video', 'youtube', 'My Clip', 'https://youtube.com/watch?v=abc', 'user', 0, 99)",
            [],
        )
        .unwrap();

        let cloud_person = LuminarySeedPerson {
            id: "bruce-lee".into(),
            slug: "bruce-lee".into(),
            qid: Some("Q16397".into()),
            name: "李小龙".into(),
            name_en: "Bruce Lee".into(),
            tagline: "Editorial Bruce Lee".into(),
            domain: "builders-thinkers".into(),
            status: "classic".into(),
            bio: "Official bio".into(),
            items: vec![LuminaryItem {
                id: "ed-bruce-1".into(),
                person_id: "bruce-lee".into(),
                tab: "firsthand".into(),
                media_type: "video".into(),
                platform: "youtube".into(),
                title: "Lost Interview".into(),
                url: "https://youtube.com/watch?v=xyz".into(),
                curation_source: "editorial".into(),
                ..Default::default()
            }],
            ..Default::default()
        };

        let merged_id = merge_single_cloud_person(&conn, &cloud_person, "v2", false).unwrap();
        assert_eq!(merged_id, "custom-bruce");
        let detail = read_detail(&conn, &merged_id).unwrap();
        assert!(detail.followed);
        assert_eq!(detail.followed_at, 55555);
        assert_eq!(detail.origin, "official");
        assert_eq!(detail.enrichment_level, "editorial");
        assert_eq!(detail.qid.as_deref(), Some("Q16397"));
        assert!(detail.items.iter().any(|i| i.id == "user-bruce-1"));
        assert!(detail.items.iter().any(|i| i.id == "ed-bruce-1"));
    }
}
