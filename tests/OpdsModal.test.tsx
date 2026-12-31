/**
 * [INPUT]: OpdsModal.tsx 隔离窗口与合成 OPDS 回执。
 * [OUTPUT]: 验证桌面端书架导入菜单直达 OPDS 标签、模板芯片预填与自动展开登录、401 报错展开认证、测试回填书库名、精简公共书库与小众折叠。
 * [POS]: nsh test 自动执行的桌面 OPDS 交互回归用例。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

test("书架导入菜单直达 OPDS 标签，置顶连接表单并折叠小众公共书库", async () => {
  using app = await open("./OpdsModal.tsx", {
    platform: "macos",
    locale: "zh-CN",
  });
  await app.waitFor("id:bookshelf-import-more-btn");
  await app.press("id:bookshelf-import-more-btn");
  await app.waitFor("id:shelf-import-opds");
  await app.press("id:shelf-import-opds");

  // 置顶自建表单直接可见，无需再点展开手动表单
  await app.waitFor("id:opds-url-input");
  await app.waitFor("id:opds-tpl-komga");
  expect(app.shows("id:opds-user-input")).toBe(false);

  // 精选公共书库可见，已移除 Wikisource/Unglue，小众/外语默认折叠
  await app.waitFor("id:public-add-fireside");
  await app.waitFor("id:opds-preset-standardebooks");
  expect(app.shows("id:public-add-wikisource")).toBe(false);
  expect(app.shows("id:public-add-unglue")).toBe(false);
  expect(app.shows("id:public-add-textos")).toBe(false);

  // 点 Komga 模板芯片自动填地址并展开账号密码
  await app.press("id:opds-tpl-komga");
  await app.waitFor("id:opds-user-input");
  await app.waitFor("id:opds-pass-input");

  // 展开小众与外语书库后一键添加
  await app.press("id:opds-more-public");
  await app.waitFor("id:public-add-textos");
  await app.press("id:public-add-textos");
  await app.waitUntil(() => app.accessibility("id:public-add-textos")?.disabled === true);
});

test("OPDS 测试遇到 401 自动展开认证区，连通后自动回填标题", async () => {
  using app = await open("./OpdsModal.tsx", {
    platform: "macos",
    locale: "zh-CN",
  });
  await app.waitFor("id:bookshelf-import-more-btn");
  await app.press("id:bookshelf-import-more-btn");
  await app.press("id:shelf-import-opds");
  await app.waitFor("id:opds-url-input");

  // 未展开认证区直接测试需认证地址 → 自动展开
  await app.type("id:opds-url-input", "http://192.168.1.20:8083/auth-needed/opds");
  await app.press("text:测试");
  await app.waitFor("id:opds-user-input");
  await app.waitUntil(() => app.texts().some((t) => t.includes("需要账号认证")));

  // 填入账号后测试成功，自动回填名称
  await app.type("id:opds-user-input", "reader");
  await app.press("text:测试");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Home Calibre")));
});
