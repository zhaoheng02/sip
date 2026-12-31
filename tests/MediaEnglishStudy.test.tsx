/**
 * [INPUT]: mediaEnglishStudy、youtubePlayer、PlaybackControls 与 safeAudioDispose 模块。
 * [OUTPUT]: 验证中英文混合字幕识别门禁、离线生词释义胶囊排序去重、大文稿采样窗口、YouTube 原生 CC 卸载与跳转防回弹守卫、精听慢速 0.8×/0.9× 与音频延迟安全释放。
 * [POS]: 守护视频与播客英语学习叠加能力及 macOS 13 崩溃免疫基线。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import type { AudioPlayer } from "nsh";
import { LEARNER_LISTENING_RATES, PLAYBACK_RATES } from "../src/components/PlaybackControls";
import {
  buildScannedWordLookup,
  buildTranscriptScanSample,
  buildWordHighlightKindMap,
  extractSentenceGlossWords,
  formatVideoSubtitlePillLabel,
  isEnglishLearningTranscript,
  isPrimarilyChineseTranscript,
  lookupEnglishWordForm,
} from "../src/utils/mediaEnglishStudy";
import { safeDisposeAudioPlayer } from "../src/utils/safeAudioDispose";
import { buildYoutubeEmbedHtml } from "../src/utils/youtubePlayer";

test("中文技术字幕（含 Agent/Codex 等英文术语）识别为中文稿，不误触外文待译横幅", () => {
  const cnTech = [
    { text: "几百个 Agent 一起长时间协作这样的系统内部是怎么设计的？" },
    { text: "先来说一下 Codex 和 Harness 的整体系统架构。" },
    { text: "一个能连续跑一周的系统可以分成四层。" },
  ];
  expect(isPrimarilyChineseTranscript(cnTech)).toBe(true);
  expect(isEnglishLearningTranscript(cnTech)).toBe(false);

  const enVideo = [
    { text: "The only way for you to understand English speakers in the wild is to listen." },
    { text: "Today we are going to explore recursive self-improvement and autonomous systems." },
  ];
  expect(isPrimarilyChineseTranscript(enVideo)).toBe(false);
  expect(isEnglishLearningTranscript(enVideo)).toBe(true);
});

test("生词本词汇优先于等级难词，仅凭原型词根即可召回屈折词形并保留句内原词形态", () => {
  // 真实后端 scan_difficult_words 按 lemma 去重，仅返回首次出现的原型词条
  const scanned = [
    {
      surface: "collaborate",
      lemma: "collaborate",
      kind: "difficult" as const,
      ipa: "/kəˈlæbəreɪt/",
      meaning: "v. 协作，合作",
      tagLabel: "六级",
      rank: 3200,
    },
    {
      surface: "vulnerability",
      lemma: "vulnerability",
      kind: "difficult" as const,
      ipa: "/ˌvʌlnərəˈbɪləti/",
      meaning: "n. 漏洞；脆弱性",
      tagLabel: "托福",
      rank: 5400,
    },
    {
      surface: "autonomous",
      lemma: "autonomous",
      kind: "vocab" as const,
      ipa: "/ɔːˈtɒnəməs/",
      meaning: "adj. 自主的；自治的",
      tagLabel: "托福",
      rank: 4800,
    },
    {
      surface: "resilience",
      lemma: "resilience",
      kind: "difficult" as const,
      ipa: "/rɪˈzɪliəns/",
      meaning: "n. 韧性；恢复力",
      tagLabel: "GRE",
      rank: 6100,
    },
  ];
  const lookup = buildScannedWordLookup(scanned);
  const hlMap = buildWordHighlightKindMap(scanned);
  expect(lookupEnglishWordForm(hlMap, "autonomously")).toBe("vocab");
  expect(lookupEnglishWordForm(hlMap, "Collaborating")).toBe("difficult");
  expect(lookupEnglishWordForm(hlMap, "collaborated")).toBe("difficult");
  expect(lookupEnglishWordForm(hlMap, "vulnerabilities")).toBe("difficult");

  const glosses = extractSentenceGlossWords(
    "Collaborating with autonomous agents fixes hidden vulnerabilities and builds resilience.",
    lookup,
    4
  );
  // 生词本词条排第一，仅存 lemma 的 collaborating / vulnerabilities 均被精准屈折匹配并保留句内原词形态
  expect(glosses.map((g) => g.lemma)).toEqual([
    "autonomous",
    "collaborate",
    "vulnerability",
    "resilience",
  ]);
  expect(glosses[1].surface).toBe("Collaborating");
  expect(glosses[2].surface).toBe("vulnerabilities");
});

test("长视频与万句字幕生词扫描按当前播放位置滑动切片，避免 100 词上限截断后半程", () => {
  const normal = Array.from({ length: 220 }, (_, i) => ({
    text: `Sentence number ${i} about building reliable software systems.`,
  }));
  const normalSample = buildTranscriptScanSample(normal, 15);
  expect(normalSample.key).toBe("all:220");

  const longPodcast = Array.from({ length: 800 }, (_, i) => ({
    text: `Long podcast segment ${i} with detailed English commentary on distributed systems craftsmanship.`,
  }));
  const earlyWin = buildTranscriptScanSample(longPodcast, 20);
  const lateWin = buildTranscriptScanSample(longPodcast, 620);
  expect(earlyWin.key.startsWith("win:")).toBe(true);
  expect(lateWin.key.startsWith("win:")).toBe(true);
  expect(earlyWin.key !== lateWin.key).toBe(true);
  expect(lateWin.text.includes("segment 620")).toBe(true);
  expect(lateWin.text.length).toBeLessThanOrEqual(15_000);
});

test("YouTube 内嵌模板启用 onApiChange 卸载原生 CC 字幕与 650ms 跳转防回弹守卫", () => {
  const html = buildYoutubeEmbedHtml("dQw4w9WgXcQ", 30, true, 1.0);
  expect(html.includes("onApiChange")).toBe(true);
  expect(html.includes("hideCaptions()")).toBe(true);
  expect(html.includes("seekGuardUntil")).toBe(true);
  expect(html.includes("cc_load_policy")).toBe(true);
});

test("播放器字幕胶囊文案与精听慢速预设准确一致", () => {
  expect([...PLAYBACK_RATES]).toEqual([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3]);
  expect([...LEARNER_LISTENING_RATES]).toEqual([0.8, 0.9]);
  expect(
    formatVideoSubtitlePillLabel({ narrow: false, overlayOn: true, mode: "bilingual", order: "orig-first" })
  ).toBe("英中双语");
  expect(
    formatVideoSubtitlePillLabel({ narrow: false, overlayOn: true, mode: "en", order: "zh-first" })
  ).toBe("仅英文");
  expect(
    formatVideoSubtitlePillLabel({ narrow: false, overlayOn: false, mode: "bilingual" })
  ).toBe("字幕关");
});

test("safeDisposeAudioPlayer 立即暂停并异步释放，避免 CoreMedia 回调栈内同步析构崩溃", async () => {
  let paused = 0;
  let disposed = 0;
  const fake = {
    pause() {
      paused += 1;
    },
    dispose() {
      disposed += 1;
    },
  } as unknown as AudioPlayer;

  safeDisposeAudioPlayer(fake);
  safeDisposeAudioPlayer(fake); // 幂等防重入
  expect(paused).toBe(1);
  expect(disposed).toBe(0);
  await new Promise((r) => setTimeout(r, 700));
  expect(disposed).toBe(1);
});

test("UI 端到端：中文原片不弹待译横幅，切英文双语轨后支持 0.8× 慢放、双语/仅英菜单、生词等级与语法拆解", async () => {
  using app = await open("./Player.tsx", { platform: "macos", locale: "zh-CN" });
  await app.setViewport(1380, 860);
  await app.waitFor("id:video-surface");

  // 1. 初始中文原片不出现误导性的「暂无中文对照」横幅
  expect(app.shows("text:暂无中文对照")).toBe(false);

  // 2. 播放器倍速菜单一键切到 0.8× 精听慢速
  await app.press("id:media-rate");
  await app.waitFor("id:media-rate-0.8");
  await app.press("id:media-rate-0.8");
  await app.waitFor("text:0.8×");

  // 3. 播放器字幕模式面板切换 英中双语 / 仅英文
  await app.press("id:video-subtitle-mode-btn");
  await app.waitFor("id:video-subtitle-mode-popover");
  await app.press("id:video-sub-order-orig-first");
  await app.waitFor("text:英中双语");
  await app.press("id:video-sub-opt-en");
  await app.waitFor("text:仅英文");
  await app.press("id:video-subtitle-mode-btn");
  await app.waitFor("id:video-sub-opt-bilingual");
  await app.press("id:video-sub-opt-bilingual");
  await app.waitFor("text:英中双语");

  // 4. 切换到英文双语字幕轨，验证顶栏「双语 / 生词」与句内「语法拆解」
  await app.press("id:sub-more");
  await app.waitFor("id:sub-source");
  await app.press("id:sub-source");
  await app.press("id:study-tracks");
  await app.waitFor("text:en · 官方字幕");
  await app.press("text:en · 官方字幕");
  await app.waitFor("id:subtitle-words-0");
  await app.waitFor("id:sub-bilingual-mode");
  await app.waitFor("id:sub-vocab-level");

  await app.press("id:sub-vocab-level");
  await app.waitFor("id:sub-vocab-menu");
  await app.press("id:sub-vocab-opt-toefl_ielts");
  await app.waitFor("text:托福/雅思");

  await app.press("id:subtitle-line-0");
  await app.waitFor("id:syntax-0");
  await app.press("id:syntax-0");
  await app.waitFor("id:sentence-analysis-dialog");
});
