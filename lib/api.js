// input: Cordis webServer/webStartup 与宿主注入的 deps（config / settings / store / retriever / localControl / credentials）
// output: 同源管理面 HTTP 路由 /memory-rag/api/*（含信任栅栏、字段校验与 5xx 脱敏）
// pos: 宿主与设置页之间的后端 API 守门层；修改本文件时同步更新本注释与 lib/README.md
const MAX_BODY_BYTES = 1 << 20;
const MAX_URL_LEN = 1024;
const MAX_MODEL_LEN = 256;
const MAX_PATH_LEN = 1024;
const MAX_QUERY_LEN = 4000;
const MAX_KEY_LEN = 4096;

function header(headers, name) {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

function parseAuthority(authority) {
  try {
    return new URL(`http://${authority}`);
  } catch {
    return undefined;
  }
}

function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = hostname.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function isTrustedRequest(request, trustedHosts) {
  const host = header(request.headers, "host");
  if (host === undefined) return false;
  const hostUrl = parseAuthority(host);
  if (hostUrl === undefined) return false;
  const loopback = isLoopbackHostname(hostUrl.hostname);
  const trusted = (trustedHosts || []).some((entry) => {
    const entryUrl = parseAuthority(entry);
    return entryUrl !== undefined && entryUrl.host === hostUrl.host;
  });
  if (!loopback && !trusted) return false;
  if (header(request.headers, "sec-fetch-site") === "cross-site") return false;
  const origin = header(request.headers, "origin");
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) throw httpError(400, "bad-request", "request body too large");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, "bad-request", "request body is not valid JSON");
  }
}

function httpError(status, code, message, expose = true) {
  return Object.assign(new Error(message), { status, code, expose });
}

function localTarget(payload) {
  const target = String(payload?.target ?? "").trim();
  if (target !== "embed" && target !== "rerank") {
    throw httpError(400, "bad-request", 'target 必须是 "embed" 或 "rerank"');
  }
  return target;
}

function validateHttpUrl(field, raw) {
  if (typeof raw !== "string") throw httpError(400, "bad-request", `${field} 必须是字符串`);
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (trimmed.length > MAX_URL_LEN) throw httpError(400, "bad-request", `${field} 长度不能超过 ${MAX_URL_LEN} 字符`);
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw httpError(400, "bad-request", `${field} 不是合法 URL：${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw httpError(400, "bad-request", `${field} 仅支持 http:// 或 https://`);
  }
  return trimmed;
}

const FIELD_VALIDATORS = {
  enabled: (v) => {
    if (typeof v !== "boolean") throw httpError(400, "bad-request", "enabled 必须是布尔值");
    return v;
  },
  localAutoStart: (v) => {
    if (typeof v !== "boolean") throw httpError(400, "bad-request", "localAutoStart 必须是布尔值");
    return v;
  },
  embedProvider: (v) => {
    if (v !== "api" && v !== "local") throw httpError(400, "bad-request", 'embedProvider 必须是 "api" 或 "local"');
    return v;
  },
  rerankProvider: (v) => {
    if (v !== "api" && v !== "local") throw httpError(400, "bad-request", 'rerankProvider 必须是 "api" 或 "local"');
    return v;
  },
  localDevice: (v) => {
    if (v !== "auto" && v !== "cpu" && v !== "cuda") {
      throw httpError(400, "bad-request", 'localDevice 必须是 "auto"、"cpu" 或 "cuda"');
    }
    return v;
  },
  baseUrl: (v) => validateHttpUrl("baseUrl", v),
  localBaseUrl: (v) => validateHttpUrl("localBaseUrl", v),
  embedModel: (v) => validateString("embedModel", v, MAX_MODEL_LEN),
  rerankModel: (v) => validateString("rerankModel", v, MAX_MODEL_LEN),
  localEmbedModel: (v) => validateString("localEmbedModel", v, MAX_MODEL_LEN),
  localRerankModel: (v) => validateString("localRerankModel", v, MAX_MODEL_LEN),
  localEmbedPath: (v) => validateString("localEmbedPath", v, MAX_PATH_LEN),
  localRerankPath: (v) => validateString("localRerankPath", v, MAX_PATH_LEN),
  dims: (v) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 8192) {
      throw httpError(400, "bad-request", "dims 必须是 1~8192 之间的整数");
    }
    return v;
  },
  recallK: (v) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 500) {
      throw httpError(400, "bad-request", "recallK 必须是 1~500 之间的整数");
    }
    return v;
  },
  injectK: (v) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 100) {
      throw httpError(400, "bad-request", "injectK 必须是 1~100 之间的整数");
    }
    return v;
  },
  minScore: (v) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw httpError(400, "bad-request", "minScore 必须是 0~1 之间的数值");
    }
    return v;
  },
};

function validateString(field, value, maxLen = MAX_PATH_LEN) {
  if (typeof value !== "string") throw httpError(400, "bad-request", `${field} 必须是字符串`);
  const trimmed = value.trim();
  if (trimmed.length > maxLen) throw httpError(400, "bad-request", `${field} 长度不能超过 ${maxLen} 字符`);
  return trimmed;
}

function validateField(key, value) {
  const validator = FIELD_VALIDATORS[key];
  if (!validator) throw httpError(400, "bad-request", `字段 "${key}" 不可通过页面修改`);
  return validator(value);
}

function writeJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/**
 * @param {{ ctx: object, deps: object }} options
 *   deps = { getConfig, store, retrieve, testConnection, rebuildIndex, describeApiKey, writeApiKey, clearApiKey }
 */
export function registerApi({ ctx, deps }) {
  const PREFIX = "/memory-rag/api/";

  // webStartup 不在 inject 名单里，直接 `ctx.webStartup` 会抛「cannot get property
  // without inject」，被宿主 webserver 的 catch 兜成 400 空响应（实测就是这个症状：
  // 所有 /memory-rag/api/* 一律 400 且 body 为空）。走 ctx.get() 读可选服务，
  // 拿不到时按空信任清单处理 —— loopback 仍然放行。
  const trustedHosts = () => {
    try {
      const startup = typeof ctx.get === "function" ? ctx.get("webStartup") : undefined;
      return startup?.trustedHosts ?? [];
    } catch {
      return [];
    }
  };

  const register = () =>
    ctx.webServer.register({
      kind: "prefix",
      path: "/memory-rag/api",
      handler: async (req, res) => {
        if (!isTrustedRequest(req, trustedHosts())) {
          writeJson(res, 403, { ok: false, error: { code: "forbidden", message: "forbidden" } });
          return;
        }
        if (req.method !== "POST") {
          writeJson(res, 405, { ok: false, error: { code: "method-error", message: "method not allowed" } });
          return;
        }
        const pathname = new URL(req.url ?? "/", "http://dsh.internal").pathname;
        const action = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) : "";
        if (action === "" || action.includes("/")) {
          writeJson(res, 404, { ok: false, error: { code: "not-found", message: `unknown memory-rag API "${action}"` } });
          return;
        }
        try {
          const payload = await readJsonBody(req);
          const value = await dispatch(action, payload);
          writeJson(res, 200, { ok: true, value });
        } catch (error) {
          const status = Number.isInteger(error?.status) ? error.status : 500;
          const expose = status < 500 || error?.expose === true;
          if (!expose) {
            console.error(`[memory-rag] API "${action}" failed:`, error);
          }
          writeJson(res, status, {
            ok: false,
            error: {
              code: expose ? (error?.code ?? "internal") : "internal",
              message: expose
                ? (error instanceof Error ? error.message : String(error))
                : "服务器内部错误，请查看宿主日志",
            },
          });
        }
      },
    });

  // ctx.effect 让 route 随插件卸载一起撤掉；没有 effect 的宿主（或测试夹具）直接注册。
  if (typeof ctx.effect === "function") {
    ctx.effect(() => register(), "memory-rag: /memory-rag/api routes");
  } else {
    register();
  }

  async function dispatch(action, payload) {
    switch (action) {
      // 页面首屏：配置快照 + key 状态 + 库状态。永不返回 key 值。
      // config 只放允许 settings.update 回写的字段，保持「原样回写不 400」的不变量；
      // 安全只读项单独放 readonly。
      case "status": {
        const cfg = deps.getConfig();
        return {
          config: {
            enabled: cfg.enabled,
            embedProvider: cfg.embedProvider,
            rerankProvider: cfg.rerankProvider,
            localBaseUrl: cfg.localBaseUrl,
            localEmbedModel: cfg.localEmbedModel,
            localRerankModel: cfg.localRerankModel,
            localEmbedPath: cfg.localEmbedPath,
            localRerankPath: cfg.localRerankPath,
            localDevice: cfg.localDevice,
            localAutoStart: cfg.localAutoStart,
            baseUrl: cfg.baseUrl,
            embedModel: cfg.embedModel,
            rerankModel: cfg.rerankModel,
            dims: cfg.dims,
            recallK: cfg.recallK,
            injectK: cfg.injectK,
            minScore: cfg.minScore,
          },
          readonly: {
            apiKeyRef: cfg.apiKeyRef,
            localPython: cfg.localPython,
          },
          key: await deps.describeApiKey(),
          store: await deps.storeStats(),
        };
      }
      // 保存 volatile 配置字段（走宿主 settings.replace，真正落 profile patch）。
      case "settings.update": {
        const section = payload?.section;
        if (section === null || typeof section !== "object" || Array.isArray(section)) {
          throw httpError(400, "bad-request", "section must be a plain object");
        }
        const allowed = new Set([
          "enabled",
          "embedProvider",
          "rerankProvider",
          "localBaseUrl",
          "localEmbedModel",
          "localRerankModel",
          "localEmbedPath",
          "localRerankPath",
          "localDevice",
          "localAutoStart",
          "baseUrl",
          "embedModel",
          "rerankModel",
          "dims",
          "recallK",
          "injectK",
          "minScore",
        ]);
        const patch = {};
        for (const [key, value] of Object.entries(section)) {
          if (!allowed.has(key)) throw httpError(400, "bad-request", `字段 "${key}" 不可通过页面修改`);
          patch[key] = validateField(key, value);
        }
        const revision = typeof payload?.expectedRevision === "number" ? payload.expectedRevision : undefined;
        const face = deps.getSettingsFace();
        if (!face) throw httpError(503, "settings-rejected", "settings 服务未挂载");
        // 改模型或维度会让已有向量失效，必须由调用方显式带上 rebuild 才重建
        const next = await face.replace(patch, revision);
        return next;
      }
      // 保存 key（只进不出）。
      case "key.write": {
        const value = String(payload?.value ?? "");
        if (value.length > MAX_KEY_LEN) throw httpError(400, "bad-request", `key 长度不能超过 ${MAX_KEY_LEN} 字符`);
        return deps.writeApiKey(value);
      }
      case "key.clear": {
        return deps.clearApiKey();
      }
      // 连通性测试：真调一次 embedding + 一次 rerank。
      case "test": {
        return deps.testConnection();
      }
      // 拉取可用模型目录：只返回 embedding / rerank 两类（宿主侧过滤，见 classifyModels）。
      case "models": {
        try {
          return await deps.listModels();
        } catch (error) {
          throw httpError(502, "upstream-error", error instanceof Error ? error.message : String(error));
        }
      }
      // 重建索引：全量重算后原子替换。
      case "rebuild": {
        return deps.rebuildIndex();
      }
      // 检索预览：让用户在页面里直接试一句话，看会注入哪些记忆。
      case "search": {
        const query = String(payload?.query ?? "").trim();
        if (query === "") throw httpError(400, "bad-request", "query 不能为空");
        if (query.length > MAX_QUERY_LEN) throw httpError(400, "bad-request", `query 长度不能超过 ${MAX_QUERY_LEN} 字符`);
        const limit = Number.isFinite(payload?.limit) ? Math.max(1, Math.min(30, Math.trunc(payload.limit))) : 5;
        let hits;
        try {
          hits = await deps.retrieve(query, limit, {
            since: payload?.since,
            until: payload?.until,
            includeSuperseded: payload?.includeSuperseded === true,
          });
        } catch (error) {
          if (/无效日期/.test(String(error?.message ?? ""))) {
            throw httpError(400, "bad-request", String(error.message));
          }
          throw httpError(502, "upstream-error", error instanceof Error ? error.message : String(error));
        }
        return {
          hits: hits.map((h) => ({
            id: h.id,
            section: h.section,
            text: h.text,
            score: h.score,
            stage: h.stage,
            matchedBy: h.matchedBy || [],
            createdAt: h.createdAt ?? null,
            updatedAt: h.updatedAt ?? null,
            eventAt: h.eventAt ?? null,
            sourceSessionId: h.sourceSessionId ?? null,
            tags: h.tags || [],
            status: h.status || "active",
            revision: h.revision || 1,
          })),
        };
      }
      // 本地模型生命周期：状态只读；start/stop 只接受 embed / rerank。
      case "local.status": {
        return deps.localStatus();
      }
      case "local.start": {
        try {
          return await deps.localStart(localTarget(payload));
        } catch (error) {
          if (Number.isInteger(error?.status)) throw error;
          throw httpError(502, "local-error", error instanceof Error ? error.message : String(error));
        }
      }
      case "local.stop": {
        try {
          return await deps.localStop(localTarget(payload));
        } catch (error) {
          if (Number.isInteger(error?.status)) throw error;
          throw httpError(502, "local-error", error instanceof Error ? error.message : String(error));
        }
      }
      default:
        throw httpError(404, "not-found", `unknown memory-rag API "${action}"`);
    }
  }
}
