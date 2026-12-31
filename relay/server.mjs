// Remote Fleet 独立中继（Hub）：只转发密文，不持有会话密钥。
// 纯 Node 标准库 + ws，无原生依赖，可在任意公网 Linux/Windows 主机运行。
// 用法：node relay/server.mjs   （RF_RELAY_PORT=17600 RF_RELAY_CONFIG=... RF_RELAY_NAME=...）
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { loadIdentity, idFromCert } from '../fleet/identity.js';

const PORT = Number(process.env.RF_RELAY_PORT || 17600);
const HOST = process.env.RF_RELAY_HOST || '0.0.0.0';
// 手机接入网关：浏览器 / Android App 用明文 HTTP/WS 访问某台已接入本中继的电脑，
// 中继把请求经现有中继连接隧道给电脑处理（鉴权仍由电脑端访问码 / 配对码完成）。
// 默认与中继共用 PORT（按首字节分流：TLS ClientHello → mTLS 中继；其余明文 → 手机网关），
// 这样防火墙 / 云安全组只需放行一个端口；也可用 RF_RELAY_MOBILE_PORT 指定单独端口。
const MOBILE_PORT_ENV = Number(process.env.RF_RELAY_MOBILE_PORT || 0);
const MOBILE_PORT = MOBILE_PORT_ENV >= 1 && MOBILE_PORT_ENV <= 65535 ? MOBILE_PORT_ENV : PORT;
const MOBILE_SAME_PORT = MOBILE_PORT === PORT;
const MOBILE_HOST = process.env.RF_RELAY_MOBILE_HOST || HOST;
const TUNNEL_HTTP_TIMEOUT = 60000;
const TUNNEL_HTTP_MAX = 8 * 1024 * 1024;
const TUNNEL_WS_TIMEOUT = 12000;
const PUBLIC_HOST = String(process.env.RF_RELAY_PUBLIC || '').trim();
const NAME = process.env.RF_RELAY_NAME || 'RF Relay';
const CFG = process.env.RF_RELAY_CONFIG || path.join(path.dirname(fileURLToPath(import.meta.url)), 'relay-config.json');

let stored = {};
try { stored = JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch {}
const identity = loadIdentity(stored, (pem, id) => {
  stored.privateKeyPem = pem;
  stored.deviceId = id;
  fs.writeFileSync(CFG, JSON.stringify(stored, null, 2), { mode: 0o600 });
});

function log(...a) { console.log(`[relay ${new Date().toTimeString().slice(0, 8)}]`, ...a); }
function rawSend(ws, obj) { try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); } catch {} }
function mergeAddrs(a, b) {
  const out = [], seen = new Set();
  for (const x of [...(a || []), ...(b || [])]) {
    if (!x || !x.host || !x.port) continue;
    const host = String(x.host), port = Number(x.port), key = `${host}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host, port, src: x.src || 'lan' });
  }
  return out;
}

// 目录只包含中继自身 + 真正接入本中继的客户端；客户端断线后保留 20 秒再移除，避免网络抖动导致各端列表闪烁。
const GRACE_MS = 20000;
const hubClients = new Map(); // nodeId → { ws, nodeId, self, alive, goneAt }
function buildRelaySnapshot() {
  const map = new Map();
  const put = e => {
    if (!e || !e.id) return;
    const prev = map.get(e.id) || {};
    const next = { ...prev, ...e, id: e.id, addrs: mergeAddrs(prev.addrs, e.addrs) };
    if (!e.hub && prev.hub) next.hub = prev.hub;
    map.set(e.id, next);
  };
  put({ id: identity.deviceId, name: NAME, os: process.platform, arch: process.arch,
    screen: { width: 0, height: 0 }, version: 'relay-1', proto: 1, state: 'idle', role: 'relay',
    relay: true, relayPort: PORT, mobilePort: MOBILE_PORT, hub: identity.deviceId,
    addrs: PUBLIC_HOST ? [{ host: PUBLIC_HOST, port: PORT, src: 'manual' }] : [] });
  for (const c of hubClients.values()) {
    if (c.self) put({ ...c.self, hub: identity.deviceId, addrs: (c.self.addrs || []).filter(a => a.src !== 'loopback') });
  }
  return [...map.values()].map(({ _seen, ...e }) => e);
}

function handleRelaySocket(ws, nodeId) {
  const client = { ws, nodeId, self: null, alive: true, goneAt: 0, senders: new Map(), bpSenders: new Set() };
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
    if (!m || typeof m.type !== 'string') return;
    switch (m.type) {
      case 'relay_hello': {
        if (m.deviceId !== nodeId) { try { ws.close(4003, 'identity mismatch'); } catch {} return; }
        client.ws = ws;
        client.self = m.self && m.self.id === nodeId ? m.self : null;
        client.goneAt = 0;
        client.alive = true;
        hubClients.set(nodeId, client);
        rawSend(ws, { type: 'relay_ready', hubId: identity.deviceId, entries: buildRelaySnapshot() });
        log(`接入 ${String(client.self?.name || nodeId.slice(0, 8))} (${nodeId.slice(0, 8)})`);
        break;
      }
      case 'dir_advert': {
        if (m.self && m.self.id === nodeId) client.self = m.self;
        break;
      }
      case 'relay_to': {
        // 发给中继自己：客户端经中继回传的手机网关隧道消息（HTTP 响应 / WS 数据）
        if (String(m.to || '') === identity.deviceId) { handleTunnelFromClient(nodeId, m.payload); break; }
        const target = hubClients.get(String(m.to || ''));
        if (!target || target.goneAt || !target.ws || target.ws.readyState !== WebSocket.OPEN) {
          rawSend(ws, { type: 'relay_err', nonce: m.nonce, error: 'offline' });
          break;
        }
        rawSend(target.ws, { type: 'relay_from', from: nodeId, payload: m.payload });
        if (target.senders) { target.senders.set(nodeId, Date.now()); if (target.senders.size > 16) { const now = Date.now(); for (const [k, t] of target.senders) if (now - t > 4000) target.senders.delete(k); } }
        break;
      }
      case 'ping': rawSend(ws, { type: 'pong' }); break;
    }
  });
  ws.on('close', () => {
    dropTunnelsOf(nodeId, ws, 1011, 'pc-offline');
    if (hubClients.get(nodeId) !== client) return;
    client.goneAt = Date.now();
    client.ws = null;
    client.bpSenders?.clear?.();
    log(`暂离 ${nodeId.slice(0, 8)}（目录保留 ${Math.round(GRACE_MS / 1000)} 秒）`);
  });
  ws.on('error', () => {});
  ws.on('pong', () => { client.alive = true; });
}

const server = https.createServer({
  key: identity.privateKeyPem,
  cert: identity.certPem,
  requestCert: true,
  rejectUnauthorized: false
}, (req, res) => {
  if (req.url === '/api/info') {
    let peerId = null;
    try { peerId = idFromCert(req.socket.getPeerCertificate(true)); } catch {}
    if (!peerId) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      deviceId: identity.deviceId, name: NAME, os: process.platform, arch: process.arch,
      screen: { width: 0, height: 0 }, monitors: 0, port: PORT, consolePort: 0,
      version: 'relay-1', proto: 1, state: 'idle', role: 'relay', relay: true, relayPort: PORT, mobilePort: MOBILE_PORT,
      hub: identity.deviceId,
      addrs: PUBLIC_HOST ? [{ host: PUBLIC_HOST, port: PORT, src: 'manual' }] : []
    }));
  }
  res.writeHead(404); res.end('not found');
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  let nodeId = null;
  try { nodeId = idFromCert(socket.getPeerCertificate(true)); } catch {}
  if (!nodeId || req.url !== '/relay') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => handleRelaySocket(ws, nodeId));
});

// 中继出口背压：只有中继能看见「中继→接收端」的排队；定期把每个节点出口的 bufferedAmount
// 回报给最近给它发过数据的对端，对端据此暂停出帧/降档，避免帧在中继上无限堆积（点击后画面延迟数秒）。
const BP_TICK_MS = 80;
const BP_HIGH = 8 * 1024;
setInterval(() => {
  const now = Date.now();
  for (const [id, c] of hubClients) {
    if (!c.ws || c.ws.readyState !== WebSocket.OPEN) { c.bpSenders?.clear?.(); continue; }
    const buf = c.ws.bufferedAmount || 0;
    if (buf > BP_HIGH) {
      for (const [sid, ts] of c.senders || []) {
        if (now - ts > 4000) { c.senders.delete(sid); continue; }
        const s = hubClients.get(sid);
        if (!s || !s.ws || s.ws.readyState !== WebSocket.OPEN || s.goneAt) continue;
        rawSend(s.ws, { type: 'relay_bp', to: id, buffered: buf });
        c.bpSenders?.add(sid);
      }
    } else if (c.bpSenders && c.bpSenders.size) {
      for (const sid of c.bpSenders) {
        const s = hubClients.get(sid);
        if (s && s.ws && s.ws.readyState === WebSocket.OPEN) rawSend(s.ws, { type: 'relay_bp', to: id, buffered: 0 });
      }
      c.bpSenders.clear();
    }
  }
}, BP_TICK_MS).unref();

setInterval(() => {
  const now = Date.now();
  for (const [id, c] of hubClients) {
    if (c.goneAt && now - c.goneAt > GRACE_MS) { hubClients.delete(id); log(`断开 ${id.slice(0, 8)}`); }
  }
  if (!hubClients.size) return;
  const data = JSON.stringify({ type: 'dir', hubId: identity.deviceId, entries: buildRelaySnapshot() });
  for (const c of hubClients.values()) {
    if (c.ws && c.ws.readyState === WebSocket.OPEN && c.ws.bufferedAmount < 512 * 1024) {
      try { c.ws.send(data); } catch {}
    }
  }
}, 1500).unref();

setInterval(() => {
  for (const c of hubClients.values()) {
    if (!c.ws || c.ws.readyState !== WebSocket.OPEN) continue;
    if (!c.alive) { try { c.ws.terminate(); } catch {} continue; }
    c.alive = false;
    try { c.ws.ping(); } catch {}
  }
}, 20000).unref();

// ---------- 手机接入网关（HTTP/WS → 已接入的电脑） ----------
// 手机浏览器 / Android App 连到本中继的 MOBILE_PORT：
//   /d/<电脑设备ID>/...   直接指定电脑（二维码里的地址），并写入 rf_hub Cookie
//   /...                  用 rf_hub Cookie 找电脑（页面随后请求的 /api/*、/console）
// 请求体与 WS 帧经中继连接以 {t:'mtun'} 消息隧道给电脑，鉴权（访问码 / 配对码 / Cookie）仍由电脑端完成。
const tunnels = new Map(); // id → { kind:'http'|'ws', device, ... }
let tunnelSeq = 0;

// WebSocket 关闭码：1005/1006 等保留码不能主动发送，统一降级为 1000
function safeCloseCode(code) {
  const n = Number(code) || 1000;
  return (n === 1000 || (n >= 1001 && n <= 1003) || (n >= 1007 && n <= 1011) || (n >= 3000 && n <= 4999)) ? n : 1000;
}
function relayTunnelSend(device, payload) {
  const c = hubClients.get(device);
  if (!c || c.goneAt || !c.ws || c.ws.readyState !== WebSocket.OPEN) return false;
  rawSend(c.ws, { type: 'relay_from', from: identity.deviceId, payload });
  return true;
}
function dropTunnelsOf(device, clientWs, code = 1011, reason = 'pc-offline') {
  for (const [id, t] of [...tunnels]) {
    if (t.device !== device) continue;
    if (clientWs && t.clientWs && t.clientWs !== clientWs) continue; // 旧连接关闭时不要误伤新连接上的隧道
    tunnels.delete(id);
    clearTimeout(t.timer);
    if (t.kind === 'ws') { try { t.ws.close(code, reason); } catch {} }
    else if (t.res && !t.res.writableEnded) { try { gwText(t.res, 503, '那台电脑已断开中继，请确认电脑端 Remote Fleet 正在运行后重试'); } catch {} }
  }
}
function parseCookieHeader(raw) {
  const out = {};
  for (const part of String(raw || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const DEV_ID_RE = /^[a-f0-9]{32}$/;
function gwTarget(url, req) {
  const m = /^\/d\/([a-f0-9]{32})(\/.*)?$/.exec(url.pathname);
  if (m) return { device: m[1], inner: (m[2] || '/') + (url.search || ''), viaPrefix: true };
  const ck = parseCookieHeader(req.headers.cookie);
  if (DEV_ID_RE.test(ck.rf_hub || '')) return { device: ck.rf_hub, inner: url.pathname + (url.search || ''), viaPrefix: false };
  return null;
}
const HOP_REQ = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'accept-encoding', 'expect', 'content-length']);
const HOP_RES = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'content-encoding', 'content-length']);
function filterReqHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (v === undefined) continue;
    if (HOP_REQ.has(k.toLowerCase())) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}
function filterResHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (v === undefined) continue;
    if (HOP_RES.has(k.toLowerCase())) continue;
    out[k.toLowerCase()] = v;
  }
  return out;
}
function addSetCookie(headers, cookie) {
  const cur = headers['set-cookie'];
  if (!cur) headers['set-cookie'] = [cookie];
  else if (Array.isArray(cur)) cur.push(cookie);
  else headers['set-cookie'] = [String(cur), cookie];
}
function gwText(res, status, msg) {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Remote Fleet 中继</title><body style="font:15px/1.7 -apple-system,'PingFang SC','Microsoft YaHei',sans-serif;padding:28px;color:#1e293b"><b>Remote Fleet 手机接入（中继）</b><p>${String(msg).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</p></body>`;
  try { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(html); } catch {}
}

function handleGatewayHttp(req, res) {
  let url; try { url = new URL(req.url, 'http://relay.local'); } catch { return gwText(res, 400, '请求无效'); }
  if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('rf-relay-mobile\n'); }
  const tgt = gwTarget(url, req);
  if (!tgt) return gwText(res, 404, '请扫描电脑端「设置 → 手机接入」面板里的二维码（地址里要带电脑设备编号）。');
  const c = hubClients.get(tgt.device);
  if (!c || c.goneAt || !c.ws || c.ws.readyState !== WebSocket.OPEN) return gwText(res, 503, '那台电脑当前离线（或没有接入本中继）。请确认电脑端 Remote Fleet 正在运行，并已接入同一个中继。');
  const chunks = [];
  let size = 0, aborted = false;
  req.on('data', chunk => { size += chunk.length; if (size > TUNNEL_HTTP_MAX) { aborted = true; try { req.destroy(); } catch {} return; } chunks.push(chunk); });
  req.on('error', () => {});
  req.on('end', () => {
    if (aborted) return gwText(res, 413, '请求内容过大（经中继上传上限 8MB）');
    const id = 'h' + (++tunnelSeq).toString(36) + crypto.randomBytes(3).toString('hex');
    const body = Buffer.concat(chunks);
    const headers = filterReqHeaders(req.headers);
    if (body.length) headers['content-length'] = String(body.length);
    const t = { kind: 'http', device: tgt.device, clientWs: c.ws, res, viaPrefix: tgt.viaPrefix, timer: null, at: Date.now() };
    t.timer = setTimeout(() => {
      if (tunnels.get(id) !== t) return;
      tunnels.delete(id);
      if (!res.writableEnded) gwText(res, 504, '电脑端响应超时，请确认电脑端程序正常后重试。');
    }, TUNNEL_HTTP_TIMEOUT);
    tunnels.set(id, t);
    const ok = relayTunnelSend(tgt.device, { t: 'mtun', k: 'req', id, method: req.method, path: tgt.inner, headers, body: body.toString('base64') });
    if (!ok) { clearTimeout(t.timer); tunnels.delete(id); gwText(res, 503, '那台电脑刚刚离线，请稍后重试。'); }
  });
}
function handleTunnelFromClient(nodeId, p) {
  if (!p || typeof p !== 'object' || p.t !== 'mtun') return;
  const id = String(p.id || '');
  const t = tunnels.get(id);
  if (!t || t.device !== nodeId) return;
  if (t.clientWs && t.clientWs !== hubClients.get(nodeId)?.ws) return;
  if (t.kind === 'http') {
    if (p.k !== 'res') return;
    clearTimeout(t.timer);
    tunnels.delete(id);
    const buf = Buffer.from(String(p.body || ''), 'base64');
    const headers = filterResHeaders(p.headers || {});
    headers['content-length'] = String(buf.length);
    if (t.viaPrefix) addSetCookie(headers, `rf_hub=${nodeId}; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`);
    try { t.res.writeHead(Number(p.status) || 200, headers); t.res.end(buf); } catch {}
    return;
  }
  if (t.kind === 'ws') {
    if (p.k === 'wsopen') {
      clearTimeout(t.timer);
      if (p.ok) {
        t.open = true;
        for (const m of t.queue.splice(0)) relayTunnelSend(nodeId, m);
      } else {
        tunnels.delete(id);
        try { t.ws.close(1008, String(p.error || 'denied').slice(0, 60)); } catch {}
      }
      return;
    }
    if (p.k === 'wsmsg') {
      if (t.ws.readyState !== WebSocket.OPEN) return;
      try { t.ws.send(p.bin ? Buffer.from(String(p.data || ''), 'base64') : String(p.data ?? '')); } catch {}
      return;
    }
    if (p.k === 'wsclose') {
      tunnels.delete(id);
      try { t.ws.close(safeCloseCode(p.code), String(p.reason || '').slice(0, 60)); } catch {}
    }
  }
}

const mobileServer = http.createServer(handleGatewayHttp);
const gwWss = new WebSocketServer({ noServer: true, maxPayload: 40 * 1024 * 1024, perMessageDeflate: false });
mobileServer.on('upgrade', (req, socket, head) => {
  try {
    const url = new URL(req.url, 'http://relay.local');
    const tgt = gwTarget(url, req);
    if (!tgt) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const c = hubClients.get(tgt.device);
    if (!c || c.goneAt || !c.ws || c.ws.readyState !== WebSocket.OPEN) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    gwWss.handleUpgrade(req, socket, head, ws => {
      const device = tgt.device;
      const id = 'w' + (++tunnelSeq).toString(36) + crypto.randomBytes(3).toString('hex');
      const t = { kind: 'ws', device, clientWs: c.ws, ws, open: false, queue: [], timer: null };
      t.timer = setTimeout(() => {
        if (tunnels.get(id) !== t) return;
        tunnels.delete(id);
        try { ws.close(1013, 'pc-timeout'); } catch {}
      }, TUNNEL_WS_TIMEOUT);
      tunnels.set(id, t);
      ws.on('message', (data, isBinary) => {
        const m = { t: 'mtun', k: 'wsmsg', id, bin: isBinary ? 1 : 0, data: isBinary ? Buffer.from(data).toString('base64') : data.toString() };
        if (!t.open) { if (t.queue.length < 64) t.queue.push(m); return; }
        relayTunnelSend(device, m);
      });
      ws.on('close', (code, reason) => {
        clearTimeout(t.timer);
        if (tunnels.get(id) === t) tunnels.delete(id);
        if (t.open) relayTunnelSend(device, { t: 'mtun', k: 'wsclose', id, code: safeCloseCode(code), reason: String(reason || '').slice(0, 120) });
      });
      ws.on('error', () => {});
      relayTunnelSend(device, { t: 'mtun', k: 'wsopen', id, path: tgt.inner, headers: filterReqHeaders(req.headers) });
    });
  } catch { try { socket.destroy(); } catch {} }
});
mobileServer.on('error', err => { log(`手机网关端口 ${MOBILE_PORT} 启动失败：${err.message}（不影响中继转发）`); });

if (MOBILE_SAME_PORT) {
  // 同端口复用：TLS 连接（电脑 mTLS 中继）首字节为 0x16(Handshake)，其余明文 HTTP/WS 交给手机网关。
  const front = net.createServer(socket => {
    socket.on('error', () => {});
    socket.once('readable', () => {
      let buf = null;
      try { buf = socket.read(1); } catch {}
      if (!buf) { try { socket.destroy(); } catch {} return; }
      socket.unshift(buf);
      try {
        (buf[0] === 0x16 ? server : mobileServer).emit('connection', socket);
      } catch { try { socket.destroy(); } catch {} return; }
      socket.resume();
    });
  });
  front.on('error', err => { log(`中继端口 ${PORT} 启动失败：${err.message}`); process.exitCode = 1; });
  front.listen(PORT, HOST, () => {
    log(`hubId=${identity.deviceId} 监听 ${HOST}:${PORT} 名称=${NAME}（mTLS 中继 + 明文手机网关共用同一端口）`);
    log(`手机接入网关 ${HOST}:${PORT}（与中继共用端口；明文 HTTP，供手机浏览器 / Android App 经中继访问）`);
  });
} else {
  server.listen(PORT, HOST, () => {
    log(`hubId=${identity.deviceId} 监听 ${HOST}:${PORT} 名称=${NAME}`);
    mobileServer.listen(MOBILE_PORT, MOBILE_HOST, () => log(`手机接入网关 ${MOBILE_HOST}:${MOBILE_PORT}（明文 HTTP，供手机浏览器 / Android App 经中继访问）`));
  });
}
