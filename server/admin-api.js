'use strict';

/**
 * 管理 API + 登录态。
 *
 * 安全模型（三重）：
 *  1. 端口隔离：管理端口在 docker-compose 里默认只绑 127.0.0.1，不随公网开放；
 *  2. 来源白名单：ADMIN_ALLOW 默认 loopback,private，非内网来源直接 403；
 *  3. 口令 + HMAC 签名会话 Cookie + 写操作 CSRF 头校验 + 登录失败限速。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const busboy = require('busboy');

const config = require('./config');
const logger = require('./logger');
const store = require('./store');
const library = require('./library');
const schedule = require('./schedule');
const ffmpeg = require('./ffmpeg');
const util = require('./util');
const api = require('./public-api');
const hls = require('./hls');

/* ------------------------------------------------------------------ *
 * 密钥 / 口令
 * ------------------------------------------------------------------ */

function loadSecret() {
  if (config.sessionSecret) return config.sessionSecret;
  const file = path.join(config.dirs.data, '.session-secret');
  try {
    if (fs.existsSync(file)) {
      const existing = fs.readFileSync(file, 'utf8').trim();
      if (existing) return existing;
    }
    const secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  } catch (err) {
    logger.warn(`无法持久化会话密钥（${err.message}），本次运行使用临时密钥`);
    return crypto.randomBytes(32).toString('hex');
  }
}

const SECRET = loadSecret();
const configuredPassword = String(config.adminPassword || '');
let ephemeralPassword = '';

function adminPassword() {
  if (configuredPassword) return configuredPassword;
  if (!ephemeralPassword) {
    ephemeralPassword = crypto.randomBytes(9).toString('base64url');
    logger.warn('未设置 ADMIN_PASSWORD，本次启动使用临时口令：' + ephemeralPassword);
    logger.warn('请在生产部署中通过环境变量 ADMIN_PASSWORD 固定口令');
  }
  return ephemeralPassword;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function passwordMatches(candidate) {
  return crypto.timingSafeEqual(sha256(adminPassword()), sha256(candidate === undefined ? '' : candidate));
}

/* ------------------------------------------------------------------ *
 * 会话
 * ------------------------------------------------------------------ */

function issueToken() {
  const payload = JSON.stringify({
    u: 'admin',
    iat: Date.now(),
    exp: Date.now() + config.adminSessionHours * 3600 * 1000,
  });
  const body = Buffer.from(payload, 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const givenBuffer = Buffer.from(mac);
  const expectedBuffer = Buffer.from(expected);
  if (givenBuffer.length !== expectedBuffer.length) return null;
  if (!crypto.timingSafeEqual(givenBuffer, expectedBuffer)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || payload.u !== 'admin') return null;
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function isSecureRequest(req) {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  return String(Array.isArray(proto) ? proto[0] : proto || '').split(',')[0].trim() === 'https';
}

function setSessionCookie(req, res, token) {
  const maxAge = config.adminSessionHours * 3600;
  const parts = [
    `mr_session=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = ['mr_session=', 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

/* ------------------------------------------------------------------ *
 * 中间件
 * ------------------------------------------------------------------ */

function lanGuard(req, res, next) {
  const ip = util.normalizeIp(req.ip || (req.socket && req.socket.remoteAddress) || '');
  if (util.ipAllowed(ip, config.adminAllow)) {
    next();
    return;
  }
  logger.warn(`拒绝管理端访问：${ip || '未知来源'}`);
  res.status(403).json({ error: '管理控制台仅允许局域网访问' });
}

function csrfGuard(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  const requestedWith = req.headers['x-requested-with'];
  const fetchSite = req.headers['sec-fetch-site'];
  if (requestedWith === 'fetch' || fetchSite === 'same-origin') {
    next();
    return;
  }
  res.status(403).json({ error: '缺少 X-Requested-With 头，已拒绝跨站写操作' });
}

function requireAuth(req, res, next) {
  const cookies = util.parseCookies(req.headers.cookie);
  const payload = verifyToken(cookies.mr_session);
  if (!payload) {
    res.status(401).json({ error: '未登录或会话已过期' });
    return;
  }
  req.admin = payload;
  next();
}

/* ------------------------------------------------------------------ *
 * 登录限速
 * ------------------------------------------------------------------ */

const attempts = new Map();
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 10;

function attemptState(ip) {
  const state = attempts.get(ip);
  if (!state) return { count: 0, blockedUntil: 0 };
  if (state.blockedUntil && state.blockedUntil > Date.now()) return state;
  if (Date.now() - state.firstAt > FAIL_WINDOW_MS) {
    attempts.delete(ip);
    return { count: 0, blockedUntil: 0 };
  }
  return state;
}

function recordFailure(ip) {
  const now = Date.now();
  const state = attemptState(ip);
  const next = {
    count: (state.count || 0) + 1,
    firstAt: state.firstAt || now,
    blockedUntil: 0,
  };
  if (next.count >= MAX_FAILS) next.blockedUntil = now + FAIL_WINDOW_MS;
  attempts.set(ip, next);
  return next;
}

/* ------------------------------------------------------------------ *
 * 设置校验
 * ------------------------------------------------------------------ */

function applySettings(patch) {
  const settings = store.db.settings;
  const errors = [];

  if (patch && typeof patch.station === 'object' && patch.station) {
    const input = patch.station;
    if (typeof input.name === 'string') settings.station.name = input.name.trim().slice(0, 120) || settings.station.name;
    if (typeof input.description === 'string') settings.station.description = input.description.trim().slice(0, 500);
    if (typeof input.genre === 'string') settings.station.genre = input.genre.trim().slice(0, 120);
    if (typeof input.url === 'string') settings.station.url = input.url.trim().slice(0, 300);
    if (typeof input.shortcode === 'string') {
      const value = input.shortcode.trim().toLowerCase();
      if (/^[a-z0-9_]{1,24}$/.test(value)) settings.station.shortcode = value;
      else errors.push('shortcode 只能包含小写字母、数字、下划线（1-24 位）');
    }
  }

  if (patch && typeof patch.hls === 'object' && patch.hls) {
    if (typeof patch.hls.mountName === 'string') {
      const value = patch.hls.mountName.trim().toLowerCase();
      if (/^[a-z0-9_]{1,24}$/.test(value)) settings.hls.mountName = value;
      else errors.push('mountName 只能包含小写字母、数字、下划线（1-24 位）');
    }
  }

  if (patch && typeof patch.encoding === 'object' && patch.encoding) {
    const input = patch.encoding;
    const numeric = [
      ['bitrateKbps', 32, 320, '码率需在 32-320 kbps'],
      ['sampleRate', 8000, 192000, '采样率不合法'],
      ['channels', 1, 2, '声道数只能是 1 或 2'],
      ['hlsSegmentSeconds', 2, 15, '切片时长需在 2-15 秒'],
    ];
    for (const [key, min, max, message] of numeric) {
      if (input[key] === undefined) continue;
      const value = Number(input[key]);
      if (!Number.isFinite(value) || value < min || value > max) {
        errors.push(message);
        continue;
      }
      settings.encoding[key] = Math.round(value);
    }
  }

  if (patch && typeof patch.playback === 'object' && patch.playback) {
    const input = patch.playback;
    const numeric = [
      ['avoidRecent', 0, 500, '避免重复的数量需在 0-500'],
      ['horizonMinutes', 15, 360, '排期提前量需在 15-360 分钟'],
      ['windowSegments', 3, 12, '播放列表窗口需在 3-12 个切片'],
    ];
    for (const [key, min, max, message] of numeric) {
      if (input[key] === undefined) continue;
      const value = Number(input[key]);
      if (!Number.isFinite(value) || value < min || value > max) {
        errors.push(message);
        continue;
      }
      settings.playback[key] = Math.round(value);
    }
    if (input.shuffle !== undefined) settings.playback.shuffle = Boolean(input.shuffle);
  }

  if (patch && typeof patch.publicBaseUrl === 'string') {
    const value = patch.publicBaseUrl.trim().replace(/\/+$/, '');
    if (!value || /^https?:\/\/[^\s]+$/i.test(value)) settings.publicBaseUrl = value;
    else errors.push('对外地址必须形如 https://radio.example.com');
  }

  return errors;
}

/* ------------------------------------------------------------------ *
 * 上传
 * ------------------------------------------------------------------ */

function handleUpload(req, res) {
  let parser;
  try {
    parser = busboy({
      headers: req.headers,
      limits: {
        files: 40,
        fields: 10,
        parts: 60,
        fileSize: config.maxUploadMb * 1024 * 1024,
      },
    });
  } catch (err) {
    res.status(400).json({ error: `上传解析失败：${err.message}` });
    return;
  }

  const added = [];
  const failed = [];
  let pending = 0;
  let closed = false;
  let responded = false;

  function finish() {
    if (responded || !closed || pending > 0) return;
    responded = true;
    res.json({ added, failed });
  }

  parser.on('file', (field, stream, info) => {
    const filename = info.filename || 'unknown';
    if (field !== 'files' && field !== 'file') {
      stream.resume();
      return;
    }

    const ext = path.extname(filename).toLowerCase();
    if (!library.ALLOWED_EXT.has(ext)) {
      stream.resume();
      failed.push({ name: filename, error: `不支持的音频格式：${ext || '(无扩展名)'}` });
      return;
    }

    const tmp = path.join(config.dirs.tmp, `${util.id(8)}${ext}`);
    const sink = fs.createWriteStream(tmp);
    let truncated = false;
    let settled = false;
    pending += 1;

    // 只允许结算一次：避免写盘错误与文件流中断同时触发时把 pending 扣两次 / 让请求悬挂
    const settle = (error) => {
      if (settled) return;
      settled = true;
      pending -= 1;
      if (error) {
        fs.rmSync(tmp, { force: true });
        failed.push({ name: filename, error: String(error && error.message ? error.message : error) });
      }
      finish();
    };

    stream.on('limit', () => {
      truncated = true;
    });
    stream.on('error', (err) => {
      sink.destroy();
      settle(err || new Error('上传流中断'));
    });

    sink.on('error', (err) => {
      settle(err);
    });

    sink.on('close', () => {
      if (settled) return;
      (async () => {
        try {
          if (truncated) throw new Error(`文件超过 ${config.maxUploadMb}MB 上限`);
          const stat = await fs.promises.stat(tmp);
          if (!stat.size) throw new Error('文件为空');
          const track = await library.addTrackFromFile({ tmpPath: tmp, origName: filename });
          added.push(library.toJson(track));
          logger.info(`上传入库：${filename} (${Math.round(stat.size / 1048576)}MB)`);
          settle(null);
        } catch (err) {
          settle(err);
        }
      })();
    });

    stream.pipe(sink);
  });

  parser.on('error', (err) => {
    closed = true;
    if (!responded) {
      responded = true;
      res.status(400).json({ error: `上传失败：${err.message}` });
    }
  });

  parser.on('close', () => {
    closed = true;
    finish();
  });

  req.pipe(parser);
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

function mount(app) {
  app.use('/api/admin', lanGuard);
  app.use('/api/admin', express.json({ limit: '2mb' }));

  // 登录 / 会话
  app.post('/api/admin/login', csrfGuard, (req, res) => {
    const ip = util.normalizeIp(req.ip || '');
    const state = attemptState(ip);
    if (state.blockedUntil && state.blockedUntil > Date.now()) {
      res.status(429).json({
        error: '尝试次数过多，请稍后再试',
        retryAfter: Math.ceil((state.blockedUntil - Date.now()) / 1000),
      });
      return;
    }

    const password = req.body && req.body.password;
    if (!passwordMatches(password)) {
      recordFailure(ip);
      logger.warn(`管理端登录失败：${ip}`);
      res.status(401).json({ error: '口令不正确' });
      return;
    }

    attempts.delete(ip);
    setSessionCookie(req, res, issueToken());
    logger.info(`管理端登录成功：${ip}`);
    res.json({ ok: true });
  });

  app.post('/api/admin/logout', csrfGuard, (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.get('/api/admin/session', (req, res) => {
    const payload = verifyToken(util.parseCookies(req.headers.cookie).mr_session);
    const settings = store.db.settings;
    if (!payload) {
      res.json({ authenticated: false, station: { name: settings.station.name, shortcode: settings.station.shortcode }, m3u8: api.streamUrl(req) });
      return;
    }
    res.json({
      authenticated: true,
      station: { name: settings.station.name, shortcode: settings.station.shortcode },
      m3u8: api.streamUrl(req),
    });
  });

  // 以下全部需要登录
  app.use('/api/admin', requireAuth);
  app.use('/api/admin', csrfGuard);

  app.get('/api/admin/overview', (req, res) => {
    const settings = store.db.settings;
    const stats = library.stats();
    const located = schedule.locate();
    const counts = hls.counts();
    const sc = settings.station.shortcode;

    const playing =
      located.current && !located.current.entry.idle
        ? {
            title: library.displayTitle(located.current.track),
            artist: library.displayArtist(located.current.track),
            duration: Number(located.current.entry.seconds.toFixed(2)),
            elapsed: Math.floor(located.current.elapsed),
            art: `/api/station/${sc}/art/${located.current.track.id}.jpg`,
            trackId: located.current.track.id,
          }
        : null;

    const nextTrack = located.next ? library.getTrack(located.next.trackId) : null;

    res.json({
      station: {
        name: settings.station.name,
        shortcode: sc,
        description: settings.station.description,
        m3u8: api.streamUrl(req),
      },
      playing,
      next: nextTrack
        ? {
            title: library.displayTitle(nextTrack),
            artist: library.displayArtist(nextTrack),
            duration: Number(located.next.seconds.toFixed(2)),
          }
        : null,
      library: {
        ready: stats.ready,
        pending: stats.pending,
        error: stats.error,
        disabled: stats.disabled,
        totalDurationSec: stats.totalDurationSec,
        bytes: stats.bytes,
      },
      encoder: library.encoderState(),
      listeners: { current: counts.current, unique: counts.unique },
      uptimeSec: Math.round(process.uptime()),
      ffmpeg: ffmpeg.isAvailable(),
    });
  });

  app.get('/api/admin/tracks', (req, res) => {
    const result = library.list({
      q: req.query.q,
      status: req.query.status,
      offset: req.query.offset,
      limit: req.query.limit,
    });
    res.json(result);
  });

  app.patch('/api/admin/tracks/:id', (req, res) => {
    try {
      const track = library.updateMeta(req.params.id, req.body || {});
      res.json({ ok: true, track: library.toJson(track) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/admin/tracks/:id', (req, res) => {
    try {
      const result = library.remove(req.params.id);
      logger.info(`删除歌曲 ${req.params.id}（${result.deferred ? '延迟清理' : '立即清理'}）`);
      res.json({ ok: true, deferred: result.deferred });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/tracks/:id/retry', (req, res) => {
    try {
      library.retry(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/upload', handleUpload);

  app.post('/api/admin/import-folder', async (req, res) => {
    try {
      const root = path.resolve(config.importDir);
      const requested = req.body && req.body.path ? String(req.body.path) : root;
      const resolved = path.resolve(requested);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        res.status(403).json({ error: `只允许导入 ${root} 目录下的文件` });
        return;
      }
      const result = await library.importFolder(resolved);
      logger.info(`扫描导入 ${resolved}：新增 ${result.queued}，跳过 ${result.skipped}`);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/admin/settings', (req, res) => {
    res.json(store.db.settings);
  });

  app.put('/api/admin/settings', (req, res) => {
    // applySettings 是就地修改的：校验失败必须回滚，否则「保存失败」的提示下改动其实已经生效
    const snapshot = JSON.parse(JSON.stringify(store.db.settings));
    const errors = applySettings(req.body || {});
    if (errors.length) {
      store.db.settings = snapshot;
      res.status(400).json({ error: errors.join('；'), errors, settings: store.db.settings });
      return;
    }
    store.save();
    logger.info('设置已更新');
    res.json({ ok: true, settings: store.db.settings });
  });

  app.get('/api/admin/schedule', (req, res) => {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 30));
    res.json(schedule.adminView(limit));
  });

  app.post('/api/admin/schedule/restart', (req, res) => {
    try {
      const result = schedule.restart();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/admin/logs', (req, res) => {
    res.json({ items: logger.items(req.query.limit) });
  });

  app.get('/api/admin/health', (req, res) => {
    let disk = { freeBytes: 0, usedBytes: 0 };
    try {
      const stat = fs.statfsSync(config.dirs.data);
      disk = {
        freeBytes: Number(stat.bavail) * Number(stat.bsize),
        usedBytes: (Number(stat.blocks) - Number(stat.bfree)) * Number(stat.bsize),
      };
    } catch {
      /* 某些平台不支持 statfs */
    }
    res.json({
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      disk,
      ffmpeg: ffmpeg.isAvailable(),
      encoder: library.encoderState(),
      schedule: schedule.stats(),
    });
  });

  // 兜底：未匹配的管理 API 一律 404 JSON
  app.use('/api/admin', (req, res) => {
    res.status(404).json({ error: '接口不存在' });
  });
}

module.exports = { mount, applySettings, issueToken, verifyToken };
