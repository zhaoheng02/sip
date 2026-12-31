/**
 * [INPUT]: desktopPlatform 统一系统识别。uiTypography 提供界面中英混排字体栈与缩放。depends on colorScheme, setColorScheme, setFontScale, setTheme, signal, type Theme from "nsh"
 * [OUTPUT]: article 区分文章纸色和界面底色。 exports 4 built-in 4-char UI themes (SIP_THEMES, default 霜银琥珀 frost-amber), SipThemeId, SipColorMode, applySipAppearance, reactive currentThemeId/currentColorMode/currentUiTypography/activeThemePalette, reactive SIP_ACCENT, `sip-companion` whisper-faint companion surface token, SIP_LAYOUT geometry tokens (including COLLAPSED_RAIL_W: 80), and SIP_BACKDROP vibrancy presets
 * [POS]: Single source of truth for Sip's multi-theme color system, Light/Dark appearance switching, cross-column baseline geometry, and macOS vibrancy
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { colorScheme, setColorScheme, setFontScale, setTheme, signal, type Theme } from "nsh";
import { isWindowsPlatform } from "./desktopPlatform";
import {
  DEFAULT_UI_TYPOGRAPHY,
  normalizeUiTypography,
  resolveUiFontStacks,
  WINDOWS_UI_FONT_MONO,
  WINDOWS_UI_FONT_SANS,
  type SipUiTypography,
} from "./uiTypography";

export { WINDOWS_UI_FONT_MONO, WINDOWS_UI_FONT_SANS };

const isWindows = isWindowsPlatform();

export type SipThemeId =
  | "frost-amber"
  | "pure-ink"
  | "cloud-indigo"
  | "bone-seal";

export type SipColorMode = "system" | "light" | "dark";

export const DEFAULT_SIP_THEME_ID: SipThemeId = "frost-amber";
export const DEFAULT_SIP_COLOR_MODE: SipColorMode = "system";

export interface SipThemePalette {
  paper: string;
  article: string;
  companion: string;
  list: string;
  card: string;
  border: string;
  ink: string;
  muted: string;
  accentText: string;
  accentDot: string;
  btnBg: string;
  btnFg: string;
}

export interface SipThemePreset {
  id: SipThemeId;
  name: string;
  subtitle: string;
  description: string;
  isDefault?: boolean;
  light: SipThemePalette;
  dark: SipThemePalette;
  nshTheme: Theme;
}

function mapPaletteToCssVars(p: SipThemePalette, isDark: boolean): Record<string, string> {
  return {
    background: p.paper,
    foreground: p.ink,
    card: isDark ? p.list : p.paper,
    "card-foreground": p.ink,
    popover: isDark ? p.card : p.paper,
    "popover-foreground": p.ink,
    primary: p.btnBg,
    "primary-foreground": p.btnFg,
    secondary: p.list,
    "secondary-foreground": p.ink,
    muted: p.card,
    "muted-foreground": p.muted,
    accent: p.card,
    "accent-foreground": p.ink,
    border: p.border,
    input: p.border,
    ring: p.accentDot,
    sidebar: p.list,
    "sidebar-foreground": p.ink,
    "sidebar-primary": p.accentText,
    "sidebar-primary-foreground": p.btnFg,
    "sidebar-accent": p.card,
    "sidebar-accent-foreground": p.ink,
    "sidebar-border": p.border,
    "sidebar-ring": p.accentDot,
    "sip-accent": p.accentText,
    "sip-dot": p.accentDot,
    "sip-article": p.article,
    "sip-companion": p.companion,
  };
}

export function buildNshTheme(
  light: SipThemePalette,
  dark: SipThemePalette,
  uiTypo?: SipUiTypography
): Theme {
  const stacks = resolveUiFontStacks(uiTypo ?? DEFAULT_UI_TYPOGRAPHY);
  const themeVars: Record<string, string> = {};
  if (stacks.sans) themeVars["font-sans"] = stacks.sans;
  if (stacks.mono) themeVars["font-mono"] = stacks.mono;
  return {
    cssVars: {
      ...(Object.keys(themeVars).length > 0 ? { theme: themeVars } : {}),
      light: mapPaletteToCssVars(light, false),
      dark: mapPaletteToCssVars(dark, true),
    },
  };
}

function definePreset(
  spec: Omit<SipThemePreset, "nshTheme">
): SipThemePreset {
  return {
    ...spec,
    nshTheme: buildNshTheme(spec.light, spec.dark),
  };
}

export const SIP_THEMES: readonly SipThemePreset[] = [
  definePreset({
    id: "frost-amber",
    name: "霜银琥珀",
    subtitle: "Cool Zinc · Amber",
    description: "银灰侧栏，琥珀色标记。文章默认用淡暖白。",
    isDefault: true,
    light: {
      paper: "#FFFFFF",
      article: "#FAF9F6",
      companion: "#FAFAFB",
      list: "#F5F5F7",
      card: "#EFF1F5",
      border: "#EAEEF4",
      ink: "#14161A",
      muted: "#545B68",
      accentText: "#B44508",
      accentDot: "#D96814",
      btnBg: "#14161A",
      btnFg: "#FFFFFF",
    },
    dark: {
      paper: "#0F1115",
      article: "#0F1115",
      companion: "#12151A",
      list: "#15181E",
      card: "#1C2028",
      border: "#232833",
      ink: "#F1F3F7",
      muted: "#949DAA",
      accentText: "#F59E56",
      accentDot: "#F59E56",
      btnBg: "#F1F3F7",
      btnFg: "#0F1115",
    },
  }),
  definePreset({
    id: "pure-ink",
    name: "素纸纯墨",
    subtitle: "Swiss Monochrome",
    description: "黑白界面与纯白书页，适合阅读图文。",
    light: {
      paper: "#FFFFFF",
      article: "#FFFFFF",
      companion: "#FAFAFA",
      list: "#F5F5F5",
      card: "#ECECEC",
      border: "#ECECEC",
      ink: "#111111",
      muted: "#525252",
      accentText: "#111111",
      accentDot: "#111111",
      btnBg: "#111111",
      btnFg: "#FFFFFF",
    },
    dark: {
      paper: "#0E0E0E",
      article: "#0E0E0E",
      companion: "#111111",
      list: "#141414",
      card: "#1C1C1C",
      border: "#242424",
      ink: "#F2F2F2",
      muted: "#9A9A9A",
      accentText: "#F2F2F2",
      accentDot: "#F2F2F2",
      btnBg: "#F2F2F2",
      btnFg: "#0E0E0E",
    },
  }),
  definePreset({
    id: "cloud-indigo",
    name: "云石深靛",
    subtitle: "Graphite · Indigo",
    description: "浅雾蓝纸面，深靛色标记。",
    light: {
      paper: "#FFFFFF",
      article: "#F4F6FB",
      companion: "#FAFBFD",
      list: "#F4F6F9",
      card: "#EBEEF3",
      border: "#E8EDF5",
      ink: "#111622",
      muted: "#525C6E",
      accentText: "#1A50B8",
      accentDot: "#1D58C9",
      btnBg: "#111622",
      btnFg: "#FFFFFF",
    },
    dark: {
      paper: "#0D1017",
      article: "#0D1017",
      companion: "#10141C",
      list: "#131822",
      card: "#1B2230",
      border: "#212A3A",
      ink: "#EEF2F8",
      muted: "#93A0B5",
      accentText: "#6AAEFF",
      accentDot: "#6AAEFF",
      btnBg: "#EEF2F8",
      btnFg: "#0D1017",
    },
  }),
  definePreset({
    id: "bone-seal",
    name: "骨瓷朱印",
    subtitle: "Porcelain · Crimson Seal",
    description: "米色纸面，朱红色标记。",
    light: {
      paper: "#FAF9F5",
      article: "#F8F3EA",
      companion: "#F7F5F0",
      list: "#F3F1EB",
      card: "#EAE7DF",
      border: "#EBE7E0",
      ink: "#1B1917",
      muted: "#57534E",
      accentText: "#9F1239",
      accentDot: "#BE123C",
      btnBg: "#1B1917",
      btnFg: "#FAF9F5",
    },
    dark: {
      paper: "#131211",
      article: "#131211",
      companion: "#161513",
      list: "#1A1816",
      card: "#23201E",
      border: "#2B2825",
      ink: "#F5F3EE",
      muted: "#A19C94",
      accentText: "#F4728A",
      accentDot: "#F4728A",
      btnBg: "#F5F3EE",
      btnFg: "#131211",
    },
  }),
] as const;

export function normalizeSipThemeId(id?: string | null): SipThemeId {
  return SIP_THEMES.some((t) => t.id === id)
    ? (id as SipThemeId)
    : DEFAULT_SIP_THEME_ID;
}

export function normalizeSipColorMode(mode?: string | null): SipColorMode {
  return mode === "light" || mode === "dark" || mode === "system"
    ? mode
    : DEFAULT_SIP_COLOR_MODE;
}

export function getSipTheme(id?: string | null): SipThemePreset {
  const norm = normalizeSipThemeId(id);
  return SIP_THEMES.find((t) => t.id === norm) ?? SIP_THEMES[0];
}

export const currentThemeId = signal<SipThemeId>(DEFAULT_SIP_THEME_ID);
export const currentColorMode = signal<SipColorMode>(DEFAULT_SIP_COLOR_MODE);
export const currentUiTypography = signal<SipUiTypography>(DEFAULT_UI_TYPOGRAPHY);

export function activeThemePalette(scheme: "light" | "dark" = colorScheme()): SipThemePalette {
  return getSipTheme(currentThemeId())[scheme];
}

export function applySipAppearance(
  themeId?: string | null,
  colorMode?: string | null,
  uiTypo?: Partial<SipUiTypography> | null
): void {
  const nextThemeId = normalizeSipThemeId(themeId);
  const nextColorMode = normalizeSipColorMode(colorMode);
  const nextUiTypo = uiTypo ? normalizeUiTypography(uiTypo) : currentUiTypography();
  currentThemeId.set(nextThemeId);
  currentColorMode.set(nextColorMode);
  currentUiTypography.set(nextUiTypo);
  const preset = getSipTheme(nextThemeId);
  try {
    setTheme(buildNshTheme(preset.light, preset.dark, nextUiTypo));
  } catch {
    // Ignore in environments without a full theme runtime
  }
  try {
    setColorScheme(nextColorMode);
  } catch {
    // Ignore in environments without colorScheme override support
  }
  try {
    setFontScale(Math.abs(nextUiTypo.scale - 1) < 1e-4 ? "system" : nextUiTypo.scale);
  } catch {
    // Ignore in environments without fontScale override support
  }
}

// 强调色与浅深色链接统一跟随当前激活主题，仅用于未读圆点、进度和可点链接。
export const SIP_ACCENT = {
  get mark(): string {
    return getSipTheme(currentThemeId())[colorScheme()].accentDot;
  },
  text: "text-sip-accent",
  icon: "text-sip-dot",
  dotBg: "bg-sip-dot",
  link: (scheme: "light" | "dark") => getSipTheme(currentThemeId())[scheme].accentText,
} as const;

export const SIP_LAYOUT = {
  /** Matches App.tsx titleBar={{ style: "hidden", height: 36 }} on macOS; compact top pad under native Windows title bar */
  TITLEBAR_SAFE_H: isWindows ? 10 : 36,
  /** Unified top header bar height across all columns & studio views */
  TOP_BAR_H: 48,
  /** Safe left inset when Sidebar is hidden so macOS traffic lights never overlap content */
  TRAFFIC_LIGHT_SAFE_LEFT: isWindows ? 12 : 84,
  /** Collapsed icon-rail width: cleanly frames macOS traffic lights (x ≈ 14..66pt) with 14pt balanced margins and centers icons at 40pt */
  COLLAPSED_RAIL_W: 80,
  /** Unified toolbar button height (28px) for crisp horizontal visual alignment */
  TOOLBAR_BTN_H: 28,
} as const;

export const SIP_BACKDROP = {
  /** Authentic macOS Finder / Notes / Reeder translucent sidebar seeing softly behind the window */
  sidebar: {
    backdrop: {
      material: "sidebar" as const,
      blending: "behindWindow" as const,
      state: "followsWindowActiveState" as const,
    },
  },
  /** Floating Command Palette, Aa popovers, and dropdown menus */
  popover: {
    backdrop: {
      material: "popover" as const,
      blending: "withinWindow" as const,
      state: "active" as const,
    },
  },
  /** Floating reader HUD (Read-Aloud transport pill, selection bars) */
  hud: {
    backdrop: {
      material: "hudWindow" as const,
      blending: "withinWindow" as const,
      state: "active" as const,
    },
  },
  /** Sticky list header over scrolling stream items */
  header: {
    backdrop: {
      material: "headerView" as const,
      blending: "withinWindow" as const,
      state: "followsWindowActiveState" as const,
    },
  },
} as const;
