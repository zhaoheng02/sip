/**
 * [INPUT]: AudioPlayer 离线窗口、字幕时间索引和中英句对。
 * [OUTPUT]: 验证从等待首句到显示实时字幕。核对问答听写。精读、卡片和导读并存时核对四个入口的导出字体。验证换位与专注往返不重开音频。覆盖跳句、校准、断句、开关、窄窗和译文流入。
 * [POS]: 验证随听字幕与桌面字幕的内容和字体同步、浮窗控制、窄屏配色与窗口生命周期。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { open, test, expect } from "nsh/test";
import { audioCues, captionLines } from "../src/utils/audioCues";
import { subtitleAt } from "../src/store/playback";

const launch = (scenario = "", width = 1400, height = 780) => open("./AudioPlayer.tsx", {
  platform:"macos", locale:"zh-CN", storage:{ "audio.case": scenario }, width, height, clock:{},
});
const now = "id:audio-current";
const next = "id:audio-next";
const toggle = "id:audio-subtitle-toggle";
const desktopToggle = "id:desktop-subtitle-toggle";
const zh = "放下手机，认真听对面的人说话，我们会注意到什么？";
const en = "What do we notice when we put our phones away and really listen to the person across from us?";
async function popOutDesktop(app: Awaited<ReturnType<typeof launch>>) {
  await app.waitFor("id:audio-subtitles");
  await app.hover("id:audio-subtitles");
  await app.waitFor(desktopToggle);
  await app.press(desktopToggle);
}

test("音频 · 左栏显示当前句和下一句，收起右栏仍可重听并可单独关闭字幕",async()=>{
  using app = await launch();
  await app.waitFor(now);
  await app.waitFor(next);
  expect(app.accessibility(now)?.label).toContain(zh+" "+en);
  expect(app.accessibility(next)?.label).toContain("00:40 我们开始听见那些细节。");
  expect(app.shows("id:subtitle-line-1")).toBe(true);
  expect(app.accessibility(toggle)?.selected).toBe(true);
  await app.press("label:收起伴读栏");
  expect(app.shows("id:media-companion")).toBe(false);
  await app.press(next);
  expect(app.accessibility(now)?.label).toContain("00:40");
  await app.press(toggle);
  expect(app.shows(now)).toBe(false);
  expect(app.accessibility(toggle)?.selected).toBe(false);
  await app.press(toggle);
  await app.waitFor(now);
  expect(app.accessibility(now)?.label).toContain("00:40");
});

test("播客 · 桌面字幕切到无时间轴的节目后隐藏，切回原集仍可关闭", async () => {
  using app = await launch();
  await popOutDesktop(app);
  await app.waitFor("id:desktop-current");
  await app.waitFor("id:desktop-subtitle-dock");
  expect(app.shows(now)).toBe(false);
  await app.press("id:untimed-episode");
  await app.waitUntil(() => app.window("desktop-subtitles").state() === null);
  expect(app.shows(desktopToggle)).toBe(false);
  await app.press("id:timed-episode");
  await app.waitFor("id:desktop-current");
  expect(app.accessibility("id:desktop-current")?.label).toBe(zh + " " + en);
  await app.hover("id:desktop-current");
  await app.press("id:desktop-subtitle-close");
  await app.waitUntil(() => !app.shows("id:desktop-current"));
  await app.waitFor(now);
  expect(app.shows("id:desktop-subtitle-dock")).toBe(false);
});

test("播客 · 桌面字幕窄屏调色、字号与倍速不遮挡关闭按钮", async () => {
  using app = await launch("large");
  await popOutDesktop(app);
  await app.waitFor("id:desktop-panel");
  const panel = app.window("desktop-subtitles");
  const inside = (id: string) => {
    const item = app.layout("id:desktop-" + id);
    if (!item) throw new Error("桌面字幕控件超出窗口 " + id);
    const frame = app.layout("id:desktop-panel")!;
    expect(item.x >= frame.x - 1 && item.x + item.width <= frame.x + frame.width + 1).toBe(true);
    expect(item.y >= frame.y - 1 && item.y + item.height <= frame.y + frame.height + 1).toBe(true);
  };
  const capture = async (name: string) => {
    try { await panel.screenshot(".nsh/desktop-subs-" + name + ".png"); }
    catch (error) {
      if (!String(error).includes("a screenshot needs a real platform")) throw error;
    }
  };
  await capture("wide");
  await app.press("id:narrow-desktop");
  await app.waitUntil(() => (app.layout("id:desktop-panel")?.width ?? 999) <= 320);
  await app.hover("id:desktop-current");
  await app.waitFor("id:desktop-color");
  const y = app.layout("id:desktop-current")!.y;
  for (const id of ["play-toggle", "rate", "font-dec", "font-inc", "backdrop-toggle", "color", "subtitle-close"]) inside(id);
  await app.press("id:desktop-font-inc");
  await app.press("id:desktop-font-dec");
  expect(app.layout("id:desktop-current")!.y).toBe(y);
  await app.press("id:desktop-color");
  await app.waitFor("id:desktop-color-hue");
  await app.wait(220);
  await capture("palette");
  for (const id of ["return", "color-white", "color-black", "color-area", "color-hue", "subtitle-close"]) inside(id);
  expect(app.layout("id:desktop-current")!.y).toBe(y);
  await app.press("id:desktop-color-black");
  await app.press("id:desktop-return");
  await app.press("id:desktop-rate");
  await app.waitFor("id:desktop-rate-2");
  await capture("rate");
  for (const id of ["return", "rate-0.5", "rate-1.25", "rate-2", "subtitle-close"]) inside(id);
  await app.press("id:desktop-rate-1.25");
  expect(app.layout("id:desktop-current")!.y).toBe(y);
  await app.press("id:desktop-subtitle-close");
  await app.waitUntil(() => panel.state() === null);
  await app.waitFor(now);
});

test("播客 · 桌面字幕独立弹出，切换应用、变速和跳句时沿用播放器时间", async () => {
  using app = await launch("play");
  await app.waitFor(toggle);
  expect(app.windowIds()).toEqual(["main"]);
  await app.press(toggle);
  expect(app.shows("id:audio-subtitles")).toBe(false);
  await app.press(toggle);
  await popOutDesktop(app);
  const panel = app.window("desktop-subtitles");
  const caption = () => app.accessibility("id:desktop-current")?.label;
  expect(caption()).toBe(zh + " " + en);
  expect(app.shows("id:desktop-subtitle-dock")).toBe(true);
  expect(app.shows(now)).toBe(false);
  await app.setLifecycle("inactive");
  expect(panel.state()?.visible).toBe(true);
  expect(panel.state()?.focused).toBe(false);
  await app.setLifecycle("active");
  await app.press("id:subtitle-line-2");
  await app.press("id:media-rate");
  await app.press("id:media-rate-1.5");
  expect(caption()).toContain("我们开始听见那些细节。");
  expect(app.audio().some(call => call.command === "set" && call.rate === 1.5)).toBe(true);
  await app.press("label:后退 15 秒");
  expect(app.shows("id:desktop-pill")).toBe(false);
  await app.press("label:后退 15 秒");
  await app.press("label:后退 15 秒");
  expect(panel.state()?.visible).toBe(true);
  expect(app.shows("id:desktop-pill")).toBe(false);
  await app.press("id:subtitle-line-1");
  expect(caption()).toBe(zh + " " + en);
  expect(app.audio().filter(call => call.command === "open").length).toBe(1);
  await app.hover("id:desktop-current");
  await app.press("id:desktop-subtitle-close");
  expect(app.windowIds()).toEqual(["main"]);
  await app.waitFor(now);
  await app.press(toggle);
  expect(app.windowIds()).toEqual(["main"]);
  expect(app.shows(now)).toBe(false);
});

test("播客 · 桌面字幕悬停操作同一个播放器，跳到字幕空档仍可继续操作", async () => {
  using app = await launch("play");
  await popOutDesktop(app);
  expect(app.shows("id:desktop-controls")).toBe(false);
  expect(app.shows("id:desktop-subtitle-close")).toBe(false);
  const captionY = app.layout("id:desktop-current")!.y;
  await app.hover("id:desktop-current");
  expect(app.layout("id:desktop-current")!.y).toBe(captionY);
  await app.press("id:desktop-play-toggle");
  await app.waitUntil(() => app.audio().some(call => call.command === "resume"));
  await app.press("id:desktop-play-toggle");
  expect(app.audio().some(call => call.command === "pause")).toBe(true);
  await app.press("id:desktop-mute");
  expect(app.audio().some(call => call.command === "set" && call.volume === 0)).toBe(true);
  expect(app.accessibility("id:media-mute")?.label).toBe("取消静音");
  await app.press("id:media-mute");
  await app.hover("id:desktop-current");
  expect(app.accessibility("id:desktop-mute")?.label).toBe("静音");
  await app.press("id:desktop-rate");
  await app.press("id:desktop-rate-1.5");
  expect(app.audio().some(call => call.command === "set" && call.rate === 1.5)).toBe(true);
  expect(app.shows("id:media-rate >> text:1.5×")).toBe(true);
  const lastSeek = () => app.audio().filter(call => call.command === "seek").at(-1)?.position;
  await app.press("id:desktop-back");
  expect(lastSeek()).toBe(22);
  await app.press("id:desktop-play-toggle");
  await app.hover("id:media-play-toggle");
  expect(app.shows("id:desktop-play-toggle")).toBe(true);
  expect(app.accessibility("id:desktop-play-toggle")?.label).toBe("开始播放");
  await app.hover("id:desktop-play-toggle");
  await app.press("id:desktop-play-toggle");
  await app.press("id:desktop-forward");
  expect(lastSeek()).toBe(52);
  expect(app.accessibility("id:desktop-current")?.label).toContain("一个停顿");
  expect(app.audio().filter(call => call.command === "open").length).toBe(1);
  expect(app.window("desktop-subtitles").state()?.focused).toBe(false);
});

test("播客 · 桌面字幕默认深色胶囊底板，可切换透明无底并保留字色与底板偏好", async () => {
  using app = await launch();
  await popOutDesktop(app);
  expect(Boolean(app.viewStyle("id:desktop-panel")?.backgroundColor)).toBe(false);
  expect(Boolean(app.viewStyle("id:desktop-pill")?.backgroundColor)).toBe(true);
  await app.hover("id:desktop-current");
  await app.press("id:desktop-backdrop-toggle");
  const backdropKey = "sip.desktopSubtitles.backdrop.v1";
  await app.waitUntil(() => app.storage()[backdropKey] === "transparent");
  expect(Boolean(app.viewStyle("id:desktop-pill")?.backgroundColor)).toBe(false);
  await app.press("id:desktop-color");
  await app.press("id:desktop-color-yellow");
  const key = "sip.desktopSubtitles.color.v1";
  await app.waitUntil(() => app.storage()[key] === "#ffd54f");
  const ink = (line: string) => app.spanStyle("id:desktop-current >> text:" + line).color;
  expect(ink(zh)).toBe("#ffd54fff");
  expect(ink(en)).toBe("#ffd54fff");
  await app.hover("id:media-play-toggle");
  await app.waitUntil(() => !app.shows("id:desktop-controls"));
  using reopened = await open("./AudioPlayer.tsx", {
    platform: "macos", locale: "zh-CN",
    storage: { [key]: app.storage()[key]!, [backdropKey]: app.storage()[backdropKey]! },
  });
  await popOutDesktop(reopened);
  expect(Boolean(reopened.viewStyle("id:desktop-pill")?.backgroundColor)).toBe(false);
  expect(reopened.spanStyle("id:desktop-current >> text:" + zh).color).toBe("#ffd54fff");
  await reopened.hover("id:desktop-current");
  await reopened.press("id:desktop-color");
  await reopened.drag("id:desktop-color-area", { x: 35, y: -9 });
  const custom = reopened.storage()[key]!;
  expect(custom).not.toBe("#ffd54f");
  await reopened.drag("id:desktop-color-hue", { x: 12 });
  await reopened.press("id:desktop-return");
  expect(reopened.storage()[key]).not.toBe(custom);
  expect(reopened.spanStyle("id:desktop-current >> text:" + en).color).toBe(reopened.storage()[key] + "ff");
});

test("播客 · 桌面字幕实时跟随字幕字体，原文优先时保留独立英文字体", async () => {
  using app = await launch("first");
  await app.waitFor(now);
  await popOutDesktop(app);
  const family = (line: string) => app.spanStyle("id:desktop-current >> text:" + line).fontFamily;
  expect(family(zh)).toBe("PingFang SC");
  expect(family(en)).toBe("Georgia");
  expect(app.spanStyle("id:desktop-current >> text:" + en).fontSize).toBe(23);
  expect(app.spanStyle("id:desktop-current >> text:" + zh).fontSize).toBe(18);
  await app.press("id:media-typography");
  await app.press("id:font-chip-LXGW WenKai");
  const selected = app.spanStyle("id:desktop-current >> text:" + zh).fontFamily;
  expect(selected).toContain("WenKai");
  expect(family(zh)).toBe(selected);
  expect(family(en)).toBe("Georgia");
});

test("播客 · 随听字幕和桌面字幕为英文短句应用英文字体和字号偏移", async () => {
  using app = await launch("first");
  await app.waitFor(now);
  await app.press("id:subtitle-line-0");
  expect(app.spanStyle(now + " >> text:Wait.").fontFamily).toBe("Georgia");
  expect(app.spanStyle(now + " >> text:Wait.").fontSize).toBe(24);
  expect(app.spanStyle(now + " >> text:等等。").fontFamily).toBe("PingFang SC");
  await popOutDesktop(app);
  const english = app.spanStyle("id:desktop-current >> text:Wait.");
  expect(english.fontFamily).toBe("Georgia");
  expect(english.fontSize).toBe(23);
  expect(app.spanStyle("id:desktop-current >> text:等等。").fontFamily).toBe("PingFang SC");
});

test("播客 · 从设置返回播放器后恢复本次会话的桌面字幕开关", async () => {
  using app = await open("./Subscriptions.tsx", { platform: "macos", locale: "zh-CN" });
  await app.setViewport(1380, 860);
  await app.waitFor("id:sidebar-all-subs");
  await app.press("id:sidebar-all-subs");
  await app.waitFor("id:stream-modality-media");
  await app.press("id:stream-modality-media");
  await app.waitFor("id:audio-subtitles");
  await app.hover("id:audio-subtitles");
  await app.waitFor(desktopToggle);
  await app.press(desktopToggle);
  await app.waitFor("id:desktop-current");
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-back-btn");
  await app.press("id:settings-back-btn");
  await app.waitFor("id:desktop-subtitle-dock");
  expect(app.accessibility("id:desktop-current")?.label).toBe("天亮了。");
});

test("播客 · 主窗口最小化后桌面字幕仍可见，播完收起最后一句", async () => {
  using app = await launch("play");
  await popOutDesktop(app);
  await app.press("id:subtitle-line-3");
  expect(app.accessibility("id:desktop-current")?.label).toContain("一个停顿");
  await app.press("id:minimize-main");
  expect(app.window("main").state()?.minimized).toBe(true);
  const panel = app.window("desktop-subtitles");
  expect(panel.state()?.visible).toBe(true);
  expect(panel.state()?.focused).toBe(false);
  await app.endAudio();
  expect(app.windowIds()).toEqual(["main"]);
});

test("音频 · 重听、跳句和右栏时间戳共用实际播放器与校准时间",async()=>{
  using app = await launch("play");
  await app.waitFor(now);
  expect(app.accessibility(now)?.label).toContain("00:34");
  await app.press(now);
  await app.press(next);
  await app.wait(40);
  expect(app.audio().filter(a=>a.command==="open").length).toBe(1);
  const seeks=()=>app.audio().filter(a=>a.command==="seek").map(a=>a.position);
  expect(seeks().includes(34)).toBe(true);
  expect(seeks().at(-1)).toBe(41);
  expect(app.accessibility(now)?.label).toContain("00:41");
  await app.press("id:subtitle-line-1");
  expect(seeks().at(-1)).toBe(34);
  expect(app.accessibility(now)?.label).toContain(zh);
});

test("音频 · 伴读换位和专注往返保留双语当前句，同一播放器继续跳句", async () => {
  using app = await launch("play");
  await app.waitFor(now);
  await app.press(now);
  await app.press("id:media-swap");
  await app.wait(230);
  expect(app.layout(now)!.x).toBeGreaterThan(app.layout("id:media-companion")!.x);
  expect(app.accessibility(now)?.label).toContain(zh + " " + en);
  await app.press("id:media-focus");
  await app.waitFor("id:media-focus-bar");
  await app.press("id:media-focus");
  await app.waitFor(now);
  await app.wait(230);
  expect(app.layout(now)?.clipped).toBe(false);
  expect(app.accessibility(now)?.label).toContain("00:34");
  await app.press(next);
  await app.wait(40);
  expect(app.audio().filter(a => a.command === "open").length).toBe(1);
  expect(app.audio().filter(a => a.command === "seek").at(-1)?.position).toBe(41);
  expect(app.accessibility(now)?.label).toContain("00:41");
});

test("音频 · 译文到达前读原文，中文模式原位替换且不重复",async()=>{
  using app=await launch("stream");
  await app.waitFor(now);
  await popOutDesktop(app);
  expect(app.accessibility("id:desktop-current")?.label).toBe(en);
  await app.wait(1000);
  expect(app.accessibility("id:desktop-current")?.label).toBe(zh);
  await app.press("id:desktop-subtitle-dock");
  await app.waitFor(now);
  expect(app.accessibility(now)?.label).toContain(zh);
  expect(app.shows("id:audio-current-secondary")).toBe(false);
});

test("音频 · 窄窗和大字号可读，展开简介不挡控件，开关与排版菜单同步",async()=>{
  using app=await launch("large",746,590);
  await app.waitFor(now);
  await app.wait(60);
  expect(app.accessibility(now)?.label).toContain(zh+" "+en);
  for (const id of [now,toggle,"id:media-rate","id:media-play-toggle","id:media-episode-notes"]) {
    expect(app.layout(id)?.clipped).toBe(false);
  }
  await app.press("id:media-episode-notes");
  await app.wait(120);
  expect(app.layout(now)?.clipped).toBe(false);
  expect(app.shows(next)).toBe(false);
  expect(app.layout("id:audio-current-secondary")?.clipped).toBe(false);
  await app.press("label:伴读排版设置");
  await app.waitFor("id:settings-player-subtitles");
  await app.waitFor("id:settings-player-subtitles-next");
  await app.press("id:settings-player-subtitles-next");
  expect(app.accessibility("id:settings-player-subtitles-next")?.selected).toBe(false);
  await app.press("id:settings-player-subtitles");
  expect(app.accessibility("id:settings-player-subtitles")?.selected).toBe(false);
});

test("音频 · 可在排版菜单单独关闭下一句预读，仅保留当前句", async () => {
  using app = await launch();
  await app.waitFor(now);
  await app.waitFor(next);
  await app.press("label:伴读排版设置");
  await app.waitFor("id:settings-player-subtitles-next");
  expect(app.accessibility("id:settings-player-subtitles-next")?.selected).toBe(true);
  await app.press("id:settings-player-subtitles-next");
  await app.wait(60);
  expect(app.accessibility("id:settings-player-subtitles-next")?.selected).toBe(false);
  expect(app.shows(now)).toBe(true);
  expect(app.shows(next)).toBe(false);
  await app.press("id:settings-player-subtitles-next");
  await app.waitFor(next);
  expect(app.shows(next)).toBe(true);
});

test("音频 · 原文优先、上播下字幕和无转写节目互不重复",async()=>{
  using a=await launch("first");
  await a.waitFor(now);
  expect(a.accessibility(now)?.label).toContain(en+" "+zh);
  await popOutDesktop(a);
  expect(a.accessibility("id:desktop-current")?.label).toBe(en+" "+zh);
  using b=await launch("below");
  await b.waitFor("id:subtitle-line-1");
  expect(b.shows(now)).toBe(false);
  expect(b.shows(toggle)).toBe(false);
  await b.press(desktopToggle);
  expect(b.window("desktop-subtitles").state()?.visible).toBe(true);
  using c=await launch("empty");
  await c.waitFor("id:media-play-toggle");
  expect(c.shows("id:audio-subtitles")).toBe(false);
  expect(c.shows(toggle)).toBe(false);
  expect(c.shows(desktopToggle)).toBe(false);
});

test("音频 · 句界不滞后，单词校准一次，双语句对同时推进",()=>{
  const lines=[{start:1,end:2},{start:2,end:3},{start:3.2,end:4}];
  const find=subtitleAt(lines);
  expect([find(2),find(3.1),find(3.2),find(4.4)]).toEqual([1,1,2,-1]);
  const cues=audioCues({start:11,end:20,text:"Wait. Listen.",words:[
    {s:9,e:10,w:"Wait."},{s:14,e:17,w:"Listen."},
  ]},"等等。听。",{revision:"offset",offset:2},false);
  expect(cues.map(c=>c.start)).toEqual([11,16]);
  const plain=audioCues({start:11,end:20,text:"Wait. Listen."},undefined,undefined,true);
  expect(plain.map(c=>c.orig)).toEqual(["Wait.","Listen."]);
  expect(audioCues({start:33,end:40,text:en},zh,undefined,true)).toEqual([{orig:en,zh,start:33}]);
  expect(captionLines(cues[1],"bilingual",true)).toEqual(["听。","Listen."]);
  expect(captionLines(cues[0],"en",true)).toEqual(["Wait."]);
  expect(captionLines(audioCues({start:0,end:2,text:"你好。"},"你好",undefined,false)[0],"bilingual",true)).toEqual(["你好。"]);
});

test("媒体 PDF · 精读、导读、问答、字幕按各自偏好传递字体",async()=>{
  using app=await launch("pdf");
  await app.waitFor(now);
  const check = async (content:string, fonts:string)=>{
    await app.waitUntil(()=>Boolean(app.storage()["audio.pdf"]?.includes(content)));
    expect(app.storage()["audio.pdf"]).toContain("/"+fonts);
  };
  await app.press("label:精读");
  await app.waitFor("text:PDF");
  await app.press("text:PDF");
  await check("精读","Noto Serif SC/");
  await app.press("id:media-tab-menu");
  await app.press("id:media-option-guide");
  await app.press("id:popup-dismiss");
  for (const id of ["deep","cards","guide"]) expect(app.shows("id:media-tab-"+id)).toBe(true);
  await app.press("id:media-tab-guide");
  await app.waitFor("text:PDF");
  await app.press("text:PDF");
  await check("导读","Noto Serif SC/");
  await app.press("label:问答");
  await app.waitFor("id:ai-voice-mic");
  await app.press("id:ai-voice-mic");
  await app.waitFor("id:ai-voice-recording");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:ai-composer-input") === "主动复述");
  await app.waitFor("id:ai-composer-tools");
  await app.press("id:ai-composer-tools");
  await app.press("text:导出对话为 PDF");
  await check("问答","Noto Sans SC/");
  await app.press("label:字幕");
  await app.waitFor("id:sub-chapters");
  await app.press("id:sub-chapters");
  await app.press("id:study-导出");
  await app.press("id:study-format-pdf");
  await app.press("id:study-export");
  await check("字幕","PingFang SC/Georgia");
});

test("音频 · 实时转写等待期不显示抓词，首段到达后实时出字并支持跟屏与回到当前句", async () => {
  using app = await launch("live");
  await app.waitFor("id:transcription-craft-stage");
  expect(app.shows("text:抓到的词")).toBe(false);
  expect(app.shows("id:asr-notes-preview")).toBe(true);
  await app.waitFor("id:subtitle-list");
  await app.waitFor("text:实时转写中 · 已出 4 句（01:00 / 1:01:04）");
  await app.waitFor("text:正在实时转写当前片段…");
  await app.waitFor("text:正在实时转写后续片段，播放将自动跟随…");
  await app.waitFor("id:subtitle-line-0");
});

test("音频 · 悬停随听字幕微岛就地调字号与语言，零抖动并可弹出与收回", async () => {
  using app = await launch();
  await app.waitFor(now);
  const yBefore = app.layout(now)!.y;
  const sizeBefore = app.spanStyle(now + " >> text:" + zh).fontSize;
  await app.hover("id:audio-subtitles");
  await app.waitFor("id:audio-subtitle-toolbar");
  expect(app.layout(now)!.y).toBe(yBefore);
  await app.press("id:audio-sub-font-inc");
  await app.waitUntil(() => app.spanStyle(now + " >> text:" + zh).fontSize === sizeBefore + 1);
  await app.press("id:audio-sub-font-dec");
  await app.waitUntil(() => app.spanStyle(now + " >> text:" + zh).fontSize === sizeBefore);
  await app.press("id:audio-sub-mode-cycle");
  await app.waitUntil(() => !app.shows("id:audio-current-secondary"));
  await app.press("id:audio-sub-mode-cycle");
  await app.waitUntil(() => !(app.accessibility(now)?.label ?? "").includes(zh));
  await app.press("id:audio-sub-mode-cycle");
  await app.waitFor("id:audio-current-secondary");
  await app.press(desktopToggle);
  await app.waitFor("id:desktop-subtitle-dock");
  expect(app.shows(now)).toBe(false);
  expect(app.shows("id:desktop-current")).toBe(true);
  await app.press("id:desktop-subtitle-dock");
  await app.waitFor(now);
  expect(app.window("desktop-subtitles").state()).toBe(null);
});

test("播客 · 播放中最小化主窗口自动悬浮桌面字幕，关闭后本轮静默", async () => {
  using app = await launch("play");
  await app.waitFor(now);
  await app.press("id:media-play-toggle");
  await app.waitUntil(() => app.audio().some(call => call.command === "resume"));
  expect(app.window("desktop-subtitles").state()).toBe(null);
  await app.press("id:minimize-main");
  const panel = app.window("desktop-subtitles");
  await app.waitUntil(() => panel.state()?.visible === true);
  expect(panel.state()?.focused).toBe(false);
  expect((panel.state()?.bounds.size.height ?? 0) > 100).toBe(true);
  await panel.pressClose();
  await app.waitUntil(() => panel.state() === null);
  expect(app.window("main").state()?.minimized).toBe(true);
});

test("播客 · 桌面字幕静音不关窗并持久化拖动位置，重开后恢复", async () => {
  const posKey = "sip.desktopSubtitles.pos.v1";
  using app = await launch("play");
  await popOutDesktop(app);
  const panel = app.window("desktop-subtitles");
  await app.waitFor("id:desktop-pill");
  await app.press("id:move-desktop");
  await app.waitUntil(() => Boolean(app.storage()[posKey]));
  const saved = JSON.parse(app.storage()[posKey]!) as { x: number; y: number };
  expect(saved.x).toBe(180);
  expect(saved.y).toBe(220);
  await app.press("label:后退 15 秒");
  await app.press("label:后退 15 秒");
  expect(app.shows("id:desktop-pill")).toBe(false);
  expect(panel.state()?.visible).toBe(true);
  expect(panel.state()?.bounds.origin.x).toBe(180);
  expect(panel.state()?.bounds.origin.y).toBe(220);
  using reopened = await open("./AudioPlayer.tsx", {
    platform: "macos", locale: "zh-CN", storage: { "audio.case": "play", [posKey]: app.storage()[posKey]! },
  });
  await popOutDesktop(reopened);
  await reopened.waitFor("id:desktop-pill");
  expect(reopened.window("desktop-subtitles").state()?.bounds.origin.x).toBe(180);
  expect(reopened.window("desktop-subtitles").state()?.bounds.origin.y).toBe(220);
});

test("播客 · 桌面字幕英文点词原地弹出迷你词卡并可收藏生词", async () => {
  using app = await launch("play");
  await app.press("id:subtitle-line-3");
  await popOutDesktop(app);
  await app.waitFor("id:desktop-words-1");
  await app.press("id:desktop-words-1 >> text:pause");
  await app.waitFor("id:desktop-word-card");
  await app.waitFor("text:n. 停顿；v. 暂停");
  await app.press("id:desktop-word-save");
  await app.waitFor("text:已收藏");
  await app.press("id:desktop-word-close");
  await app.waitUntil(() => !app.shows("id:desktop-word-card"));
});
