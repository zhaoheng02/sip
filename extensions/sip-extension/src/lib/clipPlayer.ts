/**
 * [INPUT]: 一句已合成的音频和播放倍速。
 * [OUTPUT]: 播放、暂停和释放。网页安全策略拦截音频元素时改用 Web Audio。
 * [POS]: 正文面板与选区卡片共用。Web Audio 变速会变调，仅在被拦截的网页使用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { AudioClip } from "./cloudTts.ts";
import { clipUrl } from "./voiceClient.ts";

export interface ClipPlayer {
  play(): Promise<void>;
  pause(): void;
  release(): void;
  onplaying?: () => void;
  onended?: () => void;
  onerror?: () => void;
}

let shared: AudioContext | undefined;

export function clipPlayer(clip: AudioClip, rate: number): ClipPlayer {
  const element = new Audio(clipUrl(clip));
  element.playbackRate = rate;
  let started = false;
  let fallback: { buffer: AudioBuffer; context: AudioContext } | undefined;
  let source: AudioBufferSourceNode | undefined;
  let offset = 0;
  let since = 0;
  // 每次播放和暂停都换号，等待期间被取消的播放不再出声。
  let turn = 0;

  const silence = () => {
    turn++;
    element.pause();
    if (!source || !fallback) return;
    offset += (fallback.context.currentTime - since) * rate;
    source.onended = null;
    source.stop();
    source = undefined;
  };

  async function playFallback(mine: number) {
    const context = shared ??= new AudioContext();
    // 没有用户操作时 resume 一直等待。
    if (context.state !== "running") {
      await Promise.race([context.resume(), new Promise((done) => setTimeout(done, 500))]);
    }
    if (mine !== turn) return;
    if (context.state !== "running") throw new DOMException("需要用户操作", "NotAllowedError");
    if (!fallback) {
      const bytes = Uint8Array.from(atob(clip.data), (c) => c.charCodeAt(0));
      const buffer = await context.decodeAudioData(bytes.buffer);
      fallback = { buffer, context };
    }
    if (mine !== turn) return;
    source = context.createBufferSource();
    source.buffer = fallback.buffer;
    source.playbackRate.value = rate;
    source.connect(context.destination);
    source.onended = () => {
      source = undefined;
      player.onended?.();
    };
    since = context.currentTime;
    source.start(0, Math.min(offset, fallback.buffer.duration));
    player.onplaying?.();
  }

  const player: ClipPlayer = {
    async play() {
      silence();
      const mine = turn;
      if (fallback) return playFallback(mine);
      try {
        await element.play();
        started = true;
      } catch (error) {
        if (started || (error as Error).name !== "NotSupportedError") throw error;
        await playFallback(mine);
      }
    },
    pause: silence,
    release() {
      silence();
      player.onplaying = player.onended = player.onerror = undefined;
      URL.revokeObjectURL(element.src);
    },
  };
  element.onplaying = () => player.onplaying?.();
  element.onended = () => player.onended?.();
  element.onerror = () => { if (started) player.onerror?.(); };
  return player;
}
