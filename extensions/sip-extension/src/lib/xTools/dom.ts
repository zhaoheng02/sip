/**
 * [INPUT]: X 网页的帖子、操作栏、发帖框与侧栏个人主页链接。
 * [OUTPUT]: 读取当前登录账号、帖子编号、作者、发布时间与互动数，解析和格式化 1.2K / 3.4万 等计数。
 * [POS]: X 增强功能共用的 DOM 读取层，不修改页面。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { avatarURL, contactHandle } from "./contacts.ts";

export const ARTICLE = 'article[data-testid="tweet"]';
export const EDITOR = '[contenteditable="true"][data-testid^="tweetTextarea_"]';
export const USER_CELL = '[data-testid="UserCell"]';
const NESTED = '[data-testid="quoteTweet"], [data-testid="card.wrapper"], div[role="link"][tabindex="0"]';
const VIEW_WORDS = "(?:views?|次观看|次查看|次浏览|次瀏覽|次觀看|浏览|瀏覽|件の表示|조회|vues?|Aufrufe?|visualizaciones|visualizações|visualizzazioni|просмотр)";

export interface XPostMetrics {
  views: number | null;
  likes: number | null;
  replies: number | null;
  reposts: number | null;
}

export interface XPost {
  id: string;
  handle: string;
  displayName: string;
  avatar: string;
  createdAt: number;
  text: string;
  metrics: XPostMetrics;
}

export function parseCount(text: unknown): number | null {
  const match = String(text ?? "")
    .replace(/[,\s](?=\d{3}\b)/g, "")
    .match(/(\d+(?:\.\d+)?)\s*([kmb万萬千亿億])?/i);
  if (!match) return null;
  const unit = match[2]?.toLowerCase() ?? "";
  const scale: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, 万: 1e4, 萬: 1e4, 千: 1e3, 亿: 1e8, 億: 1e8 };
  const n = Number(match[1]) * (scale[unit] ?? 1);
  return Number.isFinite(n) ? Math.round(n) : null;
}

const trim1 = (n: number) => n.toFixed(1).replace(/\.0$/, "");

export function formatCount(n: number, zh = true): string {
  if (zh) {
    if (n >= 1e8) return trim1(Math.floor(n / 1e7) / 10) + "亿";
    if (n >= 1e5) return Math.floor(n / 1e4) + "万";
    if (n >= 1e4) return trim1(Math.floor(n / 1e3) / 10) + "万";
    return String(n);
  }
  if (n >= 1e9) return trim1(Math.floor(n / 1e8) / 10) + "B";
  if (n >= 1e6) return trim1(Math.floor(n / 1e5) / 10) + "M";
  if (n >= 1e5) return Math.floor(n / 1e3) + "K";
  if (n >= 1e3) return trim1(Math.floor(n / 1e2) / 10) + "K";
  return String(n);
}

export function currentOwner(doc: Document = document): string {
  const href = doc.querySelector('[data-testid="AppTabBar_Profile_Link"]')?.getAttribute("href");
  if (!href) return "";
  try {
    const url = new URL(href, "https://x.com");
    return /^\/\w{1,15}\/?$/.test(url.pathname) ? contactHandle(url.pathname.split("/")[1]) : "";
  } catch {
    return "";
  }
}

/** 只取本帖自己的节点，跳过引用帖和卡片。 */
export function ownNodes<T extends Element = Element>(article: Element, selector: string): T[] {
  return Array.from(article.querySelectorAll<T>(selector)).filter(
    (n) => n.closest("article") === article && !n.closest(NESTED),
  );
}

export function actionBar(article: Element): HTMLElement | null {
  const reply = ownNodes(article, '[data-testid="reply"]')[0];
  return (reply?.closest('[role="group"]') as HTMLElement | null) ?? null;
}

export function viewsFromLabel(bar: Element | null): number | null {
  const label = bar?.getAttribute("aria-label") ?? "";
  const m = label.match(new RegExp(`([\\d][\\d,.\\s]*\\s*[KMBkmb万萬千亿億]?)\\s*${VIEW_WORDS}`, "i"));
  return m ? parseCount(m[1]) : null;
}

export function postTime(article: Element): HTMLTimeElement | null {
  return ownNodes<HTMLTimeElement>(article, "time").find((t) => /\/status\/\d+/.test(t.closest("a")?.getAttribute("href") ?? "")) ?? null;
}

export function readPost(article: Element): XPost | null {
  const time = postTime(article);
  const match = time?.closest("a")?.getAttribute("href")?.match(/^\/(\w{1,15})\/status\/(\d+)/);
  if (!time || !match) return null;
  const handle = contactHandle(match[1]);
  const id = match[2];
  if (!handle || !id) return null;
  const name = ownNodes(article, '[data-testid="User-Name"] a').find(
    (n) => n.getAttribute("href")?.toLowerCase() === `/${handle}` && !n.textContent?.trim().startsWith("@"),
  );
  const avatar = ownNodes<HTMLImageElement>(article, "a img").find(
    (n) => n.closest("a")?.getAttribute("href")?.toLowerCase() === `/${handle}`,
  );
  const count = (selector: string) => {
    const n = ownNodes(article, selector)[0];
    return n ? parseCount(n.getAttribute("aria-label") || n.textContent || "0") ?? 0 : null;
  };
  const analytics = ownNodes(article, `a[href*="/status/${id}/analytics"]`)[0];
  let views = analytics ? parseCount(analytics.getAttribute("aria-label") || analytics.textContent) : null;
  if (views === null) views = viewsFromLabel(actionBar(article));
  return {
    id,
    handle,
    displayName: name?.textContent?.trim() ?? "",
    avatar: avatarURL(avatar?.src),
    createdAt: Date.parse(time.getAttribute("datetime") ?? ""),
    text: ownNodes(article, '[data-testid="tweetText"]').map((n) => n.textContent ?? "").join("\n").trim(),
    metrics: {
      views,
      likes: count('[data-testid="like"],[data-testid="unlike"]'),
      replies: count('[data-testid="reply"]'),
      reposts: count('[data-testid="retweet"],[data-testid="unretweet"]'),
    },
  };
}

export function composerScope(editor: Element): Element | null {
  let n = editor.parentElement;
  for (let i = 0; n && i < 28; i++, n = n.parentElement) {
    if (n.querySelectorAll(EDITOR).length !== 1) return null;
    if (n.querySelector('[data-testid="toolBar"]')) return n;
  }
  return null;
}

export function isDarkPage(doc: Document = document): boolean {
  const rgb = getComputedStyle(doc.body).backgroundColor.match(/\d+/g)?.slice(0, 3).map(Number);
  return Boolean(rgb && rgb.length === 3 && rgb.reduce((a, b) => a + b, 0) < 350);
}

/** 从关注列表或推荐卡片的 UserCell 里读取已关注的账号（带「正在关注」按钮的项）。 */
export function readFollowingCells(
  doc: Document = document,
): Array<{ handle: string; displayName: string; avatar: string; following: true }> {
  const out: Array<{ handle: string; displayName: string; avatar: string; following: true }> = [];
  const seen = new Set<string>();
  for (const cell of doc.querySelectorAll(USER_CELL)) {
    if (!cell.querySelector('[data-testid$="-unfollow"]')) continue;
    let handle = "";
    let displayName = "";
    let avatar = "";
    for (const a of cell.querySelectorAll<HTMLAnchorElement>('a[href^="/"]')) {
      const href = a.getAttribute("href") ?? "";
      if (!/^\/[a-zA-Z0-9_]{1,15}\/?$/.test(href)) continue;
      const h = contactHandle(href.slice(1));
      if (!h) continue;
      if (!handle) handle = h;
      if (h !== handle) continue;
      const img = a.querySelector<HTMLImageElement>("img");
      if (img && !avatar) avatar = avatarURL(img.src);
      const text = (a.textContent ?? "").trim();
      if (text && !text.startsWith("@") && !displayName) displayName = text;
    }
    if (handle && !seen.has(handle)) {
      seen.add(handle);
      out.push({ handle, displayName, avatar, following: true });
    }
  }
  return out;
}
