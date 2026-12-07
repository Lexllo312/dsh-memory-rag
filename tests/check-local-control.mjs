// 本地服务生命周期（插件 Host 侧）端到端验证：真实 spawn local/server.py --lazy，
// 再通过 /admin/load、/admin/unload 独立装卸两个模型。
//
// 跑法（模型目录按实际路径传）：
//   $env:MEMORY_RAG_LOCAL_EMBED_PATH="D:\...\Qwen--Qwen3-Embedding-0.6B"
//   $env:MEMORY_RAG_LOCAL_RERANK_PATH="D:\...\Qwen--Qwen3-Reranker-0.6B"
//   node .\check-local-control.mjs
import { createLocalControl } from "../lib/local-control.js";

const BASE = process.env.MEMORY_RAG_LOCAL_CONTROL_URL || "http://127.0.0.1:19193";
const EMBED_PATH = process.env.MEMORY_RAG_LOCAL_EMBED_PATH || "";
const RERANK_PATH = process.env.MEMORY_RAG_LOCAL_RERANK_PATH || "";
const DEVICE = process.env.MEMORY_RAG_LOCAL_DEVICE || "auto";

let failures = 0;
function check(label, condition, detail) {
  if (condition) console.log(`  OK   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : " → " + detail}`);
  }
}

if (!EMBED_PATH || !RERANK_PATH) {
  console.log("SKIP：需要 MEMORY_RAG_LOCAL_EMBED_PATH / MEMORY_RAG_LOCAL_RERANK_PATH");
  process.exit(0);
}

const config = {
  enabled: true,
  embedProvider: "local",
  rerankProvider: "local",
  localBaseUrl: BASE,
  localEmbedModel: "Qwen/Qwen3-Embedding-0.6B",
  localRerankModel: "Qwen/Qwen3-Reranker-0.6B",
  localEmbedPath: EMBED_PATH,
  localRerankPath: RERANK_PATH,
  localPython: "",
  localDevice: DEVICE,
  localAutoStart: true,
};
const control = createLocalControl({
  getConfig: () => config,
  normalizeBaseUrl: (value) => String(value || "").replace(/\/+$/, ""),
});

console.log("=== 1. 初始未运行 ===");
let status = await control.status();
check("服务未运行", status.reachable === false, JSON.stringify(status));

console.log("\n=== 2. 只启动 embedding ===");
status = await control.start("embed");
check("服务已拉起", status.reachable === true, JSON.stringify(status));
check("embedding 已加载", status.embed?.loaded === true, JSON.stringify(status.embed));
check("rerank 仍未加载", status.rerank?.loaded === false, JSON.stringify(status.rerank));
const emb = await fetch(`${BASE}/v1/embeddings`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "Qwen/Qwen3-Embedding-0.6B", input: "生命周期测试" }),
});
const embBody = await emb.json();
check("embedding 可推理", emb.ok === true && embBody.data?.[0]?.embedding?.length === 1024, emb.status);

console.log("\n=== 3. 断开 embedding、启动 rerank ===");
status = await control.stop("embed");
check("embedding 已断开", status.embed?.loaded === false, JSON.stringify(status.embed));
status = await control.start("rerank");
check("rerank 已加载", status.rerank?.loaded === true, JSON.stringify(status.rerank));
const rerank = await fetch(`${BASE}/rerank`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "Qwen/Qwen3-Reranker-0.6B", query: "测试", documents: ["测试文本", "无关内容"] }),
});
check("rerank 可推理", rerank.ok === true, rerank.status);

console.log("\n=== 4. 自动启动两个模型 ===");
await control.stop("rerank");
await control.autoStart();
status = await control.status();
check("autoStart 后服务可达", status.reachable === true, JSON.stringify(status));
check("autoStart 加载 embedding", status.embed?.loaded === true, JSON.stringify(status.embed));
check("autoStart 加载 rerank", status.rerank?.loaded === true, JSON.stringify(status.rerank));

console.log("\n=== 5. 卸载与进程退出 ===");
await control.stop("embed");
await control.stop("rerank");
control.dispose();
await new Promise((resolve) => setTimeout(resolve, 1200));
try {
  await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1000) });
  check("dispose 后服务已退出", false, "端口仍可达");
} catch {
  check("dispose 后服务已退出", true);
}

console.log(failures === 0 ? "\n本地服务生命周期全部通过" : `\n${failures} 项失败`);
process.exitCode = failures === 0 ? 0 : 1;
