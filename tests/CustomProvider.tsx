/**
 * [INPUT]: 合成自定义服务、模型目录与连接回执。
 * [OUTPUT]: 在设置面板显示拉取、保存和测试实际使用的协议。
 * [POS]: TtsUnified 验证自定义模型配置。不读写真实密钥。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { sipApi } from "../src/api/client";
import { SettingsAiPanel } from "../src/components/SettingsAiPanel";
import { sipSettings, unifiedSettings } from "../src/store/appStore";
import { applySipUiLanguage } from "../src/utils/i18n";
import type { UnifiedSettings } from "../src/types";

applySipUiLanguage("zh-CN");
const custom = {
  id: "custom", name: "自定义", group: "provider", protocol: "openai", baseUrl: "https://example.org/v1",
  model: "my-model", models: ["my-model"], needsKey: true, hasKey: true,
};
const data: UnifiedSettings = {
  sip: sipSettings(), providers: [custom], asrPresets: [], localModels: [], ttsPresets: [],
  subcast: { defaultProvider: "custom", providers: { custom } },
};
unifiedSettings.set(data);
const catalog = signal("");
const tested = signal("");
sipApi.fetchProviderModels = async (_, base, _key, protocol) => {
  catalog.set(protocol || "");
  return { models: [], count: 0, sourceUrl: base || "" };
};
sipApi.saveSettings = async ({ subcast }) => {
  const providers = subcast?.providers as { custom: typeof custom };
  return { ...data, subcast: subcast || data.subcast, providers: [providers.custom] };
};
sipApi.testLlm = async () => {
  tested.set(unifiedSettings()?.providers[0].protocol || "");
  return { ok: true, reply: "ok", model: "my-model", ms: 1 };
};
mount(() => (
  <Window id="main" title="Sip" defaultSize={{ width: 1050, height: 2900 }}>
    <View class="flex-1 gap-2">
      <Text>{`saved:${unifiedSettings()?.providers[0].protocol}`}</Text>
      <Text>{`catalog:${catalog()}`}</Text>
      <Text>{`test:${tested()}`}</Text>
      <SettingsAiPanel />
    </View>
  </Window>
));
