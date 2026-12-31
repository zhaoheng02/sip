/**
 * [INPUT]: 原文 DOM、网页空白样式和后台批量翻译回执。
 * [OUTPUT]: 提取显式换行。分批翻译非空行，按原文结构还原段落。
 * [POS]: 整页与 Shift 共用排版逻辑。缓存仍按整段读写。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { sendBgMessage } from "./storage.ts";
import type { GlossaryEntry, TranslateEngine, TranslatePersona } from "./types.ts";

export function extractCleanSourceText(el: Element, preserveBreaks = true): string {
  const tweet = el.matches('[data-testid="tweetText"]');
  const parts: string[] = [];
  function visit(parent: Element) {
    for (const child of parent.childNodes) {
      if (child.nodeType === 3) {
        let text = child.nodeValue ?? "";
        if (preserveBreaks && !tweet && /[\r\n]/.test(text)) {
          const space = parent.ownerDocument.defaultView?.getComputedStyle?.(parent).whiteSpace;
          if (!space || !["pre", "pre-wrap", "pre-line", "break-spaces"].includes(space)) {
            text = text.replace(/[\r\n]+/g, " ");
          }
        }
        parts.push(text);
      } else if (child.nodeType === 1) {
        const element = child as Element;
        if (element.classList.contains("sip-ext-tr") || element.classList.contains("sip-ext-gloss")) continue;
        if (element.tagName === "BR") {
          if (preserveBreaks) parts.push("\n");
        } else visit(element);
      }
    }
  }
  visit(el);
  const raw = parts.join("");
  // 摘录定位沿用 DOM 文字坐标。br 不占文字偏移。
  if (!preserveBreaks) return raw.replace(/\s+/g, " ").trim();
  return raw.replace(/\r\n?/g, "\n").split("\n")
    .map(line => line.replace(/\s+/g, " ").trim())
    .join("\n").trim();
}

interface TranslationReply {
  ok?: boolean;
  errorCode?: string;
  translations?: string[];
  error?: string;
}

interface TranslationOptions {
  target: string;
  engine: TranslateEngine;
  persona: TranslatePersona;
  glossary: GlossaryEntry[];
}

export const PAGE_BATCH_SIZE = 8;

export async function translateParagraphs(
  texts: string[], options: TranslationOptions, isCurrent: () => boolean,
): Promise<TranslationReply> {
  const paragraphs = texts.map(text => text.split("\n"));
  const rows = paragraphs.flatMap(lines => lines.flatMap((text, index) =>
    /\p{L}/u.test(text) ? [{ lines, index, text }] : [],
  ));
  const request = { type: "SIP_TRANSLATE_BATCH", ...options, title: document.title, pageUrl: location.href };
  const incomplete = new Set<string[]>();
  for (let i = 0; i < rows.length; i += PAGE_BATCH_SIZE) {
    if (!isCurrent()) return { ok: false };
    const batch = rows.slice(i, i + PAGE_BATCH_SIZE);
    const res = await sendBgMessage<TranslationReply>({ ...request, texts: batch.map(row => row.text) });
    if (!res.ok) return res;
    // 数量不符时无法判断缺失位置，禁止把下一段的译文写到上一段。
    const translations = res.translations?.length === batch.length ? res.translations : [];
    batch.forEach(({ lines, index }, j) => {
      const value = translations[j]?.trim();
      if (!value) incomplete.add(lines);
      else lines[index] = lines.length === 1 ? value : value.replace(/[\r\n]+/g, " ");
    });
  }
  return { ok: true, translations: paragraphs.map(lines => incomplete.has(lines) ? "" : lines.join("\n")) };
}
