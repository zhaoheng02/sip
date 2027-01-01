//! [INPUT]: Pure-Rust submodules implementing sip-sync-v2 clocks, paths, anchors, schemas, merges, and encrypted key bundles.
//! [OUTPUT]: Isolated reading roundtrip and unified public API for both desktop (ext/sip-native) and mobile (ext/sip-pocket).
//! [POS]: Root module of sip-sync-core.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

pub mod anchor;
pub mod crypto;
pub mod hlc;
pub mod merge;
pub mod paths;
pub mod roundtrip;
pub mod schema;

pub use anchor::*;
pub use crypto::*;
pub use hlc::*;
pub use merge::*;
pub use paths::*;
pub use schema::*;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hlc_tick_and_observe_are_strictly_monotonic() {
        let mut a = HlcClock::new("aaaa");
        let mut b = HlcClock::new("bbbb");

        let t1 = a.tick(1000);
        let t2 = a.tick(999); // clock moved backwards
        assert!(t2 > t1);
        assert_eq!(t2.wall_ms, 1000);
        assert_eq!(t2.counter, 1);

        let r1 = b.observe(&t2, 500);
        assert!(r1 > t2);
        let t3 = a.observe(&r1, 1000);
        assert!(t3 > r1);
    }

    #[test]
    fn nfc_and_canonical_book_paths_handle_cjk_and_reserved_names() {
        let sha = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        let nfd = "e\u{0301}clair";
        let nfc = "\u{00e9}clair";
        assert!(remote_paths_equal_nfc(
            &format!("{nfd}__abcdef01.epub"),
            &format!("{nfc}__abcdef01.epub")
        ));

        let p1 = canonical_book_remote_path("百年孤独: 测试?.epub", "epub", sha);
        assert_eq!(p1, "百年孤独_测试__abcdef01.epub");

        let p2 = canonical_book_remote_path("CON.pdf", "pdf", sha);
        assert_eq!(p2, "book__abcdef01.pdf");

        assert!(validate_rel_path("../secret").is_err());
        assert!(validate_rel_path("/abs/path").is_err());
        assert!(validate_rel_path("a%2fb").is_err());
        assert!(validate_rel_path("_sip/v2/devices/0123456789abcdef0123456789abcdef/manifest.json").is_ok());
    }

    #[test]
    fn epub_cjk_anchor_exact_and_fuzzy_match() {
        let text = "春江潮水连海平，海上明月共潮生。滟滟随波千万里，何处春江无月明。";
        let span = locate_quote_in_text(text, "海上明月共潮生", "连海平，", "。滟滟");
        assert!(span.is_some());
        let (s, e) = span.unwrap();
        let extracted: String = text.chars().skip(s).take(e - s).collect();
        assert_eq!(extracted, "海上明月共潮生");

        // Slightly edited text should still match via CJK bigram/trigram fallback
        let fuzzy = locate_quote_in_text(text, "海上明月供潮生。", "", "");
        assert!(fuzzy.is_some());
    }

    #[test]
    fn two_level_folders_survive_mobile_leaf_edit() {
        let dev_mac = "11111111111111111111111111111111";
        let dev_ios = "22222222222222222222222222222222";

        let mut mac = SubscriptionsDomain::default();
        mac.folders.insert(
            "Tech".into(),
            SyncedFolder {
                name: "Tech".into(),
                parent: None,
                order: 0,
                order_hlc: Hlc::new(100, 0, dev_mac),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );
        mac.folders.insert(
            "AI".into(),
            SyncedFolder {
                name: "AI".into(),
                parent: Some("Tech".into()),
                order: 1,
                parent_hlc: Hlc::new(100, 0, dev_mac),
                order_hlc: Hlc::new(100, 0, dev_mac),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );
        mac.feeds.insert(
            canonical_feed_key("https://example.com/feed.xml"),
            SyncedFeed {
                key: canonical_feed_key("https://example.com/feed.xml"),
                url: "https://example.com/feed.xml".into(),
                title: "Example".into(),
                folder: "Tech".into(),
                folder_hlc: Hlc::new(100, 0, dev_mac),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );

        // Mobile updates the feed's leaf folder to "AI" and adds a new top-level folder "Reading"
        // without knowing about folder parents at all.
        let mut ios = SubscriptionsDomain::default();
        ios.folders.insert(
            "AI".into(),
            SyncedFolder {
                name: "AI".into(),
                parent: None, // single-level client leaves parent unset with zero parent_hlc
                updated_hlc: Hlc::new(200, 0, dev_ios),
                ..Default::default()
            },
        );
        ios.folders.insert(
            "Reading".into(),
            SyncedFolder {
                name: "Reading".into(),
                parent: None,
                updated_hlc: Hlc::new(200, 0, dev_ios),
                ..Default::default()
            },
        );
        ios.feeds.insert(
            canonical_feed_key("https://example.com/feed.xml"),
            SyncedFeed {
                key: canonical_feed_key("https://example.com/feed.xml"),
                url: "https://example.com/feed.xml".into(),
                title: "Example".into(),
                folder: "AI".into(),
                folder_hlc: Hlc::new(200, 0, dev_ios),
                updated_hlc: Hlc::new(200, 0, dev_ios),
                ..Default::default()
            },
        );

        let merged_ab = merge_subscriptions(&mac, &ios);
        let merged_ba = merge_subscriptions(&ios, &mac);
        assert_eq!(merged_ab, merged_ba);
        assert_eq!(
            merged_ab.folders.get("AI").unwrap().parent.as_deref(),
            Some("Tech")
        );
        assert!(merged_ab.folders.contains_key("Reading"));
        assert_eq!(
            merged_ab
                .feeds
                .get(&canonical_feed_key("https://example.com/feed.xml"))
                .unwrap()
                .folder,
            "AI"
        );
    }

    #[test]
    fn book_delete_and_revive_and_dual_track_transcript_merge() {
        let mut a = BooksCatalogDomain::default();
        a.books.insert(
            "h1".into(),
            SyncedBookEntry {
                file_hash: "h1".into(),
                remote_path: "Book__h1.epub".into(),
                added_hlc: Hlc::new(100, 0, "a"),
                shelf_hidden_hlc: Hlc::new(200, 0, "a"),
                ..Default::default()
            },
        );
        let mut b = BooksCatalogDomain::default();
        b.books.insert(
            "h1".into(),
            SyncedBookEntry {
                file_hash: "h1".into(),
                remote_path: "Book__h1.epub".into(),
                added_hlc: Hlc::new(300, 0, "b"), // re-imported later -> revives!
                ..Default::default()
            },
        );
        let merged = merge_books_catalog(&a, &b);
        assert!(is_book_visible_on_shelf(merged.books.get("h1").unwrap()));

        // Dual-track transcript: Mac produces original cues, iPhone adds zh translation
        let t_mac = TranscriptBlob {
            ep_key: "audio:123".into(),
            language: "en".into(),
            model_tier: 2,
            updated_hlc: Hlc::new(100, 0, "mac"),
            cues: vec![TranscriptCue {
                start: 0.0,
                end: 2.0,
                text: "Hello world".into(),
                speaker: None,
            }],
            ..Default::default()
        };
        let mut t_ios = TranscriptBlob {
            ep_key: "audio:123".into(),
            updated_hlc: Hlc::new(200, 0, "ios"),
            ..Default::default()
        };
        t_ios.translations.insert(
            "zh-CN".into(),
            TranscriptTranslationTrack {
                lang: "zh-CN".into(),
                items: vec!["你好世界".into()],
                model_tier: 1,
                updated_hlc: Hlc::new(200, 0, "ios"),
                ..Default::default()
            },
        );
        let mt = merge_transcript_blobs(&t_mac, &t_ios);
        assert_eq!(mt.cues.len(), 1);
        assert_eq!(mt.translations["zh-CN"].items, vec!["你好世界"]);
    }

    #[test]
    fn key_bundle_roundtrip_and_filtering() {
        assert!(!is_syncable_key_account("sync.webdav"));
        assert!(!is_syncable_key_account("opencode-session"));
        assert!(!is_syncable_key_account("cloud.openai"));
        assert!(is_syncable_key_account("openai"));
        assert!(is_syncable_key_account("deepseek"));

        let bundle = KeyBundlePayload {
            format: KEY_BUNDLE_FORMAT.into(),
            created_at: 1_700_000_000_000,
            entries: vec![KeyBundleEntry {
                account: "openai".into(),
                endpoint: "https://api.openai.com/v1".into(),
                value: "sk-test-1234567890".into(),
            }],
        };
        let sealed = seal_key_bundle(&bundle, "correct-horse-battery").unwrap();
        assert!(unseal_key_bundle(&sealed, "wrong-passphrase-123").is_err());
        let opened = unseal_key_bundle(&sealed, "correct-horse-battery").unwrap();
        assert_eq!(opened, bundle);
    }

    #[test]
    fn gz_roundtrip_and_settings_local_filter() {
        let mut s = SettingsDomain::default();
        s.app_settings.insert(
            "subtitleMode".into(),
            Lww::new(json!("bilingual"), Hlc::new(10, 0, "a")),
        );
        let gz = encode_json_gz(&s).unwrap();
        let decoded: SettingsDomain = decode_json_gz(&gz, MAX_DECOMPRESSED_BYTES).unwrap();
        assert_eq!(decoded, s);

        assert!(is_local_only_provider("cli-claude", None));
        assert!(is_local_only_provider("agent:codex", None));
        assert!(is_local_only_provider("chatgpt", None));
        assert!(is_local_only_provider(
            "custom-chatgpt",
            Some(&json!({"protocol": "chatgpt-siwc"}))
        ));
        assert!(is_local_only_provider(
            "account-provider",
            Some(&json!({"group": "account"}))
        ));
        assert!(is_local_only_provider(
            "ollama",
            Some(&json!({"baseUrl": "http://127.0.0.1:11434/v1"}))
        ));
        assert!(!is_local_only_provider(
            "openai",
            Some(&json!({"baseUrl": "https://api.openai.com/v1"}))
        ));
    }

    #[test]
    fn settings_merge_syncs_api_keys_and_filters_secrets() {
        assert!(!is_syncable_key_account("webdav_password"));
        assert!(!is_syncable_key_account("webdav.pass"));
        assert!(!is_syncable_key_account("chatgpt.session"));
        assert!(!is_syncable_key_account("x_cookie"));
        assert!(!is_syncable_key_account("social_x_cookie"));
        assert!(!is_syncable_key_account("social_wechat_mp_token"));
        assert!(!is_syncable_key_account("social_everyinfra_key"));
        assert!(!is_syncable_key_account("lab_bluesky_bypass_filter"));
        assert!(!is_syncable_key_account("weread_upload_session"));
        assert!(!is_syncable_key_account("sync.webdav"));
        assert!(!is_syncable_key_account("opencode-session"));
        assert!(is_syncable_key_account("openai"));
        assert!(is_syncable_key_account("mimo-token-plan"));
        assert!(is_syncable_key_account("asr.mimo-token-plan"));
        assert!(is_syncable_key_account("tokendance"));

        let mut a = SettingsDomain::default();
        a.api_keys
            .insert("openai".into(), Lww::new("sk-old".into(), Hlc::new(100, 0, "mac")));
        a.api_keys
            .insert("deepseek".into(), Lww::new("sk-ds".into(), Hlc::new(200, 0, "mac")));
        a.api_keys
            .insert("webdav_password".into(), Lww::new("secret".into(), Hlc::new(999, 0, "mac")));

        let mut b = SettingsDomain::default();
        b.api_keys
            .insert("openai".into(), Lww::new("sk-new".into(), Hlc::new(300, 0, "ios")));
        b.api_keys
            .insert("deepseek".into(), Lww::new("".into(), Hlc::new(400, 0, "ios"))); // tombstone
        b.api_keys
            .insert("anthropic".into(), Lww::new("sk-ant".into(), Hlc::new(250, 0, "ios")));
        b.api_keys
            .insert("sync.webdav".into(), Lww::new("bad".into(), Hlc::new(999, 0, "ios")));

        let merged = merge_settings(&a, &b);
        assert_eq!(merged.api_keys["openai"].value, "sk-new");
        assert_eq!(merged.api_keys["deepseek"].value, ""); // tombstone beats older live key
        assert_eq!(merged.api_keys["anthropic"].value, "sk-ant");
        assert!(!merged.api_keys.contains_key("webdav_password"));
        assert!(!merged.api_keys.contains_key("sync.webdav"));
    }

    #[test]
    fn merge_subscriptions_strips_polluted_media_feeds_and_preserves_social_kind() {
        let dev_mac = "11111111111111111111111111111111";
        let dev_ios = "22222222222222222222222222222222";

        let jike_url = "https://web.okjike.com/u/8FB3DB5E-4971-4B31-8FC6-B18B8C847D3F";
        let jike_key = canonical_feed_key(jike_url);
        let wechat_url = "wechat-mp://MzkxNjY0MzM1MA==";
        let wechat_key = canonical_feed_key(wechat_url);
        let bili_url = "https://space.bilibili.com/508452265";
        let bili_key = canonical_feed_key(bili_url);
        let xyz_url = "https://www.xiaoyuzhoufm.com/podcast/611719d3cb0b82e1df0ad29e";
        let xyz_key = canonical_feed_key(xyz_url);
        let qm_url = "https://latetalk.qiaomu.ai/";
        let qm_key = canonical_feed_key(qm_url);
        let yt_url = "https://www.youtube.com/feeds/videos.xml?playlist_id=UULF33VP";
        let yt_key = canonical_feed_key(yt_url);
        let blog_url = "https://example.org/rss.xml";
        let blog_key = canonical_feed_key(blog_url);

        let mut mac = SubscriptionsDomain::default();
        mac.feeds.insert(
            jike_key.clone(),
            SyncedFeed {
                key: jike_key.clone(),
                id: "social:d3dfeee62f9585fd".into(),
                url: jike_url.into(),
                title: "张小珺".into(),
                kind: "social".into(),
                platform: "jike".into(),
                handle: "jike:8FB3DB5E".into(),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );
        mac.feeds.insert(
            wechat_key.clone(),
            SyncedFeed {
                key: wechat_key.clone(),
                id: "feed:e67dc4aabd32f51b".into(),
                url: wechat_url.into(),
                title: "甲木未来派".into(),
                kind: "rss".into(),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );
        mac.media_shows.insert(
            bili_key.clone(),
            SyncedMediaShow {
                key: bili_key.clone(),
                id: "17cf83140a180349".into(),
                feed_url: bili_url.into(),
                kind: "bilibili".into(),
                title: "硅谷101".into(),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );
        mac.media_shows.insert(
            xyz_key.clone(),
            SyncedMediaShow {
                key: xyz_key.clone(),
                id: "bd14d5f50ce24c61".into(),
                feed_url: xyz_url.into(),
                kind: "xiaoyuzhou".into(),
                title: "无人知晓".into(),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );

        // Simulate an older mobile client echoing media shows back inside `feeds` and downgrading kinds to "article"
        let mut old_ios = SubscriptionsDomain::default();
        old_ios.feeds.insert(
            jike_key.clone(),
            SyncedFeed {
                key: jike_key.clone(),
                id: "rss:mobilehash".into(),
                url: jike_url.into(),
                title: "张小珺".into(),
                kind: "article".into(),
                updated_hlc: Hlc::new(200, 0, dev_ios),
                ..Default::default()
            },
        );
        old_ios.feeds.insert(
            wechat_key.clone(),
            SyncedFeed {
                key: wechat_key.clone(),
                id: "rss:wxhash".into(),
                url: wechat_url.into(),
                title: "甲木未来派".into(),
                kind: "article".into(),
                updated_hlc: Hlc::new(200, 0, dev_ios),
                ..Default::default()
            },
        );
        for (k, id, url, kind, title) in [
            (&bili_key, "rss:bili", bili_url, "podcast", "硅谷101"),
            (&xyz_key, "rss:xyz", xyz_url, "podcast", "无人知晓"),
            (&qm_key, "rss:qm", qm_url, "podcast", "晚点聊"),
            (&yt_key, "rss:yt", yt_url, "video", "罗永浩"),
        ] {
            old_ios.feeds.insert(
                k.clone(),
                SyncedFeed {
                    key: k.clone(),
                    id: id.into(),
                    url: url.into(),
                    title: title.into(),
                    kind: kind.into(),
                    updated_hlc: Hlc::new(200, 0, dev_ios),
                    ..Default::default()
                },
            );
        }
        old_ios.feeds.insert(
            blog_key.clone(),
            SyncedFeed {
                key: blog_key.clone(),
                id: "rss:blog".into(),
                url: blog_url.into(),
                title: "Blog".into(),
                kind: "article".into(),
                updated_hlc: Hlc::new(200, 0, dev_ios),
                ..Default::default()
            },
        );

        let ab = merge_subscriptions(&mac, &old_ios);
        let ba = merge_subscriptions(&old_ios, &mac);
        assert_eq!(ab, ba);

        assert!(!ab.feeds.contains_key(&bili_key));
        assert!(!ab.feeds.contains_key(&xyz_key));
        assert!(!ab.feeds.contains_key(&qm_key));
        assert!(!ab.feeds.contains_key(&yt_key));

        let jike = &ab.feeds[&jike_key];
        assert_eq!(jike.kind, "social");
        assert_eq!(jike.id, "social:d3dfeee62f9585fd");
        assert_eq!(jike.platform, "jike");
        assert_eq!(jike.handle, "jike:8FB3DB5E");

        let wechat = &ab.feeds[&wechat_key];
        assert_eq!(wechat.kind, "rss");
        assert_eq!(wechat.id, "feed:e67dc4aabd32f51b");

        let blog = &ab.feeds[&blog_key];
        assert_eq!(blog.kind, "rss");
    }

    #[test]
    fn merge_subscriptions_promotes_old_mobile_new_podcast_to_media_shows() {
        let dev_ios = "22222222222222222222222222222222";
        let pod_url = "https://feeds.example.org/new-podcast.xml";
        let pod_key = canonical_feed_key(pod_url);

        let mac = SubscriptionsDomain::default();
        let mut ios = SubscriptionsDomain::default();
        ios.feeds.insert(
            pod_key.clone(),
            SyncedFeed {
                key: pod_key.clone(),
                id: "rss:newpod".into(),
                url: pod_url.into(),
                title: "New Pod".into(),
                kind: "podcast".into(),
                updated_hlc: Hlc::new(300, 0, dev_ios),
                ..Default::default()
            },
        );

        let ab = merge_subscriptions(&mac, &ios);
        let ba = merge_subscriptions(&ios, &mac);
        assert_eq!(ab, ba);
        assert!(!ab.feeds.contains_key(&pod_key));
        assert_eq!(ab.media_shows[&pod_key].kind, "podcast");
        assert_eq!(ab.media_shows[&pod_key].title, "New Pod");
    }

    #[test]
    fn merge_feed_items_is_commutative() {
        let mut a = FeedItemsDomain::default();
        a.items.insert(
            "item:1".into(),
            SyncedFeedItem {
                id: "item:1".into(),
                title: "Title".into(),
                content_html: "<p>short</p>".into(),
                updated_hlc: Hlc::new(100, 0, "a"),
                ..Default::default()
            },
        );
        let mut b = FeedItemsDomain::default();
        b.items.insert(
            "item:1".into(),
            SyncedFeedItem {
                id: "item:1".into(),
                title: "Title".into(),
                content_html: "<p>much longer body</p>".into(),
                rewrite_md: "## Summary".into(),
                updated_hlc: Hlc::new(100, 0, "a"),
                ..Default::default()
            },
        );
        let ab = merge_feed_items(&a, &b);
        let ba = merge_feed_items(&b, &a);
        assert_eq!(ab, ba);
        assert_eq!(ab.items["item:1"].content_html, "<p>much longer body</p>");
        assert_eq!(ab.items["item:1"].rewrite_md, "## Summary");
    }

    #[test]
    fn media_blob_paths_and_fetch_mode_and_rich_feed_items_merge() {
        let sha = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        let path = media_blob_path(sha);
        assert_eq!(path, format!("_sip/v2/blobs/media/{sha}.jpg"));
        assert!(is_v2_blob_path(&path));
        assert!(!is_v2_blob_path("_sip/v2/blobs/media/../evil.jpg"));

        assert!(feed_requires_desktop("desktop_only", "rss:1", "rss", "", "https://custom.example/feed"));
        assert!(feed_requires_desktop("direct", "social:1", "social", "x", "https://x.com/vista8"));
        assert!(feed_requires_desktop("direct", "feed:1", "rss", "", "wechat-mp://abc"));
        assert!(!feed_requires_desktop("direct", "feed:2", "rss", "", "https://example.com/feed.xml"));

        let dev_a = "11111111111111111111111111111111";
        let dev_b = "22222222222222222222222222222222";
        let mut s_a = SubscriptionsDomain::default();
        s_a.feeds.insert(
            "https://future.social/u/1".into(),
            SyncedFeed {
                key: "https://future.social/u/1".into(),
                id: "future:1".into(),
                url: "https://future.social/u/1".into(),
                title: "Future".into(),
                kind: "rss".into(),
                fetch_mode: "desktop_only".into(),
                updated_hlc: Hlc::new(100, 0, dev_a),
                ..Default::default()
            },
        );
        let mut s_b = SubscriptionsDomain::default();
        s_b.feeds.insert(
            "https://future.social/u/1".into(),
            SyncedFeed {
                key: "https://future.social/u/1".into(),
                id: "desk:1".into(),
                url: "https://future.social/u/1".into(),
                title: "Future".into(),
                kind: "rss".into(),
                fetch_mode: "direct".into(),
                updated_hlc: Hlc::new(200, 0, dev_b),
                ..Default::default()
            },
        );
        assert_eq!(merge_subscriptions(&s_a, &s_b), merge_subscriptions(&s_b, &s_a));
        assert_eq!(
            merge_subscriptions(&s_a, &s_b).feeds["https://future.social/u/1"].fetch_mode,
            "desktop_only"
        );

        let mut fi_a = FeedItemsDomain::default();
        let mut blobs_a = std::collections::BTreeMap::new();
        blobs_a.insert("https://pbs.twimg.com/a.jpg".into(), sha.into());
        fi_a.items.insert(
            "x:1".into(),
            SyncedFeedItem {
                id: "x:1".into(),
                kind: "article".into(),
                platform: "x".into(),
                author: "Joe".into(),
                handle: "@vista8".into(),
                images: vec!["https://pbs.twimg.com/a.jpg".into()],
                embedded_video: Some(SyncedEmbeddedVideo {
                    url: "https://video.twimg.com/v.mp4".into(),
                    poster_url: "https://pbs.twimg.com/p.jpg".into(),
                    duration_sec: 12.0,
                    ..Default::default()
                }),
                media_blobs: blobs_a,
                updated_hlc: Hlc::new(100, 0, dev_a),
                ..Default::default()
            },
        );
        let mut fi_b = FeedItemsDomain::default();
        let sha2 = "0000000000000000000000000000000000000000000000000000000000000001";
        let mut blobs_b = std::collections::BTreeMap::new();
        blobs_b.insert("https://pbs.twimg.com/p.jpg".into(), sha2.into());
        fi_b.items.insert(
            "x:1".into(),
            SyncedFeedItem {
                id: "x:1".into(),
                kind: "article".into(),
                images: vec![
                    "https://pbs.twimg.com/a.jpg".into(),
                    "https://pbs.twimg.com/b.jpg".into(),
                ],
                embedded_video: Some(SyncedEmbeddedVideo {
                    poster_blob: sha2.into(),
                    is_gif: true,
                    duration_sec: 8.0,
                    ..Default::default()
                }),
                quoted: Some(SyncedQuotedPost {
                    author: "Alice".into(),
                    text: "Quoted".into(),
                    ..Default::default()
                }),
                link_card: Some(SyncedLinkCard {
                    url: "https://example.com".into(),
                    title: "Example".into(),
                    ..Default::default()
                }),
                media_blobs: blobs_b,
                updated_hlc: Hlc::new(100, 0, dev_a),
                ..Default::default()
            },
        );
        let ab = merge_feed_items(&fi_a, &fi_b);
        let ba = merge_feed_items(&fi_b, &fi_a);
        assert_eq!(ab, ba);
        let merged = &ab.items["x:1"];
        assert_eq!(merged.platform, "x");
        assert_eq!(merged.author, "Joe");
        assert_eq!(merged.images.len(), 2);
        assert_eq!(merged.media_blobs.len(), 2);
        let vid = merged.embedded_video.as_ref().unwrap();
        assert_eq!(vid.url, "https://video.twimg.com/v.mp4");
        assert_eq!(vid.poster_blob, sha2);
        assert_eq!(vid.duration_sec, 12.0);
        assert!(vid.is_gif);
        assert_eq!(merged.quoted.as_ref().unwrap().text, "Quoted");
        assert_eq!(merged.link_card.as_ref().unwrap().title, "Example");
    }

    #[test]
    fn canonical_episode_keys_and_aliases_match_youtube_bilibili_and_audio() {
        let yt = extract_youtube_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s");
        assert_eq!(yt.as_deref(), Some("dQw4w9WgXcQ"));
        assert_eq!(
            extract_youtube_id("https://youtu.be/dQw4w9WgXcQ"),
            Some("dQw4w9WgXcQ".into())
        );
        assert_eq!(
            extract_youtube_id("https://www.youtube.com/shorts/dQw4w9WgXcQ"),
            Some("dQw4w9WgXcQ".into())
        );

        let bv = extract_bilibili_bvid("https://www.bilibili.com/video/BV1xx411c7mD/?p=1");
        assert_eq!(bv.as_deref(), Some("BV1xx411c7mD"));
        assert_eq!(
            extract_bilibili_bvid("yt:bili_BV1xx411c7mD"),
            Some("BV1xx411c7mD".into())
        );

        // Audio URL wins over video_id so podcast episode key stays immutable when video_id is attached later.
        let pod_key = episode_key_from_parts(
            Some("https://cdn.example.com/ep1.mp3?utm_source=rss"),
            Some("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            Some("guid-1"),
            Some("dQw4w9WgXcQ"),
            None,
        )
        .unwrap();
        assert!(pod_key.starts_with("audio:"));
        let aliases = episode_key_aliases(
            Some("https://cdn.example.com/ep1.mp3?utm_source=rss"),
            Some("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            Some("guid-1"),
            Some("dQw4w9WgXcQ"),
            None,
        );
        assert!(aliases.contains(&pod_key));
        assert!(aliases.contains(&"yt:dQw4w9WgXcQ".to_string()));

        // Bilibili video without audio URL
        let bili_key = episode_key_from_parts(
            None,
            Some("https://www.bilibili.com/video/BV1xx411c7mD"),
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(bili_key, "bili:BV1xx411c7mD");
        let bili_aliases = episode_key_aliases(
            None,
            Some("https://www.bilibili.com/video/BV1xx411c7mD"),
            None,
            Some("bili_BV1xx411c7mD"),
            None,
        );
        assert!(bili_aliases.contains(&"yt:bili_BV1xx411c7mD".to_string()));
    }

    #[test]
    fn episode_favorites_pdf_guard_quote_zh_and_fsrs_merge_cleanly() {
        let mut r1 = ReadingStateDomain::default();
        r1.episodes.insert(
            "yt:dQw4w9WgXcQ".into(),
            SyncedEpisodeState {
                ep_key: "yt:dQw4w9WgXcQ".into(),
                progress_sec: 120.0,
                is_saved: true,
                saved_hlc: Hlc::new(200, 0, "mac"),
                updated_hlc: Hlc::new(150, 0, "mac"),
                ..Default::default()
            },
        );
        let mut r2 = ReadingStateDomain::default();
        r2.episodes.insert(
            "yt:dQw4w9WgXcQ".into(),
            SyncedEpisodeState {
                ep_key: "yt:dQw4w9WgXcQ".into(),
                progress_sec: 30.0,
                is_saved: false,
                saved_hlc: Hlc::new(300, 0, "ios"), // newer unfavorite wins
                updated_hlc: Hlc::new(100, 0, "ios"), // older progress loses
                ..Default::default()
            },
        );
        let rm = merge_reading_state(&r1, &r2);
        let ep = &rm.episodes["yt:dQw4w9WgXcQ"];
        assert_eq!(ep.progress_sec, 120.0);
        assert!(!ep.is_saved);

        // Highlight resize with empty quote_zh and zero quote_zh_hlc must NOT erase desktop manual translation
        let h_mac = SyncedHighlight {
            id: "h1".into(),
            quote_orig: "orig".into(),
            quote_zh: "手动译文".into(),
            quote_zh_hlc: Hlc::new(100, 0, "mac"),
            range_hlc: Hlc::new(100, 0, "mac"),
            updated_hlc: Hlc::new(100, 0, "mac"),
            ..Default::default()
        };
        let h_ios = SyncedHighlight {
            id: "h1".into(),
            quote_orig: "orig resized".into(),
            quote_zh: "".into(),
            quote_zh_hlc: Hlc::zero(),
            range_hlc: Hlc::new(200, 0, "ios"),
            updated_hlc: Hlc::new(200, 0, "ios"),
            ..Default::default()
        };
        let hm = merge_highlight(&h_mac, &h_ios);
        assert_eq!(hm.quote_orig, "orig resized");
        assert_eq!(hm.quote_zh, "手动译文");

        // Empty legacy PDF markup must NOT wipe real strokes
        let mut bn_a = BookNotesDomain {
            file_hash: "h".into(),
            pdf_markup_hlc: Hlc::new(100, 0, "mac"),
            ..Default::default()
        };
        bn_a.pdf_annotations.insert(
            "markup".into(),
            Lww::new(json!({"strokes": [[1,2]], "textBoxes": []}), Hlc::new(100, 0, "mac")),
        );
        let mut bn_b = BookNotesDomain {
            file_hash: "h".into(),
            pdf_markup_hlc: Hlc::zero(),
            ..Default::default()
        };
        bn_b.pdf_annotations.insert(
            "markup".into(),
            Lww::new(json!({"strokes": [], "textBoxes": []}), Hlc::new(999, 0, "mac2")),
        );
        let bnm = merge_book_notes(&bn_a, &bn_b);
        assert_eq!(
            bnm.pdf_annotations["markup"].value["strokes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        // CanonicalFsrsCard survives merge with empty/None peer
        let mut va = VocabDomain::default();
        va.words.insert(
            "hello".into(),
            SyncedVocabWord {
                word: "hello".into(),
                reps: 3,
                last_review_at: 200,
                fsrs: Some(CanonicalFsrsCard {
                    reps: 3,
                    stability: 4.5,
                    difficulty: 5.2,
                    last_review: 200,
                    due: 5000,
                    ..Default::default()
                }),
                updated_hlc: Hlc::new(200, 0, "mac"),
                ..Default::default()
            },
        );
        let mut vb = VocabDomain::default();
        vb.words.insert(
            "hello".into(),
            SyncedVocabWord {
                word: "hello".into(),
                reps: 0,
                last_review_at: 300,
                fsrs: None,
                updated_hlc: Hlc::new(300, 0, "ios"),
                ..Default::default()
            },
        );
        let vm = merge_vocab(&va, &vb);
        assert_eq!(vm.words["hello"].fsrs.as_ref().unwrap().stability, 4.5);

        // New blob path checks
        let sha = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        assert!(is_v2_blob_path(&episode_artifact_blob_path(sha)));
        assert!(is_v2_blob_path(&article_artifact_blob_path(sha)));
    }
}
