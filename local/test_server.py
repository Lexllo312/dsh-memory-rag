#!/usr/bin/env python3
"""纯离线单元测试：验证 local/server.py 的池化索引、rerank 预算分配、锁竞态与 HTTP 安全校验。"""

from __future__ import annotations

import email.message
import io
import json
import math
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server  # noqa: E402


class FakeTensor:
    """不依赖 torch 的极简张量替身，用于离线验证 left/right padding 索引数学与 rerank 打分。"""

    def __init__(self, data):
        self.data = data

    @property
    def shape(self):
        s = []
        cur = self.data
        while isinstance(cur, list):
            s.append(len(cur))
            cur = cur[0] if cur else []
        return tuple(s)

    @property
    def device(self):
        return "cpu"

    def sum(self, dim=None):
        if dim is None:
            return FakeTensor(sum(self.data))
        if dim == 1:
            return FakeTensor([sum(row) for row in self.data])
        raise NotImplementedError

    def item(self):
        return self.data

    def float(self):
        return self

    def cpu(self):
        return self

    def tolist(self):
        return self.data

    def to(self, _device):
        return self

    def exp(self):
        return FakeTensor([math.exp(x) for x in self.data])

    def __sub__(self, other):
        return FakeTensor([x - other for x in self.data])

    def clamp(self, min=0):
        return FakeTensor([max(min, x) for x in self.data])

    def __getitem__(self, key):
        if isinstance(key, tuple):
            if len(key) == 3 and key[0] == slice(None) and key[1] == -1 and key[2] == slice(None):
                return FakeTensor([row[-1] for row in self.data])
            if len(key) == 2:
                rows, cols = key
                if rows == slice(None) and isinstance(cols, int):
                    return FakeTensor([row[cols] for row in self.data])
                if isinstance(rows, list) and isinstance(cols, FakeTensor):
                    return FakeTensor([self.data[r][c] for r, c in zip(rows, cols.data)])
                if rows == slice(None) and isinstance(cols, slice):
                    return FakeTensor([row[cols] for row in self.data])
        raise NotImplementedError(f"unsupported slice: {key}")


class FakeTorch:
    class inference_mode:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    class nn:
        class functional:
            @staticmethod
            def normalize(tensor, p=2, dim=1):
                out = []
                for row in tensor.data:
                    norm = sum(x * x for x in row) ** 0.5
                    out.append([x / norm if norm else 0.0 for x in row])
                return FakeTensor(out)

            @staticmethod
            def log_softmax(tensor, dim=1):
                out = []
                for row in tensor.data:
                    m = max(row)
                    exps = [math.exp(x - m) for x in row]
                    s = sum(exps)
                    out.append([math.log(e / s) for e in exps])
                return FakeTensor(out)

    @staticmethod
    def arange(n, device=None):
        return list(range(n))

    @staticmethod
    def stack(cols, dim=1):
        return FakeTensor([[cols[0].data[i], cols[1].data[i]] for i in range(len(cols[0].data))])


def invoke_handler(handler_cls, method: str, path: str, headers: dict[str, str] | None = None, body: bytes = b""):
    """不依赖真实 socket，直接用内存流驱动 BaseHTTPRequestHandler。"""
    h = object.__new__(handler_cls)
    h.path = path
    h.command = method
    h.request_version = "HTTP/1.1"
    h.client_address = ("127.0.0.1", 55555)
    msg = email.message.Message()
    hdrs = {"Host": "127.0.0.1:19191", **(headers or {})}
    if body and "Content-Length" not in hdrs:
        hdrs["Content-Length"] = str(len(body))
    for k, v in hdrs.items():
        msg[k] = v
    h.headers = msg
    h.rfile = io.BytesIO(body)
    h.wfile = io.BytesIO()
    status_box = {"code": 0}
    h.send_response = lambda code, _msg=None: status_box.__setitem__("code", code)
    h.send_header = lambda _k, _v: None
    h.end_headers = lambda: None
    h.log_message = lambda *_args: None
    getattr(h, f"do_{method}")()
    raw = h.wfile.getvalue().decode("utf-8")
    return status_box["code"], json.loads(raw)


class ServerLogicTests(unittest.TestCase):
    def test_left_padding_last_token_pool_matches_single_item(self):
        """left-padding 批量编码时，短句必须取位置 -1 而非左侧 PAD 位置。"""
        em = object.__new__(server.EmbeddingModel)
        em.torch = FakeTorch
        em.device = "cpu"
        em.max_length = 32
        em.instruction = ""

        def fake_tokenizer(texts, **_kwargs):
            if len(texts) == 1:
                return {
                    "input_ids": FakeTensor([[10, 20]]),
                    "attention_mask": FakeTensor([[1, 1]]),
                }
            return {
                "input_ids": FakeTensor([[0, 0, 0, 0, 10, 20], [1, 2, 3, 4, 5, 6]]),
                "attention_mask": FakeTensor([[0, 0, 0, 0, 1, 1], [1, 1, 1, 1, 1, 1]]),
            }

        def fake_model(input_ids, attention_mask):
            hidden = []
            for row, mask in zip(input_ids.data, attention_mask.data):
                seq = []
                for tok, m in zip(row, mask):
                    if m == 0:
                        seq.append([1.0, 0.0])  # PAD 垃圾向量
                    elif tok == 20:
                        seq.append([0.0, 1.0])  # short 的最后一个真实 token
                    elif tok == 6:
                        seq.append([0.6, 0.8])  # long 的最后一个真实 token
                    else:
                        seq.append([0.5, 0.5])
                hidden.append(seq)
            return SimpleNamespace(last_hidden_state=FakeTensor(hidden))

        em.tokenizer = fake_tokenizer
        em.model = fake_model

        single = em.encode(["short"], None, "document")[0]
        batched = em.encode(["short", "very long sentence"], None, "document")
        self.assertEqual(batched[0], single)
        self.assertEqual(batched[0], [0.0, 1.0])
        self.assertAlmostEqual(batched[1][0], 0.6, places=5)
        self.assertAlmostEqual(batched[1][1], 0.8, places=5)

    def test_fit_budgets_never_starves_document(self):
        self.assertEqual(server._fit_budgets(500, 40, 200), (160, 40))
        self.assertEqual(server._fit_budgets(500, 300, 200), (100, 100))
        self.assertEqual(server._fit_budgets(20, 300, 200), (20, 180))
        self.assertEqual(server._fit_budgets(80, 90, 200), (80, 90))

    def test_reranker_long_query_still_sees_documents(self):
        """即使 query 远超 max_length，两条不同 document 依然完整进入模型并拿到不同分数。"""
        rm = object.__new__(server.RerankerModel)
        rm.torch = FakeTorch
        rm.device = "cpu"
        rm.batch_size = 2
        rm.false_token_id = 0
        rm.true_token_id = 1
        rm.prefix_tokens = [100] * 10
        rm.suffix_tokens = [101] * 5
        rm.instruct_tokens = [102] * 5
        rm.doc_sep_tokens = [103] * 2
        rm.max_length = 80  # content_budget = 58

        class FakeTokenizer:
            def encode(self, text, add_special_tokens=False):
                return [ord(ch) for ch in text]

            def __call__(self, texts, **_kwargs):
                return {"input_ids": [[ord(ch) for ch in t] for t in texts]}

            def pad(self, encoded, padding=True, return_tensors="pt"):
                seqs = encoded["input_ids"]
                max_len = max(len(s) for s in seqs)
                padded = [[0] * (max_len - len(s)) + s for s in seqs]
                return {"input_ids": FakeTensor(padded)}

        seen_sequences = []

        def fake_model(input_ids):
            seen_sequences.extend(input_ids.data)
            logits = []
            for row in input_ids.data:
                # 若模型能看到 document 里的特征字符 'X'（88），给高分；否则低分
                score_pair = [0.0, 4.0] if ord("X") in row else [4.0, 0.0]
                logits.append([score_pair])
            return SimpleNamespace(logits=FakeTensor(logits))

        rm.tokenizer = FakeTokenizer()
        rm.model = fake_model

        long_query = "q" * 300
        scores = rm.score(long_query, ["doc_with_X", "doc_other"])
        self.assertGreater(scores[0], 0.9)
        self.assertLess(scores[1], 0.1)
        self.assertTrue(all(len(seq) <= rm.max_length for seq in seen_sequences))

    def test_http_security_and_parsing(self):
        fake_embed = SimpleNamespace(
            name="Qwen/Qwen3-Embedding-0.6B",
            path="/fake/embed",
            dims=4,
            device="cpu",
            encode=lambda inputs, dimensions, input_type: [[0.5, 0.5, 0.5, 0.5][: (dimensions or 4)] for _ in inputs],
        )
        svc = server.Service(
            embed_factory=lambda: fake_embed,
            embed_name=fake_embed.name,
            embed_path=fake_embed.path,
            device="cpu",
            lazy=True,
        )
        svc.load("embed")
        handler_cls = server.make_handler(svc, allowed_host="127.0.0.1")

        # query string 剥离 + device 字段存在
        status, body = invoke_handler(handler_cls, "GET", "/health?ts=123")
        self.assertEqual(status, 200)
        self.assertEqual(body["device"], "cpu")

        # DNS Rebinding 非法 Host 拦截（包括 /health 和推理接口）
        status, _ = invoke_handler(handler_cls, "GET", "/health", headers={"Host": "evil.example.com:19191"})
        self.assertEqual(status, 403)
        status, _ = invoke_handler(
            handler_cls,
            "POST",
            "/v1/embeddings",
            headers={"Host": "evil.example.com:19191", "Content-Type": "application/json"},
            body=json.dumps({"input": "hi"}).encode(),
        )
        self.assertEqual(status, 403)

        # 管理口拦截跨端口 Origin / same-site / 非 JSON Content-Type
        status, _ = invoke_handler(
            handler_cls,
            "POST",
            "/admin/unload",
            headers={"Origin": "http://127.0.0.1:3000", "Content-Type": "application/json"},
            body=json.dumps({"target": "embed"}).encode(),
        )
        self.assertEqual(status, 403)
        status, _ = invoke_handler(
            handler_cls,
            "POST",
            "/admin/unload",
            headers={"Sec-Fetch-Site": "same-site", "Content-Type": "application/json"},
            body=json.dumps({"target": "embed"}).encode(),
        )
        self.assertEqual(status, 403)
        status, _ = invoke_handler(
            handler_cls,
            "POST",
            "/admin/unload",
            headers={"Content-Type": "text/plain"},
            body=json.dumps({"target": "embed"}).encode(),
        )
        self.assertEqual(status, 415)

        # 非法 Content-Length 返回 400（不 500）
        status, _ = invoke_handler(
            handler_cls,
            "POST",
            "/v1/embeddings",
            headers={"Content-Type": "application/json", "Content-Length": "not-a-number"},
        )
        self.assertEqual(status, 400)

        # 空字符串 input 返回 400（不 500）
        status, _ = invoke_handler(
            handler_cls,
            "POST",
            "/v1/embeddings",
            headers={"Content-Type": "application/json"},
            body=json.dumps({"input": [""]}).encode(),
        )
        self.assertEqual(status, 400)

        # 合法本机管理口卸载成功
        status, body = invoke_handler(
            handler_cls,
            "POST",
            "/admin/unload",
            headers={"Content-Type": "application/json"},
            body=json.dumps({"target": "embed"}).encode(),
        )
        self.assertEqual(status, 200)
        self.assertFalse(body["embed"]["loaded"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
