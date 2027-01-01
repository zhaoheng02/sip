/**
 * [INPUT]: SIP_ACCENT、nsh 原语（Clipboard、openUrl）、Input、ArtToggle、SipButton、SipDialog、Icons 与 bookStore 的云同步状态与接口。
 * [OUTPUT]: WebDavSettings 供「设置 → 书籍与同步」与书架弹窗复用；useWebDavSync 在桌面运行期间静默自动同步。
 * [POS]: 极简多端云同步面板（零下拉、全弹层）：主视图仅展示活跃云盘状态卡（含显眼的「切换云盘」「立即同步」「查看详情」）、2×2 四大类同步内容卡片、以及独立的「电子书目录」区；连接/切换/断开与同步明细全部走 SipDialog 弹层。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, Clipboard, effect, lifecycle, openUrl, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import { notify } from "../store/appStore";
import {
  reloadWebDavStatus,
  syncWebDavNow,
  webDavBrowserOpen,
  webDavModalOpen,
  webDavStatus,
  webDavSyncing,
} from "../store/bookStore";
import type { AppSyncScopes, BookSyncMode, DetectedCloudFolder, WebDavPresetId } from "../types";
import { SIP_ACCENT } from "../utils/tokens";
import { ArtToggle } from "./ArtControls";
import {
  ArrowLeftRight,
  BookOpen,
  Check,
  Cloud,
  Cpu,
  ExternalLink,
  FolderOpen,
  FolderSync,
  Highlighter,
  Ico,
  RefreshCw,
  Rss,
} from "./Icons";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";

const NUTSTORE_DAV_URL = "https://dav.jianguoyun.com/dav/";
const NUTSTORE_SAFETY_URL = "https://www.jianguoyun.com/#/safety";

const PRESETS: readonly {
  id: WebDavPresetId;
  label: string;
  url: string;
  placeholder: string;
  userLabel: string;
  userPlaceholder: string;
  passLabel: string;
  passPlaceholder: string;
  hint: string;
}[] = [
  {
    id: "nutstore",
    label: "坚果云",
    url: NUTSTORE_DAV_URL,
    placeholder: NUTSTORE_DAV_URL,
    userLabel: "坚果云邮箱",
    userPlaceholder: "name@example.com",
    passLabel: "应用密码",
    passPlaceholder: "粘贴坚果云应用密码",
    hint: "在坚果云「安全选项 → 第三方应用管理」新建应用密码，输入后一步连上。",
  },
  {
    id: "nextcloud",
    label: "Nextcloud",
    url: "",
    placeholder: "https://域名/remote.php/dav/files/用户名/",
    userLabel: "用户名",
    userPlaceholder: "Nextcloud 用户名",
    passLabel: "应用密码",
    passPlaceholder: "建议填写应用密码",
    hint: "支持 Nextcloud 与 ownCloud。",
  },
  {
    id: "synology",
    label: "群晖 NAS",
    url: "",
    placeholder: "https://nas.example.com:5006/",
    userLabel: "NAS 账号",
    userPlaceholder: "群晖用户名",
    passLabel: "密码",
    passPlaceholder: "群晖登录密码",
    hint: "需开启 WebDAV Server（默认 HTTPS 端口 5006）。",
  },
  {
    id: "alist",
    label: "AList / OpenList",
    url: "",
    placeholder: "https://域名/dav/",
    userLabel: "账号",
    userPlaceholder: "AList 用户名",
    passLabel: "密码",
    passPlaceholder: "AList 密码",
    hint: "填写包含 /dav/ 的完整地址。",
  },
  {
    id: "custom",
    label: "其他",
    url: "",
    placeholder: "https://example.com/dav/",
    userLabel: "账号",
    userPlaceholder: "WebDAV 用户名",
    passLabel: "密码",
    passPlaceholder: "WebDAV 密码",
    hint: "支持任意标准 HTTPS WebDAV 服务。",
  },
];

type ScopeGroupId = "books" | "feeds" | "notes" | "ai";

const SCOPE_GROUPS: readonly {
  id: ScopeGroupId;
  title: string;
  desc: string;
  icon: typeof BookOpen;
  keys: (keyof AppSyncScopes)[];
}[] = [
  {
    id: "books",
    title: "书籍与进度",
    desc: "书架、封面、进度与书签",
    icon: BookOpen,
    keys: ["books", "pagePoints"],
  },
  {
    id: "feeds",
    title: "订阅与播客",
    desc: "RSS、节目、收藏、剪藏与字幕",
    icon: Rss,
    keys: ["subscriptions", "mediaShows", "readingState", "transcripts", "clips", "podcastContinuity"],
  },
  {
    id: "notes",
    title: "划线与生词",
    desc: "划线、批注、生词本与记忆",
    icon: Highlighter,
    keys: ["highlights", "vocab", "memory"],
  },
  {
    id: "ai",
    title: "模型与密钥",
    desc: "服务商、模型、提示词与 API Key",
    icon: Cpu,
    keys: ["aiConfig", "apiKeys", "quickPrompts", "settings"],
  },
];

const DEFAULT_SCOPES: AppSyncScopes = {
  books: true,
  subscriptions: true,
  mediaShows: true,
  readingState: true,
  pagePoints: true,
  podcastContinuity: true,
  podcastLessons: false,
  highlights: true,
  vocab: true,
  memory: true,
  settings: true,
  quickPrompts: true,
  transcripts: true,
  clips: true,
  aiConfig: true,
  apiKeys: true,
};

const fieldCls =
  "h-9 rounded-lg border border-border bg-sidebar px-3 text-[12.5px] text-foreground";

function presetLabel(id: string): string {
  return PRESETS.find((p) => p.id === id)?.label ?? "WebDAV";
}

function shortenPath(p: string): string {
  return p
    .replace(
      /^(?:\/Users\/[^/]+|~)\/Library\/Mobile Documents\/iCloud~ai~qiaomu~sip\/Documents\/?$/,
      "iCloud · Sip（专属容器）"
    )
    .replace(
      /^(?:\/Users\/[^/]+|~)\/Library\/Mobile Documents\/iCloud~ai~qiaomu~sip\/Documents\//,
      "iCloud · Sip（专属容器） / "
    )
    .replace(
      /^(?:\/Users\/[^/]+|~)\/Library\/Mobile Documents\/com~apple~CloudDocs\/SipBooks\/?$/,
      "iCloud 云盘 / SipBooks"
    )
    .replace(
      /^(?:\/Users\/[^/]+|~)\/Library\/Mobile Documents\/com~apple~CloudDocs\/Sip\/?$/,
      "iCloud 云盘 / Sip"
    )
    .replace(
      /^(?:\/Users\/[^/]+|~)\/Library\/Mobile Documents\/com~apple~CloudDocs\/细品\/?$/,
      "iCloud 云盘 / 细品"
    )
    .replace(
      /^(?:\/Users\/[^/]+|~)\/Library\/Mobile Documents\/com~apple~CloudDocs/,
      "iCloud 云盘"
    )
    .replace(/^\/Users\/[^/]+/, "~");
}

type DiscoveredWebDavRoom = {
  name: string;
  marked: boolean;
  hasSync?: boolean;
  bookCount?: number;
};

function detectedFolderRank(f: DetectedCloudFolder): [number, number, number, number] {
  const ext = f as DetectedCloudFolder & { hasSyncData?: boolean; deviceCount?: number };
  const hasSync = ext.hasSyncData ? 1 : 0;
  const devices = ext.deviceCount ?? 0;
  const books = f.bookCount ?? 0;
  const populated = hasSync > 0 || devices > 0 || books > 0 ? 1 : 0;
  const isContainer = f.id === "icloud_container" ? 1 : 0;
  return [populated, isContainer, devices, books];
}

function pickBestDetectedFolder(folders: DetectedCloudFolder[]): DetectedCloudFolder | null {
  if (folders.length === 0) return null;
  let best = folders[0];
  let bestRank = detectedFolderRank(best);
  for (let i = 1; i < folders.length; i += 1) {
    const cand = folders[i];
    const rank = detectedFolderRank(cand);
    for (let k = 0; k < rank.length; k += 1) {
      if (rank[k] > bestRank[k]) {
        best = cand;
        bestRank = rank;
        break;
      }
      if (rank[k] < bestRank[k]) break;
    }
  }
  return best;
}

function formatSyncTime(ts: number): string {
  if (!ts) return "尚未同步";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes()
  ).padStart(2, "0")}`;
}

/** 将后端拼接的冗长回执清洗为简明条目，过滤掉无意义的 0 值项。 */
function parseSyncDetails(raw: string): string[] {
  const cleaned = raw
    .replace(/^✓\s*已连接并完成同步[:：]\s*/, "")
    .replace(/^✓\s*同步完成[:：]\s*/, "")
    .replace(/^✓\s*/, "")
    .replace(/播客\s*·\s*/g, "")
    .trim();
  if (!cleaned || cleaned === "已是最新") return ["所有内容已是最新"];
  const parts = cleaned
    .split(/[·，、]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => {
      if (/^阅读位置已存到云盘/.test(s)) return false;
      if (/^其他设备\s*\d+\s*台$/.test(s)) return true;
      if (/^(收到断点|字幕|精读|待查看问答|跳过|接收阅读位置|本机)\s*0(\s*[集处项份条个])?$/.test(s)) return false;
      if (/(^|\s)0\s*[个条本篇集处项份]/.test(s) && !/^其他设备/.test(s)) return false;
      return true;
    });
  return parts.length > 0 ? parts : ["所有内容已是最新"];
}

export function useWebDavSync() {
  let lastAutoAttempt = 0;
  const maybeSync = () => {
    const st = webDavStatus();
    if (!st?.configured || !st.config.enabled || !st.config.autoSync || webDavSyncing()) return;
    const isFolder = st.config.mode === "folder";
    const minInterval = isFolder ? 30_000 : 180_000;
    const now = Date.now();
    if (now - lastAutoAttempt < minInterval) return;
    lastAutoAttempt = now;
    void syncWebDavNow(false);
  };

  const first = setTimeout(() => {
    void reloadWebDavStatus().then((st) => {
      if (st?.configured && st.config.enabled && st.config.autoSync) {
        lastAutoAttempt = Date.now();
        void syncWebDavNow(false);
      }
    });
  }, 8000);
  // 本地云盘（iCloud / 坚果云等）走 30 秒轻量检查，WebDAV 保持 180 秒。
  const interval = setInterval(maybeSync, 30_000);
  let prevState = lifecycle();
  effect(() => {
    const cur = lifecycle();
    if (cur === "active" && prevState !== "active") {
      maybeSync();
    }
    prevState = cur;
  });
  cleanup(() => {
    clearTimeout(first);
    clearInterval(interval);
  });
}

export function WebDavSettings(props: { inDialog?: boolean }) {
  void reloadWebDavStatus(true);

  const mode = signal<BookSyncMode>("folder");
  const localFolder = signal("");
  const localFolderLabel = signal("");
  const preset = signal<string>("nutstore");
  const url = signal(NUTSTORE_DAV_URL);
  const showNutstoreUrl = signal(false);
  const remoteDir = signal("/Sip");
  const rooms = signal<DiscoveredWebDavRoom[] | null>(null);
  const username = signal("");
  const password = signal("");
  const enabled = signal(true);
  const autoSync = signal(true);
  const onDemandDownload = signal(true);
  const scanSubfolders = signal(false);
  const scopes = signal<AppSyncScopes>({ ...DEFAULT_SCOPES });

  const hydrated = signal(false);
  const connectDialogOpen = signal(false);
  const detailsDialogOpen = signal(false);
  const confirmDisconnect = signal(false);
  const saving = signal(false);
  const disconnecting = signal(false);
  const lastSummary = signal("");
  const dialogFeedback = signal<{ ok: boolean; text: string } | null>(null);
  const inlineError = signal("");

  function hydrateFromStatus(st = webDavStatus(), preserveMode = false) {
    if (!st) return;
    const detected = st.detectedFolders ?? [];
    if (!preserveMode) {
      const nextMode: BookSyncMode = st.configured
        ? st.config.mode === "folder"
          ? "folder"
          : "webdav"
        : detected.length > 0
          ? "folder"
          : "webdav";
      mode.set(nextMode);
    }
    if (st.config.localFolder) {
      localFolder.set(st.config.localFolder);
      localFolderLabel.set(st.config.localFolderLabel || "云盘文件夹");
    } else if (detected.length > 0) {
      const best = pickBestDetectedFolder(detected)!;
      localFolder.set(best.path);
      localFolderLabel.set(best.label);
    } else {
      localFolder.set("");
      localFolderLabel.set("");
    }
    const nextPreset = st.config.preset || "nutstore";
    preset.set(nextPreset);
    url.set(st.config.url || (nextPreset === "nutstore" ? NUTSTORE_DAV_URL : ""));
    showNutstoreUrl.set(Boolean(st.config.url && st.config.url !== NUTSTORE_DAV_URL));
    rooms.set(null);
    confirmDisconnect.set(false);
    remoteDir.set(st.configured ? st.config.remoteDir || "/Sip" : "/Sip");
    username.set(st.config.username || "");
    password.set("");
    enabled.set(st.configured ? st.config.enabled : true);
    autoSync.set(st.configured ? st.config.autoSync !== false : true);
    onDemandDownload.set(st.config.onDemandDownload !== false);
    scanSubfolders.set(Boolean(st.config.scanSubfolders));
    const sc = st.config.scopes;
    scopes.set({
      books: sc?.books !== false,
      subscriptions: sc?.subscriptions !== false,
      mediaShows: sc?.mediaShows !== false,
      readingState: sc?.readingState !== false,
      pagePoints: sc?.pagePoints !== false,
      podcastContinuity: sc?.podcastContinuity !== false,
      podcastLessons: sc?.podcastLessons === true,
      highlights: sc?.highlights !== false,
      vocab: sc?.vocab !== false,
      memory: sc?.memory !== false,
      settings: sc?.settings !== false,
      quickPrompts: sc?.quickPrompts !== false,
      transcripts: sc?.transcripts !== false,
      clips: sc?.clips !== false,
      aiConfig: sc?.aiConfig !== false,
      apiKeys: sc?.apiKeys !== false,
    });
  }

  effect(() => {
    const st = webDavStatus();
    if (!st || hydrated()) return;
    hydrated.set(true);
    hydrateFromStatus(st, connectDialogOpen());
  });

  const activePreset = () => PRESETS.find((p) => p.id === preset()) ?? PRESETS[0];
  const configured = () => Boolean(webDavStatus()?.configured);
  const detectedFolders = () => webDavStatus()?.detectedFolders ?? [];
  const busy = () => saving() || disconnecting() || webDavSyncing();

  const detailSource = () => lastSummary() || webDavStatus()?.config.lastSyncSummary || "";
  const activeError = () =>
    webDavSyncing() ? "" : inlineError() || webDavStatus()?.config.lastSyncError || "";
  const hasDetails = () => Boolean(detailSource() || activeError());
  const detailItems = () => parseSyncDetails(detailSource());

  function groupEnabled(group: (typeof SCOPE_GROUPS)[number]): boolean {
    const cur = scopes();
    return group.keys.some((k) => Boolean(cur[k]));
  }

  const selectedDetectedFolder = () =>
    detectedFolders().find((f) => f.path === localFolder()) ?? null;

  function openConnectDialog(initialMode?: BookSyncMode) {
    hydrateFromStatus(webDavStatus(), Boolean(initialMode));
    if (initialMode) mode.set(initialMode);
    rooms.set(null);
    confirmDisconnect.set(false);
    dialogFeedback.set(null);
    connectDialogOpen.set(true);
  }

  function closeConnectDialog() {
    if (saving() || disconnecting()) return;
    connectDialogOpen.set(false);
    rooms.set(null);
    confirmDisconnect.set(false);
    dialogFeedback.set(null);
    password.set("");
  }

  function selectPreset(id: WebDavPresetId) {
    if (busy()) return;
    rooms.set(null);
    password.set("");
    preset.set(id);
    const p = PRESETS.find((x) => x.id === id);
    if (p && p.url) {
      url.set(p.url);
      showNutstoreUrl.set(false);
    } else if (url() === NUTSTORE_DAV_URL) {
      url.set("");
    }
    dialogFeedback.set(null);
  }

  function selectDetectedFolder(f: DetectedCloudFolder) {
    localFolder.set(f.path);
    localFolderLabel.set(f.label);
    dialogFeedback.set(null);
  }

  async function pickCustomSyncFolder() {
    try {
      const { path } = await sipApi.pickLocalFolder("选择云盘同步文件夹（如 iCloud 或坚果云）");
      if (!path) return;
      localFolder.set(path);
      localFolderLabel.set("自定义文件夹");
      dialogFeedback.set(null);
    } catch (e) {
      notify(String(e), "error");
    }
  }

  async function pastePasswordFromClipboard() {
    try {
      const raw = (await Clipboard.readText()).trim().replace(/^["']|["']$/g, "");
      if (!raw) {
        dialogFeedback.set({ ok: false, text: "剪贴板为空，请先复制应用密码" });
        return;
      }
      if (/^https?:\/\//i.test(raw) || raw.includes("\n")) {
        dialogFeedback.set({ ok: false, text: "剪贴板内容不是应用密码" });
        return;
      }
      rooms.set(null);
      password.set(raw);
      dialogFeedback.set({ ok: true, text: "已填入应用密码" });
    } catch (e) {
      dialogFeedback.set({ ok: false, text: `读取剪贴板失败：${String(e)}` });
    }
  }

  async function saveAndSyncTarget(targetDir: string) {
    const cleanDir = targetDir.trim() || "/Sip";
    const nextScopes = configured() ? scopes() : { ...DEFAULT_SCOPES };
    const payload =
      mode() === "folder"
        ? {
            enabled: true,
            mode: "folder" as const,
            localFolder: localFolder().trim(),
            localFolderLabel: localFolderLabel().trim() || "云盘文件夹",
            autoSync: true,
            onDemandDownload: onDemandDownload(),
            scanSubfolders: scanSubfolders(),
            scopes: nextScopes,
          }
        : {
            enabled: true,
            mode: "webdav" as const,
            preset: preset(),
            url: url().trim(),
            remoteDir: cleanDir,
            username: username().trim(),
            password: password() || undefined,
            autoSync: true,
            onDemandDownload: onDemandDownload(),
            scanSubfolders: scanSubfolders(),
            scopes: nextScopes,
          };

    if (payload.mode === "webdav") {
      await sipApi.testWebDav({ ...payload, verifyWrite: true });
    }
    const st = await sipApi.saveWebDavConfig(payload);
    webDavStatus.set(st);
    hydrateFromStatus(st);
    connectDialogOpen.set(false);
    rooms.set(null);
    inlineError.set("");
    saving.set(false);
    notify("已连接并开启自动同步");

    const report = await syncWebDavNow(true);
    if (report) {
      lastSummary.set(report.summary);
      inlineError.set("");
    } else if (webDavStatus()?.config.lastSyncError) {
      inlineError.set(webDavStatus()!.config.lastSyncError);
    }
  }

  async function handleConnect() {
    if (busy()) return;
    saving.set(true);
    dialogFeedback.set(null);
    confirmDisconnect.set(false);
    try {
      if (mode() === "webdav" && preset() === "nutstore" && !showNutstoreUrl()) {
        const draft = {
          url: url().trim(),
          username: username().trim(),
          password: password() || undefined,
        };
        const found = await sipApi.discoverWebDav(draft);
        const candidates = (found.rooms ?? []) as DiscoveredWebDavRoom[];
        if (candidates.length === 0) {
          remoteDir.set("/Sip");
          await saveAndSyncTarget("/Sip");
          return;
        }
        if (candidates.length === 1) {
          const target = `/${candidates[0].name}`;
          remoteDir.set(target);
          await saveAndSyncTarget(target);
          return;
        }
        const hasRichMeta = candidates.some(
          (r) => typeof r.bookCount === "number" || typeof r.hasSync === "boolean"
        );
        if (hasRichMeta) {
          const populated = candidates.filter(
            (r) =>
              r.hasSync === true ||
              (r.bookCount ?? 0) > 0 ||
              (r.hasSync === undefined && r.marked)
          );
          if (populated.length === 1) {
            const target = `/${populated[0].name}`;
            remoteDir.set(target);
            await saveAndSyncTarget(target);
            return;
          }
        }
        rooms.set(candidates);
        dialogFeedback.set(null);
        return;
      }
      await saveAndSyncTarget(remoteDir());
    } catch (e) {
      dialogFeedback.set({ ok: false, text: `连接失败：${String(e)}` });
    } finally {
      saving.set(false);
    }
  }

  async function handlePickRoom(name: string) {
    if (busy()) return;
    saving.set(true);
    dialogFeedback.set(null);
    try {
      const target = `/${name}`;
      remoteDir.set(target);
      await saveAndSyncTarget(target);
    } catch (e) {
      dialogFeedback.set({ ok: false, text: `连接失败：${String(e)}` });
    } finally {
      saving.set(false);
    }
  }

  async function handleSync() {
    if (busy()) return;
    inlineError.set("");
    const report = await syncWebDavNow(true);
    if (report) {
      lastSummary.set(report.summary);
      inlineError.set("");
      notify("同步完成");
    } else if (webDavStatus()?.config.lastSyncError) {
      inlineError.set(webDavStatus()!.config.lastSyncError);
    }
  }

  async function handleDisconnect() {
    if (busy()) return;
    disconnecting.set(true);
    dialogFeedback.set(null);
    try {
      const st = await sipApi.disconnectWebDav();
      webDavStatus.set(st);
      hydrateFromStatus(st);
      connectDialogOpen.set(false);
      detailsDialogOpen.set(false);
      confirmDisconnect.set(false);
      lastSummary.set("");
      inlineError.set("");
      notify("已断开云同步，本机资料已保留");
    } catch (e) {
      dialogFeedback.set({ ok: false, text: `断开失败：${String(e)}` });
    } finally {
      disconnecting.set(false);
    }
  }

  async function toggleAutoSync(next: boolean) {
    if (busy()) return;
    autoSync.set(next);
    enabled.set(next || enabled());
    if (configured()) {
      saving.set(true);
      try {
        const st = await sipApi.saveWebDavConfig({ enabled: true, autoSync: next });
        webDavStatus.set(st);
      } catch (e) {
        autoSync.set(!next);
        notify(String(e), "error");
      } finally {
        saving.set(false);
      }
    }
  }

  async function toggleOnDemand(next: boolean) {
    onDemandDownload.set(next);
    if (configured()) {
      try {
        const st = await sipApi.saveWebDavConfig({ onDemandDownload: next });
        webDavStatus.set(st);
      } catch (e) {
        onDemandDownload.set(!next);
        notify(String(e), "error");
      }
    }
  }

  async function toggleScanSubfolders(next: boolean) {
    scanSubfolders.set(next);
    if (configured()) {
      try {
        const st = await sipApi.saveWebDavConfig({ scanSubfolders: next });
        webDavStatus.set(st);
      } catch (e) {
        scanSubfolders.set(!next);
        notify(String(e), "error");
      }
    }
  }

  async function toggleScopeGroup(group: (typeof SCOPE_GROUPS)[number], next: boolean) {
    if (busy()) return;
    const previous = scopes();
    const updated: AppSyncScopes = { ...previous };
    for (const k of group.keys) {
      updated[k] = next;
    }
    scopes.set(updated);
    if (configured()) {
      try {
        const st = await sipApi.saveWebDavConfig({ scopes: updated });
        webDavStatus.set(st);
      } catch (e) {
        scopes.set(previous);
        notify(String(e), "error");
      }
    }
  }

  const canReuseSavedPassword = () => {
    const st = webDavStatus();
    if (!st?.hasPassword || st.config.mode !== "webdav") return false;
    return (
      url().trim().replace(/\/+$/, "") === (st.config.url || "").trim().replace(/\/+$/, "") &&
      username().trim() === (st.config.username || "").trim()
    );
  };

  const canConnect = () => {
    if (disconnecting() || webDavSyncing()) return false;
    if (mode() === "folder") return Boolean(localFolder().trim());
    return (
      Boolean(url().trim()) &&
      Boolean(username().trim()) &&
      (Boolean(password()) || canReuseSavedPassword())
    );
  };

  const activeTargetLabel = () => {
    const st = webDavStatus();
    if (!st) return "";
    if (st.config.mode === "folder") {
      return st.config.localFolder
        ? shortenPath(st.config.localFolder)
        : st.config.localFolderLabel || "云盘文件夹";
    }
    return `${presetLabel(st.config.preset)} · ${st.config.remoteDir || "/Sip"}`;
  };

  const statusLine = () => {
    const st = webDavStatus();
    if (!st) return "";
    if (webDavSyncing()) return "正在双向同步…";
    if (activeError()) return "同步失败";
    const parts = [
      st.config.lastSyncAt ? `已同步 · ${formatSyncTime(st.config.lastSyncAt)}` : "尚未同步",
    ];
    if (st.syncedCount > 0) parts.push(`${st.syncedCount} 本书`);
    if (st.cloudOnlyCount > 0) parts.push(`${st.cloudOnlyCount} 本待下载`);
    return parts.join(" · ");
  };

  const wrapperCls = props.inDialog
    ? "gap-4"
    : "rounded-2xl border border-border bg-card p-5 gap-5";

  return (
    <View testID="webdav-settings" class={wrapperCls}>
      {/* Card Header */}
      <View class="flex-row items-center justify-between gap-3">
        <View class="flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Ico icon={Cloud} size={15} class={SIP_ACCENT.icon} />
            <Text class="text-[14.5px] font-semibold text-foreground">跨端同步</Text>
          </View>
          <Text class="text-[12px] leading-[18px] text-muted-foreground">
            连接私人云盘，自动同步书籍、订阅、划线、生词与模型密钥。
          </Text>
        </View>
      </View>

      {/* Unconfigured: Two Clear Launch Cards (Click Opens Modal) */}
      <If when={!configured()}>
        <View class="flex-row gap-3">
          {(
            [
              ["folder", FolderSync, "iCloud / 本地云盘", "免密码，自动检测本机云盘"],
              ["webdav", Cloud, "WebDAV 网盘", "坚果云、Nextcloud、群晖、AList"],
            ] as const
          ).map(([m, icon, title, desc]) => (
            <View
              testID={`webdav-mode-${m}`}
              role="button"
              style={{ cursor: "pointer" }}
              onPress={() => openConnectDialog(m)}
              class="flex-1 rounded-xl border border-border bg-[#FAF9F7] dark:bg-[#1B1A17] px-4 py-3.5 gap-2 hover:bg-accent active:opacity-80"
            >
              <View class="flex-row items-center gap-2">
                <View class="w-7 h-7 rounded-lg bg-[#E96F1A]/10 items-center justify-center">
                  <Ico icon={icon} size={15} class={SIP_ACCENT.icon} />
                </View>
                <Text class="text-[13px] font-semibold text-foreground">{title}</Text>
              </View>
              <Text class="text-[11.5px] leading-[16px] text-muted-foreground">{desc}</Text>
            </View>
          ))}
        </View>
      </If>

      {/* Configured: Zero-Dropdown Clean Layout */}
      <If when={configured()}>
        <View class="gap-5">
          {/* Block 1: Prominent Active Cloud Hero Card */}
          <View class="rounded-xl bg-[#F6F5F1] dark:bg-[#23221E] border border-border/60 p-4 gap-3">
            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-row items-center gap-3 flex-1 min-w-0">
                <View class="w-9 h-9 rounded-xl bg-[#E96F1A]/12 items-center justify-center">
                  <Ico
                    icon={webDavStatus()?.config.mode === "folder" ? FolderSync : Cloud}
                    size={17}
                    class={SIP_ACCENT.icon}
                  />
                </View>
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="line-clamp-1 text-[13.5px] font-semibold text-[#26231D] dark:text-[#F3F1EB]">
                    {activeTargetLabel()}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <Text
                      testID="webdav-status-line"
                      class={
                        activeError()
                          ? "text-[11.5px] text-[#C44234] dark:text-[#F08074]"
                          : "text-[11.5px] text-[#756F69] dark:text-[#A9A39A]"
                      }
                    >
                      {statusLine()}
                    </Text>
                    <If when={hasDetails()}>
                      <View
                        testID="webdav-details-btn"
                        role="button"
                        style={{ cursor: "pointer" }}
                        onPress={() => detailsDialogOpen.set(true)}
                        class="px-1 py-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10 active:opacity-70"
                      >
                        <Text class={`text-[11.5px] font-medium ${SIP_ACCENT.text}`}>
                          查看详情
                        </Text>
                      </View>
                    </If>
                  </View>
                </View>
              </View>

              <View class="flex-row items-center gap-2">
                <SipButton
                  testID="webdav-edit-toggle"
                  label="切换云盘"
                  icon={ArrowLeftRight}
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onPress={() => openConnectDialog()}
                />
                <SipButton
                  testID="webdav-sync-now"
                  label="立即同步"
                  loadingLabel="同步中…"
                  safetyTimeoutMs={0}
                  icon={RefreshCw}
                  size="sm"
                  variant="primary"
                  loading={webDavSyncing}
                  disabled={() => saving() || disconnecting()}
                  onPress={() => void handleSync()}
                />
              </View>
            </View>

            <If when={Boolean(activeError())}>
              <Text
                testID="webdav-feedback"
                class="line-clamp-2 text-[11.5px] leading-[17px] text-[#C44234] dark:text-[#F08074] rounded-lg bg-[#C44234]/8 px-3 py-1.5"
              >
                {activeError()}
              </Text>
            </If>

            <View class="flex-row items-center justify-between gap-3 pt-2.5 border-t border-border/60">
              <Text class="text-[11.5px] text-[#756F69] dark:text-[#A9A39A]">
                打开应用或合上书时自动双向合并
              </Text>
              <ArtToggle
                id="webdav-auto-sync"
                label="自动同步"
                value={() => autoSync()}
                change={(v) => void toggleAutoSync(v)}
              />
            </View>
          </View>

          {/* Block 2: 2×2 Polished Scope Grid */}
          <View class="gap-2.5">
            <Text class="text-[12px] font-semibold text-foreground">同步内容</Text>
            <View class="gap-2.5">
              {[SCOPE_GROUPS.slice(0, 2), SCOPE_GROUPS.slice(2, 4)].map((pair) => (
                <View class="flex-row gap-2.5">
                  {pair.map((group) => {
                    const active = () => groupEnabled(group);
                    return (
                      <View class="flex-1 rounded-xl border border-border bg-sidebar/50 px-3.5 py-3 gap-1.5">
                        <View class="flex-row items-center justify-between gap-2">
                          <View class="flex-row items-center gap-2 flex-1 min-w-0">
                            <Ico
                              icon={group.icon}
                              size={14}
                              class={active() ? SIP_ACCENT.icon : "text-muted-foreground"}
                            />
                            <Text class="line-clamp-1 text-[12.5px] font-semibold text-foreground">
                              {group.title}
                            </Text>
                          </View>
                          <ArtToggle
                            id={`webdav-scope-${group.id}`}
                            label=""
                            value={active}
                            change={(v) => void toggleScopeGroup(group, v)}
                          />
                        </View>
                        <Text class="line-clamp-1 text-[11px] text-muted-foreground">
                          {group.desc}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ))}
            </View>
          </View>

          {/* Block 3: Cohesive Book Folder Section */}
          <View class="gap-2.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-[12px] font-semibold text-foreground">电子书目录</Text>
              <SipButton
                testID="webdav-browse-btn"
                label="浏览云盘目录"
                icon={FolderOpen}
                size="xs"
                variant="secondary"
                disabled={busy}
                onPress={() => {
                  if (props.inDialog) webDavModalOpen.set(false);
                  webDavBrowserOpen.set(true);
                }}
              />
            </View>
            <View class="rounded-xl border border-border bg-sidebar/40 px-3.5 py-2.5 gap-2.5">
              <View class="flex-row items-center justify-between gap-3">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-[12.5px] font-medium text-foreground">电子书按需下载</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    书架先显示封面，点开阅读时自动下载；关闭则全部缓存在本机
                  </Text>
                </View>
                <ArtToggle
                  id="webdav-on-demand"
                  label=""
                  value={() => onDemandDownload()}
                  change={(v) => void toggleOnDemand(v)}
                />
              </View>
              <View class="h-[1px] bg-border/60" />
              <View class="flex-row items-center justify-between gap-3">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-[12.5px] font-medium text-foreground">扫描子文件夹</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    递归发现网盘子目录里的电子书
                  </Text>
                </View>
                <ArtToggle
                  id="webdav-scan-subfolders"
                  label=""
                  value={() => scanSubfolders()}
                  change={(v) => void toggleScanSubfolders(v)}
                />
              </View>
            </View>
          </View>
        </View>
      </If>

      {/* Modal 1: Connect / Switch Cloud Dialog (Replaces ALL inline dropdowns) */}
      <SipDialog
        open={connectDialogOpen}
        onClose={closeConnectDialog}
        size="md"
        testID="webdav-connect-dialog"
        title={() => (configured() ? "切换同步云盘" : "连接私人云盘")}
        subtitle={() =>
          configured()
            ? "切换会完整保留本机资料，连上后自动合并同步"
            : "所有设备连入同一目录，自动全员双向同步"
        }
        footerLeft={
          <If when={configured()}>
            <If
              when={confirmDisconnect()}
              else={
                <SipButton
                  testID="webdav-disconnect-btn"
                  label="断开同步"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onPress={() => confirmDisconnect.set(true)}
                />
              }
            >
              <View class="flex-row items-center gap-1.5">
                <SipButton
                  label="取消"
                  size="xs"
                  variant="ghost"
                  disabled={disconnecting}
                  onPress={() => confirmDisconnect.set(false)}
                />
                <SipButton
                  testID="webdav-disconnect-confirm"
                  label="确认断开"
                  loadingLabel="断开中…"
                  size="xs"
                  variant="accent"
                  loading={disconnecting}
                  onPress={() => void handleDisconnect()}
                />
              </View>
            </If>
          </If>
        }
        footerRight={
          <View class="flex-row items-center gap-2">
            <SipButton
              testID="webdav-connect-cancel"
              label="取消"
              size="sm"
              variant="ghost"
              disabled={() => saving() || disconnecting()}
              onPress={closeConnectDialog}
            />
            <If when={!(rooms() && rooms()!.length > 1)}>
              <SipButton
                testID="webdav-save-btn"
                safetyTimeoutMs={0}
                label={configured() ? "保存并切换" : "连接并开启同步"}
                loadingLabel="连接中…"
                size="sm"
                variant="primary"
                loading={() => saving() || webDavSyncing()}
                disabled={() => !canConnect()}
                onPress={() => void handleConnect()}
              />
            </If>
          </View>
        }
      >
        <View class="gap-4">
          {/* 2-Way Mode Tabs inside Modal */}
          <View class="flex-row gap-2">
            {(
              [
                ["folder", FolderSync, "iCloud / 本地云盘", "免密码，苹果与本地盘"],
                ["webdav", Cloud, "WebDAV 网盘", "坚果云、群晖、AList"],
              ] as const
            ).map(([m, icon, title, desc]) => (
              <View
                testID={`webdav-dialog-mode-${m}`}
                role="button"
                style={{ cursor: "pointer" }}
                onPress={() => {
                  if (busy()) return;
                  rooms.set(null);
                  mode.set(m);
                  dialogFeedback.set(null);
                }}
                class={
                  mode() === m
                    ? "flex-1 rounded-xl border border-sip-dot/45 bg-sip-dot/[0.06] px-3.5 py-2.5 gap-0.5 active:opacity-80"
                    : "flex-1 rounded-xl border border-border bg-sidebar/60 px-3.5 py-2.5 gap-0.5 hover:bg-accent active:opacity-80"
                }
              >
                <View class="flex-row items-center gap-1.5">
                  <Ico
                    icon={icon}
                    size={13.5}
                    class={mode() === m ? SIP_ACCENT.icon : "text-muted-foreground"}
                  />
                  <Text class="text-[12.5px] font-semibold text-foreground">{title}</Text>
                </View>
                <Text class="text-[11px] text-muted-foreground">{desc}</Text>
              </View>
            ))}
          </View>

          {/* Local Cloud Folder Form */}
          <If when={mode() === "folder"}>
            <View class="gap-3">
              <If when={detectedFolders().length > 0}>
                <View class="gap-1.5">
                  <Text class="text-[11.5px] font-medium text-muted-foreground">已检测到本机云盘</Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Each of={detectedFolders()}>
                      {(f) => {
                        const selected = () => localFolder() === f().path;
                        return (
                          <View
                            testID={`webdav-detected-${f().id}`}
                            role="button"
                            style={{ cursor: "pointer" }}
                            onPress={() => selectDetectedFolder(f())}
                            class={
                              selected()
                                ? "flex-row items-center gap-1.5 rounded-lg border border-[#E96F1A]/60 bg-[#E96F1A]/10 px-3 py-1.5 active:opacity-80"
                                : "flex-row items-center gap-1.5 rounded-lg border border-border bg-sidebar px-3 py-1.5 hover:bg-accent active:opacity-80"
                            }
                          >
                            <If when={selected()}>
                              <Ico icon={Check} size={12} class={SIP_ACCENT.icon} />
                            </If>
                            <Text
                              class={
                                selected()
                                  ? `text-[12px] font-medium ${SIP_ACCENT.text}`
                                  : "text-[12px] text-foreground"
                              }
                            >
                              {f().label}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </If>

              <View class="flex-row items-center gap-2">
                <View class="flex-1 rounded-lg border border-border bg-sidebar px-3 h-9 justify-center">
                  <Text class="line-clamp-1 text-[12px] text-foreground">
                    {localFolder() ? shortenPath(localFolder()) : "请选择云盘同步文件夹"}
                  </Text>
                </View>
                <SipButton
                  testID="webdav-pick-folder"
                  label="选择文件夹…"
                  icon={FolderOpen}
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onPress={() => void pickCustomSyncFolder()}
                />
              </View>
              <If when={Boolean(selectedDetectedFolder()) || Boolean(localFolder())}>
                <Text testID="webdav-folder-hint" class="text-[11.5px] leading-[17px] text-muted-foreground">
                  {selectedDetectedFolder()?.id === "icloud_container" ||
                  localFolder().includes("iCloud~ai~qiaomu~sip")
                    ? "Mac 与 iPhone / iPad 自动共享专属 iCloud 容器，无需手选目录。"
                    : selectedDetectedFolder()?.id === "icloud" ||
                        localFolder().includes("com~apple~CloudDocs")
                      ? "iPhone / iPad 在「跨端同步 → iCloud 云盘」选同一文件夹即可自动互通。"
                      : "其他设备连接同一同步文件夹即可自动双向合并。"}
                </Text>
              </If>
            </View>
          </If>

          {/* WebDAV Form */}
          <If when={mode() === "webdav"}>
            <If
              when={rooms() && rooms()!.length > 1}
              else={
                <View class="gap-3">
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    {PRESETS.map((p) => (
                      <View
                        testID={`webdav-preset-${p.id}`}
                        role="button"
                        style={{ cursor: "pointer" }}
                        onPress={() => selectPreset(p.id)}
                        class={
                          preset() === p.id
                            ? "rounded-lg bg-[#E96F1A]/10 border border-sip-dot/30 px-2.5 py-1 active:opacity-80"
                            : "rounded-lg border border-border bg-sidebar px-2.5 py-1 hover:bg-accent active:opacity-80"
                        }
                      >
                        <Text
                          class={
                            preset() === p.id
                              ? `text-[11.5px] font-medium ${SIP_ACCENT.text}`
                              : "text-[11.5px] text-muted-foreground"
                          }
                        >
                          {p.label}
                        </Text>
                      </View>
                    ))}
                  </View>

                  <If when={preset() === "nutstore"}>
                    <View class="flex-row flex-wrap items-center gap-2">
                      <SipButton
                        testID="webdav-nutstore-open"
                        label="生成坚果云应用密码"
                        icon={ExternalLink}
                        size="xs"
                        variant="secondary"
                        onPress={() => void openUrl(NUTSTORE_SAFETY_URL)}
                      />
                      <SipButton
                        testID="webdav-paste-pass"
                        label="粘贴密码"
                        size="xs"
                        variant="ghost"
                        onPress={() => void pastePasswordFromClipboard()}
                      />
                      <View class="flex-1" />
                      <SipButton
                        label={showNutstoreUrl() ? "隐藏地址" : "高级地址"}
                        size="xs"
                        variant="ghost"
                        onPress={() => {
                          if (!busy()) {
                            rooms.set(null);
                            showNutstoreUrl.update((v) => !v);
                          }
                        }}
                      />
                    </View>
                  </If>

                  <Text class="text-[11.5px] leading-[17px] text-muted-foreground">
                    {activePreset().hint}
                  </Text>

                  <If when={preset() !== "nutstore" || showNutstoreUrl()}>
                    <View class="flex-row gap-2">
                      <View class="flex-[2] gap-1">
                        <Text class="text-[11.5px] font-medium text-muted-foreground">网盘地址</Text>
                        <Input
                          testID="webdav-url-input"
                          value={url()}
                          onChange={(e) => {
                            rooms.set(null);
                            password.set("");
                            url.set(e.value);
                          }}
                          placeholder={activePreset().placeholder}
                          class={fieldCls}
                        />
                      </View>
                      <View class="flex-1 gap-1">
                        <Text class="text-[11.5px] font-medium text-muted-foreground">同步文件夹</Text>
                        <Input
                          testID="webdav-dir-input"
                          value={remoteDir()}
                          onChange={(e) => remoteDir.set(e.value)}
                          placeholder="/Sip"
                          class={fieldCls}
                        />
                      </View>
                    </View>
                  </If>

                  <View class="flex-row gap-2">
                    <View class="flex-1 gap-1">
                      <Text class="text-[11.5px] font-medium text-muted-foreground">
                        {activePreset().userLabel}
                      </Text>
                      <Input
                        testID="webdav-user-input"
                        value={username()}
                        onChange={(e) => {
                          rooms.set(null);
                          password.set("");
                          username.set(e.value);
                        }}
                        placeholder={activePreset().userPlaceholder}
                        class={fieldCls}
                      />
                    </View>
                    <View class="flex-1 gap-1">
                      <Text class="text-[11.5px] font-medium text-muted-foreground">
                        {activePreset().passLabel}
                      </Text>
                      <Input
                        testID="webdav-pass-input"
                        value={password()}
                        masked
                        onChange={(e) => {
                          rooms.set(null);
                          password.set(e.value);
                        }}
                        placeholder={
                          canReuseSavedPassword()
                            ? "已保存（留空保持不变）"
                            : activePreset().passPlaceholder
                        }
                        class={fieldCls}
                      />
                    </View>
                  </View>
                </View>
              }
            >
              {/* Multi-Room Picker inside Dialog */}
              <View class="gap-3">
                <Text class="text-[12.5px] font-medium text-foreground">
                  发现多个 Sip 文件夹，请选择要同步的一个：
                </Text>
                <View class="gap-2">
                  <Each of={rooms() ?? []}>
                    {(room) => (
                      <View
                        testID={`webdav-room-${room().name}`}
                        role="button"
                        style={{ cursor: "pointer" }}
                        onPress={() => void handlePickRoom(room().name)}
                        class="rounded-xl border border-border bg-sidebar px-3.5 py-2.5 flex-row items-center justify-between hover:bg-accent active:opacity-80"
                      >
                        <View class="flex-row items-center gap-2">
                          <Ico icon={FolderOpen} size={14} class={SIP_ACCENT.icon} />
                          <Text class="text-[13px] font-medium text-foreground">
                            /{room().name}
                          </Text>
                        </View>
                        <Text class="text-[11.5px] text-muted-foreground">
                          {room().hasSync || room().marked
                            ? (room().bookCount ?? 0) > 0
                              ? `已有 Sip 资料 · ${room().bookCount} 本书`
                              : "已有 Sip 资料"
                            : (room().bookCount ?? 0) > 0
                              ? `发现 ${room().bookCount} 本书`
                              : "空目录"}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
                <SipButton
                  label="返回修改账号"
                  size="xs"
                  variant="ghost"
                  onPress={() => rooms.set(null)}
                />
              </View>
            </If>
          </If>

          <If when={Boolean(dialogFeedback())}>
            <Text
              testID="webdav-dialog-feedback"
              class={
                dialogFeedback()?.ok
                  ? "text-[12px] text-sip-dot"
                  : "text-[12px] text-[#C44234] dark:text-[#F08074]"
              }
            >
              {dialogFeedback()?.text}
            </Text>
          </If>
        </View>
      </SipDialog>

      {/* Modal 2: Sync Details Dialog */}
      <SipDialog
        open={detailsDialogOpen}
        onClose={() => detailsDialogOpen.set(false)}
        size="sm"
        testID="webdav-details-dialog"
        title="同步详情"
        subtitle={() => `${activeTargetLabel()} · ${formatSyncTime(webDavStatus()?.config.lastSyncAt ?? 0)}`}
        footerRight={
          <View class="flex-row items-center gap-2">
            <SipButton
              label="立即同步"
              loadingLabel="同步中…"
              icon={RefreshCw}
              size="sm"
              variant="secondary"
              loading={webDavSyncing}
              disabled={() => saving() || disconnecting()}
              onPress={() => void handleSync()}
            />
            <SipButton
              testID="webdav-details-close"
              label="关闭"
              size="sm"
              variant="primary"
              onPress={() => detailsDialogOpen.set(false)}
            />
          </View>
        }
      >
        <View class="gap-3">
          <If when={Boolean(activeError())}>
            <View class="rounded-xl bg-[#C44234]/10 border border-[#C44234]/20 px-3.5 py-2.5 gap-1">
              <Text class="text-[12px] font-semibold text-[#C44234] dark:text-[#F08074]">
                上次同步失败
              </Text>
              <Text class="text-[12px] leading-[18px] text-[#9E2A20] dark:text-[#F5A8A0]">
                {activeError()}
              </Text>
            </View>
          </If>

          <If when={Boolean(detailSource())}>
            <View class="rounded-xl bg-[#F6F5F1] dark:bg-[#23221E] px-3.5 py-3 gap-1.5">
              {detailItems().map((line) => (
                <View class="flex-row items-center gap-2">
                  <Ico icon={Check} size={12} class={SIP_ACCENT.icon} />
                  <Text class="text-[12.5px] leading-[19px] text-foreground flex-1">{line}</Text>
                </View>
              ))}
            </View>
          </If>
        </View>
      </SipDialog>
    </View>
  );
}
