/**
 * [INPUT]: `calls` getter returning `AssistantToolCall[]` on an assistant message.
 * [OUTPUT]: `AssistantToolCallsBar` collapsed single-line progressive disclosure trigger expanding into a calm, JSON-free step list with quiet self-recovery handling.
 * [POS]: Mounted inside `AssistantConversation` above assistant prose so built-in and external MCP tool calls stay unobtrusive until inspected.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal, Text, View } from "nsh";
import type { AssistantToolCall } from "../types";
import {
  annotateToolCalls,
  cleanToolSummary,
  humanizeToolLabel,
  summarizeToolCallsHeader,
} from "../utils/toolCallDisplay";
import { AlertCircle, Check, ChevronDown, ChevronRight, Ico, RefreshCw } from "./Icons";

export interface AssistantToolCallsBarProps {
  calls: () => AssistantToolCall[];
}

export function AssistantToolCallsBar(props: AssistantToolCallsBarProps) {
  const expanded = signal(false);
  const header = () => summarizeToolCallsHeader(props.calls());

  return (
    <If when={props.calls().length > 0}>
      <View testID="assistant-tool-calls-bar" class="gap-1.5 self-start max-w-full">
        <View
          role="button"
          testID="assistant-tool-calls-toggle"
          accessibilityLabel={header().text}
          onPress={() => expanded.set(!expanded())}
          style={{ cursor: "pointer" }}
          class="flex-row items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-secondary/60 active:opacity-75 self-start"
        >
          <Ico
            icon={header().failedCount > 0 ? AlertCircle : Check}
            size={12}
            class={
              header().failedCount > 0
                ? "text-amber-600/85 dark:text-amber-400/85"
                : "text-emerald-600 dark:text-emerald-400"
            }
          />
          <Text class="text-[11.5px] text-muted-foreground">
            {header().text}
          </Text>
          <Ico
            icon={expanded() ? ChevronDown : ChevronRight}
            size={12}
            class="text-muted-foreground/80"
          />
        </View>

        <If when={expanded()}>
          <View
            testID="assistant-tool-calls-list"
            class="rounded-lg bg-secondary/45 border border-border/60 px-3 py-2 gap-1.5"
          >
            {annotateToolCalls(props.calls()).map((tc) => {
              const title = humanizeToolLabel(tc.tool, tc.label);
              const rawDetail = cleanToolSummary(tc.summary, tc.ok);
              const detail = tc.ok
                ? rawDetail && rawDetail !== tc.label && rawDetail !== title
                  ? rawDetail
                  : ""
                : tc.recovered
                  ? "已换方式重试"
                  : rawDetail || "已跳过";
              const icon = tc.ok ? Check : tc.recovered ? RefreshCw : AlertCircle;
              const iconClass = tc.ok
                ? "text-emerald-600 dark:text-emerald-400"
                : tc.recovered
                  ? "text-muted-foreground/75"
                  : "text-amber-600/85 dark:text-amber-400/85";
              const textClass =
                !tc.ok && tc.recovered
                  ? "text-[11.5px] leading-[17px] text-muted-foreground/85 flex-1"
                  : "text-[11.5px] leading-[17px] text-muted-foreground flex-1";
              return (
                <View class="flex-row items-start gap-1.5">
                  <View class="pt-0.5" style={{ flexShrink: 0 }}>
                    <Ico icon={icon} size={11} class={iconClass} />
                  </View>
                  <Text class={textClass}>
                    {detail ? `${title} · ${detail}` : title}
                  </Text>
                </View>
              );
            })}
          </View>
        </If>
      </View>
    </If>
  );
}
