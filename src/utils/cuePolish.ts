/**
 * [INPUT]: 依赖 sipApi.study (ai_complete / replace_polished)、./cueSentencing、appStore 的 applyEpisodeStudyDetail 与 notify。
 * [OUTPUT]: 导出 polishState 信号、cancelCuePolish、polishEpisodeTranscript。
 * [POS]: 字幕成句与补标点任务编排，不阻塞播放器。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal } from "nsh";
import { sipApi } from "../api/client";
import { applyEpisodeStudyDetail, notify, selectedEpisodeId } from "../store/appStore";
import type { EpisodeDetail } from "../types";
import { sentenceSegments, type Ask } from "./cueSentencing";

export interface PolishProgress {
  episodeId: string;
  progress: number;
  label: string;
}

export const polishState = signal<PolishProgress | null>(null);
let activeController: AbortController | null = null;

export function cancelCuePolish() {
  activeController?.abort();
  activeController = null;
  polishState.set(null);
}

export async function polishEpisodeTranscript(detail: EpisodeDetail): Promise<boolean> {
  const epId = detail.episode.id;
  const revision = detail.study?.revision;
  const segs = detail.transcript?.segments ?? [];
  if (!segs.length) {
    notify("请先获取字幕");
    return false;
  }
  if (polishState()?.episodeId === epId) return false;
  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;
  polishState.set({ episodeId: epId, progress: 0.02, label: "正在优化标点与断句…" });

  const ask: Ask = async (system, user, sig) => {
    if (sig?.aborted) throw new Error("aborted");
    const r = await sipApi.study<{ text: string }>(epId, "ai_complete", {
      system,
      user,
      jsonMode: true,
      maxTokens: 4000,
    });
    if (sig?.aborted) throw new Error("aborted");
    return r.text ?? "";
  };

  try {
    const result = await sentenceSegments(segs, ask, {
      parallel: 4,
      signal: controller.signal,
      onProgress: (p) => {
        if (controller.signal.aborted) return;
        polishState.set({
          episodeId: epId,
          progress: Math.max(0.05, Math.min(0.95, p)),
          label: `正在优化标点与断句… ${Math.round(p * 100)}%`,
        });
      },
    });
    if (controller.signal.aborted) return false;
    if (result.stats.modelUnits === 0) {
      notify("模型未返回有效结果，字幕未改动");
      return false;
    }
    const updated = await sipApi.study<EpisodeDetail>(epId, "replace_polished", {
      revision,
      segments: result.segments,
    });
    if (selectedEpisodeId() === epId) {
      applyEpisodeStudyDetail(updated);
    }
    notify("已优化标点与断句，可在菜单中恢复上一版");
    return true;
  } catch (e) {
    if (controller.signal.aborted) {
      notify("已取消优化");
      return false;
    }
    notify(String(e).replace(/^Error:\s*/, "") || "优化失败");
    return false;
  } finally {
    if (activeController === controller) {
      activeController = null;
      polishState.set(null);
    }
  }
}
