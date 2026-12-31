/**
 * [INPUT]: 中文界面断言指定 zh-CN。Player.tsx 的视频窗口及转写模型清单。
 * [OUTPUT]: 核对字幕跟随、滚轮与校准时间。核对单集菜单顶部标为已看/未看切换、对齐、分组与导出入口。验证视频只展示画面叠加开关，隐藏音频和桌面字幕开关。验证无译文时仅开放原文导出。验证万行双语轨换源、滚动、搜索、引用、校订和导出。验证恢复和切回字幕。验证引擎重选、暂停、继续、停止、全屏往返、独立倍速、精读跳句与模型选择。
 * [POS]: 覆盖原生播放器入口，不访问视频站点。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {open, test, expect} from "nsh/test";
import {citeTimes, matches, missing, playbackTime, serialize, stamps} from "../src/store/study";
import type {EpisodeDetail} from "../src/types";
import {subtitleAt} from "../src/store/playback";
import {extractWheelDelta, resolveTranscriptFollowTarget} from "../src/utils/scrollFollowIntent";
import {segmentProgress} from "../src/utils/subtitlePieces";
import {recognition, COHERE_ID} from "../src/store/transcription";
import {
  buildYoutubeCmdScript,
  buildYoutubeEmbedHtml,
  buildYoutubeEmbedUrl,
  isValidYoutubeId,
  isYoutubeBotCheckError,
  nextNativeStreamMode,
  parseYoutubeEmbedMessage,
  shouldPreferEmbed,
  toLocalhostUrl,
  youtubeErrorMessage,
} from "../src/utils/youtubePlayer";
import type {UnifiedSettings} from "../src/types";
test("本机选择不影响云端，缺少密钥时回到已安装模型",()=>{
  const s={subcast:{asrModel:"qwen3-asr-0.6b",asrLanguage:"en",asrEngine:"cloud"},
    localModels:[{id:"qwen3-asr",installed:true,name:"Qwen3"},{id:COHERE_ID,installed:true,name:"Cohere"}],
    asrPresets:[{id:"cloud",needsKey:true,hasKey:true,name:"cloud"}]} as unknown as UnifiedSettings;
  expect(recognition(s).engine).toBe("cloud");
  expect(recognition(s,"local").model).toBe("qwen3-asr");
  expect(recognition(s,"local:"+COHERE_ID).language).toBe("en");
  s.useCohere=true;
  expect(recognition(s).model).toBe(COHERE_ID);
  expect(recognition(s,"cloud").model).toBe("qwen3-asr");
  s.useCohere=false;
  s.asrPresets[0].hasKey=false;
  expect(recognition(s).unavailable).toBe(true);
  expect(recognition(s).engine).toBe("local");
});
test("单集更多按播放、字幕、导出分组，导出打开字幕面板", async () => {
  using app = await open("./Player.tsx", { platform: "macos", locale: "zh-CN" });
  await app.setViewport(1080, 720);
  await app.waitFor("id:episode-more");
  await app.press("id:episode-more");
  await app.waitFor("text:播放队列与定时停止");
  await app.waitFor("id:episode-menu-watched");
  expect(app.shows("text:标为已看")).toBe(true);
  const queue = app.layout("text:播放队列与定时停止")!;
  const source = app.layout("text:字幕来源与补译")!;
  const copy = app.layout("text:复制完整字幕文稿")!;
  expect(queue.x).toBe(source.x);
  expect(queue.x).toBe(copy.x);
  expect(source.y).toBeGreaterThan(app.layout("text:节目章节")!.y);
  expect(copy.y).toBeGreaterThan(source.y);
  expect(app.layout("text:导出字幕")!.y).toBeGreaterThan(copy.y);
  await app.press("id:episode-menu-watched");
  await app.waitFor("text:已标为已看");
  await app.press("id:episode-more");
  await app.waitFor("text:标为未看");
  await app.press("text:导出字幕");
  await app.waitFor("id:study-export");
  expect(app.shows("id:popup-content")).toBe(false);
});
test("视频 · 仅展示画面叠加字幕设置，不加载音频下方字幕",async()=>{
  using app=await open("./Player.tsx",{platform:"macos",locale:"zh-CN"});
  await app.setViewport(1380,860);
  await app.waitFor("id:video-surface");
  expect(app.shows("id:audio-subtitles")).toBe(false);
  expect(app.shows("id:audio-subtitle-toggle")).toBe(false);
  expect(app.shows("id:desktop-subtitle-toggle")).toBe(false);
  await app.press("label:伴读排版设置");
  await app.waitFor("id:settings-player-subtitles");
  expect(app.shows("text:画面叠加双语字幕")).toBe(true);
  expect(app.shows("text:播放器下方字幕")).toBe(false);
  expect(app.accessibility("id:settings-player-subtitles")?.selected).toBe(true);
  await app.press("id:settings-player-subtitles");
  expect(app.accessibility("id:settings-player-subtitles")?.selected).toBe(false);
});
test("视频双击与 F 全屏，精读逐句跳转，语速和节目倍速分开",async()=>{
  using app=await open("./Player.tsx",{platform:"macos",locale:"zh-CN"});
  await app.setViewport(1380,860);
  await app.waitFor("id:video-surface");
  await app.press("id:media-rate");
  await app.waitFor("id:media-rate-1.5");
  await app.press("id:media-rate-1.5");
  expect(app.shows("id:popup-content")).toBe(false);
  await app.waitFor("text:1.5×");
  await app.press("id:video-surface");
  await app.press("id:video-surface");
  await app.waitFor("text:退出全屏");
  expect(app.shows("text:频道与播客")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("text:全屏");
  await app.keyboard.press("f");
  await app.waitFor("text:退出全屏");
  await app.keyboard.press("f");
  await app.waitFor("text:精读");
  await app.press("text:精读");
  await app.waitFor("id:deep-read");
  await app.press("id:deep-read");
  await app.waitFor("id:read-next");
  await app.press("id:read-next");
  await app.press("id:read-toggle");
  await app.waitFor("text:已暂停 · 2 / 3");
  await app.press("id:read-rate");
  await app.waitFor("id:read-rate-inc");
  await app.press("id:read-rate-inc");
  await app.waitFor("text:1.05×");
  await app.press("id:read-rate-3");
  await app.waitFor("text:3.0×");
  expect(app.shows("text:1.5×")).toBe(true);
  await app.press("id:read-line-2");
  await app.waitFor("text:准备中 · 3 / 3");
  await app.press("id:read-stop");
  await app.waitFor("text:继续朗读");
});

test("字幕保留旧文，重转指定语言，可切本机或云端",async()=>{
  using app=await open("./Player.tsx",{platform:"macos"});
  await app.setViewport(1380,860);
  await app.waitFor("id:sub-more");
  await app.press("id:sub-more");
  await app.waitFor("id:asr-redo");
  await app.press("id:asr-redo");
  await app.waitFor("id:engine-dialog");
  await app.press("id:engine-cohere-transcribe-2.0-nano");
  await app.press("id:asr-lang-zh");
  await app.press("id:engine-submit");
  await app.waitFor("id:asr-pause");
  await app.press("id:asr-pause");
  await app.waitFor("text:继续");
  await app.press("id:asr-pause");
  await app.waitFor("text:暂停");
  await app.press("id:asr-stop");
  await app.waitFor("id:sub-more");
  expect(app.shows("text:树梢上的鸟儿醒了。")).toBe(true);
  await app.press("id:sub-more");
  await app.waitFor("id:asr-redo");
  await app.press("id:asr-redo");
  await app.press("id:engine-cloud");
  await app.press("id:engine-demo");
  await app.press("id:asr-lang-zh");
  await app.press("id:engine-submit");
  await app.waitFor("text:测试服务识别中");
  expect(app.shows("id:asr-pause")).toBe(false);
  expect(app.shows("id:asr-stop")).toBe(true);
});

test("字幕可恢复上一版并再次切回",async()=>{
  using app=await open("./Player.tsx",{platform:"macos"});
  await app.setViewport(1380,860);
  await app.waitFor("id:sub-more");
  await app.press("id:sub-more");
  await app.waitFor("id:asr-restore");
  await app.press("id:asr-restore");
  await app.waitFor("text:上一版的鸟鸣。");
  await app.press("id:sub-more");
  await app.waitFor("id:asr-restore");
  await app.press("id:asr-restore");
  await app.waitFor("text:树梢上的鸟儿醒了。");
});

test("一万句字幕定位、句间空白、重叠和乱序保持原时间规则",()=>{
  const rows=Array.from({length:10000},(_,i)=>({start:i*2,end:i*2+1}));
  const find=subtitleAt(rows);
  expect(find(19998.5)).toBe(9999);
  expect(find(17000)).toBe(8500);
  expect(find(2)).toBe(1);
  expect(find(1.5)).toBe(-1);
  expect(subtitleAt([{start:4,end:5},{start:1,end:6}])(2)).toBe(1);
  expect(subtitleAt([{start:1,end:5},{start:4,end:6}])(4)).toBe(0);
});

test("搜索去重，按时间校准、导出和核对引用",()=>{
  const d={episode:{title:"测试",duration:3605},study:{revision:"a",offset:0.25,map:{method:"test",pieces:[
    {refStart:0,refEnd:15,playStart:0},{refStart:15,refEnd:4000,playStart:25}
  ]}},transcript:{segments:[
    {start:1,end:2,text:"[Music]"},{start:15,end:17,text:"Hello <world>"},
    {start:3600,end:3601,text:"Listen to the birds."},{start:3601,end:3602,text:"Hello"}]},
    zh:[null,"Hello 世界","Listen to the birds.",null]} as unknown as EpisodeDetail;
  expect(matches(d.transcript!.segments,d.zh,"hello").join(",")).toBe("1,3");
  expect(missing(d).join(",")).toBe("2,3");
  expect(playbackTime(15,d.study)).toBe(25.25);
  expect(playbackTime(1,{offset:-2,revision:"a"})).toBe(0);
  expect(serialize(d,"srt","both").includes("00:00:25,250 --> 00:00:27,250\nHello &lt;world&gt;\nHello 世界")).toBe(true);
  expect(serialize(d,"vtt","orig").startsWith("WEBVTT\n\n00:00:01.250")).toBe(true);
  expect(serialize(d,"txt","zh").includes("Music")).toBe(false);
  expect(serialize(d,"md","orig").startsWith("# 测试")).toBe(true);
  expect(stamps("00:12 早晨\n00:12 重复\n1:00:00 黄昏\n1:30:00 天黑",3605).length).toBe(2);
  expect(citeTimes("[1:00:00] 00:15 01:23 1:20:00 [00:15](url)",d)).toBe("[1:00:00](#sip-jump-3600) [00:15](#sip-jump-15) 01:23 1:20:00 [00:15](url)");
});
test("字幕工具可以查找、循环、跟读、校订和导出",async()=>{
  using app=await open("./Player.tsx",{platform:"macos"});
  await app.setViewport(1380,860);
  await app.waitFor("id:sub-find");
  await app.press("id:sub-find");
  await app.type("id:sub-query","了");
  await app.waitFor("text:1/2");
  await app.press("id:sub-next");
  await app.waitFor("text:2/2");
  await app.press("id:sub-close");
  await app.press("id:subtitle-line-0");
  await app.press("id:loop-0");
  await app.waitFor("text:结束循环");
  await app.press("id:sub-shadow");
  await app.waitFor("text:结束跟读");
  expect(app.shows("text:结束循环")).toBe(false);
  await app.press("id:edit-0");
  await app.clear("id:study-text");
  await app.type("id:study-text","林间的清晨");
  await app.press("id:study-apply");
  await app.waitFor("text:林间的清晨");
  await app.press("id:sub-chapters");
  await app.waitFor("text:日出");
  await app.press("id:study-播放");
  await app.press("text:15 分钟");
  await app.press("id:study-导出");
  await app.waitFor("id:study-export");
  await app.press("id:study-format-pdf");
  await app.waitFor("text:当前只有原文。翻译后可导出双语或译文。");
  await app.waitFor("text:A4 PDF · 原文字幕 · 2 句，保存到「下载」。");
  await app.press("id:study-close");
  await app.waitFor("id:sub-find");
});
test("切换到一万句双语字幕，搜索译文能定位最后一句",async()=>{
  using app=await open("./Player.tsx",{platform:"macos"});
  await app.setViewport(1380,860);
  await app.waitFor("id:sub-more");
  await app.press("id:sub-more");
  await app.waitFor("id:sub-source");
  await app.press("id:sub-source");
  await app.press("id:study-tracks");
  await app.waitFor("text:en · 官方字幕");
  await app.press("text:en · 官方字幕");
  await app.waitFor("id:subtitle-words-0");
  await app.scroll("id:subtitle-list",940);
  await app.waitFor("id:sub-follow");
  await app.press("id:sub-follow");
  await app.waitFor("id:subtitle-line-0");
  expect(app.shows("id:subtitle-line-9999")).toBe(false);
  await app.press("id:sub-find");
  await app.type("id:sub-query","远山");
  await app.waitFor("text:1/1");
  await app.waitFor("id:subtitle-line-9999");
  await app.press("id:sub-close");
  await app.waitFor("id:subtitle-line-0");
});

test("YouTube 内嵌播放器与原生容灾辅助函数覆盖 Error 153 修复与控制协议", () => {
  expect(nextNativeStreamMode(null)).toBe("native-hls");
  expect(nextNativeStreamMode("native-hls")).toBe("proxy-hls");
  expect(nextNativeStreamMode("proxy-hls")).toBe("mp4");
  expect(nextNativeStreamMode("mp4")).toBe(null);

  expect(isYoutubeBotCheckError("LOGIN_REQUIRED")).toBe(true);
  expect(isYoutubeBotCheckError("Sign in to confirm you're not a bot")).toBe(true);
  expect(isYoutubeBotCheckError("network timeout")).toBe(false);

  expect(isValidYoutubeId("dQw4w9WgXcQ")).toBe(true);
  expect(isValidYoutubeId("test")).toBe(false);
  expect(isValidYoutubeId("bad/id12345")).toBe(false);

  expect(toLocalhostUrl("http://127.0.0.1:4567/")).toBe("http://localhost:4567");

  expect(
    shouldPreferEmbed("dQw4w9WgXcQ", {
      embedBlocked: false,
      embedUnreachable: false,
      customProxy: "",
      preferNative: false,
    }),
  ).toBe(true);
  expect(
    shouldPreferEmbed("test", {
      embedBlocked: false,
      embedUnreachable: false,
      customProxy: "",
      preferNative: false,
    }),
  ).toBe(false);
  expect(
    shouldPreferEmbed("dQw4w9WgXcQ", {
      embedBlocked: true,
      embedUnreachable: false,
      customProxy: "",
      preferNative: false,
    }),
  ).toBe(false);
  expect(
    shouldPreferEmbed("dQw4w9WgXcQ", {
      embedBlocked: false,
      embedUnreachable: true,
      customProxy: "",
      preferNative: false,
    }),
  ).toBe(false);
  expect(
    shouldPreferEmbed("dQw4w9WgXcQ", {
      embedBlocked: false,
      embedUnreachable: false,
      customProxy: "http://127.0.0.1:7890",
      preferNative: false,
    }),
  ).toBe(false);
  expect(
    shouldPreferEmbed("dQw4w9WgXcQ", {
      embedBlocked: false,
      embedUnreachable: false,
      customProxy: "",
      preferNative: true,
    }),
  ).toBe(false);

  expect(buildYoutubeEmbedUrl("http://127.0.0.1:4567/", "dQw4w9WgXcQ", 42.9, true, 1.5)).toBe(
    "http://localhost:4567/yt-embed?v=dQw4w9WgXcQ&start=42&autoplay=1&rate=1.5"
  );

  const html = buildYoutubeEmbedHtml("dQw4w9WgXcQ", 15, true, 1.25);
  expect(html.includes('controls: "0"')).toBe(true);
  expect(html.includes('id="yt-shield"')).toBe(true);
  expect(html.includes('<meta name="referrer" content="strict-origin-when-cross-origin" />')).toBe(true);
  expect(html.includes('iframe.referrerPolicy = "strict-origin-when-cross-origin";')).toBe(true);
  expect(html.includes("https://www.youtube-nocookie.com")).toBe(true);
  expect(html.includes("new window.YT.Player")).toBe(true);

  expect(parseYoutubeEmbedMessage('{"type":"ready","duration":120}')).toEqual({
    type: "ready",
    duration: 120,
  });
  expect(parseYoutubeEmbedMessage('{"type":"state","state":1,"currentTime":9.5,"duration":120}')).toEqual({
    type: "state",
    state: 1,
    currentTime: 9.5,
    duration: 120,
  });
  expect(parseYoutubeEmbedMessage('{"type":"error","code":153}')).toEqual({
    type: "error",
    code: 153,
  });
  expect(parseYoutubeEmbedMessage('{"type":"surface-click"}')).toEqual({
    type: "surface-click",
  });
  expect(parseYoutubeEmbedMessage('{"type":"surface-dblclick"}')).toEqual({
    type: "surface-dblclick",
  });
  expect(parseYoutubeEmbedMessage('{"type":"surface-move"}')).toEqual({
    type: "surface-move",
  });
  expect(parseYoutubeEmbedMessage('{"type":"key","key":" "}')).toEqual({
    type: "key",
    key: " ",
  });
  expect(parseYoutubeEmbedMessage("invalid-json")).toBe(null);

  expect(buildYoutubeCmdScript({ type: "seek", seconds: 30 })).toBe(
    'window.__sipYtCmd && window.__sipYtCmd({"type":"seek","seconds":30});'
  );
  expect(buildYoutubeCmdScript({ type: "setQuality", quality: "hd1080" })).toBe(
    'window.__sipYtCmd && window.__sipYtCmd({"type":"setQuality","quality":"hd1080"});'
  );
  expect(youtubeErrorMessage(153).includes("153")).toBe(true);
  expect(youtubeErrorMessage(101).includes("禁止")).toBe(true);
});

test("字幕跟随目标、NSH 滚轮解析与校准词级进度", () => {
  const segs = [
    { start: 0, end: 5 },
    { start: 8, end: 12 },
    { start: 20, end: 25 },
  ];
  // 命中当前句
  expect(resolveTranscriptFollowTarget({ segments: segs, activeIndex: 1, currentTime: 9, isTranscribing: false })).toBe(1);
  // 正常已完成的字幕在句间静默期不乱跳
  expect(resolveTranscriptFollowTarget({ segments: segs, activeIndex: -1, currentTime: 6.5, isTranscribing: false })).toBe(-1);
  // 实时转写期间播放超过最后一句时跟踪前沿
  expect(resolveTranscriptFollowTarget({ segments: segs, activeIndex: -1, currentTime: 30, isTranscribing: true })).toBe(2);
  // 点击「回到当前句」超过末尾时落到末句而不是跳回第 0 句
  expect(resolveTranscriptFollowTarget({ segments: segs, activeIndex: -1, currentTime: 40, isTranscribing: false, forceNearest: true })).toBe(2);
  // 并发转写先返回靠后分块时，播放开头先等待而不跳到后段
  expect(resolveTranscriptFollowTarget({ segments: [{ start: 30, end: 35 }], activeIndex: -1, currentTime: 2, isTranscribing: true })).toBe(-1);
  expect(resolveTranscriptFollowTarget({ segments: [{ start: 30, end: 35 }], activeIndex: -1, currentTime: 2, isTranscribing: true, forceNearest: true })).toBe(0);

  // NSH WheelEvent 使用 delta: { x, y }
  expect(extractWheelDelta({ delta: { x: 18, y: 0 } })).toEqual({ deltaX: 18, deltaY: 0 });
  expect(extractWheelDelta({ delta: { x: 0, y: 24 } })).toEqual({ deltaX: 0, deltaY: 24 });

  // 校准后的词级进度
  const prog = segmentProgress(
    { start: 10, end: 14, words: [{ s: 10, e: 12, w: "Hello" }, { s: 12, e: 14, w: "world" }] },
    11,
  );
  expect(prog).toBeGreaterThan(0.2);
  expect(prog).toBeLessThan(0.3);
});

test("倍速规范化、0.05× 步进、AudioPlayer 上限夹紧与 TTS 分频合成", async () => {
  const { normalizeRate, stepRate, clampAudioPlayerRate, formatRate, PLAYBACK_RATES } = await import("../src/components/PlaybackControls");
  const { splitTtsPlaybackRate, ttsSupportsSpeedAbove2 } = await import("../src/utils/ttsController");
  const { TTS_VOICE_CATALOG } = await import("../src/utils/ttsCatalog");
  expect([...PLAYBACK_RATES]).toEqual([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3]);
  expect(formatRate(0.5)).toBe("0.5×");
  expect(formatRate(1)).toBe("1.0×");
  expect(formatRate(2)).toBe("2.0×");
  expect(formatRate(3)).toBe("3.0×");
  expect(stepRate(1, 1)).toBe(1.05);
  expect(stepRate(1.05, -1)).toBe(1);
  expect(stepRate(0.5, -1)).toBe(0.5);
  expect(stepRate(3, 1)).toBe(3);
  expect(normalizeRate(1.23)).toBe(1.25);
  expect(clampAudioPlayerRate(3)).toBe(2);
  expect(splitTtsPlaybackRate(3, "edge")).toEqual({ synthRate: 1.5, playRate: 2 });
  expect(splitTtsPlaybackRate(1.5, "edge")).toEqual({ synthRate: 1, playRate: 1.5 });
  expect(splitTtsPlaybackRate(3, "neutts")).toEqual({ synthRate: 1, playRate: 2 });
  expect(ttsSupportsSpeedAbove2("doubao")).toBe(true);
  expect(ttsSupportsSpeedAbove2("qwen")).toBe(false);
  expect(ttsSupportsSpeedAbove2("local", "pokka")).toBe(false);
  expect(ttsSupportsSpeedAbove2("local", "mili")).toBe(true);
  expect(splitTtsPlaybackRate(3, "local", "pokka")).toEqual({ synthRate: 1, playRate: 2 });
  const doubaoIds = TTS_VOICE_CATALOG.doubao.voices.map((v) => v.id);
  expect(doubaoIds).toContain("zh_male_shenyeboke_uranus_bigtts");
  expect(doubaoIds).toContain("zh_female_cancan_uranus_bigtts");
  expect(doubaoIds).toContain("en_male_tim_uranus_bigtts");
});
