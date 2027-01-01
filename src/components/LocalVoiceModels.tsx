// [INPUT]: 统一设置给出本机模型。任务列表提供扩展和桌面共用的下载进度。
// [OUTPUT]: 支持自定模型目录，从缓存或文件夹导入。默认展示两个轻量模型、已安装项与当前选择。下载不切换音色。在管理列表逐项确认删除本机副本。
// [POS]: SettingsTtsSection 负责试听、导入和保存。这里管理本机模型。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
import { computed, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { activeTasks, notify, refreshActiveTasksNow, unifiedSettings } from "../store/appStore";
import { localModels } from "../utils/ttsCatalog";
import { t } from "../utils/i18n";
import { SipButton } from "./SipButton";

export function LocalVoiceModels(props: {
  current: () => string;
  select: (model: string) => void;
  removed: (id: string) => void;
}) {
  const expanded = signal(false);
  const busy = signal(false);
  const importingKey = signal<string | null>(null);
  const managing = signal(false);
  const pending = signal("");
  const models = computed(localModels);
  const sources = signal<Awaited<ReturnType<typeof sipApi.localVoiceSources>>>({ folder: false, cached: [] });
  void sipApi.localVoiceSources().then(result => sources.set(result)).catch(() => {});
  const missing = (id: string) => models().some(m => m.id === id && !m.installed);
  const cached = computed(() => sources().cached.filter(source => missing(source.id)));
  const canPick = computed(() => sources().folder && (missing("pokka") || missing("pokka-full") || missing("mili")));
  const neu = computed(() => !!unifiedSettings()?.ttsPresets?.some(p => p.id === "neutts"));
  const task = computed(() => activeTasks().find(task => task.id.startsWith("local-tts:") && !task.done));
  const installed = computed(() => {
    const list = models().filter(m => m.installed && !m.bundled && task()?.id !== "local-tts:" + m.id);
    if (unifiedSettings()?.neuttsInstalled) {
      list.unshift({ id: "neutts", label: "NeuTTS Mini 1", bytes: 94_998_216, installed: true });
    }
    return list;
  });
  const showManager = computed(() => managing() && installed().length > 0);
  const visible = computed(() => models().filter(m =>
    expanded() || m.id === "pokka" || m.id === "mili" || m.installed || props.current() === m.id || task()?.id === "local-tts:" + m.id
  ));
  const canExpand = computed(() => models().some(m => !m.installed && m.id !== "pokka" && m.id !== "mili" && props.current() !== m.id));

  async function changeStorage(reset: boolean) {
    if (busy() || task()) return;
    busy.set(true);
    try {
      const settings = await sipApi.selectVoiceStorage(reset);
      const current = unifiedSettings();
      if (!settings || !current) return;
      const id = props.current();
      const wasLocal = models().some(m => m.id === id);
      unifiedSettings.set({
        ...current, ttsStorage: settings.ttsStorage, localTts: settings.localTts,
        neuttsInstalled: settings.neuttsInstalled, ttsPresets: settings.ttsPresets,
      });
      pending.set("");
      managing.set(false);
      if ((wasLocal && !models().some(m => m.id === id && m.installed)) ||
          (id === "neutts" && !neu())) props.removed(id);
    } catch (error) {
      notify(String(error), "error");
    } finally { busy.set(false); }
  }

  async function importVoice(cache = "") {
    if (busy() || task()) return;
    busy.set(true);
    importingKey.set(cache || "folder");
    try {
      const settings = await sipApi.importLocalVoice(cache);
      const current = unifiedSettings();
      if (settings && current) {
        unifiedSettings.set({ ...current, localTts: settings.localTts });
        void sipApi.localVoiceSources().then(result => sources.set(result)).catch(() => {});
        notify(t("offlineVoice.imported"));
      }
    } catch (error) {
      notify(String(error), "error");
    } finally {
      importingKey.set(null);
      busy.set(false);
    }
  }

  async function remove() {
    const target = pending();
    if (!target || busy()) return;
    busy.set(true);
    try {
      const settings = await sipApi.deleteLocalVoice(target);
      const current = unifiedSettings();
      if (current) unifiedSettings.set({
        ...current, localTts: settings.localTts, ttsPresets: settings.ttsPresets,
        neuttsInstalled: settings.neuttsInstalled,
      });
      if (target !== "neutts" || !settings.ttsPresets.some(p => p.id === "neutts")) {
        props.removed(target);
      }
      pending.set("");
      if (!installed().length) managing.set(false);
    } catch {
      notify(t("offlineVoice.removeFailed"), "error");
    } finally { busy.set(false); }
  }

  async function download(id: string, cancel: boolean) {
    if (busy()) return;
    busy.set(true);
    try {
      if (cancel) await sipApi.cancelLocalVoice(id);
      else await sipApi.downloadLocalVoice(id);
      await refreshActiveTasksNow();
    } catch (error) {
      notify(String(error), "error");
    } finally { busy.set(false); }
  }
  return (
    <View class="gap-2 rounded-xl bg-sidebar p-3">
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-xs font-medium text-foreground">{showManager() ? t("offlineVoice.installed") : t("offlineVoice.hint")}</Text>
        <If when={installed().length > 0}>
          <SipButton testID="tts-local-manage" variant="secondary" size="xs" disabled={busy}
            label={() => managing() ? t("offlineVoice.done") : t("offlineVoice.manage")}
            onPress={() => { pending.set(""); managing.set(!managing()); }} />
        </If>
        <If when={canExpand() && !showManager()}>
          <SipButton testID="tts-local-more" variant="secondary" size="xs"
            label={() => expanded() ? t("offlineVoice.less") : t("offlineVoice.more")}
            onPress={() => expanded.set(!expanded())} />
        </If>
      </View>
      <If when={showManager()} else={
        <View class="flex-row flex-wrap items-center gap-2">
          <Each of={cached()}>
            {item => (
              <SipButton testID={`tts-cache-${item().key}`} size="sm" variant="secondary"
                disabled={() => busy() || !!task()}
                loading={() => importingKey() === item().key}
                loadingLabel={t("offlineVoice.importing")}
                safetyTimeoutMs={0}
                label={() => t("offlineVoice.importCached", { label: item().label })}
                onPress={() => void importVoice(item().key)} />
            )}
          </Each>
          <If when={neu()}>
            <SipButton testID="tts-engine-neutts" size="sm" variant={() => props.current() === "neutts" ? "primary" : "secondary"}
              label="NeuTTS Mini 1" onPress={() => props.select("neutts")} />
          </If>
          <Each of={visible()}>
            {(item) => {
              const running = () => task()?.id === "local-tts:" + item().id;
              const label = () => {
                const m = item();
                if (m.installed) return m.label;
                if (running()) return m.label + " · " + Math.floor((task()?.progress ?? 0) * 100) + "% · " + t("offlineVoice.cancel");
                return t("offlineVoice.download") + " " + m.label + " · " + Math.ceil(m.bytes / 1e6) + " MB";
              };
              return (
                <SipButton testID={`tts-local-${item().id}`} size="sm" label={label}
                  disabled={() => !item().installed && (busy() || (!!task() && !running()))}
                  variant={() => props.current() === item().id && item().installed ? "primary" : "secondary"}
                  onPress={() => item().installed ? props.select(item().id) : void download(item().id, running())} />
              );
            }}
          </Each>
          <If when={canPick()}>
            <SipButton testID="tts-import-folder" size="sm" variant="secondary"
              disabled={() => busy() || !!task()}
              loading={() => importingKey() === "folder"}
              loadingLabel={t("offlineVoice.importing")}
              safetyTimeoutMs={0}
              label={t("offlineVoice.importFolder")}
              onPress={() => void importVoice()} />
          </If>
        </View>
      }>
        <Each of={installed()}>
          {(item) => (
            <View class="flex-row items-center gap-2">
              <Text class="flex-1 text-xs text-foreground">{pending() === item().id
                ? t("offlineVoice.confirmRemove", { label: item().label })
                : item().label + " · " + Math.ceil(item().bytes / 1e6) + " MB"}</Text>
              <If when={pending() === item().id} else={
                <SipButton testID={`tts-remove-${item().id}`} size="xs" variant="secondary" disabled={busy}
                  label={t("offlineVoice.remove")} onPress={() => pending.set(item().id)} />
              }>
                <SipButton testID="tts-remove-cancel" size="xs" variant="secondary" disabled={busy}
                  label={t("offlineVoice.cancel")} onPress={() => pending.set("")} />
                <SipButton testID="tts-remove-confirm" size="xs" variant="danger" disabled={busy}
                  label={t("offlineVoice.remove")} onPress={() => void remove()} />
              </If>
            </View>
          )}
        </Each>
      </If>
      <If when={sources().folder}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="flex-1 text-xs text-muted-foreground">{unifiedSettings()?.ttsStorage || t("offlineVoice.defaultFolder")}</Text>
          <SipButton testID="tts-storage-pick" variant="secondary" size="xs"
            label={t("offlineVoice.changeFolder")} disabled={() => busy() || !!task()}
            onPress={() => void changeStorage(false)} />
          <If when={!!unifiedSettings()?.ttsStorage}>
            <SipButton testID="tts-storage-reset" variant="secondary" size="xs"
              label={t("offlineVoice.resetFolder")} disabled={() => busy() || !!task()}
              onPress={() => void changeStorage(true)} />
          </If>
        </View>
        <Text class="text-xs text-muted-foreground">{t("offlineVoice.folderHint")}</Text>
      </If>
    </View>
  );
}
