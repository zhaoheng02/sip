//! [INPUT]: 官网固定版本、应用数据目录和 neutts 的整包校验。
//! [OUTPUT]: 下载进度、取消和断点续传。只安装已核验的数据。
//! [POS]: 桌面、配对扩展和移动端共用。运行库随应用签名。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::neutts::{self, BYTES};
use anyhow::{Result, ensure};
use reqwest::{StatusCode, blocking::Client, header};
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::Path,
    sync::Mutex,
    time::Duration,
};

const URL: &str = "https://sip.qiaomu.ai/models/neutts/2.0.1/NeuTTS-Mini-1.sipvoice";
const PART: &str = ".neutts-554a5b36.part";

struct Job {
    phase: &'static str,
    received: u64,
}
static JOB: Mutex<Job> = Mutex::new(Job {
    phase: "idle",
    received: 0,
});
fn job() -> std::sync::MutexGuard<'static, Job> {
    JOB.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn status() -> Value {
    let j = job();
    json!({"phase":j.phase,"received":j.received,"total":BYTES})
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

// 服务器忽略 Range 时从头写。拒绝错位或长度不符的响应。
fn offset(status: StatusCode, range: Option<&str>, length: Option<u64>, saved: u64) -> Result<u64> {
    let start = if status == StatusCode::OK {
        0
    } else {
        ensure!(
            status == StatusCode::PARTIAL_CONTENT
                && saved < BYTES
                && range == Some(format!("bytes {saved}-{}/{BYTES}", BYTES - 1).as_str()),
            "Range"
        );
        saved
    };
    ensure!(length == Some(BYTES - start), "Content-Length");
    Ok(start)
}

fn download(data: &Path) -> Result<()> {
    fs::create_dir_all(data)?;
    let path = data.join(PART);
    let mut saved = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if saved > BYTES {
        fs::remove_file(&path)?;
        saved = 0;
    }
    job().received = saved;
    if saved < BYTES {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(45))
            .build()?;
        let mut request = client.get(URL).header(header::ACCEPT_ENCODING, "identity");
        if saved > 0 {
            request = request.header(header::RANGE, format!("bytes={saved}-"));
        }
        let mut response = request.send()?;
        if response.status() == StatusCode::RANGE_NOT_SATISFIABLE && saved > 0 {
            fs::remove_file(&path)?;
        }
        let mut pos = offset(
            response.status(),
            response
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
            response.content_length(),
            saved,
        )?;
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(pos == 0)
            .append(pos > 0)
            .open(&path)?;
        ensure!(file.metadata()?.len() == pos, "offset");
        let mut buf = vec![0; 64 * 1024];
        while pos < BYTES {
            ensure!(job().phase == "downloading", "cancel");
            let n = response.read(&mut buf)?;
            ensure!(n > 0 && pos + n as u64 <= BYTES, "length");
            file.write_all(&buf[..n])?;
            pos += n as u64;
            job().received = pos;
        }
        file.sync_all()?;
    }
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
        assert_eq!(offset(StatusCode::OK, None, Some(BYTES), 10).unwrap(), 0);
        assert_eq!(
            offset(
                StatusCode::PARTIAL_CONTENT,
                Some(&range),
                Some(BYTES - 10),
                10
            )
            .unwrap(),
            10
        );
        assert!(
            offset(
                StatusCode::PARTIAL_CONTENT,
                Some(&range),
                Some(BYTES - 9),
                9
            )
            .is_err()
        );
        assert!(offset(StatusCode::OK, None, Some(BYTES + 1), 0).is_err());
        assert!(offset(StatusCode::FOUND, None, Some(BYTES), 0).is_err());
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
