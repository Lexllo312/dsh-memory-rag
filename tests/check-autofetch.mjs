// 首屏自动拉取模型目录的验证。
//
// 为什么单独测：其它客户端测试都把 useEffect 当 no-op（真实运行时由宿主调度），
// 于是「自动拉取」这段代码在那些测试里根本不会执行——写了没跑等于没写。
// 这里让 useEffect 立即执行，验证三条：
//   1. 挂载后真的会打 /models
//   2. 成功时标签自动出现（用户不用先点按钮）
//   3. 失败时静默：不弹红字，模型字段退回纯输入框
import { readFileSync } from "node:fs";

let failures = 0;
function check(label, condition, detail) {
  if (condition) console.log(`  OK   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : " → " + detail}`);
  }
}

const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

function makeHarness() {
  const hookState = [];
  let hookIndex = 0;
  const effects = [];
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
    useEffect(fn) {
      hookIndex++;
      effects.push(fn);
    },
    useRef(v) {
      hookIndex++;
      return { current: v };
    },
  };
  const styleNodes = [];
  const document = {
    head: {
      appendChild(el) { el.parentNode = document.head; styleNodes.push(el); },
      removeChild(el) { el.parentNode = null; const i = styleNodes.indexOf(el); if (i >= 0) styleNodes.splice(i, 1); },
    },
    getElementById(id) { return styleNodes.find((el) => el.id === id && el.parentNode) || null; },
    createElement() { return { id: "", textContent: "", parentNode: null, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } }; },
  };
  return { React, document, hookState, effects, reset() { hookIndex = 0; } };
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node.props) return textOf(node.props.children);
  return "";
}
function collect(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) collect(c, out); return out; }
  if (typeof node.props?.className === "string") out.push(node.props.className);
  if (node.props) collect(node.props.children, out);
  return out;
}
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

const baseData = {
  config: { enabled: true, baseUrl: "https://x", embedModel: "qwen3.7-text-embedding", rerankModel: "qwen3.7-text-rerank", dims: 1024, recallK: 20, injectK: 5, minScore: 0.05, apiKeyRef: "R" },
  key: { configured: true, source: "file", writable: true, ref: "K" },
  store: { chunks: 71, sections: 9, model: "m", dims: 1024, updatedAt: Date.now(), stale: false, path: "p", bytes: 1 },
};

async function run(scenario, modelsResponse) {
  const h = makeHarness();
  const requested = [];
  globalThis.fetch = async (url) => {
    const action = String(url).replace("/memory-rag/api/", "");
    requested.push(action);
    if (action === "status") {
      return { status: 200, json: async () => ({ ok: true, value: baseData }) };
    }
    if (action === "models") return modelsResponse();
    throw new Error("unexpected " + action);
  };

  let loaded = null;
  globalThis.window = { __ModuleLoader__: { load: (e) => { loaded = e; } } };
  new Function("window", "document", "console", source)(globalThis.window, h.document, console);
  const mod = loaded.factory((n) => {
    if (n === "react") return h.React;
    throw new Error("unexpected require: " + n);
  });
  const reg = [];
  await mod.apply({
    get: (n) => (n === "slots" ? { inject: (_x, cb) => cb(), register: (d, c) => reg.push({ d, c }) } : undefined),
    effect: (fn) => fn(),
  });
  const component = reg[0].c;

  // 首帧：建立 hook 槽位并收集 effect
  h.reset();
  component({});
  // 真实 React 在挂载后跑 effect；这里按顺序执行
  h.effects.forEach((fn) => fn());
  // 等异步 effect 完成
  await new Promise((r) => setTimeout(r, 30));
  // 用 effect 写回的状态重新渲染
  h.reset();
  const tree = component({});
  return { requested, tree, hookState: h.hookState };
}

console.log("=== 1. 挂载后自动请求 status + models ===");
{
  const { requested } = await run("ok", () => ({
    status: 200,
    json: async () => ({ ok: true, value: { embedding: ["qwen3.7-text-embedding", "qwen3.7-text-embedding-flash"], rerank: ["qwen3.7-text-rerank"], total: 182 } }),
  }));
  console.log("  请求序列:", JSON.stringify(requested));
  check("打了 status", requested.includes("status"));
  check("自动打了 models（无需点按钮）", requested.includes("models"), JSON.stringify(requested));
}

console.log("\n=== 2. 成功时下拉框自动出现 ===");
{
  const { tree } = await run("ok", () => ({
    status: 200,
    json: async () => ({ ok: true, value: { embedding: ["qwen3.7-text-embedding", "qwen3.7-text-embedding-flash"], rerank: ["qwen3.7-text-rerank"], total: 182 } }),
  }));
  const txt = textOf(tree);
  const selects = nodesOf(tree).filter((n) => n.type === "select");
  console.log("  下拉框数:", selects.length);
  check("下拉框自动渲染出来", selects.length === 2, "got " + selects.length);
  check("embedding 下拉有 2 个选项", (selects[0]?.props.children || []).length === 2);
  check(
    "选项含 flash 模型",
    (selects[0]?.props.children || []).some((o) => o.props.value === "qwen3.7-text-embedding-flash"),
  );
  check("当前值已选中", selects[0]?.props.value === "qwen3.7-text-embedding");
  check("提示切换成下拉版", txt.includes("点下拉框选择可用模型"));
}

console.log("\n=== 3. 失败时静默（不弹红字，退回纯输入框）===");
{
  const { tree, requested } = await run("fail", () => ({
    status: 500,
    json: async () => ({ ok: false, error: { code: "internal", message: "boom" } }),
  }));
  const cls = collect(tree);
  const txt = textOf(tree);
  console.log("  请求序列:", JSON.stringify(requested));
  check("仍然尝试了 models", requested.includes("models"));
  check("没有下拉框", !cls.some((c) => c.includes("mr-select")));
  check("没有红字报错", !txt.includes("boom") && !cls.some((c) => c.includes("mr-toast err")), txt.slice(0, 160));
  check("模型输入框仍在", cls.filter((c) => c.includes("mr-input")).length >= 2);
  check("提示文案退回不带下拉版", txt.includes("换模型或维度会让已有向量失效") && !txt.includes("点下拉框选择可用模型"));
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exitCode = failures === 0 ? 0 : 1;
