/**
 * [INPUT]: wechat_mp 与 social 接口在无第三方 API Key 时的离线合成状态。
 * [OUTPUT]: 验证桌面端微信公众平台扫码登录与直连抓取已停用，且不发起网络请求。
 * [POS]: wechat_mp 专用离线回归。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use super::*;

#[test]
fn wechat_mp_login_check_is_disabled_without_network() {
    let dir = tempfile::tempdir().unwrap();
    let state = crate::test_state::make_test_state(dir.path());
    let res = state
        .rt
        .block_on(test_wechat_mp_connection(&state))
        .unwrap();
    assert_eq!(res["ok"], false);
    assert_eq!(res["platform"], "wechat");
    assert_eq!(res["circuitOpen"], false);
    let msg = res["message"].as_str().unwrap_or("");
    assert!(msg.contains("已取消微信公众平台扫码登录"));
}

#[test]
fn social_config_always_reports_wechat_mp_disabled() {
    let dir = tempfile::tempdir().unwrap();
    let state = crate::test_state::make_test_state(dir.path());
    state
        .set_local_api_key(KEY_WECHAT_MP_COOKIE, "legacy_cookie=1")
        .unwrap();
    state
        .set_local_api_key(KEY_WECHAT_MP_TOKEN, "123456789")
        .unwrap();
    let cfg = crate::social::get_social_config(&state);
    assert_eq!(cfg["wechatMpConfigured"], false);
    assert_eq!(cfg["wechatMpCookieConfigured"], false);
    assert_eq!(cfg["wechatMpTokenConfigured"], false);
    assert_eq!(cfg["wechatMpCookieMask"], "");
    assert_eq!(cfg["wechatCircuitOpen"], false);
}

#[test]
fn search_and_subscribe_without_api_keys_explain_supported_channels() {
    let dir = tempfile::tempdir().unwrap();
    let state = crate::test_state::make_test_state(dir.path());
    state
        .set_local_api_key(KEY_WECHAT_MP_COOKIE, "legacy_cookie=1")
        .unwrap();
    state
        .set_local_api_key(KEY_WECHAT_MP_TOKEN, "123456789")
        .unwrap();

    let search_err = state
        .rt
        .block_on(search_wechat_accounts(&state, "不存在的公众号测试", 5))
        .unwrap_err()
        .to_string();
    assert!(search_err.contains("极致了"));
    assert!(!search_err.contains("登录微信公众平台"));

    let sub_err = state
        .rt
        .block_on(subscribe_wechat_by_name(
            &state,
            "肯定不存在的测试公众号-xyz-99999",
            None,
            None,
            None,
            None,
        ))
        .unwrap_err()
        .to_string();
    assert!(sub_err.contains("极致了"));
    assert!(!sub_err.contains("扫码登录微信公众平台"));
}
