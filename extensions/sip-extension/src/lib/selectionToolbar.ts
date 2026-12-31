/**
 * [INPUT]: 选区快照、宿主影子树和选区卡打开回调。
 * [OUTPUT]: 按浏览器选区文字核对，失效时提示重新选择。点击朗读时核对原选区。笔记直达编辑器。翻译与加工仅在点击后打开。提供内联划线、批注、撤销。
 * [POS]: 独立维护操作条和计时器。关闭操作条保留固定卡片。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computePopoverPosition, makeHighlightExternalId, type PopoverOpenOptions } from "./selectionPopoverModel.ts";
import { sendBgMessage } from "./storage.ts";
import { normalizeSelectionToolbarItems, type SelectionToolbarAction, type WebHighlightItem } from "./types.ts";

export class SelectionToolbar {
  private pillDismissTimer: number | undefined;
  private shadow: ShadowRoot | null = null;
  private currentOpts: PopoverOpenOptions | null = null;
  private openedUrl = "";
  private pill: HTMLElement | null = null;
  private readonly open: (opts: PopoverOpenOptions) => void;
  private readonly process: (opts: PopoverOpenOptions, note?: boolean) => void;
  private readonly onDismiss: () => void;

  constructor(actions: {
    open: (opts: PopoverOpenOptions) => void;
    process: (opts: PopoverOpenOptions, note?: boolean) => void;
    dismiss: () => void;
  }) {
    this.open = actions.open;
    this.process = actions.process;
    this.onDismiss = actions.dismiss;
  }

  get text(): string | undefined { return this.currentOpts?.text; }

  contains(path: EventTarget[]): boolean {
    return Boolean(this.pill && path.includes(this.pill));
  }

  clear(): void {
    clearTimeout(this.pillDismissTimer);
    this.pillDismissTimer = undefined;
    this.pill?.remove();
    this.pill = null;
    this.shadow = null;
    this.currentOpts = null;
  }

  hide(): void {
    this.clear();
    this.onDismiss();
  }

  show(shadow: ShadowRoot, opts: PopoverOpenOptions): void {
    this.clear();
    this.shadow = shadow;
    this.currentOpts = opts;
    this.openedUrl = location.href;
    const pill = document.createElement("div");
    this.pill = pill;
    pill.className = "pill";
    pill.setAttribute("role", "toolbar");
    pill.setAttribute("aria-label", "选区操作");
    const canQuickHighlight = opts.translatedSelection?.kind !== "unavailable";
    const translateLabel = opts.translatedSelection ? "摘录" : "翻译";
    const icons: Record<SelectionToolbarAction, string> = {
      read: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4zM15 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12"/></svg>`,
      note: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M17 3l4 4-10 10-5 1 1-5Z"/></svg>`,
      process: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 5h16M4 12h12M4 19h7"/></svg>`,
      highlight: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>`,
      translate: opts.translatedSelection
        ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>`
        : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>`,
      ask: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
      "search-sip": `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7.5"/><path d="m20.5 20.5-4.2-4.2"/></svg>`,
      "search-web": `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M2.5 12h19"/><path d="M12 2.5a14.5 14.5 0 0 1 3.8 9.5 14.5 14.5 0 0 1-3.8 9.5 14.5 14.5 0 0 1-3.8-9.5 14.5 14.5 0 0 1 3.8-9.5z"/></svg>`,
      copy: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
    };
    const labels: Record<SelectionToolbarAction, string> = {
      note: opts.translatedSelection ? "整段笔记" : "记笔记",
      process: "加工",
      read: "朗读",
      highlight: "划线",
      translate: translateLabel,
      ask: "AI 问答",
      "search-sip": "搜 Sip",
      "search-web": "搜谷歌",
      copy: "复制",
    };
    const requested = normalizeSelectionToolbarItems(opts.toolbarItems);
    const items = requested.filter((id) => (id !== "read" || opts.onRead) && (id !== "highlight" || canQuickHighlight) && (id !== "process" || !opts.translatedSelection) && (id !== "note" || canQuickHighlight));
    const finalItems: SelectionToolbarAction[] = items.length > 0 ? items : ["translate"];
    pill.innerHTML = finalItems
      .map(
        (id) =>
          `<button type="button" class="pill-btn" data-pill-act="${id}">${icons[id]}<span>${labels[id]}</span></button>`,
      )
      .join(`<span class="pill-sep" aria-hidden="true"></span>`);
    const placePill = (width: number, height: number) => {
      const pos = computePopoverPosition(
        opts.rect,
        { width, height },
        { width: window.innerWidth, height: window.innerHeight },
        8,
        8,
      );
      pill.style.left = `${pos.left}px`;
      pill.style.top = `${pos.top}px`;
    };
    placePill(Math.max(92, finalItems.length * 76), 34);
    // 操作条点击保留网页选区，批注输入框自行接收焦点。
    pill.addEventListener("mousedown", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (target && !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
        ev.preventDefault();
      }
    });
    pill.querySelector("[data-pill-act='read']")?.addEventListener("click", ev => {
      ev.stopPropagation();
      if (!ev.isTrusted || location.href !== this.openedUrl) return;
      // 网页可能改变大小写或隐藏部分文字。用划选时浏览器给出的文字核对。
      if (opts.onRead?.(opts.readingText ?? opts.text)) this.hide();
      else (ev.currentTarget as HTMLElement).textContent = "请重新选择";
    });
    pill.querySelector("[data-pill-act='highlight']")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.quickHighlightFromPill(pill, opts, placePill);
    });
    pill.querySelector("[data-pill-act='ask']")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const quote = opts.text;
      const ask = opts.onAskSelection;
      this.hide();
      ask?.(quote);
    });
    pill.querySelector("[data-pill-act='search-sip']")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const query = opts.text.trim();
      const onSearchSip = opts.onSearchSip;
      this.hide();
      onSearchSip?.(query);
    });
    pill.querySelector("[data-pill-act='search-web']")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const query = opts.text.trim();
      if (query) {
        window.open(`https://www.google.com/search?q=${encodeURIComponent(query)}`, "_blank", "noopener,noreferrer");
      }
      this.hide();
    });
    pill.querySelector<HTMLButtonElement>("[data-pill-act='copy']")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const btn = ev.currentTarget as HTMLButtonElement;
      const span = btn.querySelector("span");
      void navigator.clipboard?.writeText(opts.text).then(
        () => {
          if (this.currentOpts !== opts || !pill.isConnected) return;
          if (span) span.textContent = "已复制";
          clearTimeout(this.pillDismissTimer);
          this.pillDismissTimer = window.setTimeout(() => this.hide(), 850);
        },
        () => {
          if (span) span.textContent = "复制失败";
        },
      );
    });
    pill.querySelector("[data-pill-act='note']")?.addEventListener("click", ev => {
      ev.stopPropagation();
      this.process(opts, true);
    });
    pill.querySelector("[data-pill-act='process']")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.process(opts);
    });
    pill.querySelector("[data-pill-act='translate']")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.open(opts);
    });
    shadow.appendChild(pill);
    if (pill.offsetWidth > 0 && pill.offsetHeight > 0) {
      placePill(pill.offsetWidth, pill.offsetHeight);
    }
  }

  private async quickHighlightFromPill(
    pill: HTMLElement,
    opts: PopoverOpenOptions,
    placePill: (width: number, height: number) => void,
  ): Promise<void> {
    if (this.currentOpts !== opts || !pill.isConnected) return;
    clearTimeout(this.pillDismissTimer);
    this.pillDismissTimer = undefined;
    const paragraph = opts.translatedSelection;
    if (paragraph?.kind === "unavailable") return;
    if (paragraph && !paragraph.isCurrent()) {
      pill.className = "pill hl-dock";
      pill.innerHTML = `<div class="hl-dock-row"><span class="hl-dock-msg err">原文或译文已更新，请重新选择</span><button type="button" class="hl-dock-btn" data-hl-act="close">关闭</button></div>`;
      pill.querySelector("[data-hl-act='close']")?.addEventListener("click", () => this.hide());
      placePill(pill.offsetWidth || 260, pill.offsetHeight || 38);
      return;
    }

    const hlBtn = pill.querySelector<HTMLButtonElement>("[data-pill-act='highlight']");
    if (hlBtn) {
      hlBtn.disabled = true;
      hlBtn.textContent = "保存中…";
    }

    const original = paragraph?.original ?? opts.text;
    const quoteZh = paragraph?.translation ?? "";
    const prefix = paragraph?.prefix ?? opts.prefix ?? "";
    const suffix = paragraph?.suffix ?? opts.suffix ?? "";
    const sourceUrl = opts.sourceUrl || location.href;
    const openedUrl = this.openedUrl;
    const anchorJson = JSON.stringify({
      quote: { exact: original, prefix, suffix },
      ...(paragraph
        ? { excerptScope: "paragraph", sourceLanguage: paragraph.sourceLanguage, translationLanguage: opts.targetLang }
        : { sentence: opts.sentence ?? "" }),
    });
    const externalId = makeHighlightExternalId(
      sourceUrl,
      original,
      prefix,
      suffix,
      opts.timestampSec,
      paragraph?.translation,
    );

    const showError = (msg: string) => {
      if (this.currentOpts !== opts || !pill.isConnected) return;
      pill.className = "pill hl-dock";
      pill.innerHTML = `<div class="hl-dock-row"><span class="hl-dock-msg err" role="alert"></span><button type="button" class="hl-dock-btn" data-hl-act="retry">重试</button><button type="button" class="hl-dock-btn" data-hl-act="close">关闭</button></div>`;
      const msgEl = pill.querySelector<HTMLElement>(".hl-dock-msg");
      if (msgEl) msgEl.textContent = msg;
      pill.querySelector("[data-hl-act='retry']")?.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void this.quickHighlightFromPill(pill, opts, placePill);
      });
      pill.querySelector("[data-hl-act='close']")?.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.hide();
      });
      placePill(pill.offsetWidth || 280, pill.offsetHeight || 38);
    };

    try {
      const res = await sendBgMessage<{ ok?: boolean; highlight?: WebHighlightItem; error?: string }>({
        type: "SIP_HIGHLIGHT_ADD",
        quoteOrig: original,
        quoteZh,
        note: "",
        sourceKind: !paragraph && ["youtube", "bilibili", "netflix"].includes(opts.sourceKind ?? "")
          ? "media"
          : "article",
        sourceTitle: opts.sourceTitle || document.title,
        sourceAuthor: location.hostname,
        sourceUrl,
        timestampSec: opts.timestampSec,
        color: "amber",
        tags: [quoteZh ? "双语摘录" : "原文摘录"],
        externalId,
        anchorJson,
      });
      if (this.currentOpts !== opts || location.href !== openedUrl || !pill.isConnected) return;
      if (!res?.ok) {
        showError(res?.error || "未能保存划线，请确认 Sip 已启动");
        return;
      }

      const savedItem: WebHighlightItem = res.highlight ?? {
        id: externalId,
        externalId,
        quoteOrig: original,
        quoteZh,
        note: "",
        color: "amber",
        sourceUrl,
        sourceTitle: opts.sourceTitle || document.title,
        anchorJson,
      };
      opts.onHighlightAdded?.(savedItem);
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // ignore selection clearing errors
      }

      let noteEngaged = false;
      let savingNote = false;
      let undoing = false;
      let hovered = false;

      const checkIcon = `<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;
      const penIcon = `<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

      pill.className = "pill hl-dock";
      pill.setAttribute("role", "dialog");
      pill.setAttribute("aria-label", "已划线");
      pill.innerHTML = `
        <div class="hl-dock-row">
          <span class="hl-dock-status" role="status">${checkIcon}<span>已划线</span></span>
          <span class="pill-sep" aria-hidden="true"></span>
          <button type="button" class="pill-btn" data-hl-act="toggle-note">${penIcon}<span>写点想法</span></button>
          <span class="pill-sep" aria-hidden="true"></span>
          <button type="button" class="hl-dock-btn" data-hl-act="undo">撤销</button>
        </div>
        <div class="hl-dock-note">
          <input type="text" class="pill-note-input" data-role="pill-hl-note" aria-label="想法与批注" placeholder="写一句想法或批注… (Enter 保存)" />
          <button type="button" class="pill-note-save" data-hl-act="save-note">保存</button>
        </div>
        <div class="hl-dock-msg" role="status" hidden></div>
      `;

      const noteBox = pill.querySelector<HTMLElement>(".hl-dock-note")!;
      const noteInput = pill.querySelector<HTMLInputElement>("[data-role='pill-hl-note']")!;
      const saveBtn = pill.querySelector<HTMLButtonElement>("[data-hl-act='save-note']")!;
      const undoBtn = pill.querySelector<HTMLButtonElement>("[data-hl-act='undo']")!;
      const msgEl = pill.querySelector<HTMLElement>(".hl-dock-msg")!;

      const isNoteActive = () =>
        noteEngaged ||
        this.shadow?.activeElement === noteInput ||
        noteInput.value.trim().length > 0;

      const scheduleAutoHide = (ms = 3600) => {
        clearTimeout(this.pillDismissTimer);
        this.pillDismissTimer = undefined;
        if (isNoteActive() || hovered || savingNote || undoing) return;
        this.pillDismissTimer = window.setTimeout(() => {
          if (this.currentOpts === opts && !isNoteActive() && !hovered && !savingNote && !undoing) {
            this.hide();
          }
        }, ms);
      };

      const engageNote = () => {
        noteEngaged = true;
        clearTimeout(this.pillDismissTimer);
        this.pillDismissTimer = undefined;
      };

      const repositionDock = () => {
        if (pill.offsetWidth > 0 && pill.offsetHeight > 0) {
          placePill(pill.offsetWidth, pill.offsetHeight);
        } else {
          placePill(336, noteBox.hidden ? 40 : 78);
        }
      };
      repositionDock();

      const showDockMsg = (text: string, isErr = false) => {
        msgEl.textContent = text;
        msgEl.className = isErr ? "hl-dock-msg err" : "hl-dock-msg ok";
        msgEl.hidden = false;
        repositionDock();
      };

      pill.addEventListener("mouseenter", () => {
        hovered = true;
        clearTimeout(this.pillDismissTimer);
        this.pillDismissTimer = undefined;
      });
      pill.addEventListener("mouseleave", () => {
        hovered = false;
        if (!isNoteActive()) scheduleAutoHide(2200);
      });

      noteInput.addEventListener("mousedown", () => {
        engageNote();
      });
      noteInput.addEventListener("focus", () => {
        engageNote();
      });
      noteInput.addEventListener("input", () => {
        engageNote();
      });

      const saveNote = async () => {
        if (savingNote || undoing) return;
        const note = noteInput.value.trim();
        if (!note) {
          this.hide();
          return;
        }
        savingNote = true;
        saveBtn.disabled = true;
        saveBtn.textContent = "保存中…";
        try {
          const upd = await sendBgMessage<{ ok?: boolean; error?: string }>({
            type: "SIP_HIGHLIGHT_UPDATE",
            id: savedItem.id,
            note,
          });
          if (this.currentOpts !== opts || !pill.isConnected) return;
          if (upd?.ok) {
            savedItem.note = note;
            opts.onHighlightAdded?.({ ...savedItem, note });
            noteBox.hidden = true;
            noteInput.value = "";
            noteEngaged = false;
            hovered = false;
            savingNote = false;
            showDockMsg("已存入 Sip 笔记");
            scheduleAutoHide(1100);
          } else {
            savingNote = false;
            saveBtn.disabled = false;
            saveBtn.textContent = "保存";
            showDockMsg(upd?.error || "批注保存失败，请重试", true);
          }
        } catch {
          if (this.currentOpts !== opts || !pill.isConnected) return;
          savingNote = false;
          saveBtn.disabled = false;
          saveBtn.textContent = "保存";
          showDockMsg("批注保存失败，请重试", true);
        }
      };

      pill.querySelector("[data-hl-act='toggle-note']")?.addEventListener("click", (ev) => {
        ev.stopPropagation();
        engageNote();
        noteBox.hidden = false;
        noteInput.value = noteInput.value || (savedItem.note ?? "");
        repositionDock();
        noteInput.focus({ preventScroll: true });
      });

      noteInput.addEventListener("keydown", (ev) => {
        if (ev.isComposing) return;
        if (ev.key === "Enter") {
          ev.preventDefault();
          ev.stopPropagation();
          void saveNote();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          this.hide();
        } else if (ev.key.length === 1) {
          ev.stopPropagation();
        }
      });

      saveBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void saveNote();
      });

      undoBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        if (undoing || savingNote) return;
        undoing = true;
        undoBtn.disabled = true;
        undoBtn.textContent = "撤销中…";
        try {
          const del = await sendBgMessage<{ ok?: boolean; error?: string }>({
            type: "SIP_HIGHLIGHT_DELETE",
            id: savedItem.id,
          });
          if (this.currentOpts !== opts || !pill.isConnected) return;
          if (del?.ok) {
            opts.onHighlightRemoved?.(savedItem.id);
            this.hide();
          } else {
            undoing = false;
            undoBtn.disabled = false;
            undoBtn.textContent = "撤销";
            showDockMsg(del?.error || "撤销失败，请重试", true);
          }
        } catch {
          if (this.currentOpts !== opts || !pill.isConnected) return;
          undoing = false;
          undoBtn.disabled = false;
          undoBtn.textContent = "撤销";
          showDockMsg("撤销失败，请重试", true);
        }
      });

      scheduleAutoHide(3600);
    } catch {
      showError("未能保存划线，请确认 Sip 已启动");
    }
  }
}
