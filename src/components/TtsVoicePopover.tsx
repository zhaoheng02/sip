/**
 * [INPUT]: ttsCatalog 提供本机模型/音色、云端目录与预览键。sipTts 提供一键直切、整行选中试听与无损预览。
 * [OUTPUT]: 导出 buildTtsEngineGroups、chipKeyForProfile、TtsEngineChip 与 TtsVoicePopover。顶部按「云端 / 本地」两行平铺（所有已安装离线模型如 Pokka Mini、MiliTTS、Pokka Q8、NeuTTS Mini、M5、系统语音直接可见；未配置云端默认折叠为「+ 更多」），点击整行即选中并播放/试听，搜索跨全部就绪引擎检索，最近使用精简为最多 4 枚快捷胶囊。
 * [POS]: Reusable voice & model picker popup anchored to TtsTransportBar and GlobalMiniPlayer
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, computed, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import { notify, openSettingsPage, unifiedSettings } from "../store/appStore";
import { isMacPlatform } from "../utils/desktopPlatform";
import {
  SYSTEM_TTS_ENGINE,
  systemVoices,
  loadSystemVoices,
  loadingSystemVoices,
  engineDisplayName,
  installedModel,
  localModels,
  localVoices,
  savedLocalModelVoice,
  findTtsPreset,
  formatTtsVoiceLabel,
  getRecentTtsChoices,
  getTtsModelOptions,
  isTtsEngineReady,
  ttsVoiceId,
  ttsPreviewKey,
  ttsPreviewTextForVoice,
  persistRecentTtsChoices,
  persistTtsProfile,
  resolveActiveTtsProfile,
  TTS_VOICE_CATALOG,
  ttsChoiceKey,
  type TtsModelOption,
  type TtsProfile,
  type TtsRecentChoice,
  type TtsVoiceOption,
} from "../utils/ttsCatalog";
import { sipTts } from "../utils/ttsController";
import { SIP_ACCENT } from "../utils/tokens";
import {
  Check,
  Cpu,
  History,
  Ico,
  RefreshCw,
  Search,
  Settings,
  Square,
  Trash2,
  Volume2,
  X,
} from "./Icons";
import { NeuDownload } from "./NeuDownload";
import { SipSpinner } from "./SipArt";
import { SipTooltip } from "./SipTooltip";

export interface TtsEngineChip {
  key: string;
  engine: string;
  localModel?: string;
  label: string;
  group: "cloud" | "local";
  ready: boolean;
}

const CLOUD_ENGINE_ORDER = [
  "doubao",
  "deepseek",
  "mimo",
  "edge",
  "openai",
  "qwen",
  "siliconflow",
  "minimax",
  "elevenlabs",
  "custom",
] as const;

const CLOUD_SHORT_LABELS: Record<string, string> = {
  doubao: "豆包",
  deepseek: "DeepSeek",
  mimo: "小米 MiMo",
  edge: "Edge",
  openai: "OpenAI",
  qwen: "通义千问",
  siliconflow: "硅基流动",
  minimax: "MiniMax",
  elevenlabs: "ElevenLabs",
  custom: "自定义",
};

const LOCAL_MODEL_ORDER = ["pokka", "mili", "pokka-full", "kokoro", "melo"] as const;

const MAX_RECENT_PILLS = 4;

export function chipKeyForProfile(profile: Pick<TtsProfile, "engine" | "model">): string {
  if (profile.engine === "local") {
    return `local:${profile.model || installedModel() || "pokka"}`;
  }
  if (profile.engine === "system" || profile.engine === "macos") {
    return SYSTEM_TTS_ENGINE;
  }
  return profile.engine;
}

export function buildTtsEngineGroups(): {
  cloudReady: TtsEngineChip[];
  cloudUnconfigured: TtsEngineChip[];
  localChips: TtsEngineChip[];
} {
  const cloudReady: TtsEngineChip[] = [];
  const cloudUnconfigured: TtsEngineChip[] = [];
  for (const id of CLOUD_ENGINE_ORDER) {
    const ready = isTtsEngineReady(id);
    const chip: TtsEngineChip = {
      key: id,
      engine: id,
      label: CLOUD_SHORT_LABELS[id] || engineDisplayName(id),
      group: "cloud",
      ready,
    };
    if (ready) cloudReady.push(chip);
    else cloudUnconfigured.push(chip);
  }

  const installed = localModels().filter((m) => m.installed);
  const rank = (id: string) => {
    const idx = (LOCAL_MODEL_ORDER as readonly string[]).indexOf(id);
    return idx === -1 ? LOCAL_MODEL_ORDER.length : idx;
  };
  const sortedLocal = [...installed].sort((a, b) => rank(a.id) - rank(b.id));
  const localChips: TtsEngineChip[] = sortedLocal.map((m) => ({
    key: `local:${m.id}`,
    engine: "local",
    localModel: m.id,
    label: m.label,
    group: "local",
    ready: true,
  }));

  if (findTtsPreset("neutts")) {
    localChips.push({
      key: "neutts",
      engine: "neutts",
      label: "NeuTTS Mini",
      group: "local",
      ready: true,
    });
  }
  if (findTtsPreset("m5")) {
    localChips.push({
      key: "m5",
      engine: "m5",
      label: "M5",
      group: "local",
      ready: true,
    });
  }
  localChips.push({
    key: SYSTEM_TTS_ENGINE,
    engine: SYSTEM_TTS_ENGINE,
    label: "系统语音",
    group: "local",
    ready: true,
  });

  return { cloudReady, cloudUnconfigured, localChips };
}

function savedModelForEngine(engine: string): string {
  const u = unifiedSettings();
  const sub = (u?.subcast ?? {}) as Record<string, unknown>;
  const services = (sub.ttsServices as Record<string, Record<string, unknown>> | undefined) ?? {};
  const svc = services[engine] ?? (engine === "macos" ? services.system : undefined) ?? {};
  const preset = findTtsPreset(engine);
  const fromSvc = typeof svc.model === "string" ? svc.model.trim() : "";
  if (engine === "local") return installedModel(fromSvc || preset?.model);
  if (fromSvc) return fromSvc;
  if (preset?.model) return preset.model;
  return TTS_VOICE_CATALOG[engine]?.models?.[0]?.id ?? "";
}

function defaultVoiceForEngine(engine: string): string {
  const u = unifiedSettings();
  const sub = (u?.subcast ?? {}) as Record<string, unknown>;
  const services = (sub.ttsServices as Record<string, Record<string, unknown>> | undefined) ?? {};
  const svc = services[engine] ?? (engine === "macos" ? services.system : undefined) ?? {};
  const fromSvc = typeof svc.voice === "string" ? svc.voice.trim() : "";
  if (fromSvc) return ttsVoiceId(engine, fromSvc);
  const preset = findTtsPreset(engine);
  if (preset?.voice) return preset.voice;
  if (engine === SYSTEM_TTS_ENGINE) return systemVoices()[0]?.id || "";
  return TTS_VOICE_CATALOG[engine]?.voices[0]?.id || "";
}

function buildProfileFor(engine: string, voice: string, extra?: Partial<TtsRecentChoice>): TtsProfile {
  const u = unifiedSettings();
  const sub = (u?.subcast ?? {}) as Record<string, unknown>;
  const services = (sub.ttsServices as Record<string, Record<string, unknown>> | undefined) ?? {};
  const svc = services[engine] ?? (engine === "macos" ? services.system : undefined) ?? {};
  const preset = findTtsPreset(engine);
  const resolvedModel =
    extra?.model?.trim() ||
    (typeof svc.model === "string" && svc.model.trim()) ||
    preset?.model ||
    undefined;
  const resolvedResource =
    extra?.resource?.trim() ||
    (engine === "doubao" && resolvedModel ? resolvedModel : undefined) ||
    (typeof svc.resource === "string" && svc.resource.trim()) ||
    preset?.resource ||
    undefined;
  return {
    engine,
    voice,
    protocol: engine === "local" ? "local" : (typeof svc.protocol === "string" && svc.protocol) || preset?.protocol,
    model: resolvedModel,
    baseUrl: extra?.baseUrl || (typeof svc.baseUrl === "string" && svc.baseUrl) || preset?.baseUrl,
    resource: resolvedResource,
  };
}

function voicesForChipDescriptor(chip: TtsEngineChip, active: TtsProfile): TtsVoiceOption[] {
  if (chip.engine === SYSTEM_TTS_ENGINE) {
    return systemVoices().map((v) => ({
      id: v.id,
      label:
        v.friendlyName ||
        `${v.name} · ${v.lang}${
          v.quality === "premium" ? " (Premium)" : v.quality === "enhanced" ? " (Enhanced)" : ""
        }`,
    }));
  }
  if (chip.engine === "local") {
    return localVoices(chip.localModel || savedModelForEngine("local"));
  }
  const cat = TTS_VOICE_CATALOG[chip.engine];
  const base = cat ? [...cat.voices] : [];
  if (chip.engine === "deepseek") return base;
  const preset = findTtsPreset(chip.engine);
  if (preset?.voice && !base.some((v) => v.id === preset.voice)) {
    base.unshift({ id: preset.voice, label: `默认音色（${preset.voice}）` });
  }
  if (active.engine === chip.engine && active.voice && !base.some((v) => v.id === active.voice)) {
    base.unshift({ id: active.voice, label: `${active.voice}（当前）` });
  }
  return base;
}

interface SearchHit {
  chip: TtsEngineChip;
  voice: TtsVoiceOption;
  model?: string;
}

export function TtsVoicePopover(props: {
  close: () => void;
  onSelectProfile?: (profile: TtsProfile) => void;
}) {
  const activeProfile = computed(() => sipTts.profile() || resolveActiveTtsProfile());
  const initialProfile = activeProfile();
  const initialKey = chipKeyForProfile(initialProfile);
  const browseKey = signal<string>(initialKey);
  const selectedModel = signal<string>(
    initialProfile.engine === "local"
      ? initialProfile.model || savedModelForEngine("local")
      : initialProfile.model || savedModelForEngine(initialProfile.engine || "edge")
  );
  const query = signal("");
  const showMoreCloud = signal(false);
  const modelFeedback = signal<string | null>(null);
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

  if (initialProfile.engine === SYSTEM_TTS_ENGINE || initialProfile.engine === "macos" || initialProfile.engine === "system") {
    loadSystemVoices();
  }

  cleanup(() => {
    sipTts.stopPreview();
    if (feedbackTimer) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
  });

  function flashModelFeedback(msg: string) {
    modelFeedback.set(msg);
    if (feedbackTimer) clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      modelFeedback.set(null);
      feedbackTimer = null;
    }, 1800);
  }

  const groups = computed(() => buildTtsEngineGroups());

  const allChips = computed<TtsEngineChip[]>(() => {
    const g = groups();
    return [...g.cloudReady, ...g.cloudUnconfigured, ...g.localChips];
  });

  const browseChip = computed<TtsEngineChip>(() => {
    const list = allChips();
    const key = browseKey();
    return list.find((c) => c.key === key) ?? list[0] ?? {
      key: SYSTEM_TTS_ENGINE,
      engine: SYSTEM_TTS_ENGINE,
      label: "系统语音",
      group: "local",
      ready: true,
    };
  });

  const hasNeuralLocal = computed(
    () => localModels().some((m) => m.installed) || Boolean(findTtsPreset("neutts"))
  );

  const isLiveReading = computed(() => {
    const curOwner = sipTts.ownerId();
    const st = sipTts.state();
    return Boolean(curOwner && curOwner !== "__tts_preview__" && (st === "playing" || st === "loading"));
  });

  const isLiveSwitching = computed(
    () => sipTts.state() === "loading" && !sipTts.previewingVoice()
  );

  const recentList = computed<TtsRecentChoice[]>(() =>
    getRecentTtsChoices()
      .filter((item) => item.engine !== "local" || (item.model && installedModel(item.model) === item.model))
      .filter((item) => (item.engine !== "m5" && item.engine !== "neutts") || findTtsPreset(item.engine))
      .slice(0, MAX_RECENT_PILLS)
  );

  const showMacVoiceGuide = computed(() => {
    if (!isMacPlatform() || browseChip().engine !== SYSTEM_TTS_ENGINE) return false;
    if (loadingSystemVoices()) return false;
    const voices = systemVoices();
    return !voices.some(
      (v) => /^zh/i.test(v.lang) && (v.quality === "premium" || v.quality === "enhanced")
    );
  });
  const guideDismissed = signal(false);
  const refreshingVoices = signal(false);

  async function refreshSystemVoices() {
    if (refreshingVoices()) return;
    refreshingVoices.set(true);
    try {
      const { voices } = await sipApi.listSystemVoices();
      const next = voices ?? [];
      systemVoices.set(next);
      const hasHqZh = next.some(
        (v) => /^zh/i.test(v.lang) && (v.quality === "premium" || v.quality === "enhanced")
      );
      notify(
        hasHqZh
          ? `已刷新：检测到 ${next.length} 个音色，包含自然中文人声`
          : `已刷新：当前共 ${next.length} 个音色`
      );
    } catch (e) {
      notify(`刷新音色失败：${String(e)}`, "error");
    } finally {
      refreshingVoices.set(false);
    }
  }

  const browseEngineReady = computed(() => browseChip().ready);

  const modelOptions = computed<TtsModelOption[]>(() => {
    const chip = browseChip();
    if (chip.engine === "local") return [];
    return getTtsModelOptions(chip.engine, selectedModel());
  });

  const voicesForChip = computed<TtsVoiceOption[]>(() =>
    voicesForChipDescriptor(browseChip(), activeProfile())
  );

  const searchResults = computed<SearchHit[]>(() => {
    const q = query().trim().toLocaleLowerCase();
    if (!q) return [];
    const g = groups();
    const active = activeProfile();
    const readyChips = [...g.cloudReady, ...g.localChips];
    const hits: SearchHit[] = [];
    for (const chip of readyChips) {
      const chipMatches = chip.label.toLocaleLowerCase().includes(q);
      const list = voicesForChipDescriptor(chip, active);
      for (const voice of list) {
        if (
          chipMatches ||
          voice.label.toLocaleLowerCase().includes(q) ||
          voice.id.toLocaleLowerCase().includes(q)
        ) {
          hits.push({
            chip,
            voice,
            model: chip.localModel || (chip.engine === active.engine ? active.model : savedModelForEngine(chip.engine)) || undefined,
          });
        }
      }
    }
    return hits;
  });

  function switchChip(chip: TtsEngineChip, overrideVoice?: string) {
    if (query().trim()) query.set("");
    browseKey.set(chip.key);
    const active = activeProfile();
    const targetModel =
      chip.localModel ??
      (active.engine === chip.engine && active.model ? active.model : savedModelForEngine(chip.engine));
    selectedModel.set(targetModel);
    modelFeedback.set(null);
    if (chip.engine === SYSTEM_TTS_ENGINE) loadSystemVoices();
    if (chip.ready && (overrideVoice || chipKeyForProfile(active) !== chip.key)) {
      const voice =
        overrideVoice ||
        (chip.localModel
          ? savedLocalModelVoice(chip.localModel)
          : defaultVoiceForEngine(chip.engine));
      const nextProf = buildProfileFor(chip.engine, voice, {
        model: targetModel || undefined,
      });
      sipTts.applyProfile(nextProf);
      props.onSelectProfile?.(nextProf);
      void persistTtsProfile(nextProf).catch((e) => {
        notify(`保存引擎失败：${String(e)}`, "error");
      });
    }
  }

  async function selectModel(modelId: string) {
    const chip = browseChip();
    selectedModel.set(modelId);
    const active = activeProfile();
    if (active.engine === chip.engine && isTtsEngineReady(chip.engine)) {
      const nextProf = buildProfileFor(
        chip.engine,
        active.voice || defaultVoiceForEngine(chip.engine),
        { model: modelId }
      );
      sipTts.applyProfile(nextProf);
      props.onSelectProfile?.(nextProf);
      flashModelFeedback("已切换");
      try {
        await persistTtsProfile(nextProf);
      } catch (e) {
        notify(`保存模型失败：${String(e)}`, "error");
      }
    }
  }

  async function selectAndPlayVoice(profile: TtsProfile) {
    if (!isTtsEngineReady(profile.engine)) {
      notify(`请先在「语音设置」中为 ${engineDisplayName(profile.engine)} 配置 API Key`, "error");
      return;
    }
    sipTts.selectAndAudition(profile, ttsPreviewTextForVoice(profile.engine, profile.voice));
    props.onSelectProfile?.(profile);
    try {
      await persistTtsProfile(profile);
    } catch (e) {
      notify(`保存音色失败：${String(e)}`, "error");
    }
  }

  async function clearRecent() {
    try {
      await persistRecentTtsChoices([]);
    } catch (e) {
      notify(`清空历史失败：${String(e)}`, "error");
    }
  }

  function openVoiceSettings() {
    sipTts.stopPreview();
    props.close();
    openSettingsPage("tts");
  }

  function renderChip(chip: TtsEngineChip) {
    const selected = () => browseChip().key === chip.key;
    const isCurrent = () => chipKeyForProfile(activeProfile()) === chip.key;
    return (
      <View
        onPress={() => switchChip(chip)}
        role="button"
        tooltip={
          chip.ready
            ? undefined
            : <SipTooltip label={`${chip.label} 尚未配置 API Key`} />
        }
        style={{ cursor: "pointer", opacity: chip.ready || selected() ? 1 : 0.58 }}
        class={
          selected()
            ? "flex-row items-center gap-1 rounded-md px-2 py-1 bg-sip-dot/15 active:opacity-75"
            : "flex-row items-center gap-1 rounded-md px-2 py-1 bg-muted/40 hover:bg-accent active:opacity-75"
        }
      >
        <If when={isCurrent()}>
          <If
            when={isLiveSwitching()}
            else={<View class="w-1.5 h-1.5 rounded-full bg-sip-dot" />}
          >
            <SipSpinner size={10} />
          </If>
        </If>
        <Text
          class={
            selected()
              ? `text-[11px] font-semibold ${SIP_ACCENT.text}`
              : "text-[11px] text-foreground"
          }
        >
          {chip.label}
        </Text>
      </View>
    );
  }

  function renderVoiceRow(
    label: string,
    prof: () => TtsProfile,
    isActive: () => boolean,
    isPreviewing: () => boolean,
    badge?: string,
    ready = true
  ) {
    return (
      <View
        onPress={() => void selectAndPlayVoice(prof())}
        role="button"
        style={{ cursor: "pointer", opacity: ready ? 1 : 0.58 }}
        class={
          isActive()
            ? "flex-row items-center justify-between gap-2 rounded-lg bg-sip-dot/12 px-3 h-10 active:opacity-75"
            : "flex-row items-center justify-between gap-2 rounded-lg border border-border/60 hover:bg-accent px-3 h-10 active:opacity-75"
        }
      >
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <If when={isActive()}>
            <If
              when={isLiveSwitching()}
              else={<Ico icon={Check} size={13} class={SIP_ACCENT.icon} />}
            >
              <SipSpinner size={12} />
            </If>
          </If>
          <Text
            class={
              isActive()
                ? `text-[12.5px] font-medium ${SIP_ACCENT.text} line-clamp-1`
                : "text-[12.5px] text-foreground line-clamp-1"
            }
          >
            {label}
          </Text>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={Boolean(badge)}>
            <View class="rounded bg-muted/50 px-1.5 py-0.5">
              <Text class="text-[10px] text-muted-foreground">{badge}</Text>
            </View>
          </If>
          <If
            when={isPreviewing()}
            else={
              <If
                when={isActive() && isLiveReading()}
                else={<Ico icon={Volume2} size={13} class="text-muted-foreground" />}
              >
                <View class="flex-row items-center gap-1">
                  <Text class={`text-[10.5px] font-medium ${SIP_ACCENT.text}`}>
                    {isLiveSwitching() ? "切换中…" : "朗读中"}
                  </Text>
                  <If when={!isLiveSwitching()}>
                    <Ico icon={Volume2} size={12.5} class={SIP_ACCENT.icon} />
                  </If>
                </View>
              </If>
            }
          >
            <View class="flex-row items-center gap-1">
              <Text class={`text-[10.5px] font-medium ${SIP_ACCENT.text}`}>
                {sipTts.state() === "loading" ? "加载中…" : "试听中"}
              </Text>
              <If
                when={sipTts.state() === "loading"}
                else={<Ico icon={Square} size={11} class={SIP_ACCENT.icon} />}
              >
                <SipSpinner size={11} />
              </If>
            </View>
          </If>
        </View>
      </View>
    );
  }

  return (
    <View class="w-[408px] rounded-2xl border border-border bg-card shadow-2xl overflow-hidden flex-col">
      {/* Header */}
      <View class="px-3.5 pt-3 pb-2.5 border-b border-border gap-2">
        <View class="flex-row items-center justify-between">
          <Text class="text-[13px] font-semibold text-foreground">朗读音色</Text>
          <View
            onPress={() => {
              sipTts.stopPreview();
              props.close();
            }}
            role="button"
            style={{ cursor: "pointer" }}
            class="w-6 h-6 rounded-md items-center justify-center hover:bg-accent active:opacity-75"
          >
            <Ico icon={X} size={13} class="text-muted-foreground" />
          </View>
        </View>

        {/* Cross-Engine Search */}
        <View class="flex-row items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 h-8">
          <Ico icon={Search} size={13} class="text-muted-foreground" />
          <Input
            value={query()}
            onChange={(e) => {
              query.set(e.value);
              if (e.value.trim()) loadSystemVoices();
            }}
            placeholder="搜索音色、模型或引擎…"
            class="flex-1 text-[12px] text-foreground bg-transparent"
          />
          <If when={query().length > 0}>
            <View
              onPress={() => query.set("")}
              role="button"
              style={{ cursor: "pointer" }}
              class="w-5 h-5 rounded items-center justify-center hover:bg-accent active:opacity-75"
            >
              <Ico icon={X} size={11} class="text-muted-foreground" />
            </View>
          </If>
        </View>

        <NeuDownload
          enabled={(voice) => {
            switchChip(
              { key: "neutts", engine: "neutts", label: "NeuTTS Mini", group: "local", ready: true },
              voice
            );
          }}
        />

        {/* Two-Row Grouped Engine Switcher: 云端 / 本地 */}
        <View class="gap-1.5">
          {/* Row 1: 云端 */}
          <View class="flex-row items-start gap-2">
            <Text class="w-7 shrink-0 text-[11px] font-medium text-muted-foreground pt-1">云端</Text>
            <View class="flex-1 flex-row flex-wrap gap-1">
              <Each of={groups().cloudReady}>{(chip) => renderChip(chip())}</Each>
              <If when={showMoreCloud()}>
                <Each of={groups().cloudUnconfigured}>{(chip) => renderChip(chip())}</Each>
              </If>
              <If when={groups().cloudUnconfigured.length > 0}>
                <View
                  onPress={() => showMoreCloud.update((v) => !v)}
                  role="button"
                  style={{ cursor: "pointer" }}
                  class="flex-row items-center rounded-md border border-border/60 px-2 py-1 hover:bg-accent active:opacity-75"
                >
                  <Text class="text-[11px] text-muted-foreground">
                    {showMoreCloud() ? "收起" : `+ 更多 (${groups().cloudUnconfigured.length})`}
                  </Text>
                </View>
              </If>
            </View>
          </View>

          {/* Row 2: 本地 */}
          <View class="flex-row items-start gap-2">
            <Text class="w-7 shrink-0 text-[11px] font-medium text-muted-foreground pt-1">本地</Text>
            <View class="flex-1 flex-row flex-wrap gap-1">
              <Each of={groups().localChips}>{(chip) => renderChip(chip())}</Each>
              <If when={!hasNeuralLocal()}>
                <View
                  onPress={openVoiceSettings}
                  role="button"
                  style={{ cursor: "pointer" }}
                  class="flex-row items-center rounded-md border border-border/60 px-2 py-1 hover:bg-accent active:opacity-75"
                >
                  <Text class="text-[11px] text-muted-foreground">+ 下载离线模型</Text>
                </View>
              </If>
            </View>
          </View>
        </View>
      </View>

      {/* Scrollable Body (explicit height prevents NSH/Yoga flex-1 collapse inside auto-height Popup) */}
      <Scroll style={{ height: 304 }} contentStyle={{ padding: 12, gap: 10 }}>
        {/* Cross-Engine Search Results */}
        <If when={query().trim().length > 0}>
          <View class="gap-1.5">
            <Text class="text-[11px] font-medium text-muted-foreground px-0.5">
              搜索结果（{searchResults().length}）
            </Text>
            <If when={searchResults().length === 0}>
              <Text class="text-[12px] text-muted-foreground py-3 px-1">
                未找到匹配的音色，请换个关键词试试。
              </Text>
            </If>
            <View class="gap-1">
              <Each of={searchResults()}>
                {(hit) => {
                  const prof = () =>
                    buildProfileFor(hit().chip.engine, hit().voice.id, {
                      model: hit().model,
                    });
                  const isActive = () => {
                    const active = activeProfile();
                    if (active.engine !== hit().chip.engine || active.voice !== hit().voice.id) return false;
                    if (hit().chip.localModel) return active.model === hit().chip.localModel;
                    return !hit().model || !active.model || active.model === hit().model;
                  };
                  const isPreviewing = () => sipTts.previewingVoice() === ttsPreviewKey(prof());
                  return renderVoiceRow(
                    hit().voice.label,
                    prof,
                    isActive,
                    isPreviewing,
                    hit().chip.label,
                    hit().chip.ready
                  );
                }}
              </Each>
            </View>
          </View>
        </If>

        {/* Browse Mode */}
        <If when={!query().trim()}>
          {/* Compact Recent Used Pills (max 4) */}
          <If when={recentList().length > 0}>
            <View class="gap-1.5 pb-2 border-b border-border/60">
              <View class="flex-row items-center justify-between px-0.5">
                <View class="flex-row items-center gap-1">
                  <Ico icon={History} size={11.5} class="text-muted-foreground" />
                  <Text class="text-[11px] font-medium text-muted-foreground">最近使用</Text>
                </View>
                <View
                  onPress={() => void clearRecent()}
                  role="button"
                  tooltip={<SipTooltip label="清空最近使用" />}
                  style={{ cursor: "pointer" }}
                  class="flex-row items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent active:opacity-75"
                >
                  <Ico icon={Trash2} size={10.5} class="text-muted-foreground" />
                  <Text class="text-[10.5px] text-muted-foreground">清空</Text>
                </View>
              </View>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={recentList()}>
                  {(entry) => {
                    const prof = () => buildProfileFor(entry().engine, entry().voice, entry());
                    const isActive = () => ttsChoiceKey(activeProfile()) === ttsChoiceKey(entry());
                    const isPreviewing = () => sipTts.previewingVoice() === ttsPreviewKey(prof());
                    return (
                      <View
                        onPress={() => {
                          const p = prof();
                          browseKey.set(chipKeyForProfile(p));
                          if (p.model) selectedModel.set(p.model);
                          void selectAndPlayVoice(p);
                        }}
                        role="button"
                        style={{ cursor: "pointer" }}
                        class={
                          isActive()
                            ? "flex-row items-center gap-1 rounded-full bg-sip-dot/12 px-2.5 py-1 active:opacity-75"
                            : "flex-row items-center gap-1 rounded-full bg-muted/40 hover:bg-accent px-2.5 py-1 active:opacity-75"
                        }
                      >
                        <If when={isPreviewing() && sipTts.state() === "loading"}>
                          <SipSpinner size={10} />
                        </If>
                        <If when={!(isPreviewing() && sipTts.state() === "loading") && isPreviewing()}>
                          <Ico icon={Square} size={9.5} class={SIP_ACCENT.icon} />
                        </If>
                        <If when={!isPreviewing() && isActive()}>
                          <Ico icon={Check} size={11} class={SIP_ACCENT.icon} />
                        </If>
                        <Text
                          class={
                            isActive() || isPreviewing()
                              ? `text-[11px] font-medium ${SIP_ACCENT.text}`
                              : "text-[11px] text-foreground"
                          }
                        >
                          {formatTtsVoiceLabel(entry().engine, entry().voice, systemVoices(), entry().model)}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>

          {/* Unconfigured API Key Notice */}
          <If when={!browseEngineReady()}>
            <View class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-muted/50 px-3 py-2">
              <Text class="flex-1 text-[11.5px] text-muted-foreground leading-4">
                {browseChip().label} 尚未配置 API Key，配置后即可切换和试听。
              </Text>
              <View
                onPress={openVoiceSettings}
                role="button"
                style={{ cursor: "pointer" }}
                class="rounded-md bg-card border border-border px-2.5 py-1 hover:bg-accent active:opacity-75"
              >
                <Text class={`text-[11px] font-medium ${SIP_ACCENT.text}`}>去配置</Text>
              </View>
            </View>
          </If>

          {/* macOS Offline High-Quality Voice Download Guide */}
          <If when={showMacVoiceGuide() && !guideDismissed()}>
            <View class="rounded-xl border border-border bg-muted/50 px-3 py-2.5 gap-2">
              <View class="flex-row items-start justify-between gap-2">
                <Text class="flex-1 text-[11.5px] text-foreground leading-[17px]">
                  在系统设置中下载中文音色后，点「刷新音色」即可选用。
                </Text>
                <View
                  onPress={() => guideDismissed.set(true)}
                  role="button"
                  style={{ cursor: "pointer" }}
                  class="w-5 h-5 rounded items-center justify-center hover:bg-accent active:opacity-75"
                >
                  <Ico icon={X} size={11} class="text-muted-foreground" />
                </View>
              </View>
              <View class="flex-row items-center gap-2">
                <View
                  onPress={() => {
                    void sipApi
                      .openSystemPath("x-apple.systempreferences:com.apple.Accessibility-Settings.extension?AX_SPOKEN_VOICE")
                      .catch(() => notify("请手动打开：系统设置 → 辅助功能 → 朗读内容 → 系统声音", "error"));
                  }}
                  role="button"
                  style={{ cursor: "pointer" }}
                  class="rounded-md border border-border bg-card px-2.5 py-1 hover:bg-accent active:opacity-75"
                >
                  <Text class={`text-[11px] font-medium ${SIP_ACCENT.text}`}>打开系统设置</Text>
                </View>
                <View
                  onPress={() => void refreshSystemVoices()}
                  role="button"
                  style={{ cursor: refreshingVoices() ? "default" : "pointer", opacity: refreshingVoices() ? 0.65 : 1 }}
                  class="flex-row items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 hover:bg-accent active:opacity-75"
                >
                  <If
                    when={refreshingVoices()}
                    else={<Ico icon={RefreshCw} size={11} class="text-muted-foreground" />}
                  >
                    <SipSpinner size={10} />
                  </If>
                  <Text class="text-[11px] font-medium text-foreground">
                    {refreshingVoices() ? "刷新中…" : "刷新音色"}
                  </Text>
                </View>
              </View>
            </View>
          </If>

          {/* Cloud Sub-Model Selector (only when cloud engine exposes > 1 model) */}
          <If when={modelOptions().length > 1}>
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between px-0.5">
                <View class="flex-row items-center gap-1">
                  <Ico icon={Cpu} size={11.5} class="text-muted-foreground" />
                  <Text class="text-[11px] font-medium text-muted-foreground">模型</Text>
                </View>
                <If when={Boolean(modelFeedback())}>
                  <Text class={`text-[10.5px] font-medium ${SIP_ACCENT.text}`}>
                    ✓ {modelFeedback()}
                  </Text>
                </If>
              </View>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={modelOptions()}>
                  {(m) => {
                    const isPicked = () => selectedModel() === m().id;
                    return (
                      <View
                        onPress={() => void selectModel(m().id)}
                        role="button"
                        style={{ cursor: "pointer" }}
                        class={
                          isPicked()
                            ? "flex-row items-center gap-1 rounded-md border border-sip-dot/25 bg-sip-dot/10 px-2 py-1 active:opacity-75"
                            : "flex-row items-center gap-1 rounded-md border border-border bg-background px-2 py-1 hover:bg-accent active:opacity-75"
                        }
                      >
                        <If when={isPicked()}>
                          <Ico icon={Check} size={11} class={SIP_ACCENT.icon} />
                        </If>
                        <Text
                          class={
                            isPicked()
                              ? `text-[11px] font-medium ${SIP_ACCENT.text}`
                              : "text-[11px] text-foreground"
                          }
                        >
                          {m().label}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>

          {/* Voice List (whole row = select + play/preview) */}
          <View class="gap-1.5">
            <View class="flex-row items-center justify-between px-0.5">
              <Text class="text-[11px] font-medium text-muted-foreground">
                {browseChip().label} 音色（{voicesForChip().length}）
              </Text>
              <If when={isLiveSwitching()}>
                <Text class={`text-[10.5px] font-medium ${SIP_ACCENT.text}`}>正在切换…</Text>
              </If>
            </View>

            <If when={loadingSystemVoices() && browseChip().engine === SYSTEM_TTS_ENGINE}>
              <View class="py-4 items-center justify-center flex-row gap-2">
                <SipSpinner size={13} />
                <Text class="text-[12px] text-muted-foreground">正在读取本机音色…</Text>
              </View>
            </If>
            <If when={!(loadingSystemVoices() && browseChip().engine === SYSTEM_TTS_ENGINE) && voicesForChip().length === 0}>
              <Text class="text-[12px] text-muted-foreground py-3 px-1">
                {browseChip().engine === SYSTEM_TTS_ENGINE && !systemVoices().length
                  ? "未找到可用的本机音色，请安装系统语音包或切换引擎。"
                  : "暂无可用音色。"}
              </Text>
            </If>
            <View class="gap-1">
              <Each of={voicesForChip()}>
                {(item) => {
                  const chip = () => browseChip();
                  const modelForRow = () => chip().localModel || selectedModel() || undefined;
                  const prof = () =>
                    buildProfileFor(chip().engine, item().id, {
                      model: modelForRow(),
                    });
                  const isActive = () => {
                    const active = activeProfile();
                    if (active.engine !== chip().engine || active.voice !== item().id) return false;
                    if (chip().localModel) return active.model === chip().localModel;
                    return !modelForRow() || !active.model || active.model === modelForRow();
                  };
                  const isPreviewing = () => sipTts.previewingVoice() === ttsPreviewKey(prof());
                  return renderVoiceRow(
                    item().label,
                    prof,
                    isActive,
                    isPreviewing,
                    undefined,
                    browseEngineReady()
                  );
                }}
              </Each>
            </View>
          </View>
        </If>
      </Scroll>

      {/* Footer */}
      <View class="px-3.5 py-2 border-t border-border bg-muted/20 flex-row items-center justify-between">
        <Text class="text-[11px] text-muted-foreground">点击音色即选中并试听</Text>
        <View
          onPress={openVoiceSettings}
          role="button"
          style={{ cursor: "pointer" }}
          class="flex-row items-center gap-1 rounded-md px-2 py-1 hover:bg-accent active:opacity-75"
        >
          <Ico icon={Settings} size={12} class="text-muted-foreground" />
          <Text class="text-[11.5px] font-medium text-foreground">语音设置</Text>
        </View>
      </View>
    </View>
  );
}
