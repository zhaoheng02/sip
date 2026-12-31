/**
 * [INPUT]: depends on nsh primitives (effect, signal, Text, View), nsh/base (Input), sipApi, appStore (sipSettings), SocialConfigStatus, SipButton, and Icons
 * [OUTPUT]: 保留极致了数据 API 和自定义桥接设置；已移除桌面端微信公众平台扫码登录。
 * [POS]: Rendered inside SettingsSocialPanel when activeTab === "wechat"
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { effect, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { sipApi } from "../api/client";
import { sipSettings } from "../store/appStore";
import type { SocialConfigStatus } from "../types";
import { Check, Ico, Link2, RefreshCw } from "./Icons";
import { SipButton } from "./SipButton";

const BRIDGE_PRESETS = [
  { label: "仅默认公共源（清空自定义）", url: "" },
  { label: "本地 we-mp-rss (8001)", url: "http://127.0.0.1:8001" },
  { label: "本地 wewe-rss (4000)", url: "http://127.0.0.1:4000" },
];

export function SocialWechatTab(props: {
  cfg: () => SocialConfigStatus | null;
  saving: () => boolean;
  testingPlatform: () => string;
  testResults: () => Record<string, { ok: boolean; text: string }>;
  onRunDajialaTest: () => void;
  onSavePatch: (
    patch: Parameters<typeof sipApi.saveSocialConfig>[0],
    label: string,
  ) => Promise<void>;
}) {
  const bridgeUrl = signal(
    props.cfg()?.wechatBridgeBaseUrl ?? sipSettings().wechatBridgeBaseUrl ?? "",
  );
  const touched = signal(false);
  const dajialaKey = signal("");
  const dajialaVerifycode = signal("");

  effect(() => {
    const c = props.cfg();
    if (c && !touched() && typeof c.wechatBridgeBaseUrl === "string") {
      bridgeUrl.set(c.wechatBridgeBaseUrl);
    }
  });

  const dajialaConfigured = () => Boolean(props.cfg()?.wechatDajialaConfigured);
  const dajialaTestRes = () => props.testResults().wechat_dajiala ?? null;

  return (
    <View class="flex-col gap-4">
      {/* Track 3: Dajiala Reliable API Fallback Card */}
      <View class="flex-col gap-3 rounded-xl border border-border bg-card p-4">
        <View class="flex-row items-center gap-2">
          <Text class="text-[14px] font-semibold text-foreground">
            极致了数据 API
          </Text>
          <View
            class={
              dajialaConfigured()
                ? "rounded-full bg-emerald-500/12 px-2 py-0.5"
                : "rounded-full bg-muted px-2 py-0.5"
            }
          >
            <Text
              class={
                dajialaConfigured()
                  ? "text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
                  : "text-[11px] text-muted-foreground"
              }
            >
              {dajialaConfigured()
                ? `已配置（${props.cfg()?.wechatDajialaMask || "已保存"}）`
                : "未配置"}
            </Text>
          </View>
        </View>
        <Text class="text-[12px] leading-[1.6] text-muted-foreground">
          已配置时可通过极致了拉取文章列表（约 ¥0.14/次）。批量刷新间隔 4 小时，查询余额免费。
        </Text>

        <View class="flex-row items-center gap-2">
          <Input
            testID="wechat-dajiala-key-input"
            value={dajialaKey()}
            onChange={(e) => dajialaKey.set(e.value)}
            placeholder={
              dajialaConfigured()
                ? "已保存 Key（输入新值覆盖）"
                : "粘贴极致了 API Key…"
            }
            onSubmit={() => {
              if (!dajialaKey().trim()) return;
              void props.onSavePatch(
                {
                  wechatDajialaKey: dajialaKey().trim(),
                  ...(dajialaVerifycode().trim()
                    ? { wechatDajialaVerifycode: dajialaVerifycode().trim() }
                    : {}),
                },
                "极致了 API Key",
              );
              dajialaKey.set("");
            }}
            class="flex-1 text-foreground"
          />
          <Input
            testID="wechat-dajiala-vc-input"
            value={dajialaVerifycode()}
            onChange={(e) => dajialaVerifycode.set(e.value)}
            placeholder="附加码（未设置可留空）"
            class="text-foreground"
            style={{ width: 170 }}
          />
        </View>

        <View class="flex-row flex-wrap items-center gap-2">
          <SipButton
            testID="wechat-dajiala-save-btn"
            size="sm"
            variant="primary"
            icon={Check}
            label="保存 Key"
            loadingLabel="保存中…"
            loading={() => props.saving()}
            disabled={() => !dajialaKey().trim() && !dajialaVerifycode().trim()}
            onPress={() => {
              const patch: Parameters<typeof sipApi.saveSocialConfig>[0] = {};
              if (dajialaKey().trim()) patch.wechatDajialaKey = dajialaKey().trim();
              if (dajialaVerifycode().trim()) {
                patch.wechatDajialaVerifycode = dajialaVerifycode().trim();
              }
              void props.onSavePatch(patch, "极致了 API 配置").then(() => {
                dajialaKey.set("");
                dajialaVerifycode.set("");
                props.onRunDajialaTest();
              });
            }}
          />
          <SipButton
            testID="wechat-dajiala-test-btn"
            size="sm"
            variant="secondary"
            icon={RefreshCw}
            label="免费查余额 / 测试"
            loadingLabel="查询中…"
            loading={() => props.testingPlatform() === "wechat_dajiala"}
            onPress={props.onRunDajialaTest}
          />
          <If when={dajialaConfigured()}>
            <SipButton
              size="sm"
              variant="secondary"
              label="清除 Key"
              onPress={() =>
                void props.onSavePatch(
                  { wechatDajialaKey: "", wechatDajialaVerifycode: "" },
                  "已清除极致了 Key",
                )
              }
            />
          </If>
        </View>

        <If when={Boolean(dajialaTestRes())}>
          <View
            class={
              dajialaTestRes()?.ok
                ? "rounded-lg border border-emerald-200/80 dark:border-emerald-800/50 bg-emerald-50/70 dark:bg-emerald-950/30 px-3 py-2"
                : "rounded-lg border border-rose-200/80 dark:border-rose-800/50 bg-rose-50/70 dark:bg-rose-950/30 px-3 py-2"
            }
          >
            <Text
              class={
                dajialaTestRes()?.ok
                  ? "text-[12px] text-emerald-800 dark:text-emerald-200"
                  : "text-[12px] text-rose-800 dark:text-rose-200"
              }
            >
              {dajialaTestRes()?.text}
            </Text>
          </View>
        </If>
      </View>

      {/* Track 1: Optional Bridge RSS URL Card */}
      <View class="flex-col gap-3 rounded-xl border border-border bg-card p-4">
        <View class="flex-col gap-1">
          <View class="flex-row items-center gap-1.5">
            <Ico icon={Link2} size={14} class="text-muted-foreground" />
            <Text class="text-[13.5px] font-semibold text-foreground">
              自定义公众号 RSS 桥接地址（可选）
            </Text>
          </View>
          <Text class="text-[12px] leading-[1.6] text-muted-foreground">
            粘贴 mp.weixin.qq.com/s/... 文章链接订阅时，优先匹配免费精选库与自建桥接服务（兼容 we-mp-rss / wewe-rss），支持
            {" `{num}` / `{biz}` / `{id}` "}占位符。
          </Text>
        </View>

        <View class="flex-row items-center gap-2">
          <Input
            testID="wechat-bridge-url-input"
            value={bridgeUrl()}
            onChange={(e) => {
              touched.set(true);
              bridgeUrl.set(e.value);
            }}
            placeholder="如 http://127.0.0.1:8001"
            onSubmit={() =>
              void props.onSavePatch(
                { wechatBridgeBaseUrl: bridgeUrl().trim() },
                "公众号桥接地址",
              )
            }
            class="flex-1 text-foreground"
          />
          <SipButton
            testID="wechat-bridge-save-btn"
            size="sm"
            variant="primary"
            icon={Check}
            label="保存"
            loadingLabel="保存中…"
            loading={() => props.saving()}
            onPress={() =>
              void props.onSavePatch(
                { wechatBridgeBaseUrl: bridgeUrl().trim() },
                "公众号桥接地址",
              )
            }
          />
        </View>

        <View class="flex-row flex-wrap items-center gap-1.5">
          <Each of={BRIDGE_PRESETS} key={(p) => p.label}>
            {(p) => (
              <SipButton
                size="xs"
                variant="secondary"
                label={p().label}
                onPress={() => {
                  touched.set(true);
                  bridgeUrl.set(p().url);
                  void props.onSavePatch(
                    { wechatBridgeBaseUrl: p().url },
                    `公众号桥接（${p().label}）`,
                  );
                }}
              />
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}
