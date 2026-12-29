// 浏览器端纯 JS 文档预览：zip 解包（DecompressionStream + 纯 JS inflate 兜底）+ docx / xlsx / pptx / csv 渲染
// 不引入任何第三方库、不联网；所有文本均以 textContent 写入，不执行文档里的任何脚本

// ---------- XML / DOM 小工具 ----------
function lname(n) { return n.localName || String(n.nodeName || '').split(':').pop(); }
function kids(el, name) { const out = []; for (const c of el.children || []) if (!name || lname(c) === name) out.push(c); return out; }
function first(el, name) { if (!el) return null; for (const c of el.children || []) if (lname(c) === name) return c; return null; }
function desc(el, name, out = []) { for (const c of el.children || []) { if (lname(c) === name) out.push(c); desc(c, name, out); } return out; }
function attr(el, local) {
  if (!el) return '';
  if (el.hasAttribute && el.hasAttribute(local)) return el.getAttribute(local);
  for (const a of el.attributes || []) {
    const ln = a.localName || String(a.name || '').split(':').pop();
    if (ln === local) return a.value;
  }
  return '';
}
function attrR(el, local) {
  if (!el) return '';
  for (const a of el.attributes || []) {
    const nm = a.name || '';
    const ln = a.localName || nm.split(':').pop();
    if (ln === local && nm.includes(':')) return a.value;
  }
  return '';
}
function parseXml(text) {
  const d = new DOMParser().parseFromString(text, 'application/xml');
  const err = d.getElementsByTagName && d.getElementsByTagName('parsererror')[0];
  if (err || !d.documentElement) throw new Error('文件内容损坏或不是有效的 XML');
  return d;
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---------- 纯 JS raw inflate 兜底 ----------
function inflateRaw(src) {
  let pos = 0, bitBuf = 0, bitCnt = 0;
  const out = [];
  const getBit = () => { if (bitCnt === 0) { bitBuf = src[pos++]; bitCnt = 8; } const b = bitBuf & 1; bitBuf >>= 1; bitCnt--; return b; };
  const getBits = n => { let v = 0; for (let i = 0; i < n; i++) v |= getBit() << i; return v; };
  const build = (lengths, n) => {
    const counts = new Array(16).fill(0);
    for (let i = 0; i < n; i++) counts[lengths[i] || 0]++;
    counts[0] = 0;
    const offs = new Array(16).fill(0);
    for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + counts[i - 1];
    const symbols = new Array(n);
    for (let s = 0; s < n; s++) if (lengths[s]) symbols[offs[lengths[s]]++] = s;
    return { counts, symbols };
  };
  const decode = h => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= getBit();
      const count = h.counts[len];
      if (code - count < first) return h.symbols[index + (code - first)];
      index += count; first += count; first <<= 1; code <<= 1;
    }
    throw new Error('压缩数据损坏');
  };
  const lbase = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const lext = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  const dbase = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const dext = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  const fixedL = build([...new Array(144).fill(8), ...new Array(112).fill(9), ...new Array(24).fill(7), ...new Array(8).fill(8)], 288);
  const fixedD = build(new Array(32).fill(5), 32);
  let last = 0;
  do {
    last = getBit();
    const type = getBits(2);
    if (type === 0) {
      bitCnt = 0;
      const len = src[pos] | (src[pos + 1] << 8);
      pos += 4;
      for (let i = 0; i < len; i++) out.push(src[pos++]);
    } else {
      let lit, dist;
      if (type === 1) { lit = fixedL; dist = fixedD; }
      else if (type === 2) {
        const hlit = getBits(5) + 257, hdist = getBits(5) + 1, hclen = getBits(4) + 4;
        const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
        const clen = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) clen[order[i]] = getBits(3);
        const ch = build(clen, 19);
        const lengths = new Array(hlit + hdist).fill(0);
        let i = 0;
        while (i < hlit + hdist) {
          const s = decode(ch);
          if (s < 16) lengths[i++] = s;
          else if (s === 16) { const rep = getBits(2) + 3, prev = lengths[i - 1]; for (let k = 0; k < rep; k++) lengths[i++] = prev; }
          else if (s === 17) { i += getBits(3) + 3; }
          else { i += getBits(7) + 11; }
        }
        lit = build(lengths.slice(0, hlit), hlit);
        dist = build(lengths.slice(hlit), hdist);
      } else throw new Error('压缩数据损坏');
      for (;;) {
        const sym = decode(lit);
        if (sym < 256) out.push(sym);
        else if (sym === 256) break;
        else {
          const li = sym - 257;
          const len = lbase[li] + getBits(lext[li]);
          const ds = decode(dist);
          const d = dbase[ds] + getBits(dext[ds]);
          for (let k = 0; k < len; k++) out.push(out[out.length - d]);
        }
      }
    }
  } while (!last);
  return Uint8Array.from(out);
}

// ---------- ZIP 读取 ----------
const UTF8 = new TextDecoder('utf-8');
export class ZipReader {
  constructor(buffer) {
    this.u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    this.dv = new DataView(this.u8.buffer, this.u8.byteOffset, this.u8.byteLength);
    this.entries = new Map();
    this._parse();
  }
  _parse() {
    const dv = this.dv, n = this.u8.length;
    let eocd = -1;
    for (let i = n - 22; i >= Math.max(0, n - 22 - 65535); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 zip 结构（文件可能已损坏）');
    const total = dv.getUint16(eocd + 10, true);
    let off = dv.getUint32(eocd + 16, true);
    for (let k = 0; k < total; k++) {
      if (off + 46 > n || dv.getUint32(off, true) !== 0x02014b50) break;
      const method = dv.getUint16(off + 10, true);
      const compSize = dv.getUint32(off + 20, true);
      const uncompSize = dv.getUint32(off + 24, true);
      const nameLen = dv.getUint16(off + 28, true);
      const extraLen = dv.getUint16(off + 30, true);
      const commentLen = dv.getUint16(off + 32, true);
      const lhOff = dv.getUint32(off + 42, true);
      const name = UTF8.decode(this.u8.subarray(off + 46, off + 46 + nameLen));
      this.entries.set(name, { method, compSize, uncompSize, lhOff });
      off += 46 + nameLen + extraLen + commentLen;
    }
  }
  find(name) {
    if (this.entries.has(name)) return name;
    const low = name.toLowerCase();
    for (const k of this.entries.keys()) if (k.toLowerCase() === low) return k;
    return '';
  }
  has(name) { return !!this.find(name); }
  async read(name) {
    const key = this.find(name);
    if (!key) throw new Error('压缩包内缺少 ' + name);
    const e = this.entries.get(key);
    if (e.compSize === 0xFFFFFFFF || e.lhOff === 0xFFFFFFFF) throw new Error('暂不支持 zip64 格式的超大文档');
    const dv = this.dv;
    if (dv.getUint32(e.lhOff, true) !== 0x04034b50) throw new Error('压缩包结构损坏');
    const fnLen = dv.getUint16(e.lhOff + 26, true), exLen = dv.getUint16(e.lhOff + 28, true);
    const start = e.lhOff + 30 + fnLen + exLen;
    const raw = this.u8.subarray(start, start + e.compSize);
    if (e.method === 0) return raw.slice();
    if (e.method === 8) {
      if (typeof DecompressionStream === 'function') {
        try {
          const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
          return new Uint8Array(await new Response(stream).arrayBuffer());
        } catch {}
      }
      return inflateRaw(raw);
    }
    throw new Error('不支持的压缩方式 ' + e.method);
  }
  async text(name) { return UTF8.decode(await this.read(name)).replace(/^\uFEFF/, ''); }
}

function resolvePath(baseDir, target) {
  let t = String(target || '').replace(/\\/g, '/');
  if (t.startsWith('/')) return normParts(t.slice(1));
  return normParts((baseDir ? baseDir + '/' : '') + t);
}
function normParts(p) {
  const out = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return out.join('/');
}
function dirOf(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
function baseOf(p) { const i = p.lastIndexOf('/'); return i < 0 ? p : p.slice(i + 1); }

async function readRels(zip, relsPath) {
  const map = new Map();
  const key = zip.find(relsPath);
  if (!key) return map;
  try {
    const doc = parseXml(await zip.text(key));
    const base = dirOf(dirOf(relsPath)); // word/_rels/document.xml.rels → word
    for (const r of desc(doc.documentElement, 'Relationship')) {
      const id = attr(r, 'Id');
      let target = attr(r, 'Target');
      if (!id || !target || /^https?:/i.test(target)) continue;
      map.set(id, { target: resolvePath(base, target), type: attr(r, 'Type') });
    }
  } catch {}
  return map;
}

const IMG_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
  emf: 'image/emf', wmf: 'image/wmf', tif: 'image/tiff', tiff: 'image/tiff', ico: 'image/x-icon'
};
function imgMime(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return (m && IMG_MIME[m[1].toLowerCase()]) || 'image/png';
}

// ===================== DOCX =====================
function readDocxStyles(zip) {
  return (async () => {
    const map = new Map();
    const key = zip.find('word/styles.xml');
    if (!key) return map;
    try {
      const doc = parseXml(await zip.text(key));
      for (const st of desc(doc.documentElement, 'style')) {
        const id = attr(st, 'styleId');
        if (!id) continue;
        const nm = attr(first(st, 'name'), 'val');
        let heading = 0;
        let m = /^Heading\s*([1-6])$/i.exec(id) || /^标题\s*([1-6])$/.exec(nm) || /^heading\s*([1-6])$/i.exec(nm);
        if (m) heading = Number(m[1]);
        const pPr = first(st, 'pPr');
        const ol = attr(first(pPr, 'outlineLvl'), 'val');
        if (!heading && ol !== '' && /^\d+$/.test(ol) && Number(ol) < 6) heading = Number(ol) + 1;
        map.set(id, { name: nm || '', heading });
      }
    } catch {}
    return map;
  })();
}
function isOff(v) { return v === '0' || v === 'false' || v === 'off'; }

export async function renderDocx(buffer, container, ctx = {}) {
  const zip = new ZipReader(buffer);
  const docKey = zip.find('word/document.xml');
  if (!docKey) throw new Error('不是有效的 Word 文档（缺少 word/document.xml）');
  const styles = await readDocxStyles(zip);
  const rels = await readRels(zip, 'word/_rels/document.xml.rels');
  const xml = await zip.text(docKey);
  const doc = parseXml(xml);
  const body = first(doc.documentElement, 'body') || doc.documentElement;
  const root = el('div', 'pv-docx');
  let blocks = 0;

  async function relImage(rid, extent) {
    const rel = rels.get(rid);
    if (!rel) return [];
    const key = zip.find(rel.target);
    if (!key) return [];
    const bytes = await zip.read(key);
    const url = ctx.blobUrl ? ctx.blobUrl(bytes, imgMime(rel.target)) : URL.createObjectURL(new Blob([bytes], { type: imgMime(rel.target) }));
    const img = el('img', 'pv-doc-img');
    img.src = url;
    img.alt = baseOf(rel.target);
    img.loading = 'lazy';
    if (extent && extent.cx > 0 && extent.cy > 0) {
      img.style.width = Math.round(extent.cx / 9525) + 'px';
      img.style.maxWidth = '100%';
      img.style.height = 'auto';
    }
    return [img];
  }
  function extentOf(node) {
    const ex = desc(node, 'extent')[0];
    if (!ex) return null;
    return { cx: Number(attr(ex, 'cx')) || 0, cy: Number(attr(ex, 'cy')) || 0 };
  }
  function pushText(out, text, fmt) {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.nodeType === 3 && last._fmt === fmt) { last.nodeValue += text; return; }
    const tn = document.createTextNode(text);
    tn._fmt = fmt;
    out.push(tn);
  }
  function applyFmt(nodes, fmt) {
    if (!fmt.b && !fmt.i && !fmt.u && !fmt.sup && !fmt.sub) return nodes;
    const sp = document.createElement('span');
    if (fmt.b) sp.style.fontWeight = '700';
    if (fmt.i) sp.style.fontStyle = 'italic';
    if (fmt.u) sp.style.textDecoration = 'underline';
    if (fmt.sup) { sp.style.verticalAlign = 'super'; sp.style.fontSize = '0.75em'; }
    if (fmt.sub) { sp.style.verticalAlign = 'sub'; sp.style.fontSize = '0.75em'; }
    for (const n of nodes) sp.append(n);
    return [sp];
  }
  const outNodes = []; // 异步收集段落内节点
  async function runChildren(node, fmt) {
    const local = [];
    for (const c of node.children || []) {
      const ln = lname(c);
      if (ln === 't') pushText(local, String(c.textContent || ''), fmt);
      else if (ln === 'tab') pushText(local, '\t', fmt);
      else if (ln === 'br' || ln === 'cr') local.push(document.createElement('br'));
      else if (ln === 'noBreakHyphen') pushText(local, '-', fmt);
      else if (ln === 'drawing' || ln === 'pict') {
        const blip = desc(c, 'blip')[0];
        const rid = blip ? (attr(blip, 'embed') || attr(blip, 'link')) : attr(desc(c, 'imagedata')[0], 'id');
        if (rid) {
          const imgs = await relImage(rid, extentOf(c));
          for (const im of imgs) local.push(im);
        }
      } else if (['AlternateContent'].includes(ln)) {
        const ch = first(c, 'Choice') || first(c, 'Fallback');
        if (ch) await runChildren(ch, fmt);
      }
    }
    return local;
  }
  async function collectInline(node, fmt, acc) {
    for (const c of node.children || []) {
      const ln = lname(c);
      if (ln === 'r') {
        const rPr = first(c, 'rPr');
        const f = { b: fmt.b, i: fmt.i, u: fmt.u, sup: fmt.sup, sub: fmt.sub };
        if (rPr) {
          const b = first(rPr, 'b'); if (b && !isOff(attr(b, 'val'))) f.b = true;
          const it = first(rPr, 'i'); if (it && !isOff(attr(it, 'val'))) f.i = true;
          const u = first(rPr, 'u'); if (u && !isOff(attr(u, 'val'))) f.u = true;
          const va = first(rPr, 'vertAlign'); const vv = attr(va, 'val');
          if (vv === 'superscript') f.sup = true; else if (vv === 'subscript') f.sub = true;
        }
        const parts = await runChildren(c, f);
        // 按 run 格式包裹（图片不包 span）
        const buf = [];
        const flush = () => { if (buf.length) { for (const n of applyFmt(buf.splice(0), f)) acc.push(n); } };
        for (const n of parts) {
          if (n.nodeType === 3 || n.tagName === 'BR') buf.push(n);
          else { flush(); acc.push(n); }
        }
        flush();
      } else if (['hyperlink', 'ins', 'smartTag', 'sdt', 'sdtContent', 'fldSimple', 'moveTo', 'moveFrom', 'customXml', 'dir', 'bdo'].includes(ln)) {
        await collectInline(c, fmt, acc);
      }
    }
  }
  function headingLevel(pPr) {
    if (!pPr) return 0;
    const st = first(pPr, 'pStyle');
    const sid = attr(st, 'val');
    if (sid) {
      const m = /^Heading\s*([1-6])$/i.exec(sid);
      if (m) return Number(m[1]);
      const s = styles.get(sid);
      if (s && s.heading) return s.heading;
    }
    const ol = attr(first(pPr, 'outlineLvl'), 'val');
    if (ol !== '' && /^\d+$/.test(ol) && Number(ol) < 6) return Number(ol) + 1;
    return 0;
  }
  async function renderParagraph(p) {
    const pPr = first(p, 'pPr');
    const acc = [];
    await collectInline(p, {}, acc);
    const hasMedia = acc.some(n => n.tagName === 'IMG');
    if (!acc.length) {
      if (!hasMedia) { const empty = el('p', 'pv-doc-p pv-doc-empty'); empty.append(document.createElement('br')); return empty; }
    }
    const lvl = headingLevel(pPr);
    const h = el(lvl ? 'h' + lvl : 'p', 'pv-doc-p');
    const jc = attr(first(pPr, 'jc'), 'val');
    if (jc === 'center') h.style.textAlign = 'center';
    else if (jc === 'right') h.style.textAlign = 'right';
    const numPr = first(pPr, 'numPr');
    const ilvl = first(numPr, 'ilvl'); const lvlN = Number(attr(ilvl, 'val')) || 0;
    if (numPr && !lvl) {
      h.style.paddingLeft = (lvlN * 18 + 18) + 'px';
      h.append(el('span', 'pv-doc-bullet', '• '));
    }
    for (const n of acc) h.append(n);
    return h;
  }
  async function renderTable(tbl) {
    const table = el('table', 'pv-tbl');
    const rows = kids(tbl, 'tr');
    for (const tr of rows) {
      const trEl = document.createElement('tr');
      for (const tc of kids(tr, 'tc')) {
        const td = document.createElement('td');
        const tcPr = first(tc, 'tcPr');
        const span = Number(attr(first(tcPr, 'gridSpan'), 'val')) || 1;
        if (span > 1) td.colSpan = Math.min(span, 50);
        for (const c of tc.children || []) {
          const ln = lname(c);
          if (ln === 'p') td.append(await renderParagraph(c));
          else if (ln === 'tbl') td.append(await renderTable(c));
          else if (ln === 'sdt') {
            const sc = first(c, 'sdtContent');
            if (sc) for (const cc of sc.children || []) if (lname(cc) === 'p') td.append(await renderParagraph(cc));
          }
        }
        trEl.append(td);
      }
      table.append(trEl);
    }
    return table;
  }

  async function walkBlocks(node) {
    for (const c of node.children || []) {
      const ln = lname(c);
      if (ln === 'p') { root.append(await renderParagraph(c)); blocks++; }
      else if (ln === 'tbl') { root.append(await renderTable(c)); blocks++; }
      else if (ln === 'sdt') { const sc = first(c, 'sdtContent'); if (sc) await walkBlocks(sc); }
    }
  }
  await walkBlocks(body);
  if (!blocks) throw new Error('文档里没有可显示的内容');
  container.append(root);
  return { kindLabel: 'Word 文档', note: '' };
}

// ===================== XLSX =====================
function colToIndex(letters) {
  let n = 0;
  for (const ch of String(letters || '').toUpperCase()) {
    const c = ch.charCodeAt(0) - 64;
    if (c < 1 || c > 26) break;
    n = n * 26 + c;
  }
  return n - 1;
}
function indexToCol(i) {
  let s = '';
  let n = i + 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function readXlsxStyles(zip) {
  return (async () => {
    const builtinDate = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
    const xfs = [];
    const key = zip.find('xl/styles.xml');
    if (!key) return { xfs, dateIds: builtinDate, custom: new Map() };
    try {
      const doc = parseXml(await zip.text(key));
      const custom = new Map();
      for (const nf of desc(doc.documentElement, 'numFmt')) {
        const id = Number(attr(nf, 'numFmtId'));
        const code = attr(nf, 'formatCode') || '';
        const clean = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
        if (/[ymdhs]/i.test(clean)) custom.set(id, clean);
      }
      const cellXfs = desc(doc.documentElement, 'cellXfs')[0];
      if (cellXfs) {
        for (const xf of kids(cellXfs, 'xf')) xfs.push(Number(attr(xf, 'numFmtId')) || 0);
      }
      return { xfs, dateIds: builtinDate, custom };
    } catch { return { xfs, dateIds: builtinDate, custom: new Map() }; }
  })();
}
function isDateStyle(styles, s) {
  const id = styles.xfs[s];
  if (id === undefined) return false;
  return styles.dateIds.has(id) || styles.custom.has(id);
}
function formatDateSerial(v, hasTime) {
  const serial = Number(v);
  if (!Number.isFinite(serial)) return String(v);
  const ms = Math.round((serial - 25569) * 86400 * 1000);
  const d = new Date(ms);
  if (isNaN(d.getTime())) return String(v);
  const p = n => String(n).padStart(2, '0');
  const date = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
  const frac = serial - Math.floor(serial);
  if (!hasTime && frac < 1e-6) return date;
  return `${date} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
function fmtNum(v) {
  if (v === '') return '';
  if (/^\-?\d+(\.\d+)?([eE][+\-]?\d+)?$/.test(v) && v.length < 16) {
    const n = Number(v);
    if (Number.isFinite(n)) return String(n);
  }
  return v;
}

export async function renderXlsx(buffer, container, ctx = {}) {
  const zip = new ZipReader(buffer);
  const wbKey = zip.find('xl/workbook.xml');
  if (!wbKey) throw new Error('不是有效的 Excel 文档（缺少 xl/workbook.xml）');
  const rels = await readRels(zip, 'xl/_rels/workbook.xml.rels');
  const wb = parseXml(await zip.text(wbKey));
  const date1904 = attr(desc(wb.documentElement, 'workbookPr')[0], 'date1904') === '1';
  const sheets = [];
  for (const sh of desc(wb.documentElement, 'sheet')) {
    const rid = attr(sh, 'id');
    const rel = rels.get(rid);
    if (!rel) continue;
    sheets.push({ name: attr(sh, 'name') || 'Sheet' + (sheets.length + 1), path: rel.target });
  }
  if (!sheets.length) throw new Error('工作簿里没有工作表');
  const shared = [];
  const ssKey = zip.find('xl/sharedStrings.xml');
  if (ssKey) {
    try {
      const ss = parseXml(await zip.text(ssKey));
      for (const si of desc(ss.documentElement, 'si')) {
        let t = '';
        for (const n of desc(si, 't')) {
          if (n.parentNode && lname(n.parentNode) === 'rPh') continue;
          t += n.textContent || '';
        }
        shared.push(t);
      }
    } catch {}
  }
  const styles = await readXlsxStyles(zip);
  const root = el('div', 'pv-xlsx');
  const tabs = el('div', 'pv-tabs');
  const pane = el('div', 'pv-sheet-wrap');
  root.append(tabs, pane);
  container.append(root);
  let active = 0;
  const cache = new Map();
  const MAXR = 2000, MAXC = 100, MAXCELLS = 40000;

  async function loadSheet(idx) {
    if (cache.has(idx)) return cache.get(idx);
    const info = sheets[idx];
    const key = zip.find(info.path);
    if (!key) throw new Error('缺少工作表 ' + info.path);
    const doc = parseXml(await zip.text(key));
    const rows = [];
    let maxRow = -1, maxCol = -1, truncated = false, cells = 0;
    for (const rowEl of desc(doc.documentElement, 'row')) {
      const cellsOfRow = [];
      for (const c of kids(rowEl, 'c')) {
        const ref = attr(c, 'r');
        const m = /^([A-Z]+)(\d+)$/i.exec(ref || '');
        if (!m) continue;
        const ci = colToIndex(m[1]), ri = Number(m[2]) - 1;
        const t = attr(c, 't');
        const s = Number(attr(c, 's')) || 0;
        let val = '';
        const vEl = first(c, 'v');
        const v = vEl ? String(vEl.textContent || '') : '';
        if (t === 's') val = shared[Number(v)] !== undefined ? shared[Number(v)] : '';
        else if (t === 'inlineStr') { const is = first(c, 'is'); val = is ? desc(is, 't').map(x => x.textContent || '').join('') : ''; }
        else if (t === 'str') val = v;
        else if (t === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
        else if (t === 'e') val = v;
        else if (t === 'd') val = v;
        else if (v !== '') {
          const num = date1904 ? Number(v) + 1462 : Number(v);
          if (isDateStyle(styles, s)) val = formatDateSerial(num, /h|s/i.test(styles.custom.get(styles.xfs[s]) || ''));
          else val = fmtNum(v);
        }
        if (ri < 0 || ci < 0) continue;
        if (ri + 1 > maxRow) maxRow = ri + 1;
        if (ci + 1 > maxCol) maxCol = ci + 1;
        cellsOfRow.push([ci, val]);
      }
      rows.push([Number(attr(rowEl, 'r')) || rows.length + 1, cellsOfRow]);
    }
    if (maxRow < 0) maxRow = 0;
    if (maxCol < 0) maxCol = 0;
    if (maxRow > MAXR) { maxRow = MAXR; truncated = true; }
    if (maxCol > MAXC) { maxCol = MAXC; truncated = true; }
    const data = { rows, maxRow, maxCol, truncated };
    cache.set(idx, data);
    return data;
  }
  function drawSheet(idx) {
    active = idx;
    [...tabs.children].forEach((b, i) => b.classList.toggle('active', i === idx));
    pane.innerHTML = '';
    const d = cache.get(idx);
    const table = el('table', 'pv-sheet');
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    hr.append(el('th', 'pv-rn', ''));
    for (let c = 0; c < d.maxCol; c++) hr.append(el('th', '', indexToCol(c)));
    thead.append(hr);
    table.append(thead);
    const tbody = document.createElement('tbody');
    const map = new Map();
    for (const [rn, cells] of d.rows) map.set(rn, cells);
    for (let r = 1; r <= d.maxRow; r++) {
      const tr = document.createElement('tr');
      tr.append(el('th', 'pv-rn', String(r)));
      const cells = map.get(r) || [];
      let ci = 0, k = 0;
      while (ci < d.maxCol) {
        const td = document.createElement('td');
        if (k < cells.length && cells[k][0] === ci) { td.textContent = cells[k][1]; k++; }
        tr.append(td);
        ci++;
      }
      tbody.append(tr);
    }
    table.append(tbody);
    pane.append(table);
    if (d.truncated) pane.append(el('div', 'pv-note', `表格较大，只显示前 ${MAXR} 行 / ${MAXC} 列。`));
  }
  sheets.forEach((s, i) => {
    const b = el('button', 'pv-tab', s.name);
    b.onclick = async () => {
      try {
        if (!cache.has(i)) { pane.innerHTML = ''; pane.append(el('div', 'pv-loading', '正在读取工作表…')); await loadSheet(i); }
        drawSheet(i);
      } catch (err) { pane.innerHTML = ''; pane.append(el('div', 'pv-err', err.message || '读取失败')); }
    };
    tabs.append(b);
  });
  await loadSheet(0);
  drawSheet(0);
  return { kindLabel: 'Excel 表格', note: '' };
}

// ===================== PPTX =====================
function pptSlideShapes(root) {
  // 按文档顺序收集形状，AlternateContent 只取第一个分支（避免重复）
  const shapes = [];
  const visit = node => {
    for (const c of node.children || []) {
      const ln = lname(c);
      if (ln === 'sp') shapes.push({ type: 'sp', el: c });
      else if (ln === 'pic') shapes.push({ type: 'pic', el: c });
      else if (ln === 'graphicFrame') shapes.push({ type: 'frame', el: c });
      else if (ln === 'AlternateContent') { const pick = first(c, 'Choice') || first(c, 'Fallback'); if (pick) visit(pick); }
      else visit(c);
    }
  };
  visit(root);
  return shapes;
}
function pptParagraphs(txBody) {
  const out = [];
  if (!txBody) return out;
  for (const p of desc(txBody, 'p')) {
    if (lname(p.parentNode) !== 'txBody') continue;
    let line = '';
    for (const n of desc(p, 't')) {
      // 只取本段落内的（跳过嵌套）
      let anc = n.parentNode, ok = true;
      while (anc && anc !== p) { if (lname(anc) === 'p') { ok = false; break; } anc = anc.parentNode; }
      if (ok) line += n.textContent || '';
    }
    const pPr = first(p, 'pPr');
    let bullet = false;
    if (pPr) for (const k of kids(pPr)) { const ln = lname(k); if (ln === 'buChar' || ln === 'buAutoNum' || ln === 'buBlip') bullet = true; }
    const lvl = first(pPr, 'lvl');
    const indent = Number(attr(lvl, 'val')) || 0;
    if (line.trim() || bullet) out.push({ text: line, bullet, indent });
  }
  return out;
}

export async function renderPptx(buffer, container, ctx = {}) {
  const zip = new ZipReader(buffer);
  const presKey = zip.find('ppt/presentation.xml');
  if (!presKey) throw new Error('不是有效的 PowerPoint 文档（缺少 ppt/presentation.xml）');
  const rels = await readRels(zip, 'ppt/_rels/presentation.xml.rels');
  const pres = parseXml(await zip.text(presKey));
  const slidePaths = [];
  for (const sid of desc(pres.documentElement, 'sldId')) {
    const rel = rels.get(attrR(sid, 'id') || attr(sid, 'id'));
    if (rel && zip.has(rel.target)) slidePaths.push(rel.target);
  }
  if (!slidePaths.length) throw new Error('演示文稿里没有幻灯片');
  const root = el('div', 'pv-pptx');
  let count = 0;
  for (let si = 0; si < slidePaths.length; si++) {
    const sp = slidePaths[si];
    const dir = dirOf(sp), base = baseOf(sp);
    const relsPath = (dir ? dir + '/' : '') + '_rels/' + base + '.rels';
    const srels = await readRels(zip, relsPath);
    let doc;
    try { doc = parseXml(await zip.text(sp)); } catch { continue; }
    const slide = el('section', 'pv-slide');
    slide.append(el('div', 'pv-slide-no', `第 ${si + 1} 页 / 共 ${slidePaths.length} 页`));
    const shapes = pptSlideShapes(doc.documentElement);
    let title = '';
    const lines = [];
    const pics = [];
    for (const sh of shapes) {
      if (sh.type === 'sp') {
        const ph = desc(sh.el, 'ph')[0];
        const phType = attr(ph, 'type');
        const paras = pptParagraphs(desc(sh.el, 'txBody').find(tb => lname(tb.parentNode) === 'sp'));
        if (['title', 'ctrTitle'].includes(phType) && paras.length) {
          title += paras.map(p => p.text).join(' ');
        } else {
          for (const p of paras) lines.push(p);
        }
      } else if (sh.type === 'pic') {
        const blip = desc(sh.el, 'blip')[0];
        const rid = blip ? (attr(blip, 'embed') || attr(blip, 'link')) : '';
        const rel = rid && srels.get(rid);
        if (rel) {
          const key = zip.find(rel.target);
          if (key) {
            const bytes = await zip.read(key);
            const url = ctx.blobUrl ? ctx.blobUrl(bytes, imgMime(rel.target)) : URL.createObjectURL(new Blob([bytes], { type: imgMime(rel.target) }));
            const ex = desc(sh.el, 'ext').find(e => lname(e.parentNode) === 'xfrm');
            pics.push({ url, w: Number(attr(ex, 'cx')) / 9525 || 0, h: Number(attr(ex, 'cy')) / 9525 || 0 });
          }
        }
      } else if (sh.type === 'frame') {
        const tbl = desc(sh.el, 'tbl')[0];
        if (tbl) {
          for (const tr of kids(tbl, 'tr')) {
            const cells = [];
            for (const tc of kids(tr, 'tc')) {
              const tx = first(tc, 'txBody');
              cells.push(tx ? pptParagraphs(tx).map(p => p.text).join(' ') : '');
            }
            if (cells.some(c => c.trim())) lines.push({ text: cells.join('  |  '), bullet: false, indent: 0 });
          }
        }
      }
    }
    if (title) slide.append(el('h3', 'pv-slide-title', title.trim()));
    if (lines.length) {
      const ul = el('div', 'pv-slide-text');
      for (const p of lines) {
        const row = el('div', 'pv-slide-line');
        row.style.paddingLeft = (p.indent * 18) + 'px';
        if (p.bullet) row.append(el('span', 'pv-doc-bullet', '• '));
        row.append(document.createTextNode(p.text || ''));
        ul.append(row);
      }
      slide.append(ul);
    }
    if (pics.length) {
      const grid = el('div', 'pv-slide-pics');
      for (const pic of pics) {
        const img = el('img', 'pv-slide-img');
        img.src = pic.url;
        img.alt = '幻灯片图片';
        img.loading = 'lazy';
        if (pic.w) { img.style.width = Math.round(pic.w) + 'px'; img.style.maxWidth = '100%'; img.style.height = 'auto'; }
        grid.append(img);
      }
      slide.append(grid);
    }
    if (!title && !lines.length && !pics.length) slide.append(el('div', 'pv-note', '（这一页是空白页或只有图形，无法直接显示）'));
    root.append(slide);
    count++;
  }
  if (!count) throw new Error('没有可显示的幻灯片');
  container.append(root);
  return { kindLabel: 'PowerPoint 演示文稿', note: 'PPT 以文字和图片的简明视图显示，版式细节以原文件为准。' };
}

// ===================== CSV / TSV =====================
export function parseCsv(text, delim = ',') {
  const rows = [];
  let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (ch === '\r') { /* 忽略 */ }
    else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
export function renderCsv(text, container, opts = {}) {
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delim = opts.delim || (opts.ext === 'tsv' || (firstLine.split('\t').length > firstLine.split(',').length) ? '\t' : ',');
  const rows = parseCsv(text, delim);
  const MAXR = 2000, MAXC = 80;
  let maxC = 0;
  for (const r of rows) if (r.length > maxC) maxC = r.length;
  const cutR = rows.length > MAXR, cutC = maxC > MAXC;
  const table = el('table', 'pv-sheet pv-csv');
  const tbody = document.createElement('tbody');
  const n = Math.min(rows.length, MAXR), c = Math.min(maxC, MAXC);
  for (let ri = 0; ri < n; ri++) {
    const tr = document.createElement('tr');
    const r = rows[ri];
    for (let ci = 0; ci < c; ci++) {
      const cell = ri === 0 ? document.createElement('th') : document.createElement('td');
      cell.textContent = r[ci] === undefined ? '' : r[ci];
      tr.append(cell);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  const wrap = el('div', 'pv-xlsx');
  const pane = el('div', 'pv-sheet-wrap');
  pane.append(table);
  wrap.append(pane);
  if (cutR || cutC) pane.append(el('div', 'pv-note', `表格较大，只显示前 ${MAXR} 行 / ${MAXC} 列。`));
  container.append(wrap);
  return { kindLabel: '表格', note: '' };
}
