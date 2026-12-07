// 用真实抓下来的模型目录（fixtures/dashscope-models-2026-11-07.txt，182 个 id）
// 验证 classifyModels 只挑出向量类。
//
// 为什么用固化 fixture 而不是每次打网络：接口返回会随账号开通的模型变化，
// 断言「必须恰好 3 个」会随目录增长而误报。这里断言的是分类规则本身：
// 真实目录里所有名字含 embed/rerank 的条目被全部捞到，其余一条不漏地排除。
import { readFileSync } from "node:fs";
import { classifyModels } from "../index.js";

const ids = readFileSync(new URL("../fixtures/dashscope-models-2026-11-07.txt", import.meta.url), "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "");
console.log("fixture 条数:", ids.length);

const rows = ids.map((id) => ({ id, object: "model", created: 0, owned_by: "system" }));
const got = classifyModels(rows);
console.log("embedding:", JSON.stringify(got.embedding));
console.log("rerank:   ", JSON.stringify(got.rerank));

let bad = 0;
function check(label, condition, detail) {
  if (condition) {
    console.log(`  OK   ${label}`);
  } else {
    bad++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : " → " + detail}`);
  }
}

// 期望集合由 fixture 独立算出（不引用实现里的分类逻辑，避免同源自证）
const expectEmb = ids.filter((id) => /embed/i.test(id) && !/rerank/i.test(id)).sort();
const expectRe = ids.filter((id) => /rerank/i.test(id)).sort();
console.log("期望 embedding:", JSON.stringify(expectEmb));
console.log("期望 rerank:   ", JSON.stringify(expectRe));

check("embedding 集合与期望一致", JSON.stringify(got.embedding) === JSON.stringify(expectEmb));
check("rerank 集合与期望一致", JSON.stringify(got.rerank) === JSON.stringify(expectRe));
check("两个集合互不重叠", got.embedding.every((id) => !got.rerank.includes(id)));
check(
  "结果全部来自原始目录",
  got.embedding.concat(got.rerank).every((id) => ids.includes(id)),
);
check(
  "没有混入 chat/image/tts/asr/omni/vl 模型",
  got.embedding.concat(got.rerank).every((id) => !/image|tts|asr|omni|-vl|qwen3\.7-max|glm-|kimi/i.test(id)),
);
// 回归保护：这三个是当前实际在用的模型，必须在结果里
for (const id of ["qwen3.7-text-embedding", "qwen3.7-text-embedding-flash", "qwen3.7-text-rerank"]) {
  check(`回归：${id} 仍在结果中`, got.embedding.concat(got.rerank).includes(id));
}

console.log(bad === 0 ? "\n真实目录验证通过" : `\n${bad} 项失败`);
process.exit(bad === 0 ? 0 : 1);
