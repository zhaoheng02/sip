/**
 * [INPUT]: Renders SettingsMcpClientsCard in isolation and mocks sipApi MCP client methods via SipEngine or SettingsRedesign harness.
 * [OUTPUT]: Verifies preset definitions (Notion, GitHub, Composio, Renoise, Custom) and UI flows (create, preset prefill, toggle, edit secret masking, delete).
 * [POS]: Headless NSH UI test for external remote MCP client settings.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import { MCP_CLIENT_PRESETS } from "../src/components/SettingsMcpClientsCard";

test("预设清单包含 Notion、GitHub、Composio、Renoise 与自定义", () => {
  expect(MCP_CLIENT_PRESETS.map((p) => p.id)).toEqual([
    "notion",
    "github",
    "composio",
    "renoise",
    "custom",
  ]);
  expect(MCP_CLIENT_PRESETS.find((p) => p.id === "notion")?.url).toBe("https://mcp.notion.com/mcp");
  expect(MCP_CLIENT_PRESETS.find((p) => p.id === "github")?.url).toBe("https://api.githubcopilot.com/mcp/");
  expect(MCP_CLIENT_PRESETS.find((p) => p.id === "renoise")?.url).toBe("https://renoise.ai/api/public/mcp");
  expect(MCP_CLIENT_PRESETS.find((p) => p.id === "composio")?.url).toBe("");
  expect(MCP_CLIENT_PRESETS.find((p) => p.id === "custom")?.url).toBe("");
});

test("外部 MCP 卡片支持预设预填、新增、启停、编辑密钥脱敏与删除确认", async () => {
  using app = await open("./McpClientsSettingsFixture.tsx", { locale: "zh-CN" });
  await app.setViewport(1080, 760);

  // Empty state exposes all 5 presets.
  await app.waitFor("id:settings-target-mcp-clients");
  await app.waitFor("id:mcp-client-preset-notion");
  await app.waitFor("id:mcp-client-preset-github");
  await app.waitFor("id:mcp-client-preset-composio");
  await app.waitFor("id:mcp-client-preset-renoise");
  await app.waitFor("id:mcp-client-preset-custom");

  // Clicking Notion opens dialog pre-filled with official URL and Save & Authorize.
  await app.press("id:mcp-client-preset-notion");
  await app.waitFor("id:mcp-client-name-input");
  await app.waitFor("id:mcp-client-save-auth-btn");
  await app.waitFor("id:mcp-client-test-btn");

  // Switch preset to Renoise inside dialog, expand advanced options, test connection, then save.
  await app.press("id:mcp-dialog-preset-renoise");
  await app.press("id:mcp-client-advanced-toggle");
  await app.waitFor("id:mcp-client-oauth-client-id-input");
  await app.press("id:mcp-client-test-btn");
  await app.waitFor("text:连接成功 · 发现 3 个工具");
  await app.press("id:mcp-client-save-btn");

  // Row renders after save, toggle switches it to disabled and back.
  await app.waitFor("id:mcp-client-row-mcp_renoise");
  expect(app.shows("text:Renoise")).toBe(true);
  await app.press("id:mcp-client-toggle-mcp_renoise");
  await app.waitFor("text:已停用");
  await app.press("id:mcp-client-toggle-mcp_renoise");

  // Add GitHub with a Bearer token and verify editing shows the masked saved state.
  await app.press("id:mcp-clients-add-btn");
  await app.waitFor("id:mcp-dialog-preset-github");
  await app.press("id:mcp-dialog-preset-github");
  await app.type("id:mcp-client-token-field-input", "ghp_secret_demo_token");
  await app.press("id:mcp-client-save-btn");
  await app.waitFor("id:mcp-client-row-mcp_github");
  await app.press("id:mcp-client-edit-mcp_github");
  await app.waitFor("id:mcp-client-token-field-change");
  await app.press("text:取消");

  // Delete Renoise through custom SipDialog confirmation.
  await app.press("id:mcp-client-delete-mcp_renoise");
  await app.waitFor("id:mcp-client-delete-confirm-btn");
  await app.press("id:mcp-client-delete-confirm-btn");
  await app.waitFor("id:mcp-client-row-mcp_github");
  // Wait briefly for dialog close & state update
  for (let i = 0; i < 20 && app.shows("id:mcp-client-row-mcp_renoise"); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(app.shows("id:mcp-client-row-mcp_renoise")).toBe(false);
});
