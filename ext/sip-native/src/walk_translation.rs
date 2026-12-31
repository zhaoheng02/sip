/**
 * [INPUT]: SubCast 的 SQLite 译文缓存、分片工具、免费翻译、目标语种偏好和指定模型。
 * [OUTPUT]: 按全局译文语种（简体/繁体，默认跟随界面）隔离缓存键并生成对应 AI 提示词。按本书术语表翻译段落。简报复用免费翻译的缓存键。translate 按需返回漫步标题和摘要的中文译文；translate_lines_batch、translate_paragraphs 与 translate_titles_with_llm 提供 AI 优先+Google 兜底的并发分批翻译（支持 cacheOnly 只查缓存、engineMode="fast" 免费初译、逐段 tiers 与 aiReady 探测）。
 * [POS]: 漫步、文章、PDF 双语重排与评论共用。逐片缓存，支持分批并发与按段回填。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::state::SipState;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use subcast_core::{
    ai,
    ctx::{CoreCtx, NoopSink},
    db, llm,
    model::{Segment, short_hash},
    ops, settings, translate::{self as core_translate, LineParts, request_groups},
};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio::time::timeout;

fn usable(text: &str, original: &str) -> bool {
    text.trim() != original.trim() && text.chars().any(|c| ('一'..='鿿').contains(&c))
}

pub(crate) fn effective_translation_target(state: &SipState) -> &'static str {
    let sip = state.rss_read().get_sip_settings();
    effective_translation_target_from(
        &sip.translation_target_lang,
        &sip.ui_language,
        &sip.resolved_ui_language,
        Some(&state.subcast),
    )
}

fn effective_translation_target_from(
    explicit_target: &str,
    ui_language: &str,
    resolved_ui_language: &str,
    subcast: Option<&CoreCtx>,
) -> &'static str {
    match explicit_target.trim().to_ascii_lowercase().as_str() {
        "zh-tw" | "zh-hant" | "zh-hk" | "zh-mo" | "zh-hant-tw" | "zh-hant-hk" => "zh-TW",
        "zh-cn" | "zh-hans" | "zh-sg" | "zh-hans-cn" => "zh-CN",
        _ => {
            if subcast_core::shared::normalize_zh_lang(ui_language) == Some("zh-TW") {
                return "zh-TW";
            }
            let ui_trimmed = ui_language.trim();
            if ui_trimmed.is_empty() || ui_trimmed.eq_ignore_ascii_case("system") {
                if subcast_core::shared::normalize_zh_lang(resolved_ui_language) == Some("zh-TW") {
                    return "zh-TW";
                }
                if let Some(ctx) = subcast {
                    let fallback = ops::preferred_ui_lang(ctx, None);
                    if subcast_core::shared::normalize_zh_lang(&fallback) == Some("zh-TW") {
                        return "zh-TW";
                    }
                }
            }
            "zh-CN"
        }
    }
}

pub(crate) fn cache_key_for(text: &str, target: &str) -> String {
    // 与 ops::translate_texts 及共享字幕缓存保持相同的键（zh-CN 保持向后兼容）。
    short_hash(&format!("{target}|{text}"), 24)
}

pub(crate) fn cache_key(text: &str) -> String {
    cache_key_for(text, "zh-CN")
}

fn ai_cache_key_for(text: &str, precision: bool, target: &str) -> String {
    // 独立的 AI 语境高质量译文缓存键，精翻模式、标准模式与简繁语种分桶缓存，避免互污染。
    if precision {
        short_hash(&format!("bilingual-ai-v3-precision|{target}|{text}"), 24)
    } else {
        short_hash(&format!("bilingual-ai-v2|{target}|{text}"), 24)
    }
}

#[cfg(test)]
fn ai_cache_key(text: &str, precision: bool) -> String {
    ai_cache_key_for(text, precision, "zh-CN")
}

fn glossary_hash(glossary: &[(String, String)]) -> String {
    if glossary.is_empty() {
        return String::new();
    }
    let mut pairs: Vec<String> = glossary
        .iter()
        .map(|(en, zh)| format!("{}={}", en.trim().to_ascii_lowercase(), zh.trim()))
        .collect();
    pairs.sort();
    short_hash(&pairs.join("|"), 10)
}

fn ai_cache_key_with_glossary_for(
    text: &str,
    precision: bool,
    g_hash: &str,
    target: &str,
) -> String {
    if g_hash.is_empty() {
        ai_cache_key_for(text, precision, target)
    } else if precision {
        short_hash(
            &format!("bilingual-ai-v3-precision|g:{g_hash}|{target}|{text}"),
            24,
        )
    } else {
        short_hash(&format!("bilingual-ai-v2|g:{g_hash}|{target}|{text}"), 24)
    }
}

#[cfg(test)]
fn ai_cache_key_with_glossary(text: &str, precision: bool, g_hash: &str) -> String {
    ai_cache_key_with_glossary_for(text, precision, g_hash, "zh-CN")
}

fn format_glossary_prompt(glossary: &[(String, String)]) -> String {
    if glossary.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = glossary
        .iter()
        .take(60)
        .map(|(en, zh)| format!("- {en} -> {zh}"))
        .collect();
    format!("术语对照表（翻译时请严格保持译法一致）：\n{}\n", lines.join("\n"))
}

fn apply_glossary_fallback(text: &str, glossary: &[(String, String)]) -> String {
    let mut out = text.to_string();
    for (en, zh) in glossary {
        let term = en.trim();
        let repl = zh.trim();
        if term.len() < 2 || repl.is_empty() {
            continue;
        }
        let pat = format!(r"(?i)\b{}\b", regex::escape(term));
        if let Ok(re) = regex::Regex::new(&pat) {
            out = re.replace_all(&out, repl).into_owned();
        }
    }
    out
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum Engine {
    Google,
    Model,
}
use Engine::{Google, Model};

fn bilingual_engines(cfg: &Value) -> &'static [Engine] {
    match cfg["bilingualTranslateMode"].as_str() {
        Some("google") => &[Google],
        Some("llm" | "ai") => &[Model, Google],
        Some("auto") => &[Model, Google],
        _ => match cfg["translateMode"].as_str() {
            Some("google")
                if cfg["bilingualProvider"]
                    .as_str()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty() =>
            {
                &[Google]
            }
            Some("llm" | "ai") => &[Model, Google],
            _ if cfg["bilingualProvider"]
                .as_str()
                .is_some_and(|p| !p.trim().is_empty())
                || cfg["translateProvider"]
                    .as_str()
                    .is_some_and(|p| !p.trim().is_empty()) =>
            {
                &[Model, Google]
            }
            _ => &[Google, Model],
        },
    }
}

async fn model_lines(state: &SipState, lines: &[String], target: &str) -> Option<Vec<String>> {
    let ctx = &state.subcast;
    let provider = resolve_bilingual_ai_provider(ctx)?;
    let segments: Vec<_> = lines
        .iter()
        .map(|text| Segment {
            text: text.clone(),
            start: 0.,
            end: 0.,
            words: None,
            speaker: None,
        })
        .collect();
    let batch = ai::Batch {
        ids: (0..lines.len()).collect(),
    };
    let mut translated = ai::translate_batch(
        ctx, &provider, &segments, &batch, "", "", None, target, false, &NoopSink,
    )
    .await
    .ok()?;
    Some(
        batch
            .ids
            .iter()
            .map(|id| translated.remove(id).unwrap_or_default())
            .collect(),
    )
}

pub async fn translate(state: &SipState, payload: &Value) -> Value {
    let ctx = &state.subcast;
    let target = effective_translation_target(state);
    let title_blob_key = if target == "zh-TW" { "title-zh-tw" } else { "title-zh" };
    let id = payload["id"].as_str().unwrap_or("");
    let fields = ["title", "summary"];
    let mut out = json!({});
    let mut pending = Vec::new();
    {
        let conn = ctx.db.lock();
        for key in fields {
            let text = payload[key].as_str().unwrap_or("").trim();
            if text.is_empty() || text.chars().count() > 1000 {
                continue;
            }
            let cached = db::tr_get(&conn, &cache_key_for(text, target))
                .ok()
                .flatten()
                .or_else(|| {
                    if key == "title" && !id.is_empty() {
                        db::get_blob(&conn, id, title_blob_key).ok().flatten()
                    } else {
                        None
                    }
                });
            if let Some(zh) = cached.filter(|s| usable(s, text)) {
                out[key] = Value::String(zh);
            } else {
                pending.push((key, text));
            }
        }
    }
    if pending.is_empty() {
        return out;
    }
    let cfg = settings::load_effective(ctx).unwrap_or_default();
    let ai_is_cli = resolve_bilingual_ai_provider(ctx)
        .is_some_and(|p| p.provider.protocol == "cli");
    for &engine in bilingual_engines(&cfg) {
        let lines: Vec<_> = pending.iter().map(|(_, s)| s.to_string()).collect();
        let limit = if engine == Google {
            17
        } else if ai_is_cli {
            45
        } else {
            20
        };
        let result = timeout(Duration::from_secs(limit), async {
            if engine == Model {
                model_lines(state, &lines, target).await
            } else {
                ops::translate_texts(ctx, &lines, Some(target)).await.ok()
            }
        })
        .await;
        let Ok(Some(translated)) = result else {
            continue;
        };
        let conn = ctx.db.lock();
        for (&(key, original), zh) in pending.iter().zip(translated) {
            let zh = zh.trim();
            if !usable(zh, original) {
                continue;
            }
            if engine == Model {
                let _ = db::tr_put(&conn, &cache_key_for(original, target), zh);
            }
            if key == "title" && !id.is_empty() {
                let _ = db::set_blob(&conn, id, title_blob_key, zh);
            }
            out[key] = Value::String(zh.into());
        }
        pending.retain(|(key, _)| out[*key].is_null());
        if pending.is_empty() {
            break;
        }
    }
    out
}

#[allow(dead_code)]
pub fn has_cjk_chars(s: &str) -> bool {
    s.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
}

fn resolve_bilingual_ai_provider(ctx: &CoreCtx) -> Option<settings::ResolvedProvider> {
    let s = settings::load_effective(ctx).ok()?;
    let has_bilingual = s["bilingualProvider"]
        .as_str()
        .is_some_and(|p| !p.trim().is_empty())
        || s["bilingualModel"]
            .as_str()
            .is_some_and(|m| !m.trim().is_empty());
    if has_bilingual {
        if let Ok(p) = crate::media::resolve_scenario_provider(
            ctx,
            "bilingualProvider",
            "bilingualModel",
            None,
            None,
        ) {
            if settings::provider_ready(&p) {
                return Some(p);
            }
        }
    }
    settings::resolve_translate_provider(ctx, None, None)
        .filter(settings::provider_ready)
        .or_else(|| {
            settings::resolve_default_provider(ctx, None, None)
                .ok()
                .filter(settings::provider_ready)
        })
        .or_else(|| {
            settings::resolve_chat_provider(ctx, None, None)
                .ok()
                .filter(settings::provider_ready)
        })
}

fn strip_markdown_fence(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(after_open) = trimmed.strip_prefix("```") {
        let body = after_open
            .split_once('\n')
            .map(|(_, rest)| rest)
            .unwrap_or(after_open);
        body.strip_suffix("```").unwrap_or(body).trim()
    } else {
        trimmed
    }
}

pub(crate) fn parse_llm_translation_array(raw: &str, expected: usize) -> Option<Vec<String>> {
    if expected == 0 {
        return Some(Vec::new());
    }
    let clean = strip_markdown_fence(raw);
    let val: Value = serde_json::from_str(clean)
        .or_else(|_| {
            // 容错：模型可能在 JSON 前后附带说明文字，提取最外层对象或数组
            let obj_slice = clean
                .find('{')
                .and_then(|s| clean.rfind('}').map(|e| &clean[s..=e]));
            let arr_slice = clean
                .find('[')
                .and_then(|s| clean.rfind(']').map(|e| &clean[s..=e]));
            obj_slice
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .or_else(|| arr_slice.and_then(|s| serde_json::from_str::<Value>(s).ok()))
                .ok_or(())
        })
        .ok()?;
    let arr = val
        .get("translations")
        .and_then(Value::as_array)
        .or_else(|| val.as_array())?;
    if arr.len() != expected {
        return None;
    }
    Some(
        arr.iter()
            .map(|v| v.as_str().unwrap_or("").trim().to_string())
            .collect(),
    )
}

async fn translate_paragraphs_with_llm(
    ctx: &CoreCtx,
    provider: &settings::ResolvedProvider,
    title: &str,
    author: &str,
    lines: &[String],
    precision: bool,
    glossary: &[(String, String)],
    target: &str,
) -> Option<Vec<String>> {
    if lines.is_empty() {
        return Some(Vec::new());
    }
    let is_tw = subcast_core::shared::normalize_zh_lang(target) == Some("zh-TW");
    if llm::needs_numbered_translation(&provider.provider) {
        return core_translate::translate_numbered(ctx, &provider.provider, lines, target, &NoopSink).await.ok();
    }
    let req_id = format!("bilingual-{}", short_hash(&lines.join("|"), 12));
    let ctx_header = match (author.trim().is_empty(), title.trim().is_empty()) {
        (false, false) => format!("上下文参考：作者 {author} · 标题「{title}」\n"),
        (false, true) => format!("上下文参考：作者 {author}\n"),
        (true, false) => format!("上下文参考：标题「{title}」\n"),
        (true, true) => String::new(),
    };
    let glossary_header = format_glossary_prompt(glossary);
    let system_prompt = if is_tw {
        if precision {
            "你是秉持「翻譯即改寫」理念的資深中文出版主譯，將輸入陣列中的每一項外文重鑄為地道、俐落、無翻譯腔的繁體中文（符合繁體閱讀習慣的用語與全形標點）：\n\
            1. 意合優先：徹底擺脫英語被動語態、冗長定語和抽象名詞堆砌，按母語中文的邏輯和語序重構句式；\n\
            2. 術語精準：技術/學術術語用繁體通行譯法；無公認譯法的專有名詞、產品名、代碼、URL、@handle 保留原文不加註釋；\n\
            3. 靜默校對：在內部完成「理解→初譯→去翻譯腔與漏譯校對」，嚴禁輸出任何思考過程或解釋；\n\
            4. 嚴格保持輸入陣列 1:1 逐項對應，不得合併或拆分，僅返回合法 JSON 物件：{\"translations\": [\"繁中1\", \"繁中2\", ...]}。"
        } else {
            "你是面向中文知識工作者的雙語出版編輯，請結合文章或貼文上下文，將輸入陣列中的每一項外文自然、準確、信達雅地翻譯成繁體中文（符合繁體閱讀習慣的用語與全形標點）：\n\
            1. 拒絕機械逐字直譯，保持術語、人名、產品名與代碼標識準確，URL、@handle 與符號保留原樣；\n\
            2. 嚴格保持輸入陣列的逐項 1:1 對應關係，不得合併或拆分數目；\n\
            3. 僅返回合法 JSON 物件：{\"translations\": [\"繁中1\", \"繁中2\", ...]}，陣列長度必須與輸入完全一致。"
        }
    } else if precision {
        "你是秉持「翻译即改写」理念的资深中文出版主译，将输入数组中的每一项外文重铸为地道、利落、无翻译腔的简体中文：\n\
        1. 意合优先：彻底摆脱英语被动语态、冗长定语和抽象名词堆砌，按母语中文的逻辑和语序重构句式；\n\
        2. 术语精准：技术/学术术语用行业通行译法；无公认译法的专有名词、产品名、代码、URL、@handle 保留原文不加注释；\n\
        3. 静默校对：在内部完成「理解→初译→去翻译腔与漏译校对」，严禁输出任何思考过程或解释；\n\
        4. 严格保持输入数组 1:1 逐项对应，不得合并或拆分，仅返回合法 JSON 对象：{\"translations\": [\"中文1\", \"中文2\", ...]}。"
    } else {
        "你是面向中文知识工作者的双语出版编辑，请结合文章或推文上下文，将输入数组中的每一项外文自然、准确、信达雅地翻译成简体中文：\n\
        1. 拒绝机械逐字直译，保持术语、人名、产品名与代码标识准确，URL、@handle 与符号保留原样；\n\
        2. 严格保持输入数组的逐项 1:1 对应关系，不得合并或拆分数目；\n\
        3. 仅返回合法 JSON 对象：{\"translations\": [\"中文1\", \"中文2\", ...]}，数组长度必须与输入完全一致。"
    };
    let numbered: Vec<Value> = lines
        .iter()
        .enumerate()
        .map(|(i, s)| json!({ "i": i, "text": s }))
        .collect();
    let user_prompt = format!(
        "{ctx_header}{glossary_header}请逐项翻译以下 {} 条内容，严格输出 {{\"translations\": [...]}}：\n{}",
        lines.len(),
        serde_json::to_string_pretty(&numbered).unwrap_or_default()
    );
    let raw = ops::llm_chat(
        ctx,
        &req_id,
        &provider.provider,
        system_prompt,
        &[llm::Message {
            role: "user".into(),
            content: user_prompt,
        }],
        Some(4096),
        Some(provider.provider.protocol == "openai" || provider.provider.protocol == "cli"),
        Some(true),
        &NoopSink,
    )
    .await
    .ok();

    if let Some(ans) = raw.as_deref() {
        if let Some(parsed) = parse_llm_translation_array(ans, lines.len()) {
            return Some(parsed);
        }
    }

    // 兜底：若模型未遵循 JSON 数组长度要求，回退到 batch 分段对齐引擎
    let segments: Vec<_> = lines
        .iter()
        .map(|text| Segment {
            text: text.clone(),
            start: 0.,
            end: 0.,
            words: None,
            speaker: None,
        })
        .collect();
    let batch = ai::Batch {
        ids: (0..lines.len()).collect(),
    };
    let mut translated = ai::translate_batch(
        ctx,
        provider,
        &segments,
        &batch,
        title,
        "",
        None,
        target,
        false,
        &NoopSink,
    )
    .await
    .ok()?;
    Some(
        batch
            .ids
            .iter()
            .map(|id| translated.remove(id).unwrap_or_default())
            .collect(),
    )
}

/// 批量翻译播客/视频/文章列表标题：保留品牌与人名专有名词、规范中英文及竖线空格，严格 1:1 对齐。
pub(crate) async fn translate_titles_with_llm(
    ctx: &CoreCtx,
    provider: &settings::ResolvedProvider,
    titles: &[String],
    target: &str,
) -> Option<Vec<String>> {
    if titles.is_empty() {
        return Some(Vec::new());
    }
    let is_tw = subcast_core::shared::normalize_zh_lang(target) == Some("zh-TW");
    if llm::needs_numbered_translation(&provider.provider)
        || (llm::is_hosted_index_translate(&provider.provider)
            && (titles.len() > core_translate::INDEX_TRANSLATE_BATCH_ITEMS
                || titles.iter().map(|s| s.chars().count()).sum::<usize>() > core_translate::INDEX_TRANSLATE_BATCH_CHARS))
    {
        return core_translate::translate_numbered(ctx, &provider.provider, titles, target, &NoopSink).await.ok();
    }
    let req_id = format!("titles-{}", short_hash(&titles.join("|"), 12));
    let system_prompt = if is_tw {
        "你是資深科技與人文媒體雙語編輯，請將輸入陣列中的每一條外文播客/影片/文章標題翻譯為自然、準確、簡潔的繁體中文標題（符合繁體閱讀習慣用語）：\n\
        1. 保留行業公認或無通譯的公司名、產品名、播客名、人名及縮寫（如 a16z、Databricks、Prime Intellect、Amca、Tacit Labs 等），不要生硬音譯或字面直譯；\n\
        2. 保留並規範分隔符號排版（如 ` | ` 兩側留空格），不要加引號、書名號或多餘解釋；\n\
        3. 嚴格保持輸入陣列的逐項 1:1 對應關係，不得合併、拆分或遺漏；\n\
        4. 僅返回合法 JSON 物件：{\"translations\": [\"繁中標題1\", \"繁中標題2\", ...]}，陣列長度必須與輸入完全一致。"
    } else {
        "你是资深科技与人文媒体双语编辑，请将输入数组中的每一条外文播客/视频/文章标题翻译为自然、准确、简洁的简体中文标题：\n\
        1. 保留行业公认或无通译的公司名、产品名、播客名、人名及缩写（如 a16z、Databricks、Prime Intellect、Amca、Tacit Labs 等），不要生硬音译或字面直译；\n\
        2. 保留并规范分隔符排版（如 ` | ` 两侧留空格），不要加引号、书名号或多余解释；\n\
        3. 严格保持输入数组的逐项 1:1 对应关系，不得合并、拆分或遗漏；\n\
        4. 仅返回合法 JSON 对象：{\"translations\": [\"中文标题1\", \"中文标题2\", ...]}，数组长度必须与输入完全一致。"
    };
    let numbered: Vec<Value> = titles
        .iter()
        .enumerate()
        .map(|(i, s)| json!({ "i": i, "text": s }))
        .collect();
    let user_prompt = format!(
        "请逐项翻译以下 {} 条列表标题，严格输出 {{\"translations\": [...]}}：\n{}",
        titles.len(),
        serde_json::to_string_pretty(&numbered).unwrap_or_default()
    );
    let raw = ops::llm_chat(
        ctx,
        &req_id,
        &provider.provider,
        system_prompt,
        &[llm::Message {
            role: "user".into(),
            content: user_prompt,
        }],
        Some(4096),
        Some(provider.provider.protocol == "openai" || provider.provider.protocol == "cli"),
        Some(true),
        &NoopSink,
    )
    .await
    .ok();

    if let Some(ans) = raw.as_deref() {
        if let Some(parsed) = parse_llm_translation_array(ans, titles.len()) {
            return Some(parsed);
        }
    }

    let segments: Vec<_> = titles
        .iter()
        .map(|text| Segment {
            text: text.clone(),
            start: 0.,
            end: 0.,
            words: None,
            speaker: None,
        })
        .collect();
    let batch = ai::Batch {
        ids: (0..titles.len()).collect(),
    };
    let mut translated = ai::translate_batch(
        ctx,
        provider,
        &segments,
        &batch,
        "",
        "",
        None,
        target,
        false,
        &NoopSink,
    )
    .await
    .ok()?;
    Some(
        batch
            .ids
            .iter()
            .map(|id| translated.remove(id).unwrap_or_default())
            .collect(),
    )
}

#[derive(Clone, Debug)]
pub(crate) struct TranslateBatchOptions<'a> {
    pub title: &'a str,
    pub author: &'a str,
    pub force: bool,
    pub cache_only: bool,
    pub engine_mode: Option<&'a str>,
    pub glossary: &'a [(String, String)],
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TranslateBatchResult {
    pub translations: Vec<Option<String>>,
    pub tiers: Vec<Option<String>>,
    pub engine: String,
    pub ai_ready: bool,
}

/// Shared AI-first + Google Translate fallback batch translator (with `bilingual-ai-v2` cache).
pub(crate) async fn translate_lines_batch(
    state: &SipState,
    title: &str,
    author: &str,
    raw_list: &[String],
    force: bool,
) -> (Vec<Option<String>>, String) {
    translate_lines_batch_with_glossary(state, title, author, raw_list, force, &[]).await
}

pub(crate) async fn translate_lines_batch_with_glossary(
    state: &SipState,
    title: &str,
    author: &str,
    raw_list: &[String],
    force: bool,
    glossary: &[(String, String)],
) -> (Vec<Option<String>>, String) {
    let res = translate_lines_batch_with_options(
        state,
        raw_list,
        TranslateBatchOptions {
            title,
            author,
            force,
            cache_only: false,
            engine_mode: None,
            glossary,
        },
    )
    .await;
    (res.translations, res.engine)
}

pub(crate) async fn translate_lines_batch_with_options(
    state: &SipState,
    raw_list: &[String],
    opts: TranslateBatchOptions<'_>,
) -> TranslateBatchResult {
    let ctx = &state.subcast;
    let cfg = settings::load_effective(ctx).unwrap_or_default();
    let force_google = cfg["bilingualTranslateMode"].as_str() == Some("google")
        || (cfg["bilingualTranslateMode"].as_str().is_none()
            && cfg["bilingualProvider"]
                .as_str()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
            && cfg["translateMode"].as_str() == Some("google"));
    let ai_provider = if force_google {
        None
    } else {
        resolve_bilingual_ai_provider(ctx)
    };
    let ai_ready = !force_google && ai_provider.is_some();

    if raw_list.is_empty() {
        return TranslateBatchResult {
            translations: Vec::new(),
            tiers: Vec::new(),
            engine: "cache".to_string(),
            ai_ready,
        };
    }

    let prefer_ai = ai_ready;
    let fast_mode = opts.engine_mode == Some("fast");
    let plan: &[Engine] = if fast_mode {
        &[Google]
    } else if ai_ready {
        &[Model, Google]
    } else {
        &[Google]
    };
    let precision = state.rss_read().get_sip_settings().bilingual_translate_style == "precision";
    let target = effective_translation_target(state);
    let g_hash = glossary_hash(opts.glossary);

    let hosted = ai_provider
        .as_ref()
        .is_some_and(|p| llm::is_hosted_index_translate(&p.provider));
    let chars = if hosted {
        core_translate::INDEX_TRANSLATE_BATCH_CHARS
    } else {
        2400
    };
    let parts = LineParts::new(raw_list, chars);
    let mut results: Vec<Option<String>> = vec![None; parts.texts.len()];
    let mut ai_flags: Vec<Option<String>> = vec![None; parts.texts.len()];
    let mut pending: Vec<(usize, String)> = Vec::new();
    let mut used_engine = "cache".to_string();

    {
        let conn = ctx.db.lock();
        for (idx, text) in parts.texts.iter().enumerate() {
            let trimmed = text.as_str();
            if !opts.force || opts.cache_only {
                let ai_hit = db::tr_get(
                    &conn,
                    &ai_cache_key_with_glossary_for(trimmed, precision, &g_hash, target),
                )
                .ok()
                .flatten()
                .filter(|s| usable(s, trimmed));
                if let Some(cached) = ai_hit {
                    results[idx] = Some(cached);
                    ai_flags[idx] = Some("1".to_string());
                    continue;
                }
                if opts.cache_only || fast_mode || !prefer_ai {
                    let free_hit = db::tr_get(&conn, &cache_key_for(trimmed, target))
                        .ok()
                        .flatten()
                        .map(|s| {
                            if !opts.glossary.is_empty() {
                                apply_glossary_fallback(s.trim(), opts.glossary)
                            } else {
                                s
                            }
                        })
                        .filter(|s| usable(s, trimmed));
                    if let Some(cached) = free_hit {
                        results[idx] = Some(cached);
                        continue;
                    }
                }
            }
            pending.push((idx, trimmed.to_string()));
        }
    }

    if !opts.cache_only && !pending.is_empty() {
        for &engine in plan {
            if pending.is_empty() {
                break;
            }
            let ai_is_cli = ai_provider
                .as_ref()
                .is_some_and(|p| p.provider.protocol == "cli");
            let concurrency = if engine == Model && ai_is_cli { 1 } else { 3 };
            let sem = Arc::new(Semaphore::new(concurrency));
            let texts: Vec<String> = pending.iter().map(|(_, text)| text.clone()).collect();
            let batch_chars = if engine == Model { chars } else { 10 * chars };
            let limit = if engine == Google {
                20
            } else if hosted {
                15
            } else if ai_is_cli {
                95
            } else {
                42
            };

            let mut join_set = JoinSet::new();
            let mut offset = 0;
            for group in request_groups(&texts, 10, batch_chars) {
                let chunk: Vec<(usize, String)> = pending[offset..offset + group.len()].to_vec();
                let lines: Vec<String> = group.to_vec();
                offset += group.len();

                let ctx_clone = Arc::clone(ctx);
                let sem_clone = Arc::clone(&sem);
                let prov_clone = ai_provider.clone();
                let title_owned = opts.title.to_string();
                let author_owned = opts.author.to_string();
                let glossary_owned: Vec<(String, String)> = opts.glossary.to_vec();

                join_set.spawn(async move {
                    let Ok(_permit) = sem_clone.acquire_owned().await else {
                        return (chunk, None);
                    };
                    let result = timeout(Duration::from_secs(limit), async {
                        if engine == Model {
                            if let Some(ref prov) = prov_clone {
                                translate_paragraphs_with_llm(
                                    &ctx_clone,
                                    prov,
                                    &title_owned,
                                    &author_owned,
                                    &lines,
                                    precision,
                                    &glossary_owned,
                                    target,
                                )
                                .await
                            } else {
                                None
                            }
                        } else {
                            ops::translate_texts(&ctx_clone, &lines, Some(target))
                                .await
                                .ok()
                        }
                    })
                    .await;
                    let translated = match result {
                        Ok(Some(v)) => Some(v),
                        _ => None,
                    };
                    (chunk, translated)
                });
            }

            while let Some(joined) = join_set.join_next().await {
                let Ok((chunk, Some(translated))) = joined else {
                    continue;
                };
                used_engine = if engine == Model { "model" } else { "free" }.to_string();
                let conn = ctx.db.lock();
                for ((idx, original), zh) in chunk.iter().zip(translated) {
                    let raw_zh = zh.trim();
                    let adjusted = if engine == Google && !opts.glossary.is_empty() {
                        apply_glossary_fallback(raw_zh, opts.glossary)
                    } else {
                        raw_zh.to_string()
                    };
                    let clean_zh = adjusted.trim();
                    if usable(clean_zh, original) {
                        let key = if engine == Model {
                            ai_cache_key_with_glossary_for(original, precision, &g_hash, target)
                        } else {
                            cache_key_for(original, target)
                        };
                        let _ = db::tr_put(&conn, &key, clean_zh);
                        results[*idx] = Some(clean_zh.to_string());
                        if engine == Model {
                            ai_flags[*idx] = Some("1".to_string());
                        }
                    }
                }
            }
            pending.retain(|(idx, _)| results[*idx].is_none());
        }
    }

    let translations = parts.restore(&results, target);
    let ai_restored = parts.restore(&ai_flags, target);
    let tiers = translations
        .iter()
        .zip(ai_restored.iter())
        .map(|(tr, ai_flag)| {
            if tr.is_none() {
                None
            } else if ai_flag.is_some() {
                Some("ai".to_string())
            } else {
                Some("free".to_string())
            }
        })
        .collect();

    TranslateBatchResult {
        translations,
        tiers,
        engine: used_engine,
        ai_ready,
    }
}

/// Batch paragraph translation endpoint for automatic immersive bilingual reading.
/// Prefers context-aware LLM translation when any AI provider is ready (separate `bilingual-ai-v2` cache key), falling back cleanly to Google Translate.
pub async fn translate_paragraphs(state: &SipState, payload: &Value) -> Value {
    let force = payload.get("force").and_then(Value::as_bool).unwrap_or(false);
    let cache_only = payload
        .get("cacheOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let engine_mode = payload.get("engineMode").and_then(Value::as_str);
    let title = payload.get("title").and_then(Value::as_str).unwrap_or("");
    let author = payload.get("author").and_then(Value::as_str).unwrap_or("");
    let raw_list: Vec<String> = payload
        .get("paragraphs")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .take(48)
                .collect()
        })
        .unwrap_or_default();
    let glossary: Vec<(String, String)> = payload
        .get("glossary")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    let en = v.get("en").and_then(Value::as_str)?.trim();
                    let zh = v.get("zh").and_then(Value::as_str)?.trim();
                    if en.is_empty() || zh.is_empty() {
                        None
                    } else {
                        Some((en.to_string(), zh.to_string()))
                    }
                })
                .take(60)
                .collect()
        })
        .unwrap_or_default();

    let res = translate_lines_batch_with_options(
        state,
        &raw_list,
        TranslateBatchOptions {
            title,
            author,
            force,
            cache_only,
            engine_mode,
            glossary: &glossary,
        },
    )
    .await;

    json!({
        "translations": res.translations,
        "tiers": res.tiers,
        "engine": res.engine,
        "aiReady": res.ai_ready,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn respects_engine_preference_and_rejects_echoes() {
        assert_eq!(
            bilingual_engines(&json!({"translateMode":"google","translateProvider":"model"})),
            &[Google]
        );
        assert_eq!(
            bilingual_engines(&json!({"bilingualTranslateMode":"google","bilingualProvider":"deepseek"})),
            &[Google]
        );
        assert_eq!(
            bilingual_engines(&json!({"bilingualTranslateMode":"auto","translateMode":"google","bilingualProvider":"deepseek"})),
            &[Model, Google]
        );
        assert_eq!(
            bilingual_engines(&json!({"translateMode":"auto","translateProvider":"model"})),
            &[Model, Google]
        );
        assert_eq!(bilingual_engines(&json!({})), &[Google, Model]);
        assert!(usable("走进 Canva", "Inside Canva"));
        assert!(!usable("Inside Canva", "Inside Canva"));
        assert!(!usable("other English", "Inside Canva"));
        assert_ne!(cache_key("First summary"), cache_key("Revised summary"));
        assert_ne!(ai_cache_key("Inside Canva", false), cache_key("Inside Canva"));
        assert_ne!(ai_cache_key("Inside Canva", true), ai_cache_key("Inside Canva", false));
        assert!(!has_cjk_chars("OpenAI"));
        assert!(has_cjk_chars("OpenAI 发布"));
    }

    #[test]
    fn parses_llm_bilingual_json_object_and_fenced_array() {
        let obj = r#"{"translations": ["第一句。", "第二句。"]}"#;
        assert_eq!(
            parse_llm_translation_array(obj, 2),
            Some(vec!["第一句。".into(), "第二句。".into()])
        );
        let fenced = "```json\n[\"第一段\", \"第二段\"]\n```";
        assert_eq!(
            parse_llm_translation_array(fenced, 2),
            Some(vec!["第一段".into(), "第二段".into()])
        );
        assert_eq!(parse_llm_translation_array(obj, 3), None);
    }

    #[test]
    fn resolves_translation_target_and_isolates_zh_tw_cache_keys() {
        assert_eq!(effective_translation_target_from("zh-TW", "zh-CN", "zh-CN", None), "zh-TW");
        assert_eq!(effective_translation_target_from("zh-Hant", "en", "en", None), "zh-TW");
        assert_eq!(effective_translation_target_from("zh-CN", "zh-TW", "zh-TW", None), "zh-CN");
        assert_eq!(effective_translation_target_from("auto", "zh-TW", "zh-CN", None), "zh-TW");
        assert_eq!(effective_translation_target_from("auto", "system", "zh-Hant-TW", None), "zh-TW");
        assert_eq!(effective_translation_target_from("auto", "en", "zh-TW", None), "zh-CN");
        assert_eq!(effective_translation_target_from("auto", "zh-CN", "zh-CN", None), "zh-CN");

        // Backward-compatible zh-CN hashes vs isolated zh-TW hashes
        assert_eq!(cache_key_for("Hello", "zh-CN"), cache_key("Hello"));
        assert_ne!(cache_key_for("Hello", "zh-TW"), cache_key("Hello"));
        assert_ne!(ai_cache_key_for("Hello", false, "zh-TW"), ai_cache_key("Hello", false));
        assert_ne!(ai_cache_key_for("Hello", true, "zh-TW"), ai_cache_key("Hello", true));
        assert_ne!(
            ai_cache_key_with_glossary_for("Hello", false, "abc", "zh-TW"),
            ai_cache_key_with_glossary("Hello", false, "abc")
        );
    }

    #[test]
    fn glossary_cache_key_isolated_and_fallback_applies() {
        let g = vec![("Attention".to_string(), "注意力机制".to_string())];
        let gh = glossary_hash(&g);
        assert!(!gh.is_empty());
        assert_eq!(
            ai_cache_key_with_glossary("Hello", false, ""),
            ai_cache_key("Hello", false)
        );
        assert_ne!(
            ai_cache_key_with_glossary("Hello", false, &gh),
            ai_cache_key("Hello", false)
        );
        assert_eq!(
            apply_glossary_fallback("使用 attention 模型", &g),
            "使用 注意力机制 模型"
        );
    }

    #[test]
    fn cache_only_tiers_empty_probe_fast_preserves_ai_and_multipart_tier() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::test_state::make_test_state(dir.path());
        let long_para = "The library opens at nine. ".repeat(110);
        let split = LineParts::new(&[long_para.clone()], 2400);
        assert!(split.texts.len() >= 2);
        {
            let conn = state.subcast.db.lock();
            db::set_setting(&conn, "app", r#"{"bilingualTranslateMode":"google"}"#).unwrap();
            db::tr_put(&conn, &ai_cache_key("AI cached line", false), "精翻内容").unwrap();
            db::tr_put(&conn, &cache_key("Free cached line"), "免费初译").unwrap();
            // Long paragraph: first part AI-cached, second part free-cached -> aggregate tier must be "free"
            db::tr_put(&conn, &ai_cache_key(&split.texts[0], false), "开馆一。").unwrap();
            for part in &split.texts[1..] {
                db::tr_put(&conn, &cache_key(part), "开馆二。").unwrap();
            }
        }

        // Empty paragraphs probe returns aiReady immediately with empty arrays
        let probe = state.rt.block_on(translate_paragraphs(
            &state,
            &json!({ "paragraphs": [], "cacheOnly": true, "force": true }),
        ));
        assert_eq!(probe["aiReady"], false);
        assert_eq!(probe["engine"], "cache");
        assert_eq!(probe["translations"], json!([]));
        assert_eq!(probe["tiers"], json!([]));

        // cacheOnly returns AI and free tiers without network, leaving uncached as null
        let out = state.rt.block_on(translate_paragraphs(
            &state,
            &json!({
                "paragraphs": ["AI cached line", "Free cached line", "Uncached line", long_para],
                "cacheOnly": true
            }),
        ));
        assert_eq!(out["aiReady"], false);
        assert_eq!(out["engine"], "cache");
        assert_eq!(out["translations"][0], "精翻内容");
        assert_eq!(out["tiers"][0], "ai");
        assert_eq!(out["translations"][1], "免费初译");
        assert_eq!(out["tiers"][1], "free");
        assert!(out["translations"][2].is_null());
        assert!(out["tiers"][2].is_null());
        assert_eq!(
            out["translations"][3],
            format!("开馆一。{}", "开馆二。".repeat(split.texts.len() - 1))
        );
        assert_eq!(out["tiers"][3], "free");

        // fast mode preserves AI cache hit and never overwrites it
        let fast = state.rt.block_on(translate_paragraphs(
            &state,
            &json!({
                "paragraphs": ["AI cached line"],
                "engineMode": "fast",
                "force": false
            }),
        ));
        assert_eq!(fast["translations"][0], "精翻内容");
        assert_eq!(fast["tiers"][0], "ai");
        assert_eq!(fast["engine"], "cache");
        let conn = state.subcast.db.lock();
        assert_eq!(
            db::tr_get(&conn, &ai_cache_key("AI cached line", false)).unwrap().as_deref(),
            Some("精翻内容")
        );
    }
}
