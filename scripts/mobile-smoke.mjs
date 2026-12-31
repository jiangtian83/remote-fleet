// 手机接入（手机浏览器当控制端）冒烟测试：
// 令牌/访问码鉴权、Cookie、非回环访问控制、WS 鉴权、手机端标识、关闭后失效、换码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const ROOT = path.resolve('.tmp-mobile-smoke');
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
const VERBOSE = !!process.env.SMOKE_VERBOSE;
const BASE = 18900;
const DISC = 18990;
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${label}${extra ? '  — ' + extra : ''}`); }
  else { fail++; failures.push(label); console.log(`  FAIL  ${label}${extra ? '  — ' + extra : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000, interval = 150, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms ${label}`);
}

function lanIP() {
  const ifs = os.networkInterfaces();
  const list = [];
  for (const name of Object.keys(ifs)) for (const a of ifs[name] || []) {
    if (a.family === 'IPv4' && !a.internal && !/^169\.254\./.test(a.address)) list.push(a.address);
  }
  list.sort((a, b) => (a.startsWith('192.168.') ? 0 : 1) - (b.startsWith('192.168.') ? 0 : 1));
  return list[0] || '';
}

let child = null;
let log = '';
async function startFleet() {
  const dir = path.join(ROOT, 'A');
  fs.mkdirSync(dir, { recursive: true });
  child = spawn(process.execPath, ['fleet/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, RF_NO_OPEN: '1', RF_NAME: 'MobileHost', RF_PORT: String(BASE), RF_CONSOLE_PORT: String(BASE + 1), RF_MOBILE_PORT: String(BASE + 2), RF_DISCOVERY_PORT: String(DISC), RF_CONFIG: path.join(dir, 'config.json'), RF_UPDATE_NO_AUTO: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { log += String(d); if (VERBOSE) process.stdout.write('[A] ' + d); });
  child.stderr.on('data', d => process.stderr.write('[A!] ' + d));
  await waitFor(async () => { try { return (await fetch(`http://127.0.0.1:${BASE + 1}/api/self`)).ok; } catch { return false; } }, 15000, 150, 'ready');
}
const post = async (p, body) => {
  const r = await fetch(`http://127.0.0.1:${BASE + 1}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};

function wsConnect(url, headers = {}) {
  return new Promise(resolve => {
    const ws = new WebSocket(url, { headers });
    const msgs = [];
    let opened = false;
    ws.on('open', () => { opened = true; });
    ws.on('message', raw => { try { msgs.push(JSON.parse(raw.toString('utf8'))); } catch {} });
    ws.on('error', () => {});
    ws.on('unexpected-response', () => {});
    ws.on('close', () => {});
    setTimeout(() => resolve({ ws, msgs, get opened() { return opened; } }), 900);
  });
}

try {
  console.log('== 手机接入（控制端）：令牌鉴权、Cookie、开关与换码 ==');
  await startFleet();
  const ip = lanIP();
  ok('检测到本机局域网 IPv4', !!ip, ip || '无（离线环境，跳过非回环断言）');

  const before = await (await fetch(`http://127.0.0.1:${BASE + 1}/api/mobile`)).json();
  ok('默认关闭手机接入', before.ok && before.enabled === false && before.clients === 0);
  if (ip) {
    let refused = false;
    try { await fetch(`http://${ip}:${BASE + 2}/`); } catch { refused = true; }
    ok('未开启时手机端口不监听', refused);
  }

  const on = await post('/api/mobile', { enabled: true });
  ok('开启手机接入成功', on.ok && on.enabled === true, `port=${on.port} code=${on.code}`);
  ok('移动端口为独立端口', on.port === BASE + 2);
  ok('生成 8 位访问码', /^[0-9A-F]{8}$/.test(on.code || ''));
  ok('返回扫码地址与二维码 SVG', Array.isArray(on.urls) && on.urls.length > 0 && on.urls[0].qr.startsWith('<svg') && on.urls[0].url.includes(`?c=${on.code}`), on.urls?.[0]?.url || '');
  if (ip) {
    ok('局域网地址包含本机 IP', on.urls.some(u => u.ip === ip));
    const mbase = `http://${ip}:${BASE + 2}`;
    const noAuth = await fetch(mbase + '/');
    ok('无访问码访问被拒绝（403）', noAuth.status === 403 && /无法访问/.test(await noAuth.text()));
    const wrong = await fetch(`${mbase}/?c=00000000`);
    ok('错误访问码被拒绝（403）', wrong.status === 403);
    const wrongApi = await fetch(`${mbase}/api/self`);
    ok('无 Cookie 调接口被拒绝（403）', wrongApi.status === 403);

    const entry = await fetch(`${mbase}/?c=${on.code}`, { redirect: 'manual' });
    const setCookie = entry.headers.get('set-cookie') || '';
    ok('正确访问码跳转并写入 HttpOnly Cookie', entry.status === 302 && /rf_mobile=[a-f0-9]{32}/.test(setCookie) && /HttpOnly/i.test(setCookie) && entry.headers.get('location') === '/', entry.status + '');
    const cookie = /rf_mobile=([a-f0-9]{32})/.exec(setCookie)?.[0] || '';
    const page = await fetch(`${mbase}/`, { headers: { Cookie: cookie } });
    const html = await page.text();
    ok('带 Cookie 可打开手机控制台页面', page.status === 200 && html.includes('Remote Fleet') && html.includes('touchBar'));
    ok('手机页面含 Mac Dock / 滑屏按钮（peer-v30）', html.includes('tkDock') && html.includes('dockBtn') && html.includes('tkPrev') && html.includes('tkNext'));
    const selfResp = await fetch(`${mbase}/api/self`, { headers: { Cookie: cookie } });
    const self = await selfResp.json();
    ok('带 Cookie 可读取接口数据', selfResp.status === 200 && self.deviceId && self.version);
    const mob = await (await fetch(`${mbase}/api/mobile`, { headers: { Cookie: cookie } })).json();
    ok('手机端看不到访问码与二维码（不泄漏令牌）', mob.ok && mob.isMobile === true && !mob.code && !mob.urls, JSON.stringify({ code: mob.code, urls: mob.urls }));
    const toggleRemote = await fetch(`${mbase}/api/mobile`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ enabled: false }) });
    ok('手机端不能关闭/修改手机接入（仅本机可操作）', toggleRemote.status === 403);

    const wsNo = await wsConnect(`ws://${ip}:${BASE + 2}/console`);
    ok('无凭证的 WS 连接被拒绝', !wsNo.opened && wsNo.msgs.length === 0);
    try { wsNo.ws.terminate(); } catch {}

    const wsOk = await wsConnect(`ws://${ip}:${BASE + 2}/console`, { Cookie: cookie });
    const init = await waitFor(() => wsOk.msgs.find(m => m.type === 'init'), 5000, 100, 'mobile init');
    ok('带 Cookie 的 WS 可连上并收到 init', wsOk.opened && !!init && init.client?.mobile === true);
    ok('手机端 init 中包含设备与设置', !!init.self?.deviceId && Array.isArray(init.peers));
    const mob2 = await (await fetch(`http://127.0.0.1:${BASE + 1}/api/mobile`)).json();
    ok('本机可见已连接手机数', mob2.clients >= 1, `clients=${mob2.clients}`);

    // 关闭：旧连接断开、端口关闭、旧访问码失效
    const off = await post('/api/mobile', { enabled: false });
    ok('关闭手机接入成功并更换令牌', off.ok && off.enabled === false && off.code !== on.code);
    await waitFor(() => wsOk.msgs.some(m => m.type === 'close_tab'), 3000, 100, 'mobile ws kicked').catch(() => {});
    ok('关闭时推送 close_tab 并断开手机连接', wsOk.msgs.some(m => m.type === 'close_tab'));
    let closedPort = false;
    try { await fetch(`http://${ip}:${BASE + 2}/`); } catch { closedPort = true; }
    ok('关闭后手机端口停止监听', closedPort);

    const on2 = await post('/api/mobile', { enabled: true });
    ok('再次开启生成新访问码与二维码', on2.enabled && on2.code !== on.code && on2.urls?.[0]?.qr?.startsWith('<svg'));
    const oldEntry = await fetch(`${mbase}/?c=${on.code}`, { redirect: 'manual' });
    ok('旧访问码已失效（403）', oldEntry.status === 403);
    const oldCookie = await fetch(`${mbase}/api/self`, { headers: { Cookie: cookie } });
    ok('旧 Cookie 已失效（403）', oldCookie.status === 403);
    const newEntry = await fetch(`${mbase}/?c=${on2.code}`, { redirect: 'manual' });
    ok('新访问码可用（302）', newEntry.status === 302);

    const rot = await post('/api/mobile', { rotate: true });
    ok('换码接口可用（本机）', rot.ok && rot.code !== on2.code);
    const oldAgain = await fetch(`${mbase}/?c=${on2.code}`, { redirect: 'manual' });
    ok('换码后上一版访问码立刻失效', oldAgain.status === 403);
  }
  const offFinal = await post('/api/mobile', { enabled: false });
  ok('测试结束关闭手机接入', offFinal.enabled === false);
} catch (err) {
  fail++; failures.push(String(err && err.stack || err)); console.error('EXCEPTION', err);
} finally {
  try { child && child.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
}
console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail) { console.log('失败项:', failures.join(' | ')); process.exit(1); }
