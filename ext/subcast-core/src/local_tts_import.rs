//! [INPUT]: 内置清单、Hugging Face 缓存或用户选择的模型文件夹。
//! [OUTPUT]: 探测只核对文件大小。导入时校验独立副本，最后写入就绪标记。
//! [POS]: 仅导入进程内朗读模型，不下载文件，不执行外部代码。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{
    MILI, ModelFiles, POKKA, file_ok_by_size, manifest, model_dir, model_ready, models_dir, supported,
};
use anyhow::{Result, anyhow, ensure};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub(super) fn mini_q8() -> Result<ModelFiles> {
    Ok(serde_json::from_str(include_str!("pokka_mini_q8.json"))?)
}

pub(crate) fn is_mini_q8(data: &Path) -> bool {
    is_q8_dir(&model_dir(data, POKKA))
}

pub(super) fn is_q8_dir(dir: &Path) -> bool {
    static REVISION: once_cell::sync::Lazy<String> =
        once_cell::sync::Lazy::new(|| mini_q8().expect("built-in Pokka Mini Q8 manifest").revision);
    fs::read_to_string(dir.join(".complete")).is_ok_and(|rev| rev == *REVISION)
}

fn hub() -> Option<PathBuf> {
    let env = |key| std::env::var_os(key).filter(|s| !s.is_empty()).map(PathBuf::from);
    env("HF_HUB_CACHE")
        .or_else(|| env("HUGGINGFACE_HUB_CACHE"))
        .or_else(|| env("HF_HOME").map(|p| p.join("hub")))
        .or_else(|| {
            env("XDG_CACHE_HOME")
                .or_else(|| dirs::home_dir().map(|p| p.join(".cache")))
                .map(|p| p.join("huggingface/hub"))
        })
}

// Only look at pinned snapshots, never enumerate the user's other repositories.
fn cached_root(hub: &Path, m: &ModelFiles) -> PathBuf {
    hub.join(format!("models--{}", m.repo.replace('/', "--")))
        .join("snapshots")
        .join(&m.revision)
}

fn relative(path: &str, flat: bool) -> &str {
    if flat {
        path.split_once('/').map_or(path, |(_, tail)| tail)
    } else {
        path
    }
}

fn matches(root: &Path, m: &ModelFiles, flat: bool) -> bool {
    m.files
        .iter()
        .all(|f| file_ok_by_size(&root.join(relative(&f.path, flat)), f.size))
}

#[derive(serde::Serialize)]
pub struct Source {
    pub id: &'static str,
    pub key: &'static str,
    pub label: &'static str,
}

fn packages() -> Result<[(Source, ModelFiles); 3]> {
    Ok([
        (
            Source {
                id: POKKA,
                key: "pokka",
                label: "Pokka Mini",
            },
            manifest(POKKA)?,
        ),
        (
            Source {
                id: POKKA,
                key: "pokka-q8",
                label: "Pokka Mini Q8",
            },
            mini_q8()?,
        ),
        (
            Source {
                id: MILI,
                key: "mili",
                label: "MiliTTS",
            },
            manifest(MILI)?,
        ),
    ])
}

/// No filesystem paths cross the desktop bridge.
pub fn cached() -> Vec<Source> {
    let (Some(hub), Ok(packages)) = (hub(), packages()) else {
        return Vec::new();
    };
    packages
        .into_iter()
        .filter_map(|(source, m)| matches(&cached_root(&hub, &m), &m, false).then_some(source))
        .collect()
}

pub fn import(data: &Path, folder: Option<&Path>, cache: &str) -> Result<()> {
    ensure!(supported(), "当前系统不支持本机朗读");
    for (source, m) in packages()? {
        let id = source.id;
        let root = match folder {
            Some(path) => path.to_owned(),
            None if cache == source.key => cached_root(&hub().ok_or_else(|| anyhow!("找不到本机缓存"))?, &m),
            None => continue,
        };
        // Accept either a snapshot or the Pokka bundle itself.
        let flat = folder.is_some() && id == POKKA && !matches(&root, &m, false);
        if matches(&root, &m, flat) {
            return copy_verified(data, id, &root, &m, flat);
        }
    }
    Err(anyhow!(
        "未找到匹配的 Pokka Mini 或 MiliTTS，请检查模型版本和文件是否齐全"
    ))
}

fn copy_verified(data: &Path, id: &str, root: &Path, m: &ModelFiles, flat: bool) -> Result<()> {
    ensure!(!model_ready(data, id), "此模型已安装");
    let dest = model_dir(data, id);
    if dest.exists() {
        ensure!(
            !root.canonicalize()?.starts_with(dest.canonicalize()?),
            "请选择 Sip 安装目录以外的模型文件夹"
        );
    }
    let stage = models_dir(data).join(format!(".import-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(models_dir(data))?;
    fs::create_dir(&stage)?;
    let result = (|| -> Result<()> {
        for f in &m.files {
            let path = relative(&f.path, flat);
            let mut reader = fs::File::open(root.join(path))?.take(f.size + 1);
            let out = stage.join(&f.path);
            fs::create_dir_all(out.parent().unwrap())?;
            let n = std::io::copy(&mut reader, &mut fs::File::create(&out)?)?;
            let mut sha = Sha256::new();
            std::io::copy(&mut fs::File::open(out)?, &mut sha)?;
            ensure!(
                n == f.size && Some(hex::encode(sha.finalize())) == f.sha256,
                "模型校验失败：{}",
                f.path
            );
        }
        fs::write(stage.join(".complete"), &m.revision)?;
        if dest.exists() {
            // Keep incomplete downloads until every replacement has passed verification.
            let old = stage.with_extension("old");
            fs::rename(&dest, &old)?;
            if let Err(err) = fs::rename(&stage, &dest) {
                fs::rename(old, dest)?;
                return Err(err.into());
            }
            let _ = fs::remove_dir_all(old);
        } else {
            fs::rename(&stage, dest)?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(stage);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_tts::{FileSpec, delete, status, synthesize};

    #[test]
    fn import_checks_the_copy_and_preserves_source_and_partial_downloads_on_error() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let source = tmp.path().join("模型 文件夹");
        let dest = model_dir(&data, POKKA);
        let m = ModelFiles {
            repo: "owner/model".into(),
            revision: "revision".into(),
            files: vec![FileSpec {
                path: "bundle/model".into(),
                size: 4,
                sha1: None,
                sha256: Some(hex::encode(Sha256::digest(b"good"))),
            }],
        };
        assert_eq!(
            cached_root(tmp.path(), &m),
            tmp.path().join("models--owner--model/snapshots/revision")
        );
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(dest.join("partial"), b"old").unwrap();
        assert!(!matches(&source, &m, true));
        fs::write(source.join("model"), b"oops").unwrap();
        assert!(matches(&source, &m, true));
        assert!(copy_verified(&data, POKKA, &source, &m, true).is_err());
        assert_eq!(fs::read(dest.join("partial")).unwrap(), b"old");
        assert!(!dest.join(".complete").exists());
        assert_eq!(fs::read_dir(models_dir(&data)).unwrap().count(), 1);
        fs::write(source.join("model"), b"good").unwrap();
        fs::write(source.join("extra"), b"ignore").unwrap();
        copy_verified(&data, POKKA, &source, &m, true).unwrap();
        assert!(matches(&dest, &m, false));
        assert_eq!(fs::read_to_string(dest.join(".complete")).unwrap(), "revision");
        assert!(!dest.join("extra").exists());
        fs::write(source.join("model"), b"edit").unwrap();
        assert_eq!(fs::read(dest.join("bundle/model")).unwrap(), b"good");
        delete(&data, POKKA).unwrap();
        assert_eq!(fs::read(source.join("model")).unwrap(), b"edit");
    }

    #[test]
    fn unsupported_sources_do_not_create_a_model() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(import(tmp.path(), None, "../unknown").is_err());
        assert!(import(tmp.path(), Some(tmp.path()), "").is_err());
        assert!(!models_dir(tmp.path()).exists());
    }

    #[tokio::test]
    #[ignore = "requires the pinned Pokka Mini Q8 Hugging Face snapshot"]
    async fn cached_pokka_mini_q8_offline() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        assert!(cached().iter().any(|s| s.key == "pokka-q8"));
        assert!(!model_ready(data, POKKA));
        import(data, None, "pokka-q8").unwrap();
        assert!(is_mini_q8(data));
        assert!(model_ready(data, POKKA));
        assert_eq!(status(data).models[0].bytes, 161_731_976);
        assert!(import(data, None, "pokka-q8").is_err());
        for (voice, text) in [("zh", "早上好。"), ("en-us-f", "Please read the first page.")] {
            let wav = synthesize(data, POKKA, voice, text, 1.).await.unwrap();
            assert!(wav.starts_with(b"RIFF") && wav.len() > 4800);
        }
        delete(data, POKKA).unwrap();
        assert!(!model_ready(data, POKKA));
        let source = cached_root(&hub().unwrap(), &mini_q8().unwrap()).join("pokka-mini-q8");
        import(data, Some(&source), "").unwrap();
        assert!(model_ready(data, POKKA));
    }
}
