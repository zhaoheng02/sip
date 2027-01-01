/**
 * [INPUT]: 接收来自 /macos-install/status 的 macOS 安装状态快照与平台标识。
 * [OUTPUT]: 导出 MacosInstallStatus 类型及弹窗触发、文案键选择与版本替换判定纯函数。
 * [POS]: 供 store/macosInstall、MacosInstallDialog、SettingsAboutPanel 与单测共用，不依赖界面或宿主运行时。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export type MacosInstallIssueReason = "disk_image" | "translocated" | "read_only";

export interface MacosInstallStatus {
  needsMove: boolean;
  reason: MacosInstallIssueReason | null;
  appPath: string | null;
  targetPath: string | null;
  targetDir: string | null;
  volumePath: string | null;
  currentVersion: string | null;
  existingTargetVersion: string | null;
  canAutoMove: boolean;
}

export function shouldPromptMacosInstall(
  status: MacosInstallStatus | null | undefined,
  isMac: boolean,
): boolean {
  return Boolean(isMac && status?.needsMove);
}

export function macosInstallBodyKey(
  reason: MacosInstallIssueReason | null | undefined,
): "macInstall.diskImageBody" | "macInstall.translocatedBody" | "macInstall.readOnlyBody" {
  if (reason === "disk_image") return "macInstall.diskImageBody";
  if (reason === "translocated") return "macInstall.translocatedBody";
  return "macInstall.readOnlyBody";
}

export function macosInstallReplaceKind(
  status: Pick<MacosInstallStatus, "currentVersion" | "existingTargetVersion">,
): "none" | "same" | "different" {
  const existing = status.existingTargetVersion?.trim();
  if (!existing) return "none";
  const current = status.currentVersion?.trim();
  if (!current || existing === current) return "same";
  return "different";
}
