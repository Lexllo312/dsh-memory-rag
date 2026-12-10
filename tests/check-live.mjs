// 真实链路验证（会调用真实 DashScope，产生少量费用）。
//
// 与离线脚本的分工：
//   check-*.mjs（除本文件）  假 fetch，零成本，可随时跑
//   本文件                   真 fetch，验证「端点 + key + 模型名 + 参数」四件事
//
// 跑法：node check-live.mjs
// 费用：约 4 次 embedding（每次 1 条短文本）+ 1 次 rerank，合计几厘。
import { apply } from "../index.js";
import { mkdtempSync, rmSync } from "node:fs";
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

// 临时 store 目录：本文件只验证「端点 + key + 模型名 + 参数」是否成立，不需要真实记忆。
// 不隔离会踩到真实 ~/.dsh/memory-rag/store.json —— 曾经因为用默认 storePath 启动，
// 在真实库旁边留下了一个 .stale-bak 副产物（内容与原件一致，但仍是越界）。
const workdir = mkdtempSync(join(tmpdir(), "mr-live-"));

/** 用给定 config 起一个插件实例，返回 route handler。 */
function boot(config) {
  const calls = { routes: [] };
  apply(
    {
      systemPrompt: { section: () => {} },
      tools: { register: () => {} },
      on: () => {},
      inject: (deps, cb) => {
        if (deps.includes("webServer") && deps.includes("connection")) {
          const connection = {
            requestRejection: () => undefined,
            admit: () => ({ peer: { principal: { kind: "owner" } } }),
          };
          cb({
            webServer: { register: (r) => calls.routes.push(r) },
            connection,
            get: (name) => (name === "connection" ? connection : undefined),
          });
        }
      },
      get: () => undefined,
      effect: (fn) => fn(),
    },
    {
      apiKeyEnv: "BAILIAN_API_KEY",
      storePath: join(workdir, "store.json"),
      legacyImportPath: join(workdir, "none.md"),
      ...config,
    },
  );
  return calls.routes[0];
}

async function callApi(route, action, body = {}) {
  const res = {
    status: 0,
    body: null,
    writeHead(s) {
      this.status = s;
    },
    end(p) {
      this.body = JSON.parse(p);
    },
  };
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

console.log("=== 1. 模型目录：只返回向量类 ===");
const route = boot({});
await new Promise((r) => setTimeout(r, 40));
const listed = await callApi(route, "models");
console.log("  embedding:", JSON.stringify(listed.value?.embedding));
console.log("  rerank:   ", JSON.stringify(listed.value?.rerank), "| total:", listed.value?.total);
check("HTTP 200", listed.status === 200, listed.error?.message);
check("拿到至少 1 个 embedding", (listed.value?.embedding?.length ?? 0) >= 1);
check("拿到至少 1 个 rerank", (listed.value?.rerank?.length ?? 0) >= 1);
check("结果里没有非向量模型", !(listed.value?.embedding ?? []).concat(listed.value?.rerank ?? []).some((id) => /image|tts|asr|omni|-vl/i.test(id)));

console.log("\n=== 2. Base URL 容错：三种写法都要能用 ===");
for (const baseUrl of [
  "https://dashscope.aliyuncs.com",
  "https://dashscope.aliyuncs.com/",
  "https://dashscope.aliyuncs.com/compatible-mode/v1",
]) {
  const r = boot({ baseUrl });
  await new Promise((res) => setTimeout(res, 30));
  const got = await callApi(r, "models");
  console.log(`  ${JSON.stringify(baseUrl).padEnd(56)} ${got.ok ? "OK  " + got.value.embedding.length + "e/" + got.value.rerank.length + "r" : "FAIL " + got.error?.message}`);
  check(`baseUrl=${baseUrl}`, got.ok === true, got.error?.message);
}

console.log("\n=== 3. 连通性测试（真调 embedding + rerank）===");
const tested = await callApi(route, "test");
console.log("  ", tested.value?.message);
check("连接正常", tested.value?.ok === true, tested.value?.message);

console.log("\n=== 4. 两个 embedding 模型都支持 dimensions 参数 ===");
for (const model of listed.value?.embedding ?? []) {
  const r = boot({ embedModel: model, dims: 768 });
  await new Promise((res) => setTimeout(res, 30));
  const got = await callApi(r, "test");
  const dims = /（(\d+) 维）/.exec(got.value?.message ?? "")?.[1];
  console.log(`  ${model.padEnd(32)} → ${got.value?.ok ? "OK " + dims + " 维" : "FAIL"}`);
  check(`${model} 支持 dims=768`, got.value?.ok === true && dims === "768", got.value?.message);
}

console.log(failures === 0 ? "\n真实链路全部通过" : `\n${failures} 项失败`);
rmSync(workdir, { recursive: true, force: true });
process.exitCode = failures === 0 ? 0 : 1;
