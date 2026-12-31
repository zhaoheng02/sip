/**
 * [INPUT]: depends on pdf-layout.js (extractPdfPageBlocks, annotateCrossPageContinuations, serializeTableCsv), pdf-math.js (protectInlineMath, restoreInlineMath, renderRichMathFragment, renderFormulaBlockHtml), and sip-book-engine.js host callbacks
 * [OUTPUT]: exports PdfFourViewController managing Original / Split / Reflow / Translation views, dblclick/drag word lookup, incremental DOM patching, cache auto-hydration, dual-track draft-to-final safe upgrades, skeleton/progress/cancel feedback, next-page prefetch, cross-page continuations, reference skipping, KaTeX formulas, and table CSV export
 * [POS]: 4-view bilingual PDF reading companion inside book-engine/src/
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  annotateCrossPageContinuations,
  extractPdfPageBlocks,
  serializeTableCsv,
} from "./pdf-layout.js";
import {
  protectInlineMath,
  renderFormulaBlockHtml,
  renderRichMathFragment,
  restoreInlineMath,
} from "./pdf-math.js";

function sentenceAroundText(text, start, end) {
  const s = String(text || "");
  if (!s) return "";
  let left = Math.max(0, start);
  let right = Math.min(s.length, end);
  const stopRe = /[.!?。！？\n]/;
  while (left > 0 && !stopRe.test(s[left - 1]) && start - left < 220) {
    left--;
  }
  while (right < s.length && !stopRe.test(s[right]) && right - end < 220) {
    right++;
  }
  if (right < s.length && stopRe.test(s[right]) && s[right] !== "\n") {
    right++;
  }
  return s.slice(left, right).replace(/\s+/g, " ").trim();
}

function computeSelectionClientRect(range) {
  const textRects = [];
  const root =
    range.commonAncestorContainer.nodeType === 3
      ? range.commonAncestorContainer.parentNode
      : range.commonAncestorContainer;
  if (root && typeof document.createTreeWalker === "function") {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let tn;
    while ((tn = walker.nextNode())) {
      try {
        if (!range.intersectsNode(tn)) continue;
        const tr = document.createRange();
        tr.setStart(tn, tn === range.startContainer ? range.startOffset : 0);
        tr.setEnd(tn, tn === range.endContainer ? range.endOffset : tn.nodeValue.length);
        if (!tr.collapsed) {
          for (const cr of tr.getClientRects()) {
            if (cr.width >= 1 && cr.height >= 1) textRects.push(cr);
          }
        }
      } catch {}
    }
  }
  const sourceRects = textRects.length
    ? textRects
    : Array.from(range.getClientRects()).filter((x) => x.width >= 1 && x.height >= 1);
  if (!sourceRects.length) {
    const fallback = range.getBoundingClientRect();
    return {
      x: Math.round(fallback.left),
      y: Math.round(fallback.top),
      width: Math.round(fallback.width),
      height: Math.round(fallback.height),
    };
  }
  const merged = sourceRects.reduce(
    (acc, x) => ({
      left: Math.min(acc.left, x.left),
      top: Math.min(acc.top, x.top),
      right: Math.max(acc.right, x.right),
      bottom: Math.max(acc.bottom, x.bottom),
    }),
    { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
  );
  return {
    x: Math.round(merged.left),
    y: Math.round(merged.top),
    width: Math.round(Math.max(0, merged.right - merged.left)),
    height: Math.round(Math.max(0, merged.bottom - merged.top)),
  };
}

const INTERACTIVE_SKIP_SELECTOR =
  "button, input, textarea, .sip-pdf-bi-toolbar, .sip-pdf-bi-page-head, .sip-pdf-bi-actions, .sip-pdf-bi-status-pill";

export class PdfFourViewController {
  constructor(engine, postToHost) {
    this.engine = engine;
    this.postToHost = postToHost;
    this.viewMode = "original"; // "original" | "split" | "reflow" | "translation"
    this.pageBlocks = new Map(); // pageNum -> Block[]
    this.blockMap = new Map(); // blockId -> Block
    this.translations = new Map(); // blockId -> string
    this.translationTier = new Map(); // blockId -> "draft" | "final"
    this.formulas = new Map(); // blockId -> string (LaTeX)
    this.mathTokens = new Map(); // blockId -> string[]
    this.pendingIds = new Set();
    this.refiningIds = new Set();
    this.deferredUpgrades = new Map(); // blockId -> final text waiting for hover/selection exit
    this.hoveredBlockId = null;
    this.activePageJobs = new Map(); // pageNum -> { jobId, blockIds:Set, total, draftDone, finalDone, mode, aiReady }
    this.hydratedPages = new Set();
    this.prefetchedPages = new Set();
    this.paneEl = null;
    this.toolbarEl = null;
    this.bodyEl = null;
    this.builtBodyMode = "";
    this.scrollSettleTimer = null;
    this.prefetchTimer = null;
    this.selectionTimer = null;
    this.completedNoticePage = 0;
    this.completedNoticeTimer = null;
    this.lastAlignedPage = 0;
    this.jobCounter = 0;
    this.boundMouseUp = (event) => this.handlePaneMouseUp(event);
  }

  nextJobId(prefix, pageNum) {
    this.jobCounter += 1;
    return `pdf-${prefix}-p${pageNum}-${this.jobCounter}`;
  }

  reset() {
    if (this.activePageJobs.size > 0) {
      this.postToHost("pdfTranslateCancel", { all: true });
    }
    this.viewMode = "original";
    this.pageBlocks.clear();
    this.blockMap.clear();
    this.translations.clear();
    this.translationTier.clear();
    this.formulas.clear();
    this.mathTokens.clear();
    this.pendingIds.clear();
    this.refiningIds.clear();
    this.deferredUpgrades.clear();
    this.hoveredBlockId = null;
    this.activePageJobs.clear();
    this.hydratedPages.clear();
    this.prefetchedPages.clear();
    this.completedNoticePage = 0;
    this.builtBodyMode = "";
    clearTimeout(this.scrollSettleTimer);
    clearTimeout(this.prefetchTimer);
    clearTimeout(this.selectionTimer);
    clearTimeout(this.completedNoticeTimer);
    if (this.paneEl) {
      this.paneEl.removeEventListener("mouseup", this.boundMouseUp);
      this.paneEl.remove();
    }
    this.paneEl = null;
    this.toolbarEl = null;
    this.bodyEl = null;
    const host = document.getElementById("sip-pdf-host");
    if (host) {
      host.classList.remove("sip-pdf-mode-split", "sip-pdf-mode-hidden");
    }
  }

  handlePaneMouseUp(event) {
    if (!this.paneEl || !this.bodyEl) return;
    const target = event.target;
    if (target && typeof target.closest === "function" && target.closest(INTERACTIVE_SKIP_SELECTOR)) {
      return;
    }
    const detail = event.detail || 0;
    clearTimeout(this.selectionTimer);
    this.selectionTimer = setTimeout(() => {
      if (!this.paneEl?.isConnected || !this.bodyEl?.isConnected) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        if (this.engine.activeSelection) {
          this.engine.activeSelection = null;
          this.postToHost("selectionCleared");
        }
        this.flushDeferredUpgrades();
        return;
      }
      const range = sel.getRangeAt(0);
      if (
        !this.bodyEl.contains(range.startContainer) &&
        !this.bodyEl.contains(range.endContainer)
      ) {
        return;
      }
      const rawSel = sel.toString().replace(/([a-zA-Z])-\s*[\r\n]+\s*([a-zA-Z])/g, "$1$2");
      const text = rawSel.replace(/\s+/g, " ").trim();
      if (!text) return;

      const startEl =
        range.startContainer.nodeType === 3
          ? range.startContainer.parentElement
          : range.startContainer;
      const pageEl = startEl?.closest?.("[data-bilingual-page]");
      const pageNum = Number(pageEl?.getAttribute("data-bilingual-page")) || this.engine.pdfPage || 1;
      const blockEl =
        startEl?.closest?.(
          ".sip-pdf-bi-orig, .sip-pdf-bi-zh, .sip-pdf-bi-ref-text, td, th, .sip-pdf-bi-block",
        ) || startEl;
      const fullText = (blockEl?.textContent || text).replace(/\s+/g, " ").trim();
      const pos = fullText.indexOf(text.slice(0, 24));
      const sentence = pos >= 0 ? sentenceAroundText(fullText, pos, pos + text.length) : text;
      const contextBefore =
        pos >= 0 ? fullText.slice(Math.max(0, pos - 90), pos).trim() : "";
      const contextAfter =
        pos >= 0 ? fullText.slice(pos + text.length, pos + text.length + 90).trim() : "";
      const rect = computeSelectionClientRect(range);
      const cfi = `pdf-page:${pageNum}`;
      const isDblClick =
        detail === 2 &&
        text.length <= 36 &&
        /[a-zA-Z]/.test(text) &&
        text.split(/\s+/).length <= 3;

      this.engine.activeSelection = {
        text,
        sentence,
        contextBefore,
        contextAfter,
        cfi,
        page: pageNum,
      };
      this.postToHost("selection", {
        text,
        sentence,
        contextBefore,
        contextAfter,
        cfi,
        page: pageNum,
        trigger: isDblClick ? "dblclick" : "drag",
        rect,
      });
    }, 15);
  }

  onSelectionCleared() {
    this.flushDeferredUpgrades();
  }

  isSelectionInsideBlock(blockId) {
    if (!this.bodyEl) return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    const card = this.bodyEl.querySelector(`[data-block-id="${CSS.escape ? CSS.escape(blockId) : blockId}"]`);
    if (!card) return false;
    const range = sel.getRangeAt(0);
    try {
      if (typeof range.intersectsNode === "function") {
        return range.intersectsNode(card);
      }
    } catch {}
    return card.contains(range.startContainer) || card.contains(range.endContainer);
  }

  flushDeferredUpgradeFor(blockId) {
    if (!this.deferredUpgrades.has(blockId)) return;
    if (this.hoveredBlockId === blockId || this.isSelectionInsideBlock(blockId)) return;
    const nextText = this.deferredUpgrades.get(blockId);
    this.deferredUpgrades.delete(blockId);
    this.translations.set(blockId, nextText);
    this.translationTier.set(blockId, "final");
    this.refiningIds.delete(blockId);
    this.patchBlockDom(blockId, true);
    this.patchToolbarAndPageHeaders();
  }

  flushDeferredUpgrades() {
    if (!this.deferredUpgrades.size) return;
    for (const blockId of Array.from(this.deferredUpgrades.keys())) {
      this.flushDeferredUpgradeFor(blockId);
    }
  }

  ensurePaneShell() {
    const root = document.querySelector(".sip-book-root");
    if (!root) return false;
    if (!this.paneEl) {
      this.paneEl = document.createElement("div");
      this.paneEl.className = "sip-pdf-bilingual-pane";
      this.paneEl.addEventListener("mouseup", this.boundMouseUp);

      this.toolbarEl = document.createElement("div");
      this.toolbarEl.className = "sip-pdf-bi-toolbar";
      const info = document.createElement("span");
      info.className = "sip-pdf-bi-info";
      const barRight = document.createElement("div");
      barRight.className = "sip-pdf-bi-toolbar-actions";

      const translateBtn = document.createElement("button");
      translateBtn.type = "button";
      translateBtn.className = "sip-pdf-bi-btn";
      translateBtn.setAttribute("data-role", "page-translate");
      translateBtn.addEventListener("click", () => {
        const curPage = this.engine.pdfPage || 1;
        this.requestTranslatePage(curPage, false);
      });

      barRight.appendChild(translateBtn);

      const progress = document.createElement("div");
      progress.className = "sip-pdf-bi-progress";
      const fill = document.createElement("div");
      fill.className = "sip-pdf-bi-progress-fill";
      progress.appendChild(fill);

      this.toolbarEl.appendChild(info);
      this.toolbarEl.appendChild(barRight);
      this.toolbarEl.appendChild(progress);

      this.bodyEl = document.createElement("div");
      this.bodyEl.className = "sip-pdf-bi-body";

      this.paneEl.appendChild(this.toolbarEl);
      this.paneEl.appendChild(this.bodyEl);
      root.appendChild(this.paneEl);
    }
    return true;
  }

  async setViewMode(mode) {
    const valid = ["original", "split", "reflow", "translation"];
    const next = valid.includes(mode) ? mode : "original";
    if (this.viewMode === next && (next === "original" || this.paneEl)) return;
    this.viewMode = next;

    const pdfHost = document.getElementById("sip-pdf-host");
    if (!pdfHost) return;

    pdfHost.classList.toggle("sip-pdf-mode-split", next === "split");
    pdfHost.classList.toggle("sip-pdf-mode-hidden", next === "reflow" || next === "translation");

    if (next === "original") {
      clearTimeout(this.prefetchTimer);
      clearTimeout(this.selectionTimer);
      if (this.activePageJobs.size > 0) {
        this.postToHost("pdfTranslateCancel", { all: true });
        this.activePageJobs.clear();
        this.pendingIds.clear();
        this.refiningIds.clear();
      }
      if (this.paneEl) {
        this.paneEl.removeEventListener("mouseup", this.boundMouseUp);
        this.paneEl.remove();
      }
      this.paneEl = null;
      this.toolbarEl = null;
      this.bodyEl = null;
      this.builtBodyMode = "";
      this.clearHoverOverlay();
      return;
    }

    if (!this.ensurePaneShell()) return;
    this.paneEl.classList.toggle("sip-pdf-pane-split", next === "split");
    this.paneEl.classList.toggle("sip-pdf-pane-full", next === "reflow" || next === "translation");

    const newlyParsed = await this.ensurePagesParsedAround(this.engine.pdfPage);
    this.renderPane();
    this.alignToPage(this.engine.pdfPage, false);
    this.hydratePages(newlyParsed.length ? newlyParsed : Array.from(this.pageBlocks.keys()));
  }

  /** Settle-aligned scroll sync: keep translation pane calm while scrolling original, align once 180ms after scroll settles. */
  onOriginalPageChanged(pageNum) {
    if (this.viewMode === "original") return;
    clearTimeout(this.scrollSettleTimer);
    this.scrollSettleTimer = setTimeout(async () => {
      const newlyParsed = await this.ensurePagesParsedAround(pageNum);
      this.syncParsedPagesDom();
      this.patchToolbarAndPageHeaders();
      this.alignToPage(pageNum, true);
      if (newlyParsed.length) this.hydratePages(newlyParsed);
      this.hydratePages([pageNum]);
    }, 180);
  }

  async ensurePagesParsedAround(centerPage) {
    if (!this.engine.pdfDoc) return [];
    const start = Math.max(1, centerPage - 1);
    const end = Math.min(this.engine.pdfTotalPages, centerPage + 2);
    const newlyParsed = [];
    for (let p = start; p <= end; p++) {
      if (this.pageBlocks.has(p)) continue;
      try {
        const page = await this.engine.pdfDoc.getPage(p);
        const textContent = await this.engine.getCachedPdfTextContent(page, p);
        const blocks = extractPdfPageBlocks(page, p, textContent);
        this.pageBlocks.set(p, blocks);
        for (const b of blocks) this.blockMap.set(b.id, b);
        this.engine.pdfXrefIndex?.indexPage(p, blocks, this.engine.pdfTextCache.get(p) || "");
        newlyParsed.push(p);
      } catch {
        this.pageBlocks.set(p, []);
      }
    }
    if (newlyParsed.length) {
      annotateCrossPageContinuations(this.pageBlocks);
    }
    return newlyParsed;
  }

  getDisplayBlocksForPage(pageNum) {
    const list = this.pageBlocks.get(pageNum) || [];
    return list.filter((b) => b.kind !== "header" && b.kind !== "footer" && b.text.length >= 2);
  }

  getTranslatableBlocksForPage(pageNum) {
    return this.getDisplayBlocksForPage(pageNum).filter(
      (b) => b.kind !== "reference" && b.kind !== "formula" && !b.skipTranslate && !b.continuedFrom,
    );
  }

  prepareBlockPayload(block, includeVisible = false) {
    const sourceText = block.mergedText || block.text;
    const { masked, tokens } = protectInlineMath(sourceText);
    if (tokens.length) {
      this.mathTokens.set(block.id, tokens);
    } else {
      this.mathTokens.delete(block.id);
    }
    const payload = { id: block.id, text: masked, kind: block.kind };
    if (includeVisible) {
      payload.visible = this.isCardNearViewport(block.id);
    }
    return payload;
  }

  isCardNearViewport(blockId) {
    if (!this.paneEl || !this.bodyEl) return false;
    const card = this.bodyEl.querySelector(
      `[data-block-id="${CSS.escape ? CSS.escape(blockId) : blockId}"]`,
    );
    if (!card) return false;
    const paneRect = this.paneEl.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const margin = 120;
    return cardRect.bottom >= paneRect.top - margin && cardRect.top <= paneRect.bottom + margin;
  }

  hydratePages(pageNums) {
    if (this.viewMode === "original" || !Array.isArray(pageNums)) return;
    for (const p of pageNums) {
      if (this.hydratedPages.has(p) || !this.pageBlocks.has(p)) continue;
      this.hydratedPages.add(p);
      const blocks = this.getTranslatableBlocksForPage(p).filter(
        (b) => !this.translations.has(b.id) && !this.pendingIds.has(b.id),
      );
      if (!blocks.length) continue;
      this.postToHost("pdfTranslateBlocks", {
        jobId: this.nextJobId("cache", p),
        page: p,
        mode: "cache",
        force: false,
        blocks: blocks.map((b) => this.prepareBlockPayload(b, false)),
      });
    }
  }

  cancelPageTranslation(pageNum) {
    const job = this.activePageJobs.get(pageNum);
    if (!job) return;
    this.postToHost("pdfTranslateCancel", { jobId: job.jobId, page: pageNum });
    this.activePageJobs.delete(pageNum);
    for (const id of job.blockIds) {
      this.pendingIds.delete(id);
      this.refiningIds.delete(id);
      this.patchBlockDom(id, false);
    }
    this.patchToolbarAndPageHeaders();
  }

  requestTranslatePage(pageNum, force = false) {
    const existingJob = this.activePageJobs.get(pageNum);
    if (existingJob && existingJob.mode === "translate") {
      this.cancelPageTranslation(pageNum);
      return;
    }
    if (existingJob && existingJob.mode === "prefetch") {
      this.cancelPageTranslation(pageNum);
    }

    const blocks = this.getTranslatableBlocksForPage(pageNum).filter(
      (b) =>
        force ||
        this.translationTier.get(b.id) !== "final" ||
        !this.translations.has(b.id),
    );
    if (!blocks.length) return;

    const jobId = this.nextJobId("tr", pageNum);
    const blockIds = new Set(blocks.map((b) => b.id));
    this.activePageJobs.set(pageNum, {
      jobId,
      blockIds,
      total: blocks.length,
      draftDone: 0,
      finalDone: 0,
      mode: "translate",
      aiReady: null,
    });
    for (const b of blocks) {
      this.deferredUpgrades.delete(b.id);
      if (force || !this.translations.has(b.id)) {
        this.pendingIds.add(b.id);
      } else if (this.translationTier.get(b.id) === "draft") {
        this.refiningIds.add(b.id);
      }
      this.patchBlockDom(b.id, false);
    }
    this.patchToolbarAndPageHeaders();

    this.postToHost("pdfTranslateBlocks", {
      jobId,
      page: pageNum,
      mode: "translate",
      force,
      blocks: blocks.map((b) => this.prepareBlockPayload(b, true)),
    });
  }

  requestTranslateSingle(block) {
    if (!block || this.pendingIds.has(block.id)) return;
    this.deferredUpgrades.delete(block.id);
    this.pendingIds.add(block.id);
    this.patchBlockDom(block.id, false);
    this.postToHost("pdfTranslateBlocks", {
      jobId: this.nextJobId("single", block.page),
      page: block.page,
      mode: "single",
      force: true,
      blocks: [this.prepareBlockPayload(block, false)],
    });
  }

  scheduleNextPagePrefetch(nextPage) {
    if (this.viewMode === "original") return;
    if (!nextPage || nextPage > this.engine.pdfTotalPages) return;
    if (this.prefetchedPages.has(nextPage)) return;
    clearTimeout(this.prefetchTimer);
    this.prefetchTimer = setTimeout(async () => {
      if (this.viewMode === "original" || this.prefetchedPages.has(nextPage)) return;
      if (this.activePageJobs.size > 0) return;
      await this.ensurePagesParsedAround(nextPage);
      this.syncParsedPagesDom();
      const blocks = this.getTranslatableBlocksForPage(nextPage).filter(
        (b) => this.translationTier.get(b.id) !== "final" && !this.pendingIds.has(b.id),
      );
      if (!blocks.length) {
        this.prefetchedPages.add(nextPage);
        return;
      }
      this.prefetchedPages.add(nextPage);
      const jobId = this.nextJobId("prefetch", nextPage);
      this.activePageJobs.set(nextPage, {
        jobId,
        blockIds: new Set(blocks.map((b) => b.id)),
        total: blocks.length,
        draftDone: 0,
        finalDone: 0,
        mode: "prefetch",
        aiReady: null,
      });
      this.postToHost("pdfTranslateBlocks", {
        jobId,
        page: nextPage,
        mode: "prefetch",
        force: false,
        blocks: blocks.map((b) => this.prepareBlockPayload(b, false)),
      });
    }, 1500);
  }

  applyTranslations(payload) {
    // Backwards compatibility if a caller passes a raw items array
    const isArray = Array.isArray(payload);
    const items = isArray ? payload : Array.isArray(payload?.items) ? payload.items : [];
    const phase = isArray ? "final" : String(payload?.phase || "final");
    const page = isArray ? 0 : Number(payload?.page || 0);
    const jobId = isArray ? "" : String(payload?.jobId || "");
    const aiReady = isArray ? null : typeof payload?.aiReady === "boolean" ? payload.aiReady : null;
    const cancelled = isArray ? false : Boolean(payload?.cancelled);

    const job = page ? this.activePageJobs.get(page) : null;
    const matchingJob = job && (!jobId || job.jobId === jobId) ? job : null;
    if (matchingJob && aiReady !== null) {
      matchingJob.aiReady = aiReady;
    }

    for (const item of items) {
      if (!item?.id) continue;
      const id = item.id;
      const rawText = typeof item.translation === "string" ? item.translation.trim() : "";
      if (typeof item.formulaLatex === "string" && item.formulaLatex.trim()) {
        this.formulas.set(id, item.formulaLatex.trim());
      }
      if (!rawText) {
        if (phase === "final" || phase === "done") {
          this.pendingIds.delete(id);
          this.refiningIds.delete(id);
          this.patchBlockDom(id, false);
        }
        continue;
      }

      const tokens = this.mathTokens.get(id) || [];
      const restored = restoreInlineMath(rawText, tokens);
      const itemTier = item.tier === "draft" ? "draft" : phase === "draft" ? "draft" : "final";
      const prevTier = this.translationTier.get(id);

      // Never downgrade an existing final AI translation to draft
      if (itemTier === "draft" && prevTier === "final") {
        this.pendingIds.delete(id);
        this.refiningIds.delete(id);
        continue;
      }

      if (phase === "cache") {
        this.pendingIds.delete(id);
        if (itemTier === "final") {
          this.refiningIds.delete(id);
          this.deferredUpgrades.delete(id);
        } else if (aiReady) {
          this.refiningIds.add(id);
        }
        if (prevTier !== "final" || itemTier === "final") {
          this.translations.set(id, restored);
          this.translationTier.set(id, itemTier);
          this.patchBlockDom(id, false);
        }
        if (matchingJob) {
          if (itemTier === "final") matchingJob.finalDone++;
          else matchingJob.draftDone++;
        }
        continue;
      }

      if (itemTier === "draft") {
        this.pendingIds.delete(id);
        if (aiReady !== false) this.refiningIds.add(id);
        this.translations.set(id, restored);
        this.translationTier.set(id, "draft");
        this.patchBlockDom(id, true);
        if (matchingJob) matchingJob.draftDone++;
        continue;
      }

      // Final AI translation
      this.pendingIds.delete(id);
      this.refiningIds.delete(id);
      const isProtected =
        prevTier === "draft" &&
        (this.hoveredBlockId === id || this.isSelectionInsideBlock(id));
      if (isProtected) {
        this.deferredUpgrades.set(id, restored);
        this.patchBlockDom(id, false);
      } else {
        this.deferredUpgrades.delete(id);
        this.translations.set(id, restored);
        this.translationTier.set(id, "final");
        this.patchBlockDom(id, true);
      }
      if (matchingJob) matchingJob.finalDone++;
    }

    if (phase === "done" || (!isArray && payload?.done)) {
      if (matchingJob) {
        const completedMode = matchingJob.mode;
        for (const id of matchingJob.blockIds) {
          this.pendingIds.delete(id);
          this.refiningIds.delete(id);
          this.patchBlockDom(id, false);
        }
        this.activePageJobs.delete(page);
        if (completedMode === "translate" && !cancelled && page > 0) {
          this.completedNoticePage = page;
          clearTimeout(this.completedNoticeTimer);
          this.completedNoticeTimer = setTimeout(() => {
            if (this.completedNoticePage === page) {
              this.completedNoticePage = 0;
              this.patchToolbarAndPageHeaders();
            }
          }, 2200);
          this.scheduleNextPagePrefetch(page + 1);
        }
      }
    }

    if (this.viewMode !== "original") {
      this.patchToolbarAndPageHeaders();
    }
  }

  clearHoverOverlay() {
    document.querySelectorAll(".sip-pdf-block-hover-box").forEach((el) => el.remove());
  }

  highlightOriginalBlock(block) {
    this.clearHoverOverlay();
    if (this.viewMode !== "split" || !block?.rect) return;
    const shell = document.querySelector(`.sip-pdf-page-shell[data-pdf-page="${block.page}"]`);
    if (!shell) return;
    const box = document.createElement("div");
    box.className = "sip-pdf-block-hover-box";
    box.style.left = `${block.rect.x * 100}%`;
    box.style.top = `${block.rect.y * 100}%`;
    box.style.width = `${block.rect.width * 100}%`;
    box.style.height = `${block.rect.height * 100}%`;
    shell.appendChild(box);
  }

  alignToPage(pageNum, smooth = true) {
    if (!this.paneEl) return;
    const target = this.paneEl.querySelector(`[data-bilingual-page="${pageNum}"]`);
    if (target) {
      this.lastAlignedPage = pageNum;
      target.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    }
  }

  buildSkeletonFragment(block) {
    const srcLen = (block.mergedText || block.text || "").length;
    const lineCount = Math.max(2, Math.min(5, Math.ceil(srcLen / 72)));
    const wrap = document.createElement("div");
    wrap.className = "sip-pdf-bi-skeleton";
    for (let i = 0; i < lineCount; i++) {
      const line = document.createElement("span");
      line.className = "sip-pdf-bi-skel-line";
      if (i === lineCount - 1) {
        line.style.width = "62%";
      }
      wrap.appendChild(line);
    }
    return wrap;
  }

  populateZhElement(zhEl, block, fadeIn = false) {
    const zh = this.translations.get(block.id);
    const busy = this.pendingIds.has(block.id);
    zhEl.className = zh ? "sip-pdf-bi-zh" : "sip-pdf-bi-zh sip-pdf-bi-pending";
    if (fadeIn && zh) {
      zhEl.classList.add("sip-pdf-bi-fade-in");
    }
    zhEl.replaceChildren();
    if (zh) {
      zhEl.appendChild(renderRichMathFragment(zh));
    } else if (busy) {
      zhEl.appendChild(this.buildSkeletonFragment(block));
    } else if (block.continuedFrom) {
      zhEl.textContent = block.text;
    } else if (this.viewMode === "reflow") {
      zhEl.textContent = "点击右侧「翻译」获取中文对照";
    } else {
      zhEl.appendChild(renderRichMathFragment(block.mergedText || block.text));
    }
  }

  populateStatusRow(statusRow, block) {
    statusRow.replaceChildren();
    if (this.deferredUpgrades.has(block.id)) {
      const readyBtn = document.createElement("button");
      readyBtn.type = "button";
      readyBtn.className = "sip-pdf-bi-status-pill sip-pdf-bi-status-ready";
      readyBtn.textContent = "精翻就绪 · 点击更新";
      readyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const nextText = this.deferredUpgrades.get(block.id);
        this.deferredUpgrades.delete(block.id);
        if (nextText) {
          this.translations.set(block.id, nextText);
          this.translationTier.set(block.id, "final");
          this.refiningIds.delete(block.id);
          this.patchBlockDom(block.id, true);
          this.patchToolbarAndPageHeaders();
        }
      });
      statusRow.appendChild(readyBtn);
      return;
    }
    const tier = this.translationTier.get(block.id);
    if (tier === "draft" && this.refiningIds.has(block.id)) {
      const pill = document.createElement("span");
      pill.className = "sip-pdf-bi-status-pill";
      pill.textContent = "初译 · 精翻中";
      statusRow.appendChild(pill);
    }
  }

  buildBlockCard(block) {
    const card = document.createElement("div");
    card.className = `sip-pdf-bi-block sip-pdf-bi-kind-${block.kind}`;
    card.setAttribute("data-block-id", block.id);
    card.addEventListener("mouseenter", () => {
      this.hoveredBlockId = block.id;
      this.highlightOriginalBlock(block);
    });
    card.addEventListener("mouseleave", () => {
      if (this.hoveredBlockId === block.id) this.hoveredBlockId = null;
      this.clearHoverOverlay();
      this.flushDeferredUpgradeFor(block.id);
    });

    if (block.continuedFrom) {
      const tag = document.createElement("div");
      tag.className = "sip-pdf-bi-tag";
      tag.textContent = "↳ 已合并至上页末段统一翻译";
      card.appendChild(tag);
    } else if (block.continuedTo) {
      const tag = document.createElement("div");
      tag.className = "sip-pdf-bi-tag";
      tag.textContent = "↵ 已合并下页续段";
      card.appendChild(tag);
    }

    if (block.kind === "reference") {
      const refTag = document.createElement("span");
      refTag.className = "sip-pdf-bi-ref-tag";
      refTag.textContent = "参考文献 · 免译省额度";
      card.appendChild(refTag);
      const origRef = document.createElement("div");
      origRef.className = "sip-pdf-bi-ref-text";
      origRef.textContent = block.text;
      card.appendChild(origRef);
      const zhEl = document.createElement("div");
      zhEl.className = "sip-pdf-bi-zh";
      const zh = this.translations.get(block.id);
      if (zh) zhEl.appendChild(renderRichMathFragment(zh));
      card.appendChild(zhEl);
    } else if (block.kind === "formula") {
      const fWrap = document.createElement("div");
      fWrap.innerHTML = renderFormulaBlockHtml(this.formulas.get(block.id) || block.text);
      card.appendChild(fWrap);
      const zh = this.translations.get(block.id);
      if (zh) {
        const zhEl = document.createElement("div");
        zhEl.className = "sip-pdf-bi-zh";
        zhEl.appendChild(renderRichMathFragment(zh));
        card.appendChild(zhEl);
      }
    } else {
      if (this.viewMode === "reflow") {
        const origEl = document.createElement("div");
        origEl.className = "sip-pdf-bi-orig";
        origEl.appendChild(renderRichMathFragment(block.mergedText || block.text));
        card.appendChild(origEl);
      }

      if (block.kind === "table" && Array.isArray(block.tableRows) && block.tableRows.length >= 2) {
        const tblWrap = document.createElement("div");
        tblWrap.className = "sip-pdf-bi-table-wrap";
        const tbl = document.createElement("table");
        tbl.className = "sip-pdf-bi-table";
        block.tableRows.slice(0, 18).forEach((rowCells, rIdx) => {
          const tr = document.createElement("tr");
          rowCells.forEach((cell) => {
            const td = document.createElement(rIdx === 0 ? "th" : "td");
            td.textContent = cell;
            tr.appendChild(td);
          });
          tbl.appendChild(tr);
        });
        tblWrap.appendChild(tbl);
        card.appendChild(tblWrap);
      }

      const zhEl = document.createElement("div");
      this.populateZhElement(zhEl, block, false);
      card.appendChild(zhEl);

      const statusRow = document.createElement("div");
      statusRow.className = "sip-pdf-bi-status-row";
      this.populateStatusRow(statusRow, block);
      card.appendChild(statusRow);
    }

    const actions = document.createElement("div");
    actions.className = "sip-pdf-bi-actions";

    if (block.kind === "formula" || block.kind === "caption" || block.kind === "table") {
      const lbBtn = document.createElement("button");
      lbBtn.type = "button";
      lbBtn.className = "sip-pdf-bi-mini-btn";
      lbBtn.textContent = "灯箱";
      lbBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.engine.openPdfPageLightbox?.(block.page, block.rect);
      });
      actions.appendChild(lbBtn);
    }

    if (block.kind === "formula") {
      const askBtn = document.createElement("button");
      askBtn.type = "button";
      askBtn.className = "sip-pdf-bi-mini-btn";
      askBtn.textContent = "问 AI 推导";
      askBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.postToHost("pdfFormulaAsk", {
          page: block.page,
          text: this.formulas.get(block.id) || block.text,
          rect: block.rect,
        });
      });
      actions.appendChild(askBtn);
    }

    if (block.kind === "table" && Array.isArray(block.tableRows) && block.tableRows.length >= 2) {
      const csvBtn = document.createElement("button");
      csvBtn.type = "button";
      csvBtn.className = "sip-pdf-bi-mini-btn";
      csvBtn.textContent = "导出 CSV";
      csvBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const csv = serializeTableCsv(block.tableRows);
        this.postToHost("savePdfTableCsv", {
          page: block.page,
          filename: `sip-table-p${block.page}-${block.id}.csv`,
          csv,
        });
      });
      actions.appendChild(csvBtn);
    }

    if (block.kind !== "formula" && !block.continuedFrom) {
      const reBtn = document.createElement("button");
      reBtn.type = "button";
      reBtn.className = "sip-pdf-bi-mini-btn";
      reBtn.setAttribute("data-role", "translate");
      const busy = this.pendingIds.has(block.id);
      const zh = this.translations.get(block.id);
      reBtn.textContent = busy ? "翻译中…" : zh ? "重译" : "翻译";
      reBtn.disabled = busy;
      reBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.requestTranslateSingle(block);
      });
      actions.appendChild(reBtn);
    }

    if (actions.childNodes.length) {
      card.appendChild(actions);
    }
    return card;
  }

  buildPageSection(p) {
    const displayBlocks = this.getDisplayBlocksForPage(p);
    const sec = document.createElement("section");
    sec.className = "sip-pdf-bi-page";
    sec.setAttribute("data-bilingual-page", String(p));

    const pageHead = document.createElement("div");
    pageHead.className = "sip-pdf-bi-page-head";
    const pageLabel = document.createElement("span");
    const refCount = displayBlocks.filter((b) => b.kind === "reference").length;
    pageLabel.textContent =
      refCount > 0 ? `第 ${p} 页 · 含 ${refCount} 条免译参考文献` : `第 ${p} 页`;
    const pageBtn = document.createElement("button");
    pageBtn.type = "button";
    pageBtn.className = "sip-pdf-bi-link-btn";
    pageBtn.setAttribute("data-page-btn", String(p));
    pageBtn.addEventListener("click", () => {
      const activeJob = this.activePageJobs.get(p);
      if (activeJob && activeJob.mode === "translate") {
        this.cancelPageTranslation(p);
        return;
      }
      const transBlocks = this.getTranslatableBlocksForPage(p);
      const finalCount = transBlocks.filter(
        (b) => this.translationTier.get(b.id) === "final",
      ).length;
      this.requestTranslatePage(p, transBlocks.length > 0 && finalCount >= transBlocks.length);
    });
    pageHead.appendChild(pageLabel);
    pageHead.appendChild(pageBtn);
    sec.appendChild(pageHead);

    if (!displayBlocks.length) {
      const empty = document.createElement("div");
      empty.className = "sip-pdf-bi-empty";
      empty.textContent = "本页无提取正文（可能为纯图/扫描页）";
      sec.appendChild(empty);
    }

    for (const block of displayBlocks) {
      sec.appendChild(this.buildBlockCard(block));
    }
    return sec;
  }

  patchBlockDom(blockId, fadeIn = false) {
    if (!this.bodyEl) return;
    const block = this.blockMap.get(blockId);
    if (!block) return;
    const card = this.bodyEl.querySelector(
      `[data-block-id="${CSS.escape ? CSS.escape(blockId) : blockId}"]`,
    );
    if (!card) return;

    if (block.kind !== "formula" && block.kind !== "reference") {
      const zhEl = card.querySelector(".sip-pdf-bi-zh");
      if (zhEl) this.populateZhElement(zhEl, block, fadeIn);
      const statusRow = card.querySelector(".sip-pdf-bi-status-row");
      if (statusRow) this.populateStatusRow(statusRow, block);
    } else if (block.kind === "reference") {
      const zh = this.translations.get(blockId);
      const zhEl = card.querySelector(".sip-pdf-bi-zh");
      if (zhEl) {
        zhEl.replaceChildren();
        if (zh) zhEl.appendChild(renderRichMathFragment(zh));
      }
    }

    const reBtn = card.querySelector('.sip-pdf-bi-mini-btn[data-role="translate"]');
    if (reBtn) {
      const busy = this.pendingIds.has(blockId);
      const zh = this.translations.get(blockId);
      reBtn.textContent = busy ? "翻译中…" : zh ? "重译" : "翻译";
      reBtn.disabled = busy;
    }
  }

  syncParsedPagesDom() {
    if (!this.bodyEl) return;
    const parsedPages = Array.from(this.pageBlocks.keys()).sort((a, b) => a - b);
    for (const p of parsedPages) {
      const existing = this.bodyEl.querySelector(`[data-bilingual-page="${p}"]`);
      if (existing) continue;
      const newSec = this.buildPageSection(p);
      let insertBefore = null;
      for (const child of this.bodyEl.children) {
        const cp = Number(child.getAttribute("data-bilingual-page") || 0);
        if (cp > p) {
          insertBefore = child;
          break;
        }
      }
      if (insertBefore) this.bodyEl.insertBefore(newSec, insertBefore);
      else this.bodyEl.appendChild(newSec);
    }
  }

  setButtonWithSpinner(btn, label, showSpinner) {
    btn.replaceChildren();
    if (showSpinner) {
      const spin = document.createElement("span");
      spin.className = "sip-pdf-bi-spinner";
      btn.appendChild(spin);
    }
    btn.appendChild(document.createTextNode(label));
  }

  patchToolbarAndPageHeaders() {
    if (!this.toolbarEl || !this.bodyEl) return;
    const curPage = this.engine.pdfPage || 1;
    const info = this.toolbarEl.querySelector(".sip-pdf-bi-info");
    if (info) {
      const modeName =
        this.viewMode === "split"
          ? "双栏对照"
          : this.viewMode === "reflow"
            ? "双语重排"
            : "纯译文";
      info.textContent = `${modeName} · 第 ${curPage} / ${this.engine.pdfTotalPages} 页`;
    }

    const translateBtn = this.toolbarEl.querySelector('[data-role="page-translate"]');
    const progressFill = this.toolbarEl.querySelector(".sip-pdf-bi-progress-fill");
    const curJob = this.activePageJobs.get(curPage);
    const curTransJob = curJob && curJob.mode === "translate" ? curJob : null;

    if (translateBtn) {
      translateBtn.disabled = false;
      if (curTransJob) {
        const done = Math.min(
          curTransJob.total,
          Math.max(curTransJob.finalDone, curTransJob.draftDone),
        );
        this.setButtonWithSpinner(translateBtn, `翻译中 ${done}/${curTransJob.total} · 取消`, true);
        if (progressFill) {
          const pct = curTransJob.total > 0 ? Math.max(8, Math.round((done / curTransJob.total) * 100)) : 8;
          progressFill.style.width = `${pct}%`;
          progressFill.style.opacity = "1";
        }
      } else {
        if (progressFill) {
          progressFill.style.width = "0%";
          progressFill.style.opacity = "0";
        }
        if (this.completedNoticePage === curPage) {
          this.setButtonWithSpinner(translateBtn, "✓ 已完成", false);
        } else {
          this.setButtonWithSpinner(translateBtn, `翻译第 ${curPage} 页`, false);
        }
      }
    }

    const pageButtons = this.bodyEl.querySelectorAll("[data-page-btn]");
    for (const pageBtn of pageButtons) {
      const p = Number(pageBtn.getAttribute("data-page-btn") || 0);
      if (!p) continue;
      const transBlocks = this.getTranslatableBlocksForPage(p);
      const pJob = this.activePageJobs.get(p);
      const pTransJob = pJob && pJob.mode === "translate" ? pJob : null;
      const finalCount = transBlocks.filter(
        (b) => this.translationTier.get(b.id) === "final",
      ).length;
      const draftCount = transBlocks.filter(
        (b) => this.translationTier.get(b.id) === "draft",
      ).length;
      if (!transBlocks.length) {
        pageBtn.textContent = "本页无需翻译";
        pageBtn.disabled = true;
      } else if (pTransJob) {
        const done = Math.min(
          pTransJob.total,
          Math.max(pTransJob.finalDone, pTransJob.draftDone),
        );
        this.setButtonWithSpinner(pageBtn, `取消 ${done}/${pTransJob.total}`, true);
        pageBtn.disabled = false;
      } else if (finalCount >= transBlocks.length) {
        pageBtn.textContent = `已译 ${finalCount} 段 · 重译`;
        pageBtn.disabled = false;
      } else if (draftCount + finalCount > 0) {
        pageBtn.textContent = `初译 ${draftCount + finalCount}/${transBlocks.length} · 精翻本页`;
        pageBtn.disabled = false;
      } else {
        pageBtn.textContent = `翻译本页（${transBlocks.length} 段）`;
        pageBtn.disabled = false;
      }
    }
  }

  renderPane() {
    if (this.viewMode === "original") return;
    if (!this.ensurePaneShell() || !this.bodyEl) return;

    const prevScroll = this.paneEl.scrollTop;
    if (this.builtBodyMode !== this.viewMode) {
      this.builtBodyMode = this.viewMode;
      this.bodyEl.replaceChildren();
    }
    this.syncParsedPagesDom();
    this.patchToolbarAndPageHeaders();
    this.paneEl.scrollTop = prevScroll;
  }
}
