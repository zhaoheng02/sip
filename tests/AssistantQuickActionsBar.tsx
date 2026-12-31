import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { AssistantQuickActionsBar } from "../src/components/AssistantQuickActionsBar";
import { resolveExploreActionPrompt } from "../src/utils/assistantQuickActions";

const lastLabel = signal("");
const lastPromptLen = signal(0);
const masterCount = signal(0);

mount(() => (
  <Window id="test-quick-actions-bar" title="Quick Actions Bar Test">
    <View class="w-[620px] p-4 gap-3 bg-background">
      <AssistantQuickActionsBar
        busy={() => false}
        onTriggerMasterConcept={() => masterCount.set(masterCount() + 1)}
        onRunExploreAction={(action) => {
          lastLabel.set(action.label);
          lastPromptLen.set(resolveExploreActionPrompt(action).length);
        }}
      />
      <Text testID="result-label">{`label:${lastLabel()}`}</Text>
      <Text testID="result-prompt-len">{`len:${lastPromptLen()}`}</Text>
      <Text testID="result-master">{`master:${masterCount()}`}</Text>
    </View>
  </Window>
));
