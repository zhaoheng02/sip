/**
 * [INPUT]: icons.json 限定内置图标名。regex, reqwest::Url, sha2, subcast_core::hlsproxy::is_safe_public_host, std::path
 * [OUTPUT]: enforces manifest validation, static JS audit, pinned URL checks, domain allowlists, SSRF guard, path-jail against symlink escapes, SHA-256 hashing, and secret scrubbing
 * [POS]: Security & liability enforcement layer for sip-plugin/v2
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use super::schema::{
    PluginFsScope, PluginManifestV2, PluginPermissions, PluginRuntime, PluginValidationReport,
    PLUGIN_SCHEMA_VERSION,
};
use anyhow::{anyhow, ensure, Result};
use regex::Regex;
use reqwest::Url;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use subcast_core::hlsproxy::is_safe_public_host;

pub const MAX_MANIFEST_BYTES: usize = 256 * 1024;
pub const MAX_SCRIPT_BYTES: usize = 512 * 1024;
pub const ALLOWED_HOOK_EVENTS: &[&str] = &[
    "onArticleIngest",
    "onHighlightCreated",
    "onArticleRead",
    "onBookImported",
];

fn id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9_-]{1,47}$").expect("valid id regex"))
}

fn unpinned_ref_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)/(refs/heads/)?(main|master|head)/").expect("valid ref regex"))
}

fn banned_js_patterns() -> &'static [(&'static str, Regex)] {
    static PATS: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            ("eval()", Regex::new(r"\beval\s*\(").unwrap()),
            ("new Function", Regex::new(r"\bnew\s+Function\b").unwrap()),
            ("dynamic import()", Regex::new(r"\bimport\s*\(").unwrap()),
            ("require()", Regex::new(r"\brequire\s*\(").unwrap()),
            ("process.*", Regex::new(r"\bprocess\.").unwrap()),
            ("child_process", Regex::new(r"\bchild_process\b").unwrap()),
        ]
    })
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn compute_bundle_sha256(manifest_json: &str, script_js: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(manifest_json.as_bytes());
    if let Some(script) = script_js {
        hasher.update(b"\n---\n");
        hasher.update(script.as_bytes());
    }
    hex::encode(hasher.finalize())
}

pub fn validate_remote_url_pinned(raw: &str, label: &str) -> Result<()> {
    let trimmed = raw.trim();
    let url = Url::parse(trimmed).map_err(|_| anyhow!("{label} 不是有效的 URL"))?;
    ensure!(url.scheme() == "https", "{label} 必须使用 HTTPS 协议");
    ensure!(
        !unpinned_ref_regex().is_match(url.path()),
        "{label} 不能指向浮动分支（main/master/HEAD），请使用固定 Tag 或 Commit"
    );
    Ok(())
}

pub fn validate_manifest(
    manifest: &PluginManifestV2,
    manifest_raw: &str,
    script_js: Option<&str>,
) -> PluginValidationReport {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();

    if manifest.schema_version != PLUGIN_SCHEMA_VERSION {
        errors.push(format!(
            "schemaVersion 必须为 {PLUGIN_SCHEMA_VERSION}，当前为 {}",
            manifest.schema_version
        ));
    }
    if !id_regex().is_match(manifest.id.trim()) {
        errors.push("id 格式无效：仅允许小写字母、数字、-、_，长度 2–48 位".to_string());
    }
    if let Some(icon) = &manifest.icon {
        let names: Vec<&str> = serde_json::from_str(include_str!("../../../../plugins-marketplace/icons.json"))
            .expect("内置插件图标目录必须是字符串数组");
        let (name, style) = icon.split_once('@').map_or((icon.as_str(), None), |(n, s)| (n, Some(s)));
        let styles: serde_json::Value = serde_json::from_str(include_str!("../../../../plugins-marketplace/icon-styles.json"))
            .expect("内置图标风格必须是 JSON 对象");
        if !names.contains(&name)
            || style.is_some_and(|key| !name.starts_with("lucide:") || styles.get(key).is_none())
        {
            errors.push("icon 请从 sip plugin skill 的内置图标中选择，不能使用图片地址或路径".into());
        }
    }
    if manifest.name.trim().is_empty() {
        errors.push("name 不能为空".to_string());
    }
    if manifest.version.trim().is_empty() {
        errors.push("version 不能为空".to_string());
    }
    if manifest.author.trim().is_empty() {
        warnings.push("建议填写 author 以便溯源插件维护者".to_string());
    }
    if manifest.capabilities.is_empty() {
        errors.push(
            "capabilities 至少需要声明一项能力（exporter/catalog/feed/importer/sync/comic/translator/assistant_tool/hook）"
                .to_string(),
        );
    }

    if let Some(ref funding) = manifest.funding_url {
        let trimmed = funding.trim();
        if !trimmed.is_empty() {
            match Url::parse(trimmed) {
                Ok(u) if u.scheme() == "https" => {}
                Ok(_) => errors.push("fundingUrl 必须使用 HTTPS 协议".to_string()),
                Err(_) => errors.push("fundingUrl 不是有效的 URL".to_string()),
            }
        }
    }

    for ev in &manifest.hook_events {
        let trimmed = ev.trim();
        if !ALLOWED_HOOK_EVENTS.contains(&trimmed) {
            errors.push(format!(
                "不支持的 hookEvent：`{trimmed}`（允许值：{}）",
                ALLOWED_HOOK_EVENTS.join(", ")
            ));
        }
    }

    let mut seen_keys = HashSet::new();
    for field in &manifest.settings_schema {
        let key = field.key.trim();
        if key.is_empty() {
            errors.push("settingsSchema 中存在空 key".to_string());
            continue;
        }
        if !seen_keys.insert(key.to_string()) {
            errors.push(format!("settingsSchema 存在重复 key：{key}"));
        }
        if field.label.trim().is_empty() {
            errors.push(format!("settingsSchema.{key} 缺少 label"));
        }
    }

    let script_bytes = script_js.map(|s| s.len()).unwrap_or(0);
    if manifest.runtime == PluginRuntime::JsSandbox {
        match script_js {
            None => errors.push("js-sandbox 插件缺少入口脚本".to_string()),
            Some(code) => {
                if code.trim().is_empty() {
                    errors.push("入口脚本内容为空".to_string());
                }
                if code.len() > MAX_SCRIPT_BYTES {
                    errors.push(format!(
                        "入口脚本过大（{} 字节，上限 {} 字节）",
                        code.len(),
                        MAX_SCRIPT_BYTES
                    ));
                }
                for (name, re) in banned_js_patterns() {
                    if re.is_match(code) {
                        errors.push(format!("安全扫描拦截：检测到禁用 API `{name}`"));
                    }
                }
            }
        }
    }

    if manifest.entry.contains("..")
        || manifest.entry.contains('/')
        || manifest.entry.contains('\\')
    {
        errors.push("entry 文件名不允许包含路径分隔符或 ..".to_string());
    }

    if manifest.permissions.domains.iter().any(|d| d.trim() == "*") {
        warnings.push("插件声明了任意公网域名访问（*），安装前请确认来源可信".to_string());
    }
    if manifest.permissions.local_network {
        warnings.push("插件声明了局域网访问权限（用于连接自建 NAS/书库服务）".to_string());
    }
    if manifest.permissions.fs == PluginFsScope::UserPickedDir {
        warnings.push("插件申请写入你通过系统选择器亲选的单个本地目录".to_string());
    }

    let sha256 = compute_bundle_sha256(manifest_raw, script_js);
    PluginValidationReport {
        valid: errors.is_empty(),
        errors,
        warnings,
        sha256,
        manifest: Some(manifest.clone()),
        script_bytes,
    }
}

pub fn check_domain_allowed(url: &Url, perms: &PluginPermissions) -> Result<()> {
    ensure!(
        matches!(url.scheme(), "http" | "https"),
        "仅允许 http/https 请求"
    );
    let host = url
        .host_str()
        .ok_or_else(|| anyhow!("请求 URL 缺少主机名"))?
        .to_ascii_lowercase();

    if perms.domains.is_empty() {
        return Err(anyhow!("该插件未声明任何网络访问权限（domains 为空）"));
    }

    let allowed_domain = perms.domains.iter().any(|raw| {
        let pat = raw.trim().to_ascii_lowercase();
        if pat == "*" {
            return true;
        }
        if let Some(suffix) = pat.strip_prefix("*.") {
            return host == suffix || host.ends_with(&format!(".{suffix}"));
        }
        host == pat
    });
    ensure!(
        allowed_domain,
        "域名 `{host}` 不在插件声明的权限白名单内"
    );

    if !perms.local_network {
        ensure!(
            is_safe_public_host(&host),
            "插件未声明 localNetwork 权限，已拦截内网或回环地址：{host}"
        );
    }
    Ok(())
}

/// Strictly jails a relative path inside `root`, rejecting traversal and symlink escapes.
pub fn resolve_jailed_path(root: &Path, rel: &str) -> Result<PathBuf> {
    let trimmed = rel.trim();
    ensure!(!trimmed.contains('\0'), "路径包含非法空字节");
    let rel_path = Path::new(trimmed);
    ensure!(!rel_path.is_absolute(), "插件仅允许使用相对路径");

    let mut clean = PathBuf::new();
    for comp in rel_path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(part) => clean.push(part),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(anyhow!("禁止越界路径访问：{rel}"));
            }
        }
    }

    let root_canon = std::fs::canonicalize(root)
        .map_err(|e| anyhow!("无法解析授权目录：{e}"))?;
    let target = root_canon.join(&clean);

    // Canonicalize the deepest existing ancestor to catch symlink escapes even for new files.
    let mut probe = target.as_path();
    let mut missing_parts = Vec::new();
    while !probe.exists() {
        if let Some(name) = probe.file_name() {
            missing_parts.push(name.to_os_string());
        }
        match probe.parent() {
            Some(parent) => probe = parent,
            None => break,
        }
    }
    let existing_canon = std::fs::canonicalize(probe)
        .map_err(|e| anyhow!("目标路径解析失败：{e}"))?;
    ensure!(
        existing_canon.starts_with(&root_canon),
        "检测到符号链接逃逸，已阻止访问授权目录之外的路径"
    );

    let mut rebuilt = existing_canon;
    for part in missing_parts.into_iter().rev() {
        rebuilt.push(part);
    }
    ensure!(
        rebuilt.starts_with(&root_canon),
        "目标路径超出用户授权目录"
    );
    Ok(rebuilt)
}

pub fn scrub_secrets(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for s in secrets {
        let needle = s.trim();
        if needle.len() >= 4 && out.contains(needle) {
            out = out.replace(needle, "***");
        }
    }
    out
}
