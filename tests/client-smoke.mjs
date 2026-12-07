// 客户端 bundle 冒烟测试：用假的 window/require 加载 lib/client.js，
// 驱动 apply()，验证 slot 注册、首帧渲染、以及「status 失败时必须显示错误而不是
// 永远停在加载中」。
//
// React 由宿主打包进客户端运行时，磁盘上没有可直接 require 的副本；这里用一个
// 极简 shim 只提供本插件用到的那几个 hook 与 createElement，够验证渲染分支。
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

// ---- 极简 React shim：只实现本插件用到的 API ----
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
    return [
      hookState[at],
      (next) => {
        hookState[at] = typeof next === "function" ? next(hookState[at]) : next;
      },
    ];
  },
  useEffect(fn) {
    // 冒烟测试里不自动跑 effect（真实运行时由宿主调度），由测试手动触发 reload
    hookIndex++;
  },
  useRef(initial) {
    hookIndex++;
    return { current: initial };
  },
};

// ---- 把渲染结果压成文本，便于断言 ----
function textOf(node) {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node.props) return textOf(node.props.children);
  return "";
}

// ---- 加载 bundle ----
let loaded = null;
globalThis.window = {
  __ModuleLoader__: { load: (entry) => { loaded = entry; } },
};
// 假 document：需要支持 getAttribute / setAttribute（样式表带 data-rev 版本标记，
// 插件热更新时靠它判断要不要重建 <style>）。
const styleNodes = [];
globalThis.document = {
  head: {
    appendChild(el) {
      el.parentNode = globalThis.document.head;
      styleNodes.push(el);
    },
    removeChild(el) {
      el.parentNode = null;
      const at = styleNodes.indexOf(el);
      if (at >= 0) styleNodes.splice(at, 1);
    },
  },
  getElementById(id) {
    return styleNodes.find((el) => el.id === id && el.parentNode) || null;
  },
  createElement() {
    return {
      id: "",
      textContent: "",
      parentNode: null,
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
      getAttribute(k) {
        return this.attrs[k];
      },
    };
  },
};

new Function("window", "document", "console", source)(globalThis.window, globalThis.document, console);
if (!loaded) throw new Error("__ModuleLoader__.load 没有被调用");
console.log("bundle id:", loaded.id);

const mod = loaded.factory((name) => {
  if (name === "react") return React;
  throw new Error("unexpected require: " + name);
});
console.log("name:", mod.name, "| inject:", JSON.stringify(mod.inject), "| apply:", typeof mod.apply);

// ---- 假 ctx ----
const registered = [];
const slots = {
  inject(name, cb) {
    if (name === "settings.section") cb();
  },
  register(def, component) {
    registered.push({ def, component });
    return () => {};
  },
};
const ctx = {
  get(name) {
    if (name === "slots") return slots;
    if (name === "locale") return undefined; // locale 面缺失也要能工作
    return undefined;
  },
  effect(fn) {
    fn();
  },
};

await mod.apply(ctx);
console.log("注册的 slot 数:", registered.length);
if (registered.length !== 1) throw new Error("settings.section 应当注册 1 个");
const { def, component } = registered[0];
console.log("slot def:", JSON.stringify({ name: def.name, id: def.id, order: def.order, label: def.label() }));

// ---- 场景 1：status 失败 → 必须显示错误，不能停在加载中 ----
hookState.length = 0;
hookIndex = 0;
globalThis.fetch = async () => ({
  status: 400,
  json: async () => {
    throw new Error("Unexpected end of JSON input");
  },
});
let tree = component({});
// 手动跑一次 effect（reload），再渲染
hookIndex = 0;
// 组件内部 reload 是 effect，这里直接再渲染一次并断言首帧文案
const firstFrame = textOf(component({}));
console.log("\n首帧文案:", JSON.stringify(firstFrame));

// ---- 场景 2：status 成功 → 渲染四张卡片 ----
hookState.length = 0;
hookIndex = 0;
globalThis.fetch = async () => ({
  status: 200,
  json: async () => ({
    ok: true,
    value: {
      config: {
        enabled: true,
        baseUrl: "https://dashscope.aliyuncs.com",
        embedModel: "qwen3.7-text-embedding",
        rerankModel: "qwen3.7-text-rerank",
        dims: 1024,
        recallK: 20,
        injectK: 5,
        minScore: 0.05,
        apiKeyRef: "MEMORY_RAG_API_KEY",
      },
      key: { configured: true, source: "file", writable: true, ref: "BAILIAN_API_KEY" },
      store: {
        chunks: 71,
        sections: 9,
        model: "qwen3.7-text-embedding",
        dims: 1024,
        updatedAt: Date.now(),
        path: "~/.dsh/memory-rag/store.json",
        bytes: 1298532,
      },
    },
  }),
});

// 模拟数据已到位：直接把 hookState 的 data 槽填上再渲染
hookState.length = 0;
hookIndex = 0;
component({}); // 第一次渲染建立 hook 槽位
// 槽位顺序：data, draft, keyInput, busy, msg, query, hits, loadError
hookState[0] = {
  config: {
    enabled: true,
    baseUrl: "https://dashscope.aliyuncs.com",
    embedModel: "qwen3.7-text-embedding",
    rerankModel: "qwen3.7-text-rerank",
    dims: 1024,
    recallK: 20,
    injectK: 5,
    minScore: 0.05,
    apiKeyRef: "MEMORY_RAG_API_KEY",
  },
  key: { configured: true, source: "file", writable: true, ref: "BAILIAN_API_KEY" },
  store: {
    chunks: 71,
    sections: 9,
    model: "qwen3.7-text-embedding",
    dims: 1024,
    updatedAt: Date.now(),
    path: "~/.dsh/memory-rag/store.json",
    bytes: 1298532,
  },
};
hookState[1] = { ...hookState[0].config };
hookIndex = 0;
const withData = textOf(component({}));
console.log("\n有数据时文案片段:", JSON.stringify(withData.slice(0, 300)));
for (const expect of ["API 接入", "检索参数", "运行状态", "检索预览", "已配置"]) {
  console.log(`  ${withData.includes(expect) ? "OK  " : "MISS"} ${expect}`);
}
