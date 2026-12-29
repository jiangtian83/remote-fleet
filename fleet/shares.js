// 共享目录：路径沙箱（防越界/符号链接逃逸/排除规则）、列目录、整盘枚举（Windows 多盘 / macOS 卷）
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export const DEFAULT_EXCLUDES = [
  '$Recycle.Bin', 'System Volume Information', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'Recovery',
  '.DS_Store', '.Spotlight-V100', '.fseventsd', '.Trashes'
];

const ERR_TEXT = {
  ENOENT: '文件或目录不存在', EACCES: '没有权限读取', EPERM: '没有权限读取', EISDIR: '这是一个目录',
  ENOTDIR: '不是目录', EMFILE: '打开的文件过多', EBUSY: '文件被占用', ELOOP: '链接层级过深'
};
export function mapFsError(err) {
  const m = new Error(ERR_TEXT[err?.code] || err?.message || '读取失败');
  m.status = err?.code === 'ENOENT' ? 404 : (err?.code === 'EACCES' || err?.code === 'EPERM') ? 403 : 400;
  return m;
}

// 相对路径规范化：统一 '/'，去掉首尾 '/' 与 '.'，拒绝 '..' 与控制字符
export function normRel(p) {
  let s = String(p ?? '').replace(/\\/g, '/').trim();
  if (s.includes('\0')) throw new Error('非法路径');
  s = s.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!s) return '';
  const parts = s.split('/').filter(x => x !== '' && x !== '.');
  if (parts.some(x => x === '..' || /[\x00-\x1f]/.test(x) || x.includes(':'))) throw new Error('非法路径');
  return parts.join('/');
}

const patCache = new Map();
function patRegex(pat) {
  let re = patCache.get(pat);
  if (re) return re;
  const norm = String(pat).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  let body = '';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') { body += '.*'; i++; } else body += '[^/]*';
    } else body += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  re = new RegExp('^' + body + '$', process.platform === 'win32' ? 'i' : '');
  if (patCache.size > 500) patCache.clear();
  patCache.set(pat, re);
  return re;
}

export function isExcluded(share, rel) {
  if (!rel) return false;
  const list = Array.isArray(share?.exclude) ? share.exclude : [];
  for (const p of list) {
    if (!p) continue;
    try { if (patRegex(p).test(rel)) return true; } catch {}
  }
  return false;
}

function inside(root, target) {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

// 把 share 内相对路径解析为绝对路径（纯字符串层面先拦一次越界）
export function resolveInShare(share, rel) {
  const clean = normRel(rel);
  if (isExcluded(share, clean)) throw new Error('该路径已被共享规则排除');
  let realRoot;
  try { realRoot = fs.realpathSync(path.resolve(String(share.path || ''))); } catch { throw new Error('共享目录不存在或不可访问'); }
  const abs = clean ? path.resolve(realRoot, ...clean.split('/')) : realRoot;
  if (!inside(realRoot, abs)) throw new Error('路径越界');
  return { clean, abs, realRoot };
}

// realpath 再校验一次（防符号链接 / junction 逃出根目录）
function assertReal(abs, realRoot) {
  let rp;
  try { rp = fs.realpathSync(abs); } catch { return; }
  if (!inside(realRoot, rp)) throw new Error('路径越界（链接指向共享目录之外）');
}

export async function statInShare(share, rel) {
  const { clean, abs, realRoot } = resolveInShare(share, rel);
  let st;
  try { st = await fs.promises.lstat(abs); } catch (err) { throw mapFsError(err); }
  if (st.isSymbolicLink()) throw new Error('不允许访问链接');
  if (clean) assertReal(abs, realRoot);
  return { name: clean ? clean.split('/').pop() : path.basename(realRoot), path: clean, type: st.isDirectory() ? 'd' : st.isFile() ? 'f' : 'l', size: st.isFile() ? st.size : 0, mtime: st.mtimeMs };
}

const PAGE_SIZE = 500;

export async function listDir(share, rel, cursor) {
  const { clean, abs, realRoot } = resolveInShare(share, rel);
  let st;
  try { st = await fs.promises.stat(abs); } catch (err) { throw mapFsError(err); }
  if (!st.isDirectory()) throw new Error('不是目录');
  if (clean) assertReal(abs, realRoot);
  let ents;
  try { ents = await fs.promises.readdir(abs, { withFileTypes: true }); } catch (err) { throw mapFsError(err); }
  const picked = ents.filter(ent => !isExcluded(share, clean ? clean + '/' + ent.name : ent.name));
  const rows = await Promise.all(picked.map(async ent => {
    const childAbs = path.join(abs, ent.name);
    let type = ent.isDirectory() ? 'd' : ent.isFile() ? 'f' : 'l';
    let size = 0, mtime = 0, denied = false;
    try {
      const s = await fs.promises.lstat(childAbs);
      if (s.isSymbolicLink()) type = 'l';
      else if (s.isDirectory()) type = 'd';
      else if (s.isFile()) { type = 'f'; size = s.size; }
      else type = 'l';
      mtime = s.mtimeMs;
    } catch { denied = true; }
    return { name: ent.name, type, size, mtime, ...(denied ? { denied: true } : {}) };
  }));
  rows.sort((a, b) => (a.type === 'd' ? 0 : 1) - (b.type === 'd' ? 0 : 1) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const start = Math.max(0, parseInt(cursor, 10) || 0);
  const end = Math.min(rows.length, start + PAGE_SIZE);
  return { entries: rows.slice(start, end), next: end < rows.length ? String(end) : '', total: rows.length };
}

export async function openForRead(share, rel) {
  const { clean, abs, realRoot } = resolveInShare(share, rel);
  if (!clean) throw new Error('不能打开目录');
  let st;
  try { st = await fs.promises.lstat(abs); } catch (err) { throw mapFsError(err); }
  if (st.isSymbolicLink()) throw new Error('不允许打开链接');
  if (!st.isFile()) throw new Error('不是普通文件');
  assertReal(abs, realRoot);
  let fh;
  try { fh = await fs.promises.open(abs, 'r'); } catch (err) { throw mapFsError(err); }
  return { fh, size: st.size, mtime: st.mtimeMs, name: path.basename(abs) };
}

// ---------- 整盘枚举 ----------
let diskCache = { at: 0, list: [] };
let diskInflight = null;

function fmtDiskName(letter, label) {
  return label ? `${label} (${letter}:)` : `${letter} 盘`;
}

async function scanWindowsDisks() {
  const ps = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [System.IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.DriveType -eq 'Fixed' } | ForEach-Object { [pscustomobject]@{ id=$_.Name.Substring(0,2); label=[string]$_.VolumeLabel; size=[int64]$_.TotalSize; free=[int64]$_.AvailableFreeSpace } } | ConvertTo-Json -Compress";
  let out;
  try {
    const r = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 8000, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 });
    out = String(r.stdout || '').trim();
  } catch { out = ''; }
  let arr = [];
  try {
    const j = JSON.parse(out || '[]');
    arr = Array.isArray(j) ? j : (j && j.id ? [j] : []);
  } catch { arr = []; }
  // PowerShell 不可用时的兜底：按盘符探测
  if (!arr.length) {
    for (const ch of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const root = ch + ':\\';
      try {
        const st = fs.statfsSync(root);
        arr.push({ id: ch + ':', label: '', size: st.blocks * st.bsize, free: st.bavail * st.bsize });
      } catch {}
    }
  }
  return arr.filter(d => d && /^[A-Z]:$/.test(String(d.id || '').toUpperCase())).map(d => {
    const letter = String(d.id)[0].toUpperCase();
    return {
      id: 'disk-' + letter.toLowerCase(), root: letter + ':\\', letter, label: String(d.label || '').trim(),
      name: fmtDiskName(letter, String(d.label || '').trim()),
      kind: 'disk', size: Number(d.size) || 0, free: Number(d.free) || 0
    };
  }).sort((a, b) => a.letter.localeCompare(b.letter));
}

async function scanUnixDisks() {
  const out = [];
  const add = (root, name) => {
    let size = 0, free = 0;
    try { const st = fs.statfsSync(root); size = st.blocks * st.bsize; free = st.bavail * st.bsize; } catch {}
    const key = root === '/' ? 'disk-root' : 'disk-' + path.basename(root).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    out.push({ id: key, root, letter: '', label: '', name, kind: 'disk', size, free });
  };
  add('/', '/ 根目录');
  if (process.platform === 'darwin') {
    try {
      for (const ent of fs.readdirSync('/Volumes', { withFileTypes: true })) {
        if (!ent.name || ent.name === 'Macintosh HD') continue;
        const p = path.join('/Volumes', ent.name);
        try { if (fs.statSync(p).isDirectory()) add(p, ent.name); } catch {}
      }
    } catch {}
  }
  return out;
}

// 返回本机可整盘共享的固定卷（带 30s 缓存，合并并发调用）
export function listDisks(force = false) {
  if (!force && Date.now() - diskCache.at < 30000 && diskCache.list.length) return Promise.resolve(diskCache.list);
  if (diskInflight) return diskInflight;
  diskInflight = (async () => {
    let list = [];
    try { list = process.platform === 'win32' ? await scanWindowsDisks() : await scanUnixDisks(); }
    catch { list = []; }
    diskCache = { at: Date.now(), list };
    return list;
  })();
  diskInflight.finally(() => { diskInflight = null; });
  return diskInflight;
}

// 共享条目规范化（只读；allow: ['*'] 或 deviceId 列表；exclude 为相对路径通配模式）
export function sanitizeShare(input) {
  if (!input || typeof input !== 'object') return null;
  const id = String(input.id || '').trim();
  const p = String(input.path || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,30}$/i.test(id) || !p) return null;
  const kind = input.kind === 'disk' ? 'disk' : 'dir';
  const allowList = Array.isArray(input.allow) && input.allow.length
    ? [...new Set(input.allow.map(String).filter(x => x === '*' || /^[0-9a-f]{32}$/.test(x)))].slice(0, 100)
    : ['*'];
  return {
    id, kind, name: String(input.name || p).slice(0, 80), path: p, mode: 'ro',
    allow: allowList.length ? allowList : ['*'],
    exclude: Array.isArray(input.exclude) ? input.exclude.map(String).filter(Boolean).slice(0, 100) : [],
    enabled: input.enabled !== false,
    addedAt: Number(input.addedAt) || Date.now()
  };
}

export function diskShareIdFor(root) {
  const r = String(root || '');
  if (/^[A-Za-z]:[\\/]?$/.test(r)) return 'disk-' + r[0].toLowerCase();
  if (r === '/') return 'disk-root';
  return 'disk-' + path.basename(r.replace(/[\\/]+$/, '')).toLowerCase().replace(/[^a-z0-9_-]/g, '');
}
