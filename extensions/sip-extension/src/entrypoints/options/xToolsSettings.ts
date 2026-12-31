/**
 * [INPUT]: 扩展设置、后台 X 通讯录接口。
 * [OUTPUT]: 渲染 X 增强开关组和常用 @ 通讯录管理：切换登录账号、按昵称 / 账号 / 备注 / 拼音筛选、添加、改备注、置顶与两步删除，结果就近显示。
 * [POS]: 设置页「英语与网页工具」分区的子模块。保留自己的列表状态，整页重绘后原样恢复。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { sendBgMessage } from "../../lib/storage.ts";
import type { ExtSettings } from "../../lib/types.ts";
import { avatarURL, interactionLabel, matchesQuery, sortContacts, type XContact, type XContactOp } from "../../lib/xTools/contacts.ts";

const PAGE_SIZE = 20;

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

async function op<T>(payload: XContactOp): Promise<T> {
  const res = await sendBgMessage<{ ok?: boolean; data?: T; error?: string }>({ type: "SIP_X_CONTACTS", ...payload });
  if (!res?.ok) throw new Error(res?.error || "操作失败，请重试");
  return res.data as T;
}

interface ManagerState {
  loaded: boolean;
  loading: boolean;
  error: string;
  owners: Array<{ handle: string; count: number }>;
  owner: string;
  contacts: XContact[];
  query: string;
  limit: number;
  adding: boolean;
  addResult: { ok: boolean; text: string } | null;
  armed: string;
  rowStatus: Map<string, { ok: boolean; text: string }>;
}

const state: ManagerState = {
  loaded: false,
  loading: false,
  error: "",
  owners: [],
  owner: "",
  contacts: [],
  query: "",
  limit: PAGE_SIZE,
  adding: false,
  addResult: null,
  armed: "",
  rowStatus: new Map(),
};

let mountEl: HTMLElement | null = null;
let armTimer: ReturnType<typeof setTimeout> | null = null;
let scrolledToGroup = false;
let watchingVisibility = false;

export function renderXTools(settings: ExtSettings): string {
  const toggle = (key: keyof ExtSettings, label: string, desc: string) => `
    <div class="item">
      <div class="item-info"><span class="item-label">${label}</span><span class="item-desc">${desc}</span></div>
      <input type="checkbox" class="toggle" aria-label="${label}" data-toggle="${key}" ${settings[key] ? "checked" : ""} />
    </div>`;
  return `
    <div class="group" id="x-tools">
      <div class="group-title">X（Twitter）</div>
      <div class="items">
        ${toggle("xMentionsEnabled", "常用 @", "发帖和回复框多一个 @ 按钮，输入 @@ 也能打开。按昵称、账号、备注或拼音找人。")}
        ${toggle("xViewCountsEnabled", "显示浏览量", "在每条帖子的操作栏显示浏览量。")}
        ${toggle("xMomentumEnabled", "传播表现", "帖子时间旁显示每小时浏览速度，点开看互动率和同龄帖对比。只在本机计算。")}
        <div class="item col">
          <div class="item-info">
            <span class="item-label">常用联系人</span>
            <span class="item-desc">浏览 X 关注页，或回复、点赞、转帖后自动收录，只存在本机。备注可用于搜索。</span>
          </div>
          <div id="xContactsMount"></div>
        </div>
      </div>
    </div>`;
}

export function bindXTools(app: HTMLElement): void {
  mountEl = app.querySelector<HTMLElement>("#xContactsMount");
  if (!mountEl) return;
  draw();
  if (!state.loaded && !state.loading) void load();
  if (!scrolledToGroup && location.hash === "#x-tools") {
    scrolledToGroup = true;
    requestAnimationFrame(() => app.querySelector("#x-tools")?.scrollIntoView({ block: "start" }));
  }
  if (!watchingVisibility) {
    watchingVisibility = true;
    // 从 X 回到设置页时，带上刚收录的人。
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.loaded && !state.loading && mountEl?.isConnected) void load();
    });
  }
}

async function load(owner = state.owner): Promise<void> {
  state.loading = true;
  state.error = "";
  draw();
  try {
    const owners = await op<Array<{ handle: string; count: number }>>({ op: "owners" });
    state.owners = owners;
    state.owner = owners.some((o) => o.handle === owner) ? owner : owners[0]?.handle ?? "";
    state.contacts = state.owner ? await op<XContact[]>({ op: "list", owner: state.owner }) : [];
    state.loaded = true;
  } catch (e) {
    state.error = e instanceof Error ? e.message : "读取失败";
  } finally {
    state.loading = false;
    draw();
  }
}

function avatar(c: XContact): string {
  const initial = esc((c.displayName || c.handle).slice(0, 1).toUpperCase());
  const src = avatarURL(c.avatar);
  return `<span class="xc-avatar">${initial}${src ? `<img src="${esc(src)}" alt="" referrerpolicy="no-referrer" />` : ""}</span>`;
}

function row(c: XContact): string {
  const status = state.rowStatus.get(c.handle);
  const meta = [`@${c.handle}`, c.following ? "已关注" : "", interactionLabel(c)].filter(Boolean).join(" · ");
  const armed = state.armed === c.handle;
  return `
    <div class="xc-row" data-handle="${esc(c.handle)}">
      ${avatar(c)}
      <div class="xc-main">
        <div class="xc-name"><b>${esc(c.displayName || `@${c.handle}`)}</b>${c.pinned ? '<span class="xc-tag">置顶</span>' : ""}</div>
        <div class="xc-meta">${esc(meta)}</div>
      </div>
      <input class="input xc-note" data-xc-note value="${esc(c.note)}" placeholder="添加备注" maxlength="160" aria-label="备注" />
      <span class="xc-status ${status ? (status.ok ? "ok" : "err") : ""}" role="status">${status ? esc(status.text) : ""}</span>
      <button type="button" class="btn btn-sm" data-xc-pin>${c.pinned ? "取消置顶" : "置顶"}</button>
      <button type="button" class="btn btn-sm btn-danger ${armed ? "armed" : ""}" data-xc-remove>${armed ? "确认删除" : "删除"}</button>
    </div>`;
}

function draw(): void {
  if (!mountEl?.isConnected) return;
  const searchFocused = document.activeElement?.id === "xcSearch";
  const caret = (document.activeElement as HTMLInputElement | null)?.selectionStart ?? null;
  if (state.loading && !state.loaded) {
    mountEl.innerHTML = `<div class="xc-empty"><span class="xc-spin" aria-hidden="true"></span>正在读取…</div>`;
    return;
  }
  if (state.error) {
    mountEl.innerHTML = `<div class="xc-empty err">${esc(state.error)} <button type="button" class="btn btn-sm" data-xc-retry>重试</button></div>`;
    mountEl.querySelector("[data-xc-retry]")?.addEventListener("click", () => void load());
    return;
  }
  if (!state.owner) {
    mountEl.innerHTML = `<div class="xc-empty">打开 x.com 并登录后，这里会出现你的账号。</div>`;
    return;
  }
  const filtered = state.contacts.filter((c) => matchesQuery(c, state.query));
  const shown = filtered.slice(0, state.limit);
  const followingCount = state.contacts.filter((c) => c.following).length;
  const owners = state.owners.length > 1
    ? `<div class="seg xc-owners">${state.owners.map((o) => `<button type="button" class="seg-btn ${o.handle === state.owner ? "active" : ""}" data-xc-owner="${esc(o.handle)}">@${esc(o.handle)}</button>`).join("")}</div>`
    : `<span class="xc-owner">当前账号 @${esc(state.owner)}</span>`;
  mountEl.innerHTML = `
    <div class="xc">
      <div class="xc-bar">
        ${owners}
        <a class="btn btn-sm xc-sync" href="https://x.com/${esc(state.owner)}/following" target="_blank" rel="noopener">去 X 关注页同步</a>
        <input class="input xc-search" id="xcSearch" value="${esc(state.query)}" placeholder="搜索昵称、拼音、账号或备注" aria-label="搜索联系人" />
      </div>
      <form class="xc-add" id="xcAdd">
        <input class="input" name="handle" placeholder="@账号或主页链接" aria-label="账号" required />
        <input class="input" name="note" placeholder="备注（可选）" maxlength="160" aria-label="备注" />
        <button type="submit" class="btn btn-pri" ${state.adding ? "disabled" : ""}>${state.adding ? '<span class="xc-spin" aria-hidden="true"></span>添加中…' : "添加"}</button>
        <span class="xc-status ${state.addResult ? (state.addResult.ok ? "ok" : "err") : ""}" role="status">${state.addResult ? esc(state.addResult.text) : ""}</span>
      </form>
      <div class="xc-count">${
        state.query
          ? `在全部 ${state.contacts.length} 位中找到 ${filtered.length} 位`
          : `共 ${state.contacts.length} 位${followingCount ? ` · 已关注 ${followingCount} 位` : ""}${filtered.length > shown.length ? ` · 当前显示前 ${shown.length} 位（按置顶与互动排序，可直接搜索全部）` : ""}`
      }</div>
      <div class="xc-list">
        ${shown.length ? shown.map(row).join("") : `<div class="xc-empty">${state.query ? "没有找到，换个关键词试试。" : "还没有联系人。去 X 关注页滑一下，或回复、点赞、转帖后会自动出现。"}</div>`}
      </div>
      ${
        filtered.length > shown.length || state.limit > PAGE_SIZE
          ? `<div class="xc-pager">
              ${filtered.length > shown.length ? `<button type="button" class="btn btn-sm" data-xc-more>再显示 ${Math.min(PAGE_SIZE, filtered.length - shown.length)} 位（还有 ${filtered.length - shown.length} 位）</button>` : ""}
              ${state.limit > PAGE_SIZE ? `<button type="button" class="btn btn-sm" data-xc-collapse>收起到前 ${PAGE_SIZE} 位</button>` : ""}
            </div>`
          : ""
      }
    </div>`;
  bind();
  if (searchFocused) {
    const input = mountEl.querySelector<HTMLInputElement>("#xcSearch");
    input?.focus();
    if (caret !== null) input?.setSelectionRange(caret, caret);
  }
}

function flash(handle: string, ok: boolean, text: string): void {
  state.rowStatus.set(handle, { ok, text });
  setTimeout(() => {
    if (state.rowStatus.get(handle)?.text === text) {
      state.rowStatus.delete(handle);
      const cell = mountEl?.querySelector(`.xc-row[data-handle="${CSS.escape(handle)}"] .xc-status`);
      if (cell) {
        cell.textContent = "";
        cell.className = "xc-status";
      }
    }
  }, 2400);
}

function replace(contact: XContact): void {
  const i = state.contacts.findIndex((c) => c.handle === contact.handle);
  if (i >= 0) state.contacts[i] = contact;
  else state.contacts.unshift(contact);
  state.contacts = sortContacts(state.contacts);
}

function bind(): void {
  const root = mountEl!;
  root.querySelectorAll<HTMLButtonElement>("[data-xc-owner]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.xcOwner === state.owner) return;
      state.query = "";
      state.limit = PAGE_SIZE;
      void load(b.dataset.xcOwner);
    }));
  root.querySelector<HTMLInputElement>("#xcSearch")?.addEventListener("input", (e) => {
    state.query = (e.target as HTMLInputElement).value;
    state.limit = PAGE_SIZE;
    draw();
  });
  root.querySelector("[data-xc-more]")?.addEventListener("click", () => {
    state.limit += PAGE_SIZE;
    draw();
  });
  root.querySelector("[data-xc-collapse]")?.addEventListener("click", () => {
    state.limit = PAGE_SIZE;
    draw();
  });
  root.querySelector<HTMLFormElement>("#xcAdd")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const data = new FormData(form);
    const handle = String(data.get("handle") ?? "");
    const note = String(data.get("note") ?? "");
    state.adding = true;
    state.addResult = null;
    draw();
    void op<{ added: boolean; contact: XContact }>({ op: "put", owner: state.owner, contact: { handle, note } })
      .then((res) => {
        replace(res.contact);
        state.addResult = { ok: true, text: res.added ? `✓ 已添加 @${res.contact.handle}` : `✓ 已更新 @${res.contact.handle}` };
      })
      .catch((err) => {
        state.addResult = { ok: false, text: err instanceof Error ? err.message : "添加失败" };
      })
      .finally(() => {
        state.adding = false;
        draw();
        if (!state.addResult?.ok) {
          const again = mountEl?.querySelector<HTMLFormElement>("#xcAdd");
          if (again) {
            (again.elements.namedItem("handle") as HTMLInputElement).value = handle;
            (again.elements.namedItem("note") as HTMLInputElement).value = note;
          }
        }
      });
  });
  root.querySelectorAll<HTMLElement>(".xc-row").forEach((rowEl) => {
    const handle = rowEl.dataset.handle!;
    const contact = () => state.contacts.find((c) => c.handle === handle);
    const note = rowEl.querySelector<HTMLInputElement>("[data-xc-note]")!;
    const saveNote = () => {
      const c = contact();
      if (!c || note.value.trim() === c.note) return;
      note.disabled = true;
      void op<{ contact: XContact }>({ op: "put", owner: state.owner, contact: { handle, note: note.value } })
        .then((res) => {
          replace(res.contact);
          flash(handle, true, "✓ 已保存");
        })
        .catch((err) => flash(handle, false, err instanceof Error ? err.message : "保存失败"))
        .finally(() => draw());
    };
    note.addEventListener("blur", saveNote);
    note.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        note.blur();
      } else if (e.key === "Escape") {
        note.value = contact()?.note ?? "";
        note.blur();
      }
    });
    rowEl.querySelector<HTMLButtonElement>("[data-xc-pin]")?.addEventListener("click", (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      const c = contact();
      if (!c) return;
      btn.disabled = true;
      btn.textContent = "保存中…";
      void op<{ contact: XContact }>({ op: "put", owner: state.owner, contact: { handle, pinned: !c.pinned } })
        .then((res) => {
          replace(res.contact);
          flash(handle, true, res.contact.pinned ? "✓ 已置顶" : "✓ 已取消置顶");
        })
        .catch((err) => flash(handle, false, err instanceof Error ? err.message : "保存失败"))
        .finally(() => draw());
    });
    rowEl.querySelector<HTMLButtonElement>("[data-xc-remove]")?.addEventListener("click", (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      if (state.armed !== handle) {
        state.armed = handle;
        if (armTimer) clearTimeout(armTimer);
        armTimer = setTimeout(() => {
          if (state.armed === handle) {
            state.armed = "";
            draw();
          }
        }, 3000);
        draw();
        return;
      }
      state.armed = "";
      btn.disabled = true;
      btn.textContent = "删除中…";
      void op({ op: "remove", owner: state.owner, handle })
        .then(() => {
          state.contacts = state.contacts.filter((c) => c.handle !== handle);
          state.addResult = { ok: true, text: `✓ 已删除 @${handle}，之后互动也不会自动收录` };
        })
        .catch((err) => flash(handle, false, err instanceof Error ? err.message : "删除失败"))
        .finally(() => draw());
    });
  });
}
