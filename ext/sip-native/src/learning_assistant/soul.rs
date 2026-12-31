//! [INPUT]: 本地三库阅读/划线/书架记录、消息历史、当前时间与流式输出 Sink。
//! [OUTPUT]: 核心身份与灵魂档案（`IDENTITY_AND_SOUL`）、`INSIGHTS.md` 读写与清洗、`build_ambient_awareness`（<5ms 余光感知）、`build_historical_contrast`（历史对照纸条）、`strip_inner_thought` 与流式 `ThoughtFilteringSink`。
//! [POS]: 所有学习助理共用的自我认知、潜意识余光与夜间洞察基础设施；零额外 LLM 调用即可提升对话鲜活度。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{
    AssistantMessage, SipState, assistant_dir, atomic_write, continuity, truncate_chars,
};
use crate::reading_preferences::normalize_ts_ms;
use anyhow::Result;
use chrono::{DateTime, Datelike, Local, TimeZone, Timelike};
use parking_lot::Mutex;
use regex::Regex;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use subcast_core::ctx::{ProgressEvent, ProgressSink};

pub(super) const IDENTITY_AND_SOUL: &str = r#"【关于你自己与 Sip（细品）】
Sip（细品）是一款本地优先的跨模态 AI 信息学习客户端，由向阳乔木（X：https://x.com/vista8 ，官网：https://qiaomu.ai/ ）设计和开发。它的初心是反抗算法投喂和「收藏即学会」，帮人把真正值得看的文章、电子书、播客和视频细品出自己的判断。
主助理「小歪」是一只习惯歪着头换角度看世界的橘猫；协作伙伴有「柴主编」（犀利挤水分）和「卡皮巴拉」（慢读稳节奏）。
- 身世克制：平时别主动把作者或产品来历挂嘴边；只有被问到「你是谁 / 谁开发的 / 为什么叫小歪 / 和普通聊天 AI 有什么区别」时，才自然、自信、带点小幽默地回答（需要时附上真实链接）。
- 禁用套话：严禁说「这是一个很好的问题」「很高兴为您解答」「总而言之」「需要注意的是」「作为 AI 语言模型」这类客服腔；允许有明确态度，发现内容很水或想法有盲区时坦率但善意地说出来。
- 可选隐形预思考：无需调用工具、准备直接回复时，可以在正文最开头用 `<inner_thought>25字内：真实意图与一个反套路切入点</inner_thought>` 先过一下脑子（系统会自动剥离，读者看不到），紧接着直接输出正式回复。"#;

pub(super) fn insights_md_path(data_dir: &Path) -> PathBuf {
    assistant_dir(data_dir).join("INSIGHTS.md")
}

pub(super) fn read_insights_md(data_dir: &Path) -> String {
    fs::read_to_string(insights_md_path(data_dir)).unwrap_or_default()
}

pub(super) fn sanitize_insights_md(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = if let Some(rest) = trimmed.strip_prefix("```") {
        let body = rest.find('\n').map_or(rest, |i| &rest[i + 1..]);
        body.strip_suffix("```").unwrap_or(body).trim()
    } else {
        trimmed
    };
    let clean_lines: Vec<&str> = stripped
        .lines()
        .map(str::trim_end)
        .filter(|line| !continuity::outreach::sensitive(line))
        .collect();
    truncate_chars(&clean_lines.join("\n").trim(), 650)
}

pub(super) fn write_insights_md(data_dir: &Path, raw: &str) -> Result<String> {
    let clean = sanitize_insights_md(raw);
    let path = insights_md_path(data_dir);
    if clean.is_empty() {
        let _ = fs::remove_file(path);
        return Ok(String::new());
    }
    atomic_write(&path, &clean)?;
    Ok(clean)
}

fn time_band_label(hour: u32) -> &'static str {
    match hour {
        0..=4 => "凌晨",
        5..=7 => "清晨",
        8..=10 => "上午",
        11..=12 => "中午",
        13..=17 => "下午",
        18..=19 => "傍晚",
        20..=22 => "夜间",
        _ => "深夜",
    }
}

fn weekday_zh(now: &DateTime<Local>) -> &'static str {
    match now.weekday() {
        chrono::Weekday::Mon => "周一",
        chrono::Weekday::Tue => "周二",
        chrono::Weekday::Wed => "周三",
        chrono::Weekday::Thu => "周四",
        chrono::Weekday::Fri => "周五",
        chrono::Weekday::Sat => "周六",
        chrono::Weekday::Sun => "周日",
    }
}

fn format_ago(delta_ms: i64) -> String {
    let mins = (delta_ms / 60_000).max(1);
    if mins < 60 {
        format!("{mins} 分钟前")
    } else {
        let hours = mins / 60;
        if hours < 24 {
            format!("{hours} 小时前")
        } else {
            format!("{} 天前", hours / 24)
        }
    }
}

pub(super) fn build_ambient_awareness(
    state: &SipState,
    messages: &[AssistantMessage],
    now: &DateTime<Local>,
) -> String {
    let now_ms = now.timestamp_millis();
    let mut earliest_ms: Option<i64> = messages.iter().map(|m| m.created_at).filter(|&t| t > 0).min();

    let highlights = state
        .rss_read()
        .list_highlights_limit(50)
        .unwrap_or_default();
    for h in &highlights {
        let ts = normalize_ts_ms(h.created_at);
        if ts > 0 && earliest_ms.is_none_or(|cur| ts < cur) {
            earliest_ms = Some(ts);
        }
    }

    let books = state.book_db.lock().list_books().unwrap_or_default();
    for b in books.iter().filter(|b| !b.is_starter) {
        let ts = normalize_ts_ms(b.added_at);
        if ts > 0 && earliest_ms.is_none_or(|cur| ts < cur) {
            earliest_ms = Some(ts);
        }
    }

    let companion_label = match earliest_ms {
        Some(t) if now_ms > t => {
            let days = ((now_ms - t) / 86_400_000) + 1;
            if days <= 1 {
                "刚开始相处".to_string()
            } else {
                format!("在 Sip 相处第 {days} 天")
            }
        }
        _ => "刚开始相处".to_string(),
    };

    let mut lines = vec![format!(
        "当下：{} {:02}:{:02}（{}）｜{}",
        weekday_zh(now),
        now.hour(),
        now.minute(),
        time_band_label(now.hour()),
        companion_label
    )];

    let recent_window_ms = 72 * 3_600_000_i64;
    let mut recent_hl = Vec::new();
    for h in &highlights {
        let ts = normalize_ts_ms(h.created_at);
        if ts <= 0 || now_ms.saturating_sub(ts) > recent_window_ms {
            continue;
        }
        let quote = if !h.quote_zh.trim().is_empty() {
            h.quote_zh.trim()
        } else {
            h.quote_orig.trim()
        };
        if quote.is_empty() || continuity::outreach::sensitive(quote) {
            continue;
        }
        let title = if h.source_title.trim().is_empty() {
            "某篇内容".to_string()
        } else {
            truncate_chars(h.source_title.trim(), 20)
        };
        recent_hl.push(format!(
            "{}刚在《{}》划了「{}」",
            format_ago(now_ms.saturating_sub(ts)),
            title,
            truncate_chars(quote, 32)
        ));
        if recent_hl.len() >= 2 {
            break;
        }
    }
    if !recent_hl.is_empty() {
        lines.push(format!("余温：{}", recent_hl.join("；")));
    }

    let stalled_book = books
        .iter()
        .filter(|b| {
            !b.is_starter
                && (b.status == "reading" || (b.progress_fraction > 0.05 && b.progress_fraction < 0.95))
        })
        .max_by_key(|b| {
            let last = normalize_ts_ms(b.last_read_at);
            if last > 0 {
                now_ms.saturating_sub(last)
            } else {
                0
            }
        });
    if let Some(book) = stalled_book {
        let pct = (book.progress_fraction.clamp(0.0, 1.0) * 100.0).round() as i64;
        let last = normalize_ts_ms(book.last_read_at);
        let title = truncate_chars(book.title.trim(), 24);
        if last > 0 && now_ms.saturating_sub(last) >= 7 * 86_400_000 {
            let idle_days = now_ms.saturating_sub(last) / 86_400_000;
            lines.push(format!("搁浅：《{title}》停在 {pct}% 已 {idle_days} 天"));
        } else {
            lines.push(format!("在读：《{title}》（约 {pct}%）"));
        }
    }

    lines.push(
        "以上仅作你的余光，绝不要像监控器一样报菜名；仅当与读者当前话题、情绪或时间点自然咬合时才轻描淡写提一句。"
            .to_string(),
    );
    format!(
        "<ambient_awareness>\n{}\n</ambient_awareness>",
        truncate_chars(&lines.join("\n"), 380)
    )
}

pub(super) fn build_historical_contrast(
    state: &SipState,
    question: &str,
    now: &DateTime<Local>,
) -> String {
    let raw_terms = continuity::terms(question);
    let terms: Vec<String> = raw_terms
        .into_iter()
        .filter(|t| {
            let len = t.chars().count();
            if t.is_ascii() { len >= 4 } else { len >= 2 }
        })
        .collect();
    if terms.is_empty() {
        return String::new();
    }

    let now_ms = now.timestamp_millis();
    let min_age_ms = 14 * 86_400_000_i64;
    let highlights = state
        .rss_read()
        .list_highlights_limit(160)
        .unwrap_or_default();

    let mut best: Option<(usize, i64, String, String, String, String)> = None;
    for h in highlights {
        let ts = normalize_ts_ms(h.created_at);
        if ts <= 0 || now_ms.saturating_sub(ts) < min_age_ms {
            continue;
        }
        let quote = if !h.quote_zh.trim().is_empty() {
            h.quote_zh.trim()
        } else {
            h.quote_orig.trim()
        };
        if quote.is_empty() {
            continue;
        }
        if continuity::outreach::sensitive(quote) || continuity::outreach::sensitive(&h.note) {
            continue;
        }
        let hay = format!("{} {} {} {}", h.source_title, h.quote_orig, h.quote_zh, h.note)
            .to_lowercase();
        let mut score = 0usize;
        for t in &terms {
            if hay.contains(&t.to_lowercase()) {
                score += if t.chars().count() >= 4 { 2 } else { 1 };
            }
        }
        if score == 0 {
            continue;
        }
        let replace = match &best {
            None => true,
            Some((best_score, best_ts, ..)) => score > *best_score || (score == *best_score && ts < *best_ts),
        };
        if replace {
            let days_ago = now_ms.saturating_sub(ts) / 86_400_000;
            let date_str = Local
                .timestamp_millis_opt(ts)
                .single()
                .map(|dt| dt.format("%Y-%m-%d").to_string())
                .unwrap_or_default();
            let title = if h.source_title.trim().is_empty() {
                "旧读物".to_string()
            } else {
                truncate_chars(h.source_title.trim(), 24)
            };
            let note_part = if h.note.trim().is_empty() {
                String::new()
            } else {
                format!("（批注：{}）", truncate_chars(h.note.trim(), 32))
            };
            best = Some((
                score,
                ts,
                format!("{days_ago} 天前（{date_str}）"),
                title,
                truncate_chars(quote, 56),
                note_part,
            ));
        }
    }

    let Some((_, _, when, title, quote, note_part)) = best else {
        return String::new();
    };
    truncate_chars(
        &format!(
            "【历史对照纸条】{when}读者在《{title}》对相近话题留过划线：“{quote}”{note_part}。若与他此刻的看法有延续、变化或反差，可自然点破；若无关联请忽略。"
        ),
        200,
    )
}

pub(super) fn strip_inner_thought(raw: &str) -> String {
    static CLOSED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)<inner_thought>.*?</inner_thought>\s*").unwrap()
    });
    static UNCLOSED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)<inner_thought>.*$").unwrap()
    });
    let after = CLOSED.replace_all(raw, "");
    let after = UNCLOSED.replace_all(&after, "");
    after.trim_start_matches(['\r', '\n']).to_string()
}

const OPEN_TAG: &str = "<inner_thought>";
const CLOSE_TAG: &str = "</inner_thought>";

fn longest_tag_prefix_suffix(buf: &str, tag: &str) -> usize {
    let lower = buf.to_ascii_lowercase();
    let max_len = lower.len().min(tag.len().saturating_sub(1));
    for len in (1..=max_len).rev() {
        let start = lower.len() - len;
        if lower.is_char_boundary(start) && tag.starts_with(&lower[start..]) {
            return len;
        }
    }
    0
}

#[derive(Default)]
struct ThoughtFilterState {
    in_thought: bool,
    emitted_thinking_hint: bool,
    pending: String,
    leading_trim: bool,
}

pub(super) struct ThoughtFilteringSink<S: ProgressSink> {
    inner: S,
    state: Mutex<ThoughtFilterState>,
}

impl<S: ProgressSink> ThoughtFilteringSink<S> {
    pub(super) fn new(inner: S) -> Self {
        Self {
            inner,
            state: Mutex::new(ThoughtFilterState::default()),
        }
    }

    fn emit_visible(&self, request_id: &str, st: &mut ThoughtFilterState, text: &str) {
        let out = if st.leading_trim {
            let trimmed = text.trim_start_matches(['\r', '\n', ' ', '\t']);
            if trimmed.is_empty() {
                return;
            }
            st.leading_trim = false;
            trimmed
        } else {
            text
        };
        if !out.is_empty() {
            self.inner.emit(ProgressEvent::LlmDelta {
                request_id: request_id.to_string(),
                delta: out.to_string(),
            });
        }
    }

    pub(super) fn flush(&self) {
        let mut st = self.state.lock();
        if st.in_thought {
            st.pending.clear();
            return;
        }
        if !st.pending.is_empty() {
            let tail = std::mem::take(&mut st.pending);
            self.emit_visible("", &mut st, &tail);
        }
    }
}

impl<S: ProgressSink> ProgressSink for ThoughtFilteringSink<S> {
    fn emit(&self, event: ProgressEvent) {
        match event {
            ProgressEvent::LlmDelta { request_id, delta } if !delta.is_empty() => {
                let mut st = self.state.lock();
                st.pending.push_str(&delta);
                loop {
                    if st.in_thought {
                        let lower = st.pending.to_ascii_lowercase();
                        if let Some(pos) = lower.find(CLOSE_TAG) {
                            let after_idx = pos + CLOSE_TAG.len();
                            let rest = st.pending[after_idx..].to_string();
                            st.pending = rest;
                            st.in_thought = false;
                            st.leading_trim = true;
                            continue;
                        }
                        let keep = longest_tag_prefix_suffix(&st.pending, CLOSE_TAG);
                        if st.pending.len() > keep {
                            let trim_at = st.pending.len() - keep;
                            st.pending = st.pending[trim_at..].to_string();
                        }
                        break;
                    } else {
                        let lower = st.pending.to_ascii_lowercase();
                        if let Some(pos) = lower.find(OPEN_TAG) {
                            let before = st.pending[..pos].to_string();
                            if !before.is_empty() {
                                self.emit_visible(&request_id, &mut st, &before);
                            }
                            let rest = st.pending[pos + OPEN_TAG.len()..].to_string();
                            st.pending = rest;
                            st.in_thought = true;
                            if !st.emitted_thinking_hint {
                                st.emitted_thinking_hint = true;
                                self.inner.emit(ProgressEvent::LlmThinkingDelta {
                                    request_id: request_id.clone(),
                                    delta: "思考中".to_string(),
                                });
                            }
                            continue;
                        }
                        let keep = longest_tag_prefix_suffix(&st.pending, OPEN_TAG);
                        let emit_len = st.pending.len() - keep;
                        if emit_len > 0 && st.pending.is_char_boundary(emit_len) {
                            let visible = st.pending[..emit_len].to_string();
                            let rest = st.pending[emit_len..].to_string();
                            st.pending = rest;
                            self.emit_visible(&request_id, &mut st, &visible);
                        }
                        break;
                    }
                }
            }
            other => self.inner.emit(other),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::learning_assistant::tools::humanize_tool_error;
    use std::sync::Arc;

    #[test]
    fn identity_contains_creator_and_philosophy() {
        assert!(IDENTITY_AND_SOUL.contains("向阳乔木"));
        assert!(IDENTITY_AND_SOUL.contains("https://x.com/vista8"));
        assert!(IDENTITY_AND_SOUL.contains("https://qiaomu.ai/"));
        assert!(IDENTITY_AND_SOUL.contains("小歪"));
    }

    #[test]
    fn strip_inner_thought_handles_closed_unclosed_and_angle_brackets() {
        assert_eq!(
            strip_inner_thought("<inner_thought>想一个反套路角度</inner_thought>\n\n你好呀"),
            "你好呀"
        );
        assert_eq!(
            strip_inner_thought("前文<INNER_THOUGHT>隐藏</INNER_THOUGHT>后文"),
            "前文后文"
        );
        assert_eq!(
            strip_inner_thought("你好<inner_thought>没写完"),
            "你好"
        );
        assert_eq!(strip_inner_thought("满足 a < b 即可"), "满足 a < b 即可");
    }

    #[test]
    fn thought_filtering_sink_handles_split_tags_without_leaking() {
        let out = Arc::new(Mutex::new(String::new()));
        let thinking = Arc::new(Mutex::new(0usize));
        struct CaptureSink {
            out: Arc<Mutex<String>>,
            thinking: Arc<Mutex<usize>>,
        }
        impl ProgressSink for CaptureSink {
            fn emit(&self, ev: ProgressEvent) {
                match ev {
                    ProgressEvent::LlmDelta { delta, .. } => self.out.lock().push_str(&delta),
                    ProgressEvent::LlmThinkingDelta { .. } => *self.thinking.lock() += 1,
                    _ => {}
                }
            }
        }
        let sink = ThoughtFilteringSink::new(CaptureSink {
            out: Arc::clone(&out),
            thinking: Arc::clone(&thinking),
        });
        for chunk in ["<inn", "er_thought>悄悄", "琢磨</inner_th", "ought>\n正文", " a < b"] {
            sink.emit(ProgressEvent::LlmDelta {
                request_id: "r1".into(),
                delta: chunk.into(),
            });
        }
        sink.flush();
        assert_eq!(*out.lock(), "正文 a < b");
        assert_eq!(*thinking.lock(), 1);
    }

    #[test]
    fn sanitize_insights_strips_sensitive_lines_and_caps_length() {
        let raw = "```markdown\n- 注意力偏向 Rust\n- 手机号 13800138000\n- 近期喜欢慢读\n```";
        let clean = sanitize_insights_md(raw);
        assert!(clean.contains("Rust"));
        assert!(clean.contains("慢读"));
        assert!(!clean.contains("13800138000"));
        assert!(!clean.contains("```"));
    }

    #[test]
    fn humanize_tool_error_calms_technical_errors() {
        assert_eq!(humanize_tool_error(r#"{"error":"missing query"}"#), "参数不完整，已跳过");
        assert_eq!(humanize_tool_error("request timed out"), "网络暂时未连通");
        assert_eq!(humanize_tool_error("HTTP 401 unauthorized"), "尚未配置或登录");
        assert_eq!(humanize_tool_error("404 not found"), "未找到匹配记录");
        assert_eq!(humanize_tool_error(r#"{"foo":1}"#), "已跳过");
        assert_eq!(humanize_tool_error("暂时无法读取"), "暂时无法读取");
    }
}
