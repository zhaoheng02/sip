/**
 * [INPUT]: 网页正文、浏览器选区、键鼠事件和本地偏好。
 * [OUTPUT]: 朗读时忽略锚点变化。选区无法朗读时说明原因。核对右键朗读的页面和选区。转发弹窗明确选择的浏览器朗读。悬浮球可打开网页工具设置。右键临时打开操作条或按选文检索，不改变拖选偏好。固定时轻按 Shift 只更新卡片。选区与 Shift 段落共用笔记卡。轻按 Shift 翻译选文，无选区时按住 300 毫秒才翻译段落，横向滚轮和组合键取消。右键加工不预取译文。Chrome 双击单词独立查词。悬停设置只控制图片按钮。右键译图仍遵守网站开关。换页和网站停用时清除固定卡片。YouTube 视频按单集剪藏。剪藏优先使用站点已核对的摘要、正文范围与首发信息。核对来源后定位指定划线。划词操作条默认关闭，支持开启操作条或即刻译，并响应 Alt+T / Alt+Q / Alt+Enter 选区快捷键与伴读引用。按用户设置和本页临时选择挂载悬浮球。
 * [POS]: 页面入口。注入所有框架：子框架保留划词、双击查词、Shift 和整页翻译；悬浮球、划线同步、剪藏、伴读抽屉与标签状态应答只在顶层。顶层本地切换翻译后经 SIP_RELAY_DISPLAY_MODE 把绝对状态同步给子框架。划词操作条关闭时，新装用户首次拖选外文显示一次用法提示。停用的网站不向伴读窗交付正文。换页优先监听 Navigation API，轮询只作兜底且后台标签暂停。伴读抽屉经懒加载门面在首次打开时加载，Chrome 由后台注入分包。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { buildCleanBilingualHtml, exportToSipEpub, extractReadingContext, openCleanPrintPdf } from "../lib/bilingualExporter";
import {
  BilingualPageController,
  findTranslatableBlockFromTarget,
  isCodeOrFormElement,
} from "../lib/bilingualPage";
import { installClipReceipt, youtubeWatchUrl } from "../lib/clipReceipt";
import { companionSourceKey } from "../lib/companionSessions";
import { LAZY_DRAWER_GLOBAL, LazyCompanionDrawer, type CompanionDrawerCtor } from "../lib/lazyCompanionDrawer";
import { DifficultAnnotator } from "../lib/difficultAnnotator";
import { matchesDomain, normalizeHost, toggleDomainInList } from "../lib/domainRules";
import { FloatingPill } from "../lib/floatingPill";
import { ImageOverlay } from "../lib/imageOverlay";
import { InputTranslator } from "../lib/inputTranslator";
import { KnowledgeSpotlight } from "../lib/knowledgeSpotlight";
import { probePageMedia } from "../lib/mediaProbe";
import { PdfBanner } from "../lib/pdfBanner";
import { classifyPageLanguage } from "../lib/popupModel";
import { detectPdfOrArxivUrl } from "../lib/readability";
import { matchesShortcut, resolveEffectiveShortcuts } from "../lib/shortcuts";
import { attachTripleKeyListener, normalizeTripleKeyMap } from "../lib/tripleKey";
import { SelectionEngineChoice } from "../lib/selectionEngineChoice";
import { SelectionPopover, type PopoverOpenOptions } from "../lib/selectionPopover";
import { hideSelectionHint, isForeignSelection, showSelectionHint } from "../lib/selectionHint";
import { getBrowserRuntime, loadSettings, sendBgMessage } from "../lib/storage";
import {
  normalizeSelectionEngines,
  normalizeSelectionToolbarItems,
  normalizeSelectionTranslateEngine,
  normalizeVocabHighlightStyle,
} from "../lib/types";
import type {
  BilingualDisplayMode,
  DifficultMode,
  EnglishLevel,
  ExtSettings,
  PageContext,
  SelectionAskPayload,
  VocabIndexResponse,
} from "../lib/types";
import { MAX_ANCHORED_QUOTE, readParagraphAnchor, readSelectionAnchor, readTranslatedSelection } from "../lib/selectionAnchor";
import { VocabHighlighter, wordAtPoint } from "../lib/vocabHighlighter";
import { WebHighlighter } from "../lib/webHighlighter";
import { samePage } from "../lib/pageUrl";
import { closeReader, readerActive, readerNotice, readLocal } from "../lib/voicePanel";
import { YouTubeSubtitlesController } from "../lib/youtubeSubtitles";

function samplePageLanguage(): "zh" | "non-zh" {
  const parts: string[] = [];
  if (document.title) parts.push(document.title);
  const nodes = document.querySelectorAll("article p, main p, h1, h2, p");
  for (let i = 0; i < nodes.length && parts.length < 13; i += 1) {
    const t = (nodes[i]?.textContent || "").trim();
    if (t) parts.push(t);
  }
  const sample = parts.join(" ").slice(0, 600) || (document.body?.innerText || "").slice(0, 600);
  return classifyPageLanguage(sample, document.documentElement?.lang);
}

function extractPageHtmlForClip() {
  const video = youtubeWatchUrl(location.href);
  if (video) return {kind:"media" as const, url:location.href, title:document.title};
  const clean = buildCleanBilingualHtml("original");
  const siteName =
    document.querySelector('meta[property="og:site_name"]')?.getAttribute("content") ??
    location.hostname;
  const excerpt = clean.excerpt ??
    document.querySelector('meta[name="description"]')?.getAttribute("content") ??
    document.querySelector('meta[property="og:description"]')?.getAttribute("content") ??
    "";
  return {
    ...clean,
    author: clean.author || undefined,
    siteName: clean.siteName || siteName,
    excerpt,
  };
}

// Chrome 由后台按需注入抽屉分包，Safari 仍随内容脚本打包。
async function loadCompanionDrawer(): Promise<CompanionDrawerCtor> {
  if (import.meta.env.SAFARI) return (await import("../lib/companionDrawer")).CompanionDrawer;
  const scope = globalThis as Record<string, unknown>;
  if (typeof scope[LAZY_DRAWER_GLOBAL] !== "function") {
    const res = await sendBgMessage<{ ok?: boolean; error?: string }>({
      type: "SIP_LOAD_CONTENT_CHUNK",
      chunk: "companion-drawer",
    });
    if (!res?.ok) throw new Error(res?.error || "伴读抽屉加载失败，请刷新网页后重试");
  }
  const Ctor = scope[LAZY_DRAWER_GLOBAL];
  if (typeof Ctor !== "function") throw new Error("伴读抽屉加载失败，请刷新网页后重试");
  return Ctor as CompanionDrawerCtor;
}

export default defineContentScript({
  matches: ["http://*/*", "https://*/*"],
  runAt: "document_idle",
  allFrames: true,
  async main() {
    let settings: ExtSettings = await loadSettings();
    const isTopFrame = window === window.top;
    const host = normalizeHost(location.hostname);
    const isDisabledOnHost = () =>
      !settings.enabled || matchesDomain(host, settings.disabledDomains);
    const isAutoOnHost = () =>
      !isDisabledOnHost() && matchesDomain(host, settings.autoBilingualDomains);

    const requestClip = isTopFrame
      ? installClipReceipt(extractPageHtmlForClip)
      : Object.assign(() => Promise.resolve({ ok: false }), { reset: () => {} });
    const bilingual = new BilingualPageController();
    bilingual.onParagraphNote = (line, rect) => {
      if (isDisabledOnHost()) return;
      const range = document.createRange();
      range.selectNodeContents(line);
      const selection = readTranslatedSelection(range);
      if (selection?.kind !== "paragraph") return;
      void popover.open(selectionOptions(null, selection, rect), "note");
    };
    const highlighter = new VocabHighlighter();
    const webHighlights = new WebHighlighter();
    const imageOverlay = new ImageOverlay();
    const spotlight = new KnowledgeSpotlight();
    const inputTranslator = new InputTranslator();
    const popover = new SelectionPopover(new SelectionEngineChoice(
      () => settings,
      async (engine) => {
        const result = await sendBgMessage<{ ok: boolean; settings?: ExtSettings }>({
          type: "SIP_SAVE_SETTINGS", patch: { selectionTranslateEngine: engine },
        });
        if (!result?.ok || result.settings?.selectionTranslateEngine !== engine) {
          throw new Error("划词默认未保存");
        }
        settings = { ...settings, selectionTranslateEngine: engine };
      },
      async (engines) => {
        const result = await sendBgMessage<{ ok: boolean; settings?: ExtSettings }>({
          type: "SIP_SAVE_SETTINGS", patch: { selectionEngines: engines },
        });
        if (!result?.ok) throw new Error("划词多引擎偏好未保存");
        settings = { ...settings, selectionEngines: result.settings?.selectionEngines ?? engines };
      },
    ));
    const pdfBanner = new PdfBanner();

    attachTripleKeyListener(
      () => normalizeTripleKeyMap(settings.tripleKeyMap),
      () =>
        Boolean(settings.tripleKeyEnabled) &&
        !isDisabledOnHost() &&
        !matchesDomain(host, settings.tripleKeyDisabledDomains ?? []),
      (cmd) => {
        if (cmd === "bilingual") {
          if (!toggleFromSelection()) {
            bilingual.toggle();
            floatingPill.refresh();
            syncDisplayModeToFrames();
          }
        } else if (cmd === "companion") {
          if (drawer.isOpen()) drawer.close();
          else void sendBgMessage({ type: "SIP_OPEN_COMPANION", toggle: true }).catch(() => {});
        } else if (cmd === "clip") {
          void requestClip(location.href);
        } else if (cmd === "vocab") {
          const next = !settings.vocabHighlightEnabled;
          settings = { ...settings, vocabHighlightEnabled: next };
          highlighter.setEnabled(next);
          if (next) void refreshVocab(false);
        }
      },
    );

    const extractPageContext = async (): Promise<PageContext> => {
      const text = extractReadingContext();
      const platform = ytSubs.getPlatform();
      const transcript = platform ? await ytSubs.ensureTranscriptText() : "";
      return {
        url: location.href,
        title: document.title || location.href,
        text,
        isVideo: Boolean(platform),
        videoPlatform: platform,
        transcript: transcript || undefined,
      };
    };

    const locateQuote = (id: string, url: string) =>
      !isDisabledOnHost() && settings.webHighlightsEnabled &&
      companionSourceKey(url) === companionSourceKey(location.href) && webHighlights.jumpToHighlight(id);

    const studySelection = (url: string) => {
      if (isDisabledOnHost() || companionSourceKey(url) !== companionSourceKey(location.href)) return "";
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return "";
      const range = sel.getRangeAt(0);
      const node = range.commonAncestorContainer;
      const el = node instanceof Element ? node : node.parentElement;
      if (!el || isCodeOrFormElement(el) || el.closest(".sip-ext-root,input,textarea,select,[contenteditable]")) return "";
      const text = range.toString().trim();
      return text.length <= 18000 ? text : "";
    };

    const drawer = new LazyCompanionDrawer([extractPageContext, () => {
      void refreshVocab(true);
    }, {
      locate: async (id, url) => locateQuote(id, url),
      selection: async url => studySelection(url),
    }, (id, url) => {
      if (!url || companionSourceKey(url) === companionSourceKey(location.href)) {
        webHighlights.removeLocalItem(id);
        floatingPill.refresh();
      }
    }], loadCompanionDrawer);

    const difficult = new DifficultAnnotator((hit) => {
      if (isDisabledOnHost()) return;
      void popover.open({
        text: hit.word,
        sentence: hit.sentence,
        rect: hit.rect,
        sourceKind: ytSubs.getPlatform() ?? "web",
        sourceUrl: location.href,
        sourceTitle: document.title,
        targetLang: settings.targetLang,
        toolbarItems: normalizeSelectionToolbarItems(settings.selectionToolbarItems),
        onAskSelection: sendAskSelection,
        onSearchSip: (query: string) => {
          spotlight.open(query);
        },
        onVocabChanged: () => {
          difficult.removeLemma(hit.word);
          void refreshVocab(true);
        },
      });
    });

    const ytSubs = new YouTubeSubtitlesController(
      (hit) => {
        if (isDisabledOnHost()) return;
        void popover.open({
          text: hit.word,
          sentence: hit.sentence,
          rect: hit.rect,
          sourceKind: hit.platform,
          sourceUrl: hit.sourceUrl,
          sourceTitle: hit.videoTitle,
          timestampSec: hit.timestampSec,
          thumbnail: hit.thumbnail,
          targetLang: settings.targetLang,
          onAskSelection: sendAskSelection,
          onVocabChanged: () => void refreshVocab(true),
        });
      },
      () => {
        void requestClip();
      },
      () => {
        void sendBgMessage({ type: "SIP_OPEN_COMPANION" }).catch(() => {});
      },
      (payload) => {
        sendAskSelection({
          text: payload.quote,
          translation: payload.translation,
          url: payload.sourceUrl,
        });
      },
    );

    let pillHiddenUntilReload = false;
    // 悬浮球和页面内快捷键只改本地控制器。这里把结果以绝对状态 relay 给同标签的子框架。
    const syncDisplayModeToFrames = () => {
      if (!isTopFrame) return;
      void sendBgMessage({
        type: "SIP_RELAY_DISPLAY_MODE",
        mode: bilingual.isActive() ? bilingual.getDisplayMode() : "off",
      }).catch(() => {});
    };
    const floatingPill = new FloatingPill({
      getState: () => ({
        active: bilingual.isActive(),
        displayMode: bilingual.getDisplayMode(),
        highlights: webHighlights.getItems(),
      }),
      onSetMode: (mode) => {
        if (mode === "off") {
          bilingual.disable();
        } else {
          settings = { ...settings, bilingualDisplayMode: mode };
          bilingual.enable(mode);
          void sendBgMessage({
            type: "SIP_SAVE_SETTINGS",
            patch: { bilingualDisplayMode: mode },
          });
        }
        floatingPill.refresh();
        syncDisplayModeToFrames();
      },
      onOpenCompanion: () => {
        void sendBgMessage({ type: "SIP_OPEN_COMPANION" });
      },
      onOpenSpotlight: () => {
        spotlight.toggle();
      },
      onJumpHighlight: (id) => {
        webHighlights.jumpToHighlight(id);
      },
      onOpenSettings: () => {
        void sendBgMessage({ type: "SIP_OPEN_OPTIONS_LEARNING" }).catch(() => {});
      },
      onClipPage: requestClip,
      onHide: async (scope) => {
        if (scope === "page") {
          pillHiddenUntilReload = true;
          syncFloatingPill();
          return;
        }
        const patch = scope === "all"
          ? { showFloatingPill: false }
          : { hiddenPillDomains: toggleDomainInList(host, settings.hiddenPillDomains) };
        const result = await sendBgMessage<{ ok: boolean }>({ type: "SIP_SAVE_SETTINGS", patch });
        if (!result?.ok) throw new Error("未保存悬浮球设置");
      },
      onTopChange: (pct) => {
        settings = { ...settings, floatingPillTop: pct };
        void sendBgMessage({
          type: "SIP_SAVE_SETTINGS",
          patch: { floatingPillTop: pct },
        });
      },
    });

    function syncFloatingPill(): void {
      const showPill =
        isTopFrame &&
        !isDisabledOnHost() &&
        settings.showFloatingPill &&
        !pillHiddenUntilReload &&
        !matchesDomain(host, settings.hiddenPillDomains) &&
        !ytSubs.isSupportedVideoPage();
      if (showPill) {
        floatingPill.mount(settings.floatingPillTop);
      } else {
        floatingPill.unmount();
      }
    }

    function applySettings(next: ExtSettings): void {
      if (!next.showFloatingPill) pillHiddenUntilReload = false;
      settings = next;
      const active = !isDisabledOnHost();
      bilingual.setOptions({
        style: next.bilingualStyle,
        displayMode: next.bilingualDisplayMode,
        engine: next.translateEngine,
        persona: next.translatePersona,
        glossary: next.glossary,
        targetLang: next.targetLang,
      });
      if (!active && bilingual.isActive()) {
        bilingual.disable();
      }
      highlighter.setStyle(normalizeVocabHighlightStyle(next.vocabHighlightStyle));
      highlighter.setEnabled(isTopFrame && active && next.vocabHighlightEnabled);
      webHighlights.setEnabled(isTopFrame && active && next.webHighlightsEnabled);
      imageOverlay.setHoverEnabled(active && next.showImageTranslateOnHover === true);
      if (!active) {
        closeReader();
        popover.hide();
        imageOverlay.reset();
      }
      difficult.setConfig(isTopFrame && active ? next.englishLevel : "off", next.difficultMode);
      inputTranslator.setOptions({
        enabled: active && next.inputTranslateEnabled,
        engine: next.translateEngine,
      });
      ytSubs.setOptions({
        active,
        enabled: active && next.youtubeDualSubEnabled,
        style: next.youtubeStyle,
        blurZh: next.youtubeBlurZh,
        fontScale: next.youtubeFontScale,
        engine: next.translateEngine,
        smartMergeCaptions: next.smartMergeCaptions,
      });
      syncFloatingPill();
    }

    async function refreshVocab(force = false): Promise<void> {
      if (!isTopFrame || isDisabledOnHost()) return;
      try {
        const res = await sendBgMessage<VocabIndexResponse>({
          type: "SIP_VOCAB_INDEX",
          force,
        });
        if (res?.ok && Array.isArray(res.items)) {
          highlighter.setItems(res.items);
          ytSubs.setVocabMap(highlighter.getLookupMap());
        }
      } catch {
        // Sip may not be running yet; silently stay idle
      }
    }

    applySettings(settings);
    if (!isDisabledOnHost()) {
      if (isTopFrame && settings.vocabHighlightEnabled) {
        void refreshVocab(false);
      }
      if (isTopFrame && settings.webHighlightsEnabled) {
        void webHighlights.syncFromSip(location.href).then(() => floatingPill.refresh());
      }
      if (isAutoOnHost()) {
        bilingual.enable(settings.bilingualDisplayMode);
        floatingPill.refresh();
      }
      if (isTopFrame) pdfBanner.maybeMount();
    }

    // SPA navigation guard: clear stale state & re-sync highlights cleanly
    if (isTopFrame) {
      let lastHref = location.href;
      const handleRouteChange = () => {
        if (location.href === lastHref) return;
        const moved = !samePage(lastHref, location.href);
        lastHref = location.href;
        // 跟随滚动会让带目录的网站改写锚点。页面没变，朗读和译文都保留。
        if (!moved && readerActive()) return;
        requestClip.reset();
        ytSubs.refreshPage();
        closeReader();
        popover.hide();
        hideSelectionHint();
        imageOverlay.reset();
        bilingual.resetForNavigation(isAutoOnHost());
        webHighlights.clear();
        if (!isDisabledOnHost() && settings.webHighlightsEnabled) {
          void webHighlights.syncFromSip(location.href).then(() => floatingPill.refresh());
        }
        syncFloatingPill();
        pdfBanner.maybeMount();
      };
      window.addEventListener("popstate", handleRouteChange);
      window.addEventListener("hashchange", handleRouteChange);
      // 内容脚本收不到页面的 pushState。支持 Navigation API 时立即响应，轮询只作兜底，后台标签暂停。
      const nav = (globalThis as { navigation?: EventTarget }).navigation;
      nav?.addEventListener?.("currententrychange", handleRouteChange);
      const routePollMs = nav ? 2000 : 650;
      window.setInterval(() => {
        if (!document.hidden) handleRouteChange();
      }, routePollMs);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) handleRouteChange();
      });
    }

    // Chrome 双击单词直接查词。拖选仍按操作条设置执行。
    let selTimer: number | null = null;
    const sendAskSelection = (payload: string | SelectionAskPayload) => {
      const normalized = typeof payload === "string"
        ? { text: payload, url: location.href }
        : payload;
      const text = normalized.text.trim();
      if (!text) return;
      void sendBgMessage({
        type: "SIP_ASK_SELECTION",
        text,
        url: normalized.url || location.href,
        ...(normalized.translation?.trim() ? { translation: normalized.translation.trim() } : {}),
        ...(normalized.engineLabel?.trim() ? { engineLabel: normalized.engineLabel.trim() } : {}),
        ...(normalized.question?.trim() ? { question: normalized.question.trim() } : {}),
      }).catch(() => {});
    };

    function buildSelectionOptions(maxLength?: number): PopoverOpenOptions | null {
      if (isDisabledOnHost()) return null;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
      const range = sel.getRangeAt(0);
      const ancestorEl =
        range.commonAncestorContainer instanceof Element
          ? range.commonAncestorContainer
          : range.commonAncestorContainer.parentElement;
      if (ancestorEl && isCodeOrFormElement(ancestorEl)) return null;
      if (ancestorEl?.closest?.(".sip-ext-root")) return null;

      const translatedSelection = readTranslatedSelection(range);
      const anchor = translatedSelection ? null : readSelectionAnchor(range, maxLength);
      if (!translatedSelection && (!anchor || anchor.text.length < 2)) return null;
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return null;
      return { ...selectionOptions(anchor, translatedSelection, rect), readingRange: range.cloneRange(), readingText: sel.toString(), onRead: readSelection };
    }

    function selectionOptions(
      anchor: ReturnType<typeof readSelectionAnchor>,
      translatedSelection: ReturnType<typeof readTranslatedSelection>,
      rect: DOMRect,
    ): PopoverOpenOptions {
      const text = translatedSelection?.selected ?? anchor?.text ?? "";
      return {
        text,
        sentence: anchor?.sentence,
        prefix: anchor?.prefix,
        suffix: anchor?.suffix,
        translatedSelection: translatedSelection ?? undefined,
        rect,
        sourceKind: (ytSubs.getPlatform() ?? "web") as "web" | "youtube" | "bilibili" | "netflix",
        sourceUrl: location.href,
        sourceTitle: document.title,
        targetLang: settings.targetLang,
        toolbarItems: normalizeSelectionToolbarItems(settings.selectionToolbarItems),
        onAskSelection: sendAskSelection,
        onSearchSip: (query: string) => {
          spotlight.open(query);
        },
        onVocabChanged: () => {
          void refreshVocab(true);
          if (settings.englishLevel !== "off") {
            difficult.removeLemma(text);
          }
        },
        onHighlightAdded: (hl: import("../lib/types").WebHighlightItem) => {
          webHighlights.addLocalItem(hl);
          floatingPill.refresh();
          const captured = {
            id: hl.id,
            quoteOrig: hl.quoteOrig,
            quoteZh: hl.quoteZh,
            note: hl.note,
            color: hl.color,
            sourceUrl: hl.sourceUrl || location.href,
            sourceTitle: hl.sourceTitle || document.title,
          };
          drawer.captureHighlight(captured);
          void sendBgMessage({
            type: "SIP_COMPANION_CAPTURE_HIGHLIGHT",
            url: location.href,
            highlight: captured,
          }).catch(() => {});
        },
        onHighlightRemoved: (id: string) => {
          webHighlights.removeLocalItem(id);
          drawer.removeHighlight(id);
          floatingPill.refresh();
        },
        onJumpToHighlight: (id: string) => {
          webHighlights.jumpToHighlight(id);
        },
      };
    }

    function readSelection(expected: string): boolean {
      const selection = window.getSelection();
      if (isDisabledOnHost() || !expected.trim() || !selection?.rangeCount || selection.isCollapsed) return false;
      const node = selection.getRangeAt(0).commonAncestorContainer;
      const el = node instanceof Element ? node : node.parentElement;
      if (!el || el.closest(".sip-ext-root,input,textarea,select,[contenteditable]")) return false;
      if (selection.toString().replace(/\s/g, "") !== expected.replace(/\s/g, "")) return false;
      cancelSelectionTimer();
      if (!popover.pinnedForReading) popover.hide();
      readLocal("selection");
      return true;
    }

    function openFromSelection(maxLength?: number): boolean {
      const opts = buildSelectionOptions(maxLength);
      if (!opts) return false;
      void popover.open(opts);
      return true;
    }

    function toggleFromSelection(): boolean {
      const selText = window.getSelection()?.toString().trim() ?? "";
      if (popover.isOpen() && (!selText || selText === popover.currentText())) {
        popover.hide();
        return true;
      }
      return openFromSelection();
    }

    function openSelectionToolbar(): boolean {
      const opts = buildSelectionOptions(MAX_ANCHORED_QUOTE);
      if (!opts) return false;
      popover.showTriggerPill(opts);
      return true;
    }

    let selectionHintTimer: number | null = null;

    function markSelectionHintSeen(): void {
      if (selectionHintTimer !== null) window.clearTimeout(selectionHintTimer);
      selectionHintTimer = null;
      if (settings.selectionHintSeen) return;
      settings = { ...settings, selectionHintSeen: true };
      void sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { selectionHintSeen: true } }).catch(() => {});
    }

    // 划词操作条默认关闭，新用户拖选外文后看不到任何入口。只提示一次 Shift 与双击的用法。
    function scheduleSelectionHint(): void {
      if (selectionHintTimer !== null) window.clearTimeout(selectionHintTimer);
      selectionHintTimer = window.setTimeout(() => {
        selectionHintTimer = null;
        if (settings.selectionHintSeen || settings.selectionActionMode !== "off" || isDisabledOnHost() || popover.isOpen()) return;
        if (!settings.shiftHoverParagraph && !settings.doubleClickWordTranslate) return;
        const sel = window.getSelection();
        if (!sel?.rangeCount || sel.isCollapsed || !isForeignSelection(sel.toString(), settings.targetLang)) return;
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        if (!rect.width && !rect.height) return;
        markSelectionHintSeen();
        showSelectionHint({
          rect,
          shift: settings.shiftHoverParagraph,
          doubleClick: settings.doubleClickWordTranslate,
          onEnableToolbar: () => {
            settings = { ...settings, selectionActionMode: "toolbar" };
            void sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { selectionActionMode: "toolbar" } }).catch(() => {});
            openSelectionToolbar();
          },
        });
      }, 700);
    }

    function triggerSelectionByMode(): void {
      if (settings.selectionActionMode === "toolbar") {
        openSelectionToolbar();
      } else if (settings.selectionActionMode === "instant") {
        openFromSelection();
      }
    }

    // 显式快捷键操作当前页与已有选区（全部支持可逆切换）：
    // - 支持用户在设置页自定义并即时生效（默认 ⌥⇧T / ⌥⇧Q / ⌥⇧B / ⌥⇧S / ⌥Enter / ⌘⇧K）
    // - 保留 Alt+T / Alt+Q 单修饰选区快捷键兼容
    window.addEventListener("keydown", (ev) => {
      if (ev.isComposing || ev.repeat || ev.defaultPrevented) return;
      const target = ev.composedPath()[0];
      const inEditable = target instanceof HTMLElement &&
        (target.isContentEditable || Boolean(target.closest("input, textarea, select, [role='textbox']")));
      if (inEditable) return;
      const inSipUi = target instanceof HTMLElement && Boolean(target.closest(".sip-ext-root"));
      const eff = resolveEffectiveShortcuts(settings.customShortcuts);
      let handled = false;
      if (!isDisabledOnHost() && matchesShortcut(ev, eff["open-companion"])) {
        if (drawer.isOpen()) {
          drawer.close();
        } else {
          void sendBgMessage({ type: "SIP_OPEN_COMPANION", toggle: true }).catch(() => {});
        }
        handled = true;
      } else if (!isDisabledOnHost() && matchesShortcut(ev, eff["toggle-bilingual"])) {
        if (!toggleFromSelection() && !inSipUi) {
          bilingual.toggle();
          floatingPill.refresh();
          syncDisplayModeToFrames();
        }
        handled = true;
      } else if (matchesShortcut(ev, eff["selection-translate"])) {
        if (!toggleFromSelection()) return;
        handled = true;
      } else if (inSipUi) {
        return;
      } else if (target instanceof HTMLElement && target.closest("a[href], button")) {
        return;
      } else if (!isDisabledOnHost() && matchesShortcut(ev, eff["clip-page"])) {
        void requestClip(location.href);
        handled = true;
      } else if (!isDisabledOnHost() && matchesShortcut(ev, eff["ask-selection"])) {
        const selectedText = studySelection(location.href);
        if (!selectedText) {
          if (drawer.isOpen()) {
            drawer.close();
            handled = true;
          } else {
            return;
          }
        } else {
          popover.hide();
          void sendBgMessage({
            type: "SIP_ASK_SELECTION",
            text: selectedText,
            url: location.href,
          }).catch(() => {});
          handled = true;
        }
      } else if (ev.altKey && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
        if (ev.code === "KeyT") {
          if (!toggleFromSelection()) return;
          handled = true;
        } else if (ev.code === "KeyQ") {
          if (isDisabledOnHost()) return;
          const selectedText = studySelection(location.href);
          if (!selectedText) return;
          popover.hide();
          void sendBgMessage({
            type: "SIP_ASK_SELECTION",
            text: selectedText,
            url: location.href,
          }).catch(() => {});
          handled = true;
        }
      }
      if (!handled) return;
      if (selTimer !== null) {
        window.clearTimeout(selTimer);
        selTimer = null;
      }
      ev.preventDefault();
      ev.stopPropagation();
    }, true);

    function cancelSelectionTimer(): void {
      if (selTimer !== null) window.clearTimeout(selTimer);
      selTimer = null;
    }

    const selectionExcluded = ".sip-ext-root, .sip-ext-gloss, input, textarea, select, pre, code, [contenteditable]:not([contenteditable=false])";

    // 第二次按下时先取消第一次松键的计时，长按选词也只触发一次。
    document.addEventListener("mousedown", cancelSelectionTimer, true);
    document.addEventListener("dblclick", (ev) => {
      cancelSelectionTimer();
      const target = ev.target;
      if (isDisabledOnHost() || ev.button !== 0 || !(target instanceof Element) || target.closest(selectionExcluded)) return;
      // Safari 和双语译文沿用原有的选区操作。
      if (import.meta.env?.SAFARI || target.closest(".sip-ext-tr")) {
        triggerSelectionByMode();
        return;
      }
      if (!settings.doubleClickWordTranslate || !ev.isTrusted || ev.defaultPrevented ||
          target.closest("a, button, [role='link'], [role='button'], [role='textbox'], [translate='no']")) return;
      const selection = window.getSelection();
      if (!selection?.rangeCount || !selection.getRangeAt(0).intersectsNode(target)) return;
      const opts = buildSelectionOptions();
      if (!opts || opts.translatedSelection || !/^\p{L}[\p{L}\p{M}]*(?:['’-][\p{L}\p{M}]+)*$/u.test(opts.text)) return;
      void popover.open(opts);
    });

    document.addEventListener("mouseup", (ev) => {
      if (ev.button !== 0) return;
      cancelSelectionTimer();
      // 第二次松键交给 dblclick，避免重复查词或绕过关闭设置。
      if (ev.detail === 2 || isDisabledOnHost()) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.(selectionExcluded)) return;
      if (settings.selectionActionMode === "off") {
        if (!settings.selectionHintSeen) scheduleSelectionHint();
        return;
      }
      const isInteractive = Boolean(target?.closest?.("a, button, [role='link'], [role='button']"));
      selTimer = window.setTimeout(() => {
        selTimer = null;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) return;
        if (isInteractive && sel.toString().trim().length < 2) return;
        triggerSelectionByMode();
      }, 90);
    });

    // 轻按 Shift 翻译选文或为固定卡片换段。没有选区时按住 Shift 才翻译鼠标所在段落，
    // 避免切换输入法的轻按误触。Option/Alt 悬停查词。
    const SHIFT_HOLD_MS = 300;
    let hoverWordTimer: number | null = null;
    let lastHoverWord = "";
    let lastPointer: { x: number; y: number } | null = null;
    let shiftHoverTimer: number | null = null;
    let shiftPressTimer: number | null = null;
    let shiftForReading = false;
    let shiftHeld = false;
    let shiftTapFollows = false;
    let shiftSelection: {range: Range; at: number; url: string} | null = null;
    let lastShiftBlock: HTMLElement | null = null;
    const translatingShiftBlocks = new WeakSet<HTMLElement>();

    function cancelShiftTimers(): void {
      if (shiftHoverTimer !== null) window.clearTimeout(shiftHoverTimer);
      if (shiftPressTimer !== null) window.clearTimeout(shiftPressTimer);
      shiftHoverTimer = null;
      shiftPressTimer = null;
      shiftHeld = false;
    }

    function translateHoveredParagraph(): void {
      if (!lastPointer || !document.hasFocus() || isDisabledOnHost() || !settings.shiftHoverParagraph) return;
      const focused = document.activeElement;
      const fixed = popover.pinnedForReading;
      if (focused && focused !== document.body && focused !== document.documentElement &&
          !(fixed && focused.id === "sip-ext-popover-host")) return;
      if (!fixed && window.getSelection()?.isCollapsed === false) return;
      const target = document.elementFromPoint(lastPointer.x, lastPointer.y);
      if (!target || target.closest(".sip-ext-root")) return;
      const block = findTranslatableBlockFromTarget(target, settings.targetLang)
        ?? (popover.pinnedNote && !target.closest(selectionExcluded)
          ? target.closest<HTMLElement>("p,li,blockquote,dd,figcaption") : null);
      if (!block || block === lastShiftBlock || translatingShiftBlocks.has(block)) return;
      lastShiftBlock = block;
      if (fixed) {
        if (isCodeOrFormElement(block)) return;
        const anchor = readParagraphAnchor(block);
        if (anchor) popover.followShift(selectionOptions(anchor, null, block.getBoundingClientRect()));
        return;
      }
      translatingShiftBlocks.add(block);
      void bilingual.translateSingleElement(block).finally(() => translatingShiftBlocks.delete(block));
    }

    document.addEventListener("mousemove", (ev) => {
      lastPointer = { x: ev.clientX, y: ev.clientY };
      if (isDisabledOnHost()) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.(".sip-ext-root")) return;

      if (shiftForReading && ev.shiftKey && !ev.buttons) {
        // 未到按住时长前只记录鼠标位置，计时结束时按最新位置翻译。
        if (!shiftHeld) return;
        if (shiftHoverTimer !== null) window.clearTimeout(shiftHoverTimer);
        shiftHoverTimer = window.setTimeout(() => {
          shiftHoverTimer = null;
          translateHoveredParagraph();
        }, 240);
        return;
      }

      if (settings.hoverModifier === "off") return;
      if (settings.hoverModifier === "alt" && !ev.altKey) return;
      if (hoverWordTimer !== null) window.clearTimeout(hoverWordTimer);
      hoverWordTimer = window.setTimeout(() => {
        hoverWordTimer = null;
        const hit = wordAtPoint(ev.clientX, ev.clientY);
        if (!hit) { lastHoverWord = ""; return; }
        const hoverKey = JSON.stringify([hit.word, hit.prefix, hit.suffix, hit.rect.left, hit.rect.top]);
        if (lastHoverWord === hoverKey) return;
        lastHoverWord = hoverKey;
        void popover.open({
          prefix: hit.prefix,
          suffix: hit.suffix,
          onAskSelection: sendAskSelection,
          onHighlightAdded: (hl) => {
            webHighlights.addLocalItem(hl);
            floatingPill.refresh();
            const captured = {
              id: hl.id,
              quoteOrig: hl.quoteOrig,
              quoteZh: hl.quoteZh,
              note: hl.note,
              color: hl.color,
              sourceUrl: hl.sourceUrl || location.href,
              sourceTitle: hl.sourceTitle || document.title,
            };
            drawer.captureHighlight(captured);
            void sendBgMessage({
              type: "SIP_COMPANION_CAPTURE_HIGHLIGHT",
              url: location.href,
              highlight: captured,
            }).catch(() => {});
          },
          onJumpToHighlight: (id) => { webHighlights.jumpToHighlight(id); },
          text: hit.word,
          sentence: hit.sentence,
          rect: hit.rect,
          sourceKind: ytSubs.getPlatform() ?? "web",
          sourceUrl: location.href,
          sourceTitle: document.title,
          targetLang: settings.targetLang,
          onVocabChanged: () => void refreshVocab(true),
        });
      }, 220);
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key !== "Shift") {
        shiftSelection = null;
        shiftForReading = false;
        cancelShiftTimers();
        return;
      }
      if (ev.repeat || ev.defaultPrevented || ev.altKey || ev.ctrlKey || ev.metaKey || ev.isComposing) return;
      if (!settings.shiftHoverParagraph || isDisabledOnHost()) return;
      const sel = window.getSelection();
      if (sel?.rangeCount && !sel.isCollapsed && !(popover.pinnedForReading && popover.showingSelection(buildSelectionOptions(MAX_ANCHORED_QUOTE)))) {
        const active = document.activeElement;
        if (active?.closest(".sip-ext-root,input,textarea,select,[contenteditable],[role=textbox]") &&
            !(popover.pinnedForReading && active.id === "sip-ext-popover-host")) return;
        hideSelectionHint();
        markSelectionHintSeen();
        shiftSelection = { range: sel.getRangeAt(0).cloneRange(), at: performance.now(), url: location.href };
        return;
      }
      shiftForReading = true;
      // 固定卡片沿用轻按换段。普通段落需要按住，组合键的下一个按键会取消计时。
      const tapToFollow = popover.pinnedForReading;
      shiftPressTimer = window.setTimeout(() => {
        shiftPressTimer = null;
        shiftHeld = true;
        translateHoveredParagraph();
      }, tapToFollow ? 75 : SHIFT_HOLD_MS);
      shiftTapFollows = tapToFollow;
    });

    document.addEventListener("keyup", (ev) => {
      if (ev.key !== "Shift") return;
      const snapshot = shiftSelection;
      shiftSelection = null;
      if (snapshot && !ev.defaultPrevented && !ev.isComposing && !ev.ctrlKey && !ev.altKey && !ev.metaKey &&
          settings.shiftHoverParagraph && snapshot.url === location.href && performance.now() - snapshot.at < 500) {
        const sel = window.getSelection();
        const current = sel?.rangeCount ? sel.getRangeAt(0) : null;
        if (current && !current.collapsed && current.compareBoundaryPoints(Range.START_TO_START, snapshot.range) === 0 &&
            current.compareBoundaryPoints(Range.END_TO_END, snapshot.range) === 0) {
          cancelSelectionTimer();
          if (popover.pinnedForReading) {
            const opts = buildSelectionOptions(MAX_ANCHORED_QUOTE);
            if (opts) popover.followShift(opts);
          } else openFromSelection(MAX_ANCHORED_QUOTE);
        }
      }
      if (shiftPressTimer !== null && shiftTapFollows) translateHoveredParagraph();
      shiftTapFollows = false;
      shiftForReading = false;
      cancelShiftTimers();
      lastShiftBlock = null;
    });

    document.addEventListener("pointerdown", () => {
      shiftSelection = null;
      shiftForReading = false;
      cancelShiftTimers();
    }, true);
    const resetReadingPointer = () => {
      shiftSelection = null;
      lastPointer = null;
      shiftForReading = false;
      cancelShiftTimers();
      lastShiftBlock = null;
    };
    document.documentElement.addEventListener("mouseleave", resetReadingPointer);
    // Shift + 滚轮是横向滚动，按住期间滚动不算翻译手势。
    document.addEventListener("wheel", () => {
      if (shiftPressTimer !== null && !shiftTapFollows) {
        shiftForReading = false;
        cancelShiftTimers();
      }
    }, { capture: true, passive: true });
    window.addEventListener("blur", resetReadingPointer);

    // Global Sip Knowledge Spotlight (default Cmd/Ctrl+Shift+K, customizable in Options)
    document.addEventListener("keydown", (ev) => {
      if (ev.isComposing || ev.repeat) return;
      const eff = resolveEffectiveShortcuts(settings.customShortcuts);
      if (isTopFrame && matchesShortcut(ev, eff["open-spotlight"])) {
        ev.preventDefault();
        spotlight.toggle();
      }
    });

    // Click on persistent web highlight, CSS.highlights vocab word, or difficult word
    document.addEventListener("click", (ev) => {
      if (isDisabledOnHost()) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.(".sip-ext-root, .sip-ext-gloss, a, button, input, textarea, select")) {
        return;
      }
      if ((window.getSelection()?.toString().trim() ?? "").length > 0) return;

      if (settings.webHighlightsEnabled && webHighlights.handleClick(ev.clientX, ev.clientY)) {
        return;
      }

      if (settings.vocabHighlightEnabled) {
        const vocabHit = highlighter.findVocabAtPoint(ev.clientX, ev.clientY);
        if (vocabHit) {
          void popover.open({
            text: vocabHit.surface,
            sentence: vocabHit.sentence,
            rect: vocabHit.rect,
            sourceKind: ytSubs.getPlatform() ?? "web",
            sourceUrl: location.href,
            sourceTitle: document.title,
            targetLang: settings.targetLang,
            onAskSelection: sendAskSelection,
            onVocabChanged: () => void refreshVocab(true),
          });
          return;
        }
      }
      if (settings.englishLevel !== "off" && settings.difficultMode === "highlight") {
        const diffHit = difficult.findDifficultAtPoint(ev.clientX, ev.clientY);
        if (diffHit) {
          void popover.open({
            text: diffHit.surface,
            sentence: diffHit.sentence,
            rect: diffHit.rect,
            sourceKind: ytSubs.getPlatform() ?? "web",
            sourceUrl: location.href,
            sourceTitle: document.title,
            targetLang: settings.targetLang,
            onAskSelection: sendAskSelection,
            onVocabChanged: () => {
              difficult.removeLemma(diffHit.item.lemma);
              void refreshVocab(true);
            },
          });
        }
      }
    });

    // Safari Promise API + Chrome callback API safe listener
    const api = getBrowserRuntime();
    const usesPromiseApi =
      typeof (globalThis as { browser?: { runtime?: unknown } }).browser?.runtime !== "undefined";
    const reply = (sendResponse: (r: unknown) => void, payload: unknown) => {
      if (usesPromiseApi) return Promise.resolve(payload);
      sendResponse(payload);
      return undefined;
    };
    const replyLater = (sendResponse: (r: unknown) => void, promise: Promise<unknown>) => {
      const settled = promise.catch((err) => ({
        ok: false,
        open: false,
        error: err instanceof Error ? err.message : String(err),
      }));
      if (usesPromiseApi) return settled;
      void settled.then((res) => sendResponse(res));
      return true;
    };

    // 这些消息由顶层框架统一应答。子框架收到时保持沉默，避免抢占响应或重复执行。
    const TOP_FRAME_MESSAGES = new Set([
      "LOCAL_VOICE", "GET_TAB_STATE", "TOGGLE_VOCAB_HIGHLIGHTS", "REFRESH_VOCAB_HIGHLIGHTS",
      "SET_DIFFICULT_CONFIG", "TOGGLE_COMPANION_DRAWER", "READ_SELECTION_FOR_ASK",
      "OPEN_COMPANION_ASK_SELECTION", "TOGGLE_SPOTLIGHT", "OPEN_PRINT_PDF", "EXPORT_EPUB",
      "READ_STUDY_SELECTION", "LOCATE_STUDY_QUOTE", "REMOVE_PAGE_HIGHLIGHT", "EXPORT_HIGHLIGHTS_MD",
      "EXTRACT_PAGE_CONTEXT", "EXTRACT_PAGE_FOR_CLIP", "PROBE_PAGE_MEDIA", "SIP_VOCAB_UPDATED",
      "OPEN_SELECTION_LOOKUP", "TRANSLATE_IMAGE",
    ]);
    api?.runtime?.onMessage.addListener((rawMsg, _sender, sendResponse) => {
      const msg = (rawMsg ?? {}) as Record<string, unknown>;
      if (!isTopFrame && TOP_FRAME_MESSAGES.has(String(msg.type ?? ""))) return undefined;
      switch (msg.type) {
        case "READ_SELECTION": {
          const ok = samePage(String(msg.url), location.href) && readSelection(String(msg.text ?? ""));
          if (!ok && !isDisabledOnHost()) readerNotice("无法朗读这处选区。请重新选择网页正文，输入框和编辑器内的文字暂不支持。");
          return reply(sendResponse, { ok });
        }
        case "LOCAL_VOICE": {
          const ok=!isDisabledOnHost() && samePage(String(msg.url), location.href);
          if (ok) {
            if (msg.action==="media") ytSubs.transcribe();
            else readLocal(String(msg.action), msg.browserVoice === true);
          }
          return reply(sendResponse,{ok});
        }
        case "GET_TAB_STATE":
          return reply(sendResponse, {
            ok: true,
            host,
            bilingualActive: bilingual.isActive(),
            displayMode: bilingual.getDisplayMode(),
            vocabHighlightEnabled: settings.vocabHighlightEnabled,
            vocabHitCount: ytSubs.getPlatform() ? ytSubs.getVocabHitCount() : highlighter.getLastHitCount(),
            difficultHitCount: difficult.getLastHitCount(),
            isYouTube: ytSubs.isYouTubeWatch(),
            videoPlatform: ytSubs.getPlatform(),
            pdfInfo: detectPdfOrArxivUrl(location.href, document.contentType),
            isAutoDomain: matchesDomain(host, settings.autoBilingualDomains),
            isDisabledDomain: matchesDomain(host, settings.disabledDomains),
            pageLang: samplePageLanguage(),
            highlightCount: webHighlights.getItems().length,
          });
        case "TOGGLE_BILINGUAL": {
          if (msg.fromMenu && isDisabledOnHost()) return reply(sendResponse, { ok: false });
          if (msg.preferSelection === true && !isDisabledOnHost() && toggleFromSelection()) {
            return reply(sendResponse, { ok: true, active: bilingual.isActive(), selectionOpened: true });
          }
          const active = bilingual.toggle();
          floatingPill.refresh();
          return reply(sendResponse, { ok: true, active });
        }
        case "SET_DISPLAY_MODE": {
          const mode = msg.mode as BilingualDisplayMode | "off";
          if (mode === "off") {
            bilingual.disable();
            floatingPill.refresh();
            return reply(sendResponse, { ok: true, active: false, mode: "off" });
          }
          settings = { ...settings, bilingualDisplayMode: mode };
          bilingual.setOptions({ displayMode: mode });
          if (!bilingual.isActive()) bilingual.enable(mode);
          floatingPill.refresh();
          return reply(sendResponse, { ok: true, active: bilingual.isActive(), mode });
        }
        case "SET_BILINGUAL_STYLE": {
          const style = msg.style as ExtSettings["bilingualStyle"];
          bilingual.setOptions({ style });
          return reply(sendResponse, { ok: true });
        }
        case "TOGGLE_VOCAB_HIGHLIGHTS": {
          const nextEnabled = !settings.vocabHighlightEnabled;
          settings = { ...settings, vocabHighlightEnabled: nextEnabled };
          highlighter.setEnabled(!isDisabledOnHost() && nextEnabled);
          if (!isDisabledOnHost() && nextEnabled) void refreshVocab(false);
          return reply(sendResponse, {
            ok: true,
            enabled: nextEnabled,
            count: highlighter.getLastHitCount(),
          });
        }
        case "REFRESH_VOCAB_HIGHLIGHTS": {
          const promise = refreshVocab(true).then(() => ({
            ok: true,
            count: highlighter.getLastHitCount(),
          }));
          if (usesPromiseApi) return promise;
          void promise.then((res) => sendResponse(res));
          return true;
        }
        case "SET_DIFFICULT_CONFIG": {
          const level = msg.level as EnglishLevel;
          const mode = msg.mode as DifficultMode;
          settings = { ...settings, englishLevel: level, difficultMode: mode };
          difficult.setConfig(isDisabledOnHost() ? "off" : level, mode);
          const promise = difficult.refresh().then((count) => ({ ok: true, count }));
          if (usesPromiseApi) return promise;
          void promise.then((res) => sendResponse(res));
          return true;
        }
        case "OPEN_SELECTION_TOOLBAR":
        case "SEARCH_SELECTION_SIP":
        case "OPEN_SELECTION_NOTE":
        case "OPEN_SELECTION_PROCESS": {
          cancelSelectionTimer();
          const opts = buildSelectionOptions(MAX_ANCHORED_QUOTE);
          const selected = String(msg.text ?? "");
          const note = msg.type === "OPEN_SELECTION_NOTE";
          if (!opts || selected.replace(/\s/g, "") !== opts.text.replace(/\s/g, "")) {
            return reply(sendResponse, { ok: false });
          }
          if (msg.type === "OPEN_SELECTION_TOOLBAR") {
            popover.showTriggerPill(opts);
          } else if (msg.type === "SEARCH_SELECTION_SIP") {
            spotlight.open(opts.text);
          } else {
            if (opts.translatedSelection && (!note || opts.translatedSelection.kind !== "paragraph")) {
              return reply(sendResponse, { ok: false });
            }
            void popover.open(opts, note ? "note" : true);
          }
          return reply(sendResponse, {ok:true});
        }
        case "OPEN_SELECTION_LOOKUP": {
          const sel = window.getSelection();
          const text = String(msg.text ?? sel?.toString() ?? "").trim();
          if (sel && !sel.isCollapsed && sel.rangeCount && sel.toString().trim() === text) {
            if (selTimer !== null) window.clearTimeout(selTimer);
            openFromSelection();
          } else if (text) {
            const rect =
              sel && sel.rangeCount > 0
                ? sel.getRangeAt(0).getBoundingClientRect()
                : new DOMRect(window.innerWidth / 2 - 100, 120, 200, 24);
            void popover.open({
              text,
              sentence: text,
              rect,
              sourceKind: ytSubs.getPlatform() ?? "web",
              sourceUrl: location.href,
              sourceTitle: document.title,
              targetLang: settings.targetLang,
              onAskSelection: sendAskSelection,
              onVocabChanged: () => void refreshVocab(true),
            });
          }
          return reply(sendResponse, { ok: true });
        }
        case "TOGGLE_COMPANION_DRAWER": {
          if (isDisabledOnHost()) return reply(sendResponse, { ok: false, open: false });
          if (msg.tab === "ai" || msg.tab === "notes" || msg.tab === "vocab") {
            return replyLater(sendResponse, drawer.openTab(msg.tab).then(() => ({ ok: true, open: true })));
          }
          if (!isDisabledOnHost()) {
            const selText = studySelection(location.href);
            if (selText) {
              popover.hide();
              return replyLater(sendResponse, drawer.openWithQuote(selText, location.href)
                .then(() => ({ ok: true, open: true, quoted: true })));
            }
          }
          return replyLater(sendResponse, drawer.toggle().then((open) => ({ ok: true, open })));
        }
        case "READ_SELECTION_FOR_ASK": {
          if (isDisabledOnHost()) return reply(sendResponse, { ok: true, text: "", url: location.href });
          const text = studySelection(location.href);
          if (text) popover.hide();
          return reply(sendResponse, { ok: true, text, url: location.href });
        }
        case "OPEN_COMPANION_ASK_SELECTION": {
          if (isDisabledOnHost()) return reply(sendResponse, { ok: false, open: false });
          const text = String(msg.text ?? "").trim() || studySelection(location.href);
          const handoff = {
            ...(typeof msg.translation === "string" && msg.translation.trim() ? { translation: msg.translation.trim() } : {}),
            ...(typeof msg.engineLabel === "string" && msg.engineLabel.trim() ? { engineLabel: msg.engineLabel.trim() } : {}),
            ...(typeof msg.question === "string" && msg.question.trim() ? { question: msg.question.trim() } : {}),
          };
          popover.hide();
          return replyLater(sendResponse, drawer.openWithQuote(text, location.href, Object.keys(handoff).length ? handoff : undefined)
            .then(() => ({ ok: true, open: true, quoted: Boolean(text) })));
        }
        case "TOGGLE_SPOTLIGHT": {
          if (msg.fromMenu && isDisabledOnHost()) return reply(sendResponse, { ok: false });
          spotlight.toggle();
          return reply(sendResponse, { ok: true });
        }
        case "TRANSLATE_IMAGE": {
          if (isDisabledOnHost()) return reply(sendResponse, { ok: false });
          const imageUrl = String(msg.imageUrl ?? "");
          if (imageUrl) void imageOverlay.translateImageUrl(imageUrl);
          return reply(sendResponse, { ok: true });
        }
        case "OPEN_PRINT_PDF": {
          openCleanPrintPdf();
          return reply(sendResponse, { ok: true });
        }
        case "EXPORT_EPUB": {
          const promise = exportToSipEpub();
          if (usesPromiseApi) return promise;
          void promise.then((res) => sendResponse(res));
          return true;
        }
        case "READ_STUDY_SELECTION":
          return reply(sendResponse, {text: typeof msg.url === "string" ? studySelection(msg.url) : ""});
        case "LOCATE_STUDY_QUOTE":
          return reply(sendResponse, {ok: typeof msg.id === "string" && msg.id.length <= 256 &&
            typeof msg.url === "string" && locateQuote(msg.id, msg.url)});
        case "REMOVE_PAGE_HIGHLIGHT":
          if (typeof msg.id === "string" && msg.id &&
              (!msg.url || typeof msg.url === "string" && companionSourceKey(msg.url) === companionSourceKey(location.href))) {
            webHighlights.removeLocalItem(msg.id);
            floatingPill.refresh();
          }
          return reply(sendResponse, { ok: true });
        case "EXPORT_HIGHLIGHTS_MD":
          return reply(sendResponse, { ok: true, markdown: webHighlights.exportPageHighlightsMarkdown() });
        case "EXTRACT_PAGE_CONTEXT": {
          if (isDisabledOnHost()) return reply(sendResponse, null);
          const promise = extractPageContext();
          if (usesPromiseApi) return promise;
          void promise.then((res) => sendResponse(res));
          return true;
        }
        case "EXTRACT_PAGE_FOR_CLIP":
          return reply(sendResponse, extractPageHtmlForClip());
        case "PROBE_PAGE_MEDIA":
          return reply(sendResponse, { ok: true, media: probePageMedia(document, location.href) });
        case "SIP_VOCAB_UPDATED":
          void refreshVocab(true);
          return undefined;
        case "SIP_SETTINGS_UPDATED":
          if (msg.settings) {
            applySettings(msg.settings as ExtSettings);
          } else if ("selectionHintSeen" in msg) {
            settings = { ...settings, selectionHintSeen: msg.selectionHintSeen === true };
          } else if ("selectionTranslateEngine" in msg || "selectionEngines" in msg) {
            settings = {
              ...settings,
              ...("selectionTranslateEngine" in msg
                ? { selectionTranslateEngine: normalizeSelectionTranslateEngine(msg.selectionTranslateEngine) }
                : {}),
              ...("selectionEngines" in msg
                ? { selectionEngines: normalizeSelectionEngines(msg.selectionEngines) }
                : {}),
            };
            popover.refreshEnginePreference();
          }
          return undefined;
        default:
          return undefined;
      }
    });
  },
});
