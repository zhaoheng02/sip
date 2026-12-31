/**
 * [INPUT]: cardControls 提供共享控件样式。floatingCard 提供视口定位和手势。storage.ts 转发图片地址。types.ts 定义视觉解读响应。
 * [OUTPUT]: ImageOverlay 保留固定位置、复制与保存笔记。新请求替换旧结果。
 * [POS]: 悬停入口默认隐藏，关闭时不监听鼠标移动。右键译图独立可用。视觉模型请求交给后台。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { CARD_CONTROLS_CSS } from "./cardControls.ts";
import { bindFloatingCard, cardControls, CARD_GRIP, FLOATING_CARD_CSS, placeCard, type CardPosition } from "./floatingCard.ts";
import { sendBgMessage } from "./storage.ts";
import type { VisionExplainResponse } from "./types.ts";

const PILL_HOST_ID = "sip-ext-img-pill-host";
const RESULT_HOST_ID = "sip-ext-img-result-host";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isEligibleImage(el: Element | null): el is HTMLImageElement {
  if (!(el instanceof HTMLImageElement)) return false;
  if (!el.src || el.src.startsWith("data:image/svg")) return false;
  if (el.closest(".sip-ext-root")) return false;
  const r = el.getBoundingClientRect();
  return r.width >= 220 && r.height >= 140 && el.naturalWidth >= 260 && el.naturalHeight >= 180;
}

export class ImageOverlay {
  private hoverEnabled = false;
  private pillHost: HTMLDivElement | null = null;
  private resultHost: HTMLDivElement | null = null;
  private pinned = false;
  private position: CardPosition | null = null;
  private unbindCard: (() => void) | null = null;
  private activeImg: HTMLImageElement | null = null;
  private hideTimer: number | null = null;

  private readonly onMouseMove = (ev: MouseEvent): void => {
    const target = ev.target as Element | null;
    if (target?.closest?.(`#${PILL_HOST_ID}, #${RESULT_HOST_ID}`)) {
      if (this.hideTimer !== null) {
        window.clearTimeout(this.hideTimer);
        this.hideTimer = null;
      }
      return;
    }
    if (isEligibleImage(target)) {
      if (this.hideTimer !== null) {
        window.clearTimeout(this.hideTimer);
        this.hideTimer = null;
      }
      if (this.activeImg !== target) {
        this.activeImg = target;
        this.showPill(target);
      }
    } else if (this.pillHost && this.hideTimer === null) {
      this.hideTimer = window.setTimeout(() => {
        this.hideTimer = null;
        this.hidePill();
      }, 350);
    }
  };

  constructor() {
    document.addEventListener(
      "mousedown",
      (ev) => {
        if (!this.resultHost || this.pinned) return;
        const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
        if (!path.includes(this.resultHost)) this.closeResult();
      },
      true,
    );
    document.addEventListener(
      "keydown",
      (ev) => {
        if (ev.key === "Escape" && !ev.isComposing && !ev.defaultPrevented && this.resultHost) {
          const active = document.activeElement;
          if (this.pinned && active && active !== document.body && active !== document.documentElement && active !== this.resultHost) return;
          ev.preventDefault();
          ev.stopPropagation();
          this.closeResult();
        }
      },
      true,
    );
  }

  setHoverEnabled(enabled: boolean): void {
    if (enabled === this.hoverEnabled) return;
    this.hoverEnabled = enabled;
    // 悬停入口默认关闭。关闭时不挂 mousemove，避免每次移动鼠标都读图片尺寸。
    if (enabled) {
      document.addEventListener("mousemove", this.onMouseMove, { passive: true });
    } else {
      document.removeEventListener("mousemove", this.onMouseMove);
      this.hidePill();
    }
  }

  private hidePill(): void {
    if (this.hideTimer !== null) window.clearTimeout(this.hideTimer);
    this.hideTimer = null;
    this.pillHost?.remove();
    this.pillHost = null;
    this.activeImg = null;
  }

  reset(): void {
    this.hidePill();
    this.closeResult();
  }

  private closeResult(): void {
    this.unbindCard?.();
    this.unbindCard = null;
    this.position = null;
    this.pinned = false;
    this.resultHost?.remove();
    this.resultHost = null;
  }

  private showPill(img: HTMLImageElement): void {
    this.pillHost?.remove();
    const r = img.getBoundingClientRect();
    const host = document.createElement("div");
    host.id = PILL_HOST_ID;
    host.className = "sip-ext-root";
    host.style.cssText = `position:fixed;top:${Math.max(8, r.top + 8)}px;left:${Math.max(8, Math.min(window.innerWidth - 72, r.right - 64))}px;z-index:2147483641;`;
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      button {
        font-family: "Noto Sans SC", -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
        border: 1px solid rgba(255,255,255,0.28);
        background: rgba(24, 21, 18, 0.86);
        backdrop-filter: blur(8px);
        color: #fff; border-radius: 999px; padding: 4px 10px;
        font-size: 11px; font-weight: 600; cursor: pointer;
        box-shadow: 0 4px 14px rgba(0,0,0,0.22);
        transition: background-color 0.12s ease;
      }
      button:hover { background: #e96f1a; border-color: #e96f1a; }
    `;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "译图";
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void this.translateImageUrl(img.currentSrc || img.src, img.getBoundingClientRect());
    });
    shadow.appendChild(style);
    shadow.appendChild(btn);
    document.documentElement.appendChild(host);
    this.pillHost = host;
  }

  async translateImageUrl(imageUrl: string, rect?: DOMRect): Promise<void> {
    const keep = this.pinned ? this.position : null;
    this.reset();
    const sourceUrl = location.href;
    const sourceTitle = document.title;
    const host = document.createElement("div");
    host.id = RESULT_HOST_ID;
    host.className = "sip-ext-root";
    host.style.cssText = "position:fixed;top:0;left:0;z-index:2147483647;pointer-events:none;";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = IMAGE_CARD_CSS;
    const card = document.createElement("div");
    card.className = "card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "Sip 译图解读");
    card.innerHTML = `
      <div class="head">
        ${CARD_GRIP}
        <span>Sip 译图解读</span>
        <div class="head-actions">${cardControls(Boolean(keep))}</div>
      </div>
      <div class="body" aria-live="polite">
        <div class="loading"><span class="spinner"></span>正在解读图片…</div>
      </div>
    `;
    const body = card.querySelector<HTMLElement>(".body")!;
    shadow.append(style, card);
    document.documentElement.appendChild(host);
    this.resultHost = host;
    this.pinned = Boolean(keep);
    this.position = keep ?? {
      left: rect?.left ?? (window.innerWidth - (card.offsetWidth || 380)) / 2,
      top: rect ? Math.min(window.innerHeight - 300, rect.top + 12) : 80,
    };
    const reposition = () => {
      if (this.resultHost !== host || !this.position) return;
      this.position = placeCard(card, this.position);
      body.tabIndex = body.scrollHeight > body.clientHeight + 1 ? 0 : -1;
    };
    this.unbindCard = bindFloatingCard(card, {
      move: position => { this.position = position; },
      pin: pinned => { this.pinned = pinned; },
      close: () => this.closeResult(),
      resize: reposition,
    });
    reposition();

    const res = await sendBgMessage<VisionExplainResponse>({
      type: "SIP_VISION_TRANSLATE",
      imageUrl,
      pageTitle: sourceTitle,
    }).catch<VisionExplainResponse>((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : "译图失败",
    }));

    if (this.resultHost !== host || location.href !== sourceUrl) return;
    if (!res?.ok) {
      body.textContent = res?.error || "译图失败，请确认 Sip 已配置视觉模型";
      body.setAttribute("role", "alert");
      reposition();
      return;
    }

    const combined = [
      res.summary ? `核心：${res.summary}` : "",
      res.translatedText ? `\n译文：\n${res.translatedText}` : "",
      res.keyPoints?.length ? `\n要点：\n- ${res.keyPoints.join("\n- ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    body.innerHTML = `
      ${res.summary ? `<div style="font-weight:600;">${escapeHtml(res.summary)}</div>` : ""}
      ${res.translatedText ? `<div class="box">${escapeHtml(res.translatedText)}</div>` : ""}
      ${
        res.keyPoints?.length
          ? `<div class="box"><span class="badge">要点拆解</span><ul style="margin:4px 0 0;padding-left:16px;">${res.keyPoints
              .map((kp) => `<li>${escapeHtml(kp)}</li>`)
              .join("")}</ul></div>`
          : ""
      }
    `;
    const foot = document.createElement("div");
    foot.className = "foot";
    foot.innerHTML = `
        <button type="button" class="btn-sec" data-act="copy">复制</button>
        <button type="button" class="btn-pri" data-act="save">存为 Sip 笔记</button>
    `;
    card.appendChild(foot);
    reposition();
    foot.querySelector<HTMLButtonElement>("[data-act='copy']")?.addEventListener("click", async (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      try {
        await navigator.clipboard.writeText(combined);
        button.textContent = "已复制";
      } catch {
        button.textContent = "复制失败";
      }
    });
    foot.querySelector("[data-act='save']")?.addEventListener("click", async (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      button.disabled = true;
      const result = await sendBgMessage<{ ok: boolean }>({
        type: "SIP_HIGHLIGHT_ADD",
        quoteOrig: sourceTitle,
        quoteZh: combined,
        sourceKind: "article",
        sourceTitle,
        sourceUrl,
        color: "blue",
        tags: ["译图解读"],
      }).catch(() => null);
      button.disabled = Boolean(result?.ok);
      button.textContent = result?.ok ? "已保存" : "保存失败，重试";
    });
  }
}

const IMAGE_CARD_CSS = `
  ${FLOATING_CARD_CSS}
  :host { all:initial }
  * { box-sizing:border-box }
  button { font:inherit; cursor:pointer; border:0; color:inherit; }
  ${CARD_CONTROLS_CSS}
  .card {
    position:fixed; pointer-events:auto; width:380px; max-width:calc(100vw - 20px);
    max-height:min(620px, calc(100vh - 20px)); display:flex; flex-direction:column;
    background:#fffdf9; color:#241f1a; border-radius:16px; border:1px solid rgba(36,31,26,.1);
    box-shadow:0 18px 44px rgba(20,15,10,.16),0 2px 8px rgba(20,15,10,.06);
    font:13px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;
  }
  .head { display:flex; align-items:center; justify-content:space-between; flex:none; padding:15px 14px 9px; font-size:14px; font-weight:650; }
  .icon-btn { display:grid; place-items:center; width:26px; height:26px; background:transparent; padding:0; border-radius:7px; opacity:.66; }
  .icon-btn:hover { opacity:1; background:rgba(130,120,105,.12); }
  .body { padding:0 15px 14px; overflow:auto; overscroll-behavior:contain; overflow-wrap:anywhere; user-select:text; -webkit-user-select:text; }
  .body > * + * { margin-top:10px; }
  .body[role=alert] { color:#ad4414; }
  .box { background:rgba(125,103,77,.06); border-radius:10px; padding:9px 11px; white-space:pre-wrap; }
  .badge { font-size:11px; font-weight:650; opacity:.74; }
  .loading { display:flex; align-items:center; gap:8px; opacity:.75; }
  .spinner { width:13px; height:13px; border-radius:50%; border:2px solid rgba(233,111,26,.22); border-top-color:#e96f1a; }
  @media (prefers-reduced-motion:no-preference) { .spinner { animation:spin .75s linear infinite; } }
  @keyframes spin { to { transform:rotate(360deg); } }
  .foot { display:flex; justify-content:flex-end; gap:6px; padding:9px 14px 12px; border-top:1px solid rgba(128,118,108,.14); }
  .btn-pri,.btn-sec { border-radius:8px; padding:5px 10px; font-size:12px; font-weight:600; }
  .btn-pri { background:#c4520b; color:#fff; }
  .btn-sec { background:rgba(125,103,77,.09); }
  .foot button:hover { filter:brightness(.94); }
  .foot button:disabled { cursor:default; opacity:.7; }
  @media (prefers-color-scheme:dark) {
    .card { background:#23211f; color:#f5f2ed; border-color:rgba(255,255,255,.14); }
    .body[role=alert] { color:#ffb987; }
    .box,.btn-sec { background:rgba(255,255,255,.065); }
  }
`;
