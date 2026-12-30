# 更新日志（Changelog）

## [0.7.1] - 2026-12-30

### DSH `v0.4.0-rc.2` 对齐
- **清单与契约核验**：`package.json` 升级 `engines.dsh` 至 `^0.4.0-rc.2`；核验通过 DSH `v0.4.0-rc.2` 变更（仅含新建文本文件默认权限 `0644`、侧栏样式重排优化与分叉按钮修复，插件不依赖 `ctx.fs.writeText`，宿主/客户端契约与 `cordis@4.3.0`、`schemastery@3.21.0` 均无破坏性变更），同步更新 `README.md`、`docs/architecture.md`、`tests/README.md` 与 `tests/check-dsh-compat.mjs`。

## [0.7.0] - 2026-12-28

### DSH `v0.4.0-rc.1` 对齐
- **Cordis 4.3.0 关联服务键名迁移（`cordis-associate-colon`）**：`index.js` 将管理面联合注入从 `connection.authentication` 迁移至 `connection:authentication`，并同步更新 `tests/check-dsh-compat.mjs` 与 `tests/check-audit-fixes.mjs` 的回归断言。
- **清单与契约核验**：`package.json` 升级 `engines.dsh` 至 `^0.4.0-rc.1`；核验通过 DSH `v0.4.0-rc.1`（`cordis@4.3.0`、`schemastery@3.21.0`）的 `ctx.on()` `EventOptions` 对象约束、`AgentToolRegistry` + `ctx.tools.include()`、`systemPrompt.section`、`settings.configure`、`credentials` 与客户端槽位契约，同步更新 `README.md`、`docs/architecture.md` 与 `tests/README.md`。

## [0.6.3] - 2026-12-24

### DSH `v0.3.0-rc.5` 对齐
- **清单与契约核验**：`package.json` 升级 `engines.dsh` 至 `^0.3.0-rc.5`；核验通过 DSH `v0.3.0-rc.5` 变更（仅含 `pwsh` 省略 `description` 兼容与超时转后台状态展示修复，插件宿主与客户端契约、`cordis@4.2.1`、`schemastery@3.20.1` 及 `engines.node` 均无破坏性变更），同步更新 `README.md`、`docs/architecture.md`、`tests/README.md` 与 `tests/check-dsh-compat.mjs`。

## [0.6.2] - 2026-12-18

### DSH `v0.3.0-rc.4` 对齐
- **清单与契约核验**：`package.json` 升级 `engines.dsh` 至 `^0.3.0-rc.4`；核验通过 DSH `v0.3.0-rc.3` / `v0.3.0-rc.4` 的 `cordis@4.2.1`、`schemastery@3.20.1` 与内置 `chat` 预设工具白名单限制（`AgentToolRegistry` 自动遵循预设工具限制），同步更新 `README.md`、`docs/architecture.md` 与 `tests/check-dsh-compat.mjs`。

## [0.6.1] - 2026-12-14

### DSH `v0.3.0-rc.2` 对齐与准入修复
- **设置页准入修复**：`index.js` 将管理面路由依赖补齐为 `ctx.inject(["webServer", "connection", "connection.authentication"], ...)`，修复 DSH `0.3.0` 下调用 `connection.admit(req)` 时因未注入 `connection.authentication` 导致的设置页 403，并在 `tests/check-dsh-compat.mjs` 与 `tests/check-audit-fixes.mjs` 中补充回归断言。
- **清单与文档对齐**：`package.json` 升级 `engines.dsh` 至 `^0.3.0-rc.2`，同步更新 `README.md`、`docs/architecture.md` 与 `tests/README.md`。

## [0.6.0] - 2026-12-13

### DSH `v0.3.0-rc.1` 契约对齐
- **工具注册表重构迁移（Breaking）**：移除已废弃的 `ctx.tools.register(def, { when })`，改为通过 `@deepseek-ai/dsh-tools/pipeline` 的 `AgentToolRegistry` + `ctx.tools.include(registry)` 注册全部 5 个 `memory_rag_*` 工具，并结合 `ctx.agents.list()`、`agent/created`、`agent/disposed`、`session/event`（`agent-preset/selected`）与设置页保存回调按 Agent 实时同步可见工具集。
- **执行宿主声明**：5 个 `memory_rag_*` 工具声明 `host: "independent"`，在远程 SSH 执行宿主会话下仍可正常读写本地向量记忆库。
- **System Prompt 退出通知**：`ctx.systemPrompt.section` 新增 `retirement` 声明，在插件停用或进入静默预设后向已见过该节的会话明确撤回提示指令。
- **运行时与清单对齐**：`package.json` 升级 `engines.node` 为 `^24.22.3 || >=26.13.1`、`engines.dsh` 为 `^0.3.0-rc.1`；客户端 `lib/client.js` 兼容 React 19 与 `locale.getSnapshot()` / `getLocale()` 双签名。
- **测试更新**：升级 `tests/helpers/host-stub.mjs` 与 `tests/check-dsh-compat.mjs`，完整覆盖 `AgentToolRegistry` 同步、卸载清理与 `v0.3.0-rc.1` 契约回归。

## [0.5.1] - 2026-12-10

### 安全加固（DSH 宿主准入层）
- `index.js` 将管理面路由挂接改为 `ctx.inject(["webServer", "connection"], ...)`，缺失宿主 `connection` 服务时不暴露 HTTP 路由。
- `lib/api.js` 接入 DSH 宿主同步准入校验（严格 fail-closed，仅放行已认证 `owner` Peer）：
  - 在 `webServer.register` 中显式声明 `auth: "required"`（兼容 DSH `v0.2.3+` 路由级默认鉴权与 `peer` 参数）。
  - 同步执行 `ctx.connection.requestRejection(req)`（兼容 `<= v0.2.2-rc.5`）与 `ctx.connection.admit(req)`（兼容 `v0.2.2-rc.5` 与 `v0.2.3+`），拒绝未认证（`401`）、跨站/非 owner（`403`）及服务缺失/抛错/异步/畸形响应。
  - 所有 POST 管理接口强制要求 `Content-Type: application/json`（否则返回 `415`）。
- 补充 `assets/icon-180.png` 市场卡片图标、`screenshots.json` 与 `README.md` 界面预览区。

## [0.5.0] - 2026-12-07

### DSH `v0.2.2-rc.5` 契约对齐
- 更新 `package.json`：补充 `dsh.manifestVersion: 1`、`engines.node: ">=24.9.0"`、`engines.dsh: ">=0.2.2-rc.5"`、`icon`、`./icon` 与 `./locale/*.json` 导出。
- 新增自包含插件图标 `icon.svg` 及中英文展示元信息 `locale/en.json`、`locale/zh.json`。
- 5 个 `memory_rag_*` 工具接入 `{ when }` 条件激活（停用或静默预设下对模型与 PTC 彻底隐藏）；只读工具 `memory_rag_search`、`memory_rag_history` 声明 `isConcurrencySafe: () => true`。
- 全链路透传 `AbortSignal`（`exec.signal` 与 `agent/pre-step` `signal`），取消时原样透传取消原因。
- `systemPrompt.section` 显式关闭变量插值（`interpolate: false`）；通过 `settings.configure({ auto: false }, ctx.fiber)` 关闭重复自动生成表单。
- 客户端注册 `settings.section.icon` 自定义侧栏图标；支持宿主 `credentials.describe().masked` 脱敏预览与 `zh`/`en`/`ja`/`es`/`fr`/`de`/`ru`/`pt` 多语言回退。

### 质量、安全与工程化重构
- **模块化拆分**：将原 1,553 行的 `index.js` 拆分为 `lib/provider.js`、`lib/store.js`、`lib/retrieve.js`、`lib/tools.js` 四个单一职责模块，并补齐分形目录文档。
- **并发与可靠性修复**：新增 `withStoreLock` 串行写锁与唯一临时文件原子落盘；损坏 `store.json` 自动备份 `.corrupt-*` 且不被旧 `MEMORY.md` 覆盖；修复 `local/server.py` 左填充批量 last-token pooling、长 Query 截断 Document、模型锁并发与 64 位 Windows 句柄类型；修复 `hybrid` 降级分数倒挂、日期正则误匹配、版本链回滚与删除指针修复；为 `agent/pre-step` 增加软时间回退。
- **安全与体验加固**：移出 `localPython`/`apiKeyRef` 的 HTTP 可写权限；补齐 `lib/api.js` 类型/范围/长度校验与未预期 500 脱敏；为 `local/server.py` 补齐 Host/Origin/Sec-Fetch-Site 检查；`agent/pre-step` 注入正文增加 `<retrieved_memories>` 数据围栏防间接提示注入；客户端 API Key 改密码框、按需轮询本地状态、拆分按动作 `busy` 状态、新增空库引导与「清除 key / 恢复全部默认」二次确认。
- **测试体系整理**：全部测试脚本迁入 `tests/`，移除硬编码个人路径，新增 `tests/run-all.mjs`、`tests/check-audit-fixes.mjs`、`tests/check-dsh-compat.mjs` 与 `local/test_server.py`，通过 `npm test` 一键运行。

## [0.4.0] - 2026-11-20

- 存储 schema 升级至 v2（时间、来源会话、标签、版本链）；接入向量 + BM25 混合召回、时间过滤与本地 Embedding/Rerank 模型控制。
