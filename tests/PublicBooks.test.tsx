/**
 * [INPUT]: Shelf 的合成古腾堡目录、Fireside 版本和模型回执。
 * [OUTPUT]: 验证书号对应的荐语、一键添加、同作选版、原名补搜和下载。
 * [POS]: 在真实发现页操作。测试环境不请求远端书库与模型。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { pickById } from "../src/utils/gutenbergShelf";
import { open, test, expect } from "nsh/test";

const field = "id:discover-book-query";


test("公版书库从中文找到精排版，展开同作并从正确来源入架", async () => {
  using app = await open("./Shelf.tsx",{platform:"macos",locale:"zh-CN"});
  await app.setViewport(960,800);
  await app.waitFor("id:shelf-discover");
  await app.press("id:shelf-discover");
  await app.waitFor("id:discover-tab-gutenberg");
  await app.press("id:discover-tab-gutenberg");
  await app.type(field,"傲慢与偏见");
  await app.submit(field);
  await app.waitFor("text:2 个版本");
  expect(app.shows("text:" + pickById("1342")!.intro)).toBe(true);
  expect(app.shows("id:book-ai-supplement")).toBe(false);
  await app.press("text:2 个版本");
  await app.waitFor("id:edition-choice-gutenberg-1342");
  await app.press("id:edition-main-opds");
  await app.waitFor("text:打开阅读");
});

test("显式补搜保留原结果，清空后旧结果消失，公共书库添加后隐藏", async () => {
  using app = await open("./Shelf.tsx",{platform:"macos",locale:"zh-CN"});
  await app.waitFor("id:shelf-discover");
  await app.press("id:shelf-discover");
  await app.waitFor("id:discover-tab-gutenberg");
  await app.press("id:discover-tab-gutenberg");
  await app.type(field,"合成外文书");
  await app.submit(field);
  await app.waitFor("id:book-ai-supplement");
  expect(app.shows("text:Lost in Translation")).toBe(false);
  await app.press("id:book-ai-supplement");
  await app.waitFor("text:Lost in Translation");
  expect(app.shows("text:书目 合成外文書")).toBe(true);
  await app.clear(field);
  expect(app.shows("text:Lost in Translation")).toBe(false);
  await app.press("id:discover-manage-plugins-btn");
  await app.waitFor("id:public-add-fireside");
  expect(app.shows("id:public-add-wikisource")).toBe(false);
  expect(app.shows("id:public-add-unglue")).toBe(false);
  expect(app.shows("id:public-add-textos")).toBe(false);
  expect(app.accessibility("id:public-add-fireside")?.disabled).toBe(true);
  await app.press("id:opds-more-public");
  await app.waitFor("id:public-add-textos");
  await app.press("id:public-add-textos");
  await app.waitUntil(() => app.accessibility("id:public-add-textos")?.disabled === true);
});

test("Windows 窄窗中单库失败仍能打开另一库结果，重试只刷新失败书库", async () => {
  using app = await open("./Shelf.tsx",{platform:"windows",width:820,height:720,locale:"zh-CN"});
  await app.waitFor("id:shelf-discover");
  await app.press("id:shelf-discover");
  await app.waitFor("id:discover-tab-gutenberg");
  await app.press("id:discover-tab-gutenberg");
  await app.type(field,"recover");
  await app.submit(field);
  await app.waitFor("text:合成目录超时");
  expect(app.shows("text:书目 recover")).toBe(true);
  await app.press("text:重试");
  await app.waitFor("id:edition-main-opds");
  expect(app.shows("text:合成目录超时")).toBe(false);
  expect(app.shows("text:书目 recover")).toBe(true);
  expect(app.shows("id:edition-main-opds")).toBe(true);
});
