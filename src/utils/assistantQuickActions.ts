/**
 * [INPUT]: Static definitions of Learning Assistant quick explore actions with hidden prompts, plus `UnifiedSettings` and local agent info for image-generation readiness checks.
 * [OUTPUT]: `AssistantExploreActionId`, `AssistantExploreAction`, `ExploreActionPromptContext`, `ASSISTANT_EXPLORE_ACTIONS`, `MASTER_CONCEPT_START_PROMPT`, `hasConfiguredImageGen`, `buildLetterToMePrompt`, `resolveExploreActionPrompt`.
 * [POS]: Single registry powering the collapsible quick actions bar above the Learning Assistant composer; adding new actions only requires appending here.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { UnifiedSettings } from "../types";

export type AssistantExploreActionId =
  | "daily-surprise"
  | "serendipity-link"
  | "devils-advocate"
  | "pop-quiz"
  | "mind-slice"
  | "letter-to-me";

export interface ExploreActionPromptContext {
  now?: Date;
  hasImageGen?: boolean;
}

export interface AssistantExploreAction {
  id: AssistantExploreActionId;
  label: string;
  tooltip: string;
  /** Internal prompt sent to the model — never displayed in the chat bubble. */
  prompt: string;
  buildPrompt?: (ctx?: ExploreActionPromptContext) => string;
  icon: "sun" | "git-branch" | "columns" | "highlighter" | "compass" | "mail";
}

export function hasConfiguredImageGen(
  settings: Pick<UnifiedSettings, "subcast" | "providers" | "hasImageCustomKey"> | null | undefined,
  agents: ReadonlyArray<{ id: string }> = [],
): boolean {
  if (!settings) return false;
  const sub = (settings.subcast ?? {}) as Record<string, unknown>;
  const rawProvider = typeof sub.imageProvider === "string" ? sub.imageProvider.trim() : "";
  const customBaseUrl =
    typeof sub.imageCustomBaseUrl === "string" ? sub.imageCustomBaseUrl.trim() : "";
  const imageModel = typeof sub.imageModel === "string" ? sub.imageModel.trim() : "";

  const hasProviderKey = (id: string) =>
    (settings.providers ?? []).some((p) => p.id === id && Boolean(p.hasKey));
  const hasCodex = agents.some((a) => a.id === "cli-codex");

  if (rawProvider) {
    if (rawProvider === "image-custom") return Boolean(customBaseUrl);
    if (rawProvider === "cli-codex") return hasCodex;
    return hasProviderKey(rawProvider) || Boolean(imageModel);
  }

  return (
    Boolean(customBaseUrl && settings.hasImageCustomKey) ||
    hasProviderKey("doubao") ||
    hasProviderKey("google-gemini") ||
    hasProviderKey("openai") ||
    hasCodex
  );
}

export function buildLetterToMePrompt(ctx: ExploreActionPromptContext = {}): string {
  const now = ctx.now ?? new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const day = now.getDate();

  const opening =
    month === 12
      ? `现在是 ${year}年12月${day}日，${year}年快要结束了，请写一封真正写给我的、属于 ${year} 年的信。`
      : month === 1
        ? `现在是 ${year}年1月${day}日，正值新年伊始，请回望过去这段时光，写一封真正写给此刻我的信。`
        : `现在是 ${year}年${month}月${day}日，请写一封真正写给此时此刻的我的信。`;

  const visualLine = ctx.hasImageGen
    ? "正文保持克制、自然的纯文字书信质感。如果整封信让你浮现出一个安静而贴切的视觉意象，可以在信尾用 sip_generate_image 附一张低饱和、富有文学气质的氛围插画（不要图表或信息图）；如果纯文字更有力量，也可以不配图。"
    : "正文保持克制、自然的纯文字书信质感，不要调用生图工具，也不要插入图表或信息图。";

  return [
    opening,
    "",
    "动笔之前，请先静默调取你在 Sip 里能看到的、关于我的真实行为轨迹（如有需要，先通过 sip_find_tools 找到并调用学习统计与阅读节律、划线与批注、电子书架与阅读进度、看过与收藏的文章及播客/视频、订阅来源、生词本等只读工具），再结合你记住的读者画像和我们过往不同时间的对话，尽量拉长视角，不要只盯着最近这几天。",
    "",
    "我想读到的，是一封像真正懂我的老朋友写来的信，而不是年度数据报告：",
    "- 写出你从我读过、听过、划过、收藏过甚至翻开又搁置的痕迹里，看到的真实状态、注意力暗线、变化和反差。",
    "- 可以是你对我的观察、理解和新发现，可以是我自己尚未意识到的盲区或自我矛盾，也可以是你想提醒我、反驳我、认真肯定我，或者一直没机会告诉我的话。",
    "- 细节要落在真实的行为证据上（比如某一句我划过的原句、某几本没读完或反复回看的书、某种阅读习惯或两个看似矛盾的兴趣），但要自然化进书信的讲述里。",
    "- 严禁写成「你读了 X 篇、划了 Y 条」的统计报告、禁止使用分点清单或小标题模板、禁止提及任何工具名/数据库/字段名、禁止空洞鸡汤和刻意讨好，也不要为了安慰而安慰。",
    "- 如果我的历史记录还不多，就坦诚只基于目前见到的这一小段切面来写，绝不编造我没读过的内容或不存在的回忆。",
    "",
    visualLine,
    "",
    "至于写什么、从哪切入、怎么收尾、写多长，都由你决定。像写一封真正的信那样，直接落笔。",
  ].join("\n");
}

function buildDailySurprisePrompt(ctx: ExploreActionPromptContext = {}): string {
  const base =
    "根据我划线、收藏、浏览阅读记录和偏好，生成一篇 600字以内的内容，都是我可能感兴趣但没时间去了解的人物、典故、知识、趣闻等，每次都不一样，给我意外的惊喜和感动。";
  const tail = ctx.hasImageGen
    ? "如果内容适合结构化呈现，可按需搭配最贴合的原生组件（如 sip-ui digest 要点卡、sip-ui compare 对照卡、sip-ui sequence 脉络卡、sip-ui lexicon 词条卡或简明流程图/思维导图），或用 sip_generate_image 配一张贴题插图（不要强行堆砌）。"
    : "如果内容适合结构化呈现，可按需搭配最贴合的原生组件（如 sip-ui digest 要点卡、sip-ui compare 对照卡、sip-ui sequence 脉络卡、sip-ui lexicon 词条卡或简明流程图/思维导图），不要调用生图工具（不要强行堆砌）。";
  return `${base}\n\n${tail}`;
}

function buildMindSlicePrompt(ctx: ExploreActionPromptContext = {}): string {
  const base =
    "先读取我最近 7 天真实的阅读、听播客、划线与收藏记录，为我生成一份轻松有趣、带点敏锐洞察的「本周思想切片」：提炼 3 个最能代表我这周精神状态的关键词、1 条我自己可能没察觉的隐藏兴趣交叉点、以及 1 句温暖或带点幽默感的收束观察。";
  const visual = ctx.hasImageGen
    ? "如有合适的视觉意象可配一张概念插画（sip_generate_image）、简短关系图或 sip-ui digest 卡片。"
    : "如有需要可用简短关系图或 sip-ui digest 卡片呈现，不要调用生图工具。";
  return `${base}${visual}控制在 400 字以内，每次切入角度不同。`;
}

export function resolveExploreActionPrompt(
  action: AssistantExploreAction,
  ctx?: ExploreActionPromptContext,
): string {
  return action.buildPrompt ? action.buildPrompt(ctx) : action.prompt;
}

export const MASTER_CONCEPT_START_PROMPT =
  "带我学透：我刚点击了「带我学透」，还没想好或还没输入具体概念。请你以自然亲切的口吻简短问我想学透什么概念，并结合我最近真实读过、划过或关注的记录顺手提 2～3 个值得深挖的候选概念供我挑选（总字数 120 字以内，不要直接开讲，等我回复后立刻按学透流程带我推进）。";

export const ASSISTANT_EXPLORE_ACTIONS: ReadonlyArray<AssistantExploreAction> = [
  {
    id: "daily-surprise",
    label: "每日新知",
    tooltip: "基于你的阅读偏好与记录，每次挖一篇 600 字以内的意外新知",
    icon: "sun",
    prompt: buildDailySurprisePrompt(),
    buildPrompt: buildDailySurprisePrompt,
  },
  {
    id: "serendipity-link",
    label: "脑洞连线",
    tooltip: "从不同来源与时期的划线和收藏里，挖出意想不到的跨界关联",
    icon: "git-branch",
    prompt:
      "先检索我不同时间、不同来源（文章、电子书、播客或视频）的真实划线、收藏与阅读记录，从中挑出 2～3 条表面看似毫不相干、背后却有深层共同规律的真实内容，讲清它们之间意想不到的跨界关联；可用一个精炼的关系图或 sip-ui compare / digest 卡片呈现连接脉络，并附上可点击回跳的原出处。控制在 450 字以内，每次都换全新组合，带给我「原来如此」的惊喜感。",
  },
  {
    id: "devils-advocate",
    label: "唱个反调",
    tooltip: "站在聪明犀利的反方立场，帮你找最近关注主题里的盲区与反例",
    icon: "columns",
    prompt:
      "先回顾我近期高频阅读、划线、收藏和偏好中的核心关注主题，挑 1 个我最容易默认认同的观点，扮演一位聪明、讲证据但不抬杠的反方思考者，给出 2 个有据可查的反例、隐性代价或认知盲区（适合时可用 sip-ui compare 正反对照卡呈现）。语气克制真诚不说教，500 字以内，每次换一个不同切入点，帮我打破信息茧房。",
  },
  {
    id: "pop-quiz",
    label: "随堂抽考",
    tooltip: "从你近 30 天真实划线与收藏里出 3 道生活场景趣味选择题",
    icon: "highlighter",
    prompt:
      "先检索我最近 30 天真实的划线、收藏文章、电子书或播客学习记录，精选 3 个最值得记住的知识点，使用原生 sip-ui recall 互动选择题卡片出 3 道结合具体工作或生活场景的趣味选择题（每题带简短解析和真实原出处，避免死记硬背）。每次抽不同内容，帮我用 1 分钟唤醒吃灰收藏。",
  },
  {
    id: "mind-slice",
    label: "思想切片",
    tooltip: "用你近 7 天的真实读/听/划足迹，生成一份轻松幽默的本周脑内切片",
    icon: "compass",
    prompt: buildMindSlicePrompt(),
    buildPrompt: buildMindSlicePrompt,
  },
  {
    id: "letter-to-me",
    label: "一封来信",
    tooltip: "结合你在 Sip 里的真实阅读与思考足迹，写一封不讨好、只属于你的信",
    icon: "mail",
    prompt: buildLetterToMePrompt(),
    buildPrompt: buildLetterToMePrompt,
  },
];
