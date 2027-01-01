/**
 * [INPUT]: depends on schema, security, sandbox, storage, registry, exec sub-modules
 * [OUTPUT]: exports neutral sip-plugin/v2 desktop plugin marketplace engine (Safe Mode, JS sandbox, decentralized registries, SHA-256 verification, exporter/catalog/feed/sync dispatch)
 * [POS]: ext/sip-native/src/plugins — zero third-party code bundled beyond 3 MIT reference starter plugins
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
pub mod comic;
pub mod exec;
pub mod registry;
pub mod sandbox;
pub mod schema;
pub mod security;
pub mod storage;

#[cfg(test)]
mod tests;

pub use comic::{
    check_catalog_image_domains, download_comic_chapter_cbz, get_cbz_manifest, get_comic_progress,
    list_comic_progress, mint_plugin_asset_url, read_cbz_page_bytes_from_db,
    resolve_plugin_asset_ticket, rewrite_catalog_covers, rewrite_catalog_covers_with_logs,
    rewrite_comic_value, run_comic_browse, run_comic_detail, run_comic_pages, run_comic_search,
    save_comic_progress,
};
pub use exec::{
    build_agent_prompt, dispatch_plugin_hooks_async, install_local_plugin_dir, is_plugin_feed_url,
    list_plugin_run_logs, plugin_feed_id, refresh_plugin_feed, run_assistant_call_tool,
    run_assistant_list_tools, run_catalog_action, run_catalog_detail, run_catalog_download,
    run_catalog_import, run_catalog_list, run_catalog_search,
    run_dynamic_setting_options, run_export, run_feed_fetch, run_hook_event, run_hook_transform,
    run_inbound_import, run_lookup_term, run_plugin_action, run_plugin_action_with_limits,
    run_sync, run_translate_batch, test_plugin_connection,
};
pub use registry::{
    add_registry, browse_marketplace, install_plugin, preview_plugin, record_plugin_view,
    refresh_registries, remove_registry, toggle_registry, uninstall_plugin, update_plugin,
};
pub use schema::*;
pub use security::{compute_bundle_sha256, sha256_hex, validate_manifest};
pub use storage::{
    export_mobile_compatible_snapshot, get_safe_mode_state, list_installed_plugins,
    list_registries, save_plugin_settings, set_plugin_enabled, set_safe_mode,
};
