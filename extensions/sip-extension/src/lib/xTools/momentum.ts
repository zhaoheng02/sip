/**
 * [INPUT]: 本次浏览中多次观察到的帖子浏览、转发、评论与点赞数和发布时间。
 * [OUTPUT]: 计算浏览速度、最近增量、互动率和同龄帖对比分；在帖子时间旁显示火苗速度标记，点开查看详情。
 * [POS]: X 增强功能之一。默认关闭。只在本机观察计算，不是爆款概率，也不还原 X 推荐算法。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { ARTICLE, isDarkPage, postTime, readPost, type XPost, type XPostMetrics } from "./dom.ts";

const HOUR = 3_600_000;
const MIN_AGE = 10 / 60;
type MetricKey = keyof XPostMetrics;
const INTERACTIONS: Array<Exclude<MetricKey, "views">> = ["reposts", "replies", "likes"];

export interface Observation {
  id: string;
  createdAt: number;
  at: number;
  metrics: XPostMetrics;
}

export interface Performance {
  ageHours: number | null;
  metrics: XPostMetrics;
  rates: Record<"reposts" | "replies" | "likes", number | null>;
  viewsPerHour: number | null;
  recentViewsPerHour: number | null;
  recentViews: number | null;
  windowMinutes: number | null;
  peerCount: number;
  percentile: number | null;
  status: "observed" | "insufficient";
}

const count = (n: unknown): number | null => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null);
const median = (values: number[]): number | null => {
  const a = values.slice().sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length ? (a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2) : null;
};
const rank = (value: number, values: number[]) =>
  (values.filter((v) => v < value).length + 0.5 * values.filter((v) => v === value).length) / values.length;

export function performance(
  item: Pick<XPost, "id" | "createdAt" | "metrics">,
  { now = Date.now(), history = [] as Observation[], peers = [] as Observation[] } = {},
): Performance {
  const ageHours = Number.isFinite(item.createdAt) && item.createdAt <= now ? (now - item.createdAt) / HOUR : null;
  const metrics: XPostMetrics = {
    views: count(item.metrics.views),
    reposts: count(item.metrics.reposts),
    replies: count(item.metrics.replies),
    likes: count(item.metrics.likes),
  };
  const ready = ageHours !== null && ageHours >= MIN_AGE && metrics.views !== null;
  const rates = Object.fromEntries(
    INTERACTIONS.map((k) => [k, metrics.views && metrics[k] !== null ? metrics[k]! / metrics.views : null]),
  ) as Performance["rates"];
  const viewsPerHour = ready ? metrics.views! / ageHours! : null;
  const observations = history
    .filter(
      (s) =>
        s.id === item.id &&
        s.createdAt === item.createdAt &&
        Number.isFinite(s.at) &&
        s.at >= item.createdAt &&
        s.at <= now - 300_000 &&
        s.at >= now - HOUR &&
        count(s.metrics.views) !== null &&
        metrics.views !== null &&
        s.metrics.views! <= metrics.views,
    )
    .sort((a, b) => a.at - b.at);
  const base = metrics.views !== null ? observations[0] : undefined;
  const recentViewsPerHour = base ? (metrics.views! - base.metrics.views!) / ((now - base.at) / HOUR) : null;
  // 只和发布时长相近的帖子比较，不跟两天前的帖子比，也不当成全站分位。
  const pool = [...new Map(peers.filter((p) => p.id !== item.id && p.at <= now && now - p.at <= 24 * HOUR).map((p) => [p.id, p])).values()]
    .filter((p) => {
      const age = (p.at - p.createdAt) / HOUR;
      return ready && age >= MIN_AGE && age >= ageHours! / 2 && age <= ageHours! * 2 && (count(p.metrics.views) ?? 0) > 0;
    });
  let percentile: number | null = null;
  if (ready && metrics.views! > 0 && pool.length >= 20) {
    const ranks = [rank(viewsPerHour!, pool.map((p) => p.metrics.views! / ((p.at - p.createdAt) / HOUR)))];
    // 经验贝叶斯平滑，避免一个互动或一次浏览左右结果。
    for (const k of INTERACTIONS) {
      const available = pool.filter((p) => count(p.metrics[k]) !== null);
      if (metrics[k] === null || available.length < 20) continue;
      const exposure = median(available.map((p) => p.metrics.views!))!;
      const prior = median(available.map((p) => p.metrics[k]! / p.metrics.views!))!;
      const smooth = (m: XPostMetrics) => (m[k]! + prior * exposure) / (m.views! + exposure);
      ranks.push(rank(smooth(metrics), available.map((p) => smooth(p.metrics))));
    }
    if (ranks.length >= 3) percentile = Math.round(median(ranks)! * 100);
  }
  return {
    ageHours,
    metrics,
    rates,
    viewsPerHour,
    recentViewsPerHour,
    recentViews: base ? metrics.views! - base.metrics.views! : null,
    windowMinutes: base ? Math.round((now - base.at) / 60000) : null,
    peerCount: pool.length,
    percentile,
    status: ready ? "observed" : "insufficient",
  };
}

export class MomentumTracker {
  private posts = new Map<string, Observation[]>();

  observe(item: Pick<XPost, "id" | "createdAt" | "metrics">, now = Date.now()): Performance {
    let history = this.posts.get(item.id) ?? [];
    if (history[0]?.createdAt !== item.createdAt) history = [];
    const last = history.at(-1);
    const entry: Observation = { id: item.id, createdAt: item.createdAt, at: now, metrics: { ...item.metrics } };
    if (!last || now - last.at >= 60_000) history.push(entry);
    else if (history.length > 1) history[history.length - 1] = entry;
    this.posts.delete(item.id);
    this.posts.set(item.id, history.slice(-60));
    while (this.posts.size > 500) this.posts.delete(this.posts.keys().next().value!);
    return performance(item, { now, history, peers: [...this.posts.values()].map((h) => h.at(-1)!) });
  }
}

export function compactRate(n: number | null): string {
  if (n === null) return "数据不足";
  if (n < 1000) return `${Math.round(n)}/小时`;
  return new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 }).format(n) + "/小时";
}

// ---------------------------------------------------------------- 界面

const FLAME =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>';

const BADGE_CSS = `
.sip-xm{display:inline-flex;align-items:center;flex:none;align-self:center;margin-left:6px;line-height:1}
.sip-xm-btn{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:3px;height:20px;padding:0 5px;border-radius:5px;cursor:pointer;white-space:nowrap;
  font:12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;font-variant-numeric:tabular-nums;color:rgb(113,118,123);transition:background-color .15s ease,color .15s ease}
.sip-xm-btn svg{width:13px;height:13px;flex:none}
.sip-xm-btn.hot{color:#ea580c}
.sip-xm-btn:hover,.sip-xm-btn[aria-expanded=true]{background:rgba(113,118,123,.14)}
.sip-xm-btn:active{background:rgba(113,118,123,.24)}
.sip-xm-btn:focus-visible{outline:2px solid #ea580c;outline-offset:1px}
`;

const PANEL_CSS = `
:host{all:initial}
.panel{position:fixed;z-index:2147483600;width:min(320px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;box-sizing:border-box;padding:14px 16px;border-radius:10px;
  font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;background:var(--bg);color:var(--ink);border:1px solid var(--line);box-shadow:0 10px 32px rgba(0,0,0,.18)}
.panel[hidden]{display:none}
h3{margin:0 0 2px;font-size:14px;font-weight:600}
.verdict{margin:0 0 10px;color:var(--muted);font-size:12px}
.speed{display:grid;gap:2px;margin-bottom:12px}
.speed strong{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}
.speed span{color:var(--muted);font-size:12px}
dl{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:0 0 12px}
dl div{display:grid;gap:1px;padding:8px 6px;border-radius:8px;background:var(--soft);text-align:center}
dt{color:var(--muted);font-size:11px}
dd{margin:0;font-weight:600;font-variant-numeric:tabular-nums}
small{color:var(--muted);font-size:10.5px;font-variant-numeric:tabular-nums}
.note{margin:0;color:var(--muted);font-size:11.5px;line-height:1.6}
`;

function fmt(n: number | null): string {
  return n === null ? "—" : n.toLocaleString();
}

export class XMomentum {
  private enabled = false;
  private tracker = new MomentumTracker();
  private latest = new Map<string, { post: XPost; perf: Performance }>();
  private host: HTMLElement | null = null;
  private panel: HTMLElement | null = null;
  private openId = "";
  private openButton: HTMLElement | null = null;
  private views: Map<string, number>;

  constructor(views: Map<string, number>) {
    this.views = views;
    document.addEventListener("pointerdown", (e) => {
      if (this.openId && this.host && !e.composedPath().includes(this.host) && !e.composedPath().includes(this.openButton as EventTarget)) this.close();
    }, true);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.openId) this.close(true);
    }, true);
    window.addEventListener("scroll", () => this.openId && this.close(), { passive: true });
    window.addEventListener("resize", () => this.openId && this.close());
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (on && !document.getElementById("sip-xm-style")) {
      const style = document.createElement("style");
      style.id = "sip-xm-style";
      style.textContent = BADGE_CSS;
      (document.head ?? document.documentElement).append(style);
    }
    if (!on) {
      this.close();
      document.querySelectorAll(".sip-xm").forEach((n) => n.remove());
    }
  }

  scan(now = Date.now()): void {
    if (!this.enabled) return;
    document.querySelectorAll(ARTICLE).forEach((article) => this.paint(article, now));
  }

  private paint(article: Element, now: number): void {
    const post = readPost(article);
    const time = postTime(article);
    const anchor = time?.closest("a");
    const existing = article.querySelector<HTMLElement>(".sip-xm");
    if (!post || !anchor) {
      existing?.remove();
      return;
    }
    const exact = this.views.get(post.id);
    if (exact != null) post.metrics.views = exact;
    const perf = this.tracker.observe(post, now);
    this.latest.set(post.id, { post, perf });
    if (this.latest.size > 500) this.latest.delete(this.latest.keys().next().value!);
    const speed = perf.recentViewsPerHour ?? perf.viewsPerHour;
    if (speed === null) {
      existing?.remove();
      return;
    }
    const badge = existing && existing.dataset.id === post.id ? existing : this.badge(post.id);
    if (existing && existing !== badge) existing.remove();
    if (badge.previousElementSibling !== anchor) anchor.after(badge);
    const btn = badge.firstElementChild as HTMLElement;
    const label = compactRate(speed).replace("/小时", "/时");
    const text = btn.lastElementChild as HTMLElement;
    if (text.textContent !== label) text.textContent = label;
    btn.classList.toggle("hot", (perf.percentile ?? 0) >= 80);
    const aria = `传播表现 ${compactRate(speed)}，查看详情`;
    if (btn.getAttribute("aria-label") !== aria) btn.setAttribute("aria-label", aria);
    if (this.openId === post.id) this.fill();
  }

  private badge(id: string): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "sip-xm";
    wrap.dataset.id = id;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sip-xm-btn";
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML = `${FLAME}<span></span>`;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.openId === id) this.close();
      else this.open(id, btn);
    });
    wrap.append(btn);
    return wrap;
  }

  private ensurePanel(): HTMLElement {
    if (this.panel && this.host?.isConnected) return this.panel;
    this.host = document.createElement("sip-x-momentum");
    const root = this.host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = PANEL_CSS;
    this.panel = document.createElement("section");
    this.panel.className = "panel";
    this.panel.setAttribute("role", "dialog");
    this.panel.setAttribute("aria-label", "传播表现");
    this.panel.hidden = true;
    root.append(style, this.panel);
    document.documentElement.append(this.host);
    return this.panel;
  }

  private open(id: string, btn: HTMLElement): void {
    this.close();
    this.openId = id;
    this.openButton = btn;
    btn.setAttribute("aria-expanded", "true");
    const panel = this.ensurePanel();
    const dark = isDarkPage();
    for (const [k, v] of Object.entries(dark
      ? { bg: "#16181c", ink: "#e7e9ea", line: "#2f3336", muted: "#8b98a5", soft: "#202327" }
      : { bg: "#fff", ink: "#0f1419", line: "#e5e7eb", muted: "#536471", soft: "#f4f5f6" })) {
      this.host!.style.setProperty(`--${k}`, v);
    }
    this.fill();
    panel.hidden = false;
    const r = btn.getBoundingClientRect();
    const box = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(12, Math.min(r.left, innerWidth - box.width - 12))}px`;
    const below = r.bottom + 8;
    panel.style.top = `${below + box.height < innerHeight - 12 ? below : Math.max(12, r.top - box.height - 8)}px`;
  }

  private fill(): void {
    const data = this.latest.get(this.openId);
    if (!data || !this.panel) return;
    const { perf } = data;
    const speed = perf.recentViewsPerHour ?? perf.viewsPerHour;
    const cells = ([["views", "浏览"], ["reposts", "转发"], ["replies", "评论"], ["likes", "赞"]] as Array<[MetricKey, string]>)
      .map(([k, name]) => {
        const rate = k === "views" ? null : perf.rates[k];
        return `<div><dt>${name}</dt><dd>${fmt(perf.metrics[k])}</dd>${rate != null ? `<small>${(rate * 100).toFixed(2)}%</small>` : ""}</div>`;
      })
      .join("");
    const sub = perf.recentViewsPerHour != null
      ? `近 ${perf.windowMinutes} 分钟新增 ${fmt(perf.recentViews)} 次浏览`
      : "发布以来的平均浏览速度";
    this.panel.innerHTML = `
      <h3>传播表现</h3>
      <p class="verdict">${perf.percentile == null ? `同龄对比样本 ${perf.peerCount} 条，满 20 条后给出参考分` : `同龄参考分 ${perf.percentile}/100`}</p>
      <div class="speed"><strong>${compactRate(speed)}</strong><span>${sub}</span></div>
      <dl>${cells}</dl>
      <p class="note">只用本次浏览看到的帖子在本机计算。参考分比较发布时长相近帖子的浏览速度和互动率，不是爆款概率。停留 5 分钟以上会显示最近增长。</p>`;
  }

  private close(restoreFocus = false): void {
    if (!this.openId) return;
    this.openId = "";
    if (this.panel) this.panel.hidden = true;
    this.openButton?.setAttribute("aria-expanded", "false");
    if (restoreFocus) this.openButton?.focus({ preventScroll: true });
    this.openButton = null;
  }
}
