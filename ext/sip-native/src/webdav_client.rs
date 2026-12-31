/**
 * [INPUT]: depends on reqwest, roxmltree, base64, urlencoding, tokio, anyhow, dirs, serde
 * [OUTPUT]: 限制检查回执为 4 KB。书籍流式传输与设备目录拒绝链接。听读域检查链接和下载上限。exports WebDavClient, LocalSyncClient, SyncTransport, DetectedCloudFolder, detect_cloud_folders, WebDavEntry, WebDavHead, WebDavTestResult
 * [POS]: Unified transport layer for ext/sip-native book cloud synchronization supporting both RFC 4918 WebDAV and zero-config local cloud drive folders (iCloud / Nutstore Desktop / OneDrive / Dropbox)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use reqwest::{Client, Method, StatusCode};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::sync::{Mutex, Semaphore};

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct WebDavEntry {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub size: i64,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct WebDavHead {
    pub etag: Option<String>,
    pub content_length: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct WebDavTestResult {
    pub latency_ms: u64,
    pub root_created: bool,
    pub entries: Vec<WebDavEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedCloudFolder {
    pub id: String,
    pub label: String,
    pub path: String,
    pub exists: bool,
    pub book_count: usize,
}

#[derive(Clone)]
pub struct LocalSyncClient {
    root: PathBuf,
    is_icloud: bool,
}

#[cfg(target_os = "macos")]
mod macos_icloud_ffi {
    use std::ffi::{CStr, CString};
    use std::os::raw::c_char;
    use std::path::Path;

    unsafe extern "C" {
        pub fn sip_macos_icloud_is_ubiquitous_path(path: *const c_char) -> bool;
        pub fn sip_macos_icloud_materialize(
            path: *const c_char,
            timeout_ms: u32,
            err_buf: *mut c_char,
            err_len: usize,
        ) -> bool;
        pub fn sip_macos_icloud_read_file(
            path: *const c_char,
            dest_tmp_path: *const c_char,
            timeout_ms: u32,
            err_buf: *mut c_char,
            err_len: usize,
        ) -> bool;
        pub fn sip_macos_icloud_write_file(
            src_tmp_path: *const c_char,
            target_path: *const c_char,
            err_buf: *mut c_char,
            err_len: usize,
        ) -> bool;
        pub fn sip_macos_icloud_list_dir(
            dir_path: *const c_char,
            out_json: *mut c_char,
            out_len: usize,
        ) -> bool;
        pub fn sip_macos_icloud_delete_file(
            path: *const c_char,
            err_buf: *mut c_char,
            err_len: usize,
        ) -> bool;
    }

    pub fn is_ubiquitous(path: &Path) -> bool {
        let Some(s) = path.to_str() else {
            return false;
        };
        let Ok(c) = CString::new(s) else {
            return false;
        };
        unsafe { sip_macos_icloud_is_ubiquitous_path(c.as_ptr()) }
    }

    fn err_from_buf(buf: &[u8]) -> String {
        let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
        CStr::from_bytes_with_nul(&buf[..=end.min(buf.len() - 1)])
            .ok()
            .and_then(|c| c.to_str().ok())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| "iCloud 文件操作失败".to_string())
    }

    pub fn materialize(path: &Path, timeout_ms: u32) -> anyhow::Result<()> {
        let s = path.to_str().ok_or_else(|| anyhow::anyhow!("路径无效"))?;
        let c = CString::new(s)?;
        let mut buf = vec![0u8; 1024];
        let ok = unsafe {
            sip_macos_icloud_materialize(c.as_ptr(), timeout_ms, buf.as_mut_ptr().cast(), buf.len())
        };
        if !ok {
            return Err(anyhow::anyhow!("{}", err_from_buf(&buf)));
        }
        Ok(())
    }

    pub fn read_to(path: &Path, dest: &Path, timeout_ms: u32) -> anyhow::Result<bool> {
        let (Some(ps), Some(ds)) = (path.to_str(), dest.to_str()) else {
            return Err(anyhow::anyhow!("路径无效"));
        };
        let (pc, dc) = (CString::new(ps)?, CString::new(ds)?);
        let mut buf = vec![0u8; 1024];
        let ok = unsafe {
            sip_macos_icloud_read_file(
                pc.as_ptr(),
                dc.as_ptr(),
                timeout_ms,
                buf.as_mut_ptr().cast(),
                buf.len(),
            )
        };
        if !ok {
            let msg = err_from_buf(&buf);
            // 若文件确实不存在（非占位、无错误），read_file 返回 false 且 buf 为空。
            if msg == "iCloud 文件操作失败" && !path.exists() {
                return Ok(false);
            }
            return Err(anyhow::anyhow!("{msg}"));
        }
        Ok(true)
    }

    pub fn write_from(src: &Path, target: &Path) -> anyhow::Result<()> {
        let (Some(ss), Some(ts)) = (src.to_str(), target.to_str()) else {
            return Err(anyhow::anyhow!("路径无效"));
        };
        let (sc, tc) = (CString::new(ss)?, CString::new(ts)?);
        let mut buf = vec![0u8; 1024];
        let ok = unsafe {
            sip_macos_icloud_write_file(sc.as_ptr(), tc.as_ptr(), buf.as_mut_ptr().cast(), buf.len())
        };
        if !ok {
            return Err(anyhow::anyhow!("{}", err_from_buf(&buf)));
        }
        Ok(())
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ICloudDirEntry {
        pub name: String,
        pub is_dir: bool,
        pub size: u64,
        pub mtime_ms: i64,
        pub is_placeholder: bool,
    }

    pub fn list_dir(dir: &Path) -> Option<Vec<ICloudDirEntry>> {
        let s = dir.to_str()?;
        let c = CString::new(s).ok()?;
        let mut buf = vec![0u8; 512 * 1024];
        let ok = unsafe {
            sip_macos_icloud_list_dir(c.as_ptr(), buf.as_mut_ptr().cast(), buf.len())
        };
        if !ok {
            return None;
        }
        let end = buf.iter().position(|b| *b == 0)?;
        serde_json::from_slice(&buf[..end]).ok()
    }

    pub fn delete_file(path: &Path) -> anyhow::Result<()> {
        let s = path.to_str().ok_or_else(|| anyhow::anyhow!("路径无效"))?;
        let c = CString::new(s)?;
        let mut buf = vec![0u8; 1024];
        let ok = unsafe {
            sip_macos_icloud_delete_file(c.as_ptr(), buf.as_mut_ptr().cast(), buf.len())
        };
        if !ok {
            return Err(anyhow::anyhow!("{}", err_from_buf(&buf)));
        }
        Ok(())
    }
}

fn is_icloud_folder_path(path: &Path) -> bool {
    let s = path.to_string_lossy();
    if s.contains("/Library/Mobile Documents/") || s.contains("\\iCloudDrive") || s.contains("/iCloudDrive") {
        return true;
    }
    #[cfg(target_os = "macos")]
    if path.exists() && macos_icloud_ffi::is_ubiquitous(path) {
        return true;
    }
    false
}

fn placeholder_path_for(p: &Path) -> Option<PathBuf> {
    let parent = p.parent()?;
    let name = p.file_name()?.to_str()?;
    Some(parent.join(format!(".{name}.icloud")))
}

fn normalize_icloud_entry_name(raw: &str) -> (&str, bool) {
    if raw.len() > 8 && raw.starts_with('.') && raw.ends_with(".icloud") {
        (&raw[1..raw.len() - 7], true)
    } else {
        (raw, false)
    }
}

fn is_book_rel_path(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    lower.ends_with(".epub")
        || lower.ends_with(".pdf")
        || lower.ends_with(".txt")
        || lower.ends_with(".md")
        || lower.ends_with(".markdown")
        || lower.ends_with(".azw3")
        || lower.ends_with(".mobi")
}

impl LocalSyncClient {
    pub fn new(raw_path: &str) -> Result<Self> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err(anyhow!("请先选择一个同步文件夹"));
        }
        let expanded = if let Some(rest) = trimmed.strip_prefix("~/") {
            dirs::home_dir()
                .ok_or_else(|| anyhow!("无法确定主目录"))?
                .join(rest)
        } else {
            PathBuf::from(trimmed)
        };
        let is_icloud = is_icloud_folder_path(&expanded);
        Ok(Self {
            root: expanded,
            is_icloud,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn is_icloud(&self) -> bool {
        self.is_icloud
    }

    fn resolve_rel(&self, rel_path: &str) -> PathBuf {
        let mut out = self.root.clone();
        for seg in rel_path
            .split('/')
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        {
            out.push(seg);
        }
        out
    }

    fn meta_etag(meta: &std::fs::Metadata) -> String {
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        format!("\"fs-{}-{mtime}\"", meta.len())
    }

    fn make_staging_path(target: &Path) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_name = format!(
            "_sip_tmp_{}_{nanos}",
            target
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("file")
        );
        target.with_file_name(tmp_name)
    }

    #[cfg(target_os = "macos")]
    fn trigger_brctl_if_placeholder(&self, target: &Path) {
        if !target.exists() {
            if let Some(ph) = placeholder_path_for(target) {
                if ph.exists() {
                    let _ = std::process::Command::new("/usr/bin/brctl")
                        .arg("download")
                        .arg(target)
                        .output();
                }
            }
        }
    }

    pub fn ensure_root_dir(&self) -> Result<bool> {
        if self.root.is_dir() {
            return Ok(false);
        }
        std::fs::create_dir_all(&self.root)
            .map_err(|e| anyhow!("无法创建同步文件夹 {}：{e}", self.root.display()))?;
        Ok(true)
    }

    pub fn ensure_dir(&self, rel_dir: &str) -> Result<()> {
        let target = self.resolve_rel(rel_dir);
        std::fs::create_dir_all(&target)
            .map_err(|e| anyhow!("无法创建子目录 {}：{e}", target.display()))?;
        Ok(())
    }

    pub fn test_connection(&self) -> Result<WebDavTestResult> {
        let started = Instant::now();
        let root_created = self.ensure_root_dir()?;
        let entries = self.propfind("", "1")?;
        Ok(WebDavTestResult {
            latency_ms: started.elapsed().as_millis() as u64,
            root_created,
            entries,
        })
    }

    pub fn propfind(&self, rel_path: &str, _depth: &str) -> Result<Vec<WebDavEntry>> {
        let dir = self.resolve_rel(rel_path);
        if !dir.is_dir() {
            return Ok(Vec::new());
        }
        let prefix = rel_path.trim().trim_matches('/');
        #[cfg(target_os = "macos")]
        if self.is_icloud {
            if let Some(items) = macos_icloud_ffi::list_dir(&dir) {
                return Ok(items
                    .into_iter()
                    .map(|it| {
                        let rel = if prefix.is_empty() {
                            it.name.clone()
                        } else {
                            format!("{prefix}/{}", it.name)
                        };
                        let etag = if it.is_placeholder {
                            format!("\"icloud-ph-{}\"", it.mtime_ms)
                        } else {
                            format!("\"fs-{}-{}\"", it.size, it.mtime_ms)
                        };
                        WebDavEntry {
                            name: it.name,
                            rel_path: rel,
                            is_dir: it.is_dir,
                            size: it.size as i64,
                            etag: Some(etag),
                            last_modified: None,
                        }
                    })
                    .collect());
            }
        }

        let mut by_name: std::collections::BTreeMap<String, (WebDavEntry, bool)> =
            std::collections::BTreeMap::new();
        for entry in std::fs::read_dir(&dir)? {
            let Ok(entry) = entry else { continue };
            let raw_name = entry.file_name().to_string_lossy().to_string();
            if raw_name.is_empty()
                || raw_name == ".DS_Store"
                || raw_name.starts_with("_sip_tmp_")
                || raw_name.starts_with(".sip-tmp-")
            {
                continue;
            }
            let (clean_name, is_placeholder) = normalize_icloud_entry_name(&raw_name);
            if clean_name.is_empty() {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if let Some((_, existing_ph)) = by_name.get(clean_name) {
                if !existing_ph && is_placeholder {
                    continue;
                }
            }
            let rel = if prefix.is_empty() {
                clean_name.to_string()
            } else {
                format!("{prefix}/{clean_name}")
            };
            let etag = if is_placeholder {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                format!("\"icloud-ph-{mtime}\"")
            } else {
                Self::meta_etag(&meta)
            };
            by_name.insert(
                clean_name.to_string(),
                (
                    WebDavEntry {
                        name: clean_name.to_string(),
                        rel_path: rel,
                        is_dir: meta.is_dir(),
                        size: if meta.is_file() && !is_placeholder {
                            meta.len() as i64
                        } else {
                            0
                        },
                        etag: Some(etag),
                        last_modified: None,
                    },
                    is_placeholder,
                ),
            );
        }
        Ok(by_name.into_values().map(|(e, _)| e).collect())
    }

    pub fn head(&self, rel_path: &str) -> Result<Option<WebDavHead>> {
        let p = self.resolve_rel(rel_path);
        if let Ok(meta) = std::fs::metadata(&p) {
            if meta.is_file() {
                return Ok(Some(WebDavHead {
                    etag: Some(Self::meta_etag(&meta)),
                    content_length: Some(meta.len() as i64),
                }));
            }
        }
        if let Some(ph) = placeholder_path_for(&p) {
            if let Ok(meta) = std::fs::metadata(&ph) {
                if meta.is_file() {
                    let mtime = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis())
                        .unwrap_or(0);
                    return Ok(Some(WebDavHead {
                        etag: Some(format!("\"icloud-ph-{mtime}\"")),
                        content_length: None,
                    }));
                }
            }
        }
        Ok(None)
    }

    pub fn get_bytes(&self, rel_path: &str) -> Result<Option<(Vec<u8>, Option<String>)>> {
        let p = self.resolve_rel(rel_path);
        let has_placeholder = placeholder_path_for(&p).is_some_and(|ph| ph.is_file());
        if !p.is_file() && !has_placeholder {
            return Ok(None);
        }
        #[cfg(target_os = "macos")]
        if self.is_icloud {
            let timeout_ms = if is_book_rel_path(rel_path) { 30_000 } else { 12_000 };
            let tmp_dest = std::env::temp_dir().join(format!(
                "sip-icloud-read-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            let res = macos_icloud_ffi::read_to(&p, &tmp_dest, timeout_ms);
            match res {
                Ok(true) => {
                    let bytes = std::fs::read(&tmp_dest)?;
                    let _ = std::fs::remove_file(&tmp_dest);
                    let meta = std::fs::metadata(&p).ok();
                    return Ok(Some((bytes, meta.as_ref().map(Self::meta_etag))));
                }
                Ok(false) => {
                    let _ = std::fs::remove_file(&tmp_dest);
                    return Ok(None);
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&tmp_dest);
                    self.trigger_brctl_if_placeholder(&p);
                    return Err(e);
                }
            }
        }
        if !p.is_file() {
            return Err(anyhow!("iCloud 正在下载同步文件，请稍后重试"));
        }
        let meta = std::fs::metadata(&p)?;
        let bytes = std::fs::read(&p)?;
        Ok(Some((bytes, Some(Self::meta_etag(&meta)))))
    }

    pub fn put_bytes(&self, rel_path: &str, bytes: Vec<u8>) -> Result<Option<String>> {
        let target = self.resolve_rel(rel_path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        #[cfg(target_os = "macos")]
        if self.is_icloud {
            let tmp_src = std::env::temp_dir().join(format!(
                "sip-icloud-write-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::write(&tmp_src, &bytes)?;
            let res = macos_icloud_ffi::write_from(&tmp_src, &target);
            let _ = std::fs::remove_file(&tmp_src);
            res?;
            let meta = std::fs::metadata(&target)?;
            return Ok(Some(Self::meta_etag(&meta)));
        }
        let tmp_path = Self::make_staging_path(&target);
        std::fs::write(&tmp_path, &bytes)?;
        std::fs::rename(&tmp_path, &target)?;
        let meta = std::fs::metadata(&target)?;
        Ok(Some(Self::meta_etag(&meta)))
    }

    pub fn delete(&self, rel_path: &str) -> Result<()> {
        let p = self.resolve_rel(rel_path);
        #[cfg(target_os = "macos")]
        if self.is_icloud {
            if p.is_file() || placeholder_path_for(&p).is_some_and(|ph| ph.is_file()) {
                let _ = macos_icloud_ffi::delete_file(&p);
            }
            return Ok(());
        }
        if p.is_file() {
            let _ = std::fs::remove_file(p);
        }
        Ok(())
    }

    pub fn put_file_streaming(&self, rel_path: &str, local_path: &Path) -> Result<Option<String>> {
        let target = self.resolve_rel(rel_path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        #[cfg(target_os = "macos")]
        if self.is_icloud {
            macos_icloud_ffi::write_from(local_path, &target)?;
            let meta = std::fs::metadata(&target)?;
            return Ok(Some(Self::meta_etag(&meta)));
        }
        let tmp_path = Self::make_staging_path(&target);
        std::fs::copy(local_path, &tmp_path)?;
        std::fs::rename(&tmp_path, &target)?;
        let meta = std::fs::metadata(&target)?;
        Ok(Some(Self::meta_etag(&meta)))
    }

    pub fn get_file_streaming(&self, rel_path: &str, dest_path: &Path) -> Result<Option<Option<String>>> {
        let p = self.resolve_rel(rel_path);
        let has_placeholder = placeholder_path_for(&p).is_some_and(|ph| ph.is_file());
        if !p.is_file() && !has_placeholder {
            return Ok(None);
        }
        if let Some(parent) = dest_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        #[cfg(target_os = "macos")]
        if self.is_icloud {
            let timeout_ms = if is_book_rel_path(rel_path) { 30_000 } else { 12_000 };
            let tmp_path = dest_path.with_extension("sip_tmp");
            match macos_icloud_ffi::read_to(&p, &tmp_path, timeout_ms) {
                Ok(true) => {
                    std::fs::rename(&tmp_path, dest_path)?;
                    let meta = std::fs::metadata(&p).ok();
                    return Ok(Some(meta.as_ref().map(Self::meta_etag)));
                }
                Ok(false) => {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Ok(None);
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&tmp_path);
                    self.trigger_brctl_if_placeholder(&p);
                    return Err(e);
                }
            }
        }
        if !p.is_file() {
            return Err(anyhow!("iCloud 正在下载同步文件，请稍后重试"));
        }
        let tmp_path = dest_path.with_extension("sip_tmp");
        std::fs::copy(&p, &tmp_path)?;
        std::fs::rename(&tmp_path, dest_path)?;
        let meta = std::fs::metadata(&p)?;
        Ok(Some(Some(Self::meta_etag(&meta))))
    }
}

#[derive(Clone)]
pub enum SyncTransport {
    WebDav(WebDavClient),
    LocalFolder(LocalSyncClient),
}

impl SyncTransport {
    pub(crate) fn listening_guard(&self,rel:&str)->Result<()>{
        if let Self::LocalFolder(c)=self {
            let mut p=c.root().to_owned();
            for name in rel.split('/') {
                anyhow::ensure!(!matches!(name,""|"."|"..") && !name.contains('\\'),"播客文件名无效");
                p.push(name);
                match std::fs::symlink_metadata(&p) {
                    Ok(m) => anyhow::ensure!(!m.is_symlink() && (m.is_file()||m.is_dir()),"播客目录不接受文件链接"),
                    Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},
                    Err(e)=>return Err(e.into()),
                }
            }
        }
        Ok(())
    }
    pub(crate) async fn listening_file(&self,rel:&str)->Result<Option<Vec<u8>>>{
        use crate::listening::CAP;
        self.listening_guard(rel)?;
        let mut bytes=Vec::new();
        match self {
            Self::WebDav(c)=>{
                let mut resp=c.send_with_retry(Method::GET,&c.build_url(rel,false),&[],None).await?;
                if resp.status()==StatusCode::NOT_FOUND{return Ok(None)}
                anyhow::ensure!(resp.status()==StatusCode::OK,"播客读取失败（HTTP {}）",resp.status());
                while let Some(chunk)=resp.chunk().await?{
                    anyhow::ensure!(bytes.len()+chunk.len()<=CAP,"听读文件过大");
                    bytes.extend_from_slice(&chunk);
                }
            }
            Self::LocalFolder(c)=>{
                use std::io::Read;
                let p=c.root().join(rel);
                if !p.exists(){return Ok(None)}
                std::fs::File::open(p)?.take((CAP+1) as u64).read_to_end(&mut bytes)?;
                anyhow::ensure!(bytes.len()<=CAP,"听读文件过大");
            }
        }
        Ok(Some(bytes))
    }

    pub async fn ensure_root_dir(&self) -> Result<bool> {
        match self {
            Self::WebDav(c) => c.ensure_root_dir().await,
            Self::LocalFolder(c) => c.ensure_root_dir(),
        }
    }

    pub async fn ensure_dir(&self, rel_dir: &str) -> Result<()> {
        if rel_dir.starts_with("_sip/v2/") || rel_dir.starts_with("_sip/mobile-v1/keys/") { self.listening_guard(rel_dir)?; }
        match self {
            Self::WebDav(c) => c.ensure_dir(rel_dir).await,
            Self::LocalFolder(c) => c.ensure_dir(rel_dir),
        }
    }

    pub async fn test_connection(&self) -> Result<WebDavTestResult> {
        match self {
            Self::WebDav(c) => c.test_connection().await,
            Self::LocalFolder(c) => c.test_connection(),
        }
    }

    pub async fn propfind(&self, rel_path: &str, depth: &str) -> Result<Vec<WebDavEntry>> {
        if rel_path.starts_with("_sip/v2/") || rel_path.starts_with("_sip/mobile-v1/keys/") { self.listening_guard(rel_path)?; }
        match self {
            Self::WebDav(c) => c.propfind(rel_path, depth).await,
            Self::LocalFolder(c) => c.propfind(rel_path, depth),
        }
    }

    pub async fn head(&self, rel_path: &str) -> Result<Option<WebDavHead>> {
        if rel_path.starts_with("_sip/v2/") || rel_path.starts_with("_sip/mobile-v1/keys/") { self.listening_guard(rel_path)?; }
        match self {
            Self::WebDav(c) => c.head(rel_path).await,
            Self::LocalFolder(c) => c.head(rel_path),
        }
    }

    pub async fn get_bytes(&self, rel_path: &str) -> Result<Option<(Vec<u8>, Option<String>)>> {
        if rel_path.starts_with("_sip/v2/") || rel_path.starts_with("_sip/mobile-v1/keys/") { self.listening_guard(rel_path)?; }
        match self {
            Self::WebDav(c) => c.get_bytes(rel_path).await,
            Self::LocalFolder(c) => c.get_bytes(rel_path),
        }
    }

    pub async fn put_bytes(
        &self,
        rel_path: &str,
        bytes: Vec<u8>,
        content_type: &str,
    ) -> Result<Option<String>> {
        if rel_path.starts_with("_sip/v2/") || rel_path.starts_with("_sip/mobile-v1/keys/") { self.listening_guard(rel_path)?; }
        match self {
            Self::WebDav(c) => c.put_bytes(rel_path, bytes, content_type).await,
            Self::LocalFolder(c) => c.put_bytes(rel_path, bytes),
        }
    }

    pub async fn delete(&self, rel_path: &str) -> Result<()> {
        if rel_path.starts_with("_sip/v2/") || rel_path.starts_with("_sip/mobile-v1/keys/") { self.listening_guard(rel_path)?; }
        match self {
            Self::WebDav(c) => c.delete(rel_path).await,
            Self::LocalFolder(c) => c.delete(rel_path),
        }
    }

    pub async fn put_file_streaming(
        &self,
        rel_path: &str,
        local_path: &Path,
        content_type: &str,
    ) -> Result<Option<String>> {
        self.listening_guard(rel_path)?;
        match self {
            Self::WebDav(c) => c.put_file_streaming(rel_path, local_path, content_type).await,
            Self::LocalFolder(c) => c.put_file_streaming(rel_path, local_path),
        }
    }

    pub async fn get_file_streaming(
        &self,
        rel_path: &str,
        dest_path: &Path,
    ) -> Result<Option<Option<String>>> {
        self.listening_guard(rel_path)?;
        match self {
            Self::WebDav(c) => c.get_file_streaming(rel_path, dest_path).await,
            Self::LocalFolder(c) => c.get_file_streaming(rel_path, dest_path),
        }
    }

    /// Resolve a remote path even if macOS/iOS stored filenames in Unicode NFD while caller uses NFC (or vice versa).
    pub async fn resolve_remote_path_nfc(&self, rel_path: &str) -> Option<String> {
        let clean = rel_path.trim().trim_matches('/');
        if clean.is_empty() {
            return None;
        }
        if let Ok(Some(_)) = self.head(clean).await {
            return Some(clean.to_string());
        }
        let (dir, target_name) = match clean.rsplit_once('/') {
            Some((d, f)) => (d, f),
            None => ("", clean),
        };
        let entries = self.propfind(dir, "1").await.ok()?;
        let found = entries
            .into_iter()
            .find(|e| !e.is_dir && sip_sync_core::remote_paths_equal_nfc(&e.name, target_name))?;
        Some(found.rel_path)
    }
}

fn count_books_in_dir(dir: &Path) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    rd.flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            !name.starts_with('.')
                && e.path().is_file()
                && e.path()
                    .extension()
                    .and_then(|s| s.to_str())
                    .and_then(crate::book_db::supported_book_format)
                    .is_some()
        })
        .count()
}

pub const ICLOUD_CONTAINER_DIR: &str = "iCloud~ai~qiaomu~sip";

pub(crate) fn pick_preferred_icloud_docs_target(cloud_docs: &Path) -> PathBuf {
    let sip_dir = cloud_docs.join("Sip");
    let legacy_dir = cloud_docs.join("SipBooks");
    if sip_dir.join("_sip").is_dir() || count_books_in_dir(&sip_dir) > 0 || sip_dir.is_dir() {
        return sip_dir;
    }
    if legacy_dir.is_dir() {
        return legacy_dir;
    }
    sip_dir
}

fn push_detected_folder(
    found: &mut Vec<DetectedCloudFolder>,
    seen_paths: &mut std::collections::HashSet<String>,
    id: &str,
    label: &str,
    target: PathBuf,
) {
    let path_str = target.to_string_lossy().to_string();
    if !seen_paths.insert(path_str.clone()) {
        return;
    }
    let exists = target.is_dir();
    let book_count = if exists { count_books_in_dir(&target) } else { 0 };
    found.push(DetectedCloudFolder {
        id: id.to_string(),
        label: label.to_string(),
        path: path_str,
        exists,
        book_count,
    });
}

pub fn detect_cloud_folders() -> Vec<DetectedCloudFolder> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let mut found = Vec::new();
    let mut seen_paths = std::collections::HashSet::<String>::new();

    // 1. macOS native iCloud container (if initialized by iOS/iPadOS)
    let mobile_docs = home.join("Library/Mobile Documents");
    let container_root = mobile_docs.join(ICLOUD_CONTAINER_DIR);
    if container_root.is_dir() {
        push_detected_folder(
            &mut found,
            &mut seen_paths,
            "icloud_container",
            "iCloud 云盘 · Sip（专属容器）",
            container_root.join("Documents"),
        );
    }

    // 2. macOS iCloud Drive shared folder (prefer existing Sip / legacy SipBooks, default Sip)
    let cloud_docs = mobile_docs.join("com~apple~CloudDocs");
    if cloud_docs.is_dir() {
        push_detected_folder(
            &mut found,
            &mut seen_paths,
            "icloud",
            "iCloud 云盘",
            pick_preferred_icloud_docs_target(&cloud_docs),
        );
    }

    let mut push_candidate = |id: &str, label: &str, base: PathBuf| {
        if !base.is_dir() {
            return;
        }
        let sip_dir = base.join("Sip");
        let legacy_dir = base.join("SipBooks");
        let target = if legacy_dir.is_dir() && !sip_dir.is_dir() {
            legacy_dir
        } else if sip_dir.is_dir() {
            sip_dir
        } else {
            legacy_dir
        };
        push_detected_folder(&mut found, &mut seen_paths, id, label, target);
    };

    // 2. Nutstore Desktop local sync folder (common non-TCC macOS locations)
    for rel in [
        "Nutstore Files",
        "坚果云",
        "Nutstore Files/我的坚果云",
    ] {
        let cand = home.join(rel);
        if cand.is_dir() {
            push_candidate("nutstore_local", "坚果云本地盘", cand);
            break;
        }
    }

    // 3. macOS CloudStorage providers (OneDrive / Dropbox / Google Drive / Nutstore FileProvider)
    let cloud_storage = home.join("Library/CloudStorage");
    if let Ok(rd) = std::fs::read_dir(&cloud_storage) {
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let lower = name.to_ascii_lowercase();
            if lower.contains("nutstore") || name.contains("坚果云") {
                push_candidate("nutstore_local", "坚果云本地盘", p);
            } else if lower.contains("onedrive") {
                push_candidate("onedrive", "OneDrive", p);
            } else if lower.contains("dropbox") {
                push_candidate("dropbox", "Dropbox", p);
            } else if lower.contains("googledrive") || lower.contains("google drive") {
                push_candidate("googledrive", "Google Drive", p);
            }
        }
    }

    // 4. Classic home-dir Dropbox / OneDrive
    push_candidate("dropbox", "Dropbox", home.join("Dropbox"));
    push_candidate("onedrive", "OneDrive", home.join("OneDrive"));

    // 5. Windows cloud drive roots (OneDrive / iCloud for Windows / Nutstore / Google Drive)
    #[cfg(target_os = "windows")]
    {
        for env_key in ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"] {
            if let Ok(val) = std::env::var(env_key) {
                let p = PathBuf::from(val.trim());
                if p.is_dir() {
                    push_candidate("onedrive", "OneDrive", p);
                }
            }
        }
        push_candidate("icloud_win", "iCloud 云盘", home.join("iCloudDrive"));
        for rel in [
            "Documents\\我的坚果云",
            "Documents\\Nutstore Files",
            "我的坚果云",
            "Nutstore Files",
        ] {
            let cand = home.join(rel);
            if cand.is_dir() {
                push_candidate("nutstore_local", "坚果云本地盘", cand);
                break;
            }
        }
        for drive in ["G:\\My Drive", "G:\\我的云端硬盘"] {
            let p = PathBuf::from(drive);
            if p.is_dir() {
                push_candidate("googledrive", "Google Drive", p);
                break;
            }
        }
    }

    found
}

#[derive(Clone)]
pub struct WebDavClient {
    http: Client,
    base_url: String,
    root_dir: String,
    auth_header: String,
    semaphore: Arc<Semaphore>,
    last_req: Arc<Mutex<Option<Instant>>>,
    pace_ms: u64,
}

pub fn normalize_base_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(anyhow!("请先填写网盘地址"));
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(anyhow!("网盘地址需以 https:// 或 http:// 开头"));
    }
    Ok(trimmed.to_string())
}

pub fn normalize_remote_dir(raw: &str) -> String {
    let mut segs: Vec<&str> = raw
        .trim()
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .collect();
    while segs.last().is_some_and(|s| s.eq_ignore_ascii_case("_sip")) {
        segs.pop();
    }
    if segs.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", segs.join("/"))
    }
}

fn encode_rel_segments(path: &str) -> String {
    path.split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|seg| urlencoding::encode(seg).into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn is_loopback_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://127.0.0.1")
        || lower.starts_with("http://localhost")
        || lower.starts_with("http://[::1]")
}

fn extract_url_path(url: &str) -> String {
    let after_scheme = url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(url);
    match after_scheme.find('/') {
        Some(idx) => {
            let p = &after_scheme[idx..];
            let p = p.split('?').next().unwrap_or(p);
            p.trim_end_matches('/').to_string()
        }
        None => String::new(),
    }
}

fn decode_href_path(href: &str) -> String {
    let path_only = if href.contains("://") {
        extract_url_path(href)
    } else {
        href.split('?').next().unwrap_or(href).to_string()
    };
    let decoded = urlencoding::decode(&path_only)
        .map(|c| c.into_owned())
        .unwrap_or(path_only);
    let trimmed = decoded.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_string()
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    }
}

impl WebDavClient {
    pub fn new(base_url: &str, remote_dir: &str, username: &str, password: &str) -> Result<Self> {
        let base_url = normalize_base_url(base_url)?;
        let mut root_dir = normalize_remote_dir(remote_dir);
        // Prevent double-appending when user pastes full folder URL into base_url (e.g. .../dav/SipBooks + /SipBooks)
        if root_dir != "/" && extract_url_path(&base_url).ends_with(&root_dir) {
            root_dir = "/".to_string();
        }
        let pace_ms = if is_loopback_url(&base_url) { 0 } else { 180 };

        let builder = Client::builder()
            .user_agent("Sip-WebDAV/1.0 (macOS)")
            .redirect(reqwest::redirect::Policy::none())
            .http1_only()
            .no_gzip()
            .no_brotli()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(180))
            .timeout(Duration::from_secs(900))
            .pool_max_idle_per_host(2);
        let http = crate::http_client::build_with_proxy(builder)?;

        let auth_header = if !username.trim().is_empty() || !password.is_empty() {
            let token = B64.encode(format!("{}:{}", username.trim(), password));
            format!("Basic {token}")
        } else {
            String::new()
        };

        Ok(Self {
            http,
            base_url,
            root_dir,
            auth_header,
            semaphore: Arc::new(Semaphore::new(2)),
            last_req: Arc::new(Mutex::new(None)),
            pace_ms,
        })
    }

    pub fn root_url(&self) -> String {
        let root_enc = encode_rel_segments(&self.root_dir);
        if root_enc.is_empty() {
            self.base_url.clone()
        } else {
            format!("{}/{}", self.base_url, root_enc)
        }
    }

    pub fn build_url(&self, rel_path: &str, trailing_slash: bool) -> String {
        let root_enc = encode_rel_segments(&self.root_dir);
        let rel_enc = encode_rel_segments(rel_path);
        let mut out = self.base_url.clone();
        if !root_enc.is_empty() {
            out.push('/');
            out.push_str(&root_enc);
        }
        if !rel_enc.is_empty() {
            out.push('/');
            out.push_str(&rel_enc);
        }
        if trailing_slash && !out.ends_with('/') {
            out.push('/');
        }
        out
    }

    async fn pace(&self) {
        if self.pace_ms == 0 {
            return;
        }
        let mut guard = self.last_req.lock().await;
        if let Some(prev) = *guard {
            let elapsed = prev.elapsed();
            let target = Duration::from_millis(self.pace_ms);
            if elapsed < target {
                tokio::time::sleep(target - elapsed).await;
            }
        }
        *guard = Some(Instant::now());
    }

    async fn send_with_retry(
        &self,
        method: Method,
        url: &str,
        extra_headers: &[(&str, &str)],
        body: Option<Vec<u8>>,
    ) -> Result<reqwest::Response> {
        let _permit = self
            .semaphore
            .acquire()
            .await
            .map_err(|_| anyhow!("WebDAV 并发调度器已关闭"))?;

        let max_retries = 4u32;
        let mut attempt = 0u32;

        loop {
            self.pace().await;

            let mut req = self.http.request(method.clone(), url);
            if !self.auth_header.is_empty() {
                req = req.header("Authorization", &self.auth_header);
            }
            for (k, v) in extra_headers {
                req = req.header(*k, *v);
            }
            if let Some(ref payload) = body {
                req = req.body(payload.clone());
            }

            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    if status == StatusCode::UNAUTHORIZED {
                        return Err(anyhow!("账号或密码不对，请检查（坚果云需填写网页版生成的「应用密码」）"));
                    }
                    if status == StatusCode::TOO_MANY_REQUESTS
                        || status == StatusCode::SERVICE_UNAVAILABLE
                    {
                        attempt += 1;
                        if attempt > max_retries {
                            return Err(anyhow!(
                                "网盘请求过于频繁（{}），请稍后再试",
                                status.as_u16()
                            ));
                        }
                        let retry_secs = resp
                            .headers()
                            .get("Retry-After")
                            .and_then(|v| v.to_str().ok())
                            .and_then(|s| s.trim().parse::<u64>().ok())
                            .unwrap_or_else(|| if self.pace_ms == 0 { 1 } else { 2u64.pow(attempt) })
                            .min(30);
                        let sleep_dur = if self.pace_ms == 0 {
                            Duration::from_millis(60 * u64::from(attempt))
                        } else {
                            Duration::from_secs(retry_secs)
                        };
                        tokio::time::sleep(sleep_dur).await;
                        continue;
                    }
                    return Ok(resp);
                }
                Err(err) => {
                    attempt += 1;
                    if attempt > max_retries {
                        return Err(anyhow!("WebDAV 网络请求失败：{err}"));
                    }
                    let sleep_dur = if self.pace_ms == 0 {
                        Duration::from_millis(50)
                    } else {
                        Duration::from_secs(2u64.pow(attempt).min(16))
                    };
                    tokio::time::sleep(sleep_dur).await;
                }
            }
        }
    }

    pub async fn ensure_root_dir(&self) -> Result<bool> {
        let segs: Vec<&str> = self
            .root_dir
            .split('/')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if segs.is_empty() {
            return Ok(false);
        }
        let mut created = false;
        let mut cur = self.base_url.clone();
        for seg in segs {
            cur.push('/');
            cur.push_str(&urlencoding::encode(seg));
            let resp = self
                .send_with_retry(Method::from_bytes(b"MKCOL")?, &format!("{cur}/"), &[], None)
                .await?;
            match resp.status() {
                StatusCode::CREATED | StatusCode::OK | StatusCode::NO_CONTENT => created = true,
                StatusCode::METHOD_NOT_ALLOWED
                | StatusCode::MOVED_PERMANENTLY
                | StatusCode::FOUND
                | StatusCode::CONFLICT => {}
                s if s.is_success() => created = true,
                StatusCode::FORBIDDEN => {
                    // Some providers (e.g. Nutstore root) return 403 on MKCOL if dir already exists
                }
                other => {
                    return Err(anyhow!(
                        "创建远程目录 {} 失败（HTTP {}）",
                        self.root_dir,
                        other.as_u16()
                    ));
                }
            }
        }
        Ok(created)
    }

    pub async fn ensure_dir(&self, rel_dir: &str) -> Result<()> {
        let segs: Vec<&str> = rel_dir
            .split('/')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let mut acc = String::new();
        for seg in segs {
            if !acc.is_empty() {
                acc.push('/');
            }
            acc.push_str(seg);
            let url = self.build_url(&acc, true);
            let resp = self
                .send_with_retry(Method::from_bytes(b"MKCOL")?, &url, &[], None)
                .await?;
            match resp.status() {
                StatusCode::CREATED
                | StatusCode::OK
                | StatusCode::NO_CONTENT
                | StatusCode::METHOD_NOT_ALLOWED
                | StatusCode::MOVED_PERMANENTLY
                | StatusCode::FOUND
                | StatusCode::CONFLICT => {}
                s if s.is_success() => {}
                other => {
                    return Err(anyhow!(
                        "创建 WebDAV 目录 /{acc} 失败（HTTP {}）",
                        other.as_u16()
                    ));
                }
            }
        }
        Ok(())
    }

    pub async fn test_connection(&self) -> Result<WebDavTestResult> {
        let started = Instant::now();
        let mut root_created = false;
        let entries = match self.propfind("", "1").await {
            Ok(list) => list,
            Err(first_err) => {
                // If root_dir doesn't exist yet (404, or 409 on Nutstore), create it once then retry PROPFIND.
                let err_text = format!("{first_err:#}");
                if err_text.contains("404") || err_text.contains("409") || err_text.contains("不存在") {
                    root_created = self.ensure_root_dir().await?;
                    self.propfind("", "1").await?
                } else {
                    return Err(first_err);
                }
            }
        };
        Ok(WebDavTestResult {
            latency_ms: started.elapsed().as_millis() as u64,
            root_created,
            entries,
        })
    }

    pub async fn propfind(&self, rel_path: &str, depth: &str) -> Result<Vec<WebDavEntry>> {
        let url = self.build_url(rel_path, true);
        let xml_body = br#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getetag/>
    <d:getlastmodified/>
  </d:prop>
</d:propfind>"#
            .to_vec();

        let resp = self
            .send_with_retry(
                Method::from_bytes(b"PROPFIND")?,
                &url,
                &[
                    ("Depth", depth),
                    ("Content-Type", "application/xml; charset=utf-8"),
                ],
                Some(xml_body),
            )
            .await?;

        let status = resp.status();
        if status == StatusCode::NOT_FOUND || status == StatusCode::CONFLICT {
            return Err(anyhow!(
                "找不到这个同步文件夹（{}），请检查网盘地址和文件夹名",
                status.as_u16()
            ));
        }
        if status == StatusCode::FORBIDDEN {
            return Err(anyhow!("没有权限访问该文件夹（403），请检查账号权限或应用密码"));
        }
        if status != StatusCode::MULTI_STATUS && !status.is_success() {
            return Err(anyhow!("无法读取网盘目录（状态码 {}），请检查网盘地址是否正确", status.as_u16()));
        }

        let text = resp.text().await?;
        let base_decoded_path = decode_href_path(&self.root_url());
        let target_decoded_path = decode_href_path(&url);
        parse_propfind_xml(&text, &base_decoded_path, &target_decoded_path)
    }

    pub async fn head(&self, rel_path: &str) -> Result<Option<WebDavHead>> {
        let url = self.build_url(rel_path, false);
        let resp = self.send_with_retry(Method::HEAD, &url, &[], None).await?;
        let status = resp.status();
        // Nutstore WebDAV returns 409 Conflict (instead of 404) when a parent folder or target file doesn't exist yet.
        if status == StatusCode::NOT_FOUND || status == StatusCode::CONFLICT {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(anyhow!(
                "HEAD {rel_path} 失败（HTTP {}）",
                status.as_u16()
            ));
        }
        let etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let content_length = resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<i64>().ok());
        Ok(Some(WebDavHead {
            etag,
            content_length,
        }))
    }

    pub(super) async fn check_file(&self, path: &str) -> Result<Option<Vec<u8>>> {
        let url = self.build_url(path, false);
        let mut response = self.send_with_retry(Method::GET, &url, &[], None).await?;
        if matches!(response.status().as_u16(), 404 | 409) { return Ok(None) }
        anyhow::ensure!(response.status().is_success(), "读取测试进度失败");
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            anyhow::ensure!(bytes.len() + chunk.len() <= 4096, "测试进度过大");
            bytes.extend_from_slice(&chunk);
        }
        Ok(Some(bytes))
    }

    pub async fn get_bytes(&self, rel_path: &str) -> Result<Option<(Vec<u8>, Option<String>)>> {
        let url = self.build_url(rel_path, false);
        let resp = self.send_with_retry(Method::GET, &url, &[], None).await?;
        let status = resp.status();
        // Nutstore WebDAV returns 409 Conflict (instead of 404) when a parent folder or target file doesn't exist yet.
        if status == StatusCode::NOT_FOUND || status == StatusCode::CONFLICT {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(anyhow!("下载 {rel_path} 失败（HTTP {}）", status.as_u16()));
        }
        let etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let bytes = resp.bytes().await?.to_vec();
        Ok(Some((bytes, etag)))
    }

    pub async fn put_bytes(
        &self,
        rel_path: &str,
        bytes: Vec<u8>,
        content_type: &str,
    ) -> Result<Option<String>> {
        let url = self.build_url(rel_path, false);
        let mut resp = self
            .send_with_retry(
                Method::PUT,
                &url,
                &[("Content-Type", content_type)],
                Some(bytes.clone()),
            )
            .await?;
        // Auto-create missing parent directories if server replies 409 Conflict (Nutstore) or 404 Not Found (Nextcloud/SabreDAV).
        if matches!(resp.status(), StatusCode::CONFLICT | StatusCode::NOT_FOUND) {
            let _ = self.ensure_root_dir().await;
            if let Some((parent, _)) = rel_path.rsplit_once('/') {
                if !parent.trim().is_empty() {
                    let _ = self.ensure_dir(parent).await;
                }
            }
            resp = self
                .send_with_retry(
                    Method::PUT,
                    &url,
                    &[("Content-Type", content_type)],
                    Some(bytes),
                )
                .await?;
        }
        let status = resp.status();
        if !status.is_success() {
            return Err(anyhow!("上传 {rel_path} 失败（HTTP {}）", status.as_u16()));
        }
        let etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Ok(etag)
    }

    pub async fn delete(&self, rel_path: &str) -> Result<()> {
        let url = self.build_url(rel_path, false);
        let resp = self.send_with_retry(Method::DELETE, &url, &[], None).await?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND || status == StatusCode::CONFLICT || status.is_success() {
            return Ok(());
        }
        Err(anyhow!("删除 {rel_path} 失败（HTTP {}）", status.as_u16()))
    }

    /// Stream a local file via HTTP PUT without buffering the entire file in memory.
    pub async fn put_file_streaming(
        &self,
        rel_path: &str,
        local_path: &Path,
        content_type: &str,
    ) -> Result<Option<String>> {
        let _permit = self
            .semaphore
            .acquire()
            .await
            .map_err(|_| anyhow!("WebDAV 并发调度器已关闭"))?;
        let url = self.build_url(rel_path, false);
        let file_len = tokio::fs::metadata(local_path).await?.len();

        let send_once = || async {
            self.pace().await;
            let file = tokio::fs::File::open(local_path).await?;
            let body = reqwest::Body::wrap_stream(FramedReadBytes::new(file));
            let mut req = self
                .http
                .request(Method::PUT, &url)
                .header("Content-Type", content_type)
                .header("Content-Length", file_len.to_string())
                .body(body);
            if !self.auth_header.is_empty() {
                req = req.header("Authorization", &self.auth_header);
            }
            req.send().await.map_err(|e| anyhow!("WebDAV 流式上传失败：{e}"))
        };

        let mut resp = send_once().await?;
        if matches!(resp.status(), StatusCode::CONFLICT | StatusCode::NOT_FOUND) {
            drop(_permit);
            let _ = self.ensure_root_dir().await;
            if let Some((parent, _)) = rel_path.rsplit_once('/') {
                if !parent.trim().is_empty() {
                    let _ = self.ensure_dir(parent).await;
                }
            }
            let _permit2 = self
                .semaphore
                .acquire()
                .await
                .map_err(|_| anyhow!("WebDAV 并发调度器已关闭"))?;
            self.pace().await;
            let file = tokio::fs::File::open(local_path).await?;
            let body = reqwest::Body::wrap_stream(FramedReadBytes::new(file));
            let mut req = self
                .http
                .request(Method::PUT, &url)
                .header("Content-Type", content_type)
                .header("Content-Length", file_len.to_string())
                .body(body);
            if !self.auth_header.is_empty() {
                req = req.header("Authorization", &self.auth_header);
            }
            resp = req.send().await.map_err(|e| anyhow!("WebDAV 流式上传失败：{e}"))?;
        }
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err(anyhow!("账号或密码不对，请检查（坚果云需填写网页版生成的「应用密码」）"));
        }
        if !status.is_success() {
            return Err(anyhow!("流式上传 {rel_path} 失败（HTTP {}）", status.as_u16()));
        }
        let etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Ok(etag)
    }

    /// Stream a remote file directly to disk via temp file + atomic rename.
    pub async fn get_file_streaming(
        &self,
        rel_path: &str,
        dest_path: &Path,
    ) -> Result<Option<Option<String>>> {
        use tokio::io::AsyncWriteExt;
        let url = self.build_url(rel_path, false);
        let mut resp = self.send_with_retry(Method::GET, &url, &[], None).await?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND || status == StatusCode::CONFLICT {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(anyhow!("流式下载 {rel_path} 失败（HTTP {}）", status.as_u16()));
        }
        let etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(parent) = dest_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let tmp_path = dest_path.with_extension("sip_tmp");
        let mut out = tokio::fs::File::create(&tmp_path).await?;
        while let Some(chunk) = resp.chunk().await? {
            out.write_all(&chunk).await?;
        }
        out.flush().await?;
        drop(out);
        tokio::fs::rename(&tmp_path, dest_path).await?;
        Ok(Some(etag))
    }
}

struct FramedReadBytes {
    file: tokio::fs::File,
}

impl FramedReadBytes {
    fn new(file: tokio::fs::File) -> Self {
        Self { file }
    }
}

impl futures_core::Stream for FramedReadBytes {
    type Item = Result<Vec<u8>, std::io::Error>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        use tokio::io::AsyncRead;
        let mut buf = vec![0u8; 64 * 1024];
        let mut read_buf = tokio::io::ReadBuf::new(&mut buf);
        match std::pin::Pin::new(&mut self.file).poll_read(cx, &mut read_buf) {
            std::task::Poll::Ready(Ok(())) => {
                let n = read_buf.filled().len();
                if n == 0 {
                    std::task::Poll::Ready(None)
                } else {
                    buf.truncate(n);
                    std::task::Poll::Ready(Some(Ok(buf)))
                }
            }
            std::task::Poll::Ready(Err(e)) => std::task::Poll::Ready(Some(Err(e))),
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    }
}

fn parse_propfind_xml(
    xml: &str,
    root_path: &str,
    queried_path: &str,
) -> Result<Vec<WebDavEntry>> {
    let doc = roxmltree::Document::parse(xml)
        .map_err(|e| anyhow!("解析 WebDAV PROPFIND 响应失败：{e}"))?;
    let root_norm = root_path.trim_end_matches('/');
    let queried_norm = queried_path.trim_end_matches('/');
    let mut entries = Vec::new();

    for node in doc.descendants().filter(|n| n.is_element() && n.tag_name().name() == "response") {
        let Some(href_raw) = node
            .children()
            .find(|c| c.is_element() && c.tag_name().name() == "href")
            .and_then(|c| c.text())
        else {
            continue;
        };
        let href_decoded = decode_href_path(href_raw);
        let href_norm = href_decoded.trim_end_matches('/');
        // Skip the directory itself
        if href_norm == queried_norm {
            continue;
        }

        let mut is_dir = href_raw.ends_with('/');
        let mut size = 0i64;
        let mut etag = None;
        let mut last_modified = None;

        for propstat in node
            .children()
            .filter(|c| c.is_element() && c.tag_name().name() == "propstat")
        {
            let status_ok = propstat
                .children()
                .find(|c| c.is_element() && c.tag_name().name() == "status")
                .and_then(|c| c.text())
                .map(|t| t.contains(" 200 "))
                .unwrap_or(true);
            if !status_ok {
                continue;
            }
            if let Some(prop) = propstat
                .children()
                .find(|c| c.is_element() && c.tag_name().name() == "prop")
            {
                for field in prop.children().filter(|c| c.is_element()) {
                    match field.tag_name().name() {
                        "resourcetype" => {
                            if field
                                .children()
                                .any(|c| c.is_element() && c.tag_name().name() == "collection")
                            {
                                is_dir = true;
                            }
                        }
                        "getcontentlength" => {
                            if let Some(t) = field.text() {
                                if let Ok(v) = t.trim().parse::<i64>() {
                                    size = v;
                                }
                            }
                        }
                        "getetag" => {
                            if let Some(t) = field.text() {
                                let clean = t.trim();
                                if !clean.is_empty() {
                                    etag = Some(clean.to_string());
                                }
                            }
                        }
                        "getlastmodified" => {
                            if let Some(t) = field.text() {
                                let clean = t.trim();
                                if !clean.is_empty() {
                                    last_modified = Some(clean.to_string());
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }

        let rel = if !root_norm.is_empty() && href_norm.starts_with(root_norm) {
            href_norm[root_norm.len()..].trim_start_matches('/').to_string()
        } else {
            href_norm.trim_start_matches('/').to_string()
        };
        if rel.is_empty() {
            continue;
        }
        let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
        entries.push(WebDavEntry {
            name,
            rel_path: rel,
            is_dir,
            size,
            etag,
            last_modified,
        });
    }

    Ok(entries)
}

#[cfg(test)]
mod icloud_unit_tests {
    use super::*;

    #[test]
    fn placeholder_entries_are_normalized_and_deduplicated() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".manifest.json.icloud"), b"ph").unwrap();
        std::fs::write(dir.path().join(".book.epub.icloud"), b"ph").unwrap();
        std::fs::write(dir.path().join("book.epub"), b"EPUB").unwrap();
        std::fs::write(dir.path().join("_sip_tmp_123"), b"tmp").unwrap();

        let client = LocalSyncClient::new(&dir.path().to_string_lossy()).unwrap();
        let entries = client.propfind("", "1").unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["book.epub", "manifest.json"]);

        let book = entries.iter().find(|e| e.name == "book.epub").unwrap();
        assert_eq!(book.size, 4, "materialized file must win over placeholder");

        let ph_head = client
            .head("manifest.json")
            .unwrap()
            .expect("placeholder head must not be None");
        assert!(ph_head.etag.unwrap_or_default().starts_with("\"icloud-ph-"));
        assert!(ph_head.content_length.is_none());

        let err = client.get_bytes("manifest.json").unwrap_err();
        assert!(err.to_string().contains("iCloud 正在下载"));
    }

    #[test]
    fn preferred_icloud_docs_target_preserves_legacy_sipbooks() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path();
        assert_eq!(pick_preferred_icloud_docs_target(docs), docs.join("Sip"));

        std::fs::create_dir_all(docs.join("SipBooks")).unwrap();
        assert_eq!(
            pick_preferred_icloud_docs_target(docs),
            docs.join("SipBooks")
        );

        std::fs::create_dir_all(docs.join("Sip/_sip")).unwrap();
        assert_eq!(pick_preferred_icloud_docs_target(docs), docs.join("Sip"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_icloud_ffi_roundtrip_on_temp_dir() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.txt");
        let dst = dir.path().join("nested/dst.txt");
        let out = dir.path().join("out.txt");
        std::fs::write(&src, b"hello-icloud-coordinator").unwrap();

        macos_icloud_ffi::write_from(&src, &dst).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"hello-icloud-coordinator");

        let found = macos_icloud_ffi::read_to(&dst, &out, 2000).unwrap();
        assert!(found);
        assert_eq!(std::fs::read(&out).unwrap(), b"hello-icloud-coordinator");

        let listed = macos_icloud_ffi::list_dir(&dir.path().join("nested")).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "dst.txt");
        assert!(!listed[0].is_placeholder);

        macos_icloud_ffi::delete_file(&dst).unwrap();
        assert!(!dst.exists());
    }
}
