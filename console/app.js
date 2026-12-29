import { MSG, send, safeParse } from '/shared/protocol.js';

const $ = id => document.getElementById(id);
const els = {
  connDot: $('connDot'), connText: $('connText'), token: $('operatorToken'),
  pairCode: $('pairCode'), pairBtn: $('pairBtn'), connectBtn: $('connectBtn'),
  deviceList: $('deviceList'), deviceCount: $('deviceCount'), grid: $('grid'),
  overview: $('overview'), session: $('session'), stage: $('stage'), screen: $('screen'),
  ime: $('ime'), hint: $('hint'), sessionTitle: $('sessionTitle'), sessionMeta: $('sessionMeta'),
  backBtn: $('backBtn'), qualityBtn: $('qualityBtn'), releaseBtn: $('releaseBtn'),
  maxBtn: $('maxBtn'), fsExit: $('fsExit'),
  toast: $('toast')
};

let ws = null;
let devices = [];
let activeId = null;
let claimed = false;
let composing = false;
let quality = 'thumb';
let lastMove = 0;
let lastInputErrAt = 0;
let reconnectTimer = null;
const frameSize = new Map(); // deviceId -> {width, height}
const cardImgs = new Map();  // deviceId -> img element
const pressedKeys = new Set();

function toast(text, err = false) {
  els.toast.textContent = text;
  els.toast.classList.remove('hidden', 'err');
  if (err) els.toast.classList.add('err');
  setTimeout(() => els.toast.classList.add('hidden'), 3200);
}

function setConn(ok, text) {
  els.connDot.className = 'dot ' + (ok ? 'on' : 'off');
  els.connText.textContent = text;
}

function connect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const token = els.token.value.trim();
  if (!token) return toast('请先填写 Operator Token（服务端启动时打印）', true);
  localStorage.setItem('rf_operator_token', token);
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    setConn(true, '已连接');
    send(ws, MSG.HELLO, { role: 'console', token });
  };
  ws.onmessage = ev => handle(safeParse(ev.data));
  ws.onclose = () => {
    setConn(false, '已断开');
    claimed = false;
    reconnectTimer = setTimeout(connect, 2500);
  };
  ws.onerror = () => setConn(false, '连接失败');
}

function handle(msg) {
  if (!msg) return;
  switch (msg.type) {
    case MSG.HELLO_ACK:
      if (msg.ok) {
        els.token.value = msg.operatorToken;
        toast('中控台已授权');
      }
      break;
    case MSG.DEVICE_LIST:
      devices = msg.devices || [];
      renderDevices();
      break;
    case MSG.PAIRED:
      toast('设备配对成功');
      els.pairCode.value = '';
      break;
    case MSG.CLAIM_ACK:
      if (msg.deviceId === activeId) {
        claimed = !!msg.ok;
        if (msg.ok && !msg.released) {
          els.session.classList.remove('hidden');
          els.overview.classList.add('hidden');
          els.hint.classList.add('hidden');
          focusIme();
          requestAnimationFrame(fitStage);
          subscribe(activeId, quality);
          toast('已取得控制权');
        } else if (!msg.ok) {
          toast(msg.reason || '无法取得控制权', true);
          exitSession();
        } else if (msg.released) {
          toast('控制已释放');
        }
      }
      break;
    case MSG.INPUT_ACK:
      if (msg.ok === false && Date.now() - lastInputErrAt > 3000) {
        lastInputErrAt = Date.now();
        toast(`被控端输入失败：${msg.message || '未知错误'}`, true);
      }
      break;
    case MSG.FRAME:
      queueFrame(msg);
      break;
    case MSG.ERROR:
      toast(msg.message || '服务端错误', true);
      break;
  }
}

function renderDevices() {
  els.deviceCount.textContent = devices.length;
  els.deviceList.innerHTML = '';
  for (const d of devices) {
    const item = document.createElement('div');
    item.className = 'device-item' + (d.id === activeId ? ' active' : '');
    const dot = document.createElement('span');
    dot.className = 'dot ' + (d.online ? 'on' : 'off');
    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = d.name;
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = `${d.os} · ${d.screen?.width || '?'}×${d.screen?.height || '?'}${d.agentVersion ? ' · ' + d.agentVersion : ''}`;
    info.append(name, sub);
    item.append(dot, info);
    if (d.isSelf) {
      const tag = document.createElement('span');
      tag.className = 'tag tag-self';
      tag.textContent = '本机';
      item.append(tag);
    } else if (d.online) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = '在线';
      item.append(tag);
    } else {
      const del = document.createElement('button');
      del.className = 'del';
      del.textContent = '删除';
      del.title = '删除这个已失效的设备';
      del.onclick = ev => { ev.stopPropagation(); removeDevice(d); };
      item.append(del);
    }
    item.onclick = () => { if (d.online) enterSession(d.id); else toast('设备离线，无法接管', true); };
    els.deviceList.append(item);
  }

  els.grid.innerHTML = '';
  cardImgs.clear();
  for (const d of devices) {
    const card = document.createElement('div');
    card.className = 'card' + (d.isSelf ? ' self' : '');
    const preview = document.createElement('div');
    preview.className = 'preview';
    if (d.isSelf) {
      preview.textContent = '中控机本机 · 无需接管';
    } else if (!d.online) {
      preview.textContent = '设备离线';
    } else {
      const img = document.createElement('img');
      img.alt = d.name;
      preview.append(img);
      cardImgs.set(d.id, img);
      subscribe(d.id, d.id === activeId ? quality : 'thumb');
    }
    const body = document.createElement('div');
    body.className = 'card-body';
    body.innerHTML = `<div><div class="name"></div><div class="sub"></div></div><span class="cta"></span>`;
    body.querySelector('.name').textContent = d.name;
    body.querySelector('.sub').textContent = `${d.hostname || d.os} · ${d.screen?.width || '?'}×${d.screen?.height || '?'}${d.agentVersion ? ' · ' + d.agentVersion : ''}`;
    body.querySelector('.cta').textContent = d.isSelf ? '本机' : (d.online ? '接管 →' : '已离线');
    if (!d.online && !d.isSelf) {
      const del = document.createElement('button');
      del.className = 'del';
      del.textContent = '删除';
      del.title = '删除这个已失效的设备';
      del.onclick = ev => { ev.stopPropagation(); removeDevice(d); };
      body.append(del);
    }
    card.append(preview, body);
    card.onclick = () => { if (d.online) enterSession(d.id); };
    els.grid.append(card);
  }
}

function subscribe(deviceId, q) {
  if (ws?.readyState === 1) send(ws, MSG.SUBSCRIBE, { deviceId, quality: q });
}

// 帧合并：同一渲染周期内只上屏最新一帧，避免浏览器解码/排队把延迟越拖越长
let pendingFrame = null;
let rafId = 0;
function queueFrame(msg) {
  pendingFrame = msg;
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    const m = pendingFrame;
    pendingFrame = null;
    if (m) renderFrame(m);
  });
}

// 让画面按原始比例自适应舞台：普通模式留边、不拉伸放大；最大化/全屏模式铺满可用区域
function fitStage() {
  if (!activeId) return;
  const cv = els.screen;
  const size = frameSize.get(activeId) || { width: 16, height: 9 };
  if (!size.width || !size.height) return;
  const stage = els.stage;
  const cs = getComputedStyle(stage);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const availW = Math.max(0, stage.clientWidth - padX);
  const availH = Math.max(0, stage.clientHeight - padY);
  if (!availW || !availH) return;
  const ratio = size.width / size.height;
  const zoomed = els.session.classList.contains('maximized');
  const fraction = zoomed ? 1 : 0.8;
  let w = Math.min(availW * fraction, availH * fraction * ratio);
  let h = w / ratio;
  cv.style.width = Math.round(w) + 'px';
  cv.style.height = Math.round(h) + 'px';
}

function renderFrame(msg) {
  const prev = frameSize.get(msg.deviceId);
  frameSize.set(msg.deviceId, { width: msg.width, height: msg.height });
  if (msg.deviceId === activeId && claimed) {
    if (!prev || prev.width !== msg.width || prev.height !== msg.height) requestAnimationFrame(fitStage);
    queueSessionFrame(msg);
    return;
  }
  const img = cardImgs.get(msg.deviceId);
  if (img) img.src = 'data:image/jpeg;base64,' + msg.data;
}

// 会话画面：先完整解码再一次性 drawImage 到 canvas，避免逐帧换 img.src 造成的闪烁；
// 解码期间到达的新帧只保留最新一张，保证低延迟不排队。
let sessionFrame = null;
let sessionDrawing = false;
function queueSessionFrame(msg) {
  sessionFrame = msg;
  if (!sessionDrawing) pumpSessionFrame();
}
async function pumpSessionFrame() {
  sessionDrawing = true;
  while (sessionFrame) {
    const m = sessionFrame;
    sessionFrame = null;
    try {
      const img = new Image();
      img.src = 'data:image/jpeg;base64,' + m.data;
      await img.decode();
      if (m.deviceId !== activeId || !claimed) continue;
      const cv = els.screen;
      if (cv.width !== m.width || cv.height !== m.height) {
        cv.width = m.width;
        cv.height = m.height;
      }
      const ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      els.hint.classList.add('hidden');
    } catch {}
  }
  sessionDrawing = false;
}

function clearScreen() {
  sessionFrame = null;
  const cv = els.screen;
  cv.style.width = '';
  cv.style.height = '';
  if (cv.width && cv.height) {
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
  }
}

function focusIme() {
  if (!activeId) return;
  try { els.ime.focus({ preventScroll: true }); } catch { els.ime.focus(); }
}

async function removeDevice(d) {
  if (!d || d.online) return;
  if (!confirm(`删除设备「${d.name}」？\n删除后需在该机器上重新运行 Agent 并配对才能再次接入。`)) return;
  const token = els.token.value.trim();
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(d.id)}`, {
      method: 'DELETE',
      headers: { 'x-operator-token': token }
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) return toast(`删除失败：${body.error || res.status}`, true);
    toast(`已删除设备 ${d.name}`);
    await syncDevices(true);
  } catch (err) {
    toast(`删除失败：${err.message}`, true);
  }
}

function enterSession(deviceId) {
  if (!ws || ws.readyState !== 1) return toast('未连接中控服务', true);
  const target = devices.find(x => x.id === deviceId);
  if (!target) return;
  if (target.isSelf) return toast('这是中控机本机，远程接管自己会造成画面无限递归，已禁用', true);
  activeId = deviceId;
  const d = target;
  els.sessionTitle.textContent = d.name;
  els.sessionMeta.textContent = `${d.os} · ${d.hostname || ''} · ${d.screen?.width || '?'}×${d.screen?.height || '?'}`;
  quality = 'full';
  updateQualityLabel();
  setMaximized(false);
  clearScreen();
  els.hint.classList.remove('hidden');
  els.hint.textContent = '正在请求控制权…';
  send(ws, MSG.CLAIM, { deviceId });
}

function exitSession() {
  releasePressedKeys();
  composing = false;
  els.ime.value = '';
  els.ime.blur();
  setMaximized(false);
  const prev = activeId;
  activeId = null;
  claimed = false;
  els.session.classList.add('hidden');
  els.overview.classList.remove('hidden');
  clearScreen();
  renderDevices();
  if (prev && ws?.readyState === 1) send(ws, MSG.RELEASE, { deviceId: prev });
}

function sendInput(event) {
  if (!claimed || !activeId || ws?.readyState !== 1) return;
  const size = frameSize.get(activeId);
  send(ws, MSG.INPUT, {
    deviceId: activeId,
    event: { ...event, viewWidth: size?.width || 0, viewHeight: size?.height || 0 }
  });
}

function toViewCoords(clientX, clientY) {
  const rect = els.screen.getBoundingClientRect();
  const size = frameSize.get(activeId);
  if (!size || !size.width || !size.height || !rect.width || !rect.height) return null;
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
  return {
    x: Math.round((clientX - rect.left) / rect.width * size.width),
    y: Math.round((clientY - rect.top) / rect.height * size.height)
  };
}

// 让隐藏输入框跟随鼠标，中文输入法候选条会就近弹出
function moveIme(ev) {
  const rect = els.stage.getBoundingClientRect();
  els.ime.style.left = Math.round(ev.clientX - rect.left) + 'px';
  els.ime.style.top = Math.round(ev.clientY - rect.top) + 'px';
}

els.stage.addEventListener('mousemove', ev => {
  moveIme(ev);
  const now = Date.now();
  if (now - lastMove < 30) return;
  lastMove = now;
  const p = toViewCoords(ev.clientX, ev.clientY);
  if (p) sendInput({ action: 'move', ...p });
});
els.stage.addEventListener('mousedown', ev => {
  ev.preventDefault();
  focusIme();
  const p = toViewCoords(ev.clientX, ev.clientY);
  if (p) { sendInput({ action: 'move', ...p }); sendInput({ action: 'down', button: ['left', 'middle', 'right'][ev.button] }); }
});
els.stage.addEventListener('mouseup', ev => {
  ev.preventDefault();
  sendInput({ action: 'up', button: ['left', 'middle', 'right'][ev.button] });
});
els.stage.addEventListener('contextmenu', ev => ev.preventDefault());
els.stage.addEventListener('wheel', ev => {
  ev.preventDefault();
  sendInput({ action: 'wheel', deltaY: ev.deltaY, deltaX: ev.deltaX });
}, { passive: false });

// 键盘与中文输入法：隐藏 textarea 接收输入，组合完成后整段发送文本
els.ime.addEventListener('compositionstart', () => { composing = true; });
els.ime.addEventListener('compositionend', () => {
  composing = false;
  flushImeText();
});
els.ime.addEventListener('input', () => {
  if (composing) return;
  flushImeText();
});
function flushImeText() {
  const text = els.ime.value;
  if (!text) return;
  els.ime.value = '';
  sendInput({ action: 'type', text });
}
els.ime.addEventListener('keydown', ev => {
  if (!claimed) return;
  if (ev.isComposing || ev.keyCode === 229) return; // 输入法组合中，交给本机 IME 处理
  const printable = ev.key.length === 1;
  const mod = ev.ctrlKey || ev.metaKey || ev.altKey;
  if (printable && !mod) return; // 可打印字符由 input 事件按文本发送，支持中文与各类符号
  ev.preventDefault();
  if (ev.repeat) return;
  pressedKeys.add(ev.code);
  sendInput({ action: 'keyDown', code: ev.code, key: ev.key, text: '' });
});
els.ime.addEventListener('keyup', ev => {
  if (!claimed) return;
  if (ev.isComposing) return;
  ev.preventDefault();
  pressedKeys.delete(ev.code);
  sendInput({ action: 'keyUp', code: ev.code, key: ev.key });
});

function releasePressedKeys() {
  if (pressedKeys.size === 0) return;
  for (const code of pressedKeys) sendInput({ action: 'keyUp', code });
  pressedKeys.clear();
}
els.ime.addEventListener('blur', releasePressedKeys);
window.addEventListener('blur', releasePressedKeys);

els.connectBtn.onclick = connect;
els.pairBtn.onclick = () => {
  const code = els.pairCode.value.trim();
  if (!/^\d{6}$/.test(code)) return toast('请输入 6 位数字配对码', true);
  if (ws?.readyState === 1) send(ws, MSG.PAIR, { code });
  else toast('请先连接中控服务', true);
};
els.backBtn.onclick = exitSession;
els.releaseBtn.onclick = exitSession;
els.qualityBtn.onclick = () => {
  quality = quality === 'full' ? 'thumb' : 'full';
  updateQualityLabel();
  if (activeId) subscribe(activeId, quality);
};
els.maxBtn.onclick = toggleMaximized;

function updateQualityLabel() {
  els.qualityBtn.textContent = quality === 'full' ? '画质：高清' : '画质：流畅';
}

// 最大化 = 浏览器真全屏（Esc 或退出全屏按钮还原）；不支持 Fullscreen API 时退化为铺满窗口
let cssMax = false;
function applyMaxState(on) {
  els.session.classList.toggle('maximized', on);
  els.maxBtn.textContent = on ? '还原' : '最大化';
  els.fsExit.classList.toggle('hidden', !on);
  requestAnimationFrame(fitStage);
  if (on) focusIme();
}
function setMaximized(on) {
  if (!on) {
    cssMax = false;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    applyMaxState(false);
  } else {
    applyMaxState(true);
  }
}
async function toggleMaximized() {
  if (!activeId) return;
  if (document.fullscreenElement) {
    try { await document.exitFullscreen(); } catch {}
    return;
  }
  if (cssMax) { cssMax = false; applyMaxState(false); return; }
  try {
    if (els.session.requestFullscreen) {
      await els.session.requestFullscreen({ navigationUI: 'hide' });
      return;
    }
  } catch {}
  cssMax = true;
  applyMaxState(true);
}
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement === els.session) {
    cssMax = true;
    applyMaxState(true);
  } else {
    cssMax = false;
    applyMaxState(false);
  }
});
els.fsExit.onclick = ev => { ev.stopPropagation(); setMaximized(false); };
window.addEventListener('resize', () => requestAnimationFrame(fitStage));
window.addEventListener('keydown', ev => {
  if (ev.key === 'F11' && activeId) {
    ev.preventDefault();
    toggleMaximized();
    return;
  }
  if (ev.key === 'Escape' && cssMax && !document.fullscreenElement) {
    setMaximized(false);
  }
});

async function syncDevices(force = false) {
  try {
    const res = await fetch('/api/devices');
    if (!res.ok) return;
    const list = await res.json();
    const sig = x => JSON.stringify(x.map(d => [d.id, d.online, d.isSelf, d.name, d.screen?.width, d.screen?.height, d.agentVersion]));
    if (force || sig(list) !== sig(devices)) {
      devices = list;
      renderDevices();
    }
  } catch {}
}
setInterval(() => syncDevices(), 3000);

const saved = new URLSearchParams(location.search).get('token') || localStorage.getItem('rf_operator_token');
if (saved) { els.token.value = saved; connect(); }
