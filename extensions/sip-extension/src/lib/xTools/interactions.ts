/**
 * [INPUT]: 用户在 X 上真实点击的回复、点赞、转帖与发送按钮。
 * [OUTPUT]: X 把按钮翻成「已赞 / 已转」或回复框清空后，才把对方记入本机通讯录；同时刷新已收录联系人的昵称和头像。
 * [POS]: X 常用 @ 的数据来源。只记录账号、昵称、头像和计数，不保存帖子正文。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { XInteractionKind } from "./contacts.ts";
import { ARTICLE, EDITOR, currentOwner, readPost, type XPost } from "./dom.ts";

export interface InteractionSink {
  interact(owner: string, kind: XInteractionKind, post: XPost): void;
}

async function awaitFlip(article: Element, selector: string, tries = 20, step = 150): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, step));
    if (!article.isConnected) return false;
    if (Array.from(article.querySelectorAll(selector)).some((n) => n.closest("article") === article)) return true;
  }
  return false;
}

export class XInteractionTracker {
  private enabled = false;
  private repostIntent: { article: Element; post: XPost; at: number } | null = null;
  private replyIntent: { post: XPost; at: number } | null = null;
  private sink: InteractionSink;

  constructor(sink: InteractionSink) {
    this.sink = sink;
    document.addEventListener("click", (e) => this.onClick(e), true);
    document.addEventListener("keydown", (e) => {
      if (!this.enabled || !e.isTrusted || e.isComposing || !(e.metaKey || e.ctrlKey) || e.key !== "Enter") return;
      const editor = (e.target as Element | null)?.closest?.(EDITOR) as HTMLElement | null;
      if (editor) this.watchSend(editor);
    }, true);
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
  }

  private async confirm(kind: XInteractionKind, article: Element, post: XPost | null, undo: string): Promise<void> {
    const owner = currentOwner();
    if (!owner || !post || post.handle === owner) return;
    if (!(await awaitFlip(article, undo)) || currentOwner() !== owner) return;
    this.sink.interact(owner, kind, post);
  }

  private onClick(e: MouseEvent): void {
    if (!this.enabled || !e.isTrusted) return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const like = target.closest('[data-testid="like"]');
    const likeArticle = like?.closest(ARTICLE);
    if (likeArticle) void this.confirm("like", likeArticle, readPost(likeArticle), '[data-testid="unlike"]');
    const retweet = target.closest('[data-testid="retweet"]');
    const rtArticle = retweet?.closest(ARTICLE);
    if (rtArticle) {
      const post = readPost(rtArticle);
      this.repostIntent = post ? { article: rtArticle, post, at: Date.now() } : null;
    }
    if (target.closest('[data-testid="retweetConfirm"]') && this.repostIntent && Date.now() - this.repostIntent.at < 15_000) {
      void this.confirm("repost", this.repostIntent.article, this.repostIntent.post, '[data-testid="unretweet"]');
      this.repostIntent = null;
    }
    const reply = target.closest('[data-testid="reply"]');
    if (reply) {
      const article = reply.closest(ARTICLE);
      const post = article ? readPost(article) : null;
      this.replyIntent = post ? { post, at: Date.now() } : null;
    }
    const submit = target.closest<HTMLElement>('[data-testid="tweetButton"],[data-testid="tweetButtonInline"]');
    if (submit && !(submit as HTMLButtonElement).disabled && submit.getAttribute("aria-disabled") !== "true") {
      let scope: Element | null = submit;
      let editor: HTMLElement | null = null;
      for (let i = 0; scope && i < 30 && !editor; i++, scope = scope.parentElement) {
        const found = scope.querySelectorAll<HTMLElement>(EDITOR);
        if (found.length === 1) editor = found[0]!;
        else if (found.length > 1) break;
      }
      if (editor) this.watchSend(editor);
    }
  }

  /** 回复对象：弹窗里是刚点过回复的那条帖子，帖子页内嵌框是当前帖子。 */
  private replyTarget(editor: HTMLElement): XPost | null {
    if (editor.closest('[role="dialog"]')) {
      return this.replyIntent && Date.now() - this.replyIntent.at < 10 * 60_000 ? this.replyIntent.post : null;
    }
    const id = location.pathname.match(/^\/\w+\/status\/(\d+)/)?.[1];
    if (!id) return null;
    for (const article of document.querySelectorAll(ARTICLE)) {
      const post = readPost(article);
      if (post?.id === id) return post;
    }
    return null;
  }

  private watchSend(editor: HTMLElement): void {
    const owner = currentOwner();
    const target = this.replyTarget(editor);
    if (!owner || !target || target.handle === owner || !(editor.textContent ?? "").trim()) return;
    const started = Date.now();
    const poll = () => {
      if (currentOwner() !== owner) return;
      const cleared = !editor.isConnected || !(editor.textContent ?? "").trim();
      if (cleared) {
        this.replyIntent = null;
        this.sink.interact(owner, "reply", target);
        return;
      }
      if (Date.now() - started < 15_000) setTimeout(poll, 300);
    };
    setTimeout(poll, 300);
  }
}
