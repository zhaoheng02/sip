/**
 * [INPUT]: 当前卡片、触发按钮和调用方提供的菜单项。
 * [OUTPUT]: 在卡片可视区内打开菜单。键盘可逐项移动焦点或返回触发按钮。
 * [POS]: 字号和提示词共用。菜单只展示标题，选中后调用原操作。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
interface Item {
  label: string;
  selected?: boolean;
  scale?: number;
  action: () => void;
  footer?: boolean;
}

export function closeSelectionMenu(card: HTMLElement, restore = false) {
  const menu = card.querySelector(".selection-menu");
  if (!menu) return false;
  const trigger = card.querySelector<HTMLButtonElement>('[aria-haspopup="menu"][aria-expanded="true"].card-menu-trigger');
  menu.remove();
  trigger?.setAttribute("aria-expanded", "false");
  if (restore) trigger?.focus({ preventScroll: true });
  return true;
}

export function toggleSelectionMenu(card: HTMLElement, trigger: HTMLButtonElement, items: Item[]) {
  const opened = trigger.getAttribute("aria-expanded") === "true";
  closeSelectionMenu(card);
  if (opened || !items.length) return;
  trigger.setAttribute("aria-expanded", "true");
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", trigger.getAttribute("aria-label") || trigger.innerText);
  menu.className = "selection-menu";
  const buttons = items.map(item => {
    const button = document.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.setAttribute("role", item.selected === undefined ? "menuitem" : "menuitemradio");
    if (item.selected !== undefined) button.setAttribute("aria-checked", String(item.selected));
    if (item.footer) button.className = "menu-footer";
    if (item.scale) button.style.fontSize = 13 * item.scale + "px";
    button.textContent = item.label;
    button.onclick = event => {
      event.stopPropagation();
      closeSelectionMenu(card, true);
      item.action();
    };
    menu.append(button);
    return button;
  });
  const move = (index: number) => {
    const target = buttons[(index + buttons.length) % buttons.length];
    target.focus({ preventScroll: true });
    if (target.offsetTop < menu.scrollTop) menu.scrollTop = target.offsetTop;
    else if (target.offsetTop + target.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = target.offsetTop + target.offsetHeight - menu.clientHeight;
    }
  };
  menu.onkeydown = event => {
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const positions: Record<string, number> = {
      ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: buttons.length - 1,
    };
    if (event.key === "Tab") {
      closeSelectionMenu(card, true);
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(positions, event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    move(positions[event.key]);
  };
  menu.addEventListener("focusout", () => {
    queueMicrotask(() => {
      if (menu.isConnected && !menu.matches(":focus-within")) closeSelectionMenu(card);
    });
  });
  card.append(menu);
  // 菜单位于卡片内，避免被正文滚动区裁切。空间不足时向上展开。
  const bounds = card.getBoundingClientRect();
  const anchor = trigger.getBoundingClientRect();
  const below = bounds.bottom - anchor.bottom - 12;
  const above = anchor.top - bounds.top - 12;
  const upwards = below < menu.offsetHeight && above > below;
  menu.style.maxHeight = Math.max(48, Math.min(220, upwards ? above : below)) + "px";
  menu.style.left = Math.max(8, Math.min(anchor.left - bounds.left, card.clientWidth - menu.offsetWidth - 8)) + "px";
  menu.style.top = (upwards ? anchor.top - menu.offsetHeight - 5 : anchor.bottom + 4) - bounds.top + "px";
  move(Math.max(0, items.findIndex(item => item.selected)));
}
