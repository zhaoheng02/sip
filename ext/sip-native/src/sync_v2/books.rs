//! [INPUT]: 只合并摘要匹配的设备副本。上层提供本机数据库与同步传输层。协议来自 sip-sync-core。
//! [OUTPUT]: 书目、书内批注和按需下载。只写入有变化的批注。
//! [POS]: 同一书籍按文件摘要关联。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;

// ── 1. Books Sync ────────────────────────────────────────────────────────────

fn collect_local_books_domain(state: &SipState, clock: &HlcClock) -> Result<BooksCatalogDomain> {
    let db = state.book_db.lock();
    let books = db.list_books()?;
    let tombstones = db.list_tombstones("book", None).unwrap_or_default();
    let mut map = BTreeMap::new();
    for b in books {
        if b.file_hash.trim().is_empty() {
            continue;
        }
        let cover_ext = b
            .cover_path
            .as_deref()
            .and_then(|p| Path::new(p).extension())
            .and_then(|s| s.to_str())
            .unwrap_or("jpg")
            .to_ascii_lowercase();
        let cover_hash = b
            .cover_path
            .as_deref()
            .and_then(|p| std::fs::read(p).ok())
            .map(|bytes| sha256_bytes(&bytes))
            .unwrap_or_default();
        let remote_path = if !b.remote_path.trim().is_empty() {
            b.remote_path.clone()
        } else if !b.is_starter {
            canonical_book_remote_path(
                if b.title.trim().is_empty() {
                    &b.file_name
                } else {
                    &b.title
                },
                &b.format,
                &b.file_hash,
            )
        } else {
            String::new()
        };
        let hidden_ts = tombstones.get(&b.file_hash).copied().unwrap_or(0);
        let entry = SyncedBookEntry {
            file_hash: b.file_hash.clone(),
            remote_path,
            file_name: b.file_name.clone(),
            format: b.format.clone(),
            file_size: b.file_size,
            cover_ext: if cover_hash.is_empty() {
                String::new()
            } else {
                cover_ext
            },
            cover_hash,
            is_starter: b.is_starter,
            added_hlc: Hlc::from_legacy_ms(b.added_at),
            shelf_hidden_hlc: Hlc::from_legacy_ms(hidden_ts),
            blob_purged_hlc: Hlc::zero(),
            title: b.title.clone(),
            author: b.author.clone(),
            language: b.language.clone(),
            description: b.description.clone(),
            tags: b.tags.clone(),
            publisher: b.publisher.clone(),
            isbn: b.isbn.clone(),
            rating: b.rating,
            meta_hlc: Hlc::from_legacy_ms(b.meta_updated_at.max(b.added_at)),
            status: b.status.clone(),
            progress_fraction: b.progress_fraction,
            last_page: b.last_page,
            total_pages: b.total_pages,
            current_chapter: b.current_chapter.clone(),
            reading_seconds: b.reading_seconds,
            last_read_at: b.last_read_at,
            anchor: anchor_from_book(&b),
            progress_hlc: Hlc::from_legacy_ms(b.last_read_at),
        };
        map.insert(b.file_hash, entry);
    }
    for (hash, del_ts) in tombstones {
        map.entry(hash.clone()).or_insert_with(|| SyncedBookEntry {
            file_hash: hash,
            shelf_hidden_hlc: Hlc::from_legacy_ms(del_ts),
            ..Default::default()
        });
    }
    Ok(BooksCatalogDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        books: map,
    })
}

fn collect_local_book_notes(state: &SipState, book: &BookItem) -> BookNotesDomain {
    let mut bookmarks = BTreeMap::new();
    let mut chats = BTreeMap::new();
    let mut glossary = BTreeMap::new();
    let mut pdf_annotations = BTreeMap::new();
    let (draft_text, draft_ts, markup_ts, max_glossary_ts, bm_tombstones, chat_tombstones) = {
        let db = state.book_db.lock();
        if let Ok(list) = db.list_bookmarks(&book.id) {
            for bm in list {
                let anchor = Some(CrossEngineBookAnchor {
                    fraction: bm.fraction,
                    page: if bm.page > 0 { Some(bm.page as u32) } else { None },
                    local_cfi: if bm.cfi.is_empty() { None } else { Some(bm.cfi.clone()) },
                    ..Default::default()
                });
                bookmarks.insert(
                    bm.id.clone(),
                    SyncedBookmark {
                        id: bm.id,
                        label: bm.label,
                        chapter: bm.chapter,
                        page: bm.page,
                        fraction: bm.fraction,
                        anchor,
                        created_at: bm.created_at,
                        updated_hlc: Hlc::from_legacy_ms(bm.created_at),
                        deleted_hlc: Hlc::zero(),
                    },
                );
            }
        }
        if let Ok(list) = db.list_chats(&book.id) {
            for ch in list {
                chats.insert(
                    ch.id.clone(),
                    SyncedBookChat {
                        id: ch.id,
                        title: ch.title,
                        turns: serde_json::to_value(&ch.turns)
                            .ok()
                            .and_then(|v| v.as_array().cloned())
                            .unwrap_or_default(),
                        updated_at: ch.updated_at,
                        updated_hlc: Hlc::from_legacy_ms(ch.updated_at),
                        deleted_hlc: Hlc::zero(),
                    },
                );
            }
        }
        let mut max_g_ts = 0i64;
        for entry in db.get_book_glossary(&book.id) {
            let en = entry.get("en").and_then(Value::as_str).unwrap_or("").trim();
            let zh = entry.get("zh").and_then(Value::as_str).unwrap_or("").trim();
            if en.is_empty() || zh.is_empty() {
                continue;
            }
            let uts = entry.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
            max_g_ts = max_g_ts.max(uts);
            glossary.insert(
                en.to_string(),
                Lww::new(zh.to_string(), Hlc::from_legacy_ms(uts)),
            );
        }
        let markup = db.get_pdf_markup(&book.id);
        let m_ts = db.get_pdf_markup_updated_at(&book.id);
        let has_markup_items = markup
            .get("strokes")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
            || markup
                .get("textBoxes")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty());
        if has_markup_items || m_ts > 0 {
            pdf_annotations.insert(
                "markup".to_string(),
                Lww::new(markup, Hlc::from_legacy_ms(m_ts)),
            );
        }
        let (draft, dts) = db.get_draft_with_ts(&book.id);
        let bmt = db.list_tombstones("bookmark", Some(&book.file_hash)).unwrap_or_default();
        let cht = db.list_tombstones("chat", Some(&book.file_hash)).unwrap_or_default();
        (draft, dts, m_ts, max_g_ts, bmt, cht)
    };
    for (id, dts) in bm_tombstones {
        bookmarks
            .entry(id.clone())
            .and_modify(|bm| bm.deleted_hlc = Hlc::from_legacy_ms(dts))
            .or_insert_with(|| SyncedBookmark {
                id,
                deleted_hlc: Hlc::from_legacy_ms(dts),
                ..Default::default()
            });
    }
    for (id, dts) in chat_tombstones {
        chats
            .entry(id.clone())
            .and_modify(|c| c.deleted_hlc = Hlc::from_legacy_ms(dts))
            .or_insert_with(|| SyncedBookChat {
                id,
                deleted_hlc: Hlc::from_legacy_ms(dts),
                ..Default::default()
            });
    }
    let mut highlights = BTreeMap::new();
    let hl_tombstones = state
        .book_db
        .lock()
        .list_tombstones("highlight", Some(&book.file_hash))
        .unwrap_or_default();
    if let Ok(list) = state.rss_db.lock().list_book_highlights(&book.id) {
        for h in list {
            highlights.insert(h.id.clone(), highlight_item_to_synced(&h, &book.file_hash));
        }
    }
    for (id, dts) in hl_tombstones {
        highlights
            .entry(id.clone())
            .and_modify(|h| h.deleted_hlc = Hlc::from_legacy_ms(dts))
            .or_insert_with(|| SyncedHighlight {
                id,
                kind: "book".to_string(),
                target_key: book.file_hash.clone(),
                deleted_hlc: Hlc::from_legacy_ms(dts),
                ..Default::default()
            });
    }

    BookNotesDomain {
        version: PROTOCOL_VERSION,
        file_hash: book.file_hash.clone(),
        updated_hlc: Hlc::from_legacy_ms(
            book.last_read_at
                .max(draft_ts)
                .max(markup_ts)
                .max(max_glossary_ts),
        ),
        bookmarks,
        highlights,
        chats,
        draft_text: Lww::new(draft_text, Hlc::from_legacy_ms(draft_ts)),
        glossary,
        pdf_markup_hlc: Hlc::from_legacy_ms(markup_ts),
        pdf_annotations,
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_books(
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
    on_demand_download: bool,
    ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local_catalog = collect_local_books_domain(state, clock)?;
    let mut merged = local_catalog.clone();
    let mut remote_seen = HashSet::new();

    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_BOOKS, peer_marks, force_scan) {
            continue;
        }
        let Some(mut remote) = fetch_snapshot_or_skip::<BooksCatalogDomain>(
            client,
            pid,
            manifest,
            DOMAIN_BOOKS,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        // 外部书目中的哈希与后缀会进入本机文件名，先限定范围。
        remote.books.retain(|hash, book| {
            is_valid_sha256(hash) && book.file_hash == *hash
                && (book.remote_path.is_empty() || (validate_rel_path(&book.remote_path).is_ok()
                    && !book.remote_path.starts_with("_sip/")))
                && book.format.len() <= 16 && book.format.bytes().all(|b| b.is_ascii_alphanumeric())
        });
        for h in remote.books.keys() {
            remote_seen.insert(h.clone());
        }
        merged = merge_books_catalog(&merged, &remote);
    }

    // Stream-upload new non-starter local books whose binary isn't on remote yet.
    let local_books = state.book_db.lock().list_books()?;
    let mut uploaded_any = false;
    for book in &local_books {
        if book.is_starter || book.file_hash.is_empty() || book.sync_status == "cloud_only" {
            continue;
        }
        let local_path = Path::new(&book.file_path);
        if !local_path.is_file() {
            continue;
        }
        let Some(entry) = merged.books.get(&book.file_hash).cloned() else {
            continue;
        };
        if !is_book_visible_on_shelf(&entry) {
            continue;
        }
        let target_remote = if !entry.remote_path.is_empty() {
            entry.remote_path.clone()
        } else {
            canonical_book_remote_path(
                if book.title.trim().is_empty() {
                    &book.file_name
                } else {
                    &book.title
                },
                &book.format,
                &book.file_hash,
            )
        };
        let exists_remote = client.resolve_remote_path_nfc(&target_remote).await.is_some();
        if !exists_remote {
            client
                .put_file_streaming(&target_remote, local_path, mime_for_format(&book.format))
                .await?;
            report.uploaded_books += 1;
            uploaded_any = true;
        }
        if book.remote_path != target_remote {
            let _ = state.book_db.lock().update_book_sync_fields(
                &book.id,
                "synced",
                &target_remote,
                None,
                None,
                None,
            );
        }
        if let Some(local_entry) = local_catalog.books.get_mut(&book.file_hash) {
            local_entry.remote_path = target_remote.clone();
        }
        if let Some(merged_entry) = merged.books.get_mut(&book.file_hash) {
            merged_entry.remote_path = target_remote;
        }

        // Upload cover blob if present and absent
        if let Some(ref cp) = book.cover_path {
            if let Ok(cover_bytes) = std::fs::read(cp) {
                if !cover_bytes.is_empty() {
                    let ext = Path::new(cp)
                        .extension()
                        .and_then(|s| s.to_str())
                        .unwrap_or("jpg");
                    let cpath = cover_blob_path(&book.file_hash, ext);
                    if client.head(&cpath).await.ok().flatten().is_none() {
                        let _ = client.put_bytes(&cpath, cover_bytes, "image/jpeg").await;
                    }
                }
            }
        }
    }

    // Apply merged remote catalog books locally (cloud-only discovery + metadata/progress merge)
    let covers_dir = state.book_db.lock().covers_dir();
    let _ = std::fs::create_dir_all(&covers_dir);
    for (hash, entry) in &merged.books {
        if !is_book_visible_on_shelf(entry) {
            let db = state.book_db.lock();
            if let Ok(Some(existing)) = db.find_by_hash(hash) {
                let _ = db.record_tombstone("book", hash, hash, entry.shelf_hidden_hlc.as_ms());
                let _ = db.delete_book_from_sync(&existing.id);
                report.updated_book_states += 1;
            }
            continue;
        }
        if entry.file_hash.is_empty() {
            continue;
        }
        let existing = state.book_db.lock().find_by_hash(hash)?;
        match existing {
            None => {
                if entry.is_starter || entry.remote_path.is_empty() {
                    continue;
                }
                let mut cover_path = None;
                if matches!(entry.cover_ext.as_str(), "jpeg" | "jpg" | "png" | "webp" | "avif" | "gif") {
                    let cpath = cover_blob_path(hash, &entry.cover_ext);
                    if let Ok(Some((cbytes, _))) = client.get_bytes(&cpath).await {
                        let dst = covers_dir.join(format!("{hash}.{}", entry.cover_ext));
                        if std::fs::write(&dst, &cbytes).is_ok() {
                            cover_path = Some(dst.to_string_lossy().to_string());
                        }
                    }
                }
                let new_book = BookItem {
                    id: format!("book-v2-{}", &hash[..12.min(hash.len())]),
                    file_path: String::new(),
                    file_name: if entry.file_name.is_empty() {
                        entry.remote_path.clone()
                    } else {
                        entry.file_name.clone()
                    },
                    format: if entry.format.is_empty() {
                        "epub".to_string()
                    } else {
                        entry.format.clone()
                    },
                    file_size: entry.file_size,
                    file_hash: hash.clone(),
                    title: if entry.title.is_empty() {
                        entry.remote_path.clone()
                    } else {
                        entry.title.clone()
                    },
                    author: entry.author.clone(),
                    language: entry.language.clone(),
                    cover_path,
                    status: if entry.status.is_empty() {
                        "unread".to_string()
                    } else {
                        entry.status.clone()
                    },
                    progress_fraction: entry.progress_fraction,
                    last_cfi: entry
                        .anchor
                        .as_ref()
                        .and_then(|a| a.local_cfi.clone())
                        .unwrap_or_default(),
                    last_page: entry.last_page.max(1),
                    total_pages: entry.total_pages,
                    current_chapter: entry.current_chapter.clone(),
                    reading_seconds: entry.reading_seconds,
                    is_starter: false,
                    starter_id: None,
                    linked_only: false,
                    source_tag: "webdav".to_string(),
                    added_at: entry.added_hlc.as_ms().max(ts as i64),
                    last_read_at: entry.last_read_at,
                    highlight_count: 0,
                    description: entry.description.clone(),
                    tags: entry.tags.clone(),
                    publisher: entry.publisher.clone(),
                    isbn: entry.isbn.clone(),
                    rating: entry.rating,
                    audio_path: String::new(),
                    sync_status: "cloud_only".to_string(),
                    remote_path: entry.remote_path.clone(),
                    meta_updated_at: entry.meta_hlc.as_ms(),
                    serial_meta: None,
                };
                state.book_db.lock().upsert_book(&new_book)?;
                report.cloud_added += 1;
                if !on_demand_download && !new_book.remote_path.is_empty() {
                    if download_book_streaming_nfc(state, client, &new_book).await.is_ok() {
                        report.updated_book_states += 1;
                    }
                }
            }
            Some(mut local_book) => {
                if !on_demand_download
                    && local_book.sync_status == "cloud_only"
                    && !local_book.remote_path.is_empty()
                {
                    if let Ok(dl) = download_book_streaming_nfc(state, client, &local_book).await {
                        local_book = dl;
                        report.updated_book_states += 1;
                    }
                }
                if !remote_seen.contains(hash) {
                    continue;
                }
                let mut changed = false;
                if entry.meta_hlc > Hlc::from_legacy_ms(local_book.meta_updated_at) {
                    local_book.title = entry.title.clone();
                    local_book.author = entry.author.clone();
                    local_book.language = entry.language.clone();
                    local_book.description = entry.description.clone();
                    local_book.tags = entry.tags.clone();
                    local_book.publisher = entry.publisher.clone();
                    local_book.isbn = entry.isbn.clone();
                    local_book.rating = entry.rating;
                    local_book.meta_updated_at = entry.meta_hlc.as_ms();
                    changed = true;
                }
                if entry.reading_seconds > local_book.reading_seconds {
                    local_book.reading_seconds = entry.reading_seconds;
                    changed = true;
                }
                if entry.progress_hlc > Hlc::from_legacy_ms(local_book.last_read_at) {
                    local_book.status = entry.status.clone();
                    local_book.progress_fraction = entry.progress_fraction;
                    local_book.last_page = entry.last_page.max(1);
                    local_book.total_pages = entry.total_pages.max(local_book.total_pages);
                    local_book.current_chapter = entry.current_chapter.clone();
                    local_book.last_read_at = entry.last_read_at;
                    if let Some(cfi) = entry.anchor.as_ref().and_then(|a| a.local_cfi.clone()) {
                        local_book.last_cfi = cfi;
                    }
                    changed = true;
                }
                if changed {
                    let _ = state.book_db.lock().apply_synced_book_state(&local_book);
                    report.updated_book_states += 1;
                }
            }
        }
    }

    // Per-book notes lazy sync (only fetch changed book_notes files from peers)
    let books_after = state.book_db.lock().list_books()?;
    for book in &books_after {
        if book.file_hash.is_empty() {
            continue;
        }
        let known = collect_local_book_notes(state, book);
        let mut notes = known.clone();
        for (pid, manifest, _) in peer_manifests {
            let Some(rh) = manifest.book_note_hashes.get(&book.file_hash) else {
                continue;
            };
            let prev = peer_marks
                .get(pid)
                .and_then(|m| m.book_note_hashes.get(&book.file_hash));
            if !force_scan && prev.map(String::as_str) == Some(rh.as_str()) {
                continue;
            }
            let Some(rnotes) = fetch_book_notes_or_skip(
                client,
                pid,
                &book.file_hash,
                rh,
                peer_mismatch,
            )
            .await?
            else {
                continue;
            };
            notes = merge_book_notes(&notes, &rnotes);
        }
        // 版本时间不影响内容，对方没有新内容时不写库，也不计入更新。
        let changed = BookNotesDomain { updated_hlc: known.updated_hlc.clone(), ..notes.clone() } != known;
        if changed {
            apply_book_notes_locally(state, book, &known, &notes);
            report.updated_book_states += 1;
        }
        let has_content = !notes.bookmarks.is_empty()
            || !notes.highlights.is_empty()
            || !notes.chats.is_empty()
            || !notes.draft_text.value.is_empty()
            || !notes.glossary.is_empty()
            || !notes.pdf_annotations.is_empty();
        if has_content {
            let gz = encode_json_gz(&notes)?;
            let hash = sha256_hex(&gz);
            own_manifest
                .book_note_hashes
                .insert(book.file_hash.clone(), hash.clone());
            let cache_key = format!("book_note:{}", book.file_hash);
            if own_hashes.get(&cache_key).map(String::as_str) != Some(hash.as_str()) {
                pending.push(PendingUpload {
                    rel_path: device_book_notes_path(device_id, &book.file_hash),
                    cache_key,
                    payload_marker: None,
                    gz,
                    hash,
                });
                uploaded_any = true;
            }
        }
    }

    let final_local = collect_local_books_domain(state, clock)?;
    let pushed = stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_BOOKS),
        &final_local,
        DOMAIN_BOOKS,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )?;
    Ok(uploaded_any || pushed)
}

fn apply_book_notes_locally(state: &SipState, book: &BookItem, known: &BookNotesDomain, notes: &BookNotesDomain) {
    {
        let db = state.book_db.lock();
        for bm in notes.bookmarks.values() {
            if !bm.deleted_hlc.is_zero() && bm.deleted_hlc >= bm.updated_hlc {
                let _ = db.record_tombstone("bookmark", &bm.id, &book.file_hash, bm.deleted_hlc.as_ms());
                let _ = db.delete_bookmark_from_sync(&bm.id);
                continue;
            }
            let cfi = bm
                .anchor
                .as_ref()
                .and_then(|a| a.local_cfi.clone())
                .unwrap_or_default();
            let _ = db.add_bookmark(&BookBookmark {
                id: bm.id.clone(),
                book_id: book.id.clone(),
                label: bm.label.clone(),
                cfi,
                page: bm.page.max(1),
                fraction: bm.fraction,
                chapter: bm.chapter.clone(),
                created_at: bm.created_at,
            });
        }
        for ch in notes.chats.values() {
            if !ch.deleted_hlc.is_zero() && ch.deleted_hlc >= ch.updated_hlc {
                let _ = db.record_tombstone("chat", &ch.id, &book.file_hash, ch.deleted_hlc.as_ms());
                let _ = db.delete_chat_from_sync(&ch.id);
                continue;
            }
            let turns = serde_json::from_value(Value::Array(ch.turns.clone())).unwrap_or_default();
            let _ = db.save_chat(&BookChatSession {
                id: ch.id.clone(),
                book_id: book.id.clone(),
                title: ch.title.clone(),
                turns,
                updated_at: ch.updated_at,
            });
        }
        let (_, cur_dts) = db.get_draft_with_ts(&book.id);
        if notes.draft_text.hlc.as_ms() > cur_dts {
            let _ = db.save_draft_with_ts(
                &book.id,
                &notes.draft_text.value,
                notes.draft_text.hlc.as_ms(),
            );
        }
        if let Some(markup) = notes.pdf_annotations.get("markup") {
            let cur_m_ts = db.get_pdf_markup_updated_at(&book.id);
            let incoming_ts = notes.pdf_markup_hlc.as_ms().max(markup.hlc.as_ms());
            let has_items = markup
                .value
                .get("strokes")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
                || markup
                    .value
                    .get("textBoxes")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
            let cur_markup = db.get_pdf_markup(&book.id);
            let cur_has_items = cur_markup
                .get("strokes")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
                || cur_markup
                    .get("textBoxes")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
            let should_apply = if !notes.pdf_markup_hlc.is_zero() {
                notes.pdf_markup_hlc.as_ms() > cur_m_ts
            } else {
                has_items && !cur_has_items && cur_m_ts == 0
            };
            if should_apply && !markup.value.is_null() {
                let _ = db.save_pdf_markup_with_ts(&book.id, &markup.value, incoming_ts);
            }
        }
        if !notes.glossary.is_empty() && notes.glossary != known.glossary {
            let mut merged_entries: BTreeMap<String, Value> = BTreeMap::new();
            for item in db.get_book_glossary(&book.id) {
                let en = item.get("en").and_then(Value::as_str).unwrap_or("").trim();
                if !en.is_empty() {
                    merged_entries.insert(en.to_ascii_lowercase(), item);
                }
            }
            let mut glossary_changed = false;
            for (en, lww) in &notes.glossary {
                let en_trim = en.trim();
                let zh_trim = lww.value.trim();
                if en_trim.is_empty() || zh_trim.is_empty() {
                    continue;
                }
                let norm = en_trim.to_ascii_lowercase();
                let incoming_ts = lww.hlc.as_ms();
                let replace = match merged_entries.get(&norm) {
                    None => true,
                    Some(existing) => {
                        let ex_ts = existing.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
                        let ex_zh = existing.get("zh").and_then(Value::as_str).unwrap_or("");
                        incoming_ts > ex_ts || (incoming_ts == ex_ts && zh_trim != ex_zh)
                    }
                };
                if replace {
                    merged_entries.insert(
                        norm,
                        json!({
                            "en": en_trim,
                            "zh": zh_trim,
                            "updatedAt": incoming_ts,
                        }),
                    );
                    glossary_changed = true;
                }
            }
            if glossary_changed {
                let list: Vec<Value> = merged_entries.into_values().collect();
                let _ = db.save_book_glossary(&book.id, &list);
            }
        }
    }
    let rss = state.rss_db.lock();
    for (id, h) in &notes.highlights {
        // 没有变化的划线不重写，也不会盖掉等待网络时的修改。
        if known.highlights.get(id) == Some(h) {
            continue;
        }
        if !h.deleted_hlc.is_zero() && h.deleted_hlc >= h.updated_hlc {
            let _ = state.book_db.lock().record_tombstone(
                "highlight",
                &h.id,
                &book.file_hash,
                h.deleted_hlc.as_ms(),
            );
            let _ = rss.delete_highlight_raw(&h.id);
            continue;
        }
        let _ = save_synced_highlight(&rss, h, "book", &book.id);
    }
}

/// Download a book binary with streaming + NFC filename fallback (used by both v1 and v2 books).
pub async fn download_book_streaming_nfc(
    state: &SipState,
    client: &SyncTransport,
    book: &BookItem,
) -> Result<BookItem> {
    let resolved = client
        .resolve_remote_path_nfc(&book.remote_path)
        .await
        .ok_or_else(|| anyhow!("WebDAV 上找不到原件：{}", book.remote_path))?;
    let books_dir = state.book_db.lock().books_dir();
    std::fs::create_dir_all(&books_dir)?;
    // 临时目录和最终文件在同一卷。只在下载完整且摘要相符后写入书库。
    ensure!(book.format.bytes().all(|b| b.is_ascii_alphanumeric()), "书籍格式无效");
    let temp = tempfile::tempdir_in(&books_dir)?;
    let tmp_target = temp.path().join("download");
    let fetched = client.get_file_streaming(&resolved, &tmp_target).await?;
    ensure!(fetched.is_some(), "WebDAV 上找不到原件：{}", book.remote_path);
    let mut file = std::fs::File::open(&tmp_target)?;
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    let file_size = std::io::copy(&mut file, &mut digest)? as i64;
    drop(file);
    let hash = format!("{:x}", digest.finalize());
    ensure!(!is_valid_sha256(&book.file_hash) || hash == book.file_hash, "书籍内容已变化，请重新同步书目");

    let target = choose_local_book_path(&books_dir, &book.file_name, &book.format, &hash);
    if target != tmp_target {
        std::fs::rename(&tmp_target, &target)?;
    }
    let target_str = target.to_string_lossy().to_string();

    let db = state.book_db.lock();
    if book.file_hash.is_empty() {
        if let Some(existing) = db.find_by_hash(&hash)? {
            if existing.id != book.id {
                db.update_book_sync_fields(
                    &existing.id,
                    "synced",
                    &resolved,
                    Some(&target_str),
                    Some(&hash),
                    Some(file_size),
                )?;
                let _ = db.delete_book_from_sync(&book.id);
                db.mark_sync_dirty();
                return db
                    .get_book(&existing.id)?
                    .ok_or_else(|| anyhow!("同步后读取书籍失败"));
            }
        }
    }
    db.update_book_sync_fields(
        &book.id,
        "synced",
        &resolved,
        Some(&target_str),
        Some(&hash),
        Some(file_size),
    )?;
    if book.file_hash.is_empty() {
        db.mark_sync_dirty();
    }
    db.get_book(&book.id)?
        .ok_or_else(|| anyhow!("下载后读取书籍失败"))
}
