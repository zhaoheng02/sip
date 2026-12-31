/**
 * [INPUT]: depends on signal and Storage from "nsh"
 * [OUTPUT]: exports thought draft helpers (highlightDraftKey, selectionDraftKey, getThoughtDraft, hasThoughtDraft, findSelectionThoughtDraft, setThoughtDraft, clearThoughtDraft, clearAllThoughtDraftsForTest) with 300ms debounced local persistence, LRU cap, and same-source overlapping selection fallback
 * [POS]: Decouples unsaved highlight/selection thought text from popover visibility across BookHighlightPopover, SelectionBar, BookReaderInspector, and ArticleReader
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal, Storage } from "nsh";

const STORAGE_KEY = "sip.thought.drafts.v1";
const MAX_DRAFTS = 40;
const MAX_DRAFT_CHARS = 20_000;
const PERSIST_DEBOUNCE_MS = 300;
const MIN_OVERLAP_LEN = 4;

export interface ThoughtDraftEntry {
  key: string;
  text: string;
  updatedAt: number;
  sourceKind?: string;
  sourceId?: string;
  quote?: string;
}

export interface SelectionDraftQuote {
  sourceKind: string;
  sourceId: string;
  sourceUrl: string;
  positionOrder?: number;
  quoteOrig: string;
}

const draftMap = new Map<string, ThoughtDraftEntry>();
const draftsTick = signal(0);
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let hydrated = false;

function bump() {
  draftsTick.update((n) => n + 1);
}

function pruneOldest() {
  if (draftMap.size <= MAX_DRAFTS) return;
  const sorted = Array.from(draftMap.values()).sort((a, b) => a.updatedAt - b.updatedAt);
  const removeCount = sorted.length - MAX_DRAFTS;
  for (let i = 0; i < removeCount; i++) {
    draftMap.delete(sorted[i].key);
  }
}

function schedulePersist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const payload = JSON.stringify(Array.from(draftMap.values()));
    void Storage.setItem(STORAGE_KEY, payload).catch(() => {
      // ignore storage failure in ephemeral/headless environments
    });
  }, PERSIST_DEBOUNCE_MS);
}

function hydrateOnce() {
  if (hydrated) return;
  hydrated = true;
  void Storage.getItem(STORAGE_KEY)
    .then((raw) => {
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      let changed = false;
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const entry = item as Partial<ThoughtDraftEntry>;
        if (
          typeof entry.key === "string" &&
          typeof entry.text === "string" &&
          typeof entry.updatedAt === "number" &&
          !draftMap.has(entry.key)
        ) {
          draftMap.set(entry.key, {
            key: entry.key,
            text: entry.text.slice(0, MAX_DRAFT_CHARS),
            updatedAt: entry.updatedAt,
            ...(typeof entry.sourceKind === "string" ? { sourceKind: entry.sourceKind } : {}),
            ...(typeof entry.sourceId === "string" ? { sourceId: entry.sourceId } : {}),
            ...(typeof entry.quote === "string" ? { quote: entry.quote } : {}),
          });
          changed = true;
        }
      }
      if (changed) {
        pruneOldest();
        bump();
      }
    })
    .catch(() => {
      // ignore corrupted/missing draft cache
    });
}

hydrateOnce();

export function highlightDraftKey(highlightId: string): string {
  return `hl:${highlightId}`;
}

export function selectionDraftKey(quote: SelectionDraftQuote): string {
  return `sel:${JSON.stringify([
    quote.sourceKind,
    quote.sourceId,
    quote.sourceUrl,
    quote.positionOrder ?? 0,
    quote.quoteOrig.trim(),
  ])}`;
}

export function getThoughtDraft(key: string): string | undefined {
  draftsTick();
  return draftMap.get(key)?.text;
}

export function hasThoughtDraft(key: string): boolean {
  draftsTick();
  return draftMap.has(key);
}

export function findSelectionThoughtDraft(
  quote: SelectionDraftQuote
): { key: string; text: string } | null {
  draftsTick();
  const exactKey = selectionDraftKey(quote);
  const exact = draftMap.get(exactKey);
  if (exact) return { key: exact.key, text: exact.text };

  const target = quote.quoteOrig.trim();
  if (target.length < MIN_OVERLAP_LEN) return null;

  let best: ThoughtDraftEntry | null = null;
  for (const entry of draftMap.values()) {
    if (!entry.key.startsWith("sel:")) continue;
    if (entry.sourceKind !== quote.sourceKind || entry.sourceId !== quote.sourceId) continue;
    const saved = entry.quote?.trim() ?? "";
    if (saved.length < MIN_OVERLAP_LEN) continue;
    if (saved.includes(target) || target.includes(saved)) {
      if (!best || entry.updatedAt > best.updatedAt) {
        best = entry;
      }
    }
  }
  return best ? { key: best.key, text: best.text } : null;
}

export function setThoughtDraft(
  key: string,
  text: string,
  opts?: { baseline?: string; sourceKind?: string; sourceId?: string; quote?: string }
): void {
  const baseline = opts?.baseline ?? "";
  if (text.trim() === baseline.trim()) {
    if (draftMap.delete(key)) {
      bump();
      schedulePersist();
    }
    return;
  }
  draftMap.set(key, {
    key,
    text: text.slice(0, MAX_DRAFT_CHARS),
    updatedAt: Date.now(),
    ...(opts?.sourceKind ? { sourceKind: opts.sourceKind } : {}),
    ...(opts?.sourceId ? { sourceId: opts.sourceId } : {}),
    ...(opts?.quote ? { quote: opts.quote.trim() } : {}),
  });
  pruneOldest();
  bump();
  schedulePersist();
}

export function clearThoughtDraft(key: string): void {
  if (draftMap.delete(key)) {
    bump();
    schedulePersist();
  }
}

export function clearAllThoughtDraftsForTest(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  draftMap.clear();
  bump();
}
