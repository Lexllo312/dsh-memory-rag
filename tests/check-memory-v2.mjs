// 记忆 v2 回归测试：元数据/来源、混合召回、时间过滤、版本链。
//
// 全部用临时 store + 假 embedding/rerank，不碰真实 ~/.dsh/memory-rag/store.json。
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
function check(label, condition, detail) {
  if (condition) console.log(`  OK   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : " → " + detail}`);
  }
}

const mod = await import("../index.js");
const { apply } = mod;

const workdir = mkdtempSync(join(tmpdir(), "mr-v2-"));
const storePath = join(workdir, "store.json");
const legacyPath = join(workdir, "none.md");
const DIMS = 8;

function vec(n = DIMS) {
  return Array.from({ length: n }, () => 1);
}

// 假服务：embedding 全部返回同一向量，确保「精确关键词条目」不会靠向量进候选；
// rerank 按查询里的精确词打分，用来观察 BM25 是否把候选送进了精排。
globalThis.fetch = async (url, init = {}) => {
  const body = JSON.parse(init.body || "{}");
  const target = String(url);
  if (target.includes("/embeddings")) {
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    const dims = body.dimensions || DIMS;
    return response({
      data: inputs.map((_, index) => ({ index, embedding: vec(dims) })),
    });
  }
  if (target.includes("/rerank")) {
    const query = String(body.query || "");
    const documents = Array.isArray(body.documents) ? body.documents : [];
    return response({
      results: documents
        .map((doc, index) => ({ index, relevance_score: scoreDoc(query, String(doc)) }))
        .sort((a, b) => b.relevance_score - a.relevance_score),
    });
  }
  throw new Error(`unexpected fetch: ${target}`);
};

function response(json) {
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify(json);
    },
  };
}

function scoreDoc(query, doc) {
  if (query.includes("19191") && doc.includes("19191")) return 0.99;
  if (query.includes("19192") && doc.includes("19192")) return 0.98;
  if (query.includes("十一月") && doc.includes("十一月")) return 0.97;
  if (query.includes("一月") && doc.includes("一月")) return 0.96;
  return 0.1;
}

function makeCtx() {
  const calls = { routes: [], sections: [], tools: [] };
  const ctx = {
    systemPrompt: { section: (section) => calls.sections.push(section) },
    tools: { register: (tool) => calls.tools.push(tool) },
    on: () => {},
    inject: (deps, callback) => {
      if (deps.includes("webServer") && deps.includes("connection")) {
        const connection = {
          requestRejection: () => undefined,
          admit: () => ({ peer: { principal: { kind: "owner" } } }),
        };
        callback({
          webServer: { register: (route) => calls.routes.push(route) },
          connection,
          get: (name) => (name === "connection" ? connection : undefined),
        });
      }
      if (deps.includes("credentials")) {
        callback({
          credentials: {
            resolve: async () => ({ value: "test-key" }),
            describe: async () => ({ configured: true, source: "test", writable: true }),
            set: async () => {},
            unset: async () => {},
          },
        });
      }
    },
    get: () => undefined,
    effect: (fn) => fn(),
  };
  return { ctx, calls };
}

function boot(config = {}) {
  const { ctx, calls } = makeCtx();
  apply(ctx, {
    storePath,
    legacyImportPath: legacyPath,
    dims: DIMS,
    embedProvider: "local",
    rerankProvider: "local",
    localBaseUrl: "http://local.test",
    localEmbedModel: "test-embed",
    localRerankModel: "test-rerank",
    recallK: 2,
    injectK: 1,
    ...config,
  });
  return calls;
}

function makeStore(chunks, extra = {}) {
  return {
    version: 1,
    model: "local:test-embed",
    dims: DIMS,
    updatedAt: 1700000000000,
    stale: false,
    chunks,
    ...extra,
  };
}

function writeStore(chunks) {
  writeFileSync(storePath, JSON.stringify(makeStore(chunks)), "utf8");
}

function readStore() {
  return JSON.parse(readFileSync(storePath, "utf8"));
}

function tool(calls, name) {
  return calls.tools.find((entry) => entry.name === name);
}

async function callTool(calls, name, args, exec = {}) {
  const definition = tool(calls, name);
  if (!definition) throw new Error(`tool ${name} not registered`);
  return definition.execute(args, exec);
}

function makeRes() {
  const res = {
    status: 0,
    body: null,
    writeHead(status) {
      res.status = status;
    },
    end(payload) {
      res.body = JSON.parse(payload);
    },
  };
  return res;
}

async function callApi(route, action, body = {}) {
  const res = makeRes();
  await route.handler(
    {
      method: "POST",
      url: "/memory-rag/api/" + action,
      headers: {
        host: "127.0.0.1:2396",
        origin: "http://127.0.0.1:2396",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(body));
      },
    },
    res,
  );
  return { status: res.status, ...res.body };
}

function session(id) {
  return { agent: { session: { id } } };
}

console.log("=== 1. 纯函数：迁移默认值 / 分词 / BM25 / 时间解析 ===");
check("导出 normalizeChunk", typeof mod.normalizeChunk === "function");
check("导出 tokenize", typeof mod.tokenize === "function");
check("导出 bm25Scores", typeof mod.bm25Scores === "function");
check("导出 parseTimeRange", typeof mod.parseTimeRange === "function");

if (typeof mod.normalizeChunk === "function") {
  const normalized = mod.normalizeChunk({ id: "x", section: "S", text: "旧条目", vec: vec() });
  check("旧条目默认 active", normalized.status === "active");
  check("旧条目默认 revision=1", normalized.revision === 1);
  check("旧条目 tags 为空数组", Array.isArray(normalized.tags) && normalized.tags.length === 0);
  check("旧条目来源为 null", normalized.sourceSessionId === null);
  check("旧条目记录时间为 null", normalized.createdAt === null);
}

if (typeof mod.tokenize === "function") {
  const tokens = mod.tokenize("CUDA 13.2 端口 19191");
  check("分词保留 CUDA", tokens.includes("cuda"));
  check("分词保留数字 19191", tokens.includes("19191"));
  check("分词保留中文词 端口", tokens.includes("端口"));
}

if (typeof mod.bm25Scores === "function") {
  const docs = [
    { section: "S", text: "alpha beta" },
    { section: "S", text: "端口 19191" },
  ];
  const scores = mod.bm25Scores("19191", docs);
  check("BM25 精确关键词排第一", Array.isArray(scores) && scores[1] > scores[0], JSON.stringify(scores));
}

if (typeof mod.parseTimeRange === "function") {
  const now = Date.parse("2026-11-20T12:00:00+08:00");
  const recent = mod.parseTimeRange("最近7天", now);
  check("最近7天范围存在", recent && Number.isFinite(recent.since), JSON.stringify(recent));
  check("最近7天 since 正确", recent && recent.since === now - 7 * 86400000);
  const exact = mod.parseTimeRange("2026-11-15", now);
  check("日期范围覆盖一整天", exact && exact.until - exact.since === 86400000, JSON.stringify(exact));
  let invalidThrown = false;
  try {
    mod.parseDateBoundary("2026-02-31", false);
  } catch {
    invalidThrown = true;
  }
  check("非法日期被拒绝", invalidThrown);
}

console.log("\n=== 2. v1 store 加载：旧条目自动补元数据，不标 stale ===");
writeStore([{ id: "old1", section: "旧库", text: "旧条目", vec: vec() }]);
let calls = boot();
await new Promise((resolve) => setTimeout(resolve, 60));
let status = await callApi(calls.routes[0], "status");
check("旧库条目保留", status.value.store.chunks === 1, JSON.stringify(status.value.store));
check("旧库不标 stale", status.value.store.stale === false);
check("旧库有效条目=1", status.value.store.active === 1, JSON.stringify(status.value.store));
check("旧库历史版本=0", status.value.store.superseded === 0);

console.log("\n=== 3. add：自动记录来源会话 / 时间 / tags ===");
writeFileSync(storePath, JSON.stringify(makeStore([])), "utf8");
calls = boot();
await new Promise((resolve) => setTimeout(resolve, 60));
await callTool(calls, "memory_rag_add", { section: "测试", content: "alpha beta" }, session("sess-alpha"));
await callTool(calls, "memory_rag_add", { section: "测试", content: "gamma beta" }, session("sess-gamma"));
await callTool(calls, "memory_rag_add", { section: "测试", content: "delta beta" }, session("sess-delta"));
const addedExact = await callTool(
  calls,
  "memory_rag_add",
  { section: "测试", content: "端口 19191", tags: ["dsh", "port"] },
  session("sess-exact"),
);
check("add 成功", addedExact.ok === true, JSON.stringify(addedExact));
let saved = readStore();
let exact = saved.chunks.find((chunk) => chunk.text === "端口 19191");
check("add 记录 createdAt", Number.isFinite(exact?.createdAt), JSON.stringify(exact));
check("add 记录 updatedAt", Number.isFinite(exact?.updatedAt), JSON.stringify(exact));
check("add 记录来源会话", exact?.sourceSessionId === "sess-exact", JSON.stringify(exact));
check("add 记录 tags", JSON.stringify(exact?.tags) === JSON.stringify(["dsh", "port"]), JSON.stringify(exact));
check("add 记录 revision=1", exact?.revision === 1, JSON.stringify(exact));

console.log("\n=== 4. 混合召回：关键词条目靠 BM25 进入 rerank ===");
const search = await callApi(calls.routes[0], "search", { query: "19191", limit: 1 });
check("关键词检索命中 19191", search.value.hits[0]?.text === "端口 19191", JSON.stringify(search.value.hits));
check("命中经过 rerank", search.value.hits[0]?.stage === "rerank", JSON.stringify(search.value.hits[0]));

console.log("\n=== 5. update：旧版本保留、新版本 active、历史可查 ===");
const oldEntry = saved.chunks.find((chunk) => chunk.text === "端口 19191");
const updated = await callTool(
  calls,
  "memory_rag_update",
  { id: oldEntry.id, content: "端口改为 19192" },
  session("sess-update"),
);
check("update 成功", updated.ok === true, JSON.stringify(updated));
check("update 返回新 id", updated.id !== oldEntry.id, JSON.stringify(updated));
saved = readStore();
const oldVersion = saved.chunks.find((chunk) => chunk.id === oldEntry.id);
const newVersion = saved.chunks.find((chunk) => chunk.id === updated.id);
check("旧版本标记 superseded", oldVersion?.status === "superseded", JSON.stringify(oldVersion));
check("旧版本指向新版本", oldVersion?.supersededBy === updated.id, JSON.stringify(oldVersion));
check("新版本 revision=2", newVersion?.revision === 2, JSON.stringify(newVersion));
check("新版本指向旧版本", newVersion?.supersedes === oldEntry.id, JSON.stringify(newVersion));
check("新版本记录新来源", newVersion?.sourceSessionId === "sess-update", JSON.stringify(newVersion));
check("新版本保持 active", newVersion?.status === "active", JSON.stringify(newVersion));

const history = await callTool(calls, "memory_rag_history", { id: updated.id });
check("history 工具存在", history.ok === true, JSON.stringify(history));
check("history 含两个版本", history.message.includes("v1") && history.message.includes("v2"), history.message);
check("history 标出 superseded", history.message.includes("superseded"), history.message);

const activeSearch = await callApi(calls.routes[0], "search", { query: "结论 端口 19192", limit: 10 });
check("默认检索不含旧版本", activeSearch.value.hits.every((hit) => hit.id !== oldEntry.id), JSON.stringify(activeSearch.value.hits));
const historySearch = await callApi(calls.routes[0], "search", {
  query: "结论 端口 19192",
  limit: 10,
  includeSuperseded: true,
});
check("includeSuperseded 可看到旧版本", historySearch.value.hits.some((hit) => hit.id === oldEntry.id), JSON.stringify(historySearch.value.hits));

const updateOld = await callTool(calls, "memory_rag_update", { id: oldEntry.id, content: "不应成功" }, session("sess-x"));
check("不能直接改 superseded 版本", updateOld.ok === false, JSON.stringify(updateOld));

console.log("\n=== 6. 时间过滤：eventAt 优先于 createdAt ===");
await callTool(
  calls,
  "memory_rag_add",
  { section: "时间", content: "一月事件", eventAt: "2026-01-15" },
  session("sess-jan"),
);
await callTool(
  calls,
  "memory_rag_add",
  { section: "时间", content: "十一月事件", eventAt: "2026-11-15" },
  session("sess-nov"),
);
const ranged = await callApi(calls.routes[0], "search", {
  query: "事件",
  limit: 10,
  since: "2026-11-15",
  until: "2026-11-16",
});
check("时间过滤只返回十一月事件", ranged.value.hits.length === 1 && ranged.value.hits[0].text === "十一月事件", JSON.stringify(ranged.value.hits));

console.log("\n=== 7. rebuild 保留元数据与版本状态 ===");
const rebuilt = await callApi(calls.routes[0], "rebuild");
check("rebuild 成功", rebuilt.value.ok === true, JSON.stringify(rebuilt.value));
saved = readStore();
const rebuiltNew = saved.chunks.find((chunk) => chunk.id === updated.id);
const rebuiltOld = saved.chunks.find((chunk) => chunk.id === oldEntry.id);
check("rebuild 保留新版本来源", rebuiltNew?.sourceSessionId === "sess-update", JSON.stringify(rebuiltNew));
check("rebuild 保留新版本 revision", rebuiltNew?.revision === 2, JSON.stringify(rebuiltNew));
check("rebuild 保留旧版本状态", rebuiltOld?.status === "superseded", JSON.stringify(rebuiltOld));
check("rebuild 保留旧版本关系", rebuiltOld?.supersededBy === updated.id, JSON.stringify(rebuiltOld));

console.log("\n=== 8. store 文件存在且版本为 2 ===");
check("store 已落盘", existsSync(storePath));
check("store version=2", readStore().version === 2, String(readStore().version));

rmSync(workdir, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "全部通过" : failures + " 项失败"}`);
process.exitCode = failures === 0 ? 0 : 1;
