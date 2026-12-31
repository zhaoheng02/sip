/**
 * [INPUT]: 选区文本、短词标记及云端朗读 / 本机 Sip TTS / 浏览器 speechSynthesis。
 * [OUTPUT]: 网页安全策略拦截音频时仍可朗读。单词发音打断时转为暂停。本机失败时只回退离线音色。在选区原位高亮朗读短句。浏览器模式与正文共用语速和分句语言。在选区卡片内直接播放、暂停、继续、停止朗读并上报实时进度。不创建额外悬浮窗。
 * [POS]: SelectionPopover 的内联朗读控制器，支持浏览器直读和本机失败回退。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { claimReading, readingHighlights, selectedNodes } from "./readingHighlights.ts";
import { browserSpeech } from "./browserSpeech.ts";
import { speakEnglishWithBestVoice } from "./companionPresentation.ts";
import { sendBgMessage } from "./storage.ts";
import type { VocabSpeakResponse } from "./types.ts";
import { clipPlayer, type ClipPlayer } from "./clipPlayer.ts";
import { readingVoice, sentences } from "./voiceClient.ts";

export interface InlineTtsState {
  status: "idle" | "loading" | "playing" | "paused" | "error";
  mode?: "local" | "browser" | "cloud";
  currentIndex: number;
  total: number;
  modelLabel?: string;
  error?: string;
}

const IDLE_STATE: InlineTtsState = { status: "idle", currentIndex: 0, total: 0 };

export function createInlineTtsPlayer(onChange: (state: InlineTtsState) => void) {
  let epoch = 0;
  let state: InlineTtsState = { ...IDLE_STATE };
  let audio: Pick<ClipPlayer, "play" | "pause"> & { release?(): void } | null = null;
  let speech: ReturnType<typeof browserSpeech> | undefined;
  let browserActive = false;
  let highlights: ReturnType<typeof readingHighlights>;
  let unclaim: (() => void) | undefined;

  const emit = (next: InlineTtsState) => {
    if (next.status === "playing") highlights?.show(next.currentIndex - 1);
    if (next.status === "idle" || next.status === "error") {
      highlights?.clear();
      highlights = undefined;
      unclaim?.();
      unclaim = undefined;
    }
    state = next;
    onChange(state);
  };

  const cleanupAudio = () => {
    audio?.pause();
    audio?.release?.();
    audio = null;
  };

  const stop = () => {
    epoch += 1;
    cleanupAudio();
    speech?.stop();
    speech = undefined;
    if (browserActive) {
      browserActive = false;
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // ignore
      }
    }
    if (state.status !== "idle") {
      emit({ ...IDLE_STATE });
    }
  };

  const speakWord = (myEpoch: number, word: string) => {
    browserActive = true;
    emit({ status: "playing", mode: "browser", currentIndex: 1, total: 1 });
    speakEnglishWithBestVoice(word, "us", () => {
      if (myEpoch !== epoch) return;
      browserActive = false;
      emit({ ...IDLE_STATE });
    });
  };

  const speakWithBrowser = (myEpoch: number, lines: string[], rate: number, offlineOnly: boolean, start = 0) => {
    const total = lines.length;
    const ended = () => {
      if (myEpoch !== epoch) return;
      speech = undefined;
      emit({ ...IDLE_STATE });
    };
    speech = browserSpeech(lines, rate, {
      progress: index => emit({ status: "playing", mode: "browser", currentIndex: index + 1, total }),
      ended,
      boundary: highlights?.boundary,
      interrupted: () => emit({ ...state, status: "paused" }),
      failed: error => emit({ status: "error", mode: "browser", currentIndex: 0, total, error }),
    }, start, offlineOnly);
    speech.play();
  };

  const playShortTerm = async (myEpoch: number, word: string) => {
    emit({ status: "loading", mode: "local", currentIndex: 1, total: 1 });
    try {
      const res = await sendBgMessage<VocabSpeakResponse>({
        type: "SIP_VOCAB_SPEAK",
        word,
        accent: "us",
      });
      if (myEpoch !== epoch) return;
      if (res?.ok && res.dataUrl && typeof Audio !== "undefined") {
        const el = new Audio(res.dataUrl);
        audio = el;
        el.onended = () => {
          if (myEpoch !== epoch) return;
          cleanupAudio();
          emit({ ...IDLE_STATE });
        };
        el.onerror = () => {
          if (myEpoch !== epoch) return;
          cleanupAudio();
          speakWord(myEpoch, word);
        };
        emit({ status: "playing", mode: "local", currentIndex: 1, total: 1, modelLabel: "发音" });
        await el.play();
        return;
      }
    } catch {
      // 回退浏览器朗读
    }
    if (myEpoch !== epoch) return;
    speakWord(myEpoch, word);
  };

  const playPassage = async (myEpoch: number, text: string, range?: Range) => {
    const lines = sentences(text);
    if (!lines.length) {
      emit({ status: "error", currentIndex: 0, total: 0, error: "没有可朗读的文字" });
      return;
    }
    if (range) highlights = readingHighlights(lines, selectedNodes(range), range);
    emit({ status: "loading", mode: "local", currentIndex: 1, total: lines.length });

    let options: Awaited<ReturnType<typeof readingVoice>> | null = null;
    try {
      options = await readingVoice();
    } catch {
      options = null;
    }
    if (myEpoch !== epoch) return;

    if (options?.mode === "browser") return speakWithBrowser(myEpoch, lines, options.rate, options.offlineOnly);
    if (!options || typeof Audio === "undefined") {
      speakWithBrowser(myEpoch, lines, 1, true);
      return;
    }

    const { label: modelLabel, mode } = options;
    const failure = (index: number, error?: unknown) => {
      if (mode === "cloud") {
        emit({ status: "error", mode, currentIndex: index + 1, total: lines.length,
          error: error instanceof Error ? error.message : "云端语音播放失败" });
      } else {
        speakWithBrowser(myEpoch, lines, 1, true, index);
      }
    };
    let nextPromise: Promise<{ ok: true; clip: Awaited<ReturnType<typeof options.speak>> } | { ok: false; error: unknown }> | null = null;
    const startFetch = (idx: number) =>
      idx < lines.length
        ? options.speak(lines[idx]).then(
            (clip) => ({ ok: true as const, clip }),
            (error: unknown) => ({ ok: false as const, error }),
          )
        : null;

    for (let i = 0; i < lines.length; i += 1) {
      if (myEpoch !== epoch) return;
      emit({ status: "loading", mode, currentIndex: i + 1, total: lines.length, modelLabel });
      const fetched = await (nextPromise ?? startFetch(i)!);
      nextPromise = null;
      if (myEpoch !== epoch) return;
      if (!fetched.ok) {
        cleanupAudio();
        failure(i, fetched.error);
        return;
      }
      const clip = fetched.clip;
      // Pipeline exactly 1 sentence ahead while the current clip plays.
      if (i + 1 < lines.length) {
        nextPromise = startFetch(i + 1);
      }

      const played = await new Promise<boolean>((resolve) => {
        try {
          cleanupAudio();
          const el = clipPlayer(clip, options.playbackRate);
          audio = el;
          el.onended = () => {
            cleanupAudio();
            resolve(true);
          };
          el.onerror = () => {
            cleanupAudio();
            resolve(false);
          };
          emit({ status: "playing", mode, currentIndex: i + 1, total: lines.length, modelLabel });
          void el.play().catch(() => {
            if (audio === el) cleanupAudio();
            resolve(false);
          });
        } catch {
          cleanupAudio();
          resolve(false);
        }
      });

      if (myEpoch !== epoch) return;
      if (!played) {
        failure(i);
        return;
      }
    }

    if (myEpoch === epoch) {
      emit({ ...IDLE_STATE });
    }
  };

  const toggle = (text: string, isShortTerm: boolean, range?: Range) => {
    const clean = text.trim();
    if (!clean) return;
    if (state.status === "loading" || state.status === "playing" || state.status === "paused") {
      stop();
      return;
    }
    unclaim = claimReading(stop);
    const myEpoch = ++epoch;
    if (isShortTerm) {
      void playShortTerm(myEpoch, clean);
    } else {
      void playPassage(myEpoch, clean, range);
    }
  };

  const pauseOrResume = () => {
    if (state.status === "playing") {
      if (audio) {
        try {
          audio.pause();
        } catch {
          // ignore
        }
      } else if (speech) {
        speech.pause();
      } else if (browserActive) {
        try {
          window.speechSynthesis?.pause();
        } catch {
          // ignore
        }
      }
      emit({ ...state, status: "paused" });
      return;
    }
    if (state.status === "paused") {
      if (audio) {
        void audio.play().catch(() => {});
      } else if (speech) {
        speech.resume();
      } else if (browserActive) {
        try {
          window.speechSynthesis?.resume();
        } catch {
          // ignore
        }
      }
      emit({ ...state, status: "playing" });
    }
  };

  return {
    toggle,
    pauseOrResume,
    stop,
    getState: () => state,
  };
}
