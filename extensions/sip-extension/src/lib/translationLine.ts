/**
 * [INPUT]: 原文段落、定位文字、译文节点、翻译结果和重试动作。
 * [OUTPUT]: 注入保留换行的译文样式。按段展示译文并保留原文定位快照。失败时保留原文且可重试。
 * [POS]: 队列、悬停与缓存共用的段落展示逻辑。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { extractCleanSourceText } from "./translationLayout.ts";

export const TR_CLASS = "sip-ext-tr";
export const ORIG_CLASS = "sip-ext-orig";

const renderedTranslations = new WeakMap<Element, {
  paragraph: HTMLElement;
  original: string;
  translation: string;
}>();

export function readRenderedTranslation(node: Element) {
  const line = renderedTranslations.get(node);
  return line && node.isConnected && node.parentElement === line.paragraph
    && node.textContent === line.translation ? line : undefined;
}

export function revealTranslationOriginal(node: Element): void {
  const line = readRenderedTranslation(node);
  if (line && document.documentElement.dataset.sipDisplayMode === "translation-only") {
    line.paragraph.dataset.sipCompare = "1";
  }
}

export function commitTranslation(
  el: HTMLElement, node: HTMLElement, original: string, translation: string,
  retry: () => void, error = "",
): void {
  if (node.parentElement !== el) return;
  delete node.dataset.sipLoading;
  renderedTranslations.delete(node);
  const value = translation.trim();
  if (!value) {
    node.dataset.sipError = "1";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "重试本段";
    button.title = error || "本段暂时没有译文";
    button.style.cssText = "all:unset;cursor:pointer;font:inherit;color:inherit;text-decoration:underline;text-underline-offset:3px";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (node.isConnected && el.isConnected) retry();
    }, { once: true });
    node.replaceChildren(button);
    return;
  }
  if (value === original.trim()) {
    node.remove();
    return;
  }
  node.textContent = value;
  const anchor = original.includes("\n") ? extractCleanSourceText(el, false) : original;
  renderedTranslations.set(node, { paragraph: el, original: anchor, translation: value });
  el.dataset.sipReady = "1";
  // 不抢走选词。仅译文模式下，点一下即可对照这一段，再点收起。
  node.title = "仅译文时，单击对照原文";
  node.addEventListener("click", (e) => {
    if (document.documentElement.dataset.sipDisplayMode !== "translation-only" ||
        e.defaultPrevented || e.detail > 1 || window.getSelection()?.isCollapsed === false) return;
    if (el.dataset.sipCompare) delete el.dataset.sipCompare;
    else el.dataset.sipCompare = "1";
  });
}

const STYLE_ID = "sip-ext-bilingual-style";

export function ensureBilingualStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    .${TR_CLASS} {
      display: block;
      margin-top: 6px;
      margin-bottom: 2px;
      font-size: 0.94em;
      line-height: 1.65;
      white-space: pre-line;
      letter-spacing: 0.01em;
      font-family: "Noto Sans SC", -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
      color: inherit;
      opacity: 0.88;
      transition: opacity 0.16s ease, filter 0.16s ease, background-color 0.16s ease;
    }
    .${TR_CLASS} > .sip-paragraph-note {
      all: unset; display: inline-flex; align-items: center; vertical-align: 1px; margin-inline-start: .65em;
      padding: .12em .55em; border-radius: 6px; color: inherit; background: #8c807722;
      font: 500 12px/1.55 -apple-system, "PingFang SC", sans-serif; cursor: pointer; user-select: none;
    }
    .${TR_CLASS} > .sip-paragraph-note::before { content: "记笔记"; }
    .${TR_CLASS} > .sip-paragraph-note:hover { background: #e96f1a24; }
    .${TR_CLASS} > .sip-paragraph-note:focus-visible { outline: 1px solid currentColor; outline-offset: 2px; }
    .${TR_CLASS}[data-sip-style="subtle"] { opacity: 0.78; }
    .${TR_CLASS}[data-sip-style="tint"] {
      background: rgba(233, 111, 26, 0.075);
      border-radius: 8px;
      padding: 6px 10px;
      opacity: 0.94;
    }
    @media (prefers-color-scheme: dark) {
      .${TR_CLASS}[data-sip-style="tint"] { background: rgba(233, 111, 26, 0.14); }
    }
    .${TR_CLASS}[data-sip-style="underline"] {
      text-decoration: underline;
      text-decoration-style: dotted;
      text-decoration-color: rgba(233, 111, 26, 0.45);
      text-underline-offset: 4px;
      opacity: 0.9;
    }
    .${TR_CLASS}[data-sip-style="blur"] {
      filter: blur(5px);
      opacity: 0.72;
      cursor: pointer;
    }
    .${TR_CLASS}[data-sip-style="blur"]:hover { filter: none; opacity: 0.96; }
    .${TR_CLASS}[data-sip-loading="1"] { opacity: 0.5; font-size: 0.82em; }
    .${TR_CLASS}[data-sip-error="1"] { filter: none; color: inherit; opacity: 0.88; font-size: 0.82em; }
    html[data-sip-display-mode="translation-only"] [data-sip-ready="1"]:not([data-sip-compare]) > .${ORIG_CLASS} {
      display: none !important;
    }
    html[data-sip-display-mode="translation-only"] [data-sip-translated="1"] > .${TR_CLASS} {
      margin-top: 0;
      font-size: 1em;
      opacity: 0.96;
    }
  `;
  (document.head ?? document.documentElement).appendChild(style);
}
