/**
 * [INPUT]: X 账号、昵称、备注与互动记录。拼音函数由后台注入。
 * [OUTPUT]: 规范账号与头像地址，生成昵称、账号、备注和拼音检索串，按登录账号维护通讯录、互动去重、置顶和分组。
 * [POS]: X 常用 @ 的纯逻辑层。内容脚本、后台存储和设置页共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export interface XContact {
  handle: string;
  displayName: string;
  avatar: string;
  note: string;
  pinned: boolean;
  following?: boolean;
  replyCount: number;
  likeCount: number;
  repostCount: number;
  lastInteractionAt: number;
  activity: number;
  search: string;
  related?: boolean;
}

export interface XContactBook {
  seenAt: number;
  contacts: XContact[];
  removed: string[];
  receipts: string[];
}

export type XContactStore = Record<string, XContactBook>;

export type XInteractionKind = "reply" | "like" | "repost";

export type XContactOp =
  | { op: "owners" }
  | { op: "observe"; owner: string }
  | { op: "list"; owner: string }
  | {
      op: "interact";
      owner: string;
      kind: XInteractionKind;
      postId: string;
      contact: { handle: string; displayName?: string; avatar?: string };
    }
  | { op: "use"; owner: string; handle: string }
  | { op: "refresh"; owner: string; items: Array<{ handle: string; displayName?: string; avatar?: string }> }
  | {
      op: "follow";
      owner: string;
      items: Array<{ handle: string; displayName?: string; avatar?: string; following: boolean }>;
    }
  | { op: "put"; owner: string; contact: { handle: string; displayName?: string; note?: string; pinned?: boolean } }
  | { op: "remove"; owner: string; handle: string };

export type PinyinFn = (text: string) => string[];

export const MAX_CONTACTS = 4000;
export const MAX_RECEIPTS = 3000;
export const RECENT_DAYS = 14;
const DAY = 86_400_000;
const RESERVED = new Set(["home", "explore", "notifications", "messages", "settings", "compose", "i", "search", "intent", "share"]);

export function contactHandle(value: unknown): string {
  let text = String(value ?? "").trim();
  if (/^https?:/i.test(text)) {
    try {
      const u = new URL(text);
      if (!["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"].includes(u.hostname)) return "";
      if (u.username || u.password) return "";
      text = u.pathname.replace(/^\//, "").split("/")[0] ?? "";
    } catch {
      return "";
    }
  }
  text = text.replace(/^@/, "");
  if (!/^[a-zA-Z0-9_]{1,15}$/.test(text)) return "";
  const lower = text.toLowerCase();
  return RESERVED.has(lower) ? "" : lower;
}

export function avatarURL(value: unknown): string {
  try {
    const u = new URL(String(value ?? ""));
    if (u.protocol !== "https:" || u.username || u.password) return "";
    if (u.hostname === "pbs.twimg.com" && u.pathname.startsWith("/profile_images/")) return u.href;
    if (u.hostname === "abs.twimg.com" && u.pathname.startsWith("/sticky/default_profile_images/")) return u.href;
  } catch {
    /* 非法地址 */
  }
  return "";
}

export function cleanText(value: unknown, max: number): string {
  return Array.from(
    String(value ?? "")
      .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, max)
    .join("");
}

const HAN = /[\u3400-\u9fff]/;

/** 昵称、备注、账号，以及中文部分的全拼和首字母，统一小写。 */
export function buildSearchText(
  c: Pick<XContact, "handle" | "displayName" | "note">,
  toPinyin?: PinyinFn,
): string {
  const parts = [c.handle, c.displayName, c.note];
  if (toPinyin) {
    for (const source of [c.displayName, c.note]) {
      if (!source || !HAN.test(source)) continue;
      const syllables = toPinyin(source)
        .map((s) => s.toLowerCase().replace(/[^a-z0-9]/g, ""))
        .filter(Boolean);
      if (!syllables.length) continue;
      parts.push(syllables.join(""), syllables.map((s) => s[0]).join(""));
    }
  }
  return parts
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function normalizeQuery(query: unknown): string {
  return cleanText(query, 60).toLowerCase().replace(/^@/, "");
}

export function matchesQuery(c: Pick<XContact, "handle" | "displayName" | "note"> & { search?: string }, query: string): boolean {
  const q = normalizeQuery(query);
  if (!q) return true;
  const haystack = c.search || buildSearchText(c);
  if (haystack.includes(q)) return true;
  // 「xiang yang」与「xiangyang」等价。
  const compact = q.replace(/\s+/g, "");
  return compact !== q && haystack.replace(/\s+/g, "").includes(compact);
}

export function interactionScore(c: Pick<XContact, "replyCount" | "likeCount" | "repostCount">): number {
  return c.replyCount * 3 + c.repostCount * 2 + c.likeCount;
}

export function sortContacts(list: XContact[]): XContact[] {
  return list.slice().sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) ||
    interactionScore(b) - interactionScore(a) ||
    Number(b.activity > 0) - Number(a.activity > 0) ||
    Number(Boolean(b.following)) - Number(Boolean(a.following)) ||
    b.activity - a.activity ||
    a.handle.localeCompare(b.handle));
}

export function interactionLabel(c: Pick<XContact, "replyCount" | "likeCount" | "repostCount">): string {
  const parts: string[] = [];
  if (c.replyCount) parts.push(`回复 ${c.replyCount}`);
  if (c.likeCount) parts.push(`赞 ${c.likeCount}`);
  if (c.repostCount) parts.push(`转 ${c.repostCount}`);
  return parts.join(" · ");
}

export function contactGroup(c: Partial<XContact>, now = Date.now()): string {
  if (c.related) return "本帖相关";
  if (c.pinned) return "置顶";
  const last = c.lastInteractionAt ?? 0;
  if (last > 0 && last > now - RECENT_DAYS * DAY) return "最近互动";
  if (c.following) return "已关注";
  return "全部联系人";
}

/** 本帖相关的人排在前面，其余按置顶和最近互动。 */
export function mergeRelated(
  related: Array<Pick<XContact, "handle" | "displayName" | "avatar">>,
  items: XContact[],
  query = "",
): XContact[] {
  const seen = new Set<string>();
  const out: XContact[] = [];
  const known = new Map(items.map((c) => [c.handle, c]));
  for (const p of related) {
    if (seen.has(p.handle)) continue;
    const base = known.get(p.handle) ?? emptyContact(p.handle, p.displayName, p.avatar);
    if (!matchesQuery(base, query)) continue;
    seen.add(p.handle);
    out.push({ ...base, related: true });
  }
  for (const c of items) {
    if (seen.has(c.handle) || !matchesQuery(c, query)) continue;
    seen.add(c.handle);
    out.push(c);
  }
  return out;
}

export function emptyContact(handle: string, displayName = "", avatar = ""): XContact {
  return {
    handle,
    displayName: cleanText(displayName, 80),
    avatar: avatarURL(avatar),
    note: "",
    pinned: false,
    replyCount: 0,
    likeCount: 0,
    repostCount: 0,
    lastInteractionAt: 0,
    activity: 0,
    search: "",
  };
}

function emptyBook(now: number): XContactBook {
  return { seenAt: now, contacts: [], removed: [], receipts: [] };
}

function prune(book: XContactBook): void {
  if (book.contacts.length > MAX_CONTACTS) {
    const keep = sortContacts(book.contacts).slice(0, MAX_CONTACTS);
    book.contacts = keep;
  }
  if (book.receipts.length > MAX_RECEIPTS) book.receipts = book.receipts.slice(-MAX_RECEIPTS);
  if (book.removed.length > MAX_CONTACTS) book.removed = book.removed.slice(-MAX_CONTACTS);
}

function requireOwner(value: unknown): string {
  const owner = contactHandle(value);
  if (!owner) throw new Error("没有识别到登录的 X 账号");
  return owner;
}

export interface OpContext {
  now?: number;
  toPinyin?: PinyinFn;
}

/** 在内存中执行一次通讯录操作。changed 为真时调用方负责落盘。 */
export function applyContactOp(
  store: XContactStore,
  op: XContactOp,
  ctx: OpContext = {},
): { changed: boolean; result: unknown } {
  const now = ctx.now ?? Date.now();
  const index = (c: XContact) => {
    c.search = buildSearchText(c, ctx.toPinyin);
    return c;
  };
  if (op.op === "owners") {
    const owners = Object.entries(store)
      .map(([handle, book]) => ({ handle, seenAt: book.seenAt, count: book.contacts.length }))
      .sort((a, b) => b.seenAt - a.seenAt);
    return { changed: false, result: owners };
  }
  const owner = requireOwner(op.owner);
  const existing = store[owner];
  if (op.op === "list") {
    return { changed: false, result: sortContacts(existing?.contacts ?? []) };
  }
  const book = existing ?? (store[owner] = emptyBook(now));
  const find = (handle: string) => book.contacts.find((c) => c.handle === handle);
  switch (op.op) {
    case "observe": {
      const changed = !existing || now - book.seenAt > 3_600_000;
      book.seenAt = now;
      return { changed, result: { owner } };
    }
    case "interact": {
      const handle = contactHandle(op.contact?.handle);
      if (!["reply", "like", "repost"].includes(op.kind)) throw new Error("互动类型无效");
      if (!/^\d{1,25}$/.test(String(op.postId ?? ""))) throw new Error("帖子编号无效");
      if (!handle || handle === owner) return { changed: !existing, result: { recorded: false } };
      const receipt = `${op.kind}:${op.postId}`;
      if (book.receipts.includes(receipt) || book.removed.includes(handle)) {
        return { changed: !existing, result: { recorded: false } };
      }
      book.receipts.push(receipt);
      const contact = find(handle) ?? emptyContact(handle);
      if (!book.contacts.includes(contact)) book.contacts.push(contact);
      const name = cleanText(op.contact.displayName, 80);
      const avatar = avatarURL(op.contact.avatar);
      if (name) contact.displayName = name;
      if (avatar) contact.avatar = avatar;
      if (op.kind === "reply") contact.replyCount += 1;
      else if (op.kind === "like") contact.likeCount += 1;
      else contact.repostCount += 1;
      contact.lastInteractionAt = now;
      contact.activity = now;
      index(contact);
      prune(book);
      return { changed: true, result: { recorded: true, contact } };
    }
    case "use": {
      const contact = find(contactHandle(op.handle));
      if (!contact) return { changed: false, result: {} };
      contact.activity = now;
      return { changed: true, result: {} };
    }
    case "refresh": {
      let changed = false;
      for (const item of (Array.isArray(op.items) ? op.items : []).slice(0, 60)) {
        const contact = find(contactHandle(item?.handle));
        if (!contact) continue;
        const name = cleanText(item.displayName, 80);
        const avatar = avatarURL(item.avatar);
        if ((name && name !== contact.displayName) || (avatar && avatar !== contact.avatar)) {
          contact.displayName = name || contact.displayName;
          contact.avatar = avatar || contact.avatar;
          index(contact);
          changed = true;
        }
      }
      return { changed, result: {} };
    }
    case "follow": {
      let changed = !existing;
      let added = 0;
      for (const item of (Array.isArray(op.items) ? op.items : []).slice(0, 200)) {
        const handle = contactHandle(item?.handle);
        if (!handle || handle === owner) continue;
        if (item.following === true) {
          if (book.removed.includes(handle)) continue;
          const existingContact = find(handle);
          const name = cleanText(item.displayName, 80);
          const avatar = avatarURL(item.avatar);
          if (!existingContact) {
            const contact = emptyContact(handle, name, avatar);
            contact.following = true;
            index(contact);
            book.contacts.push(contact);
            changed = true;
            added += 1;
          } else {
            let dirty = false;
            if (!existingContact.following) {
              existingContact.following = true;
              dirty = true;
            }
            if (name && name !== existingContact.displayName) {
              existingContact.displayName = name;
              dirty = true;
            }
            if (avatar && avatar !== existingContact.avatar) {
              existingContact.avatar = avatar;
              dirty = true;
            }
            if (dirty) {
              index(existingContact);
              changed = true;
            }
          }
        } else if (item.following === false) {
          const existingContact = find(handle);
          if (existingContact?.following) {
            existingContact.following = false;
            changed = true;
            if (
              !existingContact.pinned &&
              !existingContact.note &&
              !existingContact.activity &&
              !existingContact.replyCount &&
              !existingContact.likeCount &&
              !existingContact.repostCount
            ) {
              book.contacts = book.contacts.filter((c) => c.handle !== handle);
            }
          }
        }
      }
      if (changed) prune(book);
      return { changed, result: { added } };
    }
    case "put": {
      const handle = contactHandle(op.contact?.handle);
      if (!handle || handle === owner) throw new Error("请填写其他人的 @账号或 X 主页链接");
      book.removed = book.removed.filter((h) => h !== handle);
      const contact = find(handle) ?? emptyContact(handle);
      const added = !book.contacts.includes(contact);
      if (added) {
        contact.activity = now;
        book.contacts.push(contact);
      }
      if (typeof op.contact.displayName === "string") contact.displayName = cleanText(op.contact.displayName, 80) || contact.displayName;
      if (typeof op.contact.note === "string") contact.note = cleanText(op.contact.note, 160);
      if (typeof op.contact.pinned === "boolean") contact.pinned = op.contact.pinned;
      index(contact);
      prune(book);
      return { changed: true, result: { added, contact } };
    }
    case "remove": {
      const handle = contactHandle(op.handle);
      if (!handle) throw new Error("账号无效");
      book.contacts = book.contacts.filter((c) => c.handle !== handle);
      if (!book.removed.includes(handle)) book.removed.push(handle);
      return { changed: true, result: {} };
    }
  }
  return { changed: false, result: null };
}
