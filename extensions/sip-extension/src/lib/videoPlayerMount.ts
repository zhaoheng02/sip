/**
 * [INPUT]: 当前地址、站点、播放页元素和当前全屏容器。
 * [OUTPUT]: 识别播放地址，定位视频舞台，将同一枚字幕按钮挂在站点控制栏或舞台角落。
 * [POS]: 隔离三站的播放器结构。控制栏重建时保留字幕面板和已有选择。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { VideoPlatform } from "./types.ts";

export function videoPlatformFor({ hostname, pathname }: Pick<URL, "hostname" | "pathname">): VideoPlatform | null {
  const matches = (site: string) => hostname === site || hostname.endsWith("." + site);
  if (matches("youtube.com") && pathname === "/watch") return "youtube";
  if (matches("bilibili.com") && pathname.startsWith("/video/")) return "bilibili";
  if (matches("netflix.com") && pathname.startsWith("/watch/")) return "netflix";
  return null;
}

export function findVideoStage(platform: VideoPlatform) {
  const root = platform === "youtube" ? document.getElementById("movie_player")
    : platform === "bilibili" ? document.querySelector<HTMLElement>(".bpx-player-video-area")
    : document.querySelector<HTMLElement>(".watch-video--player-view") ??
      document.querySelector<HTMLElement>(".watch-video");
  const video = root?.querySelector<HTMLVideoElement>(platform === "youtube" ? "video.html5-main-video" : "video")
    ?? (platform === "netflix" && !root ? document.querySelector<HTMLVideoElement>("video") : null);
  if (!video) return null;
  // Netflix 的视频层和控制层可以并列。B 站保留视频区，避免把弹幕输入栏算入高度。
  let player = platform === "netflix" ? video.closest<HTMLElement>(".watch-video") ?? root ?? video.parentElement : root;
  if (!player) return null;
  const full = document.fullscreenElement;
  if (full instanceof HTMLElement && full !== video && player.contains(full) && full.contains(video)) {
    player = full;
  }
  return { player, video };
}

function netflixSlot(player: HTMLElement) {
  const anchor = player.querySelector<HTMLElement>('[data-uia="control-audio-subtitle"]')
    ?? player.querySelector<HTMLElement>('[data-uia="control-fullscreen-enter"], [data-uia="control-fullscreen-exit"]');
  // 跳过按钮自己的提示框与图标，找含其他播放按钮的那一排。
  for (let item = anchor; item && item.parentElement && item.parentElement !== player; item = item.parentElement) {
    const row = item.parentElement;
    if (row.matches("button, [role=button]")) continue;
    if (Array.from(row.children).some(child => child !== item &&
      (child.matches('[data-uia^="control-"]') || child.querySelector('[data-uia^="control-"]')))) {
      return { row, before: item };
    }
  }
  return null;
}

export function mountSubtitleButton(platform: VideoPlatform, player: HTMLElement, button: HTMLButtonElement) {
  const slot = () => {
    if (platform === "netflix") return netflixSlot(player);
    const row = platform === "youtube"
      ? player.querySelector(".ytp-right-controls-left") ?? player.querySelector(".ytp-right-controls")
      : player.querySelector(".bpx-player-control-bottom-right");
    return row && { row, before: row.firstChild };
  };
  const place = () => {
    const dock = slot();
    const target = dock?.row ?? player;
    if (button.parentElement === target) return;
    button.classList.toggle("floating", !dock);
    button.classList.toggle("ytp-button", !!dock && platform === "youtube");
    target.insertBefore(button, dock ? dock.before : null);
  };
  button.className = "sip-ext-root sip-yt-entry";
  button.dataset.platform = platform;
  place();
  const observer = new MutationObserver(() => {
    if (!player.contains(button) || button.parentElement === player) place();
  });
  observer.observe(player, { childList: true, subtree: true });
  return observer;
}
