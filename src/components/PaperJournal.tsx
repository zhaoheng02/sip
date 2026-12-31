/**
 * [INPUT]: PluginCatalogView 提供检索状态、论文和书架匹配。NSH 绘制图集与轨道。
 * [OUTPUT]: DailyCover、PaperList、PaperWait 绘制热榜、双语论文与可退出的等待视图。
 * [POS]: 只读插件返回的顺序和指标。目录请求、导入与详情由宿主执行。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Animated, AnimatedValue, Canvas, cleanup, reduceMotion, signal, Text, View } from "nsh";
import daybreak from "../../assets/plugin-daily.webp";
import type { PluginCatalogItem } from "../types";
import type { NormalizedCatalogItem } from "../utils/pluginCatalogFormat";
import { resolveFontFamily } from "../utils/fonts";
import { t } from "../utils/i18n";
import { sipButtonTransition } from "../utils/motion";
import { BookOpen, Heart, Ico, Plus } from "./Icons";
import { SipButton } from "./SipButton";

export function DailyCover() {
  return (
    <View testID="paper-daily" class="relative rounded-xl overflow-hidden justify-center gap-1 px-6"
      style={{ height: 106, backgroundColor: "#081539" }}>
      <Canvas class="absolute inset-0" draw={(c, bounds) => {
        const width = bounds.width;
        const w = Math.min(560, width);
        const x = width - w;
        c.drawImage(daybreak, x, (106 - w / 3) / 2, w, w / 3);
        const fade = c.createLinearGradient(x, 0, x + w * 0.55, 0);
        fade.addColorStop(0, "#081539");
        fade.addColorStop(1, "rgba(8,21,57,0)");
        c.fillStyle = fade;
        c.fillRect(x, 0, w * 0.55, 106);
      }} />
      <Text class="text-[10.5px] font-semibold tracking-widest" style={{ color: "#FFB568" }}>HUGGING FACE   /   DAILY PAPERS</Text>
      <Text class="text-white font-bold text-[25px]" style={{ fontFamily: resolveFontFamily("Noto Serif SC") }}>
        {t("plugins.paperDaily")}
      </Text>
    </View>
  );
}

// 纸飞机绕过太阳。周期只表示等待，不模拟任务进度。
function PaperOrbit() {
  const phase = new AnimatedValue(0);
  const orbit = Animated.loop(Animated.keyframes(phase, { keyframes: [0, 1], duration: 3800, iterations: 1 }));
  if (!reduceMotion()) void orbit.start();
  cleanup(() => orbit.stop());
  const angle = phase.interpolate({ inputRange: [0, 1], outputRange: [0, Math.PI * 2] });
  return <Canvas style={{ width: 72, height: 72 }} draw={c => {
    c.translate(36, 36);
    c.fillStyle = "#0F2147";
    c.beginPath(); c.arc(0, 0, 36, 0, 2 * Math.PI); c.fill();
    c.strokeStyle = "#8495C3";
    c.lineWidth = 0.8;
    c.beginPath(); c.arc(0, 0, 24, 0, Math.PI * 2); c.stroke();
    c.fillStyle = "#FF781D";
    c.beginPath(); c.arc(0, 0, 12, 0, Math.PI * 2); c.fill();
    c.rotate(angle);
    c.translate(0, -24);
    c.fillStyle = "#FFEFCE";
    c.beginPath(); c.moveTo(-8, -7); c.lineTo(10, 0); c.lineTo(-8, 7); c.lineTo(-4, 0); c.fill();
    c.fillStyle = "#E7AD61";
    c.beginPath(); c.moveTo(-4, 0); c.lineTo(10, 0); c.lineTo(-8, 7); c.fill();
  }} />;
}

export function PaperWait(p: {
  since: () => number;
  label: () => string;
  compact: () => boolean;
  stop: () => void;
}) {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1000);
  cleanup(() => clearInterval(timer));
  const elapsed = () => Math.max(0, Math.floor((now() - p.since()) / 1000));
  return (
    <View testID="paper-wait" class="gap-2">
      <View class="flex-row items-center flex-wrap gap-4 py-3">
        <PaperOrbit />
        <View class="flex-1 min-w-[180px] gap-1.5">
          <Text class="text-[15px] font-semibold text-foreground line-clamp-2">{p.label()}</Text>
          <Text class="text-[12.5px] text-muted-foreground leading-[19px] tabular-nums">
            {elapsed() < 1 ? t("plugins.paperStarting") : t(p.compact() ? "plugins.paperUpdating" : elapsed() >= 8 ? "plugins.paperSlow" : "plugins.paperWaiting",
              { seconds: elapsed() })}
          </Text>
        </View>
        <SipButton testID="paper-stop" label={t("plugins.paperStop")} variant="secondary" size="sm" onPress={p.stop} />
      </View>
      <If when={!p.compact()}>
        {[78, 63, 87, 69].map(length => (
          <View class="flex-row items-start gap-5 py-5 border-t border-border/60">
            <View class="w-8 h-8 rounded-full bg-muted" />
            <View class="flex-1 gap-3">
              <View class="h-4 rounded bg-muted" style={{ width: `${length}%` as const }} />
              <View class="h-2.5 rounded bg-muted/70" style={{ width: `${length + 8}%` as const }} />
              <View class="h-2.5 rounded bg-muted/70 w-1/3" />
            </View>
          </View>
        ))}
      </If>
    </View>
  );
}

export function PaperList(p: {
  items: () => PluginCatalogItem[];
  normal: (item: PluginCatalogItem) => NormalizedCatalogItem;
  rank: (item: PluginCatalogItem) => number;
  selected: (item: PluginCatalogItem) => boolean;
  busy: (item: PluginCatalogItem) => boolean;
  saved: (item: PluginCatalogItem) => boolean;
  inspect: (item: PluginCatalogItem) => void;
  open: (item: PluginCatalogItem) => void;
  add: (item: PluginCatalogItem) => void;
}) {
  const serif = resolveFontFamily("Noto Serif SC");
  return <View>
    <Each of={p.items()}>
      {item => {
        const n = () => p.normal(item());
        const rank = () => p.rank(item());
        const byline = () => [n().authors, n().publishedAt, ...n().tags.slice(0, 2)].filter(Boolean).join("   ·   ");
        return (
          <View class={`flex-row items-start gap-3 py-4 px-2 border-b border-border/65 ${p.selected(item()) ?
            "bg-blue-500/10" : "hover:bg-muted/45"}`} style={sipButtonTransition()}>
            <View role="button" testID={`catalog-item-${item().id}`} accessibilityLabel={n().title}
              class="flex-row flex-1 min-w-0 items-start gap-3" style={{ cursor: "pointer" }} onPress={() => p.inspect(item())}>
              <View class="items-center shrink-0 w-[44px] gap-1">
                <Text class={`text-[23px] font-bold tabular-nums ${rank() <= 3 ? "text-orange-700 dark:text-orange-300" : "text-muted-foreground/75"}`}
                  style={{ fontFamily: serif }}>{String(rank()).padStart(2, "0")}</Text>
              </View>
              <View class="flex-1 min-w-0 gap-1">
                <Text class="text-[17px] font-semibold leading-[25px] text-foreground line-clamp-2">{n().title}</Text>
                <If when={!!n().subtitle && n().subtitle !== n().title}>
                  <Text class="text-[12.5px] leading-[18px] text-muted-foreground line-clamp-1">{n().subtitle}</Text>
                </If>
                <If when={Boolean(n().reason || n().summary)}>
                  <Text class="text-[13.5px] leading-[21px] text-foreground/85 line-clamp-2">{n().reason || n().summary}</Text>
                </If>
                <View class="flex-row items-center gap-3 pt-1">
                  <If when={Boolean(n().stats)}>
                    <View class="flex-row items-center gap-1">
                      <If when={/赞|讚|likes?|votes?/i.test(n().stats)}>
                        <Ico icon={Heart} size={12} class="text-orange-700 dark:text-orange-300" />
                      </If>
                      <Text class="text-[11.5px] font-medium text-orange-700 dark:text-orange-300">{n().stats}</Text>
                    </View>
                  </If>
                  <If when={Boolean(n().badge)}>
                    <Text class="text-[11.5px] font-semibold text-orange-700 dark:text-orange-300">{n().badge}</Text>
                  </If>
                  <Text class="text-[11.5px] text-muted-foreground flex-1 min-w-0 line-clamp-1">{byline()}</Text>
                </View>
              </View>
            </View>
            <If when={p.saved(item())} else={
              <If when={item().supported !== false}>
                <SipButton testID={`catalog-row-import-${item().id}`} variant="ghost" size="sm" icon={Plus}
                  label={t("plugins.catalog.importShort")} loading={() => p.busy(item())} onPress={() => p.add(item())} />
              </If>
            }>
              <SipButton testID={`catalog-row-read-${item().id}`} variant="secondary" size="sm" icon={BookOpen}
                label={t("plugins.catalog.readShort")} onPress={() => p.open(item())} />
            </If>
          </View>
        );
      }}
    </Each>
  </View>;
}
