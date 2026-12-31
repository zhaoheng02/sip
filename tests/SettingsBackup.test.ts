/**
 * [INPUT]: SettingsBackupCard 的纯格式化函数与 BackupStatus 类型
 * [OUTPUT]: 验证本地备份时间、体积、原因标签、数量与顶部摘要文案
 * [POS]: tests/ 下的轻量单元验收，不触碰真实数据库或用户目录
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { describe, expect, test } from "nsh/test";
import {
  backupReasonLabel,
  formatBackupCounts,
  formatBackupSize,
  formatBackupSummary,
  formatBackupTime,
} from "../src/components/SettingsBackupCard";

describe("SettingsBackupCard formatters", () => {
  test("backupReasonLabel prefers detail and maps known reasons", () => {
    expect(backupReasonLabel({ reason: "daily", detail: "" })).toBe("自动备份");
    expect(backupReasonLabel({ reason: "pre_upgrade", detail: "升级 v0.5.11 前" })).toBe(
      "升级 v0.5.11 前",
    );
    expect(backupReasonLabel({ reason: "pre_sync", detail: "" })).toBe("同步前");
    expect(backupReasonLabel({ reason: "manual", detail: "" })).toBe("手动备份");
    expect(backupReasonLabel({ reason: "pre_restore", detail: "" })).toBe("恢复前");
  });

  test("formatBackupSize formats KB and MB cleanly", () => {
    expect(formatBackupSize(0)).toBe("0 KB");
    expect(formatBackupSize(512)).toBe("1 KB");
    expect(formatBackupSize(42 * 1024)).toBe("42 KB");
    expect(formatBackupSize(4.2 * 1024 * 1024)).toBe("4.2 MB");
    expect(formatBackupSize(128.4 * 1024 * 1024)).toBe("128 MB");
  });

  test("formatBackupTime handles today, yesterday, same year, and past year", () => {
    const now = new Date(2026, 11, 29, 15, 30, 0).getTime();
    const today = new Date(2026, 11, 29, 9, 12, 0).getTime();
    const yesterday = new Date(2026, 11, 28, 21, 5, 0).getTime();
    const sameYear = new Date(2026, 11, 22, 14, 30, 0).getTime();
    const lastYear = new Date(2025, 4, 3, 8, 0, 0).getTime();

    expect(formatBackupTime(today, now)).toBe("今天 09:12");
    expect(formatBackupTime(yesterday, now)).toBe("昨天 21:05");
    expect(formatBackupTime(sameYear, now)).toBe("12月22日 14:30");
    expect(formatBackupTime(lastYear, now)).toBe("2025年5月3日");
  });

  test("formatBackupCounts and formatBackupSummary match minimal copy", () => {
    expect(
      formatBackupCounts({ subscriptions: 128, highlights: 412, books: 36, vocab: 85 }),
    ).toBe("128 订阅 · 412 划线 · 36 本书 · 85 生词");

    expect(formatBackupSummary(null)).toBe("正在读取备份状态…");
    expect(
      formatBackupSummary({
        backupDir: "/tmp/backups",
        count: 0,
        totalBytes: 0,
        maxBackups: 10,
        lastBackupAt: null,
        backups: [],
        pendingRestore: false,
        anomalyWarning: null,
        notice: null,
      }),
    ).toBe("自动备份已开启 · 暂未生成备份");

    const now = new Date(2026, 11, 29, 15, 30, 0).getTime();
    const last = new Date(2026, 11, 29, 9, 12, 0).getTime();
    expect(
      formatBackupSummary(
        {
          backupDir: "/tmp/backups",
          count: 3,
          totalBytes: 18 * 1024 * 1024,
          maxBackups: 10,
          lastBackupAt: last,
          backups: [],
          pendingRestore: false,
          anomalyWarning: null,
          notice: null,
        },
        now,
      ),
    ).toBe("自动备份已开启 · 上次备份：今天 09:12（共 3 份，约 18.0 MB）");
  });
});
