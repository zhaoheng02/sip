//! [INPUT]: 固定清单、共享下载器、内置 Pokka/Mili 和外部 sherpa-onnx C-API/CLI 运行时。
//! [OUTPUT]: 按模型报告就绪状态，支持自定义存储位置、从缓存或本机目录导入 Pokka Mini、Pokka Q8 和 MiliTTS、下载、移除、melo/kokoro 常驻 C-API 进程内推理（120s 空闲卸载）、synthesize_raw_pcm 及统一韵律处理的 WAV 合成。
//! [POS]: 统一桌面和浏览器的本机朗读。只有旧模型下载运行程序。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
#[path = "tts_storage.rs"]
pub mod storage;
#[path = "local_tts_import.rs"]
pub mod local_import;
#[path = "pokka.rs"]
mod pokka;
pub(crate) fn reset_pokka_engine() { pokka::reset_engine(); }
const POKKA: &str = "pokka";
const FULL: &str = "pokka-full";
const MILI: &str = "mili";

fn is_in_process(id: &str) -> bool { matches!(id, POKKA | FULL | MILI) }
use crate::{asr, net, tts_prosody};
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::ffi::{c_char, c_void, CString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

const SHERPA_VERSION: &str = "v1.13.8";
const SILENCE_SCALE: f32 = 0.08;
const IDLE_EVICT_SECS: u64 = 120;
const MANIFEST: &str = include_str!("local_tts_models.json");

#[derive(Deserialize)]
struct ModelFiles { repo: String, revision: String, files: Vec<FileSpec> }

#[derive(Deserialize, Clone)]
struct FileSpec {
    path: String,
    size: u64,
    /// Hugging Face LFS files: SHA-256 of the content.
    #[serde(default)]
    sha256: Option<String>,
    /// Plain git files: the git blob id, `sha1("blob <len>\0" + content)`.
    #[serde(default)]
    sha1: Option<String>,
}

fn manifest(id: &str) -> Result<ModelFiles> {
    if id == FULL { return Ok(serde_json::from_str(include_str!("pokka_q8.json"))?); }
    if id == POKKA { return Ok(serde_json::from_str(include_str!("pokka_mini.json"))?); }
    let mut all: std::collections::HashMap<String, ModelFiles> = serde_json::from_str(MANIFEST)?;
    all.remove(id).ok_or_else(|| anyhow!("未知的本地语音模型：{}", id))
}

/// The sherpa-onnx release archive for this machine and its SHA-256 (from the GitHub release).
fn sherpa_asset() -> Option<(&'static str, &'static str)> {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some(("osx-arm64-shared", "b10e5c7e2c30ea03de9c442655d14860d9edc475c6251d58a8f5f06e913a1d56"))
    } else if cfg!(target_os = "macos") {
        Some(("osx-x64-shared", "54aad64acee9d2d596535a6080d6f22602a720af5460e1d50461b1e1b06bee40"))
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some(("linux-aarch64-shared-cpu", "4e3734f82bc1379fd91f219f5869c7e9d03b7a4f7561907d8abca4849c51a789"))
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some(("linux-x64-shared", "c0bdb7907d3a74bba1d55d22bf4d9fa75586cf1530614ebe88a27b9118e015c4"))
    } else {
        // Windows: the command-line build reads its text from ANSI argv, so Chinese would arrive garbled.
        None
    }
}

pub fn supported() -> bool { cfg!(any(target_arch = "aarch64", target_arch = "x86_64")) }

pub fn supported_model(id: &str) -> bool {
    match id {
        POKKA | FULL | MILI => supported(),
        "melo" | "kokoro" => sherpa_asset().is_some(),
        _ => false,
    }
}

fn runtime_dir(data: &Path) -> PathBuf { data.join("bin").join(format!("sherpa-onnx-{SHERPA_VERSION}")) }
fn runtime_bin(data: &Path) -> PathBuf { runtime_dir(data).join("bin").join("sherpa-onnx-offline-tts") }
pub fn models_dir(data: &Path) -> PathBuf {
    storage::selected(data).unwrap_or_else(|| data.to_owned()).join("tts-models")
}
fn model_dir(data: &Path, id: &str) -> PathBuf { models_dir(data).join(id) }
fn done_marker(data: &Path, id: &str) -> PathBuf { model_dir(data, id).join(".complete") }

fn c_api_lib(data: &Path) -> PathBuf {
    let dir = runtime_dir(data).join("lib");
    if cfg!(target_os = "macos") {
        dir.join("libsherpa-onnx-c-api.dylib")
    } else if cfg!(target_os = "windows") {
        let in_lib = dir.join("sherpa-onnx-c-api.dll");
        if in_lib.is_file() { in_lib } else { runtime_dir(data).join("bin").join("sherpa-onnx-c-api.dll") }
    } else {
        dir.join("libsherpa-onnx-c-api.so")
    }
}

fn onnxruntime_lib(data: &Path) -> PathBuf {
    let dir = runtime_dir(data).join("lib");
    if cfg!(target_os = "macos") {
        dir.join("libonnxruntime.dylib")
    } else if cfg!(target_os = "windows") {
        dir.join("onnxruntime.dll")
    } else {
        dir.join("libonnxruntime.so")
    }
}

fn runtime_ready(data: &Path) -> bool { runtime_bin(data).is_file() || c_api_lib(data).is_file() }
fn installed_manifest(data: &Path, id: &str) -> Option<ModelFiles> {
    if !is_in_process(id) { return None; }
    let dir = storage::root(data).ok()?.join("tts-models").join(id);
    let revision = std::fs::read_to_string(dir.join(".complete")).ok()?;
    let mut m = manifest(id).ok()?;
    if id == POKKA && m.revision != revision {
        m = local_import::mini_q8().ok()?;
    }
    (m.revision == revision && m.files.iter().all(|f|
        file_ok_by_size(&dir.join(&f.path), f.size)
    )).then_some(m)
}

fn bundled_mili_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(override_dir) = std::env::var_os("SIP_MILI_BUNDLE_DIR").filter(|s| !s.is_empty()) {
        candidates.push(PathBuf::from(override_dir));
    }
    if let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_owned))
    {
        if cfg!(target_os = "macos") {
            candidates.push(exe_dir.join("../Resources/mili-tts"));
        } else {
            candidates.push(exe_dir.join("mili-tts"));
            candidates.push(exe_dir.join("../share/sip/mili-tts"));
        }
    }
    candidates
}

fn dir_matches_manifest(dir: &Path, m: &ModelFiles) -> bool {
    if !dir.is_dir() {
        return false;
    }
    if let Ok(rev) = std::fs::read_to_string(dir.join(".complete")) {
        if rev.trim() != m.revision {
            return false;
        }
    }
    m.files.iter().all(|f| file_ok_by_size(&dir.join(&f.path), f.size))
}

pub fn bundled_mili_dir() -> Option<PathBuf> {
    let m = manifest(MILI).ok()?;
    bundled_mili_candidates()
        .into_iter()
        .find(|dir| dir_matches_manifest(dir, &m))
}

fn resolve_mili_dir_with_bundle(data: &Path, bundle: Option<PathBuf>) -> Option<PathBuf> {
    if installed_manifest(data, MILI).is_some() {
        return Some(storage::root(data).ok()?.join("tts-models").join(MILI));
    }
    bundle
}

pub fn resolve_mili_dir(data: &Path) -> Option<PathBuf> {
    resolve_mili_dir_with_bundle(data, bundled_mili_dir())
}

pub fn manifest_revision(id: &str) -> Option<String> {
    manifest(id).ok().map(|m| m.revision)
}

pub fn model_ready(data: &Path, id: &str) -> bool {
    if !supported_model(id) { return false; }
    if id == MILI { return resolve_mili_dir(data).is_some(); }
    if !is_in_process(id) { return runtime_ready(data) && storage::root(data).is_ok() && done_marker(data, id).is_file(); }
    installed_manifest(data, id).is_some()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelState {
    pub id: String,
    pub installed: bool,
    /// True when the model is served from the read-only app bundle with no user override copy.
    #[serde(default)]
    pub bundled: bool,
    /// Download size of the model's files (not counting the ~20 MB runtime).
    pub bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub supported: bool,
    pub runtime: bool,
    pub models: Vec<ModelState>,
}

pub fn status(data: &Path) -> Status {
    let bundled_mili = bundled_mili_dir();
    let models = [POKKA, MILI, "melo", "kokoro", FULL].iter().filter(|id| supported_model(id)).map(|id| {
        let user_installed = installed_manifest(data, id);
        let is_bundled = *id == MILI && user_installed.is_none() && bundled_mili.is_some();
        let installed = if *id == MILI {
            user_installed.is_some() || is_bundled
        } else if is_in_process(id) {
            user_installed.is_some()
        } else {
            model_ready(data, id)
        };
        ModelState {
            id: id.to_string(),
            installed,
            bundled: is_bundled,
            bytes: user_installed.or_else(|| manifest(id).ok())
                .map(|m| m.files.iter().map(|f| f.size).sum()).unwrap_or(0),
        }
    }).collect();
    Status { supported: supported(), runtime: runtime_ready(data), models }
}

pub fn delete(data: &Path, id: &str) -> Result<()> {
    manifest(id)?;
    let dir = storage::root(data)?.join("tts-models").join(id);
    if matches!(id, POKKA | FULL) { pokka::unload(&dir); }
    if id == MILI { crate::mili_tts::clear_cache(); }
    if !is_in_process(id) {
        let _ = WORKER_TX.send(WorkerCmd::Evict {
            data: data.to_path_buf(),
            model: id.to_string(),
        });
    }
    if dir.exists() { std::fs::remove_dir_all(dir)?; }
    Ok(())
}

/// Downloads whatever is missing for `id` (runtime and model files), reporting (received, total) bytes.
pub async fn install(data: &Path, id: &str, cancel: Arc<AtomicBool>, mirror_first: bool, mut progress: impl FnMut(u64, Option<u64>)) -> Result<()> {
    anyhow::ensure!(supported_model(id), "这个系统暂不支持该语音模型");
    anyhow::ensure!(!cancel.load(Ordering::Relaxed), "已取消");
    let dir = storage::root(data)?.join("tts-models").join(id);
    // Recheck the installed variant instead of replacing a local Q8 import with Web.
    let m = match installed_manifest(data, id) {
        Some(m) => m,
        None => manifest(id)?,
    };
    let mut missing = Vec::new();
    for f in &m.files {
        anyhow::ensure!(!cancel.load(Ordering::Relaxed), "已取消");
        let path = dir.join(&f.path);
        let mut ready = file_ok_by_size(&path, f.size);
        if ready && is_in_process(id) {
            let expected = f.sha256.clone();
            ready = tokio::task::spawn_blocking(move || {
                let mut hash = Sha256::new();
                std::fs::File::open(&path).and_then(|mut fp| std::io::copy(&mut fp, &mut hash)).is_ok()
                    && Some(hex::encode(hash.finalize())) == expected
            }).await?;
            if !ready { std::fs::remove_file(dir.join(&f.path))?; }
        }
        if !ready { missing.push(f.clone()); }
    }
    if !missing.is_empty() && is_in_process(id) {
        if matches!(id, POKKA | FULL) { pokka::unload(&dir); }
        if id == MILI { crate::mili_tts::clear_cache(); }
        let marker = dir.join(".complete");
        if marker.exists() { std::fs::remove_file(marker)?; }
    }
    let model_total: u64 = missing.iter().map(|f| f.size).sum();
    let need_runtime = !is_in_process(id) && !runtime_ready(data);
    let runtime_guess: u64 = if need_runtime { 22 * 1024 * 1024 } else { 0 };
    let total = model_total + runtime_guess;
    let mut base = 0u64;

    if need_runtime {
        let (asset, asset_sha) = sherpa_asset().ok_or_else(|| anyhow!("缺少朗读程序"))?;
        install_runtime(data, asset, asset_sha, &cancel, |got, _| progress(got.min(runtime_guess), Some(total))).await?;
        base = runtime_guess;
    }

    let counter = Arc::new(AtomicU64::new(0));
    let hosts: [&str; 2] = if mirror_first { ["hf-mirror.com", "huggingface.co"] } else { ["huggingface.co", "hf-mirror.com"] };
    let jobs = missing.into_iter().map(|f| {
        let (dest, counter, cancel) = (dir.join(&f.path), counter.clone(), cancel.clone());
        let (repo, rev) = (m.repo.clone(), m.revision.clone());
        async move { fetch_file(&repo, &rev, &f, &dest, hosts, &counter, &cancel).await }
    });
    let mut stream = futures_util::stream::iter(jobs).buffer_unordered(6);
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(250));
    loop {
        tokio::select! {
            next = stream.next() => match next {
                Some(Ok(())) => {}
                Some(Err(e)) => return Err(e),
                None => break,
            },
            _ = tick.tick() => {
                anyhow::ensure!(!cancel.load(Ordering::Relaxed), "已取消");
                progress(base + counter.load(Ordering::Relaxed), Some(total));
            },
        }
    }
    anyhow::ensure!(!cancel.load(Ordering::Relaxed), "已取消");
    let version = if is_in_process(id) { m.revision.as_str() } else { SHERPA_VERSION };
    std::fs::write(dir.join(".complete"), version)?;
    if id == MILI {
        let legacy = dir.join("mili-tts-zh");
        if legacy.exists() {
            let _ = std::fs::remove_dir_all(legacy);
        }
    }
    progress(total, Some(total));
    Ok(())
}

fn file_ok_by_size(p: &Path, size: u64) -> bool { std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() == size) }

async fn fetch_file(repo: &str, rev: &str, f: &FileSpec, dest: &Path, hosts: [&str; 2], counter: &AtomicU64, cancel: &AtomicBool) -> Result<()> {
    let mut err = anyhow!("下载失败");
    for host in hosts {
        let url = format!("https://{host}/{repo}/resolve/{rev}/{}", f.path);
        match fetch_once(&url, f, dest, counter, cancel).await {
            Ok(()) => return Ok(()),
            Err(e) if cancel.load(Ordering::Relaxed) => return Err(e),
            Err(e) => err = e,
        }
    }
    Err(anyhow!("下载 {} 失败：{}", f.path, err))
}

async fn fetch_once(url: &str, f: &FileSpec, dest: &Path, counter: &AtomicU64, cancel: &AtomicBool) -> Result<()> {
    let res = net::client().get(url).send().await?;
    if !res.status().is_success() { return Err(anyhow!("HTTP {}", res.status().as_u16())); }
    if let Some(dir) = dest.parent() { tokio::fs::create_dir_all(dir).await?; }
    let part = dest.with_file_name(format!("{}.part", dest.file_name().and_then(|n| n.to_str()).unwrap_or("file")));
    let mut file = tokio::fs::File::create(&part).await?;
    let mut sha256 = Sha256::new();
    let mut sha1 = Sha1::new();
    sha1.update(format!("blob {}\0", f.size).as_bytes());
    let mut got = 0u64;
    let mut stream = res.bytes_stream();
    let result: Result<()> = async {
        while let Some(chunk) = stream.next().await {
            if cancel.load(Ordering::Relaxed) { return Err(anyhow!("已取消")); }
            let chunk = chunk?;
            anyhow::ensure!(got + chunk.len() as u64 <= f.size, "文件超过清单大小");
            file.write_all(&chunk).await?;
            if f.sha256.is_some() { sha256.update(&chunk); } else { sha1.update(&chunk); }
            got += chunk.len() as u64;
            counter.fetch_add(chunk.len() as u64, Ordering::Relaxed);
        }
        file.flush().await?;
        if got != f.size { return Err(anyhow!("文件大小不对")); }
        let ok = match (&f.sha256, &f.sha1) {
            (Some(want), _) => hex::encode(sha256.clone().finalize()) == *want,
            (None, Some(want)) => hex::encode(sha1.clone().finalize()) == *want,
            _ => true,
        };
        if !ok { return Err(anyhow!("文件校验失败")); }
        Ok(())
    }.await;
    drop(file);
    if let Err(e) = result {
        counter.fetch_sub(got, Ordering::Relaxed);
        let _ = tokio::fs::remove_file(&part).await;
        return Err(e);
    }
    tokio::fs::rename(&part, dest).await?;
    Ok(())
}

async fn install_runtime(data: &Path, asset: &str, sha: &str, cancel: &AtomicBool, progress: impl FnMut(u64, Option<u64>)) -> Result<()> {
    let name = format!("sherpa-onnx-{SHERPA_VERSION}-{asset}.tar.bz2");
    let archive = data.join("bin").join(&name);
    let url = format!("https://github.com/k2-fsa/sherpa-onnx/releases/download/{SHERPA_VERSION}/{name}");
    asr::download(&url, &archive, cancel, progress).await.map_err(|e| anyhow!("下载本地语音程序失败：{}", e))?;
    let dest = runtime_dir(data);
    let (a, d, want) = (archive.clone(), dest.clone(), sha.to_string());
    let r = tokio::task::spawn_blocking(move || -> Result<()> {
        let mut h = Sha256::new();
        std::io::copy(&mut std::fs::File::open(&a)?, &mut h)?;
        if hex::encode(h.finalize()) != want { return Err(anyhow!("本地语音程序校验失败")); }
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d)?;
        let mut tar = tar::Archive::new(bzip2::read::BzDecoder::new(std::fs::File::open(&a)?));
        for entry in tar.entries()? {
            let mut entry = entry?;
            let path = entry.path()?.into_owned();
            // Drop the top folder (sherpa-onnx-<ver>-<asset>/); keep only the TTS command and its libraries.
            let rel: PathBuf = path.components().skip(1).collect();
            let s = rel.to_string_lossy().replace('\\', "/");
            let keep = s == "bin/sherpa-onnx-offline-tts"
                || (s.starts_with("lib/") && (s.contains(".dylib") || s.contains(".so")));
            if keep {
                let to = d.join(&rel);
                if let Some(parent) = to.parent() { std::fs::create_dir_all(parent)?; }
                entry.unpack(&to)?;
            }
        }
        Ok(())
    }).await?;
    let _ = std::fs::remove_file(&archive);
    r?;
    let bin = runtime_bin(data);
    if !bin.is_file() { return Err(anyhow!("本地语音程序安装不完整")); }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// Kokoro v1.1 speaker ids for the voices we offer (the model has 103; these are the clearest Mandarin ones).
fn kokoro_sid(voice: &str) -> i32 {
    match voice {
        "zf_001" => 3, "zf_002" => 4, "zf_003" => 5, "zf_004" => 6,
        "zm_009" => 58, "zm_010" => 59, "zm_011" => 60, "zm_012" => 61,
        _ => 3,
    }
}

// ---- Resident sherpa-onnx C-API worker (v1.13.8 ABI) --------------------------------------------

#[repr(C)]
struct SherpaOnnxOfflineTtsVitsModelConfig {
    model: *const c_char,
    lexicon: *const c_char,
    tokens: *const c_char,
    data_dir: *const c_char,
    noise_scale: f32,
    noise_scale_w: f32,
    length_scale: f32,
    dict_dir: *const c_char,
}

#[repr(C)]
struct SherpaOnnxOfflineTtsMatchaModelConfig {
    acoustic_model: *const c_char,
    vocoder: *const c_char,
    lexicon: *const c_char,
    tokens: *const c_char,
    data_dir: *const c_char,
    noise_scale: f32,
    length_scale: f32,
    dict_dir: *const c_char,
}

#[repr(C)]
struct SherpaOnnxOfflineTtsKokoroModelConfig {
    model: *const c_char,
    voices: *const c_char,
    tokens: *const c_char,
    data_dir: *const c_char,
    length_scale: f32,
    dict_dir: *const c_char,
    lexicon: *const c_char,
    lang: *const c_char,
}

#[repr(C)]
struct SherpaOnnxOfflineTtsKittenModelConfig {
    model: *const c_char,
    voices: *const c_char,
    tokens: *const c_char,
    data_dir: *const c_char,
    length_scale: f32,
}

#[repr(C)]
struct SherpaOnnxOfflineTtsZipvoiceModelConfig {
    tokens: *const c_char,
    encoder: *const c_char,
    decoder: *const c_char,
    vocoder: *const c_char,
    data_dir: *const c_char,
    lexicon: *const c_char,
    feat_scale: f32,
    t_shift: f32,
    target_rms: f32,
    guidance_scale: f32,
}

#[repr(C)]
struct SherpaOnnxOfflineTtsPocketModelConfig {
    lm_flow: *const c_char,
    lm_main: *const c_char,
    encoder: *const c_char,
    decoder: *const c_char,
    text_conditioner: *const c_char,
    vocab_json: *const c_char,
    token_scores_json: *const c_char,
    voice_embedding_cache_capacity: i32,
}

#[repr(C)]
struct SherpaOnnxOfflineTtsSupertonicModelConfig {
    duration_predictor: *const c_char,
    text_encoder: *const c_char,
    vector_estimator: *const c_char,
    vocoder: *const c_char,
    tts_json: *const c_char,
    unicode_indexer: *const c_char,
    voice_style: *const c_char,
}

#[repr(C)]
struct SherpaOnnxOfflineTtsModelConfig {
    vits: SherpaOnnxOfflineTtsVitsModelConfig,
    num_threads: i32,
    debug: i32,
    provider: *const c_char,
    matcha: SherpaOnnxOfflineTtsMatchaModelConfig,
    kokoro: SherpaOnnxOfflineTtsKokoroModelConfig,
    kitten: SherpaOnnxOfflineTtsKittenModelConfig,
    zipvoice: SherpaOnnxOfflineTtsZipvoiceModelConfig,
    pocket: SherpaOnnxOfflineTtsPocketModelConfig,
    supertonic: SherpaOnnxOfflineTtsSupertonicModelConfig,
}

#[repr(C)]
struct SherpaOnnxOfflineTtsConfig {
    model: SherpaOnnxOfflineTtsModelConfig,
    rule_fsts: *const c_char,
    max_num_sentences: i32,
    rule_fars: *const c_char,
    silence_scale: f32,
}

#[repr(C)]
struct SherpaOnnxGeneratedAudio {
    samples: *const f32,
    n: i32,
    sample_rate: i32,
}

type CreateTtsFn = unsafe extern "C" fn(*const SherpaOnnxOfflineTtsConfig) -> *const c_void;
type DestroyTtsFn = unsafe extern "C" fn(*const c_void);
type GenerateTtsFn = unsafe extern "C" fn(*const c_void, *const c_char, i32, f32) -> *const SherpaOnnxGeneratedAudio;
type DestroyAudioFn = unsafe extern "C" fn(*const SherpaOnnxGeneratedAudio);

struct ActiveEngine {
    data: PathBuf,
    model: String,
    tts: *const c_void,
    destroy_tts: DestroyTtsFn,
    generate: GenerateTtsFn,
    destroy_audio: DestroyAudioFn,
    _lib: libloading::Library,
    _ort_lib: Option<libloading::Library>,
}

impl Drop for ActiveEngine {
    fn drop(&mut self) {
        if !self.tts.is_null() {
            unsafe { (self.destroy_tts)(self.tts) };
            self.tts = std::ptr::null();
        }
    }
}

fn push_cstr(store: &mut Vec<CString>, value: String) -> Result<*const c_char> {
    let cs = CString::new(value).map_err(|_| anyhow!("路径或参数包含非法空字符"))?;
    let ptr = cs.as_ptr();
    store.push(cs);
    Ok(ptr)
}

fn load_c_api_engine(data: &Path, model: &str) -> Result<ActiveEngine> {
    let lib_path = c_api_lib(data);
    if !lib_path.is_file() {
        return Err(anyhow!("未找到 sherpa-onnx C-API 动态库"));
    }

    let ort_path = onnxruntime_lib(data);
    let ort_lib = if ort_path.is_file() {
        unsafe { libloading::Library::new(&ort_path).ok() }
    } else {
        None
    };

    let lib = unsafe { libloading::Library::new(&lib_path) }
        .map_err(|e| anyhow!("加载 sherpa-onnx 动态库失败：{e}"))?;

    let (create_tts, destroy_tts, generate, destroy_audio) = unsafe {
        let create = *lib.get::<CreateTtsFn>(b"SherpaOnnxCreateOfflineTts\0")
            .map_err(|e| anyhow!("缺少 SherpaOnnxCreateOfflineTts 符号：{e}"))?;
        let destroy = *lib.get::<DestroyTtsFn>(b"SherpaOnnxDestroyOfflineTts\0")
            .map_err(|e| anyhow!("缺少 SherpaOnnxDestroyOfflineTts 符号：{e}"))?;
        let generate_fn = *lib.get::<GenerateTtsFn>(b"SherpaOnnxOfflineTtsGenerate\0")
            .map_err(|e| anyhow!("缺少 SherpaOnnxOfflineTtsGenerate 符号：{e}"))?;
        let free_audio = *lib.get::<DestroyAudioFn>(b"SherpaOnnxDestroyOfflineTtsGeneratedAudio\0")
            .map_err(|e| anyhow!("缺少 SherpaOnnxDestroyOfflineTtsGeneratedAudio 符号：{e}"))?;
        (create, destroy, generate_fn, free_audio)
    };

    let dir = model_dir(data, model);
    let p = |f: &str| dir.join(f).to_string_lossy().into_owned();
    let threads = std::thread::available_parallelism().map(|n| n.get().clamp(1, 4)).unwrap_or(2) as i32;

    let mut strings = Vec::<CString>::with_capacity(12);
    let mut cfg: SherpaOnnxOfflineTtsConfig = unsafe { std::mem::zeroed() };
    cfg.model.num_threads = threads;
    cfg.model.debug = 0;
    cfg.model.provider = push_cstr(&mut strings, "cpu".to_string())?;
    // Keep max_num_sentences = 1; Kokoro crashes with std::length_error when set to -1.
    cfg.max_num_sentences = 1;
    cfg.silence_scale = SILENCE_SCALE;

    match model {
        "melo" => {
            cfg.model.vits.model = push_cstr(&mut strings, p("model.onnx"))?;
            cfg.model.vits.lexicon = push_cstr(&mut strings, p("lexicon.txt"))?;
            cfg.model.vits.tokens = push_cstr(&mut strings, p("tokens.txt"))?;
            cfg.model.vits.dict_dir = push_cstr(&mut strings, p("dict"))?;
            cfg.model.vits.noise_scale = 0.667;
            cfg.model.vits.noise_scale_w = 0.8;
            cfg.model.vits.length_scale = 1.0;
            cfg.rule_fsts = push_cstr(&mut strings, format!("{},{}", p("date.fst"), p("number.fst")))?;
        }
        "kokoro" => {
            cfg.model.kokoro.model = push_cstr(&mut strings, p("model.onnx"))?;
            cfg.model.kokoro.voices = push_cstr(&mut strings, p("voices.bin"))?;
            cfg.model.kokoro.tokens = push_cstr(&mut strings, p("tokens.txt"))?;
            cfg.model.kokoro.data_dir = push_cstr(&mut strings, p("espeak-ng-data"))?;
            cfg.model.kokoro.dict_dir = push_cstr(&mut strings, p("dict"))?;
            cfg.model.kokoro.lexicon = push_cstr(&mut strings, format!("{},{}", p("lexicon-us-en.txt"), p("lexicon-zh.txt")))?;
            cfg.model.kokoro.length_scale = 1.0;
            cfg.rule_fsts = push_cstr(&mut strings, format!("{},{}", p("date-zh.fst"), p("number-zh.fst")))?;
        }
        other => return Err(anyhow!("未知的本地语音模型：{}", other)),
    }

    let tts = unsafe { create_tts(&cfg) };
    drop(strings);
    if tts.is_null() {
        return Err(anyhow!("初始化本地语音模型失败：{}", model));
    }

    Ok(ActiveEngine {
        data: data.to_path_buf(),
        model: model.to_string(),
        tts,
        destroy_tts,
        generate,
        destroy_audio,
        _lib: lib,
        _ort_lib: ort_lib,
    })
}

impl ActiveEngine {
    fn synthesize_pcm(&self, voice: &str, text: &str, rate: f64) -> Result<(Vec<f32>, u32)> {
        let cleaned = text.replace('\n', " ").replace('\0', "");
        let c_text = CString::new(cleaned).map_err(|_| anyhow!("朗读文本包含非法字符"))?;
        let sid = if self.model == "kokoro" { kokoro_sid(voice) } else { 0 };
        let speed = rate.clamp(0.5, 2.0) as f32;
        let audio = unsafe { (self.generate)(self.tts, c_text.as_ptr(), sid, speed) };
        if audio.is_null() {
            return Err(anyhow!("本地语音合成返回空结果"));
        }
        let result = unsafe {
            let a = &*audio;
            if a.samples.is_null() || a.n <= 0 || a.sample_rate <= 0 {
                Err(anyhow!("本地语音合成输出无效"))
            } else {
                let slice = std::slice::from_raw_parts(a.samples, a.n as usize);
                Ok((slice.to_vec(), a.sample_rate as u32))
            }
        };
        unsafe { (self.destroy_audio)(audio) };
        result
    }
}

enum WorkerCmd {
    Synthesize {
        data: PathBuf,
        model: String,
        voice: String,
        text: String,
        rate: f64,
        reply: tokio::sync::oneshot::Sender<Result<(Vec<f32>, u32)>>,
    },
    Evict {
        data: PathBuf,
        model: String,
    },
}

static WORKER_TX: Lazy<mpsc::Sender<WorkerCmd>> = Lazy::new(|| {
    let (tx, rx) = mpsc::channel::<WorkerCmd>();
    let _ = std::thread::Builder::new()
        .name("sherpa-tts-worker".into())
        .spawn(move || {
            let mut active: Option<ActiveEngine> = None;
            loop {
                match rx.recv_timeout(Duration::from_secs(IDLE_EVICT_SECS)) {
                    Ok(WorkerCmd::Synthesize { data, model, voice, text, rate, reply }) => {
                        let needs_load = match active.as_ref() {
                            Some(e) => e.data != data || e.model != model,
                            None => true,
                        };
                        if needs_load {
                            active = None;
                            match load_c_api_engine(&data, &model) {
                                Ok(engine) => active = Some(engine),
                                Err(err) => {
                                    let _ = reply.send(Err(err));
                                    continue;
                                }
                            }
                        }
                        let res = active
                            .as_ref()
                            .ok_or_else(|| anyhow!("本地语音引擎不可用"))
                            .and_then(|e| e.synthesize_pcm(&voice, &text, rate));
                        let _ = reply.send(res);
                    }
                    Ok(WorkerCmd::Evict { data, model }) => {
                        if active.as_ref().is_some_and(|e| e.data == data && e.model == model) {
                            active = None;
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        active = None;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        });
    tx
});

async fn synthesize_via_cli(data: &Path, model: &str, voice: &str, text: &str, rate: f64) -> Result<Vec<u8>> {
    let dir = model_dir(data, model);
    let p = |f: &str| dir.join(f).to_string_lossy().into_owned();
    let threads = std::thread::available_parallelism().map(|n| n.get().clamp(1, 4)).unwrap_or(2);
    let out = std::env::temp_dir().join(format!("subcast-local-tts-{}.wav", uuid::Uuid::new_v4().simple()));
    let mut args: Vec<String> = match model {
        "melo" => vec![
            format!("--vits-model={}", p("model.onnx")),
            format!("--vits-tokens={}", p("tokens.txt")),
            format!("--vits-lexicon={}", p("lexicon.txt")),
            format!("--vits-dict-dir={}", p("dict")),
            format!("--tts-rule-fsts={},{}", p("date.fst"), p("number.fst")),
        ],
        "kokoro" => vec![
            format!("--kokoro-model={}", p("model.onnx")),
            format!("--kokoro-voices={}", p("voices.bin")),
            format!("--kokoro-tokens={}", p("tokens.txt")),
            format!("--kokoro-data-dir={}", p("espeak-ng-data")),
            format!("--kokoro-dict-dir={}", p("dict")),
            format!("--kokoro-lexicon={},{}", p("lexicon-us-en.txt"), p("lexicon-zh.txt")),
            format!("--tts-rule-fsts={},{}", p("date-zh.fst"), p("number-zh.fst")),
            format!("--sid={}", kokoro_sid(voice)),
        ],
        other => return Err(anyhow!("未知的本地语音模型：{}", other)),
    };
    args.push(format!("--num-threads={threads}"));
    args.push(format!("--tts-silence-scale={SILENCE_SCALE:.2}"));
    args.push(format!("--speed={:.2}", rate.clamp(0.5, 2.0)));
    args.push(format!("--output-filename={}", out.to_string_lossy()));
    // A leading '-' would be read as a flag.
    args.push(text.trim_start_matches('-').replace('\n', " "));

    let res = tokio::process::Command::new(runtime_bin(data))
        .args(&args)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output().await
        .map_err(|e| anyhow!("无法启动本地语音程序：{}", e))?;
    let bytes = tokio::fs::read(&out).await.unwrap_or_default();
    let _ = tokio::fs::remove_file(&out).await;
    if !res.status.success() || bytes.len() < 64 {
        let msg = String::from_utf8_lossy(&res.stderr);
        let last = msg.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").chars().take(160).collect::<String>();
        return Err(if last.is_empty() { anyhow!("本地语音合成失败") } else { anyhow!("本地语音合成失败：{}", last) });
    }
    Ok(bytes)
}

/// Synthesizes raw mono PCM `(samples, sample_rate)` for any installed local model
/// (`pokka`, `mili`, `melo`, `kokoro`). Does NOT append trailing boundary pauses.
pub async fn synthesize_raw_pcm(data: &Path, model: &str, voice: &str, text: &str, rate: f64) -> Result<(Vec<f32>, u32)> {
    if !supported_model(model) { return Err(anyhow!("这个系统暂不支持本地语音模型，请改用 Edge 在线语音")); }
    if !model_ready(data, model) {
        return Err(anyhow!("本地语音模型还没下载，请先在 设置 › 朗读 里下载"));
    }
    if matches!(model, POKKA | FULL) {
        let wav = pokka::synthesize(model_dir(data, model), voice, text).await?;
        return tts_prosody::decode_wav_mono_f32(&wav);
    }
    if model == MILI {
        let dir = resolve_mili_dir(data)
            .ok_or_else(|| anyhow!("本地语音模型还没下载，请先在 设置 › 朗读 里下载"))?;
        let voice = voice.to_string();
        let text = text.to_string();
        let wav = tokio::task::spawn_blocking(move || crate::mili_tts::synthesize_wav(&dir, &voice, &text, rate))
            .await
            .map_err(|e| anyhow!("本地语音合成任务异常：{e}"))??;
        return tts_prosody::decode_wav_mono_f32(&wav);
    }
    if c_api_lib(data).is_file() {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        if WORKER_TX.send(WorkerCmd::Synthesize {
            data: data.to_path_buf(),
            model: model.to_string(),
            voice: voice.to_string(),
            text: text.to_string(),
            rate,
            reply: reply_tx,
        }).is_ok() {
            if let Ok(Ok(pcm)) = reply_rx.await {
                return Ok(pcm);
            }
        }
    }
    let wav = synthesize_via_cli(data, model, voice, text, rate).await?;
    tts_prosody::decode_wav_mono_f32(&wav)
}

/// 只读取已安装的模型，统一经过 tts_prosody 韵律处理后返回 16-bit PCM WAV。
pub async fn synthesize(data: &Path, model: &str, voice: &str, text: &str, rate: f64) -> Result<Vec<u8>> {
    let (samples, sr) = synthesize_raw_pcm(data, model, voice, text, rate).await?;
    let shaped = tts_prosody::process_single_pcm(&samples, sr, text);
    Ok(tts_prosody::encode_wav_pcm16(&shaped, sr))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_lists_legacy_models() {
        let melo = manifest("melo").unwrap();
        assert!(melo.files.iter().any(|f| f.path == "model.onnx" && f.sha256.is_some()));
        assert!(melo.files.iter().any(|f| f.path.starts_with("dict/")));
        let kokoro = manifest("kokoro").unwrap();
        assert!(kokoro.files.iter().any(|f| f.path == "voices.bin"));
        assert!(kokoro.files.iter().any(|f| f.path.starts_with("espeak-ng-data/")));
        assert!(kokoro.files.iter().all(|f| f.sha256.is_some() || f.sha1.is_some()));
        assert!(manifest("nope").is_err());
    }

    /// Downloads the runtime and both models into $SUBCAST_TTS_TEST_DIR and reads a line with each.
    /// `SUBCAST_TTS_TEST_DIR=/tmp/x cargo test --lib local_tts_end_to_end -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn local_tts_end_to_end() {
        let data = PathBuf::from(std::env::var("SUBCAST_TTS_TEST_DIR").expect("SUBCAST_TTS_TEST_DIR"));
        for (id, voice) in [("melo", "zh_en"), ("kokoro", "zm_009")] {
            let t0 = std::time::Instant::now();
            install(&data, id, Arc::new(AtomicBool::new(false)), true, |_, _| {}).await.unwrap();
            println!("{id}: installed in {:.1}s", t0.elapsed().as_secs_f64());
            assert!(status(&data).models.iter().any(|m| m.id == id && m.installed));
            let t1 = std::time::Instant::now();
            let wav = synthesize(&data, id, voice, "这是 OpenAI 的 CEO Sam Altman 在 2025 年的一次访谈。", 1.25).await.unwrap();
            println!("{id}: {} bytes, {:.2}s audio in {:.2}s", wav.len(), crate::speech::audio_duration(&wav, "wav"), t1.elapsed().as_secs_f64());
            std::fs::write(data.join(format!("{id}.wav")), &wav).unwrap();
        }
    }

    #[tokio::test]
    async fn pokka_does_not_need_sherpa_and_never_installs_implicitly() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let m = manifest(POKKA).unwrap();
        assert!(m.files.iter().all(|f| f.sha256.as_ref().is_some_and(|h| h.len() == 64)));
        let list = status(data);
        assert_eq!(list.models[0].id, POKKA);
        assert_eq!(list.models[0].bytes, 142_299_969);
        assert!(!list.models[0].installed);
        assert!(synthesize(data, POKKA, "auto", "测试", 1.).await.is_err());
        assert!(install(data, POKKA, Arc::new(AtomicBool::new(true)), false, |_,_|{}).await.is_err());
        assert!(!models_dir(data).exists());
        assert!(!supported_model("../pokka"));
        std::fs::create_dir_all(model_dir(data, POKKA)).unwrap();
        std::fs::write(done_marker(data, POKKA), m.revision).unwrap();
        assert!(!model_ready(data, POKKA));
        delete(data, POKKA).unwrap();
        assert!(!model_dir(data, POKKA).exists());
    }

    #[tokio::test]
    async fn mili_manifest_and_status_do_not_need_sherpa() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let m = manifest(MILI).unwrap();
        assert_eq!(m.files.len(), 5);
        assert!(m.files.iter().all(|f| f.path.ends_with(".gguf") && f.sha256.as_ref().is_some_and(|h| h.len() == 64)));
        assert!(supported_model(MILI));
        assert!(status(data).models.iter().any(|item| item.id == MILI && (!item.installed || item.bundled)));
        std::fs::create_dir_all(model_dir(data, MILI)).unwrap();
        std::fs::write(done_marker(data, MILI), &m.revision).unwrap();
        assert!(installed_manifest(data, MILI).is_none());

        // Bundled fallback & user override precedence without mutating process env vars.
        let bundle = tmp.path().join("bundled-mili");
        for f in &m.files {
            let p = bundle.join(&f.path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, vec![0u8; f.size as usize]).unwrap();
        }
        std::fs::write(bundle.join(".complete"), &m.revision).unwrap();
        assert!(dir_matches_manifest(&bundle, &m));
        assert_eq!(
            resolve_mili_dir_with_bundle(data, Some(bundle.clone())),
            Some(bundle.clone())
        );

        let user_dir = model_dir(data, MILI);
        for f in &m.files {
            let p = user_dir.join(&f.path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, vec![1u8; f.size as usize]).unwrap();
        }
        assert_eq!(
            resolve_mili_dir_with_bundle(data, Some(bundle)),
            Some(user_dir.clone())
        );
        delete(data, MILI).unwrap();
        assert!(!user_dir.exists());
    }

    #[tokio::test]
    #[ignore = "需要隔离目录和官方模型"]
    async fn pokka_real_voice() {
        let data = PathBuf::from(std::env::var("SUBCAST_TTS_TEST_DIR").unwrap());
        let mut received = 0;
        install(&data, POKKA, Arc::new(AtomicBool::new(false)), false, |got,_| received=got).await.unwrap();
        assert!(model_ready(&data, POKKA));
        assert!(!runtime_dir(&data).exists());
        let long = "清晨，图书馆刚刚开门。我沿着长长的走廊，走到靠窗的书架旁。翻开一本旧书，扉页上还夹着一张车票。".repeat(6);
        for (i, (voice, text)) in [
            ("auto","今天是十二月二十八日，窗外下起了小雨。"),
            ("auto","在 iPad 上打开 PDF，读完第 12 页。"),
            ("en-us-m","It was a quiet morning in the library."),
            ("en-gb-f","Please read the first page of the book."),
            ("auto","A small bird landed on the windowsill."),
            ("zh",long.as_str()),
            ("auto","打开书，听一段故事。Let’s read together."),
            ("auto","请在 API 设置中输入你的 Key，点击确认。"),
            ("auto","这是一篇关于 ChatGPT 和 OpenAI 的文章。"),
            ("zh","清晨，图书馆刚刚开门。"),
        ].into_iter().enumerate() {
            let start = std::time::Instant::now();
            let wav = synthesize(&data, POKKA, voice, text, 1.).await.unwrap();
            let secs = crate::speech::audio_duration(&wav, "wav");
            println!("Pokka {voice} {i} {received} bytes downloaded, {secs:.2}s audio in {:?}", start.elapsed());
            assert_eq!(&wav[..4], b"RIFF");
            assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 24000);
            assert!(secs > if i == 5 { 30. } else { 0.5 });
            if i == 9 { assert!(secs < 4., "短句停顿后重复发音"); }
            assert!(wav[44..].chunks_exact(2).any(|v| i16::from_le_bytes([v[0],v[1]]).unsigned_abs() > 512));
            std::fs::write(data.join(format!("pokka-{i}.wav")), wav).unwrap();
        }
    }

    #[test]
    fn c_api_config_structs_match_v1_13_8_layout() {
        assert_eq!(std::mem::size_of::<*const c_char>(), 8);
        assert_eq!(std::mem::size_of::<SherpaOnnxOfflineTtsVitsModelConfig>(), 56);
        assert_eq!(std::mem::size_of::<SherpaOnnxOfflineTtsMatchaModelConfig>(), 56);
        assert_eq!(std::mem::size_of::<SherpaOnnxOfflineTtsKokoroModelConfig>(), 64);
        assert_eq!(std::mem::size_of::<SherpaOnnxOfflineTtsKittenModelConfig>(), 40);
        assert_eq!(std::mem::size_of::<SherpaOnnxOfflineTtsZipvoiceModelConfig>(), 64);
        assert_eq!(std::mem::size_of::<SherpaOnnxOfflineTtsPocketModelConfig>(), 64);
        assert_eq!(std::mem::size_of::<SherpaOnnxOfflineTtsSupertonicModelConfig>(), 56);
        assert_eq!(std::mem::size_of::<SherpaOnnxOfflineTtsConfig>(), 448);
        assert_eq!(std::mem::size_of::<SherpaOnnxGeneratedAudio>(), 16);
    }

    #[tokio::test]
    #[ignore]
    async fn local_tts_resident_warm_benchmark() {
        let data = PathBuf::from(std::env::var("SUBCAST_TTS_TEST_DIR").expect("SUBCAST_TTS_TEST_DIR"));
        for (id, voice) in [("melo", "zh_en"), ("kokoro", "zf_001")] {
            if !status(&data).models.iter().any(|m| m.id == id && m.installed) {
                println!("{id}: not installed, skipping");
                continue;
            }
            let _ = synthesize_raw_pcm(&data, id, voice, "预热测试。", 1.0).await.unwrap();
            let t0 = std::time::Instant::now();
            let (samples, sr) = synthesize_raw_pcm(&data, id, voice, "第二句话走常驻引擎，没有任何冷启动耗时。", 1.0).await.unwrap();
            let dur = samples.len() as f64 / sr as f64;
            let wall = t0.elapsed().as_secs_f64();
            let rtf = wall / dur.max(0.01);
            println!("{id} warm: wall={wall:.3}s dur={dur:.3}s sr={sr} rtf={rtf:.3}");
            assert!(rtf < 0.45, "{id} warm RTF too high: {rtf:.3}");

            let req = crate::speech::TtsWindowRequest {
                engine: "local".into(),
                protocol: "local".into(),
                base_url: None,
                model: Some(id.into()),
                voice: voice.into(),
                resource: None,
                texts: vec![
                    "这是第一句话。".into(),
                    "这是第二句话，中间停顿应该更紧凑。".into(),
                    "这是第三句话。".into(),
                ],
                rate: Some(1.0),
                needs_key: Some(false),
                prefetch: false,
                deepseek_key_source: None,
            };
            let win = crate::speech::synthesize_window(&data, req).await.unwrap();
            println!("{id} window: path={} seconds={:.3} spans={:?}", win.path, win.seconds, win.spans);
            assert_eq!(win.spans.len(), 3);
        }
    }

    #[test]
    fn git_blob_hash_matches_git() {
        // `printf 'hello\n' | git hash-object --stdin`
        let mut h = Sha1::new();
        h.update(b"blob 6\0hello\n");
        assert_eq!(hex::encode(h.finalize()), "ce013625030ba8dba906f756967f9e9ca394464a");
    }
}
