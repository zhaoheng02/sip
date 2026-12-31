/**
 * [INPUT]: 卡片外壳、标题栏和控制器的固定状态。
 * [OUTPUT]: 共享移动手柄、图钉、关闭按钮和视口内定位。
 * [POS]: 译图与选区卡共用。手势绑定在重绘时保留的外壳上。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export type CardPosition = { left: number; top: number };

const GAP = 10;
const MOVE = "拖动移位，点击换边，方向键微调";

export const CARD_GRIP = `<button type="button" class="head-grip" data-act="move-card"
    aria-label="移动弹窗" title="${MOVE}" aria-description="${MOVE}">
  <svg width="18" height="8" viewBox="0 0 18 8" fill="currentColor" aria-hidden="true">
    <circle cx="4" cy="2" r="1.1"/><circle cx="9" cy="2" r="1.1"/><circle cx="14" cy="2" r="1.1"/>
    <circle cx="4" cy="6" r="1.1"/><circle cx="9" cy="6" r="1.1"/><circle cx="14" cy="6" r="1.1"/>
  </svg>
</button>`;

export function cardControls(pinned = false): string {
  const label = pinned ? "取消固定" : "固定弹窗";
  return `<button type="button" class="icon-btn${pinned ? " pinned" : ""}" data-act="toggle-pin"
    aria-label="${label}" title="${label}" aria-pressed="${pinned}">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="${pinned ? "currentColor" : "none"}"
      stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M12 17v5M8 3h8a2 2 0 0 1 1 3.73V11l3 3v3H4v-3l3-3V6.73A2 2 0 0 1 8 3Z"/>
    </svg>
  </button>
  <button type="button" class="icon-btn close" data-act="close" aria-label="关闭 (Esc)" title="关闭 (Esc)">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
      stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
  </button>`;
}

export const FLOATING_CARD_CSS = `
  .head { position:relative; touch-action:none; cursor:grab; -webkit-user-select:none; user-select:none; }
  .head-grip {
    display:grid; place-items:center; position:absolute; top:0; left:50%; transform:translateX(-50%);
    border:0; border-radius:4px; padding:0; width:48px; height:14px; background:transparent;
    cursor:grab; color:inherit; opacity:.29;
  }
  .head:hover .head-grip, .head-grip:focus-visible, .dragging .head-grip { opacity:.65; }
  .dragging .head, .dragging .head-grip { cursor:grabbing; }
  .head-actions { display:inline-flex; align-items:center; flex-shrink:0; gap:2px; }
  .head .icon-btn.pinned { opacity:1; color:#c1530b; background:rgba(233,111,26,.12); }
  .head [data-act="toggle-pin"] svg { transform:rotate(36deg); }
  .head .pinned[data-act="toggle-pin"] svg { transform:rotate(0); }
  @media (prefers-reduced-motion:no-preference) {
    .head-grip { transition:opacity .15s ease; }
    .head [data-act="toggle-pin"] svg { transition:transform .18s cubic-bezier(.2,.75,.3,1.35); }
  }
  @media (prefers-color-scheme:dark) {
    .head .icon-btn.pinned { color:#ffab6e; background:rgba(233,111,26,.22); }
  }
`;

export function placeCard(card: HTMLElement, position: CardPosition): CardPosition {
  const clamp = (n: number, limit: number) => Math.max(GAP, Math.min(n, limit - GAP));
  const left = clamp(position.left, window.innerWidth - (card.offsetWidth || 0));
  const top = clamp(position.top, window.innerHeight - (card.offsetHeight || 0));
  card.style.left = left + "px";
  card.style.top = top + "px";
  return { left, top };
}

type CardActions = {
  move: (position: CardPosition) => void;
  pin: (pinned: boolean) => void;
  close: () => void;
  resize: () => void;
};

export function bindFloatingCard(card: HTMLElement, actions: CardActions): () => void {
  const abort = new AbortController();
  const options = { signal: abort.signal };
  let drag: { id: number; x: number; y: number; origin: CardPosition; grip: boolean; moved: boolean } | undefined;
  const position = () => ({ left: card.offsetLeft, top: card.offsetTop });
  const move = (next: CardPosition) => actions.move(placeCard(card, next));

  function switchSide() {
    const right = window.innerWidth - card.offsetWidth - GAP;
    move({ left: card.offsetLeft > right / 2 ? GAP : right, top: card.offsetTop });
  }

  function finish(event?: PointerEvent) {
    if (!drag || (event && event.pointerId !== drag.id)) return;
    const { id, moved, grip } = drag;
    drag = undefined;
    card.classList.remove("dragging");
    if (card.hasPointerCapture?.(id)) card.releasePointerCapture(id);
    if (event?.type === "pointerup" && grip && !moved) switchSide();
  }

  card.addEventListener("pointerdown", event => {
    if (drag || !event.isPrimary || event.button !== 0) return;
    const target = event.target as Element;
    if (!target.closest(".head") || target.closest("button:not(.head-grip),[data-no-drag],input,textarea,a,select")) return;
    event.preventDefault();
    event.stopPropagation();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: position(),
      grip: !!target.closest(".head-grip"), moved: false };
    card.classList.add("dragging");
    // 收到译文时会重绘手柄。由外壳捕获指针，拖出卡片仍可继续。
    card.setPointerCapture(event.pointerId);
  }, options);
  card.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    drag.moved = true;
    move({ left: drag.origin.left + dx, top: drag.origin.top + dy });
  }, options);
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
    card.addEventListener(type, finish, options);
  }
  window.addEventListener("blur", () => finish(), options);

  card.addEventListener("click", event => {
    const button = (event.target as Element).closest<HTMLButtonElement>(".head button[data-act]");
    if (!button) return;
    const action = button.dataset.act;
    if (action === "move-card") {
      // 指针已在抬起时处理。键盘和辅助技术仍走按钮激活事件。
      if (!event.detail) switchSide();
    } else if (action === "toggle-pin") {
      const pinned = button.getAttribute("aria-pressed") !== "true";
      const label = pinned ? "取消固定" : "固定弹窗";
      button.classList.toggle("pinned", pinned);
      button.setAttribute("aria-pressed", String(pinned));
      button.setAttribute("aria-label", label);
      button.title = label;
      button.querySelector("svg")?.setAttribute("fill", pinned ? "currentColor" : "none");
      actions.pin(pinned);
    } else if (action === "close") actions.close();
  }, options);

  card.addEventListener("keydown", event => {
    if (!(event.target as Element).closest(".head-grip") || event.metaKey || event.ctrlKey || event.altKey) return;
    const step = event.shiftKey ? 40 : 8;
    const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
    const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    event.stopPropagation();
    move({ left: card.offsetLeft + dx, top: card.offsetTop + dy });
  }, options);
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(actions.resize);
  observer?.observe(card);
  window.addEventListener("resize", actions.resize, options);
  return () => {
    finish();
    abort.abort();
    observer?.disconnect();
  };
}
