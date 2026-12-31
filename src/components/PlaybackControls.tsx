/**
 * [INPUT]: 读取播放器时间、音量与速率。Popup 挂在窗口根层。
 * [OUTPUT]: 进度不可用时禁用定位。统一 PLAYBACK_RATES（0.5×–3.0×）、normalizeRate/stepRate/clampAudioPlayerRate/formatRate、带 0.05× 步进与 2×4 预设菜单的 RateMenu、VolumeMenu 和 SeekBar。拖动只在松开时定位一次。
 * [POS]: 节目、精读、悬浮播控、设置与有声书共用速率菜单。主播放器和桌面字幕共用静音按钮。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, PanResponder, signal, Text, View } from "nsh";
import { t } from "../utils/i18n";
import { SIP_ACCENT } from "../utils/tokens";
import { Ico, Minus, Plus, Volume2, VolumeX } from "./Icons";
import { Popup, popupAnchor, SipPopoverCard } from "./Popup";
import { SipTooltip } from "./SipTooltip";

export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3] as const;
export const LEARNER_LISTENING_RATES = [0.8, 0.9] as const;
export const MEDIA_RATES: readonly number[] = PLAYBACK_RATES;
export const READ_RATES: readonly number[] = PLAYBACK_RATES;
export const MIN_PLAYBACK_RATE = 0.5;
export const MAX_PLAYBACK_RATE = 3.0;
export const PLAYBACK_RATE_STEP = 0.05;

export function normalizeRate(r: number, fallback = 1): number {
  const raw = Number.isFinite(r) ? r : fallback;
  const clamped = Math.max(MIN_PLAYBACK_RATE, Math.min(MAX_PLAYBACK_RATE, raw));
  return Number((Math.round(clamped * 20) / 20).toFixed(2));
}

export function stepRate(current: number, delta: -1 | 1): number {
  return normalizeRate(normalizeRate(current) + delta * PLAYBACK_RATE_STEP);
}

/** NSH AudioPlayer enforces [0.5, 2.0] and throws RangeError above 2.0. */
export function clampAudioPlayerRate(r: number): number {
  return Math.max(0.5, Math.min(2.0, Number.isFinite(r) ? r : 1));
}

export function formatRate(r: number): string {
  const n = normalizeRate(r);
  return `${Number.isInteger(n) ? n.toFixed(1) : String(n)}×`;
}

const RATE_ROWS: readonly (readonly number[])[] = [
  PLAYBACK_RATES.slice(0, 4),
  PLAYBACK_RATES.slice(4, 8),
];

export function RateMenu(p: {
  rate: () => number;
  change: (rate: number) => void;
  reading?: boolean;
  cinema?: boolean;
  above?: boolean;
  align?: "start" | "end";
  pill?: boolean;
  testID?: string;
  capHint?: () => string | null;
  tooltipDisabled?: () => boolean;
  onOpen?: (value: boolean) => void;
}) {
  const anchor = popupAnchor();
  const open = signal(false);
  const id = p.testID ?? (p.reading ? "read-rate" : "media-rate");
  const current = () => normalizeRate(p.rate());
  const atMin = () => current() <= MIN_PLAYBACK_RATE + 0.001;
  const atMax = () => current() >= MAX_PLAYBACK_RATE - 0.001;
  const isNormal = () => Math.abs(current() - 1) < 0.001;
  function show(next: boolean) {
    open.set(next);
    p.onOpen?.(next);
  }
  cleanup(() => {
    if (open()) p.onOpen?.(false);
  });
  const triggerLabel = p.reading ? "朗读语速" : "播放速度";
  const triggerClass = p.pill
    ? "flex-row items-center justify-center rounded-full border border-border bg-secondary/75 px-2 hover:bg-accent active:opacity-75"
    : p.cinema
      ? "flex-row items-center justify-center rounded-md border border-white/20 px-2 hover:bg-white/10 active:opacity-75"
      : "flex-row items-center justify-center rounded-md border border-border bg-card px-2 hover:bg-accent active:opacity-75";
  const triggerTextClass = p.pill
    ? "text-[11px] font-semibold text-foreground"
    : p.cinema
      ? "text-[11px] font-mono text-white"
      : "text-[11px] font-mono text-muted-foreground";
  return (
    <>
      <View
        testID={id}
        ref={anchor.ref}
        role="button"
        accessibilityLabel={triggerLabel}
        accessibilityState={{ expanded: open() }}
        tooltip={
          <SipTooltip
            label={() => `${triggerLabel} · ${formatRate(current())}`}
            placement="top"
            disabled={() => open() || Boolean(p.tooltipDisabled?.())}
          />
        }
        style={{ cursor: "pointer", height: p.pill ? 24 : 26, minWidth: p.pill ? 46 : 42 }}
        onPress={() => show(!open())}
        class={triggerClass}
      >
        <Text class={triggerTextClass} style={{ fontVariant: ["tabular-nums"] }}>
          {formatRate(current())}
        </Text>
      </View>
      <If when={open()}>
        <Popup
          anchor={anchor}
          above={p.above ?? !p.reading}
          align={p.align ?? "end"}
          close={() => show(false)}
        >
          <SipPopoverCard class="w-[236px] p-2.5 gap-2">
            {/* Overcast-style 0.05× fine-tuning row (keeps menu open) */}
            <View class="flex-row items-center justify-between gap-2">
              <View
                testID={`${id}-dec`}
                role="button"
                accessibilityLabel="减慢 0.05 倍"
                accessibilityState={{ disabled: atMin() }}
                style={{ cursor: atMin() ? "default" : "pointer", opacity: atMin() ? 0.35 : 1 }}
                onPress={() => {
                  if (!atMin()) p.change(stepRate(current(), -1));
                }}
                class="w-8 h-8 rounded-lg border border-border bg-secondary/60 items-center justify-center hover:bg-accent active:opacity-75"
              >
                <Ico icon={Minus} size={13} class="text-foreground" />
              </View>
              <View
                testID={`${id}-reset`}
                role="button"
                accessibilityLabel="重置为 1.0 倍"
                style={{ cursor: isNormal() ? "default" : "pointer" }}
                onPress={() => {
                  if (!isNormal()) p.change(1);
                }}
                class="flex-1 h-8 rounded-lg items-center justify-center hover:bg-accent/60 active:opacity-75"
              >
                <Text
                  class="text-[14px] font-semibold text-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {formatRate(current())}
                </Text>
              </View>
              <View
                testID={`${id}-inc`}
                role="button"
                accessibilityLabel="加快 0.05 倍"
                accessibilityState={{ disabled: atMax() }}
                style={{ cursor: atMax() ? "default" : "pointer", opacity: atMax() ? 0.35 : 1 }}
                onPress={() => {
                  if (!atMax()) p.change(stepRate(current(), 1));
                }}
                class="w-8 h-8 rounded-lg border border-border bg-secondary/60 items-center justify-center hover:bg-accent active:opacity-75"
              >
                <Ico icon={Plus} size={13} class="text-foreground" />
              </View>
            </View>

            <View class="h-px bg-border/80" />

            {/* 2 × 4 unified preset grid */}
            <View class="gap-1.5">
              <Each of={RATE_ROWS}>
                {(row) => (
                  <View class="flex-row items-center gap-1.5">
                    <Each of={row()}>
                      {(r) => {
                        const active = () => Math.abs(current() - r()) < 0.001;
                        return (
                          <View
                            testID={`${id}-${r()}`}
                            role="button"
                            accessibilityLabel={formatRate(r())}
                            accessibilityState={{ selected: active() }}
                            style={{ cursor: "pointer" }}
                            onPress={() => {
                              show(false);
                              p.change(r());
                            }}
                            class={
                              active()
                                ? "flex-1 h-8 rounded-lg items-center justify-center bg-sip-dot/14"
                                : "flex-1 h-8 rounded-lg items-center justify-center bg-secondary/50 hover:bg-accent active:opacity-75"
                            }
                          >
                            <Text
                              class={
                                active()
                                  ? `text-[12px] font-semibold ${SIP_ACCENT.text}`
                                  : "text-[12px] font-medium text-foreground"
                              }
                              style={{ fontVariant: ["tabular-nums"] }}
                            >
                              {formatRate(r())}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                )}
              </Each>
            </View>

            <If when={!p.reading}>
              <View class="flex-row items-center gap-1.5 pt-0.5">
                <Text class="text-[10.5px] text-muted-foreground pr-0.5">精听慢速</Text>
                <Each of={LEARNER_LISTENING_RATES}>
                  {(r) => {
                    const active = () => Math.abs(current() - r()) < 0.001;
                    return (
                      <View
                        testID={`${id}-${r()}`}
                        role="button"
                        accessibilityLabel={formatRate(r())}
                        accessibilityState={{ selected: active() }}
                        style={{ cursor: "pointer" }}
                        onPress={() => {
                          show(false);
                          p.change(r());
                        }}
                        class={
                          active()
                            ? "flex-1 h-7 rounded-lg items-center justify-center bg-sip-dot/14"
                            : "flex-1 h-7 rounded-lg items-center justify-center bg-secondary/45 hover:bg-accent active:opacity-75"
                        }
                      >
                        <Text
                          class={
                            active()
                              ? `text-[11.5px] font-semibold ${SIP_ACCENT.text}`
                              : "text-[11.5px] font-medium text-foreground"
                          }
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {formatRate(r())}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>

            <If when={Boolean(p.capHint?.())}>
              <Text class="text-[10.5px] text-muted-foreground text-center pt-0.5">
                {p.capHint?.()}
              </Text>
            </If>
          </SipPopoverCard>
        </Popup>
      </If>
    </>
  );
}

export function VolumeMenu(p:{level:()=>number; toggle:()=>void; cinema?:boolean; desktop?:boolean}){
  const label = () => t(p.level() ? "media.mute" : "media.unmute");
  return <View testID={p.desktop ? "desktop-mute" : "media-mute"} role="button"
    accessibilityLabel={label()}
    tooltip={p.desktop ? undefined : <SipTooltip label={label} shortcut="M" placement="top" />}
    style={{ cursor: "pointer", width: 26, height: 26 }}
    onPress={p.toggle} class={p.cinema ? "items-center justify-center rounded-md hover:bg-white/10 active:opacity-75" : "items-center justify-center rounded-md hover:bg-accent active:opacity-75"}>
    <Ico icon={p.level()?Volume2:VolumeX} size={14} class={p.cinema?"text-white":"text-muted-foreground"}/>
  </View>;
}

export function SeekBar(p:{fraction:()=>number;seek:(fraction:number)=>void;cinema?:boolean;resize:(width:number)=>void;drag:(fraction:number|null)=>void;disabled?:()=>boolean}){
  const drag=signal<number|null>(null);
  let width=0, start=0;
  const isDisabled = () => Boolean(p.disabled?.());
  const preview=(x:number|null)=>{
    if (isDisabled()) { drag.set(null); p.drag(null); return; }
    const pos=x===null || !width ? null : Math.min(1,Math.max(0,x/width));
    drag.set(pos);
    p.drag(pos);
  };
  const pan=PanResponder.create({
    onStartShouldSetPanResponder:()=>!isDisabled(),
    onPanResponderGrant:e=>{start=e.nativeEvent.locationX;preview(start);},
    onPanResponderMove:(_,g)=>preview(start+g.dx),
    onPanResponderRelease:()=>{const pos=drag();preview(null);if(pos!==null && !isDisabled())p.seek(pos);},
    onPanResponderTerminate:()=>preview(null),
  });
  cleanup(()=>{if(drag()!==null)preview(null);});
  const pct = () => Math.min(100, Math.max(0, 100 * (drag() ?? p.fraction())));
  return <View testID="media-seek" accessibilityLabel="播放进度条" style={{ cursor: isDisabled() ? "default" : "pointer" }} {...pan.panHandlers}
    onLayout={e=>{width=e.bounds.size.width;if(width>0)p.resize(width);}} class="py-2 px-1.5 justify-center relative">
    <View class={p.cinema?"h-1.5 rounded-full bg-white/20 overflow-hidden":"h-1.5 rounded-full bg-border overflow-hidden"}>
      <View class="h-full rounded-full bg-sip-dot" style={{width:`${pct()}%`}}/>
    </View>
    <View class="absolute left-1.5 right-1.5 justify-center" style={{ pointerEvents: "none" }}>
      <View
        class="rounded-full bg-sip-dot border-2 border-background shadow-sm"
        style={{
          width: drag() !== null ? 13 : 10,
          height: drag() !== null ? 13 : 10,
          left: `${pct()}%`,
          marginLeft: drag() !== null ? -6.5 : -5,
        }}
      />
    </View>
  </View>;
}
