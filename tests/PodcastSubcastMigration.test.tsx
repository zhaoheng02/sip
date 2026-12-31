/**
 * [INPUT]: depends on expect/open/test from "nsh/test", sipApi, appStore signals/actions, and StreamList UI
 * [OUTPUT]: verifies the 4 SubCast podcast migration features: sort order toggle, monthly heat-map calendar filter, load-older remote history interaction, and single/batch watched/unwatched management
 * [POS]: Regression suite for SubCast podcast UX migration
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import { sipApi } from "../src/api/client";
import {
  activeChannel,
  batchSetEpisodesWatched,
  canLoadRemoteHistory,
  episodes,
  loadMoreRemoteHistory,
  markShowAllWatched,
  mediaMonthCounts,
  mediaMonthFilter,
  mediaShowTotalEpisodes,
  mediaSortOrder,
  mediaShows,
  remoteHistoryExhausted,
  searchQuery,
  setMediaMonthFilter,
  setMediaSortOrder,
  streamFilter,
  toggleEpisodeWatched,
  visibleEpisodes,
} from "../src/store/appStore";
import type { MediaEpisode, MediaShow } from "../src/types";
import { applySipUiLanguage } from "../src/utils/i18n";

const SHOW: MediaShow = {
  id: "pod-demo",
  kind: "podcast",
  title: "测试播客",
  feedUrl: "https://example.com/rss.xml",
  unplayed: 2,
  newCount: 0,
  updatedAt: Date.now(),
};

const EP_MAR: MediaEpisode = {
  id: "ep-mar",
  showId: "pod-demo",
  guid: "g-mar",
  title: "三月新节目",
  published: new Date(2026, 2, 15, 12, 0, 0).getTime(),
  duration: 1800,
  progress: 0,
  watchedOverride: null,
  hasTranscript: false,
  deep: false,
  showTitle: "测试播客",
};

const EP_FEB: MediaEpisode = {
  id: "ep-feb",
  showId: "pod-demo",
  guid: "g-feb",
  title: "二月进度中",
  published: new Date(2026, 1, 10, 12, 0, 0).getTime(),
  duration: 1800,
  progress: 600,
  watchedOverride: null,
  hasTranscript: false,
  deep: false,
  showTitle: "测试播客",
};

const EP_OLD: MediaEpisode = {
  id: "ep-old",
  showId: "pod-demo",
  guid: "g-old",
  title: "去年已听节目",
  published: new Date(2025, 11, 20, 12, 0, 0).getTime(),
  duration: 1800,
  progress: 1800,
  watchedOverride: "done",
  hasTranscript: true,
  deep: false,
  showTitle: "测试播客",
};

function resetState() {
  applySipUiLanguage("zh-CN");
  activeChannel.set({ mode: "media", showId: SHOW.id, label: SHOW.title });
  mediaShows.set([SHOW]);
  episodes.set([EP_MAR, EP_FEB, EP_OLD]);
  mediaSortOrder.set("desc");
  mediaMonthFilter.set(null);
  mediaMonthCounts.set([
    { month: "2026-03", count: 1 },
    { month: "2026-02", count: 1 },
    { month: "2025-12", count: 1 },
  ]);
  mediaShowTotalEpisodes.set(3);
  canLoadRemoteHistory.set(true);
  remoteHistoryExhausted.set(false);
  streamFilter.set("all");
  searchQuery.set("");
}

test("排序切换与按月筛选把 sortOrder / month / tzOffsetMinutes 传给 listEpisodes", async () => {
  const origList = sipApi.listEpisodes;
  const calls: Array<Record<string, unknown>> = [];
  try {
    resetState();
    sipApi.listEpisodes = async (_showId, _limit, _offset, _col, _plat, _scope, filters) => {
      calls.push({ ...(filters ?? {}) });
      return {
        episodes: filters?.sortOrder === "asc" ? [EP_OLD, EP_FEB, EP_MAR] : [EP_MAR, EP_FEB, EP_OLD],
        hasMore: false,
        canLoadRemoteHistory: true,
        remoteHistoryExhausted: false,
        totalEpisodes: 3,
        monthCounts: [
          { month: "2026-03", count: 1 },
          { month: "2026-02", count: 1 },
          { month: "2025-12", count: 1 },
        ],
      };
    };

    await setMediaSortOrder("asc");
    expect(mediaSortOrder()).toBe("asc");
    expect(calls.at(-1)?.sortOrder).toBe("asc");
    expect(episodes().map((e) => e.id)).toEqual(["ep-old", "ep-feb", "ep-mar"]);

    await setMediaMonthFilter("2026-02");
    expect(mediaMonthFilter()).toBe("2026-02");
    expect(calls.at(-1)?.month).toBe("2026-02");
    expect(typeof calls.at(-1)?.tzOffsetMinutes).toBe("number");
    expect(visibleEpisodes().map((e) => e.id)).toEqual(["ep-feb"]);

    await setMediaMonthFilter(null);
    expect(mediaMonthFilter()).toBeNull();
    expect(visibleEpisodes().length).toBe(3);
  } finally {
    sipApi.listEpisodes = origList;
    resetState();
  }
});

test("正序或按月筛选下拉取更早历史会重刷列表并更新月份统计与总数", async () => {
  const origLoadMore = sipApi.loadMoreShowHistory;
  const origList = sipApi.listEpisodes;
  const origShows = sipApi.listShows;
  let reloadCount = 0;
  try {
    resetState();
    mediaSortOrder.set("asc");
    sipApi.loadMoreShowHistory = async () => ({
      added: 1,
      total: 4,
      hasMore: false,
      exhausted: true,
      engine: "rss",
    });
    sipApi.listEpisodes = async () => {
      reloadCount += 1;
      return {
        episodes: [EP_OLD, EP_FEB, EP_MAR],
        hasMore: false,
        totalEpisodes: 4,
        remoteHistoryExhausted: true,
        monthCounts: [
          { month: "2026-03", count: 1 },
          { month: "2026-02", count: 1 },
          { month: "2025-12", count: 2 },
        ],
      };
    };
    sipApi.listShows = async () => ({ shows: [SHOW] });

    await loadMoreRemoteHistory(SHOW.id, 50);
    expect(reloadCount).toBe(1);
    expect(remoteHistoryExhausted()).toBe(true);
    expect(mediaShowTotalEpisodes()).toBe(4);
    expect(mediaMonthCounts().find((m) => m.month === "2025-12")?.count).toBe(2);
  } finally {
    sipApi.loadMoreShowHistory = origLoadMore;
    sipApi.listEpisodes = origList;
    sipApi.listShows = origShows;
    resetState();
  }
});

test("单集/整档/批量标已听未听与已听筛选同步更新列表与未听计数", async () => {
  const origSingle = sipApi.setEpisodeWatched;
  const origShow = sipApi.markShowWatched;
  const origBatch = sipApi.batchSetEpisodesWatched;
  const origList = sipApi.listEpisodes;
  const showModes: string[] = [];
  const batchCalls: Array<{ ids: string[]; watched: string }> = [];
  try {
    resetState();
    sipApi.setEpisodeWatched = async (id, watched) => ({
      ok: true,
      episodeId: id,
      showId: SHOW.id,
      progress: watched === "unseen" ? 0 : 100,
      watchedOverride: watched,
      isWatched: watched === "done",
      unplayed: watched === "done" ? 1 : 2,
    });
    sipApi.markShowWatched = async (_sid, watched = "done") => {
      showModes.push(watched);
      return {
        ok: true,
        count: watched === "done" ? 2 : 3,
        showId: SHOW.id,
        watched,
        shows: [{ ...SHOW, unplayed: watched === "done" ? 0 : 3 }],
      };
    };
    sipApi.batchSetEpisodesWatched = async (ids, watched) => {
      batchCalls.push({ ids, watched });
      return {
        ok: true,
        count: ids.length,
        watched,
        shows: [{ ...SHOW, unplayed: watched === "done" ? 0 : 2 }],
      };
    };
    sipApi.listEpisodes = async () => ({
      episodes: episodes(),
      hasMore: false,
      monthCounts: [],
    });

    await toggleEpisodeWatched(EP_MAR);
    expect(episodes().find((e) => e.id === "ep-mar")?.watchedOverride).toBe("done");

    streamFilter.set("watched");
    expect(visibleEpisodes().map((e) => e.id)).toEqual(["ep-mar", "ep-old"]);

    streamFilter.set("all");
    await markShowAllWatched(SHOW.id, SHOW.title, false, "unseen");
    expect(showModes).toEqual(["unseen"]);
    expect(mediaShows()[0].unplayed).toBe(3);
    expect(episodes().every((e) => e.watchedOverride === "unseen" && e.progress === 0)).toBe(true);

    const changed = await batchSetEpisodesWatched(["ep-mar", "ep-mar", "ep-feb"], "done", false);
    expect(changed).toBe(2);
    expect(batchCalls).toEqual([{ ids: ["ep-mar", "ep-feb"], watched: "done" }]);
    expect(episodes().find((e) => e.id === "ep-mar")?.watchedOverride).toBe("done");
    expect(episodes().find((e) => e.id === "ep-feb")?.watchedOverride).toBe("done");
    expect(episodes().find((e) => e.id === "ep-old")?.watchedOverride).toBe("unseen");
  } finally {
    sipApi.setEpisodeWatched = origSingle;
    sipApi.markShowWatched = origShow;
    sipApi.batchSetEpisodesWatched = origBatch;
    sipApi.listEpisodes = origList;
    resetState();
  }
});

test("StreamList 播客工具条支持切换排序、打开按月日历、翻年筛选及批量勾选", async () => {
  using app = await open("./PodcastSubcastMigrationFixture.tsx", {
    platform: "macos",
    locale: "zh-CN",
  });
  await app.setViewport(420, 760);
  await app.waitFor("id:media-sort-toggle");
  expect(app.shows("text:最新在前")).toBe(true);
  await app.press("id:media-sort-toggle");
  await app.waitFor("text:最早在前");

  await app.press("id:media-month-toggle");
  await app.waitFor("id:media-month-calendar");
  await app.waitFor("text:2026");
  await app.press("id:media-month-prev-year");
  await app.waitFor("text:2025");
  await app.press("id:media-month-cell-2025-12");
  await app.waitFor("id:media-month-clear");
  expect(app.shows("text:去年已听节目")).toBe(true);
  expect(app.shows("text:三月新节目")).toBe(false);

  await app.press("id:media-month-clear");
  await app.waitFor("text:按月定位");
  expect(app.shows("text:三月新节目")).toBe(true);

  await app.press("id:stream-options");
  await app.waitFor("id:stream-media-batch-select");
  await app.press("id:stream-media-batch-select");
  await app.waitFor("id:media-batch-bar");
  await app.press("id:media-batch-select-all");
  await app.waitFor("text:已选 3");
  await app.press("id:media-batch-mark-watched");
  await app.waitFor("text:三月新节目");
  expect(app.shows("id:media-batch-bar")).toBe(false);
});
