# lib/ 目录说明

> 本目录有文件增删或职责变更时，请立即同步更新本文档与 `docs/architecture.md`。

| 文件 | 职责 |
|---|---|
| `api.js` | 设置页管理面 HTTP API（`/memory-rag/api/*`）：DSH `connection.requestRejection`/`admit` 宿主准入（fail-closed owner 校验）、JSON 媒体类型校验、字段白名单/长度上限、5xx 脱敏与动作分发 |
| `client.js` | 浏览器设置页 UI（`settings.section` + `settings.section.icon`）、脱敏 key 展示、多语言回退与破坏性操作确认 |
| `config.js` | Schemastery 配置 schema（区分可热改 volatile 与只读配置文件字段）及 `unwrapConfig` 解包 |
| `credentials.js` | 宿主 `ctx.credentials` 品牌化 `credentialRef` 读写、脱敏 `masked` 透传与环境变量/文件回退 |
| `host.js` | 宿主 `@deepseek-ai/*` 包延迟解析（`createRequire` 多锚点查找，缺失时可降级） |
| `local-control.js` | 本地 `local/server.py --lazy` 子进程生命周期、配置漂移重启、单模型装卸载与退出清理 |
| `memory.js` | 纯函数：store v2 迁移与规范化、中英分词、BM25、时间词/日期边界解析与格式化 |
| `provider.js` | URL 规整、模型目录分类、协作式 `AbortSignal` 工具与云端/本地 Embedding/Rerank 客户端 |
| `retrieve.js` | 余弦相似度、向量 + BM25 混合召回、Rerank 精排、中止透传与降级/软时间回退 |
| `store.js` | `store.json` 加载、一次性 `MEMORY.md` 切块导入、串行写锁、原子落盘、损坏/过期备份与索引重建 |
| `tools.js` | 5 个 `memory_rag_*` 工具注册（DSH v0.3.0 `AgentToolRegistry` + `ctx.tools.include()` 按 Agent 可见性、`host: "independent"`、只读并行安全 `isConcurrencySafe` 与版本链维护） |
