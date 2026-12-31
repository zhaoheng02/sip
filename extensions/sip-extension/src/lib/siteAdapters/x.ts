/**
 * [INPUT]: X / Twitter 状态页 URL、帖子容器和标注了原帖地址的页面元数据。
 * [OUTPUT]: 按编号定位主帖。兼容带站点标记和仅有语义标签的正文、图片、视频封面与连续自回复。
 * [POS]: 站点适配器之一，供阅读伴读与原文剪藏共用，不改动原网页 DOM。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { SiteClipAdapter, SiteClipResult, XThreadReply } from "./index.ts";

const X_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
]);

const RESERVED_HANDLES = new Set([
  "i",
  "web",
  "home",
  "explore",
  "search",
  "notifications",
  "messages",
  "settings",
  "compose",
  "intent",
  "tos",
  "privacy",
]);

const MAX_THREAD_REPLIES = 20;
// 编辑框和控件可出现在正文旁、正文内，或本身带有正文的语言属性。
const NON_CONTENT = 'form,button,[role="textbox"],[contenteditable]:not([contenteditable="false"]),' +
  '[hidden],[aria-hidden="true"],.sip-ext-tr,.sip-ext-root';

export function parseXStatusUrl(rawUrl: string): { handle?: string; tweetId: string } | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || !X_HOSTS.has(u.hostname.toLowerCase())) return null;
  const webMatch = u.pathname.match(/^\/i\/web\/status\/(\d+)(?:\/|$)/);
  if (webMatch) return { tweetId: webMatch[1]! };
  const match = u.pathname.match(/^\/([^/]+)\/status\/(\d+)(?:\/|$)/);
  if (!match) return null;
  const seg = match[1]!.toLowerCase();
  return {
    handle: RESERVED_HANDLES.has(seg) ? undefined : seg,
    tweetId: match[2]!,
  };
}

export function cleanXDocumentTitle(rawTitle: string): string {
  return (rawTitle || "")
    .replace(/^\(\d+\+?\)\s*/, "")
    .replace(/\s*\/\s*(?:X|Twitter)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function outsidePost(el: Element, article: HTMLElement): boolean {
  let cur: Element | null = el.parentElement;
  while (cur && cur !== article) {
    if (cur.matches("article,blockquote,aside,nav," + NON_CONTENT)) return true;
    if (cur.matches('[role="link"]:not(a)') && cur.querySelector('[lang][dir],a[href*="/status/"]')) return true;
    if (
      (cur.getAttribute("role") === "link" || cur.getAttribute("tabindex") === "0") &&
      (cur.querySelector('[data-testid="User-Name"]') || cur.querySelector('[data-testid="Tweet-User-Avatar"]'))
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function findQuotedContainer(article: HTMLElement): HTMLElement | null {
  const candidates = Array.from(
    article.querySelectorAll<HTMLElement>('[role="link"], [tabindex="0"]'),
  );
  for (const cand of candidates) {
    if (cand.closest('[data-testid="User-Name"], [data-testid="Tweet-User-Avatar"]')) continue;
    const hasInnerAuthor =
      cand.querySelector('[data-testid="User-Name"]') ||
      cand.querySelector('[data-testid="Tweet-User-Avatar"]');
    if (!hasInnerAuthor) continue;
    // 确保不是外层包裹，只选最靠近内容的引用卡片
    const nested = Array.from(cand.querySelectorAll<HTMLElement>('[role="link"], [tabindex="0"]')).some(
      (c) =>
        c !== cand &&
        (c.querySelector('[data-testid="User-Name"]') || c.querySelector('[data-testid="Tweet-User-Avatar"]')),
    );
    if (!nested) return cand;
  }
  return null;
}

function getTweetArticles(doc: Document): HTMLElement[] {
  const scope = doc.querySelector<HTMLElement>('main, [role="main"]') ?? doc;
  // 同一页可以混排两种帖子。仅保留时间线的顶层容器。
  return Array.from(scope.querySelectorAll<HTMLElement>("article"))
    .filter(el => !el.parentElement?.closest("article") && !el.closest('aside,nav,form,[hidden],[aria-hidden="true"]'));
}

type PostLink = { tweetId: string; handle?: string; url: string; primary: boolean };

function postLink(article: HTMLElement, baseUrl: string): PostLink | undefined {
  let direct: PostLink | undefined;
  for (const a of article.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]')) {
    if (outsidePost(a, article) || a.closest('[data-testid="tweetText"],div[lang][dir],[data-testid="card.wrapper"]')) continue;
    try {
      const u = new URL(a.getAttribute("href")!, baseUrl);
      const parsed = parseXStatusUrl(u.href);
      if (!parsed || !/\/status\/\d+\/?$/.test(u.pathname)) continue;
      const primary = !!a.querySelector("time") || a.getAttribute("aria-current") === "page";
      const link = { ...parsed, url: u.origin + u.pathname, primary };
      if (primary) return link;
      direct ??= link;
    } catch { /* 跳过无效链接。 */ }
  }
  return direct;
}

function locatePost(articles: HTMLElement[], url: string, tweetId: string) {
  // 时间链接或当前页标记比普通链接更可靠。后者也会出现在上文中。
  let fallback: { index: number; link: PostLink } | undefined;
  for (const [index, article] of articles.entries()) {
    const link = postLink(article, url);
    if (link?.tweetId !== tweetId) continue;
    if (link.primary) return { index, link };
    fallback ??= { index, link };
  }
  return fallback;
}

export function findFocalXArticle(doc: Document, url: string): HTMLElement | null {
  const parsed = parseXStatusUrl(url);
  if (!parsed) return null;
  const articles = getTweetArticles(doc);
  const post = locatePost(articles, url, parsed.tweetId);
  return post ? articles[post.index]! : null;
}

// 新版页面的昵称和账号各用一个个人主页链接。只读取与时间链接同一账号的昵称。
function profileAuthor(root: HTMLElement, handle?: string) {
  if (!handle) return { name: "", handle: "" };
  for (const a of root.querySelectorAll("a[href]")) {
    if (a.getAttribute("href")?.toLowerCase() !== "/" + handle || outsidePost(a, root)) continue;
    const name = a.textContent?.trim();
    if (name && !name.startsWith("@") && !a.closest("div[lang][dir]")) return { name, handle };
  }
  return { name: "", handle };
}

function extractTweetAuthor(root: HTMLElement, statusHandle?: string): { name: string; handle: string } {
  const userNameEl = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="User-Name"]'))
    .find(el => !outsidePost(el, root));
  if (!userNameEl) return profileAuthor(root, statusHandle);
  let handle = "";
  let name = "";
  for (const a of Array.from(userNameEl.querySelectorAll("a[href]"))) {
    const href = a.getAttribute("href")?.trim() ?? "";
    const m = href.match(/^(?:https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com)?\/([A-Za-z0-9_]{1,20})\/?$/);
    if (m) {
      const cand = m[1]!;
      if (!RESERVED_HANDLES.has(cand.toLowerCase())) {
        handle = cand;
        break;
      }
    }
  }
  if (!handle) {
    const atMatch = (userNameEl.textContent ?? "").match(/@([A-Za-z0-9_]{1,20})/);
    if (atMatch) handle = atMatch[1]!;
  }
  const walker = (node: Node): void => {
    if (name) return;
    if (node.nodeType === 3) {
      const t = (node.nodeValue ?? "").replace(/\s+/g, " ").trim();
      if (t && !t.startsWith("@") && t !== "·" && t !== "•") {
        name = t;
      }
      return;
    }
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.matches?.("svg, time, [aria-hidden='true']")) return;
      for (const c of Array.from(el.childNodes)) walker(c);
    }
  };
  walker(userNameEl);
  return { name: name.trim(), handle: handle.trim() };
}

function resolveAbsoluteUrl(raw: string, baseUrl: string): string {
  try {
    const u = new URL(raw, baseUrl);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : raw;
  } catch {
    return raw;
  }
}

function upgradeTwitterImageUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.hostname === "pbs.twimg.com" && u.pathname.startsWith("/media/")) {
      const name = (u.searchParams.get("name") || "").toLowerCase();
      if (!name || ["small", "medium", "360x360", "240x240", "120x120", "thumb"].includes(name)) {
        u.searchParams.set("name", "large");
      }
      return u.href;
    }
  } catch { /* ignore */ }
  return raw;
}

function cleanTweetTextElement(src: HTMLElement, baseUrl: string, doc: Document): HTMLElement {
  const clone = src.cloneNode(true) as HTMLElement;
  // 可点开的图片也用 role=button，仅在文字内部丢弃这类控件。
  clone.querySelectorAll('.sip-ext-gloss,script,style,[role="button"],' + NON_CONTENT).forEach(el => el.remove());
  clone.querySelectorAll(".sip-ext-orig").forEach((wrap) => {
    while (wrap.firstChild) wrap.parentNode?.insertBefore(wrap.firstChild, wrap);
    wrap.remove();
  });
  for (const img of Array.from(clone.querySelectorAll("img"))) {
    const s = img.getAttribute("src") ?? "";
    const alt = img.getAttribute("alt") ?? "";
    if (alt && (/twimg\.com\/emoji|twemoji/i.test(s) || !s)) {
      img.replaceWith(doc.createTextNode(alt));
    }
  }
  for (const a of Array.from(clone.querySelectorAll("a[href]"))) {
    const rawHref = a.getAttribute("href")?.trim() ?? "";
    let href = resolveAbsoluteUrl(rawHref, baseUrl);
    const label = (a.textContent ?? "").replace(/\s+/g, " ").trim();
    if (
      /^https?:\/\/t\.co\//i.test(href) &&
      label &&
      !label.includes("…") &&
      !label.includes("...") &&
      /^(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?$/i.test(label)
    ) {
      href = /^https?:\/\//i.test(label) ? label : `https://${label}`;
    }
    a.setAttribute("href", href);
    a.textContent = label || href;
  }
  const p = doc.createElement("p");
  // 保留换行，将多行文本转为 <br>
  const appendInline = (node: Node): void => {
    if (node.nodeType === 3) {
      const val = node.nodeValue ?? "";
      const parts = val.split("\n");
      parts.forEach((part, idx) => {
        if (idx > 0) p.appendChild(doc.createElement("br"));
        if (part) p.appendChild(doc.createTextNode(part));
      });
      return;
    }
    if (node.nodeType === 1) {
      const el = node as HTMLElement;
      const tag = el.tagName.toLowerCase();
      if (tag === "br") {
        p.appendChild(doc.createElement("br"));
        return;
      }
      if (tag === "a") {
        const a = doc.createElement("a");
        a.setAttribute("href", el.getAttribute("href") ?? "");
        a.textContent = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        p.appendChild(a);
        return;
      }
      for (const child of Array.from(el.childNodes)) appendInline(child);
    }
  };
  for (const child of Array.from(clone.childNodes)) appendInline(child);
  return p;
}

function postImage(src: string): boolean {
  return /^https:\/\/pbs\.twimg\.com\/(?:media|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\//i.test(src);
}

function appendPhotos(
  container: HTMLElement, root: HTMLElement, doc: Document, baseUrl: string, fallback?: string,
): void {
  const seen = new Set<string>();
  function append(raw: string, alt = "") {
    const resolved = upgradeTwitterImageUrl(resolveAbsoluteUrl(raw, baseUrl));
    if (!/^https?:\/\//i.test(resolved) || seen.has(resolved)) return;
    seen.add(resolved);
    const p = doc.createElement("p");
    const out = doc.createElement("img");
    out.setAttribute("src", resolved);
    if (alt && alt.toLowerCase() !== "image") out.setAttribute("alt", alt);
    p.appendChild(out);
    container.appendChild(p);
  }
  // 不保存播放器的 blob 地址。正文只有媒体时仍可保留原图或视频封面。
  for (const el of root.querySelectorAll("img,video[poster]")) {
    const raw = (el.getAttribute(el.tagName === "VIDEO" ? "poster" : "src") || el.getAttribute("data-src") || "").trim();
    if (!raw || raw.includes("profile_images") || outsidePost(el, root)) continue;
    if (!postImage(raw) && !(el.tagName === "IMG" && el.closest('[data-testid="tweetPhoto"]'))) continue;
    if (el.closest('[data-testid="card.wrapper"]')) continue;
    append(raw, el.getAttribute("alt")?.trim());
  }
  if (!seen.size && fallback && postImage(fallback)) append(fallback);
}

function extractSpacedText(root: Element): string {
  const chunks: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const t = (node.nodeValue ?? "").replace(/\s+/g, " ").trim();
      if (t) chunks.push(t);
      return;
    }
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.matches?.("svg, script, style, [hidden], [aria-hidden='true']")) return;
      for (const child of Array.from(el.childNodes)) walk(child);
    }
  };
  walk(root);
  return chunks.join(" ").replace(/\s+/g, " ").trim();
}

function appendLinkCard(container: HTMLElement, root: HTMLElement, doc: Document, baseUrl: string): void {
  const cards = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="card.wrapper"]'))
    .filter((c) => !outsidePost(c, root));
  for (const card of cards) {
    const a = card.querySelector<HTMLAnchorElement>("a[href]");
    if (!a) continue;
    const href = resolveAbsoluteUrl(a.getAttribute("href")?.trim() ?? "", baseUrl);
    if (!/^https?:\/\//i.test(href)) continue;
    const label = extractSpacedText(a);
    const imgEl = card.querySelector<HTMLImageElement>("img[src]");
    const imgSrcRaw = imgEl?.getAttribute("src")?.trim() ?? "";
    if (imgSrcRaw && /^https?:\/\//i.test(imgSrcRaw)) {
      const w = Number(imgEl?.getAttribute("width") || 0);
      const h = Number(imgEl?.getAttribute("height") || 0);
      if ((!w || w > 48) && (!h || h > 48)) {
        const ip = doc.createElement("p");
        const im = doc.createElement("img");
        im.setAttribute("src", resolveAbsoluteUrl(imgSrcRaw, baseUrl));
        im.setAttribute("alt", label || "");
        ip.appendChild(im);
        container.appendChild(ip);
      }
    }
    const p = doc.createElement("p");
    const link = doc.createElement("a");
    link.setAttribute("href", href);
    link.textContent = label || href;
    p.appendChild(link);
    container.appendChild(p);
  }
}

// X 在切帖时可短暂保留上一条的元数据。所有已声明的来源必须指向当前编号。
function postMetadata(doc: Document, tweetId: string) {
  const meta = (name: string) =>
    doc.head?.querySelector('meta[property="' + name + '"]')?.getAttribute("content")?.trim();
  const urls = [meta("og:url"), doc.head?.querySelector('link[rel="canonical"]')?.getAttribute("href")]
    .filter((url): url is string => !!url);
  if (!urls.length || !urls.every(url => parseXStatusUrl(url)?.tweetId === tweetId)) return;
  const published = meta("article:published_time");
  return {
    description: meta("og:description"),
    image: meta("og:image"),
    published: published && Number.isFinite(Date.parse(published)) ? published : undefined,
  };
}

function serializeCleanTweetHtml(
  article: HTMLElement, doc: Document, baseUrl: string, meta?: ReturnType<typeof postMetadata>,
): string {
  const container = doc.createElement("div");

  // X Long-form Article 视图
  const readView = Array.from(article.querySelectorAll<HTMLElement>(
    '[data-testid="twitterArticleReadView"], [data-testid="longformRichTextComponent"]',
  )).find(el => !outsidePost(el, article));
  if (readView) {
    const clone = readView.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(".sip-ext-tr, .sip-ext-root, .sip-ext-gloss, script, style, button, [hidden], [aria-hidden='true']").forEach((el) => el.remove());
    clone.querySelectorAll(".sip-ext-orig").forEach((wrap) => {
      while (wrap.firstChild) wrap.parentNode?.insertBefore(wrap.firstChild, wrap);
      wrap.remove();
    });
    for (const a of Array.from(clone.querySelectorAll("a[href]"))) {
      const href = resolveAbsoluteUrl(a.getAttribute("href")?.trim() ?? "", baseUrl);
      a.setAttribute("href", href);
      const label = (a.textContent ?? "").replace(/\s+/g, " ").trim();
      if (label && !a.querySelector("img")) a.textContent = label;
    }
    for (const img of Array.from(clone.querySelectorAll("img"))) {
      const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
      if (src && !src.startsWith("data:")) {
        img.setAttribute("src", upgradeTwitterImageUrl(resolveAbsoluteUrl(src, baseUrl)));
      }
    }
    container.appendChild(clone);
    return container.innerHTML.trim();
  }

  // X 的新布局没有 tweetText。只在原帖内读取带语言和方向的正文块。
  const texts = (selector: string) => Array.from(article.querySelectorAll<HTMLElement>(selector))
    .filter(el => !el.matches(NON_CONTENT) && !outsidePost(el, article));
  const primary = texts('[data-testid="tweetText"]');
  const blocks = primary.length ? primary : texts("div[dir][lang]").filter(el =>
    !el.closest('a,[role="button"],[data-testid="card.wrapper"]') && !el.parentElement?.closest("div[dir][lang]"));
  for (const block of blocks) {
    const p = cleanTweetTextElement(block, baseUrl, doc);
    if (p.textContent?.trim()) container.appendChild(p);
  }
  if (!container.childNodes.length && meta?.description) {
    const source = doc.createElement("span");
    source.textContent = meta.description;
    container.appendChild(cleanTweetTextElement(source, baseUrl, doc));
  }

  // 图片与外链卡片（跳过引用推文内资源）
  appendPhotos(container, article, doc, baseUrl, meta?.image);
  appendLinkCard(container, article, doc, baseUrl);

  // 引用推文 -> semantic blockquote
  const quoted = findQuotedContainer(article);
  if (quoted) {
    const bq = doc.createElement("blockquote");
    const qa = extractTweetAuthor(quoted);
    if (qa.name || qa.handle) {
      const hp = doc.createElement("p");
      const strong = doc.createElement("strong");
      strong.textContent = qa.name && qa.handle ? `${qa.name} (@${qa.handle})` : qa.handle ? `@${qa.handle}` : qa.name;
      hp.appendChild(strong);
      bq.appendChild(hp);
    }
    for (const qt of Array.from(quoted.querySelectorAll<HTMLElement>('[data-testid="tweetText"]'))) {
      const qp = cleanTweetTextElement(qt, baseUrl, doc);
      if ((qp.textContent ?? "").trim()) bq.appendChild(qp);
    }
    appendPhotos(bq, quoted, doc, baseUrl);
    if (bq.childNodes.length > 0) container.appendChild(bq);
  }

  return container.innerHTML.trim();
}

function buildXTitle(focalHtml: string, doc: Document): string {
  const tmp = doc.createElement("div");
  tmp.innerHTML = focalHtml;
  tmp.querySelectorAll("br").forEach(br => br.replaceWith(doc.createTextNode("\n")));
  const firstLine = (tmp.querySelector("p")?.textContent ?? tmp.textContent ?? "")
    .replace(/https?:\/\/t\.co\/\S+/gi, "")
    .split(/\n+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .find(Boolean) ?? "";
  if (firstLine) {
    const chars = Array.from(firstLine);
    return chars.length > 72 ? `${chars.slice(0, 72).join("").trim()}…` : firstLine;
  }
  return cleanXDocumentTitle(doc.title) || "X Post";
}

function extractPublished(article: HTMLElement): string | undefined {
  const times = Array.from(article.querySelectorAll("time[datetime]")).filter(
    (t) => !outsidePost(t, article),
  );
  const raw = times[0]?.getAttribute("datetime")?.trim();
  if (!raw || !Number.isFinite(Date.parse(raw))) return undefined;
  return raw;
}

export const xAdapter: SiteClipAdapter = {
  id: "x",
  match(url: string): boolean {
    try {
      return X_HOSTS.has(new URL(url).hostname.toLowerCase());
    } catch {
      return false;
    }
  },
  cleanTitle: cleanXDocumentTitle,
  readingRoot(doc: Document, url: string): HTMLElement | null {
    return findFocalXArticle(doc, url);
  },
  extractClip(doc: Document, url: string): SiteClipResult | null {
    const parsed = parseXStatusUrl(url);
    if (!parsed) return null;
    // 未定位主帖时只用同一编号的元数据。禁止通用提取器回退到整页评论。
    const articles = getTweetArticles(doc);
    const post = locatePost(articles, url, parsed.tweetId);
    const meta = postMetadata(doc, parsed.tweetId);
    const root = post ? articles[post.index]! : doc.createElement("article");
    const focalAuthor = extractTweetAuthor(root, post?.link.handle ?? parsed.handle);
    const focalHandle = (focalAuthor.handle || parsed.handle || "").toLowerCase();
    const focalHtml = serializeCleanTweetHtml(root, doc, url, meta);

    const xThreadReplies: XThreadReply[] = [];
    if (post && focalHandle && focalHtml) {
      const seenIds = new Set([parsed.tweetId]);
      for (let i = post.index + 1; i < articles.length && xThreadReplies.length < MAX_THREAD_REPLIES; i++) {
        const candidate = articles[i]!;
        const link = postLink(candidate, url);
        if (!link || (link.handle && link.handle !== focalHandle)) break;
        const candAuthor = extractTweetAuthor(candidate, link.handle);
        if (candAuthor.handle.toLowerCase() !== focalHandle) break;
        if (seenIds.has(link.tweetId)) continue;
        seenIds.add(link.tweetId);
        const replyHtml = serializeCleanTweetHtml(candidate, doc, url);
        if (replyHtml) xThreadReplies.push({ statusUrl: link.url, html: replyHtml });
      }
    }

    const parts = [focalHtml, ...xThreadReplies.map((r) => r.html)].filter(Boolean);
    const html = parts.join("<hr>");
    const author =
      focalAuthor.name && focalAuthor.handle
        ? `${focalAuthor.name} (@${focalAuthor.handle})`
        : focalAuthor.handle
          ? `@${focalAuthor.handle}`
          : focalAuthor.name || (parsed.handle ? `@${parsed.handle}` : "");

    return {
      title: buildXTitle(focalHtml, doc),
      author,
      published: extractPublished(root) ?? meta?.published,
      siteName: "X",
      excerpt: meta?.description ?? "",
      html,
      xThreadReplies,
    };
  },
};
