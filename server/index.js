'use strict';

/**
 * 进程入口：一个进程内跑两个 HTTP 服务。
 *   8080 公开站点：播放器 + HLS + 公开 API
 *   8081 管理控制台：登录、上传、曲库、排期（默认只在局域网/本机可达）
 */

const path = require('node:path');
const http = require('node:http');
const express = require('express');

const config = require('./config');
const logger = require('./logger');
const store = require('./store');
const ffmpeg = require('./ffmpeg');
const library = require('./library');
const schedule = require('./schedule');
const hls = require('./hls');
const publicApi = require('./public-api');
const adminApi = require('./admin-api');

/* ------------------------------------------------------------------ *
 * 安全响应头
 * ------------------------------------------------------------------ */

function securityHeaders(isAdmin) {
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (isAdmin) {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      res.setHeader(
        'Content-Security-Policy',
        [
          "default-src 'self'",
          "img-src 'self' data: blob: http: https:",
          "media-src 'self' blob:",
          "style-src 'self' 'unsafe-inline'",
          "script-src 'self'",
          "connect-src 'self'",
          "font-src 'self'",
          "frame-ancestors 'none'",
          "base-uri 'none'",
          "form-action 'self'",
        ].join('; '),
      );
    } else {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    }
    next();
  };
}

/* ------------------------------------------------------------------ *
 * 公开站点
 * ------------------------------------------------------------------ */

const publicApp = express();
publicApp.set('trust proxy', config.trustProxy);
publicApp.disable('x-powered-by');
publicApp.use(securityHeaders(false));

hls.mount(publicApp);
publicApi.mount(publicApp);

publicApp.use(
  '/',
  express.static(path.join(config.ROOT, 'web', 'public'), { index: false, maxAge: '10m', etag: true }),
);

// 播放器页面（/ 与 /public/<shortcode> 都指向同一个 SPA）
publicApp.get(['/', '/public/:sc'], (req, res) => {
  res.sendFile(path.join(config.ROOT, 'web', 'public', 'index.html'));
});

publicApp.use((req, res) => {
  res.status(404).type('text/plain').send('Not Found');
});

publicApp.use((err, req, res, next) => {
  const status = err && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) logger.error(`公开站点错误 ${req.method} ${req.originalUrl}：${err && err.message}`);
  if (res.headersSent) {
    next(err);
    return;
  }
  res.status(status).json({ error: status === 500 ? 'internal error' : String((err && err.message) || 'bad request') });
});

/* ------------------------------------------------------------------ *
 * 管理控制台
 * ------------------------------------------------------------------ */

const adminApp = express();
// 管理端不信任 X-Forwarded-For：局域网白名单与登录限速都必须按真实对端地址判断，
// 否则任何人都能用伪造的转发头绕过白名单。反代请在反代上做来源限制。
adminApp.set('trust proxy', false);
adminApp.disable('x-powered-by');
adminApp.use(securityHeaders(true));

adminApi.mount(adminApp);

// 管理页面也要显示封面：复用公开站的封面处理器，相对路径即可命中（CSP img-src 'self'）
adminApp.get('/api/station/:sc/art/:file', publicApi.artHandler);

adminApp.use(
  '/',
  express.static(path.join(config.ROOT, 'web', 'admin'), { index: false, maxAge: '60s', etag: true }),
);

adminApp.get(['/', '/admin'], (req, res) => {
  res.sendFile(path.join(config.ROOT, 'web', 'admin', 'index.html'));
});

adminApp.use((req, res) => {
  res.status(404).type('text/plain').send('Not Found');
});

adminApp.use((err, req, res, next) => {
  const status = err && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) logger.error(`管理站点错误 ${req.method} ${req.originalUrl}：${err && err.message}`);
  if (res.headersSent) {
    next(err);
    return;
  }
  res.status(status).json({ error: status === 500 ? 'internal error' : String((err && err.message) || 'bad request') });
});

/* ------------------------------------------------------------------ *
 * 启动
 * ------------------------------------------------------------------ */

function listen(server, port, host, label) {
  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`${label}端口 ${port} 已被占用`));
        return;
      }
      reject(err);
    });
    server.listen(port, host, () => {
      logger.info(`${label}已监听 http://${host}:${port}`);
      resolve(server);
    });
  });
}

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`收到 ${signal}，正在退出…`);
  try {
    store.saveNow();
  } catch {
    /* ignore */
  }
  setTimeout(() => process.exit(0), 300).unref();
}

async function main() {
  logger.info(`MusicRadio v${config.version}`);
  logger.info(`数据目录 ${config.dirs.data}`);
  logger.info(`导入目录 ${config.importDir}`);

  const hasFfmpeg = await ffmpeg.check();
  if (!hasFfmpeg) {
    logger.error('未检测到 ffmpeg/ffprobe：上传的歌曲将无法编码，直播不可用');
  }

  const settings = store.db.settings;
  logger.info(`频道 ${settings.station.shortcode} · 挂载 ${settings.hls.mountName} · ${settings.encoding.bitrateKbps}kbps AAC · 切片 ${settings.encoding.hlsSegmentSeconds}s`);

  library.init();

  // 先把占位音轨准备好，保证 m3u8 从第一秒就是合法可播的
  await library.ensureIdle();

  schedule.init();
  schedule.ensureHorizon();

  const publicServer = http.createServer(publicApp);
  const adminServer = http.createServer(adminApp);
  publicServer.keepAliveTimeout = 65000;
  adminServer.keepAliveTimeout = 65000;

  await listen(publicServer, config.publicPort, config.host, '公开站点');
  await listen(adminServer, config.adminPort, config.adminHost, '管理控制台');

  logger.info(`HLS 直播地址：/hls/${settings.station.shortcode}/${settings.hls.mountName}.m3u8`);

  setInterval(() => {
    try {
      library.purgeDeleted();
    } catch (err) {
      logger.error(`清理任务失败：${err.message}`);
    }
  }, 60000).unref();

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  publicServer.on('error', (err) => logger.error(`公开站点异常：${err.message}`));
  adminServer.on('error', (err) => logger.error(`管理站点异常：${err.message}`));
}

process.on('unhandledRejection', (reason) => {
  logger.error('未处理的 Promise 拒绝：', reason instanceof Error ? reason.stack || reason.message : reason);
});

process.on('uncaughtException', (err) => {
  logger.error('未捕获异常，进程即将退出（由 restart 策略自愈）：', err && err.stack ? err.stack : err);
  try {
    store.saveNow();
  } catch {
    /* ignore */
  }
  process.exit(1);
});

main().catch((err) => {
  logger.error(`启动失败：${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
