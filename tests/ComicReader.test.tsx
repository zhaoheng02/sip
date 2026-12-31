/**
 * [INPUT]: buildComicPageSpreads, findSpreadIndexForPage, sortComicChapters, activeComicSession from ../src/store/comicStore; expect, test from "nsh/test"
 * [OUTPUT]: Comprehensive unit tests for RTL/LTR/Webtoon spread pairing, wide-spread solo interruption, chapter sorting, spread lookup, and exported view availability
 * [POS]: Automated regression suite for Sip Comic Browser & Reader
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, test } from "nsh/test";
import { ComicBrowserView } from "../src/components/ComicBrowserView";
import { ComicReaderView } from "../src/components/ComicReaderView";
import {
  activeComicSession,
  buildComicPageSpreads,
  findSpreadIndexForPage,
  openComicBrowser,
  openLocalCbzComic,
  sortComicChapters,
} from "../src/store/comicStore";

function makePages(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    url: `https://example.test/page-${i}.png`,
  }));
}

function indicesOf(spreads: Array<Array<{ index: number }>>): number[][] {
  return spreads.map((sp) => sp.map((p) => p.index));
}

test("buildComicPageSpreads: 空列表返回空数组", () => {
  expect(buildComicPageSpreads([], "rtl", "double", true, new Set())).toEqual([]);
  expect(buildComicPageSpreads([], "ltr", "double", false, new Set())).toEqual([]);
  expect(buildComicPageSpreads([], "webtoon", "double", true, new Set())).toEqual([]);
});

test("buildComicPageSpreads: 条漫与单页模式始终每页独立", () => {
  const pages = makePages(4);
  expect(indicesOf(buildComicPageSpreads(pages, "webtoon", "double", true, new Set([1])))).toEqual([
    [0],
    [1],
    [2],
    [3],
  ]);
  expect(indicesOf(buildComicPageSpreads(pages, "rtl", "single", true, new Set()))).toEqual([
    [0],
    [1],
    [2],
    [3],
  ]);
  expect(indicesOf(buildComicPageSpreads(pages, "ltr", "single", false, new Set()))).toEqual([
    [0],
    [1],
    [2],
    [3],
  ]);
});

test("buildComicPageSpreads: 美漫 LTR 双页顺序正确（含首页单页）", () => {
  const pages = makePages(6);
  expect(indicesOf(buildComicPageSpreads(pages, "ltr", "double", true, new Set()))).toEqual([
    [0],
    [1, 2],
    [3, 4],
    [5],
  ]);
  expect(indicesOf(buildComicPageSpreads(pages, "ltr", "double", false, new Set()))).toEqual([
    [0, 1],
    [2, 3],
    [4, 5],
  ]);
});

test("buildComicPageSpreads: 日漫 RTL 双页高页码在左、低页码在右", () => {
  const pages = makePages(6);
  // flexDirection: "row" 渲染 index 0 在左侧，index 1 在右侧
  // 因此日漫 RTL 阅读顺序必须是 [p+1, p]
  expect(indicesOf(buildComicPageSpreads(pages, "rtl", "double", true, new Set()))).toEqual([
    [0],
    [2, 1],
    [4, 3],
    [5],
  ]);
  expect(indicesOf(buildComicPageSpreads(pages, "rtl", "double", false, new Set()))).toEqual([
    [1, 0],
    [3, 2],
    [5, 4],
  ]);
});

test("buildComicPageSpreads: 跨页大图自动单独成组且不打乱后续配对", () => {
  const pages = makePages(7);
  const wide = new Set([2]);
  // LTR with cover offset: [0], [1] (because 2 is wide), [2], [3,4], [5,6]
  expect(indicesOf(buildComicPageSpreads(pages, "ltr", "double", true, wide))).toEqual([
    [0],
    [1],
    [2],
    [3, 4],
    [5, 6],
  ]);
  // RTL with cover offset: [0], [1], [2], [4,3], [6,5]
  expect(indicesOf(buildComicPageSpreads(pages, "rtl", "double", true, wide))).toEqual([
    [0],
    [1],
    [2],
    [4, 3],
    [6, 5],
  ]);
  // Leading wide page when cover offset is off
  expect(indicesOf(buildComicPageSpreads(makePages(4), "rtl", "double", false, new Set([0])))).toEqual([
    [0],
    [2, 1],
    [3],
  ]);
});

test("findSpreadIndexForPage: 精准定位单页与双页跨组", () => {
  const spreads = buildComicPageSpreads(makePages(6), "rtl", "double", true, new Set());
  expect(findSpreadIndexForPage(spreads, 0)).toBe(0);
  expect(findSpreadIndexForPage(spreads, 1)).toBe(1);
  expect(findSpreadIndexForPage(spreads, 2)).toBe(1);
  expect(findSpreadIndexForPage(spreads, 3)).toBe(2);
  expect(findSpreadIndexForPage(spreads, 4)).toBe(2);
  expect(findSpreadIndexForPage(spreads, 5)).toBe(3);
  expect(findSpreadIndexForPage([], 3)).toBe(0);
});

test("sortComicChapters: 按章节号正序与倒序稳定排列", () => {
  const chapters = [
    { id: "c10", title: "第 10 话", number: 10 },
    { id: "c2", title: "第 2 话", number: 2 },
    { id: "c1", title: "第 1 话", number: 1 },
    { id: "c2.5", title: "番外 2.5", number: "2.5" },
  ];
  expect(sortComicChapters(chapters, "asc").map((c) => c.id)).toEqual([
    "c1",
    "c2",
    "c2.5",
    "c10",
  ]);
  expect(sortComicChapters(chapters, "desc").map((c) => c.id)).toEqual([
    "c10",
    "c2.5",
    "c2",
    "c1",
  ]);
});

test("漫画模块导出契约完整", () => {
  expect(typeof ComicBrowserView).toBe("function");
  expect(typeof ComicReaderView).toBe("function");
  expect(typeof openComicBrowser).toBe("function");
  expect(typeof openLocalCbzComic).toBe("function");
  expect(typeof activeComicSession).toBe("function");
});
