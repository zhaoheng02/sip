/**
 * [INPUT]: 页面钩子收集的帖子浏览量、帖子操作栏的无障碍标签。
 * [OUTPUT]: 在 X 原生未显示浏览量的帖子操作栏补上浏览量，悬停显示精确数字。
 * [POS]: X 增强功能之一。默认开启，设置页可关闭。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { ARTICLE, actionBar, formatCount, ownNodes, viewsFromLabel } from "./dom.ts";

const STYLE_ID = "sip-xv-style";
const VIEW_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z"/></svg>';

const CSS = `
.sip-xv{display:flex;align-items:center;align-self:center;flex:0 0 auto;margin:0 14px;position:relative}
.sip-xv.cell{flex:1 1 0%;margin:0;justify-content:flex-start}
.sip-xv-btn{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:4px;height:34px;padding:0 8px;margin:-8px;border-radius:999px;white-space:nowrap;cursor:default;
  font:13px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums;color:rgb(113,118,123);
  transition:color .15s ease,background-color .15s ease}
.sip-xv-btn svg{width:18.75px;height:18.75px;flex:none}
.sip-xv-tip{position:absolute;left:50%;bottom:calc(100% + 6px);transform:translateX(-50%);padding:4px 8px;border-radius:6px;background:rgba(15,20,25,.92);color:#fff;
  font:12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;white-space:nowrap;pointer-events:none;opacity:0;transition:opacity .12s ease;z-index:10}
@media (hover:hover) and (pointer:fine){.sip-xv-btn:hover{color:rgb(29,155,240);background:rgba(29,155,240,.1)}.sip-xv-btn:hover+.sip-xv-tip{opacity:1;transition-delay:.25s}}
`;

function readId(article: Element): string | null {
  let fallback: string | null = null;
  for (const a of ownNodes<HTMLAnchorElement>(article, 'a[href*="/status/"]')) {
    const m = (a.getAttribute("href") ?? "").match(/^\/[^/]+\/status\/(\d+)$/i);
    if (!m) continue;
    if (a.querySelector("time")) return m[1];
    fallback ??= m[1];
  }
  return fallback ?? location.pathname.match(/^\/[^/]+\/status\/(\d+)/i)?.[1] ?? null;
}

export class XViewCounts {
  private enabled = false;
  private probed = new Set<string>();
  private zh = /^zh/i.test(navigator.language || "");
  private views: Map<string, number>;
  private requestProbe: () => void;

  constructor(views: Map<string, number>, requestProbe: () => void) {
    this.views = views;
    this.requestProbe = requestProbe;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (on && !document.getElementById(STYLE_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = CSS;
      (document.head ?? document.documentElement).append(style);
    }
    if (!on) document.querySelectorAll(".sip-xv").forEach((n) => n.remove());
  }

  scan(): void {
    if (!this.enabled) return;
    let needProbe = false;
    type WriteOp =
      | { kind: "remove"; node: HTMLElement }
      | { kind: "paint"; bar: HTMLElement; existing: HTMLElement | null; before: Element | null; id: string; count: number; cell: boolean };
    const writes: WriteOp[] = [];
    // 先批量读 DOM 与布局，再统一写回，避免循环内读写交替引发强制回流。
    document.querySelectorAll(ARTICLE).forEach((article) => {
      const bar = actionBar(article);
      if (!bar) return;
      const existing = bar.querySelector<HTMLElement>(":scope > .sip-xv");
      const id = readId(article);
      if (!id) {
        if (existing) writes.push({ kind: "remove", node: existing });
        return;
      }
      const native = bar.querySelector<HTMLElement>('a[href*="/analytics"]');
      let count = this.views.get(id);
      if (count == null) {
        const fromLabel = viewsFromLabel(bar);
        if (fromLabel != null) {
          count = fromLabel;
          this.views.set(id, fromLabel);
        }
      }
      // 已画好且浏览量未变、无原生浏览量节点时直接跳过，不触碰任何布局属性。
      if (existing && !native && count != null && existing.dataset.v === `${id}:${count}`) return;
      if (native && native.offsetWidth > 0 && native.offsetHeight > 0) {
        if (existing) writes.push({ kind: "remove", node: existing });
        return;
      }
      if (count == null) {
        if (existing) writes.push({ kind: "remove", node: existing });
        if (!this.probed.has(id)) {
          this.probed.add(id);
          needProbe = true;
        }
        return;
      }
      let before = bar.querySelector('[data-testid="bookmark"],[data-testid="removeBookmark"]');
      while (before && before.parentElement !== bar) before = before.parentElement;
      const cell = existing
        ? existing.classList.contains("cell")
        : Boolean(before) && parseFloat(getComputedStyle(before as Element).flexGrow) > 0;
      writes.push({ kind: "paint", bar, existing, before, id, count, cell });
    });
    for (const op of writes) {
      if (op.kind === "remove") {
        op.node.remove();
      } else {
        const wrap = op.existing ?? this.widget();
        this.update(wrap, op.id, op.count);
        wrap.classList.toggle("cell", op.cell);
        if (!op.existing || (op.before && wrap.nextElementSibling !== op.before)) {
          op.bar.insertBefore(wrap, op.before ?? null);
        }
      }
    }
    if (needProbe) this.requestProbe();
  }

  private widget(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "sip-xv";
    const btn = document.createElement("span");
    btn.className = "sip-xv-btn";
    btn.setAttribute("role", "img");
    btn.innerHTML = `${VIEW_ICON}<span></span>`;
    // 浏览量只展示，不触发 X 打开帖子。
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    const tip = document.createElement("span");
    tip.className = "sip-xv-tip";
    tip.setAttribute("aria-hidden", "true");
    wrap.append(btn, tip);
    return wrap;
  }

  private update(wrap: HTMLElement, id: string, count: number): void {
    const key = `${id}:${count}`;
    if (wrap.dataset.v === key) return;
    wrap.dataset.v = key;
    const btn = wrap.firstElementChild as HTMLElement;
    (btn.lastElementChild as HTMLElement).textContent = formatCount(count, this.zh);
    const full = this.zh ? `${count.toLocaleString()} 次浏览` : `${count.toLocaleString()} views`;
    btn.setAttribute("aria-label", full);
    (wrap.lastElementChild as HTMLElement).textContent = full;
  }
}
