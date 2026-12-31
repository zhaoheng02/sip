/**
 * [INPUT]: 挂载 GlobalMiniPlayer.tsx 离线窗口并监控 NSH 无头音频命令。
 * [OUTPUT]: 验证播客时间戳原地起播、纯悬浮朗读、全方向音频互斥、回调解绑续播及回答朗读卸载自停。
 * [POS]: 全局迷你播控条的集成回归测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

const launch = () =>
  open("./GlobalMiniPlayer.tsx", {
    platform: "macos",
    locale: "zh-CN",
    width: 960,
    height: 640,
    clock: {},
  });

test("播客时间戳原地起播、同集跳转不重开、主动关闭隐藏", async () => {
  using app = await launch();
  await app.waitFor("id:trigger-play-708");
  expect(app.shows("id:global-mini-player")).toBe(false);

  await app.press("id:trigger-play-708");
  await app.waitFor("id:global-mini-player");
  await app.waitFor("text:00:18");
  await app.waitFor("text:01:00");
  expect(app.audio().filter((a) => a.command === "open").length).toBe(1);
  expect(app.audio().filter((a) => a.command === "seek").at(-1)?.position).toBe(18);

  // 同集二次点击时间戳：直接 seek，不重新 open AudioPlayer
  await app.press("id:trigger-play-1024");
  await app.waitFor("text:00:41");
  await app.waitFor("text:01:00");
  expect(app.audio().filter((a) => a.command === "open").length).toBe(1);
  expect(app.audio().filter((a) => a.command === "seek").at(-1)?.position).toBe(41);

  // 倍速按钮弹出菜单（支持 0.05× 步进与 0.5×–3.0× 预设，不再轮切）
  await app.waitFor("text:1.0×");
  await app.press("id:global-mini-rate");
  await app.waitFor("id:global-mini-rate-inc");
  await app.press("id:global-mini-rate-inc");
  await app.waitFor("text:1.05×");
  await app.press("id:global-mini-rate-1.5");
  await app.waitFor("text:1.5×");

  // 收起为悬浮球再展开
  await app.press("id:global-mini-collapse");
  await app.waitFor("id:global-mini-orb");
  await app.press("id:global-mini-orb");
  await app.waitFor("id:global-mini-close");

  // 主动关闭销毁
  await app.press("id:global-mini-close");
  await app.waitUntil(() => !app.shows("id:global-mini-player"));
});

test("播客播放与今日早报互斥（启动早报自动关闭播客悬浮条）", async () => {
  using app = await launch();
  await app.waitFor("id:trigger-play-708");
  await app.press("id:trigger-play-708");
  await app.waitFor("id:global-mini-player");

  await app.press("id:trigger-briefing");
  await app.waitFor("id:briefing-mini-player");
  expect(app.shows("id:global-mini-player")).toBe(false);
});

test("文章纯悬浮朗读：切句/暂停/倍速/收起展开/解绑回调不中断/主动关闭", async () => {
  using app = await launch();
  await app.waitFor("id:trigger-article-read");
  await app.press("id:trigger-article-read");
  await app.waitFor("id:read-mini-player");
  await app.waitFor("text:跨页悬浮朗读示例");
  await app.waitFor("text:朗读中 · 1 / 3");

  // 解绑回调后继续播放，悬浮条依然保留且不中断
  await app.press("id:trigger-detach-read");
  await app.waitFor("id:read-mini-player");
  await app.press("id:read-next");
  await app.waitFor("text:朗读中 · 2 / 3");

  // 暂停与倍速切换
  await app.press("id:read-toggle");
  await app.waitFor("text:已暂停 · 2 / 3");
  await app.press("id:read-rate");
  await app.press("id:read-rate-1.5");
  await app.waitFor("text:1.5×");

  // 收起为悬浮球再展开
  await app.press("id:global-mini-collapse");
  await app.waitFor("id:read-mini-orb");
  await app.press("id:read-mini-orb");
  await app.waitFor("id:read-stop");

  // 主动关闭销毁
  await app.press("id:read-stop");
  await app.waitUntil(() => !app.shows("id:read-mini-player"));
});

test("播客、早报与纯悬浮朗读三向抢占互斥", async () => {
  using app = await launch();
  await app.waitFor("id:trigger-play-708");

  // 播客 → 朗读文章：自动关闭播客悬浮条
  await app.press("id:trigger-play-708");
  await app.waitFor("id:global-mini-player");
  await app.press("id:trigger-article-read");
  await app.waitFor("id:read-mini-player");
  expect(app.shows("id:global-mini-player")).toBe(false);

  // 朗读文章 → 早报：自动切换为早报
  await app.press("id:trigger-briefing");
  await app.waitFor("id:briefing-mini-player");
  expect(app.shows("id:read-mini-player")).toBe(false);

  // 早报 → 朗读文章：自动切换为朗读
  await app.press("id:trigger-article-read");
  await app.waitFor("id:read-mini-player");
  expect(app.shows("id:briefing-mini-player")).toBe(false);

  // 朗读文章 → 播客：自动关闭朗读悬浮条
  await app.press("id:trigger-play-708");
  await app.waitFor("id:global-mini-player");
  expect(app.shows("id:read-mini-player")).toBe(false);
});

test("AI 回答朗读不弹出悬浮条，组件卸载立即停止播放", async () => {
  using app = await launch();
  await app.waitFor("id:ai-answer-read-aloud");
  await app.press("id:ai-answer-read-aloud");
  await app.waitFor("text:state:playing|owner:art-chat:1:0|cb:none");
  expect(app.shows("id:read-mini-player")).toBe(false);
  expect(app.shows("id:global-mini-player")).toBe(false);
  expect(app.shows("id:briefing-mini-player")).toBe(false);

  // 卸载按钮后立即停止
  await app.press("id:toggle-answer-btn");
  await app.waitFor("text:state:idle|owner:none|cb:none");
});

test("朗读切句不闪 loading，桌面字幕支持朗读/早报手动弹出与英文查词，睡眠定时收入更多菜单", async () => {
  using app = await launch();
  await app.waitFor("id:trigger-article-read");
  await app.press("id:trigger-article-read");
  await app.waitFor("id:read-mini-player");
  await app.waitFor("text:朗读中 · 1 / 3");

  // 手动打开朗读桌面字幕并切换至英文句查词
  await app.press("id:read-desktop-subs");
  await app.waitFor("id:desktop-current");
  expect(app.accessibility("id:desktop-current")?.label).toBe("第一句朗读内容。");

  await app.press("id:read-next");
  await app.waitFor("text:朗读中 · 2 / 3");
  expect(app.accessibility("id:desktop-current")?.label).toBe(
    "Modern software engineering rewards calm interfaces."
  );

  await app.press("id:desktop-words-0 >> text:calm");
  await app.waitFor("id:desktop-word-card");
  await app.waitFor("text:adj. 平静的；v. 使镇静");
  await app.press("id:desktop-word-close");
  await app.waitUntil(() => !app.shows("id:desktop-word-card"));

  // 关闭桌面字幕窗（先悬停显示控制条）
  await app.hover("id:desktop-current");
  await app.waitFor("id:desktop-subtitle-close");
  await app.press("id:desktop-subtitle-close");
  await app.waitUntil(() => app.window("desktop-subtitles").state() === null);

  // 通过更多菜单设置睡眠定时，状态行出现倒计时徽章
  await app.press("id:read-more");
  await app.waitFor("id:read-sleep");
  await app.press("id:read-sleep");
  await app.waitFor("id:read-sleep-15");
  await app.press("id:read-sleep-15");
  await app.waitFor("id:read-sleep-badge");

  // 切换到早报并手动打开早报桌面字幕，停止后自动关闭字幕窗
  await app.press("id:trigger-briefing");
  await app.waitFor("id:briefing-mini-player");
  await app.press("id:briefing-desktop-subs");
  await app.waitFor("id:desktop-current");
  await app.press("id:briefing-mini-close");
  await app.waitUntil(() => app.window("desktop-subtitles").state() === null);
});
