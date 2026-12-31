/**
 * [INPUT]: 按句分段的正文、语速和浏览器 Web Speech API。
 * [OUTPUT]: 单词发音打断时停在当前句。可限定为系统离线音色。转发引擎提供的词边界。逐句选择语言，控制播放和取消。浏览器阻止自动播放时允许用户再次点击。
 * [POS]: 正文和选文共用同一页的语音队列。不请求桌面端或扩展云端服务。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export function speechLanguage(text: string, fallback: string) {
  if (/[\u3040-\u30ff]/.test(text)) return "ja-JP";
  if (/[\uac00-\ud7af]/.test(text)) return "ko-KR";
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = text.match(/[a-z]/gi)?.length ?? 0;
  // 日文和韩文网页里只有汉字的句子沿用页面语言。
  if (han && latin < han * 2) return /^zh[-_]|^(ja|ko)([-_]|$)/i.test(fallback) ? fallback : "zh-CN";
  if (latin && /^(zh|ja|ko)(-|$)/i.test(fallback)) return "en-US";
  return fallback || "en-US";
}

interface Events {
  progress(index: number): void;
  ended(): void;
  failed(message: string): void;
  blocked?(): void;
  interrupted?(): void;
  boundary?(index: number, size: number): void;
}

// 音色清单可能稍后才就绪。只等一小段时间，避免没有音色的系统一直停在准备状态。
async function offlineVoices(synth: SpeechSynthesis): Promise<SpeechSynthesisVoice[]> {
  const ready = synth.getVoices();
  if (ready.length) return ready.filter(voice => voice.localService);
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      synth.removeEventListener("voiceschanged", done);
      resolve();
    };
    const timer = setTimeout(done, 1000);
    synth.addEventListener("voiceschanged", done);
  });
  return synth.getVoices().filter(voice => voice.localService);
}

function matchVoice(voices: SpeechSynthesisVoice[], lang: string) {
  const tag = (value: string) => value.toLowerCase().replace(/_/g, "-");
  const wanted = tag(lang);
  return voices.find(voice => tag(voice.lang) === wanted)
    ?? voices.find(voice => tag(voice.lang).split("-")[0] === wanted.split("-")[0]);
}

export function browserSpeech(lines: string[], rate: number, events: Events, start = 0, offlineOnly = false) {
  const synth = window.speechSynthesis;
  let offline: SpeechSynthesisVoice[] | undefined;
  let loading = false;
  let held = false;
  let current: SpeechSynthesisUtterance | undefined;
  let pos = start;
  let stopped = false;
  let paused = false;

  function play() {
    if (stopped || paused || current || loading) return;
    if (pos >= lines.length) return events.ended();
    if (!synth || typeof SpeechSynthesisUtterance === "undefined") {
      return events.failed("当前浏览器不支持语音朗读，请在扩展设置中选择其他朗读服务");
    }
    if (offlineOnly && !offline) {
      loading = true;
      void offlineVoices(synth).then(voices => {
        offline = voices;
        loading = false;
        play();
      });
      return;
    }
    const lang = speechLanguage(lines[pos], document.documentElement.lang || navigator.language);
    const voice = offline && matchVoice(offline, lang);
    if (offline && !voice) {
      return events.failed("未连接本机 Sip，系统也没有对应语言的离线音色。请启动 Sip 后重试，或在扩展设置中选择其他朗读服务");
    }
    const line = new SpeechSynthesisUtterance(lines[pos]);
    current = line;
    line.lang = lang;
    if (voice) line.voice = voice;
    line.rate = rate;
    line.onboundary = event => {
      if (current === line && event.name === "word") events.boundary?.(event.charIndex, event.charLength);
    };
    line.onend = () => {
      if (current !== line) return;
      current = undefined;
      pos++;
      play();
    };
    line.onerror = (event) => {
      if (current !== line) return;
      current = undefined;
      if (event.error === "not-allowed" && events.blocked) return events.blocked();
      // 单词发音共用浏览器队列，会取消当前句。停在这一句，由用户决定何时继续。
      if (event.error === "interrupted" || event.error === "canceled") {
        if (paused) return;
        paused = true;
        return events.interrupted?.();
      }
      events.failed("浏览器朗读失败，请检查系统语音包或在扩展设置中选择其他朗读服务");
    };
    events.progress(pos);
    try {
      synth.speak(line);
    } catch {
      current = undefined;
      events.failed("浏览器朗读不可用，请在扩展设置中选择其他朗读服务");
    }
  }
  return {
    play,
    pause() {
      paused = true;
      if (!current) return;
      held = true;
      synth.pause();
    },
    resume() {
      paused = false;
      if (held) synth.resume();
      held = false;
      play();
    },
    stop() {
      stopped = true;
      const speaking = current;
      current = undefined;
      // 先恢复再取消。顺序相反时 Chrome 的朗读队列可能一直卡住。
      if (held) synth.resume();
      held = false;
      if (speaking) synth.cancel();
    },
  };
}
