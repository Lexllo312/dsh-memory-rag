// 「获取可用模型」链路的离线断言：
//   1. classifyModels 的分类规则（含混合名、大小写、脏数据）
//   2. 用真实 /compatible-mode/v1/models 的返回体形状验证只挑出向量类
//   3. route 的 models action 走通（假 fetch）
//   4. 客户端渲染：点「获取可用模型」后模型字段变成下拉框，选项来自目录
import { readFileSync } from "node:fs";
import { classifyModels } from "../index.js";

let failures = 0;
function check(label, condition, detail) {
  if (condition) {
    console.log(`  OK   ${label}`);
  } else {
    failures++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : " → " + detail}`);
  }
}

console.log("=== 1. classifyModels 分类规则 ===");
const sample = [
  // 真实形状：只有 id / object / created / owned_by
  { id: "qwen3.7-text-embedding", object: "model", created: 1784119182, owned_by: "system" },
  { id: "qwen3.7-text-embedding-flash", object: "model", created: 1788180620, owned_by: "system" },
  { id: "qwen3.7-text-rerank", object: "model", created: 1792657272, owned_by: "system" },
  { id: "qwen3.7-max", object: "model", created: 1793949409, owned_by: "system" },
  { id: "qwen-image-3.0-pro", object: "model", created: 1793949409, owned_by: "system" },
  { id: "glm-5", object: "model", created: 1793949409, owned_by: "system" },
];
const got = classifyModels(sample);
console.log("  embedding:", JSON.stringify(got.embedding));
console.log("  rerank:   ", JSON.stringify(got.rerank));
check("embedding 3 项里挑出 2 个", got.embedding.length === 2);
check("rerank 挑出 1 个", got.rerank.length === 1);
check("chat 模型没被误收", !got.embedding.includes("qwen3.7-max") && !got.embedding.includes("glm-5"));
check("排序稳定", got.embedding[0] === "qwen3.7-text-embedding");

console.log("\n=== 2. 边界：混合名 / 大小写 / 脏数据 ===");
const edge = classifyModels([
  { id: "Foo-Rerank-Embedding" }, // 含 rerank → 归 rerank，不能同时进 embedding
  { id: "TEXT-EMBED-V2" }, // 大写也要认
  { id: "text-embedding-3" },
  { id: "" }, // 空 id 跳过
  { id: "   " }, // 空白 id 跳过
  null,
  { notId: 1 },
  "bare-string",
]);
console.log("  embedding:", JSON.stringify(edge.embedding));
console.log("  rerank:   ", JSON.stringify(edge.rerank));
check("混合名只进 rerank", edge.rerank.includes("Foo-Rerank-Embedding") && !edge.embedding.includes("Foo-Rerank-Embedding"));
check("大写可识别", edge.embedding.includes("TEXT-EMBED-V2"));
check("空 id 被跳过", edge.embedding.length === 2 && edge.rerank.length === 1);
check("非数组输入不抛", classifyModels(undefined).embedding.length === 0 && classifyModels(null).rerank.length === 0);

// ---- 加载宿主插件（假 ctx），验证 route 的 models action ----
console.log("\n=== 3. route /models 走通 ===");
const { apply } = await import("../index.js");

const calls = { routes: [] };
const handlers = {};
const baseCtx = {
  systemPrompt: { section: () => {} },
  tools: { register: () => {} },
  on: (event, handler) => {
    handlers[event] = handler;
  },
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

// 用真实凭据库里的 key 打真实接口会被本测试的假 fetch 拦住；这里同时验证请求形状。
let seenRequest = null;
globalThis.fetch = async (url, init) => {
  seenRequest = { url: String(url), method: init?.method, auth: init?.headers?.Authorization };
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({ object: "list", data: sample, has_more: false });
    },
  };
};

apply(baseCtx, { apiKeyRef: "X", apiKeyEnv: "BAILIAN_API_KEY" });
await new Promise((r) => setTimeout(r, 50));

const route = calls.routes[0];
function makeReq(action) {
  return {
    method: "POST",
    url: "/memory-rag/api/" + action,
    headers: {
      host: "127.0.0.1:2396",
      origin: "http://127.0.0.1:2396",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from("{}");
    },
  };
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
const res = makeRes();
await route.handler(makeReq("models"), res);
console.log("  HTTP", res.status, "ok=", res.body.ok);
if (res.body.ok) {
  console.log("  embedding:", JSON.stringify(res.body.value.embedding));
  console.log("  rerank:   ", JSON.stringify(res.body.value.rerank), "total=", res.body.value.total);
} else {
  console.log("  error:", JSON.stringify(res.body.error));
}
check("HTTP 200", res.status === 200);
check("只返回向量类", res.body.ok === true && res.body.value.embedding.length === 2 && res.body.value.rerank.length === 1);
check("total 是原始条数", res.body.value?.total === sample.length);
check("请求打到 /compatible-mode/v1/models", /\/compatible-mode\/v1\/models$/.test(seenRequest?.url || ""), seenRequest?.url);
check("用 GET + Bearer", seenRequest?.method === "GET" && /^Bearer .+/.test(seenRequest?.auth || ""));

console.log("\n=== 4. 客户端：标签渲染与点选 ===");
const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
const hookState = [];
let hookIndex = 0;
const React = {
  createElement(type, props, ...children) {
    if (typeof type === "function") return type({ ...(props || {}), children });
    return { type, props: { ...(props || {}), children: children.length === 1 ? children[0] : children } };
  },
  useState(initial) {
    const at = hookIndex++;
    if (hookState[at] === undefined) hookState[at] = typeof initial === "function" ? initial() : initial;
    return [hookState[at], (n) => { hookState[at] = typeof n === "function" ? n(hookState[at]) : n; }];
  },
  useEffect() { hookIndex++; },
  useRef(v) { hookIndex++; return { current: v }; },
};
const styleNodes = [];
globalThis.document = {
  head: {
    appendChild(el) { el.parentNode = globalThis.document.head; styleNodes.push(el); },
    removeChild(el) { el.parentNode = null; const i = styleNodes.indexOf(el); if (i >= 0) styleNodes.splice(i, 1); },
  },
  getElementById(id) { return styleNodes.find((el) => el.id === id && el.parentNode) || null; },
  createElement() {
    return { id: "", textContent: "", parentNode: null, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } };
  },
};
let loaded = null;
globalThis.window = { __ModuleLoader__: { load: (e) => { loaded = e; } } };
new Function("window", "document", "console", source)(globalThis.window, globalThis.document, console);
const mod = loaded.factory((n) => {
  if (n === "react") return React;
  throw new Error("unexpected require: " + n);
});
const registered = [];
await mod.apply({
  get: (n) => (n === "slots" ? { inject: (_x, cb) => cb(), register: (d, c) => registered.push({ d, c }) } : undefined),
  effect: (fn) => fn(),
});
const component = registered[0].c;

function collect(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) collect(c, out); return out; }
  if (typeof node.props?.className === "string") out.push(node.props.className);
  if (node.props) collect(node.props.children, out);
  return out;
}
function textOf(node) {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node.props) return textOf(node.props.children);
  return "";
}

const baseData = {
  config: { enabled: true, baseUrl: "https://x", embedModel: "qwen3.7-text-embedding", rerankModel: "qwen3.7-text-rerank", dims: 1024, recallK: 20, injectK: 5, minScore: 0.05, apiKeyRef: "R" },
  key: { configured: true, source: "file", writable: true, ref: "K" },
  store: { chunks: 71, active: 71, superseded: 0, sourced: 71, sections: 9, model: "m", dims: 1024, updatedAt: Date.now(), path: "p", bytes: 1 },
};

function nodesOf(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const c of node) nodesOf(c, out);
    return out;
  }
  out.push(node);
  if (node.props) nodesOf(node.props.children, out);
  return out;
}

function render(modelsSlot, localSlot) {
  hookState.length = 0;
  hookIndex = 0;
  component({});
  // 槽位顺序：data, draft, keyInput, busy, msg, query, hits, loadError, models, local
  hookState[0] = baseData;
  hookState[1] = { ...baseData.config };
  hookState[8] = modelsSlot;
  hookState[9] = localSlot || null;
  hookIndex = 0;
  return component({});
}

const before = render(null);
check("未获取时不渲染下拉框", !collect(before).some((c) => c.includes("mr-select")));
const btnText = textOf(before);
check("有「获取可用模型」按钮", btnText.includes("获取可用模型"), btnText.slice(0, 120));
check("状态卡显示有效条目", btnText.includes("有效条目"), btnText.slice(0, 200));
check("状态卡显示历史版本", btnText.includes("历史版本"), btnText.slice(0, 200));
check("状态卡显示带来源", btnText.includes("带来源"), btnText.slice(0, 200));
check("检索预览有历史版本开关", btnText.includes("检索时包含历史版本"), btnText.slice(0, 300));
check("未获取时模型字段是输入框", nodesOf(before).filter((n) => n.type === "input" && String(n.props?.className || "").includes("mr-input")).length >= 2);

const after = render({ embedding: ["qwen3.7-text-embedding", "qwen3.7-text-embedding-flash"], rerank: ["qwen3.7-text-rerank"], total: 182 });
const cls = collect(after);
const selects = nodesOf(after).filter((n) => n.type === "select");
check("渲染出 2 个下拉框（embedding + rerank）", selects.length === 2, "got " + selects.length);
check("下拉框带 mr-select 样式", cls.filter((c) => c.includes("mr-select")).length === 2);
const embSel = selects[0];
const rerSel = selects[1];
const optValues = (sel) => (sel.props.children || []).map((o) => o.props.value);
console.log("  embedding 选项:", JSON.stringify(optValues(embSel)));
console.log("  rerank 选项:   ", JSON.stringify(optValues(rerSel)));
check("embedding 有 2 个选项", optValues(embSel).length === 2);
check("rerank 有 1 个选项", optValues(rerSel).length === 1);
check("embedding 当前值选中", embSel.props.value === "qwen3.7-text-embedding");
check("rerank 当前值选中", rerSel.props.value === "qwen3.7-text-rerank");
const afterText = textOf(after);
check("选项文案含模型名", afterText.includes("qwen3.7-text-embedding-flash"));
check("提示文案切换成下拉版", afterText.includes("点下拉框选择可用模型"));

console.log("\n=== 5. 当前值不在可用列表里 → 置顶保留，不被悄悄换掉 ===");
const stale = render({ embedding: ["qwen3.7-text-embedding", "qwen3.7-text-embedding-flash"], rerank: ["qwen3.7-text-rerank"], total: 182 });
// 手工把 draft 的 embedModel 改成列表里没有的旧模型
hookState[1] = { ...baseData.config, embedModel: "text-embedding-v3-legacy" };
hookIndex = 0;
const staleTree = component({});
const staleSel = nodesOf(staleTree).filter((n) => n.type === "select")[0];
const staleOpts = (staleSel.props.children || []).map((o) => o.props.value);
console.log("  选项:", JSON.stringify(staleOpts));
check("当前值仍在选项里（不被换掉）", staleOpts.includes("text-embedding-v3-legacy"), JSON.stringify(staleOpts));
check("当前值排在第一位", staleOpts[0] === "text-embedding-v3-legacy");
check("当前值有「不在列表」标注", textOf(staleTree).includes("不在可用列表"));
check("value 仍是当前值", staleSel.props.value === "text-embedding-v3-legacy");

console.log("\n=== 6. 样式表版本与下拉框规则 ===");
const css = styleNodes.map((el) => el.textContent).join("\n");
check("STYLE_REV 已升到 6", styleNodes[0]?.getAttribute("data-rev") === "6", styleNodes[0]?.getAttribute("data-rev"));
check(".mr-select 规则存在", /\.mr-select\{/.test(css));
check(".mr-select option 有底色与字色", /\.mr-select option\{[^}]*background/.test(css) && /\.mr-select option\{[^}]*color/.test(css));
check("旧标签样式已移除", !/\.mr-chip\{/.test(css) && !/\.mr-chips\{/.test(css));

console.log("\n=== 7. 本地后端：显示本地字段、隐藏云端字段 ===");
const localConfig = {
  ...baseData.config,
  embedProvider: "local",
  rerankProvider: "local",
  localBaseUrl: "http://127.0.0.1:19191",
  localEmbedModel: "Qwen/Qwen3-Embedding-0.6B",
  localRerankModel: "Qwen/Qwen3-Reranker-0.6B",
};
hookState.length = 0;
hookIndex = 0;
component({});
hookState[0] = { ...baseData, config: localConfig };
hookState[1] = { ...localConfig };
hookState[8] = null;
hookState[9] = {
  reachable: true,
  embed: { loaded: true, model: "Qwen/Qwen3-Embedding-0.6B" },
  rerank: { loaded: false, model: "Qwen/Qwen3-Reranker-0.6B" },
};
hookIndex = 0;
const localTree = component({});
const localText = textOf(localTree);
const localNodes = nodesOf(localTree);
check("显示本地服务地址", localText.includes("本地服务地址"));
check("显示本地 Embedding 模型字段", localText.includes("本地 Embedding 模型"));
check("显示本地 Rerank 模型字段", localText.includes("本地 Rerank 模型"));
check("不显示云端 Base URL", !localText.includes("云端 Base URL"));
check("不显示 API Key 行", !localText.includes("API Key"));
check(
  "来源 radio 共 4 个（每组 2 个）",
  localNodes.filter((n) => n.type === "input" && n.props?.type === "radio").length === 4,
  localNodes.filter((n) => n.type === "input" && n.props?.type === "radio").length,
);
check(
  "本地模型是文本输入，不是模型下拉框",
  localNodes.filter((n) => n.type === "select" && String(n.props?.className || "").includes("mr-model-select")).length === 0,
  localNodes.filter((n) => n.type === "select" && String(n.props?.className || "").includes("mr-model-select")).length,
);
check("状态卡显示本地来源", localText.includes("Embedding: 本地服务"));
check("保存只提交可编辑字段白名单", source.includes("section: editableSection()"));
check("来源行有已运行状态", localText.includes("已运行"), localText.slice(0, 200));
check("来源行有未启动状态", localText.includes("未启动"), localText.slice(0, 200));
check("已运行模型显示断开按钮", localText.includes("断开"), localText.slice(0, 200));
check("未启动模型显示启动按钮", localText.includes("启动"), localText.slice(0, 200));

// 本地目录拉到后，本地字段应该变成下拉框，且只列本地模型（不混入云端）
hookState.length = 0;
hookIndex = 0;
component({});
hookState[0] = { ...baseData, config: localConfig };
hookState[1] = { ...localConfig };
hookState[8] = {
  embedding: ["cloud-embed"],
  rerank: ["cloud-rerank"],
  byProvider: {
    local: { embedding: ["Qwen/Qwen3-Embedding-0.6B"], rerank: ["Qwen/Qwen3-Reranker-0.6B"] },
  },
};
hookState[9] = {
  reachable: true,
  embed: { loaded: true, model: "Qwen/Qwen3-Embedding-0.6B" },
  rerank: { loaded: false, model: "Qwen/Qwen3-Reranker-0.6B" },
};
hookIndex = 0;
const localWithModels = component({});
const localSelects = nodesOf(localWithModels).filter(
  (n) => n.type === "select" && String(n.props?.className || "").includes("mr-model-select"),
);
check("本地模型目录到达后渲染 2 个模型下拉框", localSelects.length === 2, localSelects.length);
check(
  "本地 embedding 下拉只含本地模型",
  JSON.stringify((localSelects[0]?.props.children || []).map((o) => o.props.value)) === JSON.stringify(["Qwen/Qwen3-Embedding-0.6B"]),
  JSON.stringify((localSelects[0]?.props.children || []).map((o) => o.props.value)),
);
check(
  "本地 rerank 下拉只含本地模型",
  JSON.stringify((localSelects[1]?.props.children || []).map((o) => o.props.value)) === JSON.stringify(["Qwen/Qwen3-Reranker-0.6B"]),
  JSON.stringify((localSelects[1]?.props.children || []).map((o) => o.props.value)),
);

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
