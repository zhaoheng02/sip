/**
 * [INPUT]: SIP_ACCENT、nsh 原语（cleanup、effect、signal、Text、View）、sipApi、appStore.notify、bookStore.reloadWebDavStatus、Icons、SipButton、SipDialog、SettingsJump.settingAnchor
 * [OUTPUT]: 导出 SettingsBackupCard（极简本机自动备份卡片与恢复确认弹层）、useAutoBackup（启动提醒 + 每日后台静默检查）与纯格式化函数
 * [POS]: 挂载在「设置 → 通用 → 本机数据存储位置」上方；SipShell 挂载 useAutoBackup
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, effect, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { notify } from "../store/appStore";
import { reloadWebDavStatus } from "../store/bookStore";
import type { BackupCounts, BackupEntry, BackupStatus } from "../types";
import { SIP_ACCENT } from "../utils/tokens";
import { AlertCircle, Check, FolderOpen, History, Ico, RotateCcw } from "./Icons";
import { settingAnchor } from "./SettingsJump";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";

const DAILY_CHECK_INITIAL_MS = 120_000;
const DAILY_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const NOTICE_CHECK_INITIAL_MS = 4_000;

export function backupReasonLabel(entry: Pick<BackupEntry, "reason" | "detail">): string {
  const detail = entry.detail.trim();
  if (detail) return detail;
  switch (entry.reason) {
    case "daily":
      return "自动备份";
    case "pre_upgrade":
      return "升级前";
    case "pre_sync":
      return "同步前";
    case "manual":
      return "手动备份";
    case "pre_restore":
      return "恢复前";
    default:
      return "历史备份";
  }
}

export function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.max(1, Math.round(kb))} KB`;
  const mb = kb / 1024;
  if (mb < 100) return `${mb.toFixed(1)} MB`;
  return `${Math.round(mb)} MB`;
}

export function formatBackupTime(tsMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "未知时间";
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `今天 ${hh}:${mm}`;

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) return `昨天 ${hh}:${mm}`;

  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

export function formatBackupCounts(counts: BackupCounts): string {
  return `${counts.subscriptions} 订阅 · ${counts.highlights} 划线 · ${counts.books} 本书 · ${counts.vocab} 生词`;
}

export function formatBackupSummary(status: BackupStatus | null, nowMs = Date.now()): string {
  if (!status) return "正在读取备份状态…";
  if (status.count === 0 || !status.lastBackupAt) {
    return "自动备份已开启 · 暂未生成备份";
  }
  return `自动备份已开启 · 上次备份：${formatBackupTime(status.lastBackupAt, nowMs)}（共 ${status.count} 份，约 ${formatBackupSize(status.totalBytes)}）`;
}

/** Global background hook: shows post-restore notice once and runs daily change-only backup. */
export function useAutoBackup() {
  const noticeTimer = setTimeout(() => {
    void sipApi
      .getBackupStatus()
      .then(async (status) => {
        const notice = status?.notice;
        if (!notice) return;
        notify(notice.message, notice.ok ? "info" : "error");
        if (notice.pausedCloudSync) {
          void reloadWebDavStatus();
        }
        await sipApi.ackBackupNotice().catch(() => {});
      })
      .catch(() => {});
  }, NOTICE_CHECK_INITIAL_MS);

  const runDaily = () => {
    void sipApi.maybeRunDailyBackup().catch(() => {});
  };
  const firstDaily = setTimeout(runDaily, DAILY_CHECK_INITIAL_MS);
  const dailyInterval = setInterval(runDaily, DAILY_CHECK_INTERVAL_MS);

  cleanup(() => {
    clearTimeout(noticeTimer);
    clearTimeout(firstDaily);
    clearInterval(dailyInterval);
  });
}

export function SettingsBackupCard() {
  const status = signal<BackupStatus | null>(null);
  const creating = signal(false);
  const createdJustNow = signal(false);
  const restoring = signal(false);
  const pendingTarget = signal<BackupEntry | null>(null);
  const needManualRestart = signal(false);
  const errorText = signal("");

  let doneTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    if (doneTimer) clearTimeout(doneTimer);
  });

  async function refresh() {
    try {
      const next = await sipApi.getBackupStatus();
      status.set(next);
      if (next.pendingRestore) needManualRestart.set(true);
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : "读取备份列表失败");
    }
  }

  effect(() => {
    void refresh();
  });

  async function handleCreateNow() {
    if (creating()) return;
    creating.set(true);
    errorText.set("");
    try {
      const res = await sipApi.createBackupNow();
      status.set(res.status);
      createdJustNow.set(true);
      if (doneTimer) clearTimeout(doneTimer);
      doneTimer = setTimeout(() => createdJustNow.set(false), 2200);
      notify("已生成本机备份");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "备份失败";
      errorText.set(msg);
      notify(msg, "error");
    } finally {
      creating.set(false);
    }
  }

  async function handleConfirmRestore() {
    const target = pendingTarget();
    if (!target || restoring()) return;
    restoring.set(true);
    errorText.set("");
    try {
      const res = await sipApi.restoreBackup(target.id);
      status.set(res.status);
      pendingTarget.set(null);
      const rel = await sipApi.relaunchAfterRestore().catch(() => ({ relaunched: false }));
      if (!rel.relaunched) {
        needManualRestart.set(true);
        notify("恢复已就绪，请关闭并重新打开 Sip 完成恢复");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "恢复失败";
      errorText.set(msg);
      notify(msg, "error");
    } finally {
      restoring.set(false);
    }
  }

  function handleOpenDir() {
    const dir = status()?.backupDir;
    if (!dir) return;
    void sipApi.openSystemPath(dir).catch(() => notify("无法打开备份目录", "error"));
  }

  return (
    <View
      testID="settings-target-backup"
      ref={settingAnchor("backup")}
      class="rounded-2xl border border-border bg-card p-5 gap-3.5"
    >
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-1 min-w-[200px] gap-1">
          <View class="flex-row items-center gap-2">
            <Ico icon={History} size={15} class={SIP_ACCENT.icon} />
            <Text class="text-[14px] font-semibold text-foreground">
              本地自动备份
            </Text>
          </View>
          <Text testID="backup-status-summary" class="text-[12px] text-muted-foreground">
            {formatBackupSummary(status())}
          </Text>
        </View>

        <View class="flex-row items-center gap-2">
          <SipButton
            testID="backup-create-now"
            size="sm"
            variant={createdJustNow() ? "success" : "primary"}
            icon={createdJustNow() ? Check : History}
            label={() => (createdJustNow() ? "已备份" : creating() ? "备份中…" : "立即备份")}
            loading={creating}
            onPress={() => void handleCreateNow()}
          />
          <SipButton
            testID="backup-open-dir"
            size="sm"
            variant="secondary"
            icon={FolderOpen}
            label="打开备份目录"
            disabled={() => !status()?.backupDir}
            onPress={handleOpenDir}
          />
        </View>
      </View>

      <If when={Boolean(status()?.anomalyWarning)}>
        <View
          testID="backup-anomaly-warning"
          class="flex-row items-start gap-2 rounded-xl bg-amber-500/10 border border-amber-500/20 px-3.5 py-2.5"
        >
          <Ico icon={AlertCircle} size={14} class="text-amber-600 mt-0.5" />
          <Text class="flex-1 text-[12px] leading-[18px] text-foreground">
            {status()?.anomalyWarning}
          </Text>
        </View>
      </If>

      <If when={needManualRestart()}>
        <View
          testID="backup-pending-restart"
          class="flex-row items-start gap-2 rounded-xl bg-sip-dot/[0.08] border border-sip-dot/25 px-3.5 py-2.5"
        >
          <Ico icon={RotateCcw} size={14} class={SIP_ACCENT.icon} />
          <Text class="flex-1 text-[12px] leading-[18px] text-foreground">
            恢复已准备就绪，请关闭并重新打开 Sip 完成恢复。
          </Text>
        </View>
      </If>

      <If when={Boolean(errorText())}>
        <Text class="text-[12px] text-destructive">{errorText()}</Text>
      </If>

      <If
        when={(status()?.backups.length ?? 0) > 0}
        else={
          <View class="rounded-xl bg-secondary/50 px-3.5 py-3">
            <Text class="text-[12px] text-muted-foreground">
              将在应用升级前、首次云同步前和每日数据变化时自动保存，最多保留 10 份轻量核心数据。
            </Text>
          </View>
        }
      >
        <View class="gap-1.5">
          {(status()?.backups ?? []).map((entry) => (
            <View
              testID={`backup-row-${entry.id}`}
              class="flex-row items-center justify-between gap-3 rounded-xl border border-border/70 bg-secondary/35 px-3.5 py-2.5 hover:bg-accent/60"
            >
              <View class="flex-1 min-w-0 gap-0.5">
                <View class="flex-row items-center gap-2 flex-wrap">
                  <Text class="text-[12.5px] font-medium text-foreground">
                    {formatBackupTime(entry.createdAt)}
                  </Text>
                  <Text class="text-[11px] text-muted-foreground">
                    {backupReasonLabel(entry)}
                  </Text>
                </View>
                <Text class="text-[11.5px] text-muted-foreground line-clamp-1">
                  {formatBackupCounts(entry.counts)} · {formatBackupSize(entry.sizeBytes)}
                </Text>
              </View>
              <SipButton
                testID={`backup-restore-${entry.id}`}
                size="xs"
                variant="secondary"
                icon={RotateCcw}
                label="恢复到这版"
                disabled={restoring}
                onPress={() => pendingTarget.set(entry)}
              />
            </View>
          ))}
        </View>
      </If>

      <SipDialog
        open={() => Boolean(pendingTarget())}
        onClose={() => {
          if (!restoring()) pendingTarget.set(null);
        }}
        title="恢复历史备份"
        size="sm"
        closeDisabled={restoring}
      >
        <If when={pendingTarget()}>
          {(target) => (
            <View class="gap-4">
              <Text class="text-[13px] leading-[20px] text-foreground">
                {`确定恢复到「${formatBackupTime(target().createdAt)}（${backupReasonLabel(target())}）」吗？`}
              </Text>
              <Text class="text-[12px] leading-[19px] text-muted-foreground">
                恢复前会自动保存当前状态，随时可撤回。如已开启云同步，恢复后将临时暂停自动同步，避免云端数据立刻覆盖回来。
              </Text>
              <View class="flex-row items-center justify-end gap-2 pt-1">
                <SipButton
                  testID="backup-restore-cancel"
                  size="sm"
                  variant="secondary"
                  label="取消"
                  disabled={restoring}
                  onPress={() => pendingTarget.set(null)}
                />
                <SipButton
                  testID="backup-restore-confirm"
                  size="sm"
                  variant="primary"
                  icon={RotateCcw}
                  label={() => (restoring() ? "准备恢复…" : "确认恢复")}
                  loading={restoring}
                  onPress={() => void handleConfirmRestore()}
                />
              </View>
            </View>
          )}
        </If>
      </SipDialog>
    </View>
  );
}
