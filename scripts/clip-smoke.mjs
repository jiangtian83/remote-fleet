// 剪贴板跨机同步（文字 / 图片 / 复制的文件）端到端冒烟：
// A 作为控制端，B 作为被控端（同机双实例，共用系统剪贴板，足以验证 读→发→落 全链路与真实系统剪贴板格式）
// 运行：node scripts/clip-smoke.mjs      （Windows 下完整覆盖图片/文件；macOS 覆盖文字+图片）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import sharp from 'sharp';

const ROOT = path.resolve('.tmp-clip-smoke');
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
async function waitFor(fn, timeout = 12000, interval = 200, label = '') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms ${label} (${last?.message || last || ''})`);
}
function spawnNode(name, port) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, ['fleet/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, RF_NO_OPEN: '1', RF_NAME: name, RF_PORT: String(port), RF_CONSOLE_PORT: String(port + 1), RF_DISCOVERY_PORT: String(DISC), RF_CONFIG: path.join(dir, 'config.json'), RF_CLIP_LINK_AUTO: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { if (VERBOSE) process.stdout.write(`[${name}] ${d}`); });
  child.stderr.on('data', d => process.stderr.write(`[${name}!] ${d}`));
  const inst = { name, port, consolePort: port + 1, dir, child };
  procs.set(name, inst);
  return inst;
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
      resolve({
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
      });
    });
    ws.on('error', reject);
  });
}
async function connectVia(c, peerId, opts = {}, timeout = 14000) {
  const cur = c.cursor();
  c.cmd('connect', { peerId, ...opts });
  return c.waitAfter(cur, x => x.type === 'session' && x.peer?.id === peerId && ['connected', 'queued'].includes(x.status), timeout, 'connected');
}
async function releaseVia(c, peerId) {
  const cur = c.cursor();
  c.cmd('release', {});
  try { await c.waitAfter(cur, x => x.type === 'ended' && x.peerId === peerId, 6000, 'ended'); } catch {}
  await sleep(150);
}

// ---------- Windows 系统剪贴板操作（测试侧） ----------
const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
function psRun(script, env = {}) {
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    const ch = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', enc], { windowsHide: true, env: { ...process.env, ...env } });
    let out = '', err = '';
    ch.stdout.on('data', d => { out += d; });
    ch.stderr.on('data', d => { err += d; });
    ch.on('error', reject);
    ch.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error(err.trim().slice(0, 200) || `ps exit ${code}`)));
  });
}
const PS_HEAD = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
`;
async function sysSetText(text) {
  if (isWin) return psRun(`${PS_HEAD}\n[System.Windows.Forms.Clipboard]::SetText([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text, 'utf8').toString('base64')}')))`);
  if (isMac) return new Promise((res, rej) => { const ch = spawn('pbcopy'); ch.on('close', c => c === 0 ? res() : rej(new Error('pbcopy ' + c))); ch.stdin.end(text, 'utf8'); });
  throw new Error('unsupported');
}
async function sysSetImage(pngBuf) {
  if (isWin) {
    const tmp = path.join(ROOT, 'setimg.png');
    fs.writeFileSync(tmp, pngBuf);
    return psRun(`${PS_HEAD}\n$img=[System.Drawing.Image]::FromFile('${tmp.replace(/'/g, "''")}'); [System.Windows.Forms.Clipboard]::SetImage($img)`);
  }
  if (isMac) {
    const tmp = path.join(ROOT, 'setimg.png');
    fs.writeFileSync(tmp, pngBuf);
    return new Promise((res, rej) => { const ch = spawn('osascript', ['-e', `set the clipboard to (read (POSIX file "${tmp}") as «class PNGf»)`]); ch.on('close', c => c === 0 ? res() : rej(new Error('osascript ' + c))); });
  }
  throw new Error('unsupported');
}
async function sysSetFiles(paths) {
  if (!isWin) throw new Error('unsupported');
  return psRun(`${PS_HEAD}\n$j='${Buffer.from(JSON.stringify(paths), 'utf8').toString('base64')}'; $arr=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($j)) | ConvertFrom-Json; $sc=New-Object System.Collections.Specialized.StringCollection; foreach($p in @($arr)){ [void]$sc.Add([string]$p) }; [System.Windows.Forms.Clipboard]::SetFileDropList($sc)`);
}
async function sysGetImageDims() {
  if (isWin) return psRun(`${PS_HEAD}\n$img=[System.Windows.Forms.Clipboard]::GetImage(); if($img){ "$($img.Width)x$($img.Height)" } else { '' }`);
  if (isMac) return new Promise((res, rej) => { const ch = spawn('osascript', ['-l', 'JavaScript', '-e', `ObjC.import('AppKit');var pb=$.NSPasteboard.generalPasteboard;var t=pb.types?ObjC.deepUnwrap(pb.types):[];var out='';try{if(t.indexOf('public.png')>=0){var d=pb.dataForType('public.png');var rep=$.NSBitmapImageRep.imageRepWithData(d);if(rep)out=rep.pixelsWide+'x'+rep.pixelsHigh;}}catch(e){}out`]); let o = ''; ch.stdout.on('data', d => { o += d; }); ch.on('close', c => c === 0 ? res(o.trim()) : rej(new Error('osascript ' + c))); });
  throw new Error('unsupported');
}
async function sysGetFiles() {
  if (!isWin) throw new Error('unsupported');
  const out = await psRun(`[Console]::OutputEncoding=[Text.Encoding]::UTF8\n${PS_HEAD}\n$f=[System.Windows.Forms.Clipboard]::GetFileDropList(); if($f){ ($f -join '|') } else { '' }`);
  return out ? out.split('|') : [];
}

const t0 = Date.now();
let cA = null;
try {
  console.log('== 启动 2 个实例（A 控制端 / B 被控端）==');
  const A = spawnNode('A', BASE);
  const B = spawnNode('B', BASE + 10);
  const sA = await waitReady(A);
  const sB = await waitReady(B);
  ok(`版本为 ${BASE_VERSION}`, sA.version === BASE_VERSION && sB.version === BASE_VERSION, `${sA.version}/${sB.version}`);
  cA = await openConsole(A);
  const s = await connectVia(cA, sB.deviceId, { code: sB.code });
  ok('A 接管 B 成功', s.status === 'connected', `code=${sB.code}`);
  await waitFor(async () => { const st = await getJson(A, '/api/self'); return st.state === 'controlling'; }, 6000, 150, 'A controlling');

  // ---------- 0. 默认开启：不点任何开关，双向自动互通 ----------
  try {
    await waitFor(async () => {
      const a = await getJson(A, '/api/clipboard/status');
      const b = await getJson(B, '/api/clipboard/status');
      return a.mode === 'ctl' && a.ready && b.mode === 'tgt' && b.ready;
    }, 15000, 200, 'default watchers');
    ok('连接后默认开启剪贴板互通（控制端 ctl / 被控端 tgt 监听已就绪）', true);
  } catch (e) { ok('连接后默认开启剪贴板互通（控制端 ctl / 被控端 tgt 监听已就绪）', false, e.message); }
  await sleep(300);
  const warmTxt = '默认互通-' + crypto.randomBytes(4).toString('hex');
  await sysSetText(warmTxt);
  try {
    await waitFor(async () => { const st = await getJson(B, '/api/clipboard/status'); return st.lastApplied?.kind === 'text' && st.lastApplied.preview === warmTxt; }, 12000, 250, 'default auto text');
    ok('默认互通：不勾选任何开关，控制端复制文字自动进被控端剪贴板', true, warmTxt);
  } catch (e) { ok('默认互通：不勾选任何开关，控制端复制文字自动进被控端剪贴板', false, e.message); }

  // ---------- 1. 手动发送文字 ----------
  const txt = '剪贴板测试文字-' + crypto.randomBytes(4).toString('hex');
  await sysSetText(txt);
  await sleep(400);
  cA.cmd('clip_push', {});
  await waitFor(async () => { const st = await getJson(B, '/api/clipboard/status'); return st.lastApplied?.kind === 'text' && st.lastApplied.preview === txt; }, 15000, 250, 'B applied text');
  ok('手动发送：文字到被控端剪贴板', true, txt);
  const stA1 = await getJson(A, '/api/clipboard/status');
  ok('控制端记录 lastSent=text', stA1.lastSent?.kind === 'text', JSON.stringify(stA1.lastSent || null));

  if (isWin || isMac) {
    // ---------- 2. 手动发送图片 ----------
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 220, g: 30, b: 30 } } }).png().toBuffer();
    await sysSetImage(png);
    await sleep(400);
    cA.cmd('clip_push', {});
    await waitFor(async () => { const st = await getJson(B, '/api/clipboard/status'); return st.lastApplied?.kind === 'image' && st.lastApplied.bytes > 0; }, 15000, 250, 'B applied image');
    const stB = await getJson(B, '/api/clipboard/status');
    ok('手动发送：图片到被控端剪贴板', stB.lastApplied?.kind === 'image', `bytes=${stB.lastApplied?.bytes}`);
    const dims = await sysGetImageDims();
    ok('被控端系统剪贴板确实是图片且尺寸正确（64x48）', dims === '64x48', dims || '(空)');
  }

  if (isWin) {
    // ---------- 3. 手动发送复制的文件 ----------
    const fname = 'clip-file-' + crypto.randomBytes(3).toString('hex') + '.bin';
    const fpath = path.join(ROOT, fname);
    const fbuf = crypto.randomBytes(180 * 1024);
    fs.writeFileSync(fpath, fbuf);
    await sysSetFiles([fpath]);
    await sleep(400);
    cA.cmd('clip_push', {});
    try {
      await waitFor(async () => { const st = await getJson(B, '/api/clipboard/status'); return st.lastApplied?.kind === 'files' && (st.lastApplied.names || []).includes(fname); }, 15000, 250, 'B applied files');
    } catch (e) {
      const dbgB = await getJson(B, '/api/clipboard/status');
      const toasts = cA.msgs.filter(x => x.type === 'toast').map(x => x.message);
      throw new Error(e.message + ' | B=' + JSON.stringify(dbgB) + ' | A.toasts=' + JSON.stringify(toasts.slice(-5)));
    }
    ok('手动发送：复制的文件到被控端剪贴板', true, fname);
    const dropped = await sysGetFiles();
    ok('被控端剪贴板文件引用列表已设置', dropped.length === 1 && dropped[0].includes(fname), dropped.join(' | '));
    if (isWin) {
      // 回归保护：文件剪贴板不能同时写 CF_UNICODETEXT，否则微信等聊天窗口会贴出路径文字而不是文件卡片
      let clipTxt = '';
      try { clipTxt = await psRun('[Console]::OutputEncoding=[Text.Encoding]::UTF8\ntry { Get-Clipboard -Raw } catch {}'); } catch {}
      ok('被控端剪贴板不含路径文本（微信等聊天窗口可粘贴为文件卡片）', !clipTxt.includes(fname), clipTxt.slice(0, 140) || '(无文本格式)');
      const cs = '[DllImport("user32.dll")] public static extern uint EnumClipboardFormats(uint f); [DllImport("user32.dll")] public static extern bool OpenClipboard(IntPtr h); [DllImport("user32.dll")] public static extern bool CloseClipboard();';
      const fmts = await psRun(`Add-Type -Namespace RFT -Name C -MemberDefinition '${cs}'; if(-not [RFT.C]::OpenClipboard([IntPtr]::Zero)){''}else{ $f=0; $l=@(); while(($f=[RFT.C]::EnumClipboardFormats($f)) -ne 0){ $l+=$f }; [void][RFT.C]::CloseClipboard(); $l -join ',' }`);
      const arr = fmts.split(',').map(Number);
      ok('被控端剪贴板为原生 CF_HDROP 且不含 CF_UNICODETEXT', arr.includes(15) && !arr.includes(13), fmts);
    }
    let saved = null;
    if (dropped[0]) { try { const b = fs.readFileSync(dropped[0]); saved = crypto.createHash('sha256').update(b).digest('hex'); } catch {} }
    const want = crypto.createHash('sha256').update(fbuf).digest('hex');
    ok('落盘文件内容与源文件逐字节一致', saved === want, `${dropped[0] || ''}`);
    ok('落盘位置在被控端 data/clip 目录内', !!dropped[0] && dropped[0].startsWith(B.dir), B.dir);
  }

  // ---------- 4. 自动同步（控制端剪贴板变化 → 自动推送） ----------
  cA.cmd('subscribe', { clipSync: true, clipAuto: true });
  await waitFor(async () => { const st = await getJson(A, '/api/clipboard/status'); return st.mode === 'ctl' && st.ready; }, 12000, 200, 'A watcher ready');
  await sleep(300);
  const autoTxt = '自动同步-' + crypto.randomBytes(4).toString('hex');
  await sysSetText(autoTxt);
  try {
    await waitFor(async () => { const st = await getJson(B, '/api/clipboard/status'); return st.lastApplied?.kind === 'text' && st.lastApplied.preview === autoTxt; }, 12000, 300, 'auto push');
    ok('自动同步：本机复制文字后自动发到被控端', true, autoTxt);
  } catch (e) { ok('自动同步：本机复制文字后自动发到被控端', false, e.message); }

  // ---------- 4b. 大图（>2MB）自动同步：验证不会撞上单帧 2MB 上限 ----------
  if (isWin || isMac) {
    const W = 1100, H = 800;
    const raw = crypto.randomBytes(W * H * 3);
    const bigPng = await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
    ok('测试图片大于 2MB', bigPng.length > 2 * 1024 * 1024, (bigPng.length / 1048576).toFixed(2) + 'MB');
    await sysSetImage(bigPng);
    try {
      await waitFor(async () => { const st = await getJson(B, '/api/clipboard/status'); return st.lastApplied?.kind === 'image' && st.lastApplied.bytes > 2 * 1024 * 1024; }, 25000, 300, 'big image');
      ok('自动同步：>2MB 图片完整送达被控端', true);
      const dims = await sysGetImageDims();
      ok('被控端系统剪贴板图片尺寸正确（1100x800）', dims === '1100x800', dims || '(空)');
    } catch (e) { ok('自动同步：>2MB 图片完整送达被控端', false, e.message); }
  }
  // ---------- 4c. 大文件（2.6MB，超过旧单帧 2MB 上限）自动同步 ----------
  if (isWin) {
    const fname = 'big-' + crypto.randomBytes(3).toString('hex') + '.bin';
    const fpath = path.join(ROOT, fname);
    const buf = crypto.randomBytes(Math.round(2.6 * 1024 * 1024));
    fs.writeFileSync(fpath, buf);
    await sysSetFiles([fpath]);
    try {
      await waitFor(async () => { const st = await getJson(B, '/api/clipboard/status'); return st.lastApplied?.kind === 'files' && (st.lastApplied.names || []).includes(fname); }, 30000, 300, 'big files');
      const dropped = await sysGetFiles();
      let saved = null;
      try { saved = crypto.createHash('sha256').update(fs.readFileSync(dropped[0])).digest('hex'); } catch {}
      ok('自动同步：2.6MB 文件送达被控端且逐字节一致', saved === crypto.createHash('sha256').update(buf).digest('hex'), dropped[0] || '(空)');
    } catch (e) { ok('自动同步：2.6MB 文件送达被控端且逐字节一致', false, e.message); }
  }

  // ---------- 5. 被控端剪贴板变化回传控制端（B watcher → console clip 消息） ----------
  // 同机双实例共用一个系统剪贴板，先关掉控制端自动推送，避免两个 watcher 互相抢；被控端 watcher 保持开启
  cA.cmd('subscribe', { clipSync: true, clipAuto: false });
  await sleep(3200);   // 等被控端 watcher 处理完前面的大文件再测回传
  const tgtTxt = '回传-' + crypto.randomBytes(4).toString('hex');
  const cur = cA.cursor();
  await sysSetText(tgtTxt);
  try {
    const m = await cA.waitAfter(cur, x => x.type === 'clip' && (x.kind || 'text') === 'text' && String(x.text || '').includes(tgtTxt), 12000, 'target clip echo');
    ok('被控端剪贴板变化回传控制端（剪贴板消息）', true, m.text);
  } catch (e) {
    const dbgB = await getJson(B, '/api/clipboard/status');
    ok('被控端剪贴板变化回传控制端（剪贴板消息）', false, e.message + ' | B=' + JSON.stringify(dbgB));
  }

  // ---------- 6. 控制端 /api/clipboard 落地（前端收到回传后调用） ----------
  if (isWin || isMac) {
    const png2 = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 20, g: 60, b: 220 } } }).png().toBuffer();
    const r = await postJson(A, '/api/clipboard', { kind: 'image', mime: 'image/png', data: png2.toString('base64') });
    ok('POST /api/clipboard 写入图片', r.ok === true && r.kind === 'image', JSON.stringify(r.error || r.kind));
    const dims = await sysGetImageDims();
    ok('控制端系统剪贴板已写入 32x24 图片', dims === '32x24', dims || '(空)');
    const r2 = await postJson(A, '/api/clipboard', { kind: 'files', files: [{ name: 'x.txt', data: Buffer.from('hello').toString('base64') }] });
    if (isWin) {
      ok('POST /api/clipboard 写入文件', r2.ok === true && r2.kind === 'files', JSON.stringify(r2.error || r2.kind));
      const fl = await sysGetFiles();
      ok('文件剪贴板引用落在控制端 data/clip 目录', fl.length >= 1 && fl[0].startsWith(A.dir), fl.join(' | '));
    }
  }
  // 超限拒绝
  const big = Buffer.alloc(9 * 1024 * 1024, 1).toString('base64');
  const rBig = await postJson(B, '/api/clipboard', { kind: 'image', mime: 'image/png', data: big });
  ok('超限图片被拒绝（>8MB）', rBig.ok === false && /超过|过大/.test(rBig.error || ''), rBig.error || '');

  // ---------- 7. 取消勾选「剪贴板互通」：停止同步并记住偏好 ----------
  cA.cmd('subscribe', { clipSync: false, clipAuto: false, clipPersist: true });
  await sleep(700);
  const stA2 = await getJson(A, '/api/clipboard/status');
  const stB2 = await getJson(B, '/api/clipboard/status');
  ok('关闭互通后两端监听停止', stA2.mode === '' && stB2.mode === '', `${stA2.mode}/${stB2.mode}`);
  const cfgAfter = await getJson(A, '/api/settings');
  ok('关闭互通写入偏好（clipAutoSync=false）', cfgAfter.clipAutoSync === false, JSON.stringify(cfgAfter.clipAutoSync));
  const beforePrev = (await getJson(B, '/api/clipboard/status')).lastApplied?.preview || '';
  await sysSetText('关闭后-' + crypto.randomBytes(4).toString('hex'));
  await sleep(1800);
  const afterPrev = (await getJson(B, '/api/clipboard/status')).lastApplied?.preview || '';
  ok('关闭互通后复制不再自动同步到被控端', afterPrev === beforePrev, `${beforePrev} → ${afterPrev}`);
  cA.cmd('subscribe', { clipSync: true, clipAuto: true, clipPersist: true });
  await waitFor(async () => { const a = await getJson(A, '/api/clipboard/status'); const b = await getJson(B, '/api/clipboard/status'); return a.mode === 'ctl' && a.ready && b.mode === 'tgt' && b.ready; }, 15000, 200, 'watchers restored');
  const stA3 = await getJson(A, '/api/clipboard/status');
  const stB3 = await getJson(B, '/api/clipboard/status');
  const cfgBack = await getJson(A, '/api/settings');
  ok('重新勾选后监听恢复且偏好还原', stA3.mode === 'ctl' && stB3.mode === 'tgt' && cfgBack.clipAutoSync === true, `${stA3.mode}/${stB3.mode}/${cfgBack.clipAutoSync}`);

  await releaseVia(cA, sB.deviceId);
  const stEnd = await getJson(A, '/api/clipboard/status');
  ok('释放会话后自动同步监听已停止', stEnd.mode === '', `mode=${stEnd.mode}`);

  // ---------- 8. 跨机剪贴板直连（数据通道，不需要远程控制会话） ----------
  // 注意：A / B 跑在同一台机器上，共用同一个系统剪贴板，因此用各实例的 lastApplied 状态判定「谁写入了什么」
  try {
    const txt = '直连推送-' + crypto.randomBytes(4).toString('hex');
    await sysSetText(txt);
    const push1 = await postJson(A, '/api/clip/push', { peer: sB.deviceId });
    ok('无会话：A 把本机剪贴板直接推到 B（/api/clip/push）', push1.ok === true && push1.kind === 'text', JSON.stringify(push1.error || push1.kind));
    const stB8 = await getJson(B, '/api/clipboard/status');
    ok('B 的系统剪贴板被写入（lastApplied 文本一致）', stB8.lastApplied?.kind === 'text' && stB8.lastApplied.preview === txt.slice(0, 40), JSON.stringify(stB8.lastApplied || null));

    const txt2 = '直连取回-' + crypto.randomBytes(4).toString('hex');
    await sysSetText(txt2);
    const pull1 = await postJson(A, '/api/clip/pull', { peer: sB.deviceId });
    ok('无会话：A 取回 B 的剪贴板（/api/clip/pull）', pull1.ok === true && pull1.kind === 'text', JSON.stringify(pull1.error || pull1.kind));
    const stA8 = await getJson(A, '/api/clipboard/status');
    ok('A 的系统剪贴板被写入取回的内容', stA8.lastApplied?.kind === 'text' && stA8.lastApplied.preview === txt2.slice(0, 40), JSON.stringify(stA8.lastApplied || null));

    if (isWin || isMac) {
      const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer();
      await sysSetImage(png);
      const pushImg = await postJson(A, '/api/clip/push', { peer: sB.deviceId });
      ok('无会话：图片也能直接推送', pushImg.ok === true && pushImg.kind === 'image', JSON.stringify(pushImg.error || pushImg.kind));
      const stB9 = await getJson(B, '/api/clipboard/status');
      ok('B 收到图片并写入系统剪贴板', stB9.lastApplied?.kind === 'image', JSON.stringify(stB9.lastApplied || null));
      const dims = await sysGetImageDims();
      ok('系统剪贴板确实是 40x30 图片', dims === '40x30', dims || '(空)');
    }

    // 接收方关闭开关 → 推送被拒绝
    await postJson(B, '/api/settings', { clipLink: false });
    const pushDenied = await postJson(A, '/api/clip/push', { peer: sB.deviceId });
    ok('B 关闭「跨机剪贴板」后推送被拒绝并说明原因', pushDenied.ok === false && /关闭/.test(pushDenied.error || ''), pushDenied.error || '');
    await postJson(B, '/api/settings', { clipLink: true });

    // 自动互通：A 复制 → 自动进 B 剪贴板（不需要任何会话）
    await postJson(A, '/api/settings', { clipLinkAuto: true });
    await waitFor(async () => { const a = await getJson(A, '/api/clipboard/status'); return a.mode === 'link' && a.ready; }, 15000, 250, 'A link watcher');
    const autoTxt = '自动直连-' + crypto.randomBytes(4).toString('hex');
    await sysSetText(autoTxt);
    const got = await waitFor(async () => {
      const b = await getJson(B, '/api/clipboard/status');
      return b.lastApplied?.preview === autoTxt.slice(0, 40) ? b.lastApplied : null;
    }, 15000, 250, 'auto link push').catch(() => null);
    ok('自动互通：本机复制后内容自动进入对方剪贴板（无会话）', !!got, got ? '' : 'B 未收到');

    // 关闭自动后不再推送
    await postJson(A, '/api/settings', { clipLinkAuto: false });
    await waitFor(async () => { const a = await getJson(A, '/api/clipboard/status'); return a.mode === ''; }, 8000, 250, 'A link watcher stopped');
    const beforeB = (await getJson(B, '/api/clipboard/status')).lastApplied?.preview || '';
    await sysSetText('关闭自动后-' + crypto.randomBytes(4).toString('hex'));
    await sleep(1800);
    const afterB = (await getJson(B, '/api/clipboard/status')).lastApplied?.preview || '';
    ok('关闭自动互通后复制不再推送', afterB === beforeB, `${beforeB} → ${afterB}`);
  } catch (e) {
    ok('跨机剪贴板直连用例', false, e.message);
  }
} catch (err) {
  fail++;
  failures.push('EXCEPTION: ' + err.message);
  console.error('EXCEPTION', err);
} finally {
  try { cA?.close(); } catch {}
  for (const [, p] of procs) { try { p.child.kill(); } catch {} }
  await sleep(300);
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  console.log(`\n== 剪贴板冒烟: ${pass} 通过 / ${fail} 失败（${((Date.now() - t0) / 1000).toFixed(1)}s）==`);
  if (failures.length) console.log('失败项:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
}
