//! [INPUT]: 临时书房与本地文件夹。可选用同一份公开单集样本往返。
//! [OUTPUT]: 验证目录传输、回放降序、时间一致、问答确认、旧副本和同集精读。
//! [POS]: 只操作隔离的桌面媒体库。不启动日用应用，不调用外部服务。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;
use crate::{test_state::make_test_state, webdav_client::LocalSyncClient};
use std::{fs, path::Path};

const URL: &str = "https://example.org/episode.mp3";
fn seed(c: &Connection, url: &str, duration: f64) -> Result<()> {
    c.execute("INSERT INTO episodes(id,show_id,guid,title,duration,audio_url) VALUES('ep','show','g','sample',?,?)",params![duration,url])?;
    Ok(())
}
fn folder(p: &Path) -> Result<SyncTransport> {
    Ok(SyncTransport::LocalFolder(LocalSyncClient::new(
        p.to_str().unwrap(),
    )?))
}
#[test]
fn desktop_round_trip() -> Result<()> {
    let a = tempfile::tempdir()?;
    let b = tempfile::tempdir()?;
    let cloud = tempfile::tempdir()?;
    let st = make_test_state(a.path());
    let dst = make_test_state(b.path());
    let transport = folder(cloud.path())?;
    let stamp = now_ms() - 5000;
    for state in [&st, &dst] {
        seed(&state.subcast.db.lock(), URL, 3600.)?;
    }
    {
        let c = st.subcast.db.lock();
        db::apply_sync_episode_raw(&c, "ep", 723.5, None, stamp)?;
        db::set_blob(
            &c,
            "ep",
            "chat",
            r#"[{"role":"user","content":"问题"},{"role":"assistant","content":"回答"}]"#,
        )?;
    }
    st.rt.block_on(run(&st, &transport, false))?;
    let r = dst.rt.block_on(run(&dst, &transport, true))?;
    assert_eq!((r.positions, r.lessons), (1, 0));
    st.rt.block_on(run(&st, &transport, true))?;
    assert_eq!(dst.rt.block_on(run(&dst, &transport, true))?.lessons, 1);
    {
        let c = dst.subcast.db.lock();
        let pair = pending(&c, "ep")?.unwrap();
        let digest = pair["digest"].as_str().unwrap();
        assert!(resolve(&c, "ep", &hash("old"), true).is_err());
        assert_eq!(
            resolve(&c, "ep", digest, true)?["chat"][1]["content"],
            "回答"
        );
        assert!(resolve(&c, "ep", digest, true).is_err());
        db::apply_sync_episode_raw(&c, "ep", 42., None, stamp + 200)?;
    }
    let r = dst.rt.block_on(run(&dst, &transport, true))?;
    assert_eq!((r.positions, r.lessons), (0, 0));
    st.rt.block_on(run(&st, &transport, true))?;
    let c = st.subcast.db.lock();
    assert_eq!(
        c.query_row(
            "SELECT progress,updated_at FROM sync_episodes WHERE episode_id='ep'",
            [],
            |r| Ok((r.get::<_, f64>(0)?, r.get::<_, i64>(1)?))
        )?,
        (42., stamp + 200)
    );
    Ok(())
}
#[cfg(unix)]
#[test]
fn reject_link() -> Result<()> {
    let a = tempfile::tempdir()?;
    let b = tempfile::tempdir()?;
    std::os::unix::fs::symlink(b.path(), a.path().join("_sip"))?;
    assert!(folder(a.path())?.listening_guard(FOLDER).is_err());
    Ok(())
}

// 两仓测试只传真实协议文件。外部样本只读。输出落到专用临时目录。
#[test]
#[ignore = "SIP_LISTEN_FIXTURE 指向隔离的播客样本目录"]
fn mac_sample() -> Result<()> {
    let dir = std::path::PathBuf::from(std::env::var("SIP_LISTEN_FIXTURE")?);
    let v: Value = serde_json::from_slice(&fs::read(dir.join("public.json"))?)?;
    let a = tempfile::tempdir()?;
    let st = make_test_state(a.path());
    let url = v["url"].as_str().unwrap();
    let duration = v["duration"].as_f64().unwrap();
    let client = folder(&dir)?;
    {
        let c = st.subcast.db.lock();
        seed(&c, url, duration)?;
        db::set_setting(&c, "sip_listening_device", &hash("mac"))?;
        db::apply_sync_episode_raw(&c, "ep", 1234.5, None, 1000)?;
        c.execute(
            "INSERT OR REPLACE INTO transcripts VALUES('ep','test','en',?,?)",
            params![v["segments"].to_string(), now_ms()],
        )?;
        db::set_blob(&c, "ep", "zh", &v["zh"].to_string())?;
        db::set_blob(&c, "ep", "article", "合成桌面精读")?;
    }
    let r = st.rt.block_on(run(&st, &client, true))?;
    assert!(r.sent > 0);
    if dir.join(path(&hash("phone"))).exists() {
        let c = st.subcast.db.lock();
        let actual = c.query_row("SELECT progress FROM episodes WHERE id='ep'", [], |r| {
            r.get::<_, f64>(0)
        })?;
        assert_eq!(actual, 235.5);
        assert!(
            db::get_blob(&c, "ep", "listening-topics")?
                .unwrap()
                .contains("手机精读")
        );
        assert_eq!(pending(&c, "ep")?.unwrap()["answer"], "手机回答");
    }
    Ok(())
}
