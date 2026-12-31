/**
 * [INPUT]: 模拟的 speechSynthesis、扩展消息和朗读配置。
 * [OUTPUT]: 验证单词打断后续读、离线音色限定、语言判断、服务选择与同页地址判断。
 * [POS]: 不发声，不访问网络。真实页面的交互由 browser_tts_e2e.py 验证。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import test from "node:test";
import { browserSpeech, speechLanguage } from "../src/lib/browserSpeech.ts";
import { speakEnglishWithBestVoice, stopWordAudio } from "../src/lib/companionPresentation.ts";
import { samePage } from "../src/lib/pageUrl.ts";
import { readingVoice } from "../src/lib/voiceClient.ts";

type Line = { text: string; lang?: string; voice?: { name: string }; onend?: () => void; onerror?: (e: { error: string }) => void };

function fakeSynth(voices: Array<{ name: string; lang: string; localService: boolean }> = []) {
  const spoken: Line[] = [];
  let current: Line | undefined;
  let held = false;
  const synth = {
    getVoices: () => voices,
    addEventListener() {}, removeEventListener() {},
    speak(line: Line) { spoken.push(line); current = line; },
    pause() { held = true; },
    resume() { held = false; },
    cancel() { assert.equal(held, false, "暂停时直接取消可能让 Chrome 的朗读队列卡住"); const line = current; current = undefined; line?.onerror?.({ error: "interrupted" }); },
  };
  Object.assign(globalThis, {
    window: { speechSynthesis: synth },
    document: { documentElement: { lang: "zh-CN" } },
    SpeechSynthesisUtterance: class { text: string; constructor(text: string) { this.text = text; } },
  });
  return { spoken, held: () => held, end() { const line = current; current = undefined; line?.onend?.(); } };
}

function watch() {
  const log: string[] = [];
  return { log, events: {
    progress: (i: number) => log.push("line " + i), ended: () => log.push("ended"),
    failed: (m: string) => log.push("failed " + m), interrupted: () => log.push("interrupted"),
  } };
}

test("单词发音打断正文时停在当前句，继续后重读这一句", () => {
  const synth = fakeSynth([{ name: "Samantha", lang: "en-US", localService: true }]);
  const { log, events } = watch();
  const reading = browserSpeech(["第一句。", "第二句。"], 1, events);
  reading.play();
  synth.end();
  speakEnglishWithBestVoice("word");
  assert.deepEqual(log, ["line 0", "line 1", "interrupted"]);
  synth.end();
  reading.resume();
  assert.equal(synth.spoken.at(-1)?.text, "第二句。");
  synth.end();
  assert.equal(log.at(-1), "ended");
});

test("正文暂停时单词仍能发声，没有单词在播时停止单词不影响正文", () => {
  const synth = fakeSynth([{ name: "Samantha", lang: "en-US", localService: true }]);
  const { log, events } = watch();
  const reading = browserSpeech(["第一句。"], 1, events);
  reading.play();
  stopWordAudio();
  assert.deepEqual(log, ["line 0"]);
  reading.pause();
  assert.equal(synth.held(), true);
  speakEnglishWithBestVoice("word");
  assert.equal(synth.held(), false);
  assert.deepEqual(log, ["line 0"]);
  synth.end();
  reading.resume();
  assert.equal(synth.spoken.at(-1)?.text, "第一句。");
  reading.pause();
  reading.stop();
  assert.equal(synth.held(), false);
});

test("限定离线时只用系统音色，没有对应音色就停止并说明", async () => {
  const online = { name: "Google 普通话", lang: "zh-CN", localService: false };
  const synth = fakeSynth([online, { name: "Tingting", lang: "zh_CN", localService: true }]);
  const first = watch();
  browserSpeech(["第一句。"], 1, first.events, 0, true).play();
  await new Promise(r => setTimeout(r));
  assert.equal(synth.spoken[0].voice?.name, "Tingting");
  const none = fakeSynth([online]);
  const second = watch();
  browserSpeech(["第一句。"], 1, second.events, 0, true).play();
  await new Promise(r => setTimeout(r));
  assert.equal(none.spoken.length, 0);
  assert.match(second.log[0], /离线音色/);
});

test("日文和韩文网页的汉字句沿用页面语言", () => {
  assert.equal(speechLanguage("東京都知事選挙", "ja"), "ja");
  assert.equal(speechLanguage("大韓民國", "ko-KR"), "ko-KR");
  assert.equal(speechLanguage("中文句子", "en"), "zh-CN");
  assert.equal(speechLanguage("中文句子", "zh-TW"), "zh-TW");
});

test("同页判断忽略锚点和文字片段，保留井号路由", () => {
  assert.ok(samePage("https://a.test/p#:~:text=world", "https://a.test/p"));
  assert.ok(samePage("https://a.test/p#one", "https://a.test/p#two"));
  assert.ok(!samePage("https://a.test/#/one", "https://a.test/#/two"));
  assert.ok(!samePage("https://a.test/#!one", "https://a.test/#!two"));
  assert.ok(!samePage("https://a.test/p?a=1", "https://a.test/p?a=2"));
});

test("朗读服务：未选过时优先本机模型，选定本机但离线时不用联网音色", async () => {
  const setup = (tts: object, connected: boolean, installed: boolean, settings: object = {}) => {
    Object.assign(globalThis, { browser: {
      storage: { local: { get: async () => ({ sip_ext_settings_v1: settings }) } },
      runtime: { sendMessage: async (msg: { type: string; action?: string }) => {
        if (msg.type === "SIP_TTS_STATUS") return { ok: true, ...tts };
        if (msg.type === "SIP_STATUS") return { connected };
        if (msg.action === "models") return { ok: true, asr: [], downloads: [],
          tts: { supported: true, models: [{ id: "kokoro", installed }] } };
        return { ok: false };
      } },
    } });
  };
  setup({}, true, true);
  assert.deepEqual([(await readingVoice()).mode, (await readingVoice()).label], ["local", "Kokoro"]);
  setup({}, true, false);
  assert.equal((await readingVoice()).mode, "browser");
  setup({}, false, false);
  assert.equal((await readingVoice() as { offlineOnly: boolean }).offlineOnly, false);
  setup({ configured: true }, false, false);
  assert.equal((await readingVoice() as { offlineOnly: boolean }).offlineOnly, true);
  assert.equal((await readingVoice(true) as { offlineOnly: boolean }).offlineOnly, false);
  setup({ configured: true }, true, false);
  await assert.rejects(readingVoice(), /安装模型/);
  // 失败后在设置页换成云端服务，同一入口重试立即使用新服务。
  setup({ configured: true, cloud: { label: "Azure", revision: "r" } }, false, false);
  const cloud = await readingVoice(true);
  assert.ok(cloud.mode === "cloud" && cloud.playbackRate === cloud.rate);
  // 微软在线语音按语速合成，播放时不再变速，也不需要桌面端。
  setup({ configured: true, cloud: { label: "微软在线语音", revision: "r", rated: true } }, false, false, { voiceRate: 1.5 });
  const edge = await readingVoice();
  assert.ok(edge.mode === "cloud");
  assert.deepEqual([edge.rate, edge.playbackRate], [1.5, 1]);
});
