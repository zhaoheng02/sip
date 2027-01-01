/**
 * [INPUT]: depends on expect, test from "nsh/test", macOS install helpers from ../src/utils/macosInstall, and i18n helpers from ../src/utils/i18n
 * [OUTPUT]: verifies macOS disk-image/translocation prompt gating, reason-to-copy mapping, existing-version replacement classification, and 4-locale macInstall copy
 * [POS]: Automated regression suite for macOS DMG installation detection and Move-to-Applications UX
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, test } from "nsh/test";
import { applySipUiLanguage, t } from "../src/utils/i18n";
import {
  macosInstallBodyKey,
  macosInstallReplaceKind,
  shouldPromptMacosInstall,
  type MacosInstallStatus,
} from "../src/utils/macosInstall";

function makeStatus(overrides: Partial<MacosInstallStatus> = {}): MacosInstallStatus {
  return {
    needsMove: true,
    reason: "disk_image",
    appPath: "/Volumes/Sip/Sip.app",
    targetPath: "/Applications/Sip.app",
    targetDir: "/Applications",
    volumePath: "/Volumes/Sip",
    currentVersion: "0.5.15",
    existingTargetVersion: null,
    canAutoMove: true,
    ...overrides,
  };
}

test("shouldPromptMacosInstall only prompts on macOS when needsMove is true", () => {
  expect(shouldPromptMacosInstall(makeStatus(), true)).toBe(true);
  expect(shouldPromptMacosInstall(makeStatus(), false)).toBe(false);
  expect(shouldPromptMacosInstall(makeStatus({ needsMove: false }), true)).toBe(false);
  expect(shouldPromptMacosInstall(null, true)).toBe(false);
});

test("macosInstallBodyKey maps each install issue reason to its dedicated locale key", () => {
  expect(macosInstallBodyKey("disk_image")).toBe("macInstall.diskImageBody");
  expect(macosInstallBodyKey("translocated")).toBe("macInstall.translocatedBody");
  expect(macosInstallBodyKey("read_only")).toBe("macInstall.readOnlyBody");
  expect(macosInstallBodyKey(null)).toBe("macInstall.readOnlyBody");
});

test("macosInstallReplaceKind distinguishes fresh install, same version, and version upgrade", () => {
  expect(
    macosInstallReplaceKind({ currentVersion: "0.5.15", existingTargetVersion: null }),
  ).toBe("none");
  expect(
    macosInstallReplaceKind({ currentVersion: "0.5.15", existingTargetVersion: "0.2.0" }),
  ).toBe("different");
  expect(
    macosInstallReplaceKind({ currentVersion: "0.5.15", existingTargetVersion: "0.5.15" }),
  ).toBe("same");
  expect(
    macosInstallReplaceKind({ currentVersion: null, existingTargetVersion: "0.2.0" }),
  ).toBe("same");
});

test("macInstall localized strings format placeholders across all 4 locales", () => {
  for (const loc of ["zh-CN", "zh-TW", "en", "ja"] as const) {
    applySipUiLanguage(loc);
    expect(t("macInstall.title").trim().length).toBeGreaterThan(0);
    const replaceMsg = t("macInstall.replaceVersion", {
      existing: "0.2.0",
      current: "0.5.15",
    });
    expect(replaceMsg.includes("0.2.0")).toBe(true);
    expect(replaceMsg.includes("0.5.15")).toBe(true);
    const errMsg = t("macInstall.moveFailed", { reason: "permission denied" });
    expect(errMsg.includes("permission denied")).toBe(true);
  }
  applySipUiLanguage("system");
});
