// macOS 原生鼠标移动助手（Node 侧封装）
// 首次使用时用系统 cc 编译 agent/native/pointer-mac.c，之后常驻子进程复用；
// 无编译器（未装 Xcode Command Line Tools）时返回 null，由调用方回退到 nut-js。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, 'native', 'pointer-mac.c');
// 文件名带版本后缀：助手源码升级后会自动重新编译，不会复用旧二进制
// v5：修复 C 源码与系统 typeText 符号冲突导致编译失败；Dock 调起区分自动隐藏/常驻、SkyLight 直接切桌面空间、原始键码注入、焦点是否输入框
const BIN_CANDIDATES = [
  path.join(__dirname, 'native', 'rf-pointer6'),
  path.join(os.tmpdir(), `rf-pointer6-${process.arch}`)
];
// 上一代助手（v3）：新版编译/启动失败时回退，至少保留鼠标移动、文本注入与旧版 Dock 命令
const LEGACY_BIN_CANDIDATES = [
  path.join(__dirname, 'native', 'rf-pointer3'),
  path.join(os.tmpdir(), `rf-pointer3-${process.arch}`)
];

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}

function compileErrorText(err, stderr) {
  if (err && err.code === 'ENOENT') return '找不到 cc 编译器（请执行 xcode-select --install）';
  const lines = String(stderr || '').split('\n').map(s => s.trim()).filter(Boolean);
  const errs = lines.filter(l => /error:/i.test(l));
  const pick = (errs.length ? errs : lines).slice(0, 3).join(' | ');
  return (pick || (err && err.message) || 'compile failed').slice(0, 400);
}

function compile(src, out) {
  return new Promise((resolve, reject) => {
    execFile('cc', ['-O2', '-o', out, src, '-framework', 'ApplicationServices', '-framework', 'CoreFoundation'], { timeout: 30000 }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error(compileErrorText(err, stderr)));
      } else {
        resolve(out);
      }
    });
  });
}

function spawnHelper(bin) {
  const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = [];
  let buf = '';
  let dead = false;

  const failAll = () => {
    while (pending.length) {
      const entry = pending.shift();
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      const entry = pending.shift();
      if (entry) {
        clearTimeout(entry.timer);
        entry.resolve(line);
      }
    }
  });
  child.on('error', () => { dead = true; failAll(); });
  child.on('exit', () => { dead = true; failAll(); });
  child.stdin.on('error', () => { dead = true; failAll(); });
  child.stderr.on('data', () => {});

  function request(cmd, timeoutMs = 500) {
    if (dead || child.exitCode !== null) return Promise.resolve(null);
    return new Promise(resolve => {
      const entry = { timer: null, resolve };
      entry.timer = setTimeout(() => {
        const i = pending.indexOf(entry);
        if (i >= 0) pending.splice(i, 1);
        resolve(null);
      }, timeoutMs);
      pending.push(entry);
      try {
        child.stdin.write(cmd + '\n');
      } catch {
        clearTimeout(entry.timer);
        const i = pending.indexOf(entry);
        if (i >= 0) pending.splice(i, 1);
        resolve(null);
      }
    });
  }

  return {
    get alive() { return !dead && child.exitCode === null; },
    ping: () => request('P', 800).then(line => line !== null),
    move: (x, y) => request(`M ${x} ${y}`, 400).then(line => line === 'ok'),
    // 调起 Dock：index=第几块显示器，x=显示器内的 x 坐标（不传则居中）
    // 返回 'auto'（自动隐藏的 Dock 已唤出）/ 'always'（Dock 常驻显示，已把鼠标移到 Dock 上）/ null（失败）
    dock: (index = 0, x = null) => request(
      (x === null || x === undefined) ? `D ${Number(index) || 0}` : `D ${Number(index) || 0} ${Math.round(Number(x))}`,
      1400
    ).then(line => (line === 'auto' || line === 'always' || line === 'ok') ? (line === 'ok' ? 'auto' : line) : null),
    // 模拟 Control+←/→ 切桌面空间 / 全屏应用（系统快捷键方式，回退用）
    space: (dir) => request(`S ${dir === 'left' ? 'left' : 'right'}`, 1000).then(line => line === 'ok'),
    // SkyLight 直接切桌面空间：'ok' | 'single'（只有 1 个空间）| 'edge'（已在最左/最右）| null（失败）
    spaceApi: (dir) => request(`N ${dir === 'left' ? 'left' : 'right'}`, 1600)
      .then(line => (line === 'ok' || line === 'single' || line === 'edge') ? line : null),
    // 原始键码注入：down=true/false；flags 位掩码 1=Shift 2=Ctrl 4=Alt 8=Cmd 16=Fn
    key: (down, vk, flags = 0) => request(`K ${down ? 'd' : 'u'} ${Number(vk) | 0} ${Number(flags) | 0}`, 800).then(line => line === 'ok'),
    keyTap: (vk, flags = 0) => request(`K t ${Number(vk) | 0} ${Number(flags) | 0}`, 800).then(line => line === 'ok'),
    // 当前光标位置（全局屏幕坐标，points）；失败返回 null
    pos: () => request('P', 300).then(line => {
      if (!line) return null;
      const m = /^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/.exec(String(line).trim());
      return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
    }),
    // 当前前台焦点是否文本输入框（决定手机是否自动弹软键盘）
    textFocus: () => request('F', 900).then(line => line === 'text'),
    type: (text) => request(`T ${Buffer.from(String(text), 'utf8').toString('base64')}`, 3000).then(line => line === 'ok'),
    close() {
      try { child.stdin.write('Q\n'); } catch {}
      try { child.kill(); } catch {}
    }
  };
}

export async function createMacPointer({ log = () => {} } = {}) {
  if (process.platform !== 'darwin') return null;
  let initError = '';
  const spawnAndPing = async (bin) => {
    let helper = null;
    try { helper = spawnHelper(bin); } catch (err) { return { helper: null, error: err.message }; }
    const ok = await helper.ping();
    if (ok) return { helper, error: '' };
    try { helper.close(); } catch {}
    return { helper: null, error: '启动后无响应' };
  };

  if (!fs.existsSync(SRC)) {
    initError = '缺少 agent/native/pointer-mac.c';
    log('未找到 native/pointer-mac.c，跳过原生助手');
  } else {
    let bin = BIN_CANDIDATES.find(isExecutable);
    if (!bin) {
      let lastErr = null;
      for (const out of BIN_CANDIDATES) {
        try {
          await compile(SRC, out);
          try { fs.chmodSync(out, 0o755); } catch {}
          bin = out;
          log(`已编译原生鼠标助手 -> ${out}`);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!bin) initError = `编译失败：${lastErr?.message || 'unknown'}`;
    }
    if (bin) {
      const res = await spawnAndPing(bin);
      if (res.helper) { res.helper.legacy = false; res.helper.initError = ''; return res.helper; }
      log(`原生鼠标助手${res.error}`);
      initError = `${initError ? initError + '；' : ''}${res.error}`;
    }
  }

  // 新版助手不可用：回退到上一代 rf-pointer3（若本机已有），避免连鼠标移动 / Dock 都跟着失效
  const legacyBin = LEGACY_BIN_CANDIDATES.find(isExecutable);
  if (legacyBin) {
    const res = await spawnAndPing(legacyBin);
    if (res.helper) {
      res.helper.legacy = true;
      res.helper.initError = initError || '未知原因';
      log(`新版原生助手不可用（${res.helper.initError}），已回退到旧版 ${path.basename(legacyBin)}`);
      return res.helper;
    }
  }
  log(`原生鼠标助手不可用：${initError || '未知原因'}`);
  return null;
}
