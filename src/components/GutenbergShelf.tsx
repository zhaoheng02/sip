/**
 * [INPUT]: DiscoverBooksPanel 提供查询词、下载动作和书架状态。gutenbergShelf 筛选随包书目。
 * [OUTPUT]: GutenbergShelf 保留本期书单、语种和分类。展示荐语与版本详情。保留进入书单前的筛选和页码。
 * [POS]: 公版书库浏览页。每页显示十二本，点书预览，明确下载才入架。索引更新由父级控制。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, linkedSignal, openUrl, signal, Text, View } from "nsh";
import { resolveFontFamily } from "../utils/fonts";
import { resolvedUiLocale, t } from "../utils/i18n";
import { collectionBooks, type Collection, genreOf, genres, matchingPicks, pageSize, type Genre, type PickLanguage, type GutenbergPick } from "../utils/gutenbergShelf";
import { BookOpen, ChevronDown, ChevronLeft, ChevronRight, Download, ExternalLink, Ico } from "./Icons";
import { GutenbergCollections } from "./GutenbergCollections";
import { SipDialog } from "./SipDialog";
import { ShelfJacket } from "./ShelfJacket";
import { SipButton } from "./SipButton";

interface Props {
  query: () => string;
  clear: () => void;
  imported: (id: string) => string | undefined;
  busy: () => string | null;
  download: (item: GutenbergPick) => void;
  read: (id: string) => void;
}

function fileSize(kib: number) {
  return kib < 1024 ? kib + " KB" : (kib / 1024).toFixed(1) + " MB";
}

export function GutenbergShelf(p: Props) {
  const feature = signal(0);
  const showGenres = signal(false);
  const language = signal<PickLanguage>("all");
  const category = signal<Genre | "all">("all");
  const page = linkedSignal(() => {
    void p.query();
    void language();
    void category();
    return 0;
  });
  const list = linkedSignal((): Collection | null => {
    void p.query();
    return null;
  });
  const preview = signal<GutenbergPick | null>(null);
  const width = signal(0);
  const columns = () => width() >= 620 ? 2 : 1;
  const cellWidth = () => Math.floor((width() + 16) / columns()) - 16;
  const rows = computed(() => matchingPicks(p.query(), language(), category()));
  const pages = () => Math.ceil(rows().length / pageSize);
  const visible = computed(() => {
    const current = list();
    return current ? collectionBooks(current) : rows().slice(page() * pageSize, (page() + 1) * pageSize);
  });
  const displayTitle = (book: GutenbergPick) =>
    book.alias && resolvedUiLocale().startsWith("zh") ? book.alias : book.title;
  const languageName = (book: GutenbergPick) =>
    book.language === "zh" ? t("bookSearch.chinese") : t("bookSearch.english");

  function action(book: () => GutenbergPick, prefix: string) {
    const imported = () => p.imported(book().id);
    const busy = () => p.busy() === book().id;
    return (
      <If when={Boolean(imported())} else={
        <SipButton testID={prefix + "download-" + book().id} size="sm" variant="secondary" icon={Download}
          label={t("gutenbergShelf.download")} loadingLabel={t("gutenbergShelf.downloading")}
          accessibilityLabel={() => t("gutenbergShelf.download") + " " + displayTitle(book())}
          loading={busy} disabled={() => Boolean(p.busy()) && !busy()}
          onPress={() => p.download(book())} />
      }>
        <SipButton testID={prefix + "read-" + book().id} size="sm" variant="accent" icon={BookOpen}
          label={t("gutenbergShelf.open")} onPress={() => {
            const id = imported();
            if (id) { preview.set(null); p.read(id); }
          }} />
      </If>
    );
  }

  function chooseGenre(value: Genre | "all") {
    category.set(value);
    showGenres.set(false);
  }

  function reset() {
    showGenres.set(false);
    language.set("all");
    category.set("all");
    p.clear();
  }

  function option(id: string, label: () => string, active: () => boolean, select: () => void) {
    return (
      <View testID={"pick-filter-" + id} role="button" accessibilityLabel={label()}
        accessibilityState={{ selected: active() }} onPress={select}
        style={{ cursor: "pointer", minHeight: 30 }}
        class={active()
          ? "items-center justify-center px-2.5 rounded-lg bg-foreground"
          : "items-center justify-center px-2.5 rounded-lg hover:bg-accent"}>
        <Text class={active() ? "text-[12.5px] font-semibold text-background" : "text-[12.5px] text-muted-foreground"}>
          {label()}
        </Text>
      </View>
    );
  }
  const turn = (delta: number) => {
    const prev = delta < 0;
    const blocked = () => prev ? page() === 0 : page() + 1 >= pages();
    return (
      <View role="button" testID={prev ? "pick-prev" : "pick-next"}
        accessibilityLabel={prev ? t("gutenbergShelf.prev") : t("gutenbergShelf.next")}
        accessibilityState={{ disabled: blocked() }}
        onPress={() => { if (!blocked()) page.set(page() + delta); }}
        style={{ width: 34, height: 32, cursor: blocked() ? "default" : "pointer" }}
        class={blocked() ? "items-center justify-center opacity-30" : "items-center justify-center hover:bg-accent rounded-lg"}>
        <Ico icon={prev ? ChevronLeft : ChevronRight} size={16} class="text-foreground" />
      </View>
    );
  };

  return (
    <View testID="gutenberg-picks" class="gap-3">
      <If when={!list()}>
        <If when={!p.query().trim()}>
          <GutenbergCollections width={width} index={feature} change={i => feature.set(i)} select={item => list.set(item)} />
        </If>
        <View class="flex-row items-center flex-wrap gap-2 justify-between">
          <View class="flex-row items-center flex-wrap gap-2">
            <View class="flex-row items-center bg-muted rounded-xl p-0.5">
              {option("languages", () => t("gutenbergShelf.all"), () => language() === "all", () => language.set("all"))}
              {option("zh", () => t("gutenbergShelf.chinese"), () => language() === "zh", () => language.set("zh"))}
              {option("en", () => t("gutenbergShelf.english"), () => language() === "en", () => language.set("en"))}
            </View>
            <SipButton testID="pick-genres" size="sm" variant="ghost" icon={ChevronDown}
              label={() => category() === "all" ? t("gutenbergShelf.allGenres") : t(`gutenbergShelf.${category()}`)}
              onPress={() => showGenres.set(!showGenres())} />
          </View>
          <View class="flex-row items-center gap-2">
            <Text testID="pick-total" class="text-[13px] text-muted-foreground">{t("gutenbergShelf.total", { n: rows().length })}</Text>
            <If when={pages() > 1}>
              <View class="flex-row items-center">
                {turn(-1)}
                <Text class="text-[12px] font-medium text-muted-foreground text-center" style={{ width: 51 }}>
                  {page() + 1} / {pages()}
                </Text>
                {turn(1)}
              </View>
            </If>
          </View>
        </View>
        <If when={showGenres()}>
          <View class="flex-row flex-wrap items-center gap-1">
            {option("genres", () => t("gutenbergShelf.allGenres"), () => category() === "all", () => chooseGenre("all"))}
            {genres.map(genre => option(genre, () => t(`gutenbergShelf.${genre}`), () => category() === genre, () => chooseGenre(genre)))}
          </View>
        </If>
      </If>
      <If when={list()}>
        {current => (
          <View class="gap-2">
            <View class="flex-row items-center flex-wrap gap-2">
              <SipButton testID="pick-back" variant="ghost" size="sm" icon={ChevronLeft}
                label={t("gutenbergShelf.back")} onPress={() => list.set(null)} />
              <Text class="text-[18px] font-semibold text-foreground">{current().name}</Text>
              <Text class="text-[13px] text-muted-foreground">{t("gutenbergShelf.total", { n: current().ids.length })}</Text>
            </View>
            <Text class="text-[14px] leading-[21px] text-muted-foreground">{current().note}</Text>
          </View>
        )}
      </If>
      <Text class="text-[12px] text-muted-foreground">{t("bookSearch.catalog")}</Text>
      <If when={!visible().length}>
        <View class="items-center gap-3 py-6">
          <Text class="text-[13px] text-muted-foreground">{t("gutenbergShelf.empty")}</Text>
          <SipButton size="sm" testID="pick-reset" label={t("gutenbergShelf.reset")} onPress={reset} />
        </View>
      </If>
      <View class="flex-row flex-wrap" style={{ gap: 16 }}
        onLayout={e => { if (e.bounds.size.width > 0) width.set(Math.floor(e.bounds.size.width)); }}>
        <Each of={visible()}>
          {(row) => {
            const title = () => displayTitle(row());
            const show = () => preview.set(row());
            return (
              <View testID={"pick-item-" + row().id} class="flex-row gap-4 py-2"
                style={{ width: width() ? cellWidth() : 272 }}>
                <View testID={"pick-preview-" + row().id} role="button"
                  accessibilityLabel={t("gutenbergShelf.preview", { title: title() })}
                  class="rounded-md overflow-hidden active:opacity-75" onPress={show}
                  style={{ width: 100, height: 140, flexShrink: 0, cursor: "pointer" }}>
                  <ShelfJacket id={"pg-" + row().id} width={100} title={row().title}
                    author={row().language === "zh" || row().title.length < 14 ? row().author : ""} />
                </View>
                <View class="flex-1 min-w-0 justify-between gap-2">
                  <View class="gap-1" role="button" style={{ cursor: "pointer" }} onPress={show}
                    accessibilityLabel={t("gutenbergShelf.preview", { title: title() })}>
                    <Text class="text-foreground text-[18px] leading-[24px] font-semibold line-clamp-2"
                      style={{ fontFamily: resolveFontFamily("Noto Serif SC") }}>{title()}</Text>
                    <Text class="text-muted-foreground text-[12px] line-clamp-1">{languageName(row())} · {row().author}</Text>
                    <Text testID={"pick-intro-" + row().id} class="text-[14px] leading-[22px] text-foreground/80 line-clamp-3">{row().intro}</Text>
                  </View>
                  <View class="flex-row items-center gap-2 flex-wrap">
                    {action(row, "pick-")}
                    <Text class="text-[11px] text-muted-foreground">EPUB · {fileSize(row().kib)}</Text>
                  </View>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
      <If when={preview()}>
        {book => (
          <SipDialog testID="pick-details" title={t("gutenbergShelf.details")} size="md"
            onClose={() => preview.set(null)} closeTestID="pick-close" closeLabel={t("gutenbergShelf.close")}
            footerLeft={
              <SipButton testID={"pick-source-" + book().id} size="sm" variant="ghost" icon={ExternalLink}
                label={t("gutenbergShelf.site")} accessibilityLabel={() => t("gutenbergShelf.source", { title: book().title })}
                onPress={() => void openUrl("https://www.gutenberg.org/ebooks/" + book().id)} />
            }
            footerRight={action(book, "pick-detail-")}>
            <View class="gap-1">
              <Text class="text-[20px] font-semibold text-foreground">{displayTitle(book())}</Text>
              <If when={displayTitle(book()) !== book().title}>
                <Text class="text-[14px] text-muted-foreground">{book().title}</Text>
              </If>
              <Text class="text-[13px] text-muted-foreground">{book().author} · {languageName(book())}</Text>
            </View>
            <If when={genreOf(book())}>
              {genre => <Text class="text-[13px] font-semibold text-muted-foreground">{t(`gutenbergShelf.${genre()}`)}</Text>}
            </If>
            <Text class="text-[16px] leading-[25px] text-foreground">{book().intro}</Text>
            <Text class="text-[12px] text-muted-foreground">
              Project Gutenberg #{book().id} · EPUB · {fileSize(book().kib)}
            </Text>
          </SipDialog>
        )}
      </If>
    </View>
  );
}
