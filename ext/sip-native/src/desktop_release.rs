/**
 * [INPUT]: 检查当前程序目录和资料路径。通过 http_client 获取 Sip 最近一次正式发布及其文件清单。
 * [OUTPUT]: can_replace_windows 与 diagnose_windows_replace 检查独立可写程序目录（允许 NeuTTS 运行库、NSH 更新残留、常见安装器卸载文件与系统缩略图元文件，兼容未建档资料目录与大小写不敏感路径）。latest_windows 返回有完整安装包的正式版本号和文件大小。
 * [POS]: 只读检查。NSH 负责验签、下载和替换。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

// NSH 替换程序目录下的所有条目。拒绝混放资料、目录链接和解压到公共目录的副本。
pub(crate) fn can_replace_windows(state: &crate::state::SipState) -> bool {
    cfg!(windows) && diagnose_windows_replace(state).is_ok()
}

pub(crate) fn diagnose_windows_replace(
    state: &crate::state::SipState,
) -> std::result::Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径：{e}"))?;
    let root = exe.parent().ok_or_else(|| "无法获取当前程序目录".to_string())?;
    diagnose_windows_replace_in(root, &[&state.data_dir, &state.subcast.data])
}

fn canonicalize_or_ancestor(path: &Path) -> std::io::Result<PathBuf> {
    let mut missing = Vec::new();
    let mut cur = path;
    loop {
        match cur.canonicalize() {
            Ok(mut resolved) => {
                for comp in missing.into_iter().rev() {
                    resolved.push(comp);
                }
                return Ok(resolved);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = cur.file_name() else {
                    return Err(e);
                };
                missing.push(name.to_os_string());
                let Some(parent) = cur.parent() else {
                    return Err(e);
                };
                cur = parent;
            }
            Err(e) => return Err(e),
        }
    }
}

fn path_starts_with(path: &Path, base: &Path) -> bool {
    if cfg!(windows) {
        let mut p_it = path.components();
        for b in base.components() {
            let Some(p) = p_it.next() else {
                return false;
            };
            let matched = match (p, b) {
                (Component::Normal(a), Component::Normal(b)) => a
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&b.to_string_lossy()),
                (Component::Prefix(a), Component::Prefix(b)) => a
                    .as_os_str()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&b.as_os_str().to_string_lossy()),
                _ => p == b,
            };
            if !matched {
                return false;
            }
        }
        true
    } else {
        path.starts_with(base)
    }
}

fn is_installer_owned(lower: &str) -> bool {
    let Some(rest) = lower.strip_prefix("unins") else {
        return false;
    };
    let Some(digits) = rest
        .strip_suffix(".exe")
        .or_else(|| rest.strip_suffix(".dat"))
    else {
        return false;
    };
    digits.len() == 3 && digits.bytes().all(|b| b.is_ascii_digit())
}

fn diagnose_windows_replace_in(raw_root: &Path, data_dirs: &[&Path]) -> std::result::Result<(), String> {
    let root_meta = std::fs::symlink_metadata(raw_root)
        .map_err(|e| format!("无法读取程序目录状态：{e}"))?;
    if root_meta.file_type().is_symlink() {
        return Err("程序目录是符号链接，拒绝覆盖更新".into());
    }
    let root = raw_root
        .canonicalize()
        .map_err(|e| format!("无法解析程序目录路径：{e}"))?;
    for dir in data_dirs {
        let resolved = canonicalize_or_ancestor(dir)
            .map_err(|e| format!("无法解析应用数据目录（{}）：{e}", dir.display()))?;
        if path_starts_with(&resolved, &root) {
            return Err("应用数据目录位于程序目录内部".into());
        }
    }
    let has_exe = std::fs::symlink_metadata(root.join("Sip.exe"))
        .is_ok_and(|m| m.file_type().is_file());
    let has_updater = std::fs::symlink_metadata(root.join("nsh/assets/nsh-updater.json"))
        .is_ok_and(|m| m.file_type().is_file());
    if !has_exe || !has_updater {
        return Err("程序目录缺少 Sip.exe 或更新配置文件".into());
    }
    let entries = std::fs::read_dir(&root).map_err(|e| format!("无法读取程序目录：{e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("无法读取程序目录条目：{e}"))?;
        let kind = entry
            .file_type()
            .map_err(|e| format!("无法读取条目类型：{e}"))?;
        let raw_name = entry.file_name();
        let name = raw_name
            .to_str()
            .ok_or_else(|| "程序目录包含非 UTF-8 名称的条目".to_string())?;
        if kind.is_symlink() || !(kind.is_file() || kind.is_dir()) {
            return Err(format!("程序目录包含符号链接或特殊条目：{name}"));
        }
        let lower = name.to_ascii_lowercase();
        if lower.starts_with(".nsh-updater-") {
            continue;
        }
        let known = if kind.is_dir() {
            matches!(lower.as_str(), "nsh" | "neutts" | "mili-tts")
        } else {
            matches!(
                lower.as_str(),
                "sip.exe"
                    | "dxcompiler.dll"
                    | "dxcompiler.license-llvm.txt"
                    | "dxcompiler.license-mit.txt"
                    | "dxcompiler.license-ms.txt"
                    | "neutts.dll"
                    | "neutts-mini-1.sipvoice"
                    | "desktop.ini"
                    | "thumbs.db"
            ) || is_installer_owned(&lower)
        };
        if !known {
            return Err(format!("程序目录包含未知条目：{name}"));
        }
    }
    Ok(())
}

pub(crate) async fn latest_windows() -> Result<Value> {
    let release = crate::http_client::client()
        .get("https://api.github.com/repos/joeseesun/sip/releases/latest")
        .header("User-Agent", "Sip-Desktop")
        .timeout(Duration::from_secs(12))
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    windows_asset(&release)
}

fn windows_asset(release: &Value) -> Result<Value> {
    ensure!(
        release["draft"] == false && release["prerelease"] == false,
        "没有可用的正式版"
    );
    let version = release["tag_name"]
        .as_str()
        .and_then(|tag| tag.strip_prefix('v'))
        .context("无法读取正式版本号")?;
    ensure!(
        version.split('.').count() == 3
            && version.split('.').all(|part| {
                !part.is_empty()
                    && part.bytes().all(|b| b.is_ascii_digit())
                    && part.parse::<u32>().is_ok()
            }),
        "发布版本号异常"
    );
    let name = format!("Sip-{version}-windows-x86_64.zip");
    let url = format!("https://github.com/joeseesun/sip/releases/download/v{version}/{name}");
    let size = release["assets"]
        .as_array()
        .and_then(|a| {
            a.iter().find(|a| {
                a["name"] == name && a["state"] == "uploaded" && a["browser_download_url"] == url
            })
        })
        .and_then(|a| a["size"].as_u64())
        .filter(|&n| n > 0)
        .context("Windows 安装包仍在准备中，请稍后重新检查")?;
    Ok(json!({"version":version, "size": size}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_desktop_replacement_requires_a_dedicated_directory() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let app = temp.path().join("Sip 测试");
        std::fs::create_dir_all(app.join("nsh/assets"))?;
        std::fs::create_dir_all(app.join("NeuTTS"))?;
        std::fs::create_dir_all(app.join("mili-tts"))?;
        for file in [
            "Sip.exe",
            "nsh/assets/nsh-updater.json",
            "dxcompiler.dll",
            "dxcompiler.LICENSE-LLVM.txt",
            "neutts.dll",
            "NeuTTS/LICENSE.txt",
            "NeuTTS-Mini-1.sipvoice",
            ".nsh-updater-old-42-Sip.exe",
            ".nsh-updater-leftovers",
            "unins000.exe",
            "desktop.ini",
            "Thumbs.db",
        ] {
            std::fs::write(app.join(file), b"test")?;
        }
        assert_eq!(diagnose_windows_replace_in(&app, &[temp.path()]), Ok(()));
        assert_eq!(
            diagnose_windows_replace_in(&app, &[&temp.path().join("pending-data/subcast")]),
            Ok(())
        );
        assert!(diagnose_windows_replace_in(&app, &[&app.join("nsh")]).is_err());
        assert!(diagnose_windows_replace_in(&app, &[&app.join("pending-inside/data")]).is_err());

        std::fs::write(app.join("笔记.txt"), b"keep")?;
        let err = diagnose_windows_replace_in(&app, &[]).unwrap_err();
        assert!(err.contains("笔记.txt"), "unexpected err: {err}");
        assert_eq!(std::fs::read(app.join("笔记.txt"))?, b"keep");
        std::fs::remove_file(app.join("笔记.txt"))?;

        std::fs::create_dir_all(app.join("我的资料"))?;
        let err = diagnose_windows_replace_in(&app, &[]).unwrap_err();
        assert!(err.contains("我的资料"), "unexpected err: {err}");
        std::fs::remove_dir(app.join("我的资料"))?;

        #[cfg(unix)]
        {
            std::fs::remove_file(app.join("neutts.dll"))?;
            std::os::unix::fs::symlink(temp.path(), app.join("neutts.dll"))?;
            assert!(diagnose_windows_replace_in(&app, &[]).is_err());
        }
        Ok(())
    }

    #[test]
    fn windows_desktop_ignores_drafts_other_platforms_and_unrelated_downloads() -> Result<()> {
        let release = json!({
            "draft":false, "prerelease":false, "tag_name":"v1.2.3",
            "assets":[{"name":"Sip-1.2.3-windows-x86_64.zip","size":123,"state":"uploaded",
            "browser_download_url":"https://github.com/joeseesun/sip/releases/download/v1.2.3/Sip-1.2.3-windows-x86_64.zip"}]
        });
        assert_eq!(
            windows_asset(&release)?,
            json!({"version":"1.2.3","size":123})
        );
        for (field, value) in [
            ("draft", json!(true)),
            ("prerelease", json!(true)),
            ("assets", json!([])),
            ("tag_name", json!("v1.2.3/other")),
        ] {
            let mut changed = release.clone();
            changed[field] = value;
            assert!(windows_asset(&changed).is_err());
        }
        let mut redirected = release;
        redirected["assets"][0]["browser_download_url"] = json!("https://example.org/app.zip");
        assert!(windows_asset(&redirected).is_err());
        Ok(())
    }

    #[tokio::test]
    #[ignore = "发布前显式读取 GitHub 最新正式版"]
    async fn live_windows_release_manifest() -> Result<()> {
        let result = latest_windows().await?;
        println!("Current Windows release {result}");
        Ok(())
    }
}
