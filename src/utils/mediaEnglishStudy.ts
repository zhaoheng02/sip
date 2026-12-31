/**
 * [INPUT]: depends on TranscriptSegment, ScannedWordItem, and EnglishLevel from "../types"
 * [OUTPUT]: exports isPrimarilyChineseTranscript, isEnglishLearningTranscript, buildTranscriptScanSample, buildScannedWordLookup, buildWordHighlightKindMap, lookupEnglishWordForm, extractSentenceGlossWords, and formatVideoSubtitlePillLabel
 * [POS]: Pure English-learning & subtitle-quality helpers shared by MediaTranscriptBody and MediaWorkspace
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { ScannedWordItem, TranscriptSegment } from "../types";

const EN_WORD_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;

/**
 * Returns true when a transcript's original lines are primarily Chinese
 * (including Chinese tech talks containing scattered English terms like "Agent" / "Codex").
 * Prevents misleading "暂无中文对照" banners and accidental Chinese->Chinese duplicate Google Translate.
 */
export function isPrimarilyChineseTranscript(
  segments: ReadonlyArray<Pick<TranscriptSegment, "text">> | null | undefined
): boolean {
  if (!segments || segments.length === 0) return false;
  let cjk = 0;
  let latinWords = 0;
  let sampledChars = 0;
  const limit = Math.min(segments.length, 24);
  for (let i = 0; i < limit && sampledChars < 2400; i++) {
    const text = segments[i]?.text ?? "";
    if (!text) continue;
    sampledChars += text.length;
    cjk += (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
    latinWords += (text.match(/[A-Za-z]{2,}/g) ?? []).length;
  }
  return cjk >= 12 && cjk >= latinWords * 2;
}

/**
 * Returns true when a transcript is an English (or primarily Latin-script) learning transcript
 * eligible for offline vocabulary recall, difficult-word gloss chips, and syntax dissection.
 */
export function isEnglishLearningTranscript(
  segments: ReadonlyArray<Pick<TranscriptSegment, "text">> | null | undefined
): boolean {
  if (!segments || segments.length === 0) return false;
  if (isPrimarilyChineseTranscript(segments)) return false;
  let latinChars = 0;
  let cjk = 0;
  let sampledChars = 0;
  const limit = Math.min(segments.length, 24);
  for (let i = 0; i < limit && sampledChars < 2400; i++) {
    const text = segments[i]?.text ?? "";
    if (!text) continue;
    sampledChars += text.length;
    latinChars += (text.match(/[A-Za-z]/g) ?? []).length;
    cjk += (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  }
  return latinChars >= 20 && cjk * 3 < latinChars;
}

/**
 * Builds a bounded plain-text sample for `sipApi.scanDifficultWords`:
 * - For short/medium talks (<= maxChars, ~15-20 min), joins the entire transcript once.
 * - For 45-min / 2-hour videos & podcasts (or 10,000-line fixtures), slices a 160-segment sliding window
 *   bucketed every 80 segments around `centerIdx` so scanning stays <1ms AND `scan_difficult_words`'s
 *   100-lemma cap never starves the latter half of a long episode.
 */
export function buildTranscriptScanSample(
  segments: ReadonlyArray<Pick<TranscriptSegment, "text">>,
  centerIdx = 0,
  maxChars = 15_000
): { key: string; text: string } {
  if (segments.length === 0) return { key: "empty", text: "" };
  let totalChars = 0;
  for (let i = 0; i < segments.length; i++) {
    totalChars += (segments[i]?.text.length ?? 0) + 1;
    if (totalChars > maxChars) break;
  }
  if (totalChars <= maxChars) {
    return {
      key: `all:${segments.length}`,
      text: segments.map((s) => s.text).join("\n"),
    };
  }
  const bucket = Math.max(0, Math.floor(Math.max(0, centerIdx) / 80));
  const start = Math.max(0, bucket * 80 - 30);
  const end = Math.min(segments.length, start + 160);
  const parts: string[] = [];
  let acc = 0;
  for (let i = start; i < end; i++) {
    const t = segments[i]?.text ?? "";
    if (acc + t.length > maxChars) break;
    parts.push(t);
    acc += t.length + 1;
  }
  return {
    key: `win:${start}-${end}`,
    text: parts.join("\n"),
  };
}

/** Builds an O(1) lowercase word/lemma lookup prioritizing user's FSRS vocab-book words over level difficult words. */
export function buildScannedWordLookup(
  words: ReadonlyArray<ScannedWordItem> | null | undefined
): Map<string, ScannedWordItem> {
  const map = new Map<string, ScannedWordItem>();
  if (!words || words.length === 0) return map;
  for (const w of words) {
    const s = w.surface.trim().toLowerCase();
    const l = w.lemma.trim().toLowerCase();
    if (s && (!map.has(s) || w.kind === "vocab")) map.set(s, w);
    if (l && (!map.has(l) || w.kind === "vocab")) map.set(l, w);
  }
  return map;
}

/** Builds a lightweight highlight-kind lookup for `LookupSentence` inline decoration. */
export function buildWordHighlightKindMap(
  words: ReadonlyArray<ScannedWordItem> | null | undefined
): Map<string, "vocab" | "difficult"> {
  const map = new Map<string, "vocab" | "difficult">();
  if (!words || words.length === 0) return map;
  for (const w of words) {
    const s = w.surface.trim().toLowerCase();
    const l = w.lemma.trim().toLowerCase();
    if (s && (!map.has(s) || w.kind === "vocab")) map.set(s, w.kind);
    if (l && (!map.has(l) || w.kind === "vocab")) map.set(l, w.kind);
  }
  return map;
}

/**
 * Resolves an inflected English token (e.g. `collaborating`, `vulnerabilities`, `stemmed`, `unprecedentedly`)
 * against a lemma/surface Map built from `scanDifficultWords` (which emits one entry per unique lemma).
 */
export function lookupEnglishWordForm<T>(
  map: ReadonlyMap<string, T> | null | undefined,
  rawWord: string
): T | undefined {
  if (!map || map.size === 0 || !rawWord) return undefined;
  const w = rawWord.trim().toLowerCase();
  if (!w) return undefined;
  const exact = map.get(w);
  if (exact !== undefined) return exact;
  if (w.length < 4) return undefined;

  if (w.endsWith("ies") && w.length > 4) {
    const y = map.get(w.slice(0, -3) + "y");
    if (y !== undefined) return y;
  }
  if (w.endsWith("ied") && w.length > 4) {
    const y = map.get(w.slice(0, -3) + "y");
    if (y !== undefined) return y;
  }
  if (w.endsWith("es") && w.length > 4) {
    const noEs = map.get(w.slice(0, -2));
    if (noEs !== undefined) return noEs;
    const noS = map.get(w.slice(0, -1));
    if (noS !== undefined) return noS;
  } else if (w.endsWith("s") && !w.endsWith("ss")) {
    const noS = map.get(w.slice(0, -1));
    if (noS !== undefined) return noS;
  }
  if (w.endsWith("ing") && w.length > 5) {
    const stem = w.slice(0, -3);
    const direct = map.get(stem) ?? map.get(stem + "e");
    if (direct !== undefined) return direct;
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = map.get(stem.slice(0, -1));
      if (undoubled !== undefined) return undoubled;
    }
  }
  if (w.endsWith("ed") && w.length > 4) {
    const stem = w.slice(0, -2);
    const direct = map.get(stem) ?? map.get(w.slice(0, -1));
    if (direct !== undefined) return direct;
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = map.get(stem.slice(0, -1));
      if (undoubled !== undefined) return undoubled;
    }
  }
  if (w.endsWith("ly") && w.length > 5) {
    const stem = w.slice(0, -2);
    const direct = map.get(stem);
    if (direct !== undefined) return direct;
    if (stem.endsWith("i")) {
      const y = map.get(stem.slice(0, -1) + "y");
      if (y !== undefined) return y;
    }
  }
  return undefined;
}

/**
 * Extracts up to `maxItems` deduplicated vocabulary-recall / difficult-word glosses appearing in `sentence`,
 * ordering FSRS vocab-book recalls first, followed by difficult words in natural reading order.
 */
export function extractSentenceGlossWords(
  sentence: string,
  lookup: Map<string, ScannedWordItem>,
  maxItems = 4
): ScannedWordItem[] {
  if (!sentence || lookup.size === 0 || maxItems <= 0) return [];
  EN_WORD_RE.lastIndex = 0;
  const seenLemmas = new Set<string>();
  const vocabHits: ScannedWordItem[] = [];
  const difficultHits: ScannedWordItem[] = [];
  let m: RegExpExecArray | null;
  while ((m = EN_WORD_RE.exec(sentence)) !== null) {
    const raw = m[0];
    if (raw.length < 3) continue;
    const hit = lookupEnglishWordForm(lookup, raw);
    if (!hit) continue;
    const key = (hit.lemma || hit.surface).trim().toLowerCase();
    if (!key || seenLemmas.has(key)) continue;
    seenLemmas.add(key);
    const entry: ScannedWordItem =
      hit.surface === raw ? hit : { ...hit, surface: raw };
    if (entry.kind === "vocab") vocabHits.push(entry);
    else difficultHits.push(entry);
  }
  return [...vocabHits, ...difficultHits].slice(0, maxItems);
}

/** Concise label for the video player TransportBar subtitle mode button. */
export function formatVideoSubtitlePillLabel(opts: {
  narrow: boolean;
  overlayOn: boolean;
  mode: string;
  order?: string;
}): string {
  if (opts.narrow) return "字幕";
  if (!opts.overlayOn) return "字幕关";
  if (opts.mode === "en") return "仅英文";
  if (opts.mode === "zh") return "中文字幕";
  return opts.order === "orig-first" ? "英中双语" : "双语字幕";
}
