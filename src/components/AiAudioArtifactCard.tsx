/**
 * [INPUT]: `AiAudioArtifactData` (single track or multi-version tracks like Suno V6 outputs), `AudioPlayer` from `nsh`, `pauseGlobalEpisode`, `sipTts`, `downloadMediaAsset`, `sipApi.revealPath`.
 * [OUTPUT]: `AiAudioArtifactCard` inline audio/music player with version tabs, seekable progress bar, playback rate selector, collapsible lyrics, global audio mutual exclusion, 5-state download button, and Finder reveal.
 * [POS]: Shared AI Artifact audio card mounted by `AiArtifactCard` inside Learning Assistant and companion chat bubbles.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { AudioPlayer, cleanup, effect, Image, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { notify, notifyFileSaved } from "../store/appStore";
import { pauseGlobalEpisode } from "../store/globalAudio";
import type { AiAudioArtifactData, AiAudioTrack } from "../utils/audioArtifacts";
import { desktopFiles, localFilePath, toFileUrl } from "../utils/desktopFiles";
import { safeDisposeAudioPlayer } from "../utils/safeAudioDispose";
import { formatDuration } from "../utils/format";
import { SIP_ACCENT } from "../utils/tokens";
import { onBeforeTtsStart, sipTts } from "../utils/ttsController";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  FolderOpen,
  Ico,
  Music,
  Pause,
  Play,
} from "./Icons";
import { clampAudioPlayerRate, normalizeRate, RateMenu } from "./PlaybackControls";
import { SipSpinner } from "./SipArt";
import { SipTooltip } from "./SipTooltip";

let activeAudioCardStop: (() => void) | null = null;

function claimActiveAudioCard(stopFn: () => void) {
  if (activeAudioCardStop && activeAudioCardStop !== stopFn) {
    activeAudioCardStop();
  }
  activeAudioCardStop = stopFn;
}

function releaseActiveAudioCard(stopFn: () => void) {
  if (activeAudioCardStop === stopFn) {
    activeAudioCardStop = null;
  }
}

export interface AiAudioArtifactCardProps {
  audio: () => AiAudioArtifactData;
}

export function AiAudioArtifactCard(props: AiAudioArtifactCardProps) {
  const activeIndex = signal(0);
  const playing = signal(false);
  const buffering = signal(false);
  const currentTime = signal(0);
  const initialFirst = props.audio().tracks?.[0];
  const duration = signal(
    initialFirst?.durationSec && initialFirst.durationSec > 0 ? initialFirst.durationSec : 0
  );
  const rate = signal<number>(1);
  const barWidth = signal(260);
  const lyricsOpen = signal(false);
  const dlState = signal<"idle" | "loading" | "done">("idle");
  const savedLocalPath = signal<string>("");

  let player: AudioPlayer | null = null;
  let loadedTrackSrc = "";
  let prevAudioId = props.audio().id;

  const tracks = () => props.audio().tracks ?? [];
  const activeTrack = (): AiAudioTrack | null => {
    const list = tracks();
    if (list.length === 0) return null;
    const idx = Math.max(0, Math.min(list.length - 1, activeIndex()));
    return list[idx] ?? list[0] ?? null;
  };

  const playableSrc = (track: AiAudioTrack | null): string => {
    if (!track) return "";
    if (track.localPath?.trim()) return toFileUrl(track.localPath.trim());
    return track.audioUrl?.trim() || track.remoteUrl?.trim() || "";
  };

  const revealablePath = (): string => {
    const saved = savedLocalPath().trim();
    if (saved) return saved;
    const t = activeTrack();
    if (!t) return "";
    if (t.localPath?.trim()) return t.localPath.trim();
    if (/^file:\/\//i.test(t.audioUrl)) return localFilePath(t.audioUrl);
    return "";
  };

  function disposePlayer() {
    if (player) {
      const old = player;
      player = null;
      safeDisposeAudioPlayer(old);
    }
    loadedTrackSrc = "";
  }

  const stopPlayback = () => {
    playing.set(false);
    buffering.set(false);
    if (player) {
      try {
        player.pause();
      } catch {
        // ignore
      }
    }
    releaseActiveAudioCard(stopPlayback);
  };

  const offTts = onBeforeTtsStart(() => {
    if (playing()) stopPlayback();
  });

  function ensurePlayer(track: AiAudioTrack): AudioPlayer | null {
    const src = playableSrc(track);
    if (!src) return null;
    if (player && loadedTrackSrc === src) return player;
    disposePlayer();
    const owner = new AudioPlayer(src, { rate: clampAudioPlayerRate(rate()), volume: 1 });
    player = owner;
    loadedTrackSrc = src;
    duration.set(track.durationSec && track.durationSec > 0 ? track.durationSec : 0);
    currentTime.set(0);

    owner.on("load", (ev) => {
      if (owner !== player) return;
      if (Number.isFinite(ev.duration) && ev.duration > 0) {
        duration.set(ev.duration);
      }
    });
    owner.on("buffer", (ev) => {
      if (owner !== player) return;
      if (!playing()) {
        buffering.set(false);
        return;
      }
      buffering.set(Boolean(ev.buffering));
    });
    owner.on("progress", (ev) => {
      if (owner !== player) return;
      currentTime.set(Math.max(0, ev.currentTime));
      if (Number.isFinite(ev.duration) && ev.duration > 0) {
        duration.set(ev.duration);
      }
    });
    owner.on("end", () => {
      if (owner !== player) return;
      playing.set(false);
      buffering.set(false);
      currentTime.set(0);
      releaseActiveAudioCard(stopPlayback);
    });
    owner.on("error", (ev) => {
      if (owner !== player) return;
      playing.set(false);
      buffering.set(false);
      releaseActiveAudioCard(stopPlayback);
      notify(`音频播放失败：${String((ev as { message?: string })?.message || "请重试或下载后播放")}`, "error");
    });
    return owner;
  }

  function togglePlay() {
    const track = activeTrack();
    if (!track) return;
    if (playing()) {
      stopPlayback();
      return;
    }
    claimActiveAudioCard(stopPlayback);
    pauseGlobalEpisode();
    sipTts.stop();
    const owner = ensurePlayer(track);
    if (!owner) {
      notify("没有可用的音频地址", "error");
      return;
    }
    playing.set(true);
    buffering.set(true);
    try {
      owner.play();
    } catch {
      playing.set(false);
      buffering.set(false);
      notify("音频播放启动失败", "error");
    }
  }

  function switchTrack(nextIdx: number) {
    if (nextIdx === activeIndex()) return;
    const wasPlaying = playing();
    stopPlayback();
    disposePlayer();
    activeIndex.set(nextIdx);
    dlState.set("idle");
    savedLocalPath.set("");
    const nextTrack = tracks()[nextIdx];
    duration.set(nextTrack?.durationSec && nextTrack.durationSec > 0 ? nextTrack.durationSec : 0);
    currentTime.set(0);
    if (wasPlaying && nextTrack) {
      togglePlay();
    }
  }

  function setPlaybackRate(next: number) {
    const normalized = normalizeRate(next);
    rate.set(normalized);
    if (player) {
      try {
        player.rate = clampAudioPlayerRate(normalized);
      } catch {
        // ignore
      }
    }
  }

  function seekAtFraction(fraction: number) {
    const dur = duration();
    if (!Number.isFinite(dur) || dur <= 0) return;
    const target = Math.max(0, Math.min(dur, dur * fraction));
    currentTime.set(target);
    if (player) {
      try {
        player.seek(target);
      } catch {
        // ignore
      }
    }
  }

  async function handleDownload() {
    const track = activeTrack();
    if (!track || dlState() === "loading") return;
    const targetUrl = playableSrc(track);
    if (!targetUrl) return;
    dlState.set("loading");
    try {
      const res = await sipApi.downloadMediaAsset({
        url: targetUrl,
        kind: "audio",
        title: track.title || props.audio().title,
      });
      if (res.path) {
        savedLocalPath.set(res.path);
        dlState.set("done");
        notifyFileSaved(`已保存音频：${res.fileName || track.title}`, res.path);
        setTimeout(() => {
          if (dlState() === "done") dlState.set("idle");
        }, 2500);
        return;
      }
      if (res.started) {
        dlState.set("done");
        notify("已加入下载任务");
        setTimeout(() => {
          if (dlState() === "done") dlState.set("idle");
        }, 2000);
        return;
      }
      dlState.set("idle");
    } catch (err) {
      dlState.set("idle");
      notify(`下载音频失败：${String(err).replace(/^Error:\s*/, "")}`, "error");
    }
  }

  async function handleReveal() {
    const p = revealablePath();
    if (!p) return;
    try {
      await sipApi.revealPath(p);
    } catch (err) {
      notify(`打开目录失败：${String(err).replace(/^Error:\s*/, "")}`, "error");
    }
  }

  effect(() => {
    const id = props.audio().id;
    if (id === prevAudioId) return;
    prevAudioId = id;
    activeIndex.set(0);
    stopPlayback();
    disposePlayer();
    const first = props.audio().tracks?.[0];
    duration.set(first?.durationSec && first.durationSec > 0 ? first.durationSec : 0);
    currentTime.set(0);
    dlState.set("idle");
    savedLocalPath.set("");
  });

  cleanup(() => {
    offTts();
    stopPlayback();
    disposePlayer();
  });

  const progressRatio = () => {
    const d = duration();
    if (!Number.isFinite(d) || d <= 0) return 0;
    return Math.max(0, Math.min(1, currentTime() / d));
  };

  return (
    <View testID="ai-audio-card" class="rounded-xl border border-border/80 bg-card overflow-hidden my-1">
      {/* Header */}
      <View class="flex-row items-center justify-between gap-2 px-3 py-2 border-b border-border/50 bg-secondary/25">
        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
          <Ico icon={Music} size={13} class={SIP_ACCENT.icon} />
          <Text class="text-[12px] font-semibold text-foreground line-clamp-1">
            {activeTrack()?.title || props.audio().title || "生成音频"}
          </Text>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <If when={Boolean(props.audio().provider)}>
            <View class="px-1.5 py-0.5 rounded bg-secondary/70">
              <Text class="text-[10px] text-muted-foreground">{props.audio().provider}</Text>
            </View>
          </If>
          <If when={Boolean(activeTrack()?.ext)}>
            <View class="px-1.5 py-0.5 rounded bg-secondary/70">
              <Text class="text-[10px] font-medium text-foreground">
                {(activeTrack()?.ext || "").toUpperCase()}
              </Text>
            </View>
          </If>
        </View>
      </View>

      {/* Multi-version switcher (e.g. Suno V6 outputs 2 tracks) */}
      <If when={tracks().length > 1}>
        <View class="flex-row flex-wrap items-center gap-1 px-3 pt-2.5">
          {tracks().map((_t, idx) => (
            <View
              role="button"
              testID={`ai-audio-version-${idx}`}
              style={{ cursor: "pointer" }}
              onPress={() => switchTrack(idx)}
              class={
                idx === activeIndex()
                  ? "px-2.5 py-1 rounded-md bg-primary/12 border border-primary/35 active:opacity-75"
                  : "px-2.5 py-1 rounded-md bg-secondary/60 border border-transparent hover:bg-accent active:opacity-75"
              }
            >
              <Text
                class={
                  idx === activeIndex()
                    ? "text-[11px] font-medium text-sip-accent"
                    : "text-[11px] text-muted-foreground"
                }
              >
                {`版本 ${idx + 1}`}
              </Text>
            </View>
          ))}
        </View>
      </If>

      {/* Player body */}
      <View class="flex-row items-center gap-2.5 px-3 py-3">
        <If when={Boolean(activeTrack()?.coverUrl)}>
          <View class="w-10 h-10 rounded-lg overflow-hidden border border-border/60 bg-muted shrink-0">
            <Image src={activeTrack()?.coverUrl || ""} class="w-10 h-10 object-cover" />
          </View>
        </If>

        <View
          role="button"
          testID="ai-audio-play-btn"
          accessibilityLabel={playing() ? "暂停" : "播放"}
          style={{ cursor: "pointer", width: 34, height: 34, flexShrink: 0 }}
          onPress={togglePlay}
          class="rounded-full bg-primary items-center justify-center hover:opacity-90 active:opacity-75"
        >
          <If
            when={buffering()}
            else={
              <Ico
                icon={playing() ? Pause : Play}
                size={15}
                class="text-primary-foreground"
              />
            }
          >
            <SipSpinner size={14} color="#FFFFFF" />
          </If>
        </View>

        <View class="flex-1 min-w-0 gap-1">
          <View
            testID="ai-audio-progress"
            role="button"
            style={{ cursor: "pointer", height: 14 }}
            onLayout={(e) => {
              if (e.bounds.size.width > 40) barWidth.set(e.bounds.size.width);
            }}
            onPress={(e) => {
              const x = (e as { localPosition?: { x: number } }).localPosition?.x;
              if (typeof x === "number" && barWidth() > 0) {
                seekAtFraction(x / barWidth());
              }
            }}
            class="justify-center"
          >
            <View class="w-full h-1.5 rounded-full bg-muted overflow-hidden">
              <View
                class="h-full rounded-full bg-sip-dot"
                style={{ width: `${Math.round(progressRatio() * 1000) / 10}%` }}
              />
            </View>
          </View>
          <View class="flex-row items-center justify-between">
            <Text class="text-[10.5px] tabular-nums text-muted-foreground">
              {formatDuration(currentTime())}
            </Text>
            <Text class="text-[10.5px] tabular-nums text-muted-foreground">
              {duration() > 0 ? formatDuration(duration()) : "--:--"}
            </Text>
          </View>
        </View>
      </View>

      {/* Footer actions */}
      <View class="flex-row items-center justify-between gap-2 px-2.5 py-2 border-t border-border/50 bg-card">
        <View class="flex-row items-center gap-1">
          <RateMenu
            testID="ai-audio-rate-btn"
            above
            align="start"
            rate={rate}
            change={setPlaybackRate}
            capHint={() => (rate() > 2 ? "当前音频内核最高 2.0×" : null)}
          />
          <If when={Boolean(activeTrack()?.lyrics)}>
            <View
              role="button"
              testID="ai-audio-lyrics-toggle"
              style={{ cursor: "pointer" }}
              onPress={() => lyricsOpen.set(!lyricsOpen())}
              class="flex-row items-center gap-0.5 px-2 py-1 rounded-md bg-secondary/60 hover:bg-accent active:opacity-75"
            >
              <Text class="text-[10.5px] text-muted-foreground">
                {lyricsOpen() ? "收起歌词" : "查看歌词"}
              </Text>
              <Ico
                icon={lyricsOpen() ? ChevronUp : ChevronDown}
                size={11}
                class="text-muted-foreground"
              />
            </View>
          </If>
        </View>

        <View class="flex-row items-center gap-1 shrink-0">
          <View
            role="button"
            testID="ai-audio-download-btn"
            accessibilityLabel="下载音频"
            style={{ cursor: dlState() === "loading" ? "default" : "pointer" }}
            onPress={() => void handleDownload()}
            class="flex-row items-center gap-1 px-2 py-1 rounded-md bg-secondary/60 hover:bg-accent active:opacity-75"
          >
            <SipTooltip label="下载音频到下载文件夹" />
            <If
              when={dlState() === "loading"}
              else={
                <Ico
                  icon={dlState() === "done" ? Check : Download}
                  size={12}
                  class={dlState() === "done" ? "text-emerald-600 dark:text-emerald-400" : "text-foreground"}
                />
              }
            >
              <SipSpinner size={11} />
            </If>
            <Text class="text-[11px] font-medium text-foreground">
              {dlState() === "loading" ? "下载中…" : dlState() === "done" ? "已保存" : "下载"}
            </Text>
          </View>
          <If when={Boolean(revealablePath())}>
            <View
              role="button"
              testID="ai-audio-reveal-btn"
              accessibilityLabel={`${desktopFiles.reveal}音频`}
              style={{ cursor: "pointer" }}
              onPress={() => void handleReveal()}
              class="w-7 h-7 items-center justify-center rounded-md hover:bg-accent active:opacity-75"
            >
              <SipTooltip label={desktopFiles.reveal} />
              <Ico icon={FolderOpen} size={13} class="text-muted-foreground" />
            </View>
          </If>
        </View>
      </View>

      <If when={lyricsOpen() && Boolean(activeTrack()?.lyrics)}>
        <View selectable class="px-3 py-2.5 border-t border-border/50 bg-secondary/20">
          <Text class="text-[11.5px] leading-[19px] text-foreground/85">
            {activeTrack()?.lyrics || ""}
          </Text>
        </View>
      </If>
    </View>
  );
}
