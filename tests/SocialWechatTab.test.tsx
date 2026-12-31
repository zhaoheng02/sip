/**
 * [INPUT]: 合成 SettingsSocialPanel 与极致了/桥接 RPC。
 * [OUTPUT]: 验证桌面端公众号设置仅保留极致了 API 和自定义桥接，不再显示微信公众平台扫码登录。
 * [POS]: 公众号设置的离线交互回归。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

test("公众号设置保留极致了和自定义桥接，已移除微信公众平台扫码登录", async () => {
  using app = await open("./SocialWechatTab.tsx", { platform: "macos", locale: "zh-CN" });
  await app.waitFor("text:已配置（DJL••••0001）");
  expect(app.value("id:wechat-bridge-url-input")).toBe("http://127.0.0.1:8001");

  expect(app.shows("text:微信公众平台直连（个人订阅号）")).toBe(false);
  expect(app.shows("id:wechat-mp-login-btn")).toBe(false);
  expect(app.shows("id:wechat-mp-test-btn")).toBe(false);
  expect(app.shows("id:wechat-mp-logout-btn")).toBe(false);

  await app.press("id:wechat-dajiala-test-btn");
  await app.waitFor("text:✓ 极致了 API 有效（免费查余额），当前余额 ¥50.00 · 42ms");

  await app.press("text:本地 wewe-rss (4000)");
  await app.waitFor("text:SAVED_BRIDGE:http://127.0.0.1:4000");
});
