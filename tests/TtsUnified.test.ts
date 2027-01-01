/**
 * [INPUT]: depends on expect, test from "nsh/test", ttsText, and ttsCatalog
 * [OUTPUT]: 验证完整版与 Mini 并存、目录切换、按需补齐、本机导入、管理列表、删除确认、重试与重新下载。校验推荐、已安装、折叠与跨模型试听。核对 NeuTTS 下载后启用、显式选择和首次切换。 核对 DeepSeek 复用、音色、开通链接和推荐顺序。验证短句原文与语音分离、双语选择与高亮开关。 核对手机端同款 M5 预设顺序与分段。verifies Markdown/HTML speech cleaning, adaptive engine chunking, fingerprint progress resume, recent-8 deduplication, word-timing estimation, and voice label formatting
 * [POS]: Automated regression suite guarding Sip's unified read-aloud TTS architecture
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { asrKeyUrl, modelKeyUrl } from "../src/utils/providerKeys";
import { compileSpeech, engineSupportsScripts, speechPlan, speechCut } from "../src/utils/speechPlan"
import { expect, open, test } from "nsh/test";
import { sipSettings, unifiedSettings } from "../src/store/appStore";
import { buildTtsEngineGroups, chipKeyForProfile } from "../src/components/TtsVoicePopover";
import {
  cleanTtsChoice, ttsRecommendation, ttsVoiceId, localVoices,
  formatTtsVoiceLabel,
  normalizeRecentChoices,
  prependRecentChoice,
  resolveActiveTtsProfile,
  TTS_VOICE_CATALOG,
  getTtsModelOptions,
  TTS_PREVIEW_EN,
  TTS_PREVIEW_ZH,
  ttsPreviewKey,
  ttsPreviewTextForVoice,
} from "../src/utils/ttsCatalog";
import {
  buildWindowRange,
  isOfflineTtsEngine,
  sipTts,
  splitTtsPlaybackRate,
  ttsSupportsSpeedAbove2,
} from "../src/utils/ttsController";
import {
  articleSpeechBlocks, chunkingForEngine,
  cleanHtmlForSpeech,
  cleanMarkdownForSpeech,
  estimateWordMarks,
  extractArticleSpeechSentences,
  getSavedTtsIndex,
  markIndexAtTime,
  matchSpeechRanges,
  rememberTtsProgress,
  speechFingerprint,
  splitSpeechSentences,
} from "../src/utils/ttsText";

test("cleanMarkdownForSpeech strips frontmatter, code, math, comments, URLs, and keeps link labels", () => {
  const md = [
    "---",
    "title: Secret Meta",
    "---",
    "# 标题一",
    "这是[乔木博客](https://blog.qiaomu.ai)和[[内部笔记|别名]]的内容。",
    "行内公式 $E = mc^2$ 不应读出。",
    "```ts",
    "const hidden = 42;",
    "```",
    "%% 隐藏注释 %%",
    "访问 https://example.com/foo 查看。",
    "| 列一 | 列二 |",
    "| --- | --- |",
    "| 苹果 | 香蕉 |",
  ].join("\n");

  const cleaned = cleanMarkdownForSpeech(md);
  expect(cleaned).not.toContain("Secret Meta");
  expect(cleaned).not.toContain("hidden = 42");
  expect(cleaned).not.toContain("mc^2");
  expect(cleaned).not.toContain("隐藏注释");
  expect(cleaned).not.toContain("https://");
  expect(cleaned).toContain("标题一");
  expect(cleaned).toContain("乔木博客");
  expect(cleaned).toContain("别名");
  expect(cleaned).toContain("苹果，香蕉");
});

test("cleanHtmlForSpeech strips scripts/styles/pre/URLs and preserves block breaks", () => {
  const html = `
    <style>.a { color: red; }</style>
    <p>第一段话 &amp; 测试。</p>
    <pre>code_block()</pre>
    <p>第二段话 https://example.com 结束。</p>
  `;
  const cleaned = cleanHtmlForSpeech(html);
  expect(cleaned).not.toContain("color: red");
  expect(cleaned).not.toContain("code_block");
  expect(cleaned).not.toContain("https://");
  expect(cleaned).toContain("第一段话 & 测试。");
  expect(cleaned).toContain("第二段话");
});

test("cleanHtmlForSpeech keeps inline tags tightly joined and decodes common entities", () => {
  const html = `<section><p>AI 的<span><strong>两条技术线</strong></span>正在<em>交汇</em>&ldquo;一起&rdquo;&mdash;这就是趋势。</p></section>`;
  const cleaned = cleanHtmlForSpeech(html);
  expect(cleaned).toBe("AI 的两条技术线正在交汇\u201C一起\u201D\u2014这就是趋势。");
});

test("matchSpeechRanges handles title prefix, whitespace variance, and avoids short-line cursor jumps", () => {
  const plain = "第一段介绍。AI 的两条技术线正在交汇。\n" + "垫场文字。".repeat(200) + "是的。";
  const sentences = ["不存在的文章标题", "AI的两条技术线正在交汇。", "是的。", "第一段介绍。"];
  const ranges = matchSpeechRanges(plain, sentences);
  expect(ranges[0]).toBe(null);
  expect(plain.slice(ranges[1]!.start, ranges[1]!.end)).toBe("AI 的两条技术线正在交汇。");
  // Short line far past the cursor must not jump the cursor to the end
  expect(ranges[2]).toBe(null);
  // Lookback recovers the earlier sentence cleanly
  expect(plain.slice(ranges[3]!.start, ranges[3]!.end)).toBe("第一段介绍。");
});

test("adaptive chunking preserves full clauses across all offline models and respects max lengths", () => {
  const shortText =
    "这是一段中文句子，包含多个逗号分句，用来验证本机离线模型会保留完整句子的自然韵律。";
  const longText = "甲".repeat(150) + "。";
  for (const engine of ["local", "neutts", "m5"] as const) {
    expect(splitSpeechSentences(shortText, chunkingForEngine(engine)).length).toBe(1);
    const chunks = splitSpeechSentences(longText, chunkingForEngine(engine));
    expect(chunks.length).toBe(2);
    expect(chunks.every((c) => c.length <= 120)).toBe(true);
  }
  expect(splitSpeechSentences(shortText, chunkingForEngine("edge")).length).toBe(1);
});

test("buildWindowRange opens instantly on first offline sentence then stitches up to 4 sentences or 220 chars", () => {
  for (const offline of ["local", "system", "macos", "neutts", "m5"]) {
    expect(isOfflineTtsEngine(offline)).toBe(true);
  }
  expect(isOfflineTtsEngine("edge")).toBe(false);
  expect(isOfflineTtsEngine("doubao")).toBe(false);

  const items = [
    { text: "第一句。" },
    { text: "第二句。" },
    { text: "第三句。" },
    { text: "第四句。" },
    { text: "第五句。" },
    { text: "第六句。" },
  ];
  expect(buildWindowRange(items, 0, true, true)).toEqual({
    startIdx: 0,
    endIdx: 0,
    texts: ["第一句。"],
  });
  expect(buildWindowRange(items, 1, false, true)).toEqual({
    startIdx: 1,
    endIdx: 4,
    texts: ["第二句。", "第三句。", "第四句。", "第五句。"],
  });
  expect(buildWindowRange(items, 1, false, false)).toEqual({
    startIdx: 1,
    endIdx: 4,
    texts: ["第二句。", "第三句。", "第四句。", "第五句。"],
  });
  expect(buildWindowRange(items, 0, true, false)).toEqual({
    startIdx: 0,
    endIdx: 0,
    texts: ["第一句。"],
  });

  const longItems = [
    { text: "字".repeat(130) },
    { text: "词".repeat(120) },
    { text: "短句。" },
  ];
  expect(buildWindowRange(longItems, 0, false, true)).toEqual({
    startIdx: 0,
    endIdx: 0,
    texts: [longItems[0].text],
  });
});

test("extractArticleSpeechSentences handles long articles beyond 900 chars without truncation", () => {
  const body = Array.from(
    { length: 40 },
    (_, i) => `<p>这是第 ${i + 1} 段用于验证全文完整朗读不被截断的测试内容。</p>`
  ).join("");
  const sentences = extractArticleSpeechSentences(body, {
    isHtml: true,
    title: "长文测试",
    engine: "edge",
  });
  expect(sentences[0]).toBe("长文测试");
  expect(sentences.length).toBe(41);
  expect(sentences[40]).toContain("第 40 段");
});

test("speechFingerprint + progress resume matches exact content and resets when ended", () => {
  const fp = speechFingerprint("句子一\n句子二\n句子三");
  rememberTtsProgress("test:doc1", fp, 2, false);
  expect(getSavedTtsIndex("test:doc1", fp, 3)).toBe(2);
  expect(getSavedTtsIndex("test:doc1", speechFingerprint("已修改内容"), 3)).toBe(0);
  rememberTtsProgress("test:doc1", fp, 0, true);
  expect(getSavedTtsIndex("test:doc1", fp, 3)).toBe(0);
});

test("estimateWordMarks spreads duration across CJK/Latin tokens and binary searches accurately", () => {
  const marks = estimateWordMarks("细品慢读，Hello world。", 4.0);
  expect(marks.length).toBeGreaterThan(4);
  expect(marks[0].from).toBe(0);
  expect(Math.abs(marks[marks.length - 1].to - 4.0)).toBeLessThan(0.001);
  expect(markIndexAtTime(marks, 0.01)).toBe(0);
  expect(markIndexAtTime(marks, 3.99)).toBe(marks.length - 1);
});

test("ttsCatalog deduplicates and caps recent choices at 8 without credentials", () => {
  let list: unknown[] = [];
  for (let i = 0; i < 10; i++) {
    const res = prependRecentChoice(list, {
      engine: "edge",
      voice: `voice-${i}`,
    });
    list = res.list;
  }
  const normalized = normalizeRecentChoices(list);
  expect(normalized.length).toBe(8);
  expect(normalized[0].voice).toBe("voice-9");
  expect(cleanTtsChoice({ engine: "openai", voice: "coral", key: "sk-secret" })).toEqual({
    engine: "openai",
    voice: "coral",
  });
});

test("formatTtsVoiceLabel reflects actual voice instead of hardcoded label", () => {
  expect(formatTtsVoiceLabel("edge", "zh-CN-YunxiNeural")).toBe("Edge · 云希");
  expect(formatTtsVoiceLabel("edge", "zh-CN-XiaoxiaoNeural")).toBe("Edge · 晓晓");
  expect(formatTtsVoiceLabel("doubao", "zh_female_vv_uranus_bigtts")).toBe("豆包 · Vivi 2.0");
});

test("ttsPreviewTextForVoice picks concise Chinese or English sample text by voice", () => {
  expect(ttsPreviewTextForVoice("doubao", "zh_female_xiaohe_uranus_bigtts")).toBe(TTS_PREVIEW_ZH);
  expect(ttsPreviewTextForVoice("edge", "zh-CN-YunxiNeural")).toBe(TTS_PREVIEW_ZH);
  expect(ttsPreviewTextForVoice("edge", "en-US-AriaNeural")).toBe(TTS_PREVIEW_EN);
  expect(ttsPreviewTextForVoice("elevenlabs", "6WwXjDDEMyNmFG95zycZ")).toBe(TTS_PREVIEW_EN);
});

test("完整版与 Mini 可独立选择，换目录保留原存储并更新 NeuTTS 提示", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-cache-pokka-full");
  await app.press("id:tts-cache-pokka-full");
  await app.waitFor("id:tts-local-pokka-full");
  await app.press("id:tts-local-pokka-full");
  await app.waitFor("text:model:pokka-full");
  await app.waitFor("id:tts-voice-chip-auto");
  await app.press("id:tts-local-pokka");
  await app.waitFor("text:model:pokka");
  await app.press("id:tts-storage-pick");
  await app.waitFor("text:D:/Example/Sip-TTS");
  await app.waitFor("text:protocol:system");
  await app.waitFor("id:tts-cache-pokka-q8");
  await app.waitFor("text:补齐并启用 NeuTTS Mini 1 · 预计 17 MB");
  expect(app.shows("id:tts-local-pokka-full")).toBe(false);
  await app.press("id:tts-storage-reset");
  await app.waitFor("id:tts-engine-neutts");
  expect(app.shows("id:tts-storage-reset")).toBe(false);
  expect(app.shows("id:tts-cache-pokka-q8")).toBe(false);
  expect(ttsSupportsSpeedAbove2("local", "pokka-full")).toBe(false);
  expect(splitTtsPlaybackRate(2.5, "local", "pokka-full")).toEqual({ synthRate: 1, playRate: 2 });
});

test("导入本机缓存前可取消选目录，导入后保留当前引擎", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-local-manage");
  expect(app.shows("id:tts-cache-pokka-q8")).toBe(false);
  await app.press("id:tts-local-manage");
  await app.press("id:tts-remove-pokka");
  await app.press("id:tts-remove-confirm");
  await app.waitFor("text:task:delete/pokka/0");
  await app.press("id:tts-local-manage");
  await app.waitFor("id:tts-import-folder");
  await app.press("id:tts-import-folder");
  await app.waitFor("text:task:import//0");
  await app.press("id:tts-cache-pokka-q8");
  await app.waitFor("text:task:import/pokka-q8/0");
  expect(app.shows("id:tts-cache-pokka-q8")).toBe(false);
  expect(app.shows("text:saved:edge/zh-CN-YunxiNeural")).toBe(true);
});

test("取消后保留模型，确认后只删除目标并允许重新下载", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-local-manage");
  expect(app.shows("id:tts-remove-pokka")).toBe(false);
  await app.press("id:tts-local-manage");
  await app.waitFor("id:tts-remove-pokka");
  await app.press("id:tts-remove-pokka");
  await app.press("id:tts-remove-cancel");
  expect(app.shows("id:tts-remove-pokka")).toBe(true);
  expect(app.shows("text:task:/0")).toBe(true);
  await app.press("id:tts-remove-pokka");
  await app.press("id:tts-remove-confirm");
  await app.waitFor("text:task:delete/pokka/0");
  expect(app.shows("id:tts-remove-pokka")).toBe(false);
  expect(app.shows("id:tts-remove-kokoro")).toBe(true);
  expect(app.shows("text:saved:edge/zh-CN-YunxiNeural")).toBe(true);
  await app.press("id:tts-local-manage");
  await app.press("id:tts-local-pokka");
  await app.waitFor("text:task:start/pokka/1");
});

test("退出管理后清空待确认项，删完最后一个模型恢复选择界面", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-local-manage");
  await app.press("id:tts-local-manage");
  await app.press("id:tts-remove-pokka");
  await app.press("id:tts-local-manage");
  await app.press("id:tts-local-manage");
  expect(app.shows("id:tts-remove-confirm")).toBe(false);
  for (const id of ["neutts", "kokoro", "pokka"]) {
    await app.press("id:tts-remove-" + id);
    await app.press("id:tts-remove-confirm");
    await app.waitFor("text:task:delete/" + id + "/0");
  }
  await app.waitFor("id:tts-local-pokka");
  expect(app.shows("id:tts-local-manage")).toBe(false);
});

test("删除当前本机模型后使用系统朗读，不自动选择其他模型", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-local-pokka");
  await app.press("id:tts-local-pokka");
  await app.waitFor("text:protocol:local");
  await app.press("id:tts-local-manage");
  await app.press("id:tts-remove-pokka");
  await app.press("id:tts-remove-confirm");
  await app.waitFor("text:protocol:system");
  expect(app.shows("id:tts-remove-kokoro")).toBe(true);
});

test("删除 NeuTTS 失败可重试，成功后恢复下载入口", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-engine-neutts");
  await app.press("id:tts-engine-neutts");
  await app.waitFor("text:saved:neutts/wei");
  await app.press("id:damaged");
  await app.press("id:tts-local-manage");
  await app.press("id:tts-remove-neutts");
  await app.press("id:tts-remove-confirm");
  await app.waitFor("text:task:delete/neutts/0");
  expect(app.shows("id:tts-remove-confirm")).toBe(true);
  await app.press("id:damaged");
  await app.press("id:tts-remove-confirm");
  await app.waitFor("id:neu-download");
  await app.waitFor("text:protocol:system");
  await app.press("id:tts-local-manage");
  expect(app.shows("id:tts-engine-neutts")).toBe(false);
});

test("旧模型下载和取消不改写当前朗读偏好", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-local-more");
  await app.press("id:tts-local-more");
  await app.press("id:tts-local-melo");
  await app.waitFor("text:task:start/melo/1");
  await app.press("id:tts-local-more");
  await app.press("id:tts-local-melo");
  await app.waitFor("text:task:cancel/melo/0");
  expect(app.shows("text:saved:edge/zh-CN-YunxiNeural")).toBe(true);
  expect(app.shows("id:tts-local-melo")).toBe(false);
});

test("只展开轻量模型和已下载项，切换时保存模型与对应音色", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-engine-neutts");
  expect(app.shows("id:tts-local-pokka")).toBe(true);
  expect(app.shows("id:tts-local-kokoro")).toBe(true);
  expect(app.shows("id:tts-local-melo")).toBe(false);
  await app.press("id:tts-local-more");
  await app.waitFor("id:tts-local-melo");
  await app.press("id:tts-local-more");
  await app.press("id:tts-local-pokka");
  await app.waitFor("text:model:pokka");
  await app.waitFor("text:saved:local/auto");
  await app.press("id:tts-voice-chip-en-us-m");
  await app.waitFor("text:preview:local/en-us-m");
  await app.waitFor("text:saved:local/en-us-m");
  await app.press("id:tts-local-kokoro");
  await app.waitFor("text:model:kokoro");
  await app.waitFor("text:saved:local/zf_001");
  expect(app.shows("id:tts-voice-chip-auto")).toBe(false);
  expect(app.shows("id:tts-voice-chip-zm_009")).toBe(true);
});

test("NeuTTS 首次下载，校验后自动保存 Wei", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:missing");
  await app.press("id:missing");
  await app.waitFor("id:neu-download");
  await app.press("id:neu-download");
  await app.waitFor("text:saved:neutts/wei");
  await app.waitFor("id:tts-engine-neutts");
});

test("NeuTTS 校验失败保留原引擎，重试成功再启用", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:missing");
  await app.press("id:missing");
  await app.press("id:damaged");
  await app.press("id:neu-download");
  await app.waitFor("text:安装失败，请检查网络和存储空间后重试");
  await app.waitFor("text:saved:edge/zh-CN-YunxiNeural");
  await app.press("id:damaged");
  await app.press("id:neu-download");
  await app.waitFor("text:saved:neutts/wei");
});

test("NeuTTS 本机可用时排首位。保留显式选择，切换时使用独立音色", async () => {
  expect(ttsRecommendation("neutts") < ttsRecommendation("deepseek")).toBe(true);
  expect(TTS_VOICE_CATALOG.neutts.voices.map(v => v.id)).toEqual(["wei", "mei", "hao"]);
  expect(ttsVoiceId("neutts", "joe")).toBe("wei");
  expect(getTtsModelOptions("neutts", "").length).toBe(0);
  expect(chunkingForEngine("neutts").maxLength).toBe(120);
  expect(chunkingForEngine("neutts").clauses).toBe(false);
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("text:saved:edge/zh-CN-YunxiNeural");
  await app.press("id:tts-engine-neutts");
  await app.waitFor("text:saved:neutts/wei");
  await app.waitFor("text:preview:neutts/wei");
  for (const id of ["mei", "hao"]) {
    await app.press("id:tts-voice-chip-" + id);
    await app.waitFor("text:preview:neutts/" + id);
    await app.waitFor("text:saved:neutts/" + id);
  }
});

test("M5 使用手机端五个预设，不把版本号暴露成模型选项", () => {
  const voices = TTS_VOICE_CATALOG.m5.voices;
  expect(voices.map(v => v.id).join(",")).toBe("joe,yun,night,yuan,qing");
  expect(voices[0].label).toBe("向阳乔木");
  expect(new Set(voices.map(v => v.label)).size).toBe(5);
  expect(getTtsModelOptions("m5", "0718f4d8").length).toBe(0);
  expect(ttsPreviewTextForVoice("m5", "joe")).toBe("傍晚，雨停了。我沿着河边的小路，走进一家旧书店。");
  expect(chunkingForEngine("m5").maxLength).toBe(120);
  expect(chunkingForEngine("m5").clauses).toBe(false);
});

test("Mac 已有设置保持原样，手动选择 M5 后逐个试听并保存五个音色", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("text:saved:edge/zh-CN-YunxiNeural");
  await app.press("id:speech-highlight");
  await app.waitFor("text:highlight:false");
  await app.press("id:speech-highlight");
  await app.waitFor("text:highlight:true");
  await app.press("id:tts-engine-m5");
  await app.waitFor("text:saved:m5/joe");
  await app.waitFor("text:preview:m5/joe");
  expect(app.shows("text:自定义音色 ID")).toBe(false);
  for (const id of ["yun", "night", "yuan", "qing"]) {
    await app.press("id:tts-voice-chip-" + id);
    await app.waitFor("text:preview:m5/" + id);
    await app.waitFor("text:saved:m5/" + id);
  }
});

test('中文语境按含义读数字，英文、日文和地址保持原样', () => {
  for (const [raw,spoken] of [
    ['今天读了128页。','今天读了一百二十八页。'],
    ['2026年增长12.5%。','二零二六年增长百分之十二点五。'],
    ['金额1,299元。','金额一千二百九十九元。'],
    ['从2026-12-28开始。','从二零二六年十二月二十八日开始。'],
    ['版本v1.2.3','版本一点二点三'],
    ['价格￥34.50。','价格三十四点五零元。'],
    ['电话138-1234-5678','电话一三八一二三四五六七八'],
    ['验证码001208','验证码零零一二零八'],
    ['早上08:05，体重62kg。','早上八点零五分，体重六十二千克。'],
    ['读了１０００１页。','读了一万零一页。'],
    ['访问https://example.org/a1','访问https://example.org/a1'],
    ['The total is 12.5%.','The total is 12.5%.'],
    ['これは第3章です。','これは第3章です。'],
  ]) for (const engine of ["system","m5","edge","local","openai"]) expect(speechPlan(raw,engine).spoken).toBe(spoken)
  expect(speechPlan('读PDF文件。','m5').spoken).toBe('读 P D F，文件。')
  expect(speechPlan('读PDF文件。').spoken).toBe('读 PDF 文件。')
  expect(speechPlan('用GitHub查看README。','m5').spoken).toBe('用 GitHub 查看 Read Me。')
  expect(speechPlan('苹果发布了M5芯片。','m5').spoken).toBe('苹果发布了 M，五芯片。')
  expect(speechPlan('用AI工具','system').spoken).toBe('用 A I 工具')
  expect(speechCut('甲乙丙12.5%增长',5)).toBe(3)
  expect(speechCut('甲乙GitHub平台',5)).toBe(2)
  expect(speechCut('甲乙𠮷山',3)).toBe(2)
  expect(speechCut('第一句。第二句。',96)).toBe(4)
})

test("Speech Compiler 严格白名单净化怪异字符、折叠圈号并正确声明脚本能力", () => {
  expect(compileSpeech("※", "mili")).toEqual({ kind: "pause", ms: 420 });
  expect(compileSpeech("***", "pokka")).toEqual({ kind: "pause", ms: 420 });
  expect(compileSpeech("---", "neutts")).toEqual({ kind: "pause", ms: 420 });
  expect(compileSpeech("😀✨", "mili")).toEqual({ kind: "pause", ms: 420 });
  expect(speechPlan("她头脑一热※决定写小说★。", "mili").spoken).toBe("她头脑一热 决定写小说。");
  expect(speechPlan("第⑭章", "mili").spoken).toBe("第十四章");

  const en = compileSpeech("Hello world from English.", "mili");
  expect(en.kind).toBe("speak");
  if (en.kind === "speak") {
    expect(engineSupportsScripts("mili", en.scripts, en.spoken)).toBe(true);
    expect(engineSupportsScripts("pokka", en.scripts, en.spoken)).toBe(true);
    expect(engineSupportsScripts("neutts", en.scripts, en.spoken)).toBe(true);
    expect(engineSupportsScripts("system", en.scripts, en.spoken)).toBe(true);
  }
  const ja = compileSpeech("これは日本語です。", "pokka");
  expect(ja.kind).toBe("speak");
  if (ja.kind === "speak") {
    expect(engineSupportsScripts("pokka", ja.scripts, ja.spoken)).toBe(true);
    expect(engineSupportsScripts("mili", ja.scripts, ja.spoken)).toBe(false);
    expect(engineSupportsScripts("neutts", ja.scripts, ja.spoken)).toBe(false);
  }

  // buildWindowRange 在不支持脚本的句子前停住，避免整组中文被拖去系统语音
  const win = buildWindowRange(
    [
      { text: "第一句中文。" },
      { text: "これは日本語です。" },
      { text: "第三句中文。" },
    ],
    0,
    false,
    true,
    "mili"
  );
  expect(win.texts).toEqual(["第一句中文。"]);
  expect(win.endIdx).toBe(0);
})

test("内置 MiliTTS v0.3.1 在无 NeuTTS 时作为默认开箱朗读，且支持双语试听文案", () => {
  expect(ttsPreviewTextForVoice("local", "suqing")).toContain("Welcome to Sip");
  const prev = unifiedSettings();
  try {
    unifiedSettings.set({
      sip: {} as never,
      providers: [],
      asrPresets: [],
      localModels: [],
      subcast: { ttsEngine: "", ttsVoice: "" },
      neuttsSupported: true,
      neuttsInstalled: false,
      localTts: {
        supported: true,
        runtime: false,
        models: [
          { id: "mili", installed: true, bundled: true, bytes: 8_458_272 },
          { id: "pokka", installed: false, bytes: 142_299_969 },
        ],
      },
      ttsPresets: [
        { id: "edge", name: "Edge", group: "cloud", protocol: "edge", voice: "zh-CN-YunxiNeural", baseUrl: "", model: "", needsKey: false, hasKey: false },
      ],
    });
    expect(resolveActiveTtsProfile()).toEqual({
      engine: "local",
      protocol: "local",
      model: "mili",
      voice: "suqing",
    });

    // 若既无 NeuTTS 也无 MiliTTS，则回退系统音色
    unifiedSettings.set({
      ...unifiedSettings()!,
      localTts: { supported: true, runtime: false, models: [{ id: "mili", installed: false, bytes: 8_458_272 }] },
    });
    expect(resolveActiveTtsProfile().protocol).toBe("system");
  } finally {
    unifiedSettings.set(prev);
  }
})

test("双语按段号匹配重复原文，缺译文不向语音服务发送原文", () => {
  const blocks = ["Hello there.", "Missing.", "Hello there."].map(plainText=>({kind:"paragraph",plainText,translatable:true}));
  const zh = articleSpeechBlocks(blocks,{"Hello there.":"你好。再见。"},true,"edge");
  expect(zh.missing).toBe(1);
  expect(zh.rows.map(r=>r.block)).toEqual([0,0,2,2]);
  expect(zh.rows.map(r=>r.text).join("")).toBe("你好。再见。你好。再见。");
  expect(articleSpeechBlocks(blocks,{},false,"m5").rows.map(r=>r.text)).toEqual(blocks.map(b=>b.plainText));
  expect(splitSpeechSentences("价格1,299元，增长12.5%。",chunkingForEngine("m5"))).toEqual(["价格1,299元，增长12.5%。"]);
});

test("云端推荐顺序、配置入口和 DeepSeek 音色", async () => {
  expect(["m5", "doubao", "edge", "deepseek"].sort((a,b) => ttsRecommendation(a) - ttsRecommendation(b)))
    .toEqual(["deepseek", "doubao", "m5", "edge"]);
  for (const id of ["deepseek", "doubao", "mimo", "openai", "qwen", "siliconflow", "minimax", "elevenlabs"]) {
    expect(TTS_VOICE_CATALOG[id].keyUrl?.startsWith("https://")).toBe(true);
    expect(TTS_VOICE_CATALOG[id].docsUrl?.startsWith("https://")).toBe(true);
  }
  const official = "https://api.deepseek.com/v1";
  expect(modelKeyUrl("deepseek", official, official)).toBe(TTS_VOICE_CATALOG.deepseek.keyUrl);
  expect(modelKeyUrl("deepseek", "https://relay.example/v1", official)).toBe(undefined);
  expect(asrKeyUrl("doubao")).toBe(TTS_VOICE_CATALOG.doubao.keyUrl);
  expect(ttsVoiceId("deepseek", "Tide")).toBe("tide");
  expect(ttsVoiceId("deepseek", "zh-CN-YunxiNeural")).toBe("stella");
  expect(TTS_VOICE_CATALOG.deepseek.voices.map(v => v.id)).toEqual(["stella","tide"]);
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.press("id:tts-engine-deepseek");
  await app.waitFor("text:preview:deepseek/stella");
  await app.waitFor("text:复用转写密钥");
  await app.waitFor("id:tts-get-key");
  await app.waitFor("id:tts-docs");
  await app.press("id:tts-switch-key");
  await app.waitFor("text:正在使用朗读专用密钥");
  await app.press("id:tts-switch-key");
  await app.waitFor("text:复用转写密钥");
  expect(app.shows("text:自定义音色 ID")).toBe(false);
  for (const id of ["tide", "stella"]) {
    await app.press("id:tts-voice-chip-" + id);
    await app.waitFor("text:preview:deepseek/" + id);
    await app.waitFor("text:saved:deepseek/" + id);
  }
});

test("朗读设置移除顶部独立试听条，播放中点击音色自动暂停旧朗读，切模型无记忆自动试听首音色且有记忆时不重播", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  expect(app.shows("text:试听朗读")).toBe(false);
  await app.press("id:simulate-playing");
  await app.waitFor("text:tts:playing");
  await app.press("id:tts-local-pokka");
  await app.waitFor("text:tts:paused");
  await app.waitFor("text:preview:local/auto");
  await app.waitFor("text:previewCount:1");
  await app.press("id:tts-voice-chip-zh");
  await app.waitFor("text:preview:local/zh");
  await app.waitFor("text:previewCount:2");
  // 再次点击当前正在试听/加载的芯片应停止试听而不重复发起请求
  await app.press("id:tts-voice-chip-zh");
  await app.wait(80);
  expect(app.shows("text:previewCount:2")).toBe(true);
  // 首次切到无记忆的 kokoro，默认选首个音色 zf_001 并自动试听
  await app.press("id:tts-local-kokoro");
  await app.waitFor("text:preview:local/zf_001");
  await app.waitFor("text:previewCount:3");
  // 切回已有记忆的 pokka，恢复 zh 且不再重复自动试听
  await app.press("id:tts-local-pokka");
  await app.waitFor("text:saved:local/zh");
  await app.wait(80);
  expect(app.shows("text:previewCount:3")).toBe(true);
});

test("桌面与移动端共享 TTS 音色目录与名称保持完整一致", () => {
  expect(TTS_VOICE_CATALOG.mimo.voices.map((v) => v.id)).toEqual([
    "mimo_default", "冰糖", "茉莉", "苏打", "白桦", "Mia", "Chloe", "Milo", "Dean",
  ]);
  expect(TTS_VOICE_CATALOG.doubao.voices.length).toBe(11);
  expect(TTS_VOICE_CATALOG.doubao.voices.find((v) => v.id === "zh_male_liufei_uranus_bigtts")?.label)
    .toBe("刘飞 2.0（资讯男声）");
  expect(TTS_VOICE_CATALOG.openai.voices.length).toBe(11);
  expect(TTS_VOICE_CATALOG.deepseek.voices.map((v) => [v.id, v.label])).toEqual([
    ["stella", "Stella（温柔自然女声）"],
    ["tide", "Tide（清晰沉稳男声）"],
  ]);
  expect(localVoices("mili").map((v) => [v.id, v.label])).toEqual([
    ["suqing", "苏晴（温润女声）"],
    ["linxi", "林溪（清亮女声）"],
    ["luchuan", "陆川（沉稳男声）"],
  ]);
  expect(localVoices("pokka").length).toBe(5);
  expect(formatTtsVoiceLabel("local", "suqing")).toBe("MiliTTS · 苏晴");
  expect(formatTtsVoiceLabel("mimo", "冰糖")).toBe("小米 MiMo · 冰糖");
  expect(formatTtsVoiceLabel("doubao", "zh_male_liufei_uranus_bigtts")).toBe("豆包 · 刘飞 2.0");
});

test("自定义协议切换驱动模型目录、连接测试与保存回读", async () => {
  using app = await open("./CustomProvider.tsx", { locale: "zh-CN", height: 2900 });
  await app.press("id:ai-provider-custom");
  await app.press("id:settings-tab-anthropic");
  await app.press("text:拉取模型列表");
  await app.waitFor("text:catalog:anthropic");
  await app.press("id:ai-test-provider");
  await app.waitFor("text:test:anthropic");
  await app.waitFor("text:saved:anthropic");
  await app.press("id:settings-tab-openai");
  await app.press("id:ai-test-provider");
  await app.waitFor("text:test:openai");
  await app.waitFor("text:saved:openai");
});

test("sipTts 保留 follow:false 且在关闭跟随时仍触发跨章续读回调", () => {
  let needed = 0;
  try {
    sipTts.start({
      ownerId: "test-book-follow",
      items: [{ text: "最后一句话。", page: 1, cfi: "c1" }],
      index: 0,
      paused: true,
      follow: false,
      callbacks: {
        hasNextSection: () => true,
        onNeedNextSection: () => {
          needed += 1;
        },
      },
    });
    expect(sipTts.follow()).toBe(false);
    // Simulate chapter end transition by invoking internal playCurrent past last item.
    sipTts.index.set(1);
    const ctrl = sipTts as unknown as { playCurrent: (gen: number) => Promise<void>; generation: number };
    void ctrl.playCurrent(ctrl.generation);
    expect(needed).toBe(1);
  } finally {
    sipTts.stop("test-book-follow");
  }
});

test("formatTtsVoiceLabel and ttsPreviewKey distinguish Pokka Mini vs Pokka Q8", () => {
  const autoShort = localVoices("pokka")[0].label.split("（")[0].split("(")[0].trim();
  expect(formatTtsVoiceLabel("local", "auto", [], "pokka")).toBe(`Pokka Mini · ${autoShort}`);
  expect(formatTtsVoiceLabel("local", "auto", [], "pokka-full")).toBe(`Pokka Q8 · ${autoShort}`);
  expect(ttsPreviewKey({ engine: "local", voice: "auto", model: "pokka" })).toBe("local:pokka:auto");
  expect(ttsPreviewKey({ engine: "local", voice: "auto", model: "pokka-full" })).toBe("local:pokka-full:auto");
  expect(ttsPreviewKey({ engine: "doubao", voice: "zh_female_vv_uranus_bigtts" })).toBe("doubao:zh_female_vv_uranus_bigtts");
});

test("buildTtsEngineGroups separates cloud and flattened installed local models", () => {
  const prev = unifiedSettings();
  try {
    const unconfiguredCloud = (id: string) => ({
      id,
      name: id,
      protocol: id,
      voice: "",
      group: "cloud" as const,
      baseUrl: "",
      model: "",
      needsKey: true,
      hasKey: false,
    });
    unifiedSettings.set({
      sip: sipSettings(),
      providers: [],
      asrPresets: [],
      localModels: [],
      subcast: { ttsEngine: "local", ttsVoice: "auto" },
      localTts: {
        supported: true,
        runtime: true,
        models: [
          { id: "mili", installed: true, bytes: 100 },
          { id: "pokka", installed: true, bytes: 100 },
          { id: "pokka-full", installed: false, bytes: 100 },
          { id: "kokoro", installed: true, bytes: 100 },
        ],
      },
      ttsPresets: [
        { id: "neutts", name: "NeuTTS Mini 1", protocol: "neutts", voice: "wei", group: "local", baseUrl: "", model: "", needsKey: false, hasKey: false },
        { id: "m5", name: "M5", protocol: "m5", voice: "joe", group: "local", baseUrl: "", model: "", needsKey: false, hasKey: false },
        { id: "deepseek", name: "DeepSeek", protocol: "deepseek", voice: "stella", group: "cloud", baseUrl: "", model: "", needsKey: true, hasKey: true },
        unconfiguredCloud("doubao"),
        unconfiguredCloud("mimo"),
        unconfiguredCloud("openai"),
        unconfiguredCloud("qwen"),
        unconfiguredCloud("siliconflow"),
        unconfiguredCloud("minimax"),
        unconfiguredCloud("elevenlabs"),
        unconfiguredCloud("custom"),
        { id: "edge", name: "Edge 在线语音", protocol: "edge", voice: "zh-CN-YunxiNeural", group: "cloud", baseUrl: "", model: "", needsKey: false, hasKey: true },
      ],
    });
    const groups = buildTtsEngineGroups();
    expect(groups.localChips.map((c) => c.label)).toEqual([
      "Pokka Mini",
      "MiliTTS",
      "Kokoro",
      "NeuTTS Mini",
      "M5",
      "系统语音",
    ]);
    expect(groups.cloudReady.map((c) => c.key)).toEqual(["deepseek", "edge"]);
    expect(groups.cloudUnconfigured.map((c) => c.key)).toEqual([
      "doubao",
      "mimo",
      "openai",
      "qwen",
      "siliconflow",
      "minimax",
      "elevenlabs",
      "custom",
    ]);
    expect(chipKeyForProfile({ engine: "local", model: "mili" })).toBe("local:mili");
  } finally {
    unifiedSettings.set(prev);
  }
});

test("sipTts.selectAndAudition previews when idle and toggles stop while keeping selected profile", () => {
  const prevProfile = sipTts.profile();
  try {
    sipTts.stop();
    const prof = { engine: "local", model: "mili", voice: "suqing" };
    sipTts.selectAndAudition(prof, "试听文本");
    expect(sipTts.ownerId()).toBe("__tts_preview__");
    expect(sipTts.previewingVoice()).toBe("local:mili:suqing");
    expect(sipTts.profile().voice).toBe("suqing");
    expect(sipTts.profile().model).toBe("mili");
    sipTts.selectAndAudition(prof, "试听文本");
    expect(sipTts.ownerId()).toBe(null);
    expect(sipTts.previewingVoice()).toBe(null);
    expect(sipTts.profile().voice).toBe("suqing");
    expect(sipTts.profile().model).toBe("mili");
  } finally {
    sipTts.stop();
    sipTts.profile.set(prevProfile);
  }
});
