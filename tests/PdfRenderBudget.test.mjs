/**
 * [INPUT]: Pure helpers from ../book-engine/src/pdf-render-budget.js
 * [OUTPUT]: Unit tests for PDF canvas scale capping, PDF.js 6.x viewport rect conversion, scroll virtualization window, and render queue priority
 * [POS]: Fast Node unit tests protecting PDF memory/latency guardrails (zero DOM/network dependencies)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_PDF_CANVAS_DIM,
  DEFAULT_MAX_PDF_CANVAS_PIXELS,
  computeCappedPdfScale,
  computePdfVirtualWindow,
  pickNextPdfPageToRender,
  viewportRectFromPdfRect,
} from "../book-engine/src/pdf-render-budget.js";

test("computeCappedPdfScale preserves normal 1x zoom and clamps extreme HiDPI zoom", () => {
  // Standard A4-like page (595 x 842) at 100% width 920, dpr 2 -> 1840x2604 (~4.8M px) stays uncapped
  const normal = computeCappedPdfScale({
    displayWidth: 920,
    pageWidth: 595,
    pageHeight: 842,
    dpr: 2,
  });
  assert.equal(normal.width, 1840);
  assert.ok(normal.height >= 2600 && normal.height <= 2610);
  assert.ok(normal.width * normal.height <= DEFAULT_MAX_PDF_CANVAS_PIXELS);

  // 300% zoom wide page on Retina (dpr 2) would otherwise allocate 6960x9843 (~68.5M px / 274 MB RGBA)
  const zoomed = computeCappedPdfScale({
    displayWidth: 3480,
    pageWidth: 595,
    pageHeight: 842,
    dpr: 2,
  });
  assert.ok(zoomed.width <= DEFAULT_MAX_PDF_CANVAS_DIM);
  assert.ok(zoomed.height <= DEFAULT_MAX_PDF_CANVAS_DIM);
  assert.ok(zoomed.width * zoomed.height <= DEFAULT_MAX_PDF_CANVAS_PIXELS);
  assert.ok(zoomed.scale > 0.25);

  // Quantized scale is snapped to 0.05 increments
  assert.equal(Math.round(zoomed.quantizedScale * 20), zoomed.quantizedScale * 20);
});

test("viewportRectFromPdfRect works with PDF.js 6.x convertToViewportPoint", () => {
  // Simulate PDF bottom-left origin -> viewport top-left origin with height 800
  const vp6 = {
    convertToViewportPoint(x, y) {
      return [x, 800 - y];
    },
  };
  assert.deepEqual(viewportRectFromPdfRect(vp6, [70, 580, 120, 595]), [70, 220, 120, 205]);

  // Simulate legacy fallback when convertToViewportPoint is absent
  const vpLegacy = {
    convertToViewportRectangle(r) {
      return [r[0], 800 - r[1], r[2], 800 - r[3]];
    },
  };
  assert.deepEqual(viewportRectFromPdfRect(vpLegacy, [10, 20, 30, 40]), [10, 780, 30, 760]);

  // Invalid inputs return null safely
  assert.equal(viewportRectFromPdfRect(null, [1, 2, 3, 4]), null);
  assert.equal(viewportRectFromPdfRect(vp6, [1, 2]), null);
  assert.equal(viewportRectFromPdfRect(vp6, [1, Number.NaN, 3, 4]), null);
  assert.equal(viewportRectFromPdfRect({}, [1, 2, 3, 4]), null);
});

test("computePdfVirtualWindow retains visible pages plus radius and bounds to [1, totalPages]", () => {
  const win = computePdfVirtualWindow({
    anchorPage: 20,
    visiblePages: [19, 20],
    totalPages: 53,
    keepRadius: 5,
  });
  assert.equal(win.minPage, 14);
  assert.equal(win.maxPage, 25);
  assert.equal(win.keepSet.has(14), true);
  assert.equal(win.keepSet.has(25), true);
  assert.equal(win.keepSet.has(13), false);
  assert.equal(win.keepSet.has(26), false);

  // Near start boundary
  const startWin = computePdfVirtualWindow({
    anchorPage: 1,
    visiblePages: [1, 2],
    totalPages: 53,
    keepRadius: 5,
  });
  assert.equal(startWin.minPage, 1);
  assert.equal(startWin.maxPage, 7);

  // Distant visible page expands window without dropping anchor
  const wideWin = computePdfVirtualWindow({
    anchorPage: 10,
    visiblePages: [10, 14],
    totalPages: 53,
    keepRadius: 2,
  });
  assert.equal(wideWin.minPage, 8);
  assert.equal(wideWin.maxPage, 16);
});

test("pickNextPdfPageToRender prioritizes visible pages closest to anchorPage", () => {
  assert.equal(pickNextPdfPageToRender(new Set(), new Set([1]), 1), null);
  assert.equal(
    pickNextPdfPageToRender(new Set([2, 3, 18, 19, 22]), new Set([19, 20]), 20),
    19
  );
  assert.equal(
    pickNextPdfPageToRender(new Set([2, 5, 25, 29]), new Set([10]), 27),
    25
  );
});

test("renderPdfLayout paginated branch mounts spread before calling enqueuePdfHydrate", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(
    path.resolve(here, "../book-engine/src/sip-book-engine.js"),
    "utf8"
  );
  const start = src.indexOf("if (!isScroll) {");
  assert.ok(start > 0, "expected !isScroll branch in renderPdfLayout");
  const end = src.indexOf("} else {", start);
  assert.ok(end > start, "expected closing } else { after !isScroll branch");
  const branch = src.slice(start, end);
  const appendIdx = branch.indexOf("host.appendChild(spread)");
  const enqueueIdx = branch.indexOf("this.enqueuePdfHydrate(");
  const visibleIdx = branch.indexOf("this.pdfVisiblePages.add(");
  assert.ok(appendIdx > 0, "expected host.appendChild(spread) in paginated branch");
  assert.ok(enqueueIdx > 0, "expected enqueuePdfHydrate in paginated branch");
  assert.ok(visibleIdx > 0, "expected pdfVisiblePages.add in paginated branch");
  assert.ok(
    appendIdx < enqueueIdx,
    "host.appendChild(spread) must run before enqueuePdfHydrate so shell.isConnected is true"
  );
  assert.ok(
    appendIdx < visibleIdx,
    "host.appendChild(spread) must run before recording visible pages"
  );
});
