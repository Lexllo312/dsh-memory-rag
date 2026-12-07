# 本地 Embedding + Rerank 服务

`dsh-memory-rag` 的 `local` 后端配套服务。它把本地模型目录加载成两个 HTTP 端点：

| 端点 | 协议 | 用途 |
|---|---|---|
| `POST /v1/embeddings` | OpenAI embeddings 兼容 | 建索引、查询向量 |
| `POST /rerank`、`POST /v1/rerank` | Jina / TEI / vLLM rerank 兼容 | 对召回结果精排 |
| `GET /v1/models` | OpenAI models 兼容 | 设置页「获取可用模型」 |
| `GET /health` | JSON | 模型、维度、设备状态 |
| `GET /admin/status` | JSON | 同 `/health`，给插件轮询 |
| `POST /admin/load` | `{ "target": "embed" \| "rerank" }` | 单独加载模型 |
| `POST /admin/unload` | 同上 | 单独卸载模型并释放显存 |

只依赖 `torch` + `transformers`，不需要 `sentence-transformers`。Qwen3-Embedding 用
last-token pooling + L2 归一化；Qwen3-Reranker 用 `yes` / `no` 两个 token 的
logits 做二分类概率，与官方 README 的 Transformers 示例一致。`dimensions` 小于模型
原生维度时按 MRL 截断并重新归一化。

## 1. 安装依赖

Python 3.10+。先装与机器匹配的 torch，再装 transformers：

```powershell
cd <插件目录>\local
python -m venv --system-site-packages .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

`--system-site-packages` 用于复用系统里已经装好的 torch（CPU 或 CUDA 版本都行）。
没有系统 torch 时去掉该参数，先按 https://pytorch.org 的说明安装 torch。

也可以用现成的 Python 环境，只要 `import torch, transformers` 能成功：

```powershell
python -m pip install -r requirements.txt
```

## 2. 启动

模型可以是 ModelScope / Hugging Face 的**本地目录**，也可以是仓库 id。

```powershell
# 两个模型都加载
.\start.ps1 `
  -EmbedModel "D:\Models\Qwen--Qwen3-Embedding-0.6B" `
  -RerankModel "D:\Models\Qwen--Qwen3-Reranker-0.6B" `
  -Port 19191

# 只加载其中一个（另一个阶段继续走云端）
.\start.ps1 -EmbedModel "D:\Models\Qwen--Qwen3-Embedding-0.6B"
.\start.ps1 -RerankModel "D:\Models\Qwen--Qwen3-Reranker-0.6B"
```

等价的手写命令：

```powershell
.\.venv\Scripts\python.exe .\server.py `
  --embed-model "D:\Models\Qwen--Qwen3-Embedding-0.6B" `
  --rerank-model "D:\Models\Qwen--Qwen3-Reranker-0.6B" `
  --host 127.0.0.1 --port 19191
```

常用参数：

- `--device auto|cpu|cuda`：默认 auto（有 CUDA 用 CUDA）。
- `--dtype auto|float32|float16|bfloat16`：默认 CPU 下 embedding=float32、rerank=bfloat16
  （省内存且 rerank 更快）；CUDA 下两者都是 bfloat16。显式指定时强制统一。
- `--embed-max-length 1024`：embedding 单条文本最大 token 数。
- `--rerank-max-length 0`：rerank 最大 token 数；默认 `0` 按设备自动选（CUDA 512 / CPU 256），且内部会独立保留 query 与 document 预算，避免长提问把文档截空。
- `--max-length`：同时覆盖上面两个上限（0 = 使用各自默认）。
- `--batch-size 2`：rerank 每批条数；CPU 上小 batch 通常更快，GPU 上可调大。
- `--lazy`：启动时只起 HTTP 服务，不加载模型；由 `/admin/load` 按需加载（插件自动启动
  用的就是这个模式）。
- `--parent-pid <PID>`：父进程退出时本服务自动退出，避免 DSH 退出后留下孤儿进程。
- `--embed-name` / `--rerank-name`：覆盖对外模型名；默认把 `Qwen--Qwen3-Embedding-0.6B`
  还原成 `Qwen/Qwen3-Embedding-0.6B`，与插件默认值一致。

服务只监听 `127.0.0.1`，没有鉴权。不要改成 `0.0.0.0` 暴露到局域网。

### 插件自动启动 / 单模型开关

设置页填好 `Embedding 模型目录` / `Rerank 模型目录` 后，勾选「随 DSH 启动」即可：
DSH 启动时插件会自动执行等价命令

```text
python local/server.py --lazy --parent-pid <DSH PID> ...
```

然后通过 `/admin/load` 先加载 embedding、再加载 rerank；DSH 退出时子进程跟着退出。
设置页两个来源行右侧的「启动 / 断开」只控制对应模型：卸载会 `torch.cuda.empty_cache()`，
显存真正还给 GPU；断开后不会在下一轮检索时偷偷重新加载。

手动调试懒加载模式：

```powershell
.\start.ps1 -EmbedModel "D:\Models\Qwen--Qwen3-Embedding-0.6B" `
  -RerankModel "D:\Models\Qwen--Qwen3-Reranker-0.6B" -Lazy

# 另一个终端按需加载
Invoke-RestMethod http://127.0.0.1:19191/admin/load -Method Post `
  -ContentType 'application/json' -Body '{"target":"embed"}'
```

`/admin/*` 只接受本机请求（拒绝跨站 Origin），不要把它反向代理到公网。

### 有 NVIDIA GPU 时

先确认 `nvidia-smi` 能看到显卡，再把 venv 里的 CPU 版 torch 换成 CUDA 版
（以 CUDA 12.8 wheel 为例，驱动需支持 CUDA 12.8+；本机 RTX 4060 8GB 足够跑两个 0.6B 模型）：

```powershell
.\local\.venv\Scripts\python.exe -m pip install --no-deps --ignore-installed `
  torch==2.11.0+cu128 torchvision==0.26.0+cu128 `
  --index-url https://download.pytorch.org/whl/cu128
.\local\.venv\Scripts\python.exe -c "import torch; print(torch.__version__, torch.cuda.is_available(), torch.cuda.get_device_name(0))"
```

`torchvision` 必须和 torch 同版本：系统里如果已有旧版 torchvision，transformers 会优先
加载系统那份，表现为 `operator torchvision::nms does not exist` / `Could not import
module 'Qwen3Model'`。上面把两者一起装进 venv 就是为了覆盖系统版本。

然后启动时加 `--device cuda`：

```powershell
.\local\start.ps1 -EmbedModel "D:\Models\Qwen--Qwen3-Embedding-0.6B" `
  -RerankModel "D:\Models\Qwen--Qwen3-Reranker-0.6B" -Device cuda
```

CPU 版和 CUDA 版可以随时切换：卸载 venv 里的 torch 就会回退到系统 torch。

## 3. 在插件里配置

设置页 →「记忆检索」→「API 接入」：

1. `Embedding 来源` 选「本地服务」，`Rerank 来源` 选「本地服务」。
2. `本地服务地址` 填 `http://127.0.0.1:19191`（带不带 `/v1` 都会自动规整）。
3. `本地 Embedding 模型` / `本地 Rerank 模型` 保持默认
   `Qwen/Qwen3-Embedding-0.6B` / `Qwen/Qwen3-Reranker-0.6B`，或填 `/v1/models` 返回的 id。
4. 填 `Embedding 模型目录` / `Rerank 模型目录`（例如
   `D:\Models\Qwen--Qwen3-Embedding-0.6B`），这是自动启动和按钮启动真正加载的路径；
   留空则按模型名从 HF/ModelScope 缓存加载。
5. `本地 Python` 默认自动使用 `local/.venv`，否则退回 PATH 的 python（出于安全考虑，
   如需覆写可执行路径，请在 profile 的 `cordis.patch.yml` 或环境变量 `MEMORY_RAG_PYTHON` 中设置）；
   `运行设备` 默认 `auto`，有 CUDA 会自动用 GPU。
6. 保存配置后，勾选「随 DSH 启动」，或先点来源行右侧的「启动」加载对应模型（业务请求不会隐式加载，
   需要临时释放显存时点「断开」，再点「启动」恢复）。
7. 模型显示「已运行」后再点「测试连接」，验证 embedding 与 rerank 推理链路。
8. 如果之前用云端模型建过索引，点「重建索引」把整库向量换到本地模型空间。

也可以直接改 profile 的 `cordis.patch.yml`：

```yaml
- id: memory-rag
  config:
    embedProvider: local
    rerankProvider: local
    localBaseUrl: http://127.0.0.1:19191
    localEmbedModel: Qwen/Qwen3-Embedding-0.6B
    localRerankModel: Qwen/Qwen3-Reranker-0.6B
    localEmbedPath: D:\Models\Qwen--Qwen3-Embedding-0.6B
    localRerankPath: D:\Models\Qwen--Qwen3-Reranker-0.6B
    localDevice: cuda
    localAutoStart: true
    dims: 1024
```

## 4. 验证

```powershell
Invoke-RestMethod http://127.0.0.1:19191/health | ConvertTo-Json -Depth 4
Invoke-RestMethod http://127.0.0.1:19191/v1/models | ConvertTo-Json -Depth 4

$body = @{
  model = 'Qwen/Qwen3-Embedding-0.6B'
  input = @('本机代理端口是多少')
  dimensions = 1024
  input_type = 'query'
} | ConvertTo-Json
(Invoke-RestMethod http://127.0.0.1:19191/v1/embeddings -Method Post -ContentType 'application/json' -Body $body).data[0].embedding.Count

$body = @{
  model = 'Qwen/Qwen3-Reranker-0.6B'
  query = '我的代理端口是多少'
  documents = @('本机代理是 Clash Verge，混合端口 127.0.0.1:7897。','今天天气不错。')
} | ConvertTo-Json
Invoke-RestMethod http://127.0.0.1:19191/rerank -Method Post -ContentType 'application/json' -Body $body | ConvertTo-Json -Depth 4
```

单模型装卸载：

```powershell
Invoke-RestMethod http://127.0.0.1:19191/admin/unload -Method Post `
  -ContentType 'application/json' -Body '{"target":"embed"}'
Invoke-RestMethod http://127.0.0.1:19191/admin/load -Method Post `
  -ContentType 'application/json' -Body '{"target":"embed"}'
```

插件侧的端到端回归脚本在仓库根目录：`node check-local.mjs`（需要本服务已启动）、
`node check-local-control.mjs`（需要设置 `MEMORY_RAG_LOCAL_EMBED_PATH` /
`MEMORY_RAG_LOCAL_RERANK_PATH`，会自己拉起 19193 端口的懒加载服务）。

## 5. 性能与常见问题

- CPU 上 0.6B 模型可用但 rerank 较慢：默认 CPU 用 `--rerank-max-length 256`（CUDA 用 `512`）、`--batch-size 2`。
  CPU 上把设置页的 `召回条数` 调到 3~5 可以显著缩短每次检索时间；有 CUDA 版 torch 时优先用 GPU（可用 `--device cuda`）。
- `transformers` 版本过低会报 `KeyError: 'qwen3'`，需要 `>=4.51`。
- 端口被占用时换 `--port`，同时改插件里的本地服务地址。
- 模型加载失败时先看终端日志；常见原因是目录不完整（缺 `model.safetensors` /
  `tokenizer.json`）或 torch 与 Python 版本不匹配。
