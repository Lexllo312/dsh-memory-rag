// 凭据解析与写入。两条来源，按优先级：
//   1. apiKeyRef（设置页可改，值存在宿主凭据库 ~/.dsh/.credentials.yaml 的 refs 段）
//   2. apiKeyEnv（兜底，指向环境变量或同一凭据库里的既有条目，例如 BAILIAN_API_KEY）
//
// 为什么优先用宿主 ctx.credentials 而不是自己读写 .credentials.yaml：
//   - 宿主 provider 做的是「注释保留 + 原子写 + 跨进程排他」，自己写会打架；
//   - describe() 给出 configured / source / writable，正好是设置页需要的三个事实，
//     而且这个视图结构里没有放 value 的槽位 —— 想回显 key 也回显不出来。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { loadHostPackage } from "./host.js";

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseYamlScalar(raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed === "") return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim();
  }
  // 未加引号的标量：剥掉行尾注释（空白后的 #）
  return trimmed.replace(/\s+#.*$/, "").trim();
}

/** 直接读 .credentials.yaml 的 refs 段：仅在宿主 credentials 服务不可用时兜底。 */
function readRefFromFile(refName) {
  if (typeof refName !== "string" || refName.trim() === "") return "";
  const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
  try {
    const raw = readFileSync(join(dshHome, ".credentials.yaml"), "utf8");
    // 只认 refs 段下的 key，避免误命中 records 里的同名字段
    const refsBlock = /^refs:[ \t]*(?:#[^\r\n]*)?\r?$([\s\S]*?)(?=^\S|$(?![\s\S]))/m.exec(raw);
    if (!refsBlock) return "";
    const line = new RegExp(`^[ \\t]+${escapeRegExp(refName)}:[ \\t]*([^\\r\\n]+)`, "m").exec(refsBlock[1]);
    return line ? parseYamlScalar(line[1]) : "";
  } catch {
    return "";
  }
}

function readEnvValue(name) {
  if (typeof name !== "string" || name.trim() === "") return "";
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 解析当前生效的 API key。
 * @param {{ credentials?: object, apiKeyRef: string, apiKeyEnv: string }} deps
 * @returns {Promise<{ value: string, source: string }>} 空 value 表示未配置
 */
export async function resolveApiKey({ credentials, apiKeyRef, apiKeyEnv }) {
  // 1) 设置页配置的引用，经宿主凭据服务解析；服务不可用时回退读文件的 apiKeyRef
  if (credentials !== undefined && typeof credentials.resolve === "function") {
    try {
      const brand = credentialsRef(credentials, apiKeyRef);
      if (brand !== undefined) {
        const resolved = await credentials.resolve(brand);
        if (resolved?.value) return { value: resolved.value, source: `credentials:${apiKeyRef}` };
      }
    } catch {
      // 落到下一层
    }
  } else {
    const fromPrimaryFile = readRefFromFile(apiKeyRef);
    if (fromPrimaryFile !== "") return { value: fromPrimaryFile, source: `file:${apiKeyRef}` };
  }
  // 2) 兜底引用名（环境变量优先，其次凭据库）
  const fromEnv = readEnvValue(apiKeyEnv);
  if (fromEnv !== "") {
    return { value: fromEnv, source: `env:${apiKeyEnv}` };
  }
  if (credentials !== undefined && typeof credentials.resolve === "function") {
    try {
      const brand = credentialsRef(credentials, apiKeyEnv);
      if (brand !== undefined) {
        const resolved = await credentials.resolve(brand);
        if (resolved?.value) return { value: resolved.value, source: `credentials:${apiKeyEnv}` };
      }
    } catch {
      // 落到下一层
    }
  }
  const fromFile = readRefFromFile(apiKeyEnv);
  if (fromFile !== "") return { value: fromFile, source: `file:${apiKeyEnv}` };
  return { value: "", source: "none" };
}

/** 用宿主导出的 credentialRef 给裸字符串打品牌；不可用时按 POSIX 标识符校验。 */
function credentialsRef(credentials, name) {
  if (typeof name !== "string" || name === "") return undefined;
  const brand =
    credentials?.credentialRef ??
    credentials?.constructor?.credentialRef ??
    loadHostPackage("@deepseek-ai/dsh-credentials")?.credentialRef;
  if (typeof brand === "function") {
    try {
      return brand(name);
    } catch {
      return undefined;
    }
  }
  return REF_PATTERN.test(name) ? name : undefined;
}

/**
 * 描述某个引用的配置状态（绝不返回值，透传宿主提供的 masked 脱敏预览）。
 * @returns {Promise<{ configured: boolean, source?: string, writable: boolean, masked?: string, error?: string }>}
 */
export async function describeApiKey({ credentials, apiKeyRef, apiKeyEnv }) {
  if (credentials !== undefined && typeof credentials.describe === "function") {
    try {
      let writable = true;
      const brand = credentialsRef(credentials, apiKeyRef);
      if (brand !== undefined) {
        const info = await credentials.describe(brand);
        writable = info?.writable ?? writable;
        if (info?.configured) return { ...info, ref: apiKeyRef, primaryConfigured: true };
      }
      // 环境变量与 resolveApiKey 保持一致，避免实际能用但页面显示未配置。
      if (readEnvValue(apiKeyEnv) !== "") {
        return { configured: true, source: "env", writable, ref: apiKeyEnv, primaryConfigured: false };
      }
      const fallback = credentialsRef(credentials, apiKeyEnv);
      if (fallback !== undefined) {
        const info = await credentials.describe(fallback);
        writable = info?.writable ?? writable;
        if (info?.configured) return { ...info, ref: apiKeyEnv, primaryConfigured: false };
      }
      return { configured: false, writable, ref: apiKeyRef, primaryConfigured: false };
    } catch (error) {
      return { configured: false, writable: false, ref: apiKeyRef, error: String(error?.message ?? error) };
    }
  }
  // 无凭据服务：按主引用文件 → 环境变量 → 兜底文件顺序判断
  if (readRefFromFile(apiKeyRef) !== "") {
    return { configured: true, source: "file", writable: false, ref: apiKeyRef, primaryConfigured: true };
  }
  if (readEnvValue(apiKeyEnv) !== "") {
    return { configured: true, source: "env", writable: false, ref: apiKeyEnv, primaryConfigured: false };
  }
  if (readRefFromFile(apiKeyEnv) !== "") {
    return { configured: true, source: "file", writable: false, ref: apiKeyEnv, primaryConfigured: false };
  }
  return { configured: false, writable: false, ref: apiKeyRef, primaryConfigured: false };
}

/**
 * 写入 API key（只写不读回）。
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function writeApiKey({ credentials, apiKeyRef, value }) {
  if (credentials === undefined || typeof credentials.set !== "function") {
    return { ok: false, message: "宿主的凭据服务不可用，无法安全保存 key（不会退化成明文写文件）。" };
  }
  const trimmed = String(value ?? "").trim();
  if (trimmed === "") return { ok: false, message: "key 不能为空；要清除请用清除操作。" };
  try {
    const brand = credentialsRef(credentials, apiKeyRef);
    if (brand === undefined) return { ok: false, message: `引用名 "${apiKeyRef}" 不合法（需 POSIX 标识符）。` };
    await credentials.set(brand, trimmed);
    return { ok: true, message: `已保存到凭据库（${apiKeyRef}）。` };
  } catch (error) {
    return { ok: false, message: `保存失败：${error?.message ?? error}` };
  }
}

/** 清除已保存的 key。 */
export async function clearApiKey({ credentials, apiKeyRef }) {
  if (credentials === undefined || typeof credentials.unset !== "function") {
    return { ok: false, message: "宿主的凭据服务不可用。" };
  }
  try {
    const brand = credentialsRef(credentials, apiKeyRef);
    if (brand === undefined) return { ok: false, message: `引用名 "${apiKeyRef}" 不合法。` };
    await credentials.unset(brand);
    return { ok: true, message: `已清除 ${apiKeyRef}。` };
  } catch (error) {
    return { ok: false, message: `清除失败：${error?.message ?? error}` };
  }
}
