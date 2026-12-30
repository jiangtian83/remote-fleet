import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { loadNative, respawnAndWait } from '../fleet/native.js';
import { MSG, send, safeParse, QUALITY } from '../shared/protocol.js';
import { createMacPointer } from './pointer-mac.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENT_VERSION = 'v7-ime';

// 原生依赖动态加载 + 自愈（与 fleet/index.js 同一套逻辑，避免静态 import 失败直接崩进程）
const native = await loadNative({ log: m => console.log('[agent]', m) });
if (native.needRespawn) {
  console.log('[agent] 原生依赖已补装完成，正在重启进程以加载新模块…');
  await respawnAndWait();
}
if (!native.ok) {
  console.error(`[agent] ⚠ ${native.message}`);
  for (const h of native.hints) console.error(`[agent]   · ${h}`);
}
const Monitor = native.Monitor;
const sharp = native.sharp;
const mouse = native.mouse;
const keyboard = native.keyboard;
const Button = native.Button;
const Key = native.Key;
const Point = native.Point;
function nativeError(kind) {
  const why = native.problems.length ? `：${native.problems.map(p => `${p.module} ${p.why}`).join('；')}` : '';
  return new Error(`${kind}不可用（原生依赖缺失${why}）`);
}
const CONFIG_FILE = process.env.AGENT_CONFIG || path.join(__dirname, 'config.json');
const DEFAULT_URLS = ['ws://127.0.0.1:8080/ws'];

function loadConfig() {
  let cfg = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
    catch (err) { console.error('[agent] bad config, regenerating:', err.message); }
  }
  cfg.deviceId = cfg.deviceId || crypto.randomUUID();
  cfg.name = process.env.DEVICE_NAME || cfg.name || os.hostname();
  cfg.displayIndex = Number(process.env.DISPLAY_INDEX ?? cfg.displayIndex ?? 0);
  cfg.urls = [
    process.env.SERVER_URL,
    ...(process.env.FALLBACK_URL ? [process.env.FALLBACK_URL] : []),
    ...(Array.isArray(cfg.urls) ? cfg.urls : [])
  ].filter(Boolean);
  if (cfg.urls.length === 0) cfg.urls = DEFAULT_URLS;
  cfg.token = process.env.DEVICE_TOKEN || cfg.token || '';
  saveConfig(cfg);
  return cfg;
}

function saveConfig(cfg) {
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}

const cfg = loadConfig();
let ws = null;
let renderConfig = { active: false, width: 480, fps: 4, jpeg: 50 };
let captureTimer = null;
let captureGen = 0;
let seq = 0;
let reconnectAttempt = 0;
let urlCursor = 0;
let sourceSize = { width: 0, height: 0 };

// macOS 上 nut-js 的 setPosition 走 CGEventPost(mouseMoved)，较新系统会静默失效，
// 因此优先使用 CGWarp 原生助手；不可用时自动回退到 nut-js。
const pointerReady = createMacPointer({ log: m => console.log('[agent] pointer:', m) })
  .then(p => p)
  .catch(err => { console.error('[agent] pointer init:', err.message); return null; });
pointerReady.then(p => {
  if (p) console.log('[agent] 鼠标移动后端: CGWarp 原生助手');
  else if (process.platform === 'darwin') console.log('[agent] 鼠标移动后端: nut-js（若鼠标无法移动，请执行 xcode-select --install 后重启 Agent）');
  else console.log('[agent] 鼠标移动后端: nut-js');
});

// 降低点击/按键的固定延迟，其余输入保持默认
if (mouse) try { mouse.config.autoDelayMs = 0; } catch {}

let inputChain = Promise.resolve();
function enqueueInput(event) {
  inputChain = inputChain.then(async () => {
    try {
      await applyInput(event);
    } catch (err) {
      console.error('[agent] input:', err.message);
      send(ws, MSG.INPUT_ACK, { ok: false, message: err.message });
    }
  });
  return inputChain;
}

async function getMonitor() {
  if (!Monitor) throw nativeError('屏幕采集');
  const monitors = await Monitor.all();
  if (!monitors.length) throw new Error('no display detected');
  return monitors[Math.min(cfg.displayIndex, monitors.length - 1)];
}

async function refreshSourceSize() {
  try {
    const m = await getMonitor();
    sourceSize = { width: Number(m.width()), height: Number(m.height()) };
  } catch (err) {
    console.error('[agent] monitor:', err.message);
  }
}

async function captureFrame(gen) {
  if (gen !== captureGen) return;
  const current = renderConfig;
  if (!current.active || !ws || ws.readyState !== WebSocket.OPEN) return;
  const started = Date.now();
  try {
    // 上一帧还没发完就跳过本次采集：宁可降帧率也不让延迟堆积
    if (ws.bufferedAmount > 256 * 1024) {
      captureTimer = setTimeout(() => captureFrame(gen), Math.max(10, Math.round(500 / current.fps)));
      return;
    }
    const monitor = await getMonitor();
    sourceSize = { width: Number(monitor.width()), height: Number(monitor.height()) };
    const img = await monitor.captureImage();
    const raw = img.toRawSync();
    const imgW = Number(typeof img.width === 'function' ? img.width() : img.width) || sourceSize.width;
    const imgH = Number(typeof img.height === 'function' ? img.height() : img.height) || sourceSize.height;
    if (gen !== captureGen) return;
    const targetW = current.width > 0 ? Math.min(current.width, imgW) : 0;
    if (!sharp) throw nativeError('图像编码');
    let pipeline = sharp(raw, { raw: { width: imgW, height: imgH, channels: 4 } });
    if (targetW && targetW < imgW) pipeline = pipeline.resize({ width: targetW, withoutEnlargement: true });
    const { data: out, info } = await pipeline
      .jpeg({
        quality: current.jpeg,
        chromaSubsampling: current.chroma || '4:2:0',
        mozjpeg: false
      })
      .toBuffer({ resolveWithObject: true });
    if (gen !== captureGen || !ws || ws.readyState !== WebSocket.OPEN) return;
    send(ws, MSG.FRAME, {
      deviceId: cfg.deviceId,
      seq: ++seq,
      ts: Date.now(),
      width: info.width,
      height: info.height,
      sourceWidth: sourceSize.width,
      sourceHeight: sourceSize.height,
      data: out.toString('base64')
    });
    const elapsed = Date.now() - started;
    const delay = Math.max(5, 1000 / current.fps - elapsed);
    captureTimer = setTimeout(() => captureFrame(gen), delay);
  } catch (err) {
    console.error('[agent] capture:', err.message, 'render=', current, 'source=', sourceSize);
    if (gen === captureGen) captureTimer = setTimeout(() => captureFrame(gen), 1000);
  }
}

function stopCapture() {
  captureGen++;
  if (captureTimer) clearTimeout(captureTimer);
  captureTimer = null;
  renderConfig.active = false;
}

function applyRenderConfig(msg) {
  const quality = msg.quality === 'full' ? 'full' : 'thumb';
  const preset = QUALITY[quality];
  const next = msg.active === false
    ? { active: false }
    : {
        active: true,
        width: msg.width === undefined ? preset.width : Number(msg.width) || 0,
        fps: Number(msg.fps) || preset.fps,
        jpeg: Number(msg.jpeg) || preset.jpeg,
        chroma: msg.chroma || preset.chroma || '4:2:0'
      };
  const changed = next.active !== renderConfig.active || next.width !== renderConfig.width ||
    next.fps !== renderConfig.fps || next.jpeg !== renderConfig.jpeg || next.chroma !== renderConfig.chroma;
  // 配置未变化时直接忽略：不能替换 renderConfig 对象，否则进行中的帧会因引用变化被丢弃且不再续采
  if (!changed) return;
  captureGen++;
  renderConfig = next;
  if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; }
  if (!renderConfig.active) return;
  captureFrame(captureGen);
}

function mapKey(code) {
  if (!code || !Key) return null;
  const pick = name => (typeof Key[name] === 'number' ? Key[name] : null);
  const direct = pick(code);
  if (direct !== null) return direct;
  if (/^Key[A-Z]$/.test(code)) return pick(code.slice(3));
  if (/^Digit[0-9]$/.test(code)) return pick('Num' + code.slice(5));
  const aliases = {
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    ShiftLeft: 'LeftShift', ShiftRight: 'RightShift',
    ControlLeft: 'LeftControl', ControlRight: 'RightControl',
    AltLeft: 'LeftAlt', AltRight: 'RightAlt',
    MetaLeft: 'LeftSuper', MetaRight: 'RightSuper',
    NumpadEnter: 'Enter', Escape: 'Escape',
    Backquote: 'Grave', BracketLeft: 'LeftBracket', BracketRight: 'RightBracket',
    NumpadAdd: 'NumPadAdd', NumpadSubtract: 'NumPadSubtract', NumpadMultiply: 'NumPadMultiply', NumpadDivide: 'NumPadDivide'
  };
  return pick(aliases[code] || code);
}

function buttonOf(name) {
  if (!Button) return null;
  if (name === 'right') return Button.RIGHT;
  if (name === 'middle') return Button.MIDDLE;
  return Button.LEFT;
}

// ---------- 文本输入（支持中文/emoji 等非 ASCII） ----------
function runCmd(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exit ${code}${stderr ? ': ' + stderr.trim().slice(0, 120) : ''}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? '' : input, 'utf8');
  });
}

async function setClipboardText(text) {
  if (process.platform === 'darwin') {
    await runCmd('pbcopy', [], text);
    return;
  }
  if (process.platform === 'win32') {
    // 通过 -EncodedCommand 传 UTF-16LE 脚本，规避命令行编码问题，中文安全
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    const script = `$t=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t`;
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc]);
    return;
  }
  try {
    await runCmd('xclip', ['-selection', 'clipboard'], text);
  } catch {
    await runCmd('xsel', ['--clipboard', '--input'], text);
  }
}

async function pasteFromClipboard() {
  const mod = process.platform === 'darwin' ? Key.LeftSuper : Key.LeftControl;
  const v = Key['V'];
  await keyboard.pressKey(mod);
  await keyboard.pressKey(v);
  await new Promise(r => setTimeout(r, 30));
  await keyboard.releaseKey(v);
  await keyboard.releaseKey(mod);
}

async function typeText(text) {
  const s = String(text || '');
  if (!s) return;
  // macOS 优先用原生助手按 Unicode 事件直接输入，不动剪贴板；不可用时回退到剪贴板粘贴
  if (process.platform === 'darwin') {
    const helper = await pointerReady;
    if (helper && helper.alive && typeof helper.type === 'function') {
      if (await helper.type(s)) return;
    }
  }
  // Windows / Linux / macOS 回退：剪贴板 + 粘贴快捷键
  await setClipboardText(s);
  await new Promise(r => setTimeout(r, 30));
  await pasteFromClipboard();
}

// 每 3 秒最多输出一条移动诊断，便于核对「事件是否到达 + 光标是否真的移动」
let lastMoveDiagAt = 0;
async function logMoveDiag(ev, tx, ty, via) {
  const now = Date.now();
  if (now - lastMoveDiagAt < 3000) return;
  lastMoveDiagAt = now;
  let actual = '?';
  try {
    const pos = await mouse.getPosition();
    actual = `${Math.round(pos.x)},${Math.round(pos.y)}`;
  } catch {}
  console.log(`[agent] move target=(${tx},${ty}) actual=(${actual}) backend=${via} view=${ev.viewWidth}x${ev.viewHeight} src=${sourceSize.width}x${sourceSize.height}`);
}

async function applyInput(ev) {
  if (!ev) return;
  if (!native.inputOk) throw nativeError('键鼠注入');
  const scaleX = sourceSize.width && ev.viewWidth ? sourceSize.width / ev.viewWidth : 1;
  const scaleY = sourceSize.height && ev.viewHeight ? sourceSize.height / ev.viewHeight : 1;
  switch (ev.action) {
    case 'move': {
      const maxX = Math.max(0, (sourceSize.width || 1) - 1);
      const maxY = Math.max(0, (sourceSize.height || 1) - 1);
      const tx = Math.min(maxX, Math.max(0, Math.round(ev.x * scaleX)));
      const ty = Math.min(maxY, Math.max(0, Math.round(ev.y * scaleY)));
      let via = 'nut-js';
      let done = false;
      const helper = await pointerReady;
      if (helper && helper.alive) {
        done = await helper.move(tx, ty);
        if (done) via = 'warp';
      }
      if (!done) await mouse.setPosition(new Point(tx, ty));
      await logMoveDiag(ev, tx, ty, via);
      break;
    }
    case 'down':
      await mouse.pressButton(buttonOf(ev.button));
      break;
    case 'up':
      await mouse.releaseButton(buttonOf(ev.button));
      break;
    case 'wheel':
      if (ev.deltaY > 0) await mouse.scrollDown(Math.min(10, Math.max(1, Math.round(Math.abs(ev.deltaY) / 100))));
      else if (ev.deltaY < 0) await mouse.scrollUp(Math.min(10, Math.max(1, Math.round(Math.abs(ev.deltaY) / 100))));
      break;
    case 'keyDown': {
      const key = mapKey(ev.code);
      if (key) await keyboard.pressKey(key);
      else if (ev.text && ev.text.length === 1) await keyboard.type(ev.text);
      break;
    }
    case 'keyUp': {
      const key = mapKey(ev.code);
      if (key) await keyboard.releaseKey(key);
      break;
    }
    case 'type':
      if (ev.text) await typeText(ev.text);
      break;
  }
}

function connect() {
  const url = cfg.urls[urlCursor % cfg.urls.length];
  console.log(`[agent] connecting ${url} ...`);
  ws = new WebSocket(url, { handshakeTimeout: 5000 });

  ws.on('open', () => {
    reconnectAttempt = 0;
    send(ws, MSG.HELLO, {
      role: 'agent',
      deviceId: cfg.deviceId,
      token: cfg.token,
      name: cfg.name,
      hostname: os.hostname(),
      os: os.platform(),
      arch: os.arch(),
      displayIndex: cfg.displayIndex,
      screen: sourceSize,
      agentVersion: AGENT_VERSION
    });
  });

  ws.on('message', async raw => {
    const msg = safeParse(raw);
    if (!msg) return;
    switch (msg.type) {
      case MSG.REGISTER:
        console.log(`\n[agent] 待配对设备: ${cfg.name}`);
        console.log(`[agent] 配对码: ${msg.code}  (5 分钟内有效)`);
        console.log(`[agent] 在中控台输入此配对码即可绑定\n`);
        break;
      case MSG.PAIRED:
        cfg.token = msg.token;
        saveConfig(cfg);
        console.log(`[agent] 配对成功，deviceId=${cfg.deviceId}，凭据已写入 ${CONFIG_FILE}`);
        break;
      case MSG.HELLO_ACK:
        if (msg.ok) {
          console.log(`[agent] 已上线 deviceId=${cfg.deviceId}`);
          await refreshSourceSize();
        }
        break;
      case MSG.SUBSCRIBE:
        applyRenderConfig(msg);
        break;
      case MSG.INPUT:
        enqueueInput(msg.event);
        break;
      case MSG.CLAIM:
        console.log('[agent] 中控端已接管键鼠');
        break;
      case MSG.RELEASE:
        console.log('[agent] 中控端已释放键鼠');
        break;
      case MSG.ERROR:
        console.error('[agent] server:', msg.message);
        break;
    }
  });

  ws.on('close', code => {
    stopCapture();
    if (code === 4001) {
      console.error('[agent] 凭据失效，请删除 config.json 重新配对');
      process.exit(1);
    }
    reconnectAttempt++;
    urlCursor++;
    const delay = Math.min(10000, 1000 * Math.pow(1.5, Math.min(reconnectAttempt, 6)));
    console.log(`[agent] 断开，${Math.round(delay / 1000)}s 后重连...`);
    setTimeout(connect, delay);
  });

  ws.on('error', err => console.error('[agent] ws:', err.message));
}

console.log(`[agent] Remote Fleet Agent ${AGENT_VERSION} (${process.platform}/${process.arch})`);

if (process.platform === 'darwin') {
  console.log('[agent] macOS 提示：键鼠注入需在「系统设置 → 隐私与安全性 → 辅助功能」中授权终端/Node，改完需重启本进程');
}

refreshSourceSize().finally(connect);
