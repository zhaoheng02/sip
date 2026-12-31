/**
 * [INPUT]: 合成网页、双语控制器和模拟的后台消息。
 * [OUTPUT]: 核对换行、空行、整段快照、缺译重试与缓存。
 * [POS]: 同一份网页覆盖 Shift 单段和整页翻译。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import {
  BilingualPageController, extractCleanSourceText, fastTextHash,
} from "../src/lib/bilingualPage.ts";
import { readRenderedTranslation } from "../src/lib/translationLine.ts";

const intro = "feed losing their shit over the idea of machine taking control.";
const byline = "Alan Turing in 1951:";
const quote = "“It seems probable that once machine thinking method had started, it would not take long.”";
const post = [intro, byline, quote].join("\n\n");

test("推文保留空行，普通 HTML 缩进折叠，br 与连续 br 保留", () => {
  const { document } = parseHTML(`<div data-testid="tweetText"><span>${intro}\n\n</span>${byline}\n\n${quote}</div>
    <p>Hello
      <b>there</b><br>
      second<br><br>third<span class="sip-ext-tr">旧译文</span></p>`);
  assert.equal(extractCleanSourceText(document.querySelector("div")!), post);
  assert.equal(extractCleanSourceText(document.querySelector("p")!), "Hello there\nsecond\n\nthird");
  assert.notEqual(fastTextHash(post), fastTextHash(post.replaceAll("\n\n", "\n")));
});

test("Shift 按行翻译，缺一行可重试，整条推文保留一个笔记入口", async () => {
  const { document, window } = parseHTML(`<html><head></head><body><div data-testid="tweetText">${post}</div></body></html>`);
  const el = document.querySelector("div")!;
  const requests: string[][] = [];
  const answers = ["大家一想到机器掌权就慌了。", "艾伦·图灵在 1951 年说：", "“机器一旦开始思考，应该用不了多久。”"];
  const sendMessage = async ({ texts }: { texts: string[] }) => {
    requests.push(texts);
    return { ok: true, translations: requests.length === 1 ? [answers[0], "", answers[2]] : answers };
  };
  Object.assign(globalThis, { document, window, location: { href: "https://example.org/" },
    browser: { runtime: { sendMessage } }, HTMLElement: window.HTMLElement });
  const page = new BilingualPageController();
  page.onParagraphNote = () => {};
  assert.equal(await page.translateSingleElement(el), false);
  assert.deepEqual(requests, [[intro, byline, quote]]);
  el.querySelector<HTMLButtonElement>(".sip-ext-tr button")!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const line = el.querySelector(".sip-ext-tr")!;
  assert.equal(line.textContent, answers.join("\n\n"));
  assert.equal(el.querySelectorAll(".sip-paragraph-note").length, 1);
  assert.equal(readRenderedTranslation(line)?.translation, line.textContent);
  assert.equal(extractCleanSourceText(el), post);
  assert.equal(await page.translateSingleElement(el), false);
  assert.equal(el.textContent, post);
});

test("整页跨批保留短行和分隔符，重复翻译命中整段缓存", async () => {
  const lines = Array.from({ length: 11 }, (_, i) => "line " + i);
  const { document, window } = parseHTML(`<html><head></head><body>
    <p>${lines.join("<br>")}<br>2026<br><br>—</p><p>Another example here.</p>
    </body></html>`);
  const requests: string[][] = [];
  const sendMessage = async ({ texts }: { texts: string[] }) => {
    requests.push(texts);
    return { ok: true, translations: texts.map(text => "译 " + text) };
  };
  class Observer {
    constructor(privateCallback: (entries: object[]) => void) { this.callback = privateCallback; }
    callback: (entries: object[]) => void;
    observe(target: HTMLElement) { this.callback([{ target, isIntersecting: true }]); }
    unobserve() {}
    disconnect() {}
  }
  Object.assign(globalThis, { document, window, location: { href: "https://example.org/" },
    browser: { runtime: { sendMessage } }, HTMLElement: window.HTMLElement,
    IntersectionObserver: Observer, MutationObserver: window.MutationObserver, Node: window.Node, Element: window.Element });
  const page = new BilingualPageController();
  for (let pass = 0; pass < 2; pass++) {
    page.enable();
    for (let i = 0; i < 50 && !document.querySelector("[data-sip-ready]"); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const [first, second] = document.querySelectorAll(".sip-ext-tr");
    assert.equal(first.textContent, lines.map(text => "译 " + text).join("\n") + "\n2026\n\n—");
    assert.equal(second.textContent, "译 Another example here.");
    assert.equal(readRenderedTranslation(first)?.original, lines.join("") + "2026—");
    assert.deepEqual(requests.map(batch => batch.length), [8, 4]);
    page.disable();
  }
});

test("翻译服务少返回一条时不把后续译文挪到前一行", async () => {
  const { document, window } = parseHTML(`<html><head></head><body><p>${intro}<br>${byline}<br>${quote}</p></body></html>`);
  const el = document.querySelector("p")!;
  const sendMessage = async () => ({ ok: true, translations: ["开头", "引语"] });
  Object.assign(globalThis, { document, window, location: { href: "https://example.org/" },
    browser: { runtime: { sendMessage } }, HTMLElement: window.HTMLElement });
  const page = new BilingualPageController();
  page.setOptions({ displayMode: "translation-only" });
  assert.equal(await page.translateSingleElement(el), false);
  assert.equal(el.querySelector(".sip-ext-tr")?.textContent, "重试本段");
  assert.equal(el.querySelector(".sip-ext-orig"), null);
  assert.equal(el.dataset.sipReady, undefined);
});
