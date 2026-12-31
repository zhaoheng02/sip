/**
 * [INPUT]: 文章正文 HTML 与可选的原文地址。只读取 HTML 中显式声明的 <video>/<source>。
 * [OUTPUT]: 导出 extractArticleInlineVideos 与 isDirectInlineVideoUrl，按阅读顺序返回可播放的视频地址和封面。
 * [POS]: RSS、剪藏与预览文章正文内嵌视频提取；不下载资源，不猜扩展名，不把普通外链误当视频。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export interface ArticleInlineVideo {
  url: string;
  poster: string | null;
}

const DIRECT_VIDEO_RE = /\/vault-asset\b|video\.twimg\.com|\.(?:mp4|m4v|webm|mov|ogv|m3u8|ts)(?:$|[?#])/i;

function decodeHtmlAttr(raw: string): string {
  return raw
    .trim()
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'");
}

function readAttr(tag: string, name: string): string {
  const re = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`,
    "i"
  );
  const match = re.exec(tag);
  if (!match) return "";
  return decodeHtmlAttr(match[1] ?? match[2] ?? match[3] ?? "");
}

function normalizeUrl(raw: string, baseUrl?: string | null): string {
  let value = decodeHtmlAttr(raw);
  if (!value || /^(?:data|blob|javascript):/i.test(value)) return "";
  if (value.startsWith("//")) {
    value = `https:${value}`;
  } else if (!/^https?:\/\//i.test(value)) {
    const base = (baseUrl ?? "").trim();
    if (!/^https?:\/\//i.test(base)) return "";
    try {
      value = new URL(value, base).href;
    } catch {
      return "";
    }
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  } catch {
    return "";
  }
  return value;
}

function pickSource(tag: string, baseUrl?: string | null): string {
  return (
    normalizeUrl(readAttr(tag, "src"), baseUrl) ||
    normalizeUrl(readAttr(tag, "data-src"), baseUrl) ||
    ""
  );
}

/** Explicitly embedded videos in article HTML, in reading order and deduplicated by URL. */
export function extractArticleInlineVideos(
  html?: string | null,
  baseUrl?: string | null
): ArticleInlineVideo[] {
  if (!html) return [];
  const videos: ArticleInlineVideo[] = [];
  const seen = new Set<string>();
  const videoRe =
    /<video\b[^>]*\/>|<video\b[^>]*>[\s\S]*?<\/video\s*>|<video\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = videoRe.exec(html)) !== null) {
    const element = match[0];
    const openEnd = element.indexOf(">");
    const openTag = openEnd >= 0 ? element.slice(0, openEnd + 1) : element;
    let url = pickSource(openTag, baseUrl);
    if (!url) {
      const sourceRe = /<source\b[^>]*>/gi;
      let source: RegExpExecArray | null;
      while ((source = sourceRe.exec(element)) !== null) {
        url = pickSource(source[0], baseUrl);
        if (url) break;
      }
    }
    if (!url || seen.has(url)) continue;
    const poster = normalizeUrl(readAttr(openTag, "poster"), baseUrl) || null;
    seen.add(url);
    videos.push({ url, poster });
  }
  return videos;
}

/** Matches the existing direct inline-video rule (local vault assets or explicit video extensions). */
export function isDirectInlineVideoUrl(url?: string | null, origin?: string | null): boolean {
  const value = (url ?? "").trim();
  if (!value) return false;
  return origin === "obsidian" || DIRECT_VIDEO_RE.test(value);
}
