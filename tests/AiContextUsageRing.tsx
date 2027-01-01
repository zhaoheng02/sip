/**
 * [INPUT]: AiContextUsageRing from ../src/components/AiChatPrimitives
 * [OUTPUT]: Minimal test fixture mounting AiContextUsageRing in the lower-right corner of a Window
 * [POS]: Companion fixture for tests/AiContextUsageRing.test.tsx
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { locale, mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { AiContextUsageRing } from "../src/components/AiChatPrimitives";
import { applySipUiLanguage } from "../src/utils/i18n";
import { applySipAppearance } from "../src/utils/tokens";

applySipUiLanguage(locale());
applySipAppearance();

const SAMPLE_USAGE = {
  totalTokens: 5500,
  limitTokens: 200000,
  sourceTokens: 1400,
  historyTokens: 4100,
  turnCount: 7,
  ratio: 0.03,
  level: "normal" as const,
  modelLabel: "gpt-6.3-astra",
};

mount(() => (
  <Window id="main" title="Sip" defaultSize={{ width: 640, height: 460 }}>
    <View class="flex-1 bg-background p-6 items-end justify-end">
      <AiContextUsageRing usage={() => SAMPLE_USAGE} />
    </View>
  </Window>
));
