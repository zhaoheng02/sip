/**
 * [INPUT]: `AssistantToolCall` items emitted by built-in tools or external MCP servers.
 * [OUTPUT]: `AnnotatedToolCall`, `annotateToolCalls`, `humanizeToolLabel`, `cleanToolSummary`, `summarizeToolCallsHeader`.
 * [POS]: Pure presentation helpers keeping chat tool-call disclosures calm, human-readable, JSON-free, and self-recovery aware across all built-in and future external MCP tools.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { AssistantToolCall } from "../types";

export interface AnnotatedToolCall extends AssistantToolCall {
  /** True when a later call to the same tool succeeded, indicating a harmless self-recovered retry. */
  recovered: boolean;
}

const EXACT_MCP_ACTIONS: Record<string, string> = {
  list_models: "查询可用模型",
  create_tasks: "提交生成任务",
  wait_tasks: "等待生成完成",
  show_result: "展示结果",
  download_results: "获取下载链接",
  open_studio: "打开创作台",
  open_cutting_room: "打开剪辑台",
  edit_video: "编辑视频",
  estimate_cost: "估算消耗",
  analyze_media: "分析素材",
  search_media: "搜索素材",
  search_subjects: "搜索角色",
  create_subjects: "创建角色",
  fetch_media: "拉取素材",
  load_skill: "加载技能",
  skills: "查看技能列表",
  get_account: "查询账号信息",
  cancel_tasks: "取消任务",
  save_result_as_material: "保存为素材",
  upload_files: "上传文件",
  view_image: "查看图片",
  verify_deliverables: "校验成品",
};

const PREFIX_MCP_ACTIONS: ReadonlyArray<[RegExp, string]> = [
  [/^list_/, "查看列表"],
  [/^(search|find|query)_/, "搜索"],
  [/^(get|fetch|read)_/, "获取"],
  [/^(create|generate|make)_/, "生成"],
  [/^(update|edit|set)_/, "更新"],
  [/^(delete|remove)_/, "删除"],
  [/^(send|post)_/, "发送"],
  [/^upload_/, "上传"],
  [/^(download|export)_/, "下载"],
  [/^(open|show)_/, "打开"],
];

function translateActionName(rawName: string): string {
  const clean = rawName.trim();
  const lower = clean.toLowerCase();
  if (EXACT_MCP_ACTIONS[lower]) return EXACT_MCP_ACTIONS[lower];
  for (const [pattern, zh] of PREFIX_MCP_ACTIONS) {
    if (pattern.test(lower)) return zh;
  }
  return clean.replace(/[_-]+/g, " ").trim() || clean;
}

function splitServerAndAction(tool: string, label: string): { server: string | null; action: string } {
  const sepIdx = label.indexOf(" · ");
  if (sepIdx > 0) {
    return {
      server: label.slice(0, sepIdx).trim(),
      action: label.slice(sepIdx + 3).trim(),
    };
  }
  if (tool.startsWith("mcp__")) {
    const parts = tool.split("__");
    if (parts.length >= 3) {
      return {
        server: label.trim() || parts[1] || "外部服务",
        action: parts.slice(2).join("__"),
      };
    }
  }
  return { server: null, action: label.trim() || tool.trim() };
}

export function humanizeToolLabel(tool: string, label: string): string {
  const { server, action } = splitServerAndAction(tool, label);
  if (!server) {
    return label.trim() || tool.trim();
  }
  const zhAction = translateActionName(action);
  return `${server} · ${zhAction}`;
}

export function cleanToolSummary(summary?: string, ok = true): string {
  if (!summary) return "";
  let s = summary.replace(/[\r\n]+/g, " ").trim();
  if (!s) return "";
  if (s.startsWith("{") || s.startsWith("[")) {
    return ok ? "" : "已跳过";
  }
  if (!ok && s === "调用返回异常") {
    return "已跳过";
  }
  // Strip trailing embedded JSON payloads (e.g. `1/1 finished. #1047392 ... {"text":"1/...`)
  const jsonStart = s.search(/\s+(?:\{"|\[\{"|\{\s*"|\[\s*\{)/);
  if (jsonStart >= 0) {
    s = s.slice(0, jsonStart).trim();
  }
  if (!s) return "";
  if (s.length > 60) {
    return `${s.slice(0, 60).trimEnd()}…`;
  }
  return s;
}

export function annotateToolCalls(calls: AssistantToolCall[]): AnnotatedToolCall[] {
  return calls.map((call, idx) => {
    if (call.ok) return { ...call, recovered: false };
    const recovered = calls.slice(idx + 1).some((later) => later.tool === call.tool && later.ok);
    return { ...call, recovered };
  });
}

export function summarizeToolCallsHeader(calls: AssistantToolCall[]): {
  text: string;
  failedCount: number;
  recoveredCount: number;
  total: number;
} {
  const total = calls.length;
  if (total === 0) {
    return { text: "", failedCount: 0, recoveredCount: 0, total: 0 };
  }
  const annotated = annotateToolCalls(calls);
  const okCalls = annotated.filter((c) => c.ok);
  const unrecoveredFailed = annotated.filter((c) => !c.ok && !c.recovered).length;
  const recoveredCount = annotated.filter((c) => !c.ok && c.recovered).length;

  if (unrecoveredFailed > 0) {
    const text =
      okCalls.length > 0
        ? `已完成 ${okCalls.length} 项操作，${unrecoveredFailed} 项已跳过`
        : `${unrecoveredFailed} 项操作未能完成`;
    return {
      text,
      failedCount: unrecoveredFailed,
      recoveredCount,
      total,
    };
  }
  if (okCalls.length === 1) {
    const tc = okCalls[0]!;
    const isExternal = tc.tool.startsWith("mcp__") || tc.label.includes(" · ");
    const humanized = humanizeToolLabel(tc.tool, tc.label);
    return {
      text: isExternal ? `已通过 ${humanized}` : `已完成 ${humanized}`,
      failedCount: 0,
      recoveredCount,
      total,
    };
  }
  const sources: string[] = [];
  for (const tc of okCalls) {
    const { server } = splitServerAndAction(tc.tool, tc.label);
    const source = server || tc.label.trim();
    if (source && !sources.includes(source)) {
      sources.push(source);
    }
    if (sources.length >= 2) break;
  }
  const suffix = sources.length > 0 ? `（${sources.join("、")}）` : "";
  return {
    text: `已完成 ${okCalls.length} 项操作${suffix}`,
    failedCount: 0,
    recoveredCount,
    total,
  };
}
