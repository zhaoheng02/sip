/**
 * [INPUT]: 依赖 store/macosInstall 状态与动作、utils/macosInstall 判定函数、i18n 的 t、SipDialog / SipDialogFooter、SipButton 及 Icons。
 * [OUTPUT]: 导出 MacosInstallDialog，在 macOS 从安装磁盘或只读位置启动时提供一键移入「应用程序」并重启或手动打开目录入口。
 * [POS]: 挂载在 SipShell 全局弹窗层。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Text, View } from "nsh";
import {
  dismissMacosInstallPrompt,
  macosInstallError,
  macosInstallMoving,
  macosInstallPromptOpen,
  macosInstallStatus,
  moveMacosAppToApplications,
  openMacosApplicationsFolder,
} from "../store/macosInstall";
import { t } from "../utils/i18n";
import {
  macosInstallBodyKey,
  macosInstallReplaceKind,
} from "../utils/macosInstall";
import { AlertCircle, FolderOpen, Ico } from "./Icons";
import { SipButton } from "./SipButton";
import { SipDialog, SipDialogFooter } from "./SipDialog";

export function MacosInstallDialog() {
  return (
    <If when={() => macosInstallPromptOpen() && Boolean(macosInstallStatus()?.needsMove)}>
      {() => {
        const status = () => macosInstallStatus()!;
        const replaceKind = () => macosInstallReplaceKind(status());

        return (
          <SipDialog
            open={() => macosInstallPromptOpen() && Boolean(macosInstallStatus()?.needsMove)}
            onClose={dismissMacosInstallPrompt}
            closeDisabled={macosInstallMoving}
            size="sm"
            title={() => t("macInstall.title")}
            testID="macos-install-dialog"
          >
            <View class="p-5 gap-3">
              <Text class="text-[13px] leading-[20px] text-foreground">
                {() => t(macosInstallBodyKey(status().reason))}
              </Text>

              <If when={() => replaceKind() !== "none"}>
                <View class="rounded-xl border border-border bg-sidebar/70 px-3.5 py-2.5">
                  <Text class="text-[12px] leading-[18px] text-muted-foreground">
                    {() => {
                      const s = status();
                      const existing = s.existingTargetVersion ?? "";
                      if (replaceKind() === "different") {
                        return t("macInstall.replaceVersion", {
                          existing,
                          current: s.currentVersion ?? "",
                        });
                      }
                      return t("macInstall.replaceSame", { existing });
                    }}
                  </Text>
                </View>
              </If>

              <If when={() => status().canAutoMove && Boolean(status().targetDir) && status().targetDir !== "/Applications"}>
                <Text class="text-[11.5px] leading-[17px] text-muted-foreground">
                  {() => status().targetPath ?? status().targetDir ?? ""}
                </Text>
              </If>

              <If when={() => !status().canAutoMove}>
                <Text class="text-[12px] leading-[18px] text-muted-foreground">
                  {() => t("macInstall.manualHint")}
                </Text>
              </If>

              <If when={() => Boolean(macosInstallError())}>
                <View class="flex-row items-start gap-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 px-3 py-2">
                  <Ico
                    icon={AlertCircle}
                    size={14}
                    class="text-red-600 dark:text-red-400 shrink-0 mt-0.5"
                  />
                  <Text class="text-[12px] leading-[18px] text-red-800 dark:text-red-200 flex-1">
                    {() => macosInstallError() ?? ""}
                  </Text>
                </View>
              </If>
            </View>

            <SipDialogFooter
              right={
                <View class="flex-row items-center gap-2">
                  <SipButton
                    testID="macos-install-later-btn"
                    size="sm"
                    variant="secondary"
                    label={() => t("macInstall.later")}
                    disabled={macosInstallMoving}
                    onPress={dismissMacosInstallPrompt}
                  />
                  <If
                    when={() => status().canAutoMove}
                    else={
                      <SipButton
                        testID="macos-install-open-apps-btn"
                        size="sm"
                        variant="primary"
                        icon={FolderOpen}
                        label={() => t("macInstall.openBtn")}
                        onPress={() => void openMacosApplicationsFolder()}
                      />
                    }
                  >
                    <SipButton
                      testID="macos-install-move-btn"
                      size="sm"
                      variant="primary"
                      loading={macosInstallMoving}
                      loadingLabel={t("macInstall.moving")}
                      safetyTimeoutMs={0}
                      label={() => t("macInstall.moveBtn")}
                      onPress={() => void moveMacosAppToApplications()}
                    />
                  </If>
                </View>
              }
            />
          </SipDialog>
        );
      }}
    </If>
  );
}
