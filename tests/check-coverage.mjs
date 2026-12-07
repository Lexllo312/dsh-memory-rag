// 核对切块是否丢了内容：把 MEMORY.md 里所有非空、非标题、非条目开头的行列出来，
// 确认它们要么被并进条目，要么确实是可以忽略的分隔/空行。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
const mdPath = process.argv[2] || process.env.MEMORY_RAG_LEGACY_PATH || join(homedir(), ".deepseek-harness", "MEMORY.md");
const storePath = process.argv[3] || process.env.MEMORY_RAG_STORE_PATH || join(dshHome, "memory-rag", "store.json");

if (!existsSync(mdPath) || !existsSync(storePath)) {
  console.log(`SKIP：未找到对比文件（legacy=${mdPath}, store=${storePath}），可通过参数或环境变量指定。`);
  process.exit(0);
}

const md = readFileSync(mdPath, "utf8");
const chunks = JSON.parse(readFileSync(storePath, "utf8")).chunks;

const lines = md.split("\n");
const orphans = [];
for (const line of lines) {
  const t = line.trim();
  if (t === "") continue;
  if (/^#{1,3}\s/.test(t)) continue;
  if (/^-\s/.test(t)) continue;
  orphans.push(line);
}
console.log(`非条目非标题的非空行：${orphans.length} 条`);
for (const line of orphans.slice(0, 20)) console.log(`  ${JSON.stringify(line.slice(0, 100))}`);

// 覆盖率：把 chunk 文本归一化后，检查原文里每个条目是否都能在 chunk 里找到
const norm = (s) => s.replace(/\s+/g, "").toLowerCase();
const joined = norm(chunks.map((c) => c.text).join(""));
let missing = 0;
for (const line of lines) {
  const t = line.trim();
  if (!/^-\s/.test(t)) continue;
  const body = norm(t.replace(/^-\s+/, ""));
  if (!joined.includes(body)) {
    missing++;
    console.log(`缺失条目: ${t.slice(0, 80)}`);
  }
}
console.log(`\n条目总数 ${lines.filter((l) => /^\s*-\s/.test(l)).length}，未覆盖 ${missing}`);
