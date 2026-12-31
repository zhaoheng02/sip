/**
 * [INPUT]: `McpAppArtifactData`, `sipApi.readExternalMcpResource`, `sipApi.callExternalMcpTool`, `buildMcpAppHostShellHtml`, `buildMcpHostContext`, `openAiArtifactModal` / `closeAiArtifactModal`.
 * [OUTPUT]: `McpAppArtifactCard` sandboxed SEP-1865 (`io.modelcontextprotocol/ui`) & inline MCP-UI HTML host component with JSON-RPC 2.0 `postMessage` bridge, `tools/call` proxy, `ui/open-link`, `ui/download-file`, `ui/message`, theme sync, and fullscreen expansion.
 * [POS]: Mounted inline inside `AiArtifactCard` (`displayMode: "inline"`) and fullscreen inside `AiArtifactModal` (`displayMode: "fullscreen"`).
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  cleanup,
  colorScheme,
  effect,
  openUrl,
  signal,
  Text,
  View,
  WebView,
  type WebViewRef,
} from "nsh";
import { sipApi } from "../api/client";
import {
  closeAiArtifactModal,
  notify,
  openAiArtifactModal,
} from "../store/appStore";
import { downloadMediaAsset } from "../utils/mediaContextMenu";
import {
  buildMcpAppHostShellHtml,
  buildMcpHostContext,
  MCP_APP_PROTOCOL_VERSION,
  type McpAppArtifactData,
} from "../utils/mcpAppBridge";
import { resolvedUiLocale } from "../utils/i18n";
import { activeThemePalette, SIP_ACCENT } from "../utils/tokens";
import {
  AlertCircle,
  Ico,
  Layers,
  Maximize2,
  RefreshCw,
} from "./Icons";
import { SipSpinner } from "./SipArt";
import { SipTooltip } from "./SipTooltip";

export interface McpAppArtifactCardProps {
  mcpApp: () => McpAppArtifactData;
  displayMode?: "inline" | "fullscreen";
  onOpenFullscreen?: () => void;
  onDiscussItem?: (prompt: string) => void;
}

export function McpAppArtifactCard(props: McpAppArtifactCardProps) {
  const mode = () => props.displayMode ?? "inline";
  const loading = signal(true);
  const error = signal("");
  const shellHtml = signal("");
  const inlineHeight = signal(320);
  const containerWidth = signal(mode() === "fullscreen" ? 1040 : 420);
  const reloadTick = signal(0);

  let webViewRef: WebViewRef | null = null;
  let loadSeq = 0;

  function sendToBridge(payload: Record<string, unknown>) {
    if (!webViewRef) return;
    try {
      webViewRef.postMessage(JSON.stringify(payload));
    } catch {
      // ignore if unmounted
    }
  }

  function sendJsonRpcToApp(message: Record<string, unknown>) {
    sendToBridge({ __sipMcpBridge: "toApp", message });
  }

  async function loadResource() {
    const app = props.mcpApp();
    const seq = ++loadSeq;
    loading.set(true);
    error.set("");
    try {
      const res = await sipApi.readExternalMcpResource({
        serverId: app.serverId,
        uri: app.resourceUri,
        cacheKey: app.inlineCacheKey,
      });
      if (seq !== loadSeq) return;
      if (!res.html?.trim()) {
        error.set("未返回可展示的交互页面");
        loading.set(false);
        return;
      }
      const pal = activeThemePalette();
      const html = buildMcpAppHostShellHtml({
        appHtml: res.html,
        cspMeta: res.csp,
        serverOrigin: res.serverOrigin,
        isDark: colorScheme() === "dark",
        backgroundColor: pal.card,
      });
      shellHtml.set(html);
      loading.set(false);
    } catch (err) {
      if (seq !== loadSeq) return;
      error.set(String(err).replace(/^Error:\s*/, "") || "加载交互组件失败");
      loading.set(false);
    }
  }

  effect(() => {
    const _id = props.mcpApp().id;
    const _tick = reloadTick();
    void loadResource();
  });

  // Push live theme updates into running MCP App iframe
  effect(() => {
    const isDark = colorScheme() === "dark";
    const pal = activeThemePalette();
    if (!shellHtml()) return;
    sendToBridge({
      __sipMcpBridge: "theme",
      isDark,
      backgroundColor: pal.card,
    });
    sendJsonRpcToApp({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: buildMcpHostContext({
        isDark,
        palette: pal,
        displayMode: mode(),
        locale: resolvedUiLocale(),
        width: containerWidth(),
        height: inlineHeight(),
      }),
    });
  });

  cleanup(() => {
    loadSeq += 1;
    webViewRef = null;
  });

  async function handleBridgeMessage(raw: string) {
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (envelope.__sipMcpBridge !== "fromApp") return;
    const msg = envelope.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== "object") return;

    const method = typeof msg.method === "string" ? msg.method : "";
    const id = msg.id;
    const params = (msg.params && typeof msg.params === "object"
      ? msg.params
      : {}) as Record<string, unknown>;
    const app = props.mcpApp();

    if (method === "ui/initialize") {
      const protocolVersion =
        typeof params.protocolVersion === "string" && params.protocolVersion.trim()
          ? params.protocolVersion
          : MCP_APP_PROTOCOL_VERSION;
      sendJsonRpcToApp({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          hostInfo: { name: "Sip", version: "0.5" },
          hostCapabilities: {
            openLinks: {},
            serverTools: {},
            serverResources: {},
            downloadFile: {},
            updateModelContext: { text: {} },
            logging: {},
          },
          hostContext: buildMcpHostContext({
            isDark: colorScheme() === "dark",
            palette: activeThemePalette(),
            displayMode: mode(),
            locale: resolvedUiLocale(),
            width: containerWidth(),
            height: inlineHeight(),
          }),
        },
      });
      return;
    }

    if (method === "ui/notifications/initialized") {
      sendJsonRpcToApp({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: app.toolInput ?? {} },
      });
      sendJsonRpcToApp({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: app.toolResult ?? {},
      });
      return;
    }

    if (method === "ui/size-changed" || method === "ui/notifications/size-changed") {
      const h = typeof params.height === "number" ? params.height : 0;
      if (mode() === "inline" && Number.isFinite(h) && h > 40) {
        inlineHeight.set(Math.max(180, Math.min(580, Math.round(h))));
      }
      if (id !== undefined) {
        sendJsonRpcToApp({ jsonrpc: "2.0", id, result: {} });
      }
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;
      try {
        const res = await sipApi.callExternalMcpTool({
          serverId: app.serverId,
          toolName,
          arguments: args,
        });
        sendJsonRpcToApp({ jsonrpc: "2.0", id, result: res.result });
      } catch (err) {
        sendJsonRpcToApp({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: String(err).replace(/^Error:\s*/, ""),
          },
        });
      }
      return;
    }

    if (method === "resources/read") {
      const uri = typeof params.uri === "string" ? params.uri : "";
      try {
        const res = await sipApi.readExternalMcpResource({
          serverId: app.serverId,
          uri,
        });
        sendJsonRpcToApp({
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: res.uri,
                mimeType: res.mimeType,
                ...(res.html ? { text: res.html } : {}),
                ...(res.blob ? { blob: res.blob } : {}),
              },
            ],
          },
        });
      } catch (err) {
        sendJsonRpcToApp({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: String(err).replace(/^Error:\s*/, ""),
          },
        });
      }
      return;
    }

    if (method === "ui/open-link") {
      const url = typeof params.url === "string" ? params.url.trim() : "";
      if (/^https?:\/\//i.test(url)) {
        void openUrl(url);
        sendJsonRpcToApp({ jsonrpc: "2.0", id, result: {} });
      } else {
        sendJsonRpcToApp({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "仅支持打开 http/https 链接" },
        });
      }
      return;
    }

    if (method === "ui/download-file") {
      const inferKind = (
        mimeRaw: string,
        urlOrName: string
      ): "image" | "video" | "audio" | "file" => {
        const mime = mimeRaw.toLowerCase();
        if (mime.startsWith("image/")) return "image";
        if (mime.startsWith("video/")) return "video";
        if (mime.startsWith("audio/")) return "audio";
        const pathPart = urlOrName.split(/[?#]/)[0]?.toLowerCase() ?? "";
        if (/\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(pathPart)) return "image";
        if (/\.(mp4|mov|webm|mkv|m4v)$/i.test(pathPart)) return "video";
        if (/\.(mp3|wav|m4a|ogg|flac|aac|opus)$/i.test(pathPart)) return "audio";
        return "file";
      };

      const rawUrl =
        typeof params.url === "string"
          ? params.url.trim()
          : typeof params.href === "string"
            ? params.href.trim()
            : "";
      const defaultTitle =
        typeof params.filename === "string"
          ? params.filename
          : typeof params.title === "string"
            ? params.title
            : app.title;
      const defaultMime = typeof params.mimeType === "string" ? params.mimeType : "";

      if (/^https?:\/\//i.test(rawUrl) || /^data:/i.test(rawUrl)) {
        void downloadMediaAsset({
          url: rawUrl,
          kind: inferKind(defaultMime, `${rawUrl} ${defaultTitle}`),
          title: defaultTitle,
        });
        sendJsonRpcToApp({ jsonrpc: "2.0", id, result: { isError: false } });
      } else if (Array.isArray(params.contents) && params.contents.length > 0) {
        const first = params.contents[0] as Record<string, unknown>;
        const uri = typeof first.uri === "string" ? first.uri.trim() : "";
        const name = typeof first.name === "string" && first.name.trim() ? first.name.trim() : defaultTitle;
        const mime = typeof first.mimeType === "string" ? first.mimeType : defaultMime;
        const text = typeof first.text === "string" ? first.text : "";
        if (/^https?:\/\//i.test(uri) || /^data:/i.test(uri)) {
          void downloadMediaAsset({
            url: uri,
            kind: inferKind(mime, `${uri} ${name}`),
            title: name,
          });
          sendJsonRpcToApp({ jsonrpc: "2.0", id, result: { isError: false } });
        } else if (text) {
          const dataUrl = `data:text/plain;charset=utf-8,${encodeURIComponent(text)}`;
          void downloadMediaAsset({ url: dataUrl, kind: "file", title: name });
          sendJsonRpcToApp({ jsonrpc: "2.0", id, result: { isError: false } });
        } else {
          sendJsonRpcToApp({ jsonrpc: "2.0", id, result: { isError: true } });
        }
      } else {
        sendJsonRpcToApp({ jsonrpc: "2.0", id, result: { isError: true } });
      }
      return;
    }

    if (method === "ui/update-model-context" || method === "notifications/message") {
      if (id !== undefined) {
        sendJsonRpcToApp({ jsonrpc: "2.0", id, result: {} });
      }
      return;
    }

    if (method === "ui/request-display-mode") {
      const requested = params.mode === "fullscreen" ? "fullscreen" : "inline";
      if (requested === "fullscreen" && mode() === "inline") {
        if (props.onOpenFullscreen) props.onOpenFullscreen();
        else {
          openAiArtifactModal(
            {
              id: app.id,
              kind: "mcp-app",
              title: app.title,
              code: JSON.stringify(app, null, 2),
              streaming: false,
              mcpApp: app,
            },
            undefined,
            props.onDiscussItem
          );
        }
      } else if (requested === "inline" && mode() === "fullscreen") {
        closeAiArtifactModal();
      }
      sendJsonRpcToApp({ jsonrpc: "2.0", id, result: { mode: requested } });
      return;
    }

    if (method === "ui/message") {
      const content = Array.isArray(params.content) ? params.content : [];
      const textParts: string[] = [];
      for (const item of content) {
        if (item && typeof item === "object" && (item as { type?: string }).type === "text") {
          const t = (item as { text?: string }).text;
          if (typeof t === "string" && t.trim()) textParts.push(t.trim());
        }
      }
      const prompt = textParts.join("\n").trim();
      if (prompt && props.onDiscussItem) {
        props.onDiscussItem(prompt);
        if (mode() === "fullscreen") closeAiArtifactModal();
      } else if (prompt) {
        notify(`组件消息：${prompt}`);
      }
      if (id !== undefined) {
        sendJsonRpcToApp({ jsonrpc: "2.0", id, result: {} });
      }
      return;
    }

    if (id !== undefined && method) {
      sendJsonRpcToApp({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `暂不支持的 MCP App 方法：${method}` },
      });
    }
  }

  function openFullscreen() {
    if (props.onOpenFullscreen) {
      props.onOpenFullscreen();
      return;
    }
    const app = props.mcpApp();
    openAiArtifactModal(
      {
        id: app.id,
        kind: "mcp-app",
        title: app.title,
        code: JSON.stringify(app, null, 2),
        streaming: false,
        mcpApp: app,
      },
      undefined,
      props.onDiscussItem
    );
  }

  return (
    <View
      testID="mcp-app-card"
      onLayout={(e) => {
        if (e.bounds.size.width > 120) containerWidth.set(e.bounds.size.width);
      }}
      class={
        mode() === "fullscreen"
          ? "flex-1 min-h-0 flex-col bg-card"
          : "rounded-xl border border-border/80 bg-card overflow-hidden my-1"
      }
    >
      <If when={mode() === "inline"}>
        <View class="flex-row items-center justify-between gap-2 px-3 py-2 border-b border-border/50 bg-secondary/25">
          <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
            <Ico icon={Layers} size={13} class={SIP_ACCENT.icon} />
            <Text class="text-[12px] font-semibold text-foreground line-clamp-1">
              {props.mcpApp().title}
            </Text>
          </View>
          <View class="flex-row items-center gap-1 shrink-0">
            <View class="px-1.5 py-0.5 rounded bg-secondary/70">
              <Text class="text-[10px] text-muted-foreground">
                {props.mcpApp().serverName}
              </Text>
            </View>
            <View
              role="button"
              testID="mcp-app-reload-btn"
              style={{ cursor: "pointer" }}
              onPress={() => reloadTick.set(reloadTick() + 1)}
              class="w-6 h-6 items-center justify-center rounded-md hover:bg-accent active:opacity-75"
            >
              <SipTooltip label="重新加载" />
              <Ico icon={RefreshCw} size={12} class="text-muted-foreground" />
            </View>
            <View
              role="button"
              testID="mcp-app-fullscreen-btn"
              style={{ cursor: "pointer" }}
              onPress={openFullscreen}
              class="w-6 h-6 items-center justify-center rounded-md hover:bg-accent active:opacity-75"
            >
              <SipTooltip label="放大查看" />
              <Ico icon={Maximize2} size={12} class="text-muted-foreground" />
            </View>
          </View>
        </View>
      </If>

      <View
        class={mode() === "fullscreen" ? "flex-1 min-h-0" : "w-full"}
        style={mode() === "inline" ? { height: inlineHeight() } : undefined}
      >
        <If
          when={!loading()}
          else={
            <View class="flex-1 h-full items-center justify-center gap-2 px-4">
              <SipSpinner size={16} color={SIP_ACCENT.mark} />
              <Text class="text-[12px] text-muted-foreground">
                {`正在加载 ${props.mcpApp().serverName} 交互组件…`}
              </Text>
            </View>
          }
        >
          <If
            when={!error()}
            else={
              <View class="flex-1 h-full items-center justify-center gap-2.5 px-4">
                <Ico icon={AlertCircle} size={18} class="text-red-500" />
                <Text class="text-[12px] text-center text-muted-foreground">
                  {error()}
                </Text>
                <View
                  role="button"
                  testID="mcp-app-retry-btn"
                  style={{ cursor: "pointer" }}
                  onPress={() => reloadTick.set(reloadTick() + 1)}
                  class="px-3 py-1 rounded-md bg-secondary/80 hover:bg-accent active:opacity-75"
                >
                  <Text class="text-[11.5px] font-medium text-foreground">重试</Text>
                </View>
              </View>
            }
          >
            <WebView
              testID="mcp-app-webview"
              ref={(r) => {
                webViewRef = r;
              }}
              html={shellHtml()}
              onMessage={(e) => void handleBridgeMessage(e.data)}
              class="w-full h-full"
            />
          </If>
        </If>
      </View>
    </View>
  );
}
