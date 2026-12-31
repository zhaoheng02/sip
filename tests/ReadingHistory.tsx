/**
 * [INPUT]: Synthetic VisitHistoryItem fixtures and mocked sipApi /history/{list,remove,clear}
 * [OUTPUT]: Standalone NSH harness mounting ReadingHistoryPane for UI verification
 * [POS]: Test fixture consumed by tests/ReadingHistory.test.tsx
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { mount, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import { ReadingHistoryPane } from "../src/components/ReadingHistoryPane";
import {
  historyItems,
  loadVisitHistory,
  resetHistoryFilters,
  resetHistorySelection,
  selectedHistoryKey,
} from "../src/store/historyStore";
import type { VisitHistoryItem } from "../src/types";

const now = Date.now();
const db: VisitHistoryItem[] = [
  {
    itemKey: "article:a1",
    kind: "article",
    itemId: "a1",
    title: "SpaceX 月球卫星计划",
    sourceName: "小互",
    sourceId: "s1",
    coverUrl: "",
    link: "https://example.com/a1",
    origin: "personal",
    visitedAt: now - 60_000,
    progress: 0,
    positionSec: 0,
    durationSec: 0,
    page: 0,
    totalPages: 0,
    chapter: "",
    completed: false,
    isBookmarked: false,
  },
  {
    itemKey: "podcast:p1",
    kind: "podcast",
    itemId: "p1",
    title: "Muse 能取代手机吗",
    sourceName: "跨国串门儿计划",
    sourceId: "show1",
    coverUrl: "",
    link: "https://example.com/p1",
    origin: "",
    visitedAt: now - 300_000,
    progress: 0.35,
    positionSec: 734,
    durationSec: 2100,
    page: 0,
    totalPages: 0,
    chapter: "",
    completed: false,
    isBookmarked: false,
  },
  {
    itemKey: "video:v1",
    kind: "video",
    itemId: "v1",
    title: "Rust 性能优化实战",
    sourceName: "TechTalks",
    sourceId: "show2",
    coverUrl: "",
    link: "https://youtube.com/watch?v=1",
    origin: "link",
    visitedAt: now - 86_400_000 * 2,
    progress: 1,
    positionSec: 600,
    durationSec: 600,
    page: 0,
    totalPages: 0,
    chapter: "",
    completed: true,
    isBookmarked: false,
  },
  {
    itemKey: "book:b1",
    kind: "book",
    itemId: "b1",
    title: "冕学第一课",
    sourceName: "作者甲",
    sourceId: "",
    coverUrl: "",
    link: "",
    origin: "epub",
    visitedAt: now - 86_400_000 * 10,
    progress: 0.89,
    positionSec: 0,
    durationSec: 0,
    page: 89,
    totalPages: 100,
    chapter: "第三章",
    completed: false,
    isBookmarked: false,
  },
];

const removedKeys: string[] = [];

sipApi.listVisitHistory = async (params = {}) => {
  const q = (params.query ?? "").trim().toLowerCase();
  const matched = db.filter(
    (i) =>
      !q ||
      i.title.toLowerCase().includes(q) ||
      i.sourceName.toLowerCase().includes(q),
  );
  const filtered = matched.filter((i) => {
    if (params.kind && params.kind !== "all" && i.kind !== params.kind) return false;
    if (params.unfinishedOnly && i.completed) return false;
    return true;
  });
  return {
    items: filtered,
    total: filtered.length,
    hasMore: false,
    counts: {
      all: matched.length,
      article: matched.filter((i) => i.kind === "article").length,
      podcast: matched.filter((i) => i.kind === "podcast").length,
      video: matched.filter((i) => i.kind === "video").length,
      book: matched.filter((i) => i.kind === "book").length,
      unfinished: matched.filter((i) => !i.completed).length,
    },
  };
};
sipApi.removeVisitHistory = async (itemKey: string) => {
  removedKeys.push(itemKey);
  const idx = db.findIndex((i) => i.itemKey === itemKey);
  if (idx >= 0) db.splice(idx, 1);
  return { ok: true, removed: true };
};
sipApi.clearVisitHistory = async () => {
  db.length = 0;
  return { ok: true, cleared: 4 };
};

resetHistorySelection();
resetHistoryFilters();
void loadVisitHistory(true);

mount(() => (
  <Window id="main" title="Reading History Harness" defaultSize={{ width: 760, height: 640 }}>
    <View class="flex-1 flex-row bg-background text-foreground">
      <ReadingHistoryPane width={360} />
      <View class="flex-1 p-4 gap-2">
        <Text testID="history-order-debug">{historyItems().map((i) => i.itemKey).join(",")}</Text>
        <Text testID="history-selected-debug">{selectedHistoryKey() ?? ""}</Text>
        <Text testID="history-removed-debug">{removedKeys.join(",")}</Text>
      </View>
    </View>
  </Window>
));
