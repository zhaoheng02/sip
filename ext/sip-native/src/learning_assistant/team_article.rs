//! [INPUT]: 推荐卡提供编号和标题。rss_db 读取原文。transport 限制公网访问。readability 提取正文。
//! [OUTPUT]: 为本次协作提供有序正文分段和站内出处。缺正文或超限时停止。
//! [POS]: 仅在用户确认全文分析后执行。不写已读、书库或对话。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{SipState, sip_open_link};
use crate::{book_source::transport, readability};
use anyhow::{Result, anyhow, ensure};
use once_cell::sync::Lazy;
use regex::Regex;

const PART_CHARS: usize = 24_000;
const MAX_PARTS: usize = 8;
const MISSING: &str = "XIAOWAI_NO_BODY";
const TOO_LONG: &str = "XIAOWAI_TOO_LONG";

pub(super) struct Article {
    pub parts: Vec<String>,
    pub chars: usize,
    pub source: String,
}

fn plain(html: &str) -> String {
    if html.trim().is_empty() {
        return String::new();
    }
    let (clean, _) = crate::readability::clean_html_fragment(html, None);
    crate::social::strip_tags_keep_breaks(&clean)
}

fn incomplete(text: &str) -> bool {
    static TAIL: Lazy<Regex> = Lazy::new(|| {
        Regex::new(
        r"(?i)(?:\.{3}|…|\[\.{3}\]|\[…\]|\bread more|\bcontinue reading|\bfull story|\bview full article|阅读原文|查看全文|展开全文|继续阅读)\s*[→»›>]*\s*$"
    ).unwrap()
    });
    text.trim().is_empty() || TAIL.is_match(text)
}

fn extract_page(html: &str, url: &str) -> Option<String> {
    let page = readability::extract_from_html(html, url).ok()?;
    if readability::looks_like_weak_or_js_shell(&page) {
        return None;
    }
    Some(plain(page.fulltext_body()?))
}

// 只访问来源网页。逐跳验证地址，不把带参数的文章地址交给外部归档或提取服务。
async fn fetch_body(link: &str) -> Option<String> {
    let mut url = transport::validate_safe_url(link).ok()?;
    for _ in 0..5 {
        let client = transport::client_for(&url).await.ok()?;
        let response = client
            .get(url.clone())
            .header("User-Agent", readability::DESKTOP_SAFARI_UA)
            .header("Accept", "text/html,application/xhtml+xml")
            .send()
            .await
            .ok()?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)?
                .to_str()
                .ok()?;
            url = url.join(location).ok()?;
            continue;
        }
        if !response.status().is_success() {
            return None;
        }
        let bytes = transport::read_limited(response, 6 * 1024 * 1024)
            .await
            .ok()?;
        return extract_page(&String::from_utf8_lossy(&bytes), url.as_str());
    }
    None
}

// 按字符均分，优先在段落末尾切分。末段不丢弃，超限在首个模型请求前报告。
fn split(text: &str) -> Result<Vec<String>> {
    let count = text.chars().count();
    ensure!(count <= PART_CHARS * MAX_PARTS, TOO_LONG);
    let mut rest = text;
    let mut left = count;
    let mut parts = Vec::new();
    while left > PART_CHARS {
        let n = left.div_ceil(PART_CHARS);
        let ideal = left.div_ceil(n);
        let min = (left - (n - 1) * PART_CHARS).max(ideal * 3 / 4);
        let mut end = ideal;
        for (index, c) in rest.chars().take(ideal).enumerate() {
            if index + 1 >= min && c == '\n' {
                end = index + 1;
            }
        }
        let byte = rest.char_indices().nth(end).unwrap().0;
        parts.push(rest[..byte].to_owned());
        rest = &rest[byte..];
        left -= end;
    }
    parts.push(rest.to_owned());
    Ok(parts)
}

pub(super) async fn load(state: &SipState, id: &str, title: &str) -> Result<Article> {
    let row = state
        .rss_read()
        .get_article(id)?
        .ok_or_else(|| anyhow!(MISSING))?;
    let stored_title = if row.title.trim().is_empty() {
        row.title_zh
            .as_deref()
            .or(row.rewrite_title.as_deref())
            .unwrap_or("")
            .trim()
    } else {
        row.title.trim()
    };
    ensure!(stored_title == title, MISSING);
    let raw = row.content_html.as_deref().unwrap_or_default();
    let mut body = if row.origin == "obsidian" {
        crate::article_vision::material(raw.trim())
    } else {
        plain(raw)
    };
    let web = matches!(
        row.origin.as_str(),
        "personal" | "qiaomu" | "newsletter_pool"
    ) && row.social_meta_json.is_none();
    // rss_api 在入库时将部分源限制为十万字符。
    let at_feed_limit = web && raw.chars().count() == 100_000;
    if web && (at_feed_limit || incomplete(&body) || body.chars().count() < 240) {
        let missing = at_feed_limit || incomplete(&body) || body == plain(&row.summary);
        let fetched =
            tokio::time::timeout(std::time::Duration::from_secs(25), fetch_body(&row.link))
                .await
                .ok()
                .flatten();
        if let Some(full) = fetched.filter(|s| {
            !incomplete(s)
                && s.chars().count() >= 20
                && (body.is_empty() || s.chars().count() > body.chars().count())
        }) {
            body = full;
        } else {
            ensure!(!missing, MISSING);
        }
    }
    ensure!(!body.is_empty() && (!web || !incomplete(&body)), MISSING);
    Ok(Article {
        parts: split(&body)?,
        chars: body.chars().count(),
        source: format!(
            "[{}]({})",
            title.replace(['[', ']', '\n'], " "),
            sip_open_link("article", id)
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracted_page_keeps_original_tail_and_rejects_interstitials() {
        let url = "https://example.test/analysis";
        let html = format!(
            "<html><head><title>长篇记录</title></head><body><article><h1>观测</h1><p>{}</p><p>最后一项依据在十二月。</p></article></body></html>",
            "每周复查记录，保留观测点和时间。".repeat(40)
        );
        assert!(
            extract_page(&html, url)
                .unwrap()
                .contains("最后一项依据在十二月")
        );
        assert!(extract_page("<html><p>Please enable JavaScript</p></html>", url).is_none());
    }

    #[test]
    fn split_preserves_unicode_paragraphs_and_rejects_overflow() {
        for size in [
            PART_CHARS,
            PART_CHARS + 1,
            PART_CHARS * MAX_PARTS - 1,
            PART_CHARS * MAX_PARTS,
        ] {
            let body = "汉🦆。\n"
                .repeat(size.div_ceil(4))
                .chars()
                .take(size)
                .collect::<String>();
            let parts = split(&body).unwrap();
            assert_eq!(parts.concat(), body);
            assert_eq!(parts.len(), size.div_ceil(PART_CHARS));
            assert!(parts.iter().all(|p| p.chars().count() <= PART_CHARS));
        }
        assert!(split(&"a".repeat(PART_CHARS * MAX_PARTS + 1)).is_err());
        assert!(incomplete("MET…"));
        assert!(incomplete("Continue reading →"));
    }
}
