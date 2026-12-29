// 共享数据面（数据通道，与控制权无关）：
// 服务端：响应设备群成员发来的 fs_shares / fs_list / fs_stat / fs_open / fs_read / fs_close（只读、按共享授权、被访问端本地判定）
// 客户端：主动连接群成员（局域网直连优先，跨网走中继 E2E），浏览共享、按偏移量分块并发读（滑动窗口 6 块 × 128KB）
import fs from 'node:fs';
import crypto from 'node:crypto';
import { listDir, statInShare, openForRead, normRel } from './shares.js';

const CHUNK = 128 * 1024;
const WINDOW = 6;
const REQ_TIMEOUT = 15000;
const STREAM_TIMEOUT = 30000;
const IDLE_MS = 120000;
const MAX_HANDLES = 16;

export function createFsService(ctx) {
  const { cfg } = ctx;
  const links = new Map();   // peerId → DataLink
  const shareCache = new Map(); // peerId → { at, shares }

  // ================= 服务端（本机作为被读取端） =================
  function shareAllows(s, requesterId) {
    if (!s || s.enabled === false) return false;
    const allow = Array.isArray(s.allow) && s.allow.length ? s.allow : ['*'];
    return allow.includes('*') || allow.includes(requesterId);
  }
  function publicShare(s) {
    return { id: s.id, name: s.name, kind: s.kind || 'dir', mode: 'ro', size: 0 };
  }
  function visibleShares(requesterId) {
    if (cfg.sharesPaused) return [];
    return (cfg.shares || []).filter(s => shareAllows(s, requesterId)).map(publicShare);
  }
  function shareFor(requesterId, shareId) {
    return (cfg.shares || []).find(s => s.id === String(shareId || '') && shareAllows(s, requesterId)) || null;
  }
  function guard(conn) {
    if (cfg.sharesPaused) throw new Error('对方已暂停共享');
    if (cfg.fileShare === false) throw new Error('对方已关闭文件共享（只读）');
    if (!ctx.isMember(conn.remoteId)) throw new Error('尚未配对：请先在任意一端输入对方连接码完成配对');
  }
  function auditHandle(conn, h) {
    try {
      ctx.auditFs({
        ts: new Date(h.at).toISOString(), kind: 'fs_read',
        reader: { deviceId: conn.remoteId, name: conn.remoteName || conn.remoteId.slice(0, 8) },
        share: h.shareName, path: h.path, bytes: h.bytes, durationMs: Date.now() - h.at, ok: true
      });
    } catch {}
  }
  function closeHandle(conn, fid) {
    const h = conn.fsHandles?.get(fid);
    if (!h) return;
    conn.fsHandles.delete(fid);
    try { h.fh.close(); } catch {}
    if (h.bytes > 0) auditHandle(conn, h);
  }

  async function serveList(conn, msg) {
    try {
      guard(conn);
      const s = shareFor(conn.remoteId, msg.share);
      if (!s) throw new Error('共享不存在或未授权给你');
      const r = await listDir(s, msg.path, msg.cursor);
      conn.send({ type: 'fs_list_res', req: msg.req, ok: true, share: s.id, name: s.name, path: normRel(msg.path), entries: r.entries, next: r.next, total: r.total });
    } catch (err) { conn.send({ type: 'fs_err', req: msg.req, error: err.message || '读取失败' }); }
  }
  async function serveStat(conn, msg) {
    try {
      guard(conn);
      const s = shareFor(conn.remoteId, msg.share);
      if (!s) throw new Error('共享不存在或未授权给你');
      const st = await statInShare(s, msg.path);
      conn.send({ type: 'fs_stat_res', req: msg.req, ok: true, ...st });
    } catch (err) { conn.send({ type: 'fs_err', req: msg.req, error: err.message || '读取失败' }); }
  }
  async function serveOpen(conn, msg) {
    try {
      guard(conn);
      const s = shareFor(conn.remoteId, msg.share);
      if (!s) throw new Error('共享不存在或未授权给你');
      const clean = normRel(msg.path);
      const opened = await openForRead(s, clean);
      const fid = crypto.randomBytes(6).toString('hex');
      conn.fsHandles = conn.fsHandles || new Map();
      while (conn.fsHandles.size >= MAX_HANDLES) closeHandle(conn, conn.fsHandles.keys().next().value);
      conn.fsHandles.set(fid, { fid, fh: opened.fh, size: opened.size, share: s.id, shareName: s.name, path: clean, name: opened.name, bytes: 0, at: Date.now() });
      conn.send({ type: 'fs_open_res', req: msg.req, ok: true, fid, size: opened.size, mtime: opened.mtime, name: opened.name });
    } catch (err) { conn.send({ type: 'fs_err', req: msg.req, error: err.message || '打开失败' }); }
  }
  function serveRead(conn, msg) {
    const h = conn.fsHandles?.get(msg.fid);
    if (!h) return conn.send({ type: 'fs_err', req: msg.req, error: '文件会话已失效，请重新打开' });
    const offset = Math.max(0, Number(msg.offset) || 0);
    const want = Math.min(CHUNK, Math.max(0, Number(msg.len) || CHUNK), Math.max(0, h.size - offset));
    if (want <= 0) return conn.send({ type: 'fs_chunk', req: msg.req, offset, n: 0, eof: true });
    const buf = Buffer.allocUnsafe(want);
    fs.read(h.fh.fd, buf, 0, want, offset, (err, n) => {
      if (conn.closed) return;
      if (err) return conn.send({ type: 'fs_err', req: msg.req, error: '读取失败' });
      if (!n) return conn.send({ type: 'fs_chunk', req: msg.req, offset, n: 0, eof: true });
      h.bytes += n;
      conn.send({ type: 'fs_chunk', req: msg.req, offset, n, data: buf.toString('base64', 0, n), eof: offset + n >= h.size });
    });
  }

  // 处理入站的 fs_* 消息（仅限已通过设备群认证的连接）；返回 true 表示已消费
  function handleServerMessage(conn, msg) {
    switch (msg.type) {
      case 'fs_shares': {
        try { guard(conn); conn.send({ type: 'fs_shares_res', req: msg.req, shares: visibleShares(conn.remoteId) }); }
        catch (err) { conn.send({ type: 'fs_err', req: msg.req, error: err.message }); }
        return true;
      }
      case 'fs_list': serveList(conn, msg); return true;
      case 'fs_stat': serveStat(conn, msg); return true;
      case 'fs_open': serveOpen(conn, msg); return true;
      case 'fs_read': serveRead(conn, msg); return true;
      case 'fs_close': closeHandle(conn, msg.fid); return true;
      default: return false;
    }
  }
  function closeConn(conn) {
    if (!conn.fsHandles) return;
    for (const fid of [...conn.fsHandles.keys()]) closeHandle(conn, fid);
  }

  // ================= 客户端（本机去读别人的共享） =================
  function onLinkMessage(dl, m) {
    if (!m || typeof m.type !== 'string') return;
    if (m.type === 'auth_ack') { if (dl.authWaiter) dl.authWaiter(m); return; }
    if (m.type === 'group_sync') { try { ctx.onGroupSync(m.group, dl.peerId); } catch {} return; }
    if (m.req && dl.pending.has(m.req)) {
      const p = dl.pending.get(m.req);
      dl.pending.delete(m.req);
      p.resolve(m);
    }
  }
  function failLink(dl, err) {
    dl.alive = false; dl.ready = false;
    if (links.get(dl.peerId) === dl) links.delete(dl.peerId);
    if (dl.authWaiter) { const w = dl.authWaiter; dl.authWaiter = null; w({ ok: false, error: err.message }); }
    for (const p of dl.pending.values()) p.reject(err);
    dl.pending.clear();
  }
  function onLinkClose(dl) {
    if (!dl.alive) return;
    failLink(dl, new Error('与设备的连接已断开'));
  }

  async function getLink(peerId, code = '', opts = {}) {
    peerId = String(peerId || '');
    code = String(code || '').trim();
    const cur = links.get(peerId);
    if (cur) {
      if (cur.alive && cur.ready) { cur.lastUsed = Date.now(); return cur; }
      if (cur.connecting && !code) return cur.connecting;
      if (cur.connecting) { try { await cur.connecting; } catch {} return getLink(peerId, code, opts); }
    }
    const dl = { peerId, link: null, ready: false, alive: false, connecting: null, pending: new Map(), seq: 0, lastUsed: Date.now(), authWaiter: null };
    dl.connecting = (async () => {
      const peer = ctx.peerList().find(p => p.id === peerId);
      if (!peer) throw new Error('设备不存在或未发现');
      if (!peer.online) throw new Error('设备当前离线');
      if (peer.compatible === false) throw new Error('对方版本过旧，需升级到最新版');
      let link;
      try { link = await ctx.openPeerLink(peer); }
      catch (err) { throw new Error(err.message || '无法连接到设备'); }
      dl.link = link; dl.alive = true;
      link.onMessage = m => onLinkMessage(dl, m);
      link.onClose = () => onLinkClose(dl);
      try {
        const ack = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('对方无响应（数据通道认证超时）')), 6000);
          dl.authWaiter = m => { clearTimeout(timer); dl.authWaiter = null; resolve(m); };
          try { link.send({ type: 'auth', deviceId: cfg.deviceId, name: cfg.name, code, group: true, clip: !!opts.clip }); }
          catch { clearTimeout(timer); reject(new Error('发送失败')); }
        });
        if (!ack.ok) {
          const e = new Error(ack.error || '对方拒绝访问');
          e.needCode = !!ack.needCode || /连接码/.test(e.message);
          throw e;
        }
        if (!ack.group) throw new Error('对方未开启文件共享');
        dl.ready = true;
        links.set(peerId, dl);
        try { ctx.onPaired?.(peerId); } catch {}
        shareCache.delete(peerId);
        return dl;
      } catch (err) {
        dl.alive = false;
        try { link.onClose = null; link.close(); } catch {}
        throw err;
      }
    })();
    dl.connecting.then(() => { try { dl.connecting = null; } catch {} }, () => { dl.connecting = null; });
    return dl.connecting;
  }

  function request(dl, msg, timeout = REQ_TIMEOUT) {
    if (!dl || !dl.alive || !dl.link || dl.link.closed) return Promise.reject(new Error('数据通道已断开'));
    const req = 'q' + (++dl.seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { dl.pending.delete(req); reject(new Error('设备响应超时')); }, timeout);
      dl.pending.set(req, {
        resolve: m => { clearTimeout(timer); resolve(m); },
        reject: err => { clearTimeout(timer); reject(err); }
      });
      try { dl.link.send({ ...msg, req }); }
      catch (err) { clearTimeout(timer); dl.pending.delete(req); reject(err); }
    });
  }

  async function remoteShares(peerId, force = false, code = '') {
    const c = shareCache.get(peerId);
    if (!force && !code && c && Date.now() - c.at < 5000) return c.shares;
    const dl = await getLink(peerId, code);
    const r = await request(dl, { type: 'fs_shares' });
    if (r.error) throw new Error(r.error);
    const shares = Array.isArray(r.shares) ? r.shares : [];
    shareCache.set(peerId, { at: Date.now(), shares });
    return shares;
  }

  async function remoteList(peerId, share, relPath, cursor = '') {
    const dl = await getLink(peerId);
    const r = await request(dl, { type: 'fs_list', share: String(share || ''), path: String(relPath || ''), cursor: String(cursor || '') });
    if (r.error) throw new Error(r.error);
    return { entries: r.entries || [], next: r.next || '', total: r.total || 0, share: r.share, name: r.name, path: r.path || '' };
  }

  async function remoteOpen(peerId, share, relPath) {
    const dl = await getLink(peerId);
    const r = await request(dl, { type: 'fs_open', share: String(share || ''), path: String(relPath || '') });
    if (!r.ok || r.error) throw new Error(r.error || '无法打开文件');
    return { dl, fid: r.fid, size: Number(r.size) || 0, mtime: Number(r.mtime) || 0, name: r.name || '' };
  }

  // 从 start..end（含）按窗口并发读取，逐块交给 onData；onData 可返回 Promise 做背压，返回 false 表示中止
  async function streamOpen(op, start, end, onData) {
    const { dl, fid, size } = op;
    start = Math.max(0, Number(start) || 0);
    end = end === undefined || end === null ? size - 1 : Math.min(size - 1, Number(end));
    if (size <= 0 || start > end) return 0;
    const pending = [];
    let next = start, written = 0;
    const fill = () => {
      while (pending.length < WINDOW && next <= end) {
        const off = next;
        const len = Math.min(CHUNK, end - off + 1);
        next += len;
        const pr = request(dl, { type: 'fs_read', fid, offset: off, len }, STREAM_TIMEOUT).then(r => {
          if (r.error) throw new Error(r.error);
          return r.data ? Buffer.from(r.data, 'base64') : Buffer.alloc(0);
        });
        pr.catch(() => {});
        pending.push(pr);
      }
    };
    fill();
    while (pending.length) {
      const p = pending.shift();
      let buf;
      try { buf = await p; }
      catch (err) { for (const q of pending) q.catch(() => {}); throw err; }
      fill();
      if (!buf.length) break;
      written += buf.length;
      const r = onData(buf);
      if (r === false) throw new Error('下载已取消');
      if (r && typeof r.then === 'function') await r;
    }
    return written;
  }

  async function remoteClose(peerId, fid) {
    const dl = links.get(peerId);
    if (dl && dl.alive && dl.link && !dl.link.closed) { try { dl.link.send({ type: 'fs_close', fid }); } catch {} }
  }

  function closePeer(peerId) {
    const dl = links.get(peerId);
    if (!dl) return;
    try { dl.link?.close(); } catch {}
    failLink(dl, new Error('连接已关闭'));
  }
  function closeAll() {
    for (const peerId of [...links.keys()]) closePeer(peerId);
  }
  // 定期回收空闲数据连接
  const idleTimer = setInterval(() => {
    const now = Date.now();
    for (const [peerId, dl] of [...links]) if (now - dl.lastUsed > IDLE_MS && dl.pending.size === 0) closePeer(peerId);
    if (shareCache.size > 64) shareCache.clear();
  }, 20000);
  idleTimer.unref?.();

  return {
    handleServerMessage, closeConn,
    visibleShares, publicShare,
    remoteShares, remoteList, remoteOpen, streamOpen, remoteClose,
    getLink, closePeer, closeAll, request
  };
}
