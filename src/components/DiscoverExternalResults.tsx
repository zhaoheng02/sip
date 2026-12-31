/**
 * [INPUT]: DiscoverBooksPanel 提供失败的 OPDS 和插件请求。sipApi 提供插件登录入口。
 * [OUTPUT]: ExternalBookResultsSection 按书库重试或引导登录。ExternalSearchBucket 标记当前来源。
 * [POS]: 错误独立于作品列表。成功结果由 BookEditionResults 合并显示。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Text, View } from "nsh";
import { sipApi } from "../api/client";
import { notify } from "../store/appStore";
import { openPluginManager } from "../store/bookStore";
import type { ExternalBookCandidate } from "../types";
import { Terminal } from "./Icons";
import { SipButton } from "./SipButton";

export interface ExternalSearchBucket {
  key: string; // "plugin:<id>" | "opds:<id>"
  id: string;
  kind: "plugin" | "opds";
  name: string;
  accountScoped?: boolean;
  phase: "idle" | "pending" | "done" | "failed";
  results: ExternalBookCandidate[];
  authRequired?: boolean;
  error?: string;
}

export function ExternalBookResultsSection(props: {
  buckets: () => ExternalSearchBucket[];
  onRetryBucket: (bucket: ExternalSearchBucket) => void;
}) {
  return (
    <View class="gap-2">
      <Each of={props.buckets()}>
        {(bucket) => (
          <View class="gap-2">
            <Text class="text-[13px] font-semibold text-foreground">{bucket().name}</Text>
            <If when={bucket().phase !== "pending" && Boolean(bucket().authRequired)}>
              <View class="rounded-2xl border border-border bg-muted p-4 flex-row items-center justify-between gap-3 flex-wrap">
                <View class="flex-1 min-w-[200px] gap-0.5">
                  <Text class="text-[12.5px] font-medium text-foreground">
                    「{bucket().name}」需要登录后才能检索
                  </Text>
                  <Text class="text-[11.5px] text-muted-foreground">
                    {bucket().error || "请先在系统终端完成账号认证，再重新搜索。"}
                  </Text>
                </View>
                <View class="flex-row items-center gap-2">
                  <SipButton
                    label="终端登录"
                    icon={Terminal}
                    size="xs"
                    variant="primary"
                    onPress={async () => {
                      try {
                        await sipApi.openBookPluginLoginTerminal(bucket().id);
                        notify("已打开终端，请按提示完成登录");
                      } catch (e) {
                        notify(String(e), "error");
                      }
                    }}
                  />
                  <SipButton
                    label="管理插件"
                    size="xs"
                    variant="secondary"
                    onPress={() => openPluginManager()}
                  />
                </View>
              </View>
            </If>

            <If
              when={
                bucket().phase === "failed" && !bucket().authRequired
              }
            >
              <View class="rounded-2xl border border-border bg-card p-4 flex-row items-center justify-between gap-3">
                <Text class="text-[12px] text-[#B91C1C] dark:text-[#F87171] flex-1">
                  {bucket().error || "检索失败，请检查插件或网络状态"}
                </Text>
                <SipButton
                  label="重试"
                  size="xs"
                  variant="secondary"
                  onPress={() => props.onRetryBucket(bucket())}
                />
              </View>
            </If>


          </View>
        )}
      </Each>
    </View>
  );
}
