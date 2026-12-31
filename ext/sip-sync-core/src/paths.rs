//! [INPUT]: Raw titles, filenames, URLs, episode identifiers, and relative paths.
//! [OUTPUT]: Deterministic v2 layout constants, NFC normalization, canonical book/feed/episode keys, and safe relative-path validation.
//! [POS]: Single source of truth for cross-platform path naming (eliminating macOS NFD vs Linux/Nextcloud NFC 404s and Windows reserved names).
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use anyhow::{ensure, Result};
use sha1::{Digest as _, Sha1};
use sha2::Sha256;
use unicode_normalization::UnicodeNormalization;

pub const PROTOCOL_VERSION: u32 = 2;

pub const V2_ROOT: &str = "_sip/v2";
pub const V2_DEVICES_DIR: &str = "_sip/v2/devices";
pub const V2_BLOBS_DIR: &str = "_sip/v2/blobs";
pub const V2_COVERS_DIR: &str = "_sip/v2/blobs/covers";
pub const V2_TRANSCRIPTS_DIR: &str = "_sip/v2/blobs/transcripts";
pub const V2_TRANSCRIPT_EDITS_DIR: &str = "_sip/v2/blobs/transcript_edits";
pub const V2_CLIPS_DIR: &str = "_sip/v2/blobs/clips";
pub const V2_MEDIA_DIR: &str = "_sip/v2/blobs/media";
pub const V2_KEYS_DIR: &str = "_sip/v2/keys";

pub const DOMAIN_BOOKS: &str = "books";
pub const DOMAIN_SUBSCRIPTIONS: &str = "subscriptions";
pub const DOMAIN_READING_STATE: &str = "reading_state";
pub const DOMAIN_HIGHLIGHTS: &str = "highlights";
pub const DOMAIN_VOCAB: &str = "vocab";
pub const DOMAIN_TRANSCRIPTS_INDEX: &str = "transcripts_index";
pub const DOMAIN_CLIPS_INDEX: &str = "clips_index";
pub const DOMAIN_FEED_ITEMS: &str = "feed_items";
pub const DOMAIN_MEMORY: &str = "memory";
pub const DOMAIN_SETTINGS: &str = "settings";

pub fn device_dir(device_id: &str) -> String {
    format!("{V2_DEVICES_DIR}/{device_id}")
}

pub fn device_manifest_path(device_id: &str) -> String {
    format!("{V2_DEVICES_DIR}/{device_id}/manifest.json")
}

pub fn device_domain_path(device_id: &str, domain: &str) -> String {
    format!("{V2_DEVICES_DIR}/{device_id}/{domain}.json.gz")
}

pub fn device_book_notes_dir(device_id: &str) -> String {
    format!("{V2_DEVICES_DIR}/{device_id}/book_notes")
}

pub fn device_book_notes_path(device_id: &str, book_sha256: &str) -> String {
    format!("{V2_DEVICES_DIR}/{device_id}/book_notes/{book_sha256}.json.gz")
}

pub fn cover_blob_path(book_sha256: &str, ext: &str) -> String {
    let clean_ext = ext
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    let safe_ext = match clean_ext.as_str() {
        "jpg" | "jpeg" | "png" | "webp" | "gif" => clean_ext.as_str(),
        _ => "jpg",
    };
    format!("{V2_COVERS_DIR}/{book_sha256}.{safe_ext}")
}

pub fn transcript_blob_path(ep_key: &str, track_id: &str) -> String {
    let safe_ep = sanitize_key_segment(ep_key);
    let safe_track = sanitize_key_segment(track_id);
    format!("{V2_TRANSCRIPTS_DIR}/{safe_ep}/{safe_track}.json.gz")
}

pub fn transcript_edit_blob_path(ep_key: &str, track_id: &str) -> String {
    let safe_ep = sanitize_key_segment(ep_key);
    let safe_track = sanitize_key_segment(track_id);
    format!("{V2_TRANSCRIPT_EDITS_DIR}/{safe_ep}/{safe_track}.json.gz")
}

pub fn clip_blob_path(content_hash: &str) -> String {
    format!("{V2_CLIPS_DIR}/{}.json.gz", sanitize_key_segment(content_hash))
}

pub fn media_blob_path(sha256: &str) -> String {
    let clean = sha256.trim().to_ascii_lowercase();
    format!("{V2_MEDIA_DIR}/{}.jpg", sanitize_key_segment(&clean))
}

pub fn key_bundle_path(bundle_id: &str) -> String {
    format!("{V2_KEYS_DIR}/{bundle_id}.age")
}

pub fn is_valid_device_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub fn is_valid_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn sha1_hex(bytes: &[u8]) -> String {
    hex::encode(Sha1::digest(bytes))
}

pub fn nfc_normalize(s: &str) -> String {
    s.nfc().collect()
}

pub fn is_windows_reserved_name(stem: &str) -> bool {
    let upper = stem.trim().trim_end_matches('.').to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn sanitize_key_segment(raw: &str) -> String {
    let normalized = nfc_normalize(raw);
    let mut out = String::with_capacity(normalized.len());
    for ch in normalized.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
            out.push(ch);
        } else if ch == ':' {
            out.push('_');
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches(|c| c == '.' || c == ' ');
    if trimmed.is_empty() {
        "item".to_string()
    } else if trimmed.len() > 120 {
        let mut s = String::new();
        for c in trimmed.chars() {
            if s.len() + c.len_utf8() > 120 {
                break;
            }
            s.push(c);
        }
        s
    } else {
        trimmed.to_string()
    }
}

/// Generates an immutable, NFC-normalized, human-readable root filename `<slug>__<sha8>.<ext>`.
/// Never MOVE existing books when metadata changes; only new uploads use this path.
pub fn canonical_book_remote_path(title_or_name: &str, format: &str, sha256: &str) -> String {
    let ext = format.trim().trim_start_matches('.').to_ascii_lowercase();
    let safe_ext = match ext.as_str() {
        "epub" | "pdf" | "txt" | "md" | "markdown" | "azw3" | "mobi" | "cbz" | "docx" | "odt"
        | "rtf" => {
            if ext == "markdown" {
                "md"
            } else {
                ext.as_str()
            }
        }
        _ => "epub",
    };

    let nfc = nfc_normalize(title_or_name);
    // Strip known book extension if already present on input
    let stem_raw = if let Some((base, maybe_ext)) = nfc.rsplit_once('.') {
        if matches!(
            maybe_ext.to_ascii_lowercase().as_str(),
            "epub" | "pdf" | "txt" | "md" | "markdown" | "azw3" | "mobi" | "cbz" | "docx" | "odt"
                | "rtf"
        ) {
            base
        } else {
            nfc.as_str()
        }
    } else {
        nfc.as_str()
    };

    let mut slug = String::new();
    let mut prev_space = false;
    for ch in stem_raw.chars() {
        if ch.is_control()
            || matches!(
                ch,
                '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{200e}' | '\u{200f}'
            )
        {
            continue;
        }
        if matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '%' | '#') {
            if !prev_space && !slug.is_empty() {
                slug.push('_');
                prev_space = true;
            }
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space && !slug.is_empty() {
                slug.push(' ');
                prev_space = true;
            }
            continue;
        }
        slug.push(ch);
        prev_space = false;
    }

    let mut cleaned = slug.trim_matches(|c: char| c == '.' || c == ' ' || c == '_').to_string();
    // Truncate by chars keeping UTF-8 byte length reasonable for all filesystems
    let mut truncated = String::new();
    for ch in cleaned.chars() {
        if truncated.len() + ch.len_utf8() > 110 {
            break;
        }
        truncated.push(ch);
    }
    cleaned = truncated.trim_matches(|c: char| c == '.' || c == ' ' || c == '_').to_string();
    if cleaned.is_empty() || is_windows_reserved_name(&cleaned) {
        cleaned = "book".to_string();
    }

    let hash8 = if sha256.len() >= 8 {
        &sha256[..8]
    } else {
        sha256
    };
    format!("{cleaned}__{hash8}.{safe_ext}")
}

/// Compare two remote relative paths with Unicode NFC normalization so macOS NFD matches Linux NFC.
pub fn remote_paths_equal_nfc(a: &str, b: &str) -> bool {
    let na = nfc_normalize(a.trim().trim_matches('/'));
    let nb = nfc_normalize(b.trim().trim_matches('/'));
    na == nb
}

/// Canonical key for personal RSS/Atom/YouTube/podcast feed URLs.
pub fn canonical_feed_key(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_frag = trimmed.split('#').next().unwrap_or(trimmed);
    if let Some((scheme, rest)) = without_frag.split_once("://") {
        let scheme_l = scheme.to_ascii_lowercase();
        let (host_port, path_query) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        let host_l = host_port.to_ascii_lowercase();
        let (path, query) = match path_query.split_once('?') {
            Some((p, q)) => (p, Some(q)),
            None => (path_query, None),
        };
        let clean_path = if path.len() > 1 {
            path.trim_end_matches('/')
        } else {
            path
        };
        match query {
            Some(q) if !q.is_empty() => format!("{scheme_l}://{host_l}{clean_path}?{q}"),
            _ => format!("{scheme_l}://{host_l}{clean_path}"),
        }
    } else {
        without_frag.to_ascii_lowercase()
    }
}

/// Strip volatile tracking params from audio/media URLs before hashing.
pub fn normalize_media_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let no_frag = trimmed.split('#').next().unwrap_or(trimmed);
    if let Some((base, query)) = no_frag.split_once('?') {
        let kept: Vec<&str> = query
            .split('&')
            .filter(|kv| {
                let k = kv.split('=').next().unwrap_or("").to_ascii_lowercase();
                !k.starts_with("utm_")
                    && !matches!(
                        k.as_str(),
                        "fbclid" | "gclid" | "spm" | "ref" | "source" | "si"
                    )
            })
            .filter(|kv| !kv.is_empty())
            .collect();
        if kept.is_empty() {
            base.to_string()
        } else {
            format!("{base}?{}", kept.join("&"))
        }
    } else {
        no_frag.to_string()
    }
}

/// Shared episode key compatible with SubCast (`shared_cues.rs`) and mobile `sip-pocket`.
pub fn canonical_episode_key(
    audio_url: Option<&str>,
    guid: Option<&str>,
    youtube_id: Option<&str>,
    local_sha256: Option<&str>,
) -> Option<String> {
    if let Some(yt) = youtube_id.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(format!("yt:{}", sanitize_key_segment(yt)));
    }
    if let Some(audio) = audio_url.map(normalize_media_url).filter(|s| !s.is_empty()) {
        return Some(format!("audio:{}", sha1_hex(audio.as_bytes())));
    }
    if let Some(g) = guid.map(str::trim).filter(|s| !s.is_empty()) {
        if g.len() == 40 && g.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(format!("guid:{}", g.to_ascii_lowercase()));
        }
        return Some(format!("guid:{}", sha1_hex(g.as_bytes())));
    }
    if let Some(h) = local_sha256.map(str::trim).filter(|s| is_valid_sha256(s)) {
        return Some(format!("local:{h}"));
    }
    None
}

/// Validate a relative sync path against traversal, absolute paths, percent-encoding, and control chars.
pub fn validate_rel_path(path: &str) -> Result<()> {
    ensure!(!path.is_empty(), "relative path cannot be empty");
    ensure!(!path.starts_with('/'), "relative path cannot start with /");
    ensure!(!path.starts_with('\\'), "relative path cannot start with \\");
    ensure!(path.len() <= 1024, "relative path too long");
    ensure!(
        !path.contains(['\0', '\\', '%', '?', '#']),
        "relative path contains forbidden characters"
    );
    ensure!(
        !path.chars().any(|c| c.is_control()
            || matches!(
                c,
                '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{200e}' | '\u{200f}'
            )),
        "relative path contains control or bidi characters"
    );
    for seg in path.split('/') {
        ensure!(!seg.is_empty(), "relative path contains empty segment");
        ensure!(seg != "." && seg != "..", "relative path contains dot segment");
    }
    Ok(())
}

/// Strict check for whether a relative path belongs to a specific device's own writable namespace.
pub fn is_device_writable_path(device_id: &str, rel_path: &str) -> bool {
    if !is_valid_device_id(device_id) || validate_rel_path(rel_path).is_err() {
        return false;
    }
    let prefix = format!("{V2_DEVICES_DIR}/{device_id}/");
    rel_path.starts_with(&prefix)
}

pub fn is_v2_blob_path(rel_path: &str) -> bool {
    if validate_rel_path(rel_path).is_err() {
        return false;
    }
    rel_path.starts_with(&format!("{V2_COVERS_DIR}/"))
        || rel_path.starts_with(&format!("{V2_TRANSCRIPTS_DIR}/"))
        || rel_path.starts_with(&format!("{V2_TRANSCRIPT_EDITS_DIR}/"))
        || rel_path.starts_with(&format!("{V2_CLIPS_DIR}/"))
        || rel_path.starts_with(&format!("{V2_MEDIA_DIR}/"))
}

pub fn is_v2_key_bundle_path(rel_path: &str) -> bool {
    if validate_rel_path(rel_path).is_err() {
        return false;
    }
    let Some(name) = rel_path.strip_prefix(&format!("{V2_KEYS_DIR}/")) else {
        return false;
    };
    let Some(id) = name.strip_suffix(".age") else {
        return false;
    };
    !name.contains('/') && is_valid_device_id(id)
}
