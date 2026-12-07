// 宿主包解析：插件源码不在宿主 profile 的默认 node 解析链上，
// 无法直接解析用户主目录 node_modules 里的 @deepseek-ai/*。这里显式给出若干候选基准路径，
// 用 createRequire 逐个试；失败降级为 null 由调用方决定如何报告。
//
// 为什么不用静态 import：静态 import 在模块实例化阶段解析，宿主若改导出名或缺失该包，
// 会抛出不可捕获的错误、整个进程起不来。createRequire 把查找关在 try 里。
import { createRequire } from "node:module";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const cache = new Map();

function candidateAnchors() {
  const anchors = [import.meta.url, join(process.cwd(), "package.json")];
  // 宿主依赖通常 hoist 在用户主目录的 node_modules（memory-palace 也走这条）
  anchors.push(join(homedir(), "node_modules", "__dsh_host_anchor.js"));
  // DSH_HOME 下的 profile 目录（默认 desktop/web，同时扫描用户自定义 profile 目录）
  const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
  const profilesDir = join(dshHome, "profiles");
  const profiles = new Set(["desktop", "web"]);
  try {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) profiles.add(entry.name);
    }
  } catch {
    // profiles 目录不存在或无权读取时回退默认列表
  }
  for (const profile of profiles) {
    anchors.push(join(profilesDir, profile, "package.json"));
  }
  return [...new Set(anchors)];
}

/** 把一个裸包名解析成模块命名空间；全部候选都失败时返回 null。 */
export function loadHostPackage(name) {
  if (cache.has(name)) return cache.get(name);
  let loaded = null;
  for (const anchor of candidateAnchors()) {
    try {
      const require = createRequire(anchor);
      loaded = require(name);
      if (loaded) break;
    } catch {
      // 换下一个基准
    }
  }
  cache.set(name, loaded);
  return loaded;
}

/** 取一个必须存在的宿主导出，缺失时抛出带包名的明确错误。 */
export function requireHostExport(packageName, exportName) {
  const mod = loadHostPackage(packageName);
  const value = mod?.[exportName];
  if (typeof value !== "function") {
    throw new Error(`宿主包 ${packageName} 不可用或缺少导出 ${exportName}；memory-rag 无法注册工具`);
  }
  return value;
}
