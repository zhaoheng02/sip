/**
 * [INPUT]: extractDocumentToc, resolveActiveTocIndex, stepTocHeading, buildTocJumpProbeOffsets, createTocJumpController, and appShortcuts helpers.
 * [OUTPUT]: verifies article TOC extraction (duplicates, depth normalization, visual-height weights), probe offset planning, culling-aware jump convergence/image-settle locking, customizable in-app shortcut resolution/conflict/patch logic, Space key capture, and selection-scoped combo precedence.
 * [POS]: Unit test suite for #127 and TOC anchor jump reliability.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { describe, expect, test } from "nsh/test";
import { TextView } from "nsh/base";
import {
  buildTocJumpProbeOffsets,
  createTocJumpController,
  extractDocumentToc,
  resolveActiveTocIndex,
  stepTocHeading,
  type TocHeading,
  type TocScrollMetrics,
} from "../src/utils/articleToc";
import {
  areAppShortcutsAtDefault,
  buildAppShortcutsPatch,
  findAppShortcutConflict,
  isReadingShortcutCombo,
  isSelectionShortcutCombo,
  keyEventToAppShortcut,
  resolveAppShortcuts,
} from "../src/utils/appShortcuts";

function createFakeTimers() {
  let nextId = 1;
  let now = 1000;
  const queue = new Map<number, { at: number; cb: () => void }>();

  const setTimeoutFn = (cb: () => void, ms: number) => {
    const id = nextId++;
    queue.set(id, { at: now + ms, cb });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (timer: ReturnType<typeof setTimeout>) => {
    queue.delete(timer as unknown as number);
  };

  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, item] of queue) {
        if (item.at <= target && item.at < earliestAt) {
          earliestAt = item.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = queue.get(earliestId)!;
      queue.delete(earliestId);
      now = entry.at;
      entry.cb();
    }
    now = target;
  };

  return {
    setTimeoutFn,
    clearTimeoutFn,
    nowFn: () => now,
    advance,
  };
}

describe("articleToc", () => {
  test("extracts nested headings with normalized depth and distinct ranges for duplicates", () => {
    const md = [
      "## Overview",
      "",
      "Intro paragraph.",
      "",
      "### Details",
      "",
      "Body text about details.",
      "",
      "### Details",
      "",
      "Second details section.",
      "",
      "#### Deep",
      "",
      "Wrap up.",
    ].join("\n");

    const doc = TextView.parse(md);
    const toc = extractDocumentToc(doc);
    expect(toc.length).toBe(4);
    expect(toc.map((h) => h.text)).toEqual(["Overview", "Details", "Details", "Deep"]);
    expect(toc.map((h) => h.depth)).toEqual([0, 1, 1, 2]);
    // Duplicate headings must resolve to strictly advancing ranges.
    expect(toc[2].start).toBeGreaterThan(toc[1].start);
    expect(toc[3].start).toBeGreaterThan(toc[2].start);
    expect(toc[0].ratio).toBe(0);
    expect(toc[0].blockIndex).toBe(0);
    expect(toc[0].blockRatio).toBe(0);
    expect(toc[0].visualRatio).toBe(0);
    expect(toc[3].ratio).toBeGreaterThan(toc[2].ratio);
    expect(toc[3].blockIndex!).toBeGreaterThan(toc[2].blockIndex!);
    expect(toc[3].blockCount).toBe(doc.blocks.length);
  });

  test("weights image blocks higher in visualRatio than plain text blocks", () => {
    const doc = {
      blocks: [
        { type: "heading", level: 2, content: [{ type: "text", text: "Cover" }] },
        { type: "paragraph", content: [{ type: "image", src: "https://example.com/1.png", alt: "1" }] },
        { type: "paragraph", content: [{ type: "image", src: "https://example.com/2.png", alt: "2" }] },
        { type: "heading", level: 2, content: [{ type: "text", text: "Tools" }] },
        { type: "paragraph", content: [{ type: "text", text: "Short note." }] },
        { type: "paragraph", content: [{ type: "text", text: "Another short note." }] },
      ],
    } as any;

    const toc = extractDocumentToc(doc);
    expect(toc.length).toBe(2);
    expect(toc[1].blockRatio).toBeCloseTo(0.5, 4);
    // Two tall images precede "Tools", so visualRatio is substantially higher than uniform blockRatio.
    expect(toc[1].visualRatio!).toBeGreaterThan(toc[1].blockRatio! + 0.25);
    expect(toc[1].ratio).toBe(toc[1].visualRatio);
  });

  test("resolves active section and steps cleanly within bounds", () => {
    const headings = [
      { id: "0", level: 2, depth: 0, text: "A", start: 0, end: 1, ratio: 0 },
      { id: "1", level: 2, depth: 0, text: "B", start: 50, end: 51, ratio: 0.5 },
      { id: "2", level: 2, depth: 0, text: "C", start: 90, end: 91, ratio: 0.9 },
    ];
    expect(resolveActiveTocIndex([], 0.5)).toBe(-1);
    expect(resolveActiveTocIndex(headings, 0.1)).toBe(0);
    expect(resolveActiveTocIndex(headings, 0.5)).toBe(1);
    expect(resolveActiveTocIndex(headings, 0.95)).toBe(2);
    expect(resolveActiveTocIndex(headings, 0.1, 2)).toBe(2);
    expect(stepTocHeading(headings, 0, 1)?.index).toBe(1);
    expect(stepTocHeading(headings, 0, -1)?.index).toBe(0);
    expect(stepTocHeading(headings, 2, 1)?.index).toBe(2);
  });

  test("plans deduplicated, clamped jump probe offsets with expanding fallbacks", () => {
    const heading: TocHeading = {
      id: "h-mid",
      level: 2,
      depth: 0,
      text: "Tools",
      start: 400,
      end: 405,
      ratio: 0.72,
      blockRatio: 0.5,
      visualRatio: 0.72,
    };
    const metrics: TocScrollMetrics = {
      scrollY: 0,
      viewportHeight: 600,
      bodyTop: 200,
      bodyHeight: 5000,
      maxScroll: 4600,
    };
    const probes = buildTocJumpProbeOffsets(heading, metrics);
    expect(probes.length).toBeGreaterThanOrEqual(3);
    expect(probes.length).toBeLessThanOrEqual(6);
    // First probe uses blockRatio to match NSH uniform placeholder heights.
    expect(probes[0]).toBe(Math.round(200 + 0.5 * 5000 - 600 * 0.35));
    // Second probe uses visualRatio.
    expect(probes[1]).toBe(Math.round(200 + 0.72 * 5000 - 600 * 0.35));
    for (const p of probes) {
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(metrics.maxScroll);
    }
    // No two probes should sit closer than minGap.
    const minGap = Math.max(120, metrics.viewportHeight * 0.35);
    for (let i = 0; i < probes.length; i++) {
      for (let j = i + 1; j < probes.length; j++) {
        expect(Math.abs(probes[i] - probes[j])).toBeGreaterThanOrEqual(minGap);
      }
    }
  });

  test("createTocJumpController pre-scrolls unvisited headings and settles on revealRange movement", () => {
    const timers = createFakeTimers();
    const scrolls: number[] = [];
    const reveals: { start: number; end: number }[] = [];
    let scrollY = 0;
    const metrics: TocScrollMetrics = {
      scrollY: 0,
      viewportHeight: 600,
      bodyTop: 100,
      bodyHeight: 5000,
      maxScroll: 4500,
    };
    const heading: TocHeading = {
      id: "h1",
      level: 2,
      depth: 0,
      text: "Tools",
      start: 500,
      end: 505,
      ratio: 0.65,
      blockRatio: 0.5,
      visualRatio: 0.65,
    };

    const ctrl = createTocJumpController({
      getMetrics: () => ({ ...metrics, scrollY }),
      scrollTo: (y) => {
        scrolls.push(y);
        scrollY = y;
      },
      revealRange: (range) => {
        reveals.push(range);
      },
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      nowFn: timers.nowFn,
    });

    ctrl.jump(heading);
    expect(scrolls.length).toBe(1);
    expect(reveals.length).toBe(0);
    expect(ctrl.isProgrammatic()).toBe(true);

    timers.advance(80);
    expect(reveals.length).toBe(1);
    expect(reveals[0]).toEqual({ start: 500, end: 505 });

    // Simulate revealRange landing on the actual heading.
    scrollY += 180;
    ctrl.onScroll(scrollY);
    expect(ctrl.isProgrammatic()).toBe(false);

    // No further probes should fire after settling.
    timers.advance(500);
    expect(scrolls.length).toBe(1);
    expect(reveals.length).toBe(1);
  });

  test("createTocJumpController falls back to next probe when revealRange does not move scroll", () => {
    const timers = createFakeTimers();
    const scrolls: number[] = [];
    const reveals: { start: number; end: number }[] = [];
    let scrollY = 0;
    const metrics: TocScrollMetrics = {
      scrollY: 0,
      viewportHeight: 600,
      bodyTop: 100,
      bodyHeight: 5000,
      maxScroll: 4500,
    };
    const heading: TocHeading = {
      id: "h1",
      level: 2,
      depth: 0,
      text: "Tools",
      start: 500,
      end: 505,
      ratio: 0.72,
      blockRatio: 0.5,
      visualRatio: 0.72,
    };

    const ctrl = createTocJumpController({
      getMetrics: () => ({ ...metrics, scrollY }),
      scrollTo: (y) => {
        scrolls.push(y);
        scrollY = y;
      },
      revealRange: (range) => {
        reveals.push(range);
        if (reveals.length === 2) {
          // Second probe materialized the block and revealRange moved the view.
          scrollY += 140;
          ctrl.onScroll(scrollY);
        }
      },
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      nowFn: timers.nowFn,
    });

    ctrl.jump(heading);
    expect(scrolls.length).toBe(1);
    timers.advance(80);
    expect(reveals.length).toBe(1);

    // First reveal produced no movement; controller advances to probe 1 after 160ms.
    timers.advance(160);
    expect(scrolls.length).toBe(2);
    timers.advance(80);
    expect(reveals.length).toBe(2);
    expect(ctrl.isProgrammatic()).toBe(false);

    timers.advance(500);
    expect(scrolls.length).toBe(2);
  });

  test("createTocJumpController reveals already-visited heading directly without pre-scrolling", () => {
    const timers = createFakeTimers();
    const scrolls: number[] = [];
    const reveals: { start: number; end: number }[] = [];
    let scrollY = 3000;
    const metrics: TocScrollMetrics = {
      scrollY: 3000,
      viewportHeight: 600,
      bodyTop: 100,
      bodyHeight: 5000,
      maxScroll: 4500,
    };
    const heading: TocHeading = {
      id: "h1",
      level: 2,
      depth: 0,
      text: "Middle",
      start: 200,
      end: 206,
      ratio: 0.4,
      blockRatio: 0.4,
      visualRatio: 0.4,
    };

    const ctrl = createTocJumpController({
      getMetrics: () => ({ ...metrics, scrollY }),
      scrollTo: (y) => {
        scrolls.push(y);
        scrollY = y;
      },
      revealRange: (range) => {
        reveals.push(range);
        scrollY = 1900;
        ctrl.onScroll(scrollY);
      },
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      nowFn: timers.nowFn,
    });

    ctrl.onScroll(3000);
    ctrl.jump(heading);
    expect(scrolls.length).toBe(0);
    expect(reveals.length).toBe(1);
    expect(ctrl.isProgrammatic()).toBe(false);
  });

  test("createTocJumpController stops at bottom boundary without sweeping backwards", () => {
    const timers = createFakeTimers();
    const scrolls: number[] = [];
    const reveals: { start: number; end: number }[] = [];
    let scrollY = 0;
    const metrics: TocScrollMetrics = {
      scrollY: 0,
      viewportHeight: 600,
      bodyTop: 100,
      bodyHeight: 5000,
      maxScroll: 4500,
    };
    const lastHeading: TocHeading = {
      id: "h-last",
      level: 2,
      depth: 0,
      text: "Footer Info",
      start: 4000,
      end: 4011,
      ratio: 0.96,
      blockRatio: 0.96,
      visualRatio: 0.96,
    };

    const ctrl = createTocJumpController({
      getMetrics: () => ({ ...metrics, scrollY }),
      scrollTo: (y) => {
        scrolls.push(y);
        scrollY = y;
      },
      revealRange: (range) => {
        reveals.push(range);
      },
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      nowFn: timers.nowFn,
    });

    ctrl.jump(lastHeading);
    expect(scrolls).toEqual([4500]);
    timers.advance(80);
    expect(reveals.length).toBe(1);
    timers.advance(500);
    expect(scrolls).toEqual([4500]);
    expect(reveals.length).toBe(1);
    expect(ctrl.isProgrammatic()).toBe(false);
  });

  test("createTocJumpController locks layout height changes during settle window and releases on cancel", () => {
    const timers = createFakeTimers();
    const reveals: { start: number; end: number }[] = [];
    let scrollY = 0;
    const metrics: TocScrollMetrics = {
      scrollY: 0,
      viewportHeight: 600,
      bodyTop: 0,
      bodyHeight: 600,
      maxScroll: 0,
    };
    const heading: TocHeading = {
      id: "h1",
      level: 2,
      depth: 0,
      text: "Section",
      start: 100,
      end: 107,
      ratio: 0.5,
      blockRatio: 0.5,
      visualRatio: 0.5,
    };

    const ctrl = createTocJumpController({
      getMetrics: () => ({ ...metrics, scrollY }),
      scrollTo: (y) => {
        scrollY = y;
      },
      revealRange: (range) => {
        reveals.push(range);
      },
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      nowFn: timers.nowFn,
    });

    expect(ctrl.onLayoutHeightChange()).toBe(false);
    ctrl.jump(heading);
    expect(reveals.length).toBe(1);

    expect(ctrl.onLayoutHeightChange()).toBe(true);
    expect(ctrl.isProgrammatic()).toBe(true);
    timers.advance(45);
    expect(reveals.length).toBe(2);
    expect(ctrl.isProgrammatic()).toBe(false);

    ctrl.cancel();
    expect(ctrl.onLayoutHeightChange()).toBe(false);
  });
});

describe("appShortcuts", () => {
  test("resolves defaults, patches overrides, and deletes reset entries", () => {
    expect(areAppShortcutsAtDefault({})).toBe(true);
    const patch = buildAppShortcutsPatch({}, { toggleToc: "g", prevHeading: "alt+up" });
    expect(patch.appShortcuts).toEqual({ toggleToc: "g" });
    expect(areAppShortcutsAtDefault({ appShortcuts: patch.appShortcuts })).toBe(false);
    const resolved = resolveAppShortcuts({ appShortcuts: patch.appShortcuts });
    expect(resolved.toggleToc).toBe("g");
    expect(resolved.prevHeading).toBe("alt+up");
    const cleared = buildAppShortcutsPatch({ appShortcuts: patch.appShortcuts }, { toggleToc: "shift+o" });
    expect(cleared.appShortcuts).toEqual({});
  });

  test("detects conflicts within same scope and allows selection-scoped sharing", () => {
    const resolved = resolveAppShortcuts({});
    expect(findAppShortcutConflict(resolved, "toggleToc", "s")).toBe("toggleBookmark");
    expect(findAppShortcutConflict(resolved, "selectionNote", "s")).toBe(null);
    expect(findAppShortcutConflict(resolved, "selectionNote", "h")).toBe("selectionHighlight");
    expect(isSelectionShortcutCombo(resolved, "h")).toBe(true);
    expect(isSelectionShortcutCombo(resolved, "n")).toBe(true);
    expect(isSelectionShortcutCombo(resolved, "s")).toBe(false);
    expect(isReadingShortcutCombo(resolved, "s")).toBe(true);
    expect(isReadingShortcutCombo(resolved, "h")).toBe(false);
  });

  test("captures single keys and modifier combos", () => {
    expect(keyEventToAppShortcut({
      key: " ",
      code: "Space",
      modifiers: { control: false, alt: false, shift: false, platform: false },
    } as any)).toEqual({
      kind: "shortcut",
      shortcut: "space",
    });
    expect(keyEventToAppShortcut({
      key: "g",
      modifiers: { control: false, alt: false, shift: false, platform: false },
    } as any)).toEqual({
      kind: "shortcut",
      shortcut: "g",
    });
    expect(keyEventToAppShortcut({
      key: "ArrowUp",
      modifiers: { control: false, alt: true, shift: false, platform: false },
    } as any)).toEqual({
      kind: "shortcut",
      shortcut: "alt+up",
    });
    expect(keyEventToAppShortcut({ key: "Escape" } as any)).toEqual({ kind: "cancel" });
    expect(keyEventToAppShortcut({ key: "Backspace" } as any)).toEqual({ kind: "clear" });
  });
});
