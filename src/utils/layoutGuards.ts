/**
 * [INPUT]: Pure numeric width/height values with zero external dependencies.
 * [OUTPUT]: exports hysteresisBelow and stabilizeHeight to prevent boundary-threshold layout flicker and 1px content-size oscillation loops.
 * [POS]: Shared layout guard helpers used by BookReaderWorkspace and AiChatPrimitives.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

/**
 * Returns a sticky boolean representing `value < threshold`, with a dead-zone
 * `[enterBelow, exitAtOrAbove)` so minor pixel jitter around a responsive
 * breakpoint never flips layout modes back and forth.
 */
export function hysteresisBelow(
  current: boolean,
  value: number,
  enterBelow: number,
  exitAtOrAbove: number
): boolean {
  if (!Number.isFinite(value) || value <= 0) return current;
  if (current) {
    return value < exitAtOrAbove;
  }
  return value < enterBelow;
}

/**
 * Suppresses sub-threshold height churn (e.g. 1px rounding bounce from native
 * multiline input `onContentSizeChange` callbacks).
 */
export function stabilizeHeight(
  current: number,
  next: number,
  minDelta = 2
): number {
  if (!Number.isFinite(next)) return current;
  if (Math.abs(next - current) < minDelta) return current;
  return next;
}
