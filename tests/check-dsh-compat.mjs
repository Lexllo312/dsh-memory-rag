// DSH v0.2.2-rc.5 契约对齐离线回归测试：
//   1. package.json manifest（manifestVersion、engines、icon、locale exports/files）
//   2. 条件工具注册 { when }（静默预设与 enabled 切换）
//   3. 只读工具并行安全标记 isConcurrencySafe
//   4. 协作式取消信号（exec.signal 与 agent/pre-step signal，含 DSH 取消原因对象）
//   5. systemPrompt.section({ interpolate: false }) 与 settings.configure({ auto: false }, ctx.fiber)
//   6. credentials.js 品牌化 credentialRef 与 masked 脱敏预览透传
//   7. 客户端 settings.section.icon、多语言回退（ja/fr/en-US -> en，zh-CN -> zh）与 masked 展示
import Module from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let brandedRefs = [];
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "@deepseek-ai/dsh-tools") return { defineTool: (def) => def };
  if (request === "@deepseek-ai/dsh-llm") {
    return { createUserMessage: (msg) => ({ role: "user", ...msg }) };
  }
  if (request === "@deepseek-ai/dsh-credentials") {
    return {
      credentialRef: (value) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new TypeError(`invalid ref ${value}`);
        brandedRefs.push(value);
        return value;
      },
    };
  }
  return origLoad.call(this, request, parent, isMain);
};

const { apply } = await import("../index.js");
const { describeApiKey, writeApiKey, clearApiKey } = await import("../lib/credentials.js");

let failures = 0;
function check(label, condition, detail) {
  if (condition) console.log(`  OK   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : " → " + detail}`);
  }
}

console.log("=== 1. package.json manifest 与展示元信息（DSH v0.2.2-rc.5）===");
{
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  check("dsh.manifestVersion === 1", pkg.dsh?.manifestVersion === 1, JSON.stringify(pkg.dsh));
  check("engines.node >= 24.9.0", pkg.engines?.node === ">=24.9.0", JSON.stringify(pkg.engines));
  check("engines.dsh 声明 v0.2.2-rc.5+", typeof pkg.engines?.dsh === "string" && pkg.engines.dsh.includes("0.2.2-rc.5"), JSON.stringify(pkg.engines));
  check("声明 package.json.icon 且导出 ./icon", pkg.icon === "./icon.svg" && pkg.exports?.["./icon"] === "./icon.svg");
  const iconUrl = new URL("../icon.svg", import.meta.url);
  check("icon.svg 存在且 <= 256 KiB", existsSync(iconUrl) && statSync(iconUrl).size <= 256 * 1024);
  check("导出 ./locale/*.json 且加入 files", pkg.exports?.["./locale/*.json"] === "./locale/*.json" && pkg.files?.includes("locale/*.json"));
  check("icon.svg 加入 files", pkg.files?.includes("icon.svg"));

  const enMeta = JSON.parse(readFileSync(new URL("../locale/en.json", import.meta.url), "utf8"));
  const zhMeta = JSON.parse(readFileSync(new URL("../locale/zh.json", import.meta.url), "utf8"));
  check("locale/en.json 包含非空 meta.title 与 meta.description", Boolean(enMeta?.meta?.title && enMeta?.meta?.description));
  check("locale/zh.json 包含非空 meta.title 与 meta.description", Boolean(zhMeta?.meta?.title && zhMeta?.meta?.description));
}

console.log("\n=== 2. 宿主插件契约（when / isConcurrencySafe / signal / interpolate / settings.configure）===");
{
  const workdir = mkdtempSync(join(tmpdir(), "mr-dsh022-"));
  const cleanups = [];
  try {
    let enabled = true;
    const storePath = join(workdir, "{{literal}}", "store.json");
    const toolRegs = [];
    const promptSections = [];
    const handlers = {};
    const configureCalls = [];
    let unconfigured = 0;
    const fiber = { uid: "test-fiber", ctx: { fiber: null } };
    fiber.ctx.fiber = fiber;

    const ctx = {
      fiber,
      systemPrompt: {
        section: (sec) => promptSections.push(sec),
      },
      tools: {
        register: (def, options) => toolRegs.push({ def, options }),
      },
      on: (event, fn) => {
        handlers[event] = fn;
      },
      inject: (deps, cb) => {
        if (deps.includes("settings")) {
          const scopedCleanups = [];
          cb({
            settings: {
              describe: () => [{ ns: "memory-rag", value: { enabled }, revision: 1 }],
              replace: async () => {},
              configure: (presentation, owner) => {
                configureCalls.push({ presentation, owner });
                return () => {
                  unconfigured++;
                };
              },
            },
            effect: (fn) => {
              const disposer = fn();
              if (typeof disposer === "function") scopedCleanups.push(disposer);
            },
          });
          cleanups.push(...scopedCleanups);
        }
      },
      get: () => undefined,
      effect: (fn) => {
        const disposer = fn();
        if (typeof disposer === "function") cleanups.push(disposer);
      },
    };

    let fetchCalls = 0;
    let holdFetch = false;
    globalThis.fetch = async (url, init = {}) => {
      fetchCalls++;
      const signal = init?.signal;
      if (signal?.aborted) throw signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" });
      if (holdFetch) {
        await new Promise((_resolve, reject) => {
          const onAbort = () => reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (signal) signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      const body = JSON.parse(init.body || "{}");
      if (String(url).includes("/embeddings")) {
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) }),
        };
      }
      if (String(url).includes("/rerank")) {
        const docs = Array.isArray(body.documents) ? body.documents : [];
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ results: docs.map((_, index) => ({ index, relevance_score: 0.9 })) }),
        };
      }
      throw new Error(`unexpected url ${url}`);
    };

    apply(ctx, {
      enabled: { get: () => enabled },
      storePath,
      legacyImportPath: join(workdir, "missing.md"),
      embedProvider: "local",
      rerankProvider: "local",
      localBaseUrl: "http://local.test",
      localAutoStart: false,
      dims: 4,
      silentPresets: ["minimal"],
    });

    // 2a. systemPrompt.section({ interpolate: false })
    check("systemPrompt.section 声明 interpolate: false", promptSections.length === 1 && promptSections[0].interpolate === false);
    const renderedPrompt = promptSections[0].text({ agent: { session: { id: "s1", header: { agentPreset: "default" } } } });
    check("systemPrompt 保留路径中的 {{literal}} 字面量", renderedPrompt.includes("{{literal}}"));

    // 2b. settings.configure({ auto: false }, ctx.fiber)
    check(
      "调用 settings.configure({ auto: false }, ctx.fiber)",
      configureCalls.length === 1 && configureCalls[0].presentation?.auto === false && configureCalls[0].owner === fiber,
      `calls=${configureCalls.length}, auto=${configureCalls[0]?.presentation?.auto}`,
    );

    // 2c. 条件工具注册 { when }
    check("注册了全部 5 个工具且均携带 when 条件", toolRegs.length === 5 && toolRegs.every((r) => typeof r.options?.when === "function"));
    const normalCtx = { agent: { session: { id: "s1", header: { agentPreset: "default" } } } };
    const silentCtx = { agent: { session: { id: "s2", header: { agentPreset: "minimal" } } } };
    check("普通预设下 5 个工具 when 均返回 true", toolRegs.every((r) => r.options.when(normalCtx) === true));
    check("minimal 静默预设下 5 个工具 when 均返回 false", toolRegs.every((r) => r.options.when(silentCtx) === false));
    enabled = false;
    check("enabled=false 时 5 个工具 when 均返回 false", toolRegs.every((r) => r.options.when(normalCtx) === false));
    enabled = true;

    // 2d. isConcurrencySafe
    const byName = Object.fromEntries(toolRegs.map((r) => [r.def.name, r.def]));
    check("memory_rag_search 标记 isConcurrencySafe() === true", byName.memory_rag_search.isConcurrencySafe?.({}) === true);
    check("memory_rag_history 标记 isConcurrencySafe() === true", byName.memory_rag_history.isConcurrencySafe?.({}) === true);
    check(
      "写工具（add/update/delete）保持独占（未声明并行安全）",
      !byName.memory_rag_add.isConcurrencySafe && !byName.memory_rag_update.isConcurrencySafe && !byName.memory_rag_delete.isConcurrencySafe,
    );

    // 2e. 先写入 1 条，用于验证 search / update / pre-step 的信号取消
    const added = await byName.memory_rag_add.execute({ section: "测试", content: "协作式取消验证条目" }, { agent: normalCtx.agent });
    check("前置写入成功", added.ok === true && Boolean(added.id), JSON.stringify(added));

    // 2f. exec.signal 已取消时直接透传 DSH cancel reason（不包成 { ok: false }）
    const preAborted = new AbortController();
    const cancelCause = { kind: "user" };
    preAborted.abort(cancelCause);
    let caughtSearch = null;
    try {
      await byName.memory_rag_search.execute({ query: "取消" }, { agent: normalCtx.agent, signal: preAborted.signal });
    } catch (error) {
      caughtSearch = error;
    }
    check("memory_rag_search 预取消原样抛出 signal.reason", caughtSearch === cancelCause, JSON.stringify(caughtSearch));

    // 2g. 进行中取消 memory_rag_search（在 fetch 中途 abort）不被吞成降级或 { ok: false }
    holdFetch = true;
    const midSearch = new AbortController();
    setTimeout(() => midSearch.abort(cancelCause), 20);
    let caughtMidSearch = null;
    try {
      await byName.memory_rag_search.execute({ query: "取消" }, { agent: normalCtx.agent, signal: midSearch.signal });
    } catch (error) {
      caughtMidSearch = error;
    }
    check("memory_rag_search 进行中取消透传 reason（不降级不吞错）", caughtMidSearch === cancelCause, JSON.stringify(caughtMidSearch));

    // 2h. 进行中取消 memory_rag_add 不写入脏数据且透传取消原因
    const midAdd = new AbortController();
    setTimeout(() => midAdd.abort(cancelCause), 20);
    let caughtMidAdd = null;
    try {
      await byName.memory_rag_add.execute({ section: "测试", content: "取消后不应入库" }, { agent: normalCtx.agent, signal: midAdd.signal });
    } catch (error) {
      caughtMidAdd = error;
    }
    check("memory_rag_add 进行中取消透传 reason", caughtMidAdd === cancelCause, JSON.stringify(caughtMidAdd));
    holdFetch = false;
    const afterAbortSearch = await byName.memory_rag_search.execute({ query: "取消后不应入库" }, { agent: normalCtx.agent });
    check("取消的写入未进入 store", !afterAbortSearch.message.includes("取消后不应入库"), afterAbortSearch.message);

    // 2i. agent/pre-step 遵守 signal（预取消不触发 fetch；中途取消不污染去重缓存）
    const callsBeforePreAborted = fetchCalls;
    const userMsg = { role: "user", content: [{ type: "text", text: "协作式取消验证" }], source: { kind: "user" } };
    const preDecision = await handlers["agent/pre-step"](
      { agent: normalCtx.agent, messages: [userMsg], signal: preAborted.signal },
      async () => ({ kind: "enter", messages: [userMsg] }),
    );
    check("agent/pre-step 预取消时不触发任何 fetch", fetchCalls === callsBeforePreAborted && preDecision.messages.length === 1);

    holdFetch = true;
    const preMid = new AbortController();
    setTimeout(() => preMid.abort(cancelCause), 20);
    const midDecision = await handlers["agent/pre-step"](
      { agent: normalCtx.agent, messages: [userMsg], signal: preMid.signal },
      async () => ({ kind: "enter", messages: [userMsg] }),
    );
    check("agent/pre-step 中途取消降级为原 decision", midDecision.kind === "enter" && midDecision.messages.length === 1);

    // 取消后同 query 重试仍应能正常注入（未被错误记入 lastInjected）
    holdFetch = false;
    const retryDecision = await handlers["agent/pre-step"](
      { agent: normalCtx.agent, messages: [userMsg], signal: new AbortController().signal },
      async () => ({ kind: "enter", messages: [userMsg] }),
    );
    check("取消后重试相同 query 仍能正常注入", retryDecision.messages.length === 2, `len=${retryDecision.messages.length}`);

    // 释放所有清理回调，验证 settings.configure 的 disposer 被调用
    for (const fn of cleanups) fn();
    check("卸载时释放 settings.configure({ auto: false })", unconfigured === 1, `unconfigured=${unconfigured}`);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

console.log("\n=== 3. lib/credentials.js（credentialRef 品牌化与 masked 预览）===");
{
  brandedRefs = [];
  const info = await describeApiKey({
    credentials: {
      describe: async (ref) => ({ configured: true, source: "file", writable: true, masked: "sk-…89ab", _ref: ref }),
    },
    apiKeyRef: "MEMORY_RAG_API_KEY",
    apiKeyEnv: "BAILIAN_API_KEY",
  });
  check("通过 @deepseek-ai/dsh-credentials.credentialRef 打品牌", brandedRefs.includes("MEMORY_RAG_API_KEY"), JSON.stringify(brandedRefs));
  check("describeApiKey 保留宿主返回的 masked 预览", info.masked === "sk-…89ab", JSON.stringify(info));

  const badWrite = await writeApiKey({
    credentials: { set: async () => {} },
    apiKeyRef: "bad-ref-name!",
    value: "sk-test",
  });
  check("writeApiKey 拒绝非法 POSIX ref 名", badWrite.ok === false, JSON.stringify(badWrite));
  const badClear = await clearApiKey({
    credentials: { unset: async () => {} },
    apiKeyRef: "123INVALID",
  });
  check("clearApiKey 拒绝非法 POSIX ref 名", badClear.ok === false, JSON.stringify(badClear));
}

console.log("\n=== 4. 客户端（settings.section.icon、多语言回退与 masked 展示）===");
{
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const hookState = [];
  let hookIndex = 0;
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
    head: {
      appendChild(el) { el.parentNode = globalThis.document.head; styleNodes.push(el); },
      removeChild(el) { el.parentNode = null; const i = styleNodes.indexOf(el); if (i >= 0) styleNodes.splice(i, 1); },
    },
    getElementById(id) { return styleNodes.find((el) => el.id === id && el.parentNode) || null; },
    createElement() {
      return { id: "", textContent: "", parentNode: null, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } };
    },
  };
  let loaded = null;
  globalThis.window = { __ModuleLoader__: { load: (e) => { loaded = e; } } };
  new Function("window", "document", "console", source)(globalThis.window, globalThis.document, console);
  const mod = loaded.factory((n) => {
    if (n === "react") return React;
    throw new Error("unexpected require: " + n);
  });

  let activeLocale = "ja";
  const localeSubscribers = [];
  const localeService = {
    register: () => () => {},
    getSnapshot: () => ({ active: activeLocale }),
    subscribe: (fn) => {
      localeSubscribers.push(fn);
      return () => {};
    },
  };
  const registered = [];
  await mod.apply({
    get: (name) => {
      if (name === "slots") {
        return {
          inject: (_slot, cb) => cb(),
          register: (def, component) => {
            registered.push({ def, component });
            return () => {};
          },
        };
      }
      if (name === "locale") return localeService;
      return undefined;
    },
    effect: (fn) => fn(),
  });

  check("先注册 settings.section，再注册 settings.section.icon", registered.length === 2 && registered[0].def.name === "settings.section" && registered[1].def.name === "settings.section.icon");
  check("settings.section.icon 使用与 section 匹配的 id=memory-rag", registered[1].def.id === "memory-rag");

  const iconInactive = registered[1].component({ size: 16, active: false });
  const iconActive = registered[1].component({ size: 20, active: true });
  check("icon 渲染 svg 并按 props.size 设置尺寸", iconInactive.type === "svg" && iconInactive.props.width === 16 && iconActive.props.width === 20);
  check("icon 区分 active 状态描边宽度", iconActive.props.strokeWidth > iconInactive.props.strokeWidth);

  // 多语言回退：ja -> en，zh-CN -> zh，fr -> en
  check("ja 环境下导航标题回退英文 Memory RAG", registered[0].def.label() === "Memory RAG", registered[0].def.label());
  activeLocale = "zh-CN";
  localeSubscribers.forEach((fn) => fn());
  check("切换到 zh-CN 后标题切回中文", registered[0].def.label() === "记忆检索", registered[0].def.label());
  activeLocale = "fr";
  localeSubscribers.forEach((fn) => fn());
  check("切换到 fr 后回退英文 Memory RAG", registered[0].def.label() === "Memory RAG", registered[0].def.label());

  // masked 脱敏预览展示
  const textOf = (node) => {
    if (node === null || node === undefined || node === false) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(textOf).join("");
    if (node.props) return textOf(node.props.children);
    return "";
  };
  hookState.length = 0;
  hookIndex = 0;
  registered[0].component({});
  hookState[0] = {
    config: { enabled: true, embedProvider: "api", rerankProvider: "api", baseUrl: "https://x", embedModel: "m", rerankModel: "r", dims: 1024, recallK: 20, injectK: 5, minScore: 0.05 },
    readonly: { apiKeyRef: "MEMORY_RAG_API_KEY", localPython: "" },
    key: { configured: true, source: "file", writable: true, ref: "MEMORY_RAG_API_KEY", masked: "sk-…4321", primaryConfigured: true },
    store: { chunks: 1, active: 1, superseded: 0, sourced: 1, sections: 1, model: "m", dims: 1024, updatedAt: Date.now(), stale: false, path: "p", bytes: 1 },
  };
  hookState[1] = { ...hookState[0].config };
  hookIndex = 0;
  const rendered = textOf(registered[0].component({}));
  check("API Key 徽章展示宿主 masked 预览", rendered.includes("sk-…4321"), rendered.slice(0, 260));
}

console.log(`\n${failures === 0 ? "全部通过" : failures + " 项失败"}`);
process.exitCode = failures === 0 ? 0 : 1;
