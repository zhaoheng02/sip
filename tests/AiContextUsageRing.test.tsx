/**
 * [INPUT]: AiContextUsageRing.tsx fixture and nsh/test harness
 * [OUTPUT]: Verifies hover preview opens without a full-window modal backdrop (preventing flicker) and click pins with popup-dismiss
 * [POS]: Regression test for AiContextUsageRing hover flicker
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

const options = {
  platform: "macos" as const,
  locale: "zh-CN",
  width: 640,
  height: 460,
  clock: {},
};

test("用量图标悬停预览不挂全屏遮罩且保持稳定，点击后切换为固定弹层", async () => {
  using app = await open("./AiContextUsageRing.tsx", options);
  const ring = "id:ai-context-usage-ring";
  const popover = "id:ai-context-usage-popover";
  const backdrop = "id:popup-dismiss";

  await app.waitFor(ring);
  await app.hover(ring);
  await app.clock!.runFor(160);
  await app.waitFor(popover);
  expect(await app.count(backdrop)).toBe(0);

  // Remain hovered well past the old 120ms close loop; popover must stay visible
  await app.clock!.runFor(600);
  expect(await app.count(popover)).toBe(1);
  expect(await app.count(backdrop)).toBe(0);

  // Clicking pins the popover with modal click-outside dismiss
  await app.press(ring);
  await app.waitFor(backdrop);
  expect(await app.count(popover)).toBe(1);

  await app.press(backdrop);
  await app.waitUntil(() => app.count(popover) === 0);
});
