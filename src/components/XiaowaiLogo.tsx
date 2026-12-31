/**
 * [INPUT]: appIcons 提供当前应用图标与鲜橘歪头猫资源；store/xiaowai 提供 openXiaowai 与 xiaowaiNotice；nsh 提供原生动画、Canvas 与减少动态效果偏好。
 * [OUTPUT]: XiaowaiLogo 将侧栏顶部标志变为有无障碍标签的主助理入口；静默时遵循当前图标，有新发现时切为鲜橘猫并播放一次性歪头探出与眨眼，随后保持静态气泡提示。
 * [POS]: 供 SidebarHeader（22pt）与折叠态 Sidebar 图标栏（24pt）共用，不改变原有布局、不挤压导航、不自动弹窗。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  Animated,
  AnimatedValue,
  Canvas,
  cleanup,
  colorScheme,
  effect,
  Image,
  Path2D,
  reduceMotion,
  signal,
  View,
} from "nsh";
import { activeMark, marks } from "../store/appIcons";
import { openXiaowai, noticeKey, xiaowaiNotice } from "../store/xiaowai";
import { t } from "../utils/i18n";
import { sipButtonTransition, sipIconPressStyle } from "../utils/motion";
import { activeThemePalette } from "../utils/tokens";
import { SipTooltip, type SipTooltipProps } from "./SipTooltip";

const PEEK_DURATION_MS = 760;
const BUBBLE_DURATION_MS = 540;
const CAT_FUR_COLOR = "#211C25";
const CAT_EYE_COLOR = "#FFF0BD";
const CAT_TILT_RAD = (-14 * Math.PI) / 180;

let cachedPaths: {
  leftBlink: Path2D;
  rightBlink: Path2D;
  bubble: Path2D;
} | null = null;

function getVectorPaths() {
  if (!cachedPaths) {
    cachedPaths = {
      leftBlink: new Path2D("M 20 67 Q 31 59 42 67"),
      rightBlink: new Path2D("M 58 67 Q 69 59 80 67"),
      bubble: new Path2D(
        "M 4.6 1.0 L 8.4 1.0 A 3.6 3.6 0 0 1 8.4 8.2 L 4.8 8.2 Q 3.1 9.6 1.6 9.9 Q 2.4 8.6 2.2 7.3 A 3.6 3.6 0 0 1 4.6 1.0 Z"
      ),
    };
  }
  return cachedPaths;
}

// 同一轮通知期间切换侧栏折叠/展开不重复播放进场动作。
let animatedNotice: string | undefined;

export interface XiaowaiLogoProps {
  size: number;
  testID: string;
  tooltipPlacement?: SipTooltipProps["placement"];
  tooltipAlign?: SipTooltipProps["align"];
  onAfterOpen?: () => void;
}

export function XiaowaiLogo(props: XiaowaiLogoProps) {
  const sz = props.size;
  const peek = new AnimatedValue(0);
  const bubble = new AnimatedValue(xiaowaiNotice() ? 1 : 0);
  const blinking = signal(false);

  let peekAnim: ReturnType<typeof Animated.timing> | null = null;
  let bubbleAnim: ReturnType<typeof Animated.timing> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  function stopAnimations() {
    peekAnim?.stop();
    peekAnim = null;
    bubbleAnim?.stop();
    bubbleAnim = null;
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  effect(() => {
    const hasNotice = xiaowaiNotice();
    const still = reduceMotion();

    if (!hasNotice) {
      stopAnimations();
      blinking.set(false);
      peek.set(0);
      bubble.set(0);
      return;
    }

    const key = noticeKey();
    const shouldAnimate = !still && key !== animatedNotice;
    animatedNotice = key;

    if (!shouldAnimate) {
      stopAnimations();
      blinking.set(false);
      peek.set(0);
      bubble.set(1);
      return;
    }


    stopAnimations();
    peek.set(0);
    bubble.set(0);
    blinking.set(true);

    peekAnim = Animated.timing(peek, {
      toValue: 1,
      duration: PEEK_DURATION_MS,
      easing: "linear",
    });
    bubbleAnim = Animated.timing(bubble, {
      toValue: 1,
      duration: BUBBLE_DURATION_MS,
      easing: "linear",
    });

    void peekAnim.start();
    void bubbleAnim.start();

    settleTimer = setTimeout(() => {
      settleTimer = null;
      blinking.set(false);
    }, PEEK_DURATION_MS + 40);
  });

  cleanup(stopAnimations);

  const translateX = peek.interpolate({
    inputRange: [0, 0.16, 0.36, 0.56, 0.78, 1],
    outputRange: [0, 1.4, 0.8, 1.0, 0.3, 0],
    extrapolate: "clamp",
  });
  const translateY = peek.interpolate({
    inputRange: [0, 0.16, 0.36, 0.56, 0.78, 1],
    outputRange: [0, -2.4, -1.4, -1.8, -0.4, 0],
    extrapolate: "clamp",
  });
  const rotate = peek.interpolate({
    inputRange: [0, 0.18, 0.38, 0.6, 0.8, 1],
    outputRange: [0, 9, -6, 4.5, -1.5, 0],
    extrapolate: "clamp",
  });
  const scale = peek.interpolate({
    inputRange: [0, 0.18, 0.4, 0.62, 0.82, 1],
    outputRange: [1, 1.08, 1.03, 1.05, 1.01, 1],
    extrapolate: "clamp",
  });
  const blinkAlpha = peek.interpolate({
    inputRange: [0, 0.34, 0.41, 0.53, 0.61, 1],
    outputRange: [0, 0, 1, 1, 0, 0],
    extrapolate: "clamp",
  });

  const bubbleScale = bubble.interpolate({
    inputRange: [0, 0.44, 0.78, 1],
    outputRange: [0.45, 0.45, 1.1, 1],
    extrapolate: "clamp",
  });
  const bubbleOpacity = bubble.interpolate({
    inputRange: [0, 0.44, 0.62, 1],
    outputRange: [0, 0, 1, 1],
    extrapolate: "clamp",
  });

  const label = () => (xiaowaiNotice() ? t("xiaowai.notice") : t("xiaowai.open"));
  const iconSrc = () => (xiaowaiNotice() ? marks.orange : activeMark());

  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={label()}
      tooltip={
        <SipTooltip
          label={label}
          placement={props.tooltipPlacement ?? "bottom"}
          align={props.tooltipAlign}
        />
      }
      onPress={() => {
        openXiaowai();
        props.onAfterOpen?.();
      }}
      activeStyle={sipIconPressStyle(false)}
      class="relative items-center justify-center rounded-[5px] hover:opacity-90"
      style={{
        width: sz,
        height: sz,
        flexShrink: 0,
        cursor: "pointer",
        ...sipButtonTransition(),
      }}
    >
      <View
        class="relative items-center justify-center"
        style={{
          width: sz,
          height: sz,
          pointerEvents: "none",
          transform: [{ translateX }, { translateY }, { rotate }, { scale }],
        }}
      >
        <Image src={iconSrc()} style={{ width: sz, height: sz }} />
        <If when={blinking()}>
          <Canvas
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: sz,
              height: sz,
              pointerEvents: "none",
            }}
            draw={(cx) => {
              cx.save();
              cx.globalAlpha = blinkAlpha;
              cx.scale(sz / 100, sz / 100);
              cx.translate(6, 4);
              cx.translate(50, 60);
              cx.rotate(CAT_TILT_RAD);
              cx.translate(-50, -60);

              cx.fillStyle = CAT_FUR_COLOR;
              cx.beginPath();
              cx.ellipse(31, 65, 14.8, 16, 0, 0, Math.PI * 2);
              cx.fill();
              cx.beginPath();
              cx.ellipse(69, 65, 14.8, 16, 0, 0, Math.PI * 2);
              cx.fill();

              const paths = getVectorPaths();
              cx.strokeStyle = CAT_EYE_COLOR;
              cx.lineWidth = 4.4;
              cx.lineCap = "round";
              cx.stroke(paths.leftBlink);
              cx.stroke(paths.rightBlink);
              cx.restore();
            }}
          />
        </If>
      </View>

      <If when={xiaowaiNotice()}>
        <View
          testID={`${props.testID}-notice`}
          style={{
            position: "absolute",
            top: -3.5,
            right: -4,
            width: 13.5,
            height: 11.5,
            pointerEvents: "none",
            opacity: bubbleOpacity,
            transform: [{ scale: bubbleScale }],
          }}
        >
          <Canvas
            style={{ width: 13.5, height: 11.5 }}
            draw={(cx) => {
              const pal = activeThemePalette();
              const isDark = colorScheme() === "dark";
              const bodyFill = isDark ? "#FFF4D6" : CAT_FUR_COLOR;
              const dotFill = isDark ? CAT_FUR_COLOR : CAT_EYE_COLOR;
              const paths = getVectorPaths();

              cx.save();
              cx.lineJoin = "round";
              cx.lineCap = "round";
              cx.strokeStyle = pal.list;
              cx.lineWidth = 2.1;
              cx.stroke(paths.bubble);
              cx.fillStyle = bodyFill;
              cx.fill(paths.bubble);

              cx.fillStyle = dotFill;
              for (const x of [4.1, 6.5, 8.9]) {
                cx.beginPath();
                cx.arc(x, 4.6, 0.85, 0, Math.PI * 2);
                cx.fill();
              }
              cx.restore();
            }}
          />
        </View>
      </If>
    </View>
  );
}
