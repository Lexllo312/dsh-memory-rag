// 本地推理服务的生命周期控制。
//
// 职责只有四件事：
//   1. 按需启动 local/server.py（--lazy，模型由 /admin/load 单独加载）
//   2. 调 /admin/load、/admin/unload 控制单个模型
//   3. 把 /health 归一成设置页可用的状态
//   4. DSH 退出或插件卸载时结束子进程
//
// 不在业务请求里偷偷加载模型：「断开」必须保持断开，否则按钮没有意义。
import { execFile, execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_PATH = fileURLToPath(new URL("../local/server.py", import.meta.url));
const PLUGIN_ROOT = dirname(dirname(SERVER_PATH));
const DSH_HOME = process.env.DSH_HOME || join(homedir(), ".dsh");
const LOG_PATH = join(DSH_HOME, "memory-rag", "local-server.log");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isLoopback(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function slotOf(value) {
  if (!value || typeof value !== "object") return null;
  return {
    model: typeof value.model === "string" ? value.model : "",
    path: typeof value.path === "string" ? value.path : "",
    // 旧版 server 没有 loaded 字段；有 model 就说明已加载。
    loaded: value.loaded === undefined ? Boolean(value.model) : value.loaded === true,
    dims: Number.isFinite(value.dims) ? value.dims : null,
    device: typeof value.device === "string" ? value.device : null,
  };
}

function statusOf(health) {
  return {
    reachable: Boolean(health?.reachable),
    managed: Boolean(health?.managed),
    pid: Number.isInteger(health?.pid) ? health.pid : null,
    lazy: health?.lazy === true,
    error: typeof health?.error === "string" ? health.error : null,
    embed: slotOf(health?.embed),
    rerank: slotOf(health?.rerank),
  };
}

export function createLocalControl({ getConfig, normalizeBaseUrl }) {
  let child = null;
  let starting = null;
  let disposed = false;
  let lastError = null;
  // venv 的 python.exe 是启动器，child.pid 可能不是真正的 server 进程；
  // 记下 /health 返回的 PID，dispose 时按进程树杀，避免留下孤儿。
  let managedPid = null;
  // 记录本次由插件拉起的启动参数快照；用户改了路径/设备/模型名后可感知并重启托管服务。
  let managedSpec = null;

  const config = () => getConfig() || {};
  const isManaged = () => Boolean((child && child.exitCode === null) || managedPid !== null);

  function baseUrl() {
    return normalizeBaseUrl(config().localBaseUrl || "http://127.0.0.1:19191");
  }

  function resolvePython() {
    const configured = String(config().localPython || "").trim();
    if (configured) return configured;
    if (process.env.MEMORY_RAG_PYTHON) return process.env.MEMORY_RAG_PYTHON;
    const venv =
      process.platform === "win32"
        ? join(PLUGIN_ROOT, "local", ".venv", "Scripts", "python.exe")
        : join(PLUGIN_ROOT, "local", ".venv", "bin", "python");
    return existsSync(venv) ? venv : process.platform === "win32" ? "python" : "python3";
  }

  function desiredSpec() {
    const cfg = config();
    return {
      baseUrl: baseUrl(),
      python: resolvePython(),
      device: ["auto", "cpu", "cuda"].includes(cfg.localDevice) ? cfg.localDevice : "auto",
      embedModel: String(cfg.localEmbedPath || cfg.localEmbedModel || ""),
      embedName: String(cfg.localEmbedModel || ""),
      rerankModel: String(cfg.localRerankPath || cfg.localRerankModel || ""),
      rerankName: String(cfg.localRerankModel || ""),
    };
  }

  function specMatches(a, b) {
    if (!a || !b) return false;
    return (
      a.baseUrl === b.baseUrl &&
      a.python === b.python &&
      a.device === b.device &&
      a.embedModel === b.embedModel &&
      a.embedName === b.embedName &&
      a.rerankModel === b.rerankModel &&
      a.rerankName === b.rerankName
    );
  }

  function killProcess(targetPid, proc, { sync = false } = {}) {
    if (!targetPid) return;
    if (process.platform === "win32") {
      // venv 的 python.exe 是启动器，可能再拉起真正的 python；只 kill 启动器会留孤儿。
      if (sync) {
        try {
          execFileSync("taskkill", ["/PID", String(targetPid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 2500,
          });
        } catch {
          // 进程可能已退出
        }
      } else {
        execFile("taskkill", ["/PID", String(targetPid), "/T", "/F"], { windowsHide: true }, () => {});
      }
      return;
    }
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
    } else {
      try {
        process.kill(targetPid, "SIGTERM");
      } catch {
        // 已经退出
      }
    }
  }

  async function stopManagedProcess() {
    const currentChild = child;
    const targetPid = managedPid ?? currentChild?.pid;
    child = null;
    managedPid = null;
    managedSpec = null;
    if (!targetPid) return;
    killProcess(targetPid, currentChild);
    for (let i = 0; i < 20; i++) {
      await sleep(150);
      const probe = await health(400);
      if (!probe.reachable) return;
    }
  }

  function logTail() {
    try {
      const text = readFileSync(LOG_PATH, "utf8");
      return text.slice(-1200).trim();
    } catch {
      return "";
    }
  }

  async function health(timeoutMs = 1200) {
    const started = Date.now();
    try {
      const response = await fetch(`${baseUrl()}/health`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return { reachable: false, error: `HTTP ${response.status}` };
      const body = await response.json();
      if (body?.service !== "memory-rag-local") {
        return { reachable: false, error: "端口被其他服务占用，不是 memory-rag-local" };
      }
      return {
        ...body,
        reachable: true,
        managed: isManaged(),
      };
    } catch (error) {
      return { reachable: false, error: String(error?.message ?? error), elapsedMs: Date.now() - started };
    }
  }

  async function postAdmin(action, target, timeoutMs) {
    const response = await fetch(`${baseUrl()}/admin/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // 下面统一按 HTTP 错误处理
    }
    if (!response.ok) {
      throw new Error(body?.error?.message || `本地服务 HTTP ${response.status}：${text.slice(0, 300)}`);
    }
    return { ...body, reachable: true, managed: isManaged() };
  }

  async function ensureStarted() {
    if (disposed) throw new Error("插件已卸载，不能启动本地服务");
    const want = desiredSpec();
    // 只有插件自己托管的子进程在配置变更时才自动重启；外部手动起的服务不代劳。
    if (managedSpec && isManaged() && !specMatches(managedSpec, want)) {
      await stopManagedProcess();
    }
    const current = await health();
    if (current.reachable) return current;
    if (starting) return starting;

    starting = (async () => {
      const cfg = config();
      const spec = desiredSpec();
      let url;
      try {
        url = new URL(spec.baseUrl);
      } catch {
        throw new Error(`本地服务地址不合法：${cfg.localBaseUrl || "(空)"}`);
      }
      if (!isLoopback(url.hostname)) {
        throw new Error("自动启动只支持本机地址（127.0.0.1 / localhost）");
      }
      const bindHost = url.hostname.replace(/^\[|\]$/g, "");
      const port = url.port || (url.protocol === "https:" ? "443" : "80");
      const argv = [
        SERVER_PATH,
        "--host",
        bindHost,
        "--port",
        port,
        "--device",
        spec.device,
        "--lazy",
        "--parent-pid",
        String(process.pid),
      ];
      if (spec.embedModel) {
        argv.push("--embed-model", spec.embedModel);
        if (spec.embedName) argv.push("--embed-name", spec.embedName);
      }
      if (spec.rerankModel) {
        argv.push("--rerank-model", spec.rerankModel);
        if (spec.rerankName) argv.push("--rerank-name", spec.rerankName);
      }

      mkdirSync(dirname(LOG_PATH), { recursive: true });
      const fd = openSync(LOG_PATH, "w");
      let spawned;
      try {
        spawned = spawn(spec.python, argv, {
          cwd: PLUGIN_ROOT,
          stdio: ["ignore", fd, fd],
          windowsHide: true,
          env: { ...process.env, PYTHONUTF8: "1" },
        });
      } finally {
        closeSync(fd);
      }
      child = spawned;
      managedSpec = spec;
      lastError = null;
      spawned.once("error", (error) => {
        if (child !== spawned) return;
        lastError = String(error?.message ?? error);
        child = null;
        managedPid = null;
        managedSpec = null;
      });
      spawned.once("exit", (code, signal) => {
        if (child !== spawned) return;
        if (code !== 0 && code !== null) lastError = `本地服务退出：code=${code} signal=${signal || "-"}`;
        child = null;
        managedPid = null;
        managedSpec = null;
      });

      // lazy 启动只加载 Python 依赖，正常 1~3 秒；给足 20 秒冷启动时间。
      for (let i = 0; i < 80; i++) {
        if (disposed) {
          killProcess(managedPid ?? spawned.pid, spawned);
          throw new Error("插件已卸载，中止启动本地服务");
        }
        await sleep(250);
        if (disposed) {
          killProcess(managedPid ?? spawned.pid, spawned);
          throw new Error("插件已卸载，中止启动本地服务");
        }
        const next = await health(700);
        if (next.reachable) {
          if (disposed) {
            killProcess(Number.isInteger(next.pid) ? next.pid : spawned.pid, spawned);
            throw new Error("插件已卸载，中止启动本地服务");
          }
          managedPid = Number.isInteger(next.pid) ? next.pid : null;
          return { ...next, managed: true };
        }
        if (child !== spawned) break;
      }
      killProcess(managedPid ?? spawned.pid, spawned);
      if (child === spawned) {
        child = null;
        managedPid = null;
        managedSpec = null;
      }
      const tail = logTail();
      throw new Error(`本地服务启动失败${lastError ? "：" + lastError : ""}${tail ? "\n" + tail : ""}`);
    })();

    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  async function status() {
    const current = await health();
    return statusOf({
      ...current,
      managed: isManaged(),
    });
  }

  async function start(target) {
    if (target !== "embed" && target !== "rerank") throw new Error("target 必须是 embed 或 rerank");
    let current = await ensureStarted();
    const slot = target === "embed" ? current.embed : current.rerank;
    if (slot?.loaded) return statusOf({ ...current, managed: isManaged() });
    current = await postAdmin("load", target, 180000);
    return statusOf({ ...current, managed: isManaged() });
  }

  async function stop(target) {
    if (target !== "embed" && target !== "rerank") throw new Error("target 必须是 embed 或 rerank");
    const current = await health();
    if (!current.reachable) throw new Error("本地服务未运行，无法断开模型");
    const next = await postAdmin("unload", target, 30000);
    return statusOf({
      ...next,
      managed: isManaged(),
    });
  }

  /**
   * DSH 启动时的自动加载。只有配置了模型目录才自动拉起，避免把「按模型名
   * 从网络下载」这种重操作塞进每次启动。
   */
  async function autoStart() {
    const cfg = config();
    if (disposed || cfg.enabled === false || cfg.localAutoStart === false) return;
    const targets = [];
    if (cfg.embedProvider === "local" && cfg.localEmbedPath) targets.push("embed");
    if (cfg.rerankProvider === "local" && cfg.localRerankPath) targets.push("rerank");
    if (targets.length === 0) return;
    await ensureStarted();
    // 顺序加载，避免两个 0.6B 模型同时向 GPU 申请显存造成峰值。
    for (const target of targets) {
      if (disposed) return;
      try {
        await start(target);
      } catch (error) {
        // 一个模型失败不应该阻止另一个模型可用；设置页会显示各自的真实状态。
        console.warn(`[memory-rag] 自动加载 ${target} 失败:`, error?.message ?? error);
      }
    }
  }

  function dispose(options = {}) {
    if (disposed) return;
    disposed = true;
    const current = child;
    child = null;
    const targetPid = managedPid ?? current?.pid;
    managedPid = null;
    managedSpec = null;
    killProcess(targetPid, current, { sync: options?.sync === true });
  }

  return { status, start, stop, autoStart, dispose, logPath: LOG_PATH };
}
