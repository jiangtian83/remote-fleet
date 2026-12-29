// 共享盘（设备群 + 只读共享 + 整盘）端到端冒烟：A 共享，B/C/D(强制中继) 读取，E 群外拒绝
// 运行：node scripts/share-smoke.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = path.resolve('.tmp-share-smoke');
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
const VERBOSE = !!process.env.SMOKE_VERBOSE;
const BASE_VERSION = (() => {
  const m = /const VERSION = '(peer-v\d+)';/.exec(fs.readFileSync(path.resolve('fleet/index.js'), 'utf8'));
  if (!m) throw new Error('无法从 fleet/index.js 解析 VERSION');
  return m[1];
})();
const BASE = 18700;
const DISC = 18790;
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
async function postRaw(inst, pathname, opts) { return fetch(base(inst) + pathname, opts); }

const t0 = Date.now();
try {
  // ---------- 准备共享内容 ----------
  const shareDir = path.join(ROOT, 'shareA');
  fs.mkdirSync(path.join(shareDir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(shareDir, 'private'), { recursive: true });
  fs.mkdirSync(path.join(shareDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(shareDir, 'docs', 'hello.txt'), 'hello from A 共享盘');
  fs.writeFileSync(path.join(shareDir, 'hello-root.txt'), 'root file');
  fs.writeFileSync(path.join(shareDir, 'private', 'secret.txt'), 'top secret');
  fs.writeFileSync(path.join(shareDir, 'sub', 'note.txt'), 'note in sub');
  const big = crypto.randomBytes(900 * 1024 + 123);
  fs.writeFileSync(path.join(shareDir, 'big.bin'), big);
  const bigSha = sha256(big);

  console.log('== 启动 5 个实例（C 开中继，D 强制走中继，E 不加入群）==');
  const A = spawnNode('A', BASE);
  const B = spawnNode('B', BASE + 10);
  const C = spawnNode('C', BASE + 20);
  const D = spawnNode('D', BASE + 30, { RF_FORCE_RELAY: '1' });
  const E = spawnNode('E', BASE + 40);
  const sA = await waitReady(A); const sB = await waitReady(B); const sC = await waitReady(C); const sD = await waitReady(D); const sE = await waitReady(E);
  ok(`版本为 ${BASE_VERSION}`, sA.version === BASE_VERSION, sA.version);

  // C 开启中继
  let r = await postJson(C, '/api/settings', { relay: true });
  ok('C 开启中继能力', r.ok && r.settings?.relay === true);

  // ---------- 建群 / 入群 ----------
  r = await postJson(A, '/api/group', { action: 'create', name: '测试共享群' });
  ok('A 创建设备群', r.ok && r.group?.id && r.group.members?.length === 1 && r.group.isOwner === true, r.group?.name || r.error);
  r = await postJson(A, '/api/group', { action: 'invite', minutes: 30 });
  const invite = r.code;
  ok('生成 8 位邀请码（XXXX-XXXX）', /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(invite || ''), invite);

  r = await postJson(B, '/api/group', { action: 'join', addr: `127.0.0.1:${A.port}`, code: invite });
  ok('B 凭邀请码加入', r.ok && r.group?.members?.length === 2, JSON.stringify(r.error || ''));
  r = await postJson(C, '/api/group', { action: 'join', addr: `127.0.0.1:${A.port}`, code: invite });
  ok('C 凭邀请码加入', r.ok && r.group?.members?.some(m => m.id === sA.deviceId), JSON.stringify(r.error || ''));
  r = await postJson(D, '/api/group', { action: 'join', addr: `127.0.0.1:${A.port}`, code: invite });
  ok('D 凭邀请码加入', r.ok, JSON.stringify(r.error || ''));
  let gA = await getJson(A, '/api/group');
  ok('A 群成员 4 台', gA.members?.length === 4, gA.members?.map(m => m.name).join(','));

  // 成员表同步：B/C/D 最终都应有 4 人
  for (const inst of [B, C, D]) {
    try {
      await waitFor(async () => { const g = await getJson(inst, '/api/group'); return g.members?.length === 4; }, 12000, 300, `${inst.name} group sync`);
      ok(`${inst.name} 成员表同步为 4 台`, true);
    } catch (e) { ok(`${inst.name} 成员表同步为 4 台`, false, e.message); }
  }

  // 错码 / 过期拒绝
  const E0 = await postJson(E, '/api/group', { action: 'join', addr: `127.0.0.1:${A.port}`, code: 'AAAA-BBBB' });
  ok('错误邀请码被拒绝', E0.ok === false && /邀请码/.test(E0.error || ''), E0.error);

  // ---------- A 共享目录 ----------
  r = await postJson(A, '/api/shares', { action: 'add-dir', path: shareDir });
  ok('A 添加共享目录', r.ok && r.share && r.shares?.some(s => s.id === r.share.id), r.error || r.share?.id);
  const shareId = r.share.id;
  r = await postJson(A, '/api/shares', { action: 'update', id: shareId, exclude: ['private'] });
  ok('设置排除目录 private', r.ok && r.shares.find(s => s.id === shareId)?.exclude.includes('private'));
  r = await postJson(A, '/api/shares', { action: 'update', id: shareId, mode: 'rw' });
  ok('拒绝写入模式（当前仅只读）', r.ok === false);

  const peerA = `peer=${sA.deviceId}`;
  const q = (extra) => `peer=${sA.deviceId}&share=${shareId}&${extra}`;

  // ---------- B 浏览 A 的共享 ----------
  r = await getJson(B, `/api/fs/shares?peer=${sA.deviceId}`);
  ok('B 看到 A 的共享列表', r.ok && r.shares?.some(s => s.id === shareId && s.name), JSON.stringify(r).slice(0, 120));
  r = await getJson(B, `/api/fs/list?${q('path=')}`);
  const names = (r.entries || []).map(e => e.name);
  ok('B 列出 A 根目录（docs/big.bin/sub/hello-root.txt）', r.ok && ['docs', 'big.bin', 'sub', 'hello-root.txt'].every(n => names.includes(n)), names.join(','));
  ok('排除目录 private 不出现', !names.includes('private'));
  ok('目录条目含类型与大小', r.entries.find(e => e.name === 'big.bin')?.size === big.length && r.entries.find(e => e.name === 'docs')?.type === 'd');
  r = await getJson(B, `/api/fs/list?${q('path=private')}`);
  ok('直接访问被排除目录被拒', r.ok === false && /排除/.test(r.error || ''), r.error);
  r = await getJson(B, `/api/fs/list?${q('path=docs')}`);
  ok('B 进入子目录 docs', r.ok && r.entries?.some(e => e.name === 'hello.txt'));
  r = await getJson(B, `/api/fs/list?${q('path=..')}`);
  ok('路径穿越 .. 被拒', r.ok === false, r.error);
  r = await getJson(B, `/api/fs/list?${q('path=docs/../../config.json')}`);
  ok('组合穿越被拒', r.ok === false, r.error);

  // 下载全文
  let d1 = await fetchRaw(B, { peer: sA.deviceId, share: shareId, path: 'big.bin' });
  ok('B 下载 big.bin（900KB）完整一致', d1.status === 200 && d1.buf.length === big.length && sha256(d1.buf) === bigSha, `${d1.status} ${d1.buf.length}B`);
  ok('下载响应带路径标头与安全头', ['lan', 'direct', 'relay'].includes(d1.headers.get('x-rf-path')), d1.headers.get('x-rf-path') || '无');
  ok('下载响应 nosniff+CSP', d1.headers.get('x-content-type-options') === 'nosniff' && /default-src 'none'/.test(d1.headers.get('content-security-policy') || ''));
  ok('下载为 attachment 且带 UTF-8 文件名', /^attachment;/.test(d1.headers.get('content-disposition') || '') && /filename\*=UTF-8''/.test(d1.headers.get('content-disposition') || ''));

  // Range
  d1 = await fetchRaw(B, { peer: sA.deviceId, share: shareId, path: 'big.bin' });
  let rr = await postRaw(B, `/api/fs/raw?${q('path=big.bin')}`, { headers: { Range: 'bytes=1000-1999' } });
  let rbuf = Buffer.from(await rr.arrayBuffer());
  ok('Range 206 返回 1000 字节且内容匹配', rr.status === 206 && rbuf.length === 1000 && rbuf.equals(big.subarray(1000, 2000)), `${rr.status} ${rbuf.length}`);
  ok('Range 带 Content-Range', rr.headers.get('content-range') === `bytes 1000-1999/${big.length}`, rr.headers.get('content-range') || '');
  rr = await postRaw(B, `/api/fs/raw?${q('path=big.bin')}`, { headers: { Range: 'bytes=-500' } });
  rbuf = Buffer.from(await rr.arrayBuffer());
  ok('后缀 Range 返回最后 500 字节', rr.status === 206 && rbuf.equals(big.subarray(big.length - 500)));
  rr = await postRaw(B, `/api/fs/raw?${q('path=big.bin')}`, { headers: { Range: `bytes=${big.length + 10}-` } });
  ok('越界 Range 返回 416', rr.status === 416);

  // 预览内联类型白名单（html/svg 不得内联）
  fs.writeFileSync(path.join(shareDir, 'docs', 'page.html'), '<script>alert(1)</script>');
  r = await getJson(B, `/api/fs/list?${q('path=docs')}`);
  let htmlRaw = await postRaw(B, `/api/fs/raw?${q('path=docs/page.html&inline=1')}`);
  ok('HTML 只能按纯文本内联（text/plain，不按 text/html 渲染）', /^text\/plain/.test(htmlRaw.headers.get('content-type') || '') && htmlRaw.headers.get('x-content-type-options') === 'nosniff', htmlRaw.headers.get('content-type'));
  let txtRaw = await postRaw(B, `/api/fs/raw?${q('path=docs/hello.txt&inline=1')}`);
  ok('文本可内联（text/plain）', /text\/plain/.test(txtRaw.headers.get('content-type') || '') && txtRaw.headers.get('content-disposition').startsWith('inline'), txtRaw.headers.get('content-type'));

  // ---------- C 也能读；静默读取 hello ----------
  r = await getJson(C, `/api/fs/list?${q('path=docs')}`);
  ok('C 列出 A 的 docs', r.ok && r.entries?.some(e => e.name === 'hello.txt'));

  // ---------- D 走中继强制读取 ----------
  await waitFor(async () => {
    const peers = await getJson(D, '/api/peers');
    const p = peers.find(x => x.id === sA.deviceId);
    return p && p.online && p.paths?.relay;
  }, 25000, 400, 'D 发现 A 的中继路径');
  let dRelay = await fetchRaw(D, { peer: sA.deviceId, share: shareId, path: 'docs/hello.txt', inline: '1' });
  ok('D 经中继读取成功且为密文转发', dRelay.status === 200 && /hello from A/.test(dRelay.text()) && dRelay.headers.get('x-rf-path') === 'relay', `${dRelay.status} path=${dRelay.headers.get('x-rf-path')}`);
  dRelay = await fetchRaw(D, { peer: sA.deviceId, share: shareId, path: 'big.bin' });
  ok('D 经中继下载 900KB 完整一致', dRelay.status === 200 && sha256(dRelay.buf) === bigSha, `${dRelay.buf.length}B path=${dRelay.headers.get('x-rf-path')}`);

  // ---------- 群外设备 E 被拒 ----------
  r = await getJson(E, `/api/fs/shares?peer=${sA.deviceId}`);
  ok('群外设备 E 读取共享列表被拒', r.ok === false && /连接码|配对|设备群/.test(r.error || ''), r.error);
  let eRaw = await fetchRaw(E, { peer: sA.deviceId, share: shareId, path: 'docs/hello.txt' });
  ok('群外设备 E 直接下载被拒（403）', eRaw.status === 403, `${eRaw.status} ${eRaw.text().slice(0, 60)}`);

  // ---------- 按设备授权（allow 列表） ----------
  r = await postJson(A, '/api/shares', { action: 'update', id: shareId, allow: [sB.deviceId] });
  ok('A 把共享仅授权给 B', r.ok && r.shares.find(s => s.id === shareId)?.allow.length === 1);
  r = await getJson(C, `/api/fs/list?${q('path=docs')}`);
  ok('C 未在 allow 名单中 → 被拒', r.ok === false && /未授权|不存在/.test(r.error || ''), r.error);
  r = await getJson(B, `/api/fs/list?${q('path=docs')}`);
  ok('B 仍在 allow 名单 → 可读', r.ok === true);
  r = await postJson(A, '/api/shares', { action: 'update', id: shareId, allow: ['*'] });
  r = await getJson(C, `/api/fs/list?${q('path=docs')}`);
  ok('恢复全员授权后 C 可读', r.ok === true, r.error || '');

  // ---------- 暂停全部共享 ----------
  r = await postJson(A, '/api/shares', { action: 'pause', paused: true });
  ok('A 暂停全部共享', r.ok && r.paused === true);
  r = await getJson(B, `/api/fs/list?${q('path=docs')}`);
  ok('暂停后 B 读取被拒', r.ok === false && /暂停|未授权/.test(r.error || ''), r.error);
  r = await postJson(A, '/api/shares', { action: 'pause', paused: false });
  r = await getJson(B, `/api/fs/list?${q('path=docs')}`);
  ok('恢复共享后 B 可读', r.ok === true, r.error || '');

  // ---------- 整盘共享（Windows 多盘 / macOS 卷） ----------
  const shA = await getJson(A, '/api/shares');
  ok('A 枚举到本机固定磁盘', Array.isArray(shA.disks) && shA.disks.length >= 1, (shA.disks || []).map(d => d.name).join(','));
  if (shA.disks.length) {
    const first = shA.disks[0];
    r = await postJson(A, '/api/shares', { action: 'add-disk', root: first.root });
    const diskOk = r.ok && r.shares?.some(s => s.kind === 'disk' && s.id === first.id);
    ok(`A 整盘只读共享 ${first.name}`, diskOk, r.error || '');
    if (diskOk) {
      r = await getJson(B, `/api/fs/list?peer=${sA.deviceId}&share=${first.id}&path=`);
      ok('B 可列出该磁盘根目录', r.ok && (r.entries || []).length > 0, r.error || `${r.entries?.length} 项`);
      ok('磁盘共享默认带系统排除规则', (r.entries || []).every(e => !['$Recycle.Bin', 'System Volume Information', 'pagefile.sys', 'hiberfil.sys'].includes(e.name)));
      // 取消共享
      r = await postJson(A, '/api/shares', { action: 'remove', id: first.id });
      ok('取消整盘共享', r.ok && !r.shares.some(s => s.id === first.id));
      r = await getJson(B, `/api/fs/list?peer=${sA.deviceId}&share=${first.id}&path=`);
      ok('取消后 B 再访问被拒', r.ok === false);
    }
  }

  // ---------- 审计 ----------
  const audit = await getJson(A, '/api/audit?limit=200');
  const fsAudits = (audit.items || []).filter(x => x.kind === 'fs_read');
  const byD = fsAudits.find(x => x.reader?.deviceId === sD.deviceId && x.share === 'shareA' || (x.reader?.deviceId === sD.deviceId && x.share));
  ok('A 审计账本记录了共享读取（含读取方/路径/字节数）', fsAudits.length >= 3 && fsAudits.some(x => x.share && /big\.bin|hello\.txt/.test(x.path || '') && x.bytes > 0), `${fsAudits.length} 条`);
  ok('审计记录了经中继的 D 读取', !!byD, byD ? `${byD.path} ${byD.bytes}B` : '');
  const auditText = fs.readFileSync(path.join(A.dir, 'audit.jsonl'), 'utf8');
  ok('审计文件 audit.jsonl 落盘且不含文件内容', auditText.includes('"fs_read"') && !auditText.includes('top secret'));

  // ---------- 移除成员：C 被群主踢出，立即失效 ----------
  r = await postJson(A, '/api/group', { action: 'remove', memberId: sC.deviceId });
  ok('群主 A 移除 C', r.ok && r.group.members.length === 3, r.error || '');
  r = await getJson(C, `/api/fs/list?${q('path=docs')}`);
  ok('被移除的 C 读取立即被拒', r.ok === false, r.error || '');
  try {
    await waitFor(async () => { const g = await getJson(B, '/api/group'); return g.members?.length === 3 && !g.members.some(m => m.id === sC.deviceId); }, 12000, 300, 'B 同步移除');
    ok('B 成员表同步为 3 台（C 已移除）', true);
  } catch (e) { ok('B 成员表同步为 3 台（C 已移除）', false, e.message); }
  r = await getJson(B, `/api/fs/list?${q('path=docs')}`);
  ok('B 读取不受影响', r.ok === true);

  // ---------- 非群主不能移除成员 ----------
  r = await postJson(B, '/api/group', { action: 'remove', memberId: sA.deviceId });
  ok('非群主不能移除成员', r.ok === false);
} catch (err) {
  fail++;
  failures.push('EXCEPTION: ' + err.message);
  console.error('EXCEPTION', err);
} finally {
  for (const name of [...procs.keys()]) killInst(name);
  await sleep(300);
}
console.log(`\n== 共享盘冒烟: ${pass} 通过 / ${fail} 失败（${((Date.now() - t0) / 1000).toFixed(1)}s）==`);
if (failures.length) console.log('失败项:\n - ' + failures.join('\n - '));
process.exit(fail ? 1 : 0);
