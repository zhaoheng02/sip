/**
 * [INPUT]: marks.orange 对应商店图标。SettingsView 提供搜索落点。sipApi 提供本机端口和连接令牌。
 * [OUTPUT]: SettingsChromeCard 推荐 Sip。SettingsClipperCard 按需展开乔木剪藏。
 * [POS]: 两款扩展共用连接码格式。仅点击复制时写入剪贴板。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Clipboard, cleanup, Image, openUrl, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { marks } from "../store/appIcons";
import { navigateSettings, notify, settingsSubTab } from "../store/appStore";
import { t } from "../utils/i18n";
import { SIP_ACCENT } from "../utils/tokens";
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, Ico } from "./Icons";
import { settingAnchor } from "./SettingsJump";
import { SipButton } from "./SipButton";

const SIP_STORE_URL = "https://chromewebstore.google.com/detail/cfaabjcpibgdbmpnceiffbaicpkdgljk";
const CLIPPER_STORE_URL = "https://chromewebstore.google.com/detail/jniolfihillilkoajpnonlbkhfkiicoo";

function ConnectionCodeButton(props: { clipper?: boolean }) {
  const copying = signal(false);
  const copied = signal(false);
  let reset: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(reset));

  async function copyFallbackCode() {
    if (copying()) return;
    copying.set(true);
    try {
      const st = await sipApi.getMcpStatus();
      if (!st.running || !st.port || !st.token) {
        notify(t("browserExtension.unavailable"), "error");
        return;
      }
      const bridgeUrl = `http://127.0.0.1:${st.port}`;
      const code = `sip://connect?url=${encodeURIComponent(bridgeUrl)}&token=${encodeURIComponent(st.token)}`;
      await Clipboard.write({ text: code });
      copied.set(true);
      notify(props.clipper ? t("browserExtension.copiedNotice") : t("chromeExtension.copiedNotice"));
      clearTimeout(reset);
      reset = setTimeout(() => copied.set(false), 2200);
    } catch {
      notify(t("common.copyFailed"), "error");
    } finally {
      copying.set(false);
    }
  }

  return (
    <SipButton
      testID={props.clipper ? "clipper-card-copy-code" : "sip-chrome-copy-code"}
      label={() => copied() ? t("browserExtension.copied") : t("browserExtension.copy")}
      loadingLabel={t("browserExtension.copying")}
      loading={copying}
      size="sm"
      variant={() => copied() ? "success" : "ghost"}
      icon={copied() ? Check : Copy}
      onPress={() => void copyFallbackCode()}
    />
  );
}

export function SettingsChromeCard() {
  return (
    <View testID="settings-chrome-card" ref={settingAnchor("chrome")}
      class="rounded-2xl border border-border bg-card p-5 gap-3">
      <View class="flex-row flex-wrap items-center gap-2">
        <Image src={marks.orange} style={{ width: 24, height: 24 }} />
        <Text class="text-[15px] font-semibold text-foreground">{t("chromeExtension.title")}</Text>
        <View class="rounded-full bg-sip-dot/10 px-2 py-0.5">
          <Text class={`text-[11px] font-medium ${SIP_ACCENT.text}`}>{t("chromeExtension.badge")}</Text>
        </View>
      </View>
      <Text class="text-[13px] leading-relaxed text-foreground">{t("chromeExtension.description")}</Text>
      <View class="flex-row flex-wrap items-center gap-2">
        <SipButton testID="sip-chrome-open-store" size="sm" variant="accent" icon={ExternalLink}
          label={() => t("browserExtension.store")} onPress={() => void openUrl(SIP_STORE_URL)} />
        <ConnectionCodeButton />
      </View>
      <Text class="text-[12px] leading-relaxed text-muted-foreground">{t("chromeExtension.guide")}</Text>
    </View>
  );
}

export function SettingsClipperCard() {
  const expanded = () => settingsSubTab() === "clipper";
  return (
    <View testID="settings-clipper-card" ref={settingAnchor("clipper")}
      class="rounded-2xl border border-border bg-card">
      <View testID="clipper-toggle" role="button" accessibilityLabel={t("browserExtension.title")}
        accessibilityState={{ expanded: expanded() }} style={{ cursor: "pointer" }}
        class="flex-row items-center gap-2 px-5 py-4 rounded-2xl hover:bg-accent active:opacity-75"
        onPress={() => navigateSettings("integrations", expanded() ? "" : "clipper")}>
        <Ico icon={expanded() ? ChevronDown : ChevronRight} size={15} class="text-muted-foreground" />
        <Text class="flex-1 min-w-0 text-[14px] font-medium text-foreground">{t("browserExtension.title")}</Text>
        <Text class="text-[12px] text-muted-foreground">
          {expanded() ? t("browserExtension.collapse") : t("browserExtension.expand")}
        </Text>
      </View>
      <If when={expanded()}>
        <View class="px-5 pb-4 gap-3">
          <Text class="text-[12.5px] leading-relaxed text-muted-foreground">{t("browserExtension.connect")}</Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <SipButton testID="clipper-open-store" size="sm" variant="secondary" icon={ExternalLink}
              label={() => t("browserExtension.store")} onPress={() => void openUrl(CLIPPER_STORE_URL)} />
            <ConnectionCodeButton clipper />
          </View>
        </View>
      </If>
    </View>
  );
}
