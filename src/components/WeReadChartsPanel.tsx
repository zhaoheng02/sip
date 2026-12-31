/**
 * [INPUT]: sipApi.wereadCatalog 免登录公开榜单与搜索、顶部筛选词及跨书库检索回调。
 * [OUTPUT]: exports cleanWeReadTitle 与 WeReadChartsPanel（总榜/飙升/新书/神作/潜力/热搜六榜、匿名检索、分页加载与内联详情跳转跨库搜索）。
 * [POS]: 供 DiscoverBooksPanel 在「微信读书」页签按需挂载，不携带登录态且默认页签不发起请求。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, computed, effect, Image, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import { sipApi } from "../api/client";
import type { WeReadCatalogBook, WeReadCatalogCategory } from "../types";
import { BookOpen, ExternalLink, Ico, Search, X } from "./Icons";
import { SipSpinner } from "./SipArt";
import { SipButton } from "./SipButton";
import { createHorizontalMenuScroll } from "../utils/horizontalMenuScroll";

const WEREAD_CATEGORIES: readonly { id: WeReadCatalogCategory; name: string }[] = [
  { id: "all", name: "总榜" },
  { id: "rising", name: "飙升榜" },
  { id: "newbook", name: "新书榜" },
  { id: "newrating_publish", name: "神作榜" },
  { id: "newrating_potential_publish", name: "潜力榜" },
  { id: "hot_search", name: "热搜榜" },
];

export function cleanWeReadTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const stripped = trimmed
    .replace(
      /\s*[（(][^）)]*(?:全[一二三四五六七八九十百\d]+[册卷部本]|影视原著|同名(?:电影|电视|剧|网剧|动画)?|修订版?|纪念版?|典藏版?|精装版?|注疏版?|增订版?|彩插版?|畅销|新版|插图版?|译本|套装)[^）)]*[）)]\s*$/g,
      ""
    )
    .trim();
  return stripped || trimmed;
}

export function WeReadChartsPanel(props: {
  query: () => string;
  onClearQuery?: () => void;
  onSearchLibraries: (term: string, scope?: "all" | "net" | "gutenberg" | "qiaomu") => void;
  netSourcesVisible: () => boolean;
  hasNetSources: () => boolean;
  qiaomuVisible: () => boolean;
  onOpenSourceManager: () => void;
}) {
  const category = signal<WeReadCatalogCategory>("all");
  const categoryMenu = createHorizontalMenuScroll(() => category());
  const wrSearchTerm = signal("");
  const items = signal<WeReadCatalogBook[]>([]);
  const hasMore = signal(false);
  const nextOffset = signal(0);
  const busy = signal(false);
  const issue = signal("");
  const expandedId = signal<string | null>(null);
  const failedCovers = signal<Record<string, boolean>>({});

  let alive = true;
  let seq = 0;
  cleanup(() => {
    alive = false;
    seq++;
  });

  async function load(append = false) {
    const turn = ++seq;
    const offset = append ? nextOffset() : 0;
    busy.set(true);
    if (!append) {
      issue.set("");
      expandedId.set(null);
    }
    try {
      const activeQuery = wrSearchTerm().trim();
      const res = activeQuery
        ? await sipApi.wereadCatalog({ action: "search", query: activeQuery, offset })
        : await sipApi.wereadCatalog({ action: "list", category: category(), offset });
      if (!alive || turn !== seq) return;
      items.set(append ? [...items(), ...res.items] : res.items);
      hasMore.set(res.hasMore);
      nextOffset.set(res.nextOffset);
    } catch (e) {
      if (alive && turn === seq) {
        issue.set(String(e instanceof Error ? e.message : e).replace(/^Error:\s*/i, "") || "微信读书暂时无法访问");
      }
    } finally {
      if (alive && turn === seq) busy.set(false);
    }
  }

  // Clear remote search automatically when user empties the top query box
  effect(() => {
    if (!props.query().trim() && untracked(wrSearchTerm)) {
      wrSearchTerm.set("");
    }
  });

  let lastKey = "";
  effect(() => {
    const key = `${wrSearchTerm()}|${category()}`;
    if (key === lastKey) return;
    lastKey = key;
    untracked(() => {
      items.set([]);
      hasMore.set(false);
      nextOffset.set(0);
      void load(false);
    });
  });

  const visibleItems = computed(() => {
    const q = wrSearchTerm() ? "" : props.query().trim().toLowerCase();
    if (!q) return items();
    return items().filter((b) =>
      `${b.title} ${b.author} ${b.category}`.toLowerCase().includes(q)
    );
  });

  const formatMeta = (b: WeReadCatalogBook) =>
    [
      b.author,
      b.rating > 0 ? `推荐值 ${(b.rating / 10).toFixed(1)}%` : "",
      b.category,
      b.readingCount > 0 ? `${b.readingCount} 人在读` : "",
    ]
      .filter(Boolean)
      .join(" · ");

  const inlineDetail = (book: () => WeReadCatalogBook) => (
    <If when={expandedId() === book().id}>
      <View class="border-t border-border bg-sidebar p-5 gap-3.5">
        <View class="flex-row items-start justify-between gap-3">
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-[16px] font-bold text-foreground">
              {book().title}
            </Text>
            <Text class="text-[12px] text-muted-foreground">
              {[
                book().author || "作者未详",
                book().rating > 0 ? `推荐值 ${(book().rating / 10).toFixed(1)}%` : "",
                book().category,
                book().publisher,
                book().readingCount > 0 ? `${book().readingCount} 人在读` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
          <View
            testID="wr-detail-close"
            onPress={() => expandedId.set(null)}
            role="button"
            accessibilityLabel="收起详情"
            style={{ cursor: "pointer" }}
            class="p-1 rounded hover:bg-accent active:opacity-75"
          >
            <Ico icon={X} size={15} class="text-muted-foreground" />
          </View>
        </View>

        <View class="flex-row flex-wrap gap-2">
          <SipButton
            testID="wr-search-libraries"
            label="在书库中找这本书"
            icon={Search}
            variant="primary"
            size="sm"
            onPress={() => props.onSearchLibraries(cleanWeReadTitle(book().title), "all")}
          />
          <If when={props.netSourcesVisible()}>
            <If
              when={props.hasNetSources()}
              else={
                <SipButton
                  label="添加书源搜此书"
                  variant="secondary"
                  size="sm"
                  onPress={props.onOpenSourceManager}
                />
              }
            >
              <SipButton
                label="在网络书源搜"
                icon={Search}
                variant="secondary"
                size="sm"
                onPress={() => props.onSearchLibraries(cleanWeReadTitle(book().title), "net")}
              />
            </If>
          </If>
          <If when={props.qiaomuVisible()}>
            <SipButton
              label="在乔木书库搜"
              icon={Search}
              variant="secondary"
              size="sm"
              onPress={() => props.onSearchLibraries(cleanWeReadTitle(book().title), "qiaomu")}
            />
          </If>
          <SipButton
            testID="wr-open-web"
            label="去微信读书"
            icon={ExternalLink}
            variant="secondary"
            size="sm"
            onPress={() =>
              void openUrl(
                `https://weread.qq.com/web/search/books?keyword=${encodeURIComponent(book().title)}`
              )
            }
          />
          <SipButton
            label="豆瓣读书"
            icon={ExternalLink}
            variant="secondary"
            size="sm"
            onPress={() =>
              void openUrl(
                `https://www.douban.com/search?cat=1001&q=${encodeURIComponent(cleanWeReadTitle(book().title))}`
              )
            }
          />
        </View>

        <If when={Boolean(book().intro)}>
          <Text class="text-[12.5px] leading-[20px] text-foreground">
            {book().intro}
          </Text>
        </If>
      </View>
    </If>
  );

  return (
    <View testID="weread-charts-panel" class="gap-3.5">
      {/* Remote Search Banner or Category Chips */}
      <If
        when={Boolean(wrSearchTerm())}
        else={
          <Scroll
            horizontal
            fadingEdgeLength={18}
            ref={categoryMenu.scrollRef}
            onLayout={categoryMenu.onViewportLayout}
            onScroll={categoryMenu.onScroll}
            onScrollEnd={categoryMenu.onScrollEnd}
          >
            <View class="flex-row items-center" style={{ gap: 8 }} onLayout={categoryMenu.onContentLayout}>
              {WEREAD_CATEGORIES.map((cat) => {
                const active = () => category() === cat.id;
                return (
                  <View
                    testID={`wr-cat-${cat.id}`}
                    accessibilityState={{ selected: active() }}
                    onLayout={categoryMenu.onItemLayout(cat.id)}
                    onPress={() => category.set(cat.id)}
                    role="button"
                    style={{ cursor: "pointer", flexShrink: 0 }}
                    class={
                      active()
                        ? "rounded-md border border-sip-dot/30 bg-sip-dot/[0.08] px-2.5 py-1"
                        : "rounded-md border border-border hover:bg-accent px-2.5 py-1 active:opacity-75"
                    }
                  >
                    <Text
                      class={
                        active()
                          ? "text-[11.5px] font-semibold text-sip-accent"
                          : "text-[11.5px] text-muted-foreground"
                      }
                    >
                      {cat.name}
                    </Text>
                  </View>
                );
              })}
            </View>
          </Scroll>
        }
      >
        <View class="flex-row items-center justify-between gap-3 rounded-xl border border-border bg-secondary/50 px-3.5 py-2">
          <Text class="text-[12px] text-foreground flex-1 min-w-0 line-clamp-1">
            微信读书搜索 · 「{wrSearchTerm()}」
          </Text>
          <View style={{ flexShrink: 0 }}>
            <SipButton
              testID="wr-clear-search"
              label="返回榜单"
              size="xs"
              variant="ghost"
              onPress={() => {
                wrSearchTerm.set("");
                props.onClearQuery?.();
              }}
            />
          </View>
        </View>
      </If>

      {/* Hint bar linking top query input to anonymous WeRead search + full-library search */}
      <If when={Boolean(props.query().trim()) && wrSearchTerm() !== props.query().trim()}>
        <View class="flex-row items-center justify-between flex-wrap gap-2 rounded-xl border border-border bg-secondary/50 px-3.5 py-2">
          <Text class="text-[12px] text-muted-foreground flex-1 min-w-[180px] line-clamp-1">
            可直接筛选当前榜单，或在微信读书公开书库中检索「{props.query().trim()}」
          </Text>
          <View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
            <SipButton
              testID="wr-do-search"
              label={`在微信读书搜「${props.query().trim()}」`}
              size="xs"
              variant="primary"
              icon={Search}
              onPress={() => wrSearchTerm.set(props.query().trim())}
            />
            <SipButton
              label="全源搜索"
              size="xs"
              variant="secondary"
              onPress={() => props.onSearchLibraries(props.query().trim(), "all")}
            />
          </View>
        </View>
      </If>

      {/* Initial Loading State */}
      <If when={busy() && items().length === 0}>
        <View class="py-10 flex-row items-center justify-center gap-2">
          <SipSpinner size={18} />
          <Text class="text-[12.5px] text-muted-foreground">正在载入微信读书榜单…</Text>
        </View>
      </If>

      {/* Error State */}
      <If when={Boolean(issue()) && items().length === 0}>
        <View class="rounded-2xl border border-border bg-card py-8 px-4 items-center justify-center gap-3">
          <Text class="text-[12.5px] text-muted-foreground">{issue()}</Text>
          <SipButton
            testID="wr-retry"
            label="重试"
            size="sm"
            variant="secondary"
            onPress={() => void load(false)}
          />
        </View>
      </If>

      {/* Empty State */}
      <If when={!busy() && !issue() && visibleItems().length === 0}>
        <View class="rounded-2xl border border-border bg-card py-8 px-4 items-center justify-center">
          <Text class="text-[12.5px] text-muted-foreground">暂无匹配书目</Text>
        </View>
      </If>

      {/* Book List */}
      <If when={visibleItems().length > 0}>
        <View class="gap-3">
          <View class="rounded-2xl border border-border overflow-hidden bg-card">
            <Each of={visibleItems()}>
              {(item, index) => {
                const showCover = () =>
                  Boolean(item().cover) && !failedCovers()[item().id];
                const isSearch = () => Boolean(wrSearchTerm());
                return (
                  <View class="border-b border-border">
                    <View
                      testID={`wr-item-${index()}`}
                      onPress={() =>
                        expandedId.set(expandedId() === item().id ? null : item().id)
                      }
                      role="button"
                      accessibilityLabel={`${item().title}，${formatMeta(item())}`}
                      style={{ cursor: "pointer" }}
                      class="flex-row items-center gap-3.5 px-4 py-3 hover:bg-accent active:opacity-75"
                    >
                      <If when={!isSearch()}>
                        <View
                          class="items-center justify-center"
                          style={{ width: 24, flexShrink: 0 }}
                        >
                          <Text
                            class={
                              index() < 3
                                ? "text-[13px] font-semibold text-sip-accent"
                                : "text-[12px] text-muted-foreground"
                            }
                          >
                            {String(index() + 1)}
                          </Text>
                        </View>
                      </If>
                      <View
                        class="rounded-md overflow-hidden bg-muted items-center justify-center"
                        style={{ width: 42, height: 60, flexShrink: 0 }}
                      >
                        <If
                          when={showCover()}
                          else={<Ico icon={BookOpen} size={16} class="text-muted-foreground" />}
                        >
                          <Image
                            src={item().cover}
                            style={{ width: 42, height: 60 }}
                            class="object-cover"
                            onError={() =>
                              failedCovers.update((m) => ({ ...m, [item().id]: true }))
                            }
                          />
                        </If>
                      </View>
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="line-clamp-1 text-[13.5px] font-semibold text-foreground">
                          {item().title}
                        </Text>
                        <If when={Boolean(formatMeta(item()))}>
                          <Text class="line-clamp-1 text-[11.5px] text-muted-foreground">
                            {formatMeta(item())}
                          </Text>
                        </If>
                        <If when={Boolean(item().intro)}>
                          <Text class="line-clamp-1 text-[11.5px] text-muted-foreground">
                            {item().intro}
                          </Text>
                        </If>
                      </View>
                    </View>
                    {inlineDetail(item)}
                  </View>
                );
              }}
            </Each>
          </View>

          <If when={Boolean(issue())}>
            <View class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-2.5">
              <Text class="text-[12px] text-muted-foreground">{issue()}</Text>
              <SipButton
                testID="wr-retry"
                label="重试"
                size="xs"
                variant="secondary"
                onPress={() => void load(true)}
              />
            </View>
          </If>

          <If when={hasMore()}>
            <View class="items-center pt-1">
              <SipButton
                testID="wr-more"
                label="加载更多"
                loadingLabel="加载中…"
                loading={busy}
                disabled={busy}
                variant="secondary"
                size="sm"
                onPress={() => void load(true)}
              />
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
