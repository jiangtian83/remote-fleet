// 独立中继（relay/server.mjs）端到端冒烟测试：
// 验证目录只包含真正接入中继的设备（不泄漏局域网邻居）、中继自身不作为可控设备显示、
// 目录稳定不闪烁、瞬断重连后恢复、删除手动中继后不再自动重连。
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { loadIdentity } from '../fleet/identity.js';

const ROOT = path.resolve('.tmp-relay-smoke');
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
const VERBOSE = !!process.env.SMOKE_VERBOSE;
const RELAY_PORT = 18860;
const BASE = 18800;
const DISC_A = 18890;
const DISC_LAN = 18892;
const procs = new Map();
let pass = 0, fail = 0;
const failures = [];

function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${label}${extra ? '  — ' + extra : ''}`); }
  else { fail++; failures.push(label); console.log(`  FAIL  ${label}${extra ? '  — ' + extra : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000, interval = 150, label = '') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms ${label}`);
}
function killProc(key) {
  const inst = procs.get(key);
  if (!inst) return;
  try { inst.child.kill(); } catch {}
  procs.delete(key);
}

let relayChild = null;
let relayLog = '';
async function startRelay() {
  const child = spawn(process.execPath, ['relay/server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, RF_RELAY_PORT: String(RELAY_PORT), RF_RELAY_HOST: '127.0.0.1', RF_RELAY_CONFIG: path.join(ROOT, 'relay-config.json'), RF_RELAY_NAME: 'Test-Relay' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  relayLog = '';
  child.stdout.on('data', d => { relayLog += String(d); if (VERBOSE) process.stdout.write('[relay] ' + d); });
  child.stderr.on('data', d => process.stderr.write('[relay!] ' + d));
  procs.set('relay', { child });
  relayChild = child;
  await waitFor(() => relayLog.includes('监听'), 8000, 100, 'relay listen');
}

function spawnNode(name, port, disc, extraEnv = {}) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, ['fleet/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, RF_NO_OPEN: '1', RF_NAME: name, RF_PORT: String(port), RF_CONSOLE_PORT: String(port + 1),
      RF_DISCOVERY_PORT: String(disc), RF_CONFIG: path.join(dir, 'config.json'), RF_UPDATE_NO_AUTO: '1', ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { if (VERBOSE) process.stdout.write(`[${name}] ` + d); });
  child.stderr.on('data', d => process.stderr.write(`[${name}!] ` + d));
  const inst = { name, port, consolePort: port + 1, dir, child };
  procs.set(name, inst);
  return inst;
}
async function waitReady(inst) {
  return waitFor(async () => {
    try { const r = await fetch(`http://127.0.0.1:${inst.consolePort}/api/self`); if (r.ok) return await r.json(); } catch {}
    return null;
  }, 15000, 150, `${inst.name} ready`);
}
async function apiSelf(inst) { return (await fetch(`http://127.0.0.1:${inst.consolePort}/api/self`)).json(); }
async function apiPeers(inst) { return (await fetch(`http://127.0.0.1:${inst.consolePort}/api/peers`)).json(); }
async function postJson(inst, p, body = {}) {
  const res = await fetch(`http://127.0.0.1:${inst.consolePort}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}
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
    ws.on('open', () => resolve({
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
      close() { try { ws.close(); } catch {} }
    }));
    ws.on('error', reject);
  });
}

// 原始中继协议连接：不用 fleet 客户端，直接测中继自身的 relay_bp（出口背压）回报
function rawRelayClient(name) {
  return new Promise((resolve, reject) => {
    const identity = loadIdentity({}, () => {});
    const sock = tls.connect({ host: '127.0.0.1', port: RELAY_PORT, servername: 'rf.local', rejectUnauthorized: false, key: identity.privateKeyPem, cert: identity.certPem });
    const ws = new WebSocket(`wss://127.0.0.1:${RELAY_PORT}/relay`, { createConnection: () => sock, perMessageDeflate: false });
    const msgs = [];
    const waiters = [];
    const client = {
      ws, identity, msgs,
      send(obj) { ws.send(JSON.stringify(obj)); },
      waitFor(pred, timeout = 8000) {
        const hit = msgs.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const w = { pred, res, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error(`timeout ${name} raw wait`)); }, timeout) };
          waiters.push(w);
        });
      }
    };
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
      msgs.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.res(m); }
    });
    ws.on('error', reject);
    ws.on('open', () => {
      client.send({
        type: 'relay_hello', deviceId: identity.deviceId, entries: [],
        self: { id: identity.deviceId, name, os: process.platform, arch: process.arch, screen: { width: 0, height: 0 }, version: 'peer-v21', proto: 1, state: 'idle', addrs: [] }
      });
      client.waitFor(m => m.type === 'relay_ready', 6000).then(() => resolve(client), reject);
    });
  });
}

try {
  console.log('== 独立中继：目录范围、稳定性与重连 ==');
  await startRelay();
  const A = spawnNode('A', BASE, DISC_A);
  const B = spawnNode('B', BASE + 20, DISC_LAN);
  const C = spawnNode('C', BASE + 40, DISC_LAN); // 与 B 同局域网，但不接中继
  const [selfA0, selfB0, selfC0] = await Promise.all([waitReady(A), waitReady(B), waitReady(C)]);

  // B 与 C 同局域网可互相发现
  await waitFor(async () => (await apiPeers(B)).some(p => p.id === selfC0.deviceId && p.online), 10000, 250, 'B discovers C on LAN');
  ok('同局域网 B 能发现未接中继的 C', true, selfC0.name);

  const addA = await postJson(A, '/api/manual', { addr: `127.0.0.1:${RELAY_PORT}` });
  const addB = await postJson(B, '/api/manual', { addr: `127.0.0.1:${RELAY_PORT}` });
  ok('手动添加中继被识别为中继节点（不是待升级的电脑）', addA.ok && addA.peer?.isRelayHub === true && addB.ok && addB.peer?.isRelayHub === true, `role=${addA.peer?.role}`);

  const connected = await waitFor(async () => {
    const [sa, sb] = await Promise.all([apiSelf(A), apiSelf(B)]);
    return !!(sa.hub && sb.hub && sa.hub === sb.hub);
  }, 10000, 200, 'A/B join relay').catch(() => false);
  const selfA = await apiSelf(A);
  const selfB = await apiSelf(B);
  const hubId = selfA.hub;
  ok('A、B 都接入独立中继', !!connected && !!hubId && selfB.hub === hubId, `hub=${String(hubId).slice(0, 8)}`);
  const relayName = selfA.hubName;
  ok('本机状态显示中继名称', relayName === 'Test-Relay', relayName);

  await waitFor(async () => {
    const list = await apiPeers(A);
    const b = list.find(p => p.id === selfB0.deviceId);
    return b && b.online && b.paths?.relay;
  }, 10000, 250, 'A sees B via relay');
  const peersA = await apiPeers(A);
  const bOnA = peersA.find(p => p.id === selfB0.deviceId);
  ok('A 经中继看到 B，且不会再被误标为同局域网', bOnA && bOnA.paths?.relay === true && bOnA.paths?.lan === false && bOnA.hub === hubId);
  ok('中继自身不出现在设备列表（不再显示“旧版需升级”）', !peersA.some(p => p.id === hubId || p.isRelayHub || p.role === 'relay' || /^relay-/.test(p.version || '')), `共 ${peersA.length} 台`);
  ok('B 的局域网邻居 C 不会被中继目录带到 A（不再跨网段显示整段电脑）', !peersA.some(p => p.id === selfC0.deviceId), `A 看到: ${peersA.map(p => p.name).join(', ')}`);

  // 稳定性：连续 6 秒采样，B 不能忽隐忽现
  let flapped = false;
  let samples = 0;
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    const list = await apiPeers(A);
    samples++;
    if (!list.some(p => p.id === selfB0.deviceId && p.online && p.paths?.relay)) { flapped = true; break; }
  }
  ok('中继目录稳定：6 秒内 B 持续在线、无闪烁', !flapped, `${samples} 次采样`);

  // 中继瞬断重启：A 的列表不应因中继短暂重启而丢掉 B，随后自动重连
  killProc('relay');
  let disappearedDuringRestart = false;
  for (let i = 0; i < 6; i++) {
    await sleep(300);
    const list = await apiPeers(A);
    if (!list.some(p => p.id === selfB0.deviceId)) disappearedDuringRestart = true;
  }
  ok('中继瞬断 2 秒内已在线设备不会从列表消失（目录本地缓存）', !disappearedDuringRestart);
  await startRelay();
  const reconnected = await waitFor(async () => {
    const s = await apiSelf(A);
    const sb = await apiSelf(B);
    return s.hub === hubId && sb.hub === hubId;
  }, 15000, 300, 'clients reconnect to relay').catch(() => false);
  ok('中继重启后 A、B 自动重连', !!reconnected);
  await waitFor(async () => (await apiPeers(A)).some(p => p.id === selfB0.deviceId && p.online && p.paths?.relay), 10000, 250, 'A sees B after relay restart');

  // 同一网段优先直连：B 虽然接入了中继，但控制同局域网的 C 必须走局域网直连（不走中继）
  {
    const cB = await openConsole(B);
    const cur = cB.cursor();
    cB.cmd('connect', { peerId: selfC0.deviceId, code: selfC0.code });
    const ev = await cB.waitAfter(cur, x => x.type === 'session' && x.peer?.id === selfC0.deviceId && ['connected', 'queued'].includes(x.status), 15000, 'B connects C');
    ok('同一网段优先局域网直连，不经过中继', ev.status === 'connected' && ev.path === 'lan' && ev.claimed === true, `path=${ev.path}`);
    cB.cmd('release', {});
    await sleep(300);
    cB.close();
    await sleep(200);
  }

  // 经中继手动「锁定最高画质」时，实际档位仍必须封顶在「标清」：否则几 Mbps 的中继出口被帧堆满，点击后要 1～2 秒才看到画面
  {
    const cA = await openConsole(A);
    const curA = cA.cursor();
    cA.cmd('connect', { peerId: selfB0.deviceId, code: selfB0.code });
    const evA = await cA.waitAfter(curA, x => x.type === 'session' && x.peer?.id === selfB0.deviceId && ['connected', 'queued'].includes(x.status), 15000, 'A connects B');
    ok('A 经中继控制 B 成功', evA.status === 'connected' && evA.path === 'relay' && evA.claimed === true, `path=${evA.path}`);
    const cur2 = cA.cursor();
    cA.cmd('subscribe', { lockMax: true });
    const fr = await cA.waitAfter(cur2, x => x.type === 'frame' && x.stats && x.stats.lockMax === true, 12000, 'relay locked frame');
    ok('经中继锁定最高画质时实际档位被限制在「标清」以内', fr.stats.level <= 1 && fr.stats.name === '标清', `level=${fr.stats.level} name=${fr.stats.name} fps=${fr.stats.fps} ${fr.width}x${fr.height}`);
    ok('经中继帧率不超过标清上限（8fps）', fr.stats.fps <= 8, `fps=${fr.stats.fps}`);
    // 仅查看开关：被控端本机开了「仅查看模式」时控制端点「关」不能假装成功；
    // 被控端关掉本机只读后，控制端要立即恢复可操作（旧版这里会残留仅查看请求，关了也操作不了）
    const curV = cA.cursor();
    await postJson(B, '/api/settings', { viewOnly: true });
    const voOn = await cA.waitAfter(curV, x => x.type === 'session' && x.peer?.id === selfB0.deviceId && x.viewOnly === true, 8000, 'viewOnly on via B local setting').catch(() => null);
    ok('被控端本机开启「仅查看模式」时控制端能同步到状态', !!voOn, voOn ? 'viewOnly=true' : 'no session viewOnly=true');
    cA.cmd('set_view_only', { on: false });
    await sleep(900);
    const lastVO = [...cA.msgs].reverse().find(x => x.type === 'session' && x.peer?.id === selfB0.deviceId);
    ok('对端本机只读时，控制端点「关」后仍显示真实状态（不会假装已关闭）', !!lastVO && lastVO.viewOnly === true, `viewOnly=${lastVO && lastVO.viewOnly}`);
    const curV2 = cA.cursor();
    await postJson(B, '/api/settings', { viewOnly: false });
    const voOff = await cA.waitAfter(curV2, x => x.type === 'session' && x.peer?.id === selfB0.deviceId && x.viewOnly === false && x.claimed === true, 8000, 'viewOnly off after B setting cleared').catch(() => null);
    ok('被控端关闭本机只读后，控制端立即恢复可操作（不再残留仅查看）', !!voOff, voOff ? 'viewOnly=false' : 'still viewOnly');
    const lastB = await apiSelf(B);
    ok('被控端本机仅查看设置已恢复关闭', lastB.viewOnly === false, `viewOnly=${lastB.viewOnly}`);
    cA.cmd('release', {});
    await sleep(400);
    cA.close();
    await sleep(250);
  }

  // 删除手动添加的中继后：断开并停止自动重连，列表恢复干净（界面「断开中继」按钮走的是 hubId 删除）
  const rm = await postJson(A, '/api/manual/remove', { hubId });
  ok('设置里可删除中继（按当前中继线路删除）', rm.ok === true, `removed=${rm.removed}`);
  const gone = await waitFor(async () => {
    const s = await apiSelf(A);
    const list = await apiPeers(A);
    return (!s.hub || s.hub !== hubId) && !list.some(p => p.hub === hubId);
  }, 8000, 250, 'relay removed').catch(() => false);
  ok('删除中继地址后断开中继且不再自动连回', !!gone);
  const selfA2 = await apiSelf(A);
  ok('设置里的手动列表同步清空', Array.isArray(selfA2.manualPeers) && selfA2.manualPeers.length === 0, JSON.stringify(selfA2.manualPeers));

  // 中继出口背压（relay_bp）：接收端读得慢时，中继应把「中继→接收端」的排队字节回报给发送端，排空后再回报 0。
  // 发送端据此丢帧/降档，才不会出现「点击后画面延迟 5 秒」。
  console.log('== 中继出口背压（relay_bp） ==');
  const RX = await rawRelayClient('rawX');
  const TX = await rawRelayClient('rawY');
  RX.ws._socket.pause(); // 模拟接收端读得慢：暂停 TCP 读取，让中继出口排队
  const big = 'A'.repeat(180 * 1024);
  for (let i = 0; i < 40; i++) {
    TX.send({ type: 'relay_to', to: RX.identity.deviceId, payload: { t: 'e', n: i + 1, c: big } });
    await sleep(8);
  }
  const congested = await TX.waitFor(m => m.type === 'relay_bp' && m.to === RX.identity.deviceId && m.buffered > 0, 8000).catch(() => null);
  ok('接收端读得慢时，中继向发送端回报出口排队字节（背压）', !!congested && congested.buffered > 0, congested ? `buffered=${Math.round(congested.buffered / 1024)}KB` : '未收到 relay_bp');
  RX.ws._socket.resume();
  const drained = await TX.waitFor(m => m.type === 'relay_bp' && m.to === RX.identity.deviceId && m.buffered === 0, 12000).catch(() => null);
  ok('接收端恢复读取后，中继回报排队已排空（buffered=0）', !!drained);
  try { RX.ws.close(); } catch {}
  try { TX.ws.close(); } catch {}
} catch (err) {
  fail++;
  console.error('\n[RELAY SMOKE ABORT]', err && err.stack || err);
} finally {
  for (const inst of procs.values()) { try { inst.child.kill(); } catch {} }
  await sleep(300);
  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
  if (fail) console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
}
