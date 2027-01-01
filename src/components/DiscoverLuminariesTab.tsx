/**
 * [INPUT]: depends on nsh primitives (signal, computed, effect, Text, View), DiscoverPrimitives (chunkRows, DiscoverFilterInput), SipButton, Icons, i18n, store/luminaries, LuminaryModals
 * [OUTPUT]: exports DiscoverLuminariesTab — 2-column editorial role-model wall with domain/follow filtering, instant search, follow toggle, cloud catalog sync, and custom person creation
 * [POS]: 「群星」tab panel inside DiscoverView
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, effect, signal, Text, View } from "nsh";
import {
  loadLuminaries,
  luminariesError,
  luminariesList,
  luminariesLoaded,
  luminariesLoading,
  luminariesSyncingCloud,
  luminaryFollowingId,
  openLuminaryProfile,
  syncLuminariesFromCloud,
  toggleFollowLuminary,
} from "../store/luminaries";
import type { LuminaryDomain, LuminarySummary } from "../types";
import { t } from "../utils/i18n";
import { Check, RefreshCw, UserPlus } from "./Icons";
import { CreateLuminaryDialog, LuminaryAvatar } from "./LuminaryModals";
import { chunkRows, DiscoverFilterInput } from "./DiscoverPrimitives";
import { SipButton } from "./SipButton";

type DomainFilter = "all" | "followed" | LuminaryDomain;

const DOMAIN_FILTERS: { id: DomainFilter; labelKey: "luminaries.domainAll" | "luminaries.domainAiTech" | "luminaries.domainBusinessInvest" | "luminaries.domainBuildersThinkers" | "luminaries.domainLeadershipState" | "luminaries.domainFollowed" }[] = [
  { id: "all", labelKey: "luminaries.domainAll" },
  { id: "ai-tech", labelKey: "luminaries.domainAiTech" },
  { id: "business-invest", labelKey: "luminaries.domainBusinessInvest" },
  { id: "builders-thinkers", labelKey: "luminaries.domainBuildersThinkers" },
  { id: "leadership-state", labelKey: "luminaries.domainLeadershipState" },
  { id: "followed", labelKey: "luminaries.domainFollowed" },
];

function statusLabel(p: LuminarySummary): string {
  if (p.origin === "custom") return t("luminaries.statusCustom");
  return p.status === "classic" ? t("luminaries.statusClassic") : t("luminaries.statusActive");
}

function LuminaryCard(props: { person: LuminarySummary }) {
  const p = () => props.person;
  const isBusy = () => luminaryFollowingId() === p().id;

  return (
    <View
      testID={`luminary-card-${p().id}`}
      class="flex-1 min-w-0"
      style={{ position: "relative" }}
    >
      {/* Entire card surface is clickable to open person profile */}
      <View
        testID={`luminary-open-${p().id}`}
        role="button"
        accessibilityLabel={p().name}
        onPress={() => void openLuminaryProfile(p().id, p().name)}
        style={{ cursor: "pointer" }}
        class="flex-1 rounded-2xl border border-border/80 bg-card p-5 gap-3.5 hover:border-foreground/25 hover:bg-muted/20 active:opacity-85 justify-between"
      >
        <View class="gap-3">
          <View class="flex-row items-center gap-3.5 min-w-0" style={{ paddingRight: 80 }}>
            <View class="rounded-full border border-border/75 p-0.5 bg-background" style={{ flexShrink: 0 }}>
              <LuminaryAvatar
                id={p().id}
                name={p().name}
                avatarUrl={p().avatarUrl}
                size={54}
              />
            </View>
            <View class="flex-1 min-w-0 gap-1">
              <View class="flex-row items-center gap-1.5 flex-wrap">
                <Text class="text-[17.5px] leading-[22px] font-semibold text-foreground line-clamp-1">
                  {p().name}
                </Text>
                <View
                  class={
                    p().origin === "custom"
                      ? "rounded-full bg-sip-dot/12 px-2 py-0.5"
                      : p().status === "classic"
                        ? "rounded-full bg-muted px-2 py-0.5"
                        : "rounded-full bg-emerald-500/12 dark:bg-emerald-400/15 px-2 py-0.5"
                  }
                >
                  <Text
                    class={
                      p().origin === "custom"
                        ? "text-[10px] font-semibold text-sip-accent"
                        : p().status === "classic"
                          ? "text-[10px] font-semibold text-muted-foreground"
                          : "text-[10px] font-semibold text-emerald-700 dark:text-emerald-300"
                    }
                  >
                    {statusLabel(p())}
                  </Text>
                </View>
                <If when={Boolean(p().hasArchive)}>
                  <View class="rounded-full bg-sip-dot/12 px-2 py-0.5">
                    <Text class="text-[10px] font-semibold tabular-nums text-sip-accent">
                      {p().archiveEpisodeCount && p().archiveEpisodeCount! > 0
                        ? `${p().archiveEpisodeCount} 期`
                        : t("luminaries.archiveBadge")}
                    </Text>
                  </View>
                </If>
              </View>
              <If when={p().nameEn && p().nameEn !== p().name}>
                <Text class="text-[11.5px] tracking-wide text-muted-foreground line-clamp-1">
                  {p().nameEn}
                </Text>
              </If>
            </View>
          </View>

          <Text class="text-[13px] leading-[19px] font-medium text-foreground/88 line-clamp-1">
            {p().tagline}
          </Text>

          <If when={Boolean(p().signatureQuote)}>
            <View class="rounded-xl bg-muted/30 px-3.5 py-2.5">
              <Text class="text-[12.5px] leading-[19px] text-foreground/72 line-clamp-2">
                “{p().signatureQuote}”
              </Text>
            </View>
          </If>
        </View>

        <View class="flex-row items-center justify-between gap-2 pt-2.5 border-t border-border/55">
          <Text class="text-[11.5px] tabular-nums text-muted-foreground">
            {t("luminaries.counts", {
              firsthand: String(p().firsthandCount),
              observer: String(p().observerCount),
            })}
          </Text>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={(p().themes ?? []).slice(0, 2)}>
              {(theme) => (
                <View class="rounded-full bg-muted/75 px-2 py-0.5">
                  <Text class="text-[10.5px] font-medium text-muted-foreground line-clamp-1">{theme()}</Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>

      {/* Independent sibling Follow button so it never triggers card navigation */}
      <View
        testID={`luminary-follow-${p().id}`}
        onPress={() => {
          if (!isBusy()) void toggleFollowLuminary(p().id);
        }}
        role="button"
        accessibilityLabel={p().followed ? t("luminaries.followed") : t("luminaries.follow")}
        accessibilityState={{ selected: p().followed }}
        style={{ position: "absolute", top: 18, right: 18, cursor: "pointer", height: 28, flexShrink: 0 }}
        class={
          p().followed
            ? "flex-row items-center gap-1 rounded-full bg-sip-dot/12 border border-sip-dot/28 px-2.5 hover:bg-sip-dot/18 active:opacity-75"
            : "flex-row items-center gap-1 rounded-full bg-background border border-border px-2.5 hover:bg-accent active:opacity-75"
        }
      >
        <If when={p().followed}>
          <Text class="text-[11px] font-semibold text-sip-accent">✓</Text>
        </If>
        <Text
          class={
            p().followed
              ? "text-[11.5px] font-semibold text-sip-accent"
              : "text-[11.5px] font-medium text-foreground/85"
          }
        >
          {p().followed ? t("luminaries.followed") : t("luminaries.follow")}
        </Text>
      </View>
    </View>
  );
}

export function DiscoverLuminariesTab() {
  const domainFilter = signal<DomainFilter>("all");
  const filterQuery = signal("");
  const createOpen = signal(false);

  effect(() => {
    if (!luminariesLoaded() && !luminariesLoading()) {
      queueMicrotask(() => {
        if (!luminariesLoaded() && !luminariesLoading()) {
          void loadLuminaries({ backgroundSync: true });
        }
      });
    }
  });

  const followedCount = computed(() => luminariesList().filter((p) => p.followed).length);

  const filtered = computed(() => {
    const dom = domainFilter();
    const q = filterQuery().trim().toLowerCase();
    return luminariesList().filter((p) => {
      if (dom === "followed" && !p.followed) return false;
      if (dom !== "all" && dom !== "followed" && p.domain !== dom) return false;
      if (!q) return true;
      const hay = [p.name, p.nameEn, p.tagline, ...(p.aliases ?? []), ...(p.themes ?? [])]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  });

  const rows = computed(() => chunkRows(filtered(), 2));

  return (
    <View testID="discover-luminaries-tab" class="flex-col gap-5">
      {/* Double-rule print editorial masthead */}
      <View class="border-t-2 border-foreground/85 pt-3.5 pb-4 border-b border-border/75 gap-3">
        <View class="flex-row flex-wrap items-end justify-between gap-3">
          <View class="gap-1 flex-1 min-w-0">
            <View class="flex-row items-center gap-2">
              <Text class="text-[10.5px] font-semibold tracking-widest text-sip-accent">
                PROFILES &amp; ARCHIVES
              </Text>
              <If when={luminariesList().length > 0}>
                <Text class="text-[10.5px] text-muted-foreground">·</Text>
                <Text class="text-[10.5px] font-medium tabular-nums text-muted-foreground">
                  {`${luminariesList().length} 位人物`}
                </Text>
              </If>
              <If when={followedCount() > 0}>
                <Text class="text-[10.5px] text-muted-foreground">·</Text>
                <Text class="text-[10.5px] font-semibold tabular-nums text-foreground/80">
                  {`已关注 ${followedCount()}`}
                </Text>
              </If>
            </View>
            <Text class="text-[28px] leading-[34px] font-semibold text-foreground">
              {t("luminaries.title")}
            </Text>
            <Text class="text-[13px] leading-[19px] text-muted-foreground">
              {t("luminaries.subtitle")}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 pb-0.5">
            <SipButton
              testID="luminaries-sync-cloud-btn"
              variant="ghost"
              size="sm"
              icon={RefreshCw}
              label={() => t("luminaries.syncCloud")}
              loadingLabel={t("luminaries.syncing")}
              loading={luminariesSyncingCloud}
              onPress={() => void syncLuminariesFromCloud(false)}
            />
            <SipButton
              testID="luminaries-add-person-btn"
              variant="primary"
              size="sm"
              icon={UserPlus}
              label={() => t("luminaries.addPerson")}
              onPress={() => createOpen.set(true)}
            />
          </View>
        </View>
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-2.5">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Each of={DOMAIN_FILTERS}>
            {(opt) => {
              const active = () => domainFilter() === opt().id;
              const badge = () =>
                opt().id === "followed" && followedCount() > 0 ? ` ${followedCount()}` : "";
              return (
                <View
                  testID={`luminaries-filter-${opt().id}`}
                  role="button"
                  accessibilityLabel={t(opt().labelKey)}
                  accessibilityState={{ selected: active() }}
                  onPress={() => domainFilter.set(opt().id)}
                  style={{ cursor: "pointer", height: 28 }}
                  class={
                    active()
                      ? "flex-row items-center rounded-full border border-transparent bg-primary px-3 active:opacity-75"
                      : "flex-row items-center rounded-full border border-border bg-card px-3 hover:bg-accent active:opacity-75"
                  }
                >
                  <Text
                    class={
                      active()
                        ? "text-[12px] font-medium text-primary-foreground"
                        : "text-[12px] text-muted-foreground"
                    }
                  >
                    {t(opt().labelKey) + badge()}
                  </Text>
                </View>
              );
            }}
          </Each>
        </View>
        <DiscoverFilterInput
          testID="luminaries-search-input"
          value={filterQuery}
          onChange={(v) => filterQuery.set(v)}
          onSubmit={() => {}}
          placeholder={t("luminaries.searchPlaceholder")}
          width={240}
        />
      </View>

      <If when={luminariesError() && luminariesList().length === 0}>
        <View class="rounded-xl border border-border bg-card p-6 items-center gap-2">
          <Text class="text-[13px] text-muted-foreground">{luminariesError()}</Text>
          <SipButton
            variant="secondary"
            size="sm"
            label={() => t("discover.catalogRetry")}
            onPress={() => void loadLuminaries({ force: true })}
          />
        </View>
      </If>

      <If when={luminariesLoading() && luminariesList().length === 0}>
        <View class="rounded-xl border border-border bg-card p-8 items-center">
          <Text class="text-[13px] text-muted-foreground">{t("discover.catalogWorking")}</Text>
        </View>
      </If>

      <If when={!luminariesLoading() && filtered().length === 0 && !luminariesError()}>
        <View class="rounded-2xl border border-border bg-card p-8 items-center gap-2">
          <Text class="text-[14px] font-medium text-foreground">{t("luminaries.emptyTitle")}</Text>
          <Text class="text-[12.5px] text-muted-foreground">{t("luminaries.emptyHint")}</Text>
          <View class="pt-1">
            <SipButton
              variant="primary"
              size="sm"
              icon={UserPlus}
              label={() => t("luminaries.addPerson")}
              onPress={() => createOpen.set(true)}
            />
          </View>
        </View>
      </If>

      <If when={rows().length > 0}>
        <View class="gap-4">
          <Each of={rows()}>
            {(row) => (
              <View class="flex-row gap-4">
                <Each of={row()}>
                  {(person) => <LuminaryCard person={person()} />}
                </Each>
                <If when={row().length < 2}>
                  <View class="flex-1" />
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>

      <CreateLuminaryDialog open={createOpen} onClose={() => createOpen.set(false)} />
    </View>
  );
}

export const _checkRef = Check;
