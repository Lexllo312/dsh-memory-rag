// 布局与配色断言：状态条位置、颜色、无关闭按钮、样式表可热更新。
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

// ---- 极简 React shim ----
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
    return [hookState[at], (next) => { hookState[at] = typeof next === "function" ? next(hookState[at]) : next; }];
  },
  useEffect() { hookIndex++; },
  useRef(initial) { hookIndex++; return { current: initial }; },
};

function collect(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) collect(c, out); return out; }
  const cls = node.props && node.props.className;
  if (typeof cls === "string") out.push(cls);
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

// ---- 假 document：记录注入的样式表，验证热更新行为 ----
const styleNodes = [];
function makeStyleEl() {
  return {
    id: "",
    attrs: {},
    textContent: "",
    parentNode: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
  };
}
globalThis.document = {
  head: {
    appendChild(el) { el.parentNode = globalThis.document.head; styleNodes.push(el); },
  },
  getElementById(id) { return styleNodes.find((el) => el.id === id && el.parentNode) || null; },
  createElement() { return makeStyleEl(); },
};

// removeChild 需要挂在 head 上
globalThis.document.head.removeChild = (el) => {
  el.parentNode = null;
  const at = styleNodes.indexOf(el);
  if (at >= 0) styleNodes.splice(at, 1);
};

let loaded = null;
globalThis.window = { __ModuleLoader__: { load: (e) => { loaded = e; } } };
new Function("window", "document", "console", source)(globalThis.window, globalThis.document, console);

const mod = loaded.factory((name) => {
  if (name === "react") return React;
  throw new Error("unexpected require: " + name);
});

const registered = [];
const slots = {
  inject(name, cb) { if (name === "settings.section") cb(); },
  register(def, component) { registered.push({ def, component }); return () => {}; },
};
await mod.apply({ get: (n) => (n === "slots" ? slots : undefined), effect: (fn) => fn() });
const component = registered[0].component;

function renderWith(kind, text) {
  hookState.length = 0;
  hookIndex = 0;
  component({});
  hookState[0] = {
    config: { enabled: true, baseUrl: "https://x", embedModel: "m", rerankModel: "r", dims: 1024, recallK: 20, injectK: 5, minScore: 0.05, apiKeyRef: "REF" },
    key: { configured: true, source: "file", writable: true, ref: "K" },
    store: { chunks: 71, sections: 9, model: "m", dims: 1024, updatedAt: Date.now(), path: "p", bytes: 1 },
  };
  hookState[1] = { ...hookState[0].config };
  hookState[4] = { kind, text };
  hookIndex = 0;
  return component({});
}

console.log("=== 1. 状态条在卡片之前（sticky 才能贴顶）===");
const tree = renderWith("ok", "连接正常：embedding 411 ms（1024 维）· rerank 206 ms（2 条）");
const classes = collect(tree);
const toastAt = classes.findIndex((c) => c.includes("mr-toast"));
const cardAt = classes.findIndex((c) => c.includes("mr-card"));
console.log(`  状态条 ${toastAt} · 首卡片 ${cardAt} → ${toastAt >= 0 && toastAt < cardAt ? "OK" : "FAIL"}`);

console.log("\n=== 2. 无关闭按钮 ===");
const hasClose = classes.some((c) => c.includes("mr-toast-close"));
const textHasX = textOf(tree).includes("×");
console.log(`  mr-toast-close 存在: ${hasClose} · 文本含 ×: ${textHasX} → ${!hasClose && !textHasX ? "OK" : "FAIL"}`);

console.log("\n=== 3. 状态条 class 正确 ===");
const toastClass = classes.find((c) => c.includes("mr-toast"));
console.log(`  ${toastClass}`);
console.log(`  成功 → ${toastClass.includes("ok") ? "OK ok" : "FAIL"}`);
const errTree = renderWith("err", "连接失败：401 invalid_api_key");
const errClass = collect(errTree).find((c) => c.includes("mr-toast"));
console.log(`  失败 → ${errClass && errClass.includes("err") ? "OK err" : "FAIL"} (${errClass})`);

console.log("\n=== 4. 配色写死在样式表里（不依赖宿主 token）===");
const css = styleNodes.map((el) => el.textContent).join("\n");
const okRule = /\.mr-toast\.ok\{[^}]*\}/.exec(css);
const errRule = /\.mr-toast\.err\{[^}]*\}/.exec(css);
console.log(`  ok 规则: ${okRule ? okRule[0].slice(0, 90) : "MISS"}`);
console.log(`  err 规则: ${errRule ? errRule[0].slice(0, 90) : "MISS"}`);
const okHasGreen = okRule && /background:#e8f8f1|#12a37a/.test(okRule[0]);
const errHasRed = errRule && /background:#fdeeee|#d64545/.test(errRule[0]);
console.log(`  绿色底色+左边框: ${okHasGreen ? "OK" : "FAIL"} · 红色底色+左边框: ${errHasRed ? "OK" : "FAIL"}`);

console.log("\n=== 5. 样式表可热更新（不再因 id 已存在就跳过）===");
console.log(`  已注入样式表数量: ${styleNodes.length}`);
const rev = styleNodes[0] && styleNodes[0].getAttribute("data-rev");
console.log(`  data-rev = ${rev} → ${rev ? "OK 带版本标记，改版本会重建" : "FAIL"}`);
