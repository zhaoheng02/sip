/**
 * [INPUT]: ReaderScale 提供合成长文、设置搜索和隔离存储。NSH 手动时钟推进预览。
 * [OUTPUT]: 核对 Mac 与 Windows 滚轮搜索、速度、平滑开关和减少动态效果。核对页脚、滚动淡出、隐藏和续读。验证四种语言下的窄窗布局及偏好恢复。
 * [POS]: 从阅读器进入设置。通过可见内容和布局验证选择结果。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test, type App } from "nsh/test";

const key = "sip.reading.progress";
const target = "id:settings-target-reading-progress";
const control = "id:settings-reading-progress-";
const preview = control + "preview";
const sample = control + "sample";
const indicator = control + "value";

async function findProgress(app: App, title: string) {
  const input = "id:settings-search-input";
  await app.keyboard.press("mod+,");
  await app.waitFor(input);
  await app.type(input, title);
  await app.waitFor("id:settings-search-hit-0");
  expect(app.accessibility("id:settings-search-hit-0")?.label).toBe(title);
  await app.submit(input);
  await app.waitFor(target);
  await app.wait(100);
  const viewport = app.layout("id:settings-content")!;
  const group = app.layout(target)!;
  expect(group.y).toBeGreaterThanOrEqual(viewport.y - 1);
  expect(group.y + group.height).toBeLessThanOrEqual(viewport.y + viewport.height + 1);
}

test("后台设置 · 试读位置独立，滚动时出现的进度在停止 1.5 秒后淡出，隐藏仍续读", async () => {
  using app = await open("./ReaderScale.tsx", {
    clock: {}, locale: "zh-CN", platform: "macos", width: 1380, height: 860,
    storage: { "audit.size": "12", "audit.long": "1" },
  });
  await app.waitFor("id:article-document");
  await app.scroll("id:article-scroll", 2900);
  await app.waitFor("id:article-progress-top");
  const position = () => app.layout("id:article-scroll")!.y - app.layout("id:article-document")!.y;
  const saved = position();
  expect(saved).toBeGreaterThan(1500);
  await findProgress(app, "阅读进度显示");
  expect(app.accessibility(control + "footer")?.selected).toBe(true);
  await app.scroll(preview, -1000);
  await app.waitFor(target + " >> text:0%");
  await app.scroll(preview, 1000);
  await app.waitFor(target + " >> text:100%");
  const paper = app.layout(preview)!;
  const footer = app.layout(indicator)!;
  expect(footer.y).toBeGreaterThanOrEqual(paper.y + paper.height - 1);
  expect(Math.abs(footer.x + footer.width / 2 - paper.x - paper.width / 2)).toBeLessThan(3);
  await app.press(control + "scroll");
  await app.waitUntil(() => app.storage()[key] === "scroll");
  await app.waitFor(indicator);
  await app.wait(400);
  const first = app.layout(sample)!.y;
  const initialSide = app.layout(indicator)!.y;
  await app.press(control + "demo");
  await app.wait(400);
  expect(first - app.layout(sample)!.y).toBeGreaterThan(30);
  expect(app.layout(indicator)!.y).toBeGreaterThan(initialSide);
  await app.scroll(preview, 1000);
  await app.waitFor(indicator);
  const side = app.layout(indicator)!;
  const page = app.layout(preview)!;
  expect(side.x).toBeGreaterThan(page.x + page.width * 0.7);
  expect(side.x + side.width).toBeLessThanOrEqual(page.x + page.width);
  await app.wait(1400);
  expect(app.viewStyle(indicator)?.effectiveOpacity).toBe(1);
  await app.wait(350);
  expect(app.shows(indicator)).toBe(false);
  await app.scroll(preview, -20);
  await app.waitFor(indicator);
  await app.press(control + "hidden");
  await app.waitUntil(() => app.storage()[key] === "hidden");
  await app.scroll(preview, 20);
  expect(app.shows(indicator)).toBe(false);
  await app.press("id:settings-back-btn");
  await app.waitFor("id:article-document");
  await app.wait(300);
  expect(Math.abs(position() - saved)).toBeLessThan(50);
  await app.scroll("id:article-scroll", 400);
  expect(app.shows("id:article-progress-label")).toBe(false);
});

for (const [locale, title] of [
  ["zh-CN", "阅读进度显示"], ["en-US", "Reading progress"],
  ["zh-TW", "閱讀進度顯示"], ["ja-JP", "読書の進捗表示"],
]) {
  test("窄窗阅读进度设置 · 恢复隐藏偏好，选择和预览不溢出 " + locale, async () => {
    using app = await open("./ReaderScale.tsx", {
      clock: {}, locale, platform: "macos", width: 1380, height: 860,
      storage: { "audit.size": "12", "audit.long": "1", [key]: "hidden" },
    });
    await app.waitFor("id:article-document");
    await app.setViewport(820, 680);
    await findProgress(app, title);
    expect(app.layout(sample)!.height).toBeGreaterThan(app.layout(preview)!.height * 1.75);
    expect(app.accessibility(control + "hidden")?.selected).toBe(true);
    expect(app.shows(indicator)).toBe(false);
    const panel = app.layout(target)!;
    for (const action of ["slow", "normal", "fast", "smooth"]) {
      const box = app.layout("id:article-wheel-" + action)!;
      expect(box.width).toBeGreaterThan(8);
      expect(box.x).toBeGreaterThanOrEqual(panel.x - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width + 1);
    }
    for (const mode of ["scroll", "footer"]) {
      await app.press(control + mode);
      await app.waitUntil(() => app.storage()[key] === mode);
      expect(app.accessibility(control + mode)?.selected).toBe(true);
      const group = app.layout(target)!;
      for (const id of ["footer", "scroll", "hidden", "demo", "hint", "preview"]) {
        const box = app.layout(control + id)!;
        expect(box.width).toBeGreaterThan(8);
        expect(box.x).toBeGreaterThanOrEqual(group.x - 1);
        expect(box.x + box.width).toBeLessThanOrEqual(group.x + group.width + 1);
        expect(box.y + box.height).toBeLessThanOrEqual(group.y + group.height + 1);
      }
    }
    await app.scroll(preview, 1000);
    await app.waitFor(target + " >> text:100%");
    await app.wait(1800);
    expect(app.shows(indicator)).toBe(true);
  });
}

test("Mac 文章滚轮可搜索，标准档默认平滑，快速和直接滚动分别保存", async () => {
  using app = await open("./ReaderScale.tsx", {
    clock: {}, locale: "zh-CN", platform: "macos", width: 1380, height: 860, reducedMotion: false,
    storage: { "audit.size": "12", "sip.reading.wheelSpeed": "invalid" },
  });
  await app.waitFor("id:article-document");
  await findProgress(app, "文章滚轮速度");
  expect(app.accessibility("id:article-wheel-normal")?.selected).toBe(true);
  expect(app.accessibility("id:article-wheel-smooth")?.checked).toBe("true");
  await app.press("id:article-wheel-fast");
  await app.press("id:article-wheel-smooth");
  await app.waitUntil(() => app.storage()["sip.reading.wheelSpeed"] === "fast");
  await app.waitUntil(() => app.storage()["sip.reading.wheelMotion"] === "direct");
  expect(app.accessibility("id:article-wheel-fast")?.selected).toBe(true);
  expect(app.accessibility("id:article-wheel-smooth")?.checked).toBe("false");
});

test("减少动态效果优先，保留速度与原有平滑偏好", async () => {
  using app = await open("./ReaderScale.tsx", {
    clock: {}, locale: "zh-CN", platform: "macos", width: 1380, height: 860, reducedMotion: true,
    storage: { "audit.size": "12", "sip.reading.wheelSpeed": "slow", "sip.reading.wheelMotion": "smooth" },
  });
  await app.waitFor("id:article-document");
  await findProgress(app, "阅读进度显示");
  expect(app.accessibility("id:article-wheel-slow")?.selected).toBe(true);
  expect(app.shows("id:article-wheel-smooth")).toBe(false);
  expect(app.storage()["sip.reading.wheelMotion"]).toBe("smooth");
});

test("Windows 展示并保存桌面滚轮设置", async () => {
  using app = await open("./ReaderScale.tsx", {
    clock: {}, locale: "zh-CN", platform: "windows", width: 1380, height: 860,
    storage: { "audit.size": "12" },
  });
  await app.waitFor("id:article-document");
  await findProgress(app, "阅读进度显示");
  expect(app.shows("id:article-wheel-normal")).toBe(true);
  expect(app.shows("id:article-wheel-smooth")).toBe(true);
  await app.press("id:article-wheel-fast");
  await app.waitUntil(() => app.storage()["sip.reading.wheelSpeed"] === "fast");
});
