# dsh-memory-rag 架构

> 架构或模块分工有变化时，请同步更新本文档及各子目录 `README.md`。

## 目标宿主与契约

- 目标宿主：**DeepSeek Harness `v0.3.0-rc.1`**，运行时要求 **Node.js `^24.22.3 || >=26.13.1`**。
- 清单声明：`dsh.manifestVersion: 1`、`engines.node` / `engines.dsh: "^0.3.0-rc.1"`、`icon.svg`、`locale/{en,zh}.json`。
- 宿主交互：
  - `AgentToolRegistry`（`@deepseek-ai/dsh-tools/pipeline`）+ `ctx.tools.include(registry)`：按 Agent 动态同步工具可见性（监听 `agent/created`、`agent/disposed`、`session/event`、`ctx.agents.list()` 与设置变更），停用或命中 `silentPresets` 时对模型和 PTC 隐藏全部 5 个工具；全部工具声明 `host: "independent"`，`memory_rag_search` / `memory_rag_history` 声明 `isConcurrencySafe: () => true`。
  - `ctx.systemPrompt.section({ interpolate: false, retirement })`：禁用变量插值并在停用/静默时提供退出通知。
  - `ctx.settings.configure({ auto: false }, ctx.fiber)`：关闭重复自动生成表单，由插件自定义设置页接管。
  - `slots.inject('settings.section')` + `slots.inject('settings.section.icon')`：提供自定义设置页与侧栏图标（兼容 React 19 客户端运行时），并自动接入插件管理页。

## 文件分工

| 文件 | 职责 |
|---|---|
| `index.js` | 插件总装入口：配置解包、静默预设判断、`agent/pre-step` 注入、系统提示、可选服务挂接与退出生命周期 |
| `lib/provider.js` | URL 规整、模型目录分类、协作式 `AbortSignal` 封装与云端/本地 Embedding & Rerank 客户端 |
| `lib/store.js` | `store.json` 加载、一次性 `MEMORY.md` 导入、串行写锁、原子落盘、损坏/过期备份与索引重建 |
| `lib/retrieve.js` | 余弦相似度、向量 + BM25 混合召回、Rerank 精排、降级融合与软时间回退 |
| `lib/tools.js` | 5 个 `memory_rag_*` 工具定义、`AgentToolRegistry` 按 Agent 可见性、`host: "independent"`、并发标记、信号透传与版本链维护 |
| `lib/memory.js` | 纯函数：store v2 迁移、中英分词、BM25、时间词/日期边界解析与格式化 |
| `lib/api.js` | 设置页管理面 API（`/memory-rag/api/*`）：DSH `connection.requestRejection`/`admit` 宿主准入（`auth: "required"` + fail-closed owner 校验）、JSON 类型/白名单/长度校验、5xx 脱敏 |
| `lib/config.js` | Schemastery 配置 schema（区分可热改 volatile 与只读配置文件项） |
| `lib/credentials.js` | 宿主 `ctx.credentials` 品牌化引用读写、脱敏 `masked` 透传与环境变量/文件回退 |
| `lib/host.js` | 宿主 `@deepseek-ai/*` 延迟解析 |
| `lib/local-control.js` | 本地 Python 服务与双模型生命周期控制（含配置漂移重启） |
| `lib/client.js` | 浏览器设置页 UI、侧栏图标、空状态引导、破坏性操作确认与多语言回退 |
| `local/server.py` | 本地 Embedding / Rerank HTTP 服务、懒加载、Host/Origin/Sec-Fetch-Site 防护与动态长度预算 |
| `tests/run-all.mjs` | 统一离线回归入口（`npm test`），覆盖 13 项 Node 套件与 `local/test_server.py` |

## 数据模型（store v2）

```text
store.json
  version: 2
  model, dims, updatedAt, stale
  chunks: [
    id, section, text, vec,
    createdAt, updatedAt, eventAt,
    sourceSessionId, tags,
    status: active | superseded,
    revision, supersedes, supersededBy
  ]
```

- v1 条目加载时由 `normalizeChunks` 补齐：时间/来源为 `null`，`status=active`，`revision=1`，`tags` 自动去重。
- `plainChunk` 只去掉 `vec`，用于 stale 迁移和重建；元数据与版本关系不可丢。
- `vec` 是可再生数据；原文、时间、来源和版本链是不可再生数据。

## 检索与注入数据流

```text
query
  -> 显式 since/until 或 parseTimeRange(query)
  -> 过滤 status（默认 active）+ 时间（eventAt ?? createdAt）
  -> 向量余弦 top recallK + BM25 关键词 top recallK 合并去重
  -> Rerank top injectK（失败时降级为饱和融合 hybrid；调用方 AbortSignal 直接透传取消）
  -> agent/pre-step 自动注入支持软时间回退（隐式时间过滤无命中时回退全库）
  -> 使用 <retrieved_memories>...</retrieved_memories> 数据围栏包裹注入正文（转义闭合标签防提示注入）
```

## 版本链

```text
v1 id=A [superseded, supersededBy=B]
  <- supersedes
v2 id=B [active, revision=2, supersedes=A]
```

- 默认检索只取 active。
- 允许结论回滚（`A -> B -> A` 自动加版本盐生成不碰撞新 id）；`delete` 删中间或末节点时自动修复前后指针。
- 相同正文 + 相同章节只改 `eventAt`/`tags` 时不制造新版本。

## 失败、安全与降级

- **store 损坏**：自动复制为 `store.json.corrupt-<timestamp>` 备份并置 `storeCorrupt`，不被旧 `MEMORY.md` 静默覆盖。
- **并发写保护**：`withStoreLock` 串行队列 + 唯一随机临时文件原子改名，失败回滚内存状态。
- **向量空间不匹配或缺少 vec**：首次写前另存 `.stale-bak`、标 `stale` 并保留原文，重建后恢复。
- **Embedding / Rerank 异常**：Embedding 失败不注入且不提前写去重缓存；Rerank 失败降级为饱和融合（不给无关向量 0.5 托底），但显式取消（`AbortSignal`）立即传播。
- **安全边界**：`localPython` / `apiKeyRef` 不进入 HTTP 可写白名单；写接口强制类型/范围/长度校验；未预期 500 内部异常脱敏；本地服务开启 Host/Origin/Sec-Fetch-Site 检查。
