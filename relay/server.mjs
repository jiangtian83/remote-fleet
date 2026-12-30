// Remote Fleet 独立中继（Hub）：只转发密文，不持有会话密钥。
// 纯 Node 标准库 + ws，无原生依赖，可在任意公网 Linux/Windows 主机运行。
// 用法：node relay/server.mjs   （RF_RELAY_PORT=17600 RF_RELAY_CONFIG=... RF_RELAY_NAME=...）
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { loadIdentity, idFromCert } from '../fleet/identity.js';

const PORT = Number(process.env.RF_RELAY_PORT || 17600);
const HOST = process.env.RF_RELAY_HOST || '0.0.0.0';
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
    relay: true, relayPort: PORT, hub: identity.deviceId,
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
      version: 'relay-1', proto: 1, state: 'idle', role: 'relay', relay: true, relayPort: PORT,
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

server.listen(PORT, HOST, () => {
  log(`hubId=${identity.deviceId} 监听 ${HOST}:${PORT} 名称=${NAME}`);
});
