// 设备群（去中心化成员表）：邀请码、成员合并（CRDT 风格并集 + 移除去重），不依赖中心节点
import crypto from 'node:crypto';

export function emptyGroup() {
  return { id: '', name: '', owner: '', members: [], removed: {}, invites: [] };
}

// 8 位易读邀请码（去掉 0/O/1/I/L），展示为 XXXX-XXXX
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function normalizeInviteCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
export function formatInviteCode(code) {
  const c = String(code || '');
  return c.length === 8 ? c.slice(0, 4) + '-' + c.slice(4) : c;
}
export function genInviteCode() {
  let s = '';
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return s;
}
export function newGroupId() {
  return 'g' + crypto.randomBytes(5).toString('hex');
}

export function sanitizeGroup(g) {
  const out = emptyGroup();
  if (!g || typeof g !== 'object') return out;
  if (typeof g.id === 'string' && /^[a-z0-9]{4,32}$/i.test(g.id)) {
    out.id = g.id;
    out.name = String(g.name || '设备群').slice(0, 40);
    out.owner = String(g.owner || '').slice(0, 40);
    const seen = new Set();
    for (const m of Array.isArray(g.members) ? g.members : []) {
      if (!m || !/^[0-9a-f]{32}$/.test(String(m.id || '')) || seen.has(m.id)) continue;
      seen.add(m.id);
      out.members.push({ id: m.id, name: String(m.name || m.id.slice(0, 8)).slice(0, 60), os: String(m.os || '').slice(0, 20), role: m.role === 'owner' ? 'owner' : 'member', at: Number(m.at) || 0 });
    }
    for (const [id, at] of Object.entries(g.removed && typeof g.removed === 'object' ? g.removed : {})) {
      if (/^[0-9a-f]{32}$/.test(id)) out.removed[id] = Number(at) || 0;
    }
    for (const inv of Array.isArray(g.invites) ? g.invites : []) {
      if (inv && /^[A-Z0-9]{8}$/.test(String(inv.code || '')) && Number(inv.exp) > Date.now()) {
        out.invites.push({ code: String(inv.code), exp: Number(inv.exp), role: inv.role === 'owner' ? 'owner' : 'member' });
      }
    }
  }
  return out;
}

export function pruneInvites(group) {
  const now = Date.now();
  group.invites = (group.invites || []).filter(i => i && i.exp > now);
}

export function isMember(group, deviceId) {
  return !!(group && group.id && deviceId && group.members.some(m => m.id === deviceId));
}

export function findMember(group, deviceId) {
  return group?.members.find(m => m.id === deviceId) || null;
}

// 广播/同步用的群快照（不含邀请码）
export function groupSnapshot(group) {
  return {
    id: group.id, name: group.name, owner: group.owner,
    members: group.members.map(m => ({ id: m.id, name: m.name, os: m.os, role: m.role, at: m.at })),
    removed: { ...group.removed }
  };
}

// 合并远端快照：成员并集（同 id 取 at 大者）、移除记录取并集（at 大者）；
// 生效规则：removed[id] >= member.at 则该成员已移除（被移除后重新邀请会带更大的 at）
export function mergeGroup(local, incoming, selfId) {
  if (!local.id || !incoming || incoming.id !== local.id) return { changed: false, group: local };
  let changed = false;
  const members = new Map(local.members.map(m => [m.id, m]));
  const removed = { ...local.removed };
  const before = JSON.stringify([local.members, local.removed]);
  for (const [id, at] of Object.entries(incoming.removed || {})) {
    const v = Number(at) || 0;
    if (v > (removed[id] || 0)) removed[id] = v;
  }
  for (const m of incoming.members || []) {
    if (!m || !/^[0-9a-f]{32}$/.test(String(m.id || ''))) continue;
    const cur = members.get(m.id);
    if (!cur || (Number(m.at) || 0) > (cur.at || 0)) {
      members.set(m.id, {
        id: m.id, name: String(m.name || m.id.slice(0, 8)).slice(0, 60), os: String(m.os || '').slice(0, 20),
        role: m.role === 'owner' ? 'owner' : 'member', at: Number(m.at) || 0
      });
    }
  }
  for (const [id, m] of [...members]) {
    if (removed[id] && removed[id] >= (m.at || 0)) members.delete(id);
  }
  const next = { ...local, members: [...members.values()], removed };
  if (JSON.stringify([next.members, next.removed]) !== before) changed = true;
  return { changed, group: next };
}
