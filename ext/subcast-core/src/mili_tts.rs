//! In-process pure-Rust bilingual ZH-EN TTS powered by `mili-tts` v0.3.1
//! (`zh_frontend` + `en_frontend` + frozen `zh-en-l1-1` trunk + `126 KiB` `.film.gguf` adapters).
//!
//! Runs directly on CPU without spawning an external binary or Python/ONNX runtime, supporting
//! macOS, Windows, and Linux. Weights (~8.07 MiB total with `mili-yomi-zh` `Q8_0`) are bundled
//! in the app resources directory and can also be overridden in `tts-models/mili/`.
//!
//! The bilingual sentence reader below is ported from Apache-2.0 `kevinzhow/mili-tts@v0.3.1`
//! (`web/wasm/src/bilingual.rs`).
use anyhow::{anyhow, Context, Result};
use chibi_tts::film::FilmAdapter;
use chibi_tts::model::{Model as TtsModel, Options as TtsOptions};
use en_frontend::EnFrontend;
use parking_lot::Mutex;
use std::alloc::{alloc, dealloc, Layout};
use std::collections::HashMap;
use std::mem::ManuallyDrop;
use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::sync::{Arc, OnceLock};
use zh_frontend::{MiliYomiZh, TextSpan, ZhFrontend};

const SENTENCE_PAUSE_MS: usize = 160;
const PEAK_LIMIT: f32 = 0.99;

const YOMI_REL_PATH: &str = "mili-yomi-zh/mili-yomi-zh-q8_0.gguf";
const TRUNK_REL_PATH: &str = "mili-tts-zh-en/mili-tts-zh-en-v0.3.0-trunk-pn1p0-q8_0.gguf";

// Bilingual reader constants matching `kevinzhow/mili-tts@v0.3.1`.
const MAX_CHARS_ZH: usize = 60;
const MAX_CHARS_EN: usize = 180;
const MAX_CHARS_CS: usize = 120;
const ZH_EN_EN_STRESS_OFFSET: u8 = 5;
const CALIBRATED_SPEED_ZH: f32 = 0.98;
const CALIBRATED_SPEED_EN: f32 = 0.92;
const CALIBRATED_SPEED_CS: f32 = 0.95;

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

struct LoadedTrunk {
    model: ManuallyDrop<TtsModel<'static>>,
    symbols_to_id: HashMap<String, usize>,
    _bytes: ManuallyDrop<AlignedBytes>,
}

impl LoadedTrunk {
    fn from_file(path: &Path) -> Result<Self> {
        let bytes = AlignedBytes::from_file(path)?;
        // SAFETY: `model` borrows `bytes` and is always dropped before `_bytes` in `Drop`.
        let slice = unsafe { bytes.as_static_slice() };
        let gguf = chibi_core::gguf::read(slice)
            .map_err(|e| anyhow!("解析 MiliTTS 主干 GGUF 失败（{}）：{e}", path.display()))?;
        let model = TtsModel::new(&gguf)
            .map_err(|e| anyhow!("加载 MiliTTS 主干模型失败（{}）：{e}", path.display()))?;
        let symbols_to_id = model
            .config
            .symbols
            .iter()
            .enumerate()
            .map(|(id, sym)| (sym.clone(), id))
            .collect();
        Ok(Self {
            model: ManuallyDrop::new(model),
            symbols_to_id,
            _bytes: ManuallyDrop::new(bytes),
        })
    }
}

impl Drop for LoadedTrunk {
    fn drop(&mut self) {
        // SAFETY: Drop `model` first so no reference into `_bytes` survives deallocation.
        unsafe {
            ManuallyDrop::drop(&mut self.model);
            ManuallyDrop::drop(&mut self._bytes);
        }
    }
}

struct LoadedFilm {
    adapter: ManuallyDrop<FilmAdapter<'static>>,
    _bytes: ManuallyDrop<AlignedBytes>,
}

impl LoadedFilm {
    fn from_file(path: &Path, trunk: &LoadedTrunk) -> Result<Self> {
        let bytes = AlignedBytes::from_file(path)?;
        // SAFETY: `adapter` borrows `bytes` and is always dropped before `_bytes` in `Drop`.
        let slice = unsafe { bytes.as_static_slice() };
        let gguf = chibi_core::gguf::read(slice)
            .map_err(|e| anyhow!("解析 MiliTTS 音色适配器失败（{}）：{e}", path.display()))?;
        let adapter = FilmAdapter::new(&gguf, &trunk.model.config)
            .map_err(|e| anyhow!("加载 MiliTTS 音色适配器失败（{}）：{e}", path.display()))?;
        Ok(Self {
            adapter: ManuallyDrop::new(adapter),
            _bytes: ManuallyDrop::new(bytes),
        })
    }
}

impl Drop for LoadedFilm {
    fn drop(&mut self) {
        // SAFETY: Drop `adapter` first so no reference into `_bytes` survives deallocation.
        unsafe {
            ManuallyDrop::drop(&mut self.adapter);
            ManuallyDrop::drop(&mut self._bytes);
        }
    }
}

const _: () = {
    const fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<LoadedTrunk>();
    assert_send_sync::<LoadedFilm>();
};

#[derive(Default)]
struct MiliCache {
    zh_frontend: Option<Arc<ZhFrontend>>,
    en_frontend: Option<Arc<EnFrontend>>,
    yomi: Option<(PathBuf, Arc<MiliYomiZh>)>,
    trunk: Option<(PathBuf, Arc<LoadedTrunk>)>,
    adapters: HashMap<PathBuf, Arc<LoadedFilm>>,
}

static CACHE: OnceLock<Mutex<MiliCache>> = OnceLock::new();

fn cache() -> &'static Mutex<MiliCache> {
    CACHE.get_or_init(|| Mutex::new(MiliCache::default()))
}

/// Drops cached neural yomi, frozen trunk, and FiLM adapter GGUFs (e.g. after deleting user overrides).
pub fn clear_cache() {
    let mut guard = cache().lock();
    guard.yomi = None;
    guard.trunk = None;
    guard.adapters.clear();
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

fn film_rel_path(voice: &str) -> String {
    let speaker = normalize_voice(voice);
    format!("mili-tts-zh-en/mili-tts-zh-en-v0.3.0-{speaker}-pn1p0-q8_0.film.gguf")
}

struct MiliHandles {
    zh: Arc<ZhFrontend>,
    en: Arc<EnFrontend>,
    yomi: Option<Arc<MiliYomiZh>>,
    trunk: Arc<LoadedTrunk>,
    film: Arc<LoadedFilm>,
}

fn load_handles(model_dir: &Path, voice: &str) -> Result<MiliHandles> {
    let yomi_path = model_dir.join(YOMI_REL_PATH);
    let trunk_path = model_dir.join(TRUNK_REL_PATH);
    let film_path = model_dir.join(film_rel_path(voice));

    let mut guard = cache().lock();
    let zh = if let Some(fe) = &guard.zh_frontend {
        Arc::clone(fe)
    } else {
        let fe = Arc::new(ZhFrontend::new());
        guard.zh_frontend = Some(Arc::clone(&fe));
        fe
    };

    let en = if let Some(fe) = &guard.en_frontend {
        Arc::clone(fe)
    } else {
        let fe = Arc::new(EnFrontend::new());
        guard.en_frontend = Some(Arc::clone(&fe));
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

    let trunk = if let Some((cached_path, cached_trunk)) = &guard.trunk {
        if cached_path == &trunk_path {
            Arc::clone(cached_trunk)
        } else {
            let loaded = Arc::new(LoadedTrunk::from_file(&trunk_path)?);
            guard.trunk = Some((trunk_path, Arc::clone(&loaded)));
            guard.adapters.clear();
            loaded
        }
    } else {
        let loaded = Arc::new(LoadedTrunk::from_file(&trunk_path)?);
        guard.trunk = Some((trunk_path, Arc::clone(&loaded)));
        guard.adapters.clear();
        loaded
    };

    let film = if let Some(cached_film) = guard.adapters.get(&film_path) {
        Arc::clone(cached_film)
    } else {
        let loaded = Arc::new(LoadedFilm::from_file(&film_path, &trunk)?);
        guard.adapters.insert(film_path, Arc::clone(&loaded));
        loaded
    };

    Ok(MiliHandles {
        zh,
        en,
        yomi,
        trunk,
        film,
    })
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

// ---- Bilingual ZH-EN frontend (`zh-en-l1-1`, 111 symbols, 9 tone/stress values) ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CalibratedLanguage {
    Zh,
    En,
    Cs,
}

impl CalibratedLanguage {
    const fn default_speed(self) -> f32 {
        match self {
            Self::Zh => CALIBRATED_SPEED_ZH,
            Self::En => CALIBRATED_SPEED_EN,
            Self::Cs => CALIBRATED_SPEED_CS,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct BilingualSentence {
    symbols: Vec<String>,
    tones: Vec<u8>,
    default_speed: f32,
}

#[inline]
fn is_hanzi_char(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF)
}

fn detect_language(text: &str) -> CalibratedLanguage {
    let mut has_zh = false;
    let mut has_en = false;
    for ch in text.chars() {
        if is_hanzi_char(ch) {
            has_zh = true;
        } else if ch.is_ascii_alphabetic() {
            has_en = true;
        }
        if has_zh && has_en {
            return CalibratedLanguage::Cs;
        }
    }
    if has_en {
        CalibratedLanguage::En
    } else {
        CalibratedLanguage::Zh
    }
}

#[inline]
fn is_non_phone(sym: &str) -> bool {
    matches!(
        sym,
        "<pad>" | "<bos>" | "<eos>" | "<sp>" | "#1" | "#2" | "," | "." | "?" | "!" | "—" | "…"
    )
}

#[inline]
fn is_punct_symbol(sym: &str) -> bool {
    matches!(sym, "," | "." | "?" | "!" | "—" | "…")
}

#[inline]
fn is_break_symbol(sym: &str) -> bool {
    matches!(sym, "#1" | "#2")
}

#[inline]
fn convert_en_span(span: en_frontend::TextSpan, char_offset: usize, utf16_offset: usize) -> TextSpan {
    TextSpan {
        char_start: span.char_start + char_offset,
        char_end: span.char_end + char_offset,
        utf16_start: span.utf16_start + utf16_offset,
        utf16_end: span.utf16_end + utf16_offset,
    }
}

fn has_pronounceable_phone(symbols: &[String]) -> bool {
    symbols.iter().any(|s| !is_non_phone(s))
}

fn trim_trailing_breaks(
    symbols: &mut Vec<String>,
    tones: &mut Vec<u8>,
    symbol_spans: &mut Vec<Option<TextSpan>>,
) {
    while symbols.last().is_some_and(|s| is_break_symbol(s)) {
        symbols.pop();
        tones.pop();
        symbol_spans.pop();
    }
}

fn push_punct(
    symbols: &mut Vec<String>,
    tones: &mut Vec<u8>,
    symbol_spans: &mut Vec<Option<TextSpan>>,
    sym: &str,
    span: Option<TextSpan>,
) {
    if !has_pronounceable_phone(symbols) {
        return;
    }
    trim_trailing_breaks(symbols, tones, symbol_spans);
    if symbols.last().map(String::as_str) == Some(sym) {
        if let (Some(Some(last)), Some(cur)) = (symbol_spans.last_mut(), span) {
            *last = last.merge(cur);
        }
        return;
    }
    symbols.push(sym.to_string());
    tones.push(0);
    symbol_spans.push(span);
}

fn push_pause(
    symbols: &mut Vec<String>,
    tones: &mut Vec<u8>,
    symbol_spans: &mut Vec<Option<TextSpan>>,
) {
    if !symbols.last().is_some_and(|s| !is_non_phone(s)) {
        return;
    }
    symbols.push("#2".to_string());
    tones.push(0);
    symbol_spans.push(None);
}

fn phonemize_zh_slice(
    zh: &ZhFrontend,
    yomi: Option<&MiliYomiZh>,
    slice_text: &str,
    char_offset: usize,
    utf16_offset: usize,
) -> Option<BilingualSentence> {
    let mut fo = match yomi {
        Some(y) => zh.to_zh_l1_with_spans_and_neural(slice_text, y),
        None => zh.to_zh_l1_with_spans(slice_text),
    };
    if fo.symbols.is_empty() || !has_pronounceable_phone(&fo.symbols) {
        return None;
    }
    fo.offset_spans(char_offset, utf16_offset);
    Some(BilingualSentence {
        symbols: fo.symbols,
        tones: fo.tones,
        default_speed: CalibratedLanguage::Zh.default_speed(),
    })
}

fn append_en_inner(
    en: &EnFrontend,
    run_text: &str,
    char_offset: usize,
    utf16_offset: usize,
    symbols: &mut Vec<String>,
    tones: &mut Vec<u8>,
    symbol_spans: &mut Vec<Option<TextSpan>>,
) {
    let fo = en.frontend(run_text);
    if fo.symbols.len() <= 2 {
        return;
    }
    let mut prev_span: Option<en_frontend::TextSpan> = None;
    for ((sym, &st), &sp) in fo
        .symbols
        .iter()
        .zip(fo.stress.iter())
        .zip(fo.spans.iter())
        .skip(1)
        .take(fo.symbols.len() - 2)
    {
        let mapped_span = sp.map(|s| convert_en_span(s, char_offset, utf16_offset));
        if is_punct_symbol(sym) {
            push_punct(symbols, tones, symbol_spans, sym, mapped_span);
            prev_span = None;
            continue;
        }
        if is_break_symbol(sym) {
            if symbols.last().is_some_and(|s| !is_non_phone(s)) {
                symbols.push(sym.clone());
                tones.push(0);
                symbol_spans.push(None);
            }
            prev_span = None;
            continue;
        }
        let is_ph = !is_non_phone(sym) && sym != "<unk>";
        if is_ph {
            let need_word_break = match prev_span {
                Some(prev) => sp != Some(prev),
                None => symbols.last().is_some_and(|s| !is_non_phone(s)),
            };
            if need_word_break {
                symbols.push("#1".to_string());
                tones.push(0);
                symbol_spans.push(None);
            }
        }
        let mapped_tone = if st > 0 { st + ZH_EN_EN_STRESS_OFFSET } else { 0 };
        symbols.push(sym.clone());
        tones.push(mapped_tone);
        symbol_spans.push(mapped_span);
        prev_span = if is_ph { sp } else { None };
    }
}

fn phonemize_en_slice(
    en: &EnFrontend,
    slice_text: &str,
    char_offset: usize,
    utf16_offset: usize,
) -> Option<BilingualSentence> {
    let mut symbols = vec!["<bos>".to_string()];
    let mut tones = vec![0u8];
    let mut symbol_spans = vec![None];

    append_en_inner(
        en,
        slice_text,
        char_offset,
        utf16_offset,
        &mut symbols,
        &mut tones,
        &mut symbol_spans,
    );

    trim_trailing_breaks(&mut symbols, &mut tones, &mut symbol_spans);
    if !has_pronounceable_phone(&symbols) {
        return None;
    }

    symbols.push("<eos>".to_string());
    tones.push(0);
    symbol_spans.push(None);

    Some(BilingualSentence {
        symbols,
        tones,
        default_speed: CalibratedLanguage::En.default_speed(),
    })
}

enum CodeSwitchRun<'a> {
    English {
        text: &'a str,
        char_offset: usize,
        utf16_offset: usize,
    },
    Chinese {
        text: &'a str,
        char_offset: usize,
        utf16_offset: usize,
    },
}

fn is_english_word_inner(chars: &[char], idx: usize) -> bool {
    let ch = chars[idx];
    if ch.is_ascii_alphanumeric() {
        return true;
    }
    if matches!(ch, '\'' | '\u{2019}' | '-' | '.') {
        let prev_ok = idx > 0 && chars[idx - 1].is_ascii_alphanumeric();
        let next_ok = idx + 1 < chars.len() && chars[idx + 1].is_ascii_alphanumeric();
        return prev_ok && next_ok;
    }
    false
}

fn segment_code_switch(text: &str) -> Vec<CodeSwitchRun<'_>> {
    let chars: Vec<char> = text.chars().collect();
    let mut byte_pos = Vec::with_capacity(chars.len() + 1);
    let mut utf16_pos = Vec::with_capacity(chars.len() + 1);
    let mut u16_acc = 0usize;
    for (b, ch) in text.char_indices() {
        byte_pos.push(b);
        utf16_pos.push(u16_acc);
        u16_acc += ch.len_utf16();
    }
    byte_pos.push(text.len());
    utf16_pos.push(u16_acc);

    let mut runs = Vec::new();
    let mut i = 0usize;
    let n = chars.len();

    while i < n {
        if chars[i].is_ascii_alphabetic() {
            let start = i;
            let mut end = i;
            loop {
                while end < n && is_english_word_inner(&chars, end) {
                    end += 1;
                }
                let mut sp = end;
                while sp < n && chars[sp] == ' ' {
                    sp += 1;
                }
                if sp > end && sp < n && chars[sp].is_ascii_alphabetic() {
                    end = sp;
                    continue;
                }
                break;
            }
            runs.push(CodeSwitchRun::English {
                text: &text[byte_pos[start]..byte_pos[end]],
                char_offset: start,
                utf16_offset: utf16_pos[start],
            });
            i = end;
        } else {
            let start = i;
            while i < n && !chars[i].is_ascii_alphabetic() {
                i += 1;
            }
            runs.push(CodeSwitchRun::Chinese {
                text: &text[byte_pos[start]..byte_pos[i]],
                char_offset: start,
                utf16_offset: utf16_pos[start],
            });
        }
    }
    runs
}

fn peel_leading_punct<'a>(
    run_text: &'a str,
    base_char: usize,
    base_utf16: usize,
    symbols: &mut Vec<String>,
    tones: &mut Vec<u8>,
    symbol_spans: &mut Vec<Option<TextSpan>>,
) -> (&'a str, usize, usize) {
    let chars: Vec<char> = run_text.chars().collect();
    let mut byte_pos = Vec::with_capacity(chars.len() + 1);
    let mut utf16_pos = Vec::with_capacity(chars.len() + 1);
    let mut u16_acc = 0usize;
    for (b, ch) in run_text.char_indices() {
        byte_pos.push(b);
        utf16_pos.push(u16_acc);
        u16_acc += ch.len_utf16();
    }
    byte_pos.push(run_text.len());
    utf16_pos.push(u16_acc);

    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        if matches!(ch, '“' | '‘' | '「' | '『' | '（' | '(' | '《' | '【' | '[') {
            break;
        }
        if matches!(ch, '”' | '’' | '」' | '』' | '）' | ')' | '》' | '】' | ']' | '"' | '\'') {
            i += 1;
            continue;
        }
        if ch == '.' && i + 2 < chars.len() && chars[i + 1] == '.' && chars[i + 2] == '.' {
            let start = i;
            while i < chars.len() && chars[i] == '.' {
                i += 1;
            }
            let span = Some(TextSpan {
                char_start: base_char + start,
                char_end: base_char + i,
                utf16_start: base_utf16 + utf16_pos[start],
                utf16_end: base_utf16 + utf16_pos[i],
            });
            push_punct(symbols, tones, symbol_spans, "…", span);
            continue;
        }
        if ch == '-' && i + 1 < chars.len() && chars[i + 1] == '-' {
            let start = i;
            while i < chars.len() && chars[i] == '-' {
                i += 1;
            }
            let span = Some(TextSpan {
                char_start: base_char + start,
                char_end: base_char + i,
                utf16_start: base_utf16 + utf16_pos[start],
                utf16_end: base_utf16 + utf16_pos[i],
            });
            push_punct(symbols, tones, symbol_spans, "—", span);
            continue;
        }
        let mapped = match ch {
            '，' | ',' | '；' | ';' => Some(","),
            '。' | '.' => Some("."),
            '？' | '?' => Some("?"),
            '！' | '!' => Some("!"),
            '：' | ':' | '…' => Some("…"),
            '—' | '–' => Some("—"),
            '、' | '～' | '~' => {
                push_pause(symbols, tones, symbol_spans);
                i += 1;
                continue;
            }
            _ => None,
        };
        if let Some(sym) = mapped {
            let span = Some(TextSpan {
                char_start: base_char + i,
                char_end: base_char + i + 1,
                utf16_start: base_utf16 + utf16_pos[i],
                utf16_end: base_utf16 + utf16_pos[i + 1],
            });
            push_punct(symbols, tones, symbol_spans, sym, span);
            i += 1;
            continue;
        }
        break;
    }

    (
        &run_text[byte_pos[i]..],
        base_char + i,
        base_utf16 + utf16_pos[i],
    )
}

fn phonemize_cs_slice(
    zh: &ZhFrontend,
    en: &EnFrontend,
    yomi: Option<&MiliYomiZh>,
    slice_text: &str,
    char_offset: usize,
    utf16_offset: usize,
) -> Option<BilingualSentence> {
    let mut symbols = vec!["<bos>".to_string()];
    let mut tones = vec![0u8];
    let mut symbol_spans = vec![None];

    for run in segment_code_switch(slice_text) {
        match run {
            CodeSwitchRun::English {
                text,
                char_offset: run_c,
                utf16_offset: run_u16,
            } => {
                append_en_inner(
                    en,
                    text,
                    char_offset + run_c,
                    utf16_offset + run_u16,
                    &mut symbols,
                    &mut tones,
                    &mut symbol_spans,
                );
            }
            CodeSwitchRun::Chinese {
                text,
                char_offset: run_c,
                utf16_offset: run_u16,
            } => {
                let (rest, rest_c, rest_u16) = peel_leading_punct(
                    text,
                    char_offset + run_c,
                    utf16_offset + run_u16,
                    &mut symbols,
                    &mut tones,
                    &mut symbol_spans,
                );
                if rest.trim().is_empty() {
                    continue;
                }
                let mut fo = match yomi {
                    Some(y) => zh.to_zh_l1_with_spans_and_neural(rest, y),
                    None => zh.to_zh_l1_with_spans(rest),
                };
                if fo.symbols.len() <= 2 {
                    continue;
                }
                fo.offset_spans(rest_c, rest_u16);
                let inner_len = fo.symbols.len() - 2;
                for ((sym, &t), &sp) in fo
                    .symbols
                    .iter()
                    .zip(fo.tones.iter())
                    .zip(fo.symbol_spans.iter())
                    .skip(1)
                    .take(inner_len)
                {
                    if is_punct_symbol(sym) {
                        push_punct(&mut symbols, &mut tones, &mut symbol_spans, sym, sp);
                        continue;
                    }
                    if is_break_symbol(sym) {
                        if symbols.last().is_some_and(|s| !is_non_phone(s)) {
                            symbols.push(sym.clone());
                            tones.push(0);
                            symbol_spans.push(None);
                        }
                        continue;
                    }
                    if !is_non_phone(sym) && symbols.last().is_some_and(|s| !is_non_phone(s)) {
                        let prev_is_en = symbols
                            .last()
                            .is_some_and(|s| s.bytes().all(|b| b.is_ascii_uppercase()));
                        if prev_is_en {
                            symbols.push("#1".to_string());
                            tones.push(0);
                            symbol_spans.push(None);
                        }
                    }
                    symbols.push(sym.clone());
                    tones.push(t);
                    symbol_spans.push(sp);
                }
            }
        }
    }

    trim_trailing_breaks(&mut symbols, &mut tones, &mut symbol_spans);
    if !has_pronounceable_phone(&symbols) {
        return None;
    }

    symbols.push("<eos>".to_string());
    tones.push(0);
    symbol_spans.push(None);

    Some(BilingualSentence {
        symbols,
        tones,
        default_speed: CalibratedLanguage::Cs.default_speed(),
    })
}

fn read_bilingual_sentences(
    zh: &ZhFrontend,
    en: &EnFrontend,
    yomi: Option<&MiliYomiZh>,
    text: &str,
) -> Vec<BilingualSentence> {
    let whole_lang = detect_language(text);
    let mut out = Vec::new();
    match whole_lang {
        CalibratedLanguage::En => {
            for slice in en.split_sentences_with_spans(text, MAX_CHARS_EN) {
                if let Some(sent) = phonemize_en_slice(
                    en,
                    &slice.text,
                    slice.span.char_start,
                    slice.span.utf16_start,
                ) {
                    out.push(sent);
                }
            }
        }
        CalibratedLanguage::Zh | CalibratedLanguage::Cs => {
            let max_chars = if whole_lang == CalibratedLanguage::Cs {
                MAX_CHARS_CS
            } else {
                MAX_CHARS_ZH
            };
            for slice in zh.split_sentences_with_spans(text, max_chars) {
                let sent = match detect_language(&slice.text) {
                    CalibratedLanguage::Zh => phonemize_zh_slice(
                        zh,
                        yomi,
                        &slice.text,
                        slice.span.char_start,
                        slice.span.utf16_start,
                    ),
                    CalibratedLanguage::En => phonemize_en_slice(
                        en,
                        &slice.text,
                        slice.span.char_start,
                        slice.span.utf16_start,
                    ),
                    CalibratedLanguage::Cs => phonemize_cs_slice(
                        zh,
                        en,
                        yomi,
                        &slice.text,
                        slice.span.char_start,
                        slice.span.utf16_start,
                    ),
                };
                if let Some(s) = sent {
                    out.push(s);
                }
            }
        }
    }
    out
}

/// Synthesizes bilingual ZH-EN speech with MiliTTS v0.3.1 and returns PCM16 mono WAV bytes (24 kHz).
pub fn synthesize_wav(model_dir: &Path, voice: &str, text: &str, rate: f64) -> Result<Vec<u8>> {
    let text = text.trim();
    if text.is_empty() {
        return Err(anyhow!("没有可朗读的文字"));
    }
    let handles = load_handles(model_dir, voice)?;
    let sentences = read_bilingual_sentences(&handles.zh, &handles.en, handles.yomi.as_deref(), text);

    let sample_rate = handles.trunk.model.config.sample_rate as u32;
    let pause_samples = (sample_rate as usize) * SENTENCE_PAUSE_MS / 1000;
    let user_rate = rate.clamp(0.5, 2.0) as f32;

    let mut all_samples: Vec<f32> = Vec::new();
    let mut emitted_any = false;
    for sentence in &sentences {
        if sentence.symbols.is_empty() {
            continue;
        }
        let mut ids = Vec::with_capacity(sentence.symbols.len());
        let mut tones = Vec::with_capacity(sentence.symbols.len());
        for (sym, &tone) in sentence.symbols.iter().zip(sentence.tones.iter()) {
            if let Some(&id) = handles.trunk.symbols_to_id.get(sym) {
                ids.push(id);
                tones.push(usize::from(tone));
            }
        }
        if ids.is_empty() {
            continue;
        }
        let options = TtsOptions {
            voice: 0,
            speed: (sentence.default_speed * user_rate).clamp(0.45, 2.2),
            pitch_shift: 0.0,
            pitch_range: 1.0,
            seed: 0,
        };
        let out = handles
            .trunk
            .model
            .synthesize_with_film::<String>(
                &ids,
                &tones,
                &options,
                Some(&handles.film.adapter),
                None,
                None,
                Ok,
            )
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

    #[test]
    fn bilingual_frontend_detects_languages_and_shifts_en_stress() {
        let zh = ZhFrontend::new();
        let en = EnFrontend::new();

        let zh_sents = read_bilingual_sentences(&zh, &en, None, "今天天气不错。");
        assert_eq!(zh_sents.len(), 1);
        assert_eq!(zh_sents[0].default_speed, CALIBRATED_SPEED_ZH);
        assert!(zh_sents[0].tones.iter().all(|&t| t <= 5));

        let en_sents = read_bilingual_sentences(&zh, &en, None, "You can hear me live today.");
        assert_eq!(en_sents.len(), 1);
        assert_eq!(en_sents[0].default_speed, CALIBRATED_SPEED_EN);
        assert!(en_sents[0].tones.iter().any(|&t| (6..=8).contains(&t)));

        let cs_sents = read_bilingual_sentences(&zh, &en, None, "欢迎使用 Sip 细品，离线运行 AI 和 Rust 语音合成。");
        assert_eq!(cs_sents.len(), 1);
        assert_eq!(cs_sents[0].default_speed, CALIBRATED_SPEED_CS);
        assert!(cs_sents[0].tones.iter().any(|&t| (1..=5).contains(&t)));
        assert!(cs_sents[0].tones.iter().any(|&t| (6..=8).contains(&t)));
    }

    /// Downloads `mili` v0.3.1 Q8_0 trunk + FiLM adapters + yomi and synthesizes ZH/EN/CS across all 3 voices.
    /// `MILI_TTS_TEST_DIR=/tmp/sip-mili-tts-test cargo test --release --lib mili_tts_end_to_end -- --ignored --nocapture`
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
        println!("mili v0.3.1: installed in {:.2}s", t_install.elapsed().as_secs_f64());
        assert!(crate::local_tts::status(&data)
            .models
            .iter()
            .any(|m| m.id == "mili" && m.installed));

        let model_dir = crate::local_tts::models_dir(&data).join("mili");
        let cases = [
            ("zh", "你好，这是细品朗读试听，慢下来，细品好内容。今天是2026年12月31日，一行人去中国银行办理业务。"),
            ("en", "Welcome to Sip. You can hear me live with zero cloud delay and crystal clear quality."),
            ("cs", "欢迎使用 Sip 细品，离线运行 AI、API 和 Rust 语音合成，切换音色只需 0.04 毫秒。"),
        ];

        for voice in ["suqing", "linxi", "luchuan"] {
            let t_load = Instant::now();
            let _ = load_handles(&model_dir, voice).unwrap();
            let load_ms = t_load.elapsed().as_secs_f64() * 1000.0;

            for (lang, text) in cases {
                let t_synth = Instant::now();
                let wav = synthesize_wav(&model_dir, voice, text, 1.0).unwrap();
                let synth_s = t_synth.elapsed().as_secs_f64();

                assert!(wav.len() > 44 && &wav[0..4] == b"RIFF" && &wav[8..12] == b"WAVE");
                let sr = u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]);
                assert_eq!(sr, 24_000);
                let dur = crate::speech::audio_duration(&wav, "wav");
                let rtf = synth_s / dur;
                println!(
                    "mili[{voice}/{lang}]: load={load_ms:.1}ms, wav={} bytes, duration={dur:.2}s, synth={synth_s:.3}s, RTF={rtf:.4} ({:.1}x RT)",
                    wav.len(),
                    1.0 / rtf
                );
                assert!(dur > 1.0, "expected duration > 1.0s, got {dur}");
                assert!(rtf < 0.25, "expected RTF < 0.25, got {rtf}");
                std::fs::write(sample_dir.join(format!("{voice}-{lang}.wav")), &wav).unwrap();
            }
        }
    }
}
