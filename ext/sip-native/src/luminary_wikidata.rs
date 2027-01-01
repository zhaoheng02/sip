/**
 * [INPUT]: depends on http_client, state::SipState, luminaries::{LuminaryDossier, LuminaryFeatureChapter, LuminaryOfficialSource}, reqwest, serde_json, urlencoding, regex, once_cell
 * [OUTPUT]: 提供「群星闪耀时」公共实体解析（Wikidata wbsearchentities + wbgetentities）、Wikipedia 正文/图集提取、无 LLM 基线档案生成与单实体自动水合
 * [POS]: External knowledge enrichment helper reused by luminaries.rs for resolve-entity, create_custom, and generate_wiki
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::http_client;
use crate::luminaries::{
    LuminaryDossier, LuminaryFeatureChapter, LuminaryOfficialSource,
};
use crate::state::SipState;
use anyhow::Result;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

const WIKIDATA_USER_AGENT: &str = "SipReaderLuminaries/1.0 (https://sip.qiaomu.ai)";
static QID_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Q[1-9]\d{0,10}$").unwrap());
static WIKI_HEADING_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^={2,4}\s*(.+?)\s*={2,4}$").unwrap());

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LuminaryEntityCandidate {
    pub qid: String,
    pub name: String,
    pub name_en: String,
    pub aliases: Vec<String>,
    pub description: String,
    pub birth_year: Option<i64>,
    pub death_year: Option<i64>,
    /// "active" | "classic"
    pub status: String,
    /// "ai-tech" | "business-invest" | "builders-thinkers" | "leadership-state"
    pub domain: String,
    pub avatar_url: Option<String>,
    pub official_sources: Vec<LuminaryOfficialSource>,
    pub sitelinks: usize,
    pub in_cloud: bool,
    pub local_id: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct WikiBundle {
    pub title: String,
    pub url: String,
    pub extract: String,
    pub paragraphs: Vec<String>,
    pub lead_image: Option<String>,
    pub gallery_images: Vec<String>,
}

#[derive(Clone, Debug, Default)]
struct ParsedWikiSitelinks {
    zh_title: Option<String>,
    en_title: Option<String>,
}

pub fn is_valid_qid(qid: &str) -> bool {
    QID_RE.is_match(qid.trim())
}

pub fn commons_file_url(filename: &str, width: u32) -> String {
    let cleaned = filename
        .trim()
        .strip_prefix("File:")
        .or_else(|| filename.trim().strip_prefix("file:"))
        .unwrap_or(filename.trim())
        .replace(' ', "_");
    format!(
        "https://commons.wikimedia.org/wiki/Special:FilePath/{}?width={width}",
        urlencoding::encode(&cleaned)
    )
}

fn parse_wikidata_year(time_str: &str) -> Option<i64> {
    let t = time_str.trim();
    if t.is_empty() {
        return None;
    }
    let (neg, rest) = if let Some(r) = t.strip_prefix('-') {
        (true, r)
    } else if let Some(r) = t.strip_prefix('+') {
        (false, r)
    } else {
        (false, t)
    };
    let year_part = rest.split('-').next()?;
    let year = year_part.parse::<i64>().ok()?;
    if year == 0 {
        return None;
    }
    Some(if neg { -year } else { year })
}

fn extract_claim_time_year(claims: &Value, prop: &str) -> Option<i64> {
    let arr = claims.get(prop)?.as_array()?;
    for claim in arr {
        if let Some(time_str) = claim
            .pointer("/mainsnak/datavalue/value/time")
            .and_then(Value::as_str)
        {
            if let Some(y) = parse_wikidata_year(time_str) {
                return Some(y);
            }
        }
    }
    None
}

fn extract_claim_strings(claims: &Value, prop: &str) -> Vec<String> {
    let Some(arr) = claims.get(prop).and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for claim in arr {
        if let Some(s) = claim
            .pointer("/mainsnak/datavalue/value")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push(s.to_string());
        }
    }
    out
}

fn extract_claim_entity_ids(claims: &Value, prop: &str) -> Vec<String> {
    let Some(arr) = claims.get(prop).and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for claim in arr {
        if let Some(id) = claim
            .pointer("/mainsnak/datavalue/value/id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push(id.to_string());
        }
    }
    out
}

pub fn classify_domain(occupation_qids: &[String], text_hints: &str) -> &'static str {
    let low = text_hints.to_ascii_lowercase();
    let occ_set: HashSet<&str> = occupation_qids.iter().map(String::as_str).collect();

    let is_leadership_occ = [
        "Q82955",  // politician
        "Q372436", // statesperson
        "Q189290", // military officer
        "Q30461",  // president
        "Q14212",  // prime minister
        "Q193391", // diplomat
        "Q47064",  // military personnel
    ]
    .iter()
    .any(|q| occ_set.contains(q));
    let is_leadership_kw = [
        "president", "prime minister", "politician", "statesman", "diplomat",
        "military officer", "navy seal", "admiral", "general", "senator", "chancellor",
        "总理", "总统", "政治家", "首相", "外交官", "将军", "军官", "政治领袖", "海豹突击",
    ]
    .iter()
    .any(|k| low.contains(k));

    let is_ai_occ = [
        "Q82594",    // computer scientist
        "Q1709010",  // software engineer
        "Q15976092", // artificial intelligence researcher
        "Q5482740",  // programmer
        "Q169470",   // physicist
        "Q170790",   // mathematician
        "Q81096",    // engineer
        "Q205375",   // inventor
        "Q901",      // scientist
    ]
    .iter()
    .any(|q| occ_set.contains(q));
    let is_ai_kw = [
        "artificial intelligence", "machine learning", "deep learning", "computer scientist",
        "software engineer", "programmer", "openai", "anthropic", "nvidia", "semiconductor",
        "algorithm", "robotics", "physicist", "mathematician", "ai researcher", "neural network",
        "人工智能", "计算机", "科学家", "工程师", "程序员", "物理学家", "数学家", "大模型",
        "芯片", "机器学习", "深度学习",
    ]
    .iter()
    .any(|k| low.contains(k));

    let is_invest_occ = [
        "Q557880",  // investor
        "Q211346",  // venture capitalist
        "Q1979607", // financier
        "Q3010315", // hedge fund manager
        "Q188094",  // economist
        "Q806798",  // banker
        "Q131524",  // entrepreneur
        "Q43845",   // businessperson
        "Q484876",  // chief executive officer
        "Q2462658", // manager
    ]
    .iter()
    .any(|q| occ_set.contains(q));
    let is_invest_kw = [
        "investor", "venture capital", "hedge fund", "private equity", "financier",
        "economist", "banker", "entrepreneur", "businessperson", "businessman", "ceo",
        "chief executive", "billionaire", "wall street", "berkshire", "blackstone",
        "bridgewater", "investment",
        "投资", "基金", "风投", "金融", "经济学家", "银行家", "资本", "华尔街",
        "企业家", "实业家", "董事长", "首席执行官",
    ]
    .iter()
    .any(|k| low.contains(k));

    if is_leadership_occ || is_leadership_kw {
        "leadership-state"
    } else if is_ai_occ || is_ai_kw {
        "ai-tech"
    } else if is_invest_occ || is_invest_kw {
        "business-invest"
    } else {
        "builders-thinkers"
    }
}

fn pick_lang_value(map: &Value, langs: &[&str]) -> Option<String> {
    let obj = map.as_object()?;
    for lang in langs {
        if let Some(s) = obj
            .get(*lang)
            .and_then(|v| v.get("value"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn collect_aliases(aliases_val: &Value, name: &str, name_en: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for s in [name, name_en] {
        let low = s.trim().to_ascii_lowercase();
        if !low.is_empty() {
            seen.insert(low);
        }
    }
    if let Some(obj) = aliases_val.as_object() {
        for lang in ["zh-cn", "zh-hans", "zh", "en"] {
            if let Some(arr) = obj.get(lang).and_then(Value::as_array) {
                for item in arr {
                    let Some(val) = item.get("value").and_then(Value::as_str).map(str::trim) else {
                        continue;
                    };
                    if val.is_empty() || val.chars().count() > 40 {
                        continue;
                    }
                    let key = val.to_ascii_lowercase();
                    if seen.insert(key) {
                        out.push(val.to_string());
                        if out.len() >= 8 {
                            return out;
                        }
                    }
                }
            }
        }
    }
    out
}

/// Parse a raw Wikidata `wbgetentities` entity object into `(candidate, is_human)`.
pub fn parse_wikidata_entity(qid: &str, entity: &Value) -> Option<(LuminaryEntityCandidate, bool)> {
    let clean_qid = qid.trim();
    if !is_valid_qid(clean_qid) {
        return None;
    }
    if entity.get("missing").is_some() {
        return None;
    }

    let labels = entity.get("labels").unwrap_or(&Value::Null);
    let descriptions = entity.get("descriptions").unwrap_or(&Value::Null);
    let aliases_val = entity.get("aliases").unwrap_or(&Value::Null);
    let claims = entity.get("claims").unwrap_or(&Value::Null);
    let sitelinks_obj = entity.get("sitelinks").and_then(Value::as_object);

    let name = pick_lang_value(labels, &["zh-cn", "zh-hans", "zh", "zh-sg", "zh-tw", "zh-hk", "en"])?;
    let name_en = pick_lang_value(labels, &["en"]).unwrap_or_default();
    let description = pick_lang_value(descriptions, &["zh-cn", "zh-hans", "zh", "zh-sg", "zh-tw", "en"])
        .unwrap_or_default();
    let aliases = collect_aliases(aliases_val, &name, &name_en);

    let instance_of = extract_claim_entity_ids(claims, "P31");
    let is_human = instance_of.iter().any(|id| id == "Q5");

    let birth_year = extract_claim_time_year(claims, "P569");
    let death_year = extract_claim_time_year(claims, "P570");
    let has_death_claim = claims
        .get("P570")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty());
    let status = if death_year.is_some() || has_death_claim {
        "classic".to_string()
    } else {
        "active".to_string()
    };

    let occ_qids = extract_claim_entity_ids(claims, "P106");
    let en_desc = pick_lang_value(descriptions, &["en"]).unwrap_or_default();
    let hint_text = format!("{name} {name_en} {description} {en_desc}");
    let domain = classify_domain(&occ_qids, &hint_text).to_string();

    let avatar_url = extract_claim_strings(claims, "P18")
        .into_iter()
        .next()
        .map(|f| commons_file_url(&f, 400));

    let mut official_sources: Vec<LuminaryOfficialSource> = Vec::new();
    let mut seen_urls = HashSet::new();
    let push_source = |target: &mut Vec<LuminaryOfficialSource>, seen: &mut HashSet<String>, label: String, platform: &str, url: String| {
        let trimmed = url.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        if seen.insert(trimmed.to_ascii_lowercase()) {
            target.push(LuminaryOfficialSource {
                label,
                platform: platform.to_string(),
                url: trimmed,
            });
        }
    };

    for site in extract_claim_strings(claims, "P856").into_iter().take(1) {
        if site.starts_with("http://") || site.starts_with("https://") {
            push_source(&mut official_sources, &mut seen_urls, "官方网站".to_string(), "website", site);
        }
    }
    for handle in extract_claim_strings(claims, "P2002").into_iter().take(1) {
        let clean = handle.trim().trim_start_matches('@');
        if !clean.is_empty() {
            push_source(
                &mut official_sources,
                &mut seen_urls,
                format!("@{clean}"),
                "x",
                format!("https://x.com/{clean}"),
            );
        }
    }
    for ch_id in extract_claim_strings(claims, "P2397").into_iter().take(1) {
        let clean = ch_id.trim();
        if !clean.is_empty() {
            push_source(
                &mut official_sources,
                &mut seen_urls,
                "YouTube 频道".to_string(),
                "youtube",
                format!("https://www.youtube.com/channel/{clean}"),
            );
        }
    }

    if let Some(sl) = sitelinks_obj {
        if let Some(zh_title) = sl
            .get("zhwiki")
            .and_then(|v| v.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            push_source(
                &mut official_sources,
                &mut seen_urls,
                "中文维基百科".to_string(),
                "wikipedia",
                format!(
                    "https://zh.wikipedia.org/wiki/{}",
                    urlencoding::encode(&zh_title.replace(' ', "_"))
                ),
            );
        }
        if let Some(en_title) = sl
            .get("enwiki")
            .and_then(|v| v.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            push_source(
                &mut official_sources,
                &mut seen_urls,
                "Wikipedia (EN)".to_string(),
                "wikipedia",
                format!(
                    "https://en.wikipedia.org/wiki/{}",
                    urlencoding::encode(&en_title.replace(' ', "_"))
                ),
            );
        }
    }

    let sitelinks = sitelinks_obj.map(|m| m.len()).unwrap_or(0);

    Some((
        LuminaryEntityCandidate {
            qid: clean_qid.to_string(),
            name,
            name_en,
            aliases,
            description,
            birth_year,
            death_year,
            status,
            domain,
            avatar_url,
            official_sources,
            sitelinks,
            in_cloud: false,
            local_id: None,
        },
        is_human,
    ))
}

async fn wb_search_entities(query: &str, lang: &str, limit: usize) -> Vec<String> {
    let url = format!(
        "https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&search={}&language={lang}&uselang={lang}&limit={limit}",
        urlencoding::encode(query.trim())
    );
    let Ok(resp) = http_client::client()
        .get(&url)
        .header("User-Agent", WIKIDATA_USER_AGENT)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(body) = resp.json::<Value>().await else {
        return Vec::new();
    };
    body.get("search")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str))
                .filter(|id| is_valid_qid(id))
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

async fn wb_get_entities(qids: &[String], props: &str) -> HashMap<String, Value> {
    if qids.is_empty() {
        return HashMap::new();
    }
    let ids = qids.join("|");
    let url = format!(
        "https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&ids={}&props={}&languages=zh-cn|zh-hans|zh|zh-tw|en",
        urlencoding::encode(&ids),
        urlencoding::encode(props),
    );
    let Ok(resp) = http_client::client()
        .get(&url)
        .header("User-Agent", WIKIDATA_USER_AGENT)
        .timeout(Duration::from_secs(6))
        .send()
        .await
    else {
        return HashMap::new();
    };
    if !resp.status().is_success() {
        return HashMap::new();
    }
    let Ok(body) = resp.json::<Value>().await else {
        return HashMap::new();
    };
    let mut map = HashMap::new();
    if let Some(entities) = body.get("entities").and_then(Value::as_object) {
        for (k, v) in entities {
            map.insert(k.clone(), v.clone());
        }
    }
    map
}

fn match_text_field(haystack: &str, needle_low: &str) -> bool {
    !haystack.trim().is_empty() && haystack.to_ascii_lowercase().contains(needle_low)
}

fn collect_local_and_cloud_hits(
    state: &SipState,
    query: &str,
) -> (
    Vec<LuminaryEntityCandidate>,
    HashMap<String, String>,
    HashSet<String>,
    HashMap<String, String>,
) {
    let q_low = query.trim().to_ascii_lowercase();
    let mut hits: Vec<LuminaryEntityCandidate> = Vec::new();
    let mut local_by_qid: HashMap<String, String> = HashMap::new();
    let mut local_by_name: HashMap<String, String> = HashMap::new();
    let mut cloud_qids: HashSet<String> = HashSet::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    let db = state.rss_db.lock();
    let conn = db.conn();
    let _ = crate::luminaries::ensure_seeded(conn);

    // Load cached cloud index first
    if let Ok(raw_idx) = conn.query_row(
        "SELECT value FROM luminary_meta WHERE key = 'cloud_index_v1'",
        [],
        |r| r.get::<_, String>(0),
    ) {
        if let Ok(idx_val) = serde_json::from_str::<Value>(&raw_idx) {
            let entries = idx_val
                .get("people")
                .and_then(Value::as_array)
                .or_else(|| idx_val.as_array());
            if let Some(arr) = entries {
                for entry in arr {
                    let qid = entry
                        .get("qid")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if is_valid_qid(&qid) {
                        cloud_qids.insert(qid.clone());
                    }
                    let name = entry.get("name").and_then(Value::as_str).unwrap_or("").trim();
                    let name_en = entry.get("nameEn").and_then(Value::as_str).unwrap_or("").trim();
                    let aliases: Vec<String> = entry
                        .get("aliases")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default();
                    let matches = (!qid.is_empty() && qid.eq_ignore_ascii_case(query.trim()))
                        || match_text_field(name, &q_low)
                        || match_text_field(name_en, &q_low)
                        || aliases.iter().any(|a| match_text_field(a, &q_low));
                    if matches && !name.is_empty() {
                        let key = if !qid.is_empty() {
                            format!("qid:{qid}")
                        } else {
                            format!("name:{}", name.to_ascii_lowercase())
                        };
                        if seen_keys.insert(key) {
                            let status = match entry.get("status").and_then(Value::as_str) {
                                Some("classic") => "classic",
                                _ => "active",
                            };
                            hits.push(LuminaryEntityCandidate {
                                qid,
                                name: name.to_string(),
                                name_en: name_en.to_string(),
                                aliases,
                                description: entry
                                    .get("tagline")
                                    .or_else(|| entry.get("description"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                                birth_year: entry.get("birthYear").and_then(Value::as_i64),
                                death_year: entry.get("deathYear").and_then(Value::as_i64),
                                status: status.to_string(),
                                domain: entry
                                    .get("domain")
                                    .and_then(Value::as_str)
                                    .unwrap_or("builders-thinkers")
                                    .to_string(),
                                avatar_url: entry
                                    .get("avatarUrl")
                                    .and_then(Value::as_str)
                                    .map(String::from),
                                official_sources: Vec::new(),
                                sitelinks: entry.get("sitelinks").and_then(Value::as_u64).unwrap_or(0) as usize,
                                in_cloud: true,
                                local_id: None,
                            });
                        }
                    }
                }
            }
        }
    }

    // Load local profiles
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, name, name_en, aliases_json, tagline, domain, status, origin, qid, profile_json
         FROM luminary_profiles",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8).unwrap_or_default(),
                r.get::<_, String>(9)?,
            ))
        }) {
            for row in rows.flatten() {
                let (id, name, name_en, aliases_json, tagline, domain, status, origin, qid, profile_json) = row;
                if is_valid_qid(&qid) {
                    local_by_qid.insert(qid.clone(), id.clone());
                }
                if !name.trim().is_empty() {
                    local_by_name.insert(name.trim().to_ascii_lowercase(), id.clone());
                }
                if !name_en.trim().is_empty() {
                    local_by_name.insert(name_en.trim().to_ascii_lowercase(), id.clone());
                }
                let is_official = origin == "official";
                if is_official && is_valid_qid(&qid) {
                    cloud_qids.insert(qid.clone());
                }

                let aliases: Vec<String> = serde_json::from_str(&aliases_json).unwrap_or_default();
                let matches = (!qid.is_empty() && qid.eq_ignore_ascii_case(query.trim()))
                    || match_text_field(&name, &q_low)
                    || match_text_field(&name_en, &q_low)
                    || aliases.iter().any(|a| match_text_field(a, &q_low));
                if !matches {
                    continue;
                }

                // Update existing cloud hit if matched
                if let Some(existing) = hits.iter_mut().find(|h| {
                    (!qid.is_empty() && h.qid == qid)
                        || h.name.eq_ignore_ascii_case(&name)
                        || (!name_en.is_empty() && h.name_en.eq_ignore_ascii_case(&name_en))
                }) {
                    existing.local_id = Some(id.clone());
                    if existing.description.is_empty() {
                        existing.description = tagline;
                    }
                    continue;
                }

                let extra: Value = serde_json::from_str(&profile_json).unwrap_or_else(|_| json!({}));
                let avatar_url = extra
                    .get("avatarUrl")
                    .and_then(Value::as_str)
                    .map(|raw| {
                        if let Some(file) = raw.strip_prefix("luminary-avatar://") {
                            state.book_server.luminary_avatar_url(file.trim_start_matches('/'))
                        } else {
                            raw.to_string()
                        }
                    });
                let official_sources: Vec<LuminaryOfficialSource> = extra
                    .get("officialSources")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                let key = if !qid.is_empty() {
                    format!("qid:{qid}")
                } else {
                    format!("name:{}", name.to_ascii_lowercase())
                };
                if seen_keys.insert(key) {
                    hits.push(LuminaryEntityCandidate {
                        qid,
                        name,
                        name_en,
                        aliases,
                        description: tagline,
                        birth_year: None,
                        death_year: None,
                        status,
                        domain,
                        avatar_url,
                        official_sources,
                        sitelinks: 0,
                        in_cloud: is_official,
                        local_id: Some(id),
                    });
                }
            }
        }
    }

    (hits, local_by_qid, cloud_qids, local_by_name)
}

pub async fn resolve_entity_candidates(
    state: &SipState,
    query: &str,
    limit: usize,
) -> Result<Value> {
    let trimmed = query.trim();
    let max_items = limit.clamp(1, 12);
    if trimmed.is_empty() {
        return Ok(json!({ "query": "", "candidates": [] }));
    }

    let (mut local_hits, local_by_qid, cloud_qids, local_by_name) =
        collect_local_and_cloud_hits(state, trimmed);

    // Annotate local hits with local_id if cloud index hit matched a local profile name
    for hit in &mut local_hits {
        if hit.local_id.is_none() {
            if !hit.qid.is_empty() {
                hit.local_id = local_by_qid.get(&hit.qid).cloned();
            }
            if hit.local_id.is_none() {
                hit.local_id = local_by_name.get(&hit.name.to_ascii_lowercase()).cloned();
            }
            if hit.local_id.is_none() && !hit.name_en.is_empty() {
                hit.local_id = local_by_name.get(&hit.name_en.to_ascii_lowercase()).cloned();
            }
        }
    }

    // Concurrently search Wikidata zh & en (or direct QID lookup)
    let mut qids: Vec<String> = Vec::new();
    let mut seen_qids: HashSet<String> = HashSet::new();
    if is_valid_qid(trimmed) {
        seen_qids.insert(trimmed.to_string());
        qids.push(trimmed.to_string());
    } else {
        let (zh_ids, en_ids) = tokio::join!(
            wb_search_entities(trimmed, "zh", 6),
            wb_search_entities(trimmed, "en", 6),
        );
        for id in zh_ids.into_iter().chain(en_ids.into_iter()) {
            if seen_qids.insert(id.clone()) {
                qids.push(id);
                if qids.len() >= 8 {
                    break;
                }
            }
        }
    }

    let entities = wb_get_entities(&qids, "labels|descriptions|aliases|claims|sitelinks").await;
    let mut parsed_humans: Vec<LuminaryEntityCandidate> = Vec::new();
    let mut parsed_others: Vec<LuminaryEntityCandidate> = Vec::new();

    for qid in &qids {
        let Some(ent) = entities.get(qid) else { continue };
        let Some((mut cand, is_human)) = parse_wikidata_entity(qid, ent) else {
            continue;
        };
        if cloud_qids.contains(&cand.qid) {
            cand.in_cloud = true;
        }
        cand.local_id = local_by_qid
            .get(&cand.qid)
            .cloned()
            .or_else(|| local_by_name.get(&cand.name.to_ascii_lowercase()).cloned())
            .or_else(|| {
                (!cand.name_en.is_empty())
                    .then(|| local_by_name.get(&cand.name_en.to_ascii_lowercase()).cloned())
                    .flatten()
            });
        if is_human {
            parsed_humans.push(cand);
        } else {
            parsed_others.push(cand);
        }
    }

    let mut wiki_candidates = if !parsed_humans.is_empty() {
        parsed_humans
    } else {
        parsed_others
    };
    wiki_candidates.sort_by(|a, b| {
        b.in_cloud
            .cmp(&a.in_cloud)
            .then_with(|| b.sitelinks.cmp(&a.sitelinks))
    });

    // Merge local/cloud hits first, enriching missing fields from Wikidata matches
    let mut merged: Vec<LuminaryEntityCandidate> = Vec::new();
    let mut used_qids: HashSet<String> = HashSet::new();
    let mut used_names: HashSet<String> = HashSet::new();

    for mut local in local_hits {
        if let Some(wk) = wiki_candidates.iter().find(|w| {
            (!local.qid.is_empty() && w.qid == local.qid)
                || w.name.eq_ignore_ascii_case(&local.name)
                || (!local.name_en.is_empty() && w.name_en.eq_ignore_ascii_case(&local.name_en))
        }) {
            if local.qid.is_empty() {
                local.qid = wk.qid.clone();
            }
            if local.birth_year.is_none() {
                local.birth_year = wk.birth_year;
            }
            if local.death_year.is_none() {
                local.death_year = wk.death_year;
            }
            if local.sitelinks == 0 {
                local.sitelinks = wk.sitelinks;
            }
            if local.avatar_url.is_none() {
                local.avatar_url = wk.avatar_url.clone();
            }
            if local.official_sources.is_empty() {
                local.official_sources = wk.official_sources.clone();
            }
        }
        if !local.qid.is_empty() {
            used_qids.insert(local.qid.clone());
        }
        used_names.insert(local.name.to_ascii_lowercase());
        if !local.name_en.is_empty() {
            used_names.insert(local.name_en.to_ascii_lowercase());
        }
        merged.push(local);
    }

    for wk in wiki_candidates {
        if (!wk.qid.is_empty() && used_qids.contains(&wk.qid))
            || used_names.contains(&wk.name.to_ascii_lowercase())
            || (!wk.name_en.is_empty() && used_names.contains(&wk.name_en.to_ascii_lowercase()))
        {
            continue;
        }
        used_qids.insert(wk.qid.clone());
        merged.push(wk);
    }

    merged.truncate(max_items);

    Ok(json!({
        "query": trimmed,
        "candidates": merged,
    }))
}

pub async fn resolve_best_single_entity(
    name: &str,
    name_en: &str,
    qid: Option<&str>,
    require_exact_name_match: bool,
) -> Option<LuminaryEntityCandidate> {
    if let Some(q) = qid.map(str::trim).filter(|q| is_valid_qid(q)) {
        let map = wb_get_entities(&[q.to_string()], "labels|descriptions|aliases|claims|sitelinks").await;
        if let Some(ent) = map.get(q) {
            if let Some((cand, _)) = parse_wikidata_entity(q, ent) {
                return Some(cand);
            }
        }
    }

    let name_trim = name.trim();
    let en_trim = name_en.trim();
    let mut search_ids: Vec<String> = Vec::new();
    let mut seen = HashSet::new();

    if !en_trim.is_empty() && !name_trim.is_empty() && !en_trim.eq_ignore_ascii_case(name_trim) {
        let (a, b) = tokio::join!(
            wb_search_entities(en_trim, "en", 4),
            wb_search_entities(name_trim, "zh", 4),
        );
        for id in a.into_iter().chain(b.into_iter()) {
            if seen.insert(id.clone()) {
                search_ids.push(id);
                if search_ids.len() >= 5 {
                    break;
                }
            }
        }
    } else if !en_trim.is_empty() {
        for id in wb_search_entities(en_trim, "en", 4).await {
            if seen.insert(id.clone()) {
                search_ids.push(id);
            }
        }
    } else if !name_trim.is_empty() {
        let (a, b) = tokio::join!(
            wb_search_entities(name_trim, "zh", 4),
            wb_search_entities(name_trim, "en", 4),
        );
        for id in a.into_iter().chain(b.into_iter()) {
            if seen.insert(id.clone()) {
                search_ids.push(id);
                if search_ids.len() >= 5 {
                    break;
                }
            }
        }
    }

    if search_ids.is_empty() {
        return None;
    }

    let entities = wb_get_entities(&search_ids, "labels|descriptions|aliases|claims|sitelinks").await;
    let mut humans: Vec<(bool, LuminaryEntityCandidate)> = Vec::new();
    let target_zh = name_trim.to_ascii_lowercase();
    let target_en = en_trim.to_ascii_lowercase();

    for id in &search_ids {
        let Some(ent) = entities.get(id) else { continue };
        let Some((cand, is_human)) = parse_wikidata_entity(id, ent) else {
            continue;
        };
        if !is_human {
            continue;
        }
        let exact = (!target_zh.is_empty()
            && (cand.name.eq_ignore_ascii_case(&target_zh)
                || cand.name_en.eq_ignore_ascii_case(&target_zh)
                || cand.aliases.iter().any(|a| a.eq_ignore_ascii_case(&target_zh))))
            || (!target_en.is_empty()
                && (cand.name.eq_ignore_ascii_case(&target_en)
                    || cand.name_en.eq_ignore_ascii_case(&target_en)
                    || cand.aliases.iter().any(|a| a.eq_ignore_ascii_case(&target_en))));
        humans.push((exact, cand));
    }

    if humans.is_empty() {
        return None;
    }
    humans.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.sitelinks.cmp(&a.1.sitelinks)));
    let (is_exact, best) = humans.into_iter().next()?;
    if require_exact_name_match && !is_exact {
        return None;
    }
    Some(best)
}

async fn fetch_sitelinks_for_qid(qid: &str) -> ParsedWikiSitelinks {
    let map = wb_get_entities(&[qid.to_string()], "sitelinks").await;
    let Some(sl) = map.get(qid).and_then(|e| e.get("sitelinks")).and_then(Value::as_object) else {
        return ParsedWikiSitelinks::default();
    };
    ParsedWikiSitelinks {
        zh_title: sl
            .get("zhwiki")
            .and_then(|v| v.get("title"))
            .and_then(Value::as_str)
            .map(String::from),
        en_title: sl
            .get("enwiki")
            .and_then(|v| v.get("title"))
            .and_then(Value::as_str)
            .map(String::from),
    }
}

fn is_usable_wiki_image_url(raw: &str, width: Option<u64>) -> bool {
    let u = raw.trim();
    if u.is_empty() {
        return false;
    }
    let low = u.to_ascii_lowercase();
    if !low.starts_with("http://") && !low.starts_with("https://") {
        return false;
    }
    if let Some(w) = width {
        if w > 0 && w < 320 {
            return false;
        }
    }
    let bad_ext = [".svg", ".ico", ".gif", ".tif", ".tiff", ".pdf", ".ogg", ".ogv", ".webm", ".mp4"];
    if bad_ext.iter().any(|e| low.ends_with(e) || low.contains(&format!("{e}?"))) {
        return false;
    }
    let filename = low.rsplit('/').next().unwrap_or(&low);
    let bad_tokens = [
        "commons-logo", "wikimedia-logo", "wikimedia_logo", "wikipedia-logo",
        "wikipedia_logo", "edit-clear", "question_book", "ambox", "crystal_clear",
        "nuvola_", "flag_of_", "coat_of_arms", "map_of_", "location_map",
        "icon", "logo", "signature", "autograph", "wikiquote", "wikisource",
        "wikicommons", "speakerlink", "loudspeaker", "symbol_",
    ];
    !bad_tokens.iter().any(|t| filename.contains(t))
}

fn normalize_media_url(raw: &str) -> String {
    let t = raw.trim();
    if let Some(rest) = t.strip_prefix("//") {
        format!("https://{rest}")
    } else {
        t.to_string()
    }
}

async fn fetch_single_wiki_lang(lang: &str, title: &str) -> Option<WikiBundle> {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return None;
    }
    let api = format!(
        "https://{lang}.wikipedia.org/w/api.php?action=query&format=json&redirects=1&prop=extracts|pageimages&explaintext=1&exchars=9000&piprop=original|thumbnail&pithumbsize=960&titles={}",
        urlencoding::encode(clean_title),
    );
    let client = http_client::client();
    let resp = client
        .get(&api)
        .header("User-Agent", WIKIDATA_USER_AGENT)
        .timeout(Duration::from_secs(7))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: Value = resp.json().await.ok()?;
    let pages = body.pointer("/query/pages")?.as_object()?;
    let (page_id, page) = pages.iter().next()?;
    if page_id == "-1" || page.get("missing").is_some() {
        return None;
    }
    let resolved_title = page
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or(clean_title)
        .to_string();
    let extract = page
        .get("extract")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if extract.chars().count() < 80 {
        return None;
    }

    let lead_image = page
        .pointer("/thumbnail/source")
        .or_else(|| page.pointer("/original/source"))
        .and_then(Value::as_str)
        .map(normalize_media_url)
        .filter(|u| is_usable_wiki_image_url(u, None));

    let mut gallery_images: Vec<String> = Vec::new();
    let mut seen_imgs: HashSet<String> = HashSet::new();
    if let Some(ref lead) = lead_image {
        seen_imgs.insert(lead.clone());
        gallery_images.push(lead.clone());
    }

    let media_api = format!(
        "https://{lang}.wikipedia.org/api/rest_v1/page/media-list/{}",
        urlencoding::encode(&resolved_title.replace(' ', "_")),
    );
    if let Ok(m_resp) = client
        .get(&media_api)
        .header("User-Agent", WIKIDATA_USER_AGENT)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        if m_resp.status().is_success() {
            if let Ok(m_body) = m_resp.json::<Value>().await {
                if let Some(items) = m_body.get("items").and_then(Value::as_array) {
                    for item in items {
                        if gallery_images.len() >= 5 {
                            break;
                        }
                        if item.get("type").and_then(Value::as_str) != Some("image") {
                            continue;
                        }
                        let width = item
                            .pointer("/original/width")
                            .and_then(Value::as_u64)
                            .or_else(|| {
                                item.get("srcset")
                                    .and_then(Value::as_array)
                                    .and_then(|arr| arr.last())
                                    .and_then(|s| s.get("width"))
                                    .and_then(Value::as_u64)
                            });
                        let src = item
                            .get("srcset")
                            .and_then(Value::as_array)
                            .and_then(|arr| arr.last())
                            .and_then(|s| s.get("src"))
                            .and_then(Value::as_str)
                            .or_else(|| item.pointer("/original/source").and_then(Value::as_str));
                        let Some(raw_src) = src else { continue };
                        let norm = normalize_media_url(raw_src);
                        if !is_usable_wiki_image_url(&norm, width) {
                            continue;
                        }
                        if seen_imgs.insert(norm.clone()) {
                            gallery_images.push(norm);
                        }
                    }
                }
            }
        }
    }

    let paragraphs: Vec<String> = extract
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect();
    let url = format!(
        "https://{lang}.wikipedia.org/wiki/{}",
        urlencoding::encode(&resolved_title.replace(' ', "_"))
    );
    Some(WikiBundle {
        title: resolved_title,
        url,
        extract,
        paragraphs,
        lead_image,
        gallery_images,
    })
}

pub async fn fetch_wikipedia_dossier_bundle(
    name: &str,
    name_en: &str,
    qid: Option<&str>,
) -> Option<WikiBundle> {
    let sitelinks = if let Some(q) = qid.map(str::trim).filter(|q| is_valid_qid(q)) {
        fetch_sitelinks_for_qid(q).await
    } else {
        ParsedWikiSitelinks::default()
    };

    let zh_title = sitelinks
        .zh_title
        .or_else(|| (!name.trim().is_empty()).then(|| name.trim().to_string()));
    let en_title = sitelinks
        .en_title
        .or_else(|| (!name_en.trim().is_empty()).then(|| name_en.trim().to_string()));

    let (zh_res, en_res) = tokio::join!(
        async {
            match zh_title {
                Some(ref t) => fetch_single_wiki_lang("zh", t).await,
                None => None,
            }
        },
        async {
            match en_title {
                Some(ref t) => fetch_single_wiki_lang("en", t).await,
                None => None,
            }
        },
    );

    match (zh_res, en_res) {
        (Some(mut zh), Some(en)) => {
            if zh.extract.chars().count() < 300 && en.extract.chars().count() >= 300 {
                // Keep richer English extract and merge gallery images
                let mut merged = en;
                for img in zh.gallery_images {
                    if merged.gallery_images.len() < 5 && !merged.gallery_images.contains(&img) {
                        merged.gallery_images.push(img);
                    }
                }
                if merged.lead_image.is_none() {
                    merged.lead_image = zh.lead_image;
                }
                Some(merged)
            } else {
                for img in en.gallery_images {
                    if zh.gallery_images.len() < 5 && !zh.gallery_images.contains(&img) {
                        zh.gallery_images.push(img);
                    }
                }
                if zh.lead_image.is_none() {
                    zh.lead_image = en.lead_image;
                }
                Some(zh)
            }
        }
        (Some(zh), None) => Some(zh),
        (None, Some(en)) => Some(en),
        (None, None) => None,
    }
}

fn is_trailing_noise_heading(heading: &str) -> bool {
    let low = heading.trim().to_ascii_lowercase();
    [
        "see also", "references", "external links", "further reading", "notes", "bibliography",
        "sources", "footnotes", "citations",
        "参见", "参看", "参考资料", "参考文献", "注释", "外部链接", "延伸阅读", "扩展阅读", "来源",
    ]
    .iter()
    .any(|k| low == *k)
}

pub fn build_baseline_dossier_from_wiki(
    bundle: &WikiBundle,
    person_name: &str,
    now_ms: i64,
) -> LuminaryDossier {
    let mut intro_paras: Vec<String> = Vec::new();
    let mut sections: Vec<(String, Vec<String>)> = Vec::new();
    let mut current_heading: Option<String> = None;
    let mut current_paras: Vec<String> = Vec::new();

    for raw_line in bundle.extract.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(caps) = WIKI_HEADING_RE.captures(line) {
            let heading = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("").to_string();
            if is_trailing_noise_heading(&heading) {
                break;
            }
            if let Some(prev_h) = current_heading.take() {
                if !current_paras.is_empty() {
                    sections.push((prev_h, std::mem::take(&mut current_paras)));
                }
            }
            if !heading.is_empty() {
                current_heading = Some(heading);
            }
            continue;
        }
        if line.chars().count() < 20 {
            continue;
        }
        if current_heading.is_none() {
            intro_paras.push(line.to_string());
        } else {
            current_paras.push(line.to_string());
        }
    }
    if let Some(prev_h) = current_heading {
        if !current_paras.is_empty() {
            sections.push((prev_h, current_paras));
        }
    }

    let summary: Vec<String> = intro_paras.iter().take(3).cloned().collect();
    let mut chapters: Vec<LuminaryFeatureChapter> = Vec::new();

    let mut image_pool: Vec<String> = bundle.gallery_images.clone();
    if let Some(ref lead) = bundle.lead_image {
        if !image_pool.contains(lead) {
            image_pool.insert(0, lead.clone());
        }
    }

    for (heading, paras) in sections.into_iter().take(3) {
        let clean_paras: Vec<String> = paras.into_iter().take(3).collect();
        if clean_paras.is_empty() {
            continue;
        }
        let img = image_pool.get(chapters.len()).cloned();
        let caption = img.as_ref().map(|_| format!("{} · 维基共享资源", bundle.title));
        chapters.push(LuminaryFeatureChapter {
            heading,
            lead: None,
            paragraphs: clean_paras,
            pull_quote: None,
            image_url: img,
            image_caption: caption,
        });
    }

    // If wiki article had no section headings, split remaining intro paragraphs into 1 chapter
    if chapters.is_empty() && intro_paras.len() > 2 {
        let body: Vec<String> = intro_paras.iter().skip(2).take(3).cloned().collect();
        if !body.is_empty() {
            let img = image_pool.first().cloned();
            let caption = img.as_ref().map(|_| format!("{} · 维基共享资源", bundle.title));
            chapters.push(LuminaryFeatureChapter {
                heading: "生平与背景".to_string(),
                lead: None,
                paragraphs: body,
                pull_quote: None,
                image_url: img,
                image_caption: caption,
            });
        }
    } else if chapters.is_empty() && !summary.is_empty() {
        let img = image_pool.first().cloned();
        let caption = img.as_ref().map(|_| format!("{} · 维基共享资源", bundle.title));
        chapters.push(LuminaryFeatureChapter {
            heading: "人物概览".to_string(),
            lead: None,
            paragraphs: summary.clone(),
            pull_quote: None,
            image_url: img,
            image_caption: caption,
        });
    }

    let safe_name = person_name.trim().replace('"', "'");
    let final_summary = if summary.is_empty() {
        bundle.paragraphs.iter().take(2).cloned().collect()
    } else {
        summary
    };

    LuminaryDossier {
        metrics: Vec::new(),
        summary: final_summary,
        mental_models: Vec::new(),
        mermaid_title: format!("{safe_name} · 核心脉络"),
        mermaid_code: format!(
            "flowchart LR\n  A[\"{safe_name}\"] --> B[\"代表作品与访谈\"]\n  B --> C[\"核心思想沉淀\"]\n  C --> D[\"持续影响与实践\"]"
        ),
        source_url: Some(bundle.url.clone()),
        ai_generated: false,
        updated_at: now_ms,
        feature_lead: None,
        feature_read_time: Some("约 3 分钟".to_string()),
        feature_chapters: chapters,
    }
}

pub fn spawn_demand_ping(rss_origin: String, qid: String, label: String) {
    if !is_valid_qid(&qid) {
        return;
    }
    let clean_origin = rss_origin.trim().trim_end_matches('/').to_string();
    let url = format!("{clean_origin}/api/luminaries/demand");
    tokio::spawn(async move {
        let _ = http_client::client()
            .post(&url)
            .timeout(Duration::from_secs(3))
            .json(&json!({
                "qid": qid,
                "label": label,
                "lang": "zh",
            }))
            .send()
            .await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_wikidata_entity_classic_martial_artist() {
        let entity = json!({
            "labels": {
                "zh-cn": { "value": "李小龙" },
                "en": { "value": "Bruce Lee" }
            },
            "descriptions": {
                "zh": { "value": "美籍华人武术家与演员" },
                "en": { "value": "Hong Kong-American martial artist and actor" }
            },
            "aliases": {
                "zh": [{ "value": "李振藩" }, { "value": "李小龙" }],
                "en": [{ "value": "Lee Jun-fan" }]
            },
            "claims": {
                "P31": [{ "mainsnak": { "datavalue": { "value": { "id": "Q5" } } } }],
                "P569": [{ "mainsnak": { "datavalue": { "value": { "time": "+1940-11-27T00:00:00Z" } } } }],
                "P570": [{ "mainsnak": { "datavalue": { "value": { "time": "+1973-07-20T00:00:00Z" } } } }],
                "P106": [{ "mainsnak": { "datavalue": { "value": { "id": "Q33999" } } } }],
                "P18": [{ "mainsnak": { "datavalue": { "value": "Bruce Lee 1973.jpg" } } }],
                "P856": [{ "mainsnak": { "datavalue": { "value": "https://brucelee.com" } } }],
                "P2002": [{ "mainsnak": { "datavalue": { "value": "@brucelee" } } }],
                "P2397": [{ "mainsnak": { "datavalue": { "value": "UC123456" } } }]
            },
            "sitelinks": {
                "zhwiki": { "title": "李小龙" },
                "enwiki": { "title": "Bruce Lee" }
            }
        });

        let (cand, is_human) = parse_wikidata_entity("Q16397", &entity).unwrap();
        assert!(is_human);
        assert_eq!(cand.qid, "Q16397");
        assert_eq!(cand.name, "李小龙");
        assert_eq!(cand.name_en, "Bruce Lee");
        assert_eq!(cand.birth_year, Some(1940));
        assert_eq!(cand.death_year, Some(1973));
        assert_eq!(cand.status, "classic");
        assert_eq!(cand.domain, "builders-thinkers");
        assert_eq!(cand.sitelinks, 2);
        assert!(cand.aliases.contains(&"李振藩".to_string()));
        assert!(cand.aliases.contains(&"Lee Jun-fan".to_string()));
        assert!(!cand.aliases.contains(&"李小龙".to_string()));
        assert_eq!(
            cand.avatar_url.as_deref(),
            Some("https://commons.wikimedia.org/wiki/Special:FilePath/Bruce_Lee_1973.jpg?width=400")
        );
        assert!(cand.official_sources.iter().any(|s| s.platform == "website" && s.url == "https://brucelee.com"));
        assert!(cand.official_sources.iter().any(|s| s.platform == "x" && s.url == "https://x.com/brucelee"));
        assert!(cand.official_sources.iter().any(|s| s.platform == "youtube" && s.url == "https://www.youtube.com/channel/UC123456"));
        assert!(cand.official_sources.iter().any(|s| s.platform == "wikipedia" && s.url.contains("zh.wikipedia.org")));
        assert!(cand.official_sources.iter().any(|s| s.platform == "wikipedia" && s.url.contains("en.wikipedia.org")));
    }

    #[test]
    fn parse_wikidata_entity_active_ai_and_invest_domains() {
        let ai_entity = json!({
            "labels": { "en": { "value": "Andrej Karpathy" } },
            "descriptions": { "en": { "value": "Slovak-Canadian computer scientist and AI researcher" } },
            "claims": {
                "P31": [{ "mainsnak": { "datavalue": { "value": { "id": "Q5" } } } }],
                "P569": [{ "mainsnak": { "datavalue": { "value": { "time": "+1986-10-23T00:00:00Z" } } } }],
                "P106": [{ "mainsnak": { "datavalue": { "value": { "id": "Q82594" } } } }]
            },
            "sitelinks": { "enwiki": { "title": "Andrej Karpathy" } }
        });
        let (ai_cand, is_human) = parse_wikidata_entity("Q104839481", &ai_entity).unwrap();
        assert!(is_human);
        assert_eq!(ai_cand.status, "active");
        assert_eq!(ai_cand.death_year, None);
        assert_eq!(ai_cand.domain, "ai-tech");

        let inv_entity = json!({
            "labels": { "en": { "value": "Howard Marks" } },
            "descriptions": { "en": { "value": "American investor and writer" } },
            "claims": {
                "P31": [{ "mainsnak": { "datavalue": { "value": { "id": "Q5" } } } }],
                "P106": [{ "mainsnak": { "datavalue": { "value": { "id": "Q557880" } } } }]
            },
            "sitelinks": {}
        });
        let (inv_cand, _) = parse_wikidata_entity("Q5920321", &inv_entity).unwrap();
        assert_eq!(inv_cand.domain, "business-invest");

        let lead_entity = json!({
            "labels": { "en": { "value": "Winston Churchill" } },
            "descriptions": { "en": { "value": "Prime Minister of the United Kingdom" } },
            "claims": {
                "P31": [{ "mainsnak": { "datavalue": { "value": { "id": "Q5" } } } }],
                "P570": [{ "mainsnak": { "datavalue": { "value": { "time": "+1965-01-24T00:00:00Z" } } } }],
                "P106": [{ "mainsnak": { "datavalue": { "value": { "id": "Q82955" } } } }]
            },
            "sitelinks": {}
        });
        let (lead_cand, _) = parse_wikidata_entity("Q8016", &lead_entity).unwrap();
        assert_eq!(lead_cand.domain, "leadership-state");
        assert_eq!(lead_cand.status, "classic");
    }

    #[test]
    fn build_baseline_dossier_from_wiki_structures_sections_and_stops_at_references() {
        let bundle = WikiBundle {
            title: "李小龙".to_string(),
            url: "https://zh.wikipedia.org/wiki/%E6%9D%8E%E5%B0%8F%E9%BE%99".to_string(),
            extract: "李小龙（1940年11月27日—1973年7月20日），原名李振藩，是一位具有国际影响力的武术家与电影演员。\n\n他创立了截拳道，并推动了香港功夫片走向世界。\n\n== 早年经历 ==\n李小龙出生于美国旧金山，幼年在香港成长并随叶问学习咏春拳。\n\n== 截拳道哲学 ==\n他提出「以无法为有法，以无限为有限」的格斗理念，强调实用性与跨门派吸收。\n\n== 参考资料 ==\n这里是不应出现的参考文献条目内容。".to_string(),
            paragraphs: Vec::new(),
            lead_image: Some("https://upload.wikimedia.org/wikipedia/commons/a/a1/Bruce_Lee.jpg".to_string()),
            gallery_images: vec![
                "https://upload.wikimedia.org/wikipedia/commons/a/a1/Bruce_Lee.jpg".to_string(),
                "https://upload.wikimedia.org/wikipedia/commons/b/b2/Bruce_Lee_2.jpg".to_string(),
            ],
        };

        let dossier = build_baseline_dossier_from_wiki(&bundle, "李小龙", 1700000000000);
        assert!(!dossier.ai_generated);
        assert_eq!(dossier.summary.len(), 2);
        assert_eq!(dossier.feature_chapters.len(), 2);
        assert_eq!(dossier.feature_chapters[0].heading, "早年经历");
        assert_eq!(dossier.feature_chapters[1].heading, "截拳道哲学");
        assert_eq!(
            dossier.feature_chapters[0].image_url.as_deref(),
            Some("https://upload.wikimedia.org/wikipedia/commons/a/a1/Bruce_Lee.jpg")
        );
        assert_eq!(
            dossier.feature_chapters[1].image_url.as_deref(),
            Some("https://upload.wikimedia.org/wikipedia/commons/b/b2/Bruce_Lee_2.jpg")
        );
        assert_eq!(dossier.source_url.as_deref(), Some(bundle.url.as_str()));
        assert!(dossier.mermaid_code.contains("flowchart LR"));
        assert!(!dossier
            .feature_chapters
            .iter()
            .any(|c| c.heading.contains("参考资料")));
    }

    #[test]
    fn valid_qid_and_image_filters() {
        assert!(is_valid_qid("Q16397"));
        assert!(!is_valid_qid("Q0"));
        assert!(!is_valid_qid("12345"));
        assert!(!is_valid_qid("Q12abc"));

        assert!(is_usable_wiki_image_url(
            "https://upload.wikimedia.org/wikipedia/commons/a/ab/Portrait.jpg",
            Some(800)
        ));
        assert!(!is_usable_wiki_image_url(
            "https://upload.wikimedia.org/wikipedia/commons/a/ab/Icon.svg",
            Some(800)
        ));
        assert!(!is_usable_wiki_image_url(
            "https://upload.wikimedia.org/wikipedia/commons/a/ab/Small.jpg",
            Some(120)
        ));
        assert!(!is_usable_wiki_image_url(
            "https://upload.wikimedia.org/wikipedia/commons/a/ab/Flag_of_China.png",
            Some(800)
        ));
    }
}
