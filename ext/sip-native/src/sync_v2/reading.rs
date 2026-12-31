//! [INPUT]: 只合并摘要匹配的设备副本。上层提供本机数据库与同步传输层。协议来自 sip-sync-core。
//! [OUTPUT]: 阅读进度、划线与生词。接收划线时保留本机的章节名、原文链接和外部编号。
//! [POS]: 播放进度需要额外授权。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;

// ── 3. Reading & Playback State ──────────────────────────────────────────────

fn collect_local_reading_state(state: &SipState, clock: &HlcClock) -> Result<ReadingStateDomain> {
    let min_ts = (now_ms() as i64).saturating_sub(180 * 24 * 60 * 60 * 1000);
    let mut articles = BTreeMap::new();
    {
        let db = state.rss_db.lock();
        if let Ok(reads) = db.list_all_read_state_recent(min_ts, 20_000) {
            for (aid, rts) in reads {
                articles.insert(
                    aid.clone(),
                    SyncedArticleState {
                        key: aid,
                        is_read: true,
                        read_hlc: Hlc::from_legacy_ms(rts),
                        ..Default::default()
                    },
                );
            }
        }
        if let Ok(bms) = db.list_all_bookmarks_raw() {
            for (aid, sts, _) in bms {
                let entry = articles
                    .entry(aid.clone())
                    .or_insert_with(|| SyncedArticleState {
                        key: aid,
                        ..Default::default()
                    });
                entry.is_saved = true;
                entry.saved_hlc = Hlc::from_legacy_ms(sts);
            }
        }
        for (aid, del_ts) in db.list_sync_tombstones("bookmark") {
            let entry = articles
                .entry(aid.clone())
                .or_insert_with(|| SyncedArticleState {
                    key: aid,
                    ..Default::default()
                });
            let dh = Hlc::from_legacy_ms(del_ts);
            if dh > entry.saved_hlc {
                entry.is_saved = false;
                entry.saved_hlc = dh;
            }
        }
        let ids: Vec<String> = articles.keys().cloned().collect();
        let links = db.get_article_links_map(&ids);
        for (aid, st) in articles.iter_mut() {
            if st.url.is_empty() {
                if let Some(link) = links.get(aid) {
                    st.url = link.clone();
                }
            }
        }
    }

    let mut episodes = BTreeMap::new();
    {
        let conn = state.subcast.db.lock();
        if let Ok(eps) = media_db::recent_episodes(&conn, 5000) {
            for ep in eps {
                if ep.progress <= 0.0 && ep.watched_override.is_none() {
                    continue;
                }
                if let Some(ep_key) = map_episode_key(&ep) {
                    episodes.insert(
                        ep_key.clone(),
                        SyncedEpisodeState {
                            ep_key,
                            progress_sec: ep.progress,
                            duration_sec: ep.duration.unwrap_or(0.0),
                            completed: ep.watched_override.as_deref() == Some("done"),
                            updated_hlc: Hlc::from_legacy_ms(ep.published.unwrap_or(1)),
                        },
                    );
                }
            }
        }
    }
    Ok(ReadingStateDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        articles,
        episodes,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_reading_state(
    state: &SipState,
    playback: bool,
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
    let local = collect_local_reading_state(state, clock)?;
    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_READING_STATE, peer_marks, force_scan) {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<ReadingStateDomain>(
            client,
            pid,
            manifest,
            DOMAIN_READING_STATE,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        merged = merge_reading_state(&merged, &remote);
        got_remote = true;
    }
    // “已读与收藏”不授权同步播放历史。
    if !playback {
        merged.episodes.clear();
    }
    if got_remote {
        let mut applied = 0usize;
        let mut read_batch = Vec::new();
        {
            let db = state.rss_db.lock();
            for st in merged.articles.values() {
                let target_id = if local.articles.contains_key(&st.key) {
                    st.key.clone()
                } else {
                    db.resolve_article_id_by_key_or_url(&st.key, &st.url)
                        .unwrap_or_else(|| st.key.clone())
                };
                if st.is_read && st.read_hlc.as_ms() > 0 {
                    read_batch.push((target_id.clone(), st.read_hlc.as_ms()));
                }
                let prev = local
                    .articles
                    .get(&target_id)
                    .or_else(|| local.articles.get(&st.key));
                if st.saved_hlc > prev.map(|p| p.saved_hlc.clone()).unwrap_or_default() {
                    if st.is_saved {
                        let _ = db.upsert_bookmark_raw(&target_id, st.saved_hlc.as_ms(), None);
                    } else {
                        let _ = db.delete_bookmark_raw(&target_id);
                    }
                    applied += 1;
                }
            }
            if !read_batch.is_empty() {
                applied += db.upsert_read_state_batch(&read_batch).unwrap_or(0);
            }
        }
        {
            let conn = state.subcast.db.lock();
            if let Ok(eps) = media_db::recent_episodes(&conn, 5000) {
                for ep in eps {
                    let Some(ek) = map_episode_key(&ep) else {
                        continue;
                    };
                    let Some(rem) = merged.episodes.get(&ek) else {
                        continue;
                    };
                    if rem.progress_sec > ep.progress + 1.0 {
                        let _ = media_db::set_progress(&conn, &ep.id, rem.progress_sec);
                        applied += 1;
                    }
                    if rem.completed && ep.watched_override.as_deref() != Some("done") {
                        let _ = media_db::set_watched(&conn, &ep.id, Some("done"));
                        applied += 1;
                    }
                }
            }
        }
        report.reading_state_synced = applied;
    }
    stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_READING_STATE),
        &merged,
        DOMAIN_READING_STATE,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )
}

// ── 4. Highlights ────────────────────────────────────────────────────────────

pub(super) fn highlight_item_to_synced(h: &HighlightItem, target_key: &str) -> SyncedHighlight {
    let base_hlc = Hlc::from_legacy_ms(h.created_at);
    let color_hlc = Hlc::from_legacy_ms(h.color_updated_at.max(h.created_at));
    let range_hlc = Hlc::from_legacy_ms(h.range_updated_at.max(h.created_at));
    SyncedHighlight {
        id: h.id.clone(),
        kind: h.source_kind.clone(),
        target_key: if target_key.is_empty() {
            h.source_id.clone()
        } else {
            target_key.to_string()
        },
        source_title: h.source_title.clone(),
        source_author: h.source_author.clone(),
        quote_orig: h.quote_orig.clone(),
        quote_zh: h.quote_zh.clone(),
        note: h.note.clone(),
        note_hlc: base_hlc.clone(),
        color: h.color.clone(),
        color_hlc,
        style: String::new(),
        style_hlc: base_hlc.clone(),
        tags: h.tags.clone(),
        tags_hlc: base_hlc.clone(),
        cue_start_sec: h.timestamp_sec,
        cue_end_sec: None,
        anchor: parse_anchor_json(&h.anchor_json),
        range_hlc,
        created_at: h.created_at,
        updated_hlc: base_hlc,
        deleted_hlc: Hlc::zero(),
    }
}

pub(super) fn synced_to_highlight_item(h: &SyncedHighlight, kind_override: &str, source_id_override: &str) -> HighlightItem {
    let anchor_json = h
        .anchor
        .as_ref()
        .and_then(|a| serde_json::to_string(a).ok())
        .unwrap_or_default();
    HighlightItem {
        id: h.id.clone(),
        source_kind: if kind_override.is_empty() {
            h.kind.clone()
        } else {
            kind_override.to_string()
        },
        source_id: if source_id_override.is_empty() {
            h.target_key.clone()
        } else {
            source_id_override.to_string()
        },
        source_title: h.source_title.clone(),
        source_author: h.source_author.clone(),
        source_url: String::new(),
        quote_orig: h.quote_orig.clone(),
        quote_zh: h.quote_zh.clone(),
        note: h.note.clone(),
        time_label: h
            .cue_start_sec
            .map(|s| format!("{}:{:02}", (s as i64) / 60, (s as i64) % 60))
            .unwrap_or_default(),
        timestamp_sec: h.cue_start_sec,
        created_at: h.created_at,
        color: h.color.clone(),
        tags: h.tags.clone(),
        anchor_json,
        position_order: 0.0,
        external_id: String::new(),
        color_updated_at: h.color_hlc.as_ms(),
        range_updated_at: h.range_hlc.as_ms(),
    }
}

/// 传输格式不含章节名、原文链接和外部编号。本机已有这条划线时保留这些字段。
pub(super) fn save_synced_highlight(db: &RssDb, h: &SyncedHighlight, kind: &str, source_id: &str) -> Result<()> {
    let mut item = synced_to_highlight_item(h, kind, source_id);
    if let Some(old) = db.get_highlight(&h.id)? {
        if h.range_hlc.as_ms() <= old.range_updated_at && !old.quote_orig.is_empty() {
            item.quote_orig = old.quote_orig;
            item.quote_zh = old.quote_zh;
            item.anchor_json = old.anchor_json;
            item.position_order = old.position_order;
            item.range_updated_at = old.range_updated_at;
        } else if parse_anchor_json(&old.anchor_json) == h.anchor {
            item.anchor_json = old.anchor_json;
            item.position_order = old.position_order;
        }
        if !old.time_label.is_empty() {
            item.time_label = old.time_label;
        }
        item.source_url = old.source_url;
        if item.source_kind == "book" && h.range_hlc.as_ms() > old.range_updated_at {
            if let Some(anchor) = h.anchor.as_ref() {
                if anchor.fraction > 0.0 {
                    item.position_order = anchor.fraction;
                }
                if let Some(cfi) = anchor.local_cfi.as_deref().filter(|s| !s.is_empty()) {
                    let base = item.source_url.split('?').next().unwrap_or(&item.source_url);
                    let base = if base.is_empty() {
                        format!("sip://book/{}", urlencoding::encode(&item.source_id))
                    } else {
                        base.to_string()
                    };
                    let mut params = Vec::new();
                    if let Some(qs) = item.source_url.split_once('?').map(|(_, q)| q) {
                        for kv in qs.split('&') {
                            if !kv.is_empty() && !kv.starts_with("cfi=") {
                                params.push(kv.to_string());
                            }
                        }
                    }
                    params.push(format!("cfi={}", urlencoding::encode(cfi)));
                    item.source_url = format!("{base}?{}", params.join("&"));
                }
            }
        }
        item.external_id = old.external_id;
    } else if item.source_kind == "book" {
        item.source_url = format!("sip://book/{}", urlencoding::encode(&item.source_id));
        item.position_order = h.anchor.as_ref().map_or(0.0, |a| a.fraction);
    }
    db.insert_highlight(&item)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_highlights(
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
    let mut local = HighlightsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        items: BTreeMap::new(),
    };
    {
        let db = state.rss_db.lock();
        if let Ok(list) = db.list_all_non_book_highlights() {
            for h in list {
                local
                    .items
                    .insert(h.id.clone(), highlight_item_to_synced(&h, &h.source_id));
            }
        }
        for (id, del_ts) in db.list_sync_tombstones("highlight") {
            local
                .items
                .entry(id.clone())
                .and_modify(|h| h.deleted_hlc = Hlc::from_legacy_ms(del_ts))
                .or_insert_with(|| SyncedHighlight {
                    id,
                    deleted_hlc: Hlc::from_legacy_ms(del_ts),
                    ..Default::default()
                });
        }
    }

    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_HIGHLIGHTS, peer_marks, force_scan) {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<HighlightsDomain>(
            client,
            pid,
            manifest,
            DOMAIN_HIGHLIGHTS,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        merged = merge_highlights(&merged, &remote);
        got_remote = true;
    }
    if got_remote {
        let mut applied = 0usize;
        let db = state.rss_db.lock();
        for h in merged.items.values() {
            if !h.deleted_hlc.is_zero() && h.deleted_hlc >= h.updated_hlc {
                let _ = db.record_sync_tombstone("highlight", &h.id, h.deleted_hlc.as_ms());
                let _ = db.delete_highlight_raw(&h.id);
                applied += 1;
                continue;
            }
            if local.items.get(&h.id) != Some(h) && !h.quote_orig.is_empty() {
                let _ = save_synced_highlight(&db, h, "", "");
                applied += 1;
            }
        }
        report.highlights_synced = applied;
    }
    stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_HIGHLIGHTS),
        &merged,
        DOMAIN_HIGHLIGHTS,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )
}

// ── 5. Vocabulary ────────────────────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_vocab(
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
    let mut local = VocabDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        words: BTreeMap::new(),
        known_words: BTreeMap::new(),
    };
    {
        if let Ok(vbook) = vocab::load_book(&state.subcast) {
            for w in vbook.words.into_values() {
                let key = w.word.trim().to_ascii_lowercase();
                if key.is_empty() {
                    continue;
                }
                let fsrs_json = serde_json::to_value(&w).unwrap_or(Value::Null);
                let act = w.card.last_review.unwrap_or(w.contexts.first().map(|c| c.added).unwrap_or(0));
                local.words.insert(
                    key,
                    SyncedVocabWord {
                        word: w.word,
                        meaning: w.meaning,
                        context: w.contexts.first().map(|c| c.sentence.clone()).unwrap_or(w.sentence),
                        source_key: w.contexts.first().map(|c| c.episode_id.clone()).unwrap_or(w.episode_id),
                        source_title: w.contexts.first().and_then(|c| c.show_title.clone()).unwrap_or_default(),
                        reps: i64::from(w.card.reps),
                        last_review_at: w.card.last_review.unwrap_or(0),
                        fsrs_json,
                        updated_hlc: Hlc::from_legacy_ms(act),
                        deleted_hlc: Hlc::zero(),
                    },
                );
            }
        }
    }
    {
        let db = state.rss_db.lock();
        if let Ok(known) = db.list_all_known_words_raw() {
            for (lemma, cts) in known {
                local
                    .known_words
                    .insert(lemma.to_ascii_lowercase(), Lww::new(true, Hlc::from_legacy_ms(cts)));
            }
        }
    }

    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_VOCAB, peer_marks, force_scan) {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<VocabDomain>(
            client,
            pid,
            manifest,
            DOMAIN_VOCAB,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        merged = merge_vocab(&merged, &remote);
        got_remote = true;
    }
    if got_remote {
        let mut applied = 0usize;
        {
            let mut to_upsert: Vec<vocab::Word> = Vec::new();
            for (k, sw) in &merged.words {
                if !sw.deleted_hlc.is_zero() && sw.deleted_hlc >= sw.updated_hlc {
                    continue;
                }
                if local.words.get(k) != Some(sw) {
                    if let Ok(mut w) = serde_json::from_value::<vocab::Word>(sw.fsrs_json.clone()) {
                        if w.word.is_empty() {
                            w.word = sw.word.clone();
                        }
                        to_upsert.push(w);
                    }
                }
            }
            if !to_upsert.is_empty() {
                let count = to_upsert.len();
                let _ = vocab::mutate_book(&state.subcast, |book| {
                    for w in to_upsert {
                        book.words.insert(w.id.clone(), w);
                    }
                    Ok(())
                });
                applied += count;
            }
        }
        {
            let db = state.rss_db.lock();
            for (lemma, lww) in &merged.known_words {
                if lww.value && local.known_words.get(lemma) != Some(lww) {
                    let _ = db.upsert_known_word_raw(lemma, lww.hlc.as_ms());
                    applied += 1;
                }
            }
        }
        report.vocab_synced = applied;
    }
    stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_VOCAB),
        &merged,
        DOMAIN_VOCAB,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )
}
