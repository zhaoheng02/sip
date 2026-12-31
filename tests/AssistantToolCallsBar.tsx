import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { AssistantToolCallsBar } from "../src/components/AssistantToolCallsBar";

mount(() => (
  <Window id="test-tool-calls-bar" title="Tool Calls Bar Test">
    <View class="w-[520px] p-4 gap-4 bg-background">
      <AssistantToolCallsBar
        calls={() => [
          {
            tool: "mcp__mcp_renoise__list_models",
            label: "Renoise · list_models",
            ok: true,
            summary: '{"models":[{"name":"seedance-2.0-byteplus"}]}',
          },
          {
            tool: "mcp__mcp_renoise__create_tasks",
            label: "Renoise · create_tasks",
            ok: true,
            summary: "已展示交互组件",
          },
          {
            tool: "mcp__mcp_renoise__wait_tasks",
            label: "Renoise · wait_tasks",
            ok: true,
            summary: '1/1 finished. #1047392 image seedream-5-5: completed {"text":"1/1"}',
          },
        ]}
      />
    </View>
  </Window>
));
