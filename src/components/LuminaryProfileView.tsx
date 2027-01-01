/**
 * [INPUT]: depends on nsh primitives (colorScheme, computed, effect, Image, openUrl, Scroll, signal, Text, View, WebView), Menu from "nsh/desktop", appStore (activeChannel, openAiArtifactModal, openDiscoverPage, openSettingsPage, openSingleUrlInReader, sidebarVisible), bookStore (bookServer), store/luminaries, LuminaryModals, PlatformIcon, SipButton, SipTooltip, Icons, i18n, tokens (activeThemePalette, SIP_ACCENT), aiArtifacts (buildArtifactCanvasHtml, AiArtifact)
 * [OUTPUT]: exports LuminaryProfileView — publication-grade monograph profile inspired by The New Yorker / The Economist / The Atlantic: serif masthead, fixed platform icon+name bar, 4 crisp underline tabs (人物百科 / 动态与文章 / 访谈与视频 / 相关书籍), Economist-style metric ribbon, native Mermaid visual map with AI rewrite, FxEmbed X card + X cookie latest 5 + Blog RSS latest 5 + Bluesky top mentions + influential essays, screening room with multi-source switching, and book jacket gallery with one-click in-app book search
 * [POS]: Full-width Studio view inside SipShell when activeChannel().mode === "luminary"
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { colorScheme, computed, effect, Image, openUrl, Scroll, signal, Text, View, WebView } from "nsh";
import { Menu, type MenuItem } from "nsh/desktop";
import {
  activeChannel,
  openAiArtifactModal,
  openDiscoverPage,
  openImageLightbox,
  openSettingsPage,
  sidebarVisible,
} from "../store/appStore";
import { bookServer } from "../store/bookStore";
import {
  activeLuminaryDetail,
  askAssistantAboutLuminary,
  enrichCustomLuminary,
  fetchLuminaryDetail,
  loadLuminaryBooks,
  loadLuminaryLiveFeed,
  loadLuminaryLocalMentions,
  luminaryArchiveSummaryMap,
  luminaryBooksLoadingId,
  luminaryBooksMap,
  luminaryDetailError,
  luminaryDetailLoading,
  luminaryEnrichingId,
  luminaryFollowingId,
  luminaryLastTabMap,
  luminaryLiveFeedLoadingId,
  luminaryLiveFeedMap,
  luminaryLocalMentionsMap,
  luminaryOpeningItemKey,
  luminaryRefreshingId,
  luminaryRefreshNotice,
  luminarySubscribingSourceUrl,
  openLuminaryArticleUrlInSip,
  openLuminaryItemInSip,
  openLuminaryLocalArticle,
  openLuminaryLocalBook,
  refreshLuminaryItems,
  removeLuminaryItem,
  searchBookInSip,
  setLuminaryLastTab,
  subscribeLuminaryOfficialSource,
  syncLuminaryArchive,
  toggleFollowLuminary,
} from "../store/luminaries";
import type {
  LuminaryBook,
  LuminaryDetail,
  LuminaryDomain,
  LuminaryItem,
  LuminaryOfficialSource,
} from "../types";
import type { AiArtifact } from "../utils/aiArtifacts";
import { buildArtifactCanvasHtml } from "../utils/aiArtifacts";
import { t } from "../utils/i18n";
import { activeThemePalette, SIP_ACCENT } from "../utils/tokens";
import { chunkRows } from "./DiscoverPrimitives";
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  Feather,
  FileText,
  Globe,
  Headphones,
  Heart,
  Ico,
  Languages,
  Maximize2,
  PanelLeftOpen,
  Play,
  RefreshCw,
  Rss,
  Search,
  Tv,
  X,
} from "./Icons";
import { LuminaryArchiveMediaPanel } from "./LuminaryArchiveMediaPanel";
import { LuminaryArchiveQuotesPanel } from "./LuminaryArchiveQuotesPanel";
import { AddLuminaryItemDialog, DeleteLuminaryDialog, LuminaryAvatar } from "./LuminaryModals";
import { PlatformIcon } from "./PlatformIcon";
import { SipButton } from "./SipButton";
import { isMacPlatform, SipTooltip } from "./SipTooltip";

type ProfileTab = "wiki" | "media" | "books" | "feed" | "quotes";
type MediaSubFilter = "all" | "video" | "podcast";
type SocialPulseTab = "x" | "bluesky";

function domainLabel(domain: LuminaryDomain): string {
  switch (domain) {
    case "ai-tech": return t("luminaries.domainAiTech");
    case "business-invest": return t("luminaries.domainBusinessInvest");
    case "builders-thinkers": return t("luminaries.domainBuildersThinkers");
    case "leadership-state": return t("luminaries.domainLeadershipState");
  }
}

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 10000) {
    const w = n / 10000;
    return w >= 100 ? `${Math.round(w)}万` : `${w.toFixed(1)}万`;
  }
  return String(n);
}

function formatShortDate(ms: number): string {
  if (!ms || ms <= 0) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function platformDisplayName(platform: string): string {
  switch (platform.toLowerCase()) {
    case "youtube": return "YouTube";
    case "bilibili": return "B站";
    case "ted": return "TED";
    case "podcast": return "播客";
    case "x": return "X";
    case "bluesky": return "Bluesky";
    case "wikipedia": return "维基百科";
    case "rss": return "博客 RSS";
    default: return "网页";
  }
}

function isSubscribableSource(src: LuminaryOfficialSource): boolean {
  const p = src.platform.toLowerCase();
  return p === "rss" || p === "podcast" || p === "youtube" || p === "x";
}

function SourceChip(props: { source: LuminaryOfficialSource }) {
  const s = () => props.source;
  const p = () => s().platform.toLowerCase();
  const usePlatformAsset = () =>
    p() === "x" || p() === "bilibili" || p() === "ted" || p() === "bluesky";
  const fallbackIcon = () => {
    switch (p()) {
      case "rss": return Rss;
      case "youtube": return Tv;
      case "podcast": return Headphones;
      case "wikipedia": return BookOpen;
      default: return Globe;
    }
  };
  const subBusy = () => luminarySubscribingSourceUrl() === s().url;
  const chipLabel = () => (p() === "wikipedia" ? "维基百科" : s().label);

  return (
    <View class="flex-row items-center rounded-full border border-border/80 bg-card/90 pl-2.5 pr-1.5 py-1 gap-1.5 hover:border-foreground/25">
      <View
        role="button"
        onPress={() => void openUrl(s().url)}
        style={{ cursor: "pointer" }}
        class="flex-row items-center gap-1.5 active:opacity-75"
      >
        <If
          when={usePlatformAsset()}
          else={<Ico icon={fallbackIcon()} size={12.5} class="text-muted-foreground" />}
        >
          <PlatformIcon platform={p()} size={13} variant="glyph" />
        </If>
        <Text class="text-[12px] font-medium text-foreground/90">{chipLabel()}</Text>
      </View>
      <If when={isSubscribableSource(s())}>
        <View
          role="button"
          accessibilityLabel={t("luminaries.subscribe")}
          tooltip={<SipTooltip label={() => `${t("luminaries.subscribe")} ${s().label}`} />}
          onPress={() => {
            if (!subBusy()) void subscribeLuminaryOfficialSource(s().url, s().platform, s().label);
          }}
          style={{ cursor: "pointer", height: 18 }}
          class="rounded-full bg-muted/80 px-1.5 items-center justify-center hover:bg-sip-dot/15 active:opacity-70"
        >
          <Text class="text-[10.5px] font-medium text-muted-foreground">
            {subBusy() ? "…" : t("luminaries.subscribe")}
          </Text>
        </View>
      </If>
    </View>
  );
}

function SectionEyebrow(props: {
  num?: string;
  platformIcon?: string;
  icon?: string;
  title: string;
  right?: () => unknown;
}) {
  return (
    <View class="flex-row items-center justify-between gap-3 pb-2.5 border-b border-border/70">
      <View class="flex-row items-center gap-2.5 min-w-0">
        <If when={Boolean(props.platformIcon)}>
          <PlatformIcon platform={props.platformIcon!} size={16} variant="glyph" />
        </If>
        <If when={!props.platformIcon && Boolean(props.icon)}>
          <Ico icon={props.icon!} size={15} class={SIP_ACCENT.text} />
        </If>
        <If when={!props.platformIcon && !props.icon && Boolean(props.num)}>
          <Text class="text-[11px] font-semibold tabular-nums tracking-widest text-sip-accent">
            {props.num}
          </Text>
        </If>
        <Text
          class="text-[19px] font-semibold text-foreground"
        >
          {props.title}
        </Text>
      </View>
      <If when={Boolean(props.right)}>
        <View class="flex-row items-center gap-2">{props.right?.() as never}</View>
      </If>
    </View>
  );
}

function stripBulletPrefix(raw: string): string {
  return raw.replace(/^(?:\s+|[-—–•*·]\s+|[—–•·]\s*)+/, "").trim();
}

function parseBoldSpans(raw: string): Array<{ text: string; bold: boolean }> {
  const parts: Array<{ text: string; bold: boolean }> = [];
  const regex = /\*\*(.+?)\*\*/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    if (match.index > last) {
      parts.push({ text: raw.slice(last, match.index), bold: false });
    }
    parts.push({ text: match[1], bold: true });
    last = match.index + match[0].length;
  }
  if (last < raw.length) {
    parts.push({ text: raw.slice(last), bold: false });
  }
  return parts.length > 0 ? parts : [{ text: raw, bold: false }];
}

function TakeawayBulletList(props: { items: string[] }) {
  const clean = () => props.items.map(stripBulletPrefix).filter(Boolean);
  return (
    <If when={clean().length > 0}>
      <View class="rounded-xl bg-muted/30 px-4 py-3 gap-2">
        <Each of={clean()}>
          {(pt) => {
            const spans = () => parseBoldSpans(pt());
            return (
              <View class="flex-row items-start gap-2.5">
                <View
                  class="bg-sip-accent/70"
                  style={{ width: 5, height: 5, borderRadius: 3, marginTop: 7, flexShrink: 0 }}
                />
                <Text class="text-[12.5px] leading-[19.5px] text-foreground/82 flex-1 min-w-0">
                  <Each of={spans()}>
                    {(sp) => (
                      <Text class={sp().bold ? "font-semibold text-foreground" : ""}>
                        {sp().text}
                      </Text>
                    )}
                  </Each>
                </Text>
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

function BookJacketCard(props: { book: LuminaryBook; index: number }) {
  const b = () => props.book;
  const brokenUrl = signal<string | null>(null);
  const relationLabel = () => {
    switch (b().relation) {
      case "authored": return t("luminaries.bookAuthored");
      case "discovered": return t("luminaries.bookDiscovered");
      default: return t("luminaries.bookAbout");
    }
  };
  const displayTitle = () => b().titleZh || b().title;

  return (
    <View
      testID={`luminary-book-card-${props.index}`}
      class="flex-1 min-w-0 flex-row gap-4 rounded-2xl border border-border/75 bg-card p-5 hover:border-foreground/22"
    >
      {/* Museum-grade Book Jacket Cover */}
      <View
        class="rounded-xl overflow-hidden border border-border/80 bg-muted/55 items-center justify-center"
        style={{ width: 96, height: 140, flexShrink: 0 }}
      >
        <If
          when={Boolean(b().coverUrl) && brokenUrl() !== b().coverUrl}
          else={
            <View
              class="w-full h-full justify-between"
              style={{ padding: 10, backgroundColor: "rgba(24,24,27,0.90)" }}
            >
              <Text style={{ color: "rgba(255,255,255,0.6)", fontSize: 9, letterSpacing: 0.8, fontWeight: "600" }}>
                {relationLabel()}
              </Text>
              <Text
                style={{ color: "#FFFFFF", fontSize: 12, lineHeight: 16, fontWeight: "600" }}
                class="line-clamp-4"
              >
                {displayTitle()}
              </Text>
              <Text style={{ color: "rgba(255,255,255,0.58)", fontSize: 9.5 }} class="line-clamp-1">
                {b().author || ""}
              </Text>
            </View>
          }
        >
          <Image
            src={b().coverUrl!}
            style={{ width: 96, height: 140 }}
            class="object-cover"
            onError={() => brokenUrl.set(b().coverUrl ?? null)}
          />
        </If>
      </View>

      {/* Book Editorial Metadata */}
      <View class="flex-1 min-w-0 justify-between gap-2.5">
        <View class="gap-1.5">
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <View
              class={
                b().relation === "authored"
                  ? "rounded-full bg-sip-dot/12 px-2 py-0.5"
                  : "rounded-full bg-muted px-2 py-0.5"
              }
            >
              <Text
                class={
                  b().relation === "authored"
                    ? "text-[10px] font-semibold text-sip-accent"
                    : "text-[10px] font-semibold text-muted-foreground"
                }
              >
                {relationLabel()}
              </Text>
            </View>
            <If when={Boolean(b().rating && b().rating! > 0)}>
              <Text class="text-[11px] font-semibold tabular-nums text-sip-accent">
                {`★ ${b().rating!.toFixed(1)}`}
              </Text>
            </If>
            <If when={Boolean(b().source)}>
              <Text class="text-[10.5px] text-muted-foreground">{b().source}</Text>
            </If>
          </View>
          <Text class="text-[16px] leading-[22px] font-semibold text-foreground line-clamp-2">
            {displayTitle()}
          </Text>
          <Text class="text-[12px] text-muted-foreground line-clamp-1">
            {[b().author, b().year ? String(b().year) : ""].filter(Boolean).join(" · ")}
          </Text>
          <If when={Boolean(b().blurb)}>
            <Text class="text-[12.5px] leading-[19px] text-foreground/75 line-clamp-3">
              {b().blurb}
            </Text>
          </If>
        </View>
        <View class="flex-row items-center gap-2 pt-0.5">
          <SipButton
            testID={`luminary-book-search-${props.index}`}
            size="xs"
            variant="secondary"
            icon={Search}
            label={() => t("luminaries.bookSearchInSip")}
            onPress={() => searchBookInSip(b().searchQuery || b().titleZh || b().title)}
          />
          <If when={Boolean(b().detailUrl)}>
            <View
              role="button"
              accessibilityLabel={t("luminaries.openExternal")}
              tooltip={<SipTooltip label={() => t("luminaries.openExternal")} />}
              onPress={() => void openUrl(b().detailUrl!)}
              style={{ width: 26, height: 26, cursor: "pointer" }}
              class="rounded-md items-center justify-center hover:bg-accent active:opacity-75"
            >
              <Ico icon={ExternalLink} size={12.5} class="text-muted-foreground" />
            </View>
          </If>
        </View>
      </View>
    </View>
  );
}

function MediaScreeningRow(props: { item: LuminaryItem; hero?: boolean }) {
  const it = () => props.item;
  const isHero = () => Boolean(props.hero);
  const busy = () => luminaryOpeningItemKey() === `${it().id}:${it().url}`;
  const showAltTitle = () => Boolean(it().titleZh) && it().titleZh !== it().title;
  const p = () => it().platform.toLowerCase();
  const isPlatformAsset = () => p() === "bilibili" || p() === "ted";
  const brokenThumb = signal<string | null>(null);
  const thumbUrl = () => {
    const raw = it().thumbnailUrl?.trim();
    return raw && brokenThumb() !== raw ? raw : null;
  };
  const thumbW = () => (isHero() ? 320 : 196);
  const thumbH = () => (isHero() ? 180 : 110);

  return (
    <View
      testID={`luminary-item-${it().id}`}
      class={
        isHero()
          ? "rounded-2xl border border-border/80 bg-card p-5 gap-4 mb-2"
          : "py-4 px-2.5 rounded-2xl border-b border-border/50 gap-3 hover:bg-muted/20"
      }
    >
      <View class={isHero() ? "flex-row items-center gap-6" : "flex-row items-start gap-4"}>
        {/* 16:9 Media Cover Thumbnail */}
        <View
          testID={`luminary-media-thumb-${it().id}`}
          role="button"
          accessibilityLabel={it().titleZh || it().title}
          onPress={() => void openLuminaryItemInSip(it())}
          class="rounded-xl overflow-hidden border border-border/70 bg-muted/50 items-center justify-center hover:opacity-92 active:opacity-82"
          style={{ width: thumbW(), height: thumbH(), flexShrink: 0, cursor: "pointer", position: "relative" }}
        >
          <If
            when={Boolean(thumbUrl())}
            else={
              <View
                class="w-full h-full justify-between"
                style={{ padding: isHero() ? 16 : 11, backgroundColor: "rgba(24,24,27,0.90)" }}
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text style={{ color: "rgba(255,255,255,0.65)", fontSize: 10, fontWeight: "600" }}>
                    {platformDisplayName(it().platform)}
                  </Text>
                  <Ico icon={Play} size={isHero() ? 14 : 11} class="text-white/80" />
                </View>
                <Text
                  style={{
                    color: "#FFFFFF",
                    fontSize: isHero() ? 15 : 11.5,
                    lineHeight: isHero() ? 21 : 15,
                    fontWeight: "600",
                  }}
                  class="line-clamp-2"
                >
                  {it().titleZh || it().title}
                </Text>
                <Text style={{ color: "rgba(255,255,255,0.55)", fontSize: 9.5 }}>
                  {it().publishedYear || ""}
                </Text>
              </View>
            }
          >
            <Image
              src={thumbUrl()!}
              style={{ width: thumbW(), height: thumbH() }}
              class="object-cover"
              onError={() => brokenThumb.set(it().thumbnailUrl ?? null)}
            />
          </If>
          <If when={Boolean(it().duration)}>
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
                {it().duration}
              </Text>
            </View>
          </If>
        </View>

        {/* Right Editorial Column */}
        <View class="flex-1 min-w-0 gap-2">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5 flex-wrap flex-1 min-w-0">
              <If when={isHero()}>
                <View class="rounded-full bg-foreground px-2.5 py-0.5">
                  <Text class="text-[10px] font-semibold tracking-wider text-background">
                    精选首推
                  </Text>
                </View>
              </If>
              <If
                when={isPlatformAsset()}
                else={
                  <Ico
                    icon={it().mediaType === "podcast" ? Headphones : Tv}
                    size={12.5}
                    class={SIP_ACCENT.text}
                  />
                }
              >
                <PlatformIcon platform={p()} size={12.5} variant="glyph" />
              </If>
              <Text class="text-[11.5px] font-semibold tracking-wide text-sip-accent">
                {platformDisplayName(it().platform)}
              </Text>
              <If when={Boolean(it().authorOrHost)}>
                <Text class="text-[11.5px] text-muted-foreground line-clamp-1">
                  · {it().authorOrHost}
                </Text>
              </If>
              <If when={Boolean(it().publishedYear)}>
                <Text class="text-[11.5px] tabular-nums text-muted-foreground">
                  · {it().publishedYear}
                </Text>
              </If>
              <If when={busy()}>
                <Text class="text-[11px] font-medium text-sip-accent">
                  · {t("luminaries.opening")}
                </Text>
              </If>
            </View>
            <View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}>
              <View
                role="button"
                accessibilityLabel={t("luminaries.openExternal")}
                tooltip={<SipTooltip label={() => t("luminaries.openExternal")} />}
                onPress={() => void openUrl(it().url)}
                style={{ width: 26, height: 26, cursor: "pointer" }}
                class="rounded-md items-center justify-center hover:bg-accent active:opacity-75"
              >
                <Ico icon={ExternalLink} size={12.5} class="text-muted-foreground" />
              </View>
              <View
                testID={`luminary-remove-item-${it().id}`}
                role="button"
                accessibilityLabel={t("luminaries.removeItem")}
                tooltip={<SipTooltip label={() => it().curationSource === "editorial" ? t("luminaries.hideItem") : t("luminaries.removeItem")} />}
                onPress={() => void removeLuminaryItem(it())}
                style={{ width: 26, height: 26, cursor: "pointer" }}
                class="rounded-md items-center justify-center hover:bg-accent active:opacity-75"
              >
                <Ico icon={X} size={12.5} class="text-muted-foreground" />
              </View>
            </View>
          </View>

          {/* Clickable title, original subtitle, and summary directly open Sip player */}
          <View
            testID={`luminary-open-item-${it().id}`}
            role="button"
            accessibilityLabel={it().titleZh || it().title}
            onPress={() => void openLuminaryItemInSip(it())}
            style={{ cursor: "pointer" }}
            class="gap-1.5 hover:opacity-80 active:opacity-65"
          >
            <Text
              class={
                isHero()
                  ? "text-[20px] leading-[28px] font-semibold text-foreground line-clamp-2"
                  : "text-[16px] leading-[23px] font-semibold text-foreground line-clamp-2"
              }
            >
              {it().titleZh || it().title}
            </Text>
            <If when={showAltTitle()}>
              <Text class="text-[12px] leading-[17px] text-muted-foreground line-clamp-1">
                {it().title}
              </Text>
            </If>
            <If when={Boolean(it().whyWatch)}>
              <Text class="text-[13px] leading-[20px] text-foreground/80 line-clamp-2">
                {it().whyWatch}
              </Text>
            </If>
          </View>

          <If when={(it().altSources ?? []).length > 0}>
            <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
              <Each of={it().altSources ?? []}>
                {(alt) => {
                  const altBusy = () => luminaryOpeningItemKey() === `${it().id}:${alt().url}`;
                  return (
                    <SipButton
                      testID={`luminary-open-alt-${it().id}-${alt().platform}`}
                      size="xs"
                      variant="secondary"
                      label={() => alt().label}
                      loading={altBusy}
                      onPress={() => void openLuminaryItemInSip(it(), alt().url, alt().platform)}
                    />
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </View>

      <TakeawayBulletList items={it().takeaways ?? []} />
    </View>
  );
}

function EssayRow(props: { item: LuminaryItem }) {
  const it = () => props.item;
  const busy = () => luminaryOpeningItemKey() === `${it().id}:${it().url}`;
  const showAltTitle = () => Boolean(it().titleZh) && it().titleZh !== it().title;
  return (
    <View
      testID={`luminary-item-${it().id}`}
      class="py-4 px-2 rounded-xl border-b border-border/50 flex-row items-start justify-between gap-5 hover:bg-muted/20"
    >
      <View style={{ width: 78, flexShrink: 0 }} class="pt-0.5 gap-0.5">
        <If when={Boolean(it().publishedYear)}>
          <Text class="text-[12.5px] font-semibold tabular-nums text-sip-accent">
            {it().publishedYear}
          </Text>
        </If>
        <If when={Boolean(it().duration)}>
          <Text class="text-[11px] tabular-nums text-muted-foreground">{it().duration}</Text>
        </If>
      </View>
      <View class="flex-1 min-w-0 gap-1">
        <If when={Boolean(it().authorOrHost)}>
          <Text class="text-[11px] font-medium text-muted-foreground">{it().authorOrHost}</Text>
        </If>
        <Text class="text-[16.5px] leading-[23px] font-semibold text-foreground">
          {it().titleZh || it().title}
        </Text>
        <If when={showAltTitle()}>
          <Text class="text-[12px] leading-[17px] text-muted-foreground line-clamp-1">
            {it().title}
          </Text>
        </If>
        <If when={Boolean(it().whyWatch)}>
          <Text class="text-[12.5px] leading-[19px] text-foreground/75 line-clamp-2">
            {it().whyWatch}
          </Text>
        </If>
      </View>
      <View class="flex-row items-center gap-1.5 pt-1" style={{ flexShrink: 0 }}>
        <SipButton
          testID={`luminary-open-item-${it().id}`}
          size="xs"
          variant="secondary"
          icon={FileText}
          label={() => t("luminaries.openArticle")}
          loading={busy}
          onPress={() => void openLuminaryItemInSip(it())}
        />
        <View
          role="button"
          accessibilityLabel={t("luminaries.openExternal")}
          tooltip={<SipTooltip label={() => t("luminaries.openExternal")} />}
          onPress={() => void openUrl(it().url)}
          style={{ width: 26, height: 26, cursor: "pointer" }}
          class="rounded-md items-center justify-center hover:bg-accent active:opacity-75"
        >
          <Ico icon={ExternalLink} size={12.5} class="text-muted-foreground" />
        </View>
      </View>
    </View>
  );
}

export function LuminaryProfileView() {
  const mac = isMacPlatform();
  const activeTab = signal<ProfileTab>("wiki");
  const socialPulseTab = signal<SocialPulseTab>("x");
  const featureExpanded = signal(false);
  const mediaSubFilter = signal<MediaSubFilter>("all");
  const showBilingual = signal(true);
  const addItemOpen = signal(false);
  const deleteOpen = signal(false);

  const personId = computed(() => {
    const ch = activeChannel();
    return ch.mode === "luminary" ? ch.personId : "";
  });

  let lastPersonId = "";
  effect(() => {
    const id = personId();
    if (!id || id === lastPersonId) return;
    lastPersonId = id;
    queueMicrotask(() => {
      const saved = (luminaryLastTabMap()[id] as ProfileTab | undefined) || "wiki";
      activeTab.set(saved);
      featureExpanded.set(false);
      mediaSubFilter.set("all");
      const current = activeLuminaryDetail();
      if (current && current.id === id) {
        const hasX = current.officialSources.some((s) => s.platform === "x");
        socialPulseTab.set(hasX ? "x" : "bluesky");
        if ((current.archiveSources?.length ?? 0) > 0) {
          void syncLuminaryArchive(id, false);
        }
        void loadLuminaryLocalMentions(id);
        if (saved === "feed") void loadLuminaryLiveFeed(id, false);
        if (saved === "books") void loadLuminaryBooks(id, false);
      } else {
        void loadLuminaryLocalMentions(id);
        void fetchLuminaryDetail(id).then((d) => {
          if (!d) return;
          const hasX = d.officialSources.some((s) => s.platform === "x");
          socialPulseTab.set(hasX ? "x" : "bluesky");
          if ((d.archiveSources?.length ?? 0) > 0) {
            void syncLuminaryArchive(id, false);
          }
          if (saved === "feed") void loadLuminaryLiveFeed(id, false);
          if (saved === "books") void loadLuminaryBooks(id, false);
        });
      }
    });
  });

  const detail = () => {
    const d = activeLuminaryDetail();
    return d && d.id === personId() ? d : null;
  };

  const hasArchive = computed(() => {
    const d = detail();
    return Boolean(
      (d?.archiveSources?.length ?? 0) > 0 ||
        (personId() && (luminaryArchiveSummaryMap()[personId()]?.totalEpisodes ?? 0) > 0),
    );
  });

  const archiveSummary = () => {
    const id = personId();
    return id ? luminaryArchiveSummaryMap()[id] ?? null : null;
  };

  function selectTab(tab: ProfileTab) {
    activeTab.set(tab);
    const id = personId();
    if (!id) return;
    setLuminaryLastTab(id, tab);
    if (tab === "feed") void loadLuminaryLiveFeed(id, false);
    if (tab === "books") void loadLuminaryBooks(id, false);
    if ((tab === "media" || tab === "quotes") && hasArchive()) {
      void syncLuminaryArchive(id, false);
    }
  }

  const mediaItems = computed(() =>
    (detail()?.items ?? []).filter((it) => it.mediaType === "video" || it.mediaType === "podcast"),
  );
  const filteredMedia = computed(() => {
    const sf = mediaSubFilter();
    return mediaItems().filter((it) => sf === "all" || it.mediaType === sf);
  });
  const essayItems = computed(() =>
    (detail()?.items ?? []).filter((it) => it.mediaType === "article" || it.mediaType === "social"),
  );
  const featuredPicks = computed(() => {
    const typeRank = (mt: string) => (mt === "video" ? 0 : mt === "podcast" ? 1 : 2);
    return (detail()?.items ?? [])
      .filter((it) => it.featured)
      .slice()
      .sort((a, b) => typeRank(a.mediaType) - typeRank(b.mediaType))
      .slice(0, 8);
  });
  const engineLabel = () => {
    const eng = liveFeed()?.translationEngine;
    if (eng === "ai") return t("luminaries.engineAi");
    if (eng === "google") return t("luminaries.engineGoogle");
    return "";
  };

  const liveFeed = () => {
    const id = personId();
    return id ? luminaryLiveFeedMap()[id] ?? null : null;
  };
  const liveFeedBusy = () => Boolean(personId() && luminaryLiveFeedLoadingId() === personId());

  const resolvedBooks = computed<LuminaryBook[]>(() => {
    const id = personId();
    const enriched = id ? luminaryBooksMap()[id] : undefined;
    if (enriched && enriched.length > 0) return enriched;
    return detail()?.books ?? [];
  });
  const booksBusy = () => Boolean(personId() && luminaryBooksLoadingId() === personId());

  const refreshBusy = () => Boolean(personId() && luminaryRefreshingId() === personId());
  const enrichBusy = () => Boolean(personId() && luminaryEnrichingId() === personId());
  const refreshNoticeText = () => {
    const n = luminaryRefreshNotice();
    return n && n.id === personId() ? n.text : null;
  };

  const localMentions = () => {
    const id = personId();
    return id ? luminaryLocalMentionsMap()[id] ?? null : null;
  };
  const hasLocalMentions = computed(() => {
    const m = localMentions();
    return Boolean(m && ((m.books?.length ?? 0) > 0 || (m.articles?.length ?? 0) > 0));
  });

  function isProfileSparse(d: LuminaryDetail): boolean {
    return !((d.dossier?.summary?.length ?? 0) > 0 || (d.dossier?.featureChapters?.length ?? 0) > 0);
  }

  function shouldHideFeedTab(d: LuminaryDetail): boolean {
    return (
      d.origin === "custom" &&
      d.status === "classic" &&
      !(d.officialSources ?? []).some((s) => s.platform === "x" || s.platform === "rss") &&
      essayItems().length === 0
    );
  }

  effect(() => {
    const d = detail();
    if (d && shouldHideFeedTab(d) && activeTab() === "feed") {
      activeTab.set("wiki");
      setLuminaryLastTab(d.id, "wiki");
    }
  });

  function openMoreMenu(d: LuminaryDetail, pos: { x: number; y: number }) {
    const items: MenuItem[] = [
      { label: t("luminaries.refresh"), onSelect: () => void refreshLuminaryItems(d.id) },
      { label: t("luminaries.addLink"), onSelect: () => addItemOpen.set(true) },
    ];
    if (d.origin === "custom") {
      items.push({
        label: isProfileSparse(d) ? t("luminaries.enrichBtn") : t("luminaries.reEnrichBtn"),
        onSelect: () => void enrichCustomLuminary(d.id, { refreshItems: true }),
      });
      items.push({ type: "separator" });
      items.push({ label: t("luminaries.deletePerson"), onSelect: () => deleteOpen.set(true) });
    }
    void Menu.popup(items, pos);
  }

  function buildMermaidArtifact(d: LuminaryDetail): AiArtifact | null {
    const code = d.dossier?.mermaidCode?.trim();
    if (!code) return null;
    return {
      id: `luminary-mermaid-${d.id}`,
      kind: "mermaid",
      title: d.dossier?.mermaidTitle || d.name,
      code,
      streaming: false,
      mermaid: { svg: null, diagramType: "flowchart" },
    };
  }

  const tabs = computed<{ id: ProfileTab; label: string; count?: number }[]>(() => {
    const arch = archiveSummary();
    const d = detail();
    const list: { id: ProfileTab; label: string; count?: number }[] = [
      { id: "wiki", label: t("luminaries.tabWiki") },
      {
        id: "media",
        label: hasArchive() ? t("luminaries.tabMediaArchive") : t("luminaries.tabMedia"),
        count: hasArchive() ? arch?.totalEpisodes || mediaItems().length : mediaItems().length,
      },
      {
        id: "books",
        label: t("luminaries.tabBooks"),
        count: resolvedBooks().length + (arch?.totalMentionedBooks ?? 0),
      },
    ];
    if (!d || !shouldHideFeedTab(d)) {
      list.push({ id: "feed", label: t("luminaries.tabFeed") });
    }
    if (hasArchive()) {
      list.push({
        id: "quotes",
        label: t("luminaries.tabQuotes"),
        count: arch?.totalQuotes || undefined,
      });
    }
    return list;
  });

  return (
    <View testID="luminary-profile-view" class="flex-1 min-w-0 bg-background">
      {/* Minimal Sticky Header */}
      <View class="border-b border-border/70 bg-background px-6 items-center">
        <View desktop={{ windowDrag: true }} style={{ height: mac ? 26 : 10 }} class="w-full" />
        <View class="w-full flex-row items-center justify-between gap-3 pb-2.5" style={{ maxWidth: 920 }}>
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <If when={!sidebarVisible()}>
              <View
                role="button"
                accessibilityLabel={t("common.expandSidebar")}
                onPress={() => sidebarVisible.set(true)}
                style={{ width: 28, height: 28, cursor: "pointer" }}
                class="rounded-lg items-center justify-center hover:bg-accent active:opacity-75"
              >
                <Ico icon={PanelLeftOpen} size={15} class="text-muted-foreground" />
              </View>
            </If>
            <View
              testID="luminary-back-btn"
              role="button"
              accessibilityLabel={t("luminaries.backToList")}
              onPress={() => openDiscoverPage("luminaries")}
              style={{ cursor: "pointer", height: 28 }}
              class="flex-row items-center gap-1 rounded-lg px-1.5 hover:bg-accent active:opacity-75"
            >
              <Ico icon={ArrowLeft} size={14} class="text-muted-foreground" />
              <Text class="text-[12.5px] text-muted-foreground">{t("luminaries.backToList")}</Text>
            </View>
          </View>

          <If when={detail()}>
            {(d) => (
              <View class="flex-row items-center gap-1.5">
                <If when={Boolean(refreshNoticeText())}>
                  <Text class="text-[11.5px] text-sip-accent px-1">{refreshNoticeText()}</Text>
                </If>
                <If when={d().origin === "custom"}>
                  <SipButton
                    testID="luminary-enrich-btn"
                    size="sm"
                    variant="secondary"
                    icon={Feather}
                    label={() =>
                      isProfileSparse(d())
                        ? t("luminaries.enrichBtn")
                        : t("luminaries.reEnrichBtn")
                    }
                    loadingLabel={t("luminaries.enrichingBtn")}
                    loading={enrichBusy}
                    onPress={() => void enrichCustomLuminary(d().id, { refreshItems: true })}
                  />
                </If>
                <SipButton
                  testID="luminary-profile-follow-btn"
                  size="sm"
                  variant={d().followed ? "secondary" : "primary"}
                  label={() => (d().followed ? `✓ ${t("luminaries.followed")}` : t("luminaries.follow"))}
                  loading={() => luminaryFollowingId() === d().id}
                  onPress={() => void toggleFollowLuminary(d().id)}
                />
                <SipButton
                  testID="luminary-profile-ask-btn"
                  size="sm"
                  variant="ghost"
                  icon={Feather}
                  label={() => t("luminaries.askAssistant")}
                  onPress={() => void askAssistantAboutLuminary(d())}
                />
                <View
                  testID="luminary-more-btn"
                  role="button"
                  accessibilityLabel={t("luminaries.moreActions")}
                  tooltip={<SipTooltip label={() => t("luminaries.moreActions")} />}
                  onPress={(e) => openMoreMenu(d(), e.pagePosition)}
                  style={{ width: 30, height: 30, cursor: "pointer" }}
                  class="rounded-lg items-center justify-center hover:bg-accent active:opacity-75"
                >
                  <Ico icon={Ellipsis} size={15} class="text-muted-foreground" />
                </View>
              </View>
            )}
          </If>
        </View>
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="px-7 pt-8 pb-16 items-center">
        <View class="w-full" style={{ maxWidth: 920 }}>
          <If when={luminaryDetailLoading() && !detail()}>
            <View class="py-16 items-center">
              <Text class="text-[13px] text-muted-foreground">{t("discover.catalogWorking")}</Text>
            </View>
          </If>

          <If when={luminaryDetailError() && !detail()}>
            <View class="py-12 items-center gap-3">
              <Text class="text-[13px] text-muted-foreground">{luminaryDetailError()}</Text>
              <SipButton
                size="sm"
                variant="secondary"
                label={() => t("discover.catalogRetry")}
                onPress={() => void fetchLuminaryDetail(personId())}
              />
            </View>
          </If>

          <If when={detail()}>
            {(d) => (
              <View class="gap-6">
                {/* Magazine Cover Masthead with Double-Rule Print Framing */}
                <View class="border-t-2 border-foreground/85 pt-6 gap-5">
                  <View class="flex-row items-start gap-6">
                    <View
                      class="rounded-full border border-border/80 p-1 bg-background"
                      style={{ flexShrink: 0 }}
                    >
                      <LuminaryAvatar
                        id={d().id}
                        name={d().name}
                        avatarUrl={d().avatarUrl}
                        size={92}
                      />
                    </View>
                    <View class="flex-1 min-w-0 gap-2">
                      <View class="flex-row items-center gap-2 flex-wrap">
                        <Text class="text-[11px] font-semibold tracking-widest text-sip-accent">
                          {domainLabel(d().domain)}
                        </Text>
                        <Text class="text-[11px] text-muted-foreground">·</Text>
                        <Text class="text-[11px] font-medium tracking-wider text-muted-foreground">
                          {d().origin === "custom"
                            ? t("luminaries.statusCustom")
                            : d().status === "classic"
                              ? t("luminaries.statusClassic")
                              : t("luminaries.statusActive")}
                        </Text>
                      </View>
                      <View class="flex-row items-baseline gap-3.5 flex-wrap">
                        <Text class="text-[38px] leading-[44px] font-semibold text-foreground">
                          {d().name}
                        </Text>
                        <If when={d().nameEn && d().nameEn !== d().name}>
                          <Text class="text-[16px] tracking-wide text-muted-foreground">
                            {d().nameEn}
                          </Text>
                        </If>
                      </View>
                      <Text class="text-[15.5px] leading-[24px] text-foreground/82">
                        {d().tagline}
                      </Text>
                      {/* Fixed Platform Icon + Name Strip */}
                      <If when={(d().officialSources ?? []).length > 0}>
                        <View testID="luminary-official-sources" class="flex-row flex-wrap items-center gap-2 pt-1.5">
                          <Each of={d().officialSources}>
                            {(src) => <SourceChip source={src()} />}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </View>
                </View>

                {/* Editorial Underline Tab Bar */}
                <View class="flex-row items-center gap-8 border-b border-border/80">
                  <Each of={tabs()}>
                    {(tb) => {
                      const active = () => activeTab() === tb().id;
                      const indicatorColor = () => activeThemePalette(colorScheme()).accentDot;
                      return (
                        <View
                          testID={`luminary-tab-${tb().id}`}
                          role="button"
                          accessibilityLabel={tb().label}
                          accessibilityState={{ selected: active() }}
                          onPress={() => selectTab(tb().id)}
                          style={{ cursor: "pointer", paddingBottom: 12, position: "relative" }}
                          class="flex-row items-center gap-1.5 hover:opacity-85 active:opacity-70"
                        >
                          <Text
                            class={
                              active()
                                ? "text-[14.5px] font-semibold text-foreground"
                                : "text-[14.5px] font-medium text-muted-foreground"
                            }
                          >
                            {tb().label}
                          </Text>
                          <If when={typeof tb().count === "number" && tb().count! > 0}>
                            <Text class="text-[11.5px] tabular-nums text-muted-foreground">
                              {tb().count}
                            </Text>
                          </If>
                          <If when={active()}>
                            <View
                              style={{
                                position: "absolute",
                                left: 0,
                                right: 0,
                                bottom: -1,
                                height: 2.5,
                                borderRadius: 2,
                                backgroundColor: indicatorColor(),
                              }}
                            />
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>

                {/* ── TAB 1: 人物百科 (Monocle × Economist × NYT Dossier) ───────────────── */}
                <If when={activeTab() === "wiki"}>
                  <View testID="luminary-panel-wiki" class="gap-10 pt-2">
                    {/* Sparse Custom Profile Enrich Prompt Card (no left border) */}
                    <If when={d().origin === "custom" && isProfileSparse(d()) && !d().localOnly}>
                      <View
                        testID="luminary-enrich-prompt-card"
                        class="rounded-2xl border border-border/70 bg-muted/40 px-5 py-4 flex-row items-center justify-between gap-4 flex-wrap"
                      >
                        <View class="gap-1 flex-1 min-w-0">
                          <Text class="text-[14.5px] font-semibold text-foreground">
                            {t("luminaries.enrichPromptTitle")}
                          </Text>
                          <Text class="text-[12.5px] leading-[19px] text-muted-foreground">
                            {t("luminaries.enrichPromptDesc")}
                          </Text>
                        </View>
                        <SipButton
                          testID="luminary-enrich-card-btn"
                          size="sm"
                          variant="primary"
                          icon={Feather}
                          label={() => t("luminaries.enrichBtn")}
                          loadingLabel={t("luminaries.enrichingBtn")}
                          loading={enrichBusy}
                          onPress={() => void enrichCustomLuminary(d().id, { refreshItems: true })}
                        />
                      </View>
                    </If>

                    {/* Economist-style 4-column Key-Facts Ledger */}
                    <If when={(d().dossier?.metrics ?? []).length > 0}>
                      <View class="border-t-2 border-foreground/80 border-b border-border/75 py-4 flex-row items-stretch">
                        <Each of={d().dossier!.metrics.slice(0, 4)}>
                          {(m, i) => (
                            <View
                              class={`flex-1 min-w-0 px-4 gap-1 ${i() < Math.min(4, d().dossier!.metrics.length) - 1 ? "border-r border-border/60" : ""}`}
                            >
                              <Text class="text-[10.5px] font-semibold tracking-wider text-muted-foreground line-clamp-1">
                                {m().label}
                              </Text>
                              <Text class="text-[18.5px] leading-[24px] font-semibold tabular-nums text-foreground line-clamp-1">
                                {m().value}
                              </Text>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>

                    {/* Opening Pull-Quote Monolith (zero left accent bar) */}
                    <If when={Boolean(d().signatureQuote)}>
                      <View class="rounded-2xl border border-border/60 bg-muted/25 px-8 py-6 gap-1.5">
                        <Text
                          style={{ fontSize: 34, lineHeight: 24, fontWeight: "700" }}
                          class="text-sip-accent/35"
                        >
                          “
                        </Text>
                        <Text class="text-[20px] leading-[32px] font-medium text-foreground">
                          {d().signatureQuote}
                        </Text>
                      </View>
                    </If>

                    {/* 01 · Illustrated Magazine Biography (TIME × Southern Weekly style) */}
                    <View class="gap-4">
                      <SectionEyebrow
                        num="01"
                        title={t("luminaries.wikiOverview")}
                        right={() => (
                          <If when={Boolean(d().dossier?.sourceUrl)}>
                            <View
                              role="button"
                              onPress={() => void openUrl(d().dossier!.sourceUrl!)}
                              style={{ cursor: "pointer" }}
                              class="flex-row items-center gap-1 px-1.5 py-0.5 rounded hover:bg-accent active:opacity-75"
                            >
                              <Text class="text-[11.5px] text-muted-foreground">
                                {t("luminaries.wikiSource")}
                              </Text>
                              <Ico icon={ExternalLink} size={11} class="text-muted-foreground" />
                            </View>
                          </If>
                        )}
                      />

                      {/* Magazine Standfirst */}
                      <If when={Boolean(d().dossier?.featureLead)}>
                        <Text class="text-[18px] leading-[30px] font-medium text-foreground">
                          {d().dossier!.featureLead}
                        </Text>
                      </If>

                      {/* Opening Narrative Paragraphs */}
                      <View class="gap-4">
                        <Each
                          of={
                            (d().dossier?.summary ?? []).length > 0
                              ? d().dossier!.summary
                              : [d().bio]
                          }
                        >
                          {(para) => (
                            <Text class="text-[16px] leading-[30px] text-foreground/86">
                              {para()}
                            </Text>
                          )}
                        </Each>
                      </View>

                      {/* Opening Editorial Photo Plate */}
                      <If when={!featureExpanded() && Boolean(d().dossier?.featureChapters?.[0]?.imageUrl)}>
                        {() => {
                          const first = () => d().dossier!.featureChapters![0];
                          const broken = signal(false);
                          return (
                            <If when={!broken()}>
                              <View class="gap-2.5 pt-2">
                                <View
                                  role="button"
                                  onPress={() => openImageLightbox([first().imageUrl!], 0)}
                                  style={{ cursor: "pointer", height: 380 }}
                                  class="w-full rounded-2xl overflow-hidden border border-border/70 bg-muted/40 hover:opacity-95 active:opacity-85"
                                >
                                  <Image
                                    src={first().imageUrl!}
                                    class="w-full h-full object-cover"
                                    onError={() => broken.set(true)}
                                  />
                                </View>
                                <If when={Boolean(first().imageCaption)}>
                                  <View class="flex-row items-baseline gap-2.5 pb-2 border-b border-border/45">
                                    <Text class="text-[10px] font-semibold tracking-widest text-sip-accent">
                                      FIG. 01
                                    </Text>
                                    <Text class="text-[12px] leading-[18px] text-muted-foreground flex-1 min-w-0">
                                      {first().imageCaption}
                                    </Text>
                                  </View>
                                </If>
                              </View>
                            </If>
                          );
                        }}
                      </If>

                      {/* Full Illustrated Feature Chapters */}
                      <If when={featureExpanded() && (d().dossier?.featureChapters ?? []).length > 0}>
                        <View testID="luminary-wiki-full-feature" class="gap-9 pt-2">
                          <Each of={d().dossier!.featureChapters!}>
                            {(ch, cIdx) => {
                              const imgBroken = signal(false);
                              return (
                                <View class="gap-4 pt-6 border-t border-border/60">
                                  <View class="gap-1.5">
                                    <Text class="text-[10.5px] font-semibold tracking-widest text-sip-accent">
                                      {`CHAPTER ${String(cIdx() + 1).padStart(2, "0")}`}
                                    </Text>
                                    <Text class="text-[21px] leading-[30px] font-semibold text-foreground">
                                      {ch().heading}
                                    </Text>
                                    <If when={Boolean(ch().lead)}>
                                      <Text class="text-[14px] leading-[22px] text-muted-foreground">
                                        {ch().lead}
                                      </Text>
                                    </If>
                                  </View>

                                  <View class="gap-4">
                                    <Each of={ch().paragraphs ?? []}>
                                      {(para) => (
                                        <Text class="text-[16px] leading-[30px] text-foreground/88">
                                          {para()}
                                        </Text>
                                      )}
                                    </Each>
                                  </View>

                                  <If when={Boolean(ch().imageUrl) && !imgBroken()}>
                                    <View class="gap-2.5 pt-1">
                                      <View
                                        role="button"
                                        onPress={() => openImageLightbox([ch().imageUrl!], 0)}
                                        style={{ cursor: "pointer", height: 380 }}
                                        class="w-full rounded-2xl overflow-hidden border border-border/70 bg-muted/40 hover:opacity-95 active:opacity-85"
                                      >
                                        <Image
                                          src={ch().imageUrl!}
                                          class="w-full h-full object-cover"
                                          onError={() => imgBroken.set(true)}
                                        />
                                      </View>
                                      <If when={Boolean(ch().imageCaption)}>
                                        <View class="flex-row items-baseline gap-2.5 pb-2 border-b border-border/45">
                                          <Text class="text-[10px] font-semibold tracking-widest text-sip-accent">
                                            {`FIG. ${String(cIdx() + 1).padStart(2, "0")}`}
                                          </Text>
                                          <Text class="text-[12px] leading-[18px] text-muted-foreground flex-1 min-w-0">
                                            {ch().imageCaption}
                                          </Text>
                                        </View>
                                      </If>
                                    </View>
                                  </If>

                                  <If when={Boolean(ch().pullQuote)}>
                                    <View
                                      testID={`luminary-feature-quote-${cIdx()}`}
                                      class="rounded-2xl border border-border/55 bg-muted/25 px-8 py-5 gap-1"
                                    >
                                      <Text
                                        style={{ fontSize: 28, lineHeight: 20, fontWeight: "700" }}
                                        class="text-sip-accent/35"
                                      >
                                        “
                                      </Text>
                                      <Text class="text-[17.5px] leading-[29px] font-medium text-foreground">
                                        {ch().pullQuote}
                                      </Text>
                                    </View>
                                  </If>
                                </View>
                              );
                            }}
                          </Each>
                          <Text class="text-[12px] text-muted-foreground pt-3 border-t border-border/50">
                            {t("luminaries.wikiEditorialCredit")}
                          </Text>
                        </View>
                      </If>

                      {/* Expand / Collapse Illustrated Feature Bar */}
                      <If when={(d().dossier?.featureChapters ?? []).length > 0}>
                        <View class="flex-row items-center justify-between gap-3 pt-2 border-t border-border/50">
                          <SipButton
                            testID="luminary-wiki-expand-btn"
                            size="sm"
                            variant={featureExpanded() ? "ghost" : "secondary"}
                            label={() =>
                              featureExpanded()
                                ? t("luminaries.wikiCollapseFeature")
                                : t("luminaries.wikiExpandFeature")
                            }
                            onPress={() => featureExpanded.set(!featureExpanded())}
                          />
                          <If when={Boolean(d().dossier?.featureReadTime)}>
                            <Text class="text-[12px] text-muted-foreground tabular-nums">
                              {d().dossier!.featureReadTime}
                            </Text>
                          </If>
                        </View>
                      </If>
                    </View>

                    {/* 02 · Native Mermaid Diagram */}
                    <If when={Boolean(d().dossier?.mermaidCode?.trim())}>
                      <View class="gap-3.5">
                        <SectionEyebrow
                          num="02"
                          title={d().dossier?.mermaidTitle || t("luminaries.wikiDiagram")}
                          right={() => {
                            const art = buildMermaidArtifact(d());
                            return (
                              <If when={Boolean(art)}>
                                <SipButton
                                  size="xs"
                                  variant="ghost"
                                  icon={Maximize2}
                                  label={() => t("luminaries.wikiFullscreen")}
                                  onPress={() => {
                                    if (art) openAiArtifactModal(art);
                                  }}
                                />
                              </If>
                            );
                          }}
                        />
                        <If
                          when={Boolean(bookServer()?.baseUrl)}
                          else={
                            <View class="rounded-2xl bg-muted/30 p-5 gap-1.5">
                              <Text class="text-[12.5px] font-medium text-muted-foreground">
                                {d().dossier?.mermaidTitle}
                              </Text>
                              <Text class="text-[12px] leading-[18px] text-muted-foreground">
                                {d().dossier?.mermaidCode}
                              </Text>
                            </View>
                          }
                        >
                          <View
                            class="w-full rounded-2xl border border-border/70 bg-card overflow-hidden"
                            style={{ height: 270 }}
                          >
                            <WebView
                              scrollable={false}
                              zoomable={false}
                              html={buildArtifactCanvasHtml(
                                buildMermaidArtifact(d())!,
                                activeThemePalette(),
                                colorScheme() === "dark",
                                bookServer()?.baseUrl,
                                undefined,
                                { mode: "inline" },
                              )}
                              onMessage={(e) => {
                                try {
                                  const msg = JSON.parse(e.data) as { type?: string };
                                  if (msg.type === "openFullscreen") {
                                    const art = buildMermaidArtifact(d());
                                    if (art) openAiArtifactModal(art);
                                  }
                                } catch {
                                  // ignore malformed message
                                }
                              }}
                              class="w-full h-full"
                            />
                          </View>
                        </If>
                      </View>
                    </If>

                    {/* 03 · Core Mental Models (Awwwards Bento Grid) */}
                    <If when={(d().dossier?.mentalModels ?? []).length > 0}>
                      <View class="gap-4">
                        <SectionEyebrow num="03" title={t("luminaries.wikiModels")} />
                        <View class="gap-3.5">
                          <Each of={chunkRows(d().dossier!.mentalModels, 2)}>
                            {(row, rowIdx) => (
                              <View class="flex-row gap-3.5">
                                <Each of={row()}>
                                  {(mm, colIdx) => (
                                    <View class="flex-1 min-w-0 rounded-2xl border border-border/75 bg-card p-5 gap-2">
                                      <Text class="text-[22px] leading-[26px] font-semibold tabular-nums text-sip-accent/70">
                                        {String(rowIdx() * 2 + colIdx() + 1).padStart(2, "0")}
                                      </Text>
                                      <Text class="text-[16px] leading-[22px] font-semibold text-foreground">
                                        {mm().title}
                                      </Text>
                                      <Text class="text-[13.5px] leading-[21px] text-foreground/78">
                                        {mm().desc}
                                      </Text>
                                    </View>
                                  )}
                                </Each>
                                <If when={row().length < 2}>
                                  <View class="flex-1" />
                                </If>
                              </View>
                            )}
                          </Each>
                        </View>
                      </View>
                    </If>

                    {/* 04 · NYT Chronology Ledger */}
                    <If when={(d().timeline ?? []).length > 0}>
                      <View class="gap-3">
                        <SectionEyebrow num="04" title={t("luminaries.wikiTimeline")} />
                        <View class="rounded-2xl border border-border/70 bg-card px-5 py-2">
                          <Each of={d().timeline}>
                            {(node, idx) => (
                              <View
                                class={`flex-row items-center gap-4 py-3 ${idx() < d().timeline.length - 1 ? "border-b border-border/45" : ""}`}
                              >
                                <Text
                                  class="text-[13.5px] font-semibold tabular-nums text-sip-accent"
                                  style={{ width: 56, flexShrink: 0 }}
                                >
                                  {node().year}
                                </Text>
                                <View
                                  class="rounded-full bg-sip-accent/65"
                                  style={{ width: 6, height: 6, flexShrink: 0 }}
                                />
                                <Text class="text-[14.5px] leading-[22px] text-foreground/86 flex-1 min-w-0">
                                  {node().event}
                                </Text>
                              </View>
                            )}
                          </Each>
                        </View>
                      </View>
                    </If>

                    {/* 05 · Start Here Picks (Curated Screening Syllabus, zero 第x站, guaranteed 16:9 cover) */}
                    <If when={featuredPicks().length > 0}>
                      <View testID="luminary-starter-guide" class="gap-3.5">
                        <View class="gap-1">
                          <SectionEyebrow num="05" title={t("luminaries.featuredHeading")} />
                          <Text class="text-[12.5px] text-muted-foreground pt-0.5">
                            {t("luminaries.starterGuideHint")}
                          </Text>
                        </View>
                        <View class="rounded-2xl border border-border/70 bg-card px-4 py-1">
                          <Each of={featuredPicks()}>
                            {(it, idx) => {
                              const busy = () => luminaryOpeningItemKey() === `${it().id}:${it().url}`;
                              const broken = signal<string | null>(null);
                              const thumb = () => {
                                const raw = it().thumbnailUrl?.trim();
                                return raw && broken() !== raw ? raw : null;
                              };
                              const isMedia = () => it().mediaType === "video" || it().mediaType === "podcast";
                              return (
                                <View
                                  testID={`luminary-starter-item-${idx()}`}
                                  role="button"
                                  accessibilityLabel={it().titleZh || it().title}
                                  onPress={() => void openLuminaryItemInSip(it())}
                                  style={{ cursor: "pointer" }}
                                  class={`flex-row items-center justify-between gap-4 py-3.5 px-2 rounded-xl hover:bg-muted/35 active:opacity-80 ${idx() < featuredPicks().length - 1 ? "border-b border-border/45" : ""}`}
                                >
                                  <View class="flex-row items-center gap-3.5 flex-1 min-w-0">
                                    <Text
                                      class="text-[12px] font-semibold tabular-nums text-muted-foreground/75"
                                      style={{ width: 22, flexShrink: 0 }}
                                    >
                                      {String(idx() + 1).padStart(2, "0")}
                                    </Text>
                                    <If when={isMedia()}>
                                      <View
                                        class="rounded-xl overflow-hidden border border-border/70 bg-muted/50 items-center justify-center"
                                        style={{ width: 132, height: 74, flexShrink: 0, position: "relative" }}
                                      >
                                        <If
                                          when={Boolean(thumb())}
                                          else={
                                            <View
                                              style={{
                                                width: 132,
                                                height: 74,
                                                backgroundColor: "rgba(24,24,27,0.90)",
                                                alignItems: "center",
                                                justifyContent: "center",
                                              }}
                                            >
                                              <Ico icon={Play} size={18} class="text-white/85" />
                                            </View>
                                          }
                                        >
                                          <Image
                                            src={thumb()!}
                                            style={{ width: 132, height: 74 }}
                                            class="object-cover"
                                            onError={() => broken.set(it().thumbnailUrl ?? null)}
                                          />
                                        </If>
                                        <If when={Boolean(it().duration)}>
                                          <View
                                            style={{
                                              position: "absolute",
                                              right: 5,
                                              bottom: 5,
                                              backgroundColor: "rgba(15, 23, 42, 0.80)",
                                              borderRadius: 5,
                                              paddingLeft: 5,
                                              paddingRight: 5,
                                              paddingTop: 1,
                                              paddingBottom: 1,
                                            }}
                                          >
                                            <Text style={{ color: "#FFFFFF", fontSize: 9.5, fontWeight: "600" }} class="tabular-nums">
                                              {it().duration}
                                            </Text>
                                          </View>
                                        </If>
                                      </View>
                                    </If>
                                    <View class="flex-1 min-w-0 gap-1">
                                      <View class="flex-row items-center gap-1.5 flex-wrap">
                                        <Text class="text-[11px] font-semibold text-sip-accent">
                                          {it().mediaType === "video"
                                            ? t("luminaries.typeVideo")
                                            : it().mediaType === "podcast"
                                              ? t("luminaries.typePodcast")
                                              : t("luminaries.typeArticle")}
                                        </Text>
                                        <Text class="text-[11px] text-muted-foreground">
                                          · {platformDisplayName(it().platform)}
                                        </Text>
                                        <If when={busy()}>
                                          <Text class="text-[11px] font-medium text-sip-accent">
                                            · {t("luminaries.opening")}
                                          </Text>
                                        </If>
                                      </View>
                                      <Text class="text-[15.5px] leading-[21px] font-semibold text-foreground line-clamp-1">
                                        {it().titleZh || it().title}
                                      </Text>
                                      <If when={Boolean(it().whyWatch)}>
                                        <Text class="text-[12.5px] text-muted-foreground line-clamp-1">
                                          {it().whyWatch}
                                        </Text>
                                      </If>
                                    </View>
                                  </View>
                                  <Ico icon={ChevronRight} size={15} class="text-muted-foreground/70" />
                                </View>
                              );
                            }}
                          </Each>
                        </View>
                        <View class="flex-row items-center gap-5 pt-1">
                          <View
                            role="button"
                            onPress={() => selectTab("media")}
                            style={{ cursor: "pointer" }}
                            class="flex-row items-center gap-1 hover:opacity-75 active:opacity-60"
                          >
                            <Text class="text-[12.5px] font-medium text-sip-accent">
                              {t("luminaries.viewAllMedia")}
                            </Text>
                            <Ico icon={ChevronRight} size={13} class={SIP_ACCENT.text} />
                          </View>
                          <View
                            role="button"
                            onPress={() => selectTab("books")}
                            style={{ cursor: "pointer" }}
                            class="flex-row items-center gap-1 hover:opacity-75 active:opacity-60"
                          >
                            <Text class="text-[12.5px] font-medium text-sip-accent">
                              {t("luminaries.viewAllBooks")}
                            </Text>
                            <Ico icon={ChevronRight} size={13} class={SIP_ACCENT.text} />
                          </View>
                        </View>
                      </View>
                    </If>

                    {/* 06 Themes & Yearly Trends (from Archive Pack) */}
                    <If when={(archiveSummary()?.themes?.length ?? 0) > 0}>
                      <View class="gap-3.5">
                        <View class="flex-row items-center gap-2 pb-2 border-b border-border/70">
                          <Text class="text-[11px] font-semibold tracking-widest text-muted-foreground">06</Text>
                          <Text
                            class="text-[18px] font-semibold text-foreground"
                          >
                            {t("luminaries.themesTitle")}
                          </Text>
                        </View>
                        <View class="gap-3">
                          <Each of={chunkRows(archiveSummary()?.themes ?? [], 2)}>
                            {(row) => (
                              <View class="flex-row gap-4">
                                <Each of={row()}>
                                  {(th) => {
                                    const maxFreq = () =>
                                      Math.max(
                                        1,
                                        ...(th().freqByYear ?? []).map((p) => p[1]),
                                      );
                                    return (
                                      <View class="flex-1 min-w-0 rounded-2xl border border-border/70 bg-card p-4.5 gap-2.5">
                                        <View class="flex-row items-baseline justify-between gap-2">
                                          <Text
                                            class="text-[15px] font-semibold text-foreground flex-1 min-w-0"
                                          >
                                            {th().title}
                                          </Text>
                                          <If when={th().count > 0}>
                                            <Text class="text-[11px] font-medium tabular-nums text-sip-accent">
                                              {th().count} 次
                                            </Text>
                                          </If>
                                        </View>
                                        <If when={Boolean(th().intro)}>
                                          <Text class="text-[12.5px] leading-relaxed text-muted-foreground line-clamp-3">
                                            {th().intro}
                                          </Text>
                                        </If>
                                        <If when={(th().freqByYear?.length ?? 0) > 0}>
                                          <View class="flex-row items-end gap-1 pt-1" style={{ height: 28 }}>
                                            <Each of={(th().freqByYear ?? []).slice(-10)}>
                                              {(pt) => (
                                                <View class="flex-1 items-center justify-end" style={{ height: 28 }}>
                                                  <View
                                                    class="w-full rounded-sm bg-sip-dot/55"
                                                    style={{
                                                      height: Math.max(
                                                        3,
                                                        Math.round((pt()[1] / maxFreq()) * 24),
                                                      ),
                                                    }}
                                                  />
                                                </View>
                                              )}
                                            </Each>
                                          </View>
                                        </If>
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
                      </View>
                    </If>

                    {/* 07 Monograph Essays & Counter-Views (e.g. Jensen Talks Tribute / Philosophy / Criticism) */}
                    <If when={(archiveSummary()?.essays?.length ?? 0) > 0}>
                      <View class="gap-3.5">
                        <View class="flex-row items-center gap-2 pb-2 border-b border-border/70">
                          <Text class="text-[11px] font-semibold tracking-widest text-muted-foreground">07</Text>
                          <Text
                            class="text-[18px] font-semibold text-foreground"
                          >
                            {t("luminaries.essaysTitle")}
                          </Text>
                        </View>
                        <View class="gap-2">
                          <Each of={(archiveSummary()?.essays ?? []).slice(0, 12)}>
                            {(es) => {
                              const stanceLabel = () => {
                                if (es().stance === "tribute") return t("luminaries.stanceTribute");
                                if (es().stance === "philosophy") return t("luminaries.stancePhilosophy");
                                if (es().stance === "criticism") return t("luminaries.stanceCriticism");
                                return "专题";
                              };
                              const stanceClass = () =>
                                es().stance === "criticism"
                                  ? "rounded-full bg-rose-500/12 dark:bg-rose-400/15 px-2 py-0.5"
                                  : es().stance === "philosophy"
                                    ? "rounded-full bg-sip-dot/12 px-2 py-0.5"
                                    : "rounded-full bg-emerald-500/12 dark:bg-emerald-400/15 px-2 py-0.5";
                              const stanceTextClass = () =>
                                es().stance === "criticism"
                                  ? "text-[10.5px] font-semibold text-rose-700 dark:text-rose-300"
                                  : es().stance === "philosophy"
                                    ? "text-[10.5px] font-semibold text-sip-accent"
                                    : "text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300";
                              return (
                                <View
                                  role="button"
                                  onPress={() => void openLuminaryArticleUrlInSip(d().id, es().url, es().titleZh || es().title)}
                                  style={{ cursor: "pointer" }}
                                  class="rounded-xl bg-muted/35 px-4 py-3 gap-1 hover:bg-muted/60 active:opacity-80"
                                >
                                  <View class="flex-row items-center gap-2">
                                    <View class={stanceClass()}>
                                      <Text class={stanceTextClass()}>{stanceLabel()}</Text>
                                    </View>
                                    <If when={Boolean(es().sourceLabel)}>
                                      <Text class="text-[11px] text-muted-foreground">
                                        {es().sourceLabel}
                                      </Text>
                                    </If>
                                  </View>
                                  <Text
                                    class="text-[14.5px] font-semibold text-foreground"
                                  >
                                    {es().titleZh || es().title}
                                  </Text>
                                  <If when={Boolean(es().summary)}>
                                    <Text class="text-[12px] leading-relaxed text-muted-foreground line-clamp-2">
                                      {es().summary}
                                    </Text>
                                  </If>
                                </View>
                              );
                            }}
                          </Each>
                        </View>
                      </View>
                    </If>

                    {/* Local Mentions in Sip Library (Books & Articles) */}
                    <If when={hasLocalMentions()}>
                      <View testID="luminary-local-mentions" class="gap-4 pt-2">
                        <SectionEyebrow
                          icon={BookOpen}
                          title={t("luminaries.localMentionsTitle")}
                        />
                        <If when={(localMentions()?.books?.length ?? 0) > 0}>
                          <View class="gap-2">
                            <Text class="text-[11.5px] font-semibold tracking-wider text-muted-foreground">
                              {t("luminaries.localMentionsBooks")}
                            </Text>
                            <View class="gap-2">
                              <Each of={localMentions()!.books}>
                                {(bk, idx) => {
                                  const metaParts = () => {
                                    const parts: string[] = [];
                                    if (bk().author) parts.push(bk().author);
                                    if (typeof bk().progress === "number" && bk().progress! > 0) {
                                      const pct = bk().progress! <= 1 ? Math.round(bk().progress! * 100) : Math.round(bk().progress!);
                                      parts.push(t("luminaries.localMentionsProgress", { n: Math.min(100, pct) }));
                                    }
                                    if (bk().highlightCount > 0) {
                                      parts.push(t("luminaries.localMentionsHighlights", { n: bk().highlightCount }));
                                    }
                                    return parts.join(" · ");
                                  };
                                  return (
                                    <View
                                      testID={`luminary-mention-book-${idx()}`}
                                      role="button"
                                      onPress={() => void openLuminaryLocalBook(bk().id)}
                                      style={{ cursor: "pointer" }}
                                      class="flex-row items-center justify-between gap-3 rounded-xl border border-border/70 bg-card px-4 py-3 hover:bg-muted/35 active:opacity-80"
                                    >
                                      <View class="flex-row items-center gap-3 flex-1 min-w-0">
                                        <Ico icon={BookOpen} size={15} class={SIP_ACCENT.text} />
                                        <View class="flex-1 min-w-0 gap-0.5">
                                          <Text class="text-[14px] font-semibold text-foreground line-clamp-1">
                                            {bk().title}
                                          </Text>
                                          <If when={Boolean(metaParts())}>
                                            <Text class="text-[12px] text-muted-foreground line-clamp-1">
                                              {metaParts()}
                                            </Text>
                                          </If>
                                        </View>
                                      </View>
                                      <Ico icon={ChevronRight} size={14} class="text-muted-foreground/70" />
                                    </View>
                                  );
                                }}
                              </Each>
                            </View>
                          </View>
                        </If>
                        <If when={(localMentions()?.articles?.length ?? 0) > 0}>
                          <View class="gap-2">
                            <Text class="text-[11.5px] font-semibold tracking-wider text-muted-foreground">
                              {t("luminaries.localMentionsArticles")}
                            </Text>
                            <View class="gap-2">
                              <Each of={localMentions()!.articles}>
                                {(art, idx) => (
                                  <View
                                    testID={`luminary-mention-article-${idx()}`}
                                    role="button"
                                    onPress={() => void openLuminaryLocalArticle(d().id, art())}
                                    style={{ cursor: "pointer" }}
                                    class="flex-row items-center justify-between gap-3 rounded-xl border border-border/70 bg-card px-4 py-3 hover:bg-muted/35 active:opacity-80"
                                  >
                                    <View class="flex-row items-center gap-3 flex-1 min-w-0">
                                      <Ico icon={FileText} size={15} class="text-muted-foreground" />
                                      <View class="flex-1 min-w-0 gap-0.5">
                                        <Text class="text-[14px] font-medium text-foreground line-clamp-1">
                                          {art().title}
                                        </Text>
                                        <Text class="text-[12px] text-muted-foreground line-clamp-1">
                                          {[art().feedTitle, formatShortDate(art().publishedAt)].filter(Boolean).join(" · ")}
                                        </Text>
                                      </View>
                                    </View>
                                    <Ico icon={ChevronRight} size={14} class="text-muted-foreground/70" />
                                  </View>
                                )}
                              </Each>
                            </View>
                          </View>
                        </If>
                      </View>
                    </If>
                  </View>
                </If>

                {/* ── TAB 2: 动态与文章 (Editorial Dispatch Board) ── */}
                <If when={activeTab() === "feed"}>
                  <View testID="luminary-panel-feed" class="gap-8 pt-2">
                    <View class="rounded-2xl border border-border/70 bg-muted/25 px-4 py-2.5 flex-row items-center justify-between gap-2 flex-wrap">
                      <View class="flex-row items-center gap-2.5">
                        <SipButton
                          testID="luminary-feed-bilingual-toggle"
                          size="xs"
                          variant={showBilingual() ? "primary" : "secondary"}
                          icon={Languages}
                          label={() =>
                            showBilingual()
                              ? t("luminaries.bilingualMode")
                              : t("luminaries.originalOnlyMode")
                          }
                          onPress={() => showBilingual.set(!showBilingual())}
                        />
                        <If when={Boolean(engineLabel())}>
                          <Text testID="luminary-feed-engine-label" class="text-[11.5px] text-muted-foreground">
                            {engineLabel()}
                          </Text>
                        </If>
                        <If when={liveFeedBusy()}>
                          <Text class="text-[11.5px] text-muted-foreground">
                            {t("luminaries.feedRefreshing")}
                          </Text>
                        </If>
                      </View>
                      <SipButton
                        testID="luminary-feed-refresh-btn"
                        size="xs"
                        variant="secondary"
                        icon={RefreshCw}
                        label={() => t("luminaries.feedRefresh")}
                        loadingLabel={t("luminaries.feedRefreshing")}
                        loading={liveFeedBusy}
                        onPress={() => void loadLuminaryLiveFeed(d().id, true)}
                      />
                    </View>

                    {/* Social Pulse 2-Tab Switcher: X Latest 4 vs Bluesky Top 4 */}
                    {() => {
                      const hasX = () => Boolean(liveFeed()?.xHandle || d().officialSources.some((s) => s.platform === "x"));
                      const activeSocial = (): SocialPulseTab =>
                        !hasX() ? "bluesky" : socialPulseTab();
                      return (
                        <View class="gap-4">
                          <View class="flex-row items-center gap-6 border-b border-border/70">
                            <If when={hasX()}>
                              <View
                                testID="luminary-feed-tab-x"
                                role="button"
                                accessibilityState={{ selected: activeSocial() === "x" }}
                                onPress={() => socialPulseTab.set("x")}
                                style={{ cursor: "pointer", paddingBottom: 9, position: "relative" }}
                                class="flex-row items-center gap-1.5 hover:opacity-85 active:opacity-70"
                              >
                                <PlatformIcon platform="x" size={14} variant="glyph" />
                                <Text
                                  class={
                                    activeSocial() === "x"
                                      ? "text-[13.5px] font-semibold text-foreground"
                                      : "text-[13.5px] font-medium text-muted-foreground"
                                  }
                                >
                                  {t("luminaries.feedTabX")}
                                </Text>
                                <If when={activeSocial() === "x"}>
                                  <View
                                    style={{
                                      position: "absolute",
                                      left: 0,
                                      right: 0,
                                      bottom: -1,
                                      height: 2,
                                      borderRadius: 2,
                                      backgroundColor: activeThemePalette(colorScheme()).accentDot,
                                    }}
                                  />
                                </If>
                              </View>
                            </If>
                            <View
                              testID="luminary-feed-tab-bluesky"
                              role="button"
                              accessibilityState={{ selected: activeSocial() === "bluesky" }}
                              onPress={() => socialPulseTab.set("bluesky")}
                              style={{ cursor: "pointer", paddingBottom: 9, position: "relative" }}
                              class="flex-row items-center gap-1.5 hover:opacity-85 active:opacity-70"
                            >
                              <PlatformIcon platform="bluesky" size={14} variant="glyph" />
                              <Text
                                class={
                                  activeSocial() === "bluesky"
                                    ? "text-[13.5px] font-semibold text-foreground"
                                    : "text-[13.5px] font-medium text-muted-foreground"
                                }
                              >
                                {t("luminaries.feedTabBluesky")}
                              </Text>
                              <If when={activeSocial() === "bluesky"}>
                                <View
                                  style={{
                                    position: "absolute",
                                    left: 0,
                                    right: 0,
                                    bottom: -1,
                                    height: 2,
                                    borderRadius: 2,
                                    backgroundColor: activeThemePalette(colorScheme()).accentDot,
                                  }}
                                />
                              </If>
                            </View>
                          </View>

                          {/* X Tab Panel (Latest 4) */}
                          <If when={activeSocial() === "x" && hasX()}>
                            <View testID="luminary-feed-panel-x" class="gap-3">
                              <If when={liveFeed()?.xProfile}>
                                {(xp) => (
                                  <View class="rounded-2xl bg-muted/35 p-4 flex-row items-center justify-between gap-4">
                                    <View class="flex-row items-center gap-3 flex-1 min-w-0">
                                      <PlatformIcon platform="x" size={20} variant="badge" />
                                      <View class="flex-1 min-w-0 gap-0.5">
                                        <View class="flex-row items-center gap-2 flex-wrap">
                                          <Text class="text-[14px] font-semibold text-foreground">
                                            {xp().name}
                                          </Text>
                                          <Text class="text-[12px] text-muted-foreground">
                                            @{xp().handle}
                                          </Text>
                                          <Text class="text-[11.5px] font-medium tabular-nums text-sip-accent">
                                            {formatCompactCount(xp().followers)} {t("luminaries.feedXFollowers")}
                                          </Text>
                                        </View>
                                        <If when={Boolean(xp().bio)}>
                                          <If
                                            when={showBilingual() && Boolean(xp().bioZh) && xp().bioZh !== xp().bio}
                                            else={
                                              <Text class="text-[12.5px] text-muted-foreground line-clamp-2">
                                                {xp().bio}
                                              </Text>
                                            }
                                          >
                                            <View class="gap-0.5">
                                              <Text class="text-[12.5px] leading-[18px] text-foreground/85 line-clamp-2">
                                                {xp().bioZh}
                                              </Text>
                                              <Text class="text-[11.5px] leading-[16px] text-muted-foreground line-clamp-1">
                                                {xp().bio}
                                              </Text>
                                            </View>
                                          </If>
                                        </If>
                                      </View>
                                    </View>
                                    <SipButton
                                      size="xs"
                                      variant="ghost"
                                      icon={ExternalLink}
                                      label={() => t("luminaries.openExternal")}
                                      onPress={() => void openUrl(xp().url)}
                                    />
                                  </View>
                                )}
                              </If>

                              <If
                                when={Boolean(liveFeed()?.xSignedIn) && (liveFeed()?.xPosts ?? []).length > 0}
                                else={
                                  <If when={!liveFeed()?.xSignedIn}>
                                    <View class="rounded-xl bg-muted/25 px-4 py-3 flex-row items-center justify-between gap-3">
                                      <Text class="text-[12.5px] text-muted-foreground flex-1 min-w-0">
                                        {t("luminaries.feedXConnectHint")}
                                      </Text>
                                      <SipButton
                                        size="xs"
                                        variant="secondary"
                                        label={() => t("luminaries.feedXConnectBtn")}
                                        onPress={() => openSettingsPage("social")}
                                      />
                                    </View>
                                  </If>
                                }
                              >
                                <View class="gap-3.5">
                                  <Each of={chunkRows((liveFeed()!.xPosts ?? []).slice(0, 4), 2)}>
                                    {(row) => (
                                      <View class="flex-row gap-3.5">
                                        <Each of={row()}>
                                          {(post) => {
                                            const hasZh = () =>
                                              showBilingual() &&
                                              Boolean(post().textZh) &&
                                              post().textZh !== (post().text || post().title);
                                            return (
                                              <View
                                                role="button"
                                                onPress={() =>
                                                  void openLuminaryArticleUrlInSip(
                                                    d().id,
                                                    post().url,
                                                    post().title || post().text,
                                                  )
                                                }
                                                style={{ cursor: "pointer" }}
                                                class="flex-1 min-w-0 rounded-2xl border border-border/70 bg-card p-4.5 justify-between gap-3 hover:border-foreground/25 hover:bg-muted/20 active:opacity-80"
                                              >
                                                <View class="gap-1.5">
                                                  <If
                                                    when={hasZh()}
                                                    else={
                                                      <Text class="text-[14px] leading-[22px] text-foreground/92">
                                                        {post().text || post().title}
                                                      </Text>
                                                    }
                                                  >
                                                    <View class="gap-1.5">
                                                      <Text class="text-[14.5px] leading-[23px] font-medium text-foreground">
                                                        {post().textZh}
                                                      </Text>
                                                      <Text class="text-[12.5px] leading-[19px] text-muted-foreground">
                                                        {post().text || post().title}
                                                      </Text>
                                                    </View>
                                                  </If>
                                                </View>
                                                <View class="flex-row items-center justify-between gap-2 pt-2 border-t border-border/45">
                                                  <Text class="text-[11px] tabular-nums text-muted-foreground">
                                                    {formatShortDate(post().publishedAt)}
                                                  </Text>
                                                  <Ico icon={ChevronRight} size={13} class="text-muted-foreground/60" />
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
                              </If>
                            </View>
                          </If>

                          {/* Bluesky Tab Panel (Top 4 · 2×2 Dispatch Grid) */}
                          <If when={activeSocial() === "bluesky"}>
                            <View testID="luminary-feed-panel-bluesky" class="gap-3.5">
                              <If
                                when={(liveFeed()?.blueskyPosts ?? []).length > 0}
                                else={
                                  <View class="py-10 items-center">
                                    <Text class="text-[12.5px] text-muted-foreground">
                                      {liveFeedBusy() ? t("luminaries.feedRefreshing") : t("luminaries.feedEmpty")}
                                    </Text>
                                  </View>
                                }
                              >
                                <Each of={chunkRows((liveFeed()!.blueskyPosts ?? []).slice(0, 4), 2)}>
                                  {(row) => (
                                    <View class="flex-row gap-3.5">
                                      <Each of={row()}>
                                        {(bp) => {
                                          const hasZh = () =>
                                            showBilingual() && Boolean(bp().textZh) && bp().textZh !== bp().text;
                                          return (
                                            <View
                                              role="button"
                                              onPress={() => {
                                                if (bp().url) void openUrl(bp().url);
                                              }}
                                              style={{ cursor: "pointer" }}
                                              class="flex-1 min-w-0 rounded-2xl border border-border/70 bg-card p-4.5 justify-between gap-3 hover:border-foreground/25 hover:bg-muted/20 active:opacity-80"
                                            >
                                              <View class="gap-2">
                                                <View class="flex-row items-center justify-between gap-2">
                                                  <View class="flex-row items-center gap-2 min-w-0">
                                                    <PlatformIcon platform="bluesky" size={14} variant="glyph" />
                                                    <Text class="text-[12.5px] font-semibold text-foreground line-clamp-1">
                                                      {bp().authorName}
                                                    </Text>
                                                    <Text class="text-[11px] text-muted-foreground line-clamp-1">
                                                      @{bp().authorHandle}
                                                    </Text>
                                                  </View>
                                                  <View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}>
                                                    <Ico icon={Heart} size={11} class="text-muted-foreground" />
                                                    <Text class="text-[11px] font-medium tabular-nums text-muted-foreground">
                                                      {bp().likes}
                                                    </Text>
                                                  </View>
                                                </View>
                                                <If
                                                  when={hasZh()}
                                                  else={
                                                    <Text class="text-[13.5px] leading-[21px] text-foreground/88">
                                                      {bp().text}
                                                    </Text>
                                                  }
                                                >
                                                  <View class="gap-1.5">
                                                    <Text class="text-[14px] leading-[22px] font-medium text-foreground">
                                                      {bp().textZh}
                                                    </Text>
                                                    <Text class="text-[12px] leading-[18px] text-muted-foreground">
                                                      {bp().text}
                                                    </Text>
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
                              </If>
                            </View>
                          </If>
                        </View>
                      );
                    }}

                    {/* Latest Blog RSS Posts */}
                    <If when={(liveFeed()?.blogPosts ?? []).length > 0}>
                      <View class="gap-2">
                        <SectionEyebrow icon={Rss} title={t("luminaries.feedBlogHeading")} />
                        <View>
                          <Each of={liveFeed()!.blogPosts}>
                            {(bp) => {
                              const hasTitleZh = () =>
                                showBilingual() && Boolean(bp().titleZh) && bp().titleZh !== bp().title;
                              const hasSummaryZh = () =>
                                showBilingual() && Boolean(bp().summaryZh) && bp().summaryZh !== bp().summary;
                              return (
                                <View
                                  testID="luminary-blog-post"
                                  role="button"
                                  onPress={() => void openLuminaryArticleUrlInSip(d().id, bp().url, bp().titleZh || bp().title)}
                                  style={{ cursor: "pointer" }}
                                  class="py-4 px-2 rounded-xl border-b border-border/50 flex-row items-start justify-between gap-5 hover:bg-muted/20 active:opacity-80"
                                >
                                  <View style={{ width: 88, flexShrink: 0 }} class="pt-0.5 gap-0.5">
                                    <Text class="text-[11.5px] font-semibold tabular-nums text-sip-accent">
                                      {formatShortDate(bp().publishedAt) || bp().sourceName}
                                    </Text>
                                    <If when={Boolean(formatShortDate(bp().publishedAt) && bp().sourceName)}>
                                      <Text class="text-[10.5px] text-muted-foreground line-clamp-1">
                                        {bp().sourceName}
                                      </Text>
                                    </If>
                                  </View>
                                  <View class="flex-1 min-w-0 gap-1">
                                    <Text class="text-[16.5px] leading-[23px] font-semibold text-foreground">
                                      {hasTitleZh() ? bp().titleZh : bp().title}
                                    </Text>
                                    <If when={hasTitleZh()}>
                                      <Text class="text-[12px] leading-[17px] text-muted-foreground line-clamp-1">
                                        {bp().title}
                                      </Text>
                                    </If>
                                    <If when={Boolean(bp().summary)}>
                                      <If
                                        when={hasSummaryZh()}
                                        else={
                                          <Text class="text-[12.5px] leading-[19px] text-muted-foreground line-clamp-2">
                                            {bp().summary}
                                          </Text>
                                        }
                                      >
                                        <View class="gap-0.5">
                                          <Text class="text-[12.5px] leading-[19px] text-foreground/80 line-clamp-2">
                                            {bp().summaryZh}
                                          </Text>
                                          <Text class="text-[11.5px] leading-[17px] text-muted-foreground line-clamp-1">
                                            {bp().summary}
                                          </Text>
                                        </View>
                                      </If>
                                    </If>
                                  </View>
                                  <View class="pt-1">
                                    <Ico icon={ChevronRight} size={14} class="text-muted-foreground/60" />
                                  </View>
                                </View>
                              );
                            }}
                          </Each>
                        </View>
                      </View>
                    </If>

                    {/* Curated Influential Essays */}
                    <If when={essayItems().length > 0}>
                      <View class="gap-1">
                        <SectionEyebrow icon={FileText} title={t("luminaries.feedArticlesHeading")} />
                        <View>
                          <Each of={essayItems()}>
                            {(it) => <EssayRow item={it()} />}
                          </Each>
                        </View>
                      </View>
                    </If>
                  </View>
                </If>

                {/* ── TAB 3: 全集访谈 / 访谈与视频 ─────────────── */}
                <If when={activeTab() === "media"}>
                  <View testID="luminary-panel-media" class="gap-3 pt-1">
                    <If
                      when={hasArchive()}
                      else={
                        <View class="gap-3">
                          <View class="flex-row items-center justify-between gap-2 pb-1">
                            <View class="flex-row items-center gap-1.5">
                              {(["all", "video", "podcast"] as const).map((mf) => {
                                const active = () => mediaSubFilter() === mf;
                                return (
                                  <View
                                    role="button"
                                    accessibilityState={{ selected: active() }}
                                    onPress={() => mediaSubFilter.set(mf)}
                                    style={{ cursor: "pointer", height: 26 }}
                                    class={
                                      active()
                                        ? "rounded-full bg-primary px-3 items-center justify-center active:opacity-75"
                                        : "rounded-full border border-border bg-card px-3 items-center justify-center hover:bg-accent active:opacity-75"
                                    }
                                  >
                                    <Text
                                      class={
                                        active()
                                          ? "text-[11.5px] font-medium text-primary-foreground"
                                          : "text-[11.5px] text-muted-foreground"
                                      }
                                    >
                                      {t(
                                        mf === "all"
                                          ? "luminaries.mediaFilterAll"
                                          : mf === "video"
                                            ? "luminaries.typeVideo"
                                            : "luminaries.typePodcast",
                                      )}
                                    </Text>
                                  </View>
                                );
                              })}
                            </View>
                            <SipButton
                              size="xs"
                              variant="ghost"
                              icon={RefreshCw}
                              label={() => t("luminaries.refresh")}
                              loadingLabel={t("luminaries.refreshing")}
                              loading={refreshBusy}
                              onPress={() => void refreshLuminaryItems(d().id)}
                            />
                          </View>

                          <If
                            when={filteredMedia().length > 0}
                            else={
                              <View class="py-12 items-center gap-2">
                                <Text class="text-[13.5px] text-muted-foreground">{t("luminaries.itemsEmpty")}</Text>
                              </View>
                            }
                          >
                            <View class="gap-1">
                              <Each of={filteredMedia()}>
                                {(it, mIdx) => <MediaScreeningRow item={it()} hero={mIdx() === 0} />}
                              </Each>
                            </View>
                          </If>
                        </View>
                      }
                    >
                      <LuminaryArchiveMediaPanel personId={personId} summary={archiveSummary} />
                    </If>
                  </View>
                </If>

                {/* ── TAB 4: 语录与预言 (Archive Pack Quotes + Predictions) ── */}
                <If when={activeTab() === "quotes" && hasArchive()}>
                  <LuminaryArchiveQuotesPanel personId={personId} summary={archiveSummary} />
                </If>

                {/* ── TAB 5: 相关书籍 (Book Jacket Gallery + 访谈推荐书单 + 片单) ── */}
                <If when={activeTab() === "books"}>
                  <View testID="luminary-panel-books" class="gap-4 pt-1">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-[12px] text-muted-foreground">
                        {booksBusy() ? t("luminaries.booksRefreshing") : "封面与书单自动联动豆瓣与 OpenLibrary"}
                      </Text>
                      <SipButton
                        testID="luminary-books-refresh-btn"
                        size="xs"
                        variant="secondary"
                        icon={RefreshCw}
                        label={() => t("luminaries.booksRefresh")}
                        loadingLabel={t("luminaries.booksRefreshing")}
                        loading={booksBusy}
                        onPress={() => void loadLuminaryBooks(d().id, true)}
                      />
                    </View>

                    <If
                      when={resolvedBooks().length > 0}
                      else={
                        <View class="py-12 items-center gap-2">
                          <Text class="text-[13.5px] text-muted-foreground">
                            {booksBusy() ? t("luminaries.booksRefreshing") : t("luminaries.booksEmpty")}
                          </Text>
                        </View>
                      }
                    >
                      <View class="gap-4">
                        <Each of={chunkRows(resolvedBooks(), 2)}>
                          {(row, rIdx) => (
                            <View class="flex-row gap-4">
                              <Each of={row()}>
                                {(b, cIdx) => (
                                  <BookJacketCard book={b()} index={rIdx() * 2 + cIdx()} />
                                )}
                              </Each>
                              <If when={row().length < 2}>
                                <View class="flex-1" />
                              </If>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>

                    {/* Books Mentioned in Interviews (from Archive Pack) */}
                    <If when={(archiveSummary()?.mentionedBooks?.length ?? 0) > 0}>
                      <View class="gap-3.5 pt-4">
                        <View class="flex-row items-center gap-2 pb-2 border-b border-border/70">
                          <Text
                            class="text-[17px] font-semibold text-foreground"
                          >
                            {t("luminaries.mentionedBooksTitle")}
                          </Text>
                          <Text class="text-[12px] tabular-nums text-muted-foreground">
                            {archiveSummary()?.mentionedBooks?.length ?? 0}
                          </Text>
                        </View>
                        <View class="gap-3.5">
                          <Each of={chunkRows(archiveSummary()?.mentionedBooks ?? [], 2)}>
                            {(row) => (
                              <View class="flex-row gap-3.5">
                                <Each of={row()}>
                                  {(mb) => (
                                    <View class="flex-1 min-w-0 flex-row gap-3.5 rounded-2xl border border-border/70 bg-card p-4">
                                      <View
                                        style={{ width: 76, height: 110, flexShrink: 0 }}
                                        class="rounded-xl overflow-hidden border border-border/70 bg-muted items-center justify-center"
                                      >
                                        <If
                                          when={Boolean(mb().coverUrl)}
                                          else={
                                            <View
                                              class="w-full h-full justify-between"
                                              style={{ padding: 8, backgroundColor: "rgba(24,24,27,0.88)" }}
                                            >
                                              <Text style={{ color: "rgba(255,255,255,0.55)", fontSize: 8.5, fontWeight: "600" }}>
                                                MENTIONED
                                              </Text>
                                              <Text
                                                style={{ color: "#FFFFFF", fontSize: 11, lineHeight: 15, fontWeight: "600" }}
                                                class="line-clamp-4"
                                              >
                                                {mb().titleZh || mb().title}
                                              </Text>
                                            </View>
                                          }
                                        >
                                          <Image
                                            src={mb().coverUrl!}
                                            style={{ width: 76, height: 110 }}
                                            class="object-cover"
                                          />
                                        </If>
                                      </View>
                                      <View class="flex-1 min-w-0 justify-between gap-1.5">
                                        <View class="gap-1">
                                          <Text class="text-[14.5px] leading-[20px] font-semibold text-foreground line-clamp-2">
                                            {mb().titleZh || mb().title}
                                          </Text>
                                          <If when={Boolean(mb().note)}>
                                            <Text class="text-[12px] leading-[17px] text-muted-foreground line-clamp-2">
                                              {mb().note}
                                            </Text>
                                          </If>
                                          <If when={Boolean(mb().quoteEn)}>
                                            <Text class="text-[11.5px] leading-[16px] text-muted-foreground/85 line-clamp-2">
                                              “{mb().quoteEn}”
                                            </Text>
                                          </If>
                                        </View>
                                        <View class="flex-row items-center gap-2 pt-0.5 flex-wrap">
                                          <SipButton
                                            size="xs"
                                            variant="secondary"
                                            icon={Search}
                                            label={() => t("luminaries.bookSearchInSip")}
                                            onPress={() => searchBookInSip(mb().searchQuery || mb().titleZh || mb().title)}
                                          />
                                          <If when={Boolean(mb().episodeUrl)}>
                                            <View
                                              role="button"
                                              onPress={() => void openUrl(mb().episodeUrl!)}
                                              style={{ cursor: "pointer" }}
                                              class="flex-row items-center gap-1 hover:opacity-80 active:opacity-65"
                                            >
                                              <Ico icon={ExternalLink} size={11} class="text-muted-foreground" />
                                              <Text class="text-[11px] text-muted-foreground">
                                                {mb().mentionCount ? `${mb().mentionCount} 次提及` : "出处"}
                                              </Text>
                                            </View>
                                          </If>
                                        </View>
                                      </View>
                                    </View>
                                  )}
                                </Each>
                                <If when={row().length < 2}>
                                  <View class="flex-1" />
                                </If>
                              </View>
                            )}
                          </Each>
                        </View>
                      </View>
                    </If>

                    {/* Movies & Shows Mentioned in Interviews */}
                    <If when={(archiveSummary()?.mentionedMovies?.length ?? 0) > 0}>
                      <View class="gap-3.5 pt-4">
                        <View class="flex-row items-center gap-2 pb-2 border-b border-border/70">
                          <Text class="text-[17px] font-semibold text-foreground">
                            {t("luminaries.mentionedMoviesTitle")}
                          </Text>
                          <Text class="text-[12px] tabular-nums text-muted-foreground">
                            {archiveSummary()?.mentionedMovies?.length ?? 0}
                          </Text>
                        </View>
                        <View class="gap-3.5">
                          <Each of={chunkRows(archiveSummary()?.mentionedMovies ?? [], 2)}>
                            {(row) => (
                              <View class="flex-row gap-3.5">
                                <Each of={row()}>
                                  {(mv) => (
                                    <View
                                      role="button"
                                      onPress={() => {
                                        const u = mv().episodeUrl || mv().detailUrl;
                                        if (u) void openUrl(u);
                                      }}
                                      style={{ cursor: "pointer" }}
                                      class="flex-1 min-w-0 flex-row gap-3.5 rounded-2xl border border-border/70 bg-card p-3.5 hover:border-foreground/22 hover:bg-muted/20 active:opacity-80"
                                    >
                                      <View
                                        style={{ width: 64, height: 92, flexShrink: 0 }}
                                        class="rounded-xl overflow-hidden border border-border/65 bg-muted items-center justify-center"
                                      >
                                        <If when={Boolean(mv().posterUrl)}>
                                          <Image
                                            src={mv().posterUrl!}
                                            style={{ width: 64, height: 92 }}
                                            class="object-cover"
                                          />
                                        </If>
                                      </View>
                                      <View class="flex-1 min-w-0 gap-1 justify-center">
                                        <Text class="text-[14.5px] leading-[20px] font-semibold text-foreground line-clamp-1">
                                          {mv().titleZh || mv().title}
                                        </Text>
                                        <If when={Boolean(mv().meta)}>
                                          <Text class="text-[11px] text-sip-accent font-medium">
                                            {mv().meta}
                                          </Text>
                                        </If>
                                        <If when={Boolean(mv().note)}>
                                          <Text class="text-[12px] leading-[17px] text-muted-foreground line-clamp-2">
                                            {mv().note}
                                          </Text>
                                        </If>
                                      </View>
                                    </View>
                                  )}
                                </Each>
                                <If when={row().length < 2}>
                                  <View class="flex-1" />
                                </If>
                              </View>
                            )}
                          </Each>
                        </View>
                      </View>
                    </If>
                  </View>
                </If>

                <AddLuminaryItemDialog
                  open={addItemOpen}
                  personId={d().id}
                  personName={d().name}
                  defaultTab="firsthand"
                  onClose={() => addItemOpen.set(false)}
                />
                <DeleteLuminaryDialog
                  open={deleteOpen}
                  personId={d().id}
                  personName={d().name}
                  onClose={() => deleteOpen.set(false)}
                />
              </View>
            )}
          </If>
        </View>
      </Scroll>
    </View>
  );
}
