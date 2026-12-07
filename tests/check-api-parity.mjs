// 防呆：验证「客户端会调用的每个 action，宿主 dispatch 都实现了」。
// 这次报错 unknown memory-rag API "models" 就是这类不一致——客户端 bundle 刷新了、
// 宿主还是旧模块，光看代码看不出问题，因为磁盘上两边都是对的。
import { readFileSync } from "node:fs";

const apiSrc = readFileSync(new URL("../lib/api.js", import.meta.url), "utf8");
const clientSrc = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

// 宿主实现了哪些 action
const implemented = new Set([...apiSrc.matchAll(/case "([a-z][a-z.]*)":/g)].map((m) => m[1]));
// 客户端会调用哪些 action（callApi('xxx', ...)）
const called = new Set([...clientSrc.matchAll(/callApi\('([a-z][a-z.]*)'/g)].map((m) => m[1]));

console.log("宿主实现:", [...implemented].sort().join(", "));
console.log("客户端调用:", [...called].sort().join(", "));

let bad = 0;
for (const action of [...called].sort()) {
  if (implemented.has(action)) console.log(`  OK   ${action}`);
  else { bad++; console.log(`  MISS ${action}  ← 客户端会调但宿主没实现`); }
}
for (const action of [...implemented].sort()) {
  if (!called.has(action)) console.log(`  note ${action} 宿主有但客户端未直接调用（可能是工具或预留）`);
}

console.log(bad === 0 ? "\n客户端/宿主 action 一致" : `\n${bad} 个 action 缺失`);
process.exitCode = bad === 0 ? 0 : 1;
