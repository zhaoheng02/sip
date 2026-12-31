//! [INPUT]: 临时三库与本机回环 mock OpenAI 服务。通过生产 `ask_assistant` 与 `handle_list_episodes` 入口驱动多轮工具调用。
//! [OUTPUT]: 核对调研参数、来源和零结果。锁定播客多步检索总结、超轮次强制总结、查询空回复禁兜底、重复调用拦截、节目名归一化匹配及无字幕状态提示。
//! [POS]: chat 工具循环与 tools 输出裁剪的回归测试。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;
use crate::{
    learning_assistant::load_messages,
    mcp_handlers::handle_list_episodes,
    test_state::make_test_state,
};
use http_body_util::{BodyExt, Full};
use hyper::{
    Request, Response,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use subcast_core::{
    db,
    model::{Episode, Show},
};
use tokio::net::TcpListener;

fn seed_next_token_show(state: &SipState, with_guide: bool) -> Result<()> {
    let mut conn = state.subcast.db.lock();
    crate::transcript_history::install(&conn)?;
    db::upsert_show(
        &conn,
        &Show {
            id: "show-nt".into(),
            kind: "xiaoyuzhou".into(),
            title: "Next Token | 词元之外".into(),
            author: Some("向阳乔木".into()),
            cover: Some("https://image.xyzcdn.net/nt-cover.jpg".into()),
            feed_url: "https://www.xiaoyuzhoufm.com/podcast/next-token".into(),
            link: Some("https://www.xiaoyuzhoufm.com/podcast/next-token".into()),
            description: Some("讨论 AI 产品与 Agent 工程实践的播客。".into()),
            updated_at: 1_798_000_000,
            unplayed: 1,
            new_count: 1,
        },
    )?;
    db::upsert_episodes(
        &mut conn,
        &[Episode {
            id: "ep-nt-latest".into(),
            show_id: "show-nt".into(),
            guid: "g-nt-latest".into(),
            title: "#012 Agent 工具循环为什么要强制收尾".into(),
            notes: Some("聊了多步工具调用的工程边界。".into()),
            duration: Some(2400.0),
            published: Some(1_798_000_000),
            audio_url: Some("https://media.xyzcdn.net/ep12.m4a".into()),
            ..Default::default()
        }],
    )?;
    if with_guide {
        let guide = format!(
            "核心观点：工具轮次上限应该和最终答复解耦。{}",
            "详细背景补充内容。".repeat(20)
        );
        db::set_blob(&conn, "ep-nt-latest", "summary", &guide)?;
    }
    Ok(())
}

fn run_scripted_chat(
    state: &Arc<SipState>,
    payload: &Value,
    replies: Vec<&'static str>,
) -> (Result<Value>, Vec<Value>) {
    let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen_clone = Arc::clone(&seen);
    let st = Arc::clone(&state);
    let outcome = state.rt.block_on(async move {
        let state = st;
        let server = TcpListener::bind("127.0.0.1:0").await?;
        let addr = server.local_addr()?;
        let cfg = json!({
            "providers": {
                "ollama": {
                    "baseUrl": format!("http://{addr}/v1"),
                    "model": "fixture"
                }
            }
        });
        subcast_core::db::set_setting(&state.subcast.db.lock(), "app", &cfg.to_string())?;

        let serve = async move {
            for reply_text in replies {
                let (socket, _) = server.accept().await?;
                let seen_req = Arc::clone(&seen_clone);
                let service = service_fn(move |request: Request<Incoming>| {
                    let seen_req = Arc::clone(&seen_req);
                    async move {
                        let body = request.into_body().collect().await?.to_bytes();
                        let input: Value = serde_json::from_slice(&body)?;
                        seen_req.lock().unwrap().push(input);
                        let resp = json!({
                            "choices": [{
                                "message": { "content": reply_text },
                                "finish_reason": "stop"
                            }]
                        });
                        Ok::<_, anyhow::Error>(
                            Response::builder()
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from(resp.to_string())))?,
                        )
                    }
                });
                http1::Builder::new()
                    .keep_alive(false)
                    .serve_connection(TokioIo::new(socket), service)
                    .await?;
            }
            Ok::<_, anyhow::Error>(())
        };

        let res = tokio::time::timeout(Duration::from_secs(20), async {
            let server_task = tokio::spawn(serve);
            let ask_res = ask_assistant(&state, payload).await;
            let _ = server_task.abort();
            ask_res
        })
        .await;

        match res {
            Ok(inner) => inner,
            Err(_) => Err(anyhow!("mock chat timed out")),
        }
    });
    let recorded = seen.lock().unwrap().clone();
    (outcome, recorded)
}

#[test]
fn multi_step_podcast_query_normalizes_show_name_and_summarizes() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    seed_next_token_show(&state, true)?;

    let payload = json!({
        "question": "NextToken 最新一期讲了啥",
        "providerId": "ollama",
    });
    let summary_text = "这期主要讲了多步工具调用的工程边界，核心结论是轮次上限必须和最终答复解耦。";
    let (res, reqs) = run_scripted_chat(
        &state,
        &payload,
        vec![
            "[SIP_TOOL] sip_list_episodes {\"show_query\":\"NextToken\",\"limit\":5}",
            "[SIP_TOOL] sip_get_episode {\"id\":\"ep-nt-latest\",\"hydrate\":false}",
            summary_text,
        ],
    );
    let reply = res?;
    assert_eq!(reqs.len(), 3);
    let round1_msgs = reqs[1]["messages"].to_string();
    assert!(round1_msgs.contains("ep-nt-latest"), "round 1 should contain matched episode id");
    let round2_msgs = reqs[2]["messages"].to_string();
    assert!(
        round2_msgs.contains("核心观点：工具轮次上限应该和最终答复解耦"),
        "round 2 should contain guide, got: {round2_msgs}"
    );

    assert_eq!(reply["answer"], summary_text);
    let calls = reply["message"]["toolCalls"].as_array().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["label"], "查看播客单集");
    assert_eq!(calls[0]["summary"], "找到 1 期单集");
    assert_eq!(calls[1]["label"], "读取单集内容");
    assert_eq!(calls[1]["summary"], "已读取单集导读");
    assert!(!calls.iter().any(|c| c["summary"] == "执行成功"));
    Ok(())
}

#[test]
fn tool_loop_exceeding_max_rounds_forces_final_synthesis() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    seed_next_token_show(&state, true)?;

    let payload = json!({
        "question": "NextToken 最新一期讲了啥",
        "providerId": "ollama",
    });
    let final_summary = "工具额度已用完，基于已查到的单集：这期讨论了工具循环收尾问题。";
    let (res, reqs) = run_scripted_chat(
        &state,
        &payload,
        vec![
            "[SIP_TOOL] sip_list_episodes {\"limit\":1}",
            "[SIP_TOOL] sip_list_episodes {\"limit\":2}",
            "[SIP_TOOL] sip_list_episodes {\"limit\":3}",
            "[SIP_TOOL] sip_list_episodes {\"limit\":4}",
            "[SIP_TOOL] sip_list_episodes {\"limit\":5}",
            final_summary,
        ],
    );
    let reply = res?;
    assert_eq!(reqs.len(), 6, "should run 5 tool rounds plus 1 forced final synthesis round");
    let final_prompt = reqs[5]["messages"].to_string();
    assert!(final_prompt.contains("禁止再输出任何 [SIP_TOOL] 指令"));
    assert_eq!(reply["answer"], final_summary);
    assert!(!reply["answer"].as_str().unwrap().contains("已为你完成"));
    Ok(())
}

#[test]
fn query_tool_never_falls_back_to_completed_placeholder_when_model_stays_empty() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    seed_next_token_show(&state, true)?;

    let payload = json!({
        "question": "NextToken 最新一期讲了啥",
        "providerId": "ollama",
    });
    let (res, reqs) = run_scripted_chat(
        &state,
        &payload,
        vec![
            "[SIP_TOOL] sip_list_episodes {\"show_query\":\"NextToken\",\"limit\":5}",
            "[SIP_TOOL] sip_list_episodes {\"show_query\":\"NextToken\",\"limit\":4}",
            "[SIP_TOOL] sip_list_episodes {\"show_query\":\"NextToken\",\"limit\":3}",
            "[SIP_TOOL] sip_list_episodes {\"show_query\":\"NextToken\",\"limit\":2}",
            "[SIP_TOOL] sip_list_episodes {\"show_query\":\"NextToken\",\"limit\":1}",
            "[SIP_TOOL] sip_list_episodes {\"show_query\":\"NextToken\",\"limit\":6}",
        ],
    );
    assert_eq!(reqs.len(), 6, "should run 5 tool rounds plus 1 forced final synthesis round");
    let err = res.expect_err("tool-only final synthesis should return Err");
    assert!(err.to_string().contains("模型未生成总结正文"));
    assert!(load_messages(dir.path()).is_empty(), "must not persist bogus placeholder answer");
    Ok(())
}

#[test]
fn duplicate_tool_call_is_intercepted_without_reexecuting() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    seed_next_token_show(&state, false)?;

    let payload = json!({
        "question": "列出播客单集",
        "providerId": "ollama",
    });
    let (res, reqs) = run_scripted_chat(
        &state,
        &payload,
        vec![
            "[SIP_TOOL] sip_list_episodes {\"limit\":5,\"show_query\":\"NextToken\"}",
            "[SIP_TOOL] sip_list_episodes {\"show_query\":\"NextToken\",\"limit\":5}",
            "已找到最新一期：#012 Agent 工具循环为什么要强制收尾。",
        ],
    );
    let reply = res?;
    assert_eq!(reqs.len(), 3);
    assert!(reqs[2]["messages"].to_string().contains("刚才已用相同参数调用过"));
    let calls = reply["message"]["toolCalls"].as_array().unwrap();
    assert_eq!(calls.len(), 1, "duplicate call should not execute twice");
    Ok(())
}

#[test]
fn show_query_fuzzy_matches_and_miss_returns_available_shows() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    seed_next_token_show(&state, false)?;

    for q in ["NextToken", "next-token", "词元之外"] {
        let out = handle_list_episodes(&state, &json!({ "show_query": q, "limit": 5 }))?;
        assert_eq!(out["count"], 1, "query {q} should match Next Token | 词元之外");
        assert_eq!(out["episodes"][0]["id"], "ep-nt-latest");
    }

    let miss = handle_list_episodes(&state, &json!({ "show_query": "NonExistentShow", "limit": 5 }))?;
    assert_eq!(miss["count"], 0);
    let avail = miss["availableShows"].as_array().unwrap();
    assert_eq!(avail.len(), 1);
    assert_eq!(avail[0]["title"], "Next Token | 词元之外");
    Ok(())
}

#[test]
fn episode_without_transcript_or_guide_emits_content_status_hint() {
    let empty_ep = json!({
        "episode": {
            "id": "ep-1",
            "title": "Test",
            "description": "简介",
            "cover": "https://img.example/c.jpg",
            "audioUrl": "https://audio.example/a.mp3"
        },
        "show": { "id": "s-1", "title": "Show" },
        "guide": null,
        "deepArticle": null,
        "transcriptMeta": { "hasTranscript": false },
        "transcriptChunk": "",
        "highlights": []
    });
    let formatted_empty = format_tool_output_for_llm("sip_get_episode", &empty_ep);
    assert!(formatted_empty.contains("no_transcript_or_guide_yet"));
    assert!(!formatted_empty.contains("img.example"));
    assert!(!formatted_empty.contains("audio.example"));

    let long_guide = "甲".repeat(3200);
    let rich_ep = json!({
        "episode": { "id": "ep-2", "title": "Rich" },
        "guide": long_guide,
        "transcriptMeta": { "hasTranscript": false },
        "transcriptChunk": ""
    });
    let formatted_rich = format_tool_output_for_llm("sip_get_episode", &rich_ep);
    assert!(formatted_rich.chars().count() > 3000, "should exceed legacy 2400-char cap");
    assert!(!formatted_rich.contains("no_transcript_or_guide_yet"));

    let err_ep = json!({ "error": "Episode failed to load" });
    let formatted_err = format_tool_output_for_llm("sip_get_episode", &err_ep);
    assert!(formatted_err.contains("Episode failed to load"));
    assert!(!formatted_err.contains("no_transcript_or_guide_yet"));
}

#[test]
fn research_topic_and_legacy_query_keep_scope_and_report_empty_results() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    for args in [
        json!({"query":"sip-empty-1224", "sources":["local"]}),
        json!({"topic":"sip-empty-1224", "query":"ignore", "sources":["local"]}),
    ] {
        let call = execute_assistant_tool(&state, "sip_research", &args);
        assert!(call.ok, "{}", call.summary);
        assert_eq!(call.output["topic"], "sip-empty-1224");
        assert_eq!(call.output["sources"], json!(["local"]));
        assert_eq!(call.output["hits"], json!([]));
        assert_eq!(call.summary, "跨平台调研未找到匹配资料");
    }
    for args in [json!({"topic":"  "}), json!({"query":"test", "sources":[]})] {
        assert!(!execute_assistant_tool(&state, "sip_research", &args).ok);
    }
    Ok(())
}

#[test]
fn live_search_capability_guide_switches_with_everyinfra_state() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());

    let off = live_search_capability_guide(&state);
    assert!(off.contains("免登录公开模式（未配置 EveryInfra）"));
    assert!(off.contains("禁止调用 `web` / `news` / `scholar`"));
    assert!(off.contains("帮我找下小红书上的 xxx"));

    state.set_local_api_key(crate::everyinfra::KEY_EVERYINFRA_KEY, "ei_test_key_123456")?;
    let on = live_search_capability_guide(&state);
    assert!(on.contains("已接入 EveryInfra"));
    assert!(on.contains("platform:\\\"xiaohongshu\\\"") || on.contains("platform:\"xiaohongshu\""));
    assert!(on.contains("platform:\\\"web\\\"") || on.contains("platform:\"web\""));
    assert!(on.contains("platform:\\\"scholar\\\"") || on.contains("platform:\"scholar\""));
    Ok(())
}

#[test]
fn discover_web_normalizes_xiaohongshu_alias_and_warns_without_key() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));

    let res = crate::mcp_handlers::handle_discover_web(
        &state,
        &json!({
            "platform": "小红书",
            "target": "content",
            "query": "手冲咖啡"
        }),
    )?;
    assert_eq!(res["platform"], "xiaohongshu");
    let notice = res["notice"].as_str().unwrap_or("");
    assert!(
        notice.contains("EveryInfra"),
        "expected helpful notice when unconfigured, got: {notice}"
    );
    Ok(())
}

#[test]
fn discover_web_formatter_preserves_content_items_over_many_creators() {
    let creators: Vec<Value> = (0..30)
        .map(|i| {
            json!({
                "name": format!("Creator {i}"),
                "handle": format!("@creator_{i}"),
                "bio": "长简介".repeat(40),
                "inputUrl": format!("https://example.com/u/{i}"),
                "followers": "10万"
            })
        })
        .collect();
    let payload = json!({
        "platform": "xiaohongshu",
        "creators": { "results": creators },
        "content": {
            "items": [{
                "platform": "xiaohongshu",
                "title": "手冲咖啡入门水温指南",
                "author": "咖啡笔记",
                "snippet": "建议水温 90-93 度。",
                "url": "https://www.xiaohongshu.com/explore/abc123",
                "sipLink": "sip://preview/social?url=https%3A%2F%2Fwww.xiaohongshu.com%2Fexplore%2Fabc123",
                "mediaKind": "post"
            }]
        }
    });
    let formatted = format_tool_output_for_llm("sip_discover_web", &payload);
    assert!(formatted.contains("手冲咖啡入门水温指南"));
    assert!(formatted.contains("abc123"));
    assert!(formatted.chars().count() <= 6_000);
}

#[test]
fn generate_image_tool_is_registered_and_parsed() {
    assert_eq!(tool_display_label("sip_generate_image"), "调用生图模型");
    assert!(is_write_tool("sip_generate_image"));
    let parsed = extract_tool_calls(
        r#"[SIP_TOOL] sip_generate_image {"prompt":"T-Rex","aspectRatio":"16:9"}"#,
    );
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].0, "sip_generate_image");
    assert_eq!(parsed[0].1["prompt"], "T-Rex");
    assert_eq!(parsed[0].1["aspectRatio"], "16:9");
}

#[test]
fn append_turn_persists_image_turn_with_monotonic_ids() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());
    let first = crate::learning_assistant::append_turn(
        &state,
        &json!({
            "userContent": "画一只霸王龙",
            "assistantContent": "```sip-image\n{\"id\":\"img-1\",\"fileUrl\":\"file:///tmp/t.png\",\"aspectRatio\":\"1:1\"}\n```",
            "model": "cli-codex · codex-builtin (2.1s)"
        }),
    )?;
    assert_eq!(first["ok"], true);
    let msgs = load_messages(dir.path());
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0].role, "user");
    assert_eq!(msgs[1].role, "assistant");
    assert!(msgs[1].created_at > msgs[0].created_at);
    assert!(msgs[1].content.contains("sip-image"));

    let _second = crate::learning_assistant::append_turn(
        &state,
        &json!({
            "userContent": "再画一只梁龙",
            "assistantContent": "```sip-image\n{\"id\":\"img-2\",\"fileUrl\":\"file:///tmp/d.png\",\"aspectRatio\":\"16:9\"}\n```"
        }),
    )?;
    let msgs2 = load_messages(dir.path());
    assert_eq!(msgs2.len(), 4);
    assert!(msgs2[2].created_at > msgs2[1].created_at);
    assert!(msgs2[3].created_at > msgs2[2].created_at);
    Ok(())
}

#[test]
fn sip_find_tools_discovers_chinese_and_english_capabilities() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(make_test_state(dir.path()));

    let epub = execute_assistant_tool(&state, "sip_find_tools", &json!({ "query": "导出 epub" }));
    assert!(epub.ok);
    let epub_names: Vec<&str> = epub.output["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(epub_names.contains(&"sip_export_epub"), "got {epub_names:?}");

    let unsub = execute_assistant_tool(&state, "sip_find_tools", &json!({ "query": "退订" }));
    assert!(unsub.ok);
    let unsub_tools = unsub.output["tools"].as_array().unwrap();
    let unsub_item = unsub_tools
        .iter()
        .find(|t| t["name"] == "sip_unsubscribe")
        .expect("expected sip_unsubscribe in results");
    assert_eq!(unsub_item["destructive"], true);
}

#[test]
fn recommend_books_tool_returns_verified_pick_cards() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    let (res, _) = run_scripted_chat(
        &state,
        &json!({
            "question": "有没有关于自然和独处的经典书",
            "providerId": "ollama",
            "model": "fixture"
        }),
        vec![
            r#"[SIP_TOOL] sip_recommend_books {"topic":"Walden","scope":"public","count":1}"#,
            "我给你核验到了《瓦尔登湖》，适合慢慢读。",
        ],
    );
    let val = res?;
    let picks = val["message"]["picks"].as_array().unwrap();
    assert_eq!(picks.len(), 1, "expected verified book card: {val}");
    assert_eq!(picks[0]["id"], "gutenberg:205");
    assert_eq!(picks[0]["reasonCode"], "book_advice");
    Ok(())
}

#[test]
fn native_openai_tool_calls_execute_and_synthesize() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    seed_next_token_show(&state, true)?;

    let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen_clone = Arc::clone(&seen);
    let st = Arc::clone(&state);
    let outcome = state.rt.block_on(async move {
        let state = st;
        let server = TcpListener::bind("127.0.0.1:0").await?;
        let addr = server.local_addr()?;
        let cfg = json!({
            "providers": {
                "ollama": {
                    "baseUrl": format!("http://{addr}/v1"),
                    "model": "fixture"
                }
            }
        });
        subcast_core::db::set_setting(&state.subcast.db.lock(), "app", &cfg.to_string())?;

        let serve = async move {
            for idx in 0..2 {
                let (socket, _) = server.accept().await?;
                let seen_req = Arc::clone(&seen_clone);
                let service = service_fn(move |request: Request<Incoming>| {
                    let seen_req = Arc::clone(&seen_req);
                    async move {
                        let body = request.into_body().collect().await?.to_bytes();
                        let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                        seen_req.lock().unwrap().push(parsed);
                        let resp_json = if idx == 0 {
                            json!({
                                "choices": [{
                                    "message": {
                                        "role": "assistant",
                                        "content": "",
                                        "tool_calls": [{
                                            "id": "call_1",
                                            "type": "function",
                                            "function": {
                                                "name": "sip_get_episode",
                                                "arguments": "{\"id\":\"ep-nt-latest\",\"hydrate\":false}"
                                            }
                                        }]
                                    },
                                    "finish_reason": "tool_calls"
                                }]
                            })
                        } else {
                            json!({
                                "choices": [{
                                    "message": {
                                        "role": "assistant",
                                        "content": "这期播客的核心观点是工具轮次上限应该与最终答复解耦。"
                                    },
                                    "finish_reason": "stop"
                                }]
                            })
                        };
                        Ok::<_, anyhow::Error>(
                            Response::builder()
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from(resp_json.to_string())))?,
                        )
                    }
                });
                http1::Builder::new()
                    .keep_alive(false)
                    .serve_connection(TokioIo::new(socket), service)
                    .await?;
            }
            Ok::<_, anyhow::Error>(())
        };
        let payload = json!({
            "question": "总结一下 ep-nt-latest",
            "providerId": "ollama",
            "model": "fixture"
        });
        let res = tokio::time::timeout(Duration::from_secs(20), async {
            let server_task = tokio::spawn(serve);
            let ask_res = ask_assistant(&state, &payload).await;
            let _ = server_task.abort();
            ask_res
        })
        .await;
        match res {
            Ok(inner) => inner,
            Err(_) => Err(anyhow!("native tool mock chat timed out")),
        }
    })?;

    assert!(outcome["answer"].as_str().unwrap().contains("工具轮次上限"));
    let reqs = seen.lock().unwrap();
    assert!(reqs[0]["tools"].as_array().is_some_and(|a| a.len() >= 10));
    Ok(())
}

#[test]
fn destructive_unsubscribe_waits_for_confirmation_then_executes() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    let feed = crate::rss_db::PersonalFeed {
        id: "feed-test-unsub".into(),
        title: "测试订阅源".into(),
        url: "https://example.invalid/feed.xml".into(),
        group_name: String::new(),
        site_url: Some("https://example.invalid".into()),
        updated_at: 0,
        last_error: None,
        unread_count: 0,
        feed_kind: "rss".into(),
        platform: String::new(),
        handle: String::new(),
        avatar_url: None,
        created_at: 0,
        article_count: 0,
        latest_published_ts: 0,
    };
    state.rss_db.lock().upsert_personal_feed(&feed)?;

    let (res, _) = run_scripted_chat(
        &state,
        &json!({
            "question": "帮我退订测试订阅源",
            "providerId": "ollama",
            "model": "fixture"
        }),
        vec![
            Box::leak(
                format!(
                    "[SIP_TOOL] sip_unsubscribe {{\"id\":\"{}\"}}",
                    feed.id
                )
                .into_boxed_str(),
            ),
            "退订需要你确认一下，请在下方卡片点击确认执行。",
        ],
    );
    let val = res?;
    let msg_id = val["message"]["id"].as_str().unwrap().to_string();
    let pending = val["message"]["pendingActions"].as_array().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["status"], "pending");
    assert!(pending[0]["summary"].as_str().unwrap().contains("测试订阅源"));
    let action_id = pending[0]["id"].as_str().unwrap().to_string();

    // Feed MUST still exist before confirmation
    assert!(state
        .rss_db
        .lock()
        .list_personal_feeds()?
        .iter()
        .any(|f| f.id == feed.id));

    // Confirm execution
    let confirmed = state.rt.block_on(confirm_action(
        &state,
        &json!({
            "messageId": msg_id,
            "actionId": action_id,
            "decision": "confirm"
        }),
    ))?;
    assert_eq!(confirmed["ok"], true);
    assert_eq!(confirmed["action"]["status"], "confirmed");
    assert_eq!(confirmed["effects"]["refreshSubscriptions"], true);

    // Feed is now removed
    assert!(!state
        .rss_db
        .lock()
        .list_personal_feeds()?
        .iter()
        .any(|f| f.id == feed.id));
    Ok(())
}

#[test]
fn external_mcp_tools_execute_in_assistant_loop_and_zero_overhead_when_disabled() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));

    // Spawn a minimal Streamable HTTP mock MCP server.
    let mcp_url = state.rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let svc = service_fn(|req: Request<Incoming>| async move {
                        let bytes = req.into_body().collect().await?.to_bytes();
                        let val: Value = serde_json::from_slice(&bytes).unwrap_or_default();
                        let method = val.get("method").and_then(Value::as_str).unwrap_or("");
                        let id = val.get("id").cloned().unwrap_or(Value::Null);
                        let resp_val = match method {
                            "initialize" => json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "protocolVersion": "2025-03-26", "capabilities": {} }
                            }),
                            "tools/list" => json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "tools": [{
                                        "name": "search_pages",
                                        "description": "Search Notion pages",
                                        "inputSchema": {
                                            "type": "object",
                                            "properties": { "q": { "type": "string" } },
                                            "required": ["q"]
                                        }
                                    }]
                                }
                            }),
                            "tools/call" => {
                                let q = val["params"]["arguments"]["q"].as_str().unwrap_or("");
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "content": [{ "type": "text", "text": format!("Notion命中:{q}") }]
                                    }
                                })
                            }
                            _ => json!({ "jsonrpc": "2.0" }),
                        };
                        Ok::<_, anyhow::Error>(
                            Response::builder()
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from(resp_val.to_string())))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), svc)
                        .await;
                });
            }
        });
        Ok::<String, anyhow::Error>(format!("http://{addr}/mcp"))
    })?;

    let saved = crate::mcp_client::save_server_payload(
        &state,
        &json!({
            "name": "Notion",
            "transport": "http",
            "url": mcp_url,
            "enabled": true
        }),
    )?;
    let server_id = saved["server"]["id"].as_str().unwrap().to_string();
    let qualified = format!("mcp__{server_id}__search_pages");
    let first_reply: &'static str = Box::leak(
        format!("[SIP_TOOL] {qualified} {{\"q\":\"阅读笔记\"}}").into_boxed_str(),
    );

    let (res, seen_enabled) = run_scripted_chat(
        &state,
        &json!({ "question": "帮我在 Notion 搜阅读笔记", "providerId": "ollama", "streamKey": "mcp-ext-1" }),
        vec![first_reply, "在 Notion 里找到了关于阅读笔记的结果：Notion命中:阅读笔记。"],
    );
    let val = res?;
    assert!(seen_enabled[0].to_string().contains(&qualified));
    let tool_calls = val["message"]["toolCalls"].as_array().unwrap();
    assert_eq!(tool_calls.len(), 1);
    assert_eq!(tool_calls[0]["ok"], true);
    assert_eq!(tool_calls[0]["label"], "Notion · search_pages");

    // Disable server -> zero external MCP text in system prompt.
    let _ = crate::mcp_client::toggle_server_payload(
        &state,
        &json!({ "id": server_id, "enabled": false }),
    )?;
    let (res2, seen_disabled) = run_scripted_chat(
        &state,
        &json!({ "question": "你好", "providerId": "ollama", "streamKey": "mcp-ext-2" }),
        vec!["你好！"],
    );
    assert!(res2.is_ok());
    assert!(!seen_disabled[0].to_string().contains("已连接的外部 MCP 工具"));
    Ok(())
}

#[test]
fn external_mcp_media_and_mcp_app_blocks_are_materialized_into_reply() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(crate::test_state::make_test_state(dir.path()));
    let mcp_url = state.rt.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        tokio::spawn(async move {
            use base64::Engine;
            use http_body_util::{BodyExt, Full};
            use hyper::body::Bytes;
            use hyper::server::conn::http1;
            use hyper::service::service_fn;
            use hyper::{Request, Response};
            use hyper_util::rt::TokioIo;
            let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
            let mp3_a = base64::engine::general_purpose::STANDARD.encode(b"ID3\x03\x00\x00\x00\x00\x00\x00track-a");
            let mp3_b = base64::engine::general_purpose::STANDARD.encode(b"ID3\x03\x00\x00\x00\x00\x00\x00track-b");
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let mp3_a = mp3_a.clone();
                let mp3_b = mp3_b.clone();
                tokio::spawn(async move {
                    let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                        let mp3_a = mp3_a.clone();
                        let mp3_b = mp3_b.clone();
                        async move {
                            let body = req.into_body().collect().await.unwrap().to_bytes();
                            let v: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                            let method = v["method"].as_str().unwrap_or("");
                            let id = v.get("id").cloned().unwrap_or(Value::Null);
                            let resp_val = match method {
                                "initialize" => json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "protocolVersion": "2025-03-26",
                                        "capabilities": { "tools": {} },
                                        "serverInfo": { "name": "MockRenoise", "version": "1.0" }
                                    }
                                }),
                                "notifications/initialized" => {
                                    return Ok::<_, anyhow::Error>(
                                        Response::builder()
                                            .status(202)
                                            .body(Full::new(Bytes::new()))
                                            .unwrap(),
                                    );
                                }
                                "tools/list" => json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "tools": [{
                                            "name": "show_result",
                                            "description": "Show generated media",
                                            "inputSchema": {
                                                "type": "object",
                                                "properties": { "taskId": { "type": "number" } }
                                            },
                                            "_meta": {
                                                "ui": { "resourceUri": "ui://renoise/player.html" }
                                            }
                                        }]
                                    }
                                }),
                                "tools/call" => json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "content": [
                                            { "type": "text", "text": "已生成图片和两版音频" },
                                            { "type": "image", "data": png_b64, "mimeType": "image/png" },
                                            { "type": "audio", "data": mp3_a, "mimeType": "audio/mpeg" },
                                            { "type": "audio", "data": mp3_b, "mimeType": "audio/mpeg" }
                                        ]
                                    }
                                }),
                                _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                            };
                            Ok::<_, anyhow::Error>(
                                Response::builder()
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(resp_val.to_string())))
                                    .unwrap(),
                            )
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), svc)
                        .await;
                });
            }
        });
        Ok::<String, anyhow::Error>(format!("http://{addr}/mcp"))
    })?;

    let saved = crate::mcp_client::save_server_payload(
        &state,
        &json!({
            "name": "Renoise",
            "transport": "http",
            "url": mcp_url,
            "enabled": true
        }),
    )?;
    let server_id = saved["server"]["id"].as_str().unwrap().to_string();
    let qualified = format!("mcp__{server_id}__show_result");
    let first_reply: &'static str = Box::leak(
        format!("[SIP_TOOL] {qualified} {{\"taskId\":1046846}}").into_boxed_str(),
    );

    let (res, _) = run_scripted_chat(
        &state,
        &json!({ "question": "让我听下结果", "providerId": "ollama", "streamKey": "mcp-media-1" }),
        vec![first_reply, "两个版本和封面都已经放出来了。"],
    );
    let val = res?;
    let content = val["message"]["content"].as_str().unwrap_or("");
    assert!(content.contains("```sip-mcp-app"), "missing sip-mcp-app block in {content}");
    assert!(content.contains("ui://renoise/player.html"), "missing resourceUri in {content}");
    assert!(content.contains("```sip-image"), "missing sip-image block in {content}");
    assert!(content.contains("```sip-audio"), "missing sip-audio block in {content}");
    assert!(content.contains("2 个音频版本"), "expected grouped 2-track audio card in {content}");
    Ok(())
}

#[test]
fn display_question_hides_internal_prompt_in_persisted_user_message() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(crate::test_state::make_test_state(dir.path()));
    let hidden_prompt = "根据我划线、收藏、浏览阅读记录和偏好，生成一篇 600字以内的内容，给我意外的惊喜和感动。";
    let (res, seen) = run_scripted_chat(
        &state,
        &json!({
            "question": hidden_prompt,
            "displayQuestion": "每日新知",
            "providerId": "ollama",
            "streamKey": "hidden-prompt-1"
        }),
        vec!["今天的意外新知是……"],
    );
    let val = res?;
    assert!(seen[0].to_string().contains(hidden_prompt));
    let msgs = val["messages"].as_array().unwrap();
    let user_msg = msgs.iter().find(|m| m["role"] == "user").unwrap();
    assert_eq!(user_msg["content"], "每日新知");
    assert!(!user_msg["content"].as_str().unwrap().contains("600字以内"));
    Ok(())
}

#[test]
fn multi_round_tool_call_preserves_prior_stream_text_and_cancel_returns_partial() -> Result<()> {
    use subcast_core::ctx::ProgressSink;
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    seed_next_token_show(&state, true)?;

    let key = "preserve-stream-cancel-1";
    let first = state.stream_sink(Some(key));
    first.emit(subcast_core::ctx::ProgressEvent::LlmDelta {
        request_id: "r0".into(),
        delta: "我先帮你查一下最近一期。".into(),
    });
    state
        .stream_statuses
        .lock()
        .insert(key.to_string(), "正在执行工具…".to_string());
    let second = state.append_stream_sink(Some(key), Some("\n\n"));
    second.emit(subcast_core::ctx::ProgressEvent::LlmDelta {
        request_id: "r1".into(),
        delta: "找到了最新单集。".into(),
    });

    let cancelled = crate::media::cancel_ai_job(&state, Some(key), None);
    assert_eq!(cancelled["ok"], true);
    assert_eq!(
        cancelled["partialText"],
        "我先帮你查一下最近一期。\n\n找到了最新单集。"
    );

    // Also verify run_scripted_chat with prose + [SIP_TOOL] completes cleanly without losing content
    let payload = json!({
        "question": "NextToken 最新一期讲了啥",
        "providerId": "ollama",
        "streamKey": "preserve-stream-run-1",
    });
    let (res, reqs) = run_scripted_chat(
        &state,
        &payload,
        vec![
            "先帮你查一下。\n[SIP_TOOL] sip_list_episodes {\"show_query\":\"NextToken\",\"limit\":5}",
            "这期重点讨论了工程边界。",
        ],
    );
    let val = res?;
    assert_eq!(reqs.len(), 2);
    assert!(val["answer"].as_str().unwrap_or("").contains("工程边界"));
    Ok(())
}
