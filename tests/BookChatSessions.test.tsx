/**
 * [INPUT]: BookChatSessions 夹具挂载真实 BookReaderInspector 与 4 轮长对话历史、当前页上下文及可拦截删除的 mock。
 * [OUTPUT]: 验证深色模式下历史对话展示、标签切换（笔记/AI）、新对话/历史对话往返切换、以及删除确认/取消/删除闭环。
 * [POS]: 防止标签页重建循环导致电子书伴读栏会话切换、删除与渲染卡死的回归测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

test("电子书伴读 · 标签切换、会话切换与删除弹窗闭环", async () => {
  using app = await open("./BookChatSessions.tsx", {
    platform: "macos",
    locale: "zh-CN",
    width: 520,
    height: 820,
    reducedMotion: true,
  });

  try {
    await app.setColorScheme("dark");
  } catch {
    // headless runner ignores theme switch when unsupported
  }

  await app.waitFor("id:book-chat-scroll");
  await app.waitFor("text:the uniqueness of naval");
  await app.waitFor("text:展开全部");
  await app.waitFor("text:第 4 轮要点分析");

  // Switch tabs: notes -> ai
  await app.press("id:book-tab-notes");
  await app.waitFor("text:TAB:notes CHATS:1 DELETED:");
  await app.press("id:book-tab-ai");
  await app.waitFor("text:TAB:ai CHATS:1 DELETED:");
  await app.waitFor("id:book-chat-scroll");

  // Switch to + 新对话
  await app.press("id:book-chat-new");
  await app.waitFor("text:自动附带当前页或全文；划选文字即可替换上下文");
  expect(app.shows("text:第 4 轮要点分析")).toBe(false);

  // Switch back to historical session
  await app.press("id:book-chat-session-bchat:naval:1");
  await app.waitFor("text:展开全部");
  await app.waitFor("text:第 4 轮要点分析");
  expect(app.shows("text:自动附带当前页或全文；划选文字即可替换上下文")).toBe(false);

  // Open delete modal and cancel
  await app.press("id:book-chat-delete-bchat:naval:1");
  await app.waitFor("id:book-chat-delete-modal");
  await app.waitFor("text:删除这条阅读对话？");
  await app.press("id:book-chat-delete-cancel");
  await app.waitUntil(() => !app.shows("id:book-chat-delete-modal"));
  await app.waitFor("text:TAB:ai CHATS:1 DELETED:");

  // Re-open delete modal and confirm delete
  await app.press("id:book-chat-delete-bchat:naval:1");
  await app.waitFor("id:book-chat-delete-confirm");
  await app.press("id:book-chat-delete-confirm");
  await app.waitFor("text:TAB:ai CHATS:0 DELETED:bchat:naval:1");
  await app.waitFor("text:自动附带当前页或全文；划选文字即可替换上下文");
}, 30000);
