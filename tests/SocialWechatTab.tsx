/**
 * [INPUT]: SettingsSocialPanel、合成配置与本机 RPC 模拟。
 * [OUTPUT]: 提供极致了与自定义桥接配置，确认已移除桌面端微信公众平台扫码登录入口。
 * [POS]: SocialWechatTab.test.tsx 驱动真实 Sip 设置面板。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { mount, Scroll, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import { SettingsSocialPanel } from "../src/components/SettingsSocialPanel";
import { settingsSubTab } from "../src/store/appStore";
import type { SocialConfigStatus } from "../src/types";

let config: SocialConfigStatus = {
  showSocial: true,
  weiboCookieConfigured: false,
  weiboCookieMask: "",
  twitterApiConfigured: false,
  twitterApiMask: "",
  xCookieConfigured: false,
  xCookieMask: "",
  wechatMpConfigured: false,
  wechatDajialaConfigured: true,
  wechatDajialaMask: "DJL••••0001",
  wechatBridgeBaseUrl: "http://127.0.0.1:8001",
};

const savedBridge = signal("http://127.0.0.1:8001");

sipApi.getSocialConfig = async () => config;
sipApi.saveSocialConfig = async (patch) => {
  if (patch.wechatBridgeBaseUrl !== undefined) {
    config = { ...config, wechatBridgeBaseUrl: patch.wechatBridgeBaseUrl };
    savedBridge.set(patch.wechatBridgeBaseUrl);
  }
  return config;
};
sipApi.youtubeAuthStatus = async () => ({ signedIn: false });
sipApi.bilibiliAuthStatus = async () => ({ signedIn: false });
sipApi.tedAuthStatus = async () => ({ signedIn: false });
sipApi.testSocialConnection = async (platform) => {
  if (platform === "wechat_dajiala") {
    return {
      ok: true,
      ms: 42,
      message: "极致了 API 有效（免费查余额），当前余额 ¥50.00",
    };
  }
  throw new Error(`不允许调用平台：${platform}`);
};

settingsSubTab.set("wechat");
mount(() => (
  <Window id="main" title="公众号设置回归" defaultSize={{ width: 920, height: 830 }}>
    <View class="flex-1 bg-background p-4 gap-3">
      <Text>{`SAVED_BRIDGE:${savedBridge()}`}</Text>
      <Scroll class="flex-1" contentClass="pb-6">
        <SettingsSocialPanel />
      </Scroll>
    </View>
  </Window>
));
