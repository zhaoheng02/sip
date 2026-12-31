/**
 * [INPUT]: sipBridge.ts 的握手与 standalone/runtimeRouter.ts 的状态缓存。
 * [OUTPUT]: 验证并发状态查询只握手一次、失效后的迟到结果不进缓存，以及握手带超时信号并给出中文提示。
 * [POS]: 后台连接状态的单元测试，替换 fetch 与浏览器存储，不连接真实 Sip。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import test from "node:test";

const settings = { bridgeUrl: "http://127.0.0.1:41937", token: "test-token" };
(globalThis as { chrome?: unknown }).chrome = {
  storage: {
    local: {
      get: async (key: string) => ({ [key]: { ...settings } }),
      set: async () => {},
    },
  },
};

const { getBridgeStatus } = await import("../src/lib/sipBridge.ts");
const { getRuntimeStatus, invalidateBridgeCache } = await import("../src/lib/standalone/runtimeRouter.ts");

type Handler = (url: string, init?: RequestInit) => Promise<Response>;
const realFetch = globalThis.fetch;
function stubFetch(handler: Handler): { handshakes: () => number; restore: () => void } {
  let count = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/ext/handshake")) count += 1;
    return await handler(url, init);
  }) as typeof fetch;
  return { handshakes: () => count, restore: () => { globalThis.fetch = realFetch; } };
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const handshakeBody = { ok: true, app: "Sip", version: "test", protocolVersion: 4, capabilities: [] };

test("并发状态查询合并为一次握手，失效后重新握手", async () => {
  invalidateBridgeCache();
  const stub = stubFetch(async () => {
    await new Promise((r) => setTimeout(r, 20));
    return ok(handshakeBody);
  });
  try {
    const all = await Promise.all(Array.from({ length: 5 }, () => getRuntimeStatus(true)));
    assert.ok(all.every((s) => s.connected));
    assert.equal(stub.handshakes(), 1);
    await getRuntimeStatus();
    assert.equal(stub.handshakes(), 1, "10 秒内复用缓存");
    invalidateBridgeCache();
    await getRuntimeStatus();
    assert.equal(stub.handshakes(), 2);
  } finally {
    stub.restore();
  }
});

test("失效前发出的握手迟到时不覆盖新状态", async () => {
  invalidateBridgeCache();
  let call = 0;
  const stub = stubFetch(async () => {
    call += 1;
    if (call === 1) {
      await new Promise((r) => setTimeout(r, 60));
      return new Response("{}", { status: 503 });
    }
    return ok(handshakeBody);
  });
  try {
    const stale = getRuntimeStatus(true);
    await new Promise((r) => setTimeout(r, 5));
    invalidateBridgeCache();
    const fresh = await getRuntimeStatus(true);
    assert.equal(fresh.connected, true);
    assert.equal((await stale).connected, false);
    const cached = await getRuntimeStatus();
    assert.equal(cached.connected, true);
    assert.equal(stub.handshakes(), 2);
  } finally {
    stub.restore();
  }
});

test("握手请求带超时信号，超时给出中文提示", async () => {
  let signal: AbortSignal | null | undefined;
  const stub = stubFetch(async (_url, init) => {
    signal = init?.signal;
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  });
  try {
    const status = await getBridgeStatus();
    assert.ok(signal instanceof AbortSignal);
    assert.equal(status.connected, false);
    assert.match(status.error ?? "", /响应超时/);
  } finally {
    stub.restore();
  }
});
