/**
 * [INPUT]: 无外部依赖；维护全局唯一的活跃视频会话与 `<WebView>` 媒体销毁脚本。
 * [OUTPUT]: 导出 VideoLeavePolicy、VideoStopReason、VideoSessionHandle、WEBVIEW_MEDIA_TEARDOWN_SCRIPT、nextVideoSessionId、getActiveVideoId、claimActiveVideo、releaseActiveVideo、stopActiveVideo 与 teardownWebViewMedia。
 * [POS]: 全局视频播放生命周期协调器。当前所有无悬浮条的视频切走即停；后续接入悬浮视频条或画中画时仅需将 MediaWorkspace 的 leavePolicy 切换为 "floating" 并提供 handoff()。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export type VideoLeavePolicy = "stop" | "floating";

export type VideoStopReason =
  | "navigation"
  | "episode-change"
  | "article-change"
  | "dialog-close"
  | "takeover"
  | "unmount";

export interface VideoSessionHandle {
  id: string;
  leavePolicy?: () => VideoLeavePolicy;
  stop: (reason: VideoStopReason) => void;
  handoff?: () => boolean;
}

export interface TeardownWebViewLike {
  injectJavaScript?: (script: string) => void;
  stopLoading?: () => void;
}

export const WEBVIEW_MEDIA_TEARDOWN_SCRIPT = `(() => {
  try {
    if (typeof window.__sipYtCmd === "function") {
      try { window.__sipYtCmd({ type: "destroy" }); } catch (_) {}
      try { window.__sipYtCmd({ type: "pause" }); } catch (_) {}
    }
  } catch (_) {}
  try {
    var media = document.querySelectorAll("video,audio");
    for (var i = 0; i < media.length; i++) {
      var el = media[i];
      try { el.pause(); } catch (_) {}
      try { el.muted = true; } catch (_) {}
      try { el.removeAttribute("src"); } catch (_) {}
      try { el.load(); } catch (_) {}
    }
  } catch (_) {}
  try {
    var frames = document.querySelectorAll("iframe");
    for (var j = 0; j < frames.length; j++) {
      var frame = frames[j];
      try { frame.src = "about:blank"; } catch (_) {}
      try { frame.remove(); } catch (_) {}
    }
  } catch (_) {}
})();`;

let activeSession: VideoSessionHandle | null = null;
let sessionSeq = 0;

export function nextVideoSessionId(prefix: string): string {
  sessionSeq += 1;
  return `${prefix}:${sessionSeq}`;
}

export function getActiveVideoId(): string | null {
  return activeSession?.id ?? null;
}

export function claimActiveVideo(handle: VideoSessionHandle): () => void {
  if (activeSession && activeSession.id !== handle.id) {
    const prev = activeSession;
    activeSession = null;
    try {
      prev.stop("takeover");
    } catch {
      // ignore teardown errors from displaced player
    }
  }
  activeSession = handle;
  return () => {
    if (activeSession === handle) {
      activeSession = null;
    }
  };
}

export function releaseActiveVideo(id: string): void {
  if (activeSession?.id === id) {
    activeSession = null;
  }
}

export function stopActiveVideo(
  reason: VideoStopReason = "navigation",
  opts?: { allowHandoff?: boolean }
): boolean {
  if (!activeSession) return false;
  const cur = activeSession;
  activeSession = null;
  if (opts?.allowHandoff && cur.leavePolicy?.() === "floating") {
    try {
      if (cur.handoff?.()) return false;
    } catch {
      // fall through to stop when handoff fails
    }
  }
  try {
    cur.stop(reason);
  } catch {
    // ignore teardown errors
  }
  return true;
}

export function teardownWebViewMedia(ref?: TeardownWebViewLike | null): void {
  if (!ref) return;
  try {
    ref.injectJavaScript?.(WEBVIEW_MEDIA_TEARDOWN_SCRIPT);
  } catch {
    // ignore if webview is already detached
  }
  try {
    ref.stopLoading?.();
  } catch {
    // ignore if webview is already detached
  }
}
