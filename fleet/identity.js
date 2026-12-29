// 设备身份与密码学：设备密钥对、自签证书（纯 JS 生成 DER/PEM，不依赖 openssl）、
// deviceId = sha256(公钥 SPKI) 派生；以及中继场景的端到端加密通道（AES-256-GCM）。
import crypto from 'node:crypto';

// ---------- 极简 DER 编码器 ----------
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  let x = n;
  while (x > 0) { bytes.unshift(x & 0xff); x = Math.floor(x / 256); }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const setOf = (...items) => tlv(0x31, Buffer.concat(items));
function intOf(value) {
  let buf = Buffer.isBuffer(value) ? value : Buffer.from([value]);
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  buf = buf.subarray(i);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return tlv(0x02, buf);
}
function oidOf(str) {
  const parts = str.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const v of parts.slice(2)) {
    if (v < 128) { out.push(v); continue; }
    const tmp = [];
    let x = v;
    while (x > 0) { tmp.unshift(x & 0x7f); x >>= 7; }
    for (let i = 0; i < tmp.length; i++) out.push(i === tmp.length - 1 ? tmp[i] : tmp[i] | 0x80);
  }
  return tlv(0x06, Buffer.from(out));
}
const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
function utcTime(date) {
  const p = n => String(n).padStart(2, '0');
  return tlv(0x17, Buffer.from(
    p(date.getUTCFullYear() % 100) + p(date.getUTCMonth() + 1) + p(date.getUTCDate()) +
    p(date.getUTCHours()) + p(date.getUTCMinutes()) + p(date.getUTCSeconds()) + 'Z', 'ascii'));
}

export function deviceIdFromSpki(spkiDer) {
  return crypto.createHash('sha256').update(spkiDer).digest('hex').slice(0, 32);
}

// 用设备私钥签发一张自签 X.509 v3 证书（ECDSA P-256）
function buildSelfSignedCert(privateKey, publicKey, commonName) {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = seq(oidOf(OID_ECDSA_SHA256));
  const name = seq(setOf(seq(oidOf('2.5.4.3'), tlv(0x0c, Buffer.from(commonName, 'utf8')))));
  const now = Date.now();
  const validity = seq(utcTime(new Date(now - 24 * 3600 * 1000)), utcTime(new Date(now + 10 * 365 * 24 * 3600 * 1000)));
  const ext = (oid, critical, value) =>
    seq(oidOf(oid), ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), tlv(0x04, value));
  const exts = seq(
    ext('2.5.29.19', true, seq()),                                                   // basicConstraints CA=false
    ext('2.5.29.15', true, tlv(0x03, Buffer.from([0x03, 0x88]))),                   // keyUsage: digitalSignature|keyAgreement
    ext('2.5.29.37', false, seq(oidOf('1.3.6.1.5.5.7.3.1'), oidOf('1.3.6.1.5.5.7.3.2'))), // serverAuth, clientAuth
    ext('2.5.29.17', false, seq(tlv(0x82, Buffer.from('localhost')), tlv(0x82, Buffer.from('rf.local')), tlv(0x87, Buffer.from([127, 0, 0, 1])))), // SAN
    ext('2.5.29.14', false, tlv(0x04, crypto.createHash('sha1').update(spki).digest()))  // subjectKeyIdentifier
  );
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  const tbs = seq(
    tlv(0xa0, intOf(2)),          // [0] EXPLICIT v3
    intOf(serial),
    sigAlg,
    name,
    validity,
    name,
    spki,
    tlv(0xa3, exts)               // [3] EXPLICIT extensions
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const cert = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const b64 = cert.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

// 载入或生成身份。换密钥 = 删除 identity → deviceId 改变 → 旧信任自然全部失效
export function loadIdentity(stored, onChanged) {
  let privateKey = null;
  let privateKeyPem = stored && typeof stored.privateKeyPem === 'string' ? stored.privateKeyPem : '';
  if (privateKeyPem) {
    try { privateKey = crypto.createPrivateKey(privateKeyPem); } catch { privateKey = null; }
  }
  let regenerated = false;
  if (!privateKey) {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    privateKey = pair.privateKey;
    privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    regenerated = true;
  }
  const publicKey = crypto.createPublicKey(privateKey);
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const deviceId = deviceIdFromSpki(spkiDer);
  const certPem = buildSelfSignedCert(privateKey, publicKey, deviceId);
  const id = {
    deviceId, privateKey, publicKey, privateKeyPem, certPem,
    spkiDer, spkiB64: spkiDer.toString('base64'),
    fingerprint: crypto.createHash('sha256').update(spkiDer).digest('hex')
  };
  if (regenerated && typeof onChanged === 'function') onChanged(privateKeyPem, deviceId);
  return id;
}

// Node 的 getPeerCertificate().pubkey 给的是裸公钥点（P-256 未压缩点 65 字节），这里补成 SPKI 再算指纹
const EC_P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');
export function idFromCert(cert) {
  if (!cert || !cert.pubkey) return null;
  const pub = Buffer.isBuffer(cert.pubkey) ? cert.pubkey : Buffer.from(cert.pubkey);
  if (!pub.length) return null;
  const spki = pub.length === 65 && pub[0] === 4 ? Buffer.concat([EC_P256_SPKI_PREFIX, pub]) : pub;
  return deviceIdFromSpki(spki);
}

// ---------- ECDH / 端到端加密通道 ----------
export function generateEphemeral() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { privateKey, spkiDer: publicKey.export({ type: 'spki', format: 'der' }) };
}
export function ecdh(privateKey, spkiDerOrKey) {
  const publicKey = spkiDerOrKey && spkiDerOrKey.type === 'public' ? spkiDerOrKey : crypto.createPublicKey({ key: spkiDerOrKey, format: 'der', type: 'spki' });
  return crypto.diffieHellman({ privateKey, publicKey });
}
export function importSpki(b64) {
  const der = Buffer.from(String(b64), 'base64');
  const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  return { key, der, id: deviceIdFromSpki(der) };
}

// 三组 DH 拼接后 HKDF 出双向密钥；单向通道用 AES-256-GCM，计数器防重放
export function createE2EChannel(shared, role /* 'initiator' | 'responder' */) {
  const out = crypto.hkdfSync('sha256', shared, Buffer.from('rf-e2e-v1'), Buffer.from('c2t|t2c'), 64);
  const k = Buffer.from(out);
  const c2t = k.subarray(0, 32);
  const t2c = k.subarray(32, 64);
  const sendKey = role === 'initiator' ? c2t : t2c;
  const recvKey = role === 'initiator' ? t2c : c2t;
  const aad = Buffer.from('rf-e2e-v1');
  let sendN = 0, recvN = 0;
  const nonceOf = n => { const b = Buffer.alloc(12); b.writeUInt32BE(Math.floor(n / 0x100000000) >>> 0, 4); b.writeUInt32BE(n >>> 0, 8); return b; };
  return {
    encrypt(obj) {
      sendN += 1;
      const iv = nonceOf(sendN);
      const cipher = crypto.createCipheriv('aes-256-gcm', sendKey, iv);
      cipher.setAAD(aad);
      const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return { t: 'e', n: sendN, c: Buffer.concat([ct, tag]).toString('base64') };
    },
    decrypt(env) {
      if (!env || env.t !== 'e' || !Number.isInteger(env.n) || env.n !== recvN + 1) return null;
      try {
        const raw = Buffer.from(String(env.c || ''), 'base64');
        if (raw.length < 17) return null;
        const iv = nonceOf(env.n);
        const decipher = crypto.createDecipheriv('aes-256-gcm', recvKey, iv);
        decipher.setAAD(aad);
        decipher.setAuthTag(raw.subarray(raw.length - 16));
        const pt = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
        recvN = env.n;
        return JSON.parse(pt.toString('utf8'));
      } catch { return null; }
    }
  };
}

// 发起方：把三方 DH 跑完（eph×eph + eph×static + static×eph）
export function deriveInitiatorShared(ephPriv, peerEphSpki, peerStaticSpki, selfStaticPriv) {
  return Buffer.concat([
    ecdh(ephPriv, peerEphSpki),
    ecdh(ephPriv, peerStaticSpki),
    ecdh(selfStaticPriv, peerEphSpki)
  ]);
}
export function deriveResponderShared(ephPriv, peerEphSpki, peerStaticSpki, selfStaticPriv) {
  return Buffer.concat([
    ecdh(ephPriv, peerEphSpki),
    ecdh(selfStaticPriv, peerEphSpki),
    ecdh(ephPriv, peerStaticSpki)
  ]);
}
