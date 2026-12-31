/**
 * [INPUT]: KnowledgeTooltips 提供带有译图笔记的知识本。
 * [OUTPUT]: 验证按钮宽窄切换、悬停提示和正文宽度。
 * [POS]: NSH 真实组件回归，原生窗口另存截图。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

test("知识本 · 宽栏不显示空提示，窄栏图标显示操作名", async () => {
  using app = await open("./KnowledgeTooltips.tsx", {
    platform: "macos", locale: "zh-CN", width: 840, height: 760,
  });
  const hover = async (id: string) => {
    await app.hover("id:" + id);
    await app.wait(520);
    const surface = app.layoutTree().map(n => n.children.length);
    try { await app.screenshot(".nsh/knowledge-" + id + "-" + app.layout("id:column")!.width + ".png"); }
    catch (error) { if (!String(error).includes("a screenshot needs a real platform")) throw error; }
    return surface;
  };
  await app.waitFor("id:quote-poster-image");
  const card = () => app.layout("id:highlight-card-image")!;
  const wide = card();
  const disabled = await hover("disabled");
  expect(await hover("quote-poster-image")).toEqual(disabled);
  expect(await hover("empty")).toEqual(disabled);
  expect(app.count("text:生成金句海报")).toBe(1);
  await app.press("id:size");
  await app.wait(300);
  const compact = card();
  expect(compact.x + compact.width).toBeLessThanOrEqual(app.layout("id:column")!.width);
  expect(compact.height).toBeGreaterThan(wide.height);
  expect(app.texts()).not.toContain("复制");
  await hover("quote-copy-image");
  expect(app.texts()).toContain("复制");
  await app.press("id:size");
  await app.wait(300);
  expect(await hover("quote-copy-image")).toEqual(disabled);
  expect(app.count("text:复制")).toBe(1);
});
