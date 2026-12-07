// 凭据描述与回退解析回归：未配置 key、环境变量回退、YAML 引号与正则转义。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeApiKey, resolveApiKey } from "../lib/credentials.js";

let failures = 0;
function check(label, condition, detail) {
  if (condition) console.log(`  OK   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : " → " + detail}`);
  }
}

console.log("=== 1. 未配置：configured=false，writable 保留，且没有 error ===");
const missing = await describeApiKey({
  credentials: { describe: async () => ({ configured: false, writable: true }) },
  apiKeyRef: "MISSING_KEY",
  apiKeyEnv: "MISSING_ENV",
});
check("configured=false", missing.configured === false, JSON.stringify(missing));
check("writable=true", missing.writable === true, JSON.stringify(missing));
check("primaryConfigured=false", missing.primaryConfigured === false, JSON.stringify(missing));
check("没有 error 字段", missing.error === undefined, JSON.stringify(missing));

console.log("\n=== 2. 已配置：返回 configured/source/ref/primaryConfigured ===");
const configured = await describeApiKey({
  credentials: { describe: async () => ({ configured: true, source: "file", writable: true }) },
  apiKeyRef: "PRIMARY_KEY",
  apiKeyEnv: "FALLBACK_ENV",
});
check("configured=true", configured.configured === true, JSON.stringify(configured));
check("ref 是主引用", configured.ref === "PRIMARY_KEY", JSON.stringify(configured));
check("primaryConfigured=true", configured.primaryConfigured === true, JSON.stringify(configured));
check("source 保留", configured.source === "file", JSON.stringify(configured));

console.log("\n=== 3. describe 抛错：返回 error，不崩 ===");
const failed = await describeApiKey({
  credentials: {
    describe: async () => {
      throw new Error("boom");
    },
  },
  apiKeyRef: "PRIMARY_KEY",
  apiKeyEnv: "FALLBACK_ENV",
});
check("configured=false", failed.configured === false, JSON.stringify(failed));
check("writable=false", failed.writable === false, JSON.stringify(failed));
check("error 带原因", failed.error === "boom", JSON.stringify(failed));

console.log("\n=== 4. 环境变量回退与 YAML 引号/注释/正则特殊字符 ===");
const prevDshHome = process.env.DSH_HOME;
const prevEnvKey = process.env.TEST_FALLBACK_ENV_KEY;
const tempHome = mkdtempSync(join(tmpdir(), "mr-cred-"));
try {
  process.env.DSH_HOME = tempHome;
  writeFileSync(
    join(tempHome, ".credentials.yaml"),
    [
      "refs: # comment",
      '  QUOTED_KEY: "sk-double-quoted"',
      "    SINGLE_KEY: 'sk-single-quoted'",
      "  COMMENT_KEY: sk-plain-value # inline comment",
      "  KEY_WITH_DOT: sk-literal-dot",
      "  KEYXWITHXDOT: sk-should-not-match",
      "",
    ].join("\r\n"),
    "utf8",
  );
  const q = await resolveApiKey({ apiKeyRef: "QUOTED_KEY", apiKeyEnv: "NOPE" });
  check("双引号 YAML key 剥掉引号", q.value === "sk-double-quoted", JSON.stringify(q));
  const s = await resolveApiKey({ apiKeyRef: "SINGLE_KEY", apiKeyEnv: "NOPE" });
  check("4空格缩进+单引号 YAML key 正确解析", s.value === "sk-single-quoted", JSON.stringify(s));
  const c = await resolveApiKey({ apiKeyRef: "COMMENT_KEY", apiKeyEnv: "NOPE" });
  check("行尾注释不混入 key", c.value === "sk-plain-value", JSON.stringify(c));
  const rx = await resolveApiKey({ apiKeyRef: "KEY.WITH.DOT", apiKeyEnv: "NOPE" });
  check("正则元字符已转义，不误匹配 KEYXWITHXDOT", rx.value === "", JSON.stringify(rx));

  process.env.TEST_FALLBACK_ENV_KEY = "  sk-from-env  ";
  const envDesc = await describeApiKey({
    credentials: { describe: async () => ({ configured: false, writable: true }) },
    apiKeyRef: "MISSING_PRIMARY",
    apiKeyEnv: "TEST_FALLBACK_ENV_KEY",
  });
  check("describeApiKey 能识别兜底环境变量", envDesc.configured === true && envDesc.source === "env", JSON.stringify(envDesc));
  check("兜底环境变量 primaryConfigured=false", envDesc.primaryConfigured === false, JSON.stringify(envDesc));
} finally {
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;
  if (prevEnvKey === undefined) delete process.env.TEST_FALLBACK_ENV_KEY;
  else process.env.TEST_FALLBACK_ENV_KEY = prevEnvKey;
  rmSync(tempHome, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? "全部通过" : failures + " 项失败"}`);
process.exitCode = failures === 0 ? 0 : 1;
