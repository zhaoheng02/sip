/**
 * [INPUT]: 模拟的翻译 RPC 与延迟 Promise。
 * [OUTPUT]: 验证视口优先分批、缓存直出、双轨初译与 AI 精翻升级、无 AI 回退、取消及手动翻译抢占预译。
 * [POS]: PDF 双轨渐进翻译调度器的单元测试，零网络依赖。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { test, expect } from "nsh/test";
import {
  chunkProgressive,
  createPdfTranslationManager,
  orderBlocksViewportFirst,
  type PdfTranslateBatchEvent,
  type PdfTranslateBlockInput,
  type PdfTranslateOptions,
  type PdfTranslateResponse,
} from "../src/utils/pdfTranslationQueue";

function makeBlocks(count: number, visibleIdx: number[] = []): PdfTranslateBlockInput[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `b${i}`,
    text: `Paragraph ${i} content.`,
    visible: visibleIdx.includes(i),
  }));
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("orderBlocksViewportFirst and chunkProgressive emit 2/3/4 progressive AI waves", () => {
  const ordered = orderBlocksViewportFirst(makeBlocks(9, [5, 6]));
  expect(ordered.slice(0, 2).map((b) => b.id)).toEqual(["b5", "b6"]);
  expect(ordered.slice(2).map((b) => b.id)).toEqual(["b0", "b1", "b2", "b3", "b4", "b7", "b8"]);

  const waves = chunkProgressive(ordered, [
    { maxItems: 2, maxChars: 900 },
    { maxItems: 3, maxChars: 1500 },
    { maxItems: 4, maxChars: 2000 },
  ]);
  expect(waves.map((w) => w.length)).toEqual([2, 3, 4]);
});

test("instant cache hydration short-circuits when all blocks are AI-cached", async () => {
  const events: PdfTranslateBatchEvent[] = [];
  let calls = 0;
  const mgr = createPdfTranslationManager({
    translate: async (paras, opts) => {
      calls++;
      expect(opts?.cacheOnly).toBe(true);
      return {
        translations: paras.map((p) => `精:${p}`),
        tiers: paras.map(() => "ai" as const),
        engine: "cache",
        aiReady: true,
      };
    },
    onBatch: (e) => events.push(e),
  });

  await mgr.enqueue({
    jobId: "j-cached",
    page: 1,
    mode: "translate",
    blocks: makeBlocks(3, [0, 1]),
  });

  expect(calls).toBe(1);
  expect(events.map((e) => e.phase)).toEqual(["cache", "done"]);
  expect(events[0].items.every((x) => x.tier === "final")).toBe(true);
  expect(events[1].done).toBe(true);
});

test("dual-track emits fast draft first then upgrades progressively with AI final", async () => {
  const events: PdfTranslateBatchEvent[] = [];
  const calls: Array<{ count: number; opts?: PdfTranslateOptions }> = [];
  const aiGate = deferred<PdfTranslateResponse>();

  const mgr = createPdfTranslationManager({
    translate: async (paras, opts) => {
      calls.push({ count: paras.length, opts });
      if (opts?.cacheOnly) {
        return {
          translations: paras.map(() => null),
          tiers: paras.map(() => null),
          engine: "cache",
          aiReady: true,
        };
      }
      if (opts?.engineMode === "fast") {
        return {
          translations: paras.map((p) => `快:${p}`),
          tiers: paras.map(() => "free" as const),
          engine: "free",
          aiReady: true,
        };
      }
      if (paras[0] === "Paragraph 0 content.") {
        return aiGate.promise;
      }
      return {
        translations: paras.map((p) => `精:${p}`),
        tiers: paras.map(() => "ai" as const),
        engine: "model",
        aiReady: true,
      };
    },
    onBatch: (e) => events.push(e),
  });

  const job = mgr.enqueue({
    jobId: "j-dual",
    page: 2,
    mode: "translate",
    blocks: makeBlocks(5, [0, 1]),
  });

  // Give fast track time to finish while first AI wave is still pending
  await new Promise((r) => setTimeout(r, 15));
  expect(events.some((e) => e.phase === "draft" && e.items.every((i) => i.tier === "draft"))).toBe(true);

  aiGate.resolve({
    translations: ["精:Paragraph 0 content.", "精:Paragraph 1 content."],
    tiers: ["ai", "ai"],
    engine: "model",
    aiReady: true,
  });
  await job;

  const finalItems = events
    .filter((e) => e.phase === "final")
    .flatMap((e) => e.items);
  expect(finalItems.length).toBe(5);
  expect(finalItems.every((x) => x.tier === "final")).toBe(true);
  expect(events[events.length - 1].phase).toBe("done");
  expect(events[events.length - 1].cancelled).toBe(false);
  expect(calls.filter((c) => c.opts?.engineMode === "fast").length).toBe(1);
});

test("free-only mode skips AI refinement and marks fast results final", async () => {
  const events: PdfTranslateBatchEvent[] = [];
  const modes: Array<string | undefined> = [];
  const mgr = createPdfTranslationManager({
    translate: async (paras, opts) => {
      modes.push(opts?.cacheOnly ? "cache" : opts?.engineMode);
      if (opts?.cacheOnly) {
        return {
          translations: paras.map(() => null),
          tiers: paras.map(() => null),
          engine: "cache",
          aiReady: false,
        };
      }
      return {
        translations: paras.map((p) => `免:${p}`),
        tiers: paras.map(() => "free" as const),
        engine: "free",
        aiReady: false,
      };
    },
    onBatch: (e) => events.push(e),
  });

  await mgr.enqueue({
    jobId: "j-free",
    page: 3,
    mode: "translate",
    blocks: makeBlocks(4),
  });

  expect(modes).toEqual(["cache", "fast"]);
  expect(events[0].phase).toBe("final");
  expect(events[0].items.every((x) => x.tier === "final")).toBe(true);
  expect(events[1].phase).toBe("done");
});

test("cancel stops subsequent batches and ignores late responses", async () => {
  const events: PdfTranslateBatchEvent[] = [];
  const gate1 = deferred<PdfTranslateResponse>();
  const gate2 = deferred<PdfTranslateResponse>();
  let aiStarted = 0;

  const mgr = createPdfTranslationManager({
    translate: async (paras, opts) => {
      if (opts?.cacheOnly) {
        return { translations: [], tiers: [], engine: "cache", aiReady: true };
      }
      if (opts?.engineMode === "fast") {
        return {
          translations: paras.map((p) => `快:${p}`),
          tiers: paras.map(() => "free" as const),
          engine: "free",
          aiReady: true,
        };
      }
      aiStarted++;
      if (aiStarted === 1) return gate1.promise;
      if (aiStarted === 2) return gate2.promise;
      return {
        translations: paras.map((p) => `精:${p}`),
        tiers: paras.map(() => "ai" as const),
        engine: "model",
        aiReady: true,
      };
    },
    onBatch: (e) => events.push(e),
  });

  const run = mgr.enqueue({
    jobId: "j-cancel",
    page: 4,
    mode: "translate",
    force: true,
    blocks: makeBlocks(10),
  });
  await new Promise((r) => setTimeout(r, 10));
  expect(aiStarted).toBe(2);
  mgr.cancel({ jobId: "j-cancel" });
  gate1.resolve({
    translations: ["late1", "late2"],
    tiers: ["ai", "ai"],
    engine: "model",
    aiReady: true,
  });
  gate2.resolve({
    translations: ["late3", "late4", "late5"],
    tiers: ["ai", "ai", "ai"],
    engine: "model",
    aiReady: true,
  });
  await run;

  const finalEvents = events.filter((e) => e.phase === "final");
  expect(finalEvents.length).toBe(0);
  expect(aiStarted).toBe(2);
  expect(events[events.length - 1].cancelled).toBe(true);
});

test("manual translate immediately cancels active prefetch", async () => {
  const events: PdfTranslateBatchEvent[] = [];
  const prefetchGate = deferred<PdfTranslateResponse>();

  const mgr = createPdfTranslationManager({
    translate: async (paras, opts) => {
      if (opts?.cacheOnly) {
        return {
          translations: paras.map(() => null),
          tiers: paras.map(() => null),
          engine: "cache",
          aiReady: false,
        };
      }
      if (paras[0] === "PREFETCH") return prefetchGate.promise;
      return {
        translations: paras.map((p) => `译:${p}`),
        tiers: paras.map(() => "free" as const),
        engine: "free",
        aiReady: false,
      };
    },
    onBatch: (e) => events.push(e),
  });

  const pJob = mgr.enqueue({
    jobId: "j-pref",
    page: 5,
    mode: "prefetch",
    blocks: [{ id: "p0", text: "PREFETCH" }],
  });
  await new Promise((r) => setTimeout(r, 10));

  await mgr.enqueue({
    jobId: "j-man",
    page: 4,
    mode: "translate",
    blocks: [{ id: "m0", text: "MANUAL" }],
  });

  prefetchGate.resolve({
    translations: ["late-prefetch"],
    tiers: ["free"],
    engine: "free",
    aiReady: false,
  });
  await pJob;

  expect(events.some((e) => e.jobId === "j-pref" && e.items.length > 0)).toBe(false);
  expect(events.some((e) => e.jobId === "j-pref" && e.cancelled === true)).toBe(true);
  expect(events.some((e) => e.jobId === "j-man" && e.items[0]?.translation === "译:MANUAL")).toBe(true);
});
