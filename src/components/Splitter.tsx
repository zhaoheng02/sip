/**
 * [INPUT]: SIP_ACCENT 提供品牌橙。depends on nsh primitives (colorScheme, PanResponder, signal, Text, View)
 * [OUTPUT]: 单击不保存窄窗下的临时列宽。exports Splitter draggable vertical pane divider with symmetric 16px hit band (+ hitSlop), non-zero alpha fill for macOS AppKit cursor-rect priority, optional absolute overlay positioning, clean 1px/2px hairline hover feedback (no idle grip capsule), gesture termination lock, PanResponder double-tap reset, live drag ratio pill, onDragChange hook, and col-resize cursor
 * [POS]: Reusable column resizer used across SipShell (Sidebar/StreamList), ArticleReader (Inspector), BookReaderWorkspace (Inspector), ShelfNotes, and MediaWorkspace (Video/Companion Panel)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { activeThemePalette, SIP_ACCENT } from "../utils/tokens";
import { colorScheme, PanResponder, signal, Text, View } from "nsh";

export interface SplitterOverlaySpec {
  side: "left" | "right";
  offset: number;
  lineAt: "left" | "right" | "center";
}

export interface SplitterProps {
  /** Current width accessor of the target column */
  value: () => number;
  min: number;
  max: number | (() => number);
  defaultValue: number;
  /** "right" = splitter sits on right edge of column (drag right grows); "left" = sits on left edge (drag left grows) */
  edge: "left" | "right";
  /** Renders as an absolute overlay mounted last inside a relative parent so AppKit routes cursor rects & hover reliably */
  overlay?: () => SplitterOverlaySpec;
  /** Total workspace width accessor; shows live left/right percentage pill while dragging */
  totalWidth?: () => number;
  /** Accessibility label for the separator */
  accessibilityLabel?: string;
  /** Live update while dragging */
  onChange: (next: number) => void;
  /** Persisted commit on drag end or double-click reset */
  onCommit?: (next: number) => void;
  /** Called when drag starts (true) or ends/terminates (false) */
  onDragChange?: (dragging: boolean) => void;
  testID?: string;
}

export function Splitter(props: SplitterProps) {
  const dragging = signal(false);
  const hovered = signal(false);
  const liveWidth = signal(props.defaultValue);
  let active = false;
  let moved = false;
  let lastTapAt = 0;
  let startWidth = props.defaultValue;
  let lastWidth = props.defaultValue;

  const resolveMax = () => (typeof props.max === "function" ? props.max() : props.max);
  const clamp = (w: number) => Math.round(Math.min(resolveMax(), Math.max(props.min, w)));

  function finishDrag(allowTapReset: boolean, eventTime?: number) {
    if (!active) return;
    active = false;
    dragging.set(false);
    props.onDragChange?.(false);
    // 临时受限的列宽只在用户真正拖动后保存。
    if (lastWidth !== startWidth) {
      lastTapAt = 0;
      props.onCommit?.(lastWidth);
      return;
    }
    if (allowTapReset && !moved) {
      const now =
        typeof eventTime === "number" && Number.isFinite(eventTime) && eventTime > 0
          ? eventTime
          : Date.now();
      if (now - lastTapAt <= 400) {
        lastTapAt = 0;
        props.onChange(props.defaultValue);
        props.onCommit?.(props.defaultValue);
      } else {
        lastTapAt = now;
      }
    }
  }

  const pan = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => {
      active = true;
      moved = false;
      startWidth = props.value();
      lastWidth = startWidth;
      liveWidth.set(startWidth);
      dragging.set(true);
      props.onDragChange?.(true);
    },
    onPanResponderMove: (_e, g) => {
      if (Math.abs(g.dx) > 2) {
        moved = true;
        lastTapAt = 0;
      }
      const next = clamp(props.edge === "right" ? startWidth + g.dx : startWidth - g.dx);
      if (next !== lastWidth) {
        lastWidth = next;
        liveWidth.set(next);
        props.onChange(next);
      }
    },
    onPanResponderRelease: (e) => finishDrag(true, e?.timestamp),
    onPanResponderTerminate: (e) => finishDrag(false, e?.timestamp),
  });

  const palette = () => activeThemePalette(colorScheme());

  const outerStyle = () => {
    const ov = props.overlay?.();
    if (ov) {
      return {
        position: "absolute" as const,
        top: 0,
        bottom: 0,
        ...(ov.side === "left" ? { left: ov.offset } : { right: ov.offset }),
        width: 16,
        zIndex: 30,
        cursor: "col-resize" as const,
        backgroundColor: "rgba(0,0,0,0.01)",
      };
    }
    return {
      width: 16,
      marginLeft: -7,
      marginRight: -8,
      zIndex: 20,
      cursor: "col-resize" as const,
      position: "relative" as const,
      backgroundColor: "rgba(0,0,0,0.01)",
    };
  };

  const trackStyle = () => {
    const lineAt = props.overlay?.().lineAt ?? "center";
    if (lineAt === "left") {
      return { position: "absolute" as const, top: 0, bottom: 0, left: 0, width: 5, pointerEvents: "none" as const };
    }
    if (lineAt === "right") {
      return { position: "absolute" as const, top: 0, bottom: 0, right: 0, width: 5, pointerEvents: "none" as const };
    }
    return { position: "absolute" as const, top: 0, bottom: 0, left: 0, right: 0, pointerEvents: "none" as const };
  };

  const ratioLabel = () => {
    const total = props.totalWidth?.() ?? 0;
    if (total <= 0) return "";
    const targetPct = Math.max(1, Math.min(99, Math.round((liveWidth() / Math.max(1, total)) * 100)));
    const leftPct = props.edge === "left" ? 100 - targetPct : targetPct;
    const rightPct = 100 - leftPct;
    return `${leftPct}% / ${rightPct}%`;
  };

  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? "拖拽调整左右分栏比例，双击恢复默认宽度"}
      hitSlop={{ left: 3, right: 3 }}
      {...pan.panHandlers}
      onPress={(e) => {
        if (e.clickCount >= 2) {
          lastTapAt = 0;
          props.onChange(props.defaultValue);
          props.onCommit?.(props.defaultValue);
        }
      }}
      onMouseEnter={() => hovered.set(true)}
      onMouseMove={() => {
        if (!hovered() && !dragging()) hovered.set(true);
      }}
      onMouseLeave={() => hovered.set(false)}
      hoverStyle={{ cursor: "col-resize" }}
      style={outerStyle()}
      class="items-center justify-center"
    >
      <View style={trackStyle()} class="items-center justify-center">
        <View
          style={{
            width: 1,
            backgroundColor: palette().border,
            opacity: dragging() || hovered() ? 0 : 0.72,
            pointerEvents: "none",
          }}
          class="h-full"
        />
        <View
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            width: 2,
            backgroundColor: SIP_ACCENT.mark,
            opacity: dragging() ? 0.95 : hovered() ? 0.8 : 0,
            pointerEvents: "none",
          }}
        />
      </View>
      {dragging() && (props.totalWidth?.() ?? 0) > 0 ? (
        <View
          style={
            props.edge === "left"
              ? { position: "absolute", left: 16, zIndex: 30, pointerEvents: "none" }
              : { position: "absolute", right: 16, zIndex: 30, pointerEvents: "none" }
          }
          class="rounded-md border border-border bg-card px-2 py-1 shadow-md items-center justify-center"
        >
          <Text class="text-[11px] font-medium tabular-nums text-foreground whitespace-nowrap">
            {ratioLabel()}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
