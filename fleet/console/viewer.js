// 控制台文件在线预览：图片 / PDF / 视频 / 音频 / 文本代码 / CSV / Word / Excel / PPT / 任意二进制（信息+十六进制）
// 所有内容都从本机环回接口 /api/fs/raw 读取，渲染均用 DOM API + textContent，不执行文件里的脚本
import { renderDocx, renderXlsx, renderPptx, renderCsv } from './office.js';

const SETS = {
  image: new Set(['png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif', 'apng']),
  video: new Set(['mp4', 'webm', 'ogv', 'm4v', 'mov', 'mkv', 'avi', 'wmv', 'flv', 'mpeg', 'mpg', '3gp']),
  audio: new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'weba', 'wma']),
  pdf: new Set(['pdf']),
  csv: new Set(['csv', 'tsv']),
  docx: new Set(['docx', 'docm', 'dotx']),
  xlsx: new Set(['xlsx', 'xlsm', 'xltx', 'xltm']),
  pptx: new Set(['pptx', 'pptm', 'ppsx', 'potx']),
  legacy: new Set(['doc', 'xls', 'ppt', 'wps', 'et', 'dps', 'odt', 'ods', 'odp', 'rtf', 'pages', 'numbers', 'key']),
  text: new Set([
    'txt', 'log', 'md', 'markdown', 'json', 'jsonl', 'xml', 'ini', 'yml', 'yaml', 'toml', 'conf', 'cfg', 'properties', 'env',
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'css', 'scss', 'less', 'html', 'htm', 'vue', 'svelte', 'astro',
    'py', 'java', 'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'pl', 'lua', 'r', 'swift', 'kt', 'kts', 'dart', 'scala', 'm', 'mm',
    'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1', 'sql', 'gradle', 'cmake', 'makefile', 'dockerfile', 'gitignore', 'editorconfig',
    'srt', 'ass', 'ssa', 'vtt', 'lrc', 'tex', 'diff', 'patch', 'gitlog', 'csv', 'tsv', 'nfo', 'info'
  ])
};
const KIND_LABEL = {
  image: '图片', video: '视频', audio: '音频', pdf: 'PDF 文档', csv: '表格', docx: 'Word 文档', xlsx: 'Excel 表格',
  pptx: 'PPT 演示文稿', legacy: '旧版 Office 文档', text: '文本', binary: '二进制文件'
};
const NATIVE_OPEN = new Set(['image', 'video', 'audio', 'pdf', 'text']);
const CODE_HINTS = new Set(['makefile', 'dockerfile', 'gitignore', 'editorconfig']);

let els = null;
let seq = 0;
let blobUrls = [];
let currentName = '';

function ensureDom() {
  if (els) return els;
  els = {
    modal: document.getElementById('pvModal'), box: document.querySelector('#pvModal .pv-box'),
    body: document.getElementById('pvBody'), name: document.getElementById('pvName'), meta: document.getElementById('pvMeta'),
    kind: document.getElementById('pvKind'), dl: document.getElementById('pvDl'), open: document.getElementById('pvOpen'),
    close: document.getElementById('pvClose')
  };
  els.close.onclick = closePreview;
  els.modal.addEventListener('mousedown', ev => { if (ev.target === els.modal) closePreview(); });
  window.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && els && !els.modal.classList.contains('hidden')) { ev.stopPropagation(); closePreview(); }
  }, true);
  return els;
}

function cleanup() {
  for (const u of blobUrls) { try { URL.revokeObjectURL(u); } catch {} }
  blobUrls = [];
  if (els && els.body) {
    for (const m of els.body.querySelectorAll('video, audio')) { try { m.pause(); m.removeAttribute('src'); m.load(); } catch {} }
    els.body.innerHTML = '';
  }
}
export function closePreview() {
  if (!els) return;
  seq++;
  cleanup();
  els.modal.classList.add('hidden');
}

function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  if (n < 1024 ** 3) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 ** 3).toFixed(2) + ' GB';
}
function extOf(name) {
  const base = String(name || '').split('/').pop();
  const i = base.lastIndexOf('.');
  if (i <= 0) return '';
  const e = base.slice(i + 1).toLowerCase();
  return e.length > 12 ? '' : e;
}
function kindOf(ext) {
  for (const [k, set] of Object.entries(SETS)) if (set.has(ext)) return k;
  return 'binary';
}
function rawUrl(entry, inline) {
  const p = new URLSearchParams({ peer: entry.peer, share: entry.share, path: entry.rel });
  if (inline) p.set('inline', '1');
  return '/api/fs/raw?' + p.toString();
}
function node(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

async function fetchBytes(url, range) {
  const headers = {};
  if (range) headers.Range = range;
  const res = await fetch(url, { headers, cache: 'no-store' });
  if (!res.ok) {
    let msg = `读取失败（HTTP ${res.status}）`;
    try {
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('json')) { const j = await res.json(); if (j && j.error) msg = j.error; }
    } catch {}
    const e = new Error(msg); e.status = res.status; throw e;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  const cr = res.headers.get('content-range') || '';
  const m = /\/(\d+)\s*$/.exec(cr);
  const total = m ? Number(m[1]) : (buf.byteLength + (range ? 0 : 0));
  return { buf, total, respTotal: m ? Number(m[1]) : buf.byteLength };
}

function decodeText(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch {}
  try { return new TextDecoder('gb18030').decode(bytes); } catch {}
  return new TextDecoder('utf-8').decode(bytes);
}
function looksLikeText(bytes) {
  const n = Math.min(bytes.length, 8192);
  if (!n) return true;
  let ctrl = 0;
  for (let i = 0; i < n; i++) { const b = bytes[i]; if (b === 0) return false; if (b < 9 || (b > 13 && b < 32)) ctrl++; }
  if (ctrl / n > 0.02) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n)); return true; } catch {}
  try { new TextDecoder('gb18030', { fatal: true }).decode(bytes.subarray(0, n)); return true; } catch { return false; }
}

function showNote(text) { if (text) els.body.append(node('div', 'pv-footnote', text)); }
function showErr(err, entry) {
  const box = node('div', 'pv-msg pv-msg-err');
  box.append(node('strong', '', '无法预览'));
  box.append(node('p', '', (err && err.message) || '读取文件失败'));
  const p = node('p', 'pv-msg-tip', '可能是对方设备离线、已关闭文件共享，或文件类型不受支持。也可以直接下载后查看。');
  box.append(p);
  els.body.append(box);
}

async function renderText(entry, url, opts = {}) {
  els.body.innerHTML = '';
  const LIMIT = 2 * 1024 * 1024;
  const { buf, total } = await fetchBytes(url, `bytes=0-${LIMIT - 1}`);
  const truncated = total > buf.length;
  let text = decodeText(buf);
  const MAXCHAR = 1500000;
  let cutByChar = false;
  if (text.length > MAXCHAR) { text = text.slice(0, MAXCHAR); cutByChar = true; }
  const pre = node('pre', 'pv-text');
  pre.textContent = text;
  els.body.append(pre);
  if (truncated || cutByChar) showNote(`文件较大（${fmtSize(total)}），这里只显示开头部分，完整内容请下载查看。`);
  else showNote('只读浏览 · 原样显示，不做任何改动');
}

function hexDump(bytes, limit = 1024) {
  const n = Math.min(bytes.length, limit);
  const lines = [];
  for (let i = 0; i < n; i += 16) {
    const chunk = bytes.subarray(i, Math.min(n, i + 16));
    const hex = [...chunk].map(b => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
    let asc = '';
    for (const b of chunk) asc += b >= 32 && b < 127 ? String.fromCharCode(b) : '.';
    lines.push(i.toString(16).padStart(8, '0') + '  ' + hex + '  ' + asc);
  }
  if (bytes.length > limit) lines.push('… 后续内容已省略');
  return lines.join('\n');
}

async function renderBinary(entry, url, size) {
  const { buf, total } = await fetchBytes(url, 'bytes=0-4095');
  els.body.innerHTML = '';
  if (looksLikeText(buf)) return renderText(entry, url);
  const box = node('div', 'pv-binfobox');
  box.append(node('div', 'pv-bin-title', entry.name || ''));
  const meta = node('div', 'pv-bin-meta');
  meta.append(node('span', 'pv-bin-chip', KIND_LABEL.binary));
  meta.append(node('span', 'pv-bin-chip', fmtSize(total || size || 0)));
  if (extOf(entry.name)) meta.append(node('span', 'pv-bin-chip', '.' + extOf(entry.name)));
  box.append(meta);
  box.append(node('div', 'pv-bin-tip', '这种类型没有内置的在线渲染器，下面给出文件头部的十六进制内容；完整内容请下载后用对应软件打开。'));
  const pre = node('pre', 'pv-hex');
  pre.textContent = hexDump(buf, 512);
  box.append(pre);
  els.body.append(box);
  showNote('只读浏览 · 文件不会被修改或执行');
}

async function renderLegacy(entry, url, size) {
  els.body.innerHTML = '';
  const box = node('div', 'pv-msg');
  box.append(node('strong', '', '旧版 Office 二进制格式'));
  box.append(node('p', '', `“${entry.name}” 是旧版二进制格式（如 .doc / .xls / .ppt / .wps / .et），浏览器无法直接渲染它的版面。`));
  box.append(node('p', 'pv-msg-tip', '解决办法：在原来那台电脑上用 Office / WPS 打开并「另存为」.docx / .xlsx / .pptx，就能在这里直接在线预览；或者点右上角「下载」后用本地软件查看。'));
  els.body.append(box);
  showNote(`文件大小 ${fmtSize(size || 0)} · 只读浏览`);
}

// ---- 视频音轨探测（ISO BMFF 容器：mp4 / m4v / mov / 3gp）----
// 只发少量 Range 请求读 moov，判断有没有音轨、音轨编码浏览器能不能解，用来给出准确的“为什么没声音”提示
const ISO_EXT = new Set(['mp4', 'm4v', 'mov', '3gp']);
const AUDIO_BAD = new Map([
  ['ac-3', 'AC-3（杜比数字）'], ['ec-3', 'E-AC-3（杜比数字+）'], ['dtsc', 'DTS'], ['dtsh', 'DTS-HD'], ['dtsl', 'DTS-HD MA'], ['dtse', 'DTS Express'],
  ['alac', 'ALAC'], ['samr', 'AMR-NB'], ['sawb', 'AMR-WB']
]);
function u32be(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function fourccAt(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }
function* isoBoxes(b, from, to) {
  let p = from;
  while (p + 8 <= to) {
    let size = u32be(b, p);
    const type = fourccAt(b, p + 4);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > to) return;
      size = u32be(b, p + 8) * 4294967296 + u32be(b, p + 12);
      hdr = 16;
    } else if (size === 0) size = to - p;
    if (size < hdr || p + size > to) return;
    yield { type, start: p, body: p + hdr, end: p + size };
    p += size;
  }
}
function parseMoovAudio(b, start, end) {
  // start 指向 moov box 头（size + 'moov'）
  const audio = [];
  let mvhd = false;
  for (const tr of isoBoxes(b, start + 8, end)) {
    if (tr.type === 'mvhd') mvhd = true;
    if (tr.type !== 'trak') continue;
    let handler = '', fmt = '';
    const walk = (from, to) => {
      for (const bx of isoBoxes(b, from, to)) {
        if (bx.type === 'mdia' || bx.type === 'minf' || bx.type === 'stbl') walk(bx.body, bx.end);
        else if (bx.type === 'hdlr') { if (bx.body + 12 <= bx.end) handler = fourccAt(b, bx.body + 8); }
        else if (bx.type === 'stsd') { if (bx.body + 16 <= bx.end) fmt = fourccAt(b, bx.body + 12); }
      }
    };
    walk(tr.body, tr.end);
    if (handler === 'soun') audio.push(fmt || '?');
  }
  return mvhd || audio.length ? { ok: true, audio } : null;
}
async function rangeGet(url, start, end) {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, cache: 'no-store' });
  if (!res.ok && res.status !== 206) return null;
  const ab = await res.arrayBuffer();
  const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
  return { bytes: new Uint8Array(ab), total: m ? Number(m[1]) : ab.byteLength };
}
async function probeIsoAudio(url, size) {
  try {
    const head = await rangeGet(url, 0, Math.min((size || 262144) - 1, 65535));
    if (!head) return null;
    const total = size || head.total;
    for (const bx of isoBoxes(head.bytes, 0, head.bytes.length)) {
      if (bx.type === 'moov') {
        if (bx.end <= head.bytes.length) return parseMoovAudio(head.bytes, bx.start, bx.end);
        const r = await rangeGet(url, bx.start, bx.end - 1);
        return r && r.bytes.length >= bx.end - bx.start ? parseMoovAudio(r.bytes, 0, bx.end - bx.start) : null;
      }
      if (bx.type === 'mdat') break; // moov 在文件尾部
    }
    // moov 在尾部：取最后 512KB 找 'moov' 盒
    const tailLen = Math.min(total, 512 * 1024);
    const tail = await rangeGet(url, total - tailLen, total - 1);
    if (!tail) return null;
    const tb = tail.bytes;
    for (let i = tb.length - 8; i >= 4; i--) {
      if (tb[i] === 0x6d && tb[i + 1] === 0x6f && tb[i + 2] === 0x6f && tb[i + 3] === 0x76) {
        const sz = u32be(tb, i - 4);
        if (sz >= 8 && i - 4 + sz <= tb.length) return parseMoovAudio(tb, i - 4, i - 4 + sz);
        if (sz > 8 && sz <= 32 * 1024 * 1024) {
          const st = total - tailLen + (i - 4);
          const r = await rangeGet(url, st, st + sz - 1);
          return r && r.bytes.length >= sz ? parseMoovAudio(r.bytes, 0, sz) : null;
        }
      }
    }
    return null;
  } catch { return null; }
}

async function renderVideo(entry, url, size) {
  els.body.innerHTML = '';
  const wrap = node('div', 'pv-media-wrap pv-video-wrap');
  const box = node('div', 'pv-video-box');
  const v = document.createElement('video');
  v.className = 'pv-video';
  v.controls = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.src = url;
  const badge = node('div', 'pv-vbuf', '正在缓冲…');
  box.append(v, badge);
  const notes = node('div', 'pv-vnotes');
  wrap.append(box, notes);
  els.body.append(wrap);
  let failed = false, silentNoted = false, dropNoted = false, audioKnown = null, started = false;
  const addNote = (cls, text) => { notes.append(node('div', 'pv-vnote ' + cls, text)); };
  const hideBadge = () => badge.classList.add('hidden');
  v.addEventListener('loadeddata', hideBadge, { once: true });
  v.addEventListener('canplay', hideBadge, { once: true });
  v.addEventListener('playing', hideBadge);
  v.addEventListener('waiting', () => { if (!failed) badge.classList.remove('hidden'); });
  v.addEventListener('error', () => {
    failed = true; hideBadge();
    wrap.remove();
    const msg = node('div', 'pv-msg');
    msg.append(node('strong', '', '浏览器无法播放这种视频'));
    msg.append(node('p', '', '可能是视频编码或封装格式（如 HEVC、AVI、WMV 等）当前浏览器不支持。可以点右上角「新窗口打开」试试，或下载后用本地播放器观看。'));
    els.body.append(msg);
  }, { once: true });
  v.addEventListener('loadedmetadata', () => {
    if (!ISO_EXT.has(extOf(entry.name))) return;
    probeIsoAudio(url, size).then(info => {
      if (!info || !info.ok || failed) return;
      audioKnown = info.audio.length > 0;
      if (!info.audio.length) {
        silentNoted = true;
        addNote('info', '这个视频文件没有音轨（源文件本身就是无声视频），所以播放时不会有声音。');
        return;
      }
      const bad = info.audio.filter(c => AUDIO_BAD.has(c));
      if (bad.length === info.audio.length) {
        silentNoted = true;
        addNote('warn', `音轨编码是 ${bad.map(c => AUDIO_BAD.get(c)).join(' / ')}，浏览器无法解码，所以只有画面、没有声音。点右上角「下载」后用本地播放器（PotPlayer / VLC / IINA 等）打开就能听到。`);
      }
    }).catch(() => {});
  }, { once: true });
  v.addEventListener('playing', () => {
    if (started) return;
    started = true;
    // 播 1.8 秒后仍没有任何音频解码字节 → 提示检查静音或不支持的音轨
    setTimeout(() => {
      if (silentNoted || failed || v.paused || v.ended) return;
      const ab = v.webkitAudioDecodedByteCount;
      if (typeof ab === 'number' && ab === 0 && audioKnown !== false) {
        silentNoted = true;
        addNote('warn', '正在播放但没有检测到声音：请检查系统音量或标签页是否被静音；如果这个视频的音轨是浏览器不支持的编码，点右上角「下载」后用本地播放器打开即可。');
      }
    }, 1800);
    // 播 6 秒后看掉帧比例，明显跟不上时给出建议
    setTimeout(() => {
      if (dropNoted || failed || v.paused || v.ended) return;
      try {
        const q = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality();
        if (q && q.totalVideoFrames >= 30 && q.droppedVideoFrames >= 15 && q.droppedVideoFrames / q.totalVideoFrames > 0.25) {
          dropNoted = true;
          addNote('warn', `画面掉帧较多（${q.droppedVideoFrames}/${q.totalVideoFrames} 帧）：当前浏览器/显卡解码这个视频比较吃力（常见于 4K、60fps 或 HEVC）。可以点右上角「新窗口打开」用系统浏览器播放，或下载后用本地播放器。`);
        }
      } catch {}
    }, 6000);
  });
  showNote(`${fmtSize(size || 0)} · 打开即开始预缓冲，支持拖动进度（按需分段读取，不会整段下载）`);
}

async function renderAudio(entry, url, size) {
  els.body.innerHTML = '';
  const wrap = node('div', 'pv-media-wrap pv-audio-wrap');
  const a = document.createElement('audio');
  a.className = 'pv-audio';
  a.controls = true;
  a.preload = 'auto';
  a.src = url;
  wrap.append(a);
  els.body.append(wrap);
  a.addEventListener('error', () => {
    const n = node('div', 'pv-note', '浏览器无法解码这种音频格式，请下载后用本地播放器打开。');
    wrap.append(n);
  }, { once: true });
  showNote(`${fmtSize(size || 0)} · 支持拖动进度`);
}

async function renderImage(entry, url, size) {
  els.body.innerHTML = '';
  const wrap = node('div', 'pv-media-wrap pv-img-wrap');
  const img = document.createElement('img');
  img.className = 'pv-img';
  img.alt = entry.name || '图片';
  img.src = url;
  img.onerror = () => {
    wrap.innerHTML = '';
    const msg = node('div', 'pv-msg');
    msg.append(node('strong', '', '图片无法显示'));
    msg.append(node('p', '', '可能是格式不受浏览器支持（如 HEIC、部分 TIFF/PSD），请下载后查看。'));
    wrap.append(msg);
  };
  wrap.append(img);
  els.body.append(wrap);
  showNote(`${fmtSize(size || 0)} · 滚轮/拖动查看大图可点「新窗口打开」`);
}

async function renderPdf(entry, url, size) {
  els.body.innerHTML = '';
  const wrap = node('div', 'pv-pdf-wrap');
  const frame = document.createElement('iframe');
  frame.className = 'pv-pdf';
  frame.title = entry.name || 'PDF';
  frame.src = url;
  wrap.append(frame);
  els.body.append(wrap);
  showNote(`${fmtSize(size || 0)} · 若 PDF 未显示，点右上角「新窗口打开」`);
}

async function renderOffice(entry, url, kind, size) {
  const MAX = 80 * 1024 * 1024;
  if (size && size > MAX) throw new Error(`文件大小 ${fmtSize(size)}，超过 80MB 的 Office 文档在线渲染会很慢，请下载后查看`);
  els.body.innerHTML = '';
  els.body.append(node('div', 'pv-loading', `正在读取并解析 ${KIND_LABEL[kind]}（${fmtSize(size || 0)}）…`));
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    let msg = `读取失败（HTTP ${res.status}）`;
    try { const ct = res.headers.get('content-type') || ''; if (ct.includes('json')) { const j = await res.json(); if (j && j.error) msg = j.error; } } catch {}
    throw new Error(msg);
  }
  const buf = await res.arrayBuffer();
  const holder = node('div', 'pv-doc-holder');
  els.body.innerHTML = '';
  els.body.append(holder);
  const ctx = { blobUrl: (bytes, mime) => { const u = URL.createObjectURL(new Blob([bytes], { type: mime || 'image/png' })); blobUrls.push(u); return u; } };
  let r;
  if (kind === 'docx') r = await renderDocx(buf, holder, ctx);
  else if (kind === 'xlsx') r = await renderXlsx(buf, holder, ctx);
  else if (kind === 'pptx') r = await renderPptx(buf, holder, ctx);
  if (r && r.note) els.body.append(node('div', 'pv-footnote', r.note));
  else showNote(`${r && r.kindLabel ? r.kindLabel + ' · ' : ''}只读浏览 · 不执行文档中的宏或脚本`);
}

async function renderCsvFile(entry, url, kind, size) {
  const MAX = 15 * 1024 * 1024;
  let buf, total, truncated = false;
  if (size && size > MAX) {
    const r = await fetchBytes(url, 'bytes=0-5242879');
    buf = r.buf; total = r.total; truncated = true;
  } else {
    const r = await fetchBytes(url);
    buf = r.buf; total = r.total;
  }
  const text = decodeText(buf);
  const holder = node('div', 'pv-doc-holder');
  els.body.innerHTML = '';
  els.body.append(holder);
  renderCsv(text, holder, { ext: kind === 'tsv' ? 'tsv' : 'csv' });
  if (truncated) showNote(`文件较大（${fmtSize(size || total)}），只解析了开头部分，完整内容请下载查看。`);
  else showNote('表格视图 · 首行按表头显示');
}

export async function openPreview(entry) {
  const e = ensureDom();
  const token = ++seq;
  cleanup();
  currentName = entry.name || String(entry.rel || '').split('/').pop() || '文件';
  const ext = extOf(currentName);
  const kind = CODE_HINTS.has(currentName.toLowerCase()) ? 'text' : kindOf(ext);
  const size = Number(entry.size) || 0;
  e.name.textContent = currentName;
  e.name.title = currentName;
  e.kind.textContent = KIND_LABEL[kind] || '文件';
  e.meta.textContent = size ? fmtSize(size) : '';
  e.dl.href = rawUrl(entry, false);
  e.dl.setAttribute('download', currentName);
  if (NATIVE_OPEN.has(kind)) { e.open.href = rawUrl(entry, true); e.open.classList.remove('hidden'); }
  else e.open.classList.add('hidden');
  e.modal.classList.remove('hidden');
  e.body.innerHTML = '';
  e.body.append(node('div', 'pv-loading', '正在读取…'));
  const url = rawUrl(entry, true);
  try {
    if (kind === 'image') await renderImage(entry, url, size);
    else if (kind === 'video') await renderVideo(entry, url, size);
    else if (kind === 'audio') await renderAudio(entry, url, size);
    else if (kind === 'pdf') await renderPdf(entry, url, size);
    else if (kind === 'text') await renderText(entry, url);
    else if (kind === 'csv') await renderCsvFile(entry, url, ext, size);
    else if (kind === 'docx' || kind === 'xlsx' || kind === 'pptx') await renderOffice(entry, url, kind, size);
    else if (kind === 'legacy') await renderLegacy(entry, url, size);
    else await renderBinary(entry, url, size);
    if (token !== seq) return;
    if (!e.body.children.length) e.body.append(node('div', 'pv-note', '没有可显示的内容，请下载查看。'));
  } catch (err) {
    if (token !== seq) return;
    els.body.innerHTML = '';
    showErr(err, entry);
  }
}
