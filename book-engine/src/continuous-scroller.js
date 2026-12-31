/**
 * [INPUT]: foliate-js book/view (sections, resolveNavigation, getCFI, getProgressOf, getSectionFractions), Overlayer, and SipBookController callbacks.
 * [OUTPUT]: exports SipContinuousScroller — true multi-chapter vertical waterfall reader with sliding-window lazy mounting, zero-jump scroll anchoring, and 1:1 Overlayer highlight alignment.
 * [POS]: Mounted inside #sip-foliate-host when mode === "foliate" and readMode === "scroll" for reflowable books (EPUB/MOBI/AZW3/FB2/MD/TXT/HTML/Legado).
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Overlayer } from "foliate-js/overlayer.js";

const WATERFALL_BASE_CSS = `
html, body {
  margin: 0 !important;
  padding: 0 !important;
  width: 100% !important;
  height: auto !important;
  min-height: 0 !important;
  overflow: visible !important;
  background: transparent !important;
}
body {
  padding: 8px 4px 28px !important;
  box-sizing: border-box !important;
  overflow-wrap: break-word;
}
img, svg, video {
  max-width: 100% !important;
  height: auto !important;
  object-fit: contain;
}
`;

const MAX_MOUNTED_SECTIONS = 5;
const UNMOUNT_DISTANCE = 3;

function estimateSectionHeight(section, isLegado) {
  if (isLegado) return 900;
  const sz = Number(section?.size || 0);
  if (!Number.isFinite(sz) || sz <= 0) return 760;
  // Rough heuristic from HTML byte length -> rendered px height
  return Math.max(480, Math.min(2600, Math.round(sz * 0.14 + 280)));
}

function findFirstVisibleRange(doc, viewportTopInDoc, viewportBottomInDoc) {
  if (!doc?.body) return null;
  const win = doc.defaultView;
  if (!win) return null;
  const acceptNode = (node) => {
    if (node.nodeType === 1) {
      const tag = node.localName?.toLowerCase();
      if (tag === "script" || tag === "style" || node.classList?.contains("sip-bilingual-zh")) {
        return NodeFilter.FILTER_REJECT;
      }
      const r = node.getBoundingClientRect();
      if (r.bottom < viewportTopInDoc || r.top > viewportBottomInDoc) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_SKIP;
    }
    if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_SKIP;
    const r = doc.createRange();
    r.selectNodeContents(node);
    const rect = r.getBoundingClientRect();
    if (rect.height < 0.5 && rect.width < 0.5) return NodeFilter.FILTER_SKIP;
    if (rect.bottom >= viewportTopInDoc && rect.top <= viewportBottomInDoc) {
      return NodeFilter.FILTER_ACCEPT;
    }
    return NodeFilter.FILTER_SKIP;
  };
  const walker = doc.createTreeWalker(
    doc.body,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    { acceptNode }
  );
  const first = walker.nextNode();
  if (!first) return null;
  const range = doc.createRange();
  if (first.nodeType === 3) {
    range.setStart(first, 0);
    range.setEnd(first, Math.min(first.nodeValue.length, 1));
  } else {
    range.selectNode(first);
  }
  return range;
}

export class SipContinuousScroller {
  constructor({ foliateView, isLegado = false, getCss, onSectionLoaded, onRelocate, onHighlightClick }) {
    this.view = foliateView;
    this.book = foliateView.book;
    this.sections = Array.isArray(this.book?.sections) ? this.book.sections : [];
    this.isLegado = Boolean(isLegado);
    this.getCss = getCss;
    this.onSectionLoaded = onSectionLoaded;
    this.onRelocate = onRelocate;
    this.onHighlightClick = onHighlightClick;

    this.linearIndices = [];
    for (let i = 0; i < this.sections.length; i++) {
      if (this.sections[i]?.linear !== "no") this.linearIndices.push(i);
    }

    this.element = document.createElement("div");
    this.element.className = "sip-waterfall-host";
    this.track = document.createElement("div");
    this.track.className = "sip-waterfall-track";
    this.element.appendChild(this.track);

    this.shells = new Map(); // sectionIndex -> { shell, frameWrap, estimatedH }
    this.mounted = new Map(); // sectionIndex -> { iframe, doc, overlayer, ro, loadPromise, frameH, styleEl, fontHandler, imgLoadHandler, disposed }
    this.activeIndex = this.linearIndices[0] ?? 0;
    this.destroyed = false;
    this.suppressScrollRelocate = false;
    this.scrollRaf = 0;
    this.relocateTimer = null;
    this.lastEmitKey = "";

    this.buildShells();

    this.onScrollBound = () => this.handleScroll();
    this.element.addEventListener("scroll", this.onScrollBound, { passive: true });
    this.hostResizeObserver = new ResizeObserver(() => {
      if (this.destroyed) return;
      for (const [idx, entry] of this.mounted.entries()) {
        if (!entry.disposed && entry.doc?.body) this.syncSectionHeight(idx, entry, false);
      }
    });
    this.hostResizeObserver.observe(this.element);
  }

  buildShells() {
    this.track.replaceChildren();
    this.shells.clear();
    const frag = document.createDocumentFragment();
    this.linearIndices.forEach((secIdx, pos) => {
      const sec = this.sections[secIdx];
      const shell = document.createElement("section");
      shell.className = "sip-wf-section";
      shell.setAttribute("data-section-index", String(secIdx));
      const est = estimateSectionHeight(sec, this.isLegado);
      shell.style.minHeight = `${est}px`;

      if (pos > 0) {
        const divider = document.createElement("div");
        divider.className = "sip-wf-divider";
        divider.innerHTML = `<span class="sip-wf-divider-line"></span><span class="sip-wf-divider-dot"></span><span class="sip-wf-divider-line"></span>`;
        shell.appendChild(divider);
      }

      const frameWrap = document.createElement("div");
      frameWrap.className = "sip-wf-frame-wrap";
      frameWrap.style.minHeight = `${est}px`;
      shell.appendChild(frameWrap);

      frag.appendChild(shell);
      this.shells.set(secIdx, { shell, frameWrap, estimatedH: est });
    });
    this.track.appendChild(frag);
  }

  getLinearPos(secIdx) {
    return this.linearIndices.indexOf(secIdx);
  }

  buildIframeCss() {
    const base = typeof this.getCss === "function" ? this.getCss() : "";
    return `${base}\n${WATERFALL_BASE_CSS}`;
  }

  async mountSection(secIdx) {
    if (this.destroyed) return null;
    if (this.mounted.has(secIdx)) return this.mounted.get(secIdx);
    const meta = this.shells.get(secIdx);
    const sec = this.sections[secIdx];
    if (!meta || !sec) return null;

    const entry = {
      iframe: null,
      doc: null,
      overlayer: null,
      ro: null,
      styleEl: null,
      frameH: meta.estimatedH,
      disposed: false,
      loadPromise: null,
    };
    this.mounted.set(secIdx, entry);

    const iframe = document.createElement("iframe");
    iframe.className = "sip-wf-iframe";
    iframe.setAttribute("sandbox", "allow-same-origin allow-scripts");
    iframe.setAttribute("scrolling", "no");
    iframe.style.height = `${meta.estimatedH}px`;
    entry.iframe = iframe;

    entry.loadPromise = (async () => {
      let src;
      try {
        src = await sec.load();
      } catch (err) {
        if (!entry.disposed) {
          this.mounted.delete(secIdx);
          meta.frameWrap.textContent = `章节加载失败：${err?.message || err}`;
        }
        return null;
      }
      if (this.destroyed || entry.disposed) return null;

      await new Promise((resolve) => {
        iframe.addEventListener("load", () => resolve(), { once: true });
        iframe.src = src;
        meta.frameWrap.replaceChildren(iframe);
      });

      if (this.destroyed || entry.disposed) return null;
      const doc = iframe.contentDocument;
      if (!doc?.body) return null;
      entry.doc = doc;

      // Apply reader styles + waterfall reset rules
      const styleEl = doc.createElement("style");
      styleEl.setAttribute("data-sip-wf-style", "1");
      styleEl.textContent = this.buildIframeCss();
      doc.head?.appendChild(styleEl);
      entry.styleEl = styleEl;

      // Set language / direction
      const langInfo = this.view.language || {};
      doc.documentElement.lang ||= langInfo.canonical || "";
      if (!langInfo.isCJK && langInfo.direction) {
        doc.documentElement.dir ||= langInfo.direction;
      }

      // Wire internal / external links
      this.bindSectionLinks(doc, secIdx);

      // Attach 1:1 Overlayer directly inside frameWrap
      const overlayer = new Overlayer(doc);
      overlayer.element.style.left = "0";
      overlayer.element.style.top = "0";
      overlayer.element.style.width = "100%";
      overlayer.element.style.height = "100%";
      meta.frameWrap.appendChild(overlayer.element);
      entry.overlayer = overlayer;

      doc.addEventListener("click", (e) => {
        const sel = doc.getSelection();
        if (sel && !sel.isCollapsed && sel.toString().trim()) return;
        const [value, range] = overlayer.hitTest(e);
        if (value && !String(value).startsWith("foliate-search:")) {
          this.onHighlightClick?.({ value, index: secIdx, range });
        }
      }, false);

      // Sync initial height & notify controller (which binds selection/keys, vocab, bilingual, highlights)
      this.syncSectionHeight(secIdx, entry, true);
      this.onSectionLoaded?.({ doc, index: secIdx, overlayer });
      // Re-measure after controller injects styles / bilingual / vocab
      this.syncSectionHeight(secIdx, entry, true);

      // Keep height & overlayer locked on any content/font/image change
      const ro = new ResizeObserver(() => {
        if (!this.destroyed && !entry.disposed) this.syncSectionHeight(secIdx, entry, true);
      });
      ro.observe(doc.body);
      entry.ro = ro;

      entry.fontHandler = () => {
        if (!this.destroyed && !entry.disposed) this.syncSectionHeight(secIdx, entry, true);
      };
      doc.fonts?.addEventListener?.("loadingdone", entry.fontHandler);
      doc.fonts?.ready?.then(() => {
        if (!this.destroyed && !entry.disposed) this.syncSectionHeight(secIdx, entry, true);
      });

      entry.imgLoadHandler = (ev) => {
        if (ev.target?.tagName === "IMG" && !this.destroyed && !entry.disposed) {
          this.syncSectionHeight(secIdx, entry, true);
        }
      };
      doc.addEventListener("load", entry.imgLoadHandler, true);
      return entry;
    })();

    return entry.loadPromise;
  }

  bindSectionLinks(doc, index) {
    const section = this.sections[index];
    doc.addEventListener("click", (e) => {
      const a = e.target?.closest?.("a[href]");
      if (!a) return;
      e.preventDefault();
      const rawHref = a.getAttribute("href");
      const href = section?.resolveHref?.(rawHref) ?? rawHref;
      if (this.book?.isExternal?.(href)) {
        window.open(href, "_blank");
      } else if (href) {
        void this.goTo(href);
      }
    });
  }

  syncSectionHeight(secIdx, entry, allowScrollComp = true) {
    if (this.destroyed || entry.disposed || !entry.doc?.body || !entry.iframe) return;
    const meta = this.shells.get(secIdx);
    if (!meta) return;

    const docEl = entry.doc.documentElement;
    const body = entry.doc.body;
    const measured = Math.max(
      120,
      Math.ceil(Math.max(body.scrollHeight || 0, docEl.scrollHeight || 0, body.getBoundingClientRect().height || 0))
    );
    const prevH = entry.frameH || meta.estimatedH;
    if (Math.abs(measured - prevH) < 2) {
      entry.overlayer?.redraw?.();
      return;
    }

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (!entry.resizeBurstWindowStart || now - entry.resizeBurstWindowStart > 250) {
      entry.resizeBurstWindowStart = now;
      entry.resizeBurstCount = 1;
    } else {
      entry.resizeBurstCount = (entry.resizeBurstCount || 0) + 1;
      if (entry.resizeBurstCount > 6) {
        entry.ro?.disconnect?.();
        if (entry.roPauseTimer) clearTimeout(entry.roPauseTimer);
        entry.roPauseTimer = setTimeout(() => {
          entry.roPauseTimer = null;
          if (!this.destroyed && !entry.disposed && entry.ro && entry.doc?.body) {
            entry.resizeBurstCount = 0;
            entry.resizeBurstWindowStart = 0;
            try { entry.ro.observe(entry.doc.body); } catch {}
          }
        }, 500);
        return;
      }
    }

    const hostRect = this.element.getBoundingClientRect();
    const shellBottomRel = meta.shell.getBoundingClientRect().bottom - hostRect.top;
    const isStrictlyAbove = allowScrollComp && !this.suppressScrollRelocate && shellBottomRel <= 4;

    entry.frameH = measured;
    meta.estimatedH = measured;
    entry.iframe.style.height = `${measured}px`;
    meta.frameWrap.style.minHeight = `${measured}px`;
    meta.shell.style.minHeight = `${measured}px`;
    if (entry.overlayer) {
      entry.overlayer.element.style.height = `${measured}px`;
      entry.overlayer.redraw();
    }
    if (isStrictlyAbove) {
      this.element.scrollTop += (measured - prevH);
    }
  }

  unmountSection(secIdx) {
    const entry = this.mounted.get(secIdx);
    if (!entry) return;
    entry.disposed = true;
    if (entry.roPauseTimer) {
      clearTimeout(entry.roPauseTimer);
      entry.roPauseTimer = null;
    }
    entry.ro?.disconnect?.();
    if (entry.doc && entry.fontHandler) {
      try { entry.doc.fonts?.removeEventListener?.("loadingdone", entry.fontHandler); } catch {}
    }
    if (entry.doc && entry.imgLoadHandler) {
      try { entry.doc.removeEventListener("load", entry.imgLoadHandler, true); } catch {}
    }
    const meta = this.shells.get(secIdx);
    if (meta) {
      meta.shell.style.minHeight = `${entry.frameH}px`;
      meta.frameWrap.style.minHeight = `${entry.frameH}px`;
      meta.frameWrap.replaceChildren();
    }
    this.mounted.delete(secIdx);
    try { this.sections[secIdx]?.unload?.(); } catch {}
  }

  updateWindow() {
    if (this.destroyed || !this.linearIndices.length) return;
    const scrollTop = this.element.scrollTop;
    const viewH = this.element.clientHeight || window.innerHeight || 700;
    const viewBottom = scrollTop + viewH;

    let minPos = this.linearIndices.length;
    let maxPos = -1;
    let activePos = 0;
    const probeY = scrollTop + Math.min(80, viewH * 0.15);

    for (let pos = 0; pos < this.linearIndices.length; pos++) {
      const idx = this.linearIndices[pos];
      const meta = this.shells.get(idx);
      if (!meta) continue;
      const top = meta.shell.offsetTop;
      const bottom = top + meta.shell.offsetHeight;
      if (top <= probeY && bottom > probeY) activePos = pos;
      else if (pos === this.linearIndices.length - 1 && probeY >= bottom) activePos = pos;
      if (bottom >= scrollTop - 200 && top <= viewBottom + 200) {
        if (pos < minPos) minPos = pos;
        if (pos > maxPos) maxPos = pos;
      }
    }

    if (maxPos < minPos) {
      minPos = activePos;
      maxPos = activePos;
    }

    this.activeIndex = this.linearIndices[activePos] ?? this.activeIndex;
    const keep = new Set();

    if (this.isLegado) {
      // Strictly mount active + at most 1 neighbor when near boundary to avoid flooding remote sources
      keep.add(this.activeIndex);
      const activeMeta = this.shells.get(this.activeIndex);
      if (activeMeta) {
        const top = activeMeta.shell.offsetTop;
        const bottom = top + activeMeta.shell.offsetHeight;
        if (viewBottom >= bottom - viewH * 1.5 && activePos + 1 < this.linearIndices.length) {
          keep.add(this.linearIndices[activePos + 1]);
        }
        if (scrollTop <= top + viewH && activePos - 1 >= 0) {
          keep.add(this.linearIndices[activePos - 1]);
        }
      }
    } else {
      const startPos = Math.max(0, minPos - 1);
      const endPos = Math.min(this.linearIndices.length - 1, maxPos + 1);
      for (let pos = startPos; pos <= endPos && keep.size < MAX_MOUNTED_SECTIONS; pos++) {
        keep.add(this.linearIndices[pos]);
      }
    }

    for (const idx of keep) {
      if (!this.mounted.has(idx)) void this.mountSection(idx);
    }

    // Unmount far-away sections
    for (const idx of Array.from(this.mounted.keys())) {
      const pos = this.getLinearPos(idx);
      if (keep.has(idx)) continue;
      if (Math.abs(pos - activePos) > UNMOUNT_DISTANCE || this.mounted.size > MAX_MOUNTED_SECTIONS + 1) {
        this.unmountSection(idx);
      }
    }
  }

  handleScroll() {
    if (this.destroyed) return;
    if (this.scrollRaf) return;
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = 0;
      if (this.destroyed) return;
      this.updateWindow();
      if (this.suppressScrollRelocate) return;
      clearTimeout(this.relocateTimer);
      this.relocateTimer = setTimeout(() => {
        if (!this.destroyed && !this.suppressScrollRelocate) this.emitRelocate("scroll");
      }, 140);
    });
  }

  emitRelocate(reason = "scroll") {
    if (this.destroyed || !this.linearIndices.length) return;
    const scrollTop = this.element.scrollTop;
    const viewH = this.element.clientHeight || window.innerHeight || 700;
    const probeY = scrollTop + Math.min(64, viewH * 0.12);

    let activePos = 0;
    for (let pos = 0; pos < this.linearIndices.length; pos++) {
      const meta = this.shells.get(this.linearIndices[pos]);
      if (!meta) continue;
      const top = meta.shell.offsetTop;
      const bottom = top + meta.shell.offsetHeight;
      if (top <= probeY && bottom > probeY) {
        activePos = pos;
        break;
      }
      if (pos === this.linearIndices.length - 1 && probeY >= bottom) {
        activePos = pos;
      }
    }

    const secIdx = this.linearIndices[activePos] ?? 0;
    this.activeIndex = secIdx;
    const meta = this.shells.get(secIdx);
    const entry = this.mounted.get(secIdx);
    let range = null;
    let secRatio = 0;

    if (meta && entry?.doc?.body) {
      const frameTop = meta.shell.offsetTop + (meta.frameWrap.offsetTop || 0);
      const localTop = Math.max(0, scrollTop - frameTop);
      const localH = Math.max(1, entry.frameH - viewH * 0.5);
      secRatio = Math.max(0, Math.min(1, localTop / localH));
      range = findFirstVisibleRange(entry.doc, localTop, localTop + viewH);
    }

    let cfi = "";
    try {
      cfi = this.view.getCFI(secIdx, range || undefined) || "";
    } catch {}

    let tocItem = null;
    try {
      tocItem = this.view.getProgressOf?.(secIdx, range || undefined)?.tocItem || null;
    } catch {}

    const fractions = this.view.getSectionFractions?.() || [];
    const curStart = Number.isFinite(fractions[secIdx]) ? fractions[secIdx] : activePos / Math.max(1, this.linearIndices.length);
    const nextStart = Number.isFinite(fractions[secIdx + 1]) ? fractions[secIdx + 1] : (activePos + 1) / Math.max(1, this.linearIndices.length);
    const fraction = Math.max(0, Math.min(1, curStart + (nextStart - curStart) * secRatio));

    const emitKey = `${secIdx}|${cfi}|${Math.round(fraction * 1000)}`;
    if (reason === "scroll" && emitKey === this.lastEmitKey) return;
    this.lastEmitKey = emitKey;

    this.onRelocate?.({
      cfi,
      fraction,
      page: activePos + 1,
      totalPages: this.linearIndices.length,
      chapterTitle: tocItem?.label || "",
      chapterIndex: secIdx,
      reason,
    });
  }

  async goTo(target, reason = "navigation") {
    if (this.destroyed) return;
    let resolved = null;
    try {
      resolved = await this.view.resolveNavigation(target);
    } catch {}
    if (!resolved || !Number.isInteger(resolved.index)) {
      const fallbackIdx = this.linearIndices[0] ?? 0;
      resolved = { index: fallbackIdx };
    }
    const secIdx = this.shells.has(resolved.index)
      ? resolved.index
      : (this.linearIndices.find((i) => i >= resolved.index) ?? this.linearIndices[0] ?? 0);
    const meta = this.shells.get(secIdx);
    if (!meta) return;

    this.suppressScrollRelocate = true;
    try {
      this.activeIndex = secIdx;
      const entry = await this.mountSection(secIdx);
      if (this.destroyed) return;

      // Ensure heights settle before computing exact anchor offset
      if (entry?.doc?.body) this.syncSectionHeight(secIdx, entry, false);
      const frameAbsTop = meta.shell.offsetTop + (meta.frameWrap.offsetTop || 0);
      let targetScrollTop = meta.shell.offsetTop;

      if (entry?.doc && resolved.anchor) {
        try {
          const anchor = typeof resolved.anchor === "function" ? resolved.anchor(entry.doc) : resolved.anchor;
          if (typeof anchor === "number" && Number.isFinite(anchor)) {
            targetScrollTop = frameAbsTop + Math.max(0, Math.min(1, anchor)) * Math.max(0, entry.frameH - 60);
          } else if (anchor?.getBoundingClientRect) {
            const rect = (anchor.getClientRects?.()?.[0]) || anchor.getBoundingClientRect();
            if (rect && (rect.height > 0 || rect.top > 0)) {
              targetScrollTop = frameAbsTop + Math.max(0, rect.top - 32);
            }
          }
        } catch {}
      }

      this.element.scrollTop = Math.max(0, targetScrollTop);
      this.updateWindow();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      if (!this.destroyed) {
        this.emitRelocate(reason);
      }
    } finally {
      setTimeout(() => { this.suppressScrollRelocate = false; }, 160);
    }
  }

  async ensureVisible(target, reason = "tts-follow") {
    if (this.destroyed) return false;
    let resolved = null;
    try {
      resolved = await this.view.resolveNavigation(target);
    } catch {}
    if (!resolved || !Number.isInteger(resolved.index)) {
      await this.goTo(target, reason);
      return true;
    }
    const secIdx = this.shells.has(resolved.index)
      ? resolved.index
      : (this.linearIndices.find((i) => i >= resolved.index) ?? this.linearIndices[0] ?? 0);
    const meta = this.shells.get(secIdx);
    const entry = this.mounted.get(secIdx);
    if (!meta || !entry || entry.disposed || !entry.doc) {
      await this.goTo(target, reason);
      return true;
    }

    const frameAbsTop = meta.shell.offsetTop + (meta.frameWrap.offsetTop || 0);
    let absTop = meta.shell.offsetTop;
    let absBottom = absTop;
    let hasRect = false;

    if (resolved.anchor) {
      try {
        const anchor = typeof resolved.anchor === "function" ? resolved.anchor(entry.doc) : resolved.anchor;
        if (typeof anchor === "number" && Number.isFinite(anchor)) {
          absTop = frameAbsTop + Math.max(0, Math.min(1, anchor)) * Math.max(0, entry.frameH - 60);
          absBottom = absTop + 24;
          hasRect = true;
        } else if (anchor?.getClientRects || anchor?.getBoundingClientRect) {
          const rawRects = anchor.getClientRects ? Array.from(anchor.getClientRects()) : [];
          const rects = rawRects.filter((r) => r.width >= 1 && r.height >= 1);
          const list = rects.length ? rects : (anchor.getBoundingClientRect ? [anchor.getBoundingClientRect()] : []);
          if (list.length) {
            const minTop = Math.min(...list.map((r) => r.top));
            const maxBottom = Math.max(...list.map((r) => r.bottom));
            if (maxBottom > minTop || minTop > 0) {
              absTop = frameAbsTop + minTop;
              absBottom = frameAbsTop + maxBottom;
              hasRect = true;
            }
          }
        }
      } catch {}
    }

    if (!hasRect) {
      await this.goTo(target, reason);
      return true;
    }

    const scrollTop = this.element.scrollTop;
    const viewH = this.element.clientHeight || window.innerHeight || 600;
    const comfortTop = scrollTop + 48;
    const comfortBottom = scrollTop + Math.max(160, viewH - 136);
    const spanH = absBottom - absTop;

    if (absTop >= comfortTop && absBottom <= comfortBottom) {
      return false;
    }
    if (spanH > comfortBottom - comfortTop && absTop >= scrollTop + 20 && absTop <= scrollTop + viewH * 0.45) {
      return false;
    }

    this.activeIndex = secIdx;
    this.suppressScrollRelocate = true;
    const targetTop = Math.max(0, Math.round(absTop - viewH * 0.22));
    try {
      this.element.scrollTo({ top: targetTop, behavior: "smooth" });
      this.updateWindow();
    } finally {
      setTimeout(() => { this.suppressScrollRelocate = false; }, 320);
    }
    return true;
  }

  scrollByScreen(dir) {
    if (this.destroyed) return;
    const step = Math.round((this.element.clientHeight || window.innerHeight || 600) * 0.85);
    this.element.scrollBy({ top: dir * step, behavior: "smooth" });
  }

  setStyles() {
    if (this.destroyed) return;
    const css = this.buildIframeCss();
    for (const [idx, entry] of this.mounted.entries()) {
      if (entry.disposed || !entry.doc) continue;
      if (entry.styleEl) entry.styleEl.textContent = css;
      this.syncSectionHeight(idx, entry, true);
    }
  }

  redrawAllOverlayers() {
    for (const [idx, entry] of this.mounted.entries()) {
      if (entry.disposed) continue;
      if (entry.doc?.body) this.syncSectionHeight(idx, entry, true);
      else entry.overlayer?.redraw?.();
    }
  }

  getContents() {
    const out = [];
    for (const [index, entry] of this.mounted.entries()) {
      if (!entry.disposed && entry.doc) {
        out.push({ index, doc: entry.doc, overlayer: entry.overlayer });
      }
    }
    return out;
  }

  destroy() {
    this.destroyed = true;
    if (this.scrollRaf) cancelAnimationFrame(this.scrollRaf);
    clearTimeout(this.relocateTimer);
    this.element.removeEventListener("scroll", this.onScrollBound);
    this.hostResizeObserver?.disconnect?.();
    for (const idx of Array.from(this.mounted.keys())) {
      this.unmountSection(idx);
    }
    this.shells.clear();
    this.element.remove();
  }
}
