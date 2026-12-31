/**
 * [INPUT]: 内置图标名、回退目录、远程清单和 D1。
 * [OUTPUT]: 校验社区投稿，返回含图标名的市场条目与统计。
 * [POS]: Worker 提供市场服务。桌面端自行绘制图标。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import iconStyles from "../../icon-styles.json";
import iconNames from "../../icons.json";
import fallbackRegistry from "../../registry/registry.json";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  REGISTRY_UPSTREAM_URL: string;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const UNPINNED_REF_RE = /\/(refs\/heads\/)?(main|master|HEAD)\//i;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_SCRIPT_BYTES = 512 * 1024;
const ALLOWED_CAPABILITIES = new Set([
  "exporter",
  "catalog",
  "feed",
  "importer",
  "sync",
  "comic",
  "translator",
  "assistant_tool",
  "hook",
]);
const ALLOWED_CATEGORIES = new Set([
  "export",
  "catalog",
  "feed",
  "import",
  "sync",
  "comic",
  "translate",
  "assistant",
  "automation",
]);
const ALLOWED_HOOK_EVENTS = new Set([
  "onArticleIngest",
  "onHighlightCreated",
  "onArticleRead",
  "onBookImported",
]);
const BANNED_CODE_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "eval()", re: /\beval\s*\(/ },
  { name: "new Function", re: /\bnew\s+Function\b/ },
  { name: "dynamic import()", re: /\bimport\s*\(/ },
  { name: "require()", re: /\brequire\s*\(/ },
  { name: "process.*", re: /\bprocess\./ },
  { name: "child_process", re: /\bchild_process\b/ },
];

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function computeBundleSha256(manifestRaw: string, scriptRaw: string | null): Promise<string> {
  if (scriptRaw === null) return sha256Hex(manifestRaw);
  return sha256Hex(`${manifestRaw}\n---\n${scriptRaw}`);
}

function jsonResponse(data: unknown, status = 200, cacheSeconds = 0): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    ...CORS_HEADERS,
  };
  if (cacheSeconds > 0) {
    headers["Cache-Control"] = `public, max-age=${cacheSeconds}`;
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function validatePinnedHttpsUrl(raw: string, label: string): URL | string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return `${label} 不是有效的 URL`;
  }
  if (parsed.protocol !== "https:") {
    return `${label} 必须使用 HTTPS 协议`;
  }
  if (UNPINNED_REF_RE.test(parsed.pathname)) {
    return `${label} 不能指向浮动分支（main / master / HEAD），请使用固定 Tag 或 Commit`;
  }
  return parsed;
}

async function handleMetric(request: Request, env: Env, kind: "view" | "install"): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { pluginId?: string; clientId?: string };
  const pluginId = String(body.pluginId || "").trim();
  if (!ID_RE.test(pluginId)) {
    return jsonResponse({ error: "Invalid pluginId" }, 400);
  }
  const now = Math.floor(Date.now() / 1000);
  const day = new Date().toISOString().slice(0, 10);
  const ip = request.headers.get("CF-Connecting-IP") || "anon";
  const clientHint = String(body.clientId || ip).slice(0, 64);
  const dedupeKey = await sha256Hex(`${kind}:${pluginId}:${day}:${clientHint}`);

  const inserted = await env.DB.prepare(
    "INSERT OR IGNORE INTO plugin_metric_dedupe (dedupe_key, created_at) VALUES (?, ?)"
  )
    .bind(dedupeKey, now)
    .run();

  if ((inserted.meta?.changes ?? 0) > 0) {
    const col = kind === "view" ? "views" : "installs";
    await env.DB.prepare(
      `INSERT INTO plugin_metrics (plugin_id, views, installs, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(plugin_id) DO UPDATE SET ${col} = ${col} + 1, updated_at = excluded.updated_at`
    )
      .bind(pluginId, kind === "view" ? 1 : 0, kind === "install" ? 1 : 0, now)
      .run();
  }

  const row = await env.DB.prepare(
    "SELECT plugin_id as pluginId, views, installs, updated_at as updatedAt FROM plugin_metrics WHERE plugin_id = ?"
  )
    .bind(pluginId)
    .first();

  return jsonResponse({ ok: true, metric: row ?? { pluginId, views: 0, installs: 0, updatedAt: now } });
}

async function handleSubmission(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as {
    manifestUrl?: string;
    repository?: string;
    contact?: string;
    liabilityAccepted?: boolean;
  };

  if (body.liabilityAccepted !== true) {
    return jsonResponse({ error: "提交前必须勾选并确认作者责任与合规声明（liabilityAccepted: true）" }, 400);
  }

  const manifestUrlCheck = validatePinnedHttpsUrl(String(body.manifestUrl || ""), "manifestUrl");
  if (typeof manifestUrlCheck === "string") {
    return jsonResponse({ error: manifestUrlCheck }, 400);
  }
  const manifestUrl = manifestUrlCheck.toString();

  let manifestRaw = "";
  try {
    const resp = await fetch(manifestUrl, { headers: { Accept: "application/json, text/plain, */*" } });
    if (!resp.ok) {
      return jsonResponse({ error: `拉取 manifest.json 失败（HTTP ${resp.status}）` }, 400);
    }
    manifestRaw = await resp.text();
  } catch (err) {
    return jsonResponse({ error: `无法访问 manifestUrl：${String(err)}` }, 400);
  }

  if (new TextEncoder().encode(manifestRaw).byteLength > MAX_MANIFEST_BYTES) {
    return jsonResponse({ error: "manifest.json 超过 256 KB 上限" }, 400);
  }

  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "manifest.json 不是合法的 JSON" }, 400);
  }

  if (manifest.schemaVersion !== 2) {
    return jsonResponse({ error: "schemaVersion 必须为 2" }, 400);
  }
  const id = String(manifest.id || "").trim();
  if (!ID_RE.test(id)) {
    return jsonResponse({ error: "id 格式无效：仅允许小写字母、数字、-、_，长度 2–48 位" }, 400);
  }
  const name = String(manifest.name || "").trim();
  const version = String(manifest.version || "").trim();
  const author = String(manifest.author || "").trim();
  const runtime = String(manifest.runtime || "").trim();
  const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
  if (!name || !version || !author) {
    return jsonResponse({ error: "manifest.json 必须包含 name、version 与 author" }, 400);
  }
  if (capabilities.length === 0) {
    return jsonResponse({ error: "capabilities 至少需要声明一项能力" }, 400);
  }
  for (const cap of capabilities) {
    if (typeof cap !== "string" || !ALLOWED_CAPABILITIES.has(cap)) {
      return jsonResponse({ error: `不支持的 capability：${String(cap)}` }, 400);
    }
  }
  const category = String(manifest.category || "export").trim();
  if (!ALLOWED_CATEGORIES.has(category)) {
    return jsonResponse({ error: `不支持的 category：${category}` }, 400);
  }
  let protocolVersion: string | undefined;
  if (manifest.protocolVersion !== undefined && manifest.protocolVersion !== null) {
    const pv = String(manifest.protocolVersion).trim();
    if (!pv || pv.length > 32) {
      return jsonResponse({ error: "protocolVersion 必须为 1–32 字符的字符串" }, 400);
    }
    protocolVersion = pv;
  }
  let minSipVersion: string | undefined;
  if (manifest.minSipVersion !== undefined && manifest.minSipVersion !== null) {
    const mv = String(manifest.minSipVersion).trim();
    if (!mv || mv.length > 32) {
      return jsonResponse({ error: "minSipVersion 必须为 1–32 字符的字符串" }, 400);
    }
    minSipVersion = mv;
  }
  let fundingUrl: string | undefined;
  if (manifest.fundingUrl !== undefined && manifest.fundingUrl !== null && String(manifest.fundingUrl).trim() !== "") {
    let fUrl: URL;
    try {
      fUrl = new URL(String(manifest.fundingUrl).trim());
    } catch {
      return jsonResponse({ error: "fundingUrl 不是有效的 URL" }, 400);
    }
    if (fUrl.protocol !== "https:" || fUrl.username || fUrl.password) {
      return jsonResponse({ error: "fundingUrl 必须使用 HTTPS 且不含凭据" }, 400);
    }
    fundingUrl = fUrl.toString().slice(0, 300);
  }
  let hookEvents: string[] | undefined;
  if (manifest.hookEvents !== undefined) {
    if (!Array.isArray(manifest.hookEvents)) {
      return jsonResponse({ error: "hookEvents 必须为数组" }, 400);
    }
    const validated: string[] = [];
    for (const ev of manifest.hookEvents) {
      if (typeof ev !== "string" || !ALLOWED_HOOK_EVENTS.has(ev)) {
        return jsonResponse({ error: `不支持的 hookEvent：${String(ev)}` }, 400);
      }
      if (!validated.includes(ev)) validated.push(ev);
    }
    hookEvents = validated;
  }
  if (runtime !== "js-sandbox" && runtime !== "recipe") {
    return jsonResponse({ error: "网页自动收录仅支持 js-sandbox 或 recipe 插件；cli-json 插件请通过 GitHub PR 人工核验" }, 400);
  }

  if (manifest.icon != null) {
    const parts = typeof manifest.icon === "string" ? manifest.icon.split("@") : [];
    if (!iconNames.includes(parts[0]) || parts.length > 2 ||
        (parts.length === 2 && (!parts[0].startsWith("lucide:") || !Object.hasOwn(iconStyles, parts[1])))) {
      return jsonResponse({ error: "请使用 sip plugin skill 列出的图标名与背景" }, 400);
    }
  }
  const officialIds = new Set(
    ((fallbackRegistry as { plugins?: Array<{ id: string }> }).plugins ?? []).map((p) => p.id)
  );
  if (officialIds.has(id)) {
    return jsonResponse({ error: `插件 ID「${id}」已被官方参考插件占用，请换一个唯一 ID` }, 409);
  }

  let scriptUrl: string | null = null;
  let scriptRaw: string | null = null;
  if (runtime === "js-sandbox") {
    const entryFile = String(manifest.entry || "main.js").trim();
    if (!entryFile || entryFile.includes("..") || entryFile.includes("/") || entryFile.includes("\\")) {
      return jsonResponse({ error: "entry 文件名无效" }, 400);
    }
    const resolved = validatePinnedHttpsUrl(new URL(entryFile, manifestUrl).toString(), "scriptUrl");
    if (typeof resolved === "string") {
      return jsonResponse({ error: resolved }, 400);
    }
    scriptUrl = resolved.toString();
    try {
      const sResp = await fetch(scriptUrl, { headers: { Accept: "text/javascript, text/plain, */*" } });
      if (!sResp.ok) {
        return jsonResponse({ error: `拉取入口脚本 ${entryFile} 失败（HTTP ${sResp.status}）` }, 400);
      }
      scriptRaw = await sResp.text();
    } catch (err) {
      return jsonResponse({ error: `无法访问入口脚本：${String(err)}` }, 400);
    }
    if (new TextEncoder().encode(scriptRaw).byteLength > MAX_SCRIPT_BYTES) {
      return jsonResponse({ error: "入口脚本超过 512 KB 上限" }, 400);
    }
    for (const pat of BANNED_CODE_PATTERNS) {
      if (pat.re.test(scriptRaw)) {
        return jsonResponse({ error: `安全扫描拦截：入口脚本包含禁用 API「${pat.name}」` }, 400);
      }
    }
  }

  const sha256 = await computeBundleSha256(manifestRaw, scriptRaw);
  const repository = String(body.repository || manifest.repository || "").trim().slice(0, 300);
  const contact = String(body.contact || "").trim().slice(0, 200);
  const now = Math.floor(Date.now() / 1000);
  const entry: Record<string, unknown> = {
    id,
    name,
    tagline: String(manifest.tagline || "").trim().slice(0, 200),
    description: String(manifest.description || "").trim().slice(0, 2000),
    version,
    author,
    repository,
    homepage: String(manifest.homepage || repository).trim().slice(0, 300),
    license: String(manifest.license || "MIT").trim().slice(0, 64),
    category,
    runtime,
    capabilities,
    exportTargets: Array.isArray(manifest.exportTargets) ? manifest.exportTargets : [],
    mobileCompatible: Boolean(manifest.mobileCompatible),
    permissions: (manifest.permissions && typeof manifest.permissions === "object")
      ? manifest.permissions
      : { domains: [], localNetwork: false, fs: "none", secrets: [], dataScopes: [] },
    manifestUrl,
    scriptUrl,
    sha256,
    updatedAt: new Date().toISOString().slice(0, 10),
    tags: Array.isArray(manifest.tags) ? manifest.tags.slice(0, 12) : [],
    officialStarter: false,
    communitySubmitted: true,
  };
  if (manifest.icon) entry.icon = manifest.icon;
  if (protocolVersion) entry.protocolVersion = protocolVersion;
  if (minSipVersion) entry.minSipVersion = minSipVersion;
  if (fundingUrl) entry.fundingUrl = fundingUrl;
  if (hookEvents && hookEvents.length > 0) entry.hookEvents = hookEvents;

  await env.DB.prepare(
    `INSERT INTO plugin_submissions (
       plugin_id, manifest_url, script_url, sha256, entry_json, author, repository, contact, liability_accepted, status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'approved', ?, ?)
     ON CONFLICT(plugin_id) DO UPDATE SET
       manifest_url = excluded.manifest_url,
       script_url = excluded.script_url,
       sha256 = excluded.sha256,
       entry_json = excluded.entry_json,
       author = excluded.author,
       repository = excluded.repository,
       contact = excluded.contact,
       status = 'approved',
       updated_at = excluded.updated_at`
  )
    .bind(id, manifestUrl, scriptUrl, sha256, JSON.stringify(entry), author, repository, contact, now, now)
    .run();

  const installUrl = `sip://install-plugin?pluginId=${encodeURIComponent(id)}&manifest=${encodeURIComponent(manifestUrl)}&sha256=${encodeURIComponent(sha256)}`;
  return jsonResponse({ ok: true, entry, sha256, installUrl });
}

async function mergeCommunitySubmissions(
  env: Env,
  baseDoc: { plugins?: Array<Record<string, unknown>>; [k: string]: unknown }
): Promise<{ plugins: Array<Record<string, unknown>>; [k: string]: unknown }> {
  const plugins = Array.isArray(baseDoc.plugins) ? baseDoc.plugins.slice() : [];
  const seen = new Set(plugins.map((p) => String(p.id || "")));
  try {
    const res = await env.DB.prepare(
      "SELECT entry_json FROM plugin_submissions WHERE status = 'approved' ORDER BY updated_at DESC LIMIT 500"
    ).all();
    for (const row of (res.results ?? []) as Array<{ entry_json: string }>) {
      try {
        const parsed = JSON.parse(row.entry_json) as Record<string, unknown>;
        const pid = String(parsed.id || "");
        if (!pid || seen.has(pid)) continue;
        seen.add(pid);
        plugins.push(parsed);
      } catch {
        // Ignore malformed rows
      }
    }
  } catch {
    // Table may not exist yet during rolling migration
  }
  return { ...baseDoc, plugins };
}

async function buildRegistryPayload(env: Env): Promise<{ merged: { plugins: Array<Record<string, unknown>>; [k: string]: unknown }; source: string }> {
  let baseDoc = fallbackRegistry as { plugins?: Array<Record<string, unknown>>; [k: string]: unknown };
  let source = "fallback";
  try {
    const upstream = await fetch(env.REGISTRY_UPSTREAM_URL, {
      signal: AbortSignal.timeout(1500),
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (upstream.ok) {
      const parsed = (await upstream.json()) as { plugins?: Array<Record<string, unknown>>; [k: string]: unknown };
      if (parsed && Array.isArray(parsed.plugins)) {
        baseDoc = parsed;
        source = "upstream";
      }
    }
  } catch {
    // Fall through to bundled official starter registry immediately on timeout/error
  }
  const merged = await mergeCommunitySubmissions(env, baseDoc);
  return { merged, source };
}

async function buildStatsPayload(env: Env): Promise<{ updatedAt: number; stats: Record<string, { views: number; installs: number; updatedAt: number }> }> {
  const res = await env.DB.prepare(
    "SELECT plugin_id as pluginId, views, installs, updated_at as updatedAt FROM plugin_metrics ORDER BY installs DESC, views DESC"
  ).all();
  const stats: Record<string, { views: number; installs: number; updatedAt: number }> = {};
  for (const row of res.results as Array<{ pluginId: string; views: number; installs: number; updatedAt: number }>) {
    stats[row.pluginId] = { views: row.views, installs: row.installs, updatedAt: row.updatedAt };
  }
  return { updatedAt: Math.floor(Date.now() / 1000), stats };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);
    const cache = caches.default;

    if (request.method === "GET" && url.pathname === "/api/bootstrap.json") {
      const cacheKey = new Request(new URL("/api/bootstrap.json", url.origin).toString(), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hit = new Response(cached.body, cached);
        hit.headers.set("X-Cache", "HIT");
        return hit;
      }

      const [regResult, statsResult] = await Promise.all([
        buildRegistryPayload(env),
        buildStatsPayload(env).catch(() => ({ updatedAt: Math.floor(Date.now() / 1000), stats: {} })),
      ]);
      const response = new Response(
        JSON.stringify({
          updatedAt: statsResult.updatedAt,
          plugins: regResult.merged.plugins,
          stats: statsResult.stats,
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=600",
            "X-Registry-Source": regResult.source,
            "X-Cache": "MISS",
            ...CORS_HEADERS,
          },
        }
      );
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    if (request.method === "GET" && url.pathname === "/registry.json") {
      const cacheKey = new Request(new URL("/registry.json", url.origin).toString(), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hit = new Response(cached.body, cached);
        hit.headers.set("X-Cache", "HIT");
        return hit;
      }

      const { merged, source } = await buildRegistryPayload(env);
      const response = new Response(JSON.stringify(merged), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=3600",
          "X-Registry-Source": source,
          "X-Cache": "MISS",
          ...CORS_HEADERS,
        },
      });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    if (request.method === "GET" && url.pathname === "/stats.json") {
      const cacheKey = new Request(new URL("/stats.json", url.origin).toString(), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hit = new Response(cached.body, cached);
        hit.headers.set("X-Cache", "HIT");
        return hit;
      }

      const payload = await buildStatsPayload(env);
      const response = new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=600",
          "X-Cache": "MISS",
          ...CORS_HEADERS,
        },
      });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    if (request.method === "POST" && url.pathname === "/api/metrics/view") {
      return handleMetric(request, env, "view");
    }

    if (request.method === "POST" && url.pathname === "/api/metrics/install") {
      return handleMetric(request, env, "install");
    }

    if (request.method === "POST" && url.pathname === "/api/submissions") {
      const result = await handleSubmission(request, env);
      if (result.ok) {
        ctx.waitUntil(Promise.all([
          cache.delete(new Request(new URL("/registry.json", url.origin).toString(), { method: "GET" })),
          cache.delete(new Request(new URL("/api/bootstrap.json", url.origin).toString(), { method: "GET" })),
        ]));
      }
      return result;
    }

    if (request.method === "POST" && url.pathname === "/api/report") {
      const body = (await request.json().catch(() => ({}))) as {
        pluginId?: string;
        reason?: string;
        contact?: string;
      };
      const pluginId = String(body.pluginId || "").trim();
      const reason = String(body.reason || "").trim().slice(0, 1000);
      if (!ID_RE.test(pluginId) || !reason) {
        return jsonResponse({ error: "pluginId and reason are required" }, 400);
      }
      await env.DB.prepare(
        "INSERT INTO plugin_reports (plugin_id, reason, contact, created_at) VALUES (?, ?, ?, ?)"
      )
        .bind(pluginId, reason, String(body.contact || "").trim().slice(0, 200), Math.floor(Date.now() / 1000))
        .run();
      return jsonResponse({ ok: true });
    }

    if (request.method === "GET" || request.method === "HEAD") {
      return env.ASSETS.fetch(request);
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
};
