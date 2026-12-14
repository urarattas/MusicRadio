'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

/** 短随机 id：用于歌曲 / 排期条目 / 上传临时文件 */
function id(bytes = 4) {
  return crypto.randomBytes(bytes).toString('hex');
}

function nowMs() {
  return Date.now();
}

/** 秒 -> m:ss / h:mm:ss */
function fmtDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 把可能的相对路径解析成绝对路径，并校验仍在 base 之内（防目录穿越） */
function resolveInside(base, candidate) {
  const abs = path.resolve(base, candidate);
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

/* ------------------------------------------------------------------ *
 * IP / CIDR 判定（管理端局域网白名单）
 * ------------------------------------------------------------------ */

function normalizeIp(raw) {
  if (!raw) return '';
  let ip = String(raw).trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') return '127.0.0.1';
  // 去掉 IPv6 的 zone id，例如 fe80::1%eth0
  const pct = ip.indexOf('%');
  if (pct > 0) ip = ip.slice(0, pct);
  return ip;
}

function isIpv4(ip) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr(ip, cidr) {
  if (!isIpv4(ip)) return false;
  const [net, bitsRaw] = cidr.split('/');
  const base = ipv4ToInt(net);
  const addr = ipv4ToInt(ip);
  if (base === null || addr === null) return false;
  const bits = bitsRaw === undefined ? 32 : Number.parseInt(bitsRaw, 10);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (~(2 ** (32 - bits) - 1)) >>> 0;
  return (base & mask) === (addr & mask);
}

function isLoopback(ip) {
  return ip === '127.0.0.1' || ip.startsWith('127.') || ip === '::1';
}

function isPrivate(ip) {
  if (isLoopback(ip)) return true;
  if (inCidr(ip, '10.0.0.0/8')) return true;
  if (inCidr(ip, '172.16.0.0/12')) return true;
  if (inCidr(ip, '192.168.0.0/16')) return true;
  if (inCidr(ip, '169.254.0.0/16')) return true;
  const lower = ip.toLowerCase();
  if (lower === '::1') return true;
  // IPv6 唯一本地地址 fc00::/7，链路本地 fe80::/10
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
  return false;
}

/** rules: ['loopback','private','192.168.1.0/24','10.1.2.3'] */
function ipAllowed(rawIp, rules) {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  if (!rules || rules.length === 0) return isLoopback(ip);
  for (const rule of rules) {
    if (rule === 'loopback' && isLoopback(ip)) return true;
    if (rule === 'private' && isPrivate(ip)) return true;
    if (rule === 'all' || rule === '*') return true;
    if (rule.includes('/') && inCidr(ip, rule)) return true;
    if (normalizeIp(rule) === ip) return true;
  }
  return false;
}

/** 解析 Cookie 头 */
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

module.exports = {
  id,
  nowMs,
  fmtDuration,
  iso,
  sleep,
  resolveInside,
  normalizeIp,
  inCidr,
  isLoopback,
  isPrivate,
  ipAllowed,
  parseCookies,
};
