import { expect, test } from "nsh/test";
import { hysteresisBelow, stabilizeHeight } from "../src/utils/layoutGuards";

test("hysteresisBelow holds state across dead-zone to prevent boundary flicker", () => {
  // Composer compactModel: enter below 212, exit at or above 226
  expect(hysteresisBelow(false, 220, 212, 226)).toBe(false);
  expect(hysteresisBelow(false, 213, 212, 226)).toBe(false);
  expect(hysteresisBelow(false, 211, 212, 226)).toBe(true);
  expect(hysteresisBelow(true, 218, 212, 226)).toBe(true);
  expect(hysteresisBelow(true, 225, 212, 226)).toBe(true);
  expect(hysteresisBelow(true, 226, 212, 226)).toBe(false);

  // Reader compactFooter: enter below 492, exit at or above 512
  expect(hysteresisBelow(false, 500, 492, 512)).toBe(false);
  expect(hysteresisBelow(false, 491, 492, 512)).toBe(true);
  expect(hysteresisBelow(true, 505, 492, 512)).toBe(true);
  expect(hysteresisBelow(true, 512, 492, 512)).toBe(false);

  // Non-positive or non-finite layout measurements preserve current state
  expect(hysteresisBelow(true, 0, 212, 226)).toBe(true);
  expect(hysteresisBelow(false, NaN, 212, 226)).toBe(false);
});

test("stabilizeHeight suppresses 1px oscillation", () => {
  expect(stabilizeHeight(40, 41, 2)).toBe(40);
  expect(stabilizeHeight(40, 39, 2)).toBe(40);
  expect(stabilizeHeight(40, 42, 2)).toBe(42);
  expect(stabilizeHeight(40, 38, 2)).toBe(38);
  expect(stabilizeHeight(40, NaN, 2)).toBe(40);
});
