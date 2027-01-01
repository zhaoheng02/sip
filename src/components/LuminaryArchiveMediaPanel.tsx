/**
 * [INPUT]: depends on nsh primitives (computed, effect, Image, openUrl, signal, Text, View), DiscoverPrimitives (DiscoverFilterInput), SipButton, Icons, i18n, store/luminaries, appStore (subscribeSmart), LuminaryArchiveModal
 * [OUTPUT]: exports LuminaryArchiveMediaPanel — full-archive screening room with FTS5/CJK search, picks/all toggle, year pills, sort control, pagination, and deep-read / timestamped transcript modal launcher
 * [POS]: Tab 3 (全集访谈) body inside LuminaryProfileView when a person has archiveSources
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, effect, Image, openUrl, signal, Text, View } from "nsh";
import {
  luminaryArchiveSyncingId,
  luminaryOpeningItemKey,
  openLuminaryArchiveContentInSip,
  openLuminaryMediaUrlInSip,
  queryLuminaryArchiveEpisodes,
  syncLuminaryArchive,
} from "../store/luminaries";
import type { LuminaryArchiveEpisode, LuminaryArchiveSummary } from "../types";
import { t } from "../utils/i18n";
import { DiscoverFilterInput } from "./DiscoverPrimitives";
import { BookOpen, ExternalLink, FileText, Ico, Play, RefreshCw } from "./Icons";
import { SipButton } from "./SipButton";

const PAGE_SIZE = 24;

function formatDuration(sec?: number | null): string {
  if (!sec || sec <= 0) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${Math.max(1, m)}m`;
}

export function LuminaryArchiveMediaPanel(props: {
  personId: () => string;
  summary: () => LuminaryArchiveSummary | null;
}) {
  const searchQuery = signal("");
  const picksOnly = signal(false);
  const selectedYear = signal<number | null>(null);
  const sortMode = signal<"newest" | "oldest" | "longest">("newest");
  const episodes = signal<LuminaryArchiveEpisode[]>([]);
  const totalCount = signal(0);
  const loading = signal(false);
  const loadingMore = signal(false);

  let reqSeq = 0;

  async function fetchPage(offset: number, append: boolean) {
    const pid = props.personId();
    if (!pid) return;
    const seq = ++reqSeq;
    if (append) loadingMore.set(true);
    else loading.set(true);
    try {
      const res = await queryLuminaryArchiveEpisodes({
        personId: pid,
        query: searchQuery().trim(),
        year: selectedYear(),
        picksOnly: picksOnly(),
        sort: sortMode(),
        offset,
        limit: PAGE_SIZE,
        translate: true,
      });
      if (seq !== reqSeq) return;
      totalCount.set(res.total);
      episodes.set(append ? [...episodes(), ...res.items] : res.items);
    } catch {
      if (seq === reqSeq && !append) {
        totalCount.set(0);
        episodes.set([]);
      }
    } finally {
      if (seq === reqSeq) {
        loading.set(false);
        loadingMore.set(false);
      }
    }
  }

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  effect(() => {
    const _pid = props.personId();
    const _q = searchQuery();
    const _p = picksOnly();
    const _y = selectedYear();
    const _s = sortMode();
    const _synced = props.summary()?.syncedAt ?? 0;
    if (!_pid) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void fetchPage(0, false);
    }, _q ? 220 : 0);
  });

  const syncing = () => luminaryArchiveSyncingId() === props.personId();
  const yearOptions = computed(() => (props.summary()?.years ?? []).slice(0, 12));
  const hasMore = computed(() => episodes().length < totalCount());

  const hasHeroLead = computed(
    () => !searchQuery().trim() && selectedYear() === null && episodes().length > 0,
  );

  return (
    <View testID="luminary-archive-media-panel" class="gap-5 pt-2">
      {/* Unified Two-Tier Editorial Screening Console */}
      <View class="rounded-2xl border border-border/70 bg-muted/25 p-3.5 gap-3">
        <View class="flex-row items-center gap-2.5 flex-wrap">
          <View class="flex-1 min-w-0" style={{ minWidth: 220 }}>
            <DiscoverFilterInput
              testID="luminary-archive-search"
              value={searchQuery}
              onChange={searchQuery.set}
              placeholder={t("luminaries.archiveSearchPlaceholder")}
            />
          </View>
          <View class="flex-row items-center gap-1.5">
            {([false, true] as const).map((isPick) => {
              const active = () => picksOnly() === isPick;
              return (
                <View
                  testID={isPick ? "luminary-archive-picks-toggle" : "luminary-archive-all-toggle"}
                  role="button"
                  accessibilityState={{ selected: active() }}
                  onPress={() => picksOnly.set(isPick)}
                  style={{ cursor: "pointer", height: 28 }}
                  class={
                    active()
                      ? "rounded-full bg-primary px-3.5 items-center justify-center active:opacity-75"
                      : "rounded-full border border-border bg-card px-3.5 items-center justify-center hover:bg-accent active:opacity-75"
                  }
                >
                  <Text
                    class={
                      active()
                        ? "text-[11.5px] font-medium text-primary-foreground"
                        : "text-[11.5px] text-muted-foreground"
                    }
                  >
                    {isPick ? t("luminaries.archivePicksOnly") : t("luminaries.archiveAllEpisodes")}
                  </Text>
                </View>
              );
            })}
          </View>
          <SipButton
            testID="luminary-archive-sync-btn"
            size="xs"
            variant="secondary"
            icon={RefreshCw}
            label={() => t("luminaries.archiveSyncBtn")}
            loadingLabel={t("luminaries.archiveSyncing")}
            loading={syncing}
            onPress={() => void syncLuminaryArchive(props.personId(), true)}
          />
        </View>

        <View class="flex-row items-center justify-between gap-3 flex-wrap pt-2 border-t border-border/50">
          <View class="flex-row items-center gap-1 flex-wrap flex-1 min-w-0">
            <View
              role="button"
              onPress={() => selectedYear.set(null)}
              style={{ cursor: "pointer", height: 23 }}
              class={
                selectedYear() === null
                  ? "rounded-full bg-sip-dot/15 px-2.5 items-center justify-center"
                  : "rounded-full px-2.5 items-center justify-center hover:bg-accent"
              }
            >
              <Text
                class={
                  selectedYear() === null
                    ? "text-[11px] font-semibold text-sip-accent"
                    : "text-[11px] text-muted-foreground"
                }
              >
                {t("luminaries.archiveAllYears")}
              </Text>
            </View>
            <Each of={yearOptions()}>
              {(yr) => {
                const active = () => selectedYear() === yr();
                return (
                  <View
                    role="button"
                    onPress={() => selectedYear.set(active() ? null : yr())}
                    style={{ cursor: "pointer", height: 23 }}
                    class={
                      active()
                        ? "rounded-full bg-sip-dot/15 px-2.5 items-center justify-center"
                        : "rounded-full px-2.5 items-center justify-center hover:bg-accent"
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

          <View class="flex-row items-center gap-2.5">
            <Text class="text-[11.5px] font-medium tabular-nums text-muted-foreground">
              {`${totalCount()} 期`}
            </Text>
            <Text class="text-[11px] text-border">·</Text>
            {(["newest", "oldest", "longest"] as const).map((sm) => {
              const active = () => sortMode() === sm;
              return (
                <View
                  role="button"
                  onPress={() => sortMode.set(sm)}
                  style={{ cursor: "pointer" }}
                  class="px-1 py-0.5 active:opacity-70"
                >
                  <Text
                    class={
                      active()
                        ? "text-[11.5px] font-semibold text-foreground"
                        : "text-[11.5px] text-muted-foreground hover:text-foreground"
                    }
                  >
                    {t(
                      sm === "newest"
                        ? "luminaries.archiveSortNewest"
                        : sm === "oldest"
                          ? "luminaries.archiveSortOldest"
                          : "luminaries.archiveSortLongest",
                    )}
                  </Text>
                </View>
              );
            })}
          </View>
        </View>
      </View>

      {/* Episode List (with Widescreen Cinema Hero Card for Episode 0) */}
      <If
        when={!loading() || episodes().length > 0}
        else={
          <View class="py-14 items-center">
            <Text class="text-[13px] text-muted-foreground">
              {syncing() ? t("luminaries.archiveSyncing") : "加载中…"}
            </Text>
          </View>
        }
      >
        <If
          when={episodes().length > 0}
          else={
            <View class="py-14 items-center gap-2">
              <Text class="text-[13.5px] text-muted-foreground">
                {syncing() ? t("luminaries.archiveSyncing") : t("luminaries.archiveNoResults")}
              </Text>
            </View>
          }
        >
          <View class="gap-2">
            <Each of={episodes()}>
              {(ep, idx) => {
                const broken = signal(false);
                const isHero = () => hasHeroLead() && idx() === 0;
                const busyMedia = () =>
                  luminaryOpeningItemKey() === `media:${props.personId()}:${ep().url}`;
                const busyDeep = () =>
                  luminaryOpeningItemKey() === `archive:deepread:${ep().id}`;
                const busyTrans = () =>
                  luminaryOpeningItemKey() === `archive:transcript:${ep().id}`;
                const openEp = () =>
                  void openLuminaryMediaUrlInSip(
                    props.personId(),
                    ep().url,
                    ep().titleZh || ep().title,
                  );
                const thumbW = () => (isHero() ? 336 : 196);
                const thumbH = () => (isHero() ? 190 : 110);
                return (
                  <View
                    testID={`luminary-archive-ep-${idx()}`}
                    class={
                      isHero()
                        ? "flex-row items-center gap-6 rounded-2xl border border-border/80 bg-card p-5 mb-2"
                        : "flex-row items-start gap-4 py-4 px-2.5 rounded-2xl border-b border-border/50 hover:bg-muted/25"
                    }
                  >
                    {/* 16:9 Thumbnail / Editorial Typographic Mini-Poster */}
                    <View
                      testID={`luminary-archive-thumb-${idx()}`}
                      role="button"
                      accessibilityLabel={ep().titleZh || ep().title}
                      onPress={openEp}
                      style={{
                        width: thumbW(),
                        height: thumbH(),
                        flexShrink: 0,
                        cursor: "pointer",
                        position: "relative",
                      }}
                      class="rounded-xl overflow-hidden border border-border/70 bg-muted/60 items-center justify-center hover:opacity-92 active:opacity-82"
                    >
                      <If
                        when={Boolean(ep().thumbnailUrl) && !broken()}
                        else={
                          <View
                            class="w-full h-full justify-between"
                            style={{
                              padding: isHero() ? 18 : 11,
                              backgroundColor: "rgba(24, 24, 27, 0.90)",
                            }}
                          >
                            <View class="flex-row items-center justify-between gap-2">
                              <Text
                                style={{
                                  color: "rgba(255,255,255,0.68)",
                                  fontSize: isHero() ? 10.5 : 9.5,
                                  fontWeight: "600",
                                  letterSpacing: 1.1,
                                }}
                                class="tabular-nums"
                              >
                                {ep().year || ep().dateStr || "ARCHIVE"}
                              </Text>
                              <Ico icon={Play} size={isHero() ? 14 : 11} class="text-white/80" />
                            </View>
                            <Text
                              style={{
                                color: "#FFFFFF",
                                fontSize: isHero() ? 16 : 11.5,
                                lineHeight: isHero() ? 22 : 16,
                                fontWeight: "600",
                              }}
                              class="line-clamp-3"
                            >
                              {ep().titleZh || ep().title}
                            </Text>
                            <Text
                              style={{
                                color: "rgba(255,255,255,0.58)",
                                fontSize: isHero() ? 11 : 9.5,
                              }}
                              class="line-clamp-1"
                            >
                              {ep().channel || ep().kind || ""}
                            </Text>
                          </View>
                        }
                      >
                        <Image
                          src={ep().thumbnailUrl!}
                          style={{ width: thumbW(), height: thumbH() }}
                          class="w-full h-full object-cover"
                          onError={() => broken.set(true)}
                        />
                      </If>
                      <If when={Boolean(formatDuration(ep().durationSec))}>
                        <View
                          style={{
                            position: "absolute",
                            right: 8,
                            bottom: 8,
                            backgroundColor: "rgba(15, 23, 42, 0.80)",
                            borderRadius: 6,
                            paddingLeft: 7,
                            paddingRight: 7,
                            paddingTop: 2,
                            paddingBottom: 2,
                          }}
                        >
                          <Text style={{ color: "#FFFFFF", fontSize: 10.5, fontWeight: "600" }} class="tabular-nums">
                            {formatDuration(ep().durationSec)}
                          </Text>
                        </View>
                      </If>
                    </View>

                    {/* Metadata & Direct-Open Actions */}
                    <View class="flex-1 min-w-0 gap-2">
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-1.5 flex-wrap flex-1 min-w-0">
                          <If when={isHero()}>
                            <View class="rounded-full bg-foreground px-2.5 py-0.5">
                              <Text class="text-[10px] font-semibold tracking-wider text-background">
                                精选首映
                              </Text>
                            </View>
                          </If>
                          <If when={ep().isPick && !isHero()}>
                            <View class="rounded-full bg-sip-dot/12 px-2 py-0.5">
                              <Text class="text-[10px] font-semibold text-sip-accent">精选</Text>
                            </View>
                          </If>
                          <If when={Boolean(ep().dateStr || ep().year)}>
                            <Text class="text-[11.5px] font-medium tabular-nums text-muted-foreground">
                              {ep().dateStr || String(ep().year)}
                            </Text>
                          </If>
                          <If when={Boolean(ep().channel)}>
                            <Text class="text-[11.5px] text-muted-foreground line-clamp-1">
                              · {ep().channel}
                            </Text>
                          </If>
                          <If when={Boolean(ep().kind)}>
                            <Text class="text-[11px] text-muted-foreground/80">· {ep().kind}</Text>
                          </If>
                          <If when={busyMedia()}>
                            <Text class="text-[11px] font-medium text-sip-accent">
                              · {t("luminaries.opening")}
                            </Text>
                          </If>
                        </View>
                        <View
                          role="button"
                          accessibilityLabel={t("luminaries.openExternal")}
                          onPress={() => void openUrl(ep().url)}
                          style={{ cursor: "pointer", width: 26, height: 26, flexShrink: 0 }}
                          class="rounded-md items-center justify-center hover:bg-accent active:opacity-65"
                        >
                          <Ico icon={ExternalLink} size={12.5} class="text-muted-foreground" />
                        </View>
                      </View>

                      {/* Clickable Title + Subtitle + Description opens Sip Player directly */}
                      <View
                        testID={`luminary-archive-open-${idx()}`}
                        role="button"
                        accessibilityLabel={ep().titleZh || ep().title}
                        onPress={openEp}
                        style={{ cursor: "pointer" }}
                        class="gap-1.5 hover:opacity-80 active:opacity-65"
                      >
                        <Text
                          class={
                            isHero()
                              ? "text-[20.5px] leading-[28px] font-semibold text-foreground line-clamp-2"
                              : "text-[16px] leading-[23px] font-semibold text-foreground line-clamp-2"
                          }
                        >
                          {ep().titleZh || ep().title}
                        </Text>

                        <If when={Boolean(ep().titleZh && ep().titleZh !== ep().title)}>
                          <Text class="text-[12px] leading-[17px] text-muted-foreground line-clamp-1">
                            {ep().title}
                          </Text>
                        </If>

                        <If when={Boolean(ep().pickWhyZh || ep().pickWhy)}>
                          <Text class="text-[13px] leading-[20px] text-foreground/78 line-clamp-2">
                            {ep().pickWhyZh || ep().pickWhy}
                          </Text>
                        </If>
                      </View>

                      <If when={ep().hasDeepread || ep().hasTranscript}>
                        <View class="flex-row items-center gap-2 pt-1 flex-wrap">
                          <If when={ep().hasDeepread}>
                            <SipButton
                              testID={`luminary-archive-deepread-${idx()}`}
                              size="xs"
                              variant="secondary"
                              icon={BookOpen}
                              label={() => t("luminaries.archiveReadDeepread")}
                              loadingLabel={t("luminaries.opening")}
                              loading={busyDeep}
                              onPress={() =>
                                void openLuminaryArchiveContentInSip(props.personId(), ep(), "deepread")
                              }
                            />
                          </If>
                          <If when={ep().hasTranscript}>
                            <SipButton
                              testID={`luminary-archive-transcript-${idx()}`}
                              size="xs"
                              variant="ghost"
                              icon={FileText}
                              label={() => t("luminaries.archiveReadTranscript")}
                              loadingLabel={t("luminaries.opening")}
                              loading={busyTrans}
                              onPress={() =>
                                void openLuminaryArchiveContentInSip(props.personId(), ep(), "transcript")
                              }
                            />
                          </If>
                        </View>
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>

          <If when={hasMore()}>
            <View class="pt-5 items-center">
              <SipButton
                size="sm"
                variant="secondary"
                label={() =>
                  `${t("luminaries.archiveLoadMore")}（${episodes().length} / ${totalCount()}）`
                }
                loadingLabel="加载中…"
                loading={loadingMore}
                onPress={() => void fetchPage(episodes().length, true)}
              />
            </View>
          </If>
        </If>
      </If>
    </View>
  );
}
