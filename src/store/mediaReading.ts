/**
 * [INPUT]: MediaEpisode 提供音频和视频来源。NSH signal 与文章、音视频各自的侧栏标签偏好。
 * [OUTPUT]: 播放和预览共用音频优先规则。按固定顺序过滤未知和重复标签。计算伴读可见页和专注状态。
 * [POS]: 设置页与阅读器共用标签规则。SipShell 与播放器共用退出顺序。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal } from "nsh";
import type { MediaEpisode } from "../types";

// 精选播客常附同集视频。只切换播放视图，保留原始视频编号供下载和字幕使用。
export function playbackVideoId(ep: Pick<MediaEpisode, "videoId" | "audioUrl" | "origin" | "guid">) {
  if (!ep.videoId || ep.origin === "local" || ep.guid === ep.videoId) return ep.videoId;
  return /^https?:\/\//i.test(ep.audioUrl?.trim() ?? "") ? null : ep.videoId;
}

export const optionalMediaTabs = ["deep", "cards", "guide"] as const;
export type OptionalMediaTab = typeof optionalMediaTabs[number];
export type CompanionTab = "transcript" | OptionalMediaTab | "chat";
export const optionalArticleTabs = ["cards", "notes"] as const;
export type OptionalArticleTab = typeof optionalArticleTabs[number];

// 缺省保留文章原有的卡片与笔记。两种阅读器的空数组都表示主动全关。
export function readArticleTabs(raw: unknown): OptionalArticleTab[] {
  return optionalArticleTabs.filter(id => !Array.isArray(raw) || raw.includes(id));
}

// 缺省时保留精读和卡片。空数组表示用户只保留字幕和问答。
export function readMediaTabs(raw: unknown): OptionalMediaTab[] {
  if (!Array.isArray(raw)) return ["deep", "cards"];
  return optionalMediaTabs.filter(id => raw.includes(id));
}

export function visibleMediaTab(tab: CompanionTab, enabled: readonly OptionalMediaTab[], transcript: boolean): CompanionTab {
  if (tab === "chat" || (tab === "transcript" ? transcript : enabled.includes(tab))) return tab;
  return transcript ? "transcript" : enabled[0] ?? "chat";
}

// 不写入偏好。全屏临时盖住专注阅读，退出全屏后恢复。
export const mediaFocus = signal<"off" | "reading" | "video">("off");
export const mediaFocused = () => mediaFocus() !== "off";
export function exitMediaFocus() {
  mediaFocus.set(mediaFocus() === "video" ? "reading" : "off");
}
