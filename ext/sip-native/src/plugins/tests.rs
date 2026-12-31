/**
 * [INPUT]: plugins::{schema, security, sandbox, storage, registry, exec}, tempfile
 * [OUTPUT]: 核对内置图标名和清单往返。offline unit & integration tests verifying validation, static scan, path-jail symlink/traversal protection, Boa sandbox execution of all 3 official plugins, secret scrubbing, Safe Mode gate, SHA-256 integrity, and mobile snapshot export
 * [POS]: Regression suite for ext/sip-native/src/plugins
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use super::registry::{
    bundled_registry_entries, bundled_starter_bundle, resolve_uncached_fallback,
    verify_expected_plugin_id, UncachedFallback,
};
use super::sandbox::{execute_js_action, MemoryKv, SandboxEnv};
use super::schema::{PluginFsScope, PluginManifestV2, PluginPermissions};
use super::security::{
    check_domain_allowed, compute_bundle_sha256, resolve_jailed_path, scrub_secrets,
    validate_manifest, validate_remote_url_pinned,
};
use reqwest::Url;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;

#[test]
fn official_starter_plugins_pass_validation_and_match_registry_sha256() {
    let entries = bundled_registry_entries();
    assert!(entries.len() >= 3, "expected at least 3 registry entries, got {}", entries.len());
    let mut validated_bundled = 0usize;
    for entry in entries {
        let Some((m, s, readme)) = bundled_starter_bundle(&entry.id) else {
            continue;
        };
        validated_bundled += 1;
        assert!(!readme.trim().is_empty());
        let manifest: PluginManifestV2 = serde_json::from_str(m).expect("valid manifest json");
        let report = validate_manifest(&manifest, m, Some(s));
        assert!(
            report.valid,
            "plugin {} failed validation: {:?}",
            entry.id, report.errors
        );
        assert_eq!(report.sha256, entry.sha256, "sha256 mismatch for {}", entry.id);
        assert_eq!(compute_bundle_sha256(m, Some(s)), entry.sha256);
    }
    assert_eq!(validated_bundled, 3);
}

#[test]
fn static_security_scan_blocks_dangerous_js_and_unpinned_urls() {
    let (m, _, _) = bundled_starter_bundle("notion-exporter").unwrap();
    let manifest: PluginManifestV2 = serde_json::from_str(m).unwrap();
    let bad_js = r#"function testConnection() { return eval("1+1"); }"#;
    let report = validate_manifest(&manifest, m, Some(bad_js));
    assert!(!report.valid);
    assert!(report.errors.iter().any(|e| e.contains("eval()")));

    assert!(validate_remote_url_pinned(
        "https://raw.githubusercontent.com/user/repo/main/manifest.json",
        "manifestUrl"
    )
    .is_err());
    assert!(validate_remote_url_pinned(
        "https://raw.githubusercontent.com/user/repo/v1.0.0/manifest.json",
        "manifestUrl"
    )
    .is_ok());
}

#[test]
fn domain_allowlist_and_local_network_guard_work() {
    let notion_perms = PluginPermissions {
        domains: vec!["api.notion.com".into()],
        local_network: false,
        fs: PluginFsScope::None,
        secrets: vec!["notionToken".into()],
        data_scopes: vec!["article".into()],
    };
    assert!(check_domain_allowed(&Url::parse("https://api.notion.com/v1/pages").unwrap(), &notion_perms).is_ok());
    assert!(check_domain_allowed(&Url::parse("https://evil.example.com/steal").unwrap(), &notion_perms).is_err());
    assert!(check_domain_allowed(&Url::parse("http://127.0.0.1:8080/api").unwrap(), &notion_perms).is_err());

    let nas_perms = PluginPermissions {
        domains: vec!["*".into()],
        local_network: true,
        ..Default::default()
    };
    assert!(check_domain_allowed(&Url::parse("http://127.0.0.1:5244/api/fs/list").unwrap(), &nas_perms).is_ok());
}

#[test]
fn path_jail_blocks_traversal_and_writes_inside_picked_dir() {
    let tmp = tempfile::tempdir().unwrap();
    assert!(resolve_jailed_path(tmp.path(), "../outside.md").is_err());
    assert!(resolve_jailed_path(tmp.path(), "/etc/passwd").is_err());
    assert!(resolve_jailed_path(tmp.path(), "Sip Clips/note.md").is_ok());

    #[cfg(unix)]
    {
        let outside = tempfile::tempdir().unwrap();
        let link = tmp.path().join("escape");
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        assert!(resolve_jailed_path(tmp.path(), "escape/pwn.md").is_err());
    }
}

#[test]
fn obsidian_exporter_runs_in_real_boa_sandbox_and_writes_markdown() {
    let tmp = tempfile::tempdir().unwrap();
    let (m, s, _) = bundled_starter_bundle("obsidian-exporter").unwrap();
    let manifest: PluginManifestV2 = serde_json::from_str(m).unwrap();
    let mut settings = HashMap::new();
    settings.insert("subfolder".into(), json!("Sip Notes"));
    settings.insert("includeFrontmatter".into(), json!(true));
    settings.insert("conflictMode".into(), json!("unique"));

    let env = SandboxEnv {
        manifest,
        script: s.to_string(),
        settings,
        secret_values: vec![],
        user_dir: Some(tmp.path().to_path_buf()),
        rt_handle: None,
        kv: Arc::new(MemoryKv::new()),
        offline: true,
    };

    let check = execute_js_action(&env, "testConnection", &json!({})).unwrap();
    assert_eq!(check.data["ok"], json!(true));

    let export = execute_js_action(
        &env,
        "exportItem",
        &json!({
            "kind": "article",
            "title": "Test Note",
            "url": "https://example.com/post",
            "author": "Joe",
            "tags": ["ai", "sip"],
            "markdown": "Hello sandbox!"
        }),
    )
    .unwrap();
    assert_eq!(export.data["ok"], json!(true));
    let rel = export.data["path"].as_str().unwrap();
    let written = std::fs::read_to_string(tmp.path().join(rel)).unwrap();
    assert!(written.contains("title: \"Test Note\""));
    assert!(written.contains("Hello sandbox!"));
}

#[test]
fn notion_exporter_blocks_offline_network_and_scrubs_secrets() {
    let (m, s, _) = bundled_starter_bundle("notion-exporter").unwrap();
    let manifest: PluginManifestV2 = serde_json::from_str(m).unwrap();
    let mut settings = HashMap::new();
    settings.insert("notionToken".into(), json!("secret_super_sensitive_12345"));
    settings.insert("databaseId".into(), json!("0123456789abcdef0123456789abcdef"));

    let env = SandboxEnv {
        manifest,
        script: s.to_string(),
        settings,
        secret_values: vec!["secret_super_sensitive_12345".into()],
        user_dir: None,
        rt_handle: None,
        kv: Arc::new(MemoryKv::new()),
        offline: true,
    };
    let res = execute_js_action(&env, "testConnection", &json!({}));
    assert!(res.is_err());
    let scrubbed = scrub_secrets(
        "Bearer secret_super_sensitive_12345 failed",
        &["secret_super_sensitive_12345".into()],
    );
    assert!(!scrubbed.contains("secret_super_sensitive_12345"));
    assert!(scrubbed.contains("***"));
}

#[test]
fn verify_expected_plugin_id_accepts_match_and_rejects_spoof() {
    let (m, s, _) = bundled_starter_bundle("obsidian-exporter").unwrap();
    let manifest: PluginManifestV2 = serde_json::from_str(m).unwrap();
    let report = validate_manifest(&manifest, m, Some(s));
    assert!(verify_expected_plugin_id("obsidian-exporter", &report).is_ok());
    let err = verify_expected_plugin_id("arxiv-paper-catalog", &report).unwrap_err();
    assert!(err.to_string().contains("插件 ID 不匹配"));
}

#[test]
fn uncached_plugin_fallback_prefers_deep_link_manifest_url() {
    let url = "https://raw.githubusercontent.com/joeseesun/linyan-sip-plugins/v1.0.0/arxiv-paper-catalog/manifest.json";
    assert_eq!(
        resolve_uncached_fallback(Some(url)),
        UncachedFallback::UseManifestUrl(url)
    );
    assert_eq!(
        resolve_uncached_fallback(Some("  ")),
        UncachedFallback::RefreshRegistry
    );
    assert_eq!(
        resolve_uncached_fallback(None),
        UncachedFallback::RefreshRegistry
    );
}

#[test]
fn inbound_feed_and_importer_helpers_render_markdown_and_deduplicate_ids() {
    use super::exec::{
        build_inbound_article, build_inbound_highlight, is_plugin_feed_url, plugin_feed_id,
        render_plugin_body_html,
    };

    assert!(is_plugin_feed_url("sip-plugin://hf-daily-papers-feed"));
    assert!(!is_plugin_feed_url("https://example.com/feed.xml"));
    assert_eq!(plugin_feed_id("hf-daily-papers-feed"), "plugin-hf-daily-papers-feed");

    let html = render_plugin_body_html(
        None,
        Some("# Title\n\n> Quoted <script>alert(1)</script>\n\n- Item [link](https://example.com)\n- Bad [x](javascript:alert(1))"),
    )
    .unwrap();
    assert!(html.contains("<h1>Title</h1>"));
    assert!(html.contains("&lt;script&gt;"));
    assert!(html.contains("<a href=\"https://example.com\""));
    assert!(!html.contains("href=\"javascript:"));

    let raw_art = json!({
        "id": "paper-123",
        "title": "Test Paper",
        "url": "https://huggingface.co/papers/123",
        "markdown": "Summary body",
        "tags": ["ai", "papers"],
        "publishedAt": "2026-12-29T10:00:00Z"
    });
    let a1 = build_inbound_article("hf-daily-papers-feed", "plugin-hf-daily-papers-feed", "HF Papers", &raw_art).unwrap();
    let a2 = build_inbound_article("hf-daily-papers-feed", "plugin-hf-daily-papers-feed", "HF Papers", &raw_art).unwrap();
    assert_eq!(a1.id, a2.id);
    assert!(a1.id.starts_with("plugin:hf-daily-papers-feed:"));
    assert_eq!(a1.source_id, "plugin-hf-daily-papers-feed");
    assert_eq!(a1.labels, vec!["ai", "papers"]);
    assert!(a1.content_html.unwrap().contains("<p>Summary body</p>"));

    let raw_hl = json!({
        "externalId": "rd-hl-9",
        "sourceTitle": "Great Essay",
        "sourceUrl": "https://example.com/essay",
        "quoteOrig": "Focus on fundamentals.",
        "note": "Key takeaway",
        "tags": ["reading"]
    });
    let h1 = build_inbound_highlight("raindrop-importer", "plugin-raindrop-importer", &raw_hl).unwrap();
    let h2 = build_inbound_highlight("raindrop-importer", "plugin-raindrop-importer", &raw_hl).unwrap();
    assert_eq!(h1.id, h2.id);
    assert_eq!(h1.external_id, "plugin:raindrop-importer:rd-hl-9");
    assert_eq!(h1.source_kind, "web_clip");
}

#[test]
fn inbound_feed_and_importer_run_in_real_boa_sandbox() {
    let manifest_json = r#"{
        "schemaVersion": 2,
        "id": "demo-inbound",
        "name": "Demo Inbound",
        "version": "1.0.0",
        "category": "import",
        "runtime": "js-sandbox",
        "entry": "main.js",
        "capabilities": ["feed", "importer"],
        "permissions": { "domains": [], "localNetwork": false, "fs": "none", "secrets": [], "dataScopes": [] },
        "settingsSchema": []
    }"#;
    let script = r#"
        globalThis.plugin = {
            testConnection: function () { return { ok: true, message: "ok" }; },
            feedFetchItems: function (ctx, params) {
                return {
                    feedTitle: "Demo Stream",
                    items: [{ id: "1", title: "Hello", url: "https://example.com/1", markdown: "World" }],
                    nextCursor: "c1"
                };
            },
            importBatch: function (ctx, params) {
                return {
                    articles: [{ id: "a1", title: "Saved", url: "https://example.com/a1", bookmarked: true }],
                    highlights: [{ externalId: "h1", quoteOrig: "Quote", sourceUrl: "https://example.com/a1" }],
                    hasMore: false
                };
            }
        };
    "#;
    let manifest: PluginManifestV2 = serde_json::from_str(manifest_json).unwrap();
    let report = validate_manifest(&manifest, manifest_json, Some(script));
    assert!(report.valid, "errors: {:?}", report.errors);

    let env = SandboxEnv {
        manifest,
        script: script.to_string(),
        settings: HashMap::new(),
        secret_values: vec![],
        user_dir: None,
        rt_handle: None,
        kv: Arc::new(MemoryKv::new()),
        offline: true,
    };
    let feed_res = execute_js_action(&env, "feedFetchItems", &json!({ "limit": 50 })).unwrap();
    assert_eq!(feed_res.data["items"].as_array().unwrap().len(), 1);
    assert_eq!(feed_res.data["nextCursor"], json!("c1"));

    let imp_res = execute_js_action(&env, "importBatch", &json!({ "limit": 100 })).unwrap();
    assert_eq!(imp_res.data["articles"].as_array().unwrap().len(), 1);
    assert_eq!(imp_res.data["highlights"].as_array().unwrap().len(), 1);
}

#[test]
fn v22_sandbox_helpers_html_xml_hmac_and_protocol_version() {
    let manifest_json = r#"{
        "schemaVersion": 2,
        "protocolVersion": "2.2",
        "id": "helper-demo",
        "name": "Helper Demo",
        "version": "1.0.0",
        "runtime": "js-sandbox",
        "entry": "main.js",
        "capabilities": ["feed"],
        "permissions": { "domains": [], "localNetwork": false, "fs": "none", "secrets": [], "dataScopes": [] },
        "settingsSchema": []
    }"#;
    let script = r#"
        globalThis.plugin = {
            runHelpers: function (ctx, input) {
                var els = sip.html.select(input.html, "a.item");
                var xml = sip.xml.parse(input.xml);
                var sig = sip.utils.hmacSha256("secret-key", "hello");
                return {
                    protocolVersion: ctx.protocolVersion,
                    els: els,
                    xmlRoot: xml.tag,
                    xmlChildText: xml.children[0].text,
                    sig: sig
                };
            }
        };
    "#;
    let manifest: PluginManifestV2 = serde_json::from_str(manifest_json).unwrap();
    let report = validate_manifest(&manifest, manifest_json, Some(script));
    assert!(report.valid, "errors: {:?}", report.errors);

    let env = SandboxEnv {
        manifest,
        script: script.to_string(),
        settings: HashMap::new(),
        secret_values: vec![],
        user_dir: None,
        rt_handle: None,
        kv: Arc::new(MemoryKv::new()),
        offline: true,
    };
    let res = execute_js_action(
        &env,
        "runHelpers",
        &json!({
            "html": r#"<div><a class="item" href="https://example.com/1">One</a><a class="item" href="https://example.com/2">Two</a></div>"#,
            "xml": r#"<ComicInfo><Title>Chapter 1</Title></ComicInfo>"#
        }),
    )
    .unwrap();
    assert_eq!(res.data["protocolVersion"], json!("2.2"));
    assert_eq!(res.data["els"].as_array().unwrap().len(), 2);
    assert_eq!(res.data["els"][0]["text"], json!("One"));
    assert_eq!(res.data["els"][0]["attrs"]["href"], json!("https://example.com/1"));
    assert_eq!(res.data["xmlRoot"], json!("ComicInfo"));
    assert_eq!(res.data["xmlChildText"], json!("Chapter 1"));
    // Expected HMAC-SHA256("secret-key", "hello")
    let sig = res.data["sig"].as_str().unwrap();
    assert_eq!(sig.len(), 64);
    assert_eq!(sig, "98e7ffb964bb5a3f902db1fc101a5baa98b6f2cd56858210c9d70f26ac762fc7");
}

#[test]
fn v22_manifest_validation_checks_funding_url_hook_events_and_new_fields() {
    let valid_json = r#"{
        "schemaVersion": 2,
        "protocolVersion": "2.2",
        "minSipVersion": "1.2.0",
        "fundingUrl": "https://github.com/sponsors/example",
        "hookEvents": ["onArticleIngest", "onHighlightCreated", "onArticleRead", "onBookImported"],
        "id": "v22-full",
        "name": "V22 Full",
        "version": "1.0.0",
        "runtime": "js-sandbox",
        "entry": "main.js",
        "capabilities": ["exporter", "catalog", "feed", "importer", "sync", "comic", "translator", "assistant_tool", "hook"],
        "permissions": { "domains": ["api.example.com"], "localNetwork": false, "fs": "none", "secrets": [], "dataScopes": [] },
        "settingsSchema": [
            { "key": "cats", "label": "Categories", "kind": "multi-select", "dynamicOptionsAction": "listCategories" },
            { "key": "tags", "label": "Tags", "kind": "tags" }
        ]
    }"#;
    let script = "globalThis.plugin = { testConnection: function() { return { ok: true }; } };";
    let manifest: PluginManifestV2 = serde_json::from_str(valid_json).unwrap();
    let report = validate_manifest(&manifest, valid_json, Some(script));
    assert!(report.valid, "unexpected errors: {:?}", report.errors);
    assert_eq!(manifest.capabilities.len(), 9);
    assert_eq!(
        manifest.settings_schema[0].dynamic_options_action.as_deref(),
        Some("listCategories")
    );

    let mut bad_http_funding = manifest.clone();
    bad_http_funding.funding_url = Some("http://insecure.example.com/sponsor".into());
    let r1 = validate_manifest(&bad_http_funding, valid_json, Some(script));
    assert!(!r1.valid);
    assert!(r1.errors.iter().any(|e| e.contains("fundingUrl")));

    let mut bad_hook = manifest.clone();
    bad_hook.hook_events = vec!["onUnknownEvent".into()];
    let r2 = validate_manifest(&bad_hook, valid_json, Some(script));
    assert!(!r2.valid);
    assert!(r2.errors.iter().any(|e| e.contains("hookEvent")));
}

#[test]
fn v22_comic_actions_ticket_minting_and_header_stripping() {
    use super::comic::{
        mint_plugin_asset_url_parts, resolve_plugin_asset_ticket, rewrite_comic_value_with_ports,
    };

    let perms = PluginPermissions {
        domains: vec!["cdn.comic.example".into()],
        local_network: false,
        ..Default::default()
    };

    let ok_url = mint_plugin_asset_url_parts(
        4321,
        "tok123",
        "demo-comic",
        &perms,
        "https://cdn.comic.example/p1.jpg",
        vec![("Referer".into(), "https://comic.example/".into())],
    )
    .unwrap();
    assert!(ok_url.starts_with("http://127.0.0.1:4321/plugin-asset?ticket="));
    assert!(ok_url.contains("token=tok123"));

    let parsed = Url::parse(&ok_url).unwrap();
    let (_, tk) = parsed.query_pairs().find(|(k, _)| k == "ticket").unwrap();
    let resolved = resolve_plugin_asset_ticket(&tk).unwrap();
    assert_eq!(resolved.url, "https://cdn.comic.example/p1.jpg");
    assert_eq!(resolved.headers[0].0, "Referer");

    // Disallowed domain must be rejected BEFORE minting.
    assert!(mint_plugin_asset_url_parts(
        4321,
        "tok123",
        "demo-comic",
        &perms,
        "https://evil.example/steal.jpg",
        vec![],
    )
    .is_err());

    let mut val = json!({
        "defaultHeaders": { "Referer": "https://comic.example/", "User-Agent": "Sip" },
        "items": [
            {
                "id": "s1",
                "title": "Series One",
                "coverUrl": "https://cdn.comic.example/cover.jpg",
                "coverHeaders": { "X-Cover": "1" }
            }
        ],
        "pages": [
            {
                "index": 0,
                "url": "https://cdn.comic.example/ch1/001.jpg",
                "headers": { "X-Page": "a" }
            }
        ]
    });
    rewrite_comic_value_with_ports(4321, "tok123", "demo-comic", &perms, &mut val);
    assert!(val.get("defaultHeaders").is_none());
    assert!(val["items"][0].get("coverHeaders").is_none());
    assert!(val["pages"][0].get("headers").is_none());
    let cover = val["items"][0]["coverUrl"].as_str().unwrap();
    assert!(cover.contains("/plugin-asset?ticket="));
    let page_url = val["pages"][0]["url"].as_str().unwrap();
    let parsed_p = Url::parse(page_url).unwrap();
    let (_, ptk) = parsed_p.query_pairs().find(|(k, _)| k == "ticket").unwrap();
    let p_resolved = resolve_plugin_asset_ticket(&ptk).unwrap();
    assert!(p_resolved.headers.iter().any(|(k, v)| k == "Referer" && v == "https://comic.example/"));
    assert!(p_resolved.headers.iter().any(|(k, v)| k == "X-Page" && v == "a"));

    // Comic actions execute in real Boa sandbox.
    let manifest_json = r#"{
        "schemaVersion": 2,
        "id": "demo-comic",
        "name": "Demo Comic",
        "version": "1.0.0",
        "runtime": "js-sandbox",
        "entry": "main.js",
        "capabilities": ["comic"],
        "permissions": { "domains": ["cdn.comic.example"], "localNetwork": false, "fs": "none", "secrets": [], "dataScopes": [] },
        "settingsSchema": []
    }"#;
    let script = r#"
        globalThis.plugin = {
            comicBrowse: function (ctx, p) { return { items: [{ id: "s1", title: "One", coverUrl: "https://cdn.comic.example/c.jpg" }], hasMore: false }; },
            comicSearch: function (ctx, p) { return { items: [{ id: "s1", title: p.query }], hasMore: false }; },
            comicDetail: function (ctx, p) { return { id: p.seriesId, title: "One", chapters: [{ id: "c1", title: "Ch 1" }] }; },
            comicChapterPages: function (ctx, p) { return { chapterId: p.chapterId, readingDirection: "rtl", pages: [{ index: 0, url: "https://cdn.comic.example/p0.jpg" }] }; }
        };
    "#;
    let manifest: PluginManifestV2 = serde_json::from_str(manifest_json).unwrap();
    let env = SandboxEnv {
        manifest,
        script: script.to_string(),
        settings: HashMap::new(),
        secret_values: vec![],
        user_dir: None,
        rt_handle: None,
        kv: Arc::new(MemoryKv::new()),
        offline: true,
    };
    assert_eq!(execute_js_action(&env, "comicBrowse", &json!({ "page": 1 })).unwrap().data["items"].as_array().unwrap().len(), 1);
    assert_eq!(execute_js_action(&env, "comicSearch", &json!({ "query": "ninja" })).unwrap().data["items"][0]["title"], json!("ninja"));
    assert_eq!(execute_js_action(&env, "comicDetail", &json!({ "seriesId": "s1" })).unwrap().data["chapters"].as_array().unwrap().len(), 1);
    assert_eq!(execute_js_action(&env, "comicChapterPages", &json!({ "chapterId": "c1" })).unwrap().data["readingDirection"], json!("rtl"));
}

#[test]
fn v22_cbz_natural_sort_comic_info_and_single_page_random_access() {
    use super::comic::{
        list_cbz_image_entries, natural_cmp, parse_comic_info_xml, read_cbz_page_bytes_from_path,
    };
    use std::cmp::Ordering;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    assert_eq!(natural_cmp("page_2.jpg", "page_10.jpg"), Ordering::Less);
    assert_eq!(natural_cmp("ch01_p009.png", "ch01_p010.png"), Ordering::Less);

    let rtl_meta = parse_comic_info_xml(
        "<ComicInfo><Series>Naruto</Series><Title>Vol 1</Title><Writer>Kishimoto</Writer><Manga>YesAndRightToLeft</Manga></ComicInfo>",
    );
    assert_eq!(rtl_meta.series.as_deref(), Some("Naruto"));
    assert_eq!(rtl_meta.title.as_deref(), Some("Vol 1"));
    assert_eq!(rtl_meta.writer.as_deref(), Some("Kishimoto"));
    assert_eq!(rtl_meta.reading_direction.as_deref(), Some("rtl"));

    let webtoon_meta = parse_comic_info_xml("<ComicInfo><Format>Webtoon</Format></ComicInfo>");
    assert_eq!(webtoon_meta.reading_direction.as_deref(), Some("webtoon"));

    let tmp = tempfile::tempdir().unwrap();
    let cbz_path = tmp.path().join("sample.cbz");
    {
        let f = std::fs::File::create(&cbz_path).unwrap();
        let mut w = ZipWriter::new(f);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        w.start_file("ComicInfo.xml", opts).unwrap();
        w.write_all(b"<ComicInfo><Title>Test CBZ</Title><Manga>YesAndRightToLeft</Manga></ComicInfo>").unwrap();
        w.start_file("__MACOSX/._page_1.jpg", opts).unwrap();
        w.write_all(b"junk").unwrap();
        w.start_file(".hidden.png", opts).unwrap();
        w.write_all(b"hidden").unwrap();
        w.start_file("page_10.png", opts).unwrap();
        w.write_all(&[0x89, 0x50, 0x4E, 0x47, 10]).unwrap();
        w.start_file("page_2.jpg", opts).unwrap();
        w.write_all(&[0xFF, 0xD8, 0xFF, 2]).unwrap();
        w.start_file("page_1.jpg", opts).unwrap();
        w.write_all(&[0xFF, 0xD8, 0xFF, 1]).unwrap();
        w.finish().unwrap();
    }

    let (entries, meta) = list_cbz_image_entries(&cbz_path).unwrap();
    assert_eq!(entries, vec!["page_1.jpg", "page_2.jpg", "page_10.png"]);
    assert_eq!(meta.reading_direction.as_deref(), Some("rtl"));

    let (p2_bytes, p2_mime) = read_cbz_page_bytes_from_path(&cbz_path, 1).unwrap();
    assert_eq!(p2_bytes, vec![0xFF, 0xD8, 0xFF, 2]);
    assert_eq!(p2_mime, "image/jpeg");

    let (p3_bytes, p3_mime) = read_cbz_page_bytes_from_path(&cbz_path, 2).unwrap();
    assert_eq!(p3_bytes, vec![0x89, 0x50, 0x4E, 0x47, 10]);
    assert_eq!(p3_mime, "image/png");

    assert!(read_cbz_page_bytes_from_path(&cbz_path, 3).is_err());
}

#[test]
fn v22_comic_progress_sqlite_kv_roundtrip() {
    use super::comic::{
        get_comic_progress_in_db, list_comic_progress_in_db, save_comic_progress_in_db,
    };
    use super::schema::ComicProgressRecord;

    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("rss.sqlite");
    let mut db = crate::rss_db::RssDb::open(&db_path).unwrap();

    let r1 = ComicProgressRecord {
        plugin_id: "comic-a".into(),
        series_id: "s1".into(),
        series_title: Some("Alpha".into()),
        cover_url: Some("https://cdn.comic.example/a.jpg".into()),
        chapter_id: "c1".into(),
        chapter_title: Some("Ch 1".into()),
        page_index: 5,
        total_pages: 20,
        reading_mode: Some("webtoon".into()),
        updated_at: 100,
    };
    let r2 = ComicProgressRecord {
        plugin_id: "comic-b".into(),
        series_id: "s2".into(),
        series_title: Some("Beta".into()),
        cover_url: None,
        chapter_id: "c3".into(),
        chapter_title: None,
        page_index: 2,
        total_pages: 10,
        reading_mode: Some("rtl".into()),
        updated_at: 200,
    };
    save_comic_progress_in_db(&mut db, &r1).unwrap();
    save_comic_progress_in_db(&mut db, &r2).unwrap();

    let got = get_comic_progress_in_db(&db, "comic-a", "s1").unwrap();
    assert_eq!(got.page_index, 5);
    assert_eq!(got.reading_mode.as_deref(), Some("webtoon"));
    assert!(get_comic_progress_in_db(&db, "comic-a", "missing").is_none());

    let all = list_comic_progress_in_db(&db, None);
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].plugin_id, "comic-b");

    let filtered = list_comic_progress_in_db(&db, Some("comic-a"));
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].series_id, "s1");
}

#[test]
fn v22_translator_assistant_tool_and_hook_run_in_boa_sandbox() {
    let manifest_json = r#"{
        "schemaVersion": 2,
        "id": "ext-bundle",
        "name": "Ext Bundle",
        "version": "1.0.0",
        "runtime": "js-sandbox",
        "entry": "main.js",
        "capabilities": ["translator", "assistant_tool", "hook"],
        "hookEvents": ["onHighlightCreated"],
        "permissions": { "domains": [], "localNetwork": false, "fs": "none", "secrets": [], "dataScopes": [] },
        "settingsSchema": []
    }"#;
    let script = r#"
        globalThis.plugin = {
            translateBatch: function (ctx, p) {
                return { translations: p.texts.map(function (t) { return "[" + p.to + "]" + t; }), detectedLang: "en" };
            },
            lookupTerm: function (ctx, p) {
                return { term: p.term, phonetic: "/tɜːm/", summary: "Demo summary for " + p.term };
            },
            listTools: function () {
                return { tools: [{ name: "echo_tool", description: "Echo input" }] };
            },
            callTool: function (ctx, p) {
                return { ok: true, echo: p.arguments.text, name: p.name };
            },
            transformItem: function (ctx, item) {
                return { ok: true, title: "[T] " + item.title };
            },
            onEvent: function (ctx, ev) {
                return { ok: true, handled: ev.event };
            }
        };
    "#;
    let manifest: PluginManifestV2 = serde_json::from_str(manifest_json).unwrap();
    let env = SandboxEnv {
        manifest,
        script: script.to_string(),
        settings: HashMap::new(),
        secret_values: vec![],
        user_dir: None,
        rt_handle: None,
        kv: Arc::new(MemoryKv::new()),
        offline: true,
    };

    let tr = execute_js_action(&env, "translateBatch", &json!({ "texts": ["hi", "bye"], "to": "zh" })).unwrap();
    assert_eq!(tr.data["translations"], json!(["[zh]hi", "[zh]bye"]));
    assert_eq!(tr.data["detectedLang"], json!("en"));

    let lk = execute_js_action(&env, "lookupTerm", &json!({ "term": "serendipity" })).unwrap();
    assert_eq!(lk.data["summary"], json!("Demo summary for serendipity"));

    let tools = execute_js_action(&env, "listTools", &json!({})).unwrap();
    assert_eq!(tools.data["tools"][0]["name"], json!("echo_tool"));

    let called = execute_js_action(&env, "callTool", &json!({ "name": "echo_tool", "arguments": { "text": "ping" } })).unwrap();
    assert_eq!(called.data["echo"], json!("ping"));

    let tf = execute_js_action(&env, "transformItem", &json!({ "title": "Hello" })).unwrap();
    assert_eq!(tf.data["title"], json!("[T] Hello"));

    let ev = execute_js_action(&env, "onEvent", &json!({ "event": "onHighlightCreated", "data": {} })).unwrap();
    assert_eq!(ev.data["handled"], json!("onHighlightCreated"));
}

#[test]
fn v22_run_log_ring_buffer_scrubs_secrets_and_parses_error_codes() {
    use super::exec::{list_plugin_run_logs, record_plugin_run_log};
    use super::sandbox::parse_plugin_error_code;

    assert_eq!(
        parse_plugin_error_code("NOT_CONFIGURED: missing API key"),
        Some("NOT_CONFIGURED".into())
    );
    assert_eq!(
        parse_plugin_error_code("插件执行失败：Error: AUTH_EXPIRED: please login again"),
        Some("AUTH_EXPIRED".into())
    );
    assert_eq!(
        parse_plugin_error_code("RATE_LIMITED: retry after 60s"),
        Some("RATE_LIMITED".into())
    );
    assert_eq!(
        parse_plugin_error_code("UPSTREAM_ERROR: 502"),
        Some("UPSTREAM_ERROR".into())
    );
    assert_eq!(parse_plugin_error_code("plain failure"), None);

    let pid = "log-test-unique";
    for i in 0..130 {
        record_plugin_run_log(
            pid,
            "testAction",
            i % 2 == 0,
            i,
            if i % 2 == 0 {
                None
            } else {
                Some("AUTH_EXPIRED: token secret_xyz_9999 expired")
            },
            &["secret_xyz_9999".into()],
        );
    }
    let logs = list_plugin_run_logs(Some(pid), 200);
    assert!(logs.len() <= 120);
    let err_entry = logs.iter().find(|e| !e.ok).unwrap();
    assert_eq!(err_entry.error_code.as_deref(), Some("AUTH_EXPIRED"));
    let msg = err_entry.error_message.as_deref().unwrap();
    assert!(!msg.contains("secret_xyz_9999"));
    assert!(msg.contains("***"));
}

#[test]
fn plugin_icons_roundtrip_and_reject_unknown_sources() {
    let (raw, script, _) = bundled_starter_bundle("notion-exporter").unwrap();
    let mut value: serde_json::Value = serde_json::from_str(raw).unwrap();
    for (name, valid) in [
        ("sip:observatory", true), ("lucide:book-open", true),
        ("sip:headphones", true), ("sip:coffee", true), ("sip:headphones@plum", false),
        ("lucide:book-open@ink", true), ("lucide:book-open@unknown", false),
        ("sip:book@ink", false), ("lucide:book-open@ink@ember", false),
        ("sip:missing", false), ("https://example.org/icon.png", false), ("../local.svg", false),
    ] {
        value["icon"] = json!(name);
        let manifest: PluginManifestV2 = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(&manifest).unwrap()["icon"], name);
        let report = validate_manifest(&manifest, &value.to_string(), Some(script));
        assert_eq!(report.valid, valid, "{name}: {:?}", report.errors);
        let mut entry = serde_json::to_value(&bundled_registry_entries()[0]).unwrap();
        entry["icon"] = json!(name);
        let parsed: super::schema::RegistryEntry = serde_json::from_value(entry).unwrap();
        assert_eq!(parsed.icon.as_deref(), Some(name));
    }
}

#[test]
fn catalog_cover_gallery_rewriting_and_diagnostics() {
    use super::comic::{check_catalog_image_domains, rewrite_comic_value_with_ports};
    use super::schema::PluginCatalogConfig;

    let perms = PluginPermissions {
        domains: vec!["cdn.books.example".into()],
        local_network: false,
        ..Default::default()
    };

    // Manifest supports optional declarative catalog block and remains backward compatible when omitted.
    let mut mval = json!({
        "schemaVersion": 2,
        "id": "demo-lib",
        "name": "Demo Library",
        "version": "1.0.0",
        "runtime": "js-sandbox",
        "entry": "main.js",
        "capabilities": ["catalog"],
        "permissions": { "domains": ["cdn.books.example"] },
        "settingsSchema": []
    });
    let without_catalog: PluginManifestV2 = serde_json::from_value(mval.clone()).unwrap();
    assert!(without_catalog.catalog.is_none());
    mval["catalog"] = json!({
        "defaultLayout": "bookshelf",
        "coverAspect": "book",
        "coverFit": "cover",
        "cardStyle": "side-cover",
        "searchPlaceholder": "搜书名、作者或 ISBN…",
        "primaryActionLabel": "加入书架",
        "showUnimportedFilter": true
    });
    let with_catalog: PluginManifestV2 = serde_json::from_value(mval).unwrap();
    let cfg: &PluginCatalogConfig = with_catalog.catalog.as_ref().unwrap();
    assert_eq!(cfg.default_layout.as_deref(), Some("bookshelf"));
    assert_eq!(cfg.cover_aspect.as_deref(), Some("book"));
    assert_eq!(cfg.search_placeholder.as_deref(), Some("搜书名、作者或 ISBN…"));

    // Pure domain diagnostic deduplicates repeated blocked CDN domains.
    let sample = json!({
        "hero": { "coverUrl": "https://cdn.books.example/hero.jpg" },
        "items": [
            { "id": "1", "coverUrl": "https://blocked-cdn.example/1.jpg" },
            { "id": "2", "coverUrl": "https://blocked-cdn.example/2.jpg" },
            {
                "id": "3",
                "coverUrl": "https://cdn.books.example/3.jpg",
                "gallery": [
                    "https://cdn.books.example/g1.jpg",
                    { "url": "https://cdn.books.example/g2.jpg", "caption": "目录" },
                    { "url": "https://blocked-cdn.example/g3.jpg", "caption": "拦截" }
                ]
            }
        ]
    });
    let warnings = check_catalog_image_domains(&perms, &sample);
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].contains("blocked-cdn.example"));

    // Rewriter converts allowed hero/cover/gallery URLs, strips headers, and drops blocked URLs.
    let mut rw = sample;
    rw["defaultHeaders"] = json!({ "Referer": "https://books.example/" });
    rw["items"][2]["coverHeaders"] = json!({ "X-Cover": "yes" });
    rw["items"][2]["gallery"][1]["headers"] = json!({ "X-Gal": "ok" });
    rewrite_comic_value_with_ports(4321, "tok999", "demo-lib", &perms, &mut rw);

    assert!(rw.get("defaultHeaders").is_none());
    assert!(rw["hero"]["coverUrl"].as_str().unwrap().contains("/plugin-asset?ticket="));
    assert!(rw["items"][0]["coverUrl"].is_null());
    assert!(rw["items"][2]["coverUrl"].as_str().unwrap().contains("/plugin-asset?ticket="));
    assert!(rw["items"][2].get("coverHeaders").is_none());
    let gal = rw["items"][2]["gallery"].as_array().unwrap();
    assert_eq!(gal.len(), 2);
    assert!(gal[0].as_str().unwrap().contains("/plugin-asset?ticket="));
    assert!(gal[1]["url"].as_str().unwrap().contains("/plugin-asset?ticket="));
    assert!(gal[1].get("headers").is_none());

    // Sandbox executes catalogDetail & catalogAction hooks cleanly and rewrites cover/gallery URLs.
    let script = r#"
        globalThis.plugin = {
            catalogDetail: function (ctx, input) {
                return {
                    id: input.id,
                    summary: "完整简介",
                    coverUrl: "https://cdn.books.example/detail.jpg",
                    gallery: ["https://cdn.books.example/g1.jpg"],
                    variants: [{ id: "v-epub", label: "EPUB", format: "epub", size: "1.2 MB" }]
                };
            },
            catalogAction: function (ctx, input) {
                return {
                    ok: true,
                    message: "已执行 " + input.actionId,
                    patchItem: { id: input.itemId, badge: "已收藏", coverUrl: "https://cdn.books.example/p.jpg" },
                    refresh: true
                };
            }
        };
    "#;
    let env = SandboxEnv {
        manifest: with_catalog,
        script: script.to_string(),
        settings: HashMap::new(),
        secret_values: vec![],
        user_dir: None,
        rt_handle: None,
        kv: Arc::new(MemoryKv::new()),
        offline: true,
    };
    let mut detail_res = execute_js_action(&env, "catalogDetail", &json!({ "id": "b1" })).unwrap();
    rewrite_comic_value_with_ports(4321, "tok999", "demo-lib", &perms, &mut detail_res.data);
    assert_eq!(detail_res.data["summary"], "完整简介");
    assert!(detail_res.data["coverUrl"].as_str().unwrap().contains("/plugin-asset?ticket="));
    assert!(detail_res.data["gallery"][0].as_str().unwrap().contains("/plugin-asset?ticket="));
    assert_eq!(detail_res.data["variants"][0]["id"], "v-epub");

    let mut action_res = execute_js_action(
        &env,
        "catalogAction",
        &json!({ "actionId": "fav", "itemId": "b1" }),
    )
    .unwrap();
    rewrite_comic_value_with_ports(4321, "tok999", "demo-lib", &perms, &mut action_res.data);
    assert_eq!(action_res.data["ok"], true);
    assert_eq!(action_res.data["message"], "已执行 fav");
    assert_eq!(action_res.data["patchItem"]["badge"], "已收藏");
    assert!(action_res.data["patchItem"]["coverUrl"].as_str().unwrap().contains("/plugin-asset?ticket="));
    assert_eq!(action_res.data["refresh"], true);
}
