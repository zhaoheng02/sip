/**
 * [INPUT]: 后台云端朗读状态、扩展本机偏好、桌面模型清单和浏览器音频。
 * [OUTPUT]: 微软在线语音按语速合成，其他云端服务在播放时变速。未选过服务时优先已安装的本机模型。选定本机但未连接时只用离线音色。区分浏览器语音、桌面模型与云端。NeuTTS 安装后生效，桌面合成，浏览器调速。 只提交单声道采样。按句分段朗读，整次播放固定同一服务。解析实际任务回执。
 * [POS]: Pokka 与 NeuTTS 在播放器变速。伴读、文件转写、字幕和朗读共用的语音协议。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { AudioClip } from "./cloudTts.ts";
import { loadSettings, sendBgMessage } from "./storage.ts";
import type { BridgeStatus, CaptionCue } from "./types.ts";

export interface Catalog {
  asr: { id: string; name: string; size: number; installed: boolean }[];
  tts: { supported: boolean; models: { id: string; bytes: number; installed: boolean }[] };
  downloads: { id: string; progress: number; done: boolean; error?: string }[];
}
export interface JobReply {
  existing?: boolean;
  episodeId?: string;
  transcribing?: boolean;
  stage?: string;
  done?: boolean;
  message?: string;
  progress?: number;
  segments?: CaptionCue[];
}

export async function voice<T>(action: string, data: Record<string, unknown> = {}): Promise<T> {
  const reply = await sendBgMessage<T & { ok?: boolean; error?: string }>({
    type: "SIP_LOCAL_VOICE",
    action,
    data,
  });
  if (!reply?.ok) throw new Error(reply?.error || "请先更新并连接本机 Sip");
  return reply;
}

export function visibleOffline<T extends { id: string; installed: boolean }>(items: T[], selected: string, taskId?: string) {
  const visible = items.filter(m => m.id === "pokka" || m.id === "neutts" || m.installed || m.id === selected || taskId === `local-tts:${m.id}`);
  return visible.length ? visible : items;
}

export function preferred(items: { id: string; installed: boolean }[], saved?: string): string {
  return saved || items.find((m) => m.installed)?.id || items[0]?.id || "";
}

export function installedPreference(items: {id:string; installed:boolean}[], saved?: string, pending?: boolean) {
  if (pending && items.some(m => m.id === "neutts" && m.installed)) return "neutts";
  return preferred(items, saved);
}

export async function voiceOptions(kind: "asr" | "tts") {
  const [settings, models] = await Promise.all([loadSettings(), voice<Catalog>("models")]);
  const list = kind === "asr" ? models.asr : models.tts.models;
  const model = kind === "asr" ? preferred(list, settings.voiceAsr)
    : installedPreference(list, settings.voiceTts, settings.voiceNeuPending);
  if (kind === "tts" && !models.tts.supported) throw new Error("当前系统不支持本机朗读");
  if (!list.some((m) => m.id === model && m.installed)) throw new Error("请在插件「视频字幕与语音」中选择或安装模型");
  return { model, rate: settings.voiceRate ?? 1, voice: model === "pokka" ? settings.voicePokkaSpeaker || "auto" : model === "neutts" ? settings.voiceNeuSpeaker || "wei" : settings.voiceSpeaker || "zf_001" };
}

export interface TtsStatus {
  ok: boolean;
  configured?: boolean;
  browser?: boolean;
  cloud?: { label: string; revision: string; rated?: boolean } | null;
  error?: string;
}

export function clipUrl(clip: AudioClip) {
  const bytes = Uint8Array.from(atob(clip.data), c => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: clip.mime }));
}

// 每次播放和重试都重新确认服务，设置页的改动立即生效。
// allowOnline 表示用户在弹窗点了标注「浏览器」的入口，未连接本机时可用联网音色。
export async function readingVoice(allowOnline = false) {
  const { cloud, browser, configured, ok, error } = await sendBgMessage<TtsStatus>({ type: "SIP_TTS_STATUS" });
  if (!ok) throw new Error(error || "请重新打开朗读设置");
  const { voiceRate, voiceTts } = await loadSettings();
  const rate = voiceRate && voiceRate >= 0.5 && voiceRate <= 2 ? voiceRate : 1;
  const choseDesktop = !cloud && !browser && Boolean(configured || voiceTts);
  let options: Awaited<ReturnType<typeof voiceOptions>> | undefined;
  if (!cloud && !browser && (await sendBgMessage<BridgeStatus>({ type: "SIP_STATUS" })).connected) {
    try {
      options = await voiceOptions("tts");
    } catch (reason) {
      if (choseDesktop) throw reason;
    }
  }
  if (cloud) {
    return {
      mode: "cloud" as const, label: cloud.label, rate, playbackRate: cloud.rated ? 1 : rate,
      async speak(text: string) {
        const reply = await sendBgMessage<{ clip?: AudioClip; error?: string }>({
          type: "SIP_CLOUD_SPEAK", revision: cloud.revision, text, rate,
        });
        if (!reply?.clip) throw new Error(reply?.error || "云端朗读失败");
        return reply.clip;
      },
    };
  }
  if (!options) {
    const offlineOnly = choseDesktop && !allowOnline;
    return { mode: "browser" as const, label: offlineOnly ? "系统离线语音" : "浏览器语音", rate, offlineOnly };
  }
  return {
    mode: "local" as const, label: options.model === "pokka" ? "Pokka Mini" : options.model === "neutts" ? "NeuTTS Mini 1" : options.model === "melo" ? "MeloTTS" : "Kokoro",
    rate: options.rate, playbackRate: options.model === "pokka" || options.model === "neutts" ? options.rate : 1,
    async speak(text: string) {
      const { wav } = await voice<{ wav: string }>("speak", { ...options, text });
      return { data: wav, mime: "audio/wav" };
    },
  };
}

export function sentences(text: string, limit = 160): string[] {
  const out: string[] = [];
  let chunk: string[] = [];
  for (const c of text.replace(/[ \t]+/g, " ")) {
    chunk.push(c);
    if (
      chunk.length >= limit ||
      /[。！？!?\n]/.test(c) ||
      (chunk.length > limit * 0.6 && /[，,、. ]/.test(c))
    ) {
      if (chunk.join("").trim()) out.push(chunk.join("").trim());
      chunk = [];
    }
  }
  if (chunk.join("").trim()) out.push(chunk.join("").trim());
  if (typeof Intl.Segmenter !== "function" || !text.includes(". ")) return out;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
  return out.flatMap(part => Array.from(segmenter.segment(part), item => item.segment.trim()).filter(Boolean));
}

export function pcm16(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((s, i) =>
    view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(s * 32768))), true),
  );
  let raw = "";
  for (let start = 0; start < bytes.length; start += 8192)
    raw += String.fromCharCode(...bytes.subarray(start, start + 8192));
  return btoa(raw);
}

export async function decode(file: Blob): Promise<Float32Array> {
  const decoder = new OfflineAudioContext(1, 1, 16000);
  let audio: AudioBuffer;
  try {
    audio = await decoder.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error("无法解码这段音频，请使用浏览器支持的音视频格式");
  }
  const mono = new Float32Array(audio.length);
  for (let ch = 0; ch < audio.numberOfChannels; ch++) {
    const samples = audio.getChannelData(ch);
    for (let i = 0; i < mono.length; i++) mono[i] += samples[i] / audio.numberOfChannels;
  }
  return mono;
}

export async function recognize(
  audio: Float32Array,
  model: string,
  active: () => boolean,
  report: (p: number) => void,
) {
  const result: CaptionCue[] = [];
  // 每段至多 30 秒。在末尾两秒寻找静音，降低切断词语的概率。
  for (let start = 0; start < audio.length && active();) {
    let end = Math.min(start + 30 * 16000, audio.length);
    if (end < audio.length) {
      let min = Infinity;
      const stop = end - 32000;
      for (let i = end - 1600; i >= stop; i -= 800) {
        let sum = 0;
        for (let j = i; j < i + 1600; j++) sum += Math.abs(audio[j]);
        if (sum < min) {
          min = sum;
          end = i + 800;
        }
      }
    }
    const reply = await voice<JobReply>("recognize", { model, pcm: pcm16(audio.subarray(start, end)) });
    if (!active()) return [];
    for (const cue of reply.segments ?? []) {
      const offset = start / 16000;
      if (cue.text.trim())
        result.push({
          start: offset + cue.start,
          end: Math.min(end / 16000, offset + cue.end),
          text: cue.text.trim(),
        });
    }
    start = end;
    report(end / audio.length);
  }
  if (!result.length && active()) throw new Error("没听清，请检查录音后重试");
  return result;
}

export function ticket() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
}

export function srt(rows: CaptionCue[]) {
  const time = (seconds: number) => {
    const ms = Math.max(0, Math.round(seconds * 1000));
    const pad = (n: number, size = 2) => String(Math.floor(n)).padStart(size, "0");
    return (
      pad(ms / 3600000) + ":" + pad((ms / 60000) % 60) + ":" + pad((ms / 1000) % 60) + "," + pad(ms % 1000, 3)
    );
  };
  return (
    rows.map((c, i) => [i + 1, time(c.start) + " --> " + time(c.end), c.text].join("\n")).join("\n\n") + "\n"
  );
}
