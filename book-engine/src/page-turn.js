/**
 * [INPUT]: Pure DOM-like geometry, element, and wheel event inputs from sip-book-engine.js and unit tests
 * [OUTPUT]: exports PAGE_WIDTH_LIMITS, resolvePageWidthLimit, resolveTapZone, isInteractiveClickTarget, canElementScrollVertically, createWheelPageTurnState
 * [POS]: Shared pagination click/wheel/width helpers inside book-engine/src/
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export const PAGE_WIDTH_LIMITS = Object.freeze({
  foliate: Object.freeze({ narrow: 620, standard: 760, wide: 960 }),
  pdf: Object.freeze({ narrow: 720, standard: 920, wide: 1160 }),
});

export function resolvePageWidthLimit(kind, pageWidth) {
  const table = PAGE_WIDTH_LIMITS[kind] || PAGE_WIDTH_LIMITS.foliate;
  if (pageWidth === "narrow" || pageWidth === "standard" || pageWidth === "wide") {
    return table[pageWidth];
  }
  return table.standard;
}

export function resolveTapZone({ clientX, viewportWidth, contentRect }) {
  const x = Number(clientX) || 0;
  if (
    contentRect &&
    Number.isFinite(contentRect.left) &&
    Number.isFinite(contentRect.right) &&
    contentRect.right > contentRect.left
  ) {
    if (x < contentRect.left) return "left";
    if (x > contentRect.right) return "right";
  }
  const width = Math.max(1, Number(viewportWidth) || 1);
  const ratio = x / width;
  if (ratio <= 0.25) return "left";
  if (ratio >= 0.75) return "right";
  return "center";
}

const INTERACTIVE_SELECTOR = [
  "a",
  "button",
  "input",
  "textarea",
  "select",
  "option",
  "label",
  "summary",
  "details",
  "audio",
  "video",
  "img",
  '[role="button"]',
  '[role="link"]',
  '[contenteditable="true"]',
  ".sip-vocab-mark",
  ".sip-note-badge",
  ".sip-pdf-hl-rect",
  ".sip-pdf-link",
  ".sip-pdf-xref-link",
  ".sip-pdf-ref-preview",
  ".sip-pdf-return-pill",
  ".sip-pdf-page-badge",
  ".sip-pdf-markup-layer",
].join(", ");

export function isInteractiveClickTarget(target) {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(target.closest(INTERACTIVE_SELECTOR));
}

export function canElementScrollVertically(target, deltaY, stopEl = null, includeStop = false) {
  const dy = Number(deltaY) || 0;
  if (!dy || !target) return false;
  let el = target.nodeType === 1 ? target : target.parentElement;
  while (el) {
    const isStop = Boolean(stopEl && el === stopEl);
    if (isStop && !includeStop) break;
    const tag = String(el.tagName || "").toUpperCase();
    if (!includeStop && (tag === "BODY" || tag === "HTML")) break;
    const scrollHeight = Number(el.scrollHeight) || 0;
    const clientHeight = Number(el.clientHeight) || 0;
    if (scrollHeight > clientHeight + 4) {
      let overflowY = "auto";
      const win = el.ownerDocument?.defaultView || (typeof window !== "undefined" ? window : null);
      if (win?.getComputedStyle) {
        overflowY = String(win.getComputedStyle(el).overflowY || "");
      } else if (el.style?.overflowY) {
        overflowY = String(el.style.overflowY);
      }
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        const scrollTop = Number(el.scrollTop) || 0;
        if (dy > 0 && scrollTop < scrollHeight - clientHeight - 4) return true;
        if (dy < 0 && scrollTop > 4) return true;
      }
    }
    if (isStop) break;
    el = el.parentElement;
  }
  return false;
}

export function createWheelPageTurnState() {
  const THRESHOLD = 48;
  const COOLDOWN_MS = 240;
  const INERTIA_WINDOW_MS = 480;
  const INERTIA_GAP_MS = 110;
  const ACC_RESET_GAP_MS = 160;

  let acc = 0;
  let lastEventAt = 0;
  let lastDir = 0;
  let lastAbsDy = 0;
  let lockUntil = 0;
  let inertiaUntil = 0;
  let inertiaActive = false;

  function reset() {
    acc = 0;
    lastEventAt = 0;
    lastDir = 0;
    lastAbsDy = 0;
    lockUntil = 0;
    inertiaUntil = 0;
    inertiaActive = false;
  }

  function consume({ deltaX = 0, deltaY = 0, deltaMode = 0, now = 0 } = {}) {
    const scale = deltaMode === 1 ? 32 : deltaMode === 2 ? 400 : 1;
    const dx = (Number(deltaX) || 0) * scale;
    const dy = (Number(deltaY) || 0) * scale;
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    if (absDy < 2 || absDx > absDy * 1.2) return null;

    const ts = Number(now) || 0;
    const dir = dy > 0 ? 1 : -1;
    const gap = lastEventAt > 0 ? ts - lastEventAt : Number.POSITIVE_INFINITY;

    if (gap > ACC_RESET_GAP_MS || (lastDir !== 0 && dir !== lastDir)) {
      acc = 0;
      inertiaActive = false;
      if (lastDir !== 0 && dir !== lastDir) {
        lockUntil = 0;
        inertiaUntil = 0;
      }
    }

    if (ts < lockUntil) {
      lastEventAt = ts;
      lastDir = dir;
      lastAbsDy = absDy;
      return null;
    }

    if (inertiaActive && dir === lastDir && gap < INERTIA_GAP_MS && absDy <= lastAbsDy + 10 && ts < inertiaUntil) {
      lastEventAt = ts;
      lastAbsDy = absDy;
      return null;
    }

    inertiaActive = false;
    acc += dy;
    lastEventAt = ts;
    lastDir = dir;
    lastAbsDy = absDy;

    if (Math.abs(acc) >= THRESHOLD) {
      acc = 0;
      lockUntil = ts + COOLDOWN_MS;
      inertiaUntil = ts + INERTIA_WINDOW_MS;
      inertiaActive = true;
      return dir > 0 ? "next" : "prev";
    }

    return null;
  }

  return { consume, reset };
}
