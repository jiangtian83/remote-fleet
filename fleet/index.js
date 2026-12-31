// Remote Fleet 一体端 v2
// 一个进程 = 网页控制台（仅 loopback）+ 被控端（屏幕采集/键鼠注入）+ wss 节点（设备公钥身份）+ 可选中继（只转发密文）
// 去中心化：同网段 UDP 发现直连；跨网经任意「允许中继」的节点端到端加密转发，不依赖固定中控机。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { loadNative, respawnAndWait, isWsl } from './native.js';
import { createMacPointer } from '../agent/pointer-mac.js';
import {
  loadIdentity, idFromCert, generateEphemeral, importSpki,
  createE2EChannel, deriveInitiatorShared, deriveResponderShared
} from './identity.js';
import { createGuard } from './guard.js';
import { createUpdater, DEFAULT_UPDATE_URL, parseBuild } from './updater.js';
import { qrSvg } from './qr.js';
import { createPhoneService } from './phone.js';
import { createFsService } from './fs.js';
import {
  sanitizeShare, listDir as listShareDir, openForRead as openShareForRead, listDisks, diskShareIdFor, DEFAULT_EXCLUDES as SHARE_DEFAULT_EXCLUDES, normRel
} from './shares.js';
import {
  emptyGroup, sanitizeGroup, groupSnapshot, mergeGroup, isMember as groupHasMember, pruneInvites,
  genInviteCode, formatInviteCode, normalizeInviteCode, newGroupId
} from './group.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = 'peer-v39';

// ---------- 原生依赖（node-screenshots / sharp / nut-js）：动态加载 + 自愈 ----------
// 以前用静态 import，任一原生模块加载失败整个进程直接崩（同事在 WSL 里装依赖后就是这种报错：
// “Cannot find native binding”）。现在改为动态加载：缺本平台原生包时用本机 npm 自动补装并重启进程；
// 实在补不上则降级运行（控制台 / 中继 / 文件互读照常），并在日志与控制台里给出可读提示。
const native = await loadNative({ log: m => console.log('[fleet]', m) });
if (native.needRespawn) {
  console.log('[fleet] 原生依赖已补装完成，正在重启进程以加载新模块…');
  await respawnAndWait();
}
if (!native.ok) {
  console.error(`[fleet] ⚠ ${native.message}`);
  for (const h of native.hints) console.error(`[fleet]   · ${h}`);
}
const Monitor = native.Monitor;
const sharp = native.sharp;
const mouse = native.mouse;
const keyboard = native.keyboard;
const Button = native.Button;
const Key = native.Key;
const Point = native.Point;
const nativeStatus = {
  ok: native.ok, capture: native.captureOk, input: native.inputOk,
  message: native.message, hints: native.hints
};
function nativeError(kind) {
  const why = native.problems.length ? `：${native.problems.map(p => `${p.module} ${p.why}`).join('；')}` : '';
  return new Error(`${kind}不可用（原生依赖缺失${why}）`);
}
// 互通协议版本：同协议的新版本可以互相控制/读文件（旧版本不认新版本号会显示“需升级”，这是 v6→v7 的老问题）
const PROTO = 1;
const KNOWN_BRIDGE_MAX = 8; // 2..8 这些版本号之间协议互通，直接放行
// 独立中继（relay/server.mjs）不是可被控制的电脑：它是基础设施，只负责转发密文。
// 新中继会带 role:'relay'；老中继只有 version:'relay-1'，一并识别，避免在设备列表里显示成“旧版需升级”。
function isRelayHubInfo(e) {
  if (!e) return false;
  return e.role === 'relay' || String(e.kind || '') === 'relay' || /^relay-/i.test(String(e.version || ''));
}
function peerCompatible(e) {
  const m = /^peer-v(\d+)/.exec(String((e && e.version) || ''));
  if (!m) return false;
  const b = Number(m[1]);
  if (b >= 2 && b <= KNOWN_BRIDGE_MAX) return true;
  if (b > KNOWN_BRIDGE_MAX) return Number(e && e.proto) >= PROTO;
  return false;
}
const CONFIG_FILE = process.env.RF_CONFIG || path.join(__dirname, 'config.json');
const DATA_DIR = path.dirname(CONFIG_FILE);
const AUDIT_FILE = path.join(DATA_DIR, 'audit.jsonl');
const RECV_DIR = path.join(DATA_DIR, 'received');
const SHARE_DIR = path.join(DATA_DIR, 'share');
const CONSOLE_DIR = path.join(__dirname, 'console');
const LEASE_MS = 8000;
const MAX_FILE = 50 * 1024 * 1024;
const DISPLAY_NAMES = ['省流', '标清', '高清', '超清'];
// 自适应画质档位：分辨率 / 帧率 / JPEG 质量 / 色度采样
const LEVELS = Object.freeze([
  { level: 0, name: '省流', width: 1024, fps: 8, jpeg: 50, chroma: '4:2:0' },
  { level: 1, name: '标清', width: 1280, fps: 12, jpeg: 62, chroma: '4:2:0' },
  { level: 2, name: '高清', width: 1600, fps: 15, jpeg: 72, chroma: '4:2:0' },
  { level: 3, name: '超清', width: 0, fps: 18, jpeg: 76, chroma: '4:2:0' }
]);
const RELAY_MAX_LEVEL = 1; // 经云端中继时最高只到「标清」：手动锁「超清」会把几 Mbps 的中继出口打满，点击后画面要 1～2 秒才跟上
// 有效档位：中继路径一律封顶（不管是自动、手动还是「锁定最高」），避免中继出口排队堆积
function effectiveLevel(r = render) {
  const lv = Math.max(0, Math.min(LEVELS.length - 1, Number(r.level) || 0));
  return state.control?.path === 'relay' ? Math.min(lv, RELAY_MAX_LEVEL) : lv;
}

// 经云端中继时的画质档位：公网中继出口通常只有几 Mbps，比局域网直连再收一档，
// 让单帧尽量控制在几十 KB 以内；再配合中继背压（relay_bp）把「中继→接收端」的排队压在一两帧以内，
// 否则帧会在中继上越堆越多，点击后画面要好几秒才更新。
const RELAY_LEVELS = Object.freeze([
  { width: 800, fps: 5, jpeg: 42, chroma: '4:2:0' },   // 省流（中继）
  { width: 1024, fps: 8, jpeg: 48, chroma: '4:2:0' },  // 标清（中继）
  { width: 1280, fps: 10, jpeg: 55, chroma: '4:2:0' }, // 高清（中继）
  { width: 1600, fps: 12, jpeg: 60, chroma: '4:2:0' }  // 超清（中继）
]);
function renderProfile(r = render) {
  const lv = effectiveLevel(r);
  const lvl = LEVELS[lv] || LEVELS[0];
  if (state.control?.path !== 'relay') return lvl;
  return { ...lvl, ...RELAY_LEVELS[lv] };
}

function log(...args) {
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`[fleet ${t}]`, ...args);
}
const nowMs = () => Date.now();
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

// ---------- 配置 ----------
function loadConfig() {
  let cfg = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
    catch (err) { console.error('[fleet] bad config, regenerating:', err.message); }
  }
  delete cfg.trustTokens; // 旧版共享 token 方案已废弃：信任改为绑定设备公钥身份
  cfg.name = process.env.RF_NAME || process.env.DEVICE_NAME || cfg.name || os.hostname();
  if (!/^\d{6}$/.test(String(cfg.code || ''))) cfg.code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  cfg.port = Number(process.env.RF_PORT) || Number(cfg.port) || 17600;
  cfg.consolePort = Number(process.env.RF_CONSOLE_PORT) || Number(cfg.consolePort) || (cfg.port + 1);
  // 手机接入（控制端）：默认关闭；开启后控制台额外监听 0.0.0.0 的独立端口，必须携带访问码/令牌才能访问
  cfg.mobilePort = Number(process.env.RF_MOBILE_PORT) || Number(cfg.mobilePort) || (cfg.consolePort + 1);
  cfg.mobileConsole = process.env.RF_MOBILE === '0' ? false : !!cfg.mobileConsole;
  if (!/^[a-f0-9]{32}$/.test(String(cfg.mobileToken || ''))) cfg.mobileToken = crypto.randomBytes(16).toString('hex');
  cfg.relay = !!cfg.relay;
  cfg.blockInbound = !!cfg.blockInbound;
  cfg.viewOnly = !!cfg.viewOnly;
  cfg.idleTimeoutMs = Number(cfg.idleTimeoutMs) >= 10000 ? Number(cfg.idleTimeoutMs) : 10 * 60 * 1000;
  cfg.allowList = Array.isArray(cfg.allowList) ? cfg.allowList.map(String) : [];
  cfg.trustedControllers = Array.isArray(cfg.trustedControllers) ? cfg.trustedControllers.map(String) : [];
  cfg.trustedTargets = Array.isArray(cfg.trustedTargets) ? cfg.trustedTargets.map(String) : [];
  cfg.manualPeers = Array.isArray(cfg.manualPeers) ? cfg.manualPeers : [];
  cfg.tempCodes = Array.isArray(cfg.tempCodes) ? cfg.tempCodes.filter(t => t && /^\d{6}$/.test(t.code)) : [];
  cfg.displayIndex = Number(process.env.DISPLAY_INDEX ?? cfg.displayIndex ?? 0) || 0;
  cfg.publicAddr = typeof cfg.publicAddr === 'string' ? cfg.publicAddr : '';
  cfg.sharesPaused = !!cfg.sharesPaused;
  cfg.fileShare = cfg.fileShare !== false;       // 默认：已配对设备可只读浏览本机磁盘
  cfg.clipAutoSync = cfg.clipAutoSync !== false; // 默认：控制会话里双向剪贴板自动互通（文字/图片/文件）
  cfg.clipLink = process.env.RF_CLIP_LINK === '0' ? false : cfg.clipLink !== false;             // 默认：已配对设备可把内容写入本机剪贴板
  cfg.clipLinkAuto = process.env.RF_CLIP_LINK_AUTO === '0' ? false : cfg.clipLinkAuto !== false; // 默认：本机复制的内容自动同步给已配对设备
  cfg.autoUpdate = cfg.autoUpdate !== false;     // 默认：检测到新版自动下载安装并重启
  cfg.updateUrl = typeof cfg.updateUrl === 'string' && cfg.updateUrl ? cfg.updateUrl : DEFAULT_UPDATE_URL;
  cfg.hiddenRoots = Array.isArray(cfg.hiddenRoots) ? cfg.hiddenRoots.map(String) : [];
  cfg.shares = Array.isArray(cfg.shares) ? cfg.shares.map(sanitizeShare).filter(Boolean).slice(0, 64) : [];
  cfg.group = sanitizeGroup(cfg.group);
  saveConfig(cfg);
  return cfg;
}
function saveConfig(c) {
  try { fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true }); } catch {}
  const tmp = CONFIG_FILE + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(c, null, 2)); fs.renameSync(tmp, CONFIG_FILE); } catch (err) { console.error('[fleet] save config:', err.message); }
}
let cfg = loadConfig();
const identity = loadIdentity({ privateKeyPem: cfg.identityPrivateKey }, (pem, id) => {
  // 新生成 / 更换设备密钥：旧信任（绑定旧公钥身份）全部作废
  cfg.identityPrivateKey = pem;
  const hadTrust = (cfg.trustedControllers?.length || 0) + (cfg.trustedTargets?.length || 0) + (cfg.tempCodes?.length || 0) > 0;
  cfg.trustedControllers = [];
  cfg.trustedTargets = [];
  cfg.tempCodes = [];
  cfg.group = emptyGroup();   // 换密钥后旧设备群的成员关系（绑定旧公钥身份）作废
  cfg.shares = [];
  cfg.hiddenRoots = [];
  cfg.sharesPaused = false;
  saveConfig(cfg);
  log(`已生成设备密钥，设备 ID: ${id}${hadTrust ? '（旧配对信任已全部失效）' : ''}`);
});
cfg.identityPrivateKey = identity.privateKeyPem;
cfg.deviceId = identity.deviceId;
if (cfg.group.id) {
  if (!cfg.group.owner) cfg.group.owner = cfg.deviceId;
  if (!cfg.group.members.some(m => m.id === cfg.deviceId)) {
    cfg.group.members.push({ id: cfg.deviceId, name: cfg.name, os: os.platform(), role: cfg.group.owner === cfg.deviceId ? 'owner' : 'member', at: nowMs() });
  }
}
saveConfig(cfg);

const state = {
  mode: 'idle',                 // idle | controlled | controlling
  control: null,                // 当前控制我的连接
  queue: [],                    // 等待排队的控制连接
  controlling: { targetId: '', targetName: '', leaseUntil: 0 },
  sourceSize: { width: 0, height: 0 },
  monitors: [],
  consolePort: cfg.consolePort,
  primaryHubId: '',
  selfHubHint: ''
};

function endControllingMode() {
  if (state.mode === 'controlling') {
    state.mode = 'idle';
    state.controlling = { targetId: '', targetName: '', leaseUntil: 0 };
  }
}

// ---------- 屏幕列表 / 采集 ----------
async function listMonitors() {
  try {
    if (!Monitor) throw nativeError('屏幕采集');
    const all = await Monitor.all();
    // 单个字段（如 WSL/XWayland 下 scaleFactor 抛 "EDID not supported"）失败不能让整个显示器列表丢失
    const safe = (fn, dflt) => { try { return typeof fn === 'function' ? fn() : dflt; } catch { return dflt; } };
    state.monitors = all.map((m, i) => ({
      index: i, id: Number(safe(() => m.id(), i)),
      name: String(safe(() => m.name(), `显示器 ${i + 1}`)),
      x: Number(safe(() => m.x(), 0)), y: Number(safe(() => m.y(), 0)),
      width: Number(safe(() => m.width(), 0)), height: Number(safe(() => m.height(), 0)),
      primary: !!safe(() => m.isPrimary(), i === 0),
      builtin: !!safe(() => m.isBuiltin(), false),
      scale: Number(safe(() => m.scaleFactor(), 1)) || 1
    }));
  } catch (err) { console.error('[fleet] monitors:', err.message); }
  return state.monitors;
}
async function refreshSourceSize() {
  try {
    if (!Monitor) throw nativeError('屏幕采集');
    const all = await Monitor.all();
    if (!all.length) return;
    const m = all[Math.min(cfg.displayIndex || 0, all.length - 1)];
    state.sourceSize = { width: Number(m.width()), height: Number(m.height()) };
  } catch (err) { console.error('[fleet] monitor:', err.message); }
}
async function getMonitor(index) {
  if (!Monitor) throw nativeError('屏幕采集');
  const all = await Monitor.all();
  if (!all.length) throw new Error('no display detected');
  return all[Math.min(Math.max(0, index | 0), all.length - 1)];
}

let render = {
  active: false, display: cfg.displayIndex || 0, level: 1, auto: true, lockMax: false, fpsScale: 1,
  viewOnly: cfg.viewOnly, reqViewOnly: false
};
let captureTimer = null;
let captureImmediate = null;
let captureGen = 0;
const TIMER_HALF_TICK = process.platform === 'win32' ? 8 : 0; // Windows 定时器 15.6ms 粒度：提前半格补偿，帧率才准
let seq = 0;
let capturing = false;        // 正在抓帧/编码
let captureAgain = false;     // 本帧结束后立刻再抓一帧
let prefetch = null;          // { display, at, promise } 与编码并行预抓的下一帧
let lastStrongInputAt = 0;    // 最近一次「非移动」注入完成时间：早于它的预抓帧作废
let inputRefreshPending = false;
const capStats = { frames: 0, drops: 0, fpsEma: 0, kbpsEma: 0, encodeMs: 0, captureMs: 0, lastFrameAt: 0, lastAdaptAt: 0, stableSince: 0, cooldownUntil: 0, slowStreak: 0 };

function linkBuffered(link) {
  if (!link) return 0;
  if (link.ws && typeof link.ws.bufferedAmount === 'number') return link.ws.bufferedAmount;
  if (typeof link.pendingBytes === 'function') return link.pendingBytes();
  return 0;
}
function dropPrefetch() {
  if (prefetch) { try { prefetch.promise.catch(() => {}); } catch {} prefetch = null; }
}
function stopCapture() {
  captureGen++;
  if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; }
  if (captureImmediate) { clearImmediate(captureImmediate); captureImmediate = null; }
  captureAgain = false;
  dropPrefetch();
  render = { ...render, active: false };
}
function scheduleCapture(gen, delay) {
  if (gen !== captureGen) return;
  if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; }
  if (captureImmediate) { clearImmediate(captureImmediate); captureImmediate = null; }
  if (delay <= 0) { captureImmediate = setImmediate(() => { captureImmediate = null; captureFrame(gen); }); return; }
  captureTimer = setTimeout(() => { captureTimer = null; captureFrame(gen); }, delay);
}
// 点击/按键/滚轮注入完成后立刻补抓一帧：画面反馈不用等下一个帧周期
function wakeCapture() {
  if (!render.active) return;
  if (capturing) { captureAgain = true; return; }
  scheduleCapture(captureGen, 0);
}
function takePrefetched(display) {
  const p = prefetch;
  prefetch = null;
  if (!p) return null;
  // 预抓帧比最近一次点击/按键还早（或放了太久）：作废，重新抓
  if (p.display !== display || p.at < lastStrongInputAt + 15 || nowMs() - p.at > 800) { try { p.promise.catch(() => {}); } catch {} return null; }
  return p.promise;
}
function prefetchNext(monitor, display) {
  if (prefetch) return;
  try {
    const p = monitor.captureImage();
    p.catch(() => {});
    prefetch = { display, at: nowMs(), promise: p };
  } catch {}
}
function frameStats() {
  const prof = renderProfile();
  return {
    level: effectiveLevel(), name: prof.name, auto: render.auto, lockMax: render.lockMax,
    fps: Math.round(Math.max(0.5, render.fpsScale) * prof.fps * 10) / 10,
    fpsReal: Math.round(capStats.fpsEma * 10) / 10,
    kbps: Math.round(capStats.kbpsEma), dropped: capStats.drops,
    encodeMs: Math.round(capStats.encodeMs), captureMs: Math.round(capStats.captureMs),
    buffered: Math.round(linkBuffered(state.control?.conn?.link)), viewOnly: render.viewOnly, display: render.display
  };
}
async function captureFrame(gen) {
  if (gen !== captureGen) return;
  if (capturing) { captureAgain = true; return; }
  const conn = state.control && state.control.conn;
  if (!render.active || !conn || conn.closed || conn.link.closed) return;
  capturing = true;
  captureAgain = false;
  const started = nowMs();
  let nextDelay = 5;
  let rescheduled = false;
  try {
    const r = render;
    const lvl = renderProfile(r);
    const fps = Math.max(1, Math.round(lvl.fps * Math.max(0.5, r.fpsScale)));
    const interval = 1000 / fps;
    const relayPath = state.control?.path === 'relay';
    const preBuffered = linkBuffered(conn.link);
    // 经中继时：中继→接收端的出口队列一旦超过约一帧就停止抓新帧（中继 bp 已包含那段排队），
    // 等排队排空再抓最新画面，旧帧直接丢弃，避免点击后画面延迟累积到秒级。
    const queueLimit = relayPath ? 16 * 1024 : 600 * 1024;
    if (preBuffered > queueLimit) {
      capStats.drops++;
      capStats.fpsEma *= 0.85;
      maybeAdapt(nowMs(), { skipped: true, buffered: preBuffered });
      nextDelay = relayPath ? 60 : Math.max(10, interval);
    } else {
      const tCap = nowMs();
      const monitor = await getMonitor(r.display);
      state.sourceSize = { width: Number(monitor.width()), height: Number(monitor.height()) };
      let img = null;
      const pre = takePrefetched(r.display);
      if (pre) { try { img = await pre; } catch { img = null; } }
      if (!img) img = await monitor.captureImage();
      const raw = img.toRawSync();
      const imgW = Number(typeof img.width === 'function' ? img.width() : img.width) || state.sourceSize.width;
      const imgH = Number(typeof img.height === 'function' ? img.height() : img.height) || state.sourceSize.height;
      if (gen !== captureGen) return;
      const captureMs = nowMs() - tCap;
      prefetchNext(monitor, r.display);   // 编码当前帧的同时，后台已开始抓下一帧
      const targetW = lvl.width > 0 ? Math.min(lvl.width, imgW) : 0;
      if (!sharp) throw nativeError('图像编码');
      let pipeline = sharp(raw, { raw: { width: imgW, height: imgH, channels: 4 } });
      if (targetW && targetW < imgW) pipeline = pipeline.resize({ width: targetW, withoutEnlargement: true });
      const tEnc = nowMs();
      const { data: out, info } = await pipeline
        .jpeg({ quality: lvl.jpeg, chromaSubsampling: lvl.chroma, mozjpeg: false })
        .toBuffer({ resolveWithObject: true });
      const encodeMs = nowMs() - tEnc;
      if (gen !== captureGen || conn !== (state.control && state.control.conn) || conn.closed) return;
      const now = nowMs();
      const wireBytes = Math.round(out.length * 1.34);
      capStats.frames++;
      if (capStats.lastFrameAt) {
        const dt = Math.max(1, now - capStats.lastFrameAt);
        const instFps = Math.min(60, 1000 / dt);
        capStats.fpsEma = capStats.fpsEma ? capStats.fpsEma * 0.8 + instFps * 0.2 : instFps;
        const instKbps = (wireBytes * 8 / 1000) * (1000 / dt);
        capStats.kbpsEma = capStats.kbpsEma ? capStats.kbpsEma * 0.8 + instKbps * 0.2 : instKbps;
      } else {
        capStats.kbpsEma = wireBytes * 8 / 1000;
      }
      capStats.lastFrameAt = now;
      capStats.encodeMs = capStats.encodeMs ? capStats.encodeMs * 0.7 + encodeMs * 0.3 : encodeMs;
      capStats.captureMs = capStats.captureMs ? capStats.captureMs * 0.7 + captureMs * 0.3 : captureMs;
      let frameCursor = null;
      try { frameCursor = await desktopCursorNorm(r.display); } catch {}
      conn.send({
        type: 'frame', seq: ++seq, ts: now, width: info.width, height: info.height,
        sourceWidth: state.sourceSize.width, sourceHeight: state.sourceSize.height,
        display: r.display, viewOnly: r.viewOnly, stats: frameStats(), data: out.toString('base64'),
        cursor: frameCursor
      });
      maybeAdapt(now, { bytes: out.length, buffered: preBuffered });
      nextDelay = Math.max(0, interval - (nowMs() - started) - TIMER_HALF_TICK);
    }
  } catch (err) {
    console.error('[fleet] capture:', err.message);
    nextDelay = 1000;
  } finally {
    capturing = false;
    // 注意：captureAgain 必须在这里处理（包括中途 return 的路径）——上一会话残留的抓帧结束时，
    // 也要把新会话/输入唤醒挂起的抓帧补上，否则抓帧循环会断掉
    if (captureAgain) {
      captureAgain = false;
      rescheduled = true;
      if (render.active) scheduleCapture(captureGen, 0);
    }
  }
  if (rescheduled || gen !== captureGen) return;
  scheduleCapture(gen, nextDelay);
}
function maybeAdapt(now, m) {
  const relayPath = state.control?.path === 'relay';
  // 经中继时即使「锁定最高档」也允许自适应降档：否则中继出口被帧堆满，点击后要 1～2 秒才看到画面
  if ((!render.auto || render.lockMax) && !relayPath) return;
  const buffered = m.buffered !== undefined ? m.buffered : linkBuffered(state.control?.conn?.link);
  const lvl = renderProfile();
  const targetFps = Math.max(1, lvl.fps * Math.max(0.5, render.fpsScale));
  if (now < capStats.cooldownUntil) return;
  if (m.skipped) {
    capStats.slowStreak++;
    if (capStats.slowStreak >= 2 && now - capStats.lastAdaptAt > 800) { capStats.lastAdaptAt = now; capStats.slowStreak = 0; stepDown(now, '发送积压'); }
    return;
  }
  // 只用本机可测的信号：发送积压（真拥塞）+ 实际出帧率是否跟得上当前档位
  // （旧版用跨机时钟算 ackRtt，两台电脑时钟有偏差就会被误判为弱网，一路降档到 1fps 且恢复不了）
  const behind = capStats.frames >= 4 && capStats.fpsEma > 0 && capStats.fpsEma < targetFps * (relayPath ? 0.7 : 0.58);
  // 中继跨公网带宽有限：排队阈值低到约一帧，自动档最高只升到“标清”（用户手动锁定最高档除外）
  const slow = buffered > (relayPath ? 24 * 1024 : 320 * 1024) || behind;
  const good = buffered < (relayPath ? 8 * 1024 : 96 * 1024) && capStats.fpsEma >= targetFps * 0.78;
  if (process.env.RF_DEBUG_ADAPT) log(`adapt L${render.level} slow=${slow} good=${good} buf=${Math.round(buffered / 1024)}KB fps=${capStats.fpsEma.toFixed(1)}/${targetFps.toFixed(1)} enc=${Math.round(capStats.encodeMs)}ms cap=${Math.round(capStats.captureMs)}ms bytes=${Math.round(m.bytes / 1024)}KB relay=${relayPath}`);
  if (slow) {
    capStats.stableSince = 0;
    capStats.slowStreak++;
    if (capStats.slowStreak >= 2 && now - capStats.lastAdaptAt > 800) {
      capStats.lastAdaptAt = now; capStats.slowStreak = 0;
      stepDown(now, behind ? '本机吃力' : '弱网');
    }
    return;
  }
  capStats.slowStreak = 0;
  if (!good) { capStats.stableSince = 0; return; }
  if (!capStats.stableSince) { capStats.stableSince = now; return; }
  if (now - capStats.stableSince < (relayPath ? 6000 : 4000)) return;
  capStats.stableSince = now;
  const maxLevel = relayPath ? Math.min(RELAY_MAX_LEVEL, LEVELS.length - 1) : LEVELS.length - 1;
  if (render.fpsScale < 1) {
    applyRenderConfig({ fpsScale: Math.min(1, +(render.fpsScale + 0.25).toFixed(2)) });
  } else if (render.level >= maxLevel && relayPath) {
    return; // 中继会话保持在不超过「标清」的自动档，避免把云服务器带宽打满导致操作延迟/断线
  } else if (render.level < maxLevel) {
    applyRenderConfig({ level: render.level + 1 });
    log(`自适应升档 → ${LEVELS[render.level].name}`);
  }
  capStats.cooldownUntil = now + 1500;
}
function stepDown(now, why) {
  if (now < capStats.cooldownUntil) return;
  capStats.cooldownUntil = now + 1500;
  capStats.stableSince = 0;
  if (render.level > 0) {
    applyRenderConfig({ level: render.level - 1 });
    log(`自适应降档 → ${LEVELS[render.level].name}（${why}）`);
  } else if (render.fpsScale > 0.5) {
    applyRenderConfig({ fpsScale: Math.max(0.5, +(render.fpsScale - 0.25).toFixed(2)) });
    log(`自适应降帧 → ${Math.round(renderProfile().fps * render.fpsScale)}fps（${why}）`);
  }
}
function applyRenderConfig(msg) {
  const prev = render;
  const next = { ...prev };
  if (msg.active === false) next.active = false;
  else {
    next.active = true;
    if (msg.lockMax !== undefined) next.lockMax = !!msg.lockMax;
    if (msg.auto !== undefined) next.auto = !!msg.auto;
    if (next.lockMax) next.auto = false;
    let lvl;
    if (msg.level !== undefined) lvl = Number(msg.level);
    if (msg.quality === 'thumb') lvl = 0;
    else if (msg.quality === 'full' && lvl === undefined) lvl = 3;
    if (lvl !== undefined && Number.isFinite(lvl)) next.level = Math.max(0, Math.min(LEVELS.length - 1, Math.round(lvl)));
    if (state.control?.path === 'relay' && next.level > RELAY_MAX_LEVEL) next.level = RELAY_MAX_LEVEL;
    if (next.lockMax) next.level = state.control?.path === 'relay' ? Math.min(RELAY_MAX_LEVEL, LEVELS.length - 1) : LEVELS.length - 1;
    if (msg.display !== undefined) next.display = Math.max(0, Number(msg.display) | 0);
    if (msg.fpsScale !== undefined) next.fpsScale = Math.max(0.5, Math.min(1, Number(msg.fpsScale) || 1));
    if (msg.viewOnly !== undefined) next.viewOnly = !!msg.viewOnly;
    if (msg.reset === true) { next.fpsScale = 1; next.lockMax = false; }
    if (next.level !== prev.level) next.fpsScale = 1;
  }
  const keys = ['active', 'display', 'level', 'auto', 'lockMax', 'fpsScale', 'viewOnly'];
  if (!keys.some(k => next[k] !== prev[k])) return;
  render = next;
  const structural = next.active !== prev.active || next.display !== prev.display || next.level !== prev.level || next.fpsScale !== prev.fpsScale;
  if (!render.active) { captureGen++; if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; } if (captureImmediate) { clearImmediate(captureImmediate); captureImmediate = null; } dropPrefetch(); return; }
  if (next.display !== prev.display) dropPrefetch();
  if (next.level !== prev.level || next.display !== prev.display || next.fpsScale !== prev.fpsScale) { capStats.fpsEma = 0; capStats.lastFrameAt = 0; }
  if (next.level !== prev.level || next.display !== prev.display || !prev.active) {
    capStats.stableSince = nowMs(); capStats.cooldownUntil = nowMs() + 1200; capStats.slowStreak = 0;
    if (next.level !== prev.level) log(`画质档位 → ${LEVELS[next.level].name}${next.auto ? '（自动）' : ''}`);
  }
  if (structural) {
    captureGen++;
    if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; }
    captureAgain = false;
    scheduleCapture(captureGen, 0);
  }
}

// ---------- 键鼠注入 ----------
let pointerLastLog = '';
const pointerReady = createMacPointer({ log: m => { pointerLastLog = String(m); log('pointer:', m); } })
  .then(p => p)
  .catch(err => { pointerLastLog = '初始化异常：' + err.message; console.error('[fleet] pointer init:', err.message); return null; });
pointerReady.then(p => {
  if (p && !p.legacy) log('鼠标移动后端: CGWarp 原生助手');
  else if (p && p.legacy) log('鼠标移动后端: CGWarp 旧版助手（回退）');
  else if (process.platform === 'darwin') log('鼠标移动后端: nut-js（若鼠标无法移动，请执行 xcode-select --install 后重启）');
});
// 原生助手不可用 / 回退的原因（展示在控制端 toast 里，方便定位编译或安装问题）
async function macPointerIssue() {
  if (process.platform !== 'darwin') return '';
  const h = await pointerReady;
  if (!h) return pointerLastLog || '原生鼠标助手不可用';
  if (h.legacy) return `新版助手不可用，已回退旧版（${h.initError || '未知原因'}）`;
  return '';
}
// ---------- macOS 专属：调起 Dock / 左右切换桌面空间（peer-v30 起；v32 改为直接切空间 + 结果回执 + 光标） ----------
let lastAutoDockAt = 0;
function wakeMacActionFrames() {
  // Dock 弹出 / 悬停高亮 / 空间切换动画约 1 秒：补抓几帧，控制端不用等下一个帧周期就能看到结果
  wakeCapture();
  setTimeout(wakeCapture, 280);
  setTimeout(wakeCapture, 760);
  setTimeout(wakeCapture, 1250);
}
// 给控制端发一条「操作结果」提示（控制端控制台弹出 toast）
function notifyController(conn, message, err = false) {
  if (!conn || conn.closed) return;
  try { conn.send({ type: 'controller_notice', message: String(message || ''), err: !!err }); } catch {}
}
async function macHelper() {
  if (process.platform !== 'darwin') return null;
  const helper = await pointerReady;
  return helper && helper.alive ? helper : null;
}
// 返回 'auto'（自动隐藏的 Dock 已唤出）| 'always'（Dock 常驻显示，已把鼠标移到 Dock 上）| null（失败）
async function macShowDock(index, x) {
  const helper = await macHelper();
  if (!helper || typeof helper.dock !== 'function') return null;
  if (helper.legacy) {
    // 旧版助手只认识「把指针移到 Dock」，无法区分自动隐藏 / 常驻；返回 'legacy' 让调用方如实提示
    const ok = await helper.dock(index | 0, x === undefined ? null : x);
    if (ok) wakeMacActionFrames();
    return ok ? 'legacy' : null;
  }
  const r = await helper.dock(index | 0, x === undefined ? null : x);
  if (r) wakeMacActionFrames();
  return r;
}
// macOS 虚拟键码表（DOM code → kVK_*）：nut-js 键盘注入在部分 macOS 上静默失效，改由原生助手直接 CGEventPost
const MAC_VK = {
  KeyA: 0x00, KeyS: 0x01, KeyD: 0x02, KeyF: 0x03, KeyH: 0x04, KeyG: 0x05, KeyZ: 0x06, KeyX: 0x07, KeyC: 0x08, KeyV: 0x09,
  KeyB: 0x0B, KeyQ: 0x0C, KeyW: 0x0D, KeyE: 0x0E, KeyR: 0x0F, KeyY: 0x10, KeyT: 0x11, KeyO: 0x1F, KeyU: 0x20, KeyI: 0x22,
  KeyP: 0x23, KeyL: 0x25, KeyJ: 0x26, KeyK: 0x28, KeyN: 0x2D, KeyM: 0x2E,
  Digit1: 0x12, Digit2: 0x13, Digit3: 0x14, Digit4: 0x15, Digit5: 0x17, Digit6: 0x16, Digit7: 0x1A, Digit8: 0x1C, Digit9: 0x19, Digit0: 0x1D,
  Equal: 0x18, Minus: 0x1B, BracketRight: 0x1E, BracketLeft: 0x21, Quote: 0x27, Semicolon: 0x29, Backslash: 0x2A, Comma: 0x2B,
  Slash: 0x2C, Period: 0x2F, Backquote: 0x32,
  Return: 0x24, Enter: 0x24, NumpadEnter: 0x4C, Tab: 0x30, Space: 0x31, Backspace: 0x33, Delete: 0x75, Escape: 0x35,
  MetaLeft: 0x37, MetaRight: 0x36, ShiftLeft: 0x38, ShiftRight: 0x3C, AltLeft: 0x3A, AltRight: 0x3D,
  ControlLeft: 0x3B, ControlRight: 0x3E, CapsLock: 0x39,
  F1: 0x7A, F2: 0x78, F3: 0x63, F4: 0x76, F5: 0x60, F6: 0x61, F7: 0x62, F8: 0x64, F9: 0x65, F10: 0x6D, F11: 0x67, F12: 0x6F,
  ArrowLeft: 0x7B, ArrowRight: 0x7C, ArrowDown: 0x7D, ArrowUp: 0x7E, Home: 0x73, End: 0x77, PageUp: 0x74, PageDown: 0x79,
  Insert: 0x72, Help: 0x72, Numpad0: 0x52, Numpad1: 0x53, Numpad2: 0x54, Numpad3: 0x55, Numpad4: 0x56, Numpad5: 0x57,
  Numpad6: 0x58, Numpad7: 0x59, Numpad8: 0x5B, Numpad9: 0x5C, NumpadDecimal: 0x41, NumpadMultiply: 0x43, NumpadAdd: 0x45,
  NumpadSubtract: 0x4E, NumpadDivide: 0x4B
};
// 当前按住的修饰键 → 位掩码（1=Shift 2=Ctrl 4=Alt 8=Cmd）
function macModifierFlags() {
  let f = 0;
  if (heldKeys.has('ShiftLeft') || heldKeys.has('ShiftRight')) f |= 1;
  if (heldKeys.has('ControlLeft') || heldKeys.has('ControlRight')) f |= 2;
  if (heldKeys.has('AltLeft') || heldKeys.has('AltRight')) f |= 4;
  if (heldKeys.has('MetaLeft') || heldKeys.has('MetaRight')) f |= 8;
  return f;
}
// 用原生助手发一个 macOS 按键（down=true 按下 / false 松开）；助手不可用返回 false 交由调用方回退 nut-js
async function macKeyPress(code, down) {
  const vk = MAC_VK[code];
  if (vk === undefined) return false;
  const helper = await macHelper();
  if (!helper || helper.legacy || typeof helper.key !== 'function') return false;
  return await helper.key(down, vk, macModifierFlags());
}
async function macSwitchSpace(dir, conn) {
  if (process.platform !== 'darwin') return false;
  const d = dir === 'left' ? 'left' : 'right';
  const side = d === 'right' ? '右边' : '左边';
  const helper = await macHelper();
  if (helper && !helper.legacy && typeof helper.spaceApi === 'function') {
    const r = await helper.spaceApi(d);
    if (r === 'ok') {
      wakeMacActionFrames();
      notifyController(conn, `已滑到${side}的桌面空间`);
      return true;
    }
    if (r === 'single') {
      notifyController(conn, '这台 Mac 当前显示器只有 1 个桌面空间，没有别的屏幕可以左右切换（可在「调度中心」里新建桌面空间）');
      return false;
    }
    if (r === 'edge') {
      notifyController(conn, `已经在最${d === 'right' ? '右' : '左'}边的桌面空间了`);
      return false;
    }
    // 私有 API 不可用：回退到模拟 Control+←/→（需系统「调度中心」快捷键开启）
  }
  const arrowVk = d === 'right' ? 0x7C : 0x7B;
  if (helper && !helper.legacy && typeof helper.key === 'function') {
    await helper.key(true, 0x3B, 2);      // Control 按下
    await helper.key(true, arrowVk, 2);   // → / ← 按下（带 Control 标志）
    await helper.key(false, arrowVk, 2);
    await helper.key(false, 0x3B, 0);     // Control 松开
    wakeMacActionFrames();
    notifyController(conn, `已滑到${side}的桌面空间（模拟 Control+${d === 'right' ? '→' : '←'}；若没反应请在 Mac「系统设置 → 键盘 → 键盘快捷键 → 调度中心」开启切换到${side}一个空间）`);
    return true;
  }
  try {
    const ctrl = mapKey('ControlLeft'), arrow = mapKey(d === 'right' ? 'ArrowRight' : 'ArrowLeft');
    if (ctrl && arrow) {
      await keyboard.pressKey(ctrl); await keyboard.pressKey(arrow);
      await keyboard.releaseKey(arrow); await keyboard.releaseKey(ctrl);
      wakeMacActionFrames();
      const issue = await macPointerIssue();
      notifyController(conn, `已模拟 Control+${d === 'right' ? '→' : '←'} 切到${side}的桌面空间（若没反应请在 Mac「系统设置 → 键盘 → 键盘快捷键 → 调度中心」开启）` + (issue ? `；${issue}` : ''));
      return true;
    }
  } catch {}
  notifyController(conn, `切换桌面空间失败：请在 Mac「系统设置 → 键盘 → 键盘快捷键 → 调度中心」开启「切换到${side}一个空间」`, true);
  return false;
}
if (mouse) try { mouse.config.autoDelayMs = 0; } catch {}
if (keyboard) try { keyboard.config.autoDelayMs = 0; } catch {}

const inputQueue = [];
let inputPumping = false;
const heldKeys = new Set();
const heldButtons = new Set();
function enqueueInput(conn, event) {
  if (!event || typeof event.action !== 'string') return;
  const last = inputQueue[inputQueue.length - 1];
  if (event.action === 'move' && last && last.action === 'move') { inputQueue[inputQueue.length - 1] = event; return; }
  if (event.action === 'type' && last && last.action === 'type') { last.text = String(last.text || '') + String(event.text || ''); return; }
  if (event.action !== 'move') inputRefreshPending = true;
  inputQueue.push(event);
  pumpInput(conn);
}
async function pumpInput(conn) {
  if (inputPumping) return;
  inputPumping = true;
  try {
    while (inputQueue.length) {
      let ev = inputQueue.shift();
      // 连续 move 只执行最新的一个：手机快速滑动时不会让原生助手 IPC 逐条排队，光标紧跟手指不滞后
      if (ev.action === 'move') {
        while (inputQueue.length && inputQueue[0].action === 'move') ev = inputQueue.shift();
      }
      try { await applyInput(ev, conn); }
      catch (err) {
        console.error('[fleet] input:', err.message);
        conn.send({ type: 'input_ack', ok: false, message: err.message, t0: ev.t0 || 0 });
      }
      if (ev.action !== 'move') lastStrongInputAt = nowMs();
    }
  } finally {
    inputPumping = false;
    if (inputQueue.length) pumpInput(conn);
    else if (inputRefreshPending) { inputRefreshPending = false; wakeCapture(); }
  }
}
async function releaseAllInputs() {
  inputQueue.length = 0;
  for (const code of [...heldKeys]) {
    heldKeys.delete(code);
    try {
      if (!(await macKeyPress(code, false))) {
        const k = mapKey(code); if (k) await keyboard.releaseKey(k);
      }
    } catch {}
  }
  heldKeys.clear();
  for (const b of [...heldButtons]) {
    try { await mouse.releaseButton(buttonOf(b)); } catch {}
  }
  heldButtons.clear();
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
function runCmdOut(cmd, args, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('timeout')); }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out.replace(/\r?\n$/, ''));
      else reject(new Error(`${cmd} exit ${code}: ${err.trim().slice(0, 100)}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

// Windows 剪贴板写入常驻助手（避免每输入一个字冷启动一次 PowerShell）
let clipHelper = null;
function spawnClipHelper() {
  const script = [
    "$ErrorActionPreference='Stop'",
    'while($true){',
    '$l=[Console]::In.ReadLine()',
    'if($l -eq $null){break}',
    'try{',
    '$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($l))',
    'Set-Clipboard -Value $t',
    "[Console]::Out.WriteLine('ok')",
    "}catch{[Console]::Out.WriteLine('err')}",
    '}'
  ].join('\n');
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const st = { child, alive: true, pending: [], buf: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    st.buf += chunk;
    let i;
    while ((i = st.buf.indexOf('\n')) >= 0) {
      const line = st.buf.slice(0, i).trim();
      st.buf = st.buf.slice(i + 1);
      const p = st.pending.shift();
      if (p) { clearTimeout(p.timer); p.resolve(line === 'ok'); }
    }
  });
  const die = () => {
    if (!st.alive) return;
    st.alive = false;
    while (st.pending.length) { const p = st.pending.shift(); clearTimeout(p.timer); p.resolve(false); }
    if (clipHelper === st) clipHelper = null;
  };
  child.on('error', die); child.on('exit', die); child.stdin.on('error', die); child.stderr.on('data', () => {});
  try { child.unref(); } catch {}
  return st;
}
function setClipboardViaHelper(text) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  if (!clipHelper || !clipHelper.alive) clipHelper = spawnClipHelper();
  const st = clipHelper;
  return new Promise(resolve => {
    const p = { resolve, timer: null };
    p.timer = setTimeout(() => {
      const i = st.pending.indexOf(p);
      if (i >= 0) st.pending.splice(i, 1);
      try { st.child.kill(); } catch {}
      resolve(false);
    }, 1500);
    st.pending.push(p);
    try { st.child.stdin.write(Buffer.from(String(text), 'utf8').toString('base64') + '\n'); }
    catch { clearTimeout(p.timer); const i = st.pending.indexOf(p); if (i >= 0) st.pending.splice(i, 1); resolve(false); }
  });
}
if (process.platform === 'win32') { try { clipHelper = spawnClipHelper(); } catch {} }

// Linux/WSL 剪贴板工具探测：缺 xclip/xsel 时静默降级，不让 650ms 轮询刷屏
let linuxClipTool = null;
let linuxClipWarned = false;
function linuxClipboardTool() {
  if (linuxClipTool !== null) return linuxClipTool;
  const has = cmd => { try { return spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0; } catch { return false; } };
  linuxClipTool = has('xclip') ? 'xclip' : has('xsel') ? 'xsel' : '';
  if (!linuxClipTool && !linuxClipWarned) {
    linuxClipWarned = true;
    log('未检测到 xclip / xsel，Linux 剪贴板同步不可用（可安装：sudo apt install xclip）');
  }
  return linuxClipTool;
}
async function setClipboardText(text) {
  if (process.platform === 'darwin') return runCmd('pbcopy', [], text);
  if (process.platform === 'win32') {
    if (await setClipboardViaHelper(text)) return;
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    const script = `$t=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t`;
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    return runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc]);
  }
  const tool = linuxClipboardTool();
  if (!tool) throw new Error('未安装 xclip / xsel，Linux 剪贴板不可用');
  await runCmd(tool, tool === 'xclip' ? ['-selection', 'clipboard'] : ['--clipboard', '--input'], text);
}
async function getClipboardText() {
  if (process.platform === 'darwin') return runCmdOut('pbpaste', []);
  if (process.platform === 'win32') return runCmdOut('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw", 'utf16le').toString('base64')]);
  const tool = linuxClipboardTool();
  if (!tool) return '';
  return runCmdOut(tool, tool === 'xclip' ? ['-selection', 'clipboard', '-o'] : ['--clipboard', '--output']);
}
async function pasteFromClipboard() {
  const mod = process.platform === 'darwin' ? Key.LeftSuper : Key.LeftControl;
  const v = Key['V'];
  await keyboard.pressKey(mod);
  await keyboard.pressKey(v);
  await new Promise(r => setTimeout(r, 20));
  await keyboard.releaseKey(v);
  await keyboard.releaseKey(mod);
}
async function typeText(text) {
  const s = String(text || '');
  if (!s) return;
  if (process.platform === 'darwin') {
    const helper = await pointerReady;
    if (helper && helper.alive && typeof helper.type === 'function') {
      if (await helper.type(s)) return;
    }
  }
  await setClipboardText(s);
  await new Promise(r => setTimeout(r, 15));
  await pasteFromClipboard();
}
// ---------- 探测被控端当前焦点是不是文本输入框（手机端只有点到远程输入框才自动弹软键盘） ----------
// Windows：常驻一个 PowerShell + UIAutomation 进程，按行查询当前焦点控件类型（首次启动 1~3 秒，之后毫秒级）
const WIN_FOCUS_PS = "$ErrorActionPreference='SilentlyContinue'; Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; while($true){ $line=[Console]::In.ReadLine(); if($null -eq $line){break}; if($line -eq 'q'){break}; $out='other'; try { $el=[System.Windows.Automation.AutomationElement]::FocusedElement; if($el){ $ct=$el.Current.ControlType.ProgrammaticName; if($ct -eq 'ControlType.Edit'){ $out='text'; $vp=$null; if($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$vp)){ if($vp.Current.IsReadOnly){ $out='other' } } } } } catch { $out='other' }; [Console]::Out.WriteLine($out); [Console]::Out.Flush() }";
let winFocusProc = null, winFocusReq = null, winFocusBuf = '', winFocusDead = false;
function windowsFocusQuery() {
  return new Promise(resolve => {
    if (winFocusDead || process.platform !== 'win32') return resolve('other');
    if (winFocusProc) { try { winFocusProc.stdin.write('f\n'); } catch {} return handOver(); }
    try {
      const enc = Buffer.from(WIN_FOCUS_PS, 'utf16le').toString('base64');
      const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      winFocusProc = proc;
      proc.on('error', () => { winFocusDead = true; winFocusProc = null; });
      proc.on('exit', () => { if (winFocusProc === proc) winFocusProc = null; });
      proc.stdin.on('error', () => {});
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', chunk => {
        winFocusBuf += chunk;
        let idx;
        while ((idx = winFocusBuf.indexOf('\n')) >= 0) {
          const line = winFocusBuf.slice(0, idx).trim();
          winFocusBuf = winFocusBuf.slice(idx + 1);
          if (!winFocusReq) continue;
          const r = winFocusReq; winFocusReq = null;
          clearTimeout(r.timer);
          r(line === 'text' ? 'text' : 'other');
        }
      });
      try { proc.stdin.write('f\n'); } catch {}
      handOver();
    } catch { winFocusDead = true; resolve('other'); }
    function handOver() {
      if (winFocusReq) { const old = winFocusReq; winFocusReq = null; clearTimeout(old.timer); old('other'); }
      const req = v => resolve(v);
      // 首次要等 PowerShell 启动并加载 UIAutomation，给 8 秒；超时按「不是输入框」处理（可随时点手机上的「键盘」按钮）
      req.timer = setTimeout(() => { if (winFocusReq === req) { winFocusReq = null; resolve('other'); } }, 8000);
      winFocusReq = req;
    }
  });
}
async function probeTextFocus() {
  if (process.env.RF_FAKE_TEXT_FOCUS === '1') return 'text';   // 仅冒烟测试用：模拟焦点在文本输入框
  if (process.platform === 'darwin') {
    const helper = await macHelper();
    if (!helper || typeof helper.textFocus !== 'function') return 'other';
    return (await helper.textFocus()) ? 'text' : 'other';
  }
  if (process.platform === 'win32') return windowsFocusQuery();
  return 'other';
}
let focusProbeTimer = null, focusProbeConn = null;
function scheduleTextFocusProbe(conn) {
  if (!conn || conn.closed) return;
  if (!state.control || state.control.conn !== conn) return;
  focusProbeConn = conn;
  if (focusProbeTimer) return;
  focusProbeTimer = setTimeout(async () => {
    focusProbeTimer = null;
    const c = focusProbeConn; focusProbeConn = null;
    if (!c || c.closed || !state.control || state.control.conn !== c) return;
    try {
      if (c.lastTextFocusAt && nowMs() - c.lastTextFocusAt < 150) return;  // 连续点击（按下+抬起各探测一次）合并
      const r = await probeTextFocus();
      if (r === 'text' && !c.closed) { c.lastTextFocusAt = nowMs(); c.send({ type: 'text_focus' }); }
    } catch {}
  }, 90);
  try { focusProbeTimer.unref?.(); } catch {}
}
// ---------- macOS 远程画面里的鼠标指针位置（帧消息附带归一化坐标，控制台画出指针） ----------
async function desktopCursorNorm(display) {
  const disp = state.monitors[display | 0];
  const w = Number(disp?.width) || state.sourceSize.width || 0;
  const h = Number(disp?.height) || state.sourceSize.height || 0;
  if (!w || !h) return null;
  let pos = null;
  if (process.platform === 'darwin') {
    const helper = await macHelper();
    if (!helper || typeof helper.pos !== 'function') return null;
    pos = await helper.pos();
  } else {
    // Windows / Linux：截图同样不包含系统指针，用 nut-js 读取鼠标位置一并下发给控制端叠加显示
    try {
      const p = await mouse.getPosition();
      if (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) pos = { x: Number(p.x), y: Number(p.y) };
    } catch { pos = null; }
  }
  if (!pos) return null;
  const nx = (pos.x - (Number(disp?.x) || 0)) / w;
  const ny = (pos.y - (Number(disp?.y) || 0)) / h;
  if (nx < -0.02 || nx > 1.02 || ny < -0.02 || ny > 1.02) return null;  // 指针在别的显示器上：不画
  return { x: Math.min(1, Math.max(0, nx)), y: Math.min(1, Math.max(0, ny)) };
}

async function applyInput(ev, conn) {
  if (!ev) return;
  // Mac 专属动作（dock / space）只用到原生指针助手，先于 nut-js 键鼠检查处理
  if (ev.action === 'dock') {
    const index = render.display | 0;
    const r = await macShowDock(index);
    if (r === 'auto') notifyController(conn, '已划到屏幕边缘调出 Mac 的 Dock（鼠标已停在 Dock 上，直接点图标即可）');
    else if (r === 'always') notifyController(conn, 'Mac 的 Dock 是常驻显示，已把鼠标滑到 Dock 上并触发展开/高亮，直接点图标即可');
    else if (r === 'legacy') notifyController(conn, '已把鼠标移到 Dock（新版原生助手暂不可用，已回退旧版：' + ((await macPointerIssue()) || '未知原因') + '）', true);
    else if (process.platform === 'darwin') notifyController(conn, '调出 Dock 失败：' + ((await macPointerIssue()) || '被控 Mac 的原生鼠标助手不可用（请确认已安装 Xcode Command Line Tools 后重启 Remote Fleet）'), true);
    return;
  }
  if (ev.action === 'space') { await macSwitchSpace(ev.dir, conn); return; }
  if (!native.inputOk) throw nativeError('键鼠注入');
  const scaleX = state.sourceSize.width && ev.viewWidth ? state.sourceSize.width / ev.viewWidth : 1;
  const scaleY = state.sourceSize.height && ev.viewHeight ? state.sourceSize.height / ev.viewHeight : 1;
  switch (ev.action) {
    case 'move': {
      // 多显示器：当前采集显示器在全局桌面里的偏移（单屏为 0）
      const disp = state.monitors[render.display | 0];
      const offX = Number(disp?.x) || 0, offY = Number(disp?.y) || 0;
      const maxX = Math.max(0, (state.sourceSize.width || 1) - 1);
      const maxY = Math.max(0, (state.sourceSize.height || 1) - 1);
      const tx = Math.min(maxX, Math.max(0, Math.round(ev.x * scaleX)));
      let ty = Math.min(maxY, Math.max(0, Math.round(ev.y * scaleY)));
      // 「移到画面最底行」按比例换算后常落在 maxY-1（缩放 / 取整误差），这里贴齐到真正的屏幕最底边
      const atBottom = ev.viewHeight > 0 ? ev.y >= ev.viewHeight - 1 : ty >= maxY;
      if (atBottom) ty = maxY;
      // 鼠标被移到 Mac 屏幕最底边时自动补一次触边（和真 Mac 一样，指针碰到屏幕底边就把自动隐藏的 Dock 唤出来）
      if (process.platform === 'darwin' && atBottom && !heldButtons.size && nowMs() - lastAutoDockAt > 1500) {
        lastAutoDockAt = nowMs();
        await macShowDock(render.display | 0, tx);
      }
      let done = false;
      const helper = await pointerReady;
      if (helper && helper.alive) done = await helper.move(tx + offX, ty + offY);
      if (!done) await mouse.setPosition(new Point(tx + offX, ty + offY));
      break;
    }
    case 'down': { const b = ev.button || 'left'; heldButtons.add(b); await mouse.pressButton(buttonOf(b)); scheduleTextFocusProbe(conn); break; }
    case 'up': { const b = ev.button || 'left'; heldButtons.delete(b); await mouse.releaseButton(buttonOf(b)); scheduleTextFocusProbe(conn); break; }
    case 'wheel':
      if (ev.deltaY > 0) await mouse.scrollDown(Math.min(10, Math.max(1, Math.round(Math.abs(ev.deltaY) / 100))));
      else if (ev.deltaY < 0) await mouse.scrollUp(Math.min(10, Math.max(1, Math.round(Math.abs(ev.deltaY) / 100))));
      break;
    case 'keyDown': {
      // macOS：优先用原生助手按 macOS 虚拟键码注入（nut-js 键盘注入在部分 macOS 上静默失效，退格 / 回车 / 方向键都按不动）
      if (MAC_VK[ev.code] !== undefined) {
        heldKeys.add(ev.code);
        if (await macKeyPress(ev.code, true)) break;
        heldKeys.delete(ev.code);
      }
      const key = mapKey(ev.code);
      if (key) { heldKeys.add(ev.code); await keyboard.pressKey(key); }
      else if (ev.text && ev.text.length === 1) await (process.platform === 'darwin' ? typeText(ev.text) : keyboard.type(ev.text));
      break;
    }
    case 'keyUp': {
      heldKeys.delete(ev.code);
      if (MAC_VK[ev.code] !== undefined && await macKeyPress(ev.code, false)) break;
      const key = mapKey(ev.code);
      if (key) await keyboard.releaseKey(key);
      break;
    }
    case 'type':
      if (ev.text) await typeText(ev.text);
      break;
  }
}

// ---------- 剪贴板同步（文字 / 图片 / 复制的文件）：支持跨机 Ctrl+V 直接粘贴 ----------
const CLIP_DIR = path.join(DATA_DIR, 'clip');
const CLIP_LIMITS = { image: 8 * 1024 * 1024, files: 8, fileBytes: 12 * 1024 * 1024, total: 24 * 1024 * 1024, text: 200000 };
let clipSelfSetAt = 0;        // 本机刚被程序写入剪贴板的时间
let clipSelfSig = '';         // 程序写入内容的签名（内容相同不再回环同步）
let clipSelfTimer = null;
const clipStatus = { lastApplied: null, lastRead: null, lastSent: null };
const b64Bytes = s => Math.floor(String(s || '').length * 3 / 4);
function markClipSelfSet(sig = '') {
  clipSelfSetAt = nowMs();
  clipSelfSig = sig || '';
  if (clipSelfTimer) clearTimeout(clipSelfTimer);
  clipSelfTimer = setTimeout(() => { clipSelfSig = ''; clipSelfTimer = null; }, 5000);
  try { clipSelfTimer.unref?.(); } catch {}
}
function clipSuppressed() { return nowMs() - clipSelfSetAt < 2200; }
function clipSummary(p) {
  if (!p || p.kind === 'none') return null;
  const out = { kind: p.kind, at: nowMs() };
  if (p.kind === 'text') { out.length = (p.text || '').length; out.preview = String(p.text || '').slice(0, 40); }
  else if (p.kind === 'image') { out.mime = p.mime || 'image/png'; out.bytes = b64Bytes(p.data); }
  else if (p.kind === 'files') { out.count = (p.files || []).length; out.names = (p.files || []).map(f => f.name); out.bytes = (p.files || []).reduce((s, f) => s + b64Bytes(f.data), 0); }
  else if (p.kind === 'toolarge') out.reason = p.reason || '内容过大';
  return out;
}
function normalizeClipPayload(raw) {
  const m = raw || {};
  const kind = String(m.kind || (Array.isArray(m.files) || m.files ? 'files' : m.data ? 'image' : m.text ? 'text' : 'none'));
  if (kind === 'text') {
    const text = String(m.text ?? '');
    return text ? { kind: 'text', text: text.slice(0, CLIP_LIMITS.text) } : { kind: 'none' };
  }
  if (kind === 'image') {
    const data = String(m.data || '');
    if (!data) return { kind: 'none' };
    if (b64Bytes(data) > CLIP_LIMITS.image) return { kind: 'toolarge', reason: '图片超过 8MB' };
    return { kind: 'image', mime: String(m.mime || 'image/png').slice(0, 40), data };
  }
  if (kind === 'files') {
    const list = Array.isArray(m.files) ? m.files : m.files ? [m.files] : [];
    let total = 0;
    const out = [];
    for (const f of list.slice(0, CLIP_LIMITS.files)) {
      const data = String(f?.data || '');
      if (!data) continue;
      const bytes = b64Bytes(data);
      if (bytes > CLIP_LIMITS.fileBytes) return { kind: 'toolarge', reason: '单个文件超过 12MB' };
      total += bytes;
      if (total > CLIP_LIMITS.total) return { kind: 'toolarge', reason: '文件合计超过 24MB' };
      out.push({ name: String(f.name || 'file').slice(0, 200), data });
    }
    return out.length ? { kind: 'files', files: out } : { kind: 'none' };
  }
  return { kind: 'none' };
}
function filesFromPaths(paths) {
  const files = []; let total = 0;
  for (const raw of paths.slice(0, CLIP_LIMITS.files)) {
    try {
      const st = fs.statSync(raw);
      if (!st.isFile()) continue;
      if (st.size > CLIP_LIMITS.fileBytes) return { kind: 'toolarge', reason: `文件 ${path.basename(raw)} 超过 12MB` };
      if (total + st.size > CLIP_LIMITS.total) return { kind: 'toolarge', reason: '文件合计超过 24MB' };
      const b = fs.readFileSync(raw);
      total += b.length;
      files.push({ name: path.basename(raw), data: b.toString('base64') });
    } catch {}
  }
  return files.length ? { kind: 'files', files } : { kind: 'none' };
}
function materializeClipFiles(files) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const batch = path.join(CLIP_DIR, `${stamp}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(batch, { recursive: true });
  const paths = [];
  for (const f of files) {
    const p = path.join(batch, safeName(f.name));
    fs.writeFileSync(p, Buffer.from(String(f.data || ''), 'base64'));
    paths.push(p);
  }
  try {
    const dirs = fs.readdirSync(CLIP_DIR).map(n => path.join(CLIP_DIR, n)).filter(x => { try { return fs.statSync(x).isDirectory(); } catch { return false; } });
    dirs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const old of dirs.slice(30)) { try { fs.rmSync(old, { recursive: true, force: true }); } catch {} }
  } catch {}
  return paths;
}
function runPsEncoded(script, { env, timeoutMs = 15000, input } = {}) {
  return new Promise((resolve, reject) => {
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', enc], { windowsHide: true, env: env ? { ...process.env, ...env } : process.env });
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('PowerShell 超时')); }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error((err || `PowerShell exit ${code}`).trim().slice(0, 160)));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? '' : input, 'utf8');
  });
}

const WIN_CLIP_READ = `
$ErrorActionPreference='SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$r=@{kind='none'}
$files=[System.Windows.Forms.Clipboard]::GetFileDropList()
if($files -and $files.Count -gt 0){
  $arr=New-Object System.Collections.ArrayList
  $tot=0; $too=$false
  foreach($f in $files){
    if($arr.Count -ge 8){ $too=$true; break }
    if(-not (Test-Path -LiteralPath $f -PathType Leaf)){ continue }
    $fi=Get-Item -LiteralPath $f
    if($fi.Length -gt 12MB -or ($tot + $fi.Length) -gt 24MB){ $too=$true; continue }
    $b=[IO.File]::ReadAllBytes($f); $tot += $b.Length
    [void]$arr.Add(@{name=$fi.Name; data=[Convert]::ToBase64String($b)})
  }
  if($arr.Count -gt 0){ $r=@{kind='files'; files=@($arr.ToArray())} }
  elseif($too){ $r=@{kind='toolarge'; reason='文件过大（单个上限 12MB，合计上限 24MB）'} }
} elseif([System.Windows.Forms.Clipboard]::ContainsImage()){
  $img=[System.Windows.Forms.Clipboard]::GetImage()
  if($img){
    $ms=New-Object IO.MemoryStream
    $img.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png)
    $b=$ms.ToArray()
    if($b.Length -gt 8MB){ $r=@{kind='toolarge'; reason='图片超过 8MB'} }
    else { $r=@{kind='image'; mime='image/png'; data=[Convert]::ToBase64String($b)} }
  }
} else {
  $t=[System.Windows.Forms.Clipboard]::GetText()
  if($t){ $r=@{kind='text'; text=$t} }
}
[Console]::OutputEncoding=[Text.Encoding]::UTF8
[Console]::Out.Write(($r | ConvertTo-Json -Compress -Depth 6))
`;
const WIN_CLIP_WRITE = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$j=[IO.File]::ReadAllText($env:RF_CLIP_FILE, [Text.Encoding]::UTF8) | ConvertFrom-Json
if($j.kind -eq 'image'){
  $b=[Convert]::FromBase64String([string]$j.data)
  $ms=New-Object IO.MemoryStream(,$b)
  $img=[System.Drawing.Image]::FromStream($ms)
  $do=New-Object System.Windows.Forms.DataObject
  $do.SetImage($img)
  try { $do.SetData('PNG', $false, (New-Object IO.MemoryStream(,$b))) } catch {}
  [System.Windows.Forms.Clipboard]::SetDataObject($do, $true)
} elseif($j.kind -eq 'files'){
  # 只写 CF_HDROP（与资源管理器 Ctrl+C 复制文件一致）：
  # 不能再写 CF_UNICODETEXT / CF_TEXT，否则微信等聊天窗口会优先粘贴路径文字而不是文件卡片
  $sc=New-Object System.Collections.Specialized.StringCollection
  foreach($p in @($j.paths)){ [void]$sc.Add([string]$p) }
  $do=New-Object System.Windows.Forms.DataObject
  $do.SetFileDropList($sc)
  [System.Windows.Forms.Clipboard]::SetDataObject($do, $true)
} else {
  [System.Windows.Forms.Clipboard]::SetText([string]$j.text)
}
`;
const WIN_CLIP_WATCH = `
$ErrorActionPreference='SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace RFW -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();'
function Read-RfClip {
  $r=@{kind='none'}
  $files=[System.Windows.Forms.Clipboard]::GetFileDropList()
  if($files -and $files.Count -gt 0){
    $arr=New-Object System.Collections.ArrayList
    $tot=0; $too=$false
    foreach($f in $files){
      if($arr.Count -ge 8){ $too=$true; break }
      if(-not (Test-Path -LiteralPath $f -PathType Leaf)){ continue }
      $fi=Get-Item -LiteralPath $f
      if($fi.Length -gt 12MB -or ($tot + $fi.Length) -gt 24MB){ $too=$true; continue }
      $bb=[IO.File]::ReadAllBytes($f); $tot += $bb.Length
      [void]$arr.Add(@{name=$fi.Name; data=[Convert]::ToBase64String($bb)})
    }
    if($arr.Count -gt 0){ $r=@{kind='files'; files=@($arr.ToArray())} }
    elseif($too){ $r=@{kind='toolarge'; reason='文件过大'} }
  } elseif([System.Windows.Forms.Clipboard]::ContainsImage()){
    $img=[System.Windows.Forms.Clipboard]::GetImage()
    if($img){
      $ms=New-Object IO.MemoryStream
      $img.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png)
      $bb=$ms.ToArray()
      if($bb.Length -gt 8MB){ $r=@{kind='toolarge'; reason='图片超过 8MB'} }
      else { $r=@{kind='image'; mime='image/png'; data=[Convert]::ToBase64String($bb)} }
    }
  } else {
    $t=[System.Windows.Forms.Clipboard]::GetText()
    if($t){ $r=@{kind='text'; text=$t} }
  }
  return $r
}
$last=[uint32][RFW.U]::GetClipboardSequenceNumber()
[Console]::OutputEncoding=[Text.Encoding]::UTF8
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
while($true){
  try {
    $seq=[RFW.U]::GetClipboardSequenceNumber()
    if($seq -ne $last){
      $last=$seq
      $r=Read-RfClip
      if($r.kind -ne 'none'){
        $j=$r | ConvertTo-Json -Compress -Depth 6
        [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($j)))
        [Console]::Out.Flush()
      }
    }
  } catch {}
  Start-Sleep -Milliseconds 250
}
`;
const MAC_CLIP_READ = `
ObjC.import('AppKit');
var pb = $.NSPasteboard.generalPasteboard;
var types = [];
try { if (pb.types) types = ObjC.deepUnwrap(pb.types); } catch (e) {}
var out = { kind: 'none' };
try {
  var items = pb.pasteboardItems;
  if (items && items.count) {
    var paths = [];
    for (var i = 0; i < items.count && paths.length < 8; i++) {
      var u = items.objectAtIndex(i).stringForType('public.file-url');
      if (u && u.js) { try { var p = $.NSURL.URLWithString(u.js).path; if (p && p.js) paths.push(p.js); } catch (e2) {} }
    }
    if (paths.length) out = { kind: 'files', paths: paths };
  }
} catch (e) {}
function b64Of(d) { try { if (!d) return ''; var s = d.base64EncodedStringWithOptions(0); return s && s.js ? s.js : ''; } catch (e) { return ''; } }
if (out.kind === 'none') {
  var img = '';
  try { if (types.indexOf('public.png') >= 0) img = b64Of(pb.dataForType('public.png')); } catch (e) {}
  if (!img) { try { if (types.indexOf('public.tiff') >= 0) { var tt = pb.dataForType('public.tiff'); if (tt) { var rep = $.NSBitmapImageRep.imageRepWithData(tt); if (rep) img = b64Of(rep.representationUsingTypeProperties(4, $({}))); } } } catch (e) {} }
  if (img) out = { kind: 'image', mime: 'image/png', data: img };
}
if (out.kind === 'none') {
  try { var st = pb.stringForType('public.utf8-plain-text'); if (st && st.js) out = { kind: 'text', text: st.js }; } catch (e) {}
}
JSON.stringify(out);
`;
const asEsc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

async function winReadClipboard() {
  const out = await runPsEncoded(WIN_CLIP_READ, { timeoutMs: 15000 });
  const s = (out || '').trim();
  if (!s) return { kind: 'none' };
  return JSON.parse(s);
}
async function winWriteClipboard(p) {
  let payload;
  if (p.kind === 'files') payload = { kind: 'files', paths: materializeClipFiles(p.files) };
  else if (p.kind === 'image') payload = { kind: 'image', data: p.data };
  else payload = { kind: 'text', text: p.text };
  const tmp = path.join(os.tmpdir(), `rf-clip-${crypto.randomBytes(6).toString('hex')}.json`);
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
  try { await runPsEncoded(WIN_CLIP_WRITE, { env: { RF_CLIP_FILE: tmp }, timeoutMs: 15000 }); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
  return payload;
}
async function macReadClipboard() {
  const out = await runCmdOut('osascript', ['-l', 'JavaScript', '-e', MAC_CLIP_READ], 8000);
  let r; try { r = JSON.parse((out || '').trim() || '{}'); } catch { return { kind: 'none' }; }
  if (r.kind === 'files' && Array.isArray(r.paths)) return filesFromPaths(r.paths);
  return r;
}
async function macWriteClipboard(p) {
  if (p.kind === 'image') {
    const tmp = path.join(os.tmpdir(), `rf-clip-${crypto.randomBytes(6).toString('hex')}.png`);
    fs.writeFileSync(tmp, Buffer.from(p.data, 'base64'));
    try { await runCmd('osascript', ['-e', `set the clipboard to (read (POSIX file "${asEsc(tmp)}") as «class PNGf»)`]); }
    finally { try { fs.unlinkSync(tmp); } catch {} }
    return;
  }
  if (p.kind === 'files') {
    const paths = materializeClipFiles(p.files);
    const list = paths.map(x => `POSIX file "${asEsc(x)}"`).join(', ');
    await runCmd('osascript', ['-e', `set the clipboard to ${paths.length > 1 ? `{${list}}` : list}`]);
  }
}
async function linuxReadClipboard() {
  const tool = linuxClipboardTool();
  if (!tool) return { kind: 'none' };
  if (tool === 'xclip') {
    try {
      const uris = await runCmdOut('xclip', ['-selection', 'clipboard', '-t', 'text/uri-list', '-o']);
      const paths = String(uris || '').split(/\r?\n/).filter(l => l.startsWith('file://')).map(l => { try { return decodeURIComponent(l.replace(/^file:\/\//, '')); } catch { return ''; } }).filter(Boolean);
      if (paths.length) { const r = filesFromPaths(paths); if (r.kind !== 'none') return r; }
    } catch {}
  }
  try { const t = await getClipboardText(); return t ? { kind: 'text', text: t } : { kind: 'none' }; }
  catch { return { kind: 'none' }; }
}
async function linuxWriteClipboard(p) {
  const tool = linuxClipboardTool();
  if (!tool) throw new Error('未安装 xclip / xsel，Linux 剪贴板不可用（可安装：sudo apt install xclip）');
  if (p.kind === 'image') {
    const tmp = path.join(os.tmpdir(), `rf-clip-${crypto.randomBytes(6).toString('hex')}.png`);
    fs.writeFileSync(tmp, Buffer.from(p.data, 'base64'));
    try {
      if (tool === 'xclip') await runCmd('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-i', tmp]);
      else await runCmd('xsel', ['--clipboard', '--input', '--mimetype', 'image/png', tmp]);
    }
    finally { try { fs.unlinkSync(tmp); } catch {} }
    return;
  }
  if (p.kind === 'files') throw new Error('Linux 版暂不支持文件剪贴板，可改用文件上传');
}

let clipErrLogAt = 0;
async function readLocalClipboard() {
  let p;
  try {
    if (process.platform === 'win32') p = await winReadClipboard();
    else if (process.platform === 'darwin') p = await macReadClipboard();
    else p = await linuxReadClipboard();
  } catch (err) {
    const msg = err.message || String(err);
    if (nowMs() - clipErrLogAt > 15000) { clipErrLogAt = nowMs(); log('读取剪贴板失败: ' + msg); }
    p = { kind: 'none' };
  }
  const norm = normalizeClipPayload(p);
  clipStatus.lastRead = clipSummary(norm);
  return norm;
}
async function applyLocalClipboard(raw) {
  const p = normalizeClipPayload(raw);
  if (p.kind === 'none') return { ok: false, error: '剪贴板内容为空' };
  if (p.kind === 'toolarge') return { ok: false, error: p.reason || '内容过大' };
  const sig = sha(JSON.stringify(p));
  markClipSelfSet(sig);
  try {
    if (p.kind === 'text') await setClipboardText(p.text);
    else if (process.platform === 'win32') await winWriteClipboard(p);
    else if (process.platform === 'darwin') await macWriteClipboard(p);
    else await linuxWriteClipboard(p);
    markClipSelfSet(sig);
    clipStatus.lastApplied = clipSummary(p);
    return { ok: true, kind: p.kind, summary: clipStatus.lastApplied };
  } catch (err) {
    return { ok: false, error: err.message || '写入剪贴板失败' };
  }
}

// 剪贴板变化监听（控制端自动推送 / 被控端自动回传 共用）：mode = 'ctl' | 'tgt' | null
const clipWatch = { mode: null, timer: null, child: null, conn: null, onPayload: null, lastSig: '', ready: false };
function stopClipWatch() {
  if (clipWatch.timer) { clearInterval(clipWatch.timer); clipWatch.timer = null; }
  if (clipWatch.child) { try { clipWatch.child.kill(); } catch {} clipWatch.child = null; }
  clipWatch.mode = null; clipWatch.conn = null; clipWatch.onPayload = null; clipWatch.lastSig = ''; clipWatch.ready = false;
}
function stopClipWatcher() { stopClipWatch(); }
function startClipWatch(mode, onPayload) {
  stopClipWatch();
  clipWatch.mode = mode; clipWatch.onPayload = onPayload;
  const emit = p => {
    if (!clipWatch.onPayload) return;
    const sig = sha(JSON.stringify(p));
    if (sig === clipWatch.lastSig) return;
    clipWatch.lastSig = sig;
    if (sig === clipSelfSig) return;                                   // 程序自己刚写入的同样内容，不再回环
    if (p.kind === 'image' && nowMs() - clipSelfSetAt < 2400) return;  // 图片重编码后字节不同，用短窗口抑制自写回环
    clipWatch.onPayload(p);
  };
  if (process.platform === 'win32') {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(WIN_CLIP_WATCH, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const st = { buf: '' };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      st.buf += chunk;
      let i;
      while ((i = st.buf.indexOf('\n')) >= 0) {
        const line = st.buf.slice(0, i).trim();
        st.buf = st.buf.slice(i + 1);
        if (!line || clipWatch.child !== child) continue;
        if (line === 'ready') { clipWatch.ready = true; continue; }
        let p;
        try { p = JSON.parse(Buffer.from(line, 'base64').toString('utf8')); } catch { continue; }
        p = normalizeClipPayload(p);
        if (p.kind === 'none' || p.kind === 'toolarge') continue;
        emit(p);
      }
    });
    child.on('error', () => {});
    child.on('exit', () => { if (clipWatch.child === child) clipWatch.child = null; });
    clipWatch.child = child;
  } else {
    if (process.platform === 'linux' && !linuxClipboardTool()) { clipWatch.ready = true; return; }
    let primed = false;
    let polling = false;
    const poll = async () => {
      if (polling || clipWatch.mode !== mode) return;
      polling = true;
      try {
        const p = await readLocalClipboard();
        if (clipWatch.mode !== mode) return;
        if (!primed) { primed = true; clipWatch.lastSig = sha(JSON.stringify(p)); clipWatch.ready = true; return; }
        if (p.kind === 'none' || p.kind === 'toolarge') return;
        emit(p);
      } catch {} finally { polling = false; }
    };
    poll();
    clipWatch.timer = setInterval(poll, 650);
    clipWatch.timer.unref();
  }
}
// 被控端：控制端显式订阅 clipSync 后，本机剪贴板变化回传给控制端
function startClipWatcher(conn) {
  startClipWatch('tgt', p => {
    if (clipWatch.conn === conn && !conn.closed) { try { conn.send({ type: 'clip', ...p }); } catch {} }
  });
  clipWatch.conn = conn;
}
// 控制端：自动同步开关打开后，本机剪贴板（文字/图片/文件）变化自动发到被控端
function startCtlClipWatcher() {
  startClipWatch('ctl', p => {
    if (ctl.state !== 'connected' || !ctl.claimed || !ctl.clipAuto) return;
    pushLocalClipboardToTarget(false, p);
  });
}
function stopCtlClipWatcher() { if (clipWatch.mode === 'ctl') stopClipWatch(); }

// ---------- 跨机剪贴板直连（数据通道，不需要远程控制会话） ----------
function clipLinkTargets() {
  return peerList().filter(p => p.online && p.compatible !== false && p.id !== cfg.deviceId && (isGroupMember(p.id) || isTrustedPeer(p.id)));
}
async function clipLinkSend(peerId, msg, code = '') {
  const dl = await fsSvc.getLink(peerId, code, { clip: true });
  const r = await fsSvc.request(dl, msg, 20000);
  if (r && r.error) { const e = new Error(r.error); e.needCode = /连接码/.test(r.error); throw e; }
  return r;
}
function clipPayloadMsg(type, p) { return { type, kind: p.kind, text: p.text, mime: p.mime, data: p.data, files: p.files }; }
async function clipLinkPush(peerId, preloaded, code = '') {
  const p = preloaded || await readLocalClipboard();
  if (p.kind === 'none') throw new Error('本机剪贴板为空（支持文字、图片、复制的文件）');
  if (p.kind === 'toolarge') throw new Error(p.reason || '剪贴板内容过大');
  await clipLinkSend(peerId, clipPayloadMsg('clip_put', p), code);
  clipStatus.lastSent = clipSummary(p);
  return { ok: true, kind: p.kind, summary: clipStatus.lastSent, what: clipWhatText(p) };
}
async function clipLinkPull(peerId, code = '') {
  const r = await clipLinkSend(peerId, { type: 'clip_get' }, code);
  const a = await applyLocalClipboard(r.payload || {});
  if (!a.ok) throw new Error(a.error || '写入本机剪贴板失败');
  return { ok: true, kind: a.kind, summary: a.summary };
}
let clipLinkToastAt = 0;
async function clipLinkPushAll(p) {
  const targets = clipLinkTargets();
  if (!targets.length) return;
  const res = await Promise.allSettled(targets.map(t => clipLinkSend(t.id, clipPayloadMsg('clip_put', p))));
  const okNames = targets.filter((_, i) => res[i].status === 'fulfilled').map(t => t.name);
  if (okNames.length && nowMs() - clipLinkToastAt > 4000) {
    clipLinkToastAt = nowMs();
    toastConsole(`已把${clipWhatText(p)}同步到 ${okNames.join('、')} 的剪贴板，去那边 Ctrl+V / ⌘V 粘贴`);
  }
}
// 自动互通：本机剪贴板变化 → 推给所有已配对在线设备（远程控制会话期间让位给会话级互通）
function syncClipLinkWatcher() {
  const want = cfg.clipLinkAuto !== false && cfg.clipLink !== false;
  if (!want) { if (clipWatch.mode === 'link') stopClipWatch(); return; }
  if (clipWatch.mode) return;
  startClipWatch('link', p => { clipLinkPushAll(p).catch(() => {}); });
}
setTimeout(() => { try { syncClipLinkWatcher(); } catch {} }, 4000);
setInterval(() => { try { syncClipLinkWatcher(); } catch {} }, 20000).unref?.();
let clipPushBusy = false;
let clipPushAgain = false;
function clipWhatText(p) {
  const s = clipSummary(p) || {};
  if (p.kind === 'image') return `图片（${s.bytes >= 1048576 ? (s.bytes / 1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(s.bytes / 1024)) + 'KB'}）`;
  if (p.kind === 'files') return `文件 ${s.count} 个（${s.names.slice(0, 3).join('、')}${s.count > 3 ? '…' : ''}）`;
  return `文本（${(p.text || '').length} 字）`;
}
async function pushLocalClipboardToTarget(manual, preloaded) {
  if (!ctl.claimed || !ctl.link || ctl.link.closed) { if (manual) toastConsole('尚未取得控制权', true); return; }
  if (clipPushBusy) { clipPushAgain = true; return; }   // 正在读/发：结束后再补发一次最新剪贴板
  clipPushBusy = true;
  try {
    const p = preloaded || await readLocalClipboard();
    if (p.kind === 'none') { if (manual) toastConsole('本机剪贴板为空（支持文字、图片、复制的文件）'); return; }
    if (p.kind === 'toolarge') { if (manual) toastConsole('剪贴板内容过大，未发送：' + (p.reason || '超出上限'), true); return; }
    if (!ctl.claimed || !ctl.link || ctl.link.closed) return;
    ctl.clipPendingToast = {
      text: `${manual ? '已发送' : '已同步'}${clipWhatText(p)}到被控端剪贴板，到被控机按 Ctrl+V / ⌘V 即可粘贴`,
      at: nowMs()
    };
    ctlSend({ type: 'clip_to', ...p });
    clipStatus.lastSent = clipSummary(p);
  } catch (err) {
    if (manual) toastConsole('读取本机剪贴板失败：' + (err.message || err), true);
  } finally {
    clipPushBusy = false;
    if (clipPushAgain) { clipPushAgain = false; setTimeout(() => { if (ctl.claimed) pushLocalClipboardToTarget(false); }, 60); }
  }
}

// ---------- 审计账本（只存会话元数据，不存按键内容；不上传） ----------
let auditOpen = null;
function auditStart(control) {
  auditOpen = { ts: new Date().toISOString(), controller: { name: control.name, deviceId: control.deviceId }, path: control.conn.link.path || '', start: control.startedAt };
}
function auditEnd(control, reason, durationMs) {
  if (!auditOpen) return;
  const rec = { ts: auditOpen.ts, controller: auditOpen.controller, path: auditOpen.path, start: auditOpen.start, end: Date.now(), durationMs, reason };
  auditOpen = null;
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.appendFileSync(AUDIT_FILE, JSON.stringify(rec) + '\n'); } catch (err) { console.error('[fleet] audit:', err.message); }
}
function readAudit(limit) {
  try {
    const lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-Math.max(1, Math.min(500, limit || 50))).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  } catch { return []; }
}

// ---------- 控制台消息通道 ----------
const consoleClients = new Set();
function sendConsole(obj) {
  if (!consoleClients.size) return;
  const data = JSON.stringify(obj);
  // 画面帧是「最新覆盖旧帧」语义：浏览器来不及收时干脆跳过，只发最新画面，避免本机也堆出延迟
  const lim = obj.type === 'frame' ? 256 * 1024 : 4 * 1024 * 1024;
  for (const c of consoleClients) if (c.readyState === 1 && c.bufferedAmount < lim) { try { c.send(data); } catch {} }
}
function toastConsole(message, err = false) { sendConsole({ type: 'toast', message, err }); }
function closeConsoleTabs(reason = 'replaced') {
  sendConsole({ type: 'close_tab', reason });
  setTimeout(() => {
    for (const c of consoleClients) { try { c.close(1000, reason); } catch {} }
  }, 220);
}

// ---------- 身份校验与连接限速 ----------
const ipFails = new Map(); // ip/deviceKey → {count, blockedUntil}
function authKeyOf(link) { return link.path === 'relay' ? 'relay:' + link.remoteId : (link.remoteIp || 'unknown'); }
function isBlocked(key) {
  const r = ipFails.get(key);
  if (!r) return false;
  if (r.blockedUntil && nowMs() < r.blockedUntil) return true;
  if (r.blockedUntil && nowMs() >= r.blockedUntil) { ipFails.delete(key); return false; }
  return false;
}
function recordAuthFail(key) {
  const r = ipFails.get(key) || { count: 0, blockedUntil: 0 };
  r.count += 1;
  if (r.count >= 10) { r.blockedUntil = nowMs() + 5 * 60 * 1000; r.count = 0; log(`来源 ${key} 连续验证失败，冷却 5 分钟`); }
  ipFails.set(key, r);
}
function pruneTempCodes() {
  const now = nowMs();
  cfg.tempCodes = cfg.tempCodes.filter(t => t && t.exp > now);
}
function validCodes() {
  pruneTempCodes();
  return [cfg.code, ...cfg.tempCodes.map(t => t.code)];
}
function codeInfo() {
  pruneTempCodes();
  return { code: cfg.code, temp: cfg.tempCodes.map(t => ({ code: t.code, exp: t.exp })) };
}
const AUTH_FAIL_TEXT = '验证失败：连接码错误或已失效';

function isGroupMember(id) { return !!id && groupHasMember(cfg.group, id); }
function isGroupOwner(id) { return !!cfg.group.id && cfg.group.owner === id; }
// 已配对 = 任一方输入过对方连接码完成配对（或被对方信任）；配对是双向的：双方磁盘默认只读互读
function isTrustedPeer(id) { return !!id && (cfg.trustedControllers.includes(id) || cfg.trustedTargets.includes(id)); }
function fsAllowedPeer(id) { return cfg.fileShare !== false && (isGroupMember(id) || isTrustedPeer(id)); }
// 跨机剪贴板：只对已配对/设备群成员开放，与文件共享开关无关
function clipLinkPeerAllowed(id) { return cfg.clipLink !== false && (isGroupMember(id) || isTrustedPeer(id)); }

function addTrustedController(id, how = '远程控制') {
  if (!id || cfg.trustedControllers.includes(id)) return;
  cfg.trustedControllers.push(id);
  if (cfg.trustedControllers.length > 100) cfg.trustedControllers = cfg.trustedControllers.slice(-100);
  saveConfig(cfg);
  log(`新设备配对成功（${how}）: ${id.slice(0, 8)}${cfg.fileShare !== false ? '，已互开只读磁盘' : ''}`);
  broadcastState();
}
function authFailOnce(conn, key, link) {
  conn.authFails = (conn.authFails || 0) + 1;
  recordAuthFail(key);
  link.send({ type: 'auth_ack', ok: false, error: AUTH_FAIL_TEXT });
  if (conn.authFails >= 5) link.close(4003, 'too many attempts');
}

// 数据通道（只允许读文件，不等于远程接管：conn.authed 保持 false）
function grantGroupAuth(conn, msg) {
  conn.groupAuthed = true;
  conn.remoteName = String(msg.name || conn.remoteId.slice(0, 8)).slice(0, 60);
  conn.send({ type: 'auth_ack', ok: true, group: true, deviceId: cfg.deviceId, name: cfg.name, os: os.platform(), arch: os.arch(), version: VERSION });
  try { conn.send({ type: 'group_sync', group: groupSnapshot(cfg.group) }); } catch {}
  if (cfg.fileShare !== false) ensureAutoShares().catch(() => {});
}

function handleAuth(conn, msg) {
  const link = conn.link;
  if (conn.authed) { grantAuth(conn, msg); return; }
  const key = authKeyOf(link);
  if (isBlocked(key)) { link.send({ type: 'auth_ack', ok: false, error: AUTH_FAIL_TEXT }); return; }
  const wantFiles = !!msg.group;
  const code = String(msg.code || '').trim();
  if (cfg.group.id && cfg.group.removed[link.remoteId]) {
    link.send({ type: 'auth_ack', ok: false, error: wantFiles ? '你已被移出设备群' : AUTH_FAIL_TEXT });
    return;
  }
  if (wantFiles) {
    if (fsAllowedPeer(link.remoteId)) { grantGroupAuth(conn, msg); return; }
    if (msg.clip && clipLinkPeerAllowed(link.remoteId)) { grantGroupAuth(conn, msg); return; }
    if (cfg.fileShare === false && (isGroupMember(link.remoteId) || isTrustedPeer(link.remoteId))) {
      link.send({ type: 'auth_ack', ok: false, error: '对方已关闭文件共享（只读）' });
      return;
    }
    if (code && validCodes().includes(code)) {
      ipFails.delete(key);
      addTrustedController(link.remoteId, '文件互读');
      grantGroupAuth(conn, msg);
      return;
    }
    if (code) { authFailOnce(conn, key, link); return; }
    link.send({ type: 'auth_ack', ok: false, needCode: true, error: '需要连接码：请输入对方电脑上显示的 6 位连接码' });
    return;
  }
  if (cfg.blockInbound) { link.send({ type: 'auth_ack', ok: false, error: '对方已禁止远程接管' }); return; }
  if (cfg.allowList.length && !cfg.allowList.includes(link.remoteId)) { link.send({ type: 'auth_ack', ok: false, error: '对方仅允许名单内设备控制' }); return; }
  if (cfg.trustedControllers.includes(link.remoteId)) { grantAuth(conn, msg); return; }
  if (code && validCodes().includes(code)) {
    ipFails.delete(key);
    addTrustedController(link.remoteId, '远程控制');
    grantAuth(conn, msg);
    return;
  }
  if (code) { authFailOnce(conn, key, link); return; }
  link.send({ type: 'auth_ack', ok: false, needCode: true, error: AUTH_FAIL_TEXT });
}
function grantAuth(conn, msg) {
  conn.authed = true;
  conn.remoteName = String(msg.name || conn.remoteId.slice(0, 8)).slice(0, 60);
  conn.link.send({
    type: 'auth_ack', ok: true, deviceId: cfg.deviceId, name: cfg.name,
    os: os.platform(), arch: os.arch(), screen: state.sourceSize, monitors: state.monitors,
    version: VERSION, proto: PROTO, state: state.mode, viewOnly: cfg.viewOnly, relay: cfg.relay,
    idleTimeoutMs: cfg.idleTimeoutMs
  });
}

// ---------- 被控端：连接会话（PeerConn） ----------
const guard = createGuard({ log: m => log(m) });
const updater = createUpdater({
  version: VERSION, dataDir: DATA_DIR, rootDir: path.join(__dirname, '..'), log,
  isIdle: () => state.mode === 'idle' && !state.control,
  getAutoUpdate: () => cfg.autoUpdate !== false,
  getUrl: () => process.env.RF_UPDATE_URL || cfg.updateUrl || DEFAULT_UPDATE_URL,
  onChange: u => { try { sendConsole({ type: 'update', update: u }); } catch {} }
});

function connectKickUrl() { return `http://127.0.0.1:${state.consolePort}/api/control/kick`; }
function createPeerConn(link) {
  const conn = {
    id: crypto.randomUUID(), link, authed: false, groupAuthed: false, authFails: 0, closed: false, queued: false,
    remoteId: link.remoteId, remoteName: '', upload: null, fsHandles: null,
    send(obj) { link.send(obj); }
  };
  link.onMessage = msg => handleConnMessage(conn, msg);
  link.onClose = () => handleConnClose(conn);
  peerConns.add(conn);
  return conn;
}
function handleConnClose(conn) {
  conn.closed = true;
  peerConns.delete(conn);
  conn.upload?.stream?.destroy();
  conn.upload = null;
  try { fsSvc.closeConn(conn); } catch {}
  const qi = state.queue.indexOf(conn);
  if (qi >= 0) { state.queue.splice(qi, 1); broadcastQueue(); }
  if (state.control && state.control.conn === conn) endControl('link-closed');
}
function busyReasonName() {
  return state.control?.name || (state.mode === 'controlling' ? state.controlling?.targetName : '') || '';
}
function broadcastQueue() {
  const current = busyReasonName();
  state.queue.forEach((c, i) => { if (!c.closed) c.send({ type: 'queue', position: i + 1, current }); });
}
// 跨机剪贴板直连（数据通道）：clip_put 写入本机系统剪贴板 / clip_get 读出本机系统剪贴板
function handleClipLinkMessage(conn, msg) {
  if (msg.type !== 'clip_put' && msg.type !== 'clip_get') return false;
  const reply = (ok, extra = {}) => { try { conn.send({ type: msg.type + '_res', req: msg.req, ok, ...extra }); } catch {} };
  if (cfg.clipLink === false) { reply(false, { error: '对方已关闭「跨机剪贴板」' }); return true; }
  if (!(isGroupMember(conn.remoteId) || isTrustedPeer(conn.remoteId))) { reply(false, { error: '尚未配对：请先在任意一端输入对方连接码完成配对' }); return true; }
  if (msg.type === 'clip_put') {
    applyLocalClipboard({ kind: msg.kind, text: msg.text, mime: msg.mime, data: msg.data, files: msg.files })
      .then(r => reply(r.ok, { kind: r.kind, error: r.error }))
      .catch(err => reply(false, { error: err.message || '写入剪贴板失败' }));
  } else {
    readLocalClipboard()
      .then(p => {
        if (p.kind === 'none') return reply(false, { error: '对方剪贴板为空' });
        if (p.kind === 'toolarge') return reply(false, { error: p.reason || '内容过大' });
        reply(true, { payload: p });
      })
      .catch(err => reply(false, { error: err.message || '读取剪贴板失败' }));
  }
  return true;
}
function handleConnMessage(conn, msg) {
  const link = conn.link;
  switch (msg.type) {
    case 'ping': link.send({ type: 'pong' }); return;
    case 'auth': handleAuth(conn, msg); return;
    case 'group_join': handleGroupJoin(conn, msg); return;
    case 'claim': break;
    default: break;
  }
  if (!conn.authed && conn.groupAuthed) {
    if (fsSvc.handleServerMessage(conn, msg)) return;
    if (handleClipLinkMessage(conn, msg)) return;
    if (handleGroupMessage(conn, msg)) return;
    link.send({ type: 'error', message: '不支持的操作' });
    return;
  }
  if (!conn.authed) { link.send({ type: 'error', message: '未通过验证' }); return; }
  switch (msg.type) {
    case 'claim': handleClaim(conn, msg); return;
    case 'subscribe': {
      if (!state.control || state.control.conn !== conn) return;
      if (msg.clipSync !== undefined) {
        // 已在监听且是同一控制端时不重启（否则每次调画质/仅查看都会打断监听）
        if (msg.clipSync) { if (!(clipWatch.mode === 'tgt' && clipWatch.conn === conn)) startClipWatcher(conn); }
        else if (clipWatch.mode === 'tgt' && clipWatch.conn === conn) stopClipWatcher();
      }
      if (msg.viewOnly !== undefined) state.control.reqViewOnly = !!msg.viewOnly;
      state.control.viewOnly = cfg.viewOnly || state.control.reqViewOnly;
      applyRenderConfig({
        active: true, level: msg.level, quality: msg.quality, lockMax: msg.lockMax, auto: msg.auto,
        display: msg.display, fpsScale: msg.fpsScale, reset: msg.reset === true, viewOnly: state.control.viewOnly
      });
      // 回传「实际生效」的仅查看状态：如果被控端本机开了「仅查看模式」，控制端必须立刻知道
      // 关不掉它（需要对方在本机设置里关闭），而不是以为已经关掉、却一直操作不了。
      if (msg.viewOnly !== undefined) {
        conn.send({ type: 'view_only', viewOnly: state.control.viewOnly, local: !!cfg.viewOnly, requested: state.control.reqViewOnly });
      }
      return;
    }
    case 'input': {
      if (!state.control || state.control.conn !== conn) return;
      const ev = msg.event;
      if (!ev || typeof ev.action !== 'string') return;
      const t0 = Number(ev.t0) || 0;
      const now = nowMs();
      state.control.lastInputAt = now;
      if (state.control.viewOnly || cfg.viewOnly) {
        conn.send({ type: 'input_ack', ok: false, viewOnly: true, local: !!cfg.viewOnly, message: cfg.viewOnly ? '对方已在本机开启「仅查看模式」' : '仅查看模式：输入已禁用', t0 });
        return;
      }
      conn.send({ type: 'input_ack', ok: true, t0 });
      enqueueInput(conn, ev);
      return;
    }
    case 'release': {
      if (state.control && state.control.conn === conn) {
        conn.send({ type: 'claim_ack', ok: true, released: true });
        endControl('released-by-controller');
      } else {
        const qi = state.queue.indexOf(conn);
        if (qi >= 0) { state.queue.splice(qi, 1); broadcastQueue(); }
        conn.send({ type: 'claim_ack', ok: true, released: true });
      }
      return;
    }
    case 'clip_to': {
      if (!state.control || state.control.conn !== conn) return;
      const raw = msg.kind ? { kind: msg.kind, text: msg.text, mime: msg.mime, data: msg.data, files: msg.files } : { kind: 'text', text: String(msg.text || '') };
      applyLocalClipboard(raw).then(
        r => {
          if (r.ok) {
            const p = normalizeClipPayload(raw);
            clipWatch.lastSig = sha(JSON.stringify(p));   // 避免把刚同步来的内容再回传
            conn.send({ type: 'clip_ack', ok: true, kind: r.kind });
          } else conn.send({ type: 'clip_ack', ok: false, error: r.error });
        },
        err => conn.send({ type: 'clip_ack', ok: false, error: err.message })
      );
      return;
    }
    case 'file_begin': handleFileBegin(conn, msg); return;
    case 'file_chunk': handleFileChunk(conn, msg); return;
    case 'file_end': handleFileEnd(conn, msg); return;
    case 'file_list': {
      if (!state.control || state.control.conn !== conn) return;
      conn.send({ type: 'files', list: listSharedFiles() });
      return;
    }
    case 'file_get': {
      if (!state.control || state.control.conn !== conn) return;
      sendFileToController(conn, msg);
      return;
    }
    case 'bye': link.close(); return;
  }
}
function handleClaim(conn, msg) {
  if (conn === state.control?.conn) return conn.send({ type: 'claim_ack', ok: true, viewOnly: state.control.viewOnly });
  if (conn.queued) return;
  // 本机正在控制别人（state.mode === 'controlling'）时也不允许被接管，避免 A→B→C 套娃；
  // 请求先排队，等本机结束控制后由 promoteQueue() 自动推进。
  if (state.control || state.mode === 'controlling' || ctl.state !== 'idle') {
    state.queue.push(conn);
    conn.queued = true;
    conn.send({ type: 'claim_ack', ok: false, queued: true, position: state.queue.length, current: busyReasonName() });
    broadcastQueue();
    log(`${conn.remoteName || conn.remoteId.slice(0, 8)} 请求接管：已排队（第 ${state.queue.length} 位）`);
    return;
  }
  grantClaim(conn, msg);
}
function grantClaim(conn, msg) {
  conn.queued = false;
  const q = state.queue.indexOf(conn);
  if (q >= 0) state.queue.splice(q, 1);
  state.mode = 'controlled';
  const control = {
    conn, deviceId: conn.remoteId, name: conn.remoteName || conn.remoteId.slice(0, 8),
    startedAt: nowMs(), lastInputAt: nowMs(),
    reqViewOnly: !!msg.viewOnly, viewOnly: cfg.viewOnly || !!msg.viewOnly, path: conn.link.path
  };
  state.control = control;
  render = { active: false, display: cfg.displayIndex || 0, level: 1, auto: true, lockMax: false, fpsScale: 1, viewOnly: control.viewOnly, reqViewOnly: control.reqViewOnly };
  dropPrefetch(); captureAgain = false; lastStrongInputAt = 0; inputRefreshPending = false;
  Object.assign(capStats, { frames: 0, drops: 0, fpsEma: 0, kbpsEma: 0, encodeMs: 0, captureMs: 0, lastFrameAt: 0, lastAdaptAt: 0, stableSince: nowMs(), cooldownUntil: nowMs() + 1000, slowStreak: 0 });
  auditStart(control);
  const guarded = guard.start({ controllerName: control.name, kickUrl: connectKickUrl(), parentPid: process.pid });
  conn.send({ type: 'claim_ack', ok: true, granted: true, viewOnly: control.viewOnly, monitors: state.monitors, idleTimeoutMs: cfg.idleTimeoutMs, path: control.path, guarded });
  log(`${control.name}（${conn.remoteId.slice(0, 8)}）接管本机，路径: ${control.path}`);
  applyRenderConfig({ active: true, level: 1, lockMax: false, auto: true, display: render.display, viewOnly: control.viewOnly });
  broadcastState();
}
function endControl(reason, opts = {}) {
  const control = state.control;
  if (!control) return;
  const durationMs = nowMs() - control.startedAt;
  state.control = null;
  if (state.mode === 'controlled') state.mode = 'idle';
  stopCapture();
  guard.stop();
  stopClipWatcher();
  releaseAllInputs();
  auditEnd(control, reason, durationMs);
  log(`远程控制结束（${reason}），被控 ${Math.round(durationMs / 1000)}s`);
  const conn = control.conn;
  if (!conn.closed) {
    try { conn.send({ type: 'ended', reason, message: reasonText(reason) }); } catch {}
    try { conn.link.close(1000, reason); } catch {}
  }
  conn.closed = true;
  if (!opts.noPromote) promoteQueue();
  broadcastState();
  try { updater.noteIdle(); } catch {}
}
function promoteQueue() {
  while (state.queue.length) {
    const next = state.queue.shift();
    next.queued = false;
    if (next.closed || next.link.closed) continue;
    log(`队列推进：${next.remoteName || next.remoteId.slice(0, 8)} 接管本机`);
    grantClaim(next, { viewOnly: false });
    return;
  }
}
function localKick(reason = 'kicked-by-local') {
  if (!state.control) return { ok: false, error: '当前没有被控' };
  endControl(reason);
  return { ok: true };
}
function reasonText(reason) {
  switch (reason) {
    case 'released-by-controller': return '已释放控制';
    case 'kicked-by-local': return '被控端已立即断开你的控制';
    case 'idle-timeout': return '长时间无操作，已自动释放控制';
    case 'blocked-by-switch': return '对方开启了「禁止远程接管」，已断开';
    case 'link-closed': return '连接已断开';
    default: return '会话已结束';
  }
}

// ---------- 文件传输（≤50MB，拖拽上传到被控端 received/，下载被控端 share/ 与 received/） ----------
function safeName(name) {
  let n = path.basename(String(name || 'file')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '_').slice(0, 120);
  return n || 'file';
}
function uniquePath(dir, name) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  let p = path.join(dir, name);
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    p = path.join(dir, `${base} (${i})${ext}`);
    if (!fs.existsSync(p)) return p;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}
function listSharedFiles() {
  const out = [];
  for (const [dir, kind] of [[SHARE_DIR, 'share'], [RECV_DIR, 'received']]) {
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        try {
          const st = fs.statSync(path.join(dir, ent.name));
          out.push({ name: ent.name, size: st.size, mtime: st.mtimeMs, dir: kind });
        } catch {}
      }
    } catch {}
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, 200);
}
function handleFileBegin(conn, msg) {
  if (!state.control || state.control.conn !== conn) return;
  conn.upload?.stream?.destroy();
  conn.upload = null;
  const size = Number(msg.size) || 0;
  const id = String(msg.id || '');
  if (!id || size < 0 || size > MAX_FILE) { conn.send({ type: 'file_error', id, error: `文件超过上限 ${Math.round(MAX_FILE / 1024 / 1024)}MB` }); return; }
  const safe = safeName(msg.name);
  const dest = uniquePath(RECV_DIR, safe);
  let stream;
  try { stream = fs.createWriteStream(dest); } catch (err) { conn.send({ type: 'file_error', id, error: err.message }); return; }
  const up = { id, safe, dest, size, received: 0, stream, lastNameSent: 0, done: false };
  conn.upload = up;
  stream.on('error', err => { conn.send({ type: 'file_error', id, error: err.message }); if (conn.upload === up) conn.upload = null; });
  conn.send({ type: 'file_ack', id, ok: true, name: safe });
  if (size === 0) handleFileEnd(conn, { id });
}
function handleFileChunk(conn, msg) {
  const up = conn.upload;
  if (!up || up.id !== msg.id || up.done) return;
  let buf;
  try { buf = Buffer.from(String(msg.data || ''), 'base64'); } catch { return; }
  up.received += buf.length;
  if (up.received > MAX_FILE) { up.stream.destroy(); conn.send({ type: 'file_error', id: up.id, error: '超过大小上限' }); conn.upload = null; return; }
  up.stream.write(buf);
  if (up.received - up.lastNameSent > 512 * 1024 || up.received >= up.size) {
    up.lastNameSent = up.received;
    conn.send({ type: 'file_progress', id: up.id, received: up.received, total: up.size });
  }
}
function handleFileEnd(conn, msg) {
  const up = conn.upload;
  if (!up || up.id !== msg.id || up.done) return;
  up.done = true;
  conn.upload = null;
  const finish = () => {
    conn.send({ type: 'file_done', id: up.id, name: path.basename(up.dest), size: up.received, dir: 'received', fullPath: up.dest });
    log(`已接收文件 ${path.basename(up.dest)}（${Math.round(up.received / 1024)}KB）`);
  };
  up.stream.end(() => { try { finish(); } catch {} });
}
function sendFileToController(conn, msg) {
  const id = String(msg.id || '');
  const name = safeName(msg.name);
  const dir = msg.dir === 'received' ? RECV_DIR : SHARE_DIR;
  const file = path.join(dir, name);
  let st;
  try { st = fs.statSync(file); } catch { conn.send({ type: 'file_error', id, error: '文件不存在或已被移走' }); return; }
  if (!st.isFile()) { conn.send({ type: 'file_error', id, error: '不是文件' }); return; }
  if (st.size > MAX_FILE) { conn.send({ type: 'file_error', id, error: '文件超过 50MB 上限' }); return; }
  let fh;
  try { fh = fs.openSync(file, 'r'); } catch (err) { conn.send({ type: 'file_error', id, error: err.message }); return; }
  let seqNo = 0, offset = 0;
  const CHUNK = 96 * 1024;
  const pump = () => {
    if (conn.closed || conn.link.closed) { try { fs.closeSync(fh); } catch {} return; }
    const buf = Buffer.alloc(Math.min(CHUNK, st.size - offset));
    let n = 0;
    try { if (buf.length) n = fs.readSync(fh, buf, 0, buf.length, offset); } catch { n = 0; }
    if (buf.length && n <= 0) { try { fs.closeSync(fh); } catch {} conn.send({ type: 'file_error', id, error: '读取失败' }); return; }
    const data = n ? buf.subarray(0, n) : Buffer.alloc(0);
    offset += n;
    const last = offset >= st.size;
    conn.send({ type: 'file_data', id, name, seq: ++seqNo, data: data.toString('base64'), last, size: st.size });
    if (last) { try { fs.closeSync(fh); } catch {} return; }
    setTimeout(pump, 8);
  };
  pump();
}

// ---------- 连接（link）抽象：直连 wss 或中继 E2E ----------
function isLanAddr(a) {
  const addr = String(a || '').replace(/^::ffff:/, '');
  if (addr === '127.0.0.1' || addr === '::1') return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(addr);
  if (!m) return false;
  const [a1, a2] = [Number(m[1]), Number(m[2])];
  return a1 === 10 || (a1 === 172 && a2 >= 16 && a2 <= 31) || (a1 === 192 && a2 === 168);
}
function rawSend(ws, obj) { if (ws && ws.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify(obj)); } catch {} } }
function makeDirectLink(ws, remoteId, pathKind) {
  const link = {
    kind: 'direct', path: pathKind || 'direct', remoteId, ws, closed: false, remoteIp: '', onMessage: null, onClose: null,
    send(obj) { if (!link.closed) rawSend(ws, obj); },
    close(code = 1000, reason = '') { if (link.closed) return; link.closed = true; try { ws.close(code, reason); } catch {} },
    handleRaw(msg) { if (link.onMessage) link.onMessage(msg); },
    handleClose() { if (link.closed) return; link.closed = true; const cb = link.onClose; link.onClose = null; if (cb) cb(); }
  };
  ws.on('message', raw => { let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch { return; } if (msg && typeof msg.type === 'string') link.handleRaw(msg); });
  ws.on('close', () => link.handleClose());
  ws.on('error', () => {});
  return link;
}
const relayLinks = new Map(); // sid → link
function makeRelayLink(conn, remoteId, sid, channel) {
  const link = {
    kind: 'relay', path: 'relay', remoteId, sid, channel, closed: false, onMessage: null, onClose: null,
    remoteIp: 'relay:' + remoteId,
    send(obj) {
      if (link.closed) return;
      try { relaySendTo(conn, remoteId, { ...channel.encrypt(obj), sid }, undefined); } catch {}
    },
    close(code = 1000, reason = '') {
      if (link.closed) return;
      link.closed = true;
      relayLinks.delete(sid);
      conn.links?.delete(link);
      const cb = link.onClose; link.onClose = null;
      if (cb) cb();
    },
    // 发送积压 = 本机→中继 的队列 与 中继→对端 的出口队列（由中继 relay_bp 回报）取大者；
    // 只看到自己到中继的 bufferedAmount 会漏掉中继→接收端的排队，导致帧在中继上越堆越多、延迟数秒。
    pendingBytes() {
      const own = conn.ws && typeof conn.ws.bufferedAmount === 'number' ? conn.ws.bufferedAmount : 0;
      const p = conn.bp && conn.bp.get(remoteId);
      const remote = p && nowMs() - p.at < 1500 ? p.bytes : 0;
      return Math.max(own, remote);
    }
  };
  if (!conn.links) conn.links = new Set();
  conn.links.add(link);
  return link;
}

// ---------- 中继（Hub，仅转发密文，不持有会话密钥） ----------
// 中继目录只收录「真正接入本中继的客户端」，不再把客户端的局域网邻居一起广播出去
// （那些邻居并没有接入中继，既连不上，也会在不同网段的设备列表里忽隐忽现）。
// 客户端断线后目录保留 20 秒：网络抖动重连时不至于让所有人的列表闪一下。
const hubClients = new Map(); // nodeId → { ws, nodeId, self, goneAt, senders, bpSenders }
const HUB_CLIENT_GRACE_MS = 20000;
function handleRelaySocket(ws, nodeId) {
  if (!cfg.relay) { rawSend(ws, { type: 'relay_err', fatal: true, error: '该节点未开启中继' }); try { ws.close(4004, 'relay disabled'); } catch {} return; }
  const client = { ws, nodeId, self: null, goneAt: 0, senders: new Map(), bpSenders: new Set() };
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
    if (!m || typeof m.type !== 'string') return;
    switch (m.type) {
      case 'relay_hello': {
        if (m.deviceId !== nodeId) { try { ws.close(4003, 'identity mismatch'); } catch {} return; }
        client.self = m.self && m.self.id === nodeId ? m.self : null;
        client.ws = ws; client.goneAt = 0;
        hubClients.set(nodeId, client);
        rawSend(ws, { type: 'relay_ready', hubId: cfg.deviceId, entries: buildRelaySnapshot() });
        log(`中继: ${String(client.self?.name || nodeId.slice(0, 8))} 已接入`);
        break;
      }
      case 'dir_advert': {
        if (m.self && m.self.id === nodeId) client.self = m.self;
        break;
      }
      case 'relay_to': {
        const target = hubClients.get(String(m.to || ''));
        if (!target || target.goneAt || !target.ws || target.ws.readyState !== WebSocket.OPEN) { rawSend(ws, { type: 'relay_err', nonce: m.nonce, error: 'offline' }); break; }
        rawSend(target.ws, { type: 'relay_from', from: nodeId, payload: m.payload });
        if (target.senders) { target.senders.set(nodeId, nowMs()); if (target.senders.size > 16) for (const [k, t] of target.senders) if (nowMs() - t > 4000) target.senders.delete(k); }
        break;
      }
      case 'ping': rawSend(ws, { type: 'pong' }); break;
    }
  });
  const drop = () => {
    if (hubClients.get(nodeId) !== client) return;
    client.goneAt = nowMs();
    client.ws = null;
    client.bpSenders?.clear?.();
  };
  ws.on('close', drop);
  ws.on('error', () => {});
  ws.on('pong', () => { client.alive = true; });
}
function buildRelaySnapshot() {
  const map = new Map();
  const put = (e) => {
    if (!e || !e.id) return;
    const prev = map.get(e.id) || {};
    const next = { ...prev, ...e, id: e.id, addrs: mergeAddrs(prev.addrs, e.addrs) };
    if (!e.hub && prev.hub) next.hub = prev.hub;
    map.set(e.id, next);
  };
  put({ ...selfEntry(), hub: cfg.deviceId, addrs: ownAddrs().filter(a => a.src !== 'loopback') });
  for (const c of hubClients.values()) {
    if (c.self) put({ ...c.self, hub: cfg.deviceId, addrs: (c.self.addrs || []).filter(a => a.src !== 'loopback') });
  }
  return [...map.values()].map(({ _seen, ...e }) => e);
}
setInterval(() => {
  if (!cfg.relay) return;
  const now = nowMs();
  for (const [id, c] of hubClients) {
    if (c.goneAt && now - c.goneAt > HUB_CLIENT_GRACE_MS) { hubClients.delete(id); log(`中继: ${id.slice(0, 8)} 断开`); }
  }
  if (!hubClients.size) return;
  const data = JSON.stringify({ type: 'dir', hubId: cfg.deviceId, entries: buildRelaySnapshot() });
  for (const c of hubClients.values()) {
    if (c.ws && c.ws.readyState === WebSocket.OPEN && c.ws.bufferedAmount < 512 * 1024) { try { c.ws.send(data); } catch {} }
  }
}, 1500).unref();
// 中继出口背压：只有中继能看见「中继→接收端」的排队；定期把每个节点出口的 bufferedAmount
// 回报给最近给它发过数据的对端，对端据此暂停出帧/降档，避免帧在中继上无限堆积（点击后画面延迟数秒）。
const HUB_BP_TICK_MS = 80;
const HUB_BP_HIGH = 8 * 1024;
function hubBackpressureTick() {
  if (!cfg.relay || !hubClients.size) return;
  const now = nowMs();
  for (const [id, c] of hubClients) {
    if (!c.ws || c.ws.readyState !== WebSocket.OPEN) { c.bpSenders?.clear?.(); continue; }
    const buf = c.ws.bufferedAmount || 0;
    if (buf > HUB_BP_HIGH) {
      for (const [sid, ts] of c.senders || []) {
        if (now - ts > 4000) { c.senders.delete(sid); continue; }
        const s = hubClients.get(sid);
        if (!s || !s.ws || s.ws.readyState !== WebSocket.OPEN || s.goneAt) continue;
        rawSend(s.ws, { type: 'relay_bp', to: id, buffered: buf });
        c.bpSenders.add(sid);
      }
    } else if (c.bpSenders && c.bpSenders.size) {
      for (const sid of c.bpSenders) {
        const s = hubClients.get(sid);
        if (s && s.ws && s.ws.readyState === WebSocket.OPEN) rawSend(s.ws, { type: 'relay_bp', to: id, buffered: 0 });
      }
      c.bpSenders.clear();
    }
  }
}
setInterval(hubBackpressureTick, HUB_BP_TICK_MS).unref();
function closeHubClients() {
  for (const c of hubClients.values()) { try { if (c.ws) { rawSend(c.ws, { type: 'relay_err', fatal: true, error: '中继已关闭' }); c.ws.close(4004, 'relay disabled'); } } catch {} }
  hubClients.clear();
}

// ---------- 中继客户端池 + 端到端加密会话 ----------
const relayPool = new Map();     // hubId → { hubId, ws, ready, pending: Map, links:Set }
const relayDialing = new Map();  // hubId → Promise
const relayHandshakes = new Map(); // sid → { resolve, reject, timer, targetId, conn, eph }
let relayRefreshTimer = null;
let relayDialSeq = 0;

const ADDR_SRC_RANK = { loopback: 0, lan: 0, manual: 1, 'relay-dir': 5 };
function mergeAddrs(a, b) {
  const out = [];
  const byKey = new Map();
  for (const x of [...(a || []), ...(b || [])]) {
    if (!x || !x.host || !x.port) continue;
    const host = String(x.host), port = Number(x.port);
    const key = `${host}:${port}`;
    const cur = byKey.get(key);
    if (cur) {
      // 同一地址有多个来源时保留更强的来源（本地局域网 > 手动 > 中继目录），避免同网段被当成中继地址
      if ((ADDR_SRC_RANK[x.src || ''] ?? 3) < (ADDR_SRC_RANK[cur.src || ''] ?? 3)) cur.src = x.src;
      continue;
    }
    const item = { host, port, src: x.src || 'lan' };
    byKey.set(key, item);
    out.push(item);
  }
  return out;
}
function normalizeAddrs(list) { return mergeAddrs([], Array.isArray(list) ? list : []); }
function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const key of Object.keys(ifs)) {
    for (const ni of ifs[key] || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      out.push(ni.address);
    }
  }
  return out;
}
function ownAddrs() {
  const out = [{ host: '127.0.0.1', port: cfg.port, src: 'loopback' }];
  for (const ip of lanAddresses()) out.push({ host: ip, port: cfg.port, src: 'lan' });
  if (cfg.publicAddr) {
    const [h, p] = cfg.publicAddr.split(':');
    out.push({ host: h, port: Number(p) || cfg.port, src: 'manual' });
  }
  return mergeAddrs([], out);
}
function selfEntry() {
  return {
    id: cfg.deviceId, name: cfg.name, os: os.platform(), arch: os.arch(),
    screen: state.sourceSize, monitors: state.monitors.length, port: cfg.port,
    state: state.mode, version: VERSION, proto: PROTO, relay: !!cfg.relay, relayPort: cfg.port,
    addrs: ownAddrs(), hub: cfg.relay ? cfg.deviceId : state.selfHubHint || undefined
  };
}
function selfAdvert() {
  return { ...selfEntry(), addrs: ownAddrs().filter(a => a.src !== 'loopback') };
}

function relaySendTo(conn, to, payload, nonce) {
  if (!conn || !conn.ws || conn.ws.readyState !== WebSocket.OPEN) throw new Error('中继连接不可用');
  const out = { type: 'relay_to', to, payload };
  if (nonce) out.nonce = nonce;
  conn.ws.send(JSON.stringify(out));
}
function relayCandidates() {
  const map = new Map();
  const add = (id, addrs) => {
    if (!id) return;
    const cur = map.get(id) || { id, addrs: [] };
    cur.addrs = mergeAddrs(cur.addrs, addrs);
    map.set(id, cur);
  };
  if (cfg.relay) add(cfg.deviceId, ownAddrs());
  const now = nowMs();
  for (const e of lanPeers.values()) if (e.relay && now - e.lastSeen < 9000) add(e.id, [{ host: e.host, port: e.relayPort || e.port, src: 'lan' }]);
  for (const e of manualPeers.values()) if (e.relay && e.online) add(e.id, [{ host: e.host, port: e.relayPort || e.port, src: 'manual' }]);
  for (const e of remoteDir.values()) if (e.relay && !isRelayHubInfo(e) && now - (e._seen || 0) < REMOTE_DIR_TTL_MS) add(e.id, normalizeAddrs(e.addrs));
  for (const [id, r] of relayNodes) add(id, r.addrs);
  if (!cfg.relay) map.delete(cfg.deviceId);
  return [...map.values()].filter(c => c.addrs.length).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
function relayNodeAddrs(hubId) {
  const cands = relayCandidates().find(c => c.id === hubId);
  return cands ? cands.addrs : [];
}
function scheduleRelayRefresh(delay = 400) {
  if (relayRefreshTimer) return;
  relayRefreshTimer = setTimeout(() => { relayRefreshTimer = null; refreshPrimaryRelay().catch(() => {}); }, delay);
}
async function refreshPrimaryRelay() {
  const cands = relayCandidates();
  if (!cands.length) { state.primaryHubId = ''; return; }
  const cur = state.primaryHubId && relayPool.get(state.primaryHubId);
  if (cur && cur.ready) return;
  for (const c of cands) {
    try {
      await ensureRelayConn(c.id);
      state.primaryHubId = c.id;
      log(`已接入中继: ${c.id.slice(0, 8)}（主中继）`);
      sendDirAdvertAll();
      return;
    } catch {}
  }
  state.primaryHubId = '';
}
async function dialRelaySocket(hubId) {
  const cands = relayCandidates().find(c => c.id === hubId);
  let addrs = cands ? cands.addrs : [];
  if (hubId === cfg.deviceId) addrs = [...addrs].sort((a, b) => (a.src === 'loopback' ? -1 : 0) - (b.src === 'loopback' ? -1 : 0));
  else addrs = addrs.filter(a => a.src !== 'loopback');
  if (!addrs.length) throw new Error('没有该中继的可用地址');
  let lastErr = null;
  for (const a of addrs) {
    try { return await connectWss(a.host, a.port, '/relay', hubId, 3000); }
    catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('中继不可达');
}
function ensureRelayConn(hubId) {
  const cur = relayPool.get(hubId);
  if (cur && cur.ready && cur.ws && cur.ws.readyState === WebSocket.OPEN) return Promise.resolve(cur);
  if (relayDialing.has(hubId)) return relayDialing.get(hubId);
  const p = (async () => {
    const ws = await dialRelaySocket(hubId);
    const conn = { hubId, ws, ready: false, pending: new Map(), links: new Set(), lastSeenAt: nowMs(), watchdog: null, bp: new Map() };
    await new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('中继握手超时')); } }, 4000);
      const finish = err => {
        if (done) return;
        done = true; clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      ws.on('message', raw => {
        conn.lastSeenAt = nowMs();
        let m; try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
        if (!m || typeof m.type !== 'string') return;
        if (m.type === 'relay_ready') { conn.ready = true; finish(); onRelayConnMessage(conn, m); return; }
        if (m.type === 'relay_err' && m.fatal) { finish(new Error(m.error || '中继不可用')); try { ws.close(); } catch {} return; }
        onRelayConnMessage(conn, m);
      });
      ws.on('close', () => { finish(new Error('中继连接已关闭')); if (conn.ready) handleRelayConnClosed(conn); });
      ws.on('error', () => {});
      // 只注册自己的设备信息；不再把本机看到的局域网邻居塞进中继目录
      rawSend(ws, { type: 'relay_hello', deviceId: cfg.deviceId, self: selfAdvert(), entries: [] });
    });
    // 中继每 1.5 秒广播一次目录，15 秒收不到任何消息视为连接假死，主动断开走重连
    conn.watchdog = setInterval(() => {
      if (!conn.ready) return;
      if (nowMs() - conn.lastSeenAt > 15000) { try { conn.ws.terminate(); } catch { try { conn.ws.close(); } catch {} } }
    }, 4000);
    conn.watchdog.unref?.();
    relayPool.set(hubId, conn);
    return conn;
  })();
  relayDialing.set(hubId, p);
  const clear = () => { if (relayDialing.get(hubId) === p) relayDialing.delete(hubId); };
  p.then(clear, clear);
  return p;
}
function handleRelayConnClosed(conn) {
  if (conn.watchdog) { clearInterval(conn.watchdog); conn.watchdog = null; }
  conn.bp?.clear();
  if (relayPool.get(conn.hubId) === conn) relayPool.delete(conn.hubId);
  if (!relayPool.size) state.selfHubHint = '';
  for (const p of conn.pending.values()) { clearTimeout(p.timer); p.reject(new Error('中继连接中断')); }
  conn.pending.clear();
  for (const link of [...conn.links]) { try { link.close(); } catch {} }
  for (const [tid, t] of [...hubTunnels]) {
    if (t.conn !== conn) continue;
    hubTunnels.delete(tid);
    try { t.close && t.close(1011, 'relay-closed'); } catch {}
  }
  if (state.primaryHubId === conn.hubId) { state.primaryHubId = ''; scheduleRelayRefresh(300); }
}
function onRelayConnMessage(conn, m) {
  switch (m.type) {
    case 'relay_ready':
    case 'dir': handleDirectory(m.entries, conn.hubId); return;
    case 'relay_from': handleRelayFrom(conn, String(m.from || ''), m.payload); return;
    case 'relay_bp': {
      // 中继回报：发往 to 的数据在中继出口还排着 buffered 字节（0 = 已排空）
      if (conn.bp) conn.bp.set(String(m.to || ''), { bytes: Math.max(0, Number(m.buffered) || 0), at: nowMs() });
      return;
    }
    case 'relay_err': {
      if (m.fatal) { log('中继提示: ' + (m.error || '不可用')); return; }
      const p = m.nonce && conn.pending.get(m.nonce);
      if (p) { conn.pending.delete(m.nonce); clearTimeout(p.timer); p.reject(new Error(m.error === 'offline' ? '目标不在该中继' : (m.error || '中继错误'))); }
      return;
    }
  }
}
function sendDirAdvertAll() {
  const msg = JSON.stringify({ type: 'dir_advert', self: selfAdvert(), entries: [] });
  for (const conn of relayPool.values()) if (conn.ready && conn.ws.readyState === WebSocket.OPEN && conn.ws.bufferedAmount < 256 * 1024) { try { conn.ws.send(msg); } catch {} }
}
const REMOTE_DIR_TTL_MS = 30000; // 中继目录项的本地保留时间：短暂断线重连时不至于从设备列表消失
function handleDirectory(entries, hubId) {
  if (!Array.isArray(entries)) return;
  const now = nowMs();
  for (const e of entries) {
    if (!e || !e.id) continue;
    if (e.id === cfg.deviceId) { if (e.hub) state.selfHubHint = e.hub; continue; }
    // 只认真正接入中继的节点（都会带 hub 字段）；老中继可能把某客户端的局域网邻居也塞进目录，这里过滤掉
    if (!e.hub) continue;
    // 经中继目录拿到的地址只是对方的局域网地址（多半与你不在同一网段），标记为 relay-dir，
    // 不再当成“同局域网直连地址”去尝试，避免连接前先卡 2.5 秒超时、也避免误显示成局域网。
    const addrs = normalizeAddrs(e.addrs).map(a => ({ ...a, src: 'relay-dir' }));
    remoteDir.set(e.id, { ...e, addrs, _seen: now });
  }
  for (const [id, e] of remoteDir) if (now - (e._seen || 0) > REMOTE_DIR_TTL_MS) remoteDir.delete(id);
  scheduleRelayRefresh(500);
}
function handleRelayFrom(conn, from, payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.t === 'mtun') {
    // 中继手机网关隧道：只接受来自当前所连中继本身的消息
    if (conn && from === conn.hubId) handleHubTunnel(conn, payload);
    return;
  }
  if (payload.t === 'eo') { handleRelayEo(conn, from, payload); return; }
  if (payload.t === 'eo_ack') {
    const hs = relayHandshakes.get(String(payload.sid || ''));
    if (!hs || hs.conn !== conn) return;
    try {
      const peerEph = importSpki(payload.pub);
      const peerStatic = importSpki(payload.spub);
      if (peerStatic.id !== hs.targetId) throw new Error('目标身份校验失败');
      const shared = deriveInitiatorShared(hs.eph.privateKey, peerEph.der, peerStatic.der, identity.privateKey);
      const channel = createE2EChannel(shared, 'initiator');
      const link = makeRelayLink(conn, from, payload.sid, channel);
      relayLinks.set(payload.sid, link);
      hs.resolve(link);
    } catch (err) { hs.reject(err); }
    return;
  }
  if (payload.t === 'e') {
    const link = relayLinks.get(String(payload.sid || ''));
    if (!link || link.closed) return;
    const msg = link.channel.decrypt(payload);
    if (msg && link.onMessage) link.onMessage(msg);
  }
}
function handleRelayEo(conn, from, payload) {
  try {
    const sid = String(payload.sid || '');
    if (!sid || relayLinks.has(sid)) return;
    const peerStatic = importSpki(payload.spub);
    if (peerStatic.id !== from) return; // 自证身份：静态公钥指纹必须等于来源设备 ID
    const peerEph = importSpki(payload.pub);
    const eph = generateEphemeral();
    const shared = deriveResponderShared(eph.privateKey, peerEph.der, peerStatic.der, identity.privateKey);
    const channel = createE2EChannel(shared, 'responder');
    relaySendTo(conn, from, { t: 'eo_ack', sid, pub: eph.spkiDer.toString('base64'), spub: identity.spkiB64 }, sid);
    const link = makeRelayLink(conn, from, sid, channel);
    relayLinks.set(sid, link);
    createPeerConn(link);
  } catch (err) { log('中继握手失败:', err.message); }
}
function relayHandshakeAsController(conn, targetId) {
  return new Promise((resolve, reject) => {
    const sid = crypto.randomBytes(9).toString('hex');
    const eph = generateEphemeral();
    const timer = setTimeout(() => { relayHandshakes.delete(sid); conn.pending.delete(sid); reject(new Error('目标无响应')); }, 6000);
    conn.pending.set(sid, { timer, reject: err => { clearTimeout(timer); relayHandshakes.delete(sid); reject(err); } });
    relayHandshakes.set(sid, {
      conn, eph, targetId,
      resolve: link => { clearTimeout(timer); conn.pending.delete(sid); relayHandshakes.delete(sid); resolve(link); },
      reject: err => { clearTimeout(timer); conn.pending.delete(sid); relayHandshakes.delete(sid); reject(err); }
    });
    try { relaySendTo(conn, targetId, { t: 'eo', sid, pub: eph.spkiDer.toString('base64'), spub: identity.spkiB64 }, sid); }
    catch (err) { clearTimeout(timer); relayHandshakes.delete(sid); conn.pending.delete(sid); reject(err); }
  });
}
async function relayDial(target) {
  const hubs = [];
  const push = id => { if (id && !hubs.includes(id)) hubs.push(id); };
  push(target.hub || target.selfHub);
  for (const c of relayCandidates()) push(c.id);
  if (!hubs.length) throw new Error('无可用路径（无中继节点）');
  let lastErr = null;
  for (const hubId of hubs) {
    let conn;
    try { conn = await ensureRelayConn(hubId); } catch (err) { lastErr = err; continue; }
    try { return await relayHandshakeAsController(conn, target.id); }
    catch (err) { lastErr = err; }
  }
  throw new Error('无可用路径（无中继节点可用：' + (lastErr ? lastErr.message : '目标不在线') + '）');
}

// ---------- wss 客户端（TOFU：设备 ID = 证书公钥指纹，握手后强校验） ----------
function connectWss(host, port, urlPath, expectedId, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let sock = null;
    let ws = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) { try { ws?.close(); } catch {} try { sock?.destroy(); } catch {} reject(err); }
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('连接超时')), timeoutMs);
    try {
      sock = tls.connect({
        host, port, servername: 'rf.local', rejectUnauthorized: false,
        key: identity.privateKeyPem, cert: identity.certPem, timeout: timeoutMs
      });
    } catch (err) { finish(err); return; }
    sock.on('error', err => finish(new Error(err.code === 'ECONNREFUSED' ? '连接被拒绝' : (err.message || 'TLS 错误'))));
    sock.on('timeout', () => finish(new Error('连接超时')));
    sock.once('secureConnect', () => {
      try {
        const peerId = idFromCert(sock.getPeerCertificate(true));
        if (!peerId) return finish(new Error('对端未提供证书'));
        if (expectedId && peerId !== expectedId) return finish(new Error('对端身份指纹不匹配'));
        ws = new WebSocket(`wss://${host}:${port}${urlPath}`, { createConnection: () => sock, handshakeTimeout: timeoutMs, perMessageDeflate: false });
      } catch (err) { return finish(err); }
      ws.once('open', () => finish(null, ws));
      ws.once('error', err => finish(new Error(err.message || '连接失败')));
      ws.on('error', () => {});
    });
  });
}
function httpsGetJson(host, port, urlPath, timeoutMs = 1800) {
  return new Promise((resolve, reject) => {
    const started = nowMs();
    const req = https.request({
      host, port, path: urlPath, method: 'GET', agent: false,
      key: identity.privateKeyPem, cert: identity.certPem, rejectUnauthorized: false, servername: 'rf.local', timeout: timeoutMs
    }, res => {
      let data = '';
      let peerId = null;
      try { peerId = idFromCert(res.socket.getPeerCertificate(true)); } catch {}
      res.setEncoding('utf8');
      res.on('data', c => { data += c; if (data.length > 300000) req.destroy(new Error('响应过大')); });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (!peerId) return reject(new Error('对端证书无效'));
          if (json.deviceId && peerId !== json.deviceId) return reject(new Error('对端身份不一致'));
          resolve({ json, latency: nowMs() - started });
        } catch (err) { reject(err); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', reject);
    req.end();
  });
}

// ---------- 局域网发现 / 手动设备 / 目录 ----------
const lanPeers = new Map();   // id → 最近一次 UDP 广播
const manualPeers = new Map(); // "host:port" → peer
const remoteDir = new Map();  // id → 经中继同步来的目录项
const relayNodes = new Map(); // id → { id, addrs }
const DISC_PORT = Number(process.env.RF_DISCOVERY_PORT || 17601);
const LAN_TTL_MS = 9000;

function beaconPayload() {
  return JSON.stringify({
    t: 'rf-beacon', id: cfg.deviceId, name: cfg.name, os: os.platform(), arch: os.arch(),
    screen: state.sourceSize, port: cfg.port, state: state.mode, version: VERSION, proto: PROTO,
    relay: !!cfg.relay, relayPort: cfg.port
  });
}
function broadcastTargets() {
  const list = new Set(['255.255.255.255']);
  const ifs = os.networkInterfaces();
  for (const key of Object.keys(ifs)) {
    for (const ni of ifs[key] || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      const ip = ni.address.split('.').map(Number);
      const mask = ni.netmask.split('.').map(Number);
      if (ip.length !== 4 || mask.length !== 4) continue;
      list.add(ip.map((v, i) => ((v & mask[i]) | (~mask[i] & 255)) & 255).join('.'));
    }
  }
  return [...list];
}
let udp = null;
const udpReplyAt = new Map();
try {
  udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  udp.on('error', err => log('UDP 错误（局域网发现不可用，可用手动添加或中继）:', err.message));
  udp.on('message', (buf, rinfo) => {
    let msg = null;
    try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!msg || msg.t !== 'rf-beacon' || !msg.id || msg.id === cfg.deviceId) return;
    // 单播回一个 beacon：WSL2 虚拟网卡收不到 Windows 侧的局域网广播，靠回包才能双向发现
    if (nowMs() - (udpReplyAt.get(msg.id) || 0) > 3000) {
      udpReplyAt.set(msg.id, nowMs());
      try { udp.send(beaconPayload(), rinfo.port, rinfo.address, () => {}); } catch {}
    }
    const prev = lanPeers.get(msg.id);
    lanPeers.set(msg.id, {
      id: String(msg.id), name: String(msg.name || msg.id), os: String(msg.os || ''), arch: String(msg.arch || ''),
      screen: msg.screen || { width: 0, height: 0 }, host: rinfo.address, port: Number(msg.port) || 17600,
      state: msg.state || 'idle', version: msg.version || '', proto: Number(msg.proto) || 0, relay: !!msg.relay, relayPort: Number(msg.relayPort) || Number(msg.port) || 17600,
      lastSeen: nowMs(), latency: prev?.latency || 0, monitors: prev?.monitors || 0
    });
    if (!prev) log(`发现设备: ${msg.name} (${rinfo.address}:${msg.port})${msg.relay ? ' [可中继]' : ''}`);
  });
  udp.bind(DISC_PORT, () => { try { udp.setBroadcast(true); } catch {} log(`局域网发现监听 UDP ${DISC_PORT}`); });
} catch (err) { log('UDP 初始化失败:', err.message); udp = null; }
let wslGateway = '';
if (isWsl()) {
  try {
    const dns = fs.readFileSync('/etc/resolv.conf', 'utf8');
    const m = dns.match(/nameserver\s+(\d+\.\d+\.\d+\.\d+)/);
    if (m) wslGateway = m[1];
  } catch {}
}
function sendBeacon() {
  if (!udp) return;
  const data = Buffer.from(beaconPayload(), 'utf8');
  for (const addr of broadcastTargets()) udp.send(data, DISC_PORT, addr, () => {});
  // WSL2 广播出不去虚拟网卡，额外向 Windows 宿主网关单播
  if (wslGateway) udp.send(data, DISC_PORT, wslGateway, () => {});
}
function cleanupLan() {
  const now = nowMs();
  for (const [id, p] of lanPeers) {
    if (now - p.lastSeen > LAN_TTL_MS * 4) { lanPeers.delete(id); continue; }
    if (p.relay) relayNodes.set(id, { id, addrs: mergeAddrs(relayNodes.get(id)?.addrs, [{ host: p.host, port: p.relayPort, src: 'lan' }]) });
  }
  for (const [id, e] of remoteDir) if (now - (e._seen || 0) > REMOTE_DIR_TTL_MS) remoteDir.delete(id);
}
const manualLastOk = new Map(); // "host:port" → 最近一次成功探测时间（单次失败不立刻判离线，避免列表闪烁）
const MANUAL_GRACE_MS = 20000;
async function refreshManualPeers() {
  for (const entry of cfg.manualPeers) {
    const key = `${entry.host}:${entry.port}`;
    try {
      const { json: info, latency } = await httpsGetJson(entry.host, entry.port, '/api/info', 1500);
      if (!info || !info.deviceId || info.deviceId === cfg.deviceId) continue;
      manualLastOk.set(key, nowMs());
      manualPeers.set(key, {
        id: String(info.deviceId), name: String(info.name || entry.host), os: String(info.os || ''), arch: String(info.arch || ''),
        screen: info.screen || { width: 0, height: 0 }, monitors: info.monitors?.length || 0, host: entry.host, port: entry.port,
        state: info.state || 'idle', version: info.version || '', proto: Number(info.proto) || 0, relay: !!info.relay, relayPort: Number(info.relayPort) || entry.port,
        role: String(info.role || ''), hub: info.hub || '', online: true, latency, addrs: [{ host: entry.host, port: entry.port, src: 'manual' }], lastSeen: nowMs()
      });
      if (info.relay) relayNodes.set(String(info.deviceId), { id: String(info.deviceId), addrs: mergeAddrs(relayNodes.get(String(info.deviceId))?.addrs, [{ host: entry.host, port: Number(info.relayPort) || entry.port, src: 'manual' }]) });
    } catch {
      const old = manualPeers.get(key);
      if (old && old.online && nowMs() - (manualLastOk.get(key) || 0) < MANUAL_GRACE_MS) continue;
      manualPeers.set(key, {
        id: old?.id || `manual:${key}`, name: old?.name || entry.host, os: old?.os || '', arch: old?.arch || '',
        screen: old?.screen || { width: 0, height: 0 }, host: entry.host, port: entry.port, state: 'offline',
        version: old?.version || '', proto: old?.proto || 0, relay: !!old?.relay, relayPort: old?.relayPort || entry.port, role: old?.role || '',
        online: false, latency: 0, addrs: [{ host: entry.host, port: entry.port, src: 'manual' }]
      });
    }
  }
  scheduleRelayRefresh(200);
}
async function refreshLanProbing() {
  for (const p of lanPeers.values()) {
    if (nowMs() - p.lastSeen > LAN_TTL_MS) continue;
    try {
      const { json: info, latency } = await httpsGetJson(p.host, p.port, '/api/info', 1000);
      if (info.deviceId !== p.id) continue;
      p.latency = latency; p.state = info.state || p.state; p.name = String(info.name || p.name);
      p.screen = info.screen || p.screen; p.monitors = info.monitors?.length || 0; p.version = info.version || p.version;
      p.proto = Number(info.proto) || p.proto || 0;
      if (info.relay) relayNodes.set(p.id, { id: p.id, addrs: mergeAddrs(relayNodes.get(p.id)?.addrs, [{ host: p.host, port: Number(info.relayPort) || p.port, src: 'lan' }]) });
    } catch {
      p.latency = 0;
    }
  }
}
const phoneService = createPhoneService({
  cfg, saveConfig, log, lanIPv4List, getProto: () => PROTO,
  relayInfo: () => relayPhoneBase(),
  onChange: () => { try { broadcastState(); } catch {} }
});

function peerList() {
  const now = nowMs();
  const map = new Map();
  const upsert = (id, patch, addrs, source) => {
    const cur = map.get(id) || { id, addrs: [], sources: [] };
    const next = { ...cur, ...patch, id };
    if (!patch.hub && cur.hub) next.hub = cur.hub;
    if (!patch.role && cur.role) next.role = cur.role;
    next.addrs = mergeAddrs(cur.addrs, addrs || []);
    if (!cur.sources.includes(source)) next.sources = [...cur.sources, source];
    map.set(id, next);
  };
  // 实时性优先级：手工直连探测 < 局域网实时广播 < 中继实时目录。
  // 切网后旧直连地址会探测失败（online:false），若让它后写覆盖中继目录，就会把仍在线的设备误判成离线/旧系统。
  for (const m of manualPeers.values()) {
    upsert(m.id, {
      name: m.name, os: m.os, arch: m.arch, screen: m.screen, monitors: m.monitors || 0, state: m.state,
      version: m.version, proto: m.proto || 0, relay: m.relay, relayPort: m.relayPort, hub: m.hub || undefined, latency: m.latency || 0,
      role: m.role || undefined, online: !!m.online, lastSeen: m.online ? (m.lastSeen || now) : 0
    }, m.addrs || [{ host: m.host, port: m.port, src: 'manual' }], 'manual');
  }
  for (const p of lanPeers.values()) {
    if (now - p.lastSeen > LAN_TTL_MS) continue;
    upsert(p.id, {
      name: p.name, os: p.os, arch: p.arch, screen: p.screen, monitors: p.monitors || 0, port: p.port, state: p.state,
      version: p.version, proto: p.proto || 0, relay: p.relay, relayPort: p.relayPort, latency: p.latency || 0, online: true
    }, [{ host: p.host, port: p.port, src: 'lan' }], 'lan');
  }
  for (const e of remoteDir.values()) {
    if (now - (e._seen || 0) > REMOTE_DIR_TTL_MS) continue;
    upsert(e.id, { ...e, online: true, _seen: undefined }, normalizeAddrs(e.addrs), 'relay-dir');
  }
  map.delete(cfg.deviceId);
  const manualOnline = new Set([...manualPeers.values()].filter(m => m.online).map(m => m.id));
  const out = [];
  for (const e of map.values()) {
    // 独立中继节点只是转发基础设施，不是可被控制的电脑：不进入设备列表，也不参与版本比较
    if (isRelayHubInfo(e)) continue;
    const paths = {
      lan: e.sources.includes('lan'),
      manual: e.sources.includes('manual') && manualOnline.has(e.id),
      relay: e.sources.includes('relay-dir') || !!(e.hub && relayNodeAddrs(e.hub).length)
    };
    out.push({
      id: e.id, name: e.name || e.id.slice(0, 8), os: e.os || '', arch: e.arch || '', screen: e.screen || { width: 0, height: 0 },
      monitors: e.monitors || 0, state: e.online ? (e.state || 'idle') : 'offline', version: e.version || '', proto: Number(e.proto) || 0,
      relay: !!e.relay, relayPort: e.relayPort || e.port || 17600, hub: e.hub || '',
      online: !!e.online, latency: e.latency || 0, paths, addrs: e.addrs, source: e.sources.join('+'),
      compatible: peerCompatible(e),
      paired: isTrustedPeer(e.id),
      group: isGroupMember(e.id)
    });
  }
  // 手机被控端（Android App 主动连入）作为独立类型的设备列出：不参与版本比较与文件/剪贴板互读
  for (const p of phoneService.peers()) out.push(p);
  out.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  // 网内/已配对设备版本比自己新 → 立即触发更新检查，不用等 10 分钟定时轮询
  try {
    const myBuild = parseBuild(VERSION) || 0;
    for (const p of out) {
      if (!p.online) continue;
      const b = parseBuild(p.version);
      if (b && b > myBuild) { updater.nudge(`${p.name} ${p.version}`); break; }
    }
  } catch {}
  return out;
}

// ---------- 控制端（本机操控别人） ----------
const ctl = {
  state: 'idle',  // idle | connecting | connected | queued | reconnecting
  peer: null, link: null, claimed: false, viewOnly: false, reqViewOnly: false, lockMax: false, display: 0,
  clipSync: cfg.clipAutoSync !== false, clipAuto: cfg.clipAutoSync !== false, clipPendingToast: null,
  path: '', startedAt: 0, lastInputAt: 0, rtt: 0, stats: null, frames: 0, bytes: 0, queuePos: 0,
  monitors: [], targetInfo: null, idleTimeoutMs: cfg.idleTimeoutMs, code: '', authTimer: null,
  leaseTimer: null, reconnect: { active: false, timer: null, deadline: 0, attempts: 0 }, recovering: false
};
function ctlSnapshot() {
  return {
    state: ctl.state, claimed: ctl.claimed, viewOnly: ctl.viewOnly, lockMax: ctl.lockMax, display: ctl.display,
    clipSync: ctl.clipSync, clipAuto: ctl.clipAuto, path: ctl.path, rtt: ctl.rtt, queuePos: ctl.queuePos, frames: ctl.frames,
    stats: ctl.stats, monitors: ctl.monitors || [], idleTimeoutMs: ctl.idleTimeoutMs, startedAt: ctl.startedAt,
    peer: ctl.peer ? { id: ctl.peer.id, name: ctl.peer.name, os: ctl.peer.os, screen: ctl.peer.screen, kind: ctl.peer.kind || '' } : null
  };
}
function emitSession(extra = {}) {
  if (!ctl.peer && ctl.state === 'idle') return;
  sendConsole({
    type: 'session', status: ctl.state, claimed: ctl.claimed, viewOnly: ctl.viewOnly, lockMax: ctl.lockMax,
    display: ctl.display, clipSync: ctl.clipSync, clipAuto: ctl.clipAuto, path: ctl.path, rtt: ctl.rtt, stats: ctl.stats,
    queuePos: ctl.queuePos, monitors: ctl.monitors || [], idleTimeoutMs: ctl.idleTimeoutMs,
    peer: ctl.peer ? { id: ctl.peer.id, name: ctl.peer.name, os: ctl.peer.os, screen: ctl.peer.screen } : null,
    ...extra
  });
}
function clearCtlAuthTimer() { if (ctl.authTimer) { clearTimeout(ctl.authTimer); ctl.authTimer = null; } }
function startLease() {
  clearInterval(ctl.leaseTimer);
  ctl.leaseTimer = setInterval(() => {
    if (state.mode === 'controlling' && ctl.peer) state.controlling.leaseUntil = nowMs() + LEASE_MS;
  }, 2000);
  ctl.leaseTimer.unref();
}
function clearLease() { if (ctl.leaseTimer) { clearInterval(ctl.leaseTimer); ctl.leaseTimer = null; } }
function clearReconnect() {
  ctl.reconnect.active = false;
  if (ctl.reconnect.timer) { clearTimeout(ctl.reconnect.timer); ctl.reconnect.timer = null; }
}
function ctlSend(obj) { if (ctl.link && !ctl.link.closed) ctl.link.send(obj); }

async function controllerConnect(peerId, opts = {}) {
  if (state.mode === 'controlled') return toastConsole('本机正被远程控制，无法反向控制他人', true);
  if (ctl.state !== 'idle') {
    // 本机已经在控制中（电脑端或之前的手机页面发起的会话还在）：把当前会话快照发给请求页让它直接进入，
    // 而不是把新打开的手机 / 标签页当成另一台设备去排队或报错。
    emitSession({ status: ctl.state });
    if (ctl.peer && ctl.peer.id === peerId) return toastConsole('已进入正在进行的控制会话');
    return toastConsole(`本机正在控制「${ctl.peer?.name || '其他设备'}」，已进入该会话；先退出当前会话才能切换目标`);
  }
  const peer = peerList().find(p => p.id === peerId);
  if (!peer) return toastConsole('设备不存在或已离线', true);
  if (!peer.online) return toastConsole('目标设备当前离线', true);
  ctl.peer = peer;
  await beginController(peer, opts);
}
const STATE_TEXT = { idle: '空闲', controlled: '被控中', controlling: '操控中', offline: '离线' };

async function beginController(peer, opts = {}) {
  clearReconnect();
  clearCtlAuthTimer();
  ctl.peer = peer;
  ctl.state = 'connecting'; ctl.claimed = false;
  ctl.viewOnly = !!opts.viewOnly; ctl.reqViewOnly = ctl.viewOnly; ctl.lockMax = false; ctl.display = 0;
  ctl.clipSync = cfg.clipAutoSync !== false; ctl.clipAuto = ctl.clipSync; ctl.clipPendingToast = null;
  stopCtlClipWatcher();
  ctl.path = ''; ctl.rtt = 0; ctl.stats = null; ctl.frames = 0; ctl.bytes = 0; ctl.queuePos = 0;
  ctl.monitors = []; ctl.targetInfo = null; ctl.recovering = false;
  ctl.lastInputAt = nowMs(); ctl.idleTimeoutMs = cfg.idleTimeoutMs;
  ctl.code = opts.code ? String(opts.code).trim() : '';
  state.mode = 'controlling';
  state.controlling = { targetId: peer.id, targetName: peer.name, leaseUntil: nowMs() + LEASE_MS };
  emitSession({ status: 'connecting' });
  broadcastState();
  let link;
  try {
    link = await openPeerLink(peer);
  } catch (err) {
    finishController('connect-failed', err.message || '无法连接到目标设备');
    return;
  }
  if (ctl.state !== 'connecting' || ctl.peer?.id !== peer.id) { try { link.close(); } catch {} return; }
  ctl.link = link; ctl.path = link.path;
  link.onMessage = msg => onControllerMessage(msg);
  link.onClose = () => onControllerLinkClose();
  link.send({ type: 'auth', deviceId: cfg.deviceId, name: cfg.name, code: ctl.code });
  ctl.authTimer = setTimeout(() => {
    if (ctl.state === 'connecting' && ctl.link === link) {
      try { link.close(); } catch {}
      if (!ctl.reconnect.active) finishController('auth-timeout', '目标设备无响应（验证超时）');
    }
  }, 8000);
}
async function openPeerLink(peer) {
  if (peer && peer.kind === 'phone') {
    try { return await phoneService.openLink(peer.id); }
    catch (err) { throw new Error('手机连接失败：' + (err.message || '手机未连接')); }
  }
  const errors = [];
  // 1) 直连（本地局域网发现 / 手动添加）；RF_FORCE_RELAY 仅用于自动化测试模拟“NAT 后无直连”
  // 仅尝试本地发现或手动添加的地址；中继目录带来的对方局域网地址跨网段不可达，直接跳过，避免无谓超时。
  // 同一局域网（有本地 lan 地址）永远先走直连，只有直连失败才回退中继。
  const addrs = process.env.RF_FORCE_RELAY ? [] : (peer.addrs || [])
    .filter(a => a && a.host && a.port && a.src !== 'relay-dir')
    .sort((a, b) => (ADDR_SRC_RANK[a.src || ''] ?? 3) - (ADDR_SRC_RANK[b.src || ''] ?? 3));
  for (const a of addrs) {
    try {
      const ws = await connectWss(a.host, a.port, '/peer', peer.id, 2500);
      const link = makeDirectLink(ws, peer.id, a.src === 'lan' ? 'lan' : 'direct');
      link.remoteIp = a.host;
      return link;
    } catch (err) { errors.push(`${a.host}:${a.port} ${err.message}`); }
  }
  // 2) 中继回退（自动选可达中继；任一节点可当控制端）
  try {
    const link = await relayDial(peer);
    return link;
  } catch (err) { errors.push(err.message); }
  const anyRelay = relayCandidates().length > 0;
  if (!addrs.length && !anyRelay) throw new Error('无可用路径（无中继节点）');
  throw new Error('无法连接到目标设备：' + errors.slice(0, 2).join('；'));
}
function onControllerMessage(msg) {
  switch (msg.type) {
    case 'auth_ack': {
      clearCtlAuthTimer();
      if (!msg.ok) {
        const needCode = !!msg.needCode || /连接码|验证失败/.test(msg.error || '');
        finishController('denied', msg.error || '验证失败', { needCode });
        return;
      }
      if (!cfg.trustedTargets.includes(ctl.peer.id)) {
        cfg.trustedTargets.push(ctl.peer.id);
        if (cfg.trustedTargets.length > 200) cfg.trustedTargets = cfg.trustedTargets.slice(-200);
        saveConfig(cfg);
      }
      ctl.targetInfo = { name: msg.name, os: msg.os, screen: msg.screen, monitors: msg.monitors || [] };
      ctl.monitors = msg.monitors || [];
      ctl.idleTimeoutMs = Number(msg.idleTimeoutMs) || cfg.idleTimeoutMs;
      if (msg.viewOnly) ctl.viewOnly = true;
      sendConsole({ type: 'trusted', peerId: ctl.peer.id, deviceId: msg.deviceId });
      // 发「我请求的」仅查看状态：被控端本机只读设置由它自己决定（claim_ack 会回实际生效值）
      ctlSend({ type: 'claim', viewOnly: ctl.reqViewOnly });
      return;
    }
    case 'claim_ack': {
      if (msg.released) return;
      if (msg.ok) {
        const wasRecovering = ctl.recovering || ctl.reconnect.active;
        ctl.recovering = false;
        clearReconnect();
        ctl.claimed = true; ctl.state = 'connected'; ctl.startedAt = nowMs(); ctl.lastInputAt = nowMs();
        ctl.viewOnly = !!msg.viewOnly; ctl.queuePos = 0;
        if (Array.isArray(msg.monitors) && msg.monitors.length) ctl.monitors = msg.monitors;
        if (Number(msg.idleTimeoutMs)) ctl.idleTimeoutMs = Number(msg.idleTimeoutMs);
        if (ctl.path === 'phone') { ctl.clipAuto = false; ctl.clipSync = false; } // 手机被控端：不启用剪贴板/文件协议
        const startLevel = (wasRecovering || ctl.path === 'relay') ? 0 : 1; // 断线恢复或中继：从低档重起再自动升
        sendToControllerSubscribe({ level: startLevel, reset: true });
        if (ctl.clipAuto) startCtlClipWatcher();   // 默认开启：双向剪贴板自动互通
        startLease();
        emitSession({ status: 'connected', recovered: wasRecovering });
        toastConsole(wasRecovering ? '已重新连接并恢复画面' : '已取得控制权');
        broadcastState();
      } else if (msg.queued) {
        clearReconnect();
        ctl.recovering = false;
        ctl.state = 'queued'; ctl.queuePos = Number(msg.position) || 1;
        emitSession({ status: 'queued', queuePos: ctl.queuePos, current: msg.current || '' });
        toastConsole(`目标正忙，排队中（第 ${ctl.queuePos} 位）`);
        broadcastState();
      } else {
        finishController('denied', msg.reason || '无法接管该设备');
      }
      return;
    }
    case 'queue': {
      ctl.queuePos = Number(msg.position) || 1;
      if (ctl.state === 'queued') emitSession({ status: 'queued', queuePos: ctl.queuePos, current: msg.current || '' });
      return;
    }
    case 'frame': {
      ctl.frames++; ctl.bytes += msg.data ? Math.round(msg.data.length * 0.75) : 0;
      ctl.stats = msg.stats || ctl.stats;
      if (msg.viewOnly && !ctl.viewOnly) { ctl.viewOnly = true; emitSession({ status: ctl.state }); }
      sendConsole({
        type: 'frame', seq: msg.seq, ts: msg.ts, width: msg.width, height: msg.height,
        sourceWidth: msg.sourceWidth, sourceHeight: msg.sourceHeight, display: msg.display,
        viewOnly: msg.viewOnly, stats: msg.stats, data: msg.data, cursor: msg.cursor || null
      });
      return;
    }
    case 'controller_notice': {
      // 被控端对 Mac 专属动作（Dock / 左右滑屏）的结果回执：直接提示给控制台
      if (msg.message) toastConsole(String(msg.message), !!msg.err);
      return;
    }
    case 'text_focus': {
      // 被控端点击后焦点落在文本输入框：转发给控制台，手机端据此自动弹出软键盘
      sendConsole({ type: 'text_focus' });
      return;
    }
    case 'input_ack': {
      if (msg.t0) { const rtt = Math.max(0, nowMs() - msg.t0); ctl.rtt = ctl.rtt ? Math.round(ctl.rtt * 0.8 + rtt * 0.2) : rtt; }
      if (msg.ok === false) {
        if (msg.viewOnly) {
          const was = ctl.viewOnly;
          ctl.viewOnly = true;
          if (!was) emitSession({ status: ctl.state });
          if (msg.local) {
            // 被控端本机开了「仅查看模式」：控制端的开关关不掉它，明确提示需要对方去关
            if (!was || ctl.reqViewOnly === false) {
              if (nowMs() - (ctl.viewOnlyHintAt || 0) > 5000) {
                ctl.viewOnlyHintAt = nowMs();
                toastConsole('对方电脑开启了「仅查看模式」（本机设置），需要对方在其设置里关闭后才能操作', true);
              }
            }
          } else if (!was) toastConsole('对方已开启仅查看模式：只能看，不能操作', true);
        } else if (nowMs() - (onControllerMessage._errAt || 0) > 3000) {
          onControllerMessage._errAt = nowMs();
          toastConsole('被控端输入失败：' + (msg.message || '未知错误'), true);
        }
      }
      return;
    }
    case 'view_only': {
      const nowVO = !!msg.viewOnly;
      const wasVO = ctl.viewOnly;
      ctl.viewOnly = nowVO;
      if (nowVO !== wasVO) emitSession({ status: ctl.state });
      if (msg.fromSetting) {
        toastConsole(nowVO ? '被控端已切换为仅查看模式：只能看，不能操作' : '被控端已允许键鼠操作');
      } else if (msg.local && nowVO && ctl.reqViewOnly === false && nowMs() - (ctl.viewOnlyHintAt || 0) > 5000) {
        ctl.viewOnlyHintAt = nowMs();
        toastConsole('对方电脑开启了「仅查看模式」（本机设置），需要对方在其设置里关闭后才能操作', true);
      }
      return;
    }
    case 'ended':
      finishController(msg.reason || 'ended', msg.message || reasonText(msg.reason));
      return;
    case 'clip': sendConsole({ type: 'clip', kind: msg.kind || 'text', text: msg.text, mime: msg.mime, data: msg.data, files: msg.files }); return;
    case 'clip_ack':
      if (msg.ok === false) {
        ctl.clipPendingToast = null;
        if (nowMs() - (onControllerMessage._clipErrAt || 0) > 2500) {
          onControllerMessage._clipErrAt = nowMs();
          toastConsole('剪贴板同步失败：' + (msg.error || '未知错误'), true);
        }
      } else if (ctl.clipPendingToast) {
        const t = ctl.clipPendingToast; ctl.clipPendingToast = null;
        if (nowMs() - t.at < 15000) toastConsole(t.text);
      }
      return;
    case 'file_ack': case 'file_progress': case 'file_done': case 'file_error': case 'files': case 'file_data': case 'file_cancel':
      sendConsole(msg); return;
    case 'error':
      toastConsole(msg.message || '目标返回错误', true);
      return;
  }
}
function onControllerLinkClose() {
  if (ctl.state === 'idle') return;
  if (ctl.reconnect.active) return; // 正在重连流程中
  clearCtlAuthTimer();
  if (ctl.link) { ctl.link.onMessage = null; ctl.link.onClose = null; }
  ctl.link = null;
  const wasClaimed = ctl.claimed;
  ctl.claimed = false;
  clearLease();
  // 已配对设备：10 秒内自动重连（免码）
  ctl.state = 'reconnecting';
  ctl.reconnect.active = true;
  ctl.reconnect.attempts = 0;
  ctl.reconnect.deadline = nowMs() + 10000;
  emitSession({ status: 'reconnecting', wasClaimed });
  broadcastState();
  const attempt = async () => {
    if (!ctl.reconnect.active || !ctl.peer) return;
    if (nowMs() > ctl.reconnect.deadline) {
      clearReconnect();
      finishController('lost', '与目标设备的连接已断开（10 秒内未能重连）');
      return;
    }
    ctl.reconnect.attempts++;
    const peer = peerList().find(p => p.id === ctl.peer.id) || ctl.peer;
    if (peer.addrs?.length || peer.hub) ctl.peer = { ...ctl.peer, ...peer };
    emitSession({ status: 'reconnecting', attempt: ctl.reconnect.attempts });
    try {
      const link = await openPeerLink(ctl.peer);
      if (!ctl.reconnect.active) { try { link.close(); } catch {} return; }
      ctl.link = link; ctl.path = link.path;
      link.onMessage = msg => onControllerMessage(msg);
      link.onClose = () => onControllerLinkClose();
      ctl.state = 'connecting';
      ctlSend({ type: 'auth', deviceId: cfg.deviceId, name: cfg.name, code: '' });
      ctl.authTimer = setTimeout(() => {
        if (ctl.state === 'connecting' && ctl.link === link) {
          link.onClose = null;
          try { link.close(); } catch {}
          ctl.link = null;
          if (ctl.reconnect.active) { ctl.state = 'reconnecting'; ctl.reconnect.timer = setTimeout(attempt, 800); }
          else finishController('lost', '重连验证超时');
        }
      }, 5000);
    } catch {
      if (ctl.reconnect.active) { ctl.reconnect.timer = setTimeout(attempt, 900); }
    }
  };
  ctl.reconnect.timer = setTimeout(attempt, 500);
}
function sendToControllerSubscribe(patch = {}) {
  if (!ctl.link || ctl.link.closed) return;
  const msg = {
    type: 'subscribe', auto: !ctl.lockMax, lockMax: ctl.lockMax, display: ctl.display,
    viewOnly: ctl.reqViewOnly, clipSync: ctl.clipSync
  };
  const maxLv = ctl.path === 'relay' ? Math.min(RELAY_MAX_LEVEL, LEVELS.length - 1) : LEVELS.length - 1;
  if (ctl.lockMax) msg.level = maxLv;
  Object.assign(msg, patch);
  if (msg.reset) { msg.lockMax = false; msg.auto = !ctl.lockMax; if (ctl.lockMax) msg.level = maxLv; }
  ctl.link.send(msg);
}
function finishController(reason, message, opts = {}) {
  clearCtlAuthTimer();
  clearReconnect();
  clearLease();
  const link = ctl.link;
  ctl.link = null;
  ctl.claimed = false;
  if (link) {
    try { link.onMessage = null; link.onClose = null; link.close(); } catch {}
  }
  const wasActive = ctl.state !== 'idle' || !!ctl.peer;
  const peer = ctl.peer;
  ctl.state = 'idle'; ctl.peer = null; ctl.stats = null; ctl.queuePos = 0; ctl.recovering = false; ctl.monitors = [];
  ctl.clipAuto = cfg.clipAutoSync !== false; ctl.clipSync = ctl.clipAuto; ctl.clipPendingToast = null;
  stopCtlClipWatcher();
  endControllingMode();
  if (!state.control) promoteQueue();
  if (wasActive) {
    sendConsole({ type: 'ended', reason, message: message || reasonText(reason), needCode: !!opts.needCode, peerId: peer?.id || '' });
  }
  broadcastState();
  try { updater.noteIdle(); } catch {}
}
function controllerRelease(reason = 'released-by-user') {
  if (ctl.state === 'idle' && !ctl.peer) return;
  const link = ctl.link;
  if (link && !link.closed) {
    link.onClose = null; link.onMessage = null;
    try { link.send({ type: 'release' }); } catch {}
    setTimeout(() => { try { link.close(); } catch {} }, 60);
  }
  finishController(reason, reasonText(reason));
}
function controllerInput(event) {
  if (ctl.state !== 'connected' || !ctl.claimed || !ctl.link) return;
  if (ctl.viewOnly) return;
  ctl.lastInputAt = nowMs();
  ctl.link.send({ type: 'input', event: { ...event, t0: nowMs() } });
}

// ---------- 设备群（去中心化成员表）+ 共享盘（数据面只读共享） ----------
const peerConns = new Set(); // 所有已建立的 PeerConn（用于撤销成员时即时断开）

function groupLocal() {
  pruneInvites(cfg.group);
  return {
    id: cfg.group.id, name: cfg.group.name, owner: cfg.group.owner, isOwner: cfg.group.owner === cfg.deviceId,
    members: cfg.group.members.map(m => ({ id: m.id, name: m.name, os: m.os, role: m.role, at: m.at, self: m.id === cfg.deviceId })),
    invites: (cfg.group.invites || []).map(i => ({ code: formatInviteCode(i.code), exp: i.exp }))
  };
}

const fsSvc = createFsService({
  cfg, saveConfig, peerList, openPeerLink, log,
  isMember: id => fsAllowedPeer(id),
  onPaired: id => {
    if (!id || cfg.trustedTargets.includes(id)) return;
    cfg.trustedTargets.push(id);
    if (cfg.trustedTargets.length > 200) cfg.trustedTargets = cfg.trustedTargets.slice(-200);
    saveConfig(cfg);
    sendConsole({ type: 'trusted', peerId: id });
    broadcastState();
  },
  onGroupSync: (group, fromId) => { try { handleGroupSnapshot(group, fromId); } catch (err) { log('群同步失败:', err.message); } },
  auditFs: rec => { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.appendFileSync(AUDIT_FILE, JSON.stringify(rec) + '\n'); } catch {} }
});

function evictRemovedPeers() {
  for (const conn of [...peerConns]) {
    if (!conn.authed && conn.groupAuthed && !isGroupMember(conn.remoteId)) {
      try { conn.link.close(4003, 'removed from group'); } catch {}
    }
  }
}

function handleGroupSnapshot(group, fromId) {
  if (!cfg.group.id || !group || group.id !== cfg.group.id) return;
  if (fromId && !isGroupMember(fromId)) return;
  const { changed, group: merged } = mergeGroup(cfg.group, group, cfg.deviceId);
  if (!changed) return;
  const wasMember = isGroupMember(cfg.deviceId);
  cfg.group = sanitizeGroup({ ...merged, invites: cfg.group.invites });
  saveConfig(cfg);
  const stillMember = isGroupMember(cfg.deviceId);
  evictRemovedPeers();
  if (wasMember && !stillMember) log('本机已被移出设备群');
  if (stillMember) setTimeout(() => syncGroupToMembers(fromId), 60);
  broadcastState();
}

// 无中心广播：把成员表快照推给所有在线成员（离线成员下次连上时由 onGroupLink 补发）
function syncGroupToMembers(skipId = '') {
  if (!cfg.group.id) return;
  const snap = groupSnapshot(cfg.group);
  for (const m of cfg.group.members) {
    if (m.id === cfg.deviceId || m.id === skipId) continue;
    fsSvc.getLink(m.id)
      .then(dl => { if (dl.alive && dl.link && !dl.link.closed) dl.link.send({ type: 'group_sync', group: snap }); })
      .catch(() => {});
  }
}

// 新设备凭邀请码入群（连接已由 TLS/中继 E2E 认证为 conn.remoteId）
function handleGroupJoin(conn, msg) {
  const reply = obj => { try { conn.send({ type: 'group_join_ack', ...obj }); } catch {} };
  if (!cfg.group.id) return reply({ ok: false, error: '对方尚未创建设备群' });
  pruneInvites(cfg.group);
  const code = normalizeInviteCode(msg.code);
  const inv = (cfg.group.invites || []).find(i => i.code === code && i.exp > nowMs());
  if (!inv) return reply({ ok: false, error: '邀请码错误或已过期' });
  const id = conn.remoteId;
  if (!id || id === cfg.deviceId) return reply({ ok: false, error: '无效设备' });
  const now = nowMs();
  const name = String(msg.name || conn.remoteId.slice(0, 8)).slice(0, 60);
  delete cfg.group.removed[id];
  cfg.group.members = cfg.group.members.filter(m => m.id !== id);
  cfg.group.members.push({ id, name, os: String(msg.os || '').slice(0, 20), role: inv.role === 'owner' ? 'owner' : 'member', at: now });
  if (!cfg.group.members.some(m => m.id === cfg.deviceId)) {
    cfg.group.members.push({ id: cfg.deviceId, name: cfg.name, os: os.platform(), role: 'owner', at: now });
  }
  saveConfig(cfg);
  conn.groupAuthed = true;
  conn.remoteName = name;
  reply({ ok: true, groupId: cfg.group.id, name: cfg.group.name, owner: cfg.group.owner, group: groupSnapshot(cfg.group) });
  log(`新设备加入设备群「${cfg.group.name}」: ${name}（${id.slice(0, 8)}）`);
  fsSvc.closePeer(id);
  syncGroupToMembers();
  broadcastState();
}

function handleGroupMessage(conn, msg) {
  if (msg.type === 'group_sync') {
    if (cfg.group.id && msg.group && msg.group.id === cfg.group.id && isGroupMember(conn.remoteId)) handleGroupSnapshot(msg.group, conn.remoteId);
    return true;
  }
  if (msg.type === 'group_remove') {
    if (!cfg.group.id || !isGroupOwner(conn.remoteId)) return true;
    const id = String(msg.memberId || '');
    if (!id || id === cfg.deviceId) return true;
    cfg.group.members = cfg.group.members.filter(m => m.id !== id);
    cfg.group.removed[id] = nowMs();
    saveConfig(cfg);
    log(`设备 ${id.slice(0, 8)} 被群主移出设备群`);
    evictRemovedPeers();
    fsSvc.closePeer(id);
    syncGroupToMembers(conn.remoteId);
    broadcastState();
    return true;
  }
  return false;
}

function parseAddr(raw) {
  const s = String(raw || '').trim().replace(/^wss?:\/\//i, '').replace(/\/.*$/, '');
  const m = /^([A-Za-z0-9_.\-]+)(?::(\d{1,5}))?$/.exec(s);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : 17600;
  if (!(port >= 1 && port <= 65535)) return null;
  return { host: m[1], port };
}

async function groupJoinByAddr(addrRaw, codeRaw) {
  const code = normalizeInviteCode(codeRaw);
  if (code.length !== 8) return { ok: false, error: '邀请码为 8 位字母数字' };
  const addr = parseAddr(addrRaw);
  if (!addr) return { ok: false, error: '地址格式应为 IP 或 IP:端口' };
  let info;
  try { ({ json: info } = await httpsGetJson(addr.host, addr.port, '/api/info', 3000)); }
  catch (err) { return { ok: false, error: `无法连接 ${addr.host}:${addr.port}（${err.message || '超时'}）` }; }
  if (!info || !info.deviceId) return { ok: false, error: '目标不是 Remote Fleet 节点' };
  if (info.deviceId === cfg.deviceId) return { ok: false, error: '不能加入自己创建的设备群' };
  let ws;
  try { ws = await connectWss(addr.host, addr.port, '/peer', info.deviceId, 3500); }
  catch (err) { return { ok: false, error: '连接被拒绝：' + (err.message || '无法建立通道') }; }
  const link = makeDirectLink(ws, info.deviceId, 'direct');
  link.remoteIp = addr.host;
  const ack = await new Promise(resolve => {
    const timer = setTimeout(() => resolve({ ok: false, error: '对方无响应（邀请确认超时）' }), 8000);
    link.onMessage = m => { if (m.type === 'group_join_ack') { clearTimeout(timer); resolve(m); } };
    link.onClose = () => { clearTimeout(timer); resolve({ ok: false, error: '连接已断开' }); };
    link.send({ type: 'group_join', code, name: cfg.name, os: os.platform(), member: { id: cfg.deviceId, name: cfg.name } });
  });
  try { link.close(); } catch {}
  if (!ack.ok) return { ok: false, error: ack.error || '加入失败' };
  cfg.group = sanitizeGroup({ id: ack.groupId, name: ack.name, owner: ack.owner, members: ack.group?.members || [], removed: ack.group?.removed || {}, invites: [] });
  if (!cfg.group.id) return { ok: false, error: '对方返回的设备群信息无效' };
  if (!cfg.group.members.some(m => m.id === cfg.deviceId)) {
    cfg.group.members.push({ id: cfg.deviceId, name: cfg.name, os: os.platform(), role: 'member', at: nowMs() });
  }
  if (!cfg.manualPeers.some(x => x.host === addr.host && Number(x.port) === addr.port)) cfg.manualPeers.push({ host: addr.host, port: addr.port });
  saveConfig(cfg);
  log(`已加入设备群「${cfg.group.name}」（成员 ${cfg.group.members.length} 台）`);
  refreshManualPeers().catch(() => {});
  scheduleRelayRefresh(100);
  broadcastState();
  return { ok: true, group: groupLocal() };
}

async function groupAction(body) {
  const action = String(body.action || '');
  if (action === 'create') {
    if (cfg.group.id) return { ok: false, error: '本机已加入设备群（一个设备同一时间只属于一个群）' };
    const name = String(body.name || '').trim().slice(0, 40) || `${cfg.name} 的设备群`;
    cfg.group = { id: newGroupId(), name, owner: cfg.deviceId, members: [{ id: cfg.deviceId, name: cfg.name, os: os.platform(), role: 'owner', at: nowMs() }], removed: {}, invites: [] };
    saveConfig(cfg);
    log(`已创建设备群「${name}」（${cfg.group.id}）`);
    broadcastState();
    return { ok: true, group: groupLocal() };
  }
  if (action === 'invite') {
    if (!cfg.group.id) return { ok: false, error: '请先创建设备群' };
    const mins = Math.max(1, Math.min(1440, Number(body.minutes) || 30));
    pruneInvites(cfg.group);
    let code = '';
    for (let i = 0; i < 20; i++) { code = genInviteCode(); if (!cfg.group.invites.some(x => x.code === code)) break; }
    cfg.group.invites = [...cfg.group.invites.slice(-7), { code, exp: nowMs() + mins * 60000, role: body.role === 'owner' ? 'owner' : 'member' }];
    saveConfig(cfg);
    return { ok: true, code: formatInviteCode(code), exp: cfg.group.invites[cfg.group.invites.length - 1].exp, group: groupLocal() };
  }
  if (action === 'revoke-invite') {
    if (!cfg.group.id) return { ok: false, error: '尚未加入设备群' };
    if (body.code) { const c = normalizeInviteCode(body.code); cfg.group.invites = cfg.group.invites.filter(i => i.code !== c); }
    else cfg.group.invites = [];
    saveConfig(cfg);
    return { ok: true, group: groupLocal() };
  }
  if (action === 'join') return await groupJoinByAddr(body.addr, body.code);
  if (action === 'remove') {
    if (!cfg.group.id) return { ok: false, error: '尚未加入设备群' };
    if (cfg.group.owner !== cfg.deviceId) return { ok: false, error: '只有群主可以移除成员' };
    const id = String(body.memberId || '');
    if (!id || id === cfg.deviceId) return { ok: false, error: '不能移除自己' };
    cfg.group.members = cfg.group.members.filter(m => m.id !== id);
    cfg.group.removed[id] = nowMs();
    saveConfig(cfg);
    log(`已将设备 ${id.slice(0, 8)} 移出设备群`);
    evictRemovedPeers();
    fsSvc.closePeer(id);
    syncGroupToMembers();   // 也发给被移除者：让它知道已被移出
    broadcastState();
    return { ok: true, group: groupLocal() };
  }
  if (action === 'leave') {
    cfg.group = emptyGroup();
    saveConfig(cfg);
    evictRemovedPeers();
    fsSvc.closeAll();
    broadcastState();
    return { ok: true, group: groupLocal() };
  }
  return { ok: false, error: '未知操作' };
}

// ---------- 共享管理（本机对外共享的目录 / 整盘） ----------
function normAllow(allow) {
  const arr = Array.isArray(allow) ? allow.map(String).filter(x => x === '*' || /^[0-9a-f]{32}$/.test(x)) : [];
  return arr.length ? [...new Set(arr)].slice(0, 100) : ['*'];
}
function sharePathExists(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

// 默认把本机所有固定磁盘加入只读共享（被用户取消勾选的记在 hiddenRoots，不再自动加回）
let ensureSharesBusy = null;
async function ensureAutoShares() {
  if (cfg.fileShare === false) return;
  if (ensureSharesBusy) { try { await ensureSharesBusy; } catch {} return; }
  ensureSharesBusy = (async () => {
    let disks = [];
    try { disks = await listDisks(); } catch { disks = []; }
    let changed = false;
    for (const d of disks) {
      const rootLc = String(d.root).toLowerCase();
      if (cfg.hiddenRoots.some(r => String(r).toLowerCase() === rootLc)) continue;
      if (cfg.shares.some(s => String(s.path).toLowerCase() === rootLc || s.id === d.id)) continue;
      if (cfg.shares.length >= 64) break;
      const sh = sanitizeShare({ id: d.id, kind: 'disk', name: d.name, path: d.root, mode: 'ro', allow: ['*'], exclude: [...SHARE_DEFAULT_EXCLUDES], enabled: true, addedAt: nowMs() });
      if (sh) { cfg.shares.push(sh); changed = true; }
    }
    if (changed) { saveConfig(cfg); broadcastState(); }
  })();
  try { await ensureSharesBusy; } finally { ensureSharesBusy = null; }
}

async function sharesPublic() {
  const disks = await listDisks();
  return {
    paused: !!cfg.sharesPaused,
    fileShare: cfg.fileShare !== false,
    shares: (cfg.shares || []).map(s => ({ ...s, exists: sharePathExists(s.path) })),
    disks: disks.map(d => {
      const sh = cfg.shares.find(s => s.id === d.id);
      return { ...d, shared: !!sh, enabled: sh ? sh.enabled !== false : false };
    })
  };
}
async function applySharesAction(body) {
  const action = String(body.action || '');
  try {
    if (action === 'add-dir') {
      const raw = String(body.path || '').trim();
      if (!raw) return { ok: false, error: '请输入要共享的目录' };
      let real;
      try { real = fs.realpathSync(raw); } catch { return { ok: false, error: '目录不存在：' + raw }; }
      let st; try { st = fs.statSync(real); } catch { return { ok: false, error: '目录不可访问' }; }
      if (!st.isDirectory()) return { ok: false, error: '不是目录' };
      if (cfg.shares.some(s => path.resolve(s.path).toLowerCase() === real.toLowerCase())) return { ok: false, error: '该目录已在共享列表中' };
      if (cfg.shares.length >= 64) return { ok: false, error: '共享数量已达上限（64）' };
      const share = sanitizeShare({
        id: 's' + crypto.randomBytes(4).toString('hex'), kind: 'dir', name: String(body.name || '').trim() || path.basename(real) || real,
        path: real, mode: 'ro', allow: normAllow(body.allow), exclude: [], enabled: true, addedAt: nowMs()
      });
      cfg.shares.push(share);
      saveConfig(cfg);
      log(`新增共享目录: ${share.name} → ${real}`);
      broadcastState();
      return { ok: true, share, ...(await sharesPublic()) };
    }
    if (action === 'add-disk') {
      const disks = await listDisks(true);
      let root = String(body.root || '').trim();
      let target = null;
      if (root) target = disks.find(d => d.root.toLowerCase() === root.toLowerCase() || d.id === root || (d.letter && d.letter + ':' === root.toUpperCase()));
      if (!target && body.id) target = disks.find(d => d.id === body.id);
      if (!target) return { ok: false, error: '未找到该固定磁盘（只支持本机固定盘，U 盘/光驱/网络盘不提供整盘共享）' };
      cfg.hiddenRoots = cfg.hiddenRoots.filter(r => String(r).toLowerCase() !== target.root.toLowerCase());
      const exists = cfg.shares.find(s => s.id === target.id);
      if (exists) {
        if (exists.enabled === false) { exists.enabled = true; saveConfig(cfg); broadcastState(); return { ok: true, ...(await sharesPublic()) }; }
        saveConfig(cfg);
        return { ok: true, ...(await sharesPublic()) };
      }
      if (cfg.shares.length >= 64) return { ok: false, error: '共享数量已达上限（64）' };
      const share = sanitizeShare({
        id: diskShareIdFor(target.root), kind: 'disk', name: target.name, path: target.root, mode: 'ro',
        allow: normAllow(body.allow), exclude: [...SHARE_DEFAULT_EXCLUDES], enabled: true, addedAt: nowMs()
      });
      if (cfg.shares.some(s => s.id === share.id)) { saveConfig(cfg); return { ok: true, ...(await sharesPublic()) }; }
      cfg.shares.push(share);
      saveConfig(cfg);
      log(`新增整盘只读共享: ${share.name}（${share.path}）`);
      broadcastState();
      return { ok: true, share, ...(await sharesPublic()) };
    }
    if (action === 'remove') {
      const id = String(body.id || '');
      const idx = cfg.shares.findIndex(s => s.id === id);
      if (idx < 0) return { ok: false, error: '共享不存在' };
      const [removed] = cfg.shares.splice(idx, 1);
      if (removed.kind === 'disk') {
        const rootLc = String(removed.path).toLowerCase();
        if (!cfg.hiddenRoots.some(r => String(r).toLowerCase() === rootLc)) cfg.hiddenRoots.push(removed.path);
      }
      saveConfig(cfg);
      log(`已取消共享: ${removed.name}`);
      broadcastState();
      return { ok: true, ...(await sharesPublic()) };
    }
    if (action === 'update') {
      const s = cfg.shares.find(x => x.id === String(body.id || ''));
      if (!s) return { ok: false, error: '共享不存在' };
      if (body.mode !== undefined && body.mode !== 'ro') return { ok: false, error: '当前版本仅支持只读共享' };
      if (typeof body.name === 'string' && body.name.trim()) s.name = body.name.trim().slice(0, 80);
      if (body.allow !== undefined) s.allow = normAllow(body.allow);
      if (typeof body.enabled === 'boolean') s.enabled = body.enabled;
      if (Array.isArray(body.exclude)) s.exclude = body.exclude.map(String).map(x => x.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean).slice(0, 100);
      saveConfig(cfg);
      broadcastState();
      return { ok: true, ...(await sharesPublic()) };
    }
    if (action === 'pause') {
      cfg.sharesPaused = !!body.paused;
      saveConfig(cfg);
      log(`共享总开关: ${cfg.sharesPaused ? '已暂停全部共享' : '已恢复共享'}`);
      broadcastState();
      return { ok: true, ...(await sharesPublic()) };
    }
    return { ok: false, error: '未知操作' };
  } catch (err) {
    return { ok: false, error: err.message || '操作失败' };
  }
}

// ---------- 共享浏览（本机环回接口：/api/fs/*；跨机读取走 fsSvc 数据通道） ----------
function ownSharesView() {
  return (cfg.shares || []).map(s => ({ id: s.id, name: s.name, kind: s.kind || 'dir', mode: 'ro', path: s.path, allow: s.allow, enabled: s.enabled !== false }));
}
async function localShareList(shareId, rel, cursor) {
  const s = cfg.shares.find(x => x.id === String(shareId || '') && x.enabled !== false);
  if (!s) throw new Error('共享不存在或已停用');
  const r = await listShareDir(s, rel, cursor);
  return { share: s.id, name: s.name, path: normRel(rel), entries: r.entries, next: r.next, total: r.total };
}

function inlineMimeOf(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  const map = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.avif': 'image/avif', '.apng': 'image/apng', '.jfif': 'image/jpeg',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo', '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg', '.3gp': 'video/3gpp', '.ts': 'video/mp2t',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.weba': 'audio/webm', '.wma': 'audio/x-ms-wma',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'text/plain; charset=utf-8',
    '.csv': 'text/plain; charset=utf-8', '.tsv': 'text/plain; charset=utf-8', '.xml': 'text/plain; charset=utf-8', '.ini': 'text/plain; charset=utf-8',
    '.yml': 'text/plain; charset=utf-8', '.yaml': 'text/plain; charset=utf-8', '.js': 'text/plain; charset=utf-8', '.mjs': 'text/plain; charset=utf-8',
    '.ts': 'text/plain; charset=utf-8', '.jsx': 'text/plain; charset=utf-8', '.tsx': 'text/plain; charset=utf-8', '.css': 'text/plain; charset=utf-8',
    '.scss': 'text/plain; charset=utf-8', '.less': 'text/plain; charset=utf-8', '.html': 'text/plain; charset=utf-8', '.htm': 'text/plain; charset=utf-8',
    '.vue': 'text/plain; charset=utf-8', '.py': 'text/plain; charset=utf-8', '.java': 'text/plain; charset=utf-8', '.c': 'text/plain; charset=utf-8',
    '.h': 'text/plain; charset=utf-8', '.cpp': 'text/plain; charset=utf-8', '.hpp': 'text/plain; charset=utf-8', '.cs': 'text/plain; charset=utf-8',
    '.go': 'text/plain; charset=utf-8', '.rs': 'text/plain; charset=utf-8', '.rb': 'text/plain; charset=utf-8', '.php': 'text/plain; charset=utf-8',
    '.sh': 'text/plain; charset=utf-8', '.bat': 'text/plain; charset=utf-8', '.cmd': 'text/plain; charset=utf-8', '.ps1': 'text/plain; charset=utf-8',
    '.sql': 'text/plain; charset=utf-8', '.toml': 'text/plain; charset=utf-8', '.conf': 'text/plain; charset=utf-8', '.cfg': 'text/plain; charset=utf-8',
    '.properties': 'text/plain; charset=utf-8', '.srt': 'text/plain; charset=utf-8', '.ass': 'text/plain; charset=utf-8', '.lrc': 'text/plain; charset=utf-8',
    '.kt': 'text/plain; charset=utf-8', '.swift': 'text/plain; charset=utf-8', '.dart': 'text/plain; charset=utf-8', '.lua': 'text/plain; charset=utf-8',
    '.r': 'text/plain; charset=utf-8', '.tex': 'text/plain; charset=utf-8', '.diff': 'text/plain; charset=utf-8', '.patch': 'text/plain; charset=utf-8'
  };
  return map[ext] || 'application/octet-stream';
}
function asciiFallbackName(name) {
  const s = String(name || 'download').replace(/[^\x20-\x7e]/g, '_').replace(/["\\\r\n]/g, '_').trim();
  return s || 'download';
}
function fsErrStatus(msg) {
  if (/未授权|无权|加入|设备群|暂停|排除|拒绝|配对|关闭文件共享|连接码|不在/.test(msg)) return 403;
  if (/不存在|已停用/.test(msg)) return 404;
  if (/非法|不是|路径越界|不能打开|超过/.test(msg)) return 400;
  return 502;
}
function writeChunkTo(res, buf) {
  return new Promise((resolve, reject) => {
    if (res.destroyed) return reject(new Error('下载已取消'));
    if (res.write(buf)) return resolve();
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new Error('下载已取消')); };
    const cleanup = () => { res.off('drain', onDrain); res.off('close', onClose); };
    res.once('drain', onDrain);
    res.once('close', onClose);
  });
}
async function streamLocalHandle(fh, start, end, write) {
  const CH = 256 * 1024;
  let pos = start;
  while (pos <= end) {
    const len = Math.min(CH, end - pos + 1);
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, pos);
    if (!bytesRead) break;
    pos += bytesRead;
    if (!(await write(bytesRead === len ? buf : buf.subarray(0, bytesRead)))) break;
    if (bytesRead < len) break;
  }
}

async function handleFsRaw(req, res, url) {
  const peer = String(url.searchParams.get('peer') || '');
  const shareId = String(url.searchParams.get('share') || '');
  const rel = String(url.searchParams.get('path') || '');
  const inline = url.searchParams.get('inline') === '1';
  let op = null;
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (!op) return;
    if (op.local) { try { op.fh.close(); } catch {} }
    else if (op.peer) { try { fsSvc.remoteClose(op.peer, op.fid); } catch {} }
  };
  res.on('close', cleanup);
  try {
    if (peer === cfg.deviceId) {
      const s = cfg.shares.find(x => x.id === shareId && x.enabled !== false);
      if (!s) { json(res, 404, { ok: false, error: '共享不存在或已停用' }); return; }
      const opened = await openShareForRead(s, rel);
      op = { local: true, fh: opened.fh, size: opened.size, name: opened.name, rel: normRel(rel) };
    } else {
      if (!peer) { json(res, 400, { ok: false, error: '缺少设备' }); return; }
      const opened = await fsSvc.remoteOpen(peer, shareId, rel);
      op = { local: false, peer, dl: opened.dl, fid: opened.fid, size: opened.size, name: opened.name, rel: normRel(rel) };
    }
    let start = 0, end = op.size - 1, status = 200;
    const rm = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (rm && op.size > 0) {
      if (rm[1] === '' && rm[2] !== '') start = Math.max(0, op.size - Number(rm[2]));
      else { start = Number(rm[1]) || 0; if (rm[2] !== '') end = Math.min(op.size - 1, Number(rm[2])); }
      if (start > end || start >= op.size) { res.writeHead(416, { 'Content-Range': `bytes */${op.size}` }); res.end(); cleanup(); return; }
      status = 206;
    }
    const len = op.size === 0 ? 0 : end - start + 1;
    const mime = inline ? inlineMimeOf(op.name) : 'application/octet-stream';
    const headers = {
      'Content-Type': mime,
      'Content-Length': String(len),
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiFallbackName(op.name)}"; filename*=UTF-8''${encodeURIComponent(op.name)}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      // PDF 要交给浏览器内置阅读器渲染，加 sandbox 会把它拦掉；其余内联类型一律禁脚本
      'Content-Security-Policy': mime === 'application/pdf' ? "default-src 'none'; style-src 'unsafe-inline'" : "default-src 'none'; sandbox",
      'X-Rf-Path': op.local ? 'local' : (op.dl.link.path || '')
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${op.size}`;
    res.writeHead(status, headers);
    const write = async buf => { try { await writeChunkTo(res, buf); return true; } catch { return false; } };
    if (len > 0) {
      if (op.local) await streamLocalHandle(op.fh, start, end, write);
      else await fsSvc.streamOpen(op, start, end, write);
    }
    if (!res.destroyed) res.end();
    cleanup();
  } catch (err) {
    cleanup();
    const msg = err.message || '读取失败';
    if (!res.headersSent) json(res, fsErrStatus(msg), { ok: false, error: msg });
    else { try { res.destroy(); } catch {} }
  }
}

// ---------- 控制台 REST / WS（仅 loopback） ----------
function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function isLoopback(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
// ---------- 手机接入（控制端）：访问令牌 / 短访问码 / Cookie ----------
const mobileClients = new Set(); // 当前通过手机接入连上来的控制台 WebSocket
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function safeEqualStr(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function mobileTokenMatch(v) { return !!v && /^[a-f0-9]{32}$/.test(String(v)) && safeEqualStr(v, cfg.mobileToken); }
// 短访问码：令牌的 sha256 前 8 位（大写十六进制），便于手机手动输入，关闭手机接入即失效
function mobileCode() { return sha(cfg.mobileToken).slice(0, 8).toUpperCase(); }
function mobileAuthValue(req, url) {
  const c = parseCookies(req).rf_mobile;
  if (mobileTokenMatch(c)) return cfg.mobileToken;
  const t = url.searchParams.get('t');
  if (mobileTokenMatch(t)) return cfg.mobileToken;
  const code = String(url.searchParams.get('c') || '').trim().toUpperCase();
  if (code && safeEqualStr(code, mobileCode())) return cfg.mobileToken;
  return '';
}
function consoleAllowed(req, url) { return isLoopback(req) || (cfg.mobileConsole && !!mobileAuthValue(req, url)); }
function mobileForbidden(res, msg) {
  const nm = String(cfg.name || '这台电脑').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Remote Fleet</title><body style="font:15px/1.7 -apple-system,'PingFang SC','Microsoft YaHei',sans-serif;padding:28px;color:#1e293b"><b>无法访问</b><p>${msg}</p><p style="color:#64748b;font-size:13px">提示：手机接入只是让手机浏览器<b>代替电脑「${nm}」当主控</b>（打开这台电脑的控制台）；设备列表、连接码、配对与中继都由电脑端负责，手机本身不直接连接其他电脑。</p></body>`);
}
// 本机所有可用的局域网 / 组网 IPv4（含 Tailscale 100.x 等虚拟网卡），用于生成手机接入地址
function lanIPv4List() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (/^169\.254\./.test(a.address)) continue;
      if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address) && /docker|veth|br-|virbr|vmnet|vbox|hyper-v|wsl|utun|tun/i.test(name)) continue;
      out.push({ name, ip: a.address });
    }
  }
  const vname = /vmnet|vbox|virtual|vmware|hyper-v|vethernet|docker|br-|virbr|wsl|loopback|tailscale|zerotier|^zt|utun|^tun\d|^wg/i;
  const rank = (n, ip) => (vname.test(n) ? 10 : 0) + (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : ip.startsWith('100.') ? 3 : 4);
  out.sort((a, b) => rank(a.name, a.ip) - rank(b.name, b.ip) || a.ip.localeCompare(b.ip));
  return out;
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '', size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      body += chunk;
    });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
function selfInfoPublic() {
  return {
    deviceId: cfg.deviceId, name: cfg.name, os: os.platform(), arch: os.arch(),
    screen: state.sourceSize, monitors: state.monitors, port: cfg.port, consolePort: state.consolePort,
    version: VERSION, proto: PROTO, state: state.mode, relay: !!cfg.relay, relayPort: cfg.port,
    hub: state.primaryHubId || state.selfHubHint || '', fingerprint: identity.fingerprint.slice(0, 32),
    controlled: state.control ? { name: state.control.name, deviceId: state.control.deviceId, since: state.control.startedAt, path: state.control.path, viewOnly: state.control.viewOnly } : null,
    queue: state.queue.length, viewOnly: cfg.viewOnly, blockInbound: cfg.blockInbound,
    native: nativeStatus
  };
}
function currentHubInfo() {
  const hubId = state.primaryHubId || state.selfHubHint || '';
  if (!hubId) return null;
  let name = '';
  for (const m of manualPeers.values()) if (m.id === hubId && m.name) { name = m.name; break; }
  if (!name) { const e = remoteDir.get(hubId); if (e && e.name) name = String(e.name); }
  return { id: hubId, name };
}
function selfInfo() {
  const info = selfInfoPublic();
  const hubInfo = currentHubInfo();
  info.hubName = hubInfo ? hubInfo.name : '';
  // 设置里展示「手动添加」列表：是电脑还是中继、是否在线，支持删除（尤其是删掉之后不再连某个中继）
  info.manualPeers = cfg.manualPeers.map(entry => {
    const key = `${entry.host}:${entry.port}`;
    const m = manualPeers.get(key);
    return {
      host: entry.host, port: entry.port, id: m?.id || '', name: m?.name || '',
      role: m?.role || '', isRelayHub: isRelayHubInfo(m), online: !!m?.online
    };
  });
  // 当前接入的中继若不在手动列表里（旧配置或其它途径接入），也补一条，保证界面上一定能断开
  const curHub = state.primaryHubId || state.selfHubHint || '';
  if (curHub && curHub !== cfg.deviceId && !info.manualPeers.some(m => m.id === curHub)) {
    info.manualPeers.push({ host: '', port: 0, id: curHub, name: hubInfo ? hubInfo.name : '', role: 'relay', isRelayHub: true, online: true, inferred: true });
  }
  info.idleTimeoutMs = cfg.idleTimeoutMs; info.allowList = cfg.allowList; info.trustedControllers = cfg.trustedControllers.length;
  info.tempCodes = cfg.tempCodes.map(t => ({ code: t.code, exp: t.exp }));
  info.code = cfg.code;   info.controlling = state.mode === 'controlling' ? { targetId: state.controlling.targetId, targetName: state.controlling.targetName } : null;
  info.guarded = guard.active && !!state.control;
  info.sharesCount = (cfg.shares || []).filter(s => s.enabled !== false).length;
  info.sharesPaused = !!cfg.sharesPaused;
  info.fileShare = cfg.fileShare !== false;
  info.update = updater.snapshot();
  info.group = cfg.group.id ? { id: cfg.group.id, name: cfg.group.name, members: cfg.group.members.length, owner: cfg.group.owner === cfg.deviceId } : null;
  return info;
}
function publicSettings() {
  return {
    relay: !!cfg.relay, blockInbound: !!cfg.blockInbound, viewOnly: !!cfg.viewOnly, idleTimeoutMs: cfg.idleTimeoutMs,
    allowList: cfg.allowList, trustedCount: cfg.trustedControllers.length, publicAddr: cfg.publicAddr || '',
    fileShare: cfg.fileShare !== false, clipAutoSync: cfg.clipAutoSync !== false,
    clipLink: cfg.clipLink !== false, clipLinkAuto: cfg.clipLinkAuto !== false,
    autoUpdate: cfg.autoUpdate !== false, updateUrl: cfg.updateUrl || DEFAULT_UPDATE_URL
  };
}
function applySettings(patch) {
  if (typeof patch.relay === 'boolean' && patch.relay !== cfg.relay) {
    cfg.relay = patch.relay;
    if (!cfg.relay) { closeHubClients(); if (state.primaryHubId === cfg.deviceId) state.primaryHubId = ''; }
    log(`中继能力: ${cfg.relay ? '已开启' : '已关闭'}`);
  }
  if (typeof patch.blockInbound === 'boolean') {
    cfg.blockInbound = patch.blockInbound;
    if (cfg.blockInbound && state.control) endControl('blocked-by-switch');
  }
  if (typeof patch.viewOnly === 'boolean') {
    cfg.viewOnly = patch.viewOnly;
    if (state.control) {
      state.control.viewOnly = cfg.viewOnly || state.control.reqViewOnly;
      applyRenderConfig({ viewOnly: state.control.viewOnly });
      state.control.conn.send({ type: 'view_only', viewOnly: state.control.viewOnly, local: !!cfg.viewOnly, fromSetting: true });
    }
  }
  if (patch.idleTimeoutMs !== undefined) {
    const v = Number(patch.idleTimeoutMs);
    if (Number.isFinite(v) && v >= 10000) cfg.idleTimeoutMs = Math.min(v, 24 * 3600 * 1000);
  }
  if (Array.isArray(patch.allowList)) cfg.allowList = patch.allowList.map(s => String(s).trim()).filter(Boolean).slice(0, 100);
  if (typeof patch.publicAddr === 'string') cfg.publicAddr = patch.publicAddr.trim().slice(0, 120);
  if (typeof patch.fileShare === 'boolean' && patch.fileShare !== cfg.fileShare) {
    cfg.fileShare = patch.fileShare;
    log(`文件共享: ${cfg.fileShare ? '已开启（已配对设备可只读浏览本机磁盘）' : '已关闭'}`);
  }
  if (typeof patch.clipAutoSync === 'boolean' && patch.clipAutoSync !== cfg.clipAutoSync) {
    cfg.clipAutoSync = patch.clipAutoSync;
    log(`剪贴板互通: ${cfg.clipAutoSync ? '已开启（控制会话双向自动同步文字/图片/文件）' : '已关闭'}`);
  }
  if (typeof patch.clipLink === 'boolean' && patch.clipLink !== cfg.clipLink) {
    cfg.clipLink = patch.clipLink;
    log(`跨机剪贴板（接收）: ${cfg.clipLink ? '已开启（已配对设备可把内容写入本机剪贴板）' : '已关闭'}`);
  }
  if (typeof patch.clipLinkAuto === 'boolean' && patch.clipLinkAuto !== cfg.clipLinkAuto) {
    cfg.clipLinkAuto = patch.clipLinkAuto;
    log(`跨机剪贴板（自动同步）: ${cfg.clipLinkAuto ? '已开启（本机复制的内容自动送到已配对设备）' : '已关闭'}`);
  }
  syncClipLinkWatcher();
  if (typeof patch.autoUpdate === 'boolean' && patch.autoUpdate !== cfg.autoUpdate) {
    cfg.autoUpdate = patch.autoUpdate;
    log(`自动更新: ${cfg.autoUpdate ? '已开启（检测到新版自动安装并重启）' : '已关闭'}`);
  }
  saveConfig(cfg);
  scheduleRelayRefresh(100);
  broadcastState();
  return { ok: true, settings: publicSettings() };
}
function rotateTempCode(minutes) {
  const mins = Math.max(1, Math.min(1440, Number(minutes) || 10));
  pruneTempCodes();
  let code = '';
  for (let i = 0; i < 50; i++) {
    code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    if (code !== cfg.code && !cfg.tempCodes.some(t => t.code === code)) break;
  }
  cfg.tempCodes = [...cfg.tempCodes.slice(-4), { code, exp: nowMs() + mins * 60000 }];
  saveConfig(cfg);
  return codeInfo();
}
function revokeTempCodes() { cfg.tempCodes = []; saveConfig(cfg); return codeInfo(); }
function rotateMainCode() {
  let code = cfg.code;
  for (let i = 0; i < 50 && code === cfg.code; i++) code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  cfg.code = code; saveConfig(cfg);
  return codeInfo();
}

const consoleCmd = {
  async connect(cmd) {
    if (cmd.peerId) return controllerConnect(String(cmd.peerId), { code: cmd.code, viewOnly: !!cmd.viewOnly });
    toastConsole('缺少设备 ID', true);
  },
  input(cmd) { controllerInput(cmd.event); },
  subscribe(cmd) {
    if (ctl.state !== 'connected' && ctl.state !== 'queued') return;
    if (cmd.lockMax !== undefined) ctl.lockMax = !!cmd.lockMax;
    if (cmd.display !== undefined) ctl.display = Math.max(0, Number(cmd.display) | 0);
    if (cmd.clipSync !== undefined) ctl.clipSync = !!cmd.clipSync;
    if (cmd.clipAuto !== undefined) {
      ctl.clipAuto = !!cmd.clipAuto;
      if (ctl.clipAuto) startCtlClipWatcher(); else stopCtlClipWatcher();
    }
    if (cmd.clipPersist) {
      const on = !!(cmd.clipSync !== false && cmd.clipAuto !== false);
      if (cfg.clipAutoSync !== on) { cfg.clipAutoSync = on; saveConfig(cfg); log(`剪贴板互通: ${on ? '已开启' : '已关闭'}`); }
    }
    if (ctl.claimed) sendToControllerSubscribe({});
    emitSession({ status: ctl.state });
  },
  set_view_only(cmd) {
    ctl.reqViewOnly = !!cmd.on;
    ctl.viewOnly = ctl.reqViewOnly;
    if (ctl.claimed) {
      if (ctl.viewOnly) releasePressedKeysSend();
      sendToControllerSubscribe({});
    }
    emitSession({ status: ctl.state });
  },
  release() { controllerRelease('released-by-user'); },
  clip_to(cmd) {
    if (!ctl.claimed) return;
    ctlSend({ type: 'clip_to', text: String(cmd.text || '') });
  },
  clip_push() { return pushLocalClipboardToTarget(true); },
  file_upload_begin(cmd) {
    if (!ctl.claimed) return toastConsole('尚未取得控制权', true);
    const size = Number(cmd.size) || 0;
    if (size > MAX_FILE) return toastConsole(`文件超过上限 ${Math.round(MAX_FILE / 1024 / 1024)}MB`, true);
    const id = 'up-' + crypto.randomBytes(6).toString('hex');
    ctlSend({ type: 'file_begin', id, name: String(cmd.name || 'file'), size });
    sendConsole({ type: 'upload_started', id, name: cmd.name, size });
  },
  file_chunk(cmd) {
    if (!ctl.claimed) return;
    ctlSend({ type: 'file_chunk', id: cmd.id, data: cmd.data });
  },
  file_upload_end(cmd) {
    if (!ctl.claimed) return;
    ctlSend({ type: 'file_end', id: cmd.id });
  },
  file_list() {
    if (!ctl.claimed) return;
    ctlSend({ type: 'file_list' });
  },
  file_get(cmd) {
    if (!ctl.claimed) return;
    const id = 'dl-' + crypto.randomBytes(6).toString('hex');
    ctlSend({ type: 'file_get', id, name: String(cmd.name || ''), dir: cmd.dir === 'received' ? 'received' : 'share' });
    sendConsole({ type: 'download_started', id, name: cmd.name });
  }
};
function releasePressedKeysSend() {
  // 仅查看切换/退出时，通知被控端释放仍按下的键（被控端在断连时也会统一释放）
  for (const code of ['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']) {
    ctlSend({ type: 'input', event: { action: 'keyUp', code, t0: nowMs() } });
  }
}

async function consoleHandle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (!isLoopback(req)) {
      if (!cfg.mobileConsole) return mobileForbidden(res, '手机接入未开启：请在电脑端控制台的「设置 → 手机接入」里开启后重新扫码。');
      const auth = mobileAuthValue(req, url);
      const entry = url.searchParams.get('t') || url.searchParams.get('c');
      if (!auth) {
        if (entry) await new Promise(r => setTimeout(r, 400)); // 减缓访问码试探
        return mobileForbidden(res, '访问码无效或已失效（关闭手机接入后旧链接会失效），请在电脑端控制台重新扫码。');
      }
      // 扫码 / 访问码进入：写入 HttpOnly Cookie 后跳到不带参数的地址，地址栏不留令牌
      if (entry && (url.pathname === '/' || url.pathname === '/index.html') && req.method === 'GET') {
        res.writeHead(302, {
          'Set-Cookie': `rf_mobile=${cfg.mobileToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}`,
          'Cache-Control': 'no-store', Location: '/'
        });
        res.end();
        return;
      }
    }
    const p = url.pathname;
    if (req.method === 'GET' && STATIC.has(p)) {
      const [file, type] = STATIC.get(p);
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(path.join(CONSOLE_DIR, file)));
      return;
    }
    if (req.method === 'GET' && p === '/api/info') return json(res, 200, selfInfoPublic());
    if (req.method === 'GET' && p === '/api/self') return json(res, 200, selfInfo());
    if (req.method === 'GET' && p === '/api/peers') return json(res, 200, peerList());
    if (req.method === 'GET' && p === '/api/settings') return json(res, 200, publicSettings());
    if (req.method === 'GET' && p === '/api/update') return json(res, 200, { ok: true, ...updater.snapshot() });
    if (req.method === 'POST' && p === '/api/update/check') {
      const r = await updater.check(true);
      return json(res, 200, { ok: !r.error, ...r });
    }
    if (req.method === 'POST' && p === '/api/update/apply') {
      try {
        const r = await updater.apply();
        return json(res, 200, { ok: true, ...r });
      } catch (err) {
        return json(res, 409, { ok: false, error: err.message || String(err), ...updater.snapshot() });
      }
    }
    if (req.method === 'POST' && p === '/api/quit') {
      json(res, 200, { ok: true, message: 'Remote Fleet 进程正在停止' });
      closeConsoleTabs('stopped');
      setTimeout(shutdown, 300);
      return;
    }
    if (req.method === 'GET' && p === '/api/audit') return json(res, 200, { ok: true, items: readAudit(Number(url.searchParams.get('limit')) || 50) });
    if (req.method === 'GET' && p === '/api/code') return json(res, 200, codeInfo());
    if (req.method === 'GET' && p === '/api/shares') { await ensureAutoShares(); return json(res, 200, { ok: true, ...(await sharesPublic()) }); }
    if (req.method === 'POST' && p === '/api/shares') {
      const body = await readBody(req);
      return json(res, 200, await applySharesAction(body));
    }
    if (req.method === 'GET' && p === '/api/group') return json(res, 200, { ok: true, ...groupLocal() });
    if (req.method === 'POST' && p === '/api/group') {
      const body = await readBody(req);
      return json(res, 200, await groupAction(body));
    }
    if (req.method === 'GET' && p === '/api/clipboard/status') return json(res, 200, { ok: true, mode: clipWatch.mode || '', ready: !!clipWatch.ready, ...clipStatus, suppressed: clipSuppressed(), link: { allow: cfg.clipLink !== false, auto: cfg.clipLinkAuto !== false } });
    if (req.method === 'POST' && (p === '/api/clip/push' || p === '/api/clip/pull')) {
      const body = await readBody(req);
      const peer = String(body.peer || '');
      if (!peer) return json(res, 400, { ok: false, error: '缺少设备 ID' });
      const code = String(body.code || '').trim();
      try {
        const r = p === '/api/clip/push' ? await clipLinkPush(peer, null, code) : await clipLinkPull(peer, code);
        return json(res, 200, r);
      } catch (err) {
        return json(res, 200, { ok: false, error: err.message || '操作失败', needCode: !!err.needCode });
      }
    }
    if (req.method === 'POST' && p === '/api/clipboard') {
      let body;
      try { body = await readBody(req, 40 * 1024 * 1024); }
      catch { return json(res, 413, { ok: false, error: '剪贴板内容过大（上限：图片 8MB、文件合计 24MB）' }); }
      const r = await applyLocalClipboard(body);
      return json(res, r.ok ? 200 : 400, r);
    }
    if (req.method === 'GET' && p === '/api/fs/shares') {
      const peer = String(url.searchParams.get('peer') || '');
      if (!peer) return json(res, 400, { ok: false, error: '缺少设备 ID' });
      if (peer === cfg.deviceId) return json(res, 200, { ok: true, shares: ownSharesView() });
      const code = String(url.searchParams.get('code') || '').trim();
      try {
        const shares = await fsSvc.remoteShares(peer, url.searchParams.get('force') === '1' || !!code, code);
        return json(res, 200, { ok: true, shares });
      } catch (err) { return json(res, 200, { ok: false, error: err.message || '读取失败', needCode: !!err.needCode }); }
    }
    if (req.method === 'GET' && p === '/api/fs/list') {
      const peer = String(url.searchParams.get('peer') || '');
      const share = String(url.searchParams.get('share') || '');
      const rel = String(url.searchParams.get('path') || '');
      const cursor = String(url.searchParams.get('cursor') || '');
      try {
        const r = peer === cfg.deviceId ? await localShareList(share, rel, cursor) : await fsSvc.remoteList(peer, share, rel, cursor);
        return json(res, 200, { ok: true, ...r });
      } catch (err) { return json(res, 200, { ok: false, error: err.message || '读取失败' }); }
    }
    if (req.method === 'GET' && p === '/api/fs/raw') return await handleFsRaw(req, res, url);
    if (req.method === 'POST' && p === '/api/settings') {
      const body = await readBody(req);
      const r = applySettings(body);
      if (body.fileShare !== false) await ensureAutoShares();
      return json(res, 200, r);
    }
    if (req.method === 'GET' && p === '/api/mobile') return json(res, 200, mobileInfo(isLoopback(req)));
    if (req.method === 'POST' && p === '/api/mobile') {
      if (!isLoopback(req)) return json(res, 403, { ok: false, error: '手机接入开关只能在电脑本机控制台操作' });
      const body = await readBody(req);
      return json(res, 200, await mobileAction(body));
    }
    if (req.method === 'GET' && p === '/api/phone') return json(res, 200, phoneService.info(isLoopback(req)));
    if (req.method === 'POST' && p === '/api/phone') {
      if (!isLoopback(req)) return json(res, 403, { ok: false, error: '手机被控端设置只能在电脑本机控制台操作' });
      const body = await readBody(req);
      return json(res, 200, await phoneService.action(body));
    }
    if (req.method === 'POST' && p === '/api/code') {
      const body = await readBody(req);
      if (body.action === 'temp') return json(res, 200, { ok: true, ...rotateTempCode(body.minutes) });
      if (body.action === 'revoke-temp') return json(res, 200, { ok: true, ...revokeTempCodes() });
      if (body.action === 'rotate') return json(res, 200, { ok: true, ...rotateMainCode() });
      return json(res, 400, { ok: false, error: 'invalid action' });
    }
    if (req.method === 'POST' && p === '/api/control/kick') {
      const r = localKick('kicked-by-local');
      return json(res, r.ok ? 200 : 409, r);
    }
    if (req.method === 'POST' && p === '/api/mode') {
      const body = await readBody(req);
      if (body.mode === 'idle') { controllerRelease('released-by-user'); return json(res, 200, { ok: true }); }
      return json(res, 200, { ok: true, state: state.mode });
    }
    if (req.method === 'POST' && p === '/api/manual') {
      const body = await readBody(req);
      const raw = String(body.addr || '').trim();
      const m = /^([A-Za-z0-9_.\-]+)(?::(\d{1,5}))?$/.exec(raw);
      if (!m) return json(res, 400, { ok: false, error: '格式应为 IP/域名 或 IP:端口' });
      const host = m[1];
      const port = m[2] ? Number(m[2]) : 17600;
      if (!(port >= 1 && port <= 65535)) return json(res, 400, { ok: false, error: '端口无效' });
      let info, latency;
      try { ({ json: info, latency } = await httpsGetJson(host, port, '/api/info', 2500)); }
      catch (err) { return json(res, 400, { ok: false, error: `无法连接 ${host}:${port}（${err.message || '超时'}）` }); }
      if (!info || !info.deviceId) return json(res, 400, { ok: false, error: '目标不是 Remote Fleet 节点' });
      if (info.deviceId === cfg.deviceId) return json(res, 400, { ok: false, error: '不能添加本机' });
      if (!cfg.manualPeers.some(x => x.host === host && Number(x.port) === port)) {
        cfg.manualPeers.push({ host, port });
        saveConfig(cfg);
      }
      relayNodes.delete(info.deviceId);
      await refreshManualPeers();
      scheduleRelayRefresh(100);
      return json(res, 200, {
        ok: true,
        peer: {
          id: String(info.deviceId), name: String(info.name || host), os: String(info.os || ''),
          screen: info.screen || { width: 0, height: 0 }, state: info.state || 'idle',
          version: info.version || '', host, port, online: true, latency, relay: !!info.relay, addrs: [{ host, port, src: 'manual' }],
          role: String(info.role || ''), isRelayHub: isRelayHubInfo(info),
          paths: { lan: false, manual: true, relay: false }
        }
      });
    }
    if (req.method === 'POST' && p === '/api/manual/remove') {
      const body = await readBody(req);
      const raw = String(body.addr || '').trim();
      const hubId = String(body.hubId || '').trim();
      if (!raw && !hubId) return json(res, 400, { ok: false, error: '缺少要删除的地址' });
      const removed = [];
      for (const [k, v] of manualPeers) {
        const hit = (!!raw && (`${v.host}:${v.port}` === raw || v.host === raw)) || (!!hubId && v.id === hubId);
        if (hit) { removed.push(v); manualPeers.delete(k); manualLastOk.delete(k); }
      }
      const before = cfg.manualPeers.length;
      cfg.manualPeers = cfg.manualPeers.filter(entry => {
        if (raw && (`${entry.host}:${entry.port}` === raw || entry.host === raw)) return false;
        if (hubId) {
          const old = removed.find(v => v.host === entry.host && Number(v.port) === Number(entry.port));
          const cur = manualPeers.get(`${entry.host}:${entry.port}`);
          if (old || (cur && cur.id === hubId)) return false;
        }
        return true;
      });
      if (cfg.manualPeers.length !== before) saveConfig(cfg);
      const targets = new Set(removed.map(v => v.id).filter(Boolean));
      if (hubId) targets.add(hubId);
      for (const id of targets) {
        if ([...manualPeers.values()].some(x => x.id === id && x.online)) continue;
        relayNodes.delete(id);
        if (state.selfHubHint === id) state.selfHubHint = '';
        if (state.primaryHubId === id) state.primaryHubId = '';
        for (const [did, e] of remoteDir) if (did === id || e.hub === id) remoteDir.delete(did);
        const c = relayPool.get(id);
        if (c) { try { c.ws.close(); } catch {} }
      }
      scheduleRelayRefresh(100);
      return json(res, 200, { ok: true, removed: removed.length > 0 || !!hubId || cfg.manualPeers.length !== before });
    }
    json(res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    json(res, 500, { ok: false, error: err.message });
  }
}
const consoleServer = http.createServer(consoleHandle);
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'application/javascript; charset=utf-8']],
  ['/viewer.js', ['viewer.js', 'application/javascript; charset=utf-8']],
  ['/office.js', ['office.js', 'application/javascript; charset=utf-8']]
]);

const consoleWss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });
const BOOT_AT = Date.now();
let earlyTabRefresh = false; // 启动后首个连入的控制台标签只刷新一次（升级重启后把旧页面换成新版页面）
function handleConsoleUpgrade(req, socket, head) {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/console' || !consoleAllowed(req, url)) { socket.destroy(); return; }
    consoleWss.handleUpgrade(req, socket, head, ws => consoleWss.emit('connection', ws, req));
  } catch { socket.destroy(); }
}
consoleServer.on('upgrade', handleConsoleUpgrade);

// ---------- 经中继的手机接入：中继把手机的 HTTP / WebSocket 请求隧道给本机控制台处理 ----------
// 中继（relay/server.mjs 手机网关，默认端口 = 中继端口 + 10）→ 本机：{t:'mtun', k:'req'|'wsopen'|'wsmsg'|'wsclose'}
// 本机 → 中继：{t:'mtun', k:'res'|'wsopen'|'wsmsg'|'wsclose'}，经 relay_to 发给中继自身
// 鉴权仍在本机完成：HTTP 用访问码 / Cookie，WS 用 consoleAllowed；/phone 由 phoneService 的 register 校验配对码 / 令牌
const hubTunnels = new Map(); // id → { kind:'console'|'phone', conn, onData, close }
const TUNNEL_MAX_BODY = 48 * 1024 * 1024;

function relayTunnelSend(conn, payload) {
  try { relaySendTo(conn, conn.hubId, payload); return true; } catch { return false; }
}
function makeTunnelReq(method, reqPath, headers, bodyBuf) {
  const req = new Readable({ read() {} });
  req.method = method || 'GET';
  req.url = reqPath || '/';
  req.headers = { ...(headers || {}) };
  req.httpVersion = '1.1';
  req.socket = { remoteAddress: 'relay-tunnel', remoteFamily: 'IPv4', encrypted: false };
  req.connection = req.socket;
  process.nextTick(() => { if (bodyBuf && bodyBuf.length) req.push(bodyBuf); req.push(null); });
  return req;
}
function makeTunnelRes(onDone) {
  const headers = {};
  const chunks = [];
  let size = 0, finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try { onDone(res, Buffer.concat(chunks)); } catch {}
  };
  const res = {
    statusCode: 200, statusMessage: '', headersSent: false, writableEnded: false, destroyed: false, _headers: headers,
    setHeader(k, v) { headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return headers[String(k).toLowerCase()]; },
    getHeaders() { return { ...headers }; },
    removeHeader(k) { delete headers[String(k).toLowerCase()]; },
    writeHead(status, hdrs) {
      res.statusCode = Number(status) || 200;
      if (hdrs && typeof hdrs === 'object') {
        if (Array.isArray(hdrs)) { for (let i = 0; i + 1 < hdrs.length; i += 2) headers[String(hdrs[i]).toLowerCase()] = hdrs[i + 1]; }
        else for (const [k, v] of Object.entries(hdrs)) headers[String(k).toLowerCase()] = v;
      }
      res.headersSent = true;
      return res;
    },
    write(chunk, enc, cb) {
      if (res.destroyed) return false;
      if (chunk && chunk.length) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8');
        chunks.push(b); size += b.length;
        if (size > TUNNEL_MAX_BODY) { res.destroy(); return false; }
      }
      if (typeof enc === 'function') enc(); else if (typeof cb === 'function') cb();
      return true;
    },
    end(chunk, enc, cb) {
      if (chunk) res.write(chunk, enc, typeof enc === 'function' ? undefined : cb);
      else if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      if (res.writableEnded) return res;
      res.writableEnded = true;
      finish();
      return res;
    },
    on() { return res; }, once() { return res; }, off() { return res; }, removeListener() { return res; }, addListener() { return res; }, emit() { return false; },
    setTimeout() {}, cork() {}, uncork() {}, flushHeaders() {},
    destroy() { res.destroyed = true; if (!res.writableEnded) { res.writableEnded = true; finish(); } return res; }
  };
  return res;
}
function makeTunnelConsoleWs(conn, id) {
  const em = new EventEmitter();
  let closedLocal = false;
  const ws = {
    readyState: 1, OPEN: 1, CLOSED: 3, _alive: true, _mobile: true, _tunnel: true, bufferedAmount: 0,
    on(ev, fn) { em.on(ev, fn); return ws; },
    once(ev, fn) { em.on(ev, fn); return ws; },
    off(ev, fn) { em.off(ev, fn); return ws; },
    removeListener(ev, fn) { em.off(ev, fn); return ws; },
    addEventListener(ev, fn) { em.on(ev, fn); },
    send(data) {
      if (ws.readyState !== 1 || closedLocal) return;
      const s = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      relayTunnelSend(conn, { t: 'mtun', k: 'wsmsg', id, bin: 0, data: s });
    },
    ping() {}, pong() {},
    close(code, reason) {
      if (closedLocal) return;
      closedLocal = true; ws.readyState = 3;
      relayTunnelSend(conn, { t: 'mtun', k: 'wsclose', id, code: Number(code) || 1000, reason: String(reason || '').slice(0, 120) });
      em.emit('close', Number(code) || 1000, Buffer.from(String(reason || '')));
    },
    terminate() { ws.close(1000, 'terminated'); },
    _emit(ev, ...args) { em.emit(ev, ...args); },
    _remoteClose(code, reason) {
      if (closedLocal) return;
      closedLocal = true; ws.readyState = 3;
      em.emit('close', Number(code) || 1000, Buffer.from(String(reason || '')));
    }
  };
  return ws;
}
function handleHubTunnel(conn, p) {
  if (!p || typeof p !== 'object' || p.t !== 'mtun') return;
  const id = String(p.id || '');
  if (!id) return;
  if (p.k === 'req') {
    if (hubTunnels.has(id)) return;
    let body = Buffer.alloc(0);
    try { body = p.body ? Buffer.from(String(p.body), 'base64') : Buffer.alloc(0); } catch { body = Buffer.alloc(0); }
    const req = makeTunnelReq(String(p.method || 'GET'), String(p.path || '/'), p.headers, body);
    const res = makeTunnelRes((r, buf) => {
      relayTunnelSend(conn, { t: 'mtun', k: 'res', id, status: r.statusCode, headers: r._headers, body: buf.toString('base64') });
    });
    Promise.resolve(consoleHandle(req, res)).catch(err => {
      if (!res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'tunnel error: ' + (err && err.message ? err.message : String(err)) }));
      }
    });
    return;
  }
  if (p.k === 'wsopen') {
    const pathStr = String(p.path || '/');
    let url;
    try { url = new URL(pathStr, 'http://tunnel.local'); } catch { relayTunnelSend(conn, { t: 'mtun', k: 'wsopen', id, ok: false, error: 'bad-path' }); return; }
    const fakeReq = { url: pathStr, method: 'GET', headers: { ...(p.headers || {}) }, socket: { remoteAddress: 'relay-tunnel' } };
    fakeReq.headers.upgrade = 'websocket';
    if (url.pathname === '/console') {
      if (!consoleAllowed(fakeReq, url)) { relayTunnelSend(conn, { t: 'mtun', k: 'wsopen', id, ok: false, error: 'forbidden' }); return; }
      const ws = makeTunnelConsoleWs(conn, id);
      hubTunnels.set(id, {
        kind: 'console', conn,
        onData: d => ws._emit('message', Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8')),
        close: (c, r) => ws._remoteClose(c, r)
      });
      relayTunnelSend(conn, { t: 'mtun', k: 'wsopen', id, ok: true });
      try { attachConsoleClient(ws, fakeReq); } catch {}
      return;
    }
    if (url.pathname === '/phone') {
      if (!cfg.phoneLink || !phoneService.isListening()) { relayTunnelSend(conn, { t: 'mtun', k: 'wsopen', id, ok: false, error: 'phone-disabled' }); return; }
      const queued = [];
      let local;
      try { local = new WebSocket(`ws://127.0.0.1:${cfg.phonePort}/phone`, { perMessageDeflate: false, maxPayload: 40 * 1024 * 1024, headers: { 'X-RF-Via': 'relay' } }); }
      catch { relayTunnelSend(conn, { t: 'mtun', k: 'wsopen', id, ok: false, error: 'phone-unreachable' }); return; }
      let sentOpen = false;
      const entry = {
        kind: 'phone', conn,
        onData: d => { try { if (local.readyState === WebSocket.OPEN) local.send(d); else if (queued.length < 64) queued.push(d); } catch {} },
        close: (c, r) => {
          // 1005/1006 等保留关闭码不能主动发送（ws 会抛异常导致关不掉），统一用 1000
          const cc = Number(c) || 1000;
          const safe = (cc === 1000 || (cc >= 1001 && cc <= 1003) || (cc >= 1007 && cc <= 1011) || (cc >= 3000 && cc <= 4999)) ? cc : 1000;
          try { local.close(safe, String(r || '')); } catch {}
        }
      };
      hubTunnels.set(id, entry);
      local.on('open', () => {
        if (sentOpen) return;
        sentOpen = true;
        relayTunnelSend(conn, { t: 'mtun', k: 'wsopen', id, ok: true });
        for (const d of queued.splice(0)) { try { local.send(d); } catch {} }
      });
      local.on('message', (data, isBinary) => {
        if (isBinary) relayTunnelSend(conn, { t: 'mtun', k: 'wsmsg', id, bin: 1, data: Buffer.from(data).toString('base64') });
        else relayTunnelSend(conn, { t: 'mtun', k: 'wsmsg', id, bin: 0, data: data.toString() });
      });
      local.on('close', (code, reason) => {
        if (hubTunnels.get(id) === entry) hubTunnels.delete(id);
        if (!sentOpen) { sentOpen = true; relayTunnelSend(conn, { t: 'mtun', k: 'wsopen', id, ok: false, error: 'phone-unreachable' }); return; }
        relayTunnelSend(conn, { t: 'mtun', k: 'wsclose', id, code: code || 1000, reason: String(reason || '') });
      });
      local.on('error', () => {});
      return;
    }
    relayTunnelSend(conn, { t: 'mtun', k: 'wsopen', id, ok: false, error: 'not-found' });
    return;
  }
  if (p.k === 'wsmsg') {
    const t = hubTunnels.get(id);
    if (!t) return;
    const data = p.bin ? Buffer.from(String(p.data || ''), 'base64') : String(p.data ?? '');
    try { t.onData && t.onData(data); } catch {}
    return;
  }
  if (p.k === 'wsclose') {
    const t = hubTunnels.get(id);
    if (!t) return;
    hubTunnels.delete(id);
    try { t.close && t.close(Number(p.code) || 1000, String(p.reason || '')); } catch {}
  }
}

// ---------- 手机接入（控制端）：独立监听 0.0.0.0 的 HTTP 端口，仅带访问码/令牌可访问 ----------
const mobileServer = http.createServer(consoleHandle);
mobileServer.on('upgrade', handleConsoleUpgrade);
function mobileListening() { return !!(mobileServer.listening && mobileServer.address()); }
function startMobileServer(attempt = 0) {
  return new Promise((resolve, reject) => {
    if (!cfg.mobileConsole) return resolve(0);
    if (mobileListening()) return resolve(mobileServer.address().port);
    let port = Number(cfg.mobilePort) || (state.consolePort + 1);
    if (attempt === 0 && (port === cfg.port || port === state.consolePort)) port = state.consolePort + 2;
    const onErr = err => {
      mobileServer.removeListener('listening', onOk);
      if (err.code === 'EADDRINUSE' && attempt < 12) { cfg.mobilePort = port + 1; startMobileServer(attempt + 1).then(resolve, reject); }
      else reject(err);
    };
    const onOk = () => {
      mobileServer.removeListener('error', onErr);
      cfg.mobilePort = mobileServer.address().port; saveConfig(cfg);
      log(`手机接入已开启：端口 ${cfg.mobilePort}（访问码 ${mobileCode()}）`);
      resolve(cfg.mobilePort);
    };
    mobileServer.once('error', onErr);
    mobileServer.once('listening', onOk);
    mobileServer.listen(port, '0.0.0.0');
  });
}
function kickMobileClients(reason = 'kicked') {
  if (!mobileClients.size) return;
  for (const ws of [...mobileClients]) {
    try { ws.send(JSON.stringify({ type: 'close_tab', reason })); } catch {}
    try { ws.close(1000, reason); } catch {}
  }
  mobileClients.clear();
}
function stopMobileServer() {
  kickMobileClients('mobile-off');
  return new Promise(resolve => {
    if (!mobileServer.listening) return resolve();
    mobileServer.close(() => resolve());
    try { mobileServer.closeAllConnections?.(); } catch {}
    setTimeout(resolve, 500);
  });
}
// 当前主中继是否提供「手机接入网关」：返回 { hubId, name, mobilePort, hosts:[...] } 或 null
// 中继目录里的自身条目会带 mobilePort（peer-v25 起的新中继）；老中继没有这个字段，就不出中继二维码
function relayPhoneBase() {
  const hubId = state.primaryHubId;
  if (!hubId) return null;
  const conn = relayPool.get(hubId);
  if (!conn || !conn.ready) return null;
  const entry = remoteDir.get(hubId) || {};
  const port = Number(entry.mobilePort) || 0;
  if (!(port >= 1 && port <= 65535)) return null;
  const all = [];
  const add = h => { h = String(h || '').trim(); if (!h || all.includes(h)) return; all.push(h); };
  for (const a of normalizeAddrs(entry.addrs)) add(a.host);
  for (const a of relayNodeAddrs(hubId)) add(a.host);
  if (!all.length) return null;
  const isLoop = h => h === '127.0.0.1' || h === '::1' || h === 'localhost' || h.startsWith('127.');
  const hosts = [...all.filter(h => !isLoop(h)), ...all.filter(isLoop)].slice(0, 3);
  return { hubId, name: String(entry.name || '').trim() || '中继', mobilePort: port, hosts };
}
function mobileInfo(loopback = true) {
  const port = cfg.mobilePort;
  const base = { ok: true, enabled: !!cfg.mobileConsole, port, clients: mobileClients.size, isMobile: !loopback, running: mobileListening() };
  if (!loopback) return base;
  const code = mobileCode();
  const urls = lanIPv4List().map(x => {
    const url = `http://${x.ip}:${port}/?c=${code}`;
    return { name: x.name, ip: x.ip, url, plain: `http://${x.ip}:${port}`, qr: qrSvg(url, { pixel: 4, alt: `手机接入 ${x.ip}` }) };
  });
  const relay = relayPhoneBase();
  if (relay) {
    for (const host of relay.hosts) {
      const url = `http://${host}:${relay.mobilePort}/d/${cfg.deviceId}/?c=${code}`;
      urls.push({ name: `中继 · ${relay.name}`, ip: host, url, plain: `http://${host}:${relay.mobilePort}/`, relay: true, qr: qrSvg(url, { pixel: 4, alt: `手机接入(中继) ${host}` }) });
    }
  }
  return { ...base, code, urls, relay: relay ? { hubId: relay.hubId, name: relay.name, mobilePort: relay.mobilePort } : null };
}
async function mobileAction(body) {
  if (body.action === 'kick') { kickMobileClients('kicked'); return { ...mobileInfo(true), kicked: true }; }
  if (body.rotate) {
    cfg.mobileToken = crypto.randomBytes(16).toString('hex'); saveConfig(cfg);
    kickMobileClients('code-rotated');
    return mobileInfo(true);
  }
  if (body.enabled === true) {
    cfg.mobileConsole = true; saveConfig(cfg);
    try { await startMobileServer(); } catch (err) {
      cfg.mobileConsole = false; saveConfig(cfg);
      return { ...mobileInfo(true), ok: false, error: '手机接入开启失败：' + (err.message || err) };
    }
    broadcastState();
    return mobileInfo(true);
  }
  if (body.enabled === false) {
    cfg.mobileConsole = false;
    cfg.mobileToken = crypto.randomBytes(16).toString('hex'); // 关闭即更换令牌，旧链接/旧 Cookie 全部失效
    saveConfig(cfg);
    await stopMobileServer();
    broadcastState();
    return mobileInfo(true);
  }
  return mobileInfo(true);
}
function attachConsoleClient(ws, req) {
  ws._alive = true;
  ws.on('pong', () => { ws._alive = true; });
  ws._mobile = !!(req && !isLoopback(req));
  if (ws._mobile) mobileClients.add(ws);
  consoleClients.add(ws);
  // 自动升级重启后，旧标签页会在约 1.2 秒内自动重连，但它内存里还是旧版页面（可能没有新增的按钮/列表）；
  // 启动后 3 秒内连入的第一个控制台标签刷新一次，让它加载新版本页面（只刷新一次，不会反复刷新）。
  if (!earlyTabRefresh && Date.now() - BOOT_AT < 3000) {
    earlyTabRefresh = true;
    setTimeout(() => { try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'refresh_tab' })); } catch {} }, 80);
  }
  console.log('[fleet] console connected');
  try {
    ws.send(JSON.stringify({
      type: 'init', self: selfInfo(), settings: publicSettings(), peers: peerList(), controller: ctlSnapshot(),
      client: { mobile: ws._mobile }
    }));
  } catch {}
  ws.on('message', async raw => {
    let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
    if (!msg || msg.type !== 'cmd' || typeof msg.action !== 'string') return;
    const fn = consoleCmd[msg.action];
    if (!fn) return;
    try { await fn(msg); } catch (err) { toastConsole('操作失败：' + err.message, true); }
  });
  ws.on('close', () => { consoleClients.delete(ws); mobileClients.delete(ws); });
  ws.on('error', () => {});
}
consoleWss.on('connection', attachConsoleClient);

// ---------- wss 服务（/peer 直连 + /relay 中继转发） ----------
const httpsServer = https.createServer({
  key: identity.privateKeyPem, cert: identity.certPem, requestCert: true, rejectUnauthorized: false, minVersion: 'TLSv1.2'
}, (req, res) => {
  const url = new URL(req.url, 'https://localhost');
  if (req.method === 'GET' && url.pathname === '/api/info') return json(res, 200, selfInfoPublic());
  json(res, 404, { ok: false, error: 'not found' });
});
const peerWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false });
const relayWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false });
httpsServer.on('upgrade', (req, socket, head) => {
  try {
    const { pathname } = new URL(req.url, 'https://localhost');
    const nodeId = idFromCert(typeof socket.getPeerCertificate === 'function' ? socket.getPeerCertificate(true) : null);
    if (!nodeId) { socket.destroy(); return; }
    if (pathname === '/peer') peerWss.handleUpgrade(req, socket, head, ws => peerWss.emit('connection', ws, req));
    else if (pathname === '/relay') relayWss.handleUpgrade(req, socket, head, ws => relayWss.emit('connection', ws, req));
    else socket.destroy();
  } catch { try { socket.destroy(); } catch {} }
});
peerWss.on('connection', (ws, req) => {
  const nodeId = idFromCert(req.socket.getPeerCertificate(true));
  if (!nodeId) { try { ws.close(4003, 'no identity'); } catch {} return; }
  ws._alive = true;
  ws.on('pong', () => { ws._alive = true; });
  const remote = req.socket.remoteAddress || '';
  const link = makeDirectLink(ws, nodeId, isLanAddr(remote) ? 'lan' : 'direct');
  link.remoteIp = remote;
  createPeerConn(link);
});
relayWss.on('connection', (ws, req) => {
  const nodeId = idFromCert(req.socket.getPeerCertificate(true));
  if (!nodeId) { try { ws.close(4003, 'no identity'); } catch {} return; }
  ws._alive = true;
  handleRelaySocket(ws, nodeId);
});
setInterval(() => {
  for (const wss of [peerWss, relayWss, consoleWss]) {
    for (const ws of wss.clients) {
      if (!ws._alive) { try { ws.terminate(); } catch {} continue; }
      ws._alive = false;
      try { ws.ping(); } catch {}
    }
  }
}, 15000).unref();

// ---------- 状态广播 + 定时任务 ----------
let broadcastTimer = null;
function broadcastState() {
  if (!consoleClients.size) return;
  sendConsole({ type: 'state', self: selfInfo(), settings: publicSettings(), peers: peerList(), controller: ctlSnapshot(), codes: codeInfo() });
}
function startTimers() {
  broadcastTimer = setInterval(broadcastState, 1500);
  broadcastTimer.unref();
  setInterval(sendBeacon, 2000).unref();
  setInterval(cleanupLan, 3000).unref();
  setInterval(refreshManualPeers, 5000).unref();
  setInterval(refreshLanProbing, 6000).unref();
  setInterval(sendDirAdvertAll, 2000).unref();
  setInterval(() => {
    // 被控端：控制端长时间无输入自动释放
    if (state.control && nowMs() - state.control.lastInputAt > cfg.idleTimeoutMs) endControl('idle-timeout');
    // 控制端兜底：无输入同样自动释放
    if (ctl.state === 'connected' && nowMs() - ctl.lastInputAt > ctl.idleTimeoutMs) {
      toastConsole('长时间无操作，已自动释放控制', false);
      controllerRelease('idle-timeout');
    }
  }, 1000).unref();
}

// ---------- 启动 ----------
function openBrowser(url) {
  if (process.env.RF_NO_OPEN) return;
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { stdio: 'ignore' }).unref();
  } catch {}
}
// 让旧标签先重连：已有控制台标签则复用刷新，不再重复打开新标签，避免越开越多
async function openConsoleOnce() {
  if (process.env.RF_NO_OPEN) return;
  await new Promise(r => setTimeout(r, process.env.RF_UPDATED === '1' ? 1800 : 1600));
  if (consoleClients.size) {
    if (!earlyTabRefresh) sendConsole({ type: 'refresh_tab' });
    log('已检测到打开中的控制台标签，直接复用并刷新（未重复打开新标签）');
    return;
  }
  openBrowser(`http://127.0.0.1:${state.consolePort}`);
}
function listenHttps(port, attempt = 0) {
  return new Promise((resolve, reject) => {
    const onErr = err => {
      httpsServer.removeListener('listening', onOk);
      if (err.code === 'EADDRINUSE' && process.env.RF_UPDATED === '1' && attempt < 30) {
        setTimeout(() => listenHttps(port, attempt + 1).then(resolve, reject), 300);
      } else if (err.code === 'EADDRINUSE' && attempt < 30 && !process.env.RF_PORT) {
        log(`端口 ${port} 被占用，尝试 ${port + 1}`);
        listenHttps(port + 1, attempt + 1).then(resolve, reject);
      } else reject(err);
    };
    const onOk = () => { httpsServer.removeListener('error', onErr); resolve(port); };
    httpsServer.once('error', onErr);
    httpsServer.once('listening', onOk);
    httpsServer.listen(port, '0.0.0.0');
  });
}
function listenConsole(port, attempt = 0) {
  return new Promise((resolve, reject) => {
    const onErr = err => {
      consoleServer.removeListener('listening', onOk);
      if (err.code === 'EADDRINUSE' && process.env.RF_UPDATED === '1' && attempt < 30) {
        setTimeout(() => listenConsole(port, attempt + 1).then(resolve, reject), 300);
      } else if (err.code === 'EADDRINUSE' && attempt < 30) { listenConsole(port + 1, attempt + 1).then(resolve, reject); }
      else reject(err);
    };
    const onOk = () => { consoleServer.removeListener('error', onErr); resolve(port); };
    consoleServer.once('error', onErr);
    consoleServer.once('listening', onOk);
    consoleServer.listen(port, '127.0.0.1');
  });
}

await listMonitors();
await refreshSourceSize();
await refreshManualPeers();
await ensureAutoShares();
try {
  const hp = await listenHttps(Number(process.env.RF_PORT) || cfg.port);
  cfg.port = hp; saveConfig(cfg);
  let cp = Number(process.env.RF_CONSOLE_PORT) || cfg.consolePort || hp + 1;
  if (cp === hp) cp = hp + 1;
  state.consolePort = await listenConsole(cp);
  cfg.consolePort = state.consolePort; saveConfig(cfg);
  if (cfg.mobileConsole) await startMobileServer().catch(err => log(`手机接入启动失败：${err.message}`));
  if (cfg.phoneLink) await phoneService.start().catch(err => log(`手机被控端接入启动失败：${err.message}`));
} catch (err) {
  console.error('[fleet] 启动失败:', err.message);
  process.exit(1);
}
startTimers();
scheduleRelayRefresh(200);
if (udp) sendBeacon();
openConsoleOnce();
log('');
log(`  Remote Fleet 一体端 ${VERSION} (${process.platform}/${process.arch})`);
log(`  本机: ${cfg.name}   设备 ID: ${cfg.deviceId}   连接码: ${cfg.code}`);
log(`  控制台(仅本机): http://127.0.0.1:${state.consolePort}`);
if (cfg.mobileConsole) log(`  手机接入(控制端): 端口 ${cfg.mobilePort}（访问码 ${mobileCode()}，仅带码可访问）`);
if (cfg.phoneLink) log(`  手机被控端接入: 端口 ${cfg.phonePort}（配对码 ${cfg.phoneCode}，需 Android App 连接）`);
log(`  节点服务(wss): ${cfg.port}（/peer 直连, /relay 中继）  UDP 发现: ${DISC_PORT}`);
log(`  中继能力: ${cfg.relay ? '已开启' : '未开启（可在控制台打开）'}   禁止接管: ${cfg.blockInbound ? '是' : '否'}   仅查看: ${cfg.viewOnly ? '是' : '否'}`);
log(`  文件互读: ${cfg.fileShare !== false ? `开（已配对设备可只读浏览本机 ${(cfg.shares || []).filter(s => s.enabled !== false).length} 个磁盘/目录）` : '关'}`);
if (!native.ok) log(`  ⚠ ${native.message}（被控/键鼠不可用；控制台、中继、文件互读不受影响）`);
if (process.platform === 'darwin') log('macOS 提示：首次需授权「屏幕录制」与「辅助功能」，改完请重启本程序');
{
  const up = updater.snapshot();
  log(`自动更新: ${cfg.autoUpdate !== false ? '开' : '关'}（${process.env.RF_UPDATE_URL || cfg.updateUrl || DEFAULT_UPDATE_URL}）${up.from ? `，已从 ${up.from} 升级到 ${VERSION}` : ''}`);
}
log('状态: 空闲');
updater.start();

function shutdown() {
  log('退出');
  try { closeConsoleTabs('stopped'); } catch {}
  try { fsSvc.closeAll(); } catch {}
  try { phoneService.stop(); } catch {}
  try { stopMobileServer(); } catch {}
  try { guard.stop(); } catch {}
  try { stopClipWatcher(); } catch {}
  try { clipHelper?.child?.kill(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
