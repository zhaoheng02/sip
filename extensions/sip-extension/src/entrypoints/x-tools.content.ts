/**
 * [INPUT]: X 网页、本地偏好、后台通讯录接口与页面钩子转发的浏览量。
 * [OUTPUT]: 在 document_start 注入只读钩子；按设置启用浏览量、传播表现和常用 @，偏好变更即时生效。
 * [POS]: 只在 x.com / twitter.com 运行。拼音词典留在后台，本脚本保持轻量。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { matchesDomain, normalizeHost } from "../lib/domainRules";
import { getBrowserRuntime, loadSettings, sendBgMessage, watchSettings } from "../lib/storage";
import type { ExtSettings } from "../lib/types";
import type { XContact, XContactOp } from "../lib/xTools/contacts";
import { ARTICLE, USER_CELL, currentOwner, readFollowingCells } from "../lib/xTools/dom";
import { XInteractionTracker } from "../lib/xTools/interactions";
import { XMentionPicker } from "../lib/xTools/mentionPicker";
import { XMomentum } from "../lib/xTools/momentum";
import { XViewCounts } from "../lib/xTools/viewCounts";

function injectHook(): void {
  const root = document.documentElement;
  if (!root || root.dataset.sipXHook === "1") return;
  root.dataset.sipXHook = "1";
  const getUrl = (getBrowserRuntime()?.runtime as { getURL?: (p: string) => string } | undefined)?.getURL;
  if (!getUrl) return;
  try {
    const script = document.createElement("script");
    script.src = getUrl("x-hook.js");
    script.async = false;
    script.onload = () => script.remove();
    (document.head ?? root).appendChild(script);
  } catch {
    // Safari 可能因网站 CSP 拦截。浏览量改从操作栏标签读取。
  }
}

async function contactOp<T>(op: XContactOp): Promise<T> {
  const res = await sendBgMessage<{ ok?: boolean; data?: T; error?: string }>({ type: "SIP_X_CONTACTS", ...op });
  if (!res?.ok) throw new Error(res?.error || "扩展已更新，请刷新 X 页面");
  return res.data as T;
}

const domReady = () =>
  document.readyState === "loading"
    ? new Promise<void>((resolve) => document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
    : Promise.resolve();

export default defineContentScript({
  matches: ["*://x.com/*", "*://twitter.com/*", "*://mobile.x.com/*", "*://mobile.twitter.com/*"],
  runAt: "document_start",
  async main() {
    injectHook();
    const views = new Map<string, number>();
    const post = (type: string, extra: Record<string, unknown> = {}) =>
      window.postMessage({ source: "sip-x-tools", type, ...extra }, location.origin);
    let scheduled = false;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      setTimeout(() => {
        scheduled = false;
        scan();
      }, 180);
    };
    const FOLLOW_DEBOUNCE_MS = 1000;
    const pendingFollow = new Map<string, { handle: string; displayName: string; avatar: string; following: boolean }>();
    const seenFollow = new Map<string, string>();
    let followTimer: ReturnType<typeof setTimeout> | null = null;
    let owner = "";

    const flushFollowing = (): Promise<void> => {
      if (followTimer) {
        clearTimeout(followTimer);
        followTimer = null;
      }
      if (!pendingFollow.size || !owner || !settings.xMentionsEnabled || !active()) return Promise.resolve();
      const who = owner;
      const batch = [...pendingFollow.values()].slice(0, 200);
      for (const item of batch) pendingFollow.delete(item.handle);
      const req = contactOp<{ added?: number }>({ op: "follow", owner: who, items: batch })
        .then(() => {})
        .catch(() => {});
      if (pendingFollow.size) followTimer = setTimeout(() => void flushFollowing(), FOLLOW_DEBOUNCE_MS);
      return req;
    };
    const queueFollowing = (
      items: Array<{ handle?: string; displayName?: string; avatar?: string; following?: boolean }>,
    ) => {
      for (const item of items) {
        const handle = typeof item?.handle === "string" ? item.handle.toLowerCase() : "";
        if (!handle || typeof item.following !== "boolean") continue;
        const displayName = typeof item.displayName === "string" ? item.displayName : "";
        const avatar = typeof item.avatar === "string" ? item.avatar : "";
        const stamp = `${item.following ? 1 : 0}|${displayName}|${avatar}`;
        if (seenFollow.get(handle) === stamp) continue;
        if (seenFollow.size >= 5000 && !seenFollow.has(handle)) seenFollow.delete(seenFollow.keys().next().value!);
        seenFollow.set(handle, stamp);
        pendingFollow.set(handle, { handle, displayName, avatar, following: item.following });
      }
      if (pendingFollow.size && !followTimer && owner && settings.xMentionsEnabled && active()) {
        followTimer = setTimeout(() => void flushFollowing(), FOLLOW_DEBOUNCE_MS);
      }
    };
    window.addEventListener("message", (e) => {
      if (e.source !== window || e.data?.source !== "sip-x-hook") return;
      if (e.data.type === "VIEWS") {
        const incoming = e.data.views;
        if (!incoming || typeof incoming !== "object") return;
        let changed = false;
        for (const [id, n] of Object.entries(incoming)) {
          if (!/^\d+$/.test(id) || typeof n !== "number" || !Number.isFinite(n) || views.get(id) === n) continue;
          if (views.size >= 5000 && !views.has(id)) views.delete(views.keys().next().value!);
          views.set(id, n);
          changed = true;
        }
        if (changed) schedule();
      } else if (e.data.type === "FOLLOWING" && Array.isArray(e.data.users)) {
        queueFollowing(e.data.users);
      }
    });

    // -- 懒加载通讯录：平时不在页面驻留全量联系人，打开 @ 时先落盘待写入关注再拉取。 --
    const picker = new XMentionPicker({
      list: async (who) => {
        if (who === owner && pendingFollow.size) await flushFollowing();
        return contactOp<XContact[]>({ op: "list", owner: who });
      },
      use: (who, handle) => void contactOp({ op: "use", owner: who, handle }).catch(() => {}),
      manage: async () => {
        const res = await sendBgMessage<{ ok?: boolean; error?: string }>({ type: "SIP_OPEN_OPTIONS_X" });
        if (!res?.ok) throw new Error(res?.error || "无法打开扩展设置页");
      },
    });
    const tracker = new XInteractionTracker({
      interact: (who, kind, p) =>
        void contactOp({
          op: "interact",
          owner: who,
          kind,
          postId: p.id,
          contact: { handle: p.handle, displayName: p.displayName, avatar: p.avatar },
        }).catch(() => {}),
    });
    const viewCounts = new XViewCounts(views, () => post("PROBE"));
    const momentum = new XMomentum(views);

    let settings: ExtSettings = await loadSettings();
    const active = () => settings.enabled && !matchesDomain(normalizeHost(location.hostname), settings.disabledDomains);
    let ticker: ReturnType<typeof setInterval> | null = null;

    function scan(): void {
      if (!document.body) return;
      viewCounts.scan();
      momentum.scan();
      picker.scan();
      if (!settings.xMentionsEnabled || !active()) return;
      const who = currentOwner();
      if (who !== owner) {
        owner = who;
        seenFollow.clear();
        pendingFollow.clear();
        if (who) {
          void contactOp({ op: "observe", owner: who }).catch(() => {});
          post("ASK");
        }
      }
      if (who) {
        if (document.querySelector(USER_CELL)) {
          const cells = readFollowingCells();
          if (cells.length) queueFollowing(cells);
        }
        if (pendingFollow.size && !followTimer) followTimer = setTimeout(() => void flushFollowing(), FOLLOW_DEBOUNCE_MS);
      }
    }

    function apply(): void {
      const on = active();
      viewCounts.setEnabled(on && settings.xViewCountsEnabled);
      momentum.setEnabled(on && settings.xMomentumEnabled);
      picker.setEnabled(on && settings.xMentionsEnabled);
      tracker.setEnabled(on && settings.xMentionsEnabled);
      const needHook = on && (settings.xViewCountsEnabled || settings.xMomentumEnabled || settings.xMentionsEnabled);
      post("PAUSE", { paused: !needHook });
      if (needHook) post("ASK");
      if (ticker) clearInterval(ticker);
      // 传播表现需要隔一段时间再看一次同一条帖子。
      ticker = on && settings.xMomentumEnabled ? setInterval(scan, 60_000) : null;
      schedule();
    }

    await domReady();
    apply();
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && pendingFollow.size) void flushFollowing();
    });
    window.addEventListener("pagehide", () => {
      if (pendingFollow.size) void flushFollowing();
    });
    watchSettings(() => {
      void loadSettings().then((next) => {
        settings = next;
        apply();
      });
    });
    const watched = `${ARTICLE},${USER_CELL},[contenteditable="true"],[data-testid="toolBar"],[role="dialog"],[data-testid="AppTabBar_Profile_Link"],[role="group"]`;
    const ours = (n: Node) => (n.nodeType === 1 ? (n as Element) : n.parentElement)?.closest?.(".sip-xv,.sip-xm,.sip-x-mention-host");
    new MutationObserver((records) => {
      for (const r of records) {
        if (ours(r.target)) continue;
        if (r.type === "attributes") {
          if (r.target.nodeType === 1 && (r.target as Element).matches('[role="group"]')) {
            schedule();
            return;
          }
          continue;
        }
        for (const n of r.addedNodes) {
          if (n.nodeType === 1 && ((n as Element).matches(watched) || (n as Element).querySelector(watched))) {
            schedule();
            return;
          }
        }
      }
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label"] });
  },
});
