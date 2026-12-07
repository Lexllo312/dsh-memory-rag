// input: tests/ 下的离线 Node 回归套件 + local/test_server.py
// output: 统一的一键离线回归入口（npm test），逐项输出通过/失败并汇总退出码
// pos: 项目默认离线测试总入口；新增离线测试脚本时将其加入 OFFLINE_SUITES 并同步 tests/README.md
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = dirname(TESTS_DIR);
const HOST_STUB_URL = pathToFileURL(join(TESTS_DIR, "helpers", "host-stub.mjs")).href;

const OFFLINE_SUITES = [
  { name: "check-api-parity.mjs", stubHost: false },
  { name: "check-baseurl.mjs", stubHost: false },
  { name: "check-credentials.mjs", stubHost: false },
  { name: "check-models-real.mjs", stubHost: false },
  { name: "check-stale-ui.mjs", stubHost: false },
  { name: "check-autofetch.mjs", stubHost: false },
  { name: "check-layout.mjs", stubHost: false },
  { name: "client-smoke.mjs", stubHost: false },
  { name: "check-audit-fixes.mjs", stubHost: false },
  { name: "check-dsh-compat.mjs", stubHost: false },
  { name: "check-memory-v2.mjs", stubHost: true },
  { name: "check-models.mjs", stubHost: true },
  { name: "check-stale-store.mjs", stubHost: true },
];

const results = [];

function runCommand(label, cmd, args) {
  const started = Date.now();
  const proc = spawnSync(cmd, args, {
    cwd: ROOT_DIR,
    encoding: "utf8",
    stdio: "pipe",
  });
  const ms = Date.now() - started;
  const ok = proc.status === 0 && !proc.error;
  results.push({ label, ok, ms });
  if (ok) {
    console.log(`  PASS  ${label} (${ms} ms)`);
  } else {
    console.log(`  FAIL  ${label} (${ms} ms)`);
    if (proc.error) console.log(String(proc.error));
    if (proc.stdout) console.log(proc.stdout.trimEnd());
    if (proc.stderr) console.log(proc.stderr.trimEnd());
  }
}

console.log("=== dsh-memory-rag 离线回归套件 ===\n");
for (const suite of OFFLINE_SUITES) {
  const scriptPath = join(TESTS_DIR, suite.name);
  const args = suite.stubHost ? ["--import", HOST_STUB_URL, scriptPath] : [scriptPath];
  runCommand(`tests/${suite.name}`, process.execPath, args);
}

// Python 语法检查与本地服务单元测试（未安装 python 时明确提示跳过，不伪装通过）
const pyProbe = spawnSync("python", ["--version"], { cwd: ROOT_DIR, encoding: "utf8" });
if (pyProbe.status === 0) {
  runCommand("python -m py_compile local/server.py", "python", ["-m", "py_compile", join(ROOT_DIR, "local", "server.py")]);
  runCommand("local/test_server.py", "python", [join(ROOT_DIR, "local", "test_server.py")]);
} else {
  console.log("  SKIP  Python 检查（当前 PATH 未检测到 python）");
}

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log(`\n汇总：${passed}/${results.length} 通过，${failed} 失败`);
process.exitCode = failed === 0 ? 0 : 1;
