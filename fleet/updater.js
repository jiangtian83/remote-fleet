// 自动更新：定时检查发布清单 → 下载校验 SHA-256 → 解压覆盖（保留 config/data）→ 原参数重启
// 清单地址默认 https://jiangtian.top/nb/remote-fleet/latest.json，可用 config.updateUrl 或环境变量 RF_UPDATE_URL 覆盖。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';

export const DEFAULT_UPDATE_URL = 'https://jiangtian.top/nb/remote-fleet/latest.json';

export function parseBuild(v) {
  const m = /^peer-v(\d+)/i.exec(String(v || '').trim());
  return m ? Number(m[1]) : 0;
}

function safeEntryName(name) {
  if (!name || name.includes('\\') || name.includes('\0')) return null;
  const n = String(name).replace(/^\.\//, '');
  if (!n || n.startsWith('/') || /^[A-Za-z]:/.test(n)) return null;
  const parts = n.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) return null;
  // 发布包不含个人配置与运行数据；即使清单被篡改也不许覆盖它们
  if (n === 'fleet/config.json' || n.startsWith('data/') || n === '.rfnew') return null;
  return n;
}

// 纯 JS 解压 zip（支持 store / deflate），返回解出的文件列表（相对路径）
export function unzipTo(zipFile, destDir, { maxFile = 32 * 1024 * 1024, maxTotal = 128 * 1024 * 1024 } = {}) {
  const buf = fs.readFileSync(zipFile);
  if (buf.length < 22) throw new Error('不是有效的 zip 文件');
  let eocd = -1;
  const min = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件（缺少目录结尾）');
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (!total || cdOff + cdSize > buf.length) throw new Error('zip 目录异常');
  let off = cdOff;
  const entries = [];
  for (let n = 0; n < total; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const rawName = buf.subarray(off + 46, off + 46 + nlen).toString('utf8');
    off += 46 + nlen + elen + clen;
    if (rawName.endsWith('/')) continue;
    entries.push({ rawName, method, csize, usize, lho });
  }
  let written = 0;
  const files = [];
  fs.mkdirSync(destDir, { recursive: true });
  for (const e of entries) {
    const name = safeEntryName(e.rawName);
    if (!name) continue;
    if (e.usize > maxFile) throw new Error(`压缩包内文件过大: ${name}`);
    if (written + e.usize > maxTotal) throw new Error('压缩包解压后体积超出上限');
    if (e.lho + 30 > buf.length || buf.readUInt32LE(e.lho) !== 0x04034b50) throw new Error('zip 文件头损坏: ' + name);
    const lnlen = buf.readUInt16LE(e.lho + 26);
    const lelen = buf.readUInt16LE(e.lho + 28);
    const start = e.lho + 30 + lnlen + lelen;
    if (start + e.csize > buf.length) throw new Error('zip 数据截断: ' + name);
    const comp = buf.subarray(start, start + e.csize);
    let raw;
    if (e.method === 0) raw = Buffer.from(comp);
    else if (e.method === 8) raw = zlib.inflateRawSync(comp, { maxOutputLength: maxFile });
    else throw new Error('不支持的 zip 压缩方式: ' + e.method);
    if (e.usize && raw.length !== e.usize) throw new Error('解压长度不符: ' + name);
    const dest = path.join(destDir, ...name.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, raw);
    written += raw.length;
    files.push(name);
  }
  if (!files.length) throw new Error('压缩包里没有可更新的文件');
  return files;
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, b, 0, b.length, null);
      if (!n) break;
      h.update(b.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p, base));
    else if (ent.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

export function createUpdater({
  version, dataDir, rootDir, log = () => {},
  isIdle = () => true, getAutoUpdate = () => true, getUrl = () => DEFAULT_UPDATE_URL,
  onChange = () => {}, onRestart = () => process.exit(0),
  initialDelayMs = 15000, intervalMs = 10 * 60 * 1000
}) {
  const curBuild = parseBuild(version);
  const updateDir = path.join(dataDir, 'update');
  const status = {
    current: version, build: curBuild, available: false, latest: '', latestBuild: 0,
    phase: 'idle', error: '', notes: '', url: '', size: 0, sha256: '',
    lastCheckAt: 0, auto: true, from: '', updatedAt: 0, pending: false
  };
  let manifest = null;
  let zipPath = '';
  let running = null;
  let lastUpdated = null;
  try {
    const f = path.join(updateDir, 'last.json');
    if (fs.existsSync(f)) lastUpdated = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {}
  if (lastUpdated && lastUpdated.to === version) {
    status.from = lastUpdated.from || '';
    status.updatedAt = Number(lastUpdated.at) || 0;
  }

  function snapshot() {
    status.auto = !!getAutoUpdate();
    return { ...status };
  }
  function setPhase(phase, extra = {}) {
    status.phase = phase;
    Object.assign(status, extra);
    try { onChange(snapshot()); } catch {}
  }

  async function fetchManifest() {
    const url = getUrl();
    const sep = url.includes('?') ? '&' : '?';
    const res = await fetch(`${url}${sep}t=${Date.now()}`, {
      headers: { 'Cache-Control': 'no-cache', 'User-Agent': `remote-fleet/${version}` },
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) throw new Error(`更新服务器返回 HTTP ${res.status}`);
    const m = await res.json();
    if (!m || typeof m !== 'object') throw new Error('更新清单格式错误');
    const build = Number(m.build) || parseBuild(m.version);
    if (!build || !/^peer-v\d+/.test(String(m.version || '')) || !m.sha256 || !m.url) throw new Error('更新清单缺少字段');
    if (!/^[0-9a-f]{64}$/i.test(String(m.sha256))) throw new Error('更新清单 sha256 无效');
    return { ...m, build, url: new URL(m.url, url).toString(), notes: String(m.notes || '') };
  }

  async function download(m) {
    const dir = updateDir;
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `remote-fleet-${m.version}.zip`);
    const tmp = dest + '.part';
    const res = await fetch(m.url, { signal: AbortSignal.timeout(120000), headers: { 'Cache-Control': 'no-cache' } });
    if (!res.ok) throw new Error(`下载更新包失败：HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > 60 * 1024 * 1024) throw new Error('更新包体积异常');
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > 60 * 1024 * 1024) throw new Error('更新包超过 60MB 上限');
      chunks.push(chunk);
    }
    const buf = Buffer.concat(chunks);
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    if (m.sha256 && hash !== String(m.sha256).toLowerCase()) {
      throw new Error(`更新包校验失败（SHA-256 不匹配）`);
    }
    if (m.size && Number(m.size) !== buf.length) {
      throw new Error(`更新包大小不符（应为 ${m.size}，实际 ${buf.length}）`);
    }
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
    return { file: dest, bytes: buf.length, sha256: hash };
  }

  async function check(manual = false) {
    if (running) return running;
    running = (async () => {
      if (status.phase === 'installing') return snapshot();
      setPhase('checking', { error: '', notes: '' });
      try {
        const m = await fetchManifest();
        status.lastCheckAt = Date.now();
        status.latest = m.version;
        status.latestBuild = m.build;
        status.notes = m.notes || '';
        status.url = m.url;
        status.size = Number(m.size) || 0;
        status.sha256 = m.sha256;
        if (m.build <= curBuild) {
          manifest = null; zipPath = '';
          setPhase('latest', { available: false, pending: false });
          return snapshot();
        }
        manifest = m;
        status.available = true;
        setPhase('downloading');
        await download(m);
        zipPath = path.join(updateDir, `remote-fleet-${m.version}.zip`);
        setPhase('ready', { pending: false });
        log(`检测到新版本 ${m.version}${m.notes ? '（' + m.notes + '）' : ''}`);
        if (getAutoUpdate() && isIdle() && !process.env.RF_UPDATE_NO_AUTO) {
          // 稍后执行，避免在 check 同一轮里立即退出
          setTimeout(() => { apply().catch(() => {}); }, 400);
        } else if (!isIdle()) {
          status.pending = true;
          setPhase('ready', { pending: true });
        }
        return snapshot();
      } catch (err) {
        manifest = null; zipPath = '';
        const msg = err?.name === 'TimeoutError' ? '连接更新服务器超时' : (err?.message || String(err));
        setPhase('error', { available: false, pending: false, error: msg });
        if (manual) log('检查更新失败：' + msg);
        return snapshot();
      }
    })();
    try { return await running; } finally { running = null; }
  }

  async function apply() {
    if (!manifest) throw new Error('没有可安装的新版本，请先检查更新');
    if (status.phase === 'installing') return snapshot();
    if (!getAutoUpdate() && !manifest) throw new Error('未开启自动更新');
    if (!isIdle() && !process.env.RF_UPDATE_FORCE) throw new Error('当前有进行中的远程会话，空闲后会自动安装');
    setPhase('installing', { error: '' });
    const staging = path.join(updateDir, `staging-${manifest.version}`);
    const backup = path.join(updateDir, 'backup');
    try {
      if (!zipPath || !fs.existsSync(zipPath)) throw new Error('更新包不存在');
      if (sha256File(zipPath) !== String(manifest.sha256).toLowerCase()) throw new Error('更新包校验失败');
      fs.rmSync(staging, { recursive: true, force: true });
      fs.mkdirSync(staging, { recursive: true });
      const files = unzipTo(zipPath, staging);
      const entry = files.find(f => f === 'fleet/index.js');
      if (!entry) throw new Error('更新包缺少 fleet/index.js');
      const chk = spawnSync(process.execPath, ['--check', path.join(staging, 'fleet', 'index.js')], { encoding: 'utf8', timeout: 20000 });
      if (chk.status !== 0) throw new Error('更新包入口脚本语法校验失败');

      // 备份当前被覆盖的文件
      fs.rmSync(backup, { recursive: true, force: true });
      fs.mkdirSync(backup, { recursive: true });
      for (const rel of files) {
        const src = path.join(staging, ...rel.split('/'));
        const dest = path.join(rootDir, ...rel.split('/'));
        if (fs.existsSync(dest)) {
          const bdest = path.join(backup, ...rel.split('/'));
          fs.mkdirSync(path.dirname(bdest), { recursive: true });
          fs.copyFileSync(dest, bdest);
        }
      }
      // 覆盖安装（保留 config.json 与 data/）
      for (const rel of files) {
        const src = path.join(staging, ...rel.split('/'));
        const dest = path.join(rootDir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        try {
          const tmp = dest + '.rfnew';
          fs.copyFileSync(src, tmp);
          try { fs.renameSync(tmp, dest); }
          catch { fs.copyFileSync(src, dest); try { fs.unlinkSync(tmp); } catch {} }
        } catch (err) {
          throw new Error(`写入 ${rel} 失败：${err.message}`);
        }
      }
      fs.mkdirSync(updateDir, { recursive: true });
      fs.writeFileSync(path.join(updateDir, 'last.json'), JSON.stringify({
        from: version, to: manifest.version, at: Date.now(), sha256: manifest.sha256
      }, null, 2));
      try { fs.unlinkSync(zipPath); } catch {}
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
      status.updatedAt = Date.now();
      status.from = version;
      log(`已安装 ${manifest.version}，正在重启到新版本…`);
      setPhase('restarting');
      if (process.env.RF_UPDATE_NO_RESTART === '1') {
        setPhase('ready');
        return snapshot();
      }
      // 以原参数拉起新进程（RF_UPDATED=1 时新进程会在端口占用时等待旧进程退出）
      const args = [process.argv[1], ...process.argv.slice(2)];
      const child = spawn(process.execPath, args, {
        cwd: rootDir, detached: true, stdio: 'ignore', windowsHide: true,
        env: { ...process.env, RF_UPDATED: '1', RF_UPDATED_FROM: version }
      });
      let spawned = false;
      child.once('spawn', () => { spawned = true; });
      child.once('error', err => { log('重启新版本失败：' + err.message); });
      child.unref();
      setTimeout(() => {
        if (spawned) onRestart();
        else {
          setPhase('error', { error: '安装完成，但自动重启失败，请手动重新启动' });
        }
      }, 550);
      return snapshot();
    } catch (err) {
      const msg = err?.message || String(err);
      log('更新失败：' + msg);
      setPhase('error', { error: msg });
      throw err;
    }
  }

  function start() {
    const t0 = setTimeout(() => { if (getAutoUpdate()) check(false).catch(() => {}); }, Math.max(500, Number(process.env.RF_UPDATE_INITIAL_MS) || initialDelayMs));
    t0.unref();
    const tm = setInterval(() => { if (getAutoUpdate()) check(false).catch(() => {}); }, intervalMs);
    tm.unref();
    // 忙时下载完成的更新：空闲后自动安装
    const tp = setInterval(() => {
      if (manifest && status.phase === 'ready' && status.available && getAutoUpdate() && isIdle()) {
        apply().catch(() => {});
      }
    }, 60 * 1000);
    tp.unref();
  }

  function noteIdle() {
    if (manifest && status.phase === 'ready' && status.available && getAutoUpdate() && isIdle()) {
      setTimeout(() => apply().catch(() => {}), 1200);
    }
  }

  // 发现同网段/已配对设备跑着更新版本时，立即触发一次检查（不必等定时轮询）
  let lastNudgeAt = 0;
  function nudge(reason = '') {
    if (!getAutoUpdate()) return false;
    if (status.available || status.pending) return false;
    if (['checking', 'downloading', 'installing', 'restarting'].includes(status.phase)) return false;
    const now = Date.now();
    if (now - lastNudgeAt < 45000) return false;
    lastNudgeAt = now;
    if (reason) log(`发现更新版本的设备（${reason}），立即检查更新`);
    setTimeout(() => { if (getAutoUpdate()) check(false).catch(() => {}); }, 1200).unref?.();
    return true;
  }

  return { check, apply, start, noteIdle, nudge, status: snapshot, snapshot };
}
