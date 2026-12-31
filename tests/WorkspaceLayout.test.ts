/**
 * [INPUT]: workspaceLayout 伴读栏动态比例上限与自适应宽度函数。
 * [OUTPUT]: 验证电子书、文章与音视频伴读栏在宽窗、窄窗和布局未测量前（width=0）的边界计算，确认取消固定像素封顶并保留两侧最小可读宽度。
 * [POS]: 伴读栏自由拖拽比例的纯计算单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { describe, expect, test } from "nsh/test";
import {
  articleInspectorMax,
  BOOK_INSPECTOR_MIN,
  BOOK_READING_MIN,
  BOOK_WEBVIEW_GUTTER,
  bookInspectorMax,
  COMPANION_FALLBACK_MAX,
  COMPANION_MIN,
  fitArticleInspector,
  fitBookInspector,
  INSPECTOR_MIN,
  mediaCompanionMax,
  PLAYER_GUTTER,
  PLAYER_MIN,
  READING_MIN,
} from "../src/utils/workspaceLayout";

describe("workspaceLayout companion bounds", () => {
  test("宽窗取消 520/540/680 固定封顶，按可用宽度动态留出两侧最小空间", () => {
    expect(bookInspectorMax(1920)).toBe(1920 - BOOK_READING_MIN - BOOK_WEBVIEW_GUTTER - 1);
    expect(bookInspectorMax(1440)).toBe(1440 - BOOK_READING_MIN - BOOK_WEBVIEW_GUTTER - 1);
    expect(fitBookInspector(1440, 860)).toBe(860);

    expect(articleInspectorMax(1920)).toBe(1920 - READING_MIN - 1);
    expect(articleInspectorMax(1440)).toBe(1440 - READING_MIN - 1);
    expect(fitArticleInspector(1440, 780)).toBe(780);

    expect(mediaCompanionMax(1920)).toBe(1920 - PLAYER_MIN - PLAYER_GUTTER);
    expect(mediaCompanionMax(1440)).toBe(1440 - PLAYER_MIN - PLAYER_GUTTER);
  });

  test("窄窗夹紧到最小可读宽度，但不低于伴读栏下限", () => {
    expect(bookInspectorMax(690)).toBe(690 - BOOK_READING_MIN - BOOK_WEBVIEW_GUTTER - 1);
    expect(fitBookInspector(690, 900)).toBe(690 - BOOK_READING_MIN - BOOK_WEBVIEW_GUTTER - 1);
    expect(fitBookInspector(500, 900)).toBe(BOOK_INSPECTOR_MIN);
    expect(fitBookInspector(1280, 120)).toBe(BOOK_INSPECTOR_MIN);

    expect(articleInspectorMax(980)).toBe(980 - READING_MIN - 1);
    expect(fitArticleInspector(980, 900)).toBe(980 - READING_MIN - 1);
    expect(fitArticleInspector(600, 900)).toBe(INSPECTOR_MIN);
    expect(fitArticleInspector(1280, 100)).toBe(INSPECTOR_MIN);

    expect(mediaCompanionMax(980)).toBe(980 - PLAYER_MIN - PLAYER_GUTTER);
    expect(mediaCompanionMax(500)).toBe(COMPANION_MIN);
  });

  test("未测量前（width=0）回退到合理的默认上限", () => {
    expect(bookInspectorMax(0)).toBe(COMPANION_FALLBACK_MAX);
    expect(articleInspectorMax(0)).toBe(COMPANION_FALLBACK_MAX);
    expect(mediaCompanionMax(0)).toBe(COMPANION_FALLBACK_MAX);
    expect(fitBookInspector(0, 620)).toBe(620);
    expect(fitArticleInspector(0, 1000)).toBe(COMPANION_FALLBACK_MAX);
  });
});
