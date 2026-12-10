// 本地模型端到端验证（需要先启动 local/server.py）。
//
// 覆盖的不是 mock：真实加载两个 Qwen3-0.6B 本地模型目录，走插件自己的
// callEmbed / callRerank / store / retrieve 链路，只把 store 隔离到临时目录。
//
// 跑法：
//   .\local\.venv\Scripts\python.exe .\local\server.py `
//     --embed-model "<ModelScope>\Qwen--Qwen3-Embedding-0.6B" `
//     --rerank-model "<ModelScope>\Qwen--Qwen3-Reranker-0.6B"
//   node .\check-local.mjs
import { apply, embedSpace, localEndpoint } from "../index.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.MEMORY_RAG_LOCAL_URL || "http://127.0.0.1:19191";
const EMBED_MODEL = process.env.MEMORY_RAG_LOCAL_EMBED || "Qwen/Qwen3-Embedding-0.6B";
const RERANK_MODEL = process.env.MEMORY_RAG_LOCAL_RERANK || "Qwen/Qwen3-Reranker-0.6B";
const DIMS = Number(process.env.MEMORY_RAG_LOCAL_DIMS || 1024);

let failures = 0;
function check(label, condition, detail) {
  if (condition) console.log(`  OK   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : " → " + detail}`);
  }
}

console.log("=== 0. 本地服务可达性 ===");
let health;
try {
  const response = await fetch(`${BASE}/health`);
  health = await response.json();
  check("GET /health 200", response.ok === true, response.status);
  check("embedding 模型已加载", Boolean(health?.embed?.model), JSON.stringify(health?.embed));
  check("rerank 模型已加载", Boolean(health?.rerank?.model), JSON.stringify(health?.rerank));
  check(`embedding 维度 = ${DIMS}`, health?.embed?.dims === DIMS, health?.embed?.dims);
} catch (error) {
  console.log(`  FAIL 本地服务不可达：${error?.message ?? error}`);
  console.log("  先启动：.\\local\\.venv\\Scripts\\python.exe .\\local\\server.py --embed-model ... --rerank-model ...");
  process.exit(1);
}
console.log("  device:", health.embed.device, "| 加载模型:", health.embed.model, "+", health.rerank.model);

const workdir = mkdtempSync(join(tmpdir(), "mr-local-"));
const storePath = join(workdir, "store.json");
const calls = { routes: [], tools: [] };
// 模拟宿主 settings 面：验证 settings.update 能整节合并并保留未提交字段。
const settingsState = {
  value: {
    enabled: true,
    embedProvider: "api",
    rerankProvider: "api",
    baseUrl: "https://dashscope.aliyuncs.com",
    embedModel: "qwen3.7-text-embedding",
    rerankModel: "qwen3.7-text-rerank",
    localBaseUrl: "http://127.0.0.1:19191",
    localEmbedModel: "Qwen/Qwen3-Embedding-0.6B",
    localRerankModel: "Qwen/Qwen3-Reranker-0.6B",
    dims: 1024,
    recallK: 20,
    injectK: 5,
    minScore: 0.05,
  },
  revision: 1,
};
const settingsFace = {
  describe: () => [{ ns: "memory-rag", value: settingsState.value, revision: settingsState.revision }],
  replace: async (_ns, merged, _revision) => {
    settingsState.value = merged;
    settingsState.revision += 1;
    return { value: merged, revision: settingsState.revision };
  },
};
const ctx = {
  systemPrompt: { section: () => {} },
  tools: { register: (tool) => calls.tools.push(tool) },
  on: () => {},
  inject: (deps, cb) => {
    if (deps.includes("webServer") && deps.includes("connection")) {
      const connection = {
        requestRejection: () => undefined,
        admit: () => ({ peer: { principal: { kind: "owner" } } }),
      };
      cb({
        webServer: { register: (route) => calls.routes.push(route) },
        connection,
        get: (name) => (name === "connection" ? connection : undefined),
      });
    }
    if (deps.includes("settings")) cb({ settings: settingsFace });
  },
  get: () => undefined,
  effect: (fn) => fn(),
};

apply(ctx, {
  enabled: true,
  embedProvider: "local",
  rerankProvider: "local",
  localBaseUrl: BASE,
  localEmbedModel: EMBED_MODEL,
  localRerankModel: RERANK_MODEL,
  dims: DIMS,
  recallK: 6,
  injectK: 3,
  timeoutMs: 20000,
  storePath,
  legacyImportPath: join(workdir, "none.md"),
});
await new Promise((resolve) => setTimeout(resolve, 300));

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
async function callApi(action, body = {}) {
  const res = makeRes();
  await calls.routes[0].handler(
    {
      method: "POST",
      url: `/memory-rag/api/${action}`,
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

console.log("\n=== 1. 本地模型目录 ===");
const models = await callApi("models");
console.log("  embedding:", JSON.stringify(models.value?.embedding), "rerank:", JSON.stringify(models.value?.rerank));
check("models action 200", models.status === 200, models.error?.message);
check(
  "目录含本地 embedding 模型",
  (models.value?.embedding ?? []).includes(EMBED_MODEL),
  JSON.stringify(models.value?.embedding),
);
check(
  "目录含本地 rerank 模型",
  (models.value?.rerank ?? []).includes(RERANK_MODEL),
  JSON.stringify(models.value?.rerank),
);
check("sources 标为 local", (models.value?.sources ?? []).includes("local"));

console.log("\n=== 1.5 settings.update：新字段可保存且不丢其他字段 ===");
const saved = await callApi("settings.update", {
  section: { embedProvider: "local", rerankProvider: "local", localBaseUrl: BASE },
  expectedRevision: 1,
});
check("settings.update 200", saved.status === 200, saved.error?.message);
check("embedProvider 已保存", saved.value?.value?.embedProvider === "local", JSON.stringify(saved.value));
check("localBaseUrl 已保存", saved.value?.value?.localBaseUrl === BASE, saved.value?.value?.localBaseUrl);
check("未提交的 enabled 保留", saved.value?.value?.enabled === true, saved.value?.value?.enabled);
check("revision 递增", saved.value?.revision === 2, saved.value?.revision);

// 不变量：status 返回的 config 必须本身就能作为 settings.update.section 回写，
// 否则页面「打开 → 不改任何东西 → 点保存」会 400（apiKeyEnv 这类只读字段曾导致）。
const fullDraft = (await callApi("status")).value.config;
const savedFull = await callApi("settings.update", { section: fullDraft });
check("status.config 原样回写 200", savedFull.status === 200, savedFull.error?.message);

const localStatus = await callApi("local.status");
check("local.status 200", localStatus.status === 200, localStatus.error?.message);
check("local.status 报告服务可达", localStatus.value?.reachable === true, JSON.stringify(localStatus.value));
check("local.status 报告 embedding 已加载", localStatus.value?.embed?.loaded === true, JSON.stringify(localStatus.value?.embed));

console.log("\n=== 2. 连通性测试（真实 embedding + rerank）===");
const tested = await callApi("test");
console.log("  ", tested.value?.message);
check("连接正常", tested.value?.ok === true, tested.value?.message);
check("报告 1024 维", /1024 维/.test(tested.value?.message ?? ""), tested.value?.message);
check("报告本地后端", /本地/.test(tested.value?.message ?? ""), tested.value?.message);

console.log("\n=== 3. 写入记忆（每条都走本地 embedding）===");
const add = calls.tools.find((tool) => tool.name === "memory_rag_add");
const entries = [
  ["本机环境", "本机代理是 Clash Verge，混合端口 127.0.0.1:7897；直连模式不走代理。"],
  ["项目", "dsh-memory-rag 的向量库默认存在 ~/.dsh/memory-rag/store.json，原文与向量都在里面。"],
  ["项目", "dsh-memory-rag 支持云端 DashScope 和本地 Embedding/Rerank 两种后端。"],
  ["生活", "周末喜欢去公园散步，顺便拍照。"],
  ["参考资料", "Qwen3-Embedding-0.6B 原生输出 1024 维向量，支持 MRL 截断到更小维度。"],
];
for (const [section, content] of entries) {
  const result = await add.execute({ section, content }, {});
  check(`写入 ${section}/${content.slice(0, 12)}…`, result.ok === true, result.message);
}

const disk = JSON.parse(readFileSync(storePath, "utf8"));
check("store 条目数 = 5", disk.chunks.length === 5, disk.chunks.length);
check("store 模型签名是 local:", disk.model === embedSpace({ embedProvider: "local", localEmbedModel: EMBED_MODEL }), disk.model);
check("store dims = 1024", disk.dims === 1024, disk.dims);
check("每条都有 1024 维向量", disk.chunks.every((chunk) => Array.isArray(chunk.vec) && chunk.vec.length === 1024));
check(
  "向量已归一化（模长约 1）",
  disk.chunks.every((chunk) => Math.abs(Math.hypot(...chunk.vec) - 1) < 0.01),
);

console.log("\n=== 4. 检索：语义命中 + rerank 精排 ===");
const search = calls.tools.find((tool) => tool.name === "memory_rag_search");
const proxy = await search.execute({ query: "我的代理端口是多少", limit: 3 }, {});
console.log("  ", proxy.message);
check("检索成功", proxy.ok === true, proxy.message);
check("top1 命中代理条目", proxy.message.includes("Clash Verge"), proxy.message);
check("确实走了 rerank", proxy.message.includes("· rerank"), proxy.message);
const proxyScore = Number(/id=\w+ · ([\d.]+)/.exec(proxy.message)?.[1] ?? 0);
check("代理条目的 rerank 分数 > 0.5", proxyScore > 0.5, proxyScore);

const vectorStore = await search.execute({ query: "向量库存在哪个文件", limit: 3 }, {});
console.log("  ", vectorStore.message);
check("向量库问题命中 store.json 条目", vectorStore.message.includes("store.json"), vectorStore.message);

console.log("\n=== 5. 重建索引（全量批量 embedding）+ 重建后再次检索验证 ===");
const rebuilt = await callApi("rebuild");
console.log("  ", rebuilt.value?.message);
check("重建成功", rebuilt.value?.ok === true, rebuilt.value?.message);
check("重建条目数 = 5", /已重建 5 条/.test(rebuilt.value?.message ?? ""), rebuilt.value?.message);
check("重建消息带 local 签名", /local:Qwen\/Qwen3-Embedding-0.6B/.test(rebuilt.value?.message ?? ""), rebuilt.value?.message);

// 回归验证：批量重建里较短条目（如「公园散步」）在 left-padding 下向量必须正确，不能取到 PAD token。
const parkAfterRebuild = await search.execute({ query: "周末去哪里散步拍照", limit: 3 }, {});
check("批量重建后短条目仍可准确命中", parkAfterRebuild.ok === true && parkAfterRebuild.message.includes("公园散步"), parkAfterRebuild.message);
const proxyAfterRebuild = await search.execute({ query: "我的代理端口是多少", limit: 3 }, {});
check("批量重建后代理条目仍排第一", proxyAfterRebuild.ok === true && proxyAfterRebuild.message.includes("Clash Verge"), proxyAfterRebuild.message);

// 回归验证：长 query 下 rerank 不得把 Document 截光。
const longPrefix = "请结合我之前的环境配置和项目约定，帮我排查一个比较复杂的本地网络和代理转发问题，顺便确认一下相关细节。".repeat(4);
const longQueryHit = await search.execute({ query: `${longPrefix} 我的代理端口是多少？`, limit: 3 }, {});
check("长提问下 rerank 仍能区分并命中代理条目", longQueryHit.ok === true && longQueryHit.message.includes("Clash Verge"), longQueryHit.message);

console.log("\n=== 6. 本地地址规整 ===");
check("根地址", localEndpoint("http://127.0.0.1:19191", "/health") === "http://127.0.0.1:19191/health");
check("带 /v1", localEndpoint("http://127.0.0.1:19191/v1", "/v1/embeddings") === "http://127.0.0.1:19191/v1/embeddings");
check("带尾斜杠", localEndpoint("http://127.0.0.1:19191/", "/rerank") === "http://127.0.0.1:19191/rerank");
check("误粘完整 embeddings 端点", localEndpoint("http://127.0.0.1:19191/v1/embeddings", "/v1/embeddings") === "http://127.0.0.1:19191/v1/embeddings");
check("误粘完整 rerank 端点", localEndpoint("http://127.0.0.1:19191/rerank", "/rerank") === "http://127.0.0.1:19191/rerank");

console.log("\n=== 7. 单模型装卸载（设置页按钮的后端）===");
async function localHealth() {
  const response = await fetch(`${BASE}/health`);
  return response.json();
}
async function admin(action, target, headers) {
  const response = await fetch(`${BASE}/admin/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(headers || {}) },
    body: JSON.stringify({ target }),
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    // 403 等可能没有 JSON
  }
  return { status: response.status, body };
}
const before = await localHealth();
check("初始 embedding 已加载", before.embed?.loaded === true, JSON.stringify(before.embed));
check("初始 rerank 已加载", before.rerank?.loaded === true, JSON.stringify(before.rerank));

const stoppedEmbed = await admin("unload", "embed");
check("卸载 embedding 200", stoppedEmbed.status === 200, stoppedEmbed.status);
check("卸载后 embed.loaded=false", stoppedEmbed.body?.embed?.loaded === false, JSON.stringify(stoppedEmbed.body?.embed));
const embedAfterStop = await fetch(`${BASE}/v1/embeddings`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: EMBED_MODEL, input: "测试" }),
});
check("卸载后 embedding 返回 503", embedAfterStop.status === 503, embedAfterStop.status);
const loadedEmbed = await admin("load", "embed");
check("重新加载 embedding 200", loadedEmbed.status === 200, loadedEmbed.status);
check("重新加载后 embed.loaded=true", loadedEmbed.body?.embed?.loaded === true, JSON.stringify(loadedEmbed.body?.embed));

const stoppedRerank = await admin("unload", "rerank");
check("卸载 rerank 200", stoppedRerank.status === 200, stoppedRerank.status);
check("卸载后 rerank.loaded=false", stoppedRerank.body?.rerank?.loaded === false, JSON.stringify(stoppedRerank.body?.rerank));
const rerankAfterStop = await fetch(`${BASE}/rerank`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: RERANK_MODEL, query: "测试", documents: ["测试"] }),
});
check("卸载后 rerank 返回 503", rerankAfterStop.status === 503, rerankAfterStop.status);
const loadedRerank = await admin("load", "rerank");
check("重新加载 rerank 200", loadedRerank.status === 200, loadedRerank.status);
check("重新加载后 rerank.loaded=true", loadedRerank.body?.rerank?.loaded === true, JSON.stringify(loadedRerank.body?.rerank));

const evil = await admin("unload", "embed", { Origin: "https://evil.example" });
check("跨站 Origin 被拒绝（403）", evil.status === 403, evil.status);
const crossPort = await admin("unload", "embed", { Origin: "http://127.0.0.1:3000" });
check("同机跨端口 Origin 被拒绝（403）", crossPort.status === 403, crossPort.status);
const wrongCt = await admin("unload", "embed", { "content-type": "text/plain" });
check("非 JSON Content-Type 被拒绝（415）", wrongCt.status === 415, wrongCt.status);
check("拒绝后 embedding 仍加载", (await localHealth()).embed?.loaded === true);

console.log("\n=== 8. 插件 API 的 local.stop / local.start ===");
const apiStop = await callApi("local.stop", { target: "embed" });
check("local.stop 200", apiStop.status === 200, apiStop.error?.message);
check("local.stop 后 embed.loaded=false", apiStop.value?.embed?.loaded === false, JSON.stringify(apiStop.value?.embed));
const apiStart = await callApi("local.start", { target: "embed" });
check("local.start 200", apiStart.status === 200, apiStart.error?.message);
check("local.start 后 embed.loaded=true", apiStart.value?.embed?.loaded === true, JSON.stringify(apiStart.value?.embed));
const badTarget = await callApi("local.start", { target: "both" });
check("非法 target 返回 400", badTarget.status === 400, badTarget.status);

console.log(failures === 0 ? "\n本地模型链路全部通过" : `\n${failures} 项失败`);
rmSync(workdir, { recursive: true, force: true });
process.exitCode = failures === 0 ? 0 : 1;
