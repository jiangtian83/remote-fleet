// 手机被控端（Android App）：手机主动连到电脑的「手机接入」端口，注册后作为一台设备出现在控制台里。
// 协议（局域网明文 WebSocket JSON，仅在与可信手机同网时开启；默认关闭）：
//   手机 → 电脑：{type:'register', code, deviceId, name, width, height} 或 {type:'register', token, deviceId, name, width, height}
//   电脑 → 手机：{type:'registered', ok, id, token, name} / {type:'registered', ok:false, error}
// 之后电脑的控制器把手机当作普通被控端：auth / claim / subscribe / input / release 等消息原样走 WS；
// 手机回 auth_ack / claim_ack / frame / input_ack / ended。
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { qrSvg } from './qr.js';

const PHONE_VERSION = 'phone-1';

function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function createPhoneService({ cfg, saveConfig, log, lanIPv4List, getProto, onChange, relayInfo }) {
  const live = new Map(); // 规范 ID（phone:xxx）→ { ws, id, deviceId, name, width, height, ip, busy, link, at }
  let httpServer = null;
  let wss = null;
  let listening = false;
  let lastError = '';

  const sanitize = () => {
    cfg.phoneLink = !!cfg.phoneLink;
    cfg.phonePort = Number(process.env.RF_PHONE_PORT) || (Number(cfg.phonePort) >= 1024 && Number(cfg.phonePort) <= 65535 ? Number(cfg.phonePort) : 17650);
    if (!/^\d{6}$/.test(String(cfg.phoneCode || ''))) cfg.phoneCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    cfg.phones = Array.isArray(cfg.phones) ? cfg.phones.filter(p => p && typeof p.id === 'string' && /^[a-zA-Z0-9_-]{6,64}$/.test(p.id) && typeof p.token === 'string').map(p => ({
      id: p.id, token: p.token, name: String(p.name || 'Android 手机').slice(0, 60), at: Number(p.at) || 0, width: Number(p.width) || 0, height: Number(p.height) || 0
    })).slice(-16) : [];
  };
  sanitize();

  const cid = deviceId => `phone:${deviceId}`;

  function peers() {
    const out = [];
    const seen = new Set();
    for (const p of cfg.phones) {
      const id = cid(p.id);
      const l = live.get(id);
      seen.add(p.id);
      out.push({
        id, name: (l && l.name) || p.name || 'Android 手机', os: 'Android', arch: '', role: '',
        screen: { width: (l && l.width) || p.width || 0, height: (l && l.height) || p.height || 0 },
        monitors: 1, state: l ? (l.busy ? 'controlled' : 'idle') : 'offline', version: PHONE_VERSION, proto: getProto(),
        relay: false, relayPort: 0, hub: '', online: !!l, latency: 0,
        paths: { lan: false, manual: true, relay: false }, addrs: [], source: 'phone',
        kind: 'phone', compatible: true, paired: true, group: false, phoneId: p.id
      });
    }
    for (const [id, l] of live) {
      if (seen.has(l.deviceId)) continue;
      out.push({
        id, name: l.name || 'Android 手机', os: 'Android', arch: '', role: '',
        screen: { width: l.width || 0, height: l.height || 0 }, monitors: 1, state: l.busy ? 'controlled' : 'idle',
        version: PHONE_VERSION, proto: getProto(), relay: false, relayPort: 0, hub: '', online: true, latency: 0,
        paths: { lan: false, manual: true, relay: false }, addrs: [], source: 'phone',
        kind: 'phone', compatible: true, paired: true, group: false, phoneId: l.deviceId
      });
    }
    return out;
  }

  function info(loopback = true) {
    const base = {
      ok: true, enabled: !!cfg.phoneLink, port: cfg.phonePort, running: listening, error: lastError,
      phones: [...live.values()].map(l => ({ id: cid(l.deviceId), name: l.name, ip: l.ip, busy: l.busy })),
      paired: cfg.phones.map(p => ({ id: cid(p.id), name: p.name, online: live.has(cid(p.id)) }))
    };
    if (!loopback) return base;
    const code = cfg.phoneCode;
    const urls = lanIPv4List().map(x => {
      const addr = `${x.ip}:${cfg.phonePort}`;
      const url = `rfphone://${addr}?code=${code}`;
      return { name: x.name, ip: x.ip, addr, url, qr: qrSvg(url, { pixel: 4, alt: `手机被控端 ${addr}` }) };
    });
    // 经中继：App 用 host:端口/d/<电脑设备号> 作为地址（二维码是完整 rfphone:// 链接，含 dev）
    const relay = typeof relayInfo === 'function' ? relayInfo() : null;
    if (relay) {
      for (const host of relay.hosts) {
        const addr = `${host}:${relay.mobilePort}/d/${cfg.deviceId}`;
        const url = `rfphone://${host}:${relay.mobilePort}?code=${code}&dev=${cfg.deviceId}`;
        urls.push({ name: `中继 · ${relay.name}`, ip: host, addr, url, relay: true, qr: qrSvg(url, { pixel: 4, alt: `手机被控端(中继) ${host}` }) });
      }
    }
    return { ...base, code, urls, relay: relay ? { hubId: relay.hubId, name: relay.name, mobilePort: relay.mobilePort } : null };
  }

  function broadcast() { try { onChange && onChange(); } catch {} }

  function reject(ws, error) {
    try { ws.send(JSON.stringify({ type: 'registered', ok: false, error })); } catch {}
    setTimeout(() => { try { ws.close(4003, 'rejected'); } catch {} }, 800);
  }

  function handleConnection(ws, req) {
    const viaRelay = String((req.headers && req.headers['x-rf-via']) || '') === 'relay';
    const ip = viaRelay ? '经中继' : String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    let registered = false;
    const onRegister = raw => {
      if (registered) return;
      let m; try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (!m || m.type !== 'register') return;
      if (!cfg.phoneLink) return reject(ws, '电脑端未开启「手机被控端接入」');
      const deviceId = String(m.deviceId || '').trim();
      const name = String(m.name || 'Android 手机').slice(0, 60) || 'Android 手机';
      const width = Math.max(0, Math.min(10000, Number(m.width) || 0));
      const height = Math.max(0, Math.min(10000, Number(m.height) || 0));
      if (!/^[a-zA-Z0-9_-]{6,64}$/.test(deviceId)) return reject(ws, '设备标识无效');
      // 校验：已有配对令牌，或本次使用电脑端显示的 6 位配对码
      const paired = cfg.phones.find(p => p.id === deviceId && typeof m.token === 'string' && safeEqual(m.token, p.token));
      const byCode = !paired && m.code !== undefined && safeEqual(String(m.code).trim(), cfg.phoneCode);
      if (!paired && !byCode) return reject(ws, '配对码错误或已失效，请在电脑端重新查看配对码');
      const id = cid(deviceId);
      const old = live.get(id);
      if (old && old.ws !== ws) { try { old.ws.close(4001, 'replaced'); } catch {} }
      if (!paired) {
        cfg.phones = [...cfg.phones.filter(p => p.id !== deviceId), { id: deviceId, token: crypto.randomBytes(16).toString('hex'), name, at: Date.now(), width, height }].slice(-16);
      } else {
        const p = cfg.phones.find(x => x.id === deviceId);
        if (p) { p.name = name; p.width = width || p.width; p.height = height || p.height; }
      }
      saveConfig(cfg);
      const token = cfg.phones.find(p => p.id === deviceId).token;
      const entry = { ws, id, deviceId, name, width, height, ip, busy: false, link: null, at: Date.now(), alive: true };
      live.set(id, entry);
      registered = true;
      ws.removeListener('message', onRegister);
      ws.on('pong', () => { entry.alive = true; });
      ws.on('close', () => {
        if (live.get(id) === entry) live.delete(id);
        if (entry.link) { const cb = entry.link.onClose; try { entry.link.onClose = null; entry.link.onMessage = null; cb && cb(); } catch {} }
        log(`手机断开：${name}（${ip}）`);
        broadcast();
      });
      ws.on('error', () => {});
      ws.on('message', raw => {
        const link = entry.link;
        if (!link || link.closed) return;
        let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'ping') { try { ws.send(JSON.stringify({ type: 'pong' })); } catch {} return; }
        if (link.onMessage) { try { link.onMessage(msg); } catch {} }
      });
      try { ws.send(JSON.stringify({ type: 'registered', ok: true, id, token, name: cfg.name })); } catch {}
      log(`手机已接入：${name}（${ip}，${width}×${height}）`);
      broadcast();
    };
    ws.on('message', onRegister);
    ws.on('error', () => {});
  }

  function start(attempt = 0) {
    return new Promise((resolve, reject) => {
      if (!cfg.phoneLink) return resolve(false);
      if (listening) return resolve(true);
      let port = cfg.phonePort;
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Remote Fleet 手机被控端接入端口：请用 Android App 连接（非网页服务）\n');
      });
      const w = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024, perMessageDeflate: false });
      server.on('upgrade', (req, socket, head) => {
        try {
          const { pathname } = new URL(req.url, 'http://localhost');
          if (pathname !== '/phone' || !cfg.phoneLink) { socket.destroy(); return; }
          w.handleUpgrade(req, socket, head, ws => w.emit('connection', ws, req));
        } catch { socket.destroy(); }
      });
      w.on('connection', handleConnection);
      const onErr = err => {
        server.removeListener('listening', onOk);
        if (err.code === 'EADDRINUSE' && attempt < 12) { port += 1; start(attempt + 1).then(resolve, reject); }
        else { lastError = err.message || String(err); try { server.close(); } catch {} reject(err); }
      };
      const onOk = () => {
        server.removeListener('error', onErr);
        httpServer = server; wss = w; listening = true; lastError = '';
        cfg.phonePort = server.address().port; saveConfig(cfg);
        const t = setInterval(() => {
          for (const l of live.values()) {
            if (!l.alive) { try { l.ws.terminate(); } catch {} continue; }
            l.alive = false;
            try { l.ws.ping(); } catch {}
          }
        }, 10000);
        t.unref();
        server._phoneHeartbeat = t;
        log(`手机被控端接入已开启：端口 ${cfg.phonePort}（配对码 ${cfg.phoneCode}）`);
        resolve(true);
      };
      server.once('error', onErr);
      server.once('listening', onOk);
      server.listen(port, '0.0.0.0');
    });
  }

  function stop() {
    for (const l of [...live.values()]) {
      try { l.ws.send(JSON.stringify({ type: 'ended', reason: 'phone-off', message: '电脑端已关闭手机被控端接入' })); } catch {}
      try { l.ws.close(1000, 'phone-off'); } catch {}
    }
    live.clear();
    if (httpServer) {
      if (httpServer._phoneHeartbeat) clearInterval(httpServer._phoneHeartbeat);
      try { httpServer.close(); } catch {}
      try { wss && wss.close(); } catch {}
      try { httpServer.closeAllConnections?.(); } catch {}
    }
    httpServer = null; wss = null; listening = false;
  }

  async function action(body) {
    if (body.action === 'rotate') {
      let code = cfg.phoneCode;
      for (let i = 0; i < 50 && code === cfg.phoneCode; i++) code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      cfg.phoneCode = code; saveConfig(cfg);
      return info(true);
    }
    if (body.remove) {
      const raw = String(body.remove);
      const deviceId = raw.replace(/^phone:/, '');
      cfg.phones = cfg.phones.filter(p => p.id !== deviceId);
      saveConfig(cfg);
      const l = live.get(cid(deviceId));
      if (l) { try { l.ws.send(JSON.stringify({ type: 'ended', reason: 'removed', message: '已被电脑端移除' })); } catch {} try { l.ws.close(4004, 'removed'); } catch {} live.delete(cid(deviceId)); }
      broadcast();
      return info(true);
    }
    if (body.enabled === true) {
      cfg.phoneLink = true; saveConfig(cfg);
      try { await start(); } catch (err) { cfg.phoneLink = false; saveConfig(cfg); return { ...info(true), ok: false, error: '开启失败：' + (err.message || err) }; }
      broadcast();
      return info(true);
    }
    if (body.enabled === false) {
      cfg.phoneLink = false; saveConfig(cfg);
      stop();
      broadcast();
      return info(true);
    }
    return info(true);
  }

  // 控制器连接手机：返回与 makeDirectLink 相同形状的 link（send/close/onMessage/onClose）
  function openLink(peerId) {
    return new Promise((resolve, reject) => {
      const entry = live.get(peerId);
      if (!entry || entry.ws.readyState !== 1) return reject(new Error('手机当前离线或未连接'));
      const ws = entry.ws;
      const link = {
        kind: 'phone', path: 'phone', remoteId: peerId, ws, closed: false, remoteIp: entry.ip || 'phone', onMessage: null, onClose: null,
        send(obj) { if (link.closed) return; try { ws.send(JSON.stringify(obj)); } catch {} },
        close(code = 1000, reason = '') {
          if (link.closed) return;
          link.closed = true;
          if (entry.link === link) { entry.link = null; entry.busy = false; }
          link.onMessage = null; link.onClose = null;
          // 不断开手机的长连接：只通知手机结束本次控制（释放屏幕采集），手机仍保持在线可再次被控
          try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'release', reason: reason || 'closed' })); } catch {}
          broadcast();
        },
        pendingBytes() { return typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0; }
      };
      entry.link = link; entry.busy = true;
      resolve(link);
      broadcast();
    });
  }

  function onLinkClosed(id) {
    const entry = live.get(id);
    if (entry && entry.link) { entry.busy = false; entry.link = null; }
    broadcast();
  }

  return { peers, info, start, stop, action, openLink, onLinkClosed, sanitize, isListening: () => listening, live };
}
