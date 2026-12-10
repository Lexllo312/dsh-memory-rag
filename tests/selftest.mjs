// 离线自测：用假的 ctx 跑 apply()，覆盖 section / tools / pre-step 注入 / 四个 API action。
// 默认调用云端 Qwen（凭据库里的 BAILIAN_API_KEY）；设置 MEMORY_RAG_LOCAL_URL 可切到
// 本地服务，避免云端欠费/断网时整份自测跑不完：
//   $env:MEMORY_RAG_LOCAL_URL = "http://127.0.0.1:19191"; node selftest.mjs
// 不会写坏真库：add 后立刻 delete，store 隔离在临时目录。
import { apply, chunkMarkdown, cosine } from "../index.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const calls = { sections: [], tools: [], routes: [] };
const handlers = {};

// 忠实模拟 cordis 的 inject 栅栏：只有「服务」受栅栏约束，Context 自己的方法
// （on / inject / effect / get / logger / fiber…）不受限。真实宿主就是这个行为，
// 而 webserver 会把 handler 里逃出来的异常兜成 400 空响应 —— 这正是设置页加载不出来的原因。
const CONTEXT_METHODS = new Set(["on", "once", "off", "emit", "inject", "effect", "get", "logger", "fiber", "set", "provide", "plugin", "mixin"]);
function guard(ctxObject, injected) {
  return new Proxy(ctxObject, {
    get(target, prop, receiver) {
      if (
        typeof prop === "string" &&
        !CONTEXT_METHODS.has(prop) &&
        !injected.includes(prop) &&
        prop in target
      ) {
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

const baseCtx = {
  systemPrompt: { section: (def) => calls.sections.push(def) },
  tools: { register: (tool) => calls.tools.push(tool) },
  on: (event, handler) => {
    handlers[event] = handler;
  },
  inject: (deps, cb) => {
    if (deps.includes("webServer") && deps.includes("connection")) {
      const mockConnection = {
        admit(req) {
          const host = String(req?.headers?.host || "");
          if (!host.startsWith("127.0.0.1:") && !host.startsWith("localhost:")) return { rejection: 403 };
          if (req?.headers?.["sec-fetch-site"] === "cross-site") return { rejection: 403 };
          return { peer: { principal: { kind: "owner" } } };
        },
        requestRejection(req) {
          const r = this.admit(req);
          return "rejection" in r ? r.rejection : undefined;
        },
      };
      // 注入回调里给的是 scoped ctx，只暴露已声明的 webServer 与 connection
      cb(
        guard(
          {
            webServer: { register: (route) => calls.routes.push(route) },
            connection: mockConnection,
            webStartup: { trustedHosts: [] },
            get: (name) => (name === "connection" ? mockConnection : undefined),
          },
          deps,
        ),
      );
    }
  },
  // ctx.get() 是安全读：不在 inject 名单也返回 undefined 而不是抛
  get: () => undefined,
  effect: (fn) => {
    fn();
  },
};

// 顶层只 inject 了 systemPrompt 与 tools
//
// store 必须隔离到临时目录：本文件会真实调用 add / delete，用默认 storePath
// 就是直接改 ~/.dsh/memory-rag/store.json（虽然事后回滚，但中途崩溃会留下脏数据）。
const workdir = mkdtempSync(join(tmpdir(), "mr-selftest-"));
const localBaseUrl = process.env.MEMORY_RAG_LOCAL_URL;
apply(guard(baseCtx, ["systemPrompt", "tools"]), {
  storePath: join(workdir, "store.json"),
  legacyImportPath: join(workdir, "none.md"),
  ...(localBaseUrl
    ? {
        embedProvider: "local",
        rerankProvider: "local",
        localBaseUrl,
        localEmbedModel: process.env.MEMORY_RAG_LOCAL_EMBED || "Qwen/Qwen3-Embedding-0.6B",
        localRerankModel: process.env.MEMORY_RAG_LOCAL_RERANK || "Qwen/Qwen3-Reranker-0.6B",
        dims: 1024,
        timeoutMs: 20000,
      }
    : {}),
});

console.log("section:", calls.sections.map((s) => s.name).join(", "));
console.log("tools:", calls.tools.map((t) => t.name).join(", "));
console.log("events:", Object.keys(handlers).join(", "));
console.log("routes:", calls.routes.map((r) => r.path).join(", "));

// section 在 minimal 预设下应为空
const normal = calls.sections[0].text({ agent: { session: { header: { agentPreset: "standard" } } } });
const silent = calls.sections[0].text({ agent: { session: { header: { agentPreset: "minimal" } } } });
console.log("section 长度:", normal.length, "· minimal:", silent.length);

// 等首次导入完成
await new Promise((resolve) => setTimeout(resolve, 3000));

// ---- 直接驱动 route handler，验证四个 action ----
const route = calls.routes[0];
function makeReq(action, body, overrides = {}) {
  const chunks = [Buffer.from(JSON.stringify(body ?? {}))];
  return {
    method: overrides.method ?? "POST",
    url: "/memory-rag/api/" + action,
    headers: {
      host: overrides.host ?? "127.0.0.1:6501",
      origin: overrides.origin ?? "http://127.0.0.1:6501",
      "sec-fetch-site": overrides.site ?? "same-origin",
      "content-type": overrides.contentType ?? "application/json",
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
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
async function call(action, body, overrides) {
  const res = makeRes();
  await route.handler(makeReq(action, body, overrides), res);
  return { status: res.status, ...res.body };
}

console.log("\n--- 安全栅栏 ---");
const blocked = await call("status", {}, { host: "evil.example.com:6501", origin: "http://evil.example.com:6501" });
console.log("非 loopback 主机:", blocked.status, blocked.error?.code);
const crossSite = await call("status", {}, { site: "cross-site" });
console.log("跨站请求:", crossSite.status, crossSite.error?.code);
const wrongMethod = await call("status", {}, { method: "GET" });
console.log("GET 方法:", wrongMethod.status, wrongMethod.error?.code);

console.log("\n--- status ---");
const status = await call("status");
console.log("status:", status.ok, "chunks=", status.value?.store?.chunks, "key.configured=", status.value?.key?.configured, "source=", status.value?.key?.source);

console.log("\n--- test 连通性 ---");
const tested = await call("test");
console.log("test:", tested.value?.ok, "|", tested.value?.message);

console.log("\n--- search ---");
const searched = await call("search", { query: "代理端口是多少", limit: 3 });
console.log("hits:", searched.value?.hits?.length, "top1:", searched.value?.hits?.[0]?.section, searched.value?.hits?.[0]?.score);

console.log("\n--- models（真实目录，只返回向量类） ---");
const listed = await call("models");
console.log("models:", listed.ok, "embedding=", JSON.stringify(listed.value?.embedding), "rerank=", JSON.stringify(listed.value?.rerank), "total=", listed.value?.total);

console.log("\n--- 字段白名单 ---");
const rejected = await call("settings.update", { section: { storePath: "/tmp/x" } });
console.log("非法字段:", rejected.status, rejected.error?.message);

console.log("\n--- settings.update（无 settings 服务时应 503） ---");
const noSettings = await call("settings.update", { section: { injectK: 5 } });
console.log("settings 未挂载:", noSettings.status, noSettings.error?.code);

console.log("\n--- key.write（无凭据服务时应拒绝且不写文件） ---");
const keyWrite = await call("key.write", { value: "sk-test-should-not-persist" });
console.log("key.write:", keyWrite.value?.ok, "|", keyWrite.value?.message);

console.log("\n--- 未知 action ---");
const unknown = await call("nope");
console.log("unknown:", unknown.status, unknown.error?.code);

// ---- 工具 CRUD ----
const add = calls.tools.find((t) => t.name === "memory_rag_add");
const del = calls.tools.find((t) => t.name === "memory_rag_delete");
const added = await add.execute({ section: "自测", content: "设置页自测条目，验证后立即删除。" }, {});
console.log("\nadd:", added.message);
const removed = await del.execute({ id: added.id }, {});
console.log("delete:", removed.message);

// ---- 切块单元测试 ----
const md = "## 甲\n- 第一条\n- 第二条\n  续行内容\n\n## 乙\n- 第三条\n";
const chunks = chunkMarkdown(md);
console.log("\n切块:", chunks.length, "条");
for (const c of chunks) console.log(`  [${c.section}] ${JSON.stringify(c.text)}`);
console.log("余弦自检（同向量应为 1）:", cosine([1, 0], [1, 0]).toFixed(4));

// ---- 收尾：清掉临时 store ----
rmSync(workdir, { recursive: true, force: true });
console.log("\n临时 store 已清理:", workdir);
