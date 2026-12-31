/**
 * [INPUT]: depends on expect, open, test from "nsh/test", SIP_THEMES/DEFAULT_SIP_THEME_ID from ../src/utils/tokens
 * [OUTPUT]: verifies the 4 four-character UI themes (default 霜银琥珀), Settings appearance/theme switching, and Sidebar Light/Dark quick toggle
 * [POS]: Automated regression suite for Sip multi-theme & Light/Dark appearance system
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import { DEFAULT_SIP_THEME_ID, normalizeSipThemeId, SIP_THEMES } from "../src/utils/tokens";

test("4 套四字界面主题命名互异，默认启用霜银琥珀", () => {
  expect(DEFAULT_SIP_THEME_ID).toBe("frost-amber");
  expect(SIP_THEMES.length).toBe(4);
  expect(SIP_THEMES.map((t) => t.name)).toEqual([
    "霜银琥珀",
    "素纸纯墨",
    "云石深靛",
    "骨瓷朱印",
  ]);
  for (const t of SIP_THEMES) {
    expect(Array.from(t.name).length).toBe(4);
  }
  const allChars = SIP_THEMES.flatMap((t) => Array.from(t.name));
  expect(new Set(allChars).size).toBe(16);
});

test("旧配色回退到琥珀，文章纸色独立于界面与深色模式", () => {
  expect(normalizeSipThemeId("celadon-rain")).toBe("frost-amber");
  expect(SIP_THEMES.map(t => t.light.article)).toEqual(["#FAF9F6", "#FFFFFF", "#F4F6FB", "#F8F3EA"]);
  expect(SIP_THEMES[0].light.paper).toBe("#FFFFFF");
  for (const t of SIP_THEMES) {
    expect(t.dark.article).toBe(t.dark.paper);
    for (const mode of ["light", "dark"] as const) {
      expect(t.nshTheme.cssVars?.[mode]?.["sip-article"]).toBe(t[mode].article);
    }
  }
});

test("默认信息流与精读纸色分开，切到深色不留白底", async () => {
  using app = await open("./ReaderScale.tsx", {
    clock: {}, locale: "zh-CN", platform: "macos", width: 1380, height: 860,
    storage: { "audit.size": "12", "audit.long": "1" },
  });
  await app.waitFor("id:article-document");
  const color = (id: string) => app.viewStyle("id:" + id)?.backgroundColor?.toUpperCase();
  expect(color("stream-column")).toBe("#FFFFFFFF");
  expect(color("article-scroll")).toBe("#FAF9F6FF");
  await app.setColorScheme("dark");
  expect(color("article-scroll")).toBe("#0F1115FF");
});

test("每套主题都提供独立于正文与侧栏的极淡伴读底色 sip-companion", () => {
  const hexRe = /^#[0-9A-Fa-f]{6}$/;
  for (const t of SIP_THEMES) {
    for (const mode of ["light", "dark"] as const) {
      const p = t[mode];
      expect(hexRe.test(p.companion)).toBe(true);
      expect(p.companion.toLowerCase()).not.toBe(p.paper.toLowerCase());
      expect(p.companion.toLowerCase()).not.toBe(p.list.toLowerCase());
      expect(t.nshTheme.cssVars?.[mode]?.["sip-companion"]).toBe(p.companion);
    }
  }
});

test("设置页支持切换 4 套界面主题与浅色/深色/跟随系统，侧栏支持一键切换明暗", async () => {
  using app = await open("./Subscriptions.tsx", { locale: "zh-CN" });
  await app.setViewport(1380, 860);

  await app.waitFor("id:sidebar-color-mode-btn");
  await app.press("text:设置");
  await app.waitFor("id:settings-nav-appearance");
  await app.press("id:settings-nav-appearance");
  await app.waitFor("id:settings-appearance-card");
  await app.waitFor("text:外观与主题");

  for (const t of SIP_THEMES) {
    expect(app.shows(`text:${t.name}`)).toBe(true);
  }

  // Ensure baseline starts clean on default theme + system mode even if test storage had prior state
  await app.press("id:theme-card-frost-amber");
  await app.press("id:appearance-mode-system");
  await app.waitFor("text:· 霜银琥珀 · 跟随系统（浅色）");

  await app.press("id:theme-card-pure-ink");
  await app.waitFor("text:· 素纸纯墨 · 跟随系统（浅色）");

  await app.press("id:theme-card-cloud-indigo");
  await app.waitFor("text:· 云石深靛 · 跟随系统（浅色）");

  await app.press("id:appearance-mode-dark");
  await app.waitFor("text:· 云石深靛 · 深色");

  await app.press("id:appearance-mode-light");
  await app.waitFor("text:· 云石深靛 · 浅色");

  await app.press("id:sidebar-color-mode-btn");
  await app.waitFor("text:· 云石深靛 · 深色");

  // Collapsed 80px rail accommodates macOS traffic lights cleanly and exposes color-mode toggle
  await app.press("id:sidebar-collapse-btn");
  await app.waitFor("id:sidebar-expand-btn");
  await app.waitFor("id:sidebar-collapsed-color-mode-btn");
  await app.press("id:sidebar-collapsed-color-mode-btn");
  await app.waitFor("text:· 云石深靛 · 浅色");
  await app.press("id:sidebar-expand-btn");
  await app.waitFor("id:sidebar-collapse-btn");

  await app.press("id:appearance-mode-system");
  await app.waitFor("text:· 云石深靛 · 跟随系统（浅色）");

  await app.press("id:theme-card-frost-amber");
  await app.waitFor("text:· 霜银琥珀 · 跟随系统（浅色）");
});
