/**
 * [INPUT]: 依赖 store/study 的 alignBarOpen/effectiveOffset/formatOffset/nudgeTimeMap/playhead、sipApi.study、appStore 的 applyEpisodeStudyDetail/notify/selectedEpisodeId。
 * [OUTPUT]: 导出 MediaAlignBar 轻量非阻塞校准条（边播边点分段对齐 + ±0.5s/±1s 微调 + 重置 + 自动校准）。
 * [POS]: 挂载在 MediaTranscriptBody 顶部，无左竖线装饰、无 Sparkles 图标，完整五态点击反馈。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { applyEpisodeStudyDetail, notify, selectedEpisodeId } from "../store/appStore";
import {
  alignBarOpen,
  effectiveOffset,
  formatOffset,
  nudgeTimeMap,
  playhead,
} from "../store/study";
import type { EpisodeDetail } from "../types";
import { SIP_ACCENT } from "../utils/tokens";
import { Ico, SlidersHorizontal } from "./Icons";
import { SipButton } from "./SipButton";

const METHOD_LABEL: Record<string, string> = {
  vad: "声学匹配",
  fingerprint: "声纹匹配",
  probe: "识别对齐",
  manual: "手动校准",
};

export function MediaAlignBar(props: { detail: () => EpisodeDetail }) {
  const busy = signal<"" | "nudge" | "reset" | "align">("");
  const inlineStatus = signal<{ text: string; bad?: boolean } | null>(null);
  const id = () => props.detail().episode.id;
  const rev = () => props.detail().study?.revision;
  const duration = () => {
    const epDur = props.detail().episode.duration ?? 0;
    const segs = props.detail().transcript?.segments ?? [];
    const lastEnd = segs.length ? segs[segs.length - 1].end : 0;
    return Math.max(epDur, lastEnd, 60);
  };
  const offsetText = computed(() => formatOffset(effectiveOffset(props.detail().study)));
  const methodLabel = computed(() => {
    const m = props.detail().study?.map?.method ?? "";
    if (m && METHOD_LABEL[m]) return METHOD_LABEL[m];
    if (props.detail().study?.offset) return "手动校准";
    return "";
  });
  const isBusy = () => busy() !== "";

  async function nudge(delta: number) {
    if (isBusy()) return;
    const curId = id();
    const nextMap = nudgeTimeMap(props.detail().study, delta, duration());
    busy.set("nudge");
    inlineStatus.set(null);
    try {
      const updated = await sipApi.study<EpisodeDetail>(curId, "save_map", {
        revision: rev(),
        map: nextMap,
      });
      if (selectedEpisodeId() !== curId) return;
      applyEpisodeStudyDetail(updated);
      const nextOff = formatOffset(effectiveOffset(updated.study));
      inlineStatus.set({ text: `当前偏移 ${nextOff}` });
    } catch (e) {
      inlineStatus.set({ text: String(e).replace(/^Error:\s*/, ""), bad: true });
    } finally {
      busy.set("");
    }
  }

  async function resetAlign() {
    if (isBusy()) return;
    const curId = id();
    busy.set("reset");
    inlineStatus.set(null);
    try {
      const updated = await sipApi.study<EpisodeDetail>(curId, "reset", {
        revision: rev(),
      });
      if (selectedEpisodeId() !== curId) return;
      applyEpisodeStudyDetail(updated);
      inlineStatus.set({ text: "已还原字幕时间" });
      notify("已还原字幕时间");
    } catch (e) {
      inlineStatus.set({ text: String(e).replace(/^Error:\s*/, ""), bad: true });
    } finally {
      busy.set("");
    }
  }

  async function autoAlign() {
    if (isBusy()) return;
    const curId = id();
    busy.set("align");
    inlineStatus.set({ text: "正在分析音轨节奏…" });
    try {
      const updated = await sipApi.study<EpisodeDetail>(curId, "align", {
        revision: rev(),
        at: playhead(),
      });
      if (selectedEpisodeId() !== curId) return;
      applyEpisodeStudyDetail(updated);
      const off = effectiveOffset(updated.study);
      const m = updated.study?.map?.method;
      const badge = m && METHOD_LABEL[m] ? `（${METHOD_LABEL[m]}）` : "";
      const msg = Math.abs(off) < 0.05
        ? `已核对，字幕与声音同步${badge}`
        : `已自动对齐 ${formatOffset(off)}${badge}`;
      inlineStatus.set({ text: msg });
      notify(msg);
    } catch (e) {
      inlineStatus.set({ text: String(e).replace(/^Error:\s*/, ""), bad: true });
    } finally {
      busy.set("");
    }
  }

  return (
    <View
      testID="media-align-bar"
      class="mx-2.5 mt-2 mb-1 rounded-xl border border-border bg-secondary px-3 py-2.5 gap-2"
      style={{ flexShrink: 0 }}
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5 flex-wrap min-w-0 flex-1">
          <Ico icon={SlidersHorizontal} size={13} class={SIP_ACCENT.icon} />
          <Text class="text-[12px] font-semibold text-foreground">校准字幕时间</Text>
          <View class="rounded-md bg-card border border-border px-1.5 py-0.5">
            <Text
              class="text-[11px] font-mono text-foreground"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {offsetText()}
            </Text>
          </View>
          <If when={Boolean(methodLabel())}>
            <View class="rounded-md bg-sip-dot/[0.12] px-1.5 py-0.5">
              <Text class="text-[10.5px] font-medium text-sip-accent">
                {methodLabel()}
              </Text>
            </View>
          </If>
        </View>
        <SipButton
          size="xs"
          variant="primary"
          testID="align-bar-done"
          label="完成"
          disabled={isBusy}
          onPress={() => alignBarOpen.set(false)}
        />
      </View>

      <Text class="text-[11.5px] text-muted-foreground leading-[17px]">
        边播边点下方正听到的句子，立刻从该句起分段对齐
      </Text>

      <View class="flex-row items-center flex-wrap gap-1.5">
        <SipButton size="xs" variant="secondary" label="-1s" disabled={isBusy} onPress={() => void nudge(-1)} />
        <SipButton size="xs" variant="secondary" label="-0.5s" disabled={isBusy} onPress={() => void nudge(-0.5)} />
        <SipButton size="xs" variant="secondary" label="+0.5s" disabled={isBusy} onPress={() => void nudge(0.5)} />
        <SipButton size="xs" variant="secondary" label="+1s" disabled={isBusy} onPress={() => void nudge(1)} />
        <SipButton
          size="xs"
          variant="ghost"
          label="重置"
          disabled={isBusy}
          loading={() => busy() === "reset"}
          loadingLabel="重置中…"
          onPress={() => void resetAlign()}
        />
        <SipButton
          size="xs"
          variant="secondary"
          testID="align-bar-auto"
          label="自动校准"
          disabled={isBusy}
          loading={() => busy() === "align"}
          loadingLabel="校准中…"
          onPress={() => void autoAlign()}
        />
      </View>

      <If when={Boolean(inlineStatus())}>
        <Text
          class={
            inlineStatus()!.bad
              ? "text-[11px] text-[#B33D24]"
              : "text-[11px] text-muted-foreground"
          }
        >
          {inlineStatus()!.text}
        </Text>
      </If>
    </View>
  );
}
