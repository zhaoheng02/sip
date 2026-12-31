/**
 * [INPUT]: 依赖 ../types 的 TranscriptSegment / WordTiming 类型（运行时零依赖）
 * [OUTPUT]: 导出 sentenceSegments、needsSentencing、SENTENCING_SYSTEM 以及纯函数工具
 * [POS]: Sip Desktop 字幕成句与补标点引擎（移植自 SubCast sentencing.ts），保留 words 与 speaker。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { TranscriptSegment, WordTiming } from "../types";

export const MAX_SIZE = 15;
export const HARD_SILENCE_S = 1.0;
export const MIN_GROUP_S = 1.0;
const PAUSE_HINT_S = 0.3;
const WINDOW_SIZE = 400;
const MAX_ATTEMPTS = 2;

const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;
const HAS_CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const LATIN_TOKEN_RE = /[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu;
const STRIP_RE = /[\s\p{P}\p{S}]/gu;
const TOKEN_RE = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff][^\s\p{L}\p{N}]*|[^\s\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]+/gu;
const SPLIT_CUE_ABOVE = 8;
const TERMINAL_RE = /[.?!。？！…]["'”’）)\]]*\s*$/;
const DANGLING = new Set(
  ("and but or nor so because that which who whom whose where when while if than as to of in on at for with from by "
    + "about into onto over under after before through between without within the a an my your our their his her its "
    + "this these those is are was were be been being am do does did have has had will would can could should shall "
    + "may might must i we you they he she it's i'm we're you're they're not very just like").split(" "),
);

export interface Unit {
  text: string;
  start: number;
  end: number;
  speechEnd: number;
  gapAfter: number;
  size: number;
  word?: WordTiming;
  speaker?: string;
}

export interface Span { a: number; b: number; text?: string }
export interface Group { e: number; p: string }
export interface GlossaryEntry { src: string; variants?: string[] }
export type Ask = (system: string, user: string, signal?: AbortSignal) => Promise<string>;

export interface Violations { silence: number; short: number; long: number; dangling: number }
export interface SentencingStats {
  windows: number;
  polishedWindows: number;
  calls: number;
  retries: number;
  modelUnits: number;
  fallbackUnits: number;
  modelViolations: Violations;
  finalViolations: Violations;
}

export const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(STRIP_RE, "");
const sizeOf = (s: string) => {
  const cjk = (s.match(CJK_RE) ?? []).length;
  const latin = (s.replace(CJK_RE, " ").match(LATIN_TOKEN_RE) ?? []).length;
  return latin + cjk / 2;
};
const lastWord = (s: string) => (s.toLowerCase().match(/[\p{L}']+(?=[^\p{L}']*$)/u)?.[0] ?? "").replace(/’/g, "'");
const joinTexts = (parts: string[]) => parts.reduce((acc, p) => {
  if (!acc) return p;
  if (!p) return acc;
  const glue = /[\u2e80-\u9fff\uff00-\uffef]$/.test(acc) || /^[\u2e80-\u9fff\uff00-\uffef]/.test(p) ? "" : " ";
  return acc + glue + p;
}, "");

export function buildUnits(segments: TranscriptSegment[]): Unit[] {
  const units: Unit[] = [];
  for (const seg of segments) {
    const words = (seg.words ?? []).filter((w) => w.w.trim());
    if (words.length) {
      words.forEach((w, k) => {
        const text = w.w.trim();
        const borrowed = k === words.length - 1 || Math.abs(w.e - words[k + 1].s) < 0.005;
        const speechEnd = borrowed ? Math.min(w.e, w.s + Math.min(1.5, Math.max(0.4, [...text].length * 0.12))) : w.e;
        units.push(makeUnit(text, w.s, w.e, speechEnd, seg.speaker ?? undefined, w));
      });
    } else if (sizeOf(seg.text) > SPLIT_CUE_ABOVE) {
      const toks = seg.text.match(TOKEN_RE) ?? [];
      const chars = toks.reduce((n, w) => n + [...w].length, 0);
      const dur = Math.max(0, seg.end - seg.start);
      let at = 0;
      toks.forEach((w) => {
        const s = seg.start + (dur * at) / Math.max(1, chars);
        at += [...w].length;
        const e = seg.start + (dur * at) / Math.max(1, chars);
        units.push(makeUnit(w, s, e, e, seg.speaker ?? undefined));
      });
    } else if (seg.text.trim()) {
      units.push(makeUnit(seg.text.trim(), seg.start, seg.end, seg.end, seg.speaker ?? undefined));
    }
  }
  return linkGaps(units);
}

function makeUnit(text: string, start: number, end: number, speechEnd: number, speaker?: string, word?: WordTiming): Unit {
  return {
    text, start, end, speechEnd: Math.max(start, speechEnd), gapAfter: Infinity,
    size: sizeOf(text),
    ...(word ? { word } : {}), ...(speaker ? { speaker } : {}),
  };
}

function linkGaps(units: Unit[]): Unit[] {
  units.forEach((u, i) => {
    const next = units[i + 1];
    u.gapAfter = next ? Math.max(0, next.start - u.speechEnd) : Infinity;
  });
  return units;
}

const hardBreakAfter = (units: Unit[], i: number) =>
  units[i].gapAfter > HARD_SILENCE_S || (i + 1 < units.length && units[i + 1].speaker !== units[i].speaker);

export function needsSentencing(segments: TranscriptSegment[]): boolean {
  const segs = segments.filter((s) => s.text.trim());
  if (segs.length < 5) return false;
  const text = segs.map((s) => s.text).join(" ");
  const enders = (text.match(/[.?!。？！]/g) ?? []).length;
  if (enders / segs.length < 0.3) return true;
  const letters = text.match(/[a-zA-Z]/g) ?? [];
  if (letters.length > 200 && letters.filter((c) => c >= "A" && c <= "Z").length / letters.length < 0.02) return true;
  const dangling = segs.filter((s) => !TERMINAL_RE.test(s.text) && DANGLING.has(lastWord(s.text))).length;
  return dangling / segs.length > 0.2;
}

export const SENTENCING_SYSTEM = `You split an auto-generated transcript into subtitle lines and restore punctuation.

Input: a JSON array of units in spoken order. "id" is the unit's index, "w" its text, "pauseMs" the silence after it (shown only when 300 ms or longer).

Output only JSON, no markdown: {"g":[{"e":<id of the group's last unit>,"p":"<the group's text>"}]}
- Groups are consecutive. Each group starts right after the previous group's "e"; the last group ends at the last id.
- "p" holds exactly the words of its units, in order. Only add punctuation and fix capitalization. Never add, drop, reorder, translate or correct words, except the misheard spellings listed under Terms.

Rules, in priority order (an earlier rule wins):
1. A pauseMs above 1000 always ends a group.
2. A group of one to three short words cannot stand alone: join it to the neighbour it belongs to, unless rule 1 separates them.
3. A group has at most 15 words (30 characters for Chinese or Japanese). Split a longer sentence at a clause, comma or conjunction, keeping both parts similar in length.
4. Never end a group right after a conjunction, preposition, article, "to", or a verb still waiting for its object.
5. When unsure, keep words together. Never put a period after an unfinished phrase.
6. A unit that holds several sentences stays whole: only punctuate it.

Example
Input: [{"id":0,"w":"so"},{"id":1,"w":"we"},{"id":2,"w":"started"},{"id":3,"w":"in"},{"id":4,"w":"2019","pauseMs":1400},{"id":5,"w":"and"},{"id":6,"w":"honestly"},{"id":7,"w":"nobody"},{"id":8,"w":"cared"}]
Output: {"g":[{"e":4,"p":"So we started in 2019."},{"e":8,"p":"And honestly, nobody cared."}]}`;

export function buildUserMessage(units: Unit[], from: number, opts: { context?: string; error?: string; glossary?: GlossaryEntry[] } = {}): string {
  const parts: string[] = [];
  const terms = (opts.glossary ?? []).flatMap((g) => (g.variants ?? []).map((v) => `"${v}" -> "${g.src}"`));
  if (terms.length) parts.push(`Terms (misheard -> correct): ${terms.join("; ")}`);
  if (opts.context) parts.push(`Previous line (context only, do not output it): ${JSON.stringify(opts.context)}`);
  if (opts.error) parts.push(`Your last answer was rejected: ${opts.error}. The groups before it were kept. Group the units below, starting at id ${from}.`);
  const rows = units.slice(from).map((u, k) => {
    const row: { id: number; w: string; pauseMs?: number } = { id: from + k, w: u.text };
    if (u.gapAfter >= PAUSE_HINT_S && u.gapAfter !== Infinity) row.pauseMs = Math.round(u.gapAfter * 1000);
    return JSON.stringify(row);
  });
  parts.push(`Units:\n[${rows.join(",")}]`);
  return parts.join("\n\n");
}

export function parseGroups(raw: string): Group[] {
  const clean = raw.replace(/^```(?:json)?\s*|\s*```\s*$/gm, "").trim();
  const a = clean.indexOf("{");
  const b = clean.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try {
      const parsed = JSON.parse(clean.slice(a, b + 1)) as { g?: unknown };
      if (Array.isArray(parsed.g)) {
        return parsed.g
          .filter((x): x is { e: unknown; p: unknown } => !!x && typeof x === "object")
          .map((x) => ({ e: Number(x.e), p: String(x.p ?? "") }));
      }
    } catch { /* fallback rescue below */ }
  }
  const out: Group[] = [];
  const re = /\{\s*(?:"e"\s*:\s*(-?\d+)\s*,\s*"p"\s*:\s*("(?:[^"\\]|\\.)*")|"p"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*"e"\s*:\s*(-?\d+))\s*\}/g;
  for (const m of clean.matchAll(re)) {
    try { out.push({ e: Number(m[1] ?? m[4]), p: JSON.parse(m[2] ?? m[3]) as string }); } catch { break; }
  }
  return out;
}

function sameText(source: string, p: string, glossary: GlossaryEntry[]): boolean {
  const src = normalize(source);
  const out = normalize(p);
  if (src === out) return true;
  const subs = glossary.flatMap((g) => (g.variants ?? []).map((v) => [normalize(v), normalize(g.src)] as const)).filter(([v]) => v);
  if (!subs.length) return false;
  let i = 0, j = 0;
  while (i < src.length || j < out.length) {
    const sub = subs.find(([v, c]) => src.startsWith(v, i) && out.startsWith(c, j));
    if (sub) { i += sub[0].length; j += sub[1].length; continue; }
    if (i < src.length && src[i] === out[j]) { i++; j++; continue; }
    return false;
  }
  return true;
}

function describeMismatch(source: string, p: string): string {
  const toks = (s: string) => (HAS_CJK.test(s) ? [...normalize(s)] : s.split(/\s+/).map(normalize).filter(Boolean));
  const want = toks(source), got = toks(p);
  for (let k = 0; k < Math.max(want.length, got.length); k++) {
    if (want[k] === got[k]) continue;
    if (got[k] === undefined) return `missing word '${want[k]}'`;
    if (want[k] === undefined) return `extra word '${got[k]}'`;
    if (got[k] === want[k + 1]) return `missing word '${want[k]}'`;
    if (got[k + 1] === want[k]) return `extra word '${got[k]}'`;
    return `'${want[k]}' changed to '${got[k]}'`;
  }
  return "text differs from the source";
}

const spanText = (units: Unit[], a: number, b: number) => joinTexts(units.slice(a, b + 1).map((u) => u.text));

export function validateGroups(units: Unit[], groups: Group[], from = 0, glossary: GlossaryEntry[] = []): { spans: Span[]; error?: string } {
  const spans: Span[] = [];
  const last = units.length - 1;
  let a = from;
  if (!groups.length && from <= last) return { spans, error: 'no {"g":[...]} groups found in the answer' };
  for (let k = 0; k < groups.length && a <= last; k++) {
    const { e, p } = groups[k];
    const where = `group ${k + 1}`;
    if (!Number.isInteger(e)) return { spans, error: `${where}: "e" is not an id` };
    if (e < a) return { spans, error: `${where}: e ${e} does not come after the previous group's end ${a - 1}` };
    if (e > last) return { spans, error: `${where}: e ${e} is past the last id ${last}` };
    const source = spanText(units, a, e);
    if (!sameText(source, p, glossary)) return { spans, error: `${where} (ids ${a}-${e}): p does not match the source, ${describeMismatch(source, p)}` };
    spans.push({ a, b: e, text: p.trim() });
    a = e + 1;
  }
  if (a <= last) return { spans, error: `the groups stop at id ${a - 1}; the last id is ${last}` };
  return { spans };
}

const spanSize = (units: Unit[], s: Span) => units.slice(s.a, s.b + 1).reduce((n, u) => n + u.size, 0);
const spanDur = (units: Unit[], s: Span) => units[s.b].speechEnd - units[s.a].start;
const textOf = (units: Unit[], s: Span) => s.text ?? spanText(units, s.a, s.b);

function alignEnds(units: Unit[], s: Span): number[] | null {
  if (s.text == null) return null;
  const p = s.text;
  const ends: number[] = [];
  let pos = 0;
  for (let k = s.a; k <= s.b; k++) {
    const want = normalize(units[k].text);
    let got = "";
    while (got.length < want.length && pos < p.length) {
      const ch = normalize(p[pos]);
      got += ch;
      pos++;
      if (ch && !want.startsWith(got)) return null;
    }
    if (got !== want) return null;
    while (pos < p.length && !/\s/.test(p[pos]) && !normalize(p[pos])) pos++;
    ends.push(pos);
  }
  return ends;
}

function splitSpan(units: Unit[], s: Span, cut: number): [Span, Span] {
  const ends = alignEnds(units, s);
  if (!ends) return [{ a: s.a, b: cut }, { a: cut + 1, b: s.b }];
  const at = ends[cut - s.a];
  return [{ a: s.a, b: cut, text: s.text!.slice(0, at).trim() }, { a: cut + 1, b: s.b, text: s.text!.slice(at).trim() }];
}

const mergeSpans = (units: Unit[], x: Span, y: Span): Span =>
  (x.text == null && y.text == null ? { a: x.a, b: y.b } : { a: x.a, b: y.b, text: joinTexts([textOf(units, x), textOf(units, y)]) });

function splitAtSilence(units: Unit[], spans: Span[]): Span[] {
  const out: Span[] = [];
  for (let s of spans) {
    for (let k = s.a; k < s.b; k++) {
      if (!hardBreakAfter(units, k)) continue;
      const [left, right] = splitSpan(units, s, k);
      out.push(left);
      s = right;
    }
    out.push(s);
  }
  return out;
}

function mergeShort(units: Unit[], spans: Span[]): Span[] {
  const out = [...spans];
  for (let i = 0; i < out.length; i++) {
    const s = out[i];
    if (spanDur(units, s) >= MIN_GROUP_S) continue;
    const prev = i > 0 && !hardBreakAfter(units, out[i - 1].b) ? out[i - 1] : null;
    const next = i + 1 < out.length && !hardBreakAfter(units, s.b) ? out[i + 1] : null;
    if (!prev && !next) continue;
    let toPrev = !!prev && (!next || !TERMINAL_RE.test(textOf(units, prev)) || TERMINAL_RE.test(textOf(units, s)));
    if (prev && next) {
      const fitsPrev = spanSize(units, prev) + spanSize(units, s) <= MAX_SIZE;
      const fitsNext = spanSize(units, next) + spanSize(units, s) <= MAX_SIZE;
      if (toPrev && !fitsPrev && fitsNext) toPrev = false;
      else if (!toPrev && !fitsNext && fitsPrev) toPrev = true;
    }
    if (toPrev) { out.splice(i - 1, 2, mergeSpans(units, prev!, s)); i -= 2; }
    else { out.splice(i, 2, mergeSpans(units, s, next!)); i -= 1; }
    if (i < -1) i = -1;
  }
  return out;
}

function bestCut(units: Unit[], s: Span): number | null {
  const ends = alignEnds(units, s);
  const total = spanSize(units, s);
  let best: number | null = null, bestScore = -Infinity, left = 0;
  for (let k = s.a; k < s.b; k++) {
    left += units[k].size;
    const tail = ends ? s.text!.slice(0, ends[k - s.a]) : units[k].text;
    const word = lastWord(units[k].text);
    if (spanDur(units, { a: s.a, b: k }) < MIN_GROUP_S || spanDur(units, { a: k + 1, b: s.b }) < MIN_GROUP_S) continue;
    let score = -Math.abs(total / 2 - left) / Math.max(1, total);
    if (/[.?!。？！]["'”’)]*\s*$/.test(tail)) score += 3;
    else if (/[,;:，；：—–-]["'”’)]*\s*$/.test(tail)) score += 2;
    score += Math.min(1.5, units[k].gapAfter * 2);
    if (DANGLING.has(word)) score -= 4;
    if (score > bestScore) { bestScore = score; best = k; }
  }
  return best;
}

function splitLong(units: Unit[], spans: Span[]): Span[] {
  const out: Span[] = [];
  const visit = (s: Span) => {
    if (s.a === s.b || spanSize(units, s) <= MAX_SIZE) { out.push(s); return; }
    const cut = bestCut(units, s);
    if (cut == null) { out.push(s); return; }
    const [x, y] = splitSpan(units, s, cut);
    visit(x); visit(y);
  };
  spans.forEach(visit);
  return out;
}

export function enforceHardRules(units: Unit[], spans: Span[]): Span[] {
  return splitLong(units, mergeShort(units, splitAtSilence(units, spans)));
}

export function hardRuleViolations(units: Unit[], spans: Span[]): Violations {
  const v: Violations = { silence: 0, short: 0, long: 0, dangling: 0 };
  spans.forEach((s, i) => {
    for (let k = s.a; k < s.b; k++) if (hardBreakAfter(units, k)) { v.silence++; break; }
    const joinable = (i > 0 && !hardBreakAfter(units, spans[i - 1].b)) || (i + 1 < spans.length && !hardBreakAfter(units, s.b));
    if (spanDur(units, s) < MIN_GROUP_S && joinable) v.short++;
    if (s.a < s.b && spanSize(units, s) > MAX_SIZE) v.long++;
    if (i + 1 < spans.length && !hardBreakAfter(units, s.b) && DANGLING.has(lastWord(textOf(units, s)))) v.dangling++;
  });
  return v;
}

export function ruleSplit(units: Unit[], from = 0, to = units.length - 1): Span[] {
  const spans: Span[] = [];
  let a = from, size = 0;
  for (let k = from; k <= to; k++) {
    size += units[k].size;
    const end = k === to || hardBreakAfter(units, k)
      || (TERMINAL_RE.test(units[k].text) && size >= 3)
      || (units[k].gapAfter >= 0.6 && size >= 8 && !DANGLING.has(lastWord(units[k].text)));
    if (end) { spans.push({ a, b: k }); a = k + 1; size = 0; }
  }
  return spans;
}

export function spansToSegments(units: Unit[], spans: Span[]): TranscriptSegment[] {
  return spans.map((s, i) => {
    const first = units[s.a], last = units[s.b];
    const nextStart = i + 1 < spans.length ? units[spans[i + 1].a].start : Infinity;
    const end = Math.max(Math.min(last.end, nextStart), Math.min(first.start + 0.2, nextStart));
    const words = units.slice(s.a, s.b + 1).flatMap((u) => (u.word ? [u.word] : []));
    return {
      start: first.start,
      end,
      text: textOf(units, s),
      ...(words.length ? { words } : {}),
      ...(first.speaker ? { speaker: first.speaker } : {}),
    };
  });
}

export function cutWindows(units: Unit[], target = WINDOW_SIZE): [number, number][] {
  const out: [number, number][] = [];
  let a = 0;
  while (a < units.length) {
    let size = 0, k = a;
    while (k < units.length && size < target * 1.25) size += units[k++].size;
    if (k >= units.length) { out.push([a, units.length - 1]); break; }
    let best = k - 1, bestScore = -1, run = 0;
    for (let j = a; j < k - 1; j++) {
      run += units[j].size;
      if (run < target * 0.75) continue;
      const score = Math.min(units[j].gapAfter, 3) + (TERMINAL_RE.test(units[j].text) ? 1 : 0);
      if (score > bestScore) { bestScore = score; best = j; }
    }
    out.push([a, best]);
    a = best + 1;
  }
  return out;
}

interface WindowResult { spans: Span[]; polished: boolean; calls: number; retries: number; modelUnits: number; modelViolations: Violations }

const addV = (x: Violations, y: Violations): Violations =>
  ({ silence: x.silence + y.silence, short: x.short + y.short, long: x.long + y.long, dangling: x.dangling + y.dangling });
const noV = (): Violations => ({ silence: 0, short: 0, long: 0, dangling: 0 });

async function sentenceWindow(units: Unit[], ask: Ask, opts: { context?: string; glossary?: GlossaryEntry[]; signal?: AbortSignal }): Promise<WindowResult> {
  const spans: Span[] = [];
  let from = 0, error: string | undefined, calls = 0, context = opts.context;
  for (let attempt = 0; attempt < MAX_ATTEMPTS && from < units.length; attempt++) {
    calls++;
    let raw = "";
    try {
      raw = await ask(SENTENCING_SYSTEM, buildUserMessage(units, from, { context, error, glossary: opts.glossary }), opts.signal);
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      error = "the request failed";
      continue;
    }
    const got = validateGroups(units, parseGroups(raw), from, opts.glossary);
    spans.push(...got.spans);
    if (got.spans.length) {
      from = got.spans[got.spans.length - 1].b + 1;
      context = textOf(units, got.spans[got.spans.length - 1]);
    }
    error = got.error;
  }
  const modelUnits = from;
  const modelViolations = hardRuleViolations(units, spans);
  if (from < units.length) spans.push(...ruleSplit(units, from));
  return { spans, polished: modelUnits === units.length, calls, retries: Math.max(0, calls - 1), modelUnits, modelViolations };
}

export async function sentenceSegments(
  segments: TranscriptSegment[],
  ask: Ask,
  opts: { glossary?: GlossaryEntry[]; parallel?: number; windowSize?: number; signal?: AbortSignal; onProgress?: (p: number) => void } = {},
): Promise<{ segments: TranscriptSegment[]; stats: SentencingStats }> {
  const units = buildUnits(segments);
  const windows = cutWindows(units, opts.windowSize);
  const results: WindowResult[] = new Array(windows.length);
  let next = 0, done = 0;
  const worker = async () => {
    while (next < windows.length) {
      if (opts.signal?.aborted) throw new Error("aborted");
      const idx = next++;
      const [a, b] = windows[idx];
      let ctxFrom = a;
      for (let size = 0; ctxFrom > 0 && size < MAX_SIZE && !hardBreakAfter(units, ctxFrom - 1); ) size += units[--ctxFrom].size;
      const context = ctxFrom < a ? spanText(units, ctxFrom, a - 1) : undefined;
      const res = await sentenceWindow(units.slice(a, b + 1), ask, { context, glossary: opts.glossary, signal: opts.signal });
      results[idx] = { ...res, spans: res.spans.map((s) => ({ ...s, a: s.a + a, b: s.b + a })) };
      opts.onProgress?.(++done / Math.max(1, windows.length));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.parallel ?? 4, windows.length)) }, worker));
  const spans = enforceHardRules(units, results.flatMap((r) => r.spans));
  const stats: SentencingStats = {
    windows: windows.length,
    polishedWindows: results.filter((r) => r.polished).length,
    calls: results.reduce((n, r) => n + r.calls, 0),
    retries: results.reduce((n, r) => n + r.retries, 0),
    modelUnits: results.reduce((n, r) => n + r.modelUnits, 0),
    fallbackUnits: units.length - results.reduce((n, r) => n + r.modelUnits, 0),
    modelViolations: results.reduce((v, r) => addV(v, r.modelViolations), noV()),
    finalViolations: hardRuleViolations(units, spans),
  };
  return { segments: spansToSegments(units, spans), stats };
}
