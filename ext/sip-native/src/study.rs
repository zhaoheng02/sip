/**
 * [INPUT]: SubCast ops、单集数据库、时间轴与 Sip 转写互斥。
 * [OUTPUT]: 单集章节、字幕轨、严格句数对齐译文回读、时间校准、原声、片段识别和安全导出。
 * [POS]: 播放器通过 router 调用。所有媒体来源由单集 ID 解析。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::{state::SipState, transcription::Job};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::io::Write;
use std::sync::atomic::AtomicBool;
use subcast_core::{align::{Piece, TimeMap}, clip, ctx::NoopSink, db, llm, model::Segment, offline, ops, settings};

fn blob(conn: &Connection, id: &str, k: &str) -> Result<Value> {
    Ok(db::get_blob(conn, id, k)?
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default())
}
pub fn info(conn: &Connection, id: &str, video: bool) -> Result<Value> {
    let timing = blob(conn, id, if video { "tmap-video" } else { "tmap" })?;
    Ok(json!({"chapters":blob(conn,id,"ai-chapters")?,"map":timing,
        "offset":blob(conn,id,"sip-offset")?,"revision":revision(conn,id)?}))
}
pub fn revision(conn: &Connection, id: &str) -> Result<String> {
    Ok(conn.query_row("SELECT coalesce((SELECT created_at FROM transcripts WHERE episode_id=?1),0) || ':' || coalesce((SELECT token FROM sip_previous_transcript WHERE episode_id=?1),'')",[id],|r|r.get(0))?)
}

fn export(title: &str, format: &str, text: &str) -> Result<Value> {
    ensure!(
        matches!(format, "txt" | "srt" | "vtt" | "md") && !text.trim().is_empty(),
        "没有可导出的字幕"
    );
    let dir = dirs::download_dir().context("找不到下载文件夹")?;
    let name: String = title
        .chars()
        .filter(|c| !c.is_control() && !"/:".contains(*c))
        .take(52)
        .collect();
    for n in 0..1000 {
        let suffix = if n == 0 {
            String::new()
        } else {
            format!(" ({n})")
        };
        let path = dir.join(format!("Sip - {name}{suffix}.{format}"));
        let mut file = match std::fs::File::create_new(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        };
        if let Err(e) = file
            .write_all(text.as_bytes())
            .and_then(|_| file.sync_all())
        {
            let _ = std::fs::remove_file(&path);
            return Err(e.into());
        }
        return Ok(json!({"path":path}));
    }
    bail!("同名文件太多")
}

// 片段校订保留原句时间与其他译文。用同一事务保留旧字幕及其导读、精读。
fn replace_line(
    conn: &mut Connection,
    id: &str,
    index: usize,
    text: &str,
    version: &str,
) -> Result<()> {
    ensure!(
        !text.trim().is_empty() && text.len() <= 16000,
        "请检查字幕内容"
    );
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    ensure!(revision(&tx, id)? == version, "字幕已更新，请重新选句");
    let mut t = db::get_transcript(&tx, id)?.context("未找到字幕")?;
    let row = t.segments.get_mut(index).context("找不到这句字幕")?;
    ensure!(row.text != text, "这句字幕没有变化");
    row.text = text.trim().into();
    row.words = None;
    let mut zh = blob(&tx, id, "zh")?;
    if let Some(z) = zh.get_mut(index) {
        *z = Value::Null;
    }
    tx.execute("INSERT OR REPLACE INTO transcripts(episode_id,source,language,segments,created_at) VALUES(?1,?2,?3,?4,?5)",
        rusqlite::params![id,t.source,t.language,serde_json::to_string(&t.segments)?,chrono::Utc::now().timestamp_millis()])?;
    if zh.is_array() {
        db::set_blob(&tx, id, "zh", &zh.to_string())?;
    }
    tx.execute("DELETE FROM blobs WHERE episode_id=?1 AND kind IN ('summary','article','deep-read','qiaomu-deep','ai-quotes')",[id])?;
    tx.commit()?;
    Ok(())
}

fn map_key(ep: &subcast_core::model::Episode) -> &'static str {
    let is_ted = ep
        .video_id
        .as_deref()
        .is_some_and(|v| crate::ted::strip_ted_video_id(v).is_some());
    if ep.video_id.is_some() && !is_ted {
        "tmap-video"
    } else {
        "tmap"
    }
}

fn validate_time_map(v: &Value, play_bytes: u64) -> Result<TimeMap> {
    let arr = v["pieces"].as_array().context("缺少校准分段")?;
    ensure!(arr.len() <= 256, "校准分段过多");
    let mut pieces = Vec::with_capacity(arr.len());
    for item in arr {
        let ref_start = item["refStart"].as_f64().context("无效的 refStart")?;
        let ref_end = item["refEnd"].as_f64().context("无效的 refEnd")?;
        let play_start = item["playStart"].as_f64().context("无效的 playStart")?;
        ensure!(
            ref_start.is_finite() && ref_end.is_finite() && play_start.is_finite(),
            "校准时间必须是有限数字"
        );
        ensure!(ref_end > ref_start, "校准区间结束必须大于开始");
        ensure!(play_start >= 0.0, "播放时间不能为负数");
        pieces.push(Piece { ref_start, ref_end, play_start });
    }
    let method = v["method"]
        .as_str()
        .filter(|m| matches!(*m, "manual" | "vad" | "fingerprint" | "probe" | "same"))
        .unwrap_or("manual")
        .to_string();
    Ok(TimeMap { play_bytes, method, pieces })
}

fn save_manual_map(conn: &Connection, id: &str, key: &str, map: &TimeMap) -> Result<()> {
    let rev = conn
        .query_row("SELECT coalesce(created_at, 0) FROM transcripts WHERE episode_id=?1", [id], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
        .to_string();
    if map.pieces.is_empty() {
        db::delete_blob(conn, id, key)?;
    } else {
        db::set_blob(conn, id, key, &serde_json::to_string(map)?)?;
    }
    db::set_blob(conn, id, "tmap-rev", &rev)?;
    db::delete_blob(conn, id, "sip-offset")?;
    Ok(())
}

fn is_manual_locked(conn: &Connection, id: &str, key: &str) -> bool {
    if db::get_blob(conn, id, "sip-offset").ok().flatten().is_some() {
        return true;
    }
    db::get_blob(conn, id, key)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<TimeMap>(&s).ok())
        .is_some_and(|m| m.method == "manual")
}

fn replace_polished_tx(
    conn: &mut Connection,
    id: &str,
    version: &str,
    segments: Vec<Segment>,
) -> Result<()> {
    ensure!(!segments.is_empty(), "字幕不能为空");
    for s in &segments {
        ensure!(
            s.start.is_finite() && s.end.is_finite() && s.start >= 0.0 && s.end >= s.start,
            "字幕时间无效"
        );
        ensure!(!s.text.trim().is_empty(), "字幕行不能为空");
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    ensure!(revision(&tx, id)? == version, "字幕已更新，请重新操作");
    let old = db::get_transcript(&tx, id)?.context("未找到字幕")?;
    let next_source = if old.source == "youtube-auto" {
        "youtube-auto-polished"
    } else {
        "polished"
    };
    tx.execute(
        "INSERT OR REPLACE INTO transcripts(episode_id,source,language,segments,created_at) VALUES(?1,?2,?3,?4,?5)",
        rusqlite::params![
            id,
            next_source,
            old.language,
            serde_json::to_string(&segments)?,
            chrono::Utc::now().timestamp_millis()
        ],
    )?;
    // 旧译文按旧句号索引，断句变化后清理以避免错位；保留 tmap/tmap-video/sip-offset 与上一版备份。
    tx.execute(
        "DELETE FROM blobs WHERE episode_id=?1 AND kind IN ('zh','zh-engine','summary','article','deep-read','qiaomu-deep','ai-quotes')",
        [id],
    )?;
    tx.commit()?;
    Ok(())
}

async fn ai_complete(state: &SipState, p: &Value) -> Result<Value> {
    let system = p["system"].as_str().unwrap_or_default();
    let user = p["user"].as_str().context("缺少请求内容")?;
    let json_mode = p["jsonMode"].as_bool().unwrap_or(false);
    let max_tokens = p["maxTokens"].as_u64().unwrap_or(4000).clamp(256, 8192) as u32;
    let resolved = settings::resolve_chat_provider(&state.subcast, None, None)
        .ok()
        .filter(settings::provider_ready)
        .or_else(|| {
            settings::resolve_translate_provider(&state.subcast, None, None)
                .filter(settings::provider_ready)
        })
        .context("请先在设置中配置可用的 AI 模型")?;
    let cancel = AtomicBool::new(false);
    let msgs = [llm::Message {
        role: "user".into(),
        content: user.into(),
    }];
    let text = llm::chat(
        &resolved.provider,
        system,
        &msgs,
        max_tokens,
        json_mode && resolved.provider.protocol == "openai",
        true,
        &cancel,
        |_| {},
    )
    .await?;
    Ok(json!({ "text": text }))
}
pub async fn action(state: &SipState, p: &Value) -> Result<Value> {
    let field = |k: &str| p[k].as_str().unwrap_or_default();
    let id = field("id");
    let ctx = &state.subcast;
    let ep = db::get_episode_resolved(&ctx.db.lock(), id)?.context("未找到节目")?;
    let id = ep.id.as_str();
    let index = p["index"].as_u64().unwrap_or(u64::MAX) as usize;
    let op = field("action");
    match op {
        "translations" => {
            let conn = ctx.db.lock();
            let seg_len = db::get_transcript(&conn, id)?
                .map(|t| t.segments.len())
                .unwrap_or(0);
            let raw_zh = blob(&conn, id, "zh")?;
            let valid_zh = raw_zh
                .as_array()
                .is_some_and(|arr| seg_len > 0 && arr.len() == seg_len);
            return Ok(json!({
                "zh": if valid_zh { raw_zh } else { Value::Null },
                "engine": if valid_zh { db::get_blob(&conn, id, "zh-engine")? } else { None },
                "revision": revision(&conn, id)?
            }));
        }
        "export" => return export(&ep.title, field("format"), field("text")),
        "tracks" => return Ok(json!({"tracks":ops::youtube_tracks(ctx,id).await?})),
        "chapters" => {
            let mut chapters = blob(&ctx.db.lock(), id, "ai-chapters")?;
            if chapters.as_array().is_none_or(Vec::is_empty) {
                chapters = ops::shared_chapters(ctx, id, Some("zh-CN"))
                    .await?
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or_default();
            }
            return Ok(json!({"chapters":chapters}));
        }
        "download" => {
            if let Some(vid) = ep.video_id.as_deref().filter(|v| crate::ted::strip_ted_video_id(v).is_some()) {
                let path = crate::ted::ensure_local_audio(state, id, vid).await?;
                return Ok(json!({"path": path.to_string_lossy()}));
            }
            return Ok(json!({"path":ops::download_episode(ctx,id,&NoopSink).await?.path}));
        }
        "clip" => {
            let a = p["start"].as_f64().context("缺少开始时间")?;
            let b = p["end"].as_f64().context("缺少结束时间")?;
            ensure!(a >= 0. && b > a && b - a <= 120., "原声片段需在两分钟内");
            let video = ep.video_id.is_some();
            let cfg = info(&ctx.db.lock(), id, video)?;
            let offset = cfg["offset"].as_f64().unwrap_or(0.);
            let map = serde_json::from_value::<TimeMap>(cfg["map"].clone()).ok();
            let time = |v| (map.as_ref().map_or(v, |m| m.to_play(v)) + offset).max(0.);
            let (a, b) = (time(a), time(b));
            ensure!(b > a && b - a <= 40., "请选择 40 秒以内的原声");
            // 已转换到播放时间。直接切本地文件，避免核心再次应用时间映射。
            let path = if let Some(saved) =
                offline::find(&ctx.data, id).or_else(|| offline::cached(&ctx.data, id))
            {
                clip::make(&ctx.data, clip::Source::File(saved.path.into()), id, a, b)
                    .await?
                    .to_string_lossy()
                    .into_owned()
            } else if let Some(vid) = ep.video_id.as_deref().filter(|v| crate::ted::strip_ted_video_id(v).is_some()) {
                let local = crate::ted::ensure_local_audio(state, id, vid).await?;
                clip::make(&ctx.data, clip::Source::File(local), id, a, b)
                    .await?
                    .to_string_lossy()
                    .into_owned()
            } else {
                ops::learn_clip(ctx, id, a, b).await?
            };
            return Ok(json!({"path":path}));
        }
        "auto_align" => {
            let key = map_key(&ep);
            if is_manual_locked(&ctx.db.lock(), id, key) {
                return Ok(json!({ "status": "manual" }));
            }
            let is_ted = ep
                .video_id
                .as_deref()
                .is_some_and(|v| crate::ted::strip_ted_video_id(v).is_some());
            if is_ted {
                if let Some(vid) = ep.video_id.as_deref() {
                    let _ = crate::ted::ensure_local_audio(state, id, vid).await?;
                }
            }
            let r = if is_ted {
                ops::align_audio(ctx, id, false, None, p["at"].as_f64(), &NoopSink).await?
            } else {
                ops::auto_align_episode(ctx, id, p["at"].as_f64(), false, &NoopSink).await?
            };
            if r.status == "aligned" {
                let offset_secs = r
                    .map
                    .as_ref()
                    .and_then(|m| m.pieces.first())
                    .map(|p| p.play_start - p.ref_start)
                    .unwrap_or(0.0);
                let pieces_count = r.map.as_ref().map_or(0, |m| m.pieces.len());
                let method = r.map.as_ref().map(|m| m.method.clone()).unwrap_or_default();
                let detail = crate::media::get_episode_detail(state, id)?;
                return Ok(json!({
                    "status": "aligned",
                    "method": method,
                    "offsetSecs": offset_secs,
                    "piecesCount": pieces_count,
                    "detail": detail,
                }));
            }
            return Ok(json!({ "status": r.status }));
        }
        "ai_complete" => return ai_complete(state, p).await,
        _ => {}
    }
    let _guard = Job::start(id)?;
    ensure!(
        !state
            .list_tasks()
            .iter()
            .any(|t| t.id == format!("translate:{id}") && !t.done),
        "请等待本集翻译完成"
    );
    ensure!(
        revision(&ctx.db.lock(), id)? == field("revision"),
        "字幕已更新，请重新打开"
    );
    match op {
        "repair" => {
            return crate::media::translate_selected(
                state,
                id,
                serde_json::from_value(p["ids"].clone())?,
            )
            .await;
        }
        "track" => {
            ops::use_youtube_track(ctx, id, field("language"), p["auto"] == true, Some("zh-CN"))
                .await?;
        }
        "offset" => {
            let offset = p["offset"].as_f64().context("无效的时间差")?;
            ensure!(offset.abs() <= 86400., "时间差超出范围");
            db::set_blob(&ctx.db.lock(), id, "sip-offset", &offset.to_string())?;
        }
        "save_map" => {
            let key = map_key(&ep);
            let local_bytes = offline::find(&ctx.data, id)
                .or_else(|| offline::cached(&ctx.data, id))
                .map_or(0, |l| l.bytes);
            let map = validate_time_map(&p["map"], local_bytes)?;
            save_manual_map(&ctx.db.lock(), id, key, &map)?;
        }
        "replace_polished" => {
            let segs: Vec<Segment> =
                serde_json::from_value(p["segments"].clone()).context("字幕格式无效")?;
            replace_polished_tx(&mut ctx.db.lock(), id, field("revision"), segs)?;
        }
        "restore_youtube" => {
            let got = ops::fetch_official_transcript(ctx, id, Some("zh-CN"))
                .await?
                .context("未找到官方 YouTube 字幕")?;
            let conn = ctx.db.lock();
            db::save_transcript(&conn, &got)?;
            db::delete_blob(&conn, id, "tmap-rev")?;
        }
        "align" => {
            let is_ted = ep
                .video_id
                .as_deref()
                .is_some_and(|v| crate::ted::strip_ted_video_id(v).is_some());
            let r = if is_ted {
                if let Some(vid) = ep.video_id.as_deref() {
                    let _ = crate::ted::ensure_local_audio(state, id, vid).await?;
                }
                ops::align_audio(ctx, id, true, None, p["at"].as_f64(), &NoopSink).await?
            } else {
                ops::auto_align_episode(ctx, id, p["at"].as_f64(), true, &NoopSink).await?
            };
            ensure!(
                matches!(r.status, "same" | "aligned"),
                "无法自动校准，请点「边播边点」对齐当前句"
            );
            let conn = ctx.db.lock();
            let k = map_key(&ep);
            let rev = conn
                .query_row("SELECT coalesce(created_at, 0) FROM transcripts WHERE episode_id=?1", [id], |row| row.get::<_, i64>(0))
                .unwrap_or(0)
                .to_string();
            if let Some(map) = r.map {
                db::set_blob(&conn, id, k, &serde_json::to_string(&map)?)?;
            } else {
                db::delete_blob(&conn, id, k)?;
            }
            db::set_blob(&conn, id, "tmap-rev", &rev)?;
            db::delete_blob(&conn, id, "sip-offset")?;
        }
        "reset" => {
            let conn = ctx.db.lock();
            db::delete_blob(&conn, id, "sip-offset")?;
            db::delete_blob(&conn, id, "tmap-rev")?;
            db::delete_blob(&conn, id, map_key(&ep))?;
        }
        "edit" => replace_line(
            &mut ctx.db.lock(),
            id,
            index,
            field("text"),
            field("revision"),
        )?,
        "preview" => {
            let (a, b, lang) = {
                let conn = ctx.db.lock();
                let t = db::get_transcript(&conn, id)?.context("尚无字幕")?;
                let row = t.segments.get(index).context("未找到这句字幕")?;
                let cfg = info(&conn, id, ep.video_id.is_some())?;
                let map = serde_json::from_value::<TimeMap>(cfg["map"].clone()).ok();
                let time = |v| {
                    (map.as_ref().map_or(v, |m| m.to_play(v))
                        + cfg["offset"].as_f64().unwrap_or(0.))
                    .max(0.)
                };
                (time(row.start), time(row.end), t.language)
            };
            ensure!(b > a && b - a <= 120., "请选择两分钟内的字幕");
            // 先检查本机模型，避免用户等待整集下载后才发现无法试转。
            let model = ["qwen3-asr", "large-v3-turbo", "small", "base"]
                .into_iter()
                .find(|name| {
                    subcast_core::asr::resolve(&ctx.data, name).is_some_and(|m| m.path.is_file())
                })
                .context("请先在设置中下载 Qwen3-ASR 或 Whisper 模型")?;
            let path = if ep.show_id == "single" && ep.guid.starts_with("local:") {
                ep.guid[6..].to_owned()
            } else if let Some(saved) =
                offline::find(&ctx.data, id).or_else(|| offline::cached(&ctx.data, id))
            {
                saved.path
            } else {
                ops::download_episode(ctx, id, &NoopSink).await?.path
            };
            let result = ops::retranscribe_clip(
                ctx,
                &format!("sip-line:{id}"),
                &path,
                a,
                b - a,
                0.,
                model,
                &lang,
                Some(id),
                None,
                &NoopSink,
            )
            .await?;
            let text = result
                .iter()
                .map(|r| r.text.trim())
                .collect::<Vec<_>>()
                .join(if lang.starts_with("zh") { "" } else { " " });
            ensure!(!text.trim().is_empty(), "没有识别出语音");
            return Ok(json!({"text":text}));
        }
        _ => bail!("不支持这个操作"),
    }
    crate::media::get_episode_detail(state, id)
}

#[test]
fn edit_and_restore() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut c = db::open(&dir.path().join("study.db"))?;
    crate::transcript_history::install(&c)?;
    c.execute(
        "INSERT INTO transcripts VALUES('x','native','zh',?1,1)",
        [r#"[{"text":"一","start":0,"end":2},{"text":"二","start":3,"end":4}]"#],
    )?;
    db::set_blob(&c, "x", "zh", r#"["a","b"]"#)?;
    db::set_blob(&c, "x", "sip-offset", "-0.5")?;
    let version = revision(&c, "x")?;
    replace_line(&mut c, "x", 1, "三", &version)?;
    assert!(replace_line(&mut c, "x", 0, "四", &version).is_err());
    assert_eq!(blob(&c, "x", "zh")?, json!(["a", null]));
    let token = crate::transcript_history::token(&c, "x")?.unwrap();
    crate::transcript_history::swap(&mut c, "x", &token)?;
    assert_eq!(blob(&c, "x", "zh")?, json!(["a", "b"]));
    assert_eq!(blob(&c, "x", "sip-offset")?, json!(-0.5));
    assert_eq!(db::get_transcript(&c, "x")?.unwrap().segments[1].text, "二");
    Ok(())
}

#[test]
fn save_map_validation_and_persistence() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let c = db::open(&dir.path().join("study.db"))?;
    c.execute(
        "INSERT INTO transcripts VALUES('m','youtube-auto','en',?1,10)",
        [r#"[{"text":"hi","start":0,"end":2}]"#],
    )?;
    db::set_blob(&c, "m", "sip-offset", "1.5")?;

    assert!(validate_time_map(&json!({"pieces":[{"refStart":5.0,"refEnd":2.0,"playStart":0.0}]}), 0).is_err());
    assert!(validate_time_map(&json!({"pieces":[{"refStart":0.0,"refEnd":2.0,"playStart":-1.0}]}), 0).is_err());
    let too_many: Vec<Value> = (0..257)
        .map(|i| json!({"refStart": i as f64, "refEnd": (i + 1) as f64, "playStart": i as f64}))
        .collect();
    assert!(validate_time_map(&json!({"pieces": too_many}), 0).is_err());

    let valid = validate_time_map(
        &json!({"method":"manual","pieces":[{"refStart":0.0,"refEnd":100.0,"playStart":3.5}]}),
        42,
    )?;
    save_manual_map(&c, "m", "tmap-video", &valid)?;
    assert!(db::get_blob(&c, "m", "sip-offset")?.is_none());
    assert!(is_manual_locked(&c, "m", "tmap-video"));
    assert_eq!(blob(&c, "m", "tmap-video")?["method"], json!("manual"));
    assert_eq!(blob(&c, "m", "tmap-video")?["pieces"][0]["playStart"], json!(3.5));
    Ok(())
}

#[test]
fn replace_polished_keeps_tmap_and_backups() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut c = db::open(&dir.path().join("study.db"))?;
    crate::transcript_history::install(&c)?;
    c.execute(
        "INSERT INTO transcripts VALUES('p','youtube-auto','en',?1,5)",
        [r#"[{"text":"hello world","start":0,"end":2},{"text":"how are you","start":2,"end":4}]"#],
    )?;
    db::set_blob(&c, "p", "zh", r#"["你好世界","你好吗"]"#)?;
    db::set_blob(&c, "p", "tmap-video", r#"{"playBytes":0,"method":"vad","pieces":[{"refStart":0,"refEnd":10,"playStart":2}]}"#)?;
    let rev = revision(&c, "p")?;
    replace_polished_tx(
        &mut c,
        "p",
        &rev,
        vec![Segment { start: 0.0, end: 4.0, text: "Hello world, how are you?".into(), words: None, speaker: None }],
    )?;
    let t = db::get_transcript(&c, "p")?.unwrap();
    assert_eq!(t.source, "youtube-auto-polished");
    assert_eq!(t.segments.len(), 1);
    assert!(db::get_blob(&c, "p", "zh")?.is_none());
    assert_eq!(blob(&c, "p", "tmap-video")?["method"], json!("vad"));
    assert!(crate::transcript_history::token(&c, "p")?.is_some());
    Ok(())
}

#[test]
fn auto_align_respects_manual_map_and_offset() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let c = db::open(&dir.path().join("study.db"))?;
    db::set_blob(&c, "a", "sip-offset", "0.5")?;
    assert!(is_manual_locked(&c, "a", "tmap"));
    db::set_blob(&c, "b", "tmap-video", r#"{"playBytes":0,"method":"manual","pieces":[{"refStart":0,"refEnd":20,"playStart":4}]}"#)?;
    assert!(is_manual_locked(&c, "b", "tmap-video"));
    db::set_blob(&c, "c", "tmap-video", r#"{"playBytes":0,"method":"vad","pieces":[{"refStart":0,"refEnd":20,"playStart":4}]}"#)?;
    assert!(!is_manual_locked(&c, "c", "tmap-video"));
    Ok(())
}

#[test]
fn alignment_guard_blocks_mismatched_zh_lines_in_detail_and_study() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = std::sync::Arc::new(crate::test_state::make_test_state(dir.path()));
    {
        let mut conn = state.subcast.db.lock();
        crate::transcript_history::install(&conn)?;
        let show = subcast_core::model::Show {
            id: "sh_en_study".into(),
            kind: "youtube".into(),
            title: "English Study Channel".into(),
            feed_url: "https://www.youtube.com/feeds/videos.xml?channel_id=UC1234567890123456789012".into(),
            ..Default::default()
        };
        db::upsert_show(&conn, &show)?;
        let ep = subcast_core::model::Episode {
            id: "ep_en_align".into(),
            show_id: "sh_en_study".into(),
            guid: "yt:ep_en_align".into(),
            title: "Deep Bilingual Sync Verification".into(),
            video_id: Some("dQw4w9WgXcQ".into()),
            ..Default::default()
        };
        db::upsert_episodes(&mut conn, std::slice::from_ref(&ep))?;
        db::save_transcript(
            &conn,
            &subcast_core::model::Transcript {
                episode_id: "ep_en_align".into(),
                source: "youtube-manual".into(),
                language: "en".into(),
                segments: vec![
                    Segment { start: 0.0, end: 2.0, text: "First sentence.".into(), words: None, speaker: None },
                    Segment { start: 2.0, end: 4.5, text: "Second sentence.".into(), words: None, speaker: None },
                    Segment { start: 4.5, end: 7.0, text: "Third sentence.".into(), words: None, speaker: None },
                ],
            },
        )?;
        // Stale 2-line translation against 3-segment transcript must never shift lines.
        db::set_blob(&conn, "ep_en_align", "zh", r#"["第一句。","第二句。"]"#)?;
        db::set_blob(&conn, "ep_en_align", "zh-engine", "google")?;
    }

    let detail_mismatch = crate::media::get_episode_detail(&state, "ep_en_align")?;
    assert!(detail_mismatch["zh"].is_null());
    assert!(detail_mismatch["zhEngine"].is_null());

    let study_mismatch = state
        .rt
        .block_on(action(&state, &json!({ "id": "ep_en_align", "action": "translations" })))?;
    assert!(study_mismatch["zh"].is_null());
    assert!(study_mismatch["engine"].is_null());

    // Exact 3-line translation passes both alignment gates cleanly.
    {
        let conn = state.subcast.db.lock();
        db::set_blob(&conn, "ep_en_align", "zh", r#"["第一句。","第二句。","第三句。"]"#)?;
    }
    let detail_aligned = crate::media::get_episode_detail(&state, "ep_en_align")?;
    assert_eq!(detail_aligned["zh"], json!(["第一句。", "第二句。", "第三句。"]));
    assert_eq!(detail_aligned["zhEngine"], json!("google"));

    let study_aligned = state
        .rt
        .block_on(action(&state, &json!({ "id": "ep_en_align", "action": "translations" })))?;
    assert_eq!(study_aligned["zh"], json!(["第一句。", "第二句。", "第三句。"]));
    assert_eq!(study_aligned["engine"], json!("google"));
    Ok(())
}
