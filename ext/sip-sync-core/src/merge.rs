//! [INPUT]: Two domain snapshots (local and remote) with HLC metadata.
//! [OUTPUT]: Commutative, associative, idempotent deterministic mergers for every sip-sync-v2 domain.
//! [POS]: Core CRDT/LWW-Element-Set semantic merge engine shared identically by desktop and mobile.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::hlc::{merge_lww, Hlc};
use crate::paths::canonical_feed_key;
use crate::schema::*;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashSet};

fn max_hlc(a: &Hlc, b: &Hlc) -> Hlc {
    if b > a {
        b.clone()
    } else {
        a.clone()
    }
}

// ── 1. Books Catalog & Notes ─────────────────────────────────────────────────

pub fn merge_book_entry(a: &SyncedBookEntry, b: &SyncedBookEntry) -> SyncedBookEntry {
    let mut out = a.clone();
    if out.file_hash.is_empty() {
        out.file_hash = b.file_hash.clone();
    }
    // Preserve first non-empty immutable remote_path (prefer non-empty older/canonical path cleanly)
    if out.remote_path.is_empty() {
        out.remote_path = b.remote_path.clone();
    } else if !b.remote_path.is_empty() && b.added_hlc < out.added_hlc && !b.added_hlc.is_zero() {
        out.remote_path = b.remote_path.clone();
    }
    if out.file_name.is_empty() {
        out.file_name = b.file_name.clone();
    }
    if out.format.is_empty() {
        out.format = b.format.clone();
    }
    if out.file_size <= 0 {
        out.file_size = b.file_size;
    }
    if out.cover_hash.is_empty() && !b.cover_hash.is_empty() {
        out.cover_hash = b.cover_hash.clone();
        out.cover_ext = b.cover_ext.clone();
    }
    out.is_starter = out.is_starter || b.is_starter;
    out.added_hlc = max_hlc(&out.added_hlc, &b.added_hlc);
    out.shelf_hidden_hlc = max_hlc(&out.shelf_hidden_hlc, &b.shelf_hidden_hlc);
    out.blob_purged_hlc = max_hlc(&out.blob_purged_hlc, &b.blob_purged_hlc);

    // Metadata fields follow meta_hlc
    if b.meta_hlc > out.meta_hlc {
        out.title = b.title.clone();
        out.author = b.author.clone();
        out.language = b.language.clone();
        out.description = b.description.clone();
        out.tags = b.tags.clone();
        out.publisher = b.publisher.clone();
        out.isbn = b.isbn.clone();
        out.rating = b.rating;
        out.meta_hlc = b.meta_hlc.clone();
    } else if b.meta_hlc == out.meta_hlc {
        if out.title.is_empty() {
            out.title = b.title.clone();
        }
        if out.author.is_empty() {
            out.author = b.author.clone();
        }
        if out.tags.is_empty() {
            out.tags = b.tags.clone();
        }
    }

    // Progress fields follow progress_hlc (reading_seconds is monotonic max)
    out.reading_seconds = out.reading_seconds.max(b.reading_seconds);
    out.last_read_at = out.last_read_at.max(b.last_read_at);
    if b.progress_hlc > out.progress_hlc {
        out.status = b.status.clone();
        out.progress_fraction = b.progress_fraction;
        out.last_page = b.last_page;
        out.total_pages = b.total_pages.max(out.total_pages);
        out.current_chapter = b.current_chapter.clone();
        out.anchor = b.anchor.clone();
        out.progress_hlc = b.progress_hlc.clone();
    } else if out.anchor.is_none() && b.anchor.is_some() {
        out.anchor = b.anchor.clone();
    }
    out
}

pub fn merge_books_catalog(a: &BooksCatalogDomain, b: &BooksCatalogDomain) -> BooksCatalogDomain {
    let mut books = a.books.clone();
    for (hash, entry) in &b.books {
        books
            .entry(hash.clone())
            .and_modify(|existing| *existing = merge_book_entry(existing, entry))
            .or_insert_with(|| entry.clone());
    }
    BooksCatalogDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        books,
    }
}

pub fn is_book_visible_on_shelf(entry: &SyncedBookEntry) -> bool {
    let deleted = max_hlc(&entry.shelf_hidden_hlc, &entry.blob_purged_hlc);
    if deleted.is_zero() {
        return true;
    }
    entry.added_hlc > deleted || entry.progress_hlc > deleted
}

pub fn merge_highlight(a: &SyncedHighlight, b: &SyncedHighlight) -> SyncedHighlight {
    let base = if b.updated_hlc > a.updated_hlc { b } else { a };
    let other = if b.updated_hlc > a.updated_hlc { a } else { b };
    let mut out = base.clone();
    if b.range_hlc > a.range_hlc {
        out.quote_orig = b.quote_orig.clone();
        out.anchor = b.anchor.clone();
        out.range_hlc = b.range_hlc.clone();
    } else if a.range_hlc > b.range_hlc {
        out.quote_orig = a.quote_orig.clone();
        out.anchor = a.anchor.clone();
        out.range_hlc = a.range_hlc.clone();
    } else {
        if out.quote_orig.is_empty() {
            out.quote_orig = other.quote_orig.clone();
        }
        if out.anchor.is_none() {
            out.anchor = other.anchor.clone();
        }
    }
    // `quote_zh` follows its own `quote_zh_hlc` so range resizes on a client that doesn't edit
    // translations never wipe manual `quote_zh` edits.
    if b.quote_zh_hlc > a.quote_zh_hlc {
        out.quote_zh = b.quote_zh.clone();
        out.quote_zh_hlc = b.quote_zh_hlc.clone();
    } else if a.quote_zh_hlc > b.quote_zh_hlc {
        out.quote_zh = a.quote_zh.clone();
        out.quote_zh_hlc = a.quote_zh_hlc.clone();
    } else if !a.quote_zh.is_empty() && b.quote_zh.is_empty() {
        out.quote_zh = a.quote_zh.clone();
    } else if a.quote_zh.is_empty() && !b.quote_zh.is_empty() {
        out.quote_zh = b.quote_zh.clone();
    } else {
        out.quote_zh = pick_longer(&a.quote_zh, &b.quote_zh);
    }
    if out.source_url.is_empty() {
        out.source_url = other.source_url.clone();
    }
    if out.cue_start_sec.is_none() {
        out.cue_start_sec = other.cue_start_sec;
        out.cue_end_sec = other.cue_end_sec;
    }
    if b.note_hlc > a.note_hlc {
        out.note = b.note.clone();
        out.note_hlc = b.note_hlc.clone();
    } else {
        out.note = a.note.clone();
        out.note_hlc = a.note_hlc.clone();
    }
    if b.color_hlc > a.color_hlc {
        out.color = b.color.clone();
        out.color_hlc = b.color_hlc.clone();
    } else {
        out.color = a.color.clone();
        out.color_hlc = a.color_hlc.clone();
    }
    if b.style_hlc > a.style_hlc {
        out.style = b.style.clone();
        out.style_hlc = b.style_hlc.clone();
    } else {
        out.style = a.style.clone();
        out.style_hlc = a.style_hlc.clone();
    }
    if b.tags_hlc > a.tags_hlc {
        out.tags = b.tags.clone();
        out.tags_hlc = b.tags_hlc.clone();
    } else {
        out.tags = a.tags.clone();
        out.tags_hlc = a.tags_hlc.clone();
    }
    out.created_at = match (a.created_at, b.created_at) {
        (0, x) | (x, 0) => x,
        (x, y) => x.min(y),
    };
    out.updated_hlc = max_hlc(&a.updated_hlc, &b.updated_hlc);
    out.deleted_hlc = max_hlc(&a.deleted_hlc, &b.deleted_hlc);
    out
}

pub fn merge_book_notes(a: &BookNotesDomain, b: &BookNotesDomain) -> BookNotesDomain {
    let mut bookmarks = a.bookmarks.clone();
    for (id, bm) in &b.bookmarks {
        bookmarks
            .entry(id.clone())
            .and_modify(|ex| {
                let mut merged = if bm.updated_hlc > ex.updated_hlc {
                    bm.clone()
                } else {
                    ex.clone()
                };
                if merged.anchor.is_none() {
                    merged.anchor = ex.anchor.clone().or_else(|| bm.anchor.clone());
                }
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &bm.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &bm.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| bm.clone());
    }

    let mut highlights = a.highlights.clone();
    for (id, hl) in &b.highlights {
        highlights
            .entry(id.clone())
            .and_modify(|ex| *ex = merge_highlight(ex, hl))
            .or_insert_with(|| hl.clone());
    }

    let mut chats = a.chats.clone();
    for (id, ch) in &b.chats {
        chats
            .entry(id.clone())
            .and_modify(|ex| {
                let mut merged = if ch.updated_hlc > ex.updated_hlc
                    || (ch.updated_hlc == ex.updated_hlc && ch.turns.len() > ex.turns.len())
                {
                    ch.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &ch.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &ch.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| ch.clone());
    }

    let mut glossary = a.glossary.clone();
    for (k, v) in &b.glossary {
        glossary
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let pdf_markup_has_content = |val: &Value| -> bool {
        let Some(obj) = val.as_object() else {
            return !val.is_null();
        };
        let strokes = obj.get("strokes").and_then(Value::as_array);
        let boxes = obj.get("textBoxes").and_then(Value::as_array);
        if strokes.is_some() || boxes.is_some() {
            return strokes.is_some_and(|s| !s.is_empty()) || boxes.is_some_and(|b| !b.is_empty());
        }
        !obj.is_empty()
    };

    let (mut pdf_annotations, pdf_markup_hlc) = if b.pdf_markup_hlc > a.pdf_markup_hlc {
        let mut merged_pdf = a.pdf_annotations.clone();
        for (k, v) in &b.pdf_annotations {
            if k == "markup" && !pdf_markup_has_content(&v.value) && b.pdf_markup_hlc.is_zero() {
                continue;
            }
            merged_pdf.insert(k.clone(), v.clone());
        }
        (merged_pdf, b.pdf_markup_hlc.clone())
    } else if a.pdf_markup_hlc > b.pdf_markup_hlc {
        let mut merged_pdf = b.pdf_annotations.clone();
        for (k, v) in &a.pdf_annotations {
            merged_pdf.insert(k.clone(), v.clone());
        }
        (merged_pdf, a.pdf_markup_hlc.clone())
    } else {
        let mut merged_pdf = a.pdf_annotations.clone();
        for (k, v) in &b.pdf_annotations {
            merged_pdf
                .entry(k.clone())
                .and_modify(|ex| {
                    if k == "markup" {
                        let ex_has = pdf_markup_has_content(&ex.value);
                        let in_has = pdf_markup_has_content(&v.value);
                        if !ex_has && in_has {
                            *ex = v.clone();
                        } else if ex_has && !in_has {
                            // Never let an empty legacy markup payload erase real strokes/textBoxes.
                        } else {
                            *ex = merge_lww(ex, v);
                        }
                    } else {
                        *ex = merge_lww(ex, v);
                    }
                })
                .or_insert_with(|| v.clone());
        }
        (merged_pdf, a.pdf_markup_hlc.clone())
    };
    // If the side with older `pdf_markup_hlc` had a non-empty markup and the newer side had an
    // empty markup with zero `pdf_markup_hlc`, keep the non-empty one.
    if let (Some(am), Some(bm)) = (a.pdf_annotations.get("markup"), b.pdf_annotations.get("markup"))
    {
        let a_has = pdf_markup_has_content(&am.value);
        let b_has = pdf_markup_has_content(&bm.value);
        if a_has && !b_has && b.pdf_markup_hlc.is_zero() {
            pdf_annotations.insert("markup".to_string(), am.clone());
        } else if b_has && !a_has && a.pdf_markup_hlc.is_zero() {
            pdf_annotations.insert("markup".to_string(), bm.clone());
        }
    }

    BookNotesDomain {
        version: a.version.max(b.version),
        file_hash: if !a.file_hash.is_empty() {
            a.file_hash.clone()
        } else {
            b.file_hash.clone()
        },
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        bookmarks,
        highlights,
        chats,
        draft_text: merge_lww(&a.draft_text, &b.draft_text),
        glossary,
        pdf_markup_hlc,
        pdf_annotations,
    }
}

// ── 2. Subscriptions & Lossless 2-Level Folders ──────────────────────────────

pub fn is_folder_alive(f: &SyncedFolder) -> bool {
    f.deleted_hlc.is_zero() || f.updated_hlc > f.deleted_hlc
}

/// Sanitize folder hierarchy: strictly at most 2 levels, no self-parent, no dangling parent, no cycles.
pub fn sanitize_folders(folders: &mut BTreeMap<String, SyncedFolder>) {
    let alive: HashSet<String> = folders
        .iter()
        .filter(|(_, f)| is_folder_alive(f))
        .map(|(k, _)| k.clone())
        .collect();
    let parents_snapshot: BTreeMap<String, Option<String>> = folders
        .iter()
        .map(|(k, f)| (k.clone(), f.parent.clone()))
        .collect();

    for (name, folder) in folders.iter_mut() {
        let Some(ref p) = folder.parent else {
            continue;
        };
        if p.is_empty() || p == name || !alive.contains(p) {
            folder.parent = None;
            continue;
        }
        // Strictly cap at 2 levels: if parent itself has a valid parent, promote current to root.
        if let Some(Some(grandparent)) = parents_snapshot.get(p) {
            if !grandparent.is_empty() && grandparent != p && alive.contains(grandparent) {
                folder.parent = None;
            }
        }
    }
}

pub fn is_media_feed_kind(kind: &str) -> bool {
    matches!(
        kind.trim().to_ascii_lowercase().as_str(),
        "podcast" | "video" | "youtube" | "bilibili" | "xiaoyuzhou" | "ted" | "qiaomu"
    )
}

pub fn is_media_show_url(url: &str) -> bool {
    let low = url.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    const PATTERNS: &[&str] = &[
        "space.bilibili.com/",
        "xiaoyuzhoufm.com/podcast/",
        "ted.com/talks",
        "youtube.com/feeds/videos.xml",
        "podcasts.apple.com/",
        "rss.qiaomu.ai/sources/",
        "lex.qiaomu.ai",
        "nopriors.qiaomu.ai",
        "latetalk.qiaomu.ai",
        "allin.qiaomu.ai",
        "cogrev.qiaomu.ai",
        "trainingdata.qiaomu.ai",
        "unsupervised.qiaomu.ai",
        "42zhangjing.qiaomu.ai",
        "crossing.qiaomu.ai",
        "aialchemy.qiaomu.ai",
        "zhangxiaojun.qiaomu.ai",
        "35huan.qiaomu.ai",
        "zhixing.qiaomu.ai",
        "mianji.qiaomu.ai",
    ];
    PATTERNS.iter().any(|p| low.contains(p))
}

pub fn infer_media_show_kind(kind_hint: &str, url: &str) -> String {
    let low = url.trim().to_ascii_lowercase();
    if low.contains("space.bilibili.com/") {
        return "bilibili".to_string();
    }
    if low.contains("xiaoyuzhoufm.com/podcast/") {
        return "xiaoyuzhou".to_string();
    }
    if low.contains("ted.com/talks") {
        return "ted".to_string();
    }
    if low.contains("youtube.com/feeds/videos.xml") {
        return "youtube".to_string();
    }
    if low.contains("rss.qiaomu.ai/sources/")
        || [
            "lex.qiaomu.ai",
            "nopriors.qiaomu.ai",
            "latetalk.qiaomu.ai",
            "allin.qiaomu.ai",
            "cogrev.qiaomu.ai",
            "trainingdata.qiaomu.ai",
            "unsupervised.qiaomu.ai",
            "42zhangjing.qiaomu.ai",
            "crossing.qiaomu.ai",
            "aialchemy.qiaomu.ai",
            "zhangxiaojun.qiaomu.ai",
            "35huan.qiaomu.ai",
            "zhixing.qiaomu.ai",
            "mianji.qiaomu.ai",
        ]
        .iter()
        .any(|p| low.contains(p))
    {
        return "qiaomu".to_string();
    }
    match kind_hint.trim().to_ascii_lowercase().as_str() {
        "bilibili" | "xiaoyuzhou" | "ted" | "youtube" | "qiaomu" | "podcast" => {
            kind_hint.trim().to_ascii_lowercase()
        }
        _ => "podcast".to_string(),
    }
}

pub fn infer_social_platform(url: &str) -> &'static str {
    let low = url.trim().to_ascii_lowercase();
    if low.contains("x.com/") || low.contains("twitter.com/") {
        "x"
    } else if low.contains("web.okjike.com/u/") || low.contains("okjike.com/u/") {
        "jike"
    } else if low.contains("weibo.com/u/") {
        "weibo"
    } else if low.contains("zhihu.com/people/") {
        "zhihu"
    } else if low.contains("xiaohongshu.com/user/") {
        "xiaohongshu"
    } else if low.contains("reddit.com/r/") {
        "reddit"
    } else if low.contains("news.ycombinator.com/") {
        "hn"
    } else {
        ""
    }
}

pub fn is_social_feed_identity(id: &str, kind: &str, platform: &str, url: &str) -> bool {
    if kind.trim().eq_ignore_ascii_case("social") || id.starts_with("social:") {
        return true;
    }
    let plat = platform.trim().to_ascii_lowercase();
    if matches!(
        plat.as_str(),
        "x" | "twitter"
            | "jike"
            | "weibo"
            | "zhihu"
            | "reddit"
            | "xiaohongshu"
            | "hn"
            | "bluesky"
            | "telegram"
            | "threads"
            | "pinterest"
    ) {
        return true;
    }
    !infer_social_platform(url).is_empty()
}

pub fn normalize_desktop_feed_kind(id: &str, kind: &str, platform: &str, url: &str) -> &'static str {
    if is_social_feed_identity(id, kind, platform, url) {
        "social"
    } else {
        "rss"
    }
}

pub fn is_desktop_only_feed(id: &str, kind: &str, platform: &str, url: &str) -> bool {
    if is_social_feed_identity(id, kind, platform, url) {
        return true;
    }
    let trimmed = url.trim().to_ascii_lowercase();
    !trimmed.is_empty() && !trimmed.starts_with("http://") && !trimmed.starts_with("https://")
}

pub fn feed_requires_desktop(
    fetch_mode: &str,
    id: &str,
    kind: &str,
    platform: &str,
    url: &str,
) -> bool {
    if fetch_mode.trim().eq_ignore_ascii_case("desktop_only") {
        return true;
    }
    is_desktop_only_feed(id, kind, platform, url)
}

pub fn is_polluted_media_feed(
    id: &str,
    kind: &str,
    url: &str,
    known_media_keys: &BTreeSet<String>,
) -> bool {
    if is_media_feed_kind(kind) {
        return true;
    }
    let key = canonical_feed_key(url);
    let in_media = !key.is_empty() && known_media_keys.contains(&key);
    let is_media_url = is_media_show_url(url);
    (id.starts_with("rss:") && (in_media || is_media_url)) || (in_media && is_media_url)
}

fn pick_desktop_preferred_id(a: &SyncedFeed, b: &SyncedFeed) -> String {
    let rank = |id: &str| -> u8 {
        let t = id.trim();
        if t.is_empty() {
            0
        } else if t.starts_with("rss:") {
            1
        } else if t.starts_with("desk:") {
            1
        } else {
            2
        }
    };
    let ra = rank(&a.id);
    let rb = rank(&b.id);
    if ra != rb {
        if ra > rb {
            a.id.clone()
        } else {
            b.id.clone()
        }
    } else if a.updated_hlc != b.updated_hlc {
        if a.updated_hlc > b.updated_hlc {
            a.id.clone()
        } else {
            b.id.clone()
        }
    } else if a.id <= b.id {
        a.id.clone()
    } else {
        b.id.clone()
    }
}

fn pick_non_empty_lww(va: &str, ha: &Hlc, vb: &str, hb: &Hlc) -> String {
    match (va.trim().is_empty(), vb.trim().is_empty()) {
        (true, true) => String::new(),
        (false, true) => va.to_string(),
        (true, false) => vb.to_string(),
        (false, false) => {
            if ha > hb {
                va.to_string()
            } else if hb > ha {
                vb.to_string()
            } else if va <= vb {
                va.to_string()
            } else {
                vb.to_string()
            }
        }
    }
}

pub fn merge_subscriptions(a: &SubscriptionsDomain, b: &SubscriptionsDomain) -> SubscriptionsDomain {
    let mut media_shows = a.media_shows.clone();
    for (k, incoming) in &b.media_shows {
        media_shows
            .entry(k.clone())
            .and_modify(|ex| {
                let (mut merged, other) = if incoming.updated_hlc > ex.updated_hlc {
                    (incoming.clone(), &*ex)
                } else if ex.updated_hlc > incoming.updated_hlc {
                    (ex.clone(), incoming)
                } else if incoming.id < ex.id {
                    (incoming.clone(), &*ex)
                } else {
                    (ex.clone(), incoming)
                };
                if merged.feed_url.is_empty() {
                    merged.feed_url = other.feed_url.clone();
                }
                if merged.title.is_empty() {
                    merged.title = other.title.clone();
                }
                if merged.kind.is_empty() {
                    merged.kind = other.kind.clone();
                }
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }

    let mut feeds = a.feeds.clone();
    for (k, incoming) in &b.feeds {
        feeds
            .entry(k.clone())
            .and_modify(|ex| {
                let (mut merged, other) = if incoming.updated_hlc > ex.updated_hlc {
                    (incoming.clone(), &*ex)
                } else if ex.updated_hlc > incoming.updated_hlc {
                    (ex.clone(), incoming)
                } else if incoming.id < ex.id {
                    (incoming.clone(), &*ex)
                } else {
                    (ex.clone(), incoming)
                };
                if incoming.folder_hlc > ex.folder_hlc {
                    merged.folder = incoming.folder.clone();
                    merged.folder_hlc = incoming.folder_hlc.clone();
                } else if ex.folder_hlc > incoming.folder_hlc {
                    merged.folder = ex.folder.clone();
                    merged.folder_hlc = ex.folder_hlc.clone();
                } else {
                    merged.folder = pick_non_empty_lww(
                        &ex.folder,
                        &ex.folder_hlc,
                        &incoming.folder,
                        &incoming.folder_hlc,
                    );
                    merged.folder_hlc = ex.folder_hlc.clone();
                }
                if merged.url.is_empty() {
                    merged.url = other.url.clone();
                }
                merged.id = pick_desktop_preferred_id(ex, incoming);
                if merged.title.is_empty() {
                    merged.title = other.title.clone();
                }
                if merged.site_url.is_empty() {
                    merged.site_url = other.site_url.clone();
                }
                if merged.icon_url.is_empty() {
                    merged.icon_url = other.icon_url.clone();
                }
                merged.platform = pick_non_empty_lww(
                    &ex.platform,
                    &ex.updated_hlc,
                    &incoming.platform,
                    &incoming.updated_hlc,
                );
                merged.handle = pick_non_empty_lww(
                    &ex.handle,
                    &ex.updated_hlc,
                    &incoming.handle,
                    &incoming.updated_hlc,
                );
                let ex_social =
                    is_social_feed_identity(&ex.id, &ex.kind, &ex.platform, &ex.url);
                let in_social = is_social_feed_identity(
                    &incoming.id,
                    &incoming.kind,
                    &incoming.platform,
                    &incoming.url,
                );
                if ex_social || in_social {
                    merged.kind = "social".to_string();
                } else if is_media_feed_kind(&ex.kind) || is_media_feed_kind(&incoming.kind) {
                    let chosen = if is_media_feed_kind(&merged.kind) {
                        &merged.kind
                    } else if is_media_feed_kind(&ex.kind) {
                        &ex.kind
                    } else {
                        &incoming.kind
                    };
                    merged.kind = chosen.trim().to_ascii_lowercase();
                } else if merged.kind.eq_ignore_ascii_case("article")
                    || ex.kind.eq_ignore_ascii_case("rss")
                    || incoming.kind.eq_ignore_ascii_case("rss")
                {
                    merged.kind = "rss".to_string();
                }
                if feed_requires_desktop(
                    &ex.fetch_mode,
                    &ex.id,
                    &ex.kind,
                    &ex.platform,
                    &ex.url,
                ) || feed_requires_desktop(
                    &incoming.fetch_mode,
                    &incoming.id,
                    &incoming.kind,
                    &incoming.platform,
                    &incoming.url,
                ) {
                    merged.fetch_mode = "desktop_only".to_string();
                } else {
                    merged.fetch_mode = pick_non_empty_lww(
                        &ex.fetch_mode,
                        &ex.updated_hlc,
                        &incoming.fetch_mode,
                        &incoming.updated_hlc,
                    );
                }
                merged.created_at = match (ex.created_at, incoming.created_at) {
                    (0, v) | (v, 0) => v,
                    (x, y) => x.min(y),
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }

    // Normalize single-side entries and promote media feeds (e.g. from older mobile clients)
    // into `media_shows`, then drop polluted media mirrors from `feeds`.
    for (k, f) in feeds.iter_mut() {
        let is_alive = f.deleted_hlc.is_zero() || f.updated_hlc > f.deleted_hlc;
        if is_social_feed_identity(&f.id, &f.kind, &f.platform, &f.url) {
            f.kind = "social".to_string();
            if f.platform.trim().is_empty() {
                let inferred = infer_social_platform(&f.url);
                if !inferred.is_empty() {
                    f.platform = inferred.to_string();
                }
            }
        } else if is_media_feed_kind(&f.kind) {
            f.kind = f.kind.trim().to_ascii_lowercase();
            if is_alive && !f.url.trim().is_empty() && !media_shows.contains_key(k) {
                media_shows.insert(
                    k.clone(),
                    SyncedMediaShow {
                        key: k.clone(),
                        id: f.id.clone(),
                        feed_url: f.url.clone(),
                        kind: infer_media_show_kind(&f.kind, &f.url),
                        title: f.title.clone(),
                        author: String::new(),
                        cover: f.icon_url.clone(),
                        link: f.site_url.clone(),
                        alias: String::new(),
                        group_name: f.folder.clone(),
                        updated_hlc: f.updated_hlc.clone(),
                        deleted_hlc: f.deleted_hlc.clone(),
                    },
                );
            }
        } else if f.kind.eq_ignore_ascii_case("article") {
            f.kind = "rss".to_string();
        }
        if feed_requires_desktop(&f.fetch_mode, &f.id, &f.kind, &f.platform, &f.url) {
            f.fetch_mode = "desktop_only".to_string();
        }
    }
    let alive_media_keys: BTreeSet<String> = media_shows
        .iter()
        .filter(|(_, s)| s.deleted_hlc.is_zero() || s.updated_hlc > s.deleted_hlc)
        .map(|(k, _)| k.clone())
        .collect();
    feeds.retain(|_, f| !is_polluted_media_feed(&f.id, &f.kind, &f.url, &alive_media_keys));

    let mut qiaomu_overrides = a.qiaomu_overrides.clone();
    for (k, incoming) in &b.qiaomu_overrides {
        qiaomu_overrides
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.updated_hlc > ex.updated_hlc {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }

    // Lossless folder merge: parent_hlc and order_hlc are tracked independently so a
    // single-level mobile device creating/touching a folder never wipes desktop parent links.
    let mut folders = a.folders.clone();
    for (name, incoming) in &b.folders {
        folders
            .entry(name.clone())
            .and_modify(|ex| {
                let (parent, parent_hlc) = if incoming.parent_hlc > ex.parent_hlc {
                    (incoming.parent.clone(), incoming.parent_hlc.clone())
                } else {
                    (ex.parent.clone(), ex.parent_hlc.clone())
                };
                let (order, order_hlc) = if incoming.order_hlc > ex.order_hlc {
                    (incoming.order, incoming.order_hlc.clone())
                } else {
                    (ex.order, ex.order_hlc.clone())
                };
                *ex = SyncedFolder {
                    name: name.clone(),
                    parent,
                    order,
                    parent_hlc,
                    order_hlc,
                    updated_hlc: max_hlc(&ex.updated_hlc, &incoming.updated_hlc),
                    deleted_hlc: max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc),
                };
            })
            .or_insert_with(|| incoming.clone());
    }
    sanitize_folders(&mut folders);

    let mut media_show_groups = a.media_show_groups.clone();
    for (k, v) in &b.media_show_groups {
        media_show_groups
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let mut media_show_names = a.media_show_names.clone();
    for (k, v) in &b.media_show_names {
        media_show_names
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let mut subscription_order = a.subscription_order.clone();
    for (k, v) in &b.subscription_order {
        subscription_order
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let mut opds_sources = a.opds_sources.clone();
    for (k, incoming) in &b.opds_sources {
        opds_sources
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.updated_hlc > ex.updated_hlc
                    || (incoming.updated_hlc == ex.updated_hlc && incoming.url < ex.url)
                {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                if merged.name.is_empty() {
                    merged.name = if !ex.name.is_empty() {
                        ex.name.clone()
                    } else {
                        incoming.name.clone()
                    };
                }
                if merged.url.is_empty() {
                    merged.url = if !ex.url.is_empty() {
                        ex.url.clone()
                    } else {
                        incoming.url.clone()
                    };
                }
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }

    SubscriptionsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        feeds,
        media_shows,
        qiaomu_overrides,
        folders,
        media_show_groups,
        media_show_names,
        subscription_order,
        opds_sources,
    }
}

// ── 3. Reading & Playback State ──────────────────────────────────────────────

pub fn merge_reading_state(a: &ReadingStateDomain, b: &ReadingStateDomain) -> ReadingStateDomain {
    let mut articles = a.articles.clone();
    for (k, incoming) in &b.articles {
        articles
            .entry(k.clone())
            .and_modify(|ex| {
                if incoming.read_hlc > ex.read_hlc {
                    ex.is_read = incoming.is_read;
                    ex.read_hlc = incoming.read_hlc.clone();
                }
                if incoming.saved_hlc > ex.saved_hlc {
                    ex.is_saved = incoming.is_saved;
                    ex.saved_hlc = incoming.saved_hlc.clone();
                }
                if incoming.progress_hlc > ex.progress_hlc {
                    ex.progress_fraction = incoming.progress_fraction;
                    ex.progress_hlc = incoming.progress_hlc.clone();
                }
                if ex.title.is_empty() {
                    ex.title = incoming.title.clone();
                }
                if ex.source_title.is_empty() {
                    ex.source_title = incoming.source_title.clone();
                }
                if ex.url.is_empty() {
                    ex.url = incoming.url.clone();
                }
            })
            .or_insert_with(|| incoming.clone());
    }

    let mut episodes = a.episodes.clone();
    for (k, incoming) in &b.episodes {
        episodes
            .entry(k.clone())
            .and_modify(|ex| {
                if incoming.updated_hlc > ex.updated_hlc {
                    ex.progress_sec = incoming.progress_sec;
                    ex.duration_sec = incoming.duration_sec.max(ex.duration_sec);
                    ex.completed = incoming.completed;
                    ex.updated_hlc = incoming.updated_hlc.clone();
                } else {
                    ex.duration_sec = ex.duration_sec.max(incoming.duration_sec);
                }
                if incoming.saved_hlc > ex.saved_hlc {
                    ex.is_saved = incoming.is_saved;
                    ex.saved_hlc = incoming.saved_hlc.clone();
                }
                for (sec, pin) in &incoming.audio_pins {
                    ex.audio_pins
                        .entry(*sec)
                        .and_modify(|cur| *cur = merge_lww(cur, pin))
                        .or_insert_with(|| pin.clone());
                }
            })
            .or_insert_with(|| incoming.clone());
    }

    ReadingStateDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        articles,
        episodes,
    }
}

// ── 4. Cross-Modal Highlights ────────────────────────────────────────────────

pub fn merge_highlights(a: &HighlightsDomain, b: &HighlightsDomain) -> HighlightsDomain {
    let mut items = a.items.clone();
    for (id, hl) in &b.items {
        items
            .entry(id.clone())
            .and_modify(|ex| *ex = merge_highlight(ex, hl))
            .or_insert_with(|| hl.clone());
    }
    HighlightsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        items,
    }
}

// ── 5. Vocabulary ────────────────────────────────────────────────────────────

pub fn merge_vocab(a: &VocabDomain, b: &VocabDomain) -> VocabDomain {
    let mut words = a.words.clone();
    let is_real_card = |c: &CanonicalFsrsCard| -> bool {
        c.reps > 0 || c.stability > 0.0 || c.last_review > 0 || c.due > 0
    };
    for (k, incoming) in &b.words {
        words
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.last_review_at > ex.last_review_at
                    || (incoming.last_review_at == ex.last_review_at
                        && incoming.updated_hlc > ex.updated_hlc)
                {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                if merged.meaning.is_empty() {
                    merged.meaning = if !ex.meaning.is_empty() {
                        ex.meaning.clone()
                    } else {
                        incoming.meaning.clone()
                    };
                }
                if merged.context.is_empty() {
                    merged.context = if !ex.context.is_empty() {
                        ex.context.clone()
                    } else {
                        incoming.context.clone()
                    };
                }
                if merged.source_key.is_empty() {
                    merged.source_key = if !ex.source_key.is_empty() {
                        ex.source_key.clone()
                    } else {
                        incoming.source_key.clone()
                    };
                }
                if merged.source_title.is_empty() {
                    merged.source_title = if !ex.source_title.is_empty() {
                        ex.source_title.clone()
                    } else {
                        incoming.source_title.clone()
                    };
                }
                merged.fsrs = match (&ex.fsrs, &incoming.fsrs) {
                    (Some(ca), Some(cb)) => {
                        let a_real = is_real_card(ca);
                        let b_real = is_real_card(cb);
                        if b_real && !a_real {
                            Some(cb.clone())
                        } else if a_real && !b_real {
                            Some(ca.clone())
                        } else if (cb.reps, cb.last_review, cb.due)
                            > (ca.reps, ca.last_review, ca.due)
                        {
                            Some(cb.clone())
                        } else {
                            Some(ca.clone())
                        }
                    }
                    (Some(ca), None) => Some(ca.clone()),
                    (None, Some(cb)) => Some(cb.clone()),
                    (None, None) => None,
                };
                merged.reps = ex.reps.max(incoming.reps);
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }

    let mut known_words = a.known_words.clone();
    for (k, v) in &b.known_words {
        known_words
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    VocabDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        words,
        known_words,
    }
}

// ── 6. Transcripts Index & Dual-Track Blobs ──────────────────────────────────

fn transcript_rank<'a>(
    edited: bool,
    tier: u8,
    hlc: &'a Hlc,
) -> (u8, u8, &'a Hlc) {
    (u8::from(edited), tier, hlc)
}

pub fn should_replace_transcript_ref(
    existing: &SyncedTranscriptRef,
    candidate: &SyncedTranscriptRef,
) -> bool {
    transcript_rank(
        candidate.edited_by_user,
        candidate.model_tier,
        &candidate.updated_hlc,
    ) > transcript_rank(
        existing.edited_by_user,
        existing.model_tier,
        &existing.updated_hlc,
    )
}

pub fn merge_transcripts_index(
    a: &TranscriptsIndexDomain,
    b: &TranscriptsIndexDomain,
) -> TranscriptsIndexDomain {
    let mut entries = a.entries.clone();
    for (ep_key, incoming) in &b.entries {
        entries
            .entry(ep_key.clone())
            .and_modify(|ex| {
                let mut merged = if should_replace_transcript_ref(ex, incoming) {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                // Merge translation_langs map independently so zh translation from one device
                // and original transcript from another both survive.
                merged.has_zh = ex.has_zh || incoming.has_zh;
                for (lang, hlc) in &ex.translation_langs {
                    merged
                        .translation_langs
                        .entry(lang.clone())
                        .and_modify(|cur| *cur = max_hlc(cur, hlc))
                        .or_insert_with(|| hlc.clone());
                }
                for (lang, hlc) in &incoming.translation_langs {
                    merged
                        .translation_langs
                        .entry(lang.clone())
                        .and_modify(|cur| *cur = max_hlc(cur, hlc))
                        .or_insert_with(|| hlc.clone());
                }
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }
    TranscriptsIndexDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        entries,
    }
}

pub fn merge_transcript_blobs(a: &TranscriptBlob, b: &TranscriptBlob) -> TranscriptBlob {
    let pick_b = transcript_rank(b.edited_by_user, b.model_tier, &b.updated_hlc)
        > transcript_rank(a.edited_by_user, a.model_tier, &a.updated_hlc);
    let mut out = if pick_b { b.clone() } else { a.clone() };
    let other = if pick_b { a } else { b };
    if out.cues.is_empty() && !other.cues.is_empty() {
        out.cues = other.cues.clone();
        out.language = other.language.clone();
        out.source = other.source.clone();
    }
    // Merge per-language translation tracks independently.
    for (lang, track) in &other.translations {
        out.translations
            .entry(lang.clone())
            .and_modify(|cur| {
                if transcript_rank(track.edited_by_user, track.model_tier, &track.updated_hlc)
                    > transcript_rank(cur.edited_by_user, cur.model_tier, &cur.updated_hlc)
                    || (cur.items.is_empty() && !track.items.is_empty())
                {
                    *cur = track.clone();
                }
            })
            .or_insert_with(|| track.clone());
    }
    out
}

// ── 7. Clips Index ───────────────────────────────────────────────────────────

pub fn merge_clips_index(a: &ClipsIndexDomain, b: &ClipsIndexDomain) -> ClipsIndexDomain {
    let mut entries = a.entries.clone();
    for (k, incoming) in &b.entries {
        entries
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.updated_hlc > ex.updated_hlc {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }
    ClipsIndexDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        entries,
    }
}

// ── 8. Memory ────────────────────────────────────────────────────────────────

pub fn merge_memory(a: &MemoryDomain, b: &MemoryDomain) -> MemoryDomain {
    let mut entries = a.entries.clone();
    for (k, incoming) in &b.entries {
        entries
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.updated_hlc > ex.updated_hlc {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }
    MemoryDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        memory_md: merge_lww(&a.memory_md, &b.memory_md),
        entries,
    }
}

// ── 9. Settings & Non-Local AI Config ────────────────────────────────────────

pub fn is_local_only_provider(id: &str, def: Option<&Value>) -> bool {
    if id == "chatgpt" || id.starts_with("agent:") || id.starts_with("cli-") {
        return true;
    }
    let Some(obj) = def.and_then(Value::as_object) else {
        return false;
    };
    if matches!(
        obj.get("protocol").and_then(Value::as_str),
        Some("cli" | "chatgpt" | "chatgpt-siwc")
    ) || matches!(
        obj.get("group").and_then(Value::as_str),
        Some("local" | "account")
    ) {
        return true;
    }
    let url = obj
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    ["://localhost", "://127.0.0.1", "://0.0.0.0", "://[::1]"]
        .iter()
        .any(|h| url.contains(h))
}

pub fn merge_settings(a: &SettingsDomain, b: &SettingsDomain) -> SettingsDomain {
    let mut app_settings = a.app_settings.clone();
    for (k, v) in &b.app_settings {
        app_settings
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let mut ai_config = a.ai_config.clone();
    for (k, v) in &b.ai_config {
        ai_config
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let mut api_keys: BTreeMap<String, crate::hlc::Lww<String>> = a
        .api_keys
        .iter()
        .filter(|(k, _)| crate::crypto::is_syncable_key_account(k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    for (k, v) in &b.api_keys {
        if !crate::crypto::is_syncable_key_account(k) {
            continue;
        }
        api_keys
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let mut quick_prompts = a.quick_prompts.clone();
    for (k, v) in &b.quick_prompts {
        quick_prompts
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    SettingsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        app_settings,
        ai_config,
        api_keys,
        quick_prompts,
    }
}

// ── 11. Desktop-Synced Feed Items ────────────────────────────────────────────

fn pick_longer(a: &str, b: &str) -> String {
    if b.len() > a.len() || (b.len() == a.len() && b < a) {
        b.to_string()
    } else {
        a.to_string()
    }
}

pub fn merge_feed_items(a: &FeedItemsDomain, b: &FeedItemsDomain) -> FeedItemsDomain {
    let mut items = a.items.clone();
    for (k, incoming) in &b.items {
        items
            .entry(k.clone())
            .and_modify(|ex| {
                let (mut merged, other) = if incoming.updated_hlc > ex.updated_hlc {
                    (incoming.clone(), &*ex)
                } else if ex.updated_hlc > incoming.updated_hlc {
                    (ex.clone(), incoming)
                } else if incoming.id < ex.id {
                    (incoming.clone(), &*ex)
                } else {
                    (ex.clone(), incoming)
                };
                if merged.updated_hlc == other.updated_hlc {
                    merged.content_html = pick_longer(&merged.content_html, &other.content_html);
                    merged.rewrite_md = pick_longer(&merged.rewrite_md, &other.rewrite_md);
                    merged.translation_md =
                        pick_longer(&merged.translation_md, &other.translation_md);
                } else {
                    if merged.content_html.is_empty() {
                        merged.content_html = other.content_html.clone();
                    }
                    if merged.rewrite_md.is_empty() {
                        merged.rewrite_md = other.rewrite_md.clone();
                    }
                    if merged.translation_md.is_empty() {
                        merged.translation_md = other.translation_md.clone();
                    }
                }
                if merged.summary.is_empty() {
                    merged.summary = other.summary.clone();
                }
                if merged.title_zh.is_empty() {
                    merged.title_zh = other.title_zh.clone();
                }
                if merged.cover_url.is_empty() {
                    merged.cover_url = other.cover_url.clone();
                }
                if merged.media_url.is_empty() {
                    merged.media_url = other.media_url.clone();
                }
                if merged.ep_key.is_empty() {
                    merged.ep_key = other.ep_key.clone();
                }
                if merged.podcast_guid.is_empty() {
                    merged.podcast_guid = other.podcast_guid.clone();
                }
                if merged.video_id.is_empty() {
                    merged.video_id = other.video_id.clone();
                }
                if merged.origin.is_empty() {
                    merged.origin = other.origin.clone();
                }
                if merged.platform.is_empty() {
                    merged.platform = other.platform.clone();
                }
                if merged.author.is_empty() {
                    merged.author = other.author.clone();
                }
                if merged.handle.is_empty() {
                    merged.handle = other.handle.clone();
                }
                if merged.repost_by.is_empty() {
                    merged.repost_by = other.repost_by.clone();
                }
                if merged.updated_hlc == other.updated_hlc {
                    if other.images.len() > merged.images.len()
                        || (other.images.len() == merged.images.len()
                            && other.images < merged.images)
                    {
                        merged.images = other.images.clone();
                    }
                } else if merged.images.is_empty() {
                    merged.images = other.images.clone();
                }
                merged.embedded_video = match (&merged.embedded_video, &other.embedded_video) {
                    (Some(m), Some(o)) => Some(SyncedEmbeddedVideo {
                        url: if !m.url.is_empty() { m.url.clone() } else { o.url.clone() },
                        poster_url: if !m.poster_url.is_empty() {
                            m.poster_url.clone()
                        } else {
                            o.poster_url.clone()
                        },
                        poster_blob: if !m.poster_blob.is_empty() {
                            m.poster_blob.clone()
                        } else if !o.poster_blob.is_empty() {
                            o.poster_blob.clone()
                        } else {
                            String::new()
                        },
                        duration_sec: m.duration_sec.max(o.duration_sec),
                        is_gif: m.is_gif || o.is_gif,
                    }),
                    (Some(m), None) => Some(m.clone()),
                    (None, Some(o)) => Some(o.clone()),
                    (None, None) => None,
                };
                merged.quoted = match (&merged.quoted, &other.quoted) {
                    (Some(m), Some(o)) => Some(SyncedQuotedPost {
                        author: if !m.author.is_empty() { m.author.clone() } else { o.author.clone() },
                        handle: if !m.handle.is_empty() { m.handle.clone() } else { o.handle.clone() },
                        text: if merged.updated_hlc == other.updated_hlc {
                            pick_longer(&m.text, &o.text)
                        } else if !m.text.is_empty() {
                            m.text.clone()
                        } else {
                            o.text.clone()
                        },
                        url: if !m.url.is_empty() { m.url.clone() } else { o.url.clone() },
                        images: if merged.updated_hlc == other.updated_hlc {
                            if o.images.len() > m.images.len()
                                || (o.images.len() == m.images.len() && o.images < m.images)
                            {
                                o.images.clone()
                            } else {
                                m.images.clone()
                            }
                        } else if !m.images.is_empty() {
                            m.images.clone()
                        } else {
                            o.images.clone()
                        },
                    }),
                    (Some(m), None) => Some(m.clone()),
                    (None, Some(o)) => Some(o.clone()),
                    (None, None) => None,
                };
                merged.link_card = match (&merged.link_card, &other.link_card) {
                    (Some(m), Some(o)) => Some(SyncedLinkCard {
                        url: if !m.url.is_empty() { m.url.clone() } else { o.url.clone() },
                        title: if !m.title.is_empty() { m.title.clone() } else { o.title.clone() },
                        description: if !m.description.is_empty() {
                            m.description.clone()
                        } else {
                            o.description.clone()
                        },
                        image_url: if !m.image_url.is_empty() {
                            m.image_url.clone()
                        } else {
                            o.image_url.clone()
                        },
                        domain: if !m.domain.is_empty() { m.domain.clone() } else { o.domain.clone() },
                    }),
                    (Some(m), None) => Some(m.clone()),
                    (None, Some(o)) => Some(o.clone()),
                    (None, None) => None,
                };
                for (url, sha) in &other.media_blobs {
                    if sha.trim().is_empty() {
                        continue;
                    }
                    merged
                        .media_blobs
                        .entry(url.clone())
                        .and_modify(|cur| {
                            if cur.trim().is_empty() || sha < cur {
                                *cur = sha.clone();
                            }
                        })
                        .or_insert_with(|| sha.clone());
                }
                if merged.extra_json.is_none() {
                    merged.extra_json = other.extra_json.clone();
                }
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }
    FeedItemsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        items,
    }
}

// ── 12. Pinned User Items ────────────────────────────────────────────────────

pub fn merge_pinned_items(a: &PinnedItemsDomain, b: &PinnedItemsDomain) -> PinnedItemsDomain {
    let mut items = a.items.clone();
    for (k, incoming) in &b.items {
        items
            .entry(k.clone())
            .and_modify(|ex| {
                let mut tmp_a = FeedItemsDomain::default();
                tmp_a.items.insert(k.clone(), ex.item.clone());
                let mut tmp_b = FeedItemsDomain::default();
                tmp_b.items.insert(k.clone(), incoming.item.clone());
                let merged_item = merge_feed_items(&tmp_a, &tmp_b)
                    .items
                    .remove(k)
                    .unwrap_or_else(|| ex.item.clone());
                *ex = SyncedPinnedItem {
                    key: k.clone(),
                    item: merged_item,
                    pinned_hlc: max_hlc(&ex.pinned_hlc, &incoming.pinned_hlc),
                    deleted_hlc: max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc),
                };
            })
            .or_insert_with(|| incoming.clone());
    }
    PinnedItemsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        items,
    }
}

// ── 13. Episode AI Artifacts ─────────────────────────────────────────────────

pub fn merge_episode_artifacts_index(
    a: &EpisodeArtifactsDomain,
    b: &EpisodeArtifactsDomain,
) -> EpisodeArtifactsDomain {
    let mut entries = a.entries.clone();
    for (k, incoming) in &b.entries {
        entries
            .entry(k.clone())
            .and_modify(|ex| {
                if incoming.updated_hlc > ex.updated_hlc
                    || (incoming.updated_hlc == ex.updated_hlc
                        && incoming.blob_hash < ex.blob_hash)
                {
                    *ex = incoming.clone();
                }
            })
            .or_insert_with(|| incoming.clone());
    }
    EpisodeArtifactsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        entries,
    }
}

fn merge_chats_map(
    a: &BTreeMap<String, SyncedBookChat>,
    b: &BTreeMap<String, SyncedBookChat>,
) -> BTreeMap<String, SyncedBookChat> {
    let mut out = a.clone();
    for (id, ch) in b {
        out.entry(id.clone())
            .and_modify(|ex| {
                let mut merged = if ch.updated_hlc > ex.updated_hlc
                    || (ch.updated_hlc == ex.updated_hlc && ch.turns.len() > ex.turns.len())
                {
                    ch.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &ch.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &ch.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| ch.clone());
    }
    out
}

pub fn merge_episode_artifact_blob(
    a: &EpisodeArtifactBlob,
    b: &EpisodeArtifactBlob,
) -> EpisodeArtifactBlob {
    EpisodeArtifactBlob {
        version: a.version.max(b.version),
        ep_key: if !a.ep_key.is_empty() {
            a.ep_key.clone()
        } else {
            b.ep_key.clone()
        },
        summary: merge_lww(&a.summary, &b.summary),
        deep_read: merge_lww(&a.deep_read, &b.deep_read),
        chapters: merge_lww(&a.chapters, &b.chapters),
        notes_zh: merge_lww(&a.notes_zh, &b.notes_zh),
        chats: merge_chats_map(&a.chats, &b.chats),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
    }
}

// ── 14. Article Artifacts ────────────────────────────────────────────────────

pub fn merge_article_artifacts_index(
    a: &ArticleArtifactsDomain,
    b: &ArticleArtifactsDomain,
) -> ArticleArtifactsDomain {
    let mut entries = a.entries.clone();
    for (k, incoming) in &b.entries {
        entries
            .entry(k.clone())
            .and_modify(|ex| {
                if incoming.updated_hlc > ex.updated_hlc
                    || (incoming.updated_hlc == ex.updated_hlc
                        && incoming.blob_hash < ex.blob_hash)
                {
                    *ex = incoming.clone();
                }
            })
            .or_insert_with(|| incoming.clone());
    }
    ArticleArtifactsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        entries,
    }
}

pub fn merge_article_artifact_blob(
    a: &ArticleArtifactBlob,
    b: &ArticleArtifactBlob,
) -> ArticleArtifactBlob {
    ArticleArtifactBlob {
        version: a.version.max(b.version),
        key: if !a.key.is_empty() {
            a.key.clone()
        } else {
            b.key.clone()
        },
        url: if !a.url.is_empty() {
            a.url.clone()
        } else {
            b.url.clone()
        },
        translation_md: merge_lww(&a.translation_md, &b.translation_md),
        bilingual_blocks: merge_lww(&a.bilingual_blocks, &b.bilingual_blocks),
        doc_note: merge_lww(&a.doc_note, &b.doc_note),
        labels: merge_lww(&a.labels, &b.labels),
        triage_status: merge_lww(&a.triage_status, &b.triage_status),
        chats: merge_chats_map(&a.chats, &b.chats),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
    }
}
