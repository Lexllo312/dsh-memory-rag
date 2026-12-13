// input: Node Module._load 拦截器（仅通过 --import 在离线测试时按需加载）
// output: 在缺少宿主 @deepseek-ai/* 依赖的离线环境中提供最小化 defineTool / AgentToolRegistry / createUserMessage / credentialRef 替身
// pos: tests/run-all.mjs 专用的离线宿主替身；修改本文件时同步更新 tests/README.md
import Module from "node:module";

class StubAgentToolRegistry {
  constructor() {
    this.defs = new Map();
    this.added = new WeakMap();
  }
  register(def) {
    this.defs.set(def.name, def);
    return () => {
      if (this.defs.get(def.name) === def) this.defs.delete(def.name);
    };
  }
  get(name, scope) {
    if (scope !== undefined && this.added.get(scope)?.has(name) !== true) return undefined;
    return this.defs.get(name);
  }
  getAll(scope) {
    const all = [...this.defs.values()];
    if (scope === undefined) return all;
    const names = this.added.get(scope);
    return names === undefined ? [] : all.filter((tool) => names.has(tool.name));
  }
  set(agent, names) {
    for (const name of names) {
      if (!this.defs.has(name)) throw new Error(`cannot add unregistered tool "${name}" to an Agent`);
    }
    this.added.set(agent, new Set(names));
  }
}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  try {
    return origLoad.call(this, request, parent, isMain);
  } catch (error) {
    if (request === "@deepseek-ai/dsh-tools") {
      return { defineTool: (def) => def };
    }
    if (request === "@deepseek-ai/dsh-tools/pipeline") {
      return { AgentToolRegistry: StubAgentToolRegistry };
    }
    if (request === "@deepseek-ai/dsh-llm") {
      return { createUserMessage: (msg) => ({ role: "user", ...msg }) };
    }
    if (request === "@deepseek-ai/dsh-credentials") {
      return {
        credentialRef: (value) => {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new TypeError(`invalid ref ${value}`);
          return value;
        },
      };
    }
    throw error;
  }
};
