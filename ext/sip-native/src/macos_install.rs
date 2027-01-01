/**
 * [INPUT]: SipEngine 的桌面请求、当前可执行文件路径、macos_install.m 的卷与进程查询，以及 Info.plist 版本信息。
 * [OUTPUT]: inspect_current_install 与 dispatch 提供 macOS 磁盘镜像 / AppTranslocation 运行检测、清除隔离属性后原子复制到应用程序目录、刷新 LaunchServices 重启接管与 DMG 自动推出。
 * [POS]: 仅由 SipEngine 桌面端直接分发，不接入 CLI、MCP 或回环 HTTP；diagnostics 复用只读检测。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use anyhow::{Result, bail};
#[cfg(any(target_os = "macos", test))]
use anyhow::{Context, ensure};
#[cfg(target_os = "macos")]
use anyhow::anyhow;
use serde::Serialize;
#[cfg(any(target_os = "macos", test))]
use std::fs;
#[cfg(any(target_os = "macos", test))]
use std::path::{Component, Path, PathBuf};
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(target_os = "macos", test))]
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum InstallIssueReason {
    DiskImage,
    Translocated,
    ReadOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MacosInstallStatus {
    pub needs_move: bool,
    pub reason: Option<InstallIssueReason>,
    pub app_path: Option<String>,
    pub target_path: Option<String>,
    pub target_dir: Option<String>,
    pub volume_path: Option<String>,
    pub current_version: Option<String>,
    pub existing_target_version: Option<String>,
    pub can_auto_move: bool,
}

impl MacosInstallStatus {
    pub(crate) fn ok() -> Self {
        Self {
            needs_move: false,
            reason: None,
            app_path: None,
            target_path: None,
            target_dir: None,
            volume_path: None,
            current_version: None,
            existing_target_version: None,
            can_auto_move: false,
        }
    }
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn sip_macos_is_read_only_volume(path: *const std::ffi::c_char) -> std::ffi::c_int;
    fn sip_macos_is_dir_writable(path: *const std::ffi::c_char) -> std::ffi::c_int;
    fn sip_macos_is_bundle_running(bundle_path: *const std::ffi::c_char) -> std::ffi::c_int;
}

#[cfg(target_os = "macos")]
fn path_to_cstr(path: &Path) -> Option<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes()).ok()
}

#[cfg(target_os = "macos")]
fn is_read_only_volume(path: &Path) -> bool {
    let Some(cstr) = path_to_cstr(path) else {
        return false;
    };
    unsafe { sip_macos_is_read_only_volume(cstr.as_ptr()) != 0 }
}

#[cfg(target_os = "macos")]
fn is_dir_writable(path: &Path) -> bool {
    let Some(cstr) = path_to_cstr(path) else {
        return false;
    };
    unsafe { sip_macos_is_dir_writable(cstr.as_ptr()) != 0 }
}

#[cfg(target_os = "macos")]
fn is_bundle_running(bundle: &Path) -> bool {
    let Some(cstr) = path_to_cstr(bundle) else {
        return false;
    };
    unsafe { sip_macos_is_bundle_running(cstr.as_ptr()) != 0 }
}

/// Resolves `<Name>.app` from `<Name>.app/Contents/MacOS/<exe>`.
/// Non-bundle binaries (dev hosts, `cargo test`, standalone CLI) return `None`.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn find_app_bundle(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()? != "Contents" {
        return None;
    }
    let bundle = contents_dir.parent()?;
    let name = bundle.file_name()?.to_str()?;
    if name.starts_with('.') || !name.ends_with(".app") || name.len() <= 4 {
        return None;
    }
    Some(bundle.to_path_buf())
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn is_installed_in_applications(bundle: &Path, home: Option<&Path>) -> bool {
    if bundle.starts_with("/Applications") || bundle.starts_with("/System/Applications") {
        return true;
    }
    if let Some(home_dir) = home {
        let user_apps = home_dir.join("Applications");
        if bundle.starts_with(&user_apps) {
            return true;
        }
    }
    false
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn is_translocated(bundle: &Path) -> bool {
    bundle
        .components()
        .any(|comp| matches!(comp, Component::Normal(name) if name == "AppTranslocation"))
}

/// Extracts `/Volumes/<VolumeName>` when the bundle resides inside a mounted volume.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn mounted_volume_root(bundle: &Path) -> Option<PathBuf> {
    let mut comps = bundle.components();
    match (comps.next(), comps.next(), comps.next()) {
        (Some(Component::RootDir), Some(Component::Normal(v)), Some(Component::Normal(name)))
            if v == "Volumes" && !name.is_empty() =>
        {
            Some(PathBuf::from("/Volumes").join(name))
        }
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn has_dmg_applications_symlink(vol_root: &Path) -> bool {
    let link = vol_root.join("Applications");
    match fs::read_link(&link) {
        Ok(target) => target == Path::new("/Applications"),
        Err(_) => false,
    }
}

#[cfg(any(target_os = "macos", test))]
fn parse_plist_short_version_xml(bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    let doc = roxmltree::Document::parse(text).ok()?;
    let dict = doc.descendants().find(|n| n.has_tag_name("dict"))?;
    let mut expect_value = false;
    for child in dict.children().filter(|n| n.is_element()) {
        if expect_value {
            if child.has_tag_name("string") {
                let ver = child.text().unwrap_or("").trim();
                if !ver.is_empty() {
                    return Some(ver.to_owned());
                }
            }
            return None;
        }
        if child.has_tag_name("key") && child.text() == Some("CFBundleShortVersionString") {
            expect_value = true;
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
fn read_bundle_short_version(bundle: &Path) -> Option<String> {
    let plist = bundle.join("Contents/Info.plist");
    let bytes = fs::read(&plist).ok()?;
    if let Some(version) = parse_plist_short_version_xml(&bytes) {
        return Some(version);
    }
    #[cfg(target_os = "macos")]
    {
        let out = crate::desktop_process::command("/usr/bin/plutil")
            .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
            .arg(&plist)
            .output()
            .ok()?;
        if out.status.success() {
            let ver = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            if !ver.is_empty() {
                return Some(ver);
            }
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
struct InstallProbe<'a> {
    system_apps: &'a Path,
    home: Option<&'a Path>,
    read_only_mount: bool,
    volume_is_real_dir: bool,
    volume_has_apps_link: bool,
    system_apps_writable: bool,
    user_apps_writable: bool,
}

#[cfg(any(target_os = "macos", test))]
fn inspect_bundle_with_probe(bundle: &Path, probe: &InstallProbe<'_>) -> MacosInstallStatus {
    if is_installed_in_applications(bundle, probe.home) {
        return MacosInstallStatus::ok();
    }
    if bundle.starts_with(probe.system_apps) {
        return MacosInstallStatus::ok();
    }

    let volume_root = mounted_volume_root(bundle).filter(|_| probe.volume_is_real_dir);
    let reason = if is_translocated(bundle) {
        Some(InstallIssueReason::Translocated)
    } else if volume_root.is_some() && (probe.read_only_mount || probe.volume_has_apps_link) {
        Some(InstallIssueReason::DiskImage)
    } else if probe.read_only_mount {
        Some(InstallIssueReason::ReadOnly)
    } else {
        None
    };

    let Some(reason) = reason else {
        return MacosInstallStatus::ok();
    };

    let Some(bundle_name) = bundle.file_name() else {
        return MacosInstallStatus::ok();
    };

    let system_target = probe.system_apps.join(bundle_name);
    let (target_dir, target_path, can_auto_move) = if probe.system_apps_writable {
        (probe.system_apps.to_path_buf(), system_target, true)
    } else if system_target.exists() {
        // Keep pointing at /Applications when a system-wide copy already exists so we
        // never create a conflicting duplicate copy inside ~/Applications.
        (probe.system_apps.to_path_buf(), system_target, false)
    } else if let Some(home_dir) = probe.home {
        let user_apps = home_dir.join("Applications");
        if probe.user_apps_writable {
            (user_apps.clone(), user_apps.join(bundle_name), true)
        } else {
            (probe.system_apps.to_path_buf(), system_target, false)
        }
    } else {
        (probe.system_apps.to_path_buf(), system_target, false)
    };

    let current_version =
        read_bundle_short_version(bundle).or_else(|| Some(crate::APP_VERSION.to_owned()));
    let existing_target_version = read_bundle_short_version(&target_path);

    let detach_volume = if reason == InstallIssueReason::DiskImage {
        volume_root.map(|v| v.to_string_lossy().into_owned())
    } else {
        None
    };

    MacosInstallStatus {
        needs_move: true,
        reason: Some(reason),
        app_path: Some(bundle.to_string_lossy().into_owned()),
        target_path: Some(target_path.to_string_lossy().into_owned()),
        target_dir: Some(target_dir.to_string_lossy().into_owned()),
        volume_path: detach_volume,
        current_version,
        existing_target_version,
        can_auto_move,
    }
}

pub(crate) fn inspect_current_install() -> MacosInstallStatus {
    #[cfg(not(target_os = "macos"))]
    {
        MacosInstallStatus::ok()
    }
    #[cfg(target_os = "macos")]
    {
        let Ok(exe) = std::env::current_exe() else {
            return MacosInstallStatus::ok();
        };
        let Some(bundle) = find_app_bundle(&exe) else {
            return MacosInstallStatus::ok();
        };
        let system_apps = Path::new("/Applications");
        let home = dirs::home_dir();
        if is_installed_in_applications(&bundle, home.as_deref())
            || bundle
                .canonicalize()
                .is_ok_and(|real| is_installed_in_applications(&real, home.as_deref()))
        {
            return MacosInstallStatus::ok();
        }
        let volume_root = mounted_volume_root(&bundle);
        let volume_is_real_dir = volume_root.as_ref().is_some_and(|v| {
            fs::symlink_metadata(v).is_ok_and(|m| m.file_type().is_dir() && !m.file_type().is_symlink())
        });
        let volume_has_apps_link = volume_root
            .as_ref()
            .is_some_and(|v| volume_is_real_dir && has_dmg_applications_symlink(v));
        let read_only_mount = is_read_only_volume(&bundle);
        let system_apps_writable = is_dir_writable(system_apps);
        let user_apps_writable = home.as_ref().is_some_and(|h| {
            let ua = h.join("Applications");
            if ua.exists() {
                is_dir_writable(&ua)
            } else {
                is_dir_writable(h)
            }
        });
        inspect_bundle_with_probe(
            &bundle,
            &InstallProbe {
                system_apps,
                home: home.as_deref(),
                read_only_mount,
                volume_is_real_dir,
                volume_has_apps_link,
                system_apps_writable,
                user_apps_writable,
            },
        )
    }
}

#[cfg(any(target_os = "macos", test))]
struct StagingGuard(Option<PathBuf>);

#[cfg(any(target_os = "macos", test))]
impl StagingGuard {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    fn disarm(&mut self) {
        self.0 = None;
    }
}

#[cfg(any(target_os = "macos", test))]
impl Drop for StagingGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn verify_bundle_structure(bundle: &Path, exe_name: &std::ffi::OsStr) -> Result<()> {
    let plist = bundle.join("Contents/Info.plist");
    ensure!(
        fs::symlink_metadata(&plist).is_ok_and(|m| m.file_type().is_file() && m.len() > 0),
        "应用包缺少 Info.plist"
    );
    let bin = bundle.join("Contents/MacOS").join(exe_name);
    ensure!(
        fs::symlink_metadata(&bin).is_ok_and(|m| m.file_type().is_file() && m.len() > 0),
        "应用包缺少主可执行文件"
    );
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn rename_path(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::rename(from, to)
}

/// Copies `source_bundle` into a same-filesystem staging sibling and atomically swaps it
/// into `target_bundle`, rolling back to the previous copy if the swap rename fails.
#[cfg(any(target_os = "macos", test))]
fn install_bundle_atomically<F, R>(
    source_bundle: &Path,
    target_bundle: &Path,
    exe_name: &std::ffi::OsStr,
    copy_fn: F,
    rename_fn: R,
) -> Result<()>
where
    F: FnOnce(&Path, &Path) -> Result<()>,
    R: Fn(&Path, &Path) -> std::io::Result<()>,
{
    verify_bundle_structure(source_bundle, exe_name)?;
    let target_dir = target_bundle
        .parent()
        .context("无法解析目标安装目录")?;
    let target_name = target_bundle
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty() && !n.starts_with('.') && n.ends_with(".app"))
        .context("目标应用包名称无效")?;

    if let (Ok(src_real), Ok(dst_real)) = (source_bundle.canonicalize(), target_bundle.canonicalize()) {
        ensure!(src_real != dst_real, "应用已位于目标目录中");
    }

    fs::create_dir_all(target_dir).with_context(|| format!("无法创建安装目录 {}", target_dir.display()))?;

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let staging = target_dir.join(format!(".{target_name}.installing.{pid}.{nonce}"));
    let backup = target_dir.join(format!(".{target_name}.backup.{pid}.{nonce}"));
    let mut staging_guard = StagingGuard::new(staging.clone());

    copy_fn(source_bundle, &staging)?;
    verify_bundle_structure(&staging, exe_name).context("复制后的应用包不完整")?;

    let target_exists = match fs::symlink_metadata(target_bundle) {
        Ok(meta) => {
            ensure!(
                !meta.file_type().is_symlink(),
                "目标位置是符号链接，请手动安装到应用程序文件夹"
            );
            ensure!(meta.file_type().is_dir(), "目标位置不是有效的应用包目录");
            true
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => return Err(err).context("无法检查目标位置状态"),
    };

    if target_exists {
        rename_fn(target_bundle, &backup).context("无法备份旧版应用包")?;
        if let Err(err) = rename_fn(&staging, target_bundle) {
            let _ = fs::rename(&backup, target_bundle);
            return Err(err).context("无法替换目标应用包");
        }
        staging_guard.disarm();
        let _ = fs::remove_dir_all(&backup);
    } else {
        rename_fn(&staging, target_bundle).context("无法写入目标应用包")?;
        staging_guard.disarm();
    }

    Ok(())
}

#[cfg(target_os = "macos")]
fn clear_quarantine(bundle: &Path) {
    let _ = crate::desktop_process::command("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(bundle)
        .output();
}

#[cfg(target_os = "macos")]
fn ditto_copy_bundle(source: &Path, dest: &Path) -> Result<()> {
    let out = crate::desktop_process::command("/usr/bin/ditto")
        .arg(source)
        .arg(dest)
        .output()
        .context("无法启动 ditto 复制应用")?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        if stderr.is_empty() {
            bail!("复制应用到应用程序文件夹失败（退出码 {}）", out.status);
        }
        bail!("复制应用到应用程序文件夹失败：{stderr}");
    }
    clear_quarantine(dest);
    Ok(())
}

#[cfg(target_os = "macos")]
fn spawn_relaunch_and_detach(pid: u32, target_bundle: &Path, detach_volume: Option<&Path>) -> Result<()> {
    use std::process::Stdio;
    // Wait until the current process exits cleanly, refresh LaunchServices, launch the
    // installed copy, then detach the source disk image without -force so unrelated open
    // files remain safe.
    const HELPER: &str = r#"
trap '' HUP
cd / || exit 0
pid="$1"
app="$2"
vol="$3"
i=0
while [ "$i" -lt 150 ] && kill -0 "$pid" 2>/dev/null; do
  sleep 0.1
  i=$((i + 1))
done
if kill -0 "$pid" 2>/dev/null; then
  exit 0
fi
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app" >/dev/null 2>&1 || true
/usr/bin/open "$app" >/dev/null 2>&1 || true
if [ -n "$vol" ] && [ -d "$vol" ]; then
  for delay in 0.5 1 1.5; do
    sleep "$delay"
    if /usr/bin/hdiutil detach "$vol" >/dev/null 2>&1; then
      break
    fi
    [ -d "$vol" ] || break
  done
fi
"#;
    let vol_arg = detach_volume
        .map(|p| p.as_os_str().to_os_string())
        .unwrap_or_default();
    crate::desktop_process::command("/bin/sh")
        .current_dir("/")
        .arg("-c")
        .arg(HELPER)
        .arg("_")
        .arg(pid.to_string())
        .arg(target_bundle)
        .arg(vol_arg)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .context("无法启动重开与推出镜像助手")?;
    Ok(())
}

#[cfg(target_os = "macos")]
static MOVE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
struct MoveLockGuard;

#[cfg(target_os = "macos")]
impl Drop for MoveLockGuard {
    fn drop(&mut self) {
        MOVE_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

#[cfg(any(target_os = "macos", test))]
fn validate_allowed_target_dir(target_dir: &Path, home: Option<&Path>) -> Result<()> {
    if target_dir == Path::new("/Applications") {
        return Ok(());
    }
    if let Some(home_dir) = home {
        if target_dir == home_dir.join("Applications") {
            return Ok(());
        }
    }
    bail!("目标目录不在受支持的应用程序路径范围内")
}

#[cfg(target_os = "macos")]
fn move_current_to_applications() -> Result<serde_json::Value> {
    if MOVE_IN_FLIGHT.swap(true, Ordering::SeqCst) {
        bail!("正在移动应用，请稍候");
    }
    let _lock = MoveLockGuard;

    let status = inspect_current_install();
    ensure!(status.needs_move, "当前应用已位于可写安装目录，无需移动");
    ensure!(
        status.can_auto_move,
        "当前账户对目标应用程序目录没有写入权限，请手动拖入「应用程序」文件夹"
    );

    let exe = std::env::current_exe().context("无法获取当前程序路径")?;
    let exe_name = exe.file_name().context("无法获取当前可执行文件名")?;
    let source_bundle = PathBuf::from(
        status
            .app_path
            .as_deref()
            .ok_or_else(|| anyhow!("无法定位当前应用包路径"))?,
    );
    let target_bundle = PathBuf::from(
        status
            .target_path
            .as_deref()
            .ok_or_else(|| anyhow!("无法确定目标安装路径"))?,
    );
    let target_dir = target_bundle
        .parent()
        .ok_or_else(|| anyhow!("无法确定目标安装目录"))?;
    let home = dirs::home_dir();
    validate_allowed_target_dir(target_dir, home.as_deref())?;

    if target_bundle.exists() && is_bundle_running(&target_bundle) {
        bail!("目标位置的 Sip 正在运行，请先退出「应用程序」中的 Sip 后再重试");
    }

    install_bundle_atomically(
        &source_bundle,
        &target_bundle,
        exe_name,
        ditto_copy_bundle,
        rename_path,
    )?;

    let detach_vol = status
        .volume_path
        .as_deref()
        .map(PathBuf::from)
        .filter(|v| {
            status.reason == Some(InstallIssueReason::DiskImage)
                && mounted_volume_root(&source_bundle).as_deref() == Some(v.as_path())
                && is_read_only_volume(v)
        });

    spawn_relaunch_and_detach(std::process::id(), &target_bundle, detach_vol.as_deref())?;

    Ok(serde_json::json!({
        "ok": true,
        "targetPath": target_bundle.to_string_lossy(),
        "volumePath": detach_vol.map(|v| v.to_string_lossy().into_owned()),
    }))
}

#[cfg(not(target_os = "macos"))]
fn move_current_to_applications() -> Result<serde_json::Value> {
    bail!("仅 macOS 支持自动移入应用程序文件夹")
}

#[cfg(target_os = "macos")]
fn open_applications_folder() -> Result<serde_json::Value> {
    let status = inspect_current_install();
    let target_dir = status
        .target_dir
        .as_deref()
        .map(Path::new)
        .filter(|dir| validate_allowed_target_dir(dir, dirs::home_dir().as_deref()).is_ok())
        .unwrap_or_else(|| Path::new("/Applications"));
    crate::desktop_process::command("/usr/bin/open")
        .arg(target_dir)
        .status()
        .context("无法打开应用程序文件夹")?;
    if let Some(app_path) = status.app_path.as_deref() {
        let _ = crate::desktop_process::command("/usr/bin/open")
            .args(["-R", app_path])
            .status();
    }
    Ok(serde_json::json!({ "ok": true }))
}

#[cfg(not(target_os = "macos"))]
fn open_applications_folder() -> Result<serde_json::Value> {
    bail!("仅 macOS 支持打开应用程序文件夹")
}

pub(crate) fn dispatch(route: &str) -> Result<String> {
    let value = match route {
        "/macos-install/status" => serde_json::to_value(inspect_current_install())?,
        "/macos-install/move" => move_current_to_applications()?,
        "/macos-install/open-applications" => open_applications_folder()?,
        _ => bail!("未知 macOS 安装操作"),
    };
    Ok(value.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    fn make_fake_bundle(root: &Path, name: &str, version: &str) -> Result<PathBuf> {
        let bundle = root.join(name);
        fs::create_dir_all(bundle.join("Contents/MacOS"))?;
        fs::write(bundle.join("Contents/MacOS/Sip"), b"binary")?;
        fs::write(
            bundle.join("Contents/Info.plist"),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>ai.qiaomu.sip</string>
  <key>CFBundleShortVersionString</key>
  <string>{version}</string>
</dict>
</plist>"#
            ),
        )?;
        Ok(bundle)
    }

    fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let ty = entry.file_type()?;
            let to = dst.join(entry.file_name());
            if ty.is_dir() {
                copy_dir_recursive(&entry.path(), &to)?;
            } else {
                fs::copy(entry.path(), to)?;
            }
        }
        Ok(())
    }

    #[test]
    fn find_app_bundle_only_matches_real_macos_bundle_layout() {
        assert_eq!(
            find_app_bundle(Path::new("/Volumes/Sip/Sip.app/Contents/MacOS/Sip")),
            Some(PathBuf::from("/Volumes/Sip/Sip.app"))
        );
        assert_eq!(
            find_app_bundle(Path::new("/Applications/Sip.app/Contents/MacOS/Sip")),
            Some(PathBuf::from("/Applications/Sip.app"))
        );
        assert_eq!(
            find_app_bundle(Path::new("/Users/dev/sip/target/debug/Sip")),
            None
        );
        assert_eq!(
            find_app_bundle(Path::new("/Volumes/Sip/.hidden.app/Contents/MacOS/Sip")),
            None
        );
        assert_eq!(
            find_app_bundle(Path::new("/Volumes/Sip/Sip/Contents/MacOS/Sip")),
            None
        );
    }

    #[test]
    fn detects_dmg_translocation_and_skips_installed_or_writable_volumes() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let sys_apps = temp.path().join("Applications");
        let home = temp.path().join("home");
        fs::create_dir_all(&sys_apps)?;
        fs::create_dir_all(&home)?;
        make_fake_bundle(&sys_apps, "Sip.app", "0.2.0")?;

        // 1. Mounted read-only DMG with an older copy already in Applications
        let dmg_status = inspect_bundle_with_probe(
            Path::new("/Volumes/Sip/Sip.app"),
            &InstallProbe {
                system_apps: &sys_apps,
                home: Some(&home),
                read_only_mount: true,
                volume_is_real_dir: true,
                volume_has_apps_link: true,
                system_apps_writable: true,
                user_apps_writable: true,
            },
        );
        assert!(dmg_status.needs_move);
        assert_eq!(dmg_status.reason, Some(InstallIssueReason::DiskImage));
        assert_eq!(dmg_status.volume_path.as_deref(), Some("/Volumes/Sip"));
        assert_eq!(dmg_status.existing_target_version.as_deref(), Some("0.2.0"));
        assert!(dmg_status.can_auto_move);

        // 2. Gatekeeper App Translocation
        let trans = inspect_bundle_with_probe(
            Path::new("/private/var/folders/ab/cd/T/AppTranslocation/1234/d/Sip.app"),
            &InstallProbe {
                system_apps: &sys_apps,
                home: Some(&home),
                read_only_mount: true,
                volume_is_real_dir: false,
                volume_has_apps_link: false,
                system_apps_writable: true,
                user_apps_writable: true,
            },
        );
        assert!(trans.needs_move);
        assert_eq!(trans.reason, Some(InstallIssueReason::Translocated));
        assert_eq!(trans.volume_path, None);

        // 3. Already in /Applications or ~/Applications -> no prompt
        let installed = inspect_bundle_with_probe(
            Path::new("/Applications/Sip.app"),
            &InstallProbe {
                system_apps: &sys_apps,
                home: Some(&home),
                read_only_mount: true,
                volume_is_real_dir: false,
                volume_has_apps_link: false,
                system_apps_writable: true,
                user_apps_writable: true,
            },
        );
        assert!(!installed.needs_move);

        let user_installed = inspect_bundle_with_probe(
            &home.join("Applications/Sip.app"),
            &InstallProbe {
                system_apps: &sys_apps,
                home: Some(&home),
                read_only_mount: true,
                volume_is_real_dir: false,
                volume_has_apps_link: false,
                system_apps_writable: true,
                user_apps_writable: true,
            },
        );
        assert!(!user_installed.needs_move);

        // 4. Writable external SSD volume without DMG Applications symlink -> no prompt
        let external_ssd = inspect_bundle_with_probe(
            Path::new("/Volumes/ExternalSSD/Apps/Sip.app"),
            &InstallProbe {
                system_apps: &sys_apps,
                home: Some(&home),
                read_only_mount: false,
                volume_is_real_dir: true,
                volume_has_apps_link: false,
                system_apps_writable: true,
                user_apps_writable: true,
            },
        );
        assert!(!external_ssd.needs_move);

        // 5. Non-writable /Applications with existing copy -> manual fallback (no shadow copy)
        let locked_with_existing = inspect_bundle_with_probe(
            Path::new("/Volumes/Sip/Sip.app"),
            &InstallProbe {
                system_apps: &sys_apps,
                home: Some(&home),
                read_only_mount: true,
                volume_is_real_dir: true,
                volume_has_apps_link: true,
                system_apps_writable: false,
                user_apps_writable: true,
            },
        );
        assert!(locked_with_existing.needs_move);
        assert!(!locked_with_existing.can_auto_move);
        assert_eq!(
            locked_with_existing.target_dir.as_deref(),
            Some(sys_apps.to_string_lossy().as_ref())
        );

        // 6. Non-writable /Applications without existing copy -> fallback to ~/Applications
        fs::remove_dir_all(sys_apps.join("Sip.app"))?;
        let user_fallback = inspect_bundle_with_probe(
            Path::new("/Volumes/Sip/Sip.app"),
            &InstallProbe {
                system_apps: &sys_apps,
                home: Some(&home),
                read_only_mount: true,
                volume_is_real_dir: true,
                volume_has_apps_link: true,
                system_apps_writable: false,
                user_apps_writable: true,
            },
        );
        assert!(user_fallback.needs_move);
        assert!(user_fallback.can_auto_move);
        assert_eq!(
            user_fallback.target_path.as_deref(),
            Some(home.join("Applications/Sip.app").to_string_lossy().as_ref())
        );
        Ok(())
    }

    #[test]
    fn install_bundle_atomically_handles_fresh_upgrade_rollback_and_safety_checks() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let src_dir = temp.path().join("dmg");
        let apps_dir = temp.path().join("Applications");
        fs::create_dir_all(&src_dir)?;
        let src_v2 = make_fake_bundle(&src_dir, "Sip.app", "0.5.15")?;
        let target = apps_dir.join("Sip.app");

        // Fresh install creates target directory and moves bundle cleanly.
        install_bundle_atomically(&src_v2, &target, OsStr::new("Sip"), copy_dir_recursive, rename_path)?;
        assert_eq!(read_bundle_short_version(&target).as_deref(), Some("0.5.15"));

        // Upgrade replaces older version and leaves no leftover backup/staging dirs.
        fs::remove_dir_all(&target)?;
        make_fake_bundle(&apps_dir, "Sip.app", "0.2.0")?;
        install_bundle_atomically(&src_v2, &target, OsStr::new("Sip"), copy_dir_recursive, rename_path)?;
        assert_eq!(read_bundle_short_version(&target).as_deref(), Some("0.5.15"));
        let leftovers: Vec<_> = fs::read_dir(&apps_dir)?
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftovers, vec!["Sip.app"]);

        // Copy failure cleans up staging and preserves the existing target bundle.
        fs::remove_dir_all(&target)?;
        make_fake_bundle(&apps_dir, "Sip.app", "0.2.0")?;
        let copy_err = install_bundle_atomically(
            &src_v2,
            &target,
            OsStr::new("Sip"),
            |_src, dst| {
                fs::create_dir_all(dst)?;
                bail!("disk full");
            },
            rename_path,
        );
        assert!(copy_err.is_err());
        assert_eq!(read_bundle_short_version(&target).as_deref(), Some("0.2.0"));
        let leftovers_after_fail: Vec<_> = fs::read_dir(&apps_dir)?
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftovers_after_fail, vec!["Sip.app"]);

        // Swap rename failure rolls back the previous bundle intact.
        let calls = std::cell::Cell::new(0);
        let swap_err = install_bundle_atomically(
            &src_v2,
            &target,
            OsStr::new("Sip"),
            copy_dir_recursive,
            |from, to| {
                let n = calls.get();
                calls.set(n + 1);
                if n == 0 {
                    fs::rename(from, to)
                } else {
                    Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "swap denied"))
                }
            },
        );
        assert!(swap_err.is_err());
        assert_eq!(read_bundle_short_version(&target).as_deref(), Some("0.2.0"));

        // Refuses to replace a symlink target.
        #[cfg(unix)]
        {
            let outside = temp.path().join("outside");
            fs::create_dir_all(&outside)?;
            fs::remove_dir_all(&target)?;
            std::os::unix::fs::symlink(&outside, &target)?;
            let err = install_bundle_atomically(
                &src_v2,
                &target,
                OsStr::new("Sip"),
                copy_dir_recursive,
                rename_path,
            );
            assert!(err.is_err());
            assert!(fs::symlink_metadata(&target)?.file_type().is_symlink());
            assert!(outside.is_dir());
        }

        Ok(())
    }

    #[test]
    fn dispatch_rejects_unknown_route_and_reports_ok_in_test_binary() {
        assert!(dispatch("/macos-install/unknown").is_err());
        let raw = dispatch("/macos-install/status").unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["needsMove"], false);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_native_probes_and_quarantine_cleanup_behave_safely() -> Result<()> {
        let temp = tempfile::tempdir()?;
        assert!(is_dir_writable(temp.path()));
        let fake_bundle = make_fake_bundle(temp.path(), "Sip.app", "0.5.16")?;
        assert!(!is_bundle_running(&fake_bundle));
        // Best-effort no-op on a clean directory without com.apple.quarantine.
        clear_quarantine(&fake_bundle);
        assert!(fake_bundle.is_dir());
        Ok(())
    }
}
