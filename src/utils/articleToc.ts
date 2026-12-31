/**
 * [INPUT]: TextViewDocument parsed by NSH TextView (heading blocks & plain text), scroll metrics/ratios, and pinned heading index.
 * [OUTPUT]: exports TocHeading (with blockIndex/blockCount/blockRatio/visualRatio), TocScrollMetrics, extractDocumentToc, resolveActiveTocIndex, stepTocHeading, buildTocJumpProbeOffsets, and createTocJumpController (culling-aware jump & image-settle re-anchor).
 * [POS]: Pure headless TOC utility shared by ArticleReader, MediaCompanionPanel, and unit tests.
 * [PROTOCOL]: Update this header on change, then check ../GEMINI.md
 */
import { TextView, type TextViewDocument, type TextViewInline } from "nsh/base";

export interface TocHeading {
  id: string;
  level: number;
  depth: number;
  text: string;
  start: number;
  end: number;
  ratio: number;
  blockIndex?: number;
  blockCount?: number;
  blockRatio?: number;
  visualRatio?: number;
}

export interface TocScrollMetrics {
  scrollY: number;
  viewportHeight: number;
  bodyTop: number;
  bodyHeight: number;
  maxScroll: number;
}

export interface TocJumpControllerDeps {
  getMetrics: () => TocScrollMetrics;
  scrollTo: (y: number) => void;
  revealRange: (range: { start: number; end: number }) => void;
  markProgrammatic?: (ms: number) => void;
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
  nowFn?: () => number;
}

export interface TocJumpController {
  jump: (heading: TocHeading) => void;
  onScroll: (y: number) => void;
  onLayoutHeightChange: () => boolean;
  isProgrammatic: () => boolean;
  cancel: () => void;
  resetDocument: () => void;
}

const TOC_SETTLE_MS = 1400;
const TOC_MATERIALIZE_MS = 80;
const TOC_REVEAL_WAIT_MS = 160;
const TOC_REANCHOR_DEBOUNCE_MS = 45;
const IMAGE_WEIGHT = 320;

function inlinePlainText(inlines: readonly TextViewInline[] | undefined): string {
  if (!inlines || !inlines.length) return "";
  let out = "";
  for (const node of inlines) {
    if ("text" in node && typeof node.text === "string") {
      out += node.text;
    } else if ("content" in node && Array.isArray(node.content)) {
      out += inlinePlainText(node.content);
    } else if (node.type === "break") {
      out += " ";
    }
  }
  return out;
}

function countInlineImages(inlines: readonly TextViewInline[] | undefined): number {
  if (!inlines || !inlines.length) return 0;
  let count = 0;
  for (const node of inlines as readonly any[]) {
    if (node?.type === "image") {
      count += 1;
    } else if (Array.isArray(node?.content)) {
      count += countInlineImages(node.content);
    }
  }
  return count;
}

function estimateBlockVisualWeight(block: any): number {
  if (!block || typeof block !== "object") return 44;
  switch (block.type) {
    case "image":
      return IMAGE_WEIGHT;
    case "heading": {
      const level = typeof block.level === "number" ? Math.min(6, Math.max(1, block.level)) : 2;
      const imgs = countInlineImages(block.content);
      return 54 + Math.max(0, 6 - level) * 4 + imgs * IMAGE_WEIGHT;
    }
    case "code":
    case "codeBlock": {
      const raw = typeof block.code === "string" ? block.code : typeof block.text === "string" ? block.text : "";
      const lines = raw ? raw.split("\n").length : 4;
      return 40 + lines * 22;
    }
    case "table": {
      const rows = Array.isArray(block.rows) ? block.rows.length : 3;
      return 44 + rows * 34;
    }
    case "hr":
    case "thematicBreak":
      return 28;
    case "list": {
      const items = Array.isArray(block.items) ? block.items : [];
      if (!items.length) return 44;
      let sum = 0;
      for (const item of items) {
        const children = Array.isArray(item?.children) ? item.children : [];
        let itemWeight = 0;
        for (const child of children) {
          itemWeight += estimateBlockVisualWeight(child);
        }
        sum += Math.max(30, itemWeight);
      }
      return sum;
    }
    case "blockquote": {
      const children = Array.isArray(block.children) ? block.children : [];
      let sum = 24;
      for (const child of children) {
        sum += estimateBlockVisualWeight(child);
      }
      return sum;
    }
    default: {
      const text = inlinePlainText(block.content);
      const imgs = countInlineImages(block.content);
      return Math.max(1, Math.ceil(text.length / 34)) * 28 + 16 + imgs * IMAGE_WEIGHT;
    }
  }
}

function collectHeadingBlocks(
  blocks: readonly { type: string; level?: number; content?: readonly TextViewInline[]; children?: readonly any[] }[] | undefined,
  out: { level: number; text: string; blockIndex: number }[],
  parentTopBlockIndex?: number
) {
  if (!blocks) return;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const topIndex = parentTopBlockIndex ?? i;
    if (block.type === "heading" && typeof block.level === "number") {
      const text = inlinePlainText(block.content).replace(/\s+/g, " ").trim();
      if (text) out.push({ level: Math.min(6, Math.max(1, block.level)), text, blockIndex: topIndex });
    } else if (block.type === "blockquote" && Array.isArray(block.children)) {
      collectHeadingBlocks(block.children, out, topIndex);
    }
  }
}

function findHeadingRange(
  plain: string,
  text: string,
  cursor: number
): { start: number; end: number } {
  const exact = plain.indexOf(text, cursor);
  if (exact >= 0) return { start: exact, end: exact + text.length };
  // Bilingual headings may split across a newline or whitespace; fall back to first non-empty line or normalized prefix.
  const firstLine = text.split("\n")[0]?.trim() || text;
  const lineHit = plain.indexOf(firstLine, cursor);
  if (lineHit >= 0) return { start: lineHit, end: lineHit + firstLine.length };
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const startHit = plain.indexOf(words[0], cursor);
    if (startHit >= 0) return { start: startHit, end: Math.min(plain.length, startHit + text.length) };
  }
  const fallbackStart = Math.min(cursor, plain.length);
  return { start: fallbackStart, end: fallbackStart };
}

export function extractDocumentToc(doc: TextViewDocument | undefined | null): TocHeading[] {
  if (!doc || !Array.isArray(doc.blocks) || doc.blocks.length === 0) return [];
  const raw: { level: number; text: string; blockIndex: number }[] = [];
  collectHeadingBlocks(doc.blocks as any, raw);
  if (raw.length === 0) return [];

  const blockCount = doc.blocks.length;
  const prefixWeights: number[] = new Array(blockCount);
  let totalWeight = 0;
  for (let i = 0; i < blockCount; i++) {
    prefixWeights[i] = totalWeight;
    totalWeight += estimateBlockVisualWeight(doc.blocks[i]);
  }
  const safeTotalWeight = Math.max(1, totalWeight);

  let plain = "";
  try {
    plain = TextView.plainText(doc) || "";
  } catch {
    plain = "";
  }
  const minLevel = raw.reduce((min, h) => Math.min(min, h.level), 6);
  let cursor = 0;

  return raw.map((h, index) => {
    const { start, end } = plain
      ? findHeadingRange(plain, h.text, cursor)
      : { start: 0, end: 0 };
    if (end > cursor) cursor = end;
    else if (start >= cursor) cursor = start + 1;
    const blockRatio = blockCount > 1 ? Math.min(1, Math.max(0, h.blockIndex / blockCount)) : 0;
    const visualRatio = Math.min(1, Math.max(0, (prefixWeights[h.blockIndex] ?? 0) / safeTotalWeight));
    return {
      id: `toc-${index}-${h.level}`,
      level: h.level,
      depth: Math.min(3, Math.max(0, h.level - minLevel)),
      text: h.text,
      start,
      end,
      ratio: visualRatio,
      blockIndex: h.blockIndex,
      blockCount,
      blockRatio,
      visualRatio,
    };
  });
}

export function resolveActiveTocIndex(
  headings: readonly TocHeading[],
  scrollRatio: number,
  pinnedIndex?: number | null
): number {
  if (!headings.length) return -1;
  if (typeof pinnedIndex === "number" && pinnedIndex >= 0 && pinnedIndex < headings.length) {
    return pinnedIndex;
  }
  const target = Math.min(1, Math.max(0, scrollRatio + 0.04));
  let active = 0;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i].ratio <= target) active = i;
    else break;
  }
  return active;
}

export function stepTocHeading(
  headings: readonly TocHeading[],
  currentIndex: number,
  delta: -1 | 1
): { index: number; heading: TocHeading } | null {
  if (!headings.length) return null;
  const base = currentIndex >= 0 && currentIndex < headings.length ? currentIndex : 0;
  const next = Math.min(headings.length - 1, Math.max(0, base + delta));
  if (next === currentIndex && headings.length > 1) {
    return { index: next, heading: headings[next] };
  }
  return { index: next, heading: headings[next] };
}

export function buildTocJumpProbeOffsets(
  heading: TocHeading,
  metrics: TocScrollMetrics
): number[] {
  const maxScroll = Math.max(0, metrics.maxScroll);
  if (maxScroll <= 0) return [];
  const vp = Math.max(0, metrics.viewportHeight);
  const bodyHeight = metrics.bodyHeight > 0 ? metrics.bodyHeight : maxScroll;
  const bodyTop = Math.max(0, metrics.bodyTop);
  const minGap = Math.max(120, vp * 0.35);

  const clampY = (y: number) => Math.min(maxScroll, Math.max(0, Math.round(y)));
  const ratioToY = (r: number) => clampY(bodyTop + Math.min(1, Math.max(0, r)) * bodyHeight - vp * 0.35);

  const probes: number[] = [];
  const pushUnique = (rawY: number) => {
    if (probes.length >= 6) return;
    const y = clampY(rawY);
    if (probes.some((existing) => Math.abs(existing - y) < minGap)) return;
    probes.push(y);
  };

  pushUnique(ratioToY(heading.blockRatio ?? heading.ratio));
  pushUnique(ratioToY(heading.visualRatio ?? heading.ratio));
  pushUnique(ratioToY(heading.ratio));

  const anchor = probes[0] ?? 0;
  const step = Math.max(vp * 1.35, bodyHeight * 0.16);
  pushUnique(anchor + step);
  pushUnique(anchor - step);
  pushUnique(anchor + step * 2);
  pushUnique(anchor - step * 2);

  return probes;
}

export function createTocJumpController(deps: TocJumpControllerDeps): TocJumpController {
  const setTimer = deps.setTimeoutFn ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimeoutFn ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
  const now = deps.nowFn ?? (() => Date.now());

  let maxVisitedY = 0;
  let phase: "idle" | "direct" | "materializing" | "awaiting_reveal" | "settled" = "idle";
  let activeHeading: TocHeading | null = null;
  let beforeRevealY = 0;
  let settleUntil = 0;
  let stepTimer: ReturnType<typeof setTimeout> | undefined;
  let reanchorTimer: ReturnType<typeof setTimeout> | undefined;
  let token = 0;

  const clearStepTimer = () => {
    if (stepTimer !== undefined) {
      clearTimer(stepTimer);
      stepTimer = undefined;
    }
  };

  const clearReanchorTimer = () => {
    if (reanchorTimer !== undefined) {
      clearTimer(reanchorTimer);
      reanchorTimer = undefined;
    }
  };

  const settle = () => {
    clearStepTimer();
    phase = "settled";
    settleUntil = now() + TOC_SETTLE_MS;
  };

  const cancel = () => {
    token += 1;
    clearStepTimer();
    clearReanchorTimer();
    phase = "idle";
    activeHeading = null;
    settleUntil = 0;
  };

  const resetDocument = () => {
    cancel();
    maxVisitedY = 0;
  };

  const recordVisited = (y: number) => {
    const vp = Math.max(0, deps.getMetrics().viewportHeight);
    const reach = y + vp * 1.5;
    if (reach > maxVisitedY) maxVisitedY = reach;
  };

  const runProbe = (curToken: number, heading: TocHeading, probes: number[], idx: number) => {
    if (curToken !== token) return;
    const probeY = probes[idx];
    phase = "materializing";
    deps.markProgrammatic?.(500);
    deps.scrollTo(probeY);
    recordVisited(probeY);

    stepTimer = setTimer(() => {
      stepTimer = undefined;
      if (curToken !== token) return;
      const m = deps.getMetrics();
      beforeRevealY = m.scrollY;
      phase = "awaiting_reveal";
      deps.markProgrammatic?.(500);
      deps.revealRange({ start: heading.start, end: heading.end });

      stepTimer = setTimer(() => {
        stepTimer = undefined;
        if (curToken !== token || phase !== "awaiting_reveal") return;
        const cur = deps.getMetrics();
        const br = heading.blockRatio ?? heading.ratio;
        const atTopBoundary = probeY <= 2 && br <= 0.12;
        const atBottomBoundary = cur.maxScroll - probeY <= 2 && br >= 0.88;
        if (atTopBoundary || atBottomBoundary) {
          if (atBottomBoundary && cur.maxScroll > cur.scrollY + 4) {
            deps.markProgrammatic?.(400);
            deps.scrollTo(cur.maxScroll);
            deps.revealRange({ start: heading.start, end: heading.end });
          }
          settle();
          return;
        }
        if (idx + 1 < probes.length) {
          runProbe(curToken, heading, probes, idx + 1);
        } else {
          deps.markProgrammatic?.(300);
          deps.revealRange({ start: heading.start, end: heading.end });
          settle();
        }
      }, TOC_REVEAL_WAIT_MS);
    }, TOC_MATERIALIZE_MS);
  };

  const jump = (heading: TocHeading) => {
    cancel();
    const curToken = token;
    activeHeading = heading;
    const metrics = deps.getMetrics();
    const probes = buildTocJumpProbeOffsets(heading, metrics);

    if (metrics.maxScroll <= 0 || probes.length === 0) {
      deps.markProgrammatic?.(300);
      deps.revealRange({ start: heading.start, end: heading.end });
      settle();
      return;
    }

    const likelyUnmaterialized = probes[0] > maxVisitedY + Math.max(80, metrics.viewportHeight * 0.25);
    if (likelyUnmaterialized) {
      runProbe(curToken, heading, probes, 0);
      return;
    }

    phase = "direct";
    beforeRevealY = metrics.scrollY;
    deps.markProgrammatic?.(450);
    deps.revealRange({ start: heading.start, end: heading.end });

    stepTimer = setTimer(() => {
      stepTimer = undefined;
      if (curToken !== token || phase !== "direct") return;
      const cur = deps.getMetrics();
      if (Math.abs(cur.scrollY - probes[0]) > Math.max(120, cur.viewportHeight * 0.45)) {
        runProbe(curToken, heading, probes, 0);
      } else {
        settle();
      }
    }, TOC_REVEAL_WAIT_MS);
  };

  const onScroll = (y: number) => {
    recordVisited(y);
    if ((phase === "direct" || phase === "awaiting_reveal") && Math.abs(y - beforeRevealY) >= 2) {
      settle();
    }
  };

  const onLayoutHeightChange = (): boolean => {
    if (phase === "idle" || (phase === "settled" && now() >= settleUntil)) {
      return false;
    }
    if (phase === "settled" && activeHeading) {
      const targetHeading = activeHeading;
      const curToken = token;
      clearReanchorTimer();
      reanchorTimer = setTimer(() => {
        reanchorTimer = undefined;
        if (curToken !== token || !activeHeading) return;
        deps.markProgrammatic?.(300);
        deps.revealRange({ start: targetHeading.start, end: targetHeading.end });
      }, TOC_REANCHOR_DEBOUNCE_MS);
    }
    return true;
  };

  const isProgrammatic = () =>
    phase === "direct" ||
    phase === "materializing" ||
    phase === "awaiting_reveal" ||
    reanchorTimer !== undefined;

  return {
    jump,
    onScroll,
    onLayoutHeightChange,
    isProgrammatic,
    cancel,
    resetDocument,
  };
}
