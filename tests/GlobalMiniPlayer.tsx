/**
 * [INPUT]: 挂载真实的 GlobalMiniPlayer 与 AnswerSpeechButton，并提供离线播客、早报与朗读控制按钮。
 * [OUTPUT]: 支持测试播客时间戳原地起播、纯悬浮朗读、双向互斥、回调解绑续播及回答朗读卸载自停。
 * [POS]: GlobalMiniPlayer.test.tsx 的离线测试窗口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { mount, signal, Text, View } from "nsh";
import { setLocale } from "nsh/i18n";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import { sipSettings, unifiedSettings } from "../src/store/appStore";
import { startBriefingAudio } from "../src/store/briefingAudio";
import { playEpisodeInMiniPlayer } from "../src/store/globalAudio";
import { AnswerSpeechButton } from "../src/components/AnswerSpeechButton";
import { GlobalMiniPlayer } from "../src/components/GlobalMiniPlayer";
import { sipTts } from "../src/utils/ttsController";
import type { DailyBriefingPayload, EpisodeDetail, UnifiedSettings } from "../src/types";

setLocale("zh-CN");
sipApi.setEpisodeProgress = async () => ({ ok: true });
sipApi.recordLearningHeartbeat = async () => ({ ok: true });
sipApi.saveSettings = async (patch) => ({ ...unifiedSettings()!, ...patch });
sipApi.updateTtsNowPlaying = async () => ({ ok: true });
sipApi.lookupVocab = async (word) => ({
  word,
  ipa: "/kɑːm/",
  meaning: "adj. 平静的；v. 使镇静",
  tag: "",
  source: "dict",
});
sipApi.synthesizeBookTts = async ({ text }) => ({
  filePath: `/tmp/sip-mini-test-${encodeURIComponent(text.slice(0, 8))}.mp3`,
  seconds: 1.0,
});

unifiedSettings.set({
  sip: { ...sipSettings(), autoFetchSubtitles: false, autoTranslateSubtitles: false },
  subcast: { ttsEngine: "system" },
  providers: [],
} as unknown as UnifiedSettings);

const mockEpisode: EpisodeDetail = {
  episode: {
    id: "ep-mini-1",
    showId: "show-1",
    guid: "ep-mini-1",
    title: "哦",
    showTitle: "无人知晓",
    progress: 0,
    duration: 4500,
    hasTranscript: false,
    deep: false,
    audioUrl: "asset:/audio-test.mp3",
  },
  show: {
    id: "show-1",
    kind: "podcast",
    title: "无人知晓",
    feedUrl: "https://example.com/feed.xml",
    updatedAt: 0,
    unplayed: 1,
    newCount: 1,
  },
  chat: [],
  isFavorite: false,
};

sipApi.getEpisodeDetail = async (id) => {
  if (id !== mockEpisode.episode.id) throw new Error("not found");
  return mockEpisode;
};

const mockBriefing: DailyBriefingPayload = {
  date: "2026-12-23",
  weekday: "星期三",
  issueNumber: 1,
  headline: "早报测试",
  subhead: "测试互斥",
  scannedCount: 0,
  generatedByAi: false,
  profileSummary: "",
  deepReads: [],
  briefs: [],
};

const showAnswerBtn = signal(true);
const callbackLog = signal("none");

function startMockArticleRead() {
  sipTts.start({
    ownerId: "article:art-1",
    items: [
      { text: "第一句朗读内容。" },
      { text: "Modern software engineering rewards calm interfaces." },
      { text: "第三句朗读内容。" },
    ],
    index: 0,
    meta: {
      kind: "article",
      articleId: "art-1",
      articleVersion: "original",
      title: "跨页悬浮朗读示例",
      subtitle: "细品测试源",
    },
    callbacks: {
      onSegment: (_, idx) => callbackLog.set(`seg:${idx}`),
    },
  });
}

mount(() => (
  <Window id="main" title="Sip Mini Test" defaultSize={{ width: 960, height: 640 }}>
    <View class="flex-1 p-4 gap-3 bg-background">
      <View
        testID="trigger-play-708"
        role="button"
        onPress={() => void playEpisodeInMiniPlayer("ep-mini-1", { startSec: 18 })}
        class="px-3 py-2 rounded bg-secondary"
      >
        <Text>播放 00:18</Text>
      </View>
      <View
        testID="trigger-play-1024"
        role="button"
        onPress={() => void playEpisodeInMiniPlayer("ep-mini-1", { startSec: 41 })}
        class="px-3 py-2 rounded bg-secondary"
      >
        <Text>跳转 00:41</Text>
      </View>
      <View
        testID="trigger-briefing"
        role="button"
        onPress={() => startBriefingAudio(mockBriefing)}
        class="px-3 py-2 rounded bg-secondary"
      >
        <Text>播早报</Text>
      </View>
      <View
        testID="trigger-article-read"
        role="button"
        onPress={startMockArticleRead}
        class="px-3 py-2 rounded bg-secondary"
      >
        <Text>朗读文章</Text>
      </View>
      <View
        testID="trigger-detach-read"
        role="button"
        onPress={() => sipTts.detachCallbacks("article:art-1")}
        class="px-3 py-2 rounded bg-secondary"
      >
        <Text>解绑回调</Text>
      </View>
      <View
        testID="toggle-answer-btn"
        role="button"
        onPress={() => showAnswerBtn.update((v) => !v)}
        class="px-3 py-2 rounded bg-secondary"
      >
        <Text>切换回答按钮</Text>
      </View>
      <If when={showAnswerBtn()}>
        <AnswerSpeechButton ownerId={() => "art-chat:1:0"} content={() => "这是 AI 回答的朗读内容。"} />
      </If>
      <Text testID="tts-state-debug">{`state:${sipTts.state()}|owner:${sipTts.ownerId() ?? "none"}|cb:${callbackLog()}`}</Text>
      <GlobalMiniPlayer walking={() => false} />
    </View>
  </Window>
));
