// 配置 schema：只有标了 .volatile() 的字段能在设置页免重启热改。
//
// 为什么不把这些字段直接写在 index.js 的 DEFAULTS 里：宿主 dsh-settings 通过
// 「插件导出的 Config schema」投影出 volatileForm()，没有 volatile 字段就没有可编辑
// 表单，namespace 也不会出现在 configForms.describe() 里 —— 客户端页面就永远是
// unavailable。所以 schema 必须存在且字段必须标 volatile。
//
// schemastery 从宿主解析（插件源码不在 profile 的默认解析链上，需要显式回退）。
// 解析失败时 Config 为 undefined：loader 跳过校验，插件用 DEFAULTS 跑，页面不可用但不崩。
import { loadHostPackage } from "./host.js";

const Schema = loadHostPackage("@deepseek-ai/schemastery");

export const Config = Schema
  ? Schema.object({
      // ---- 可热改（volatile）：设置页直接编辑，改完下一步生效 ----
      enabled: Schema.boolean()
        .default(true)
        .volatile()
        .description("启用记忆检索：关闭后不注入、工具返回停用、不调用任何 API。"),
      // 两个阶段各自选后端：可以都走云端、都走本地，也可以混合。
      // 本地后端指向 local/server.py 或任何兼容 OpenAI embeddings + Jina/TEI rerank 的服务。
      embedProvider: Schema.string()
        .default("api")
        .volatile()
        .description("Embedding 后端：api = 云端 DashScope，local = 本地 HTTP 服务。"),
      rerankProvider: Schema.string()
        .default("api")
        .volatile()
        .description("Rerank 后端：api = 云端 DashScope，local = 本地 HTTP 服务。"),
      localBaseUrl: Schema.string()
        .default("http://127.0.0.1:19191")
        .volatile()
        .description("本地推理服务地址（local/server.py 默认监听 19191）。"),
      localEmbedModel: Schema.string()
        .default("Qwen/Qwen3-Embedding-0.6B")
        .volatile()
        .description("本地 Embedding 模型名（发给本地服务，需与 /v1/models 返回的 id 一致）。"),
      localRerankModel: Schema.string()
        .default("Qwen/Qwen3-Reranker-0.6B")
        .volatile()
        .description("本地 Rerank 模型名（发给本地服务，需与 /v1/models 返回的 id 一致）。"),
      localEmbedPath: Schema.string()
        .default("")
        .volatile()
        .description("本地 Embedding 模型目录（自动启动/按钮启动时传给 server.py；留空则按模型名加载）。"),
      localRerankPath: Schema.string()
        .default("")
        .volatile()
        .description("本地 Rerank 模型目录（自动启动/按钮启动时传给 server.py；留空则按模型名加载）。"),
      localDevice: Schema.string()
        .default("auto")
        .volatile()
        .description("本地推理设备：auto / cpu / cuda。"),
      localAutoStart: Schema.boolean()
        .default(true)
        .volatile()
        .description("DSH 启动时自动拉起本地服务并加载当前走 local 的模型（需要先填模型目录）。"),
      baseUrl: Schema.string()
        .default("https://dashscope.aliyuncs.com")
        .volatile()
        .description("云端 API 主机。embedding 走 /compatible-mode/v1/embeddings，rerank 走 /api/v1/services/rerank/text-rerank/text-rerank。"),
      embedModel: Schema.string()
        .default("qwen3.7-text-embedding")
        .volatile()
        .description("云端 Embedding 模型。换模型会让已有向量失效，需要重建索引。"),
      rerankModel: Schema.string()
        .default("qwen3.7-text-rerank")
        .volatile()
        .description("云端 Rerank 模型。换模型只影响精排质量，不需要重建索引。"),
      dims: Schema.number()
        .default(1024)
        .volatile()
        .description("向量维度。云端 qwen3.7-text-embedding 支持 256~2560；本地 Qwen3-Embedding-0.6B 原生 1024、可 MRL 截断。换维度必须重建索引。"),
      recallK: Schema.number()
        .default(20)
        .volatile()
        .description("向量与关键词各自召回条数（两路合并后送进 rerank）；本地 CPU 建议 3~5，云端可保持 20。"),
      injectK: Schema.number()
        .default(5)
        .volatile()
        .description("每轮注入条数（rerank 之后的 top-K）。"),
      minScore: Schema.number()
        .default(0.05)
        .volatile()
        .description("低于该 rerank 分数的条目不注入，避免把无关记忆塞进上下文。"),

      // ---- 非热改：安全敏感路径/凭据名与底层参数只走配置文件，不通过页面 HTTP 接口改写 ----
      localPython: Schema.string()
        .default("")
        .description("运行 local/server.py 的 Python 路径；留空优先用 local/.venv，再退回 PATH 里的 python。"),
      apiKeyRef: Schema.string()
        .default("MEMORY_RAG_API_KEY")
        .description("凭据库里存 API key 的引用名（写入 ~/.dsh/.credentials.yaml 的 refs 段）。"),
      apiKeyEnv: Schema.string()
        .default("BAILIAN_API_KEY")
        .description("兜底凭据名：apiKeyRef 未配置时读这个（环境变量或凭据库 refs）。"),
      storePath: Schema.string().default("~/.dsh/memory-rag/store.json").description("向量库文件路径。真源，不要手动编辑。"),
      legacyImportPath: Schema.string()
        .default("~/.deepseek-harness/MEMORY.md")
        .description("首次启动时的一次性导入源；导入后不再读取。"),
      timeoutMs: Schema.number().default(20000).description("单次 API 调用超时（毫秒）。"),
      silentPresets: Schema.array(Schema.string())
        .default(["minimal"])
        .description("这些 agent 预设下本插件整体静默：不注入、不输出系统提示，且工具对模型隐藏。"),
    })
  : undefined;

/** 把 loader 解析后的配置解包成纯值。volatile 字段是 { get() } 引用，必须逐次解包。 */
export function unwrapConfig(value) {
  if (value === null || typeof value !== "object") return value;
  if (typeof value.get === "function" && !Array.isArray(value)) return unwrapConfig(value.get());
  if (Array.isArray(value)) return value.map(unwrapConfig);
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = unwrapConfig(item);
  return out;
}
