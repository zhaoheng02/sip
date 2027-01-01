//! [INPUT]: 只合并摘要匹配的设备副本。上层提供本机数据库与同步传输层。协议来自 sip-sync-core。
//! [OUTPUT]: 阅读记忆、界面与模型偏好。
//! [POS]: 共享键白名单隔离快捷提示词。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;

// ── 8. AI Reading Memory ─────────────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_memory(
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
    let local = {
        let db = state.rss_db.lock();
        let md = db.get_sip_settings().ai_memory_markdown;
        let mts = db
            .get_kv("ai_memory_updated_at")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        MemoryDomain {
            version: PROTOCOL_VERSION,
            updated_hlc: clock.last(),
            memory_md: Lww::new(md, Hlc::from_legacy_ms(mts)),
            entries: BTreeMap::new(),
        }
    };
    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_MEMORY, peer_marks, force_scan) {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<MemoryDomain>(
            client,
            pid,
            manifest,
            DOMAIN_MEMORY,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        merged = merge_memory(&merged, &remote);
        got_remote = true;
    }
    if got_remote && merged.memory_md.value != local.memory_md.value {
        let db = state.rss_db.lock();
        let mut s = db.get_sip_settings();
        s.ai_memory_markdown = merged.memory_md.value.clone();
        let _ = db.save_sip_settings(&s);
        let _ = db.set_kv("ai_memory_updated_at", &merged.memory_md.hlc.as_ms().to_string());
        report.memory_synced = true;
    }
    stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_MEMORY),
        &merged,
        DOMAIN_MEMORY,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )
}

// ── 9. Settings, Non-Local AI Config & API Keys ──────────────────────────────

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct ApiKeyStateEntry {
    #[serde(default)]
    hash: String,
    #[serde(default)]
    updated_ms: i64,
}

fn load_api_key_state(state: &SipState) -> BTreeMap<String, ApiKeyStateEntry> {
    state
        .rss_db
        .lock()
        .get_kv(KV_API_KEY_STATE)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_api_key_state(state: &SipState, map: &BTreeMap<String, ApiKeyStateEntry>) {
    if let Ok(raw) = serde_json::to_string(map) {
        let _ = state.rss_db.lock().set_kv(KV_API_KEY_STATE, &raw);
    }
}

fn hash_key_value(val: &str) -> String {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        String::new()
    } else {
        sha256_bytes(trimmed.as_bytes())
    }
}

const KV_AI_CONFIG_HASH: &str = "sync_v2_ai_config_hash";
const KV_AI_CONFIG_UPDATED_AT: &str = "sync_v2_ai_config_updated_at";
const KV_QUICK_PROMPTS_STATE: &str = "sync_v2_quick_prompts_state";

fn load_quick_prompts_state(state: &SipState) -> BTreeMap<String, ApiKeyStateEntry> {
    state
        .rss_db
        .lock()
        .get_kv(KV_QUICK_PROMPTS_STATE)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_quick_prompts_state(state: &SipState, map: &BTreeMap<String, ApiKeyStateEntry>) {
    if let Ok(raw) = serde_json::to_string(map) {
        let _ = state.rss_db.lock().set_kv(KV_QUICK_PROMPTS_STATE, &raw);
    }
}

fn hash_json_value(val: &Value) -> String {
    let raw = serde_json::to_vec(val).unwrap_or_default();
    sha256_bytes(&raw)
}

fn compute_ai_config_map(stored: &Value) -> BTreeMap<String, Value> {
    let shared = subcast_core::ai_sync::shared_settings(stored);
    let mut out = BTreeMap::new();
    for (k, v) in shared {
        if k == "quickPrompts" {
            continue;
        }
        if k == "providers" {
            if let Some(obj) = v.as_object() {
                let filtered: serde_json::Map<String, Value> = obj
                    .iter()
                    .filter(|(id, def)| !is_local_only_provider(id, Some(def)))
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                out.insert(k, Value::Object(filtered));
            }
        } else {
            out.insert(k, v);
        }
    }
    out
}

fn collect_local_quick_prompts(state: &SipState) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    let stored = media_ops::get_settings(&state.subcast).unwrap_or(Value::Null);
    if let Some(arr) = stored.get("quickPrompts").and_then(Value::as_array) {
        for raw in arr {
            let Some(obj) = raw.as_object() else {
                continue;
            };
            let id = obj.get("id").and_then(Value::as_str).unwrap_or("").trim();
            if id.is_empty() {
                continue;
            }
            let mut item = obj.clone();
            if !item.contains_key("scope") {
                item.insert("scope".into(), json!("all"));
            }
            out.insert(id.to_string(), Value::Object(item));
        }
    }
    let book_prompts: Vec<crate::book_db::BookQuickPrompt> = state
        .book_db
        .lock()
        .get_kv("quick_prompts")
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    for p in book_prompts {
        let id = p.id.trim();
        let name = p.name.trim();
        let prompt = p.prompt.trim();
        if id.is_empty() || name.is_empty() || prompt.is_empty() {
            continue;
        }
        let key = if id.starts_with("book:") {
            id.to_string()
        } else {
            format!("book:{id}")
        };
        out.insert(
            key,
            json!({
                "id": id,
                "title": name,
                "name": name,
                "body": prompt,
                "prompt": prompt,
                "scope": "book",
            }),
        );
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_settings(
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
    sync_app_settings: bool,
    sync_ai_cfg: bool,
    sync_api_keys: bool,
    sync_quick_prompts: bool,
    ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local = SettingsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        app_settings: BTreeMap::new(),
        ai_config: BTreeMap::new(),
        api_keys: BTreeMap::new(),
        quick_prompts: BTreeMap::new(),
    };
    if sync_app_settings {
        let db = state.rss_db.lock();
        let settings = db.get_sip_settings();
        let sts = db
            .get_kv("sip_settings_updated_at")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let shlc = Hlc::from_legacy_ms(sts);
        if let Ok(Value::Object(map)) = serde_json::to_value(&settings) {
            for &k in SYNCED_SETTINGS_ALLOWLIST {
                if let Some(v) = map.get(k) {
                    local
                        .app_settings
                        .insert(k.to_string(), Lww::new(v.clone(), shlc.clone()));
                }
            }
        }
    }
    if sync_ai_cfg {
        let stored = media_ops::get_settings(&state.subcast).unwrap_or(Value::Null);
        let ai_map = compute_ai_config_map(&stored);
        let cur_hash = sha256_bytes(&serde_json::to_vec(&ai_map).unwrap_or_default());
        let (prev_hash, mut ai_ts) = {
            let db = state.rss_db.lock();
            (
                db.get_kv(KV_AI_CONFIG_HASH).unwrap_or_default(),
                db.get_kv(KV_AI_CONFIG_UPDATED_AT)
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0),
            )
        };
        if cur_hash != prev_hash || (ai_ts == 0 && !ai_map.is_empty()) {
            ai_ts = ts as i64;
            let db = state.rss_db.lock();
            let _ = db.set_kv(KV_AI_CONFIG_HASH, &cur_hash);
            let _ = db.set_kv(KV_AI_CONFIG_UPDATED_AT, &ai_ts.to_string());
        }
        let ai_hlc = Hlc::from_legacy_ms(ai_ts);
        for (k, v) in ai_map {
            local.ai_config.insert(k, Lww::new(v, ai_hlc.clone()));
        }
    }

    let mut qp_state = load_quick_prompts_state(state);
    if sync_quick_prompts {
        let now_i64 = ts as i64;
        let current_qp = collect_local_quick_prompts(state);
        let all_ids: HashSet<String> = current_qp
            .keys()
            .chain(qp_state.keys())
            .cloned()
            .collect();
        for qid in all_ids {
            let cur_val = current_qp.get(&qid).cloned().unwrap_or(Value::Null);
            let cur_hash = if cur_val.is_null() {
                String::new()
            } else {
                hash_json_value(&cur_val)
            };
            let prev = qp_state.get(&qid);
            let updated_ms = match prev {
                Some(entry) if entry.hash == cur_hash => entry.updated_ms,
                _ => {
                    if cur_hash.is_empty() && prev.is_none() {
                        continue;
                    }
                    now_i64
                }
            };
            qp_state.insert(
                qid.clone(),
                ApiKeyStateEntry {
                    hash: cur_hash,
                    updated_ms,
                },
            );
            local
                .quick_prompts
                .insert(qid, Lww::new(cur_val, Hlc::from_legacy_ms(updated_ms)));
        }
    }

    let mut key_state = load_api_key_state(state);
    if sync_api_keys {
        let now_i64 = ts as i64;
        let current_keys: BTreeMap<String, String> = {
            let guard = state.local_keys.lock();
            guard
                .iter()
                .filter(|(k, _)| is_syncable_key_account(k))
                .map(|(k, v)| (k.clone(), v.trim().to_string()))
                .collect()
        };
        let all_accounts: HashSet<String> = current_keys
            .keys()
            .chain(key_state.keys())
            .cloned()
            .collect();
        for acc in all_accounts {
            if !is_syncable_key_account(&acc) {
                continue;
            }
            let val = current_keys.get(&acc).map(String::as_str).unwrap_or("");
            let cur_hash = hash_key_value(val);
            let prev = key_state.get(&acc);
            let updated_ms = match prev {
                Some(entry) if entry.hash == cur_hash => entry.updated_ms,
                _ => {
                    if cur_hash.is_empty() && prev.is_none() {
                        continue;
                    }
                    now_i64
                }
            };
            key_state.insert(
                acc.clone(),
                ApiKeyStateEntry {
                    hash: cur_hash,
                    updated_ms,
                },
            );
            local
                .api_keys
                .insert(acc, Lww::new(val.to_string(), Hlc::from_legacy_ms(updated_ms)));
        }
    }

    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_SETTINGS, peer_marks, force_scan) {
            continue;
        }
        let Some(remote) = fetch_snapshot_or_skip::<SettingsDomain>(
            client,
            pid,
            manifest,
            DOMAIN_SETTINGS,
            peer_mismatch,
        )
        .await?
        else {
            continue;
        };
        merged = merge_settings(&merged, &remote);
        got_remote = true;
    }

    // 本机与对端共同过滤，避免转发未启用的配置。快捷提示词只走专用授权。
    merged.app_settings.retain(|k, _| sync_app_settings && SYNCED_SETTINGS_ALLOWLIST.contains(&k.as_str()));
    merged.ai_config.retain(|k, _| sync_ai_cfg && k != "quickPrompts"
        && subcast_core::ai_sync::SHARED_KEYS.contains(&k.as_str()));
    merged.api_keys.retain(|k, _| sync_api_keys && is_syncable_key_account(k));
    if !sync_quick_prompts {
        merged.quick_prompts.clear();
    }
    if got_remote {
        if sync_app_settings {
            let db = state.rss_db.lock();
            let current = db.get_sip_settings();
            if let Ok(Value::Object(mut map)) = serde_json::to_value(&current) {
                let mut changed = false;
                let mut max_ts = 0i64;
                for &k in SYNCED_SETTINGS_ALLOWLIST {
                    if let Some(lww) = merged.app_settings.get(k) {
                        if map.get(k) != Some(&lww.value) {
                            map.insert(k.to_string(), lww.value.clone());
                            changed = true;
                            max_ts = max_ts.max(lww.hlc.as_ms());
                        }
                    }
                }
                if changed {
                    if let Ok(updated) = serde_json::from_value(Value::Object(map)) {
                        let _ = db.save_sip_settings(&updated);
                        let _ = db.set_kv("sip_settings_updated_at", &max_ts.to_string());
                        report.settings_synced = true;
                    }
                }
            }
        }
        if sync_ai_cfg && !merged.ai_config.is_empty() {
            let mut stored = media_ops::get_settings(&state.subcast).unwrap_or_else(|_| json!({}));
            if let Some(obj) = stored.as_object_mut() {
                let mut changed = false;
                let mut max_ts = 0i64;
                for (k, lww) in &merged.ai_config {
                    if k == "providers" {
                        if let Some(rem_p) = lww.value.as_object() {
                            let cur_p = obj
                                .entry("providers".to_string())
                                .or_insert_with(|| json!({}));
                            if let Some(cur_obj) = cur_p.as_object_mut() {
                                for (pid, pdef) in rem_p {
                                    if !is_local_only_provider(pid, Some(pdef))
                                        && cur_obj.get(pid) != Some(pdef)
                                    {
                                        cur_obj.insert(pid.clone(), pdef.clone());
                                        changed = true;
                                        max_ts = max_ts.max(lww.hlc.as_ms());
                                    }
                                }
                            }
                        }
                    } else if obj.get(k) != Some(&lww.value) {
                        obj.insert(k.clone(), lww.value.clone());
                        changed = true;
                        max_ts = max_ts.max(lww.hlc.as_ms());
                    }
                }
                if changed {
                    let raw = serde_json::to_string(&stored)?;
                    let _ = media_db::set_setting(&state.subcast.db.lock(), "app", &raw);
                    let post_map = compute_ai_config_map(&stored);
                    let post_hash = sha256_bytes(&serde_json::to_vec(&post_map).unwrap_or_default());
                    let db = state.rss_db.lock();
                    let _ = db.set_kv(KV_AI_CONFIG_HASH, &post_hash);
                    let _ = db.set_kv(KV_AI_CONFIG_UPDATED_AT, &max_ts.to_string());
                    report.ai_config_synced = true;
                }
            }
        }
        if sync_quick_prompts && !merged.quick_prompts.is_empty() {
            let mut next_subcast: Vec<Value> = Vec::new();
            let mut next_books: Vec<crate::book_db::BookQuickPrompt> = Vec::new();
            for (qid, lww) in &merged.quick_prompts {
                if lww.value.is_null() {
                    qp_state.insert(
                        qid.clone(),
                        ApiKeyStateEntry {
                            hash: String::new(),
                            updated_ms: lww.hlc.as_ms(),
                        },
                    );
                    continue;
                }
                let Some(obj) = lww.value.as_object() else {
                    continue;
                };
                let scope = obj.get("scope").and_then(Value::as_str).unwrap_or("all");
                if scope == "book" || qid.starts_with("book:") {
                    let raw_id = obj
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| qid.strip_prefix("book:").unwrap_or(qid))
                        .trim();
                    let name = obj
                        .get("name")
                        .or_else(|| obj.get("title"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    let prompt = obj
                        .get("prompt")
                        .or_else(|| obj.get("body"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if !raw_id.is_empty() && !name.is_empty() && !prompt.is_empty() {
                        next_books.push(crate::book_db::BookQuickPrompt {
                            id: raw_id.to_string(),
                            name: name.to_string(),
                            prompt: prompt.to_string(),
                        });
                    }
                } else {
                    next_subcast.push(lww.value.clone());
                }
                qp_state.insert(
                    qid.clone(),
                    ApiKeyStateEntry {
                        hash: hash_json_value(&lww.value),
                        updated_ms: lww.hlc.as_ms(),
                    },
                );
            }
            if merged.quick_prompts != local.quick_prompts {
                let mut stored =
                    media_ops::get_settings(&state.subcast).unwrap_or_else(|_| json!({}));
                if let Some(obj) = stored.as_object_mut() {
                    let prev_sub = obj.get("quickPrompts").cloned().unwrap_or(Value::Null);
                    // Preserve existing prompt order when the merged BTreeMap has the exact same set
                    // so sync_v2 never ping-pongs against prompt_exchange's CRDT order list.
                    let mut next_by_id: HashMap<String, Value> = HashMap::new();
                    for item in &next_subcast {
                        if let Some(id) = item.get("id").and_then(Value::as_str) {
                            next_by_id.insert(id.to_string(), item.clone());
                        }
                    }
                    let mut ordered_next: Vec<Value> = Vec::new();
                    let mut seen_ids: HashSet<String> = HashSet::new();
                    if let Some(prev_arr) = prev_sub.as_array() {
                        for p in prev_arr {
                            if let Some(id) = p.get("id").and_then(Value::as_str) {
                                if let Some(v) = next_by_id.get(id) {
                                    ordered_next.push(v.clone());
                                    seen_ids.insert(id.to_string());
                                }
                            }
                        }
                    }
                    for item in &next_subcast {
                        if let Some(id) = item.get("id").and_then(Value::as_str) {
                            if !seen_ids.contains(id) {
                                ordered_next.push(item.clone());
                            }
                        }
                    }
                    let next_val = Value::Array(ordered_next);
                    if prev_sub != next_val && !(next_subcast.is_empty() && prev_sub.is_null()) {
                        obj.insert("quickPrompts".to_string(), next_val);
                        if let Ok(raw) = serde_json::to_string(&stored) {
                            let _ = media_db::set_setting(&state.subcast.db.lock(), "app", &raw);
                            report.settings_synced = true;
                        }
                    }
                }
                let cur_books = state.book_db.lock().get_quick_prompts();
                let cur_books_json = serde_json::to_value(&cur_books).unwrap_or(Value::Null);
                let next_books_json = serde_json::to_value(&next_books).unwrap_or(Value::Null);
                if cur_books_json != next_books_json && !next_books.is_empty() {
                    let _ = state.book_db.lock().save_quick_prompts(Some(next_books));
                    report.settings_synced = true;
                }
            }
        }
        if sync_api_keys && !merged.api_keys.is_empty() {
            let mut updates: Vec<(String, String)> = Vec::new();
            let current_keys: BTreeMap<String, String> = {
                let guard = state.local_keys.lock();
                guard
                    .iter()
                    .filter(|(k, _)| is_syncable_key_account(k))
                    .map(|(k, v)| (k.clone(), v.trim().to_string()))
                    .collect()
            };
            for (acc, lww) in &merged.api_keys {
                if !is_syncable_key_account(acc) {
                    continue;
                }
                let remote_val = lww.value.trim();
                let local_val = current_keys.get(acc).map(String::as_str).unwrap_or("");
                if remote_val != local_val {
                    updates.push((acc.clone(), remote_val.to_string()));
                }
                key_state.insert(
                    acc.clone(),
                    ApiKeyStateEntry {
                        hash: hash_key_value(remote_val),
                        updated_ms: lww.hlc.as_ms(),
                    },
                );
            }
            if !updates.is_empty() {
                let refs: Vec<(&str, &str)> = updates
                    .iter()
                    .map(|(k, v)| (k.as_str(), v.as_str()))
                    .collect();
                state.set_local_api_keys(&refs)?;
                report.keys_synced += updates.len();
                report.ai_config_synced = true;
            }
        }
    }
    if sync_api_keys {
        save_api_key_state(state, &key_state);
    }
    if sync_quick_prompts {
        save_quick_prompts_state(state, &qp_state);
    }

    stage_gz_if_changed(
        &device_domain_path(device_id, DOMAIN_SETTINGS),
        &merged,
        DOMAIN_SETTINGS,
        own_hashes,
        &mut own_manifest.domain_hashes,
        pending,
    )
}
