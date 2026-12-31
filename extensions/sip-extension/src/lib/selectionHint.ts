/**
 * [INPUT]: cardControls 提供共享焦点和明暗色值。调用方传入选区位置、可用操作和开启操作条的回调。
 * [OUTPUT]: 首次选中外文时在选区旁显示一次轻提示，说明 Shift 和双击的用法，可一键开启划词操作条。
 * [POS]: 划词操作条默认关闭时的入口说明。不抢焦点，Esc、点外部、滚动或超时即收起。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { CARD_CONTROLS_CSS } from "./cardControls.ts";

const HOST_ID = "sip-ext-selection-hint-host";
const AUTO_HIDE_MS = 12_000;

export interface SelectionHintOptions {
  rect: DOMRect;
  shift: boolean;
  doubleClick: boolean;
  onEnableToolbar: () => void;
}

export function isForeignSelection(text: string, targetLang: "zh-CN" | "en"): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 4000) return false;
  const latin = clean.match(/\p{Script=Latin}/gu)?.length ?? 0;
  const han = clean.match(/\p{Script=Han}/gu)?.length ?? 0;
  if (targetLang === "en") return han >= 2 && han > latin;
  return latin >= 4 && latin > han * 2;
}

const CSS = `${CARD_CONTROLS_CSS}
  :host { all: initial; }
  * { box-sizing: border-box; font-family: "Noto Sans SC", -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; }
  .tip {
    position: fixed; z-index: 2147483646; width: 268px; padding: 12px 14px 11px;
    background: var(--paper); color: #2d2621; border: 1px solid var(--line); border-radius: 12px;
    box-shadow: 0 10px 28px rgba(40, 28, 18, 0.16), 0 1px 3px rgba(40, 28, 18, 0.08);
    font-size: 13px; line-height: 1.5; animation: rise .16s ease-out both;
  }
  @media (prefers-color-scheme: dark) { .tip { color: #f1ebe4; box-shadow: 0 10px 28px rgba(0,0,0,.42); } }
  @media (prefers-reduced-motion: reduce) { .tip { animation: none; } }
  @keyframes rise { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
  .title { font-weight: 600; margin: 0 0 6px; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  li { display: flex; gap: 8px; align-items: baseline; }
  kbd {
    flex: none; min-width: 74px; padding: 0 6px; border-radius: 5px; border: 1px solid var(--line);
    background: var(--field-bg); font: inherit; font-size: 12px; color: var(--subtle); text-align: center;
  }
  .foot { display: flex; justify-content: flex-end; gap: 6px; margin-top: 10px; }
  button {
    font: inherit; font-size: 12.5px; padding: 4px 10px; border-radius: 7px; border: 0; cursor: pointer;
    background: transparent; color: var(--subtle);
  }
  button:hover { background: var(--field-bg); }
  button.primary { color: var(--action); font-weight: 600; }
  button.primary:hover { background: var(--picked); }
`;

let teardown: (() => void) | null = null;

export function hideSelectionHint(): void {
  teardown?.();
}

export function showSelectionHint(opts: SelectionHintOptions): void {
  hideSelectionHint();
  const host = document.createElement("div");
  host.id = HOST_ID;
  host.className = "sip-ext-root";
  const shadow = host.attachShadow({ mode: "open" });
  const rows = [
    opts.shift ? ["轻按 Shift", "翻译选中内容"] : null,
    opts.shift ? ["按住 Shift", "翻译鼠标所在段落"] : null,
    opts.doubleClick ? ["双击单词", "查词"] : null,
  ].filter((row): row is string[] => row !== null);
  shadow.innerHTML = `<style>${CSS}</style>
    <div class="tip" role="status" aria-live="polite">
      <p class="title">选中外文后可以这样翻译</p>
      <ul>${rows.map(([key, desc]) => `<li><kbd>${key}</kbd><span>${desc}</span></li>`).join("")}</ul>
      <div class="foot">
        <button type="button" data-act="enable" class="primary">开启划词操作条</button>
        <button type="button" data-act="close">知道了</button>
      </div>
    </div>`;
  const tip = shadow.querySelector<HTMLDivElement>(".tip")!;
  (document.body ?? document.documentElement).appendChild(host);

  const { rect } = opts;
  const width = tip.offsetWidth;
  const height = tip.offsetHeight;
  const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
  const below = rect.bottom + 10;
  const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, rect.top - height - 10);
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;

  let timer = window.setTimeout(() => hideSelectionHint(), AUTO_HIDE_MS);
  const onPointerDown = (ev: MouseEvent) => {
    if (!ev.composedPath().includes(host)) hideSelectionHint();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") hideSelectionHint();
  };
  const onScroll = () => hideSelectionHint();
  tip.addEventListener("mouseenter", () => window.clearTimeout(timer));
  tip.addEventListener("mouseleave", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => hideSelectionHint(), AUTO_HIDE_MS / 2);
  });
  // 按钮不抢焦点，避免挡住随后对选区按 Shift。
  tip.addEventListener("mousedown", (ev) => ev.preventDefault());
  shadow.querySelector("[data-act='enable']")?.addEventListener("click", () => {
    hideSelectionHint();
    opts.onEnableToolbar();
  });
  shadow.querySelector("[data-act='close']")?.addEventListener("click", () => hideSelectionHint());
  document.addEventListener("mousedown", onPointerDown, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("scroll", onScroll, { passive: true, capture: true });

  teardown = () => {
    teardown = null;
    window.clearTimeout(timer);
    document.removeEventListener("mousedown", onPointerDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", onScroll, true);
    host.remove();
  };
}
