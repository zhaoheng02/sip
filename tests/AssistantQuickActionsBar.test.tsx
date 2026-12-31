import { expect, open, test } from "nsh/test";

test("renders all 7 explore actions, fires agent-led turns immediately, and collapses/expands", async () => {
  const app = await open("./AssistantQuickActionsBar.tsx", {
    platform: "macos",
    locale: "zh-CN",
    width: 700,
    height: 400,
    storage: {},
  });

  await app.waitFor("id:assistant-quick-actions-bar");
  await app.waitFor("text:带我学透");
  await app.waitFor("text:每日新知");
  await app.waitFor("text:脑洞连线");
  await app.waitFor("text:唱个反调");
  await app.waitFor("text:随堂抽考");
  await app.waitFor("text:思想切片");
  await app.waitFor("text:一封来信");

  // Hidden prompt text is never shown on screen
  const visibleText = app.texts().join("");
  expect(visibleText).not.toContain("600字以内");
  expect(visibleText).not.toContain("sip_find_tools");
  expect(visibleText).not.toContain("年度数据报告");

  // Click 带我学透 -> immediately fires agent-led callback
  await app.press("id:assistant-master-concept-btn");
  await app.waitFor("text:master:1");

  // Click 一封来信 -> emits short label + full hidden prompt
  await app.press("id:assistant-action-letter-to-me");
  await app.waitFor("text:label:一封来信");
  expect(app.texts().join("")).not.toContain("len:0");

  // Collapse bar into single compact chip
  await app.press("id:assistant-actions-collapse-btn");
  await app.waitFor("id:assistant-actions-expand-btn");
  await app.waitFor("text:探索 · 7");
  expect(app.texts().join("")).not.toContain("脑洞连线");

  // Expand back
  await app.press("id:assistant-actions-expand-btn");
  await app.waitFor("id:assistant-quick-actions-bar");
  await app.waitFor("text:思想切片");
});
