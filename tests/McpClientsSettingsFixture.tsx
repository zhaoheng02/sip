/**
 * [INPUT]: Renders SettingsMcpClientsCard with an isolated in-memory /mcp/clients/* stub on top of SipEngine.
 * [OUTPUT]: Minimal test harness for McpClientsSettings.test.tsx (never writes to disk or network).
 * [POS]: Test fixture in tests/
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { mount, Scroll } from "nsh";
import { Window } from "nsh/desktop";
import { SettingsMcpClientsCard } from "../src/components/SettingsMcpClientsCard";
import { applySipUiLanguage } from "../src/utils/i18n";
import { sipApi } from "../src/api/client";
import type { ExternalMcpServerView } from "../src/types";

applySipUiLanguage("zh-CN");

let mockServers: ExternalMcpServerView[] = [];
let seq = 1;

function makeId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";
  const base = `mcp_${slug}`;
  if (!mockServers.some((s) => s.id === base)) return base;
  return `${base}-${seq++}`;
}

sipApi.listMcpClients = async () => ({ servers: mockServers.slice() });
sipApi.saveMcpClient = async (payload) => {
  if (payload.id) {
    const idx = mockServers.findIndex((s) => s.id === payload.id);
    if (idx >= 0) {
      mockServers[idx] = {
        ...mockServers[idx],
        name: payload.name,
        transport: payload.transport,
        url: payload.url,
        hasToken: payload.clearToken ? false : Boolean(payload.token?.trim() || mockServers[idx].hasToken),
        oauthClientId: payload.oauthClientId,
        updatedAt: Date.now(),
      };
      return { server: mockServers[idx], servers: mockServers.slice() };
    }
  }
  const created: ExternalMcpServerView = {
    id: makeId(payload.name),
    name: payload.name,
    transport: payload.transport,
    url: payload.url,
    enabled: true,
    hasToken: Boolean(payload.token?.trim()),
    headerNames: payload.headers ? Object.keys(payload.headers) : [],
    oauthClientId: payload.oauthClientId,
    oauthState: payload.token?.trim() ? undefined : "available",
    toolsCount: 0,
    tools: [],
    connected: false,
    updatedAt: Date.now(),
  };
  mockServers = [...mockServers, created];
  return { server: created, servers: mockServers.slice() };
};
sipApi.toggleMcpClient = async (id, enabled) => {
  mockServers = mockServers.map((s) => (s.id === id ? { ...s, enabled } : s));
  const server = mockServers.find((s) => s.id === id)!;
  return { server, servers: mockServers.slice() };
};
sipApi.deleteMcpClient = async (id) => {
  mockServers = mockServers.filter((s) => s.id !== id);
  return { ok: true, servers: mockServers.slice() };
};
sipApi.testMcpClient = async () => ({
  ok: true,
  toolsCount: 3,
  tools: [],
  oauthAvailable: false,
  servers: mockServers.slice(),
});
sipApi.startMcpClientOAuth = async (id) => {
  mockServers = mockServers.map((s) =>
    s.id === id ? { ...s, oauthState: "connected", connected: true, toolsCount: 2 } : s,
  );
  const server = mockServers.find((s) => s.id === id)!;
  return { ok: true, toolsCount: 2, server, servers: mockServers.slice() };
};
sipApi.cancelMcpClientOAuth = async () => ({ ok: true });
sipApi.disconnectMcpClientOAuth = async (id) => {
  mockServers = mockServers.map((s) =>
    s.id === id ? { ...s, oauthState: "available", connected: false } : s,
  );
  return { ok: true, servers: mockServers.slice() };
};

mount(() => (
  <Window id="main" title="MCP Test" defaultSize={{ width: 1080, height: 760 }}>
    <Scroll class="flex-1 bg-background p-6">
      <SettingsMcpClientsCard />
    </Scroll>
  </Window>
));
