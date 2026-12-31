/**
 * [INPUT]: SipEngine 的桌面请求和 macos_safari.m 的状态码。
 * [OUTPUT]: 返回本机扩展状态。只有 preferences 操作打开 Safari 设置。
 * [POS]: 不接入 CLI、MCP 或 HTTP 路由。未内置的宿主报告 missing。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use anyhow::{bail, Result};

#[cfg(all(target_os = "macos", not(test)))]
fn query(open: bool) -> i32 {
    unsafe extern "C" {
        fn sip_safari_extension(open: i32) -> i32;
    }
    // SipEngine 在阻塞线程调用。跨语言边界只传递整数。
    unsafe { sip_safari_extension(i32::from(open)) }
}

#[cfg(any(not(target_os = "macos"), test))]
fn query(_: bool) -> i32 {
    0
}

pub(crate) fn dispatch(route: &str) -> Result<String> {
    let open = match route {
        "/safari-extension/status" => false,
        "/safari-extension/preferences" => true,
        _ => bail!("未知 Safari 扩展操作"),
    };
    let state = match query(open) {
        0 => "missing",
        1 => "disabled",
        2 => "enabled",
        3 => "opened",
        _ => "unknown",
    };
    Ok(serde_json::json!({ "state": state }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unbundled_hosts_cannot_claim_activation() {
        for action in ["status", "preferences"] {
            let result = dispatch(&format!("/safari-extension/{action}")).unwrap();
            assert_eq!(result, r#"{"state":"missing"}"#);
        }
        assert!(dispatch("/safari-extension/enable").is_err());
    }
}
