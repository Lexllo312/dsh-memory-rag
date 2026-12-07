# 本地 Embedding / Rerank 测试记录（2026-11-17）

> 2026-11-19 追加了本地模型生命周期（设置页启动/断开、DSH 启动自动加载），
> 见 [`local-model-control-2026-11-19.md`](local-model-control-2026-11-19.md)。
> 记忆 v2（元数据/混合召回/版本链）见 [`memory-v2-2026-11-20.md`](memory-v2-2026-11-20.md)。

## 范围

验证 `dsh-memory-rag` 新增的 `local` 后端：Embedding 与 Rerank 各自可选云端或本地，
本地服务为 `local/server.py`，模型来自：

- `<MODEL_DIR>\Qwen--Qwen3-Embedding-0.6B`
- `<MODEL_DIR>\Qwen--Qwen3-Reranker-0.6B`

测试不碰真实 `~/.dsh/memory-rag/store.json`，插件实例的 `storePath` 全部指向临时目录。

## 环境

| 项 | 值 |
|---|---|
| OS | Windows 11 |
| Python | 3.14.5 |
| CUDA | Toolkit 13.2（`nvcc` V13.2.51）；驱动 617.42 / CUDA UMD 13.4；RTX 4060 Laptop 8 GB |
| torch | 2.11.0+cu128 / torchvision 0.26.0+cu128（GPU 推理） |
| GPU | NVIDIA GeForce RTX 4060 Laptop，8 GB；模型常驻约 3.9 GB |
| transformers | 5.23.0 |
| Embedding 模型 | Qwen3-Embedding-0.6B，原生 1024 维 |
| Rerank 模型 | Qwen3-Reranker-0.6B |
| 服务地址 | `http://127.0.0.1:19191` |

Python 依赖安装在 `local/.venv`（`--system-site-packages` 复用系统 torch），
`.venv` 已在 `.gitignore` 排除，不会进入 npm 包。

## 执行命令

```powershell
# 1. 启动本地双模型服务（CPU，首次加载约 6 秒）
.\local\.venv\Scripts\python.exe .\local\server.py `
  --embed-model "<MODEL_DIR>\Qwen--Qwen3-Embedding-0.6B" `
  --rerank-model "<MODEL_DIR>\Qwen--Qwen3-Reranker-0.6B" `
  --port 19191

# 2. 插件端到端（真实 HTTP，不走 mock）
node .\check-local.mjs

# 3. 插件 selftest 的本地模式
$env:MEMORY_RAG_LOCAL_URL = "http://127.0.0.1:19191"
node .\selftest.mjs

# 4. 离线回归
node .\check-models.mjs
node .\check-stale-store.mjs
node .\check-baseurl.mjs
# …其余见 docs/test-results/offline-checks.log
```

## 结果

原始日志：

- `docs/test-results/local-e2e.log`
- `docs/test-results/selftest-local.log`
- `docs/test-results/offline-checks.log`

关键证据：

| 检查 | 结果 |
|---|---|
| `GET /health` | 200，embedding 1024 维、rerank 已加载，device=cpu |
| `GET /v1/models` | `Qwen/Qwen3-Embedding-0.6B`、`Qwen/Qwen3-Reranker-0.6B` |
| `memory-rag/api/test`（CPU） | `连接正常：embedding 77 ms（1024 维 · 本地）· rerank 2830 ms（2 条 · 本地）`（默认 `--rerank-max-length 128 --batch-size 2`） |
| `memory-rag/api/test`（CUDA） | `连接正常：embedding 65 ms（1024 维 · 本地）· rerank 69 ms（2 条 · 本地）` |
| `check-local.mjs`（CUDA） | 全部通过；5 条重建 60 ms，rerank 69 ms |
| 设置保存 | 新字段可保存；`status.config` 原样回写 `settings.update` 返回 200，不再被 `apiKeyEnv` 白名单卡住 |
| 写入 5 条记忆 | 全部成功，store 内每条 1024 维、模长约 1 |
| 检索「我的代理端口是多少」 | top1 = Clash Verge 条目，stage=rerank，分数 0.99+ |
| 检索「向量库存在哪个文件」 | top1 = `~/.dsh/memory-rag/store.json` 条目，stage=rerank |
| 重建索引 | `已重建 5 条（local:Qwen/Qwen3-Embedding-0.6B · 1024 维 · 本地）` |
| 地址规整 | 根地址 / 带 `/v1` / 带尾斜杠三种写法均正确 |
| provider 切换（重启语义） | 本地模型一致不 stale；只改本地地址不 stale；切回云端模型判 stale 且原文保留 |
| provider 切换（运行中热改） | 同一 apply 实例内改 config 后 `status` 立即 stale、签名更新；`add` 只写原文并提示重建，磁盘不混入新空间向量 |
| 切走再切回（无写操作） | 切到本地再切回云端后恢复 `stale=false`，检索仍可用，旧 vec 未被内存同步误丢 |
| 空库热切换后 add | 空库切到本地后第一次 add 正常带 1024 维向量，不会误走「只写原文」分支 |
| 离线回归 | 10 个脚本全部 exit=0（check-stale-store 12 个场景、check-models 含本地 UI/下拉过滤；详见 offline-checks.log） |
| live DSH `/status` | `embedProvider=local`、`rerankProvider=local`、store 115 条、`model=local:Qwen/Qwen3-Embedding-0.6B`、`stale=false` |
| live DSH `/test`（CUDA） | `连接正常：embedding 61 ms · rerank 82 ms（2 条 · 本地）`（首次含 CUDA 初始化约 879 ms） |
| live DSH `/search`（CUDA） | 「怎么在 DSH 里装 MCP 服务器」top1 为 AI 工具栈条目，stage=rerank；recallK=20、5 条命中，约 0.97 s |

## 性能观察

### CPU（初始环境，保留为回退路径）

- Embedding：单批 1~2 条短文本约 80~250 ms；5 条重建约 0.5~0.7 s（模型已预热）。
- Rerank：默认 `--rerank-max-length 128 --batch-size 2` 下，2 条约 2.9 s、3 条约 6.8 s、
  5 条约 11 s；此前用 2048 token + batch 8 时 5 条要约 90 s，故默认值已调小。
- 常驻内存：服务进程约 4 GB private（Embedding float32 + Rerank bf16）。

### CUDA（RTX 4060 8GB，torch 2.11.0+cu128）

- `/test`：`embedding 65 ms · rerank 69 ms（2 条）`（首次请求含 CUDA 初始化时 embedding 约 879 ms）。
- `/rebuild`：115 条约 2.2 s（CPU 为 52.6 s）。
- `/search`：`recallK=20`、返回 5 条约 0.97 s（CPU recallK=3 约 6.8 s）。
- GPU 显存：两模型常驻约 3.9 GB / 8 GB。
- live profile 的 `recallK` 已恢复为 20、`injectK=5`（GPU 足够快）。
- 有 CUDA 版 torch 时可用 `--device cuda`，预期显著加速；当前环境 torch 是 CPU 版。

## 未覆盖 / 限制

1. 宿主已重启并加载新模块：`cordis_inspect` 的 Config schema 已包含 `embedProvider`
   等字段，live profile 的 `/memory-rag/api/status`、`/test`、`/search` 均已验证。
   live store 已从云端向量空间切到本地，`rebuild` 重建 115 条，`stale=false`。
2. 云端 DashScope 账号当前返回 `Arrearage`（欠费），因此 `check-live.mjs` 与云端
   selftest 未作为本次通过项；本地链路不受影响。
3. 本地服务只监听 `127.0.0.1`、无鉴权，不要改成 `0.0.0.0` 暴露到局域网。
