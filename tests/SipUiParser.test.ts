/**
 * [INPUT]: depends on expect, test from "nsh/test", sipUi utilities, aiArtifacts splitAiArtifactSegments & buildArtifactCanvasHtml, assistantNextStep assistantAnswerText
 * [OUTPUT]: fuzz/regression tests for LORS + NDJSON dual-mode parsing, character-by-character streaming monotonicity, fence-header holdback, full-width colons, unescaped CJK quotes, Anti-Over-Carding degradation, anti-hallucination anchor validation, spoiler-safe TTS projection, and offline canvas HTML (no external font CDN / inline scroll lock)
 * [POS]: L1 protocol reliability suite for Sip Learning UI
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, test } from "nsh/test";
import {
  formatRecallSubmission,
  parseSipUiAnchors,
  parseSipUiBlock,
  projectMarkdownWithSipUi,
  sipUiToMarkdown,
  sipUiToSpeechText,
} from "../src/utils/sipUi";
import {
  buildArtifactCanvasHtml,
  splitAiArtifactSegments,
  tryConvertAsciiTreeToMermaidMindmap,
} from "../src/utils/aiArtifacts";
import { detectImageIntent, enrichImagePromptWithContext } from "../src/components/AiChatPrimitives";
import { assistantAnswerText } from "../src/utils/assistantNextStep";
import { SIP_THEMES } from "../src/utils/tokens";

test("LORS 双模解析支持中文全角冒号、未转义中文引号与多行续行", () => {
  const raw = [
    "title：深度阅读的核心方法",
    "---",
    "claim：作者提出“输出契约”比单纯划线更有效",
    "evidence：在 24 名实验者中，输出组 7 天后回忆率达 68%，对照组仅 31%。",
    "caveat：仅在概念型非虚构文本中验证 [S2]",
    "---",
    "claim：延迟间隔 24 小时复习收益更高",
    "evidence：对应播客 [12:34] 的实测复盘",
  ].join("\n");

  const card = parseSipUiBlock("digest", raw, false, 0, {
    maxSourceIndex: 5,
    mediaDurationSec: 1200,
  });
  expect(card.wireFormat).toBe("lors");
  expect(card.degraded).toBe(false);
  expect(card.title).toBe("深度阅读的核心方法");
  expect(card.itemCount).toBe(2);
  expect(card.digestItems?.[0]?.claim).toContain("输出契约");
  expect(card.digestItems?.[0]?.anchors.some((a) => a.kind === "book_source" && a.sourceIndex === 2 && a.verified)).toBe(true);
  expect(card.digestItems?.[1]?.anchors.some((a) => a.kind === "timestamp" && a.seconds === 754 && a.verified)).toBe(true);
});

test("NDJSON 与 JSON 兜底通道自动识别并容忍尾逗号和未闭合流尾行", () => {
  const ndjson = [
    '{"type":"compare","title":"SM-2 vs FSRS","columns":["SM-2","FSRS"],}',
    '{"aspect":"调度机制","cells":["固定系数公式","记忆稳定性概率模型"],"note":"FSRS 拟合更准"}',
    '{"aspect":"半截未闭合',
  ].join("\n");

  const card = parseSipUiBlock(undefined, ndjson, true, 1);
  expect(card.wireFormat).toBe("json");
  expect(card.kind).toBe("compare");
  expect(card.title).toBe("SM-2 vs FSRS");
  expect(card.compareData?.rows.length).toBe(1);
  expect(card.compareData?.rows[0]?.aspect).toBe("调度机制");
});

test("逐字符流式切片：零围栏源码泄露、条目单调不闪烁", () => {
  const full = [
    "先看对比：",
    "```sip-ui compare",
    "title: 两种笔记流",
    "columns: 摘录法 | 卡片盒",
    "---",
    "aspect: 检索效率",
    "cells: 按书目查找 | 按主题网络关联",
    "---",
    "aspect: 复用率",
    "cells: 较低 | 极高",
    "```",
    "你更倾向哪一种？",
  ].join("\n");

  let prevItems = 0;
  for (let i = 1; i <= full.length; i++) {
    const slice = full.slice(0, i);
    const segs = splitAiArtifactSegments(slice, i < full.length);
    for (const seg of segs) {
      if (seg.kind === "text") {
        expect(seg.content.includes("```sip-ui")).toBe(false);
        expect(seg.content.includes("```sip")).toBe(false);
      } else if (seg.artifact.kind === "sip-ui" && seg.artifact.sipUi) {
        const count = seg.artifact.sipUi.itemCount;
        expect(count >= prevItems).toBe(true);
        prevItems = count;
      }
    }
  }
  expect(prevItems).toBe(2);
});

test("反幻觉锚点校验：越界 [S99] 与超时长时间戳自动降级为纯文本", () => {
  const anchors = parseSipUiAnchors("参考 [S2] [S99] [04:10] [99:00]", {
    maxSourceIndex: 5,
    mediaDurationSec: 600,
  });
  const s2 = anchors.find((a) => a.label === "S2");
  const s99 = anchors.find((a) => a.label === "S99");
  const okTime = anchors.find((a) => a.label === "04:10");
  const badTime = anchors.find((a) => a.label === "99:00");
  expect(s2?.verified).toBe(true);
  expect(s2?.kind).toBe("book_source");
  expect(s99?.verified).toBe(false);
  expect(s99?.kind).toBe("plain");
  expect(okTime?.verified).toBe(true);
  expect(okTime?.kind).toBe("timestamp");
  expect(badTime?.verified).toBe(false);
  expect(badTime?.kind).toBe("plain");
});

test("Anti-Over-Carding：仅 1 条无证据无锚点的 digest 自动降级为普通正文", () => {
  const sparse = "```sip-ui digest\ntitle: 简短提醒\n---\nclaim: 今天早点休息\n```";
  const segs = splitAiArtifactSegments(sparse, false);
  expect(segs.some((s) => s.kind === "artifact")).toBe(false);
  expect(segs[0]?.kind).toBe("text");
});

test("TTS 朗读投影对未揭晓 recall 严格不剧透答案，揭晓后正常朗读解析", () => {
  const card = parseSipUiBlock(
    "recall",
    [
      "title: 章节自测",
      "mode: choice",
      "---",
      "q: 主动回忆的关键作用是什么？",
      "options: 延长抄写时间 | 暴露理解漏洞并强化提取",
      "answer: 1",
      "explain: 提取练习能重塑长期记忆线索。",
    ].join("\n"),
    false
  );

  const hiddenSpeech = sipUiToSpeechText(card, {});
  expect(hiddenSpeech).toContain("主动回忆的关键作用是什么");
  expect(hiddenSpeech).not.toContain("参考答案");
  expect(hiddenSpeech).not.toContain("重塑长期记忆线索");

  const revealedSpeech = sipUiToSpeechText(card, {
    recall: { r0: { selectedIndex: 1, revealed: true, correct: true } },
  });
  expect(revealedSpeech).toContain("参考答案");
  expect(revealedSpeech).toContain("重塑长期记忆线索");

  const md = sipUiToMarkdown(card, {
    recall: { r0: { selectedIndex: 1, revealed: true, correct: true } },
  });
  expect(md).toContain("暴露理解漏洞并强化提取");
  expect(md.includes("> ")).toBe(false);

  const fullReply = "做道题试试：\n```sip-ui recall\ntitle: 自测\n---\nq: 1+1?\noptions: 1 | 2\nanswer: 1\nexplain: 二进制外等于二\n```";
  expect(projectMarkdownWithSipUi(fullReply, "speech")).not.toContain("二进制外等于二");
  expect(assistantAnswerText({ content: fullReply, picks: [] }, "", "speech")).not.toContain("二进制外等于二");
});

test("离线画布 HTML 不包含外网 zeoseven CDN，且 inline 模式不绑定滚轮劫持", () => {
  const segs = splitAiArtifactSegments("```mermaid\nflowchart LR\nA-->B\n```", false);
  const art = segs.find((s) => s.kind === "artifact");
  expect(Boolean(art)).toBe(true);
  if (art && art.kind === "artifact") {
    const inlineHtml = buildArtifactCanvasHtml(
      art.artifact,
      SIP_THEMES[0].light,
      false,
      "http://127.0.0.1:4321",
      { fontFamily: "LXGW WenKai" },
      { mode: "inline" }
    );
    expect(inlineHtml).not.toContain("zeoseven.com");
    expect(inlineHtml).toContain("INLINE_MODE = true");
    expect(inlineHtml).toContain('cmd.type === "theme"');
  }
});

test("obsidianmd/pele 渲染中文思维导图并注入 Sip 主题系列色", () => {
  const md = [
    "```mermaid",
    "mindmap",
    "  root((恐龙 Dinosauria))",
    "    生存时代",
    "      三叠纪",
    "      侏罗纪",
    "```",
  ].join("\n");
  const segs = splitAiArtifactSegments(md, false);
  const art = segs.find((s) => s.kind === "artifact");
  expect(Boolean(art)).toBe(true);
  if (art && art.kind === "artifact") {
    expect(art.artifact.kind).toBe("mermaid");
    expect(art.artifact.mermaid?.diagramType).toBe("mindmap");
    expect(Boolean(art.artifact.mermaid?.svg?.includes("<svg"))).toBe(true);
    const html = buildArtifactCanvasHtml(art.artifact, SIP_THEMES[0].light, false, undefined, undefined, {
      mode: "inline",
    });
    expect(html).toContain("--pele-series-1");
  }
});

test("ASCII 树状图自动升级为 obsidianmd/pele Mermaid 思维导图渲染", () => {
  const asciiMd = [
    "```",
    "恐龙 (Dinosauria)",
    "├── 1. 生存时代",
    "│   ├── 三叠纪：起源与崛起",
    "│   └── 侏罗纪：繁盛期",
    "└── 2. 传统两大分支",
    "    ├── 蜥臀目",
    "    └── 鸟臀目",
    "```",
  ].join("\n");

  const converted = tryConvertAsciiTreeToMermaidMindmap(asciiMd.replace(/^```\n|\n```$/g, ""));
  expect(Boolean(converted?.startsWith("mindmap"))).toBe(true);

  const segs = splitAiArtifactSegments(asciiMd, false);
  const art = segs.find((s) => s.kind === "artifact");
  expect(Boolean(art)).toBe(true);
  if (art && art.kind === "artifact") {
    expect(art.artifact.kind).toBe("mermaid");
    expect(art.artifact.mermaid?.diagramType).toBe("mindmap");
    expect(Boolean(art.artifact.mermaid?.svg?.includes("<svg"))).toBe(true);
  }
});

test("detectImageIntent 拒绝半截裸量词和矢量图请求，防止误弹自动生图", () => {
  expect(detectImageIntent("画一个")).toEqual({ mode: "none" });
  expect(detectImageIntent("画一张")).toEqual({ mode: "none" });
  expect(detectImageIntent("帮我画个")).toEqual({ mode: "none" });
  expect(detectImageIntent("画一个思维导图介绍恐龙")).toEqual({ mode: "none" });
  expect(detectImageIntent("画一个 Transformer 流程图")).toEqual({ mode: "none" });
  expect(detectImageIntent("解释这个概念并配一张思维导图")).toEqual({ mode: "none" });
});

test("sip-ui recall 支持 role 解析（含全角冒号与 JSON 兜底）并向后兼容无 role 卡片", () => {
  const lors = [
    "title: 预测显存变化",
    "role：predict",
    "mode: choice",
    "---",
    "q: 对话变长时，哪项开销会线性增长？",
    "options: 模型权重 | KV Cache | 分词词表",
    "answer: 1",
    "hint: 想想每生成一个新 token 要保存什么",
    "explain: KV Cache 会随上下文长度线性增长",
  ].join("\n");
  const card = parseSipUiBlock("recall", lors, false, 0);
  expect(card.recallData?.role).toBe("predict");
  expect(card.recallData?.mode).toBe("choice");
  expect(card.recallData?.items.length).toBe(1);

  const jsonCard = parseSipUiBlock(
    "recall",
    '{"role":"check","mode":"cloze","items":[{"q":"为什么需要缓存 K 和 V？","answer":"避免重复计算"}]}',
    false,
    1
  );
  expect(jsonCard.recallData?.role).toBe("check");
  expect(jsonCard.recallData?.mode).toBe("cloze");

  const plainCard = parseSipUiBlock(
    "recall",
    "title: 普通自测\nmode: choice\n---\nq: 1+1=?\noptions: 1 | 2\nanswer: 1",
    false,
    2
  );
  expect(plainCard.recallData?.role).toBeUndefined();

  // Unknown role safely ignored
  const badRole = parseSipUiBlock(
    "recall",
    "title: 测试\nrole: unknown\nmode: choice\n---\nq: test\noptions: A | B\nanswer: 0",
    false,
    3
  );
  expect(badRole.recallData?.role).toBeUndefined();
});

test("formatRecallSubmission 与 Markdown/TTS 投影正确携带理由、把握度并防剧透", () => {
  const card = parseSipUiBlock(
    "recall",
    "title: 迁移小考\nrole: transfer\nmode: choice\n---\nq: 新场景选哪个方案？\noptions: 方案A | 方案B\nanswer: 1\nhint: 看瓶颈在哪里\nexplain: 瓶颈在重复计算",
    false,
    0
  );
  const item = card.recallData!.items[0]!;

  const unsureMsg = formatRecallSubmission(
    item,
    { selectedIndex: 1, confidence: "unsure", reasoning: "感觉像是在省重复计算" },
    "transfer"
  );
  expect(unsureMsg).toContain("[学透作答] 阶段：transfer");
  expect(unsureMsg).toContain("选择：B. 方案B");
  expect(unsureMsg).toContain("把握度：不太确定");
  expect(unsureMsg).toContain("理由：感觉像是在省重复计算");

  const dkMsg = formatRecallSubmission(
    item,
    { dontKnow: true, confidence: "dont_know", reasoning: "没想通前缀复用" },
    "probe"
  );
  expect(dkMsg).toContain("[学透作答] 阶段：probe");
  expect(dkMsg).toContain("回答：不知道");
  expect(dkMsg).toContain("把握度：不知道");
  expect(dkMsg).toContain("理由：没想通前缀复用");

  const md = sipUiToMarkdown(card, {
    recall: {
      [item.id]: { selectedIndex: 0, confidence: "sure", reasoning: "我猜是A", revealed: false },
    },
  });
  expect(md).toContain("把握度：很确定");
  expect(md).toContain("理由：我猜是A");
  expect(md).not.toContain("瓶颈在重复计算");

  const speech = sipUiToSpeechText(card, { recall: { [item.id]: { revealed: false } } });
  expect(speech).toContain("新场景选哪个方案");
  expect(speech).not.toContain("瓶颈在重复计算");
});

test("enrichImagePromptWithContext 在伴读中优先使用上一轮回答或选文，跳过报错与独立画图提示", () => {
  const turns = [
    { role: "user" as const, content: "什么是元认知 AI？" },
    {
      role: "assistant" as const,
      content: "<think>内部推理</think>元认知 AI 不是直接给答案，而是帮人审视自己如何使用知识。" + "细节".repeat(120) + "真正的成熟是知道什么时候坚持，什么时候重新审视。",
    },
    { role: "assistant" as const, content: "生图失败：网络超时" },
    { role: "assistant" as const, content: "```sip-image\n{\"fileUrl\":\"file:///tmp/a.png\"}\n```" },
  ];

  const explained = enrichImagePromptWithContext("生成一张图片解释", {
    title: "该怀疑时就怀疑：元认知 AI",
    body: "论文正文摘录",
    kindLabel: "电子书",
    conversationTurns: turns,
  });
  expect(explained).toContain("什么是元认知 AI？");
  expect(explained).toContain("元认知 AI 不是直接给答案");
  expect(explained).toContain("什么时候重新审视");
  expect(explained).not.toContain("内部推理");
  expect(explained).not.toContain("生图失败");
  expect(explained).not.toContain("论文正文摘录");

  for (const shortCmd of ["画一张图解释一下", "配一张图说明", "画张图"]) {
    const out = enrichImagePromptWithContext(shortCmd, {
      title: "该怀疑时就怀疑",
      body: "论文正文摘录",
      conversationTurns: turns,
    });
    expect(out).toContain("元认知 AI 不是直接给答案");
  }

  const fromBodyFallback = enrichImagePromptWithContext("生成一张图片解释", {
    title: "元认知论文",
    body: "正文探讨了集体决策中的信心校准机制。",
    kindLabel: "电子书",
    conversationTurns: [],
  });
  expect(fromBodyFallback).toContain("信心校准机制");

  const explicitDoc = enrichImagePromptWithContext("把这篇文章画成信息图", {
    title: "元认知论文",
    body: "正文探讨了集体决策中的信心校准机制。",
    kindLabel: "文章",
    conversationTurns: turns,
  });
  expect(explicitDoc).toContain("信心校准机制");
  expect(explicitDoc).not.toContain("元认知 AI 不是直接给答案");

  const quoted = enrichImagePromptWithContext("生成一张图片解释", {
    title: "元认知论文",
    body: "正文探讨了集体决策中的信心校准机制。",
    conversationTurns: turns,
    attachedQuote: "只画我选中的这一段关于同行反馈的摘录。",
  });
  expect(quoted).toContain("只画我选中的这一段关于同行反馈的摘录");
  expect(quoted).not.toContain("元认知 AI 不是直接给答案");

  for (const standalone of ["画一只橘猫在草地上打滚", "生成一个小狗", "Draw a cute cat"]) {
    expect(
      enrichImagePromptWithContext(standalone, {
        title: "元认知论文",
        body: "正文探讨了集体决策中的信心校准机制。",
        conversationTurns: turns,
      })
    ).toBe(standalone);
  }
});
