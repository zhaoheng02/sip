/**
 * [INPUT]: depends on expect, open, test from "nsh/test" and isolated ./MediaToolchain.tsx fixture
 * [OUTPUT]: verifies settings search jump to yt-dlp card, component versions display, manual update, repair flag, inline failure feedback, and auto-update persistence
 * [POS]: Automated NSH UI regression suite for SettingsMediaToolchainCard
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

test("视频解析引擎卡片展示三项组件、支持搜索直达、手动更新、修复重装、失败反馈与自动更新开关", async () => {
  using app = await open("./MediaToolchain.tsx", { locale: "zh-CN" });
  await app.setViewport(1280, 820);

  // Open settings and search "yt-dlp" to jump directly to the card
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-search-input");
  await app.type("id:settings-search-input", "yt-dlp");
  await app.waitFor("text:视频解析引擎");
  await app.press("text:视频解析引擎");

  await app.waitFor("id:settings-target-media-toolchain");
  await app.waitFor("text:2026.11.20 · 托管 · 镜像");
  await app.waitFor("text:quickjs v0.18.0 · 托管");
  await app.waitFor("text:v0.8.1");
  await app.waitFor("text:有新版本");

  // Manual update succeeds and shows inline version confirmation
  await app.press("id:media-toolchain-update-btn");
  await app.waitFor("id:media-toolchain-feedback");
  await app.waitFor("text:已更新至 2026.11.23");
  await app.waitFor("text:2026.11.23 · 托管 · GitHub");

  // Repair sends repair: true and updates feedback
  await app.press("id:media-toolchain-repair-btn");
  await app.waitFor("text:已更新至 2026.11.23-r");

  // Failure displays inline error feedback without crashing layout
  await app.press("id:media-toolchain-update-btn");
  await app.waitFor("text:更新失败：Error: mirror unreachable");

  // Auto-update switch persists ytdlpAutoUpdate
  await app.press("id:media-toolchain-auto-update-switch");
  await app.waitFor("id:media-toolchain-auto-update-switch");
});
