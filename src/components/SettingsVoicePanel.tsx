/**
 * [INPUT]: providerKeys 选择服务的密钥入口。desktopFiles 提供本机路径或文件操作文案。recognition 读取本机默认模型。SIP_ACCENT 提供品牌橙。SettingsSegmentedTabs 与 SettingsSecretField 提供子标签切换与已保存密钥安全态。depends on nsh primitives (AudioPlayer, cleanup, computed, effect, signal, Text, View), Input from "nsh/base", sipApi, appStore, ttsCatalog (TTS_VOICE_CATALOG, persistTtsProfile, ttsPreviewTextForVoice), Icons, SipArt (SipSpinner), SipButton, SipTooltip
 * [OUTPUT]: 两种 Pokka 由播放器变速。下载或导入 NeuTTS 后启用。倍速交给播放器。 所有引擎共用朗读高亮偏好。 DeepSeek 和 M5 试听只在播放器应用倍速。移除顶部独立试听按钮，点击音色按钮直接试听（再次点击停止）并自动暂停正在进行的朗读与播客；切换就绪模型/引擎且无音色记忆时自动选中首个音色并试听（本机多模型独立记忆）。exports SettingsVoicePanel (ASR + TTS sub-tabs), SettingsAsrSection (local/cloud tabbed switcher), and SettingsTtsSection with state hydration, saved-key masking, click-to-preview voice chips with sequence-token cancellation, and automatic persistence on ready engines
 * [POS]: 本机模型选择、下载与删除交给 LocalVoiceModels。Mounted as Settings › 语音与朗读 inside SettingsView
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { LocalVoiceModels } from "./LocalVoiceModels";
import { NeuDownload } from "./NeuDownload";
import { toFileUrl } from "../utils/desktopFiles";
import { safeDisposeAudioPlayer } from "../utils/safeAudioDispose";
import { AudioPlayer, cleanup, computed, effect, openUrl, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import {
  activeTasks,
  notify,
  settingsSubTab,
  unifiedSettings,
} from "../store/appStore";
import { globalAudioPlaying, pauseGlobalEpisode } from "../store/globalAudio";
import { COHERE_ID, recognition } from "../store/transcription";
import { asrKeyUrl } from "../utils/providerKeys";
import { SIP_ACCENT } from "../utils/tokens";
import { t } from "../utils/i18n";
import {
  speechHighlight, saveSpeechOption, loadSystemVoices, systemVoices, resolveActiveTtsProfile,
  persistTtsProfile, localModels, localVoices,
  TTS_VOICE_CATALOG,
  ttsPreviewTextForVoice, ttsRecommendation, ttsVoiceId,
  type TtsVoiceOption,
} from "../utils/ttsCatalog";
import { Check, Cloud, Cpu, Download, ExternalLink, Ico, Mic, PenLine, Square, Volume2 } from "./Icons";
import { normalizeRate, RateMenu } from "./PlaybackControls";
import { sipTts, ttsSupportsSpeedAbove2 } from "../utils/ttsController";
import { SettingsSwitchRow, SettingsSecretField, SettingsSegmentedTabs } from "./SettingsPrimitives";
import { SipSpinner } from "./SipArt";
import { SipButton } from "./SipButton";
import { SipTooltip } from "./SipTooltip";

export function SettingsAsrSection() {
  const sub = computed(() => (unifiedSettings()?.subcast ?? {}) as Record<string, unknown>);
  const asrEngine = computed(() =>
    unifiedSettings()?.useCohere
      ? "local"
      : (typeof sub().asrEngine === "string" && sub().asrEngine) || "local"
  );
  const asrModel = computed(() => recognition(unifiedSettings(), "local").model);
  const viewMode = signal<"local" | "cloud">(asrEngine() === "local" ? "local" : "cloud");
  const selectedCloudAsr = signal(asrEngine() === "local" ? "doubao" : String(asrEngine()));
  const asrKeyInput = signal("");
  const editingAsrKey = signal(false);
  const saving = signal(false);

  const activeAsrPreset = computed(() =>
    unifiedSettings()?.asrPresets?.find((a) => a.id === selectedCloudAsr())
  );

  effect(() => {
    const eng = asrEngine();
    viewMode.set(eng === "local" ? "local" : "cloud");
    if (eng !== "local") {
      selectedCloudAsr.set(String(eng));
    }
  });

  async function saveAsrMode(engine: string, model?: string) {
    const u = unifiedSettings();
    if (!u) return;
    try {
      const local = engine === "local" ? model || asrModel() : undefined;
      const saved = await sipApi.saveSettings(
        local === COHERE_ID
          ? { useCohere: true }
          : {
              useCohere: false,
              subcast: { ...u.subcast, asrEngine: engine, ...(local ? { asrModel: local } : {}) },
            }
      );
      unifiedSettings.set(saved);
      const choice = recognition(saved);
      notify(choice.unavailable ? "请先配置云端服务，当前使用" + choice.label : "已选择" + choice.label);
    } catch (e) {
      notify("保存失败：" + String(e), "error");
    }
  }

  async function saveCloudAsrKey() {
    const u = unifiedSettings();
    if (!u || saving()) return;
    saving.set(true);
    try {
      const id = selectedCloudAsr();
      const payload: Parameters<typeof sipApi.saveSettings>[0] = {
        useCohere: false,
        subcast: { ...u.subcast, asrEngine: id },
      };
      if (asrKeyInput().trim()) {
        payload.apiKey = { provider: `asr.${id}`, key: asrKeyInput().trim() };
      }
      const saved = await sipApi.saveSettings(payload);
      unifiedSettings.set(saved);
      asrKeyInput.set("");
      editingAsrKey.set(false);
      notify(`云端语音识别服务（${activeAsrPreset()?.name ?? id}）配置已保存`);
    } catch (e) {
      notify(`保存失败：${String(e)}`, "error");
    } finally {
      saving.set(false);
    }
  }

  const asrAlignEnabled = computed(() => sub().asrAlign !== false);
  const asrProofreadEnabled = computed(() => sub().asrProofread === true);
  const proofreadProviderId = computed(() => {
    const val = sub().proofreadProvider;
    return typeof val === "string" ? val.trim() : "";
  });
  const readyLlmProviders = computed(() =>
    (unifiedSettings()?.providers ?? []).filter((p) => !p.needsKey || p.hasKey)
  );

  async function saveAsrProofread(enabled: boolean) {
    const u = unifiedSettings();
    if (!u || saving()) return;
    saving.set(true);
    try {
      const saved = await sipApi.saveSettings({
        subcast: { ...u.subcast, asrProofread: enabled },
      });
      unifiedSettings.set(saved);
      notify(enabled ? "已开启识别后 AI 语境精校" : "已关闭识别后 AI 语境精校");
    } catch (e) {
      notify("保存失败：" + String(e), "error");
    } finally {
      saving.set(false);
    }
  }

  async function saveProofreadProvider(providerId: string) {
    const u = unifiedSettings();
    if (!u || saving()) return;
    saving.set(true);
    try {
      const saved = await sipApi.saveSettings({
        subcast: { ...u.subcast, proofreadProvider: providerId, proofreadModel: "" },
      });
      unifiedSettings.set(saved);
      const label = providerId
        ? unifiedSettings()?.providers?.find((p) => p.id === providerId)?.name || providerId
        : "跟随默认 AI";
      notify(`语境精校模型已设为：${label}`);
    } catch (e) {
      notify("保存失败：" + String(e), "error");
    } finally {
      saving.set(false);
    }
  }

  async function saveAsrAlign(enableAlign: boolean) {
    const u = unifiedSettings();
    if (!u || saving()) return;
    saving.set(true);
    try {
      const saved = await sipApi.saveSettings({
        subcast: { ...u.subcast, asrAlign: enableAlign },
      });
      unifiedSettings.set(saved);
      notify(enableAlign ? "已切换到精准模式（逐词时间轴）" : "已切换到快速模式（跳过逐词对齐，保留句级时间轴）");
    } catch (e) {
      notify("保存失败：" + String(e), "error");
    } finally {
      saving.set(false);
    }
  }

  async function triggerModelDownload(modelId: string) {
    try {
      await sipApi.downloadAsrModel(modelId);
      notify("正在下载模型，完成后可选择使用");
    } catch (e) {
      notify(`下载启动失败：${String(e)}`, "error");
    }
  }

  return (
    <View class="gap-5">
      {/* Mode Switch Cards (Mutually Exclusive Local / Cloud Tabs) */}
      <View class="flex-row gap-3">
        <View
          testID="asr-mode-local"
          onPress={() => {
            viewMode.set("local");
            void saveAsrMode("local");
          }}
          role="button"
          style={{ cursor: "pointer" }}
          class={
            viewMode() === "local"
              ? "flex-1 rounded-2xl border border-sip-dot/30 bg-sip-dot/[0.06] p-4 gap-1 active:opacity-80"
              : "flex-1 rounded-2xl border-2 border-border bg-card hover:bg-accent p-4 gap-1 active:opacity-80"
          }
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2">
              <Ico icon={Cpu} size={15} class={SIP_ACCENT.icon} />
              <Text class="text-[14px] font-semibold text-foreground">本机离线模型</Text>
            </View>
            <If when={viewMode() === "local"}>
              <View class="flex-row items-center gap-1 rounded-full bg-sip-dot/15 px-2 py-0.5">
                <Ico icon={Check} size={10} class={SIP_ACCENT.icon} />
                <Text class={`text-[10.5px] font-medium ${SIP_ACCENT.text}`}>当前使用</Text>
              </View>
            </If>
          </View>
          <Text class="text-[12px] text-muted-foreground">下载后可离线使用</Text>
        </View>
        <View
          testID="asr-mode-cloud"
          onPress={() => {
            viewMode.set("cloud");
          }}
          role="button"
          style={{ cursor: "pointer" }}
          class={
            viewMode() === "cloud"
              ? "flex-1 rounded-2xl border border-sip-dot/30 bg-sip-dot/[0.06] p-4 gap-1 active:opacity-80"
              : "flex-1 rounded-2xl border-2 border-border bg-card hover:bg-accent p-4 gap-1 active:opacity-80"
          }
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2">
              <Ico icon={Cloud} size={15} class={SIP_ACCENT.icon} />
              <Text class="text-[14px] font-semibold text-foreground">云端加速识别</Text>
            </View>
            <If when={viewMode() === "cloud"}>
              <View class="flex-row items-center gap-1 rounded-full bg-sip-dot/15 px-2 py-0.5">
                <Ico icon={Check} size={10} class={SIP_ACCENT.icon} />
                <Text class={`text-[10.5px] font-medium ${SIP_ACCENT.text}`}>当前使用</Text>
              </View>
            </If>
          </View>
          <Text class="text-[12px] text-muted-foreground">
            速度更快，支持豆包、DeepSeek、Groq 等
          </Text>
        </View>
      </View>

      {/* Active Mode Content: Local Models Library OR Cloud ASR Configuration */}
      <If
        when={viewMode() === "local"}
        else={
          <View class="rounded-2xl border border-border bg-card p-5 gap-3.5">
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-2">
                <Ico icon={Cloud} size={14} class={SIP_ACCENT.icon} />
                <Text class="text-[14px] font-semibold text-foreground">云端语音识别服务配置</Text>
              </View>
              <If when={activeAsrPreset()?.hasKey}>
                <View class="flex-row items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/50 px-2.5 py-0.5">
                  <Ico icon={Check} size={11} class="text-emerald-600 dark:text-emerald-400" />
                  <Text class="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    已配置密钥
                  </Text>
                </View>
              </If>
            </View>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={unifiedSettings()?.asrPresets ?? []}>
                {(a) => {
                  const active = () => selectedCloudAsr() === a().id;
                  return (
                    <View
                      onPress={() => {
                        selectedCloudAsr.set(a().id);
                        asrKeyInput.set("");
                        editingAsrKey.set(false);
                      }}
                      role="button"
                      style={{ cursor: "pointer" }}
                      class={
                        active()
                          ? "flex-row items-center justify-center gap-1 rounded-lg border border-transparent bg-primary px-3 py-1.5 active:opacity-75"
                          : "flex-row items-center justify-center gap-1 rounded-lg border border-border bg-sidebar hover:bg-accent px-3 py-1.5 active:opacity-75"
                      }
                    >
                      <Text
                        class={
                          active()
                            ? "text-[12px] font-medium text-primary-foreground"
                            : "text-[12px] text-muted-foreground"
                        }
                      >
                        {a().name}
                      </Text>
                      <If when={a().hasKey || !a().needsKey}>
                        <Ico
                          icon={Check}
                          size={11}
                          class={active() ? "text-primary-foreground" : SIP_ACCENT.icon}
                        />
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
            <If
              when={activeAsrPreset()?.needsKey !== false}
              else={
                <View class="rounded-lg border border-border bg-sidebar px-3.5 py-2.5">
                  <Text class="text-[12px] text-muted-foreground">
                    免密钥服务 · 将直接调用 {activeAsrPreset()?.name ?? selectedCloudAsr()}
                    {activeAsrPreset()?.baseUrl ? `（${activeAsrPreset()!.baseUrl}）` : ""}
                  </Text>
                </View>
              }
            >
              <SettingsSecretField
                testID="asr-api-key-field"
                keyUrl={() => asrKeyUrl(selectedCloudAsr())}
                label={`${activeAsrPreset()?.name ?? selectedCloudAsr()} API Key`}
                hasSavedKey={() => Boolean(activeAsrPreset()?.hasKey)}
                editing={() => editingAsrKey()}
                onToggleEdit={(v) => editingAsrKey.set(v)}
                value={() => asrKeyInput()}
                onChange={(v) => asrKeyInput.set(v)}
                placeholder={() =>
                  `输入 ${activeAsrPreset()?.name ?? selectedCloudAsr()} 识别服务 API Key`
                }
              />
            </If>
            <View class="flex-row justify-end">
              <SipButton
                label="保存并启用"
                loadingLabel="保存中…"
                size="md"
                variant="primary"
                loading={saving}
                onPress={saveCloudAsrKey}
              />
            </View>
          </View>
        }
      >
        <View class="rounded-2xl border border-border bg-card p-5 gap-3">
          <View class="flex-row items-center gap-2">
            <Ico icon={Mic} size={14} class={SIP_ACCENT.icon} />
            <Text class="text-[14px] font-semibold text-foreground">本机模型库</Text>
          </View>
          <Each of={unifiedSettings()?.localModels ?? []}>
            {(m) => {
              const active = () => m().installed && asrEngine() === "local" && asrModel() === m().id;
              const task = () => activeTasks().find((t) => t.id === "model:" + m().id && !t.done);
              return (
                <View
                  class={
                    active()
                      ? "flex-row items-center justify-between rounded-xl border border-sip-dot/25 bg-sip-dot/[0.08] px-4 py-3 gap-3"
                      : "flex-row items-center justify-between rounded-xl border border-border px-4 py-3 gap-3"
                  }
                >
                  <View
                    onPress={() => {
                      if (m().installed) void saveAsrMode("local", m().id);
                    }}
                    role="button"
                    style={{ cursor: m().installed ? "pointer" : "default" }}
                    class="flex-1 gap-0.5"
                  >
                    <View class="flex-row items-center gap-2">
                      <Text class="text-[13px] font-semibold text-foreground">{m().name}</Text>
                      <Text class="text-[11px] font-mono text-muted-foreground">{m().sizeMb} MB</Text>
                      <If when={active()}>
                        <Text class="text-[10px] font-semibold text-sip-accent">当前选中</Text>
                      </If>
                    </View>
                    <Text class="text-[12px] text-muted-foreground">{m().note}</Text>
                  </View>
                  <If
                    when={m().installed}
                    else={
                      <SipButton
                        label="下载"
                        loading={() => Boolean(task())}
                        loadingLabel={
                          task()?.stage === "checking"
                            ? "校验中"
                            : `下载 ${Math.floor((task()?.progress || 0) * 100)}%`
                        }
                        icon={Download}
                        size="xs"
                        variant="secondary"
                        onPress={() => triggerModelDownload(m().id)}
                      />
                    }
                  >
                    <View class="flex-row items-center gap-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 px-2.5 py-1">
                      <Ico icon={Check} size={12} class="text-emerald-700 dark:text-emerald-400" />
                      <Text class="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                        已就绪
                      </Text>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
          <View class="flex-row items-center justify-between gap-3 pt-3.5 mt-1 border-t border-border/60">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-[13px] font-semibold text-foreground">识别模式（时间轴精度）</Text>
              <Text class="text-[12px] text-muted-foreground">
                {() => asrAlignEnabled()
                  ? "精准模式：启用逐词时间轴对齐，适合跟读与逐词高亮"
                  : "快速模式：跳过词级对齐（保留句级时间轴），提速约 15–20%，不降文字准确率"}
              </Text>
            </View>
            <View class="flex-row items-center gap-1 shrink-0">
              <SipButton
                size="xs"
                testID="settings-asr-mode-accurate"
                label="精准模式"
                variant={() => (asrAlignEnabled() ? "primary" : "ghost")}
                disabled={saving}
                onPress={() => void saveAsrAlign(true)}
              />
              <SipButton
                size="xs"
                testID="settings-asr-mode-fast"
                label="快速模式"
                variant={() => (!asrAlignEnabled() ? "primary" : "ghost")}
                disabled={saving}
                onPress={() => void saveAsrAlign(false)}
              />
            </View>
          </View>
        </View>

        <View class="rounded-2xl border border-border bg-card p-5 gap-3 mt-4">
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-row items-center gap-2 min-w-0">
              <Ico icon={PenLine} size={14} class={SIP_ACCENT.icon} />
              <Text class="text-[14px] font-semibold text-foreground">识别后 AI 语境精校</Text>
              <If when={unifiedSettings()?.localModels?.some((model) => model.id === COHERE_ID)}>
                <Text class="text-[10.5px] font-medium text-sip-accent bg-sip-dot/10 px-2 py-0.5 rounded-full">
                  推荐搭配 Cohere
                </Text>
              </If>
            </View>
            <View class="flex-row items-center gap-1 shrink-0">
              <SipButton
                size="xs"
                testID="settings-asr-proofread-off"
                label="关闭"
                variant={() => (!asrProofreadEnabled() ? "primary" : "ghost")}
                disabled={saving}
                onPress={() => void saveAsrProofread(false)}
              />
              <SipButton
                size="xs"
                testID="settings-asr-proofread-on"
                label="开启"
                variant={() => (asrProofreadEnabled() ? "primary" : "ghost")}
                disabled={saving}
                onPress={() => void saveAsrProofread(true)}
              />
            </View>
          </View>
          <Text class="text-[12px] text-muted-foreground">
            本机极速初转后，自动用快速 AI 结合节目简介与热词修正同音错字和专有名词（2 小时全程约 2 分钟，保留原时间轴）。
          </Text>
          <View class="gap-1.5 pt-2 border-t border-border/60">
            <Text class="text-[11.5px] font-medium text-muted-foreground">精校模型</Text>
            <View class="flex-row flex-wrap gap-1.5">
              <SipButton
                size="xs"
                label="跟随默认 AI"
                variant={() => (proofreadProviderId() === "" ? "primary" : "secondary")}
                disabled={saving}
                onPress={() => void saveProofreadProvider("")}
              />
              <Each of={readyLlmProviders()}>
                {(p) => (
                  <SipButton
                    size="xs"
                    label={p().name}
                    variant={() => (proofreadProviderId() === p().id ? "primary" : "secondary")}
                    disabled={saving}
                    onPress={() => void saveProofreadProvider(p().id)}
                  />
                )}
              </Each>
            </View>
          </View>
        </View>
      </If>
    </View>
  );
}

export function SettingsTtsSection() {
  const localModel = signal("");
  const m5Label = () => t("m5.label");
  const sub = computed(() => (unifiedSettings()?.subcast ?? {}) as Record<string, unknown>);
  const selectedEngine = signal<string>("edge");
  const selectedVoice = signal<string>("zh-CN-YunxiNeural");
  const ttsRate = signal<number>(1.0);
  const ttsKeyInput = signal("");
  const editingTtsKey = signal(false);
  const previewBusy = signal(false);
  const playingPreview = signal(false);
  const previewTargetVoice = signal<string | null>(null);
  const saving = signal(false);
  const autoSavedNotice = signal(false);
  let hydrated = false;
  let previewSeq = 0;
  let saveSeq = 0;
  let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;

  effect(() => {
    const s = sub();
    if (hydrated || !unifiedSettings()) return;
    hydrated = true;
    const profile = resolveActiveTtsProfile();
    const engine = profile.engine === "macos" ? "system" : profile.engine;
    selectedEngine.set(engine);
    selectedVoice.set(profile.voice);
    if (engine === "local") localModel.set(profile.model ?? "");
    if (engine === "system") loadSystemVoices();
    if (typeof s.ttsRate === "number" && s.ttsRate > 0) {
      ttsRate.set(s.ttsRate);
    }
  });

  let previewAudio: AudioPlayer | null = null;

  function stopPreview() {
    previewSeq += 1;
    if (previewAudio) {
      const old = previewAudio;
      previewAudio = null;
      safeDisposeAudioPlayer(old);
    }
    previewBusy.set(false);
    playingPreview.set(false);
    previewTargetVoice.set(null);
  }

  cleanup(() => {
    stopPreview();
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
  });

  const activePreset = computed(() =>
    unifiedSettings()?.ttsPresets?.find((t) => t.id === selectedEngine())
  );

  const rankedPresets = computed(() => (unifiedSettings()?.ttsPresets ?? [])
    .filter(p => p.id !== "local" && p.id !== "neutts")
    .sort((a, b) => ttsRecommendation(a.id) - ttsRecommendation(b.id)));
  const keyHint = () => {
    const source = activePreset()?.keySource;
    return source === "model" ? t("speech.modelKey") : source === "asr" ? t("speech.asrKey")
      : source === "tts" ? t("speech.dedicated") : t("speech.needKey");
  };
  const engineReady = computed(() => {
    const p = activePreset();
    if (!p) return false;
    return !p.needsKey || Boolean(p.hasKey);
  });

  const activeCatalog = computed(() => TTS_VOICE_CATALOG[selectedEngine()]);

  const voiceSuggestions = computed<TtsVoiceOption[]>(() => {
    if (selectedEngine() === "system") {
      const voices = systemVoices();
      const selected = voices.find((voice) => voice.id === selectedVoice());
      const top = voices.slice(0, 12);
      if (selected && !top.includes(selected)) top.unshift(selected);
      return top.map((voice) => ({ id: voice.id, label: `${voice.name} · ${voice.lang}` }));
    }
    if (selectedEngine() === "local") return localVoices(localModel());
    const cat = activeCatalog();
    if (cat && cat.voices.length > 0) return cat.voices;
    const def = activePreset()?.voice;
    return def ? [{ id: def, label: `默认音色 (${def})` }] : [];
  });

  async function importNeu() {
    try {
      const result = await sipApi.importNeuTts();
      if (!result) return;
      unifiedSettings.set(result);
      pickEngine("neutts");
    } catch { notify(t("neu.failed"), "error"); }
  }

  function rememberedLocalVoice(modelId: string): string | null {
    const localSvc = (sub().ttsServices as Record<string, Record<string, unknown>> | undefined)?.local;
    const modelVoices = (localSvc?.modelVoices as Record<string, unknown> | undefined) ?? {};
    const fromMap = modelVoices[modelId];
    if (typeof fromMap === "string" && localVoices(modelId).some((v) => v.id === fromMap)) {
      return fromMap;
    }
    if (localSvc?.model === modelId && typeof localSvc?.voice === "string" && localVoices(modelId).some((v) => v.id === localSvc.voice)) {
      return localSvc.voice;
    }
    return null;
  }

  function rememberedEngineVoice(id: string): string | null {
    const ttsServices = (sub().ttsServices as Record<string, Record<string, unknown>> | undefined) ?? {};
    const fromSvc = ttsServices[id]?.voice;
    if (typeof fromSvc === "string" && fromSvc.trim()) {
      return ttsVoiceId(id, fromSvc);
    }
    const curSubEngine = typeof sub().ttsEngine === "string" ? sub().ttsEngine : "";
    const curSubVoice = typeof sub().ttsVoice === "string" ? (sub().ttsVoice as string).trim() : "";
    if (curSubEngine === id && curSubVoice) {
      return ttsVoiceId(id, curSubVoice);
    }
    return null;
  }

  function firstVoiceForEngine(id: string, presetVoice?: string): string {
    if (id === "system") return systemVoices()[0]?.id ?? "";
    return TTS_VOICE_CATALOG[id]?.voices[0]?.id || presetVoice || "";
  }

  function selectLocal(id: string) {
    if (id === "neutts") { pickEngine(id); return; }
    stopPreview();
    const remembered = rememberedLocalVoice(id);
    const voice = remembered ?? localVoices(id)[0]?.id ?? "";
    localModel.set(id);
    selectedEngine.set("local");
    selectedVoice.set(voice);
    ttsKeyInput.set("");
    editingTtsKey.set(false);
    void autoSaveTts("local", voice, ttsRate());
    if (!remembered && voice) {
      void playVoicePreview(voice);
    }
  }

  function pickEngine(id: string, opts?: { autoPreview?: boolean }) {
    stopPreview();
    selectedEngine.set(id);
    const p = unifiedSettings()?.ttsPresets?.find((t) => t.id === id);
    const remembered = rememberedEngineVoice(id);
    const nextVoice = remembered ?? firstVoiceForEngine(id, p?.voice);
    selectedVoice.set(nextVoice);
    if (id === "system") loadSystemVoices();
    ttsKeyInput.set("");
    editingTtsKey.set(false);
    const ready = Boolean(p && (!p.needsKey || p.hasKey));
    if (opts?.autoPreview !== false && ready && !remembered) {
      void autoSaveTts(id, nextVoice, ttsRate());
      void playVoicePreview(nextVoice);
    } else if (id === "m5" || id === "neutts") {
      void autoSaveTts(id, nextVoice, ttsRate());
    }
  }

  async function autoSaveTts(engine: string, voice: string, rate: number) {
    const p = unifiedSettings()?.ttsPresets?.find((t) => t.id === engine);
    if (!p || (p.needsKey && !p.hasKey)) return;
    const mySeq = ++saveSeq;
    try {
      await persistTtsProfile(
        {
          engine,
          voice: voice.trim() || p.voice,
          protocol: p.protocol,
          model: engine === "local" ? localModel() : p.model,
          baseUrl: p.baseUrl,
          resource: p.resource ?? undefined,
        },
        { rate }
      );
      if (mySeq !== saveSeq) return;
      autoSavedNotice.set(true);
      if (autoSaveTimer) clearTimeout(autoSaveTimer);
      autoSaveTimer = setTimeout(() => {
        autoSavedNotice.set(false);
        autoSaveTimer = null;
      }, 2200);
    } catch {
      // silent fallback: user can still click manual save
    }
  }

  async function saveTtsSettings(useSharedKey?: boolean) {
    const u = unifiedSettings();
    if (!u || saving()) return;
    saving.set(true);
    try {
      const id = selectedEngine();
      const prevServices =
        (u.subcast.ttsServices as Record<string, Record<string, unknown>>) ?? {};
      const prevLocal = prevServices.local ?? {};
      const prevModelVoices = (prevLocal.modelVoices as Record<string, string> | undefined) ?? {};
      const nextSubcast = {
        ...u.subcast,
        ttsEngine: id,
        ttsVoice: selectedVoice().trim(),
        ttsRate: ttsRate(),
        ttsServices: {
          ...prevServices,
          [id]: {
            ...(prevServices[id] ?? {}),
            ...(id === "local"
              ? {
                  model: localModel(),
                  modelVoices: { ...prevModelVoices, [localModel()]: selectedVoice().trim() },
                }
              : {}),
            voice: selectedVoice().trim(),
            ...(id === "deepseek" && (useSharedKey !== undefined || ttsKeyInput().trim())
              ? { useSharedKey: useSharedKey ?? false } : {}),
          },
        },
      };
      const payload: Parameters<typeof sipApi.saveSettings>[0] = { subcast: nextSubcast };
      if (useSharedKey === undefined && ttsKeyInput().trim()) {
        payload.apiKey = { provider: `tts.${id}`, key: ttsKeyInput().trim() };
      }
      const saved = await sipApi.saveSettings(payload);
      unifiedSettings.set(saved);
      ttsKeyInput.set("");
      editingTtsKey.set(false);
      autoSavedNotice.set(false);
      notify(`朗读引擎已保存（${activePreset()?.name ?? id}）`);
    } catch (e) {
      notify(`保存朗读设置失败：${String(e)}`, "error");
    } finally {
      saving.set(false);
    }
  }

  async function playVoicePreview(voiceId: string, rateOverride?: number) {
    stopPreview();
    sipTts.stopPreview();
    if (sipTts.state() === "playing" || sipTts.state() === "loading") {
      sipTts.pause();
    }
    if (globalAudioPlaying()) {
      pauseGlobalEpisode();
    }
    const mySeq = previewSeq;
    const engine = selectedEngine();
    const p = activePreset();
    const targetVoice = voiceId.trim() || p?.voice || "";
    const rate = normalizeRate(rateOverride ?? ttsRate());
    const localRate = (engine === "local" && (localModel() === "pokka" || localModel() === "pokka-full")) || engine === "neutts" || engine === "m5" || engine === "deepseek";
    const synthRate = localRate ? 1 : rate > 2 ? 1.5 : 1;
    const playRate = localRate ? Math.min(2, rate) : rate > 2 ? Math.min(2, rate / 1.5) : rate;
    previewTargetVoice.set(targetVoice);
    previewBusy.set(true);
    try {
      const res = await sipApi.ttsPreview({
        engine,
        protocol: p?.protocol,
        voice: targetVoice,
        model: engine === "local" ? localModel() : p?.model,
        baseUrl: p?.baseUrl,
        resource: p?.resource ?? undefined,
        rate: synthRate,
        text: ttsPreviewTextForVoice(engine, targetVoice),
      });
      if (mySeq !== previewSeq) return;
      const fileUrl = toFileUrl(res.path);
      const audio = new AudioPlayer(fileUrl, { rate: Math.max(0.5, Math.min(2.0, playRate)) });
      previewAudio = audio;
      audio.on("end", () => {
        if (mySeq !== previewSeq) return;
        playingPreview.set(false);
        previewTargetVoice.set(null);
      });
      audio.on("error", () => {
        if (mySeq !== previewSeq) return;
        playingPreview.set(false);
        previewTargetVoice.set(null);
      });
      await audio.play();
      if (mySeq !== previewSeq) {
        safeDisposeAudioPlayer(audio);
        return;
      }
      previewBusy.set(false);
      playingPreview.set(true);
    } catch (e) {
      if (mySeq !== previewSeq) return;
      previewBusy.set(false);
      playingPreview.set(false);
      previewTargetVoice.set(null);
      notify(`朗读试听失败：${String(e)}`, "error");
    }
  }

  function onPickVoiceChip(voiceId: string) {
    const isSameActive =
      previewTargetVoice() === voiceId && (playingPreview() || previewBusy());
    if (isSameActive) {
      stopPreview();
      return;
    }
    selectedVoice.set(voiceId);
    if (engineReady()) {
      void playVoicePreview(voiceId);
      void autoSaveTts(selectedEngine(), voiceId, ttsRate());
    } else {
      stopPreview();
    }
  }

  function onPickRate(rate: number) {
    const normalized = normalizeRate(rate);
    const wasPlaying = playingPreview();
    ttsRate.set(normalized);
    if (engineReady()) {
      void autoSaveTts(selectedEngine(), selectedVoice().trim(), normalized);
      if (wasPlaying) {
        void playVoicePreview(selectedVoice().trim() || activePreset()?.voice || "", normalized);
      }
    }
  }

  return (
    <View class="gap-5">
      <View class="rounded-2xl border border-border bg-card p-5 gap-4">
        <View class="flex-row items-center gap-2">
          <Ico icon={Volume2} size={14} class={SIP_ACCENT.icon} />
          <Text class="text-[14px] font-semibold text-foreground">朗读引擎</Text>
          <Text class="text-[12px] text-muted-foreground">{t("speech.recommend")}</Text>
        </View>

        <SettingsSwitchRow title={t("speech.highlight")} testID="speech-highlight" checked={speechHighlight}
          onToggle={() => void saveSpeechOption({sipSpeechHighlight:!speechHighlight()}).catch(() => notify(t("speech.failed"),"error"))} />
        <NeuDownload manual={importNeu} enabled={(voice) => {
          stopPreview();
          selectedEngine.set("neutts");
          selectedVoice.set(voice);
          ttsKeyInput.set("");
          editingTtsKey.set(false);
        }} />
        <If when={!!unifiedSettings()?.localTts?.supported || !!unifiedSettings()?.ttsPresets.some(p => p.id === "neutts")}>
          <LocalVoiceModels current={() => selectedEngine() === "local" ? localModel() : selectedEngine()}
            select={selectLocal} removed={(id) => {
              if (selectedEngine() === "local" ? localModel() === id : selectedEngine() === id) {
                pickEngine("system", { autoPreview: false });
                localModel.set("");
              }
            }} />
        </If>
        {/* Engine Chips */}
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={rankedPresets()}>
            {(t) => {
              const active = () => selectedEngine() === t().id;
              return (
                <View
                  testID={`tts-engine-${t().id}`}
                  onPress={() => pickEngine(t().id)}
                  role="button"
                  style={{ cursor: "pointer" }}
                  class={
                    active()
                      ? "flex-row items-center justify-center gap-1 rounded-lg border border-transparent bg-primary px-3 py-1.5 active:opacity-75"
                      : "flex-row items-center justify-center gap-1 rounded-lg border border-border bg-sidebar hover:bg-accent px-3 py-1.5 active:opacity-75"
                  }
                >
                  <Text
                    class={
                      active()
                        ? "text-[12px] font-medium text-primary-foreground"
                        : "text-[12px] text-muted-foreground"
                    }
                  >
                    {t().id === "m5" ? m5Label() : t().name}
                  </Text>
                  <If when={t().id !== "m5" && (!t().needsKey || t().hasKey)}>
                    <Ico
                      icon={Check}
                      size={11}
                      class={active() ? "text-primary-foreground" : SIP_ACCENT.icon}
                    />
                  </If>
                </View>
              );
            }}
          </Each>
        </View>

        {/* Voice Selection */}
        <View class="rounded-xl border border-border bg-sidebar p-4 gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5 flex-1">
              <Text class="text-[12px] font-semibold text-muted-foreground">
                音色与语速（{selectedEngine() === "local" ? localModels().find(m => m.id === localModel())?.label : activePreset()?.name ?? selectedEngine()}）
              </Text>
              <Text class="text-[11px] text-muted-foreground/80">
                {engineReady() ? "· 点击音色即可试听" : "· 配置密钥后点击音色可试听"}
              </Text>
            </View>
            <If when={Boolean(activeCatalog()?.docsUrl)}>
              <View
                testID="tts-voice-docs-link"
                onPress={() => {
                  const url = activeCatalog()?.docsUrl;
                  if (url) void openUrl(url);
                }}
                role="button"
                tooltip={
                  <SipTooltip
                    label={() => `在浏览器打开 ${activeCatalog()?.docsLabel ?? "官方音色表"}`}
                  />
                }
                style={{ cursor: "pointer" }}
                class="flex-row items-center gap-1 rounded-md px-2 py-0.5 hover:bg-accent active:opacity-75"
              >
                <Text class={`text-[11px] font-medium ${SIP_ACCENT.text}`}>
                  查看全部音色 ID
                </Text>
                <Ico icon={ExternalLink} size={11} class={SIP_ACCENT.icon} />
              </View>
            </If>
          </View>

          <If when={voiceSuggestions().length > 0} else={
            <If when={selectedEngine() === "system"}>
              <View class="flex-row flex-wrap gap-1.5">
                <View
                  testID="tts-voice-chip-default"
                  onPress={() => onPickVoiceChip("")}
                  role="button"
                  style={{ cursor: "pointer" }}
                  class={
                    playingPreview() && previewTargetVoice() === ""
                      ? "flex-row items-center gap-1.5 rounded-lg bg-sip-dot/15 border border-sip-dot/30 px-2.5 py-1 active:opacity-75"
                      : "flex-row items-center gap-1.5 rounded-lg bg-sip-dot/10 border border-sip-dot/22 px-2.5 py-1 active:opacity-75"
                  }
                >
                  <View class="w-3 h-3 items-center justify-center">
                    <If
                      when={previewBusy() && previewTargetVoice() === ""}
                      else={
                        <If
                          when={playingPreview() && previewTargetVoice() === ""}
                          else={<Ico icon={Volume2} size={11} class="text-sip-accent/70" />}
                        >
                          <Ico icon={Square} size={9} class={SIP_ACCENT.icon} />
                        </If>
                      }
                    >
                      <SipSpinner size={11} />
                    </If>
                  </View>
                  <Text class="text-[11px] text-foreground">默认系统音色</Text>
                </View>
              </View>
            </If>
          }>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={voiceSuggestions()}>
                {(v) => {
                  const voiceLabel = () => (selectedEngine() === "neutts" || selectedEngine() === "m5") ? v().label : v().id;
                  const isSelected = () => selectedVoice() === v().id;
                  const isLoading = () => previewBusy() && previewTargetVoice() === v().id;
                  const isPlaying = () => playingPreview() && previewTargetVoice() === v().id;
                  return (
                    <View
                      testID={`tts-voice-chip-${v().id}`}
                      onPress={() => onPickVoiceChip(v().id)}
                      role="button"
                      tooltip={
                        <SipTooltip
                          label={() =>
                            isPlaying()
                              ? `点击停止试听 · ${voiceLabel()}`
                              : isLoading()
                                ? `正在合成试听 · ${voiceLabel()}`
                                : engineReady()
                                  ? `点击试听并选用 · ${voiceLabel()}`
                                  : `音色 ID: ${v().id}`
                          }
                        />
                      }
                      style={{ cursor: "pointer" }}
                      class={
                        isPlaying()
                          ? "flex-row items-center gap-1.5 rounded-lg bg-sip-dot/15 border border-sip-dot/30 px-2.5 py-1 active:opacity-75"
                          : isSelected()
                            ? "flex-row items-center gap-1.5 rounded-lg bg-sip-dot/10 border border-sip-dot/22 px-2.5 py-1 active:opacity-75"
                            : "flex-row items-center gap-1.5 rounded-lg border border-border bg-card hover:bg-accent px-2.5 py-1 active:opacity-75"
                      }
                    >
                      <If when={isSelected() || isLoading() || isPlaying()}>
                        <View class="w-3 h-3 items-center justify-center">
                          <If
                            when={isLoading()}
                            else={
                              <If
                                when={isPlaying()}
                                else={<Ico icon={Volume2} size={11} class="text-sip-accent/70" />}
                              >
                                <Ico icon={Square} size={9} class={SIP_ACCENT.icon} />
                              </If>
                            }
                          >
                            <SipSpinner size={11} />
                          </If>
                        </View>
                      </If>
                      <Text class="text-[11px] text-foreground">{v().label}</Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <View class="flex-row items-center gap-3">
            <If when={selectedEngine() !== "local" && selectedEngine() !== "neutts" && selectedEngine() !== "m5" && selectedEngine() !== "deepseek"}>
              <View class="flex-1 gap-1">
                <Text class="text-[11px] text-muted-foreground">自定义音色 ID</Text>
                <View class="flex-row items-center gap-1.5">
                  <View class="flex-1 rounded-lg border border-border bg-card px-3 py-1.5">
                    <Input
                      value={selectedVoice()}
                      placeholder="输入音色 ID（支持复刻音色）"
                      onChange={(e) => selectedVoice.set(e.value)}
                      onSubmit={() => {
                        if (engineReady()) {
                          void playVoicePreview(selectedVoice().trim() || activePreset()?.voice || "");
                        }
                      }}
                      class="text-[12px] text-foreground"
                    />
                  </View>
                  <View
                    testID="tts-custom-voice-preview"
                    role="button"
                    tooltip={<SipTooltip label={() => (playingPreview() || previewBusy() ? "停止试听" : "试听当前音色 ID")} />}
                    style={{ cursor: engineReady() ? "pointer" : "default", opacity: engineReady() ? 1 : 0.45 }}
                    class="h-8 w-8 rounded-lg border border-border bg-card hover:bg-accent items-center justify-center active:opacity-75"
                    onPress={() => {
                      if (!engineReady()) return;
                      if (playingPreview() || previewBusy()) stopPreview();
                      else void playVoicePreview(selectedVoice().trim() || activePreset()?.voice || "");
                    }}
                  >
                    <If
                      when={previewBusy()}
                      else={
                        <Ico
                          icon={playingPreview() ? Square : Volume2}
                          size={12}
                          class={playingPreview() ? SIP_ACCENT.icon : "text-muted-foreground"}
                        />
                      }
                    >
                      <SipSpinner size={11} />
                    </If>
                  </View>
                </View>
              </View>
            </If>
            <View class="gap-1">
              <Text class="text-[11px] text-muted-foreground">默认语速</Text>
              <RateMenu
                testID="settings-tts-rate"
                reading
                above={false}
                align="start"
                rate={ttsRate}
                change={onPickRate}
                capHint={() =>
                  ttsRate() > 2 && !ttsSupportsSpeedAbove2(selectedEngine(), selectedEngine() === "local" ? localModel() : undefined)
                    ? "当前音色内核最高 2.0×"
                    : null
                }
              />
            </View>
          </View>

          <If when={Boolean(activePreset()?.needsKey)}>
            <View class="gap-2">
              <View class="flex-row items-center flex-wrap gap-2">
                <Text class="text-[12px] text-muted-foreground">{keyHint()}</Text>
                <If when={Boolean(activeCatalog()?.keyUrl)}>
                  <SipButton testID="tts-get-key" label={t("speech.getKey")} size="xs" variant="secondary"
                    onPress={() => { const url = activeCatalog()?.keyUrl; if (url) void openUrl(url); }} />
                </If>
                <If when={Boolean(activeCatalog()?.docsUrl)}>
                  <SipButton testID="tts-docs" label={t("speech.setup")} size="xs" variant="ghost"
                    onPress={() => { const cat = activeCatalog(); const url = cat?.setupUrl || cat?.docsUrl; if (url) void openUrl(url); }} />
                </If>
                <If when={selectedEngine() === "deepseek" && activePreset()?.hasDedicatedKey &&
                    (activePreset()?.hasSharedKey || activePreset()?.keySource !== "tts")}>
                  <SipButton testID="tts-switch-key" size="xs" variant="secondary" loading={saving}
                    label={() => activePreset()?.keySource === "tts" ? t("speech.reuse") : t("speech.useDedicated")}
                    onPress={() => { stopPreview(); void saveTtsSettings(activePreset()?.keySource === "tts"); }} />
                </If>
              </View>
              <SettingsSecretField
                testID="tts-api-key-field"
                label="朗读密钥"
                hasSavedKey={() => activePreset()?.keySource === "tts" || (activePreset()?.keySource === undefined && Boolean(activePreset()?.hasKey))}
                editing={() => editingTtsKey()}
                onToggleEdit={(v) => editingTtsKey.set(v)}
                value={() => ttsKeyInput()}
                onChange={(v) => ttsKeyInput.set(v)}
                placeholder={() => t("speech.placeholder")}
              />
            </View>
          </If>

          <View class="flex-row items-center justify-end gap-3">
            <If when={autoSavedNotice()}>
              <View class="flex-row items-center gap-1">
                <Ico icon={Check} size={12} class={SIP_ACCENT.icon} />
                <Text class={`text-[11.5px] font-medium ${SIP_ACCENT.text}`}>
                  已自动保存
                </Text>
              </View>
            </If>
            <SipButton
              label="保存朗读设置"
              loadingLabel="保存中…"
              size="md"
              variant="primary"
              loading={saving}
              onPress={() => saveTtsSettings()}
            />
          </View>
        </View>
      </View>
    </View>
  );
}

export function SettingsVoicePanel() {
  const activeTab = () => (settingsSubTab() === "tts" ? "tts" : "asr");

  return (
    <View class="gap-4">
      <SettingsSegmentedTabs
        tabs={[
          { id: "asr", label: t("settings.tabs.voiceAsr") },
          { id: "tts", label: t("settings.tabs.voiceTts") },
        ]}
        value={activeTab}
        onChange={(id) => settingsSubTab.set(id)}
      />

      <If when={activeTab() === "tts"} else={<SettingsAsrSection />}>
        <SettingsTtsSection />
      </If>
    </View>
  );
}
