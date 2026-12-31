/**
 * [INPUT]: test_state 提供隔离数据库。同步测试共用 TEST_SYNC_LOCK，避免争用进程内同步标记。
 * [OUTPUT]: 核对书籍划线上传和损坏书目重试。测试已接收回执和隔离检查清理。接收移动书单和想读，排除微信关联。验证移动设备分组、原件下载、字幕和独立密钥备份。验证换目录时撤销书页和快捷提示词授权。核对听读授权、WebDAV 传输和旧文件重放。End-to-end offline integration tests covering RFC 4918 WebDAV, Nutstore 429 retry, two-device semantic merge (books/covers/progress/bookmarks/highlights/chats/drafts), on-demand download, manual remote book discovery, deletion tombstones, and 1-request ETag fast path
 * [POS]: Test module included under #[cfg(test)] in book_webdav.rs
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use super::*;
use crate::book_db::{BookBookmark, BookChatSession, BookChatTurn};
use crate::test_state::make_test_state;
use parking_lot::Mutex;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Default)]
struct MockDavStore {
    dirs: BTreeSet<String>,
    files: BTreeMap<String, (Vec<u8>, String)>, // path -> (bytes, etag)
    etag_seq: usize,
    fail_429_once: bool,
    request_count: usize,
}

impl MockDavStore {
    fn next_etag(&mut self) -> String {
        self.etag_seq += 1;
        format!("\"etag-{}\"", self.etag_seq)
    }
}

async fn spawn_mock_webdav(
    expected_user: &str,
    expected_pass: &str,
) -> (String, Arc<Mutex<MockDavStore>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let store = Arc::new(Mutex::new(MockDavStore::default()));
    {
        let mut s = store.lock();
        s.dirs.insert("/dav".to_string());
    }
    let expected_auth = format!(
        "Basic {}",
        base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            format!("{expected_user}:{expected_pass}")
        )
    );

    let store_clone = Arc::clone(&store);
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let store = Arc::clone(&store_clone);
            let auth = expected_auth.clone();
            tokio::spawn(async move {
                loop {
                    let mut header_buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end = loop {
                        match stream.read(&mut tmp).await {
                            Ok(0) => return,
                            Ok(n) => {
                                header_buf.extend_from_slice(&tmp[..n]);
                                if let Some(pos) =
                                    header_buf.windows(4).position(|w| w == b"\r\n\r\n")
                                {
                                    break pos + 4;
                                }
                            }
                            Err(_) => return,
                        }
                    };
                    let header_str = String::from_utf8_lossy(&header_buf[..header_end]).to_string();
                    let mut lines = header_str.lines();
                    let Some(req_line) = lines.next() else {
                        return;
                    };
                    let mut parts = req_line.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let raw_target = parts.next().unwrap_or("/").to_string();

                    let mut content_len = 0usize;
                    let mut req_auth = String::new();
                    let mut depth = "1".to_string();
                    for line in lines {
                        if let Some((k, v)) = line.split_once(':') {
                            match k.trim().to_ascii_lowercase().as_str() {
                                "content-length" => {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                                "authorization" => req_auth = v.trim().to_string(),
                                "depth" => depth = v.trim().to_string(),
                                _ => {}
                            }
                        }
                    }

                    let mut body = header_buf[header_end..].to_vec();
                    while body.len() < content_len {
                        match stream.read(&mut tmp).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => body.extend_from_slice(&tmp[..n]),
                        }
                    }
                    body.truncate(content_len);

                    let decoded_path = urlencoding::decode(raw_target.split('?').next().unwrap_or("/"))
                        .map(|c| c.into_owned())
                        .unwrap_or_else(|_| raw_target.clone());
                    let norm_path = {
                        let t = decoded_path.trim_end_matches('/');
                        if t.is_empty() { "/".to_string() } else { t.to_string() }
                    };

                    let (status_line, extra_hdrs, resp_body) = {
                        let mut st = store.lock();
                        st.request_count += 1;
                        if req_auth != auth {
                            ("401 Unauthorized", vec![], Vec::new())
                        } else if st.fail_429_once {
                            st.fail_429_once = false;
                            (
                                "429 Too Many Requests",
                                vec![("Retry-After".to_string(), "1".to_string())],
                                Vec::new(),
                            )
                        } else {
                            match method.as_str() {
                                "MKCOL" => {
                                    if st.dirs.contains(&norm_path) {
                                        ("405 Method Not Allowed", vec![], Vec::new())
                                    } else {
                                        st.dirs.insert(norm_path);
                                        ("201 Created", vec![], Vec::new())
                                    }
                                }
                                "PUT" => {
                                    let etag = st.next_etag();
                                    st.files.insert(norm_path, (body, etag.clone()));
                                    ("201 Created", vec![("ETag".to_string(), etag)], Vec::new())
                                }
                                "GET" => {
                                    // Simulate strict Nutstore behavior: reject dot-prefixed segments & return 409 when parent dir doesn't exist
                                    let parent = norm_path.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
                                    if norm_path.split('/').any(|s| s.starts_with('.')) {
                                        ("409 Conflict", vec![], Vec::new())
                                    } else if let Some((bytes, etag)) = st.files.get(&norm_path) {
                                        (
                                            "200 OK",
                                            vec![("ETag".to_string(), etag.clone())],
                                            bytes.clone(),
                                        )
                                    } else if !parent.is_empty() && !st.dirs.contains(parent) {
                                        ("409 Conflict", vec![], Vec::new())
                                    } else {
                                        ("404 Not Found", vec![], Vec::new())
                                    }
                                }
                                "HEAD" => {
                                    let parent = norm_path.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
                                    if let Some((bytes, etag)) = st.files.get(&norm_path) {
                                        (
                                            "200 OK",
                                            vec![
                                                ("ETag".to_string(), etag.clone()),
                                                (
                                                    "Content-Length".to_string(),
                                                    bytes.len().to_string(),
                                                ),
                                            ],
                                            Vec::new(),
                                        )
                                    } else if !parent.is_empty() && !st.dirs.contains(parent) {
                                        ("409 Conflict", vec![], Vec::new())
                                    } else {
                                        ("404 Not Found", vec![], Vec::new())
                                    }
                                }
                                "DELETE" => {
                                    st.files.remove(&norm_path);
                                    st.dirs.remove(&norm_path);
                                    ("204 No Content", vec![], Vec::new())
                                }
                                "PROPFIND" => {
                                    if !st.dirs.contains(&norm_path) && !st.files.contains_key(&norm_path) {
                                        ("404 Not Found", vec![], Vec::new())
                                    } else {
                                        let mut xml = String::from(
                                            r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">"#,
                                        );
                                        let enc_self = norm_path
                                            .split('/')
                                            .map(|s| urlencoding::encode(s).into_owned())
                                            .collect::<Vec<_>>()
                                            .join("/");
                                        xml.push_str(&format!(
                                            "<D:response><D:href>{enc_self}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
                                        ));
                                        if depth != "0" {
                                            let prefix = format!("{norm_path}/");
                                            for d in &st.dirs {
                                                if let Some(rest) = d.strip_prefix(&prefix) {
                                                    if !rest.is_empty() && !rest.contains('/') {
                                                        let enc = d
                                                            .split('/')
                                                            .map(|s| urlencoding::encode(s).into_owned())
                                                            .collect::<Vec<_>>()
                                                            .join("/");
                                                        xml.push_str(&format!(
                                                            "<D:response><D:href>{enc}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
                                                        ));
                                                    }
                                                }
                                            }
                                            for (f, (bytes, etag)) in &st.files {
                                                if let Some(rest) = f.strip_prefix(&prefix) {
                                                    if !rest.is_empty() && !rest.contains('/') {
                                                        let enc = f
                                                            .split('/')
                                                            .map(|s| urlencoding::encode(s).into_owned())
                                                            .collect::<Vec<_>>()
                                                            .join("/");
                                                        xml.push_str(&format!(
                                                            "<D:response><D:href>{enc}</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>{}</D:getcontentlength><D:getetag>{etag}</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
                                                            bytes.len()
                                                        ));
                                                    }
                                                }
                                            }
                                        }
                                        xml.push_str("</D:multistatus>");
                                        (
                                            "207 Multi-Status",
                                            vec![(
                                                "Content-Type".to_string(),
                                                "application/xml; charset=utf-8".to_string(),
                                            )],
                                            xml.into_bytes(),
                                        )
                                    }
                                }
                                _ => ("405 Method Not Allowed", vec![], Vec::new()),
                            }
                        }
                    };

                    let mut resp = format!("HTTP/1.1 {status_line}\r\n");
                    let has_len = extra_hdrs
                        .iter()
                        .any(|(k, _)| k.eq_ignore_ascii_case("content-length"));
                    for (k, v) in extra_hdrs {
                        resp.push_str(&format!("{k}: {v}\r\n"));
                    }
                    if !has_len {
                        resp.push_str(&format!("Content-Length: {}\r\n", resp_body.len()));
                    }
                    resp.push_str("Connection: close\r\n\r\n");
                    let _ = stream.write_all(resp.as_bytes()).await;
                    if !resp_body.is_empty() && method != "HEAD" {
                        let _ = stream.write_all(&resp_body).await;
                    }
                    return;
                }
            });
        }
    });

    (format!("http://127.0.0.1:{}/dav", addr.port()), store)
}

static COUNTER: AtomicUsize = AtomicUsize::new(1);

fn add_sample_book(state: &SipState, name: &str, bytes: &[u8]) -> BookItem {
    let db = state.book_db.lock();
    let books_dir = db.books_dir();
    std::fs::create_dir_all(&books_dir).unwrap();
    let file_path = books_dir.join(name);
    std::fs::write(&file_path, bytes).unwrap();
    let hash = sha256_bytes(bytes);
    let now = chrono::Utc::now().timestamp_millis();
    let id = format!("book:test:{}", COUNTER.fetch_add(1, Ordering::SeqCst));
    let cover_path = db.covers_dir().join(format!("{}.jpg", id.replace(':', "_")));
    std::fs::write(&cover_path, b"\xFF\xD8\xFF\xE0FAKEJPGCOVERDATA1234567890").unwrap();
    let book = BookItem {
        id,
        file_path: file_path.to_string_lossy().to_string(),
        file_name: name.to_string(),
        format: "epub".to_string(),
        file_size: bytes.len() as i64,
        file_hash: hash,
        title: "测试书籍".to_string(),
        author: "测试作者".to_string(),
        language: "zh".to_string(),
        cover_path: Some(cover_path.to_string_lossy().to_string()),
        status: "reading".to_string(),
        progress_fraction: 0.42,
        last_cfi: "epubcfi(/6/8!/4/2)".to_string(),
        last_page: 42,
        total_pages: 100,
        current_chapter: "第三章".to_string(),
        reading_seconds: 600,
        is_starter: false,
        starter_id: None,
        linked_only: false,
        source_tag: "local".to_string(),
        added_at: now - 10_000,
        last_read_at: now - 5_000,
        highlight_count: 0,
        description: "一本好书".to_string(),
        tags: "技术".to_string(),
        publisher: String::new(),
        isbn: String::new(),
        rating: 9.0,
        audio_path: String::new(),
        sync_status: "local".to_string(),
        remote_path: String::new(),
        meta_updated_at: now - 5_000,
        serial_meta: None,
    };
    db.upsert_book(&book).unwrap();
    book
}

static TEST_SYNC_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn webdav_end_to_end_two_devices_merge_on_demand_and_discovery() {
    let _serial = TEST_SYNC_LOCK.lock();
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let state_a = make_test_state(dir_a.path());
    let state_b = make_test_state(dir_b.path());

    let (base_url, store) = state_a.rt.block_on(spawn_mock_webdav("alice", "app-secret"));

    // Configure both devices
    for st in [&state_a, &state_b] {
        webdav_save_config(
            st,
            &json!({
                "enabled": true,
                "preset": "nutstore",
                "url": base_url,
                "remoteDir": "/SipBooks",
                "username": "alice",
                "password": "app-secret",
                "autoSync": true,
                "onDemandDownload": true
            }),
        )
        .unwrap();
    }

    // Test 429 retry resilience during connection test
    store.lock().fail_429_once = true;
    let test_res = state_a
        .rt
        .block_on(webdav_test_connection(&state_a, &json!({})))
        .unwrap();
    assert_eq!(test_res["ok"], true);

    // Device A creates a book with bookmark, highlight, AI chat, and draft
    let book_a = add_sample_book(&state_a, "深入理解 系统.epub", b"PK\x03\x04EPUB-CONTENT-BOOK-A");
    state_a
        .book_db
        .lock()
        .add_bookmark(&BookBookmark {
            id: "bm-a".into(),
            book_id: book_a.id.clone(),
            label: "精彩页".into(),
            cfi: "epubcfi(/6/8!/4/2)".into(),
            page: 42,
            fraction: 0.42,
            chapter: "第三章".into(),
            created_at: 1000,
        })
        .unwrap();
    state_a
        .rss_db
        .lock()
        .insert_highlight(&HighlightItem {
            id: "hl-a".into(),
            source_kind: "book".into(),
            source_id: book_a.id.clone(),
            source_title: book_a.title.clone(),
            source_author: book_a.author.clone(),
            source_url: format!("sip://book/{}", book_a.id),
            quote_orig: "简单是复杂度的最高形式".into(),
            quote_zh: String::new(),
            note: "设备A笔记".into(),
            time_label: "第三章".into(),
            timestamp_sec: None,
            created_at: 1000,
            color: "amber".into(),
            tags: vec![],
            anchor_json: "{\"cfi\":\"epubcfi(/6/8!/4/2)\"}".into(),
            position_order: 0.42,
            external_id: String::new(),
            color_updated_at: 0,
            range_updated_at: 0,
        })
        .unwrap();
    state_a
        .book_db
        .lock()
        .save_chat(&BookChatSession {
            id: "chat-a".into(),
            book_id: book_a.id.clone(),
            title: "核心问题".into(),
            turns: vec![BookChatTurn {
                role: "user".into(),
                content: "总结第三章".into(),
                model: None,
                source_quote: None,
                source_label: None,
                source_cfi: None,
                source_page: None,
                sources: Vec::new(),
                interrupted: false,
                created_at: 1000,
            }],
            updated_at: 1000,
        })
        .unwrap();
    state_a
        .book_db
        .lock()
        .save_draft_with_ts(&book_a.id, "设备A草稿", 1000)
        .unwrap();

    // Sync Device A → uploads book, cover, state
    let rep_a = state_a
        .rt
        .block_on(webdav_sync_now(&state_a, true))
        .unwrap();
    assert_eq!(rep_a["report"]["uploadedBooks"], 1);

    // 直接检查 v2 副本，避免旧版合并掩盖划线漏传。
    let notes = {
        let st = store.lock();
        let suffix = format!("/book_notes/{}.json.gz", book_a.file_hash);
        let (_, (gz, _)) = st.files.iter().find(|(path, _)| path.ends_with(&suffix)).unwrap();
        sip_sync_core::decode_json_gz::<sip_sync_core::BookNotesDomain>(gz, 1024 * 1024).unwrap()
    };
    assert!(notes.highlights.contains_key("hl-a"), "v2 副本缺少书内划线");

    // Also drop a manual book directly into WebDAV root (simulating user NAS/Alist folder)
    {
        let mut st = store.lock();
        let etag = st.next_etag();
        st.files.insert(
            "/dav/SipBooks/网盘已有电子书.epub".to_string(),
            (b"PK\x03\x04MANUAL-REMOTE-EPUB".to_vec(), etag),
        );
    }

    // Sync Device B → receives book_a as cloud_only + discovers manually dropped book
    let rep_b = state_b
        .rt
        .block_on(webdav_sync_now(&state_b, true))
        .unwrap();
    assert_eq!(rep_b["report"]["cloudAdded"], 2);
    assert_eq!(rep_b["report"]["discoveredRemote"], 1);

    let book_b = state_b
        .book_db
        .lock()
        .find_by_hash(&book_a.file_hash)
        .unwrap()
        .expect("Device B should have synced book_a");
    assert_eq!(book_b.sync_status, "cloud_only");
    assert!(book_b.cover_path.is_some());
    assert_eq!(state_b.book_db.lock().list_bookmarks(&book_b.id).unwrap().len(), 1);
    assert_eq!(state_b.book_db.lock().list_chats(&book_b.id).unwrap().len(), 1);
    assert_eq!(state_b.book_db.lock().get_draft(&book_b.id), "设备A草稿");
    let b_hls: Vec<_> = state_b
        .rss_db
        .lock()
        .list_highlights(Some("book"), None)
        .unwrap()
        .into_iter()
        .filter(|h| h.source_id == book_b.id)
        .collect();
    assert_eq!(b_hls.len(), 1);
    assert_eq!(b_hls[0].note, "设备A笔记");

    // On-demand download on Device B (both indexed cloud book & manually dropped book)
    let downloaded_b = state_b
        .rt
        .block_on(ensure_book_downloaded(&state_b, &book_b.id))
        .unwrap();
    assert_eq!(downloaded_b.sync_status, "synced");
    assert!(Path::new(&downloaded_b.file_path).is_file());

    let manual_book = state_b
        .book_db
        .lock()
        .find_by_remote_path("网盘已有电子书.epub")
        .unwrap()
        .expect("Manually dropped book should be discovered");
    assert_eq!(manual_book.sync_status, "cloud_only");
    let downloaded_manual = state_b
        .rt
        .block_on(ensure_book_downloaded(&state_b, &manual_book.id))
        .unwrap();
    assert_eq!(downloaded_manual.sync_status, "synced");
    assert!(!downloaded_manual.file_hash.is_empty());

    // Concurrent edits on both A and B (zero-conflict merge)
    state_a
        .rss_db
        .lock()
        .insert_highlight(&HighlightItem {
            id: "hl-a2".into(),
            source_kind: "book".into(),
            source_id: book_a.id.clone(),
            source_title: book_a.title.clone(),
            source_author: book_a.author.clone(),
            source_url: format!("sip://book/{}", book_a.id),
            quote_orig: "设备A新增划线".into(),
            quote_zh: String::new(),
            note: String::new(),
            time_label: "第四章".into(),
            timestamp_sec: None,
            created_at: 2000,
            color: "sky".into(),
            tags: vec![],
            anchor_json: "{\"cfi\":\"a2\"}".into(),
            position_order: 0.5,
            external_id: String::new(),
            color_updated_at: 0,
            range_updated_at: 0,
        })
        .unwrap();
    state_a.book_db.lock().mark_sync_dirty();

    state_b
        .book_db
        .lock()
        .update_book_progress(&book_b.id, "epubcfi(/6/14!/4/2)", 0.78, 78, 100, "第七章", 300)
        .unwrap();
    state_b
        .rss_db
        .lock()
        .insert_highlight(&HighlightItem {
            id: "hl-b1".into(),
            source_kind: "book".into(),
            source_id: book_b.id.clone(),
            source_title: book_b.title.clone(),
            source_author: book_b.author.clone(),
            source_url: format!("sip://book/{}", book_b.id),
            quote_orig: "设备B新增划线".into(),
            quote_zh: String::new(),
            note: "B的想法".into(),
            time_label: "第七章".into(),
            timestamp_sec: None,
            created_at: 2500,
            color: "emerald".into(),
            tags: vec![],
            anchor_json: "{\"cfi\":\"b1\"}".into(),
            position_order: 0.78,
            external_id: String::new(),
            color_updated_at: 0,
            range_updated_at: 0,
        })
        .unwrap();
    state_b
        .book_db
        .lock()
        .save_draft_with_ts(&book_b.id, "设备B更新草稿", 5000)
        .unwrap();
    // Delete bm-a on Device B (tombstone test)
    state_b.book_db.lock().delete_bookmark("bm-a").unwrap();

    // Sync B then A then B
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();

    // Verify both A and B converged with ZERO data loss
    let final_a = state_a.book_db.lock().get_book(&book_a.id).unwrap().unwrap();
    assert!((final_a.progress_fraction - 0.78).abs() < 0.001);
    assert_eq!(final_a.reading_seconds, 900); // 600 + 300
    assert_eq!(state_a.book_db.lock().get_draft(&book_a.id), "设备B更新草稿");
    assert_eq!(state_a.book_db.lock().list_bookmarks(&book_a.id).unwrap().len(), 0); // tombstone propagated!
    let final_a_hls: Vec<_> = state_a
        .rss_db
        .lock()
        .list_highlights(Some("book"), None)
        .unwrap()
        .into_iter()
        .filter(|h| h.source_id == book_a.id)
        .collect();
    assert_eq!(final_a_hls.len(), 3); // hl-a + hl-a2 + hl-b1 all preserved!
    // v2 传输不含章节和链接，同步后本机仍须保留。
    for (id, chapter) in [("hl-a", "第三章"), ("hl-a2", "第四章"), ("hl-b1", "第七章")] {
        let hl = final_a_hls.iter().find(|h| h.id == id).unwrap();
        assert_eq!(hl.time_label, chapter, "{id}");
        assert!(hl.source_url.starts_with("sip://book/"), "{id}");
    }

    // Idle fast-path test: only 1 HEAD request when v1-only scopes are clean & ETag matches
    let mut v1_only = load_config(&state_a.book_db.lock()).scopes;
    v1_only.transcripts = false;
    v1_only.clips = false;
    v1_only.ai_config = false;
    v1_only.api_keys = false;
    v1_only.quick_prompts = false;
    v1_only.page_points = false;
    v1_only.podcast_continuity = false;
    webdav_save_config(&state_a, &json!({ "scopes": v1_only })).unwrap();
    state_a.rt.block_on(webdav_sync_now(&state_a, false)).unwrap();
    let before_reqs = store.lock().request_count;
    let fast_rep = state_a
        .rt
        .block_on(webdav_sync_now(&state_a, false))
        .unwrap();
    assert_eq!(fast_rep["report"]["upToDate"], true, "{fast_rep}");
    assert_eq!(store.lock().request_count - before_reqs, 1);

    // Release local cache test
    let released = state_b.book_db.lock().release_local_book_file(&book_b.id).unwrap();
    assert_eq!(released.sync_status, "cloud_only");
    assert!(released.file_path.is_empty());

    // Manual dropped book downloaded on Device B must NOT be re-uploaded as duplicate on next sync
    let rep_b2 = state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    assert_eq!(rep_b2["report"]["uploadedBooks"], 0);

    // Pasting full URL ending with /SipBooks must not double-append /SipBooks/SipBooks
    let dup_client = WebDavClient::new(&format!("{base_url}/SipBooks"), "/SipBooks", "alice", "app-secret").unwrap();
    let dup_res = state_a.rt.block_on(dup_client.test_connection()).unwrap();
    assert!(!dup_res.entries.is_empty());

    // Disconnect clears config without removing local books
    let disc = webdav_disconnect(&state_b).unwrap();
    assert_eq!(disc["configured"], false);
    assert!(state_b.book_db.lock().get_book(&book_b.id).unwrap().is_some());
}

#[test]
fn local_cloud_folder_sync_zero_password_and_webdav_layout_compatible() {
    let _serial = TEST_SYNC_LOCK.lock();
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let cloud_dir = tempfile::tempdir().unwrap();
    let sync_root = cloud_dir.path().join("SipBooks");

    let state_a = make_test_state(dir_a.path());
    let state_b = make_test_state(dir_b.path());

    for st in [&state_a, &state_b] {
        webdav_save_config(
            st,
            &json!({
                "enabled": true,
                "mode": "folder",
                "localFolder": sync_root.to_string_lossy().to_string(),
                "localFolderLabel": "iCloud 云盘",
                "autoSync": true,
                "onDemandDownload": true
            }),
        )
        .unwrap();
    }

    let test_res = state_a
        .rt
        .block_on(webdav_test_connection(&state_a, &json!({})))
        .unwrap();
    assert_eq!(test_res["ok"], true);
    assert!(sync_root.is_dir());

    let book_a = add_sample_book(&state_a, "iCloud 测试书.epub", b"PK\x03\x04ICLOUD-EPUB");
    let rep_a = state_a
        .rt
        .block_on(webdav_sync_now(&state_a, true))
        .unwrap();
    assert_eq!(rep_a["report"]["uploadedBooks"], 1);
    // Exact same _sip/index.json + readable book file layout as WebDAV (Nutstore-safe, no leading dot)
    assert!(sync_root.join("_sip/index.json").is_file());
    assert!(sync_root.join("iCloud 测试书.epub").is_file());

    // Device B syncs with zero password and gets cloud_only book + cover + progress
    let rep_b = state_b
        .rt
        .block_on(webdav_sync_now(&state_b, true))
        .unwrap();
    assert_eq!(rep_b["report"]["cloudAdded"], 1);

    let book_b = state_b
        .book_db
        .lock()
        .find_by_hash(&book_a.file_hash)
        .unwrap()
        .expect("Device B should receive iCloud folder book");
    assert_eq!(book_b.sync_status, "cloud_only");
    let dl = state_b
        .rt
        .block_on(ensure_book_downloaded(&state_b, &book_b.id))
        .unwrap();
    assert_eq!(dl.sync_status, "synced");
    assert!(Path::new(&dl.file_path).is_file());

    // Browse nested subfolder & pick a single book on demand
    std::fs::create_dir_all(sync_root.join("历史")).unwrap();
    std::fs::write(sync_root.join("历史/资治通鉴.epub"), b"PK\x03\x04HISTORY-BOOK-1").unwrap();
    std::fs::write(sync_root.join("历史/宋史.epub"), b"PK\x03\x04HISTORY-BOOK-2").unwrap();

    let root_listing = state_b.rt.block_on(webdav_browse_dir(&state_b, "")).unwrap();
    let root_items = root_listing["items"].as_array().unwrap();
    assert!(root_items.iter().any(|i| i["name"] == "历史" && i["isDir"] == true));

    let sub_listing = state_b.rt.block_on(webdav_browse_dir(&state_b, "历史")).unwrap();
    let sub_items = sub_listing["items"].as_array().unwrap();
    assert_eq!(sub_items.len(), 2);
    assert_eq!(sub_items[0]["inLibrary"], false);

    // Pick only 资治通鉴.epub and download immediately
    let picked = state_b
        .rt
        .block_on(webdav_import_remote_items(
            &state_b,
            vec![RemotePickItem {
                rel_path: "历史/资治通鉴.epub".to_string(),
                name: "资治通鉴.epub".to_string(),
                size: 18,
            }],
            true,
        ))
        .unwrap();
    assert_eq!(picked["importedCount"], 1);
    assert!(state_b.book_db.lock().find_by_remote_path("历史/资治通鉴.epub").unwrap().is_some());
    assert!(state_b.book_db.lock().find_by_remote_path("历史/宋史.epub").unwrap().is_none());

    // Re-browse marks picked book as inLibrary = true
    let sub_after = state_b.rt.block_on(webdav_browse_dir(&state_b, "历史")).unwrap();
    let zztj = sub_after["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["name"] == "资治通鉴.epub")
        .unwrap();
    assert_eq!(zztj["inLibrary"], true);

    // Enable scanSubfolders -> sync automatically discovers remaining subfolder book 宋史.epub
    webdav_save_config(&state_b, &json!({ "scanSubfolders": true })).unwrap();
    let sub_rep = state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    assert_eq!(sub_rep["report"]["discoveredRemote"], 1);
    assert!(state_b.book_db.lock().find_by_remote_path("历史/宋史.epub").unwrap().is_some());
}

#[test]
fn full_app_two_devices_sync_all_domains_merge_and_tombstones() {
    let _serial = TEST_SYNC_LOCK.lock();
    use crate::rss_db::PersonalFeed;
    use subcast_core::{db as media_db, model::Show, vocab};

    let sync_root = tempfile::tempdir().unwrap();
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let state_a = make_test_state(dir_a.path());
    let state_b = make_test_state(dir_b.path());

    for st in [&state_a, &state_b] {
        webdav_save_config(
            st,
            &json!({
                "enabled": true,
                "mode": "folder",
                "localFolder": sync_root.path().to_string_lossy(),
                "localFolderLabel": "iCloud 云盘",
                "autoSync": true,
                "onDemandDownload": true
            }),
        )
        .unwrap();
    }

    let now = chrono::Utc::now().timestamp_millis();

    // ── Device A seeds all 6 non-book domains ───────────────────────────────
    {
        let rss = state_a.rss_db.lock();
        // 1. Personal RSS feed + folder
        rss.upsert_personal_feed(&PersonalFeed {
            id: "feed-a1".into(),
            title: "乔木博客".into(),
            url: "https://blog.qiaomu.ai/rss.xml".into(),
            group_name: "AI 精选".into(),
            site_url: Some("https://blog.qiaomu.ai".into()),
            updated_at: now - 10_000,
            created_at: now - 10_000,
            feed_kind: "rss".into(),
            ..Default::default()
        })
        .unwrap();
        rss.create_feed_folder("AI 精选").unwrap();

        // 2. Reading state + bookmark
        rss.set_read("art-1", true).unwrap();
        rss.set_bookmark("art-1", true).unwrap();

        // 3. Non-book highlight (article)
        rss.insert_highlight(&HighlightItem {
            id: "hl-art-1".into(),
            source_kind: "article".into(),
            source_id: "art-1".into(),
            source_title: "Agent Architecture".into(),
            source_author: "Joe".into(),
            source_url: "https://blog.qiaomu.ai/agent".into(),
            quote_orig: "Simplicity is the highest form of complexity.".into(),
            quote_zh: "简单是复杂度的最高形式。".into(),
            note: "来自 Mac 的划线笔记".into(),
            time_label: String::new(),
            timestamp_sec: None,
            created_at: now - 8_000,
            color: "amber".into(),
            tags: vec!["AI".into()],
            anchor_json: "{}".into(),
            position_order: 0.1,
            external_id: String::new(),
            color_updated_at: 0,
            range_updated_at: 0,
        })
        .unwrap();

        // 4. Known word + AI Reading Memory
        rss.add_known_word("ubiquitous").unwrap();
        let mut settings = rss.get_sip_settings();
        settings.ai_memory_markdown = "# 我的阅读偏好\n- 关注 AI Agent 架构".into();
        rss.save_sip_settings(&settings).unwrap();
    }

    // 5. Media show on Device A
    {
        let conn = state_a.subcast.db.lock();
        media_db::upsert_show(
            &conn,
            &Show {
                id: "show-a1".into(),
                kind: "podcast".into(),
                title: "Next Token".into(),
                author: Some("Joe".into()),
                cover: None,
                feed_url: "https://nexttoken.tv/feed.xml".into(),
                link: Some("https://nexttoken.tv".into()),
                description: None,
                updated_at: now - 10_000,
                unplayed: 0,
                new_count: 0,
            },
        )
        .unwrap();
    }

    // 6. Vocab word on Device A
    vocab::mutate_book(&state_a.subcast, |book| {
        let mut card = vocab::create_empty_card(now - 20_000);
        card.reps = 1;
        card.last_review = Some(now - 20_000);
        book.words.insert(
            "w-ephemeral".into(),
            vocab::Word {
                id: "w-ephemeral".into(),
                word: "ephemeral".into(),
                ipa: "/ɪˈfem.ər.əl/".into(),
                meaning: "短暂的".into(),
                ctx: None,
                tag: "GRE".into(),
                sentence: "Fame is ephemeral.".into(),
                sentence_zh: Some("名声转瞬即逝。".into()),
                episode_id: String::new(),
                episode_title: String::new(),
                show_title: None,
                start: 0.0,
                end: 0.0,
                added: now - 30_000,
                card,
                contexts: Vec::new(),
                source_url: None,
                forms: Vec::new(),
                familiarity: 0,
            },
        );
        Ok(())
    })
    .unwrap();

    // Sync A -> Cloud -> B
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    assert!(sync_root.path().join("_sip/sync/subscriptions.json").is_file());
    assert!(sync_root.path().join("_sip/sync/media_shows.json").is_file());
    assert!(sync_root.path().join("_sip/sync/reading_state.json").is_file());
    assert!(sync_root.path().join("_sip/sync/highlights.json").is_file());
    assert!(sync_root.path().join("_sip/sync/vocab.json").is_file());
    assert!(sync_root.path().join("_sip/sync/memory.json").is_file());

    let rep_b = state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    assert_eq!(rep_b["report"]["app"]["subscriptionsChangedLocal"], true);
    assert_eq!(rep_b["report"]["app"]["mediaShowsChangedLocal"], true);
    assert_eq!(rep_b["report"]["app"]["readingStateChangedLocal"], true);
    assert_eq!(rep_b["report"]["app"]["highlightsChangedLocal"], true);
    assert_eq!(rep_b["report"]["app"]["vocabChangedLocal"], true);
    assert_eq!(rep_b["report"]["app"]["memoryChangedLocal"], true);

    // Verify Device B received all 6 domains
    {
        let rss_b = state_b.rss_db.lock();
        let feeds_b = rss_b.list_personal_feeds().unwrap();
        assert_eq!(feeds_b.len(), 1);
        assert_eq!(feeds_b[0].url, "https://blog.qiaomu.ai/rss.xml");
        assert!(rss_b.list_feed_folders().contains(&"AI 精选".to_string()));
        assert_eq!(rss_b.list_all_read_state_recent(0, 100).unwrap().len(), 1);
        assert_eq!(rss_b.list_all_bookmarks_raw().unwrap().len(), 1);
        let hls_b = rss_b.list_all_non_book_highlights().unwrap();
        assert_eq!(hls_b.len(), 1);
        assert_eq!(hls_b[0].note, "来自 Mac 的划线笔记");
        assert!(rss_b.list_known_words().unwrap().contains(&"ubiquitous".to_string()));
        assert!(rss_b
            .get_sip_settings()
            .ai_memory_markdown
            .contains("AI Agent 架构"));
    }
    assert_eq!(media_db::list_shows(&state_b.subcast.db.lock()).unwrap().len(), 1);
    assert_eq!(vocab::load_book(&state_b.subcast).unwrap().words.len(), 1);

    // ── Device B mutates: review vocab (higher reps/newer), delete feed, delete highlight, edit memory ──
    vocab::mutate_book(&state_b.subcast, |book| {
        if let Some(w) = book.words.values_mut().next() {
            w.card.reps = 3;
            w.card.last_review = Some(now + 5_000);
        }
        Ok(())
    })
    .unwrap();
    {
        let rss_b = state_b.rss_db.lock();
        rss_b.delete_personal_feed("feed-a1").unwrap();
        rss_b.delete_highlight("hl-art-1").unwrap();
        let mut s_b = rss_b.get_sip_settings();
        s_b.ai_memory_markdown = "# 我的阅读偏好\n- 关注 AI Agent 架构\n- Windows 新增：本地同步".into();
        rss_b.save_sip_settings(&s_b).unwrap();
    }
    // Concurrently Device A ALSO edits MEMORY.md (simulating offline conflict)
    {
        let rss_a = state_a.rss_db.lock();
        let mut s_a = rss_a.get_sip_settings();
        s_a.ai_memory_markdown = "# 我的阅读偏好\n- 关注 AI Agent 架构\n- Mac 离线新增：播客精读".into();
        rss_a.save_sip_settings(&s_a).unwrap();
    }

    // B pushes, then A syncs
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();

    // Verify Device A: feed & highlight deleted via tombstones (no resurrection!), vocab has reps=3, MEMORY preserves both edits!
    {
        let rss_a = state_a.rss_db.lock();
        assert!(rss_a.list_personal_feeds().unwrap().is_empty());
        assert!(rss_a.list_all_non_book_highlights().unwrap().is_empty());
        let mem_a = rss_a.get_sip_settings().ai_memory_markdown;
        assert!(mem_a.contains("Windows 新增：本地同步"));
        assert!(mem_a.contains("Mac 离线新增：播客精读"));
    }
    let vbook_a = vocab::load_book(&state_a.subcast).unwrap();
    let w_a = vbook_a.words.values().next().unwrap();
    assert_eq!(w_a.card.reps, 3);

    // Idle sync on A hits fast-path (up_to_date = true)
    let idle = state_a.rt.block_on(webdav_sync_now(&state_a, false)).unwrap();
    assert_eq!(idle["report"]["upToDate"], true);
}

#[test]
fn media_show_resubscribe_clears_tombstone_and_reports_deltas() {
    let _serial = TEST_SYNC_LOCK.lock();
    use subcast_core::{
        db as media_db,
        model::{Episode, Segment, Show, Transcript},
    };

    let sync_root = tempfile::tempdir().unwrap();
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let state_a = make_test_state(dir_a.path());
    let state_b = make_test_state(dir_b.path());

    for st in [&state_a, &state_b] {
        webdav_save_config(
            st,
            &json!({
                "enabled": true,
                "mode": "folder",
                "localFolder": sync_root.path().to_string_lossy(),
                "localFolderLabel": "iCloud 云盘",
                "autoSync": true,
                "onDemandDownload": true
            }),
        )
        .unwrap();
    }

    let now = chrono::Utc::now().timestamp_millis();
    let mixed_url = "https://feeds.simplecast.com/JGE3yC0V";
    let show_id = "show-mixed-1";
    let show = Show {
        id: show_id.into(),
        kind: "podcast".into(),
        title: "Mixed Case Show".into(),
        author: Some("Host".into()),
        cover: Some("https://example.com/show.jpg".into()),
        feed_url: mixed_url.into(),
        link: Some("https://example.com".into()),
        description: None,
        updated_at: now - 10_000,
        unplayed: 0,
        new_count: 0,
    };

    // 1. Device A subscribes mixed-case show with 1 transcribed and 1 untranscribed episode
    {
        let mut conn = state_a.subcast.db.lock();
        media_db::upsert_show(&conn, &show).unwrap();
        media_db::upsert_episodes(
            &mut conn,
            &[
                Episode {
                    id: "ep-tr".into(),
                    show_id: show_id.into(),
                    guid: "g-tr".into(),
                    title: "Transcribed".into(),
                    published: Some(now - 20_000),
                    ..Default::default()
                },
                Episode {
                    id: "ep-plain".into(),
                    show_id: show_id.into(),
                    guid: "g-plain".into(),
                    title: "Plain".into(),
                    published: Some(now - 15_000),
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        media_db::save_transcript(
            &conn,
            &Transcript {
                episode_id: "ep-tr".into(),
                source: "asr".into(),
                language: "zh".into(),
                segments: vec![Segment {
                    speaker: None,
                    start: 0.0,
                    end: 1.0,
                    text: "hello".into(),
                    words: None,
                }],
            },
        )
        .unwrap();
    }
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();

    // 2. Device B syncs -> receives show & reports addedMediaShowIds
    let rep_b1 = state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    assert_eq!(rep_b1["report"]["app"]["mediaShowsChangedLocal"], true);
    assert_eq!(
        rep_b1["report"]["app"]["addedMediaShowIds"],
        json!([show_id])
    );
    assert_eq!(
        media_db::list_shows(&state_b.subcast.db.lock()).unwrap().len(),
        1
    );

    // 3. Device B deletes show and pushes tombstone
    {
        let conn = state_b.subcast.db.lock();
        media_db::delete_show(&conn, show_id, None).unwrap();
    }
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();

    // 4. Device A syncs -> removes show, reports removedMediaShowIds, keeps transcribed ep & show-json
    let rep_a1 = state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    assert_eq!(
        rep_a1["report"]["app"]["removedMediaShowIds"],
        json!([show_id])
    );
    {
        let conn = state_a.subcast.db.lock();
        assert!(media_db::list_shows(&conn).unwrap().is_empty());
        assert!(media_db::get_episode(&conn, "ep-tr").unwrap().is_some());
        assert!(media_db::get_episode(&conn, "ep-plain").unwrap().is_none());
        assert!(media_db::get_blob(&conn, show_id, "show-json").unwrap().is_some());
    }

    // 5. Device A re-subscribes the same show with a newer timestamp and syncs
    let resub_ts = now + 5_000;
    {
        let conn = state_a.subcast.db.lock();
        let mut resub = show.clone();
        resub.updated_at = resub_ts;
        media_db::upsert_show(&conn, &resub).unwrap();
    }
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    {
        let conn = state_a.subcast.db.lock();
        let rows = media_db::list_sync_subs(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].feed_url, mixed_url);
        assert_eq!(rows[0].deleted_at, None);
    }
    let remote_json: Value = serde_json::from_slice(
        &std::fs::read(sync_root.path().join("_sip/sync/media_shows.json")).unwrap(),
    )
    .unwrap();
    let lower_key = mixed_url.to_ascii_lowercase();
    assert!(remote_json["shows"].get(&lower_key).is_some());
    assert!(remote_json["deletedShows"].get(&lower_key).is_none());

    // Follow-up sync on A must NOT delete the show
    let rep_a2 = state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    assert_eq!(rep_a2["report"]["app"]["removedMediaShowIds"], json!([]));
    assert_eq!(
        media_db::list_shows(&state_a.subcast.db.lock()).unwrap().len(),
        1
    );

    // 6. Device B syncs -> receives re-subscribed show, reports addedMediaShowIds, clears local tombstone
    let rep_b2 = state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    assert_eq!(
        rep_b2["report"]["app"]["addedMediaShowIds"],
        json!([show_id])
    );
    {
        let conn = state_b.subcast.db.lock();
        assert_eq!(media_db::list_shows(&conn).unwrap().len(), 1);
        let rows = media_db::list_sync_subs(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].deleted_at, None);
    }
}

#[test]
fn all_domains_resubscribe_and_recreate_clear_tombstones() {
    let _serial = TEST_SYNC_LOCK.lock();
    use crate::rss_db::{HighlightItem, PersonalFeed};
    use subcast_core::vocab;

    let sync_root = tempfile::tempdir().unwrap();
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let state_a = make_test_state(dir_a.path());
    let state_b = make_test_state(dir_b.path());

    for st in [&state_a, &state_b] {
        webdav_save_config(
            st,
            &json!({
                "enabled": true,
                "mode": "folder",
                "localFolder": sync_root.path().to_string_lossy(),
                "localFolderLabel": "iCloud 云盘",
                "autoSync": true,
                "onDemandDownload": true
            }),
        )
        .unwrap();
    }

    let now = chrono::Utc::now().timestamp_millis();

    // Seed feed, folder, bookmark, highlight, vocab word, and known word on A
    {
        let rss = state_a.rss_db.lock();
        rss.upsert_personal_feed(&PersonalFeed {
            id: "feed-r1".into(),
            title: "Demo Feed".into(),
            url: "https://example.com/demo-feed.xml".into(),
            group_name: "精选".into(),
            site_url: Some("https://example.com".into()),
            updated_at: now - 10_000,
            created_at: now - 10_000,
            last_error: None,
            unread_count: 0,
            article_count: 0,
            latest_published_ts: 0,
            feed_kind: "rss".into(),
            platform: String::new(),
            handle: String::new(),
            avatar_url: None,
        })
        .unwrap();
        rss.create_feed_folder("AI 精选").unwrap();
        let _ = rss.set_kv("subscriptions_org_updated_at", &(now - 10_000).to_string());
        rss.upsert_bookmark_raw("art-bm-1", now - 10_000, None).unwrap();
        rss.insert_highlight(&HighlightItem {
            id: "hl-r1".into(),
            source_kind: "article".into(),
            source_id: "art-bm-1".into(),
            source_title: "Demo".into(),
            source_author: "Author".into(),
            source_url: "https://example.com/a".into(),
            quote_orig: "Hello world".into(),
            quote_zh: "你好世界".into(),
            note: "note 1".into(),
            time_label: String::new(),
            timestamp_sec: Some(0.0),
            created_at: now - 10_000,
            color: "amber".into(),
            tags: vec![],
            anchor_json: "{}".into(),
            position_order: 0.0,
            external_id: String::new(),
            color_updated_at: 0,
            range_updated_at: 0,
        })
        .unwrap();
        rss.upsert_known_word_raw("serendipity", now - 10_000).unwrap();
    }
    vocab::mutate_book(&state_a.subcast, |book| {
        let mut card = vocab::create_empty_card(now - 10_000);
        card.reps = 1;
        card.last_review = Some(now - 10_000);
        book.words.insert(
            "w-lucid".into(),
            vocab::Word {
                id: "w-lucid".into(),
                word: "lucid".into(),
                ipa: "/ˈluː.sɪd/".into(),
                meaning: "清晰的".into(),
                ctx: None,
                tag: String::new(),
                sentence: "A lucid explanation.".into(),
                sentence_zh: None,
                episode_id: String::new(),
                episode_title: String::new(),
                show_title: None,
                start: 0.0,
                end: 0.0,
                added: now - 10_000,
                card,
                contexts: Vec::new(),
                source_url: None,
                forms: Vec::new(),
                familiarity: 0,
            },
        );
        Ok(())
    })
    .unwrap();

    // Sync A -> Cloud -> B
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    let rep_b1 = state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    assert_eq!(rep_b1["report"]["app"]["addedPersonalFeedIds"], json!(["feed-r1"]));

    // Delete all of them on B
    {
        let rss = state_b.rss_db.lock();
        rss.delete_personal_feed("feed-r1").unwrap();
        rss.delete_feed_folder("AI 精选", false).unwrap();
        rss.record_sync_tombstone("folder", "AI 精选", now + 1_000).unwrap();
        rss.delete_bookmark_raw("art-bm-1").unwrap();
        rss.record_sync_tombstone("bookmark", "art-bm-1", now + 1_000).unwrap();
        rss.delete_highlight("hl-r1").unwrap();
        rss.record_sync_tombstone("highlight", "hl-r1", now + 1_000).unwrap();
        rss.remove_known_word_raw("serendipity").unwrap();
        rss.record_sync_tombstone("known_word", "serendipity", now + 1_000).unwrap();
        rss.record_sync_tombstone("vocab", "lucid", now + 1_000).unwrap();
        rss.record_sync_tombstone("vocab", "w-lucid", now + 1_000).unwrap();
    }
    vocab::mutate_book(&state_b.subcast, |book| {
        book.words.clear();
        Ok(())
    })
    .unwrap();
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();

    // Sync A -> receives deletions & reports removedPersonalFeedIds
    let rep_a1 = state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    assert_eq!(rep_a1["report"]["app"]["removedPersonalFeedIds"], json!(["feed-r1"]));

    // Re-create everything on A with newer timestamps
    let newer = now + 10_000;
    {
        let rss = state_a.rss_db.lock();
        rss.upsert_personal_feed(&PersonalFeed {
            id: "feed-r1".into(),
            title: "Demo Feed".into(),
            url: "https://example.com/demo-feed.xml".into(),
            group_name: "精选".into(),
            site_url: Some("https://example.com".into()),
            updated_at: newer,
            created_at: newer,
            last_error: None,
            unread_count: 0,
            article_count: 0,
            latest_published_ts: 0,
            feed_kind: "rss".into(),
            platform: String::new(),
            handle: String::new(),
            avatar_url: None,
        })
        .unwrap();
        rss.create_feed_folder("AI 精选").unwrap();
        let _ = rss.set_kv("subscriptions_org_updated_at", &newer.to_string());
        rss.upsert_bookmark_raw("art-bm-1", newer, None).unwrap();
        rss.insert_highlight(&HighlightItem {
            id: "hl-r1".into(),
            source_kind: "article".into(),
            source_id: "art-bm-1".into(),
            source_title: "Demo".into(),
            source_author: "Author".into(),
            source_url: "https://example.com/a".into(),
            quote_orig: "Hello world".into(),
            quote_zh: "你好世界".into(),
            note: "note 2".into(),
            time_label: String::new(),
            timestamp_sec: Some(0.0),
            created_at: newer,
            color: "amber".into(),
            tags: vec![],
            anchor_json: "{}".into(),
            position_order: 0.0,
            external_id: String::new(),
            color_updated_at: 0,
            range_updated_at: 0,
        })
        .unwrap();
        rss.upsert_known_word_raw("serendipity", newer).unwrap();
    }
    vocab::mutate_book(&state_a.subcast, |book| {
        let mut card = vocab::create_empty_card(newer);
        card.reps = 2;
        card.last_review = Some(newer);
        book.words.insert(
            "w-lucid".into(),
            vocab::Word {
                id: "w-lucid".into(),
                word: "lucid".into(),
                ipa: "/ˈluː.sɪd/".into(),
                meaning: "清晰的".into(),
                ctx: None,
                tag: String::new(),
                sentence: "A lucid explanation.".into(),
                sentence_zh: None,
                episode_id: String::new(),
                episode_title: String::new(),
                show_title: None,
                start: 0.0,
                end: 0.0,
                added: newer,
                card,
                contexts: Vec::new(),
                source_url: None,
                forms: Vec::new(),
                familiarity: 0,
            },
        );
        Ok(())
    })
    .unwrap();

    // Push A -> Cloud, verify tombstones cleared in cloud JSON
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    let subs_json: Value = serde_json::from_slice(
        &std::fs::read(sync_root.path().join("_sip/sync/subscriptions.json")).unwrap(),
    )
    .unwrap();
    assert!(subs_json["deletedFeedUrls"].get("https://example.com/demo-feed.xml").is_none());
    assert!(subs_json["deletedFeeds"].get("feed-r1").is_none());
    assert!(subs_json["deletedFolders"].get("AI 精选").is_none());

    let rs_json: Value = serde_json::from_slice(
        &std::fs::read(sync_root.path().join("_sip/sync/reading_state.json")).unwrap(),
    )
    .unwrap();
    assert!(rs_json["deletedBookmarks"].get("art-bm-1").is_none());

    let hl_json: Value = serde_json::from_slice(
        &std::fs::read(sync_root.path().join("_sip/sync/highlights.json")).unwrap(),
    )
    .unwrap();
    assert!(hl_json["deletedHighlights"].get("hl-r1").is_none());

    let vocab_json: Value = serde_json::from_slice(
        &std::fs::read(sync_root.path().join("_sip/sync/vocab.json")).unwrap(),
    )
    .unwrap();
    assert!(vocab_json["deletedWords"].get("lucid").is_none());
    assert!(vocab_json["deletedKnownWords"].get("serendipity").is_none());

    // B syncs -> receives all recreated items and clears local tombstones
    let rep_b2 = state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    assert_eq!(rep_b2["report"]["app"]["addedPersonalFeedIds"], json!(["feed-r1"]));
    {
        let rss = state_b.rss_db.lock();
        assert_eq!(rss.list_personal_feeds().unwrap().len(), 1);
        assert!(rss.list_feed_folders().contains(&"AI 精选".to_string()));
        assert_eq!(rss.list_all_bookmarks_raw().unwrap().len(), 1);
        assert_eq!(rss.list_all_non_book_highlights().unwrap().len(), 1);
        assert!(rss.list_known_words().unwrap().contains(&"serendipity".to_string()));
        assert!(rss.list_sync_tombstones("feed").is_empty());
        assert!(rss.list_sync_tombstones("feed_url").is_empty());
        assert!(rss.list_sync_tombstones("folder").is_empty());
        assert!(rss.list_sync_tombstones("bookmark").is_empty());
        assert!(rss.list_sync_tombstones("highlight").is_empty());
        assert!(rss.list_sync_tombstones("vocab").is_empty());
        assert!(rss.list_sync_tombstones("known_word").is_empty());
    }
    assert_eq!(vocab::load_book(&state_b.subcast).unwrap().words.len(), 1);
}

#[test]
fn two_level_folder_parents_sync_and_unnest_across_devices() {
    let _serial = TEST_SYNC_LOCK.lock();
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let sync_root = tempfile::tempdir().unwrap();
    let state_a = make_test_state(dir_a.path());
    let state_b = make_test_state(dir_b.path());
    for st in [&state_a, &state_b] {
        webdav_save_config(
            st,
            &json!({
                "enabled": true,
                "mode": "folder",
                "localFolder": sync_root.path().to_string_lossy(),
                "localFolderLabel": "iCloud 云盘",
                "autoSync": true,
                "onDemandDownload": true
            }),
        )
        .unwrap();
    }

    // Device A creates AI -> 播客 and syncs
    {
        let rss = state_a.rss_db.lock();
        rss.create_feed_folder("AI").unwrap();
        rss.create_feed_folder_with_parent("播客", Some("AI")).unwrap();
    }
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();

    // Device B syncs and receives the 2-level hierarchy
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    {
        let rss = state_b.rss_db.lock();
        assert_eq!(rss.get_feed_folder_parents().get("播客").map(String::as_str), Some("AI"));
    }

    // Device B unnests 播客 with newer org_updated_at and creates a new child 论文 under AI
    {
        let rss = state_b.rss_db.lock();
        rss.set_feed_folder_parent("播客", None).unwrap();
        rss.create_feed_folder_with_parent("论文", Some("AI")).unwrap();
        let newer = chrono::Utc::now().timestamp_millis() + 5_000;
        let _ = rss.set_kv("subscriptions_org_updated_at", &newer.to_string());
    }
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();

    // Device A syncs -> 播客 is unnested (not resurrected) and 论文 is nested under AI
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    {
        let rss = state_a.rss_db.lock();
        let parents = rss.get_feed_folder_parents();
        assert!(!parents.contains_key("播客"), "unnested folder must not resurrect");
        assert_eq!(parents.get("论文").map(String::as_str), Some("AI"));
    }
}

#[test]
fn single_side_recolor_survives_cross_device_app_sync_and_book_merge() {
    let _serial = TEST_SYNC_LOCK.lock();
    // 1. book_webdav::merge_book_state: both devices start with amber, A recolors to sky
    let base_hl = HighlightItem {
        id: "hl-book-sync-1".into(),
        source_kind: "book".into(),
        source_id: "book-1".into(),
        source_title: "Book".into(),
        source_author: "Author".into(),
        source_url: "sip://book/book-1?cfi=epubcfi(/6/4)&page=2".into(),
        quote_orig: "Shared quote".into(),
        quote_zh: String::new(),
        note: "Shared thought".into(),
        time_label: "第 2 页".into(),
        timestamp_sec: None,
        created_at: 1000,
        color: "amber".into(),
        tags: vec![],
        anchor_json: "{}".into(),
        position_order: 2.0,
        external_id: String::new(),
        color_updated_at: 0,
        range_updated_at: 0,
    };
    let mut recolored_hl = base_hl.clone();
    recolored_hl.color = "sky".into();
    recolored_hl.color_updated_at = 5000;

    let state_local_old = RemoteBookState {
        file_hash: "hash-1".into(),
        status: "reading".into(),
        progress_fraction: 0.2,
        last_cfi: String::new(),
        last_page: 2,
        total_pages: 100,
        current_chapter: String::new(),
        reading_seconds: 10,
        last_read_at: 1000,
        title: "Book".into(),
        author: "Author".into(),
        language: "zh".into(),
        description: String::new(),
        tags: String::new(),
        publisher: String::new(),
        isbn: String::new(),
        rating: 0.0,
        meta_updated_at: 1000,
        bookmarks: vec![],
        deleted_bookmarks: HashMap::new(),
        highlights: vec![base_hl.clone()],
        deleted_highlights: HashMap::new(),
        chats: vec![],
        deleted_chats: HashMap::new(),
        draft_text: String::new(),
        draft_updated_at: 0,
        updated_at: 1000,
    };
    let state_remote_new = RemoteBookState {
        highlights: vec![recolored_hl.clone()],
        updated_at: 5000,
        ..state_local_old.clone()
    };

    // B (old amber) merges A (recolored sky) -> sky wins
    let merged_b = merge_book_states(&state_local_old, &state_remote_new);
    assert_eq!(merged_b.highlights[0].color, "sky");
    assert_eq!(merged_b.highlights[0].color_updated_at, 5000);

    // A (recolored sky) merges B (old amber) -> sky still wins
    let merged_a = merge_book_states(&state_remote_new, &state_local_old);
    assert_eq!(merged_a.highlights[0].color, "sky");
    assert_eq!(merged_a.highlights[0].color_updated_at, 5000);

    // Same color with newer color_updated_at (e.g. amber -> sky -> amber) must change state_signature
    // so neither the local fast-path nor remote write check skips uploading the newer version.
    let mut same_color_newer_ver = base_hl.clone();
    same_color_newer_ver.color = "amber".into();
    same_color_newer_ver.color_updated_at = 9000;
    let state_same_color_newer = RemoteBookState {
        highlights: vec![same_color_newer_ver],
        ..state_local_old.clone()
    };
    assert_ne!(
        state_signature(&state_local_old),
        state_signature(&state_same_color_newer),
        "state_signature must include color_updated_at for same-color version bumps"
    );

    // 2. app_sync end-to-end two-device folder sync: A & B both have amber; A recolors to sky,
    //    syncs, then B syncs without editing -> B adopts sky and does not overwrite A with amber.
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let sync_root = tempfile::tempdir().unwrap();
    let state_a = crate::test_state::make_test_state(dir_a.path());
    let state_b = crate::test_state::make_test_state(dir_b.path());
    for st in [&state_a, &state_b] {
        webdav_save_config(
            st,
            &serde_json::json!({
                "enabled": true,
                "mode": "folder",
                "localFolder": sync_root.path().to_string_lossy(),
                "localFolderLabel": "iCloud 云盘",
                "autoSync": true,
                "onDemandDownload": true
            }),
        )
        .unwrap();
    }

    let art_hl = HighlightItem {
        id: "hl-app-sync-1".into(),
        source_kind: "article".into(),
        source_id: "art-1".into(),
        source_title: "Article".into(),
        source_author: "Author".into(),
        source_url: "https://example.invalid/art-1".into(),
        quote_orig: "Sync quote".into(),
        quote_zh: String::new(),
        note: "Keep note".into(),
        time_label: String::new(),
        timestamp_sec: None,
        created_at: 2000,
        color: "amber".into(),
        tags: vec![],
        anchor_json: "{}".into(),
        position_order: 0.0,
        external_id: String::new(),
        color_updated_at: 0,
        range_updated_at: 0,
    };
    state_a.rss_db.lock().insert_highlight(&art_hl).unwrap();
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    assert_eq!(
        state_b.rss_db.lock().get_highlight(&art_hl.id).unwrap().unwrap().color,
        "amber"
    );

    // Device A recolors to sky and syncs
    crate::knowledge::update_highlight_color(&state_a, &art_hl.id, "sky").unwrap();
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();

    // Device B syncs (normal sync, no local edits) -> must adopt sky
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    assert_eq!(
        state_b.rss_db.lock().get_highlight(&art_hl.id).unwrap().unwrap().color,
        "sky"
    );

    // Device A syncs again -> must still be sky (not reverted to amber by B)
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    assert_eq!(
        state_a.rss_db.lock().get_highlight(&art_hl.id).unwrap().unwrap().color,
        "sky"
    );
}

#[test]
fn podcast_handoff_webdav_scope_and_replay() {
    let _serial = TEST_SYNC_LOCK.lock();
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let mac = make_test_state(a.path());
    let other = make_test_state(b.path());
    let (url, store) = mac.rt.block_on(spawn_mock_webdav("alice", "fixture"));
    for state in [&mac,&other] {
        webdav_save_config(state, &json!({
            "enabled":true, "mode":"webdav", "url":url,"remoteDir":"/SipBooks",
            "username":"alice","password":"fixture","autoSync":true,
            "scopes":{"books":false,"subscriptions":false,"mediaShows":false,
                "readingState":false,"highlights":false,"vocab":false,"memory":false,"settings":false,
                "podcastContinuity":false}
        })).unwrap();
        let c=state.subcast.db.lock();
        c.execute("INSERT INTO episodes(id,show_id,guid,title,duration,audio_url) VALUES('sample','show','g','sample',3600,'https://example.org/test.mp3')",[]).unwrap();
    }
    subcast_core::db::apply_sync_episode_raw(&mac.subcast.db.lock(),"sample",77.25,None,123456).unwrap();
    mac.rt.block_on(webdav_sync_now(&mac,true)).unwrap();
    assert!(!store.lock().files.keys().any(|k|k.contains("/v2/listening/")));
    for state in [&mac,&other] {
        let mut s=load_config(&state.book_db.lock()).scopes;
        s.podcast_continuity=true;
        webdav_save_config(state,&json!({"scopes":s})).unwrap();
        state.rt.block_on(webdav_sync_now(state,false)).unwrap();
    }
    assert_eq!(store.lock().files.keys().filter(|k|k.contains("/v2/listening/")).count(),2);
    let pos=other.subcast.db.lock().query_row("SELECT progress FROM episodes WHERE id='sample'",[],|r|r.get::<_,f64>(0)).unwrap();
    assert_eq!(pos,77.25);
    let result=other.rt.block_on(webdav_sync_now(&other,false)).unwrap();
    assert_eq!(result["report"]["app"]["podcastChangedLocal"],false);
    let changed=webdav_save_config(&other,&json!({"remoteDir":"/Private2"})).unwrap();
    assert_eq!(changed["config"]["scopes"]["podcastContinuity"],true);
}

#[test]
fn reader_point_webdav_pair() -> anyhow::Result<()> {
    let _serial = TEST_SYNC_LOCK.lock();
    let a = tempfile::tempdir()?;
    let b = tempfile::tempdir()?;
    let mac = make_test_state(a.path());
    let other = make_test_state(b.path());
    let (url, store) = mac.rt.block_on(spawn_mock_webdav("alice", "fixture"));
    for state in [&mac,&other] {
        webdav_save_config(state, &json!({
            "enabled":true,"mode":"webdav","url":url,"remoteDir":"/SipBooks",
            "username":"alice","password":"fixture","autoSync":true,
            "scopes":{"books":false,"subscriptions":false,"mediaShows":false,
              "readingState":false,"highlights":false,"vocab":false,"memory":false,"settings":false,
              "pagePoints":false}
        }))?;
    }
    let link="https://example.org/article";
    crate::page_points::rpc(mac.book_db.lock().conn(),&json!({"url":link,"save":{"quote":"桥上有风。","before":"清早","after":"后来","stamp":123456,"fraction":0.34,"page":0}}))?;
    mac.rt.block_on(webdav_sync_now(&mac,true))?;
    assert!(!store.lock().files.keys().any(|k|k.contains("/v2/reading/")));
    for state in [&mac,&other] {
        let mut s=load_config(&state.book_db.lock()).scopes;
        s.page_points=true;
        webdav_save_config(state,&json!({"scopes":s}))?;
        state.rt.block_on(webdav_sync_now(state,false))?;
    }
    assert_eq!(crate::page_points::rpc(other.book_db.lock().conn(),&json!({"url":link}))?["point"]["quote"],"桥上有风。");
    let acknowledged=mac.rt.block_on(webdav_sync_now(&mac,true))?;
    assert!(acknowledged["report"]["summary"].as_str().unwrap().contains("另一台设备已接收本机阅读位置"));
    crate::page_points::rpc(mac.book_db.lock().conn(),&json!({"url":link,"save":{"quote":"新的位置","before":"","after":"","stamp":123457,"fraction":0.72,"page":0}}))?;
    let pending=mac.rt.block_on(webdav_sync_now(&mac,true))?;
    assert!(pending["report"]["summary"].as_str().unwrap().contains("等待其他设备确认"));
    let mut scopes = load_config(&other.book_db.lock()).scopes;
    assert!(scopes.transcripts && scopes.clips && scopes.ai_config && scopes.api_keys && scopes.quick_prompts && scopes.page_points);
    scopes.transcripts = false;
    let saved = webdav_save_config(&other, &json!({"scopes": scopes}))?;
    assert_eq!(saved["config"]["scopes"]["quickPrompts"], true);
    assert_eq!(saved["config"]["scopes"]["transcripts"], false);
    let changed=webdav_save_config(&other,&json!({"remoteDir":"/Private2"}))?;
    assert_eq!(changed["config"]["scopes"]["aiConfig"], true);
    assert_eq!(changed["config"]["scopes"]["apiKeys"], true);
    assert_eq!(changed["config"]["scopes"]["quickPrompts"], true);
    assert_eq!(changed["config"]["scopes"]["pagePoints"], true);
    assert_eq!(changed["config"]["scopes"]["transcripts"], false);
    Ok(())
}

#[test]
fn sync_v2_desktop_mobile_roundtrip_books_folders_transcripts_and_keys() {
    use sip_sync_core::*;
    let _guard = TEST_SYNC_LOCK.lock();

    let rt = tokio::runtime::Runtime::new().unwrap();
    let (dav_url, _mock_store) = rt.block_on(spawn_mock_webdav("u", "p"));
    let _dir = tempfile::tempdir().unwrap();
    let state = make_test_state(_dir.path());

    // Seed Desktop 2-level folder (Tech -> AI)
    {
        let db = state.rss_db.lock();
        let _ = db.set_kv("feed_folders", r#"["Tech","AI"]"#);
        let _ = db.set_kv("feed_folder_parents", r#"{"AI":"Tech"}"#);
        let _ = db.set_kv("subscriptions_org_updated_at", "1000");
        let _ = db.upsert_personal_feed_raw(&crate::rss_db::PersonalFeed {
            id: "pf-ex".into(),
            title: "Example Feed".into(),
            url: "https://example.com/rss.xml".into(),
            group_name: "Tech".into(),
            site_url: None,
            updated_at: 1000,
            last_error: None,
            unread_count: 0,
            article_count: 0,
            latest_published_ts: 0,
            feed_kind: "rss".into(),
            platform: String::new(),
            handle: String::new(),
            avatar_url: None,
            created_at: 1000,
        });
    }

    // Seed a podcast episode on Desktop
    let ep_audio = "https://cdn.example.com/ep1.mp3";
    let ep_key = canonical_episode_key(Some(ep_audio), None, None, None).unwrap();
    {
        let mut conn = state.subcast.db.lock();
        let show = subcast_core::model::Show {
            id: "show-1".into(),
            kind: "podcast".into(),
            title: "Test Pod".into(),
            feed_url: "https://example.com/pod.xml".into(),
            updated_at: 1000,
            ..Default::default()
        };
        subcast_core::db::upsert_show(&conn, &show).unwrap();
        let ep = subcast_core::model::Episode {
            id: "ep-1".into(),
            show_id: "show-1".into(),
            guid: "g1".into(),
            title: "Episode One".into(),
            published: Some(2000),
            duration: Some(60.0),
            audio_url: Some(ep_audio.into()),
            ..Default::default()
        };
        subcast_core::db::upsert_episodes(&mut conn, &[ep]).unwrap();
    }

    // Configure WebDAV on Desktop
    state.set_local_api_key("webdav_password", "p").unwrap();
    let cfg = WebDavConfig {
        scopes: crate::app_sync::AppSyncScopes { transcripts: true, ..Default::default() },
        enabled: true,
        mode: "webdav".into(),
        url: dav_url.clone(),
        remote_dir: "/SipBooks".into(),
        username: "u".into(),
        auto_sync: false,
        on_demand_download: true,
        ..Default::default()
    };
    save_config(&state.book_db.lock(), &cfg).unwrap();
    let client = build_transport(&cfg, "p").unwrap();

    // Simulate a Mobile v2 device writing:
    //  1) An EPUB book uploaded with NFD accented filename
    //  2) Subscription update moving example feed to leaf folder "AI" (no parent info)
    //  3) Podcast transcript + Chinese translation blob
    let mobile_id = "22222222222222222222222222222222";
    let book_bytes = b"PK\x03\x04fake-epub-content-from-iphone";
    let book_hash = sha256_hex(book_bytes);
    let nfd_book_name = format!("e\u{0301}clair__{}.epub", &book_hash[..8]);
    let nfc_book_name = format!("\u{00e9}clair__{}.epub", &book_hash[..8]);

    let mut mob_books = BooksCatalogDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: Hlc::new(5000, 0, mobile_id),
        books: BTreeMap::new(),
    };
    mob_books.books.insert(
        book_hash.clone(),
        SyncedBookEntry {
            file_hash: book_hash.clone(),
            remote_path: nfc_book_name, // references NFC while disk has NFD!
            file_name: "eclair.epub".into(),
            format: "epub".into(),
            file_size: book_bytes.len() as i64,
            title: "Éclair from iPhone".into(),
            author: "Mobile Author".into(),
            added_hlc: Hlc::new(5000, 0, mobile_id),
            meta_hlc: Hlc::new(5000, 0, mobile_id),
            ..Default::default()
        },
    );

    let mut mob_subs = SubscriptionsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: Hlc::new(5000, 0, mobile_id),
        ..Default::default()
    };
    mob_subs.folders.insert(
        "AI".into(),
        SyncedFolder {
            name: "AI".into(),
            parent: None, // single-level mobile does not set parent
            updated_hlc: Hlc::new(5000, 0, mobile_id),
            ..Default::default()
        },
    );
    let fk = canonical_feed_key("https://example.com/rss.xml");
    mob_subs.feeds.insert(
        fk.clone(),
        SyncedFeed {
            key: fk,
            url: "https://example.com/rss.xml".into(),
            title: "Example Feed".into(),
            folder: "AI".into(),
            folder_hlc: Hlc::new(5000, 0, mobile_id),
            updated_hlc: Hlc::new(5000, 0, mobile_id),
            ..Default::default()
        },
    );

    let mut tr_blob = TranscriptBlob {
        version: PROTOCOL_VERSION,
        ep_key: ep_key.clone(),
        track_id: "tmobile".into(),
        language: "en".into(),
        source: "whisper".into(),
        model_tier: 2,
        updated_hlc: Hlc::new(5000, 0, mobile_id),
        cues: vec![TranscriptCue {
            start: 0.0,
            end: 3.5,
            text: "Hello from iPhone".into(),
            speaker: None,
        }],
        ..Default::default()
    };
    tr_blob.translations.insert(
        "zh-CN".into(),
        TranscriptTranslationTrack {
            lang: "zh-CN".into(),
            items: vec!["来自 iPhone 的问候".into()],
            model_tier: 2,
            updated_hlc: Hlc::new(5000, 0, mobile_id),
            ..Default::default()
        },
    );
    let tr_blob_path = transcript_blob_path(&ep_key, "tmobile");
    let tr_blob_gz = encode_json_gz(&tr_blob).unwrap();
    let mut mob_tr_idx = TranscriptsIndexDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: Hlc::new(5000, 0, mobile_id),
        entries: BTreeMap::new(),
    };
    mob_tr_idx.entries.insert(
        ep_key.clone(),
        SyncedTranscriptRef {
            ep_key: ep_key.clone(),
            track_id: "tmobile".into(),
            blob_path: tr_blob_path.clone(),
            blob_hash: sha256_hex(&tr_blob_gz),
            language: "en".into(),
            source: "whisper".into(),
            cue_count: 1,
            has_zh: true,
            model_tier: 2,
            updated_hlc: Hlc::new(5000, 0, mobile_id),
            ..Default::default()
        },
    );

    state.rt.block_on(async {
        let _ = client.ensure_root_dir().await;
        client.ensure_dir(&device_dir(mobile_id)).await.unwrap();
        client.put_bytes(&nfd_book_name, book_bytes.to_vec(), "application/epub+zip").await.unwrap();
        client.put_bytes(&tr_blob_path, tr_blob_gz, "application/gzip").await.unwrap();
        let bgz = encode_json_gz(&mob_books).unwrap();
        let sgz = encode_json_gz(&mob_subs).unwrap();
        let tgz = encode_json_gz(&mob_tr_idx).unwrap();
        // 模拟移动端先上传书单。原书仍按需下载。私有键不得写入桌面。
        let entry = |value: &str| serde_json::json!({"at":5000,"rev":mobile_id,"value":value});
        let records = serde_json::json!({
            "list:phone": entry("移动书单"),
            (format!("in:phone:{book_hash}")): entry("1"),
            (format!("want:{book_hash}")): entry("42"),
            "link:wr-private": entry(&book_hash)
        });
        let lists = encode_json_gz(&records).unwrap();
        let mut domain_hashes = BTreeMap::new();
        domain_hashes.insert(DOMAIN_BOOKS.into(), sha256_hex(&bgz));
        domain_hashes.insert(DOMAIN_SUBSCRIPTIONS.into(), sha256_hex(&sgz));
        domain_hashes.insert(DOMAIN_TRANSCRIPTS_INDEX.into(), sha256_hex(&tgz));
        domain_hashes.insert("book_lists".into(), sha256_hex(&lists));
        client.put_bytes(&device_domain_path(mobile_id, "book_lists"), lists, "application/gzip").await.unwrap();
        client.put_bytes(&device_domain_path(mobile_id, DOMAIN_BOOKS), bgz, "application/gzip").await.unwrap();
        client.put_bytes(&device_domain_path(mobile_id, DOMAIN_SUBSCRIPTIONS), sgz, "application/gzip").await.unwrap();
        client.put_bytes(&device_domain_path(mobile_id, DOMAIN_TRANSCRIPTS_INDEX), tgz, "application/gzip").await.unwrap();
        let manifest = DeviceManifest {
            protocol_version: PROTOCOL_VERSION,
            device_id: mobile_id.into(),
            device_name: "iPhone".into(),
            platform: "ios".into(),
            updated_hlc: Hlc::new(5000, 0, mobile_id),
            domain_hashes,
            ..Default::default()
        };
        client
            .put_bytes(
                &device_manifest_path(mobile_id),
                serde_json::to_vec(&manifest).unwrap(),
                "application/json",
            )
            .await
            .unwrap();
    });

    // 清单不变。书目缺失或陈旧时不报错且绝不推进 peer_marks；真损坏必须报错且不推进 peer_marks。
    // 恢复文件后普通同步应自动重新读取并推进 peer_marks。
    let catalog = device_domain_path(mobile_id, DOMAIN_BOOKS);
    state.rt.block_on(async {
        client.delete(&catalog).await.unwrap();
        crate::sync_v2::run_sync_v2(&state, &client, &cfg, false).await.unwrap();
        assert!(!state.rss_db.lock().get_kv("sync_v2_peer_marks").unwrap_or_default().contains(mobile_id));
        client.put_bytes(&catalog, b"broken".to_vec(), "application/gzip").await.unwrap();
        assert!(crate::sync_v2::run_sync_v2(&state, &client, &cfg, false).await.is_err());
        assert!(!state.rss_db.lock().get_kv("sync_v2_peer_marks").unwrap_or_default().contains(mobile_id));
        let stale = encode_json_gz(&BooksCatalogDomain::default()).unwrap();
        client.put_bytes(&catalog, stale, "application/gzip").await.unwrap();
        crate::sync_v2::run_sync_v2(&state, &client, &cfg, false).await.unwrap();
        assert!(!state.rss_db.lock().get_kv("sync_v2_peer_marks").unwrap_or_default().contains(mobile_id));
        client.put_bytes(&catalog, encode_json_gz(&mob_books).unwrap(), "application/gzip").await.unwrap();
    });
    state.rt.block_on(webdav_sync_now(&state, false)).unwrap();
    assert!(state.rss_db.lock().get_kv("sync_v2_peer_marks").unwrap_or_default().contains(mobile_id));

    let lists = crate::shelf_lists::request(state.rss_db.lock().conn(), &serde_json::json!({})).unwrap();
    let values = &lists["values"];
    assert_eq!(values["list:phone"], "移动书单");
    assert_eq!(values[format!("in:phone:{book_hash}")], "1");
    assert_eq!(values[format!("want:{book_hash}")], "42");
    assert!(values.get("link:wr-private").is_none());

    // 1. Verify cloud-only book from iPhone appeared & downloads exact bytes via NFC fallback
    let discovered = state.book_db.lock().find_by_hash(&book_hash).unwrap().unwrap();
    assert_eq!(discovered.title, "Éclair from iPhone");
    assert_eq!(discovered.sync_status, "cloud_only");
    let dl = state.rt.block_on(ensure_book_downloaded(&state, &discovered.id)).unwrap();
    assert_eq!(dl.sync_status, "synced");
    assert_eq!(std::fs::read(&dl.file_path).unwrap(), book_bytes);

    // 2. Verify Desktop kept 2-level folder (AI -> Tech) while moving feed to AI
    {
        let db = state.rss_db.lock();
        let parents = db.get_feed_folder_parents();
        assert_eq!(parents.get("AI").map(String::as_str), Some("Tech"));
        let feeds = db.list_personal_feeds().unwrap();
        assert_eq!(feeds[0].group_name, "AI");
    }

    // 3. Verify Desktop received podcast transcript + Chinese translation
    {
        let conn = state.subcast.db.lock();
        let tr = subcast_core::db::get_transcript(&conn, "ep-1").unwrap().unwrap();
        assert_eq!(tr.segments[0].text, "Hello from iPhone");
        let zh = subcast_core::db::get_blob(&conn, "ep-1", "zh").unwrap().unwrap();
        assert!(zh.contains("来自 iPhone 的问候"));
    }

    // 4. Verify encrypted API key backup & restore (excluding sync.* / opencode-session)
    state.set_local_api_keys(&[("openai", "sk-desktop-test-999"), ("opencode-session", "secret-local")]).unwrap();
    let preview = crate::sync_v2::webdav_keys_preview(&state).unwrap();
    assert_eq!(preview["count"], 1);
    let saved = state.rt.block_on(crate::sync_v2::webdav_keys_save(&state, "my-strong-pass-123")).unwrap();
    let bundle_id = saved["id"].as_str().unwrap().to_string();
    state.set_local_api_key("openai", "").unwrap();
    let listed = state.rt.block_on(crate::sync_v2::webdav_keys_list(&state)).unwrap();
    assert_eq!(listed["files"].as_array().unwrap().len(), 1);
    let restored = state.rt.block_on(crate::sync_v2::webdav_keys_restore(&state, &bundle_id, "my-strong-pass-123", false)).unwrap();
    assert_eq!(restored["added"], 1);
    assert_eq!(state.local_keys.lock().get("openai").map(String::as_str), Some("sk-desktop-test-999"));
}

#[test]
fn applying_merged_state_keeps_changes_made_while_syncing() {
    let _serial = TEST_SYNC_LOCK.lock();
    let dir = tempfile::tempdir().unwrap();
    let state = make_test_state(dir.path());
    let mut book = add_sample_book(&state, "同步期间.epub", b"PK\x03\x04CONCURRENT");
    let mark = |id: &str, note: &str| HighlightItem {
        id: id.into(),
        source_kind: "book".into(),
        source_id: book.id.clone(),
        source_title: book.title.clone(),
        source_author: book.author.clone(),
        source_url: format!("sip://book/{}", book.id),
        quote_orig: format!("原文 {id}"),
        quote_zh: String::new(),
        note: note.into(),
        time_label: String::new(),
        timestamp_sec: None,
        created_at: 1000,
        color: "amber".into(),
        tags: vec![],
        anchor_json: "{}".into(),
        position_order: 0.0,
        external_id: String::new(),
        color_updated_at: 0,
        range_updated_at: 0,
    };
    {
        let db = state.rss_db.lock();
        for id in ["keep", "edited", "removed-here", "removed-there"] {
            db.insert_highlight(&mark(id, "旧")).unwrap();
        }
    }
    let snapshot = collect_local_book_state(&state, &book).unwrap();
    assert_eq!(snapshot.highlights.len(), 4);
    let mut remote = snapshot.clone();
    remote.highlights.retain(|h| h.id != "removed-there");
    remote.deleted_highlights.insert("removed-there".into(), 2000);
    remote.highlights.push(mark("from-remote", "云端"));
    let merged = merge_book_states(&snapshot, &remote);

    // 网络请求期间，用户新增、修改并删除了划线，也继续往后读。
    {
        let db = state.rss_db.lock();
        db.insert_highlight(&mark("added", "新")).unwrap();
        db.insert_highlight(&mark("edited", "刚改的")).unwrap();
        db.delete_highlight("removed-here").unwrap();
    }
    let mut later = book.clone();
    later.progress_fraction = 0.8;
    later.last_page = 80;
    later.last_read_at += 60_000;
    state.book_db.lock().apply_synced_book_state(&later).unwrap();

    apply_merged_state_locally(&state, &mut book, &merged, None, Some(&snapshot)).unwrap();
    let notes: BTreeMap<String, String> = state
        .rss_db
        .lock()
        .list_book_highlights(&book.id)
        .unwrap()
        .into_iter()
        .map(|h| (h.id, h.note))
        .collect();
    let expected = [("added", "新"), ("edited", "刚改的"), ("from-remote", "云端"), ("keep", "旧")];
    assert_eq!(notes, expected.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect());
    assert_eq!(state.book_db.lock().get_book(&book.id).unwrap().unwrap().last_page, 80);
}

#[test]
fn webdav_check_isolated_reading_return_and_cleanup() -> anyhow::Result<()> {
    let _serial=TEST_SYNC_LOCK.lock();
    let dir=tempfile::tempdir()?;
    let state=make_test_state(dir.path());
    let (url,store)=state.rt.block_on(spawn_mock_webdav("alice","fixture"));
    let config=json!({"mode":"webdav","url":url,"remoteDir":"/SipBooks","username":"alice","password":"fixture","verifyWrite":true});
    state.rt.block_on(webdav_test_connection(&state,&config))?;
    webdav_save_config(&state,&config)?;
    assert!(state.rt.block_on(webdav_test_connection(&state,&json!({"url":"https://other.invalid/"}))).is_err());
    assert!(webdav_save_config(&state,&json!({"username":"bob"})).is_err());
    assert!(store.lock().files.is_empty());
    let mut data=state.rt.block_on(check::run(&state,&json!({"action":"start"})))?;
    data["action"]=json!("finish");
    assert_eq!(state.rt.block_on(check::run(&state,&data))?["pending"],true);
    let id=data["id"].as_str().unwrap();
    let mut cloud=store.lock();
    let (name,(bytes,_))=cloud.files.iter().next().unwrap();
    let answer=sip_sync_core::roundtrip::advance(id,bytes,data["time"].as_u64().unwrap()).unwrap();
    let reply=name.replace("sip-check-","sip-reply-");
    cloud.files.insert(reply,(answer,"r1".into()));
    drop(cloud);
    let checked=state.rt.block_on(check::run(&state,&data))?;
    assert_eq!(checked["received"],75);
    assert_eq!(checked["cleaned"],true);
    assert!(store.lock().files.is_empty());
    Ok(())
}

#[test]
fn sync_v2_api_keys_and_mode_switch_roundtrip() {
    let _guard = TEST_SYNC_LOCK.lock();
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let cloud = tempfile::tempdir().unwrap();
    let a = make_test_state(dir_a.path());
    let b = make_test_state(dir_b.path());
    let folder = cloud.path().to_string_lossy().to_string();

    webdav_save_config(&a, &json!({
        "enabled": true,
        "mode": "folder",
        "localFolder": folder,
        "autoSync": true,
    }))
    .unwrap();
    a.set_local_api_keys(&[
        ("openai", "sk-shared-openai-1"),
        ("deepseek", "sk-shared-ds-1"),
        ("social_x_cookie", "private-cookie"),
        ("opencode-session", "local-only-session"),
        ("weread_upload_session", "local-weread"),
    ])
    .unwrap();
    a.set_local_api_key("webdav_password", "my-dav-secret").unwrap();

    webdav_save_config(&b, &json!({
        "enabled": true,
        "mode": "folder",
        "localFolder": folder,
        "autoSync": true,
    }))
    .unwrap();
    a.rt.block_on(webdav_sync_now(&a, true)).unwrap();
    b.rt.block_on(webdav_sync_now(&b, true)).unwrap();

    {
        let keys = b.local_keys.lock();
        assert_eq!(keys.get("openai").map(String::as_str), Some("sk-shared-openai-1"));
        assert_eq!(keys.get("deepseek").map(String::as_str), Some("sk-shared-ds-1"));
        assert!(keys.get("social_x_cookie").is_none());
        assert!(keys.get("opencode-session").is_none());
        assert!(keys.get("weread_upload_session").is_none());
        assert!(keys.get("webdav_password").is_none());
    }
    let kv_state = a.rss_db.lock().get_kv("sync_v2_api_key_state").unwrap_or_default();
    assert!(!kv_state.contains("sk-shared-openai-1"));

    std::thread::sleep(std::time::Duration::from_millis(5));
    b.set_local_api_keys(&[("openai", "sk-updated-2"), ("deepseek", "")]).unwrap();
    b.rt.block_on(webdav_sync_now(&b, true)).unwrap();
    a.rt.block_on(webdav_sync_now(&a, true)).unwrap();
    {
        let keys = a.local_keys.lock();
        assert_eq!(keys.get("openai").map(String::as_str), Some("sk-updated-2"));
        assert!(keys.get("deepseek").map(|s| s.is_empty()).unwrap_or(true));
    }

    let cloud2 = tempfile::tempdir().unwrap();
    let saved = webdav_save_config(&a, &json!({
        "mode": "folder",
        "localFolder": cloud2.path().to_string_lossy().to_string(),
    }))
    .unwrap();
    assert_eq!(saved["config"]["scopes"]["apiKeys"], true);
    assert_eq!(saved["config"]["scopes"]["aiConfig"], true);
    assert_eq!(saved["config"]["lastSyncAt"], 0);
}

#[test]
fn sync_v2_and_v1_reject_polluted_mobile_subscriptions_and_export_feed_items() {
    let _guard = TEST_SYNC_LOCK.lock();
    let dir = tempfile::tempdir().unwrap();
    let cloud = tempfile::tempdir().unwrap();
    let state = make_test_state(dir.path());
    let folder = cloud.path().to_string_lossy().to_string();

    webdav_save_config(&state, &json!({
        "enabled": true,
        "mode": "folder",
        "localFolder": folder,
        "autoSync": true,
    }))
    .unwrap();

    // Seed Desktop with a social Jike feed, a WeChat-MP feed, and a Bilibili media show
    let jike_url = "https://web.okjike.com/u/8FB3DB5E-4971-4B31-8FC6-B18B8C847D3F";
    let wx_url = "wechat-mp://MzkxNjY0MzM1MA==";
    let bili_url = "https://space.bilibili.com/508452265";
    {
        use crate::rss_db::{PersonalFeed, RssArticle};
        let mut db = state.rss_db.lock();
        db.upsert_personal_feed(&PersonalFeed {
            id: "social:jike1".into(),
            title: "张小珺".into(),
            url: jike_url.into(),
            feed_kind: "social".into(),
            platform: "jike".into(),
            handle: "jike:8FB3".into(),
            updated_at: 1000,
            created_at: 1000,
            ..Default::default()
        })
        .unwrap();
        db.upsert_personal_feed(&PersonalFeed {
            id: "feed:wx1".into(),
            title: "甲木未来派".into(),
            url: wx_url.into(),
            feed_kind: "rss".into(),
            updated_at: 1000,
            created_at: 1000,
            ..Default::default()
        })
        .unwrap();
        db.upsert_articles(&[RssArticle {
            id: "social:jike:post1".into(),
            source_id: "social:jike1".into(),
            source_name: "张小珺".into(),
            origin: "social".into(),
            title: "访谈笔记".into(),
            summary: "一段来自桌面端的即刻动态".into(),
            link: "https://web.okjike.com/originalPost/1".into(),
            published_ts: 1_700_000_000_000,
            content_html: Some("<p>完整内容</p>".into()),
            ..Default::default()
        }])
        .unwrap();
    }
    {
        let conn = state.subcast.db.lock();
        subcast_core::db::upsert_show(
            &conn,
            &subcast_core::model::Show {
                id: "bili-101".into(),
                kind: "bilibili".into(),
                title: "硅谷101".into(),
                author: None,
                cover: None,
                feed_url: bili_url.into(),
                link: None,
                description: None,
                updated_at: 1000,
                unplayed: 0,
                new_count: 0,
            },
        )
        .unwrap();
    }

    // Inject polluted v1 `_sip/sync/subscriptions.json` AND polluted v2 old-mobile device snapshot
    let sync_dir = cloud.path().join("_sip/sync");
    std::fs::create_dir_all(&sync_dir).unwrap();
    let polluted_v1 = json!({
        "version": 1,
        "updatedAt": 5000,
        "personalFeeds": {
            (bili_url.to_ascii_lowercase()): {
                "id": "rss:polluted-bili",
                "title": "硅谷101",
                "url": bili_url,
                "feedKind": "podcast",
                "updatedAt": 5000
            },
            (jike_url.to_ascii_lowercase()): {
                "id": "rss:polluted-jike",
                "title": "张小珺",
                "url": jike_url,
                "feedKind": "article",
                "updatedAt": 5000
            }
        }
    });
    std::fs::write(
        sync_dir.join("subscriptions.json"),
        serde_json::to_vec(&polluted_v1).unwrap(),
    )
    .unwrap();

    use sip_sync_core::*;
    let mobile_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let cfg = load_config(&state.book_db.lock());
    let client = build_transport(&cfg, "").unwrap();
    let mut mob_subs = SubscriptionsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: Hlc::new(6000, 0, mobile_id),
        ..Default::default()
    };
    mob_subs.feeds.insert(
        canonical_feed_key(bili_url),
        SyncedFeed {
            key: canonical_feed_key(bili_url),
            id: "rss:bili".into(),
            url: bili_url.into(),
            title: "硅谷101".into(),
            kind: "podcast".into(),
            updated_hlc: Hlc::new(6000, 0, mobile_id),
            ..Default::default()
        },
    );
    mob_subs.feeds.insert(
        canonical_feed_key(jike_url),
        SyncedFeed {
            key: canonical_feed_key(jike_url),
            id: "rss:jike".into(),
            url: jike_url.into(),
            title: "张小珺".into(),
            kind: "article".into(),
            updated_hlc: Hlc::new(6000, 0, mobile_id),
            ..Default::default()
        },
    );
    state.rt.block_on(async {
        client.ensure_dir(&device_dir(mobile_id)).await.unwrap();
        let sgz = encode_json_gz(&mob_subs).unwrap();
        let mut hashes = BTreeMap::new();
        hashes.insert(DOMAIN_SUBSCRIPTIONS.into(), sha256_hex(&sgz));
        client
            .put_bytes(
                &device_domain_path(mobile_id, DOMAIN_SUBSCRIPTIONS),
                sgz,
                "application/gzip",
            )
            .await
            .unwrap();
        let manifest = DeviceManifest {
            protocol_version: PROTOCOL_VERSION,
            device_id: mobile_id.into(),
            device_name: "Old iPhone".into(),
            platform: "ios".into(),
            updated_hlc: Hlc::new(6000, 0, mobile_id),
            domain_hashes: hashes,
            ..Default::default()
        };
        client
            .put_bytes(
                &device_manifest_path(mobile_id),
                serde_json::to_vec(&manifest).unwrap(),
                "application/json",
            )
            .await
            .unwrap();
    });

    state.rt.block_on(webdav_sync_now(&state, true)).unwrap();

    // Local DB must stay completely clean
    let feeds = state.rss_db.lock().list_personal_feeds().unwrap();
    assert_eq!(feeds.len(), 2);
    let jike = feeds.iter().find(|f| f.url == jike_url).unwrap();
    assert_eq!(jike.feed_kind, "social");
    assert_eq!(jike.platform, "jike");
    assert_eq!(jike.id, "social:jike1");
    let wx = feeds.iter().find(|f| f.url == wx_url).unwrap();
    assert_eq!(wx.feed_kind, "rss");

    // Overwritten v1 cloud file must have no polluted Bilibili mirror and keep social kind
    let v1_after: Value =
        serde_json::from_slice(&std::fs::read(sync_dir.join("subscriptions.json")).unwrap())
            .unwrap();
    assert!(v1_after["personalFeeds"].get(bili_url.to_ascii_lowercase()).is_none());
    assert_eq!(v1_after["personalFeeds"][jike_url.to_ascii_lowercase()]["feedKind"], "social");

    // Desktop v2 manifest must publish clean subscriptions AND feed_items containing the Jike post
    let dev_id = state.rss_db.lock().get_kv("sync_v2_device_id").unwrap();
    let subs_gz = std::fs::read(cloud.path().join(device_domain_path(&dev_id, DOMAIN_SUBSCRIPTIONS))).unwrap();
    let desk_subs: SubscriptionsDomain = decode_json_gz(&subs_gz, MAX_DECOMPRESSED_BYTES).unwrap();
    assert!(!desk_subs.feeds.contains_key(&canonical_feed_key(bili_url)));
    assert_eq!(desk_subs.feeds[&canonical_feed_key(jike_url)].kind, "social");
    assert!(desk_subs.media_shows.contains_key(&canonical_feed_key(bili_url)));

    let items_gz = std::fs::read(cloud.path().join(device_domain_path(&dev_id, DOMAIN_FEED_ITEMS))).unwrap();
    let desk_items: FeedItemsDomain = decode_json_gz(&items_gz, MAX_DECOMPRESSED_BYTES).unwrap();
    assert!(desk_items.items.contains_key("social:jike:post1"));
}

#[test]
fn rich_social_post_exports_article_with_media_blobs_and_reading_fallback() {
    let _serial = TEST_SYNC_LOCK.lock();
    let cloud = tempfile::tempdir().unwrap();
    let local = tempfile::tempdir().unwrap();
    let state = make_test_state(local.path());
    webdav_save_config(
        &state,
        &json!({
            "enabled": true,
            "mode": "folder",
            "localFolder": cloud.path().to_string_lossy(),
            "autoSync": true,
        }),
    )
    .unwrap();

    // Generate a 128x128 PNG image and serve it over loopback HTTP
    let mut png_bytes = Vec::new();
    {
        let img = image::RgbaImage::from_fn(128, 128, |x, y| {
            image::Rgba([(x * 2) as u8, (y * 2) as u8, 180, 255])
        });
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();
    }
    let img_url = state.rt.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body = png_bytes.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let data = body.clone();
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = [0u8; 1024];
                    let _ = sock.read(&mut buf).await;
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        data.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&data).await;
                });
            }
        });
        format!("http://{addr}/photo.png")
    });

    let x_url = "https://x.com/vista8";
    let post_url = "https://x.com/vista8/status/1234567890";
    let poster_url = img_url.replace("/photo.png", "/poster.png");
    let card_img_url = img_url.replace("/photo.png", "/card.png");
    let social_meta = json!({
        "platform": "x",
        "author": "向阳乔木",
        "handle": "@vista8",
        "images": [img_url],
        "video": {
            "url": "https://video.twimg.com/ext_tw_video/1/pu/vid/demo.mp4",
            "poster": poster_url,
            "durationMs": 42000,
            "isGif": false
        },
        "quoted": {
            "author": "Alice",
            "handle": "@alice",
            "text": "这是一段被引用推文正文",
            "url": "https://x.com/alice/status/999",
            "images": []
        },
        "linkCard": {
            "url": "https://blog.qiaomu.ai/demo",
            "title": "深度评测",
            "description": "卡片摘要",
            "thumb": card_img_url,
            "domain": "blog.qiaomu.ai"
        },
        "repostBy": "Joe"
    });
    {
        use crate::rss_db::{PersonalFeed, RssArticle};
        let mut db = state.rss_db.lock();
        db.upsert_personal_feed(&PersonalFeed {
            id: "social:x-vista8".into(),
            title: "向阳乔木".into(),
            url: x_url.into(),
            feed_kind: "social".into(),
            platform: "x".into(),
            handle: "@vista8".into(),
            updated_at: 1000,
            created_at: 1000,
            ..Default::default()
        })
        .unwrap();
        db.upsert_articles(&[RssArticle {
            id: "social:x:1234567890".into(),
            source_id: "social:x-vista8".into(),
            source_name: "向阳乔木".into(),
            origin: "social".into(),
            title: "权力的游戏穿帮场景".into(),
            summary: "一段带视频和图片的 X 帖子".into(),
            link: post_url.into(),
            image: Some(img_url.clone()),
            video_url: Some("https://video.twimg.com/ext_tw_video/1/pu/vid/demo.mp4".into()),
            published_ts: 1_700_000_200_000,
            content_html: Some("<p>看这个穿帮镜头。</p>".into()),
            social_meta_json: Some(social_meta.to_string()),
            ..Default::default()
        }])
        .unwrap();
    }

    state.rt.block_on(webdav_sync_now(&state, true)).unwrap();

    use sip_sync_core::*;
    let dev_id = state.rss_db.lock().get_kv("sync_v2_device_id").unwrap();
    let subs_gz = std::fs::read(cloud.path().join(device_domain_path(&dev_id, DOMAIN_SUBSCRIPTIONS))).unwrap();
    let subs: SubscriptionsDomain = decode_json_gz(&subs_gz, MAX_DECOMPRESSED_BYTES).unwrap();
    assert_eq!(subs.feeds[&canonical_feed_key(x_url)].fetch_mode, "desktop_only");

    let items_gz = std::fs::read(cloud.path().join(device_domain_path(&dev_id, DOMAIN_FEED_ITEMS))).unwrap();
    let items: FeedItemsDomain = decode_json_gz(&items_gz, MAX_DECOMPRESSED_BYTES).unwrap();
    let item = &items.items["social:x:1234567890"];
    assert_eq!(item.kind, "article");
    assert!(item.media_url.is_empty());
    assert_eq!(item.platform, "x");
    assert_eq!(item.author, "向阳乔木");
    assert_eq!(item.handle, "@vista8");
    assert_eq!(item.repost_by, "Joe");
    assert_eq!(item.images, vec![img_url.clone()]);
    assert_eq!(item.quoted.as_ref().unwrap().text, "这是一段被引用推文正文");
    assert_eq!(item.link_card.as_ref().unwrap().title, "深度评测");
    let vid = item.embedded_video.as_ref().unwrap();
    assert!((vid.duration_sec - 42.0).abs() < 0.01);
    assert!(is_valid_sha256(&vid.poster_blob));
    let blob_sha = item.media_blobs.get(&img_url).expect("image blob uploaded");
    assert!(is_valid_sha256(blob_sha));
    let blob_file = cloud.path().join(media_blob_path(blob_sha));
    assert!(blob_file.is_file());
    let jpeg = std::fs::read(&blob_file).unwrap();
    assert_eq!(&jpeg[..2], &[0xFF, 0xD8]); // JPEG magic

    // Verify reading_state URL fallback maps a mobile desk:* key back to Desktop article ID
    let mobile_id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let cfg = load_config(&state.book_db.lock());
    let client = build_transport(&cfg, "").unwrap();
    let mut mob_rs = ReadingStateDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: Hlc::new(9000, 0, mobile_id),
        ..Default::default()
    };
    mob_rs.articles.insert(
        "desk:mobile-hash".into(),
        SyncedArticleState {
            key: "desk:mobile-hash".into(),
            url: format!("{post_url}/"), // trailing slash to prove canonical matching
            is_read: true,
            read_hlc: Hlc::new(9000, 0, mobile_id),
            is_saved: true,
            saved_hlc: Hlc::new(9000, 0, mobile_id),
            ..Default::default()
        },
    );
    state.rt.block_on(async {
        client.ensure_dir(&device_dir(mobile_id)).await.unwrap();
        let gz = encode_json_gz(&mob_rs).unwrap();
        let mut hashes = BTreeMap::new();
        hashes.insert(DOMAIN_READING_STATE.into(), sha256_hex(&gz));
        client
            .put_bytes(
                &device_domain_path(mobile_id, DOMAIN_READING_STATE),
                gz,
                "application/gzip",
            )
            .await
            .unwrap();
        let manifest = DeviceManifest {
            protocol_version: PROTOCOL_VERSION,
            device_id: mobile_id.into(),
            device_name: "iPhone".into(),
            platform: "ios".into(),
            updated_hlc: Hlc::new(9000, 0, mobile_id),
            domain_hashes: hashes,
            ..Default::default()
        };
        client
            .put_bytes(
                &device_manifest_path(mobile_id),
                serde_json::to_vec(&manifest).unwrap(),
                "application/json",
            )
            .await
            .unwrap();
    });

    state.rt.block_on(webdav_sync_now(&state, true)).unwrap();
    let db = state.rss_db.lock();
    assert!(db
        .list_all_read_state_recent(0, 100)
        .unwrap()
        .iter()
        .any(|(id, _)| id == "social:x:1234567890"));
    assert!(db
        .list_all_bookmarks_raw()
        .unwrap()
        .iter()
        .any(|(id, _, _)| id == "social:x:1234567890"));
}

#[test]
fn webdav_client_preserves_raw_gzip_bytes_and_sync_v2_breaks_deadlock() {
    let _serial = TEST_SYNC_LOCK.lock();
    let local = tempfile::tempdir().unwrap();
    let state = make_test_state(local.path());

    // Part 1: WebDavClient must NOT auto-decompress `.json.gz` even if server returns `Content-Encoding: gzip`
    let gz_payload = sip_sync_core::encode_json_gz(&json!({"hello": "nutstore"})).unwrap();
    let expected_sha = sip_sync_core::sha256_hex(&gz_payload);
    let base_url = state.rt.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body = gz_payload.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let data = body.clone();
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = [0u8; 1024];
                    let _ = sock.read(&mut buf).await;
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/gzip\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        data.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&data).await;
                });
            }
        });
        format!("http://{addr}")
    });
    let dav = WebDavClient::new(&base_url, "/", "", "").unwrap();
    let (fetched, _) = state
        .rt
        .block_on(dav.get_bytes("test.json.gz"))
        .unwrap()
        .expect("should fetch gzip payload");
    assert_eq!(sip_sync_core::sha256_hex(&fetched), expected_sha);
    assert_eq!(fetched, gz_payload);

    // Part 2: When a peer has a mismatched domain file vs manifest, Desktop rejects the bad peer,
    // does NOT advance peer_marks for it, STILL commits Desktop's own valid manifest + feed_items,
    // and reports the mismatch error.
    let cloud = tempfile::tempdir().unwrap();
    webdav_save_config(
        &state,
        &json!({
            "enabled": true,
            "mode": "folder",
            "localFolder": cloud.path().to_string_lossy(),
            "autoSync": true,
        }),
    )
    .unwrap();
    {
        use crate::rss_db::{PersonalFeed, RssArticle};
        let mut db = state.rss_db.lock();
        db.upsert_personal_feed(&PersonalFeed {
            id: "social:x-local".into(),
            title: "本地订阅".into(),
            url: "https://x.com/local".into(),
            feed_kind: "social".into(),
            platform: "x".into(),
            updated_at: 1000,
            created_at: 1000,
            ..Default::default()
        })
        .unwrap();
        db.upsert_articles(&[RssArticle {
            id: "social:x:local1".into(),
            source_id: "social:x-local".into(),
            source_name: "本地订阅".into(),
            origin: "social".into(),
            title: "桌面本地帖子".into(),
            link: "https://x.com/local/status/1".into(),
            published_ts: 1_700_000_000_000,
            content_html: Some("<p>正文</p>".into()),
            ..Default::default()
        }])
        .unwrap();
    }

    use sip_sync_core::*;
    let peer_id = "cccccccccccccccccccccccccccccccc";
    let cfg = load_config(&state.book_db.lock());
    let client = build_transport(&cfg, "").unwrap();
    let mut bad_subs = SubscriptionsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: Hlc::new(2000, 0, peer_id),
        ..Default::default()
    };
    bad_subs.feeds.insert(
        canonical_feed_key("https://example.org/should-not-apply.xml"),
        SyncedFeed {
            key: canonical_feed_key("https://example.org/should-not-apply.xml"),
            id: "rss:bad".into(),
            url: "https://example.org/should-not-apply.xml".into(),
            title: "Bad Peer Feed".into(),
            kind: "rss".into(),
            updated_hlc: Hlc::new(2000, 0, peer_id),
            ..Default::default()
        },
    );
    state.rt.block_on(async {
        client.ensure_dir(&device_dir(peer_id)).await.unwrap();
        let gz = encode_json_gz(&bad_subs).unwrap();
        let stale_hash = "0000000000000000000000000000000000000000000000000000000000000000";
        let mut hashes = BTreeMap::new();
        hashes.insert(DOMAIN_SUBSCRIPTIONS.into(), stale_hash.to_string());
        client
            .put_bytes(
                &device_domain_path(peer_id, DOMAIN_SUBSCRIPTIONS),
                gz,
                "application/gzip",
            )
            .await
            .unwrap();
        let manifest = DeviceManifest {
            protocol_version: PROTOCOL_VERSION,
            device_id: peer_id.into(),
            device_name: "Broken Peer".into(),
            platform: "ios".into(),
            updated_hlc: Hlc::new(2000, 0, peer_id),
            domain_hashes: hashes,
            ..Default::default()
        };
        client
            .put_bytes(
                &device_manifest_path(peer_id),
                serde_json::to_vec(&manifest).unwrap(),
                "application/json",
            )
            .await
            .unwrap();
    });

    // Case 2: Interrupted peer (newer valid `.json.gz` behind stale `manifest.json`).
    // Desktop clicking Sync FIRST must succeed (zero error), safely merge the valid CRDT snapshot,
    // NOT advance peer_marks for that peer, and still commit Desktop's own consistent manifest + feed_items.
    let err_or_ok = state.rt.block_on(webdav_sync_now(&state, true));
    assert!(err_or_ok.is_ok(), "valid CRDT snapshot behind stale manifest must NOT fail: {err_or_ok:?}");
    let feeds = state.rss_db.lock().list_personal_feeds().unwrap();
    assert!(feeds.iter().any(|f| f.url.contains("should-not-apply")));
    let marks_raw = state
        .rss_db
        .lock()
        .get_kv("sync_v2_peer_marks")
        .unwrap_or_else(|| "{}".into());
    assert!(!marks_raw.contains(peer_id), "peer_marks must not advance while hash is unverified");

    // Desktop MUST have committed its own consistent manifest + feed_items
    let dev_id = state.rss_db.lock().get_kv("sync_v2_device_id").unwrap();
    let own_manifest: DeviceManifest = serde_json::from_slice(
        &std::fs::read(cloud.path().join(device_manifest_path(&dev_id))).unwrap(),
    )
    .unwrap();
    let items_gz = std::fs::read(cloud.path().join(device_domain_path(&dev_id, DOMAIN_FEED_ITEMS))).unwrap();
    assert_eq!(
        sha256_hex(&items_gz),
        own_manifest.domain_hashes[DOMAIN_FEED_ITEMS]
    );
    let items: FeedItemsDomain = decode_json_gz(&items_gz, MAX_DECOMPRESSED_BYTES).unwrap();
    assert!(items.items.contains_key("social:x:local1"));

    // Case 3: Eventual consistency (older valid `.json.gz` behind newer `manifest.json`).
    // Sync must succeed without advancing peer_marks; once newer `.json.gz` arrives, next sync merges & advances.
    let mut newer_subs = bad_subs.clone();
    newer_subs.feeds.insert(
        canonical_feed_key("https://example.org/arrived-later.xml"),
        SyncedFeed {
            key: canonical_feed_key("https://example.org/arrived-later.xml"),
            id: "rss:later".into(),
            url: "https://example.org/arrived-later.xml".into(),
            title: "Arrived Later".into(),
            kind: "rss".into(),
            updated_hlc: Hlc::new(5000, 0, peer_id),
            ..Default::default()
        },
    );
    let newer_gz = encode_json_gz(&newer_subs).unwrap();
    let newer_hash = sha256_hex(&newer_gz);
    state.rt.block_on(async {
        let mut hashes = BTreeMap::new();
        hashes.insert(DOMAIN_SUBSCRIPTIONS.into(), newer_hash.clone());
        let m = DeviceManifest {
            protocol_version: PROTOCOL_VERSION,
            device_id: peer_id.into(),
            device_name: "Eventual Peer".into(),
            platform: "ios".into(),
            updated_hlc: Hlc::new(5000, 0, peer_id),
            domain_hashes: hashes,
            ..Default::default()
        };
        // Write newer manifest FIRST while old `.json.gz` is still on disk
        client
            .put_bytes(
                &device_manifest_path(peer_id),
                serde_json::to_vec(&m).unwrap(),
                "application/json",
            )
            .await
            .unwrap();
    });
    state.rt.block_on(webdav_sync_now(&state, true)).unwrap();
    assert!(!state.rss_db.lock().list_personal_feeds().unwrap().iter().any(|f| f.url.contains("arrived-later")));
    assert!(!state.rss_db.lock().get_kv("sync_v2_peer_marks").unwrap_or_default().contains(peer_id));
    // Now deliver the matching newer `.json.gz`
    state.rt.block_on(async {
        client
            .put_bytes(
                &device_domain_path(peer_id, DOMAIN_SUBSCRIPTIONS),
                newer_gz,
                "application/gzip",
            )
            .await
            .unwrap();
    });
    state.rt.block_on(webdav_sync_now(&state, true)).unwrap();
    assert!(state.rss_db.lock().list_personal_feeds().unwrap().iter().any(|f| f.url.contains("arrived-later")));
    assert!(state.rss_db.lock().get_kv("sync_v2_peer_marks").unwrap_or_default().contains(peer_id));

    // Case 4: Actually corrupt `.json.gz` bytes MUST fail closed with unreadable-file error
    // while still preserving local DB and committing Desktop's own clean manifest.
    let bad_peer = "dddddddddddddddddddddddddddddddd";
    state.rt.block_on(async {
        client.ensure_dir(&device_dir(bad_peer)).await.unwrap();
        let garbage = b"not-valid-gzip-garbage-data".to_vec();
        let mut hashes = BTreeMap::new();
        hashes.insert(DOMAIN_SUBSCRIPTIONS.into(), sha256_hex(&garbage));
        client
            .put_bytes(
                &device_domain_path(bad_peer, DOMAIN_SUBSCRIPTIONS),
                garbage,
                "application/gzip",
            )
            .await
            .unwrap();
        let m = DeviceManifest {
            protocol_version: PROTOCOL_VERSION,
            device_id: bad_peer.into(),
            device_name: "Corrupt Peer".into(),
            platform: "ios".into(),
            updated_hlc: Hlc::new(6000, 0, bad_peer),
            domain_hashes: hashes,
            ..Default::default()
        };
        client
            .put_bytes(
                &device_manifest_path(bad_peer),
                serde_json::to_vec(&m).unwrap(),
                "application/json",
            )
            .await
            .unwrap();
    });
    let corrupt_err = state.rt.block_on(webdav_sync_now(&state, true)).unwrap_err();
    assert!(corrupt_err.to_string().contains("无法读取同步文件"), "got: {corrupt_err}");
    assert!(!state.rss_db.lock().get_kv("sync_v2_peer_marks").unwrap_or_default().contains(bad_peer));

    // Case 5: Concurrent simultaneous two-device sync converges cleanly with zero errors
    let cloud2 = tempfile::tempdir().unwrap();
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let state_a = make_test_state(dir_a.path());
    let state_b = make_test_state(dir_b.path());
    for (st, url, id, title) in [
        (&state_a, "https://example.org/from-a.xml", "feed:a", "From A"),
        (&state_b, "https://example.org/from-b.xml", "feed:b", "From B"),
    ] {
        webdav_save_config(
            st,
            &json!({
                "enabled": true,
                "mode": "folder",
                "localFolder": cloud2.path().to_string_lossy(),
                "autoSync": true,
            }),
        )
        .unwrap();
        use crate::rss_db::PersonalFeed;
        st.rss_db
            .lock()
            .upsert_personal_feed(&PersonalFeed {
                id: id.into(),
                title: title.into(),
                url: url.into(),
                feed_kind: "rss".into(),
                updated_at: 2000,
                created_at: 2000,
                ..Default::default()
            })
            .unwrap();
    }
    let (res_a, res_b) = state_a.rt.block_on(async {
        tokio::join!(
            webdav_sync_now(&state_a, true),
            webdav_sync_now(&state_b, true)
        )
    });
    assert!(res_a.is_ok(), "concurrent A failed: {res_a:?}");
    assert!(res_b.is_ok(), "concurrent B failed: {res_b:?}");
    // Second pass converges both devices identically
    state_a.rt.block_on(webdav_sync_now(&state_a, true)).unwrap();
    state_b.rt.block_on(webdav_sync_now(&state_b, true)).unwrap();
    let feeds_a: std::collections::BTreeSet<String> = state_a
        .rss_db
        .lock()
        .list_personal_feeds()
        .unwrap()
        .into_iter()
        .map(|f| f.url)
        .collect();
    let feeds_b: std::collections::BTreeSet<String> = state_b
        .rss_db
        .lock()
        .list_personal_feeds()
        .unwrap()
        .into_iter()
        .map(|f| f.url)
        .collect();
    assert_eq!(feeds_a, feeds_b);
    assert!(feeds_a.contains("https://example.org/from-a.xml"));
    assert!(feeds_a.contains("https://example.org/from-b.xml"));
}

#[test]
fn webdav_put_creates_missing_parent_dir_on_nextcloud_404() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let created = Arc::new(Mutex::new(BTreeSet::<String>::new()));
        let uploaded = Arc::new(Mutex::new(BTreeMap::<String, Vec<u8>>::new()));
        let created_srv = created.clone();
        let uploaded_srv = uploaded.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let created_c = created_srv.clone();
                let uploaded_c = uploaded_srv.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end = loop {
                        let n = match sock.read(&mut tmp).await {
                            Ok(n) if n > 0 => n,
                            _ => return,
                        };
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    };
                    let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let mut lines = headers.lines();
                    let req = lines.next().unwrap_or("");
                    let mut parts = req.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("/");
                    let cl: usize = lines
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.trim().eq_ignore_ascii_case("content-length").then(|| v.trim().parse().ok()).flatten()
                        })
                        .unwrap_or(0);
                    let mut body = buf[header_end..].to_vec();
                    while body.len() < cl {
                        let n = match sock.read(&mut tmp).await {
                            Ok(n) if n > 0 => n,
                            _ => return,
                        };
                        body.extend_from_slice(&tmp[..n]);
                    }
                    body.truncate(cl);
                    let norm = path.trim_end_matches('/').to_string();
                    let resp = match method {
                        "MKCOL" => {
                            created_c.lock().insert(norm);
                            "HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        }
                        "PUT" => {
                            let parent = norm.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
                            if parent == "/dav" || created_c.lock().contains(parent) {
                                uploaded_c.lock().insert(norm, body);
                                "HTTP/1.1 201 Created\r\nETag: \"ok-1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            } else {
                                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            }
                        }
                        _ => "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    };
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });
        let client = WebDavClient::new(&format!("http://{addr}/dav"), "", "", "").unwrap();
        let etag = client
            .put_bytes("_sip/v2/blobs/clips/test.gz", b"payload".to_vec(), "application/gzip")
            .await
            .unwrap();
        assert_eq!(etag.as_deref(), Some("\"ok-1\""));
        assert_eq!(
            uploaded.lock().get("/dav/_sip/v2/blobs/clips/test.gz").map(Vec::as_slice),
            Some(b"payload".as_slice())
        );
        assert!(created.lock().contains("/dav/_sip/v2/blobs/clips"));
    });
}
