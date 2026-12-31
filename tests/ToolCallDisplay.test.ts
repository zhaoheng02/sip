import { describe, expect, test } from "nsh/test";
import {
  annotateToolCalls,
  cleanToolSummary,
  humanizeToolLabel,
  summarizeToolCallsHeader,
} from "../src/utils/toolCallDisplay";

describe("toolCallDisplay", () => {
  test("humanizes Renoise and generic future MCP tool names", () => {
    expect(humanizeToolLabel("mcp__mcp_renoise__list_models", "Renoise · list_models")).toBe(
      "Renoise · 查询可用模型"
    );
    expect(humanizeToolLabel("mcp__mcp_renoise__create_tasks", "Renoise · create_tasks")).toBe(
      "Renoise · 提交生成任务"
    );
    expect(humanizeToolLabel("mcp__mcp_drive__search_documents", "Drive · search_documents")).toBe(
      "Drive · 搜索"
    );
    expect(humanizeToolLabel("mcp__mcp_slack__send_message", "Slack · send_message")).toBe(
      "Slack · 发送"
    );
    expect(humanizeToolLabel("sip_search_knowledge", "检索知识库")).toBe("检索知识库");
  });

  test("strips raw JSON payloads and calms generic failure labels", () => {
    expect(
      cleanToolSummary('{"models":[{"name":"seedance-2.0-byteplus","displayName":"Seedan…', true)
    ).toBe("");
    expect(
      cleanToolSummary('1/1 finished. #1047392 image seedream-5-5: completed {"text":"1/…', true)
    ).toBe("1/1 finished. #1047392 image seedream-5-5: completed");
    expect(cleanToolSummary("已展示交互组件", true)).toBe("已展示交互组件");
    expect(cleanToolSummary('{"error":"bad"}', false)).toBe("已跳过");
    expect(cleanToolSummary("调用返回异常", false)).toBe("已跳过");
  });

  test("summarizes collapsed header for single, multi, recovered, and skipped calls", () => {
    expect(
      summarizeToolCallsHeader([
        { tool: "mcp__mcp_renoise__show_result", label: "Renoise · show_result", ok: true, summary: "已展示交互组件" },
      ]).text
    ).toBe("已通过 Renoise · 展示结果");

    expect(
      summarizeToolCallsHeader([
        { tool: "mcp__mcp_renoise__list_models", label: "Renoise · list_models", ok: true, summary: "" },
        { tool: "mcp__mcp_renoise__create_tasks", label: "Renoise · create_tasks", ok: true, summary: "已展示交互组件" },
        { tool: "mcp__mcp_renoise__wait_tasks", label: "Renoise · wait_tasks", ok: true, summary: "" },
      ]).text
    ).toBe("已完成 3 项操作（Renoise）");

    const recoveredSeq = [
      { tool: "sip_find_tools", label: "检索产品能力", ok: true, summary: "检索到 12 项可用能力" },
      { tool: "sip_search_knowledge", label: "检索本机知识库", ok: false, summary: '{"error":"missing query"}' },
      { tool: "sip_search_knowledge", label: "检索本机知识库", ok: true, summary: "命中 7 条记录" },
    ];
    expect(annotateToolCalls(recoveredSeq).map((c) => c.recovered)).toEqual([false, true, false]);
    expect(summarizeToolCallsHeader(recoveredSeq)).toEqual({
      text: "已完成 2 项操作（检索产品能力、检索本机知识库）",
      failedCount: 0,
      recoveredCount: 1,
      total: 3,
    });

    expect(
      summarizeToolCallsHeader([
        { tool: "mcp__mcp_renoise__search_media", label: "Renoise · search_media", ok: true, summary: "找到 2 条" },
        { tool: "mcp__mcp_renoise__show_result", label: "Renoise · show_result", ok: false, summary: "参数错误" },
      ])
    ).toEqual({
      text: "已完成 1 项操作，1 项已跳过",
      failedCount: 1,
      recoveredCount: 0,
      total: 2,
    });
  });
});
