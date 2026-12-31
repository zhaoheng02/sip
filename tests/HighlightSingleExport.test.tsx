/**
 * [INPUT]: HighlightSingleExportFixture.tsx with in-memory sipApi.runPluginExport stub.
 * [OUTPUT]: Verifies single-highlight export button visibility, 1-exporter direct send, and 2-exporter popup menu selection.
 * [POS]: Headless NSH UI test in tests/
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

test("单条划线导出：无插件隐藏、单插件直发、多插件弹出带自定义名称菜单", async () => {
  using app = await open("./HighlightSingleExportFixture.tsx", { locale: "zh-CN" });
  await app.setViewport(760, 420);

  // 0 enabled exporters -> export button hidden
  await app.waitFor("id:mode-0");
  expect(app.shows("id:quote-export-hl-1")).toBe(false);

  // 1 enabled exporter -> direct push
  await app.press("id:mode-1");
  await app.waitFor("id:quote-export-hl-1");
  await app.waitFor("text:Webhook 推送");
  await app.press("id:quote-export-hl-1");
  await app.waitFor("text:webhook-pusher:highlight:hl-1");

  // 2 enabled exporters -> popup menu with custom _sidebarName
  await app.press("id:mode-2");
  await app.press("id:quote-export-hl-1");
  await app.waitFor("id:quote-export-menu-hl-1");
  await app.waitFor("id:quote-export-opt-hl-1-webhook-pusher");
  await app.waitFor("id:quote-export-opt-hl-1-notion-exporter");
  await app.waitFor("text:Notion");
  await app.press("id:quote-export-opt-hl-1-notion-exporter");
  await app.waitFor("text:notion-exporter:highlight:hl-1");
});
