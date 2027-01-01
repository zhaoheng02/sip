//! [INPUT]: 只合并摘要匹配的设备副本。上层提供本机数据库与同步传输层。协议来自 sip-sync-core。
//! [OUTPUT]: 双语字幕、真实剪藏正文（含译文与墓碑）、零淘汰钉选条目（pinned_items）、音视频与文章 AI 产物（episode_artifacts / article_artifacts）、富媒体桌面条目快照（feed_items）与离线 JPEG 媒体 blob；导出前解包本机回环代理封面图，提取 HTML 图址时解码 &amp; / &#38; / &#x26; 并在拉取时解包 wechat2rss /img-proxy 到直连微信 HTTPS 图床。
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
    let mut local_ep_by_alias: HashMap<String, media_model::Episode> = HashMap::new();
    let mut local_blobs: HashMap<String, TranscriptBlob> = HashMap::new();

    {
        let conn = state.subcast.db.lock();
        let mut eps = media_db::list_episodes(&conn, None, 10_000).unwrap_or_default();
        let singles = media_db::list_episodes(&conn, Some(media_model::SINGLE_SHOW_ID), 10_000)
            .unwrap_or_default();
        let mut seen_ep_ids: HashSet<String> = eps.iter().map(|e| e.id.clone()).collect();
        for s in singles {
            if seen_ep_ids.insert(s.id.clone()) {
                eps.push(s);
            }
        }
        let mut tr_ts_map: HashMap<String, i64> = HashMap::new();
        if let Ok(mut st) = conn.prepare("SELECT episode_id, created_at FROM transcripts") {
            if let Ok(rows) = st.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            }) {
                for row in rows.flatten() {
                    tr_ts_map.insert(row.0, row.1);
                }
            }
        }
        for ep in eps {
            let Some(ep_key) = map_episode_key(&ep) else {
                continue;
            };
            for alias in map_episode_key_aliases(&ep) {
                local_ep_by_alias
                    .entry(alias)
                    .or_insert_with(|| ep.clone());
            }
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
            let tr_created_ms = tr_ts_map
                .get(&ep.id)
                .copied()
                .filter(|&t| t > 0)
                .or(ep.published)
                .unwrap_or(1)
                .max(1);
            let tr_hlc = Hlc::from_legacy_ms(tr_created_ms);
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
            let tier = match tr.source.to_ascii_lowercase().as_str() {
                "user" | "manual" | "edited" | "human" => 4,
                "rss" | "official" | "creator" | "youtube" | "bilibili" | "llm" | "podcaster" => 3,
                "cloud" | "whisper" | "whisper-large" | "cohere" | "doubao" | "deepgram"
                | "assemblyai" => 2,
                "youtube-auto" | "auto" | "local" | "fast" => 1,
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
        let matched_ep = local_ep_by_key
            .get(&rref.ep_key)
            .or_else(|| local_ep_by_alias.get(&rref.ep_key));
        let canonical_key = matched_ep
            .and_then(map_episode_key)
            .unwrap_or_else(|| rref.ep_key.clone());
        let local_ref = local_index
            .entries
            .get(&canonical_key)
            .or_else(|| local_index.entries.get(&rref.ep_key));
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
        let final_blob = if let Some(lblob) = local_blobs
            .get(&canonical_key)
            .or_else(|| local_blobs.get(&rref.ep_key))
        {
            merge_transcript_blobs(lblob, &rblob)
        } else {
            rblob
        };
        if final_blob.cues.is_empty() {
            continue;
        }
        let Some(ep) = matched_ep else {
            continue;
        };
        let ep_id = ep.id.clone();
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

fn is_web_clip_article(art: &RssArticle) -> bool {
    art.source_id == "local:clips" || art.origin == "obsidian"
}

fn opt_nonempty_owned(s: &str) -> Option<String> {
    let t = s.trim();
    (!t.is_empty()).then(|| t.to_string())
}

fn episode_to_synced_feed_item(
    ep: &media_model::Episode,
    show: Option<&media_model::Show>,
    origin: &str,
    hlc_ms: i64,
) -> SyncedFeedItem {
    let ep_key = map_episode_key(ep).unwrap_or_default();
    let platform = ep
        .platform
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| show.map(|s| s.kind.clone()))
        .unwrap_or_default()
        .to_ascii_lowercase();
    let is_video = ep
        .video_id
        .as_deref()
        .is_some_and(|v| !v.trim().is_empty())
        || matches!(platform.as_str(), "youtube" | "bilibili")
        || show.is_some_and(|s| matches!(s.kind.as_str(), "youtube" | "bilibili"))
        || ep.link.as_deref().is_some_and(|l| {
            let low = l.to_ascii_lowercase();
            low.contains("youtube.com")
                || low.contains("youtu.be")
                || low.contains("bilibili.com")
                || low.contains("b23.tv")
        });
    let cover_url = ep
        .cover
        .as_deref()
        .or_else(|| show.and_then(|s| s.cover.as_deref()))
        .map(unwrap_local_proxy_image)
        .unwrap_or_default();
    let source_key = show
        .map(|s| canonical_feed_key(&s.feed_url))
        .unwrap_or_default();
    let source_name = show
        .map(|s| s.title.clone())
        .or_else(|| ep.show_title.clone())
        .unwrap_or_default();
    let pub_ms = ep.published.unwrap_or(0);
    SyncedFeedItem {
        id: ep.id.clone(),
        source_key,
        source_id: ep.show_id.clone(),
        source_name,
        kind: if is_video { "video" } else { "podcast" }.to_string(),
        platform,
        title: ep.title.clone(),
        summary: truncate_utf8(ep.notes.as_deref().unwrap_or(""), 4096),
        link: ep.link.clone().unwrap_or_default(),
        cover_url,
        media_url: ep.audio_url.clone().unwrap_or_default(),
        duration_sec: ep.duration.unwrap_or(0.0),
        published_at: pub_ms,
        ep_key,
        podcast_guid: if ep.guid.trim().is_empty() {
            String::new()
        } else {
            ep.guid.clone()
        },
        video_id: ep.video_id.clone().unwrap_or_default(),
        origin: origin.to_string(),
        updated_hlc: Hlc::from_legacy_ms(hlc_ms.max(pub_ms).max(1)),
        ..Default::default()
    }
}

fn article_to_synced_feed_item(
    art: RssArticle,
    source_url: &str,
    origin: &str,
    hlc_ms: i64,
) -> SyncedFeedItem {
    const MAX_FIELD_BYTES: usize = 64 * 1024;
    let source_key = canonical_feed_key(source_url);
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
                duration_sec: v
                    .duration_ms
                    .map(|ms| (ms.max(0) as f64) / 1000.0)
                    .unwrap_or(0.0),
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
        } else if art.origin == crate::x_bookmarks::X_ORIGIN {
            platform = "x".to_string();
        } else {
            platform = infer_social_platform(source_url).to_string();
        }
    }
    if embedded_video.is_none() {
        if let Some(vurl) = art
            .video_url
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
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
        ep_key: String::new(),
        podcast_guid: String::new(),
        video_id: String::new(),
        origin: origin.to_string(),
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
        updated_hlc: Hlc::from_legacy_ms(hlc_ms.max(art.published_ts).max(1)),
    }
}

fn extract_tweet_id_from_pinned(pi: &SyncedPinnedItem) -> Option<String> {
    crate::x_bookmarks::tweet_id_from_article_id(&pi.key)
        .or_else(|| crate::x_bookmarks::tweet_id_from_article_id(&pi.item.id))
        .or_else(|| {
            let link = pi.item.link.as_str();
            let idx = link.find("/status/")?;
            let rest = &link[idx + "/status/".len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            (!digits.is_empty()).then_some(digits)
        })
}

// ── 2.5 Pinned User Items (Zero-Eviction Referential Integrity) ──────────────

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_pinned_items(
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
    let mut local = PinnedItemsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        items: BTreeMap::new(),
    };

    let insert_pinned =
        |map: &mut BTreeMap<String, SyncedPinnedItem>, key: String, item: SyncedFeedItem, pin_ms: i64| {
            if key.trim().is_empty() {
                return;
            }
            let pin_hlc = Hlc::from_legacy_ms(pin_ms.max(1));
            map.entry(key.clone())
                .and_modify(|ex| {
                    if ex.item.origin == "highlight_parent" && item.origin != "highlight_parent" {
                        ex.item = item.clone();
                    }
                    if pin_hlc > ex.pinned_hlc {
                        ex.pinned_hlc = pin_hlc.clone();
                    }
                })
                .or_insert_with(|| SyncedPinnedItem {
                    key,
                    item,
                    pinned_hlc: pin_hlc,
                    deleted_hlc: Hlc::zero(),
                });
        };

    // 1) Collect all favorited & single_media episodes (no cap)
    let mut known_ep_aliases: HashSet<String> = HashSet::new();
    let mut shows_by_id: HashMap<String, media_model::Show> = HashMap::new();
    let mut shows_by_feed_key: HashMap<String, String> = HashMap::new();
    let favs = media_ops::favorites_list(&state.subcast).unwrap_or_default();
    let mut ep_ids_with_tr: Vec<String> = Vec::new();
    {
        let conn = state.subcast.db.lock();
        if let Ok(shows) = media_db::list_shows(&conn) {
            for s in shows {
                let fk = canonical_feed_key(&s.feed_url);
                if !fk.is_empty() {
                    shows_by_feed_key.insert(fk, s.id.clone());
                }
                shows_by_id.insert(s.id.clone(), s);
            }
        }
        if let Ok(Some(single_show)) = media_db::get_show(&conn, media_model::SINGLE_SHOW_ID) {
            shows_by_id.insert(single_show.id.clone(), single_show);
        }
        for ep in media_db::list_episodes(&conn, None, i64::MAX).unwrap_or_default() {
            for a in map_episode_key_aliases(&ep) {
                known_ep_aliases.insert(a);
            }
        }
        for ep in media_db::list_episodes(&conn, Some(media_model::SINGLE_SHOW_ID), i64::MAX)
            .unwrap_or_default()
        {
            for a in map_episode_key_aliases(&ep) {
                known_ep_aliases.insert(a);
            }
            if ep.origin == media_model::ORIGIN_LOCAL {
                continue;
            }
            if let Some(ep_key) = map_episode_key(&ep) {
                let show = shows_by_id.get(&ep.show_id);
                let item = episode_to_synced_feed_item(
                    &ep,
                    show,
                    "single_media",
                    ep.published.unwrap_or(1),
                );
                insert_pinned(&mut local.items, ep_key, item, ep.published.unwrap_or(1));
            }
        }
        for fav in favs {
            let Ok(Some(ep)) = media_db::get_episode(&conn, &fav.id) else {
                continue;
            };
            let Some(ep_key) = map_episode_key(&ep) else {
                continue;
            };
            let show = shows_by_id.get(&ep.show_id);
            let origin = if ep.show_id == media_model::SINGLE_SHOW_ID {
                "single_media"
            } else {
                "bookmark"
            };
            let item = episode_to_synced_feed_item(&ep, show, origin, fav.at);
            insert_pinned(&mut local.items, ep_key, item, fav.at);
        }
        if let Ok(mut st) = conn.prepare("SELECT episode_id FROM transcripts") {
            if let Ok(rows) = st.query_map([], |r| r.get::<_, String>(0)) {
                ep_ids_with_tr = rows.flatten().collect();
            }
        }
    }

    // 2) Collect all RSS bookmarks, real web clips, X bookmarks + tombstones, and highlight parents
    let mut highlight_ep_ids: Vec<(String, i64)> = Vec::new();
    {
        let db = state.rss_db.lock();
        let mut feed_urls: HashMap<String, String> = HashMap::new();
        if let Ok(mut st) = db.conn().prepare("SELECT id, url FROM personal_feeds") {
            if let Ok(rows) =
                st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            {
                for (id, url) in rows.flatten() {
                    feed_urls.insert(id, url);
                }
            }
        }
        // Bookmarks (no cap)
        if let Ok(bms) = db.list_all_bookmarks_raw() {
            for (aid, saved_at, _) in bms {
                let Ok(Some(art)) = db.get_article(&aid) else {
                    continue;
                };
                let origin = if art.origin == crate::x_bookmarks::X_ORIGIN {
                    "x_bookmark"
                } else if is_web_clip_article(&art) {
                    "clip"
                } else {
                    "bookmark"
                };
                let key = if origin == "x_bookmark" {
                    art.id.clone()
                } else {
                    canonical_article_key(&art.link, &art.id)
                };
                let src_url = feed_urls
                    .get(&art.source_id)
                    .map(String::as_str)
                    .unwrap_or("");
                let item = article_to_synced_feed_item(art, src_url, origin, saved_at);
                insert_pinned(&mut local.items, key, item, saved_at);
            }
        }
        // Web clips (no cap)
        let clip_ids: Vec<String> = db
            .conn()
            .prepare("SELECT id FROM articles WHERE source_id = 'local:clips' OR origin = 'obsidian'")
            .ok()
            .and_then(|mut st| {
                st.query_map([], |r| r.get::<_, String>(0))
                    .ok()
                    .map(|rows| rows.flatten().collect())
            })
            .unwrap_or_default();
        for cid in clip_ids {
            let Ok(Some(art)) = db.get_article(&cid) else {
                continue;
            };
            let key = canonical_article_key(&art.link, &art.id);
            let hlc_ms = art.published_ts.max(1);
            let item = article_to_synced_feed_item(art, "", "clip", hlc_ms);
            insert_pinned(&mut local.items, key, item, hlc_ms);
        }
        // X bookmarks (no cap)
        let x_ids: Vec<String> = db
            .conn()
            .prepare("SELECT id FROM articles WHERE origin = 'x_bookmark'")
            .ok()
            .and_then(|mut st| {
                st.query_map([], |r| r.get::<_, String>(0))
                    .ok()
                    .map(|rows| rows.flatten().collect())
            })
            .unwrap_or_default();
        for xid in x_ids {
            let Ok(Some(art)) = db.get_article(&xid) else {
                continue;
            };
            let key = art.id.clone();
            let hlc_ms = art.published_ts.max(1);
            let item = article_to_synced_feed_item(art, "", "x_bookmark", hlc_ms);
            insert_pinned(&mut local.items, key, item, hlc_ms);
        }
        // X bookmark tombstones (no cap)
        if let Ok(mut st) = db
            .conn()
            .prepare("SELECT tweet_id, title_preview, url, deleted_at FROM x_bookmark_tombstones")
        {
            if let Ok(rows) = st.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            }) {
                for (tid, title_preview, url, deleted_at) in rows.flatten() {
                    let aid = crate::x_bookmarks::article_id_for_tweet(&tid);
                    let dh = Hlc::from_legacy_ms(deleted_at.max(1));
                    local
                        .items
                        .entry(aid.clone())
                        .and_modify(|ex| {
                            if dh > ex.deleted_hlc {
                                ex.deleted_hlc = dh.clone();
                            }
                        })
                        .or_insert_with(|| SyncedPinnedItem {
                            key: aid.clone(),
                            item: SyncedFeedItem {
                                id: aid,
                                kind: "article".to_string(),
                                platform: "x".to_string(),
                                title: title_preview,
                                link: url,
                                origin: "x_bookmark".to_string(),
                                updated_hlc: dh.clone(),
                                ..Default::default()
                            },
                            pinned_hlc: Hlc::zero(),
                            deleted_hlc: dh,
                        });
                }
            }
        }
        // Highlight parents
        if let Ok(hls) = db.list_all_non_book_highlights() {
            for h in hls {
                match h.source_kind.as_str() {
                    "article" => {
                        if let Ok(Some(art)) = db.get_article(&h.source_id) {
                            let key = canonical_article_key(&art.link, &art.id);
                            if !local.items.contains_key(&key) {
                                let src_url = feed_urls
                                    .get(&art.source_id)
                                    .map(String::as_str)
                                    .unwrap_or("");
                                let item = article_to_synced_feed_item(
                                    art,
                                    src_url,
                                    "highlight_parent",
                                    h.created_at,
                                );
                                insert_pinned(&mut local.items, key, item, h.created_at);
                            }
                        }
                    }
                    "podcast" | "video" | "media" => {
                        highlight_ep_ids.push((h.source_id, h.created_at));
                    }
                    _ => {}
                }
            }
        }
    }

    // Add missing highlight & transcript parent episodes
    {
        let conn = state.subcast.db.lock();
        for (ep_id, h_ts) in highlight_ep_ids {
            if let Ok(Some(ep)) = media_db::get_episode(&conn, &ep_id) {
                if let Some(ep_key) = map_episode_key(&ep) {
                    if !local.items.contains_key(&ep_key) {
                        let show = shows_by_id.get(&ep.show_id);
                        let item =
                            episode_to_synced_feed_item(&ep, show, "highlight_parent", h_ts);
                        insert_pinned(&mut local.items, ep_key, item, h_ts);
                    }
                }
            }
        }
        for ep_id in ep_ids_with_tr {
            if let Ok(Some(ep)) = media_db::get_episode(&conn, &ep_id) {
                if let Some(ep_key) = map_episode_key(&ep) {
                    if !local.items.contains_key(&ep_key) {
                        let show = shows_by_id.get(&ep.show_id);
                        let ts_ms = ep.published.unwrap_or(1);
                        let item =
                            episode_to_synced_feed_item(&ep, show, "highlight_parent", ts_ms);
                        insert_pinned(&mut local.items, ep_key, item, ts_ms);
                    }
                }
            }
        }
    }

    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_PINNED_ITEMS, peer_marks, force_scan) {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<PinnedItemsDomain>(
            client,
            pid,
            manifest,
            DOMAIN_PINNED_ITEMS,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        merged = merge_pinned_items(&merged, &remote);
        got_remote = true;
    }

    if got_remote {
        let mut applied = 0usize;
        let mut x_applied = 0usize;
        let mut ensure_single_show = false;
        let mut ep_upserts: Vec<media_model::Episode> = Vec::new();
        let mut art_upserts: Vec<RssArticle> = Vec::new();
        let mut x_meta_upserts: Vec<(String, String, String, String, i64)> = Vec::new();
        let mut x_deletes: Vec<(String, String, String, i64)> = Vec::new();

        let local_x_tombstones: HashMap<String, i64> = {
            let db = state.rss_db.lock();
            db.conn()
                .prepare("SELECT tweet_id, deleted_at FROM x_bookmark_tombstones")
                .ok()
                .and_then(|mut st| {
                    st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                        .ok()
                        .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default()
        };

        for (key, pi) in &merged.items {
            if local.items.get(key) == Some(pi) {
                continue;
            }
            let is_deleted = !pi.deleted_hlc.is_zero() && pi.deleted_hlc >= pi.pinned_hlc;
            let item = &pi.item;
            let is_episode = matches!(item.kind.as_str(), "video" | "podcast")
                || item.origin == "single_media"
                || !item.ep_key.is_empty();

            if is_episode {
                if is_deleted {
                    continue;
                }
                let aliases = episode_key_aliases(
                    opt_nonempty_owned(&item.media_url).as_deref(),
                    opt_nonempty_owned(&item.link).as_deref(),
                    opt_nonempty_owned(&item.podcast_guid).as_deref(),
                    opt_nonempty_owned(&item.video_id).as_deref(),
                    None,
                );
                let already_local = (!item.ep_key.is_empty()
                    && known_ep_aliases.contains(&item.ep_key))
                    || known_ep_aliases.contains(key)
                    || aliases.iter().any(|a| known_ep_aliases.contains(a));
                if already_local {
                    continue;
                }
                let show_id = shows_by_feed_key
                    .get(&item.source_key)
                    .cloned()
                    .unwrap_or_else(|| {
                        ensure_single_show = true;
                        media_model::SINGLE_SHOW_ID.to_string()
                    });
                let primary_key = if !item.ep_key.is_empty() {
                    item.ep_key.clone()
                } else {
                    key.clone()
                };
                let ep_id = {
                    let conn = state.subcast.db.lock();
                    if !item.id.trim().is_empty()
                        && !media_db::episode_exists(&conn, &item.id).unwrap_or(true)
                    {
                        item.id.clone()
                    } else {
                        format!("sync_{}", &sha1_hex(primary_key.as_bytes())[..16])
                    }
                };
                let origin = if show_id == media_model::SINGLE_SHOW_ID {
                    media_model::ORIGIN_LINK.to_string()
                } else {
                    media_model::ORIGIN_SUBSCRIBED.to_string()
                };
                let guid = if !item.podcast_guid.is_empty() {
                    item.podcast_guid.clone()
                } else if !item.video_id.is_empty() {
                    format!("vid:{}", item.video_id)
                } else {
                    primary_key.clone()
                };
                known_ep_aliases.insert(primary_key);
                for a in aliases {
                    known_ep_aliases.insert(a);
                }
                ep_upserts.push(media_model::Episode {
                    id: ep_id,
                    show_id,
                    guid,
                    title: item.title.clone(),
                    published: (item.published_at > 0).then_some(item.published_at),
                    duration: (item.duration_sec > 0.0).then_some(item.duration_sec),
                    audio_url: opt_nonempty_owned(&item.media_url),
                    video_id: opt_nonempty_owned(&item.video_id),
                    link: opt_nonempty_owned(&item.link),
                    cover: opt_nonempty_owned(&item.cover_url),
                    notes: opt_nonempty_owned(&item.summary),
                    transcript_url: None,
                    transcript_type: None,
                    progress: 0.0,
                    has_transcript: false,
                    show_title: opt_nonempty_owned(&item.source_name),
                    deep: false,
                    watched_override: None,
                    origin,
                    platform: opt_nonempty_owned(&item.platform),
                    content_hash: None,
                });
                continue;
            }

            if item.origin == "x_bookmark" {
                let Some(tid) = extract_tweet_id_from_pinned(pi) else {
                    continue;
                };
                let aid = crate::x_bookmarks::article_id_for_tweet(&tid);
                if is_deleted {
                    let local_dts = local_x_tombstones.get(&tid).copied().unwrap_or(0);
                    if pi.deleted_hlc.as_ms() > local_dts {
                        x_deletes.push((
                            tid,
                            item.title.clone(),
                            item.link.clone(),
                            pi.deleted_hlc.as_ms(),
                        ));
                    }
                    continue;
                }
                if local_x_tombstones
                    .get(&tid)
                    .copied()
                    .is_some_and(|dts| dts >= pi.pinned_hlc.as_ms())
                {
                    continue;
                }
                let exists = state.rss_db.lock().get_article(&aid).ok().flatten().is_some();
                if !exists {
                    let source_id = if item.source_id.starts_with("x:") {
                        item.source_id.clone()
                    } else {
                        "x:synced".to_string()
                    };
                    art_upserts.push(RssArticle {
                        id: aid.clone(),
                        source_id,
                        source_name: if item.source_name.is_empty() {
                            item.author.clone()
                        } else {
                            item.source_name.clone()
                        },
                        origin: crate::x_bookmarks::X_ORIGIN.to_string(),
                        title: item.title.clone(),
                        title_zh: opt_nonempty_owned(&item.title_zh),
                        summary: item.summary.clone(),
                        link: item.link.clone(),
                        image: opt_nonempty_owned(&item.cover_url),
                        audio_url: None,
                        video_url: item
                            .embedded_video
                            .as_ref()
                            .and_then(|v| opt_nonempty_owned(&v.url)),
                        published: None,
                        published_ts: item.published_at,
                        content_html: opt_nonempty_owned(&item.content_html),
                        rewrite_title: None,
                        rewrite_body: opt_nonempty_owned(&item.rewrite_md),
                        translation_md: opt_nonempty_owned(&item.translation_md),
                        is_read: false,
                        is_bookmarked: false,
                        has_rewrite: !item.rewrite_md.is_empty(),
                        has_translation: !item.translation_md.is_empty(),
                        local_path: None,
                        labels: Vec::new(),
                        doc_note: None,
                        triage_status: String::new(),
                        reading_minutes: 1,
                        highlight_count: 0,
                        social_meta_json: None,
                    });
                    x_meta_upserts.push((
                        tid,
                        aid,
                        item.handle.clone(),
                        item.author.clone(),
                        pi.pinned_hlc.as_ms(),
                    ));
                }
                continue;
            }

            // Clips & bookmark/highlight_parent article stubs
            if is_deleted {
                continue;
            }
            let exists = {
                let db = state.rss_db.lock();
                db.get_article(&item.id).ok().flatten().is_some()
                    || db.resolve_article_id_by_key_or_url(key, &item.link).is_some()
            };
            if exists {
                continue;
            }
            let is_clip = item.origin == "clip";
            let aid = if !item.id.trim().is_empty() {
                item.id.clone()
            } else if is_clip {
                format!("clip-{}", &sha256_hex(key.as_bytes())[..12])
            } else {
                format!("pin-{}", &sha256_hex(key.as_bytes())[..12])
            };
            let source_id = if is_clip {
                "local:clips".to_string()
            } else if !item.source_id.trim().is_empty() {
                item.source_id.clone()
            } else {
                "sync:pinned".to_string()
            };
            art_upserts.push(RssArticle {
                id: aid,
                source_id,
                source_name: if !item.source_name.is_empty() {
                    item.source_name.clone()
                } else if is_clip {
                    "剪藏".to_string()
                } else {
                    String::new()
                },
                origin: "personal".to_string(),
                title: item.title.clone(),
                title_zh: opt_nonempty_owned(&item.title_zh),
                summary: item.summary.clone(),
                link: item.link.clone(),
                image: opt_nonempty_owned(&item.cover_url),
                audio_url: None,
                video_url: item
                    .embedded_video
                    .as_ref()
                    .and_then(|v| opt_nonempty_owned(&v.url)),
                published: None,
                published_ts: item.published_at,
                content_html: opt_nonempty_owned(&item.content_html),
                rewrite_title: None,
                rewrite_body: opt_nonempty_owned(&item.rewrite_md),
                translation_md: opt_nonempty_owned(&item.translation_md),
                is_read: false,
                is_bookmarked: false,
                has_rewrite: !item.rewrite_md.is_empty(),
                has_translation: !item.translation_md.is_empty(),
                local_path: None,
                labels: Vec::new(),
                doc_note: None,
                triage_status: String::new(),
                reading_minutes: 1,
                highlight_count: 0,
                social_meta_json: None,
            });
        }

        if !ep_upserts.is_empty() {
            let mut conn = state.subcast.db.lock();
            if ensure_single_show {
                let _ = media_db::upsert_show(
                    &conn,
                    &media_model::Show {
                        id: media_model::SINGLE_SHOW_ID.to_string(),
                        kind: "single".to_string(),
                        title: "单集".to_string(),
                        feed_url: String::new(),
                        updated_at: now_ms() as i64,
                        ..Default::default()
                    },
                );
            }
            if media_db::upsert_episodes(&mut conn, &ep_upserts).is_ok() {
                applied += ep_upserts.len();
            }
        }
        if !art_upserts.is_empty() || !x_meta_upserts.is_empty() || !x_deletes.is_empty() {
            let mut db = state.rss_db.lock();
            if !art_upserts.is_empty() {
                applied += db.upsert_articles(&art_upserts).unwrap_or(0);
            }
            let sync_now = now_ms() as i64;
            for (tid, aid, handle, author, b_ts) in x_meta_upserts {
                let _ = db.conn().execute(
                    "INSERT OR IGNORE INTO x_bookmarks_meta(
                        tweet_id, article_id, author_handle, author_name, source_channel, bookmarked_at, synced_at
                     ) VALUES(?1, ?2, ?3, ?4, 'sync', ?5, ?6)",
                    rusqlite::params![tid, aid, handle, author, b_ts, sync_now],
                );
                x_applied += 1;
            }
            for (tid, title_preview, url, dts) in x_deletes {
                let aid = crate::x_bookmarks::article_id_for_tweet(&tid);
                let _ = db.conn().execute(
                    "INSERT INTO x_bookmark_tombstones(tweet_id, account_handle, author_handle, title_preview, url, deleted_at)
                     VALUES(?1, 'default', '', ?2, ?3, ?4)
                     ON CONFLICT(tweet_id) DO UPDATE SET deleted_at = MAX(deleted_at, excluded.deleted_at)",
                    rusqlite::params![tid, title_preview, url, dts],
                );
                let _ = db.delete_bookmark_raw(&aid);
                let _ = db.conn().execute(
                    "DELETE FROM x_bookmarks_meta WHERE tweet_id = ?1",
                    rusqlite::params![tid],
                );
                let _ = db.conn().execute(
                    "DELETE FROM articles WHERE id = ?1 AND origin = 'x_bookmark'",
                    rusqlite::params![aid],
                );
                x_applied += 1;
            }
        }
        report.reading_state_synced += applied;
        report.clips_synced += x_applied;
    }

    stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_PINNED_ITEMS),
        &merged,
        DOMAIN_PINNED_ITEMS,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )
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
    let local_clip_tombstones: HashMap<String, i64>;
    {
        let db = state.rss_db.lock();
        local_clip_tombstones = db.list_sync_tombstones("clip").into_iter().collect();
        let bookmark_ts: HashMap<String, i64> = db
            .list_all_bookmarks_raw()
            .unwrap_or_default()
            .into_iter()
            .map(|(aid, saved_at, _)| (aid, saved_at))
            .collect();
        let clip_ids: Vec<String> = db
            .conn()
            .prepare("SELECT id FROM articles WHERE source_id = 'local:clips' OR origin = 'obsidian'")
            .ok()
            .and_then(|mut st| {
                st.query_map([], |r| r.get::<_, String>(0))
                    .ok()
                    .map(|rows| rows.flatten().collect())
            })
            .unwrap_or_default();
        for aid in clip_ids {
            let Ok(Some(art)) = db.get_article(&aid) else {
                continue;
            };
            if !is_web_clip_article(&art) {
                continue;
            }
            let html = art.content_html.clone().unwrap_or_default();
            let md = art.rewrite_body.clone().unwrap_or_default();
            let translation_md = art.translation_md.clone().unwrap_or_default();
            if html.trim().is_empty() && md.trim().is_empty() && translation_md.trim().is_empty() {
                continue;
            }
            let key = canonical_article_key(&art.link, &art.id);
            let content_hash = sha256_hex(format!("{html}\n{md}\n{translation_md}").as_bytes());
            let bpath = clip_blob_path(&content_hash);
            let saved_at = bookmark_ts.get(&aid).copied().unwrap_or(0);
            let updated_hlc = Hlc::from_legacy_ms(saved_at.max(art.published_ts).max(1));
            let cref = SyncedClipRef {
                key: key.clone(),
                url: art.link.clone(),
                title: art.title.clone(),
                source_name: art.source_name.clone(),
                published_at: art.published_ts,
                content_hash: content_hash.clone(),
                blob_path: bpath,
                summary: art.summary.clone(),
                updated_hlc: updated_hlc.clone(),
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
                translation_md,
                origin: "clip".to_string(),
                cover_url: art.image.unwrap_or_default(),
                updated_hlc,
            };
            local_index.entries.insert(key, cref.clone());
            blobs_to_upload.push((cref, blob));
        }
        for (key, del_ts) in &local_clip_tombstones {
            let dh = Hlc::from_legacy_ms((*del_ts).max(1));
            local_index
                .entries
                .entry(key.clone())
                .and_modify(|e| {
                    if dh > e.deleted_hlc {
                        e.deleted_hlc = dh.clone();
                    }
                })
                .or_insert_with(|| SyncedClipRef {
                    key: key.clone(),
                    deleted_hlc: dh,
                    ..Default::default()
                });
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
                let local_dts = local_clip_tombstones.get(&r.key).copied().unwrap_or(0);
                if r.deleted_hlc.as_ms() > local_dts {
                    let db = state.rss_db.lock();
                    let _ = db.record_sync_tombstone("clip", &r.key, r.deleted_hlc.as_ms());
                    if let Some(aid) = db.resolve_article_id_by_key_or_url(&r.key, &r.url) {
                        if let Ok(Some(art)) = db.get_article(&aid) {
                            if is_web_clip_article(&art) {
                                let _ = db.delete_bookmark_raw(&aid);
                                let _ = db.conn().execute(
                                    "DELETE FROM articles WHERE id = ?1",
                                    rusqlite::params![aid],
                                );
                                pulled += 1;
                            }
                        }
                    }
                }
                continue;
            }
            if local_clip_tombstones
                .get(&r.key)
                .copied()
                .is_some_and(|dts| dts >= r.updated_hlc.as_ms())
            {
                continue;
            }
            let local_entry = local_index.entries.get(&r.key);
            let need_pull = match local_entry {
                None => true,
                Some(le) => r.updated_hlc > le.updated_hlc && r.content_hash != le.content_hash,
            };
            if !need_pull
                || !is_v2_blob_path(&r.blob_path)
                || !r.blob_path.starts_with("_sip/v2/blobs/clips/")
            {
                continue;
            }
            if let Some(blob) = fetch_gz_domain::<ClipBlob>(client, &r.blob_path).await? {
                let aid = format!("clip-{}", &sha256_hex(blob.key.as_bytes())[..12]);
                let has_rewrite = !blob.markdown.is_empty();
                let has_translation = !blob.translation_md.is_empty();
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
                    translation_md: if has_translation {
                        Some(blob.translation_md)
                    } else {
                        None
                    },
                    is_read: false,
                    is_bookmarked: false,
                    has_rewrite,
                    has_translation,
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
                pulled += 1;
            }
        }
        merged_index = merge_clips_index(&merged_index, &remote);
    }
    report.clips_synced += pulled;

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

// ── 7.5 Episode & Article AI Artifacts ───────────────────────────────────────

fn select_primary_chat_turns(chats: &BTreeMap<String, SyncedBookChat>) -> Option<(Vec<Value>, i64)> {
    let mut best: Option<&SyncedBookChat> = None;
    for ch in chats.values() {
        if !ch.deleted_hlc.is_zero() && ch.deleted_hlc >= ch.updated_hlc {
            continue;
        }
        if ch.turns.is_empty() {
            continue;
        }
        let replace = match best {
            None => true,
            Some(cur) => {
                (ch.id == "default" && cur.id != "default")
                    || (ch.id == cur.id && ch.updated_hlc > cur.updated_hlc)
                    || (cur.id != "default" && ch.updated_hlc > cur.updated_hlc)
            }
        };
        if replace {
            best = Some(ch);
        }
    }
    best.map(|ch| (ch.turns.clone(), ch.updated_hlc.as_ms().max(ch.updated_at).max(1)))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_episode_artifacts(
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
    let mut local_index = EpisodeArtifactsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        entries: BTreeMap::new(),
    };
    let mut local_blobs: HashMap<String, EpisodeArtifactBlob> = HashMap::new();
    let mut ep_id_by_key: HashMap<String, String> = HashMap::new();
    let mut ep_id_by_alias: HashMap<String, String> = HashMap::new();

    {
        let conn = state.subcast.db.lock();
        let mut ep_key_by_id: HashMap<String, String> = HashMap::new();
        for show_filter in [None, Some(media_model::SINGLE_SHOW_ID)] {
            for ep in media_db::list_episodes(&conn, show_filter, i64::MAX).unwrap_or_default() {
                if let Some(ek) = map_episode_key(&ep) {
                    for alias in map_episode_key_aliases(&ep) {
                        ep_id_by_alias.entry(alias).or_insert_with(|| ep.id.clone());
                    }
                    ep_id_by_key.entry(ek.clone()).or_insert_with(|| ep.id.clone());
                    ep_key_by_id.insert(ep.id, ek);
                }
            }
        }
        let mut rows: Vec<(String, String, String, i64)> = Vec::new();
        if let Ok(mut st) = conn.prepare(
            "SELECT b.episode_id, b.kind, b.data, COALESCE(s.updated_at, 1)
             FROM blobs b
             LEFT JOIN sync_blobs s ON s.episode_id = b.episode_id AND s.kind = b.kind
             WHERE b.kind IN ('summary', 'qiaomu-deep', 'deep-read', 'article', 'ai-chapters', 'notes-zh', 'chat')
               AND TRIM(b.data) != ''",
        ) {
            if let Ok(iter) = st.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            }) {
                rows = iter.flatten().collect();
            }
        }
        for (ep_id, kind, data, updated_at) in rows {
            if ep_id == "_app" || ep_id == "_sync" || ep_id == "learn" || ep_id == "stats" {
                continue;
            }
            let Some(ep_key) = ep_key_by_id.get(&ep_id).cloned() else {
                continue;
            };
            let hlc = Hlc::from_legacy_ms(updated_at.max(1));
            let blob = local_blobs
                .entry(ep_key.clone())
                .or_insert_with(|| EpisodeArtifactBlob {
                    version: PROTOCOL_VERSION,
                    ep_key: ep_key.clone(),
                    ..Default::default()
                });
            if hlc > blob.updated_hlc {
                blob.updated_hlc = hlc.clone();
            }
            match kind.as_str() {
                "summary" => {
                    if hlc >= blob.summary.hlc {
                        blob.summary = Lww::new(data, hlc);
                    }
                }
                "qiaomu-deep" | "deep-read" | "article" => {
                    if hlc > blob.deep_read.hlc
                        || (hlc == blob.deep_read.hlc && data.len() > blob.deep_read.value.len())
                    {
                        blob.deep_read = Lww::new(data, hlc);
                    }
                }
                "ai-chapters" => {
                    let val = serde_json::from_str::<Value>(&data)
                        .unwrap_or_else(|_| Value::String(data));
                    if hlc >= blob.chapters.hlc {
                        blob.chapters = Lww::new(val, hlc);
                    }
                }
                "notes-zh" => {
                    if hlc >= blob.notes_zh.hlc {
                        blob.notes_zh = Lww::new(data, hlc);
                    }
                }
                "chat" => {
                    if let Ok(Value::Array(turns)) = serde_json::from_str::<Value>(&data) {
                        if !turns.is_empty() {
                            blob.chats.insert(
                                "default".to_string(),
                                SyncedBookChat {
                                    id: "default".to_string(),
                                    title: String::new(),
                                    turns,
                                    updated_at: updated_at.max(1),
                                    updated_hlc: hlc,
                                    deleted_hlc: Hlc::zero(),
                                },
                            );
                        }
                    }
                }
                _ => {}
            }
        }
    }

    // Index local blobs in memory first — fetch & merge remote blobs BEFORE uploading to the
    // shared per-episode blob path so a partial local blob never clobbers a peer's richer blob.
    for (ep_key, blob) in &local_blobs {
        let ep_hash = sha256_hex(ep_key.as_bytes());
        let bpath = episode_artifact_blob_path(&ep_hash);
        let gz = encode_json_gz(blob)?;
        let bhash = sha256_hex(&gz);
        local_index.entries.insert(
            ep_key.clone(),
            SyncedEpisodeArtifactRef {
                ep_key: ep_key.clone(),
                blob_path: bpath,
                blob_hash: bhash,
                updated_hlc: blob.updated_hlc.clone(),
            },
        );
    }

    let mut merged_index = local_index.clone();
    let mut remote_refs: Vec<SyncedEpisodeArtifactRef> = Vec::new();
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(
            pid,
            manifest,
            DOMAIN_EPISODE_ARTIFACTS,
            peer_marks,
            force_scan,
        ) {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<EpisodeArtifactsDomain>(
            client,
            pid,
            manifest,
            DOMAIN_EPISODE_ARTIFACTS,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        remote_refs.extend(remote.entries.values().cloned());
        merged_index = merge_episode_artifacts_index(&merged_index, &remote);
    }

    let mut applied = 0usize;
    for rref in remote_refs {
        let local_ref = local_index.entries.get(&rref.ep_key);
        let need_pull = match local_ref {
            None => true,
            Some(lr) => rref.blob_hash != lr.blob_hash,
        };
        if !need_pull
            || !is_v2_blob_path(&rref.blob_path)
            || !rref
                .blob_path
                .starts_with("_sip/v2/blobs/episode_artifacts/")
        {
            continue;
        }
        let Some(rblob) = fetch_gz_domain::<EpisodeArtifactBlob>(client, &rref.blob_path).await?
        else {
            continue;
        };
        let lblob = local_blobs.get(&rref.ep_key).cloned();
        let merged_blob = match &lblob {
            Some(lb) => merge_episode_artifact_blob(lb, &rblob),
            None => rblob,
        };
        if let Some(ep_id) = ep_id_by_key
            .get(&rref.ep_key)
            .or_else(|| ep_id_by_alias.get(&rref.ep_key))
        {
            let conn = state.subcast.db.lock();
            let mut changed = false;
            if !merged_blob.summary.value.trim().is_empty()
                && lblob.as_ref().is_none_or(|lb| lb.summary != merged_blob.summary)
            {
                let _ = media_db::apply_sync_blob_raw(
                    &conn,
                    ep_id,
                    "summary",
                    &merged_blob.summary.value,
                    merged_blob.summary.hlc.as_ms().max(1),
                );
                changed = true;
            }
            if !merged_blob.deep_read.value.trim().is_empty()
                && lblob.as_ref().is_none_or(|lb| lb.deep_read != merged_blob.deep_read)
            {
                let _ = media_db::apply_sync_blob_raw(
                    &conn,
                    ep_id,
                    "deep-read",
                    &merged_blob.deep_read.value,
                    merged_blob.deep_read.hlc.as_ms().max(1),
                );
                changed = true;
            }
            if !merged_blob.chapters.value.is_null()
                && lblob.as_ref().is_none_or(|lb| lb.chapters != merged_blob.chapters)
            {
                let raw = match &merged_blob.chapters.value {
                    Value::String(s) => s.clone(),
                    other => serde_json::to_string(other).unwrap_or_default(),
                };
                if !raw.trim().is_empty() {
                    let _ = media_db::apply_sync_blob_raw(
                        &conn,
                        ep_id,
                        "ai-chapters",
                        &raw,
                        merged_blob.chapters.hlc.as_ms().max(1),
                    );
                    changed = true;
                }
            }
            if !merged_blob.notes_zh.value.trim().is_empty()
                && lblob.as_ref().is_none_or(|lb| lb.notes_zh != merged_blob.notes_zh)
            {
                let _ = media_db::apply_sync_blob_raw(
                    &conn,
                    ep_id,
                    "notes-zh",
                    &merged_blob.notes_zh.value,
                    merged_blob.notes_zh.hlc.as_ms().max(1),
                );
                changed = true;
            }
            if lblob.as_ref().is_none_or(|lb| lb.chats != merged_blob.chats) {
                if let Some((turns, c_ts)) = select_primary_chat_turns(&merged_blob.chats) {
                    if let Ok(raw) = serde_json::to_string(&turns) {
                        let _ = media_db::apply_sync_blob_raw(&conn, ep_id, "chat", &raw, c_ts);
                        changed = true;
                    }
                }
            }
            if changed {
                applied += 1;
            }
        }
        local_blobs.insert(rref.ep_key.clone(), merged_blob);
    }
    report.transcripts_synced += applied;

    let mut uploaded_blob = false;
    for (ep_key, blob) in &local_blobs {
        let ep_hash = sha256_hex(ep_key.as_bytes());
        let bpath = episode_artifact_blob_path(&ep_hash);
        let gz = encode_json_gz(blob)?;
        let bhash = sha256_hex(&gz);
        merged_index.entries.insert(
            ep_key.clone(),
            SyncedEpisodeArtifactRef {
                ep_key: ep_key.clone(),
                blob_path: bpath.clone(),
                blob_hash: bhash.clone(),
                updated_hlc: blob.updated_hlc.clone(),
            },
        );
        let cache_key = format!("ep_art_blob:{ep_key}");
        if own_hashes.get(&cache_key).map(String::as_str) != Some(bhash.as_str()) {
            client.put_bytes(&bpath, gz, "application/gzip").await?;
            own_hashes.insert(cache_key, bhash);
            uploaded_blob = true;
        }
    }

    let pushed_idx = stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_EPISODE_ARTIFACTS),
        &merged_index,
        DOMAIN_EPISODE_ARTIFACTS,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )?;
    Ok(uploaded_blob || pushed_idx)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_article_artifacts(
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
    ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let now_i64 = ts as i64;
    let mut local_index = ArticleArtifactsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        entries: BTreeMap::new(),
    };
    let mut local_blobs: HashMap<String, ArticleArtifactBlob> = HashMap::new();
    let mut art_id_by_key: HashMap<String, String> = HashMap::new();

    {
        let db = state.rss_db.lock();
        let resolve_key_and_url = |aid: &str| -> Option<(String, String)> {
            let art = db.get_article(aid).ok().flatten()?;
            let key = canonical_article_key(&art.link, &art.id);
            Some((key, art.link))
        };

        // 1) translation_md
        let tr_rows: Vec<(String, String, String, i64)> = db
            .conn()
            .prepare(
                "SELECT id, link, translation_md, COALESCE(published_ts, 0)
                 FROM articles
                 WHERE TRIM(COALESCE(translation_md, '')) != ''",
            )
            .ok()
            .and_then(|mut st| {
                st.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                    ))
                })
                .ok()
                .map(|rows| rows.flatten().collect())
            })
            .unwrap_or_default();
        for (aid, link, translation_md, pub_ts) in tr_rows {
            let key = canonical_article_key(&link, &aid);
            art_id_by_key.entry(key.clone()).or_insert_with(|| aid.clone());
            let hash_k = format!("art_tr_hash:{aid}");
            let ts_k = format!("art_tr_ts:{aid}");
            let val_hash = sha256_hex(translation_md.as_bytes());
            let uts = if own_hashes.get(&hash_k).map(String::as_str) == Some(val_hash.as_str()) {
                own_hashes
                    .get(&ts_k)
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or_else(|| pub_ts.max(1))
            } else {
                own_hashes.insert(hash_k, val_hash);
                let stamp = now_i64.max(pub_ts).max(1);
                own_hashes.insert(ts_k, stamp.to_string());
                stamp
            };
            let hlc = Hlc::from_legacy_ms(uts);
            let blob = local_blobs
                .entry(key.clone())
                .or_insert_with(|| ArticleArtifactBlob {
                    version: PROTOCOL_VERSION,
                    key: key.clone(),
                    url: link.clone(),
                    ..Default::default()
                });
            blob.translation_md = Lww::new(translation_md, hlc.clone());
            if hlc > blob.updated_hlc {
                blob.updated_hlc = hlc;
            }
        }

        // 2) article_meta (doc_note, labels, triage_status)
        if let Ok(metas) = db.list_all_article_meta_raw() {
            for m in metas {
                let Some((key, url)) = resolve_key_and_url(&m.article_id) else {
                    continue;
                };
                art_id_by_key
                    .entry(key.clone())
                    .or_insert_with(|| m.article_id.clone());
                let hlc = Hlc::from_legacy_ms(m.updated_at.max(1));
                let blob = local_blobs
                    .entry(key.clone())
                    .or_insert_with(|| ArticleArtifactBlob {
                        version: PROTOCOL_VERSION,
                        key: key.clone(),
                        url,
                        ..Default::default()
                    });
                if !m.doc_note.trim().is_empty() {
                    blob.doc_note = Lww::new(m.doc_note, hlc.clone());
                }
                if !m.labels.is_empty() {
                    blob.labels = Lww::new(m.labels, hlc.clone());
                }
                if !m.triage_status.trim().is_empty() {
                    blob.triage_status = Lww::new(m.triage_status, hlc.clone());
                }
                if hlc > blob.updated_hlc {
                    blob.updated_hlc = hlc;
                }
            }
        }

        // 3) article_chat:<id>
        let chat_rows: Vec<(String, String)> = db
            .conn()
            .prepare(
                "SELECT key, value FROM kv_settings
                 WHERE key LIKE 'article_chat:%' AND TRIM(value) != '' AND TRIM(value) != '[]'",
            )
            .ok()
            .and_then(|mut st| {
                st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .ok()
                    .map(|rows| rows.flatten().collect())
            })
            .unwrap_or_default();
        for (kv_key, raw) in chat_rows {
            let Some(aid) = kv_key.strip_prefix("article_chat:") else {
                continue;
            };
            let Ok(Value::Array(turns)) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            if turns.is_empty() {
                continue;
            }
            let Some((key, url)) = resolve_key_and_url(aid) else {
                continue;
            };
            art_id_by_key
                .entry(key.clone())
                .or_insert_with(|| aid.to_string());
            let hash_k = format!("art_chat_hash:{aid}");
            let ts_k = format!("art_chat_ts:{aid}");
            let val_hash = sha256_hex(raw.as_bytes());
            let uts = if own_hashes.get(&hash_k).map(String::as_str) == Some(val_hash.as_str()) {
                own_hashes
                    .get(&ts_k)
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(1)
            } else {
                own_hashes.insert(hash_k, val_hash);
                let stamp = now_i64.max(1);
                own_hashes.insert(ts_k, stamp.to_string());
                stamp
            };
            let hlc = Hlc::from_legacy_ms(uts);
            let blob = local_blobs
                .entry(key.clone())
                .or_insert_with(|| ArticleArtifactBlob {
                    version: PROTOCOL_VERSION,
                    key: key.clone(),
                    url,
                    ..Default::default()
                });
            blob.chats.insert(
                "default".to_string(),
                SyncedBookChat {
                    id: "default".to_string(),
                    title: String::new(),
                    turns,
                    updated_at: uts,
                    updated_hlc: hlc.clone(),
                    deleted_hlc: Hlc::zero(),
                },
            );
            if hlc > blob.updated_hlc {
                blob.updated_hlc = hlc;
            }
        }
    }

    // Index local blobs in memory first — fetch & merge remote blobs BEFORE uploading to the
    // shared per-article blob path so a partial local blob never clobbers a peer's richer blob.
    for (key, blob) in &local_blobs {
        let key_hash = sha256_hex(key.as_bytes());
        let bpath = article_artifact_blob_path(&key_hash);
        let gz = encode_json_gz(blob)?;
        let bhash = sha256_hex(&gz);
        local_index.entries.insert(
            key.clone(),
            SyncedArticleArtifactRef {
                key: key.clone(),
                url: blob.url.clone(),
                blob_path: bpath,
                blob_hash: bhash,
                updated_hlc: blob.updated_hlc.clone(),
            },
        );
    }

    let mut merged_index = local_index.clone();
    let mut remote_refs: Vec<SyncedArticleArtifactRef> = Vec::new();
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(
            pid,
            manifest,
            DOMAIN_ARTICLE_ARTIFACTS,
            peer_marks,
            force_scan,
        ) {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<ArticleArtifactsDomain>(
            client,
            pid,
            manifest,
            DOMAIN_ARTICLE_ARTIFACTS,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        remote_refs.extend(remote.entries.values().cloned());
        merged_index = merge_article_artifacts_index(&merged_index, &remote);
    }

    let mut applied = 0usize;
    for rref in remote_refs {
        let local_ref = local_index.entries.get(&rref.key);
        let need_pull = match local_ref {
            None => true,
            Some(lr) => rref.blob_hash != lr.blob_hash,
        };
        if !need_pull
            || !is_v2_blob_path(&rref.blob_path)
            || !rref
                .blob_path
                .starts_with("_sip/v2/blobs/article_artifacts/")
        {
            continue;
        }
        let Some(rblob) = fetch_gz_domain::<ArticleArtifactBlob>(client, &rref.blob_path).await?
        else {
            continue;
        };
        let lblob = local_blobs.get(&rref.key).cloned();
        let merged_blob = match &lblob {
            Some(lb) => merge_article_artifact_blob(lb, &rblob),
            None => rblob,
        };
        {
            let db = state.rss_db.lock();
            if let Some(aid) = art_id_by_key
                .get(&rref.key)
                .cloned()
                .or_else(|| db.resolve_article_id_by_key_or_url(&rref.key, &rref.url))
            {
                let mut changed = false;
                if !merged_blob.translation_md.value.trim().is_empty()
                    && lblob.as_ref().is_none_or(|lb| lb.translation_md != merged_blob.translation_md)
                {
                    let _ = db.update_article_versions(
                        &aid,
                        None,
                        None,
                        None,
                        Some(&merged_blob.translation_md.value),
                    );
                    own_hashes.insert(
                        format!("art_tr_hash:{aid}"),
                        sha256_hex(merged_blob.translation_md.value.as_bytes()),
                    );
                    own_hashes.insert(
                        format!("art_tr_ts:{aid}"),
                        merged_blob.translation_md.hlc.as_ms().max(1).to_string(),
                    );
                    changed = true;
                }
                let meta_changed = lblob.as_ref().is_none_or(|lb| {
                    lb.doc_note != merged_blob.doc_note
                        || lb.labels != merged_blob.labels
                        || lb.triage_status != merged_blob.triage_status
                });
                if meta_changed
                    && (!merged_blob.doc_note.value.trim().is_empty()
                        || !merged_blob.labels.value.is_empty()
                        || !merged_blob.triage_status.value.trim().is_empty())
                {
                    let m_ts = merged_blob
                        .doc_note
                        .hlc
                        .as_ms()
                        .max(merged_blob.labels.hlc.as_ms())
                        .max(merged_blob.triage_status.hlc.as_ms())
                        .max(1);
                    let _ = db.upsert_article_meta_raw(&crate::rss_db::SyncedArticleMeta {
                        article_id: aid.clone(),
                        labels: merged_blob.labels.value.clone(),
                        doc_note: merged_blob.doc_note.value.clone(),
                        triage_status: merged_blob.triage_status.value.clone(),
                        updated_at: m_ts,
                    });
                    changed = true;
                }
                if lblob.as_ref().is_none_or(|lb| lb.chats != merged_blob.chats) {
                    if let Some((turns, c_ts)) = select_primary_chat_turns(&merged_blob.chats) {
                        if let Ok(raw) = serde_json::to_string(&turns) {
                            let _ = db.save_article_chat(&aid, &turns);
                            own_hashes.insert(
                                format!("art_chat_hash:{aid}"),
                                sha256_hex(raw.as_bytes()),
                            );
                            own_hashes.insert(format!("art_chat_ts:{aid}"), c_ts.to_string());
                            changed = true;
                        }
                    }
                }
                if changed {
                    applied += 1;
                }
            }
        }
        local_blobs.insert(rref.key.clone(), merged_blob);
    }
    report.reading_state_synced += applied;

    let mut uploaded_blob = false;
    for (key, blob) in &local_blobs {
        let key_hash = sha256_hex(key.as_bytes());
        let bpath = article_artifact_blob_path(&key_hash);
        let gz = encode_json_gz(blob)?;
        let bhash = sha256_hex(&gz);
        merged_index.entries.insert(
            key.clone(),
            SyncedArticleArtifactRef {
                key: key.clone(),
                url: blob.url.clone(),
                blob_path: bpath.clone(),
                blob_hash: bhash.clone(),
                updated_hlc: blob.updated_hlc.clone(),
            },
        );
        let cache_key = format!("art_art_blob:{key}");
        if own_hashes.get(&cache_key).map(String::as_str) != Some(bhash.as_str()) {
            client.put_bytes(&bpath, gz, "application/gzip").await?;
            own_hashes.insert(cache_key, bhash);
            uploaded_blob = true;
        }
    }

    let pushed_idx = stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_ARTICLE_ARTIFACTS),
        &merged_index,
        DOMAIN_ARTICLE_ARTIFACTS,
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
            let hlc_ms = art.published_ts.max(1);
            let item = article_to_synced_feed_item(art, &source_url, "feed", hlc_ms);
            domain.items.insert(item.id.clone(), item);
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
                let eps = media_db::list_episodes(&conn, Some(&show.id), 15).unwrap_or_default();
                for ep in eps {
                    if media_count >= 200 {
                        break;
                    }
                    let pub_ms = ep.published.unwrap_or(0);
                    let item = episode_to_synced_feed_item(&ep, Some(&show), "feed", pub_ms.max(1));
                    domain.items.insert(item.id.clone(), item);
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
