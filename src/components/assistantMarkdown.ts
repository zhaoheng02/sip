/**
 * [INPUT]: companionPrefs 和主题提供排版。assistantLinks 规范站内地址。
 * [OUTPUT]: assistantTextStyles 返回当前排版。prepareMessageLinks 保留原始链接与提示。
 * [POS]: 助理对话与小歪协作共用。点击动作由页面决定。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { colorScheme } from "nsh";
import { companionPrefs, type AssistantDensity } from "../store/appStore";
import { prepareAssistantMarkdown, type AssistantMediaTimestampContext } from "../utils/assistantLinks";
import { resolveFontFamily } from "../utils/fonts";
import { formatClock } from "../utils/format";
import { t } from "../utils/i18n";
import { activeThemePalette, SIP_ACCENT } from "../utils/tokens";

const ASSISTANT_DENSITY_PRESETS: Record<AssistantDensity, { lineHeight: number; paraSpacing: number; letterSpacing: number }> = {
  compact: { lineHeight: 1.58, paraSpacing: 0.55, letterSpacing: 0 },
  comfortable: { lineHeight: 1.74, paraSpacing: 0.85, letterSpacing: 0 },
  relaxed: { lineHeight: 1.92, paraSpacing: 1.15, letterSpacing: 0.35 },
};

export function assistantTextStyles() {
  const prefs = companionPrefs();
  const d = ASSISTANT_DENSITY_PRESETS[prefs.assistantDensity];
  const fs = prefs.assistantFontSize;
  const ff = resolveFontFamily(prefs.assistantFont);
  const pal = activeThemePalette(colorScheme());
  return {
    root: {
      fontSize: fs,
      lineHeight: Math.round(fs * d.lineHeight),
      fontFamily: ff,
      letterSpacing: d.letterSpacing,
    },
    paragraph: {
      marginBottom: Math.round(fs * d.paraSpacing),
    },
    heading: {
      fontFamily: ff,
      marginTop: Math.round(fs * 0.9),
      marginBottom: Math.round(fs * 0.35),
    },
    heading1: { fontSize: Math.round(fs * 1.28), lineHeight: Math.round(fs * 1.68) },
    heading2: { fontSize: Math.round(fs * 1.16), lineHeight: Math.round(fs * 1.55) },
    heading3: { fontSize: Math.round(fs * 1.07), lineHeight: Math.round(fs * 1.46) },
    blockquote: {
      borderLeftWidth: 0,
      borderWidth: 0,
      backgroundColor: pal.list,
      color: pal.muted,
      borderRadius: 10,
      paddingLeft: 13,
      paddingRight: 13,
      paddingTop: 9,
      paddingBottom: 9,
      marginTop: 6,
      marginBottom: Math.round(fs * d.paraSpacing),
    },
    link: {
      color: SIP_ACCENT.link(colorScheme()),
    },
    code: {
      backgroundColor: pal.card,
      paddingHorizontal: 4,
      paddingVertical: 1,
      borderRadius: 4,
    },
    codeBlock: {
      backgroundColor: pal.list,
      borderWidth: 1,
      borderColor: pal.border,
      borderRadius: 8,
      padding: 10,
      marginTop: 6,
      marginBottom: Math.round(fs * d.paraSpacing),
    },
    rule: {
      borderTopColor: pal.border,
      marginTop: 12,
      marginBottom: 12,
    },
  };
}

export function prepareMessageLinks(
  raw: string,
  streaming: boolean,
  mediaContext?: AssistantMediaTimestampContext
) {
  return prepareAssistantMarkdown(raw, {
    streaming,
    mediaContext,
    bareFeedLabel: t("assistant.linkBareFeedLabel"),
    formatHint: (classified, title) => {
      if (classified.type === "preview") {
        if (classified.target.kind === "media") return t("assistant.linkHintPreviewMedia", { title });
        if (classified.target.kind === "social") return t("assistant.linkHintPreviewSocial", { title });
        return t("assistant.linkHintPreviewRss", { title });
      }
      if (classified.type === "discover_book") {
        return t("assistant.linkHintDiscoverBook", { title });
      }
      if (classified.type === "play_media") {
        return t("assistant.linkHintPlayMedia", {
          time: formatClock(classified.seconds),
          title: title || "",
        });
      }
      if (classified.type === "open") {
        if (classified.kind === "media") return t("assistant.linkHintOpenMedia", { title });
        if (classified.kind === "book") return t("assistant.linkHintOpenBook", { title });
        if (classified.kind === "highlight") return t("assistant.linkHintOpenHighlight", { title });
        return t("assistant.linkHintOpenArticle", { title });
      }
      return t("assistant.linkHintPreviewArticle", { title });
    },
  });
}
