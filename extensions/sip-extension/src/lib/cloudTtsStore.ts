/**
 * [INPUT]: 扩展源 IndexedDB 和设置页选定的朗读配置。
 * [OUTPUT]: 微软在线语音无需密钥，沿用云端服务的版本核对。浏览器语音和云端配置互斥。原子保存各服务的密钥和当前选择。后台按版本核对每段请求。
 * [POS]: 仅设置页和后台访问。内容脚本只接收服务名称、版本与音频。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { presets, synthesize, type CloudProfile } from "./cloudTts.ts";
import { edgeSpeech } from "./edgeTts.ts";

export interface TtsState {
  active: string;
  revision: string;
  profiles: Record<string, CloudProfile>;
  edgeVoice?: string;
}

export function readTtsState(update?: (state: TtsState) => void): Promise<TtsState> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("sip-extension-tts", 1);
    const fail = () => reject(new Error("无法访问朗读配置，请重新打开设置页"));
    open.onerror = fail;
    open.onupgradeneeded = () => open.result.createObjectStore("settings");
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("settings", update ? "readwrite" : "readonly");
      db.close();
      transaction.onabort = fail;
      const store = transaction.objectStore("settings");
      const get = store.get("tts");
      get.onsuccess = () => {
        const state: TtsState = get.result ?? { active: "", revision: "", profiles: {} };
        if (update) {
          update(state);
          state.revision = crypto.randomUUID();
          store.put(state, "tts");
        }
        transaction.oncomplete = () => resolve(state);
      };
    };
  });
}

export async function cloudSpeechMessage(message: Record<string, unknown>) {
  const state = await readTtsState();
  const active = state.profiles[state.active];
  const edge = state.active === "edge";
  if (message.type === "SIP_TTS_STATUS") {
    return { ok: true, configured: Boolean(state.revision), browser: state.active === "browser", cloud: active || edge ? { label: edge ? "微软在线语音" : presets[active.id].name, revision: state.revision, rated: edge } : null };
  }
  if (!(active || edge) || state.revision !== message.revision || typeof message.text !== "string") {
    throw new Error("朗读配置已变更，请重新开始朗读");
  }
  return { ok: true, clip: await (edge ? edgeSpeech(message.text, state.edgeVoice ?? "", Number(message.rate) || 1) : synthesize(active, message.text)) };
}
