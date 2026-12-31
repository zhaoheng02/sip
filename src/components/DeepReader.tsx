/**
 * [INPUT]: 精读 Markdown、当前单集和朗读设置。复用共享 sipTts 控制器与 GlobalMiniPlayer 纯悬浮播控条。
 * [OUTPUT]: 只高亮当前加载、播放或暂停的短句。DeepReader 逐句朗读与高亮，离开时仅解绑回调不中断朗读，返回时自动重连并滚动到当前句。readSentences 提取可朗读文本，resumeLine 恢复持久化进度。
 * [POS]: 仅在精读面板朗读时挂载，与 GlobalMiniPlayer 协同实现跨页持续朗读与高亮同步。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, colorScheme, effect, List, type ListRef, Text, View } from "nsh";
import { companionPrefs } from "../store/appStore";
import { resolveFontFamily } from "../utils/fonts";
import { speechHighlight, resolveActiveTtsProfile } from "../utils/ttsCatalog";
import { sipTts, type TtsOwnerCallbacks, type TtsSessionActions } from "../utils/ttsController";
import {
  chunkingForEngine,
  cleanMarkdownForSpeech,
  getSavedTtsIndex,
  speechFingerprint,
  splitSpeechSentences,
} from "../utils/ttsText";
import { ArrowLeft, Ico } from "./Icons";
import { wordCardVisible } from "./WordCard";

export function readSentences(markdown: string): string[] {
  const cleaned = cleanMarkdownForSpeech(markdown);
  const { maxLength, clauses } = chunkingForEngine(resolveActiveTtsProfile().engine);
  return splitSpeechSentences(cleaned, { maxLength, clauses });
}

export function resumeLine(id: string, lines: string[]): number {
  if (!lines.length) return 0;
  const fp = speechFingerprint(lines.join("\n"));
  return getSavedTtsIndex(`deep:${id}`, fp, lines.length);
}

export function DeepReader(p: {
  id: string;
  lines: string[];
  meta?: { title: string; subtitle?: string; cover?: string | null };
  close: () => void;
}) {
  const ownerId = `deep:${p.id}`;
  const lines = p.lines;
  const fp = speechFingerprint(lines.join("\n"));
  const startIndex = resumeLine(p.id, lines);
  let list: ListRef | undefined;
  let visibleRange: { min: number; max: number } | null = null;
  let attached = false;

  function scrollToSentence(idx: number, force = false) {
    if (
      !force &&
      visibleRange &&
      ((visibleRange.min === visibleRange.max && idx === visibleRange.min) ||
        (idx >= visibleRange.min + 1 && idx <= visibleRange.max - 1))
    ) {
      return;
    }
    list?.scrollToIndex({ index: idx, viewPosition: 0.35, animated: true });
  }

  const callbacks: TtsOwnerCallbacks = {
    onSegment: (_, i) => {
      if (sipTts.follow()) scrollToSentence(i);
    },
  };

  const actions: TtsSessionActions = {
    onLocate: () => scrollToSentence(sipTts.isOwner(ownerId) ? sipTts.index() : startIndex, true),
    onRestart: () => sipTts.playIndex(0),
    isViewingSource: () => true,
  };

  function startSession(idx: number) {
    sipTts.start({
      ownerId,
      items: lines.map((text) => ({ text })),
      index: idx,
      progressKey: ownerId,
      fingerprint: fp,
      meta: {
        kind: "deep",
        episodeId: p.id,
        title: p.meta?.title || "精读朗读",
        subtitle: p.meta?.subtitle || "深度精读",
        cover: p.meta?.cover ?? null,
      },
      callbacks,
      actions,
    });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (sipTts.isOwner(ownerId) && sipTts.state() !== "idle") {
    sipTts.attachCallbacks(ownerId, callbacks, actions);
    attached = true;
    const cur = sipTts.index();
    timer = setTimeout(() => scrollToSentence(cur), 0);
  } else {
    timer = setTimeout(() => {
      startSession(startIndex);
      attached = true;
    }, 0);
  }

  cleanup(() => {
    if (timer !== undefined) clearTimeout(timer);
    sipTts.detachCallbacks(ownerId);
  });

  effect(() => {
    const isOwner = sipTts.isOwner(ownerId);
    if (attached && !isOwner) {
      p.close();
    }
  });

  effect(() => {
    if (wordCardVisible() && sipTts.isOwner(ownerId)) {
      sipTts.pause();
    }
  });

  const activeIndex = () =>
    speechHighlight() &&
    sipTts.isOwner(ownerId) &&
    (sipTts.state() === "playing" || sipTts.state() === "paused" || sipTts.state() === "loading")
      ? sipTts.index()
      : -1;

  return (
    <View class="flex-1" testID="read-panel">
      <View class="px-3 py-2 border-b border-border bg-card/95 flex-row items-center justify-between gap-2">
        <View
          role="button"
          testID="deep-read-back"
          accessibilityLabel="返回精读全文"
          style={{ cursor: "pointer" }}
          class="flex-row items-center gap-1 rounded-md px-2 h-7 hover:bg-accent active:opacity-75"
          onPress={() => p.close()}
        >
          <Ico icon={ArrowLeft} size={13.5} class="text-muted-foreground" />
          <Text class="text-[12px] font-medium text-foreground">返回精读全文</Text>
        </View>
        <Text class="text-[11px] text-muted-foreground">点任意一句跳转朗读</Text>
      </View>
      <List
        ref={(r: ListRef) => {
          list = r;
        }}
        class="flex-1"
        each={lines}
        estimatedItemSize={78}
        keyExtractor={(_, i) => String(i)}
        initialScrollIndex={sipTts.isOwner(ownerId) ? sipTts.index() : startIndex}
        onViewableItemsChange={(info) => {
          const items = info.viewableItems;
          if (!items || items.length === 0) return;
          let min = Number.POSITIVE_INFINITY;
          let max = -1;
          for (const item of items) {
            if (typeof item.index === "number") {
              if (item.index < min) min = item.index;
              if (item.index > max) max = item.index;
            }
          }
          if (max >= 0) visibleRange = { min, max };
        }}
      >
        {(line, i) => (
          <View
            testID={"read-line-" + i()}
            style={{ cursor: "pointer" }}
            class="px-4 py-0.5"
            role="button"
            onPress={() => {
              if (sipTts.isOwner(ownerId)) {
                sipTts.playIndex(i());
              } else {
                startSession(i());
                attached = true;
              }
            }}
          >
            <View
              class="rounded-lg px-3 py-2 hover:bg-accent active:opacity-80"
            >
              <Text
                class="text-foreground"
                style={{
                  fontSize: companionPrefs().readFontSize,
                  fontFamily: resolveFontFamily(companionPrefs().readFont),
                  lineHeight: Math.round(
                    companionPrefs().readFontSize * companionPrefs().readLineHeight
                  ),
                  ...(activeIndex() === i()
                    ? {
                        textDecorationLine: "underline" as const,
                        textDecorationStyle: "solid" as const,
                        textDecorationColor: colorScheme() === "dark" ? "#FFA45C" : "#E96F1A",
                        textDecorationThickness: 2,
                      }
                    : {}),
                }}
              >
                {line()}
              </Text>
            </View>
          </View>
        )}
      </List>
    </View>
  );
}
