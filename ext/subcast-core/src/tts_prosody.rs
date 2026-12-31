//! [INPUT]: 单声道或多声道 PCM WAV / 可解码音频字节与对应文本标点。
//! [OUTPUT]: 统一离线语音的 PCM 首尾静音裁剪、句内超长静音压缩、按标点注入停顿，以及多句无缝窗口拼接与精确句偏移表（SegmentSpan）。
//! [POS]: 所有离线 TTS 引擎（sherpa-onnx、系统语音及未来本地模型）共用的模型无关韵律后处理层。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::f32::consts::PI;

const FRAME_MS: usize = 10;
const LEAD_PAD_MS: usize = 20;
const TRAIL_PAD_MS: usize = 65;
const EDGE_FADE_MS: usize = 15;
const INTERNAL_SILENCE_MAX_MS: usize = 420;
const INTERNAL_SILENCE_BASE_MS: f32 = 300.0;
const INTERNAL_SILENCE_CAP_MS: f32 = 480.0;
const INTERNAL_SILENCE_SLOPE: f32 = 0.25;
const CROSSFADE_MS: usize = 12;

/// Exact playback time range (in seconds) for one sentence inside a stitched window WAV.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SegmentSpan {
    pub index: usize,
    pub start: f64,
    pub end: f64,
}

/// Encodes mono `f32` samples in `[-1.0, 1.0]` as standard 16-bit LE PCM WAV bytes.
pub fn encode_wav_pcm16(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    crate::cloud::wav_bytes(samples, sample_rate)
}

/// Decodes WAV bytes (PCM 16-bit LE or IEEE Float 32-bit LE, mixing channels to mono)
/// and falls back to `symphonia` for compressed or non-standard containers.
pub fn decode_wav_mono_f32(bytes: &[u8]) -> Result<(Vec<f32>, u32)> {
    if let Some(decoded) = parse_standard_wav(bytes) {
        return Ok(decoded);
    }
    decode_via_symphonia(bytes)
}

fn parse_standard_wav(bytes: &[u8]) -> Option<(Vec<f32>, u32)> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let mut pos = 12usize;
    let mut audio_format = 0u16;
    let mut channels = 0u16;
    let mut sample_rate = 0u32;
    let mut bits_per_sample = 0u16;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]);
        pos += 8;
        let avail = bytes.len().saturating_sub(pos);
        let chunk_len = if size == u32::MAX || (size as usize) > avail {
            avail
        } else {
            size as usize
        };
        let chunk = &bytes[pos..pos + chunk_len];
        if id == b"fmt " && chunk.len() >= 16 {
            audio_format = u16::from_le_bytes([chunk[0], chunk[1]]);
            channels = u16::from_le_bytes([chunk[2], chunk[3]]);
            sample_rate = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
            bits_per_sample = u16::from_le_bytes([chunk[14], chunk[15]]);
        } else if id == b"data" {
            data_slice = Some(chunk);
            break;
        }
        pos = pos.saturating_add(chunk_len);
        if chunk_len % 2 == 1 {
            pos = pos.saturating_add(1);
        }
    }

    let data = data_slice?;
    if channels == 0 || sample_rate == 0 {
        return None;
    }
    let ch = channels as usize;
    match (audio_format, bits_per_sample) {
        (1, 16) => {
            let frame_bytes = ch * 2;
            let frames = data.len() / frame_bytes;
            let mut out = Vec::with_capacity(frames);
            for f in 0..frames {
                let base = f * frame_bytes;
                let mut sum = 0.0f32;
                for c in 0..ch {
                    let o = base + c * 2;
                    sum += i16::from_le_bytes([data[o], data[o + 1]]) as f32 / 32768.0;
                }
                out.push(sum / ch as f32);
            }
            Some((out, sample_rate))
        }
        (3, 32) => {
            let frame_bytes = ch * 4;
            let frames = data.len() / frame_bytes;
            let mut out = Vec::with_capacity(frames);
            for f in 0..frames {
                let base = f * frame_bytes;
                let mut sum = 0.0f32;
                for c in 0..ch {
                    let o = base + c * 4;
                    sum += f32::from_le_bytes([data[o], data[o + 1], data[o + 2], data[o + 3]]);
                }
                out.push((sum / ch as f32).clamp(-1.0, 1.0));
            }
            Some((out, sample_rate))
        }
        _ => None,
    }
}

fn decode_via_symphonia(bytes: &[u8]) -> Result<(Vec<f32>, u32)> {
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::DecoderOptions;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    let mss = MediaSourceStream::new(Box::new(std::io::Cursor::new(bytes.to_vec())), Default::default());
    let probed = symphonia::default::get_probe()
        .format(&Hint::new(), mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| anyhow!("无法识别音频格式：{e}"))?;
    let mut format = probed.format;
    let track = format
        .default_track()
        .ok_or_else(|| anyhow!("音频没有可用音轨"))?;
    let track_id = track.id;
    let mut sample_rate = track.codec_params.sample_rate.unwrap_or(0);
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| anyhow!("无法创建音频解码器：{e}"))?;

    let mut out = Vec::<f32>::new();
    while let Ok(packet) = format.next_packet() {
        if packet.track_id() != track_id {
            continue;
        }
        if let Ok(decoded) = decoder.decode(&packet) {
            let spec = *decoded.spec();
            if sample_rate == 0 {
                sample_rate = spec.rate;
            }
            let ch = spec.channels.count().max(1);
            let frames = decoded.frames();
            let mut buf = SampleBuffer::<f32>::new(frames as u64, spec);
            buf.copy_interleaved_ref(decoded);
            let interleaved = buf.samples();
            for frame in interleaved.chunks_exact(ch) {
                let sum: f32 = frame.iter().copied().sum();
                out.push((sum / ch as f32).clamp(-1.0, 1.0));
            }
        }
    }
    if out.is_empty() || sample_rate == 0 {
        return Err(anyhow!("解码后的音频为空"));
    }
    Ok((out, sample_rate))
}

/// Linearly resamples mono audio when stitching outputs from mismatched sample rates.
pub fn resample_linear(samples: &[f32], from_sr: u32, to_sr: u32) -> Vec<f32> {
    if samples.is_empty() || from_sr == 0 || to_sr == 0 || from_sr == to_sr {
        return samples.to_vec();
    }
    let ratio = from_sr as f64 / to_sr as f64;
    let out_len = ((samples.len() as f64) / ratio).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src_pos = i as f64 * ratio;
        let idx = src_pos.floor() as usize;
        let frac = (src_pos - idx as f64) as f32;
        let a = samples[idx.min(samples.len() - 1)];
        let b = samples[(idx + 1).min(samples.len() - 1)];
        out.push(a + (b - a) * frac);
    }
    out
}

#[inline]
fn ms_to_samples(sample_rate: u32, ms: usize) -> usize {
    ((sample_rate as u64 * ms as u64) / 1000) as usize
}

#[inline]
fn frame_rms(slice: &[f32]) -> f32 {
    if slice.is_empty() {
        return 0.0;
    }
    let sum_sq: f32 = slice.iter().map(|s| s * s).sum();
    (sum_sq / slice.len() as f32).sqrt()
}

/// Trims excessive leading/trailing silence, applies 5ms cosine edge fades,
/// and smoothly compresses abnormally long internal silence gaps.
pub fn shape_utterance_pcm(samples: &[f32], sample_rate: u32) -> Vec<f32> {
    let min_len = ms_to_samples(sample_rate, 20).max(1);
    if samples.len() < min_len || sample_rate == 0 {
        return samples.to_vec();
    }

    let peak = samples.iter().fold(0.0f32, |m, s| m.max(s.abs()));
    if peak < 0.002 {
        return samples.to_vec();
    }

    let hop = ms_to_samples(sample_rate, FRAME_MS).max(1);
    let thresh = (0.012f32.min(peak * 0.08)).max(0.002);
    let tail_thresh = (0.005f32.min(peak * 0.035)).max(0.0015);

    let num_frames = (samples.len() + hop - 1) / hop;
    let mut first_active = None;
    let mut last_active = None;
    for f in 0..num_frames {
        let start = f * hop;
        let end = (start + hop).min(samples.len());
        let rms = frame_rms(&samples[start..end]);
        if first_active.is_none() && rms > thresh {
            first_active = Some(f);
        }
        if rms > tail_thresh {
            last_active = Some(f);
        }
    }

    let (Some(first_f), Some(last_f)) = (first_active, last_active) else {
        return samples.to_vec();
    };

    let lead_pad = ms_to_samples(sample_rate, LEAD_PAD_MS);
    let trail_pad = ms_to_samples(sample_rate, TRAIL_PAD_MS);
    let trim_start = (first_f * hop).saturating_sub(lead_pad);
    let trim_end = ((last_f + 1) * hop).saturating_add(trail_pad).min(samples.len());
    let mut trimmed = samples[trim_start..trim_end].to_vec();

    // Compress overly long internal dead air (> 220ms -> 180..=260ms with 8ms crossfade)
    let compressed = compress_internal_silence(&trimmed, sample_rate, thresh);
    if compressed.len() < trimmed.len() {
        trimmed = compressed;
    }

    // Apply gentle half-cosine fade in/out to avoid clicks on cut boundaries
    if trimmed.len() > min_len {
        let fade = ms_to_samples(sample_rate, EDGE_FADE_MS).min(trimmed.len() / 4);
        if fade > 1 {
            for i in 0..fade {
                let t = i as f32 / (fade - 1) as f32;
                let gain = 0.5 * (1.0 - (PI * t).cos());
                trimmed[i] *= gain;
                let tail_idx = trimmed.len() - 1 - i;
                trimmed[tail_idx] *= gain;
            }
        }
    }

    trimmed
}

fn compress_internal_silence(samples: &[f32], sample_rate: u32, thresh: f32) -> Vec<f32> {
    let hop = ms_to_samples(sample_rate, FRAME_MS).max(1);
    let max_gap_frames = INTERNAL_SILENCE_MAX_MS / FRAME_MS;
    let num_frames = (samples.len() + hop - 1) / hop;
    if num_frames <= max_gap_frames + 2 {
        return samples.to_vec();
    }

    let mut is_silent = vec![false; num_frames];
    for (f, flag) in is_silent.iter_mut().enumerate() {
        let start = f * hop;
        let end = (start + hop).min(samples.len());
        *flag = frame_rms(&samples[start..end]) <= thresh;
    }

    let mut first_voice = 0usize;
    while first_voice < num_frames && is_silent[first_voice] {
        first_voice += 1;
    }
    let mut last_voice = num_frames;
    while last_voice > first_voice && is_silent[last_voice - 1] {
        last_voice -= 1;
    }

    let crossfade = ms_to_samples(sample_rate, CROSSFADE_MS).max(1);
    let mut out = Vec::with_capacity(samples.len());
    let mut cursor_sample = 0usize;
    let mut changed = false;

    let mut f = first_voice;
    while f < last_voice {
        if !is_silent[f] {
            f += 1;
            continue;
        }
        let gap_start_f = f;
        while f < last_voice && is_silent[f] {
            f += 1;
        }
        let gap_end_f = f;
        let gap_frames = gap_end_f - gap_start_f;
        if gap_frames <= max_gap_frames {
            continue;
        }

        let gap_start_s = gap_start_f * hop;
        let gap_end_s = (gap_end_f * hop).min(samples.len());
        let gap_ms = ((gap_end_s - gap_start_s) as f32 * 1000.0) / sample_rate as f32;
        let keep_ms = (INTERNAL_SILENCE_BASE_MS + (gap_ms - INTERNAL_SILENCE_MAX_MS as f32) * INTERNAL_SILENCE_SLOPE)
            .min(INTERNAL_SILENCE_CAP_MS);
        let keep_samples = ms_to_samples(sample_rate, keep_ms.round() as usize);
        if gap_end_s.saturating_sub(gap_start_s) <= keep_samples + crossfade {
            continue;
        }

        changed = true;
        let head_keep = keep_samples / 2;
        let tail_keep = keep_samples - head_keep;
        let left_end = (gap_start_s + head_keep).min(gap_end_s);
        let right_start = gap_end_s.saturating_sub(tail_keep).max(left_end);

        out.extend_from_slice(&samples[cursor_sample..left_end]);

        let fade_len = crossfade
            .min(gap_end_s.saturating_sub(right_start))
            .min(left_end.saturating_sub(cursor_sample));
        if fade_len > 1 && out.len() >= fade_len && right_start + fade_len <= samples.len() {
            let out_len = out.len();
            for i in 0..fade_len {
                let t = i as f32 / (fade_len - 1) as f32;
                let w_out = 0.5 * (1.0 + (PI * t).cos());
                let w_in = 1.0 - w_out;
                out[out_len - fade_len + i] =
                    out[out_len - fade_len + i] * w_out + samples[right_start + i] * w_in;
            }
            cursor_sample = right_start + fade_len;
        } else {
            cursor_sample = right_start;
        }
    }

    if !changed {
        return samples.to_vec();
    }
    out.extend_from_slice(&samples[cursor_sample..]);
    out
}

/// Computes the desired trailing pause in milliseconds at 1.0x speed.
/// When `playbackRate` changes on the client, silence scales proportionally.
pub fn boundary_pause_ms(text: &str, in_window: bool) -> u32 {
    let trimmed = text.trim_end();
    let ch = trimmed
        .chars()
        .rev()
        .find(|c| !matches!(c, '"' | '\'' | '”' | '’' | '」' | '』' | '）' | ')' | '】' | '》' | ']'));
    match ch {
        Some('，' | ',' | '、' | '：' | ':' | '；' | ';') => {
            if in_window { 75 } else { 0 }
        }
        Some('。' | '！' | '？' | '.' | '!' | '?' | '…') => {
            if in_window { 175 } else { 65 }
        }
        _ => {
            if in_window { 220 } else { 95 }
        }
    }
}

/// 文本是否包含至少一个可发声的文字或数字字符。
pub fn has_speakable_chars(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}

/// 统一 TTS 文本严格白名单净化：保留文字/数字、韵律标点与词间空格，剥离控制符、非韵律标点（如 ※）、装饰符与 emoji。
pub fn sanitize_for_tts(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut prev_space = true;
    for ch in text.chars() {
        let keep = ch.is_alphanumeric()
            || matches!(
                ch,
                '，' | '。'
                    | '！'
                    | '？'
                    | '；'
                    | '：'
                    | '、'
                    | ','
                    | '.'
                    | '!'
                    | '?'
                    | ';'
                    | ':'
                    | '…'
                    | '—'
                    | '–'
                    | '-'
                    | '\''
                    | '’'
                    | '"'
                    | '“'
                    | '”'
                    | '('
                    | ')'
                    | '（'
                    | '）'
                    | '《'
                    | '》'
                    | '「'
                    | '」'
                    | '『'
                    | '』'
                    | '/'
                    | '%'
                    | '@'
            );
        if keep {
            if prev_space
                && matches!(
                    ch,
                    '，' | '。'
                        | '！'
                        | '？'
                        | '；'
                        | '：'
                        | '、'
                        | ','
                        | '.'
                        | '!'
                        | '?'
                        | ';'
                        | ':'
                        | '…'
                        | ')'
                        | '）'
                        | '》'
                        | '」'
                        | '』'
                )
                && out.ends_with(' ')
            {
                out.pop();
            }
            out.push(ch);
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    let trimmed = out.trim();
    if !has_speakable_chars(trimmed) {
        return String::new();
    }
    trimmed
        .trim_start_matches(['，', ',', '；', ';', '：', ':', '、', '—', '–', '-', ' '])
        .to_string()
}

/// 生成指定时长的单声道静音 WAV（用于场景分隔符停顿或极端符号段兜底）。
pub fn silence_wav(duration_ms: u32, sample_rate: u32) -> Vec<u8> {
    let sr = sample_rate.max(8_000);
    let len = ms_to_samples(sr, duration_ms as usize).max(1);
    encode_wav_pcm16(&vec![0.0; len], sr)
}

/// 将容易触发截断或失败的长句从中点附近二分（优先选标点，其次空格，最后字符中点）。
pub fn split_for_retry(text: &str) -> Option<(String, String)> {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let total = chars.len();
    if total < 6 {
        return None;
    }
    let mid = total / 2;
    let lo = total / 4;
    let hi = (total * 3) / 4;

    let mut best_punct: Option<(usize, usize)> = None;
    let mut best_space: Option<(usize, usize)> = None;
    for (idx, &(_, ch)) in chars.iter().enumerate().take(hi).skip(lo) {
        let dist = idx.abs_diff(mid);
        if matches!(ch, '。' | '！' | '？' | '；' | '，' | '、' | ',' | '.' | '!' | '?' | ';' | ':')
        {
            if best_punct.is_none_or(|(_, d)| dist < d) {
                best_punct = Some((idx + 1, dist));
            }
        } else if ch.is_whitespace() && best_space.is_none_or(|(_, d)| dist < d) {
            best_space = Some((idx + 1, dist));
        }
    }

    let split_char_idx = best_punct
        .map(|(i, _)| i)
        .or_else(|| best_space.map(|(i, _)| i))
        .unwrap_or(mid);
    if split_char_idx == 0 || split_char_idx >= total {
        return None;
    }
    let byte_idx = chars[split_char_idx].0;
    let left = text[..byte_idx].trim();
    let right = text[byte_idx..].trim();
    if has_speakable_chars(left) && has_speakable_chars(right) {
        Some((left.to_string(), right.to_string()))
    } else {
        None
    }
}

/// Shapes a single synthesized utterance and appends a short boundary pause.
pub fn process_single_pcm(samples: &[f32], sample_rate: u32, text: &str) -> Vec<f32> {
    let mut shaped = shape_utterance_pcm(samples, sample_rate);
    let pause = ms_to_samples(sample_rate, boundary_pause_ms(text, false) as usize);
    if pause > 0 {
        shaped.resize(shaped.len() + pause, 0.0);
    }
    shaped
}

/// Processes a single WAV byte buffer; returns the original bytes if decoding fails.
pub fn process_single_wav(wav: &[u8], text: &str) -> Vec<u8> {
    let Ok((samples, sample_rate)) = decode_wav_mono_f32(wav) else {
        return wav.to_vec();
    };
    let shaped = process_single_pcm(&samples, sample_rate, text);
    encode_wav_pcm16(&shaped, sample_rate)
}

/// Stitches multiple `(samples, sample_rate, text)` segments into a single continuous WAV
/// with punctuation-calibrated pauses and exact per-segment timing spans.
pub fn stitch_window_pcm(segments: &[(Vec<f32>, u32, String)]) -> Result<(Vec<u8>, f64, Vec<SegmentSpan>)> {
    if segments.is_empty() {
        return Err(anyhow!("没有可拼接的语音片段"));
    }
    let target_sr = segments[0].1;
    if target_sr == 0 {
        return Err(anyhow!("音频采样率无效"));
    }

    let mut stitched = Vec::<f32>::new();
    let mut spans = Vec::with_capacity(segments.len());

    for (idx, (raw_samples, sr, text)) in segments.iter().enumerate() {
        let owned_resampled;
        let source = if *sr == target_sr {
            raw_samples.as_slice()
        } else {
            owned_resampled = resample_linear(raw_samples, *sr, target_sr);
            owned_resampled.as_slice()
        };

        let shaped = shape_utterance_pcm(source, target_sr);
        let is_last = idx + 1 == segments.len();
        let pause_samples = ms_to_samples(target_sr, boundary_pause_ms(text, !is_last) as usize);

        let start = stitched.len() as f64 / target_sr as f64;
        stitched.extend_from_slice(&shaped);
        if pause_samples > 0 {
            stitched.resize(stitched.len() + pause_samples, 0.0);
        }
        let end = stitched.len() as f64 / target_sr as f64;
        spans.push(SegmentSpan { index: idx, start, end });
    }

    let total_seconds = stitched.len() as f64 / target_sr as f64;
    let wav = encode_wav_pcm16(&stitched, target_sr);
    Ok((wav, total_seconds, spans))
}

/// Convenience wrapper to stitch already-encoded WAV segments.
pub fn stitch_window_wav(segments: &[(Vec<u8>, &str)]) -> Result<(Vec<u8>, f64, Vec<SegmentSpan>)> {
    let mut decoded = Vec::with_capacity(segments.len());
    for (wav, text) in segments {
        let (samples, sr) = decode_wav_mono_f32(wav)?;
        decoded.push((samples, sr, (*text).to_string()));
    }
    stitch_window_pcm(&decoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(sr: u32, ms: usize, amp: f32) -> Vec<f32> {
        let n = ms_to_samples(sr, ms);
        (0..n)
            .map(|i| amp * (2.0 * PI * 440.0 * i as f32 / sr as f32).sin())
            .collect()
    }

    fn silence(sr: u32, ms: usize) -> Vec<f32> {
        vec![0.0; ms_to_samples(sr, ms)]
    }

    #[test]
    fn trims_leading_and_trailing_silence_without_clipping() {
        let sr = 24_000;
        let mut samples = Vec::new();
        samples.extend(silence(sr, 250));
        samples.extend(sine(sr, 300, 0.5));
        samples.extend(silence(sr, 350));

        let out = shape_utterance_pcm(&samples, sr);
        let dur_ms = out.len() as f64 * 1000.0 / sr as f64;
        assert!(
            (370.0..=405.0).contains(&dur_ms),
            "expected ~385ms after trimming (20ms lead + 300ms + 65ms trail), got {dur_ms:.1}ms"
        );
        assert!(out.iter().all(|s| s.abs() <= 0.51));
        assert!(out[0].abs() < 0.01);
        assert!(out[out.len() - 1].abs() < 0.01);
    }

    #[test]
    fn compresses_long_internal_silence_smoothly() {
        let sr = 24_000;
        let mut samples = Vec::new();
        samples.extend(sine(sr, 200, 0.4));
        samples.extend(silence(sr, 600));
        samples.extend(sine(sr, 200, 0.4));

        let out = shape_utterance_pcm(&samples, sr);
        let dur_ms = out.len() as f64 * 1000.0 / sr as f64;
        // 200 + 200 + compressed gap (expected ~345ms; capped <= 480ms) + edge buffers
        assert!(
            (680.0..=780.0).contains(&dur_ms),
            "expected compressed total ~730ms, got {dur_ms:.1}ms"
        );

        let max_step = out
            .windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0f32, f32::max);
        assert!(max_step < 0.15, "unexpected discontinuity step {max_step}");
    }

    #[test]
    fn boundary_pauses_follow_punctuation_and_window_mode() {
        assert_eq!(boundary_pause_ms("这是逗号，", true), 75);
        assert_eq!(boundary_pause_ms("这是逗号，", false), 0);
        assert_eq!(boundary_pause_ms("这是句号。”", true), 175);
        assert_eq!(boundary_pause_ms("这是句号。”", false), 65);
        assert_eq!(boundary_pause_ms("章节标题", true), 220);
        assert_eq!(boundary_pause_ms("章节标题", false), 95);
    }

    #[test]
    fn stitch_window_produces_exact_spans_matching_total_duration() {
        let sr = 24_000;
        let segs = vec![
            (
                [silence(sr, 120), sine(sr, 300, 0.4), silence(sr, 200)].concat(),
                sr,
                "第一句结束。".to_string(),
            ),
            (
                [silence(sr, 100), sine(sr, 250, 0.4), silence(sr, 180)].concat(),
                sr,
                "中间停顿，".to_string(),
            ),
            (
                [silence(sr, 80), sine(sr, 200, 0.4), silence(sr, 150)].concat(),
                sr,
                "最后一句。".to_string(),
            ),
        ];

        let (wav, total_secs, spans) = stitch_window_pcm(&segs).unwrap();
        assert_eq!(spans.len(), 3);
        assert!((spans[0].start - 0.0).abs() < 1e-6);
        assert!((spans[0].end - spans[1].start).abs() < 1e-6);
        assert!((spans[1].end - spans[2].start).abs() < 1e-6);
        assert!((spans[2].end - total_secs).abs() < 1e-6);

        let decoded_secs = crate::speech::audio_duration(&wav, "wav");
        assert!((decoded_secs - total_secs).abs() < 0.002);

        // Segment 1 had 300ms voice + ~85ms pad + 175ms period pause ≈ 560ms
        let d0_ms = (spans[0].end - spans[0].start) * 1000.0;
        assert!((535.0..=590.0).contains(&d0_ms), "unexpected d0={d0_ms:.1}ms");

        // Segment 2 had 250ms voice + ~85ms pad + 75ms comma pause ≈ 410ms
        let d1_ms = (spans[1].end - spans[1].start) * 1000.0;
        assert!((385.0..=440.0).contains(&d1_ms), "unexpected d1={d1_ms:.1}ms");

        // Segment 3 (last) had 200ms voice + ~85ms pad + 65ms trail pause ≈ 350ms
        let d2_ms = (spans[2].end - spans[2].start) * 1000.0;
        assert!((325.0..=380.0).contains(&d2_ms), "unexpected d2={d2_ms:.1}ms");
    }

    #[test]
    fn roundtrips_wav_and_resamples_cleanly() {
        let sr = 44_100;
        let orig = sine(sr, 100, 0.3);
        let wav = encode_wav_pcm16(&orig, sr);
        let (decoded, out_sr) = decode_wav_mono_f32(&wav).unwrap();
        assert_eq!(out_sr, sr);
        assert_eq!(decoded.len(), orig.len());
        let resampled = resample_linear(&decoded, 44_100, 24_000);
        let expected_len = (orig.len() as f64 * 24_000.0 / 44_100.0).round() as usize;
        assert!((resampled.len() as isize - expected_len as isize).abs() <= 1);
    }

    #[test]
    fn sanitizes_symbols_builds_silence_and_splits_for_retry() {
        assert_eq!(sanitize_for_tts("※"), "");
        assert_eq!(sanitize_for_tts("★◆❖***"), "");
        assert_eq!(sanitize_for_tts("她头脑一热※决定写小说★。"), "她头脑一热 决定写小说。");
        assert_eq!(sanitize_for_tts("访问https://example.org/a1"), "访问https://example.org/a1");
        assert!(!has_speakable_chars("※ — ***"));
        assert!(has_speakable_chars("第 1 章"));

        let wav = silence_wav(420, 24_000);
        let (decoded, sr) = decode_wav_mono_f32(&wav).unwrap();
        assert_eq!(sr, 24_000);
        assert_eq!(decoded.len(), 10_080);

        let (a, b) = split_for_retry("这是上半句内容，这是下半句内容。").unwrap();
        assert_eq!(a, "这是上半句内容，");
        assert_eq!(b, "这是下半句内容。");
        assert!(split_for_retry("短句。").is_none());
    }
}
