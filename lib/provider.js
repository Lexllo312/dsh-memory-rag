// input: 当前配置、凭据解析器（keyOf）、fetch 与调用方 AbortSignal
// output: URL 规整、模型目录分类、协作取消信号工具、以及云端/本地 Embedding & Rerank 客户端
// pos: 宿主后端外部模型通信层；修改本文件时同步更新本注释与 lib/README.md

/**
 * 把用户填的 Base URL 规整成「可以安全拼接路径」的根地址。
 * 统一剥掉尾斜杠和已知的兼容面/原生面后缀，避免拼出双斜杠或重复路径导致 404。
 */
export function normalizeBaseUrl(raw) {
  let url = typeof raw === "string" ? raw.trim() : "";
  if (url === "") return "";
  url = url.replace(/\/+$/, "");
  url = url.replace(/\/(compatible-mode\/v1|api\/v1)$/i, "");
  return url.replace(/\/+$/, "");
}

/**
 * 本地服务地址同理：用户可能填 `http://127.0.0.1:19191/` 或带端点后缀。
 * 统一剥掉尾斜杠、完整端点后缀与 /v1（插件自己拼 /v1/embeddings 与 /rerank）。
 */
export function normalizeLocalBaseUrl(raw) {
  let url = typeof raw === "string" ? raw.trim() : "";
  if (url === "") return "";
  url = url.replace(/\/+$/, "");
  url = url.replace(/\/(v1\/embeddings|embeddings|v1\/rerank|rerank)$/i, "");
  url = url.replace(/\/(v1|api\/v1)$/i, "");
  return url.replace(/\/+$/, "");
}

/** 本地服务端点；地址为空时给出可操作的错误，而不是 fetch 一个相对 URL。 */
export function localEndpoint(baseUrl, path) {
  const root = normalizeLocalBaseUrl(baseUrl);
  if (root === "") throw new Error("本地服务地址为空：请在设置页填写，例如 http://127.0.0.1:19191");
  return `${root}${path}`;
}

/** 云端服务端点；地址为空时给出明确提示。 */
export function remoteEndpoint(baseUrl, path) {
  const root = normalizeBaseUrl(baseUrl);
  if (root === "") throw new Error("云端 Base URL 为空：请在设置页填写，例如 https://dashscope.aliyuncs.com");
  return `${root}${path}`;
}

/**
 * 向量空间的唯一标识：远端沿用模型名（与旧 store 兼容），本地加 `local:` 前缀。
 * 这样「云端同名模型」与「本地模型」不会互相误认为同一个向量空间。
 */
export function embedSpace(cfg) {
  const value = cfg ?? {};
  return value.embedProvider === "local"
    ? `local:${String(value.localEmbedModel ?? "")}`
    : String(value.embedModel ?? "");
}

/**
 * 从模型目录里只挑出「向量类」模型，按用途分成 embedding / rerank 两组。
 * rerank 先判，避免混合名被误归进 embedding。
 */
export function classifyModels(rows) {
  const embedding = [];
  const rerank = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String(row?.id ?? "").trim();
    if (id === "") continue;
    const lower = id.toLowerCase();
    if (lower.includes("rerank")) rerank.push(id);
    else if (lower.includes("embed")) embedding.push(id);
  }
  return { embedding: embedding.sort(), rerank: rerank.sort() };
}

export function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} 返回的不是 JSON：${String(text).slice(0, 200)}`);
  }
}

// DSH v0.2.2+ 协作式取消：将调用方 AbortSignal 与超时信号合并，
// 并在取消时原样透传 signal.reason / AbortError（供 dsh-tools 准确归类为 TOOL_ABORTED）。
export function combineSignal(timeoutMs, callerSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, callerSignal]);
  }
  return callerSignal.aborted ? callerSignal : timeoutSignal;
}

export function isAbortError(error, signal) {
  if (signal?.aborted) return true;
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

export function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === "function") signal.throwIfAborted();
  if (signal.reason !== undefined) throw signal.reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  throw error;
}

/** 把不同 rerank 服务的返回形状统一成 [{index, relevance_score}]。 */
function parseRerankResults(json) {
  const raw = json?.output?.results ?? json?.results ?? json;
  if (!Array.isArray(raw)) throw new Error("rerank 返回缺少 results 数组");
  return raw.map((row, position) => ({
    index: Number.isInteger(row?.index) ? row.index : position,
    relevance_score: Number(row?.relevance_score ?? row?.relevanceScore ?? row?.score ?? 0),
  }));
}

export const embedInput = (chunk) => `[${chunk.section}] ${chunk.text}`;

/** 创建与云端 DashScope / 本地 server.py 通信的模型客户端。 */
export function createProviderClient({ getConfig, keyOf }) {
  const providerOf = (value) => (value === "local" ? "local" : "api");
  const providerLabel = (value) => (providerOf(value) === "local" ? "本地" : "云端");
  const timeoutOf = (provider) => (provider === "local" ? Math.max(getConfig().timeoutMs, 120000) : getConfig().timeoutMs);

  async function callEmbed(inputs, override = {}) {
    const cfg = getConfig();
    const provider = providerOf(override.provider ?? cfg.embedProvider);
    const model = override.model ?? (provider === "local" ? cfg.localEmbedModel : cfg.embedModel);
    const dims = override.dims ?? cfg.dims;
    const out = [];
    for (let i = 0; i < inputs.length; i += 10) {
      throwIfAborted(override.signal);
      const batch = inputs.slice(i, i + 10);
      let url;
      let headers;
      let body;
      if (provider === "local") {
        url = localEndpoint(cfg.localBaseUrl, "/v1/embeddings");
        headers = { "Content-Type": "application/json" };
        body = {
          model,
          input: batch,
          dimensions: dims,
          encoding_format: "float",
          // Qwen3-Embedding 的查询侧需要 instruct 前缀；服务端据此区分 query/document。
          input_type: override.inputType ?? "document",
        };
      } else {
        const { value: key } = await keyOf(provider);
        if (!key) {
          throw new Error(`缺少 API key：在设置页填写，或配置环境变量/凭据库条目 ${cfg.apiKeyEnv}`);
        }
        url = remoteEndpoint(cfg.baseUrl, "/compatible-mode/v1/embeddings");
        headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
        body = { model, input: batch, dimensions: dims, encoding_format: "float" };
      }
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: combineSignal(timeoutOf(provider), override.signal),
      });
      if (!response.ok) {
        throw new Error(`${providerLabel(provider)} embedding HTTP ${response.status}：${(await response.text()).slice(0, 300)}`);
      }
      const json = parseJson(await response.text(), "embedding");
      const rows = Array.isArray(json?.data) ? [...json.data].sort((a, b) => a.index - b.index) : [];
      if (rows.length !== batch.length) throw new Error(`embedding 返回条数不符：期望 ${batch.length}，实际 ${rows.length}`);
      for (const row of rows) {
        if (!Array.isArray(row?.embedding) || row.embedding.length === 0) {
          throw new Error("embedding 返回缺少向量数据");
        }
        if (Number.isFinite(dims) && row.embedding.length !== dims) {
          throw new Error(
            `embedding 返回 ${row.embedding.length} 维，与配置的 dims=${dims} 不一致；` +
              `若该模型不支持 dimensions 参数，请把 dims 改成模型原生维度`,
          );
        }
      }
      out.push(...rows.map((r) => r.embedding));
    }
    return out;
  }

  async function callRerank(query, documents, override = {}) {
    throwIfAborted(override.signal);
    const cfg = getConfig();
    const provider = providerOf(override.provider ?? cfg.rerankProvider);
    let url;
    let headers;
    let body;
    if (provider === "local") {
      url = localEndpoint(cfg.localBaseUrl, "/rerank");
      headers = { "Content-Type": "application/json" };
      body = { model: override.model ?? cfg.localRerankModel, query, documents };
    } else {
      const { value: key } = await keyOf(provider);
      if (!key) throw new Error("缺少 API key");
      // 注意：DashScope rerank 不在 OpenAI 兼容面上，必须走原生服务路径。
      url = remoteEndpoint(cfg.baseUrl, "/api/v1/services/rerank/text-rerank/text-rerank");
      headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
      body = {
        model: override.model ?? cfg.rerankModel,
        input: { query, documents },
        parameters: { return_documents: false },
      };
    }
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: combineSignal(timeoutOf(provider), override.signal),
    });
    if (!response.ok) {
      throw new Error(`${providerLabel(provider)} rerank HTTP ${response.status}：${(await response.text()).slice(0, 300)}`);
    }
    const json = parseJson(await response.text(), "rerank");
    return parseRerankResults(json);
  }

  async function embedChunks(chunks, override) {
    const vectors = await callEmbed(chunks.map(embedInput), override);
    return chunks.map((chunk, i) => ({ ...chunk, vec: vectors[i] }));
  }

  /** 连通性测试：真调一次 embedding + 一次 rerank，返回耗时与向量维度。 */
  async function testConnection() {
    const cfg = getConfig();
    const started = Date.now();
    try {
      const [vec] = await callEmbed(["连通性测试"]);
      const embedMs = Date.now() - started;
      const rerankStarted = Date.now();
      const results = await callRerank("连通性测试", ["连通性测试", "无关内容"]);
      const rerankMs = Date.now() - rerankStarted;
      const embedProvider = providerOf(cfg.embedProvider);
      const rerankProvider = providerOf(cfg.rerankProvider);
      return {
        ok: true,
        message:
          `连接正常：embedding ${embedMs} ms（${vec.length} 维 · ${providerLabel(embedProvider)}）` +
          ` · rerank ${rerankMs} ms（${results.length} 条 · ${providerLabel(rerankProvider)}）`,
        embedMs,
        rerankMs,
        dims: vec.length,
        embedProvider,
        rerankProvider,
        keySource: (await keyOf(embedProvider)).source,
        rerankKeySource: (await keyOf(rerankProvider)).source,
      };
    } catch (error) {
      return { ok: false, message: `连接失败：${error?.message ?? error}` };
    }
  }

  async function fetchRemoteModels(cfg) {
    const { value: key } = await keyOf("api");
    if (!key) throw new Error(`缺少 API key：在设置页填写，或配置凭据库条目 ${cfg.apiKeyEnv}`);
    const response = await fetch(remoteEndpoint(cfg.baseUrl, "/compatible-mode/v1/models"), {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!response.ok) throw new Error(`获取模型列表 HTTP ${response.status}：${(await response.text()).slice(0, 300)}`);
    const json = parseJson(await response.text(), "models");
    const rows = Array.isArray(json?.data) ? json.data : [];
    return { rows, total: rows.length };
  }

  async function fetchLocalModels(cfg) {
    const response = await fetch(localEndpoint(cfg.localBaseUrl, "/v1/models"), {
      method: "GET",
      signal: AbortSignal.timeout(timeoutOf("local")),
    });
    if (!response.ok) throw new Error(`本地服务模型列表 HTTP ${response.status}：${(await response.text()).slice(0, 300)}`);
    const json = parseJson(await response.text(), "local models");
    const rows = Array.isArray(json?.data) ? json.data : [];
    return { rows, total: rows.length };
  }

  /** 拉取可用模型目录，只返回向量类；两种后端都在用时合并去重且单侧失败不拖垮另一侧。 */
  async function listModels() {
    const cfg = getConfig();
    const providers = new Set([providerOf(cfg.embedProvider), providerOf(cfg.rerankProvider)]);
    const embedding = [];
    const rerank = [];
    const sources = [];
    const errors = [];
    const byProvider = {};
    let total = 0;
    for (const provider of ["local", "api"]) {
      if (!providers.has(provider)) continue;
      try {
        const { rows, total: count } = provider === "local" ? await fetchLocalModels(cfg) : await fetchRemoteModels(cfg);
        const picked = classifyModels(rows);
        byProvider[provider] = { embedding: picked.embedding, rerank: picked.rerank, total: count };
        for (const id of picked.embedding) if (!embedding.includes(id)) embedding.push(id);
        for (const id of picked.rerank) if (!rerank.includes(id)) rerank.push(id);
        total += count;
        sources.push(provider);
      } catch (error) {
        errors.push(`${providerLabel(provider)}：${error?.message ?? error}`);
      }
    }
    if (sources.length === 0) throw new Error(errors.join("；") || "没有可用的模型后端");
    return {
      embedding: embedding.sort(),
      rerank: rerank.sort(),
      total,
      sources,
      byProvider,
      errors,
      fetchedAt: Date.now(),
    };
  }

  return {
    providerOf,
    providerLabel,
    timeoutOf,
    callEmbed,
    callRerank,
    embedInput,
    embedChunks,
    testConnection,
    listModels,
  };
}
