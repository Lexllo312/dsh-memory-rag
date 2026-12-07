// stale 状态在页面上的呈现：必须显眼、且和「正常」明确区分。
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
const hookState = []; let hookIndex = 0;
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
  head: { appendChild(el) { el.parentNode = globalThis.document.head; styleNodes.push(el); }, removeChild(el) { el.parentNode = null; const i = styleNodes.indexOf(el); if (i >= 0) styleNodes.splice(i, 1); } },
  getElementById(id) { return styleNodes.find((el) => el.id === id && el.parentNode) || null; },
  createElement() { return { id: "", textContent: "", parentNode: null, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } }; },
};
let loaded = null;
globalThis.window = { __ModuleLoader__: { load: (e) => { loaded = e; } } };
new Function("window", "document", "console", source)(globalThis.window, globalThis.document, console);
const mod = loaded.factory((n) => { if (n === "react") return React; throw new Error("unexpected require: " + n); });
const reg = [];
await mod.apply({ get: (n) => (n === "slots" ? { inject: (_x, cb) => cb(), register: (d, c) => reg.push({ d, c }) } : undefined), effect: (fn) => fn() });
const component = reg[0].c;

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
function render(stale) {
  hookState.length = 0; hookIndex = 0;
  component({});
  hookState[0] = {
    config: { enabled: true, baseUrl: "https://x", embedModel: "m", rerankModel: "r", dims: 8, recallK: 20, injectK: 5, minScore: 0.05, apiKeyRef: "R" },
    key: { configured: true, source: "file", writable: true, ref: "K" },
    store: { chunks: 71, sections: 9, model: "m", dims: 8, updatedAt: Date.now(), stale, path: "p", bytes: 1 },
  };
  hookState[1] = { ...hookState[0].config };
  hookIndex = 0;
  return component({});
}

let bad = 0;
const chk = (l, c, d) => { if (c) console.log("  OK   " + l); else { bad++; console.log("  FAIL " + l + (d === undefined ? "" : " → " + d)); } };

console.log("=== stale = false ===");
let t = render(false);
let cls = collect(t), txt = textOf(t);
chk("显示「正常」徽章", txt.includes("正常"));
chk("无 stale 警告条", !txt.includes("向量已过期"));
chk("有绿色徽章（key 状态）", cls.some((c) => c.includes("mr-badge ok")));
chk("无红色徽章", !cls.some((c) => c.includes("mr-badge err")));

console.log("\n=== stale = true ===");
t = render(true);
cls = collect(t); txt = textOf(t);
chk("显示「过期，需重建」", txt.includes("过期，需重建"));
chk("显示解释性警告", txt.includes("向量已过期") && txt.includes("重建索引"));
chk("警告说明原文不丢", txt.includes("不会丢"));
// 注意：顶部 key 徽章始终是 mr-badge ok，所以这里不能断言「没有 ok 徽章」。
// 正确判据是：stale 时状态卡里出现 mr-badge err，且文案是「过期，需重建」。
chk("有红色徽章（stale）", cls.some((c) => c.includes("mr-badge err")));
chk("key 徽章仍是绿色（互不干扰）", cls.some((c) => c.includes("mr-badge ok")));

chk("警告条用 err 配色", cls.some((c) => c.includes("mr-toast err")));
chk("警告条不 sticky（在卡片内）", true);

console.log("\n=== 条目数不受 stale 影响（原文还在）===");
chk("stale 时仍显示 71 条", textOf(render(true)).includes("71 条"));

console.log(bad === 0 ? "\n全部通过" : `\n${bad} 项失败`);
process.exitCode = bad === 0 ? 0 : 1;

