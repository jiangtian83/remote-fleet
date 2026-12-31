// Remote Fleet 控制台前端：只与本机后端（loopback /console WS）通信，所有 TLS/中继/加密由后端完成
import { openPreview } from './viewer.js';
const UI_VERSION = 'peer-v38'; // 与后端版本不一致时自动刷新页面，避免升级后还停留在旧界面
const $ = id => document.getElementById(id);
const els = {
  verTag: $('verTag'), stateDot: $('stateDot'), stateText: $('stateText'), dropHubBtn: $('dropHubBtn'),
  selfName: $('selfName'), selfMeta: $('selfMeta'), selfCode: $('selfCode'), selfState: $('selfState'),
  copyCodeBtn: $('copyCodeBtn'), tempCodeRow: $('tempCodeRow'), tempBtn: $('tempBtn'), revokeTempBtn: $('revokeTempBtn'), rotateBtn: $('rotateBtn'),
  ctrlBanner: $('ctrlBanner'), ctrlBannerText: $('ctrlBannerText'), ctrlBannerSub: $('ctrlBannerSub'), kickBtn: $('kickBtn'), queueNote: $('queueNote'),
  nativeWarn: $('nativeWarn'), nativeWarnText: $('nativeWarnText'), nativeWarnSub: $('nativeWarnSub'),
  optBlock: $('optBlock'), optViewOnly: $('optViewOnly'), optRelay: $('optRelay'), optIdle: $('optIdle'), saveIdleBtn: $('saveIdleBtn'),
  optClipLink: $('optClipLink'), optClipLinkAuto: $('optClipLinkAuto'),
  optAutoUpdate: $('optAutoUpdate'), updCur: $('updCur'), updState: $('updState'), updCheckBtn: $('updCheckBtn'), updNote: $('updNote'),
  optAllow: $('optAllow'), saveAllowBtn: $('saveAllowBtn'), optPublic: $('optPublic'), savePublicBtn: $('savePublicBtn'),
  manualAddr: $('manualAddr'), manualBtn: $('manualBtn'), manualList: $('manualList'), auditList: $('auditList'),
  grid: $('grid'), empty: $('empty'), peerHint: $('peerHint'), overview: $('overview'),
  session: $('session'), stage: $('stage'), screen: $('screen'), ime: $('ime'), hint: $('hint'),
  sessionTitle: $('sessionTitle'), sessionMeta: $('sessionMeta'), badgePath: $('badgePath'), badgeViewOnly: $('badgeViewOnly'),
  stats: $('stats'), backBtn: $('backBtn'), releaseBtn: $('releaseBtn'), qualityBtn: $('qualityBtn'), viewOnlyBtn: $('viewOnlyBtn'),
  diagBtn: $('diagBtn'), diagPanel: $('diagPanel'), clipBtn: $('clipBtn'), clipSyncChk: $('clipSyncChk'),
  uploadBtn: $('uploadBtn'), filesBtn: $('filesBtn'), filesPanel: $('filesPanel'), fileInput: $('fileInput'),
  displaySel: $('displaySel'), maxBtn: $('maxBtn'), fsExit: $('fsExit'),
  macCtl: $('macCtl'), dockBtn: $('dockBtn'), displayPrevBtn: $('displayPrevBtn'), displayNextBtn: $('displayNextBtn'),
  queueBox: $('queueBox'), queueText: $('queueText'), queueCancel: $('queueCancel'), reconnBox: $('reconnBox'),
  dropHint: $('dropHint'), uploadBar: $('uploadBar'), uploadFill: $('uploadFill'), uploadText: $('uploadText'),
  codeModal: $('codeModal'), codeTarget: $('codeTarget'), codeInput: $('codeInput'), codeCancel: $('codeCancel'), codeOk: $('codeOk'),
  toast: $('toast'),
  tabDevices: $('tabDevices'), tabFiles: $('tabFiles'), navSettings: $('navSettings'), navQuit: $('navQuit'),
  settingsPanel: $('settingsPanel'), settingsBackdrop: $('settingsBackdrop'), settingsClose: $('settingsClose'),
  mobileToggleBtn: $('mobileToggleBtn'), mobileState: $('mobileState'), mobileBody: $('mobileBody'), mobileCode: $('mobileCode'),
  mobileRotateBtn: $('mobileRotateBtn'), mobileKickBtn: $('mobileKickBtn'), mobileUrls: $('mobileUrls'),
  phoneToggleBtn: $('phoneToggleBtn'), phoneState: $('phoneState'), phoneBody: $('phoneBody'), phoneCode: $('phoneCode'),
  phoneRotateBtn: $('phoneRotateBtn'), phoneUrls: $('phoneUrls'), phoneList: $('phoneList'),
  clipChkLabel: $('clipChkLabel'), touchBar: $('touchBar'), tkRight: $('tkRight'), tkZoom: $('tkZoom'), tkMax: $('tkMax'), tkOrient: $('tkOrient'), mobileNotice: $('mobileNotice'),
  tkDock: $('tkDock'), tkPrev: $('tkPrev'), tkNext: $('tkNext'),
  codeModalTitle: $('codeModalTitle'), codeModalDesc: $('codeModalDesc'),
  filesView: $('filesView'), fileShareChk: $('fileShareChk'), filesRefresh: $('filesRefresh'),
  fileDevices: $('fileDevices'), myDiskList: $('myDiskList'),
  shareCrumb: $('shareCrumb'), shareStat: $('shareStat'), shareList: $('shareList')
};
let codePurpose = 'control';
let codeClipDir = 'push';

let sock = null;
let self = null;
let settings = {};
let updateInfo = null;
let peers = [];
let controller = { state: 'idle' };
let codes = { code: '', temp: [] };
let client = { mobile: false };   // 是否通过「手机接入」访问（手机浏览器 / 外网组网）
let mobileInfo = null;
let phoneInfo = null;
let session = null;          // 最近一次 session 事件（合并）
let pendingPeer = null;      // 正在连接/接管的设备
let composing = false;
let lastMove = 0;
let lastGridSig = '';
let lastAuditFetch = 0;
let lastFrameAt = 0;
let frameCount = 0;
let fpsFrames = [];
let diagOn = false;
let trusted = [];
try { trusted = JSON.parse(localStorage.getItem('rf_trusted') || '[]'); } catch { trusted = []; }
function saveTrusted() { try { localStorage.setItem('rf_trusted', JSON.stringify(trusted)); } catch {} }
const frameSize = new Map();
const pressedKeys = new Set();

function toast(text, err = false) {
  els.toast.textContent = text;
  els.toast.classList.remove('hidden', 'err');
  if (err) els.toast.classList.add('err');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => els.toast.classList.add('hidden'), 3600);
}
function sendCmd(action, payload = {}) {
  if (sock && sock.readyState === 1) sock.send(JSON.stringify({ type: 'cmd', action, ...payload }));
}
function postJson(url, body) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async res => { const data = await res.json().catch(() => ({})); return { ok: res.ok && data.ok !== false, status: res.status, ...data }; })
    .catch(err => ({ ok: false, error: err.message }));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmtSize = n => n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B';
const fmtDur = ms => { const s = Math.max(0, Math.round((ms || 0) / 1000)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const REASON_TEXT = {
  'released-by-user': '主动释放', 'released-by-controller': '控制端释放', 'kicked-by-local': '被控端断开',
  'idle-timeout': '无操作超时', 'blocked-by-switch': '被禁止接管', 'link-closed': '连接断开'
};
const STATE_TEXT = { idle: '空闲', controlled: '被控中', controlling: '操控中', offline: '离线' };

// ---------- 单标签与停止进程 ----------
const TAB_ID = (globalThis.crypto?.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
let tabRetired = false;
let bc = null;
try {
  bc = new BroadcastChannel('remote-fleet-console');
  bc.onmessage = ev => {
    const m = ev.data;
    if (!m || m.id === TAB_ID) return;
    if (m.type === 'hello' || m.type === 'close_tab') retireTab(m.reason || 'replaced');
  };
  bc.postMessage({ type: 'hello', id: TAB_ID, ts: Date.now() });
} catch {}

function showStoppedOverlay() {
  tabRetired = true;
  try { sock?.close(1000, 'stopped'); } catch {}
  try { bc?.close(); } catch {}
  document.title = 'Remote Fleet 已停止';
  document.body.innerHTML = '<div style="min-height:100vh;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;font-family:system-ui,sans-serif;color:#334155;background:#f8fafc"><div style="font-size:20px;font-weight:700">Remote Fleet 进程已停止</div><div style="font-size:13px;color:#64748b">远程控制、剪贴板互通与文件互读已断开；重新运行 start-fleet.bat / start-fleet.sh 可再次启动。</div></div>';
}

function retireTab(reason) {
  if (tabRetired) return;
  tabRetired = true;
  try { sock?.close(1000, reason || 'replaced'); } catch {}
  try { bc?.close(); } catch {}
  try { window.close(); } catch {}
  setTimeout(() => {
    if (window.closed) return;
    if (reason === 'stopped') { showStoppedOverlay(); return; }
    try { location.replace('about:blank'); } catch {}
  }, 250);
}

// ---------- 后端通道 ----------
function connectBackend() {
  if (tabRetired) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const s = new WebSocket(`${proto}://${location.host}/console`);
  sock = s;
  s.onopen = () => { if (sock === s) syncAudit(true); };
  s.onmessage = ev => {
    if (sock !== s) return;
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m && typeof m.type === 'string') handleServerMessage(m);
  };
  s.onclose = () => {
    if (sock !== s) return;
    sock = null;
    if (!tabRetired) setTimeout(connectBackend, 1200);
  };
  s.onerror = () => {};
}

function handleServerMessage(m) {
  if (m.type === 'close_tab') { retireTab(m.reason || 'replaced'); return; }
  if (m.type === 'refresh_tab') { try { window.focus(); } catch {} location.reload(); return; }
  if (m.type === 'init' && m.self && m.self.version && m.self.version !== UI_VERSION) {
    // 后端刚升级过：旧页面自动刷新成新版本界面（带防循环保护）
    try {
      const k = 'rf-ui-ver';
      if (sessionStorage.getItem(k) !== m.self.version) { sessionStorage.setItem(k, m.self.version); location.reload(); return; }
    } catch {}
  }
  switch (m.type) {
    case 'init':
      self = m.self; settings = m.settings || {}; peers = m.peers || []; controller = m.controller || controller;
      updateInfo = self.update || updateInfo;
      if (m.client) applyClientKind(!!m.client.mobile);
      renderSelf(); renderSettings(); renderUpdate(); renderPeers();
      if (!client.mobile) { refreshMobileInfo(); refreshPhoneInfo(); }
      // 本机（这台主控电脑）可能已有进行中的控制会话（电脑端或上一次手机页面发起的）：
      // 重新扫码 / 重新打开控制台就直接进入那个会话，而不是停在设备列表把手机当成另一台设备
      if (restoreSessionFromController()) {
        const nm = session?.peer?.name || '';
        toast(nm ? `已进入正在进行的控制会话：${nm}` : '已进入正在进行的控制会话');
      }
      break;
    case 'state':
      self = m.self; settings = m.settings || settings; peers = m.peers || []; controller = m.controller || controller;
      if (m.codes) codes = m.codes;
      if (self.update) updateInfo = self.update;
      renderSelf(); renderSettings(); renderUpdate(); renderPeers();
      if (isFilesOpen()) renderFileDevices();
      if (session && controller.state === 'idle' && session.status !== 'connecting') closeSessionUI(false);
      break;
    case 'update':
      if (m.update) { updateInfo = m.update; renderUpdate(); }
      break;
    case 'session':
      if (m.peer) pendingPeer = { ...(pendingPeer || {}), ...m.peer };
      renderSession(m);
      break;
    case 'frame':
      renderFrame(m);
      break;
    case 'ended':
      onSessionEnded(m);
      break;
    case 'toast':
      toast(m.message, !!m.err);
      break;
    case 'text_focus':
      // 被控端上点到了文本输入框（Mac / Windows 焦点探测）：手机端自动弹出软键盘
      if (isTouchClient() && session && session.status === 'connected' && !session.viewOnly && document.activeElement !== els.ime) {
        try { els.ime.focus({ preventScroll: true }); } catch { try { els.ime.focus(); } catch {} }
      }
      break;
    case 'trusted':
      if (m.peerId && !trusted.includes(m.peerId)) { trusted.push(m.peerId); saveTrusted(); }
      break;
    case 'upload_started':
      upload.activeId = m.id;
      if (upload.waiters.length) { upload.waiters.splice(0).forEach(r => r(m.id)); }
      break;
    case 'files':
      renderFiles(m.list || []);
      break;
    case 'file_progress':
      if (upload.activeId === m.id && m.total) {
        const pct = Math.round((m.received / m.total) * 100);
        showUploadBar(pct, `上传中… ${pct}%`);
      }
      break;
    case 'file_done':
      if (upload.activeId === m.id || upload.activeName) {
        showUploadBar(100, `完成：${m.name}`);
        setTimeout(() => els.uploadBar.classList.add('hidden'), 2200);
        upload.activeId = null;
        toast(`文件已保存到被控端 received/${m.name}（${fmtSize(m.size)}）`);
      }
      break;
    case 'file_error':
      toast(`文件传输失败：${m.error || '未知错误'}`, true);
      els.uploadBar.classList.add('hidden'); upload.activeId = null; download.current = null;
      break;
    case 'download_started':
      download.current = { id: m.id, name: m.name, chunks: [], bytes: 0, size: 0 };
      break;
    case 'file_data':
      onFileData(m);
      break;
    case 'clip':
      if (session && (session.clipSync || session.clipAuto)) applyRemoteClipboard(m);
      break;
    case 'clip_pushed':
      break;
  }
}

function onSessionEnded(m) {
  const err = !['released-by-user', 'released-by-controller'].includes(m.reason);
  closeSessionUI(true);
  if (m.message) toast(m.message, err && m.reason !== 'idle-timeout');
  else if (m.reason === 'idle-timeout') toast(m.message || '长时间无操作，已自动释放控制');
  const peer = peers.find(p => p.id === m.peerId);
  if (m.needCode && peer) setTimeout(() => openCodeModal(peer), 150);
  syncAudit(true);
}

// ---------- 本机信息与安全开关 ----------
function renderSelf() {
  if (!self) return;
  els.verTag.textContent = 'v' + (self.version || '').replace(/^peer-/, '');
  if (updateInfo && updateInfo.available) {
    els.verTag.classList.add('warn');
    els.verTag.title = `发现新版本 ${updateInfo.latest}${updateInfo.auto ? '，空闲时自动安装' : '，可在设置里更新'}`;
  } else {
    els.verTag.classList.remove('warn');
    els.verTag.title = '当前版本';
  }
  els.selfName.textContent = self.name;
  els.selfMeta.textContent = `${self.os}/${self.arch} · ${self.screen?.width || '?'}×${self.screen?.height || '?'} · 端口 ${self.port} · ID ${String(self.deviceId || '').slice(0, 8)}`;
  els.selfCode.textContent = codes.code || self.code || '------';
  const temps = (codes.temp || []).length ? codes.temp : (self.tempCodes || []);
  if (temps.length) {
    els.tempCodeRow.classList.remove('hidden');
    els.tempCodeRow.innerHTML = temps.map(t => {
      const left = Math.max(0, Math.round((t.exp - Date.now()) / 60000));
      return `临时码 <b>${t.code}</b>（约 ${left} 分钟后失效）`;
    }).join(' · ');
  } else els.tempCodeRow.classList.add('hidden');
  const parts = [];
  if (self.state === 'controlled') parts.push('本机正被远程控制中');
  else if (self.state === 'controlling') parts.push(`正在操控：${self.controlling?.targetName || '其他设备'}`);
  else parts.push(self.blockInbound ? '空闲（已禁止远程接管）' : '空闲：可被控制，也可接管其他设备');
  parts.push(self.fileShare === false ? '文件互读：关' : '文件互读：开（已配对电脑可只读看本机磁盘）');
  if (self.relay) parts.push('中继：开');
  if (self.hub && self.hub !== self.deviceId) parts.push('中继线路已接入' + (self.hubName ? '：' + self.hubName : ''));
  els.selfState.textContent = parts.join(' · ');
  if (els.dropHubBtn) els.dropHubBtn.classList.toggle('hidden', !(self.hub && self.hub !== self.deviceId));
  els.selfState.className = 'self-state' + (self.state === 'idle' ? '' : ' ' + (self.state === 'controlled' ? 'busy' : 'ctrl'));
  els.stateDot.className = 'dot' + (self.state === 'controlled' ? ' busy' : self.state === 'controlling' ? ' ctrl' : ' on');
  els.stateText.textContent = self.state === 'controlled' ? '本机被控中' : self.state === 'controlling' ? '正在操控其他设备' : '空闲';
  // 被控横幅
  if (self.state === 'controlled' && self.controlled) {
    els.ctrlBanner.classList.remove('hidden');
    els.ctrlBannerText.textContent = `${self.controlled.name} 正在控制本机`;
    els.ctrlBannerSub.textContent = `已连 ${fmtDur(Date.now() - self.controlled.since)} · 路径 ${self.controlled.path === 'relay' ? '中继' : self.controlled.path === 'lan' ? '局域网' : '直连'}${self.controlled.viewOnly ? ' · 仅查看' : ''}`;
  } else els.ctrlBanner.classList.add('hidden');
  // 原生依赖异常（例如在 WSL 里装依赖导致缺本平台原生包）：给出可读提示，而不是让程序直接崩
  const nv = self.native;
  if (nv && nv.ok === false) {
    els.nativeWarn.classList.remove('hidden');
    els.nativeWarnText.textContent = nv.message || '原生依赖异常';
    els.nativeWarnSub.textContent = (nv.hints || []).join('\n');
  } else if (els.nativeWarn) els.nativeWarn.classList.add('hidden');
  if (self.state === 'controlled' && self.queue) {
    els.queueNote.classList.remove('hidden');
    els.queueNote.textContent = `另有 ${self.queue} 台设备正在排队等待接管`;
  } else els.queueNote.classList.add('hidden');
  renderMobileNotice();
  renderManualPeers();
}
function renderManualPeers() {
  if (!els.manualList) return;
  const list = Array.isArray(self?.manualPeers) ? self.manualPeers : [];
  if (!list.length) { els.manualList.innerHTML = ''; renderManualPeers._sig = ''; return; }
  const sig = JSON.stringify(list.map(m => [m.host, m.port, m.id, m.name, m.online, m.isRelayHub]));
  if (sig === renderManualPeers._sig) return;
  renderManualPeers._sig = sig;
  els.manualList.innerHTML = list.map(m => {
    const addr = m.host ? `${m.host}:${m.port}` : '';
    const label = addr || '当前中继线路';
    const kind = m.isRelayHub ? '<span class="mtag relay">中继</span>' : '<span class="mtag">设备</span>';
    const st = m.online ? '' : '<span class="mtag off">离线</span>';
    const nm = m.name ? `<b>${escapeHtml(m.name)}</b>` : '';
    return `<div class="m-item"><span class="m-info">${kind}${st}${nm}<span class="m-addr">${escapeHtml(label)}</span></span><button class="mini" data-addr="${escapeHtml(addr)}" data-hub="${escapeHtml(m.isRelayHub ? (m.id || '') : '')}">删除</button></div>`;
  }).join('');
  els.manualList.querySelectorAll('button[data-addr]').forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true;
      const payload = { addr: btn.dataset.addr || undefined, hubId: btn.dataset.hub || undefined };
      const r = await postJson('/api/manual/remove', payload);
      toast(r.ok ? '已删除' + (payload.addr ? ' ' + payload.addr : '中继') : (r.error || '删除失败'), !r.ok);
      if (r.ok) renderManualPeers._sig = '';
      try { const s = await (await fetch('/api/self')).json(); self = { ...self, ...s }; renderSelf(); } catch {}
    };
  });
}
let settingsRendered = false;
function renderSettings() {
  const s = settings || {};
  if (!settingsRendered) {
    els.optBlock.checked = !!s.blockInbound;
    els.optViewOnly.checked = !!s.viewOnly;
    els.optRelay.checked = !!s.relay;
    if (els.optClipLink) els.optClipLink.checked = s.clipLink !== false;
    if (els.optClipLinkAuto) els.optClipLinkAuto.checked = s.clipLinkAuto !== false;
    els.optIdle.value = Math.max(1, Math.round((s.idleTimeoutMs || 600000) / 60000));
    els.optAllow.value = (s.allowList || []).join(', ');
    els.optPublic.value = s.publicAddr || '';
    settingsRendered = true;
  }
}

// ---------- 软件更新状态 ----------
function renderUpdate() {
  const u = updateInfo;
  if (!els.updCur) return;
  const cur = (u && u.current) || (self && self.version) || '';
  els.updCur.textContent = cur || '…';
  const auto = !!(settings || {}).autoUpdate && ((settings || {}).autoUpdate !== false);
  if (els.optAutoUpdate) els.optAutoUpdate.checked = settings.autoUpdate !== false;
  let stateText = '尚未检查', cls = '', note = '', btnText = '检查更新', btnDisabled = false;
  if (u) {
    switch (u.phase) {
      case 'checking': stateText = '检查中…'; note = '正在连接更新服务器'; btnDisabled = true; break;
      case 'downloading': stateText = '下载中…'; cls = 'warn'; note = `发现 ${u.latest}，正在下载更新包（${fmtSize(u.size || 0)}）`; btnDisabled = true; break;
      case 'ready':
        stateText = `发现新版 ${u.latest}`; cls = 'warn';
        if (u.auto && u.pending) note = '有远程会话进行中，空闲后自动安装并重启';
        else if (!u.auto) { note = u.notes || '开启「自动更新」可自动安装'; btnText = '立即更新'; }
        else note = '即将自动安装并重启';
        break;
      case 'installing': stateText = '安装中…'; cls = 'warn'; note = '正在校验并替换程序文件（保留配置与数据）'; btnDisabled = true; break;
      case 'restarting': stateText = '正在重启…'; cls = 'warn'; note = '即将以新版本重新启动'; btnDisabled = true; break;
      case 'latest': stateText = '已是最新版本'; cls = 'ok'; note = u.notes || ''; break;
      case 'error': stateText = '检查失败'; cls = 'err'; note = u.error || ''; break;
      default: stateText = u.available ? `发现新版 ${u.latest}` : '等待检查'; break;
    }
    if (u.updatedAt) {
      const t = new Date(u.updatedAt);
      const ts = `${t.getMonth() + 1}-${t.getDate()} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
      note = `${u.from ? `已从 ${u.from} 自动升级到 ${u.current}（${ts}）` : `最近更新：${ts}`}${note ? '；' + note : ''}`;
    }
  }
  els.updState.textContent = stateText;
  els.updState.className = 'upd-state' + (cls ? ' ' + cls : '');
  els.updNote.textContent = note;
  els.updCheckBtn.textContent = btnText;
  els.updCheckBtn.disabled = btnDisabled;
}

// ---------- 设备列表 ----------
function pathTags(p) {
  const out = [];
  const paths = p.paths || {};
  if (paths.lan) out.push('<span class="path-tag lan">局域网</span>');
  if (paths.manual) out.push('<span class="path-tag">直连</span>');
  if (paths.relay) out.push('<span class="path-tag relay">中继可达</span>');
  if (p.relay) out.push('<span class="path-tag relay-cap">可中继</span>');
  if (p.compatible === false) out.push('<span class="path-tag old">旧版需升级</span>');
  if (!out.length) out.push('<span class="path-tag">离线</span>');
  return out.join('');
}
function renderPeers() {
  const list = peers.filter(p => p.id !== self?.deviceId);
  els.empty.classList.toggle('hidden', list.length > 0);
  els.peerHint.textContent = list.length ? `共 ${list.length} 台` : '';
  const sig = JSON.stringify([self?.state, self?.controlling?.targetName || '', self?.deviceId,
    list.map(p => [p.id, p.online, p.state, p.name, p.os, p.screen?.width, p.screen?.height, p.latency, JSON.stringify(p.paths), p.relay, p.version, p.paired, p.kind || '']) ]);
  if (sig === lastGridSig) return;
  lastGridSig = sig;
  els.grid.innerHTML = '';
  for (const p of list) {
    const usable = p.online && p.compatible !== false;
    const card = document.createElement('div');
    card.className = 'card' + (usable ? '' : ' disabled');
    const preview = document.createElement('div');
    preview.className = 'preview';
    const mon = document.createElement('div'); mon.className = 'mon';
    const osTag = document.createElement('div'); osTag.className = 'os-tag';
    osTag.textContent = p.kind === 'phone' ? 'ANDROID · 手机被控端' : `${(p.os || '?').toUpperCase()}${p.arch ? ' · ' + p.arch : ''}`;
    preview.append(mon, osTag);
    const pstate = document.createElement('span');
    pstate.className = 'pstate ' + (p.online ? p.state : 'offline');
    pstate.textContent = p.online ? (STATE_TEXT[p.state] || p.state) : '离线';
    preview.append(pstate);
    if (p.online && p.latency) {
      const lat = document.createElement('span'); lat.className = 'lat';
      lat.textContent = `${p.latency} ms`;
      preview.append(lat);
    }
    const body = document.createElement('div');
    body.className = 'card-body';
    const info = document.createElement('div');
    const name = document.createElement('div'); name.className = 'name'; name.textContent = p.name;
    const sub = document.createElement('div'); sub.className = 'sub';
    sub.textContent = `${p.os || '?'} · ${p.screen?.width || '?'}×${p.screen?.height || '?'}${p.monitors > 1 ? ' · ' + p.monitors + ' 屏' : ''}`;
    info.append(name, sub);
    body.append(info);
    const isPhone = p.kind === 'phone';
    const pathRow = document.createElement('div'); pathRow.className = 'path-row';
    pathRow.innerHTML = isPhone
      ? '<span class="path-tag phone">手机 App 接入</span><span class="path-tag lan">已配对</span>'
      : pathTags(p) + (p.compatible === false ? '' : p.paired ? '<span class="path-tag lan">已配对 · 磁盘可互读</span>' : '<span class="path-tag">未配对</span>');
    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const btnFiles = document.createElement('button');
    btnFiles.textContent = '看文件';
    btnFiles.disabled = !usable;
    btnFiles.title = '只读浏览对方磁盘（首次需输入对方连接码，之后双方磁盘可互读）';
    btnFiles.onclick = ev => { ev.stopPropagation(); openFilesForPeer(p); };
    const btnCtl = document.createElement('button');
    btnCtl.className = 'primary';
    btnCtl.textContent = isPhone ? (p.online ? '远程控制' : '离线') : !p.online ? '远程控制' : p.compatible === false ? '需升级' : p.state !== 'idle' ? '排队控制' : '远程控制';
    btnCtl.disabled = !usable;
    btnCtl.onclick = ev => { ev.stopPropagation(); requestControl(p); };
    if (isPhone) actions.append(btnCtl); else actions.append(btnFiles, btnCtl);
    const clipActions = document.createElement('div');
    clipActions.className = 'clip-actions';
    const btnClipPush = document.createElement('button');
    btnClipPush.textContent = '发剪贴板';
    btnClipPush.disabled = !usable;
    btnClipPush.title = '把本机剪贴板（文字 / 图片 / 复制的文件）直接送到对方系统剪贴板，对方在任意输入框按 Ctrl+V / ⌘V 即可粘贴';
    btnClipPush.onclick = ev => { ev.stopPropagation(); clipAction(p, 'push'); };
    const btnClipPull = document.createElement('button');
    btnClipPull.textContent = '取剪贴板';
    btnClipPull.disabled = !usable;
    btnClipPull.title = '把对方系统剪贴板里的内容取回本机，本机直接 Ctrl+V / ⌘V 粘贴';
    btnClipPull.onclick = ev => { ev.stopPropagation(); clipAction(p, 'pull'); };
    clipActions.append(btnClipPush, btnClipPull);
    preview.onclick = () => requestControl(p);
    name.onclick = () => requestControl(p);
    card.append(preview, body, pathRow, actions);
    if (!isPhone) card.append(clipActions);
    els.grid.append(card);
  }
}

function requestControl(peer) {
  if (!peer.online) return toast('目标设备当前不可达', true);
  if (peer.compatible === false) return toast('对方还在跑旧版（peer-v1），请先用新包升级后再连接', true);
  if (!self) return toast('本机状态未就绪，请稍候', true);
  if (self.state === 'controlled') return toast('本机正被远程控制中，不能反向控制他人', true);
  if (controller.state !== 'idle') {
    // 本机已经在控制中（电脑端 / 之前的手机页面发起的会话还在，或本机正控制的就是这台）：
    // 直接进入正在进行的会话，不要把手机当成另一台设备去排队 / 报「本机已在控制中」
    if (restoreSessionFromController({ gesture: true })) {
      const cur = controller.peer?.name || peer.name || '';
      toast(cur ? `本机正在控制「${cur}」，已直接进入该会话` : '已进入正在进行的控制会话');
    }
    return;
  }
  pendingPeer = peer;
  // 手机被控端接入时已用配对码校验过，无需再输入 6 位连接码
  if (peer.kind === 'phone' || trusted.includes(peer.id)) startConnect(peer, {});
  else openCodeModal(peer);
}
function openCodeModal(peer, purpose = 'control') {
  codePurpose = purpose;
  pendingPeer = peer;
  els.codeTarget.textContent = peer.name;
  els.codeModalTitle.textContent = purpose === 'files' ? '看对方文件' : purpose === 'clip' ? '同步剪贴板' : '远程控制';
  els.codeModalDesc.textContent = purpose === 'files'
    ? '首次需要输入对方电脑上显示的 6 位连接码。输入一次后，双方磁盘自动只读互读，不用再设共享。'
    : purpose === 'clip'
      ? '首次需要输入对方电脑上显示的 6 位连接码。配对一次后，双方剪贴板就能直接互通（文字 / 图片 / 复制的文件），不用进远程控制。'
      : '首次连接需要目标电脑控制台上显示的 6 位连接码；配对成功后本机长期免码，同时双方磁盘可只读互读。';
  els.codeOk.textContent = purpose === 'files' ? '读取' : purpose === 'clip' ? '配对' : '连接';
  els.codeInput.value = '';
  els.codeModal.classList.remove('hidden');
  setTimeout(() => els.codeInput.focus(), 30);
}
function closeCodeModal() { els.codeModal.classList.add('hidden'); }
els.codeCancel.onclick = () => { closeCodeModal(); pendingPeer = null; };
els.codeModal.addEventListener('mousedown', ev => { if (ev.target === els.codeModal) { closeCodeModal(); pendingPeer = null; } });
els.codeOk.onclick = () => {
  const code = els.codeInput.value.trim();
  if (!/^\d{6}$/.test(code)) return toast('请输入 6 位数字连接码', true);
  const peer = pendingPeer;
  if (!peer) return closeCodeModal();
  const purpose = codePurpose;
  closeCodeModal();
  if (purpose === 'files') pairAndOpenFiles(peer, code);
  else if (purpose === 'clip') clipAction(peer, codeClipDir, code);
  else startConnect(peer, { code });
};
els.codeInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') els.codeOk.click(); });

// 跨机剪贴板直连：把本机剪贴板送到对方系统剪贴板 / 把对方的取回本机（不需要远程控制会话）
async function clipAction(peer, dir, code = '') {
  let r;
  try { r = await postJson(dir === 'push' ? '/api/clip/push' : '/api/clip/pull', { peer: peer.id, code }); }
  catch { return toast('请求失败，请稍后再试', true); }
  if (r && r.ok) {
    toast(dir === 'push'
      ? `已把${r.what || '剪贴板内容'}送到「${peer.name}」的剪贴板，去那边按 Ctrl+V / ⌘V 粘贴`
      : `已把「${peer.name}」的剪贴板取回本机，直接 Ctrl+V / ⌘V 粘贴`);
    return;
  }
  if (r && r.needCode) { codeClipDir = dir; openCodeModal(peer, 'clip'); return; }
  toast((r && r.error) || '操作失败', true);
}

function startConnect(peer, opts = {}) {
  showSessionLocal(peer, 'connecting');
  enterMobileTheater(true); // 手机端：自动全屏 + 尝试锁定横屏（必须在点按的手势内触发）
  sendCmd('connect', { peerId: peer.id, code: opts.code || '', viewOnly: !!opts.viewOnly });
}

// ---------- 会话界面 ----------
function showSessionLocal(peer, status) {
  session = { peer, status, claimed: false, viewOnly: false, lockMax: false, display: 0, clipSync: true, clipAuto: true, monitors: [], stats: null };
  autoLandscape = true;
  frameSize.delete(peer.id);
  clearScreen();
  els.session.classList.remove('hidden');
  els.overview.classList.add('hidden');
  els.filesView.classList.add('hidden');
  els.tabFiles.classList.remove('active');
  els.tabDevices.classList.add('active');
  document.body.classList.add('in-session');
  renderSession(session);
  applyForceLandscape();
}
function renderSession(m) {
  const isNewPeer = !session || !session.peer || session.peer.id !== m.peer?.id;
  const wasActive = session && ['connected'].includes(session.status);
  session = { ...(isNewPeer ? {} : session), ...m };
  if (m.peer) session.peer = m.peer;
  if (isNewPeer) { frameSize.delete(m.peer.id); clearScreen(); }
  if (isFilesOpen()) { els.session.classList.add('hidden'); document.body.classList.remove('in-session'); }
  else {
    els.session.classList.remove('hidden');
    els.overview.classList.add('hidden');
    document.body.classList.add('in-session');
  }
  const p = session.peer || {};
  els.sessionTitle.textContent = p.name || '设备';
  els.sessionMeta.textContent = `${p.os || ''} · ${p.screen?.width || '?'}×${p.screen?.height || '?'}`;
  // 路径徽标
  if (session.path) {
    els.badgePath.classList.remove('hidden');
    els.badgePath.textContent = session.path === 'relay' ? '中继线路（E2E 加密）' : session.path === 'phone' ? '手机 App 直连' : session.path === 'lan' ? '局域网直连' : '直连';
    els.badgePath.className = 'badge ' + (session.path === 'relay' ? '' : 'ok');
  } else els.badgePath.classList.add('hidden');
  els.badgeViewOnly.classList.toggle('hidden', !session.viewOnly);
  // 状态浮层
  const st = session.status;
  els.queueBox.classList.toggle('hidden', st !== 'queued');
  if (st === 'queued') els.queueText.textContent = `目标正忙，正在排队（第 ${session.queuePos || 1} 位）${session.current ? ' · 当前控制者：' + session.current : ''}`;
  els.reconnBox.classList.toggle('hidden', st !== 'reconnecting');
  if (st === 'reconnecting') els.reconnBox.textContent = `连接中断，正在自动重连（免连接码）…${session.attempt ? ' 第 ' + session.attempt + ' 次' : ''}`;
  if (st === 'connecting') { els.hint.textContent = '正在连接目标设备…'; els.hint.classList.remove('hidden'); }
  else if (st === 'connected' && !wasActive) { els.hint.classList.add('hidden'); }
  // 按钮状态
  els.qualityBtn.textContent = session.lockMax ? '画质：锁定最高' : '画质：自动';
  els.viewOnlyBtn.textContent = session.viewOnly ? '仅查看：开' : '仅查看：关';
  els.clipSyncChk.checked = !!(session.clipSync || session.clipAuto);
  // 手机被控端：不支持文件上传/下载与剪贴板协议，隐藏对应按钮；触屏设备显示底部操作栏
  const phoneSess = p.kind === 'phone';
  for (const b of [els.clipBtn, els.clipChkLabel, els.uploadBtn, els.filesBtn]) if (b) b.classList.toggle('hidden', phoneSess);
  if (phoneSess) els.filesPanel.classList.add('hidden');
  // Mac 专属：显示 Dock / 左右滑屏（按钮与触屏栏只在被控端是 macOS 时出现）
  const macT = isMacTarget();
  for (const el of [els.macCtl, els.tkDock, els.tkPrev, els.tkNext]) if (el) el.classList.toggle('hidden', !macT);
  if (els.touchBar) els.touchBar.classList.toggle('hidden', !document.body.classList.contains('has-touch'));
  if (typeof updateOrientButton === 'function') updateOrientButton();
  const tkVO = els.touchBar && els.touchBar.querySelector('button[data-tk="viewonly"]');
  if (tkVO) tkVO.classList.toggle('active', !!session.viewOnly);
  // 显示器下拉（仅变化时重建）
  const mons = session.monitors || [];
  const sig = mons.map(x => `${x.index}:${x.width}x${x.height}:${x.primary ? 1 : 0}`).join('|') + '@' + (session.display || 0);
  if (els.displaySel.dataset.sig !== sig) {
    els.displaySel.dataset.sig = sig;
    els.displaySel.innerHTML = '';
    if (!mons.length) {
      const o = document.createElement('option'); o.value = '0'; o.textContent = '主显示器'; els.displaySel.append(o);
    } else {
      for (const mo of mons) {
        const o = document.createElement('option');
        o.value = String(mo.index);
        o.textContent = `显示器 ${mo.index + 1} · ${mo.width}×${mo.height}${mo.primary ? '（主）' : ''}`;
        els.displaySel.append(o);
      }
      els.displaySel.value = String(session.display || 0);
    }
  }
  updateStatsText(session.stats);
  if (st === 'connected' && !wasActive) {
    if (!isFilesOpen() && !isTouchClient()) focusIme();
    requestAnimationFrame(fitStage);
    if (!session._clipHint) {
      session._clipHint = true;
      if (session.clipSync || session.clipAuto) {
        const clipHint = '剪贴板已互通：在本机复制文字 / 图片 / 文件后，直接到被控机按 Ctrl+V / ⌘V 粘贴即可（被控机复制的也会自动回到本机）';
        // 刚进会话如果正在显示横屏 / 连接提示，别立刻覆盖掉它，晚 3.2 秒再提示剪贴板
        if (!els.toast.classList.contains('hidden')) setTimeout(() => { if (session) toast(clipHint); }, 3200);
        else toast(clipHint);
      }
    }
  }
  if (st === 'connected' && !wasActive && session.recovered) toast('已重新连接并恢复画面');
  applyForceLandscape();
}
// 手机重新扫码 / 控制台页面新打开时，如果这台电脑已经有进行中的控制会话（后端 ctl 仍在 connected/queued/connecting），
// 直接把界面接回这个会话：手机端会立刻进入（触屏 + 竖屏时自动强制横屏铺满），不再把它当成另一台设备重新连。
function restoreSessionFromController(opts = {}) {
  if (session || tabRetired) return false;
  const c = controller || {};
  if (!c.state || c.state === 'idle' || !c.peer || !c.peer.id) return false;
  const known = peers.find(p => p.id === c.peer.id) || {};
  const peer = { ...c.peer, ...known, id: c.peer.id, name: known.name || c.peer.name || '设备', os: known.os || c.peer.os || '', screen: known.screen || c.peer.screen || null };
  const snap = {
    peer,
    status: c.state, claimed: !!c.claimed, viewOnly: !!c.viewOnly, lockMax: !!c.lockMax, display: c.display || 0,
    clipSync: c.clipSync !== false, clipAuto: c.clipAuto !== false, path: c.path || '', rtt: c.rtt || 0,
    stats: c.stats || null, queuePos: c.queuePos || 0, monitors: c.monitors || [], idleTimeoutMs: c.idleTimeoutMs
  };
  if (isFilesOpen()) showFilesView(false);
  showSessionLocal(peer, snap.status);
  if (!session) return false;
  session._clipHint = true; // 静默接回，不重复弹剪贴板提示
  renderSession(snap);
  if (snap.status === 'connected') els.hint.classList.add('hidden');
  if (opts.gesture) enterMobileTheater(true);
  else if (isTouchClient()) setTimeout(() => { if (session) applyForceLandscape(); }, 60);
  return true;
}
function updateStatsText(st, rtt) {
  if (!st) return;
  const r = rtt !== undefined ? rtt : controller.rtt;
  els.stats.textContent = `${st.name || ''}${st.lockMax ? '(锁)' : st.auto === false ? '' : '自动'} · ${st.fpsReal ?? st.fps ?? '?'} fps · ${st.kbps || 0} kbps${r ? ' · RTT ' + r + 'ms' : ''}`;
  if (diagOn) {
    els.diagPanel.textContent = [
      `档位   ${st.level} ${st.name}  ${st.lockMax ? '锁定最高' : st.auto ? '自动升降' : '手动'}`,
      `帧率   ${st.fpsReal ?? '?'} fps (上限 ${st.fps})`,
      `码率   ${st.kbps} kbps`,
      `采集   ${st.captureMs} ms / 编码 ${st.encodeMs} ms`,
      `网络   RTT ${r || '?'} ms · 发送积压 ${Math.round((st.buffered || 0) / 1024)} KB`,
      `丢帧   ${st.dropped} 帧 · 路径 ${session?.path || '-'}`
    ].join('\n');
  }
}
function closeSessionUI(showOverview = true) {
  session = null;
  autoLandscape = true;
  document.body.classList.remove('in-session');
  try { resetViewZoom(); } catch {}
  resetTouchBar();
  if (els.touchBar) els.touchBar.classList.add('hidden');
  pendingPeer = null;
  releasePressedKeys();
  composing = false;
  els.ime.value = '';
  try { els.ime.blur(); } catch {}
  els.session.classList.add('hidden');
  if (showOverview && !isFilesOpen()) els.overview.classList.remove('hidden');
  setMaximized(false);
  applyForceLandscape();
  clearScreen();
  els.filesPanel.classList.add('hidden');
  els.uploadBar.classList.add('hidden');
  els.hint.classList.remove('hidden');
  els.queueBox.classList.add('hidden');
  els.reconnBox.classList.add('hidden');
  els.dropHint.classList.add('hidden');
  upload.activeId = null; upload.activeName = '';
  download.current = null;
}
function exitSession() {
  if (!session && !pendingPeer) return;
  releasePressedKeys();
  sendCmd('release', {});
  // 后端会返回 ended(released-by-user)，这里先立即收界面
  setTimeout(() => { if (session) closeSessionUI(true); }, 400);
}
function isControllable() {
  return !!(session && session.status === 'connected' && session.claimed !== false && !session.viewOnly);
}

// ---------- 画面渲染 ----------
function renderFrame(msg) {
  if (!session || !session.peer) return;
  const id = session.peer.id;
  const prev = frameSize.get(id);
  frameSize.set(id, { width: msg.width, height: msg.height });
  if (!prev || prev.width !== msg.width || prev.height !== msg.height) requestAnimationFrame(fitStage);
  if (msg.stats) { session.stats = msg.stats; updateStatsText(msg.stats); }
  els.hint.classList.add('hidden');
  queueSessionFrame(msg);
}
// ---------- 远程鼠标指针（macOS 被控端画面不带指针，帧消息附带归一化坐标，这里画在 canvas 上） ----------
let remoteCursor = null;      // { x, y } 归一化 0~1；null 表示不显示
let lastCursorInputAt = 0;    // 本机最近一次发鼠标事件的时间：刚发出去 450ms 内以本机预测坐标为准，不被迟到的旧帧覆盖
let lastTouchPointerAt = 0;   // 最近一次触摸操作时间：触摸时在鼠标热点处画圆环，手指按在哪、热点就在哪
let lastFrameImg = null;
let cursorRedrawPending = false;
let frameDpr = 1;
// 统一画面变换：旋转 / 适配 / 缩放 / 平移全部在 canvas 2D 绘制里完成，DOM 完全不旋转。
// 帧像素 (fx,fy) → canvas 位图 (bx,by)：
//   bx = cw/2 + ox + (rot ? -(fy-fh/2) : (fx-fw/2)) * scale
//   by = ch/2 + oy + (rot ?  (fx-fw/2) : (fy-fh/2)) * scale
function viewParams() {
  const cv = els.screen;
  const cw = cv.width || 1, ch = cv.height || 1;
  const size = session?.peer ? frameSize.get(session.peer.id) : null;
  const fw = size?.width || cw, fh = size?.height || ch;
  const rot = isForcedLandscape();
  // 强制横屏时画面顺时针旋转 90°：旋转后的宽高是 fh × fw
  const base = rot ? Math.min(cw / fh, ch / fw) : Math.min(cw / fw, ch / fh);
  return { cw, ch, fw, fh, rot, base, scale: base * (viewZoom.s || 1), ox: viewZoom.ox, oy: viewZoom.oy };
}
function drawCursorOverlay(ctx, vp) {
  if (!remoteCursor) return;
  if (!Number.isFinite(remoteCursor.x) || !Number.isFinite(remoteCursor.y)) return;
  const fx = remoteCursor.x * vp.fw, fy = remoteCursor.y * vp.fh;
  const unit = frameDpr / Math.max(0.0001, vp.scale); // 补偿画面缩放，让箭头与触控环视觉大小恒定
  ctx.save();
  ctx.translate(fx, fy);
  ctx.scale(unit, unit);
  // 触摸屏操作时：在热点画一圈触控指示环（半径约 11 CSS 像素），让「点在哪 / 鼠标在哪」一眼对上
  if (Date.now() - lastTouchPointerAt < 2600) {
    ctx.beginPath(); ctx.arc(0, 0, 11, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,.20)'; ctx.fill();
    ctx.shadowColor = 'rgba(0,0,0,.65)'; ctx.shadowBlur = 3;
    ctx.lineWidth = 2.2; ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.stroke();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = 1.1; ctx.strokeStyle = 'rgba(17,24,39,.85)';
    ctx.beginPath(); ctx.arc(0, 0, 9.8, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(0, 0); ctx.lineTo(0, 15.5); ctx.lineTo(3.9, 12.1); ctx.lineTo(6.6, 18); ctx.lineTo(9.4, 16.7); ctx.lineTo(6.7, 10.9); ctx.lineTo(11.6, 10.6); ctx.closePath();
  ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 2.5; ctx.shadowOffsetX = 0; ctx.shadowOffsetY = 1;
  ctx.fillStyle = '#ffffff'; ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.lineWidth = 1.2; ctx.strokeStyle = '#111827'; ctx.lineJoin = 'round'; ctx.stroke();
  ctx.restore();
}
function drawFrameImg(ctx, img, vp) {
  ctx.save();
  ctx.translate(vp.cw / 2 + vp.ox, vp.ch / 2 + vp.oy);
  if (vp.rot) ctx.rotate(Math.PI / 2);
  ctx.scale(vp.scale, vp.scale);
  ctx.drawImage(img, -vp.fw / 2, -vp.fh / 2, vp.fw, vp.fh);
  drawCursorOverlay(ctx, vp);
  ctx.restore();
}
function refreshCursorOverlay() {
  if (!session) return;
  const cv = els.screen;
  if (!cv.width || !cv.height) return;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#0b1220'; ctx.fillRect(0, 0, cv.width, cv.height);
  if (lastFrameImg) { try { drawFrameImg(ctx, lastFrameImg, viewParams()); } catch {} }
}
function scheduleCursorOverlay() {
  if (cursorRedrawPending) return;
  cursorRedrawPending = true;
  requestAnimationFrame(() => { cursorRedrawPending = false; refreshCursorOverlay(); });
}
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
      if (!session) continue;
      fitCanvasSize();
      if (m.cursor !== undefined && Date.now() - lastCursorInputAt > 450) remoteCursor = m.cursor || null;
      const ctx = els.screen.getContext('2d');
      drawFrameImg(ctx, img, viewParams());
      lastFrameImg = img;
      fpsFrames.push(Date.now());
      const cut = Date.now() - 1000;
      while (fpsFrames.length && fpsFrames[0] < cut) fpsFrames.shift();
    } catch {}
  }
  sessionDrawing = false;
}
function clearScreen() {
  sessionFrame = null;
  lastFrameImg = null;
  remoteCursor = null;
  try { resetViewZoom(); } catch {}
  try { const ctx = els.screen.getContext('2d'); if (els.screen.width && els.screen.height) ctx.clearRect(0, 0, els.screen.width, els.screen.height); } catch {}
  const cv = els.screen;
  cv.style.width = ''; cv.style.height = '';
  if (cv.width && cv.height) { try { cv.getContext('2d').clearRect(0, 0, cv.width, cv.height); } catch {} }
}
function fitCanvasSize() {
  const cv = els.screen, stage = els.stage;
  if (!cv || !stage) return;
  const cssW = Math.max(1, Math.round(cv.clientWidth || stage.clientWidth || 1));
  const cssH = Math.max(1, Math.round(cv.clientHeight || stage.clientHeight || 1));
  frameDpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const bw = Math.round(cssW * frameDpr), bh = Math.round(cssH * frameDpr);
  if (cv.width !== bw) cv.width = bw;
  if (cv.height !== bh) cv.height = bh;
}
function fitStage() {
  if (!session || !session.peer) return;
  const cv = els.screen;
  const size = frameSize.get(session.peer.id) || { width: 16, height: 9 };
  if (!size.width || !size.height) return;
  const stage = els.stage;
  const cs = getComputedStyle(stage);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const availW = Math.max(0, stage.clientWidth - padX);
  const availH = Math.max(0, stage.clientHeight - padY);
  if (!availW || !availH) return;
  let w, h;
  if (isForcedLandscape()) {
    // 强制横屏：canvas 本身不旋转，铺满整个 stage；90° 旋转在 canvas 2D 绘制里完成
    w = availW; h = availH;
  } else {
    const ratio = size.width / size.height;
    const zoomed = els.session.classList.contains('maximized');
    const touch = document.body.classList.contains('has-touch');
    const fraction = zoomed ? 1 : touch ? 1 : 0.8;
    w = Math.min(availW * fraction, availH * fraction * ratio);
    h = w / ratio;
  }
  cv.style.width = Math.round(w) + 'px';
  cv.style.height = Math.round(h) + 'px';
  cv.style.transform = ''; cv.style.transformOrigin = ''; cv.style.willChange = '';
  fitCanvasSize();
  try { clampViewZoom(); } catch {}
  scheduleCursorOverlay();
}

// ---------- 输入转发 ----------
function focusIme() { if (session) { try { els.ime.focus({ preventScroll: true }); } catch { els.ime.focus(); } } }
function sendInput(event) {
  if (!isControllable() || !session || !session.peer) return;
  const size = frameSize.get(session.peer.id);
  if (size && size.width && size.height && (event.action === 'move' || event.action === 'down')
    && Number.isFinite(event.x) && Number.isFinite(event.y)) {
    const fx = Math.min(1, Math.max(0, event.x / size.width));
    const fy = Math.min(1, Math.max(0, event.y / size.height));
    lastCursorInputAt = Date.now();
    if (supportsCursorOverlay() && (!remoteCursor || !Number.isFinite(remoteCursor.x) || Math.abs(remoteCursor.x - fx) > 0.0005 || Math.abs(remoteCursor.y - fy) > 0.0005)) {
      remoteCursor = { x: fx, y: fy };
      scheduleCursorOverlay();
    }
  }
  sendCmd('input', { event: { ...event, viewWidth: size?.width || 0, viewHeight: size?.height || 0 } });
}
function supportsCursorOverlay() {
  // 手机被控端不叠加指针；Mac / Windows / Linux 桌面被控端的画面都不带系统指针，统一由控制端叠加显示
  return !!(session && session.peer && session.peer.kind !== 'phone');
}
function toViewCoords(clientX, clientY) {
  const size = session?.peer ? frameSize.get(session.peer.id) : null;
  if (!size || !size.width || !size.height) return null;
  const cv = els.screen;
  const rect = cv.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
  // canvas 没有任何 CSS transform，getBoundingClientRect 在真机上也始终准确；
  // 旋转 / 缩放 / 平移统一按 viewParams() 反算，触点与画出的箭头严格同源。
  const vp = viewParams();
  const bx = (clientX - rect.left) / rect.width * vp.cw;
  const by = (clientY - rect.top) / rect.height * vp.ch;
  const dbx = bx - vp.cw / 2 - vp.ox;
  const dby = by - vp.ch / 2 - vp.oy;
  const fx = vp.rot ? vp.fw / 2 + dby / vp.scale : vp.fw / 2 + dbx / vp.scale;
  const fy = vp.rot ? vp.fh / 2 - dbx / vp.scale : vp.fh / 2 + dby / vp.scale;
  if (fx < -0.5 || fx > vp.fw + 0.5 || fy < -0.5 || fy > vp.fh + 0.5) return null;
  return {
    x: Math.round(Math.min(1, Math.max(0, fx / vp.fw)) * size.width),
    y: Math.round(Math.min(1, Math.max(0, fy / vp.fh)) * size.height)
  };
}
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
  if (p) { sendInput({ action: 'move', ...p }); sendInput({ action: 'down', button: ['left', 'middle', 'right'][ev.button] || 'left' }); }
});
els.stage.addEventListener('mouseup', ev => {
  ev.preventDefault();
  sendInput({ action: 'up', button: ['left', 'middle', 'right'][ev.button] || 'left' });
});
els.stage.addEventListener('contextmenu', ev => ev.preventDefault());
els.stage.addEventListener('dragstart', ev => ev.preventDefault());
// 触控板双指左右滑（横向滚轮）：Mac 被控端上像 Mac 一样切换屏幕（多显示器切屏 / 单屏切桌面空间），
// 不再当无效的水平滚动发给被控端；普通上下滚动照旧。
let swipeAcc = 0, swipeLast = 0, swipeCoolUntil = 0;
els.stage.addEventListener('wheel', ev => {
  ev.preventDefault();
  if (isMacTarget() && isControllable() && Math.abs(ev.deltaX) > 0 && Math.abs(ev.deltaX) > Math.abs(ev.deltaY) * 1.2) {
    const now = Date.now();
    if (now < swipeCoolUntil) { swipeAcc = 0; swipeLast = now; return; }
    if (now - swipeLast > 450) swipeAcc = 0;
    swipeAcc += ev.deltaX;
    swipeLast = now;
    if (Math.abs(swipeAcc) >= 60) {
      const dir = swipeAcc > 0 ? 'right' : 'left';
      swipeAcc = 0;
      swipeCoolUntil = now + 800;
      switchScreenByGesture(dir);
    }
    return;
  }
  sendInput({ action: 'wheel', deltaY: ev.deltaY, deltaX: ev.deltaX });
}, { passive: false });

// 拖拽上传文件到画面
let dragDepth = 0;
els.stage.addEventListener('dragenter', ev => { ev.preventDefault(); if (isControllable()) { dragDepth++; els.dropHint.classList.remove('hidden'); } });
els.stage.addEventListener('dragover', ev => ev.preventDefault());
els.stage.addEventListener('dragleave', ev => { ev.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) els.dropHint.classList.add('hidden'); });
els.stage.addEventListener('drop', ev => {
  ev.preventDefault();
  dragDepth = 0; els.dropHint.classList.add('hidden');
  if (!isControllable()) return toast('尚未取得控制权', true);
  const file = ev.dataTransfer?.files?.[0];
  if (file) startUpload(file);
});

// ---------- 画面缩放 / 平移（手机端：双指捏合、触屏栏「缩放」按钮；单指始终控制鼠标） ----------
// 缩放 / 平移都作用在 canvas 2D 绘制变换里（ox/oy 为 canvas 位图像素），DOM 保持不旋转不缩放，
// 所以 toViewCoords() 与画出来的箭头始终使用同一套参数，真机上不会因旋转元素布局差异而错开。
const viewZoom = { s: 1, ox: 0, oy: 0 };
const VIEW_ZOOM_MIN = 1, VIEW_ZOOM_MAX = 6;
function clampViewZoom() {
  const cv = els.screen;
  if (!cv || !cv.width) return;
  viewZoom.s = Math.min(VIEW_ZOOM_MAX, Math.max(VIEW_ZOOM_MIN, viewZoom.s));
  if (viewZoom.s <= 1.001) { viewZoom.s = 1; viewZoom.ox = 0; viewZoom.oy = 0; return; }
  const vp = viewParams();
  const dw = (vp.rot ? vp.fh : vp.fw) * vp.scale;
  const dh = (vp.rot ? vp.fw : vp.fh) * vp.scale;
  const maxX = Math.max(0, (dw - vp.cw) / 2), maxY = Math.max(0, (dh - vp.ch) / 2);
  viewZoom.ox = Math.min(maxX, Math.max(-maxX, viewZoom.ox));
  viewZoom.oy = Math.min(maxY, Math.max(-maxY, viewZoom.oy));
}
function setViewZoom(next, anchorClientX, anchorClientY) {
  const cv = els.screen;
  if (!cv || !cv.width) return;
  const vp = viewParams();
  const prev = viewZoom.s;
  const ns = Math.min(VIEW_ZOOM_MAX, Math.max(VIEW_ZOOM_MIN, next));
  if (Math.abs(ns - prev) < 0.001) return;
  const r = cv.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const bx = ((anchorClientX ?? cx) - cx) / Math.max(1, r.width) * vp.cw;
  const by = ((anchorClientY ?? cy) - cy) / Math.max(1, r.height) * vp.ch;
  // 缩放前锚点相对画面中心的偏移为 bx - ox；缩放后保持锚点不动：ox' = bx - (bx - ox) * (ns / prev)
  viewZoom.ox = bx - (bx - viewZoom.ox) * (ns / prev);
  viewZoom.oy = by - (by - viewZoom.oy) * (ns / prev);
  viewZoom.s = ns;
  clampViewZoom();
  scheduleCursorOverlay();
  updateZoomLabel();
}
function panViewZoom(dx, dy) {
  if (viewZoom.s <= 1.001) return;
  const cv = els.screen;
  const r = cv.getBoundingClientRect();
  const k = cv.width / Math.max(1, r.width);
  viewZoom.ox += dx * k; viewZoom.oy += dy * k;
  clampViewZoom();
  scheduleCursorOverlay();
}
function resetViewZoom() {
  if (viewZoom.s === 1 && !viewZoom.ox && !viewZoom.oy) return;
  viewZoom.s = 1; viewZoom.ox = 0; viewZoom.oy = 0;
  scheduleCursorOverlay();
  updateZoomLabel();
}
function updateZoomLabel() {
  const b = els.tkZoom || (els.touchBar && els.touchBar.querySelector('button[data-tk="zoom"]'));
  if (b) b.textContent = viewZoom.s > 1.001 ? `缩放 ${viewZoom.s.toFixed(1)}×` : '缩放 1×';
}

// 移动端：单指始终控制鼠标（点按=点击，拖动=移动鼠标；放大后依然是 1:1 指向手指下面）；
// 双指捏合缩放画面；放大后双指拖动平移画面；未放大时双指上下滑 = 远端滚轮；点按不再自动唤起输入法
let touchState = { mode: null, startX: 0, startY: 0, startT: 0, moved: false, lastMove: 0, twoY: 0, lastMx: 0, lastMy: 0 };
function touchDist(a, b) { return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); }
function touchAvg(list) {
  let sx = 0, sy = 0;
  for (const t of list) { sx += t.clientX; sy += t.clientY; }
  return { x: sx / list.length, y: sy / list.length };
}
els.stage.addEventListener('touchstart', ev => {
  if (!isControllable()) return;
  ev.preventDefault();
  lastTouchPointerAt = Date.now();
  if (ev.touches.length >= 3) {
    // 三指左右滑：Mac 被控端上切换屏幕（多显示器）或桌面空间 / 全屏应用
    const a = touchAvg(ev.touches);
    touchState = { mode: isMacTarget() ? 'three' : null, startX: a.x, startY: a.y, startT: Date.now(), moved: false, lastMove: 0, twoY: 0, fired: false };
    return;
  }
  if (ev.touches.length === 1) {
    const t = ev.touches[0];
    touchState = { mode: 'single', startX: t.clientX, startY: t.clientY, startT: Date.now(), moved: false, lastMove: 0, twoY: 0, lastX: t.clientX, lastY: t.clientY };
    // 落指就把鼠标移到手指位置；之后的每次 move 都换算成同一位置的画面坐标
    const p = toViewCoords(t.clientX, t.clientY);
    if (p) sendInput({ action: 'move', ...p });
  } else if (ev.touches.length === 2) {
    const t0 = ev.touches[0], t1 = ev.touches[1];
    const cv = els.screen;
    const r = cv.getBoundingClientRect();
    const mxs = (t0.clientX + t1.clientX) / 2, mys = (t0.clientY + t1.clientY) / 2;
    const bx0 = (mxs - (r.left + r.width / 2)) / Math.max(1, r.width) * cv.width;
    const by0 = (mys - (r.top + r.height / 2)) / Math.max(1, r.height) * cv.height;
    touchState = {
      mode: 'two', startX: 0, startY: 0, startT: 0, moved: false, lastMove: 0,
      twoY: isForcedLandscape() ? -mxs : mys, d0: touchDist(t0, t1), pinch: false,
      s0: viewZoom.s, ox0: viewZoom.ox, oy0: viewZoom.oy,
      bx0, by0, lastMx: mxs, lastMy: mys
    };
  }
}, { passive: false });
els.stage.addEventListener('touchmove', ev => {
  if (!isControllable()) return;
  ev.preventDefault();
  lastTouchPointerAt = Date.now();
  if (ev.touches.length >= 3) {
    if (touchState.mode === 'three' && !touchState.fired && isMacTarget()) {
      const a = touchAvg(ev.touches);
      const dx = a.x - touchState.startX, dy = a.y - touchState.startY;
      // 同 Mac 触控板手势：手指左滑 → 右边下一个，右滑 → 左边上一个
      if (Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        touchState.fired = true;
        switchScreenByGesture(dx < 0 ? 'right' : 'left');
      }
    }
    return;
  }
  if (ev.touches.length === 1 && touchState.mode === 'single') {
    const t = ev.touches[0];
    if (Math.hypot(t.clientX - touchState.startX, t.clientY - touchState.startY) > 8) touchState.moved = true;
    const now = Date.now();
    if (now - touchState.lastMove >= 16) {
      touchState.lastMove = now;
      const p = toViewCoords(t.clientX, t.clientY);
      if (p) sendInput({ action: 'move', ...p });
    }
  } else if (ev.touches.length === 2) {
    if (touchState.mode !== 'two') return;
    const t0 = ev.touches[0], t1 = ev.touches[1];
    const d = touchDist(t0, t1);
    const mx = (t0.clientX + t1.clientX) / 2, my = (t0.clientY + t1.clientY) / 2;
    if (!touchState.pinch && touchState.d0 > 0 && Math.abs(d - touchState.d0) > 14) touchState.pinch = true;
    if (touchState.pinch) {
      // 以双指中点为锚缩放（同时跟随双指移动平移）；坐标都在 canvas 位图空间，旋转不影响
      const cv = els.screen;
      const r = cv.getBoundingClientRect();
      const nextS = Math.min(VIEW_ZOOM_MAX, Math.max(VIEW_ZOOM_MIN, touchState.s0 * (d / touchState.d0)));
      const bx = (mx - (r.left + r.width / 2)) / Math.max(1, r.width) * cv.width;
      const by = (my - (r.top + r.height / 2)) / Math.max(1, r.height) * cv.height;
      const w0x = (touchState.bx0 - touchState.ox0) / touchState.s0;
      const w0y = (touchState.by0 - touchState.oy0) / touchState.s0;
      viewZoom.s = nextS;
      viewZoom.ox = bx - w0x * nextS;
      viewZoom.oy = by - w0y * nextS;
      clampViewZoom();
      scheduleCursorOverlay();
      updateZoomLabel();
      return;
    }
    if (viewZoom.s > 1.02) {
      // 已放大：双指拖动平移画面（屏幕位移直接作用于画布显示）；单指仍然是在移动鼠标，永远指向手指所在位置
      const dx = mx - touchState.lastMx, dy = my - touchState.lastMy;
      touchState.lastMx = mx; touchState.lastMy = my;
      if (Math.abs(dx) + Math.abs(dy) > 0.5) panViewZoom(dx, dy);
      return;
    }
    const y = isForcedLandscape() ? -mx : my;
    const dy = y - touchState.twoY;
    touchState.twoY = y;
    if (Math.abs(dy) > 1) sendInput({ action: 'wheel', deltaY: dy * 3, deltaX: 0 });
  }
}, { passive: false });
els.stage.addEventListener('touchend', ev => {
  if (!isControllable()) return;
  ev.preventDefault();
  lastTouchPointerAt = Date.now();
  if (touchState.mode === 'single' && !touchState.moved && Date.now() - touchState.startT < 350) {
    const p = toViewCoords(touchState.startX, touchState.startY);
    if (p) {
      sendInput({ action: 'move', ...p });
      sendTapButton(touchBtnMode);
      if (touchBtnMode === 'right') { touchBtnMode = 'left'; if (els.tkRight) els.tkRight.classList.remove('active'); }
      // 点按画面不自动唤起输入法：只有被控端点了输入框回传 text_focus，或点触屏栏「键盘」按钮才弹
    }
  }
  if (ev.touches.length === 0) touchState.mode = null;
}, { passive: false });
els.stage.addEventListener('touchcancel', () => { touchState.mode = null; });
els.ime.addEventListener('compositionstart', () => { composing = true; });
els.ime.addEventListener('compositionend', () => { composing = false; flushImeText(); });
els.ime.addEventListener('input', () => { if (!composing) flushImeText(); });
function flushImeText() {
  const text = els.ime.value;
  if (!text) return;
  els.ime.value = '';
  sendInput({ action: 'type', text });
}
const SYS_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
els.ime.addEventListener('keydown', ev => {
  if (!session) return;
  if (ev.isComposing || ev.keyCode === 229) return;
  const printable = ev.key.length === 1;
  const mod = ev.ctrlKey || ev.metaKey || ev.altKey;
  if (printable && !mod) return;
  if (!SYS_KEYS.has(ev.key)) ev.preventDefault();
  if (ev.repeat) return;
  pressedKeys.add(ev.code);
  sendInput({ action: 'keyDown', code: ev.code, key: ev.key, text: '' });
});
els.ime.addEventListener('keyup', ev => {
  if (!session) return;
  if (ev.isComposing) return;
  if (!SYS_KEYS.has(ev.key)) ev.preventDefault();
  pressedKeys.delete(ev.code);
  sendInput({ action: 'keyUp', code: ev.code, key: ev.key });
});
function releasePressedKeys() {
  if (!pressedKeys.size) return;
  for (const code of pressedKeys) sendInput({ action: 'keyUp', code });
  pressedKeys.clear();
}
els.ime.addEventListener('blur', releasePressedKeys);
window.addEventListener('blur', releasePressedKeys);

// ---------- 全屏 / 手机横屏全屏 ----------
let cssMax = false;
function isTouchClient() { return document.body.classList.contains('has-touch'); }
// ---------- Mac 被控端专属：显示 Dock / 左右滑屏（peer-v30） ----------
function isMacTarget() { return String(session?.peer?.os || '').toLowerCase() === 'darwin'; }
function sendMacDock() {
  if (!isControllable()) return toast('尚未取得控制权', true);
  if (!isMacTarget()) return;
  lastTouchPointerAt = Date.now();
  sendInput({ action: 'dock' });
  toast('正在把鼠标移到被控 Mac 的 Dock 栏（自动隐藏的 Dock 会弹出）…');
  // 结果由被控端回执（controller_notice → toast）：自动隐藏的 Dock 会弹出来；常驻显示的则会把指针移到 Dock 上
}
// 左右滑屏：Mac 接了多块显示器时切换查看 / 操作的那块屏；只有一块屏时切换 Mac 的桌面空间 / 全屏应用（等同三指左右滑）
function switchScreenByGesture(dir) {
  if (!isControllable() || !isMacTarget()) return;
  dir = dir === 'left' ? 'left' : 'right';
  const mons = (session.monitors || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));
  if (mons.length > 1) {
    const cur = Number(session.display) || 0;
    let pos = mons.findIndex(mo => mo.index === cur);
    if (pos < 0) pos = 0;
    const next = mons[(pos + (dir === 'right' ? 1 : -1) + mons.length) % mons.length];
    if (next && next.index !== cur) {
      session.display = next.index;
      if (session.peer) { frameSize.delete(session.peer.id); clearScreen(); }
      sendCmd('subscribe', { display: next.index });
      toast(`已切到屏幕 ${mons.indexOf(next) + 1}/${mons.length}（${next.width}×${next.height}）`);
    }
    return;
  }
  sendInput({ action: 'space', dir });
  // 成功 / 只有 1 个桌面空间 / 已在最左边等结果，由被控端探测后回执提示
}
if (els.dockBtn) els.dockBtn.onclick = () => sendMacDock();
if (els.displayPrevBtn) els.displayPrevBtn.onclick = () => switchScreenByGesture('left');
if (els.displayNextBtn) els.displayNextBtn.onclick = () => switchScreenByGesture('right');
function applyMaxState(on) {
  els.session.classList.toggle('maximized', on);
  els.maxBtn.textContent = on ? '还原' : '全屏';
  els.fsExit.classList.toggle('hidden', !on || isTouchClient());
  if (els.tkMax) els.tkMax.textContent = on ? '退出全屏' : '横屏全屏';
  if (typeof updateOrientButton === 'function') updateOrientButton();
  requestAnimationFrame(fitStage);
  if (on && !isTouchClient()) focusIme();
}
function exitFullscreenAndUnlock() {
  try { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); } catch {}
  try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch {}
}
// 横屏锁定：Android Chrome 只有 HTTPS 安全上下文 + 全屏 + 用户手势内同步调用才生效；
// 明文 HTTP 手机接入 / iOS Safari / 微信内置等一律失败，由下面的 canvas 内 90° 旋转兜底（DOM 不旋转）
function lockLandscapeTry() {
  try {
    if (isTouchClient() && screen.orientation && typeof screen.orientation.lock === 'function') {
      const p = screen.orientation.lock('landscape');
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch {}
}
// ---------- 横屏 / 竖屏（peer-v38 重写） ----------
// 竖着拿手机时强制横屏：#session 不旋转，只有画面在 canvas 2D 里顺时针旋转 90°，
// 底部触屏栏保持水平排列且关键按钮始终可见；手机物理横过来后自动取消旋转。
// autoLandscape=true：竖屏视口自动横屏；点「转竖屏」/「退出全屏」置 false（回到竖屏普通界面）；
// 点「转横屏」/「横屏全屏」置回 true。任何时刻都能手动切换。
let flSig = '';
let autoLandscape = true;
function isForcedLandscape() { return document.body.classList.contains('force-landscape'); }
function isPortraitViewport() { return window.innerHeight > window.innerWidth + 20; }
function flWanted() {
  const s = els.session;
  return !!(isTouchClient() && autoLandscape && s && session && !s.classList.contains('hidden')
    && document.body.classList.contains('in-session') && isPortraitViewport());
}
function updateOrientButton() {
  const b = els.tkOrient;
  if (!b) return;
  // 物理竖屏时始终显示（无论当前是否强制横屏），随时可一键切换；物理横屏时本来就是横屏，隐藏按钮
  const show = isTouchClient() && !!session && isPortraitViewport();
  b.classList.toggle('hidden', !show);
  const land = isForcedLandscape();
  b.textContent = land ? '转竖屏' : '转横屏';
  b.classList.toggle('active', land);
}
function applyForceLandscape(quiet = false) {
  const s = els.session;
  if (!s) return;
  const on = flWanted();
  const cur = document.body.classList.contains('force-landscape');
  if (on) {
    const w = window.innerWidth, h = window.innerHeight;
    const sig = w + 'x' + h;
    if (sig !== flSig) {
      flSig = sig;
      s.style.setProperty('--fl-w', w + 'px');
      s.style.setProperty('--fl-h', h + 'px');
    }
  }
  if (on !== cur) {
    document.body.classList.toggle('force-landscape', on);
    if (!on) {
      s.style.removeProperty('--fl-w');
      s.style.removeProperty('--fl-h');
      flSig = '';
    }
    try { resetViewZoom(); } catch {}
    if (on) {
      try { window.scrollTo(0, 0); } catch {}
      if (!quiet) toast('已自动横屏：点底部「转竖屏」可切回竖屏普通界面');
    }
  }
  updateOrientButton();
  requestAnimationFrame(fitStage);
}
// 进入横屏全屏：requestFullscreen 与方向锁都在点击手势里同步发起；全屏被拒（HTTP / iOS / 微信）就退化为铺满 + canvas 内旋转
function enterLandscapeFullscreen(auto = false) {
  if (!isTouchClient() || !els.session || !session) return;
  autoLandscape = true;
  cssMax = true; applyMaxState(true);
  const req = els.session.requestFullscreen || els.session.webkitRequestFullscreen;
  if (!document.fullscreenElement && req) {
    try { const p = req.call(els.session, { navigationUI: 'hide' }); if (p && p.catch) p.catch(() => {}); } catch {}
  }
  lockLandscapeTry(); // 同步调用，部分浏览器要求全屏请求同一手势内；失败就靠画布旋转
  applyForceLandscape(); // 马上先把画面转成横屏（不等全屏结果 / 不依赖锁方向）
  requestAnimationFrame(fitStage);
}
// 进入手机会话时自动全屏并转横屏（requestFullscreen 必须在用户点按的手势里触发）
function enterMobileTheater(auto) {
  if (!isTouchClient() || !els.session || !session) return;
  enterLandscapeFullscreen(auto);
  const recheck = () => { if (session) { applyForceLandscape(true); requestAnimationFrame(fitStage); } };
  setTimeout(recheck, 300);
  setTimeout(recheck, 900);
  setTimeout(recheck, 1600);
}
function setMaximized(on) {
  if (!on) {
    cssMax = false;
    exitFullscreenAndUnlock();
    if (isTouchClient() && session) autoLandscape = false; // 主动退出全屏：回到竖屏普通会话
    applyMaxState(false);
    applyForceLandscape(true);
    updateOrientButton();
  } else {
    autoLandscape = true;
    applyMaxState(true);
    applyForceLandscape(true);
    updateOrientButton();
  }
}
function toggleMaximized() {
  if (!session) return;
  // 已全屏 / 已 CSS 铺满 / 正在竖屏强制横屏：点一下退出全屏并回到竖屏普通会话
  if (document.fullscreenElement || cssMax || isForcedLandscape()) {
    setMaximized(false);
    toast('已退出全屏横屏，回到竖屏普通界面；再点「横屏全屏」可重新进入');
    return;
  }
  enterLandscapeFullscreen(false);
}
// 触屏栏「转横屏 / 转竖屏」按钮：任何时刻都能切换，不依赖方向锁 / 全屏权限
function toggleOrientation() {
  if (!session || !isTouchClient()) return;
  if (isForcedLandscape()) {
    autoLandscape = false;
    cssMax = false;
    exitFullscreenAndUnlock();
    applyMaxState(false);
    applyForceLandscape(true);
    updateOrientButton();
    toast('已转成竖屏：点「转横屏」可再转回横屏');
  } else {
    autoLandscape = true;
    enterLandscapeFullscreen(false);
    updateOrientButton();
    toast('已转成横屏：点「转竖屏」可切回竖屏');
  }
}
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement === els.session) {
    cssMax = true; applyMaxState(true);
    if (isTouchClient() && isPortraitViewport()) autoLandscape = true;
    applyForceLandscape(true);
  } else {
    cssMax = false; applyMaxState(false);
    // 触屏：从全屏退出（系统手势 / 返回键 / 点了退出全屏）就是用户想回到竖屏普通会话，不要又强制旋转
    if (isTouchClient() && session) autoLandscape = false;
    try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch {}
    applyForceLandscape(true);
  }
  setTimeout(() => { if (session) { applyForceLandscape(true); requestAnimationFrame(fitStage); } }, 120);
});
els.fsExit.onclick = ev => { ev.stopPropagation(); setMaximized(false); };
// 防止手机浏览器把整页缩放 / 滑动（页面被缩放后触点坐标会整体偏移，看起来像「鼠标不跟手」）
document.addEventListener('gesturestart', ev => { if (session || document.body.classList.contains('in-session')) ev.preventDefault(); }, { passive: false });
document.addEventListener('gesturechange', ev => { if (session || document.body.classList.contains('in-session')) ev.preventDefault(); }, { passive: false });
document.addEventListener('dblclick', ev => { if (els.stage.contains(ev.target)) ev.preventDefault(); }, { passive: false });
let lastPortrait = isPortraitViewport();
window.addEventListener('resize', () => {
  const portrait = isPortraitViewport();
  // 竖屏 ↔ 横屏切换：还原缩放，让整块远端桌面重新适应新方向
  if (portrait !== lastPortrait && session) { lastPortrait = portrait; try { resetViewZoom(); } catch {} }
  applyForceLandscape(true);
  updateOrientButton();
  requestAnimationFrame(fitStage);
});
window.addEventListener('orientationchange', () => {
  requestAnimationFrame(() => { try { resetViewZoom(); } catch {} applyForceLandscape(true); updateOrientButton(); fitStage(); });
  // 个别手机浏览器旋转后要过一会儿才把新的 innerWidth/innerHeight 报上来：再兜底检查两次
  setTimeout(() => { if (session) { applyForceLandscape(true); fitStage(); } }, 260);
  setTimeout(() => { if (session) { applyForceLandscape(true); fitStage(); } }, 700);
});
// 自动横屏守护：有的手机浏览器旋转屏幕 / 地址栏收起时既不触发 resize 也不触发 orientationchange，
// 这里监听方向媒体查询、visualViewport，并在会话中定期核对一次，确保「自动横屏」不会莫名其妙失效。
function installMobileOrientationWatch() {
  const kick = () => { if (session) { applyForceLandscape(true); updateOrientButton(); requestAnimationFrame(fitStage); } };
  try {
    const mq = window.matchMedia('(orientation: portrait)');
    if (mq && mq.addEventListener) mq.addEventListener('change', () => { setTimeout(kick, 40); setTimeout(kick, 320); });
  } catch {}
  try { if (window.visualViewport) window.visualViewport.addEventListener('resize', kick); } catch {}
  setInterval(() => {
    if (!session) return;
    if (isTouchClient() && flWanted() !== isForcedLandscape()) kick();
    else updateOrientButton();
  }, 700);
}
installMobileOrientationWatch();
window.addEventListener('keydown', ev => {
  if (ev.key === 'F11' && session) { ev.preventDefault(); toggleMaximized(); }
  else if (ev.key === 'Escape' && cssMax && !document.fullscreenElement) setMaximized(false);
});

// ---------- 会话按钮 ----------
els.backBtn.onclick = exitSession;
els.releaseBtn.onclick = exitSession;
els.maxBtn.onclick = toggleMaximized;
els.queueCancel.onclick = exitSession;
els.qualityBtn.onclick = () => {
  if (!session) return;
  sendCmd('subscribe', { lockMax: !session.lockMax });
};
els.viewOnlyBtn.onclick = () => {
  if (!session) return;
  sendCmd('set_view_only', { on: !session.viewOnly });
};
els.diagBtn.onclick = () => {
  diagOn = !diagOn;
  els.diagPanel.classList.toggle('hidden', !diagOn);
  els.diagBtn.textContent = diagOn ? '诊断✓' : '诊断';
  if (diagOn && session?.stats) updateStatsText(session.stats);
};
els.displaySel.onchange = () => {
  if (!session) return;
  const idx = Number(els.displaySel.value) || 0;
  if (session.peer) { frameSize.delete(session.peer.id); clearScreen(); }
  sendCmd('subscribe', { display: idx });
};
els.clipSyncChk.onchange = () => {
  if (!session) return;
  const on = els.clipSyncChk.checked;
  sendCmd('subscribe', { clipSync: on, clipAuto: on, clipPersist: true });
  toast(on ? '剪贴板互通已开启：在本机复制文字 / 图片 / 文件，到被控机直接按 Ctrl+V / ⌘V 粘贴（被控机复制的也会回到本机）' : '剪贴板互通已关闭（本次及以后会话不再自动同步；可随时点「发送剪贴板」手动发一次）');
};
els.clipBtn.onclick = () => {
  if (!isControllable()) return toast('尚未取得控制权', true);
  sendCmd('clip_push', {});
};
async function applyRemoteClipboard(m) {
  const kind = m.kind || 'text';
  try {
    const r = await postJson('/api/clipboard', { kind, text: m.text, mime: m.mime, data: m.data, files: m.files });
    if (r && r.ok) {
      if (kind === 'image') toast('已同步被控端图片到本机剪贴板，可直接粘贴');
      else if (kind === 'files') toast(`已同步被控端文件（${(m.files || []).length} 个）到本机剪贴板，可直接粘贴`);
      return;
    }
    if (kind !== 'text') { toast('同步被控端剪贴板失败：' + (r?.error || '未知错误'), true); return; }
  } catch {}
  if (kind === 'text') {
    try { await navigator.clipboard.writeText(m.text || ''); return; } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = m.text || ''; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    } catch {}
  }
}

// ---------- 文件上传 / 下载 ----------
const upload = { activeId: null, activeName: '', waiters: [] };
const download = { current: null };
function showUploadBar(pct, text) {
  els.uploadBar.classList.remove('hidden');
  els.uploadFill.style.width = Math.max(0, Math.min(100, pct)) + '%';
  els.uploadText.textContent = text;
}
function b64encode(u8) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}
function b64decode(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}
async function startUpload(file) {
  if (!isControllable()) return toast('尚未取得控制权', true);
  if (!file) return;
  if (file.size > 50 * 1024 * 1024) return toast('文件超过 50MB 上限', true);
  if (download.current) return toast('请等待当前下载完成', true);
  upload.activeId = null; upload.activeName = file.name;
  const id = await new Promise(resolve => {
    upload.waiters.push(resolve);
    sendCmd('file_upload_begin', { name: file.name, size: file.size });
    setTimeout(() => resolve(null), 4000);
  });
  if (!id) { toast('被控端未确认接收文件', true); return; }
  showUploadBar(0, `上传 ${file.name} 0%`);
  const CHUNK = 96 * 1024;
  let sent = 0;
  while (sent < file.size) {
    if (!isControllable() || upload.activeId !== id) { els.uploadBar.classList.add('hidden'); return; }
    while (sock && sock.bufferedAmount > 1.5 * 1024 * 1024) await sleep(25);
    const slice = await file.slice(sent, sent + CHUNK).arrayBuffer();
    sendCmd('file_chunk', { id, data: b64encode(new Uint8Array(slice)) });
    sent += slice.byteLength;
    const pct = Math.round((sent / file.size) * 100);
    showUploadBar(pct, `上传 ${file.name} ${pct}%`);
    await sleep(5);
  }
  sendCmd('file_upload_end', { id });
}
els.uploadBtn.onclick = () => { if (!isControllable()) return toast('尚未取得控制权', true); els.fileInput.click(); };
els.fileInput.onchange = () => { const f = els.fileInput.files?.[0]; els.fileInput.value = ''; if (f) startUpload(f); };
els.filesBtn.onclick = () => {
  if (!isControllable()) return toast('尚未取得控制权', true);
  if (els.filesPanel.classList.contains('hidden')) {
    els.filesPanel.classList.remove('hidden');
    els.filesPanel.textContent = '正在读取被控端文件列表…';
    sendCmd('file_list');
  } else els.filesPanel.classList.add('hidden');
};
function renderFiles(list) {
  els.filesPanel.classList.remove('hidden');
  if (!list.length) { els.filesPanel.textContent = '远程会话文件传输（被控端 share/ 与 received/）暂无文件；想看对方磁盘里的文件，请点顶栏「文件」页签。'; return; }
  els.filesPanel.innerHTML = '';
  for (const f of list) {
    const item = document.createElement('span');
    item.className = 'fitem';
    const label = document.createElement('span');
    label.textContent = `${f.dir === 'received' ? 'received/' : 'share/'}${f.name} `;
    const size = document.createElement('small'); size.textContent = fmtSize(f.size);
    const btn = document.createElement('button');
    btn.className = 'mini primary'; btn.textContent = '下载';
    btn.onclick = () => {
      if (download.current) return toast('已有下载进行中', true);
      sendCmd('file_get', { name: f.name, dir: f.dir });
    };
    item.append(label, size, btn);
    els.filesPanel.append(item);
  }
}
function onFileData(m) {
  const cur = download.current;
  if (!cur || cur.id !== m.id) return;
  if (m.seq === 1 && m.name) cur.name = m.name;
  if (m.size) cur.size = m.size;
  const u8 = b64decode(m.data || '');
  cur.chunks.push(u8);
  cur.bytes += u8.length;
  const pct = cur.size ? Math.round((cur.bytes / cur.size) * 100) : 0;
  if (cur.bytes % (512 * 1024) < 100 * 1024 || m.last) showUploadBar(pct, `下载 ${cur.name} ${pct}%`);
  if (m.last) {
    const blob = new Blob(cur.chunks);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = cur.name || 'download';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    toast(`下载完成：${cur.name}（${fmtSize(cur.bytes)}）`);
    showUploadBar(100, `下载完成：${cur.name}`);
    setTimeout(() => els.uploadBar.classList.add('hidden'), 2000);
    download.current = null;
  }
}

// ---------- 文件互读（输入一次连接码，双方磁盘自动只读互读） ----------
const fstate = { myDisks: [], myShares: [], fileShare: true, paused: false, deviceId: '', shares: new Map(), sel: null, next: '', entries: [], listSeq: 0 };

function isFilesOpen() { return !els.filesView.classList.contains('hidden'); }
function showFilesView(on) {
  els.filesView.classList.toggle('hidden', !on);
  els.tabFiles.classList.toggle('active', on);
  els.tabDevices.classList.toggle('active', !on);
  if (on) {
    els.overview.classList.add('hidden');
    if (session) { els.session.classList.add('hidden'); try { els.ime.blur(); releasePressedKeys(); } catch {} }
  } else if (session) {
    els.overview.classList.add('hidden');
    els.session.classList.remove('hidden');
    if (session.status === 'connected' && !isTouchClient()) focusIme();
  } else {
    els.overview.classList.remove('hidden');
  }
}

async function refreshFilesView() {
  try {
    const sh = await fetch('/api/shares').then(x => x.json());
    fstate.fileShare = sh.fileShare !== false;
    fstate.paused = !!sh.paused;
    fstate.myDisks = Array.isArray(sh.disks) ? sh.disks : [];
    fstate.myShares = Array.isArray(sh.shares) ? sh.shares : [];
  } catch (err) { toast('读取本机磁盘状态失败：' + (err.message || err), true); }
  els.fileShareChk.checked = fstate.fileShare;
  renderFileDevices();
  renderMyDisks();
  if (fstate.deviceId) await selectDevice(fstate.deviceId);
  else {
    els.shareCrumb.textContent = '从左侧选择设备';
    els.shareStat.textContent = '';
    els.shareList.innerHTML = '';
  }
}

function renderFileDevices() {
  const box = els.fileDevices;
  if (!box) return;
  box.innerHTML = '';
  const list = (peers || []).filter(p => p.id !== self?.deviceId && p.compatible !== false);
  if (!list.length) {
    const e = document.createElement('div'); e.className = 'tree-empty';
    e.textContent = '还没有可读取的设备。其他电脑运行本程序后会自动出现在这里（同网段），跨网请在「设置」里手动添加。';
    box.append(e);
    return;
  }
  list.sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || (a.name || '').localeCompare(b.name || ''));
  for (const p of list) {
    const it = document.createElement('div');
    it.className = 'fdev' + (p.id === fstate.deviceId ? ' active' : '') + (p.online ? '' : ' offline');
    const nm = document.createElement('div'); nm.className = 'fdev-name';
    const dot = document.createElement('span'); dot.className = 'dot' + (p.online ? ' on' : '');
    const b = document.createElement('b'); b.textContent = p.name;
    nm.append(dot, b);
    const sub = document.createElement('small');
    sub.textContent = !p.online ? '离线' : p.paired ? '已配对 · 可互读' : '未配对 · 点击后输入对方连接码';
    it.append(nm, sub);
    it.onclick = () => {
      if (!p.online) return toast('设备当前离线', true);
      if (!p.paired && !trusted.includes(p.id)) { openCodeModal(p, 'files'); return; }
      selectDevice(p.id);
    };
    box.append(it);
  }
}

function renderMyDisks() {
  const box = els.myDiskList;
  box.innerHTML = '';
  const off = !fstate.fileShare;
  const custom = fstate.myShares.filter(s => s.kind !== 'disk');
  if (!fstate.myDisks.length && !custom.length) {
    box.innerHTML = '<div class="tree-empty">未检测到可共享的固定磁盘</div>';
    return;
  }
  if (off) {
    const hint = document.createElement('div'); hint.className = 'tree-empty';
    hint.textContent = '已关闭「允许对方读我的磁盘」，全部磁盘暂不开放。';
    box.append(hint);
  }
  for (const d of fstate.myDisks) {
    const lab = document.createElement('label'); lab.className = 'switch disk-item';
    const cb = document.createElement('input'); cb.type = 'checkbox';
    cb.checked = !!d.shared && d.enabled !== false;
    cb.disabled = off;
    const sp = document.createElement('span');
    const nm = document.createElement('b'); nm.textContent = d.name;
    const sm = document.createElement('small'); sm.textContent = `${fmtSize(d.size || 0)} · 只读`;
    sp.append(nm, sm);
    cb.onchange = async () => {
      cb.disabled = true;
      const r = cb.checked
        ? await postJson('/api/shares', { action: 'add-disk', root: d.root })
        : await postJson('/api/shares', { action: 'remove', id: d.id });
      if (!r.ok) toast(r.error || '操作失败', true);
      else toast(cb.checked ? `已开放 ${d.name}（只读）` : `已对对方隐藏 ${d.name}`);
      await afterLocalSharesChanged();
    };
    lab.append(cb, sp);
    box.append(lab);
  }
  for (const s of custom) {
    const it = document.createElement('div'); it.className = 'my-share';
    const info = document.createElement('div'); info.className = 'ms-info';
    const nm = document.createElement('b'); nm.textContent = s.name;
    const sm = document.createElement('small'); sm.textContent = `${s.path} · 只读`;
    info.append(nm, sm);
    const rm = document.createElement('button'); rm.className = 'mini'; rm.textContent = '移除';
    rm.onclick = async () => {
      const r = await postJson('/api/shares', { action: 'remove', id: s.id });
      if (!r.ok) return toast(r.error || '操作失败', true);
      await afterLocalSharesChanged();
    };
    it.append(info, rm);
    box.append(it);
  }
}

async function afterLocalSharesChanged() {
  try {
    const sh = await fetch('/api/shares').then(x => x.json());
    fstate.fileShare = sh.fileShare !== false;
    fstate.paused = !!sh.paused;
    fstate.myDisks = Array.isArray(sh.disks) ? sh.disks : [];
    fstate.myShares = Array.isArray(sh.shares) ? sh.shares : [];
  } catch {}
  renderMyDisks();
}

async function fetchPeerShares(peerId, code, force) {
  const q = new URLSearchParams({ peer: peerId });
  if (code) q.set('code', code);
  if (force) q.set('force', '1');
  let r;
  try { r = await fetch('/api/fs/shares?' + q.toString()).then(x => x.json()); }
  catch (err) { return { ok: false, error: err.message || '无法连接本机服务' }; }
  if (!r.ok) {
    const error = r.error || '读取失败';
    return { ok: false, error, needCode: !!r.needCode || /连接码/.test(error) };
  }
  const shares = (r.shares || []).map(s => ({ ...s, name: s.name || (s.kind === 'disk' ? '磁盘' : '共享目录') }));
  fstate.shares.set(peerId, shares);
  return { ok: true, shares };
}

async function selectDevice(peerId) {
  const peer = peers.find(p => p.id === peerId);
  fstate.deviceId = peerId;
  fstate.sel = null;
  renderFileDevices();
  els.shareCrumb.textContent = `${peer?.name || '设备'}`;
  els.shareStat.textContent = '';
  els.shareList.innerHTML = '<div class="share-empty">正在读取对方磁盘…</div>';
  const r = await fetchPeerShares(peerId, '', true);
  if (fstate.deviceId !== peerId || fstate.sel) return;
  if (!r.ok) {
    if (r.needCode && peer) { toast(r.error || '需要连接码', true); openCodeModal(peer, 'files'); return; }
    els.shareList.innerHTML = `<div class="share-empty err">${escapeHtml(r.error || '读取失败')}</div>`;
    return;
  }
  renderShareRoot(peer, r.shares);
}

function renderShareRoot(peer, shares) {
  els.shareCrumb.textContent = `${peer?.name || '设备'}`;
  els.shareStat.textContent = shares.length ? `${shares.length} 项` : '';
  const list = els.shareList;
  list.innerHTML = '';
  if (!shares.length) {
    list.innerHTML = '<div class="share-empty">对方没有开放任何磁盘（可能关闭了文件共享，或本机尚未被对方配对）</div>';
    return;
  }
  for (const sh of shares) {
    const row = document.createElement('div');
    row.className = 'srow dir';
    const tp = document.createElement('span'); tp.className = 'stype st-d'; tp.textContent = sh.kind === 'disk' ? '磁盘' : '目录';
    const nm = document.createElement('span'); nm.className = 'sname'; nm.textContent = sh.name;
    const hint = document.createElement('span'); hint.className = 'sact-hint'; hint.textContent = '只读';
    const open = document.createElement('button'); open.className = 'mini'; open.textContent = '打开';
    row.append(tp, nm, hint, open);
    row.onclick = () => selectShare(peer.id, sh.id, '', sh.name);
    list.append(row);
  }
}

async function openFilesForPeer(peer) {
  if (peer.compatible === false) return toast('对方版本过旧，请先用最新包升级', true);
  if (!peer.online) return toast('设备当前离线', true);
  if (peer.paired || trusted.includes(peer.id)) {
    fstate.deviceId = peer.id;
    fstate.sel = null;
    showFilesView(true);
    await refreshFilesView();
    return;
  }
  openCodeModal(peer, 'files');
}
async function pairAndOpenFiles(peer, code) {
  toast('正在验证连接码并读取对方磁盘…');
  const r = await fetchPeerShares(peer.id, code, true);
  if (!r.ok) {
    toast(r.error || '验证失败', true);
    if (r.needCode) { openCodeModal(peer, 'files'); return; }
    return;
  }
  if (!trusted.includes(peer.id)) { trusted.push(peer.id); saveTrusted(); }
  toast(`已与「${peer.name}」配对：双方磁盘可只读互读`);
  fstate.deviceId = peer.id;
  fstate.sel = null;
  showFilesView(true);
  await refreshFilesView();
}

function sharePeerName(peerId) {
  if (peerId === self?.deviceId) return '本机';
  return peers.find(p => p.id === peerId)?.name || String(peerId || '').slice(0, 8);
}
function shareRawUrl(sel, path, inline) {
  const p = new URLSearchParams({ peer: sel.peer, share: sel.share, path });
  if (inline) p.set('inline', '1');
  return '/api/fs/raw?' + p.toString();
}
function selectShare(peer, share, rel, shareName) {
  fstate.sel = { peer, share, rel: rel || '', shareName: shareName || '' };
  fstate.next = ''; fstate.entries = [];
  loadShareList(false);
}
function renderCrumb(sel, r) {
  const cr = els.shareCrumb;
  cr.innerHTML = '';
  const parts = sel.rel ? sel.rel.split('/') : [];
  const addLink = (text, go, last) => {
    const a = document.createElement('a');
    a.href = '#'; a.textContent = text; a.className = last ? 'crumb-cur' : '';
    if (!last && go) a.onclick = ev => { ev.preventDefault(); go(); };
    cr.append(a);
    if (!last) { const sep = document.createElement('span'); sep.className = 'crumb-sep'; sep.textContent = ' / '; cr.append(sep); }
  };
  addLink(sharePeerName(sel.peer), () => selectDevice(sel.peer), false);
  addLink(sel.shareName || r.name || '磁盘', () => selectShare(sel.peer, sel.share, '', sel.shareName), !parts.length);
  parts.forEach((p, i) => addLink(p, i === parts.length - 1 ? null : () => selectShare(sel.peer, sel.share, parts.slice(0, i + 1).join('/'), sel.shareName), i === parts.length - 1));
  if (sel.rel) {
    const up = document.createElement('button'); up.className = 'mini crumb-up'; up.textContent = '上级';
    up.onclick = () => selectShare(sel.peer, sel.share, parts.slice(0, -1).join('/'), sel.shareName);
    cr.append(up);
  }
}
function renderShareRows(entries, append) {
  const sel = fstate.sel;
  if (!sel) return;
  const list = els.shareList;
  if (!append && !entries.length) { list.innerHTML = '<div class="share-empty">空目录</div>'; return; }
  for (const e of entries) {
    const row = document.createElement('div');
    row.className = 'srow' + (e.type === 'd' ? ' dir' : '');
    const tp = document.createElement('span'); tp.className = 'stype st-' + e.type; tp.textContent = e.denied ? '不可读' : e.type === 'd' ? '目录' : e.type === 'f' ? '文件' : '链接';
    const nm = document.createElement('span'); nm.className = 'sname'; nm.textContent = e.name;
    const sz = document.createElement('span'); sz.className = 'ssize'; sz.textContent = e.type === 'f' && !e.denied ? fmtSize(e.size || 0) : '';
    const tm = document.createElement('span'); tm.className = 'stime';
    tm.textContent = e.mtime ? new Date(e.mtime).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
    const act = document.createElement('span'); act.className = 'sact';
    const childPath = sel.rel ? sel.rel + '/' + e.name : e.name;
    if (e.type === 'd' && !e.denied) {
      row.onclick = () => selectShare(sel.peer, sel.share, childPath, sel.shareName);
      const open = document.createElement('button'); open.className = 'mini'; open.textContent = '打开';
      open.onclick = ev => { ev.stopPropagation(); selectShare(sel.peer, sel.share, childPath, sel.shareName); };
      act.append(open);
    } else if (e.type === 'f' && !e.denied) {
      const fileEntry = { peer: sel.peer, share: sel.share, rel: childPath, name: e.name, size: e.size || 0 };
      row.className += ' file';
      row.title = '点击在线预览';
      row.onclick = () => openPreview(fileEntry);
      const pv = document.createElement('button'); pv.className = 'mini'; pv.textContent = '预览';
      pv.title = '在线浏览（图片 / 视频 / PDF / Word / Excel / PPT / 文本等任意类型）';
      pv.onclick = ev => { ev.stopPropagation(); openPreview(fileEntry); };
      act.append(pv);
      const dl = document.createElement('a'); dl.className = 'mini-link'; dl.textContent = '下载'; dl.href = shareRawUrl(sel, childPath, false); dl.setAttribute('download', e.name);
      dl.onclick = ev => ev.stopPropagation();
      act.append(dl);
    } else if (e.type === 'l') {
      const hint = document.createElement('span'); hint.className = 'sact-hint'; hint.textContent = '链接不跟随';
      act.append(hint);
    } else if (e.denied) {
      const hint = document.createElement('span'); hint.className = 'sact-hint'; hint.textContent = '无权限';
      act.append(hint);
    }
    row.append(tp, nm, sz, tm, act);
    list.append(row);
  }
}
async function loadShareList(append) {
  const sel = fstate.sel;
  if (!sel) return;
  const seq = ++fstate.listSeq;
  if (!append) { els.shareList.innerHTML = '<div class="share-empty">正在读取…</div>'; els.shareStat.textContent = ''; }
  const params = new URLSearchParams({ peer: sel.peer, share: sel.share, path: sel.rel, cursor: append ? (fstate.next || '') : '' });
  let r;
  try { r = await fetch('/api/fs/list?' + params.toString()).then(x => x.json()); }
  catch (err) { r = { ok: false, error: err.message }; }
  if (seq !== fstate.listSeq) return;
  if (!r.ok) {
    if (!append) { els.shareList.innerHTML = `<div class="share-empty err">${escapeHtml(r.error || '读取失败')}</div>`; renderCrumb(sel, {}); }
    return;
  }
  fstate.next = r.next || '';
  if (r.name && !sel.shareName) sel.shareName = r.name;
  renderCrumb(sel, r);
  if (!append) { els.shareList.innerHTML = ''; fstate.entries = []; }
  fstate.entries.push(...(r.entries || []));
  renderShareRows(r.entries || [], append);
  els.shareStat.textContent = `${r.total ?? fstate.entries.length} 项${r.next ? `（已加载 ${fstate.entries.length}）` : ''}`;
  if (r.next) {
    const s2 = seq, curSel = sel;
    setTimeout(() => { if (s2 === fstate.listSeq && fstate.sel === curSel) loadShareList(true); }, 30);
  }
}

els.tabDevices.onclick = () => showFilesView(false);
els.tabFiles.onclick = () => { showFilesView(true); refreshFilesView(); };
els.filesRefresh.onclick = () => { refreshFilesView(); };
els.fileShareChk.onchange = async () => {
  const on = els.fileShareChk.checked;
  const r = await postJson('/api/settings', { fileShare: on });
  if (!r.ok) { els.fileShareChk.checked = !on; return toast(r.error || '保存失败', true); }
  toast(on ? '已开启：已配对的电脑可只读浏览本机磁盘' : '已关闭：其他电脑无法读取本机文件');
  await refreshFilesView();
};

// ---------- 安全开关 / 连接码 / 手动添加 / 审计 ----------
async function saveSettings(patch) {
  const r = await postJson('/api/settings', patch);
  if (!r.ok) return toast(r.error || '保存失败', true);
  settingsRendered = false;
  if (r.settings) { settings = r.settings; renderSettings(); }
  toast('设置已保存');
}
function openSettings() {
  els.settingsPanel.classList.remove('hidden');
  settingsRendered = false;
  renderSettings();
  syncAudit(true);
  if (!client.mobile) { refreshMobileInfo(); refreshPhoneInfo(); }
}
function closeSettings() { els.settingsPanel.classList.add('hidden'); }
els.navSettings.onclick = openSettings;
async function dropCurrentHub(btn) {
  const hub = self?.hub;
  if (!hub) return;
  if (!confirm('断开当前中继？\n\n断开后只保留同一局域网或直连的设备；以后可在「设置 → 手动添加设备 / 中继」重新填写中继地址加入。')) return;
  if (btn) btn.disabled = true;
  const r = await postJson('/api/manual/remove', { hubId: hub });
  if (btn) btn.disabled = false;
  toast(r.ok ? '已断开中继' : (r.error || '断开失败'), !r.ok);
  renderManualPeers._sig = '';
  try { const s = await (await fetch('/api/self')).json(); self = { ...self, ...s }; renderSelf(); } catch {}
}
if (els.dropHubBtn) els.dropHubBtn.onclick = () => dropCurrentHub(els.dropHubBtn);
els.navQuit.onclick = async () => {
  if (!confirm('确定停止本机 Remote Fleet 进程吗？\n\n停止后远程控制、剪贴板互通与文件互读都会断开；重新运行 start-fleet.bat / start-fleet.sh 可再次启动。')) return;
  els.navQuit.disabled = true;
  try { await fetch('/api/quit', { method: 'POST', keepalive: true }); } catch {}
  showStoppedOverlay();
};
els.settingsClose.onclick = closeSettings;
els.settingsBackdrop.onclick = closeSettings;
window.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !els.settingsPanel.classList.contains('hidden')) closeSettings(); });
els.optBlock.onchange = () => saveSettings({ blockInbound: els.optBlock.checked });
els.optViewOnly.onchange = () => saveSettings({ viewOnly: els.optViewOnly.checked });
els.optRelay.onchange = () => saveSettings({ relay: els.optRelay.checked });
if (els.optClipLink) els.optClipLink.onchange = () => saveSettings({ clipLink: els.optClipLink.checked });
if (els.optClipLinkAuto) els.optClipLinkAuto.onchange = () => saveSettings({ clipLinkAuto: els.optClipLinkAuto.checked });
els.optAutoUpdate.onchange = () => saveSettings({ autoUpdate: els.optAutoUpdate.checked });
els.updCheckBtn.onclick = async () => {
  const u = updateInfo || {};
  els.updCheckBtn.disabled = true;
  els.updState.textContent = '检查中…'; els.updState.className = 'upd-state'; els.updNote.textContent = '';
  try {
    if (u.available && u.phase === 'ready' && u.auto === false) {
      const r = await postJson('/api/update/apply', {});
      if (!r.ok) { toast(r.error || '更新失败', true); updateInfo = r; renderUpdate(); }
      else toast('正在安装新版并重启…');
      return;
    }
    const r = await postJson('/api/update/check', {});
    updateInfo = r;
    if (!r.ok) toast('检查更新失败：' + (r.error || '未知错误'), true);
    else if (r.phase === 'latest') toast('当前已是最新版本 ' + r.current);
    else if (r.available) toast(`发现新版本 ${r.latest}${r.auto ? '，空闲时自动安装' : '，点击「立即更新」安装'}`);
    renderUpdate();
  } catch (err) {
    toast('检查更新失败：' + (err.message || err), true);
    els.updCheckBtn.disabled = false;
  }
};
els.saveIdleBtn.onclick = () => {
  const mins = Math.max(1, Math.min(1440, Number(els.optIdle.value) || 10));
  saveSettings({ idleTimeoutMs: mins * 60000 });
};
els.saveAllowBtn.onclick = () => saveSettings({ allowList: els.optAllow.value.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean) });
els.savePublicBtn.onclick = () => saveSettings({ publicAddr: els.optPublic.value.trim() });
els.tempBtn.onclick = async () => {
  const raw = window.prompt('临时连接码有效分钟数（1 ~ 1440）：', '10');
  if (raw == null) return;
  const r = await postJson('/api/code', { action: 'temp', minutes: Number(raw) || 10 });
  if (!r.ok) return toast(r.error || '生成失败', true);
  toast(`已生成临时码：${r.temp?.[r.temp.length - 1]?.code || ''}（过期自动失效）`);
};
els.revokeTempBtn.onclick = async () => {
  const r = await postJson('/api/code', { action: 'revoke-temp' });
  if (r.ok) toast('临时码已全部作废');
};
els.rotateBtn.onclick = async () => {
  const r = await postJson('/api/code', { action: 'rotate' });
  if (r.ok) toast('连接码已更换（已配对设备仍免码）');
};
els.copyCodeBtn.onclick = async () => {
  const code = codes.code || self?.code;
  if (!code) return toast('请在目标电脑本机打开控制台查看连接码', true);
  try { await navigator.clipboard.writeText(code); toast('连接码已复制'); }
  catch { toast('复制失败，请手动记录：' + code, true); }
};
els.kickBtn.onclick = async () => {
  const r = await postJson('/api/control/kick', {});
  toast(r.ok ? '已立即断开远程控制' : (r.error || '当前没有控制者'), !r.ok);
};
els.manualBtn.onclick = async () => {
  const addr = els.manualAddr.value.trim();
  if (!addr) return toast('请输入对方 IP 或 IP:端口', true);
  els.manualBtn.disabled = true;
  try {
    const r = await postJson('/api/manual', { addr });
    if (!r.ok) return toast(r.error || '添加失败', true);
    if (r.peer?.isRelayHub) toast('已添加中继 ' + (r.peer.name || addr) + '；接入同一中继的电脑会出现在设备列表');
    else toast('已添加设备 ' + (r.peer?.name || addr) + (r.peer?.relay ? '（可作中继）' : ''));
    els.manualAddr.value = '';
  } finally { els.manualBtn.disabled = false; }
};
els.manualAddr.addEventListener('keydown', ev => { if (ev.key === 'Enter') els.manualBtn.click(); });

// ---------- 手机接入（控制端）与手机被控端（Android App）----------
function applyClientKind(mobile) {
  client.mobile = !!mobile;
  document.body.classList.toggle('client-mobile', client.mobile);
  let coarse = false;
  try { coarse = matchMedia('(pointer: coarse)').matches || ('ontouchstart' in window); } catch {}
  if (coarse || client.mobile) document.body.classList.add('has-touch');
  if (client.mobile && els.navQuit) els.navQuit.classList.add('hidden');
  renderMobileNotice();
}
// 手机端醒目标注：手机只是代替这台电脑当主控（本机控制台的远程界面），不是手机自己在控制别人
function renderMobileNotice() {
  const box = els.mobileNotice;
  if (!box) return;
  box.classList.toggle('hidden', !client.mobile);
  if (!client.mobile) { box._html = ''; box.innerHTML = ''; return; }
  const nm = (self && self.name) || '这台电脑';
  const html = `📱 <b>手机 = 「${escapeHtml(nm)}」的主控界面（代替这台电脑）</b>：下面的设备列表、连接码、配对关系、中继与安全开关都属于电脑「${escapeHtml(nm)}」，手机只负责显示画面和转发点击 / 键盘，本身不发现、不配对、也不直接连接其他电脑。` +
    `<br>电脑关机或关闭「手机接入」后手机立即断开。进入控制后自动<b>横屏全屏</b>：双指捏合或点「缩放」放大，放大后单指移动鼠标、双指拖动平移画面；触屏栏「转横屏 / 转竖屏」可随时切换横竖屏。`;
  if (box._html === html) return;
  box._html = html;
  box.innerHTML = html;
}
function renderMobileBox() {
  if (!els.mobileToggleBtn || !mobileInfo) return;
  const on = !!mobileInfo.enabled;
  els.mobileToggleBtn.textContent = on ? '关闭手机接入' : '开启手机接入';
  els.mobileToggleBtn.classList.toggle('primary', !on);
  els.mobileToggleBtn.classList.toggle('danger', on);
  els.mobileState.textContent = on ? `已开启 · 端口 ${mobileInfo.port}${mobileInfo.clients ? ` · 已连接 ${mobileInfo.clients} 台手机` : ''}` : '未开启';
  els.mobileBody.classList.toggle('hidden', !on);
  if (!on) return;
  els.mobileCode.textContent = mobileInfo.code || '—';
  const urls = mobileInfo.urls || [];
  const sig = JSON.stringify(urls.map(u => [u.ip, u.url, mobileInfo.port]));
  if (renderMobileBox._sig === sig) return;
  renderMobileBox._sig = sig;
  if (!urls.length) { els.mobileUrls.innerHTML = '<div class="phone-tip">未检测到可用地址：请先连接 Wi-Fi / 有线网络；外网请先在「设置 → 手动添加设备 / 中继」接入中继（新版中继会自动出现中继二维码）。</div>'; return; }
  els.mobileUrls.innerHTML = urls.map(u => `<div class="phone-qr"><div class="qr-box">${u.qr}</div><div class="qr-info"><b>${escapeHtml(u.ip)}</b><small>${escapeHtml(u.name || '')}</small><small>${escapeHtml(u.plain || '')}</small></div></div>`).join('');
}
async function refreshMobileInfo() {
  if (client.mobile) return;
  try { const r = await fetch('/api/mobile').then(x => x.json()); if (r && r.ok) { mobileInfo = r; renderMobileBox(); } } catch {}
}
function renderPhoneBox() {
  if (!els.phoneToggleBtn || !phoneInfo) return;
  const on = !!phoneInfo.enabled;
  els.phoneToggleBtn.textContent = on ? '关闭手机被控端' : '开启手机被控端';
  els.phoneToggleBtn.classList.toggle('primary', !on);
  els.phoneToggleBtn.classList.toggle('danger', on);
  els.phoneState.textContent = on ? `已开启 · 端口 ${phoneInfo.port}${phoneInfo.phones?.length ? ` · 在线 ${phoneInfo.phones.length} 台` : ''}` : '未开启';
  els.phoneBody.classList.toggle('hidden', !on);
  if (!on) return;
  els.phoneCode.textContent = phoneInfo.code || '—';
  const urls = phoneInfo.urls || [];
  const sig = JSON.stringify([urls.map(u => [u.addr, u.url]), phoneInfo.paired, phoneInfo.phones, phoneInfo.code, phoneInfo.port]);
  if (renderPhoneBox._sig === sig) return;
  renderPhoneBox._sig = sig;
  els.phoneUrls.innerHTML = urls.length
    ? urls.map(u => `<div class="phone-qr"><div class="qr-box">${u.qr}</div><div class="qr-info"><b>${escapeHtml(u.addr)}</b><small>${escapeHtml(u.name || '')}</small><small>手机 App 填写此地址 + 配对码</small></div></div>`).join('')
    : '<div class="phone-tip">未检测到可用地址：请先连接 Wi-Fi / 有线网络；外网请先在「设置 → 手动添加设备 / 中继」接入中继。</div>';
  const paired = phoneInfo.paired || [];
  els.phoneList.innerHTML = paired.length
    ? paired.map(p => `<div class="m-item"><span class="m-info"><span class="mtag ${p.online ? 'relay' : 'off'}">${p.online ? '在线' : '离线'}</span><b>${escapeHtml(p.name || 'Android 手机')}</b></span><button class="mini" data-remove="${escapeHtml(p.id)}">移除</button></div>`).join('')
    : '<div class="phone-tip">还没有手机接入：在手机上打开 App 填写上方地址与配对码。</div>';
  els.phoneList.querySelectorAll('button[data-remove]').forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true;
      const r = await postJson('/api/phone', { remove: btn.dataset.remove });
      if (r.ok) { phoneInfo = r; renderPhoneBox(); toast('已移除该手机'); }
      else { btn.disabled = false; toast(r.error || '移除失败', true); }
    };
  });
}
async function refreshPhoneInfo() {
  if (client.mobile) return;
  try { const r = await fetch('/api/phone').then(x => x.json()); if (r && r.ok) { phoneInfo = r; renderPhoneBox(); } } catch {}
}
if (els.mobileToggleBtn) {
  els.mobileToggleBtn.onclick = async () => {
    const want = !(mobileInfo && mobileInfo.enabled);
    if (want && !confirm('开启手机接入？\n\n开启后，同一局域网或经中继拿到访问码/二维码的手机浏览器可以操作本机控制台（包括控制其他电脑）。不用时请及时关闭。')) return;
    els.mobileToggleBtn.disabled = true;
    const r = await postJson('/api/mobile', { enabled: want });
    els.mobileToggleBtn.disabled = false;
    if (!r.ok) return toast(r.error || '操作失败', true);
    mobileInfo = r; renderMobileBox._sig = ''; renderMobileBox();
    toast(want ? '手机接入已开启：用手机扫二维码即可打开控制台' : '手机接入已关闭，旧链接与已连接手机全部失效');
  };
  els.mobileRotateBtn.onclick = async () => {
    const r = await postJson('/api/mobile', { rotate: true });
    if (r.ok) { mobileInfo = r; renderMobileBox._sig = ''; renderMobileBox(); toast('访问码已更换：旧链接失效，需重新扫码'); }
    else toast(r.error || '操作失败', true);
  };
  els.mobileKickBtn.onclick = async () => {
    const r = await postJson('/api/mobile', { action: 'kick' });
    if (r.ok) { mobileInfo = r; renderMobileBox(); toast('已断开所有手机'); }
    else toast(r.error || '操作失败', true);
  };
  els.phoneToggleBtn.onclick = async () => {
    const want = !(phoneInfo && phoneInfo.enabled);
    if (want && !confirm('开启手机被控端接入？\n\n开启后，局域网内装有被控端 App 并知道配对码的手机可以主动连入，出现在设备列表里由你控制。仅在可信网络使用，不用时请关闭。')) return;
    els.phoneToggleBtn.disabled = true;
    const r = await postJson('/api/phone', { enabled: want });
    els.phoneToggleBtn.disabled = false;
    if (!r.ok) return toast(r.error || '操作失败', true);
    phoneInfo = r; renderPhoneBox._sig = ''; renderPhoneBox();
    toast(want ? '手机被控端接入已开启：按界面提示在手机 App 填写地址与配对码' : '手机被控端接入已关闭');
  };
  els.phoneRotateBtn.onclick = async () => {
    const r = await postJson('/api/phone', { action: 'rotate' });
    if (r.ok) { phoneInfo = r; renderPhoneBox._sig = ''; renderPhoneBox(); toast('配对码已更换（已配对手机不受影响）'); }
    else toast(r.error || '操作失败', true);
  };
}

// ---------- 触屏操作栏（手机 / 平板浏览器）----------
let touchBtnMode = 'left';       // 下一次点按的按键：left | right
let touchMods = { ctrl: false, alt: false };
function touchModCodes() {
  const out = [];
  if (touchMods.ctrl) out.push({ code: 'ControlLeft', key: 'Control' });
  if (touchMods.alt) out.push({ code: 'AltLeft', key: 'Alt' });
  return out;
}
function clearTouchMods() {
  touchMods.ctrl = false; touchMods.alt = false;
  if (els.touchBar) els.touchBar.querySelectorAll('button[data-tk="ctrl"],button[data-tk="alt"]').forEach(b => b.classList.remove('active'));
}
function resetTouchBar() {
  touchBtnMode = 'left';
  if (els.tkRight) els.tkRight.classList.remove('active');
  clearTouchMods();
}
function sendTapButton(button) {
  const mods = touchModCodes();
  for (const m of mods) sendInput({ action: 'keyDown', code: m.code, key: m.key, text: '' });
  sendInput({ action: 'down', button });
  setTimeout(() => {
    sendInput({ action: 'up', button });
    for (const m of mods) sendInput({ action: 'keyUp', code: m.code, key: m.key });
  }, 40);
  clearTouchMods();
}
function sendKeyTap(code, key) {
  if (!isControllable()) return;
  const mods = touchModCodes();
  for (const m of mods) sendInput({ action: 'keyDown', code: m.code, key: m.key, text: '' });
  sendInput({ action: 'keyDown', code, key, text: '' });
  setTimeout(() => {
    sendInput({ action: 'keyUp', code, key });
    for (const m of mods) sendInput({ action: 'keyUp', code: m.code, key: m.key });
  }, 40);
  clearTouchMods();
}
if (els.touchBar) {
  els.touchBar.addEventListener('click', ev => {
    const btn = ev.target.closest('button[data-tk]');
    if (!btn) return;
    const tk = btn.dataset.tk;
    if (tk === 'leave') { resetTouchBar(); resetViewZoom(); exitSession(); return; }
    if (tk === 'zoom') {
      // 循环切换缩放档位：适应 → 2× → 3× → 4× → 适应（放大后单指移动鼠标，双指拖动平移画面）
      const levels = [1, 2, 3, 4];
      const next = levels.find(v => v > viewZoom.s + 0.05) ?? 1;
      if (next === 1) { resetViewZoom(); toast('画面已还原为适应屏幕'); }
      else { setViewZoom(next); toast(`已放大 ${next}×：单指移动鼠标，双指拖动平移画面；再点「缩放」还原`); }
      return;
    }
    if (tk === 'orient') { toggleOrientation(); return; }
    if (tk === 'keyboard') {
      if (document.activeElement === els.ime) { try { els.ime.blur(); } catch {} toast('已收起键盘'); }
      else { focusIme(); toast('已唤起键盘，可直接打字（回车 / 退格 / Esc 用上方按钮）；点它可再收起'); }
      return;
    }
    if (tk === 'max') { toggleMaximized(); return; }
    if (tk === 'dock') {
      if (!isMacTarget()) return;
      if (!isControllable()) return toast('尚未取得控制权', true);
      sendMacDock();
      return;
    }
    if (tk === 'prev' || tk === 'next') { switchScreenByGesture(tk === 'next' ? 'right' : 'left'); return; }
    if (tk === 'viewonly') {
      if (!session) return;
      const next = !session.viewOnly;
      sendCmd('set_view_only', { on: next });
      btn.classList.toggle('active', next);
      toast(next ? '仅查看已开启：只显示画面，不再向对方发送键鼠' : '仅查看已关闭：可继续操作');
      return;
    }
    if (tk === 'right') {
      touchBtnMode = touchBtnMode === 'right' ? 'left' : 'right';
      els.tkRight.classList.toggle('active', touchBtnMode === 'right');
      toast(touchBtnMode === 'right' ? '右键模式：下一次点按为鼠标右键' : '已切回左键');
      return;
    }
    if (tk === 'ctrl') { touchMods.ctrl = !touchMods.ctrl; btn.classList.toggle('active', touchMods.ctrl); return; }
    if (tk === 'alt') { touchMods.alt = !touchMods.alt; btn.classList.toggle('active', touchMods.alt); return; }
    if (!isControllable()) return toast('尚未取得控制权', true);
    if (tk === 'esc') return sendKeyTap('Escape', 'Escape');
    if (tk === 'tab') return sendKeyTap('Tab', 'Tab');
    if (tk === 'enter') return sendKeyTap('Enter', 'Enter');
    if (tk === 'backspace') return sendKeyTap('Backspace', 'Backspace');
    if (tk === 'wheelup') return sendInput({ action: 'wheel', deltaY: -240, deltaX: 0 });
    if (tk === 'wheeldown') return sendInput({ action: 'wheel', deltaY: 240, deltaX: 0 });
  });
}

async function syncAudit(force = false) {
  const now = Date.now();
  if (!force && now - lastAuditFetch < 2500) return;
  lastAuditFetch = now;
  try {
    const r = await fetch('/api/audit?limit=8').then(x => x.json());
    const items = r.items || [];
    if (!items.length) { els.auditList.textContent = '暂无审计记录'; return; }
    els.auditList.innerHTML = items.map(it => {
      const d = new Date(it.start || it.ts);
      const t = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      if (it.kind === 'fs_read') {
        return `<div class="audit-item"><b>${escapeHtml(it.reader?.name || '?')}</b> 读取 ${escapeHtml(it.share || '共享')}/${escapeHtml(it.path || '')} · ${fmtSize(it.bytes || 0)} · ${t}</div>`;
      }
      return `<div class="audit-item"><b>${escapeHtml(it.controller?.name || '?')}</b> · ${t} · ${fmtDur(it.durationMs)} · ${REASON_TEXT[it.reason] || it.reason || ''}${it.path === 'relay' ? ' · 中继' : ''}</div>`;
    }).join('');
  } catch {}
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

setInterval(() => { if (session) renderSelf(); }, 1000);
setInterval(() => {
  if (isFilesOpen()) renderFileDevices();
  if (!els.settingsPanel.classList.contains('hidden')) { syncAudit(); if (!client.mobile) { refreshMobileInfo(); refreshPhoneInfo(); } }
  if (session && session.status === 'connected' && controller.rtt) updateStatsText(session.stats, controller.rtt);
}, 2000);
connectBackend();
