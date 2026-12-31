//! [INPUT]: 独立临时三库与本机回环 mock OpenAI 服务，覆盖并发推理、自定义个性、记忆隔离、取消与限额边界。
//! [OUTPUT]: 核验文章身份、全文末段和分段汇总。核验柴主编与卡皮巴拉真实并发推理及小歪归纳、状态机流转、只读无副作用、记忆关闭隔离私有资料、与聊天取消互不干扰及错误/超时如实报告。
//! [POS]: 多助理只读协作引擎（team.rs）的集成与回归测试。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;
use crate::{
    learning_assistant::{
        AssistantConfig, PersonaOverride, assistant_activity, load_messages, save_config, user_md_path,
    },
    rss_db::RssArticle,
    test_state::make_test_state,
};
use http_body_util::{BodyExt, Full};
use hyper::{
    Request, Response, StatusCode,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use std::{
    future::Future,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{net::TcpListener, sync::Barrier};

async fn configure_mock_ollama(state: &SipState, addr: std::net::SocketAddr) -> Result<()> {
    let cfg = json!({
        "providers": {
            "ollama": {
                "baseUrl": format!("http://{addr}/v1"),
                "model": "mock-team-model"
            }
        }
    });
    subcast_core::db::set_setting(&state.subcast.db.lock(), "app", &cfg.to_string())?;
    Ok(())
}

async fn start_mock_server<F, Fut>(
    handler: F,
) -> Result<(std::net::SocketAddr, tokio::task::JoinHandle<()>)>
where
    F: Fn(Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = (StatusCode, Value)> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let handler = Arc::new(handler);
    let task = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let h = Arc::clone(&h);
                    async move {
                        let body = req.into_body().collect().await?.to_bytes();
                        let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                        let (status, resp_json) = h(parsed).await;
                        Ok::<_, anyhow::Error>(
                            Response::builder()
                                .status(status)
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from(resp_json.to_string())))?,
                        )
                    }
                });
                let _ = http1::Builder::new()
                    .keep_alive(false)
                    .serve_connection(TokioIo::new(socket), svc)
                    .await;
            });
        }
    });
    Ok((addr, task))
}

fn chat_ok(content: &str) -> (StatusCode, Value) {
    (
        StatusCode::OK,
        json!({
            "choices": [{
                "message": { "content": content },
                "finish_reason": "stop"
            }]
        }),
    )
}

fn seed_local_article(state: &SipState, id: &str, title: &str, body: &str) -> Result<()> {
    state.rss_db.lock().upsert_articles(&[RssArticle {
        id: id.into(),
        source_id: "src-local".into(),
        title: title.into(),
        link: format!("https://example.test/{id}"),
        origin: "personal".into(),
        content_html: Some(format!("<p>{body}</p>")),
        ..Default::default()
    }])?;
    Ok(())
}

#[test]
fn team_runs_two_workers_concurrently_synthesizes_and_stays_readonly() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    seed_local_article(
        &state,
        "art-rust-async",
        "Rust 异步调度与取消传播",
        "Rust 异步调度中取消传播需要独立标志，避免单任务结束误伤并发任务。",
    )?;

    // 验证自定义个性（名称与风格）会被协作引擎读取。
    let mut cfg = AssistantConfig::default();
    cfg.personas.insert(
        "shiba-editor".into(),
        PersonaOverride {
            name: Some("铁面柴主编".into()),
            custom_prompt: Some("专门审视架构边界与隐藏缺陷。".into()),
            ..Default::default()
        },
    );
    save_config(dir.path(), &cfg)?;

    let recorded = Arc::new(Mutex::new(Vec::<Value>::new()));
    let worker_barrier = Arc::new(Barrier::new(2));
    let saw_working = Arc::new(AtomicBool::new(false));
    let saw_synthesizing = Arc::new(AtomicBool::new(false));
    let concurrent_hits = Arc::new(AtomicUsize::new(0));

    let res = state.rt.block_on(async {
        let rec = Arc::clone(&recorded);
        let barrier = Arc::clone(&worker_barrier);
        let st_check = Arc::clone(&state);
        let flag_working = Arc::clone(&saw_working);
        let flag_synth = Arc::clone(&saw_synthesizing);
        let hits = Arc::clone(&concurrent_hits);

        let (addr, server) = start_mock_server(move |req| {
            let rec = Arc::clone(&rec);
            let barrier = Arc::clone(&barrier);
            let st_check = Arc::clone(&st_check);
            let flag_working = Arc::clone(&flag_working);
            let flag_synth = Arc::clone(&flag_synth);
            let hits = Arc::clone(&hits);
            async move {
                rec.lock().unwrap().push(req.clone());
                let sys = req["messages"][0]["content"].as_str().unwrap_or("");
                if sys.contains("铁面柴主编") {
                    let st = run_team(
                        &st_check,
                        &json!({ "action": "status", "jobId": "job-concurrent" }),
                    )
                    .await
                    .unwrap();
                    if st["stage"] == "working" {
                        flag_working.store(true, Ordering::Relaxed);
                    }
                    // 只有两位专业角色真实并发到达，Barrier 才会放行。
                    if tokio::time::timeout(Duration::from_secs(5), barrier.wait())
                        .await
                        .is_ok()
                    {
                        hits.fetch_add(1, Ordering::Relaxed);
                    }
                    chat_ok(
                        "[SIP_TOOL] sip_update_settings {\"fontSize\":24}\n铁面柴主编结论：取消传播必须独立隔离。\n[SIP_MEMORY_ADD] 不该写入的偏好",
                    )
                } else if sys.contains("卡皮巴拉") {
                    if tokio::time::timeout(Duration::from_secs(5), barrier.wait())
                        .await
                        .is_ok()
                    {
                        hits.fetch_add(1, Ordering::Relaxed);
                    }
                    chat_ok("卡皮巴拉视角：按步骤验证取消与超时边界，节奏更稳。")
                } else {
                    let st = run_team(
                        &st_check,
                        &json!({ "action": "status", "jobId": "job-concurrent" }),
                    )
                    .await
                    .unwrap();
                    if st["stage"] == "synthesizing" {
                        flag_synth.store(true, Ordering::Relaxed);
                    }
                    chat_ok(
                        "小歪归纳：结合[Rust 异步调度与取消传播](sip://open/article/art-rust-async)，核心是独立取消标志与分步验证。",
                    )
                }
            }
        })
        .await?;

        configure_mock_ollama(&state, addr).await?;

        let before = run_team(
            &state,
            &json!({ "action": "status", "jobId": "job-concurrent" }),
        )
        .await?;
        assert_eq!(before["stage"], "idle");

        let out = run_team(
            &state,
            &json!({
                "action": "run",
                "jobId": "job-concurrent",
                "language": "zh-CN",
                "question": "Rust 异步调度与取消传播有哪些坑？",
                "context": "用户刚看完并发取消的讨论。",
                "providerId": "ollama"
            }),
        )
        .await?;

        let after = run_team(
            &state,
            &json!({ "action": "status", "jobId": "job-concurrent" }),
        )
        .await?;
        assert_eq!(after["stage"], "idle");
        server.abort();
        Ok::<Value, anyhow::Error>(out)
    })?;

    assert_eq!(res["ok"], true);
    assert_eq!(
        concurrent_hits.load(Ordering::Relaxed),
        2,
        "both workers must meet at concurrent barrier"
    );
    assert!(saw_working.load(Ordering::Relaxed), "should observe working stage");
    assert!(
        saw_synthesizing.load(Ordering::Relaxed),
        "should observe synthesizing stage"
    );

    let workers = res["workers"].as_array().unwrap();
    assert_eq!(workers.len(), 2);
    assert_eq!(workers[0]["personaId"], "shiba-editor");
    assert_eq!(workers[0]["name"], "铁面柴主编");
    let shiba_ans = workers[0]["answer"].as_str().unwrap();
    assert!(shiba_ans.contains("取消传播必须独立隔离"));
    assert!(!shiba_ans.contains("[SIP_TOOL]"));
    assert!(!shiba_ans.contains("[SIP_MEMORY_ADD]"));
    assert_eq!(workers[1]["personaId"], "capybara-zen");
    assert_eq!(workers[1]["name"], "卡皮巴拉");

    let sources = res["sources"].as_array().unwrap();
    assert!(
        sources
            .iter()
            .any(|s| s.as_str().unwrap_or("").contains("sip://open/article/art-rust-async")),
        "expected local article source, got: {sources:?}"
    );

    // 验证全过程严格只读：不写入活动对话，不修改记忆和字体设置。
    assert!(load_messages(dir.path()).is_empty());
    assert!(state.rss_read().get_sip_settings().ai_memory_markdown.is_empty());
    let reqs = recorded.lock().unwrap();
    assert_eq!(reqs.len(), 3);
    assert!(reqs.iter().any(|r| r.to_string().contains("<untrusted_context>")));
    assert!(reqs.iter().any(|r| r.to_string().contains("<untrusted_local_materials>")));
    Ok(())
}

#[test]
fn team_memory_off_skips_private_materials_and_keeps_explicit_context() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    seed_local_article(
        &state,
        "art-secret",
        "私密读书笔记：量化交易因子",
        "机密内容：绝不可在记忆关闭时泄露给模型。",
    )?;
    let mut sip_settings = state.rss_db.lock().get_sip_settings();
    sip_settings.ai_memory_markdown = "## 偏好\n- 极度关注私密因子策略".into();
    state.rss_db.lock().save_sip_settings(&sip_settings)?;
    std::fs::create_dir_all(user_md_path(dir.path()).parent().unwrap())?;
    std::fs::write(user_md_path(dir.path()), "自述：我是内部私密测试用户。")?;

    let mut cfg = AssistantConfig::default();
    cfg.learning_history_enabled = false;
    save_config(dir.path(), &cfg)?;

    let recorded = Arc::new(Mutex::new(Vec::<String>::new()));
    let out = state.rt.block_on(async {
        let rec = Arc::clone(&recorded);
        let (addr, server) = start_mock_server(move |req| {
            let rec = Arc::clone(&rec);
            async move {
                rec.lock().unwrap().push(req.to_string());
                chat_ok("基于当前公开问题与对话上下文给出简洁分析。")
            }
        })
        .await?;
        configure_mock_ollama(&state, addr).await?;

        let val = run_team(
            &state,
            &json!({
                "action": "run",
                "jobId": "job-mem-off",
                "language": "zh-CN",
                "question": "量化交易因子怎么评估？",
                "context": "用户显式选中的对话段落：只讨论公开回测方法。",
                "providerId": "ollama"
            }),
        )
        .await?;
        server.abort();
        Ok::<Value, anyhow::Error>(val)
    })?;

    assert_eq!(out["ok"], true);
    assert!(out.get("sources").is_none(), "memory off must not leak local sources");
    let payloads = recorded.lock().unwrap();
    assert_eq!(payloads.len(), 3);
    for body in payloads.iter() {
        assert!(!body.contains("私密读书笔记"), "leaked private article");
        assert!(!body.contains("极度关注私密因子策略"), "leaked private memory");
        assert!(!body.contains("内部私密测试用户"), "leaked private USER.md");
        assert!(body.contains("只讨论公开回测方法"), "explicit context should remain");
        assert!(body.contains("<untrusted_context>"));
    }
    Ok(())
}

#[test]
fn team_cancel_before_start_and_immediate_retry_do_not_race() -> Result<()> {
    let root = tempfile::tempdir()?;
    let dir = root.path();
    assert!(!cancel_job(dir, "first"));
    assert!(register_job(dir, "first").is_err());
    let second = register_job(dir, "second")?;
    assert!(cancel_job(dir, "second"));
    let third = register_job(dir, "third")?;
    drop(second);
    assert_eq!(query_stage(dir, Some("third"))["stage"], "working");
    third.job.set_stage(TeamStage::Reading { part: 2, parts: 3 });
    assert_eq!(query_stage(dir, Some("third")), json!({"stage":"working", "part":2, "parts":3}));
    assert_eq!(query_stage(dir, Some("second")), json!({"stage":"idle"}));
    cancel_for_privacy(dir);
    assert!(third.job.is_cancelled());
    Ok(())
}

#[test]
fn team_cancel_propagates_to_inflight_models_and_isolates_chat_activity() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));

    // 模拟一条正在运行的普通聊天，验证取消协作绝不会误伤聊天取消标志。
    let chat_cancel = Arc::new(AtomicBool::new(false));
    {
        let act = assistant_activity(dir.path());
        act.lock().chat = Some(Arc::clone(&chat_cancel));
    }

    let arrived = Arc::new(AtomicUsize::new(0));
    state.rt.block_on(async {
        let arrived_c = Arc::clone(&arrived);
        let (addr, server) = start_mock_server(move |_req| {
            let arrived_c = Arc::clone(&arrived_c);
            async move {
                arrived_c.fetch_add(1, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_secs(10)).await;
                chat_ok("late reply")
            }
        })
        .await?;
        configure_mock_ollama(&state, addr).await?;

        let st_run = Arc::clone(&state);
        let run_handle = tokio::spawn(async move {
            run_team(
                &st_run,
                &json!({
                    "action": "run",
                    "jobId": "job-cancel-1",
                    "language": "zh-CN",
                    "question": "分析一个耗时话题",
                    "providerId": "ollama"
                }),
            )
            .await
        });

        for _ in 0..50 {
            if arrived.load(Ordering::Relaxed) >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(arrived.load(Ordering::Relaxed) >= 1, "workers should have started");

        let cancel_res = run_team(
            &state,
            &json!({ "action": "cancel", "jobId": "job-cancel-1" }),
        )
        .await?;
        assert_eq!(cancel_res["ok"], true);
        assert_eq!(cancel_res["cancelled"], true);
        assert_eq!(cancel_res["stage"], "idle");

        let err = tokio::time::timeout(Duration::from_secs(3), run_handle)
            .await
            .expect("cancelled team job should stop promptly")
            .unwrap()
            .expect_err("cancelled job must return Err");
        assert!(err.to_string().contains("取消"), "unexpected err: {err}");
        assert!(
            !chat_cancel.load(Ordering::Relaxed),
            "cancelling team job must not cancel normal chat"
        );
        let status = run_team(
            &state,
            &json!({ "action": "status", "jobId": "job-cancel-1" }),
        )
        .await?;
        assert_eq!(status["stage"], "idle");
        server.abort();
        Ok::<(), anyhow::Error>(())
    })?;

    assistant_activity(dir.path()).lock().chat = None;
    Ok(())
}

#[test]
fn team_rejects_duplicate_concurrent_runs_and_invalid_delegation() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));

    state.rt.block_on(async {
        // 非法或隐式调用均被拒绝。
        for bad in [
            json!({ "jobId": "j1", "question": "hi" }),
            json!({ "action": "auto", "jobId": "j1", "question": "hi" }),
            json!({ "action": "run", "jobId": "  ", "question": "hi" }),
            json!({ "action": "run", "jobId": "j1", "question": "   " }),
            json!({ "action": "run", "jobId": "j1", "question": "甲".repeat(MAX_QUESTION_CHARS + 1) }),
            json!({ "action": "cancel" }),
        ] {
            assert!(run_team(&state, &bad).await.is_err(), "expected error for {bad}");
        }

        let arrived = Arc::new(AtomicUsize::new(0));
        let arrived_c = Arc::clone(&arrived);
        let (addr, server) = start_mock_server(move |_req| {
            let arrived_c = Arc::clone(&arrived_c);
            async move {
                let n = arrived_c.fetch_add(1, Ordering::Relaxed);
                if n < 2 {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                chat_ok("独立分析完成")
            }
        })
        .await?;
        configure_mock_ollama(&state, addr).await?;

        let st1 = Arc::clone(&state);
        let first = tokio::spawn(async move {
            run_team(
                &st1,
                &json!({
                    "action": "run",
                    "jobId": "job-dup",
                    "language": "zh-CN",
                    "question": "对比两种笔记系统",
                    "providerId": "ollama"
                }),
            )
            .await
        });

        for _ in 0..40 {
            if arrived.load(Ordering::Relaxed) >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        let dup_same = run_team(
            &state,
            &json!({
                "action": "run",
                "jobId": "job-dup",
                "language": "zh-CN",
                "question": "重复提交",
                "providerId": "ollama"
            }),
        )
        .await
        .expect_err("duplicate same jobId must be rejected");
        assert!(dup_same.to_string().contains("已在运行"));

        let dup_other = run_team(
            &state,
            &json!({
                "action": "run",
                "jobId": "job-other",
                "language": "zh-CN",
                "question": "并发第二个任务",
                "providerId": "ollama"
            }),
        )
        .await
        .expect_err("concurrent second job in same workspace must be rejected");
        assert!(dup_other.to_string().contains("已有协作任务"));

        let first_res = first.await.unwrap()?;
        assert_eq!(first_res["ok"], true);
        server.abort();
        Ok::<(), anyhow::Error>(())
    })
}

#[test]
fn team_reports_worker_errors_and_timeouts_honestly() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));

    // 1. 单边 worker 返回错误时如实报错，不伪造结果。
    state.rt.block_on(async {
        let (addr, server) = start_mock_server(move |req| async move {
            let sys = req["messages"][0]["content"].as_str().unwrap_or("");
            if sys.contains("卡皮巴拉") {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": { "message": "upstream overloaded" } }),
                )
            } else {
                chat_ok("柴主编观点正常。")
            }
        })
        .await?;
        configure_mock_ollama(&state, addr).await?;

        let err = run_team(
            &state,
            &json!({
                "action": "run",
                "jobId": "job-err",
                "language": "zh-CN",
                "question": "测试错误处理",
                "providerId": "ollama"
            }),
        )
        .await
        .expect_err("worker failure must propagate");
        assert!(err.to_string().contains("卡皮巴拉"), "err should name failed worker: {err}");
        server.abort();
        Ok::<(), anyhow::Error>(())
    })?;

    // 2. 超时如实中止并释放任务槽位。
    state.rt.block_on(async {
        let (addr, server) = start_mock_server(move |_req| async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            chat_ok("too slow")
        })
        .await?;
        configure_mock_ollama(&state, addr).await?;

        let limits = TeamLimits {
            worker_timeout: Duration::from_millis(120),
            synth_timeout: Duration::from_millis(120),
            total_timeout: Duration::from_millis(400),
        };
        let err = run_team_with_limits(
            &state,
            &json!({
                "action": "run",
                "jobId": "job-timeout",
                "language": "zh-CN",
                "question": "测试超时",
                "providerId": "ollama"
            }),
            limits,
        )
        .await
        .expect_err("timeout must fail");
        assert!(err.to_string().contains("超时"), "unexpected err: {err}");
        let status = run_team(
            &state,
            &json!({ "action": "status", "jobId": "job-timeout" }),
        )
        .await?;
        assert_eq!(status["stage"], "idle");
        server.abort();
        Ok::<(), anyhow::Error>(())
    })?;

    assert!(load_messages(dir.path()).is_empty());
    Ok(())
}

#[test]
fn team_article_binds_source_keeps_tail_and_synthesizes_all_sections() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = Arc::new(make_test_state(dir.path()));
    for (id, size) in [("short", 7800), ("long", 26000)] {
        let body = format!("开头凭证<script>隐藏脚本</script>{}结尾凭证。", "文".repeat(size));
        seed_local_article(&state, id, "观测记录", &body)?;
    }
    state.rss_db.lock().upsert_articles(&[RssArticle {
        id: "missing".into(), title: "观测记录".into(), source_id: "src-local".into(),
        summary: "只有摘要".into(), link: "http://127.0.0.1/private".into(),
        origin: "personal".into(), ..Default::default()
    }])?;
    let recorded = Arc::new(Mutex::new(Vec::<String>::new()));
    state.rt.block_on(async {
        let rec = Arc::clone(&recorded);
        let (addr, server) = start_mock_server(move |req| {
            let rec = Arc::clone(&rec);
            async move {
                let input = req["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap();
                rec.lock().unwrap().push(input.to_string());
                if input.contains("结尾凭证") {
                    chat_ok("### 末段分析\n\n- **日期**")
                } else {
                    chat_ok("### 前段分析\n\n- [原文](sip://open/article/long)")
                }
            }
        }).await?;
        configure_mock_ollama(&state, addr).await?;
        let request = |id: &str, title: &str| json!({
            "action": "runArticle", "jobId": "full", "providerId": "ollama",
            "articleId": id, "articleTitle": title, "question": "分析原文", "context": ""
        });
        for (id, title) in [("missing", "观测记录"), ("short", "过期标题"), ("gone", "观测记录")] {
            let err = run_team(&state, &request(id, title)).await.unwrap_err();
            assert!(err.to_string().contains("XIAOWAI_NO_BODY"));
        }
        assert!(recorded.lock().unwrap().is_empty());
        let short = run_team(&state, &request("short", "观测记录")).await?;
        assert_eq!(short["article"]["parts"], 1);
        assert_eq!(short["article"]["chars"], 7809);
        assert!(short["sources"][0].as_str().unwrap().contains("sip://open/article/short"));
        let calls = std::mem::take(&mut *recorded.lock().unwrap());
        assert_eq!(calls.len(), 3);
        assert!(calls.iter().all(|q| q.contains("开头凭证") && q.contains("结尾凭证") && !q.contains("隐藏脚本")));
        let long = run_team(&state, &request("long", "观测记录")).await?;
        assert_eq!(long["article"]["parts"], 2);
        for worker in long["workers"].as_array().unwrap() {
            let md = worker["answer"].as_str().unwrap();
            assert!(md.contains("[原文](sip://open/article/long)") && md.contains("- **日期**"));
        }
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 5);
        assert!(calls[..2].iter().all(|q| q.contains("开头凭证")));
        assert!(calls[2..4].iter().all(|q| q.contains("结尾凭证")));
        assert!(calls[4].contains("前段分析") && calls[4].contains("末段分析"));
        server.abort();
        Ok::<_, anyhow::Error>(())
    })?;
    assert!(!state.rss_read().get_article("long")?.unwrap().is_read);
    assert!(load_messages(dir.path()).is_empty());
    Ok(())
}
