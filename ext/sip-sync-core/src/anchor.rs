//! [INPUT]: Chapter/book text, quote snippets, optional CFI or PDF page/normalized rects.
//! [OUTPUT]: CrossEngineBookAnchor, text normalization, block hashing, and CJK-safe fuzzy quote location.
//! [POS]: Bridges desktop foliate-js/PDF.js and mobile native layout engines without relying on engine-internal CFIs.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::paths::{nfc_normalize, sha256_hex};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossEngineBookAnchor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spine_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub norm_block_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub char_offset: Option<u32>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub quote_prefix: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub quote: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub quote_suffix: String,
    #[serde(default)]
    pub fraction: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_pages: Option<u32>,
    /// Normalized PDF annotation rectangles `[x0, y0, x1, y1]` in `[0.0, 1.0]`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pdf_rects_norm: Vec<[f32; 4]>,
    /// Engine-local fast-path hint (e.g. foliate-js CFI). Never used as a cross-engine primary key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_cfi: Option<String>,
}

/// Normalize anchor text for cross-engine hashing and comparison:
/// NFC, collapse ASCII/CJK whitespace to single space, lowercase ASCII.
pub fn normalize_anchor_text(s: &str) -> String {
    let nfc = nfc_normalize(s);
    let mut out = String::with_capacity(nfc.len());
    let mut in_ws = false;
    for ch in nfc.chars() {
        if ch.is_whitespace() {
            if !in_ws && !out.is_empty() {
                out.push(' ');
                in_ws = true;
            }
        } else if ch.is_ascii_uppercase() {
            out.push(ch.to_ascii_lowercase());
            in_ws = false;
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out.trim_end().to_string()
}

pub fn block_hash(s: &str) -> String {
    let norm = normalize_anchor_text(s);
    sha256_hex(norm.as_bytes())[..16].to_string()
}

/// Truncate to at most `max_chars` Unicode scalar values from the start.
pub fn take_prefix_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

/// Truncate to at most `max_chars` Unicode scalar values from the end.
pub fn take_suffix_chars(s: &str, max_chars: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= max_chars {
        s.to_string()
    } else {
        chars[chars.len() - max_chars..].iter().collect()
    }
}

/// Locate a quote within `haystack` returning `(start_char_offset, end_char_offset)`.
/// Strategy:
/// 1. Exact substring match, disambiguated by prefix/suffix context when multiple occurrences exist.
/// 2. Case-insensitive / whitespace-normalized match.
/// 3. CJK-safe character bigram/trigram Dice similarity fuzzy match fallback.
pub fn locate_quote_in_text(
    haystack: &str,
    quote: &str,
    prefix: &str,
    suffix: &str,
) -> Option<(usize, usize)> {
    let q = quote.trim();
    if q.is_empty() || haystack.is_empty() {
        return None;
    }

    // 1. Exact match (with context disambiguation)
    let mut exact_matches: Vec<(usize, usize)> = Vec::new();
    let mut search_from = 0usize;
    while let Some(rel) = haystack[search_from..].find(q) {
        let byte_start = search_from + rel;
        let byte_end = byte_start + q.len();
        exact_matches.push((byte_start, byte_end));
        let next_step = haystack[byte_start..]
            .chars()
            .next()
            .map(|c| c.len_utf8())
            .unwrap_or(1);
        search_from = byte_start + next_step;
    }

    if !exact_matches.is_empty() {
        let p_norm = normalize_anchor_text(prefix);
        let s_norm = normalize_anchor_text(suffix);
        let best = exact_matches
            .into_iter()
            .max_by_key(|&(bs, be)| {
                let mut score = 0usize;
                if !p_norm.is_empty() {
                    let pre = normalize_anchor_text(take_suffix_chars(&haystack[..bs], 64).as_str());
                    if pre.ends_with(&p_norm) {
                        score += 100;
                    } else {
                        score += common_suffix_chars(&pre, &p_norm);
                    }
                }
                if !s_norm.is_empty() {
                    let suf = normalize_anchor_text(take_prefix_chars(&haystack[be..], 64).as_str());
                    if suf.starts_with(&s_norm) {
                        score += 100;
                    } else {
                        score += common_prefix_chars(&suf, &s_norm);
                    }
                }
                score
            })
            .unwrap();
        let cs = haystack[..best.0].chars().count();
        let ce = cs + q.chars().count();
        return Some((cs, ce));
    }

    // 2. Normalized char-by-char mapping
    let h_chars: Vec<char> = haystack.chars().collect();
    let q_norm = normalize_anchor_text(q);
    if q_norm.is_empty() {
        return None;
    }
    let mut norm_chars: Vec<char> = Vec::with_capacity(h_chars.len());
    let mut norm_to_orig: Vec<usize> = Vec::with_capacity(h_chars.len());
    let mut in_ws = false;
    for (idx, &ch) in h_chars.iter().enumerate() {
        let mapped = if ch.is_whitespace() {
            if in_ws || norm_chars.is_empty() {
                continue;
            }
            in_ws = true;
            ' '
        } else {
            in_ws = false;
            ch.to_ascii_lowercase()
        };
        norm_chars.push(mapped);
        norm_to_orig.push(idx);
    }
    let q_norm_chars: Vec<char> = q_norm.chars().collect();
    if norm_chars.len() >= q_norm_chars.len() {
        for start in 0..=(norm_chars.len() - q_norm_chars.len()) {
            if norm_chars[start..start + q_norm_chars.len()] == q_norm_chars[..] {
                let orig_start = norm_to_orig[start];
                let orig_end = norm_to_orig[start + q_norm_chars.len() - 1] + 1;
                return Some((orig_start, orig_end));
            }
        }
    }

    // 3. CJK-safe character n-gram fuzzy fallback (bigrams handle single-char CJK edits far better than trigrams)
    let has_cjk = q_norm_chars.iter().any(|c| (*c as u32) >= 0x2E80);
    let n = if has_cjk || q_norm_chars.len() < 12 { 2 } else { 3 };
    if q_norm_chars.len() < n || norm_chars.len() < n {
        return None;
    }
    let q_grams = char_ngrams(&q_norm_chars, n);
    if q_grams.is_empty() {
        return None;
    }
    let win = q_norm_chars.len();
    let step = (win / 4).max(1);
    let mut best_score = 0.0f64;
    let mut best_span: Option<(usize, usize)> = None;
    let mut start = 0usize;
    while start + n <= norm_chars.len() {
        let end = (start + win).min(norm_chars.len());
        let w_grams = char_ngrams(&norm_chars[start..end], n);
        let inter = q_grams.intersection(&w_grams).count() as f64;
        let denom = (q_grams.len() + w_grams.len()) as f64;
        let score = if denom > 0.0 { 2.0 * inter / denom } else { 0.0 };
        if score > best_score {
            best_score = score;
            best_span = Some((start, end));
        }
        if end == norm_chars.len() {
            break;
        }
        start += step;
    }
    if best_score >= 0.55 {
        let (ns, ne) = best_span?;
        let orig_start = norm_to_orig[ns];
        let orig_end = norm_to_orig[ne.saturating_sub(1)] + 1;
        return Some((orig_start, orig_end));
    }
    None
}

fn char_ngrams(chars: &[char], n: usize) -> HashSet<String> {
    let mut set = HashSet::new();
    if chars.len() < n {
        return set;
    }
    for win in chars.windows(n) {
        set.insert(win.iter().collect());
    }
    set
}

fn common_prefix_chars(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count()
}

fn common_suffix_chars(a: &str, b: &str) -> usize {
    a.chars()
        .rev()
        .zip(b.chars().rev())
        .take_while(|(x, y)| x == y)
        .count()
}
