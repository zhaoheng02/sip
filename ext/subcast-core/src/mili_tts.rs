//! In-process pure-Rust Mandarin Chinese TTS powered by `mili-tts` (`zh_frontend` + `chibi-tts`).
//!
//! Runs directly on CPU without spawning an external binary or Python/ONNX runtime, supporting
//! macOS, Windows, and Linux. Weights (~17.3 MiB total in `Q8_0`) are downloaded on demand by
//! `local_tts` into `tts-models/mili/`.
use anyhow::{anyhow, Context, Result};
use chibi_tts::model::{Model as TtsModel, Options as TtsOptions};
use parking_lot::Mutex;
use std::alloc::{alloc, dealloc, Layout};
use std::collections::HashMap;
use std::mem::ManuallyDrop;
use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::sync::{Arc, OnceLock};
use zh_frontend::symbols::symbol_id;
use zh_frontend::{MiliYomiZh, ZhFrontend};

const MAX_SENTENCE_CHARS: usize = 60;
const SENTENCE_PAUSE_MS: usize = 160;
const PEAK_LIMIT: f32 = 0.99;

const YOMI_REL_PATH: &str = "mili-yomi-zh/mili-yomi-zh-q8_0.gguf";

struct AlignedBytes {
    ptr: NonNull<u8>,
    len: usize,
    layout: Layout,
}

// SAFETY: The backing allocation is exclusively owned and immutable after construction.
unsafe impl Send for AlignedBytes {}
// SAFETY: Shared references only allow immutable reads.
unsafe impl Sync for AlignedBytes {}

impl AlignedBytes {
    const ALIGN: usize = 32;

    fn from_file(path: &Path) -> Result<Self> {
        let data = std::fs::read(path)
            .with_context(|| format!("读取 MiliTTS 模型文件失败：{}", path.display()))?;
        Self::from_slice(&data)
    }

    fn from_slice(data: &[u8]) -> Result<Self> {
        let alloc_size = data.len().max(1);
        let layout = Layout::from_size_align(alloc_size, Self::ALIGN)
            .map_err(|e| anyhow!("MiliTTS 内存对齐分配失败：{e}"))?;
        // SAFETY: `alloc_size >= 1` and `ALIGN` is a non-zero power of two.
        let raw = unsafe { alloc(layout) };
        let ptr = NonNull::new(raw)
            .ok_or_else(|| anyhow!("分配 MiliTTS 模型内存失败（{alloc_size} 字节）"))?;
        if !data.is_empty() {
            // SAFETY: `ptr` points to `alloc_size >= data.len()` freshly allocated non-overlapping bytes.
            unsafe {
                std::ptr::copy_nonoverlapping(data.as_ptr(), ptr.as_ptr(), data.len());
            }
        }
        Ok(Self {
            ptr,
            len: data.len(),
            layout,
        })
    }

    /// Borrows the backing bytes with `'static` lifetime.
    ///
    /// # Safety
    /// Caller must ensure `self` outlives every reference derived from the returned slice and
    /// that the buffer is never mutated while any such reference exists.
    unsafe fn as_static_slice(&self) -> &'static [u8] {
        // SAFETY: Guaranteed by caller invariants and immutable ownership.
        unsafe { std::slice::from_raw_parts(self.ptr.as_ptr(), self.len) }
    }
}

impl Drop for AlignedBytes {
    fn drop(&mut self) {
        // SAFETY: `self.ptr` was allocated with `self.layout` in `from_slice` and dropped once.
        unsafe {
            dealloc(self.ptr.as_ptr(), self.layout);
        }
    }
}

struct LoadedVoice {
    model: ManuallyDrop<TtsModel<'static>>,
    _bytes: ManuallyDrop<AlignedBytes>,
}

impl LoadedVoice {
    fn from_file(path: &Path) -> Result<Self> {
        let bytes = AlignedBytes::from_file(path)?;
        // SAFETY: `model` borrows `bytes` and is always dropped before `_bytes` in `Drop`.
        let slice = unsafe { bytes.as_static_slice() };
        let gguf = chibi_core::gguf::read(slice)
            .map_err(|e| anyhow!("解析 MiliTTS 音色 GGUF 失败（{}）：{e}", path.display()))?;
        let model = TtsModel::new(&gguf)
            .map_err(|e| anyhow!("加载 MiliTTS 音色模型失败（{}）：{e}", path.display()))?;
        Ok(Self {
            model: ManuallyDrop::new(model),
            _bytes: ManuallyDrop::new(bytes),
        })
    }
}

impl Drop for LoadedVoice {
    fn drop(&mut self) {
        // SAFETY: Drop `model` first so no reference into `_bytes` survives deallocation.
        unsafe {
            ManuallyDrop::drop(&mut self.model);
            ManuallyDrop::drop(&mut self._bytes);
        }
    }
}

const _: () = {
    const fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<LoadedVoice>();
};

#[derive(Default)]
struct MiliCache {
    frontend: Option<Arc<ZhFrontend>>,
    yomi: Option<(PathBuf, Arc<MiliYomiZh>)>,
    voices: HashMap<PathBuf, Arc<LoadedVoice>>,
}

static CACHE: OnceLock<Mutex<MiliCache>> = OnceLock::new();

fn cache() -> &'static Mutex<MiliCache> {
    CACHE.get_or_init(|| Mutex::new(MiliCache::default()))
}

/// Drops cached neural yomi and voice GGUF models (e.g. after deleting `tts-models/mili/`).
pub fn clear_cache() {
    let mut guard = cache().lock();
    guard.yomi = None;
    guard.voices.clear();
}

/// Maps requested voice IDs (including generic male/female fallback hints) to a MiliTTS speaker.
pub fn normalize_voice(voice: &str) -> &'static str {
    let v = voice.trim().to_ascii_lowercase();
    match v.as_str() {
        "linxi" => "linxi",
        "luchuan" => "luchuan",
        "suqing" => "suqing",
        _ if v.starts_with("zm_") || v.contains("yun") || v.contains("male") => "luchuan",
        _ => "suqing",
    }
}

fn voice_rel_path(voice: &str) -> String {
    let speaker = normalize_voice(voice);
    format!("mili-tts-zh/mili-tts-zh-{speaker}-q8_0.gguf")
}

fn load_handles(
    model_dir: &Path,
    voice: &str,
) -> Result<(Arc<ZhFrontend>, Option<Arc<MiliYomiZh>>, Arc<LoadedVoice>)> {
    let yomi_path = model_dir.join(YOMI_REL_PATH);
    let voice_path = model_dir.join(voice_rel_path(voice));

    let mut guard = cache().lock();
    let frontend = if let Some(fe) = &guard.frontend {
        Arc::clone(fe)
    } else {
        let fe = Arc::new(ZhFrontend::new());
        guard.frontend = Some(Arc::clone(&fe));
        fe
    };

    let yomi = if yomi_path.is_file() {
        if let Some((cached_path, cached_yomi)) = &guard.yomi {
            if cached_path == &yomi_path {
                Some(Arc::clone(cached_yomi))
            } else {
                let bytes = std::fs::read(&yomi_path)
                    .with_context(|| format!("读取 MiliTTS 多音字模型失败：{}", yomi_path.display()))?;
                let loaded = Arc::new(
                    MiliYomiZh::from_bytes(&bytes)
                        .map_err(|e| anyhow!("加载 MiliTTS 多音字模型失败：{e}"))?,
                );
                guard.yomi = Some((yomi_path, Arc::clone(&loaded)));
                Some(loaded)
            }
        } else {
            let bytes = std::fs::read(&yomi_path)
                .with_context(|| format!("读取 MiliTTS 多音字模型失败：{}", yomi_path.display()))?;
            let loaded = Arc::new(
                MiliYomiZh::from_bytes(&bytes)
                    .map_err(|e| anyhow!("加载 MiliTTS 多音字模型失败：{e}"))?,
            );
            guard.yomi = Some((yomi_path, Arc::clone(&loaded)));
            Some(loaded)
        }
    } else {
        None
    };

    let loaded_voice = if let Some(v) = guard.voices.get(&voice_path) {
        Arc::clone(v)
    } else {
        let v = Arc::new(LoadedVoice::from_file(&voice_path)?);
        guard.voices.insert(voice_path, Arc::clone(&v));
        v
    };

    Ok((frontend, yomi, loaded_voice))
}

fn limit_peak(samples: &mut [f32]) -> Result<()> {
    let mut peak = 0.0f32;
    for &s in samples.iter() {
        if !s.is_finite() {
            return Err(anyhow!("MiliTTS 生成了无效采样（NaN/Inf）"));
        }
        let abs = s.abs();
        if abs > peak {
            peak = abs;
        }
    }
    if peak > PEAK_LIMIT {
        let scale = PEAK_LIMIT / peak;
        for s in samples.iter_mut() {
            *s *= scale;
        }
    }
    Ok(())
}

/// Synthesizes Mandarin speech with MiliTTS and returns PCM16 mono WAV bytes (24 kHz).
pub fn synthesize_wav(model_dir: &Path, voice: &str, text: &str, rate: f64) -> Result<Vec<u8>> {
    let text = text.trim();
    if text.is_empty() {
        return Err(anyhow!("没有可朗读的文字"));
    }
    let (frontend, yomi, loaded_voice) = load_handles(model_dir, voice)?;
    let sentences = match &yomi {
        Some(y) => frontend.frontend_sentences_with_neural(text, MAX_SENTENCE_CHARS, y),
        None => frontend.frontend_sentences(text, MAX_SENTENCE_CHARS),
    };

    let sample_rate = loaded_voice.model.config.sample_rate as u32;
    let pause_samples = (sample_rate as usize) * SENTENCE_PAUSE_MS / 1000;
    let speed = rate.clamp(0.5, 2.0) as f32;
    let options = TtsOptions {
        voice: 0,
        speed,
        pitch_shift: 0.0,
        pitch_range: 1.0,
        seed: 0,
    };

    let mut all_samples: Vec<f32> = Vec::new();
    let mut emitted_any = false;
    for sentence in &sentences {
        if sentence.symbols.is_empty() {
            continue;
        }
        let mut ids = Vec::with_capacity(sentence.symbols.len());
        let mut tones = Vec::with_capacity(sentence.symbols.len());
        for (sym, &tone) in sentence.symbols.iter().zip(sentence.tones.iter()) {
            // 跳过个别词典外未知音素，用同一声音完成整句合成
            if let Some(id) = symbol_id(sym) {
                ids.push(usize::from(id));
                tones.push(usize::from(tone));
            }
        }
        if ids.is_empty() {
            continue;
        }
        let out = loaded_voice
            .model
            .synthesize::<String>(&ids, &tones, &options, None, None, Ok)
            .map_err(|e| anyhow!("MiliTTS 语音合成失败：{e}"))?;
        if out.audio.is_empty() {
            continue;
        }
        if emitted_any && pause_samples > 0 {
            all_samples.resize(all_samples.len() + pause_samples, 0.0);
        }
        all_samples.extend_from_slice(&out.audio);
        emitted_any = true;
    }

    if all_samples.is_empty() {
        return Err(anyhow!("MiliTTS 没有生成有效音频"));
    }
    limit_peak(&mut all_samples)?;
    Ok(crate::cloud::wav_bytes(&all_samples, sample_rate))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::time::Instant;

    #[test]
    fn normalize_voice_maps_known_and_fallback_voices() {
        assert_eq!(normalize_voice("suqing"), "suqing");
        assert_eq!(normalize_voice("LINXI"), "linxi");
        assert_eq!(normalize_voice("luchuan"), "luchuan");
        assert_eq!(normalize_voice("zm_009"), "luchuan");
        assert_eq!(normalize_voice("zh-CN-YunxiNeural"), "luchuan");
        assert_eq!(normalize_voice("male-qn-qingse"), "luchuan");
        assert_eq!(normalize_voice("zf_001"), "suqing");
        assert_eq!(normalize_voice(""), "suqing");
    }

    #[test]
    fn limit_peak_scales_and_rejects_non_finite() {
        let mut ok = [0.2f32, -0.5, 0.8];
        limit_peak(&mut ok).unwrap();
        assert_eq!(ok, [0.2, -0.5, 0.8]);

        let mut loud = [0.5f32, -1.98];
        limit_peak(&mut loud).unwrap();
        assert!((loud[1].abs() - PEAK_LIMIT).abs() < 1e-6);

        let mut bad = [0.0f32, f32::NAN];
        assert!(limit_peak(&mut bad).is_err());
    }

    /// Downloads `mili` Q8_0 GGUF weights from Hugging Face and synthesizes all 3 voices.
    /// `MILI_TTS_TEST_DIR=/tmp/sip-mili-tts-test MILI_TTS_SAMPLE_DIR=/path cargo test --release --lib mili_tts_end_to_end -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn mili_tts_end_to_end() {
        let data = std::env::var("MILI_TTS_TEST_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir().join("sip-mili-tts-test"));
        let sample_dir = std::env::var("MILI_TTS_SAMPLE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| data.join("samples"));
        std::fs::create_dir_all(&sample_dir).unwrap();

        let t_install = Instant::now();
        crate::local_tts::install(&data, "mili", Arc::new(AtomicBool::new(false)), false, |_, _| {})
            .await
            .unwrap();
        println!("mili: installed in {:.2}s", t_install.elapsed().as_secs_f64());
        assert!(crate::local_tts::status(&data)
            .models
            .iter()
            .any(|m| m.id == "mili" && m.installed));

        let test_text = "你好，这是细品朗读试听，慢下来，细品好内容。今天是2026年12月29日，一行人去中国银行办理业务。欢迎使用 Sip 细品，离线运行 AI、API 和 Rust 语音合成。";
        let model_dir = crate::local_tts::models_dir(&data).join("mili");

        for voice in ["suqing", "linxi", "luchuan"] {
            let t_load = Instant::now();
            let _ = load_handles(&model_dir, voice).unwrap();
            let load_ms = t_load.elapsed().as_secs_f64() * 1000.0;

            let t_synth = Instant::now();
            let wav = synthesize_wav(&model_dir, voice, test_text, 1.0).unwrap();
            let synth_s = t_synth.elapsed().as_secs_f64();

            assert!(wav.len() > 44 && &wav[0..4] == b"RIFF" && &wav[8..12] == b"WAVE");
            let sr = u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]);
            assert_eq!(sr, 24_000);
            let dur = crate::speech::audio_duration(&wav, "wav");
            let rtf = synth_s / dur;
            println!(
                "mili[{voice}]: load={load_ms:.1}ms, wav={} bytes, duration={dur:.2}s, synth={synth_s:.3}s, RTF={rtf:.4} ({:.1}x RT)",
                wav.len(),
                1.0 / rtf
            );
            assert!(dur > 1.0, "expected duration > 1.0s, got {dur}");
            assert!(rtf < 0.2, "expected RTF < 0.2, got {rtf}");
            std::fs::write(sample_dir.join(format!("{voice}.wav")), &wav).unwrap();
        }
    }
}
