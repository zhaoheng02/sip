/**
 * [INPUT]: historyGroups pure helpers and VisitHistoryItem fixtures
 * [OUTPUT]: Unit tests for date buckets, progress fractions, and status label keys
 * [POS]: Desktop pure-logic test suite for visit history helpers
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { describe, expect, test } from "nsh/test";
import type { VisitHistoryItem } from "../src/types";
import {
  classifyHistoryBucket,
  groupHistoryByDate,
  historyDisplayCopy,
  historyProgressFraction,
  historyStatusParts,
} from "../src/utils/historyGroups";

function makeItem(overrides: Partial<VisitHistoryItem> = {}): VisitHistoryItem {
  return {
    itemKey: "article:a1",
    kind: "article",
    itemId: "a1",
    title: "Test Article",
    sourceName: "Feed",
    sourceId: "f1",
    coverUrl: "",
    link: "https://example.com/a1",
    origin: "personal",
    visitedAt: Date.now(),
    progress: 0,
    positionSec: 0,
    durationSec: 0,
    page: 0,
    totalPages: 0,
    chapter: "",
    completed: false,
    isBookmarked: false,
    ...overrides,
  };
}

describe("historyGroups", () => {
  test("classifies timestamps into today, yesterday, week, and earlier", () => {
    const now = new Date(2026, 11, 29, 15, 0, 0).getTime();
    expect(classifyHistoryBucket(new Date(2026, 11, 29, 0, 1, 0).getTime(), now)).toBe("today");
    expect(classifyHistoryBucket(new Date(2026, 11, 28, 23, 59, 0).getTime(), now)).toBe("yesterday");
    expect(classifyHistoryBucket(new Date(2026, 11, 23, 12, 0, 0).getTime(), now)).toBe("week");
    expect(classifyHistoryBucket(new Date(2026, 11, 20, 12, 0, 0).getTime(), now)).toBe("earlier");
  });

  test("groups items preserving order and omitting empty buckets", () => {
    const now = new Date(2026, 11, 29, 15, 0, 0).getTime();
    const groups = groupHistoryByDate(
      [
        makeItem({ itemKey: "a1", visitedAt: now - 1000 }),
        makeItem({ itemKey: "a2", visitedAt: now - 2000 }),
        makeItem({ itemKey: "a3", visitedAt: new Date(2026, 11, 10, 10, 0, 0).getTime() }),
      ],
      now,
    );
    expect(groups.map((g) => g.bucket)).toEqual(["today", "earlier"]);
    expect(groups[0].items.map((i) => i.itemKey)).toEqual(["a1", "a2"]);
    expect(groups[1].items.map((i) => i.itemKey)).toEqual(["a3"]);
  });

  test("computes modality-specific progress fractions and status labels", () => {
    const skimmed = makeItem({ progress: 0 });
    expect(historyProgressFraction(skimmed)).toBe(0);
    expect(historyStatusParts(skimmed)).toEqual({ mode: "visited", key: "visited" });

    const reading = makeItem({ progress: 0.42 });
    expect(historyProgressFraction(reading)).toBeCloseTo(0.42, 2);
    expect(historyStatusParts(reading)).toEqual({ mode: "progress", key: "readPct", percent: 42 });

    const done = makeItem({ completed: true });
    expect(historyProgressFraction(done)).toBe(1);
    expect(historyStatusParts(done)).toEqual({ mode: "completed", key: "read" });

    const pod = makeItem({ kind: "podcast", positionSec: 734, durationSec: 2700 });
    expect(historyProgressFraction(pod)).toBeCloseTo(734 / 2700, 2);
    expect(historyStatusParts(pod).key).toBe("listenedAtTotal");

    const vid = makeItem({ kind: "video", completed: true });
    expect(historyStatusParts(vid)).toEqual({ mode: "completed", key: "watched" });

    const book = makeItem({ kind: "book", page: 42, totalPages: 210 });
    expect(historyProgressFraction(book)).toBeCloseTo(0.2, 2);
    expect(historyStatusParts(book)).toEqual({
      mode: "progress",
      key: "bookPage",
      page: 42,
      totalPages: 210,
    });
  });

  test("expands titleless and short-titled X posts cleanly", () => {
    expect(
      historyDisplayCopy(
        makeItem({
          title: "前提是",
          summary: "前提是你要先做出真正好用的产品，不然分发只是放大噪音",
        }),
      ),
    ).toEqual({
      headline: "前提是你要先做出真正好用的产品，不然分发只是放大噪音",
      excerpt: "",
      headlineLines: 3,
      excerptLines: 0,
    });

    expect(
      historyDisplayCopy(
        makeItem({
          title: "这个说的很好",
          summary: "长期主义不是熬时间，而是每天都做对复利最有利的那件事",
        }),
      ),
    ).toEqual({
      headline: "这个说的很好",
      excerpt: "长期主义不是熬时间，而是每天都做对复利最有利的那件事",
      headlineLines: 2,
      excerptLines: 3,
    });
  });
});
