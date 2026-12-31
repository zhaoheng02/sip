/**
 * [INPUT]: bookStore helpers (resolveBookReadMode, DEFAULT_BOOK_APPEARANCE) and selection.bookPassage.
 * [OUTPUT]: Verifies default readMode stays paginated, per-book overrides resolve cleanly without mutating defaults, and bookPassage saves structured anchorJson for PDF and EPUB highlights.
 * [POS]: Unit test suite for ebook reading mode persistence and highlight anchor payloads.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { describe, expect, test } from "nsh/test";
import { DEFAULT_BOOK_APPEARANCE, resolveBookReadMode } from "../src/store/bookStore";
import { bookPassage } from "../src/store/selection";
import type { BookItem } from "../src/types";

const sampleBook: BookItem = {
  id: "book-1",
  filePath: "/tmp/book-1.epub",
  fileName: "book-1.epub",
  format: "epub",
  fileSize: 1024,
  fileHash: "abc",
  title: "Sample Book",
  author: "Author",
  language: "zh-CN",
  status: "reading",
  progressFraction: 0.2,
  lastCfi: "",
  lastPage: 1,
  totalPages: 10,
  currentChapter: "第一章",
  readingSeconds: 0,
  isStarter: false,
  linkedOnly: false,
  sourceTag: "local",
  addedAt: 1,
  lastReadAt: 2,
  highlightCount: 0,
};

describe("ebook readMode and highlight anchors", () => {
  test("defaults to paginated and respects per-book overrides", () => {
    expect(DEFAULT_BOOK_APPEARANCE.readMode).toBe("paginated");
    const app = {
      ...DEFAULT_BOOK_APPEARANCE,
      readMode: "paginated" as const,
      bookReadModes: { "book-scroll": "scroll" as const, "book-paged": "paginated" as const },
    };
    expect(resolveBookReadMode(app, "book-scroll")).toBe("scroll");
    expect(resolveBookReadMode(app, "book-paged")).toBe("paginated");
    expect(resolveBookReadMode(app, "book-unknown")).toBe("paginated");

    const scrollDefault = { ...app, readMode: "scroll" as const };
    expect(resolveBookReadMode(scrollDefault, "book-paged")).toBe("paginated");
    expect(resolveBookReadMode(scrollDefault, "book-unknown")).toBe("scroll");
  });

  test("bookPassage emits structured anchorJson for PDF rects and EPUB CFIs", () => {
    const pdfPassage = bookPassage(
      { ...sampleBook, format: "pdf" },
      {
        text: "Selected PDF quote",
        sentence: "Before Selected PDF quote After",
        contextBefore: "Before",
        contextAfter: "After",
        cfi: "pdf-page:3",
        page: 3,
        pdfRects: [{ x: 0.1, y: 0.2, width: 0.5, height: 0.03 }],
      },
      "第 3 页"
    );
    const pdfAnchor = JSON.parse(pdfPassage.quote.anchorJson || "{}");
    expect(pdfAnchor.schema).toBe("sip-pdf-v1");
    expect(pdfAnchor.page).toBe(3);
    expect(pdfAnchor.rects).toEqual([{ x: 0.1, y: 0.2, width: 0.5, height: 0.03 }]);
    expect(pdfAnchor.prefix).toBe("Before");
    expect(pdfAnchor.suffix).toBe("After");

    const epubPassage = bookPassage(
      sampleBook,
      {
        text: "Selected EPUB quote",
        sentence: "Before Selected EPUB quote After",
        contextBefore: "Before",
        contextAfter: "After",
        cfi: "epubcfi(/6/2!/4/2,/1:0,/1:19)",
        page: 1,
      },
      "第一章"
    );
    const epubAnchor = JSON.parse(epubPassage.quote.anchorJson || "{}");
    expect(epubAnchor.schema).toBe("sip-epub-v1");
    expect(epubAnchor.cfi).toBe("epubcfi(/6/2!/4/2,/1:0,/1:19)");
    expect(epubAnchor.exact).toBe("Selected EPUB quote");
  });
});
