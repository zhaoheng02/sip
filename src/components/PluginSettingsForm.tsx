/**
 * [INPUT]: PluginArtwork 绘制用户所选插件图标。pluginStore (upsertInstalledLocal, pluginDisplayName, supportsSidebarPin, isPluginShownInSidebar, PLUGIN_SIDEBAR_VISIBLE_KEY, PLUGIN_SIDEBAR_NAME_KEY, canLaunchPluginDirectly, openPluginCatalog), comicStore (openComicBrowser), sipApi (savePluginSettings, testCommunityPlugin, pluginSettingOptions, pickLocalFolder, discoverObsidianVaults, toggleCommunityPlugin, uninstallCommunityPlugin), SipButton, SipChrome (SipSegmentedControl, SipIconButton), SipMotion (SipSwitch), Popup, SipDialog, Icons
 * [OUTPUT]: exports PluginSettingsForm (Apple HIG / Sip inset-grouped settings form usable in both dedicated SettingsView page and initial-setup modal) 与插件图标选择器
 * [POS]: Shared settings renderer powering every installed plugin's dedicated Settings page and PluginSettingsModal
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { PluginPortrait, PluginIconPicker, defaultPluginIcon } from "./PluginArtwork";
import { effect, openUrl, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import { notify, selectChannel } from "../store/appStore";
import { openComicBrowser } from "../store/comicStore";
import {
  canLaunchPluginDirectly,
  isPluginShownInSidebar,
  loadPluginMarketplace,
  openPluginCatalog,
  PLUGIN_SIDEBAR_NAME_KEY,
  PLUGIN_SIDEBAR_VISIBLE_KEY,
  pluginDisplayName,
  pluginIcon,
  PLUGIN_ICON_KEY,
  pluginSafeMode,
  supportsSidebarPin,
  upsertInstalledLocal,
} from "../store/pluginStore";
import type {
  InstalledPluginV2,
  PluginSettingFieldSpec,
  PluginSettingOption,
} from "../types";
import { t } from "../utils/i18n";
import { SIP_ACCENT } from "../utils/tokens";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FolderOpen,
  Ico,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "./Icons";
import { Popup, popupAnchor, SipPopoverCard } from "./Popup";
import { SipButton } from "./SipButton";
import { SipIconButton, SipSegmentedControl } from "./SipChrome";
import { SipDialog } from "./SipDialog";
import { SipSwitch } from "./SipMotion";

function isVaultDirectoryField(pluginId: string, field: PluginSettingFieldSpec): boolean {
  if (field.kind !== "directory") return false;
  const hay = `${pluginId} ${field.key} ${field.label}`.toLowerCase();
  return hay.includes("obsidian") || hay.includes("vault");
}

function shouldUseSegmented(options: PluginSettingOption[]): boolean {
  return (
    options.length >= 2 &&
    options.length <= 3 &&
    options.every((o) => (o.label || "").trim().length <= 8)
  );
}

function SelectDropdownControl(props: {
  field: PluginSettingFieldSpec;
  options: () => PluginSettingOption[];
  value: () => string;
  onSelect: (value: string) => void;
  refreshing?: () => boolean;
  onRefresh?: () => void;
}) {
  const open = signal(false);
  const anchor = popupAnchor();
  const activeLabel = () => {
    const cur = props.value();
    const hit = props.options().find((o) => o.value === cur);
    return hit?.label || cur || t("plugins.settingsPage.selectPlaceholder");
  };

  return (
    <View class="flex-row items-center gap-1.5 shrink-0">
      <View ref={anchor.ref}>
        <View
          testID={`plugin-select-${props.field.key}`}
          role="button"
          onPress={() => open.update((v) => !v)}
          style={{ cursor: "pointer", minWidth: 148, maxWidth: 260, borderCurve: "continuous" }}
          class="flex-row items-center justify-between gap-2 px-3 py-1.5 rounded-lg border border-border bg-background hover:bg-accent/50 active:opacity-80"
        >
          <Text class="text-[12.5px] font-medium text-foreground line-clamp-1">
            {activeLabel()}
          </Text>
          <Ico icon={ChevronDown} size={13} class="text-muted-foreground shrink-0" />
        </View>
      </View>
      <If when={open()}>
        <Popup anchor={anchor} align="end" close={() => open.set(false)}>
          <SipPopoverCard class="p-1.5 gap-0.5" style={{ minWidth: 210, maxWidth: 320 }}>
            <Scroll style={{ maxHeight: 280 }}>
              <View class="gap-0.5">
                <Each of={props.options()}>
                  {(opt) => {
                    const selected = () => props.value() === opt().value;
                    return (
                      <View
                        testID={`plugin-select-opt-${props.field.key}-${opt().value}`}
                        role="button"
                        onPress={() => {
                          props.onSelect(opt().value);
                          open.set(false);
                        }}
                        style={{ cursor: "pointer", borderCurve: "continuous" }}
                        class={`flex-row items-center justify-between gap-2.5 px-2.5 py-2 rounded-lg ${
                          selected() ? "bg-accent" : "hover:bg-accent/55"
                        }`}
                      >
                        <Text
                          class={`text-[12.5px] flex-1 min-w-0 line-clamp-1 ${
                            selected() ? "font-semibold text-foreground" : "text-foreground/85"
                          }`}
                        >
                          {opt().label}
                        </Text>
                        <If when={selected()}>
                          <Ico icon={Check} size={13} class={SIP_ACCENT.icon} />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </SipPopoverCard>
        </Popup>
      </If>
      <If when={Boolean(props.field.dynamicOptionsAction && props.onRefresh)}>
        <SipIconButton
          testID={`plugin-refresh-options-${props.field.key}`}
          icon={RefreshCw}
          tooltip={
            props.refreshing?.()
              ? t("plugins.settings.refreshingOptions")
              : t("plugins.settings.refreshOptions")
          }
          disabled={() => Boolean(props.refreshing?.())}
          onPress={() => props.onRefresh?.()}
        />
      </If>
    </View>
  );
}

export function PluginSettingsForm(props: {
  plugin: () => InstalledPluginV2;
  mode: "page" | "modal";
  onCloseModal?: () => void;
  onSaved?: (updated: InstalledPluginV2) => void;
  onUninstalled?: () => void;
}) {
  const formValues = signal<Record<string, unknown>>({});
  const secretDrafts = signal<Record<string, string>>({});
  const saving = signal(false);
  const testing = signal(false);
  const togglingEnabled = signal(false);
  const testResult = signal<{ ok: boolean; text: string; logs: string[] } | null>(null);
  const saveOkText = signal<string | null>(null);
  const validationError = signal<string | null>(null);
  const discoveredVaults = signal<Array<{ name: string; path: string }>>([]);
  const discoveringVaults = signal(false);
  const dynamicOptions = signal<Record<string, PluginSettingOption[]>>({});
  const refreshingOptionKey = signal<string | null>(null);
  const tagDrafts = signal<Record<string, string>>({});
  const uninstallOpen = signal(false);
  const uninstallBusy = signal(false);
  let vaultReqSeq = 0;
  let lastInitPluginId = "";

  effect(() => {
    const target = props.plugin();
    if (target.manifest.id === lastInitPluginId) return;
    lastInitPluginId = target.manifest.id;
    const mySeq = ++vaultReqSeq;
    const init: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(target.settings ?? {})) {
      if (k.startsWith("_")) init[k] = v;
    }
    if (supportsSidebarPin(target) && typeof init[PLUGIN_SIDEBAR_VISIBLE_KEY] !== "boolean") {
      init[PLUGIN_SIDEBAR_VISIBLE_KEY] = isPluginShownInSidebar(target);
    }
    let wantsVaultDiscovery = false;
    for (const field of target.manifest.settingsSchema) {
      if (isVaultDirectoryField(target.manifest.id, field)) {
        wantsVaultDiscovery = true;
      }
      if (field.kind === "secret") continue;
      if (field.key in target.settings) {
        init[field.key] = target.settings[field.key];
      } else if (field.default !== undefined) {
        init[field.key] = field.default;
      } else if (field.kind === "boolean") {
        init[field.key] = false;
      } else if (field.kind === "multi-select" || field.kind === "tags") {
        init[field.key] = [];
      } else {
        init[field.key] = "";
      }
    }
    formValues.set(init);
    secretDrafts.set({});
    dynamicOptions.set({});
    refreshingOptionKey.set(null);
    tagDrafts.set({});
    testResult.set(null);
    saveOkText.set(null);
    validationError.set(null);
    discoveredVaults.set([]);

    if (wantsVaultDiscovery) {
      discoveringVaults.set(true);
      void sipApi
        .discoverObsidianVaults()
        .then((res) => {
          if (mySeq !== vaultReqSeq) return;
          const seen = new Set<string>();
          const list: Array<{ name: string; path: string }> = [];
          for (const v of res.vaults ?? []) {
            const p = (v.path ?? "").trim();
            if (!p || seen.has(p)) continue;
            seen.add(p);
            list.push({ name: v.name || p, path: p });
          }
          discoveredVaults.set(list);
        })
        .catch(() => {
          if (mySeq === vaultReqSeq) discoveredVaults.set([]);
        })
        .finally(() => {
          if (mySeq === vaultReqSeq) discoveringVaults.set(false);
        });
    } else {
      discoveringVaults.set(false);
    }
  });

  function updateField(key: string, value: unknown) {
    formValues.update((prev) => ({ ...prev, [key]: value }));
    saveOkText.set(null);
    validationError.set(null);
  }

  function updateSecret(key: string, value: string) {
    secretDrafts.update((prev) => ({ ...prev, [key]: value }));
    saveOkText.set(null);
    validationError.set(null);
  }

  function stringArrayValue(key: string): string[] {
    const raw = formValues()[key];
    if (!Array.isArray(raw)) return [];
    return raw.map((v) => String(v ?? "").trim()).filter(Boolean);
  }

  function toggleMultiSelectOption(key: string, value: string) {
    const cur = stringArrayValue(key);
    const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
    updateField(key, next);
  }

  function addTagValue(key: string) {
    const draft = (tagDrafts()[key] ?? "").trim();
    if (!draft) return;
    const cur = stringArrayValue(key);
    if (!cur.includes(draft)) {
      updateField(key, [...cur, draft]);
    }
    tagDrafts.update((prev) => ({ ...prev, [key]: "" }));
  }

  function removeTagValue(key: string, value: string) {
    updateField(
      key,
      stringArrayValue(key).filter((v) => v !== value),
    );
  }

  function fieldOptions(field: PluginSettingFieldSpec): PluginSettingOption[] {
    return dynamicOptions()[field.key] ?? field.options ?? [];
  }

  async function refreshDynamicOptions(field: PluginSettingFieldSpec) {
    const target = props.plugin();
    if (!field.dynamicOptionsAction || refreshingOptionKey()) return;
    refreshingOptionKey.set(field.key);
    try {
      const res = await sipApi.pluginSettingOptions({
        id: target.manifest.id,
        pluginId: target.manifest.id,
        fieldKey: field.key,
        action: field.dynamicOptionsAction,
        settings: formValues(),
      });
      const rawOpts = Array.isArray(res.data?.options) ? res.data.options : [];
      const parsed: PluginSettingOption[] = rawOpts
        .map((item) => {
          if (typeof item === "string") return { value: item, label: item };
          if (item && typeof item === "object") {
            const obj = item as Record<string, unknown>;
            const value = String(obj.value ?? obj.id ?? "").trim();
            const label = String(obj.label ?? obj.name ?? value).trim();
            if (value) return { value, label };
          }
          return null;
        })
        .filter((x): x is PluginSettingOption => x !== null);
      dynamicOptions.update((prev) => ({ ...prev, [field.key]: parsed }));
      notify(t("plugins.settings.optionsRefreshed", { count: parsed.length }));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
    } finally {
      refreshingOptionKey.set(null);
    }
  }

  async function pickDirectory(field: PluginSettingFieldSpec) {
    try {
      const picked = await sipApi.pickLocalFolder(field.label);
      if (picked.path) {
        updateField(field.key, picked.path);
      }
    } catch (e) {
      notify(String(e), "error");
    }
  }

  function validateRequiredFields(): string | null {
    const target = props.plugin();
    for (const field of target.manifest.settingsSchema) {
      if (!field.required) continue;
      if (field.kind === "secret") {
        const hasDraft = Boolean((secretDrafts()[field.key] ?? "").trim());
        const hasSaved = target.configuredSecrets.includes(field.key);
        if (!hasDraft && !hasSaved) {
          return t("plugins.settings.requiredField", { label: field.label });
        }
      } else if (field.kind === "multi-select" || field.kind === "tags") {
        if (stringArrayValue(field.key).length === 0) {
          return t("plugins.settings.requiredField", { label: field.label });
        }
      } else {
        const raw = formValues()[field.key];
        if (typeof raw !== "boolean" && !String(raw ?? "").trim()) {
          return t("plugins.settings.requiredField", { label: field.label });
        }
      }
    }
    return null;
  }

  async function persist(opts: { closeOnSuccess: boolean }): Promise<boolean> {
    const target = props.plugin();
    const err = validateRequiredFields();
    if (err) {
      validationError.set(err);
      return false;
    }
    saving.set(true);
    saveOkText.set(null);
    validationError.set(null);
    try {
      const nonEmptySecrets: Record<string, string> = {};
      for (const [k, v] of Object.entries(secretDrafts())) {
        if (v.trim()) nonEmptySecrets[k] = v.trim();
      }
      const updated = await sipApi.savePluginSettings(
        target.manifest.id,
        formValues(),
        nonEmptySecrets,
      );
      upsertInstalledLocal(updated);
      secretDrafts.set({});
      props.onSaved?.(updated);
      if (opts.closeOnSuccess) {
        props.onCloseModal?.();
        notify(t("plugins.settingsPage.saved"));
      } else {
        saveOkText.set(t("plugins.settingsPage.saved"));
      }
      return true;
    } catch (e) {
      notify(String(e), "error");
      return false;
    } finally {
      saving.set(false);
    }
  }

  async function runTest() {
    const target = props.plugin();
    if (testing()) return;
    const saved = await persist({ closeOnSuccess: false });
    if (!saved) return;
    testing.set(true);
    testResult.set(null);
    try {
      const res = await sipApi.testCommunityPlugin(target.manifest.id);
      const msg =
        typeof res.data?.message === "string"
          ? res.data.message
          : t("plugins.settings.testOk", { ms: res.elapsedMs });
      testResult.set({ ok: true, text: msg, logs: res.logs });
    } catch (e) {
      testResult.set({
        ok: false,
        text: t("plugins.settings.testFail", {
          error: e instanceof Error ? e.message : String(e),
        }),
        logs: [],
      });
    } finally {
      testing.set(false);
    }
  }

  async function toggleEnabled() {
    const target = props.plugin();
    if (togglingEnabled()) return;
    togglingEnabled.set(true);
    try {
      const updated = await sipApi.toggleCommunityPlugin(target.manifest.id, !target.enabled);
      upsertInstalledLocal(updated);
    } catch (e) {
      notify(String(e), "error");
    } finally {
      togglingEnabled.set(false);
    }
  }

  async function confirmUninstall() {
    const target = props.plugin();
    uninstallBusy.set(true);
    try {
      await sipApi.uninstallCommunityPlugin(target.manifest.id);
      uninstallOpen.set(false);
      await loadPluginMarketplace();
      notify(`已卸载：${target.manifest.name}`);
      props.onUninstalled?.();
    } catch (e) {
      notify(String(e), "error");
    } finally {
      uninstallBusy.set(false);
    }
  }

  function openPlugin() {
    const target = props.plugin();
    const caps = target.manifest.capabilities ?? [];
    if (caps.includes("catalog")) {
      openPluginCatalog(target);
    } else if (caps.includes("comic")) {
      openComicBrowser(target.manifest.id);
    } else if (caps.includes("feed")) {
      void selectChannel({
        mode: "personal",
        feedId: `plugin-${target.manifest.id}`,
        label: pluginDisplayName(target),
      });
    }
  }

  const formBody = () => {
    const target = props.plugin();
    const schema = target.manifest.settingsSchema;
    const isModal = props.mode === "modal";

    return (
      <View class="gap-5">
        <PluginIconPicker installed={true} fallback={defaultPluginIcon(target.manifest.id, target.manifest.icon)}
          value={() => String(formValues()[PLUGIN_ICON_KEY] || "")}
          change={(value) => updateField(PLUGIN_ICON_KEY, value)} />
        {/* Section 1: Sidebar & Display (Inset Grouped Card) */}
        <If when={supportsSidebarPin(target)}>
          <View class="gap-1.5">
            <Text class="px-1 text-[11.5px] font-medium text-muted-foreground">
              {t("plugins.sidebar.sectionTitle")}
            </Text>
            <View
              class="rounded-xl border border-border bg-card overflow-hidden"
              style={{ borderCurve: "continuous" }}
            >
              <View class="px-4 py-3 flex-row items-center justify-between gap-4">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-[13px] font-medium text-foreground">
                    {t("plugins.sidebar.showInSidebar")}
                  </Text>
                  <Text class="text-[11.5px] text-muted-foreground">
                    {t("plugins.sidebar.showInSidebarDesc")}
                  </Text>
                </View>
                <SipSwitch
                  testID="plugin-sidebar-visible-switch"
                  checked={() => Boolean(formValues()[PLUGIN_SIDEBAR_VISIBLE_KEY])}
                  onToggle={() =>
                    updateField(
                      PLUGIN_SIDEBAR_VISIBLE_KEY,
                      !Boolean(formValues()[PLUGIN_SIDEBAR_VISIBLE_KEY]),
                    )
                  }
                  accessibilityLabel={t("plugins.sidebar.showInSidebar")}
                />
              </View>

              <View class="px-4 py-3 border-t border-border/60 flex-row items-center justify-between gap-4">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-[13px] font-medium text-foreground">
                    {t("plugins.sidebar.displayNameLabel")}
                  </Text>
                  <Text class="text-[11.5px] text-muted-foreground">
                    {t("plugins.sidebar.displayNameDesc")}
                  </Text>
                </View>
                <Input
                  testID="plugin-sidebar-name-input"
                  value={String(formValues()[PLUGIN_SIDEBAR_NAME_KEY] ?? "")}
                  onChange={(e) => updateField(PLUGIN_SIDEBAR_NAME_KEY, e.value)}
                  placeholder={t("plugins.sidebar.displayNamePlaceholder", {
                    name: target.manifest.name,
                  })}
                  style={{ width: isModal ? 190 : 220 }}
                  class="px-3 py-1.5 rounded-lg border border-border bg-background text-[12.5px] text-foreground shrink-0"
                />
              </View>
            </View>
          </View>
        </If>

        {/* Section 2: Plugin Options (Uniform Inset-Grouped Card) */}
        <If
          when={schema.length > 0}
          else={
            <If when={!supportsSidebarPin(target)}>
              <View class="rounded-xl border border-border bg-card px-4 py-5 items-center">
                <Text class="text-[12.5px] text-muted-foreground">
                  {t("plugins.settingsPage.noOptionsHint")}
                </Text>
              </View>
            </If>
          }
        >
          <View class="gap-1.5">
            <Text class="px-1 text-[11.5px] font-medium text-muted-foreground">
              {t("plugins.settingsPage.optionsSection")}
            </Text>
            <View
              class="rounded-xl border border-border bg-card overflow-hidden"
              style={{ borderCurve: "continuous" }}
            >
              <Each of={schema}>
                {(field, idx) => {
                  const f = () => field();
                  const isSecretSaved = () =>
                    target.configuredSecrets.includes(f().key);
                  const showVaultChips = () =>
                    isVaultDirectoryField(target.manifest.id, f()) &&
                    discoveredVaults().length > 0;
                  const useInlineRow = () =>
                    f().kind === "boolean" ||
                    f().kind === "select" ||
                    f().kind === "string" ||
                    f().kind === "url" ||
                    f().kind === "number" ||
                    f().kind === "secret";
                  const rowDivider = () => (idx() > 0 ? "border-t border-border/60" : "");

                  return (
                    <View class={`px-4 py-3 ${rowDivider()}`}>
                      <If
                        when={useInlineRow()}
                        else={
                          /* Stacked Row for directory, textarea, multi-select, tags */
                          <View class="gap-2">
                            <View class="gap-0.5">
                              <View class="flex-row items-center gap-1.5">
                                <Text class="text-[13px] font-medium text-foreground">
                                  {f().label}
                                </Text>
                                <If when={f().required}>
                                  <Text class="text-[11px] text-destructive">*</Text>
                                </If>
                              </View>
                              <If when={Boolean(f().description)}>
                                <Text class="text-[11.5px] text-muted-foreground leading-snug line-clamp-2">
                                  {f().description}
                                </Text>
                              </If>
                            </View>

                            <If when={f().kind === "directory"}>
                              <View class="gap-2">
                                <View class="flex-row items-center gap-2">
                                  <View class="flex-1 min-w-0 px-3 py-1.5 rounded-lg border border-border bg-muted/40">
                                    <Text class="text-[12.5px] text-foreground line-clamp-1">
                                      {String(formValues()[f().key] || "未选择目录")}
                                    </Text>
                                  </View>
                                  <SipButton
                                    testID={`plugin-pick-dir-${f().key}`}
                                    variant="secondary"
                                    size="sm"
                                    onPress={() => void pickDirectory(f())}
                                    label={t("plugins.settings.pickDir")}
                                    icon={FolderOpen}
                                  />
                                </View>

                                <If when={showVaultChips()}>
                                  <View class="gap-1.5 pt-0.5">
                                    <Text class="text-[11px] font-medium text-muted-foreground">
                                      {t("plugins.settings.detectedVaults")}
                                    </Text>
                                    <Each of={discoveredVaults()}>
                                      {(vault, vIdx) => {
                                        const v = () => vault();
                                        const selected = () =>
                                          String(formValues()[f().key] ?? "") === v().path;
                                        return (
                                          <View
                                            testID={`plugin-vault-chip-${vIdx()}`}
                                            role="button"
                                            onPress={() => updateField(f().key, v().path)}
                                            style={{ cursor: "pointer", borderCurve: "continuous" }}
                                            class={`flex-row items-center gap-2.5 px-3 py-2 rounded-lg border ${
                                              selected()
                                                ? "bg-accent border-foreground/20"
                                                : "bg-background border-border hover:bg-accent/55"
                                            }`}
                                          >
                                            <Ico
                                              icon={selected() ? CheckCircle2 : FolderOpen}
                                              size={13.5}
                                              class={selected() ? SIP_ACCENT.icon : "text-muted-foreground"}
                                            />
                                            <View class="flex-1 min-w-0">
                                              <Text class={`text-[12.5px] font-medium line-clamp-1 ${selected() ? SIP_ACCENT.text : "text-foreground"}`}>
                                                {v().name}
                                              </Text>
                                              <Text class="text-[11px] text-muted-foreground line-clamp-1">
                                                {v().path}
                                              </Text>
                                            </View>
                                          </View>
                                        );
                                      }}
                                    </Each>
                                  </View>
                                </If>

                                <If
                                  when={
                                    isVaultDirectoryField(target.manifest.id, f()) &&
                                    discoveringVaults()
                                  }
                                >
                                  <Text class="text-[11px] text-muted-foreground">
                                    {t("plugins.settings.detectingVaults")}
                                  </Text>
                                </If>
                              </View>
                            </If>

                            <If when={f().kind === "textarea"}>
                              <Input
                                testID={`plugin-field-${f().key}`}
                                value={String(formValues()[f().key] ?? "")}
                                onChange={(e) => updateField(f().key, e.value)}
                                placeholder={f().placeholder ?? ""}
                                class="px-3 py-2 rounded-lg border border-border bg-background text-[12.5px] text-foreground"
                              />
                            </If>

                            <If when={f().kind === "multi-select"}>
                              <View class="flex-row flex-wrap items-center gap-1.5">
                                <Each of={fieldOptions(f())}>
                                  {(opt) => {
                                    const selected = () => stringArrayValue(f().key).includes(opt().value);
                                    return (
                                      <View
                                        testID={`plugin-multiselect-${f().key}-${opt().value}`}
                                        role="button"
                                        onPress={() => toggleMultiSelectOption(f().key, opt().value)}
                                        style={{ cursor: "pointer", borderCurve: "continuous" }}
                                        class={`flex-row items-center gap-1 px-2.5 py-1 rounded-full border ${
                                          selected()
                                            ? "bg-accent border-foreground/20"
                                            : "bg-background border-border hover:bg-accent/55"
                                        }`}
                                      >
                                        <If when={selected()}>
                                          <Ico icon={Check} size={11} class={SIP_ACCENT.icon} />
                                        </If>
                                        <Text class={`text-[12px] ${selected() ? `${SIP_ACCENT.text} font-medium` : "text-foreground"}`}>
                                          {opt().label}
                                        </Text>
                                      </View>
                                    );
                                  }}
                                </Each>
                                <If when={Boolean(f().dynamicOptionsAction)}>
                                  <SipButton
                                    testID={`plugin-refresh-options-${f().key}`}
                                    variant="ghost"
                                    size="xs"
                                    icon={RefreshCw}
                                    loading={() => refreshingOptionKey() === f().key}
                                    label={() =>
                                      refreshingOptionKey() === f().key
                                        ? t("plugins.settings.refreshingOptions")
                                        : t("plugins.settings.refreshOptions")
                                    }
                                    onPress={() => void refreshDynamicOptions(f())}
                                  />
                                </If>
                              </View>
                            </If>

                            <If when={f().kind === "tags"}>
                              <View class="gap-2">
                                <If when={stringArrayValue(f().key).length > 0}>
                                  <View class="flex-row flex-wrap gap-1.5">
                                    <Each of={stringArrayValue(f().key)}>
                                      {(tag) => (
                                        <View class="flex-row items-center gap-1 px-2.5 py-0.5 rounded-full bg-muted">
                                          <Text class="text-[11.5px] text-foreground">{tag()}</Text>
                                          <View
                                            role="button"
                                            onPress={() => removeTagValue(f().key, tag())}
                                            style={{ cursor: "pointer" }}
                                            class="p-0.5 rounded-full hover:bg-accent"
                                          >
                                            <Ico icon={X} size={11} class="text-muted-foreground" />
                                          </View>
                                        </View>
                                      )}
                                    </Each>
                                  </View>
                                </If>
                                <View class="flex-row items-center gap-2">
                                  <Input
                                    testID={`plugin-tag-input-${f().key}`}
                                    value={tagDrafts()[f().key] ?? ""}
                                    onChange={(e) =>
                                      tagDrafts.update((prev) => ({ ...prev, [f().key]: e.value }))
                                    }
                                    onSubmit={() => addTagValue(f().key)}
                                    placeholder={t("plugins.settings.tagPlaceholder")}
                                    class="flex-1 px-3 py-1.5 rounded-lg border border-border bg-background text-[12.5px] text-foreground"
                                  />
                                  <SipButton
                                    testID={`plugin-tag-add-${f().key}`}
                                    variant="secondary"
                                    size="sm"
                                    icon={Plus}
                                    label={t("plugins.settings.addTag")}
                                    onPress={() => addTagValue(f().key)}
                                  />
                                </View>
                              </View>
                            </If>
                          </View>
                        }
                      >
                        {/* Clean Horizontal Apple HIG Row */}
                        <View class="flex-row items-center justify-between gap-4">
                          <View class="flex-1 min-w-0 gap-0.5">
                            <View class="flex-row items-center gap-1.5">
                              <Text class="text-[13px] font-medium text-foreground">
                                {f().label}
                              </Text>
                              <If when={f().required}>
                                <Text class="text-[11px] text-destructive">*</Text>
                              </If>
                              <If when={f().kind === "secret" && isSecretSaved()}>
                                <Text class="text-[10.5px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                                  {t("plugins.settings.secretSaved")}
                                </Text>
                              </If>
                            </View>
                            <If when={Boolean(f().description)}>
                              <Text class="text-[11.5px] text-muted-foreground leading-snug line-clamp-2">
                                {f().description}
                              </Text>
                            </If>
                          </View>

                          <If when={f().kind === "boolean"}>
                            <SipSwitch
                              testID={`plugin-toggle-${f().key}`}
                              checked={() => Boolean(formValues()[f().key])}
                              onToggle={() => updateField(f().key, !Boolean(formValues()[f().key]))}
                              accessibilityLabel={f().label}
                            />
                          </If>

                          <If when={f().kind === "select"}>
                            <If
                              when={shouldUseSegmented(fieldOptions(f())) && !f().dynamicOptionsAction}
                              else={
                                <SelectDropdownControl
                                  field={f()}
                                  options={() => fieldOptions(f())}
                                  value={() => String(formValues()[f().key] ?? f().default ?? "")}
                                  onSelect={(val) => updateField(f().key, val)}
                                  refreshing={() => refreshingOptionKey() === f().key}
                                  onRefresh={() => void refreshDynamicOptions(f())}
                                />
                              }
                            >
                              <SipSegmentedControl
                                size="sm"
                                options={() =>
                                  fieldOptions(f()).map((o) => ({
                                    id: o.value,
                                    label: o.label,
                                  }))
                                }
                                value={() => String(formValues()[f().key] ?? f().default ?? "")}
                                onChange={(val) => updateField(f().key, val)}
                              />
                            </If>
                          </If>

                          <If when={f().kind === "secret"}>
                            <Input
                              testID={`plugin-field-${f().key}`}
                              masked
                              value={secretDrafts()[f().key] ?? ""}
                              onChange={(e) => updateSecret(f().key, e.value)}
                              placeholder={isSecretSaved() ? t("plugins.settings.secretSaved") : (f().placeholder ?? "")}
                              style={{ width: isModal ? 190 : 240 }}
                              class="px-3 py-1.5 rounded-lg border border-border bg-background text-[12.5px] text-foreground shrink-0"
                            />
                          </If>

                          <If
                            when={
                              f().kind === "string" ||
                              f().kind === "url" ||
                              f().kind === "number"
                            }
                          >
                            <Input
                              testID={`plugin-field-${f().key}`}
                              value={String(formValues()[f().key] ?? "")}
                              onChange={(e) => updateField(f().key, e.value)}
                              placeholder={f().placeholder ?? ""}
                              style={{ width: isModal ? 190 : 240 }}
                              class="px-3 py-1.5 rounded-lg border border-border bg-background text-[12.5px] text-foreground shrink-0"
                            />
                          </If>
                        </View>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
        </If>

        {/* Inline Validation / Test Result */}
        <If when={validationError() !== null}>
          <View
            testID="plugin-validation-error"
            class="px-3.5 py-2.5 rounded-xl bg-destructive/10 flex-row items-center gap-2"
          >
            <Ico icon={AlertCircle} size={14} class="text-destructive shrink-0" />
            <Text class="text-[12.5px] text-destructive flex-1">{validationError()}</Text>
          </View>
        </If>

        <If when={testResult() !== null}>
          <View
            testID="plugin-test-result"
            class={`px-3.5 py-2.5 rounded-xl gap-1 ${
              testResult()!.ok ? "bg-emerald-500/10" : "bg-destructive/10"
            }`}
          >
            <View class="flex-row items-center gap-2">
              <Ico
                icon={testResult()!.ok ? CheckCircle2 : AlertCircle}
                size={14}
                class={testResult()!.ok ? "text-emerald-600 shrink-0" : "text-destructive shrink-0"}
              />
              <Text
                class={`text-[12.5px] font-medium flex-1 ${
                  testResult()!.ok ? "text-emerald-700 dark:text-emerald-300" : "text-destructive"
                }`}
              >
                {testResult()!.text}
              </Text>
            </View>
            <If when={testResult()!.logs.length > 0}>
              <View class="gap-0.5 pt-0.5">
                <Each of={testResult()!.logs.slice(0, 6)}>
                  {(line) => (
                    <Text class="text-[11px] text-muted-foreground">{line()}</Text>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </If>
      </View>
    );
  };

  if (props.mode === "modal") {
    return (
      <View>
        <Scroll class="flex-col" style={{ maxHeight: 440 }}>
          <View class="pr-1">{formBody()}</View>
        </Scroll>
        <View class="flex-row items-center justify-between pt-4 mt-4 border-t border-border/70">
          <SipButton
            testID="plugin-test-btn"
            variant="secondary"
            size="sm"
            loading={() => testing()}
            label={() => (testing() ? t("plugins.settings.testing") : t("plugins.settings.test"))}
            icon={RefreshCw}
            onPress={() => void runTest()}
          />
          <View class="flex-row items-center gap-2">
            <SipButton
              variant="ghost"
              size="sm"
              label={t("plugins.settings.close")}
              onPress={() => props.onCloseModal?.()}
            />
            <SipButton
              testID="plugin-save-btn"
              variant="primary"
              size="sm"
              loading={() => saving()}
              label={() => (saving() ? t("plugins.settings.saving") : t("plugins.settings.saveAndClose"))}
              onPress={() => void persist({ closeOnSuccess: true })}
            />
          </View>
        </View>
      </View>
    );
  }

  /* Full Dedicated Page Mode inside SettingsView */
  return (
    <View testID="plugin-settings-page" class="gap-5">
      {(() => {
        const target = () => props.plugin();

        const launchable = () => canLaunchPluginDirectly(target());
        return (
          <View class="gap-5">
            {/* Clean Page Header */}
            <View class="flex-row flex-wrap items-center justify-between gap-4 pb-1">
              <View class="flex-row items-center gap-3.5 flex-1 min-w-[220px]">
                <PluginPortrait id={target().manifest.id} icon={pluginIcon(target())} category={target().manifest.category} />
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-[17px] font-semibold tracking-tight text-foreground line-clamp-1">
                    {pluginDisplayName(target())}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground line-clamp-1">
                    {`v${target().manifest.version} · ${target().manifest.author}`}
                    {pluginDisplayName(target()) !== target().manifest.name
                      ? ` · ${t("plugins.sidebar.originalName", { name: target().manifest.name })}`
                      : ""}
                  </Text>
                </View>
              </View>

              <View class="flex-row items-center gap-2 shrink-0">
                <If when={launchable() && !pluginSafeMode().safeMode}>
                  <SipButton
                    testID="plugin-page-open-btn"
                    variant="secondary"
                    size="sm"
                    icon={ArrowUpRight}
                    label={t("plugins.openPlugin")}
                    onPress={openPlugin}
                  />
                </If>
                <View class="flex-row items-center gap-2 px-2.5 py-1 rounded-lg bg-muted/50">
                  <Text class="text-[12px] text-muted-foreground">
                    {t("plugins.settingsPage.enabledLabel")}
                  </Text>
                  <SipSwitch
                    size="sm"
                    checked={() => target().enabled}
                    disabled={() => togglingEnabled()}
                    onToggle={() => void toggleEnabled()}
                    accessibilityLabel={t("plugins.settingsPage.enabledLabel")}
                  />
                </View>
                <SipIconButton
                  icon={Trash2}
                  tooltip={t("plugins.uninstall")}
                  onPress={() => uninstallOpen.set(true)}
                />
              </View>
            </View>

            {/* Inset Grouped Settings Form */}
            {formBody()}

            {/* Action Bar */}
            <View class="flex-row items-center justify-between gap-3 pt-1">
              <View class="flex-row items-center gap-2.5">
                <SipButton
                  testID="plugin-test-btn"
                  variant="secondary"
                  size="sm"
                  icon={RefreshCw}
                  loading={() => testing()}
                  label={() => (testing() ? t("plugins.settings.testing") : t("plugins.settings.test"))}
                  onPress={() => void runTest()}
                />
                <If when={saveOkText() !== null}>
                  <View class="flex-row items-center gap-1">
                    <Ico icon={Check} size={13} class="text-emerald-600" />
                    <Text class="text-[12px] text-emerald-600">{saveOkText()}</Text>
                  </View>
                </If>
              </View>
              <SipButton
                testID="plugin-save-btn"
                variant="primary"
                size="sm"
                loading={() => saving()}
                label={() => (saving() ? t("plugins.settings.saving") : t("plugins.settingsPage.saveChanges"))}
                onPress={() => void persist({ closeOnSuccess: false })}
              />
            </View>

            {/* Quiet Permissions & Source Footer */}
            <View class="rounded-xl border border-border/70 bg-muted/30 px-4 py-3 flex-row flex-wrap items-center justify-between gap-3">
              <View class="gap-0.5 flex-1 min-w-[200px]">
                <Text class="text-[11.5px] font-medium text-foreground/80">
                  {t("plugins.settingsPage.permissionsSection")}
                </Text>
                <Text class="text-[11.5px] text-muted-foreground line-clamp-1">
                  {target().manifest.permissions.domains.length > 0
                    ? `${t("plugins.perms.domains")}：${target().manifest.permissions.domains.join(", ")}`
                    : t("plugins.perms.domainsNone")}
                  {target().manifest.permissions.fs === "user-picked-dir"
                    ? ` · ${t("plugins.perms.fsPicked")}`
                    : ""}
                </Text>
              </View>
              <If when={Boolean(target().manifest.repository)}>
                <SipButton
                  variant="ghost"
                  size="xs"
                  icon={ExternalLink}
                  label={t("plugins.settingsPage.viewRepo")}
                  onPress={() => void openUrl(target().manifest.repository)}
                />
              </If>
            </View>

            <If when={uninstallOpen()}>
              <SipDialog
                open={true}
                onClose={() => uninstallOpen.set(false)}
                width={420}
                title={t("plugins.uninstallTitle")}
                subtitle={t("plugins.uninstallDesc", { name: target().manifest.name })}
              >
                <View class="flex-row justify-end gap-2">
                  <SipButton variant="ghost" label="取消" onPress={() => uninstallOpen.set(false)} />
                  <SipButton
                    variant="danger"
                    loading={() => uninstallBusy()}
                    label={() => (uninstallBusy() ? t("plugins.uninstalling") : t("plugins.uninstall"))}
                    onPress={() => void confirmUninstall()}
                  />
                </View>
              </SipDialog>
            </If>
          </View>
        );
      })()}
    </View>
  );
}
