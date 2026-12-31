// 经中继的手机接入冒烟测试（peer-v25 起；peer-v26 起手机网关默认与中继共用同一端口）：
// 手机浏览器（控制端）与 Android App（被控端）不直连电脑，而是访问中继的「手机网关」
// （默认与中继同端口，按首字节分流 TLS/明文；也可用 RF_RELAY_MOBILE_PORT 单独指定端口），
// 由中继把 HTTP / WebSocket 请求隧道给已接入中继的电脑处理。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const ROOT = path.resolve('.tmp-mrelay-smoke');
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
const VERBOSE = !!process.env.SMOKE_VERBOSE;
const RELAY_PORT = 18960;
const RELAY_MOBILE_PORT = RELAY_PORT; // 默认同端口复用
const BASE = 18900;
const DISC = 18990;
const procs = new Map();
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${label}${extra ? '  — ' + extra : ''}`); }
  else { fail++; failures.push(label); console.log(`  FAIL  ${label}${extra ? '  — ' + extra : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 10000, interval = 150, label = '') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms ${label} ${last && last.message ? last.message : ''}`);
}
function killProc(key) {
  const inst = procs.get(key);
  if (!inst) return;
  try { inst.child.kill(); } catch {}
  procs.delete(key);
}
function cleanup() { for (const k of [...procs.keys()]) killProc(k); try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} }
process.on('exit', cleanup);

let relayLog = '';
async function startRelay() {
  const child = spawn(process.execPath, ['relay/server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, RF_RELAY_PORT: String(RELAY_PORT), RF_RELAY_HOST: '127.0.0.1', RF_RELAY_CONFIG: path.join(ROOT, 'relay-config.json'), RF_RELAY_NAME: 'Test-Relay' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { relayLog += String(d); if (VERBOSE) process.stdout.write('[relay] ' + d); });
  child.stderr.on('data', d => process.stderr.write('[relay!] ' + d));
  procs.set('relay', { child });
  await waitFor(() => relayLog.includes('监听') && relayLog.includes('手机接入网关'), 9000, 100, 'relay listen');
  ok('手机网关默认与中继共用同一端口', relayLog.includes('共用同一端口') && relayLog.includes(`:${RELAY_PORT}`), `port=${RELAY_MOBILE_PORT}`);
}

function spawnNode(name, port, extraEnv = {}) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, ['fleet/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, RF_NO_OPEN: '1', RF_NAME: name, RF_PORT: String(port), RF_CONSOLE_PORT: String(port + 1),
      RF_MOBILE_PORT: String(port + 2), RF_PHONE_PORT: String(port + 50), RF_DISCOVERY_PORT: String(DISC),
      RF_CONFIG: path.join(dir, 'config.json'), RF_UPDATE_NO_AUTO: '1', ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { if (VERBOSE) process.stdout.write(`[${name}] ` + d); });
  child.stderr.on('data', d => process.stderr.write(`[${name}!] ` + d));
  const inst = { name, port, consolePort: port + 1, mobilePort: port + 2, phonePort: port + 50, dir, child };
  procs.set(name, inst);
  return inst;
}
async function waitReady(inst) {
  return waitFor(async () => {
    try { const r = await fetch(`http://127.0.0.1:${inst.consolePort}/api/self`); if (r.ok) return await r.json(); } catch {}
    return null;
  }, 15000, 150, `${inst.name} ready`);
}
async function api(inst, p) { const r = await fetch(`http://127.0.0.1:${inst.consolePort}${p}`); return { status: r.status, body: await r.text() }; }
async function apiJson(inst, p) { return JSON.parse((await api(inst, p)).body); }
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
const cookieHeader = list => list.map(c => c.split(';')[0]).join('; ');

try {
  console.log('== 中继手机网关：手机浏览器经中继访问电脑控制台 ==');
  await startRelay();
  const A = spawnNode('A', BASE);
  const selfA0 = await waitReady(A);

  const add = await postJson(A, '/api/manual', { addr: `127.0.0.1:${RELAY_PORT}` });
  ok('电脑手动添加中继成功', add.ok === true && add.peer?.isRelayHub === true);
  const hubId = await waitFor(async () => { const s = await apiJson(A, '/api/self'); return s.hub || ''; }, 10000, 200, 'A join relay');
  ok('电脑已接入中继', !!hubId, `hub=${hubId.slice(0, 8)}`);

  // 开启手机接入（控制端）
  const en = await postJson(A, '/api/mobile', { enabled: true });
  ok('开启手机接入成功', en.ok === true && en.enabled === true && /^[A-F0-9]{8}$/.test(en.code || ''), `port=${en.port} code=${en.code}`);
  const relayUrl = await waitFor(async () => {
    const r = await apiJson(A, '/api/mobile');
    return (r.urls || []).find(u => u.relay) || null;
  }, 12000, 250, 'relay mobile url');
  const code = en.code;
  const expectUrl = `http://127.0.0.1:${RELAY_MOBILE_PORT}/d/${selfA0.deviceId}/?c=${code}`;
  ok('手机接入面板自动出现中继二维码地址', relayUrl.url === expectUrl, relayUrl.url);
  ok('中继二维码是 SVG', /^<svg/.test(relayUrl.qr || '') && relayUrl.name.includes('Test-Relay'), relayUrl.name);
  ok('手机面板返回中继网关信息', (await apiJson(A, '/api/mobile')).relay?.mobilePort === RELAY_MOBILE_PORT);

  const GW = `http://127.0.0.1:${RELAY_MOBILE_PORT}`;
  const health = await fetch(`${GW}/healthz`);
  ok('中继手机网关健康检查', health.status === 200 && (await health.text()).includes('rf-relay-mobile'));

  // 无设备编号、无 Cookie → 404 提示页
  const noDev = await fetch(`${GW}/`);
  ok('网关根路径没有设备信息时给出扫码提示（404）', noDev.status === 404 && (await noDev.text()).includes('二维码'));
  const badDev = await fetch(`${GW}/d/${'0'.repeat(32)}/`);
  ok('未知电脑编号返回 503（电脑不在线）', badDev.status === 503);
  const badPath = await fetch(`${GW}/d/not-a-device/`);
  ok('非法设备编号被拒绝（404）', badPath.status === 404);
  const noCookie = await fetch(`${GW}/d/${selfA0.deviceId}/api/self`);
  ok('不带访问码访问电脑接口被电脑拒绝（403）', noCookie.status === 403 && /无法访问/.test(await noCookie.text()));
  const wrongCode = await fetch(`${GW}/d/${selfA0.deviceId}/?c=00000000`, { redirect: 'manual' });
  ok('错误访问码被拒绝（403）', wrongCode.status === 403);

  // 正确访问码：302 + 两个 Cookie（rf_mobile 由电脑下发、rf_hub 由中继下发）
  const login = await fetch(`${GW}/d/${selfA0.deviceId}/?c=${code}`, { redirect: 'manual' });
  const setCookies = login.headers.getSetCookie ? login.headers.getSetCookie() : [login.headers.get('set-cookie') || ''];
  ok('扫码访问经中继跳转并写入 Cookie', login.status === 302 && setCookies.some(c => c.startsWith('rf_mobile=')) && setCookies.some(c => c.startsWith('rf_hub=')), `status=${login.status}`);
  ok('跳转目标为相对根路径（地址栏不残留访问码）', (login.headers.get('location') || '') === '/', login.headers.get('location') || '');
  const cookies = cookieHeader(setCookies.filter(Boolean));

  const page = await fetch(`${GW}/`, { headers: { cookie: cookies } });
  const pageHtml = await page.text();
  ok('带 Cookie 经中继可打开手机控制台页面', page.status === 200 && pageHtml.includes('touchBar') && /app\.js\?v=peer-v\d+/.test(pageHtml) && pageHtml.includes('mobileNotice'));
  const selfViaRelay = await fetch(`${GW}/api/self`, { headers: { cookie: cookies } });
  const selfJson = await selfViaRelay.json().catch(() => ({}));
  ok('带 Cookie 经中继可读取电脑接口', selfViaRelay.status === 200 && selfJson.deviceId === selfA0.deviceId && /^peer-v/.test(selfJson.version || ''), selfJson.version);
  const mobViaRelay = await fetch(`${GW}/api/mobile`, { headers: { cookie: cookies } });
  const mobJson = await mobViaRelay.json().catch(() => ({}));
  ok('手机端经中继看不到访问码与二维码', mobViaRelay.status === 200 && mobJson.code === undefined && mobJson.urls === undefined && mobJson.isMobile === true);
  const postDenied = await fetch(`${GW}/api/mobile`, { method: 'POST', headers: { cookie: cookies, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
  ok('手机端经中继不能关闭手机接入（403）', postDenied.status === 403);
  const unknownPath = await fetch(`${GW}/d/${selfA0.deviceId}/no-such-page`, { headers: { cookie: cookies } });
  ok('经中继的未知路径返回电脑端的 404 JSON', unknownPath.status === 404 && (await unknownPath.json().catch(() => ({}))).ok === false);

  // 经中继的 WebSocket 控制台
  const ws = await new Promise((resolve, reject) => {
    const w = new WebSocket(`ws://127.0.0.1:${RELAY_MOBILE_PORT}/console`, { headers: { cookie: cookies }, perMessageDeflate: false });
    const msgs = [];
    w.on('message', raw => { try { msgs.push(JSON.parse(raw.toString('utf8'))); } catch {} });
    w.on('open', () => resolve(w));
    w.on('error', reject);
    setTimeout(() => { if (!msgs.length) reject(new Error('no init')); }, 6000);
    w._msgs = msgs;
  }).catch(() => null);
  let init = null;
  if (ws) init = await waitFor(() => ws._msgs.find(m => m.type === 'init'), 6000, 100, 'ws init').catch(() => null);
  ok('经中继的 WebSocket 控制台可连上并收到 init', !!init && init.self?.deviceId === selfA0.deviceId, init ? `mobile=${init.client?.mobile}` : '');
  ok('手机端经中继被识别为移动控制台（隐藏本机专属面板）', !!init && init.client?.mobile === true);
  const mobInfo1 = await waitFor(async () => { const r = await apiJson(A, '/api/mobile'); return r.clients >= 1 ? r : null; }, 6000, 150, 'clients>=1').catch(() => null);
  ok('电脑本机看到 1 台经中继连入的手机', !!mobInfo1 && mobInfo1.clients === 1, `clients=${mobInfo1?.clients}`);
  const peersViaWs = init ? init.peers : null;
  ok('手机经中继能拿到设备列表', Array.isArray(peersViaWs));

  let closedMsg = null;
  if (ws) ws.on('message', raw => { try { const m = JSON.parse(raw.toString('utf8')); if (m.type === 'close_tab') closedMsg = m; } catch {} });
  const kick = await postJson(A, '/api/mobile', { action: 'kick' });
  ok('本机「全部断开」可踢掉经中继的手机', kick.ok === true && kick.kicked === true);
  await waitFor(() => !!closedMsg || (ws && ws.readyState === 3), 6000, 100, 'close_tab').catch(() => {});
  ok('被踢的手机收到 close_tab 或连接断开', !!closedMsg || (ws && ws.readyState === 3), closedMsg ? closedMsg.reason : 'ws closed');

  // 换码后旧 Cookie / 旧访问码立刻失效（经中继同样生效）
  const rot = await postJson(A, '/api/mobile', { rotate: true });
  const code2 = rot.code;
  ok('本机换码后访问码变化', rot.ok === true && code2 && code2 !== code, code2);
  const oldCookie = await fetch(`${GW}/api/self`, { headers: { cookie: cookies } });
  ok('换码后旧 Cookie 经中继立即失效（403）', oldCookie.status === 403);
  const oldCode = await fetch(`${GW}/d/${selfA0.deviceId}/?c=${code}`, { redirect: 'manual' });
  ok('换码后旧访问码经中继立即失效（403）', oldCode.status === 403);
  const newLogin = await fetch(`${GW}/d/${selfA0.deviceId}/?c=${code2}`, { redirect: 'manual' });
  ok('新访问码经中继可用（302）', newLogin.status === 302);
  const newCookies = cookieHeader((newLogin.headers.getSetCookie ? newLogin.headers.getSetCookie() : [newLogin.headers.get('set-cookie') || '']).filter(Boolean));
  const okSelf = await fetch(`${GW}/api/self`, { headers: { cookie: newCookies } });
  ok('新 Cookie 经中继可访问接口', okSelf.status === 200);

  console.log('== 经中继的 Android 被控端 ==');
  const pen = await postJson(A, '/api/phone', { enabled: true });
  ok('开启手机被控端成功', pen.ok === true && pen.enabled === true && /^\d{6}$/.test(pen.code || ''), `port=${pen.port} code=${pen.code}`);
  const phoneRelay = await waitFor(async () => {
    const r = await apiJson(A, '/api/phone');
    return (r.urls || []).find(u => u.relay) || null;
  }, 12000, 250, 'relay phone url');
  ok('手机被控端面板自动出现中继地址', phoneRelay.addr === `127.0.0.1:${RELAY_MOBILE_PORT}/d/${selfA0.deviceId}`, phoneRelay.addr);
  ok('手机被控端中继二维码是 rfphone://…&dev= 链接', (phoneRelay.url || '').startsWith(`rfphone://127.0.0.1:${RELAY_MOBILE_PORT}?code=${pen.code}&dev=${selfA0.deviceId}`) && /^<svg/.test(phoneRelay.qr || ''));

  // 用模拟手机 App 经中继连入（不带任何 Cookie，只靠路径里的电脑编号 + register 里的配对码）
  const phone = new WebSocket(`ws://127.0.0.1:${RELAY_MOBILE_PORT}/d/${selfA0.deviceId}/phone`, { perMessageDeflate: false });
  const pmsgs = [];
  const pwaiters = [];
  phone.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
    pmsgs.push(m);
    for (let i = pwaiters.length - 1; i >= 0; i--) if (pwaiters[i].pred(m)) { const w = pwaiters[i]; pwaiters.splice(i, 1); clearTimeout(w.timer); w.res(m); }
  });
  const phoneWait = (pred, timeout = 9000, label = 'phone msg') => {
    const hit = pmsgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res, rej) => { const w = { pred, res, timer: setTimeout(() => { pwaiters.splice(pwaiters.indexOf(w), 1); rej(new Error('timeout ' + label)); }, timeout) }; pwaiters.push(w); });
  };
  await new Promise((res, rej) => { phone.on('open', res); phone.on('error', rej); });
  phone.send(JSON.stringify({ type: 'register', code: '000000', deviceId: 'relayphone01', name: 'RelayPhone', width: 1080, height: 2400 }));
  const rejected = await phoneWait(m => m.type === 'registered' && m.ok === false, 6000, 'register reject').catch(() => null);
  ok('经中继错误配对码被电脑拒绝', !!rejected && /配对码/.test(rejected.error || ''), rejected?.error || '');
  // 被拒绝后连接会被关闭，重新连一次用正确配对码
  await new Promise(r => { phone.on('close', r); setTimeout(r, 1500); });
  const phone2 = new WebSocket(`ws://127.0.0.1:${RELAY_MOBILE_PORT}/d/${selfA0.deviceId}/phone`, { perMessageDeflate: false });
  const p2 = [];
  const p2waiters = [];
  phone2.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
    p2.push(m);
    for (let i = p2waiters.length - 1; i >= 0; i--) if (p2waiters[i].pred(m)) { const w = p2waiters[i]; p2waiters.splice(i, 1); clearTimeout(w.timer); w.res(m); }
  });
  const p2wait = (pred, timeout = 9000, label = 'phone2 msg') => {
    const hit = p2.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res, rej) => { const w = { pred, res, timer: setTimeout(() => { p2waiters.splice(p2waiters.indexOf(w), 1); rej(new Error('timeout ' + label)); }, timeout) }; p2waiters.push(w); });
  };
  await new Promise((res, rej) => { phone2.on('open', res); phone2.on('error', rej); });
  phone2.send(JSON.stringify({ type: 'register', code: pen.code, deviceId: 'relayphone01', name: 'RelayPhone', width: 1080, height: 2400 }));
  const reg = await p2wait(m => m.type === 'registered' && m.ok === true, 9000, 'register ok').catch(() => null);
  ok('经中继正确配对码注册成功并下发令牌', !!reg && typeof reg.token === 'string' && reg.token.length >= 16, reg ? reg.id : '');
  const pInfo = await waitFor(async () => { const r = await apiJson(A, '/api/phone'); return (r.phones || []).length ? r : null; }, 8000, 150, 'phone in list').catch(() => null);
  ok('手机经中继出现在电脑「手机被控端」在线列表', !!pInfo && pInfo.phones[0].id === 'phone:relayphone01' && pInfo.phones[0].ip === '经中继', `ip=${pInfo?.phones?.[0]?.ip}`);
  const pPeers = await waitFor(async () => { const r = await apiJson(A, '/api/peers'); return Array.isArray(r) && r.find(p => p.id === 'phone:relayphone01' && p.online) ? r : null; }, 8000, 150, 'phone peer').catch(() => null);
  ok('手机经中继出现在设备列表（kind=phone）', !!pPeers && pPeers.find(p => p.id === 'phone:relayphone01').kind === 'phone');

  // 电脑本机发起控制 → 经中继到手机
  const con = await openConsole(A);
  let since = con.cursor();
  con.cmd('connect', { peerId: 'phone:relayphone01' });
  const auth = await p2wait(m => m.type === 'auth', 9000, 'auth').catch(() => null);
  ok('控制器向经中继的手机发起 auth', !!auth);
  const mon = [{ index: 0, width: 1080, height: 2400, primary: true }];
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');
  if (auth) {
    phone2.send(JSON.stringify({ type: 'auth_ack', ok: true, deviceId: 'relayphone01', name: 'RelayPhone', os: 'Android', screen: { width: 1080, height: 2400 }, monitors: mon, idleTimeoutMs: 300000 }));
    const claim = await p2wait(m => m.type === 'claim', 9000, 'claim').catch(() => null);
    ok('控制器收到认证后经中继下发 claim', !!claim && claim.viewOnly === false);
    if (claim) {
      phone2.send(JSON.stringify({ type: 'claim_ack', ok: true, viewOnly: false, monitors: mon, idleTimeoutMs: 300000 }));
      const sub = await p2wait(m => m.type === 'subscribe', 9000, 'subscribe').catch(() => null);
      ok('经中继下发 subscribe（含画质档位）', !!sub && typeof sub.level === 'number', sub ? `level=${sub.level}` : '');
      const connected = await con.waitAfter(since, m => m.type === 'session' && m.status === 'connected', 9000, 'session connected').catch(() => null);
      ok('控制台经中继进入已连接会话', !!connected && connected.claimed === true && connected.path === 'phone', connected ? `path=${connected.path} clipSync=${connected.clipSync}` : '');
      ok('经中继的手机会话自动关闭剪贴板互通', !!connected && connected.clipSync === false);
      phone2.send(JSON.stringify({ type: 'frame', seq: 1, ts: Date.now(), width: 540, height: 1200, sourceWidth: 1080, sourceHeight: 2400, display: 0, viewOnly: false,
        stats: { level: 1, name: '标清', auto: true, lockMax: false, fps: 10, fpsReal: 10, kbps: 900, captureMs: 6, encodeMs: 8, buffered: 0, dropped: 0 }, data: jpeg }));
      const frame = await con.waitAfter(since, m => m.type === 'frame' && m.data === jpeg, 6000, 'frame via relay').catch(() => null);
      ok('经中继的手机画面帧转发到控制台', !!frame && frame.width === 540 && frame.height === 1200, frame ? `stats=${frame.stats?.name}` : '');
      since = con.cursor();
      con.cmd('release');
      const rel = await p2wait(m => m.type === 'release', 8000, 'release').catch(() => null);
      ok('释放控制后经中继的手机收到 release', !!rel);
      const ended = await con.waitAfter(since, m => m.type === 'ended', 6000, 'ended').catch(() => null);
      ok('释放后控制台经中继收到 ended', !!ended, ended?.reason || '');
    }
  }
  con.close();

  // 手机断开 → 电脑端显示离线
  phone2.close();
  const offline = await waitFor(async () => { const r = await apiJson(A, '/api/peers'); const p = Array.isArray(r) && r.find(x => x.id === 'phone:relayphone01'); return p && p.online === false ? r : null; }, 9000, 200, 'phone offline').catch(() => null);
  ok('经中继的手机断开后设备列表显示离线', !!offline);

  // 关闭被控端后手机经中继重连被拒；关闭控制端手机接入后经中继访问返回 403；电脑离线后网关返回 503
  await postJson(A, '/api/phone', { enabled: false });
  const pAfter = await new Promise(resolve => {
    const w = new WebSocket(`ws://127.0.0.1:${RELAY_MOBILE_PORT}/d/${selfA0.deviceId}/phone`, { perMessageDeflate: false });
    let closed = null;
    const timer = setTimeout(() => { try { w.close(); } catch {} resolve(closed); }, 5000);
    w.on('close', (code, reason) => { closed = { code, reason: String(reason || '') }; clearTimeout(timer); resolve(closed); });
    w.on('error', () => {});
  });
  ok('关闭手机被控端后经中继无法连入手机端口（被电脑拒绝并断开）', !!pAfter && pAfter.code >= 1000, pAfter ? `code=${pAfter.code}` : '未断开');
  const dis = await postJson(A, '/api/mobile', { enabled: false });
  ok('关闭手机接入（控制端）成功', dis.ok === true && dis.enabled === false);
  const afterOff = await fetch(`${GW}/api/self`, { headers: { cookie: newCookies } });
  ok('关闭手机接入后经中继访问被拒绝（403）', afterOff.status === 403);
  killProc('A');
  const aGone = await waitFor(async () => {
    const r = await fetch(`${GW}/d/${selfA0.deviceId}/`);
    return r.status === 503 ? r : null;
  }, 9000, 200, 'A offline').catch(() => null);
  ok('电脑断开中继后网关返回 503 提示电脑离线', !!aGone);
  const _ = await aGone?.text();

  // 可选独立端口模式：RF_RELAY_MOBILE_PORT 指定时仍单独监听一个明文端口
  {
    const p2 = RELAY_PORT + 20, m2 = p2 + 1;
    let log2 = '';
    const r2 = spawn(process.execPath, ['relay/server.mjs'], {
      cwd: process.cwd(),
      env: { ...process.env, RF_RELAY_PORT: String(p2), RF_RELAY_MOBILE_PORT: String(m2), RF_RELAY_HOST: '127.0.0.1', RF_RELAY_CONFIG: path.join(ROOT, 'relay-config2.json'), RF_RELAY_NAME: 'Test-Relay2' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    r2.stdout.on('data', d => { log2 += String(d); });
    procs.set('relay2', { child: r2 });
    const up2 = await waitFor(() => log2.includes(`:${m2}`) && log2.includes('手机接入网关'), 9000, 100, 'relay2 listen').then(() => true).catch(() => false);
    const hz2 = up2 ? await fetch(`http://127.0.0.1:${m2}/healthz`).then(r => r.text()).catch(() => '') : '';
    ok('RF_RELAY_MOBILE_PORT 指定时仍可单独监听网关端口', up2 && hz2.includes('rf-relay-mobile'), `port=${m2}`);
    const hzMain = up2 ? await fetch(`http://127.0.0.1:${p2}/healthz`).then(r => r.text()).catch(() => '') : '';
    ok('独立端口模式下中继主端口不再处理明文 HTTP', !hzMain.includes('rf-relay-mobile'));
    killProc('relay2');
  }

  console.log(`结果: ${pass} 通过 / ${fail} 失败`);
  if (fail) console.log('失败项: ' + failures.join(' | '));
  process.exitCode = fail ? 1 : 0;
} catch (err) {
  console.log('FATAL', err && err.stack || err);
  console.log('relay log tail:\n' + relayLog.split('\n').slice(-15).join('\n'));
  process.exitCode = 1;
} finally {
  cleanup();
}
