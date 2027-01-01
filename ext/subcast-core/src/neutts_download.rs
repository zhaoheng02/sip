//! [INPUT]: 固定版本的官网包、Hugging Face 缓存、模型目录与 neutts 整包校验。
//! [OUTPUT]: 复用已核验权重，按缺口下载，支持取消和断点续传。只安装已核验的数据。
//! [POS]: 桌面、配对扩展和移动端共用。运行库随应用签名。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::neutts::{self, BYTES};
use anyhow::{Result, ensure};
use reqwest::{StatusCode, blocking::Client, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

const URL: &str = "https://sip.qiaomu.ai/models/neutts/2.0.1/NeuTTS-Mini-1.sipvoice";
const PART: &str = ".neutts-554a5b36.part";

struct Job {
    phase: &'static str,
    received: u64,
    reused: u64,
}
static JOB: Mutex<Job> = Mutex::new(Job {
    phase: "idle",
    received: 0,
    reused: 0,
});
fn job() -> std::sync::MutexGuard<'static, Job> {
    JOB.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn status() -> Value {
    let j = job();
    json!({"phase":j.phase,"received":j.received,"total":BYTES,"reused":j.reused})
}

pub fn cancel() {
    let mut j = job();
    if j.phase == "downloading" {
        j.phase = "cancelling";
    }
}

pub fn start(data: &Path) -> Result<()> {
    ensure!(neutts::supported(), "缺少本机语音运行库");
    let mut j = job();
    if matches!(j.phase, "downloading" | "cancelling" | "verifying") {
        return Ok(());
    }
    if neutts::available(data) {
        j.phase = "done";
        j.received = BYTES;
        return Ok(());
    }
    let root = data.to_owned();
    *j = Job {
        phase: "downloading",
        received: 0,
        reused: 0,
    };
    let worker = std::thread::Builder::new()
        .name("sip-voice".into())
        .spawn(move || {
            let result = download(&root);
            let mut j = job();
            j.phase = if j.phase == "cancelling" {
                "cancelled"
            } else if result.is_ok() {
                "done"
            } else {
                "failed"
            };
        });
    if let Err(e) = worker {
        j.phase = "failed";
        return Err(e.into());
    }
    Ok(())
}

// Payload offsets of the two uncompressed GGUF entries in the pinned 2.0.1 ZIP.
// Check each weight before reuse and the complete archive before extraction.
struct Weight {
    name: &'static str,
    start: u64,
    size: u64,
    sha: &'static str,
}
const WEIGHTS: [Weight; 2] = [
    Weight {
        name: "neutts-backbone-q8_0.gguf",
        start: 101780,
        size: 54083840,
        sha: "03385d49ed39ff33cb560cb996b4d687c2bd504d9f9cc4bc1e829ee6deb7c119",
    },
    Weight {
        name: "neutts-decoder-q8_0.gguf",
        start: 68551591,
        size: 24452704,
        sha: "3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d",
    },
];

fn snapshot() -> Option<PathBuf> {
    Some(crate::local_tts::local_import::hub()?.join(
        "models--neuphonic--neutts-mini-1/snapshots/0d00c58515ae2063ef41a9781a64005a0bab6ed0",
    ))
}

pub fn cached_bytes() -> u64 {
    let Some(root) = snapshot() else { return 0 };
    WEIGHTS
        .iter()
        .filter(|w| fs::metadata(root.join(w.name)).is_ok_and(|f| f.is_file() && f.len() == w.size))
        .map(|w| w.size)
        .sum()
}

fn verified(root: &Path, w: &Weight) -> Option<File> {
    let mut file = File::open(root.join(w.name)).ok()?;
    if file.metadata().ok()?.len() != w.size {
        return None;
    }
    let mut hash = Sha256::new();
    let n = std::io::copy(&mut Read::by_ref(&mut file).take(w.size + 1), &mut hash).ok()?;
    if n != w.size || hex::encode(hash.finalize()) != w.sha {
        return None;
    }
    file.rewind().ok()?;
    Some(file)
}

// 服务器忽略 Range 时从头写。拒绝错位或长度不符的响应。
fn offset(
    status: StatusCode,
    range: Option<&str>,
    length: Option<u64>,
    saved: u64,
    end: u64,
) -> Result<u64> {
    let start = if status == StatusCode::OK {
        0
    } else {
        ensure!(
            status == StatusCode::PARTIAL_CONTENT
                && saved < end
                && end <= BYTES
                && range == Some(format!("bytes {saved}-{}/{BYTES}", end - 1).as_str()),
            "Range"
        );
        saved
    };
    ensure!(
        length
            == Some(if status == StatusCode::OK {
                BYTES
            } else {
                end - start
            }),
        "Content-Length"
    );
    Ok(start)
}

fn append(
    file: &mut File,
    mut reader: impl Read,
    mut pos: u64,
    end: u64,
    local: bool,
) -> Result<()> {
    let mut buf = [0; 64 * 1024];
    while pos < end {
        ensure!(job().phase == "downloading", "cancel");
        let len = buf.len().min((end - pos) as usize);
        let n = reader.read(&mut buf[..len])?;
        ensure!(n > 0, "length");
        file.write_all(&buf[..n])?;
        pos += n as u64;
        let mut j = job();
        j.received = pos;
        if local {
            j.reused += n as u64;
        }
    }
    Ok(())
}

fn fetch(client: &Client, file: &mut File, start: u64, end: u64) -> Result<u64> {
    ensure!(job().phase == "downloading", "cancel");
    let mut req = client.get(URL).header(header::ACCEPT_ENCODING, "identity");
    if start > 0 || end < BYTES {
        req = req.header(header::RANGE, format!("bytes={start}-{}", end - 1));
    }
    let response = req.send()?;
    if response.status() == StatusCode::RANGE_NOT_SATISFIABLE && start > 0 {
        file.set_len(0)?;
    }
    let pos = offset(
        response.status(),
        response
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok()),
        response.content_length(),
        start,
        end,
    )?;
    let stop = if response.status() == StatusCode::OK {
        file.set_len(0)?;
        file.rewind()?;
        job().reused = 0;
        BYTES
    } else {
        end
    };
    append(file, response, pos, stop, false)?;
    Ok(stop)
}

fn download(data: &Path) -> Result<()> {
    let root = crate::local_tts::storage::root(data)?;
    fs::create_dir_all(&root)?;
    let path = root.join(PART);
    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&path)?;
    let mut pos = file.seek(SeekFrom::End(0))?;
    if pos > BYTES {
        file.set_len(0)?;
        file.rewind()?;
        pos = 0;
    }
    job().received = pos;
    if pos < BYTES {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(45))
            .build()?;
        if let Some(cache) = snapshot() {
            for w in &WEIGHTS {
                let end = w.start + w.size;
                if pos >= end {
                    continue;
                }
                let Some(mut weight) = verified(&cache, w) else {
                    continue;
                };
                if pos < w.start {
                    pos = fetch(&client, &mut file, pos, w.start)?;
                    if pos == BYTES {
                        break;
                    }
                }
                weight.seek(SeekFrom::Start(pos - w.start))?;
                append(&mut file, weight, pos, end, true)?;
                pos = end;
            }
        }
        if pos < BYTES {
            fetch(&client, &mut file, pos, BYTES)?;
        }
        file.sync_all()?;
    }
    drop(file);
    {
        let mut j = job();
        ensure!(j.phase == "downloading", "cancel");
        j.phase = "verifying";
        j.received = BYTES;
    }
    let result = neutts::import_reader(data, File::open(&path)?);
    let _ = fs::remove_file(path);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resume_validates_both_ends() {
        let range = format!("bytes 10-{}/{BYTES}", BYTES - 1);
        assert_eq!(offset(StatusCode::OK, None, Some(BYTES), 10, BYTES).unwrap(), 0);
        assert_eq!(
            offset(
                StatusCode::PARTIAL_CONTENT,
                Some(&range),
                Some(BYTES - 10),
                10,
                BYTES
            )
            .unwrap(),
            10
        );
        assert!(
            offset(
                StatusCode::PARTIAL_CONTENT,
                Some(&range),
                Some(BYTES - 9),
                9,
                BYTES
            )
            .is_err()
        );
        assert!(offset(StatusCode::OK, None, Some(BYTES + 1), 0, BYTES).is_err());
        assert!(offset(StatusCode::FOUND, None, Some(BYTES), 0, BYTES).is_err());
    }

    #[test]
    fn bounded_ranges_and_bad_cache() {
        let range = format!("bytes 50-99/{BYTES}");
        assert_eq!(
            offset(StatusCode::PARTIAL_CONTENT, Some(&range), Some(50), 50, 100).unwrap(),
            50
        );
        assert!(offset(StatusCode::PARTIAL_CONTENT, Some(&range), Some(50), 50, 101).is_err());
        assert!(offset(StatusCode::OK, None, Some(50), 50, 100).is_err());
        let tmp = tempfile::tempdir().unwrap();
        let w = Weight {
            name: "part",
            start: 1,
            size: 3,
            sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        fs::write(tmp.path().join("part"), b"bad").unwrap();
        assert!(verified(tmp.path(), &w).is_none());
        fs::write(tmp.path().join("part"), b"abc").unwrap();
        assert!(verified(tmp.path(), &w).is_some());
    }

    #[test]
    #[ignore = "requires both cached weights, public server and NeuTTS runtime"]
    fn cached_weights_with_public_ranges() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let store = data.join("语音 模型");
        fs::create_dir(&store).unwrap();
        crate::local_tts::storage::select(data, Some(&store)).unwrap();
        assert_eq!(cached_bytes(), 78_536_544);
        job().phase = "downloading";
        download(data).unwrap();
        assert_eq!(job().reused, 78_536_544);
        assert!(neutts::installed(data));
        let wav = neutts::synthesize(data, "wei", "今天是个好天气。").unwrap();
        assert!(wav.starts_with(b"RIFF") && wav.len() > 24044);
        println!(
            "reused={} fetched={} wav={}",
            job().reused,
            BYTES - 78_536_544,
            wav.len()
        );
        neutts::remove(data).unwrap();
        assert_eq!(cached_bytes(), 78_536_544);
    }

    #[test]
    #[ignore = "需要官网、临时测试目录与本机运行库"]
    fn public_resume() {
        let root = std::path::PathBuf::from(std::env::var_os("SIP_TEST_NEUTTS_OUT").unwrap());
        fs::create_dir_all(&root).unwrap();
        assert!(!neutts::installed(&root));
        let mut prefix = Client::new()
            .get(URL)
            .header(header::RANGE, "bytes=0-1048575")
            .send()
            .unwrap();
        assert_eq!(prefix.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            std::io::copy(&mut prefix, &mut File::create(root.join(PART)).unwrap()).unwrap(),
            1048576
        );
        start(&root).unwrap();
        while matches!(job().phase, "downloading" | "verifying") {
            std::thread::sleep(Duration::from_millis(200));
        }
        assert_eq!(status()["phase"], "done");
        assert!(neutts::installed(&root));
        assert!(!root.join(PART).exists());
        let wav = neutts::synthesize(&root, "wei", "请用 ChatGPT 总结这本 PDF。").unwrap();
        assert!(wav.starts_with(b"RIFF") && wav.len() > 24044);
        fs::write(root.join("mixed.wav"), wav).unwrap();
    }
}
