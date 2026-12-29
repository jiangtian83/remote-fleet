export const MSG = Object.freeze({
  HELLO: 'hello',
  HELLO_ACK: 'hello_ack',
  REGISTER: 'register',
  PAIR: 'pair',
  PAIRED: 'paired',
  DEVICE_LIST: 'device_list',
  DEVICE_UPDATE: 'device_update',
  SUBSCRIBE: 'subscribe',
  UNSUBSCRIBE: 'unsubscribe',
  FRAME: 'frame',
  CLAIM: 'claim',
  CLAIM_ACK: 'claim_ack',
  RELEASE: 'release',
  INPUT: 'input',
  INPUT_ACK: 'input_ack',
  PING: 'ping',
  PONG: 'pong',
  ERROR: 'error'
});

export const QUALITY = Object.freeze({
  // width: 0 表示保持源分辨率（不缩放）
  thumb: { width: 480, fps: 4, jpeg: 55, chroma: '4:2:0' },
  full: { width: 0, fps: 12, jpeg: 85, chroma: '4:4:4' }
});

export function send(ws, type, payload = {}) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type, ...payload }));
  }
}

export function safeParse(raw, maxBytes = 8 * 1024 * 1024) {
  let text = raw;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw)) text = raw.toString('utf8');
  else if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString('utf8');
  else if (ArrayBuffer.isView(raw)) text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  if (typeof text !== 'string' || text.length > maxBytes) return null;
  try {
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' && typeof obj.type === 'string' ? obj : null;
  } catch {
    return null;
  }
}
