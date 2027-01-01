/**
 * [INPUT]: depends on nsh primitives (computed, effect, openUrl, signal, Text, View), DiscoverPrimitives (DiscoverFilterInput), SipButton, Icons, i18n, store/luminaries
 * [OUTPUT]: exports LuminaryArchiveQuotesPanel — Tab 4 (语录与预言) featuring Economist-style prediction/promise tracker (no left accent bars) and searchable bilingual pull-quote archive with pagination
 * [POS]: Tab 4 (语录与预言) body inside LuminaryProfileView when a person has archiveSources
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, effect, openUrl, signal, Text, View } from "nsh";
import {
  queryLuminaryArchivePredictions,
  queryLuminaryArchiveQuotes,
} from "../store/luminaries";
import type {
  LuminaryArchivePrediction,
  LuminaryArchiveQuote,
  LuminaryArchiveSummary,
} from "../types";
import { t } from "../utils/i18n";
import { chunkRows, DiscoverFilterInput } from "./DiscoverPrimitives";
import { ExternalLink, Ico } from "./Icons";
import { SipButton } from "./SipButton";

const QUOTES_PAGE = 20;

function statusPillStyle(status: string): { bg: string; fg: string; label: string } {
  switch (status) {
    case "kept":
      return {
        bg: "rounded-full bg-emerald-500/12 dark:bg-emerald-400/15 px-2 py-0.5",
        fg: "text-[11px] font-semibold text-emerald-700 dark:text-emerald-300",
        label: t("luminaries.predictionsKept"),
      };
    case "late":
      return {
        bg: "rounded-full bg-amber-500/14 dark:bg-amber-400/15 px-2 py-0.5",
        fg: "text-[11px] font-semibold text-amber-800 dark:text-amber-300",
        label: t("luminaries.predictionsLate"),
      };
    case "missed":
      return {
        bg: "rounded-full bg-rose-500/12 dark:bg-rose-400/15 px-2 py-0.5",
        fg: "text-[11px] font-semibold text-rose-700 dark:text-rose-300",
        label: t("luminaries.predictionsMissed"),
      };
    default:
      return {
        bg: "rounded-full bg-muted px-2 py-0.5",
        fg: "text-[11px] font-semibold text-muted-foreground",
        label: t("luminaries.predictionsOpen"),
      };
  }
}

export function LuminaryArchiveQuotesPanel(props: {
  personId: () => string;
  summary: () => LuminaryArchiveSummary | null;
}) {
  const predStatus = signal<"all" | "kept" | "late" | "missed" | "open">("all");
  const includeAuto = signal(false);
  const predictions = signal<LuminaryArchivePrediction[]>([]);
  const predCounts = signal({ all: 0, kept: 0, late: 0, missed: 0, open: 0 });
  const predLoading = signal(false);

  const quoteSearch = signal("");
  const quoteYear = signal<number | null>(null);
  const quoteYears = signal<number[]>([]);
  const quotes = signal<LuminaryArchiveQuote[]>([]);
  const quoteTotal = signal(0);
  const quoteLoading = signal(false);
  const quoteLoadingMore = signal(false);

  let predSeq = 0;
  let quoteSeq = 0;

  async function loadPredictions() {
    const pid = props.personId();
    if (!pid) return;
    const seq = ++predSeq;
    predLoading.set(true);
    try {
      const res = await queryLuminaryArchivePredictions({
        personId: pid,
        status: predStatus(),
        includeAuto: includeAuto(),
        offset: 0,
        limit: 60,
        translate: true,
      });
      if (seq !== predSeq) return;
      predCounts.set(res.counts);
      predictions.set(res.items);
    } catch {
      if (seq === predSeq) predictions.set([]);
    } finally {
      if (seq === predSeq) predLoading.set(false);
    }
  }

  async function loadQuotes(offset: number, append: boolean) {
    const pid = props.personId();
    if (!pid) return;
    const seq = ++quoteSeq;
    if (append) quoteLoadingMore.set(true);
    else quoteLoading.set(true);
    try {
      const res = await queryLuminaryArchiveQuotes({
        personId: pid,
        query: quoteSearch().trim(),
        year: quoteYear(),
        offset,
        limit: QUOTES_PAGE,
        translate: true,
      });
      if (seq !== quoteSeq) return;
      quoteTotal.set(res.total);
      if (res.years.length > 0) quoteYears.set(res.years);
      quotes.set(append ? [...quotes(), ...res.items] : res.items);
    } catch {
      if (seq === quoteSeq && !append) {
        quoteTotal.set(0);
        quotes.set([]);
      }
    } finally {
      if (seq === quoteSeq) {
        quoteLoading.set(false);
        quoteLoadingMore.set(false);
      }
    }
  }

  effect(() => {
    const _pid = props.personId();
    const _st = predStatus();
    const _auto = includeAuto();
    const _synced = props.summary()?.syncedAt ?? 0;
    if (_pid) queueMicrotask(() => void loadPredictions());
  });

  let qTimer: ReturnType<typeof setTimeout> | null = null;
  effect(() => {
    const _pid = props.personId();
    const _qs = quoteSearch();
    const _qy = quoteYear();
    const _synced = props.summary()?.syncedAt ?? 0;
    if (!_pid) return;
    if (qTimer) clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      void loadQuotes(0, false);
    }, _qs ? 220 : 0);
  });

  const hasAutoPredictions = () => (props.summary()?.totalAutoPredictions ?? 0) > 0;
  const hasMoreQuotes = computed(() => quotes().length < quoteTotal());

  return (
    <View testID="luminary-panel-quotes" class="gap-10 pt-1">
      {/* ── Section 1: Predictions & Promises Tracker ── */}
      <View class="gap-4">
        <View class="flex-row items-center justify-between gap-3 flex-wrap pb-2 border-b border-border/70">
          <View class="flex-row items-center gap-2">
            <Text class="text-[11px] font-semibold tracking-widest text-muted-foreground">01</Text>
            <Text class="text-[18px] font-semibold text-foreground">
              {t("luminaries.predictionsTitle")}
            </Text>
          </View>
          <If when={hasAutoPredictions()}>
            <View
              role="button"
              onPress={() => includeAuto.set(!includeAuto())}
              style={{ cursor: "pointer", height: 24 }}
              class={
                includeAuto()
                  ? "rounded-full bg-sip-dot/12 px-2.5 items-center justify-center"
                  : "rounded-full border border-border px-2.5 items-center justify-center hover:bg-accent"
              }
            >
              <Text
                class={
                  includeAuto()
                    ? "text-[11px] font-semibold text-sip-accent"
                    : "text-[11px] text-muted-foreground"
                }
              >
                {t("luminaries.predictionsIncludeAuto")} ({props.summary()?.totalAutoPredictions ?? 0})
              </Text>
            </View>
          </If>
        </View>

        {/* Economist-style Accountability Scoreboard */}
        <If when={predCounts().all > 0}>
          {() => {
            const total = () => Math.max(1, predCounts().kept + predCounts().late + predCounts().missed + predCounts().open);
            const pct = (n: number) => `${Math.round((n / total()) * 100)}%`;
            return (
              <View class="rounded-2xl border border-border/75 bg-card p-5 gap-3.5">
                <View class="flex-row items-stretch">
                  <View class="flex-1 min-w-0 pr-3 gap-0.5 border-r border-border/55">
                    <Text class="text-[10.5px] font-semibold tracking-wider text-emerald-700 dark:text-emerald-300">
                      {t("luminaries.predictionsKept")}
                    </Text>
                    <Text class="text-[22px] leading-[28px] font-semibold tabular-nums text-foreground">
                      {predCounts().kept}
                    </Text>
                  </View>
                  <View class="flex-1 min-w-0 px-3 gap-0.5 border-r border-border/55">
                    <Text class="text-[10.5px] font-semibold tracking-wider text-amber-800 dark:text-amber-300">
                      {t("luminaries.predictionsLate")}
                    </Text>
                    <Text class="text-[22px] leading-[28px] font-semibold tabular-nums text-foreground">
                      {predCounts().late}
                    </Text>
                  </View>
                  <View class="flex-1 min-w-0 px-3 gap-0.5 border-r border-border/55">
                    <Text class="text-[10.5px] font-semibold tracking-wider text-rose-700 dark:text-rose-300">
                      {t("luminaries.predictionsMissed")}
                    </Text>
                    <Text class="text-[22px] leading-[28px] font-semibold tabular-nums text-foreground">
                      {predCounts().missed}
                    </Text>
                  </View>
                  <View class="flex-1 min-w-0 pl-3 gap-0.5">
                    <Text class="text-[10.5px] font-semibold tracking-wider text-muted-foreground">
                      {t("luminaries.predictionsOpen")}
                    </Text>
                    <Text class="text-[22px] leading-[28px] font-semibold tabular-nums text-foreground">
                      {predCounts().open}
                    </Text>
                  </View>
                </View>
                <View class="w-full flex-row rounded-full overflow-hidden bg-muted/60" style={{ height: 7 }}>
                  <If when={predCounts().kept > 0}>
                    <View class="bg-emerald-500" style={{ flex: predCounts().kept }} />
                  </If>
                  <If when={predCounts().late > 0}>
                    <View class="bg-amber-500" style={{ flex: predCounts().late }} />
                  </If>
                  <If when={predCounts().missed > 0}>
                    <View class="bg-rose-500" style={{ flex: predCounts().missed }} />
                  </If>
                  <If when={predCounts().open > 0}>
                    <View class="bg-muted-foreground/30" style={{ flex: predCounts().open }} />
                  </If>
                </View>
                <Text class="text-[11px] tabular-nums text-muted-foreground">
                  {`已兑现率（不含待验证）：${predCounts().kept + predCounts().late + predCounts().missed > 0 ? `${Math.round(((predCounts().kept + predCounts().late) / (predCounts().kept + predCounts().late + predCounts().missed)) * 100)}%` : "—"} · 共计 ${predCounts().all} 条追踪 · ${pct(predCounts().open)} 待验证`}
                </Text>
              </View>
            );
          }}
        </If>

        {/* Status Pills */}
        <View class="flex-row items-center gap-1.5 flex-wrap">
          {(["all", "kept", "late", "missed", "open"] as const).map((st) => {
            const active = () => predStatus() === st;
            const count = () => predCounts()[st];
            const label = () => {
              switch (st) {
                case "all": return t("luminaries.predictionsAll");
                case "kept": return t("luminaries.predictionsKept");
                case "late": return t("luminaries.predictionsLate");
                case "missed": return t("luminaries.predictionsMissed");
                default: return t("luminaries.predictionsOpen");
              }
            };
            return (
              <View
                testID={`luminary-pred-filter-${st}`}
                role="button"
                accessibilityState={{ selected: active() }}
                onPress={() => predStatus.set(st)}
                style={{ cursor: "pointer", height: 26 }}
                class={
                  active()
                    ? "flex-row items-center gap-1 rounded-full bg-primary px-3 active:opacity-75"
                    : "flex-row items-center gap-1 rounded-full border border-border bg-card px-3 hover:bg-accent active:opacity-75"
                }
              >
                <Text
                  class={
                    active()
                      ? "text-[11.5px] font-medium text-primary-foreground"
                      : "text-[11.5px] text-muted-foreground"
                  }
                >
                  {label()}
                </Text>
                <Text
                  class={
                    active()
                      ? "text-[10.5px] tabular-nums text-primary-foreground/80"
                      : "text-[10.5px] tabular-nums text-muted-foreground/80"
                  }
                >
                  {count()}
                </Text>
              </View>
            );
          })}
        </View>

        <If
          when={predictions().length > 0}
          else={
            <View class="py-6">
              <Text class="text-[13px] text-muted-foreground">
                {predLoading() ? "加载中…" : "暂无符合条件的预言记录"}
              </Text>
            </View>
          }
        >
          <View class="gap-3">
            <Each of={predictions()}>
              {(p, idx) => {
                const st = statusPillStyle(p().status);
                return (
                  <View
                    testID={`luminary-pred-row-${idx()}`}
                    class="rounded-2xl border border-border/70 bg-card px-5 py-4 gap-2.5"
                  >
                    <View class="flex-row items-center justify-between gap-2 flex-wrap">
                      <View class="flex-row items-center gap-2 flex-wrap">
                        <View class={st.bg}>
                          <Text class={st.fg}>{st.label}</Text>
                        </View>
                        <If when={Boolean(p().topic)}>
                          <Text class="text-[11.5px] font-medium text-muted-foreground">
                            {p().topic}
                          </Text>
                        </If>
                        <If when={p().isAuto}>
                          <Text class="text-[10.5px] text-muted-foreground/75">自动抽取</Text>
                        </If>
                      </View>
                      <View class="flex-row items-center gap-2">
                        <If when={Boolean(p().saidDate)}>
                          <Text class="text-[11.5px] tabular-nums text-muted-foreground">
                            {p().saidDate}
                          </Text>
                        </If>
                        <If when={Boolean(p().deadline)}>
                          <Text class="text-[11.5px] tabular-nums text-muted-foreground">
                            → {t("luminaries.predictionsDeadline")} {p().deadline}
                          </Text>
                        </If>
                      </View>
                    </View>

                    <Text class="text-[14px] font-medium leading-relaxed text-foreground">
                      {p().claimZh || p().claimEn}
                    </Text>

                    <If when={Boolean(p().quoteEn && p().quoteEn !== p().claimZh)}>
                      <Text class="text-[12.5px] leading-relaxed text-muted-foreground">
                        “{p().quoteEn}”
                      </Text>
                    </If>

                    <If when={Boolean(p().outcomeZh || p().outcomeEn)}>
                      <Text class="text-[12.5px] leading-relaxed text-foreground/80">
                        {t("luminaries.predictionsOutcome")}：{p().outcomeZh || p().outcomeEn}
                      </Text>
                    </If>

                    <If when={Boolean(p().sourceUrl)}>
                      <View
                        role="button"
                        onPress={() => void openUrl(p().sourceUrl!)}
                        style={{ cursor: "pointer" }}
                        class="flex-row items-center gap-1 pt-0.5 self-start hover:opacity-80 active:opacity-65"
                      >
                        <Ico icon={ExternalLink} size={11.5} class="text-sip-accent" />
                        <Text class="text-[11.5px] text-sip-accent line-clamp-1">
                          {p().sourceTitle || p().sourceUrl}
                        </Text>
                      </View>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </View>

      {/* ── Section 2: Bilingual Pull-Quote Archive ── */}
      <View class="gap-4">
        <View class="flex-row items-center justify-between gap-3 flex-wrap pb-2 border-b border-border/70">
          <View class="flex-row items-center gap-2">
            <Text class="text-[11px] font-semibold tracking-widest text-muted-foreground">02</Text>
            <Text class="text-[18px] font-semibold text-foreground">
              {t("luminaries.quotesTitle")}
            </Text>
            <Text class="text-[12px] tabular-nums text-muted-foreground">{quoteTotal()}</Text>
          </View>
          <View style={{ width: 240 }}>
            <DiscoverFilterInput
              testID="luminary-quotes-search"
              value={quoteSearch}
              onChange={quoteSearch.set}
              placeholder={t("luminaries.quotesSearchPlaceholder")}
            />
          </View>
        </View>

        <If when={quoteYears().length > 0}>
          <View class="flex-row items-center gap-1 flex-wrap">
            <View
              role="button"
              onPress={() => quoteYear.set(null)}
              style={{ cursor: "pointer", height: 22 }}
              class={
                quoteYear() === null
                  ? "rounded-full bg-sip-dot/15 px-2.5 items-center justify-center"
                  : "rounded-full px-2.5 items-center justify-center hover:bg-accent"
              }
            >
              <Text
                class={
                  quoteYear() === null
                    ? "text-[11px] font-semibold text-sip-accent"
                    : "text-[11px] text-muted-foreground"
                }
              >
                {t("luminaries.archiveAllYears")}
              </Text>
            </View>
            <Each of={quoteYears().slice(0, 14)}>
              {(yr) => {
                const active = () => quoteYear() === yr();
                return (
                  <View
                    role="button"
                    onPress={() => quoteYear.set(active() ? null : yr())}
                    style={{ cursor: "pointer", height: 22 }}
                    class={
                      active()
                        ? "rounded-full bg-sip-dot/15 px-2 items-center justify-center"
                        : "rounded-full px-2 items-center justify-center hover:bg-accent"
                    }
                  >
                    <Text
                      class={
                        active()
                          ? "text-[11px] font-semibold tabular-nums text-sip-accent"
                          : "text-[11px] tabular-nums text-muted-foreground"
                      }
                    >
                      {yr()}
                    </Text>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        <If
          when={quotes().length > 0}
          else={
            <View class="py-8 items-center">
              <Text class="text-[13px] text-muted-foreground">
                {quoteLoading() ? "加载中…" : "暂无匹配的语录"}
              </Text>
            </View>
          }
        >
          <View class="gap-3.5">
            <Each of={chunkRows(quotes(), 2)}>
              {(row, rIdx) => (
                <View class="flex-row gap-3.5">
                  <Each of={row()}>
                    {(q, cIdx) => {
                      const absIdx = () => rIdx() * 2 + cIdx();
                      return (
                        <View
                          testID={`luminary-quote-row-${absIdx()}`}
                          class="flex-1 min-w-0 rounded-2xl border border-border/70 bg-card p-5 justify-between gap-3"
                        >
                          <View class="gap-2">
                            <Text
                              style={{ fontSize: 30, lineHeight: 24, fontWeight: "700" }}
                              class="text-sip-accent/35"
                            >
                              “
                            </Text>
                            <Text class="text-[15.5px] leading-[25px] font-medium text-foreground">
                              {q().textZh || q().textEn}
                            </Text>
                            <If when={Boolean(q().textZh && q().textEn && q().textZh !== q().textEn)}>
                              <Text class="text-[12.5px] leading-[19px] text-muted-foreground pt-0.5">
                                {q().textEn}
                              </Text>
                            </If>
                          </View>
                          <View class="flex-row items-center justify-between gap-2 pt-2.5 border-t border-border/50 flex-wrap">
                            <Text class="text-[11px] tabular-nums text-muted-foreground line-clamp-1 flex-1 min-w-0">
                              {q().dateStr || (q().year ? String(q().year) : "")}
                              {q().sourceTitle ? ` · ${q().sourceTitle}` : ""}
                            </Text>
                            <If when={Boolean(q().sourceUrl)}>
                              <View
                                role="button"
                                onPress={() => void openUrl(q().sourceUrl!)}
                                style={{ cursor: "pointer" }}
                                class="flex-row items-center gap-1 hover:opacity-80 active:opacity-65"
                              >
                                <Ico icon={ExternalLink} size={11} class="text-sip-accent" />
                                <Text class="text-[11px] font-medium text-sip-accent">出处</Text>
                              </View>
                            </If>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                  <If when={row().length < 2}>
                    <View class="flex-1" />
                  </If>
                </View>
              )}
            </Each>
          </View>

          <If when={hasMoreQuotes()}>
            <View class="pt-3 items-center">
              <SipButton
                size="sm"
                variant="secondary"
                label={() =>
                  `${t("luminaries.archiveLoadMore")}（${quotes().length} / ${quoteTotal()}）`
                }
                loadingLabel="加载中…"
                loading={quoteLoadingMore}
                onPress={() => void loadQuotes(quotes().length, true)}
              />
            </View>
          </If>
        </If>
      </View>
    </View>
  );
}
