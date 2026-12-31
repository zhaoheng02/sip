/**
 * [INPUT]: TocHeading list, active index, close handler, and optional shortcut hint label.
 * [OUTPUT]: exports ArticleTocPanel, a collapsible outline card with scroll tracking, zero left vertical bars, and zero hover jitter.
 * [POS]: Shared between ArticleReader (articles/clips) and MediaCompanionPanel (podcast deep-read).
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Scroll, Text, View } from "nsh";
import type { TocHeading } from "../utils/articleToc";
import { t } from "../utils/i18n";
import { Ico, ListTree, X } from "./Icons";
import { SipTooltip } from "./SipTooltip";

export interface ArticleTocPanelProps {
  testID?: string;
  headings: () => readonly TocHeading[];
  activeIndex: () => number;
  shortcutLabel?: () => string;
  maxHeight?: () => number;
  onSelect: (heading: TocHeading, index: number) => void;
  onClose: () => void;
}

export function ArticleTocPanel(props: ArticleTocPanelProps) {
  return (
    <View
      testID={props.testID ?? "article-toc-panel"}
      class="w-[248px] rounded-2xl border border-border bg-card shadow-lg overflow-hidden"
      style={{
        maxHeight: props.maxHeight ? props.maxHeight() : 420,
      }}
    >
      <View class="flex-row items-center justify-between gap-2 px-3.5 py-2.5 border-b border-border">
        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
          <Ico icon={ListTree} size={13.5} class="text-sip-accent" />
          <Text class="text-[12.5px] font-semibold text-foreground">{t("toc.title")}</Text>
          <Text class="text-[11px] text-muted-foreground tabular-nums">
            {t("toc.count", { count: props.headings().length })}
          </Text>
        </View>
        <View
          testID="article-toc-close"
          role="button"
          style={{ cursor: "pointer" }}
          onPress={props.onClose}
          tooltip={
            <SipTooltip
              label={t("toc.close")}
              shortcut={props.shortcutLabel ? props.shortcutLabel() : undefined}
            />
          }
          class="w-6 h-6 rounded-md items-center justify-center hover:bg-accent active:opacity-75"
        >
          <Ico icon={X} size={13} class="text-muted-foreground" />
        </View>
      </View>

      <Scroll class="px-2 py-2" style={{ maxHeight: Math.max(120, (props.maxHeight ? props.maxHeight() : 420) - 44) }}>
        <View class="gap-0.5">
          <Each of={props.headings()}>
            {(heading, idx) => {
              const active = () => props.activeIndex() === idx();
              return (
                <View
                  testID={`article-toc-item-${idx()}`}
                  role="button"
                  style={{
                    cursor: "pointer",
                    paddingLeft: 10 + heading().depth * 12,
                    paddingRight: 10,
                    paddingTop: 6,
                    paddingBottom: 6,
                  }}
                  onPress={() => props.onSelect(heading(), idx())}
                  class={
                    active()
                      ? "flex-row items-center gap-2 rounded-lg bg-accent active:opacity-75"
                      : "flex-row items-center gap-2 rounded-lg hover:bg-accent/60 active:opacity-75"
                  }
                >
                  <View
                    style={{
                      width: 5,
                      height: 5,
                      borderRadius: 99,
                      flexShrink: 0,
                      opacity: active() ? 1 : 0,
                    }}
                    class="bg-sip-accent"
                  />
                  <Text
                    class={
                      active()
                        ? "flex-1 min-w-0 line-clamp-2 text-[12px] leading-[17px] font-medium text-foreground"
                        : heading().depth === 0
                          ? "flex-1 min-w-0 line-clamp-2 text-[12px] leading-[17px] text-foreground/85"
                          : "flex-1 min-w-0 line-clamp-2 text-[11.5px] leading-[16px] text-muted-foreground"
                    }
                  >
                    {heading().text}
                  </Text>
                </View>
              );
            }}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}
