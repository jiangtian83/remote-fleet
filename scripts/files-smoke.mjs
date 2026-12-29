// 文件互读（配对即互读磁盘，只读）端到端冒烟：A/B/C 三实例
// 验证：默认开放磁盘 / 输入连接码配对 / 双向互读 / 整盘浏览 / 隐藏与恢复磁盘 / 错码拒绝 / 关闭文件共享 / 远程控制配对后也可互读 / 审计
// 运行：node scripts/files-smoke.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const ROOT = path.resolve('.tmp-files-smoke');
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
const VERBOSE = !!process.env.SMOKE_VERBOSE;
const BASE_VERSION = (() => {
  const m = /const VERSION = '(peer-v\d+)';/.exec(fs.readFileSync(path.resolve('fleet/index.js'), 'utf8'));
  if (!m) throw new Error('无法从 fleet/index.js 解析 VERSION');
  return m[1];
})();
const BASE = 18800;
const DISC = 18890;
const procs = new Map();
let pass = 0, fail = 0;
const failures = [];

function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${label}${extra ? '  — ' + extra : ''}`); }
  else { fail++; failures.push(label); console.log(`  FAIL  ${label}${extra ? '  — ' + extra : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 12000, interval = 150, label = '') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms ${label} (${last?.message || last || ''})`);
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
  const inst = { name, port, consolePort: port + 1, dir, child };
  procs.set(name, inst);
  return inst;
}
function killInst(name) {
  const inst = procs.get(name);
  if (!inst) return;
  try { inst.child.kill(); } catch {}
  procs.delete(name);
}
async function waitReady(inst, timeout = 20000) {
  return waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${inst.consolePort}/api/self`);
    if (!r.ok) return null;
    const j = await r.json();
    return j.deviceId ? j : null;
  }, timeout, 150, `${inst.name} ready`);
}
const base = inst => `http://127.0.0.1:${inst.consolePort}`;
async function getJson(inst, p) { const r = await fetch(base(inst) + p); return r.json(); }
async function postJson(inst, p, body = {}) {
  const res = await fetch(base(inst) + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}
async function fetchRaw(inst, q) {
  const r = await fetch(base(inst) + '/api/fs/raw?' + new URLSearchParams(q));
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, buf, text: () => buf.toString('utf8') };
}
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

// 通过控制台 WS 发命令
function openConsole(inst) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${inst.consolePort}/console`);
    const events = [];
    const waiters = [];
    const api = {
      ws, events,
      wait(type, pred = () => true, timeout = 12000) {
        const hit = events.find(m => m.type === type && pred(m));
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const w = { type, pred, res };
          waiters.push(w);
          setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); rej(new Error('timeout waiting ' + type)); }, timeout);
        });
      },
      cmd(action, payload = {}) { ws.send(JSON.stringify({ type: 'cmd', action, ...payload })); },
      close() { try { ws.close(); } catch {} }
    };
    ws.on('open', () => resolve(api));
    ws.on('error', reject);
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      events.push(m);
      for (const w of [...waiters]) {
        if (w.type === m.type && w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
      }
    });
  });
}

const t0 = Date.now();
try {
  // ---------- 准备可读文件 ----------
  const bDir = path.join(ROOT, 'docsB');
  fs.mkdirSync(path.join(bDir, 'sub'), { recursive: true });
  const doc = Buffer.from('这是 B 的文档 hello files-share\n' + 'x'.repeat(2000));
  fs.writeFileSync(path.join(bDir, 'doc.txt'), doc);
  fs.writeFileSync(path.join(bDir, 'sub', 'note.txt'), 'note in B');

  console.log('== 启动 3 个实例 A / B / C ==');
  const A = spawnNode('A', BASE);
  const B = spawnNode('B', BASE + 10);
  const C = spawnNode('C', BASE + 20);
  const sA = await waitReady(A); const sB = await waitReady(B); const sC = await waitReady(C);
  ok(`版本为 ${BASE_VERSION}`, sA.version === BASE_VERSION, sA.version);

  // 等待互相发现
  const idsAll = [sA.deviceId, sB.deviceId, sC.deviceId];
  await waitFor(async () => {
    for (const [inst, selfId] of [[A, sA.deviceId], [B, sB.deviceId], [C, sC.deviceId]]) {
      const ps = await getJson(inst, '/api/peers');
      const online = new Set(ps.filter(p => p.online).map(p => p.id));
      if (!idsAll.filter(id => id !== selfId).every(id => online.has(id))) return false;
    }
    return true;
  }, 15000, 300, 'lan discovery');

  // ---------- 1. 默认：本机磁盘自动只读开放 ----------
  let own = await getJson(A, '/api/shares');
  ok('默认开启文件互读', own.fileShare === true);
  ok('默认枚举到固定磁盘', Array.isArray(own.disks) && own.disks.length >= 1, (own.disks || []).map(d => d.name).join(','));
  ok('固定磁盘默认全部只读开放', (own.disks || []).every(d => d.shared === true));
  ok('磁盘共享带系统排除规则', (own.shares || []).filter(s => s.kind === 'disk').every(s => Array.isArray(s.exclude) && s.exclude.length > 0));
  ok('磁盘共享默认只读', (own.shares || []).every(s => s.mode === 'ro'));
  let peerA0 = (await getJson(B, '/api/peers')).find(p => p.id === sA.deviceId);
  ok('未配对时 peers 显示 paired=false', peerA0 && peerA0.paired === false);

  // ---------- 2. 未配对读取被拒，提示需要连接码 ----------
  let r = await getJson(C, `/api/fs/shares?peer=${sB.deviceId}`);
  ok('未配对设备读取被拒并提示连接码', r.ok === false && r.needCode === true && /连接码/.test(r.error || ''), r.error);
  let rawDenied = await fetchRaw(C, { peer: sB.deviceId, share: 'disk-' + (own.disks?.[0]?.root?.[0]?.toLowerCase() || 'c'), path: '' });
  ok('未配对设备直接下载被拒（403）', rawDenied.status === 403, `${rawDenied.status} ${rawDenied.text().slice(0, 50)}`);

  // 错码拒绝
  const wrong = sB.code === '000000' ? '111111' : '000000';
  r = await getJson(C, `/api/fs/shares?peer=${sB.deviceId}&code=${wrong}`);
  ok('错误连接码被拒绝', r.ok === false && /验证失败/.test(r.error || ''), r.error);

  // ---------- 3. A 输入 B 的连接码 → 配对成功，双向可读 ----------
  r = await getJson(A, `/api/fs/shares?peer=${sB.deviceId}&code=${sB.code}`);
  ok('A 输入 B 连接码后读到 B 的磁盘列表', r.ok === true && r.shares?.length >= 1 && r.shares.some(s => s.kind === 'disk'), (r.shares || []).map(s => s.name).join(','));
  const diskShare = r.shares.find(s => s.kind === 'disk');
  let peersA = await getJson(A, '/api/peers');
  let peersB = await getJson(B, '/api/peers');
  ok('A 侧记录 B 已配对', peersA.find(p => p.id === sB.deviceId)?.paired === true);
  ok('B 侧自动记录 A 已配对', peersB.find(p => p.id === sA.deviceId)?.paired === true);

  // 关键：B 无需输入任何连接码即可读 A 的磁盘（一次配对，双向互读）
  r = await getJson(B, `/api/fs/shares?peer=${sA.deviceId}&force=1`);
  ok('B 无需输入连接码即可读 A 的磁盘（双向互读）', r.ok === true && r.shares?.length >= 1, JSON.stringify(r).slice(0, 120));

  // ---------- 4. 整盘浏览 ----------
  r = await getJson(A, `/api/fs/list?peer=${sB.deviceId}&share=${diskShare.id}&path=`);
  ok('A 可列出 B 的磁盘根目录', r.ok === true && (r.entries || []).length > 0, r.error || `${r.entries?.length} 项`);
  ok('整盘列表不含系统排除项', (r.entries || []).every(e => !['$Recycle.Bin', 'System Volume Information', 'pagefile.sys', 'hiberfil.sys'].includes(e.name)));

  // ---------- 5. 读取具体文件（B 额外共享 docsB 目录，模拟任意目录） ----------
  r = await postJson(B, '/api/shares', { action: 'add-dir', path: bDir });
  ok('B 添加目录共享', r.ok === true && !!r.share?.id, r.error || '');
  const dirShareId = r.share.id;
  r = await getJson(A, `/api/fs/list?peer=${sB.deviceId}&share=${dirShareId}&path=`);
  ok('A 列出 B 的目录内容', r.ok === true && ['doc.txt', 'sub'].every(n => (r.entries || []).some(e => e.name === n)), (r.entries || []).map(e => e.name).join(','));
  let dl = await fetchRaw(A, { peer: sB.deviceId, share: dirShareId, path: 'doc.txt' });
  ok('A 下载 B 的文件逐字节一致', dl.status === 200 && sha256(dl.buf) === sha256(doc), `${dl.status} ${dl.buf.length}B`);
  ok('下载仍为只读 attachment', /^attachment/.test(dl.headers.get('content-disposition') || ''));
  let rng = await fetch(BASE ? `${base(A)}/api/fs/raw?` + new URLSearchParams({ peer: sB.deviceId, share: dirShareId, path: 'doc.txt' }) : '', { headers: { Range: 'bytes=0-9' } });
  let rngBuf = Buffer.from(await rng.arrayBuffer());
  ok('Range 读取 206 返回前 10 字节', rng.status === 206 && rngBuf.equals(doc.subarray(0, 10)));

  // B 反向读取 A 的文件
  r = await postJson(A, '/api/shares', { action: 'add-dir', path: bDir });
  const aShareId = r.share.id;
  dl = await fetchRaw(B, { peer: sA.deviceId, share: aShareId, path: 'doc.txt' });
  ok('B 反向读取 A 的文件成功', dl.status === 200 && sha256(dl.buf) === sha256(doc));

  // ---------- 6. 隐藏磁盘后对方立即可见；恢复后回来 ----------
  const firstDisk = own.disks[0];
  r = await postJson(B, '/api/shares', { action: 'remove', id: firstDisk.id });
  ok('B 取消勾选整盘', r.ok === true && !r.shares.some(s => s.id === firstDisk.id));
  r = await getJson(A, `/api/fs/shares?peer=${sB.deviceId}&force=1`);
  ok('取消后 A 的列表中该磁盘消失', r.ok === true && !r.shares.some(s => s.id === firstDisk.id));
  r = await getJson(A, `/api/fs/list?peer=${sB.deviceId}&share=${firstDisk.id}&path=`);
  ok('取消后 A 访问该磁盘被拒', r.ok === false);
  r = await postJson(B, '/api/shares', { action: 'add-disk', root: firstDisk.root });
  ok('B 重新勾选整盘', r.ok === true && r.shares.some(s => s.id === firstDisk.id));
  r = await getJson(A, `/api/fs/shares?peer=${sB.deviceId}&force=1`);
  ok('重新勾选后 A 又能看到该磁盘', r.ok === true && r.shares.some(s => s.id === firstDisk.id));

  // ---------- 7. 关闭文件共享总开关 ----------
  r = await postJson(B, '/api/settings', { fileShare: false });
  ok('B 关闭文件共享', r.ok === true && r.settings?.fileShare === false);
  r = await getJson(A, `/api/fs/shares?peer=${sB.deviceId}&force=1`);
  ok('关闭后 A 读取被拒并说明原因', r.ok === false && /关闭文件共享/.test(r.error || ''), r.error);
  dl = await fetchRaw(A, { peer: sB.deviceId, share: dirShareId, path: 'doc.txt' });
  ok('关闭后 A 下载被拒（403）', dl.status === 403, `${dl.status} ${dl.text().slice(0, 50)}`);
  r = await postJson(B, '/api/settings', { fileShare: true });
  ok('B 重新开启文件共享', r.ok === true && r.settings?.fileShare === true);
  r = await getJson(A, `/api/fs/shares?peer=${sB.deviceId}&force=1`);
  ok('重新开启后 A 恢复可读', r.ok === true && r.shares.length >= 1);

  // ---------- 8. 通过「远程控制」配对也自动互开文件 ----------
  const conC = await openConsole(C);
  const sessionP = conC.wait('session', m => m.status === 'connected', 15000).catch(() => null);
  conC.cmd('connect', { peerId: sA.deviceId, code: sA.code });
  const sess = await sessionP;
  ok('C 通过连接码远程控制 A', !!sess && sess.status === 'connected');
  // 结束控制，避免画面编码干扰
  conC.cmd('release', {});
  await sleep(400);
  conC.close();
  peersA = await getJson(A, '/api/peers');
  const peersC = await getJson(C, '/api/peers');
  ok('远程控制配对后 A 侧记录 C 已配对', peersA.find(p => p.id === sC.deviceId)?.paired === true);
  r = await getJson(C, `/api/fs/shares?peer=${sA.deviceId}&force=1`);
  ok('远程控制配对后 C 直接读到 A 的磁盘（免码）', r.ok === true && r.shares?.length >= 1, JSON.stringify(r).slice(0, 100));
  r = await getJson(A, `/api/fs/shares?peer=${sC.deviceId}&force=1`);
  ok('反向：A 也直接读到 C 的磁盘', r.ok === true && r.shares?.length >= 1, JSON.stringify(r).slice(0, 100));

  // ---------- 9. 审计记录 ----------
  const auditB = await getJson(B, '/api/audit?limit=20');
  const fsAudits = (auditB.items || []).filter(x => x.kind === 'fs_read');
  ok('B 审计记录了对 A 的文件读取（含路径/字节）', fsAudits.length >= 1 && fsAudits.some(x => x.path === 'doc.txt' && x.bytes === doc.length), JSON.stringify(fsAudits[0] || {}).slice(0, 100));
  const auditTxt = (() => { try { return fs.readFileSync(path.join(B.dir, 'audit.jsonl'), 'utf8'); } catch { return ''; } })();
  ok('审计落盘不含文件内容', auditTxt.includes('"fs_read"') && !auditTxt.includes('hello files-share'));

  // ---------- 10. 前端页面资源可用 ----------
  const html = await (await fetch(base(A) + '/')).text();
  ok('控制台页面为极简两页签', html.includes('id="tabDevices"') && html.includes('id="tabFiles"') && html.includes('id="fileShareChk"'));
  ok('页面不再出现设备群/邀请码等复杂概念', !html.includes('设备群') && !html.includes('邀请码'));
  const appjs = await (await fetch(base(A) + '/app.js')).text();
  ok('前端脚本无旧共享空间引用', !/sharesView|navShares|groupBox/.test(appjs));
} catch (err) {
  fail++;
  console.log('  EXCEPTION ' + (err.stack || err.message));
} finally {
  for (const name of [...procs.keys()]) killInst(name);
  await sleep(300);
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
}
console.log(`\n== 文件互读冒烟: ${pass} 通过 / ${fail} 失败（${((Date.now() - t0) / 1000).toFixed(1)}s）==`);
if (failures.length) console.log('失败项：' + failures.join('；'));
process.exit(fail ? 1 : 0);
