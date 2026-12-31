/**
 * [INPUT]: depends on expect/test from "nsh/test" and extractArticleInlineVideos, isDirectInlineVideoUrl from ../src/utils/articleVideos
 * [OUTPUT]: verifies multi-video RSS/clipping HTML extraction, poster URLs, relative resolution, entities, deduplication, and direct-video classification
 * [POS]: Automated regression suite for articles embedding more than one video element
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, test } from "nsh/test";
import {
  extractArticleInlineVideos,
  isDirectInlineVideoUrl,
} from "../src/utils/articleVideos";

test("extractArticleInlineVideos returns every explicit video in reading order", () => {
  const html = [
    '<p>intro</p><video src="https://cdn.example.com/one.mp4" poster="https://cdn.example.com/one.jpg"></video>',
    '<p>middle</p><video controls><source src="/media/two.mp4?token=a&amp;b=1" type="video/mp4"></video>',
    '<p>tail</p><video src="https://cdn.example.com/one.mp4"></video>',
    '<video src="javascript:alert(1)"></video>',
    '<video src="data:video/mp4;base64,AAAA"></video>',
  ].join("");
  const videos = extractArticleInlineVideos(html, "https://example.com/posts/1");
  expect(videos).toEqual([
    { url: "https://cdn.example.com/one.mp4", poster: "https://cdn.example.com/one.jpg" },
    { url: "https://example.com/media/two.mp4?token=a&b=1", poster: null },
  ]);
});

test("extractArticleInlineVideos ignores ordinary links, images, and empty video tags", () => {
  const html = [
    '<p><a href="https://cdn.example.com/page.mp4">link</a></p>',
    '<img src="https://cdn.example.com/photo.jpg">',
    "<video controls></video>",
    "<video></video>",
  ].join("");
  expect(extractArticleInlineVideos(html, "https://example.com/")).toEqual([]);
  expect(extractArticleInlineVideos("", "https://example.com/")).toEqual([]);
});

test("isDirectInlineVideoUrl keeps local clips and explicit video URLs playable inline", () => {
  expect(isDirectInlineVideoUrl("http://127.0.0.1:54321/vault-asset/video-01.mp4", "obsidian")).toBe(true);
  expect(isDirectInlineVideoUrl("https://cdn.example.com/clip.webm?token=1", "personal")).toBe(true);
  expect(isDirectInlineVideoUrl("https://www.youtube.com/watch?v=abc", "personal")).toBe(false);
  expect(isDirectInlineVideoUrl("", "personal")).toBe(false);
});
