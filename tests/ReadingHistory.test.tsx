/**
 * [INPUT]: ReadingHistory.tsx harness and nsh/test open/expect/test
 * [OUTPUT]: End-to-end UI tests for ReadingHistoryPane (all modalities, unfinished toggle, kind filter, search, remove item, stable order)
 * [POS]: Component test suite verifying Desktop「最近浏览」without touching real user libraries
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

test("renders mixed history, filters, searches, preserves order, and removes item", async () => {
  using app = await open("./ReadingHistory.tsx", {
    platform: "macos",
    locale: "zh-CN",
  });
  await app.setViewport(760, 640);

  await app.waitFor("id:history-row-article:a1");
  expect(app.shows("id:history-row-podcast:p1")).toBe(true);
  expect(app.shows("id:history-row-video:v1")).toBe(true);
  expect(app.shows("id:history-row-book:b1")).toBe(true);

  await app.press("id:history-unfinished-toggle");
  await app.waitUntil(() => !app.shows("id:history-row-video:v1"));
  expect(app.shows("id:history-row-article:a1")).toBe(true);
  await app.press("id:history-unfinished-toggle");
  await app.waitFor("id:history-row-video:v1");

  await app.press("id:history-filter-podcast");
  await app.waitUntil(() => !app.shows("id:history-row-article:a1"));
  expect(app.shows("id:history-row-podcast:p1")).toBe(true);
  await app.press("id:history-filter-all");
  await app.waitFor("id:history-row-article:a1");

  await app.type("id:history-search-input", "spacex");
  await app.waitUntil(() => !app.shows("id:history-row-podcast:p1"));
  expect(app.shows("id:history-row-article:a1")).toBe(true);
  await app.press("id:history-search-clear");
  await app.waitFor("id:history-row-podcast:p1");

  await app.press("id:history-remove-article:a1");
  await app.waitUntil(() => !app.shows("id:history-row-article:a1"));
  expect(app.shows("id:history-row-podcast:p1")).toBe(true);
  expect(app.texts("id:history-order-debug")[0]).toBe("podcast:p1,video:v1,book:b1");
});
