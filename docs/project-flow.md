# dsh-memory-rag 项目流程

## 当前状态

- 版本：`0.5.0`
- 目标宿主：DeepSeek Harness `v0.2.2-rc.5`（Node.js `>= 24.9.0`）
- 当前阶段：已完成安全与质量审查修复、DSH `v0.2.2-rc.5` 契约对齐、`index.js` 模块化拆分、`tests/` 统一测试入口（`npm test`）与 Git 仓库初始化。

## 已完成

1. 记忆 v2 核心能力（元数据、混合召回、时间过滤、版本链、本地双模型生命周期）。
2. 全量代码审查修复（批量 left-padding pooling、rerank 动态长度预算与锁并发、写锁与损坏备份、hybrid 降级与软时间回退、HTTP 安全白名单与本地服务 Host/Origin 防护）。
3. DSH `v0.2.2-rc.5` 稳定版对齐（manifest/icon/locale、`{ when }`、`isConcurrencySafe`、`AbortSignal`、`interpolate: false`、`settings.configure({ auto: false })`、`settings.section.icon`、多语言回退、`masked` 预览）。
4. 工程化整理：`index.js` 拆分为 `lib/{provider,store,retrieve,tools}.js`；API 长度上限与 500 脱敏；`<retrieved_memories>` 数据围栏；UI 破坏性操作确认与空状态引导；测试统一迁移至 `tests/` 并提供 `npm test`；初始化 Git 仓库与 `CHANGELOG.md`。

## 待关注（后续演进）

- 上游 `dsh-v0.2.3-alpha.*` 尚未进入稳定版；待 `v0.2.3` 稳定/RC 发布后再评估向 `AgentToolRegistry` / `dsh-session` 拆分 / React 19 的大版本迁移。
- 若未来单库条数增长至数千条以上，再评估从单文件 `store.json` 迁移至 SQLite（如 Node 内置 `node:sqlite`）并引入跨进程文件锁。
