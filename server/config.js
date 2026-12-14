'use strict';

/**
 * 运行配置。全部来自环境变量，缺省值面向 Docker 单机部署。
 * 目录在 require 时即创建，避免后续代码到处 mkdir。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function readInt(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function readBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

const dataDir = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const mediaDir = path.join(dataDir, 'media');

const dirs = {
  data: dataDir,
  media: mediaDir,
  library: path.join(mediaDir, 'library'),
  encoded: path.join(mediaDir, 'encoded'),
  art: path.join(mediaDir, 'art'),
  tmp: path.join(dataDir, 'tmp'),
  inbox: path.resolve(process.env.IMPORT_DIR || path.join(dataDir, 'inbox')),
};

for (const dir of Object.values(dirs)) {
  fs.mkdirSync(dir, { recursive: true });
}

let version = '0.0.0';
try {
  version = require(path.join(ROOT, 'package.json')).version || version;
} catch {
  /* package.json 缺失时不影响运行 */
}

module.exports = {
  ROOT,
  dirs,
  version,

  // 端口 / 监听地址
  publicPort: readInt('PUBLIC_PORT', 8080, 1, 65535),
  adminPort: readInt('ADMIN_PORT', 8081, 1, 65535),
  host: process.env.HOST || '0.0.0.0',
  adminHost: process.env.ADMIN_HOST || '0.0.0.0',

  // 管理端安全
  adminPassword: process.env.ADMIN_PASSWORD || '',
  sessionSecret: process.env.SESSION_SECRET || '',
  // 允许访问管理端口的来源：loopback / private / 具体 IP / CIDR
  adminAllow: (process.env.ADMIN_ALLOW || 'loopback,private')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  adminSessionHours: readInt('ADMIN_SESSION_HOURS', 24, 1, 720),
  trustProxy: readBool('TRUST_PROXY', true),

  // 上传 / 导入
  maxUploadMb: readInt('MAX_UPLOAD_MB', 512, 1, 8192),
  importDir: dirs.inbox,

  // 对外地址（留空则按请求头推断）
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),

  logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
};
