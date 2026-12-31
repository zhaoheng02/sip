//! [INPUT]: 本机目录选择器返回的路径、book_db 支持的格式。
//! [OUTPUT]: 预览可导入文件与所属一级目录。跳过隐藏项和符号链接。
//! [POS]: 只枚举，不改动文件。用户确认后逐本走原有导入入口。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::path::Path;
pub fn preview(root: &Path) -> Result<Value> {
    ensure!(root.is_dir(), "目录不存在");
    let mut paths = vec![root.to_path_buf()];
    let mut rows = Vec::new();
    while let Some(dir) = paths.pop() {
        for item in std::fs::read_dir(dir)? {
            let item = item?;
            let path = item.path();
            if item.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let kind = item.file_type()?;
            if kind.is_dir() {
                paths.push(path);
                continue;
            }
            if !kind.is_file()
                || path
                    .extension()
                    .and_then(|v| v.to_str())
                    .and_then(crate::book_db::supported_book_format)
                    .is_none()
            {
                continue;
            }
            let folder = path
                .strip_prefix(root)?
                .parent()
                .and_then(|p| p.iter().next())
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            rows.push(json!({"path":path,"folder":folder}));
        }
    }
    Ok(Value::Array(rows))
}
#[test]
fn shelf_lists_folder_preview() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    std::fs::create_dir_all(root.join("甲/乙"))?;
    for name in ["A.pdf", "甲/乙/B.epub", "甲/乙/.C.txt", "甲/script.js"] {
        std::fs::write(root.join(name), "")?;
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(root, root.join("甲/link"))?;
    let result = preview(root)?;
    assert_eq!(result.as_array().unwrap().len(), 2);
    assert_eq!(result[0]["folder"], "");
    assert_eq!(result[1]["folder"], "甲");
    Ok(())
}
