/**
 * [INPUT]: 朗读文字、所选微软音色。edgeToken 提供握手令牌。
 * [OUTPUT]: 微软偶尔中断连接，每句自动重试一次。直连微软 Edge 在线朗读，返回 MP3。无需密钥或桌面端。后台经离屏页面合成，设置页直接合成。
 * [POS]: 仅 Chrome。微软按 User-Agent 放行。改写规则只作用于本扩展发往该接口的连接，且对后台脚本自身的连接无效，所以需要离屏页面。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { azureVoiceFor, binaryAudio, type AudioClip } from "./cloudTts.ts";
import { EDGE_CLIENT_TOKEN, edgeToken } from "./edgeToken.ts";

// 与桌面端 src/utils/ttsCatalog.ts 的 edge 音色一致。
export const edgeVoices: [id: string, name: string][] = [
  ["zh-CN-YunxiNeural", "云希 · 沉稳男声"],
  ["zh-CN-XiaoxiaoNeural", "晓晓 · 自然女声"],
  ["zh-CN-YunjianNeural", "云健 · 旁白男声"],
  ["zh-CN-XiaoyiNeural", "晓伊 · 温和女声"],
  ["zh-CN-YunyangNeural", "云扬 · 新闻男声"],
  ["zh-HK-HiuGaaiNeural", "晓佳 · 粤语女声"],
  ["zh-TW-HsiaoChenNeural", "晓臻 · 台湾女声"],
  ["en-US-AndrewMultilingualNeural", "Andrew · 多语男声"],
  ["en-US-AvaMultilingualNeural", "Ava · 多语女声"],
  ["en-US-AriaNeural", "Aria · 英文女声"],
];

const HOST = "speech.platform.bing.com";
const VERSION = "143.0.3650.75";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0";
const RULE_ID = 1;

interface EdgeApi {
  runtime: { id: string; sendMessage(message: unknown): Promise<{ clip?: AudioClip; error?: string } | undefined> };
  declarativeNetRequest: { updateSessionRules(rules: object): Promise<void> };
  offscreen: {
    hasDocument(): Promise<boolean>;
    createDocument(options: { url: string; reasons: string[]; justification: string }): Promise<void>;
  };
}
const api = () => (globalThis as unknown as { chrome: EdgeApi }).chrome;

/** 会话规则在浏览器重启后失效，每次合成前写入。 */
export function allowEdge() {
  return api().declarativeNetRequest.updateSessionRules({
    removeRuleIds: [RULE_ID],
    addRules: [{
      id: RULE_ID,
      action: { type: "modifyHeaders", requestHeaders: [{ header: "User-Agent", operation: "set", value: USER_AGENT }] },
      condition: { requestDomains: [HOST], initiatorDomains: [api().runtime.id], resourceTypes: ["websocket"] },
    }],
  });
}

let opening: Promise<void> | undefined;
async function openPage() {
  if (opening) return opening;
  if (await api().offscreen.hasDocument()) return;
  opening = api().offscreen.createDocument({
    url: "offscreen.html", reasons: ["BLOBS"], justification: "合成朗读音频",
  }).finally(() => { opening = undefined; });
  await opening;
}

/** 仅后台调用。 */
export async function edgeSpeech(text: string, voice: string, rate: number): Promise<AudioClip> {
  await allowEdge();
  await openPage();
  const reply = await api().runtime.sendMessage({ type: "EDGE_SPEAK", text, voice, rate });
  if (!reply?.clip) throw new Error(reply?.error || "微软在线语音合成失败，请重试");
  return reply.clip;
}

export function edgeSsml(text: string, voice: string, rate: number) {
  // XML 不允许控制字符，微软收到后会断开连接。
  const escaped = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const percent = Math.round((Math.min(2, Math.max(0.5, rate)) - 1) * 100);
  const speed = `${percent < 0 ? "" : "+"}${percent}%`;
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US"><voice name="${azureVoiceFor(voice, text)}"><prosody rate="${speed}">${escaped}</prosody></voice></speak>`;
}

/** 必须在扩展页面中运行，并先调用 allowEdge。 */
export async function synthesizeEdge(text: string, voice: string, rate: number): Promise<AudioClip> {
  if (!text.trim() || text.length > 640) throw new Error("朗读文字为空或过长");
  const known = edgeVoices.some(([id]) => id === voice) ? voice : edgeVoices[0][0];
  const ssml = edgeSsml(text, known, rate);
  try {
    return await request(ssml);
  } catch {
    await new Promise((done) => setTimeout(done, 500));
    return request(ssml);
  }
}

function request(ssml: string): Promise<AudioClip> {
  return new Promise((resolve, reject) => {
    const id = () => crypto.randomUUID().replaceAll("-", "");
    const socket = new WebSocket(`wss://${HOST}/consumer/speech/synthesize/readaloud/edge/v1?` + new URLSearchParams({
      TrustedClientToken: EDGE_CLIENT_TOKEN, ConnectionId: id(),
      "Sec-MS-GEC": edgeToken(Date.now() / 1000), "Sec-MS-GEC-Version": "2-" + VERSION,
    }));
    socket.binaryType = "arraybuffer";
    const chunks: Uint8Array[] = [];
    let opened = false;
    const finish = (error?: string) => {
      clearTimeout(timer);
      socket.onclose = null;
      socket.close();
      if (error) return reject(new Error(error));
      const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      chunks.reduce((at, chunk) => { bytes.set(chunk, at); return at + chunk.length; }, 0);
      try { resolve(binaryAudio(bytes)); }
      catch { reject(new Error("微软没有返回音频，请换一个音色重试")); }
    };
    const timer = setTimeout(() => finish("微软在线语音超时，请重试"), 12000);
    socket.onopen = () => {
      opened = true;
      const now = new Date().toString();
      socket.send(`X-Timestamp:${now}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        JSON.stringify({ context: { synthesis: { audio: {
          metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "false" },
          outputFormat: "audio-24khz-48kbitrate-mono-mp3",
        } } } }));
      socket.send(`X-RequestId:${id()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${now}Z\r\nPath:ssml\r\n\r\n` +
        ssml);
    };
    socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data === "string") {
        if (data.includes("Path:turn.end")) finish();
        return;
      }
      // 二进制帧前两字节为头部长度，其后依次为头部和音频。
      const start = 2 + new DataView(data).getUint16(0);
      if (new TextDecoder().decode(data.slice(2, start)).includes("Path:audio")) chunks.push(new Uint8Array(data, start));
    };
    socket.onclose = () => finish(opened ? "微软在线语音中断，请重试" : "连不上微软在线语音，请检查网络，或稍后重试");
  });
}
