/**
 * [INPUT]: 平台决定是否挂载 SettingsSafariCard。两款 Chrome 扩展由 SettingsBrowserExtensions 提供，外部远程 MCP 由 SettingsMcpClientsCard 提供。
 * [OUTPUT]: 先展示 Sip Chrome、Mac 内置 Safari 和折叠的乔木剪藏，再展示 Anki、外部 MCP 服务、本机 MCP 与诊断。
 * [POS]: Mounted as Settings › 外部连接 inside SettingsView
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { platform, View } from "nsh";
import { SettingsSafariCard } from "./SettingsSafariCard";
import { SettingsAnkiCard } from "./SettingsAnkiCard";
import { SettingsBrainMcpSection } from "./SettingsBrainMcpPanel";
import { SettingsChromeCard, SettingsClipperCard } from "./SettingsBrowserExtensions";
import { SettingsMcpClientsCard } from "./SettingsMcpClientsCard";

export function SettingsIntegrationsPanel() {
  return (
    <View class="gap-5">
      <SettingsChromeCard />
      <If when={platform.os === "macos"}><SettingsSafariCard /></If>
      <SettingsClipperCard />
      <SettingsAnkiCard />
      <SettingsMcpClientsCard />
      <SettingsBrainMcpSection />
    </View>
  );
}
