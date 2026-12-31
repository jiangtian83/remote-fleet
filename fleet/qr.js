// 轻量 QR 编码器（纯 JS，零依赖）：字节模式、纠错等级 L、版本 1~6（最多 134 字节）
// 仅用于把「手机接入地址」「手机被控端配对地址」显示成二维码，足够短链接使用。
// 算法按 ISO/IEC 18004 实现：GF(256) 多项式 0x11D、数据码字+纠错码字、8 种掩码罚分选优。

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();
function gfMul(a, b) { return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]; }

// 纠错等级 L 的各版本参数（字节模式容量 = 数据码字 - 2，v1~v6）
const VERSIONS = {
  1: { data: 19, ec: 7, blocks: 1 },
  2: { data: 34, ec: 10, blocks: 1 },
  3: { data: 55, ec: 15, blocks: 1 },
  4: { data: 80, ec: 20, blocks: 1 },
  5: { data: 108, ec: 26, blocks: 1 },
  6: { data: 136, ec: 18, blocks: 2 },
};
const ALIGN_CENTER = { 1: null, 2: 18, 3: 22, 4: 26, 5: 30, 6: 34 };

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}
function rsRemainder(data, degree) {
  const gen = rsGenerator(degree);
  const res = new Array(degree).fill(0);
  for (const b of data) {
    const factor = b ^ res[0];
    res.shift();
    res.push(0);
    for (let i = 0; i < degree; i++) res[i] ^= gfMul(gen[i + 1], factor);
  }
  return res;
}

function pickVersion(byteLen) {
  for (let v = 1; v <= 6; v++) {
    if (VERSIONS[v].data - 2 >= byteLen) return v;
  }
  return 0;
}

function encodeCodewords(bytes, version) {
  const { data, ec, blocks } = VERSIONS[version];
  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(0b0100, 4);          // 字节模式
  push(bytes.length, 8);    // 字符计数（v1~v9 为 8 位）
  for (const b of bytes) push(b, 8);
  const capBits = data * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataCw.push(v);
  }
  for (let i = 0; dataCw.length < data; i++) dataCw.push(i % 2 === 0 ? 0xec : 0x11);

  // 分块 + 纠错 + 交错
  const blockLen = data / blocks;
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < blocks; b++) {
    const part = dataCw.slice(b * blockLen, (b + 1) * blockLen);
    dataBlocks.push(part);
    ecBlocks.push(rsRemainder(part, ec));
  }
  const out = [];
  for (let i = 0; i < blockLen; i++) for (let b = 0; b < blocks; b++) out.push(dataBlocks[b][i]);
  for (let i = 0; i < ec; i++) for (let b = 0; b < blocks; b++) out.push(ecBlocks[b][i]);
  return out;
}

function buildMatrix(codewords, version, mask) {
  const size = 17 + version * 4;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFunc = (x, y, dark) => { modules[y][x] = !!dark; isFunc[y][x] = true; };

  // 定位图形 + 分隔符
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunc(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);

  // 定时图形
  for (let i = 8; i < size - 8; i++) {
    if (!isFunc[6][i]) setFunc(i, 6, i % 2 === 0);
    if (!isFunc[i][6]) setFunc(6, i, i % 2 === 0);
  }
  // 校正图形（v2~v6 只有右下角一个）
  const ac = ALIGN_CENTER[version];
  if (ac) {
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      setFunc(ac + dx, ac + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  // 预留格式信息区域 + 固定黑点
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[i][8]) setFunc(8, i, false);
    if (!isFunc[8][i]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[size - 1 - i][8]) setFunc(8, size - 1 - i, false);
    if (!isFunc[8][size - 1 - i]) setFunc(size - 1 - i, 8, false);
  }
  setFunc(8, size - 8, true); // 固定黑点

  // 数据码字按 Z 字形放入
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = upward ? size - 1 - vert : vert;
        if (isFunc[y][x]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
        }
        // 掩码
        let invert;
        switch (mask) {
          case 0: invert = (x + y) % 2 === 0; break;
          case 1: invert = y % 2 === 0; break;
          case 2: invert = x % 3 === 0; break;
          case 3: invert = (x + y) % 3 === 0; break;
          case 4: invert = (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0; break;
          case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
          case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          default: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        }
        modules[y][x] = dark !== invert;
        bitIdx++;
      }
    }
    upward = !upward;
  }

  // 格式信息：纠错等级 L = 01，加掩码号，BCH(15,5) + 固定异或
  const dataBits = (0b01 << 3) | mask;
  let rem = dataBits;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const format = ((dataBits << 10) | rem) ^ 0x5412;
  const fmtBit = i => ((format >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) modules[i][8] = fmtBit(i);
  modules[7][8] = fmtBit(6);
  modules[8][8] = fmtBit(7);
  modules[8][7] = fmtBit(8);
  for (let i = 9; i < 15; i++) modules[8][14 - i] = fmtBit(i);
  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = fmtBit(i);
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = fmtBit(i);
  modules[size - 8][8] = true;

  return modules;
}

function penalty(m) {
  const n = m.length;
  let score = 0;
  // 规则 1：行/列连续同色 5 个以上
  for (let y = 0; y < n; y++) {
    let run = 1;
    for (let x = 1; x < n; x++) {
      if (m[y][x] === m[y][x - 1]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let x = 0; x < n; x++) {
    let run = 1;
    for (let y = 1; y < n; y++) {
      if (m[y][x] === m[y - 1][x]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  // 规则 2：2x2 同色块
  for (let y = 0; y < n - 1; y++) for (let x = 0; x < n - 1; x++) {
    const c = m[y][x];
    if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) score += 3;
  }
  // 规则 3：形似定位图形的 1:1:3:1:1 图案（前后带 4 个浅色）
  const pat1 = [true, false, true, true, true, false, true, false, false, false, false];
  const pat2 = [false, false, false, false, true, false, true, true, true, false, true];
  const matchAt = (getter, start) => {
    let a = true, b = true;
    for (let i = 0; i < 11; i++) {
      const v = getter(start + i);
      if (v !== pat1[i]) a = false;
      if (v !== pat2[i]) b = false;
      if (!a && !b) return 0;
    }
    return (a ? 1 : 0) + (b ? 1 : 0);
  };
  for (let y = 0; y < n; y++) {
    for (let x = 0; x <= n - 11; x++) score += 40 * matchAt(i => m[y][i], x);
  }
  for (let x = 0; x < n; x++) {
    for (let y = 0; y <= n - 11; y++) score += 40 * matchAt(i => m[i][x], y);
  }
  // 规则 4：黑色占比偏离 50%
  let dark = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (m[y][x]) dark++;
  const percent = dark * 100 / (n * n);
  score += 10 * Math.floor(Math.abs(percent - 50) / 5);
  return score;
}

// 返回 { size, version, mask, modules }；文本过长（>134 字节）返回 null
export function qrEncode(text) {
  const bytes = [...Buffer.from(String(text ?? ''), 'utf8')];
  const version = pickVersion(bytes.length);
  if (!version) return null;
  const codewords = encodeCodewords(bytes, version);
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const m = buildMatrix(codewords, version, mask);
    const p = penalty(m);
    if (!best || p < best.penalty) best = { penalty: p, mask, modules: m };
  }
  return { size: best.modules.length, version, mask: best.mask, modules: best.modules };
}

// 生成内联 SVG（含 4 模块静区），可直接插入设置面板显示
export function qrSvg(text, { pixel = 4, alt = '' } = {}) {
  const qr = qrEncode(text);
  if (!qr) return '';
  const quiet = 4;
  const total = qr.size + quiet * 2;
  const dim = total * pixel;
  const rects = [];
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (qr.modules[y][x]) rects.push(`<rect x="${(x + quiet) * pixel}" y="${(y + quiet) * pixel}" width="${pixel}" height="${pixel}"/>`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" role="img" aria-label="${String(alt).replace(/"/g, '&quot;')}"><rect width="${dim}" height="${dim}" fill="#fff"/><g fill="#0f172a">${rects.join('')}</g></svg>`;
}
