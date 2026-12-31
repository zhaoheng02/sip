//! [INPUT]: 本次检查的随机编号、时间和合成阅读进度。
//! [OUTPUT]: 校验往返文件，使用正式阅读合并规则推进进度。
//! [POS]: 仅供两端主动验证，不进入书库和设备清单。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::{merge_reading_state, Hlc, ReadingStateDomain, SyncedArticleState};

pub fn valid(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
pub fn filename(id: &str, reply: bool) -> Option<String> {
    valid(id).then(|| {
        format!(
            "_sip/sip-{}-{id}.json",
            if reply { "reply" } else { "check" }
        )
    })
}
pub fn sample(id: &str, time: u64, reply: bool) -> ReadingStateDomain {
    let stamp = Hlc::new(
        time,
        u32::from(reply),
        if reply { "mobile" } else { "desktop" },
    );
    let mut state = ReadingStateDomain {
        version: 2,
        updated_hlc: stamp.clone(),
        ..Default::default()
    };
    state.articles.insert(
        id.into(),
        SyncedArticleState {
            key: id.into(),
            progress_fraction: if reply { 0.75 } else { 0.25 },
            progress_hlc: stamp,
            ..Default::default()
        },
    );
    state
}
pub fn advance(id: &str, input: &[u8], now: u64) -> Option<Vec<u8>> {
    if !valid(id) || input.len() > 4096 {
        return None;
    }
    let state: ReadingStateDomain = serde_json::from_slice(input).ok()?;
    let time = state.updated_hlc.wall_ms;
    if now.abs_diff(time) > 900_000 || state != sample(id, time, false) {
        return None;
    }
    let local = merge_reading_state(&ReadingStateDomain::default(), &state);
    let result = merge_reading_state(&local, &sample(id, time, true));
    serde_json::to_vec(&result).ok()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip_rejects_other_rooms_stale_and_duplicate_responses() {
        let id = "0123456789abcdef0123456789abcdef";
        let value = sample(id, 100, false);
        let bytes = serde_json::to_vec(&value).unwrap();
        assert!(filename("../oops", false).is_none());
        assert!(advance(id, &bytes, 990001).is_none());
        assert!(advance(&"f".repeat(32), &bytes, 101).is_none());
        let reply = advance(id, &bytes, 101).unwrap();
        assert!(advance(id, &reply, 101).is_none());
        let received = serde_json::from_slice(&reply).unwrap();
        assert_eq!(
            merge_reading_state(&value, &received),
            sample(id, 100, true)
        );
    }
}

pub fn new_id() -> anyhow::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(|_| anyhow::anyhow!("无法生成检查编号"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
