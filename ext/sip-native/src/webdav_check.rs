//! [INPUT]: 已保存的 WebDAV 连接和客户端本次检查编号。
//! [OUTPUT]: 核对读写删除能力与手机回传的阅读进度。
//! [POS]: 仅操作临时文件。正式设备清单和书房不参与。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;
use anyhow::ensure;
use sip_sync_core::{
    merge_reading_state,
    roundtrip::{filename, new_id, sample},
    ReadingStateDomain,
};

pub(super) async fn write_access(client: &WebDavClient) -> Result<()> {
    let id = new_id()?;
    let path = format!("sip-write-{id}.txt");
    client
        .put_bytes(&path, id.as_bytes().to_vec(), "text/plain")
        .await?;
    let read = client.check_file(&path).await;
    client.delete(&path).await?;
    ensure!(
        read?.as_deref() == Some(id.as_bytes()),
        "无法确认云盘读写，请检查文件夹权限"
    );
    Ok(())
}

pub async fn run(state: &SipState, payload: &Value) -> Result<Value> {
    let cfg = load_config(&state.book_db.lock());
    let SyncTransport::WebDav(client) = build_transport(&cfg, &get_password(state))? else {
        return Err(anyhow!("请先连接 WebDAV"));
    };
    let action = payload["action"].as_str().unwrap_or_default();
    let start = action == "start";
    ensure!(matches!(action, "start" | "finish" | "cancel"), "未知操作");
    let id = if start {
        new_id()?
    } else {
        payload["id"].as_str().unwrap_or_default().to_string()
    };
    let time = if start {
        chrono::Utc::now().timestamp_millis() as u64
    } else {
        payload["time"].as_u64().unwrap_or_default()
    };
    let request = filename(&id, false).ok_or_else(|| anyhow!("无效检查编号"))?;
    let reply = filename(&id, true).unwrap();
    let local = sample(&id, time, false);
    let bytes = serde_json::to_vec(&local)?;
    if start {
        client.ensure_dir("_sip").await?;
        client
            .put_bytes(&request, bytes.clone(), "application/json")
            .await?;
    }
    ensure!(
        client.check_file(&request).await?.as_ref() == Some(&bytes),
        "未能核对测试记录，请确认同步文件夹"
    );
    if start {
        return Ok(json!({"id":id,"time":time,"sent":25}));
    }
    let remote = client.check_file(&reply).await?;
    if let Some(remote) = remote {
        let received: ReadingStateDomain = serde_json::from_slice(&remote)?;
        ensure!(
            received == sample(&id, time, true)
                && merge_reading_state(&local, &received) == received,
            "进度回执不匹配"
        );
        client.delete(&reply).await?;
    } else if action == "finish" {
        return Ok(json!({"pending":true}));
    }
    client.delete(&request).await?;
    ensure!(
        client.check_file(&request).await?.is_none() && client.check_file(&reply).await?.is_none(),
        "请重新检查临时文件清理结果"
    );
    Ok(json!({"pending":false,"received":if action=="finish"{75}else{0},"cleaned":true}))
}
