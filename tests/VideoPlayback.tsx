/**
 * [INPUT]: 预载 firstTouch 与 briefingVideo，注入合成频道与单集数据，挂载真实 MediaWorkspace 与 SocialVideoPlayer。
 * [OUTPUT]: 供 VideoPlayback.test.tsx 验证切频道/切集/空节目清理、单视频互斥以及不向 GlobalMiniPlayer 交接视频。
 * [POS]: 隔离外部网络，验证无悬浮条视频生命周期与 videoPlayback 协调器集成。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "./voiceFixture";
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import {
  activeChannel,
  activeEpisodeDetail,
  openEpisode,
  selectChannel,
  sipSettings,
} from "../src/store/appStore";
import { globalEpisode } from "../src/store/globalAudio";
import { getActiveVideoId } from "../src/store/videoPlayback";
import { MediaWorkspace } from "../src/components/MediaWorkspace";
import { SocialVideoPlayer } from "../src/components/SocialVideoPlayer";
import type { EpisodeDetail, MediaEpisode, UnifiedSettings } from "../src/types";

const ep1: MediaEpisode = {
  id: "ep-1",
  showId: "show-a",
  guid: "ep-1",
  title: "Video One",
  showTitle: "Show A",
  videoId: "vid-1",
  duration: 60,
  progress: 0,
  hasTranscript: false,
  deep: false,
};

const ep2: MediaEpisode = {
  id: "ep-2",
  showId: "show-a",
  guid: "ep-2",
  title: "Video Two",
  showTitle: "Show A",
  videoId: "vid-2",
  duration: 90,
  progress: 0,
  hasTranscript: false,
  deep: false,
};

const detailMap: Record<string, EpisodeDetail> = {
  "ep-1": {
    episode: ep1,
    show: { id: "show-a", title: "Show A", url: "", episodeCount: 2, isSubscribed: true },
    transcript: null,
    zh: null,
    zhEngine: null,
    guide: null,
    deepArticle: null,
    chat: [],
    isFavorite: false,
  } as unknown as EpisodeDetail,
  "ep-2": {
    episode: ep2,
    show: { id: "show-a", title: "Show A", url: "", episodeCount: 2, isSubscribed: true },
    transcript: null,
    zh: null,
    zhEngine: null,
    guide: null,
    deepArticle: null,
    chat: [],
    isFavorite: false,
  } as unknown as EpisodeDetail,
};

const settings = {
  sip: {
    ...sipSettings(),
    autoFetchSubtitles: false,
    autoTranslateSubtitles: false,
    autoTranslateTitles: false,
  },
  subcast: { ttsEngine: "system", asrModel: "qwen3-asr", asrEngine: "local" },
  providers: [],
  localModels: [],
  asrPresets: [],
} as unknown as UnifiedSettings;

sipApi.bootstrap = async () => ({
  qiaomuSources: [],
  personalFeeds: [],
  shows: [
    { id: "show-a", title: "Show A", url: "", episodeCount: 2, isSubscribed: true },
    { id: "show-empty", title: "Empty Show", url: "", episodeCount: 0, isSubscribed: true },
  ],
  settings,
}) as unknown as ReturnType<typeof sipApi.bootstrap> extends Promise<infer R> ? R : never;
sipApi.getSettings = async () => settings;
sipApi.listShows = async () => ({
  shows: [
    { id: "show-a", title: "Show A", url: "", episodeCount: 2, isSubscribed: true },
    { id: "show-empty", title: "Empty Show", url: "", episodeCount: 0, isSubscribed: true },
  ],
}) as unknown as Awaited<ReturnType<typeof sipApi.listShows>>;
sipApi.listEpisodes = async (showId?: string) => ({
  episodes: showId === "show-empty" ? [] : [ep1, ep2],
  hasMore: false,
});
sipApi.getEpisodeDetail = async (id: string) => detailMap[id] ?? detailMap["ep-1"];
sipApi.setEpisodeProgress = async () => ({ ok: true });
sipApi.recordLearningHeartbeat = async () => ({ ok: true });
sipApi.resolveVideoStream = async () => new Promise(() => {});
sipApi.tasks = async () => ({ tasks: [] });
sipApi.listHighlights = async () => ({ highlights: [] });
sipApi.detectAgents = async () => ({ agents: [] });

const activeTick = signal(0);
function pollState() {
  activeTick.update((n) => n + 1);
}

function VideoPlaybackHarness() {
  return (
    <Window id="main" title="Video Playback Test" defaultSize={{ width: 1280, height: 820 }}>
      <View class="flex-1 flex-col bg-background">
        <View class="flex-row flex-wrap gap-2 p-2 border-b border-border">
          <View
            testID="nav-social"
            role="button"
            onPress={() => {
              void selectChannel({ mode: "social", label: "动态" }).then(pollState);
            }}
          >
            <Text>去动态</Text>
          </View>
          <View
            testID="nav-show-a"
            role="button"
            onPress={() => {
              void selectChannel({ mode: "media", showId: "show-a", label: "Show A" }).then(pollState);
            }}
          >
            <Text>去节目A</Text>
          </View>
          <View
            testID="nav-all-media"
            role="button"
            onPress={() => {
              void selectChannel({ mode: "media", label: "全部音视频" }).then(pollState);
            }}
          >
            <Text>去全部音视频</Text>
          </View>
          <View
            testID="nav-empty-show"
            role="button"
            onPress={() => {
              void selectChannel({ mode: "media", showId: "show-empty", label: "Empty Show" }).then(pollState);
            }}
          >
            <Text>去空节目</Text>
          </View>
          <View
            testID="nav-discover"
            role="button"
            onPress={() => {
              void selectChannel({ mode: "discover", label: "探索发现" }).then(pollState);
            }}
          >
            <Text>去发现</Text>
          </View>
          <View
            testID="open-ep-2"
            role="button"
            onPress={() => {
              void openEpisode("ep-2").then(pollState);
            }}
          >
            <Text>切到视频二</Text>
          </View>
          <View testID="refresh-state" role="button" onPress={pollState}>
            <Text>刷新状态</Text>
          </View>
          <Text>{`ACTIVE_VIDEO:${(void activeTick(), getActiveVideoId() ?? "none")}`}</Text>
          <Text>{`ACTIVE_EP:${activeEpisodeDetail()?.episode.id ?? "none"}`}</Text>
          <Text>{`GLOBAL_AUDIO:${globalEpisode()?.id ?? "none"}`}</Text>
          <Text>{`CH_MODE:${activeChannel().mode}`}</Text>
        </View>

        <If when={activeChannel().mode === "social"}>
          <View class="flex-1 flex-row gap-4 p-4">
            <View testID="social-card-1" class="flex-1">
              <SocialVideoPlayer
                video={{ url: "https://example.com/v1.mp4", poster: null }}
                originUrl="https://example.com/post/1"
                title="Video 1"
              />
            </View>
            <View testID="social-card-2" class="flex-1">
              <SocialVideoPlayer
                video={{ url: "https://example.com/v2.mp4", poster: null }}
                originUrl="https://example.com/post/2"
                title="Video 2"
              />
            </View>
          </View>
        </If>

        <If when={activeChannel().mode === "media"}>
          <View class="flex-1">
            <MediaWorkspace />
          </View>
        </If>
      </View>
    </Window>
  );
}

activeChannel.set({ mode: "social", label: "动态" });
mount(() => <VideoPlaybackHarness />);
