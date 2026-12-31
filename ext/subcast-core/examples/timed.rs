//! [INPUT]: 已发布站点 public 目录的 data/episodes.json 与同一单集 HTML。
//! [OUTPUT]: 在新目录生成 /tools/timed/ 兼容的秒级时间轴。未上线的稿件不导出。
//! [POS]: 运维离线工具。复用客户端解析器，不写共享库，不联网。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

#[path = "../src/podcast_timeline.rs"]
mod timeline;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    ensure!(args.len() == 2, "用法: timed <public> <新输出目录>");
    let (root, out) = (PathBuf::from(&args[0]), PathBuf::from(&args[1]));
    fs::create_dir(&out)?;
    let mut total = 0;
    for entry in fs::read_dir(root)? {
        let dir = entry?.path();
        let index = dir.join("data/episodes.json");
        if !index.is_file() {
            continue;
        }
        let name = dir.file_name().unwrap().to_string_lossy();
        let list: Value = serde_json::from_slice(&fs::read(index)?)?;
        let mut count = 0;
        for item in list["episodes"].as_array().unwrap() {
            let (Some(slug), Some(audio)) = (item["s"].as_str(), item["a"].as_str()) else {
                continue;
            };
            if !audio.starts_with("https://") || slug.contains('/') || slug.contains("..") {
                continue;
            }
            let link = format!("https://{name}.qiaomu.ai/ep/{slug}");
            if !matches!(
                timeline::pages(&link, "", "").first(),
                Some((timeline::Site::Reader, _))
            ) {
                continue;
            }
            let path = dir.join("ep").join(slug);
            let path = if path.is_dir() {
                path.join("index.html")
            } else {
                path
            };
            if !path.is_file() {
                continue;
            }
            let html = fs::read_to_string(path)?;
            let Some(tag) = html.split_once("<audio").and_then(|p| p.1.split_once('>')) else {
                continue;
            };
            if !tag
                .0
                .replace("&amp;", "&")
                .contains(&format!("src=\"{audio}\""))
            {
                continue;
            }
            let rows = timeline::parse(
                timeline::Site::Reader,
                &html,
                item["du"].as_f64().unwrap_or_default(),
            );
            if rows.len() <= 10 {
                continue;
            }
            let hash = hex::encode(Sha256::digest(audio.as_bytes()));
            let file = out.join(format!("{}.json", &hash[..32]));
            let bytes = serde_json::to_vec(&json!({"segments":rows}))?;
            if file.exists() {
                ensure!(fs::read(file)? == bytes, "同一音频存在冲突 {link}");
                continue;
            }
            fs::write(file, bytes)?;
            count += 1;
        }
        println!("{name} {count}");
        total += count;
    }
    ensure!(total > 0, "没有可用的时间轴");
    println!("合计 {total}");
    Ok(())
}
