//! [INPUT]: book_plugins 的已保存目录、Atom 链接和 OPDS 客户端。
//! [OUTPUT]: 为 CLI 和 MCP 合并公共书库。合入默认书库。保留停用和移除。按来源选择读取时限、检索模板、凭据和可读文件。
//! [POS]: 只在用户查书或下载时联网。此模块不写入个人目录。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{Client, OpdsCatalog, apply_basic_auth, opds_ext_from_mime, resolve_relative_url};

pub(super) const REMOVED: &str = "opds_fireside_removed";
const FIRESIDE: &str = "https://firesidefolio.com/opds/catalog";

pub(super) fn is_fireside(url: &str) -> bool {
    matches!(
        url.trim_end_matches('/'),
        FIRESIDE | "https://firesidefolio.com/opds/catalog/epub"
    )
}

pub(super) fn defaults(mut list: Vec<OpdsCatalog>, removed: bool) -> Vec<OpdsCatalog> {
    if !removed
        && !list
            .iter()
            .any(|c| is_fireside(&c.url) || c.id == "fireside")
    {
        list.insert(
            0,
            OpdsCatalog {
                id: "fireside".into(),
                name: "Fireside Folio".into(),
                url: FIRESIDE.into(),
                username: String::new(),
                enabled: true,
                created_at: 0,
            },
        );
    }
    list
}

// Unglue.it 返回响应头后仍可能慢速传输。只放宽此目录的整页读取时限。
pub(super) fn catalog_timeout(url: &str, default_secs: u64) -> u64 {
    if url.trim_end_matches('/') == "https://unglue.it/api/opds/epub" {
        default_secs.max(60)
    } else {
        default_secs
    }
}

pub(super) fn template(url: &str) -> Option<&'static str> {
    match url.trim_end_matches('/') {
        FIRESIDE => Some("https://firesidefolio.com/opds/catalog/list?q={searchTerms}"),
        "https://wolnelektury.pl/opds" => {
            Some("https://wolnelektury.pl/opds/search/?q={searchTerms}")
        }
        _ => None,
    }
}

pub(super) fn request(
    client: &Client,
    cat: &OpdsCatalog,
    url: &str,
    pass: &str,
) -> reqwest::RequestBuilder {
    let req = client.get(url);
    match (reqwest::Url::parse(&cat.url), reqwest::Url::parse(url)) {
        (Ok(base), Ok(to)) if base.origin() == to.origin() => {
            apply_basic_auth(req, &cat.username, pass)
        }
        _ => req,
    }
}

pub(super) fn files(
    entry: roxmltree::Node<'_, '_>,
    base: &str,
    cover: &mut String,
) -> Vec<(String, String, String)> {
    let mut result = Vec::new();
    for link in entry.children().filter(|c| c.tag_name().name() == "link") {
        let rel = link.attribute("rel").unwrap_or("");
        let Some(href) = link.attribute("href").filter(|s| !s.is_empty()) else {
            continue;
        };
        let url = resolve_relative_url(base, href).replacen(
            "http://wolnelektury.pl/",
            "https://wolnelektury.pl/",
            1,
        );
        if rel.contains("opds-spec.org/image") || rel.ends_with("/thumbnail") {
            if cover.is_empty() {
                *cover = url;
            }
            continue;
        }
        let ext = opds_ext_from_mime(link.attribute("type").unwrap_or(""));
        if ext.is_empty()
            || !(rel.is_empty()
                || rel.ends_with("/acquisition")
                || rel.ends_with("/acquisition/open-access")
                || rel.ends_with("/acquisition/signed"))
        {
            continue;
        }
        if result.iter().any(|(saved, _, _)| saved == &url) {
            continue;
        }
        let size = link
            .attribute("length")
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|n| *n > 0)
            .map(|n| format!("{} KB", n.div_ceil(1024)))
            .unwrap_or_default();
        result.push((url, ext.to_string(), size));
        if result.len() == 12 {
            break;
        }
    }
    result.sort_by_key(|(_, ext, _)| ext != "epub");
    result
}

// 本机只保存目录编号与地址的摘要。用户移除副本后不再显示续读。
pub(super) fn mapping(id: &str, url: &str) -> String {
    format!(
        "opds-book:{}",
        crate::book_db::sha256_bytes(format!("{id}\n{url}").as_bytes())
    )
}

pub(super) fn match_local(state: &super::SipState, items: &mut [super::ExternalBookCandidate]) {
    for item in items {
        let key = mapping(&item.source_id, &item.download_url);
        let db = state.book_db.lock();
        if let Some(id) = db.get_kv(&key) {
            let book = db.get_book(&id).ok().flatten();
            drop(db);
            if book.is_some_and(|b| std::path::Path::new(&b.file_path).is_file()) {
                item.local_book_id = id;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{load_opds, opds_delete, opds_toggle, parse_opds_feed};
    use super::*;

    #[test]
    fn public_opds_defaults_survive_reload() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::test_state::make_test_state(dir.path());
        let list = load_opds(&state);
        assert_eq!(list.len(), 1);
        assert!(list[0].enabled);
        let mut custom = list[0].clone();
        custom.id = "user".into();
        custom.url.push('/');
        custom.enabled = false;
        assert_eq!(defaults(vec![custom], false).len(), 1);
        opds_toggle(&state, "fireside", false).unwrap();
        assert!(!load_opds(&state)[0].enabled);
        assert!(
            state
                .rt
                .block_on(super::super::opds_search(&state, "fireside", "unused"))
                .is_err()
        );
        opds_delete(&state, "fireside").unwrap();
        assert!(load_opds(&state).is_empty());
    }

    #[test]
    fn public_opds_unglue_timeout_is_scoped() {
        let url = "https://unglue.it/api/opds/epub";
        assert_eq!(catalog_timeout(url, 20), 60);
        assert_eq!(catalog_timeout(&format!("{url}/"), 25), 60);
        assert_eq!(catalog_timeout(url, 120), 120);
        assert_eq!(catalog_timeout(FIRESIDE, 25), 25);
        assert_eq!(catalog_timeout(&format!("{url}/other"), 20), 20);
    }

    #[test]
    fn public_opds_files_and_credentials() {
        let xml = r#"<feed xmlns:dc="http://purl.org/dc/terms/"><entry><title>Pride and Prejudice</title>
        <dc:language>English</dc:language><author><name>Jane Austen</name></author>
        <link type="application/pdf" href="/pdf" rel="http://opds-spec.org/acquisition"/>
        <link type="application/epub+zip" href="/epub" rel="http://opds-spec.org/acquisition/open-access"/>
        <link type="application/kepub+zip" href="/kepub" rel="http://opds-spec.org/acquisition/open-access"/>
        <link type="application/epub+zip" href="/buy" rel="http://opds-spec.org/acquisition/buy"/>
        </entry></feed>"#;
        let (items, _, _) = parse_opds_feed(xml, FIRESIDE, "fireside", "Fireside Folio").unwrap();
        assert!(parse_opds_feed("<html/>", FIRESIDE, "fireside", "Fireside Folio").is_err());
        assert_eq!(items.len(), 2);
        assert!(items[0].download_url.ends_with("/epub"));
        assert_eq!(items[0].language, "English");
        let client = Client::new();
        let mut cat = defaults(vec![], false).remove(0);
        cat.username = "member".into();
        let auth = |url| {
            request(&client, &cat, url, "pw")
                .build()
                .unwrap()
                .headers()
                .contains_key("authorization")
        };
        assert!(auth(FIRESIDE));
        assert!(!auth("https://other.example/epub"));
    }

    #[test]
    #[ignore = "只手动核对公共目录和样书，不使用个人书架"]
    fn live_fireside() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::test_state::make_test_state(dir.path());
        let lookup = || {
            state
                .rt
                .block_on(super::super::opds_search(
                    &state,
                    "fireside",
                    "Pride and Prejudice",
                ))
                .unwrap()
        };
        let data = lookup();
        let first = &data["results"][0];
        let url = first["downloadUrl"].as_str().unwrap();
        assert!(
            url.starts_with("https://firesidefolio.com/opds/catalog/get/se-")
                && url.ends_with("/epub")
        );
        let saved = state
            .rt
            .block_on(super::super::opds_download(
                &state,
                "fireside",
                url,
                "Pride and Prejudice",
                "epub",
            ))
            .unwrap();
        assert!(saved["book"]["id"].is_string());
        assert_eq!(lookup()["results"][0]["localBookId"], saved["book"]["id"]);
    }
}

// 命令行和 MCP 只访问公开目录。下载编号限定为该站返回的版本路径。
use super::SipState;
use serde_json::{Value, json};

fn active(state: &SipState) -> Option<OpdsCatalog> {
    super::load_opds(state).into_iter().find(|c| {
        c.enabled
            && is_fireside(&c.url)
            && c.username.is_empty()
            && super::get_opds_password(state, &c.id).is_empty()
    })
}

fn edition_path(url: &str) -> Option<(&str, &str)> {
    let path = url.strip_prefix("https://firesidefolio.com/opds/catalog/")?;
    let file = path
        .strip_prefix("epub/")
        .unwrap_or(path)
        .strip_prefix("get/")?;
    let (id, format) = file.split_once('/')?;
    (!id.is_empty()
        && id.len() <= 512
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_~".contains(&c))
        && matches!(format, "epub" | "pdf"))
    .then_some((id, format))
}

pub(crate) async fn download(state: &SipState, url: &str, title: &str) -> anyhow::Result<Value> {
    let cat = active(state).ok_or_else(|| anyhow::anyhow!("请先启用 Fireside Folio"))?;
    let (_, format) = edition_path(url)
        .ok_or_else(|| anyhow::anyhow!("请使用搜索返回的 Fireside Folio 版本编号"))?;
    super::opds_download(state, &cat.id, url, title, format).await
}

fn works(gut: &Value, fire: &Value, limit: usize) -> Vec<Value> {
    use crate::book_search::fold;
    let mut grouped: Vec<Value> = vec![];
    let mut indices = std::collections::HashMap::new();
    let mut files = std::collections::HashSet::new();
    for (source, data) in [("gutenberg", gut), ("fireside", fire)] {
        for item in data["results"].as_array().into_iter().flatten() {
            let get = |k: &str| item[k].as_str().unwrap_or("");
            let (id, author, version, fine) = if source == "fireside" {
                let url = get("downloadUrl");
                let Some((slug, format)) = edition_path(url) else {
                    continue;
                };
                let version = match slug.strip_prefix("pg-") {
                    Some(n) if format == "epub" => format!("pg-{n}"),
                    _ => format!("{slug}/{format}"),
                };
                let by = item["authors"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("、");
                (url, by, version, slug.starts_with("se-"))
            } else {
                (
                    get("id"),
                    get("author").to_string(),
                    format!("pg-{}", get("id")),
                    false,
                )
            };
            if !files.insert(version) {
                continue;
            }
            let title = get("title");
            let language = match get("language") {
                "English" => "en",
                "Chinese" => "zh",
                "" if source == "gutenberg"
                    && title.starts_with(|c: char| c.is_ascii_alphabetic())
                    && !title.ends_with(')') =>
                {
                    "en"
                }
                other => other,
            };
            let author_key = author.split(", ").collect::<Vec<_>>();
            let by = match author_key.as_slice() {
                [last, first] => format!("{first} {last}"),
                [last, first, date] if date.contains('-') => format!("{first} {last}"),
                _ => author.clone(),
            };
            let key = (fold(title), fold(&by), language.to_lowercase());
            let mut index = grouped.len();
            if !matches!(key.1.as_str(), "" | "anonymous" | "unknown" | "佚名") {
                index = *indices.entry(key).or_insert(index);
            }
            if index == grouped.len() {
                grouped
                    .push(json!({"title":title,"author":author,"language":language,"editions":[]}));
            }
            let editions = grouped[index]["editions"].as_array_mut().unwrap();
            let record = json!({"source":source,"id":id,"format":get("format"),"localBookId":item["localBookId"]});
            let position = if item["localBookId"].is_string() {
                0
            } else if fine {
                editions
                    .iter()
                    .take_while(|e| e["localBookId"].is_string())
                    .count()
            } else {
                editions.len()
            };
            editions.insert(position, record);
        }
    }
    grouped.truncate(limit);
    grouped
}

pub(crate) async fn search(state: &SipState, q: &str, include_gut: bool, limit: usize) -> Value {
    let mut unavailable = Vec::new();
    let term = crate::book_search::foreign_term(q);
    let (gut, fire) = tokio::join!(
        async {
            if include_gut {
                crate::book_discovery::gutenberg_search(state, q).await
            } else {
                Ok(Value::Null)
            }
        },
        async {
            if let Some(cat) = active(state) {
                super::opds_search(state, &cat.id, &term).await
            } else {
                Ok(Value::Null)
            }
        }
    );
    let gut = gut.unwrap_or_else(|_| {
        unavailable.push("gutenberg");
        Value::Null
    });
    let fire = fire.unwrap_or_else(|_| {
        unavailable.push("fireside");
        Value::Null
    });
    json!({"results":works(&gut,&fire,limit),"unavailable":unavailable,"gutenberg":gut})
}

#[test]
fn public_opds_tools_keep_editions() {
    assert_eq!(
        crate::book_search::foreign_term("傲慢與偏見"),
        "Pride and Prejudice"
    );
    let g = json!({"results":[{"id":"1342","author":"Austen, Jane, 1775-1817","title":"Pride and Prejudice","format":"epub"}]});
    let f = json!({"results":[{"downloadUrl":format!("{FIRESIDE}/get/se-a~b/epub"),"authors":["Jane Austen"],"title":"Pride and Prejudice","language":"English","format":"epub"}]});
    let list = works(&g, &f, 10);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["editions"][0]["source"], "fireside");
    assert_eq!(list[0]["editions"][1]["id"], "1342");
    assert!(edition_path("https://example.com/get/test/epub").is_none());
    assert!(edition_path(&format!("{FIRESIDE}/get/../epub")).is_none());
}

#[test]
#[ignore = "只手动验证五个公共书库，不访问私人目录"]
fn live_optional_opds() {
    let dir = tempfile::tempdir().unwrap();
    let state = crate::test_state::make_test_state(dir.path());
    for (id, url, q) in [
        (
            "wikisource",
            "https://ws-export.wmcloud.org/opds/en/Ready_for_export.xml",
            "Treaty",
        ),
        ("unglue", "https://unglue.it/api/opds/epub/", ""),
        ("textos", "https://www.textos.info/catalogo.atom", "quijote"),
        ("wolne", "https://wolnelektury.pl/opds/", "pan"),
        ("anarchist", "https://theanarchistlibrary.org/opds", "art"),
    ] {
        super::opds_save(&state, &json!({"id":id,"name":id,"url":url})).unwrap();
        let data = state
            .rt
            .block_on(super::opds_search(&state, id, q))
            .unwrap();
        let rows = data["results"].as_array().unwrap();
        eprintln!("{id} {}", rows.len());
        assert!(
            rows.iter().any(|r| r["downloadUrl"]
                .as_str()
                .is_some_and(|s| s.starts_with("https://"))),
            "{id}"
        );
    }
}

#[test]
#[ignore = "只手动验证 CLI 与 MCP 的双源联搜"]
fn live_public_opds_tools() {
    let dir = tempfile::tempdir().unwrap();
    let state = crate::test_state::make_test_state(dir.path());
    let answer = state.rt.block_on(search(&state, "傲慢与偏见", true, 12));
    let works = answer["results"].as_array().unwrap();
    assert_eq!(answer["unavailable"], json!([]));
    let matches: Vec<_> = works
        .iter()
        .filter(|w| w["title"] == "Pride and Prejudice")
        .collect();
    eprintln!("同名作品及可读版本 {matches:?}");
    assert_eq!(matches.len(), 1);
    let files = matches[0]["editions"].as_array().unwrap();
    assert_eq!(files[0]["source"], "fireside");
    assert!(files.iter().any(|e| e["id"] == "1342"));
    assert!(files.iter().any(|e| e["id"] == "42671"));
    assert!(
        !files
            .iter()
            .any(|e| matches!(e["id"].as_str(), Some("26301" | "20686" | "20687")))
    );
}
