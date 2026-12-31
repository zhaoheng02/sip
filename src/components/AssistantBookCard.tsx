/**
 * [INPUT]: shelfHost 提供想读操作。原生核准的书卡、当前书架、当前划线和公版下载回执。
 * [OUTPUT]: 显示可读状态，按书号下载，展开依据，回到原文或找其他版本。
 * [POS]: 只负责书卡。沿用 LearningAssistantView 的返回栈与知识本定位。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal, Text, View, openUrl } from "nsh";
import { desk, word } from "../shelfHost";
import { localKey, privateKey, planValues } from "../shelfPlan";
import { sipApi } from "../api/client";
import { books, reloadBooks, weReadBooks } from "../store/bookStore";
import { highlightById } from "../store/knowledge";
import { notify } from "../store/appStore";
import type { AssistantPickCard } from "../types";
import { publicBook, readingSample } from "../utils/bookAdvice";
import { gutenbergOnShelf } from "../utils/gutenbergShelf";
import { t } from "../utils/i18n";
import { SipButton } from "./SipButton";

const pending = signal("");
const imported = computed(() => gutenbergOnShelf(books()));
export function AssistantBookCard(p: {
  card: AssistantPickCard;
  open: (card: AssistantPickCard) => unknown;
  link: (url: string) => unknown;
  personal: () => boolean;
}) {
  const card = p.card;
  const show = signal(false);
  if (card.sourceId === "lookup")
    return (
      <View class="gap-2 rounded-xl bg-secondary p-3">
        <Text class="text-[13px] text-muted-foreground">{t("bookAdvice.unverified")}</Text>
        <Text class="text-[16px] font-semibold text-foreground">{card.title}</Text>
        <View class="flex-row">
          <SipButton
            size="sm"
            label={t("bookAdvice.find")}
            onPress={() => p.open({ ...card, actionKind: "advice_versions" })}
          />
        </View>
      </View>
    );
  const book = card.sourceId === "public" ? publicBook(card.id.replace(/^gutenberg:/, "")) : undefined;
  const sample = book && readingSample(book.id);
  const local = computed(() => {
    const id = book ? imported().get(book.id) : card.id;
    return books().find((b) => b.id === id);
  });
  const excerpt = () =>
    card.sourceId === "excerpt" && p.personal() && weReadBooks().some((b) => "excerpt:" + b.bookId === card.id);
  const key = () => {
    const file = local();
    return file ? localKey(file.id, file.fileHash) : excerpt() ? privateKey(card.id.replace(/^excerpt:/, "")) : "";
  };
  const wanted = () => !!planValues()["want:" + key()];
  async function queue() {
    const id = key();
    if (!id || desk.busy()) return;
    if (!(await desk.queue([id], wanted()))) notify(desk.error() || word("again"), "error");
  }
  const trace = computed(() => (p.personal() && card.reasonSubject ? highlightById(card.reasonSubject) : undefined));
  const status = () => {
    const b = local();
    if (b)
      return [b.format.toUpperCase(), b.language, b.currentChapter, Math.round(b.progressFraction * 100) + "%"]
        .filter(Boolean)
        .join(" · ");
    if (book) return "Project Gutenberg · " + book.language.toUpperCase() + " · EPUB 3 · " + book.kib + " KB";
    return t(card.sourceId === "excerpt" ? "bookAdvice.notes" : "bookAdvice.missing");
  };
  const versions = () => p.open({ ...card, actionKind: "advice_versions" });
  async function access() {
    const b = local();
    if (b) return p.open({ ...card, id: b.id, isExternal: false, actionKind: null });
    if (!book || pending()) return;
    pending.set(book.id);
    try {
      const result = await sipApi.gutenbergDownload(book.id, book.title, book.author);
      await reloadBooks();
      notify(t("gutenbergShelf.added", { title: result.book.title }));
    } catch (e) {
      notify(t("gutenbergShelf.failed", { error: String(e) }), "error");
    } finally {
      pending.set("");
    }
  }
  return (
    <View class="gap-2 rounded-xl bg-secondary p-3" testID={"advice-" + card.id}>
      <Text class="text-[16px] font-semibold text-foreground">{card.titleZh || card.title}</Text>
      <Text class="text-[13px] text-muted-foreground">{[card.sourceName, status()].filter(Boolean).join(" · ")}</Text>
      {book ? <Text class="text-[14px] text-foreground">{book.intro}</Text> : null}
      <View class="flex-row items-center flex-wrap gap-2">
        {excerpt() ? (
          <SipButton
            size="sm"
            variant="primary"
            label={t("bookAdvice.excerpts")}
            onPress={() => p.open({ ...card, actionKind: "advice_notes" })}
          />
        ) : null}
        {local() || book ? (
          <SipButton
            size="sm"
            variant="primary"
            onPress={access}
            label={() =>
              local()
                ? t(
                    local()?.syncStatus === "cloud_only"
                      ? "bookAdvice.cloud"
                      : local()?.progressFraction
                        ? "bookAdvice.resume"
                        : "bookAdvice.read",
                  )
                : t("bookAdvice.add")
            }
            loading={() => !!book && pending() === book.id}
            disabled={() => !local() && !!pending()}
          />
        ) : null}
        {book ? (
          <SipButton
            size="sm"
            label={t("bookAdvice.online")}
            onPress={() => openUrl("https://www.gutenberg.org/ebooks/" + book.id)}
          />
        ) : null}
        {key() ? (
          <SipButton
            size="sm"
            label={() => word(wanted() ? "skip" : "next")}
            testID={"advice-want-" + card.id}
            disabled={() => desk.busy()}
            onPress={queue}
          />
        ) : null}
        {sample ? (
          <SipButton
            size="sm"
            label={t("bookAdvice.sample") + " · " + sample.title}
            onPress={() => openUrl(sample.url)}
          />
        ) : null}
        <SipButton size="sm" label={t("bookAdvice.versions")} onPress={versions} />
        {trace() ? (
          <SipButton size="sm" variant="ghost" label={t("bookAdvice.why")} onPress={() => show.set(!show())} />
        ) : null}
      </View>
      {show() && trace() ? (
        <View class="gap-1">
          <Text class="text-[13px] text-muted-foreground">{trace()?.sourceTitle}</Text>
          <Text class="text-[14px] text-foreground">{trace()?.quoteOrig}</Text>
          {trace()?.note ? (
            <Text class="text-[14px] text-foreground">
              {t("bookAdvice.note")} · {trace()?.note}
            </Text>
          ) : null}
          <View class="flex-row">
            <SipButton
              size="sm"
              label={t("bookAdvice.source")}
              onPress={() => {
                const current = trace();
                if (current) p.link("sip://open/highlight/" + encodeURIComponent(current.id));
              }}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
