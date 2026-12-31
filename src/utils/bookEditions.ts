/**
 * [INPUT]: gutenbergShelf 按书号提供译名和荐语。已启用目录和本机入库回执。publicBooks 统一作者名、语种与文件地址。
 * [OUTPUT]: collectWorks 按作品聚合版本。推荐本机副本、精排 EPUB、普通 EPUB 和其他文件。
 * [POS]: 只合并展示。下载仍由各自书库完成。未知作者、改编、卷次和不同语言独立展示。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { ExternalBookCandidate, GutenbergResult } from "../types";
import { editionKey, fineEdition, versionKey } from "./publicBooks";
import { pickById } from "./gutenbergShelf";

export type Edition = {
  title: string; author: string; language: string; key: string; local?: string;
  source: string; format: string; detail: string; fine: boolean; cover: string;
  gut?: GutenbergResult; external?: ExternalBookCandidate;
};
export type Work = { key: string; choices: Edition[]; alias: string; intro: string };
export interface BookBucket {
  id: string; name: string; accountScoped?: boolean; kind: "opds" | "plugin"; results: ExternalBookCandidate[];
}

function rank(e: Edition) {
  const short = /节选|节译|缩写版|\babridged\b/i.test(e.title);
  return (e.local ? 100 : 0) + (short ? 0 : 10) + (e.format === "epub" ? e.fine ? 4 : 3 : e.format === "pdf" ? 2 : 1);
}

export function collectWorks(gutenberg: GutenbergResult[], buckets: BookBucket[],
  local: Map<string,string>, imported: Record<string,string>, query: string) {
  const files = new Map<string, Edition>();
  function add(e: Edition) {
    e.local ||= imported[e.key];
    const prev = files.get(e.key);
    if (!prev || rank(e) > rank(prev)) files.set(e.key,e);
  }
  for (const b of gutenberg) {
    const pick = pickById(b.id);
    add({ title:b.title, author:b.author, language:b.language || pick?.language || "",
      key:"gutenberg:" + b.id, source:"Project Gutenberg", format:"epub", detail:"#" + b.id,
      fine:false, cover:b.coverUrl, gut:b, local:local.get(b.id) });
  }
  for (const bucket of buckets) for (const b of bucket.results) {
    const key = bucket.kind === "plugin" ? JSON.stringify(["plugin",bucket.id,b.id]) :
      bucket.accountScoped ? JSON.stringify([bucket.id,b.downloadUrl]) : versionKey(b.downloadUrl);
    add({ title:b.title, author:b.authors.join("、"), language:b.language || "", key,
      source:bucket.name, format:b.format.toLowerCase(), detail:[b.publisher,b.size].filter(Boolean).join(" · "),
      fine:fineEdition(b.downloadUrl), cover:b.coverUrl, local:b.localBookId,
      external:{...b,sourceKind:bucket.kind,sourceId:bucket.id} });
  }
  const works = new Map<string, Work>();
  for (const e of files.values()) {
    const lang = e.language || (e.gut && /^[A-Za-z]/.test(e.title) && !/\([^)]+\)$/.test(e.title) ? "en" : "");
    const key = editionKey(e.title,e.author,lang) || e.key;
    const work = works.get(key) || { key, choices:[] as Edition[], alias:"", intro:"" };
    work.choices.push(e);
    if (e.gut) {
      const pick = pickById(e.gut.id);
      work.alias ||= pick?.alias || "";
      work.intro ||= pick?.intro || "";
    }
    works.set(key,work);
  }
  const rows = [...works.values()];
  for (const row of rows) row.choices.sort((a,b) => rank(b) - rank(a));
  const q = query.trim().toLowerCase().replace(/^《(.+)》$/, "$1");
  const exact = (w: Work) => Number(w.alias === q || w.choices.some(e => e.title.toLowerCase() === q));
  return rows.sort((a,b) => exact(b)-exact(a));
}
