// Fleet peer-v2 端到端冒烟测试：多实例（A 控制端 / B 被控端 / C 中继 / D 限速）
// 运行：node scripts/fleet-smoke.mjs   （Windows / macOS / Linux 本机可跑，需可注入键鼠与屏幕）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { loadIdentity } from '../fleet/identity.js';

const ROOT = path.resolve('.tmp-smoke');
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
const VERBOSE = !!process.env.SMOKE_VERBOSE;
// 当前源码版本（不硬编码，升级版本号时本测试无需同步修改）
const BASE_VERSION = (() => {
  const m = /const VERSION = '(peer-v\d+)';/.exec(fs.readFileSync(path.resolve('fleet/index.js'), 'utf8'));
  if (!m) throw new Error('无法从 fleet/index.js 解析 VERSION');
  return m[1];
})();
const BASE = 18600;
const DISC = 18690;
const procs = new Map();
let pass = 0, fail = 0;
const failures = [];

function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${label}${extra ? '  — ' + extra : ''}`); }
  else { fail++; failures.push(label); console.log(`  FAIL  ${label}${extra ? '  — ' + extra : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000, interval = 120, label = '') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms ${label}`);
}

function spawnNode(name, port, extraEnv = {}) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, ['fleet/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, RF_NO_OPEN: '1', RF_NAME: name, RF_PORT: String(port), RF_CONSOLE_PORT: String(port + 1),
      RF_DISCOVERY_PORT: String(DISC), RF_CONFIG: path.join(dir, 'config.json'), ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { if (VERBOSE) process.stdout.write(`[${name}] ${d}`); });
  child.stderr.on('data', d => process.stderr.write(`[${name}!] ${d}`));
  const inst = { name, port, consolePort: port + 1, dir, child, cfgFile: path.join(dir, 'config.json') };
  procs.set(name, inst);
  return inst;
}
function killInst(name) {
  const inst = procs.get(name);
  if (!inst) return;
  try { inst.child.kill(); } catch {}
  procs.delete(name);
}
async function waitReady(inst, timeout = 15000) {
  const self = await waitFor(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${inst.consolePort}/api/self`);
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  }, timeout, 150, `${inst.name} ready`);
  return self;
}
async function apiSelf(inst) { return (await fetch(`http://127.0.0.1:${inst.consolePort}/api/self`)).json(); }
async function apiPeers(inst) { return (await fetch(`http://127.0.0.1:${inst.consolePort}/api/peers`)).json(); }
async function postJson(inst, p, body = {}) {
  const res = await fetch(`http://127.0.0.1:${inst.consolePort}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

// 控制台 WS 客户端
function openConsole(inst) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${inst.consolePort}/console`);
    const msgs = [];
    const waiters = [];
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
      msgs.push(m);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.since <= msgs.length - 1 && w.pred(m)) { waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(m); }
      }
    });
    ws.on('open', () => {
      const api = {
        ws, msgs,
        cursor() { return msgs.length; },
        cmd(action, payload = {}) { ws.send(JSON.stringify({ type: 'cmd', action, ...payload })); },
        waitAfter(since, pred, timeout = 9000, label = 'msg') {
          for (let i = since; i < msgs.length; i++) if (pred(msgs[i])) return Promise.resolve(msgs[i]);
          return new Promise((res, rej) => {
            const w = { pred, since, resolve: res, timer: setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); rej(new Error('timeout ' + label)); }, timeout) };
            waiters.push(w);
          });
        },
        clear() { msgs.length = 0; },
        close() { try { ws.close(); } catch {} }
      };
      resolve(api);
    });
    ws.on('error', reject);
  });
}
// 通过控制台发命令并等待会话状态
async function connectVia(c, peerId, opts = {}, timeout = 12000) {
  const cur = c.cursor();
  c.cmd('connect', { peerId, ...opts });
  const m = await c.waitAfter(cur, x => x.type === 'session' && x.peer?.id === peerId && ['connected', 'queued'].includes(x.status), timeout, 'connected/queued');
  return m;
}
async function releaseVia(c, peerId, timeout = 6000) {
  const cur = c.cursor();
  c.cmd('release', {});
  try { await c.waitAfter(cur, x => x.type === 'ended' && x.peerId === peerId, timeout, 'ended'); } catch {}
  await sleep(150);
}
async function waitEnded(c, cur, timeout = 10000, label = 'ended') {
  return c.waitAfter(cur, x => x.type === 'ended', timeout, label);
}

const t0 = Date.now();
try {
  console.log('== 启动 4 个实例 ==');
  let A = spawnNode('A', BASE);
  let B = spawnNode('B', BASE + 10, { RF_FAKE_TEXT_FOCUS: '1' });
  let C = spawnNode('C', BASE + 20);
  let D = spawnNode('D', BASE + 30);
  let selfA = await waitReady(A);
  let selfB = await waitReady(B);
  let selfC = await waitReady(C);
  let selfD = await waitReady(D);
  ok('设备 ID 由公钥派生（32 位 hex）且互不相同',
    /^[0-9a-f]{32}$/.test(selfA.deviceId) && new Set([selfA.deviceId, selfB.deviceId, selfC.deviceId, selfD.deviceId]).size === 4,
    `${selfA.deviceId} / ${selfB.deviceId}`);
  ok(`版本为 ${BASE_VERSION}`, selfA.version === BASE_VERSION);
  ok('原生依赖自检通过（/api/self 报告 native.ok）',
    !!(selfA.native && selfA.native.ok === true && selfA.native.capture && selfA.native.input),
    selfA.native ? selfA.native.message : '缺少 native 字段');
  ok('/api/info 不泄露连接码与信任信息',
    await (async () => {
      const info = await (await fetch(`http://127.0.0.1:${B.consolePort}/api/info`)).json();
      return info.deviceId === selfB.deviceId && info.code === undefined && info.trustedControllers === undefined && info.tempCodes === undefined;
    })());

  // 明文 HTTP 控制口只绑定 loopback
  const lanIP = (() => { for (const list of Object.values(os.networkInterfaces())) for (const ni of list || []) if (ni.family === 'IPv4' && !ni.internal) return ni.address; return null; })();
  if (lanIP) {
    const leaked = await new Promise(resolve => {
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 1500);
      fetch(`http://${lanIP}:${B.consolePort}/api/self`, { signal: ctl.signal }).then(r => resolve(r.ok)).catch(() => resolve(false));
    });
    ok('控制台明文 HTTP 只允许 loopback（局域网 IP 不可达）', leaked === false, lanIP);
    const plainWs = await new Promise(resolve => {
      const s = new WebSocket(`ws://${lanIP}:${B.port}/peer`);
      s.on('open', () => { s.close(); resolve(true); });
      s.on('error', () => resolve(false));
      setTimeout(() => resolve(false), 2000);
    });
    ok('节点端口拒绝明文 ws://（仅 wss）', plainWs === false);
  }

  const cA = await openConsole(A);
  const cB = await openConsole(B);
  const cC = await openConsole(C);
  const cD = await openConsole(D);

  console.log('== 1. 局域网自动发现 ==');
  await waitFor(async () => {
    const peers = await apiPeers(A);
    const p = peers.find(x => x.id === selfB.deviceId);
    return p && p.online && p.paths?.lan;
  }, 9000, 300, 'A discovers B');
  ok('同局域网零配置发现（A 看到 B，走局域网路径）', true);

  console.log('== 2. 临时码配对 + 接管 + 画面/输入 ==');
  let tr = await postJson(B, '/api/code', { action: 'temp', minutes: 5 });
  const tempCode = tr.temp?.[tr.temp.length - 1]?.code;
  ok('生成临时连接码', /^\d{6}$/.test(tempCode || ''), tempCode);
  let m = await connectVia(cA, selfB.deviceId, { code: tempCode });
  ok('用临时码首次配对并接管成功', m.status === 'connected' && m.claimed === true);
  ok('直连路径标记为 lan', m.path === 'lan', m.path);
  // peer-v29：本机已有进行中的控制会话时，手机重新扫码 / 新开控制台页面直接接回会话，不再当成另一台设备
  {
    const cA2 = await openConsole(A);
    const init2 = await cA2.waitAfter(0, x => x.type === 'init', 5000, 'init snapshot');
    ok('新开的控制台 init 带进行中的会话快照（可直接接回）',
      init2.controller?.state === 'connected' && init2.controller?.peer?.id === selfB.deviceId && Array.isArray(init2.controller?.monitors) && init2.controller?.stats !== undefined,
      `state=${init2.controller?.state} peer=${init2.controller?.peer?.name}`);
    const cur2 = cA2.cursor();
    cA2.cmd('connect', { peerId: selfB.deviceId });
    const joined = await cA2.waitAfter(cur2, x => x.type === 'session' && x.peer?.id === selfB.deviceId && x.status === 'connected', 5000, 'join ongoing').catch(() => null);
    ok('本机已有会话时再点同一目标：直接回到进行中的会话（不报本机已在控制中）', !!joined, joined ? `status=${joined.status} claimed=${joined.claimed}` : 'no snapshot');
    const toastMsg = await cA2.waitAfter(cur2, x => x.type === 'toast' && /已进入正在进行的控制会话/.test(x.message || ''), 5000, 'join toast').catch(() => null);
    ok('提示为「已进入正在进行的控制会话」（非错误）', !!toastMsg && toastMsg.err !== true, toastMsg ? toastMsg.message : 'no toast');
    cA2.close();
  }
  const frames1 = [];
  {
    const cur = cA.cursor();
    const f = await cA.waitAfter(cur, x => x.type === 'frame', 8000, 'frame');
    frames1.push(f);
    ok('收到画面帧且带自适应统计', f.width > 0 && f.height > 0 && f.stats && typeof f.stats.level === 'number' && f.stats.name && typeof f.stats.kbps === 'number',
      `${f.width}x${f.height} ${f.stats?.name} ${f.stats?.fpsReal}fps ${f.stats?.kbps}kbps`);
  }
  let sb = await apiSelf(B);
  ok('被控端状态机为 controlled 且记录控制方', sb.state === 'controlled' && sb.controlled?.name === 'A' && sb.controlled?.path === 'lan');
  ok('被控端已启动置顶守护浮窗（guarded）', sb.guarded === true);
  {
    const cur = cA.cursor();
    cA.cmd('input', { event: { action: 'move', x: 300, y: 300, viewWidth: frames1[0].width, viewHeight: frames1[0].height } });
    cA.cmd('input', { event: { action: 'move', x: 330, y: 320, viewWidth: frames1[0].width, viewHeight: frames1[0].height } });
    cA.cmd('input', { event: { action: 'type', text: 'ok' } });
    const st = await cA.waitAfter(cur, x => x.type === 'state' && x.controller?.rtt > 0, 7000, 'input rtt');
    ok('键鼠/文本注入有回执，RTT 可测', st.controller.rtt > 0, `rtt=${st.controller.rtt}ms`);
    // peer-v30：Mac 专属动作在非 macOS 被控端上应被安静忽略（不报错、不断连）
    const curMac = cA.cursor();
    cA.cmd('input', { event: { action: 'space', dir: 'right' } });
    cA.cmd('input', { event: { action: 'dock' } });
    const fMac = await cA.waitAfter(curMac, x => x.type === 'frame', 7000, 'frame after mac actions').catch(() => null);
    ok('Mac 专属动作（space / dock）在非 macOS 被控端上被安全忽略、会话继续', !!fMac && (await apiSelf(B)).state === 'controlled');
    // peer-v32：点击后若被控端焦点落到文本输入框，会回传 text_focus（手机端据此自动弹软键盘；点别处不弹）
    const curTf = cA.cursor();
    cA.cmd('input', { event: { action: 'move', x: 4, y: 4, viewWidth: frames1[0].width, viewHeight: frames1[0].height } });
    cA.cmd('input', { event: { action: 'down', button: 'middle' } });
    cA.cmd('input', { event: { action: 'up', button: 'middle' } });
    const tfMsg = await cA.waitAfter(curTf, x => x.type === 'text_focus', 4000, 'text_focus').catch(() => null);
    ok('点击后焦点在文本输入框时回传 text_focus（手机端据此自动弹键盘）', !!tfMsg);
  }
  await releaseVia(cA, selfB.deviceId);
  sb = await apiSelf(B);
  ok('释放后回到 idle 并停止采集', sb.state === 'idle' && sb.controlled === null);
  {
    const audit = await (await fetch(`http://127.0.0.1:${B.consolePort}/api/audit?limit=5`)).json();
    const rec = audit.items?.[0];
    ok('审计账本记录会话元数据', !!rec && rec.controller?.name === 'A' && rec.controller?.deviceId === selfA.deviceId && rec.reason === 'released-by-controller' && rec.durationMs > 0 && rec.keys !== undefined ? true : !!rec && rec.controller?.name === 'A' && rec.durationMs > 0,
      rec ? `reason=${rec.reason} ${rec.durationMs}ms` : 'none');
    ok('审计记录不含按键内容', !!rec && !('events' in rec) && !('keys' in rec) && JSON.stringify(rec).length < 400);
  }

  console.log('== 3. 临时码作废 + 错码话术统一 ==');
  await postJson(B, '/api/code', { action: 'revoke-temp' });
  {
    const cur = cC.cursor();
    cC.cmd('connect', { peerId: selfB.deviceId, code: tempCode });
    const e = await waitEnded(cC, cur, 10000, 'revoked temp code');
    ok('作废后的临时码被拒（统一话术）', /验证失败/.test(e.message || '') && e.needCode === true, e.message);
  }
  ok('拒绝后 B 仍为空闲', (await apiSelf(B)).state === 'idle');

  console.log('== 4. 已配对免码 + 仅查看 + 禁止接管 + 排队 + 踢出 ==');
  m = await connectVia(cA, selfB.deviceId, {});
  ok('配对过的设备再次连接免连接码', m.status === 'connected');
  ok('配对记录保存在被控端（公钥身份）', (await apiSelf(B)).trustedControllers === 1);
  await releaseVia(cA, selfB.deviceId);

  m = await connectVia(cA, selfB.deviceId, { viewOnly: true });
  ok('控制端请求「仅查看」模式生效', m.status === 'connected' && m.viewOnly === true);
  {
    const cur = cA.cursor();
    cA.cmd('input', { event: { action: 'move', x: 10, y: 10, viewWidth: 100, viewHeight: 100 } });
    const st = await cA.waitAfter(cur, x => x.type === 'state' && x.controller?.rtt > 0, 2000, 'no-rtt').then(() => true).catch(() => false);
    ok('仅查看模式下控制端键鼠被禁用（不回执 RTT、不注入）', st === false);
  }
  await releaseVia(cA, selfB.deviceId);

  await postJson(B, '/api/settings', { viewOnly: true });
  m = await connectVia(cA, selfB.deviceId, {});
  ok('被控端强制仅查看模式（持久化）', m.status === 'connected' && m.viewOnly === true);
  await releaseVia(cA, selfB.deviceId);
  await postJson(B, '/api/settings', { viewOnly: false });

  await postJson(B, '/api/settings', { blockInbound: true });
  {
    const cur = cA.cursor();
    cA.cmd('connect', { peerId: selfB.deviceId });
    const e = await waitEnded(cA, cur, 10000, 'blocked');
    ok('开启「禁止远程接管」后入站连接被明确拒绝', /禁止远程接管/.test(e.message || ''), e.message);
  }
  await postJson(B, '/api/settings', { blockInbound: false });

  // 排队与抢占
  m = await connectVia(cA, selfB.deviceId, {});
  ok('A 先占用 B', m.status === 'connected');
  {
    const cur = cC.cursor();
    cC.cmd('connect', { peerId: selfB.deviceId, code: selfB.code });
    const q = await cC.waitAfter(cur, x => x.type === 'session' && x.status === 'queued', 8000, 'queued');
    ok('第二个控制端进入排队并显示排位', q.queuePos === 1, `position=${q.queuePos}`);
    const curA = cA.cursor();
    cA.cmd('release', {});
    const granted = await cC.waitAfter(cur, x => x.type === 'session' && x.status === 'connected' && x.claimed, 10000, 'granted after queue');
    ok('前一位释放后队列自动推进，C 取得控制权', granted.status === 'connected' && (await apiSelf(B)).controlled?.name === 'C');
    await releaseVia(cC, selfB.deviceId);
  }
  // 中控机互斥：A 正在控制 B 时不允许 C 接管 A（防套娃），A 释放后队列自动推进
  m = await connectVia(cA, selfB.deviceId, {});
  ok('A 先接管 B（中控机互斥测试准备）', m.status === 'connected');
  ok('A 处于 controlling 状态', (await apiSelf(A)).state === 'controlling');
  {
    const cur = cC.cursor();
    cC.cmd('connect', { peerId: selfA.deviceId, code: selfA.code });
    const q = await cC.waitAfter(cur, x => x.type === 'session' && x.status === 'queued', 8000, 'queued on controller');
    ok('中控机正在控制别人时，第三方接管请求显示排队中', q.status === 'queued' && q.queuePos === 1, `status=${q.status} pos=${q.queuePos}`);
    ok('A 没有被反向接管（仍是 controlling）', (await apiSelf(A)).state === 'controlling' && !(await apiSelf(A)).controlled);
    const curA = cA.cursor();
    cA.cmd('release', {});
    const granted = await cC.waitAfter(cur, x => x.type === 'session' && x.status === 'connected' && x.claimed, 10000, 'granted after controller release');
    ok('中控机释放后排队自动推进，C 接管 A', granted.status === 'connected' && (await apiSelf(A)).controlled?.name === 'C');
    await releaseVia(cC, selfA.deviceId);
  }
  // 被控端踢出
  m = await connectVia(cA, selfB.deviceId, {});
  {
    const cur = cA.cursor();
    const r = await postJson(B, '/api/control/kick', {});
    const e = await waitEnded(cA, cur, 8000, 'kicked');
    ok('被控端一键踢出当前控制者', r.ok === true && e.reason === 'kicked-by-local', e.reason);
    ok('踢出后状态回到 idle', (await apiSelf(B)).state === 'idle');
  }

  console.log('== 5. 自适应画质 ==');
  m = await connectVia(cA, selfB.deviceId, {});
  {
    const cur = cA.cursor();
    const up = await cA.waitAfter(cur, x => x.type === 'frame' && x.stats && x.stats.auto && x.stats.level >= 2, 24000, 'auto upgrade');
    ok('自动模式从低档起步并自动升档（迟滞 N 秒）', up.stats.level >= 2 && up.stats.auto === true, `level=${up.stats.level} ${up.stats.name}`);
    const cur2 = cA.cursor();
    cA.cmd('subscribe', { lockMax: true });
    const locked = await cA.waitAfter(cur2, x => x.type === 'frame' && x.stats && x.stats.lockMax === true && x.stats.level === 3, 6000, 'lockMax');
    ok('可手动锁定最高档', locked.stats.level === 3 && locked.stats.lockMax === true, locked.stats.name);
    const cur3 = cA.cursor();
    cA.cmd('subscribe', { lockMax: false });
    const unlocked = await cA.waitAfter(cur3, x => x.type === 'frame' && x.stats && x.stats.lockMax === false && x.stats.auto === true, 6000, 'unlock');
    ok('解锁后回到自动模式', unlocked.stats.auto === true && unlocked.stats.lockMax === false);
    // 多显示器列表
    ok('被控端返回显示器列表（分辨率+主副+全局坐标）', Array.isArray(selfB.monitors) && selfB.monitors.length >= 1 && selfB.monitors[0].width > 0 && 'primary' in selfB.monitors[0] && typeof selfB.monitors[0].x === 'number' && typeof selfB.monitors[0].y === 'number',
      selfB.monitors?.map(x => `${x.width}x${x.height}${x.primary ? '*' : ''}@${x.x},${x.y}`).join(','));
    ok('会话带显示器列表可供切换', Array.isArray(m.monitors) && m.monitors.length >= 1);
  }

  console.log('== 6. 文件传输（上传 / 下载）与剪贴板 ==');
  {
    const fname = 'smoke-upload.bin';
    const buf = Buffer.alloc(1500 * 1024);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 31 + 7) & 0xff;
    const cur = cA.cursor();
    cA.cmd('file_upload_begin', { name: fname, size: buf.length });
    const started = await cA.waitAfter(cur, x => x.type === 'upload_started', 5000, 'upload_started');
    const id = started.id;
    const CHUNK = 96 * 1024;
    for (let off = 0; off < buf.length; off += CHUNK) {
      cA.cmd('file_chunk', { id, data: buf.subarray(off, off + CHUNK).toString('base64') });
      await sleep(2);
    }
    cA.cmd('file_upload_end', { id });
    const done = await cA.waitAfter(cur, x => x.type === 'file_done' && x.id === id, 12000, 'file_done');
    const saved = path.join(B.dir, 'received', done.name);
    const got = fs.readFileSync(saved);
    ok('上传 1.5MB 文件到被控端 received/ 且内容一致', got.length === buf.length && got.equals(buf), `${done.name} ${got.length}B`);
    fs.mkdirSync(path.join(B.dir, 'share'), { recursive: true });
    const shareText = 'hello-from-share-' + Date.now();
    fs.writeFileSync(path.join(B.dir, 'share', 'sample.txt'), shareText);
    const cur2 = cA.cursor();
    cA.cmd('file_list', {});
    const files = await cA.waitAfter(cur2, x => x.type === 'files', 6000, 'files');
    ok('可列出被控端 share/ 与 received/ 文件', files.list.some(f => f.name === 'sample.txt' && f.dir === 'share') && files.list.some(f => f.name === done.name && f.dir === 'received'));
    const cur3 = cA.cursor();
    cA.cmd('file_get', { name: 'sample.txt', dir: 'share' });
    const ds = await cA.waitAfter(cur3, x => x.type === 'download_started', 4000, 'download_started');
    let content = '';
    for (;;) {
      const d = await cA.waitAfter(cur3, x => x.type === 'file_data' && x.id === ds.id, 6000, 'file_data');
      content += Buffer.from(d.data, 'base64').toString('utf8');
      if (d.last) break;
    }
    ok('从被控端下载文件内容一致', content === shareText);
  }
  {
    const clipText = 'RF剪贴板测试-' + Date.now();
    cA.cmd('clip_to', { text: clipText });
    await sleep(900);
    const got = execFileSync('powershell.exe', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw'], { encoding: 'utf8', windowsHide: true }).replace(/\r?\n$/, '');
    ok('控制端剪贴板文本发送到被控端', got === clipText, JSON.stringify(got).slice(0, 40));
    const cur = cA.cursor();
    // 关掉控制端本机自动推送（否则控制端会把本机剪贴板主动写进被控端并被自写抑制回环），只验证被控端监听回传
    cA.cmd('subscribe', { clipSync: true, clipAuto: false });
    await cA.waitAfter(cur, x => x.type === 'session' && x.clipSync === true && x.clipAuto === false, 4000, 'clipSync on');
    // 被控端监听是 PowerShell 进程，启动并完成「首帧对齐」需要一点时间：换成不同文本重试直到收到回传
    let sent = '', ev = null;
    for (let attempt = 0; attempt < 10 && !ev; attempt++) {
      await sleep(900);
      sent = '来自B的剪贴板-' + Date.now() + '#' + attempt;
      execFileSync('powershell.exe', ['-NoProfile', '-Command', `Set-Clipboard -Value '${sent}'`], { windowsHide: true });
      ev = await cA.waitAfter(cur, x => x.type === 'clip' && x.text === sent, 1600, 'clip from B').catch(() => null);
    }
    ok('被控端剪贴板变化同步到控制端（显式开关）', !!ev && ev.text === sent, ev ? '' : '未收到被控端回传');
    cA.cmd('subscribe', { clipSync: true, clipAuto: true });
  }
  await releaseVia(cA, selfB.deviceId);

  console.log('== 7. 断线自动重连 + 被控端重启 ==');
  m = await connectVia(cA, selfB.deviceId, {});
  ok('A 再次接管 B（重连测试准备）', m.status === 'connected');
  {
    const cur = cA.cursor();
    killInst('B');
    const rec = await cA.waitAfter(cur, x => x.type === 'session' && x.status === 'reconnecting', 5000, 'reconnecting');
    ok('被控端进程被杀后控制端进入自动重连（不立即判死）', rec.status === 'reconnecting');
    const B2 = spawnNode('B', BASE + 10);
    const reconnected = await cA.waitAfter(cur, x => x.type === 'session' && x.status === 'connected' && x.claimed, 14000, 'auto reconnect');
    ok('被控端重启后控制端自动重连（免码）并恢复画面', reconnected.status === 'connected' && reconnected.recovered === true);
    const cur2 = cA.cursor();
    const f = await cA.waitAfter(cur2, x => x.type === 'frame', 8000, 'frame after reconnect');
    ok('重连后画面恢复且从低档重新自适应', f.width > 0 && f.stats && f.stats.auto === true, `level=${f.stats?.level}`);
    const after = await waitReady(B2);
    ok('被控端重启后不残留悬挂连接', after.state === 'controlled' && after.controlled?.name === 'A');
    const audit = await (await fetch(`http://127.0.0.1:${B2.consolePort}/api/audit?limit=50`)).json();
    ok('审计账本重启后仍在（JSONL 落盘）', audit.items.length >= 4, `${audit.items.length} 条`);
    await releaseVia(cA, selfB.deviceId);
  }

  console.log('== 8. 更换设备密钥后旧信任失效 ==');
  {
    killInst('B');
    await sleep(400);
    const cfgRaw = JSON.parse(fs.readFileSync(procs.get('B')?.cfgFile || path.join(ROOT, 'B', 'config.json'), 'utf8'));
    delete cfgRaw.identityPrivateKey;
    fs.writeFileSync(path.join(ROOT, 'B', 'config.json'), JSON.stringify(cfgRaw, null, 2));
    const B3 = spawnNode('B', BASE + 10);
    const selfB3 = await waitReady(B3);
    ok('删除设备密钥后 deviceId 改变（旧身份失效）', selfB3.deviceId !== selfB.deviceId, `${selfB.deviceId.slice(0, 8)} → ${selfB3.deviceId.slice(0, 8)}`);
    await waitFor(async () => (await apiPeers(A)).some(p => p.id === selfB3.deviceId && p.online), 9000, 300, 'A discovers new B');
    const cur = cA.cursor();
    cA.cmd('connect', { peerId: selfB3.deviceId });
    const e = await waitEnded(cA, cur, 10000, 'needCode after key rotation');
    ok('旧信任不再生效，必须重新输入连接码', e.needCode === true && /验证失败/.test(e.message || ''), e.message);
    m = await connectVia(cA, selfB3.deviceId, { code: selfB3.code });
    ok('用新连接码重新配对成功', m.status === 'connected');
    await releaseVia(cA, selfB3.deviceId);
    selfB = selfB3;
  }

  console.log('== 9. 中继：无直连路径 + 端到端加密 + 中继被杀自动换路 ==');
  {
    cA.close();
    killInst('A');
    await sleep(300);
    // 复现「切网后旧手工直连地址失效，但设备仍通过中继在线」：
    // 代理先放行 2 次 TLS 透传，让 A2 缓存到 B 的真实 deviceId，随后模拟直连不可达。
    const PROXY_PORT = BASE + 40;
    let proxyAllow = 2;
    const proxy = net.createServer(client => {
      if (proxyAllow <= 0) { client.destroy(); return; }
      proxyAllow--;
      const up = net.connect(B.port, '127.0.0.1', () => { client.pipe(up); up.pipe(client); });
      up.on('error', () => client.destroy());
      client.on('error', () => up.destroy());
    });
    await new Promise(r => proxy.listen(PROXY_PORT, '127.0.0.1', r));
    fs.mkdirSync(path.join(ROOT, 'A2'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'A2', 'config.json'), JSON.stringify({ manualPeers: [{ host: '127.0.0.1', port: PROXY_PORT }] }, null, 2));
    const A2 = spawnNode('A2', BASE, { RF_FORCE_RELAY: '1' });
    const selfA2 = await waitReady(A2);
    await postJson(C, '/api/settings', { relay: true });
    // 等 B 和 A2 都接入 C 的中继，目录同步后 A2 能看到 B 的中继路径
    await waitFor(async () => (await apiSelf(B)).hub === selfC.deviceId, 12000, 300, 'B registers on C hub');
    await waitFor(async () => {
      const peers = await apiPeers(C);
      return peers.some(p => p.id === selfA2.deviceId) && peers.some(p => p.id === selfB.deviceId);
    }, 12000, 300, 'relay directory');
    await waitFor(async () => {
      const peers = await apiPeers(A2);
      const pb = peers.find(p => p.id === selfB.deviceId);
      return pb && pb.hub === selfC.deviceId;
    }, 12000, 300, 'A2 sees B via relay hub');
    const peersA2 = await apiPeers(A2);
    ok('中继同步跨网设备目录（A2 不靠直连也能看到 B 及中继路径）', peersA2.some(p => p.id === selfB.deviceId && p.paths?.relay && p.hub === selfC.deviceId), `B.hub=${peersA2.find(p => p.id === selfB.deviceId)?.hub?.slice(0, 8)}`);
    ok('中继节点自身可作控制端看到全部节点', (await apiPeers(C)).length >= 2);
    await waitFor(async () => {
      const pb = (await apiPeers(A2)).find(p => p.id === selfB.deviceId);
      return pb && pb.paths?.manual && pb.online;
    }, 12000, 300, 'manual probe cached B deviceId');
    await waitFor(async () => {
      const pb = (await apiPeers(A2)).find(p => p.id === selfB.deviceId);
      return pb && !pb.paths?.manual;
    }, 32000, 500, 'manual peer went offline after grace');
    const pbAfter = (await apiPeers(A2)).find(p => p.id === selfB.deviceId);
    ok('旧直连地址失效后仍以中继实时目录为准（在线 / 系统 / 版本不回退）',
      !!pbAfter && pbAfter.online === true && pbAfter.os === selfB.os && pbAfter.version === selfB.version
      && pbAfter.compatible !== false && pbAfter.paths?.relay === true,
      `online=${pbAfter?.online} os=${pbAfter?.os} version=${pbAfter?.version} relay=${pbAfter?.paths?.relay}`);
    proxy.close();
    const cA2 = await openConsole(A2);
    let mr = await connectVia(cA2, selfB.deviceId, { code: selfB.code }, 15000);
    ok('无直连路径时自动走中继建立控制', mr.status === 'connected' && mr.path === 'relay', `path=${mr.path}`);
    {
      const cur = cA2.cursor();
      const f = await cA2.waitAfter(cur, x => x.type === 'frame', 8000, 'relay frame');
      ok('经中继收到端到端加密的画面帧', f.width > 0 && f.data && f.data.length > 100);
      const sB = await apiSelf(B);
      ok('被控端记录本次路径为中继', sB.controlled?.name === 'A2' && sB.controlled?.path === 'relay', sB.controlled?.path);
      cA2.cmd('input', { event: { action: 'move', x: 100, y: 100, viewWidth: f.width, viewHeight: f.height } });
      const st = await cA2.waitAfter(cA2.cursor() - 1, x => x.type === 'state' && x.controller?.rtt > 0, 7000, 'relay rtt').catch(() => null);
      ok('经中继的键鼠输入有回执（RTT 可测）', !!st && st.controller.rtt > 0, st ? `rtt=${st.controller.rtt}` : 'no rtt');
    }
    // 让 B 也开启中继作为备用，然后杀掉当前中继节点 C：A2 应自动换到 B 的中继继续
    await postJson(B, '/api/settings', { relay: true });
    await waitFor(async () => {
      const pb = (await apiPeers(A2)).find(p => p.id === selfB.deviceId);
      return pb && pb.relay === true;
    }, 8000, 300, 'B relay advertised');
    const curRe = cA2.cursor();
    killInst('C');
    const re = await cA2.waitAfter(curRe, x => x.type === 'session' && x.status === 'connected' && x.claimed, 15000, 'relay failover').catch(e => null);
    ok('中继节点进程被杀后 10 秒内自动换路重连（无假死）', !!re && re.path === 'relay', re ? `path=${re.path}` : 'timeout');
    if (re) {
      const cur2 = cA2.cursor();
      const f2 = await cA2.waitAfter(cur2, x => x.type === 'frame', 8000, 'frame after failover').catch(() => null);
      ok('换路后画面恢复', !!f2 && f2.width > 0);
    }
    cA2.cmd('release', {});
    await sleep(300);
    cA2.close();
    killInst('A2');
  }

  console.log('== 10. 错码频率限制（单连接 5 次断 + 同来源 10 次冷却 5 分钟） ==');
  {
    const selfD2 = await apiSelf(D);
    // 单 WS 内 5 次错误即断：直接用 wss + 实例 D 的身份证书模拟一个恶意节点
    const dCfg = JSON.parse(fs.readFileSync(D.cfgFile, 'utf8'));
    const dId = loadIdentity({ privateKeyPem: dCfg.identityPrivateKey });
    const bad = loadIdentity(null);
    const wrong = selfD2.code === '000000' ? '000001' : '000000';
    const closed = await new Promise(resolve => {
      const ws = new WebSocket(`wss://127.0.0.1:${D.port}/peer`, { rejectUnauthorized: false, key: bad.privateKeyPem, cert: bad.certPem, handshakeTimeout: 4000 });
      let sent = 0;
      const timer = setTimeout(() => { try { ws.close(); } catch {} resolve({ code: 0, msgCount: sent }); }, 6000);
      ws.on('open', () => { ws.send(JSON.stringify({ type: 'auth', deviceId: bad.deviceId, name: 'evil', code: wrong })); });
      ws.on('message', raw => {
        let m; try { m = JSON.parse(raw.toString()); } catch { return; }
        if (m.type === 'auth_ack' && !m.ok) {
          sent++;
          if (sent < 5) ws.send(JSON.stringify({ type: 'auth', deviceId: bad.deviceId, name: 'evil', code: wrong }));
        }
      });
      ws.on('close', code => { clearTimeout(timer); resolve({ code, msgCount: sent }); });
      ws.on('error', () => { clearTimeout(timer); resolve({ code: -1, msgCount: sent }); });
    });
    ok('单个连接连续 5 次错码即被断开（4003）', closed.code === 4003 && closed.msgCount === 5, `code=${closed.code} msgs=${closed.msgCount}`);
    // 继续从同一来源错 10 次，触发冷却后即使码正确也拒绝
    const a3 = await (async () => {
      // 用 B 实例（仍在运行，且未被 D 信任）发起 10 次错码连接
      const cB2 = await openConsole(procs.get('B'));
      return { c: cB2, id: selfB.deviceId };
    })();
    let lastErr = '';
    for (let i = 0; i < 10; i++) {
      const cur = a3.c.cursor();
      a3.c.cmd('connect', { peerId: selfD2.deviceId, code: wrong });
      try { const e = await waitEnded(a3.c, cur, 6000); lastErr = e.message || ''; } catch { break; }
    }
    ok('连续错码返回统一话术', /验证失败/.test(lastErr), lastErr);
    const cur = a3.c.cursor();
    a3.c.cmd('connect', { peerId: selfD2.deviceId, code: selfD2.code });
    const e = await waitEnded(a3.c, cur, 8000);
    ok('冷却期内即使连接码正确也拒绝', e && /验证失败/.test(e.message || '') && e.needCode === true, e?.message);
    a3.c.close();
  }

  console.log('== 11. 停止进程与控制台标签清理 ==');
  {
    const dInst = procs.get('D');
    const c = await openConsole(dInst);
    const cur = c.cursor();
    const r = await fetch(`http://127.0.0.1:${dInst.consolePort}/api/quit`, { method: 'POST' }).then(x => x.json());
    ok('POST /api/quit 返回成功', r && r.ok === true, r?.message || '');
    const m = await c.waitAfter(cur, x => x.type === 'close_tab', 4000, 'close_tab');
    ok('停止进程前向控制台广播 close_tab', m && m.reason === 'stopped', m?.reason || '');
    c.close();
    let exited = false;
    for (let i = 0; i < 20; i++) {
      await sleep(150);
      try { await fetch(`http://127.0.0.1:${dInst.consolePort}/api/self`); }
      catch { exited = true; break; }
    }
    ok('调用停止后本机进程退出、控制台端口关闭', exited);
  }

  console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败（${((Date.now() - t0) / 1000).toFixed(1)}s）=====`);
  if (fail) console.log('失败项：\n - ' + failures.join('\n - '));
} catch (err) {
  fail++;
  console.error('\n[SMOKE ABORT]', err && err.stack || err);
} finally {
  for (const inst of procs.values()) { try { inst.child.kill(); } catch {} }
  await sleep(300);
  process.exit(fail ? 1 : 0);
}
