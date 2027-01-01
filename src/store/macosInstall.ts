/**
 * [INPUT]: 依赖 nsh 的 signal、nsh/desktop 的 Application、sipApi 的 /macos-install/* 端点、desktopPlatform 与 appStore 的 notify。
 * [OUTPUT]: 导出 macosInstallStatus、macosInstallPromptOpen、macosInstallMoving、macosInstallError 及启动检查、关闭、移入并重启和打开应用程序目录操作。
 * [POS]: macOS 磁盘镜像 / 只读路径运行提示的全局单例状态，供 SipShell 启动弹窗与 SettingsAboutPanel 共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal } from "nsh";
import { Application } from "nsh/desktop";
import { sipApi } from "../api/client";
import { isMacPlatform } from "../utils/desktopPlatform";
import { t } from "../utils/i18n";
import {
  shouldPromptMacosInstall,
  type MacosInstallStatus,
} from "../utils/macosInstall";
import { flushActiveReadTracker, notify } from "./appStore";

export const macosInstallStatus = signal<MacosInstallStatus | null>(null);
export const macosInstallPromptOpen = signal(false);
export const macosInstallMoving = signal(false);
export const macosInstallError = signal<string | null>(null);

let startupChecked = false;

export async function checkMacosInstallOnStartup(): Promise<void> {
  if (startupChecked || !isMacPlatform()) return;
  startupChecked = true;
  try {
    const status = await sipApi.macosInstallStatus();
    macosInstallStatus.set(status);
    if (shouldPromptMacosInstall(status, true)) {
      macosInstallError.set(null);
      macosInstallPromptOpen.set(true);
    }
  } catch {
    // Non-critical startup check; headless or unbundled runtimes skip silently.
  }
}

export function dismissMacosInstallPrompt(): void {
  if (macosInstallMoving()) return;
  macosInstallPromptOpen.set(false);
}

export async function openMacosApplicationsFolder(): Promise<void> {
  try {
    await sipApi.macosOpenApplications();
  } catch (err) {
    const reason = String(err).replace(/^Error:\s*/i, "");
    macosInstallError.set(reason);
    notify(t("macInstall.moveFailed", { reason }), "error");
  }
}

export async function moveMacosAppToApplications(): Promise<void> {
  if (macosInstallMoving()) return;
  macosInstallMoving.set(true);
  macosInstallError.set(null);
  try {
    flushActiveReadTracker();
    await sipApi.shutdownAgentPool().catch(() => {});
    await sipApi.macosMoveToApplications();
    Application.quit();
  } catch (err) {
    const reason = String(err).replace(/^Error:\s*/i, "");
    macosInstallError.set(reason);
    notify(t("macInstall.moveFailed", { reason }), "error");
    macosInstallMoving.set(false);
  }
}
