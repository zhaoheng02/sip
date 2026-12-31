/**
 * [INPUT]: Uses deterministic synthetic highlight and installed exporter plugin state.
 * [OUTPUT]: Isolated fixture verifying HighlightActions single-highlight export across 0, 1, and 2+ enabled exporters.
 * [POS]: Test fixture in tests/
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import { HighlightActions } from "../src/components/HighlightActions";
import { installedPlugins, pluginSafeMode } from "../src/store/pluginStore";
import type { HighlightItem, InstalledPluginV2 } from "../src/types";
import { applySipUiLanguage } from "../src/utils/i18n";
import { applySipAppearance } from "../src/utils/tokens";

applySipAppearance();
applySipUiLanguage("zh-CN");
pluginSafeMode.set({ safeMode: false, consentedAt: 1 });
installedPlugins.set([]);

const sampleHighlight: HighlightItem = {
  id: "hl-1",
  sourceKind: "article",
  sourceId: "art-1",
  sourceTitle: "Test Article",
  sourceAuthor: "Author",
  sourceUrl: "https://example.com/article",
  quoteOrig: "A crisp original quote.",
  quoteZh: "一句清晰的译文。",
  note: "测试批注",
  tags: ["测试"],
  color: "amber",
  anchorJson: "",
  timestampSec: null,
  timeLabel: "",
  createdAt: 1,
};

function makeExporter(id: string, name: string, settings: Record<string, unknown> = {}): InstalledPluginV2 {
  return {
    manifest: {
      schemaVersion: 2,
      id,
      name,
      tagline: "",
      description: "",
      version: "1.1.0",
      author: "test",
      license: "MIT",
      homepage: "",
      repository: "",
      category: "export",
      runtime: "js-sandbox",
      entry: "main.js",
      capabilities: ["exporter"],
      exportTargets: ["article", "highlight", "highlights_batch", "book_notes"],
      mobileCompatible: true,
      tags: [],
      permissions: { domains: ["*"], localNetwork: false, fs: "none", secrets: [], dataScopes: ["highlight"] },
      settingsSchema: [],
      hookEvents: [],
    },
    enabled: true,
    installedAt: 1,
    updatedAt: 1,
    sourceKind: "url",
    sourceRef: "",
    sha256: "",
    hasUpdate: false,
    settings,
    configuredSecrets: [],
  };
}

const lastCall = signal("none");
sipApi.runPluginExport = async (payload) => {
  lastCall.set(`${payload.pluginId}:${payload.targetKind}:${payload.targetId ?? ""}`);
  return { ok: true, data: { ok: true, message: `已推送到 ${payload.pluginId}` }, logs: [], elapsedMs: 1 };
};

mount(() => (
  <Window id="main" title="Highlight Single Export">
    <View class="flex-1 p-6 gap-4 bg-background">
      <View class="flex-row gap-2">
        <View testID="mode-0" role="button" onPress={() => installedPlugins.set([])}>
          <Text>0 exporters</Text>
        </View>
        <View testID="mode-1" role="button" onPress={() => {
          lastCall.set("none");
          installedPlugins.set([makeExporter("webhook-pusher", "Webhook 推送")]);
        }}>
          <Text>1 exporter</Text>
        </View>
        <View testID="mode-2" role="button" onPress={() => {
          lastCall.set("none");
          installedPlugins.set([
            makeExporter("webhook-pusher", "Webhook 推送"),
            makeExporter("notion-exporter", "Notion 导出器", { _sidebarName: "Notion" }),
          ]);
        }}>
          <Text>2 exporters</Text>
        </View>
      </View>
      <Text testID="export-call-result">{lastCall()}</Text>
      <View class="rounded-xl border border-border bg-card p-4">
        <HighlightActions
          item={() => sampleHighlight}
          note={() => sampleHighlight.note}
          isDocument={() => false}
          onOpen={async () => {}}
        />
      </View>
    </View>
  </Window>
));
