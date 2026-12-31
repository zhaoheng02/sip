/**
 * [INPUT]: settingAnchor registers settings jump target. sipApi provides /mcp/clients/* CRUD, test, and OAuth routes. Uses SipDialog, SipButton, SipSwitch, SettingsSecretField, SettingsSegmentedTabs, and i18n keys under `mcpClients.*`.
 * [OUTPUT]: SettingsMcpClientsCard provides a restrained, Cindy-inspired remote MCP server list with Notion, GitHub, Composio, Renoise, and Custom presets, per-server enable toggle, Bearer token & custom headers, and OAuth 2.1 authorize/cancel/disconnect flows.
 * [POS]: Mounted in SettingsIntegrationsPanel above SettingsBrainMcpSection (symmetric Client next to Server).
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import { notify } from "../store/appStore";
import type {
  ExternalMcpSavePayload,
  ExternalMcpServerView,
  ExternalMcpTransport,
} from "../types";
import { t } from "../utils/i18n";
import {
  ChevronDown,
  ChevronRight,
  Ico,
  PenLine,
  Plus,
  Trash2,
} from "./Icons";
import { settingAnchor } from "./SettingsJump";
import {
  SettingsSecretField,
  SettingsSegmentedTabs,
} from "./SettingsPrimitives";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";
import { SipSwitch } from "./SipMotion";

interface McpPreset {
  id: "notion" | "github" | "composio" | "renoise" | "custom";
  name: string;
  label: () => string;
  transport: ExternalMcpTransport;
  url: string;
  urlPlaceholder?: string;
  oauthLikely: boolean;
  hintKey?: "mcpClients.composioHint";
}

export const MCP_CLIENT_PRESETS: McpPreset[] = [
  {
    id: "notion",
    name: "Notion",
    label: () => "Notion",
    transport: "http",
    url: "https://mcp.notion.com/mcp",
    oauthLikely: true,
  },
  {
    id: "github",
    name: "GitHub",
    label: () => "GitHub",
    transport: "http",
    url: "https://api.githubcopilot.com/mcp/",
    oauthLikely: true,
  },
  {
    id: "composio",
    name: "Composio",
    label: () => "Composio",
    transport: "http",
    url: "",
    urlPlaceholder: "https://mcp.composio.dev/<server-id>/mcp",
    oauthLikely: true,
    hintKey: "mcpClients.composioHint",
  },
  {
    id: "renoise",
    name: "Renoise",
    label: () => "Renoise",
    transport: "http",
    url: "https://renoise.ai/api/public/mcp",
    oauthLikely: true,
  },
  {
    id: "custom",
    name: "",
    label: () => t("mcpClients.presetCustom"),
    transport: "http",
    url: "",
    oauthLikely: false,
  },
];

interface HeaderRow {
  key: number;
  name: string;
  value: string;
}

const CARD_CLASS = "rounded-2xl border border-border bg-card p-5 gap-3";
const HEADING_CLASS = "text-[15px] font-semibold text-foreground";
const HINT_CLASS = "text-[12px] leading-[19px] text-[#716C65] dark:text-[#BFB9B0]";

function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function statusMeta(server: ExternalMcpServerView): { text: string; tone: "ok" | "warn" | "err" | "muted" } {
  if (!server.enabled) {
    return { text: t("mcpClients.statusDisabled"), tone: "muted" };
  }
  if (server.oauthState === "needs_relogin") {
    return { text: t("mcpClients.statusRelogin"), tone: "err" };
  }
  if (server.issue?.category === "oauth" || (server.oauthState === "available" && !server.connected)) {
    return { text: t("mcpClients.statusNeedsOAuth"), tone: "warn" };
  }
  if (server.issue) {
    return { text: t("mcpClients.statusError"), tone: "err" };
  }
  if (server.connected) {
    return { text: t("mcpClients.statusConnected", { count: server.toolsCount }), tone: "ok" };
  }
  if (server.oauthState === "connected") {
    return { text: t("mcpClients.oauthConnected"), tone: "ok" };
  }
  return { text: t("mcpClients.statusReady"), tone: "muted" };
}

function toneClass(tone: "ok" | "warn" | "err" | "muted"): string {
  switch (tone) {
    case "ok":
      return "text-emerald-700 dark:text-emerald-400";
    case "warn":
      return "text-amber-700 dark:text-amber-400";
    case "err":
      return "text-red-600 dark:text-red-400";
    default:
      return "text-muted-foreground";
  }
}

export function SettingsMcpClientsCard() {
  const servers = signal<ExternalMcpServerView[]>([]);
  const loaded = signal(false);
  const loadError = signal("");
  const togglingId = signal<string | null>(null);
  const oauthBusyId = signal<string | null>(null);
  const rowMessages = signal<Record<string, { text: string; ok: boolean }>>({});

  // Delete confirmation dialog state
  const deleteTarget = signal<ExternalMcpServerView | null>(null);
  const deleting = signal(false);

  // Add/Edit dialog state
  const dialogOpen = signal(false);
  const editingServer = signal<ExternalMcpServerView | null>(null);
  const activePreset = signal<McpPreset["id"]>("notion");
  const formName = signal("");
  const formTransport = signal<ExternalMcpTransport>("http");
  const formUrl = signal("");
  const formToken = signal("");
  const formEditingToken = signal(false);
  const formClearToken = signal(false);
  const formOauthClientId = signal("");
  const formAdvancedOpen = signal(false);
  const formHeaders = signal<HeaderRow[]>([]);
  const formHeadersDirty = signal(false);
  const formClearHeaders = signal(false);
  const formError = signal("");
  const formSaving = signal<"none" | "save" | "auth">("none");
  const formTesting = signal(false);
  const formTestResult = signal<{ ok: boolean; text: string; oauthAvailable?: boolean } | null>(null);
  const formDisconnecting = signal(false);
  let headerSeq = 1;

  function setRowMsg(id: string, text: string, ok: boolean) {
    rowMessages.update((prev) => ({ ...prev, [id]: { text, ok } }));
  }

  function clearRowMsg(id: string) {
    rowMessages.update((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  async function refresh() {
    try {
      const res = await sipApi.listMcpClients();
      servers.set(res.servers ?? []);
      loadError.set("");
    } catch {
      loadError.set(t("mcpClients.loadFailed"));
    } finally {
      loaded.set(true);
    }
  }

  void refresh();

  function applyPreset(preset: McpPreset) {
    activePreset.set(preset.id);
    formName.set(preset.name);
    formTransport.set(preset.transport);
    formUrl.set(preset.url);
    formError.set("");
    formTestResult.set(null);
  }

  function openCreateDialog(preset?: McpPreset) {
    editingServer.set(null);
    const chosen = preset ?? MCP_CLIENT_PRESETS[0];
    activePreset.set(chosen.id);
    formName.set(chosen.name);
    formTransport.set(chosen.transport);
    formUrl.set(chosen.url);
    formToken.set("");
    formEditingToken.set(true);
    formClearToken.set(false);
    formOauthClientId.set("");
    formAdvancedOpen.set(false);
    formHeaders.set([]);
    formHeadersDirty.set(false);
    formClearHeaders.set(false);
    formError.set("");
    formTestResult.set(null);
    dialogOpen.set(true);
  }

  function openEditDialog(server: ExternalMcpServerView) {
    editingServer.set(server);
    formName.set(server.name);
    formTransport.set(server.transport);
    formUrl.set(server.url);
    formToken.set("");
    formEditingToken.set(!server.hasToken);
    formClearToken.set(false);
    formOauthClientId.set(server.oauthClientId ?? "");
    formAdvancedOpen.set(Boolean(server.oauthClientId) || server.headerNames.length > 0);
    formHeaders.set([]);
    formHeadersDirty.set(false);
    formClearHeaders.set(false);
    formError.set("");
    formTestResult.set(null);
    dialogOpen.set(true);
  }

  function closeDialog() {
    if (formSaving() !== "none" || formDisconnecting()) return;
    dialogOpen.set(false);
  }

  function collectHeadersPayload(): Record<string, string> | undefined {
    if (!formHeadersDirty()) return undefined;
    const out: Record<string, string> = {};
    for (const row of formHeaders()) {
      const k = row.name.trim();
      if (k) out[k] = row.value;
    }
    return out;
  }

  function validateForm(): boolean {
    if (!formName().trim()) {
      formError.set(t("mcpClients.errNameRequired"));
      return false;
    }
    if (!isValidHttpUrl(formUrl())) {
      formError.set(t("mcpClients.errUrlInvalid"));
      return false;
    }
    formError.set("");
    return true;
  }

  function buildSavePayload(): ExternalMcpSavePayload {
    const editing = editingServer();
    const payload: ExternalMcpSavePayload = {
      ...(editing ? { id: editing.id } : {}),
      name: formName().trim(),
      transport: formTransport(),
      url: formUrl().trim(),
      oauthClientId: formOauthClientId().trim() || undefined,
    };
    const tok = formToken().trim();
    if (formClearToken()) {
      payload.clearToken = true;
    } else if (tok) {
      payload.token = tok;
    }
    if (formClearHeaders()) {
      payload.clearHeaders = true;
    } else {
      const hdrs = collectHeadersPayload();
      if (hdrs !== undefined) payload.headers = hdrs;
    }
    return payload;
  }

  async function handleTest() {
    if (formTesting()) return;
    if (!isValidHttpUrl(formUrl())) {
      formError.set(t("mcpClients.errUrlInvalid"));
      return;
    }
    formError.set("");
    formTesting.set(true);
    formTestResult.set(null);
    try {
      const editing = editingServer();
      const res = await sipApi.testMcpClient({
        ...(editing ? { id: editing.id } : {}),
        transport: formTransport(),
        url: formUrl().trim(),
        ...(formToken().trim() ? { token: formToken().trim() } : {}),
        ...(formClearToken() ? { clearToken: true } : {}),
        ...(formClearHeaders() ? { clearHeaders: true } : {}),
        ...(collectHeadersPayload() !== undefined ? { headers: collectHeadersPayload() } : {}),
      });
      if (Array.isArray(res.servers)) servers.set(res.servers);
      if (res.ok) {
        formTestResult.set({
          ok: true,
          text: t("mcpClients.testOk", { count: res.toolsCount }),
        });
      } else {
        formTestResult.set({
          ok: false,
          text: t("mcpClients.testFail", { error: res.issue?.message || "unknown" }),
          oauthAvailable: res.oauthAvailable,
        });
      }
    } catch (e) {
      formTestResult.set({
        ok: false,
        text: t("mcpClients.testFail", { error: String(e).replace(/^Error:\s*/, "") }),
      });
    } finally {
      formTesting.set(false);
    }
  }

  async function handleAuthorize(id: string) {
    if (oauthBusyId()) return;
    oauthBusyId.set(id);
    clearRowMsg(id);
    try {
      const res = await sipApi.startMcpClientOAuth(id);
      if (Array.isArray(res.servers)) servers.set(res.servers);
      if (res.ok) {
        const msg = t("mcpClients.oauthDone", { count: res.toolsCount });
        setRowMsg(id, msg, true);
        notify(msg);
      } else {
        const msg = res.issue?.message || t("mcpClients.oauthDoneWithWarn");
        setRowMsg(id, msg, false);
        notify(msg, "error");
      }
    } catch (e) {
      const err = String(e).replace(/^Error:\s*/, "");
      setRowMsg(id, err, false);
      if (!err.includes("取消")) notify(err, "error");
    } finally {
      oauthBusyId.set(null);
    }
  }

  async function handleCancelOAuth() {
    try {
      await sipApi.cancelMcpClientOAuth();
      notify(t("mcpClients.oauthCancelled"));
    } catch {
      // Ignore cancel errors.
    }
    oauthBusyId.set(null);
  }

  async function handleDisconnectOAuthInDialog() {
    const editing = editingServer();
    if (!editing || formDisconnecting()) return;
    formDisconnecting.set(true);
    try {
      const res = await sipApi.disconnectMcpClientOAuth(editing.id);
      if (Array.isArray(res.servers)) servers.set(res.servers);
      const updated = res.servers.find((s) => s.id === editing.id) ?? null;
      editingServer.set(updated);
      notify(t("mcpClients.oauthDisconnect"));
    } catch (e) {
      formError.set(String(e).replace(/^Error:\s*/, ""));
    } finally {
      formDisconnecting.set(false);
    }
  }

  async function handleSave(alsoAuthorize: boolean) {
    if (formSaving() !== "none" || !validateForm()) return;
    formSaving.set(alsoAuthorize ? "auth" : "save");
    try {
      const res = await sipApi.saveMcpClient(buildSavePayload());
      servers.set(res.servers);
      const saved = res.server;
      dialogOpen.set(false);
      notify(t("mcpClients.savedToast", { name: saved.name }));
      if (alsoAuthorize) {
        void handleAuthorize(saved.id);
      }
    } catch (e) {
      formError.set(String(e).replace(/^Error:\s*/, ""));
    } finally {
      formSaving.set("none");
    }
  }

  async function handleToggle(server: ExternalMcpServerView) {
    if (togglingId()) return;
    togglingId.set(server.id);
    clearRowMsg(server.id);
    try {
      const res = await sipApi.toggleMcpClient(server.id, !server.enabled);
      servers.set(res.servers);
    } catch (e) {
      notify(String(e).replace(/^Error:\s*/, ""), "error");
    } finally {
      togglingId.set(null);
    }
  }

  async function confirmDelete() {
    const target = deleteTarget();
    if (!target || deleting()) return;
    deleting.set(true);
    try {
      const res = await sipApi.deleteMcpClient(target.id);
      servers.set(res.servers);
      clearRowMsg(target.id);
      deleteTarget.set(null);
      notify(t("mcpClients.deletedToast", { name: target.name }));
    } catch (e) {
      notify(String(e).replace(/^Error:\s*/, ""), "error");
    } finally {
      deleting.set(false);
    }
  }

  const currentPreset = () =>
    MCP_CLIENT_PRESETS.find((p) => p.id === activePreset()) ?? MCP_CLIENT_PRESETS[0];

  const showSaveAndAuth = () => {
    if (formToken().trim()) return false;
    const editing = editingServer();
    if (editing?.hasToken && !formClearToken()) return false;
    if (formTestResult()?.oauthAvailable) return true;
    if (editing) return editing.oauthState === "available" || editing.oauthState === "needs_relogin";
    return currentPreset().oauthLikely;
  };

  return (
    <View testID="settings-target-mcp-clients" ref={settingAnchor("mcp-clients")} class={CARD_CLASS}>
      <View class="flex-row items-center justify-between gap-3">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class={HEADING_CLASS}>{t("mcpClients.title")}</Text>
          <Text class={HINT_CLASS}>{t("mcpClients.desc")}</Text>
        </View>
        <SipButton
          testID="mcp-clients-add-btn"
          label={t("mcpClients.add")}
          icon={Plus}
          variant="primary"
          size="xs"
          onPress={() => openCreateDialog()}
        />
      </View>

      <If when={Boolean(loadError())}>
        <Text class="text-[12px] text-red-600 dark:text-red-400">{loadError()}</Text>
      </If>

      <If when={loaded() && servers().length === 0 && !loadError()}>
        <View class="gap-2.5 pt-1">
          <Text class={HINT_CLASS}>{t("mcpClients.empty")}</Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <Each of={MCP_CLIENT_PRESETS}>
              {(preset) => (
                <SipButton
                  testID={`mcp-client-preset-${preset().id}`}
                  size="xs"
                  variant="secondary"
                  label={preset().label()}
                  onPress={() => openCreateDialog(preset())}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      <If when={servers().length > 0}>
        <View class="rounded-xl border border-border overflow-hidden">
          <Each of={servers()}>
            {(server, index) => {
              const meta = () => statusMeta(server());
              const rowMsg = () => rowMessages()[server().id];
              const isAuthing = () => oauthBusyId() === server().id;
              const needsAuthBtn = () =>
                server().enabled &&
                (server().oauthState === "available" ||
                  server().oauthState === "needs_relogin" ||
                  server().issue?.category === "oauth");
              return (
                <View
                  testID={`mcp-client-row-${server().id}`}
                  class={
                    index() > 0
                      ? "flex-row items-center gap-3 border-t border-border px-3.5 py-3"
                      : "flex-row items-center gap-3 px-3.5 py-3"
                  }
                >
                  <View class="h-8 w-11 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary/50">
                    <Text class="font-mono text-[10px] font-semibold uppercase text-muted-foreground">
                      {server().transport}
                    </Text>
                  </View>

                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-2 min-w-0">
                      <Text class="text-[13px] font-medium text-foreground truncate">
                        {server().name}
                      </Text>
                      <Text class={`text-[11px] font-medium shrink-0 ${toneClass(meta().tone)}`}>
                        {meta().text}
                      </Text>
                    </View>
                    <Text class="text-[11.5px] text-muted-foreground truncate">
                      {server().url}
                    </Text>
                    <If when={Boolean(rowMsg())}>
                      <Text
                        class={
                          rowMsg()?.ok
                            ? "text-[11px] text-emerald-700 dark:text-emerald-400"
                            : "text-[11px] text-red-600 dark:text-red-400"
                        }
                      >
                        {rowMsg()?.text ?? ""}
                      </Text>
                    </If>
                    <If when={!rowMsg() && Boolean(server().issue) && server().enabled}>
                      <Text class="text-[11px] text-red-600 dark:text-red-400 line-clamp-1">
                        {server().issue?.message}
                      </Text>
                    </If>
                  </View>

                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <If when={isAuthing()}>
                      <SipButton
                        testID={`mcp-client-oauth-cancel-${server().id}`}
                        size="xs"
                        variant="ghost"
                        label={t("mcpClients.oauthCancel")}
                        onPress={() => void handleCancelOAuth()}
                      />
                    </If>
                    <If when={!isAuthing() && needsAuthBtn()}>
                      <SipButton
                        testID={`mcp-client-oauth-btn-${server().id}`}
                        size="xs"
                        variant="secondary"
                        label={
                          server().oauthState === "needs_relogin"
                            ? t("mcpClients.oauthRelogin")
                            : t("mcpClients.oauthAuthorize")
                        }
                        onPress={() => void handleAuthorize(server().id)}
                      />
                    </If>
                    <SipSwitch
                      testID={`mcp-client-toggle-${server().id}`}
                      checked={() => server().enabled}
                      onToggle={() => void handleToggle(server())}
                    />
                    <SipButton
                      testID={`mcp-client-edit-${server().id}`}
                      size="xs"
                      variant="ghost"
                      icon={PenLine}
                      label=""
                      accessibilityLabel={t("mcpClients.edit")}
                      onPress={() => openEditDialog(server())}
                    />
                    <SipButton
                      testID={`mcp-client-delete-${server().id}`}
                      size="xs"
                      variant="ghost"
                      icon={Trash2}
                      label=""
                      accessibilityLabel={t("mcpClients.delete")}
                      onPress={() => deleteTarget.set(server())}
                    />
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      {/* Add / Edit Dialog */}
      <If when={dialogOpen()}>
        <SipDialog
          open={dialogOpen}
          closeDisabled={() => formSaving() !== "none" || formDisconnecting()}
          onClose={closeDialog}
          title={editingServer() ? t("mcpClients.dialogEditTitle") : t("mcpClients.dialogAddTitle")}
          subtitle={t("mcpClients.dialogSubtitle")}
          size="md"
          maxHeight="88%"
          bodyClass="shrink min-h-0"
          footerLeft={
            <>
              <SipButton
                testID="mcp-client-test-btn"
                size="sm"
                variant="secondary"
                label={t("mcpClients.test")}
                loading={formTesting}
                loadingLabel={t("mcpClients.testing")}
                disabled={() => formSaving() !== "none"}
                onPress={() => void handleTest()}
              />
              <If when={Boolean(editingServer()?.oauthState === "connected")}>
                <SipButton
                  testID="mcp-client-disconnect-btn"
                  size="sm"
                  variant="ghost"
                  label={t("mcpClients.oauthDisconnect")}
                  loading={formDisconnecting}
                  onPress={() => void handleDisconnectOAuthInDialog()}
                />
              </If>
            </>
          }
          footerRight={
            <>
              <SipButton
                size="sm"
                variant="ghost"
                label={t("mcpClients.cancel")}
                disabled={() => formSaving() !== "none"}
                onPress={closeDialog}
              />
              <SipButton
                testID="mcp-client-save-btn"
                size="sm"
                variant={showSaveAndAuth() ? "secondary" : "primary"}
                label={t("mcpClients.save")}
                loading={() => formSaving() === "save"}
                loadingLabel={t("mcpClients.saving")}
                disabled={() => formSaving() !== "none"}
                onPress={() => void handleSave(false)}
              />
              <If when={showSaveAndAuth()}>
                <SipButton
                  testID="mcp-client-save-auth-btn"
                  size="sm"
                  variant="primary"
                  label={t("mcpClients.saveAndAuth")}
                  loading={() => formSaving() === "auth"}
                  loadingLabel={t("mcpClients.saving")}
                  disabled={() => formSaving() !== "none"}
                  onPress={() => void handleSave(true)}
                />
              </If>
            </>
          }
        >
          <Scroll class="shrink min-h-0">
            <View class="px-5 py-4 gap-3.5">
          <If when={!editingServer()}>
            <View class="gap-1.5">
              <Text class="text-[11.5px] font-medium text-muted-foreground">
                {t("mcpClients.presetLabel")}
              </Text>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={MCP_CLIENT_PRESETS}>
                  {(preset) => {
                    const selected = () => activePreset() === preset().id;
                    return (
                      <SipButton
                        testID={`mcp-dialog-preset-${preset().id}`}
                        size="xs"
                        variant={selected() ? "primary" : "secondary"}
                        label={preset().label()}
                        onPress={() => applyPreset(preset())}
                      />
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>

          <View class="gap-1.5">
            <Text class="text-[11.5px] font-medium text-muted-foreground">
              {t("mcpClients.fieldName")}
            </Text>
            <View class="rounded-lg border border-border bg-card px-3 py-2">
              <Input
                testID="mcp-client-name-input"
                value={formName()}
                placeholder={t("mcpClients.fieldNamePlaceholder")}
                onChange={(e) => {
                  formName.set(e.value);
                  if (formError()) formError.set("");
                }}
                class="text-[12.5px] text-foreground"
              />
            </View>
          </View>

          <View class="gap-1.5">
            <Text class="text-[11.5px] font-medium text-muted-foreground">
              {t("mcpClients.fieldTransport")}
            </Text>
            <SettingsSegmentedTabs
              tabs={[
                { id: "http", label: "HTTP" },
                { id: "sse", label: "SSE" },
              ]}
              value={formTransport}
              onChange={(id) => formTransport.set(id === "sse" ? "sse" : "http")}
            />
          </View>

          <View class="gap-1.5">
            <Text class="text-[11.5px] font-medium text-muted-foreground">
              {t("mcpClients.fieldUrl")}
            </Text>
            <View class="rounded-lg border border-border bg-card px-3 py-2">
              <Input
                testID="mcp-client-url-input"
                value={formUrl()}
                placeholder={
                  !editingServer() && currentPreset().urlPlaceholder
                    ? currentPreset().urlPlaceholder!
                    : t("mcpClients.fieldUrlPlaceholder")
                }
                onChange={(e) => {
                  formUrl.set(e.value);
                  if (formError()) formError.set("");
                  if (formTestResult()) formTestResult.set(null);
                }}
                class="text-[12.5px] font-mono text-foreground"
              />
            </View>
            <If when={!editingServer() && currentPreset().hintKey === "mcpClients.composioHint"}>
              <Text class="text-[11px] text-muted-foreground">
                {t("mcpClients.composioHint")}
              </Text>
            </If>
          </View>

          <View class="gap-1.5">
            <SettingsSecretField
              testID="mcp-client-token-field"
              label={t("mcpClients.fieldToken")}
              hasSavedKey={() => Boolean(editingServer()?.hasToken && !formClearToken())}
              editing={formEditingToken}
              onToggleEdit={formEditingToken.set}
              value={formToken}
              onChange={(v) => {
                formToken.set(v);
                if (v.trim()) formClearToken.set(false);
              }}
              placeholder={() => t("mcpClients.fieldTokenPlaceholder")}
              savedHint={t("mcpClients.fieldTokenSaved")}
            />
            <Text class="text-[11px] text-muted-foreground">
              {t("mcpClients.oauthHint")}
            </Text>
          </View>

          <View class="gap-2 pt-0.5">
            <View
              testID="mcp-client-advanced-toggle"
              role="button"
              onPress={() => formAdvancedOpen.update((v) => !v)}
              style={{ cursor: "pointer" }}
              class="self-start flex-row items-center gap-1 py-1 hover:opacity-80"
            >
              <Ico
                icon={formAdvancedOpen() ? ChevronDown : ChevronRight}
                size={13}
                class="text-muted-foreground"
              />
              <Text class="text-[12px] font-medium text-muted-foreground">
                {t("mcpClients.advancedToggle")}
              </Text>
            </View>

            <If when={formAdvancedOpen()}>
              <View class="gap-3 rounded-xl border border-border bg-muted/35 p-3.5">
                <View class="gap-1.5">
                  <Text class="text-[11px] font-medium text-muted-foreground">
                    {t("mcpClients.oauthClientIdLabel")}
                  </Text>
                  <View class="rounded-lg border border-border bg-card px-3 py-1.5">
                    <Input
                      testID="mcp-client-oauth-client-id-input"
                      value={formOauthClientId()}
                      placeholder={t("mcpClients.oauthClientIdPlaceholder")}
                      onChange={(e) => formOauthClientId.set(e.value)}
                      class="text-[12px] font-mono text-foreground"
                    />
                  </View>
                </View>

                <View class="gap-1.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-[11px] font-medium text-muted-foreground">
                      {t("mcpClients.headersLabel")}
                    </Text>
                    <If
                      when={Boolean(
                        editingServer() &&
                          editingServer()!.headerNames.length > 0 &&
                          !formClearHeaders() &&
                          !formHeadersDirty(),
                      )}
                    >
                      <SipButton
                        size="xs"
                        variant="ghost"
                        label={t("mcpClients.clearHeaders")}
                        onPress={() => formClearHeaders.set(true)}
                      />
                    </If>
                  </View>
                  <If
                    when={Boolean(
                      editingServer() &&
                        editingServer()!.headerNames.length > 0 &&
                        !formClearHeaders() &&
                        !formHeadersDirty(),
                    )}
                  >
                    <Text class="text-[11px] text-muted-foreground">
                      {t("mcpClients.headersSavedHint", {
                        names: editingServer()!.headerNames.join(", "),
                      })}
                    </Text>
                  </If>

                  <Each of={formHeaders()}>
                    {(row) => (
                      <View class="flex-row items-center gap-2">
                        <View class="flex-1 rounded-lg border border-border bg-card px-2.5 py-1.5">
                          <Input
                            value={row().name}
                            placeholder={t("mcpClients.headerNamePlaceholder")}
                            onChange={(e) => {
                              formHeadersDirty.set(true);
                              formClearHeaders.set(false);
                              const k = row().key;
                              formHeaders.update((list) =>
                                list.map((it) => (it.key === k ? { ...it, name: e.value } : it)),
                              );
                            }}
                            class="text-[12px] font-mono text-foreground"
                          />
                        </View>
                        <View class="flex-1 rounded-lg border border-border bg-card px-2.5 py-1.5">
                          <Input
                            value={row().value}
                            placeholder={t("mcpClients.headerValuePlaceholder")}
                            onChange={(e) => {
                              formHeadersDirty.set(true);
                              formClearHeaders.set(false);
                              const k = row().key;
                              formHeaders.update((list) =>
                                list.map((it) => (it.key === k ? { ...it, value: e.value } : it)),
                              );
                            }}
                            class="text-[12px] font-mono text-foreground"
                          />
                        </View>
                        <SipButton
                          size="xs"
                          variant="ghost"
                          icon={Trash2}
                          label=""
                          accessibilityLabel={t("mcpClients.delete")}
                          onPress={() => {
                            formHeadersDirty.set(true);
                            const k = row().key;
                            formHeaders.update((list) => list.filter((it) => it.key !== k));
                          }}
                        />
                      </View>
                    )}
                  </Each>

                  <View class="self-start">
                    <SipButton
                      size="xs"
                      variant="secondary"
                      icon={Plus}
                      label={t("mcpClients.addHeader")}
                      onPress={() => {
                        formHeadersDirty.set(true);
                        formClearHeaders.set(false);
                        const key = headerSeq++;
                        formHeaders.update((list) => [...list, { key, name: "", value: "" }]);
                      }}
                    />
                  </View>
                </View>
              </View>
            </If>
          </View>

          <If when={Boolean(formError())}>
            <Text class="text-[12px] text-red-600 dark:text-red-400">{formError()}</Text>
          </If>

          <If when={Boolean(formTestResult())}>
            <View
              class={
                formTestResult()?.ok
                  ? "rounded-lg border border-emerald-200/80 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/25 px-3 py-2"
                  : "rounded-lg border border-red-200/80 dark:border-red-900/60 bg-red-50/40 dark:bg-red-950/25 px-3 py-2"
              }
            >
              <Text
                class={
                  formTestResult()?.ok
                    ? "text-[12px] text-emerald-700 dark:text-emerald-400"
                    : "text-[12px] text-red-600 dark:text-red-400"
                }
              >
                {formTestResult()?.text}
              </Text>
            </View>
          </If>
            </View>
          </Scroll>
        </SipDialog>
      </If>

      {/* Delete confirmation dialog */}
      <If when={Boolean(deleteTarget())}>
        <SipDialog
          open={() => Boolean(deleteTarget())}
          closeDisabled={deleting}
          onClose={() => {
            if (!deleting()) deleteTarget.set(null);
          }}
          title={t("mcpClients.deleteTitle")}
          subtitle={t("mcpClients.deleteDesc", { name: deleteTarget()?.name ?? "" })}
          size="sm"
          bodyClass="px-5 py-2"
          footerRight={
            <>
              <SipButton
                size="sm"
                variant="ghost"
                label={t("mcpClients.cancel")}
                disabled={deleting}
                onPress={() => deleteTarget.set(null)}
              />
              <SipButton
                testID="mcp-client-delete-confirm-btn"
                size="sm"
                variant="primary"
                label={t("mcpClients.deleteConfirm")}
                loading={deleting}
                onPress={() => void confirmDelete()}
              />
            </>
          }
        >
          <View />
        </SipDialog>
      </If>
    </View>
  );
}
