/**
 * [INPUT]: 依赖 src/store/study 与 src/utils/cueSentencing 纯函数。
 * [OUTPUT]: 验证时间映射、边播边点分段锚定、偏移微调及成句检测规则。
 * [POS]: 桌面端字幕自动/手动对齐与标点断句单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, test } from "nsh/test";
import {
  anchorTimeMap,
  effectiveOffset,
  formatOffset,
  nudgeTimeMap,
  playbackTime,
  toContentTime,
  type Timing,
} from "../src/store/study";
import { needsSentencing, sentenceSegments } from "../src/utils/cueSentencing";
import type { TranscriptSegment } from "../src/types";

test("toContentTime inverts playbackTime for offsets and piecewise maps", () => {
  const timing: Timing = {
    revision: "1",
    map: {
      method: "vad",
      pieces: [
        { refStart: 0, refEnd: 100, playStart: 4.5 },
        { refStart: 120, refEnd: 300, playStart: 144.5 },
      ],
    },
  };
  for (const ref of [0, 12.5, 80, 130, 250]) {
    const play = playbackTime(ref, timing);
    expect(Math.abs(toContentTime(play, timing) - ref) < 0.01).toBe(true);
  }
  expect(formatOffset(effectiveOffset(timing))).toBe("+4.5s");
  expect(formatOffset(effectiveOffset(timing, 150))).toBe("+24.5s");
});

test("anchorTimeMap creates exact positive, negative, and piecewise manual maps", () => {
  const pos = anchorTimeMap(undefined, 20, 25.5, 600);
  expect(pos.method).toBe("manual");
  expect(pos.pieces.length).toBe(1);
  expect(Math.abs(playbackTime(20, { revision: "1", map: pos }) - 25.5) < 0.01).toBe(true);

  const neg = anchorTimeMap(undefined, 20, 17, 600);
  expect(neg.pieces.length).toBe(1);
  expect(neg.pieces[0].playStart >= 0).toBe(true);
  expect(Math.abs(playbackTime(20, { revision: "1", map: neg }) - 17) < 0.01).toBe(true);

  // Piecewise: keep earlier piece before ref 100, re-anchor from ref 120 onward.
  const earlier: Timing = {
    revision: "1",
    map: { method: "manual", pieces: [{ refStart: 0, refEnd: 600, playStart: 2 }] },
  };
  const split = anchorTimeMap(earlier, 120, 135, 600);
  expect(split.pieces.length).toBe(2);
  expect(Math.abs(playbackTime(40, { revision: "1", map: split }) - 42) < 0.01).toBe(true);
  expect(Math.abs(playbackTime(120, { revision: "1", map: split }) - 135) < 0.01).toBe(true);
});

test("nudgeTimeMap shifts legacy offset and existing pieces cleanly", () => {
  const fromEmpty = nudgeTimeMap(undefined, -1.5, 300);
  expect(fromEmpty.pieces.length).toBe(1);
  expect(fromEmpty.pieces[0].playStart >= 0).toBe(true);
  expect(Math.abs(effectiveOffset({ revision: "1", map: fromEmpty }) - (-1.5)) < 0.01).toBe(true);

  const backToZero = nudgeTimeMap({ revision: "1", map: fromEmpty }, 1.5, 300);
  expect(backToZero.pieces.length).toBe(0);
});

test("needsSentencing detects unpunctuated auto-captions and skips clean ones", () => {
  const raw: TranscriptSegment[] = [
    { start: 0, end: 2, text: "so we started this project in" },
    { start: 2, end: 4, text: "twenty nineteen and honestly" },
    { start: 4, end: 6, text: "nobody cared about the" },
    { start: 6, end: 8, text: "first demo we built for" },
    { start: 8, end: 10, text: "our friends in the office" },
  ];
  expect(needsSentencing(raw)).toBe(true);

  const clean: TranscriptSegment[] = [
    { start: 0, end: 2.5, text: "So we started this project in 2019." },
    { start: 2.5, end: 5.0, text: "Honestly, nobody cared about it at first." },
    { start: 5.0, end: 7.5, text: "We kept shipping every single week." },
    { start: 7.5, end: 10.0, text: "Eventually people started asking questions." },
    { start: 10.0, end: 12.5, text: "That changed everything for our team." },
  ];
  expect(needsSentencing(clean)).toBe(false);
});

test("sentenceSegments preserves timing and speaker via mock model", async () => {
  const raw: TranscriptSegment[] = [
    { start: 0, end: 1.5, text: "hello world", speaker: "Host" },
    { start: 1.6, end: 3.0, text: "welcome back", speaker: "Host" },
  ];
  const res = await sentenceSegments(raw, async () =>
    JSON.stringify({ g: [{ e: 1, p: "Hello world, welcome back." }] }),
  );
  expect(res.stats.modelUnits).toBe(2);
  expect(res.segments.length).toBe(1);
  expect(res.segments[0].text).toBe("Hello world, welcome back.");
  expect(res.segments[0].start).toBe(0);
  expect(res.segments[0].end).toBe(3.0);
  expect(res.segments[0].speaker).toBe("Host");
});
