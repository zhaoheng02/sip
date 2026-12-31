/**
 * [INPUT]: pluginStore (pluginSettingsTarget, pluginDisplayName), PluginSettingsForm, SipDialog
 * [OUTPUT]: exports PluginSettingsModal — thin initial-setup modal wrapper rendering the redesigned inset-grouped PluginSettingsForm without remounting on settings save
 * [POS]: Used only for first-time install setup or standalone fixtures; regular settings open dedicated per-plugin pages inside SettingsView
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { pluginDisplayName, pluginSettingsTarget } from "../store/pluginStore";
import { PluginSettingsForm } from "./PluginSettingsForm";
import { SipDialog } from "./SipDialog";

export function PluginSettingsModal() {
  return (
    <If when={pluginSettingsTarget() !== null}>
      <SipDialog
        open={true}
        onClose={() => pluginSettingsTarget.set(null)}
        testID="plugin-settings-dialog"
        width={560}
        title={pluginSettingsTarget() ? pluginDisplayName(pluginSettingsTarget()!) : ""}
        subtitle={
          pluginSettingsTarget()
            ? `v${pluginSettingsTarget()!.manifest.version} · ${pluginSettingsTarget()!.manifest.author}`
            : ""
        }
      >
        <PluginSettingsForm
          plugin={() => pluginSettingsTarget()!}
          mode="modal"
          onCloseModal={() => pluginSettingsTarget.set(null)}
        />
      </SipDialog>
    </If>
  );
}
