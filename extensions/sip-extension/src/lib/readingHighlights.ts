/**
 * [INPUT]: 正文提取时经过的文本节点或用户选区、按顺序播放的短句。
 * [OUTPUT]: 临时标出当前句和引擎报告的当前词。可跟随朗读滚动，不改写网页或保存笔记。
 * [POS]: 页面播放器与划词卡共用。按原始位置映射，避免把重复的句子定位到第一处。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
const sentence = "sip-reading-sentence";
const word = "sip-reading-word";
const compact = (text: string) => text.replace(/\s/g, "");

// 同一页只允许一处 Sip 朗读，避免两个播放器共用浏览器队列时互相取消。
let activeStop: (() => void) | undefined;
export function claimReading(stop: () => void) {
  if (activeStop !== stop) activeStop?.();
  activeStop = stop;
  return () => { if (activeStop === stop) activeStop = undefined; };
}

export function selectedNodes(range: Range): Text[] {
  const root = range.commonAncestorContainer;
  if (root instanceof Text) return [root];
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT;
      return node instanceof Text ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  return nodes;
}

export function readingHighlights(lines: string[], nodes: Text[], selection?: Range) {
  if (!globalThis.CSS?.highlights || typeof Highlight === "undefined" || !nodes.length) return;
  // 分句会合并空白，浏览器选区也可能补换行。仅用非空白字符计数，保留原节点的 UTF-16 偏移。
  const parts: { node: Text; start: number; end: number; offset: number }[] = [];
  let length = 0;
  for (const node of nodes) {
    const from = node === selection?.startContainer ? selection.startOffset : 0;
    const to = node === selection?.endContainer ? selection.endOffset : node.length;
    for (const match of node.data.slice(from, to).matchAll(/\S+/g)) {
      const start = from + match.index;
      parts.push({ node, start, end: start + match[0].length, offset: length });
      length += match[0].length;
    }
  }
  let total = 0;
  const offsets = lines.map(line => {
    const start = total;
    total += compact(line).length;
    return start;
  });
  if (total !== length) return;
  const style = document.createElement("style");
  style.textContent = `
    ::highlight(${sentence}) { background-color: rgba(255, 186, 53, .38); }
    ::highlight(${word}) { background-color: #ffb34a; color: #28190a; text-decoration: underline; }
  `;
  let current = -1;
  function mark(name: string, text: string, start: number) {
    CSS.highlights.delete(name);
    const end = start + compact(text).length;
    let low = 0, high = parts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (parts[mid].offset <= start) low = mid + 1;
      else high = mid;
    }
    const ranges: Range[] = [];
    for (let i = Math.max(0, low - 1); i < parts.length && parts[i].offset < end; i++) {
      const part = parts[i];
      if (!part.node.isConnected || part.node.length < part.end) return;
      const last = ranges.at(-1);
      const range = last?.startContainer === part.node ? last : new Range();
      if (range !== last) {
        range.setStart(part.node, part.start + Math.max(0, start - part.offset));
        ranges.push(range);
      }
      range.setEnd(part.node, Math.min(part.end, part.start + end - part.offset));
    }
    if (!ranges.length || compact(ranges.join("")) !== compact(text)) return;
    if (!style.isConnected) (document.head ?? document.documentElement).append(style);
    const highlight = new Highlight(...ranges);
    highlight.priority = name === word ? 2 : 1;
    CSS.highlights.set(name, highlight);
    return ranges[0];
  }
  return {
    show(index: number, follow = false) {
      current = index;
      CSS.highlights.delete(word);
      const first = mark(sentence, lines[index], offsets[index]);
      if (!follow || !first) return;
      const rect = first.getBoundingClientRect();
      if (rect.height && (rect.top < 0 || rect.bottom > innerHeight * 0.85)) {
        const parent = first.startContainer.parentElement;
        if (parent && parent.getBoundingClientRect().height <= innerHeight) {
          parent.scrollIntoView({ block: "center", inline: "nearest" });
        } else {
          window.scrollBy({ top: rect.top - innerHeight / 2, behavior: "instant" });
        }
      }
    },
    boundary(index: number, size: number) {
      const line = lines[current];
      if (!line || !Number.isInteger(index) || !Number.isInteger(size) || index < 0 || size <= 0 || index + size > line.length) return;
      mark(word, line.slice(index, index + size), offsets[current] + compact(line.slice(0, index)).length);
    },
    clear() {
      current = -1;
      if (!style.isConnected) return;
      CSS.highlights.delete(sentence);
      CSS.highlights.delete(word);
      style.remove();
    },
  };
}
