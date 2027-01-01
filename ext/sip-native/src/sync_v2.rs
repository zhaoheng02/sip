/**
 * [INPUT]: RssDb 按书号读取划线。书籍授权覆盖 book_lists。微信记录和关联仅存本机。depends on sip_sync_core, webdav_client::SyncTransport, book_webdav::{WebDavConfig, load_config, get_password, build_transport, mime_for_format, choose_local_book_path}, app_sync::{AppSyncReport, AppSyncScopes, SYNCED_SETTINGS_ALLOWLIST}, state::SipState, subcast_core::{db, vocab, model, ops}
 * [OUTPUT]: 设备副本通过清单校验后才保存接收进度。按用户授权交换设备副本。提供 reset_marks、SyncV2Report、run_sync_v2、download_book_streaming_nfc、 webdav_keys_preview, webdav_keys_save, webdav_keys_list, webdav_keys_restore
 * [POS]: Desktop adapter for the unified sip-sync-v2 multi-device protocol (per-device conflict-free directories + content-addressed blobs + lossless 2-level folders + dual-track transcripts + encrypted API key migration)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::app_sync::{AppSyncReport, AppSyncScopes, SYNCED_SETTINGS_ALLOWLIST};
use crate::book_db::{sha256_bytes, BookBookmark, BookChatSession, BookItem};
use crate::book_webdav::{
    build_transport, choose_local_book_path, get_password, load_config, mime_for_format,
    WebDavConfig,
};
use crate::rss_db::{HighlightItem, PersonalFeed, RssArticle, RssDb};
use crate::state::SipState;
use crate::webdav_client::SyncTransport;
use anyhow::{anyhow, ensure, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sip_sync_core::*;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use subcast_core::{db as media_db, model as media_model, ops as media_ops, vocab};

const KV_DEVICE_ID: &str = "sync_v2_device_id";
const KV_HLC_CLOCK: &str = "sync_v2_hlc_clock";
const KV_PEER_MARKS: &str = "sync_v2_peer_marks";
const KV_OWN_HASHES: &str = "sync_v2_own_hashes";
const KV_HAS_MOBILE_PEERS: &str = "sync_v2_has_mobile_peers";
const KV_REMOTE_TRANSCRIPTS: &str = "sync_v2_remote_transcripts";
const KV_API_KEY_STATE: &str = "sync_v2_api_key_state";
const LEGACY_KEYS_DIR: &str = "_sip/mobile-v1/keys";

// 切换目录或范围后，不能用旧端的摘要跳过首次拉取或发布。
pub fn reset_marks(state: &SipState) -> Result<()> {
    let db = state.rss_db.lock();
    for key in [KV_PEER_MARKS, KV_OWN_HASHES, KV_REMOTE_TRANSCRIPTS, KV_API_KEY_STATE] {
        db.set_kv(key, "{}")?;
    }
    db.set_kv(KV_HAS_MOBILE_PEERS, "0")?;
    Ok(())
}

pub fn has_mobile_peers(state: &SipState) -> bool {
    state
        .rss_db
        .lock()
        .get_kv(KV_HAS_MOBILE_PEERS)
        .as_deref()
        == Some("1")
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncV2Report {
    pub devices_seen: usize,
    pub uploaded_books: usize,
    pub cloud_added: usize,
    pub updated_book_states: usize,
    pub subscriptions_synced: usize,
    pub reading_state_synced: usize,
    pub highlights_synced: usize,
    pub vocab_synced: usize,
    pub transcripts_synced: usize,
    pub clips_synced: usize,
    pub memory_synced: bool,
    pub settings_synced: bool,
    pub ai_config_synced: bool,
    pub keys_synced: usize,
    pub pushed: bool,
}

impl SyncV2Report {
    pub fn merge_into_app_report(&self, app: &mut AppSyncReport) {
        app.v2_devices_seen = self.devices_seen;
        app.subscriptions_synced = app.subscriptions_synced.max(self.subscriptions_synced);
        app.reading_state_synced = app.reading_state_synced.max(self.reading_state_synced);
        app.highlights_synced = app.highlights_synced.max(self.highlights_synced);
        app.vocab_synced = app.vocab_synced.max(self.vocab_synced);
        app.transcripts_synced = app.transcripts_synced.max(self.transcripts_synced);
        app.clips_synced = app.clips_synced.max(self.clips_synced);
        app.memory_synced |= self.memory_synced;
        app.settings_synced |= self.settings_synced;
        app.ai_config_synced |= self.ai_config_synced;
        if self.keys_synced > 0 {
            app.ai_config_synced = true;
        }
        // Note: Do NOT bump v1 `_sip/index.json` `app_revision` when writing v2 per-device manifests,
        // otherwise peer desktop devices lose their 1-HEAD fast-path cache.
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct PeerMark {
    #[serde(default)]
    manifest_etag: String,
    #[serde(default)]
    domain_hashes: BTreeMap<String, String>,
    #[serde(default)]
    book_note_hashes: BTreeMap<String, String>,
}

fn now_ms() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

fn get_or_init_device_id(state: &SipState) -> String {
    let db = state.rss_db.lock();
    if let Some(id) = db.get_kv(KV_DEVICE_ID) {
        if is_valid_device_id(&id) {
            return id;
        }
    }
    let id = generate_bundle_id(now_ms()).unwrap_or_else(|_| {
        sha256_hex(format!("{}-{}", now_ms(), std::process::id()).as_bytes())[..32].to_string()
    });
    let _ = db.set_kv(KV_DEVICE_ID, &id);
    id
}

fn load_clock(state: &SipState, device_id: &str) -> HlcClock {
    let db = state.rss_db.lock();
    db.get_kv(KV_HLC_CLOCK)
        .and_then(|s| serde_json::from_str::<HlcClock>(&s).ok())
        .filter(|c| c.device_id == device_id)
        .unwrap_or_else(|| HlcClock::new(device_id))
}

fn save_clock(state: &SipState, clock: &HlcClock) {
    if let Ok(raw) = serde_json::to_string(clock) {
        let _ = state.rss_db.lock().set_kv(KV_HLC_CLOCK, &raw);
    }
}

fn load_peer_marks(state: &SipState) -> BTreeMap<String, PeerMark> {
    state
        .rss_db
        .lock()
        .get_kv(KV_PEER_MARKS)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_peer_marks(state: &SipState, marks: &BTreeMap<String, PeerMark>) {
    if let Ok(raw) = serde_json::to_string(marks) {
        let _ = state.rss_db.lock().set_kv(KV_PEER_MARKS, &raw);
    }
}

fn load_own_hashes(state: &SipState) -> BTreeMap<String, String> {
    state
        .rss_db
        .lock()
        .get_kv(KV_OWN_HASHES)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_own_hashes(state: &SipState, map: &BTreeMap<String, String>) {
    if let Ok(raw) = serde_json::to_string(map) {
        let _ = state.rss_db.lock().set_kv(KV_OWN_HASHES, &raw);
    }
}

fn device_name() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Sip Desktop".to_string())
}

fn desktop_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

async fn ensure_v2_dirs(client: &SyncTransport, device_id: &str) -> Result<()> {
    let _ = client.ensure_root_dir().await;
    client.ensure_dir(&device_dir(device_id)).await?;
    client.ensure_dir(&device_book_notes_dir(device_id)).await?;
    client.ensure_dir(V2_COVERS_DIR).await?;
    client.ensure_dir(V2_TRANSCRIPTS_DIR).await?;
    client.ensure_dir(V2_CLIPS_DIR).await?;
    client.ensure_dir(V2_MEDIA_DIR).await?;
    client.ensure_dir(V2_EPISODE_ARTIFACTS_DIR).await?;
    client.ensure_dir(V2_ARTICLE_ARTIFACTS_DIR).await?;
    Ok(())
}

#[derive(Default)]
pub(super) struct PeerSyncHealth {
    pub unverified: HashSet<String>,
    pub corrupt: BTreeMap<String, String>,
}

impl PeerSyncHealth {
    pub fn should_skip_mark(&self, pid: &str) -> bool {
        self.unverified.contains(pid) || self.corrupt.contains_key(pid)
    }
}

async fn fetch_snapshot_or_skip<T: DeserializeOwned>(
    client: &SyncTransport,
    pid: &str,
    manifest: &DeviceManifest,
    domain: &str,
    peer_health: &mut PeerSyncHealth,
) -> Result<Option<T>> {
    if peer_health.corrupt.contains_key(pid) {
        return Ok(None);
    }
    let Some(expected) = manifest.domain_hashes.get(domain) else {
        return Err(anyhow!("设备清单缺少同步文件摘要"));
    };
    let path = device_domain_path(pid, domain);
    let mut bytes = client.get_bytes(&path).await?.map(|(data, _)| data);
    let first_err = match decode_snapshot(bytes.as_deref(), expected) {
        Ok(val) => return Ok(Some(val)),
        Err(e) => e,
    };
    if !is_snapshot_mismatch_err(&first_err) {
        let msg = first_err.to_string();
        eprintln!("[sip-sync-v2] peer={pid} domain={domain} corrupt: {msg}");
        peer_health.corrupt.insert(pid.to_string(), msg);
        return Ok(None);
    }
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    if let Ok(Some((mbytes, _))) = client.get_bytes(&device_manifest_path(pid)).await {
        if let Ok(refreshed) = serde_json::from_slice::<DeviceManifest>(&mbytes) {
            if let Some(new_expected) = refreshed.domain_hashes.get(domain) {
                if bytes
                    .as_deref()
                    .is_some_and(|b| sha256_hex(b) == *new_expected)
                {
                    if let Ok(val) = decode_snapshot(bytes.as_deref(), new_expected) {
                        return Ok(Some(val));
                    }
                }
                if new_expected != expected {
                    if let Ok(retry_bytes) = client.get_bytes(&path).await {
                        let rb = retry_bytes.map(|(data, _)| data);
                        if let Ok(val) = decode_snapshot(rb.as_deref(), new_expected) {
                            return Ok(Some(val));
                        }
                        if rb.is_some() {
                            bytes = rb;
                        }
                    }
                }
            }
        }
    }
    let Some(raw) = bytes else {
        eprintln!("[sip-sync-v2] peer={pid} domain={domain} not ready (missing); deferring mark");
        peer_health.unverified.insert(pid.to_string());
        return Ok(None);
    };
    match decode_json_gz::<T>(&raw, MAX_DECOMPRESSED_BYTES) {
        Ok(val) => {
            eprintln!(
                "[sip-sync-v2] peer={pid} domain={domain} hash unverified but gzip/JSON valid; merging CRDT and deferring mark"
            );
            peer_health.unverified.insert(pid.to_string());
            Ok(Some(val))
        }
        Err(_) => {
            let msg = "无法读取同步文件，请在原设备重新同步".to_string();
            eprintln!("[sip-sync-v2] peer={pid} domain={domain} corrupt payload");
            peer_health.corrupt.insert(pid.to_string(), msg);
            Ok(None)
        }
    }
}

async fn fetch_book_notes_or_skip(
    client: &SyncTransport,
    pid: &str,
    book_hash: &str,
    expected: &str,
    peer_health: &mut PeerSyncHealth,
) -> Result<Option<BookNotesDomain>> {
    if peer_health.corrupt.contains_key(pid) {
        return Ok(None);
    }
    let npath = device_book_notes_path(pid, book_hash);
    let mut bytes = client.get_bytes(&npath).await?.map(|(data, _)| data);
    let first_err = match decode_snapshot(bytes.as_deref(), expected) {
        Ok(val) => return Ok(Some(val)),
        Err(e) => e,
    };
    if !is_snapshot_mismatch_err(&first_err) {
        let msg = first_err.to_string();
        eprintln!("[sip-sync-v2] peer={pid} book_note={book_hash} corrupt: {msg}");
        peer_health.corrupt.insert(pid.to_string(), msg);
        return Ok(None);
    }
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    if let Ok(Some((mbytes, _))) = client.get_bytes(&device_manifest_path(pid)).await {
        if let Ok(refreshed) = serde_json::from_slice::<DeviceManifest>(&mbytes) {
            if let Some(new_expected) = refreshed.book_note_hashes.get(book_hash) {
                if bytes
                    .as_deref()
                    .is_some_and(|b| sha256_hex(b) == *new_expected)
                {
                    if let Ok(val) = decode_snapshot(bytes.as_deref(), new_expected) {
                        return Ok(Some(val));
                    }
                }
                if new_expected != expected {
                    if let Ok(retry_bytes) = client.get_bytes(&npath).await {
                        let rb = retry_bytes.map(|(data, _)| data);
                        if let Ok(val) = decode_snapshot(rb.as_deref(), new_expected) {
                            return Ok(Some(val));
                        }
                        if rb.is_some() {
                            bytes = rb;
                        }
                    }
                }
            }
        }
    }
    let Some(raw) = bytes else {
        eprintln!(
            "[sip-sync-v2] peer={pid} book_note={book_hash} not ready (missing); deferring mark"
        );
        peer_health.unverified.insert(pid.to_string());
        return Ok(None);
    };
    match decode_json_gz::<BookNotesDomain>(&raw, MAX_DECOMPRESSED_BYTES) {
        Ok(val) => {
            eprintln!(
                "[sip-sync-v2] peer={pid} book_note={book_hash} hash unverified but gzip/JSON valid; merging CRDT and deferring mark"
            );
            peer_health.unverified.insert(pid.to_string());
            Ok(Some(val))
        }
        Err(_) => {
            let msg = "无法读取同步文件，请在原设备重新同步".to_string();
            eprintln!("[sip-sync-v2] peer={pid} book_note={book_hash} corrupt payload");
            peer_health.corrupt.insert(pid.to_string(), msg);
            Ok(None)
        }
    }
}

fn is_snapshot_mismatch_err(err: &anyhow::Error) -> bool {
    let s = err.to_string();
    s.contains("同步文件与设备清单不一致") || s.contains("同步文件尚未到达")
}

pub(super) struct PendingUpload {
    pub rel_path: String,
    pub cache_key: String,
    pub payload_marker: Option<(String, String)>,
    pub gz: Vec<u8>,
    pub hash: String,
}

async fn fetch_gz_domain<T: DeserializeOwned>(
    client: &SyncTransport,
    rel_path: &str,
) -> Result<Option<T>> {
    let Some((bytes, _)) = client.get_bytes(rel_path).await? else {
        return Ok(None);
    };
    if bytes.is_empty() {
        return Ok(None);
    }
    Ok(decode_json_gz::<T>(&bytes, MAX_DECOMPRESSED_BYTES).ok())
}

fn stage_gz_if_changed<T: Serialize>(
    rel_path: &str,
    payload: &T,
    cache_key: &str,
    own_hashes: &mut BTreeMap<String, String>,
    manifest_hashes: &mut BTreeMap<String, String>,
    pending: &mut Vec<PendingUpload>,
) -> Result<bool> {
    // 设备时钟前进不算正文变化。避免两端反复上传同一份索引。
    let mut content = serde_json::to_value(payload)?;
    if let Some(fields) = content.as_object_mut() {
        fields.remove("updatedHlc");
    }
    let marker = format!("payload:{cache_key}");
    let signature = sha256_hex(&serde_json::to_vec(&content)?);
    if own_hashes.get(&marker) == Some(&signature) && own_hashes.contains_key(cache_key) {
        return Ok(false);
    }
    let gz = encode_json_gz(payload)?;
    let hash = sha256_hex(&gz);
    manifest_hashes.insert(cache_key.to_string(), hash.clone());
    if own_hashes.get(cache_key).map(String::as_str) == Some(hash.as_str()) {
        own_hashes.insert(marker, signature);
        return Ok(false);
    }
    pending.push(PendingUpload {
        rel_path: rel_path.to_string(),
        cache_key: cache_key.to_string(),
        payload_marker: Some((marker, signature)),
        gz,
        hash,
    });
    Ok(true)
}

fn anchor_from_book(book: &BookItem) -> Option<CrossEngineBookAnchor> {
    if book.last_cfi.is_empty() && book.progress_fraction <= 0.0 && book.last_page <= 1 {
        return None;
    }
    Some(CrossEngineBookAnchor {
        spine_index: None,
        norm_block_hash: None,
        char_offset: None,
        quote_prefix: String::new(),
        quote: String::new(),
        quote_suffix: String::new(),
        fraction: book.progress_fraction,
        page: if book.last_page > 0 {
            Some(book.last_page as u32)
        } else {
            None
        },
        total_pages: if book.total_pages > 0 {
            Some(book.total_pages as u32)
        } else {
            None
        },
        pdf_rects_norm: Vec::new(),
        local_cfi: if book.last_cfi.is_empty() {
            None
        } else {
            Some(book.last_cfi.clone())
        },
    })
}

fn parse_anchor_json(raw: &str) -> Option<CrossEngineBookAnchor> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return None;
    }
    serde_json::from_str::<CrossEngineBookAnchor>(trimmed).ok()
}

pub(crate) fn map_episode_key(ep: &media_model::Episode) -> Option<String> {
    episode_key_from_parts(
        ep.audio_url.as_deref(),
        ep.link.as_deref(),
        if ep.guid.trim().is_empty() {
            None
        } else {
            Some(ep.guid.as_str())
        },
        ep.video_id.as_deref(),
        ep.content_hash.as_deref(),
    )
}

pub(crate) fn map_episode_key_aliases(ep: &media_model::Episode) -> Vec<String> {
    episode_key_aliases(
        ep.audio_url.as_deref(),
        ep.link.as_deref(),
        if ep.guid.trim().is_empty() {
            None
        } else {
            Some(ep.guid.as_str())
        },
        ep.video_id.as_deref(),
        ep.content_hash.as_deref(),
    )
}

// ── Main v2 Sync Orchestrator ────────────────────────────────────────────────

pub async fn run_sync_v2(
    state: &SipState,
    client: &SyncTransport,
    cfg: &WebDavConfig,
    force_scan: bool,
) -> Result<SyncV2Report> {
    let scopes = &cfg.scopes;
    if ![scopes.books, scopes.subscriptions, scopes.media_shows, scopes.reading_state,
        scopes.highlights, scopes.vocab, scopes.transcripts, scopes.clips,
        scopes.memory, scopes.settings, scopes.ai_config, scopes.api_keys, scopes.quick_prompts].contains(&true) {
        return Ok(SyncV2Report::default());
    }
    let ts = now_ms();
    let device_id = get_or_init_device_id(state);
    let mut clock = load_clock(state, &device_id);
    let mut peer_marks = load_peer_marks(state);
    let mut own_hashes = load_own_hashes(state);
    let mut report = SyncV2Report::default();

    // Ensure v2 root layout exists before listing/writing.
    if !own_hashes.contains_key("__manifest_written__") {
        ensure_v2_dirs(client, &device_id).await?;
        own_hashes.insert("__media_dir_v1__".to_string(), "1".to_string());
        own_hashes.insert("__content_dirs_v1__".to_string(), "1".to_string());
        own_hashes.insert("__v21_artifact_dirs__".to_string(), "1".to_string());
    } else {
        if !own_hashes.contains_key("__media_dir_v1__") {
            client.ensure_dir(V2_MEDIA_DIR).await?;
            own_hashes.insert("__media_dir_v1__".to_string(), "1".to_string());
        }
        if !own_hashes.contains_key("__v21_artifact_dirs__") {
            client.ensure_dir(V2_EPISODE_ARTIFACTS_DIR).await?;
            client.ensure_dir(V2_ARTICLE_ARTIFACTS_DIR).await?;
            own_hashes.insert("__v21_artifact_dirs__".to_string(), "1".to_string());
        }
        if (scopes.transcripts || scopes.clips) && !own_hashes.contains_key("__content_dirs_v1__") {
            if scopes.transcripts {
                client.ensure_dir(V2_TRANSCRIPTS_DIR).await?;
            }
            if scopes.clips {
                client.ensure_dir(V2_CLIPS_DIR).await?;
            }
            own_hashes.insert("__content_dirs_v1__".to_string(), "1".to_string());
        }
    }

    // Discover remote devices under `_sip/v2/devices/`.
    let device_entries = match client.propfind(V2_DEVICES_DIR, "1").await {
        Ok(list) => list,
        Err(first_err) => {
            let msg = format!("{first_err:#}");
            if msg.contains("404") || msg.contains("409") || msg.contains("找不到") {
                ensure_v2_dirs(client, &device_id).await?;
                client.propfind(V2_DEVICES_DIR, "1").await?
            } else {
                return Err(first_err);
            }
        }
    };
    let mut peer_manifests: Vec<(String, DeviceManifest, Option<String>)> = Vec::new();
    for entry in device_entries {
        if !entry.is_dir {
            continue;
        }
        let pid = entry.name.trim().to_string();
        if pid == device_id || !is_valid_device_id(&pid) {
            continue;
        }
        report.devices_seen += 1;
        let mpath = device_manifest_path(&pid);
        // Fast skip via manifest ETag when available and not forced
        if !force_scan {
            if let Some(mark) = peer_marks.get(&pid) {
                if !mark.manifest_etag.is_empty() {
                    if let Ok(Some(h)) = client.head(&mpath).await {
                        if h.etag.as_deref() == Some(mark.manifest_etag.as_str()) {
                            continue;
                        }
                    }
                }
            }
        }
        let Some((bytes, etag)) = client.get_bytes(&mpath).await? else {
            continue;
        };
        let manifest = serde_json::from_slice::<DeviceManifest>(&bytes)
            .map_err(|_| anyhow!("无法读取设备清单，请稍后重试"))?;
        if manifest.protocol_version != PROTOCOL_VERSION {
            continue;
        }
        clock.observe(&manifest.updated_hlc, ts);
        peer_manifests.push((pid, manifest, etag));
    }


    let mut own_manifest = DeviceManifest {
        protocol_version: PROTOCOL_VERSION,
        device_id: device_id.clone(),
        device_name: device_name(),
        platform: desktop_platform().to_string(),
        updated_hlc: clock.last(),
        retired: false,
        domain_hashes: own_hashes.iter().filter(|(k,_)| !k.contains(':') && !k.starts_with('_')).map(|(k,v)|(k.clone(),v.clone())).collect(),
        book_note_hashes: BTreeMap::new(),
    };
    let mut any_pushed = false;
    let mut pending: Vec<PendingUpload> = Vec::new();
    let mut peer_mismatch = PeerSyncHealth::default();

    // 1. Books Catalog + Covers + Streaming Binary Upload + Per-Book Notes
    if scopes.books {
        let pushed = sync_v2_books(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            cfg.on_demand_download,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    if scopes.books {
        use crate::shelf_lists::{DOMAIN, Records, exchange};
        let mut incoming = Vec::new();
        for (pid, manifest, _) in &peer_manifests {
            if domain_changed_on_peer(pid, manifest, DOMAIN, &peer_marks, force_scan) {
                if let Some(rec) =
                    fetch_snapshot_or_skip::<Records>(client, pid, manifest, DOMAIN, &mut peer_mismatch).await?
                {
                    incoming.push(rec);
                }
            }
        }
        let snapshot = exchange(state.rss_db.lock().conn(), incoming)?;
        if !snapshot.is_empty() {
            any_pushed |= stage_gz_if_changed(
                &device_domain_path(&device_id, DOMAIN),
                &snapshot,
                DOMAIN,
                &mut own_hashes,
                &mut own_manifest.domain_hashes,
                &mut pending,
            )?;
        }
    }

    // 2. Subscriptions + Lossless 2-Level Folders + Media Groups + Ordering
    if scopes.subscriptions || scopes.media_shows {
        let pushed = sync_v2_subscriptions(
            state,
            scopes,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;

        let pushed_items = sync_v2_feed_items(
            state,
            scopes,
            client,
            &device_id,
            &mut clock,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
        )
        .await?;
        any_pushed |= pushed_items;
    }

    // 2.5 Pinned Items (Zero-Eviction Favorites / Single Media / Clips / X Bookmarks / Highlight Parents)
    if scopes.subscriptions
        || scopes.media_shows
        || scopes.reading_state
        || scopes.highlights
        || scopes.clips
        || scopes.transcripts
    {
        let pushed = sync_v2_pinned_items(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 3. Reading & Playback State
    if scopes.reading_state {
        let pushed = sync_v2_reading_state(
            state,
            scopes.podcast_continuity,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 4. Cross-Modal Highlights
    if scopes.highlights {
        let pushed = sync_v2_highlights(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 5. Vocabulary (FSRS + Known Words)
    if scopes.vocab {
        let pushed = sync_v2_vocab(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 6. Transcripts / Subtitles (Dual-Track Blobs)
    if scopes.transcripts {
        let pushed = sync_v2_transcripts(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 7. Clips / Private Full-Text Articles
    if scopes.clips {
        let pushed = sync_v2_clips(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 7.5 Episode & Article AI Artifacts (Podcasts, Videos & Articles)
    if scopes.transcripts || scopes.reading_state || scopes.highlights {
        let pushed = sync_v2_episode_artifacts(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }
    if scopes.transcripts || scopes.reading_state || scopes.highlights || scopes.clips {
        let pushed = sync_v2_article_artifacts(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 8. AI Reading Memory
    if scopes.memory {
        let pushed = sync_v2_memory(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 9. Settings, Non-Local AI Config, API Keys & Quick Prompts
    if scopes.settings || scopes.ai_config || scopes.api_keys || scopes.quick_prompts {
        let pushed = sync_v2_settings(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            &mut pending,
            &mut peer_mismatch,
            scopes.settings,
            scopes.ai_config,
            scopes.api_keys,
            scopes.quick_prompts,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // Commit phase: flush all domain `.json.gz` snapshots back-to-back right before `manifest.json`
    // so slow blob transfers never create a mismatch window between domain files and manifest.
    let need_manifest = any_pushed
        || !pending.is_empty()
        || !own_hashes.contains_key("__manifest_written__")
        || own_hashes.contains_key("__manifest_dirty__");
    if !pending.is_empty() {
        own_hashes.insert("__manifest_dirty__".to_string(), "1".to_string());
        save_own_hashes(state, &own_hashes);
        for u in pending {
            client
                .put_bytes(&u.rel_path, u.gz, "application/gzip")
                .await?;
            own_hashes.insert(u.cache_key, u.hash);
            if let Some((mk, mv)) = u.payload_marker {
                own_hashes.insert(mk, mv);
            }
        }
    }
    if need_manifest {
        own_manifest.updated_hlc = clock.tick(ts);
        let bytes = serde_json::to_vec(&own_manifest)?;
        client
            .put_bytes(
                &device_manifest_path(&device_id),
                bytes,
                "application/json; charset=utf-8",
            )
            .await?;
        own_hashes.remove("__manifest_dirty__");
        own_hashes.insert("__manifest_written__".to_string(), "1".to_string());
        report.pushed = true;
    }

    // Advance peer marks ONLY for peers whose manifests fully matched every fetched snapshot.
    let mut saw_mobile = false;
    for (pid, manifest, etag) in peer_manifests {
        if matches!(manifest.platform.as_str(), "ios" | "android") {
            saw_mobile = true;
        }
        if peer_mismatch.should_skip_mark(&pid) {
            continue;
        }
        peer_marks.insert(
            pid,
            PeerMark {
                manifest_etag: etag.unwrap_or_default(),
                domain_hashes: manifest.domain_hashes,
                book_note_hashes: manifest.book_note_hashes,
            },
        );
    }
    if saw_mobile {
        let _ = state.rss_db.lock().set_kv(KV_HAS_MOBILE_PEERS, "1");
    }

    save_clock(state, &clock);
    save_peer_marks(state, &peer_marks);
    save_own_hashes(state, &own_hashes);
    if let Some((_, msg)) = peer_mismatch.corrupt.iter().next() {
        return Err(anyhow!("{msg}"));
    }
    Ok(report)
}

fn domain_changed_on_peer(
    pid: &str,
    manifest: &DeviceManifest,
    domain: &str,
    peer_marks: &BTreeMap<String, PeerMark>,
    force: bool,
) -> bool {
    let Some(remote_hash) = manifest.domain_hashes.get(domain) else {
        return false;
    };
    if force {
        return true;
    }
    peer_marks
        .get(pid)
        .and_then(|m| m.domain_hashes.get(domain))
        .map(String::as_str)
        != Some(remote_hash.as_str())
}

mod books;
pub use books::download_book_streaming_nfc;
use books::sync_v2_books;
mod subscriptions;
use subscriptions::sync_v2_subscriptions;
mod reading;
use reading::{sync_v2_reading_state, highlight_item_to_synced, save_synced_highlight, sync_v2_highlights, sync_v2_vocab};
mod content;
use content::{
    sync_v2_article_artifacts, sync_v2_clips, sync_v2_episode_artifacts, sync_v2_feed_items,
    sync_v2_pinned_items, sync_v2_transcripts,
};
mod settings;
use settings::{sync_v2_memory, sync_v2_settings};
mod keys;
pub use keys::{webdav_keys_preview, webdav_keys_save, webdav_keys_list, webdav_keys_restore};
