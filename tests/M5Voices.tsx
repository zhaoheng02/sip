/**
 * [INPUT]: 以 DeepSeek 转写密钥模拟云端就绪。合成的 Mac 设置数据和五音色测试包目录。
 * [OUTPUT]: 暴露当前朗读模型。模拟导入与逐项删除。模拟 NeuTTS 下载前后的预设变化。 显示已保存的高亮偏好。记录点击后传给试听与保存接口的实际音色。
 * [POS]: TtsUnified 直接挂载真实设置面板。不读用户偏好，不产生声音。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { sipApi } from "../src/api/client";
import { SettingsTtsSection } from "../src/components/SettingsVoicePanel";
import { activeTasks, sipSettings, unifiedSettings } from "../src/store/appStore";
import { applySipUiLanguage } from "../src/utils/i18n";
import { resolveActiveTtsProfile } from "../src/utils/ttsCatalog";
import type { UnifiedSettings } from "../src/types";

applySipUiLanguage("zh-CN");
const data: UnifiedSettings = {
  sip: sipSettings(), providers: [], asrPresets: [], localModels: [],
  subcast: { ttsEngine: "edge", ttsVoice: "zh-CN-YunxiNeural" },
  neuttsSupported: true, neuttsInstalled: true,
  localTts: { supported:true, runtime:true, models:[
    { id:"pokka", installed:true, bytes:142299969 },
    { id:"melo", installed:false, bytes:191135262 },
    { id:"kokoro", installed:true, bytes:420129355 },
  ] },
  ttsPresets: ["neutts", "m5", "edge", "local"].map(id => ({
    id, name: id, protocol: id, voice: id === "neutts" ? "wei" : id === "m5" ? "joe" : "zh-CN-YunxiNeural",
    group: id !== "edge" ? "local" : "cloud", baseUrl: "", model: "", needsKey: false, hasKey: false,
  })),
};
data.ttsPresets.push({
  id: "deepseek", name: "DeepSeek", protocol: "deepseek", group: "cloud",
  baseUrl: "https://api.deepseek.com", model: "", voice: "stella",
  needsKey: true, hasKey: true, keySource: "asr", hasSharedKey: true, hasDedicatedKey: true,
});
unifiedSettings.set(data);
sipApi.getSettings = async () => data;
let damaged = false;
sipApi.neuTransfer = async (action) => ({
  phase: damaged ? "failed" : action === "download" ? "downloading" : "done",
  received: action === "download" ? 3 : 10, total: 10,
});
const preview = signal("");
const action = signal("");
sipApi.listSystemVoices = async () => ({ voices: [] });
sipApi.deleteLocalVoice = async id => {
  const current = unifiedSettings()!;
  action.set("delete/" + id);
  if (damaged) throw new Error("delete failed");
  return {
    ...current,
    neuttsInstalled: id !== "neutts" && current.neuttsInstalled,
    ttsPresets: current.ttsPresets.filter(p => id !== "neutts" || p.id !== "neutts"),
    localTts: { ...current.localTts!, models: current.localTts!.models.map(m =>
      m.id === id ? { ...m, installed: false } : m) },
  };
};
sipApi.localVoiceSources = async () => ({ folder: true, cached: [{ id: "pokka", key: "pokka-q8", label: "Pokka Mini Q8" }] });
sipApi.importLocalVoice = async cache => {
  action.set("import/" + cache);
  if (!cache) return null;
  const current = unifiedSettings()!;
  return {
    ...current,
    localTts: { ...current.localTts!, models: current.localTts!.models.map(m =>
      m.id === "pokka" ? { ...m, installed: true, bytes: 161731976 } : m) },
  };
};
sipApi.downloadLocalVoice = async id => {
  action.set("start/" + id);
  return { taskId: "local-tts:" + id };
};
sipApi.cancelLocalVoice = async id => {
  action.set("cancel/" + id);
  return { ok: true };
};
sipApi.tasks = async () => ({ tasks: action().startsWith("start/") ? [{
  id:"local-tts:" + action().slice(6), kind:"model", stage:"downloading", message:"", progress:0.4, done:false, updatedAt:1
}] : [] });
sipApi.saveSettings = async patch => {
  const services = patch.subcast?.ttsServices as { deepseek?: { useSharedKey?: boolean } } | undefined;
  const shared = services?.deepseek?.useSharedKey;
  const ttsPresets = data.ttsPresets.map(item => item.id !== "deepseek" || shared === undefined
    ? item : { ...item, keySource: shared ? "asr" as const : "tts" as const });
  return { ...data, ...patch, ttsPresets };
};
sipApi.ttsPreview = async req => {
  preview.set(req.engine + "/" + req.voice);
  return new Promise<never>(() => {});
};
mount(() => (
  <Window id="main" title="Sip" defaultSize={{ width: 880, height: 740 }}>
    <View class="flex-1 gap-2">
      <Text>{`saved:${unifiedSettings()?.subcast.ttsEngine}/${unifiedSettings()?.subcast.ttsVoice}`}</Text>
      <Text>{`protocol:${resolveActiveTtsProfile().protocol}`}</Text>
      <Text>{`highlight:${unifiedSettings()?.subcast.sipSpeechHighlight !== false}`}</Text>
      <Text>{`model:${(unifiedSettings()?.subcast.ttsServices as {local?: {model?: string}} | undefined)?.local?.model ?? ""}`}</Text>
      <Text>{`task:${action()}/${activeTasks().length}`}</Text>
      <Text>{`preview:${preview()}`}</Text>
      <View testID="damaged" role="button" onPress={() => { damaged = !damaged; }}><Text>模拟损坏</Text></View>
      <View testID="missing" role="button" onPress={() => unifiedSettings.set({
        ...data, neuttsSupported:true, ttsPresets:data.ttsPresets.filter(p => p.id !== "neutts")
      })}><Text>未安装</Text></View>
      <SettingsTtsSection />
    </View>
  </Window>
));
