/**
 * [INPUT]: depends on nsh primitives (If, signal, Text, View), sipApi, appStore (notify, unifiedSettings), SettingsJump.settingAnchor, SettingsPrimitives.SettingsSwitchRow, SipButton, Icons, i18n, formatRelativeTime, SIP_ACCENT
 * [OUTPUT]: exports SettingsMediaToolchainCard for viewing yt-dlp, JS runtime, and YouTube token helper status, toggling auto-updates, checking/installing updates, and repairing components with inline feedback
 * [POS]: Mounted in Settings -> General right below the Network & Proxy card
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { notify, unifiedSettings } from "../store/appStore";
import type { MediaToolchainStatus } from "../types";
import { formatRelativeTime } from "../utils/format";
import { t } from "../utils/i18n";
import { SIP_ACCENT } from "../utils/tokens";
import { AlertCircle, Check, Cpu, Download, Ico, RefreshCw, RotateCcw } from "./Icons";
import { settingAnchor } from "./SettingsJump";
import { SettingsSwitchRow } from "./SettingsPrimitives";
import { SipButton } from "./SipButton";

interface Feedback {
  ok: boolean;
  text: string;
}

export function SettingsMediaToolchainCard() {
  const status = signal<MediaToolchainStatus | null>(null);
  const loading = signal(true);
  const updating = signal(false);
  const repairing = signal(false);
  const savingAuto = signal(false);
  const feedback = signal<Feedback | null>(null);

  async function refresh() {
    loading.set(true);
    try {
      const next = await sipApi.getMediaToolchainStatus();
      status.set(next);
    } catch {
      // Keep last known status if query fails transiently
    } finally {
      loading.set(false);
    }
  }

  void refresh();

  const busy = () => updating() || repairing();
  const autoEnabled = () => {
    const st = status();
    if (st) return st.autoUpdate;
    const raw = unifiedSettings()?.subcast?.ytdlpAutoUpdate;
    return typeof raw === "boolean" ? raw : true;
  };

  function statusBadge(): { dot: string; text: string; label: string } {
    const st = status();
    if (!st) {
      return { dot: "bg-muted-foreground/50", text: "text-muted-foreground", label: "…" };
    }
    if (st.ytdlp.consecutiveFailures >= 2 || (st.ytdlp.lastResult === "error" && st.ytdlp.lastError)) {
      return {
        dot: "bg-red-500",
        text: "text-red-600 dark:text-red-400",
        label: t("mediaToolchain.statusError"),
      };
    }
    if (st.ytdlp.updateAvailable) {
      return {
        dot: "bg-amber-500",
        text: "text-amber-700 dark:text-amber-400",
        label: t("mediaToolchain.statusUpdateAvailable"),
      };
    }
    if (st.ytdlp.installed) {
      return {
        dot: "bg-emerald-500",
        text: "text-emerald-700 dark:text-emerald-400",
        label: t("mediaToolchain.statusReady"),
      };
    }
    return {
      dot: "bg-muted-foreground/50",
      text: "text-muted-foreground",
      label: t("mediaToolchain.statusOnDemand"),
    };
  }

  function sourceLabel(src?: string | null): string {
    if (src === "github") return t("mediaToolchain.sourceGithub");
    if (src === "mirror") return t("mediaToolchain.sourceMirror");
    return "";
  }

  function ytdlpSummary(): string {
    const st = status()?.ytdlp;
    if (!st) return "—";
    if (!st.installed) return t("mediaToolchain.notInstalled");
    const scope = st.managed ? t("mediaToolchain.managedTag") : t("mediaToolchain.systemTag");
    const ver = st.version || "—";
    const src = sourceLabel(st.source);
    return [ver, scope, src].filter(Boolean).join(" · ");
  }

  function jsSummary(): string {
    const js = status()?.jsRuntime;
    if (!js) return "—";
    if (!js.ready) return t("mediaToolchain.onDemandHint");
    const scope = js.managed ? t("mediaToolchain.managedTag") : t("mediaToolchain.systemTag");
    const label = js.kind || "js";
    return [js.version ? `${label} ${js.version}` : label, scope].join(" · ");
  }

  function potSummary(): string {
    const pot = status()?.potProvider;
    if (!pot) return "—";
    if (!pot.ready) return t("mediaToolchain.onDemandHint");
    return pot.version || t("mediaToolchain.statusReady");
  }

  function lastCheckedText(): string {
    const ts = status()?.ytdlp.lastCheckedAtMs;
    if (!ts) return t("mediaToolchain.neverChecked");
    return t("mediaToolchain.lastChecked", { time: formatRelativeTime(ts) });
  }

  async function runAction(repair: boolean) {
    if (busy()) return;
    if (repair) repairing.set(true);
    else updating.set(true);
    feedback.set(null);
    try {
      const res = await sipApi.updateMediaToolchain({
        manual: true,
        force: true,
        installIfMissing: true,
        repair,
      });
      status.set(res.status);
      const ver = res.currentVersion || res.status.ytdlp.version || "—";
      const text =
        res.action === "installed"
          ? t("mediaToolchain.installedVersion", { version: ver })
          : res.action === "updated" || res.companionUpdated
            ? t("mediaToolchain.updatedTo", { version: ver })
            : t("mediaToolchain.upToDate", { version: ver });
      feedback.set({ ok: true, text });
      notify(text);
    } catch (e) {
      const err = String(e);
      const text = t("mediaToolchain.updateFailed", { error: err });
      feedback.set({ ok: false, text });
      notify(text, "error");
      void refresh();
    } finally {
      updating.set(false);
      repairing.set(false);
    }
  }

  async function toggleAutoUpdate() {
    if (savingAuto()) return;
    const nextVal = !autoEnabled();
    savingAuto.set(true);
    try {
      const u = unifiedSettings();
      if (u) {
        const saved = await sipApi.saveSettings({
          sip: u.sip,
          subcast: {
            ...u.subcast,
            ytdlpAutoUpdate: nextVal,
          },
        });
        unifiedSettings.set(saved);
      }
      const st = status();
      if (st) {
        status.set({ ...st, autoUpdate: nextVal });
      }
    } catch (e) {
      notify(String(e), "error");
    } finally {
      savingAuto.set(false);
    }
  }

  const primaryUpdateBtn = () => (
    <If
      when={Boolean(status()?.ytdlp.installed)}
      else={
        <SipButton
          testID="media-toolchain-update-btn"
          size="sm"
          variant="primary"
          icon={Download}
          label={t("mediaToolchain.installNow")}
          loadingLabel={t("mediaToolchain.installing")}
          loading={updating}
          disabled={() => busy() && !updating()}
          onPress={() => void runAction(false)}
        />
      }
    >
      <SipButton
        testID="media-toolchain-update-btn"
        size="sm"
        variant="primary"
        icon={RefreshCw}
        label={t("mediaToolchain.checkUpdate")}
        loadingLabel={t("mediaToolchain.checking")}
        loading={updating}
        disabled={() => busy() && !updating()}
        onPress={() => void runAction(false)}
      />
    </If>
  );

  return (
    <View
      testID="settings-target-media-toolchain"
      ref={settingAnchor("media-toolchain")}
      class="rounded-2xl border border-border bg-card p-5 gap-4"
    >
      <View class="flex-row items-start justify-between gap-3">
        <View class="flex-1 min-w-0 gap-1">
          <View class="flex-row items-center gap-2">
            <Ico icon={Cpu} size={15} class={SIP_ACCENT.icon} />
            <Text class="text-[14px] font-semibold text-foreground">
              {t("mediaToolchain.title")}
            </Text>
          </View>
          <Text class="text-[12px] leading-[18px] text-muted-foreground">
            {t("mediaToolchain.desc")}
          </Text>
        </View>
        <View class="flex-row items-center gap-1.5 pt-0.5 shrink-0">
          <View class={`w-2 h-2 rounded-full ${statusBadge().dot}`} />
          <Text class={`text-[11.5px] font-medium ${statusBadge().text}`}>
            {statusBadge().label}
          </Text>
        </View>
      </View>

      <View class="rounded-xl bg-sidebar/60 px-3.5 py-2.5 gap-2">
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-[12px] text-muted-foreground">
            {t("mediaToolchain.ytdlpLabel")}
          </Text>
          <Text testID="media-toolchain-ytdlp-summary" class="text-[12px] font-mono text-foreground">
            {loading() && !status() ? "…" : ytdlpSummary()}
          </Text>
        </View>
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-[12px] text-muted-foreground">
            {t("mediaToolchain.jsRuntimeLabel")}
          </Text>
          <Text testID="media-toolchain-js-summary" class="text-[12px] font-mono text-foreground">
            {loading() && !status() ? "…" : jsSummary()}
          </Text>
        </View>
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-[12px] text-muted-foreground">
            {t("mediaToolchain.potLabel")}
          </Text>
          <Text testID="media-toolchain-pot-summary" class="text-[12px] font-mono text-foreground">
            {loading() && !status() ? "…" : potSummary()}
          </Text>
        </View>
      </View>

      <View class="rounded-xl border border-border bg-sidebar/40 overflow-hidden">
        <SettingsSwitchRow
          testID="media-toolchain-auto-update-switch"
          title={t("mediaToolchain.autoUpdateTitle")}
          desc={t("mediaToolchain.autoUpdateDesc")}
          checked={autoEnabled}
          onToggle={() => void toggleAutoUpdate()}
        />
      </View>

      <If when={Boolean(feedback())}>
        <View
          testID="media-toolchain-feedback"
          class={
            feedback()?.ok
              ? "flex-row items-center gap-2 rounded-xl bg-sidebar/60 border border-border px-3 py-2"
              : "flex-row items-center gap-2 rounded-xl bg-red-500/8 border border-red-500/20 px-3 py-2"
          }
        >
          <Ico
            icon={feedback()?.ok ? Check : AlertCircle}
            size={13}
            class={feedback()?.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}
          />
          <Text
            class={
              feedback()?.ok
                ? "text-[12px] text-foreground flex-1"
                : "text-[12px] text-red-600 dark:text-red-400 flex-1"
            }
          >
            {feedback()?.text}
          </Text>
        </View>
      </If>

      <If when={!feedback() && Boolean(status()?.ytdlp.lastError)}>
        <View class="flex-row items-center gap-2 rounded-xl bg-red-500/8 border border-red-500/20 px-3 py-2">
          <Ico icon={AlertCircle} size={13} class="text-red-500" />
          <Text class="text-[11.5px] text-red-600 dark:text-red-400 flex-1 line-clamp-2">
            {t("mediaToolchain.updateFailed", { error: status()?.ytdlp.lastError ?? "" })}
          </Text>
        </View>
      </If>

      <View class="flex-row items-center justify-between gap-3">
        <Text class="text-[11.5px] text-muted-foreground flex-1 min-w-0">
          {lastCheckedText()}
        </Text>
        <View class="flex-row items-center gap-2 shrink-0">
          <If when={Boolean(status()?.ytdlp.installed)}>
            <SipButton
              testID="media-toolchain-repair-btn"
              size="sm"
              variant="secondary"
              icon={RotateCcw}
              label={t("mediaToolchain.repair")}
              loadingLabel={t("mediaToolchain.repairing")}
              loading={repairing}
              disabled={() => busy() && !repairing()}
              onPress={() => void runAction(true)}
            />
          </If>
          {primaryUpdateBtn()}
        </View>
      </View>
    </View>
  );
}
