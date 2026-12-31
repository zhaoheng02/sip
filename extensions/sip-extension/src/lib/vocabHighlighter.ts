/**
 * [INPUT]: 页面文字节点、Sip 生词索引和真实选区。
 * [OUTPUT]: 标注生词，按命中位置返回语境和短语候选。生词本为空时不扫描也不观察页面，之后只扫描新增节点。开关未变时不重扫。
 * [POS]: 词卡、高亮和视频学习共用的定位入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { readSelectionAnchor, extractSentenceAround } from "./selectionAnchor.ts";
export { extractSentenceAround } from "./selectionAnchor.ts";
import type { VocabHighlightStyle, VocabIndexItem } from "./types.ts";

const HIGHLIGHT_STYLE_ID = "sip-ext-vocab-highlight-style";
const HL_NEW = "sip-vocab-new";
const HL_LEARNING = "sip-vocab-learning";
const HL_DUE = "sip-vocab-due";
const WORD_TOKEN_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;

const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "CODE",
  "PRE",
  "KBD",
  "SAMP",
  "TEXTAREA",
  "INPUT",
  "SELECT",
  "OPTION",
  "SVG",
  "MATH",
]);

export interface TextVocabHit {
  start: number;
  end: number;
  surface: string;
  item: VocabIndexItem;
}

export function buildVocabLookupMap(items: VocabIndexItem[]): Map<string, VocabIndexItem> {
  const map = new Map<string, VocabIndexItem>();
  for (const item of items) {
    if (item.mastered) continue;
    const base = item.word.trim().toLowerCase();
    if (base && base.length >= 2) {
      map.set(base, item);
    }
    for (const form of item.forms ?? []) {
      const f = form.trim().toLowerCase();
      if (f && f.length >= 2 && !map.has(f)) {
        map.set(f, item);
      }
    }
  }
  return map;
}

export function scanTextForVocabHits(
  text: string,
  lookupMap: Map<string, VocabIndexItem>,
): TextVocabHit[] {
  if (!text || lookupMap.size === 0) return [];
  const hits: TextVocabHit[] = [];
  WORD_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WORD_TOKEN_RE.exec(text)) !== null) {
    const surface = m[0];
    const item = lookupMap.get(surface.toLowerCase());
    if (item) {
      hits.push({
        start: m.index,
        end: m.index + surface.length,
        surface,
        item,
      });
    }
  }
  return hits;
}

export function buildVocabHighlightCss(style: VocabHighlightStyle): string {
  if (style === "tint") {
    return `
      ::highlight(${HL_NEW}) {
        background-color: rgba(245, 158, 11, 0.2);
        color: inherit;
        text-decoration: none;
      }
      ::highlight(${HL_LEARNING}) {
        background-color: rgba(59, 130, 246, 0.14);
        color: inherit;
        text-decoration: none;
      }
      ::highlight(${HL_DUE}) {
        background-color: rgba(233, 111, 26, 0.22);
        color: inherit;
        text-decoration: none;
      }
    `;
  }
  if (style === "wavy") {
    return `
      ::highlight(${HL_NEW}) {
        background-color: rgba(245, 158, 11, 0.24);
        color: inherit;
        text-decoration: underline;
        text-decoration-color: rgba(217, 119, 6, 0.65);
        text-decoration-thickness: 1.5px;
      }
      ::highlight(${HL_LEARNING}) {
        background-color: rgba(59, 130, 246, 0.16);
        color: inherit;
        text-decoration: underline;
        text-decoration-style: dotted;
        text-decoration-color: rgba(59, 130, 246, 0.55);
      }
      ::highlight(${HL_DUE}) {
        background-color: rgba(233, 111, 26, 0.24);
        color: inherit;
        text-decoration: underline;
        text-decoration-style: wavy;
        text-decoration-color: rgba(233, 111, 26, 0.85);
        text-decoration-thickness: 1.5px;
      }
    `;
  }
  return `
    ::highlight(${HL_NEW}) {
      background-color: transparent;
      color: inherit;
      text-decoration: underline;
      text-decoration-color: rgba(217, 119, 6, 0.58);
      text-decoration-thickness: 1.5px;
    }
    ::highlight(${HL_LEARNING}) {
      background-color: transparent;
      color: inherit;
      text-decoration: underline;
      text-decoration-style: dotted;
      text-decoration-color: rgba(59, 130, 246, 0.52);
      text-decoration-thickness: 1.5px;
    }
    ::highlight(${HL_DUE}) {
      background-color: transparent;
      color: inherit;
      text-decoration: underline;
      text-decoration-color: rgba(233, 111, 26, 0.78);
      text-decoration-thickness: 1.5px;
    }
  `;
}

function ensureHighlightStyles(style: VocabHighlightStyle = "underline"): void {
  const css = buildVocabHighlightCss(style);
  const existing = document.getElementById(HIGHLIGHT_STYLE_ID);
  if (existing) {
    existing.textContent = css;
    return;
  }
  const el = document.createElement("style");
  el.id = HIGHLIGHT_STYLE_ID;
  el.textContent = css;
  (document.head ?? document.documentElement).appendChild(el);
}

type HighlightRegistry = {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
};

function getHighlightRegistry(): HighlightRegistry | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  return css?.highlights ?? null;
}

function getHighlightConstructor(): (new (...ranges: Range[]) => unknown) | null {
  const ctor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  return typeof ctor === "function" ? ctor : null;
}

function shouldSkipNode(node: Node): boolean {
  let el = node.parentElement;
  while (el) {
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.classList?.contains("sip-ext-root") || el.classList?.contains("sip-ext-tr")) return true;
    if (el.getAttribute?.("contenteditable") === "true") return true;
    el = el.parentElement;
  }
  return false;
}

type HighlightLike = { add: (range: Range) => unknown };
const BUCKETS = [HL_NEW, HL_LEARNING, HL_DUE] as const;
type Bucket = (typeof BUCKETS)[number];
type RangeBuckets = Record<Bucket, Range[]>;
const MAX_RANGES = 800;
const MAX_PENDING_ROOTS = 300;
const FULL_RESCAN_GAP_MS = 5000;

function isSkippedElement(el: Element): boolean {
  return SKIP_TAGS.has(el.tagName) ||
    el.classList.contains("sip-ext-root") ||
    el.classList.contains("sip-ext-tr") ||
    el.getAttribute("contenteditable") === "true";
}

function bucketOf(item: VocabIndexItem): Bucket {
  if (item.due) return HL_DUE;
  return item.mastery <= 2 ? HL_NEW : HL_LEARNING;
}

function emptyBuckets(): RangeBuckets {
  return { [HL_NEW]: [], [HL_LEARNING]: [], [HL_DUE]: [] } as RangeBuckets;
}

// 调用方负责确认 root 自身和祖先不在跳过范围内。被跳过的元素整棵子树不再遍历。
export function collectVocabRanges(
  root: Node,
  lookupMap: Map<string, VocabIndexItem>,
  budget: number,
  out: RangeBuckets,
): number {
  let count = 0;
  const visit = (node: Node) => {
    const text = node.nodeValue ?? "";
    if (text.length < 3 || !/[A-Za-z]/.test(text)) return;
    for (const hit of scanTextForVocabHits(text, lookupMap)) {
      if (count >= budget) return;
      const range = document.createRange();
      try {
        range.setStart(node, hit.start);
        range.setEnd(node, hit.end);
        out[bucketOf(hit.item)].push(range);
        count += 1;
      } catch {
        // Ignore invalid DOM ranges on mutating nodes
      }
    }
  };
  if (root.nodeType === Node.TEXT_NODE) {
    visit(root);
    return count;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (node.nodeType !== Node.ELEMENT_NODE) return NodeFilter.FILTER_ACCEPT;
      return isSkippedElement(node as Element) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
    },
  });
  let node: Node | null;
  while (count < budget && (node = walker.nextNode()) !== null) visit(node);
  return count;
}

export class VocabHighlighter {
  private enabled = true;
  private style: VocabHighlightStyle = "underline";
  private lookupMap = new Map<string, VocabIndexItem>();
  private mutationObserver: MutationObserver | null = null;
  private debounceTimer: number | null = null;
  private lastHitCount = 0;
  private active: Partial<Record<Bucket, HighlightLike>> = {};
  private pendingRoots = new Set<Node>();
  private needsFullScan = false;
  private lastFullScan = 0;

  setStyle(style: VocabHighlightStyle): void {
    this.style = style;
    ensureHighlightStyles(this.style);
  }

  setItems(items: VocabIndexItem[]): void {
    this.lookupMap = buildVocabLookupMap(items);
    if (this.enabled) {
      this.apply();
    }
  }

  getLookupMap(): Map<string, VocabIndexItem> {
    return this.lookupMap;
  }

  getLastHitCount(): number {
    return this.lastHitCount;
  }

  setEnabled(enabled: boolean): void {
    // 每次偏好广播都会调用。状态未变时不重扫整页。
    if (enabled === this.enabled && this.lastFullScan > 0) return;
    this.enabled = enabled;
    if (enabled) {
      this.apply();
    } else {
      this.clear();
      this.disconnect();
    }
  }

  clear(): void {
    const reg = getHighlightRegistry();
    for (const name of BUCKETS) reg?.delete(name);
    this.active = {};
    this.lastHitCount = 0;
  }

  apply(): number {
    this.pendingRoots.clear();
    this.needsFullScan = false;
    // 生词本为空时既不遍历正文，也不观察页面变化。
    if (!this.enabled || !document.body || this.lookupMap.size === 0) {
      this.clear();
      this.syncObserver();
      return 0;
    }
    const reg = getHighlightRegistry();
    const HighlightCtor = getHighlightConstructor();
    if (!reg || !HighlightCtor) return 0;
    ensureHighlightStyles(this.style);

    const buckets = emptyBuckets();
    const totalHits = collectVocabRanges(document.body, this.lookupMap, MAX_RANGES, buckets);
    this.active = {};
    for (const name of BUCKETS) {
      if (buckets[name].length > 0) {
        const highlight = new HighlightCtor(...buckets[name]) as HighlightLike;
        reg.set(name, highlight);
        this.active[name] = highlight;
      } else {
        reg.delete(name);
      }
    }
    this.lastHitCount = totalHits;
    this.lastFullScan = Date.now();
    this.syncObserver();
    return totalHits;
  }

  findVocabAtPoint(
    x: number,
    y: number,
  ): { surface: string; sentence: string; rect: DOMRect; item: VocabIndexItem } | null {
    if (this.lookupMap.size === 0) return null;
    const hit = wordAtPoint(x, y);
    if (!hit) return null;
    const item = this.lookupMap.get(hit.word.toLowerCase());
    if (!item) return null;
    return { surface: hit.word, sentence: hit.sentence, rect: hit.rect, item };
  }

  // 只扫描新增节点。被移除节点里的旧区间会按 DOM 规则折叠，不再绘制。
  private scanPending(): void {
    if (!this.enabled || this.lookupMap.size === 0) return;
    if (this.needsFullScan) {
      this.apply();
      return;
    }
    const roots = [...this.pendingRoots];
    this.pendingRoots.clear();
    const budget = MAX_RANGES - this.lastHitCount;
    if (budget <= 0) {
      // 计数含已折叠的旧区间。长时间滚动的页面低频重建一次。
      const wait = FULL_RESCAN_GAP_MS - (Date.now() - this.lastFullScan);
      if (wait <= 0) this.apply();
      else this.schedule(wait, true);
      return;
    }
    const reg = getHighlightRegistry();
    const HighlightCtor = getHighlightConstructor();
    if (!reg || !HighlightCtor) return;
    const queued = new Set(roots);
    const buckets = emptyBuckets();
    let added = 0;
    for (const root of roots) {
      if (added >= budget) break;
      if (!root.isConnected || (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.TEXT_NODE)) continue;
      let nested = false;
      for (let p = root.parentNode; p; p = p.parentNode) {
        if (queued.has(p)) {
          nested = true;
          break;
        }
      }
      if (nested) continue;
      if (root.nodeType === Node.ELEMENT_NODE && isSkippedElement(root as Element)) continue;
      if (shouldSkipNode(root)) continue;
      added += collectVocabRanges(root, this.lookupMap, budget - added, buckets);
    }
    if (added === 0) return;
    ensureHighlightStyles(this.style);
    for (const name of BUCKETS) {
      const ranges = buckets[name];
      if (ranges.length === 0) continue;
      const current = this.active[name];
      if (current) {
        for (const range of ranges) current.add(range);
      } else {
        const highlight = new HighlightCtor(...ranges) as HighlightLike;
        reg.set(name, highlight);
        this.active[name] = highlight;
      }
    }
    this.lastHitCount += added;
  }

  private schedule(delay: number, full = false): void {
    if (full) this.needsFullScan = true;
    if (this.debounceTimer !== null) return;
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      this.scanPending();
    }, delay);
  }

  private syncObserver(): void {
    if (this.enabled && this.lookupMap.size > 0) this.observe();
    else this.disconnect();
  }

  private observe(): void {
    if (this.mutationObserver || !document.body) return;
    this.mutationObserver = new MutationObserver((records) => {
      if (!this.enabled) return;
      for (const record of records) {
        if (this.needsFullScan) break;
        for (const node of record.addedNodes) {
          if (this.pendingRoots.size >= MAX_PENDING_ROOTS) {
            this.needsFullScan = true;
            this.pendingRoots.clear();
            break;
          }
          this.pendingRoots.add(node);
        }
      }
      if (this.needsFullScan || this.pendingRoots.size > 0) this.schedule(300);
    });
    this.mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  private disconnect(): void {
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
    this.pendingRoots.clear();
    this.needsFullScan = false;
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }
}
/**
 * Extracts 2-word and 3-word surrounding phrase candidates around `targetWord`
 * to detect phrasal verbs / idioms such as "break down", "come up with", "in light of".
 */
export function extractPhraseCandidates(sentence: string, targetWord: string): string[] {
  const cleanWord = (targetWord ?? "").trim().toLowerCase();
  if (!cleanWord || cleanWord.includes(" ")) return [];
  const words = (sentence ?? "")
    .split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z'-]+|[^A-Za-z'-]+$/g, "").toLowerCase())
    .filter(Boolean);
  const idx = words.findIndex((w) => w === cleanWord);
  if (idx < 0) return [];
  const out: string[] = [];
  const push = (s: string) => {
    if (s.includes(" ") && !out.includes(s)) out.push(s);
  };
  if (idx + 2 < words.length) push(`${words[idx]} ${words[idx + 1]} ${words[idx + 2]}`);
  if (idx + 1 < words.length) push(`${words[idx]} ${words[idx + 1]}`);
  if (idx >= 1 && idx + 1 < words.length) push(`${words[idx - 1]} ${words[idx]} ${words[idx + 1]}`);
  if (idx >= 1) push(`${words[idx - 1]} ${words[idx]}`);
  if (idx >= 2) push(`${words[idx - 2]} ${words[idx - 1]} ${words[idx]}`);
  return out.slice(0, 6);
}

export function wordAtPoint(
  x: number,
  y: number,
): { word: string; sentence: string; prefix: string; suffix: string; rect: DOMRect } | null {
  let textNode: Node | null = null;
  let offset = 0;

  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof doc.caretRangeFromPoint === "function") {
    const r = doc.caretRangeFromPoint(x, y);
    if (r) {
      textNode = r.startContainer;
      offset = r.startOffset;
    }
  } else if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos) {
      textNode = pos.offsetNode;
      offset = pos.offset;
    }
  }

  if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return null;
  if (shouldSkipNode(textNode)) return null;
  const text = textNode.nodeValue ?? "";
  if (!text) return null;

  let start = offset;
  let end = offset;
  const isWordChar = (c: string) => /[A-Za-z'’-]/.test(c);
  while (start > 0 && isWordChar(text[start - 1])) start -= 1;
  while (end < text.length && isWordChar(text[end])) end += 1;
  const raw = text.slice(start, end).replace(/^['’-]+|['’-]+$/g, "");
  if (raw.length < 2 || raw.length > 40 || !/^[A-Za-z]+(?:['’-][A-Za-z]+)*$/.test(raw)) {
    return null;
  }

  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);
  const rect = range.getBoundingClientRect();
  if (
    x < rect.left - 4 ||
    x > rect.right + 4 ||
    y < rect.top - 4 ||
    y > rect.bottom + 4
  ) {
    return null;
  }
  const anchor = readSelectionAnchor(range);
  return anchor ? { word: raw, sentence: anchor.sentence, prefix: anchor.prefix, suffix: anchor.suffix, rect } : null;
}
