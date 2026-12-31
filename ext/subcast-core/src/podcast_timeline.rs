//! [INPUT]: 公开节目身份、精读站或官网 HTML、音频时长。
//! [OUTPUT]: 限定单集地址，解析有发言依据的起止秒与原句。
//! [POS]: 两仓共用相同解析规则。网络和持久化由各端负责。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use regex::Regex;
use reqwest::Url;
use std::sync::LazyLock;

pub type Row = (f64, f64, String);
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Site {
    Reader,
    Lex,
    Weekly,
    Dwarkesh,
}

// 只从可信主机和单层单集路径构造地址。订阅参数不转交第三方。
pub fn pages(link: &str, show: &str, title: &str) -> Vec<(Site, String)> {
    let mut out = Vec::new();
    let parsed = Url::parse(link).ok().filter(|u| {
        u.scheme() == "https"
            && u.port().is_none()
            && u.username().is_empty()
            && u.password().is_none()
    });
    let host = parsed.as_ref().and_then(Url::host_str).unwrap_or("");
    let path = parsed
        .as_ref()
        .map(|u| u.path().trim_matches('/'))
        .unwrap_or("");
    let slug_ok = |s: &str| {
        !s.is_empty()
            && s.len() <= 220
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            && !s.contains("..")
    };
    if let Some(slug) = path.strip_prefix("ep/").filter(|s| slug_ok(s))
        && matches!(
            host,
            "lex.qiaomu.ai"
                | "allin.qiaomu.ai"
                | "nopriors.qiaomu.ai"
                | "cogrev.qiaomu.ai"
                | "trainingdata.qiaomu.ai"
                | "unsupervised.qiaomu.ai"
                | "35huan.qiaomu.ai"
                | "42zhangjing.qiaomu.ai"
                | "aialchemy.qiaomu.ai"
                | "crossing.qiaomu.ai"
                | "latetalk.qiaomu.ai"
                | "mianji.qiaomu.ai"
                | "zhangxiaojun.qiaomu.ai"
                | "zhixing.qiaomu.ai"
        )
    {
        let slash = if slug.ends_with(".html") { "" } else { "/" };
        out.push((Site::Reader, format!("https://{host}/ep/{slug}{slash}")));
        if host == "lex.qiaomu.ai" {
            out.push((
                Site::Lex,
                format!("https://lexfridman.com/{slug}-transcript/"),
            ));
        }
    } else if matches!(host, "lexfridman.com" | "www.lexfridman.com")
        && slug_ok(path)
        && !matches!(path, "podcast" | "category")
    {
        let slug = path.trim_end_matches("-transcript");
        out.push((
            Site::Lex,
            format!("https://lexfridman.com/{slug}-transcript/"),
        ));
    } else if matches!(
        host,
        "dwarkesh.com" | "www.dwarkesh.com" | "dwarkesh.substack.com"
    ) && path.strip_prefix("p/").is_some_and(slug_ok)
    {
        out.push((Site::Dwarkesh, format!("https://www.dwarkesh.com/{path}")));
    } else {
        let episode = if matches!(host, "nexttoken.tv" | "www.nexttoken.tv") {
            path.strip_prefix("weekly/")
                .map(|p| p.trim_end_matches("/transcript"))
        } else if show == "qm:nexttoken"
            || show.contains("词元之外")
            || show.to_lowercase().starts_with("next token")
        {
            title
                .trim()
                .strip_prefix('#')
                .and_then(|s| s.split(|c: char| !c.is_ascii_digit()).next())
        } else {
            None
        };
        if let Some(n) = episode
            .and_then(|s| s.parse::<u16>().ok())
            .filter(|n| *n <= 999)
        {
            out.push((
                Site::Weekly,
                format!("https://nexttoken.tv/weekly/{n:03}/transcript"),
            ));
        }
    }
    out
}

// 逐字稿有时省略单集网址中的主题前缀。只接受本集页唯一指向的站内稿。
pub fn lex_article(site: Site, url: &str) -> Option<String> {
    (site == Site::Lex).then(|| url.strip_suffix("-transcript/").map(|s| format!("{s}/")))?
}

pub fn linked_transcript(html: &str, tried: &str) -> Option<String> {
    static LINK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"href="https://lexfridman\.com/([a-zA-Z0-9_-]+-transcript)/?""#).unwrap()
    });
    let html = html.split_once("Transcript:</b>")?.1.split_once("</p>")?.0;
    let mut hits = LINK
        .captures_iter(html)
        .map(|m| format!("https://lexfridman.com/{}/", &m[1]));
    let first = hits.next()?;
    (first != tried && hits.all(|u| u == first)).then_some(first)
}

fn clock(s: &str) -> Option<f64> {
    if s.matches(':').count() == 1 {
        return clock(&format!("00:{s}"));
    }
    let mut parts = s.split(':');
    let mut n = 0;
    for max in [24, 60, 60] {
        let v = parts.next()?.parse::<u32>().ok()?;
        if v >= max {
            return None;
        }
        n = n * 60 + v;
    }
    parts.next().is_none().then_some(n as f64)
}

fn plain(s: &str) -> String {
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>").unwrap());
    static ENTITY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"&#(x?)([0-9A-Fa-f]+);").unwrap());
    let s = TAG.replace_all(s, "");
    let t = ENTITY.replace_all(&s, |c: &regex::Captures| {
        u32::from_str_radix(&c[2], if c[1].is_empty() { 10 } else { 16 })
            .ok()
            .and_then(char::from_u32)
            .map(|v| v.to_string())
            .unwrap_or_default()
    });
    t.replace("&nbsp;", " ")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

// 精读页只读文稿区。章节列表、目录、简介的时间点不构成发言。
fn reader(html: &str) -> Vec<Row> {
    static LINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:[^()\[\]\n]{1,90}\s+)?[\[(]((?:[0-9]{1,2}:)?[0-9]{1,2}:[0-9]{2})[\])][:：]?\s+(.+)$").unwrap()
    });
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\(([0-9:]{4,8})\) [^:]{1,80}:$").unwrap());
    let Some(body) = html
        .split_once(r#"class="transcript-text""#)
        .and_then(|p| p.1.split_once('>'))
        .and_then(|p| p.1.split_once("</div>"))
    else {
        return vec![];
    };
    let mut rows: Vec<Row> = vec![];
    for line in body.0.lines().map(str::trim).filter(|v| !v.is_empty()) {
        if let Some(c) = NAME.captures(line)
            && let Some(a) = clock(&c[1])
        {
            rows.push((a, 0., String::new()));
        } else if let Some(c) = LINE.captures(line)
            && let Some(a) = clock(&c[1])
        {
            rows.push((a, 0., plain(&c[2])));
        } else if let Some(row) = rows.last_mut() {
            let t = plain(line);
            if !row.2.is_empty() {
                row.2.push(' ')
            }
            row.2.push_str(&t);
        }
    }
    rows
}

fn lex(html: &str) -> Vec<Row> {
    static AT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\((\d{1,2}:\d\d:\d\d)\)").unwrap());
    html.split(r#"class="ts-segment""#)
        .skip(1)
        .filter_map(|seg| {
            let (head, text) = seg.split_once(r#"class="ts-text">"#)?;
            let t = clock(&AT.captures(head)?[1])?;
            Some((t, 0., plain(text.split_once("</span>")?.0)))
        })
        .collect()
}

fn weekly(html: &str) -> Vec<Row> {
    html.split(r#"class="transcript-quote-paragraph">"#)
        .skip(1)
        .filter_map(|part| {
            let (text, controls) = part
                .split_once("</p>")?
                .0
                .split_once(r#"<a class="transcript-paragraph-link""#)?;
            let val = |name: &str| {
                controls
                    .split_once(name)?
                    .1
                    .split_once('"')?
                    .0
                    .parse::<f64>()
                    .ok()
            };
            let (start, end) = (val("data-video-start=\"")?, val("data-video-end=\"")?);
            (end > start).then(|| (start, end, plain(text)))
        })
        .collect()
}

fn dwarkesh(html: &str) -> Vec<Row> {
    static TURN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^<strong>[^<]+</strong>\s*<span>\s*\((\d\d:\d\d:\d\d) - (\d\d:\d\d:\d\d)\):</span>$",
        )
        .unwrap()
    });
    let mut rows: Vec<Row> = vec![];
    let mut active = false;
    for part in html.split("<p>").skip(1) {
        let Some((p, tail)) = part.split_once("</p>") else {
            continue;
        };
        if let Some(c) = TURN.captures(p) {
            if let (Some(a), Some(b)) = (clock(&c[1]), clock(&c[2])) {
                rows.push((a, b, String::new()));
                active = true;
            }
        } else if active && let Some(row) = rows.last_mut() {
            if !row.2.is_empty() {
                row.2.push(' ')
            }
            row.2.push_str(&plain(p));
        }
        if !tail.trim().is_empty() {
            active = false;
        }
    }
    rows
}

pub fn parse(site: Site, html: &str, duration: f64) -> Vec<Row> {
    if html.len() > 12 * 1024 * 1024 {
        return vec![];
    }
    let raw = match site {
        Site::Reader => reader(html),
        Site::Lex => lex(html),
        Site::Weekly => weekly(html),
        Site::Dwarkesh => dwarkesh(html),
    };
    let mut rows: Vec<Row> = vec![];
    for (a, b, t) in raw {
        if !a.is_finite()
            || a < 0.
            || a >= 86400.
            || !b.is_finite()
            || b > 86400.
            || (b != 0. && b <= a)
            || t.is_empty()
        {
            continue;
        }
        if let Some(prev) = rows.last_mut() {
            // 交叠发言会出现数秒内的倒序。合并重叠原句，不重排对话。
            if prev.0 - a > 4. {
                return vec![];
            }
            if a <= prev.0 {
                prev.2.push(' ');
                prev.2.push_str(&t);
                prev.1 = prev.1.max(b);
                continue;
            }
            if prev.1 == 0. || prev.1 > a {
                prev.1 = a;
            }
        }
        rows.push((a, b, t));
    }
    if !(10..=25000).contains(&rows.len()) {
        return vec![];
    }
    // 没有终点的逐字稿用下一次发言收尾，末段优先使用音频总长。
    let last = rows.last_mut().unwrap();
    if duration > 0. && last.0 >= duration + 30. {
        return vec![];
    }
    if last.1 == 0. {
        last.1 = if duration > last.0 && duration - last.0 < 300. {
            duration
        } else {
            last.0 + (last.2.chars().count() as f64 / 12.).clamp(2., 90.)
        };
    }
    if duration > 0. {
        rows.retain(|v| v.0 < duration);
        for row in &mut rows {
            row.1 = row.1.min(duration)
        }
    }
    rows
}

pub fn same_page(expected: &str, landed: &str) -> bool {
    expected.trim_end_matches('/') == landed.trim_end_matches('/')
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn routes_require_exact_program() {
        assert_eq!(
            linked_transcript(r#"<b>Transcript:</b><a href="https://lexfridman.com/b-transcript"></a></p><a href="https://lexfridman.com/c-transcript/">"#, ""),
            Some("https://lexfridman.com/b-transcript/".into())
        );
        assert!(
            linked_transcript(r#"<b>Transcript:</b><a href="https://lexfridman.com.evil/b-transcript"></a></p>"#, "")
                .is_none()
        );
        assert_eq!(
            pages("https://lex.qiaomu.ai/ep/daniel/?utm_source=rss", "", "")[1].1,
            "https://lexfridman.com/daniel-transcript/"
        );
        assert_eq!(
            pages("", "qm:nexttoken", "#011 AI")[0].1,
            "https://nexttoken.tv/weekly/011/transcript"
        );
        assert!(pages("https://lex.qiaomu.ai.example/ep/test/", "", "#011").is_empty());
        assert!(pages("https://lex.qiaomu.ai/ep/a/b/", "", "").is_empty());
        assert!(
            pages("https://nexttoken.tv/weekly/011", "", "#010")[0]
                .1
                .ends_with("011/transcript")
        );
        assert!(!same_page(
            "https://nexttoken.tv/weekly/011",
            "https://nexttoken.tv/weekly/012"
        ));
    }
    #[test]
    fn anchored_turns_preserve_gaps_and_ignore_chapters() {
        let mixed = r#"<div class="transcript-text" lang="en">[00:00:01] one
(00:00:03) two
Nathan Labenz: (0:05) three
(00:07) Host:
four</div>"#;
        let rows = reader(mixed);
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[3], (7., 0., "four".into()));
        let mut text = String::new();
        let mut next = String::new();
        let mut dw = String::new();
        for i in 0..12 {
            text.push_str(&format!("A (00:00:{i:02}): one &amp; two\n"));
            next.push_str(&format!(r#"<p class="transcript-quote-paragraph">访<a>谈</a><a class="transcript-paragraph-link">¶</a><button data-video-start="{}" data-video-end="{}"></button></p>"#,i*2+5,i*2+6));
            dw.push_str(&format!(
                "<p><strong>A</strong><span> (00:00:{i:02} - 00:00:{:02}):</span></p><p>Hello!</p>",
                i + 1
            ));
        }
        assert!(parse(Site::Reader, &text, 30.).is_empty());
        assert!(parse(Site::Dwarkesh, &text, 30.).is_empty());
        let rows = parse(
            Site::Reader,
            &format!(r#"<div class="transcript-text">{text}</div>"#),
            15.,
        );
        assert_eq!(rows[3], (3., 4., "one & two".to_owned()));
        assert_eq!(rows[11].1, 15.);
        assert_eq!(
            parse(Site::Weekly, &next, 32.)[2],
            (9., 10., "访谈".to_owned())
        );
        assert_eq!(
            parse(Site::Dwarkesh, &dw, 30.)[0],
            (0., 1., "Hello!".to_owned())
        );
    }
}
