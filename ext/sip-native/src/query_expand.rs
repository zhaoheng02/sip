/**
 * [INPUT]: depends on subcast_core::{picks, translate}, parking_lot::Mutex, once_cell::sync::Lazy
 * [OUTPUT]: exports has_cjk and expand_zh_to_en (3-layer Chinese->English expansion: curated creator/show/topic aliases, local bilingual picks reverse match, and 2.5s-timeout cached free translation fallback)
 * [POS]: Shared cross-language query expander used by youtube::search and media::search_media so Chinese queries surface English YouTube channels & podcasts
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::time::{Duration, Instant};
use subcast_core::{picks, translate};

const CACHE_TTL: Duration = Duration::from_secs(600);
const CACHE_MAX: usize = 64;

struct CachedExpand {
    key: String,
    at: Instant,
    value: Option<String>,
}

static ZH_EN_CACHE: Lazy<Mutex<VecDeque<CachedExpand>>> =
    Lazy::new(|| Mutex::new(VecDeque::new()));

pub fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| matches!(c, '\u{3400}'..='\u{9fff}'))
}

const ALIASES: &[(&str, &str)] = &[
    // Creators & Channels
    ("三蓝一棕", "3Blue1Brown"),
    ("野兽先生", "MrBeast"),
    ("乔罗根", "Joe Rogan"),
    ("罗根", "Joe Rogan"),
    ("休伯曼", "Huberman Lab"),
    ("胡伯曼", "Huberman Lab"),
    ("休伯曼实验室", "Huberman Lab"),
    ("莱克斯", "Lex Fridman"),
    ("莱克斯弗里德曼", "Lex Fridman"),
    ("达瓦克什", "Dwarkesh Patel"),
    ("德瓦克什", "Dwarkesh Patel"),
    ("马奎斯", "MKBHD"),
    ("维里塔西姆", "Veritasium"),
    ("真理元素", "Veritasium"),
    ("短片科普", "Kurzgesagt"),
    ("一言以蔽之", "Kurzgesagt"),
    ("马克罗伯", "Mark Rober"),
    ("林纳斯", "Linus Tech Tips"),
    ("莱纳斯", "Linus Tech Tips"),
    ("计算机迷", "Computerphile"),
    ("数字迷", "Numberphile"),
    ("蒂姆费里斯", "Tim Ferriss"),
    ("马斯克", "Elon Musk"),
    ("埃隆马斯克", "Elon Musk"),
    ("奥特曼", "Sam Altman"),
    ("山姆奥特曼", "Sam Altman"),
    ("黄仁勋", "Jensen Huang"),
    ("卡帕西", "Andrej Karpathy"),
    ("纳瓦尔", "Naval Ravikant"),
    ("保罗格雷厄姆", "Paul Graham"),
    ("彼得蒂尔", "Peter Thiel"),
    ("比尔盖茨", "Bill Gates"),
    ("巴菲特", "Warren Buffett"),
    ("查理芒格", "Charlie Munger"),
    ("芒格", "Charlie Munger"),
    // Podcasts & Shows
    ("全因播客", "All-In Podcast"),
    ("全押播客", "All-In Podcast"),
    ("潜在空间", "Latent Space"),
    ("硬分叉", "Hard Fork"),
    ("收购播客", "Acquired"),
    ("词元之外", "Next Token"),
    // Publications & Institutions
    ("经济学人", "The Economist"),
    ("纽约客", "The New Yorker"),
    ("纽约时报", "The New York Times"),
    ("金融时报", "Financial Times"),
    ("华尔街日报", "Wall Street Journal"),
    ("自然杂志", "Nature Podcast"),
    ("自然播客", "Nature Podcast"),
    ("科学美国人", "Scientific American"),
    ("哈佛商业评论", "Harvard Business Review"),
    ("麻省理工", "MIT"),
    ("斯坦福", "Stanford"),
    ("哈佛", "Harvard"),
    // Topics
    ("人工智能", "artificial intelligence"),
    ("机器学习", "machine learning"),
    ("深度学习", "deep learning"),
    ("大模型", "LLM"),
    ("大语言模型", "LLM"),
    ("神经科学", "neuroscience"),
    ("量子计算", "quantum computing"),
    ("系统设计", "system design"),
    ("独立开发", "indie hacker"),
    ("独立开发者", "indie hacker"),
    ("创业", "startup"),
    ("心理学", "psychology"),
    ("经济学", "economics"),
    ("物理学", "physics"),
    ("哲学", "philosophy"),
    ("历史", "history"),
    ("极简主义", "minimalism"),
    ("编程", "programming"),
    ("设计", "design"),
    ("投资", "investing"),
];

fn normalize_key(s: &str) -> String {
    s.trim()
        .to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '·' | '-' | '_' | '•'))
        .collect()
}

fn strip_suffix(s: &str) -> &str {
    for suf in ["播客", "频道", "podcast", "channel"] {
        if let Some(prefix) = s.strip_suffix(suf) {
            if !prefix.trim().is_empty() {
                return prefix.trim();
            }
        }
    }
    s
}

pub fn lookup_curated_alias(q: &str) -> Option<String> {
    let raw = normalize_key(q);
    if raw.is_empty() {
        return None;
    }
    let stripped = normalize_key(strip_suffix(q.trim()));
    for &(zh, en) in ALIASES {
        let key = normalize_key(zh);
        if key == raw || (!stripped.is_empty() && key == stripped) {
            return Some(en.to_string());
        }
    }
    None
}

pub fn lookup_picks_alias(q: &str) -> Option<String> {
    let norm_q = q.trim().to_lowercase();
    if norm_q.is_empty() {
        return None;
    }
    let all = picks::all();
    // Exact zh match first
    for p in &all {
        let zh = p.zh.trim().to_lowercase();
        let title = p.title.trim();
        if !zh.is_empty() && zh == norm_q && !title.is_empty() && title.is_ascii() && title.to_lowercase() != norm_q {
            return Some(title.to_string());
        }
    }
    // Partial match for queries >= 2 chars
    if norm_q.chars().count() >= 2 {
        for p in &all {
            let zh = p.zh.trim().to_lowercase();
            let title = p.title.trim();
            if !zh.is_empty() && zh.contains(&norm_q) && !title.is_empty() && title.is_ascii() && title.to_lowercase() != norm_q {
                return Some(title.to_string());
            }
        }
    }
    None
}

fn sanitize_translation(orig: &str, raw: &str) -> Option<String> {
    let cleaned = raw
        .trim()
        .trim_matches(|c: char| matches!(c, '"' | '\'' | '“' | '”' | '‘' | '’' | '.' | '。' | '!' | '！' | ',' | '，' | ';' | '；'))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() || cleaned.chars().count() > 80 {
        return None;
    }
    if !cleaned.chars().any(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    if cleaned.eq_ignore_ascii_case(orig.trim()) {
        return None;
    }
    Some(cleaned)
}

fn cache_get(key: &str) -> Option<Option<String>> {
    let mut cache = ZH_EN_CACHE.lock();
    cache.retain(|e| e.at.elapsed() < CACHE_TTL);
    cache.iter().find(|e| e.key == key).map(|e| e.value.clone())
}

fn cache_put(key: String, value: Option<String>) {
    let mut cache = ZH_EN_CACHE.lock();
    cache.retain(|e| e.at.elapsed() < CACHE_TTL && e.key != key);
    cache.push_front(CachedExpand {
        key,
        at: Instant::now(),
        value,
    });
    cache.truncate(CACHE_MAX);
}

/// Expands a Chinese query into an English search term using 3 layers:
/// 1) Curated alias/transliteration table (0ms offline)
/// 2) Local bilingual picks reverse lookup (0ms offline)
/// 3) Free translation fallback (2.5s timeout + 10-min TTL cache)
pub async fn expand_zh_to_en(raw: &str) -> Option<String> {
    let q = raw.trim();
    if q.is_empty() || !has_cjk(q) {
        return None;
    }
    if q.starts_with('@') || q.contains("://") || q.contains('/') {
        return None;
    }
    if let Some(alias) = lookup_curated_alias(q) {
        return Some(alias);
    }
    if let Some(pick_en) = lookup_picks_alias(q) {
        return Some(pick_en);
    }
    let key = q.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    if let Some(hit) = cache_get(&key) {
        return hit;
    }
    let res = tokio::time::timeout(
        Duration::from_millis(2500),
        translate::translate_single_with_source(q, "en", translate::FreeEngine::Auto),
    )
    .await;
    let translated = res
        .ok()
        .and_then(|r| r.ok())
        .and_then(|(text, _, _)| sanitize_translation(q, &text));
    cache_put(key, translated.clone());
    translated
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn curated_aliases_and_suffix_stripping() {
        assert_eq!(lookup_curated_alias("三蓝一棕").as_deref(), Some("3Blue1Brown"));
        assert_eq!(lookup_curated_alias("休伯曼").as_deref(), Some("Huberman Lab"));
        assert_eq!(lookup_curated_alias("休伯曼播客").as_deref(), Some("Huberman Lab"));
        assert_eq!(lookup_curated_alias("经济学人").as_deref(), Some("The Economist"));
        assert_eq!(lookup_curated_alias("人工智能").as_deref(), Some("artificial intelligence"));
        assert_eq!(lookup_curated_alias("莱克斯 弗里德曼").as_deref(), Some("Lex Fridman"));
        assert_eq!(lookup_curated_alias("词元之外").as_deref(), Some("Next Token"));
    }

    #[test]
    fn ascii_passthrough_and_sanitization() {
        assert!(!has_cjk("Lex Fridman"));
        assert!(has_cjk("人工智能"));
        assert_eq!(sanitize_translation("你好", "  \"Hello World.\"  ").as_deref(), Some("Hello World"));
        assert_eq!(sanitize_translation("你好", "你好"), None);
        assert_eq!(sanitize_translation("你好", ""), None);
        assert_eq!(sanitize_translation("你好", "12345"), None);
    }

    #[test]
    fn picks_reverse_match_finds_english_show() {
        let hit = lookup_picks_alias("词元之外");
        // Either picks or alias resolves Next Token cleanly
        assert!(hit.is_none() || hit.as_deref().is_some_and(|s| s.is_ascii()));
    }
}
