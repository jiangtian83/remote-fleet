import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { mouse } from '@nut-tree-fork/nut-js';
import { MSG, send, safeParse } from '../shared/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'state.json'), 'utf8'));
const code = process.argv[2] || '';
if (code && !/^\d{6}$/.test(code)) {
  console.error('usage: node scripts/smoke.mjs [6-digit-pair-code]');
  process.exit(1);
}

function startSession(id) {
  deviceId = id;
  send(ws, MSG.SUBSCRIBE, { deviceId, quality: 'thumb' });
  send(ws, MSG.CLAIM, { deviceId });
}

const ws = new WebSocket('ws://127.0.0.1:8080/ws');
let deviceId = null;
let claimed = false;
let everClaimed = false;
let frames = 0;
let frameMeta = null;
let inputSent = false;
let errors = [];

const finish = (ok) => {
  console.log(JSON.stringify({
    ok, paired: !!deviceId, claimed: everClaimed, frames,
    frameMeta, inputSent, errors
  }, null, 2));
  try { ws.close(); } catch {}
  process.exit(ok ? 0 : 1);
};

ws.on('open', () => {
  send(ws, MSG.HELLO, { role: 'console', token: state.operatorToken });
});

ws.on('message', async raw => {
  const msg = safeParse(raw);
  if (!msg) return;
  switch (msg.type) {
    case MSG.HELLO_ACK:
      if (!msg.ok) errors.push('console auth failed');
      else if (code) send(ws, MSG.PAIR, { code });
      break;
    case MSG.DEVICE_LIST:
      if (!code && !deviceId) {
        const online = (msg.devices || []).find(d => d.online);
        if (online) startSession(online.id);
      }
      break;
    case MSG.PAIRED:
      deviceId = msg.deviceId;
      console.log('[smoke] paired:', deviceId);
      startSession(deviceId);
      break;
    case MSG.CLAIM_ACK:
      claimed = !!msg.ok && !msg.released;
      if (claimed) everClaimed = true;
      break;
    case MSG.FRAME:
      frames++;
      frameMeta = { width: msg.width, height: msg.height, sourceWidth: msg.sourceWidth, sourceHeight: msg.sourceHeight, bytes: Buffer.from(msg.data, 'base64').length };
      if (claimed && !inputSent && frames >= 2) {
        inputSent = true;
        const pos = await mouse.getPosition();
        send(ws, MSG.INPUT, {
          deviceId,
          event: { action: 'move', x: pos.x, y: pos.y, viewWidth: msg.sourceWidth, viewHeight: msg.sourceHeight }
        });
        send(ws, MSG.RELEASE, { deviceId });
      }
      break;
    case MSG.ERROR:
      errors.push(msg.message);
      break;
  }
});

ws.on('error', err => errors.push(err.message));
setTimeout(() => finish(deviceId && everClaimed && frames >= 2 && inputSent && errors.length === 0), 7000);
