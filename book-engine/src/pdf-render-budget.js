/**
 * [INPUT]: Pure numeric dimensions, PDF.js viewport/rect tuples, and page-set inputs from sip-book-engine.js and unit tests
 * [OUTPUT]: exports computeCappedPdfScale, viewportRectFromPdfRect, computePdfVirtualWindow, and pickNextPdfPageToRender
 * [POS]: Pure PDF rendering budget, virtualization window, queue priority, and PDF.js 6.x rect conversion helpers in book-engine/src/
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export const DEFAULT_MAX_PDF_CANVAS_DIM = 4096;
export const DEFAULT_MAX_PDF_CANVAS_PIXELS = 12_000_000;
export const DEFAULT_PDF_VIRTUAL_RADIUS = 5;

/**
 * Clamp PDF canvas render scale so HiDPI zoomed pages never allocate runaway GPU textures.
 */
export function computeCappedPdfScale({
  displayWidth,
  pageWidth,
  pageHeight,
  dpr = 1,
  maxCanvasDim = DEFAULT_MAX_PDF_CANVAS_DIM,
  maxCanvasPixels = DEFAULT_MAX_PDF_CANVAS_PIXELS,
}) {
  const safeW = Math.max(1, Number(pageWidth) || 612);
  const safeH = Math.max(1, Number(pageHeight) || 792);
  const safeDisplayW = Math.max(1, Number(displayWidth) || safeW);
  const safeDpr = Math.min(2, Math.max(1, Number(dpr) || 1));
  const rawScale = (safeDisplayW / safeW) * safeDpr;

  const maxDim = Math.max(256, Number(maxCanvasDim) || DEFAULT_MAX_PDF_CANVAS_DIM);
  const maxPx = Math.max(256 * 256, Number(maxCanvasPixels) || DEFAULT_MAX_PDF_CANVAS_PIXELS);

  const dimLimit = Math.min(maxDim / safeW, maxDim / safeH);
  const pixelLimit = Math.sqrt(maxPx / (safeW * safeH));
  const cap = Math.min(dimLimit, pixelLimit);
  const scale = Math.max(0.25, Math.min(rawScale, cap));

  const quantizedScale = Math.round(scale * 20) / 20;
  const width = Math.max(1, Math.round(safeW * scale));
  const height = Math.max(1, Math.round(safeH * scale));
  return { scale, width, height, quantizedScale };
}

/**
 * Convert a PDF user-space rectangle [x1, y1, x2, y2] to viewport coordinates [vx1, vy1, vx2, vy2].
 * Compatible with PDF.js 6.x where PageViewport.convertToViewportRectangle was removed.
 */
export function viewportRectFromPdfRect(viewport, pdfRect) {
  if (!viewport || !Array.isArray(pdfRect) || pdfRect.length < 4) return null;
  const coords = pdfRect.slice(0, 4).map(Number);
  if (coords.some((n) => !Number.isFinite(n))) return null;
  const [x1, y1, x2, y2] = coords;

  if (typeof viewport.convertToViewportPoint === "function") {
    const p1 = viewport.convertToViewportPoint(x1, y1);
    const p2 = viewport.convertToViewportPoint(x2, y2);
    if (
      Array.isArray(p1) &&
      Array.isArray(p2) &&
      p1.length >= 2 &&
      p2.length >= 2 &&
      [p1[0], p1[1], p2[0], p2[1]].every(Number.isFinite)
    ) {
      return [p1[0], p1[1], p2[0], p2[1]];
    }
    return null;
  }

  if (typeof viewport.convertToViewportRectangle === "function") {
    const r = viewport.convertToViewportRectangle(coords);
    if (Array.isArray(r) && r.length >= 4 && r.slice(0, 4).every(Number.isFinite)) {
      return [r[0], r[1], r[2], r[3]];
    }
  }

  return null;
}

/**
 * Compute the scroll-mode virtual window of pages to keep hydrated around the viewport.
 */
export function computePdfVirtualWindow({
  anchorPage = 1,
  visiblePages = [],
  totalPages = 1,
  keepRadius = DEFAULT_PDF_VIRTUAL_RADIUS,
}) {
  const total = Math.max(0, Math.floor(Number(totalPages) || 0));
  if (total <= 0) {
    return { minPage: 0, maxPage: 0, keepSet: new Set() };
  }
  const clamp = (p) => Math.max(1, Math.min(total, Math.floor(Number(p) || 1)));
  const radius = Math.max(0, Math.floor(Number(keepRadius) || 0));
  const anchor = clamp(anchorPage);

  let visMin = anchor;
  let visMax = anchor;
  const keepSet = new Set();
  for (const raw of visiblePages || []) {
    const p = Number(raw);
    if (!Number.isInteger(p) || p < 1 || p > total) continue;
    keepSet.add(p);
    if (p < visMin) visMin = p;
    if (p > visMax) visMax = p;
  }

  const minPage = clamp(Math.min(anchor, visMin) - radius);
  const maxPage = clamp(Math.max(anchor, visMax) + radius);
  for (let p = minPage; p <= maxPage; p++) {
    keepSet.add(p);
  }
  return { minPage, maxPage, keepSet };
}

/**
 * Choose the next page to render from a queued set: visible pages closest to anchorPage first,
 * otherwise nearest queued page to anchorPage.
 */
export function pickNextPdfPageToRender(queueSet, visiblePages, anchorPage = 1) {
  if (!queueSet) return null;
  const anchor = Math.max(1, Math.floor(Number(anchorPage) || 1));
  const visible = visiblePages instanceof Set ? visiblePages : new Set(visiblePages || []);
  let bestVisible = null;
  let bestVisibleDist = Infinity;
  let bestAny = null;
  let bestAnyDist = Infinity;

  for (const raw of queueSet) {
    const p = Number(raw);
    if (!Number.isInteger(p) || p < 1) continue;
    const dist = Math.abs(p - anchor);
    if (visible.has(p)) {
      if (dist < bestVisibleDist || (dist === bestVisibleDist && p < bestVisible)) {
        bestVisible = p;
        bestVisibleDist = dist;
      }
    }
    if (dist < bestAnyDist || (dist === bestAnyDist && p < bestAny)) {
      bestAny = p;
      bestAnyDist = dist;
    }
  }
  return bestVisible ?? bestAny;
}
