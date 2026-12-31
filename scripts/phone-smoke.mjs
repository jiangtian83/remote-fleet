// 手机被控端（Android App 接入）冒烟测试：
// 配对码校验、令牌重连、设备列表展示、控制会话（auth/claim/subscribe/input/帧/释放）、
// 释放后手机保持在线可再次被控、断线离线、移除与关闭。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const ROOT = path.resolve('.tmp-phone-smoke');
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
const VERBOSE = !!process.env.SMOKE_VERBOSE;
const BASE = 18910;
const PHONE_PORT = 18950;
const DISC = 18991;
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${label}${extra ? '  — ' + extra : ''}`); }
  else { fail++; failures.push(label); console.log(`  FAIL  ${label}${extra ? '  — ' + extra : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000, interval = 120, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms ${label}`);
}

let child = null;
async function startFleet() {
  const dir = path.join(ROOT, 'A');
  fs.mkdirSync(dir, { recursive: true });
  child = spawn(process.execPath, ['fleet/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, RF_NO_OPEN: '1', RF_NAME: 'PhoneHost', RF_PORT: String(BASE), RF_CONSOLE_PORT: String(BASE + 1), RF_PHONE_PORT: String(PHONE_PORT), RF_DISCOVERY_PORT: String(DISC), RF_CONFIG: path.join(dir, 'config.json'), RF_UPDATE_NO_AUTO: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { if (VERBOSE) process.stdout.write('[A] ' + d); });
  child.stderr.on('data', d => process.stderr.write('[A!] ' + d));
  await waitFor(async () => { try { return (await fetch(`http://127.0.0.1:${BASE + 1}/api/self`)).ok; } catch { return false; } }, 15000, 150, 'ready');
}
const post = async (p, body) => {
  const r = await fetch(`http://127.0.0.1:${BASE + 1}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
const peers = async () => (await fetch(`http://127.0.0.1:${BASE + 1}/api/peers`)).json();

function openConsole() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${BASE + 1}/console`);
    const msgs = [];
    let initDone = null;
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
      msgs.push(m);
      if (m.type === 'init' && initDone) initDone(m);
    });
    ws.on('open', () => resolve({
      ws, msgs,
      cursor() { return msgs.length; },
      cmd(action, payload = {}) { ws.send(JSON.stringify({ type: 'cmd', action, ...payload })); },
      wait(pred, since = 0, timeout = 8000, label = 'msg') {
        return waitFor(() => msgs.slice(since).find(pred), timeout, 100, label);
      },
      close() { try { ws.close(); } catch {} }
    }));
    ws.on('error', reject);
  });
}

function openPhone() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PHONE_PORT}/phone`);
    const msgs = [];
    let closed = false;
    ws.on('message', raw => { try { msgs.push(JSON.parse(raw.toString('utf8'))); } catch {} });
    ws.on('close', () => { closed = true; });
    ws.on('open', () => resolve({
      ws, msgs,
      send(obj) { ws.send(JSON.stringify(obj)); },
      cursor() { return msgs.length; },
      wait(pred, since = 0, timeout = 8000, label = 'phone msg') {
        return waitFor(() => msgs.slice(since).find(pred), timeout, 60, label);
      },
      get closed() { return closed; },
      close() { try { ws.close(); } catch {} }
    }));
    ws.on('error', reject);
  });
}

	// 假手机：收到 auth → 回复 auth_ack；收到 claim → claim_ack；收到 input → input_ack；收到 release → ended
const DEVICE_ID = 'testphone01';
const PHONE_INFO = { name: '测试手机', deviceId: 'phone-dev-1', os: 'Android', screen: { width: 1080, height: 2400 } };
let framesSent = 0;

try {
  console.log('== 手机被控端（Android App 接入）：配对、控制会话与移除 ==');
  await startFleet();

  const offInfo = await (await fetch(`http://127.0.0.1:${BASE + 1}/api/phone`)).json();
  ok('默认关闭手机被控端接入', offInfo.ok && offInfo.enabled === false);
  let refused = false;
  try { await new Promise((res, rej) => { const w = new WebSocket(`ws://127.0.0.1:${PHONE_PORT}/phone`); w.on('open', () => { try { w.close(); } catch {} res(); }); w.on('error', rej); }); } catch { refused = true; }
  ok('未开启时手机接入端口不监听', refused);

  const on = await post('/api/phone', { enabled: true });
  ok('开启手机被控端接入成功', on.ok && on.enabled === true && on.running === true, `port=${on.port}`);
  ok('使用独立端口并生成 6 位配对码', on.port === PHONE_PORT && /^\d{6}$/.test(on.code || ''));
  ok('返回手机 App 可用的地址与二维码', Array.isArray(on.urls) && on.urls.length > 0 && on.urls[0].url.startsWith('rfphone://') && on.urls[0].qr.startsWith('<svg'), on.urls?.[0]?.url);

  // 配对码错误
  const bad = await openPhone();
  bad.send({ type: 'register', code: '000000', deviceId: DEVICE_ID, name: '测试手机', width: 1080, height: 2400 });
  const badRes = await bad.wait(m => m.type === 'registered', 0, 4000, 'bad register');
  ok('配对码错误被拒绝', badRes.ok === false);
  await waitFor(() => bad.closed, 3000, 100, 'bad phone closed');

  // 正确配对码
  const p1 = await openPhone();
  p1.send({ type: 'register', code: on.code, deviceId: DEVICE_ID, name: '测试手机', width: 1080, height: 2400 });
  const reg = await p1.wait(m => m.type === 'registered', 0, 4000, 'register ok');
  ok('正确配对码注册成功并下发令牌', reg.ok === true && reg.token && /^[a-f0-9]{32}$/.test(reg.token) && reg.id === `phone:${DEVICE_ID}`);
  ok('注册回执带电脑名称', reg.name === 'PhoneHost');

  const phoneId = `phone:${DEVICE_ID}`;
  const pl = await waitFor(async () => { const l = await peers(); return l.find(p => p.id === phoneId); }, 5000, 120, 'peer listed');
  ok('手机出现在设备列表（online / 手机类型 / 已配对）', pl.online === true && pl.kind === 'phone' && pl.compatible === true && pl.paired === true && pl.os === 'Android');
  ok('手机设备不显示为空地址/中继路径', pl.paths && pl.paths.lan === false && pl.paths.relay === false);

  // 控制会话
  const c1 = await openConsole();
  await sleep(300);
  const cur = c1.cursor();
  c1.cmd('connect', { peerId: phoneId });
  const authMsg = await p1.wait(m => m.type === 'auth', 0, 5000, 'auth');
  ok('控制器向手机发起 auth', authMsg.deviceId && typeof authMsg.name === 'string');
  p1.send({ type: 'auth_ack', ok: true, name: '测试手机', deviceId: PHONE_INFO.deviceId, os: 'Android', screen: PHONE_INFO.screen, monitors: [{ index: 0, width: 1080, height: 2400, primary: true }], idleTimeoutMs: 30000 });
  const claim = await p1.wait(m => m.type === 'claim', 0, 5000, 'claim');
  ok('控制器收到认证后下发 claim', claim.viewOnly === false);
  p1.send({ type: 'claim_ack', ok: true, viewOnly: false, monitors: [{ index: 0, width: 1080, height: 2400, primary: true }], idleTimeoutMs: 30000 });
  const sub = await p1.wait(m => m.type === 'subscribe', 0, 5000, 'subscribe');
  ok('控制权建立后下发 subscribe（含画质档位）', typeof sub.level === 'number');
  const connected = await c1.wait(m => m.type === 'session' && m.status === 'connected', cur, 5000, 'session connected');
  ok('控制台进入已连接会话', connected.claimed === true && connected.path === 'phone');
  ok('手机会话自动关闭剪贴板互通', connected.clipSync === false, `clipSync=${connected.clipSync}`);
  ok('手机在会话中显示为被控中', (await peers()).find(p => p.id === phoneId)?.state === 'controlled');

  // 手机发一帧画面
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');
  framesSent++;
  p1.send({ type: 'frame', seq: framesSent, ts: Date.now(), width: 540, height: 1200, sourceWidth: 1080, sourceHeight: 2400, display: 0, viewOnly: false,
    stats: { level: 1, name: '标清', auto: true, lockMax: false, fps: 10, fpsReal: 10, kbps: 900, captureMs: 6, encodeMs: 8, buffered: 0, dropped: 0 }, data: jpeg });
  const frame = await c1.wait(m => m.type === 'frame', cur, 4000, 'frame');
  ok('手机画面帧转发到控制台', frame.data === jpeg && frame.width === 540 && frame.height === 1200 && frame.stats?.name === '标清');

  // 输入事件
  c1.cmd('input', { event: { action: 'move', x: 120, y: 340, viewWidth: 540, viewHeight: 1200 } });
  const in1 = await p1.wait(m => m.type === 'input', 0, 4000, 'input move');
  ok('鼠标移动事件到达手机', in1.event.action === 'move' && in1.event.x === 120 && in1.event.y === 340);
  p1.send({ type: 'input_ack', ok: true, t0: in1.event.t0 });
  c1.cmd('input', { event: { action: 'down', button: 'left', x: 120, y: 340, viewWidth: 540, viewHeight: 1200 } });
  c1.cmd('input', { event: { action: 'up', button: 'left', x: 120, y: 340, viewWidth: 540, viewHeight: 1200 } });
  c1.cmd('input', { event: { action: 'type', text: '你好' } });
  await waitFor(() => p1.msgs.some(m => m.type === 'input' && m.event?.action === 'type' && m.event.text === '你好'), 4000, 100, 'type input');
  ok('点击与文字输入事件到达手机', p1.msgs.some(m => m.type === 'input' && m.event?.action === 'down') && p1.msgs.some(m => m.type === 'input' && m.event?.action === 'up'));
  for (const m of p1.msgs.filter(m => m.type === 'input' && m.event?.t0)) p1.send({ type: 'input_ack', ok: true, t0: m.event.t0 });

  // 仅查看切换
  const cur2 = c1.cursor();
  c1.cmd('set_view_only', { on: true });
  const sub2 = await p1.wait(m => m.type === 'subscribe' && m.viewOnly === true, 0, 4000, 'subscribe viewOnly');
  ok('仅查看请求同步给手机', !!sub2);
  c1.cmd('set_view_only', { on: false });
  await waitFor(() => p1.msgs.some(m => m.type === 'subscribe' && m.viewOnly === false), 4000, 100, 'subscribe viewOnly off');

  // 释放控制：手机保持在线，可再次被控
  c1.cmd('release', {});
  const ended = await c1.wait(m => m.type === 'ended', cur, 5000, 'ended');
  ok('释放控制后控制台收到 ended', ended && ['released-by-user', 'released-by-controller'].includes(ended.reason), ended.reason);
  await p1.wait(m => m.type === 'release', 0, 4000, 'phone release');
  await sleep(350);
  ok('释放后手机长连接保持在线', !p1.closed);
  const pl2 = await waitFor(async () => { const l = await peers(); const p = l.find(x => x.id === phoneId); return p && p.online && p.state === 'idle' ? p : null; }, 4000, 150, 'phone idle again');
  ok('释放后手机恢复空闲状态', pl2.state === 'idle');

  // 第二次被控（免配对码）
  const cur3 = c1.cursor();
  c1.cmd('connect', { peerId: phoneId });
  const auth2 = await p1.wait(m => m.type === 'auth', 0, 4000, 'auth2');
  ok('再次连接无需重新配对', !!auth2);
  p1.send({ type: 'auth_ack', ok: true, name: '测试手机', deviceId: PHONE_INFO.deviceId, os: 'Android', screen: PHONE_INFO.screen, monitors: [{ index: 0, width: 1080, height: 2400, primary: true }], idleTimeoutMs: 30000 });
  await p1.wait(m => m.type === 'claim', 0, 4000, 'claim2');
  p1.send({ type: 'claim_ack', ok: true, viewOnly: false });
  await c1.wait(m => m.type === 'session' && m.status === 'connected', cur3, 5000, 'connected2');
  ok('第二次会话建立成功', true);
  c1.cmd('release', {});
  await c1.wait(m => m.type === 'ended' && m.reason === 'released-by-user', cur3, 4000, 'ended2').catch(() => {});
  await sleep(300);

  // 手机断线 → 离线；令牌重连（无需配对码）
  p1.close();
  const offline = await waitFor(async () => { const p = (await peers()).find(x => x.id === phoneId); return p && p.online === false ? p : null; }, 5000, 150, 'phone offline');
  ok('手机断开后显示离线', offline.state === 'offline');
  const p2 = await openPhone();
  p2.send({ type: 'register', token: reg.token, deviceId: DEVICE_ID, name: '测试手机', width: 1080, height: 2400 });
  const reg2 = await p2.wait(m => m.type === 'registered', 0, 4000, 'reconnect token');
  ok('用已配对令牌重连成功（无需配对码）', reg2.ok === true && reg2.token === reg.token);
  await waitFor(async () => { const p = (await peers()).find(x => x.id === phoneId); return p && p.online; }, 4000, 150, 'phone online again');
  ok('重连后恢复在线', true);

  // 移除手机
  const rm = await post('/api/phone', { remove: phoneId });
  ok('可移除已配对的手机', rm.ok === true && !rm.paired.some(p => p.id === phoneId));
  await waitFor(async () => !(await peers()).some(p => p.id === phoneId), 4000, 150, 'phone removed from list');
  ok('移除后设备列表不再显示该手机', true);
  await waitFor(() => p2.msgs.some(m => m.type === 'ended' && m.reason === 'removed'), 3000, 100, 'removed notice').catch(() => {});
  ok('被移除的手机会收到结束通知', p2.msgs.some(m => m.type === 'ended' && m.reason === 'removed'));
  await waitFor(() => p2.closed, 3000, 100, 'removed phone closed');

  // 换码 + 关闭
  const rot = await post('/api/phone', { action: 'rotate' });
  ok('可更换配对码', rot.ok === true && rot.code !== on.code && /^\d{6}$/.test(rot.code));
  const off = await post('/api/phone', { enabled: false });
  ok('关闭手机被控端接入', off.ok === true && off.enabled === false);
  let closedPort = false;
  try { await new Promise((res, rej) => { const w = new WebSocket(`ws://127.0.0.1:${PHONE_PORT}/phone`); w.on('open', () => { try { w.close(); } catch {} res(); }); w.on('error', rej); }); } catch { closedPort = true; }
  ok('关闭后手机接入端口停止监听', closedPort);
  c1.close();
} catch (err) {
  fail++; failures.push(String(err && err.stack || err)); console.error('EXCEPTION', err);
} finally {
  try { child && child.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
}
console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail) { console.log('失败项:', failures.join(' | ')); process.exit(1); }
