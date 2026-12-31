/**
 * [INPUT]: floatingCard 提供拖动和图钉按钮。选区卡状态、查询响应、多引擎并行槽位与内联朗读状态。
 * [OUTPUT]: 双语摘录可写整段笔记。菜单直接选择字号。词条按需展开搭配和记忆。选文与双语摘录共用标题栏操作。原文默认单行可点击展开。提供 Bob 式多引擎勾选并行对照与选用，以及标明本机或云端服务的卡片内联朗读控制条。底部展开追问后可直达侧边栏。恢复焦点前挂载选文操作。
 * [POS]: 展示查词、多引擎并行翻译、内联朗读、追问与笔记状态。快捷键和桥接写入由控制器负责。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { CARD_GRIP, cardControls } from "./floatingCard.ts";
export { SELECTION_POPOVER_CSS } from "./selectionPopoverStyles.ts";
import type { TranslatedSelection } from "./selectionAnchor.ts";
import { SELECTION_ENGINE_LABELS, type SelectionEngineChoice } from "./selectionEngineChoice.ts";
import { cleanEngineDisplayLabel, currentTranslation, isShortEnglishTerm, lookupTextResult, POPOVER_FONT_SCALES, type CardUiState, type PopoverOpenOptions } from "./selectionPopoverModel.ts";
import type { LookupResponse, TranslateEngine } from "./types.ts";

export function replacePopoverCardHtml(card: HTMLElement, html: string, mount?: () => void): void {
  const root = card.getRootNode();
  const active = root instanceof ShadowRoot ? root.activeElement : null;
  const preserveFocus = active && card.contains(active);
  const control = preserveFocus
    ? active.getAttributeNames().find((name) => name.startsWith("data-"))
    : undefined;
  const value = control ? active?.getAttribute(control) : undefined;
  const caret = active instanceof HTMLInputElement ? [active.selectionStart, active.selectionEnd] as const : null;
  const scrollTop = card.querySelector(".body")?.scrollTop ?? 0;

  card.innerHTML = html;
  mount?.();
  const body = card.querySelector(".body");
  if (body) body.scrollTop = scrollTop;
  if (!preserveFocus) return;

  const replacement = control && value
    ? card.querySelector<HTMLElement>(`[${control}="${CSS.escape(value)}"]:not(:disabled)`)
    : null;
  (replacement ?? card).focus({ preventScroll: true });
  if (replacement instanceof HTMLInputElement && caret) replacement.setSelectionRange(caret[0], caret[1]);
  // 新增的保存回执会占掉一行。仅滚动卡片，让正在编辑的控件留在可视区域。
  if (body && replacement && body !== replacement && body.contains(replacement)) {
    const bounds = body.getBoundingClientRect();
    const field = replacement.getBoundingClientRect();
    if (field.bottom > bounds.bottom - 4) body.scrollTop += field.bottom - bounds.bottom + 4;
    else if (field.top < bounds.top + 4) body.scrollTop -= bounds.top - field.top + 4;
  }
}

function sourceKindBadge(kind?: string): string {
  switch (kind) {
    case "youtube":
      return "YouTube";
    case "bilibili":
      return "B站";
    case "netflix":
      return "Netflix";
    case "book":
      return "电子书";
    case "media":
      return "播客";
    case "article":
      return "文章";
    case "web":
      return "网页";
    default:
      return "记录";
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function savedBanner(state: CardUiState, label: string, chosen = ""): string {
  if (!state.savedHighlight) return "";
  const stored = state.savedHighlight.quoteZh?.trim() ?? "";
  const changed = chosen && stored !== chosen;
  return `<div class="saved-banner">
    <div class="saved-head">
      <span role="status">${label}</span>
      <div class="foot-group">
        <button type="button" class="audio-pill" data-act="jump-saved">定位原文</button>
      </div>
    </div>
    ${changed || state.updatingTranslation ? `<div class="saved-choice">
      <span class="muted">${stored ? "已存译文 · " + escapeHtml(stored) : "原划线还没有译文"}</span>
      <button type="button" class="btn-sec" data-act="update-translation" ${state.updatingTranslation ? "disabled" : ""}>
        ${state.updatingTranslation ? "更新中…" : stored ? "更新划线译文" : "补上这版译文"}
      </button>
    </div>` : ""}
    ${state.translationMessage ? `<span role="status">${escapeHtml(state.translationMessage)}</span>` : ""}
    <div class="hl-bar">
      <input class="hl-note-input" data-role="quick-note" aria-label="批注"
        placeholder="补充一句批注" value="${escapeHtml(state.hlNote ?? "")}" />
      <button type="button" class="btn-sec" data-act="save-note" ${state.savingNote ? "disabled" : ""}>
        ${state.savingNote ? "保存中…" : "保存批注"}
      </button>
    </div>
    ${state.noteSavedMsg ? `<span class="muted" role="status" data-note-status>${escapeHtml(state.noteSavedMsg)}</span>` : ""}
  </div>`;
}


export function translatedCardHtml(state: CardUiState, selection: TranslatedSelection): string {
  const preview = Array.from(selection.selected);
  const shortPreview = preview.length > 240 ? preview.slice(0, 240).join("") + "…" : selection.selected;
  return `
    <div class="head">
      ${CARD_GRIP}
      <div class="head-top">
        <span class="term">双语摘录</span>
        <div class="head-actions">${cardControls(state.pinned)}</div>
      </div>
    </div>
    <div class="body" data-role="card-body" tabindex="-1" role="region" aria-label="卡片内容">
      <div class="box">
        <div class="muted">所选译文</div>
        <div>${escapeHtml(shortPreview)}</div>
      </div>
      <div class="muted">${selection.kind === "paragraph" ? "保存本段的完整原文和现有译文。" : escapeHtml(selection.message)}</div>
      ${savedBanner(state, "已保存整段双语")}
    </div>
    <div class="foot">
      <div class="foot-row">
        <button type="button" class="btn-sec" data-act="copy">复制所选文字</button>
        ${selection.kind === "paragraph" ? '<button class="btn-ghost" data-act="paragraph-note">整段笔记</button>' : ""}
        ${selection.kind === "paragraph" && !state.saved
          ? `<button type="button" class="btn-pri" data-act="save-quote" ${state.savingHighlight ? "disabled" : ""}>
              ${state.savingHighlight ? "保存中…" : "保存整段双语"}
            </button>`
          : `<button type="button" class="btn-pri" data-act="continue">继续阅读</button>`}
      </div>
      ${state.statusText ? `<div class="muted" role="status">${escapeHtml(state.statusText)}</div>` : ""}
    </div>`;
}

export function lookupCardView(
  opts: PopoverOpenOptions,
  data: LookupResponse | null,
  state: CardUiState,
  engineChoice: SelectionEngineChoice,
) {
  const atlas = state.atlas;
  const isTerm = isShortEnglishTerm(opts.text);
  const fontSize = state.fontSize ?? "md";
  const fontMeta = POPOVER_FONT_SCALES[fontSize] ?? POPOVER_FONT_SCALES.md;
  const title = data?.dict?.lemma || data?.lemma || atlas?.word || (isTerm ? opts.text : "选文");
  const ipa = data?.dict?.ipa || data?.phonetic || state.instantDict?.ipa || atlas?.us || atlas?.uk || "";
  const engines = Object.entries(SELECTION_ENGINE_LABELS) as Array<[TranslateEngine, string]>;
  const activeEngines = engineChoice.activeEngines?.length ? engineChoice.activeEngines : [engineChoice.current];
  const isMulti = activeEngines.length >= 2;
  const { current: engine } = engineChoice;
  const primaryEng = state.preferredEngine && activeEngines.includes(state.preferredEngine)
    ? state.preferredEngine
    : activeEngines[0];
  const rawSourceLabel = (data?.ok && (data.engineLabel || data.engine))
    ? (data.engineLabel || data.engine || "")
    : SELECTION_ENGINE_LABELS[engine];
  const sourceLabel = cleanEngineDisplayLabel(rawSourceLabel) || SELECTION_ENGINE_LABELS[engine];
  const hasIpaRow = Boolean(ipa || isTerm || (atlas?.id && (atlas.hasUk || atlas.hasUs)));
  const mainTranslation = currentTranslation(data, state) || lookupTextResult(data);
  const missingWord = data?.errorCode === "dictionary_miss"
    || (isTerm && data?.engine === "offline" && !lookupTextResult(data) && !data?.dict?.meaning);
  const noTranslation = !isTerm && !lookupTextResult(data);
  const vocab = data?.vocab;
  const contexts = vocab?.contexts ?? [];
  const tts = state.tts;
  const ttsActive = Boolean(tts && (tts.status === "loading" || tts.status === "playing" || tts.status === "paused"));
  const anySlotLoading = isMulti
    ? activeEngines.every((eng) => state.engineResults?.[eng]?.loading !== false)
    : state.loading;
  const hasLookupOk = Boolean(data?.ok || Object.values(state.engineResults ?? {}).some((s) => s?.data?.ok));
  const reviewExpanded = Boolean(vocab && (vocab.due || state.reviewOpen));

  const renderWordAudioPill = (kind: "us" | "uk") => {
    const label = kind === "us" ? "美" : "英";
    const isPlaying = state.audioPlaying === kind;
    const isLoading = state.audioLoading === kind;
    const cls = isPlaying ? " playing" : isLoading ? " loading" : "";
    const aria = isPlaying ? `正在朗读${label}音，点击停止` : `${label}式发音`;
    return `<button type="button" class="audio-pill${cls}" data-word-audio="${kind}" aria-pressed="${isPlaying ? "true" : "false"}" aria-label="${aria}"><span class="aud-ico"><svg class="aud-spk" width="10.5" height="10.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg><span class="aud-eq" aria-hidden="true"><span></span><span></span><span></span></span></span><span class="aud-lbl">${label}</span></button>`;
  };

  const splitCollocation = (raw: string): [string, string] => {
    const parts = raw.split(/\s*[|｜]\s*/);
    if (parts.length >= 2) return [parts[0].trim(), parts.slice(1).join(" · ").trim()];
    return [raw.trim(), ""];
  };

  const renderSingleError = (d: LookupResponse | null | undefined, retryAttr: string) => `<div class="box">
      <span style="color:#c2410c;font-size:12px;">${escapeHtml(missingWord
        ? "离线词典未找到这个词"
        : d?.errorCode === "consent_required"
          ? "未连接 Sip：允许启用免费在线翻译（文本将发往外部服务）？"
          : d?.error || (d?.offline ? "无法连接 Sip，请确认客户端已打开" : "暂时没有可用译文"))}</span>
      <div style="margin-top:4px;display:flex;gap:6px;flex-wrap:wrap;">${d?.errorCode === "consent_required"
        ? `<button type="button" class="btn-sec" data-act="consent-translate">允许并翻译</button>
           <button type="button" class="btn-sec" data-act="reconnect" ${state.reconnecting ? "disabled" : ""}>${state.reconnecting ? "重连中…" : "重新连接 Sip"}</button>`
        : d?.offline
          ? `<button type="button" class="btn-sec" data-act="reconnect" ${state.reconnecting ? "disabled" : ""}>${state.reconnecting ? "重连中…" : "重新连接 Sip"}</button>`
          : `<button type="button" class="btn-sec" ${retryAttr}>${isTerm ? "重试查词" : "重试"}</button>`}</div>
    </div>`;

  const renderTtsBar = () => {
    if (!tts || tts.status === "idle") return "";
    const isErr = tts.status === "error";
    const pct = tts.total > 1 ? Math.round((tts.currentIndex / tts.total) * 100) : 0;
    const label = isErr
      ? tts.error || "朗读不可用"
      : tts.status === "loading"
        ? `${tts.mode !== "browser" && tts.modelLabel ? tts.modelLabel : "准备朗读"}…${tts.total > 1 ? ` ${tts.currentIndex}/${tts.total}` : ""}`
        : tts.status === "paused"
          ? `已暂停${tts.total > 1 ? ` · ${tts.currentIndex}/${tts.total}` : ""}`
          : `${tts.mode !== "browser" ? (tts.modelLabel || "本机朗读") : "浏览器朗读"}${tts.total > 1 ? ` · ${tts.currentIndex}/${tts.total}` : "中"}`;
    const playIcon = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
    const pauseIcon = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`;
    return `<div class="tts-bar ${isErr ? "err" : ""}" role="status" aria-live="polite">
      ${tts.status === "loading" ? `<span class="spinner" aria-hidden="true"></span>` : ""}
      ${tts.status === "playing" || tts.status === "paused"
        ? `<button type="button" class="tts-btn" data-act="tts-toggle-pause" aria-label="${tts.status === "paused" ? "继续朗读" : "暂停朗读"}">${tts.status === "paused" ? playIcon : pauseIcon}</button>`
        : ""}
      <span class="tts-label">${escapeHtml(label)}</span>
      ${!isErr && tts.total > 1 ? `<span class="tts-progress" aria-hidden="true"><i style="width:${pct}%"></i></span>` : ""}
      <button type="button" class="tts-stop" data-act="tts-stop" aria-label="停止朗读">${isErr ? "关闭" : "停止"}</button>
    </div>`;
  };

  const renderMultiStack = () => {
    const validCount = activeEngines.filter((eng) => lookupTextResult(state.engineResults?.[eng]?.data)).length;
    return `<div class="tr-stack" role="region" aria-label="多引擎并行译文">
      ${activeEngines.map((eng) => {
        const slot = state.engineResults?.[eng];
        const loading = slot ? slot.loading : state.loading;
        const slotData = slot?.data ?? null;
        const tr = lookupTextResult(slotData);
        const rawSlotLabel = (slotData?.ok && (slotData.engineLabel || slotData.engine))
          ? (slotData.engineLabel || slotData.engine || SELECTION_ENGINE_LABELS[eng])
          : SELECTION_ENGINE_LABELS[eng];
        const slotLabel = cleanEngineDisplayLabel(rawSlotLabel) || SELECTION_ENGINE_LABELS[eng];
        const isPreferred = eng === primaryEng;
        const isCopied = state.copiedEngine === eng;
        return `<div class="tr-block ${isPreferred ? "is-primary" : ""}" data-engine-block="${eng}">
          <div class="tr-block-head">
            <div class="tr-block-title">
              <span class="badge ${isPreferred ? "" : "neutral"}">${escapeHtml(slotLabel)}</span>
              ${tr && validCount >= 2
                ? isPreferred
                  ? `<span class="tr-picked">已选用</span>`
                  : `<button type="button" class="tr-adopt" data-adopt-engine="${eng}">选用</button>`
                : ""}
            </div>
            <div class="tr-block-acts">
              ${tr
                ? `<button type="button" class="meta-btn icon-only ${isCopied ? "ok" : ""}" data-copy-engine="${eng}" aria-label="${isCopied ? "已复制" : `复制 ${slotLabel} 译文`}">${isCopied
                  ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`
                  : `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`}</button>`
                : ""}
              <button type="button" class="meta-btn icon-only" data-retry-engine="${eng}" aria-label="重试 ${slotLabel}" ${loading ? "disabled" : ""}><svg width="11.5" height="11.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg></button>
              <button type="button" class="meta-btn icon-only" data-remove-engine="${eng}" aria-label="移除 ${slotLabel}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
            </div>
          </div>
          <div class="tr-block-body">
            ${loading
              ? `<div class="tr-loading"><span class="spinner"></span><span class="muted">翻译中…</span></div>`
              : tr
                ? `<div class="${isPreferred ? "main-tr" : "tr-block-text"}" aria-live="polite">${escapeHtml(tr)}</div>`
                : `<div class="tr-err">
                    <span>${escapeHtml(slotData?.errorCode === "consent_required" ? "需要允许在线翻译" : slotData?.error || (slotData?.offline ? "无法连接 Sip" : "暂无译文"))}</span>
                    ${slotData?.errorCode === "consent_required"
                      ? `<button type="button" class="audio-pill" data-act="consent-translate">允许并翻译</button>`
                      : slotData?.offline
                        ? `<button type="button" class="audio-pill" data-act="reconnect" ${state.reconnecting ? "disabled" : ""}>重连 Sip</button>`
                        : `<button type="button" class="audio-pill" data-retry-engine="${eng}">重试</button>`}
                  </div>`}
          </div>
        </div>`;
      }).join("")}
    </div>`;
  };

  const renderEngineMenu = () => state.engineMenuOpen
    ? `<div class="engine-menu" role="menu" aria-label="选择翻译引擎">
        <div class="engine-menu-hint">勾选多个引擎，并行对照翻译</div>
        <div class="engine-menu-grid">
          ${engines
            .map(([id, lbl]) => {
              const checked = activeEngines.includes(id);
              const locked = checked && activeEngines.length <= 1;
              return `<button type="button" class="engine-opt ${checked ? "active" : ""}" role="menuitemcheckbox" data-engine="${id}" aria-checked="${checked}" aria-disabled="${locked}">
                <span class="engine-check ${checked ? "checked" : ""}" aria-hidden="true">${checked ? `<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>` : ""}</span>
                <span>${lbl}</span>
              </button>`;
            })
            .join("")}
        </div>
      </div>`
    : "";

  const html = `
    <div class="head">
      ${CARD_GRIP}
      <div class="head-top">
        <div class="title-row">
          <span class="term">${escapeHtml(title)}</span>
          ${atlas?.cefr ? `<span class="badge blue">${escapeHtml(atlas.cefr)}</span>` : ""}
          ${atlas?.topicZh ? `<span class="badge neutral">${escapeHtml(atlas.topicZh)}</span>` : ""}
          ${
            !isTerm
              ? `<button type="button" class="icon-btn ${ttsActive ? "speaking" : ""}" data-act="speak" data-no-drag aria-pressed="${ttsActive}" aria-label="${ttsActive ? "停止朗读" : "内联朗读选文"}">${
                  ttsActive
                    ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>`
                    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`
                }</button>`
              : ""
          }
        </div>
        <div class="head-actions">
          <button type="button" class="icon-btn font-btn card-menu-trigger ${fontSize !== "md" ? "active" : ""}" data-no-drag
            data-act="select-font" aria-label="调整字号" aria-expanded="false" aria-haspopup="menu" data-tip="字号 · ${fontMeta.label}">Aa</button>
          ${cardControls(state.pinned)}
        </div>
      </div>
      ${
        hasIpaRow
          ? `<div class="head-sub">
              <div class="ipa-row">
                ${ipa ? `<span class="ipa">/${escapeHtml(ipa.replace(/^\/|\/$/g, ""))}/</span>` : ""}
                ${isTerm ? `${renderWordAudioPill("us")}${renderWordAudioPill("uk")}` : ""}
              </div>
            </div>`
          : ""
      }
    </div>
    <div class="body" data-role="card-body" tabindex="-1" role="region" aria-label="卡片内容">
      ${renderTtsBar()}
      ${
        data?.phrase?.meaning
          ? `<div class="box" style="background:rgba(59,130,246,0.08);border-color:rgba(59,130,246,0.22);">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                <div><span class="badge blue">所在短语</span> <b style="font-size:12.5px;">${escapeHtml(data.phrase.text)}</b></div>
                <button type="button" class="audio-pill" data-act="save-phrase" ${state.phraseSaved ? "disabled" : ""}>${state.phraseSaved ? "已收藏" : "收藏短语"}</button>
              </div>
              <div style="font-size:12px;">${escapeHtml(data.phrase.meaning)}</div>
            </div>`
          : ""
      }
      ${
        !isTerm
          ? `<button type="button" class="orig-strip ${state.origExpanded ? "expanded" : ""}" data-act="toggle-orig" aria-expanded="${Boolean(state.origExpanded)}">
              <span class="orig-tag">原文</span>
              <span class="orig-preview">${escapeHtml(opts.text)}</span>
              <svg class="orig-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
            </button>`
          : ""
      }
      ${
        anySlotLoading && state.instantDict
          ? `<div class="instant-dict">
              <div class="main-tr">${escapeHtml(state.instantDict.meaning)}</div>
              <div class="instant-meta"><span class="spinner"></span><span>本地速查 · 正在补全语境…</span></div>
            </div>`
          : isMulti
            ? renderMultiStack()
            : state.loading
              ? `<div style="display:flex;align-items:center;gap:8px;padding:6px 0;"><span class="spinner"></span><span class="muted">正在查询语境释义…</span></div>`
              : !data?.ok || missingWord || noTranslation
                ? renderSingleError(data, `data-act="retry-lookup"`)
                : `
                  <div class="sense-row">
                    ${
                      atlas?.imageDataUrl
                        ? `<img class="atlas-img" src="${atlas.imageDataUrl}" alt="${escapeHtml(title)}" />`
                        : ""
                    }
                    <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:5px;">
                      ${
                        data.dict?.meaning
                          ? `<div class="dict-inline">
                              <span class="badge neutral">词典${data.dict.tagLabel ? " · " + escapeHtml(data.dict.tagLabel) : ""}</span>
                              <div class="dict-meaning">${escapeHtml(data.dict.meaning)}</div>
                            </div>`
                          : ""
                      }
                      ${
                        lookupTextResult(data) && lookupTextResult(data) !== data.dict?.meaning
                          ? `<div class="main-tr" aria-live="polite">${escapeHtml(lookupTextResult(data))}</div>`
                          : !data.dict?.meaning
                            ? `<div class="main-tr" aria-live="polite">${escapeHtml(lookupTextResult(data) || "暂无结果")}</div>`
                            : ""
                      }
                    </div>
                  </div>
                  ${data.note ? `<div class="muted">${escapeHtml(data.note)}</div>` : ""}
                `
      }
      ${
        !state.loading || isMulti
          ? `<div class="tr-meta">
              <div class="tr-meta-left">
                ${
                  !isMulti
                    ? `<button type="button" class="meta-btn icon-only" data-act="copy" aria-label="复制"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg></button>`
                    : ""
                }
                <button type="button" class="meta-btn icon-only" data-act="retry-lookup" aria-label="${isMulti ? "全部重新翻译" : "重新翻译"}"><svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg></button>
              </div>
              <button type="button" class="meta-btn engine-trigger ${state.engineMenuOpen ? "active" : ""}" data-act="toggle-engine-menu" aria-haspopup="menu" aria-expanded="${Boolean(state.engineMenuOpen)}">
                <span>${isMulti ? `已选 ${activeEngines.length} 个引擎` : `翻译 · ${escapeHtml(sourceLabel)}`}</span>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
              </button>
            </div>
            ${renderEngineMenu()}`
          : ""
      }
      ${
        vocab
          ? `<div class="vocab-bar ${vocab.due ? "is-due" : ""}">
              <div class="vocab-head">
                <span class="vocab-label">${vocab.due ? "今日待复习 · " : "已在生词本 · "}遇到 ${vocab.contextsCount || 1} 次</span>
                <button type="button" class="vocab-toggle" data-act="toggle-review" aria-expanded="${reviewExpanded}">
                  <span>${reviewExpanded ? "收起评分" : "复习评分"}</span>
                  <svg class="orig-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
                </button>
              </div>
              ${
                reviewExpanded
                  ? `<div class="fsrs-row" role="group" aria-label="复习评分">
                      ${(
                        [
                          [1, "重来"],
                          [2, "困难"],
                          [3, "良好"],
                          [4, "简单"],
                        ] as const
                      )
                        .map(
                          ([grade, lbl]) =>
                            `<button type="button" class="fsrs-btn" data-rate="${grade}" ${state.ratingBusy != null ? "disabled" : ""}>${state.ratingBusy === grade ? "记录中…" : lbl}</button>`,
                        )
                        .join("")}
                    </div>`
                  : ""
              }
              ${state.fsrsLabel ? `<span class="vocab-done" role="status">${escapeHtml(state.fsrsLabel)}</span>` : ""}
            </div>`
          : ""
      }
      ${savedBanner(state, state.savedHighlight?.quoteZh?.trim() ? "已高亮保存" : "原文已保存", currentTranslation(data, state))}
      ${isTerm ? `<div class="word-tools">
        <button class="meta-btn" data-act="usage" aria-label="常用搭配" aria-expanded="${!!state.usageOpen}">常用搭配</button>
        <button class="meta-btn" data-act="word-tips" aria-label="记忆技巧" aria-expanded="${!!state.tipsOpen}">记忆技巧</button>
      </div>` : ""}
      ${state.usageOpen && state.atlasLoading ? '<span class="muted" role="status">正在查询搭配…</span>' : ""}
      ${state.usageOpen && !state.atlasLoading && !atlas?.collocations?.length && !atlas?.family?.length && !atlas?.tip
        ? '<span class="muted">暂无搭配或词族信息</span>' : ""}
      ${
        state.usageOpen && atlas && ((atlas.collocations?.length ?? 0) > 0 || (atlas.family?.length ?? 0) > 0 || atlas.tip)
          ? `<div class="atlas-meta">
              ${
                (atlas.collocations?.length ?? 0) > 0
                  ? `<div class="coll-list">
                      ${atlas.collocations!
                        .slice(0, 4)
                        .map((c) => {
                          const [en, zh] = splitCollocation(c);
                          return `<div class="coll-row"><span class="coll-en">${escapeHtml(en)}</span>${zh ? `<span class="coll-zh">${escapeHtml(zh)}</span>` : ""}</div>`;
                        })
                        .join("")}
                    </div>`
                  : ""
              }
              ${
                (atlas.family?.length ?? 0) > 0
                  ? `<div class="chips"><span class="muted" style="margin-right:2px;">词族</span>${atlas.family!
                      .slice(0, 4)
                      .map((f) => `<span class="chip mono">${escapeHtml(f)}</span>`)
                      .join("")}</div>`
                  : ""
              }
              ${atlas.tip ? `<div class="atlas-tip">${escapeHtml(atlas.tip)}</div>` : ""}
            </div>`
          : ""
      }
      ${state.usageOpen && !vocab && hasLookupOk ? '<button type="button" class="meta-btn known-link" data-act="known">标为已认识</button>' : ""}
      ${
        !state.tipsOpen ? "" : state.tipsLoading
          ? `<div class="box"><div style="display:flex;align-items:center;gap:6px;"><span class="spinner"></span><span class="muted">正在生成记忆技巧…</span></div></div>`
          : state.tipsError
            ? `<div class="box"><span style="color:#c2410c;font-size:11.5px;">${escapeHtml(state.tipsError)}</span></div>`
            : state.tips?.ok
              ? `<div class="box">
                  ${state.tips.cefr && !atlas?.cefr ? `<div class="badge-row"><span class="badge blue">${escapeHtml(state.tips.cefr)}</span></div>` : ""}
                  ${state.tips.contextMeaning ? `<div class="tip-context">本句含义：<b>${escapeHtml(state.tips.contextMeaning)}</b></div>` : ""}
                  ${(state.tips.tips ?? [])
                    .map((tip) => `<div class="tip-item"><div><span class="badge neutral">${escapeHtml(tip.kind)}</span> ${escapeHtml(tip.content)}</div></div>`)
                    .join("")}
                </div>`
              : ""
      }
      ${
        contexts.length > 0
          ? `<button type="button" class="ctx-toggle" data-act="toggle-contexts" aria-expanded="${Boolean(state.contextsOpen)}">
              <span>已收例句（${contexts.length} 条）</span>
              <span>${state.contextsOpen ? "收起" : "展开"}</span>
            </button>
            ${
              state.contextsOpen
                ? `<div class="ctx-list">${contexts
                    .slice(0, 5)
                    .map(
                      (c) => `<div class="ctx-item">
                        <div class="ctx-meta"><span class="badge neutral">${escapeHtml(sourceKindBadge(c.sourceKind))}</span><span>${escapeHtml(c.episodeTitle || c.showTitle || "")}</span></div>
                        <div>${escapeHtml(c.sentence)}</div>
                        ${c.sentenceZh ? `<div class="muted">${escapeHtml(c.sentenceZh)}</div>` : ""}
                        ${c.thumbnail ? `<img class="ctx-thumb" src="${c.thumbnail}" alt="视频帧" />` : ""}
                      </div>`,
                    )
                    .join("")}</div>`
                : ""
            }`
          : ""
      }
    </div>
    <div class="foot">
      ${
        opts.onAskSelection
          ? `<div class="followup-bar" ${state.followupOpen ? "" : "hidden"}>
              <input type="text" class="followup-input" data-role="quick-followup" aria-label="快速追问" placeholder="${isTerm ? "追问这个词，Enter 打开侧栏…" : "快速追问，Enter 打开侧栏…"}" value="${escapeHtml(state.followupDraft ?? "")}" />
              <button type="button" class="followup-send ${(state.followupDraft ?? "").trim() ? "has-text" : ""}" data-act="followup-send" aria-label="打开侧边栏追问"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg></button>
            </div>`
          : ""
      }
      <div class="foot-row">
        <div class="foot-group">
          ${
            !isTerm && data?.ok && !state.saved
              ? `<div class="hl-bar" role="group" aria-label="高亮颜色">${(
                  [
                    ["amber", "#fbbf24", "琥珀"],
                    ["green", "#4ade80", "青绿"],
                    ["blue", "#60a5fa", "浅蓝"],
                    ["pink", "#f472b6", "粉红"],
                  ] as const
                )
                  .map(
                    ([c, hex, lbl]) =>
                      `<button type="button" class="hl-dot ${(state.hlColor ?? "amber") === c ? "active" : ""}" data-hl-color="${c}" style="background:${hex};" aria-label="${lbl}高亮"></button>`,
                  )
                  .join("")}</div>`
              : ""
          }
          ${opts.onAskSelection ? `<button type="button" class="btn-ghost" data-act="show-followup" aria-expanded="${!!state.followupOpen}">追问</button>` : ""}
        </div>
        <div class="foot-group">
          ${
            state.statusText && !state.savedHighlight
              ? `<span class="muted" style="color:${state.statusTone === "err" ? "#c2410c" : "var(--action)"};font-weight:600;">${escapeHtml(state.statusText)}</span>`
              : ""
          }
          ${
            isTerm
              ? `<button type="button" class="btn-pri${state.saved ? " is-done" : ""}" data-act="save-vocab" ${anySlotLoading || !hasLookupOk || missingWord || state.savingVocab || state.saved ? "disabled" : ""}>${state.savingVocab ? "保存中…" : state.saved ? (vocab ? "✓ 已存例句" : "✓ 已收藏") : vocab ? "存入例句" : "收藏生词"}</button>`
              : state.saved
                ? `<button type="button" class="btn-pri" data-act="continue">继续阅读</button>`
                : `<button type="button" class="btn-pri" data-act="save-quote" ${anySlotLoading || (!isMulti && (!data || data.offline)) || state.savingHighlight ? "disabled" : ""}>${state.savingHighlight ? "保存中…" : mainTranslation ? "高亮保存" : "保存原文"}</button>`
          }
        </div>
      </div>
    </div>
  `;

  return { html, atlas, isTerm, title, mainTranslation, vocab };
}
