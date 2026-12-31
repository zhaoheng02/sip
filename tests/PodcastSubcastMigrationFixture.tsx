/**
 * [INPUT]: mounts StreamList with synthetic podcast show, multi-year episodes, and mocked sipApi
 * [OUTPUT]: fixture app for verifying sort toggle, monthly heat-map calendar, year navigation, and batch watched UI in isolation
 * [POS]: Companion fixture for tests/PodcastSubcastMigration.test.tsx
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { mount, View } from "nsh";
import { sipApi } from "../src/api/client";
import { StreamList } from "../src/components/StreamList";
import {
  activeChannel,
  canLoadRemoteHistory,
  episodes,
  mediaMonthCounts,
  mediaMonthFilter,
  mediaShowTotalEpisodes,
  mediaShows,
  mediaSortOrder,
  remoteHistoryExhausted,
  searchQuery,
  streamFilter,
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

const ALL_MONTHS = [
  { month: "2026-03", count: 1 },
  { month: "2026-02", count: 1 },
  { month: "2025-12", count: 1 },
];

applySipUiLanguage("zh-CN");
activeChannel.set({ mode: "media", showId: SHOW.id, label: SHOW.title });
mediaShows.set([SHOW]);
episodes.set([EP_MAR, EP_FEB, EP_OLD]);
mediaSortOrder.set("desc");
mediaMonthFilter.set(null);
mediaMonthCounts.set(ALL_MONTHS);
mediaShowTotalEpisodes.set(3);
canLoadRemoteHistory.set(true);
remoteHistoryExhausted.set(false);
streamFilter.set("all");
searchQuery.set("");

sipApi.listEpisodes = async (_showId, _limit, _offset, _col, _plat, _scope, filters) => {
  const list =
    filters?.month === "2025-12"
      ? [EP_OLD]
      : filters?.sortOrder === "asc"
        ? [EP_OLD, EP_FEB, EP_MAR]
        : [EP_MAR, EP_FEB, EP_OLD];
  const filtered =
    filters?.playbackFilter === "watched"
      ? list.filter((e) => e.watchedOverride === "done")
      : filters?.playbackFilter === "unread"
        ? list.filter((e) => e.watchedOverride !== "done")
        : list;
  return {
    episodes: filtered,
    hasMore: false,
    canLoadRemoteHistory: true,
    remoteHistoryExhausted: false,
    totalEpisodes: 3,
    monthCounts: ALL_MONTHS,
  };
};

sipApi.batchSetEpisodesWatched = async (ids, watched) => ({
  ok: true,
  count: ids.length,
  watched,
  shows: [{ ...SHOW, unplayed: watched === "done" ? 0 : 3 }],
});

sipApi.markShowWatched = async (_sid, watched = "done") => ({
  ok: true,
  count: watched === "done" ? 2 : 3,
  showId: SHOW.id,
  watched,
  shows: [{ ...SHOW, unplayed: watched === "done" ? 0 : 3 }],
});

mount(() => (
  <View class="flex-1 flex-row bg-background" style={{ width: 420, height: 760 }}>
    <StreamList width={420} sidebarInline={true} />
  </View>
));
