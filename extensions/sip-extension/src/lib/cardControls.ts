/**
 * [INPUT]: 网页卡片的影子树、明暗模式和系统高对比度偏好。
 * [OUTPUT]: 统一按钮的键盘焦点、输入区边线、插入点与占位文本。
 * [POS]: 选区卡、译图、批注和改译共用。各卡片自行排版。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export const CARD_CONTROLS_CSS = `
  :host {
    --field-bg: #f8f5f0;
    --field-active: #fffefa;
    --line: #3727191f;
    --field-focus: #9a8878;
    --action: #ab470e;
    --subtle: #786e64;
    --paper: #fffdf9;
    --picked: #faede2;
  }
  @media (prefers-color-scheme: dark) {
    :host {
      --field-bg: #ffffff0c;
      --field-active: #ffffff11;
      --line: #ffffff24;
      --field-focus: #968374;
      --action: #ffb17c;
      --subtle: #c0b6aa;
      --paper: #302c28;
      --picked: #ff984324;
    }
  }
  button:focus-visible, .body:focus-visible {
    outline: 1.5px solid var(--field-focus);
    outline-offset: 1px;
  }
  .body:focus-visible { outline-offset: -2px; }
  input, textarea {
    -webkit-appearance: none;
    appearance: none;
    color: inherit;
    caret-color: var(--action);
    outline: none;
    font: inherit;
    resize: none;
    scrollbar-width: thin;
  }
  input::placeholder, textarea::placeholder { color: var(--subtle); opacity: .86; }
  .quick-editor, .pill-note-input, .hl-note-input, .followup-bar, textarea.note-field {
    border: 1px solid var(--line);
    border-radius: 11px;
    background: var(--field-bg);
    transition: border-color .15s ease;
  }
  :is(.quick-editor, .followup-bar):focus-within,
  :is(.pill-note-input, .hl-note-input, textarea.note-field):focus {
    background: var(--field-active);
    border-color: var(--field-focus);
  }
  @media (forced-colors: active) {
    button:focus-visible, input:focus, textarea:focus { outline: 2px solid Highlight !important; }
  }
`;
