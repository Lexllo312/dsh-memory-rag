// input: Node Module._load 拦截器（仅通过 --import 在离线测试时按需加载）
// output: 在缺少宿主 @deepseek-ai/* 依赖的离线环境中提供最小化 defineTool / createUserMessage / credentialRef 替身
// pos: tests/run-all.mjs 专用的离线宿主替身；修改本文件时同步更新 tests/README.md
import Module from "node:module";

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  try {
    return origLoad.call(this, request, parent, isMain);
  } catch (error) {
    if (request === "@deepseek-ai/dsh-tools") {
      return { defineTool: (def) => def };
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
