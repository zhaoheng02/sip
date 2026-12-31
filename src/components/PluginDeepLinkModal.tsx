/**
 * [INPUT]: pluginStore (pendingPluginDeepLink, loadPluginMarketplace, openPluginSettings, upsertInstalledLocal), sipApi (previewCommunityPlugin, installCommunityPlugin, addPluginRegistry, refreshPluginRegistries), notify, SipDialog, SipButton, Icons
 * [OUTPUT]: exports PluginDeepLinkModal — handles sip://install-plugin and sip://add-registry deep links with full Permissions Audit, SHA-256 verification, explicit consent, and seamless handoff to PluginSettingsModal
 * [POS]: Global modal mounted inside SipShell alongside PluginSettingsModal
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { effect, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { notify, selectChannel } from "../store/appStore";
import {
  loadPluginMarketplace,
  marketplaceTab,
  openPluginSettings,
  pendingPluginDeepLink,
  upsertInstalledLocal,
} from "../store/pluginStore";
import type { PluginValidationReport } from "../types";
import { t } from "../utils/i18n";
import { AlertCircle, Blocks, CheckCircle2, Globe, Ico } from "./Icons";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";

function runtimeLabel(runtime?: string): string {
  if (runtime === "recipe") return t("plugins.tierRecipe");
  if (runtime === "cli-json") return t("plugins.tierCli");
  return t("plugins.tierSandbox");
}

export function PluginDeepLinkModal() {
  const previewLoading = signal(false);
  const previewError = signal<string | null>(null);
  const report = signal<PluginValidationReport | null>(null);
  const confirming = signal(false);
  const actionError = signal<string | null>(null);
  let seq = 0;

  effect(() => {
    const req = pendingPluginDeepLink();
    const mySeq = ++seq;
    report.set(null);
    previewError.set(null);
    actionError.set(null);
    confirming.set(false);
    if (!req || req.kind !== "install") {
      previewLoading.set(false);
      return;
    }
    previewLoading.set(true);
    void sipApi
      .previewCommunityPlugin({
        pluginId: req.pluginId,
        manifestUrl: req.manifestUrl,
        expectedSha256: req.sha256,
      })
      .then((res) => {
        if (mySeq !== seq) return;
        report.set(res);
      })
      .catch((err) => {
        if (mySeq !== seq) return;
        previewError.set(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (mySeq === seq) previewLoading.set(false);
      });
  });

  function closeModal() {
    if (confirming()) return;
    seq++;
    pendingPluginDeepLink.set(null);
  }

  async function confirmInstall() {
    const req = pendingPluginDeepLink();
    if (!req || req.kind !== "install" || confirming()) return;
    confirming.set(true);
    actionError.set(null);
    try {
      const inst = await sipApi.installCommunityPlugin({
        pluginId: req.pluginId,
        manifestUrl: req.manifestUrl,
        expectedSha256: req.sha256,
        consentAndEnable: true,
      });
      upsertInstalledLocal(inst);
      await loadPluginMarketplace();
      pendingPluginDeepLink.set(null);
      marketplaceTab.set("installed");
      void selectChannel({
        mode: "plugins",
        tab: "installed",
        label: t("plugins.title"),
      });
      notify(`已安装：${inst.manifest.name}`);
      if (inst.manifest.settingsSchema.length > 0) {
        openPluginSettings(inst, { modal: true });
      }
    } catch (err) {
      actionError.set(err instanceof Error ? err.message : String(err));
    } finally {
      confirming.set(false);
    }
  }

  async function confirmAddRegistry() {
    const req = pendingPluginDeepLink();
    if (!req || req.kind !== "registry" || confirming()) return;
    confirming.set(true);
    actionError.set(null);
    try {
      await sipApi.addPluginRegistry({ name: req.name ?? "", url: req.url });
      await sipApi.refreshPluginRegistries().catch(() => {});
      await loadPluginMarketplace();
      pendingPluginDeepLink.set(null);
      notify("已添加插件源");
    } catch (err) {
      actionError.set(err instanceof Error ? err.message : String(err));
    } finally {
      confirming.set(false);
    }
  }

  return (
    <If when={pendingPluginDeepLink() !== null}>
      {(() => {
        const req = pendingPluginDeepLink()!;
        if (req.kind === "registry") {
          return (
            <SipDialog
              open={true}
              onClose={closeModal}
              closeDisabled={() => confirming()}
              testID="plugin-deeplink-registry-dialog"
              width={500}
              title="添加社区插件源"
              subtitle={req.name || req.url}
            >
              <View class="gap-3">
                <View class="flex-row items-center gap-2 rounded-xl bg-muted/60 p-3.5">
                  <Ico icon={Globe} size={15} class="text-muted-foreground" />
                  <Text class="flex-1 text-[12.5px] text-foreground line-clamp-2">{req.url}</Text>
                </View>
                <Text class="text-[12px] text-muted-foreground leading-relaxed">
                  {t("plugins.perms.liability")}
                </Text>
                <If when={actionError() !== null}>
                  <Text class="text-[12px] text-destructive">{actionError()}</Text>
                </If>
                <View class="flex-row justify-end gap-2 pt-2 border-t border-border">
                  <SipButton variant="ghost" label="取消" disabled={() => confirming()} onPress={closeModal} />
                  <SipButton
                    testID="plugin-deeplink-confirm-registry-btn"
                    variant="primary"
                    loading={() => confirming()}
                    label={() => (confirming() ? t("plugins.registries.adding") : t("plugins.registries.add"))}
                    onPress={() => void confirmAddRegistry()}
                  />
                </View>
              </View>
            </SipDialog>
          );
        }

        const m = () => report()?.manifest ?? null;
        return (
          <SipDialog
            open={true}
            onClose={closeModal}
            closeDisabled={() => confirming()}
            testID="plugin-deeplink-dialog"
            width={540}
            title={() => (m() ? `安装 ${m()!.name} v${m()!.version}` : "准备安装社区插件")}
            subtitle={() => (m() ? `${m()!.author} · ${m()!.license || "MIT"}` : (req.pluginId ?? req.manifestUrl ?? ""))}
          >
            <View class="gap-4">
              <If when={previewLoading()}>
                <View class="rounded-xl bg-muted/50 p-4 flex-row items-center gap-2.5">
                  <Ico icon={Blocks} size={15} class="text-muted-foreground" />
                  <Text class="text-[13px] text-muted-foreground">正在拉取插件清单并校验 SHA-256 与安全规则…</Text>
                </View>
              </If>

              <If when={previewError() !== null}>
                <View class="rounded-xl bg-destructive/10 p-4 flex-row items-start gap-2.5">
                  <Ico icon={AlertCircle} size={15} class="text-destructive" />
                  <Text class="flex-1 text-[12.5px] text-destructive">{previewError()}</Text>
                </View>
              </If>

              <If when={report() !== null && m() !== null}>
                <View class="gap-3">
                  <Text class="text-[13px] text-foreground leading-relaxed">
                    {m()!.description || m()!.tagline}
                  </Text>

                  <View class="rounded-xl bg-muted/60 p-4 gap-1.5">
                    <View class="flex-row items-center gap-1.5">
                      <Ico
                        icon={report()!.valid ? CheckCircle2 : AlertCircle}
                        size={14}
                        class={report()!.valid ? "text-emerald-600" : "text-destructive"}
                      />
                      <Text class="text-[12.5px] font-semibold text-foreground">{t("plugins.perms.title")}</Text>
                    </View>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("plugins.perms.runtime")}：{runtimeLabel(m()!.runtime)}
                    </Text>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("plugins.perms.domains")}：
                      {m()!.permissions.domains.length > 0
                        ? m()!.permissions.domains.join(", ")
                        : t("plugins.perms.domainsNone")}
                    </Text>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("plugins.perms.localNet")}：
                      {m()!.permissions.localNetwork ? t("plugins.perms.localNetYes") : t("plugins.perms.localNetNo")}
                    </Text>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("plugins.perms.fs")}：
                      {m()!.permissions.fs === "user-picked-dir" ? t("plugins.perms.fsPicked") : t("plugins.perms.fsNone")}
                    </Text>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("plugins.perms.sha")}：{report()!.sha256.slice(0, 18)}…
                    </Text>
                    <Text class="text-[11.5px] text-muted-foreground pt-1">{t("plugins.perms.liability")}</Text>
                  </View>

                  <If when={!report()!.valid}>
                    <View class="rounded-xl bg-destructive/10 p-3 gap-1">
                      <Each of={report()!.errors}>
                        {(err) => <Text class="text-[12px] text-destructive">• {err()}</Text>}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>

              <If when={actionError() !== null}>
                <Text class="text-[12px] text-destructive">{actionError()}</Text>
              </If>

              <View class="flex-row justify-end gap-2 pt-2 border-t border-border">
                <SipButton variant="ghost" label="取消" disabled={() => confirming()} onPress={closeModal} />
                <SipButton
                  testID="plugin-deeplink-confirm-btn"
                  variant="primary"
                  loading={() => confirming()}
                  disabled={() => previewLoading() || !report()?.valid}
                  label={() => (confirming() ? t("plugins.installing") : "确认并安装")}
                  onPress={() => void confirmInstall()}
                />
              </View>
            </View>
          </SipDialog>
        );
      })()}
    </If>
  );
}
