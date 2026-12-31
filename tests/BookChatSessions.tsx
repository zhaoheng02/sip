/**
 * [INPUT]: voiceFixture 模拟听写。按窗口语言加载词典。BookReaderInspector 展示多轮历史会话与新对话切换。
 * [OUTPUT]: 提供合成电子书、4 轮长对话历史、当前页 24000 字上下文、真实 tab 状态及可记录删除编号的 sipApi mock。
 * [POS]: 供 BookChatSessions.test.tsx 在真实 macOS AppKit 下复现并回归验证会话切换、删除和消息渲染。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "./voiceFixture";
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { locale, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import { BookReaderInspector, type BookAiContextState } from "../src/components/BookReaderInspector";
import type { BookChatSession, BookItem } from "../src/types";
import { applySipUiLanguage } from "../src/utils/i18n";

applySipUiLanguage(locale());

const SAMPLE_BOOK: BookItem = {
  id: "naval-book",
  filePath: "/tmp/naval.epub",
  fileName: "naval.epub",
  format: "epub",
  fileSize: 4096,
  fileHash: "naval-hash",
  title: "The Almanack of Naval Ravikant",
  author: "Eric Jorgenson",
  language: "en",
  coverPath: null,
  status: "reading",
  progressFraction: 0.25,
  lastCfi: "",
  lastPage: 42,
  totalPages: 240,
  currentChapter: "Building Wealth",
  readingSeconds: 1800,
  isStarter: false,
  linkedOnly: false,
  sourceTag: "local",
  addedAt: 0,
  lastReadAt: 0,
  highlightCount: 3,
  tags: "",
};

function makeLongAnswer(round: number) {
  return [
    `### 第 ${round} 轮要点分析`,
    "",
    `纳瓦尔在这一段强调：**财富创造**是一门可以学习的技能，而不是靠运气或单纯出卖时间。`,
    "",
    ...Array.from(
      { length: 6 },
      (_, i) =>
        `${i + 1}. 核心观察 ${round}.${i + 1}：当你把独特知识、责任承担和杠杆结合起来时，个人产出的边际成本会显著下降，并且能在长期形成复利效应。`
    ),
    "",
    "> 真正的杠杆包括资本、人力以及零边际复制成本的代码与媒体。",
  ].join("\n");
}

const INITIAL_SESSIONS: BookChatSession[] = [
  {
    id: "bchat:naval:1",
    bookId: SAMPLE_BOOK.id,
    title: "the uniqueness of naval",
    updatedAt: 2000,
    turns: [
      {
        role: "user",
        content:
          "Please explain the uniqueness of Naval's framework for building wealth in this chapter, and compare how specific knowledge, accountability, and permissionless leverage interact when someone is starting from zero with limited capital and no prior audience or brand recognition in their industry.",
        createdAt: 1001,
      },
      { role: "assistant", content: makeLongAnswer(1), createdAt: 1002, model: "mock-ai" },
      { role: "user", content: "为什么代码和媒体比资本更适合普通人起步？", createdAt: 1003 },
      { role: "assistant", content: makeLongAnswer(2), createdAt: 1004, model: "mock-ai" },
      { role: "user", content: "如何判断自己是否找到了真正适合的独特知识？", createdAt: 1005 },
      { role: "assistant", content: makeLongAnswer(3), createdAt: 1006, model: "mock-ai" },
      { role: "user", content: "给我三个本周就能开始的最小行动步骤。", createdAt: 1007 },
      { role: "assistant", content: makeLongAnswer(4), createdAt: 1008, model: "mock-ai" },
    ],
  },
];

const tab = signal<"ai" | "toc" | "notes" | "cards">("ai");
const chats = signal<BookChatSession[]>(INITIAL_SESSIONS);
const deletedIds = signal<string[]>([]);
const aiContext = signal<BookAiContextState | null>({
  kind: "page",
  label: "当前页",
  sourceChars: 24000,
  page: 42,
  text: "BUILDING WEALTH Making money is not a thing you do—it's a skill you learn. UNDERSTAND HOW WEALTH IS CREATED I like to think that if I lost all my money and you dropped me on a random street in any English-speaking country, within five or ten years I'd be wealthy again.",
});

sipApi.listHighlights = async () => ({ highlights: [] });
sipApi.saveBookDraft = async () => ({ ok: true });
sipApi.deleteBookChat = async (id: string) => {
  deletedIds.update((prev) => [...prev, id]);
  return { ok: true };
};

mount(() => (
  <Window id="main" title="电子书伴读会话切换" defaultSize={{ width: 520, height: 820 }}>
    <View class="flex-1 bg-background text-foreground flex-col">
      <View class="flex-1 flex-row min-h-0">
        <BookReaderInspector
          book={() => SAMPLE_BOOK}
          tab={tab}
          onTabChange={(next) => tab.set(next)}
          width={() => 480}
          toc={() => []}
          bookmarks={() => []}
          chats={chats}
          initialDraft={() => ""}
          currentCfi={() => ""}
          currentPage={() => 42}
          currentFraction={() => 0.25}
          currentChapter={() => "Building Wealth"}
          aiContext={aiContext}
          onDetachAiContext={() => aiContext.set(null)}
          searchHits={() => []}
          searchBusy={() => false}
          onRunSearch={() => {}}
          onJumpTo={() => {}}
          onBookmarksChanged={() => {}}
          onChatsChanged={(sessions) => chats.set(sessions)}
          onRequestVideoChapter={async () => ""}
          onRequestChapterText={async () => ""}
        />
      </View>
      <Text testID="diag-state" class="text-[10px] text-muted-foreground px-2">
        {`TAB:${tab()} CHATS:${chats().length} DELETED:${deletedIds().join(",")}`}
      </Text>
    </View>
  </Window>
));
