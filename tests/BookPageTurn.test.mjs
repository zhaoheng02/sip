/**
 * [INPUT]: Pure helpers from ../book-engine/src/page-turn.js
 * [OUTPUT]: Unit test coverage for tap zone geometry, wheel/trackpad inertia state machine, width presets, and target/scroll guards
 * [POS]: Fast Node unit tests for ebook pagination ergonomics (zero DOM/network dependencies)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  canElementScrollVertically,
  createWheelPageTurnState,
  isInteractiveClickTarget,
  resolvePageWidthLimit,
  resolveTapZone,
} from "../book-engine/src/page-turn.js";

test("resolvePageWidthLimit returns preset values and falls back to standard", () => {
  assert.equal(resolvePageWidthLimit("foliate", "narrow"), 620);
  assert.equal(resolvePageWidthLimit("foliate", "standard"), 760);
  assert.equal(resolvePageWidthLimit("foliate", "wide"), 960);
  assert.equal(resolvePageWidthLimit("foliate", "unknown"), 760);
  assert.equal(resolvePageWidthLimit("foliate", undefined), 760);

  assert.equal(resolvePageWidthLimit("pdf", "narrow"), 720);
  assert.equal(resolvePageWidthLimit("pdf", "standard"), 920);
  assert.equal(resolvePageWidthLimit("pdf", "wide"), 1160);
  assert.equal(resolvePageWidthLimit("pdf", null), 920);
});

test("resolveTapZone splits viewport into 25% / 50% / 25% and handles outer margins", () => {
  assert.equal(resolveTapZone({ clientX: 0, viewportWidth: 1000 }), "left");
  assert.equal(resolveTapZone({ clientX: 250, viewportWidth: 1000 }), "left");
  assert.equal(resolveTapZone({ clientX: 251, viewportWidth: 1000 }), "center");
  assert.equal(resolveTapZone({ clientX: 500, viewportWidth: 1000 }), "center");
  assert.equal(resolveTapZone({ clientX: 749, viewportWidth: 1000 }), "center");
  assert.equal(resolveTapZone({ clientX: 750, viewportWidth: 1000 }), "right");
  assert.equal(resolveTapZone({ clientX: 999, viewportWidth: 1000 }), "right");

  const contentRect = { left: 320, right: 680 };
  assert.equal(resolveTapZone({ clientX: 300, viewportWidth: 1000, contentRect }), "left");
  assert.equal(resolveTapZone({ clientX: 700, viewportWidth: 1000, contentRect }), "right");
  assert.equal(resolveTapZone({ clientX: 500, viewportWidth: 1000, contentRect }), "center");
});

test("createWheelPageTurnState turns once per discrete mouse wheel notch", () => {
  const wheel = createWheelPageTurnState();
  assert.equal(wheel.consume({ deltaY: 100, now: 1000 }), "next");
  assert.equal(wheel.consume({ deltaY: 100, now: 1300 }), "next");
  assert.equal(wheel.consume({ deltaY: -100, now: 1600 }), "prev");
  assert.equal(wheel.consume({ deltaY: 3, deltaMode: 1, now: 1900 }), "next");
});

test("createWheelPageTurnState absorbs trackpad inertia burst into a single turn", () => {
  const wheel = createWheelPageTurnState();
  const burst = [30, 24, 18, 12, 8, 4, 2];
  const actions = burst.map((deltaY, i) => wheel.consume({ deltaY, now: 1000 + i * 16 }));
  assert.deepEqual(
    actions.filter(Boolean),
    ["next"],
  );
  // Extending same decaying tail stays suppressed
  assert.equal(wheel.consume({ deltaY: 4, now: 1260 }), null);
  // Continuing slowly after 160ms+ pause starts a fresh turn
  assert.equal(wheel.consume({ deltaY: 60, now: 1600 }), "next");
});

test("createWheelPageTurnState handles immediate direction reversal cleanly", () => {
  const wheel = createWheelPageTurnState();
  assert.equal(wheel.consume({ deltaY: 60, now: 1000 }), "next");
  assert.equal(wheel.consume({ deltaY: -60, now: 1050 }), "prev");
});

test("createWheelPageTurnState ignores horizontal-dominant scrolls and tiny noise", () => {
  const wheel = createWheelPageTurnState();
  assert.equal(wheel.consume({ deltaX: 80, deltaY: 10, now: 1000 }), null);
  assert.equal(wheel.consume({ deltaX: 0, deltaY: 1.5, now: 1020 }), null);
  assert.equal(wheel.consume({ deltaX: 0, deltaY: -1, now: 1040 }), null);
});

test("isInteractiveClickTarget checks selector matching safely", () => {
  assert.equal(isInteractiveClickTarget(null), false);
  assert.equal(isInteractiveClickTarget({}), false);
  assert.equal(isInteractiveClickTarget({ closest: () => null }), false);
  assert.equal(
    isInteractiveClickTarget({ closest: (sel) => (sel.includes(".sip-vocab-mark") ? {} : null) }),
    true,
  );
});

test("canElementScrollVertically detects nested scroll containers and stops at boundary", () => {
  const scroller = {
    nodeType: 1,
    tagName: "DIV",
    scrollHeight: 500,
    clientHeight: 200,
    scrollTop: 50,
    style: { overflowY: "auto" },
    parentElement: null,
  };
  assert.equal(canElementScrollVertically(scroller, 40, null, false), true);
  assert.equal(canElementScrollVertically(scroller, -40, null, false), true);
  scroller.scrollTop = 0;
  assert.equal(canElementScrollVertically(scroller, -40, null, false), false);
  assert.equal(canElementScrollVertically(scroller, 40, null, false), true);
  scroller.scrollTop = 298;
  assert.equal(canElementScrollVertically(scroller, 40, null, false), false);
  assert.equal(canElementScrollVertically(scroller, 40, scroller, false), false);
  assert.equal(canElementScrollVertically({ ...scroller, scrollTop: 0 }, 40, scroller, true), true);
});
