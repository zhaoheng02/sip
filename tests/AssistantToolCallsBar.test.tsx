import { expect, open, test } from "nsh/test";

test("collapses tool calls by default and expands JSON-free human steps on click", async () => {
  const app = await open("./AssistantToolCallsBar.tsx", {
    platform: "macos",
    locale: "zh-CN",
    width: 640,
    height: 400,
  });

  await app.waitFor("id:assistant-tool-calls-bar");
  await app.waitFor("text:已完成 3 项操作（Renoise）");

  // Collapsed by default: list not shown, raw JSON not leaked
  expect(app.texts().join("")).not.toContain("seedance-2.0-byteplus");
  expect(app.texts().join("")).not.toContain("查询可用模型");

  // Expand
  await app.press("id:assistant-tool-calls-toggle");
  await app.waitFor("id:assistant-tool-calls-list");
  await app.waitFor("text:Renoise · 查询可用模型");
  await app.waitFor("text:Renoise · 提交生成任务 · 已展示交互组件");
  await app.waitFor("text:Renoise · 等待生成完成 · 1/1 finished. #1047392 image seedream-5-5: completed");
  expect(app.texts().join("")).not.toContain("seedance-2.0-byteplus");
  expect(app.texts().join("")).not.toContain('{"text"');

  // Collapse again
  await app.press("id:assistant-tool-calls-toggle");
  await app.waitFor("text:已完成 3 项操作（Renoise）");
  expect(app.texts().join("")).not.toContain("查询可用模型");
});
