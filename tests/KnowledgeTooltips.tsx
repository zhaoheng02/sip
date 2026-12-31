/**
 * [INPUT]: HighlightsView、SipTooltip 及合成图片译文。
 * [OUTPUT]: 以同一窗口验证宽卡片、紧凑卡片与动态提示。
 * [POS]: 知识本原生验收入口。仅使用内存数据。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { locale, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { HighlightsView } from "../src/components/HighlightsView";
import { SipTooltip } from "../src/components/SipTooltip";
import { activeChannel, highlights } from "../src/store/appStore";
import { applySipUiLanguage } from "../src/utils/i18n";

applySipUiLanguage(locale());
const narrow = signal(false);
activeChannel.set({ mode: "highlights", label: "知识本" });
highlights.set([{
  id: "image", sourceKind: "article", sourceId: "mould",
  sourceTitle: "青霉菌标本与青霉素的发现", sourceAuthor: "自然博物馆",
  sourceUrl: "https://example.org/mould", quoteOrig: "Penicillium mould",
  quoteZh: "译文\n青霉菌（PENICILLIUM MOULD）\n来自亚历山大·弗莱明教授\n1935年\n\n要点\n– 展示盒正面使用铜制铭牌，中央的观察窗内保存若干白色至淡黄色的霉菌菌落。\n– 标签下方刻有 FROM PROFESSOR ALEXANDER FLEMING 1935。",
  tags: ["译图解读"], note: "", timeLabel: "", createdAt: 1000, color: "amber", positionOrder: 1,
}]);

mount(() => (
  <Window id="main" title="Sip" defaultSize={{ width: 840, height: 760 }}>
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-5 p-3">
        <View testID="size" onPress={() => narrow.set(!narrow())}><Text>切换宽度</Text></View>
        <View testID="empty" tooltip={<SipTooltip label="  " />}><Text>空白</Text></View>
        <View testID="disabled" tooltip={<SipTooltip label="不应显示" disabled />}><Text>禁用</Text></View>
      </View>
      <View testID="column" class="flex-1" style={{ width: narrow() ? 432 : 820 }}>
        <HighlightsView />
      </View>
    </View>
  </Window>
));
