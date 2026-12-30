// 原生依赖自检 / 自愈
// ---------------------------------------------------------------------------
// 背景：node-screenshots 与 sharp 用 optionalDependencies 按平台分发原生包
// （node-screenshots-win32-x64-msvc / @img/sharp-linux-x64 …）。
// 如果 node_modules 是在别的系统里装的（典型场景：在 WSL / Linux 里 npm install，
// 之后却用 Windows 的 node 运行），或者踩到 npm 可选依赖丢失的 bug（npm/cli#4828），
// 运行时就会报 “Cannot find native binding”。
//
// 以前 fleet/index.js 用静态 import 加载这三个原生模块，任一加载失败整个进程直接崩，
// 连一句可读的提示都没有。现在改成：
//   1) 动态 import（失败可捕获、失败后可重试）；
//   2) 失败时按当前平台算出「本该装却没装」的原生包，用本机 npm 定向补装后重试；
//   3) 仍然失败则降级运行（控制台/中继/文件互读照常），并给出中文可读提示。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT = path.resolve(__dirname, '..');

// 这三个模块里含原生代码；libnut 三个平台包是普通依赖（os 字段覆盖三平台），不受影响
export const NATIVE_MODULES = ['node-screenshots', 'sharp', '@nut-tree-fork/nut-js'];

// ---------- WSL / Wayland 兼容 ----------
// xcap（node-screenshots 的 Linux 后端）用 wayland_detect() 判断：
//   XDG_SESSION_TYPE == "wayland" || WAYLAND_DISPLAY 含 "wayland"
// 一旦判定为 Wayland，get_scale_factor() 会调用 libwayshot_xcap::WayshotConnection::new()，
// WSLg 的 Wayland 合成器协议版本不被支持 → Rust panic `UnsupportedVersion` → 进程直接 abort，
// JS 的 try/catch 完全抓不住。WSLg 同时提供 XWayland（DISPLAY=:0），强制切 X11 后端即可正常截图。
export function isWsl() {
  if (process.platform !== 'linux') return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try { return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8')); } catch { return false; }
}
export function forceX11OnWsl() {
  if (!isWsl()) return false;
  const wasWayland = !!process.env.WAYLAND_DISPLAY ||
    String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland';
  if (!wasWayland) return false;
  delete process.env.WAYLAND_DISPLAY;
  process.env.XDG_SESSION_TYPE = 'x11';
  return true;
}
// 必须在任何原生模块 import 之前生效；本模块由 fleet/index.js 静态 import，因此时机满足
export const wslX11Forced = forceX11OnWsl();

const OS_TOKENS = new Set(['win32', 'darwin', 'linux', 'linuxmusl', 'openharmony', 'android']);

export function platformInfo() {
  let musl = false;
  if (process.platform === 'linux') {
    try { musl = !process.report.getReport().header.glibcVersionRuntime; } catch { musl = false; }
  }
  return {
    os: process.platform,
    arch: process.arch,
    musl,
    node: process.version,
    nodeMajor: Number(String(process.versions.node).split('.')[0]) || 0
  };
}

// 包名形如 node-screenshots-linux-x64-gnu / @img/sharp-libvips-linuxmusl-x64
export function matchesPlatform(name, info = platformInfo()) {
  const base = name.includes('/') ? name.split('/').pop() : name;
  const parts = base.split('-');
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i];
    if (!OS_TOKENS.has(token)) continue;
    if (parts[i + 1] !== info.arch) return false;
    if (token === 'linuxmusl') return info.os === 'linux' && !!info.musl;
    if (token === 'linux') {
      if (info.os !== 'linux') return false;
      const abi = parts[i + 2];   // node-screenshots 用 linux-x64-musl / linux-x64-gnu，sharp 用 linuxmusl-x64
      if (abi === 'musl') return !!info.musl;
      if (abi === 'gnu') return !info.musl;
      if (abi) return false;
      return !info.musl;
    }
    if (token === 'openharmony' || token === 'android') return false;
    return token === info.os; // win32 / darwin
  }
  return false;
}

function pkgDir(name) {
  return path.join(ROOT, 'node_modules', ...String(name).split('/'));
}
export function isInstalled(name) {
  try { return fs.existsSync(path.join(pkgDir(name), 'package.json')); } catch { return false; }
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function optionalDepsOf(mod) {
  const j = readJson(path.join(pkgDir(mod), 'package.json'));
  if (!j) return null;
  return j.optionalDependencies && typeof j.optionalDependencies === 'object' ? j.optionalDependencies : {};
}

// 当前平台「本该装」的原生包
export function expectedPlatformPackages(info = platformInfo()) {
  const out = [];
  for (const mod of ['node-screenshots', 'sharp']) {
    const deps = optionalDepsOf(mod);
    if (!deps) continue;
    for (const [name, version] of Object.entries(deps)) {
      if (matchesPlatform(name, info)) out.push({ module: mod, name, version: String(version) });
    }
  }
  return out;
}

// 已装、但不属于当前平台的原生包 → 依赖是在别的系统里装的（如 WSL）
export function foreignPlatformPackages(info = platformInfo()) {
  const out = [];
  for (const mod of ['node-screenshots', 'sharp']) {
    const deps = optionalDepsOf(mod);
    if (!deps) continue;
    for (const name of Object.keys(deps)) {
      if (!matchesPlatform(name, info) && isInstalled(name)) out.push(name);
    }
  }
  return out;
}

// ---------- 调用本机 npm ----------
function npmInvocation() {
  const dir = path.dirname(process.execPath);
  const cli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(cli)) return { cmd: process.execPath, base: [cli], shell: false };
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'npm.cmd');
    if (fs.existsSync(cmd)) return { cmd, base: [], shell: true };
  }
  return { cmd: 'npm', base: [], shell: process.platform === 'win32' };
}
function runNpm(args, { timeout = 600000 } = {}) {
  const { cmd, base, shell } = npmInvocation();
  let r;
  try {
    r = spawnSync(cmd, [...base, ...args], {
      cwd: ROOT, shell: !!shell, encoding: 'utf8', timeout, windowsHide: true,
      env: { ...process.env, npm_config_yes: 'true', npm_config_fund: 'false', npm_config_audit: 'false' }
    });
  } catch (err) {
    return { ok: false, status: -1, stdout: '', stderr: '', error: err.message };
  }
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: String(r.stdout || ''),
    stderr: String(r.stderr || ''),
    error: r.error ? r.error.message : ''
  };
}

// ---------- 修复 ----------
export function repairNative({ log = () => {}, info = platformInfo() } = {}) {
  const steps = [];
  const coreMissing = ['ws', ...NATIVE_MODULES].filter(m => !isInstalled(m));
  if (coreMissing.length) {
    log(`缺少依赖 ${coreMissing.join('、')}，正在执行 npm install（需要联网）…`);
    const r = runNpm(['install', '--no-audit', '--no-fund']);
    steps.push({ step: 'npm install', ...r });
    if (!r.ok) return { ok: false, steps, missing: [], reason: 'npm install 失败' };
  }
  let missing = expectedPlatformPackages(info).filter(p => !isInstalled(p.name));
  if (missing.length) {
    log(`缺少本平台原生包：${missing.map(p => p.name).join('、')}，正在定向补装…`);
    const specs = missing.map(p => `${p.name}@${p.version}`);
    let r = runNpm(['install', '--no-save', '--no-audit', '--no-fund', ...specs]);
    steps.push({ step: 'npm install <platform>', ...r });
    missing = expectedPlatformPackages(info).filter(p => !isInstalled(p.name));
    if (missing.length) {
      log('定向补装未生效，改用 npm install --force 重装全部依赖…');
      r = runNpm(['install', '--no-audit', '--no-fund', '--force']);
      steps.push({ step: 'npm install --force', ...r });
      missing = expectedPlatformPackages(info).filter(p => !isInstalled(p.name));
    }
  }
  return { ok: missing.length === 0, steps, missing };
}

// ---------- 截图能力子进程探测 ----------
// Linux 下原生截图库可能在 Rust 层直接 abort（panic = abort），JS 无法捕获。
// 把首次 Monitor.all() + scaleFactor() 放到独立子进程里试跑，崩了只死子进程，
// 主进程据此降级运行，不会再出现整程序 Aborted (core dumped)。
function probeCapture() {
  const r = spawnSync(process.execPath, [__filename, '--probe-capture'], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000, windowsHide: true,
    env: { ...process.env, RF_NATIVE_RESPAWNED: '1' }
  });
  return {
    ok: r.status === 0,
    status: r.status,
    signal: r.signal || '',
    stderr: String(r.stderr || '').trim()
  };
}

// ---------- 加载 ----------
async function attempt(res) {
  const errs = [];
  try {
    const m = await import('node-screenshots');
    const Monitor = m.Monitor || (m.default && m.default.Monitor);
    if (!Monitor) throw new Error('node-screenshots 未导出 Monitor');
    res.Monitor = Monitor;
  } catch (err) { res.Monitor = null; errs.push({ module: 'node-screenshots', err }); }

  try {
    const m = await import('sharp');
    const fn = m.default || m;
    if (typeof fn !== 'function') throw new Error('sharp 导出异常');
    res.sharp = fn;
  } catch (err) { res.sharp = null; errs.push({ module: 'sharp', err }); }

  try {
    const m = await import('@nut-tree-fork/nut-js');
    const src = (m.mouse && m.keyboard) ? m : (m.default || m);
    if (!src.mouse || !src.keyboard || !src.Button || !src.Key || !src.Point) throw new Error('nut-js 导出异常');
    res.mouse = src.mouse; res.keyboard = src.keyboard;
    res.Button = src.Button; res.Key = src.Key; res.Point = src.Point;
  } catch (err) {
    res.mouse = null; res.keyboard = null; res.Button = null; res.Key = null; res.Point = null;
    errs.push({ module: '@nut-tree-fork/nut-js', err });
  }

  res.captureOk = !!(res.Monitor && res.sharp);
  res.inputOk = !!(res.mouse && res.keyboard && res.Button && res.Key && res.Point);
  res.ok = res.captureOk && res.inputOk;
  return errs;
}

function causeChain(err) {
  const chain = [];
  let e = err, depth = 0;
  while (e && depth++ < 8) {
    chain.push(String((e && e.message) || e));
    e = e.cause;
  }
  return chain;
}
function whyOf(err) {
  const text = causeChain(err).join(' | ');
  if (/Cannot find native binding/i.test(text)) return '缺少本平台原生绑定';
  if (/Cannot find module|ERR_MODULE_NOT_FOUND/i.test(text)) return '模块未安装';
  if (/ERR_DLOPEN_FAILED|\.node\b/i.test(text)) return '原生库加载失败（可能缺少系统运行库）';
  return '加载失败';
}
function diagnose(errs) {
  return errs.map(({ module, err }) => {
    const chain = causeChain(err);
    return { module, why: whyOf(err), detail: chain[chain.length - 1] || chain[0] || '' };
  });
}
function summarize(res) {
  if (res.ok) return '原生依赖正常';
  const parts = [];
  if (!res.captureOk) parts.push('屏幕采集不可用');
  if (!res.inputOk) parts.push('键鼠注入不可用');
  const detail = res.problems.map(p => `${p.module}：${p.why}`).join('；');
  return `${parts.join('、')}${detail ? `（${detail}）` : ''}`;
}

/**
 * 加载三个原生模块；失败时尝试自愈，仍失败则降级并给出可读提示。
 * 返回对象里 Monitor / sharp / mouse / keyboard / Button / Key / Point 可能为 null。
 *
 * 注意：原生包补装成功后，**同一进程内重新 import 依然会失败**——Node 的模块解析
 * 会缓存「找不到」的结果（实测：文件补齐后第二次 import 仍报 Cannot find native binding）。
 * 因此补装成功后必须重启进程，见 needRespawn / respawnAndWait()。
 */
export async function loadNative(opts = {}) {
  const log = opts.log || (() => {});
  const info = platformInfo();
  const res = {
    ok: false, captureOk: false, inputOk: false,
    Monitor: null, sharp: null, mouse: null, keyboard: null, Button: null, Key: null, Point: null,
    info, problems: [], hints: [], repaired: false, needRespawn: false, repairSteps: [], message: ''
  };

  let errs = await attempt(res);
  if (!res.ok) {
    res.problems = diagnose(errs);
    if (info.nodeMajor < 20) {
      res.hints.push(`Node.js 版本过低：当前 ${info.node}，node-screenshots 需要 Node.js 20 及以上。请到 https://nodejs.org 安装 Node.js 22 LTS 后重试。`);
    }
    const foreign = foreignPlatformPackages(info);
    if (foreign.length) {
      res.hints.push(`node_modules 里装的是其它系统的原生包（${foreign.slice(0, 4).join('、')}${foreign.length > 4 ? ' 等' : ''}），说明依赖是在别的系统（例如 WSL / Linux）里装的。`);
    }
    if (opts.repair !== false && info.nodeMajor >= 20 && process.env.RF_NATIVE_RESPAWNED !== '1') {
      log('检测到原生依赖异常，尝试自动修复…');
      let rp;
      try { rp = repairNative({ log, info }); }
      catch (err) { rp = { ok: false, steps: [], missing: [], reason: err.message }; }
      res.repairSteps = rp.steps || [];
      res.repaired = !!rp.ok;
      if (rp.ok) {
        errs = await attempt(res);
        if (!res.ok) res.needRespawn = true;   // 进程内重试被负缓存挡住，只能重启进程
      }
      if (!res.ok) {
        res.problems = diagnose(errs);
        if (rp.missing && rp.missing.length) {
          res.hints.push(`自动补装后仍缺少：${rp.missing.map(p => p.name).join('、')}`);
        }
        if (rp.reason) res.hints.push(`自动修复失败：${rp.reason}`);
      }
    }
  }
  if (!res.ok && !res.needRespawn) {
    res.hints.push('手动修复：请在本程序目录（不要在 WSL 里）打开 cmd 或 PowerShell 执行 npm install；仍不行就删掉 node_modules 与 package-lock.json 后重新 npm install。');
  }
  // Linux 上做一次真实截图探测，隔离 Rust 层的不可捕获 abort
  if (res.captureOk && info.os === 'linux' && opts.probe !== false) {
    const p = probeCapture();
    if (!p.ok) {
      res.captureOk = false;
      res.ok = res.captureOk && res.inputOk;
      res.Monitor = null;
      res.problems.push({
        module: 'node-screenshots',
        why: 'Linux 图形会话截图探测失败（原生层崩溃）',
        detail: p.stderr.slice(-300) || `status=${p.status} signal=${p.signal}`
      });
      res.hints.unshift('屏幕采集不可用：当前 Linux/WSL 图形会话不支持原生截图（已尝试强制 X11/XWayland）。若需要被控画面，建议在 Windows 侧双击 start-fleet.bat 运行。');
    }
  }
  res.message = summarize(res);
  return res;
}

/**
 * 用同样的参数与环境变量重新拉起当前进程，并让父进程跟随子进程的退出码退出。
 * 该函数在正常情况下不会 resolve（子进程退出即 process.exit）。
 */
export function respawnAndWait(extraEnv = {}) {
  return new Promise(() => {
    if (process.env.RF_NATIVE_RESPAWNED === '1') {
      console.error('[RF] 已在重启后的进程中，原生依赖仍然异常，放弃自动重启。');
      process.exit(1);
    }
    const child = spawn(process.execPath, process.argv.slice(1), {
      cwd: process.cwd(),
      stdio: 'inherit',
      env: { ...process.env, ...extraEnv, RF_NATIVE_RESPAWNED: '1' }
    });
    child.on('error', err => { console.error('[RF] 重启进程失败:', err.message); process.exit(1); });
    child.on('exit', (code, signal) => process.exit(signal ? 1 : (code == null ? 0 : code)));
  });
}

// 截图探测子进程入口：只做一次真实枚举 + scaleFactor 调用，崩溃不影响主进程
if (process.argv.includes('--probe-capture')) {
  try {
    const m = await import('node-screenshots');
    const all = await m.Monitor.all();
    if (!all || !all.length) process.exit(2);
    for (const mon of all) {
      Number(mon.width()); Number(mon.height()); Number(mon.scaleFactor());
    }
    process.exit(0);
  } catch (err) {
    console.error('[RF] capture probe:', err.message || err);
    process.exit(1);
  }
}

// 直接运行本文件 = 启动前自检：node fleet/native.js
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  if (wslX11Forced) console.log('[RF] 检测到 WSL，已强制使用 X11 截图后端（XWayland）');
  const r = await loadNative({ log: m => console.log('[RF]', m) });
  for (const h of r.hints) console.log('[RF]', h);
  if (r.needRespawn) { console.log('[RF] 原生依赖已补装完成，重新启动本程序即可恢复正常。'); process.exit(0); }
  console.log(`[RF] ${r.message}`);
  process.exit(r.ok ? 0 : 1);
}
