/**
 * [INPUT]: sipApi.translateBilingualParagraphs 与 WebView 传入的 PDF 页块（含可见性标记、术语表和模式）。
 * [OUTPUT]: 双轨渐进 PDF 翻译调度器（cache 回显、fast 初译与 AI 精翻并行分批、视口优先、有限并发、取消与静默预译）。
 * [POS]: 位于 BookReaderWorkspace 与 /article/bilingual-translate 之间，消除整页阻塞等待。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export interface PdfTranslateBlockInput {
  id: string;
  text: string;
  kind?: string;
  visible?: boolean;
}

export interface PdfTranslateRequest {
  jobId: string;
  page: number;
  mode: "cache" | "translate" | "single" | "prefetch";
  force?: boolean;
  title?: string;
  author?: string;
  glossary?: Array<{ en: string; zh: string }>;
  blocks: PdfTranslateBlockInput[];
}

export interface PdfTranslateBatchItem {
  id: string;
  translation: string;
  tier?: "draft" | "final";
}

export interface PdfTranslateBatchEvent {
  jobId: string;
  page: number;
  phase: "cache" | "draft" | "final" | "done";
  aiReady?: boolean;
  done: boolean;
  cancelled?: boolean;
  items: PdfTranslateBatchItem[];
}

export interface PdfTranslateOptions {
  force?: boolean;
  cacheOnly?: boolean;
  engineMode?: "auto" | "fast";
  title?: string;
  author?: string;
  glossary?: Array<{ en: string; zh: string }>;
}

export interface PdfTranslateResponse {
  translations: (string | null)[];
  tiers?: ("ai" | "free" | null)[];
  engine: string;
  aiReady?: boolean;
}

export interface PdfTranslationManagerDeps {
  translate: (paragraphs: string[], opts?: PdfTranslateOptions) => Promise<PdfTranslateResponse>;
  onBatch: (event: PdfTranslateBatchEvent) => void;
  onError?: (error: unknown, req: PdfTranslateRequest) => void;
}

export interface ChunkSpec {
  maxItems: number;
  maxChars: number;
}

const CACHE_CHUNK_SIZE = 48;

const AI_WAVE_SPECS: ChunkSpec[] = [
  { maxItems: 2, maxChars: 900 },
  { maxItems: 3, maxChars: 1500 },
  { maxItems: 4, maxChars: 2000 },
];

const FAST_WAVE_SPECS: ChunkSpec[] = [
  { maxItems: 6, maxChars: 3200 },
  { maxItems: 12, maxChars: 6000 },
];

const PREFETCH_WAVE_SPECS: ChunkSpec[] = [{ maxItems: 4, maxChars: 2000 }];

export function orderBlocksViewportFirst(
  blocks: PdfTranslateBlockInput[],
): PdfTranslateBlockInput[] {
  const visible: PdfTranslateBlockInput[] = [];
  const rest: PdfTranslateBlockInput[] = [];
  for (const blk of blocks) {
    if (blk.visible) visible.push(blk);
    else rest.push(blk);
  }
  return [...visible, ...rest];
}

export function chunkProgressive(
  blocks: PdfTranslateBlockInput[],
  specs: ChunkSpec[],
): PdfTranslateBlockInput[][] {
  if (!blocks.length) return [];
  const fallback = specs[specs.length - 1] ?? { maxItems: 4, maxChars: 2000 };
  const chunks: PdfTranslateBlockInput[][] = [];
  let cursor = 0;
  let wave = 0;
  while (cursor < blocks.length) {
    const spec = specs[wave] ?? fallback;
    const chunk: PdfTranslateBlockInput[] = [];
    let chars = 0;
    while (cursor < blocks.length && chunk.length < spec.maxItems) {
      const blk = blocks[cursor];
      const len = (blk.text || "").length;
      if (chunk.length > 0 && chars + len > spec.maxChars) break;
      chunk.push(blk);
      chars += len;
      cursor++;
    }
    if (chunk.length) chunks.push(chunk);
    wave++;
  }
  return chunks;
}

async function runBounded(
  tasks: Array<() => Promise<void>>,
  limit: number,
  isCancelled: () => boolean,
): Promise<void> {
  if (!tasks.length || isCancelled()) return;
  const workerCount = Math.max(1, Math.min(limit, tasks.length));
  let nextIdx = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (!isCancelled()) {
      const idx = nextIdx++;
      if (idx >= tasks.length) return;
      await tasks[idx]();
    }
  });
  await Promise.all(workers);
}

interface ActiveJob {
  cancelled: boolean;
  page: number;
  mode: PdfTranslateRequest["mode"];
}

export function createPdfTranslationManager(deps: PdfTranslationManagerDeps) {
  const activeJobs = new Map<string, ActiveJob>();

  function cancel(filter?: { jobId?: string; page?: number; all?: boolean }) {
    if (!filter || filter.all) {
      for (const job of activeJobs.values()) job.cancelled = true;
      activeJobs.clear();
      return;
    }
    for (const [id, job] of activeJobs.entries()) {
      const matchId = filter.jobId != null && id === filter.jobId;
      const matchPage = filter.page != null && job.page === filter.page;
      if (matchId || matchPage) {
        job.cancelled = true;
        activeJobs.delete(id);
      }
    }
  }

  function cancelPrefetches() {
    for (const [id, job] of activeJobs.entries()) {
      if (job.mode === "prefetch") {
        job.cancelled = true;
        activeJobs.delete(id);
      }
    }
  }

  async function probeCache(
    blocks: PdfTranslateBlockInput[],
    baseOpts: Omit<PdfTranslateOptions, "cacheOnly" | "engineMode">,
  ): Promise<{
    translations: (string | null)[];
    tiers: ("ai" | "free" | null)[];
    aiReady: boolean;
  }> {
    if (!blocks.length) {
      const res = await deps.translate([], { ...baseOpts, cacheOnly: true, force: true });
      return {
        translations: [],
        tiers: [],
        aiReady: Boolean(res?.aiReady),
      };
    }
    const translations: (string | null)[] = new Array(blocks.length).fill(null);
    const tiers: ("ai" | "free" | null)[] = new Array(blocks.length).fill(null);
    let aiReady = false;
    for (let start = 0; start < blocks.length; start += CACHE_CHUNK_SIZE) {
      const slice = blocks.slice(start, start + CACHE_CHUNK_SIZE);
      const res = await deps.translate(
        slice.map((b) => b.text),
        { ...baseOpts, cacheOnly: true, force: false },
      );
      aiReady = Boolean(res?.aiReady);
      for (let i = 0; i < slice.length; i++) {
        const zh = res?.translations?.[i]?.trim() || null;
        translations[start + i] = zh;
        tiers[start + i] = zh ? (res?.tiers?.[i] ?? "free") : null;
      }
    }
    return { translations, tiers, aiReady };
  }

  async function enqueue(req: PdfTranslateRequest): Promise<void> {
    const mode = req.mode || "translate";
    const jobId = req.jobId || `pdf-tr-${req.page}-${Date.now()}`;
    const blocks = Array.isArray(req.blocks) ? req.blocks.filter((b) => b && b.id && b.text) : [];
    if (!blocks.length) {
      deps.onBatch({ jobId, page: req.page, phase: "done", done: true, items: [] });
      return;
    }

    if (mode === "translate") {
      cancelPrefetches();
    }

    const job: ActiveJob = { cancelled: false, page: req.page, mode };
    activeJobs.set(jobId, job);
    const isCancelled = () => job.cancelled;

    const baseOpts = {
      title: req.title,
      author: req.author,
      glossary: req.glossary,
    };

    try {
      if (mode === "cache") {
        try {
          const cached = await probeCache(blocks, baseOpts);
          if (isCancelled()) return;
          const items: PdfTranslateBatchItem[] = [];
          for (let i = 0; i < blocks.length; i++) {
            const zh = cached.translations[i];
            if (!zh) continue;
            const tier: "draft" | "final" =
              cached.tiers[i] === "ai" ? "final" : cached.aiReady ? "draft" : "final";
            items.push({ id: blocks[i].id, translation: zh, tier });
          }
          deps.onBatch({
            jobId,
            page: req.page,
            phase: "cache",
            aiReady: cached.aiReady,
            done: true,
            items,
          });
        } catch {
          if (!isCancelled()) {
            deps.onBatch({ jobId, page: req.page, phase: "cache", done: true, items: [] });
          }
        }
        return;
      }

      if (mode === "single") {
        try {
          const res = await deps.translate(
            blocks.map((b) => b.text),
            { ...baseOpts, force: true, engineMode: "auto" },
          );
          if (isCancelled()) return;
          const items: PdfTranslateBatchItem[] = blocks
            .map((blk, i) => ({
              id: blk.id,
              translation: res?.translations?.[i]?.trim() || "",
              tier: "final" as const,
            }))
            .filter((x) => x.translation.length > 0);
          deps.onBatch({
            jobId,
            page: req.page,
            phase: "final",
            aiReady: res?.aiReady,
            done: true,
            items,
          });
        } catch (err) {
          if (!isCancelled()) {
            deps.onBatch({ jobId, page: req.page, phase: "done", done: true, items: [] });
            deps.onError?.(err, req);
          }
        }
        return;
      }

      const ordered = orderBlocksViewportFirst(blocks);
      let aiReady = false;
      let needDraft: PdfTranslateBlockInput[] = ordered;
      let needAi: PdfTranslateBlockInput[] = [];
      let translatedCount = 0;
      let failedBatches = 0;
      let lastError: unknown = null;

      if (!req.force) {
        try {
          const cached = await probeCache(ordered, baseOpts);
          if (isCancelled()) {
            deps.onBatch({
              jobId,
              page: req.page,
              phase: "done",
              done: true,
              cancelled: true,
              items: [],
            });
            return;
          }
          aiReady = cached.aiReady;
          const cacheItems: PdfTranslateBatchItem[] = [];
          needDraft = [];
          needAi = [];
          for (let i = 0; i < ordered.length; i++) {
            const zh = cached.translations[i];
            const srcTier = cached.tiers[i];
            if (zh) {
              translatedCount++;
              cacheItems.push({
                id: ordered[i].id,
                translation: zh,
                tier: srcTier === "ai" ? "final" : aiReady ? "draft" : "final",
              });
            } else {
              needDraft.push(ordered[i]);
            }
            if (aiReady && srcTier !== "ai") {
              needAi.push(ordered[i]);
            }
          }
          if (cacheItems.length) {
            deps.onBatch({
              jobId,
              page: req.page,
              phase: "cache",
              aiReady,
              done: false,
              items: cacheItems,
            });
          }
          if (!needDraft.length && !needAi.length) {
            deps.onBatch({
              jobId,
              page: req.page,
              phase: "done",
              aiReady,
              done: true,
              items: [],
            });
            return;
          }
        } catch (err) {
          lastError = err;
          needDraft = ordered;
          needAi = [];
        }
      } else {
        try {
          const probe = await probeCache([], baseOpts);
          if (isCancelled()) {
            deps.onBatch({
              jobId,
              page: req.page,
              phase: "done",
              done: true,
              cancelled: true,
              items: [],
            });
            return;
          }
          aiReady = probe.aiReady;
          needDraft = ordered;
          needAi = aiReady ? ordered : [];
        } catch (err) {
          lastError = err;
          needDraft = ordered;
          needAi = [];
        }
      }

      if (mode === "prefetch") {
        const prefetchTargets = aiReady ? needAi : needDraft;
        const waves = chunkProgressive(prefetchTargets, PREFETCH_WAVE_SPECS);
        await runBounded(
          waves.map((wave) => async () => {
            if (isCancelled()) return;
            try {
              const res = await deps.translate(
                wave.map((b) => b.text),
                { ...baseOpts, force: false, engineMode: "auto" },
              );
              if (isCancelled()) return;
              const items: PdfTranslateBatchItem[] = [];
              for (let i = 0; i < wave.length; i++) {
                const zh = res?.translations?.[i]?.trim();
                if (!zh) continue;
                const tier: "draft" | "final" =
                  res?.tiers?.[i] === "ai" || !aiReady ? "final" : "draft";
                items.push({ id: wave[i].id, translation: zh, tier });
              }
              if (items.length) {
                deps.onBatch({
                  jobId,
                  page: req.page,
                  phase: items.some((x) => x.tier === "final") ? "final" : "draft",
                  aiReady,
                  done: false,
                  items,
                });
              }
            } catch {
              // Silent prefetch suppresses errors
            }
          }),
          1,
          isCancelled,
        );
        deps.onBatch({
          jobId,
          page: req.page,
          phase: "done",
          aiReady,
          done: true,
          cancelled: isCancelled(),
          items: [],
        });
        return;
      }

      // Dual-track parallel execution: fast draft + AI refinement
      const draftWaves = chunkProgressive(needDraft, FAST_WAVE_SPECS);
      const aiWaves = aiReady ? chunkProgressive(needAi, AI_WAVE_SPECS) : [];

      const draftTrack = runBounded(
        draftWaves.map((wave) => async () => {
          if (isCancelled()) return;
          try {
            const res = await deps.translate(
              wave.map((b) => b.text),
              { ...baseOpts, force: Boolean(req.force), engineMode: "fast" },
            );
            if (isCancelled()) return;
            const items: PdfTranslateBatchItem[] = [];
            for (let i = 0; i < wave.length; i++) {
              const zh = res?.translations?.[i]?.trim();
              if (!zh) continue;
              const isAi = res?.tiers?.[i] === "ai";
              const tier: "draft" | "final" = isAi || !aiReady ? "final" : "draft";
              translatedCount++;
              items.push({ id: wave[i].id, translation: zh, tier });
            }
            if (items.length) {
              deps.onBatch({
                jobId,
                page: req.page,
                phase: aiReady ? "draft" : "final",
                aiReady,
                done: false,
                items,
              });
            }
          } catch (err) {
            failedBatches++;
            lastError = err;
          }
        }),
        2,
        isCancelled,
      );

      const aiTrack = runBounded(
        aiWaves.map((wave) => async () => {
          if (isCancelled()) return;
          try {
            const res = await deps.translate(
              wave.map((b) => b.text),
              { ...baseOpts, force: Boolean(req.force), engineMode: "auto" },
            );
            if (isCancelled()) return;
            const items: PdfTranslateBatchItem[] = [];
            for (let i = 0; i < wave.length; i++) {
              const zh = res?.translations?.[i]?.trim();
              if (!zh) continue;
              translatedCount++;
              items.push({ id: wave[i].id, translation: zh, tier: "final" });
            }
            if (items.length) {
              deps.onBatch({
                jobId,
                page: req.page,
                phase: "final",
                aiReady,
                done: false,
                items,
              });
            }
          } catch (err) {
            failedBatches++;
            lastError = err;
          }
        }),
        2,
        isCancelled,
      );

      await Promise.all([draftTrack, aiTrack]);
      deps.onBatch({
        jobId,
        page: req.page,
        phase: "done",
        aiReady,
        done: true,
        cancelled: isCancelled(),
        items: [],
      });
      if (!isCancelled() && translatedCount === 0 && failedBatches > 0) {
        deps.onError?.(lastError, req);
      }
    } finally {
      if (activeJobs.get(jobId) === job) {
        activeJobs.delete(jobId);
      }
    }
  }

  return { enqueue, cancel };
}
