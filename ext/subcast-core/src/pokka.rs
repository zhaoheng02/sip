//! [INPUT]: local_tts 核验Mini Web、Mini Q8 或完整版 Q8 数据包。pokka-core 提供分词和 CPU 推理。
//! [OUTPUT]: synthesize 合并同语种短句，仅在未触发 EOS 时兜底静音截止，保留句内停顿与自然尾韵，返回 24 kHz 单声道 WAV。卸载时清除缓存。
//! [POS]: 桌面与已配对扩展共享一份模型。播放器负责变速。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::cloud;
use anyhow::{Error, Result, ensure};
use parking_lot::Mutex;
use pokka_core::{
    GenParams, PokkaFrontend, PokkaModel, SilenceStopMonitor, apply_edge_fade,
    default_chunk_max_steps, short_chunk_silence_samples, trim_chunk_silence,
};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const IDLE: Duration = Duration::from_secs(90);
static ENGINE: Mutex<Option<Engine>> = Mutex::new(None);

struct Engine {
    dir: PathBuf,
    model: PokkaModel,
    frontend: PokkaFrontend,
    used: Instant,
}

pub(crate) fn reset_engine() {
    *ENGINE.lock() = None;
}

pub(super) fn unload(dir: &Path) {
    let mut guard = ENGINE.lock();
    if guard.as_ref().is_some_and(|e| e.dir == dir) {
        *guard = None;
    }
}

fn language(text: &str) -> &'static str {
    if text.chars().any(|c| matches!(c, 'ぁ'..='ヿ')) {
        return "ja";
    }
    if text.chars().any(|c| matches!(c, '一'..='鿿' | '㐀'..='䶿')) {
        return "zh";
    }
    pokka_core::frontend::detect_language(text)
}

// 只在语种切换时分开，短句交给官方分词器合并。
fn passages(text: &str) -> Vec<(&'static str, String)> {
    let mut groups: Vec<(&str, String)> = Vec::new();
    for sentence in text.split_inclusive(['。', '！', '？', '\n']) {
        if !sentence.chars().any(char::is_alphanumeric) {
            continue;
        }
        let lang = language(sentence);
        if let Some((_, current)) = groups.last_mut().filter(|(previous, _)| *previous == lang) {
            current.push_str(sentence);
        } else {
            groups.push((lang, sentence.to_owned()));
        }
    }
    groups
}

// 仅作为模型未触发 EOS（跑满 max_steps）或无逗号超短单分句的 runaway 兜底。
// 绝不在含逗号/顿号的句子上启用句中静音横切，以免把断句后面的语音直接裁掉。
fn silence_limit(chunk: &str, _lang: &str, tokens: usize, _sample_rate: usize) -> Option<usize> {
    short_chunk_silence_samples(chunk, tokens)
}

fn chunk_max_steps(tokens: usize) -> usize {
    default_chunk_max_steps(tokens).max(56)
}

// 按前一块末尾标点留出接近 Edge 语音的自然呼吸停顿（24 kHz 采样率）。
fn inter_chunk_pause_samples(prev_chunk: &str, sample_rate: usize) -> usize {
    let tail = prev_chunk.trim_end();
    let ms = if tail.ends_with(['。', '！', '？', '.', '!', '?']) {
        320
    } else if tail.ends_with(['；', ';', '：', ':', '…']) {
        240
    } else if tail.ends_with(['，', ',', '、', '—', '–']) {
        190
    } else {
        160
    };
    sample_rate * ms / 1000
}

// 温和裁剪首尾过长死寂，保留足够的起音与尾韵衰减并做 15ms 余弦淡入淡出。
fn trim_pokka_chunk(pcm: &[f32], sample_rate: usize) -> Vec<f32> {
    let raw = trim_chunk_silence(pcm);
    if raw.is_empty() {
        return raw;
    }
    let lead_pad = sample_rate * 25 / 1000;
    let trail_pad = sample_rate * 75 / 1000;
    let fade_samples = sample_rate * 15 / 1000;
    let mut out = Vec::with_capacity(lead_pad + raw.len() + trail_pad);
    // Use original samples right after trimmed region when available so tail decay is preserved
    let mut active_end = pcm.len();
    let thr_sq = 0.004_f32 * 0.004_f32;
    let hop = (sample_rate / 100).max(1);
    if let Some(pos) = pcm.rchunks(hop).position(|c| {
        let ss: f32 = c.iter().map(|x| x * x).sum();
        ss > thr_sq * c.len() as f32
    }) {
        active_end = pcm.len().saturating_sub(pos * hop);
    }
    let mut active_start = 0usize;
    if let Some(pos) = pcm.chunks(hop).position(|c| {
        let ss: f32 = c.iter().map(|x| x * x).sum();
        ss > thr_sq * c.len() as f32
    }) {
        active_start = pos * hop;
    }
    if active_end <= active_start {
        out.extend_from_slice(&raw);
    } else {
        let s = active_start.saturating_sub(lead_pad);
        let e = active_end.saturating_add(trail_pad).min(pcm.len());
        out.extend_from_slice(&pcm[s..e]);
    }
    let fade = fade_samples.min(out.len() / 4);
    apply_edge_fade(&mut out, fade);
    out
}

impl Engine {
    fn load(dir: PathBuf) -> Result<Self> {
        let root = dir.join(if dir.ends_with(super::FULL) {
            "pokka-q8"
        } else if super::local_import::is_q8_dir(&dir) {
            "pokka-mini-q8"
        } else {
            "pokka-mini-web"
        });
        let frontend = PokkaFrontend::from_bundle_dir(&root).map_err(Error::msg)?;
        let model = PokkaModel::from_dir(&root, true).map_err(Error::msg)?;
        Ok(Self {
            dir,
            model,
            frontend,
            used: Instant::now(),
        })
    }

    fn speak(&self, voice: &str, text: &str) -> Result<Vec<u8>> {
        let mut audio = Vec::new();
        let mut prev_chunk = String::new();
        let defaults = &self.model.config.defaults;
        let sr = defaults.sample_rate as usize;
        for (lang, paragraph) in passages(text) {
            let preset = match voice {
                "zh" | "en-us-f" | "en-us-m" | "en-gb-f" => voice,
                _ if lang == "en" => "en-us-f",
                _ => "zh",
            };
            let (frames, latents) = self.model.resolve_voice(preset, None).map_err(Error::msg)?;
            let variety = (lang == "en").then_some(if preset == "en-gb-f" {
                "en-GB"
            } else {
                "en-US"
            });
            for (chunk, _) in self.frontend.split_text_for_tts(
                &paragraph,
                lang,
                variety,
                pokka_core::chunking::default_max_tokens(lang),
            ) {
                let ids = self.frontend.encode(lang, &chunk, variety);
                if ids.len() <= 1 + usize::from(variety.is_some()) {
                    continue;
                }
                let params = GenParams {
                    max_steps: chunk_max_steps(ids.len()),
                    temp: defaults.temp,
                    eos_threshold: defaults.eos_threshold,
                    steps_after_eos: defaults.steps_after_eos,
                    min_steps_before_eos: defaults.min_steps_before_eos,
                    ..Default::default()
                };
                let (pcm, stats) = self
                    .model
                    .synthesize_tokens(&ids, latents, frames, &params, None);
                // 只有模型未触发 EOS（跑满 max_steps）时才启用静音截断，正常完成的句子保留完整语音。
                let hit_cap = stats.steps >= params.max_steps;
                let stop = if hit_cap {
                    silence_limit(&chunk, lang, ids.len(), sr)
                        .or(Some(sr.saturating_mul(6) / 5))
                        .and_then(|n| SilenceStopMonitor::new(n).check(&pcm))
                } else {
                    None
                };
                ensure!(
                    stop.is_some() || !hit_cap,
                    "Pokka 朗读未完成，请缩短句子"
                );
                let clip = trim_pokka_chunk(&pcm[..stop.unwrap_or(pcm.len())], sr);
                ensure!(
                    !clip.is_empty() && clip.iter().all(|x| x.is_finite()),
                    "Pokka 音频无效"
                );
                if !audio.is_empty() {
                    let gap = inter_chunk_pause_samples(&prev_chunk, sr);
                    audio.resize(audio.len() + gap, 0.0);
                }
                audio.extend(clip);
                prev_chunk = chunk;
            }
        }
        ensure!(!audio.is_empty(), "没有可朗读的文字");
        Ok(cloud::wav_bytes(&audio, defaults.sample_rate as u32))
    }
}

pub(super) async fn synthesize(dir: PathBuf, voice: &str, text: &str) -> Result<Vec<u8>> {
    ensure!(
        (1..=4096).contains(&text.trim().chars().count()),
        "请按段落朗读"
    );
    let (voice, text) = (voice.to_owned(), text.to_owned());
    tokio::task::spawn_blocking(move || {
        let mut guard = ENGINE.lock();
        if guard.as_ref().is_none_or(|e| e.dir != dir) {
            let engine = Engine::load(dir)?;
            if guard.is_none() {
                tokio::spawn(async {
                    loop {
                        tokio::time::sleep(IDLE).await;
                        let Some(mut guard) = ENGINE.try_lock() else {
                            continue;
                        };
                        if guard.as_ref().is_none_or(|e| e.used.elapsed() >= IDLE) {
                            *guard = None;
                            break;
                        }
                    }
                });
            }
            *guard = Some(engine);
        }
        let engine = guard.as_mut().unwrap();
        let result = engine.speak(&voice, &text);
        engine.used = Instant::now();
        result
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn group_short_sentences_until_language_changes() {
        let runs = passages("雨停了。天晴了！Let’s read together.");
        assert_eq!(
            runs,
            vec![
                ("zh", "雨停了。天晴了！".into()),
                ("en", "Let’s read together.".into())
            ]
        );
        assert_eq!(silence_limit("清晨，图书馆刚刚开门。", "zh", 28, 24000), None);
        assert_eq!(silence_limit("雨停了。天晴了！", "zh", 22, 24000), None);
        assert!(chunk_max_steps(5) >= 56);
        assert!(inter_chunk_pause_samples("雨停了。", 24000) > inter_chunk_pause_samples("清晨，", 24000));
    }

    #[test]
    fn trim_pokka_chunk_preserves_tail_decay_and_fades_smoothly() {
        let sr = 24_000usize;
        let mut pcm = vec![0.0f32; sr / 5];
        for i in 0..(sr * 3 / 10) {
            pcm.push((i as f32 * 0.08).sin() * 0.4);
        }
        pcm.extend(std::iter::repeat_n(0.0f32, sr / 3));
        let out = trim_pokka_chunk(&pcm, sr);
        let dur_ms = out.len() * 1000 / sr;
        assert!((370..=420).contains(&dur_ms), "unexpected dur={dur_ms}ms");
        assert!(out[0].abs() < 0.01 && out[out.len() - 1].abs() < 0.01);
    }

    #[test]
    #[ignore = "requires local pokka mini model in SIP_DATA_DIR or default Sip data dir"]
    fn diagnose_real_pokka_truncation() {
        let dir = std::env::var_os("SIP_DATA_DIR")
            .map(PathBuf::from)
            .or_else(|| dirs::data_dir().map(|d| d.join("ai.qiaomu.sip")))
            .unwrap()
            .join("media-core/tts-models/pokka");
        let engine = Engine::load(dir).unwrap();
        let defaults = &engine.model.config.defaults;
        let sr = defaults.sample_rate as usize;
        let cases = [
            "今天天气真好。",
            "清晨，图书馆刚刚开门。",
            "说起来，这件事其实很简单。",
            "你好，欢迎使用细品阅读。",
            "如果一个系统在设计之初没有考虑扩展性，那么后期每次修改都会变得非常痛苦。",
            "下载使用 Pokka Mini 生成语音时，每句断句后面的语音会消失，停止还挺别扭。",
            "The quick brown fox jumps over the lazy dog, and then pauses gently.",
            "雨停了。天晴了！我们出门走走吧。",
        ];
        for text in cases {
            println!("=== INPUT: {text} ===");
            for (lang, paragraph) in passages(text) {
                let preset = if lang == "en" { "en-us-f" } else { "zh" };
                let (frames, latents) = engine.model.resolve_voice(preset, None).unwrap();
                let variety = (lang == "en").then_some("en-US");
                for (chunk, _) in engine.frontend.split_text_for_tts(
                    &paragraph,
                    lang,
                    variety,
                    pokka_core::chunking::default_max_tokens(lang),
                ) {
                    let ids = engine.frontend.encode(lang, &chunk, variety);
                    let max_steps = default_chunk_max_steps(ids.len());
                    let params = GenParams {
                        max_steps,
                        temp: defaults.temp,
                        eos_threshold: defaults.eos_threshold,
                        steps_after_eos: defaults.steps_after_eos,
                        min_steps_before_eos: defaults.min_steps_before_eos,
                        ..Default::default()
                    };
                    let (pcm, stats) = engine
                        .model
                        .synthesize_tokens(&ids, latents, frames, &params, None);
                    let lim = silence_limit(&chunk, lang, ids.len(), sr);
                    let stop = lim.and_then(|n| SilenceStopMonitor::new(n).check(&pcm));
                    let upstream_lim = short_chunk_silence_samples(&chunk, ids.len());
                    let upstream_stop =
                        upstream_lim.and_then(|n| SilenceStopMonitor::new(n).check(&pcm));
                    let trimmed_stopped = trim_chunk_silence(&pcm[..stop.unwrap_or(pcm.len())]);
                    let trimmed_full = trim_chunk_silence(&pcm);
                    let shaped_stopped =
                        crate::tts_prosody::shape_utterance_pcm(&trimmed_stopped, sr as u32);
                    let shaped_full =
                        crate::tts_prosody::shape_utterance_pcm(&trimmed_full, sr as u32);
                    let last_active_full = pcm
                        .rchunks(240)
                        .position(|c| {
                            let ss: f32 = c.iter().map(|x| x * x).sum();
                            ss > 0.005 * 0.005 * c.len() as f32
                        })
                        .map(|from_end| pcm.len().saturating_sub(from_end * 240));
                    println!(
                        "  lang={lang} tokens={} steps={}/{} raw={}ms lastActive={}ms lim={:?} stop={:?}ms (upstreamStop={:?}ms) trimStop={}ms trimFull={}ms shapeStop={}ms shapeFull={}ms chunk={:?}",
                        ids.len(),
                        stats.steps,
                        max_steps,
                        pcm.len() * 1000 / sr,
                        last_active_full.unwrap_or(0) * 1000 / sr,
                        lim.map(|n| n * 1000 / sr),
                        stop.map(|n| n * 1000 / sr),
                        upstream_stop.map(|n| n * 1000 / sr),
                        trimmed_stopped.len() * 1000 / sr,
                        trimmed_full.len() * 1000 / sr,
                        shaped_stopped.len() * 1000 / sr,
                        shaped_full.len() * 1000 / sr,
                        chunk,
                    );
                }
            }
        }
    }
}
