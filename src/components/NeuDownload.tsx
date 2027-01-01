/**
 * [INPUT]: sipApi 报告下载状态。ttsCatalog 保存已校验的本机声音。
 * [OUTPUT]: 按缓存大小估算需补齐的文件量，同步本机安装状态。支持一键下载、暂停续传、失败重试与可选文件导入。
 * [POS]: 设置和朗读弹窗共享进度。关闭弹窗后仍保存用户选择。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { unifiedSettings, notify } from "../store/appStore";
import { t } from "../utils/i18n";
import { findTtsPreset, persistTtsProfile, ttsVoiceId } from "../utils/ttsCatalog";

const phase = signal("idle");
const percent = signal(0);
const busy = () => ["downloading", "verifying", "cancelling"].includes(phase());
const choice = () => JSON.stringify([unifiedSettings()?.subcast.ttsEngine, unifiedSettings()?.subcast.ttsVoice]);

async function install() {
  if (busy()) return;
  const initial = choice();
  phase.set("downloading");
  percent.set(0);
  try {
    let job = await sipApi.neuTransfer("download");
    while (["downloading", "verifying", "cancelling"].includes(job.phase)) {
      phase.set(job.phase);
      percent.set(Math.floor(job.received * 100 / job.total));
      await new Promise(resolve => setTimeout(resolve, 500));
      job = await sipApi.neuTransfer("status");
    }
    if (job.phase !== "done") {
      phase.set(job.phase);
      return;
    }
    const settings = await sipApi.getSettings();
    const preset = settings.ttsPresets.find(p => p.id === "neutts");
    if (!preset) throw new Error("neutts");
    const current = unifiedSettings();
    if (!current) return;
    const activate = initial === choice();
    unifiedSettings.set({ ...current, neuttsInstalled: settings.neuttsInstalled, ttsPresets: settings.ttsPresets });
    if (!activate) return;
    const services = current.subcast.ttsServices as Record<string, {voice?: string}> | undefined;
    const voice = ttsVoiceId("neutts", services?.neutts?.voice || preset.voice);
    await persistTtsProfile({engine:"neutts", voice, protocol:preset.protocol, model:preset.model});
    return voice;
  } catch {
    phase.set("failed");
    notify(t("neu.error"), "error");
  } finally {
    if (busy()) phase.set("idle");
  }
}

export function NeuDownload(props: { manual?: () => Promise<void>; enabled: (voice: string) => void }) {
  let visible = true;
  cleanup(() => { visible = false; });
  async function press() {
    if (phase() === "downloading") {
      try { await sipApi.neuTransfer("cancel"); }
      catch { notify(t("neu.error"), "error"); }
      return;
    }
    const voice = await install();
    if (visible && voice) props.enabled(voice);
  }
  const downloadLabel = () => {
    const cached = unifiedSettings()?.neuttsCachedBytes ?? 0;
    return cached > 0 ? t("neu.complete", { mb: Math.ceil((94_998_216 - cached) / 1e6) }) : t("neu.download");
  };
  const title = () => phase() === "downloading" ? t("neu.pause") + " · " + percent() + "%"
    : phase() === "verifying" ? t("neu.verify")
    : phase() === "cancelling" ? t("neu.pause") + "…"
    : phase() === "cancelled" ? t("neu.resume") : downloadLabel();
  return <If when={!!unifiedSettings()?.neuttsSupported && !findTtsPreset("neutts")}>
    <View class="gap-1">
      <View class="flex-row flex-wrap items-center gap-2">
        <View testID="neu-download" role="button" onPress={() => void press()} class="rounded-lg bg-sidebar px-3 py-2 hover:bg-accent">
          <Text class="text-sm text-primary">{title()}</Text>
        </View>
        <If when={!!props.manual && !busy()}>
          <View role="button" onPress={() => void props.manual?.()} class="py-2">
            <Text class="text-xs text-muted-foreground">{t("neu.import")}</Text>
          </View>
        </If>
      </View>
      <If when={phase() === "failed"}><Text class="text-xs text-muted-foreground">{t("neu.error")}</Text></If>
    </View>
  </If>;
}
