#!/usr/bin/env python3
"""Local Embedding + Rerank HTTP service for dsh-memory-rag.

只依赖 torch + transformers，不需要 sentence-transformers。
同时服务两类模型：

  POST /v1/embeddings   OpenAI 兼容：{model?, input, dimensions?, input_type?}
  POST /rerank          兼容 Jina / TEI / vLLM：{model?, query, documents|texts, top_n?}
  POST /v1/rerank       同上（别名）
  GET  /health          服务与模型状态
  GET  /v1/models       模型目录（供插件「获取可用模型」使用）

模型可以是 Hugging Face / ModelScope 的本地目录，也可以是仓库 id。
Qwen3-Embedding 用 last-token pooling + L2 归一化；Qwen3-Reranker 用
yes/no 两个 token 的 logits 做二分类概率，与官方 README 的 Transformers
示例一致。dimensions 小于模型原生维度时按 MRL 截断后重新归一化。
"""

from __future__ import annotations

import argparse
import gc
import json
import logging
import os
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit


LOG = logging.getLogger("memory-rag-local")

DEFAULT_INSTRUCTION = "Given a web search query, retrieve relevant passages that answer the query"
DEFAULT_EMBED_MAX_LENGTH = 1024
# Rerank 模板本身就占 ~64 tokens；过小的上限会在稍长提问下把整段 Document 截光。
# 默认按设备自动选：CUDA 用 512，CPU 用 256；长文档或快硬件可通过 --rerank-max-length 调整。
DEFAULT_RERANK_MAX_LENGTH_CPU = 256
DEFAULT_RERANK_MAX_LENGTH_CUDA = 512
DEFAULT_BATCH_SIZE = 2
MAX_BODY_BYTES = 16 * 1024 * 1024


def _fit_budgets(query_len: int, doc_len: int, total: int) -> tuple[int, int]:
    """在固定 token 预算下分配 query 与 document 长度，保证长 query 不会把 document 截空。"""
    if total <= 0:
        return 0, 0
    if query_len + doc_len <= total:
        return query_len, doc_len
    min_doc = min(doc_len, max(1, total // 2))
    query_keep = min(query_len, total - min_doc)
    doc_keep = min(doc_len, total - query_keep)
    return query_keep, doc_keep


def _normalize_host(host: str) -> str:
    return host.strip().strip("[]").lower()


def _is_loopback_host(hostname: str) -> bool:
    norm = _normalize_host(hostname)
    if norm in {"localhost", "::1"}:
        return True
    parts = norm.split(".")
    return len(parts) == 4 and parts[0] == "127" and all(part.isdigit() and 0 <= int(part) <= 255 for part in parts)


def model_name_from_path(path: str, override: str | None) -> str:
    """把 ModelScope 目录名还原成可读的模型 id。

    `Qwen--Qwen3-Embedding-0.6B` -> `Qwen/Qwen3-Embedding-0.6B`。
    这样插件里默认的 `Qwen/Qwen3-Embedding-0.6B` 不需要用户额外改配置。
    """
    if override:
        return override
    # 仓库 id（如 Qwen/Qwen3-Embedding-0.6B）原样返回，不能只取 basename
    if not os.path.isdir(path) and "/" in path:
        return path
    name = Path(path.rstrip("\\/")).name
    if "--" in name:
        owner, _, repo = name.partition("--")
        if owner and repo:
            return f"{owner}/{repo}"
    return name


def pick_device(requested: str) -> str:
    import torch

    if requested == "auto":
        return "cuda" if torch.cuda.is_available() else "cpu"
    if requested == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("请求了 --device cuda，但当前 torch 不支持 CUDA（CPU 版 torch）")
    return requested


def pick_dtype(requested: str, device: str, stage: str):
    import torch

    if requested == "auto":
        # CPU 上 embedding 用 float32（bf16 的 last-token pooling 在这个 CPU 上慢 7 倍），
        # rerank 用 bf16（实测更快，且省一半权重内存）。
        if device == "cpu":
            return torch.float32 if stage == "embed" else torch.bfloat16
        return torch.bfloat16
    table = {
        "float32": torch.float32,
        "float16": torch.float16,
        "bfloat16": torch.bfloat16,
    }
    if requested not in table:
        raise RuntimeError(f"不支持的 dtype：{requested}")
    return table[requested]


class EmbeddingModel:
    def __init__(
        self,
        path: str,
        name: str,
        device: str,
        dtype: str,
        max_length: int,
        instruction: str,
    ) -> None:
        import torch
        from transformers import AutoModel, AutoTokenizer

        self.torch = torch
        self.path = path
        self.name = name
        self.device = device
        self.max_length = max_length
        self.instruction = instruction

        started = time.time()
        self.tokenizer = AutoTokenizer.from_pretrained(path, padding_side="left")
        if self.tokenizer.pad_token is None:
            self.tokenizer.pad_token = self.tokenizer.eos_token
        kwargs: dict[str, Any] = {}
        resolved = pick_dtype(dtype, device, "embed")
        if resolved is not None:
            kwargs["dtype"] = resolved
        try:
            self.model = AutoModel.from_pretrained(path, **kwargs)
        except TypeError:
            # transformers 4.x 的参数名是 torch_dtype
            self.model = AutoModel.from_pretrained(path, torch_dtype=resolved)
        self.model.to(device).eval()
        self.dims = int(getattr(self.model.config, "hidden_size", 0))
        LOG.info("embedding 模型已加载：%s（%d 维，%s，%.1fs）", name, self.dims, device, time.time() - started)

    def _format(self, text: str, input_type: str) -> str:
        if input_type == "query" and self.instruction:
            return f"Instruct: {self.instruction}\nQuery: {text}"
        return text

    def encode(self, texts: list[str], dimensions: int | None, input_type: str) -> list[list[float]]:
        torch = self.torch
        texts = [self._format(str(text), input_type) for text in texts]
        batch = self.tokenizer(
            texts,
            padding=True,
            truncation=True,
            max_length=self.max_length,
            return_tensors="pt",
        )
        batch = {key: value.to(self.device) for key, value in batch.items()}
        with torch.inference_mode():
            output = self.model(**batch)
            attention = batch["attention_mask"]
            if output.last_hidden_state.shape[1] == 0:
                raise HttpError(400, "input 包含无法编码的空文本")
            # left padding 时真实 token 靠右对齐，所有样本的最后一个非 pad token 都在 -1；
            # 只有 right padding 才用 attention.sum(dim=1) - 1（与 Qwen3-Embedding 官方实现一致）。
            left_padding = bool(attention[:, -1].sum().item() == attention.shape[0])
            if left_padding:
                vectors = output.last_hidden_state[:, -1]
            else:
                last_index = (attention.sum(dim=1) - 1).clamp(min=0)
                vectors = output.last_hidden_state[
                    torch.arange(output.last_hidden_state.shape[0], device=last_index.device), last_index
                ]
            vectors = torch.nn.functional.normalize(vectors.float(), p=2, dim=1)
            if dimensions is not None and dimensions < vectors.shape[1]:
                # Qwen3 Embedding 支持 MRL：截断后要重新归一化，否则余弦会被长度影响
                vectors = torch.nn.functional.normalize(vectors[:, :dimensions], p=2, dim=1)
        return vectors.cpu().tolist()


class RerankerModel:
    def __init__(
        self,
        path: str,
        name: str,
        device: str,
        dtype: str,
        max_length: int,
        batch_size: int,
        instruction: str,
    ) -> None:
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        self.torch = torch
        self.path = path
        self.name = name
        self.device = device
        self.batch_size = max(1, batch_size)
        self.instruction = instruction

        started = time.time()
        self.tokenizer = AutoTokenizer.from_pretrained(path, padding_side="left")
        if self.tokenizer.pad_token is None:
            self.tokenizer.pad_token = self.tokenizer.eos_token
        kwargs: dict[str, Any] = {}
        resolved = pick_dtype(dtype, device, "rerank")
        if resolved is not None:
            kwargs["dtype"] = resolved
        try:
            self.model = AutoModelForCausalLM.from_pretrained(path, **kwargs)
        except TypeError:
            self.model = AutoModelForCausalLM.from_pretrained(path, torch_dtype=resolved)
        self.model.to(device).eval()

        self.false_token_id = self.tokenizer.convert_tokens_to_ids("no")
        self.true_token_id = self.tokenizer.convert_tokens_to_ids("yes")
        unk_id = getattr(self.tokenizer, "unk_token_id", None)
        if (
            not isinstance(self.false_token_id, int)
            or not isinstance(self.true_token_id, int)
            or self.false_token_id == self.true_token_id
            or (unk_id is not None and (self.false_token_id == unk_id or self.true_token_id == unk_id))
        ):
            raise RuntimeError("当前 rerank 模型的 tokenizer 不含独立的 yes/no token，无法按 Qwen3-Reranker 协议打分")
        prefix = (
            "<|im_start|>system\n"
            'Judge whether the Document meets the requirements based on the Query and the Instruct provided. '
            'Note that the answer can only be "yes" or "no".'
            "<|im_end|>\n<|im_start|>user\n"
        )
        suffix = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
        self.prefix_tokens = self.tokenizer.encode(prefix, add_special_tokens=False)
        self.suffix_tokens = self.tokenizer.encode(suffix, add_special_tokens=False)
        self.instruct_tokens = self.tokenizer.encode(
            f"<Instruct>: {self.instruction}\n<Query>: ", add_special_tokens=False
        )
        self.doc_sep_tokens = self.tokenizer.encode("\n<Document>: ", add_special_tokens=False)
        self.max_length = max_length
        LOG.info("rerank 模型已加载：%s（%s，max_length=%d，%.1fs）", name, device, max_length, time.time() - started)

    def score(self, query: str, documents: list[str]) -> list[float]:
        torch = self.torch
        content_budget = (
            self.max_length
            - len(self.prefix_tokens)
            - len(self.suffix_tokens)
            - len(self.instruct_tokens)
            - len(self.doc_sep_tokens)
        )
        if content_budget < 8:
            raise RuntimeError(f"max_length={self.max_length} 太小，放不下 rerank 模板与内容")
        query_ids = self.tokenizer.encode(str(query), add_special_tokens=False)
        doc_ids_list = self.tokenizer(
            [str(document) for document in documents],
            add_special_tokens=False,
            padding=False,
            truncation=False,
            return_attention_mask=False,
        )["input_ids"]
        sequences: list[list[int]] = []
        for doc_ids in doc_ids_list:
            q_keep, d_keep = _fit_budgets(len(query_ids), len(doc_ids), content_budget)
            sequences.append(
                self.prefix_tokens
                + self.instruct_tokens
                + query_ids[:q_keep]
                + self.doc_sep_tokens
                + doc_ids[:d_keep]
                + self.suffix_tokens
            )
        scores: list[float] = []
        for start in range(0, len(sequences), self.batch_size):
            batch = self.tokenizer.pad(
                {"input_ids": sequences[start : start + self.batch_size]},
                padding=True,
                return_tensors="pt",
            )
            batch = {key: value.to(self.device) for key, value in batch.items()}
            with torch.inference_mode():
                logits = self.model(**batch).logits[:, -1, :].float()
                pair_logits = torch.stack(
                    [logits[:, self.false_token_id], logits[:, self.true_token_id]], dim=1
                )
                probabilities = torch.nn.functional.log_softmax(pair_logits, dim=1)[:, 1].exp()
            scores.extend(float(value) for value in probabilities.cpu().tolist())
        return scores


class Service:
    """模型槽位 + 按需加载。

    两个模型各自独立：可以只加载 embedding、只加载 rerank，或都卸载。
    设置页的「启动/断开」和插件启动时的自动加载都走 load()/unload()，
    业务请求本身不会偷偷重新加载 —— 「断开」必须保持断开才有意义。
    """

    def __init__(
        self,
        embed_factory=None,
        rerank_factory=None,
        embed_name: str | None = None,
        rerank_name: str | None = None,
        embed_path: str | None = None,
        rerank_path: str | None = None,
        device: str = "cpu",
        lazy: bool = False,
    ) -> None:
        self.embed_factory = embed_factory
        self.rerank_factory = rerank_factory
        self.embed = None
        self.rerank = None
        self.embed_name = embed_name
        self.rerank_name = rerank_name
        self.embed_path = embed_path
        self.rerank_path = rerank_path
        self.device = device
        self.lazy = lazy
        self.lock = threading.Lock()
        self.started_at = time.time()

    def load(self, target: str) -> None:
        if target not in {"embed", "rerank"}:
            raise HttpError(400, "target 必须是 embed 或 rerank")
        with self.lock:
            if target == "embed":
                if self.embed_factory is None:
                    raise HttpError(400, "本服务没有配置 embedding 模型（启动时未传 --embed-model）")
                if self.embed is None:
                    self.embed = self.embed_factory()
            else:
                if self.rerank_factory is None:
                    raise HttpError(400, "本服务没有配置 rerank 模型（启动时未传 --rerank-model）")
                if self.rerank is None:
                    self.rerank = self.rerank_factory()
        # 模型对象在锁外只由 self 持有；load 成功后立刻可见。

    def unload(self, target: str) -> None:
        if target not in {"embed", "rerank"}:
            raise HttpError(400, "target 必须是 embed 或 rerank")
        with self.lock:
            if target == "embed":
                self.embed = None
            else:
                self.rerank = None
            # 在锁内释放引用并归还 CUDA 缓存，避免与并发推理/加载竞争或因局部引用滞留导致显存释放失败。
            gc.collect()
            try:
                import torch

                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            except Exception:  # noqa: BLE001
                LOG.exception("释放 CUDA 缓存失败")

    def _slot(self, target: str) -> dict[str, Any] | None:
        if target == "embed":
            if self.embed_name is None:
                return None
            embed = self.embed
            return {
                "model": embed.name if embed is not None else self.embed_name,
                "path": embed.path if embed is not None else self.embed_path,
                "loaded": embed is not None,
                "dims": embed.dims if embed is not None else None,
                "device": embed.device if embed is not None else None,
            }
        if self.rerank_name is None:
            return None
        rerank = self.rerank
        return {
            "model": rerank.name if rerank is not None else self.rerank_name,
            "path": rerank.path if rerank is not None else self.rerank_path,
            "loaded": rerank is not None,
            "device": rerank.device if rerank is not None else None,
        }

    def health(self) -> dict[str, Any]:
        return {
            "ok": True,
            "service": "memory-rag-local",
            "lazy": self.lazy,
            "device": self.device,
            "pid": os.getpid(),
            "uptimeSec": round(time.time() - self.started_at, 1),
            "embed": self._slot("embed"),
            "rerank": self._slot("rerank"),
        }

    def models(self) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        if self.embed_name is not None:
            rows.append({"id": self.embed_name, "object": "model", "owned_by": "local", "loaded": self.embed is not None})
        if self.rerank_name is not None:
            rows.append({"id": self.rerank_name, "object": "model", "owned_by": "local", "loaded": self.rerank is not None})
        return rows

    def embeddings(self, payload: dict[str, Any]) -> dict[str, Any]:
        raw_input = payload.get("input")
        if isinstance(raw_input, str):
            inputs = [raw_input]
        elif isinstance(raw_input, list) and all(isinstance(item, str) for item in raw_input):
            inputs = raw_input
        else:
            raise HttpError(400, "input 必须是字符串或字符串数组")
        if not inputs:
            raise HttpError(400, "input 不能为空")
        if any(item == "" for item in inputs):
            raise HttpError(400, "input 不能包含空字符串")
        dimensions = payload.get("dimensions")
        if dimensions is not None and (not isinstance(dimensions, int) or isinstance(dimensions, bool)):
            raise HttpError(400, "dimensions 必须是整数")
        input_type = str(payload.get("input_type") or "document").lower()
        if input_type not in {"query", "document", "passage"}:
            input_type = "document"
        requested = payload.get("model")
        with self.lock:
            embed = self.embed
            if embed is None:
                if self.embed_name is None:
                    raise HttpError(503, "本服务没有配置 embedding 模型（启动时未传 --embed-model）")
                raise HttpError(503, "embedding 模型未启动：请在设置页点「启动」")
            if requested and requested not in {embed.name, embed.path}:
                raise HttpError(400, f"embedding 模型不匹配：请求 {requested}，服务已加载 {embed.name}")
            if dimensions is not None and (dimensions <= 0 or dimensions > embed.dims):
                raise HttpError(400, f"dimensions 必须在 1..{embed.dims} 之间（当前模型原生 {embed.dims} 维）")
            vectors = embed.encode(inputs, dimensions, input_type)
            model_name = embed.name
        return {
            "object": "list",
            "model": model_name,
            "data": [
                {"object": "embedding", "index": index, "embedding": vector}
                for index, vector in enumerate(vectors)
            ],
            "usage": {"prompt_tokens": sum(len(item) for item in inputs), "total_tokens": sum(len(item) for item in inputs)},
        }

    def rerank_payload(self, payload: dict[str, Any]) -> dict[str, Any]:
        query = payload.get("query")
        documents = payload.get("documents", payload.get("texts"))
        if not isinstance(query, str) or query == "":
            raise HttpError(400, "query 不能为空")
        if not isinstance(documents, list) or not all(isinstance(item, str) for item in documents):
            raise HttpError(400, "documents（或 texts）必须是字符串数组")
        if not documents:
            raise HttpError(400, "documents 不能为空")
        top_n = payload.get("top_n")
        return_documents = bool(payload.get("return_documents", False))
        requested = payload.get("model")
        with self.lock:
            rerank = self.rerank
            if rerank is None:
                if self.rerank_name is None:
                    raise HttpError(503, "本服务没有配置 rerank 模型（启动时未传 --rerank-model）")
                raise HttpError(503, "rerank 模型未启动：请在设置页点「启动」")
            if requested and requested not in {rerank.name, rerank.path}:
                raise HttpError(400, f"rerank 模型不匹配：请求 {requested}，服务已加载 {rerank.name}")
            scores = rerank.score(query, documents)
            model_name = rerank.name
        ordered = sorted(range(len(documents)), key=lambda index: scores[index], reverse=True)
        if isinstance(top_n, int) and not isinstance(top_n, bool) and top_n > 0:
            ordered = ordered[:top_n]
        results = []
        for index in ordered:
            item: dict[str, Any] = {"index": index, "relevance_score": scores[index]}
            if return_documents:
                item["document"] = documents[index]
            results.append(item)
        return {
            "model": model_name,
            "results": results,
            "usage": {"prompt_tokens": sum(len(item) for item in documents), "total_tokens": sum(len(item) for item in documents)},
        }


class HttpError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def make_handler(service: Service, allowed_host: str = "127.0.0.1"):
    allowed_host_norm = _normalize_host(allowed_host)

    class Handler(BaseHTTPRequestHandler):
        server_version = "memory-rag-local/1.0"

        def log_message(self, fmt: str, *args: Any) -> None:
            LOG.info("%s - %s", self.address_string(), fmt % args)

        def _send(self, status: int, body: Any) -> None:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            # 不设 CORS 头：插件走宿主 fetch（服务端到服务端），浏览器页面不应能直接驱动
            # 无鉴权的本地模型；需要浏览器调试时请走同源代理。
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self, require_json_ct: bool = False) -> dict[str, Any]:
            if require_json_ct:
                ct = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                if ct != "application/json":
                    raise HttpError(415, "管理接口仅接受 Content-Type: application/json")
            raw_len = self.headers.get("Content-Length")
            if raw_len is None or raw_len.strip() == "":
                return {}
            try:
                length = int(raw_len.strip())
            except ValueError as error:
                raise HttpError(400, f"非法的 Content-Length：{raw_len}") from error
            if length < 0:
                raise HttpError(400, "Content-Length 不能为负数")
            if length == 0:
                return {}
            if length > MAX_BODY_BYTES:
                raise HttpError(413, "请求体过大")
            raw = self.rfile.read(length)
            try:
                value = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                raise HttpError(400, f"请求体不是合法 JSON：{error}") from error
            if not isinstance(value, dict):
                raise HttpError(400, "请求体必须是 JSON 对象")
            return value

        def do_OPTIONS(self) -> None:  # noqa: N802
            # 204 不能带 body，用 200 空对象最小化 CORS 预检的复杂度
            self._send(200, {})

        def _parse_host_header(self) -> tuple[str, int | None] | None:
            host_header = self.headers.get("Host")
            if not host_header:
                return None
            try:
                parsed = urlsplit(f"http://{host_header}")
                if not parsed.hostname:
                    return None
                return _normalize_host(parsed.hostname), parsed.port
            except ValueError:
                return None

        def _host_allowed(self) -> bool:
            """防 DNS Rebinding：所有端点只接受本机（或显式监听主机）的 Host 头。"""
            parsed = self._parse_host_header()
            if parsed is None:
                return False
            hostname, _port = parsed
            return _is_loopback_host(hostname) or (allowed_host_norm not in {"0.0.0.0", "::"} and hostname == allowed_host_norm)

        def _admin_request_allowed(self) -> bool:
            """管理接口只允许同源本机或非浏览器本机请求，阻止跨站与同机跨端口页面驱动。"""
            if not self._host_allowed():
                return False
            fetch_site = self.headers.get("Sec-Fetch-Site")
            if fetch_site is not None and fetch_site not in {"same-origin", "none"}:
                return False
            origin = self.headers.get("Origin")
            if origin is None:
                return True
            host_parsed = self._parse_host_header()
            if host_parsed is None:
                return False
            try:
                origin_url = urlsplit(origin)
                origin_host = _normalize_host(origin_url.hostname or "")
                origin_port = origin_url.port or (443 if origin_url.scheme == "https" else 80)
                host_port = host_parsed[1] or 80
                return _is_loopback_host(origin_host) and origin_host == host_parsed[0] and origin_port == host_port
            except ValueError:
                return False

        def do_GET(self) -> None:  # noqa: N802
            try:
                if not self._host_allowed():
                    raise HttpError(403, "拒绝非法 Host 头")
                route = urlsplit(self.path).path
                if route == "/admin/status":
                    self._send(200, service.health())
                    return
                if route in {"/health", "/healthz"}:
                    self._send(200, service.health())
                    return
                if route in {"/v1/models", "/models"}:
                    self._send(200, {"object": "list", "data": service.models()})
                    return
                if route == "/":
                    self._send(200, {"service": "memory-rag-local", "endpoints": ["/health", "/v1/models", "/v1/embeddings", "/rerank"]})
                    return
                raise HttpError(404, f"未知路径：{route}")
            except HttpError as error:
                self._send(error.status, {"error": {"message": str(error)}})
            except Exception as error:  # noqa: BLE001
                LOG.exception("GET %s 失败", self.path)
                self._send(500, {"error": {"message": str(error)}})

        def do_POST(self) -> None:  # noqa: N802
            try:
                if not self._host_allowed():
                    raise HttpError(403, "拒绝非法 Host 头")
                route = urlsplit(self.path).path
                if route in {"/admin/load", "/admin/unload"}:
                    if not self._admin_request_allowed():
                        raise HttpError(403, "管理接口只允许本机同源请求")
                    payload = self._read_json(require_json_ct=True)
                    target = str(payload.get("target") or "")
                    if route == "/admin/load":
                        service.load(target)
                    else:
                        service.unload(target)
                    self._send(200, service.health())
                    return
                if route not in {"/v1/embeddings", "/embeddings", "/rerank", "/v1/rerank"}:
                    raise HttpError(404, f"未知路径：{route}")
                payload = self._read_json()
                if route in {"/v1/embeddings", "/embeddings"}:
                    self._send(200, service.embeddings(payload))
                else:
                    self._send(200, service.rerank_payload(payload))
            except HttpError as error:
                self._send(error.status, {"error": {"message": str(error)}})
            except Exception as error:  # noqa: BLE001
                LOG.exception("POST %s 失败", self.path)
                self._send(500, {"error": {"message": str(error)}})

    return Handler


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="dsh-memory-rag 本地 Embedding + Rerank 服务")
    parser.add_argument("--embed-model", default=os.environ.get("MEMORY_RAG_EMBED_MODEL", ""), help="embedding 模型目录或仓库 id")
    parser.add_argument("--rerank-model", default=os.environ.get("MEMORY_RAG_RERANK_MODEL", ""), help="rerank 模型目录或仓库 id")
    parser.add_argument("--embed-name", default="", help="对外暴露的 embedding 模型名（默认从目录名推导）")
    parser.add_argument("--rerank-name", default="", help="对外暴露的 rerank 模型名（默认从目录名推导）")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=19191)
    parser.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda"])
    parser.add_argument("--dtype", default="auto", choices=["auto", "float32", "float16", "bfloat16"])
    parser.add_argument("--max-length", type=int, default=0, help="同时覆盖 embed/rerank 的上限（0 = 使用各自默认）")
    parser.add_argument("--embed-max-length", type=int, default=DEFAULT_EMBED_MAX_LENGTH)
    parser.add_argument(
        "--rerank-max-length",
        type=int,
        default=0,
        help="rerank 最大 token 数（0 = 按设备自动选：CUDA 512 / CPU 256）",
    )
    parser.add_argument("--batch-size", type=int, default=DEFAULT_BATCH_SIZE)
    parser.add_argument("--threads", type=int, default=0, help="CPU 线程数（0 = 交给 torch 默认；24 核机器上试 8~12）")
    parser.add_argument("--lazy", action="store_true", help="启动时不加载模型，等 /admin/load 或首次显式加载")
    parser.add_argument("--parent-pid", type=int, default=0, help="父进程 PID；父进程退出时本服务自动退出（0 = 不监控）")
    parser.add_argument("--embed-instruction", default=DEFAULT_INSTRUCTION)
    parser.add_argument("--rerank-instruction", default=DEFAULT_INSTRUCTION)
    parser.add_argument("--log-level", default="INFO", choices=["DEBUG", "INFO", "WARNING", "ERROR"])
    args = parser.parse_args(argv)
    if not args.embed_model and not args.rerank_model:
        parser.error("至少提供 --embed-model 或 --rerank-model 之一")
    return args


def _parent_alive(pid: int) -> bool:
    """跨平台判断父进程是否还活着（插件退出后避免留下孤儿服务）。"""
    if os.name == "nt":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
        kernel32.GetExitCodeProcess.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int
        handle = kernel32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == 259  # STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(int(pid), 0)
        return True
    except OSError:
        return False


def _watch_parent(pid: int) -> None:
    while True:
        time.sleep(3)
        if not _parent_alive(pid):
            LOG.info("父进程 %d 已退出，本地服务跟随退出", pid)
            os._exit(0)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    # Windows 控制台默认 GBK，中文日志会显示成乱码；统一成 UTF-8。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass
    logging.basicConfig(
        level=getattr(logging, args.log_level),
        format="[%(asctime)s] %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )
    if args.threads > 0:
        import torch

        torch.set_num_threads(args.threads)
        LOG.info("CPU 线程数固定为 %d", args.threads)
    device = pick_device(args.device)

    embed_spec = None
    rerank_spec = None
    if args.embed_model:
        embed_spec = {
            "path": args.embed_model,
            "name": model_name_from_path(args.embed_model, args.embed_name or None),
            "device": device,
            "dtype": args.dtype,
            "max_length": args.max_length or args.embed_max_length,
            "instruction": args.embed_instruction,
        }
    rerank_max_length = (
        args.max_length
        or args.rerank_max_length
        or (DEFAULT_RERANK_MAX_LENGTH_CUDA if device == "cuda" else DEFAULT_RERANK_MAX_LENGTH_CPU)
    )
    if args.rerank_model:
        rerank_spec = {
            "path": args.rerank_model,
            "name": model_name_from_path(args.rerank_model, args.rerank_name or None),
            "device": device,
            "dtype": args.dtype,
            "max_length": rerank_max_length,
            "batch_size": args.batch_size,
            "instruction": args.rerank_instruction,
        }

    service = Service(
        embed_factory=(lambda: EmbeddingModel(**embed_spec)) if embed_spec else None,
        rerank_factory=(lambda: RerankerModel(**rerank_spec)) if rerank_spec else None,
        embed_name=embed_spec["name"] if embed_spec else None,
        rerank_name=rerank_spec["name"] if rerank_spec else None,
        embed_path=embed_spec["path"] if embed_spec else None,
        rerank_path=rerank_spec["path"] if rerank_spec else None,
        device=device,
        lazy=args.lazy,
    )
    if not args.lazy:
        try:
            if embed_spec:
                service.load("embed")
            if rerank_spec:
                service.load("rerank")
        except Exception as error:  # noqa: BLE001
            LOG.error("模型加载失败：%s", error)
            return 2

    bind_host = args.host.strip().strip("[]")
    if ":" in bind_host:
        class _IPv6ThreadingHTTPServer(ThreadingHTTPServer):
            address_family = socket.AF_INET6

        server_cls = _IPv6ThreadingHTTPServer
    else:
        server_cls = ThreadingHTTPServer
    server = server_cls((bind_host, args.port), make_handler(service, allowed_host=bind_host))
    server.daemon_threads = True
    if args.parent_pid > 0:
        threading.Thread(target=_watch_parent, args=(args.parent_pid,), daemon=True).start()
    display_host = f"[{bind_host}]" if ":" in bind_host else bind_host
    LOG.info("服务已启动：http://%s:%d（lazy=%s，device=%s）", display_host, args.port, args.lazy, device)
    LOG.info(
        "embedding=%s rerank=%s",
        service.embed.name if service.embed else (service.embed_name or "-"),
        service.rerank.name if service.rerank else (service.rerank_name or "-"),
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        LOG.info("收到 Ctrl-C，正在退出")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
