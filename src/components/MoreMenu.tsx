/**
 * [INPUT]: 各阅读器提供图标、文案、忙碌状态和动作。
 * [OUTPUT]: MoreMenuItem 固定图标列，快捷键靠右。MoreMenuDivider 分隔操作组。
 * [POS]: 文章、电子书与单集共用菜单行。调用方决定顺序和关闭时机。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Text, View } from "nsh";
import { SIP_ACCENT } from "../utils/tokens";
import { Ico } from "./Icons";
import { SipSpinner } from "./SipArt";

export function MoreMenuItem(p: {
  icon: string;
  label: string | (() => string);
  onPress: () => void;
  testID?: string;
  shortcut?: string;
  busy?: () => boolean;
  danger?: boolean;
}) {
  const label = () => typeof p.label === "function" ? p.label() : p.label;
  const danger = "text-[#DC2626] dark:text-[#F87171]";
  return (
    <View
      testID={p.testID}
      role="button"
      accessibilityLabel={label()}
      accessibilityState={{ disabled: !!p.busy?.(), busy: !!p.busy?.() }}
      onPress={() => { if (!p.busy?.()) p.onPress(); }}
      style={{ cursor: p.busy?.() ? "default" : "pointer" }}
      class={"flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 " +
        (p.busy?.() ? "opacity-60" : "hover:bg-accent active:opacity-75")}
    >
      <View class="shrink-0 items-center justify-center" style={{ width: 14, height: 16 }}>
        <If when={p.busy?.()} else={<Ico icon={p.icon} size={14} class={p.danger ? danger : "text-muted-foreground"} />}>
          <SipSpinner size={13} color={SIP_ACCENT.mark} />
        </If>
      </View>
      <Text class={"flex-1 text-[12px] " + (p.danger ? danger : "text-foreground")}>{label()}</Text>
      <If when={p.shortcut}>
        <Text class="text-[10px] font-mono text-muted-foreground">{p.shortcut}</Text>
      </If>
    </View>
  );
}

export function MoreMenuDivider() {
  return <View class="my-1 border-t border-border" />;
}
