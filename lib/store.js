// input: 当前配置（storePath / legacyImportPath / dims）、embedChunks 与 providerLabel
// output: 向量库加载、串行写锁、原子落盘、损坏/过期备份、重建索引与版本链辅助函数
// pos: 宿主持久化与状态真源层（store.json）；修改本文件时同步更新本注释与 lib/README.md
import { readFile, writeFile, mkdir, rename, unlink } from "node:fs/promises";
import { existsSync, statSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { STORE_VERSION, normalizeChunks, plainChunk } from "./memory.js";
import { embedSpace, parseJson } from "./provider.js";

export function expandHome(p) {
  if (typeof p !== "string" || p === "") return p;
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

export function shortPath(p) {
  const home = homedir();
  return p.startsWith(home) ? "~" + p.slice(home.length).replace(/\\/g, "/") : p;
}

export const sha = (text) => createHash("sha256").update(text).digest("hex");

/**
 * 按结构切块：`## 章节` 定边界，`- 条目` 为单元。
 * 条目跨行（缩进续行）时并入同一条，避免把一条记忆的补充说明拆散；同章节同正文去重。
 */
export function chunkMarkdown(md) {
  const chunks = [];
  let section = "(未分章节)";
  let current = null;
  const flush = () => {
    if (current && current.text.trim() !== "") chunks.push(current);
    current = null;
  };
  for (const line of md.split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      section = heading[1].trim();
      continue;
    }
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item) {
      flush();
      current = { section, text: item[1].trim() };
      continue;
    }
    if (current && /^\s+\S/.test(line)) {
      current.text += "\n" + line.trim();
      continue;
    }
    if (line.trim() === "") flush();
  }
  flush();
  const seen = new Set();
  const unique = [];
  for (const c of chunks) {
    const id = sha(`${c.section}\u0000${c.text}`).slice(0, 12);
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push({ id, section: c.section, text: c.text });
  }
  return unique;
}

function fileSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** 每条向量都必须存在且长度等于当前 dims；长度不符时 cosine 会读到 undefined。 */
function vectorsUsable(chunks, dims) {
  return chunks.every((chunk) => Array.isArray(chunk.vec) && chunk.vec.length === dims);
}

/** 创建单文件 store.json 管理器（含启动一次性旧库导入与串行写锁）。 */
export function createMemoryStore({ getConfig, embedChunks, providerLabel }) {
  const storePath = expandHome(getConfig().storePath);
  const legacyPath = expandHome(getConfig().legacyImportPath);

  let store = {
    version: STORE_VERSION,
    model: embedSpace(getConfig()),
    dims: getConfig().dims,
    updatedAt: 0,
    stale: false,
    chunks: [],
  };
  let storeCorrupt = false;
  let storeQueue = Promise.resolve();

  /** 串行写队列：防止并行工具调用或重建索引并发覆盖 store / 抢同一临时文件。 */
  function withStoreLock(task) {
    const run = storeQueue.then(task, task);
    storeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function backupCorruptStore() {
    if (!existsSync(storePath)) return;
    const target = `${storePath}.corrupt-${Date.now()}`;
    try {
      copyFileSync(storePath, target);
      console.warn(`[memory-rag] store.json 解析失败，已备份至 ${shortPath(target)}`);
    } catch {
      console.warn(`[memory-rag] store.json 解析失败且无法备份`);
    }
  }

  function backupStaleStore() {
    if (!existsSync(storePath)) return;
    const target = `${storePath}.stale-bak`;
    if (existsSync(target)) return;
    try {
      copyFileSync(storePath, target);
    } catch {
      // 备份失败不阻断主流程：真正的数据仍在 store.json 里，直到下一次写入
    }
  }

  async function loadStore() {
    const cfg = getConfig();
    if (existsSync(storePath)) {
      try {
        const parsed = parseJson(await readFile(storePath, "utf8"), "store");
        if (Array.isArray(parsed?.chunks)) {
          store = {
            version: STORE_VERSION,
            model: parsed.model ?? embedSpace(cfg),
            dims: parsed.dims ?? cfg.dims,
            updatedAt: parsed.updatedAt ?? 0,
            stale: false,
            chunks: normalizeChunks(parsed.chunks),
          };
        } else {
          storeCorrupt = true;
          backupCorruptStore();
        }
      } catch {
        storeCorrupt = true;
        backupCorruptStore();
      }
    }

    const modelChanged = store.model !== embedSpace(cfg) || store.dims !== cfg.dims;
    const allVectorized = vectorsUsable(store.chunks, cfg.dims);
    if (modelChanged || !allVectorized) {
      if (store.chunks.length > 0) backupStaleStore();
      store = {
        version: STORE_VERSION,
        model: embedSpace(cfg),
        dims: cfg.dims,
        updatedAt: store.updatedAt,
        stale: store.chunks.length > 0,
        chunks: store.chunks.map(plainChunk),
      };
    }
  }

  /** 当前配置是否仍与内存里的 store 属于同一向量空间（只读判断，不改 store）。 */
  function spaceMatches() {
    const cfg = getConfig();
    return store.model === embedSpace(cfg) && store.dims === cfg.dims;
  }

  /**
   * 写操作前的空间落地：只有真正要落盘时才丢弃旧 vec。
   * @returns {boolean} true = 当前 store 已过期（调用方应只写原文，不要 embed）
   */
  function adoptCurrentSpaceForWrite() {
    const cfg = getConfig();
    const expected = embedSpace(cfg);
    const matches = store.model === expected && store.dims === cfg.dims;
    if (matches) {
      if (store.chunks.length === 0) {
        store = { version: STORE_VERSION, model: expected, dims: cfg.dims, updatedAt: store.updatedAt, stale: false, chunks: [] };
        return false;
      }
      if (vectorsUsable(store.chunks, cfg.dims)) return store.stale === true;
      if (store.chunks.length > 0) backupStaleStore();
      store = {
        version: STORE_VERSION,
        model: expected,
        dims: cfg.dims,
        updatedAt: store.updatedAt,
        stale: store.chunks.length > 0,
        chunks: store.chunks.map(plainChunk),
      };
      return store.stale === true;
    }
    if (store.chunks.length === 0) {
      store = { version: STORE_VERSION, model: expected, dims: cfg.dims, updatedAt: store.updatedAt, stale: false, chunks: [] };
      return false;
    }
    backupStaleStore();
    store = {
      version: STORE_VERSION,
      model: expected,
      dims: cfg.dims,
      updatedAt: store.updatedAt,
      stale: true,
      chunks: store.chunks.map(plainChunk),
    };
    return true;
  }

  /** 原子落盘：先写唯一临时文件再改名，中途失败保留旧库并清理临时文件。 */
  async function saveStore(next = store) {
    await mkdir(dirname(storePath), { recursive: true });
    next.version = STORE_VERSION;
    next.updatedAt = Date.now();
    const body = JSON.stringify(next) + "\n";
    const temp = `${storePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
    await writeFile(temp, body, "utf8");
    try {
      await rename(temp, storePath);
    } catch {
      try {
        await writeFile(storePath, body, "utf8");
      } finally {
        await unlink(temp).catch(() => {});
      }
    }
  }

  function snapshotChunks() {
    return store.chunks.map((chunk) => ({
      ...chunk,
      tags: Array.isArray(chunk.tags) ? [...chunk.tags] : [],
    }));
  }

  /** 判断一条 superseded 历史记录所属版本链上是否仍有 active 版本。 */
  function findActiveDescendant(start) {
    const byId = new Map(store.chunks.map((chunk) => [chunk.id, chunk]));
    const visited = new Set();
    let cursor = start;
    while (cursor && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      if (cursor.status !== "superseded") return cursor;
      if (!cursor.supersededBy) return null;
      cursor = byId.get(cursor.supersededBy);
    }
    return null;
  }

  /** 为同文本新版本分配不碰撞的 id（允许结论回滚到曾被 superseded 的历史文本）。 */
  function uniqueChunkId(section, text, salt = "") {
    const base = salt ? `${section}\u0000${text}\u0000${salt}` : `${section}\u0000${text}`;
    let candidate = sha(base).slice(0, 12);
    let attempt = 1;
    while (store.chunks.some((chunk) => chunk.id === candidate)) {
      candidate = sha(`${base}\u0000#${attempt++}`).slice(0, 12);
    }
    return candidate;
  }

  function storeStats() {
    const cfg = getConfig();
    const matches = spaceMatches();
    const active = store.chunks.filter((chunk) => chunk.status !== "superseded");
    return {
      chunks: store.chunks.length,
      active: active.length,
      superseded: store.chunks.length - active.length,
      sourced: active.filter((chunk) => typeof chunk.sourceSessionId === "string" && chunk.sourceSessionId !== "").length,
      sections: new Set(active.map((chunk) => chunk.section)).size,
      model: matches ? store.model : embedSpace(cfg),
      provider: cfg.embedProvider,
      dims: matches ? store.dims : cfg.dims,
      updatedAt: store.updatedAt,
      stale: store.chunks.length > 0 && (store.stale === true || !matches),
      path: shortPath(storePath),
      bytes: fileSize(storePath),
    };
  }

  // ---------- 一次性导入 + 就绪闸门 ----------
  const loading = (async () => {
    await loadStore();
    if (storeCorrupt) return;
    if (store.chunks.length > 0) return;
    if (!existsSync(legacyPath)) return;
    try {
      const md = await readFile(legacyPath, "utf8");
      const chunks = chunkMarkdown(md);
      if (chunks.length === 0) return;
      store.chunks = await embedChunks(normalizeChunks(chunks));
      await saveStore();
      console.log(`[memory-rag] 已从 ${shortPath(legacyPath)} 导入 ${chunks.length} 条记忆（之后以 store 为唯一真源）`);
    } catch (error) {
      console.warn(`[memory-rag] 导入失败：${error?.message ?? error}`);
    }
  })();

  const ready = () => loading;

  /** 重建索引：按当前模型/维度重算全部条目，算完再一次性替换（失败保留旧库）。 */
  async function rebuildIndex() {
    await ready();
    return withStoreLock(async () => {
      const cfg = getConfig();
      if (store.chunks.length === 0) return { ok: false, message: "库是空的，没有可重建的条目。" };
      const started = Date.now();
      try {
        const plain = store.chunks.map(plainChunk);
        const next = {
          version: STORE_VERSION,
          model: embedSpace(cfg),
          dims: cfg.dims,
          updatedAt: 0,
          stale: false,
          chunks: await embedChunks(plain),
        };
        await saveStore(next);
        store = next;
        return {
          ok: true,
          message: `已重建 ${next.chunks.length} 条（${embedSpace(cfg)} · ${cfg.dims} 维 · ${providerLabel(cfg.embedProvider)}），耗时 ${Date.now() - started} ms`,
        };
      } catch (error) {
        return { ok: false, message: `重建失败（旧库未改动）：${error?.message ?? error}` };
      }
    });
  }

  return {
    storePath,
    legacyPath,
    ready,
    withStoreLock,
    getStore: () => store,
    setStore: (next) => {
      store = next;
    },
    storeStats,
    spaceMatches,
    adoptCurrentSpaceForWrite,
    saveStore,
    snapshotChunks,
    findActiveDescendant,
    uniqueChunkId,
    rebuildIndex,
  };
}
