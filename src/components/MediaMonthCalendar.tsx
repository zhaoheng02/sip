/**
 * [INPUT]: depends on nsh primitives (computed, effect, If, signal, Text, View), EpisodeMonthCount from ../types, t from ../utils/i18n, SIP_ACCENT from ../utils/tokens, SipSpinner from ./SipArt, SipTooltip from ./SipTooltip, and icons from ./Icons
 * [OUTPUT]: exports MediaMonthCalendar (4×3 yearly episode heat-map locator ported from SubCast MonthFilter) and formatMonthChipLabel helper
 * [POS]: Popup calendar component used by StreamList in media mode to jump directly to any month of episodes
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, effect, signal, Text, View } from "nsh";
import type { EpisodeMonthCount } from "../types";
import { t } from "../utils/i18n";
import { SIP_ACCENT } from "../utils/tokens";
import { CalendarDays, ChevronLeft, ChevronRight, History, Ico, X } from "./Icons";
import { SipSpinner } from "./SipArt";
import { SipTooltip } from "./SipTooltip";

const MONTH_KEYS = [
  "stream.monthShort1",
  "stream.monthShort2",
  "stream.monthShort3",
  "stream.monthShort4",
  "stream.monthShort5",
  "stream.monthShort6",
  "stream.monthShort7",
  "stream.monthShort8",
  "stream.monthShort9",
  "stream.monthShort10",
  "stream.monthShort11",
  "stream.monthShort12",
] as const;

const MONTH_ROWS = [
  [1, 2, 3, 4],
  [5, 6, 7, 8],
  [9, 10, 11, 12],
] as const;

export function formatMonthChipLabel(ym: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(ym.trim());
  if (!m) return ym;
  const year = m[1];
  const monthNum = Number(m[2]);
  if (monthNum < 1 || monthNum > 12) return ym;
  const monthLabel = t(MONTH_KEYS[monthNum - 1]);
  return t("stream.monthYearLabel", { year, month: monthLabel });
}

export function MediaMonthCalendar(props: {
  counts: () => EpisodeMonthCount[];
  selectedMonth: () => string | null;
  onSelect: (month: string | null) => void;
  canLoadOlder?: () => boolean;
  loadingOlder?: () => boolean;
  onLoadOlder?: () => void;
}) {
  const countMap = computed(() => {
    const map = new Map<string, number>();
    for (const row of props.counts()) {
      if (row.month && row.count > 0) {
        map.set(row.month, (map.get(row.month) ?? 0) + row.count);
      }
    }
    return map;
  });

  const years = computed(() => {
    const set = new Set<number>();
    for (const key of countMap().keys()) {
      const y = Number(key.slice(0, 4));
      if (Number.isInteger(y) && y > 0) set.add(y);
    }
    return [...set].sort((a, b) => b - a);
  });

  const pickedYear = signal<number | null>(null);

  effect(() => {
    const sel = props.selectedMonth();
    const list = years();
    if (sel) {
      const selYear = Number(sel.slice(0, 4));
      if (Number.isInteger(selYear) && list.includes(selYear)) {
        pickedYear.set(selYear);
      }
    }
  });

  const activeYear = computed(() => {
    const list = years();
    const picked = pickedYear();
    if (picked !== null && list.includes(picked)) return picked;
    const sel = props.selectedMonth();
    if (sel) {
      const selYear = Number(sel.slice(0, 4));
      if (list.includes(selYear)) return selYear;
    }
    return list[0] ?? new Date().getFullYear();
  });

  const activeYearIdx = computed(() => years().indexOf(activeYear()));
  const canPrevYear = computed(() => {
    const idx = activeYearIdx();
    return idx >= 0 && idx < years().length - 1;
  });
  const canNextYear = computed(() => {
    const idx = activeYearIdx();
    return idx > 0;
  });

  const maxCount = computed(() => {
    let max = 1;
    for (const v of countMap().values()) {
      if (v > max) max = v;
    }
    return max;
  });

  const yearTotal = computed(() => {
    const prefix = `${activeYear()}-`;
    let total = 0;
    for (const [k, v] of countMap().entries()) {
      if (k.startsWith(prefix)) total += v;
    }
    return total;
  });

  return (
    <View
      testID="media-month-calendar"
      class="rounded-xl border border-border bg-card p-2.5 gap-2 shadow-lg"
      style={{ width: 256 }}
    >
      {/* Year Header */}
      <View class="flex-row items-center justify-between gap-1">
        <View class="flex-row items-center gap-1">
          <Ico icon={CalendarDays} size={13} class="text-muted-foreground" />
          <View
            testID="media-month-prev-year"
            role="button"
            accessibilityLabel={t("stream.prevYear")}
            accessibilityState={{ disabled: !canPrevYear() }}
            tooltip={<SipTooltip label={() => t("stream.prevYear")} />}
            style={{
              width: 22,
              height: 22,
              cursor: canPrevYear() ? "pointer" : "default",
              opacity: canPrevYear() ? 1 : 0.3,
            }}
            onPress={() => {
              if (!canPrevYear()) return;
              const list = years();
              const nextY = list[activeYearIdx() + 1];
              if (nextY !== undefined) pickedYear.set(nextY);
            }}
            class={
              canPrevYear()
                ? "items-center justify-center rounded-md hover:bg-accent active:opacity-75"
                : "items-center justify-center rounded-md"
            }
          >
            <Ico icon={ChevronLeft} size={13} class="text-foreground/80" />
          </View>
          <Text
            testID="media-month-year-label"
            class="text-[12.5px] font-semibold tabular-nums text-foreground"
            style={{ minWidth: 40, textAlign: "center" }}
          >
            {String(activeYear())}
          </Text>
          <View
            testID="media-month-next-year"
            role="button"
            accessibilityLabel={t("stream.nextYear")}
            accessibilityState={{ disabled: !canNextYear() }}
            tooltip={<SipTooltip label={() => t("stream.nextYear")} />}
            style={{
              width: 22,
              height: 22,
              cursor: canNextYear() ? "pointer" : "default",
              opacity: canNextYear() ? 1 : 0.3,
            }}
            onPress={() => {
              if (!canNextYear()) return;
              const list = years();
              const nextY = list[activeYearIdx() - 1];
              if (nextY !== undefined) pickedYear.set(nextY);
            }}
            class={
              canNextYear()
                ? "items-center justify-center rounded-md hover:bg-accent active:opacity-75"
                : "items-center justify-center rounded-md"
            }
          >
            <Ico icon={ChevronRight} size={13} class="text-foreground/80" />
          </View>
        </View>

        <View class="flex-row items-center gap-1.5">
          <Text class="text-[11px] tabular-nums text-muted-foreground">
            {t("stream.yearEpisodesCount", { n: yearTotal() })}
          </Text>
          <If when={Boolean(props.selectedMonth())}>
            <View
              testID="media-month-calendar-clear"
              role="button"
              accessibilityLabel={t("stream.clearMonth")}
              onPress={() => props.onSelect(null)}
              style={{ cursor: "pointer" }}
              class="flex-row items-center gap-0.5 rounded px-1.5 py-0.5 bg-sip-accent/12 hover:bg-sip-accent/20 active:opacity-75"
            >
              <Text class="text-[10.5px] font-medium text-sip-accent">
                {t("stream.clearMonth")}
              </Text>
              <Ico icon={X} size={10} class={SIP_ACCENT.icon} />
            </View>
          </If>
        </View>
      </View>

      {/* 4×3 Month Heat-Map Grid */}
      <View class="gap-1">
        {MONTH_ROWS.map((row) => (
          <View class="flex-row gap-1">
            {row.map((m) => {
              const ym = () => `${activeYear()}-${String(m).padStart(2, "0")}`;
              const count = () => countMap().get(ym()) ?? 0;
              const selected = () => props.selectedMonth() === ym();
              const ratio = () => (count() > 0 ? count() / maxCount() : 0);
              const heatOpacity = () => (selected() ? 1 : count() > 0 ? 0.22 + 0.78 * ratio() : 0);
              return (
                <View
                  testID={`media-month-cell-${activeYear()}-${String(m).padStart(2, "0")}`}
                  role="button"
                  accessibilityLabel={formatMonthChipLabel(ym())}
                  accessibilityState={{ disabled: count() === 0, selected: selected() }}
                  onPress={() => {
                    if (count() === 0) return;
                    const key = ym();
                    props.onSelect(props.selectedMonth() === key ? null : key);
                  }}
                  style={{
                    cursor: count() > 0 ? "pointer" : "default",
                    opacity: count() > 0 || selected() ? 1 : 0.35,
                  }}
                  class={
                    selected()
                      ? "flex-1 items-center justify-center rounded-lg border border-sip-accent/45 bg-sip-accent/12 py-1.5 gap-0.5 active:opacity-80"
                      : count() > 0
                        ? "flex-1 items-center justify-center rounded-lg border border-transparent hover:bg-accent py-1.5 gap-0.5 active:opacity-75"
                        : "flex-1 items-center justify-center rounded-lg border border-transparent py-1.5 gap-0.5"
                  }
                >
                  <Text
                    class={
                      selected()
                        ? "text-[10.5px] font-medium text-sip-accent"
                        : "text-[10.5px] text-muted-foreground"
                    }
                  >
                    {t(MONTH_KEYS[m - 1])}
                  </Text>
                  <Text
                    class={
                      selected()
                        ? "text-[12px] font-semibold tabular-nums text-sip-accent"
                        : count() > 0
                          ? "text-[12px] font-semibold tabular-nums text-foreground"
                          : "text-[12px] tabular-nums text-muted-foreground"
                    }
                  >
                    {count() > 0 ? String(count()) : "·"}
                  </Text>
                  <View
                    style={{
                      height: 2.5,
                      width: 18,
                      borderRadius: 2,
                      backgroundColor: SIP_ACCENT.mark,
                      opacity: heatOpacity(),
                    }}
                  />
                </View>
              );
            })}
          </View>
        ))}
      </View>

      {/* Optional footer to fetch older remote episodes */}
      <If when={Boolean(props.canLoadOlder?.() && props.onLoadOlder)}>
        <View class="border-t border-border pt-2">
          <View
            testID="media-month-load-older"
            role="button"
            accessibilityState={{ disabled: Boolean(props.loadingOlder?.()) }}
            onPress={() => {
              if (props.loadingOlder?.()) return;
              props.onLoadOlder?.();
            }}
            style={{
              cursor: props.loadingOlder?.() ? "default" : "pointer",
              opacity: props.loadingOlder?.() ? 0.65 : 1,
            }}
            class="flex-row items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/40 hover:bg-accent py-1.5 active:opacity-75"
          >
            <If
              when={Boolean(props.loadingOlder?.())}
              else={<Ico icon={History} size={12} class="text-muted-foreground" />}
            >
              <SipSpinner size={11.5} color={SIP_ACCENT.mark} />
            </If>
            <Text class="text-[11.5px] font-medium text-foreground">
              {props.loadingOlder?.()
                ? t("stream.loadingOlderEpisodes")
                : t("stream.loadOlderEpisodes")}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}
