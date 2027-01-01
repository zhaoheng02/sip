//! [INPUT]: 只合并摘要匹配的设备副本。上层提供本机数据库与同步传输层。协议来自 sip-sync-core。
//! [OUTPUT]: 阅读进度、单集收藏（与播放历史开关解耦）、四模态划线（真实字段 HLC 与别名匹配）与生词（CanonicalFsrsCard 与墓碑）。
//! [POS]: 播放进度需要额外授权；单集收藏随 reading_state 始终双向同步。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;

fn ep_aliases(ep: &media_model::Episode) -> Vec<String> {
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

fn load_sync_episode_updated_map(conn: &rusqlite::Connection) -> HashMap<String, i64> {
    let mut out = HashMap::new();
    let Ok(mut stmt) = conn.prepare("SELECT episode_id, updated_at FROM sync_episodes") else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
    }) else {
        return out;
    };
    for (id, ts) in rows.flatten() {
        out.insert(id, ts);
    }
    out
}

fn merge_episode_state_entry(existing: &mut SyncedEpisodeState, incoming: &SyncedEpisodeState) {
    if incoming.updated_hlc > existing.updated_hlc {
        existing.progress_sec = incoming.progress_sec;
        existing.duration_sec = incoming.duration_sec.max(existing.duration_sec);
        existing.completed = incoming.completed;
        existing.updated_hlc = incoming.updated_hlc.clone();
    } else {
        existing.duration_sec = existing.duration_sec.max(incoming.duration_sec);
    }
    if incoming.saved_hlc > existing.saved_hlc {
        existing.is_saved = incoming.is_saved;
        existing.saved_hlc = incoming.saved_hlc.clone();
    }
    for (sec, pin) in &incoming.audio_pins {
        existing
            .audio_pins
            .entry(*sec)
            .and_modify(|cur| *cur = merge_lww(cur, pin))
            .or_insert_with(|| pin.clone());
    }
}

// ── 3. Reading & Playback State ──────────────────────────────────────────────

fn collect_local_reading_state(state: &SipState, clock: &HlcClock) -> Result<ReadingStateDomain> {
    let min_ts = (now_ms() as i64).saturating_sub(180 * 24 * 60 * 60 * 1000);
    let mut articles = BTreeMap::new();
    let fav_tombstones: HashMap<String, i64>;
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
        for (aid, del_ts) in db.list_sync_tombstones("read_state") {
            let dh = Hlc::from_legacy_ms(del_ts);
            let entry = articles
                .entry(aid.clone())
                .or_insert_with(|| SyncedArticleState {
                    key: aid,
                    ..Default::default()
                });
            if dh > entry.read_hlc {
                entry.is_read = false;
                entry.read_hlc = dh;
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
        if let Ok(progs) = db.list_recent_article_progress(min_ts, 20_000) {
            for (aid, progress, visited_at) in progs {
                let entry = articles
                    .entry(aid.clone())
                    .or_insert_with(|| SyncedArticleState {
                        key: aid,
                        ..Default::default()
                    });
                let ph = Hlc::from_legacy_ms(visited_at);
                if ph > entry.progress_hlc {
                    entry.progress_fraction = progress.clamp(0.0, 1.0);
                    entry.progress_hlc = ph;
                }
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
        fav_tombstones = db.list_sync_tombstones("episode_favorite");
    }

    let fav_map: HashMap<String, i64> = media_ops::favorites_list(&state.subcast)
        .unwrap_or_default()
        .into_iter()
        .map(|f| (f.id, f.at))
        .collect();

    let mut episodes = BTreeMap::new();
    let mut seen_ep_ids = HashSet::new();
    {
        let conn = state.subcast.db.lock();
        let sync_updated = load_sync_episode_updated_map(&conn);

        let mut push_ep = |ep: &media_model::Episode| {
            let fav_at = fav_map.get(&ep.id).copied();
            let aliases = ep_aliases(ep);
            let Some(ep_key) = aliases.first().cloned() else {
                return;
            };
            let del_ts = aliases
                .iter()
                .filter_map(|a| fav_tombstones.get(a).copied())
                .max();
            let has_playback = ep.progress > 0.0 || ep.watched_override.is_some();
            if !has_playback && fav_at.is_none() && del_ts.is_none() {
                return;
            }
            let updated_ms = sync_updated
                .get(&ep.id)
                .copied()
                .unwrap_or(if has_playback { 1 } else { 0 });
            let mut is_saved = false;
            let mut saved_hlc = Hlc::zero();
            if let Some(at) = fav_at {
                is_saved = true;
                saved_hlc = Hlc::from_legacy_ms(at.max(1));
            }
            if let Some(dts) = del_ts {
                let dh = Hlc::from_legacy_ms(dts);
                if dh > saved_hlc {
                    is_saved = false;
                    saved_hlc = dh;
                }
            }
            let candidate = SyncedEpisodeState {
                ep_key: ep_key.clone(),
                progress_sec: ep.progress,
                duration_sec: ep.duration.unwrap_or(0.0),
                completed: ep.watched_override.as_deref() == Some("done"),
                is_saved,
                saved_hlc,
                audio_pins: BTreeMap::new(),
                updated_hlc: Hlc::from_legacy_ms(updated_ms),
            };
            episodes
                .entry(ep_key)
                .and_modify(|ex| merge_episode_state_entry(ex, &candidate))
                .or_insert(candidate);
            seen_ep_ids.insert(ep.id.clone());
        };

        if let Ok(eps) = media_db::recent_episodes(&conn, 5000) {
            for ep in &eps {
                push_ep(ep);
            }
        }
        drop(push_ep);
        // Ensure favorited episodes older than recent_episodes(5000) are still exported.
        let missing_favs: Vec<String> = fav_map
            .keys()
            .filter(|id| !seen_ep_ids.contains(*id))
            .cloned()
            .collect();
        for ep_id in missing_favs {
            if let Ok(Some(ep)) = media_db::get_episode_resolved(&conn, &ep_id) {
                let fav_at = fav_map.get(&ep.id).copied();
                let aliases = ep_aliases(&ep);
                let Some(ep_key) = aliases.first().cloned() else {
                    continue;
                };
                let del_ts = aliases
                    .iter()
                    .filter_map(|a| fav_tombstones.get(a).copied())
                    .max();
                let has_playback = ep.progress > 0.0 || ep.watched_override.is_some();
                let updated_ms = sync_updated
                    .get(&ep.id)
                    .copied()
                    .unwrap_or(if has_playback { 1 } else { 0 });
                let mut is_saved = false;
                let mut saved_hlc = Hlc::zero();
                if let Some(at) = fav_at {
                    is_saved = true;
                    saved_hlc = Hlc::from_legacy_ms(at.max(1));
                }
                if let Some(dts) = del_ts {
                    let dh = Hlc::from_legacy_ms(dts);
                    if dh > saved_hlc {
                        is_saved = false;
                        saved_hlc = dh;
                    }
                }
                let candidate = SyncedEpisodeState {
                    ep_key: ep_key.clone(),
                    progress_sec: ep.progress,
                    duration_sec: ep.duration.unwrap_or(0.0),
                    completed: ep.watched_override.as_deref() == Some("done"),
                    is_saved,
                    saved_hlc,
                    audio_pins: BTreeMap::new(),
                    updated_hlc: Hlc::from_legacy_ms(updated_ms),
                };
                episodes
                    .entry(ep_key)
                    .and_modify(|ex| merge_episode_state_entry(ex, &candidate))
                    .or_insert(candidate);
            }
        }
    }

    // Export any remaining episode_favorite tombstones whose local episode row was removed.
    for (ep_key, del_ts) in fav_tombstones {
        let dh = Hlc::from_legacy_ms(del_ts);
        episodes
            .entry(ep_key.clone())
            .and_modify(|ex| {
                if dh > ex.saved_hlc {
                    ex.is_saved = false;
                    ex.saved_hlc = dh.clone();
                }
            })
            .or_insert_with(|| SyncedEpisodeState {
                ep_key,
                is_saved: false,
                saved_hlc: dh,
                ..Default::default()
            });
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
                let prev = local
                    .articles
                    .get(&target_id)
                    .or_else(|| local.articles.get(&st.key));
                let local_read_hlc = prev.map(|p| p.read_hlc.clone()).unwrap_or_default();
                if st.read_hlc > local_read_hlc && !st.read_hlc.is_zero() {
                    if st.is_read {
                        read_batch.push((target_id.clone(), st.read_hlc.as_ms()));
                        let _ = db.clear_sync_tombstone("read_state", &target_id);
                    } else {
                        let _ = db.delete_read_state_raw(&target_id);
                        let _ = db.record_sync_tombstone(
                            "read_state",
                            &target_id,
                            st.read_hlc.as_ms(),
                        );
                        applied += 1;
                    }
                }
                if st.saved_hlc > prev.map(|p| p.saved_hlc.clone()).unwrap_or_default() {
                    if st.is_saved {
                        let _ = db.upsert_bookmark_raw(&target_id, st.saved_hlc.as_ms(), None);
                        let _ = db.clear_sync_tombstone("bookmark", &target_id);
                    } else {
                        let _ = db.delete_bookmark_raw(&target_id);
                        let _ = db.record_sync_tombstone(
                            "bookmark",
                            &target_id,
                            st.saved_hlc.as_ms(),
                        );
                    }
                    applied += 1;
                }
                let local_prog_hlc = prev.map(|p| p.progress_hlc.clone()).unwrap_or_default();
                if st.progress_fraction > 0.0 && st.progress_hlc > local_prog_hlc {
                    applied += db
                        .upsert_article_progress_raw(
                            &target_id,
                            st.progress_fraction,
                            st.progress_hlc.as_ms(),
                        )
                        .unwrap_or(0);
                }
            }
            if !read_batch.is_empty() {
                applied += db.upsert_read_state_batch(&read_batch).unwrap_or(0);
            }
        }

        let fav_map: HashMap<String, i64> = media_ops::favorites_list(&state.subcast)
            .unwrap_or_default()
            .into_iter()
            .map(|f| (f.id, f.at))
            .collect();
        let fav_tombstones = state.rss_db.lock().list_sync_tombstones("episode_favorite");
        let mut fav_ops: Vec<(String, String, Vec<String>, bool, i64)> = Vec::new();
        let mut seen_ep_ids = HashSet::new();

        {
            let conn = state.subcast.db.lock();
            let sync_updated = load_sync_episode_updated_map(&conn);

            let mut eps_to_apply: Vec<media_model::Episode> =
                media_db::recent_episodes(&conn, 5000).unwrap_or_default();
            for ep in &eps_to_apply {
                seen_ep_ids.insert(ep.id.clone());
            }
            for extra in media_db::list_episodes(&conn, None, 20_000)
                .unwrap_or_default()
                .into_iter()
                .chain(
                    media_db::list_episodes(&conn, Some(media_model::SINGLE_SHOW_ID), 5_000)
                        .unwrap_or_default(),
                )
            {
                if seen_ep_ids.insert(extra.id.clone()) {
                    eps_to_apply.push(extra);
                }
            }
            for ep_id in fav_map.keys() {
                if seen_ep_ids.contains(ep_id) {
                    continue;
                }
                if let Ok(Some(ep)) = media_db::get_episode_resolved(&conn, ep_id) {
                    seen_ep_ids.insert(ep.id.clone());
                    eps_to_apply.push(ep);
                }
            }

            for ep in &eps_to_apply {
                let aliases = ep_aliases(ep);
                let Some(primary_key) = aliases.first().cloned() else {
                    continue;
                };
                let mut best: Option<SyncedEpisodeState> = None;
                for alias in &aliases {
                    if let Some(rem) = merged.episodes.get(alias) {
                        match best.as_mut() {
                            Some(cur) => merge_episode_state_entry(cur, rem),
                            None => best = Some(rem.clone()),
                        }
                    }
                }
                let Some(rem) = best else {
                    continue;
                };

                // Episode favorites always sync regardless of `playback` flag.
                let mut local_saved_hlc = fav_map
                    .get(&ep.id)
                    .map(|at| Hlc::from_legacy_ms((*at).max(1)))
                    .unwrap_or_default();
                if let Some(dts) = aliases
                    .iter()
                    .filter_map(|a| fav_tombstones.get(a).copied())
                    .max()
                {
                    let dh = Hlc::from_legacy_ms(dts);
                    if dh > local_saved_hlc {
                        local_saved_hlc = dh;
                    }
                }
                if rem.saved_hlc > local_saved_hlc && !rem.saved_hlc.is_zero() {
                    fav_ops.push((
                        ep.id.clone(),
                        primary_key,
                        aliases,
                        rem.is_saved,
                        rem.saved_hlc.as_ms(),
                    ));
                }

                // Playback progress & completion require `playback` authorization.
                if playback {
                    let local_updated_hlc = sync_updated
                        .get(&ep.id)
                        .copied()
                        .map(Hlc::from_legacy_ms)
                        .unwrap_or_default();
                    if rem.updated_hlc > local_updated_hlc && !rem.updated_hlc.is_zero() {
                        let next_watched = if rem.completed {
                            Some("done")
                        } else if ep.watched_override.as_deref() == Some("done") {
                            None
                        } else {
                            ep.watched_override.as_deref()
                        };
                        let prog_changed = (rem.progress_sec - ep.progress).abs() > 0.5;
                        let watch_changed = next_watched != ep.watched_override.as_deref();
                        if prog_changed || watch_changed {
                            let _ = media_db::apply_sync_episode_raw(
                                &conn,
                                &ep.id,
                                rem.progress_sec,
                                next_watched,
                                rem.updated_hlc.as_ms(),
                            );
                            applied += 1;
                        }
                    }
                }
            }
        }

        // Apply favorites outside `subcast.db` lock to avoid deadlock.
        for (ep_id, primary_key, aliases, is_saved, saved_ms) in fav_ops {
            if is_saved {
                let _ = media_ops::favorites_add(&state.subcast, &ep_id);
                let rss = state.rss_db.lock();
                for alias in aliases {
                    let _ = rss.clear_sync_tombstone("episode_favorite", &alias);
                }
            } else {
                let _ = media_ops::favorites_remove(&state.subcast, &ep_id);
                let _ = state
                    .rss_db
                    .lock()
                    .record_sync_tombstone("episode_favorite", &primary_key, saved_ms);
            }
            applied += 1;
        }

        report.reading_state_synced = applied;
    }

    // “已读与收藏”不授权同步播放历史：保留本机进度/完成状态，但始终保留单集收藏同步。
    let mut out_payload = merged;
    if !playback {
        for (k, st) in out_payload.episodes.iter_mut() {
            if let Some(loc) = local.episodes.get(k) {
                st.progress_sec = loc.progress_sec;
                st.duration_sec = loc.duration_sec;
                st.completed = loc.completed;
                st.updated_hlc = loc.updated_hlc.clone();
            } else {
                st.progress_sec = 0.0;
                st.duration_sec = 0.0;
                st.completed = false;
                st.updated_hlc = Hlc::zero();
            }
        }
        out_payload.episodes.retain(|_, st| {
            st.is_saved
                || !st.saved_hlc.is_zero()
                || st.progress_sec > 0.0
                || st.completed
                || !st.audio_pins.is_empty()
        });
    }

    stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_READING_STATE),
        &out_payload,
        DOMAIN_READING_STATE,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )
}

// ── 4. Highlights ────────────────────────────────────────────────────────────

pub(super) fn highlight_item_to_synced(h: &HighlightItem, target_key: &str) -> SyncedHighlight {
    let base_hlc = Hlc::from_legacy_ms(h.created_at);
    let color_hlc = Hlc::from_legacy_ms(if h.color_updated_at > 0 {
        h.color_updated_at
    } else {
        h.created_at
    });
    let range_hlc = Hlc::from_legacy_ms(if h.range_updated_at > 0 {
        h.range_updated_at
    } else {
        h.created_at
    });
    let note_hlc = Hlc::from_legacy_ms(if h.note_updated_at > 0 {
        h.note_updated_at
    } else {
        h.created_at
    });
    let quote_zh_hlc = Hlc::from_legacy_ms(if h.quote_zh_updated_at > 0 {
        h.quote_zh_updated_at
    } else {
        h.created_at
    });
    let updated_ms = [
        h.created_at,
        h.color_updated_at,
        h.range_updated_at,
        h.note_updated_at,
        h.quote_zh_updated_at,
    ]
    .into_iter()
    .max()
    .unwrap_or(h.created_at);
    SyncedHighlight {
        id: h.id.clone(),
        kind: h.source_kind.clone(),
        target_key: if target_key.is_empty() {
            h.source_id.clone()
        } else {
            target_key.to_string()
        },
        source_url: h.source_url.clone(),
        source_title: h.source_title.clone(),
        source_author: h.source_author.clone(),
        quote_orig: h.quote_orig.clone(),
        quote_zh: h.quote_zh.clone(),
        quote_zh_hlc,
        note: h.note.clone(),
        note_hlc,
        color: h.color.clone(),
        color_hlc,
        style: String::new(),
        style_hlc: base_hlc.clone(),
        tags: h.tags.clone(),
        tags_hlc: base_hlc,
        cue_start_sec: h.timestamp_sec,
        cue_end_sec: None,
        anchor: parse_anchor_json(&h.anchor_json),
        range_hlc,
        created_at: h.created_at,
        updated_hlc: Hlc::from_legacy_ms(updated_ms),
        deleted_hlc: Hlc::zero(),
    }
}

pub(super) fn synced_to_highlight_item(
    h: &SyncedHighlight,
    kind_override: &str,
    source_id_override: &str,
) -> HighlightItem {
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
        source_url: h.source_url.clone(),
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
        note_updated_at: h.note_hlc.as_ms(),
        quote_zh_updated_at: h.quote_zh_hlc.as_ms(),
    }
}

/// 传输格式不含章节名和外部编号；本机已有这条划线时按字段 HLC 合并并保留本机元数据。
pub(super) fn save_synced_highlight(
    db: &RssDb,
    h: &SyncedHighlight,
    kind: &str,
    source_id: &str,
) -> Result<()> {
    let mut item = synced_to_highlight_item(h, kind, source_id);
    if let Some(old) = db.get_highlight(&h.id)? {
        if h.range_hlc.as_ms() <= old.range_updated_at && !old.quote_orig.is_empty() {
            item.quote_orig = old.quote_orig;
            item.anchor_json = old.anchor_json;
            item.position_order = old.position_order;
            item.range_updated_at = old.range_updated_at;
        } else if parse_anchor_json(&old.anchor_json) == h.anchor {
            item.anchor_json = old.anchor_json;
            item.position_order = old.position_order;
        }
        if h.quote_zh_hlc.as_ms() <= old.quote_zh_updated_at && !old.quote_zh.is_empty() {
            item.quote_zh = old.quote_zh;
            item.quote_zh_updated_at = old.quote_zh_updated_at;
        }
        if h.note_hlc.as_ms() <= old.note_updated_at && !old.note.is_empty() {
            item.note = old.note;
            item.note_updated_at = old.note_updated_at;
        }
        if h.color_hlc.as_ms() <= old.color_updated_at && !old.color.is_empty() {
            item.color = old.color;
            item.color_updated_at = old.color_updated_at;
        }
        if !old.time_label.is_empty() {
            item.time_label = old.time_label;
        }
        if !old.source_url.is_empty() {
            item.source_url = old.source_url;
        }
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

fn is_media_highlight_kind(kind: &str) -> bool {
    matches!(
        kind.trim().to_ascii_lowercase().as_str(),
        "podcast" | "video" | "media"
    )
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
    let list = state
        .rss_db
        .lock()
        .list_all_non_book_highlights()
        .unwrap_or_default();

    let mut ep_id_to_key: HashMap<String, String> = HashMap::new();
    let mut alias_to_ep_id: HashMap<String, String> = HashMap::new();
    {
        let conn = state.subcast.db.lock();
        let mut register_ep = |ep: &media_model::Episode| {
            let aliases = ep_aliases(ep);
            if let Some(primary) = aliases.first() {
                ep_id_to_key
                    .entry(ep.id.clone())
                    .or_insert_with(|| primary.clone());
                for alias in aliases {
                    alias_to_ep_id
                        .entry(alias)
                        .or_insert_with(|| ep.id.clone());
                }
            }
        };
        let mut eps_to_reg: Vec<media_model::Episode> =
            media_db::recent_episodes(&conn, 5000).unwrap_or_default();
        let mut known_ep_ids: HashSet<String> = eps_to_reg.iter().map(|e| e.id.clone()).collect();
        for extra in media_db::list_episodes(&conn, None, 20_000)
            .unwrap_or_default()
            .into_iter()
            .chain(
                media_db::list_episodes(&conn, Some(media_model::SINGLE_SHOW_ID), 5_000)
                    .unwrap_or_default(),
            )
        {
            if known_ep_ids.insert(extra.id.clone()) {
                eps_to_reg.push(extra);
            }
        }
        for h in &list {
            if is_media_highlight_kind(&h.source_kind) && !known_ep_ids.contains(&h.source_id) {
                if let Ok(Some(ep)) = media_db::get_episode_resolved(&conn, &h.source_id) {
                    known_ep_ids.insert(ep.id.clone());
                    eps_to_reg.push(ep);
                }
            }
        }
        for ep in &eps_to_reg {
            register_ep(ep);
        }
    }

    let mut local = HighlightsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        items: BTreeMap::new(),
    };
    {
        let db = state.rss_db.lock();
        let article_ids: Vec<String> = list
            .iter()
            .filter(|h| !is_media_highlight_kind(&h.source_kind) && h.source_url.is_empty())
            .map(|h| h.source_id.clone())
            .collect();
        let article_links = if article_ids.is_empty() {
            HashMap::new()
        } else {
            db.get_article_links_map(&article_ids)
        };
        for mut h in list {
            let target_key = if is_media_highlight_kind(&h.source_kind) {
                ep_id_to_key
                    .get(&h.source_id)
                    .cloned()
                    .unwrap_or_else(|| h.source_id.clone())
            } else {
                if h.source_url.is_empty() {
                    if let Some(link) = article_links.get(&h.source_id) {
                        h.source_url = link.clone();
                    }
                }
                h.source_id.clone()
            };
            local
                .items
                .insert(h.id.clone(), highlight_item_to_synced(&h, &target_key));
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
                let resolved_source_id = if is_media_highlight_kind(&h.kind) {
                    alias_to_ep_id
                        .get(&h.target_key)
                        .cloned()
                        .unwrap_or_else(|| h.target_key.clone())
                } else {
                    db.resolve_article_id_by_key_or_url(&h.target_key, &h.source_url)
                        .unwrap_or_else(|| h.target_key.clone())
                };
                let _ = save_synced_highlight(&db, h, "", &resolved_source_id);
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

fn word_to_canonical_fsrs(w: &vocab::Word) -> CanonicalFsrsCard {
    let last_review = w.card.last_review.unwrap_or(0);
    let elapsed_days = if last_review > 0 && w.added > 0 && last_review >= w.added {
        (last_review - w.added) / 86_400_000
    } else {
        0
    };
    CanonicalFsrsCard {
        due: w.card.due,
        stability: w.card.stability,
        difficulty: w.card.difficulty,
        elapsed_days,
        scheduled_days: i64::from(w.card.scheduled_days),
        learning_steps: w.card.learning_steps,
        reps: i64::from(w.card.reps),
        lapses: i64::from(w.card.lapses),
        state: w.card.state,
        last_review,
        added: w.added,
    }
}

fn canonical_fsrs_to_saved_card(c: &CanonicalFsrsCard) -> vocab::SavedCard {
    vocab::SavedCard {
        due: c.due,
        stability: c.stability,
        difficulty: c.difficulty,
        scheduled_days: c.scheduled_days.max(0) as u32,
        learning_steps: c.learning_steps,
        reps: c.reps.max(0) as u32,
        lapses: c.lapses.max(0) as u32,
        state: c.state,
        last_review: if c.last_review > 0 {
            Some(c.last_review)
        } else {
            None
        },
    }
}

fn synced_word_to_local(
    key: &str,
    sw: &SyncedVocabWord,
    existing: Option<&vocab::Word>,
) -> Option<vocab::Word> {
    if let Some(ref fsrs) = sw.fsrs {
        let mut w = existing
            .cloned()
            .or_else(|| serde_json::from_value::<vocab::Word>(sw.fsrs_json.clone()).ok())
            .unwrap_or_else(|| {
                let id = format!("w-{}", &sha1_hex(key.as_bytes())[..12]);
                vocab::Word {
                    id,
                    word: sw.word.clone(),
                    ipa: String::new(),
                    meaning: sw.meaning.clone(),
                    ctx: None,
                    tag: String::new(),
                    sentence: sw.context.clone(),
                    sentence_zh: None,
                    episode_id: sw.source_key.clone(),
                    episode_title: String::new(),
                    show_title: if sw.source_title.is_empty() {
                        None
                    } else {
                        Some(sw.source_title.clone())
                    },
                    start: 0.0,
                    end: 0.0,
                    added: if fsrs.added > 0 {
                        fsrs.added
                    } else {
                        sw.updated_hlc.as_ms()
                    },
                    card: canonical_fsrs_to_saved_card(fsrs),
                    contexts: Vec::new(),
                    source_url: None,
                    forms: Vec::new(),
                    familiarity: 0,
                }
            });
        if w.word.trim().is_empty() {
            w.word = sw.word.clone();
        }
        if w.meaning.trim().is_empty() && !sw.meaning.is_empty() {
            w.meaning = sw.meaning.clone();
        }
        if w.sentence.trim().is_empty() && !sw.context.is_empty() {
            w.sentence = sw.context.clone();
        }
        if w.episode_id.trim().is_empty() && !sw.source_key.is_empty() {
            w.episode_id = sw.source_key.clone();
        }
        if w.show_title.is_none() && !sw.source_title.is_empty() {
            w.show_title = Some(sw.source_title.clone());
        }
        w.card = canonical_fsrs_to_saved_card(fsrs);
        if w.added <= 0 && fsrs.added > 0 {
            w.added = fsrs.added;
        }
        return Some(w);
    }
    serde_json::from_value::<vocab::Word>(sw.fsrs_json.clone())
        .ok()
        .map(|mut w| {
            if w.word.trim().is_empty() {
                w.word = sw.word.clone();
            }
            w
        })
}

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
    let mut id_to_word_key: HashMap<String, String> = HashMap::new();
    {
        if let Ok(vbook) = vocab::load_book(&state.subcast) {
            for w in vbook.words.into_values() {
                let key = w.word.trim().to_ascii_lowercase();
                if key.is_empty() {
                    continue;
                }
                id_to_word_key.insert(w.id.clone(), key.clone());
                let fsrs = Some(word_to_canonical_fsrs(&w));
                let fsrs_json = serde_json::to_value(&w).unwrap_or(Value::Null);
                let act = w
                    .card
                    .last_review
                    .unwrap_or_else(|| w.contexts.first().map(|c| c.added).unwrap_or(w.added));
                local.words.insert(
                    key,
                    SyncedVocabWord {
                        word: w.word,
                        meaning: w.meaning,
                        context: w
                            .contexts
                            .first()
                            .map(|c| c.sentence.clone())
                            .unwrap_or(w.sentence),
                        source_key: w
                            .contexts
                            .first()
                            .map(|c| c.episode_id.clone())
                            .unwrap_or(w.episode_id),
                        source_title: w
                            .contexts
                            .first()
                            .and_then(|c| c.show_title.clone())
                            .unwrap_or_default(),
                        reps: i64::from(w.card.reps),
                        last_review_at: w.card.last_review.unwrap_or(0),
                        fsrs,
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
        for (raw_key, del_ts) in db.list_sync_tombstones("vocab") {
            let norm_key = id_to_word_key
                .get(&raw_key)
                .cloned()
                .unwrap_or_else(|| raw_key.trim().to_ascii_lowercase());
            if norm_key.is_empty() {
                continue;
            }
            let dh = Hlc::from_legacy_ms(del_ts);
            local
                .words
                .entry(norm_key.clone())
                .and_modify(|sw| {
                    if dh > sw.updated_hlc && dh > sw.deleted_hlc {
                        sw.deleted_hlc = dh.clone();
                    }
                })
                .or_insert_with(|| SyncedVocabWord {
                    word: norm_key,
                    deleted_hlc: dh,
                    ..Default::default()
                });
        }
        if let Ok(known) = db.list_all_known_words_raw() {
            for (lemma, cts) in known {
                local.known_words.insert(
                    lemma.to_ascii_lowercase(),
                    Lww::new(true, Hlc::from_legacy_ms(cts)),
                );
            }
        }
        for (lemma, del_ts) in db.list_sync_tombstones("known_word") {
            let key = lemma.trim().to_ascii_lowercase();
            if key.is_empty() {
                continue;
            }
            let dh = Hlc::from_legacy_ms(del_ts);
            local
                .known_words
                .entry(key)
                .and_modify(|cur| {
                    if dh > cur.hlc {
                        *cur = Lww::new(false, dh.clone());
                    }
                })
                .or_insert_with(|| Lww::new(false, dh));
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
        let mut to_upsert: Vec<(String, SyncedVocabWord)> = Vec::new();
        let mut to_delete_words: Vec<(String, i64)> = Vec::new();
        let mut revived_words: Vec<String> = Vec::new();

        // Collect live word IDs so legacy ID-keyed tombstones (e.g. "w-lucid") are cleared
        // rather than re-recorded when the word is recreated under its normalized word key.
        let mut live_id_to_hlc: HashMap<String, (Hlc, String)> = HashMap::new();
        let mut live_keys_to_hlc: HashMap<String, Hlc> = HashMap::new();
        for (k, sw) in &merged.words {
            let is_live = sw.deleted_hlc.is_zero() || sw.updated_hlc > sw.deleted_hlc;
            if !is_live {
                continue;
            }
            live_keys_to_hlc.insert(k.clone(), sw.updated_hlc.clone());
            if let Some(raw_id) = sw.fsrs_json.get("id").and_then(|v| v.as_str()) {
                let norm_id = raw_id.trim().to_ascii_lowercase();
                if !norm_id.is_empty() {
                    live_id_to_hlc.insert(norm_id, (sw.updated_hlc.clone(), raw_id.to_string()));
                }
            }
        }
        for (raw_id, word_key) in &id_to_word_key {
            if let Some(hlc) = live_keys_to_hlc.get(word_key) {
                let norm_id = raw_id.trim().to_ascii_lowercase();
                if !norm_id.is_empty() {
                    live_id_to_hlc
                        .entry(norm_id)
                        .or_insert_with(|| (hlc.clone(), raw_id.clone()));
                }
            }
        }

        let dead_legacy_aliases: Vec<String> = merged
            .words
            .iter()
            .filter_map(|(k, sw)| {
                let is_dead = !sw.deleted_hlc.is_zero() && sw.deleted_hlc >= sw.updated_hlc;
                if !is_dead {
                    return None;
                }
                let (live_hlc, _) = live_id_to_hlc.get(k)?;
                if live_hlc > &sw.deleted_hlc {
                    Some(k.clone())
                } else {
                    None
                }
            })
            .collect();
        for alias in dead_legacy_aliases {
            merged.words.remove(&alias);
            revived_words.push(alias);
        }

        for (k, sw) in &merged.words {
            if !sw.deleted_hlc.is_zero() && sw.deleted_hlc >= sw.updated_hlc {
                to_delete_words.push((k.clone(), sw.deleted_hlc.as_ms()));
                continue;
            }
            if local.words.get(k) != Some(sw) {
                to_upsert.push((k.clone(), sw.clone()));
            }
            revived_words.push(k.clone());
            if let Some(raw_id) = sw.fsrs_json.get("id").and_then(|v| v.as_str()) {
                let norm_id = raw_id.trim().to_ascii_lowercase();
                if !norm_id.is_empty() {
                    revived_words.push(raw_id.to_string());
                    revived_words.push(norm_id);
                }
            }
        }
        for (norm_id, (_, raw_id)) in &live_id_to_hlc {
            revived_words.push(norm_id.clone());
            revived_words.push(raw_id.clone());
        }
        revived_words.sort();
        revived_words.dedup();

        let mut kw_deletes_for_subcast: Vec<String> = Vec::new();
        {
            let db = state.rss_db.lock();
            for (lemma, lww) in &merged.known_words {
                if local.known_words.get(lemma) == Some(lww) {
                    continue;
                }
                if lww.value {
                    let _ = db.upsert_known_word_raw(lemma, lww.hlc.as_ms());
                    let _ = db.clear_sync_tombstone("known_word", lemma);
                } else {
                    let _ = db.remove_known_word_raw(lemma);
                    let _ = db.record_sync_tombstone("known_word", lemma, lww.hlc.as_ms());
                    kw_deletes_for_subcast.push(lemma.clone());
                }
                applied += 1;
            }
            for (k, del_ms) in &to_delete_words {
                let _ = db.record_sync_tombstone("vocab", k, *del_ms);
            }
            for k in &revived_words {
                let _ = db.clear_sync_tombstone("vocab", k);
            }
        }

        if !to_upsert.is_empty() || !to_delete_words.is_empty() || !kw_deletes_for_subcast.is_empty() {
            let mut word_changes = 0usize;
            let _ = vocab::mutate_book(&state.subcast, |book| {
                let existing_by_word: HashMap<String, vocab::Word> = book
                    .words
                    .values()
                    .map(|w| (w.word.trim().to_ascii_lowercase(), w.clone()))
                    .collect();
                for (k, _) in &to_delete_words {
                    let before = book.words.len();
                    book.words.retain(|wid, w| {
                        wid != k && w.id != *k && w.word.trim().to_ascii_lowercase() != *k
                    });
                    if book.words.len() != before {
                        word_changes += 1;
                    }
                }
                for (k, sw) in &to_upsert {
                    if let Some(w) = synced_word_to_local(k, sw, existing_by_word.get(k)) {
                        book.words.insert(w.id.clone(), w);
                        word_changes += 1;
                    }
                }
                for lemma in &kw_deletes_for_subcast {
                    book.known.remove(lemma);
                }
                Ok(())
            });
            applied += word_changes;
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
