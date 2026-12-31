/**
 * [INPUT]: Raw ```sip-mcp-app ... ``` JSON blocks, SEP-1865 `_meta.ui.csp` declarations, theme palette, and container dimensions.
 * [OUTPUT]: `MCP_APP_PROTOCOL_VERSION`, `McpAppArtifactData`, `parseMcpAppArtifactBlock`, `buildMcpAppCsp`, `buildMcpAppHostShellHtml`, `buildMcpHostContext`.
 * [POS]: Zero-dependency SEP-1865 (`@modelcontextprotocol/ext-apps` / `io.modelcontextprotocol/ui`) protocol & sandbox shell builder shared by inline `McpAppArtifactCard` and fullscreen `AiArtifactModal`.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { SipThemePalette } from "./tokens";

export const MCP_APP_PROTOCOL_VERSION = "2026-01-26";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export interface McpAppCspMeta {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

export interface McpAppArtifactData {
  id: string;
  serverId: string;
  serverName: string;
  toolName: string;
  title: string;
  resourceUri?: string;
  inlineCacheKey?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: Record<string, unknown>;
}

function asNonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s.length > 0 ? s : undefined;
}

export function parseMcpAppArtifactBlock(raw: string): McpAppArtifactData | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const serverId = asNonEmptyString(obj.serverId);
  if (!serverId) return null;
  const resourceUri = asNonEmptyString(obj.resourceUri);
  const inlineCacheKey = asNonEmptyString(obj.inlineCacheKey);
  if (!resourceUri && !inlineCacheKey) return null;
  const serverName = asNonEmptyString(obj.serverName) || "MCP";
  const toolName = asNonEmptyString(obj.toolName) || "app";
  return {
    id: asNonEmptyString(obj.id) || `mcp-app-${serverId}-${toolName}`,
    serverId,
    serverName,
    toolName,
    title: asNonEmptyString(obj.title) || `${serverName} · ${toolName}`,
    resourceUri,
    inlineCacheKey,
    toolInput: obj.toolInput && typeof obj.toolInput === "object" ? (obj.toolInput as Record<string, unknown>) : {},
    toolResult: obj.toolResult && typeof obj.toolResult === "object" ? (obj.toolResult as Record<string, unknown>) : {},
  };
}

function sanitizeCspDomain(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  // Reject control chars, semicolons, quotes, or whitespace that could break out of CSP directives.
  if (/[\s;"'<>\\]/.test(s)) return null;
  if (s === "'self'" || s === "'none'") return s;
  if (s.startsWith("https://") || s.startsWith("http://") || s.startsWith("wss://") || s.startsWith("ws://")) {
    return s;
  }
  if (/^[a-zA-Z0-9*.-]+(:\d+)?$/.test(s)) {
    return `https://${s}`;
  }
  return null;
}

function sanitizeDomainList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string") continue;
    const clean = sanitizeCspDomain(v);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/**
 * Compiles SEP-1865 `_meta.ui.csp` metadata into a strict Content-Security-Policy string
 * safe to embed inside an HTML `<meta http-equiv="Content-Security-Policy">` tag.
 */
export function buildMcpAppCsp(cspMeta: unknown, serverOrigin?: string): string {
  const rec = cspMeta && typeof cspMeta === "object" ? (cspMeta as Record<string, unknown>) : {};
  const originClean = serverOrigin ? sanitizeCspDomain(serverOrigin) : null;
  const connectDomains = sanitizeDomainList(rec.connectDomains);
  const resourceDomains = sanitizeDomainList(rec.resourceDomains);
  const frameDomains = sanitizeDomainList(rec.frameDomains);
  const baseUriDomains = sanitizeDomainList(rec.baseUriDomains);

  const connectSrc = ["'self'", "data:", "blob:"];
  if (originClean) connectSrc.push(originClean);
  for (const d of connectDomains) {
    if (!connectSrc.includes(d)) connectSrc.push(d);
  }

  const resSrc = ["'self'", "data:", "blob:", "https:"];
  if (originClean && !resSrc.includes(originClean)) resSrc.push(originClean);
  for (const d of resourceDomains) {
    if (!resSrc.includes(d)) resSrc.push(d);
  }

  const scriptSrc = ["'self'", "'unsafe-inline'", "'unsafe-eval'", "blob:", "data:"];
  for (const d of resourceDomains) {
    if (!scriptSrc.includes(d)) scriptSrc.push(d);
  }

  const frameSrc = frameDomains.length > 0 ? ["'self'", "blob:", "data:", ...frameDomains] : ["'none'"];
  const baseUri = baseUriDomains.length > 0 ? ["'self'", ...baseUriDomains] : ["'self'"];

  return [
    "default-src 'none'",
    `script-src ${scriptSrc.join(" ")}`,
    `style-src 'self' 'unsafe-inline' data: blob: ${resourceDomains.join(" ")}`.trim(),
    `img-src ${resSrc.join(" ")}`,
    `media-src ${resSrc.join(" ")}`,
    `font-src ${resSrc.join(" ")}`,
    `connect-src ${connectSrc.join(" ")}`,
    `frame-src ${frameSrc.join(" ")}`,
    `base-uri ${baseUri.join(" ")}`,
  ].join("; ");
}

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function injectCspMetaTag(appHtml: string, csp: string): string {
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">`;
  const trimmed = appHtml.trim();
  if (/<head[^>]*>/i.test(trimmed)) {
    return trimmed.replace(/<head([^>]*)>/i, `<head$1>${metaTag}`);
  }
  if (/<html[^>]*>/i.test(trimmed)) {
    return trimmed.replace(/<html([^>]*)>/i, `<html$1><head>${metaTag}</head>`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${metaTag}</head><body>${trimmed}</body></html>`;
}

export interface McpAppHostShellOptions {
  appHtml: string;
  cspMeta?: unknown;
  serverOrigin?: string;
  isDark: boolean;
  backgroundColor?: string;
}

/**
 * Generates an outer sandbox wrapper HTML hosted inside Sip's `<WebView>`.
 * The untrusted MCP App runs inside a tightly sandboxed inner `<iframe srcdoc>`
 * with compiled CSP, while this shell relays JSON-RPC 2.0 `postMessage` frames
 * between the iframe and Sip's native `window.nsh.postMessage` bridge.
 */
export function buildMcpAppHostShellHtml(opts: McpAppHostShellOptions): string {
  const csp = buildMcpAppCsp(opts.cspMeta, opts.serverOrigin);
  const securedInnerHtml = injectCspMetaTag(opts.appHtml, csp);
  const bg = opts.backgroundColor || (opts.isDark ? "#15181E" : "#FFFFFF");
  const fg = opts.isDark ? "#F1F3F7" : "#14161A";
  const serializedInner = JSON.stringify(securedInnerHtml).replace(/<\/script/gi, "<\\/script");

  return `<!DOCTYPE html>
<html data-theme="${opts.isDark ? "dark" : "light"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: ${escapeHtmlAttr(bg)};
    color: ${escapeHtmlAttr(fg)};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  #mcp-app-frame {
    width: 100%;
    height: 100%;
    border: 0;
    display: block;
    background: transparent;
  }
</style>
</head>
<body>
<iframe id="mcp-app-frame" sandbox="allow-scripts allow-forms allow-downloads allow-popups-to-escape-sandbox" allow="autoplay; clipboard-write"></iframe>
<script>
(function () {
  var frame = document.getElementById("mcp-app-frame");
  function sendToHost(payload) {
    try {
      var raw = JSON.stringify(payload);
      if (window.nsh && typeof window.nsh.postMessage === "function") {
        window.nsh.postMessage(raw);
      }
    } catch (_) {}
  }
  function deliverToApp(msg) {
    try {
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage(msg, "*");
      }
    } catch (_) {}
  }
  window.addEventListener("message", function (ev) {
    var raw = ev.data;
    var d = raw;
    if (typeof raw === "string") {
      try { d = JSON.parse(raw); } catch (_) { return; }
    }
    if (frame && ev.source === frame.contentWindow) {
      if (d && typeof d === "object" && (d.jsonrpc === "2.0" || typeof d.method === "string")) {
        sendToHost({ __sipMcpBridge: "fromApp", message: d });
      }
      return;
    }
    if (d && typeof d === "object" && d.__sipMcpBridge === "toApp") {
      deliverToApp(d.message);
    } else if (d && typeof d === "object" && d.__sipMcpBridge === "theme") {
      document.documentElement.setAttribute("data-theme", d.isDark ? "dark" : "light");
      if (d.backgroundColor) document.body.style.background = d.backgroundColor;
    }
  });
  frame.addEventListener("load", function () {
    sendToHost({ __sipMcpBridge: "frameLoaded" });
  });
  frame.srcdoc = ${serializedInner};
})();
</script>
</body>
</html>`;
}

export function buildMcpHostContext(opts: {
  isDark: boolean;
  palette: SipThemePalette;
  displayMode: "inline" | "fullscreen";
  locale: string;
  width: number;
  height: number;
}): Record<string, unknown> {
  return {
    theme: opts.isDark ? "dark" : "light",
    displayMode: opts.displayMode,
    availableDisplayModes: ["inline", "fullscreen"],
    locale: opts.locale || "zh-CN",
    platform: "desktop",
    containerDimensions: {
      width: Math.max(240, Math.round(opts.width)),
      maxHeight: opts.displayMode === "fullscreen" ? Math.max(480, Math.round(opts.height)) : 580,
    },
    styles: {
      variables: {
        "--color-background-primary": opts.palette.card,
        "--color-background-secondary": opts.palette.list,
        "--color-text-primary": opts.palette.ink,
        "--color-text-secondary": opts.palette.muted,
        "--color-border-primary": opts.palette.border,
        "--color-ring-primary": opts.palette.accentText,
      },
    },
  };
}
