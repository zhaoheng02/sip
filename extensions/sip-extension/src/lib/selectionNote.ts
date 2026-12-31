/**
 * [INPUT]: bilingualPage 识别选文语言。原文和定位快照、当前划线、Sip 划线查询与写入回执。
 * [OUTPUT]: 卡内笔记编辑器。首次保存一并提交原文、已有译文和想法，后续只更新批注。
 * [POS]: 与选文短答共用位置。草稿仅留在当前页面内存，不传给模型。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { isLikelyTargetLang } from "./bilingualPage.ts";
import { makeHighlightExternalId, type CardUiState, type PopoverOpenOptions } from "./selectionPopoverModel.ts";
import { sendBgMessage } from "./storage.ts";
import type { WebHighlightItem } from "./types.ts";

const drafts = new Map<string, string>();
type Receipt = { ok: boolean; highlight?: WebHighlightItem; standalone?: boolean; error?: string };

export class SelectionNote {
  readonly panel = document.createElement("div");
  private readonly conflict = document.createElement("div");
  private readonly field = document.createElement("textarea");
  private readonly save = document.createElement("button");
  private readonly status = document.createElement("span");
  private readonly opts: PopoverOpenOptions;
  private readonly state: () => CardUiState;
  private readonly translation: () => string;
  private readonly resize: () => void;
  private readonly key: string;
  private readonly saveHint: string;
  private readonly page = location.href;
  private saved?: WebHighlightItem;
  private busy = false;
  private disposed = false;

  constructor(opts: PopoverOpenOptions, state: () => CardUiState, translation: () => string, resize: () => void) {
    this.opts = opts;
    this.saveHint = isLikelyTargetLang(opts.text, "zh-CN") ? "随原文一起保存" : "原文、翻译一起存";
    this.state = state;
    this.translation = translation;
    this.resize = resize;
    this.key = makeHighlightExternalId(opts.sourceUrl || this.page, opts.text, opts.prefix, opts.suffix, opts.timestampSec);
    this.panel.className = "selection-note";
    const quote = document.createElement("div");
    quote.className = "note-quote";
    quote.textContent = opts.text;
    this.field.className = "note-field";
    this.field.rows = 3;
    this.field.setAttribute("aria-label", "我的笔记");
    this.field.placeholder = "对这段话有什么想法？";
    this.field.oninput = () => {
      drafts.delete(this.key);
      if (this.field.value) drafts.set(this.key, this.field.value);
      if (drafts.size > 24) drafts.delete(drafts.keys().next().value!);
      this.refresh();
    };
    this.field.onkeydown = event => {
      if (event.key === "Enter" && !event.isComposing && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        this.save.click();
      }
    };
    this.status.className = "muted";
    this.status.setAttribute("role", "status");
    this.save.className = "btn-pri";
    this.save.onclick = () => void this.persist();
    const row = document.createElement("div");
    row.className = "quick-row";
    row.append(this.status, this.save);
    this.conflict.className = "note-conflict";
    this.conflict.hidden = true;
    this.panel.append(quote, this.conflict, this.field, row);
  }

  private live() { return !this.disposed && location.href === this.page; }

  private refresh(message = "") {
    const text = this.field.value.trim();
    const unchanged = this.saved && (this.saved.note || "").trim() === text;
    this.field.readOnly = this.busy;
    this.status.textContent = message || (unchanged && text ? "已保存" : this.saveHint);
    this.save.disabled = this.busy || !text || Boolean(unchanged);
    this.save.textContent = this.busy ? "保存中…" : !this.conflict.hidden ? "替换已有笔记" : this.saved?.note ? "更新笔记" : "保存到 Sip";
    this.resize();
  }

  private async lookup() {
    const res = await sendBgMessage<{ok: boolean; highlights: WebHighlightItem[]}>({
      type: "SIP_HIGHLIGHTS_BY_URL", url: this.opts.sourceUrl || this.page,
    });
    if (!res?.ok || !Array.isArray(res.highlights)) throw new Error("无法读取笔记，请重试");
    const opts = this.opts;
    const translatedKey = opts.noteSource && makeHighlightExternalId(opts.sourceUrl || this.page,
      opts.text, opts.prefix, opts.suffix, opts.timestampSec, opts.noteSource.translation);
    return res.highlights.find(item => item.quoteOrig === opts.text &&
      (item.externalId === this.key || (translatedKey && item.externalId === translatedKey)));
  }

  async open() {
    const state = this.state();
    const current = state.savedHighlight;
    if (current && this.conflict.hidden) this.saved = current;
    const unsaved = current && state.hlNote !== state.persistedHlNote ? state.hlNote : undefined;
    this.field.value = drafts.get(this.key) ?? unsaved ?? this.saved?.note ?? "";
    this.refresh();
    this.field.focus({ preventScroll: true });
    if (current || this.busy) return;
    try {
      const item = await this.lookup();
      if (!this.live() || this.busy || !item || this.saved) return;
      this.saved = item;
      if (!drafts.has(this.key)) this.field.value = item.note ?? "";
      this.refresh();
    } catch {
      // 先允许写作，提交前再次核对已有笔记。
    }
  }

  private async persist() {
    const note = this.field.value.trim();
    if (this.busy || !note || !this.live()) return;
    const opts = this.opts;
    this.busy = true;
    this.refresh("正在保存…");
    let message = "";
    try {
      const existing = await this.lookup();
      if (!this.live()) return;
      if (opts.noteSource && !opts.noteSource.isCurrent()) throw new Error("原段已更新，请重新选择");
      let item = this.conflict.hidden ? this.state().savedHighlight ?? this.saved : this.saved;
      if (existing && existing.note !== item?.note && existing.note && existing.note !== note) {
        this.saved = existing;
        this.conflict.textContent = "已存笔记 · " + existing.note;
        this.conflict.hidden = false;
        throw new Error("笔记已更改，草稿已保留");
      }
      item = existing ?? item;
      let res: Receipt;
      if (item) {
        res = await sendBgMessage<Receipt>({ type: "SIP_HIGHLIGHT_UPDATE", id: item.id, note });
        item = { ...item, note };
      } else {
        const quoteZh = opts.noteSource?.translation || this.translation();
        const anchorJson = JSON.stringify({
          quote: { exact: opts.text, prefix: opts.prefix ?? "", suffix: opts.suffix ?? "" },
          sentence: opts.sentence ?? "",
          ...(opts.noteSource ? { excerptScope: "paragraph", translationLanguage: opts.targetLang } : {}),
        });
        res = await sendBgMessage<Receipt>({
          type: "SIP_HIGHLIGHT_ADD", externalId: this.key, quoteOrig: opts.text, quoteZh, note,
          sourceKind: opts.sourceKind && opts.sourceKind !== "web" ? "media" : "article",
          sourceTitle: opts.sourceTitle || document.title, sourceAuthor: location.hostname,
          sourceUrl: opts.sourceUrl || this.page, timestampSec: opts.timestampSec,
          color: this.state().hlColor || "amber", tags: [quoteZh ? "双语摘录" : "原文摘录"], anchorJson,
        });
        item = res?.highlight;
      }
      if (!this.live()) return;
      if (!res?.ok || !item?.id) throw new Error(res?.error || "保存失败，草稿已保留");
      if (item.note?.trim() !== note) {
        this.saved = item;
        if (item.note) {
          this.conflict.textContent = "已存笔记 · " + item.note;
          this.conflict.hidden = false;
        }
        throw new Error("这段已有划线，请核对后更新");
      }
      this.saved = item;
      this.conflict.hidden = true;
      if (this.field.matches(":focus")) this.panel.closest<HTMLElement>(".card")?.focus({ preventScroll: true });
      drafts.delete(this.key);
      Object.assign(this.state(), { saved: true, savedHighlight: item, hlNote: note, persistedHlNote: note, noteSavedMsg: undefined });
      opts.onHighlightAdded?.(item);
      message = res.standalone ? "已存本机，待同步" : "已保存到 Sip 笔记";
    } catch (error) {
      message = error instanceof Error ? error.message : "保存失败，草稿已保留";
    } finally {
      this.busy = false;
      if (this.live()) this.refresh(message);
    }
  }

  dispose() { this.disposed = true; }
}
