import { expect, test } from "nsh/test";
import { signal } from "nsh";
import {
  centeredHorizontalOffset,
  createHorizontalMenuScroll,
} from "../src/utils/horizontalMenuScroll";

function fakeScroll() {
  const calls: { x?: number; y?: number; animated?: boolean }[] = [];
  return {
    calls,
    node: {
      scrollTo(opts: { x?: number; y?: number; animated?: boolean }) {
        calls.push(opts);
      },
    } as any,
  };
}

test("centeredHorizontalOffset centers middle item and clamps edges", () => {
  expect(centeredHorizontalOffset({ x: 400, width: 80 }, 300, 1000)).toBe(290);
  expect(centeredHorizontalOffset({ x: 20, width: 60 }, 300, 1000)).toBe(0);
  expect(centeredHorizontalOffset({ x: 920, width: 80 }, 300, 1000)).toBe(700);
  expect(centeredHorizontalOffset({ x: 100, width: 60 }, 300, 240)).toBe(0);
});

test("createHorizontalMenuScroll snaps initially, animates on change, ignores manual drag", () => {
  const active = signal("b");
  const scroll = fakeScroll();
  const menu = createHorizontalMenuScroll(() => active());
  menu.scrollRef(scroll.node);
  menu.onViewportLayout({ bounds: { origin: { x: 0, y: 0 }, size: { width: 300, height: 36 } } });
  menu.onContentLayout({ bounds: { origin: { x: 0, y: 0 }, size: { width: 1000, height: 36 } } });
  menu.onItemLayout("a")({ bounds: { origin: { x: 0, y: 0 }, size: { width: 80, height: 36 } } });
  menu.onItemLayout("b")({ bounds: { origin: { x: 400, y: 0 }, size: { width: 80, height: 36 } } });
  expect(scroll.calls).toEqual([{ x: 290, animated: false }]);

  // Manual scroll never fights user dragging / wheel panning
  menu.onScroll({
    offset: { x: 60, y: 0 },
    contentSize: { width: 1000, height: 36 },
    size: { width: 300, height: 36 },
    zoomScale: 1,
  });
  expect(scroll.calls).toHaveLength(1);

  // Late item layout aligns once reported
  active.set("c");
  expect(scroll.calls).toHaveLength(1);
  menu.onItemLayout("c")({ bounds: { origin: { x: 700, y: 0 }, size: { width: 100, height: 36 } } });
  expect(scroll.calls).toEqual([
    { x: 290, animated: false },
    { x: 600, animated: true },
  ]);

  // Within 2px tolerance skips redundant scrollTo
  menu.onScrollEnd({ offset: { x: 601, y: 0 } });
  menu.onItemLayout("d")({ bounds: { origin: { x: 702, y: 0 }, size: { width: 96, height: 36 } } });
  active.set("d");
  expect(scroll.calls).toHaveLength(2);
});
