/**
 * [INPUT]: 使用窗口内宽、工作区内容和用户保存的列宽。
 * [OUTPUT]: 双栏设置页空间不足时使用临时侧栏。fitWorkspace 计算临时列宽、拖拽上限和侧栏显示方式；导出书内、文章与音视频伴读栏的动态比例上限及自适应宽度（取消固定像素封顶，书内伴读最小 260px 并预留 8px 无缝 WebView 右内距使 ±8px 光标热区零遮挡，保留两侧最小可读宽度）。
 * [POS]: SipShell 分配导航、列表和内容宽度。阅读器与播放器约束各自的伴读栏。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export const READING_MIN = 396;
export const BOOK_READING_MIN = 320;
export const BOOK_INSPECTOR_MIN = 260;
export const INSPECTOR_MIN = 310;
export const PLAYER_MIN = 380;
export const COMPANION_MIN = 290;
export const PLAYER_GUTTER = 8;
export const BOOK_WEBVIEW_GUTTER = 8;
export const COMPANION_FALLBACK_MAX = 720;
const SIDEBAR_MIN = 184;
const STREAM_MIN = 250;
const SPLITTER = 1;

export function bookInspectorMax(workspaceWidth: number): number {
  return workspaceWidth > 0
    ? Math.max(BOOK_INSPECTOR_MIN, Math.floor(workspaceWidth) - BOOK_READING_MIN - BOOK_WEBVIEW_GUTTER - SPLITTER)
    : COMPANION_FALLBACK_MAX;
}

export function fitBookInspector(workspaceWidth: number, preferred: number): number {
  return Math.min(bookInspectorMax(workspaceWidth), Math.max(BOOK_INSPECTOR_MIN, Math.round(preferred)));
}

export function articleInspectorMax(workspaceWidth: number): number {
  return workspaceWidth > 0
    ? Math.max(INSPECTOR_MIN, Math.floor(workspaceWidth) - READING_MIN - SPLITTER)
    : COMPANION_FALLBACK_MAX;
}

export function fitArticleInspector(workspaceWidth: number, preferred: number): number {
  return Math.min(articleInspectorMax(workspaceWidth), Math.max(INSPECTOR_MIN, Math.round(preferred)));
}

export function mediaCompanionMax(workspaceWidth: number): number {
  return workspaceWidth > 0
    ? Math.max(COMPANION_MIN, Math.floor(workspaceWidth) - PLAYER_MIN - PLAYER_GUTTER)
    : COMPANION_FALLBACK_MAX;
}

type Pane = "article" | "notes" | "player" | "media" | "studio" | "settings";

export function fitWorkspace(options: {
  width: number;
  pane: Pane;
  navigation: "hidden" | "rail" | "full";
  railWidth: number;
  sidebar: number;
  stream: number;
}) {
  const { pane, navigation } = options;
  const width = Math.max(1, Math.round(options.width));
  const content = pane === "media" ? PLAYER_MIN + COMPANION_MIN + PLAYER_GUTTER
    : pane === "player" ? PLAYER_MIN
    : pane === "notes" ? READING_MIN + SPLITTER + INSPECTOR_MIN
    : pane === "settings" ? 908 : pane === "studio" ? 720 : READING_MIN;
  const listMinimum = pane === "studio" || pane === "settings" ? 0 : STREAM_MIN + SPLITTER;
  // 四栏不能同时满足最小宽度时，让导航临时覆盖列表。列表和正文保持挂载。
  const minimumNav = pane === "settings" && navigation === "rail" ? options.railWidth : SIDEBAR_MIN + SPLITTER;
  const drawer = pane !== "studio" && width < content + listMinimum + minimumNav;
  const inline = !drawer && navigation !== "hidden";
  const maxSidebar = Math.max(SIDEBAR_MIN, Math.min(320, width - content - listMinimum - SPLITTER));
  const sidebar = Math.min(maxSidebar, Math.max(SIDEBAR_MIN, options.sidebar));
  const occupied = !inline ? 0 : navigation === "rail" ? options.railWidth : sidebar + SPLITTER;
  const maxStream = Math.max(STREAM_MIN, Math.min(460, width - content - occupied - SPLITTER));
  const stream = Math.min(maxStream, Math.max(STREAM_MIN, options.stream));
  return { drawer, inline, sidebar, maxSidebar, stream, maxStream };
}
