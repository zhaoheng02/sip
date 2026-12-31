/**
 * [INPUT]: 论文插件返回的目录项、当前检索词和宿主提供的导航回调。
 * [OUTPUT]: PaperLibrary 绘制可检索的论文首页。paperTopic 给已知栏目提供短标题。
 * [POS]: 只呈现真实目录。目录访问、历史、检索和书架写入仍归 PluginCatalogView。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Text, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { resolveFontFamily } from "../utils/fonts";
import { t } from "../utils/i18n";
import { sipButtonTransition, sipPressStyle } from "../utils/motion";
import { normalizeCatalogItem } from "../utils/pluginCatalogFormat";
import type { PluginCatalogItem } from "../types";
import { ArrowUpRight, ChevronRight, Ico, Search, X } from "./Icons";
import { Observatory, PluginPortrait } from "./PluginArtwork";

export function paperTopic(folder: PluginCatalogItem) {
  switch (folder.path || folder.id) {
    case "hf:daily": return { icon: "sip:sunrise", title: t("plugins.paperDaily"), source: "Hugging Face" };
    case "curated:five-star": return { icon: "sip:book", title: t("plugins.paperCore"), source: "AI Papers" };
    case "curated:sections": return { icon: "sip:archive", title: t("plugins.paperSeries"), source: "AI Papers" };
    case "oa:fields": return { icon: "sip:column", title: t("plugins.paperFields"), source: "OpenAlex" };
    case "arxiv:cats": return { icon: "sip:observatory", title: t("plugins.paperNew"), source: "arXiv" };
    default: return { icon: "lucide:graduation-cap@ink", title: folder.name, source: "" };
  }
}

export function PaperLibrary(p: {
  title: () => string;
  folders: () => PluginCatalogItem[];
  query: () => string;
  change: (q: string) => void;
  submit: () => void;
  input: (ref: InputRef) => void;
  enter: (item: PluginCatalogItem) => void;
  width: () => number;
}) {
  const small = () => p.width() < 704;
  return (
    <View testID="paper-library" class="gap-5 w-full max-w-[1100px] self-center pt-5">
      <View class="relative rounded-2xl overflow-hidden justify-center"
        style={{ backgroundColor: "#061735", height: small() ? 180 : 218 }}>
        <Observatory />
        <If when={small()}><View class="absolute inset-0 bg-black/35" /></If>
        <View class="gap-2.5 items-start" style={{ paddingHorizontal: small() ? 20 : 32 }}>
          <Text class="text-[11px] font-semibold tracking-widest" style={{ color: "#FFB568" }}>SIP   /   PAPERS</Text>
          <Text class="font-bold text-white line-clamp-1"
            style={{ fontFamily: resolveFontFamily("Noto Serif SC"), fontSize: small() ? 24 : 32 }}>
            {p.title()}
          </Text>
          <View class="flex-row items-center gap-2.5 rounded-xl bg-white pl-3.5 pr-1.5 mt-2"
            style={{ width: small() ? "96%" : "57%", height: 45 }}>
            <Ico icon={Search} size={16} class="text-slate-600" />
            <Input testID="catalog-search-input" ref={p.input} value={p.query()} placeholder={t("plugins.paperHint")}
              onChange={e => p.change(e.value)} onSubmit={p.submit}
              class="flex-1 min-w-0 text-[14px] text-black bg-transparent" />
            <If when={Boolean(p.query())}>
              <View role="button" accessibilityLabel={t("plugins.catalog.clearSearch")} style={{ cursor: "pointer" }}
                class="p-1 active:opacity-70" onPress={() => p.change("")}>
                <Ico icon={X} size={14} class="text-slate-600" />
              </View>
            </If>
            <View role="button" testID="catalog-search-btn" accessibilityLabel={t("plugins.catalog.search")}
              onPress={p.submit} class="flex-row items-center px-3 py-2 rounded-lg gap-1 hover:opacity-90 active:opacity-75"
              style={{ backgroundColor: "#172342", cursor: "pointer" }}>
              <Text class="text-white text-[12px] font-semibold">{t("plugins.catalog.search")}</Text>
              <Ico icon={ArrowUpRight} class="text-white" size={13} />
            </View>
          </View>
        </View>
      </View>
      <View class="gap-1">
        <Text class="text-[18px] font-semibold text-foreground pb-2">{t("plugins.paperTopics")}</Text>
        <Each of={p.folders()}>
          {(folder, index) => {
            const topic = () => paperTopic(folder());
            const entry = () => normalizeCatalogItem(folder());
            return (
              <View testID={`catalog-folder-${folder().id}`} role="button" accessibilityLabel={folder().name}
                onPress={() => p.enter(folder())} activeStyle={sipPressStyle(false, 0.99)}
                style={{ cursor: "pointer", ...sipButtonTransition() }}
                class="flex-row items-center gap-4 border-t border-border/70 py-3 px-2 hover:bg-muted/60">
                <If when={!small()}>
                  <Text class="text-[13px] tabular-nums text-muted-foreground">{String(index() + 1).padStart(2, "0")}</Text>
                </If>
                <PluginPortrait id="" icon={topic().icon} category="catalog" size={49} />
                <View class="flex-1 min-w-0 gap-1">
                  <Text class="text-[16px] font-semibold text-foreground">{topic().title}</Text>
                  <Text class="text-[12.5px] leading-[19px] text-muted-foreground line-clamp-2">
                    {entry().summary || entry().authors || (entry().title !== topic().title ? entry().title : "")}
                  </Text>
                </View>
                <If when={!small()}>
                  <Text class="text-[12px] font-medium text-muted-foreground">{topic().source}</Text>
                </If>
                <Ico icon={ChevronRight} size={16} class="text-muted-foreground" />
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}
