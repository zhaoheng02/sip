/**
 * [INPUT]: manualSignIn 的纯文本格式检查和界面语言。
 * [OUTPUT]: 验证两栏均拒绝导出文件。错误不回显输入。
 * [POS]: 只用虚构数据。无网络、登录窗口或持久化。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, test } from "nsh/test";
import { t } from "../src/utils/i18n";
import { manualEntryError } from "../src/utils/manualSignIn";

test("拒绝把整份浏览器导出文件存进任一输入栏，提示不回显内容", () => {
  for (const exported of [
    "# Netscape HTTP Cookie File\r\nprivate.example",
    "#HttpOnly_private.example TRUE / FALSE 0 test value",
    "private.example\tTRUE\t/\tFALSE\t0\ttest\tvalue",
    "private.example FALSE / TRUE 1 test value",
    '[{"domain":"private.example"}]',
    '{"cookies":[{"host":"private.example"}]}',
    "private.example\nsecond.example",
  ]) {
    const message = manualEntryError("reddit", exported, "");
    expect(message).toBe(t("manualSignIn.exportBlocked"));
    expect(manualEntryError("x", "example", exported)).toBe(message);
    expect(message?.includes("private.example")).toBe(false);
  }
  expect(manualEntryError("reddit", "site=value", "")).toBeNull();
});
