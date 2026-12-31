/**
 * [INPUT]: PluginCatalogItem and BookItem types
 * [OUTPUT]: Pure normalization (incl. HTML entity decoding & title/gallery/rating/actions), declarative view config resolution, cover aspect box sizing, human-readable path formatting, short folder labels, and shelf deduplication/matching helpers for PluginCatalogView
 * [POS]: Shared utility powering both legacy (v1.0) and rich (v1.1+) catalog plugins cleanly
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type {
  BookItem,
  PluginCatalogCardStyle,
  PluginCatalogCoverAspect,
  PluginCatalogGalleryImage,
  PluginCatalogItem,
  PluginCatalogItemAction,
  PluginCatalogLayout,
  PluginCatalogMetaField,
  PluginCatalogNotice,
  PluginCatalogVariant,
  PluginCatalogViewConfig,
} from "../types";

export interface NormalizedCatalogItem {
  title: string;
  subtitle: string;
  summary: string;
  reason: string;
  badge: string;
  rating: string;
  authors: string;
  tags: string[];
  stats: string;
  publishedAt: string;
  formatLabel: string;
  webUrl: string;
  coverUrl: string;
  gallery: PluginCatalogGalleryImage[];
  variants: PluginCatalogVariant[];
  actions: PluginCatalogItemAction[];
  actionLabel: string;
  detailNotice: PluginCatalogNotice | null;
  meta: PluginCatalogMetaField[];
}

export interface ResolvedCatalogViewConfig {
  layout: PluginCatalogLayout;
  coverAspect: PluginCatalogCoverAspect;
  coverFit: "cover" | "contain";
  cardStyle: PluginCatalogCardStyle;
  searchPlaceholder: string;
  primaryActionLabel: string;
  emptyTitle: string;
  emptyHint: string;
  showUnimportedFilter: boolean;
  showLayoutSwitcher: boolean;
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  amp: "&",
  lt: "<",
  gt: ">",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
};

export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes("&")) return input;
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : _m;
    })
    .replace(/&#([0-9]+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : _m;
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => NAMED_HTML_ENTITIES[name.toLowerCase()] ?? m);
}

function mapLayoutAlias(raw: string | undefined): PluginCatalogLayout | "auto" | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "shelf" || v === "bookshelf") return "bookshelf";
  if (v === "editorial" || v === "list") return "list";
  if (v === "grid") return "grid";
  if (v === "gallery") return "gallery";
  if (v === "auto") return "auto";
  return undefined;
}

export function resolveCatalogViewConfig(
  manifestCatalog: PluginCatalogViewConfig | undefined,
  responseView: PluginCatalogViewConfig | undefined,
  responseLayout: string | undefined,
  responseSearchPlaceholder: string | undefined,
  items: PluginCatalogItem[],
): ResolvedCatalogViewConfig {
  const m = manifestCatalog ?? {};
  const r = responseView ?? {};

  const nonFolders = items.filter((it) => !it.isFolder);
  const coverCount = nonFolders.filter((it) => typeof it.coverUrl === "string" && it.coverUrl.trim().length > 0).length;
  const coverHeavy = nonFolders.length > 0 && coverCount / nonFolders.length >= 0.4;

  const rawLayout =
    mapLayoutAlias(r.layout ?? r.defaultLayout) ??
    mapLayoutAlias(responseLayout) ??
    mapLayoutAlias(m.layout ?? m.defaultLayout) ??
    "auto";

  const layout: PluginCatalogLayout =
    rawLayout === "auto" ? (coverHeavy ? "grid" : "list") : rawLayout;

  const defaultAspect: PluginCatalogCoverAspect =
    layout === "bookshelf" ? "book" : layout === "gallery" ? "landscape" : "auto";
  const coverAspect: PluginCatalogCoverAspect = r.coverAspect ?? m.coverAspect ?? defaultAspect;
  const coverFit: "cover" | "contain" = r.coverFit ?? m.coverFit ?? "cover";
  const defaultCardStyle: PluginCatalogCardStyle =
    coverAspect === "landscape" ? "top-cover" : "side-cover";
  const cardStyle: PluginCatalogCardStyle = r.cardStyle ?? m.cardStyle ?? defaultCardStyle;

  return {
    layout,
    coverAspect,
    coverFit,
    cardStyle,
    searchPlaceholder: (responseSearchPlaceholder || r.searchPlaceholder || m.searchPlaceholder || "").trim(),
    primaryActionLabel: (r.primaryActionLabel || m.primaryActionLabel || "").trim(),
    emptyTitle: (r.emptyTitle || m.emptyTitle || "").trim(),
    emptyHint: (r.emptyHint || m.emptyHint || "").trim(),
    showUnimportedFilter: r.showUnimportedFilter ?? m.showUnimportedFilter ?? true,
    showLayoutSwitcher: r.showLayoutSwitcher ?? m.showLayoutSwitcher ?? true,
  };
}

export function coverBoxFor(
  aspect: PluginCatalogCoverAspect,
  mode: "list" | "grid-side" | "grid-top" | "bookshelf" | "gallery" | "folder" | "detail",
): { width: number | "100%"; height: number } {
  switch (mode) {
    case "list":
      if (aspect === "landscape") return { width: 76, height: 48 };
      if (aspect === "square") return { width: 48, height: 48 };
      return { width: 42, height: 56 };
    case "grid-side":
      if (aspect === "square") return { width: 76, height: 76 };
      return { width: 68, height: 96 };
    case "grid-top":
      if (aspect === "square") return { width: "100%", height: 180 };
      if (aspect === "book" || aspect === "portrait") return { width: "100%", height: 196 };
      return { width: "100%", height: 148 };
    case "bookshelf":
      if (aspect === "square") return { width: "100%", height: 156 };
      if (aspect === "landscape") return { width: "100%", height: 112 };
      return { width: "100%", height: 212 };
    case "gallery":
      if (aspect === "portrait" || aspect === "book") return { width: "100%", height: 220 };
      if (aspect === "square") return { width: "100%", height: 200 };
      return { width: "100%", height: 168 };
    case "folder":
      if (aspect === "landscape") return { width: 64, height: 42 };
      if (aspect === "book" || aspect === "portrait") return { width: 42, height: 56 };
      return { width: 46, height: 46 };
    case "detail":
      if (aspect === "landscape") return { width: "100%", height: 188 };
      return { width: "100%", height: 220 };
  }
}

function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const clean = raw.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function isStarBadge(seg: string): boolean {
  return /^\d+★$/.test(seg.trim()) || /^\d+★\s/.test(seg.trim());
}

function isStatSegment(seg: string): boolean {
  return /(\d+(?:\.\d+)?\s*(?:万|w|k)?\s*(?:赞|引用|upvotes?|citations?|stars?))/i.test(seg);
}

function isDateLike(seg: string): boolean {
  return /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(seg.trim());
}

function isIdLike(seg: string): boolean {
  return /^\d{4}\.\d{4,5}(?:v\d+)?$/i.test(seg.trim());
}

function isFileSizeLike(seg: string): boolean {
  return /^\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|篇|本|项)$/i.test(seg.trim());
}

export function normalizeCatalogItem(item: PluginCatalogItem): NormalizedCatalogItem {
  let title = decodeHtmlEntities((item.name || item.title || "").trim());
  let subtitle = decodeHtmlEntities((item.subtitle || "").trim());
  let summary = decodeHtmlEntities((item.summary || item.description || "").trim());
  let reason = decodeHtmlEntities((item.reason || "").trim());
  let badge = decodeHtmlEntities((item.badge || "").trim());
  const rating =
    item.rating !== undefined && item.rating !== null && String(item.rating).trim()
      ? String(item.rating).trim()
      : "";
  let publishedAt = (item.publishedAt || (item.year ? String(item.year) : "")).trim();
  let stats = (item.stats || "").trim();
  const formatLabel = (item.format || item.formats?.[0] || "").trim().toUpperCase();
  const webUrl = (item.webUrl || "").trim();
  const coverUrl = (item.coverUrl || "").trim();
  const gallery: PluginCatalogGalleryImage[] = Array.isArray(item.gallery)
    ? item.gallery
        .map((g) => {
          if (typeof g === "string") {
            const url = g.trim();
            return url ? { url } : null;
          }
          if (g && typeof g === "object" && typeof g.url === "string") {
            const url = g.url.trim();
            return url
              ? { url, caption: g.caption ? decodeHtmlEntities(g.caption.trim()) : undefined }
              : null;
          }
          return null;
        })
        .filter((g): g is PluginCatalogGalleryImage => g !== null)
    : [];
  const variants: PluginCatalogVariant[] = Array.isArray(item.variants)
    ? item.variants.filter(
        (v) => v && typeof v.id === "string" && v.id.trim() && typeof v.label === "string" && v.label.trim(),
      )
    : [];
  const actions: PluginCatalogItemAction[] = Array.isArray(item.actions)
    ? item.actions.filter(
        (a) =>
          a &&
          typeof a.label === "string" &&
          a.label.trim() &&
          (a.webUrl || a.copyText || a.actionId),
      )
    : [];
  const actionLabel = (item.actionLabel || "").trim();
  const detailNotice: PluginCatalogNotice | null =
    item.detailNotice &&
    typeof item.detailNotice === "object" &&
    typeof item.detailNotice.text === "string" &&
    item.detailNotice.text.trim()
      ? item.detailNotice
      : null;
  const meta = Array.isArray(item.meta)
    ? item.meta
        .filter((m) => m && m.label && m.value)
        .map((m) => ({
          label: decodeHtmlEntities(String(m.label)),
          value: decodeHtmlEntities(String(m.value)),
        }))
    : [];

  const collectedTags: string[] = Array.isArray(item.tags) ? item.tags.slice() : [];
  if (item.language && item.language.trim()) {
    collectedTags.push(item.language.trim());
  }
  const authorSegments: string[] = [];

  // Backward-compat: extract leading "[5★] " badge from legacy titles
  if (!badge) {
    const starPrefix = title.match(/^\[(\d+★)\]\s*(.+)$/);
    if (starPrefix) {
      badge = starPrefix[1];
      title = starPrefix[2].trim();
    }
  }

  // Backward-compat: split "Title — One-line intro" or "中文 | English" into title + subtitle
  if (!subtitle && !item.isFolder) {
    const emIdx = title.indexOf(" — ");
    if (emIdx > 0 && emIdx < title.length - 3) {
      subtitle = title.slice(emIdx + 3).trim();
      title = title.slice(0, emIdx).trim();
    } else {
      const pipeIdx = title.indexOf(" | ");
      if (pipeIdx > 0 && pipeIdx < title.length - 3) {
        subtitle = title.slice(pipeIdx + 3).trim();
        title = title.slice(0, pipeIdx).trim();
      }
    }
  }

  // Parse item.author cleanly (handles both legacy "推荐理由：... · series" and clean author lists)
  const rawAuthor = decodeHtmlEntities((item.author || "").trim());
  if (rawAuthor) {
    const parts = rawAuthor.split(" · ").map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      if (part.startsWith("推荐理由：") || part.startsWith("推荐理由:")) {
        if (!reason) {
          reason = part.replace(/^推荐理由[:：]\s*/, "").trim();
        }
      } else {
        authorSegments.push(part);
      }
    }
  }

  // Distinguish author names from prose summaries packed into item.author by legacy plugins
  let authors = "";
  if (authorSegments.length > 0) {
    if (item.isFolder && !summary) {
      summary = authorSegments.join(" · ");
    } else if (
      authorSegments.length >= 2 &&
      !summary &&
      authorSegments[0].length > 26 &&
      /[\u3400-\u9fff]/.test(authorSegments[0])
    ) {
      summary = authorSegments[0];
      authors = authorSegments.slice(1).join(" · ");
    } else if (
      !summary &&
      authorSegments.length === 1 &&
      (authorSegments[0].length > 48 || /[。！？.!?]$/.test(authorSegments[0]))
    ) {
      summary = authorSegments[0];
    } else {
      authors = authorSegments.join(" · ");
    }
  }

  // Parse item.size segments ("前沿语言模型 · 5★", "2025 · 14.2万引用", "12 篇") without duplicating badges
  const rawSize = (item.size || "").trim();
  const extraSizeMeta: string[] = [];
  if (rawSize) {
    const parts = rawSize.split(" · ").map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      if (isStarBadge(part)) {
        if (!badge) badge = part;
        continue;
      }
      if (isDateLike(part)) {
        if (!publishedAt) publishedAt = part;
        continue;
      }
      if (isStatSegment(part)) {
        if (!stats) stats = part;
        continue;
      }
      if (isFileSizeLike(part) || isIdLike(part)) {
        extraSizeMeta.push(part);
        continue;
      }
      collectedTags.push(part);
    }
  }

  const tags = dedupeStrings(collectedTags).filter(
    (t) => t.toLowerCase() !== badge.toLowerCase() && t.toLowerCase() !== formatLabel.toLowerCase(),
  );

  // If badge is plain like "5★", keep it clean; if empty and stats holds upvotes, leave stats separate.
  if (meta.length === 0 && extraSizeMeta.length > 0 && !item.isFolder) {
    for (const m of extraSizeMeta) {
      if (isIdLike(m)) {
        meta.push({ label: "编号", value: m });
      } else {
        meta.push({ label: "大小", value: m });
      }
    }
  }

  return {
    title: title || decodeHtmlEntities(item.name || item.title || "") || item.id,
    subtitle,
    summary,
    reason,
    badge,
    rating,
    authors,
    tags,
    stats,
    publishedAt,
    formatLabel,
    webUrl,
    coverUrl,
    gallery,
    variants,
    actions,
    actionLabel,
    detailNotice,
    meta,
  };
}

export function mergeCatalogItemDetail(
  base: PluginCatalogItem,
  detail: Record<string, unknown>,
): PluginCatalogItem {
  const next: PluginCatalogItem = { ...base };
  const setNonEmptyString = (key: keyof PluginCatalogItem, val: unknown) => {
    if (typeof val === "string" && val.trim()) {
      (next as unknown as Record<string, unknown>)[key] = val.trim();
    }
  };
  setNonEmptyString("name", detail.name);
  setNonEmptyString("title", detail.title);
  setNonEmptyString("subtitle", detail.subtitle);
  setNonEmptyString("summary", detail.summary);
  setNonEmptyString("description", detail.description);
  setNonEmptyString("reason", detail.reason);
  setNonEmptyString("author", detail.author);
  setNonEmptyString("coverUrl", detail.coverUrl);
  setNonEmptyString("badge", detail.badge);
  setNonEmptyString("stats", detail.stats);
  setNonEmptyString("publishedAt", detail.publishedAt);
  setNonEmptyString("webUrl", detail.webUrl);
  setNonEmptyString("actionLabel", detail.actionLabel);
  setNonEmptyString("downloadUrl", detail.downloadUrl);
  if (typeof detail.format === "string" && detail.format.trim()) next.format = detail.format.trim();
  if (typeof detail.language === "string" && detail.language.trim()) next.language = detail.language.trim();
  if (typeof detail.year === "number" && Number.isFinite(detail.year)) next.year = detail.year;
  if (typeof detail.rating === "string" || typeof detail.rating === "number") {
    if (String(detail.rating).trim()) next.rating = detail.rating;
  }
  if (Array.isArray(detail.tags) && detail.tags.length > 0) next.tags = detail.tags as string[];
  if (Array.isArray(detail.meta) && detail.meta.length > 0) {
    next.meta = detail.meta as PluginCatalogMetaField[];
  }
  if (Array.isArray(detail.gallery) && detail.gallery.length > 0) {
    next.gallery = detail.gallery as Array<string | PluginCatalogGalleryImage>;
  }
  if (Array.isArray(detail.variants) && detail.variants.length > 0) {
    next.variants = detail.variants as PluginCatalogVariant[];
  }
  if (Array.isArray(detail.actions) && detail.actions.length > 0) {
    next.actions = detail.actions as PluginCatalogItemAction[];
  }
  if (
    detail.detailNotice &&
    typeof detail.detailNotice === "object" &&
    typeof (detail.detailNotice as PluginCatalogNotice).text === "string" &&
    (detail.detailNotice as PluginCatalogNotice).text.trim()
  ) {
    next.detailNotice = detail.detailNotice as PluginCatalogNotice;
  }
  return next;
}

export function shortFolderLabel(name: string): string {
  const clean = (name || "").trim();
  if (!clean) return "";
  const dotIdx = clean.indexOf(" · ");
  if (dotIdx > 0 && dotIdx <= 12) {
    return clean.slice(0, dotIdx).trim();
  }
  if (clean.length <= 12) return clean;
  return clean.slice(0, 11).trim() + "…";
}

const KNOWN_PATH_LABELS: Record<string, string> = {
  "hf:daily": "今日前沿",
  "curated:five-star": "5 星核心必读",
  "curated:sections": "必读合集专题",
  "oa:fields": "各行业高被引经典",
  "arxiv:cats": "arXiv 学科最新",
};

export function humanizeCatalogPath(path: string, fallbackTitle: string): string {
  const clean = (path || "").trim();
  if (!clean || clean === "/") return fallbackTitle;
  if (KNOWN_PATH_LABELS[clean]) return KNOWN_PATH_LABELS[clean];
  if (clean.startsWith("search:")) {
    return `搜索：${clean.slice("search:".length).trim()}`;
  }
  if (clean.startsWith("curated:sec:")) {
    return `专题 ${clean.slice("curated:sec:".length).trim()}`;
  }
  if (clean.startsWith("cat:")) {
    return `arXiv · ${clean.slice("cat:".length).trim()}`;
  }
  if (clean.startsWith("oa-field:")) {
    return fallbackTitle;
  }
  if (clean.startsWith("/")) {
    const parts = clean.split("/").filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : fallbackTitle;
  }
  return fallbackTitle;
}

function normalizeMatchText(raw: string): string {
  return (raw || "")
    .toLowerCase()
    .replace(/\.pdf$|\.epub$|\.mobi$|\.azw3$|\.txt$/i, "")
    .replace(/\[[^\]]+\]/g, "")
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, "")
    .trim();
}

export function extractItemIdentifiers(item: PluginCatalogItem): {
  arxivId: string | null;
  fileName: string | null;
  cleanTitle: string;
} {
  const id = (item.id || "").trim();
  let arxivId: string | null = null;
  let fileName: string | null = null;

  if (id.startsWith("arxiv:")) {
    arxivId = id.slice("arxiv:".length).trim().toLowerCase();
  } else if (id.startsWith("gh-pdf:")) {
    try {
      fileName = decodeURIComponent(id.slice("gh-pdf:".length)).trim().toLowerCase();
    } catch {
      fileName = id.slice("gh-pdf:".length).trim().toLowerCase();
    }
  } else if (item.path && item.path.startsWith("arxiv:")) {
    arxivId = item.path.slice("arxiv:".length).trim().toLowerCase();
  }

  const normalized = normalizeCatalogItem(item);
  return {
    arxivId,
    fileName,
    cleanTitle: normalizeMatchText(normalized.title),
  };
}

export function findMatchingShelfBook(
  item: PluginCatalogItem,
  shelfBooks: BookItem[],
  importedMap: Record<string, string>,
): BookItem | null {
  const directBookId = importedMap[item.id];
  if (directBookId) {
    const hit = shelfBooks.find((b) => b.id === directBookId);
    if (hit) return hit;
  }

  if (shelfBooks.length === 0 || item.isFolder) return null;

  const ids = extractItemIdentifiers(item);
  for (const book of shelfBooks) {
    const bFile = (book.fileName || "").toLowerCase();
    const bTitle = normalizeMatchText(book.title || "");
    if (ids.arxivId && (bFile.includes(ids.arxivId) || book.id.toLowerCase().includes(ids.arxivId))) {
      return book;
    }
    if (ids.fileName && bFile === ids.fileName) {
      return book;
    }
    if (ids.cleanTitle.length >= 6 && bTitle && bTitle === ids.cleanTitle) {
      return book;
    }
  }
  return null;
}

export function formatCopyableSummary(item: PluginCatalogItem, pluginName: string): string {
  const n = normalizeCatalogItem(item);
  const lines: string[] = [n.title];
  if (n.subtitle) lines.push(n.subtitle);
  const metaLine = [n.badge, n.authors, n.publishedAt, n.stats].filter(Boolean).join(" · ");
  if (metaLine) lines.push(metaLine);
  if (n.reason) lines.push(`\n推荐理由：${n.reason}`);
  if (n.summary) lines.push(`\n内容简介：${n.summary}`);
  if (n.webUrl) lines.push(`\n链接：${n.webUrl}`);
  lines.push(`\n来源：${pluginName}`);
  return lines.join("\n");
}
