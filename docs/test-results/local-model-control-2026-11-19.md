# 本地模型生命周期（启动 / 断开 / DSH 自动加载）测试报告

日期：2026-11-19
范围：`local/server.py` 的懒加载与 `/admin/load|unload`，插件 Host 侧 `lib/local-control.js`，
设置页两个来源行的「启动 / 断开」按钮，以及 DSH 启动时的自动加载。

## 环境

- Windows，Python 3.14.5
- torch 2.11.0+cu128、torchvision 0.26.0+cu128
- transformers 5.23.0
- GPU：NVIDIA GeForce RTX 4060 Laptop GPU（8 GB）
- 模型：`Qwen/Qwen3-Embedding-0.6B`、`Qwen/Qwen3-Reranker-0.6B`（本地 ModelScope 目录）

## 结果

### 1. 服务端懒加载与单模型装卸载

`node check-local.mjs`（服务已由 `server.py` 启动）：

- `/health` 报告两个模型 `loaded=true`、`device=cuda`、embedding 1024 维。
- `/admin/unload {target:"embed"}` → `embed.loaded=false`；随后 `/v1/embeddings` 返回 503。
- `/admin/load {target:"embed"}` → `embed.loaded=true`，推理恢复。
- rerank 同样完成卸载 / 503 / 重新加载 / 推理。
- 带 `Origin: https://evil.example` 的管理请求返回 403，模型保持加载。
- `nvidia-smi` 整卡 used：两个模型加载 4349 MiB → 只停 embedding 3216 MiB →
  两个都停 1997 MiB（含系统其他进程）；两个模型合计约 2.3 GB 显存。

结论：两个模型可独立装卸，卸载后显存释放，管理接口拒绝跨站请求。

### 2. 插件 Host 生命周期

`node check-local-control.mjs`（自动拉起 19193 端口）：

- 初始 `reachable=false`。
- `start("embed")`：服务可达、embedding 已加载、rerank 未加载；embedding 推理返回 1024 维。
- `stop("embed")` + `start("rerank")`：embedding 卸载、rerank 加载并可推理。
- `autoStart()`：两个模型均加载。
- `dispose()` 后端口不可达，未留下孤儿进程。
- 单独验证 `--parent-pid`：父进程先退出后，lazy 服务在约 3 秒内自动退出，端口关闭。

结论：插件能自己 spawn `server.py --lazy`，按模型装卸载，并在卸载插件时清理子进程。

### 3. 设置页

`node check-models.mjs`：

- 本地来源行显示「已运行 / 未启动」状态点。
- 已运行模型显示「断开」，未启动模型显示「启动」。
- 本地模型字段仍是模型下拉框；设备选择是独立下拉框。
- `status.config` 原样回写 `settings.update` 通过。

### 4. DSH 插件重载后的自动加载（live）

在 desktop profile 把 local 服务停掉后，通过插件管理器禁用再启用 `memory-rag`：

- 5 秒时：`reachable=true, managed=true, lazy=true, embed=false, rerank=false`（服务已拉起，模型加载中）。
- 10 秒时：`embed=true, rerank=false`。
- 15 秒时：`embed=true, rerank=true`（两个模型均加载完成）。
- live `/memory-rag/api/local.stop` → `embed=false`；`local.start` → `embed=true`。
- live `/memory-rag/api/search` 正常返回 rerank 结果。

结论：插件重载路径（与 DSH 启动时同一 `apply()` 入口）会自动拉起本地服务并加载两个模型；
设置页按钮对应的 API 在 live 环境可用。

## 未覆盖 / 需下次启动验证

- 没有执行 DSH 整体退出再启动（会中断当前会话）。DSH 启动与插件重载走同一个
  `apply()` → `boot()` → `autoStart()` 路径，因此预期一致；下次启动 DSH 后可在设置页
  看到两个模型自动变为「已运行」。
- 云端 DashScope 仍返回 Arrearage，本报告只覆盖本地链路。
