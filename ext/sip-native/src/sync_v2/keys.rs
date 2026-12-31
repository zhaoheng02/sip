//! [INPUT]: 上层提供本机数据库与同步传输层。协议来自 sip-sync-core。
//! [OUTPUT]: 独立口令加密的模型密钥迁移。
//! [POS]: 用户主动备份或恢复。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;

// ── 10. Encrypted API Key Migration (`_sip/v2/keys/*.age`) ───────────────────

fn collect_syncable_desktop_keys(state: &SipState) -> Vec<KeyBundleEntry> {
    let guard = state.local_keys.lock();
    let mut entries: Vec<KeyBundleEntry> = guard
        .iter()
        .filter(|(k, v)| is_syncable_key_account(k) && !v.trim().is_empty())
        .map(|(k, v)| KeyBundleEntry {
            account: k.clone(),
            endpoint: String::new(),
            value: v.trim().to_string(),
        })
        .collect();
    entries.sort_by(|a, b| a.account.cmp(&b.account));
    entries
}

pub fn webdav_keys_preview(state: &SipState) -> Result<Value> {
    let entries = collect_syncable_desktop_keys(state);
    let accounts: Vec<String> = entries.iter().map(|e| e.account.clone()).collect();
    Ok(json!({ "count": entries.len(), "accounts": accounts }))
}

pub async fn webdav_keys_save(state: &SipState, passphrase: &str) -> Result<Value> {
    let entries = collect_syncable_desktop_keys(state);
    ensure!(!entries.is_empty(), "没有可备份的模型密钥");
    let ts = now_ms();
    let id = generate_bundle_id(ts)?;
    let bundle = KeyBundlePayload {
        format: KEY_BUNDLE_FORMAT.to_string(),
        created_at: ts as i64,
        entries,
    };
    let sealed = seal_key_bundle(&bundle, passphrase)?;
    let (cfg, password) = {
        let db = state.book_db.lock();
        (load_config(&db), get_password(state))
    };
    let client = build_transport(&cfg, &password)?;
    let _ = client.ensure_root_dir().await;
    client.ensure_dir(V2_KEYS_DIR).await?;
    let rel = key_bundle_path(&id);
    client
        .put_bytes(&rel, sealed, "application/octet-stream")
        .await?;
    Ok(json!({
        "id": id,
        "count": bundle.entries.len(),
        "createdAt": bundle.created_at,
        "path": rel,
    }))
}

pub async fn webdav_keys_list(state: &SipState) -> Result<Value> {
    let (cfg, password) = {
        let db = state.book_db.lock();
        (load_config(&db), get_password(state))
    };
    let client = build_transport(&cfg, &password)?;
    let mut files = Vec::new();
    for (dir, suffix, legacy) in [
        (V2_KEYS_DIR, ".age", false),
        (LEGACY_KEYS_DIR, ".bin", true),
    ] {
        let Ok(entries) = client.propfind(dir, "1").await else {
            continue;
        };
        for e in entries {
            if e.is_dir {
                continue;
            }
            let Some(id) = e.name.strip_suffix(suffix) else {
                continue;
            };
            if !is_valid_device_id(id) {
                continue;
            }
            let time = i64::from_str_radix(&id[..12], 16).unwrap_or(0);
            files.push(json!({
                "id": id,
                "time": time,
                "legacy": legacy,
            }));
        }
    }
    files.sort_by_key(|v| std::cmp::Reverse(v["time"].as_i64().unwrap_or(0)));
    Ok(json!({ "files": files }))
}

pub async fn webdav_keys_restore(
    state: &SipState,
    bundle_id: &str,
    passphrase: &str,
    legacy: bool,
) -> Result<Value> {
    ensure!(is_valid_device_id(bundle_id), "无效的密钥备份编号");
    let (cfg, password) = {
        let db = state.book_db.lock();
        (load_config(&db), get_password(state))
    };
    let client = build_transport(&cfg, &password)?;
    let rel = if legacy {
        format!("{LEGACY_KEYS_DIR}/{bundle_id}.bin")
    } else {
        key_bundle_path(bundle_id)
    };
    let Some((bytes, _)) = client.get_bytes(&rel).await? else {
        return Err(anyhow!("找不到该密钥备份文件"));
    };
    let bundle = unseal_key_bundle(&bytes, passphrase)?;
    let mut added = 0usize;
    let mut skipped = 0usize;
    let mut updates: Vec<(String, String)> = Vec::new();
    {
        let existing = state.local_keys.lock();
        for e in &bundle.entries {
            if !is_syncable_key_account(&e.account) {
                skipped += 1;
                continue;
            }
            let already = existing
                .get(&e.account)
                .is_some_and(|v| !v.trim().is_empty());
            if already {
                skipped += 1;
            } else {
                updates.push((e.account.clone(), e.value.clone()));
                added += 1;
            }
        }
    }
    if !updates.is_empty() {
        let refs: Vec<(&str, &str)> = updates
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        state.set_local_api_keys(&refs)?;
    }
    Ok(json!({ "added": added, "skipped": skipped }))
}
