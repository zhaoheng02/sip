/**
 * [INPUT]: boa_engine 0.22, reqwest, base64, parking_lot, security::{check_domain_allowed, resolve_jailed_path, scrub_secrets, sha256_hex}
 * [OUTPUT]: runs sip-plugin/v2 JS plugins inside an isolated Boa context with strict loop/recursion/HTTP caps, domain allowlist, user-picked-dir path jail, scoped KV, and secret-scrubbed logs
 * [POS]: Safe execution sandbox shared by desktop SipState and standalone `sip plugin test`
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use super::schema::{PluginExecutionResult, PluginFsScope, PluginManifestV2};
use super::security::{check_domain_allowed, resolve_jailed_path, scrub_secrets, sha256_hex};
use anyhow::{anyhow, ensure, Result};
use base64::Engine as _;
use boa_engine::object::ObjectInitializer;
use boa_engine::property::Attribute;
use boa_engine::{js_string, Context, JsArgs, JsError, JsValue, NativeFunction, Source};
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Method, Url};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const MAX_LOOP_ITERATIONS: u64 = 500_000;
const MAX_RECURSION_DEPTH: usize = 128;
pub const MAX_HTTP_CALLS: usize = 16;
pub const EXTENDED_HTTP_CALLS: usize = 32;
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const MAX_LOGS: usize = 80;
const MAX_HTML_SELECT_ITEMS: usize = 500;
const MAX_XML_DEPTH: usize = 32;
const MAX_XML_NODES: usize = 5_000;

pub const STRUCTURED_ERROR_CODES: &[&str] = &[
    "NOT_CONFIGURED",
    "AUTH_EXPIRED",
    "RATE_LIMITED",
    "UPSTREAM_ERROR",
];

pub fn parse_plugin_error_code(msg: &str) -> Option<String> {
    let trimmed = msg.trim();
    // Handle messages wrapped by Boa or anyhow prefixes such as `插件执行失败：Error: NOT_CONFIGURED: ...`
    for code in STRUCTURED_ERROR_CODES {
        let needle = format!("{code}:");
        if let Some(pos) = trimmed.find(&needle) {
            let before = &trimmed[..pos];
            if before.is_empty()
                || before.ends_with(' ')
                || before.ends_with('：')
                || before.ends_with(':')
                || before.ends_with('"')
                || before.ends_with('\'')
            {
                return Some((*code).to_string());
            }
        }
    }
    None
}

fn html_select_to_json(html: &str, selector: &str) -> Value {
    let doc = dom_query::Document::from(html);
    let mut out = Vec::new();
    for node in doc.select(selector).iter().take(MAX_HTML_SELECT_ITEMS) {
        let mut attrs = serde_json::Map::new();
        if let Some(raw_node) = node.nodes().first() {
            for attr in raw_node.attrs() {
                attrs.insert(
                    attr.name.local.to_string(),
                    Value::String(attr.value.to_string()),
                );
            }
        }
        out.push(json!({
            "text": node.text().to_string(),
            "html": node.inner_html().to_string(),
            "attrs": attrs,
        }));
    }
    Value::Array(out)
}

fn xml_node_to_json(node: roxmltree::Node<'_, '_>, depth: usize, count: &mut usize) -> Option<Value> {
    if !node.is_element() || depth > MAX_XML_DEPTH || *count >= MAX_XML_NODES {
        return None;
    }
    *count += 1;
    let mut attrs = serde_json::Map::new();
    for a in node.attributes() {
        attrs.insert(a.name().to_string(), Value::String(a.value().to_string()));
    }
    let mut direct_text = String::new();
    let mut children = Vec::new();
    for child in node.children() {
        if child.is_text() {
            if let Some(t) = child.text() {
                direct_text.push_str(t);
            }
        } else if child.is_element() && *count < MAX_XML_NODES {
            if let Some(v) = xml_node_to_json(child, depth + 1, count) {
                children.push(v);
            }
        }
    }
    Some(json!({
        "tag": node.tag_name().name(),
        "attrs": attrs,
        "text": direct_text.trim(),
        "children": children,
    }))
}

fn xml_parse_to_json(xml: &str) -> Result<Value> {
    let doc = roxmltree::Document::parse(xml)
        .map_err(|e| anyhow!("XML 解析失败：{e}"))?;
    let mut count = 0usize;
    let root = xml_node_to_json(doc.root_element(), 0, &mut count)
        .ok_or_else(|| anyhow!("XML 根节点为空"))?;
    Ok(root)
}

fn hmac_sha256_hex(key: &str, data: &str) -> Result<String> {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key.as_bytes())
        .map_err(|e| anyhow!("HMAC 密钥无效：{e}"))?;
    mac.update(data.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn value_to_js(ctx: &mut Context, val: &Value) -> Result<JsValue, JsError> {
    let out_str = serde_json::to_string(val).unwrap_or_else(|_| "null".into());
    let escaped = serde_json::to_string(&out_str).unwrap_or_else(|_| "\"null\"".into());
    let parse_src = format!("JSON.parse({escaped})");
    ctx.eval(Source::from_bytes(&parse_src))
}

pub trait KvBackend: Send + Sync {
    fn get(&self, key: &str) -> Option<String>;
    fn set(&self, key: &str, value: &str);
    fn delete(&self, key: &str);
}

pub struct MemoryKv {
    map: Mutex<HashMap<String, String>>,
}

impl MemoryKv {
    pub fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
        }
    }
}

impl Default for MemoryKv {
    fn default() -> Self {
        Self::new()
    }
}

impl KvBackend for MemoryKv {
    fn get(&self, key: &str) -> Option<String> {
        self.map.lock().get(key).cloned()
    }

    fn set(&self, key: &str, value: &str) {
        self.map.lock().insert(key.to_string(), value.to_string());
    }

    fn delete(&self, key: &str) {
        self.map.lock().remove(key);
    }
}

pub struct SandboxEnv {
    pub manifest: PluginManifestV2,
    pub script: String,
    pub settings: HashMap<String, Value>,
    pub secret_values: Vec<String>,
    pub user_dir: Option<PathBuf>,
    pub rt_handle: Option<tokio::runtime::Handle>,
    pub kv: Arc<dyn KvBackend>,
    pub offline: bool,
}

fn run_blocking<F, T>(handle: Option<&tokio::runtime::Handle>, fut: F) -> Result<T>
where
    F: std::future::Future<Output = Result<T>> + Send + 'static,
    T: Send + 'static,
{
    if let Some(h) = handle {
        if tokio::runtime::Handle::try_current().is_ok() {
            let hc = h.clone();
            return std::thread::spawn(move || hc.block_on(fut))
                .join()
                .map_err(|_| anyhow!("沙箱网络线程异常退出"))?;
        }
        return h.block_on(fut);
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| anyhow!("创建临时网络运行时失败：{e}"))?;
    rt.block_on(fut)
}

fn perform_http_fetch(
    manifest: &PluginManifestV2,
    req_json: &Value,
    handle: Option<&tokio::runtime::Handle>,
    offline: bool,
) -> Result<Value> {
    ensure!(!offline, "当前为离线测试模式，已禁用外部网络请求");
    let url_raw = req_json
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("sip.http.fetch 缺少 url 参数"))?;
    let method_str = req_json
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .to_ascii_uppercase();
    let method = Method::from_bytes(method_str.as_bytes())
        .map_err(|_| anyhow!("不支持的 HTTP 方法：{method_str}"))?;

    let mut headers = HeaderMap::new();
    if let Some(obj) = req_json.get("headers").and_then(Value::as_object) {
        for (k, v) in obj {
            let val_str = v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
            if let (Ok(hk), Ok(hv)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(&val_str),
            ) {
                headers.insert(hk, hv);
            }
        }
    }
    let body_str = req_json.get("body").and_then(Value::as_str).map(str::to_string);
    let response_type = req_json
        .get("responseType")
        .and_then(Value::as_str)
        .unwrap_or("text")
        .to_ascii_lowercase();
    let perms = manifest.permissions.clone();
    let start_url = Url::parse(url_raw).map_err(|_| anyhow!("URL 格式无效：{url_raw}"))?;
    check_domain_allowed(&start_url, &perms)?;

    run_blocking(handle, async move {
        let client = crate::http_client::build_with_proxy(
            reqwest::Client::builder()
                .timeout(Duration::from_secs(20))
                .connect_timeout(Duration::from_secs(8))
                .redirect(reqwest::redirect::Policy::none()),
        )?;

        let mut current_url = start_url;
        let mut current_method = method;
        let mut current_body = body_str;

        for hop in 0..=5 {
            check_domain_allowed(&current_url, &perms)?;
            let mut req = client.request(current_method.clone(), current_url.clone());
            req = req.headers(headers.clone());
            if let Some(ref b) = current_body {
                if current_method != Method::GET && current_method != Method::HEAD {
                    req = req.body(b.clone());
                }
            }
            let resp = req.send().await.map_err(|e| anyhow!("网络请求失败：{e}"))?;
            let status = resp.status();
            if status.is_redirection() && hop < 5 {
                if let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
                    let next = current_url.join(loc).map_err(|_| anyhow!("重定向地址无效"))?;
                    check_domain_allowed(&next, &perms)?;
                    current_url = next;
                    if matches!(status.as_u16(), 301 | 302 | 303) {
                        current_method = Method::GET;
                        current_body = None;
                    }
                    continue;
                }
            }

            let mut resp_headers = serde_json::Map::new();
            for (k, v) in resp.headers() {
                if let Ok(s) = v.to_str() {
                    resp_headers.insert(k.as_str().to_string(), Value::String(s.to_string()));
                }
            }
            let bytes = resp.bytes().await.map_err(|e| anyhow!("读取响应失败：{e}"))?;
            ensure!(
                bytes.len() <= MAX_RESPONSE_BYTES,
                "响应体积超过沙箱上限（16 MB）"
            );
            if response_type == "base64" {
                let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                return Ok(json!({
                    "ok": status.is_success(),
                    "status": status.as_u16(),
                    "url": current_url.as_str(),
                    "headers": resp_headers,
                    "body": "",
                    "bodyBase64": b64,
                }));
            }
            let text = String::from_utf8_lossy(&bytes).to_string();
            return Ok(json!({
                "ok": status.is_success(),
                "status": status.as_u16(),
                "url": current_url.as_str(),
                "headers": resp_headers,
                "body": text,
            }));
        }
        Err(anyhow!("重定向次数过多"))
    })
}

fn push_log(logs: &Mutex<Vec<String>>, secrets: &[String], level: &str, msg: &str) {
    let mut guard = logs.lock();
    if guard.len() >= MAX_LOGS {
        return;
    }
    let clean = scrub_secrets(msg, secrets);
    guard.push(format!("[{level}] {clean}"));
}

pub fn execute_js_action(
    env: &SandboxEnv,
    action: &str,
    payload: &Value,
) -> Result<PluginExecutionResult> {
    execute_js_action_with_limits(env, action, payload, MAX_HTTP_CALLS)
}

pub fn execute_js_action_with_limits(
    env: &SandboxEnv,
    action: &str,
    payload: &Value,
    max_http_calls: usize,
) -> Result<PluginExecutionResult> {
    let started = Instant::now();
    let mut js = Context::default();
    js.runtime_limits_mut()
        .set_loop_iteration_limit(MAX_LOOP_ITERATIONS);
    js.runtime_limits_mut()
        .set_recursion_limit(MAX_RECURSION_DEPTH);

    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let secrets = Arc::new(env.secret_values.clone());
    let http_budget = Arc::new(AtomicUsize::new(max_http_calls));

    // ── sip.http ─────────────────────────────────────────────────────────────
    let manifest_http = env.manifest.clone();
    let rt_http = env.rt_handle.clone();
    let offline_http = env.offline;
    let secrets_http = Arc::clone(&secrets);
    let http_obj = ObjectInitializer::new(&mut js)
        .function(
            unsafe {
                NativeFunction::from_closure(move |_, args, ctx| {
                    if http_budget.fetch_sub(1, Ordering::SeqCst) == 0 {
                        http_budget.store(0, Ordering::SeqCst);
                        return Err(JsError::from_opaque(JsValue::from(js_string!(
                            "已超过单次执行 HTTP 请求次数上限"
                        ))));
                    }
                    let req_val = args.get_or_undefined(0);
                    let json_str = ctx
                        .eval(Source::from_bytes("JSON.stringify"))
                        .and_then(|f| {
                            f.as_callable()
                                .ok_or_else(|| JsError::from_opaque(JsValue::from(js_string!("stringify missing"))))?
                                .call(&JsValue::undefined(), &[req_val.clone()], ctx)
                        })?
                        .to_string(ctx)?
                        .to_std_string_escaped();
                    let req_json: Value = serde_json::from_str(&json_str).map_err(|e| {
                        JsError::from_opaque(JsValue::from(js_string!(format!(
                            "HTTP 参数无效：{e}"
                        ))))
                    })?;
                    let res = perform_http_fetch(&manifest_http, &req_json, rt_http.as_ref(), offline_http)
                        .map_err(|e| {
                            let clean = scrub_secrets(&e.to_string(), &secrets_http);
                            JsError::from_opaque(JsValue::from(js_string!(clean)))
                        })?;
                    value_to_js(ctx, &res)
                })
            },
            js_string!("fetch"),
            1,
        )
        .build();

    // ── sip.fs (strictly jailed to user-picked-dir) ──────────────────────────
    let fs_allowed = env.manifest.permissions.fs == PluginFsScope::UserPickedDir;
    let user_dir = env.user_dir.clone();

    let dir_w = user_dir.clone();
    let fs_write = unsafe {
        NativeFunction::from_closure(move |_, args, ctx| {
            if !fs_allowed {
                return Err(JsError::from_opaque(JsValue::from(js_string!(
                    "插件未声明 user-picked-dir 文件权限"
                ))));
            }
            let Some(ref root) = dir_w else {
                return Err(JsError::from_opaque(JsValue::from(js_string!(
                    "用户尚未通过系统选择器授权目录"
                ))));
            };
            let rel = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
            let content = args.get_or_undefined(1).to_string(ctx)?.to_std_string_escaped();
            let target = resolve_jailed_path(root, &rel).map_err(|e| {
                JsError::from_opaque(JsValue::from(js_string!(e.to_string())))
            })?;
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    JsError::from_opaque(JsValue::from(js_string!(format!("创建目录失败：{e}"))))
                })?;
            }
            std::fs::write(&target, content).map_err(|e| {
                JsError::from_opaque(JsValue::from(js_string!(format!("写入文件失败：{e}"))))
            })?;
            Ok(JsValue::from(true))
        })
    };

    let dir_r = user_dir.clone();
    let fs_read = unsafe {
        NativeFunction::from_closure(move |_, args, ctx| {
            if !fs_allowed {
                return Err(JsError::from_opaque(JsValue::from(js_string!(
                    "插件未声明 user-picked-dir 文件权限"
                ))));
            }
            let Some(ref root) = dir_r else {
                return Err(JsError::from_opaque(JsValue::from(js_string!(
                    "用户尚未授权目录"
                ))));
            };
            let rel = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
            let target = resolve_jailed_path(root, &rel).map_err(|e| {
                JsError::from_opaque(JsValue::from(js_string!(e.to_string())))
            })?;
            let text = std::fs::read_to_string(&target).map_err(|e| {
                JsError::from_opaque(JsValue::from(js_string!(format!("读取文件失败：{e}"))))
            })?;
            Ok(JsValue::from(js_string!(text)))
        })
    };

    let dir_e = user_dir.clone();
    let fs_exists = unsafe {
        NativeFunction::from_closure(move |_, args, ctx| {
            if !fs_allowed {
                return Ok(JsValue::from(false));
            }
            let Some(ref root) = dir_e else {
                return Ok(JsValue::from(false));
            };
            let rel = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
            match resolve_jailed_path(root, &rel) {
                Ok(p) => Ok(JsValue::from(p.exists())),
                Err(_) => Ok(JsValue::from(false)),
            }
        })
    };

    let dir_m = user_dir.clone();
    let fs_mkdir = unsafe {
        NativeFunction::from_closure(move |_, args, ctx| {
            if !fs_allowed {
                return Err(JsError::from_opaque(JsValue::from(js_string!(
                    "插件未声明 user-picked-dir 文件权限"
                ))));
            }
            let Some(ref root) = dir_m else {
                return Err(JsError::from_opaque(JsValue::from(js_string!(
                    "用户尚未授权目录"
                ))));
            };
            let rel = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
            let target = resolve_jailed_path(root, &rel).map_err(|e| {
                JsError::from_opaque(JsValue::from(js_string!(e.to_string())))
            })?;
            std::fs::create_dir_all(&target).map_err(|e| {
                JsError::from_opaque(JsValue::from(js_string!(format!("创建目录失败：{e}"))))
            })?;
            Ok(JsValue::from(true))
        })
    };

    let dir_l = user_dir;
    let fs_list = unsafe {
        NativeFunction::from_closure(move |_, args, ctx| {
            if !fs_allowed {
                return Err(JsError::from_opaque(JsValue::from(js_string!(
                    "插件未声明 user-picked-dir 文件权限"
                ))));
            }
            let Some(ref root) = dir_l else {
                return Err(JsError::from_opaque(JsValue::from(js_string!(
                    "用户尚未授权目录"
                ))));
            };
            let rel = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
            let target = resolve_jailed_path(root, &rel).map_err(|e| {
                JsError::from_opaque(JsValue::from(js_string!(e.to_string())))
            })?;
            let mut names = Vec::new();
            for entry in std::fs::read_dir(&target).map_err(|e| {
                JsError::from_opaque(JsValue::from(js_string!(format!("读取目录失败：{e}"))))
            })? {
                if let Ok(en) = entry {
                    names.push(en.file_name().to_string_lossy().to_string());
                }
            }
            let raw = serde_json::to_string(&names).unwrap_or_else(|_| "[]".into());
            ctx.eval(Source::from_bytes(&raw))
        })
    };

    let fs_obj = ObjectInitializer::new(&mut js)
        .function(fs_write, js_string!("writeText"), 2)
        .function(fs_read, js_string!("readText"), 1)
        .function(fs_exists, js_string!("exists"), 1)
        .function(fs_mkdir, js_string!("mkdir"), 1)
        .function(fs_list, js_string!("listDir"), 1)
        .build();

    // ── sip.kv ───────────────────────────────────────────────────────────────
    let kv_g = Arc::clone(&env.kv);
    let kv_s = Arc::clone(&env.kv);
    let kv_d = Arc::clone(&env.kv);
    let kv_obj = ObjectInitializer::new(&mut js)
        .function(
            unsafe {
                NativeFunction::from_closure(move |_, args, ctx| {
                    let k = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                    match kv_g.get(&k) {
                        Some(v) => Ok(JsValue::from(js_string!(v))),
                        None => Ok(JsValue::null()),
                    }
                })
            },
            js_string!("get"),
            1,
        )
        .function(
            unsafe {
                NativeFunction::from_closure(move |_, args, ctx| {
                    let k = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                    let v = args.get_or_undefined(1).to_string(ctx)?.to_std_string_escaped();
                    kv_s.set(&k, &v);
                    Ok(JsValue::undefined())
                })
            },
            js_string!("set"),
            2,
        )
        .function(
            unsafe {
                NativeFunction::from_closure(move |_, args, ctx| {
                    let k = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                    kv_d.delete(&k);
                    Ok(JsValue::undefined())
                })
            },
            js_string!("delete"),
            1,
        )
        .build();

    // ── sip.log ──────────────────────────────────────────────────────────────
    let logs_i = Arc::clone(&logs);
    let sec_i = Arc::clone(&secrets);
    let logs_w = Arc::clone(&logs);
    let sec_w = Arc::clone(&secrets);
    let logs_e = Arc::clone(&logs);
    let sec_e = Arc::clone(&secrets);
    let log_obj = ObjectInitializer::new(&mut js)
        .function(
            unsafe {
                NativeFunction::from_closure(move |_, args, ctx| {
                    let msg = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                    push_log(&logs_i, &sec_i, "INFO", &msg);
                    Ok(JsValue::undefined())
                })
            },
            js_string!("info"),
            1,
        )
        .function(
            unsafe {
                NativeFunction::from_closure(move |_, args, ctx| {
                    let msg = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                    push_log(&logs_w, &sec_w, "WARN", &msg);
                    Ok(JsValue::undefined())
                })
            },
            js_string!("warn"),
            1,
        )
        .function(
            unsafe {
                NativeFunction::from_closure(move |_, args, ctx| {
                    let msg = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                    push_log(&logs_e, &sec_e, "ERROR", &msg);
                    Ok(JsValue::undefined())
                })
            },
            js_string!("error"),
            1,
        )
        .build();

    // ── sip.utils ────────────────────────────────────────────────────────────
    let utils_obj = ObjectInitializer::new(&mut js)
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let s = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                Ok(JsValue::from(js_string!(sha256_hex(s.as_bytes()))))
            }),
            js_string!("sha256"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let s = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let encoded = base64::engine::general_purpose::STANDARD.encode(s.as_bytes());
                Ok(JsValue::from(js_string!(encoded)))
            }),
            js_string!("base64Encode"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let s = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(s.trim().as_bytes())
                    .map_err(|e| JsError::from_opaque(JsValue::from(js_string!(format!("base64 解码失败：{e}")))))?;
                Ok(JsValue::from(js_string!(String::from_utf8_lossy(&bytes).to_string())))
            }),
            js_string!("base64Decode"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let s = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let slug: String = s
                    .chars()
                    .map(|c| {
                        if c.is_alphanumeric() || c == '-' || c == '_' {
                            c.to_ascii_lowercase()
                        } else {
                            '-'
                        }
                    })
                    .collect::<String>()
                    .split('-')
                    .filter(|p| !p.is_empty())
                    .collect::<Vec<_>>()
                    .join("-");
                Ok(JsValue::from(js_string!(slug)))
            }),
            js_string!("slugify"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let key = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let data = args.get_or_undefined(1).to_string(ctx)?.to_std_string_escaped();
                let hex_sig = hmac_sha256_hex(&key, &data).map_err(|e| {
                    JsError::from_opaque(JsValue::from(js_string!(e.to_string())))
                })?;
                Ok(JsValue::from(js_string!(hex_sig)))
            }),
            js_string!("hmacSha256"),
            2,
        )
        .build();

    // ── sip.html (dom_query CSS selector helper) ─────────────────────────────
    let html_obj = ObjectInitializer::new(&mut js)
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let html = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let selector = args.get_or_undefined(1).to_string(ctx)?.to_std_string_escaped();
                let items = html_select_to_json(&html, &selector);
                value_to_js(ctx, &items)
            }),
            js_string!("select"),
            2,
        )
        .build();

    // ── sip.xml (roxmltree parser helper) ────────────────────────────────────
    let xml_obj = ObjectInitializer::new(&mut js)
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let xml = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let parsed = xml_parse_to_json(&xml).map_err(|e| {
                    JsError::from_opaque(JsValue::from(js_string!(e.to_string())))
                })?;
                value_to_js(ctx, &parsed)
            }),
            js_string!("parse"),
            1,
        )
        .build();

    let sip_obj = ObjectInitializer::new(&mut js)
        .property(js_string!("http"), http_obj, Attribute::READONLY)
        .property(js_string!("fs"), fs_obj, Attribute::READONLY)
        .property(js_string!("kv"), kv_obj, Attribute::READONLY)
        .property(js_string!("log"), log_obj, Attribute::READONLY)
        .property(js_string!("utils"), utils_obj, Attribute::READONLY)
        .property(js_string!("html"), html_obj, Attribute::READONLY)
        .property(js_string!("xml"), xml_obj, Attribute::READONLY)
        .build();
    js.register_global_property(js_string!("sip"), sip_obj, Attribute::READONLY)
        .map_err(|e| anyhow!("初始化 sip 沙箱对象失败：{e}"))?;

    // Minimal CommonJS shim so `module.exports = {...}` and `globalThis.plugin = {...}` both work.
    js.eval(Source::from_bytes(
        "var module = { exports: {} }; var exports = module.exports;",
    ))
    .map_err(|e| anyhow!("初始化脚本上下文失败：{e}"))?;

    js.eval(Source::from_bytes(env.script.as_bytes())).map_err(|e| {
        let clean = scrub_secrets(&e.to_string(), &env.secret_values);
        anyhow!("插件脚本加载失败：{clean}")
    })?;

    let ctx_json = json!({
        "pluginId": env.manifest.id,
        "version": env.manifest.version,
        "protocolVersion": "2.2",
        "settings": env.settings,
        "userDir": env.user_dir.as_ref().map(|p| p.to_string_lossy().to_string()),
    });
    let ctx_lit = serde_json::to_string(&ctx_json)?;
    let payload_lit = serde_json::to_string(payload)?;
    let action_lit = serde_json::to_string(action)?;

    let invoke_src = format!(
        r#"(function() {{
            var target = (globalThis.plugin && typeof globalThis.plugin === "object")
                ? globalThis.plugin
                : (module && module.exports ? module.exports : null);
            if (!target || typeof target[{action_lit}] !== "function") {{
                throw new Error("插件未导出方法：" + {action_lit});
            }}
            var out = target[{action_lit}]({ctx_lit}, {payload_lit});
            return JSON.stringify(out === undefined ? null : out);
        }})()"#
    );

    let result_val = js.eval(Source::from_bytes(invoke_src.as_bytes())).map_err(|e| {
        let clean = scrub_secrets(&e.to_string(), &env.secret_values);
        anyhow!("插件执行失败：{clean}")
    })?;

    let result_str = result_val
        .to_string(&mut js)
        .map_err(|e| anyhow!("读取插件返回值失败：{e}"))?
        .to_std_string_escaped();
    let data: Value = serde_json::from_str(&result_str).unwrap_or(Value::String(result_str));
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let captured_logs = logs.lock().clone();
    Ok(PluginExecutionResult {
        ok: true,
        data,
        logs: captured_logs,
        elapsed_ms,
    })
}
