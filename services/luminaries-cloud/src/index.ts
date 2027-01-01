interface R2ObjectLike {
  httpEtag?: string;
  etag?: string;
  size?: number;
  httpMetadata?: {
    contentType?: string;
    cacheControl?: string;
    contentEncoding?: string;
  };
  body?: ReadableStream | null;
}

interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
}

interface D1ResultMeta {
  changes?: number;
}

interface D1RunResult {
  success: boolean;
  meta?: D1ResultMeta;
}

interface D1AllResult<T> {
  success: boolean;
  results?: T[];
}

interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  run(): Promise<D1RunResult>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1AllResult<T>>;
}

interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

interface Env {
  LUMINARIES_BUCKET: R2BucketLike;
  DEMAND_DB: D1DatabaseLike;
}

interface DemandBody {
  qid?: unknown;
  label?: unknown;
  lang?: unknown;
  deviceHash?: unknown;
}

interface DemandRow {
  qid: string;
  label: string;
  lang: string;
  count: number;
  first_seen_at: number;
  last_seen_at: number;
  status: string;
}

const API_PREFIX = "/api/luminaries";
const SERVICE_NAME = "sip-luminaries-cloud";
const SERVICE_VERSION = "1.0.0";

const QID_RE = /^Q[1-9]\d{0,10}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const STATUS_RE = /^[a-z_]{1,24}$/;

const MAX_DEMAND_BODY_BYTES = 4096;
const MAX_LABEL_LEN = 80;
const MAX_LANG_LEN = 10;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, If-None-Match",
  "Access-Control-Expose-Headers": "ETag",
};

const CONTENT_TYPES: Record<string, string> = {
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function withCors(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  return headers;
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = withCors({
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  return new Response(JSON.stringify(data), { status, headers });
}

function truncateChars(input: string, maxLen: number): string {
  const trimmed = input.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return Array.from(trimmed).slice(0, maxLen).join("");
}

function normalizeEtag(tag: string): string {
  let t = tag.trim();
  if (t.startsWith("W/")) {
    t = t.slice(2).trim();
  }
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    t = t.slice(1, -1);
  }
  return t;
}

function etagMatches(ifNoneMatch: string | null, etag: string | undefined): boolean {
  if (!ifNoneMatch || !etag) return false;
  const target = normalizeEtag(etag);
  if (!target) return false;
  for (const candidate of ifNoneMatch.split(",")) {
    const trimmed = candidate.trim();
    if (trimmed === "*") return true;
    if (normalizeEtag(trimmed) === target) return true;
  }
  return false;
}

function guessContentType(key: string): string {
  const lower = key.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot >= 0) {
    const ext = lower.slice(dot);
    if (ext in CONTENT_TYPES) {
      return CONTENT_TYPES[ext];
    }
  }
  return "application/octet-stream";
}

function isSafeAssetSubpath(rawSubpath: string): string | null {
  if (!rawSubpath || rawSubpath.length > 512) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSubpath);
  } catch {
    return null;
  }
  if (
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    decoded.startsWith("/") ||
    rawSubpath.startsWith("/")
  ) {
    return null;
  }
  const segments = decoded.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return null;
    }
  }
  return segments.join("/");
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function serveR2Object(
  request: Request,
  bucket: R2BucketLike,
  key: string,
  cacheControl: string,
  forcedContentType?: string,
): Promise<Response> {
  const obj = await bucket.get(key);
  if (!obj) {
    return jsonResponse({ ok: false, error: "not_found" }, 404, {
      "Cache-Control": "no-store",
    });
  }

  const etag = obj.httpEtag || (obj.etag ? `"${obj.etag}"` : undefined);
  const contentType = forcedContentType || obj.httpMetadata?.contentType || guessContentType(key);

  if (etagMatches(request.headers.get("If-None-Match"), etag)) {
    const headers = withCors({
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    });
    if (etag) headers.set("ETag", etag);
    return new Response(null, { status: 304, headers });
  }

  const headers = withCors({
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  });
  if (etag) headers.set("ETag", etag);
  if (typeof obj.size === "number") {
    headers.set("Content-Length", String(obj.size));
  }
  if (obj.httpMetadata?.contentEncoding) {
    headers.set("Content-Encoding", obj.httpMetadata.contentEncoding);
  }

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(obj.body ?? null, { status: 200, headers });
}

async function handleDemandPost(request: Request, env: Env): Promise<Response> {
  const contentLength = Number(request.headers.get("Content-Length") || "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_DEMAND_BODY_BYTES) {
    return jsonResponse({ ok: false, error: "payload_too_large" }, 413);
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return jsonResponse({ ok: false, error: "invalid_body" }, 400);
  }
  if (rawText.length > MAX_DEMAND_BODY_BYTES) {
    return jsonResponse({ ok: false, error: "payload_too_large" }, 413);
  }

  let body: DemandBody;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }
    body = parsed as DemandBody;
  } catch {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }

  if (typeof body.qid !== "string" || !QID_RE.test(body.qid)) {
    return jsonResponse({ ok: false, error: "invalid_qid" }, 400);
  }
  const qid = body.qid;
  const label = typeof body.label === "string" ? truncateChars(body.label, MAX_LABEL_LEN) : "";
  const langRaw = typeof body.lang === "string" ? truncateChars(body.lang, MAX_LANG_LEN) : "";
  const lang = langRaw || "zh";

  let deviceHash: string;
  if (typeof body.deviceHash === "string" && body.deviceHash.trim().length > 0) {
    deviceHash = await sha256Hex(body.deviceHash.trim());
  } else {
    const ip = request.headers.get("CF-Connecting-IP") || "";
    const ua = request.headers.get("User-Agent") || "";
    deviceHash = await sha256Hex(`${ip}|${ua}`);
  }

  const now = Math.floor(Date.now() / 1000);

  const voteRes = await env.DEMAND_DB.prepare(
    "INSERT OR IGNORE INTO demand_votes (qid, device_hash, created_at) VALUES (?, ?, ?)",
  )
    .bind(qid, deviceHash, now)
    .run();

  const counted = (voteRes.meta?.changes ?? 0) > 0;

  if (counted) {
    await env.DEMAND_DB.prepare(
      `INSERT INTO demand_counts (qid, label, lang, count, first_seen_at, last_seen_at, status)
       VALUES (?, ?, ?, 1, ?, ?, 'pending')
       ON CONFLICT(qid) DO UPDATE SET
         count = count + 1,
         last_seen_at = excluded.last_seen_at,
         label = CASE WHEN demand_counts.label = '' AND excluded.label != '' THEN excluded.label ELSE demand_counts.label END`,
    )
      .bind(qid, label, lang, now, now)
      .run();
  }

  const row = await env.DEMAND_DB.prepare("SELECT count FROM demand_counts WHERE qid = ?")
    .bind(qid)
    .first<{ count: number }>();

  return jsonResponse(
    {
      ok: true,
      qid,
      counted,
      count: row?.count ?? 0,
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

async function handleDemandTop(url: URL, env: Env): Promise<Response> {
  const limitParam = url.searchParams.get("limit");
  let limit = 50;
  if (limitParam !== null && limitParam !== "") {
    const parsed = Number(limitParam);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
      return jsonResponse({ ok: false, error: "invalid_limit" }, 400);
    }
    limit = Math.max(1, Math.min(200, parsed));
  }

  const statusParam = url.searchParams.get("status");
  let rows: DemandRow[];
  if (statusParam !== null && statusParam.trim() !== "") {
    const status = statusParam.trim();
    if (!STATUS_RE.test(status)) {
      return jsonResponse({ ok: false, error: "invalid_status" }, 400);
    }
    const res = await env.DEMAND_DB.prepare(
      `SELECT qid, label, lang, count, first_seen_at, last_seen_at, status
       FROM demand_counts
       WHERE status = ?
       ORDER BY count DESC, last_seen_at DESC
       LIMIT ?`,
    )
      .bind(status, limit)
      .all<DemandRow>();
    rows = res.results ?? [];
  } else {
    const res = await env.DEMAND_DB.prepare(
      `SELECT qid, label, lang, count, first_seen_at, last_seen_at, status
       FROM demand_counts
       ORDER BY count DESC, last_seen_at DESC
       LIMIT ?`,
    )
      .bind(limit)
      .all<DemandRow>();
    rows = res.results ?? [];
  }

  return jsonResponse({ ok: true, items: rows }, 200, {
    "Cache-Control": "no-store",
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: withCors() });
    }

    const url = new URL(request.url);
    const { pathname } = url;

    if (!pathname.startsWith(`${API_PREFIX}/`) && pathname !== API_PREFIX) {
      return jsonResponse({ ok: false, error: "not_found" }, 404);
    }

    const subPath = pathname.slice(API_PREFIX.length);
    const isRead = request.method === "GET" || request.method === "HEAD";

    try {
      if (subPath === "/health") {
        if (!isRead) {
          return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
        }
        return jsonResponse(
          { ok: true, service: SERVICE_NAME, version: SERVICE_VERSION },
          200,
          { "Cache-Control": "no-store" },
        );
      }

      if (subPath === "/index.json") {
        if (!isRead) {
          return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
        }
        return await serveR2Object(
          request,
          env.LUMINARIES_BUCKET,
          "index.json",
          "public, max-age=300, stale-while-revalidate=3600",
          "application/json; charset=utf-8",
        );
      }

      if (subPath === "/catalog.json") {
        if (!isRead) {
          return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
        }
        return await serveR2Object(
          request,
          env.LUMINARIES_BUCKET,
          "catalog.json",
          "public, max-age=300, stale-while-revalidate=3600",
          "application/json; charset=utf-8",
        );
      }

      if (subPath.startsWith("/people/") && subPath.endsWith(".json")) {
        if (!isRead) {
          return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
        }
        const qid = subPath.slice("/people/".length, -".json".length);
        if (!QID_RE.test(qid)) {
          return jsonResponse({ ok: false, error: "invalid_qid" }, 400);
        }
        return await serveR2Object(
          request,
          env.LUMINARIES_BUCKET,
          `people/${qid}.json`,
          "public, max-age=3600, stale-while-revalidate=86400",
          "application/json; charset=utf-8",
        );
      }

      if (subPath.startsWith("/objects/") && subPath.endsWith(".json")) {
        if (!isRead) {
          return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
        }
        const sha = subPath.slice("/objects/".length, -".json".length);
        if (!SHA256_RE.test(sha)) {
          return jsonResponse({ ok: false, error: "invalid_sha" }, 400);
        }
        return await serveR2Object(
          request,
          env.LUMINARIES_BUCKET,
          `objects/${sha}.json`,
          "public, max-age=31536000, immutable",
          "application/json; charset=utf-8",
        );
      }

      if (subPath.startsWith("/assets/")) {
        if (!isRead) {
          return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
        }
        const rawAssetPath = subPath.slice("/assets/".length);
        const safePath = isSafeAssetSubpath(rawAssetPath);
        if (!safePath) {
          return jsonResponse({ ok: false, error: "invalid_asset_path" }, 400);
        }
        return await serveR2Object(
          request,
          env.LUMINARIES_BUCKET,
          `assets/${safePath}`,
          "public, max-age=2592000, immutable",
        );
      }

      if (subPath === "/demand") {
        if (request.method !== "POST") {
          return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
        }
        return await handleDemandPost(request, env);
      }

      if (subPath === "/demand/top") {
        if (!isRead) {
          return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
        }
        return await handleDemandTop(url, env);
      }

      return jsonResponse({ ok: false, error: "not_found" }, 404);
    } catch (err) {
      console.error(
        JSON.stringify({
          service: SERVICE_NAME,
          path: pathname,
          method: request.method,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return jsonResponse({ ok: false, error: "internal_error" }, 500, {
        "Cache-Control": "no-store",
      });
    }
  },
};
