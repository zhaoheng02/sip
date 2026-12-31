import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ws = readFileSync(new URL("../src/components/BookReaderWorkspace.tsx", import.meta.url), "utf8");
const insp = readFileSync(new URL("../src/components/BookReaderInspector.tsx", import.meta.url), "utf8");
const engine = readFileSync(new URL("../book-engine/src/sip-book-engine.js", import.meta.url), "utf8");
const scroller = readFileSync(new URL("../book-engine/src/continuous-scroller.js", import.meta.url), "utf8");

test("BookReaderWorkspace defers pdfFull extraction and gates relocate context refresh", () => {
  const effectIdx = ws.indexOf("Lazily extract lightweight page context only when AI companion tab is opened");
  assert.ok(effectIdx > -1);
  const effectSnippet = ws.slice(effectIdx, effectIdx + 400);
  assert.ok(!effectSnippet.includes('mode: "pdfFull"'));

  const relocateIdx = ws.indexOf('if (type === "relocate")');
  const relocateEnd = ws.indexOf('if (type === "undoHighlight")', relocateIdx);
  assert.ok(relocateIdx > -1 && relocateEnd > relocateIdx);
  const relocateSnippet = ws.slice(relocateIdx, relocateEnd);
  assert.ok(relocateSnippet.includes("schedulePageAiContextExtract(260)"));
  assert.ok(relocateSnippet.includes('inspectorVisible() && inspectorTab() === "ai"'));
  assert.ok(relocateSnippet.includes('if (moved && reason !== "resize")'));
  assert.ok(ws.includes("onEnsurePdfFullContext={ensurePdfFullContext}"));
});

test("BookReaderInspector triggers onEnsurePdfFullContext on PDF send and keeps notes badge reactive", () => {
  assert.ok(insp.includes("props.onEnsurePdfFullContext"));
  assert.ok(insp.includes("BOOK_INSPECTOR_TABS.map"));
  assert.ok(insp.includes("bookTabBadge(item.key)"));
});

test("book-engine bounds PDF full extraction and avoids waterfall innerText reflow storms", () => {
  assert.ok(engine.includes("Math.min(this.pdfTotalPages, 400)"));
  assert.ok(engine.includes("now - startedAt > 4500"));
  assert.ok(engine.includes("this.lastEmittedAiContextKey"));
  assert.ok(engine.includes("this.continuousScroller.mounted?.get?.(this.continuousScroller.activeIndex)"));
  assert.ok(scroller.includes("Math.abs(measured - prevH) < 2"));
  assert.ok(scroller.includes("entry.resizeBurstCount > 6"));
});
