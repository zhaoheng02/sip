//! [INPUT]: 用户单独开启的同步目录、SubCast 设置和上次快捷提示词版本。
//! [OUTPUT]: 读各设备副本，仅写本机文件。回读核验后按原值更新设置。
//! [POS]: app_sync 调用。网络请求期间不持有数据库锁。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{SipState, SyncTransport, prompt_sync::*};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use subcast_core::db;
const BASE: &str = "quick-prompts-v1";
const DEVICE: &str = "quick-prompts-device";
fn settings(c: &rusqlite::Connection) -> Result<Value> {
    let raw = db::get_setting(c, "app")?;
    let app: Value = raw
        .map(|s| serde_json::from_str(&s))
        .transpose()?
        .unwrap_or(json!({}));
    ensure!(app.is_object(), "设置不可读");
    Ok(app)
}
pub async fn run(state: &SipState, client: &SyncTransport) -> Result<(bool, bool)> {
    let now = chrono::Utc::now().timestamp_millis();
    let (device, prior, mut data) = {
        let c = state.subcast.db.lock();
        let device = match db::get_setting(&c, DEVICE)? {
            Some(id) => id,
            None => {
                let id: String =
                    c.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?;
                db::set_setting(&c, DEVICE, &id)?;
                id
            }
        };
        let base = db::get_setting(&c, BASE)?
            .map(|s| Snapshot::decode(s.as_bytes(), now))
            .transpose()?;
        let prior = settings(&c)?.get("quickPrompts").cloned();
        let data = Snapshot::local(prior.clone().filter(|v| !v.is_null()), base, &device, now)?;
        (device, prior, data)
    };
    client.ensure_root_dir().await?;
    for dir in ["_sip", "_sip/v2", FOLDER] {
        client.ensure_dir(dir).await?;
    }
    let mut own = None;
    let peers = client.propfind(FOLDER, "1").await?;
    ensure!(peers.len() <= 64, "快捷提示词设备过多");
    for entry in peers {
        let Some(id) = entry.name.strip_suffix(".json").filter(|id| valid_id(id)) else {
            continue;
        };
        ensure!(
            !entry.is_dir && entry.size <= MAX_BYTES as i64,
            "快捷提示词副本无效"
        );
        let path = format!("{FOLDER}/{}", entry.name);
        let Some((bytes, _)) = client.get_bytes(&path).await? else {
            continue;
        };
        data.merge(Snapshot::decode(&bytes, now)?);
        if id == device {
            own = Some(bytes);
        }
    }
    let values = data.values()?;
    let bytes = data.encode()?;
    let pushed = own.as_ref() != Some(&bytes);
    if pushed {
        let path = format!("{FOLDER}/{device}.json");
        client
            .put_bytes(&path, bytes.clone(), "application/json")
            .await?;
        ensure!(
            client
                .get_bytes(&path)
                .await?
                .is_some_and(|(v, _)| v == bytes),
            "快捷提示词写入后核验失败"
        );
    }
    let c = state.subcast.db.lock();
    let tx = c.unchecked_transaction()?;
    let mut app = settings(&tx)?;
    ensure!(
        app.get("quickPrompts") == prior.as_ref(),
        "快捷提示词刚被修改，请再次同步"
    );
    let changed = app["quickPrompts"] != values;
    if changed {
        app["quickPrompts"] = values;
        db::set_setting(&tx, "app", &app.to_string())?;
    }
    db::set_setting(&tx, BASE, std::str::from_utf8(&bytes)?)?;
    tx.commit()?;
    Ok((changed, pushed))
}

#[cfg(test)]
#[test]
fn prompt_sync_in_private_folder() -> Result<()> {
    let a = tempfile::tempdir()?;
    let b = tempfile::tempdir()?;
    let folder = tempfile::tempdir()?;
    let mac = crate::test_state::make_test_state(a.path());
    let phone = crate::test_state::make_test_state(b.path());
    let transport = SyncTransport::LocalFolder(crate::webdav_client::LocalSyncClient::new(
        folder.path().to_str().unwrap(),
    )?);
    use crate::book_webdav::{WebDavConfig, run_sync_with_client};
    let mut cfg = WebDavConfig::default();
    cfg.scopes = super::AppSyncScopes {
        books: false,
        subscriptions: false,
        media_shows: false,
        reading_state: false,
        page_points: false,
        podcast_continuity: false,
        podcast_lessons: false,
        highlights: false,
        vocab: false,
        memory: false,
        settings: false,
        quick_prompts: true,
        transcripts: false,
        clips: false,
        ai_config: false,
        api_keys: false,
    };
    let prompt = json!({"id":"test","title":"主题","body":"举例","scope":"media"});
    let prefs = json!({"apiKey":"private","quickPrompts":[prompt]});
    db::set_setting(&mac.subcast.db.lock(), "app", &prefs.to_string())?;
    mac.rt
        .block_on(run_sync_with_client(&mac, &transport, cfg.clone(), false))?;
    cfg.last_index_etag = mac
        .rt
        .block_on(transport.head("_sip/index.json"))?
        .unwrap()
        .etag
        .unwrap();
    phone.rt.block_on(run(&phone, &transport))?;
    assert_eq!(
        settings(&phone.subcast.db.lock())?["quickPrompts"][0]["title"],
        "主题"
    );
    db::set_setting(&phone.subcast.db.lock(), "app", r#"{"quickPrompts":[]}"#)?;
    phone.rt.block_on(run(&phone, &transport))?;
    // 手机回传删除时桌面书籍索引保持不变。
    mac.rt
        .block_on(run_sync_with_client(&mac, &transport, cfg, false))?;
    assert_eq!(
        settings(&mac.subcast.db.lock())?,
        json!({"apiKey":"private","quickPrompts":[]})
    );
    assert_eq!(mac.rt.block_on(run(&mac, &transport))?, (false, false));
    for file in std::fs::read_dir(folder.path().join(FOLDER))? {
        assert!(!std::fs::read_to_string(file?.path())?.contains("private"));
    }
    Ok(())
}
