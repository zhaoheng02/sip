//! [INPUT]: App 内签名的 sip-m5、手机端同版本模型和有界文本。
//! [OUTPUT]: 按顺序返回 WAV。任务取消、超时或协议错误时丢弃子进程。
//! [POS]: 仅在 Mac 运行。speech 负责缓存，播放器负责倍速。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use anyhow::{Context, Result, ensure};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    sync::Mutex,
    time::{Instant, timeout},
};

struct Reader {
    model: PathBuf,
    child: Child,
    used: Instant,
}

const IDLE: Duration = Duration::from_secs(120);
static READER: Mutex<Option<Reader>> = Mutex::const_new(None);

fn helper() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let folder = exe.parent()?;
    if !folder.ends_with("Contents/MacOS") {
        return None;
    }
    let path = folder.parent()?.join("Helpers/sip-m5");
    path.is_file().then_some(path)
}

fn model(data: &Path) -> PathBuf {
    crate::local_tts::models_dir(data).join("m5")
}

pub fn available(data: &Path) -> bool {
    helper().is_some() && model(data).join("verified").is_file()
}

impl Reader {
    fn open(path: &Path, model: PathBuf) -> Result<Self> {
        let child = Command::new(path)
            .arg("--read")
            .arg(&model)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("无法启动 M5 朗读")?;
        Ok(Self {
            model,
            child,
            used: Instant::now(),
        })
    }

    async fn read(&mut self, voice: &str, text: &str) -> Result<Vec<u8>> {
        let mut request = serde_json::to_vec(&serde_json::json!({"voice":voice,"text":text}))?;
        request.push(b'\n');
        self.child
            .stdin
            .as_mut()
            .context("M5 输入已关闭")?
            .write_all(&request)
            .await?;
        let stdout = self.child.stdout.as_mut().context("M5 输出已关闭")?;
        let len = stdout.read_u32_le().await? as usize;
        ensure!((46..=12_000_000).contains(&len), "M5 音频长度异常");
        let mut wav = vec![0; len];
        stdout.read_exact(&mut wav).await?;
        ensure!(
            wav.starts_with(b"RIFF") && &wav[8..12] == b"WAVE",
            "M5 音频格式异常"
        );
        Ok(wav)
    }
}

async fn render(path: &Path, model: PathBuf, voice: &str, text: &str) -> Result<Vec<u8>> {
    ensure!(
        matches!(voice, "joe" | "yun" | "night" | "yuan" | "qing"),
        "请选择 M5 音色"
    );
    ensure!(
        !text.trim().is_empty() && text.encode_utf16().count() <= 4096,
        "请缩短 M5 朗读文本"
    );
    let mut slot = READER.lock().await;
    // 借出期间清空槽位。若 Future 被取消，旧进程的残余采样不会进入下一轮。
    let mut reader = match slot.take() {
        Some(mut r) if r.model == model => {
            if r.child.try_wait()?.is_none() {
                r
            } else {
                Reader::open(path, model)?
            }
        }
        _ => Reader::open(path, model)?,
    };
    let audio = timeout(Duration::from_secs(150), reader.read(voice, text))
        .await
        .context("M5 朗读超时")?
        .context("M5 合成失败，请核对本机模型")?;
    reader.used = Instant::now();
    *slot = Some(reader);
    tokio::spawn(async {
        tokio::time::sleep(IDLE).await;
        let mut slot = READER.lock().await;
        if slot.as_ref().is_some_and(|r| r.used.elapsed() >= IDLE) {
            slot.take();
        }
    });
    Ok(audio)
}

pub async fn synthesize(data: &Path, voice: &str, text: &str) -> Result<Vec<u8>> {
    render(
        &helper().context("当前版本未安装 M5 引擎")?,
        model(data),
        voice,
        text,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn invalid_voice_cannot_launch_reader() {
        assert!(
            render(Path::new("/missing"), PathBuf::new(), "unknown", "试音")
                .await
                .unwrap_err()
                .to_string()
                .contains("音色")
        );
    }

    #[tokio::test]
    #[ignore = "需指定已签名五音色程序和独立测试模型目录"]
    async fn test_m5_private_voices() {
        let path = PathBuf::from(std::env::var_os("SIP_M5_TEST_PROGRAM").unwrap());
        let model = PathBuf::from(std::env::var_os("SIP_M5_TEST_MODEL").unwrap());
        let mut pid = None;
        for voice in ["joe", "yun", "night", "yuan", "qing"] {
            let bytes = render(
                &path,
                model.clone(),
                voice,
                "傍晚，雨停了。我沿着河边的小路，走进一家旧书店。",
            )
            .await
            .unwrap();
            assert!(bytes.len() > 48000);
            let child = READER.lock().await.as_ref().unwrap().child.id().unwrap();
            assert_eq!(*pid.get_or_insert(child), child);
        }
        READER.lock().await.take();
    }
}
