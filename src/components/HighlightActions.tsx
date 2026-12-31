/**
 * [INPUT]: recommendFromHighlight 只接收当前编号。HighlightsView 提供当前摘录、无颜色标记的批注与出处跳转。pluginStore 提供已启用的单条划线导出插件、自定义名称与图标。
 * [OUTPUT]: HighlightActions 区分整篇笔记和划线，支持单条导出到任意已启用导出插件（单插件直发，多插件弹出带图标菜单，含加载/完成态反馈）。次要操作在窄卡片里收成图标。
 * [POS]: 知识本的单条操作栏。列表负责筛选，卡片按最新编号和批注执行每次点击。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, Clipboard, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { deleteHighlightById, notify, openPosterForQuote } from "../store/appStore";
import { enabledExportersFor, pluginDisplayName, pluginIcon } from "../store/pluginStore";
import type { HighlightItem } from "../types";
import { t } from "../utils/i18n";
import { HighlightDeleteAction } from "./HighlightManageControls";
import { recommendFromHighlight } from "../store/assistant";
import { BookOpen, Copy, ExternalLink, ImageIcon, Send, Trash2 } from "./Icons";
import { PluginPortrait } from "./PluginArtwork";
import { Popup, popupAnchor } from "./Popup";
import { SipButton } from "./SipButton";

export function HighlightActions(props: {
  item: () => HighlightItem;
  note: () => string;
  isDocument: () => boolean;
  onOpen: (item: HighlightItem) => Promise<void>;
}) {
  const h = props.item;
  const compact = signal(false);
  const exporters = () => enabledExportersFor("highlight");
  const exportOpen = signal(false);
  const exportAnchor = popupAnchor();
  const exporting = signal(false);
  const exported = signal(false);
  let doneTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  cleanup(() => {
    disposed = true;
    if (doneTimer) {
      clearTimeout(doneTimer);
      doneTimer = null;
    }
  });

  const article = () => h().sourceKind === "article" || h().sourceKind === "obsidian";
  const canOpen = () => Boolean(h().sourceUrl || (h().sourceId && (article() || h().sourceKind === "media")));
  const sourceLabel = () => {
    if (h().sourceKind === "media" && h().sourceId) return t("highlights.backToEpisode");
    if (h().sourceUrl.startsWith("sip://book/")) return t("highlights.backToBook");
    return props.isDocument() || (article() && h().sourceId) ? t("highlights.backToArticle") : t("highlights.viewSource");
  };

  function copy() {
    const note = props.note();
    const lines = props.isDocument()
      ? [h().sourceTitle ? `## ${h().sourceTitle}` : "", note || h().note]
      : [h().quoteOrig, h().quoteZh, note ? `—— ${note}` : ""];
    void Clipboard.write({ text: lines.filter(Boolean).join(props.isDocument() ? "\n\n" : "\n") });
    notify(t("highlights.noteCopied"));
  }

  function poster() {
    const item = h();
    openPosterForQuote({
      quoteOrig: item.quoteOrig, quoteZh: item.quoteZh, showTitle: item.sourceAuthor || "Sip · 细品",
      episodeTitle: item.sourceTitle, timeLabel: item.timeLabel, shareUrl: item.sourceUrl,
    });
  }

  async function runExport(pluginId: string, label: string) {
    if (exporting()) return;
    exportOpen.set(false);
    exporting.set(true);
    exported.set(false);
    if (doneTimer) {
      clearTimeout(doneTimer);
      doneTimer = null;
    }
    try {
      const res = await sipApi.runPluginExport({
        pluginId,
        targetKind: "highlight",
        targetId: h().id,
      });
      if (!disposed) {
        exported.set(true);
        doneTimer = setTimeout(() => {
          doneTimer = null;
          if (!disposed) exported.set(false);
        }, 1800);
      }
      notify(typeof res.data?.message === "string" ? res.data.message : `已导出到 ${label}`);
    } catch (e) {
      notify(`导出失败：${String(e)}`, "error");
    } finally {
      if (!disposed) exporting.set(false);
    }
  }

  const exportLabel = () => {
    if (compact()) return "";
    const list = exporters();
    return list.length === 1 ? pluginDisplayName(list[0]) : t("highlights.exportOne");
  };

  return (
    <View class="flex-row items-center justify-between gap-1 pt-2 border-t border-border/45"
      onLayout={event => compact.set(event.bounds.size.width < 464)}>
      <View class="flex-1 min-w-0 flex-row items-center flex-wrap gap-1">
        <If when={!props.isDocument()}>
          <SipButton testID={"quote-poster-" + h().id} size="xs" variant="ghost" icon={ImageIcon}
            label={() => compact() ? "" : t("highlights.makePoster")} accessibilityLabel={() => t("highlights.makePoster")}
            tooltip={() => compact() ? t("highlights.makePoster") : ""} onPress={poster} />
        </If>
        <If when={!props.isDocument() && !!h().quoteOrig.trim()}>
          <SipButton testID={"quote-advise-" + h().id} size="xs" variant="ghost" icon={BookOpen}
            label={() => compact() ? "" : t("bookAdvice.ask")} accessibilityLabel={() => t("bookAdvice.ask")}
            tooltip={() => t("bookAdvice.prompt")} onPress={() => recommendFromHighlight(h().id)} />
        </If>
        <SipButton testID={"quote-copy-" + h().id} size="xs" variant="ghost" icon={Copy}
          label={() => compact() ? "" : t("highlights.copy")} accessibilityLabel={() => t("highlights.copy")}
          tooltip={() => compact() ? t("highlights.copy") : ""} onPress={copy} />
        <If when={exporters().length > 0}>
          <View ref={exportAnchor.ref}>
            <SipButton testID={"quote-export-" + h().id} size="xs" variant="ghost" icon={Send}
              loading={exporting} loadingLabel={t("highlights.exporting")}
              done={exported} doneLabel={t("highlights.exported")}
              label={exportLabel}
              accessibilityLabel={() => t("highlights.exportOne")}
              tooltip={() => compact() ? t("highlights.exportOne") : ""}
              onPress={() => {
                const list = exporters();
                if (list.length === 1) {
                  void runExport(list[0].manifest.id, pluginDisplayName(list[0]));
                } else if (list.length > 1) {
                  exportOpen.update((v) => !v);
                }
              }} />
          </View>
        </If>
        <If when={canOpen()}>
          <SipButton testID={"quote-source-" + h().id} size="xs" variant="ghost" icon={ExternalLink}
            label={() => compact() ? "" : sourceLabel()} accessibilityLabel={sourceLabel}
            tooltip={() => compact() ? sourceLabel() : ""} onPress={() => props.onOpen(h())} />
        </If>
      </View>
      <If when={exportOpen() && exporters().length > 1}>
        <Popup anchor={exportAnchor} align="start" close={() => exportOpen.set(false)}>
          <View
            testID={`quote-export-menu-${h().id}`}
            class="rounded-xl border border-border bg-popover p-1.5 shadow-lg gap-0.5"
            style={{ minWidth: 168 }}
          >
            <Each of={exporters()}>
              {(plugin) => (
                <View
                  testID={`quote-export-opt-${h().id}-${plugin().manifest.id}`}
                  onPress={() => void runExport(plugin().manifest.id, pluginDisplayName(plugin()))}
                  role="button"
                  style={{ cursor: "pointer" }}
                  class="flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-muted/70 active:opacity-75"
                >
                  <PluginPortrait
                    id={plugin().manifest.id}
                    icon={pluginIcon(plugin())}
                    category={plugin().manifest.category}
                    size={15}
                  />
                  <Text class="text-[12.5px] text-foreground line-clamp-1">
                    {pluginDisplayName(plugin())}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </Popup>
      </If>
      <If
        when={props.isDocument()}
        else={
          <If when={h().sourceKind !== "weread"}>
            <HighlightDeleteAction
              highlight={h}
              iconSize={13}
              buttonClass="p-1.5 rounded-md opacity-55 hover:opacity-100 hover:bg-destructive/10 active:opacity-75"
              testIDPrefix={`kv-hl-del-${h().id}`}
            />
          </If>
        }
      >
        <SipButton testID={"quote-delete-" + h().id} size="xs" variant="ghost" icon={Trash2} label=""
          tooltip={() => t("highlights.deleteNote")} accessibilityLabel={() => t("highlights.deleteNote")}
          onPress={() => deleteHighlightById(h().id)} />
      </If>
    </View>
  );
}
