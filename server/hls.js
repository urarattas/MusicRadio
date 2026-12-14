'use strict';

/**
 * HLS 出口：m3u8 主播放列表 + MPEG-TS 切片。
 *
 * 对外地址与 AzuraCast 一致：
 *   /hls/<shortcode>/<mount>.m3u8     <- 例如 /hls/main/aac_hifi.m3u8
 *   /hls/<shortcode>/live.m3u8        <- 兼容别名
 *   /hls/<shortcode>/seg/<trackId>/<n>.ts
 */

const path = require('node:path');

const config = require('./config');
const store = require('./store');
const schedule = require('./schedule');
const library = require('./library');

/** 近 60s 内请求过播放列表的 IP 视为在线听众 */
const listeners = new Map();

function clientIp(req) {
  const raw = (req.ip || (req.socket && req.socket.remoteAddress) || '').toString();
  return raw.replace(/^::ffff:/, '');
}

function touch(req) {
  const ip = clientIp(req);
  if (!ip) return;
  listeners.set(ip, Date.now());
  if (listeners.size > 20000) {
    const cutoff = Date.now() - 120000;
    for (const [key, ts] of listeners) {
      if (ts < cutoff) listeners.delete(key);
    }
  }
}

function counts() {
  const cutoff = Date.now() - 60000;
  let current = 0;
  for (const [ip, ts] of listeners) {
    if (ts < cutoff) listeners.delete(ip);
    else current += 1;
  }
  return { current, unique: current, total: current };
}

function playlistText(win) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-TARGETDURATION:${win.targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${win.firstSeq}`,
  ];

  let previous = null;
  for (const segment of win.segments) {
    // 每条排期都是独立编码的文件，PTS 会重新起算，两种边界都必须打不连续点：
    //   1) segment.first —— 跨排期（换歌，或同一首歌被重复排了两次）；
    //   2) 序号空洞 —— 删歌 / 重建排期留下断号，不打会让播放器按位置推算错的序号。
    if (previous !== null && (segment.first || segment.seq !== previous.seq + 1)) {
      lines.push('#EXT-X-DISCONTINUITY');
    }
    // 按 Apple 的惯例：PROGRAM-DATE-TIME 放在 EXTINF 之前，作用于紧随其后的切片
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(segment.pdtMs).toISOString()}`);
    lines.push(`#EXTINF:${segment.duration.toFixed(3)},`);
    lines.push(`seg/${segment.trackId}/${String(segment.index).padStart(5, '0')}.ts`);
    previous = segment;
  }

  return `${lines.join('\n')}\n`;
}

function playlistHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
}

function mount(app) {
  // 预检 / 通用 CORS
  app.use('/hls', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Origin, Range, Accept, Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      res.status(204).end();
      return;
    }
    next();
  });

  app.get('/hls/:sc/:file', (req, res) => {
    const settings = store.db.settings;
    const sc = String(req.params.sc || '');
    const file = String(req.params.file || '');

    if (sc !== settings.station.shortcode) {
      res.status(404).type('text/plain').send('unknown station');
      return;
    }

    const mountName = settings.hls.mountName || 'aac_hifi';
    if (file !== `${mountName}.m3u8` && file !== 'live.m3u8') {
      res.status(404).type('text/plain').send('unknown mount');
      return;
    }

    touch(req);

    const window = schedule.buildWindow(
      Date.now(),
      settings.playback.windowSegments,
    );

    playlistHeaders(res);

    if (!window) {
      res.setHeader('Retry-After', '3');
      res.status(503).type('text/plain').send('#EXTM3U\n# 播放列表尚未就绪：曲库正在编码或尚未上传歌曲\n');
      return;
    }

    const body = playlistText(window);
    res.setHeader('Content-Length', String(Buffer.byteLength(body)));
    res.send(body);
  });

  app.get('/hls/:sc/seg/:trackId/:file', (req, res) => {
    const settings = store.db.settings;
    const sc = String(req.params.sc || '');
    const trackId = String(req.params.trackId || '');
    const file = String(req.params.file || '');

    if (sc !== settings.station.shortcode) {
      res.status(404).end();
      return;
    }
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(trackId)) {
      res.status(400).end();
      return;
    }

    // 播放列表里发的是 seg/<trackId>/00012.ts，:file 就是 "00012.ts"
    const match = /^(\d{3,6})\.ts$/.exec(file);
    if (!match) {
      res.status(404).end();
      return;
    }

    const track = library.getTrack(trackId);
    if (!track || !track.encoded || !Array.isArray(track.encoded.durations)) {
      res.status(404).end();
      return;
    }

    const index = Number(match[1]);
    if (!(index >= 0) || index >= track.encoded.durations.length) {
      res.status(404).end();
      return;
    }

    // 用 root + 相对文件名：这样 DATA_DIR 里即使有一段带点的目录（如 /srv/.data），
    // 也不会被 express 的 dotfiles 规则误杀。路径安全由 trackId 白名单 + 6 位数字序号保证。
    res.type('video/mp2t');
    res.sendFile(
      `seg${match[1]}.ts`,
      {
        root: path.join(config.dirs.encoded, trackId),
        maxAge: 31536000000,
        immutable: true,
        dotfiles: 'allow',
        acceptRanges: true,
      },
      (err) => {
        if (!err) return;
        if (res.headersSent) return;
        const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 404;
        res.status(status).end();
      },
    );
  });
}

module.exports = { mount, counts, touch };
