/**
 * [INPUT]: xiaowai 提供匹配依据和协作进度。assistantMarkdown 统一排版和链接。
 * [OUTPUT]: 按需展示本机推荐依据。确认后分析全文或摘录。汇总、成员回答和来源共用 Markdown。
 * [POS]: 小歪专属对话的尾部。用户明确提交前不调用云模型。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal, Text, View } from "nsh";
import { assistantBusy, assistantConfig, switchingSession } from "../store/assistant";
import { articleCoverage, cancelTeam, checkXiaowai, dismissItem, saveTeam, savingTask, startTeam, task, teamBusy, xiaowaiItem } from "../store/xiaowai";
import type { XiaowaiItem } from "../types";
import { t } from "../utils/i18n";
import { companionPrefs } from "../store/appStore";
import { AiArtifactMessage } from "./AiArtifactCard";
import { assistantTextStyles, prepareMessageLinks } from "./assistantMarkdown";
import { SipButton } from "./SipButton";

type OpenLink = (url: string, title?: string) => unknown;

function TeamMarkdown(props: { text: () => string; onLink: OpenLink }) {
  const prepared = computed(() => prepareMessageLinks(props.text(), false));
  const styles = computed(assistantTextStyles);
  return (
    <AiArtifactMessage markdown={() => prepared().markdown} selectable
      fontFamily={() => companionPrefs().assistantFont} styles={styles()} class="text-foreground"
      onLinkPress={({ url }) => {
        const link = prepared().links.get(url);
        void props.onLink(link?.rawUrl ?? url, link?.title);
      }} />
  );
}

export function XiaowaiPanel(props: { onLink: OpenLink; quickRead: () => void; open: () => void; maxWidth: () => number }) {
  type Detail = "sources" | "full" | "excerpt";
  const detail = signal<{ hit: XiaowaiItem; view: Detail } | null>(null);
  const workerJob = signal<string | undefined>(undefined);
  const workers = () => !!task() && workerJob() === task()?.jobId;
  const status = () => {
    const job = task();
    if (job?.stage === "synthesizing") return t("xiaowai.synthesis");
    return job?.progress ? t("xiaowai.reading", job.progress) : t("xiaowai.working");
  };
  const item = xiaowaiItem;
  const hasExcerpt = () => {
    const hit = item();
    return !!hit?.quote.trim() && hit.quote.trim() !== hit.title.trim();
  };
  const expanded = (view: Detail) => detail()?.hit === item() && detail()?.view === view;
  const confirming = () => expanded("full") || expanded("excerpt");
  const toggle = (view: Detail) => {
    const hit = item();
    detail.set(hit && !expanded(view) ? { hit, view } : null);
  };
  const canRecall = () => assistantConfig().learningHistoryEnabled !== false && !assistantConfig().privateSessions?.includes("0");
  const busy = () => switchingSession() || assistantBusy() || savingTask();
  const start = () => {
    const hit = item();
    const full = expanded("full");
    if (!hit || !canRecall() || !confirming() || (!full && !hasExcerpt()) || busy()) return;
    detail.set(null);
    if (full) {
      void startTeam(t("xiaowai.fullRequest", { title: hit.title }), "", {articleId:hit.articleId, title:hit.title});
    } else {
      void startTeam(t("xiaowai.request", { title: hit.title }), hit.quote);
    }
  };
  return (
    <View testID="xiaowai-panel" class="w-full gap-2" style={{ maxWidth: props.maxWidth() }}>
      <If when={!task() && canRecall() && !!item()}>
        <View testID="xiaowai-item" class="gap-2">
          <Text class="text-[13px] text-muted-foreground">{item()?.reason ?? ""}</Text>
          <Text class="text-[16px] font-semibold text-foreground">{item()?.title ?? ""}</Text>
          <If when={hasExcerpt() && !expanded("full")}>
            <Text testID="xiaowai-excerpt" class={`text-[14px] leading-[23px] text-foreground ${expanded("excerpt") ? "" : "line-clamp-4"}`}>{item()?.quote ?? ""}</Text>
          </If>
          <If when={!confirming()}>
            <View class="flex-row flex-wrap gap-2">
              <SipButton size="sm" testID="xiaowai-full" disabled={busy}
                label={t("xiaowai.full")} onPress={() => toggle("full")} />
              <SipButton size="sm" variant="secondary" testID="xiaowai-read" label={t("xiaowai.read")} onPress={() => { detail.set(null); props.open(); }} />
              <If when={hasExcerpt()}>
                <SipButton size="sm" variant="secondary" testID="xiaowai-check-source" disabled={busy}
                  label={t("xiaowai.check")} onPress={() => toggle("excerpt")} />
              </If>
              <If when={!!item()?.signals.length}>
                <SipButton size="sm" testID="xiaowai-why" variant="ghost"
                  label={() => expanded("sources") ? t("xiaowai.hide") : t("xiaowai.why")} onPress={() => toggle("sources")} />
              </If>
              <SipButton size="sm" testID="xiaowai-ignore" label={t("xiaowai.ignore")} variant="ghost"
                onPress={() => { detail.set(null); dismissItem(); }} />
            </View>
          </If>
          <If when={expanded("sources")}>
            <Text testID="xiaowai-evidence" class="text-[13px] leading-[21px] text-muted-foreground">{item()?.signals.join("\n") ?? ""}</Text>
          </If>
          <If when={confirming()}>
            <Text class="text-[14px] text-foreground">{expanded("full") ? t("xiaowai.fullPurpose") : t("xiaowai.purpose")}</Text>
            <Text testID="xiaowai-disclosure" class="text-[13px] leading-[21px] text-muted-foreground">{expanded("full") ? t("xiaowai.fullDisclosure") : t("xiaowai.disclosure")}</Text>
            <View class="flex-row flex-wrap gap-2">
              <SipButton size="sm" testID="xiaowai-confirm" label={t("xiaowai.confirm")} disabled={busy} onPress={start} />
              <SipButton size="sm" testID="xiaowai-back" variant="ghost" label={t("xiaowai.back")} onPress={() => detail.set(null)} />
            </View>
          </If>
        </View>
      </If>
      <If when={!task() && canRecall() && !item()}>
        <View class="flex-row flex-wrap gap-2 items-center justify-center">
          <SipButton size="sm" testID="xiaowai-check" variant="secondary" label={t("xiaowai.find")} onPress={() => void checkXiaowai(true)} />
          <SipButton size="sm" testID="xiaowai-quick" variant="secondary" label={t("assistant.quickFive")} disabled={busy} onPress={props.quickRead} />
        </View>
      </If>
      <If when={!!task()}>
        <View class="gap-2" testID="xiaowai-task">
          <Text class="text-[14px] font-semibold text-foreground line-clamp-3">{task()?.question ?? ""}</Text>
          <If when={teamBusy()}>
            <Text class="text-[13px] leading-[21px] text-muted-foreground">
              {status()}
            </Text>
          </If>
          <If when={!!task()?.error}>
            <Text class="text-[13px] leading-[21px] text-muted-foreground">{task()?.error ?? ""}</Text>
          </If>
          <If when={!!task()?.report}>
            <If when={!!task()?.report?.article}>
              <Text testID="xiaowai-coverage" class="text-[13px] text-muted-foreground">{articleCoverage(task()?.report)}</Text>
            </If>
            <View testID="xiaowai-answer" class="w-full min-w-0">
              <TeamMarkdown text={() => task()?.report?.answer ?? ""} onLink={props.onLink} />
            </View>
            <If when={!!task()?.report?.sources?.length}>
              <TeamMarkdown text={() => task()?.report?.sources?.join("\n\n") ?? ""} onLink={props.onLink} />
            </If>
            <If when={workers()}>
              <Each of={task()?.report?.workers ?? []} key="index">
                {(worker) => (
                  <View class="w-full min-w-0 gap-1 border-t border-border pt-3">
                    <Text class="font-semibold text-foreground">{worker().name}</Text>
                    <TeamMarkdown text={() => worker().answer} onLink={props.onLink} />
                  </View>
                )}
              </Each>
            </If>
          </If>
          <View class="flex-row flex-wrap gap-2">
            <If when={!!task()?.report}>
              <SipButton testID="xiaowai-save" size="sm" label={t("xiaowai.save")} disabled={busy} onPress={() => void saveTeam()} />
              <SipButton testID="xiaowai-workers" size="sm" variant="secondary" label={() => workers() ? t("xiaowai.foldWorkers") : t("xiaowai.workers")}
                onPress={() => workerJob.set(workers() ? undefined : task()?.jobId)} />
            </If>
            <If when={!!task()?.error}>
              <SipButton testID="xiaowai-retry" size="sm" label={t("xiaowai.retry")} disabled={busy} onPress={() => void startTeam(task()?.question ?? "", task()?.context, task()?.article)} />
            </If>
            <SipButton testID="xiaowai-cancel" size="sm" variant="ghost" disabled={savingTask}
              label={() => teamBusy() ? t("xiaowai.cancel") : t("xiaowai.close")} onPress={cancelTeam} />
          </View>
        </View>
      </If>
    </View>
  );
}
