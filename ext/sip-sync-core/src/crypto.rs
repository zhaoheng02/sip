//! [INPUT]: KeyBundlePayload and user-supplied passphrase (>= 12 chars).
//! [OUTPUT]: age scrypt-encrypted key bundle bytes and decryption/validation helpers.
//! [POS]: Shared zero-plaintext API key migration vault compatible between desktop and mobile.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::schema::KeyBundlePayload;
use age::secrecy::SecretString;
use anyhow::{anyhow, ensure, Result};
use std::collections::BTreeSet;
use zeroize::Zeroizing;

pub const KEY_BUNDLE_FORMAT: &str = "sip-keys-v2";
pub const LEGACY_KEY_BUNDLE_FORMAT: &str = "sip-keys-v1";
pub const MAX_KEY_BUNDLE_BYTES: usize = 512 * 1024;
pub const SCRYPT_WORK_FACTOR: u8 = 17;

/// Accounts allowed to travel inside passphrase-encrypted key bundles.
/// Strictly excludes sync credentials, CLI session tokens, and OAuth tokens.
pub fn is_syncable_key_account(account: &str) -> bool {
    let a = account.trim();
    if a.is_empty() || a.len() > 128 || a.chars().any(char::is_control) {
        return false;
    }
    if a.starts_with("sync.")
        || a.starts_with("cloud.")
        || a.starts_with("oauth.")
        || a.starts_with("webdav")
        || a.starts_with("chatgpt")
        || a.starts_with("social_")
        || a.starts_with("lab_")
        || a.starts_with("weread")
        || a == "opencode-session"
        || a == "webdav_password"
        || a.ends_with(".oauth")
        || a.ends_with("_cookie")
        || a.contains("cookie")
    {
        return false;
    }
    true
}

pub fn validate_key_bundle(bundle: &KeyBundlePayload) -> Result<()> {
    ensure!(
        bundle.format == KEY_BUNDLE_FORMAT || bundle.format == LEGACY_KEY_BUNDLE_FORMAT,
        "不支持的密钥备份格式"
    );
    ensure!(!bundle.entries.is_empty(), "没有可迁移的密钥");
    ensure!(bundle.entries.len() <= 64, "密钥条目过多");
    let mut seen = BTreeSet::new();
    for entry in &bundle.entries {
        ensure!(
            is_syncable_key_account(&entry.account),
            "备份包含不允许迁移的凭据项：{}",
            entry.account
        );
        ensure!(
            seen.insert(&entry.account),
            "备份包含重复的凭据项：{}",
            entry.account
        );
        ensure!(
            !entry.value.trim().is_empty()
                && entry.value.trim() == entry.value
                && entry.value.len() <= 4096
                && !entry.value.chars().any(char::is_control),
            "备份包含格式无效的密钥"
        );
    }
    Ok(())
}

fn check_passphrase(pass: &str) -> Result<SecretString> {
    ensure!(
        pass.trim().chars().count() >= 12
            && pass.len() <= 512
            && !pass.chars().any(char::is_control),
        "请使用至少 12 个字符的独立口令"
    );
    Ok(SecretString::from(pass.to_owned()))
}

pub fn generate_bundle_id(now_ms: u64) -> Result<String> {
    let mut nonce = [0u8; 10];
    getrandom::getrandom(&mut nonce).map_err(|_| anyhow!("无法生成备份编号"))?;
    let mut hex_nonce = String::with_capacity(20);
    for b in nonce {
        hex_nonce.push_str(&format!("{b:02x}"));
    }
    let id = format!("{now_ms:012x}{hex_nonce}");
    ensure!(id.len() == 32, "本机时间无效");
    Ok(id)
}

pub fn seal_key_bundle(bundle: &KeyBundlePayload, passphrase: &str) -> Result<Vec<u8>> {
    validate_key_bundle(bundle)?;
    let plain = Zeroizing::new(serde_json::to_vec(bundle)?);
    let mut recipient = age::scrypt::Recipient::new(check_passphrase(passphrase)?);
    recipient.set_work_factor(SCRYPT_WORK_FACTOR);
    age::encrypt(&recipient, &plain).map_err(|_| anyhow!("未能加密密钥，本次没有上传"))
}

pub fn unseal_key_bundle(bytes: &[u8], passphrase: &str) -> Result<KeyBundlePayload> {
    ensure!(bytes.len() <= MAX_KEY_BUNDLE_BYTES, "密钥备份过大");
    let mut identity = age::scrypt::Identity::new(check_passphrase(passphrase)?);
    identity.set_max_work_factor(SCRYPT_WORK_FACTOR);
    let plain = Zeroizing::new(
        age::decrypt(&identity, bytes).map_err(|_| anyhow!("口令不正确或备份已损坏"))?,
    );
    let bundle: KeyBundlePayload =
        serde_json::from_slice(&plain).map_err(|_| anyhow!("不支持此密钥备份格式"))?;
    validate_key_bundle(&bundle)?;
    Ok(bundle)
}
