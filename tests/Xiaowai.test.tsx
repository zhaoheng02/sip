/**
 * [INPUT]: 真实主界面与进程内独立会话。
 * [OUTPUT]: 验证全文与摘录隔离、三份 Markdown、失败重试、小歪入口、推荐依据、分析确认、草稿隔离和常用助理返回。
 * [POS]: 无需外部模型，覆盖普通助理未完成首次引导的情况。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import { shot, visible } from "./AssistantStudyChecks";

test("小歪单击打开独立对话，切换时保留草稿", async () => {
  using app = await open("./Xiaowai.tsx", {platform:"macos",locale:"zh-CN",width:1320,height:840});
  await app.waitFor("id:sidebar-xiaowai");
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-panel");
  expect(app.shows("id:assistant-onboarding-card")).toBe(false);
  await app.waitFor("id:xiaowai-why");
  expect(app.shows("id:xiaowai-evidence")).toBe(false);
  expect(app.shows("id:xiaowai-disclosure")).toBe(false);
  for (const [id, label] of [["read","打开原文"],["full","分析全文"],["check-source","分析摘录"],["why","为什么推荐"],["ignore","忽略这篇"]]) {
    expect(app.accessibility("id:xiaowai-"+id)?.label).toBe(label);
  }
  await shot(app, "xiaowai-reading");
  await app.press("id:xiaowai-why");
  await app.waitFor("id:xiaowai-evidence");
  await shot(app, "xiaowai-match");
  await app.press("id:xiaowai-check-source");
  await app.waitFor("id:xiaowai-disclosure");
  expect(app.shows("id:xiaowai-evidence")).toBe(false);
  await app.press("id:xiaowai-back");
  await app.waitFor("id:xiaowai-check-source");
  expect(app.storage()["analysis"]).toBe(undefined);
  await app.press("id:xiaowai-check-source");
  await app.waitFor("id:xiaowai-confirm");
  await app.press("id:xiaowai-confirm");
  await app.waitFor("text:有原句依据");
  const sent = JSON.parse(app.storage()["payload"]!);
  expect(sent.action).toBe("run");
  expect(sent.articleId).toBe(undefined);
  expect(sent.context).toContain("观测记录显示");
  expect(app.storage()["analysis"]).toContain("哪些有依据，哪些是推测");
  await app.press("id:xiaowai-cancel");
  await app.type("id:ai-composer-input", "核实这篇的证据");
  await app.waitFor("id:xiaowai-delegate");
  await shot(app, "xiaowai");
  await app.press("id:sidebar-assistant-btn");
  await app.waitUntil(() => !app.shows("id:xiaowai-panel"));
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-panel");
  expect(app.value("id:ai-composer-input")).toBe("核实这篇的证据");
  await app.setViewport(460,670);
  await shot(app, "xiaowai-compact");
  await app.press("id:assistant-header-persona-btn");
  await app.waitUntil(() => !app.shows("id:xiaowai-panel"));
});

test("小歪只有标题时不重复摘录，忽略文章不触发分析", async () => {
  using app = await open("./Xiaowai.tsx", {platform:"macos",locale:"zh-CN",width:1320,height:840,storage:{titleOnly:"1"}});
  await app.waitFor("id:sidebar-xiaowai");
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-read");
  for (const id of ["excerpt","check-source","why"]) expect(app.shows("id:xiaowai-"+id)).toBe(false);
  await app.press("id:xiaowai-full");
  await app.waitFor("id:xiaowai-disclosure");
  expect(app.storage()["analysis"]).toBe(undefined);
  await app.press("id:xiaowai-back");
  await app.press("id:xiaowai-ignore");
  await app.waitFor("id:xiaowai-check");
  expect(app.shows("id:xiaowai-item")).toBe(false);
  expect(app.storage()["analysis"]).toBe(undefined);
});

test("小歪英文窄窗可查看和取消摘录分析", async () => {
  using app = await open("./Xiaowai.tsx", {platform:"macos",locale:"en",width:1280,height:840});
  await app.waitFor("id:sidebar-xiaowai");
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-check-source");
  await app.setViewport(460,670);
  await app.waitUntil(() => !!visible(app,"xiaowai-ignore"));
  expect(app.accessibility("id:xiaowai-full")?.label).toBe("Analyze full article");
  await app.press("id:xiaowai-full");
  await app.waitUntil(() => !!visible(app,"xiaowai-confirm"));
  expect(app.shows("id:xiaowai-excerpt")).toBe(false);
  await app.press("id:xiaowai-back");
  await app.waitFor("id:xiaowai-check-source");
  expect(app.accessibility("id:xiaowai-check-source")?.label).toBe("Analyze excerpt");
  await app.press("id:xiaowai-check-source");
  await app.waitUntil(() => !!visible(app,"xiaowai-back"));
  for (const id of ["confirm","back","disclosure"]) {
    const frame = visible(app,"xiaowai-"+id)!;
    expect(frame).toBeTruthy();
    expect(frame.x + frame.width).toBeLessThanOrEqual(460.5);
  }
  await shot(app,"xiaowai-analysis");
  await app.press("id:xiaowai-back");
  await app.waitFor("id:xiaowai-read");
  expect(app.storage()["analysis"]).toBe(undefined);
});

test("全文按编号发送，汇总和两份回答在保存前就渲染表格", async () => {
  using app = await open("./Xiaowai.tsx", {platform:"macos",locale:"zh-CN",width:1320,height:940});
  await app.waitFor("id:sidebar-xiaowai");
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-full");
  await app.press("id:xiaowai-full");
  await app.waitFor("id:xiaowai-confirm");
  expect(app.storage()["analysis"]).toBe(undefined);
  await app.press("id:xiaowai-confirm");
  await app.waitFor("id:xiaowai-coverage");
  const sent = JSON.parse(app.storage()["payload"]!);
  expect(sent.action).toBe("runArticle");
  expect(sent.articleId).toBe("wetland");
  expect(sent.articleTitle).toBe("沿海湿地的冬天，候鸟回来了吗？");
  expect(sent.context).toBe("");
  expect(sent.question).toContain("全文");
  await app.waitFor("id:chat-md-table-grid");
  expect(app.shows("text:汇总鸟种")).toBe(true);
  expect(app.shows("text:斑头雁")).toBe(false);
  await app.press("id:xiaowai-workers");
  await app.waitFor("text:斑头雁");
  await app.waitFor("text:绿头鸭");
  await app.setViewport(460,860);
  await app.waitFor("id:chat-md-table-compact");
  await app.press("id:xiaowai-workers");
  await app.waitUntil(() => !app.shows("text:斑头雁"));
  await app.press("id:xiaowai-save");
  await app.waitUntil(() => !app.shows("id:xiaowai-task"));
  expect(app.storage()["saved"]).toContain("26009");
  expect(app.storage()["saved"]).toContain("[原文](sip://open/article/wetland)");
  expect(app.storage()["saved"]).toContain("| 2025 | 绿头鸭 |");
});

test("全文失败时不静默改发摘录，重试仍请求同篇文章", async () => {
  using app = await open("./Xiaowai.tsx", {platform:"macos",locale:"zh-CN",width:1320,height:840,storage:{errorOnce:"1"}});
  await app.waitFor("id:sidebar-xiaowai");
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-full");
  await app.press("id:xiaowai-full");
  await app.press("id:xiaowai-confirm");
  await app.waitFor("id:xiaowai-retry");
  const first = JSON.parse(app.storage()["payload"]!);
  expect(app.shows("id:xiaowai-answer")).toBe(false);
  await app.press("id:xiaowai-retry");
  await app.waitFor("id:xiaowai-coverage");
  const second = JSON.parse(app.storage()["payload"]!);
  expect(second.action).toBe("runArticle");
  expect(second.articleId).toBe(first.articleId);
  expect(second.jobId === first.jobId).toBe(false);
});
