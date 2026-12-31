/**
 * [INPUT]: pluginCatalogFormat helpers
 * [OUTPUT]: unit tests covering legacy v1.0 & rich v1.1+ normalization, path humanization, short folder labels, shelf matching, and copyable summary formatting
 * [POS]: Pure logic test suite in tests/
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { describe, expect, test } from "nsh/test";
import type { BookItem, PluginCatalogItem } from "../src/types";
import {
  coverBoxFor,
  decodeHtmlEntities,
  findMatchingShelfBook,
  formatCopyableSummary,
  humanizeCatalogPath,
  mergeCatalogItemDetail,
  normalizeCatalogItem,
  resolveCatalogViewConfig,
  shortFolderLabel,
} from "../src/utils/pluginCatalogFormat";

describe("pluginCatalogFormat", () => {
  test("parses legacy v1.0 paper entries cleanly without duplicate badges", () => {
    const legacy: PluginCatalogItem = {
      id: "gh-pdf:GPT1.pdf",
      name: "[5★] GPT-1 — 开创性地证明了无监督预训练 + 有监督微调的范式",
      isFolder: false,
      format: "pdf",
      author: "推荐理由：奠定了现代大语言模型的基础范式 · GPT 系列",
      size: "前沿语言模型 · 5★",
    };

    const n = normalizeCatalogItem(legacy);
    expect(n.title).toBe("GPT-1");
    expect(n.subtitle).toBe("开创性地证明了无监督预训练 + 有监督微调的范式");
    expect(n.badge).toBe("5★");
    expect(n.reason).toBe("奠定了现代大语言模型的基础范式");
    expect(n.authors).toBe("GPT 系列");
    expect(n.tags).toEqual(["前沿语言模型"]);
    expect(n.formatLabel).toBe("PDF");
  });

  test("preserves rich v1.1+ catalog fields directly", () => {
    const rich: PluginCatalogItem = {
      id: "arxiv:1706.03762",
      name: "注意力就是你所需要的",
      subtitle: "Attention Is All You Need",
      summary: "We propose a new simple network architecture, the Transformer.",
      reason: "Transformer 架构开山之作",
      badge: "5★ 必读",
      tags: ["NLP", "Transformer"],
      publishedAt: "2017-06-12",
      stats: "14.2万引用",
      webUrl: "https://arxiv.org/abs/1706.03762",
      format: "pdf",
      isFolder: false,
      meta: [{ label: "编号", value: "1706.03762" }],
    };

    const n = normalizeCatalogItem(rich);
    expect(n.title).toBe("注意力就是你所需要的");
    expect(n.subtitle).toBe("Attention Is All You Need");
    expect(n.summary).toContain("Transformer");
    expect(n.reason).toBe("Transformer 架构开山之作");
    expect(n.badge).toBe("5★ 必读");
    expect(n.publishedAt).toBe("2017-06-12");
    expect(n.stats).toBe("14.2万引用");
    expect(n.webUrl).toBe("https://arxiv.org/abs/1706.03762");
    expect(n.meta).toEqual([{ label: "编号", value: "1706.03762" }]);
  });

  test("shortens folder labels and humanizes raw plugin paths", () => {
    expect(shortFolderLabel("今日前沿 · HuggingFace AI 论文热榜")).toBe("今日前沿");
    expect(shortFolderLabel("必读合集")).toBe("必读合集");
    expect(humanizeCatalogPath("curated:five-star", "Papers")).toBe("5 星核心必读");
    expect(humanizeCatalogPath("hf:daily", "Papers")).toBe("今日前沿");
    expect(humanizeCatalogPath("search:LLM", "Papers")).toBe("搜索：LLM");
  });

  test("matches imported shelf books by map, arXiv ID, or filename", () => {
    const shelfBooks = [
      {
        id: "book-1",
        title: "Attention Is All You Need",
        fileName: "Attention Is All You Need [1706.03762].pdf",
      } as BookItem,
      {
        id: "book-2",
        title: "GPT-1",
        fileName: "GPT1_2018.pdf",
      } as BookItem,
    ];

    expect(
      findMatchingShelfBook(
        { id: "arxiv:1706.03762", name: "Transformer", isFolder: false },
        shelfBooks,
        {},
      )?.id,
    ).toBe("book-1");

    expect(
      findMatchingShelfBook(
        { id: "gh-pdf:GPT1_2018.pdf", name: "GPT-1", isFolder: false },
        shelfBooks,
        {},
      )?.id,
    ).toBe("book-2");

    expect(
      findMatchingShelfBook(
        { id: "custom-99", name: "Custom", isFolder: false },
        shelfBooks,
        { "custom-99": "book-2" },
      )?.id,
    ).toBe("book-2");
  });

  test("formats copyable summary cleanly", () => {
    const text = formatCopyableSummary(
      {
        id: "arxiv:1706.03762",
        name: "GPT-1",
        subtitle: "无监督预训练",
        reason: "奠基之作",
        summary: "论文摘要",
        webUrl: "https://arxiv.org/abs/1706.03762",
        isFolder: false,
      },
      "论文库",
    );
    expect(text).toContain("GPT-1");
    expect(text).toContain("推荐理由：奠基之作");
    expect(text).toContain("来源：论文库");
  });

  test("decodes HTML entities and falls back to item.title cleanly", () => {
    expect(decodeHtmlEntities("(&#34;Raymond&#34; &amp; &lt;Co.&gt; &#x27;26)")).toBe(
      '("Raymond" & <Co.> \'26)',
    );
    const n = normalizeCatalogItem({
      id: "zlib-1",
      name: "",
      title: "百年孤独 &amp; 魔幻现实",
      summary: "(&#34;Raymond&#34; 校对版) 简介",
      author: "加西亚&#183;马尔克斯",
      rating: 4.9,
      gallery: ["https://cdn.example/p1.jpg", { url: "https://cdn.example/p2.jpg", caption: "目录 &amp; 序" }],
      actions: [{ label: "打开豆瓣", webUrl: "https://book.douban.com/1" }],
      actionLabel: "加入书架",
      isFolder: false,
    });
    expect(n.title).toBe("百年孤独 & 魔幻现实");
    expect(n.summary).toBe('("Raymond" 校对版) 简介');
    expect(n.authors).toBe("加西亚·马尔克斯");
    expect(n.rating).toBe("4.9");
    expect(n.gallery).toEqual([
      { url: "https://cdn.example/p1.jpg" },
      { url: "https://cdn.example/p2.jpg", caption: "目录 & 序" },
    ]);
    expect(n.actions).toEqual([{ label: "打开豆瓣", webUrl: "https://book.douban.com/1" }]);
    expect(n.actionLabel).toBe("加入书架");
  });

  test("resolves declarative catalog view config and legacy aliases", () => {
    const withCovers = [
      { id: "1", name: "A", coverUrl: "https://cdn/1.jpg", isFolder: false },
      { id: "2", name: "B", coverUrl: "https://cdn/2.jpg", isFolder: false },
    ];
    const autoCover = resolveCatalogViewConfig(undefined, undefined, "auto", undefined, withCovers);
    expect(autoCover.layout).toBe("grid");
    expect(autoCover.cardStyle).toBe("side-cover");

    const shelf = resolveCatalogViewConfig(
      { defaultLayout: "list", searchPlaceholder: "搜书名或 ISBN…" },
      undefined,
      "shelf",
      undefined,
      withCovers,
    );
    expect(shelf.layout).toBe("bookshelf");
    expect(shelf.coverAspect).toBe("book");
    expect(shelf.searchPlaceholder).toBe("搜书名或 ISBN…");

    const override = resolveCatalogViewConfig(
      { defaultLayout: "bookshelf", coverAspect: "book" },
      { layout: "editorial", coverAspect: "landscape", primaryActionLabel: "保存" },
      undefined,
      "搜专题…",
      withCovers,
    );
    expect(override.layout).toBe("list");
    expect(override.coverAspect).toBe("landscape");
    expect(override.cardStyle).toBe("top-cover");
    expect(override.searchPlaceholder).toBe("搜专题…");
    expect(override.primaryActionLabel).toBe("保存");
    expect(coverBoxFor("book", "grid-side")).toEqual({ width: 68, height: 96 });
  });

  test("merges lazy catalogDetail response without clobbering existing fields", () => {
    const base: PluginCatalogItem = {
      id: "zlib-42",
      name: "长安的荔枝",
      author: "马伯庸",
      coverUrl: "https://cdn.example/cover.jpg",
      isFolder: false,
    };
    const merged = mergeCatalogItemDetail(base, {
      summary: "大唐天宝十四年的荔枝转运故事。",
      coverUrl: "",
      rating: "4.8",
      variants: [
        { id: "v-epub", label: "EPUB", format: "epub", size: "1.2 MB" },
        { id: "v-pdf", label: "PDF", format: "pdf", size: "5.4 MB" },
      ],
      actions: [{ id: "by-author", label: "查同作者", actionId: "search-author", payload: { author: "马伯庸" } }],
      detailNotice: { tone: "info", text: "下载将消耗每日额度" },
    });
    expect(merged.name).toBe("长安的荔枝");
    expect(merged.coverUrl).toBe("https://cdn.example/cover.jpg");
    expect(merged.summary).toBe("大唐天宝十四年的荔枝转运故事。");
    expect(merged.rating).toBe("4.8");
    expect(merged.variants?.length).toBe(2);
    expect(merged.actions?.[0].actionId).toBe("search-author");
    expect(merged.detailNotice?.text).toBe("下载将消耗每日额度");

    const norm = normalizeCatalogItem(merged);
    expect(norm.variants.length).toBe(2);
    expect(norm.actions[0].actionId).toBe("search-author");
  });
});
