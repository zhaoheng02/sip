/**
 * [INPUT]: NSH cleanup/effect/reduceMotion/ScrollRef 与 layout 事件。
 * [OUTPUT]: centeredHorizontalOffset 纯函数与 createHorizontalMenuScroll 横滑菜单定位控制器。
 * [POS]: 供所有桌面端横滑选择菜单复用；选中项变化时平滑居中并按边界钳制，不打断用户手势/滚轮拖动。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, effect, reduceMotion, type Bounds, type Point, type ScrollEvent, type ScrollRef } from "nsh";

export type HorizontalItemFrame = { x: number; width: number };

export function centeredHorizontalOffset(
  item: HorizontalItemFrame,
  viewportWidth: number,
  contentWidth: number,
): number {
  const maxScroll = Math.max(0, contentWidth - viewportWidth);
  if (maxScroll <= 0 || viewportWidth <= 0) return 0;
  const target = item.x + item.width / 2 - viewportWidth / 2;
  return Math.max(0, Math.min(maxScroll, Math.round(target)));
}

export function createHorizontalMenuScroll(
  activeKey: () => string,
  opts?: { animated?: () => boolean },
) {
  let scrollEl: ScrollRef | undefined;
  let viewportWidth = 0;
  let contentWidth = 0;
  let scrollX = 0;
  const frames = new Map<string, HorizontalItemFrame>();
  let hasAligned = false;
  let lastAlignedKey: string | undefined;
  let pendingAlign = false;
  let pendingAnimated = false;

  function tryAlign(key: string, animated: boolean) {
    if (!key || !scrollEl || viewportWidth <= 0 || contentWidth <= 0) return;
    const frame = frames.get(key);
    if (!frame) return;
    const target = centeredHorizontalOffset(frame, viewportWidth, contentWidth);
    if (!hasAligned || Math.abs(target - scrollX) > 2) {
      scrollEl.scrollTo({ x: target, animated });
      scrollX = target;
    }
    hasAligned = true;
    lastAlignedKey = key;
    pendingAlign = false;
  }

  effect(() => {
    const key = activeKey();
    if (!key) return;
    if (key === lastAlignedKey && !pendingAlign) return;
    const shouldAnimate =
      hasAligned && !reduceMotion() && (opts?.animated ? opts.animated() : true);
    pendingAlign = true;
    pendingAnimated = shouldAnimate;
    tryAlign(key, shouldAnimate);
  });

  cleanup(() => {
    scrollEl = undefined;
    frames.clear();
  });

  return {
    scrollRef(node: ScrollRef | undefined) {
      scrollEl = node;
      if (node && pendingAlign) tryAlign(activeKey(), pendingAnimated);
    },
    onViewportLayout(e: { bounds: Bounds }) {
      const next = e.bounds.size.width;
      if (next > 0) viewportWidth = next;
      if (pendingAlign) tryAlign(activeKey(), pendingAnimated);
    },
    onContentLayout(e: { bounds: Bounds }) {
      const next = e.bounds.size.width;
      if (next > 0) contentWidth = next;
      if (pendingAlign) tryAlign(activeKey(), pendingAnimated);
    },
    onScroll(e: ScrollEvent) {
      scrollX = Math.max(0, e.offset.x);
      if (e.size.width > 0) viewportWidth = e.size.width;
      if (e.contentSize.width > 0) contentWidth = e.contentSize.width;
    },
    onScrollEnd(e: { offset: Point }) {
      scrollX = Math.max(0, e.offset.x);
    },
    onItemLayout(key: string) {
      return (e: { bounds: Bounds }) => {
        frames.set(key, { x: e.bounds.origin.x, width: e.bounds.size.width });
        if (pendingAlign && key === activeKey()) {
          tryAlign(key, pendingAnimated);
        }
      };
    },
  };
}
