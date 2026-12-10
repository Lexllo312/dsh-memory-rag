// 换模型 / 换维度后数据不丢的回归测试。
//
// 背景（实测复现过的 bug）：loadStore 里模型或维度对不上就把 chunks 整个清空，
// 于是「页面换 embedModel → 重启」会得到 chunks=0：检索永久空、重建按钮报
// 「库是空的」、磁盘上 71 条在插件视角下全消失。而「获取可用模型」功能让换模型
// 变成一次点击，触发概率大幅上升，所以这条必须锁死。
//
// 每个场景都用独立的临时 store 文件，不碰真实 ~/.dsh/memory-rag/store.json。
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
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

// 宿主包（defineTool / createUserMessage）在离线环境下拿不到，用假 ctx 让 apply 跑起来。
// store 逻辑不依赖它们，测试只关心 loadStore / retrieve / rebuild 的行为。
const { apply } = await import("../index.js");

const workdir = mkdtempSync(join(tmpdir(), "mr-stale-"));
const storePath = join(workdir, "store.json");

function makeStore(model, dims, chunks) {
  return { version: 1, model, dims, updatedAt: 1700000000000, chunks };
}
function vec(n) {
  // 稳定的假向量：dims 长度，元素有值即可（不需要真实语义）
  return Array.from({ length: n }, (_, i) => Math.cos(i) + 0.1);
}

function makeCtx() {
  const calls = { routes: [], sections: [], tools: [] };
  const ctx = {
    systemPrompt: { section: (d) => calls.sections.push(d) },
    tools: { register: (t) => calls.tools.push(t) },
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
      if (deps.includes("credentials")) {
        cb({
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

function makeRes() {
  const res = {
    status: 0,
    body: null,
    writeHead(s) {
      res.status = s;
    },
    end(p) {
      res.body = JSON.parse(p);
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

// 假 embedding：返回定长向量，不花钱。
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  const dims = body.dimensions || 8;
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({ data: inputs.map((_, i) => ({ index: i, embedding: vec(dims) })) });
    },
  };
};

function boot(config) {
  const { ctx, calls } = makeCtx();
  apply(ctx, { storePath, legacyImportPath: join(workdir, "none.md"), dims: 8, ...config });
  return calls;
}

console.log("=== 1. 模型一致 + 条目都带 vec → 正常加载，stale=false ===");
writeFileSync(
  storePath,
  JSON.stringify(
    makeStore("m-a", 8, [
      { id: "a1", section: "S", text: "第一条", vec: vec(8) },
      { id: "a2", section: "S", text: "第二条", vec: vec(8) },
    ]),
  ),
  "utf8",
);
let calls = boot({ embedModel: "m-a", dims: 8 });
await new Promise((r) => setTimeout(r, 60));
let status = await callApi(calls.routes[0], "status");
console.log("  chunks =", status.value.store.chunks, "stale =", status.value.store.stale);
check("条目保留 2 条", status.value.store.chunks === 2);
check("stale=false", status.value.store.stale === false);

console.log("\n=== 2. 换模型后重启 → 原文保留，stale=true（旧行为是 chunks=0）===");
writeFileSync(
  storePath,
  JSON.stringify(
    makeStore("m-a", 8, [
      { id: "a1", section: "S", text: "第一条", vec: vec(8) },
      { id: "a2", section: "S", text: "第二条", vec: vec(8) },
    ]),
  ),
  "utf8",
);
calls = boot({ embedModel: "m-b", dims: 8 });
await new Promise((r) => setTimeout(r, 60));
status = await callApi(calls.routes[0], "status");
console.log("  chunks =", status.value.store.chunks, "stale =", status.value.store.stale, "model =", status.value.store.model);
check("原文没被清空（2 条还在）", status.value.store.chunks === 2, "chunks=" + status.value.store.chunks);
check("stale=true 明确标记", status.value.store.stale === true);
check("model 已更新成新模型", status.value.store.model === "m-b");
check("旧库已另存备份", existsSync(storePath + ".stale-bak"));
const backup = JSON.parse(readFileSync(storePath + ".stale-bak", "utf8"));
check("备份里带原始 vec", Array.isArray(backup.chunks[0].vec) && backup.chunks[0].vec.length === 8);

console.log("\n=== 3. stale 库上检索 → 不注入（宁可空也不注入错的）===");
const searched = await callApi(calls.routes[0], "search", { query: "第一条" });
console.log("  hits =", searched.value.hits.length, "ok =", searched.ok);
check("检索返回 0 条而不是 NaN 分数", searched.ok === true && searched.value.hits.length === 0);

console.log("\n=== 4. stale 库上重建 → 能救回来（旧行为报「库是空的」）===");
const rebuilt = await callApi(calls.routes[0], "rebuild");
console.log("  rebuild:", rebuilt.value.ok, "|", rebuilt.value.message);
check("重建成功", rebuilt.value.ok === true, JSON.stringify(rebuilt.value));
check("重建后条目数不变（2 条）", /已重建 2 条/.test(rebuilt.value.message || ""), rebuilt.value.message);
const afterRebuild = await callApi(calls.routes[0], "status");
check("stale 复位为 false", afterRebuild.value.store.stale === false);
check("重建后检索可用", (await callApi(calls.routes[0], "search", { query: "第一条" })).value.hits.length > 0);

console.log("\n=== 5. 换维度后重启 → 同样保留原文 ===");
writeFileSync(
  storePath,
  JSON.stringify(makeStore("m-b", 8, [{ id: "b1", section: "S", text: "维度测试", vec: vec(8) }])),
  "utf8",
);
calls = boot({ embedModel: "m-b", dims: 16 });
await new Promise((r) => setTimeout(r, 60));
status = await callApi(calls.routes[0], "status");
console.log("  chunks =", status.value.store.chunks, "stale =", status.value.store.stale, "dims =", status.value.store.dims);
check("换维度也保留原文", status.value.store.chunks === 1);
check("换维度也标 stale", status.value.store.stale === true);
check("dims 已更新", status.value.store.dims === 16);

console.log("\n=== 6. 磁盘上条目缺 vec（过期库被落盘后再加载）→ 也必须判 stale ===");
writeFileSync(
  storePath,
  JSON.stringify(
    makeStore("m-b", 16, [
      { id: "c1", section: "S", text: "无向量条目一" },
      { id: "c2", section: "S", text: "无向量条目二" },
    ]),
  ),
  "utf8",
);
calls = boot({ embedModel: "m-b", dims: 16 });
await new Promise((r) => setTimeout(r, 60));
status = await callApi(calls.routes[0], "status");
console.log("  chunks =", status.value.store.chunks, "stale =", status.value.store.stale);
check("模型一致但缺 vec 仍判 stale", status.value.store.stale === true, "stale=" + status.value.store.stale);
check("原文保留", status.value.store.chunks === 2);
const nanHits = await callApi(calls.routes[0], "search", { query: "无向量" });
check("不会算出 NaN 分数", nanHits.value.hits.length === 0);

console.log("\n=== 7. 部分条目有 vec、部分没有（混杂库）→ 判 stale ===");
writeFileSync(
  storePath,
  JSON.stringify(
    makeStore("m-b", 16, [
      { id: "d1", section: "S", text: "有向量", vec: vec(16) },
      { id: "d2", section: "S", text: "没向量" },
    ]),
  ),
  "utf8",
);
calls = boot({ embedModel: "m-b", dims: 16 });
await new Promise((r) => setTimeout(r, 60));
status = await callApi(calls.routes[0], "status");
console.log("  chunks =", status.value.store.chunks, "stale =", status.value.store.stale);
check("混杂库判 stale（避免 undefined 参与余弦）", status.value.store.stale === true);
check("两条原文都在", status.value.store.chunks === 2);

console.log("\n=== 8. 备份只写一次，不覆盖 ===");
const bakBefore = readFileSync(storePath + ".stale-bak", "utf8");
writeFileSync(
  storePath,
  JSON.stringify(makeStore("m-c", 16, [{ id: "e1", section: "S", text: "新内容", vec: vec(16) }])),
  "utf8",
);
calls = boot({ embedModel: "m-d", dims: 16 });
await new Promise((r) => setTimeout(r, 60));
const bakAfter = readFileSync(storePath + ".stale-bak", "utf8");
check("备份未被后续重启覆盖", bakBefore === bakAfter);

console.log("\n=== 9. 本地/云端切换：向量空间按 provider + 模型名判定 ===");
writeFileSync(
  storePath,
  JSON.stringify(
    makeStore("local:Qwen/Qwen3-Embedding-0.6B", 8, [
      { id: "l1", section: "S", text: "本地条目", vec: vec(8) },
    ]),
  ),
  "utf8",
);
calls = boot({
  embedProvider: "local",
  localEmbedModel: "Qwen/Qwen3-Embedding-0.6B",
  localBaseUrl: "http://127.0.0.1:19191",
  dims: 8,
});
await new Promise((r) => setTimeout(r, 60));
status = await callApi(calls.routes[0], "status");
check("本地模型一致 → 不判 stale", status.value.store.stale === false, status.value.store.stale);
check("本地签名保留", status.value.store.model === "local:Qwen/Qwen3-Embedding-0.6B", status.value.store.model);

// 只改本地服务地址不应让向量失效（同一模型，同一向量空间）
calls = boot({
  embedProvider: "local",
  localEmbedModel: "Qwen/Qwen3-Embedding-0.6B",
  localBaseUrl: "http://127.0.0.1:19999",
  dims: 8,
});
await new Promise((r) => setTimeout(r, 60));
status = await callApi(calls.routes[0], "status");
check("只改本地地址 → 不判 stale", status.value.store.stale === false, status.value.store.stale);

// 切回云端模型：签名不同，必须判 stale 并保留原文
calls = boot({ embedProvider: "api", embedModel: "m-cloud", dims: 8 });
await new Promise((r) => setTimeout(r, 60));
status = await callApi(calls.routes[0], "status");
check("本地→云端 → 判 stale", status.value.store.stale === true, status.value.store.stale);
check("本地→云端 → 原文保留", status.value.store.chunks === 1, status.value.store.chunks);
check("本地→云端 → 签名更新", status.value.store.model === "m-cloud", status.value.store.model);

console.log("\n=== 10. 运行中热切换（不重启）→ 立即标 stale，add 只写原文 ===");
writeFileSync(
  storePath,
  JSON.stringify(
    makeStore("m-cloud", 8, [
      { id: "h1", section: "S", text: "旧空间条目", vec: vec(8) },
    ]),
  ),
  "utf8",
);
const hot = makeCtx();
const hotConfig = {
  embedProvider: "api",
  embedModel: "m-cloud",
  dims: 8,
  storePath,
  legacyImportPath: join(workdir, "none.md"),
};
apply(hot.ctx, hotConfig);
await new Promise((r) => setTimeout(r, 60));
status = await callApi(hot.calls.routes[0], "status");
check("切换前 stale=false", status.value.store.stale === false, status.value.store.stale);

// 模拟设置页保存 volatile 配置：同一个 apply 实例的 config 对象被就地改写
hotConfig.embedProvider = "local";
hotConfig.localEmbedModel = "Qwen/Qwen3-Embedding-0.6B";
const hotStatus = await callApi(hot.calls.routes[0], "status");
console.log("  hot status: model =", hotStatus.value.store.model, "stale =", hotStatus.value.store.stale);
check("热切换后立即 stale", hotStatus.value.store.stale === true, hotStatus.value.store.stale);
check("热切换后签名更新", hotStatus.value.store.model === "local:Qwen/Qwen3-Embedding-0.6B", hotStatus.value.store.model);

const hotAdd = hot.calls.tools.find((tool) => tool.name === "memory_rag_add");
const hotAdded = await hotAdd.execute({ section: "S", content: "热切换后新增" }, {});
console.log("  hot add:", hotAdded.message);
check("stale 下 add 只写原文并提示重建", /原文/.test(hotAdded.message) && /重建/.test(hotAdded.message), hotAdded.message);
const hotDisk = JSON.parse(readFileSync(storePath, "utf8"));
check("热切换后磁盘 model 是本地签名", hotDisk.model === "local:Qwen/Qwen3-Embedding-0.6B", hotDisk.model);
check("热切换后旧 vec 已丢弃", hotDisk.chunks.every((chunk) => !Array.isArray(chunk.vec)));
check("热切换后原文保留", hotDisk.chunks.some((chunk) => chunk.text === "旧空间条目"));
check("热切换后新增原文存在", hotDisk.chunks.some((chunk) => chunk.text === "热切换后新增"));

console.log("\n=== 11. 切走再切回（中间无写操作）→ 旧向量仍有效，不应永久 stale ===");
writeFileSync(
  storePath,
  JSON.stringify(
    makeStore("m-cloud", 8, [{ id: "r1", section: "S", text: "可恢复条目", vec: vec(8) }]),
  ),
  "utf8",
);
const round = makeCtx();
const roundConfig = {
  embedProvider: "api",
  embedModel: "m-cloud",
  dims: 8,
  storePath,
  legacyImportPath: join(workdir, "none.md"),
};
apply(round.ctx, roundConfig);
await new Promise((r) => setTimeout(r, 60));
check("初始健康", (await callApi(round.calls.routes[0], "status")).value.store.stale === false);
roundConfig.embedProvider = "local";
roundConfig.localEmbedModel = "Qwen/Qwen3-Embedding-0.6B";
check("切到本地后 stale", (await callApi(round.calls.routes[0], "status")).value.store.stale === true);
roundConfig.embedProvider = "api";
const back = await callApi(round.calls.routes[0], "status");
console.log("  切回后: model =", back.value.store.model, "stale =", back.value.store.stale);
check("切回云端后恢复健康", back.value.store.stale === false, back.value.store.stale);
check("切回后签名恢复", back.value.store.model === "m-cloud", back.value.store.model);
const backSearch = await callApi(round.calls.routes[0], "search", { query: "可恢复" });
check("切回后检索可用（旧 vec 没被丢）", backSearch.value.hits.length > 0, JSON.stringify(backSearch.value));

console.log("\n=== 12. 空库热切换后第一次 add → 应正常 embed，而不是只写原文 ===");
writeFileSync(storePath, JSON.stringify(makeStore("m-cloud", 8, [])), "utf8");
const empty = makeCtx();
const emptyConfig = {
  embedProvider: "api",
  embedModel: "m-cloud",
  dims: 8,
  storePath,
  legacyImportPath: join(workdir, "none.md"),
};
apply(empty.ctx, emptyConfig);
await new Promise((r) => setTimeout(r, 60));
emptyConfig.embedProvider = "local";
emptyConfig.localEmbedModel = "Qwen/Qwen3-Embedding-0.6B";
const emptyAdd = empty.calls.tools.find((tool) => tool.name === "memory_rag_add");
const emptyAdded = await emptyAdd.execute({ section: "S", content: "空库第一次写入" }, {});
console.log("  ", emptyAdded.message);
check("空库 add 成功", emptyAdded.ok === true, emptyAdded.message);
check("空库 add 没有走「只写原文」分支", !/原文/.test(emptyAdded.message), emptyAdded.message);
const emptyDisk = JSON.parse(readFileSync(storePath, "utf8"));
check("空库 add 后带向量", Array.isArray(emptyDisk.chunks[0]?.vec) && emptyDisk.chunks[0].vec.length === 8);
check("空库 add 后签名是本地", emptyDisk.model === "local:Qwen/Qwen3-Embedding-0.6B", emptyDisk.model);

rmSync(workdir, { recursive: true, force: true });
console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exitCode = failures === 0 ? 0 : 1;
