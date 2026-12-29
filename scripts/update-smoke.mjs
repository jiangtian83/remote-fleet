// 自动更新端到端冒烟：临时副本里启动旧版本 → 从本地更新服务器检测新版 → 下载校验 → 覆盖安装 → 自动重启为新版
// 另验证：坏 SHA 拒绝安装且旧版继续可用；关闭自动更新时不自动安装、手动「立即更新」可安装。
// 运行：node scripts/update-smoke.mjs
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';

const ROOT = path.resolve('.tmp-update-smoke');
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
const VERBOSE = !!process.env.SMOKE_VERBOSE;
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${label}${extra ? '  — ' + extra : ''}`); }
  else { fail++; failures.push(label); console.log(`  FAIL  ${label}${extra ? '  — ' + extra : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 15000, interval = 150, label = '') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms ${label} (${last?.message || last || ''})`);
}
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

// ---------- 极简 store-only zip 生成器（用于测试更新包） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function makeZip(files) { // files: [{name, data}]
  const locals = [], centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = f.data;
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8); lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

// ---------- 复制一份可更新程序目录（node_modules 用 junction 指向真实依赖） ----------
const SRC = process.cwd();
// 当前源码版本（不再硬编码，升级版本号时本测试无需同步修改）
const BASE_VERSION = (() => {
  const m = /const VERSION = '(peer-v\d+)';/.exec(fs.readFileSync(path.join(SRC, 'fleet', 'index.js'), 'utf8'));
  if (!m) throw new Error('无法从 fleet/index.js 解析 VERSION');
  return m[1];
})();
function listRel(dir, base = dir, skip) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    const rel = path.relative(base, p).split(path.sep).join('/');
    if (skip && skip(rel, ent)) continue;
    if (ent.isDirectory()) out.push(...listRel(p, base, skip));
    else if (ent.isFile()) out.push(rel);
  }
  return out;
}
function copyApp(dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  const skip = rel => rel === 'fleet/config.json' || rel === 'data' || rel.startsWith('data/') || rel === 'node_modules' || rel === '.tmp-update-smoke';
  const files = listRel(path.join(SRC, 'fleet'), path.join(SRC, 'fleet'), (rel, ent) => ent.name === 'config.json').map(r => 'fleet/' + r);
  const extras = ['package.json', 'start-fleet.bat', 'start-fleet.sh', ...listRel(path.join(SRC, 'agent'), path.join(SRC, 'agent')).map(r => 'agent/' + r), ...listRel(path.join(SRC, 'shared'), path.join(SRC, 'shared')).map(r => 'shared/' + r)];
  for (const rel of [...files, ...extras]) {
    const src = path.join(SRC, ...rel.split('/'));
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dest, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  fs.symlinkSync(path.join(SRC, 'node_modules'), path.join(dest, 'node_modules'), 'junction');
}
function buildPackageZip(version, marker) {
  const stage = path.join(ROOT, 'stage-' + version);
  copyApp(stage);
  const idxPath = path.join(stage, 'fleet', 'index.js');
  let src = fs.readFileSync(idxPath, 'utf8');
  const decl = `const VERSION = '${BASE_VERSION}';`;
  if (!src.includes(decl)) throw new Error('source VERSION not ' + BASE_VERSION);
  src = src.replace(decl, `const VERSION = '${version}';`);
  fs.writeFileSync(idxPath, src);
  fs.writeFileSync(path.join(stage, 'fleet', 'UPDATE-MARKER.txt'), marker);
  const rels = listRel(stage, stage, rel => rel === 'node_modules' || rel.startsWith('node_modules/'));
  const zip = makeZip(rels.map(rel => ({ name: rel, data: fs.readFileSync(path.join(stage, ...rel.split('/'))) })));
  return zip;
}

// ---------- 更新服务器 ----------
const updateServer = { manifest: null, zip: null };
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/latest.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updateServer.manifest));
  } else if (u.pathname === '/remote-fleet-peer.zip') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(updateServer.zip.length) });
    res.end(updateServer.zip);
  } else { res.writeHead(404); res.end('not found'); }
});
await new Promise(r => srv.listen(18990, '127.0.0.1', r));

function setRelease(version, build, zip, badSha = false) {
  updateServer.zip = zip;
  updateServer.manifest = {
    name: 'remote-fleet', version, build, releasedAt: new Date().toISOString(),
    url: 'http://127.0.0.1:18990/remote-fleet-peer.zip',
    size: zip.length, sha256: badSha ? '0'.repeat(64) : sha256(zip), notes: `测试版本 ${version}`
  };
}

// ---------- 实例管理与清理 ----------
const children = new Map();
function startInstance(name, port, extraEnv = {}) {
  const appDir = path.join(ROOT, name);
  const dataDir = path.join(ROOT, name + '-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, ['fleet/index.js'], {
    cwd: appDir,
    env: {
      ...process.env, RF_NO_OPEN: '1', RF_NAME: name, RF_PORT: String(port), RF_CONSOLE_PORT: String(port + 1),
      RF_DISCOVERY_PORT: String(18999), RF_CONFIG: path.join(dataDir, 'config.json'),
      RF_UPDATE_URL: 'http://127.0.0.1:18990/latest.json', RF_UPDATE_INITIAL_MS: '900', ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { if (VERBOSE) process.stdout.write(`[${name}] ${d}`); });
  child.stderr.on('data', d => { if (VERBOSE) process.stderr.write(`[${name}!] ${d}`); });
  children.set(name, { child, port, appDir, dataDir });
  return children.get(name);
}
const baseUrl = port => `http://127.0.0.1:${port + 1}`;
async function selfOf(port) {
  const r = await fetch(baseUrl(port) + '/api/self');
  if (!r.ok) return null;
  return r.json();
}
async function updateOf(port) {
  const r = await fetch(baseUrl(port) + '/api/update');
  if (!r.ok) return null;
  return r.json();
}
async function postJson(port, p, body = {}) {
  const r = await fetch(baseUrl(port) + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}
async function waitReady(port, timeout = 20000) {
  return waitFor(async () => { const s = await selfOf(port); return s && s.deviceId ? s : null; }, timeout, 200, 'ready ' + port);
}
function killPort(port) {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 10000 }).stdout || '';
      for (const line of out.split(/\r?\n/)) {
        if (!new RegExp(`:${port}\\s`).test(line) || !/LISTENING/.test(line)) continue;
        const pid = line.trim().split(/\s+/).pop();
        if (pid && pid !== String(process.pid)) spawnSync('taskkill', ['/PID', pid, '/F'], { stdio: 'ignore', timeout: 10000 });
      }
    } else {
      spawnSync('bash', ['-c', `lsof -ti tcp:${port} | xargs -r kill -9`], { stdio: 'ignore' });
    }
  } catch {}
}
function killInst(name) {
  const it = children.get(name);
  if (!it) return;
  try { it.child.kill(); } catch {}
  killPort(it.port); killPort(it.port + 1);
}

try {
  // ============ 1. 启动自动更新：旧版本 → 自动检测 → 下载校验 → 覆盖 → 重启 ============
  console.log('--- 1. 自动更新（默认开启）---');
  copyApp(path.join(ROOT, 'auto'));
  const dataDirA = path.join(ROOT, 'auto-data');
  fs.mkdirSync(dataDirA, { recursive: true });
  fs.writeFileSync(path.join(dataDirA, 'sentinel.txt'), 'keep-me');
  setRelease('peer-v99', 99, buildPackageZip('peer-v99', 'update-99'));
  startInstance('auto', 18960);
  const sA0 = await waitReady(18960);
  ok(`旧版本启动为 ${BASE_VERSION}`, sA0.version === BASE_VERSION, sA0.version);
  const oldCode = sA0.code;
  let sA1 = null;
  try {
    sA1 = await waitFor(async () => {
      const s = await selfOf(18960);
      return s && s.version === 'peer-v99' ? s : null;
    }, 25000, 250, 'auto update restart');
    ok('自动检测到新版并重启为 peer-v99', sA1.version === 'peer-v99');
  } catch (e) {
    const dbg = await updateOf(18960).catch(() => null);
    ok('自动检测到新版并重启为 peer-v99', false, e.message + ' | ' + JSON.stringify(dbg));
  }
  if (sA1) {
    ok('更新后保留原有连接码与设备身份', sA1.code === oldCode && sA1.deviceId === sA0.deviceId, `${oldCode}→${sA1.code}`);
    ok('更新包新文件已落盘（fleet/UPDATE-MARKER.txt）', fs.existsSync(path.join(ROOT, 'auto', 'fleet', 'UPDATE-MARKER.txt')));
    ok('运行数据未丢失（data/sentinel.txt）', fs.existsSync(path.join(dataDirA, 'sentinel.txt')) && fs.readFileSync(path.join(dataDirA, 'sentinel.txt'), 'utf8') === 'keep-me');
    ok('配置文件未丢失（config.json 仍在，设备身份/配对保留）', fs.existsSync(path.join(dataDirA, 'config.json')));
    const idx = fs.readFileSync(path.join(ROOT, 'auto', 'fleet', 'index.js'), 'utf8');
    ok('磁盘上的入口脚本已替换为新版', idx.includes("const VERSION = 'peer-v99';"));
    try {
      await waitFor(async () => { const u = await updateOf(18960); return u && u.phase === 'latest' ? u : null; }, 8000, 200, 'post-update status');
      const u = await updateOf(18960);
      ok('新版本报告已是最新（不会循环更新）', u.phase === 'latest' && u.available === false, `${u.phase}/${u.latest}`);
    } catch (e) {
      const u = await updateOf(18960).catch(() => null);
      ok('新版本报告已是最新（不会循环更新）', false, e.message + ' | ' + JSON.stringify(u));
    }
  }
  killInst('auto');

  // ============ 2. 坏 SHA 拒绝安装，旧版继续可用 ============
  console.log('--- 2. 更新包被篡改（SHA-256 不匹配）---');
  copyApp(path.join(ROOT, 'bad'));
  setRelease('peer-v98', 98, buildPackageZip('peer-v98', 'update-98'), true);
  startInstance('bad', 18970);
  const sB0 = await waitReady(18970);
  ok(`坏包实例启动为 ${BASE_VERSION}`, sB0.version === BASE_VERSION, sB0.version);
  try {
    const uB = await waitFor(async () => { const u = await updateOf(18970); return u && u.phase === 'error' ? u : null; }, 12000, 250, 'bad sha error');
    ok('SHA-256 不匹配被拒绝', /SHA-256|校验/.test(uB.error || ''), uB.error);
  } catch (e) {
    const u = await updateOf(18970).catch(() => null);
    ok('SHA-256 不匹配被拒绝', false, e.message + ' | ' + JSON.stringify(u));
  }
  await sleep(1200);
  const sB1 = await selfOf(18970);
  ok('拒绝后旧版本继续运行未中断', sB1 && sB1.version === BASE_VERSION);
  ok('未写入更新文件', !fs.existsSync(path.join(ROOT, 'bad', 'fleet', 'UPDATE-MARKER.txt')));
  killInst('bad');

  // ============ 3. 关闭自动更新：只提示不安装；手动立即更新可安装 ============
  console.log('--- 3. 关闭自动更新后手动更新 ---');
  copyApp(path.join(ROOT, 'manual'));
  setRelease('peer-v97', 97, buildPackageZip('peer-v97', 'update-97'));
  startInstance('manual', 18980, { RF_UPDATE_INITIAL_MS: '600000' });
  const sC0 = await waitReady(18980);
  const setR = await postJson(18980, '/api/settings', { autoUpdate: false });
  ok('可关闭自动更新并持久化', setR.ok && setR.settings?.autoUpdate === false, JSON.stringify(setR.settings?.autoUpdate));
  const chk = await postJson(18980, '/api/update/check', {});
  ok('手动检查发现新版且不自动安装', chk.ok && chk.phase === 'ready' && chk.available === true && chk.latest === 'peer-v97', `${chk.phase}/${chk.latest}`);
  await sleep(2200);
  const sC1 = await selfOf(18980);
  ok('关闭自动更新时不会自行重启', sC1 && sC1.version === BASE_VERSION, sC1?.version);
  const appr = await postJson(18980, '/api/update/apply', {});
  ok('手动「立即更新」接口返回成功', appr.status === 200 && appr.ok !== false, `status=${appr.status} ${appr.error || ''}`);
  try {
    const sC2 = await waitFor(async () => { const s = await selfOf(18980); return s && s.version === 'peer-v97' ? s : null; }, 20000, 250, 'manual apply restart');
    ok('手动更新后重启为 peer-v97', sC2.version === 'peer-v97');
  } catch (e) {
    ok('手动更新后重启为 peer-v97', false, e.message);
  }
  killInst('manual');

  // ============ 4. 网内发现更新版本设备 → 立即触发检查并升级（不用等 10 分钟轮询）============
  console.log('--- 4. 网内发现新版设备立即升级（nudge）---');
  copyApp(path.join(ROOT, 'nudge'));
  setRelease('peer-v96', 96, buildPackageZip('peer-v96', 'update-96'));
  startInstance('nudge', 18940, { RF_UPDATE_INITIAL_MS: '600000' });
  const sD0 = await waitReady(18940);
  ok(`nudge 实例启动为 ${BASE_VERSION}`, sD0.version === BASE_VERSION, sD0.version);
  const sock = dgram.createSocket('udp4');
  const beacon = JSON.stringify({ t: 'rf-beacon', id: 'fake-newer-peer-0001', name: 'NewerPeer', os: 'win32', arch: 'x64', screen: { width: 1920, height: 1080 }, port: 18940, state: 'idle', version: 'peer-v96', proto: 1, relay: false, relayPort: 18940 });
  try {
    const timer = setInterval(() => {
      try { sock.send(Buffer.from(beacon), 18999, '127.0.0.1'); } catch {}
      fetch(baseUrl(18940) + '/api/peers').catch(() => {});
    }, 400);
    try {
      const sD1 = await waitFor(async () => { const s = await selfOf(18940); return s && s.version === 'peer-v96' ? s : null; }, 15000, 200, 'nudge auto update');
      ok('发现网内新版设备后立即自动升级为 peer-v96', sD1.version === 'peer-v96');
    } finally { clearInterval(timer); }
  } catch (e) {
    ok('发现网内新版设备后立即自动升级为 peer-v96', false, e.message);
  }
  try { sock.close(); } catch {}
  killInst('nudge');
} catch (err) {
  fail++; failures.push('测试异常: ' + err.stack);
  console.error(err);
} finally {
  for (const name of [...children.keys()]) killInst(name);
  srv.close();
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
}
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('FAILED:', failures.join(' | ')); process.exit(1); }
process.exit(0);
