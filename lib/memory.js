// 记忆条目的纯函数层：schema 迁移、分词、BM25、时间解析。
// 不依赖宿主、网络或 store 实例，方便离线测试。
export const STORE_VERSION = 2;
const DAY = 24 * 60 * 60 * 1000;

/** 把任意旧条目补齐为 v2 结构；不会改动 vec 以外的既有字段。 */
export function normalizeChunk(chunk) {
  const source = chunk && typeof chunk === "object" ? chunk : {};
  const status = source.status === "superseded" ? "superseded" : "active";
  const revision = Number.isInteger(source.revision) && source.revision > 0 ? source.revision : 1;
  return {
    ...source,
    createdAt: Number.isFinite(source.createdAt) ? source.createdAt : null,
    updatedAt: Number.isFinite(source.updatedAt) ? source.updatedAt : null,
    eventAt: Number.isFinite(source.eventAt) ? source.eventAt : null,
    sourceSessionId:
      typeof source.sourceSessionId === "string" && source.sourceSessionId.trim() !== ""
        ? source.sourceSessionId.trim()
        : null,
    tags: Array.isArray(source.tags)
      ? [
          ...new Set(
            source.tags
              .filter((tag) => typeof tag === "string" && tag.trim() !== "")
              .map((tag) => tag.trim()),
          ),
        ].slice(0, 12)
      : [],
    status,
    revision,
    supersedes:
      typeof source.supersedes === "string" && source.supersedes.trim() !== ""
        ? source.supersedes.trim()
        : null,
    supersededBy:
      typeof source.supersededBy === "string" && source.supersededBy.trim() !== ""
        ? source.supersededBy.trim()
        : null,
  };
}

export function normalizeChunks(chunks) {
  return Array.isArray(chunks) ? chunks.filter((chunk) => chunk && typeof chunk.text === "string").map(normalizeChunk) : [];
}

/** 去掉可再生的 vec，保留全部元数据；stale/rebuild 不能把 createdAt/source 丢掉。 */
export function plainChunk(chunk) {
  const { vec, ...rest } = normalizeChunk(chunk);
  return rest;
}

/**
 * 中文按单字 + 二元组，英文/数字/路径按连续 token。
 * 不引入分词依赖：119 条规模下这种轻量 tokenizer 足够，且对 19191、CUDA、dsh-memory-rag
 * 这类精确串比纯 embedding 更可靠。
 */
export function tokenize(text) {
  const normalized = String(text ?? "").normalize("NFKC").toLowerCase();
  const out = [];
  const latin = /[a-z0-9]+(?:[._/\\:-][a-z0-9]+)*/g;
  for (const match of normalized.matchAll(latin)) {
    const token = match[0];
    out.push(token);
    const parts = token.split(/[._/\\:-]+/).filter(Boolean);
    if (parts.length > 1) out.push(...parts);
  }
  const cjk = /[\u3400-\u9fff]+/g;
  for (const match of normalized.matchAll(cjk)) {
    const run = match[0];
    if (run.length === 1) {
      out.push(run);
      continue;
    }
    for (let i = 0; i < run.length; i++) {
      out.push(run[i]);
      if (i + 1 < run.length) out.push(run.slice(i, i + 2));
    }
  }
  return out.filter(Boolean);
}

/** BM25 分数，返回与 docs 同序的数组。 */
export function bm25Scores(query, docs) {
  const list = Array.isArray(docs) ? docs : [];
  const queryTokens = [...new Set(tokenize(query))];
  if (queryTokens.length === 0 || list.length === 0) return list.map(() => 0);
  const docTokens = list.map((doc) =>
    tokenize([doc?.section, doc?.text, ...(Array.isArray(doc?.tags) ? doc.tags : [])].filter(Boolean).join(" ")),
  );
  const docLengths = docTokens.map((tokens) => tokens.length);
  const average = docLengths.reduce((sum, value) => sum + value, 0) / Math.max(1, list.length);
  if (average <= 0) return list.map(() => 0);

  const documentFrequency = new Map();
  for (const tokens of docTokens) {
    for (const token of new Set(tokens)) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
  }

  const k1 = 1.5;
  const b = 0.75;
  return docTokens.map((tokens, index) => {
    const frequencies = new Map();
    for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    let score = 0;
    for (const token of queryTokens) {
      const tf = frequencies.get(token) ?? 0;
      if (tf === 0) continue;
      const df = documentFrequency.get(token) ?? 0;
      const idf = Math.log(1 + (list.length - df + 0.5) / (df + 0.5));
      const lengthNorm = 1 - b + b * (docLengths[index] / average);
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * lengthNorm));
    }
    return score;
  });
}

function startOfDay(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function startOfWeek(ms) {
  const date = new Date(startOfDay(ms));
  const offset = (date.getDay() + 6) % 7; // 周一为一周起点
  date.setDate(date.getDate() - offset);
  return date.getTime();
}

function startOfMonth(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  date.setDate(1);
  return date.getTime();
}

/**
 * 从提问里识别少量明确的时间词；识别不到就返回 null，不做模糊猜测。
 * 支持：YYYY-MM-DD、YYYY年M月D日、最近 N 天/周/月/年、今天/昨天/本周/上周/本月/上个月。
 */
export function parseTimeRange(query, now = Date.now()) {
  const text = String(query ?? "");
  // 限制边界与分隔符一致性：避免把文件名（memory-v2-2026-11-20.md）、路径或更长数字误判成日期。
  const exact =
    /(?<![\dA-Za-z_/\\-])((?:19|20)\d{2})(?:([-/])\s*(\d{1,2})\s*\2\s*(\d{1,2})|年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?)(?![\dA-Za-z_]|\.[A-Za-z0-9])/.exec(
      text,
    );
  if (exact) {
    const year = Number(exact[1]);
    const month = Number(exact[3] ?? exact[5]);
    const day = Number(exact[4] ?? exact[6]);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) {
      const since = date.getTime();
      const until = new Date(year, month - 1, day + 1).getTime();
      return { since, until, label: "date" };
    }
  }

  const recent = /最近\s*(\d+)\s*(天|日|周|个?月|年)/.exec(text);
  if (recent) {
    const amount = Number(recent[1]);
    const unit = recent[2];
    const span = unit === "天" || unit === "日" ? DAY : unit === "周" ? 7 * DAY : unit === "年" ? 365 * DAY : 30 * DAY;
    if (amount > 0 && amount <= 1000) return { since: now - amount * span, until: null, label: "recent" };
  }

  const today = startOfDay(now);
  if (/今天/.test(text)) return { since: today, until: today + DAY, label: "today" };
  if (/昨天/.test(text)) return { since: today - DAY, until: today, label: "yesterday" };
  if (/本周|这周/.test(text)) return { since: startOfWeek(now), until: null, label: "this-week" };
  if (/上周/.test(text)) {
    const thisWeek = startOfWeek(now);
    return { since: thisWeek - 7 * DAY, until: thisWeek, label: "last-week" };
  }
  if (/本月|这个月/.test(text)) return { since: startOfMonth(now), until: null, label: "this-month" };
  if (/上个月|上月/.test(text)) {
    const thisMonth = startOfMonth(now);
    const previous = new Date(thisMonth);
    previous.setMonth(previous.getMonth() - 1);
    return { since: startOfMonth(previous.getTime()), until: thisMonth, label: "last-month" };
  }
  return null;
}

/** 解析工具/API 传入的显式时间边界；until 用「次日零点」表达包含当天。 */
export function parseDateBoundary(value, endExclusive = false) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  const dateOnly = /^((?:19|20)\d{2})([-/])(\d{1,2})\2(\d{1,2})$/.exec(text);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[3]);
    const day = Number(dateOnly[4]);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
      throw new Error(`无效日期：${text}`);
    }
    return endExclusive ? new Date(year, month - 1, day + 1).getTime() : date.getTime();
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) throw new Error(`无效日期：${text}`);
  return parsed;
}

export function memoryTime(chunk) {
  return Number.isFinite(chunk?.eventAt) ? chunk.eventAt : Number.isFinite(chunk?.createdAt) ? chunk.createdAt : null;
}

export function inTimeRange(chunk, range) {
  if (!range) return true;
  const time = memoryTime(chunk);
  if (!Number.isFinite(time)) return false;
  if (Number.isFinite(range.since) && time < range.since) return false;
  if (Number.isFinite(range.until) && time >= range.until) return false;
  return true;
}

export function formatMemoryDate(ms) {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
