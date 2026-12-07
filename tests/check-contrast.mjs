// 从 DSH 的 app.asar 里提取 CSS 变量，解析出我页面用到的 token 实际颜色并算对比度。
// 目的：确认主按钮在 hover / 非 hover、明 / 暗两套主题下都看得见字。
//
// 提取策略：token 分散在多个 `{...}` 块里（静态色板一块、alias 映射另一块），
// 所以按「每个 token 各自定位所在块」收集，再按块顺序合并成两套主题。
import { existsSync, readFileSync } from "node:fs";

const ASAR = process.env.DSH_APP_ASAR || "D:/DeepSeek Harness/resources/app.asar";
if (!existsSync(ASAR)) {
  console.log(`SKIP：未找到宿主 app.asar（${ASAR}），可通过 DSH_APP_ASAR 指定。`);
  process.exit(0);
}
const text = readFileSync(ASAR, "latin1");

/** 找出某个 token 所在的 `{...}` 块体，并返回它的选择器。 */
function blockAround(haystack, at) {
  const open = haystack.lastIndexOf("{", at);
  if (open < 0) return undefined;
  const close = haystack.indexOf("}", at);
  if (close < 0) return undefined;
  // 选择器 = open 之前、上一个 } 之后的那段
  const prevClose = haystack.lastIndexOf("}", open);
  const selector = haystack.slice(prevClose + 1, open).trim();
  return { start: open, selector, body: haystack.slice(open + 1, close) };
}

const TOKENS = [
  "--dsw-alias-button-primary-fill",
  "--dsw-alias-button-primary-hover",
  "--dsw-alias-label-primary-foreground",
  "--dsw-alias-brand-primary",
  "--dsw-alias-button-floating-hover",
  "--dsw-alias-bg-layer-1",
  "--dsw-alias-label-primary",
  "--dsw-static-neutral-bluish-1000",
  "--dsw-static-neutral-bluish-50",
  "--dsw-static-neutral-bluish-750",
];

// 只认主题根块：body{...} 是 light，body[data-ds-dark-theme]{...} 是 dark。
// 组件级覆盖块（如 .xxxButton{--dsw-alias-button-primary-fill:...}）不算主题定义。
function themeOf(selector) {
  if (/^body\[data-ds-dark-theme\]$/.test(selector)) return "dark";
  if (/^body$/.test(selector)) return "light";
  return undefined;
}

const themes = { light: {}, dark: {} };

// 静态色板（--dsw-static-*）只有一套，不分明暗，两套主题都要叠加它。
// 它藏在内联 CSS 字符串里、不带 body 选择器，所以单独按「含 bluish-1000 定义」
// 识别并合并。
const staticPalette = {};
{
  let from = 0;
  while (true) {
    const open = text.indexOf("{", from);
    if (open < 0) break;
    const close = text.indexOf("}", open);
    if (close < 0) break;
    const body = text.slice(open + 1, close);
    if (body.includes("--dsw-static-neutral-bluish-1000:") && body.includes("--dsw-static-neutral-bluish-50:")) {
      Object.assign(staticPalette, parseVars(body));
    }
    from = open + 1;
  }
}
console.log(`静态色板变量 ${Object.keys(staticPalette).length} 个`);

// 扫描整份文本里的 body / body[data-ds-dark-theme] 块。同名的短块是零散覆盖
// （几十字节），真正的主题定义块有数千字节且含品牌/按钮 token —— 只合并后者，
// 否则短块会把长块里的定义覆盖成空。
let usedBlocks = 0;
{
  let from = 0;
  while (true) {
    const open = text.indexOf("{", from);
    if (open < 0) break;
    const close = text.indexOf("}", open);
    if (close < 0) break;
    const prevClose = text.lastIndexOf("}", open);
    const selector = text.slice(prevClose + 1, open).trim();
    const theme = themeOf(selector);
    if (theme) {
      const body = text.slice(open + 1, close);
      // 主题定义块的判据：同时含品牌色与按钮填充
      if (body.includes("--dsw-alias-brand-primary:") && body.includes("--dsw-alias-button-primary-fill:")) {
        Object.assign(themes[theme], staticPalette, parseVars(body));
        usedBlocks++;
      }
    }
    from = open + 1;
  }
}
console.log(`采用 ${usedBlocks} 个主题定义块`);
console.log(`  light 变量 ${Object.keys(themes.light).length} 个 · dark 变量 ${Object.keys(themes.dark).length} 个\n`);

function parseVars(body) {
  const vars = {};
  for (const decl of body.split(";")) {
    const at = decl.indexOf(":");
    if (at < 0) continue;
    const key = decl.slice(0, at).trim();
    if (!key.startsWith("--")) continue;
    vars[key] = decl.slice(at + 1).trim();
  }
  return vars;
}

// 合并成两套主题
const themeList = [
  { name: "light", vars: themes.light },
  { name: "dark", vars: themes.dark },
];

function resolve(vars, name, depth = 0) {
  if (depth > 10) return undefined;
  const raw = vars[name];
  if (raw === undefined) return undefined;
  const m = /^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*(.+))?\)$/i.exec(raw.trim());
  if (!m) return raw.trim();
  return resolve(vars, m[1], depth + 1) ?? (m[2] ? m[2].trim() : undefined);
}

function parseColor(value) {
  if (!value) return null;
  let m = /^#([0-9a-f]{6})$/i.exec(value);
  if (m) {
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  m = /^#([0-9a-f]{3})$/i.exec(value);
  if (m) return m[1].split("").map((c) => parseInt(c + c, 16));
  m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(value);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}

function luminance([r, g, b]) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a, b) {
  const [hi, lo] = luminance(a) > luminance(b) ? [luminance(a), luminance(b)] : [luminance(b), luminance(a)];
  return (hi + 0.05) / (lo + 0.05);
}

const REPORT = [
  ["--dsw-alias-button-primary-fill", "主按钮填充"],
  ["--dsw-alias-button-primary-hover", "主按钮 hover"],
  ["--dsw-alias-label-primary-foreground", "按钮前景文字"],
  ["--dsw-alias-brand-primary", "品牌色"],
  ["--dsw-alias-button-floating-hover", "次级按钮 hover"],
  ["--dsw-alias-bg-layer-1", "输入框底色"],
  ["--dsw-alias-label-primary", "主文字"],
];

for (const theme of themeList) {
  console.log(`===== ${theme.name} =====`);
  for (const [name, label] of REPORT) {
    console.log(`  ${label.padEnd(14)} ${resolve(theme.vars, name) ?? "(未定义)"}`);
  }
  const fill = parseColor(resolve(theme.vars, "--dsw-alias-button-primary-fill"));
  const hover = parseColor(resolve(theme.vars, "--dsw-alias-button-primary-hover"));
  const fg = parseColor(resolve(theme.vars, "--dsw-alias-label-primary-foreground"));
  if (fill && fg) console.log(`  → 常态 ${contrast(fg, fill).toFixed(2)}:1 ${contrast(fg, fill) >= 4.5 ? "OK" : "偏低"}`);
  if (hover && fg) console.log(`  → hover ${contrast(fg, hover).toFixed(2)}:1 ${contrast(fg, hover) >= 4.5 ? "OK" : "偏低"}`);

  // 旧 bug：通用 hover 把主按钮背景盖成 floating-hover，文字仍是前景色
  const badBg = parseColor(resolve(theme.vars, "--dsw-alias-bg-layer-1"));
  if (badBg && fg) {
    const ratio = contrast(fg, badBg);
    console.log(`  → 旧 bug（hover 背景=bg-layer-1）${ratio.toFixed(2)}:1 ${ratio < 1.5 ? "★ 几乎不可见" : ""}`);
  }
  console.log();
}

