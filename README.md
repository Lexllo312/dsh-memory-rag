<p align="center">
  <img src="./icon.svg" width="76" height="76" alt="dsh-memory-rag icon" />
</p>

<h1 align="center">dsh-memory-rag</h1>

<p align="center">
  <strong>DeepSeek Harness 长期记忆 RAG 插件</strong><br />
  向量库唯一真源 · 语义 + BM25 混合召回 · Rerank 精排 · 版本链可追溯 · 云端 / 本地双后端自由组合
</p>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1"><img src="https://img.shields.io/badge/DeepSeek%20Harness-v0.4.0--rc.1-0F766E" alt="DeepSeek Harness v0.4.0-rc.1" /></a>
  <img src="https://img.shields.io/badge/Node.js-24.22.3%2B%20%7C%2026.13.1%2B-339933" alt="Node.js ^24.22.3 || >=26.13.1" />
  <img src="https://img.shields.io/badge/Runtime%20Deps-0-blue" alt="Zero Runtime Dependencies" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow" alt="MIT License" /></a>
</p>

---

## 为什么做这个插件？

随着会话变长、项目变多，把长期记忆平铺在一个 `MEMORY.md` 里全量塞进 System Prompt 会持续吞噬上下文窗口、干扰注意力，还难以追踪旧结论何时被推翻。

**`dsh-memory-rag`** 将 `~/.dsh/memory-rag/store.json` 作为唯一真源：每轮提问前自动执行**向量语义 + BM25 关键词混合召回 → Rerank 精排**，仅将最相关的少量记忆以安全数据围栏注入上下文；同时为 Agent 提供完整的增、改（保留版本链）、删、查、历史回溯五个工具，并自带 Web 设置页与可选的本地 Python 推理服务。

---

## 效果预览

**对话中的混合召回与版本链回溯**（`memory_rag_search` + `memory_rag_history`）：

<p align="center">
  <img src="./assets/screenshot-1-recall.jpg" alt="对话检索结果与版本链回溯" width="880" />
</p>

**DeepSeek Harness 设置页集成**（云端 / 本地双后端切换、检索参数与运行状态面板）：

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./assets/screenshot-2-settings-api.png" alt="设置页：API 接入与云端/本地切换" />
      <br /><sub>API 接入（云端 DashScope / 本地服务与凭据托管）</sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/screenshot-3-settings-status.png" alt="设置页：检索参数与运行状态" />
      <br /><sub>检索参数与实时运行状态</sub>
    </td>
  </tr>
</table>

---

## 核心特性

- **零外部向量数据库与零运行时 npm 依赖**：轻量单文件 `store.json`（v2 schema），支持串行写锁、原子落盘、损坏自动 `.corrupt-*` 备份、换模型/换维度自动保留原文并支持一键重建索引。
- **混合召回 + 精排 + 健壮降级**：
  - **向量 + BM25 双路召回**：语义理解之外，用纯 JS 中文二元组 + 英文/数字 BM25 补齐端口号、错误码、文件路径、模型名等精确串。
  - **时间过滤与软回退**：支持显式 `since` / `until` 与中文/ISO 时间词过滤（`eventAt` 优先于 `createdAt`）；自动注入在时间窗口无命中时自动软回退全库，不漏关键长期事实。
  - **Rerank 精排与饱和降级**：精排失败自动降级为统一饱和融合（不倒挂、不阻断本轮对话）。
- **可追溯的版本链与来源记录**：
  - `memory_rag_update` 不覆盖旧事实，自动保留 `superseded` 历史版本并支持结论回滚；`memory_rag_delete` 自动修复前后指针。
  - 写入时自动记录当前会话 `sourceSessionId` 与时间戳，支持 `tags`、`eventAt` 与 `memory_rag_history` 链路回溯。
- **云端 / 本地双后端自由混搭**：
  - Embedding 与 Rerank 各自独立选择云端（DashScope / OpenAI 兼容面）或本地 HTTP 服务（配套 [`local/server.py`](local/server.py)，支持 `Qwen3-Embedding` / `Qwen3-Reranker`、CUDA/CPU 自动设备选择、懒加载、单模型显存装卸载与随 DSH 启停）。
- **完整对齐 DeepSeek Harness `v0.4.0-rc.1` 契约**：
  - 按 Agent 工具可见性（`AgentToolRegistry` + `ctx.tools.include()`）：随 `agent/created`、`session/event`、`ctx.agents.list()` 与设置变更同步，停用或命中 `silentPresets`（如 `minimal`）时对模型与 PTC 彻底隐藏，零 token 开销；全部工具声明 `host: "independent"`（兼容远程 SSH 执行宿主会话）。
  - 只读工具并行安全（`isConcurrencySafe`）：`memory_rag_search` 与 `memory_rag_history` 支持与同批只读工具并行调度。
  - 协作式取消（`AbortSignal`）：全链路透传 `exec.signal` 与 `agent/pre-step` 取消信号；`systemPrompt.section` 声明 `interpolate: false` 与 `retirement` 退出通知。
  - 设置页深度集成（兼容 React 19 客户端运行时）：`settings.section` + `settings.section.icon` 自定义图标、`settings.configure({ auto: false })` 关闭重复自动表单、插件管理页图标与中英文元信息、宿主 `credentials.describe().masked` 脱敏预览、多语言自动回退。
- **纵深安全边界**：
  - API Key 统一走宿主 `ctx.credentials`，前端只写不回显；高危配置（`localPython` / `apiKeyRef`）禁止通过 HTTP 接口修改。
  - 管理面 HTTP 路由（`/memory-rag/api/*`）接入 DSH 宿主准入层（`auth: "required"` + 同步 `ctx.connection.requestRejection` / `ctx.connection.admit` fail-closed `owner` 校验）、强制 `Content-Type: application/json`、字段白名单与长度上限校验、未预期 5xx 错误脱敏；注入上下文采用 `<retrieved_memories>` 数据围栏并转义闭合标签，降低间接提示注入风险。

---

## 工作原理

```mermaid
flowchart LR
    Q["用户提问<br/>agent/pre-step"] --> T["时间过滤<br/>eventAt 优先 / 软回退"]
    T --> V["向量余弦 Top-N"]
    T --> K["BM25 关键词 Top-N"]
    V --> M["合并去重"]
    K --> M
    M --> R["Rerank 精排<br/>失败降级为饱和融合"]
    R --> I["<retrieved_memories> 围栏注入"]

    subgraph Backends["Embedding / Rerank 后端（各自独立可选）"]
        API["云端 API（DashScope）"]
        LOC["本地服务 local/server.py"]
    end
    V -.-> Backends
    R -.-> Backends
```

---

## 环境要求

- **DeepSeek Harness**：`^0.4.0-rc.1`
- **Node.js**：`^24.22.3 || >=26.13.1`
- **本地模型服务（可选）**：Python `>= 3.10` + `torch` + `transformers`（仅使用 `local` 后端时需要）

---

## 快速开始

### 1. 安装插件到 DSH Profile

将本仓库安装或链接到你的 DeepSeek Harness profile（例如 `~/.dsh/profiles/desktop` 或 `~/.dsh/profiles/web`）：

```powershell
# 方式 A：直接从 GitHub 安装
cd ~/.dsh/profiles/desktop
pnpm add github:Lexllo312/dsh-memory-rag

# 方式 B：克隆到本地后链接（适合二次开发）
git clone https://github.com/Lexllo312/dsh-memory-rag.git
cd ~/.dsh/profiles/desktop
pnpm link /path/to/dsh-memory-rag
```

随后在对应 profile 的 `package.json` 的 `dsh.profile.bundles` 中加入 `"dsh-memory-rag"`，重启 DSH 即可在 **设置 → 记忆检索** 与 **插件管理** 中看到本插件。

> 首次启动且 `store.json` 为空时，若存在旧版 `~/.deepseek-harness/MEMORY.md`，插件会自动按「`## 章节` + `- 条目`」一次性切块导入；此后不再读写 `MEMORY.md`。

### 2. 配置后端

#### 方案 A：云端 API（DashScope）

1. 打开 **设置 → 记忆检索**，保持 `Embedding 来源` 与 `Rerank 来源` 为 **云端 API**。
2. 填入 **API Key** 并点击保存（写入宿主安全凭据库 `MEMORY_RAG_API_KEY`，不会明文落盘在插件配置中；未填写时自动回退环境变量 `BAILIAN_API_KEY`）。
3. 点击 **测试连接** 验证 Embedding 与 Rerank 连通性即可使用。

#### 方案 B：本地模型服务（完全离线，零 API 费用）

支持 `Qwen/Qwen3-Embedding-0.6B` 与 `Qwen/Qwen3-Reranker-0.6B`（也可仅本地跑其中一阶段，另一阶段走云端）：

```powershell
cd local
python -m venv --system-site-packages .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

在设置页中：
1. 将需要本地化的阶段切为 **本地服务**，地址保持 `http://127.0.0.1:19191`。
2. 填写本地模型目录（`Embedding 模型目录` / `Rerank 模型目录`），勾选 **随 DSH 启动** 并保存。
3. 可直接通过各来源行右侧的 **启动 / 断开** 单独加载或卸载模型（卸载会调用 `torch.cuda.empty_cache()` 释放显存）。

手动启动命令与 CUDA 配置详见 [`local/README.md`](local/README.md)。

---

## Agent 工具列表

| 工具名 | 并发属性 | 用途 |
|---|---|---|
| `memory_rag_add` | 独占写 | 新增一条长期记忆（按章节 + 正文去重，自动记来源会话，支持 `eventAt` / `tags`） |
| `memory_rag_update` | 独占写 | 按 `id` 修订条目：旧版本保留为 `superseded`，生成 `revision + 1`（支持结论回滚） |
| `memory_rag_delete` | 独占写 | 按 `id` 不可逆删除一条记录，并自动修复版本链前后指针 |
| `memory_rag_search` | 并行安全 | 向量 + BM25 + Rerank 混合检索（支持 `since` / `until` / `includeSuperseded`） |
| `memory_rag_history` | 并行安全 | 根据任意版本 `id` 回溯完整版本演变链 |

---

## 项目结构

```text
dsh-memory-rag/
├── index.js                 # 插件宿主入口（总装编排、pre-step 注入、系统提示、生命周期）
├── cordis.patch.yml         # DSH bundle patch 声明
├── icon.svg                 # 插件图标
├── locale/{en,zh}.json      # DSH 插件管理页中英文展示元信息
├── lib/
│   ├── provider.js          # URL 规整、模型目录分类、协作取消与云端/本地推理客户端
│   ├── store.js             # store.json 持久化、写锁、损坏/过期备份与索引重建
│   ├── retrieve.js          # 向量 + BM25 混合召回、Rerank 精排与降级融合
│   ├── tools.js             # 5 个 memory_rag_* 工具定义与版本链维护
│   ├── memory.js            # schema 迁移、分词、BM25、时间词与日期边界解析
│   ├── api.js               # 设置页同源管理面（/memory-rag/api/*）与安全校验
│   ├── client.js            # 浏览器设置页 UI 与侧栏图标（settings.section[.icon]）
│   ├── config.js            # Schemastery 配置定义
│   ├── credentials.js       # 宿主凭据服务封装与脱敏预览
│   ├── host.js              # 宿主 @deepseek-ai/* 延迟解析
│   └── local-control.js     # 本地 Python 推理子进程与双模型生命周期管理
├── local/
│   ├── server.py            # 本地 OpenAI Embeddings + Jina/TEI Rerank HTTP 服务
│   ├── test_server.py       # 本地服务逻辑与安全头单元测试
│   ├── start.ps1            # Windows 快速启动脚本
│   └── requirements.txt     # Python 依赖（torch + transformers）
├── tests/                   # 离线回归套件与本地/在线联调脚本（详见 tests/README.md）
└── docs/                    # 需求边界、架构设计、模块清单与实测报告
```

---

## 测试与开发

一键运行全部离线回归测试（13 项 Node 套件 + Python 语法检查 + `local/test_server.py`，无需 API Key 与网络）：

```powershell
npm test
```

单项测试与本地真机模型验证：

```powershell
npm run test:compat          # DSH v0.4.0-rc.1 契约回归
npm run test:audit           # 安全、并发写、版本链、围栏与 UI 审计回归
npm run test:py              # local/server.py 单元测试

# 本地真实模型端到端验证（需先启动 local/server.py）
node tests/check-local.mjs

# 本地模型懒加载与生命周期验证
$env:MEMORY_RAG_LOCAL_EMBED_PATH="D:\Models\Qwen--Qwen3-Embedding-0.6B"
$env:MEMORY_RAG_LOCAL_RERANK_PATH="D:\Models\Qwen--Qwen3-Reranker-0.6B"
node tests/check-local-control.mjs
```

更多说明见 [`docs/architecture.md`](docs/architecture.md)、[`tests/README.md`](tests/README.md) 与 [`CHANGELOG.md`](CHANGELOG.md)。

---

## 版本兼容性说明

- 当前版本（`v0.7.0`）已对齐 **DeepSeek Harness `v0.4.0-rc.1`**（适配 Cordis 4.3.0 `connection:authentication` 冒号关联服务键名、`AgentToolRegistry` + `ctx.tools.include()` 工具注册表、React 19 客户端运行时与 Node.js `^24.22.3 || >=26.13.1`）。
- 如仍运行 DSH `v0.2.2-rc.5`，请使用本仓库 `v0.5.1` 版本。

---

## License

本项目基于 [MIT License](./LICENSE) 开源。
