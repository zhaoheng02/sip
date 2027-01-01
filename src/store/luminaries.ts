/**
 * [INPUT]: depends on signal/computed from "nsh", sipApi, types (Luminary*), appStore (selectChannel, notify, subscribeSmart, openSingleUrlInReader, openDiscoverPage), assistant (openLearningAssistant, askLearningAssistant)
 * [OUTPUT]: exports luminaries reactive signals (luminariesList, followedLuminaries, activeLuminaryDetail, loading/busy states) and actions (loadLuminaries, openLuminaryProfile, toggleFollowLuminary, createCustomLuminary, refreshLuminaryItems, addManualLuminaryItem, removeLuminaryItem, deleteCustomLuminary, syncLuminariesFromCloud, openLuminaryItemInSip, askAssistantAboutLuminary)
 * [POS]: Dedicated state store for 「群星闪耀时（Luminaries）」 kept cleanly decoupled from appStore.ts
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal } from "nsh";
import { sipApi } from "../api/client";
import type {
  LuminaryArchiveContent,
  LuminaryArchiveEpisode,
  LuminaryArchivePrediction,
  LuminaryArchiveQuote,
  LuminaryArchiveSummary,
  LuminaryBook,
  LuminaryDetail,
  LuminaryDomain,
  LuminaryEntityCandidate,
  LuminaryItem,
  LuminaryLiveFeed,
  LuminaryLocalMentions,
  LuminaryMediaType,
  LuminaryOfficialSource,
  LuminaryStatus,
  LuminarySummary,
  LuminaryTab,
  RssArticle,
} from "../types";
import {
  notify,
  openArticleFromCommand,
  openDiscoverBookFromCommand,
  openDiscoverPage,
  openPreviewArticle,
  openSingleUrlInReader,
  previewSession,
  registerLuminariesBootstrap,
  selectChannel,
  subscribeSmart,
} from "./appStore";
import { askLearningAssistant, openLearningAssistant } from "./assistant";
import { openBookReader } from "./bookStore";

export const luminariesList = signal<LuminarySummary[]>([]);
export const luminariesLoading = signal(false);
export const luminariesLoaded = signal(false);
export const luminariesSyncingCloud = signal(false);
export const luminariesCloudVersion = signal("");
export const luminariesCloudSyncedAt = signal(0);
export const luminariesError = signal<string | null>(null);

export const activeLuminaryDetail = signal<LuminaryDetail | null>(null);
export const luminaryDetailLoading = signal(false);
export const luminaryDetailError = signal<string | null>(null);

export const luminaryRefreshingId = signal<string | null>(null);
export const luminaryRefreshNotice = signal<{ id: string; text: string } | null>(null);
export const luminaryFollowingId = signal<string | null>(null);
export const luminaryCreating = signal(false);
export const luminaryAddingItem = signal(false);
export const luminaryOpeningItemKey = signal<string | null>(null);
export const luminarySubscribingSourceUrl = signal<string | null>(null);

export const luminaryLiveFeedMap = signal<Record<string, LuminaryLiveFeed>>({});
export const luminaryLiveFeedLoadingId = signal<string | null>(null);
export const luminaryBooksMap = signal<Record<string, LuminaryBook[]>>({});
export const luminaryBooksLoadingId = signal<string | null>(null);
export const luminaryWikiGeneratingId = signal<string | null>(null);
export const luminaryEnrichingId = signal<string | null>(null);
export const luminaryLocalMentionsMap = signal<Record<string, LuminaryLocalMentions>>({});
export const luminaryArchiveSummaryMap = signal<Record<string, LuminaryArchiveSummary>>({});
export const luminaryArchiveSyncingId = signal<string | null>(null);

export const followedLuminaries = computed(() =>
  luminariesList()
    .filter((p) => p.followed)
    .sort((a, b) => (b.followedAt || 0) - (a.followedAt || 0) || a.name.localeCompare(b.name, "zh-CN")),
);

let cloudSyncAttempted = false;
let detailSeq = 0;

export const luminaryLastTabMap = signal<Record<string, string>>({});

export function setLuminaryLastTab(personId: string, tab: string): void {
  if (!personId) return;
  luminaryLastTabMap.update((m) => (m[personId] === tab ? m : { ...m, [personId]: tab }));
}

function resolvePersonName(personId: string): string {
  const det = activeLuminaryDetail();
  if (det && det.id === personId && det.name) return det.name;
  const hit = luminariesList().find((p) => p.id === personId);
  return hit?.name || "人物";
}

function formatArchiveTimestamp(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

export async function loadLuminaries(opts?: {
  force?: boolean;
  backgroundSync?: boolean;
}): Promise<LuminarySummary[]> {
  if (luminariesLoading() && !opts?.force) return luminariesList();
  luminariesLoading.set(true);
  luminariesError.set(null);
  try {
    const res = await sipApi.listLuminaries();
    const list = res.people ?? [];
    luminariesList.set(list);
    luminariesCloudVersion.set(res.catalogVersion ?? "");
    luminariesCloudSyncedAt.set(res.cloudSyncedAt ?? 0);
    luminariesLoaded.set(true);
    if (opts?.backgroundSync && !cloudSyncAttempted) {
      cloudSyncAttempted = true;
      void syncLuminariesFromCloud(true);
      // Gently pre-warm up to 2 uncached archive-backed people in background
      const uncached = list.filter((p) => p.hasArchive && (!p.archiveEpisodeCount || p.archiveEpisodeCount === 0)).slice(0, 2);
      for (const p of uncached) {
        void syncLuminaryArchive(p.id, false);
      }
    }
    return list;
  } catch (e) {
    luminariesError.set(String((e as Error)?.message ?? e));
    return luminariesList();
  } finally {
    luminariesLoading.set(false);
  }
}

registerLuminariesBootstrap(async () => {
  await loadLuminaries({ backgroundSync: true });
});

export async function syncLuminariesFromCloud(silent = false): Promise<boolean> {
  if (luminariesSyncingCloud()) return false;
  luminariesSyncingCloud.set(true);
  try {
    const res = await sipApi.syncLuminariesCloud();
    if (Array.isArray(res.people)) {
      luminariesList.set(res.people);
    }
    if (res.catalogVersion) {
      luminariesCloudVersion.set(res.catalogVersion);
    }
    if (res.synced) {
      luminariesCloudSyncedAt.set(Date.now());
      if (!silent) {
        notify(
          res.unchanged ? "精选人物目录已是最新" : `已同步最新精选人物（${res.catalogVersion ?? ""}）`,
        );
      }
      return true;
    }
    if (!silent) {
      notify("已使用内置精选人物目录");
    }
    return false;
  } catch {
    if (!silent) {
      notify("暂未连上云端目录，已使用内置精选");
    }
    return false;
  } finally {
    luminariesSyncingCloud.set(false);
  }
}

export async function fetchLuminaryDetail(personId: string): Promise<LuminaryDetail | null> {
  const seq = ++detailSeq;
  luminaryDetailLoading.set(true);
  luminaryDetailError.set(null);
  try {
    const res = await sipApi.getLuminaryDetail(personId);
    if (seq !== detailSeq) return null;
    activeLuminaryDetail.set(res.person);
    return res.person;
  } catch (e) {
    if (seq !== detailSeq) return null;
    luminaryDetailError.set(String((e as Error)?.message ?? e));
    return null;
  } finally {
    if (seq === detailSeq) luminaryDetailLoading.set(false);
  }
}

export async function openLuminaryProfile(personId: string, label?: string): Promise<void> {
  const summary = luminariesList().find((p) => p.id === personId);
  const display = label ?? summary?.name ?? "人物档案";
  luminaryRefreshNotice.set(null);
  if (activeLuminaryDetail()?.id !== personId) {
    activeLuminaryDetail.set(null);
  }
  await selectChannel({ mode: "luminary", personId, label: display });
  await fetchLuminaryDetail(personId);
}

export async function toggleFollowLuminary(personId: string): Promise<boolean> {
  const current =
    luminariesList().find((p) => p.id === personId)?.followed ??
    (activeLuminaryDetail()?.id === personId ? activeLuminaryDetail()!.followed : false);
  const next = !current;
  const now = Date.now();
  const prevList = luminariesList();
  const prevDetail = activeLuminaryDetail();

  luminaryFollowingId.set(personId);
  // Optimistic update
  luminariesList.set(
    prevList.map((p) =>
      p.id === personId ? { ...p, followed: next, followedAt: next ? now : 0 } : p,
    ),
  );
  if (prevDetail && prevDetail.id === personId) {
    activeLuminaryDetail.set({ ...prevDetail, followed: next, followedAt: next ? now : 0 });
  }

  try {
    const res = await sipApi.setLuminaryFollow(personId, next);
    if (Array.isArray(res.people)) {
      luminariesList.set(res.people);
    }
    const targetName =
      res.people?.find((p) => p.id === personId)?.name ?? prevDetail?.name ?? "";
    notify(next ? `已关注「${targetName}」，已加入左侧关注人物` : `已取消关注「${targetName}」`);
    return true;
  } catch (e) {
    luminariesList.set(prevList);
    activeLuminaryDetail.set(prevDetail);
    notify(`更新关注状态失败：${String((e as Error)?.message ?? e)}`, "error");
    return false;
  } finally {
    if (luminaryFollowingId() === personId) luminaryFollowingId.set(null);
  }
}

export async function resolveLuminaryCandidates(query: string): Promise<LuminaryEntityCandidate[]> {
  const clean = query.trim();
  if (clean.length < 2) return [];
  try {
    const res = await sipApi.resolveLuminaryEntity(clean, 6);
    if (Array.isArray(res)) return res as unknown as LuminaryEntityCandidate[];
    return Array.isArray(res?.candidates) ? res.candidates : [];
  } catch {
    return [];
  }
}

export async function createCustomLuminary(input: {
  name: string;
  nameEn?: string;
  tagline?: string;
  domain?: LuminaryDomain;
  aliases?: string[];
  autoDiscover?: boolean;
  qid?: string;
  avatarUrl?: string | null;
  status?: LuminaryStatus;
  officialSources?: LuminaryOfficialSource[];
  bio?: string;
  localOnly?: boolean;
  fromCloud?: boolean;
}): Promise<LuminaryDetail | null> {
  if (luminaryCreating()) return null;
  luminaryCreating.set(true);
  try {
    const res = await sipApi.createCustomLuminary(input);
    if (Array.isArray(res.people)) {
      luminariesList.set(res.people);
    }
    activeLuminaryDetail.set(res.person);
    const shouldAutoEnrich =
      !res.fromCloud &&
      !input.fromCloud &&
      !input.localOnly &&
      input.autoDiscover !== false;
    luminaryRefreshNotice.set(
      res.fromCloud
        ? { id: res.person.id, text: "已从云端典藏添加" }
        : res.addedCount > 0
          ? { id: res.person.id, text: `已自动发现 ${res.addedCount} 条内容` }
          : input.localOnly
            ? { id: res.person.id, text: "已创建本地私人档案" }
            : shouldAutoEnrich
              ? { id: res.person.id, text: "已创建档案，正在补全资料…" }
              : { id: res.person.id, text: "已创建档案，可手动收录或稍后再检索" },
    );
    notify(
      res.fromCloud
        ? `已从云端典藏添加「${res.person.name}」`
        : res.addedCount > 0
          ? `已创建「${res.person.name}」，自动检索到 ${res.addedCount} 条内容`
          : `已创建「${res.person.name}」`,
    );
    await selectChannel({ mode: "luminary", personId: res.person.id, label: res.person.name });
    if (shouldAutoEnrich) {
      void enrichCustomLuminary(res.person.id, { refreshItems: false, silent: true });
    }
    return res.person;
  } catch (e) {
    notify(`创建失败：${String((e as Error)?.message ?? e)}`, "error");
    return null;
  } finally {
    luminaryCreating.set(false);
  }
}

export async function enrichCustomLuminary(
  personId: string,
  opts?: { refreshItems?: boolean; silent?: boolean },
): Promise<boolean> {
  if (!personId || luminaryEnrichingId() === personId) return false;
  luminaryEnrichingId.set(personId);
  if (!opts?.silent) {
    luminaryRefreshNotice.set(null);
  }
  try {
    const res = await sipApi.enrichLuminary(personId, opts?.refreshItems ?? false);
    if (Array.isArray(res.people)) {
      luminariesList.set(res.people);
    }
    if (res.person && activeLuminaryDetail()?.id === personId) {
      activeLuminaryDetail.set(res.person);
    }
    luminaryBooksMap.update((m) => {
      if (!(personId in m)) return m;
      const next = { ...m };
      delete next[personId];
      return next;
    });
    const bookCount = res.validatedBooks ?? res.person?.books?.length ?? 0;
    const addedCount = res.addedItems ?? 0;
    let notice = "已完成档案检查";
    if (res.aiGenerated) {
      if (bookCount > 0) {
        notice = `已补全图文档案与 ${bookCount} 本书籍`;
      } else if (addedCount > 0) {
        notice = `已补全图文档案与 ${addedCount} 条内容`;
      } else {
        notice = "已补全图文档案";
      }
    } else if (res.enrichedFromWikidata) {
      notice = "已从维基补全基础档案";
    }
    luminaryRefreshNotice.set({ id: personId, text: notice });
    if (!opts?.silent) {
      notify(notice);
    }
    return true;
  } catch (e) {
    if (!opts?.silent) {
      notify(`补全档案失败：${String((e as Error)?.message ?? e)}`, "error");
    }
    return false;
  } finally {
    if (luminaryEnrichingId() === personId) luminaryEnrichingId.set(null);
  }
}

export async function loadLuminaryLocalMentions(personId: string): Promise<void> {
  if (!personId) return;
  try {
    const res = await sipApi.getLuminaryLocalMentions(personId);
    if (res && typeof res === "object") {
      luminaryLocalMentionsMap.update((m) => ({
        ...m,
        [personId]: {
          personId: res.personId || personId,
          articles: Array.isArray(res.articles) ? res.articles : [],
          books: Array.isArray(res.books) ? res.books : [],
        },
      }));
    }
  } catch {
    // Graceful silent failure: mentions section simply stays hidden
  }
}

export async function openLuminaryLocalBook(bookId: string): Promise<void> {
  if (!bookId) return;
  await openBookReader(bookId, { keepReturnStack: true });
}

export async function openLuminaryLocalArticle(
  personId: string,
  article: { id: string; title: string; url: string },
): Promise<void> {
  if (article.id) {
    await openArticleFromCommand(article.id, undefined, { keepReturnStack: true });
    return;
  }
  if (article.url) {
    await openLuminaryArticleUrlInSip(personId, article.url, article.title);
  }
}

export async function refreshLuminaryItems(personId: string): Promise<number> {
  if (luminaryRefreshingId() === personId) return 0;
  luminaryRefreshingId.set(personId);
  luminaryRefreshNotice.set(null);
  try {
    const res = await sipApi.refreshLuminary(personId);
    if (Array.isArray(res.people)) luminariesList.set(res.people);
    if (activeLuminaryDetail()?.id === personId) {
      activeLuminaryDetail.set(res.person);
    }
    const text = res.addedCount > 0 ? `新增 ${res.addedCount} 条` : "已是最新";
    luminaryRefreshNotice.set({ id: personId, text });
    notify(res.addedCount > 0 ? `检索完成，新增 ${res.addedCount} 条内容` : "检索完成，已是最新");
    return res.addedCount;
  } catch (e) {
    notify(`检索失败：${String((e as Error)?.message ?? e)}`, "error");
    return 0;
  } finally {
    if (luminaryRefreshingId() === personId) luminaryRefreshingId.set(null);
  }
}

export async function addManualLuminaryItem(input: {
  personId: string;
  tab: LuminaryTab;
  mediaType: LuminaryMediaType;
  title: string;
  url: string;
  whyWatch?: string;
  authorOrHost?: string;
  publishedYear?: number;
}): Promise<boolean> {
  if (luminaryAddingItem()) return false;
  luminaryAddingItem.set(true);
  try {
    const res = await sipApi.addLuminaryItem(input);
    if (Array.isArray(res.people)) luminariesList.set(res.people);
    if (activeLuminaryDetail()?.id === input.personId) {
      activeLuminaryDetail.set(res.person);
    }
    notify("已收录到人物档案");
    return true;
  } catch (e) {
    notify(`收录失败：${String((e as Error)?.message ?? e)}`, "error");
    return false;
  } finally {
    luminaryAddingItem.set(false);
  }
}

export async function removeLuminaryItem(item: LuminaryItem): Promise<boolean> {
  try {
    const res = await sipApi.removeLuminaryItem(item.id);
    if (Array.isArray(res.people)) luminariesList.set(res.people);
    if (activeLuminaryDetail()?.id === item.personId) {
      activeLuminaryDetail.set(res.person);
    }
    notify(item.curationSource === "editorial" ? "已从该档案隐藏" : "已移除该条目");
    return true;
  } catch (e) {
    notify(`操作失败：${String((e as Error)?.message ?? e)}`, "error");
    return false;
  }
}

export async function deleteCustomLuminary(personId: string): Promise<boolean> {
  try {
    const res = await sipApi.deleteCustomLuminary(personId);
    if (Array.isArray(res.people)) luminariesList.set(res.people);
    if (activeLuminaryDetail()?.id === personId) {
      activeLuminaryDetail.set(null);
    }
    notify("已删除自定义人物");
    openDiscoverPage("luminaries");
    return true;
  } catch (e) {
    notify(`删除失败：${String((e as Error)?.message ?? e)}`, "error");
    return false;
  }
}

export async function openLuminaryMediaUrlInSip(
  personId: string,
  url: string,
  title: string,
  busyKey?: string,
): Promise<void> {
  const cleanUrl = url.trim();
  const key = busyKey ?? `media:${personId}:${cleanUrl}`;
  if (!cleanUrl || luminaryOpeningItemKey() === key) return;
  luminaryOpeningItemKey.set(key);
  const name = resolvePersonName(personId);
  try {
    await subscribeSmart(cleanUrl, "media", undefined, true);
    previewSession.set({
      kind: "media",
      title,
      url: cleanUrl,
      returnChannel: { mode: "luminary", personId, label: name },
      returnLabel: `返回 ${name}`,
    });
  } catch (e) {
    notify(`未能打开该视频：${String((e as Error)?.message ?? e)}`, "error");
  } finally {
    if (luminaryOpeningItemKey() === key) luminaryOpeningItemKey.set(null);
  }
}

export async function openLuminaryArticleUrlInSip(
  personId: string,
  url: string,
  title: string,
  busyKey?: string,
): Promise<void> {
  const cleanUrl = url.trim();
  const key = busyKey ?? `article:${personId}:${cleanUrl}`;
  if (!cleanUrl || luminaryOpeningItemKey() === key) return;
  luminaryOpeningItemKey.set(key);
  const name = resolvePersonName(personId);
  try {
    await openSingleUrlInReader(cleanUrl);
    previewSession.update((s) =>
      s
        ? {
            ...s,
            title: s.title || title,
            returnChannel: { mode: "luminary", personId, label: name },
            returnLabel: `返回 ${name}`,
          }
        : {
            kind: "rss",
            title,
            url: cleanUrl,
            returnChannel: { mode: "luminary", personId, label: name },
            returnLabel: `返回 ${name}`,
          },
    );
  } catch (e) {
    notify(`未能打开该文章：${String((e as Error)?.message ?? e)}`, "error");
  } finally {
    if (luminaryOpeningItemKey() === key) luminaryOpeningItemKey.set(null);
  }
}

export async function openLuminaryArchiveContentInSip(
  personId: string,
  ep: LuminaryArchiveEpisode,
  mode: "deepread" | "transcript",
): Promise<boolean> {
  const key = `archive:${mode}:${ep.id}`;
  if (luminaryOpeningItemKey() === key) return false;
  luminaryOpeningItemKey.set(key);
  const name = resolvePersonName(personId);
  const modeLabel = mode === "deepread" ? "中文精读" : "访谈逐字稿";
  try {
    const content = await fetchLuminaryArchiveContent(personId, ep.id, mode);
    if (!content) {
      notify(`未获取到该期${modeLabel}`, "error");
      return false;
    }
    const metaParts: string[] = [];
    if (ep.channel) metaParts.push(ep.channel);
    if (ep.dateStr || ep.year) metaParts.push(ep.dateStr || String(ep.year));
    if (ep.durationSec && ep.durationSec > 0) {
      const h = Math.floor(ep.durationSec / 3600);
      const m = Math.floor((ep.durationSec % 3600) / 60);
      metaParts.push(h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${Math.max(1, m)}m`);
    }
    const headerLines = [
      metaParts.length > 0 ? `> ${metaParts.join(" · ")}` : "",
      ep.url ? `> 原视频：[在浏览器查看](${ep.url})` : "",
      "",
    ]
      .filter((x) => x !== "")
      .join("\n");

    let bodyMd = "";
    if (mode === "transcript" && Array.isArray(content.segments) && content.segments.length > 0) {
      bodyMd = content.segments
        .map((seg) => `**[${formatArchiveTimestamp(seg.sec)}]** ${seg.text.trim()}`)
        .join("\n\n");
    } else {
      bodyMd = (content.markdown || "").trim();
    }
    const fullMd = `${headerLines}\n\n${bodyMd}`.trim();
    const displayTitle = content.titleZh || ep.titleZh || content.title || ep.title;
    const publishedTs = ep.dateStr ? Date.parse(ep.dateStr) || Date.now() : Date.now();
    const sourceName = `${name} · ${modeLabel}`;

    const article: RssArticle = {
      id: `luminary-archive-${mode}-${ep.id}`,
      sourceId: `luminary-${personId}`,
      sourceName,
      origin: "obsidian",
      title: displayTitle,
      titleZh: ep.titleZh ?? null,
      summary: (ep.pickWhyZh || ep.pickWhy || ep.description || "").slice(0, 180),
      link: ep.url,
      image: ep.thumbnailUrl ?? null,
      published: ep.dateStr ?? null,
      publishedTs,
      contentHtml: fullMd,
      isRead: true,
      isBookmarked: false,
      hasRewrite: false,
      hasTranslation: false,
      readingMinutes: Math.max(1, Math.round(fullMd.length / 450)),
    };

    await openPreviewArticle(article, [article], sourceName, ep.url);
    previewSession.update((s) =>
      s
        ? {
            ...s,
            returnChannel: { mode: "luminary", personId, label: name },
            returnLabel: `返回 ${name}`,
          }
        : s,
    );
    return true;
  } catch (e) {
    notify(`打开${modeLabel}失败：${String((e as Error)?.message ?? e)}`, "error");
    return false;
  } finally {
    if (luminaryOpeningItemKey() === key) luminaryOpeningItemKey.set(null);
  }
}

export async function openLuminaryItemInSip(
  item: LuminaryItem,
  overrideUrl?: string,
  overridePlatform?: string,
): Promise<void> {
  const url = (overrideUrl ?? item.url).trim();
  const platform = (overridePlatform ?? item.platform).toLowerCase();
  const busyKey = `${item.id}:${url}`;
  if (!url) return;
  if (item.mediaType === "book" && !overrideUrl) {
    openDiscoverPage("books", undefined, item.titleZh || item.title);
    return;
  }
  const isMedia =
    item.mediaType === "video" ||
    item.mediaType === "podcast" ||
    platform === "youtube" ||
    platform === "bilibili" ||
    platform === "ted" ||
    platform === "podcast" ||
    /youtube\.com|youtu\.be|bilibili\.com|ted\.com|acquired\.fm/i.test(url);
  if (isMedia) {
    await openLuminaryMediaUrlInSip(item.personId, url, item.titleZh || item.title, busyKey);
    return;
  }
  await openLuminaryArticleUrlInSip(item.personId, url, item.titleZh || item.title, busyKey);
}

export async function subscribeLuminaryOfficialSource(
  url: string,
  platform: string,
  label: string,
): Promise<boolean> {
  if (!url || luminarySubscribingSourceUrl() === url) return false;
  luminarySubscribingSourceUrl.set(url);
  try {
    const kind =
      platform === "podcast" || platform === "youtube" || platform === "bilibili"
        ? "media"
        : platform === "x"
          ? "social"
          : "rss";
    await subscribeSmart(url, kind, undefined, false);
    return true;
  } catch (e) {
    notify(`订阅「${label}」失败：${String((e as Error)?.message ?? e)}`, "error");
    return false;
  } finally {
    if (luminarySubscribingSourceUrl() === url) luminarySubscribingSourceUrl.set(null);
  }
}

export async function askAssistantAboutLuminary(detail: LuminaryDetail): Promise<void> {
  const picks = detail.items
    .filter((it) => it.tab === "firsthand")
    .slice(0, 6)
    .map((it) => `- ${it.titleZh || it.title}${it.publishedYear ? `（${it.publishedYear}）` : ""}`)
    .join("\n");
  const arch = luminaryArchiveSummaryMap()[detail.id];
  const archThemes = arch?.themes?.slice(0, 6).map((th) => th.title).join("、");
  const prompt = [
    `我想深度学习「${detail.name}${detail.nameEn && detail.nameEn !== detail.name ? `（${detail.nameEn}）` : ""}」。`,
    `简介：${detail.tagline}。${detail.bio}`,
    detail.signatureQuote ? `代表思想：${detail.signatureQuote}` : "",
    arch && arch.totalEpisodes > 0
      ? `全量档案规模：${arch.totalEpisodes} 期视频/访谈、${arch.totalDeepreads} 篇中文精读、${arch.totalQuotes} 条语录、${arch.totalPredictions} 条预言追踪。${archThemes ? `核心主题：${archThemes}。` : ""}`
      : "",
    picks ? `档案精选一手作品：\n${picks}` : "",
    `请帮我用清晰结构总结他最核心的 3 个思维模型、不同阶段的代表观点，以及最适合我今天先开始看的一条建议。`,
  ]
    .filter(Boolean)
    .join("\n\n");
  await openLearningAssistant();
  void askLearningAssistant(prompt, undefined, {
    displayQuestion: `带我快速精读「${detail.name}」的核心思想与必看路线`,
  });
}

export async function loadLuminaryLiveFeed(personId: string, force = false): Promise<LuminaryLiveFeed | null> {
  if (!personId) return null;
  if (!force && luminaryLiveFeedMap()[personId]) return luminaryLiveFeedMap()[personId];
  luminaryLiveFeedLoadingId.set(personId);
  try {
    const feed = await sipApi.getLuminaryLiveFeed(personId, force);
    luminaryLiveFeedMap.update((m) => ({ ...m, [personId]: feed }));
    return feed;
  } catch {
    return luminaryLiveFeedMap()[personId] ?? null;
  } finally {
    if (luminaryLiveFeedLoadingId() === personId) luminaryLiveFeedLoadingId.set(null);
  }
}

export async function loadLuminaryBooks(personId: string, force = false): Promise<LuminaryBook[]> {
  if (!personId) return [];
  if (!force && luminaryBooksMap()[personId]) return luminaryBooksMap()[personId];
  luminaryBooksLoadingId.set(personId);
  try {
    const res = await sipApi.getLuminaryBooks(personId, force);
    luminaryBooksMap.update((m) => ({ ...m, [personId]: res.books ?? [] }));
    return res.books ?? [];
  } catch {
    return luminaryBooksMap()[personId] ?? [];
  } finally {
    if (luminaryBooksLoadingId() === personId) luminaryBooksLoadingId.set(null);
  }
}

export async function regenerateLuminaryWiki(personId: string): Promise<boolean> {
  if (!personId || luminaryWikiGeneratingId() === personId) return false;
  luminaryWikiGeneratingId.set(personId);
  try {
    const res = await sipApi.generateLuminaryWiki(personId);
    if (res.person && activeLuminaryDetail()?.id === personId) {
      activeLuminaryDetail.set(res.person);
    }
    notify(res.aiGenerated ? "已基于维基百科用 AI 更新人物百科" : "已同步维基百科摘要");
    return true;
  } catch (e) {
    notify(`更新人物百科失败：${String((e as Error)?.message ?? e)}`, "error");
    return false;
  } finally {
    if (luminaryWikiGeneratingId() === personId) luminaryWikiGeneratingId.set(null);
  }
}

export function searchBookInSip(query: string): void {
  const clean = query.trim();
  if (!clean) return;
  openDiscoverBookFromCommand(clean, true);
}

export async function syncLuminaryArchive(
  personId: string,
  force = false,
): Promise<LuminaryArchiveSummary | null> {
  if (!personId) return null;
  if (!force && luminaryArchiveSummaryMap()[personId]) return luminaryArchiveSummaryMap()[personId];
  if (luminaryArchiveSyncingId() === personId && !force) return null;
  luminaryArchiveSyncingId.set(personId);
  try {
    const res = await sipApi.syncLuminaryArchive(personId, force);
    if (res.summary) {
      const sum = res.summary;
      luminaryArchiveSummaryMap.update((m) => ({ ...m, [personId]: sum }));
      luminariesList.update((list) =>
        list.map((p) =>
          p.id === personId
            ? { ...p, hasArchive: sum.totalEpisodes > 0, archiveEpisodeCount: sum.totalEpisodes }
            : p,
        ),
      );
      if (force) {
        notify(`已同步全量档案：${sum.totalEpisodes} 期视频 · ${sum.totalQuotes} 条语录`);
      }
      return sum;
    }
    return null;
  } catch (e) {
    if (force) {
      notify(`同步档案失败：${String((e as Error)?.message ?? e)}`, "error");
    }
    return luminaryArchiveSummaryMap()[personId] ?? null;
  } finally {
    if (luminaryArchiveSyncingId() === personId) luminaryArchiveSyncingId.set(null);
  }
}

export async function queryLuminaryArchiveEpisodes(params: {
  personId: string;
  query?: string;
  year?: number | null;
  kind?: string | null;
  tag?: string | null;
  picksOnly?: boolean;
  hasDeepread?: boolean;
  sort?: "newest" | "oldest" | "longest";
  offset?: number;
  limit?: number;
  translate?: boolean;
}): Promise<{ total: number; items: LuminaryArchiveEpisode[]; offset: number; limit: number }> {
  return sipApi.getLuminaryArchiveEpisodes(params);
}

export async function queryLuminaryArchiveQuotes(params: {
  personId: string;
  query?: string;
  year?: number | null;
  offset?: number;
  limit?: number;
  translate?: boolean;
}): Promise<{ total: number; items: LuminaryArchiveQuote[]; years: number[] }> {
  return sipApi.getLuminaryArchiveQuotes(params);
}

export async function queryLuminaryArchivePredictions(params: {
  personId: string;
  status?: string;
  includeAuto?: boolean;
  offset?: number;
  limit?: number;
  translate?: boolean;
}): Promise<{
  total: number;
  counts: { all: number; kept: number; late: number; missed: number; open: number };
  items: LuminaryArchivePrediction[];
}> {
  return sipApi.getLuminaryArchivePredictions(params);
}

export async function fetchLuminaryArchiveContent(
  personId: string,
  episodeId: string,
  mode: "deepread" | "transcript",
): Promise<LuminaryArchiveContent> {
  return sipApi.getLuminaryArchiveContent({ personId, episodeId, mode });
}
