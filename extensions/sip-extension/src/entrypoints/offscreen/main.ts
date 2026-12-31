/**
 * [INPUT]: 后台发来的 EDGE_SPEAK 消息。
 * [OUTPUT]: 返回微软在线语音音频或错误说明。
 * [POS]: 离屏页面，由 edgeTts.ts 按需打开。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { synthesizeEdge } from "../../lib/edgeTts.ts";

const { runtime } = (globalThis as unknown as { chrome: { runtime: {
  id: string;
  onMessage: { addListener(listener: (message: { type?: string; text: string; voice: string; rate: number }, sender: { id?: string; tab?: unknown }, reply: (value: unknown) => void) => boolean): void };
} } }).chrome;

runtime.onMessage.addListener((message, sender, reply) => {
  // 只接受后台的请求。网页中的内容脚本带有 tab。
  if (message?.type !== "EDGE_SPEAK" || sender.id !== runtime.id || sender.tab) return false;
  synthesizeEdge(message.text, message.voice, message.rate)
    .then((clip) => reply({ clip }), (error: Error) => reply({ error: error.message }));
  return true;
});
