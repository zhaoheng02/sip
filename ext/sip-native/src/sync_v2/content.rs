//! [INPUT]: 只合并摘要匹配的设备副本。上层提供本机数据库与同步传输层。协议来自 sip-sync-core。
//! [OUTPUT]: 双语字幕、剪藏正文、富媒体桌面条目快照（feed_items，含 bilibili/ted/youtube/qiaomu/xiaoyuzhou 节目单集，上限 200 条）与离线 JPEG 媒体 blob；导出前解包本机回环代理封面图，提取 HTML 图址时解码 &amp; / &#38; / &#x26; 并在拉取时解包 wechat2rss /img-proxy 到直连微信 HTTPS 图床。
//! [POS]: 索引只引用对应目录的内容；personal_feeds 始终导出为 kind="article"。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

// ── 6. Transcripts / Subtitles (Dual-Track Blobs) ────────────────────────────

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_transcripts(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    pending: &mut Vec<PendingUpload>,
    peer_mismatch: &mut PeerSyncHealth,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local_index = TranscriptsIndexDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        entries: BTreeMap::new(),
    };
    let mut local_ep_by_key: HashMap<String, media_model::Episode> = HashMap::new();
    let mut local_blobs: HashMap<String, TranscriptBlob> = HashMap::new();

    {
        let conn = state.subcast.db.lock();
        let eps = media_db::list_episodes(&conn, None, 5000).unwrap_or_default();
        for ep in eps {
            let Some(ep_key) = map_episode_key(&ep) else {
                continue;
            };
            local_ep_by_key.insert(ep_key.clone(), ep.clone());
            let Some(tr) = media_db::get_transcript(&conn, &ep.id).ok().flatten() else {
                continue;
            };
            if tr.segments.is_empty() {
                continue;
            }
            let zh_raw = media_db::get_blob(&conn, &ep.id, "zh").ok().flatten();
            let mut translations = BTreeMap::new();
            let mut translation_langs = BTreeMap::new();
            let tr_hlc = Hlc::from_legacy_ms(ep.published.unwrap_or(1));
            if let Some(ref raw) = zh_raw {
                let items: Vec<String> = serde_json::from_str::<Vec<String>>(raw)
                    .or_else(|_| {
                        serde_json::from_str::<Value>(raw).map(|v| {
                            v["items"]
                                .as_array()
                                .map(|arr| {
                                    arr.iter()
                                        .map(|x| x.as_str().unwrap_or("").to_string())
                                        .collect()
                                })
                                .unwrap_or_default()
                        })
                    })
                    .unwrap_or_default();
                if !items.is_empty() {
                    translations.insert(
                        "zh-CN".to_string(),
                        TranscriptTranslationTrack {
                            lang: "zh-CN".to_string(),
                            items,
                            edited_by_user: false,
                            model_tier: 1,
                            updated_hlc: tr_hlc.clone(),
                        },
                    );
                    translation_langs.insert("zh-CN".to_string(), tr_hlc.clone());
                }
            }
            let tier = match tr.source.as_str() {
                "user" | "manual" => 4,
                "rss" | "official" | "youtube" => 3,
                "cloud" | "whisper" | "cohere" => 2,
                _ => 1,
            };
            let track_id = format!("t{}", &sha1_hex(tr.source.as_bytes())[..8]);
            let blob = TranscriptBlob {
                version: PROTOCOL_VERSION,
                ep_key: ep_key.clone(),
                track_id: track_id.clone(),
                language: tr.language.clone(),
                source: tr.source.clone(),
                edited_by_user: tier == 4,
                model_tier: tier,
                updated_hlc: tr_hlc.clone(),
                cues: tr
                    .segments
                    .iter()
                    .map(|s| TranscriptCue {
                        start: s.start,
                        end: s.end,
                        text: s.text.clone(),
                        speaker: s.speaker.clone(),
                    })
                    .collect(),
                translations,
            };
            let bpath = transcript_blob_path(&ep_key, &track_id);
            let gz = encode_json_gz(&blob)?;
            let bhash = sha256_hex(&gz);
            local_index.entries.insert(
                ep_key.clone(),
                SyncedTranscriptRef {
                    ep_key: ep_key.clone(),
                    title: ep.title,
                    show_title: ep.show_title.unwrap_or_default(),
                    media_url: ep.audio_url.unwrap_or_default(),
                    duration_sec: ep.duration.unwrap_or(0.0),
                    track_id,
                    blob_path: bpath,
                    blob_hash: bhash,
                    language: tr.language,
                    source: tr.source,
                    cue_count: tr.segments.len(),
                    has_zh: zh_raw.is_some(),
                    edited_by_user: tier == 4,
                    model_tier: tier,
                    updated_hlc: tr_hlc,
                    translation_langs,
                },
            );
            local_blobs.insert(ep_key, blob);
        }
    }

    // Upload changed local transcript blobs
    let mut uploaded_blob = false;
    for (ep_key, tref) in &local_index.entries {
        let cache_key = format!("tr_blob:{ep_key}");
        if own_hashes.get(&cache_key).map(String::as_str) == Some(tref.blob_hash.as_str()) {
            continue;
        }
        if let Some(blob) = local_blobs.get(ep_key) {
            let gz = encode_json_gz(blob)?;
            client
                .put_bytes(&tref.blob_path, gz, "application/gzip")
                .await?;
            own_hashes.insert(cache_key, tref.blob_hash.clone());
            uploaded_blob = true;
        }
    }

    // Merge remote transcript indexes and pull missing/better blobs
    let mut merged_index = local_index.clone();
    let mut remote_candidates: Vec<SyncedTranscriptRef> = Vec::new();
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_TRANSCRIPTS_INDEX, peer_marks, force_scan)
        {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<TranscriptsIndexDomain>(
            client,
            pid,
            manifest,
            DOMAIN_TRANSCRIPTS_INDEX,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        for r in remote.entries.values() {
            remote_candidates.push(r.clone());
        }
        merged_index = merge_transcripts_index(&merged_index, &remote);
    }

    let mut applied = 0usize;
    for rref in remote_candidates {
        let local_ref = local_index.entries.get(&rref.ep_key);
        let need_pull = match local_ref {
            None => true,
            Some(lr) => {
                should_replace_transcript_ref(lr, &rref) || (rref.has_zh && !lr.has_zh)
            }
        };
        if !need_pull || !is_v2_blob_path(&rref.blob_path) || !rref.blob_path.starts_with("_sip/v2/blobs/transcripts/") {
            continue;
        }
        let Some(rblob) = fetch_gz_domain::<TranscriptBlob>(client, &rref.blob_path).await? else {
            continue;
        };
        let final_blob = if let Some(lblob) = local_blobs.get(&rref.ep_key) {
            merge_transcript_blobs(lblob, &rblob)
        } else {
            rblob
        };
        if final_blob.cues.is_empty() {
            continue;
        }
        let ep_id = if let Some(ep) = local_ep_by_key.get(&rref.ep_key) {
            ep.id.clone()
        } else {
            continue;
        };
        let tr = media_model::Transcript {
            episode_id: ep_id.clone(),
            source: if final_blob.source.is_empty() {
                "cloud".to_string()
            } else {
                final_blob.source.clone()
            },
            language: if final_blob.language.is_empty() {
                "auto".to_string()
            } else {
                final_blob.language.clone()
            },
            segments: final_blob
                .cues
                .iter()
                .map(|c| media_model::Segment {
                    start: c.start,
                    end: c.end,
                    text: c.text.clone(),
                    words: None,
                    speaker: c.speaker.clone(),
                })
                .collect(),
        };
        let conn = state.subcast.db.lock();
        if media_db::save_transcript(&conn, &tr).is_ok() {
            if let Some(zh) = final_blob.translations.get("zh-CN") {
                if !zh.items.is_empty() {
                    if let Ok(zh_json) = serde_json::to_string(&zh.items) {
                        let _ = media_db::set_blob(&conn, &ep_id, "zh", &zh_json);
                    }
                }
            }
            applied += 1;
        }
    }
    report.transcripts_synced = applied;

    // Persist merged index so transcripts for episodes not yet fetched locally can be pulled later.
    if !merged_index.entries.is_empty() {
        if let Ok(raw) = serde_json::to_string(&merged_index) {
            let _ = state.rss_db.lock().set_kv(KV_REMOTE_TRANSCRIPTS, &raw);
        }
    }

    let pushed_idx = stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_TRANSCRIPTS_INDEX),
        &merged_index,
        DOMAIN_TRANSCRIPTS_INDEX,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )?;
    Ok(uploaded_blob || pushed_idx)
}

// ── 7. Clips / Private Full-Text Articles ────────────────────────────────────

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_clips(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    pending: &mut Vec<PendingUpload>,
    peer_mismatch: &mut PeerSyncHealth,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local_index = ClipsIndexDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        entries: BTreeMap::new(),
    };
    let mut blobs_to_upload: Vec<(SyncedClipRef, ClipBlob)> = Vec::new();
    {
        let db = state.rss_db.lock();
        if let Ok(bms) = db.list_all_bookmarks_raw() {
            for (aid, saved_at, _) in bms.into_iter().take(300) {
                let Ok(Some(art)) = db.get_article(&aid) else {
                    continue;
                };
                let html = art.content_html.clone().unwrap_or_default();
                let md = art.rewrite_body.clone().unwrap_or_default();
                if html.trim().is_empty() && md.trim().is_empty() {
                    continue;
                }
                let key = if !art.link.trim().is_empty() {
                    canonical_feed_key(&art.link)
                } else {
                    art.id.clone()
                };
                let content_hash = sha256_hex(format!("{html}\n{md}").as_bytes());
                let bpath = clip_blob_path(&content_hash);
                let cref = SyncedClipRef {
                    key: key.clone(),
                    url: art.link.clone(),
                    title: art.title.clone(),
                    source_name: art.source_name.clone(),
                    published_at: art.published_ts,
                    content_hash: content_hash.clone(),
                    blob_path: bpath,
                    summary: art.summary.clone(),
                    updated_hlc: Hlc::from_legacy_ms(saved_at.max(art.published_ts)),
                    deleted_hlc: Hlc::zero(),
                };
                let blob = ClipBlob {
                    version: PROTOCOL_VERSION,
                    key: key.clone(),
                    url: art.link,
                    title: art.title,
                    author: String::new(),
                    source_name: art.source_name,
                    published_at: art.published_ts,
                    summary: art.summary,
                    markdown: md,
                    html,
                    cover_url: art.image.unwrap_or_default(),
                    updated_hlc: cref.updated_hlc.clone(),
                };
                local_index.entries.insert(key, cref.clone());
                blobs_to_upload.push((cref, blob));
            }
        }
    }

    let mut uploaded_blob = false;
    for (cref, blob) in blobs_to_upload {
        let cache_key = format!("clip_blob:{}", cref.content_hash);
        if own_hashes.get(&cache_key).map(String::as_str) == Some(cref.content_hash.as_str()) {
            continue;
        }
        let gz = encode_json_gz(&blob)?;
        client
            .put_bytes(&cref.blob_path, gz, "application/gzip")
            .await?;
        own_hashes.insert(cache_key, cref.content_hash);
        uploaded_blob = true;
    }

    let mut merged_index = local_index.clone();
    let mut pulled = 0usize;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_CLIPS_INDEX, peer_marks, force_scan) {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<ClipsIndexDomain>(
            client,
            pid,
            manifest,
            DOMAIN_CLIPS_INDEX,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        for r in remote.entries.values() {
            if !r.deleted_hlc.is_zero() && r.deleted_hlc >= r.updated_hlc {
                continue;
            }
            if local_index.entries.contains_key(&r.key) || !is_v2_blob_path(&r.blob_path) || !r.blob_path.starts_with("_sip/v2/blobs/clips/") {
                continue;
            }
            if let Some(blob) = fetch_gz_domain::<ClipBlob>(client, &r.blob_path).await? {
                let aid = format!("clip-{}", &sha256_hex(blob.key.as_bytes())[..12]);
                let has_rewrite = !blob.markdown.is_empty();
                let art = RssArticle {
                    id: aid.clone(),
                    source_id: "local:clips".to_string(),
                    source_name: if blob.source_name.is_empty() {
                        "剪藏".to_string()
                    } else {
                        blob.source_name
                    },
                    origin: "personal".to_string(),
                    title: blob.title,
                    title_zh: None,
                    summary: blob.summary,
                    link: blob.url,
                    image: if blob.cover_url.is_empty() {
                        None
                    } else {
                        Some(blob.cover_url)
                    },
                    audio_url: None,
                    video_url: None,
                    published: None,
                    published_ts: blob.published_at,
                    content_html: if blob.html.is_empty() {
                        None
                    } else {
                        Some(blob.html)
                    },
                    rewrite_title: None,
                    rewrite_body: if has_rewrite {
                        Some(blob.markdown)
                    } else {
                        None
                    },
                    translation_md: None,
                    is_read: false,
                    is_bookmarked: true,
                    has_rewrite,
                    has_translation: false,
                    local_path: None,
                    labels: Vec::new(),
                    doc_note: None,
                    triage_status: String::new(),
                    reading_minutes: 1,
                    highlight_count: 0,
                    social_meta_json: None,
                };
                let mut db = state.rss_db.lock();
                let _ = db.upsert_articles(&[art]);
                let _ = db.upsert_bookmark_raw(&aid, blob.updated_hlc.as_ms(), None);
                pulled += 1;
            }
        }
        merged_index = merge_clips_index(&merged_index, &remote);
    }
    report.clips_synced = pulled;

    let pushed_idx = stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_CLIPS_INDEX),
        &merged_index,
        DOMAIN_CLIPS_INDEX,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )?;
    Ok(uploaded_blob || pushed_idx)
}

// ── 11. Desktop-Fetched Feed Items (for Mobile / iPad reading) ──────────────

const MEDIA_MAX_DOWNLOADS_PER_SYNC: usize = 50;
const MEDIA_MAX_RAW_BYTES: usize = 12 * 1024 * 1024;
const MEDIA_TARGET_JPEG_BYTES: usize = 240 * 1024;
const MEDIA_MAX_DIM: u32 = 1280;
const MEDIA_FALLBACK_DIM: u32 = 960;
const MEDIA_MIN_DIM: u32 = 32;
const MEDIA_CONCURRENCY: usize = 6;
const MEDIA_TIMEOUT_SECS: u64 = 8;
const MEDIA_GC_MAX_PER_SYNC: usize = 20;
const MEDIA_GC_MAX_AGE_MS: u64 = 30 * 24 * 60 * 60 * 1000;
const MEDIA_SKIP_TTL_MS: u64 = 24 * 60 * 60 * 1000;
const MEDIA_MAX_IMAGES_PER_ITEM: usize = 12;

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn is_syncable_image_url(raw: &str) -> bool {
    let u = raw.trim();
    if !(u.starts_with("http://") || u.starts_with("https://")) || u.len() > 2048 {
        return false;
    }
    let low = u.to_ascii_lowercase();
    let path_part = low.split(['?', '#']).next().unwrap_or(&low);
    if path_part.ends_with(".svg") || path_part.ends_with(".ico") {
        return false;
    }
    true
}

fn decode_html_amp(raw: &str) -> String {
    let s = raw.trim();
    if !s.contains('&') {
        return s.to_string();
    }
    s.replace("&amp;", "&")
        .replace("&AMP;", "&")
        .replace("&#38;", "&")
        .replace("&#x26;", "&")
        .replace("&#X26;", "&")
}

fn is_wechat_image_host(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    h == "res.wx.qq.com" || h.ends_with(".qpic.cn") || h.ends_with(".qlogo.cn")
}

fn upgrade_wechat_https(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() > 7
        && trimmed[..7].eq_ignore_ascii_case("http://")
        && let Ok(parsed) = reqwest::Url::parse(trimmed)
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.host_str().is_some_and(is_wechat_image_host)
    {
        return format!("https://{}", &trimmed[7..]);
    }
    trimmed.to_string()
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    matches!(h.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

pub(super) fn unwrap_local_proxy_image(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(parsed) = reqwest::Url::parse(trimmed)
        && parsed.host_str().is_some_and(is_loopback_host)
    {
        for (k, v) in parsed.query_pairs() {
            if !matches!(k.as_ref(), "url" | "u") {
                continue;
            }
            let inner = v.trim();
            if let Ok(inner_url) = reqwest::Url::parse(inner)
                && matches!(inner_url.scheme(), "http" | "https")
                && inner_url
                    .host_str()
                    .is_some_and(|h| !is_loopback_host(h))
            {
                return inner.to_string();
            }
        }
        return String::new();
    }
    trimmed.to_string()
}

pub(crate) fn unwrap_wechat_img_proxy(raw: &str) -> String {
    let cleaned = decode_html_amp(raw);
    let Ok(parsed) = reqwest::Url::parse(&cleaned) else {
        return cleaned;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return cleaned;
    }
    if parsed.path().trim_end_matches('/').ends_with("/img-proxy") {
        for (k, v) in parsed.query_pairs() {
            if !matches!(k.as_ref(), "u" | "url") {
                continue;
            }
            let inner = upgrade_wechat_https(&v);
            if let Ok(inner_url) = reqwest::Url::parse(&inner)
                && inner_url.scheme() == "https"
                && inner_url.username().is_empty()
                && inner_url.password().is_none()
                && inner_url.host_str().is_some_and(is_wechat_image_host)
            {
                return inner;
            }
        }
    }
    upgrade_wechat_https(&cleaned)
}

fn push_unique_image(out: &mut Vec<String>, raw: &str, limit: usize) {
    if out.len() >= limit {
        return;
    }
    let clean = decode_html_amp(raw);
    if !is_syncable_image_url(&clean) {
        return;
    }
    if !out.iter().any(|existing| existing == &clean) {
        out.push(clean);
    }
}

fn extract_html_images(html: &str, limit: usize) -> Vec<String> {
    if html.is_empty() || !html.to_ascii_lowercase().contains("<img") {
        return Vec::new();
    }
    static IMG_TAG: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    static ATTR_SRC: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let img_re = IMG_TAG.get_or_init(|| regex::Regex::new(r"(?is)<img\b[^>]*>").unwrap());
    let attr_re = ATTR_SRC.get_or_init(|| {
        regex::Regex::new(r#"(?is)\b(?:data-src|data-original|src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))"#).unwrap()
    });
    let mut out = Vec::new();
    for m in img_re.find_iter(html) {
        if out.len() >= limit {
            break;
        }
        let tag = m.as_str();
        let mut preferred: Option<&str> = None;
        for cap in attr_re.captures_iter(tag) {
            let full = cap.get(0).map(|x| x.as_str().to_ascii_lowercase()).unwrap_or_default();
            let val = cap
                .get(1)
                .or_else(|| cap.get(2))
                .or_else(|| cap.get(3))
                .map(|x| x.as_str().trim())
                .unwrap_or("");
            if val.is_empty() {
                continue;
            }
            if full.starts_with("data-src") || full.starts_with("data-original") {
                preferred = Some(val);
                break;
            }
            if preferred.is_none() {
                preferred = Some(val);
            }
        }
        if let Some(url) = preferred {
            push_unique_image(&mut out, url, limit);
        }
    }
    out
}

fn composite_rgb_on_white(img: &image::DynamicImage) -> image::RgbImage {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut rgb = image::RgbImage::new(w, h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let a = u16::from(px[3]);
        if a == 255 {
            rgb.put_pixel(x, y, image::Rgb([px[0], px[1], px[2]]));
        } else {
            let inv = 255 - a;
            let r = ((u16::from(px[0]) * a + 255 * inv) / 255) as u8;
            let g = ((u16::from(px[1]) * a + 255 * inv) / 255) as u8;
            let b = ((u16::from(px[2]) * a + 255 * inv) / 255) as u8;
            rgb.put_pixel(x, y, image::Rgb([r, g, b]));
        }
    }
    rgb
}

fn encode_jpeg(img: &image::DynamicImage, quality: u8) -> Option<Vec<u8>> {
    use image::codecs::jpeg::JpegEncoder;
    let rgb = composite_rgb_on_white(img);
    let mut out = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut out, quality);
    enc.encode(
        rgb.as_raw(),
        rgb.width(),
        rgb.height(),
        image::ExtendedColorType::Rgb8,
    )
    .ok()?;
    Some(out)
}

fn compress_image_to_jpeg(raw: &[u8]) -> Option<Vec<u8>> {
    use image::imageops::FilterType;
    let img = image::load_from_memory(raw).ok()?;
    if img.width() < MEDIA_MIN_DIM || img.height() < MEDIA_MIN_DIM {
        return None;
    }
    let resized = if img.width().max(img.height()) > MEDIA_MAX_DIM {
        img.resize(MEDIA_MAX_DIM, MEDIA_MAX_DIM, FilterType::Triangle)
    } else {
        img
    };
    let jpg = encode_jpeg(&resized, 80)?;
    if jpg.len() <= MEDIA_TARGET_JPEG_BYTES {
        return Some(jpg);
    }
    let smaller = if resized.width().max(resized.height()) > MEDIA_FALLBACK_DIM {
        resized.resize(MEDIA_FALLBACK_DIM, MEDIA_FALLBACK_DIM, FilterType::Triangle)
    } else {
        resized
    };
    encode_jpeg(&smaller, 65)
}

fn media_url_cache_key(url: &str) -> String {
    format!("media_url:{}", sha1_hex(url.as_bytes()))
}

fn media_blob_cache_key(sha256: &str) -> String {
    format!("media_blob:{sha256}")
}

enum MediaFetchOutcome {
    Uploaded { url: String, sha256: String, jpeg: Vec<u8> },
    Skip { url: String },
    TransientFailure,
}

async fn fetch_and_compress_image(url: String) -> MediaFetchOutcome {
    let fetch_url = unwrap_wechat_img_proxy(&url);
    let client = crate::http_client::client();
    let mut req = client
        .get(&fetch_url)
        .timeout(Duration::from_secs(MEDIA_TIMEOUT_SECS))
        .header(
            reqwest::header::USER_AGENT,
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
        );
    if let Some(referer) = crate::book_server::allowed_proxy_referer(&fetch_url) {
        req = req.header(reqwest::header::REFERER, referer);
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(_) => return MediaFetchOutcome::TransientFailure,
    };
    if !resp.status().is_success() {
        return if resp.status().as_u16() == 404 || resp.status().as_u16() == 410 {
            MediaFetchOutcome::Skip { url }
        } else {
            MediaFetchOutcome::TransientFailure
        };
    }
    if let Some(len) = resp.content_length() {
        if len as usize > MEDIA_MAX_RAW_BYTES {
            return MediaFetchOutcome::Skip { url };
        }
    }
    let bytes = match resp.bytes().await {
        Ok(b) => b,
        Err(_) => return MediaFetchOutcome::TransientFailure,
    };
    if bytes.is_empty() || bytes.len() > MEDIA_MAX_RAW_BYTES {
        return MediaFetchOutcome::Skip { url };
    }
    let raw = bytes.to_vec();
    let compressed = tokio::task::spawn_blocking(move || compress_image_to_jpeg(&raw))
        .await
        .ok()
        .flatten();
    let Some(jpeg) = compressed else {
        return MediaFetchOutcome::Skip { url };
    };
    let sha256 = sha256_hex(&jpeg);
    MediaFetchOutcome::Uploaded { url, sha256, jpeg }
}

fn collect_item_image_urls(item: &SyncedFeedItem) -> Vec<String> {
    let mut urls = Vec::new();
    push_unique_image(&mut urls, &item.cover_url, MEDIA_MAX_IMAGES_PER_ITEM + 6);
    for u in &item.images {
        push_unique_image(&mut urls, u, MEDIA_MAX_IMAGES_PER_ITEM + 6);
    }
    if let Some(ref v) = item.embedded_video {
        push_unique_image(&mut urls, &v.poster_url, MEDIA_MAX_IMAGES_PER_ITEM + 6);
    }
    if let Some(ref q) = item.quoted {
        for u in &q.images {
            push_unique_image(&mut urls, u, MEDIA_MAX_IMAGES_PER_ITEM + 6);
        }
    }
    if let Some(ref lc) = item.link_card {
        push_unique_image(&mut urls, &lc.image_url, MEDIA_MAX_IMAGES_PER_ITEM + 6);
    }
    urls
}

async fn populate_media_blobs(
    client: &SyncTransport,
    items: &mut BTreeMap<String, SyncedFeedItem>,
    own_hashes: &mut BTreeMap<String, String>,
) -> bool {
    let now = now_ms();
    let mut all_urls: Vec<String> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    for item in items.values() {
        if item.kind != "article" {
            continue;
        }
        for u in collect_item_image_urls(item) {
            if seen_urls.insert(u.clone()) {
                all_urls.push(u);
            }
        }
    }
    if all_urls.is_empty() {
        return false;
    }

    let mut resolved: HashMap<String, String> = HashMap::new();
    let mut to_fetch: Vec<String> = Vec::new();
    for u in all_urls {
        let ukey = media_url_cache_key(&u);
        if let Some(val) = own_hashes.get(&ukey) {
            if is_valid_sha256(val) {
                resolved.insert(u, val.clone());
                continue;
            }
            if let Some(ts_str) = val.strip_prefix("skip:") {
                if let Ok(ts) = ts_str.parse::<u64>() {
                    if now.saturating_sub(ts) < MEDIA_SKIP_TTL_MS {
                        continue;
                    }
                }
            }
        }
        if to_fetch.len() < MEDIA_MAX_DOWNLOADS_PER_SYNC {
            to_fetch.push(u);
        }
    }

    let mut uploaded_any = false;
    let mut rate_limited = false;
    if !to_fetch.is_empty() {
        let sem = Arc::new(Semaphore::new(MEDIA_CONCURRENCY));
        let mut set = JoinSet::new();
        for url in to_fetch {
            let permit_sem = sem.clone();
            set.spawn(async move {
                let _permit = permit_sem.acquire_owned().await.ok()?;
                Some(fetch_and_compress_image(url).await)
            });
        }
        while let Some(res) = set.join_next().await {
            let Some(Some(outcome)) = res.ok() else {
                continue;
            };
            match outcome {
                MediaFetchOutcome::Uploaded { url, sha256, jpeg } => {
                    let bkey = media_blob_cache_key(&sha256);
                    let need_upload = !own_hashes.contains_key(&bkey);
                    let ok = if need_upload {
                        if rate_limited {
                            false
                        } else {
                            match client
                                .put_bytes(&media_blob_path(&sha256), jpeg, "image/jpeg")
                                .await
                            {
                                Ok(_) => true,
                                Err(e) => {
                                    let msg = e.to_string();
                                    if msg.contains("429")
                                        || msg.contains("过于频繁")
                                        || msg.contains("503")
                                    {
                                        eprintln!(
                                            "[sip-sync-v2] media blob upload rate-limited; stopping batch cleanly"
                                        );
                                        rate_limited = true;
                                    }
                                    false
                                }
                            }
                        }
                    } else {
                        true
                    };
                    if ok {
                        if need_upload {
                            own_hashes.insert(bkey, now.to_string());
                            uploaded_any = true;
                        }
                        own_hashes.insert(media_url_cache_key(&url), sha256.clone());
                        resolved.insert(url, sha256);
                    }
                }
                MediaFetchOutcome::Skip { url } => {
                    own_hashes.insert(media_url_cache_key(&url), format!("skip:{now}"));
                }
                MediaFetchOutcome::TransientFailure => {}
            }
        }
    }

    let mut referenced_shas: HashSet<String> = HashSet::new();
    for item in items.values_mut() {
        if item.kind != "article" {
            continue;
        }
        for u in collect_item_image_urls(item) {
            if let Some(sha) = resolved.get(&u) {
                item.media_blobs.insert(u, sha.clone());
                referenced_shas.insert(sha.clone());
            }
        }
        if let Some(ref mut vid) = item.embedded_video {
            if !vid.poster_url.is_empty() {
                if let Some(sha) = item.media_blobs.get(&vid.poster_url) {
                    vid.poster_blob = sha.clone();
                }
            }
        }
    }

    // Best-effort GC: delete at most 20 unreferenced blobs older than 30 days that this device uploaded.
    if !referenced_shas.is_empty() {
        let stale: Vec<String> = own_hashes
            .iter()
            .filter_map(|(k, v)| {
                let sha = k.strip_prefix("media_blob:")?;
                if !is_valid_sha256(sha) || referenced_shas.contains(sha) {
                    return None;
                }
                let ts = v.parse::<u64>().ok()?;
                (now.saturating_sub(ts) > MEDIA_GC_MAX_AGE_MS).then(|| sha.to_string())
            })
            .take(MEDIA_GC_MAX_PER_SYNC)
            .collect();
        for sha in stale {
            if client.delete(&media_blob_path(&sha)).await.is_ok() {
                own_hashes.remove(&media_blob_cache_key(&sha));
                own_hashes.retain(|k, v| !(k.starts_with("media_url:") && v == &sha));
            }
        }
    }
    uploaded_any
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_feed_items(
    state: &SipState,
    scopes: &AppSyncScopes,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    pending: &mut Vec<PendingUpload>,
) -> Result<bool> {
    const MAX_FIELD_BYTES: usize = 64 * 1024;
    let mut domain = FeedItemsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        items: BTreeMap::new(),
    };

    if scopes.subscriptions {
        let rows = state
            .rss_db
            .lock()
            .list_recent_articles_for_mobile_sync(20, 240)
            .unwrap_or_default();
        for (art, source_url) in rows {
            let source_key = canonical_feed_key(&source_url);
            if source_key.is_empty() || art.id.trim().is_empty() {
                continue;
            }
            let hlc = Hlc::from_legacy_ms(art.published_ts.max(1));
            let social_meta = art
                .social_meta_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<crate::social::SocialPostMeta>(raw).ok());
            let content_html = art
                .content_html
                .map(|s| truncate_utf8(&s, MAX_FIELD_BYTES))
                .unwrap_or_default();

            let mut images = Vec::new();
            let mut platform = String::new();
            let mut author = String::new();
            let mut handle = String::new();
            let mut repost_by = String::new();
            let mut embedded_video: Option<SyncedEmbeddedVideo> = None;
            let mut quoted: Option<SyncedQuotedPost> = None;
            let mut link_card: Option<SyncedLinkCard> = None;

            if let Some(ref sm) = social_meta {
                platform = sm.platform.trim().to_ascii_lowercase();
                author = sm.author.trim().to_string();
                handle = sm.handle.trim().to_string();
                repost_by = sm.repost_by.as_deref().unwrap_or("").trim().to_string();
                for img in &sm.images {
                    push_unique_image(&mut images, img, MEDIA_MAX_IMAGES_PER_ITEM);
                }
                if let Some(ref v) = sm.video {
                    embedded_video = Some(SyncedEmbeddedVideo {
                        url: v.url.trim().to_string(),
                        poster_url: v.poster.as_deref().unwrap_or("").trim().to_string(),
                        poster_blob: String::new(),
                        duration_sec: v.duration_ms.map(|ms| (ms.max(0) as f64) / 1000.0).unwrap_or(0.0),
                        is_gif: v.is_gif,
                    });
                }
                if let Some(ref q) = sm.quoted {
                    let mut q_imgs = Vec::new();
                    for img in &q.images {
                        push_unique_image(&mut q_imgs, img, 4);
                    }
                    quoted = Some(SyncedQuotedPost {
                        author: q.author.trim().to_string(),
                        handle: q.handle.trim().to_string(),
                        text: truncate_utf8(q.text.trim(), 4096),
                        url: q.url.as_deref().unwrap_or("").trim().to_string(),
                        images: q_imgs,
                    });
                }
                if let Some(ref lc) = sm.link_card {
                    link_card = Some(SyncedLinkCard {
                        url: lc.url.trim().to_string(),
                        title: truncate_utf8(lc.title.trim(), 512),
                        description: truncate_utf8(lc.description.trim(), 1024),
                        image_url: lc.thumb.as_deref().unwrap_or("").trim().to_string(),
                        domain: lc.domain.trim().to_string(),
                    });
                }
            }
            if platform.is_empty() {
                if source_url.trim().to_ascii_lowercase().starts_with("wechat-mp://") {
                    platform = "wechat".to_string();
                } else {
                    platform = infer_social_platform(&source_url).to_string();
                }
            }
            if embedded_video.is_none() {
                if let Some(vurl) = art.video_url.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                    embedded_video = Some(SyncedEmbeddedVideo {
                        url: vurl.to_string(),
                        poster_url: art.image.as_deref().unwrap_or("").trim().to_string(),
                        poster_blob: String::new(),
                        duration_sec: 0.0,
                        is_gif: false,
                    });
                }
            }
            for html_img in extract_html_images(&content_html, MEDIA_MAX_IMAGES_PER_ITEM) {
                push_unique_image(&mut images, &html_img, MEDIA_MAX_IMAGES_PER_ITEM);
            }
            let cover_url = art
                .image
                .as_deref()
                .map(decode_html_amp)
                .filter(|s| is_syncable_image_url(s))
                .or_else(|| images.first().cloned())
                .or_else(|| {
                    embedded_video
                        .as_ref()
                        .map(|v| v.poster_url.clone())
                        .filter(|s| is_syncable_image_url(s))
                })
                .or_else(|| {
                    link_card
                        .as_ref()
                        .map(|lc| lc.image_url.clone())
                        .filter(|s| is_syncable_image_url(s))
                })
                .unwrap_or_default();

            // `personal_feeds` posts (RSS, WeChat-MP, X, Jike, Weibo, Zhihu, Xiaohongshu, etc.)
            // ALWAYS sync as `kind = "article"` with empty `media_url`; embedded videos travel as metadata.
            domain.items.insert(
                art.id.clone(),
                SyncedFeedItem {
                    id: art.id,
                    source_key,
                    source_id: art.source_id,
                    source_name: art.source_name,
                    kind: "article".to_string(),
                    platform,
                    author,
                    handle,
                    repost_by,
                    title: art.title,
                    title_zh: art.title_zh.unwrap_or_default(),
                    summary: truncate_utf8(&art.summary, 4096),
                    link: art.link,
                    cover_url,
                    media_url: String::new(),
                    duration_sec: 0.0,
                    published_at: art.published_ts,
                    content_html,
                    rewrite_md: art
                        .rewrite_body
                        .map(|s| truncate_utf8(&s, MAX_FIELD_BYTES))
                        .unwrap_or_default(),
                    translation_md: art
                        .translation_md
                        .map(|s| truncate_utf8(&s, MAX_FIELD_BYTES))
                        .unwrap_or_default(),
                    images,
                    embedded_video,
                    quoted,
                    link_card,
                    media_blobs: BTreeMap::new(),
                    extra_json: None,
                    updated_hlc: hlc,
                },
            );
        }
    }

    if scopes.media_shows {
        let conn = state.subcast.db.lock();
        if let Ok(shows) = media_db::list_shows(&conn) {
            let mut media_count = 0usize;
            for show in shows {
                if media_count >= 200 {
                    break;
                }
                if show.id == media_model::SINGLE_SHOW_ID || show.feed_url.trim().is_empty() {
                    continue;
                }
                if !matches!(
                    show.kind.as_str(),
                    "bilibili" | "ted" | "qiaomu" | "xiaoyuzhou" | "youtube"
                ) {
                    continue;
                }
                let source_key = canonical_feed_key(&show.feed_url);
                let eps = media_db::list_episodes(&conn, Some(&show.id), 15).unwrap_or_default();
                let item_kind = if matches!(show.kind.as_str(), "bilibili" | "youtube") {
                    "video"
                } else {
                    "podcast"
                };
                for ep in eps {
                    if media_count >= 200 {
                        break;
                    }
                    let pub_ms = ep.published.unwrap_or(0);
                    let hlc = Hlc::from_legacy_ms(pub_ms.max(1));
                    let cover_url = ep
                        .cover
                        .as_deref()
                        .or(show.cover.as_deref())
                        .map(unwrap_local_proxy_image)
                        .unwrap_or_default();
                    domain.items.insert(
                        ep.id.clone(),
                        SyncedFeedItem {
                            id: ep.id,
                            source_key: source_key.clone(),
                            source_id: show.id.clone(),
                            source_name: show.title.clone(),
                            kind: item_kind.to_string(),
                            platform: show.kind.clone(),
                            title: ep.title,
                            title_zh: String::new(),
                            summary: truncate_utf8(&ep.notes.unwrap_or_default(), 4096),
                            link: ep.link.unwrap_or_default(),
                            cover_url,
                            media_url: ep.audio_url.unwrap_or_default(),
                            duration_sec: ep.duration.unwrap_or(0.0),
                            published_at: pub_ms,
                            updated_hlc: hlc,
                            ..Default::default()
                        },
                    );
                    media_count += 1;
                }
            }
        }
    }

    let uploaded_media = populate_media_blobs(client, &mut domain.items, own_hashes).await;
    let pushed_idx = stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_FEED_ITEMS),
        &domain,
        DOMAIN_FEED_ITEMS,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )?;
    Ok(uploaded_media || pushed_idx)
}

#[cfg(test)]
mod wechat_image_tests {
    use super::*;

    #[test]
    fn extract_html_images_decodes_amp_entities_for_wechat_and_proxy() {
        let html = r#"
            <img src="https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&amp;from=appmsg#imgIndex=0">
            <img src="https://wechat2rss.bestblogs.dev/img-proxy/?k=7401fd5c&amp;u=https%3A%2F%2Fmmbiz.qpic.cn%2Fsz_mmbiz_jpg%2Fxyz%2F640%3Fwx_fmt%3Djpeg%26from%3Dappmsg">
            <img data-src="https://mmbiz.qpic.cn/mmbiz_jpg/lazy/0?wx_fmt=jpeg&#38;from=appmsg" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
            <img src="https://mmbiz.qpic.cn/mmbiz_jpg/hex/0?wx_fmt=jpeg&#x26;from=appmsg">
        "#;
        let urls = extract_html_images(html, 10);
        assert_eq!(
            urls,
            vec![
                "https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&from=appmsg#imgIndex=0",
                "https://wechat2rss.bestblogs.dev/img-proxy/?k=7401fd5c&u=https%3A%2F%2Fmmbiz.qpic.cn%2Fsz_mmbiz_jpg%2Fxyz%2F640%3Fwx_fmt%3Djpeg%26from%3Dappmsg",
                "https://mmbiz.qpic.cn/mmbiz_jpg/lazy/0?wx_fmt=jpeg&from=appmsg",
                "https://mmbiz.qpic.cn/mmbiz_jpg/hex/0?wx_fmt=jpeg&from=appmsg",
            ]
        );
    }

    #[test]
    fn unwrap_wechat_img_proxy_unwraps_only_verified_wechat_hosts() {
        let proxied = "https://wechat2rss.bestblogs.dev/img-proxy/?k=7401fd5c&amp;u=https%3A%2F%2Fmmbiz.qpic.cn%2Fsz_mmbiz_jpg%2Fxyz%2F640%3Fwx_fmt%3Djpeg%26from%3Dappmsg";
        assert_eq!(
            unwrap_wechat_img_proxy(proxied),
            "https://mmbiz.qpic.cn/sz_mmbiz_jpg/xyz/640?wx_fmt=jpeg&from=appmsg"
        );
        let http_inner = "https://wechat2rss.xlab.app/img-proxy?k=abc&u=http%3A%2F%2Fwx.qlogo.cn%2Fmmhead%2F1%2F0";
        assert_eq!(
            unwrap_wechat_img_proxy(http_inner),
            "https://wx.qlogo.cn/mmhead/1/0"
        );
        assert_eq!(
            unwrap_wechat_img_proxy("http://mmbiz.qpic.cn/mmbiz_png/a/0?wx_fmt=png"),
            "https://mmbiz.qpic.cn/mmbiz_png/a/0?wx_fmt=png"
        );
        let non_wechat = "https://wechat2rss.bestblogs.dev/img-proxy/?k=abc&u=https%3A%2F%2F127.0.0.1%2Fsecret.png";
        assert_eq!(unwrap_wechat_img_proxy(non_wechat), non_wechat);
        let other_host = "https://wechat2rss.bestblogs.dev/img-proxy/?k=abc&u=https%3A%2F%2Fexample.org%2Fa.jpg";
        assert_eq!(unwrap_wechat_img_proxy(other_host), other_host);
    }

    #[test]
    fn unwrap_local_proxy_image_unwraps_loopback_and_strips_non_public() {
        let proxied = "http://127.0.0.1:18423/proxy-img?url=https%3A%2F%2Fpi.tedcdn.com%2Fr%2Ftalkstar-assets.s3.amazonaws.com%2Fthumb.jpg";
        assert_eq!(
            unwrap_local_proxy_image(proxied),
            "https://pi.tedcdn.com/r/talkstar-assets.s3.amazonaws.com/thumb.jpg"
        );
        let localhost_u = "http://localhost:8080/img?u=https%3A%2F%2Fexample.com%2Fcover.jpg";
        assert_eq!(
            unwrap_local_proxy_image(localhost_u),
            "https://example.com/cover.jpg"
        );
        assert_eq!(
            unwrap_local_proxy_image("http://127.0.0.1:18423/proxy-img?url=http%3A%2F%2Flocalhost%2Fsecret.png"),
            ""
        );
        assert_eq!(
            unwrap_local_proxy_image("http://127.0.0.1:18423/local-only.jpg"),
            ""
        );
        assert_eq!(
            unwrap_local_proxy_image("https://pi.tedcdn.com/r/cover.jpg"),
            "https://pi.tedcdn.com/r/cover.jpg"
        );
    }
}
