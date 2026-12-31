/**
 * [INPUT]: thoughtDrafts 草稿存储工具。
 * [OUTPUT]: 验证已有划线与新选文草稿的保存、读取、基线一致自动清除、显式清除、同源重叠选文找回及 40 条 LRU 上限。
 * [POS]: 划线写想法打断不丢失机制的纯单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { beforeEach, describe, expect, test } from "nsh/test";
import {
  clearAllThoughtDraftsForTest,
  clearThoughtDraft,
  findSelectionThoughtDraft,
  getThoughtDraft,
  hasThoughtDraft,
  highlightDraftKey,
  selectionDraftKey,
  setThoughtDraft,
} from "../src/store/thoughtDrafts";

describe("thoughtDrafts store", () => {
  beforeEach(() => {
    clearAllThoughtDraftsForTest();
  });

  test("已有划线草稿支持写入、读取、与基线一致自动清除及显式清除", () => {
    const key = highlightDraftKey("hl-1");
    expect(hasThoughtDraft(key)).toBe(false);
    expect(getThoughtDraft(key)).toBeUndefined();

    setThoughtDraft(key, "这段论述很关键", { baseline: "" });
    expect(hasThoughtDraft(key)).toBe(true);
    expect(getThoughtDraft(key)).toBe("这段论述很关键");

    // 改回与原想法相同（忽略首尾空白）时自动清除草稿
    setThoughtDraft(key, "  ", { baseline: "" });
    expect(hasThoughtDraft(key)).toBe(false);

    setThoughtDraft(key, "旧想法+新补充", { baseline: "旧想法" });
    expect(getThoughtDraft(key)).toBe("旧想法+新补充");
    clearThoughtDraft(key);
    expect(hasThoughtDraft(key)).toBe(false);
  });

  test("新选文支持精确匹配及同源重叠选文找回", () => {
    const orig = {
      sourceKind: "book",
      sourceId: "book-1",
      sourceUrl: "sip://book/book-1?page=12",
      quoteOrig: "A brand new passage to think about",
    };
    const key = selectionDraftKey(orig);
    setThoughtDraft(key, "先记一半想法", {
      sourceKind: orig.sourceKind,
      sourceId: orig.sourceId,
      quote: orig.quoteOrig,
    });

    // 精确匹配
    expect(findSelectionThoughtDraft(orig)).toEqual({ key, text: "先记一半想法" });

    // 轻微重划（重叠子串）也能找回
    expect(
      findSelectionThoughtDraft({
        ...orig,
        sourceUrl: "sip://book/book-1?page=12&v=2",
        quoteOrig: "new passage to think",
      })
    ).toEqual({ key, text: "先记一半想法" });

    // 不同来源不串草稿
    expect(
      findSelectionThoughtDraft({
        ...orig,
        sourceId: "book-2",
        quoteOrig: "new passage to think",
      })
    ).toBeNull();
  });

  test("超过 40 条草稿时淘汰最早项", () => {
    const originalNow = Date.now;
    let tick = 1_000;
    Date.now = () => ++tick;
    try {
      for (let i = 0; i < 45; i++) {
        setThoughtDraft(highlightDraftKey(`hl-${i}`), `draft-${i}`);
      }
    } finally {
      Date.now = originalNow;
    }

    expect(hasThoughtDraft(highlightDraftKey("hl-0"))).toBe(false);
    expect(hasThoughtDraft(highlightDraftKey("hl-4"))).toBe(false);
    expect(hasThoughtDraft(highlightDraftKey("hl-5"))).toBe(true);
    expect(hasThoughtDraft(highlightDraftKey("hl-44"))).toBe(true);
  });
});
