//! [INPUT]: 单集身份、qiaomu 时间轴与公开网页，使用 net 的连接池。
//! [OUTPUT]: 仅返回原站有时码的发言。无结果时交还原有字幕流程。
//! [POS]: ops 与节目页操作共用。此模块不写数据库。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::{model::*, net, podcast_timeline as timeline, qiaomu};
use std::time::Duration;

async fn html(url: &str) -> Option<String> {
    let mut response = net::client()
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() || !timeline::same_page(url, response.url().as_str()) {
        return None;
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if data.len() + chunk.len() > 12 * 1024 * 1024 {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    String::from_utf8(data).ok()
}

async fn read(site: timeline::Site, url: &str, duration: f64) -> Option<Vec<Segment>> {
    let mut rows = html(url)
        .await
        .map(|s| timeline::parse(site, &s, duration))
        .unwrap_or_default();
    if rows.is_empty() {
        let article = timeline::lex_article(site, url)?;
        let linked = timeline::linked_transcript(&html(&article).await?, url)?;
        rows = timeline::parse(site, &html(&linked).await?, duration);
    }
    (!rows.is_empty()).then(|| {
        rows.into_iter()
            .map(|(start, end, text)| Segment {
                start,
                end,
                text,
                words: None,
                speaker: None,
            })
            .collect()
    })
}

pub async fn fetch(ep: &Episode, show: &str) -> Option<Transcript> {
    let pages = timeline::pages(ep.link.as_deref().unwrap_or_default(), show, &ep.title);
    if pages.is_empty() {
        return None;
    }
    let transcript = |segments| Transcript {
        episode_id: ep.id.clone(),
        source: "qiaomu-timed".into(),
        language: "auto".into(),
        segments,
    };
    if pages[0].0 == timeline::Site::Reader
        && let Some(url) = ep
            .audio_url
            .as_deref()
            .filter(|u| u.starts_with("https://"))
        && let Some(rows) = qiaomu::timed_transcript(url).await
    {
        return Some(transcript(rows));
    }
    for (site, url) in pages {
        if let Some(rows) = read(site, &url, ep.duration.unwrap_or_default()).await {
            return Some(transcript(rows));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "直接核对公开单集及精读页"]
    async fn live_timed_pages() {
        for (link, show, title, min) in [
            (
                "https://lex.qiaomu.ai/ep/ukraine-war-preston-stewart-michael-kofman/",
                "",
                "",
                300,
            ),
            ("https://lex.qiaomu.ai/ep/daniel-kokotajlo/", "", "", 600),
            (
                "https://lex.qiaomu.ai/ep/boris-cherny-katelyn-lesse/",
                "",
                "",
                400,
            ),
            ("", "qm:nexttoken", "#011", 800),
            ("https://www.dwarkesh.com/p/dario-amodei", "", "", 150),
        ] {
            let ep = Episode {
                link: Some(link.into()),
                title: title.into(),
                ..Default::default()
            };
            let t = fetch(&ep, show).await.unwrap();
            println!(
                "{}{} {} 段，首段 {} 秒",
                link,
                title,
                t.segments.len(),
                t.segments[0].start
            );
            assert!(t.segments.len() >= min);
            assert!(
                t.segments
                    .iter()
                    .all(|s| s.start < s.end && !s.text.is_empty())
            );
        }
    }
}
