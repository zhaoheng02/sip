import { describe, expect, test } from "nsh/test";
import { splitAiArtifactSegments } from "../src/utils/aiArtifacts";
import { parseAudioArtifactBlock } from "../src/utils/audioArtifacts";
import { formatCleanCopyText } from "../src/utils/chatInteractions";
import { formatFileSize, parseFileArtifactBlock } from "../src/utils/fileArtifacts";
import {
  buildMcpAppCsp,
  buildMcpAppHostShellHtml,
  buildMcpHostContext,
  MCP_APP_PROTOCOL_VERSION,
  parseMcpAppArtifactBlock,
} from "../src/utils/mcpAppBridge";

describe("MCP Media & Apps utils", () => {
  test("parses multi-version sip-audio artifact block and strips it from copy text", () => {
    const raw = JSON.stringify({
      id: "aud-1",
      title: "Renoise · 2 个音频版本",
      provider: "Renoise",
      model: "show_result",
      tracks: [
        {
          id: "t1",
          title: "夜航 v1",
          audioUrl: "file:///tmp/v1.mp3",
          localPath: "/tmp/v1.mp3",
          durationSec: 128,
          ext: "mp3",
          lyrics: "星光落在窗台",
        },
        {
          id: "t2",
          title: "夜航 v2",
          audioUrl: "https://cdn.example.com/v2.mp3",
          durationSec: 134,
          ext: "mp3",
        },
      ],
    });
    const parsed = parseAudioArtifactBlock(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.tracks.length).toBe(2);
    expect(parsed?.tracks[0]?.lyrics).toBe("星光落在窗台");

    const md = `已经为你生成好啦。\n\n\`\`\`sip-audio\n${raw}\n\`\`\``;
    const segs = splitAiArtifactSegments(md, false);
    expect(segs.length).toBe(2);
    expect(segs[1]?.kind).toBe("artifact");
    if (segs[1]?.kind === "artifact") {
      expect(segs[1].artifact.kind).toBe("audio");
      expect(segs[1].artifact.audio?.tracks.length).toBe(2);
    }
    expect(formatCleanCopyText(md)).toBe("已经为你生成好啦。");
  });

  test("parses sip-file artifact block and formats sizes", () => {
    const raw = JSON.stringify({
      id: "file-1",
      name: "demo.pdf",
      fileUrl: "file:///tmp/demo.pdf",
      localPath: "/tmp/demo.pdf",
      sizeBytes: 2_457_600,
      ext: "pdf",
      provider: "Drive",
    });
    const f = parseFileArtifactBlock(raw);
    expect(f?.name).toBe("demo.pdf");
    expect(f?.ext).toBe("PDF");
    expect(formatFileSize(f?.sizeBytes)).toBe("2.3 MB");

    const segs = splitAiArtifactSegments(`\`\`\`sip-file\n${raw}\n\`\`\``, false);
    expect(segs.length).toBe(1);
    expect(segs[0]?.kind).toBe("artifact");
    if (segs[0]?.kind === "artifact") {
      expect(segs[0].artifact.kind).toBe("file");
    }
  });

  test("parses sip-mcp-app block and builds strict CSP + sandbox shell", () => {
    expect(MCP_APP_PROTOCOL_VERSION).toBe("2026-01-26");
    const raw = JSON.stringify({
      id: "mcp-1",
      serverId: "mcp_renoise",
      serverName: "Renoise",
      toolName: "show_result",
      title: "Renoise · show_result",
      resourceUri: "ui://renoise/player.html",
      toolInput: { items: [{ taskId: 1046846 }] },
      toolResult: { structuredContent: { ok: true } },
    });
    const parsed = parseMcpAppArtifactBlock(raw);
    expect(parsed?.serverId).toBe("mcp_renoise");
    expect(parsed?.resourceUri).toBe("ui://renoise/player.html");

    const csp = buildMcpAppCsp(
      {
        connectDomains: ["https://api.renoise.ai", "evil.com; script-src *"],
        resourceDomains: ["cdn.renoise.ai"],
      },
      "https://renoise.ai"
    );
    expect(csp).toContain("connect-src 'self' data: blob: https://renoise.ai https://api.renoise.ai");
    expect(csp).toContain("https://cdn.renoise.ai");
    expect(csp).not.toContain("evil.com");
    expect(csp).not.toContain("script-src *");

    const shell = buildMcpAppHostShellHtml({
      appHtml: "<html><head></head><body><div>Hello</div><script>window.ok=1</script></body></html>",
      cspMeta: { connectDomains: ["https://api.renoise.ai"] },
      serverOrigin: "https://renoise.ai",
      isDark: true,
    });
    expect(shell).toContain('sandbox="allow-scripts allow-forms allow-downloads allow-popups-to-escape-sandbox"');
    expect(shell).toContain("Content-Security-Policy");
    expect(shell).toContain("__sipMcpBridge");
    expect(shell).toContain("frame.srcdoc");
    expect(shell).toContain('typeof raw === "string"');
    expect(shell).toContain("JSON.parse(raw)");

    const clean = formatCleanCopyText(`结果如下：\n\`\`\`sip-mcp-app\n${raw}\n\`\`\``);
    expect(clean).toBe("结果如下：");
  });

  test("holds back partial sip-audio/sip-file/sip-mcp-app fence header during streaming", () => {
    expect(splitAiArtifactSegments("请稍等\n```sip-a", true)).toEqual([
      { kind: "text", content: "请稍等" },
    ]);
    expect(splitAiArtifactSegments("请稍等\n```sip-m", true)).toEqual([
      { kind: "text", content: "请稍等" },
    ]);
    expect(splitAiArtifactSegments("请稍等\n```sip-f", true)).toEqual([
      { kind: "text", content: "请稍等" },
    ]);
  });

  test("buildMcpHostContext only emits SEP-1865 allowed style variable keys", () => {
    const ctx = buildMcpHostContext({
      isDark: false,
      palette: {
        paper: "#fff",
        article: "#fff",
        companion: "#fafafa",
        list: "#f5f5f7",
        card: "#ffffff",
        border: "#eaeef4",
        ink: "#14161a",
        muted: "#545b68",
        accentText: "#b44508",
        accentDot: "#d96814",
        btnBg: "#14161a",
        btnFg: "#ffffff",
      } as any,
      displayMode: "inline",
      locale: "zh-CN",
      width: 480,
      height: 360,
    });
    const styles = (ctx.styles as { variables: Record<string, string> }).variables;
    const allowed = new Set([
      "--color-background-primary",
      "--color-background-secondary",
      "--color-text-primary",
      "--color-text-secondary",
      "--color-border-primary",
      "--color-ring-primary",
    ]);
    expect(Object.keys(styles).every((k) => allowed.has(k))).toBe(true);
    expect(styles["--color-accent"]).toBeUndefined();
    expect(styles["--color-ring-primary"]).toBe("#b44508");
  });
});
