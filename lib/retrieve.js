// input: 配置、store 快照、callEmbed / callRerank / embedInput 与 lib/memory.js 纯函数
// output: 余弦相似度（cosine）与混合召回精排引擎（createRetriever）
// pos: 宿主检索管线层（向量 + BM25 召回 -> Rerank 精排 -> 失败降级 + 软时间回退）；修改本文件时同步更新本注释与 lib/README.md
import { bm25Scores, parseTimeRange, parseDateBoundary, inTimeRange } from "./memory.js";
import { isAbortError, throwIfAborted } from "./provider.js";

export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function createRetriever({ getConfig, defaults, getStore, spaceMatches, callEmbed, callRerank, embedInput }) {
  async function retrieveFromPool(query, pool, topK, cfg, signal) {
    throwIfAborted(signal);
    const [queryVec] = await callEmbed([query], { inputType: "query", signal });
    const cfgRecall = Number.isFinite(cfg.recallK) && cfg.recallK >= 1 ? Math.trunc(cfg.recallK) : defaults.recallK;
    const recallK = Math.max(1, Math.min(pool.length, cfgRecall));

    const vectorScoreById = new Map();
    const vectorScored = pool.map((chunk) => {
      const vectorScore = cosine(queryVec, chunk.vec);
      vectorScoreById.set(chunk.id, vectorScore);
      return { chunk, vectorScore };
    });
    const vectorRanked = vectorScored
      .sort((a, b) => b.vectorScore - a.vectorScore)
      .slice(0, recallK);

    // 关键词通道补上 embedding 不擅长的精确串：端口、错误码、模型名、文件路径。
    const keywordScores = bm25Scores(query, pool);
    const keywordRanked = pool
      .map((chunk, index) => ({ chunk, keywordScore: keywordScores[index] }))
      .filter((item) => item.keywordScore > 0)
      .sort((a, b) => b.keywordScore - a.keywordScore)
      .slice(0, recallK);

    const candidates = new Map();
    for (let index = 0; index < vectorRanked.length; index++) {
      const item = vectorRanked[index];
      candidates.set(item.chunk.id, {
        chunk: item.chunk,
        vectorScore: item.vectorScore,
        keywordScore: 0,
        vectorRank: index + 1,
        keywordRank: null,
        matchedBy: ["vector"],
      });
    }
    for (let index = 0; index < keywordRanked.length; index++) {
      const item = keywordRanked[index];
      const existing = candidates.get(item.chunk.id);
      if (existing) {
        existing.keywordScore = item.keywordScore;
        existing.keywordRank = index + 1;
        existing.matchedBy.push("keyword");
      } else {
        candidates.set(item.chunk.id, {
          chunk: item.chunk,
          // 保留真实余弦分，避免降级融合时只看关键词把权重拉爆。
          vectorScore: vectorScoreById.get(item.chunk.id) ?? 0,
          keywordScore: item.keywordScore,
          vectorRank: null,
          keywordRank: index + 1,
          matchedBy: ["keyword"],
        });
      }
    }
    const list = [...candidates.values()];

    // 重排失败不能让整个检索失败：降级为向量 + 关键词的统一饱和融合（不倒挂、不给无关向量 0.5 托底）。
    // 但调用方显式取消（AbortSignal）必须立即传播，不能伪装成降级结果继续执行。
    try {
      const results = await callRerank(
        query,
        list.map(({ chunk }) => embedInput(chunk)),
        { signal },
      );
      const mapped = results
        .filter((result) => Number.isInteger(result.index) && list[result.index] && Number.isFinite(result.relevance_score))
        .sort((a, b) => b.relevance_score - a.relevance_score)
        .slice(0, topK)
        .map((result) => {
          const hit = list[result.index];
          return { ...hit.chunk, score: result.relevance_score, stage: "rerank", matchedBy: hit.matchedBy };
        });
      if (mapped.length === 0 && list.length > 0) throw new Error("rerank 返回空结果");
      return mapped;
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      return list
        .map((item) => {
          const vectorNorm = Math.max(0, Math.min(1, item.vectorScore));
          // BM25 饱和归一化到 [0, 1)，避免唯一弱匹配也被除以 maxKeyword 放大成 1.0。
          const keywordNorm = item.keywordScore > 0 ? item.keywordScore / (item.keywordScore + 2) : 0;
          const score = 0.65 * vectorNorm + 0.35 * keywordNorm;
          return { ...item.chunk, score, stage: "hybrid", matchedBy: item.matchedBy };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);
    }
  }

  async function retrieve(query, injectK, options = {}) {
    const signal = options.signal;
    throwIfAborted(signal);
    const cfg = getConfig();
    const store = getStore();
    if (!spaceMatches()) return [];
    if (store.chunks.length === 0) return [];
    if (store.stale) return [];

    const cappedQuery = String(query ?? "").slice(0, 2000).trim();
    if (cappedQuery === "") return [];
    const cfgInject = Number.isFinite(cfg.injectK) && cfg.injectK >= 1 ? Math.trunc(cfg.injectK) : defaults.injectK;
    const topK = Math.max(1, Number.isFinite(injectK) && injectK >= 1 ? Math.trunc(injectK) : cfgInject);

    const includeSuperseded = options.includeSuperseded === true;
    const explicitSince = parseDateBoundary(options.since, false);
    const explicitUntil = parseDateBoundary(options.until, true);
    const isExplicitRange = explicitSince !== null || explicitUntil !== null;
    const range = isExplicitRange
      ? { since: explicitSince, until: explicitUntil, label: "explicit" }
      : parseTimeRange(cappedQuery);

    const basePool = store.chunks.filter((chunk) => includeSuperseded || chunk.status !== "superseded");
    if (basePool.length === 0) return [];

    const pool = range ? basePool.filter((chunk) => inTimeRange(chunk, range)) : basePool;
    const softFallback = options.softTimeFallback === true && !isExplicitRange && range !== null;

    if (pool.length === 0) {
      return softFallback ? retrieveFromPool(cappedQuery, basePool, topK, cfg, signal) : [];
    }

    const hits = await retrieveFromPool(cappedQuery, pool, topK, cfg, signal);
    if (softFallback) {
      const minScore = Number.isFinite(options.minScore)
        ? options.minScore
        : Number.isFinite(cfg.minScore)
          ? cfg.minScore
          : defaults.minScore;
      if (!hits.some((hit) => hit.score >= minScore)) {
        return retrieveFromPool(cappedQuery, basePool, topK, cfg, signal);
      }
    }
    return hits;
  }

  return { retrieve };
}
