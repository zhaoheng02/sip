/**
 * [INPUT]: X 网页自己请求的 GraphQL / REST 响应与帖子 React 属性。
 * [OUTPUT]: 通过 postMessage 提供帖子浏览量与当前账号已关注的用户信息，不发起任何额外请求。
 * [POS]: 由 x-tools 内容脚本在 document_start 注入页面上下文。展示与开关留在隔离内容脚本。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
(() => {
  if (window.__SIP_X_HOOK_INSTALLED__) return;
  window.__SIP_X_HOOK_INSTALLED__ = true;

  const wantApi = (u) =>
    /\/i\/api\/(?:graphql|2)\//.test(u) &&
    !/\/(?:client_event|badge_count|live_pipeline|dm\/|notifications\/badge|grok)/i.test(u);
  const MAX_VIEWS = 5000;
  const MAX_USERS = 5000;
  const MAX_QUEUE = 60;
  const views = new Map();
  const users = new Map();
  const queue = [];
  let draining = false;
  let paused = false;

  const scheduleIdle =
    typeof window.requestIdleCallback === "function"
      ? (fn) => window.requestIdleCallback(fn, { timeout: 120 })
      : (fn) => setTimeout(fn, 0);

  const post = (map) => {
    if (Object.keys(map).length) window.postMessage({ source: "sip-x-hook", type: "VIEWS", views: map }, location.origin);
  };

  const postUsers = (list) => {
    if (list.length) window.postMessage({ source: "sip-x-hook", type: "FOLLOWING", users: list }, location.origin);
  };

  const remember = (map, id, val, max) => {
    if (map.size >= max && !map.has(id)) map.delete(map.keys().next().value);
    map.set(id, val);
  };

  function collect(root, viewsOut, usersOut, maxDepth) {
    const seen = new Set();
    const stack = [[root, 0]];
    while (stack.length) {
      const [o, d] = stack.pop();
      if (!o || typeof o !== "object" || seen.has(o)) continue;
      seen.add(o);
      if (Array.isArray(o)) {
        if (d < maxDepth) for (let i = 0; i < o.length; i++) stack.push([o[i], d + 1]);
        continue;
      }
      const tweetLike = o.views != null || o.ext_views != null || o.legacy != null || o.full_text != null || o.conversation_id_str != null;
      const raw = o.views?.count ?? o.ext_views?.count ?? o.ext?.views?.r?.ok?.count ?? (tweetLike ? o.views_count : null);
      const id = o.rest_id ?? o.legacy?.id_str ?? o.id_str;
      if (raw != null && id && /^\d+$/.test(String(id)) && /^\d+$/.test(String(raw))) {
        const key = String(id);
        const n = Number(raw);
        if (views.get(key) !== n) {
          remember(views, key, n, MAX_VIEWS);
          viewsOut[key] = n;
        }
      }
      if (usersOut) {
        const rel =
          typeof o.relationship_perspectives?.following === "boolean"
            ? o.relationship_perspectives.following
            : typeof o.legacy?.following === "boolean"
              ? o.legacy.following
              : typeof o.following === "boolean"
                ? o.following
                : null;
        if (rel !== null) {
          const screenName = o.core?.screen_name ?? o.legacy?.screen_name ?? o.screen_name;
          if (typeof screenName === "string" && /^[a-zA-Z0-9_]{1,15}$/.test(screenName)) {
            const handle = screenName.toLowerCase();
            const prev = users.get(handle);
            const displayName = String(o.core?.name ?? o.legacy?.name ?? o.name ?? "").trim().slice(0, 80) || prev?.displayName || "";
            const avatar = String(o.avatar?.image_url ?? o.legacy?.profile_image_url_https ?? o.profile_image_url_https ?? "") || prev?.avatar || "";
            const stamp = `${rel ? 1 : 0}|${displayName}|${avatar}`;
            if (prev?.stamp !== stamp) {
              const entry = { handle, displayName, avatar, following: rel, stamp };
              remember(users, handle, entry, MAX_USERS);
              usersOut.set(handle, { handle, displayName, avatar, following: rel });
            }
          }
        }
      }
      if (d >= maxDepth) continue;
      let keys;
      try {
        keys = Object.keys(o);
      } catch {
        continue;
      }
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === "return" || k === "child" || k === "sibling" || k === "stateNode" || k === "_owner") continue;
        let v;
        try {
          v = o[k];
        } catch {
          continue;
        }
        if (v && typeof v === "object" && !(v instanceof Node) && v !== window) stack.push([v, d + 1]);
      }
    }
  }

  // -- 首屏数据可能早于本脚本到达。按需从尚未显示浏览量的帖子 React 属性补读。 --
  function probe() {
    const out = {};
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    for (let i = 0; i < articles.length; i++) {
      if (articles[i].querySelector(".sip-xv")) continue;
      for (const el of [articles[i], articles[i].querySelector('[role="group"]')]) {
        if (!el) continue;
        const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
        let fiber = key ? el[key] : null;
        for (let step = 0; fiber && step < 25; step++, fiber = fiber.return) {
          if (fiber.memoizedProps && typeof fiber.memoizedProps === "object") collect(fiber.memoizedProps, out, null, 3);
        }
      }
    }
    post(out);
  }

  const parseOne = (body) => {
    if (paused) return;
    try {
      if (typeof body === "string" && !body.includes('"views"') && !body.includes('"following"')) return;
      const data = typeof body === "string" ? JSON.parse(body) : body;
      if (!data || typeof data !== "object") return;
      const viewsOut = {};
      const usersOut = new Map();
      collect(data, viewsOut, usersOut, 30);
      post(viewsOut);
      if (usersOut.size) postUsers([...usersOut.values()]);
    } catch {
      /* 非 JSON 响应 */
    }
  };

  const drain = (deadline) => {
    draining = false;
    if (paused) {
      queue.length = 0;
      return;
    }
    while (queue.length) {
      parseOne(queue.shift());
      if (deadline && !deadline.didTimeout && deadline.timeRemaining() < 4) break;
    }
    if (queue.length) {
      draining = true;
      scheduleIdle(drain);
    }
  };

  const handle = (body) => {
    if (paused || !body) return;
    if (typeof body === "string" && !body.includes('"views"') && !body.includes('"following"')) return;
    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push(body);
    if (!draining) {
      draining = true;
      scheduleIdle(drain);
    }
  };

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.source !== "sip-x-tools") return;
    if (e.data.type === "ASK") {
      post(Object.fromEntries(views));
      const followed = [];
      for (const u of users.values()) {
        if (u.following) followed.push({ handle: u.handle, displayName: u.displayName, avatar: u.avatar, following: true });
      }
      postUsers(followed);
    } else if (e.data.type === "PROBE" && !paused) probe();
    else if (e.data.type === "PAUSE") paused = e.data.paused === true;
  });

  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    if (wantApi(String(url))) {
      this.addEventListener("load", () => {
        if (paused || this.status !== 200) return;
        try {
          const body = this.responseType === "json"
            ? this.response
            : !this.responseType || this.responseType === "text" ? this.responseText : null;
          if (body) handle(body);
        } catch {
          /* 读取失败不影响页面 */
        }
      });
    }
    return open.apply(this, arguments);
  };

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    window.fetch = function (input) {
      const p = nativeFetch.apply(this, arguments);
      const url = String(input?.url ?? input);
      if (!paused && wantApi(url)) {
        p.then((r) => r.ok && r.clone().text().then(handle)).catch(() => {});
      }
      return p;
    };
  }
})();
