/**
 * [INPUT]: state::SipState、book_webdav::WebDavConfig、sip_sync_core::{HlcClock, canonical_feed_key, is_polluted_media_feed, is_valid_device_id}、rusqlite、zip、sha2、chrono、tempfile
 * [OUTPUT]: 导出本地自动备份与一键恢复引擎（get_status、create_manual_backup、maybe_run_daily_backup、maybe_run_pre_upgrade_backup、ensure_pre_sync_backup、prepare_restore、apply_pending_restore_if_any、quarantine_and_recover_corrupted_dbs、record_app_version、ack_notice、relaunch_app）
 * [POS]: 仅本机轻量热备（VACUUM INTO 三库 + assistant 文本，排除大文件与 keys.local.json），启动前原子恢复并与 sip-sync-v2 安全衔接
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::book_webdav::WebDavConfig;
use crate::state::SipState;
use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Datelike, Local, Utc};
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sip_sync_core::{canonical_feed_key, is_polluted_media_feed, is_valid_device_id, HlcClock};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const BACKUP_SCHEMA_VERSION: u32 = 1;
const BACKUPS_DIR_NAME: &str = "backups";
const LAST_VERSION_FILE: &str = "last-app-version.txt";
const PENDING_RESTORE_FILE: &str = "pending-restore.json";
const LAST_RESTORE_NOTICE_FILE: &str = "last-restore-notice.json";
const CORRUPTED_DIR_NAME: &str = "corrupted";

const MAX_BACKUPS: usize = 10;
const MAX_PROTECTED_PRE_UPGRADE: usize = 3;
const MAX_PROTECTED_PRE_RESTORE: usize = 1;
const DAILY_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;
const PRE_SYNC_DEBOUNCE_MS: i64 = 10 * 60 * 1000;
const MAX_ASSISTANT_FILE_BYTES: u64 = 5 * 1024 * 1024;
const WEEK_MS: i64 = 7 * 24 * 60 * 60 * 1000;

const DB_RSS_ENTRY: &str = "db/sip-rss.db";
const DB_BOOKS_ENTRY: &str = "db/sip-books.db";
const DB_SUBCAST_ENTRY: &str = "db/subcast.db";

const KV_DEVICE_ID: &str = "sync_v2_device_id";
const KV_HLC_CLOCK: &str = "sync_v2_hlc_clock";
const KV_RESET_JSON_KEYS: &[&str] = &[
    "sync_v2_peer_marks",
    "sync_v2_own_hashes",
    "sync_v2_remote_transcripts",
    "sync_v2_api_key_state",
    "app_sync_marks_v1",
];
const KV_HAS_MOBILE_PEERS: &str = "sync_v2_has_mobile_peers";

const BOOK_KV_WEBDAV_CONFIG: &str = "webdav_config";
const BOOK_KV_WEBDAV_SYNC_MARKS: &str = "webdav_sync_marks";

static BACKUP_RUNNING: AtomicBool = AtomicBool::new(false);
static LAST_ANOMALY_WARNING: once_cell::sync::Lazy<parking_lot::Mutex<Option<String>>> =
    once_cell::sync::Lazy::new(|| parking_lot::Mutex::new(None));

struct BackupLockGuard;

impl BackupLockGuard {
    fn try_acquire() -> Option<Self> {
        if BACKUP_RUNNING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            Some(Self)
        } else {
            None
        }
    }
}

impl Drop for BackupLockGuard {
    fn drop(&mut self) {
        BACKUP_RUNNING.store(false, Ordering::SeqCst);
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupCounts {
    #[serde(default)]
    pub subscriptions: usize,
    #[serde(default)]
    pub highlights: usize,
    #[serde(default)]
    pub books: usize,
    #[serde(default)]
    pub vocab: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupMeta {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub id: String,
    pub file_name: String,
    pub created_at: i64,
    #[serde(default)]
    pub app_version: String,
    pub reason: String, // "daily" | "pre_upgrade" | "pre_sync" | "manual" | "pre_restore"
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub counts: BackupCounts,
    #[serde(default)]
    pub content_fingerprint: String,
    #[serde(default)]
    pub db_sha256: BTreeMap<String, String>,
}

fn default_schema_version() -> u32 {
    BACKUP_SCHEMA_VERSION
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub id: String,
    pub file_name: String,
    pub created_at: i64,
    pub app_version: String,
    pub reason: String,
    pub detail: String,
    pub size_bytes: u64,
    pub counts: BackupCounts,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRestoreNotice {
    pub ok: bool,
    pub restored_at: i64,
    #[serde(default)]
    pub backup_id: String,
    #[serde(default)]
    pub backup_created_at: i64,
    #[serde(default)]
    pub backup_reason: String,
    #[serde(default)]
    pub backup_detail: String,
    #[serde(default)]
    pub paused_cloud_sync: bool,
    #[serde(default)]
    pub auto_recovered_from_corruption: bool,
    #[serde(default)]
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    pub backup_dir: String,
    pub count: usize,
    pub total_bytes: u64,
    pub max_backups: usize,
    pub last_backup_at: Option<i64>,
    pub backups: Vec<BackupEntry>,
    pub pending_restore: bool,
    pub anomaly_warning: Option<String>,
    pub notice: Option<BackupRestoreNotice>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreservedSyncIdentity {
    #[serde(default)]
    webdav_config: Option<Value>,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    hlc_clock: Option<HlcClock>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingRestore {
    backup_id: String,
    file_name: String,
    backup_created_at: i64,
    backup_reason: String,
    #[serde(default)]
    backup_detail: String,
    requested_at: i64,
    #[serde(default)]
    preserved: PreservedSyncIdentity,
}

pub fn backups_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(BACKUPS_DIR_NAME)
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn sha256_file_hex(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp = path.with_file_name(format!(".{file_name}.tmp.{}.{}", std::process::id(), nanos));
    {
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(())
}

fn remove_wal_sidecars(db_path: &Path) {
    let raw = db_path.as_os_str().to_string_lossy();
    for suffix in ["-wal", "-shm", "-journal"] {
        let sidecar = PathBuf::from(format!("{raw}{suffix}"));
        let _ = fs::remove_file(&sidecar);
    }
}

fn replace_file_atomic(src: &Path, dst: &Path) -> Result<()> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(_) => {
            let tmp = dst.with_extension(format!("restore.tmp.{}", std::process::id()));
            fs::copy(src, &tmp)?;
            let res = fs::rename(&tmp, dst);
            if res.is_err() {
                let _ = fs::remove_file(&tmp);
            }
            res.map_err(Into::into)
        }
    }
}

fn quick_check_db(db_path: &Path) -> Result<()> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .with_context(|| format!("无法打开待校验数据库：{}", db_path.display()))?;
    let mut stmt = conn.prepare("PRAGMA quick_check")?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
    let mut results = Vec::new();
    for row in rows {
        results.push(row?);
    }
    if results.len() == 1 && results[0].eq_ignore_ascii_case("ok") {
        Ok(())
    } else {
        Err(anyhow!(
            "数据库完整性校验未通过（{}）：{}",
            db_path.display(),
            results.join("; ")
        ))
    }
}

fn vacuum_into_conn(conn: &Connection, dst: &Path) -> Result<()> {
    if dst.exists() {
        let _ = fs::remove_file(dst);
    }
    let dst_str = dst
        .to_str()
        .ok_or_else(|| anyhow!("备份目标路径包含非法字符"))?;
    conn.execute("VACUUM INTO ?1", params![dst_str])
        .with_context(|| format!("SQLite 热备失败：{}", dst.display()))?;
    Ok(())
}

fn vacuum_from_path(src: &Path, dst: &Path) -> Result<()> {
    let conn = Connection::open_with_flags(src, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .with_context(|| format!("无法打开源库：{}", src.display()))?;
    let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
    vacuum_into_conn(&conn, dst)
}

fn table_exists(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        params![table],
        |_| Ok(()),
    )
    .is_ok()
}

fn column_exists(conn: &Connection, table: &str, column: &str) -> bool {
    if !table_exists(conn, table) {
        return false;
    }
    let sql = format!("PRAGMA table_info({table})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(iter) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    for col in iter.flatten() {
        if col == column {
            return true;
        }
    }
    false
}

fn count_table_rows(conn: &Connection, table: &str) -> usize {
    if !table_exists(conn, table) {
        return 0;
    }
    let sql = format!("SELECT COUNT(*) FROM {table}");
    conn.query_row(&sql, [], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
        .max(0) as usize
}

fn collect_counts_from_paths(
    rss_path: Option<&Path>,
    books_path: Option<&Path>,
    subcast_path: Option<&Path>,
) -> BackupCounts {
    let mut media_show_count = 0usize;
    let mut media_keys = BTreeSet::new();
    let mut vocab = 0usize;

    if let Some(p) = subcast_path.filter(|p| p.is_file()) {
        if let Ok(conn) = Connection::open_with_flags(p, OpenFlags::SQLITE_OPEN_READ_ONLY) {
            if table_exists(&conn, "shows") {
                let has_feed_url = column_exists(&conn, "shows", "feed_url");
                let sql = if has_feed_url {
                    "SELECT id, feed_url FROM shows"
                } else {
                    "SELECT id, '' FROM shows"
                };
                if let Ok(mut stmt) = conn.prepare(sql) {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1).unwrap_or_default()))
                    }) {
                        for row in rows.flatten() {
                            if row.0 != subcast_core::model::SINGLE_SHOW_ID {
                                media_show_count += 1;
                                let key = canonical_feed_key(&row.1);
                                if !key.is_empty() {
                                    media_keys.insert(key);
                                }
                            }
                        }
                    }
                }
            }
            if table_exists(&conn, "blobs") {
                if let Ok(raw) = conn.query_row(
                    "SELECT data FROM blobs WHERE episode_id = 'learn' AND kind = 'words'",
                    [],
                    |r| r.get::<_, String>(0),
                ) {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        if let Some(map) = val.get("words").and_then(Value::as_object) {
                            vocab = map.len();
                        }
                    }
                }
            }
        }
    }

    let mut rss_subs = 0usize;
    let mut highlights = 0usize;
    if let Some(p) = rss_path.filter(|p| p.is_file()) {
        if let Ok(conn) = Connection::open_with_flags(p, OpenFlags::SQLITE_OPEN_READ_ONLY) {
            highlights = count_table_rows(&conn, "highlights");
            if table_exists(&conn, "personal_feeds") {
                let has_kind = column_exists(&conn, "personal_feeds", "feed_kind");
                let sql = if has_kind {
                    "SELECT id, feed_kind, url FROM personal_feeds"
                } else {
                    "SELECT id, 'rss', url FROM personal_feeds"
                };
                let mut seen_urls = HashSet::new();
                if let Ok(mut stmt) = conn.prepare(sql) {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1).unwrap_or_default(),
                            r.get::<_, String>(2).unwrap_or_default(),
                        ))
                    }) {
                        for row in rows.flatten() {
                            if is_polluted_media_feed(&row.0, &row.1, &row.2, &media_keys) {
                                continue;
                            }
                            let norm = row.2.trim().to_ascii_lowercase();
                            if seen_urls.insert(norm) {
                                rss_subs += 1;
                            }
                        }
                    }
                }
            }
            if table_exists(&conn, "qiaomu_sources") {
                let has_enabled = column_exists(&conn, "qiaomu_sources", "enabled");
                let sql = if has_enabled {
                    "SELECT COUNT(*) FROM qiaomu_sources WHERE enabled != 0"
                } else {
                    "SELECT COUNT(*) FROM qiaomu_sources"
                };
                let q_count = conn
                    .query_row(sql, [], |r| r.get::<_, i64>(0))
                    .unwrap_or(0)
                    .max(0) as usize;
                rss_subs += q_count;
            }
        }
    }

    let mut books = 0usize;
    if let Some(p) = books_path.filter(|p| p.is_file()) {
        if let Ok(conn) = Connection::open_with_flags(p, OpenFlags::SQLITE_OPEN_READ_ONLY) {
            books = count_table_rows(&conn, "books");
        }
    }

    BackupCounts {
        subscriptions: rss_subs + media_show_count,
        highlights,
        books,
        vocab,
    }
}

fn is_allowed_assistant_file(rel: &Path) -> bool {
    if rel
        .components()
        .any(|c| matches!(c, Component::Normal(n) if n == "avatars"))
    {
        return false;
    }
    let Some(file_name) = rel.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if file_name.starts_with('.') || file_name.contains(".tmp.") {
        return false;
    }
    let ext = rel
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(ext.as_str(), "md" | "json" | "txt")
}

fn collect_assistant_files(data_dir: &Path) -> Vec<(String, PathBuf)> {
    let root = data_dir.join("assistant");
    if !root.is_dir() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut stack = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if path.file_name().and_then(|s| s.to_str()) != Some("avatars") {
                    stack.push(path);
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let Ok(rel) = path.strip_prefix(&root) else {
                continue;
            };
            if !is_allowed_assistant_file(rel) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_ASSISTANT_FILE_BYTES {
                continue;
            }
            let rel_posix = rel
                .components()
                .filter_map(|c| c.as_os_str().to_str())
                .collect::<Vec<_>>()
                .join("/");
            if !rel_posix.is_empty() {
                out.push((format!("assistant/{rel_posix}"), path));
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn hash_db_for_fingerprint(hasher: &mut Sha256, label: &str, path: Option<&Path>, tables: &[&str]) {
    hasher.update(label.as_bytes());
    let Some(p) = path.filter(|p| p.is_file()) else {
        hasher.update(b":missing\n");
        return;
    };
    let Ok(conn) = Connection::open_with_flags(p, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        hasher.update(b":unreadable\n");
        return;
    };
    for table in tables {
        let cnt = count_table_rows(&conn, table);
        hasher.update(format!("{table}={cnt};").as_bytes());
        if column_exists(&conn, table, "updated_at") {
            let sql = format!("SELECT COALESCE(MAX(updated_at), 0) FROM {table}");
            let max_ts = conn
                .query_row(&sql, [], |r| r.get::<_, i64>(0))
                .unwrap_or(0);
            hasher.update(format!("u={max_ts};").as_bytes());
        }
        if column_exists(&conn, table, "created_at") {
            let sql = format!("SELECT COALESCE(MAX(created_at), 0) FROM {table}");
            let max_ts = conn
                .query_row(&sql, [], |r| r.get::<_, i64>(0))
                .unwrap_or(0);
            hasher.update(format!("c={max_ts};").as_bytes());
        }
    }
    // Hash kv_settings excluding volatile sync cursor/clock keys.
    if label == "rss" && table_exists(&conn, "kv_settings") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT key, value FROM kv_settings WHERE key NOT IN (
                'sync_v2_hlc_clock', 'sync_v2_peer_marks', 'sync_v2_own_hashes',
                'sync_v2_remote_transcripts', 'sync_v2_api_key_state', 'app_sync_marks_v1'
            ) ORDER BY key",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                for row in rows.flatten() {
                    hasher.update(row.0.as_bytes());
                    hasher.update(b"=");
                    hasher.update(row.1.as_bytes());
                    hasher.update(b";");
                }
            }
        }
    }
    if label == "books" && table_exists(&conn, "book_kv") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT key, value FROM book_kv WHERE key != 'webdav_sync_marks' ORDER BY key",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                for row in rows.flatten() {
                    hasher.update(row.0.as_bytes());
                    hasher.update(b"=");
                    hasher.update(row.1.as_bytes());
                    hasher.update(b";");
                }
            }
        }
    }
    if label == "subcast" && table_exists(&conn, "blobs") {
        if let Ok(raw) = conn.query_row(
            "SELECT data FROM blobs WHERE episode_id = 'learn' AND kind = 'words'",
            [],
            |r| r.get::<_, String>(0),
        ) {
            hasher.update(b"words=");
            hasher.update(sha256_bytes_hex(raw.as_bytes()).as_bytes());
            hasher.update(b";");
        }
    }
    hasher.update(b"\n");
}

fn compute_content_fingerprint(
    counts: &BackupCounts,
    rss_path: Option<&Path>,
    books_path: Option<&Path>,
    subcast_path: Option<&Path>,
    assistant_files: &[(String, PathBuf)],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(
        format!(
            "counts:{}:{}:{}:{}\n",
            counts.subscriptions, counts.highlights, counts.books, counts.vocab
        )
        .as_bytes(),
    );
    hash_db_for_fingerprint(
        &mut hasher,
        "rss",
        rss_path,
        &[
            "personal_feeds",
            "qiaomu_sources",
            "highlights",
            "bookmarks",
            "read_state",
            "known_words",
            "obsidian_sources",
        ],
    );
    hash_db_for_fingerprint(
        &mut hasher,
        "books",
        books_path,
        &["books", "book_bookmarks", "book_chats", "book_drafts"],
    );
    hash_db_for_fingerprint(
        &mut hasher,
        "subcast",
        subcast_path,
        &["shows", "episodes", "transcripts", "settings"],
    );
    for (entry_name, path) in assistant_files {
        hasher.update(entry_name.as_bytes());
        hasher.update(b":");
        if let Ok(h) = sha256_file_hex(path) {
            hasher.update(h.as_bytes());
        }
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

fn read_meta_from_zip(zip_path: &Path) -> Result<BackupMeta> {
    let file = File::open(zip_path)?;
    let mut archive = ZipArchive::new(file)?;
    let mut entry = archive
        .by_name("meta.json")
        .with_context(|| format!("备份缺少 meta.json：{}", zip_path.display()))?;
    let mut raw = String::new();
    entry.read_to_string(&mut raw)?;
    let meta: BackupMeta = serde_json::from_str(&raw)?;
    Ok(meta)
}

fn list_meta_and_sizes(backup_dir: &Path) -> Vec<(BackupMeta, u64, PathBuf)> {
    let Ok(entries) = fs::read_dir(backup_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.ends_with(".zip") || name.contains(".tmp.") || name.starts_with('.') {
            continue;
        }
        let Ok(file_meta) = entry.metadata() else {
            continue;
        };
        let Ok(mut meta) = read_meta_from_zip(&path) else {
            continue;
        };
        meta.file_name = name.to_string();
        if meta.id.trim().is_empty() {
            meta.id = name.trim_end_matches(".zip").to_string();
        }
        out.push((meta, file_meta.len(), path));
    }
    out.sort_by(|a, b| b.0.created_at.cmp(&a.0.created_at).then_with(|| b.0.id.cmp(&a.0.id)));
    out
}

fn check_anomaly_drop(backup_dir: &Path, reason: &str, new_counts: &BackupCounts) -> Option<String> {
    if !matches!(reason, "daily" | "pre_sync") {
        return None;
    }
    let existing = list_meta_and_sizes(backup_dir);
    let prev = existing
        .iter()
        .find(|(m, _, _)| m.reason != "pre_restore")
        .or_else(|| existing.first())?;
    let p = &prev.0.counts;
    if p.subscriptions >= 5 && new_counts.subscriptions == 0 {
        return Some(format!(
            "检测到订阅数量从 {} 突然变为 0，已暂停本次自动备份以保护历史版本。",
            p.subscriptions
        ));
    }
    if p.highlights >= 5 && new_counts.highlights == 0 {
        return Some(format!(
            "检测到划线数量从 {} 突然变为 0，已暂停本次自动备份以保护历史版本。",
            p.highlights
        ));
    }
    if p.books >= 3 && new_counts.books == 0 {
        return Some(format!(
            "检测到书目数量从 {} 突然变为 0，已暂停本次自动备份以保护历史版本。",
            p.books
        ));
    }
    None
}

fn write_zip_file_entry(
    zip: &mut ZipWriter<File>,
    entry_name: &str,
    src_path: &Path,
    opts: SimpleFileOptions,
) -> Result<()> {
    zip.start_file(entry_name, opts)?;
    let mut src = File::open(src_path)?;
    std::io::copy(&mut src, zip)?;
    Ok(())
}

fn safe_rel_path(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(c) => out.push(c),
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

fn build_backup_id_and_name(created_ms: i64, reason: &str) -> (String, String) {
    let dt: DateTime<Local> = DateTime::from_timestamp_millis(created_ms)
        .map(|u| u.with_timezone(&Local))
        .unwrap_or_else(Local::now);
    let stamp = dt.format("%Y%m%d-%H%M%S");
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let suffix = format!("{:06x}", (nanos & 0xFF_FFFF) as u32);
    let safe_reason: String = reason
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let id = format!("{stamp}_{safe_reason}_{suffix}");
    let file_name = format!("{id}.zip");
    (id, file_name)
}

#[derive(Debug)]
enum CreateOutcome {
    Created(BackupEntry),
    Skipped { reason: String, warning: Option<String> },
}

fn create_backup_inner(
    data_dir: &Path,
    rss_conn: Option<&Connection>,
    books_conn: Option<&Connection>,
    subcast_conn: Option<&Connection>,
    rss_path: Option<&Path>,
    books_path: Option<&Path>,
    subcast_path: Option<&Path>,
    reason: &str,
    detail: &str,
    allow_partial_on_error: bool,
    skip_if_unchanged: bool,
) -> Result<CreateOutcome> {
    let bdir = backups_dir(data_dir);
    fs::create_dir_all(&bdir)?;
    let staging = tempfile::Builder::new()
        .prefix("sip-backup-")
        .tempdir_in(&bdir)?;

    let staged_rss = staging.path().join("sip-rss.db");
    let staged_books = staging.path().join("sip-books.db");
    let staged_subcast = staging.path().join("subcast.db");

    let mut exported: Vec<(&str, PathBuf)> = Vec::new();
    let specs: [(&str, Option<&Connection>, Option<&Path>, &Path); 3] = [
        (DB_RSS_ENTRY, rss_conn, rss_path, &staged_rss),
        (DB_BOOKS_ENTRY, books_conn, books_path, &staged_books),
        (DB_SUBCAST_ENTRY, subcast_conn, subcast_path, &staged_subcast),
    ];

    for (entry_name, conn_opt, path_opt, dst) in specs {
        let res = if let Some(conn) = conn_opt {
            vacuum_into_conn(conn, dst)
        } else if let Some(p) = path_opt.filter(|p| p.is_file()) {
            vacuum_from_path(p, dst)
        } else {
            continue;
        };
        match res.and_then(|()| quick_check_db(dst)) {
            Ok(()) => exported.push((entry_name, dst.to_path_buf())),
            Err(err) if allow_partial_on_error => {
                eprintln!("sip backup: skipping {entry_name} during {reason}: {err:#}");
                let _ = fs::remove_file(dst);
            }
            Err(err) => return Err(err),
        }
    }

    if exported.is_empty() {
        return Err(anyhow!("未找到可备份的有效数据库"));
    }

    let rss_exported = exported
        .iter()
        .find(|(n, _)| *n == DB_RSS_ENTRY)
        .map(|(_, p)| p.as_path());
    let books_exported = exported
        .iter()
        .find(|(n, _)| *n == DB_BOOKS_ENTRY)
        .map(|(_, p)| p.as_path());
    let subcast_exported = exported
        .iter()
        .find(|(n, _)| *n == DB_SUBCAST_ENTRY)
        .map(|(_, p)| p.as_path());

    let counts = collect_counts_from_paths(rss_exported, books_exported, subcast_exported);
    if let Some(warning) = check_anomaly_drop(&bdir, reason, &counts) {
        *LAST_ANOMALY_WARNING.lock() = Some(warning.clone());
        return Ok(CreateOutcome::Skipped {
            reason: "anomaly_drop".to_string(),
            warning: Some(warning),
        });
    }

    let assistant_files = collect_assistant_files(data_dir);
    let fingerprint = compute_content_fingerprint(
        &counts,
        rss_exported,
        books_exported,
        subcast_exported,
        &assistant_files,
    );

    if skip_if_unchanged {
        let existing = list_meta_and_sizes(&bdir);
        if let Some((latest, _, _)) = existing.iter().find(|(m, _, _)| m.reason != "pre_restore") {
            if !latest.content_fingerprint.is_empty() && latest.content_fingerprint == fingerprint {
                return Ok(CreateOutcome::Skipped {
                    reason: "unchanged".to_string(),
                    warning: None,
                });
            }
        }
    }

    let mut db_sha256 = BTreeMap::new();
    for (entry_name, path) in &exported {
        db_sha256.insert((*entry_name).to_string(), sha256_file_hex(path)?);
    }

    let created_at = now_ms();
    let (id, file_name) = build_backup_id_and_name(created_at, reason);
    let meta = BackupMeta {
        schema_version: BACKUP_SCHEMA_VERSION,
        id: id.clone(),
        file_name: file_name.clone(),
        created_at,
        app_version: crate::APP_VERSION.to_string(),
        reason: reason.to_string(),
        detail: detail.to_string(),
        counts: counts.clone(),
        content_fingerprint: fingerprint,
        db_sha256,
    };

    let tmp_zip = bdir.join(format!(".{file_name}.tmp.{}", std::process::id()));
    let final_zip = bdir.join(&file_name);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    {
        let file = File::create(&tmp_zip)?;
        let mut zip = ZipWriter::new(file);
        let meta_bytes = serde_json::to_vec_pretty(&meta)?;
        zip.start_file("meta.json", opts)?;
        zip.write_all(&meta_bytes)?;
        for (entry_name, path) in &exported {
            write_zip_file_entry(&mut zip, entry_name, path, opts)?;
        }
        for (entry_name, path) in &assistant_files {
            if path.is_file() {
                write_zip_file_entry(&mut zip, entry_name, path, opts)?;
            }
        }
        zip.finish()?;
    }

    if let Err(err) = fs::rename(&tmp_zip, &final_zip) {
        let _ = fs::remove_file(&tmp_zip);
        return Err(err.into());
    }

    let size_bytes = fs::metadata(&final_zip).map(|m| m.len()).unwrap_or(0);
    if matches!(reason, "daily" | "manual" | "pre_sync") {
        *LAST_ANOMALY_WARNING.lock() = None;
    }

    prune_backups(&bdir);

    Ok(CreateOutcome::Created(BackupEntry {
        id,
        file_name,
        created_at,
        app_version: meta.app_version,
        reason: meta.reason,
        detail: meta.detail,
        size_bytes,
        counts,
    }))
}

fn local_day_key(ts_ms: i64) -> String {
    DateTime::from_timestamp_millis(ts_ms)
        .map(|u| u.with_timezone(&Local).format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

fn local_week_key(ts_ms: i64) -> String {
    DateTime::from_timestamp_millis(ts_ms)
        .map(|u| {
            let iso = u.with_timezone(&Local).iso_week();
            format!("{}-W{:02}", iso.year(), iso.week())
        })
        .unwrap_or_default()
}

/// Keeps at most `MAX_BACKUPS` (10) snapshots:
/// protects newest 3 `pre_upgrade` and newest 1 `pre_restore`, then fills remaining slots
/// with newest-per-day (last 7 days), newest-per-week (older), and finally most recent.
pub(crate) fn prune_backups(backup_dir: &Path) {
    let entries = list_meta_and_sizes(backup_dir);
    if entries.len() <= MAX_BACKUPS {
        return;
    }
    let reference_now = now_ms().max(entries[0].0.created_at);
    let mut keep: HashSet<String> = HashSet::new();

    // 1. Protect newest 3 pre_upgrade
    for (meta, _, _) in entries
        .iter()
        .filter(|(m, _, _)| m.reason == "pre_upgrade")
        .take(MAX_PROTECTED_PRE_UPGRADE)
    {
        keep.insert(meta.file_name.clone());
    }

    // 2. Protect newest 1 pre_restore
    for (meta, _, _) in entries
        .iter()
        .filter(|(m, _, _)| m.reason == "pre_restore")
        .take(MAX_PROTECTED_PRE_RESTORE)
    {
        keep.insert(meta.file_name.clone());
    }

    // 3. Newest per day within last 7 days
    let mut seen_days: HashSet<String> = HashSet::new();
    for (meta, _, _) in &entries {
        if keep.len() >= MAX_BACKUPS {
            break;
        }
        if keep.contains(&meta.file_name) {
            continue;
        }
        if reference_now.saturating_sub(meta.created_at) <= WEEK_MS {
            let day = local_day_key(meta.created_at);
            if seen_days.insert(day) {
                keep.insert(meta.file_name.clone());
            }
        }
    }

    // 4. Newest per ISO week for older entries
    let mut seen_weeks: HashSet<String> = HashSet::new();
    for (meta, _, _) in &entries {
        if keep.len() >= MAX_BACKUPS {
            break;
        }
        if keep.contains(&meta.file_name) {
            continue;
        }
        if reference_now.saturating_sub(meta.created_at) > WEEK_MS {
            let week = local_week_key(meta.created_at);
            if seen_weeks.insert(week) {
                keep.insert(meta.file_name.clone());
            }
        }
    }

    // 5. Fill any remaining slots by recency
    for (meta, _, _) in &entries {
        if keep.len() >= MAX_BACKUPS {
            break;
        }
        keep.insert(meta.file_name.clone());
    }

    for (meta, _, path) in entries {
        if !keep.contains(&meta.file_name) {
            let _ = fs::remove_file(path);
        }
    }
}

pub fn read_notice(data_dir: &Path) -> Option<BackupRestoreNotice> {
    let path = backups_dir(data_dir).join(LAST_RESTORE_NOTICE_FILE);
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn ack_notice(data_dir: &Path) -> Result<()> {
    let path = backups_dir(data_dir).join(LAST_RESTORE_NOTICE_FILE);
    if path.exists() {
        fs::remove_file(path)?;
    }
    Ok(())
}

pub fn get_status_at(data_dir: &Path) -> BackupStatus {
    let bdir = backups_dir(data_dir);
    let list = list_meta_and_sizes(&bdir);
    let mut total_bytes = 0u64;
    let backups: Vec<BackupEntry> = list
        .into_iter()
        .map(|(m, size, _)| {
            total_bytes = total_bytes.saturating_add(size);
            BackupEntry {
                id: m.id,
                file_name: m.file_name,
                created_at: m.created_at,
                app_version: m.app_version,
                reason: m.reason,
                detail: m.detail,
                size_bytes: size,
                counts: m.counts,
            }
        })
        .collect();
    let last_backup_at = backups.first().map(|b| b.created_at);
    let pending_restore = bdir.join(PENDING_RESTORE_FILE).is_file();
    let notice = read_notice(data_dir);
    let anomaly_warning = LAST_ANOMALY_WARNING.lock().clone();
    BackupStatus {
        backup_dir: bdir.to_string_lossy().to_string(),
        count: backups.len(),
        total_bytes,
        max_backups: MAX_BACKUPS,
        last_backup_at,
        backups,
        pending_restore,
        anomaly_warning,
        notice,
    }
}

pub fn get_status(state: &SipState) -> BackupStatus {
    get_status_at(&state.data_dir)
}

fn create_state_backup(
    state: &SipState,
    reason: &str,
    detail: &str,
    allow_partial_on_error: bool,
    skip_if_unchanged: bool,
) -> Result<CreateOutcome> {
    let rss = state.rss_db.lock();
    let books = state.book_db.lock();
    let subcast = state.subcast.db.lock();
    create_backup_inner(
        &state.data_dir,
        Some(rss.conn()),
        Some(books.conn()),
        Some(&subcast),
        None,
        None,
        None,
        reason,
        detail,
        allow_partial_on_error,
        skip_if_unchanged,
    )
}

pub fn create_manual_backup(state: &SipState) -> Result<Value> {
    let _guard = BackupLockGuard::try_acquire().ok_or_else(|| anyhow!("正在备份中，请稍候"))?;
    match create_state_backup(state, "manual", "手动备份", false, false)? {
        CreateOutcome::Created(entry) => Ok(json!({
            "backup": entry,
            "status": get_status(state),
        })),
        CreateOutcome::Skipped { reason, warning } => Err(anyhow!(
            "{}",
            warning.unwrap_or_else(|| format!("未生成备份：{reason}"))
        )),
    }
}

pub fn maybe_run_daily_backup(state: &SipState) -> Result<Value> {
    let Some(_guard) = BackupLockGuard::try_acquire() else {
        return Ok(json!({
            "created": false,
            "skippedReason": "busy",
            "status": get_status(state),
        }));
    };
    let bdir = backups_dir(&state.data_dir);
    let existing = list_meta_and_sizes(&bdir);
    if let Some((latest, _, _)) = existing.iter().find(|(m, _, _)| m.reason != "pre_restore") {
        if now_ms().saturating_sub(latest.created_at) < DAILY_INTERVAL_MS {
            return Ok(json!({
                "created": false,
                "skippedReason": "recent",
                "status": get_status(state),
            }));
        }
    }
    match create_state_backup(state, "daily", "自动备份", false, true)? {
        CreateOutcome::Created(entry) => Ok(json!({
            "created": true,
            "skippedReason": Value::Null,
            "backup": entry,
            "status": get_status(state),
        })),
        CreateOutcome::Skipped { reason, warning } => Ok(json!({
            "created": false,
            "skippedReason": reason,
            "warning": warning,
            "status": get_status(state),
        })),
    }
}

pub fn ensure_pre_sync_backup(state: &SipState, detail: &str) -> Result<Option<BackupEntry>> {
    let Some(_guard) = BackupLockGuard::try_acquire() else {
        return Ok(None);
    };
    let bdir = backups_dir(&state.data_dir);
    let existing = list_meta_and_sizes(&bdir);
    if let Some((latest, _, _)) = existing.first() {
        if now_ms().saturating_sub(latest.created_at) < PRE_SYNC_DEBOUNCE_MS {
            return Ok(None);
        }
    }
    match create_state_backup(state, "pre_sync", detail, false, false)? {
        CreateOutcome::Created(entry) => Ok(Some(entry)),
        CreateOutcome::Skipped { .. } => Ok(None),
    }
}

pub fn maybe_run_pre_upgrade_backup(
    data_dir: &Path,
    media_dir: &Path,
    current_version: &str,
) -> Result<Option<BackupEntry>> {
    let bdir = backups_dir(data_dir);
    let version_file = bdir.join(LAST_VERSION_FILE);
    let Ok(prev_raw) = fs::read_to_string(&version_file) else {
        return Ok(None);
    };
    let prev = prev_raw.trim();
    if prev.is_empty() || prev == current_version.trim() {
        return Ok(None);
    }

    let rss_path = data_dir.join("sip-rss.db");
    let books_path = data_dir.join("sip-books.db");
    let subcast_path = media_dir.join("subcast.db");
    if !rss_path.is_file() && !books_path.is_file() && !subcast_path.is_file() {
        return Ok(None);
    }

    let Some(_guard) = BackupLockGuard::try_acquire() else {
        return Ok(None);
    };
    let detail = format!("升级 v{} 前", current_version.trim());
    match create_backup_inner(
        data_dir,
        None,
        None,
        None,
        rss_path.is_file().then_some(rss_path.as_path()),
        books_path.is_file().then_some(books_path.as_path()),
        subcast_path.is_file().then_some(subcast_path.as_path()),
        "pre_upgrade",
        &detail,
        false,
        false,
    )? {
        CreateOutcome::Created(entry) => Ok(Some(entry)),
        CreateOutcome::Skipped { .. } => Ok(None),
    }
}

pub fn record_app_version(data_dir: &Path, current_version: &str) {
    let path = backups_dir(data_dir).join(LAST_VERSION_FILE);
    let _ = atomic_write_bytes(&path, current_version.trim().as_bytes());
}

fn extract_and_verify_backup(zip_path: &Path, staging_dir: &Path) -> Result<BackupMeta> {
    fs::create_dir_all(staging_dir)?;
    let file = File::open(zip_path).with_context(|| format!("备份文件不存在：{}", zip_path.display()))?;
    let mut archive = ZipArchive::new(file).with_context(|| "备份压缩包已损坏")?;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if entry.is_dir() {
            continue;
        }
        let Some(rel) = safe_rel_path(entry.name()) else {
            return Err(anyhow!("备份包包含非法路径：{}", entry.name()));
        };
        let dst = staging_dir.join(rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut out = File::create(&dst)?;
        std::io::copy(&mut entry, &mut out)?;
    }

    let meta_path = staging_dir.join("meta.json");
    let raw_meta = fs::read_to_string(&meta_path).with_context(|| "备份包缺少 meta.json")?;
    let meta: BackupMeta = serde_json::from_str(&raw_meta).with_context(|| "备份说明文件解析失败")?;

    let mut verified_dbs = 0usize;
    for (entry_name, expected_sha) in &meta.db_sha256 {
        let Some(rel) = safe_rel_path(entry_name) else {
            return Err(anyhow!("备份清单包含非法数据库路径：{entry_name}"));
        };
        let db_file = staging_dir.join(rel);
        if !db_file.is_file() {
            return Err(anyhow!("备份包缺少数据库文件：{entry_name}"));
        }
        let actual_sha = sha256_file_hex(&db_file)?;
        if !actual_sha.eq_ignore_ascii_case(expected_sha) {
            return Err(anyhow!("备份文件校验不一致：{entry_name}"));
        }
        quick_check_db(&db_file)?;
        verified_dbs += 1;
    }

    if verified_dbs == 0 {
        return Err(anyhow!("备份包内没有有效数据库"));
    }

    Ok(meta)
}

fn read_preserved_sync_identity(state: &SipState) -> PreservedSyncIdentity {
    let webdav_config = state
        .book_db
        .lock()
        .get_kv(BOOK_KV_WEBDAV_CONFIG)
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let (device_id, hlc_clock) = {
        let rss = state.rss_db.lock();
        let dev = rss.get_kv(KV_DEVICE_ID).filter(|s| is_valid_device_id(s));
        let clk = rss
            .get_kv(KV_HLC_CLOCK)
            .and_then(|s| serde_json::from_str::<HlcClock>(&s).ok());
        (dev, clk)
    };
    PreservedSyncIdentity {
        webdav_config,
        device_id,
        hlc_clock,
    }
}

fn clear_assistant_text_files(root: &Path) {
    if !root.is_dir() {
        return;
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                if path.file_name().and_then(|s| s.to_str()) != Some("avatars") {
                    stack.push(path);
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            if is_allowed_assistant_file(rel) {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn restore_assistant_files_from_staging(staging_dir: &Path, data_dir: &Path) -> Result<()> {
    let staged_root = staging_dir.join("assistant");
    if !staged_root.is_dir() {
        return Ok(());
    }
    let target_root = data_dir.join("assistant");
    fs::create_dir_all(&target_root)?;
    clear_assistant_text_files(&target_root);

    let mut stack = vec![staged_root.clone()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                stack.push(path);
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let Ok(rel) = path.strip_prefix(&staged_root) else {
                continue;
            };
            if !is_allowed_assistant_file(rel) {
                continue;
            }
            let dst = target_root.join(rel);
            replace_file_atomic(&path, &dst)?;
        }
    }
    Ok(())
}

fn apply_sync_v2_safety_patch(
    rss_db_path: &Path,
    books_db_path: &Path,
    preserved: &PreservedSyncIdentity,
) -> bool {
    let mut paused_cloud_sync = false;

    if rss_db_path.is_file() {
        if let Ok(conn) = Connection::open(rss_db_path) {
            if table_exists(&conn, "kv_settings") {
                let restored_device = conn
                    .query_row(
                        "SELECT value FROM kv_settings WHERE key = ?1",
                        params![KV_DEVICE_ID],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                    .filter(|s| is_valid_device_id(s));
                let active_device = preserved
                    .device_id
                    .clone()
                    .filter(|s| is_valid_device_id(s))
                    .or(restored_device);
                if let Some(ref dev) = active_device {
                    let _ = conn.execute(
                        "INSERT INTO kv_settings(key, value) VALUES (?1, ?2)
                         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        params![KV_DEVICE_ID, dev],
                    );
                }

                let restored_clock = conn
                    .query_row(
                        "SELECT value FROM kv_settings WHERE key = ?1",
                        params![KV_HLC_CLOCK],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                    .and_then(|s| serde_json::from_str::<HlcClock>(&s).ok());

                let wall_now = now_ms().max(0) as u64;
                let pres_wall = preserved.hlc_clock.as_ref().map(|c| c.last_wall_ms).unwrap_or(0);
                let pres_cnt = preserved.hlc_clock.as_ref().map(|c| c.last_counter).unwrap_or(0);
                let rest_wall = restored_clock.as_ref().map(|c| c.last_wall_ms).unwrap_or(0);
                let rest_cnt = restored_clock.as_ref().map(|c| c.last_counter).unwrap_or(0);

                let new_clock = HlcClock {
                    device_id: active_device.unwrap_or_default(),
                    last_wall_ms: wall_now.max(pres_wall).max(rest_wall),
                    last_counter: pres_cnt.max(rest_cnt).saturating_add(1),
                };
                if let Ok(raw) = serde_json::to_string(&new_clock) {
                    let _ = conn.execute(
                        "INSERT INTO kv_settings(key, value) VALUES (?1, ?2)
                         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        params![KV_HLC_CLOCK, raw],
                    );
                }

                for key in KV_RESET_JSON_KEYS {
                    let _ = conn.execute(
                        "INSERT INTO kv_settings(key, value) VALUES (?1, '{}')
                         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        params![key],
                    );
                }
                let _ = conn.execute(
                    "INSERT INTO kv_settings(key, value) VALUES (?1, '0')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![KV_HAS_MOBILE_PEERS],
                );
            }
        }
    }

    if books_db_path.is_file() {
        if let Ok(conn) = Connection::open(books_db_path) {
            if table_exists(&conn, "book_kv") {
                let candidate_val = preserved.webdav_config.clone().or_else(|| {
                    conn.query_row(
                        "SELECT value FROM book_kv WHERE key = ?1",
                        params![BOOK_KV_WEBDAV_CONFIG],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                });
                if let Some(val) = candidate_val {
                    let patched_json = match serde_json::from_value::<WebDavConfig>(val.clone()) {
                        Ok(mut cfg) => {
                            paused_cloud_sync = cfg.enabled;
                            cfg.auto_sync = false;
                            cfg.last_index_etag.clear();
                            serde_json::to_string(&cfg).ok()
                        }
                        Err(_) => {
                            let mut obj = val;
                            if let Some(map) = obj.as_object_mut() {
                                paused_cloud_sync = map
                                    .get("enabled")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                                map.insert("autoSync".to_string(), json!(false));
                                map.insert("lastIndexEtag".to_string(), json!(""));
                            }
                            serde_json::to_string(&obj).ok()
                        }
                    };
                    if let Some(raw) = patched_json {
                        let _ = conn.execute(
                            "INSERT INTO book_kv(key, value) VALUES (?1, ?2)
                             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                            params![BOOK_KV_WEBDAV_CONFIG, raw],
                        );
                    }
                }
                let _ = conn.execute(
                    "INSERT INTO book_kv(key, value) VALUES (?1, '{}')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![BOOK_KV_WEBDAV_SYNC_MARKS],
                );
            }
        }
    }

    paused_cloud_sync
}

fn apply_verified_staging(
    staging_dir: &Path,
    data_dir: &Path,
    media_dir: &Path,
    preserved: &PreservedSyncIdentity,
) -> Result<bool> {
    let rss_dst = data_dir.join("sip-rss.db");
    let books_dst = data_dir.join("sip-books.db");
    let subcast_dst = media_dir.join("subcast.db");

    for (entry_name, dst) in [
        (DB_RSS_ENTRY, &rss_dst),
        (DB_BOOKS_ENTRY, &books_dst),
        (DB_SUBCAST_ENTRY, &subcast_dst),
    ] {
        let staged = staging_dir.join(entry_name);
        if staged.is_file() {
            remove_wal_sidecars(dst);
            replace_file_atomic(&staged, dst)?;
        }
    }

    restore_assistant_files_from_staging(staging_dir, data_dir)?;
    let paused_cloud_sync = apply_sync_v2_safety_patch(&rss_dst, &books_dst, preserved);
    Ok(paused_cloud_sync)
}

fn format_notice_message(
    ok: bool,
    detail: &str,
    paused_cloud_sync: bool,
    auto_recovered: bool,
) -> String {
    if !ok {
        return "备份校验失败，未改动现有数据。".to_string();
    }
    let prefix = if auto_recovered {
        format!("检测到数据库异常，已自动恢复到「{detail}」。")
    } else {
        format!("已恢复到「{detail}」。")
    };
    if paused_cloud_sync {
        format!("{prefix}为防止云端数据立刻覆盖回来，已临时暂停自动同步，核对无误后再重新开启。")
    } else {
        prefix
    }
}

pub fn prepare_restore(state: &SipState, backup_id: &str) -> Result<Value> {
    let _guard = BackupLockGuard::try_acquire().ok_or_else(|| anyhow!("正在执行备份或恢复，请稍候"))?;
    let id = backup_id.trim();
    if id.is_empty() {
        return Err(anyhow!("缺少备份编号"));
    }
    let bdir = backups_dir(&state.data_dir);
    let list = list_meta_and_sizes(&bdir);
    let (meta, _, zip_path) = list
        .into_iter()
        .find(|(m, _, _)| m.id == id || m.file_name == id)
        .ok_or_else(|| anyhow!("未找到指定备份：{id}"))?;

    // Validate target archive before creating pre-restore safety snapshot or queuing restore.
    let verify_dir = tempfile::Builder::new()
        .prefix("sip-verify-")
        .tempdir_in(&bdir)?;
    let _verified_meta = extract_and_verify_backup(&zip_path, verify_dir.path())?;
    drop(verify_dir);

    // Best-effort pre_restore backup so recovery itself can be undone.
    if let Err(err) = create_state_backup(state, "pre_restore", "恢复前自动保存", true, false) {
        eprintln!("sip backup: pre_restore snapshot failed (continuing): {err:#}");
    }

    let preserved = read_preserved_sync_identity(state);
    let pending = PendingRestore {
        backup_id: meta.id.clone(),
        file_name: meta.file_name.clone(),
        backup_created_at: meta.created_at,
        backup_reason: meta.reason.clone(),
        backup_detail: meta.detail.clone(),
        requested_at: now_ms(),
        preserved,
    };
    let pending_path = bdir.join(PENDING_RESTORE_FILE);
    atomic_write_bytes(&pending_path, &serde_json::to_vec_pretty(&pending)?)?;

    Ok(json!({
        "ok": true,
        "backupId": meta.id,
        "status": get_status(state),
    }))
}

/// Runs BEFORE opening any SQLite database in `SipState::global()`.
pub fn apply_pending_restore_if_any(data_dir: &Path, media_dir: &Path) -> Result<()> {
    let bdir = backups_dir(data_dir);
    let pending_path = bdir.join(PENDING_RESTORE_FILE);
    if !pending_path.is_file() {
        return Ok(());
    }
    let raw = fs::read_to_string(&pending_path)?;
    let pending: PendingRestore = match serde_json::from_str(&raw) {
        Ok(p) => p,
        Err(err) => {
            let _ = fs::remove_file(&pending_path);
            let notice = BackupRestoreNotice {
                ok: false,
                restored_at: now_ms(),
                backup_id: String::new(),
                backup_created_at: 0,
                backup_reason: String::new(),
                backup_detail: String::new(),
                paused_cloud_sync: false,
                auto_recovered_from_corruption: false,
                message: format!("待恢复记录已损坏，未改动现有数据：{err}"),
            };
            let _ = atomic_write_bytes(
                &bdir.join(LAST_RESTORE_NOTICE_FILE),
                &serde_json::to_vec_pretty(&notice).unwrap_or_default(),
            );
            return Ok(());
        }
    };

    let zip_path = bdir.join(&pending.file_name);
    let staging = tempfile::Builder::new()
        .prefix("sip-restore-staging-")
        .tempdir_in(&bdir)?;

    let res = extract_and_verify_backup(&zip_path, staging.path())
        .and_then(|_| apply_verified_staging(staging.path(), data_dir, media_dir, &pending.preserved));

    let _ = fs::remove_file(&pending_path);
    match res {
        Ok(paused_cloud_sync) => {
            let label = if pending.backup_detail.trim().is_empty() {
                reason_label(&pending.backup_reason).to_string()
            } else {
                pending.backup_detail.clone()
            };
            let notice = BackupRestoreNotice {
                ok: true,
                restored_at: now_ms(),
                backup_id: pending.backup_id,
                backup_created_at: pending.backup_created_at,
                backup_reason: pending.backup_reason,
                backup_detail: pending.backup_detail,
                paused_cloud_sync,
                auto_recovered_from_corruption: false,
                message: format_notice_message(true, &label, paused_cloud_sync, false),
            };
            let _ = atomic_write_bytes(
                &bdir.join(LAST_RESTORE_NOTICE_FILE),
                &serde_json::to_vec_pretty(&notice).unwrap_or_default(),
            );
            Ok(())
        }
        Err(err) => {
            eprintln!("sip backup: pending restore failed: {err:#}");
            let notice = BackupRestoreNotice {
                ok: false,
                restored_at: now_ms(),
                backup_id: pending.backup_id,
                backup_created_at: pending.backup_created_at,
                backup_reason: pending.backup_reason,
                backup_detail: pending.backup_detail,
                paused_cloud_sync: false,
                auto_recovered_from_corruption: false,
                message: format_notice_message(false, "", false, false),
            };
            let _ = atomic_write_bytes(
                &bdir.join(LAST_RESTORE_NOTICE_FILE),
                &serde_json::to_vec_pretty(&notice).unwrap_or_default(),
            );
            Ok(())
        }
    }
}

fn reason_label(reason: &str) -> &'static str {
    match reason {
        "daily" => "自动备份",
        "pre_upgrade" => "升级前备份",
        "pre_sync" => "同步前备份",
        "manual" => "手动备份",
        "pre_restore" => "恢复前备份",
        _ => "历史备份",
    }
}

fn move_db_and_sidecars(src: &Path, dst_dir: &Path) {
    let Some(name) = src.file_name().and_then(|s| s.to_str()) else {
        return;
    };
    let raw = src.as_os_str().to_string_lossy();
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let p = PathBuf::from(format!("{raw}{suffix}"));
        if p.is_file() {
            let target = dst_dir.join(format!("{name}{suffix}"));
            let _ = fs::rename(&p, &target).or_else(|_| {
                fs::copy(&p, &target).and_then(|_| fs::remove_file(&p))
            });
        }
    }
}

/// Quarantines existing DB files into `backups/corrupted/<ts>/` and attempts to restore the newest valid snapshot.
pub fn quarantine_and_recover_corrupted_dbs(
    data_dir: &Path,
    media_dir: &Path,
    error_detail: &str,
) -> Result<bool> {
    let bdir = backups_dir(data_dir);
    let dt = Local::now();
    let quarantine_dir = bdir
        .join(CORRUPTED_DIR_NAME)
        .join(dt.format("%Y%m%d-%H%M%S").to_string());
    fs::create_dir_all(&quarantine_dir)?;

    let rss_path = data_dir.join("sip-rss.db");
    let books_path = data_dir.join("sip-books.db");
    let subcast_path = media_dir.join("subcast.db");

    // Capture readable sync identity if possible before moving files out.
    let preserved = PreservedSyncIdentity {
        webdav_config: Connection::open_with_flags(&books_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()
            .and_then(|c| {
                c.query_row(
                    "SELECT value FROM book_kv WHERE key = ?1",
                    params![BOOK_KV_WEBDAV_CONFIG],
                    |r| r.get::<_, String>(0),
                )
                .ok()
            })
            .and_then(|s| serde_json::from_str::<Value>(&s).ok()),
        device_id: Connection::open_with_flags(&rss_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()
            .and_then(|c| {
                c.query_row(
                    "SELECT value FROM kv_settings WHERE key = ?1",
                    params![KV_DEVICE_ID],
                    |r| r.get::<_, String>(0),
                )
                .ok()
            })
            .filter(|s| is_valid_device_id(s)),
        hlc_clock: Connection::open_with_flags(&rss_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()
            .and_then(|c| {
                c.query_row(
                    "SELECT value FROM kv_settings WHERE key = ?1",
                    params![KV_HLC_CLOCK],
                    |r| r.get::<_, String>(0),
                )
                .ok()
            })
            .and_then(|s| serde_json::from_str::<HlcClock>(&s).ok()),
    };

    let _ = atomic_write_bytes(
        &quarantine_dir.join("error.txt"),
        error_detail.as_bytes(),
    );
    move_db_and_sidecars(&rss_path, &quarantine_dir);
    move_db_and_sidecars(&books_path, &quarantine_dir);
    move_db_and_sidecars(&subcast_path, &quarantine_dir);

    let candidates = list_meta_and_sizes(&bdir);
    for (meta, _, zip_path) in candidates {
        let staging = match tempfile::Builder::new()
            .prefix("sip-autorecover-")
            .tempdir_in(&bdir)
        {
            Ok(d) => d,
            Err(_) => continue,
        };
        if let Ok(verified) = extract_and_verify_backup(&zip_path, staging.path()) {
            if let Ok(paused_cloud_sync) =
                apply_verified_staging(staging.path(), data_dir, media_dir, &preserved)
            {
                let label = if verified.detail.trim().is_empty() {
                    reason_label(&verified.reason).to_string()
                } else {
                    verified.detail.clone()
                };
                let notice = BackupRestoreNotice {
                    ok: true,
                    restored_at: now_ms(),
                    backup_id: meta.id,
                    backup_created_at: meta.created_at,
                    backup_reason: meta.reason,
                    backup_detail: meta.detail,
                    paused_cloud_sync,
                    auto_recovered_from_corruption: true,
                    message: format_notice_message(true, &label, paused_cloud_sync, true),
                };
                let _ = atomic_write_bytes(
                    &bdir.join(LAST_RESTORE_NOTICE_FILE),
                    &serde_json::to_vec_pretty(&notice).unwrap_or_default(),
                );
                return Ok(true);
            }
        }
    }

    Ok(false)
}

#[cfg(target_os = "macos")]
fn find_macos_app_bundle(exe: &Path) -> Option<PathBuf> {
    exe.ancestors()
        .find(|p| p.extension().and_then(|s| s.to_str()) == Some("app"))
        .map(Path::to_path_buf)
}

pub fn relaunch_app() -> Value {
    if cfg!(test) {
        return json!({ "relaunched": false });
    }
    let Ok(exe) = std::env::current_exe() else {
        return json!({ "relaunched": false });
    };

    #[cfg(target_os = "macos")]
    let spawn_res = {
        if let Some(app_bundle) = find_macos_app_bundle(&exe) {
            crate::desktop_process::command("sh")
                .args(["-c", r#"sleep 0.6; open -n "$1""#, "_"])
                .arg(app_bundle)
                .spawn()
        } else {
            crate::desktop_process::command("sh")
                .args(["-c", r#"sleep 0.6; exec "$1""#, "_"])
                .arg(exe)
                .spawn()
        }
    };

    #[cfg(target_os = "windows")]
    let spawn_res = {
        let exe_str = exe.to_string_lossy().to_string();
        let cmdline = format!(r#"timeout /t 1 /nobreak >nul & start "" "{}""#, exe_str);
        crate::desktop_process::command("cmd")
            .args(["/C", &cmdline])
            .spawn()
    };

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let spawn_res = {
        crate::desktop_process::command("sh")
            .args(["-c", r#"sleep 0.6; exec "$1""#, "_"])
            .arg(exe)
            .spawn()
    };

    if spawn_res.is_ok() {
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(250));
            std::process::exit(0);
        });
        json!({ "relaunched": true })
    } else {
        json!({ "relaunched": false })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::book_db::BookDb;
    use crate::rss_db::{PersonalFeed, RssDb};
    use crate::test_state::make_test_state;

    fn seed_sample_state(state: &SipState, feed_count: usize, highlight_count: usize) {
        {
            let rss = state.rss_db.lock();
            for i in 0..feed_count {
                let feed = PersonalFeed {
                    id: format!("feed:{i}"),
                    title: format!("Feed {i}"),
                    url: format!("https://example.com/feed-{i}.xml"),
                    group_name: "默认".to_string(),
                    site_url: None,
                    updated_at: 1000 + i as i64,
                    last_error: None,
                    feed_kind: "rss".to_string(),
                    platform: String::new(),
                    handle: String::new(),
                    avatar_url: None,
                    created_at: 1000 + i as i64,
                    unread_count: 0,
                    article_count: 0,
                    latest_published_ts: 0,
                };
                rss.upsert_personal_feed(&feed).unwrap();
            }
            for i in 0..highlight_count {
                rss.conn()
                    .execute(
                        "INSERT OR REPLACE INTO highlights(
                            id, source_kind, source_id, source_title, quote_orig, created_at
                         ) VALUES (?1, 'article', ?2, ?3, ?4, ?5)",
                        params![
                            format!("hl:{i}"),
                            format!("art:{i}"),
                            format!("Article {i}"),
                            format!("Quote text {i}"),
                            2000 + i as i64
                        ],
                    )
                    .unwrap();
            }
        }
        {
            let books = state.book_db.lock();
            for i in 0..3 {
                books
                    .conn()
                    .execute(
                        "INSERT OR REPLACE INTO books(id, file_path, file_name, format, title)
                         VALUES (?1, ?2, ?3, 'epub', ?4)",
                        params![
                            format!("book:{i}"),
                            format!("/tmp/b{i}.epub"),
                            format!("b{i}.epub"),
                            format!("Book {i}")
                        ],
                    )
                    .unwrap();
            }
        }
        {
            let conn = state.subcast.db.lock();
            conn.execute(
                "INSERT OR REPLACE INTO shows(id, kind, feed_url, title) VALUES (?1, 'podcast', ?2, ?3)",
                params!["show:1", "https://pod.example.com/rss.xml", "Podcast 1"],
            )
            .unwrap();
            let words_json = json!({
                "v": 1,
                "words": {
                    "serendipity": { "word": "serendipity" },
                    "ephemeral": { "word": "ephemeral" }
                }
            })
            .to_string();
            conn.execute(
                "INSERT OR REPLACE INTO blobs(episode_id, kind, data)
                 VALUES ('learn', 'words', ?1)",
                params![words_json],
            )
            .unwrap();
        }
        let assistant_dir = state.data_dir.join("assistant");
        fs::create_dir_all(assistant_dir.join("avatars")).unwrap();
        fs::write(assistant_dir.join("USER.md"), "# User\nTest profile").unwrap();
        fs::write(assistant_dir.join("avatars/me.png"), b"png-bytes").unwrap();
        fs::write(state.data_dir.join("keys.local.json"), r#"{"openai":"sk-secret"}"#).unwrap();
    }

    fn write_synthetic_zip(backup_dir: &Path, reason: &str, created_at: i64, suffix: &str) {
        fs::create_dir_all(backup_dir).unwrap();
        let file_name = format!("{suffix}_{reason}.zip");
        let meta = BackupMeta {
            schema_version: BACKUP_SCHEMA_VERSION,
            id: format!("{suffix}_{reason}"),
            file_name: file_name.clone(),
            created_at,
            app_version: "0.5.10".to_string(),
            reason: reason.to_string(),
            detail: String::new(),
            counts: BackupCounts::default(),
            content_fingerprint: suffix.to_string(),
            db_sha256: BTreeMap::new(),
        };
        let path = backup_dir.join(file_name);
        let file = File::create(path).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        zip.start_file("meta.json", opts).unwrap();
        zip.write_all(&serde_json::to_vec(&meta).unwrap()).unwrap();
        zip.finish().unwrap();
    }

    #[test]
    fn backup_creates_valid_zip_with_vacuum_and_counts() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let state = make_test_state(dir.path());
        let baseline_books = state
            .book_db
            .lock()
            .conn()
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get::<_, i64>(0))?
            as usize;
        seed_sample_state(&state, 6, 5);

        // Insert a polluted media mirror into personal_feeds; it should not be double-counted.
        state.rss_db.lock().conn().execute(
            "INSERT INTO personal_feeds(id, title, url, feed_kind)
             VALUES ('rss:mirror', 'Mirror', 'https://pod.example.com/rss.xml', 'podcast')",
            [],
        )?;

        let out = create_manual_backup(&state)?;
        let file_name = out["backup"]["fileName"].as_str().unwrap().to_string();
        let zip_path = backups_dir(dir.path()).join(&file_name);
        assert!(zip_path.is_file());

        let mut archive = ZipArchive::new(File::open(&zip_path)?)?;
        let names: HashSet<String> = (0..archive.len())
            .filter_map(|i| archive.by_index(i).ok().map(|e| e.name().to_string()))
            .collect();
        assert!(names.contains("meta.json"));
        assert!(names.contains(DB_RSS_ENTRY));
        assert!(names.contains(DB_BOOKS_ENTRY));
        assert!(names.contains(DB_SUBCAST_ENTRY));
        assert!(names.contains("assistant/USER.md"));
        assert!(!names.contains("keys.local.json"));
        assert!(!names.iter().any(|n| n.contains("avatars/")));

        let counts: BackupCounts = serde_json::from_value(out["backup"]["counts"].clone())?;
        // 6 rss feeds + 1 podcast show = 7 (polluted mirror excluded)
        assert_eq!(counts.subscriptions, 7);
        assert_eq!(counts.highlights, 5);
        assert_eq!(counts.books, baseline_books + 3);
        assert_eq!(counts.vocab, 2);

        let verify_dir = tempfile::tempdir()?;
        let meta = extract_and_verify_backup(&zip_path, verify_dir.path())?;
        assert_eq!(meta.db_sha256.len(), 3);
        Ok(())
    }

    #[test]
    fn daily_backup_skips_when_recent_or_unchanged() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let state = make_test_state(dir.path());
        seed_sample_state(&state, 5, 5);

        let first = maybe_run_daily_backup(&state)?;
        assert_eq!(first["created"], true);

        let second = maybe_run_daily_backup(&state)?;
        assert_eq!(second["created"], false);
        assert_eq!(second["skippedReason"], "recent");

        // Age the first backup past 24 hours by rewriting its meta.json in place.
        let bdir = backups_dir(dir.path());
        let list = list_meta_and_sizes(&bdir);
        let (mut meta, _, zip_path) = list.into_iter().next().unwrap();
        let old_ts = now_ms() - DAILY_INTERVAL_MS - 60_000;
        meta.created_at = old_ts;
        let tmp = tempfile::tempdir()?;
        extract_and_verify_backup(&zip_path, tmp.path())?;
        fs::write(tmp.path().join("meta.json"), serde_json::to_vec_pretty(&meta)?)?;
        let new_zip = File::create(&zip_path)?;
        let mut zw = ZipWriter::new(new_zip);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for name in ["meta.json", DB_RSS_ENTRY, DB_BOOKS_ENTRY, DB_SUBCAST_ENTRY, "assistant/USER.md"] {
            let p = tmp.path().join(name);
            if p.is_file() {
                write_zip_file_entry(&mut zw, name, &p, opts)?;
            }
        }
        zw.finish()?;

        let third = maybe_run_daily_backup(&state)?;
        assert_eq!(third["created"], false);
        assert_eq!(third["skippedReason"], "unchanged");
        Ok(())
    }

    #[test]
    fn anomaly_guard_blocks_sudden_zero_drop() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let state = make_test_state(dir.path());
        seed_sample_state(&state, 6, 6);

        let _ = create_manual_backup(&state)?;
        let before_count = get_status(&state).count;
        assert_eq!(before_count, 1);

        // Wipe subscriptions to simulate corruption/sync wipeout.
        state.rss_db.lock().conn().execute("DELETE FROM personal_feeds", [])?;
        state.subcast.db.lock().execute("DELETE FROM shows", [])?;

        let pre_sync = ensure_pre_sync_backup(&state, "同步前")?;
        assert!(pre_sync.is_none());

        // Bypass 10-min debounce by checking create_backup_inner directly with reason="daily".
        let rss_guard = state.rss_db.lock();
        let books_guard = state.book_db.lock();
        let sub_guard = state.subcast.db.lock();
        let outcome = create_backup_inner(
            &state.data_dir,
            Some(rss_guard.conn()),
            Some(books_guard.conn()),
            Some(&sub_guard),
            None,
            None,
            None,
            "daily",
            "自动备份",
            false,
            false,
        )?;
        match outcome {
            CreateOutcome::Skipped { reason, warning } => {
                assert_eq!(reason, "anomaly_drop");
                assert!(warning.is_some());
            }
            CreateOutcome::Created(_) => panic!("expected anomaly_drop skip"),
        }
        drop((rss_guard, books_guard, sub_guard));
        assert_eq!(get_status(&state).count, 1);
        assert!(get_status(&state).anomaly_warning.is_some());
        Ok(())
    }

    #[test]
    fn prune_keeps_max_10_and_protects_pre_upgrade_and_pre_restore() {
        let dir = tempfile::tempdir().unwrap();
        let bdir = dir.path();
        let base = now_ms();
        let day = 24 * 60 * 60 * 1000i64;

        // 4 pre_upgrade (newest 3 must be protected)
        for i in 0..4 {
            write_synthetic_zip(bdir, "pre_upgrade", base - (20 + i) * day, &format!("u{i}"));
        }
        // 2 pre_restore (newest 1 must be protected)
        for i in 0..2 {
            write_synthetic_zip(bdir, "pre_restore", base - (30 + i) * day, &format!("r{i}"));
        }
        // 10 daily snapshots across recent days
        for i in 0..10 {
            write_synthetic_zip(bdir, "daily", base - i * day, &format!("d{i}"));
        }

        prune_backups(bdir);
        let kept = list_meta_and_sizes(bdir);
        assert_eq!(kept.len(), MAX_BACKUPS);

        let kept_ids: HashSet<String> = kept.iter().map(|(m, _, _)| m.id.clone()).collect();
        for protected in ["u0_pre_upgrade", "u1_pre_upgrade", "u2_pre_upgrade", "r0_pre_restore"] {
            assert!(kept_ids.contains(protected), "missing protected backup {protected}");
        }
    }

    #[test]
    fn pending_restore_preserves_keys_and_sync_v2_state_and_pauses_autosync() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let state = make_test_state(dir.path());
        seed_sample_state(&state, 5, 5);

        let initial_device = "0123456789abcdef0123456789abcdef";
        {
            let rss = state.rss_db.lock();
            rss.set_kv(KV_DEVICE_ID, initial_device)?;
            let old_clock = HlcClock {
                device_id: initial_device.to_string(),
                last_wall_ms: 1_700_000_000_000,
                last_counter: 5,
            };
            rss.set_kv(KV_HLC_CLOCK, &serde_json::to_string(&old_clock)?)?;
            rss.set_kv("sync_v2_peer_marks", r#"{"peer":"old"}"#)?;
        }

        let created = create_manual_backup(&state)?;
        let backup_id = created["backup"]["id"].as_str().unwrap().to_string();

        // Mutate state after backup: change highlights, rotate API key, advance HLC, enable WebDAV auto_sync.
        let newer_device = "fedcba9876543210fedcba9876543210";
        let newer_wall = now_ms() as u64 + 60_000;
        {
            let rss = state.rss_db.lock();
            rss.conn().execute("DELETE FROM highlights", [])?;
            rss.set_kv(KV_DEVICE_ID, newer_device)?;
            let new_clock = HlcClock {
                device_id: newer_device.to_string(),
                last_wall_ms: newer_wall,
                last_counter: 12,
            };
            rss.set_kv(KV_HLC_CLOCK, &serde_json::to_string(&new_clock)?)?;
            rss.set_kv("sync_v2_peer_marks", r#"{"peer":"newer"}"#)?;
            rss.set_kv("sync_v2_own_hashes", r#"{"h":"abc"}"#)?;
            rss.set_kv("app_sync_marks_v1", r#"{"m":"1"}"#)?;
        }
        {
            let books = state.book_db.lock();
            let mut cfg = WebDavConfig::default();
            cfg.enabled = true;
            cfg.auto_sync = true;
            cfg.url = "https://dav.example.com/".to_string();
            cfg.last_index_etag = "etag-123".to_string();
            crate::book_webdav::save_config(&books, &cfg)?;
        }
        fs::write(dir.path().join("keys.local.json"), r#"{"openai":"sk-updated"}"#)?;
        fs::write(dir.path().join("assistant/USER.md"), "# User\nMutated profile")?;

        let _ = prepare_restore(&state, &backup_id)?;
        let status_before = get_status(&state);
        assert!(status_before.pending_restore);
        assert!(status_before.backups.iter().any(|b| b.reason == "pre_restore"));

        // Drop live DB handles via separate dir copy? Close connections by dropping state!
        let media_dir = state.subcast.data.clone();
        drop(state);

        apply_pending_restore_if_any(dir.path(), &media_dir)?;

        // Reopen and verify everything.
        let rss = RssDb::open(&dir.path().join("sip-rss.db"))?;
        assert_eq!(rss.conn().query_row("SELECT COUNT(*) FROM highlights", [], |r| r.get::<_, i64>(0))?, 5);
        assert_eq!(rss.get_kv(KV_DEVICE_ID).as_deref(), Some(newer_device));
        let patched_clock: HlcClock = serde_json::from_str(&rss.get_kv(KV_HLC_CLOCK).unwrap())?;
        assert!(patched_clock.last_wall_ms >= newer_wall);
        assert!(patched_clock.last_counter > 12);
        assert_eq!(rss.get_kv("sync_v2_peer_marks").as_deref(), Some("{}"));
        assert_eq!(rss.get_kv("sync_v2_own_hashes").as_deref(), Some("{}"));
        assert_eq!(rss.get_kv("app_sync_marks_v1").as_deref(), Some("{}"));
        assert_eq!(rss.get_kv(KV_HAS_MOBILE_PEERS).as_deref(), Some("0"));

        let books = BookDb::open(&dir.path().join("sip-books.db"), dir.path())?;
        let patched_cfg = crate::book_webdav::load_config(&books);
        assert!(patched_cfg.enabled);
        assert!(!patched_cfg.auto_sync);
        assert!(patched_cfg.last_index_etag.is_empty());
        assert_eq!(books.get_kv(BOOK_KV_WEBDAV_SYNC_MARKS).as_deref(), Some("{}"));

        assert_eq!(
            fs::read_to_string(dir.path().join("keys.local.json"))?,
            r#"{"openai":"sk-updated"}"#
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("assistant/USER.md"))?,
            "# User\nTest profile"
        );

        let notice = read_notice(dir.path()).expect("expected restore notice");
        assert!(notice.ok);
        assert!(notice.paused_cloud_sync);
        assert!(!notice.auto_recovered_from_corruption);
        Ok(())
    }

    #[test]
    fn pre_upgrade_backup_runs_before_db_open_and_corrupt_db_quarantines_and_recovers() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let state = make_test_state(dir.path());
        seed_sample_state(&state, 5, 5);
        let media_dir = state.subcast.data.clone();
        drop(state);

        record_app_version(dir.path(), "0.5.9");
        let pre = maybe_run_pre_upgrade_backup(dir.path(), &media_dir, "0.5.10")?;
        assert!(pre.is_some());
        assert_eq!(pre.unwrap().reason, "pre_upgrade");

        // Corrupt sip-rss.db on disk.
        let rss_path = dir.path().join("sip-rss.db");
        remove_wal_sidecars(&rss_path);
        fs::write(&rss_path, b"not a valid sqlite database garbage")?;

        let recovered = quarantine_and_recover_corrupted_dbs(dir.path(), &media_dir, "simulated corruption")?;
        assert!(recovered);

        let corrupted_root = backups_dir(dir.path()).join(CORRUPTED_DIR_NAME);
        assert!(corrupted_root.is_dir());

        let rss = RssDb::open(&rss_path)?;
        assert_eq!(rss.conn().query_row("SELECT COUNT(*) FROM highlights", [], |r| r.get::<_, i64>(0))?, 5);
        let notice = read_notice(dir.path()).expect("expected auto recovery notice");
        assert!(notice.ok);
        assert!(notice.auto_recovered_from_corruption);
        Ok(())
    }
}
