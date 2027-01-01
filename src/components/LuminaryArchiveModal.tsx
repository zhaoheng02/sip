/**
 * [INPUT]: depends on nsh primitives (computed, effect, openUrl, Scroll, signal, Text, View), SipDialog, SipButton, DiscoverPrimitives (DiscoverFilterInput), Icons, i18n, appStore (openSingleUrlInReader)
 * [OUTPUT]: exports LuminaryArchiveContentModal — clean editorial SipDialog modal for viewing cached/live Chinese deep-read Markdown articles and searchable timestamped video transcripts
 * [POS]: Overlay reader modal invoked from LuminaryArchiveMediaPanel
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, effect, openUrl, Scroll, signal, Text, View } from "nsh";
import { openSingleUrlInReader } from "../store/appStore";
import type { LuminaryArchiveContent } from "../types";
import { t } from "../utils/i18n";
import { DiscoverFilterInput } from "./DiscoverPrimitives";
import { ExternalLink, Ico, Play, X } from "./Icons";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";

function formatTimestamp(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "";
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function appendYouTubeTimestamp(url: string, sec: number): string {
  if (sec <= 0 || !url) return url;
  if (/youtube\.com\/watch|youtu\.be\//i.test(url)) {
    return url.includes("?") ? `${url}&t=${sec}s` : `${url}?t=${sec}s`;
  }
  return url;
}

interface MarkdownBlock {
  kind: "h1" | "h2" | "h3" | "quote" | "li" | "p";
  text: string;
}

function parseSimpleMarkdown(md: string): MarkdownBlock[] {
  const lines = md.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let para: string[] = [];

  const flush = () => {
    const joined = para.join(" ").trim();
    if (joined) {
      blocks.push({ kind: "p", text: joined.replace(/\*\*(.+?)\*\*/g, "$1") });
    }
    para = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith("### ")) {
      flush();
      blocks.push({ kind: "h3", text: line.slice(4).trim() });
    } else if (line.startsWith("## ")) {
      flush();
      blocks.push({ kind: "h2", text: line.slice(3).trim() });
    } else if (line.startsWith("# ")) {
      flush();
      blocks.push({ kind: "h1", text: line.slice(2).trim() });
    } else if (line.startsWith("> ")) {
      flush();
      blocks.push({ kind: "quote", text: line.slice(2).trim().replace(/\*\*(.+?)\*\*/g, "$1") });
    } else if (line.startsWith("- ") || line.startsWith("* ")) {
      flush();
      blocks.push({ kind: "li", text: line.slice(2).trim().replace(/\*\*(.+?)\*\*/g, "$1") });
    } else {
      para.push(line);
    }
  }
  flush();
  return blocks;
}

export function LuminaryArchiveContentModal(props: {
  open: () => boolean;
  loading: () => boolean;
  error: () => string | null;
  content: () => LuminaryArchiveContent | null;
  onClose: () => void;
}) {
  const filterQuery = signal("");

  effect(() => {
    if (!props.open()) {
      queueMicrotask(() => filterQuery.set(""));
    }
  });

  const filteredSegments = computed(() => {
    const segs = props.content()?.segments ?? [];
    const q = filterQuery().trim().toLowerCase();
    if (!q) return segs.slice(0, 400);
    return segs.filter((s) => s.text.toLowerCase().includes(q)).slice(0, 400);
  });

  const markdownBlocks = computed(() => {
    const md = props.content()?.markdown ?? "";
    if (!md) return [];
    return parseSimpleMarkdown(md);
  });

  const displayTitle = () => {
    const c = props.content();
    if (!c) return "";
    return c.titleZh || c.title;
  };

  return (
    <SipDialog
      open={props.open}
      onClose={props.onClose}
      maxWidth={820}
    >
      <View testID="luminary-archive-modal" class="gap-4 p-6" style={{ maxHeight: 740 }}>
        {/* Header */}
        <View class="flex-row items-start justify-between gap-4 border-b border-border/70 pb-3">
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-[19px] font-semibold text-foreground leading-snug">
              {props.loading()
                ? "加载中…"
                : displayTitle() || t("luminaries.archiveReadTranscript")}
            </Text>
            <If when={Boolean(props.content()?.titleZh && props.content()?.title)}>
              <Text class="text-[12px] text-muted-foreground line-clamp-1">
                {props.content()?.title}
              </Text>
            </If>
          </View>
          <View class="flex-row items-center gap-1.5">
            <If when={props.content()?.mode === "deepread" && Boolean(props.content()?.sourceUrl)}>
              <SipButton
                size="xs"
                variant="secondary"
                icon={ExternalLink}
                label={() => t("luminaries.openInSipReader")}
                onPress={() => {
                  const src = props.content()?.sourceUrl;
                  if (src) {
                    const pageUrl = src.replace(/\/index\.md$/i, "/");
                    props.onClose();
                    void openSingleUrlInReader(pageUrl);
                  }
                }}
              />
            </If>
            <If when={Boolean(props.content()?.videoUrl)}>
              <SipButton
                size="xs"
                variant="ghost"
                icon={Play}
                label={() => t("luminaries.openOriginalVideo")}
                onPress={() => {
                  const vu = props.content()?.videoUrl;
                  if (vu) void openUrl(vu);
                }}
              />
            </If>
            <View
              testID="luminary-archive-modal-close"
              role="button"
              accessibilityLabel="关闭"
              onPress={props.onClose}
              style={{ width: 28, height: 28, cursor: "pointer" }}
              class="rounded-lg items-center justify-center hover:bg-accent active:opacity-75"
            >
              <Ico icon={X} size={15} class="text-muted-foreground" />
            </View>
          </View>
        </View>

        {/* Transcript filter bar */}
        <If when={!props.loading() && props.content()?.mode === "transcript"}>
          <View class="flex-row items-center gap-3">
            <View class="flex-1">
              <DiscoverFilterInput
                value={filterQuery}
                onChange={filterQuery.set}
                placeholder={t("luminaries.transcriptSearchPlaceholder")}
              />
            </View>
            <Text class="text-[11.5px] tabular-nums text-muted-foreground">
              {filteredSegments().length} / {props.content()?.segments?.length ?? 0}
            </Text>
          </View>
        </If>

        {/* Body */}
        <Scroll class="flex-1 min-h-0" style={{ maxHeight: 540 }}>
          <View class="gap-3 pr-2 pb-4">
            <If when={props.loading()}>
              <View class="py-12 items-center">
                <Text class="text-[13px] text-muted-foreground">加载中…</Text>
              </View>
            </If>

            <If when={!props.loading() && Boolean(props.error())}>
              <View class="py-10 items-center gap-2">
                <Text class="text-[13px] text-muted-foreground">{props.error()}</Text>
              </View>
            </If>

            <If when={!props.loading() && !props.error() && props.content()?.mode === "deepread"}>
              <View class="gap-3.5">
                <Each of={markdownBlocks()}>
                  {(blk) => (
                    <If
                      when={blk().kind === "h1" || blk().kind === "h2" || blk().kind === "h3"}
                      else={
                        <If
                          when={blk().kind === "quote"}
                          else={
                            <If
                              when={blk().kind === "li"}
                              else={
                                <Text class="text-[14.5px] leading-[1.82] text-foreground/90">
                                  {blk().text}
                                </Text>
                              }
                            >
                              <View class="flex-row gap-2 pl-2">
                                <Text class="text-[14px] text-muted-foreground">·</Text>
                                <Text class="flex-1 text-[13.5px] leading-[1.7] text-foreground/85">
                                  {blk().text}
                                </Text>
                              </View>
                            </If>
                          }
                        >
                          <View class="rounded-xl bg-muted/55 px-4 py-3">
                            <Text class="text-[13.5px] leading-[1.7] text-muted-foreground">
                              {blk().text}
                            </Text>
                          </View>
                        </If>
                      }
                    >
                      <Text
                        class={
                          blk().kind === "h1"
                            ? "text-[20px] font-semibold text-foreground pt-2"
                            : blk().kind === "h2"
                              ? "text-[17px] font-semibold text-foreground pt-3"
                              : "text-[15px] font-semibold text-foreground pt-2"
                        }
                      >
                        {blk().text}
                      </Text>
                    </If>
                  )}
                </Each>
              </View>
            </If>

            <If when={!props.loading() && !props.error() && props.content()?.mode === "transcript"}>
              <View class="gap-1.5">
                <Each of={filteredSegments()}>
                  {(seg) => (
                    <View
                      role="button"
                      onPress={() => {
                        const vu = props.content()?.videoUrl;
                        if (vu && seg().sec >= 0) {
                          void openUrl(appendYouTubeTimestamp(vu, seg().sec));
                        }
                      }}
                      style={{ cursor: seg().sec >= 0 ? "pointer" : "default" }}
                      class="flex-row items-start gap-3 rounded-lg px-2.5 py-1.5 hover:bg-accent/60 active:opacity-75"
                    >
                      <If when={seg().sec >= 0}>
                        <Text
                          class="text-[11.5px] tabular-nums font-medium text-sip-accent pt-0.5"
                          style={{ width: 54, flexShrink: 0 }}
                        >
                          {formatTimestamp(seg().sec)}
                        </Text>
                      </If>
                      <Text class="flex-1 text-[13.5px] leading-[1.68] text-foreground/90">
                        {seg().text}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </Scroll>
      </View>
    </SipDialog>
  );
}
