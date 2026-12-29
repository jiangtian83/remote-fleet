import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { MSG, send, safeParse, QUALITY } from '../shared/protocol.js';

const localAddresses = new Set(['127.0.0.1', '::1']);
for (const list of Object.values(os.networkInterfaces())) {
  for (const ni of list || []) if (ni && ni.address) localAddresses.add(ni.address);
}
const normalizeIp = ip => String(ip || '').replace(/^::ffff:/, '');
const isLocalAddress = ip => localAddresses.has(normalizeIp(ip));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const CONSOLE_DIR = path.join(ROOT, 'console');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.log');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const PAIR_TTL_MS = 5 * 60 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });

let persisted = { operatorToken: null, devices: {} };
if (fs.existsSync(STATE_FILE)) {
  try {
    persisted = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (err) {
    console.error('[state] corrupt state file, starting fresh:', err.message);
  }
}

const state = {
  operatorToken: process.env.OPERATOR_TOKEN || persisted.operatorToken || crypto.randomBytes(20).toString('hex'),
  devices: persisted.devices || {},
  pending: new Map()
};

const agents = new Map();      // deviceId -> WebSocket
const consoles = new Set();    // WebSocket
const subscriptions = new Map(); // deviceId -> Set<WebSocket>
const claims = new Map();      // deviceId -> WebSocket

function saveState() {
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({
    operatorToken: state.operatorToken,
    devices: state.devices
  }, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

function audit(action, detail = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), action, ...detail }) + '\n';
  fs.appendFileSync(AUDIT_FILE, line);
}

function deviceView(d, consoleIp = '') {
  const agent = agents.get(d.id);
  const agentIp = normalizeIp(agent?._ip || '');
  const clientIp = normalizeIp(consoleIp);
  return {
    id: d.id, name: d.name, hostname: d.hostname, os: d.os, arch: d.arch,
    screen: d.screen, pairedAt: d.pairedAt, lastSeen: d.lastSeen,
    agentVersion: d.agentVersion || '',
    online: !!agent,
    isSelf: !!agent && (agentIp === clientIp || (isLocalAddress(agentIp) && isLocalAddress(clientIp)))
  };
}

function broadcastDevices() {
  for (const ws of consoles) {
    const list = Object.values(state.devices).map(d => deviceView(d, ws._ip));
    send(ws, MSG.DEVICE_LIST, { devices: list });
  }
}

function nextPairCode() {
  let code;
  do {
    code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  } while ([...state.pending.values()].some(p => p.code === code && p.expiresAt > Date.now()));
  return code;
}

function effectiveSubscription(deviceId) {
  const subs = subscriptions.get(deviceId);
  if (!subs || subs.size === 0) return null;
  let quality = 'thumb';
  for (const ws of subs) {
    if (ws._quality === 'full') quality = 'full';
  }
  const cfg = QUALITY[quality];
  return { quality, width: cfg.width, fps: cfg.fps, jpeg: cfg.jpeg, chroma: cfg.chroma };
}

const pushedSubSig = new Map(); // deviceId -> 最近下发给 Agent 的订阅配置

function pushSubscriptionToAgent(deviceId, force = false) {
  const agent = agents.get(deviceId);
  if (!agent) return;
  const sub = effectiveSubscription(deviceId) || { active: false };
  const sig = JSON.stringify(sub);
  if (!force && pushedSubSig.get(deviceId) === sig) return;
  pushedSubSig.set(deviceId, sig);
  send(agent, MSG.SUBSCRIBE, { deviceId, ...sub });
}

function releaseAllFor(ws) {
  for (const [deviceId, holder] of claims) {
    if (holder === ws) {
      claims.delete(deviceId);
      const agent = agents.get(deviceId);
      if (agent) send(agent, MSG.RELEASE, { deviceId });
      for (const c of consoles) send(c, MSG.CLAIM_ACK, { deviceId, ok: true, released: true });
    }
  }
  for (const [deviceId, subs] of subscriptions) {
    if (subs.delete(ws) && subs.size === 0) {
      subscriptions.delete(deviceId);
      pushSubscriptionToAgent(deviceId);
    }
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const requestHandler = (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, devices: Object.keys(state.devices).length, online: agents.size }));
    return;
  }
  if (url.pathname === '/api/devices') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(Object.values(state.devices).map(d => deviceView(d, req.socket.remoteAddress))));
    return;
  }
  if (req.method === 'DELETE' && url.pathname.startsWith('/api/devices/')) {
    const token = req.headers['x-operator-token'] || '';
    if (token !== state.operatorToken) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }
    const deviceId = decodeURIComponent(url.pathname.slice('/api/devices/'.length));
    const known = state.devices[deviceId];
    if (!known) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
      return;
    }
    if (agents.has(deviceId) && url.searchParams.get('force') !== '1') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '设备在线，请先断开该设备上的 Agent' }));
      return;
    }
    delete state.devices[deviceId];
    state.pending.delete(deviceId);
    saveState();
    broadcastDevices();
    audit('device_delete', { deviceId, name: known.name });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname === '/shared/protocol.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, 'shared', 'protocol.js')));
    return;
  }
  let rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const target = path.resolve(CONSOLE_DIR, '.' + rel);
  if (!target.startsWith(CONSOLE_DIR + path.sep) && target !== CONSOLE_DIR) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(target, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
};

const tlsKey = process.env.TLS_KEY ? fs.readFileSync(process.env.TLS_KEY) : null;
const tlsCert = process.env.TLS_CERT ? fs.readFileSync(process.env.TLS_CERT) : null;
const server = tlsKey && tlsCert
  ? https.createServer({ key: tlsKey, cert: tlsCert }, requestHandler)
  : http.createServer(requestHandler);

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 12 * 1024 * 1024 });

wss.on('connection', (ws, req) => {
  ws._role = null;
  ws._deviceId = null;
  ws._alive = true;
  ws._quality = 'thumb';
  ws._ip = normalizeIp(req.socket.remoteAddress || '');

  ws.on('pong', () => { ws._alive = true; });

  ws.on('message', raw => {
    const msg = safeParse(raw);
    if (!msg) return send(ws, MSG.ERROR, { message: 'invalid message' });

    switch (msg.type) {
      case MSG.HELLO: {
        if (ws._role) return;
        if (msg.role === 'console') {
          if (msg.token !== state.operatorToken) {
            audit('console_reject', { ip: req.socket.remoteAddress });
            send(ws, MSG.ERROR, { message: 'invalid operator token' });
            return ws.close(4001, 'unauthorized');
          }
          ws._role = 'console';
          consoles.add(ws);
          send(ws, MSG.HELLO_ACK, { ok: true, role: 'console', operatorToken: state.operatorToken });
          broadcastDevices();
          audit('console_connect', { ip: req.socket.remoteAddress });
          return;
        }
        if (msg.role === 'agent') {
          const deviceId = String(msg.deviceId || crypto.randomUUID()).slice(0, 64);
          const info = {
            name: String(msg.name || msg.hostname || deviceId).slice(0, 64),
            hostname: String(msg.hostname || '').slice(0, 64),
            os: String(msg.os || process.platform).slice(0, 32),
            arch: String(msg.arch || '').slice(0, 32),
            screen: msg.screen || { width: 0, height: 0 },
            displayIndex: Number(msg.displayIndex || 0),
            agentVersion: String(msg.agentVersion || '').slice(0, 24)
          };
          const known = state.devices[deviceId];
          if (known && msg.token && msg.token === known.token) {
            ws._role = 'agent';
            ws._deviceId = deviceId;
            agents.set(deviceId, ws);
            known.lastSeen = new Date().toISOString();
            Object.assign(known, info);
            saveState();
            send(ws, MSG.HELLO_ACK, { ok: true, role: 'agent', deviceId, token: known.token });
            pushSubscriptionToAgent(deviceId, true);
            broadcastDevices();
            audit('agent_online', { deviceId, ip: req.socket.remoteAddress });
            return;
          }
          let pending = state.pending.get(deviceId);
          if (pending && pending.expiresAt > Date.now()) {
            pending.info = info;
          } else {
            pending = { code: nextPairCode(), expiresAt: Date.now() + PAIR_TTL_MS, info };
            state.pending.set(deviceId, pending);
          }
          ws._role = 'agent-pending';
          ws._deviceId = deviceId;
          ws._pendingInfo = info;
          send(ws, MSG.REGISTER, { deviceId, code: pending.code, expiresAt: pending.expiresAt });
          audit('agent_pair_request', { deviceId });
          return;
        }
        return send(ws, MSG.ERROR, { message: 'invalid role' });
      }

      case MSG.PAIR: {
        if (ws._role !== 'console') return;
        const code = String(msg.code || '').trim();
        const entry = [...state.pending.entries()].find(([, p]) => p.code === code && p.expiresAt > Date.now());
        if (!entry) return send(ws, MSG.ERROR, { message: '配对码无效或已过期' });
        const [deviceId, pending] = entry;
        const token = crypto.randomBytes(24).toString('hex');
        state.devices[deviceId] = {
          id: deviceId,
          ...pending.info,
          token,
          pairedAt: new Date().toISOString(),
          lastSeen: new Date().toISOString()
        };
        state.pending.delete(deviceId);
        saveState();
        let agent = agents.get(deviceId);
        if (!agent) {
          for (const candidate of wss.clients) {
            if (candidate._role === 'agent-pending' && candidate._deviceId === deviceId) {
              agent = candidate;
              agent._role = 'agent';
              agents.set(deviceId, agent);
              break;
            }
          }
        }
        if (agent) {
          send(agent, MSG.PAIRED, { deviceId, token });
          pushSubscriptionToAgent(deviceId);
        }
        send(ws, MSG.PAIRED, { deviceId, token });
        broadcastDevices();
        audit('device_paired', { deviceId });
        return;
      }

      case MSG.SUBSCRIBE: {
        if (ws._role !== 'console') return;
        const deviceId = String(msg.deviceId || '');
        if (!state.devices[deviceId]) return;
        ws._quality = msg.quality === 'full' ? 'full' : 'thumb';
        if (!subscriptions.has(deviceId)) subscriptions.set(deviceId, new Set());
        subscriptions.get(deviceId).add(ws);
        pushSubscriptionToAgent(deviceId);
        return;
      }

      case MSG.UNSUBSCRIBE: {
        if (ws._role !== 'console') return;
        const deviceId = String(msg.deviceId || '');
        const subs = subscriptions.get(deviceId);
        if (subs && subs.delete(ws) && subs.size === 0) {
          subscriptions.delete(deviceId);
          pushSubscriptionToAgent(deviceId);
        }
        return;
      }

      case MSG.CLAIM: {
        if (ws._role !== 'console') return;
        const deviceId = String(msg.deviceId || '');
        if (!state.devices[deviceId]) return;
        const holder = claims.get(deviceId);
        if (holder && holder !== ws) {
          return send(ws, MSG.CLAIM_ACK, { deviceId, ok: false, reason: '已被其他中控端占用' });
        }
        claims.set(deviceId, ws);
        send(ws, MSG.CLAIM_ACK, { deviceId, ok: true });
        const agent = agents.get(deviceId);
        if (agent) send(agent, MSG.CLAIM, { deviceId, operator: 'console' });
        audit('control_claim', { deviceId, ip: req.socket.remoteAddress });
        return;
      }

      case MSG.RELEASE: {
        if (ws._role !== 'console') return;
        const deviceId = String(msg.deviceId || '');
        if (claims.get(deviceId) === ws) {
          claims.delete(deviceId);
          const agent = agents.get(deviceId);
          if (agent) send(agent, MSG.RELEASE, { deviceId });
          for (const c of consoles) send(c, MSG.CLAIM_ACK, { deviceId, ok: true, released: true });
          audit('control_release', { deviceId });
        }
        return;
      }

      case MSG.INPUT: {
        if (ws._role !== 'console') return;
        const deviceId = String(msg.deviceId || '');
        if (claims.get(deviceId) !== ws) return send(ws, MSG.ERROR, { message: '未取得控制权' });
        const agent = agents.get(deviceId);
        if (agent) send(agent, MSG.INPUT, { deviceId, event: msg.event });
        return;
      }

      case MSG.INPUT_ACK: {
        if (ws._role !== 'agent' || !ws._deviceId) return;
        const holder = claims.get(ws._deviceId);
        if (holder && msg.ok === false) {
          send(holder, MSG.INPUT_ACK, { deviceId: ws._deviceId, ok: false, message: msg.message || '输入执行失败' });
        }
        return;
      }

      case MSG.FRAME: {
        if (ws._role !== 'agent' || !ws._deviceId) return;
        const subs = subscriptions.get(ws._deviceId);
        if (!subs || subs.size === 0) return;
        const payload = {
          deviceId: ws._deviceId,
          seq: msg.seq, ts: msg.ts,
          width: msg.width, height: msg.height,
          sourceWidth: msg.sourceWidth, sourceHeight: msg.sourceHeight,
          data: msg.data
        };
        for (const c of subs) {
          // 目标端积压时丢帧：宁可少发几帧，也不要让延迟累积（下一帧会覆盖最新画面）
          if (c.bufferedAmount > 512 * 1024) continue;
          send(c, MSG.FRAME, payload);
        }
        return;
      }

      case MSG.PING:
        send(ws, MSG.PONG, { ts: msg.ts });
        return;
    }
  });

  ws.on('close', () => {
    if (ws._role === 'console') {
      consoles.delete(ws);
      releaseAllFor(ws);
      audit('console_disconnect', {});
    } else if (ws._deviceId) {
      const deviceId = ws._deviceId;
      if (agents.get(deviceId) === ws) {
        agents.delete(deviceId);
        pushedSubSig.delete(deviceId);
        claims.delete(deviceId);
        subscriptions.delete(deviceId);
        if (state.devices[deviceId]) {
          state.devices[deviceId].lastSeen = new Date().toISOString();
          saveState();
        }
        broadcastDevices();
        audit('agent_offline', { deviceId });
      }
      if (ws._role === 'agent-pending') state.pending.delete(deviceId);
    }
  });

  ws.on('error', err => console.error('[ws]', err.message));
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws._alive) { ws.terminate(); continue; }
    ws._alive = false;
    ws.ping();
  }
}, 25000);

saveState();
server.listen(PORT, HOST, () => {
  const proto = tlsKey ? 'wss' : 'ws';
  const httpProto = tlsKey ? 'https' : 'http';
  console.log(`[remote-fleet] console: ${httpProto}://localhost:${PORT}`);
  console.log(`[remote-fleet] websocket: ${proto}://localhost:${PORT}/ws`);
  console.log(`[remote-fleet] operatorToken: ${state.operatorToken}`);
  console.log(`[remote-fleet] devices: ${Object.keys(state.devices).length}`);
});
