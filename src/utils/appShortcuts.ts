/**
 * [INPUT]: KeyEvent from NSH, SipSettings, and global shortcut normalization/formatting helpers.
 * [OUTPUT]: exports AppShortcutActionId, APP_SHORTCUT_DEFS, resolveAppShortcuts, areAppShortcutsAtDefault, findAppShortcutConflict, isSelectionShortcutCombo, isReadingShortcutCombo, buildAppShortcutsPatch, keyEventToAppShortcut, and isSelectionScopedShortcut.
 * [POS]: Customizable in-app reading, TOC, and selection shortcut registry shared by SipShell, ArticleReader, SettingsShortcutsPanel, and unit tests.
 * [PROTOCOL]: Update this header on change, then check ../GEMINI.md
 */
import type { KeyEvent } from "nsh";
import type { SipSettings } from "../types";
import type { t } from "./i18n";
import { type KeyCaptureResult, normalizeShortcut } from "./globalShortcuts";

type TranslationKey = Parameters<typeof t>[0];

export type AppShortcutActionId =
  | "toggleToc"
  | "prevHeading"
  | "nextHeading"
  | "scrollTop"
  | "scrollBottom"
  | "selectionHighlight"
  | "selectionNote"
  | "selectionAskAi"
  | "toggleBilingual"
  | "toggleBookmark"
  | "toggleRead"
  | "readAloud"
  | "toggleSidebar"
  | "toggleCompanion";

export type AppShortcutCategory = "toc" | "selection" | "reading";

export interface AppShortcutDef {
  id: AppShortcutActionId;
  category: AppShortcutCategory;
  defaultShortcut: string;
  selectionScoped?: boolean;
  titleKey: TranslationKey;
  descKey: TranslationKey;
}

export const APP_SHORTCUT_DEFS: readonly AppShortcutDef[] = [
  {
    id: "toggleToc",
    category: "toc",
    defaultShortcut: "shift+o",
    titleKey: "appShortcuts.toggleToc",
    descKey: "appShortcuts.toggleTocDesc",
  },
  {
    id: "prevHeading",
    category: "toc",
    defaultShortcut: "alt+up",
    titleKey: "appShortcuts.prevHeading",
    descKey: "appShortcuts.prevHeadingDesc",
  },
  {
    id: "nextHeading",
    category: "toc",
    defaultShortcut: "alt+down",
    titleKey: "appShortcuts.nextHeading",
    descKey: "appShortcuts.nextHeadingDesc",
  },
  {
    id: "scrollTop",
    category: "toc",
    defaultShortcut: "home",
    titleKey: "appShortcuts.scrollTop",
    descKey: "appShortcuts.scrollTopDesc",
  },
  {
    id: "scrollBottom",
    category: "toc",
    defaultShortcut: "end",
    titleKey: "appShortcuts.scrollBottom",
    descKey: "appShortcuts.scrollBottomDesc",
  },
  {
    id: "selectionHighlight",
    category: "selection",
    defaultShortcut: "h",
    selectionScoped: true,
    titleKey: "appShortcuts.selectionHighlight",
    descKey: "appShortcuts.selectionHighlightDesc",
  },
  {
    id: "selectionNote",
    category: "selection",
    defaultShortcut: "n",
    selectionScoped: true,
    titleKey: "appShortcuts.selectionNote",
    descKey: "appShortcuts.selectionNoteDesc",
  },
  {
    id: "selectionAskAi",
    category: "selection",
    defaultShortcut: "a",
    selectionScoped: true,
    titleKey: "appShortcuts.selectionAskAi",
    descKey: "appShortcuts.selectionAskAiDesc",
  },
  {
    id: "toggleBilingual",
    category: "reading",
    defaultShortcut: "t",
    titleKey: "appShortcuts.toggleBilingual",
    descKey: "appShortcuts.toggleBilingualDesc",
  },
  {
    id: "toggleBookmark",
    category: "reading",
    defaultShortcut: "s",
    titleKey: "appShortcuts.toggleBookmark",
    descKey: "appShortcuts.toggleBookmarkDesc",
  },
  {
    id: "toggleRead",
    category: "reading",
    defaultShortcut: "m",
    titleKey: "appShortcuts.toggleRead",
    descKey: "appShortcuts.toggleReadDesc",
  },
  {
    id: "readAloud",
    category: "reading",
    defaultShortcut: "r",
    titleKey: "appShortcuts.readAloud",
    descKey: "appShortcuts.readAloudDesc",
  },
  {
    id: "toggleSidebar",
    category: "reading",
    defaultShortcut: "[",
    titleKey: "appShortcuts.toggleSidebar",
    descKey: "appShortcuts.toggleSidebarDesc",
  },
  {
    id: "toggleCompanion",
    category: "reading",
    defaultShortcut: "]",
    titleKey: "appShortcuts.toggleCompanion",
    descKey: "appShortcuts.toggleCompanionDesc",
  },
];

const DEF_MAP: Record<AppShortcutActionId, AppShortcutDef> = APP_SHORTCUT_DEFS.reduce(
  (acc, def) => {
    acc[def.id] = def;
    return acc;
  },
  {} as Record<AppShortcutActionId, AppShortcutDef>
);

const MODIFIER_KEYS = new Set([
  "meta",
  "os",
  "super",
  "command",
  "control",
  "ctrl",
  "alt",
  "option",
  "altgraph",
  "shift",
  "capslock",
  "numlock",
  "scrolllock",
  "fn",
  "fnlock",
]);

const SPECIAL_KEY_MAP: Record<string, string> = {
  " ": "space",
  spacebar: "space",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  pageup: "pageup",
  pagedown: "pagedown",
  home: "home",
  end: "end",
  enter: "enter",
  return: "enter",
  tab: "tab",
  bracketleft: "[",
  bracketright: "]",
  equal: "=",
  minus: "-",
  comma: ",",
  period: ".",
  slash: "/",
};

export function isSelectionScopedShortcut(id: AppShortcutActionId): boolean {
  return Boolean(DEF_MAP[id]?.selectionScoped);
}

export function resolveAppShortcuts(
  settings: Pick<SipSettings, "appShortcuts"> | null | undefined
): Record<AppShortcutActionId, string> {
  const custom = settings?.appShortcuts ?? {};
  const out = {} as Record<AppShortcutActionId, string>;
  for (const def of APP_SHORTCUT_DEFS) {
    const raw = custom[def.id];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      out[def.id] = trimmed === "" ? "" : normalizeShortcut(trimmed);
    } else {
      out[def.id] = normalizeShortcut(def.defaultShortcut);
    }
  }
  return out;
}

export function areAppShortcutsAtDefault(
  settings: Pick<SipSettings, "appShortcuts"> | null | undefined
): boolean {
  const resolved = resolveAppShortcuts(settings);
  return APP_SHORTCUT_DEFS.every(
    (def) => resolved[def.id] === normalizeShortcut(def.defaultShortcut)
  );
}

export function findAppShortcutConflict(
  resolved: Record<AppShortcutActionId, string>,
  id: AppShortcutActionId,
  candidate: string
): AppShortcutActionId | null {
  const norm = normalizeShortcut(candidate);
  if (!norm) return null;
  const targetScoped = isSelectionScopedShortcut(id);
  for (const def of APP_SHORTCUT_DEFS) {
    if (def.id === id) continue;
    // Allow selection-scoped actions to share keys with global reading actions only if explicitly different scope.
    if (isSelectionScopedShortcut(def.id) !== targetScoped) continue;
    if (resolved[def.id] === norm) return def.id;
  }
  return null;
}

export function isSelectionShortcutCombo(
  resolved: Record<AppShortcutActionId, string>,
  combo: string | null | undefined
): boolean {
  const norm = normalizeShortcut(combo);
  if (!norm) return false;
  return APP_SHORTCUT_DEFS.some(
    (def) => def.selectionScoped && resolved[def.id] === norm
  );
}

export function isReadingShortcutCombo(
  resolved: Record<AppShortcutActionId, string>,
  combo: string | null | undefined
): boolean {
  const norm = normalizeShortcut(combo);
  if (!norm) return false;
  return APP_SHORTCUT_DEFS.some(
    (def) => !def.selectionScoped && resolved[def.id] === norm
  );
}

export function buildAppShortcutsPatch(
  settings: Pick<SipSettings, "appShortcuts"> | null | undefined,
  overrides: Partial<Record<AppShortcutActionId, string>>
): Partial<SipSettings> {
  const next: Partial<Record<string, string>> = { ...(settings?.appShortcuts ?? {}) };
  for (const [k, v] of Object.entries(overrides)) {
    if (typeof v !== "string") continue;
    const def = DEF_MAP[k as AppShortcutActionId];
    if (!def) continue;
    const trimmed = v.trim();
    const normalized = trimmed === "" ? "" : normalizeShortcut(trimmed);
    if (normalized === normalizeShortcut(def.defaultShortcut)) {
      delete next[k];
    } else {
      next[k] = normalized;
    }
  }
  return { appShortcuts: next };
}

export function keyEventToAppShortcut(e: KeyEvent): KeyCaptureResult {
  const rawKey = e.key || "";
  // Keep the literal Space key distinct from blank/invalid keys before trimming.
  const lower = (rawKey === " " ? " " : rawKey.trim()).toLowerCase();
  const modsObj = e.modifiers ?? { control: false, alt: false, shift: false, platform: false };
  const hasMod = Boolean(modsObj.control || modsObj.alt || modsObj.shift || modsObj.platform);
  if (!lower) return { kind: "ignore" };
  if (lower === "escape" || lower === "esc") return { kind: "cancel" };
  if ((lower === "backspace" || lower === "delete") && !hasMod) {
    return { kind: "clear" };
  }
  if (MODIFIER_KEYS.has(lower)) return { kind: "ignore" };

  let key = SPECIAL_KEY_MAP[lower] ?? lower;
  if (key.length === 1 && key >= "a" && key <= "z") {
    // Keep lowercase letter token for NSH keymap.
  } else if (e.code) {
    const code = e.code.toLowerCase();
    if (code === "bracketleft") key = "[";
    else if (code === "bracketright") key = "]";
    else if (code.startsWith("key") && code.length === 4) key = code.slice(3);
    else if (code.startsWith("digit") && code.length === 6) key = code.slice(5);
  }

  const mods: string[] = [];
  if (modsObj.platform) mods.push("mod");
  else if (modsObj.control) mods.push("ctrl");
  if (modsObj.alt) mods.push("alt");
  if (modsObj.shift) mods.push("shift");

  const combo = normalizeShortcut([...mods, key].join("+"));
  if (!combo) return { kind: "invalid", reason: "无效按键" };
  return { kind: "shortcut", shortcut: combo };
}
