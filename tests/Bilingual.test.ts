/**
 * [INPUT]: nsh/test、Bilingual.tsx、文章分段和分批翻译函数。
 * [OUTPUT]: 校验播放条语种菜单、窄栏布局、暂停换段与三种视图的朗读语种、剪藏相邻图片、长文、漏译重试、预取缓存与切换后迟到的请求。
 * [POS]: 纯函数与阅读窗口均使用合成段落，禁止联网翻译。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import { TextView } from "nsh/base";
import { buildUnifiedBilingualDocument } from "../src/components/BilingualArticleBody";
import {
  extractTranslatableBlocks,
  isNonChineseText,
  isPredominantlyForeignArticle,
  stripMarkdownToPlain,
  translateArticleBatches,
} from "../src/utils/bilingual";

function paragraphs(count: number) {
  return Array.from({ length: count }, (_, i) => `An English paragraph number ${i + 1}.`);
}

test("long articles keep all eligible blocks and respect the native request limit", async () => {
  for (const size of [0, 1, 47, 48, 49, 68, 96, 97]) {
    const texts = paragraphs(size);
    const html = texts.map((text) => `<p>${text}</p>`).join("");
    const { translatableTexts } = extractTranslatableBlocks(html);
    expect(translatableTexts).toEqual(texts);
    const sizes: number[] = [];
    const output: Record<string, string> = {};
    const count = await translateArticleBatches(
      translatableTexts,
      async (batch) => {
        sizes.push(batch.length);
        return { translations: batch.map((text) => "译文 " + text) };
      },
      () => true,
      (map) => Object.assign(output, map),
    );
    expect(count).toBe(size);
    expect(sizes.length).toBe(Math.ceil(size / 10));
    expect(sizes.every((n) => n <= 10)).toBe(true);
    expect(texts.every((text) => output[text] === "译文 " + text)).toBe(true);
  }
});

test("a missing translation never shifts the next batch", async () => {
  const texts = paragraphs(49);
  const output: Record<string, string> = {};
  const count = await translateArticleBatches(
    texts,
    async (batch) => ({ translations: batch.map((text) => text === texts[47] ? null : "译文 " + text) }),
    () => true,
    (map) => Object.assign(output, map),
  );
  expect(count).toBe(48);
  expect(texts[47] in output).toBe(false);
  expect(output[texts[48]]).toBe("译文 " + texts[48]);
});

test("switching articles discards the in-flight result and stops later requests", async () => {
  let current = true;
  let calls = 0;
  const count = await translateArticleBatches(
    paragraphs(97),
    async (batch) => {
      calls++;
      current = false;
      return { translations: batch.map(() => "旧译文") };
    },
    () => current,
    () => { throw new Error("stale result"); },
  );
  expect(calls).toBe(1);
  expect(count).toBe(0);
});

test("首批独占请求，其余批次最多两路并行，失败后不再发起新请求", async () => {
  let running = 0;
  const seen: number[] = [];
  const count = await translateArticleBatches(
    paragraphs(60),
    async (batch) => {
      seen.push(++running);
      await new Promise((done) => setTimeout(done, 5));
      running--;
      return { translations: batch.map((text) => "译文 " + text) };
    },
    () => true,
    () => {},
  );
  expect(count).toBe(60);
  expect(seen[0]).toBe(1);
  expect(Math.max(...seen)).toBe(2);

  let calls = 0;
  let message = "";
  await translateArticleBatches(
    paragraphs(97),
    async () => { calls++; throw new Error("断网"); },
    () => true,
    () => {},
  ).catch((error) => { message = String(error); });
  expect(calls).toBe(1);
  expect(message).toContain("断网");
});

test("阅读器只重试缺段，切文后复用全部批次的译文", async () => {
  using app = await open("./Bilingual.tsx", { locale: "zh-CN" });
  await app.waitFor("id:bilingual-error-retry-btn");
  await app.waitFor("text:有 1 段未获得译文，请重试");
  await app.waitFor("text:请求 long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/7 完毕");
  await app.press("id:bilingual-error-retry-btn");
  await app.waitFor("text:Read chapter 48 about rivers.\n河流篇第 48 章");
  await app.waitFor("text:Read chapter 97 about rivers.\n河流篇第 97 章");
  expect(app.shows("id:bilingual-error-banner")).toBe(false);
  await app.press("id:short");
  await app.waitFor("text:请求 long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/7,long/1,short/1 完毕");
  await app.press("id:long");
  await app.waitFor("text:Read chapter 97 about rivers.\n河流篇第 97 章");
  expect(app.shows("text:请求 long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/7,long/1,short/1 完毕")).toBe(true);
  await app.press("id:bilingual-mode-orig");
  await app.press("id:bilingual-retranslate-btn");
  await app.waitFor("text:请求 long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/7,long/1,short/1,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/7 完毕");
});

test("关闭双语时，迟到的首批译文不能触发下一批", async () => {
  using app = await open("./Bilingual.tsx", { locale: "zh-CN" });
  await app.waitFor("id:bilingual-error-retry-btn");
  await app.press("id:delayed");
  await app.waitFor("text:请求 long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/7,delayed/10 完毕");
  await app.press("id:bilingual-mode-orig");
  await app.press("id:finish");
  await app.wait(30);
  expect(app.shows("id:bilingual-article-body")).toBe(false);
  expect(app.shows("text:请求 long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/7,delayed/10 完毕")).toBe(true);
});

test("skips schemeless URLs and bare domains while keeping mixed prose translatable", () => {
  const bareUrls = [
    "alphaxiv.org/pdf/2612.birch-and-swinnerton-…",
    "github.com/openai/codex",
    "blog.qiaomu.ai",
    "www.example.com/docs",
  ];
  for (const url of bareUrls) {
    expect(isNonChineseText(url)).toBe(false);
    expect(extractTranslatableBlocks(`<p>${url}</p>`).translatableTexts).toEqual([]);
  }
  expect(
    extractTranslatableBlocks(
      `<p><a href="https://alphaxiv.org/pdf/2612">alphaxiv.org/pdf/2612.birch-and-swinnerton-…</a></p>`,
    ).translatableTexts,
  ).toEqual([]);

  const mixed = "Read the paper at alphaxiv.org/pdf/2612.birch-and-swinnerton-… today.";
  expect(isNonChineseText(mixed)).toBe(true);
  expect(extractTranslatableBlocks(`<p>${mixed}</p>`).translatableTexts).toEqual([mixed]);

  const tweetHtml =
    `<p>The rank conjecture of Birch and Swinnerton-Dyer for elliptic curves over Q:</p>` +
    `<p><a href="https://alphaxiv.org/pdf/2612">alphaxiv.org/pdf/2612.birch-and-swinnerton-…</a></p>`;
  expect(extractTranslatableBlocks(tweetHtml).translatableTexts).toEqual([
    "The rank conjecture of Birch and Swinnerton-Dyer for elliptic curves over Q:",
  ]);

  const chineseWithBareUrl = "这篇论文很有意思 alphaxiv.org/pdf/2612.birch-and-swinnerton-…";
  expect(isNonChineseText(chineseWithBareUrl)).toBe(false);
  expect(isPredominantlyForeignArticle(`<p>${chineseWithBareUrl}</p>`)).toBe(false);
});

test("已有部分译文时，剩余段落失败不误报全篇未能获取译文", async () => {
  using app = await open("./Bilingual.tsx", { locale: "zh-CN" });
  await app.waitFor("id:bilingual-error-retry-btn");
  await app.press("id:partial");
  await app.waitFor("text:有 1 段未获得译文，请重试");
  expect(app.shows("text:未能获取双语译文，请检查网络代理或 AI 模型配置")).toBe(false);
  await app.press("id:bilingual-error-retry-btn");
  await app.waitFor("text:有 1 段未获得译文，请重试");
  expect(app.shows("text:未能获取双语译文，请检查网络代理或 AI 模型配置")).toBe(false);
  await app.waitFor("text:请求 long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/10,long/7,partial/1,partial/1 完毕");
});

test("clipped images can share a line with another image or a caption link", () => {
  const url = "https://example.org/" + "a".repeat(180) + "(large).png";
  const image = `![cover](${url})`;
  const caption = `${image}[Read the full article](${url})`;
  const md = [image, image + image, caption].join("\n\n");

  expect(isPredominantlyForeignArticle(md, "", "markdown")).toBe(true);
  const { blocks, translatableTexts } = extractTranslatableBlocks(md, "markdown");
  expect(blocks.map((block) => block.rawHtml)).toEqual([image, image + image, caption]);
  expect(translatableTexts).toEqual(["Read the full article"]);
  for (const prefix of ["![cover]", "[title]"]) {
    const incomplete = `${prefix}(${url}`;
    expect(stripMarkdownToPlain(incomplete)).toBe(incomplete);
  }
});

test("markdown clippings extract paragraphs and bullets cleanly while skipping images, code, and tables", () => {
  const md = [
    "![](assets/clip-demo/img-01.jpg)",
    "",
    "**Why it matters:** This release represents a major shift in frontier AI access.",
    "",
    "*   Some customers said they feared this is the end of open access.",
    "*   OpenAI says [GPT-6.3 Astra](https://example.com/gpt) remains broadly available.",
    "",
    "```ts",
    "const secret = 'do not translate code blocks';",
    "```",
    "",
    "| Model | Access |",
    "| --- | --- |",
    "| Voyager | Gated |",
  ].join("\n");

  expect(isPredominantlyForeignArticle(md, "SCOOP", "markdown")).toBe(true);
  expect(stripMarkdownToPlain("**Why it matters:** Read [docs](https://example.com).")).toBe(
    "Why it matters: Read docs.",
  );

  const { blocks, translatableTexts } = extractTranslatableBlocks(md, "markdown");
  expect(translatableTexts).toEqual([
    "Why it matters: This release represents a major shift in frontier AI access.",
    "Some customers said they feared this is the end of open access.",
    "OpenAI says GPT-6.3 Astra remains broadly available.",
  ]);
  expect(blocks.some((b) => b.kind === "code" && !b.translatable)).toBe(true);
  expect(blocks.some((b) => b.rawHtml.startsWith("![](assets/"))).toBe(true);

  const items = blocks.map((blk) => ({ blk, preparedDoc: TextView.parse(blk.rawHtml) }));
  const zhText = "一些客户表示担心这标志着开放访问的结束。";
  const mergedDoc = buildUnifiedBilingualDocument(items, {
    translations: {
      "Some customers said they feared this is the end of open access.": zhText,
    },
    mode: "bilingual",
    order: "zh-first",
    style: "subtle",
    mutedColor: "#666666",
    accentColor: "#cc5500",
    inkColor: "#111111",
  });
  const listBlock = mergedDoc.blocks.find((b) => b.type === "list");
  expect(listBlock?.type).toBe("list");
  if (listBlock?.type === "list") {
    const firstPara = listBlock.items[0]?.children[0];
    expect(firstPara?.type).toBe("paragraph");
    if (firstPara?.type === "paragraph") {
      expect(JSON.stringify(firstPara.content)).toContain(zhText);
      expect(JSON.stringify(firstPara.content)).toContain("#666666");
    }
  }
});

async function captureBar(app: Awaited<ReturnType<typeof open>>, name: string) {
  try {
    await app.screenshot(".nsh/tts-" + name + ".png");
  } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
}

test("中文与原文跟随标签，双语记住选边，切换后保留同一段", async () => {
  using app = await open("./Bilingual.tsx", { locale:"zh-CN" });
  await app.waitFor("id:bilingual-error-retry-btn");
  expect(app.count("id:speech-side-zh")).toBe(0);
  expect(app.count("id:read-language")).toBe(0);
  await app.press("id:bilingual-mode-zh");
  await app.press("id:article-read-aloud");
  await app.waitFor("text:待播 河流篇第 1 章");
  expect(app.count("id:read-language")).toBe(0);
  await app.press("id:bilingual-mode-orig");
  await app.waitFor("text:待播 Read chapter 1 about rivers.");
  await app.press("id:bilingual-mode-bilingual");
  await app.press("id:read-language");
  await app.waitFor("id:speech-side-zh");
  await app.press("id:speech-side-zh");
  expect(app.count("id:speech-side-zh")).toBe(0);
  await app.waitFor("text:待播 河流篇第 1 章");
  await app.press("id:bilingual-mode-orig");
  await app.waitFor("text:待播 Read chapter 1 about rivers.");
  await app.press("id:bilingual-mode-bilingual");
  await app.waitFor("text:待播 河流篇第 1 章");
})

test("朗读语言紧邻倍速，窄栏不遮挡关闭，暂停时按原段切换", async () => {
  using app = await open("./Bilingual.tsx", { locale: "en", platform: "macos" });
  await app.setViewport(960, 720);
  await app.waitFor("id:bilingual-error-retry-btn");
  await app.press("id:article-read-aloud");
  await app.waitFor("id:read-language");
  await app.press("id:read-toggle");
  await app.press("id:read-next");
  await app.press("id:read-next");
  await app.waitFor("text:待播 Read chapter 2 about rivers.");
  await app.press("id:read-rate");
  await app.press("id:read-rate-1.25");
  for (const width of [960, 580, 579, 396]) {
    await app.setViewport(width, 720);
    await app.waitUntil(() => app.layout("id:read-stop")!.x < width);
    const stopBox = app.layout("id:read-stop")!;
    expect(stopBox.clipped || stopBox.hidden).toBe(false);
    expect(stopBox.x + stopBox.width).toBeLessThanOrEqual(width);
    let right = 0;
    const rate = app.layout("id:read-rate")!;
    for (const id of ["rate", "language", "prev", "toggle", "next", "desktop-subs", "voice", "follow", "more"]) {
      const box = app.layout("id:read-" + id)!;
      expect(box.clipped || box.hidden).toBe(false);
      expect(box.x).toBeGreaterThanOrEqual(right);
      expect(Math.abs(box.y + box.height / 2 - rate.y - rate.height / 2)).toBeLessThan(6);
      right = box.x + box.width;
    }
    expect(right).toBeLessThanOrEqual(width);
  }
  await app.press("id:read-language");
  await app.press("id:speech-side-zh");
  await app.waitFor("text:待播 河流篇第 2 章");
  await app.waitFor("text:朗读状态 paused");
  await app.press("id:finish-reading");
  await app.waitFor("text:朗读状态 ended");
  await app.press("id:read-language");
  await app.press("id:speech-side-orig");
  await app.waitFor("text:待播 A walk along the river");
  await app.waitFor("text:朗读状态 paused");
  await app.press("id:read-stop");
  expect(app.count("id:read-language")).toBe(0);
  expect(app.count("id:speech-side-orig")).toBe(0);
});

test("双语朗读菜单只切换声音内容，关闭后还原正文空间", async () => {
  using app = await open("./Bilingual.tsx", { locale: "zh-CN", width: 920, height: 440 });
  await app.waitFor("id:preview");
  await app.press("id:preview");
  await app.waitFor("id:bilingual-article-body");
  const top = app.layout("id:article-scroll")!.y;
  await app.press("id:article-read-aloud");
  await app.waitFor("id:read-language");
  await app.press("id:read-toggle");
  await app.press("id:read-next");
  await app.press("id:read-language");
  await app.press("id:speech-side-zh");
  await app.waitFor("text:日出前，河面很平静。");
  const readingTop = app.layout("id:article-scroll")!.y;
  expect(readingTop).toBe(top);
  const trigger = app.layout("id:read-language")!;
  expect(trigger.height).toBe(app.layout("id:read-rate")!.height);
  await captureBar(app, "bar");
  await app.press("id:read-language");
  await app.waitFor("id:speech-side-orig");
  const menu = app.layout("id:popup-content")!;
  expect(menu.y + menu.height).toBeLessThanOrEqual(trigger.y);
  expect(menu.x + menu.width).toBe(trigger.x + trigger.width);
  expect(app.layout("id:article-scroll")!.y).toBe(readingTop);
  await captureBar(app, "menu");
  await app.press("id:speech-side-zh");
  await app.setViewport(396, 540);
  await app.waitFor("id:read-stop");
  await captureBar(app, "narrow");
  await app.setViewport(920, 440);
  await app.press("id:read-stop");
  await app.waitUntil(() => app.layout("id:article-scroll")!.y === top);
  expect(app.shows("id:bilingual-article-body")).toBe(true);
  expect(app.count("id:read-language")).toBe(0);
});

test("切换文章保持原朗读悬浮播放，只有点击新文章朗读才替换", async () => {
  using app = await open("./Bilingual.tsx", { locale: "zh-CN" });
  await app.waitFor("id:bilingual-error-retry-btn");
  await app.press("id:article-read-aloud");
  await app.waitFor("id:read-mini-player");
  await app.press("id:read-next");
  await app.waitFor("text:待播 Read chapter 1 about rivers.");

  // 切换到短文，原长文朗读必须继续保持
  await app.press("id:short");
  await app.waitFor("id:read-mini-player");
  await app.waitFor("text:待播 Read chapter 1 about rivers.");

  // 在短文主动点击朗读，才会替换成短文
  await app.press("id:article-read-aloud");
  await app.waitFor("text:待播 A walk along the river");
  await app.press("id:read-stop");
  await app.waitUntil(() => !app.shows("id:read-mini-player"));
});

test("AI 改写朗读在 TextView 中真实渲染当前句背景高亮，并可从悬浮条开关", async () => {
  using app = await open("./Bilingual.tsx", { locale: "zh-CN" });
  await app.waitFor("id:rewrite");
  await app.press("id:rewrite");
  const fullParagraph = "Product Hunt 上出现了一个叫 Step 5 Preview 的条目，点进去看，页面给的介绍却是阶跃星辰 2023 年成立时的公司简介，连 Step-1 和 Step-1V 都还在当主角。";
  const spokenChunk = "Product Hunt 上出现了一个叫 Step 5 Preview 的条目，点进去看，页面给的介绍却是阶跃星辰 2023 年成立时的公司简介，连 Step-1 和 Step-1V 都还在当";
  const fullSelector = `id:article-body-textview >> text:${fullParagraph}`;
  const chunkSelector = `id:article-body-textview >> text:${spokenChunk}`;
  await app.waitFor(fullSelector);
  expect(app.spanStyle(fullSelector).underline).toBe(false);

  await app.press("id:article-read-aloud");
  await app.waitFor("id:read-mini-player");
  await app.press("id:read-next");
  await app.waitFor(`text:待播 ${spokenChunk}`);
  await app.waitUntil(() => app.spanStyle(chunkSelector).underline);

  // 通过悬浮条更多菜单关闭高亮，正文下划线立刻消失
  await app.press("id:read-more");
  await app.waitFor("id:read-speech-highlight");
  await app.press("id:read-speech-highlight");
  await app.waitUntil(() => !app.spanStyle(fullSelector).underline);

  // 再从悬浮条更多菜单重新开启高亮，下划线立刻恢复
  await app.press("id:read-more");
  await app.waitFor("id:read-speech-highlight");
  await app.press("id:read-speech-highlight");
  await app.waitUntil(() => app.spanStyle(chunkSelector).underline);

  await app.press("id:read-stop");
  await app.waitUntil(() => !app.shows("id:read-mini-player"));
});

test("默认读中文时：翻译中点击朗读自动等译文开读，无译文时双语临时改读原文不改偏好", async () => {
  using app = await open("./Bilingual.tsx", { locale: "zh-CN", platform: "macos" });
  await app.waitFor("id:prefer-zh");
  await app.press("id:prefer-zh");
  await app.waitFor("text:偏好 zh");

  // 翻译进行中点朗读：按钮进入等译文态，不弹出悬浮条；译文就绪后自动开读中文
  await app.press("id:delayed");
  await app.waitFor("text:请求 delayed/10 完毕");
  await app.press("id:article-read-aloud");
  await app.waitFor("text:等译文…");
  expect(app.shows("id:read-mini-player")).toBe(false);

  await app.press("id:finish");
  await app.waitFor("id:read-mini-player");
  await app.waitFor("text:待播 河流篇第 1 章");
  await app.press("id:read-next");
  await app.waitFor("text:待播 河流篇第 2 章");
  await app.press("id:read-stop");
  await app.waitUntil(() => !app.shows("id:read-mini-player"));

  // 无译文（翻译失败）：双语下直接临时改读原文，且不覆盖全局「读中文」偏好
  await app.press("id:no-zh");
  await app.waitFor("id:bilingual-error-retry-btn");
  await app.press("id:article-read-aloud");
  await app.waitFor("id:read-mini-player");
  await app.press("id:read-next");
  await app.waitFor("text:待播 Calm software respects the reader.");
  expect(app.shows("text:偏好 zh")).toBe(true);
  await app.press("id:read-stop");
  await app.waitUntil(() => !app.shows("id:read-mini-player"));
});
