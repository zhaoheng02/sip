//! [INPUT]: 受信任的程序目录中的 2.0.1 原生库和固定摘要的 Mini 1 数据包。
//! [OUTPUT]: 跟随本机模型目录，流式核验离线包、报告可用性、串行生成 24 kHz 单声道 WAV。
//! [POS]: 桌面与移动端共用。仅对合成副本校音。数据包不包含可执行代码。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use anyhow::{Context, Result, ensure};
use libloading::Library;
use sha2::{Digest, Sha256};
use std::{
    ffi::{CStr, CString, c_char, c_int, c_void},
    fs,
    io::{Cursor, Read, Seek},
    path::{Path, PathBuf},
    ptr,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

pub const BYTES: u64 = 94998216;
const HASH: &str = "554a5b363beb5c7937691e5645939b93d84c1a37a0e50a91a8d0cbe3e8db802c";
const NAME: &str = "NeuTTS-Mini-1.sipvoice";
const BACK: &str = "neutts-backbone-q8_0.gguf";
const DEC: &str = "neutts-decoder-q8_0.gguf";
pub(crate) const DIR: &str = "neutts-mini-1-554a5b36";
static INSTALL: Mutex<()> = Mutex::new(());
static ENGINE: Mutex<Option<Engine>> = Mutex::new(None);

fn lib_file() -> PathBuf {
    #[cfg(test)]
    if let Some(path) = std::env::var_os("SIP_TEST_NEUTTS_LIBRARY") {
        return path.into();
    }
    #[cfg(target_os = "android")]
    return "libneutts.so".into();
    #[cfg(not(target_os = "android"))]
    {
        let Some(mut dir) = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_owned))
        else {
            return PathBuf::new();
        };
        dir.push(if cfg!(target_os = "ios") {
            "Frameworks/NeuTTS.framework/NeuTTS"
        } else if cfg!(target_os = "macos") {
            "../Frameworks/libneutts.dylib"
        } else if cfg!(windows) {
            "neutts.dll"
        } else {
            "libneutts.so"
        });
        dir
    }
}

pub fn supported() -> bool {
    #[cfg(target_arch = "x86_64")]
    if !(std::is_x86_feature_detected!("avx2")
        && std::is_x86_feature_detected!("fma")
        && std::is_x86_feature_detected!("f16c"))
    {
        return false;
    }
    #[cfg(all(target_arch = "aarch64", target_os = "linux"))]
    if !(std::arch::is_aarch64_feature_detected!("dotprod")
        && std::arch::is_aarch64_feature_detected!("fp16"))
    {
        return false;
    }
    static OK: OnceLock<bool> = OnceLock::new();
    *OK.get_or_init(|| Api::load().is_ok())
}

fn files(dir: &Path) -> bool {
    [
        (BACK, 54083840),
        (DEC, 24452704),
        ("neutts-data/zh_g2p.bin", 14364384),
    ]
    .iter()
    .all(|(name, n)| fs::metadata(dir.join(name)).is_ok_and(|m| m.len() == *n))
        && dir.join("voices/voices.json").is_file()
}
pub fn installed(data: &Path) -> bool {
    let Ok(root) = crate::local_tts::storage::root(data) else { return false };
    let dir = root.join(DIR);
    files(&dir) && fs::read_to_string(dir.join(".ready")).is_ok_and(|s| s == HASH)
}

fn bundled() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.to_owned();
    let path = if cfg!(target_os = "macos") {
        dir.join("../Resources")
    } else {
        dir
    }
    .join(NAME);
    path.is_file().then_some(path)
}

pub fn supplied() -> bool {
    bundled().is_some() || embedded().is_some()
}

pub fn available(data: &Path) -> bool {
    supported() && (installed(data) || supplied())
}

#[cfg(target_os = "android")]
fn embedded() -> Option<&'static [u8]> {
    include!(concat!(env!("OUT_DIR"), "/neutts_data.rs"))
}
#[cfg(not(target_os = "android"))]
fn embedded() -> Option<&'static [u8]> {
    None
}

pub fn import(data: &Path, bytes: &[u8]) -> Result<()> {
    import_reader(data, Cursor::new(bytes))
}

pub(super) fn import_reader(data: &Path, mut reader: impl Read + Seek) -> Result<()> {
    let mut digest = Sha256::new();
    ensure!(
        std::io::copy(&mut reader.by_ref().take(BYTES + 1), &mut digest)? == BYTES
            && format!("{:x}", digest.finalize()) == HASH,
        "NeuTTS Mini 1 数据包不完整或版本不符"
    );
    ensure!(supported(), "此版本没有兼容的 NeuTTS 运行库");
    let _guard = INSTALL.lock().unwrap_or_else(|p| p.into_inner());
    let root = crate::local_tts::storage::root(data)?;
    let dest = root.join(DIR);
    if installed(data) {
        return Ok(());
    }
    let stage = root.join(format!(".{DIR}-{}", std::process::id()));
    if stage.exists() {
        fs::remove_dir_all(&stage)?;
    }
    fs::create_dir_all(&stage)?;
    let result = (|| -> Result<()> {
        // 仅解包整包摘要相符的数据。所有文件名均来自固定清单。
        reader.rewind()?;
        zip::ZipArchive::new(reader)?.extract(&stage)?;
        ensure!(files(&stage), "NeuTTS 数据校验失败");
        fs::write(stage.join(".ready"), HASH)?;
        if dest.exists() {
            fs::remove_dir_all(&dest)?;
        }
        fs::rename(&stage, &dest)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(stage);
    }
    result
}

pub fn remove(data: &Path) -> Result<()> {
    let _guard = INSTALL.lock().unwrap_or_else(|p| p.into_inner());
    let mut session = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
    let dir = crate::local_tts::storage::root(data)?.join(DIR);
    if session.as_ref().is_some_and(|s| s.dir == dir) {
        *session = None;
    }
    if dir.exists() {
        fs::remove_dir_all(dir)?;
    }
    Ok(())
}

type Handle = *mut c_void;
type Str = *const c_char;
#[repr(C)]
struct Options {
    threads: c_int,
    data: Str,
    neural_engine: c_int,
    telemetry: c_int,
    reserved: [c_int; 4],
}
macro_rules! api {
    ($($name:ident: $ty:ty),* $(,)?)=>{
        struct Api { $($name:$ty,)* _library:Library }
        impl Api {
            fn load()->Result<Self>{
                // SAFETY: 仅从应用随包库加载。按官方 2.0.1 的 neutts.h 绑定 C ABI。
                unsafe {
                    let lib=Library::new(lib_file())?;
                    let version=lib.get::<unsafe extern "C" fn()->Str>(b"neutts_version")?;
                    ensure!(CStr::from_ptr(version()).to_bytes()==b"2.0.1","NeuTTS 版本不符");
                    Ok(Self{$($name:*lib.get(concat!("neutts_",stringify!($name)).as_bytes())?,)*_library:lib})
                }
            }
        }
    }
}
api! {
    options_default:unsafe extern "C" fn()->Options,
    model_open:unsafe extern "C" fn(Str,Str,*const Options,*mut Handle)->c_int,
    model_close:unsafe extern "C" fn(Handle),
    voice_open:unsafe extern "C" fn(Handle,Str,Str,Str,*mut Handle)->c_int,
    voice_close:unsafe extern "C" fn(Handle),
    synthesize:unsafe extern "C" fn(Handle,Handle,Str,Str,u64,*mut Handle)->c_int,
    audio_samples:unsafe extern "C" fn(Handle,*mut usize)->*const f32,
    audio_cut_short:unsafe extern "C" fn(Handle)->c_int,
    audio_free:unsafe extern "C" fn(Handle),
}
struct Engine {
    api: Api,
    model: Handle,
    dir: PathBuf,
    voices: std::collections::HashMap<String, Handle>,
    stock: serde_json::Value,
    opened: Instant,
    used: Instant,
}
// SAFETY: 不共享可变句柄。所有调用与释放都由 ENGINE 串行执行。
unsafe impl Send for Engine {}
impl Drop for Engine {
    fn drop(&mut self) {
        unsafe {
            for h in self.voices.values() {
                (self.api.voice_close)(*h);
            }
            (self.api.model_close)(self.model);
        }
    }
}
fn path(p: PathBuf) -> Result<CString> {
    Ok(CString::new(p.to_str().context("NeuTTS 路径编码错误")?)?)
}
impl Engine {
    fn open(dir: PathBuf) -> Result<Self> {
        let api = Api::load()?;
        let stock = serde_json::from_slice(&fs::read(dir.join("voices/voices.json"))?)?;
        let mut model = ptr::null_mut();
        let data = path(dir.join("neutts-data"))?;
        let mut opt = unsafe { (api.options_default)() };
        opt.threads = 2;
        opt.neural_engine = 2;
        opt.telemetry = 0;
        opt.data = data.as_ptr();
        let status = unsafe {
            (api.model_open)(
                path(dir.join(BACK))?.as_ptr(),
                path(dir.join(DEC))?.as_ptr(),
                &opt,
                &mut model,
            )
        };
        ensure!(status == 0 && !model.is_null(), "无法加载 NeuTTS Mini 1");
        Ok(Self {
            api,
            model,
            dir,
            voices: Default::default(),
            stock,
            opened: Instant::now(),
            used: Instant::now(),
        })
    }
    fn voice(&mut self, id: &str) -> Result<Handle> {
        if let Some(v) = self.voices.get(id) {
            return Ok(*v);
        }
        let entry = &self.stock[id];
        let txt = CString::new(entry["transcript"].as_str().context("缺少预设文本")?)?;
        let lang = CString::new(entry["language"].as_str().context("缺少预设语种")?)?;
        let file = path(self.dir.join(format!("voices/{id}.mtv")))?;
        let mut v = ptr::null_mut();
        let status = unsafe {
            (self.api.voice_open)(
                self.model,
                file.as_ptr(),
                txt.as_ptr(),
                lang.as_ptr(),
                &mut v,
            )
        };
        ensure!(status == 0 && !v.is_null(), "无法加载 NeuTTS 音色");
        self.voices.insert(id.into(), v);
        Ok(v)
    }
    fn speak(&mut self, voice: &str, text: &str, out: &mut Vec<u8>) -> Result<()> {
        let (lang, id, say) = pronounce(voice, text);
        let v = self.voice(id)?;
        let input = CString::new(say)?;
        let mut audio = ptr::null_mut();
        let status = unsafe {
            (self.api.synthesize)(self.model, v, input.as_ptr(), lang.as_ptr(), 42, &mut audio)
        };
        ensure!(status == 0 && !audio.is_null(), "NeuTTS 合成失败");
        // SAFETY: 先复制采样再释放。拒绝截断或越界的整段，不写入缓存。
        unsafe {
            let mut n = 0;
            let raw = (self.api.audio_samples)(audio, &mut n);
            let ok = (self.api.audio_cut_short)(audio) == 0
                && !raw.is_null()
                && (1..=720000).contains(&n);
            if ok {
                for &s in std::slice::from_raw_parts(raw, n) {
                    out.extend_from_slice(&((s.clamp(-1., 1.) * 32767.) as i16).to_le_bytes());
                }
            }
            (self.api.audio_free)(audio);
            ensure!(ok, "NeuTTS 音频被截断");
        }
        Ok(())
    }
}

fn han(c: char) -> bool {
    matches!(c, '\u{3400}'..='\u{9fff}')
}
fn pronounce<'a>(voice: &'a str, text: &str) -> (&'static CStr, &'a str, String) {
    let female = voice == "mei";
    if !text.chars().any(han) && text.chars().any(|c| c.is_ascii_alphabetic()) {
        return (
            c"en",
            if female { "amelia" } else { "oscar" },
            text.to_owned(),
        );
    }
    static TERMS: OnceLock<regex::Regex> = OnceLock::new();
    let re = TERMS.get_or_init(|| {
        regex::Regex::new(
            r"(?i-u:\b(ipad|pdf)\b)|折过的(那一页|书页|纸张|纸)|(?-u:\bAPI)[ \t]*地址",
        )
        .unwrap()
    });
    let fixed = re.replace_all(text, |cap: &regex::Captures| {
        match cap[0].to_ascii_lowercase().as_str() {
            "ipad" => " 艾派德 ".to_owned(),
            "pdf" => " P D F ".to_owned(),
            _ if cap[0].starts_with("API") => "API，地址".to_owned(),
            _ => format!("哲过的{}", &cap[2]),
        }
    });
    (
        c"zh",
        match voice {
            "mei" | "hao" => voice,
            _ => "wei",
        },
        fixed.into_owned(),
    )
}

// 单个英文缩写保留在中文韵律里。英文短语和实测易错的专名单独读。
fn language_runs(text: &str) -> Vec<&str> {
    if !text.chars().any(han) {
        return vec![text];
    }
    static ENGLISH: OnceLock<regex::Regex> = OnceLock::new();
    let re = ENGLISH.get_or_init(|| {
        regex::Regex::new(
            r"(?i-u:\b(?:[a-z]+(?:['-][a-z]+)*(?:[ \t]+[a-z]+(?:['-][a-z]+)*){3,}|chatgpt)\b)",
        )
        .unwrap()
    });
    let mut runs = vec![];
    let mut start = 0;
    for m in re.find_iter(text) {
        runs.extend([&text[start..m.start()], m.as_str()]);
        start = m.end();
    }
    runs.push(&text[start..]);
    runs.retain(|s| s.chars().any(char::is_alphanumeric));
    runs
}

fn segments(text: &str) -> Vec<String> {
    let mut out = vec![];
    let mut current = String::new();
    let mut size = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        current.push(c);
        size += 1;
        if matches!(c, '。' | '？' | '！' | '?' | '!' | '\n' | '；')
            || (c == '.' && chars.peek().is_some_and(|c| c.is_whitespace() || han(*c)))
            || (size >= 42 && matches!(c, ' ' | ',' | '，' | '、'))
            || size >= 72
        {
            if current.chars().any(char::is_alphanumeric) {
                out.push(std::mem::take(&mut current));
            }
            current.clear();
            size = 0;
        }
    }
    if current.chars().any(char::is_alphanumeric) {
        out.push(current);
    }
    out
}

/// 释放并重建缓存的 NeuTTS 引擎（用于偶发故障自愈）。
pub fn reset_engine() {
    *ENGINE.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

pub fn synthesize(data: &Path, voice: &str, text: &str) -> Result<Vec<u8>> {
    ensure!(
        (1..=1500).contains(&text.chars().count()),
        "朗读文本长度超限"
    );
    if !installed(data) {
        if let Some(buf) = embedded() {
            import(data, buf)?;
        } else {
            import(
                data,
                &fs::read(bundled().context("请先下载 NeuTTS 离线包")?)?,
            )?;
        }
    }
    let dir = crate::local_tts::storage::root(data)?.join(DIR);
    let mut lock = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
    if !lock.as_ref().is_some_and(|s| s.dir == dir) {
        *lock = None;
        *lock = Some(Engine::open(dir)?);
        // 连续阅读保留模型，停止两分钟后释放。旧计时器不影响新引擎。
        let opened = lock.as_ref().unwrap().opened;
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_secs(120));
                let mut lock = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
                let Some(e) = lock.as_ref() else { break };
                if e.opened != opened {
                    break;
                }
                if e.used.elapsed() >= Duration::from_secs(120) {
                    *lock = None;
                    break;
                }
            }
        });
    }
    let e = lock.as_mut().unwrap();
    let mut pcm = vec![0; 44];
    for line in segments(text) {
        for part in language_runs(&line) {
            ensure!(pcm.len() <= 32 * 1024 * 1024, "朗读音频过长");
            e.speak(voice, part.trim(), &mut pcm)?;
        }
        e.used = Instant::now();
    }
    ensure!(pcm.len() > 44, "没有可朗读文本");
    let len = pcm.len() as u32;
    pcm[..44].copy_from_slice(
        &[
            b"RIFF".as_slice(),
            &(len - 8).to_le_bytes(),
            b"WAVEfmt ",
            &16u32.to_le_bytes(),
            &1u16.to_le_bytes(),
            &1u16.to_le_bytes(),
            &24000u32.to_le_bytes(),
            &48000u32.to_le_bytes(),
            &2u16.to_le_bytes(),
            &16u16.to_le_bytes(),
            b"data",
            &(len - 44).to_le_bytes(),
        ]
        .concat(),
    );
    Ok(pcm)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn language_and_terms() {
        assert_eq!(
            pronounce("wei", "把 API 地址发给我").2,
            "把 API，地址发给我"
        );
        assert_eq!(pronounce("mei", "read a PDF").1, "amelia");
        assert_eq!(pronounce("hao", "Open the iPad.").1, "oscar");
        assert_eq!(pronounce("wei", "在iPad上读PDF").2, "在 艾派德 上读 P D F ");
        assert_eq!(pronounce("wei", "昨天折过的那一页").2, "昨天哲过的那一页");
        assert_eq!(
            pronounce("wei", "打折过的商品与iPadOS").2,
            "打折过的商品与iPadOS"
        );
        assert!(
            segments(&"长".repeat(174))
                .iter()
                .all(|s| s.chars().count() <= 72)
        );
        assert_eq!(segments("中文。This is a test！").len(), 2);
        assert_eq!(
            language_runs("请用ChatGPT总结"),
            ["请用", "ChatGPT", "总结"]
        );
        assert_eq!(language_runs("请用API地址"), ["请用API地址"]);
        assert_eq!(
            language_runs("说Please open the document然后"),
            ["说", "Please open the document", "然后"]
        );
        assert!(import(Path::new("."), b"bad pack").is_err());
    }
    #[test]
    #[ignore = "需本机授权包和原生库"]
    fn real_pack() {
        let out = PathBuf::from(std::env::var_os("SIP_TEST_NEUTTS_OUT").unwrap());
        let pack = fs::read(std::env::var_os("SIP_TEST_NEUTTS_PACK").unwrap()).unwrap();
        import(&out, &pack).unwrap();
        assert!(available(&out));
        let cases: Vec<String> =
            serde_json::from_slice(&fs::read(out.join("cases.json")).unwrap()).unwrap();
        for voice in ["wei", "mei", "hao"] {
            for (i, text) in cases.iter().enumerate() {
                let wav = synthesize(&out, voice, text).unwrap();
                assert_eq!(&wav[..4], b"RIFF");
                assert!(wav.len() > 24044);
                fs::write(out.join(format!("{voice}{i}.wav")), wav).unwrap();
            }
        }
        remove(&out).unwrap();
        assert!(!installed(&out));
    }
}
