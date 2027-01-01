//! [INPUT]: Domain records from desktop and mobile backends.
//! [OUTPUT]: 按清单摘要校验设备副本。Versioned sip-sync-v2 JSON schemas for all 10 domains plus bounded gzip encode/decode helpers.
//! [POS]: Wire contract shared identically by ext/sip-native and ext/sip-pocket.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::anchor::CrossEngineBookAnchor;
use crate::hlc::{Hlc, Lww};
use crate::paths::PROTOCOL_VERSION;
use anyhow::{ensure, Result};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::{Read, Write};

/// Hard ceiling for decompressed domain payloads to prevent OOM / zip bombs.
pub const MAX_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
/// Hard ceiling for decompressed single-blob payloads (transcripts / clips).
pub const MAX_BLOB_DECOMPRESSED_BYTES: usize = 24 * 1024 * 1024;

pub fn encode_json_gz<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    let raw = serde_json::to_vec(value)?;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&raw)?;
    Ok(encoder.finish()?)
}

pub fn decode_json_gz<T: DeserializeOwned>(bytes: &[u8], max_bytes: usize) -> Result<T> {
    let mut decoder = GzDecoder::new(bytes);
    let mut out = Vec::new();
    decoder
        .by_ref()
        .take(max_bytes as u64 + 1)
        .read_to_end(&mut out)?;
    ensure!(out.len() <= max_bytes, "sync payload exceeds size limit");
    Ok(serde_json::from_slice(&out)?)
}

/// 只合并清单指定的版本。网盘可以先返回新清单，再返回旧文件。
pub fn decode_snapshot<T: DeserializeOwned>(bytes: Option<&[u8]>, expected: &str) -> Result<T> {
    let bytes = bytes.ok_or_else(|| anyhow::anyhow!("同步文件尚未到达，请稍后重试"))?;
    ensure!(
        crate::paths::sha256_hex(bytes) == expected,
        "同步文件与设备清单不一致，请稍后重试"
    );
    decode_json_gz(bytes, MAX_DECOMPRESSED_BYTES)
        .map_err(|_| anyhow::anyhow!("无法读取同步文件，请在原设备重新同步"))
}

// ── Device Manifest ──────────────────────────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceManifest {
    #[serde(default = "default_protocol_version")]
    pub protocol_version: u32,
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub platform: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub retired: bool,
    /// Domain name -> sha256 hex of the encoded `.json.gz` (or logical JSON) payload.
    #[serde(default)]
    pub domain_hashes: BTreeMap<String, String>,
    /// Book sha256 -> sha256 hex of `book_notes/<book_sha256>.json.gz`.
    #[serde(default)]
    pub book_note_hashes: BTreeMap<String, String>,
}

fn default_protocol_version() -> u32 {
    PROTOCOL_VERSION
}

// ── 1. Books Catalog & Per-Book Notes ────────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BooksCatalogDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    /// Keyed by 64-hex lowercase SHA-256 of the book file bytes.
    #[serde(default)]
    pub books: BTreeMap<String, SyncedBookEntry>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedBookEntry {
    #[serde(default)]
    pub file_hash: String,
    /// Immutable remote path relative to sync root. Never MOVEd on rename.
    #[serde(default)]
    pub remote_path: String,
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub format: String,
    #[serde(default)]
    pub file_size: i64,
    #[serde(default)]
    pub cover_ext: String,
    #[serde(default)]
    pub cover_hash: String,
    #[serde(default)]
    pub is_starter: bool,
    #[serde(default)]
    pub added_hlc: Hlc,
    /// User hid/removed the book from the bookshelf (keeps cloud binary intact!).
    #[serde(default)]
    pub shelf_hidden_hlc: Hlc,
    /// User explicitly purged the cloud binary file.
    #[serde(default)]
    pub blob_purged_hlc: Hlc,

    // Metadata (governed by meta_hlc)
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub tags: String,
    #[serde(default)]
    pub publisher: String,
    #[serde(default)]
    pub isbn: String,
    #[serde(default)]
    pub rating: f64,
    #[serde(default)]
    pub meta_hlc: Hlc,

    // Reading progress (governed by progress_hlc)
    /// "unread" | "reading" | "finished"
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub progress_fraction: f64,
    #[serde(default)]
    pub last_page: i64,
    #[serde(default)]
    pub total_pages: i64,
    #[serde(default)]
    pub current_chapter: String,
    #[serde(default)]
    pub reading_seconds: i64,
    #[serde(default)]
    pub last_read_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<CrossEngineBookAnchor>,
    #[serde(default)]
    pub progress_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookNotesDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub file_hash: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub bookmarks: BTreeMap<String, SyncedBookmark>,
    #[serde(default)]
    pub highlights: BTreeMap<String, SyncedHighlight>,
    #[serde(default)]
    pub chats: BTreeMap<String, SyncedBookChat>,
    #[serde(default)]
    pub draft_text: Lww<String>,
    /// Per-book glossary terms (`term -> definition`) merged independently via LWW.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub glossary: BTreeMap<String, Lww<String>>,
    /// Dedicated write-time HLC for PDF ink/textbox markup (never borrows `last_read_at`).
    #[serde(default)]
    pub pdf_markup_hlc: Hlc,
    /// Opaque per-book PDF annotation payload (normalized coords / ink JSON) keyed by page or id.
    #[serde(default)]
    pub pdf_annotations: BTreeMap<String, Lww<Value>>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedBookmark {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub chapter: String,
    #[serde(default)]
    pub page: i64,
    #[serde(default)]
    pub fraction: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<CrossEngineBookAnchor>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedBookChat {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub turns: Vec<Value>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

// ── 2. Subscriptions, 2-Level Folders, Groups & Ordering ─────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionsDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    /// Keyed by canonical feed URL (`canonical_feed_key`).
    #[serde(default)]
    pub feeds: BTreeMap<String, SyncedFeed>,
    /// Keyed by media show canonical key (feed_url or show id).
    #[serde(default)]
    pub media_shows: BTreeMap<String, SyncedMediaShow>,
    /// Keyed by Qiaomu catalog source id.
    #[serde(default)]
    pub qiaomu_overrides: BTreeMap<String, SyncedQiaomuOverride>,
    /// 2-level folder definitions keyed by folder name.
    /// Single-level mobile clients MUST preserve unknown parents when merging.
    #[serde(default)]
    pub folders: BTreeMap<String, SyncedFolder>,
    /// Show key -> group name (LWW per show so renaming one group never clobbers others).
    #[serde(default)]
    pub media_show_groups: BTreeMap<String, Lww<String>>,
    /// Show key -> custom alias name.
    #[serde(default)]
    pub media_show_names: BTreeMap<String, Lww<String>>,
    /// Bucket key -> ordered list of source ids (LWW per bucket).
    #[serde(default)]
    pub subscription_order: BTreeMap<String, Lww<Vec<String>>>,
    /// Custom OPDS book catalog sources keyed by canonical URL.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub opds_sources: BTreeMap<String, SyncedOpdsSource>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedOpdsSource {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedFeed {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub site_url: String,
    #[serde(default)]
    pub icon_url: String,
    /// "rss" | "podcast" | "youtube" | "bilibili" | "wechat" | "social" | ...
    #[serde(default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub platform: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub handle: String,
    /// Direct leaf folder name (single-level UIs read/write this without touching folder.parent).
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub fetch_mode: String,
    #[serde(default)]
    pub auto_translate: bool,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub folder_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedMediaShow {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub feed_url: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default)]
    pub link: String,
    #[serde(default)]
    pub alias: String,
    #[serde(default)]
    pub group_name: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedQiaomuOverride {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub subscribed: bool,
    #[serde(default)]
    pub alias: String,
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedFolder {
    #[serde(default)]
    pub name: String,
    /// Optional parent folder name (max 2 levels: root -> child).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(default)]
    pub order: i32,
    #[serde(default)]
    pub parent_hlc: Hlc,
    #[serde(default)]
    pub order_hlc: Hlc,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

// ── 3. Reading & Playback State ──────────────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingStateDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub articles: BTreeMap<String, SyncedArticleState>,
    #[serde(default)]
    pub episodes: BTreeMap<String, SyncedEpisodeState>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedArticleState {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub is_read: bool,
    #[serde(default)]
    pub read_hlc: Hlc,
    #[serde(default)]
    pub is_saved: bool,
    #[serde(default)]
    pub saved_hlc: Hlc,
    #[serde(default)]
    pub progress_fraction: f64,
    #[serde(default)]
    pub progress_hlc: Hlc,
    #[serde(default)]
    pub source_title: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedEpisodeState {
    #[serde(default)]
    pub ep_key: String,
    #[serde(default)]
    pub progress_sec: f64,
    #[serde(default)]
    pub duration_sec: f64,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub is_saved: bool,
    #[serde(default)]
    pub saved_hlc: Hlc,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub audio_pins: BTreeMap<u32, Lww<bool>>,
    #[serde(default)]
    pub updated_hlc: Hlc,
}

// ── 4. Cross-Modal Highlights & Annotations ──────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightsDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub items: BTreeMap<String, SyncedHighlight>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedHighlight {
    #[serde(default)]
    pub id: String,
    /// "article" | "book" | "podcast" | "video"
    #[serde(default)]
    pub kind: String,
    /// Article canonical URL/id, book SHA-256, or episode key.
    #[serde(default)]
    pub target_key: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_url: String,
    #[serde(default)]
    pub source_title: String,
    #[serde(default)]
    pub source_author: String,
    #[serde(default)]
    pub quote_orig: String,
    #[serde(default)]
    pub quote_zh: String,
    #[serde(default)]
    pub quote_zh_hlc: Hlc,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub note_hlc: Hlc,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub color_hlc: Hlc,
    #[serde(default)]
    pub style: String,
    #[serde(default)]
    pub style_hlc: Hlc,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub tags_hlc: Hlc,
    #[serde(default)]
    pub cue_start_sec: Option<f64>,
    #[serde(default)]
    pub cue_end_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<CrossEngineBookAnchor>,
    #[serde(default)]
    pub range_hlc: Hlc,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

// ── 5. Vocabulary (FSRS + Known Words) ───────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VocabDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    /// Normalized lowercase word -> word entry (preserving full FSRS state as JSON for cross-app fidelity).
    #[serde(default)]
    pub words: BTreeMap<String, SyncedVocabWord>,
    /// Normalized lowercase word -> HLC when marked known / deleted.
    #[serde(default)]
    pub known_words: BTreeMap<String, Lww<bool>>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalFsrsCard {
    #[serde(default)]
    pub due: i64,
    #[serde(default)]
    pub stability: f64,
    #[serde(default)]
    pub difficulty: f64,
    #[serde(default)]
    pub elapsed_days: i64,
    #[serde(default)]
    pub scheduled_days: i64,
    #[serde(default)]
    pub learning_steps: u32,
    #[serde(default)]
    pub reps: i64,
    #[serde(default)]
    pub lapses: i64,
    #[serde(default)]
    pub state: u8,
    #[serde(default)]
    pub last_review: i64,
    #[serde(default)]
    pub added: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedVocabWord {
    #[serde(default)]
    pub word: String,
    #[serde(default)]
    pub meaning: String,
    #[serde(default)]
    pub context: String,
    #[serde(default)]
    pub source_key: String,
    #[serde(default)]
    pub source_title: String,
    #[serde(default)]
    pub reps: i64,
    #[serde(default)]
    pub last_review_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fsrs: Option<CanonicalFsrsCard>,
    #[serde(default)]
    pub fsrs_json: Value,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

// ── 6. Transcripts / Subtitles & Dual-Track Blobs ────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptsIndexDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    /// Keyed by canonical episode key (`audio:...`, `guid:...`, `yt:...`, `local:...`).
    #[serde(default)]
    pub entries: BTreeMap<String, SyncedTranscriptRef>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedTranscriptRef {
    #[serde(default)]
    pub ep_key: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub show_title: String,
    #[serde(default)]
    pub media_url: String,
    #[serde(default)]
    pub duration_sec: f64,
    #[serde(default)]
    pub track_id: String,
    #[serde(default)]
    pub blob_path: String,
    #[serde(default)]
    pub blob_hash: String,
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub cue_count: usize,
    #[serde(default)]
    pub has_zh: bool,
    #[serde(default)]
    pub edited_by_user: bool,
    /// Higher tier wins on tie: 0=auto/unknown, 1=fast-asr, 2=high-accuracy-asr, 3=official/creator, 4=user-edited.
    #[serde(default)]
    pub model_tier: u8,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub translation_langs: BTreeMap<String, Hlc>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptBlob {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub ep_key: String,
    #[serde(default)]
    pub track_id: String,
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub edited_by_user: bool,
    #[serde(default)]
    pub model_tier: u8,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub cues: Vec<TranscriptCue>,
    #[serde(default)]
    pub translations: BTreeMap<String, TranscriptTranslationTrack>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptCue {
    #[serde(default)]
    pub start: f64,
    #[serde(default)]
    pub end: f64,
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTranslationTrack {
    #[serde(default)]
    pub lang: String,
    #[serde(default)]
    pub items: Vec<String>,
    #[serde(default)]
    pub edited_by_user: bool,
    #[serde(default)]
    pub model_tier: u8,
    #[serde(default)]
    pub updated_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptEditsOverlay {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub ep_key: String,
    #[serde(default)]
    pub track_id: String,
    #[serde(default)]
    pub edits: BTreeMap<String, Lww<String>>,
}

// ── 7. Clips / Private Full-Text Snapshots ───────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipsIndexDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    /// Keyed by canonical URL or content hash.
    #[serde(default)]
    pub entries: BTreeMap<String, SyncedClipRef>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedClipRef {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub source_name: String,
    #[serde(default)]
    pub published_at: i64,
    #[serde(default)]
    pub content_hash: String,
    #[serde(default)]
    pub blob_path: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipBlob {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub source_name: String,
    #[serde(default)]
    pub published_at: i64,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub markdown: String,
    #[serde(default)]
    pub html: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub translation_md: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub origin: String,
    #[serde(default)]
    pub cover_url: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
}

// ── 8. AI Reading Memory ─────────────────────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub memory_md: Lww<String>,
    #[serde(default)]
    pub entries: BTreeMap<String, SyncedMemoryEntry>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedMemoryEntry {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

// ── 9. Settings & Non-Local AI Config ────────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    /// Per-key LWW app UI / reading / subtitle / typography settings.
    #[serde(default)]
    pub app_settings: BTreeMap<String, Lww<Value>>,
    /// Per-key LWW non-local AI provider / task model slot / prompt config (no API keys!).
    #[serde(default)]
    pub ai_config: BTreeMap<String, Lww<Value>>,
    /// Per-account LWW API key values (empty string = deleted tombstone) stored in the private sync folder.
    /// Never includes sync credentials, cookies, or OAuth sessions.
    #[serde(default)]
    pub api_keys: BTreeMap<String, Lww<String>>,
    /// Unified quick prompts (`subcast` + `book_kv`) keyed by prompt id, with optional `scope`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub quick_prompts: BTreeMap<String, Lww<Value>>,
}

// ── 10. Encrypted API Key Bundle ─────────────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyBundleEntry {
    pub account: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub endpoint: String,
    pub value: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyBundlePayload {
    pub format: String,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub entries: Vec<KeyBundleEntry>,
}

// ── 11. Desktop-Synced Feed Items ────────────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedItemsDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    #[serde(default)]
    pub items: BTreeMap<String, SyncedFeedItem>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedEmbeddedVideo {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub poster_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub poster_blob: String,
    #[serde(default)]
    pub duration_sec: f64,
    #[serde(default)]
    pub is_gif: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedQuotedPost {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub author: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub handle: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub text: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedLinkCard {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub image_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub domain: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedFeedItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub source_key: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub source_name: String,
    /// "article" | "podcast" | "video"
    #[serde(default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub platform: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub author: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub handle: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub repost_by: String,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title_zh: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub summary: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub link: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub cover_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub media_url: String,
    #[serde(default)]
    pub duration_sec: f64,
    #[serde(default)]
    pub published_at: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ep_key: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub podcast_guid: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub video_id: String,
    /// "feed" | "bookmark" | "clip" | "x_bookmark" | "single_media" | "highlight_parent"
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub origin: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub content_html: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub rewrite_md: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub translation_md: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedded_video: Option<SyncedEmbeddedVideo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quoted: Option<SyncedQuotedPost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_card: Option<SyncedLinkCard>,
    /// Original remote image URL -> 64-hex lowercase SHA-256 of `_sip/v2/blobs/media/<sha256>.jpg`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub media_blobs: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_json: Option<Value>,
    #[serde(default)]
    pub updated_hlc: Hlc,
}

// ── 12. Pinned User Items (Zero-Eviction Referential Integrity) ──────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedItemsDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    /// Keyed by canonical entity key (`ep_key`, `canonical_article_key`, or `x:<id>`).
    #[serde(default)]
    pub items: BTreeMap<String, SyncedPinnedItem>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedPinnedItem {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub item: SyncedFeedItem,
    #[serde(default)]
    pub pinned_hlc: Hlc,
    #[serde(default)]
    pub deleted_hlc: Hlc,
}

// ── 13. Episode AI Artifacts (Podcasts & Videos) ─────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeArtifactsDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    /// Keyed by canonical `ep_key`.
    #[serde(default)]
    pub entries: BTreeMap<String, SyncedEpisodeArtifactRef>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedEpisodeArtifactRef {
    #[serde(default)]
    pub ep_key: String,
    #[serde(default)]
    pub blob_path: String,
    #[serde(default)]
    pub blob_hash: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeArtifactBlob {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub ep_key: String,
    #[serde(default)]
    pub summary: Lww<String>,
    #[serde(default)]
    pub deep_read: Lww<String>,
    #[serde(default)]
    pub chapters: Lww<Value>,
    #[serde(default)]
    pub notes_zh: Lww<String>,
    #[serde(default)]
    pub chats: BTreeMap<String, SyncedBookChat>,
    #[serde(default)]
    pub updated_hlc: Hlc,
}

// ── 14. Article Artifacts (Translations, Notes, Labels, Chats) ───────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleArtifactsDomain {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub updated_hlc: Hlc,
    /// Keyed by canonical article key.
    #[serde(default)]
    pub entries: BTreeMap<String, SyncedArticleArtifactRef>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedArticleArtifactRef {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub blob_path: String,
    #[serde(default)]
    pub blob_hash: String,
    #[serde(default)]
    pub updated_hlc: Hlc,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleArtifactBlob {
    #[serde(default = "default_protocol_version")]
    pub version: u32,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub translation_md: Lww<String>,
    #[serde(default)]
    pub bilingual_blocks: Lww<Value>,
    #[serde(default)]
    pub doc_note: Lww<String>,
    #[serde(default)]
    pub labels: Lww<Vec<String>>,
    #[serde(default)]
    pub triage_status: Lww<String>,
    #[serde(default)]
    pub chats: BTreeMap<String, SyncedBookChat>,
    #[serde(default)]
    pub updated_hlc: Hlc,
}
