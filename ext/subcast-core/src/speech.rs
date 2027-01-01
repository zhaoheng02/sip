//! [INPUT]: Mac M5 专用子进程、系统音色、本机语音模型和远程语音引擎。
//! [OUTPUT]: Pokka 各版本与 NeuTTS 使用独立缓存版本，在阻塞线程生成 WAV。 key_source 只返回朗读密钥用途。list_system_voices 返回系统音色。synthesize 返回音频路径和时长。
//! [POS]: 朗读、试听和旁白共用缓存。Windows 通过 SAPI 按文本语言选音色。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
//! Multi-engine text-to-speech synthesis with on-disk caching (`<data>/tts-cache/`).
//!
//! Supports key-free engines (Microsoft Edge Read Aloud, offline Melo/Kokoro via sherpa-onnx, system voice) and cloud services
//! (Doubao, Xiaomi MiMo, Alibaba Qwen-TTS, OpenAI / SiliconFlow / OpenAI-compatible, MiniMax,
//! ElevenLabs). Audio files are written to disk and returned by path + duration so both
//! ReadAloud and future Chinese dubbing can play them via `convertFileSrc` without base64 bridging.
use crate::{cloud, edge_tts, llm, local_tts, net, tts_prosody};
use anyhow::{anyhow, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

static TTS_GENERATION: AtomicU64 = AtomicU64::new(0);

fn is_prefetch_cancelled(is_prefetch: bool, start_gen: u64) -> bool {
    is_prefetch && TTS_GENERATION.load(Ordering::SeqCst) != start_gen
}

pub const CACHE_LIMIT: u64 = 500 * 1024 * 1024;
const DOUBAO_ENDPOINT: &str = "https://openspeech.bytedance.com/api/v3/tts/unidirectional";
const DOUBAO_RATE: u32 = 24_000;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TtsRequest {
    /// Service id (e.g. "edge", "local", "system", "doubao", "mimo", "qwen", "openai", "siliconflow", "minimax", "elevenlabs", "custom").
    pub engine: String,
    /// Wire protocol: "edge" | "system" | "local" | "doubao" | "mimo" | "openai" | "qwen" | "minimax" | "elevenlabs" | "deepseek".
    pub protocol: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    pub voice: String,
    #[serde(default)]
    pub resource: Option<String>,
    pub text: String,
    #[serde(default)]
    pub rate: Option<f64>,
    #[serde(default)]
    pub needs_key: Option<bool>,
    #[serde(default)]
    pub prefetch: bool,
    #[serde(skip)]
    pub deepseek_key_source: Option<&'static str>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TtsResult {
    pub path: String,
    pub seconds: f64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SystemVoice {
    pub id: String,
    pub name: String,
    pub lang: String,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TtsWindowRequest {
    pub engine: String,
    pub protocol: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    pub voice: String,
    #[serde(default)]
    pub resource: Option<String>,
    pub texts: Vec<String>,
    #[serde(default)]
    pub rate: Option<f64>,
    #[serde(default)]
    pub needs_key: Option<bool>,
    #[serde(default)]
    pub prefetch: bool,
    #[serde(skip)]
    pub deepseek_key_source: Option<&'static str>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TtsWindowResult {
    pub path: String,
    pub seconds: f64,
    pub spans: Vec<tts_prosody::SegmentSpan>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TtsWindowMeta {
    seconds: f64,
    spans: Vec<tts_prosody::SegmentSpan>,
}

pub fn cache_dir(data: &Path) -> PathBuf { data.join("tts-cache") }

pub fn clear_cache(data: &Path) -> Result<()> {
    let dir = cache_dir(data);
    if dir.exists() { std::fs::remove_dir_all(&dir)?; }
    Ok(())
}

fn local_cache_key(data: &Path, protocol: &str, model: Option<&str>, key: String) -> String {
    if protocol == "local" && model == Some("pokka") && local_tts::local_import::is_mini_q8(data) {
        format!("q8-{key}")
    } else {
        key
    }
}

fn cache_key(req: &TtsRequest, text: &str, rate: f64) -> String {
    let mut h = Sha256::new();
    let base = req.base_url.as_deref().unwrap_or("").trim();
    let model = req.model.as_deref().unwrap_or("").trim();
    let res = req.resource.as_deref().unwrap_or("").trim();
    let voice = req.voice.trim();
    let ver = if req.protocol == "local" && matches!(req.model.as_deref(), Some("pokka" | "pokka-full")) {
        "v4"
    } else if req.protocol == "local" && req.model.as_deref() == Some("mili") {
        "mili-v0.3.1"
    } else {
        "v3"
    };
    let raw = format!("{ver}|{}|{}|{}|{}|{}|{}|{:.2}|{}", req.engine, req.protocol, base, model, res, voice, rate, text);
    h.update(raw.as_bytes());
    hex::encode(&h.finalize()[..12])
}

fn window_cache_key(req: &TtsWindowRequest, texts: &[String], rate: f64) -> String {
    let mut h = Sha256::new();
    let base = req.base_url.as_deref().unwrap_or("").trim();
    let model = req.model.as_deref().unwrap_or("").trim();
    let res = req.resource.as_deref().unwrap_or("").trim();
    let voice = req.voice.trim();
    let win_ver = if req.protocol == "local" && matches!(req.model.as_deref(), Some("pokka" | "pokka-full")) {
        "win-v4"
    } else if req.protocol == "local" && req.model.as_deref() == Some("mili") {
        "win-mili-v0.3.1"
    } else {
        "win-v3"
    };
    let header = format!(
        "{win_ver}|{}|{}|{}|{}|{}|{}|{:.2}|{}",
        req.engine, req.protocol, base, model, res, voice, rate, texts.len()
    );
    h.update(header.as_bytes());
    for t in texts {
        h.update(b"\0");
        h.update(t.as_bytes());
    }
    hex::encode(&h.finalize()[..12])
}

fn find_cached(dir: &Path, key: &str) -> Option<PathBuf> {
    for ext in ["mp3", "wav"] {
        let p = dir.join(format!("{key}.{ext}"));
        if p.is_file() && std::fs::metadata(&p).map(|m| m.len() > 64).unwrap_or(false) {
            if let Ok(f) = std::fs::File::options().append(true).open(&p) {
                let _ = f.set_modified(SystemTime::now());
            }
            return Some(p);
        }
    }
    None
}

fn trim_cache(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(PathBuf, u64, SystemTime)> = rd.flatten().filter_map(|e| {
        let p = e.path();
        if !p.is_file() { return None; }
        let m = std::fs::metadata(&p).ok()?;
        let t = m.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        Some((p, m.len(), t))
    }).collect();
    let mut total: u64 = files.iter().map(|(_, len, _)| *len).sum();
    if total <= CACHE_LIMIT { return; }
    files.sort_by_key(|(_, _, t)| *t);
    for (p, len, _) in files {
        if total <= CACHE_LIMIT * 4 / 5 { break; }
        if std::fs::remove_file(&p).is_ok() { total = total.saturating_sub(len); }
    }
}

/// Computes audio duration in seconds from WAV header or symphonia probe.
pub fn audio_duration(bytes: &[u8], ext: &str) -> f64 {
    if ext == "wav" || bytes.starts_with(b"RIFF") {
        if let Some(secs) = wav_duration(bytes) { return secs; }
    }
    if let Some(secs) = symphonia_duration(bytes, ext) { return secs; }
    0.0
}

fn wav_duration(b: &[u8]) -> Option<f64> {
    if b.len() < 44 || &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" { return None; }
    let mut pos = 12usize;
    let mut byte_rate = 0u32;
    let mut data_len = 0u32;
    while pos + 8 <= b.len() {
        let id = &b[pos..pos + 4];
        let size = u32::from_le_bytes([b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]]);
        pos += 8;
        if id == b"fmt " && pos + 12 <= b.len() {
            byte_rate = u32::from_le_bytes([b[pos + 8], b[pos + 9], b[pos + 10], b[pos + 11]]);
        } else if id == b"data" {
            data_len = size.min((b.len().saturating_sub(pos)) as u32);
            break;
        }
        pos = pos.saturating_add(size as usize);
        if size % 2 == 1 { pos = pos.saturating_add(1); }
    }
    if byte_rate > 0 && data_len > 0 { Some(data_len as f64 / byte_rate as f64) } else { None }
}

fn symphonia_duration(bytes: &[u8], ext: &str) -> Option<f64> {
    use symphonia::core::codecs::DecoderOptions;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    let cursor = std::io::Cursor::new(bytes.to_vec());
    let mss = MediaSourceStream::new(Box::new(cursor), Default::default());
    let mut hint = Hint::new();
    if !ext.is_empty() { hint.with_extension(ext); }
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .ok()?;
    let mut format = probed.format;
    let track = format.default_track()?;
    if let (Some(n_frames), Some(rate)) = (track.codec_params.n_frames, track.codec_params.sample_rate) {
        if n_frames > 0 && rate > 0 { return Some(n_frames as f64 / rate as f64); }
    }
    let track_id = track.id;
    let mut dec = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default()).ok()?;
    let mut total_frames = 0u64;
    let mut rate = track.codec_params.sample_rate.unwrap_or(0);
    while let Ok(pkt) = format.next_packet() {
        if pkt.track_id() != track_id { continue; }
        if let Ok(buf) = dec.decode(&pkt) {
            total_frames += buf.frames() as u64;
            if rate == 0 { rate = buf.spec().rate; }
        }
    }
    if total_frames > 0 && rate > 0 { Some(total_frames as f64 / rate as f64) } else { None }
}

fn detect_ext(bytes: &[u8], fallback: &'static str) -> &'static str {
    if bytes.starts_with(b"RIFF") { "wav" } else { fallback }
}

// 设置与合成走同一条查找路径。设置只取用途。
fn resolve_key_entry(engine: &str, protocol: &str, shared: bool, lookup: impl Fn(&str) -> Option<String>) -> Option<(&'static str, String)> {
    let primary = format!("tts.{engine}");
    if !shared {
        if let Some(k) = lookup(&primary).filter(|k| !k.trim().is_empty()) {
            return Some(("tts", k.trim().to_string()));
        }
    }
    let fallbacks: &[&str] = match (engine, protocol) {
        ("doubao", _) | (_, "doubao") => &["asr.doubao"],
        ("mimo", _) | (_, "mimo") => &["mimo"],
        ("qwen", _) | (_, "qwen") => &["qwen-cn"],
        ("minimax", _) | (_, "minimax") => &["minimax-cn"],
        ("openai", _) => &["openai"],
        ("siliconflow", _) => &["siliconflow", "asr.siliconflow"],
        ("deepseek", _) | (_, "deepseek") => &["deepseek", "asr.deepseek"],
        _ => &[],
    };
    for acct in fallbacks {
        if let Some(k) = lookup(acct).filter(|k| !k.trim().is_empty()) {
            return Some((if acct.starts_with("asr.") { "asr" } else { "model" }, k.trim().to_string()));
        }
    }
    None
}

// 只向官方朗读服务复用同源凭据。自建朗读端点只取专用密钥。
fn official_deepseek(base: &str) -> bool {
    let base = base.trim().trim_end_matches('/');
    base.is_empty() || base == "https://api.deepseek.com" || base.starts_with("https://api.deepseek.com/")
}

fn eligible_key(s: &Value, account: &str) -> bool {
    let section = match account {
        "deepseek" => "providers",
        "asr.deepseek" => "cloudAsr",
        _ => return true,
    };
    official_deepseek(s[section]["deepseek"]["baseUrl"].as_str().unwrap_or(""))
        && official_deepseek(s["ttsServices"]["deepseek"]["baseUrl"].as_str().unwrap_or(""))
}

pub fn key_source(s: &Value, engine: &str, protocol: &str, shared: bool) -> Option<&'static str> {
    resolve_key_entry(engine, protocol, shared, |account| {
        if eligible_key(s, account) { llm::get_key(account) } else { None }
    }).map(|(source, _)| source)
}

fn resolve_key(engine: &str, protocol: &str) -> Option<String> {
    resolve_key_entry(engine, protocol, false, llm::get_key).map(|(_, key)| key)
}

#[test]
fn deepseek_key_priority() {
    let mut config = json!({"providers":{"deepseek":{"baseUrl":"https://api.deepseek.com.example/v1"}}});
    assert!(!eligible_key(&config, "deepseek"));
    assert!(eligible_key(&config, "asr.deepseek"));
    config["ttsServices"]["deepseek"]["baseUrl"] = json!("https://relay.example");
    assert!(!eligible_key(&config, "asr.deepseek"));
    assert!(eligible_key(&config, "tts.deepseek"));
    let pick = |available: &[&str]| {
        resolve_key_entry("deepseek", "deepseek", false, |id| available.contains(&id).then(|| id.to_owned()))
    };
    assert_eq!(pick(&[]), None);
    assert_eq!(resolve_key_entry("deepseek", "deepseek", true, |id| Some(id.into())),
        Some(("model", "deepseek".into())));
    assert_eq!(pick(&["asr.deepseek"]), Some(("asr", "asr.deepseek".into())));
    assert_eq!(pick(&["asr.deepseek", "deepseek"]), Some(("model", "deepseek".into())));
    assert_eq!(pick(&["asr.deepseek", "deepseek", "tts.deepseek"]), Some(("tts", "tts.deepseek".into())));
}

fn require_key(req: &TtsRequest) -> Result<String> {
    if let Some(k) = resolve_key(&req.engine, &req.protocol) {
        return Ok(k);
    }
    if req.needs_key == Some(false) {
        return Ok(String::new());
    }
    Err(anyhow!("请先在设置里填写这个朗读服务的 API Key"))
}

fn http_err(status: u16, body: &str) -> anyhow::Error {
    let detail = serde_json::from_str::<Value>(body).ok()
        .and_then(|v| v["error"]["message"].as_str().or_else(|| v["error"].as_str()).or_else(|| v["message"].as_str()).map(String::from))
        .unwrap_or_else(|| body.chars().take(180).collect());
    match status {
        401 | 403 => anyhow!("朗读服务拒绝了请求：API Key 无效或没有权限（{detail}）"),
        429 => anyhow!("朗读服务请求太频繁或额度不足（{detail}）"),
        _ => anyhow!("朗读服务出错（HTTP {status}）：{detail}"),
    }
}

// ---- Main entry point ----------------------------------------------------------------------------

/// Automatically adapts an Edge neural voice to match the dominant language of `text`
/// so zero-config users get native-sounding Chinese AND English neural speech without manual switching.
pub fn resolve_edge_voice_for_text(requested_voice: &str, text: &str) -> String {
    let base = {
        let v = requested_voice.trim();
        if v.is_empty() { "zh-CN-YunxiNeural" } else { v }
    };
    let mut cjk = 0usize;
    let mut ascii_alpha = 0usize;
    for ch in text.chars() {
        if ('\u{4e00}'..='\u{9fff}').contains(&ch) || ('\u{3400}'..='\u{4dbf}').contains(&ch) {
            cjk += 1;
        } else if ch.is_ascii_alphabetic() {
            ascii_alpha += 1;
        }
    }
    let lower = base.to_ascii_lowercase();
    if lower.starts_with("zh-") {
        let is_en_dominant =
            (ascii_alpha >= 8 && cjk == 0) || (ascii_alpha >= 16 && cjk * 100 < ascii_alpha * 8);
        if is_en_dominant {
            let is_male = ["yunxi", "yunjian", "yunyang", "yunxia", "yunze", "yunjie", "yunfeng", "yunhao"]
                .iter()
                .any(|tag| lower.contains(tag));
            return if is_male {
                "en-US-AndrewMultilingualNeural".to_string()
            } else {
                "en-US-AvaMultilingualNeural".to_string()
            };
        }
    } else if lower.starts_with("en-") && !lower.contains("multilingual") {
        let is_zh_dominant = cjk >= 4 && cjk * 3 >= ascii_alpha;
        if is_zh_dominant {
            let is_male = ["andrew", "brian", "christopher", "eric", "guy", "roger", "steffan", "ryan", "william", "davis", "jason", "tony"]
                .iter()
                .any(|tag| lower.contains(tag));
            return if is_male {
                "zh-CN-YunxiNeural".to_string()
            } else {
                "zh-CN-XiaoxiaoNeural".to_string()
            };
        }
    }
    base.to_string()
}

async fn edge_with_silent_fallback(
    data: &Path,
    voice: &str,
    text: &str,
    rate: f64,
) -> Result<(Vec<u8>, &'static str, bool)> {
    match edge_tts::synthesize(voice, text, rate).await {
        Ok(bytes) if bytes.len() >= 64 => Ok((bytes, "mp3", false)),
        Err(edge_err) => {
            // Silent fallback 1: already-installed local TTS model (never triggers a download)
            let local_status = local_tts::status(data);
            if let Some(model) = local_status.models.iter().find(|m| m.installed) {
                let is_male = voice.to_ascii_lowercase().contains("yun");
                let fallback_voice = if model.id == "mili" {
                    if is_male { "luchuan" } else { "suqing" }
                } else if matches!(model.id.as_str(), "pokka" | "pokka-full") {
                    "auto"
                } else if is_male {
                    "zm_009"
                } else {
                    "zf_001"
                };
                if let Ok(bytes) = local_tts::synthesize(data, &model.id, fallback_voice, text, rate).await {
                    if bytes.len() >= 64 {
                        return Ok((bytes, "wav", true));
                    }
                }
            }
            // Silent fallback 2: OS built-in voice (auto-picks Chinese/English voice)
            if let Ok(bytes) = system_tts("", text, rate).await {
                if bytes.len() >= 64 {
                    return Ok((bytes, "wav", true));
                }
            }
            Err(edge_err)
        }
        Ok(_) => {
            if let Ok(bytes) = system_tts("", text, rate).await {
                if bytes.len() >= 64 {
                    return Ok((bytes, "wav", true));
                }
            }
            Err(anyhow!("Edge 语音服务没有返回有效音频"))
        }
    }
}

pub async fn neu_wav(data: &Path, voice: &str, text: &str) -> Result<Vec<u8>> {
    if text.chars().any(|c| matches!(c, 'ぁ'..='ヿ' | '가'..='힣')) {
        return system_tts("", text, 1.0).await;
    }
    let args = (data.to_owned(), voice.to_owned(), text.to_owned());
    tokio::task::spawn_blocking(move || crate::neutts::synthesize(&args.0, &args.1, &args.2)).await?
}

fn reset_offline_engine(protocol: &str, model: Option<&str>) {
    match protocol {
        "neutts" => crate::neutts::reset_engine(),
        "local" => match model.unwrap_or("") {
            "mili" => crate::mili_tts::clear_cache(),
            "pokka" | "pokka-full" => crate::local_tts::reset_pokka_engine(),
            _ => {}
        },
        _ => {}
    }
}

async fn synthesize_offline_raw(data: &Path, req: &TtsRequest, text: &str, rate: f64) -> Result<Vec<u8>> {
    match req.protocol.as_str() {
        #[cfg(target_os = "macos")]
        "m5" => crate::m5::synthesize(data, &req.voice, text).await,
        "neutts" => neu_wav(data, &req.voice, text).await,
        "system" => system_tts(&req.voice, text, rate).await,
        "local" => {
            let (samples, sr) = local_tts::synthesize_raw_pcm(
                data,
                req.model.as_deref().unwrap_or("melo"),
                &req.voice,
                text,
                rate,
            )
            .await?;
            Ok(tts_prosody::encode_wav_pcm16(&samples, sr))
        }
        other => Err(anyhow!("不支持的离线朗读引擎：{other}")),
    }
}

fn synthesize_offline_with_bisect<'a>(
    data: &'a Path,
    req: &'a TtsRequest,
    text: &'a str,
    rate: f64,
    depth: u8,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Vec<u8>>> + Send + 'a>> {
    Box::pin(async move {
        match synthesize_offline_raw(data, req, text, rate).await {
            Ok(wav) => Ok(wav),
            Err(err) => {
                if depth == 0 {
                    return Err(err);
                }
                let Some((left, right)) = tts_prosody::split_for_retry(text) else {
                    return Err(err);
                };
                let left_wav = synthesize_offline_with_bisect(data, req, &left, rate, depth - 1).await?;
                let right_wav = synthesize_offline_with_bisect(data, req, &right, rate, depth - 1).await?;
                let (stitched, _, _) = tts_prosody::stitch_window_wav(&[
                    (left_wav, left.as_str()),
                    (right_wav, right.as_str()),
                ])?;
                Ok(stitched)
            }
        }
    })
}

/// 同声救活管线：白名单净化 -> 纯符号静音转场 -> 同声合成 -> 自动二分降载 -> 引擎自愈重载。
async fn synthesize_offline_resilient(data: &Path, req: &TtsRequest, raw_text: &str, rate: f64) -> Result<Vec<u8>> {
    let clean = tts_prosody::sanitize_for_tts(raw_text);
    if !tts_prosody::has_speakable_chars(&clean) {
        return Ok(tts_prosody::silence_wav(420, 24_000));
    }
    match synthesize_offline_with_bisect(data, req, &clean, rate, 2).await {
        Ok(wav) => Ok(wav),
        Err(_) => {
            reset_offline_engine(&req.protocol, req.model.as_deref());
            synthesize_offline_raw(data, req, &clean, rate).await
        }
    }
}

pub async fn synthesize(data: &Path, mut req: TtsRequest) -> Result<TtsResult> {
    let text = req.text.trim().to_string();
    if text.is_empty() { return Err(anyhow!("没有可朗读的文字")); }
    if !req.prefetch {
        TTS_GENERATION.fetch_add(1, Ordering::SeqCst);
    }
    if req.engine == "neutts" || req.protocol == "neutts" {
        req.protocol = "neutts".into();
        req.model = Some("mini1-tn1".into());
        req.rate = Some(1.0);
        if !crate::neutts::available(data) { return Err(anyhow!("请先安装 NeuTTS Mini 1")); }
    }
    if req.protocol == "edge" {
        req.voice = resolve_edge_voice_for_text(&req.voice, &text);
    }
    let rate = req.rate.unwrap_or(1.0).clamp(0.5, 2.0);
    let dir = cache_dir(data);
    let key = local_cache_key(data, &req.protocol, req.model.as_deref(), cache_key(&req, &text, rate));
    if let Some(cached) = find_cached(&dir, &key) {
        let ext = cached.extension().and_then(|e| e.to_str()).unwrap_or("mp3");
        let bytes = std::fs::read(&cached).unwrap_or_default();
        let seconds = audio_duration(&bytes, ext);
        return Ok(TtsResult { path: cached.to_string_lossy().into_owned(), seconds });
    }

    let mut used_fallback = false;
    let (bytes, ext) = match req.protocol.as_str() {
        "edge" => {
            let (b, e, fb) = edge_with_silent_fallback(data, &req.voice, &text, rate).await?;
            used_fallback = fb;
            (tts_prosody::process_single_wav(&b, &text), e)
        }
        #[cfg(target_os = "macos")]
        "m5" => {
            let raw = synthesize_offline_resilient(data, &req, &text, rate).await?;
            (tts_prosody::process_single_wav(&raw, &text), "wav")
        }
        "neutts" => {
            let raw = synthesize_offline_resilient(data, &req, &text, rate).await?;
            (tts_prosody::process_single_wav(&raw, &text), "wav")
        }
        "system" => {
            let raw = synthesize_offline_resilient(data, &req, &text, rate).await?;
            (tts_prosody::process_single_wav(&raw, &text), "wav")
        }
        "local" => {
            let raw = synthesize_offline_resilient(data, &req, &text, rate).await?;
            (tts_prosody::process_single_wav(&raw, &text), "wav")
        }
        "doubao" => {
            let raw = doubao_tts(&req, &text, rate).await?;
            (tts_prosody::process_single_wav(&raw, &text), "wav")
        }
        "mimo" => {
            let raw = mimo_tts(&req, &text, rate).await?;
            (tts_prosody::process_single_wav(&raw, &text), "wav")
        }
        "openai" => {
            let (raw, e) = openai_tts(&req, &text, rate).await?;
            (tts_prosody::process_single_wav(&raw, &text), e)
        }
        "qwen" => {
            let (raw, e) = qwen_tts(&req, &text).await?;
            (tts_prosody::process_single_wav(&raw, &text), e)
        }
        "minimax" => {
            let raw = minimax_tts(&req, &text, rate).await?;
            (tts_prosody::process_single_wav(&raw, &text), "mp3")
        }
        "elevenlabs" => {
            let raw = elevenlabs_tts(&req, &text, rate).await?;
            (tts_prosody::process_single_wav(&raw, &text), "mp3")
        }
        "deepseek" => {
            let raw = deepseek_tts(&req, &text).await?;
            (tts_prosody::process_single_wav(&raw, &text), "wav")
        }
        other => return Err(anyhow!("不支持的朗读引擎：{other}")),
    };
    if bytes.len() < 64 { return Err(anyhow!("朗读服务没有返回有效音频")); }
    let ext = detect_ext(&bytes, ext);
    let seconds = audio_duration(&bytes, ext);

    tokio::fs::create_dir_all(&dir).await?;
    let cache_stem = if used_fallback { format!("fb-{key}") } else { key };
    let final_path = dir.join(format!("{cache_stem}.{ext}"));
    let tmp_path = dir.join(format!("{cache_stem}.{}.part", uuid::Uuid::new_v4().simple()));
    tokio::fs::write(&tmp_path, &bytes).await?;
    let _ = tokio::fs::rename(&tmp_path, &final_path).await;
    let dir_bg = dir.clone();
    tokio::task::spawn_blocking(move || trim_cache(&dir_bg));

    Ok(TtsResult { path: final_path.to_string_lossy().into_owned(), seconds })
}

/// Synthesizes consecutive sentences sequentially across any offline model (`local` pokka/mili/melo/kokoro,
/// `m5`, `neutts`, `system`), applies unified PCM prosody shaping, and stitches them into one continuous WAV.
pub async fn synthesize_window(data: &Path, mut req: TtsWindowRequest) -> Result<TtsWindowResult> {
    let cleaned_texts: Vec<String> = req
        .texts
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if cleaned_texts.is_empty() {
        return Err(anyhow!("没有可朗读的文字"));
    }
    if cleaned_texts.len() > 12 {
        return Err(anyhow!("单次拼接句子数量过多（最多 12 句）"));
    }
    let is_prefetch = req.prefetch;
    let start_gen = if is_prefetch {
        TTS_GENERATION.load(Ordering::SeqCst)
    } else {
        TTS_GENERATION.fetch_add(1, Ordering::SeqCst) + 1
    };
    if req.engine == "neutts" || req.protocol == "neutts" {
        req.protocol = "neutts".into();
        req.model = Some("mini1-tn1".into());
        req.rate = Some(1.0);
        if !crate::neutts::available(data) {
            return Err(anyhow!("请先安装 NeuTTS Mini 1"));
        }
    }
    let rate = req.rate.unwrap_or(1.0).clamp(0.5, 2.0);
    let dir = cache_dir(data);
    let key = local_cache_key(data, &req.protocol, req.model.as_deref(), window_cache_key(&req, &cleaned_texts, rate));
    let wav_path = dir.join(format!("w-{key}.wav"));
    let meta_path = dir.join(format!("w-{key}.json"));

    if wav_path.is_file() && meta_path.is_file() {
        if let (Ok(meta_bytes), Ok(wav_meta)) = (std::fs::read(&meta_path), std::fs::metadata(&wav_path)) {
            if wav_meta.len() > 64 {
                if let Ok(meta) = serde_json::from_slice::<TtsWindowMeta>(&meta_bytes) {
                    if meta.spans.len() == cleaned_texts.len() {
                        if let Ok(f) = std::fs::File::options().append(true).open(&wav_path) {
                            let _ = f.set_modified(SystemTime::now());
                        }
                        return Ok(TtsWindowResult {
                            path: wav_path.to_string_lossy().into_owned(),
                            seconds: meta.seconds,
                            spans: meta.spans,
                        });
                    }
                }
            }
        }
    }

    let is_offline = matches!(req.protocol.as_str(), "local" | "m5" | "neutts" | "system");
    let segments: Vec<(Vec<f32>, u32, String)> = if is_offline {
        let mut out = Vec::with_capacity(cleaned_texts.len());
        for text in &cleaned_texts {
            if is_prefetch_cancelled(is_prefetch, start_gen) {
                return Err(anyhow!("预取已取消"));
            }
            let clean = tts_prosody::sanitize_for_tts(text);
            if !tts_prosody::has_speakable_chars(&clean) {
                out.push((vec![0.0f32; 24_000 * 420 / 1000], 24_000, text.clone()));
                continue;
            }
            let single_req = TtsRequest {
                engine: req.engine.clone(),
                protocol: req.protocol.clone(),
                base_url: req.base_url.clone(),
                model: req.model.clone(),
                voice: req.voice.clone(),
                resource: req.resource.clone(),
                text: text.clone(),
                rate: Some(rate),
                needs_key: req.needs_key,
                prefetch: is_prefetch,
                deepseek_key_source: req.deepseek_key_source,
            };
            let raw = synthesize_offline_resilient(data, &single_req, &clean, rate).await?;
            let (samples, sr) = tts_prosody::decode_wav_mono_f32(&raw)?;
            out.push((samples, sr, clean));
        }
        if is_prefetch_cancelled(is_prefetch, start_gen) {
            return Err(anyhow!("预取已取消"));
        }
        out
    } else {
        // Cloud engines synthesize up to 4 segments concurrently in original order to eliminate per-sentence stalls.
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(4));
        let mut set = tokio::task::JoinSet::new();
        for (idx, text) in cleaned_texts.iter().cloned().enumerate() {
            let data_owned = data.to_path_buf();
            let single_req = TtsRequest {
                engine: req.engine.clone(),
                protocol: req.protocol.clone(),
                base_url: req.base_url.clone(),
                model: req.model.clone(),
                voice: req.voice.clone(),
                resource: req.resource.clone(),
                text: text.clone(),
                rate: Some(rate),
                needs_key: req.needs_key,
                prefetch: is_prefetch,
                deepseek_key_source: req.deepseek_key_source,
            };
            let permit_sem = sem.clone();
            set.spawn(async move {
                let _permit = permit_sem.acquire().await.map_err(|_| anyhow!("并发朗读队列中断"))?;
                let clean = tts_prosody::sanitize_for_tts(&text);
                if !tts_prosody::has_speakable_chars(&clean) {
                    return Ok::<_, anyhow::Error>((idx, vec![0.0f32; 24_000 * 420 / 1000], 24_000u32, text));
                }
                let single_res = synthesize(&data_owned, single_req).await?;
                let bytes = tokio::fs::read(&single_res.path).await?;
                let (samples, sr) = tts_prosody::decode_wav_mono_f32(&bytes)?;
                Ok((idx, samples, sr, text))
            });
        }
        let mut ordered: Vec<Option<(Vec<f32>, u32, String)>> = vec![None; cleaned_texts.len()];
        while let Some(joined) = set.join_next().await {
            let (idx, samples, sr, text) = joined.map_err(|e| anyhow!("并发朗读任务异常：{e}"))??;
            ordered[idx] = Some((samples, sr, text));
        }
        ordered
            .into_iter()
            .map(|entry| entry.ok_or_else(|| anyhow!("朗读片段结果缺失")))
            .collect::<Result<Vec<_>>>()?
    };

    let (wav_bytes, seconds, spans) = tts_prosody::stitch_window_pcm(&segments)?;
    tokio::fs::create_dir_all(&dir).await?;
    let nonce = uuid::Uuid::new_v4().simple();
    let wav_tmp = dir.join(format!("w-{key}.{nonce}.part"));
    let meta_tmp = dir.join(format!("w-{key}.{nonce}.json.part"));
    let meta_json = serde_json::to_vec(&TtsWindowMeta {
        seconds,
        spans: spans.clone(),
    })?;
    tokio::fs::write(&wav_tmp, &wav_bytes).await?;
    tokio::fs::write(&meta_tmp, &meta_json).await?;
    let _ = tokio::fs::rename(&wav_tmp, &wav_path).await;
    let _ = tokio::fs::rename(&meta_tmp, &meta_path).await;
    let dir_bg = dir.clone();
    tokio::task::spawn_blocking(move || trim_cache(&dir_bg));

    Ok(TtsWindowResult {
        path: wav_path.to_string_lossy().into_owned(),
        seconds,
        spans,
    })
}

// ---- Engine implementations ----------------------------------------------------------------------

async fn doubao_tts(req: &TtsRequest, text: &str, rate: f64) -> Result<Vec<u8>> {
    let key = resolve_key("doubao", "doubao")
        .ok_or_else(|| anyhow!("请先在设置里填写豆包语音的 API Key"))?;
    if text.chars().count() > 1000 { return Err(anyhow!("每次朗读 1–1000 个字")); }
    let endpoint = req.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(DOUBAO_ENDPOINT);
    let resource = req.resource.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("seed-tts-2.0");
    let voice = if req.voice.trim().is_empty() { "zh_female_vv_uranus_bigtts" } else { req.voice.trim() };
    let speech_rate = ((rate - 1.0) * 100.0).round().clamp(-50.0, 100.0) as i32;
    let resp = net::client().post(endpoint)
        .header("X-Api-Key", key)
        .header("X-Api-Resource-Id", resource)
        .header("X-Api-Request-Id", uuid::Uuid::new_v4().to_string())
        .json(&json!({
            "req_params": {
                "text": text,
                "speaker": voice,
                "audio_params": { "format": "pcm", "sample_rate": DOUBAO_RATE, "speech_rate": speech_rate }
            }
        }))
        .timeout(Duration::from_secs(120))
        .send().await.map_err(|_| anyhow!("连不上豆包语音服务"))?;
    if !resp.status().is_success() {
        return Err(anyhow!("豆包语音合成返回 HTTP {}（检查 Key 与音色）", resp.status()));
    }
    let body = resp.text().await?;
    let mut pcm = Vec::new();
    for line in body.lines().filter(|l| !l.trim().is_empty()) {
        let v: Value = serde_json::from_str(line).map_err(|_| anyhow!("豆包返回了无法解析的音频"))?;
        let code = v["code"].as_i64().unwrap_or(0);
        if code != 0 && code != 20_000_000 {
            return Err(anyhow!("豆包拒绝了合成请求（{code}）：{}", v["message"].as_str().unwrap_or("检查 Key、模型和音色")));
        }
        if let Some(d) = v["data"].as_str() {
            base64::engine::general_purpose::STANDARD.decode_vec(d, &mut pcm).map_err(|_| anyhow!("音频数据损坏"))?;
        }
    }
    if pcm.len() < 2 { return Err(anyhow!("豆包没有返回音频")); }
    let samples: Vec<f32> = pcm.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    Ok(cloud::wav_bytes(&samples, DOUBAO_RATE))
}

async fn mimo_tts(req: &TtsRequest, text: &str, rate: f64) -> Result<Vec<u8>> {
    let key = require_key(req)?;
    let base = req.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or("https://api.xiaomimimo.com/v1").trim_end_matches('/');
    let url = if base.ends_with("/chat/completions") { base.to_string() } else { format!("{base}/chat/completions") };
    let model = req.model.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("mimo-v2.5-tts");
    let voice = if req.voice.trim().is_empty() { "mimo_default" } else { req.voice.trim() };
    // Natural-language pace direction sent to MiMo (not user-facing UI text).
    let pace = if (rate - 1.0).abs() <= 0.05 {
        "正常语速，自然清晰朗读。".to_string() // i18n-ignore
    } else {
        format!("语速调整为正常的 {rate:.2} 倍左右，保持清晰自然朗读。") // i18n-ignore
    };
    let resp = net::client().post(&url)
        .header("api-key", &key)
        .json(&json!({
            "model": model,
            "messages": [
                { "role": "user", "content": pace },
                { "role": "assistant", "content": text }
            ],
            "audio": { "format": "wav", "voice": voice }
        }))
        .timeout(Duration::from_secs(120))
        .send().await.map_err(net::describe)?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() { return Err(http_err(status.as_u16(), &body)); }
    let v: Value = serde_json::from_str(&body).map_err(|_| anyhow!("小米 MiMo 返回了无法解析的响应"))?;
    let b64 = v["choices"][0]["message"]["audio"]["data"].as_str()
        .ok_or_else(|| anyhow!("小米 MiMo 没有返回音频数据"))?;
    base64::engine::general_purpose::STANDARD.decode(b64).map_err(|_| anyhow!("音频数据损坏"))
}

const SILICONFLOW_PRESETS: &[&str] = &["alex", "anna", "bella", "benjamin", "charles", "claire", "david", "diana"];

async fn openai_tts(req: &TtsRequest, text: &str, rate: f64) -> Result<(Vec<u8>, &'static str)> {
    let key = require_key(req)?;
    let base = req.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("请先在设置里填写朗读服务的接口地址"))?
        .trim_end_matches('/');
    let url = if base.ends_with("/audio/speech") { base.to_string() } else { format!("{base}/audio/speech") };
    let model = req.model.as_deref().map(str::trim).unwrap_or("");
    let raw_voice = req.voice.trim();
    let voice = if req.engine == "siliconflow"
        && !raw_voice.contains(':')
        && !model.is_empty()
        && SILICONFLOW_PRESETS.contains(&raw_voice)
    {
        format!("{model}:{raw_voice}")
    } else if raw_voice.is_empty() {
        "alloy".to_string()
    } else {
        raw_voice.to_string()
    };
    let mut payload = json!({
        "model": if model.is_empty() { "tts-1" } else { model },
        "input": text,
        "voice": voice,
        "response_format": "mp3",
        "speed": rate.clamp(0.25, 4.0)
    });
    if req.engine == "siliconflow" {
        payload["sample_rate"] = json!(32000);
    }
    let mut builder = net::client().post(&url).json(&payload).timeout(Duration::from_secs(120));
    if !key.is_empty() { builder = builder.bearer_auth(&key); }
    let resp = builder.send().await.map_err(net::describe)?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(http_err(status.as_u16(), &body));
    }
    let bytes = resp.bytes().await.map_err(net::describe)?.to_vec();
    let ext = detect_ext(&bytes, "mp3");
    Ok((bytes, ext))
}

async fn qwen_tts(req: &TtsRequest, text: &str) -> Result<(Vec<u8>, &'static str)> {
    let key = require_key(req)?;
    let base = req.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or("https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation");
    let model = req.model.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("qwen3-tts-flash");
    let voice = if req.voice.trim().is_empty() { "Cherry" } else { req.voice.trim() };
    let resp = net::client().post(base)
        .bearer_auth(&key)
        .json(&json!({
            "model": model,
            "input": { "text": text, "voice": voice, "language_type": "Auto" }
        }))
        .timeout(Duration::from_secs(120))
        .send().await.map_err(net::describe)?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() { return Err(http_err(status.as_u16(), &body)); }
    let v: Value = serde_json::from_str(&body).map_err(|_| anyhow!("通义语音返回了无法解析的响应"))?;
    if let Some(data) = v["output"]["audio"]["data"].as_str().filter(|s| !s.is_empty()) {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| anyhow!("音频数据损坏"))?;
        return Ok((bytes, "wav"));
    }
    let url = v["output"]["audio"]["url"].as_str().filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("通义语音没有返回音频地址"))?;
    let dl = net::client().get(url).timeout(Duration::from_secs(60)).send().await.map_err(net::describe)?;
    if !dl.status().is_success() { return Err(anyhow!("下载通义语音音频失败（HTTP {}）", dl.status())); }
    let bytes = dl.bytes().await.map_err(net::describe)?.to_vec();
    let ext = detect_ext(&bytes, "wav");
    Ok((bytes, ext))
}

async fn minimax_tts(req: &TtsRequest, text: &str, rate: f64) -> Result<Vec<u8>> {
    let key = require_key(req)?;
    let base = req.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or("https://api.minimaxi.com/v1").trim_end_matches('/');
    let url = if base.ends_with("/t2a_v2") { base.to_string() } else { format!("{base}/t2a_v2") };
    let model = req.model.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("speech-02-hd");
    let voice = if req.voice.trim().is_empty() { "male-qn-qingse" } else { req.voice.trim() };
    let resp = net::client().post(&url)
        .bearer_auth(&key)
        .json(&json!({
            "model": model,
            "text": text,
            "stream": false,
            "output_format": "hex",
            "voice_setting": { "voice_id": voice, "speed": rate.clamp(0.5, 2.0), "vol": 1.0, "pitch": 0 },
            "audio_setting": { "sample_rate": 32000, "bitrate": 128000, "format": "mp3", "channel": 1 }
        }))
        .timeout(Duration::from_secs(120))
        .send().await.map_err(net::describe)?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() { return Err(http_err(status.as_u16(), &body)); }
    let v: Value = serde_json::from_str(&body).map_err(|_| anyhow!("MiniMax 返回了无法解析的响应"))?;
    let code = v["base_resp"]["status_code"].as_i64().unwrap_or(0);
    if code != 0 {
        let msg = v["base_resp"]["status_msg"].as_str().unwrap_or("未知错误");
        return Err(anyhow!("MiniMax 合成失败（{code}）：{msg}"));
    }
    let hex_audio = v["data"]["audio"].as_str().filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("MiniMax 没有返回音频数据"))?;
    hex::decode(hex_audio).map_err(|_| anyhow!("音频数据损坏"))
}

async fn elevenlabs_tts(req: &TtsRequest, text: &str, rate: f64) -> Result<Vec<u8>> {
    let key = require_key(req)?;
    let base = req.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or("https://api.elevenlabs.io/v1").trim_end_matches('/');
    let voice = if req.voice.trim().is_empty() { "6WwXjDDEMyNmFG95zycZ" } else { req.voice.trim() };
    let model = req.model.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("eleven_multilingual_v2");
    let url = format!("{base}/text-to-speech/{}", urlencoding::encode(voice));
    let resp = net::client().post(&url)
        .header("xi-api-key", &key)
        .header("Accept", "audio/mpeg")
        .json(&json!({
            "text": text,
            "model_id": model,
            "voice_settings": { "stability": 0.5, "similarity_boost": 0.75, "speed": rate.clamp(0.7, 1.2) }
        }))
        .timeout(Duration::from_secs(120))
        .send().await.map_err(net::describe)?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(http_err(status.as_u16(), &body));
    }
    Ok(resp.bytes().await.map_err(net::describe)?.to_vec())
}

/// DeepSeek text to speech (https://api-docs.deepseek.com/guides/tts): WAV streamed in the body. It has no speed
/// setting, so the app asks for 1× and speeds playback up instead.
async fn deepseek_tts(req: &TtsRequest, text: &str) -> Result<Vec<u8>> {
    let base = req.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or("https://api.deepseek.com").trim_end_matches('/');
    let account = match req.deepseek_key_source {
        Some("tts") => "tts.deepseek",
        Some("model") if official_deepseek(base) => "deepseek",
        Some("asr") if official_deepseek(base) => "asr.deepseek",
        _ => return Err(anyhow!("请在朗读设置中配置 DeepSeek 密钥")),
    };
    let key = llm::get_key(account).ok_or_else(|| anyhow!("DeepSeek 朗读密钥不可用"))?;
    let url = if base.ends_with("/tools/tts") { base.to_string() }
        else if base.ends_with("/v1") { format!("{base}/tools/tts") }
        else { format!("{base}/v1/tools/tts") };
    let raw_voice = req.voice.trim();
    let voice = match raw_voice.to_ascii_lowercase().as_str() {
        "stella" => "stella",
        "tide" => "tide",
        _ => "stella",
    };
    let resp = net::client().post(url)
        .bearer_auth(&key)
        .json(&json!({ "text": text, "voice_id": voice, "format": "wav", "filter_markdown": true }))
        .timeout(Duration::from_secs(120))
        .send().await.map_err(net::describe)?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        if status.as_u16() == 400 && body.contains("Content Exists Risk") { return Err(anyhow!("DeepSeek 拒绝朗读这段文字（内容审核未通过）")); }
        return Err(http_err(status.as_u16(), &body));
    }
    let mut bytes = resp.bytes().await.map_err(net::describe)?.to_vec();
    fix_streamed_wav(&mut bytes);
    Ok(bytes)
}

/// A WAV streamed before its length was known says 0xFFFFFFFF for the RIFF and data sizes; write the real ones so
/// players and the duration estimate read it as an ordinary file.
fn fix_streamed_wav(b: &mut [u8]) {
    if b.len() < 12 || !b.starts_with(b"RIFF") || &b[8..12] != b"WAVE" { return; }
    let mut i = 12;
    while i + 8 <= b.len() {
        let size = u32::from_le_bytes([b[i + 4], b[i + 5], b[i + 6], b[i + 7]]);
        if &b[i..i + 4] == b"data" {
            if size == u32::MAX || size == 0 || i + 8 + size as usize > b.len() {
                let data = ((b.len() - i - 8) & !1) as u32;
                b[i + 4..i + 8].copy_from_slice(&data.to_le_bytes());
                let riff = (b.len() - 8) as u32;
                b[4..8].copy_from_slice(&riff.to_le_bytes());
            }
            return;
        }
        i += 8 + size as usize + (size as usize & 1);
    }
}

// ---- System TTS (macOS say / Windows SAPI / Linux espeak-ng) -------------------------------------

async fn system_tts(voice: &str, text: &str, rate: f64) -> Result<Vec<u8>> {
    let voice = voice.trim().to_string();
    let text = text.to_string();
    tokio::task::spawn_blocking(move || system_tts_sync(&voice, &text, rate))
        .await.map_err(|e| anyhow!("系统语音任务中断：{e}"))?
}

#[cfg(target_os = "macos")]
const NOVELTY_VOICES: &[&str] = &[
    "Albert", "Bad News", "Bahh", "Bells", "Boing", "Bubbles", "Cellos", "Good News",
    "Jester", "Junior", "Kathy", "Organ", "Ralph", "Superstar", "Trinoids", "Whisper", "Wobble", "Zarvox",
    "Eddy", "Flo", "Grandma", "Grandpa", "Reed", "Rocko", "Sandy", "Shelley",
];

#[cfg(target_os = "macos")]
fn pick_macos_default_voice(text: &str) -> Option<String> {
    let has_cjk = text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
    let voices = list_system_voices();
    let matches_lang = |v: &SystemVoice| {
        if has_cjk { v.lang.starts_with("zh") } else { v.lang.starts_with("en") }
    };
    // Prefer Enhanced/Premium voices first, then Tingting / Samantha.
    for needle in ["Premium", "Enhanced", if has_cjk { "Tingting" } else { "Samantha" }] {
        if let Some(v) = voices.iter().find(|v| matches_lang(v) && v.name.contains(needle)) {
            return Some(v.id.clone());
        }
    }
    voices.into_iter().find(matches_lang).map(|v| v.id)
}

#[cfg(target_os = "macos")]
fn system_tts_sync(voice: &str, text: &str, rate: f64) -> Result<Vec<u8>> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let tmp = std::env::temp_dir().join(format!("subcast-say-{}.wav", uuid::Uuid::new_v4().simple()));
    let wpm = (180.0 * rate.clamp(0.5, 2.0)).round() as u32;
    let resolved = if !voice.is_empty() { Some(voice.to_string()) } else { pick_macos_default_voice(text) };
    let mut cmd = Command::new("/usr/bin/say");
    if let Some(ref v) = resolved { cmd.args(["-v", v]); }
    cmd.args(["-r", &wpm.to_string(), "-o"]).arg(&tmp)
        .args(["--data-format=LEI16@24000"])
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| anyhow!("无法启动 macOS 系统语音"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(text.as_bytes());
    }
    let out = child.wait_with_output()?;
    if !out.status.success() {
        let _ = std::fs::remove_file(&tmp);
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(anyhow!("系统语音合成失败：{}", if msg.is_empty() { "请更换系统音色".into() } else { msg }));
    }
    let bytes = std::fs::read(&tmp)?;
    let _ = std::fs::remove_file(&tmp);
    Ok(bytes)
}

#[cfg(windows)]
fn system_tts_sync(voice: &str, text: &str, rate: f64) -> Result<Vec<u8>> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    let tmp = std::env::temp_dir().join(format!("subcast-sapi-{}.wav", uuid::Uuid::new_v4().simple()));
    let txt_file = std::env::temp_dir().join(format!("subcast-sapi-{}.txt", uuid::Uuid::new_v4().simple()));
    std::fs::write(&txt_file, text)?;
    let lang = if text.chars().any(|c| ('\u{3400}'..='\u{9fff}').contains(&c)) { "zh" } else { "en" };
    let sapi_rate = ((rate - 1.0) * 6.0).round().clamp(-10.0, 10.0) as i32;
    let script = format!(
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Speech; \
         $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; \
         $s.Rate = {sapi_rate}; \
         $voices = @($s.GetInstalledVoices() | Where-Object Enabled | ForEach-Object VoiceInfo); \
         $v = $voices | Where-Object Name -eq $env:SC_VOICE | Select-Object -First 1; \
         if (!$v) {{ $v = $voices | Where-Object {{ $_.Culture.TwoLetterISOLanguageName -eq '{lang}' }} | Select-Object -First 1 }}; \
         if ($v) {{ $s.SelectVoice($v.Name) }}; \
         $s.SetOutputToWaveFile($env:SC_OUT); \
         $t = [System.IO.File]::ReadAllText($env:SC_TXT, [System.Text.Encoding]::UTF8); \
         $s.Speak($t); $s.Dispose()"
    );
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .env("SC_VOICE", voice)
        .env("SC_OUT", &tmp)
        .env("SC_TXT", &txt_file)
        .creation_flags(0x08000000)
        .output();
    let _ = std::fs::remove_file(&txt_file);
    let out = out.map_err(|_| anyhow!("无法启动 Windows 系统语音"))?;
    if !out.status.success() {
        let _ = std::fs::remove_file(&tmp);
        return Err(anyhow!("系统语音合成失败，请切换 Edge 或其他引擎"));
    }
    let bytes = std::fs::read(&tmp);
    let _ = std::fs::remove_file(&tmp);
    let bytes = bytes?;
    if bytes.len() <= 44 || !bytes.starts_with(b"RIFF") {
        return Err(anyhow!("系统语音没有生成音频，请检查 Windows 语音包或更换音色"));
    }
    Ok(bytes)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn system_tts_sync(voice: &str, text: &str, rate: f64) -> Result<Vec<u8>> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let tmp = std::env::temp_dir().join(format!("subcast-espeak-{}.wav", uuid::Uuid::new_v4().simple()));
    let wpm = (160.0 * rate.clamp(0.5, 2.0)).round() as u32;
    let bin = if Command::new("espeak-ng").arg("--version").output().is_ok() { "espeak-ng" } else { "espeak" };
    let mut cmd = Command::new(bin);
    cmd.args(["-v", if voice.is_empty() { "cmn" } else { voice }, "-s", &wpm.to_string(), "-w"]).arg(&tmp)
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| anyhow!("未找到系统语音工具（espeak-ng），建议使用 Edge 在线语音"))?;
    if let Some(mut stdin) = child.stdin.take() { let _ = stdin.write_all(text.as_bytes()); }
    let out = child.wait_with_output()?;
    if !out.status.success() {
        let _ = std::fs::remove_file(&tmp);
        return Err(anyhow!("系统语音合成失败，建议使用 Edge 在线语音"));
    }
    let bytes = std::fs::read(&tmp)?;
    let _ = std::fs::remove_file(&tmp);
    Ok(bytes)
}

/// Lists available OS voices (Chinese and English first) for the System TTS picker.
pub fn list_system_voices() -> Vec<SystemVoice> {
    #[cfg(target_os = "macos")]
    {
        let Ok(out) = std::process::Command::new("/usr/bin/say").args(["-v", "?"]).output() else { return vec![] };
        let text = String::from_utf8_lossy(&out.stdout);
        let mut voices = Vec::new();
        for line in text.lines() {
            let Some((left, _)) = line.split_once('#') else { continue };
            let trimmed = left.trim_end();
            let Some(pos) = trimmed.rfind(|c: char| c.is_whitespace()) else { continue };
            let lang = trimmed[pos..].trim();
            let name = trimmed[..pos].trim();
            if name.is_empty() || lang.is_empty() { continue; }
            let lower = name.to_lowercase();
            if lower.contains("eloquence") || lower.contains("super-compact") { continue; }
            if NOVELTY_VOICES.iter().any(|n| {
                let nl = n.to_lowercase();
                lower == nl || lower.starts_with(&format!("{nl} ("))
            }) { continue; }
            if lang.starts_with("zh") || lang.starts_with("en") || lang.starts_with("ja") {
                voices.push(SystemVoice { id: name.to_string(), name: name.to_string(), lang: lang.to_string() });
            }
        }
        let rank = |v: &SystemVoice| {
            let lang_rank = if v.lang.starts_with("zh_CN") { 0 } else if v.lang.starts_with("zh") { 1 } else if v.lang.starts_with("en") { 2 } else { 3 };
            let quality_rank = if v.name.contains("Premium") { 0 } else if v.name.contains("Enhanced") { 1 } else if v.name.contains("Tingting") || v.name.contains("Samantha") || v.name.contains("Meijia") || v.name.contains("Sinji") || v.name.contains("Daniel") { 2 } else { 3 };
            (lang_rank, quality_rank, v.name.clone())
        };
        voices.sort_by_key(rank);
        voices.dedup_by(|a, b| a.id == b.id);
        voices
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Speech; \
            (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | Where-Object Enabled | \
            ForEach-Object { \"$($_.VoiceInfo.Name)`t$($_.VoiceInfo.Culture.Name)\" }";
        let Ok(out) = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(0x08000000)
            .output() else { return vec![] };
        let mut voices: Vec<SystemVoice> = String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| {
            let (name, lang) = l.split_once('\t')?;
            let (name, lang) = (name.trim(), lang.trim());
            (!name.is_empty()).then(|| SystemVoice { id: name.to_string(), name: name.to_string(), lang: lang.to_string() })
        }).collect();
        voices.sort_by_key(|v| (if v.lang.starts_with("zh") { 0 } else if v.lang.starts_with("en") { 1 } else { 2 }, v.name.clone()));
        voices
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        vec![
            SystemVoice { id: "cmn".into(), name: "Mandarin (cmn)".into(), lang: "zh-CN".into() },
            SystemVoice { id: "en".into(), name: "English (en)".into(), lang: "en-US".into() },
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imported_pokka_uses_a_separate_audio_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let key = |protocol, model| local_cache_key(data, protocol, Some(model), "sample".into());
        assert_eq!(key("local", "pokka"), "sample");
        let dir = local_tts::models_dir(data).join("pokka");
        std::fs::create_dir_all(&dir).unwrap();
        let m: Value = serde_json::from_str(include_str!("pokka_mini_q8.json")).unwrap();
        std::fs::write(dir.join(".complete"), m["revision"].as_str().unwrap()).unwrap();
        assert_eq!(key("local", "pokka"), "q8-sample");
        assert_eq!(key("local", "mili"), "sample");
        assert_eq!(key("openai", "pokka"), "sample");
    }

    #[test]
    fn all_engines_use_prosody_shaped_v3_cache_key() {
        let base_req = |protocol: &str| TtsRequest {
            engine: protocol.into(),
            protocol: protocol.into(),
            base_url: None,
            model: Some("melo".into()),
            voice: "zf_001".into(),
            resource: None,
            text: "测试".into(),
            rate: Some(1.0),
            needs_key: Some(false),
            prefetch: false,
            deepseek_key_source: None,
        };
        let mut h_old = Sha256::new();
        h_old.update("v1|local|local||melo||zf_001|1.00|测试".as_bytes());
        let old_key = hex::encode(&h_old.finalize()[..12]);
        for engine in ["local", "system", "m5", "neutts", "doubao", "deepseek", "mimo", "openai", "edge"] {
            let mut h_v1 = Sha256::new();
            h_v1.update(format!("v1|{engine}|{engine}||melo||zf_001|1.00|测试").as_bytes());
            let v1_key = hex::encode(&h_v1.finalize()[..12]);
            assert_ne!(cache_key(&base_req(engine), "测试", 1.0), v1_key);
        }
        assert_ne!(cache_key(&base_req("local"), "测试", 1.0), old_key);
    }

    #[test]
    fn cloud_prosody_trims_long_period_tail_silence() {
        let sr = 24_000usize;
        let mut samples = vec![0.0f32; sr * 300 / 1000];
        for i in 0..(sr * 300 / 1000) {
            samples.push(0.5 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / sr as f32).sin());
        }
        samples.extend(vec![0.0f32; sr * 600 / 1000]);
        let raw_wav = cloud::wav_bytes(&samples, sr as u32);
        let shaped = tts_prosody::process_single_wav(&raw_wav, "第一句结束。");
        let dur_ms = audio_duration(&shaped, "wav") * 1000.0;
        assert!(
            (430.0..=475.0).contains(&dur_ms),
            "expected trimmed cloud utterance ~450ms (20ms lead + 300ms + 65ms trail + 65ms period pause), got {dur_ms:.1}ms"
        );
    }

    #[test]
    fn window_cache_key_changes_with_sentence_boundaries() {
        let req = TtsWindowRequest {
            engine: "local".into(),
            protocol: "local".into(),
            base_url: None,
            model: Some("kokoro".into()),
            voice: "zf_001".into(),
            resource: None,
            texts: vec![],
            rate: Some(1.0),
            needs_key: Some(false),
            prefetch: false,
            deepseek_key_source: None,
        };
        let k1 = window_cache_key(&req, &["甲乙".into(), "丙".into()], 1.0);
        let k2 = window_cache_key(&req, &["甲".into(), "乙丙".into()], 1.0);
        assert_ne!(k1, k2);
    }

    #[tokio::test]
    async fn cloud_window_handles_concurrent_symbol_segments() {
        let tmp = tempfile::tempdir().unwrap();
        let req = TtsWindowRequest {
            engine: "mimo".into(),
            protocol: "mimo".into(),
            base_url: None,
            model: Some("mimo-v2.5-tts".into()),
            voice: "mimo_default".into(),
            resource: None,
            texts: vec!["※".into(), "***".into()],
            rate: Some(1.0),
            needs_key: Some(true),
            prefetch: false,
            deepseek_key_source: None,
        };
        let win = synthesize_window(tmp.path(), req).await.unwrap();
        assert_eq!(win.spans.len(), 2);
        assert!(win.seconds > 0.5);
    }

    #[test]
    fn wav_duration_matches_samples() {
        let samples = vec![0.0f32; 24_000 * 3 / 2]; // 1.5 s at 24 kHz
        let wav = cloud::wav_bytes(&samples, 24_000);
        let secs = audio_duration(&wav, "wav");
        assert!((secs - 1.5).abs() < 0.01, "got {secs}");
    }

    #[test]
    fn cache_key_varies_by_engine_voice_and_rate() {
        let base = TtsRequest {
            engine: "edge".into(),
            protocol: "edge".into(),
            base_url: None,
            model: None,
            voice: "zh-CN-YunxiNeural".into(),
            resource: None,
            text: "你好".into(),
            rate: Some(1.0),
            needs_key: Some(false),
            prefetch: false,
            deepseek_key_source: None,
        };
        let k1 = cache_key(&base, "你好", 1.0);
        let k2 = cache_key(&base, "你好", 1.25);
        let mut other = base.clone();
        other.voice = "zh-CN-XiaoxiaoNeural".into();
        let k3 = cache_key(&other, "你好", 1.0);
        assert_ne!(k1, k2);
        assert_ne!(k1, k3);
        assert_eq!(k1.len(), 24);
    }

    #[test]
    fn edge_voice_adapts_to_text_language() {
        assert_eq!(
            resolve_edge_voice_for_text("zh-CN-YunxiNeural", "Slow down and savor every great idea."),
            "en-US-AndrewMultilingualNeural"
        );
        assert_eq!(
            resolve_edge_voice_for_text("zh-CN-XiaoxiaoNeural", "Slow down and savor every great idea."),
            "en-US-AvaMultilingualNeural"
        );
        assert_eq!(
            resolve_edge_voice_for_text("zh-CN-YunxiNeural", "慢下来，细品每一篇好文章。"),
            "zh-CN-YunxiNeural"
        );
        assert_eq!(
            resolve_edge_voice_for_text("en-US-AriaNeural", "这是一段中文测试内容。"),
            "zh-CN-XiaoxiaoNeural"
        );
        assert_eq!(
            resolve_edge_voice_for_text("en-US-AndrewMultilingualNeural", "这是一段中文测试内容。"),
            "en-US-AndrewMultilingualNeural"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_lists_system_voices() {
        let voices = list_system_voices();
        assert!(!voices.is_empty());
    }

    #[test]
    fn prefetch_generation_aborts_when_foreground_bumps() {
        let start = TTS_GENERATION.load(Ordering::SeqCst);
        assert!(!is_prefetch_cancelled(false, start));
        assert!(!is_prefetch_cancelled(true, start));
        TTS_GENERATION.fetch_add(1, Ordering::SeqCst);
        assert!(is_prefetch_cancelled(true, start));
        assert!(!is_prefetch_cancelled(false, start));
    }
}

#[cfg(test)]
mod deepseek_wav_tests {
    #[test]
    fn streamed_wav_gets_real_sizes() {
        let mut b = b"RIFF\xff\xff\xff\xffWAVEfmt \x10\0\0\0\x01\0\x01\0\xc0\x5d\0\0\x80\xbb\0\0\x02\0\x10\0data\xff\xff\xff\xff".to_vec();
        b.extend_from_slice(&[0u8; 100]);
        super::fix_streamed_wav(&mut b);
        assert_eq!(u32::from_le_bytes([b[4], b[5], b[6], b[7]]) as usize, b.len() - 8);
        assert_eq!(u32::from_le_bytes([b[40], b[41], b[42], b[43]]), 100);
        let before = b.clone();
        super::fix_streamed_wav(&mut b);
        assert_eq!(b, before);
    }
}
