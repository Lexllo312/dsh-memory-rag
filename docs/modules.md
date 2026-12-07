# dsh-memory-rag 模块与优先级

| 模块 | 优先级 | 状态 | 说明 |
|---|---|---|---|
| store v2 元数据/迁移/写锁 | P0 | 完成 | 时间、来源、标签、版本字段、v1 兼容、串行写锁、损坏/过期备份（`lib/store.js`） |
| 来源采集 | P0 | 完成 | 工具执行上下文自动取 session id（`lib/tools.js`） |
| DSH `v0.2.2-rc.5` 契约对齐 | P0 | 完成 | `{ when }` 条件激活、`isConcurrencySafe`、`AbortSignal`、`interpolate: false`、`settings.configure`、`settings.section.icon`、插件元信息 |
| 向量 + BM25 混合召回 | P1 | 完成 | 两路各 top recallK，Rerank 精排 + 饱和降级融合（`lib/retrieve.js`） |
| 时间过滤与软回退 | P1 | 完成 | 显式 `since`/`until` + 明确时间词过滤，自动注入支持无命中回退全库 |
| 安全与 API 校验 | P1 | 完成 | 白名单/长度上限/500 脱敏、`local/server.py` 防护、`<retrieved_memories>` 防提示注入围栏 |
| 设置页状态/预览/体验 | P1 | 完成 | 有效/历史/来源统计、脱敏 key 预览、空状态引导、破坏性操作确认、多语言回退（`lib/client.js`） |
| 版本链与查询 | P2 | 完成 | `update` 保留历史并支持回滚、`delete` 指针修复、`memory_rag_history` 查链 |
| 模块化与统一测试入口 | P2 | 完成 | `index.js` 拆分为 `lib/{provider,store,retrieve,tools}.js`，全部测试收拢 `tests/` 并提供 `npm test` |
| 实体图谱 | P3 | 未做 | 当前规模收益低，等条目显著增长后再评估 |
| 自动事实抽取 | P3 | 未做 | 噪声与成本高，保留显式写入策略 |

## 依赖边界

- 不新增运行时 npm 依赖。
- 关键词检索为本地纯 JS 实现（`lib/memory.js`）。
- 本地模型仍通过 `local/server.py` 提供 HTTP 接口。
