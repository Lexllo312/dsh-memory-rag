// Base URL 规整的回归测试。
//
// 背景：用户在页面填 `https://dashscope.aliyuncs.com/`（带尾斜杠）或
// `.../compatible-mode/v1`（带完整路径）都很自然，但直接拼路径会得到
// `//compatible-mode/...` 或重复段 —— 实测 DashScope 对这两种一律返回 404，
// 页面只显示「连接失败」，看不出是地址拼错。
import { normalizeBaseUrl } from "../index.js";

let failures = 0;
function check(label, condition, detail) {
  if (condition) console.log(`  OK   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : " → " + detail}`);
  }
}

const canonical = "https://dashscope.aliyuncs.com";
const cases = [
  // [输入, 期望, 说明]
  [canonical, canonical, "标准写法原样保留"],
  ["https://dashscope.aliyuncs.com/", canonical, "剥掉尾斜杠"],
  ["https://dashscope.aliyuncs.com///", canonical, "多个尾斜杠"],
  ["  https://dashscope.aliyuncs.com  ", canonical, "前后空格"],
  ["https://dashscope.aliyuncs.com/compatible-mode/v1", canonical, "剥掉兼容面后缀"],
  ["https://dashscope.aliyuncs.com/compatible-mode/v1/", canonical, "剥掉后缀+尾斜杠"],
  ["https://dashscope.aliyuncs.com/api/v1", canonical, "剥掉原生面后缀"],
  ["https://dashscope.aliyuncs.com/api/v1/", canonical, "原生面+尾斜杠"],
  // 自定义业务空间 / 代理网关：前缀必须保留，不能一刀切
  ["https://ws-abc.cn-beijing.maas.aliyuncs.com", "https://ws-abc.cn-beijing.maas.aliyuncs.com", "自定义主机保留"],
  ["https://gw.example.com/dashscope", "https://gw.example.com/dashscope", "自定义前缀保留"],
  ["http://127.0.0.1:8080", "http://127.0.0.1:8080", "本地代理保留"],
  ["http://127.0.0.1:8080/", "http://127.0.0.1:8080", "本地代理+尾斜杠"],
  ["", "", "空串返回空串"],
  ["   ", "", "纯空白返回空串"],
];

console.log("=== 规整结果 ===");
for (const [input, expect, note] of cases) {
  const got = normalizeBaseUrl(input);
  check(`${note}：${JSON.stringify(input)}`, got === expect, `got ${JSON.stringify(got)}`);
}

console.log("\n=== 拼接后的最终 URL 必须正确 ===");
const endpoints = [
  "/compatible-mode/v1/models",
  "/compatible-mode/v1/embeddings",
  "/api/v1/services/rerank/text-rerank/text-rerank",
];
for (const raw of [canonical, canonical + "/", canonical + "/compatible-mode/v1", canonical + "/api/v1/"]) {
  for (const path of endpoints) {
    const url = normalizeBaseUrl(raw) + path;
    // 不允许出现双斜杠（scheme 后面的 // 除外）或重复段
    const afterScheme = url.replace(/^https?:\/\//, "");
    const bad = afterScheme.includes("//") || /compatible-mode\/v1\/compatible-mode/.test(url) || /api\/v1\/api\/v1/.test(url);
    check(`${JSON.stringify(raw)} + ${path}`, !bad, url);
  }
}

console.log("\n=== 幂等性：规整两次结果不变 ===");
for (const raw of [canonical + "/", canonical + "/compatible-mode/v1"]) {
  const once = normalizeBaseUrl(raw);
  const twice = normalizeBaseUrl(once);
  check(`${JSON.stringify(raw)} 幂等`, once === twice, `${once} vs ${twice}`);
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exitCode = failures === 0 ? 0 : 1;
