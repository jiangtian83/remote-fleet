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
// 文件名带版本后缀：助手源码升级后会自动重新编译，不会复用旧二进制（v3：Dock 调起 / 空间切换）
const BIN_CANDIDATES = [
  path.join(__dirname, 'native', 'rf-pointer3'),
  path.join(os.tmpdir(), `rf-pointer3-${process.arch}`)
];

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}

function compile(src, out) {
  return new Promise((resolve, reject) => {
    execFile('cc', ['-O2', '-o', out, src, '-framework', 'ApplicationServices', '-framework', 'CoreFoundation'], { timeout: 30000 }, (err, _stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err.message || '').trim().split('\n')[0];
        reject(new Error(detail || 'compile failed'));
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
    dock: (index = 0, x = null) => request(
      (x === null || x === undefined) ? `D ${Number(index) || 0}` : `D ${Number(index) || 0} ${Math.round(Number(x))}`,
      1400
    ).then(line => line === 'ok'),
    // 左右切换桌面空间 / 全屏应用（同 Mac 触控板左右滑）
    space: (dir) => request(`S ${dir === 'left' ? 'left' : 'right'}`, 1000).then(line => line === 'ok'),
    type: (text) => request(`T ${Buffer.from(String(text), 'utf8').toString('base64')}`, 3000).then(line => line === 'ok'),
    close() {
      try { child.stdin.write('Q\n'); } catch {}
      try { child.kill(); } catch {}
    }
  };
}

export async function createMacPointer({ log = () => {} } = {}) {
  if (process.platform !== 'darwin') return null;
  if (!fs.existsSync(SRC)) {
    log('未找到 native/pointer-mac.c，跳过原生助手');
    return null;
  }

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
    if (!bin) {
      log(`编译原生鼠标助手失败: ${lastErr?.message || 'unknown'}`);
      return null;
    }
  }

  const helper = spawnHelper(bin);
  const ok = await helper.ping();
  if (!ok) {
    log('原生鼠标助手启动后无响应');
    helper.close();
    return null;
  }
  return helper;
}
