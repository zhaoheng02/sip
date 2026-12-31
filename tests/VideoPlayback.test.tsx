/**
 * [INPUT]: videoPlayback 协调器、youtubePlayer 内嵌 HTML 生成器、BriefingStudio 与 VideoPlayback 独立测试窗口。
 * [OUTPUT]: 验证单视频互斥接管、切走即停与悬浮交接预留、WebView 销毁脚本、YouTube pre-ready destroy、弹窗关窗卸载视频及跨频道/空节目清理。
 * [POS]: 守护无悬浮条视频在导航、切集、关窗和互斥场景下的停止行为。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import {
  claimActiveVideo,
  getActiveVideoId,
  nextVideoSessionId,
  releaseActiveVideo,
  stopActiveVideo,
  teardownWebViewMedia,
  WEBVIEW_MEDIA_TEARDOWN_SCRIPT,
  type VideoStopReason,
} from "../src/store/videoPlayback";
import { buildYoutubeCmdScript, buildYoutubeEmbedHtml } from "../src/utils/youtubePlayer";

test("videoPlayback: claimActiveVideo stops previous session with takeover", () => {
  const reasons: string[] = [];
  const idA = nextVideoSessionId("test-a");
  const idB = nextVideoSessionId("test-b");

  const releaseA = claimActiveVideo({
    id: idA,
    stop: (r) => reasons.push(`A:${r}`),
  });
  expect(getActiveVideoId()).toBe(idA);

  const releaseB = claimActiveVideo({
    id: idB,
    stop: (r) => reasons.push(`B:${r}`),
  });
  expect(reasons).toEqual(["A:takeover"]);
  expect(getActiveVideoId()).toBe(idB);

  // Stale release for A must not clear B
  releaseA();
  expect(getActiveVideoId()).toBe(idB);

  releaseB();
  expect(getActiveVideoId()).toBe(null);
});

test("videoPlayback: stopActiveVideo honors stop vs floating handoff policy", () => {
  const events: Array<VideoStopReason | "handoff"> = [];
  const id1 = nextVideoSessionId("stop-policy");
  claimActiveVideo({
    id: id1,
    leavePolicy: () => "stop",
    stop: (r) => events.push(r),
    handoff: () => {
      events.push("handoff");
      return true;
    },
  });
  expect(stopActiveVideo("navigation", { allowHandoff: true })).toBe(true);
  expect(events).toEqual(["navigation"]);
  expect(getActiveVideoId()).toBe(null);

  const events2: Array<VideoStopReason | "handoff"> = [];
  const id2 = nextVideoSessionId("float-ok");
  claimActiveVideo({
    id: id2,
    leavePolicy: () => "floating",
    handoff: () => {
      events2.push("handoff");
      return true;
    },
    stop: (r) => events2.push(r),
  });
  expect(stopActiveVideo("navigation", { allowHandoff: true })).toBe(false);
  expect(events2).toEqual(["handoff"]);
  expect(getActiveVideoId()).toBe(null);

  const events3: Array<VideoStopReason | "handoff"> = [];
  const id3 = nextVideoSessionId("float-fallback");
  claimActiveVideo({
    id: id3,
    leavePolicy: () => "floating",
    handoff: () => {
      events3.push("handoff");
      return false;
    },
    stop: (r) => events3.push(r),
  });
  expect(stopActiveVideo("navigation", { allowHandoff: true })).toBe(true);
  expect(events3).toEqual(["handoff", "navigation"]);

  releaseActiveVideo(id3);
});

test("videoPlayback: teardownWebViewMedia injects destroy script and stops loading", () => {
  const calls: string[] = [];
  teardownWebViewMedia({
    injectJavaScript: (script) => {
      expect(script).toBe(WEBVIEW_MEDIA_TEARDOWN_SCRIPT);
      calls.push("inject");
    },
    stopLoading: () => {
      calls.push("stop");
    },
  });
  expect(calls).toEqual(["inject", "stop"]);
  expect(WEBVIEW_MEDIA_TEARDOWN_SCRIPT).toContain('type: "destroy"');
  expect(WEBVIEW_MEDIA_TEARDOWN_SCRIPT).toContain("querySelectorAll(\"video,audio\")");
  expect(WEBVIEW_MEDIA_TEARDOWN_SCRIPT).toContain("querySelectorAll(\"iframe\")");
});

test("youtubePlayer: embed html handles destroy before ready guard and clears root", () => {
  const html = buildYoutubeEmbedHtml("dQw4w9WgXcQ", 0, true, 1);
  const destroyIdx = html.indexOf('if (cmd.type === "destroy")');
  const readyGuardIdx = html.indexOf("if (!player || !ready) return;");
  expect(destroyIdx).toBeGreaterThan(-1);
  expect(readyGuardIdx).toBeGreaterThan(destroyIdx);
  expect(html).toContain('root.innerHTML = "";');
  expect(buildYoutubeCmdScript({ type: "destroy" })).toContain('"type":"destroy"');
});

test("BriefingVideoStudioDialog unmounts video when closed", async () => {
  using app = await open("./BriefingStudio.tsx", { locale: "zh-CN" });
  await app.setViewport(1100, 820);
  await app.waitFor("id:briefing-studio-video");
  expect(app.shows("id:briefing-studio-video")).toBe(true);
  await app.press("id:briefing-video-studio-close");
  await app.wait(100);
  expect(app.shows("id:briefing-studio-video")).toBe(false);
});

test("SocialVideoPlayer mutual exclusion and stop on channel switch", async () => {
  using app = await open("./VideoPlayback.tsx", { platform: "macos", locale: "zh-CN" });
  await app.setViewport(1280, 820);
  await app.waitFor("id:social-card-1");
  await app.press("id:social-card-1 >> id:social-video-play-btn");
  await app.waitFor("id:social-card-1 >> id:social-video-native");
  await app.press("id:refresh-state");
  const firstActive = app.texts().find((t) => t.startsWith("ACTIVE_VIDEO:"))!;
  expect(firstActive).toContain("social-video:");

  // Playing card 2 automatically stops card 1
  await app.press("id:social-card-2 >> id:social-video-play-btn");
  await app.waitFor("id:social-card-2 >> id:social-video-native");
  expect(app.shows("id:social-card-1 >> id:social-video-native")).toBe(false);
  await app.press("id:refresh-state");
  const secondActive = app.texts().find((t) => t.startsWith("ACTIVE_VIDEO:"))!;
  expect(secondActive).toContain("social-video:");
  expect(secondActive).not.toBe(firstActive);

  // Switching to discover stops active social video
  await app.press("id:nav-discover");
  await app.waitFor("text:CH_MODE:discover");
  expect(app.texts().includes("ACTIVE_VIDEO:none")).toBe(true);
});

test("MediaWorkspace stops video across media channels without GlobalMiniPlayer handoff and clears empty show", async () => {
  using app = await open("./VideoPlayback.tsx", { platform: "macos", locale: "zh-CN" });
  await app.setViewport(1280, 820);
  await app.press("id:nav-show-a");
  await app.waitFor("text:ACTIVE_EP:ep-1");
  await app.waitFor("id:video-surface");
  await app.press("id:video-surface");
  await app.wait(350);
  await app.press("id:refresh-state");
  const playingMedia = app.texts().find((t) => t.startsWith("ACTIVE_VIDEO:"))!;
  expect(playingMedia).toContain("media-workspace:");

  // Switching from Show A to All Media stops active video immediately and does not hand off
  await app.press("id:nav-all-media");
  await app.wait(100);
  await app.press("id:refresh-state");
  expect(app.texts().includes("ACTIVE_VIDEO:none")).toBe(true);
  expect(app.texts().includes("GLOBAL_AUDIO:none")).toBe(true);

  // Play again then switch episode -> stops active video
  await app.press("id:video-surface");
  await app.wait(350);
  await app.press("id:refresh-state");
  expect(app.texts().find((t) => t.startsWith("ACTIVE_VIDEO:"))).toContain("media-workspace:");
  await app.press("id:open-ep-2");
  await app.waitFor("text:ACTIVE_EP:ep-2");
  expect(app.texts().includes("ACTIVE_VIDEO:none")).toBe(true);

  // Switching to empty show clears stale activeEpisodeDetail
  await app.press("id:nav-empty-show");
  await app.waitFor("text:ACTIVE_EP:none");
  expect(app.texts().includes("ACTIVE_VIDEO:none")).toBe(true);
  expect(app.texts().includes("GLOBAL_AUDIO:none")).toBe(true);
});
