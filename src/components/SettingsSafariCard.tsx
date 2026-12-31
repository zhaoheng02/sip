/**
 * [INPUT]: sipApi.safariExtension 查询 Safari。lifecycle 通知应用返回前台。
 * [OUTPUT]: 展示启用状态。由用户打开 Safari 设置完成授权。
 * [POS]: Mac 外部连接中排在 Sip Chrome 之后。不读取网站列表，不更改浏览器权限。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, effect, lifecycle, signal, Text, View } from "nsh";
import { sipApi, type SafariExtensionState } from "../api/client";
import { t } from "../utils/i18n";
import { SIP_ACCENT } from "../utils/tokens";
import { Compass, ExternalLink, Ico } from "./Icons";
import { SipButton } from "./SipButton";
import { settingAnchor } from "./SettingsJump";

export function SettingsSafariCard() {
  const state = signal<SafariExtensionState>("unknown");
  const opening = signal(false);
  const failed = signal(false);
  let disposed = false;
  let request = 0;
  cleanup(() => { disposed = true; });

  async function refresh() {
    const current = ++request;
    try {
      const result = await sipApi.safariExtension("status");
      if (disposed || current !== request) return;
      state.set(result.state);
      if (result.state === "enabled") failed.set(false);
    } catch {
      if (!disposed && current === request) state.set("unknown");
    }
  }

  let initial = true;
  effect(() => {
    const active = lifecycle() === "active";
    if (initial || active) void refresh();
    initial = false;
  });

  async function open() {
    if (opening()) return;
    opening.set(true);
    try {
      const result = await sipApi.safariExtension("preferences");
      if (!disposed) failed.set(result.state !== "opened");
    } catch {
      if (!disposed) failed.set(true);
    } finally {
      if (!disposed) opening.set(false);
    }
  }

  const description = () => {
    if (state() === "missing") return t("safariExtension.missing");
    if (failed()) return t("safariExtension.manual");
    return state() === "enabled" ? t("safariExtension.ready") : t("safariExtension.guide");
  };

  return (
    <View testID="settings-safari-card" ref={settingAnchor("safari")}
      class="rounded-2xl border border-border bg-card p-5 flex-row items-center flex-wrap gap-3">
      <View class="flex-1 min-w-[225px] gap-1.5">
        <View class="flex-row flex-wrap items-center gap-2">
          <Ico icon={Compass} size={15} class={SIP_ACCENT.icon} />
          <Text class="text-[15px] font-semibold text-foreground">{t("safariExtension.title")}</Text>
          <If when={state() === "enabled" || state() === "disabled"}>
            <Text testID="settings-safari-status" class="text-[12px] text-muted-foreground">
              {state() === "enabled" ? t("safariExtension.enabled") : t("safariExtension.disabled")}
            </Text>
          </If>
        </View>
        <Text class="text-[12.5px] leading-relaxed text-muted-foreground">{description()}</Text>
      </View>
      <If when={state() !== "missing"}>
        <SipButton testID="settings-safari-open" size="sm" variant="secondary" icon={ExternalLink}
          label={() => t("safariExtension.open")} loading={opening} onPress={open} />
      </If>
    </View>
  );
}
