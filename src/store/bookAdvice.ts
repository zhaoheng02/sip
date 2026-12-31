/**
 * [INPUT]: shelfPlan 提供想读与确认版本。当前会话、书架、微信摘录与知识本。只读本机快照。
 * [OUTPUT]: 按上一轮顺序解析指代。交给原生层的候选只含编号和类型。
 * [POS]: assistant 在创建本轮后调用。划线与批注只在本机匹配。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { localKey, privateKey, planValues } from "../shelfPlan";
import type { AssistantMessage } from "../types";
import { bookRequest, lookupTerm, recommendBooks, type BookChoice, type ShelfEntry } from "../utils/bookAdvice";
import { gutenbergOnShelf } from "../utils/gutenbergShelf";
import { books, weReadBooks, reloadBooks, reloadWeReadStatus, ensureShelfLinks } from "./bookStore";
import { highlights, loadHighlights } from "./appStore";

function hasActiveTeachCard(rows: AssistantMessage[]): boolean {
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i];
    if (m.role !== "assistant" || !m.content?.trim()) continue;
    const fenceRe = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)^[ \t]{0,3}\1[ \t]*$/gm;
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(m.content)) !== null) {
      const header = match[2].trim().toLowerCase();
      if (header !== "sip-recall" && !header.startsWith("sip-ui recall")) continue;
      const body = match[3];
      if (/(?:^(?:role|stage|phase)\s*[:：]\s*["']?(?:probe|predict|check|transfer)["']?\s*$|["']role["']\s*:\s*["'](?:probe|predict|check|transfer)["'])/im.test(body)) {
        return true;
      }
    }
    return false;
  }
  return false;
}

export function advicePlan(
  q: string,
  rows: AssistantMessage[],
  session: string,
  restricted: boolean,
  highlightId?: string,
) {
  if (!highlightId && hasActiveTeachCard(rows) && !/退出学透|结束学透|不学了|荐书|推书|推荐.*书/.test(q)) {
    return;
  }
  const last = rows.at(-1)?.picks?.filter((b) => b.reasonCode === "book_advice") ?? [];
  // 沿着当前连续荐书轮次回溯。换书不应丢失原始范围，也不能轮流显示同两本。
  let original: string | undefined;
  const skipped: typeof last = [];
  for (let i = rows.length - 1; i > 0; i -= 2) {
    const cards = rows[i].picks?.filter((b) => b.reasonCode === "book_advice");
    if (!cards?.length || rows[i - 1].role !== "user") break;
    original = rows[i - 1].content;
    if (i < rows.length - 1) skipped.push(...cards);
    if (!bookRequest(original, "推荐书籍")?.alternate) break;
  }
  const request = bookRequest(highlightId ? "根据这条划线推荐书籍" : q, original);
  if (!request) return;
  return (async () => {
    request.private ||= restricted;
    const previous: BookChoice[] = (request.alternate ? [...last, ...skipped] : last).map((b) => ({
      title: b.titleZh || b.title,
      author: b.sourceName,
      id: b.id,
      language: "",
      kind: "local",
    }));
    if (request.alternate && /这条划线/.test(request.query)) highlightId ||= last[0]?.reasonSubject || undefined;
    const shelf: ShelfEntry[] = [];
    const linked = new Map<string, string>();
    if (!request.private) {
      await Promise.all([loadHighlights(), reloadBooks(), ensureShelfLinks()]);
      await reloadWeReadStatus();
      const imported = new Map([...gutenbergOnShelf(books())].map(([gid, id]) => [id, gid]));
      for (const b of books()) {
        shelf.push({
          id: b.id,
          title: b.title,
          author: b.author,
          language: b.language,
          progress: b.progressFraction,
          wanted: !!planValues()["want:" + localKey(b.id, b.fileHash)],
          finished: b.status === "finished",
          publicId: imported.get(b.id),
          cloud: b.syncStatus === "cloud_only",
          description: [b.currentChapter, b.tags, b.description].join(" "),
        });
      }
      const available = new Set(books().map((b) => b.id));
      for (const b of weReadBooks()) {
        if (b.localBookId && available.has(b.localBookId)) {
          linked.set(b.bookId, b.localBookId);
          continue;
        }
        shelf.push({
          id: b.bookId,
          title: b.title,
          author: b.author,
          excerpt: true,
          wanted: !!planValues()["want:" + privateKey(b.bookId)],
          finished: b.finishReading,
        });
      }
    }
    const notes = request.private
      ? []
      : highlights()
          .slice(0, 400)
          .map((n) => ({
            id: n.id,
            source: linked.get(n.sourceId.replace(/^weread:/, "")) || n.sourceId.replace(/^weread:/, ""),
            quote: n.quoteOrig,
            note: n.note,
          }));
    const chosen = highlightId && !request.private ? highlights().find((h) => h.id === highlightId) : undefined;
    const context = chosen ? chosen.note + " " + chosen.quoteOrig : "";
    const candidates = highlightId && !chosen ? [] : recommendBooks(request, shelf, notes, previous, context);
    const choices = candidates.map(({ id, kind, evidence }) => ({ id, kind, evidence: chosen?.id || evidence }));
    const lookup = lookupTerm(request, previous);
    const suggest =
      !highlightId &&
      request.ordinal < 0 &&
      !request.alternate &&
      !request.query.includes("《") &&
      !/划线|笔记|批注/.test(request.query);
    return {
      session,
      choices,
      lookup,
      suggest,
      count: request.count,
      private: request.private,
      local: request.local,
      ready: request.ready,
    };
  })();
}
