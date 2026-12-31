/**
 * [INPUT]: mocks sipApi media-toolchain endpoints and saveSettings in memory without network access
 * [OUTPUT]: mounts SipShell fixture for MediaToolchain.test.tsx covering status rendering, update, repair, error feedback, auto-update toggle, and settings search jump
 * [POS]: Isolated NSH UI test fixture for SettingsMediaToolchainCard
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import { setAppUiLanguage } from "../src/store/appStore";
import { SipShell } from "../src/components/SipShell";
import type { MediaToolchainStatus, UnifiedSettings } from "../src/types";

let memSettings: UnifiedSettings | null = null;
let lastUpdatePayload: { manual?: boolean; force?: boolean; installIfMissing?: boolean; repair?: boolean } | null = null;
let lastSavedAutoUpdate: boolean | null = null;
let failNextUpdate = false;
let currentStatus: MediaToolchainStatus = {
  ytdlp: {
    installed: true,
    managed: true,
    path: "/tmp/sip/bin/yt-dlp",
    version: "2026.11.20",
    latestVersion: "2026.11.23",
    updateAvailable: true,
    staleDays: 10,
    mirrorUrl: "https://subcast.qiaomu.ai/tools/yt-dlp",
    lastCheckedAtMs: Date.now() - 3 * 60_000,
    lastUpdatedAtMs: Date.now() - 86_400_000,
    lastResult: "up_to_date",
    lastError: null,
    consecutiveFailures: 0,
    source: "mirror",
    updating: false,
  },
  jsRuntime: {
    ready: true,
    kind: "quickjs",
    managed: true,
    path: "/tmp/sip/bin/qjs",
    version: "v0.18.0",
    pinnedVersion: "v0.18.0",
  },
  potProvider: {
    ready: true,
    path: "/tmp/sip/bin/bgutil-pot",
    version: "v0.8.1",
    pinnedVersion: "v0.8.1",
  },
  autoUpdate: true,
};

const origBootstrap = sipApi.bootstrap;
const origSaveSettings = sipApi.saveSettings;

sipApi.bootstrap = async () => {
  const res = await origBootstrap();
  if (!memSettings) memSettings = res.settings;
  return { ...res, settings: memSettings };
};

sipApi.saveSettings = async (payload) => {
  if (typeof payload.subcast?.ytdlpAutoUpdate === "boolean") {
    lastSavedAutoUpdate = payload.subcast.ytdlpAutoUpdate;
    currentStatus = { ...currentStatus, autoUpdate: lastSavedAutoUpdate };
  }
  const saved = await origSaveSettings(payload);
  memSettings = {
    ...saved,
    subcast: {
      ...saved.subcast,
      ytdlpAutoUpdate: lastSavedAutoUpdate ?? saved.subcast?.ytdlpAutoUpdate ?? true,
    },
  };
  return memSettings;
};

sipApi.getMediaToolchainStatus = async () => ({
  ...currentStatus,
  ytdlp: { ...currentStatus.ytdlp },
  jsRuntime: { ...currentStatus.jsRuntime },
  potProvider: { ...currentStatus.potProvider },
});

sipApi.tickMediaToolchainBackground = async () => ({ scheduled: false });

sipApi.updateMediaToolchain = async (payload) => {
  lastUpdatePayload = payload ?? {};
  if (failNextUpdate) {
    failNextUpdate = false;
    throw new Error("mirror unreachable");
  }
  const repair = Boolean(payload?.repair);
  if (repair && !failNextUpdate) {
    failNextUpdate = true;
    currentStatus = {
      ...currentStatus,
      ytdlp: {
        ...currentStatus.ytdlp,
        version: "2026.11.23",
        latestVersion: "2026.11.23",
        updateAvailable: false,
        lastCheckedAtMs: Date.now(),
        lastUpdatedAtMs: Date.now(),
        lastResult: "updated",
        lastError: null,
        consecutiveFailures: 0,
        source: "github",
      },
    };
    return {
      action: "updated",
      changed: true,
      previousVersion: "2026.11.23",
      currentVersion: "2026.11.23-r",
      source: "github",
      companionUpdated: true,
      message: "repaired 2026.11.23-r",
      status: currentStatus,
    };
  }
  currentStatus = {
    ...currentStatus,
    ytdlp: {
      ...currentStatus.ytdlp,
      version: "2026.11.23",
      latestVersion: "2026.11.23",
      updateAvailable: false,
      lastCheckedAtMs: Date.now(),
      lastUpdatedAtMs: Date.now(),
      lastResult: "updated",
      lastError: null,
      consecutiveFailures: 0,
      source: "github",
    },
  };
  return {
    action: "updated",
    changed: true,
    previousVersion: "2026.11.20",
    currentVersion: "2026.11.23",
    source: "github",
    companionUpdated: false,
    message: "updated to 2026.11.23",
    status: currentStatus,
  };
};

// Expose tiny debug hook for tests via globalThis without shipping test code in src/
(globalThis as Record<string, unknown>).__mediaToolchainTest = {
  getLastUpdatePayload: () => lastUpdatePayload,
  getLastSavedAutoUpdate: () => lastSavedAutoUpdate,
};

setAppUiLanguage("zh-CN");

mount(() => (
  <Window id="main" title="Sip Media Toolchain Test" defaultSize={{ width: 1280, height: 820 }} titleBar={{ style: "hidden", height: 36 }}>
    <SipShell />
  </Window>
));
