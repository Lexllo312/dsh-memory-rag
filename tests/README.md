# tests/ 目录说明

> 本目录有新增或调整测试脚本时，请立即同步更新本文档与 `tests/run-all.mjs`。

## 一键运行全部离线测试

```powershell
npm test
```

`run-all.mjs` 会依次执行全部 13 项离线 Node 套件（必要时自动加载 `helpers/host-stub.mjs` 替身），并在检测到 Python 时运行 `python -m py_compile local/server.py` 与 `local/test_server.py`。

## 脚本分工

| 分类 | 脚本 | 说明 |
|---|---|---|
| 总入口 | `run-all.mjs` | 一键离线回归汇总（`npm test`） |
| 辅助 | `helpers/host-stub.mjs` | 离线环境下替身 `@deepseek-ai/dsh-{tools,tools/pipeline,llm,credentials}` |
| 离线契约 | `check-dsh-compat.mjs` | DSH `v0.3.0-rc.2` 契约（manifest、`AgentToolRegistry` + `ctx.tools.include()`、`host: "independent"`、`connection.authentication` 联合注入、`isConcurrencySafe`、`AbortSignal`、`systemPrompt.section.retirement`、`settings.configure`、`settings.section.icon`、多语言回退） |
| 离线审计 | `check-audit-fixes.mjs` | 并发写锁、损坏备份、版本链回滚/删中节点、hybrid 降级、软时间回退、`<retrieved_memories>` 围栏、API 白名单/长度上限/500 脱敏、UI 防误触与空状态 |
| 离线单元/UI | `check-api-parity.mjs`、`check-baseurl.mjs`、`check-credentials.mjs`、`check-models-real.mjs`、`check-stale-ui.mjs`、`check-autofetch.mjs`、`check-layout.mjs`、`client-smoke.mjs` | API 动作对齐、URL 规整、凭据回退、真实模型目录分类、UI 状态与样式 |
| 离线宿主流程 | `check-memory-v2.mjs`、`check-models.mjs`、`check-stale-store.mjs` | 元数据/混合召回/版本链、模型选择、换模型/换维度 stale 恢复 |
| 本地模型/在线联调（手动运行） | `check-local.mjs`、`check-local-control.mjs`、`check-live.mjs`、`selftest.mjs`、`check-contrast.mjs`、`check-coverage.mjs` | 需要真实本地模型服务、DashScope Key 或本机 DSH 安装包 |
