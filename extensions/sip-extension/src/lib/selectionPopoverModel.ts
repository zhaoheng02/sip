/**
 * [INPUT]: 选区、来源位置和 Sip 词典与标注响应。
 * [OUTPUT]: 保留浏览器给出的选区文字。保留朗读选区和操作回调。绑定整段笔记的译文与原文有效性。保留搭配、记忆和追问展开状态。统一原句查询和选用的译文。分开跟踪已存译文和批注。计算卡片位置和稳定划线编号。
 * [POS]: 网页划线与选区卡复用几何和来源判断。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { InlineTtsState } from "./inlineTtsPlayer.ts";
import type { TranslatedSelection } from "./selectionAnchor.ts";
import type {
  LookupResponse,
  PopoverFontSize,
  SelectionAskPayload,
  SelectionToolbarAction,
  TranslateEngine,
  WebHighlightItem,
  WordAtlasData,
  WordMemoryTipsResponse,
} from "./types.ts";

export const POPOVER_FONT_SCALES: Record<
  PopoverFontSize,
  { scale: number; label: string }
> = {
  md: { scale: 1, label: "标准" },
  lg: { scale: 1.12, label: "偏大" },
  xl: { scale: 1.24, label: "大字" },
};

export interface EngineLookupSlot {
  engine: TranslateEngine;
  loading: boolean;
  data: LookupResponse | null;
}

export function lookupTextResult(data: LookupResponse | null | undefined): string {
  return data?.ok ? data.translation?.trim() || data.meaning?.trim() || "" : "";
}

export function currentTranslation(data: LookupResponse | null, state: CardUiState): string {
  if (state.engineResults) {
    if (state.preferredEngine) {
      const slot = state.engineResults[state.preferredEngine];
      if (slot && !slot.loading) {
        const preferred = lookupTextResult(slot.data);
        if (preferred) return preferred;
      }
    }
    if (!state.loading) {
      const primary = lookupTextResult(data);
      if (primary) return primary;
    }
    for (const slot of Object.values(state.engineResults)) {
      if (slot && !slot.loading) {
        const text = lookupTextResult(slot.data);
        if (text) return text;
      }
    }
  }
  if (state.loading) return "";
  return lookupTextResult(data) || lookupTextResult(state.compareResult);
}

export function cleanEngineDisplayLabel(label: string): string {
  return (label ?? "").trim().replace(/^(?:CLI|AI)\s*·\s*/i, "");
}

export function selectionLookup(opts: PopoverOpenOptions, engine: TranslateEngine, force = false) {
  return {
    type: "SIP_LOOKUP", text: opts.text, sentence: opts.sentence ?? "",
    passage: opts.sentence ?? "", title: opts.sourceTitle ?? document.title,
    target: opts.targetLang ?? "zh-CN", engine, translateOnly: !isShortEnglishTerm(opts.text),
    pageUrl: opts.sourceUrl ?? location.href,
    ...(force ? { force: true } : {}),
  };
}

export interface PopoverOpenOptions {
  text: string;
  sentence?: string;
  prefix?: string;
  suffix?: string;
  translatedSelection?: TranslatedSelection;
  noteSource?: { translation: string; isCurrent: () => boolean };
  rect: DOMRect;
  sourceKind?: "web" | "youtube" | "bilibili" | "netflix";
  sourceUrl?: string;
  sourceTitle?: string;
  timestampSec?: number;
  thumbnail?: string;
  targetLang?: "zh-CN" | "en";
  readingRange?: Range;
  readingText?: string;
  onRead?: (text: string) => boolean;
  toolbarItems?: SelectionToolbarAction[];
  onAskSelection?: (payload: string | SelectionAskPayload) => void;
  onSearchSip?: (query: string) => void;
  onVocabChanged?: () => void;
  onHighlightAdded?: (item: WebHighlightItem) => void;
  onHighlightRemoved?: (id: string) => void;
  onJumpToHighlight?: (id: string) => void;
}

export interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Computes an unclipped viewport-safe position for floating popovers,
 * preferring below the anchor and flipping above when bottom room is tight.
 */
export function computePopoverPosition(
  anchor: RectBox,
  card: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 10,
  gap = 10,
): { left: number; top: number; placement: "below" | "above" } {
  const maxLeft = Math.max(margin, viewport.width - card.width - margin);
  const left = Math.min(maxLeft, Math.max(margin, anchor.left));

  const spaceBelow = viewport.height - margin - (anchor.bottom + gap);
  const spaceAbove = anchor.top - gap - margin;

  let placement: "below" | "above";
  let rawTop: number;

  if (spaceBelow >= card.height) {
    placement = "below";
    rawTop = anchor.bottom + gap;
  } else if (spaceAbove >= card.height) {
    placement = "above";
    rawTop = anchor.top - gap - card.height;
  } else if (spaceBelow >= spaceAbove) {
    placement = "below";
    rawTop = anchor.bottom + gap;
  } else {
    placement = "above";
    rawTop = anchor.top - gap - card.height;
  }

  const maxTop = Math.max(margin, viewport.height - card.height - margin);
  const top = Math.min(maxTop, Math.max(margin, rawTop));
  return { left, top, placement };
}

function quickStableHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function makeHighlightExternalId(
  url: string, quoteOrig: string, prefix = "", suffix = "", seconds?: number, translation?: string,
): string {
  const cleanUrl = (url || "").split("#")[0].replace(/\/+$/, "");
  const cleanQuote = (quoteOrig || "").replace(/\s+/g, " ").trim().toLowerCase();
  const identity = [cleanUrl, cleanQuote, prefix, suffix, seconds];
  if (translation) identity.push(translation);
  return `ext-hl:${quickStableHash(JSON.stringify(identity))}`;
}

export function isShortEnglishTerm(text: string): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 48 || /[\r\n.!?;:，。！？；：]/.test(clean)) return false;
  const words = clean.split(/\s+/).filter(Boolean);
  return (
    words.length >= 1 &&
    words.length <= 4 &&
    words.every((w) => /^[A-Za-z]+(?:['’-][A-Za-z]+)*$/.test(w))
  );
}

export interface CardUiState {
  loading: boolean;
  atlas?: WordAtlasData | null;
  atlasLoading?: boolean;
  instantDict?: { lemma: string; ipa?: string; meaning: string; tagLabel?: string } | null;
  tips?: WordMemoryTipsResponse | null;
  usageOpen?: boolean;
  tipsOpen?: boolean;
  followupOpen?: boolean;
  tipsLoading?: boolean;
  tipsError?: string;
  contextsOpen?: boolean;
  reviewOpen?: boolean;
  ratingBusy?: number | null;
  audioPlaying?: "uk" | "us" | null;
  audioLoading?: "uk" | "us" | null;
  reconnecting?: boolean;
  compareOpen?: boolean;
  compareEngine?: TranslateEngine;
  compareResult?: LookupResponse | null;
  compareLoading?: boolean;
  engineMenuOpen?: boolean;
  origExpanded?: boolean;
  engineResults?: Partial<Record<TranslateEngine, EngineLookupSlot>>;
  preferredEngine?: TranslateEngine;
  copiedEngine?: TranslateEngine | null;
  tts?: InlineTtsState;
  followupDraft?: string;
  pinned?: boolean;
  fontSize?: PopoverFontSize;
  dragging?: boolean;
  hlColor?: "amber" | "green" | "blue" | "pink";
  hlNote?: string;
  persistedHlNote?: string;
  savedHighlight?: WebHighlightItem;
  updatingTranslation?: boolean;
  translationMessage?: string;
  noteSavedMsg?: string;
  savingNote?: boolean;
  savingHighlight?: boolean;
  savingVocab?: boolean;
  phraseSaved?: boolean;
  fsrsLabel?: string;
  statusText?: string;
  statusTone?: "ok" | "err";
  saved?: boolean;
}
