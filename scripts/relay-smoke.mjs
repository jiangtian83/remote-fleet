// 独立中继（relay/server.mjs）端到端冒烟测试：
// 验证目录只包含真正接入中继的设备（不泄漏局域网邻居）、中继自身不作为可控设备显示、
// 目录稳定不闪烁、瞬断重连后恢复、删除手动中继后不再自动重连。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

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

  // 删除手动添加的中继后：断开并停止自动重连，列表恢复干净
  const rm = await postJson(A, '/api/manual/remove', { addr: `127.0.0.1:${RELAY_PORT}` });
  ok('设置里可删除手动添加的中继', rm.ok === true, `removed=${rm.removed}`);
  const gone = await waitFor(async () => {
    const s = await apiSelf(A);
    const list = await apiPeers(A);
    return (!s.hub || s.hub !== hubId) && !list.some(p => p.hub === hubId);
  }, 8000, 250, 'relay removed').catch(() => false);
  ok('删除中继地址后断开中继且不再自动连回', !!gone);
  const selfA2 = await apiSelf(A);
  ok('设置里的手动列表同步清空', Array.isArray(selfA2.manualPeers) && selfA2.manualPeers.length === 0, JSON.stringify(selfA2.manualPeers));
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
