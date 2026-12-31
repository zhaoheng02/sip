/**
 * [INPUT]: assistant 给出会话、提醒偏好与草稿守卫。sipApi 运行本地匹配和协作。
 * [OUTPUT]: 小歪独立入口、线索、记忆控制和单任务生命周期。全文重试沿用原编号与标题。丢弃过期回执。
 * [POS]: 与聊天流分离。离开页面仍继续，只有用户选择保留才写入当前对话。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { effect, signal } from "nsh";
import { sipApi } from "../api/client";
import { activeChannel, activeArticle, notify } from "./appStore";
import { assistantConfig, assistantLoaded, assistantBusy, assistantSessionId, inXiaowai,
  openLearningAssistant, appendAssistantLocalTurn, resolvedAssistantModel, switchingSession } from "./assistant";
import { resolvedUiLocale, t } from "../utils/i18n";
import type { AssistantConfig, XiaowaiItem, XiaowaiReport } from "../types";

export const xiaowaiItem = signal<XiaowaiItem | null>(null);
export const xiaowaiSearches = signal<string[]>([]);
export const xiaowaiNotice = signal(false);
const taskNotice = signal(false);
const pending = signal(false);
const reviewing = () => inXiaowai() && activeChannel().mode === "assistant";
export const noticeKey = () => taskNotice() ? task()?.jobId : xiaowaiItem()?.id;
let generation = 0;
let searchRevision = 0;
let lastScan = 0;
let lastShown = "";
let alertDate = "";

function localDate(d: Date) {
  return [d.getFullYear(), String(d.getMonth()+1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}
export function quietForCat(config: AssistantConfig, now: Date) {
  const h = now.getHours(), a = config.quietHoursStart, b = config.quietHoursEnd;
  return a > b ? h >= a || h < b : h >= a && h < b;
}

function historyOn() {
  return assistantLoaded() && assistantConfig().learningHistoryEnabled !== false;
}

export function rememberSearch(q: string) {
  if (!historyOn() || !q.trim()) return;
  const rev = ++searchRevision;
  void sipApi.xiaowaiWatch({ action: "search", query: q.trim() }).then(r => {
    if (rev !== searchRevision || !historyOn()) return;
    xiaowaiSearches.set(r.searches ?? []);
    generation++;
    lastScan = 0;
  }).catch(() => {});
}

function resetWatch() {
  searchRevision++;
  generation++;
  lastScan = 0;
  pending.set(false);
  xiaowaiItem.set(null);
  xiaowaiSearches.set([]);
}

export async function clearSearches() {
  try {
    await sipApi.xiaowaiWatch({action:"clearSearches"});
    resetWatch();
  } catch (e) { notify(String(e), "error"); }
}

export function dismissItem() {
  const item = xiaowaiItem();
  if (!item) return;
  generation++;
  xiaowaiItem.set(null);
  pending.set(false);
  void sipApi.xiaowaiWatch({action:"dismiss",id:item.id}).catch(e => notify(String(e), "error"));
}

export async function checkXiaowai(manual = false, entering = false) {
  if (!historyOn() || assistantConfig().privateSessions?.includes("0")) return;
  if (!manual && !entering && (!assistantConfig().heartbeatEnabled || Date.now() - lastScan < 180_000 || reviewing())) return;
  const rev = ++generation;
  lastScan = Date.now();
  try {
    const reply = await sipApi.xiaowaiWatch({action:"peek",language:resolvedUiLocale()});
    if (generation !== rev || !historyOn()) return;
    xiaowaiSearches.set(reply.searches ?? []);
    const item = reply.item ?? null;
    xiaowaiItem.set(item);
    pending.set(Boolean(item && (item.id !== lastShown || pending()) && !reviewing()));
    if (item && reviewing()) lastShown = item.id;
    if (manual && !item) notify(t("xiaowai.none"));
  } catch (e) {
    if (manual && rev === generation) notify(String(e), "error");
  }
}

export async function openXiaowai() {
  await openLearningAssistant(true);
  if (!reviewing()) return;
  taskNotice.set(false);
  pending.set(false);
  const item = xiaowaiItem();
  if (item) lastShown = item.id;
  else if (!task()) void checkXiaowai(false, true);
}

// 在首页停稳后检查。正文、播放、弹窗和安静时段不触发动效。
export function watchXiaowai(blocked: () => boolean) {
  const clock = signal(Date.now());
  const interval = setInterval(() => clock.set(Date.now()), 60_000);
  let privacy = "";
  effect(() => {
    const cfg = assistantConfig();
    const key = JSON.stringify([cfg.learningHistoryEnabled, cfg.crossSessionEnabled, cfg.privateSessions]);
    if (!assistantLoaded() || key === privacy) return;
    if (privacy) resetWatch();
    privacy = key;
    if (cfg.learningHistoryEnabled !== false) {
      const rev = ++searchRevision;
      void sipApi.xiaowaiWatch({action:"list"}).then(r => {
        if (rev === searchRevision) xiaowaiSearches.set(r.searches ?? []);
      }).catch(() => {});
    }
  });
  effect(() => {
    const item = xiaowaiItem();
    if (item && activeArticle()?.id === item.articleId) dismissItem();
  });
  effect(() => {
    const now = new Date(clock());
    const cfg = assistantConfig();
    const day = localDate(now);
    const mode = activeChannel().mode;
    const idle = mode === "recommend" || mode === "discover" || mode === "stats"
      || ((mode === "all" || mode === "qiaomu") && !activeArticle());
    const awake = idle && !blocked() && !quietForCat(cfg, now) && cfg.heartbeatEnabled;
    const cap = cfg.proactiveCountDate === day ? cfg.proactiveCountToday : 0;
    const allowed = historyOn() && cfg.unreadProactiveStreak < 2 && cap < cfg.dailyProactiveCap;
    const item = xiaowaiItem();
    const fresh = pending() && item && (alertDate !== day || lastShown === item.id);
    if (awake && allowed && fresh) { alertDate = day; lastShown = item.id; }
    xiaowaiNotice.set(Boolean(awake && (taskNotice() || allowed && fresh)));
    if (!awake || !allowed) return;
    const timer = setTimeout(() => void checkXiaowai(), 1600);
    return () => clearTimeout(timer);
  });
  return () => { clearInterval(interval); resetWatch(); xiaowaiNotice.set(false); };
}

interface Task {
  jobId: string;
  sessionId: string;
  question: string;
  context: string;
  article?: Pick<XiaowaiItem, "articleId" | "title">;
  stage: "working" | "synthesizing" | "ready" | "failed";
  progress?: { part: number; parts: number };
  report?: XiaowaiReport;
  error?: string;
}
export const task = signal<Task | null>(null);
export const savingTask = signal(false);
export const teamBusy = () => task()?.stage === "working" || task()?.stage === "synthesizing";
let serial = 0;
export function cancelTeam() {
  const old = task();
  if (!old || savingTask()) return;
  const busy = teamBusy();
  task.set(null);
  taskNotice.set(false);
  if (busy) void sipApi.xiaowaiJob("cancel",old.jobId).catch(e => notify(String(e),"error"));
}
export function articleCoverage(report?: XiaowaiReport) {
  const info = report?.article;
  return info ? t("xiaowai.coverage", { chars: info.chars, parts: info.parts }) : "";
}

export async function saveTeam() {
  const current = task();
  if (!current?.report || current.sessionId !== assistantSessionId() || !inXiaowai() || assistantBusy() || switchingSession() || savingTask()) return;
  savingTask.set(true);
  try {
    const r = current.report;
    const body = [articleCoverage(r), r.answer, ...(r.sources ?? []), ...r.workers.map(w => "### " + w.name + "\n\n" + w.answer)].filter(Boolean).join("\n\n");
    if (await appendAssistantLocalTurn({sessionId: current.sessionId, userContent:current.question, assistantContent:body})) {
      task.set(null);
      taskNotice.set(false);
    }
  } finally { savingTask.set(false); }
}

export async function startTeam(question: string, context = "", article?: Task["article"]) {
  if (!inXiaowai() || !question.trim() || teamBusy() || savingTask() || switchingSession() || assistantBusy()) return false;
  const jobId = "xw-" + Date.now() + "-" + (++serial);
  const current: Task = { jobId, sessionId:assistantSessionId(), question:question.trim(), context, article, stage:"working" };
  task.set(current);
  taskNotice.set(false);
  const alive = () => task()?.jobId === jobId;
  const timer = setInterval(() => {
    if (!alive() || task()?.stage !== "working") return;
    void sipApi.xiaowaiJob("status",jobId).then(s => {
      const active = task();
      if (active?.jobId !== jobId || active.stage !== "working") return;
      if (s.stage === "synthesizing") task.set({...current, stage:"synthesizing"});
      else if (s.part && s.parts && s.part > (active.progress?.part ?? 0)) {
        task.set({...current, progress:{part:s.part, parts:s.parts}});
      }
    }).catch(() => {});
  }, 1500);
  try {
    const model = resolvedAssistantModel();
    const override = model.source === "session" ? {providerId:model.providerId,model:model.model} : {};
    const mode = article
      ? { action:"runArticle" as const, articleId:article.articleId, articleTitle:article.title }
      : { action:"run" as const };
    const report = await sipApi.xiaowaiTeam({...mode, ...override, sessionId:current.sessionId, jobId, question:current.question, context, language:resolvedUiLocale()});
    if (!alive()) return false;
    if (!report.answer?.trim() || !report.workers?.length || (article && !report.article)) throw new Error(t("xiaowai.empty"));
    task.set({...current, stage:"ready",report});
    return true;
  } catch (e) {
    const error = String(e);
    const message = error.includes("XIAOWAI_NO_BODY") ? t("xiaowai.noBody")
      : error.includes("XIAOWAI_TOO_LONG") ? t("xiaowai.tooLong") : error;
    if (alive()) task.set({...current,stage:"failed",error:message});
    return false;
  } finally {
    clearInterval(timer);
    if (alive() && !reviewing()) taskNotice.set(true);
  }
}
