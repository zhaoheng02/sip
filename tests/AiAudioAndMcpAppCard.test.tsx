import { open, test } from "nsh/test";

const launch = () =>
  open("./AiAudioAndMcpAppCard.tsx", {
    platform: "macos",
    locale: "zh-CN",
    width: 640,
    height: 520,
  });

test("renders multi-version audio card, switches tracks, cycles rate, toggles lyrics", async () => {
  const app = await launch();
  await app.waitFor("id:ai-audio-card");
  await app.waitFor("text:夜航 版本 A");
  await app.waitFor("text:版本 1");
  await app.waitFor("text:版本 2");

  // Toggle lyrics
  await app.press("id:ai-audio-lyrics-toggle");
  await app.waitFor("text:穿过晚风去往海边");

  // Open rate menu and pick 1.25×
  await app.press("id:ai-audio-rate-btn");
  await app.waitFor("text:1.25×");
  await app.press("text:1.25×");
  await app.waitFor("text:1.25×");

  // Switch to version 2
  await app.press("id:ai-audio-version-1");
  await app.waitFor("text:夜航 版本 B");
  await app.waitFor("id:ai-audio-download-btn");
  await app.waitFor("id:ai-audio-reveal-btn");
});

test("renders downloadable file card with size, extension, and reveal button", async () => {
  const app = await launch();
  await app.waitFor("id:ai-file-card");
  await app.waitFor("text:project-report.pdf");
  await app.waitFor("text:PDF");
  await app.waitFor("text:1.5 MB · Drive");
  await app.waitFor("id:ai-file-download-btn");
  await app.waitFor("id:ai-file-reveal-btn");
});
