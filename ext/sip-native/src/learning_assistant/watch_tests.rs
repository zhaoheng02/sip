//! [INPUT]: 独立临时三库、会话历史与合成文章/剪藏/播客/划线。
//! [OUTPUT]: 验证小歪搜索过滤去重限长限量清空、短期与长期反复兴趣匹配、已读与忽略排除、配置开关停用清理及四语主题与摘录边界。
//! [POS]: 零外部网络与模型调用，核对 watch.rs 的本地算法与隐私边界。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;
use crate::{
    learning_assistant::{append_turn, switch_session, update_config},
    rss_db::RssArticle,
    test_state::make_test_state,
};
use anyhow::Result;
use chrono::Duration;
use rusqlite::params;
use serde_json::json;

fn insert_article(
    state: &SipState,
    id: &str,
    origin: &str,
    title: &str,
    summary: &str,
    body: &str,
    published_ts: i64,
) -> Result<()> {
    let art = RssArticle {
        id: id.into(),
        source_id: format!("src-{origin}"),
        source_name: "Test Source".into(),
        origin: origin.into(),
        title: title.into(),
        summary: summary.into(),
        link: format!("https://example.org/{id}"),
        published_ts,
        content_html: Some(body.into()),
        ..Default::default()
    };
    state.rss_db.lock().upsert_articles(&[art])?;
    Ok(())
}

#[test]
fn search_sanitizes_dedups_limits_and_clears() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());

    // 过滤敏感内容、邮箱、凭证、长数字串、拒答与寒暄
    for bad in [
        "我的手机号 13812345678",
        concat!("api_key=", "sk-", "1234567890", "abcdef"),
        "alice@example.org 笔记",
        "抑郁症病历记录",
        "不要再提沿海湿地",
        "你好",
        "a",
    ] {
        let res = xiaowai_watch(&state, &json!({"action": "search", "query": bad}))?;
        assert_eq!(res["searches"], json!([]), "should reject: {bad}");
    }

    // 限长、去重（大小写和空白归一化）与限量
    let long_q = format!("  Rust   {}  ", "async ".repeat(30));
    xiaowai_watch(&state, &json!({"action": "search", "query": long_q}))?;
    let first = xiaowai_watch(&state, &json!({"action": "peek", "language": "en"}))?;
    let saved_long = first["searches"][0].as_str().unwrap();
    assert!(saved_long.chars().count() <= MAX_QUERY_CHARS);

    xiaowai_watch(&state, &json!({"action": "search", "query": "沿海湿地"}))?;
    xiaowai_watch(&state, &json!({"action": "search", "query": "SQLite WAL"}))?;
    xiaowai_watch(&state, &json!({"action": "search", "query": "  sqlite   wal "}))?;
    let after_dedup = xiaowai_watch(&state, &json!({"action": "peek", "language": "zh-CN"}))?;
    let list = after_dedup["searches"].as_array().unwrap();
    assert_eq!(list[0], "sqlite wal");
    assert_eq!(
        list.iter()
            .filter(|v| v.as_str().unwrap().eq_ignore_ascii_case("sqlite wal"))
            .count(),
        1
    );

    for i in 0..40 {
        xiaowai_watch(
            &state,
            &json!({"action": "search", "query": format!("topic-item-{i}")}),
        )?;
    }
    let capped = xiaowai_watch(&state, &json!({"action": "peek", "language": "en"}))?;
    assert_eq!(capped["searches"].as_array().unwrap().len(), MAX_SEARCHES);

    // clear 同步清空搜索与忽略缓存
    xiaowai_watch(&state, &json!({"action": "dismiss", "id": "art-1"}))?;
    let cleared = xiaowai_watch(&state, &json!({"action": "clear"}))?;
    assert_eq!(cleared["searches"], json!([]));
    assert!(!watch_path(dir.path()).exists());
    Ok(())
}

#[test]
fn matches_search_and_respects_read_dismiss_and_unrelated_threshold() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());
    let now = chrono::Utc::now().timestamp_millis();

    insert_article(
        &state,
        "unrelated",
        "personal",
        "周末手工面包烘焙配方",
        "一份基础酸种面包的发酵步骤与烤箱温度记录。",
        "<p>一份基础酸种面包的发酵步骤与烤箱温度记录。</p>",
        now,
    )?;
    xiaowai_watch(&state, &json!({"action": "search", "query": "沿海湿地"}))?;

    // 无同主题内容时不强行展示
    let empty = xiaowai_watch(&state, &json!({"action": "peek", "language": "zh-CN"}))?;
    assert!(empty["item"].is_null());

    // 入库同主题未读剪藏
    let quote = "沿海湿地的潮间带修复直接决定了候鸟迁徙期的食物补给。";
    insert_article(
        &state,
        "clip-wetland",
        "obsidian",
        "东亚迁飞区湿地修复进展",
        "关于潮间带恢复与候鸟停歇地的实地观察。",
        &format!("第一段介绍背景。\n\n{quote}\n\n尾段附参考地图。"),
        now,
    )?;

    let hit = xiaowai_watch(&state, &json!({"action": "peek", "language": "zh-CN"}))?;
    assert_eq!(hit["item"]["articleId"], "clip-wetland");
    assert_eq!(hit["item"]["title"], "东亚迁飞区湿地修复进展");
    assert_eq!(hit["item"]["quote"], quote);
    assert!(
        hit["item"]["reason"]
            .as_str()
            .unwrap()
            .contains("沿海湿地")
    );
    assert!(
        hit["item"]["signals"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v.as_str().unwrap().contains("沿海湿地"))
    );

    // 忽略后不再提醒
    let dismiss_id = hit["item"]["id"].as_str().unwrap().to_string();
    xiaowai_watch(&state, &json!({"action": "dismiss", "id": dismiss_id}))?;
    let after_dismiss = xiaowai_watch(&state, &json!({"action": "peek", "language": "zh-CN"}))?;
    assert!(after_dismiss["item"].is_null());

    xiaowai_watch(&state, &json!({"action": "clearSearches"}))?;
    assert_eq!(xiaowai_watch(&state, &json!({"action":"list"}))?["searches"],json!([]));
    assert!(is_dismissed(&load_store(dir.path()), &dismiss_id));
    // clear 清除忽略缓存，已读后仍不再提醒
    xiaowai_watch(&state, &json!({"action": "clear"}))?;
    xiaowai_watch(&state, &json!({"action": "search", "query": "沿海湿地"}))?;
    state.rss_db.lock().set_read("clip-wetland", true)?;
    let after_read = xiaowai_watch(&state, &json!({"action": "peek", "language": "zh-CN"}))?;
    assert!(after_read["item"].is_null());
    Ok(())
}

#[test]
fn distinguishes_recurring_long_term_interest_from_single_old_read() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());
    let now = Local::now();
    let now_ms = now.timestamp_millis();

    // 45 天前的单次旧阅读（不构成长期反复兴趣）
    let old_day = (now - Duration::days(45)).date_naive();
    insert_article(
        &state,
        "old-once",
        "personal",
        "极地冰芯同位素测年法",
        "关于南极冰芯样本分析的旧文章。",
        "<p>关于南极冰芯样本分析的旧文章。</p>",
        (now - Duration::days(45)).timestamp_millis(),
    )?;
    state.rss_db.lock().set_read("old-once", true)?;
    state.rss_db.lock().conn().execute(
        "INSERT INTO study_pulse(day,hour,modality,item_id,seconds) VALUES(?1,10,'article','old-once',120)",
        params![old_day.to_string()],
    )?;
    insert_article(
        &state,
        "new-ice",
        "personal",
        "极地冰芯同位素研究新数据",
        "极地冰芯同位素分析揭示了新的古气候周期。",
        "<p>极地冰芯同位素分析揭示了新的古气候周期。</p>",
        now_ms,
    )?;

    let single_old = xiaowai_watch(&state, &json!({"action": "peek", "language": "zh-CN"}))?;
    assert!(single_old["item"].is_null());

    // 跨日反复出现的长期兴趣：50 天前播客收听 + 25 天前划线（不同日不同来源）
    let pod_day = (now - Duration::days(50)).date_naive();
    {
        let db = state.subcast.db.lock();
        db.execute(
            "INSERT INTO episodes(id,show_id,guid,title) VALUES('ep-glaze','show-1','ep-glaze','青瓷釉色烧制与窑变工艺')",
            [],
        )?;
        db.execute(
            "INSERT INTO listens(day,hour,episode_id,show_id,seconds) VALUES(?1,9,'ep-glaze','show-1',420)",
            params![pod_day.to_string()],
        )?;
    }
    let hl_ts = (now - Duration::days(25)).timestamp_millis();
    state.rss_db.lock().conn().execute(
        "INSERT INTO highlights(id,source_kind,source_id,source_title,quote_orig,created_at)
         VALUES('hl-glaze','book','book-1','传统陶瓷工艺','窑变温度曲线决定了青瓷釉色的最终呈色。',?1)",
        params![hl_ts],
    )?;

    let new_quote = "最新的还原焰测试记录了青瓷釉色在高温窑变下的铁离子变化。";
    insert_article(
        &state,
        "new-glaze",
        "personal",
        "龙泉青瓷釉色与窑变曲线的新实验",
        "关于青瓷釉色与窑变工艺的实验报告。",
        &format!("<p>{new_quote}</p>"),
        now_ms,
    )?;

    let recurring = xiaowai_watch(&state, &json!({"action": "peek", "language": "zh-CN"}))?;
    assert_eq!(recurring["item"]["articleId"], "new-glaze");
    assert_eq!(recurring["item"]["quote"], new_quote);
    let signals = recurring["item"]["signals"].as_array().unwrap();
    assert!(signals.len() >= 2);
    assert!(recurring["item"]["reason"].as_str().unwrap().starts_with("延伸阅读"));
    Ok(())
}

#[test]
fn respects_cross_session_and_learning_history_switches_and_multilingual_originals() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());
    let now_ms = chrono::Utc::now().timestamp_millis();

    // 在旧会话中提问，再切换到新会话
    append_turn(
        &state,
        &json!({
            "userContent": "How does SQLite WAL checkpoint affect concurrent readers?",
            "assistantContent": "WAL checkpoints transfer frames back to the main database file."
        }),
    )?;


    let orig_title = "SQLite WAL Checkpoints and Concurrent Readers Explained";
    let orig_quote =
        "A passive SQLite WAL checkpoint lets concurrent readers finish without blocking writers.";
    insert_article(
        &state,
        "art-wal",
        "personal",
        orig_title,
        "Deep dive into SQLite WAL checkpoint behavior.",
        &format!("<p>{orig_quote}</p>"),
        now_ms,
    )?;

    // 默认开启跨会话时命中，保留原始英文标题与原句，不归因观点
    let en = xiaowai_watch(&state, &json!({"action": "peek", "language": "en-US"}))?;
    assert_eq!(en["item"]["articleId"], "art-wal");
    assert_eq!(en["item"]["title"], orig_title);
    assert_eq!(en["item"]["quote"], orig_quote);
    assert!(
        en["item"]["reason"]
            .as_str()
            .unwrap()
            .starts_with("Related reading")
    );
    assert!(
        en["item"]["signals"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v.as_str().unwrap().starts_with("Question · "))
    );

    // 先覆盖活动对话，再核对已归档的私密会话不参与匹配。
    update_config(&state, &json!({"sessionId":"main", "privateSession":true}))?;
    switch_session(&state, &json!({"from":"main", "target":"0"}))?;
    let peek = || xiaowai_watch(&state, &json!({"action":"peek"}));
    assert!(peek()?["item"].is_null());
    switch_session(&state, &json!({"from":"0", "target":"main"}))?;
    update_config(&state, &json!({"sessionId":"main", "privateSession":false}))?;
    switch_session(&state, &json!({"from":"main", "target":"0"}))?;
    assert_eq!(peek()?["item"]["articleId"], "art-wal");
    assert!(!watch_path(dir.path()).exists());
    // 关闭跨会话开关后不读取其他会话提问。
    update_config(&state, &json!({"crossSessionEnabled": false}))?;
    let no_cross = xiaowai_watch(&state, &json!({"action": "peek", "language": "en-US"}))?;
    assert!(no_cross["item"].is_null());
    assert!(!watch_path(dir.path()).exists());

    // 开启回顾时记录搜索，关闭回顾开关后立即停用并删除额外索引文件
    xiaowai_watch(&state, &json!({"action": "search", "query": "SQLite WAL"}))?;
    assert!(watch_path(dir.path()).exists());

    update_config(&state, &json!({"learningHistoryEnabled": false}))?;
    assert!(!watch_path(dir.path()).exists());
    let disabled = xiaowai_watch(&state, &json!({"action": "peek", "language": "zh-CN"}))?;
    assert!(disabled["item"].is_null());
    assert_eq!(disabled["searches"], json!([]));
    assert!(!watch_path(dir.path()).exists());

    let blocked_search = xiaowai_watch(&state, &json!({"action": "search", "query": "SQLite WAL"}))?;
    assert_eq!(blocked_search["searches"], json!([]));
    assert!(!watch_path(dir.path()).exists());
    Ok(())
}

#[test]
fn reading_heading_uses_visible_topic_only() {
    assert_eq!(Lang::ZhCn.reason("claude", "本周 Claude 更新", ""), "延伸阅读 · Claude");
    assert_eq!(Lang::ZhTw.reason("濕地", "候鳥", "沿海濕地"), "延伸閱讀 · 濕地");
    assert_eq!(Lang::Ja.reason("非公開の質問", "渡り鳥", ""), "あわせて読みたい記事");
    assert_eq!(Lang::En.reason("AI", "AIM", ""), "Related reading");
    assert_eq!(Lang::ZhCn.reason("这是什么？", "这是什么？", ""), "延伸阅读");
}

#[test]
fn title_only_match_has_no_invented_excerpt() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());
    insert_article(
        &state, "title-only", "personal", "沿海湿地新观察", "", "",
        chrono::Utc::now().timestamp_millis(),
    )?;
    xiaowai_watch(&state, &json!({"action": "search", "query": "沿海湿地"}))?;
    let hit = xiaowai_watch(&state, &json!({"action": "peek", "language": "zh-CN"}))?;
    assert_eq!(hit["item"]["reason"], "延伸阅读 · 沿海湿地");
    assert_eq!(hit["item"]["quote"], "");
    Ok(())
}
