/**
 * [INPUT]: GutenbergShelf 保留当前书单下标和宽度。四季插画复用使用指南资源。
 * [OUTPUT]: GutenbergCollections 展示一份主题书单。手动换单或从目录选书。
 * [POS]: 只依赖随包书目。选中后交给书格，返回时不重置推荐。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Image, Scroll, signal, Text, View } from "nsh";
import autumn from "../../assets/sip-autumn.jpg";
import spring from "../../assets/sip-spring.jpg";
import summer from "../../assets/sip-summer.jpg";
import winter from "../../assets/sip-winter.jpg";
import { resolveFontFamily } from "../utils/fonts";
import { t } from "../utils/i18n";
import { collections, collectionBooks, type Collection } from "../utils/gutenbergShelf";
import { ChevronLeft, ChevronRight, Ico } from "./Icons";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";

// 用首本书号关联画稿，调整书单顺序不换画。
const paintings: Record<string, typeof autumn> = {
  "25192": autumn, "69087": winter, "1952": winter, "84": summer,
  "23876": spring, "1342": spring, "27292": autumn, "11": spring,
  "2680": summer, "25271": autumn,
};

function languages(list: Collection) {
  const zh = collectionBooks(list).filter(b => b.language === "zh").length;
  const en = list.ids.length - zh;
  return [
    zh && t("gutenbergShelf.chineseCount", { n: zh }),
    en && t("gutenbergShelf.englishCount", { n: en }),
  ].filter(Boolean).join(" · ");
}

interface Props {
  width: () => number;
  index: () => number;
  change: (i: number) => void;
  select: (list: Collection) => void;
}

export function GutenbergCollections(p: Props) {
  const browsing = signal(false);
  const current = () => collections[p.index()];
  const narrow = () => p.width() < 640;
  const tiny = () => p.width() < 435;
  const open = (i: number) => {
    browsing.set(false);
    p.change(i);
    p.select(collections[i]);
  };
  const step = (delta: number) => (
    <View role="button" testID={delta < 0 ? "feature-prev" : "feature-next"}
      accessibilityLabel={t(delta < 0 ? "gutenbergShelf.prevList" : "gutenbergShelf.nextList")}
      onPress={() => p.change((p.index() + delta + collections.length) % collections.length)}
      class="items-center justify-center rounded-lg hover:bg-background active:opacity-70"
      style={{ width: 34, height: 34, cursor: "pointer" }}>
      <Ico icon={delta < 0 ? ChevronLeft : ChevronRight} size={17} class="text-foreground" />
    </View>
  );
  return (
    <View class="gap-3">
      <View testID="pick-feature" class="flex-row bg-muted rounded-2xl overflow-hidden">
        <View class="flex-1 min-w-0 justify-between" style={{ padding: narrow() ? 18 : 28, gap: narrow() ? 12 : 18 }}>
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-[13px] font-semibold text-sip-accent">{t("gutenbergShelf.collections")}</Text>
            <Text class="text-[12px] text-muted-foreground">{languages(current())}</Text>
          </View>
          <View class="gap-2">
            <Text testID="feature-title" class="font-bold text-foreground"
              style={{ fontFamily: resolveFontFamily("Noto Serif SC"), fontSize: narrow() ? 25 : 36 }}>
              {current().name}
            </Text>
            <Text class="text-foreground/80" style={{ fontSize: narrow() ? 14 : 15, lineHeight: narrow() ? 22 : 25, minHeight: narrow() ? 66 : p.width() < 820 ? 75 : 50 }}>
              {current().note}
            </Text>
          </View>
          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <SipButton testID="feature-open" size="sm" variant="primary"
              label={t("gutenbergShelf.explore")} onPress={() => open(p.index())} />
            <View class="flex-row items-center">
              {step(-1)}
              <Text class="text-[12px] text-muted-foreground text-center" style={{ width: 44 }}>
                {p.index() + 1} / {collections.length}
              </Text>
              {step(1)}
            </View>
          </View>
        </View>
        <If when={!tiny()}>
          <View testID="feature-art" role="button" accessibilityLabel={current().name}
            style={{ width: narrow() ? "36%" : "44%", cursor: "pointer" }} class="relative active:opacity-90"
            onPress={() => open(p.index())}>
            <Image src={paintings[current().ids[0]] ?? autumn} class="absolute inset-0"
              fadeDuration={0} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
          </View>
        </If>
      </View>
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Text class="text-[18px] font-semibold text-foreground">{t("gutenbergShelf.heading")}</Text>
        <SipButton testID="pick-lists" size="sm" variant="ghost"
          label={t("gutenbergShelf.allLists", { n: collections.length })}
          onPress={() => browsing.set(true)} />
      </View>
      <If when={browsing()}>
        <SipDialog title={t("gutenbergShelf.collections")} testID="pick-directory"
          size="md" height={560} closeLabel={t("gutenbergShelf.close")} onClose={() => browsing.set(false)}>
          <Scroll class="flex-1 min-h-0" contentStyle={{ gap: 4 }}>
            {collections.map((list, i) => (
              <View testID={"pick-directory-" + list.ids[0]} role="button" accessibilityLabel={list.name}
                class="p-3 rounded-lg hover:bg-accent gap-1" style={{ cursor: "pointer" }} onPress={() => open(i)}>
                <View class="flex-row items-center flex-wrap gap-2">
                  <Text class="text-foreground text-[15px] font-semibold">{list.name}</Text>
                  <Text class="text-[12px] text-muted-foreground">{languages(list)}</Text>
                  <Ico icon={ChevronRight} size={13} class="text-muted-foreground" />
                </View>
                <Text class="text-[13px] leading-[20px] text-muted-foreground">{list.note}</Text>
              </View>
            ))}
          </Scroll>
        </SipDialog>
      </If>
    </View>
  );
}
