//! [INPUT]: 本机设置目录、系统选择器返回的目录。
//! [OUTPUT]: 保存或恢复朗读模型目录，不移动旧模型，不把用户选中的目录当成可删除的模型。
//! [POS]: 仅改变模型数据和下载临时文件的位置，运行库和设置始终保留在原处。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use anyhow::{Result, ensure};
use std::{
    fs,
    path::{Path, PathBuf},
};

const CONFIG: &str = "tts-storage.json";
const FOLDER: &str = "Sip-TTS";
const MARKER: &str = ".sip-model-storage";

fn custom(data: &Path) -> Result<Option<PathBuf>> {
    let bytes = match fs::read(data.join(CONFIG)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    let path: PathBuf = serde_json::from_slice(&bytes)?;
    ensure!(
        path.is_absolute() && path.ends_with(FOLDER),
        "朗读模型目录配置无效"
    );
    Ok(Some(path))
}

pub fn selected(data: &Path) -> Option<PathBuf> {
    custom(data).ok().flatten()
}

pub(crate) fn root(data: &Path) -> Result<PathBuf> {
    let Some(dir) = custom(data)? else {
        return Ok(data.to_owned());
    };
    check(&dir)?;
    Ok(dir)
}

fn check(dir: &Path) -> Result<()> {
    ensure!(
        fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
            && fs::read(dir.join(MARKER)).is_ok_and(|b| b == b"1"),
        "朗读模型目录不可用，请重新连接磁盘或恢复默认目录"
    );
    Ok(())
}

pub fn select(data: &Path, parent: Option<&Path>) -> Result<()> {
    let config = data.join(CONFIG);
    if let Some(parent) = parent {
        ensure!(parent.is_absolute() && parent.is_dir(), "请选择现有文件夹");
        let dir = if parent.ends_with(FOLDER) {
            parent.to_owned()
        } else {
            parent.join(FOLDER)
        };
        fs::create_dir_all(data)?;
        let base = fs::canonicalize(data)?;
        let selected = fs::canonicalize(parent)?;
        ensure!(
            !selected.starts_with(base.join("tts-models"))
                && !selected.starts_with(base.join(crate::neutts::DIR)),
            "不能把模型目录放在已有模型内部"
        );
        if let Some(existing) = selected_path(data) {
            ensure!(
                selected == existing || !selected.starts_with(&existing),
                "请选择当前模型目录以外的位置"
            );
        }
        let created = !dir.exists();
        if created {
            fs::create_dir(&dir)?;
            if let Err(err) = fs::write(dir.join(MARKER), b"1") {
                let _ = fs::remove_dir_all(&dir);
                return Err(err.into());
            }
        }
        if let Err(err) = check(&dir) {
            if created {
                let _ = fs::remove_dir_all(&dir);
            }
            return Err(err);
        }
        let probe = dir.join(format!(".write-{}", uuid::Uuid::new_v4()));
        if let Err(err) = fs::File::create_new(&probe).and_then(|_| fs::remove_file(&probe)) {
            let _ = fs::remove_file(&probe);
            if created {
                let _ = fs::remove_dir_all(&dir);
            }
            return Err(err.into());
        }
        let tmp = data.join(format!(".tts-storage-{}", uuid::Uuid::new_v4()));
        fs::write(&tmp, serde_json::to_vec(&dir)?)?;
        if let Err(error) = fs::rename(&tmp, config) {
            let _ = fs::remove_file(tmp);
            return Err(error.into());
        }
    } else if config.try_exists()? {
        fs::remove_file(config)?;
    }
    if let Some(worker) = once_cell::sync::Lazy::get(&super::WORKER_TX) {
        for model in ["melo", "kokoro"] {
            let _ = worker.send(super::WorkerCmd::Evict {
                data: data.to_owned(),
                model: model.into(),
            });
        }
    }
    super::reset_pokka_engine();
    crate::mili_tts::clear_cache();
    crate::neutts::reset_engine();
    Ok(())
}

fn selected_path(data: &Path) -> Option<PathBuf> {
    fs::canonicalize(selected(data)?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn switching_preserves_models_and_rejects_unowned_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let parent = data.join("朗读 磁盘");
        fs::create_dir(&parent).unwrap();
        fs::write(data.join("old"), b"old").unwrap();
        select(data, Some(&parent)).unwrap();
        let dir = root(data).unwrap();
        assert_eq!(dir, parent.join(FOLDER));
        fs::write(dir.join("keep"), b"keep").unwrap();
        select(data, Some(&dir)).unwrap();
        let other = data.join("other");
        fs::create_dir_all(other.join(FOLDER)).unwrap();
        assert!(select(data, Some(&other)).is_err());
        assert_eq!(root(data).unwrap(), dir);
        fs::rename(&dir, parent.join("disconnected")).unwrap();
        assert!(root(data).is_err());
        select(data, None).unwrap();
        assert_eq!(root(data).unwrap(), data);
        assert_eq!(fs::read(data.join("old")).unwrap(), b"old");
        assert_eq!(fs::read(parent.join("disconnected/keep")).unwrap(), b"keep");
    }
}
