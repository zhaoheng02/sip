/**
 * [INPUT]: X 发帖框光标、本机通讯录、当前页面可见的帖子作者。
 * [OUTPUT]: 在发帖和回复工具栏加 @ 按钮，输入 @@ 也可打开；按昵称、账号、备注或拼音找人，回车插入，Shift+回车插入后继续选。
 * [POS]: X 常用 @ 的界面层。插入通过 X 自己的粘贴处理完成，保持草稿状态与撤销记录一致，不读写系统剪贴板。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  avatarURL,
  contactGroup,
  contactHandle,
  interactionLabel,
  mergeRelated,
  type XContact,
} from "./contacts.ts";
import { ARTICLE, EDITOR, composerScope, currentOwner, isDarkPage, readPost } from "./dom.ts";

export interface MentionHost {
  list(owner: string): Promise<XContact[]>;
  use(owner: string, handle: string): void;
  manage(): Promise<void>;
}

const ICON = {
  at: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  out: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7h10v10M7 17 17 7"/></svg>',
};

const CSS = `
:host{display:inline-flex;flex:none;align-self:center;width:var(--qm-button-size,36px);height:var(--qm-button-size,36px);margin:0;color:var(--qm-accent,#1d9bf0);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
*{box-sizing:border-box}[hidden]{display:none!important}button,input{font:inherit;color:inherit}button{cursor:pointer}
button:focus-visible,input:focus-visible{outline:1px solid #888;outline-offset:2px}
svg{width:16px;height:16px;flex:none}
.launch,.close{border:0;background:transparent;border-radius:50%;display:grid;place-items:center;color:inherit}
.close{width:28px;height:28px;padding:6px}.close:hover{background:var(--qm-hover)}.close:active{opacity:.7}
.launch{width:100%;height:100%;padding:0;color:var(--qm-accent,#1d9bf0);transition:background-color .2s}
.launch:hover,.launch[aria-expanded=true]{background:color-mix(in srgb,currentColor 10%,transparent)}
.launch:active{background:color-mix(in srgb,currentColor 18%,transparent)}
.launch svg{width:var(--qm-icon-size,20px);height:var(--qm-icon-size,20px)}
.picker{display:flex;flex-direction:column;position:fixed;inset:auto;margin:0;width:min(330px,calc(100vw - 24px));max-height:440px;overflow:hidden;padding:0;background:var(--qm-bg);color:var(--qm-ink);border:1px solid var(--qm-line);border-radius:10px;box-shadow:0 8px 30px #0003;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
.head{flex:none;display:flex;align-items:center;justify-content:space-between;padding:10px 10px 0 12px;font-weight:600}
.search{flex:none;display:flex;align-items:center;gap:8px;border:1px solid var(--qm-line);border-radius:6px;margin:8px 12px;padding:7px 10px;color:var(--qm-muted)}
.search:focus-within{border-color:var(--qm-muted)}
.search input{background:transparent;border:0;outline:0!important;width:100%;min-width:0;padding:0;font-size:12.5px;color:var(--qm-ink)}
.list{min-height:0;flex:1;padding:0 6px 4px;overflow:auto;max-height:280px;overscroll-behavior:contain}
.option{width:100%;display:flex;align-items:center;gap:10px;border:0;border-radius:6px;padding:8px 7px;text-align:left;background:transparent;transition:background-color .12s}
.option[aria-selected=true],.option:hover{background:var(--qm-hover)}
.option:active{opacity:.75}
.avatar{width:32px;height:32px;border-radius:50%;background:var(--qm-hover);position:relative;overflow:hidden;display:grid;place-items:center;flex:none;font-size:12px;color:var(--qm-muted)}
.avatar img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.info{display:grid;gap:1px;min-width:0;flex:1}
.info b{font-size:12.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.info small{font-size:11px;color:var(--qm-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.group{margin:8px 7px 2px;font-size:11px;color:var(--qm-muted)}
.badge{font-size:10px;color:var(--qm-muted);flex:none}
.empty{padding:22px 15px;text-align:center;color:var(--qm-muted);font-size:12px;margin:0}
.foot{flex:none;padding:9px 12px;display:flex;align-items:center;justify-content:space-between;gap:12px;border-top:1px solid var(--qm-line);font-size:11px;color:var(--qm-muted)}
.tips{display:flex;gap:10px;flex-wrap:wrap;min-width:0}
.tips kbd{font:inherit;color:var(--qm-ink)}
.manage{display:inline-flex;align-items:center;gap:3px;white-space:nowrap;background:transparent;border:0;border-radius:4px;padding:2px 4px;color:inherit;font-size:11px;transition:color .12s,background-color .12s}
.manage svg{width:13px;height:13px}
.manage:hover{color:var(--qm-ink);background:var(--qm-hover)}
.manage:disabled{opacity:.6;cursor:default}
.error{margin:0 12px 8px;font-size:11.5px;color:#d9480f}
`;

const errorText = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /Extension context invalidated/i.test(message)
    ? "插件已更新，请保存草稿后刷新页面。"
    : message || "没有加载成功，请稍后重试。";
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
}

function icon(svg: string): HTMLElement {
  const span = el("span");
  span.style.display = "contents";
  span.innerHTML = svg;
  return span;
}

// ----------------------------------------------------------- 光标与插入

interface SavedCaret {
  range: Range;
  text: string;
}

export function saveCaret(editor: HTMLElement): SavedCaret | null {
  const selection = editor.ownerDocument.getSelection();
  if (!selection?.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.commonAncestorContainer)) return null;
  return { range: range.cloneRange(), text: editor.textContent ?? "" };
}

function caretOffsets(editor: HTMLElement, range: Range): [number, number] {
  const prefix = editor.ownerDocument.createRange();
  prefix.selectNodeContents(editor);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  prefix.setEnd(range.endContainer, range.endOffset);
  return [start, prefix.toString().length];
}

function rangeAtOffsets(editor: HTMLElement, start: number, end: number): Range {
  const doc = editor.ownerDocument;
  const range = doc.createRange();
  const walker = doc.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  let n: Node | null;
  let at = 0;
  let first: [Node, number] | null = null;
  let last: [Node, number] | null = null;
  while ((n = walker.nextNode())) {
    const size = n.textContent?.length ?? 0;
    if (!first && start <= at + size) first = [n, start - at];
    if (end <= at + size) {
      last = [n, end - at];
      break;
    }
    at += size;
  }
  if (first && last) {
    range.setStart(...first);
    range.setEnd(...last);
  } else if (start === 0 && end === 0) {
    range.selectNodeContents(editor.querySelector('[data-block="true"]') ?? editor);
    range.collapse(false);
  } else {
    throw new Error("无法恢复插入位置，请重新选择。");
  }
  return range;
}

const tick = (view: Window) => new Promise<void>((resolve) => view.setTimeout(resolve, 0));
const MOVED = "正文或光标已变化。请点回插入位置，再打开 @。";

export async function insertMention(editor: HTMLElement, saved: SavedCaret | null, rawHandle: string, displayName = ""): Promise<string> {
  const handle = contactHandle(rawHandle);
  if (!handle || !editor.isConnected || !saved || editor.textContent !== saved.text || !editor.contains(saved.range.commonAncestorContainer)) {
    throw new Error(MOVED);
  }
  const doc = editor.ownerDocument;
  const view = doc.defaultView!;
  const selection = doc.getSelection()!;
  const range = saved.range.cloneRange();
  range.collapse(false);
  const startEl = range.startContainer.nodeType === 1 ? (range.startContainer as Element) : range.startContainer.parentElement;
  const block = (startEl?.closest('[data-block="true"]') as HTMLElement | null) ?? editor;
  const prefix = doc.createRange();
  prefix.selectNodeContents(block);
  prefix.setEnd(range.startContainer, range.startOffset);
  const text = prefix.toString();
  const partial = text.match(/(?:^|\s)(@@?[a-zA-Z0-9_]{0,15})$/);
  if (partial) {
    let offset = text.length - partial[1]!.length;
    const walker = doc.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      const len = n.textContent?.length ?? 0;
      if (offset <= len) {
        range.setStart(n, offset);
        break;
      }
      offset -= len;
    }
  }
  const suffix = doc.createRange();
  suffix.selectNodeContents(block);
  suffix.setStart(range.endContainer, range.endOffset);
  const nextIsSpace = /^\s/.test(suffix.toString());
  const [start, end] = caretOffsets(editor, range);
  editor.focus({ preventScroll: true });
  // Draft 在焦点提交完成前会忽略选区更新。
  await tick(view);
  if (!editor.isConnected || editor.textContent !== saved.text || doc.activeElement !== editor) throw new Error(MOVED);
  selection.removeAllRanges();
  selection.addRange(rangeAtOffsets(editor, start, end));
  // 中性的 Shift 松开让 React 同步受控选区，不输入也不移动光标。
  editor.dispatchEvent(new view.KeyboardEvent("keyup", { key: "Shift", bubbles: true }));
  await tick(view);
  const current = selection.rangeCount ? selection.getRangeAt(0) : null;
  if (!editor.isConnected || editor.textContent !== saved.text || doc.activeElement !== editor || !current || !editor.contains(current.commonAncestorContainer)) {
    throw new Error(MOVED);
  }
  const [actualStart, actualEnd] = caretOffsets(editor, current);
  if (actualStart !== start || actualEnd !== end) throw new Error("插入位置已变化，请重新选择。");
  const name = Array.from(
    displayName.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim(),
  ).slice(0, 80).join("");
  // 昵称作为纯文本，不能变成另一个 @。
  const readable = name && name.replace(/^@/, "").toLowerCase() !== handle ? name.replace(/@/g, "＠") + " " : "";
  const value = (partial || !text || /\s$/.test(text) ? "" : " ") + readable + `@${handle}` + (nextIsSpace ? "" : " ");
  const expected = saved.text.slice(0, start) + value + saved.text.slice(end);
  // X 的粘贴处理会同时更新 Draft 状态和撤销记录。数据只在事件内，不碰系统剪贴板。
  let handled = false;
  if (view.DataTransfer && view.ClipboardEvent) {
    const data = new view.DataTransfer();
    data.setData("text/plain", value);
    const paste = new view.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
    editor.dispatchEvent(paste);
    handled = paste.defaultPrevented;
    await tick(view);
  }
  // 普通可编辑区没有合成粘贴的默认行为。Draft 编辑器绝不走这条兜底。
  if (!handled && editor.textContent === saved.text && !editor.querySelector('[data-contents="true"],[data-editor]')) {
    if (!editor.isConnected || doc.activeElement !== editor) throw new Error("插入位置已变化，请重新选择。");
    doc.execCommand?.("insertText", false, value);
  }
  // 普通可编辑区会把行尾空格存成不换行空格。
  const plain = (s: string | null) => (s ?? "").replace(/\u00a0/g, " ");
  if (plain(editor.textContent) !== plain(expected)) throw new Error("没能插入，请检查正文后重试。");
  if (nextIsSpace) (selection as Selection & { modify?: (a: string, b: string, c: string) => void }).modify?.("move", "forward", "character");
  return value;
}

// ----------------------------------------------------------- 选择器

interface PickerState {
  host: HTMLElement;
  editor: HTMLElement;
  scope: Element;
  pop: HTMLElement;
  saved: SavedCaret | null;
  owner: string;
  items: XContact[];
  index: number;
  anchor: DOMRect | null;
  added: Set<string>;
  inserting: boolean;
  open(anchor: DOMRect | null): void;
  hide(restore?: boolean): void;
  position(): void;
  sync(): void;
  dispose(): void;
}

export class XMentionPicker {
  private enabled = false;
  private states = new Map<HTMLElement, PickerState>();
  private openState: PickerState | null = null;
  /** 回复弹窗打开前点过的帖子作者。 */
  private replyTarget: { handle: string; displayName: string; avatar: string; at: number } | null = null;
  private host: MentionHost;

  constructor(host: MentionHost) {
    this.host = host;
    document.addEventListener("pointerdown", (e) => {
      if (this.openState && !e.composedPath().includes(this.openState.host)) this.openState.hide();
    }, true);
    document.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      const reply = (e.target as Element | null)?.closest?.('[data-testid="reply"]');
      const article = reply?.closest(ARTICLE);
      const post = article ? readPost(article) : null;
      this.replyTarget = post ? { handle: post.handle, displayName: post.displayName, avatar: post.avatar, at: Date.now() } : null;
    }, true);
    window.addEventListener("resize", () => this.openState?.position());
    window.addEventListener("scroll", () => this.openState?.hide(), { passive: true });
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      for (const s of this.states.values()) s.dispose();
      this.states.clear();
    }
  }

  scan(): void {
    const owner = currentOwner();
    for (const [editor, s] of this.states) {
      if (!this.enabled || !owner || !editor.isConnected || !s.host.isConnected) {
        s.dispose();
        this.states.delete(editor);
      }
    }
    if (!this.enabled || !owner) return;
    for (const editor of document.querySelectorAll<HTMLElement>(EDITOR)) {
      if (this.states.has(editor)) continue;
      const scope = composerScope(editor);
      if (scope) this.setup(editor, scope);
    }
    for (const s of this.states.values()) s.sync();
  }

  /** 本帖作者优先，其次是当前帖子页上的其他人。 */
  private related(editor: HTMLElement, owner: string) {
    const out: Array<Pick<XContact, "handle" | "displayName" | "avatar">> = [];
    const add = (p: { handle: string; displayName: string; avatar: string } | null | undefined) => {
      if (p?.handle && p.handle !== owner && !out.some((o) => o.handle === p.handle)) out.push(p);
    };
    if (editor.closest('[role="dialog"]') && this.replyTarget && Date.now() - this.replyTarget.at < 10 * 60_000) add(this.replyTarget);
    if (/^\/\w+\/status\/\d+/.test(location.pathname)) {
      for (const article of document.querySelectorAll(ARTICLE)) add(readPost(article));
    }
    return out.slice(0, 6);
  }

  private setup(editor: HTMLElement, scope: Element): void {
    const toolbar = scope.querySelector('[data-testid="toolBar"]');
    if (!toolbar) return;
    const hostEl = el("span", "sip-x-mention-host");
    const root = hostEl.attachShadow({ mode: "open" });
    const style = el("style");
    style.textContent = CSS;
    const launcher = el("button", "launch");
    launcher.type = "button";
    launcher.setAttribute("aria-label", "常用 @");
    launcher.setAttribute("aria-haspopup", "dialog");
    launcher.setAttribute("aria-expanded", "false");
    launcher.append(icon(ICON.at));
    const pop = el("section", "picker");
    pop.setAttribute("popover", "manual");
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "常用 @");
    pop.hidden = true;
    const head = el("div", "head", "常用 @");
    const close = el("button", "close");
    close.type = "button";
    close.setAttribute("aria-label", "关闭");
    close.append(icon(ICON.close));
    head.append(close);
    const search = el("label", "search");
    const input = el("input");
    input.placeholder = "昵称、拼音、账号或备注";
    input.setAttribute("aria-label", "搜索联系人");
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-controls", "sip-x-options");
    input.maxLength = 60;
    search.append(icon(ICON.search), input);
    const list = el("div", "list");
    list.id = "sip-x-options";
    list.setAttribute("role", "listbox");
    const error = el("p", "error");
    error.setAttribute("role", "status");
    error.hidden = true;
    const foot = el("div", "foot");
    const tips = el("div", "tips");
    tips.innerHTML = "<span><kbd>回车</kbd> 插入</span><span><kbd>Shift+回车</kbd> 继续选人</span>";
    const manage = el("button", "manage", "管理");
    manage.type = "button";
    manage.append(icon(ICON.out));
    foot.append(tips, manage);
    pop.append(head, search, list, error, foot);
    root.append(style, launcher, pop);

    const showError = (e: unknown) => {
      error.textContent = errorText(e);
      error.hidden = false;
      state.position();
    };

    let styled = false;
    const sync = () => {
      const row = toolbar.querySelector('[data-testid="ScrollSnap-List"],[role="tablist"]') ?? toolbar.querySelector("nav");
      const targetParent = row ?? toolbar;
      if (hostEl.parentElement === targetParent && styled) return;
      if (row) {
        if (hostEl.parentElement !== row) row.append(hostEl);
      } else if (hostEl.parentElement !== toolbar) {
        toolbar.insertBefore(hostEl, toolbar.lastElementChild);
      }
      const reference = toolbar.querySelector('[data-testid="gifSearchButton"],[data-testid="createPollButton"],[data-testid="scheduleOption"]') ??
        Array.from(row?.querySelectorAll("button") ?? []).find((b) => b.querySelector("svg") && !b.disabled);
      const glyph = reference?.querySelector("svg");
      if (!reference || !glyph) return;
      const size = Math.min(48, Math.max(28, parseFloat(getComputedStyle(reference).width) || reference.getBoundingClientRect().width || 36));
      const iconSize = Math.min(28, Math.max(16, parseFloat(getComputedStyle(glyph).width) || 20));
      for (const [k, v] of Object.entries({ "--qm-accent": getComputedStyle(glyph).color, "--qm-button-size": `${size}px`, "--qm-icon-size": `${iconSize}px` })) {
        if (hostEl.style.getPropertyValue(k) !== v) hostEl.style.setProperty(k, v);
      }
      styled = true;
    };

    const remember = () => {
      const c = saveCaret(editor);
      if (c) state.saved = c;
    };

    const markSelected = () => {
      const options = list.querySelectorAll<HTMLElement>(".option");
      options.forEach((b, i) => b.setAttribute("aria-selected", String(i === state.index)));
      const b = options[state.index];
      if (b) {
        input.setAttribute("aria-activedescendant", b.id);
        b.scrollIntoView?.({ block: "nearest" });
      } else {
        input.removeAttribute("aria-activedescendant");
      }
    };

    let all: XContact[] = [];
    let related: Array<Pick<XContact, "handle" | "displayName" | "avatar">> = [];

    const renderList = () => {
      const items = mergeRelated(related, all, input.value).filter((c) => !state.added.has(c.handle)).slice(0, 30);
      state.items = items;
      state.index = 0;
      list.replaceChildren();
      if (!items.length) {
        list.append(el("p", "empty", input.value ? "没有找到，换个关键词试试。" : "还没有常用联系人。浏览关注页，或回复、点赞、转帖后会自动收录，也可以在「管理」里添加。"));
      } else {
        let last = "";
        const grouped = items.length > 3;
        items.forEach((c, i) => {
          const g = contactGroup(c);
          if (grouped && g !== last) {
            const h = el("p", "group", g);
            h.setAttribute("role", "presentation");
            list.append(h);
            last = g;
          }
          const b = el("button", "option");
          b.type = "button";
          b.id = `sip-x-option-${i}`;
          b.tabIndex = -1;
          b.setAttribute("role", "option");
          const avatar = el("span", "avatar", (c.displayName || c.handle).slice(0, 1).toUpperCase());
          if (avatarURL(c.avatar)) {
            const img = el("img");
            img.src = c.avatar;
            img.alt = "";
            img.referrerPolicy = "no-referrer";
            img.onerror = () => img.remove();
            avatar.append(img);
          }
          const info = el("span", "info");
          const meta = [`@${c.handle}`];
          const detail = c.note || interactionLabel(c) || (c.following ? "已关注" : "");
          if (detail) meta.push(detail);
          info.append(el("b", undefined, c.displayName || `@${c.handle}`), el("small", undefined, meta.join(" · ")));
          b.append(avatar, info);
          if (c.pinned && !c.related) b.append(el("span", "badge", "置顶"));
          b.onmousedown = (e) => e.preventDefault();
          b.onclick = (e) => void choose(items[i], e.shiftKey);
          list.append(b);
        });
      }
      markSelected();
      state.position();
    };

    const choose = async (c: XContact | undefined, keep = false) => {
      if (!c || state.inserting) return;
      state.inserting = true;
      error.hidden = true;
      try {
        if (currentOwner() !== state.owner) throw new Error("登录账号已切换，请重新打开 @。");
        await insertMention(editor, state.saved, c.handle, c.displayName);
        this.host.use(state.owner, c.handle);
        if (keep) {
          remember();
          state.added.add(c.handle);
          input.value = "";
          input.focus({ preventScroll: true });
          renderList();
        } else {
          state.hide();
        }
      } catch (e) {
        showError(e);
      } finally {
        state.inserting = false;
      }
    };

    const state: PickerState = {
      host: hostEl,
      editor,
      scope,
      pop,
      saved: null,
      owner: "",
      items: [],
      index: 0,
      anchor: null,
      added: new Set(),
      inserting: false,
      sync,
      position: () => {
        if (pop.hidden) return;
        const r = state.anchor ?? launcher.getBoundingClientRect();
        const w = pop.getBoundingClientRect().width;
        pop.style.left = `${Math.max(12, Math.min(r.left, innerWidth - w - 12))}px`;
        pop.style.maxHeight = `${Math.max(170, Math.min(440, innerHeight - 24))}px`;
        const h = pop.getBoundingClientRect().height;
        const top = r.bottom + 8 + h < innerHeight - 12 ? r.bottom + 8 : r.top - h - 8;
        pop.style.top = `${Math.max(12, Math.min(top, innerHeight - h - 12))}px`;
      },
      hide: (restore = false) => {
        if (pop.hidden) return;
        try {
          pop.hidePopover?.();
        } catch {
          /* 已关闭 */
        }
        pop.hidden = true;
        launcher.setAttribute("aria-expanded", "false");
        if (this.openState === state) this.openState = null;
        if (restore && editor.isConnected) {
          editor.focus({ preventScroll: true });
          if (state.saved && editor.contains(state.saved.range.commonAncestorContainer)) {
            const s = document.getSelection();
            s?.removeAllRanges();
            s?.addRange(state.saved.range);
          }
        }
      },
      open: (anchor) => {
        this.openState?.hide();
        const owner = currentOwner();
        if (!owner) return;
        remember();
        if (!state.saved) {
          editor.focus({ preventScroll: true });
          remember();
        }
        state.owner = owner;
        state.anchor = anchor;
        state.added = new Set();
        related = this.related(editor, owner);
        const palette = isDarkPage()
          ? { bg: "#16181c", ink: "#e7e9ea", line: "#2f3336", muted: "#8b98a5", hover: "#22262b" }
          : { bg: "#fff", ink: "#0f1419", line: "#e5e7eb", muted: "#536471", hover: "#f2f4f5" };
        for (const [k, v] of Object.entries(palette)) hostEl.style.setProperty(`--qm-${k}`, v);
        input.value = "";
        error.hidden = true;
        list.replaceChildren(el("p", "empty", "正在读取…"));
        pop.hidden = false;
        try {
          pop.showPopover?.();
        } catch {
          /* 旧浏览器按普通定位显示 */
        }
        this.openState = state;
        launcher.setAttribute("aria-expanded", "true");
        state.position();
        input.focus({ preventScroll: true });
        renderList();
        void this.host.list(owner).then(
          (items) => {
            if (pop.hidden || state.owner !== owner) return;
            all = items;
            renderList();
          },
          (e) => {
            list.replaceChildren(el("p", "empty", errorText(e)));
            state.position();
          },
        );
      },
      dispose: () => {
        state.hide();
        hostEl.remove();
        editor.removeEventListener("input", trigger);
        editor.removeEventListener("input", remember);
        editor.removeEventListener("keyup", remember);
        editor.removeEventListener("mouseup", remember);
      },
    };

    launcher.onmousedown = (e) => {
      e.preventDefault();
      remember();
    };
    launcher.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!pop.hidden) state.hide(true);
      else state.open(null);
    };
    close.onclick = () => state.hide(true);
    manage.onclick = () => {
      manage.disabled = true;
      void this.host.manage().then(() => state.hide(true), showError).finally(() => {
        manage.disabled = false;
      });
    };
    input.oninput = () => renderList();
    pop.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key !== "Escape" && !(e.target === input && ["ArrowDown", "ArrowUp", "Enter"].includes(e.key))) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") state.hide(true);
      else if (e.key === "Enter") void choose(state.items[state.index], e.shiftKey);
      else if (state.items.length) {
        state.index = (state.index + (e.key === "ArrowDown" ? 1 : -1) + state.items.length) % state.items.length;
        markSelected();
      }
    };
    // 输入「@@」在光标处打开。X 自己的 @ 联想不受影响。
    const trigger = (e: Event) => {
      if ((e as InputEvent).isComposing || !pop.hidden) return;
      const sel = editor.ownerDocument.getSelection();
      if (!sel?.rangeCount) return;
      const r = sel.getRangeAt(0);
      if (!r.collapsed || !editor.contains(r.startContainer)) return;
      const prefix = editor.ownerDocument.createRange();
      prefix.selectNodeContents(editor);
      prefix.setEnd(r.startContainer, r.startOffset);
      if (!/(?:^|\s)@@$/.test(prefix.toString())) return;
      const rect = r.getBoundingClientRect?.();
      state.open(rect && (rect.width || rect.height || rect.left) ? rect : null);
    };
    editor.addEventListener("input", trigger);
    editor.addEventListener("input", remember);
    editor.addEventListener("keyup", remember);
    editor.addEventListener("mouseup", remember);
    root.addEventListener("click", (e) => e.stopPropagation());
    this.states.set(editor, state);
    sync();
  }
}
