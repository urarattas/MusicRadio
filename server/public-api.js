'use strict';

/**
 * 公开 API。字段与 AzuraCast 的 /api/nowplaying 对齐，
 * 这样前端、脚本、第三方播放器都能按同一套结构消费本服务。
 */

const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const store = require('./store');
const schedule = require('./schedule');
const library = require('./library');
const hls = require('./hls');

const startedAt = Date.now();

/* ------------------------------------------------------------------ *
 * 基础
 * ------------------------------------------------------------------ */

function settings() {
  return store.db.settings;
}

function baseUrl(req) {
  const configured = (config.publicBaseUrl || settings().publicBaseUrl || '').replace(/\/+$/, '');
  if (configured) return configured;

  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader || req.protocol || 'http')
    .split(',')[0]
    .trim();
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${config.publicPort}`;
  const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader).split(',')[0].trim();

  // 管理端口（默认 8081）上访问时，对外地址必须指回公开端口，否则粘贴出来的 m3u8 是死链
  const localPort = req.socket && req.socket.localPort;
  if (localPort && localPort !== config.publicPort) {
    const hostname = host.replace(/:\d+$/, '');
    const suffix = config.publicPort === 80 || config.publicPort === 443 ? '' : `:${config.publicPort}`;
    return `${proto}://${hostname}${suffix}`;
  }

  return `${proto}://${host}`;
}

function streamPath(sc, mountName) {
  return `/hls/${sc}/${mountName}.m3u8`;
}

function streamUrl(req) {
  const s = settings();
  return `${baseUrl(req)}${streamPath(s.station.shortcode, s.hls.mountName)}`;
}

function matchesShortcode(value) {
  return String(value || '') === settings().station.shortcode;
}

/* ------------------------------------------------------------------ *
 * 序列化
 * ------------------------------------------------------------------ */

function songJson(track, base, sc) {
  if (!track) return null;
  const title = library.displayTitle(track) || 'Unknown';
  const artist = library.displayArtist(track) || '';
  return {
    id: track.id,
    art: `${base}/api/station/${sc}/art/${track.id}.jpg`,
    text: artist ? `${artist} - ${title}` : title,
    artist,
    title,
    album: track.album || '',
    genre: track.genre || '',
    isrc: '',
    lyrics: track.lyrics || '',
    custom_fields: {
      codec: (track.probe && track.probe.codec) || String(track.ext || '').replace('.', ''),
      bitrate: (track.encoded && track.encoded.bitrateKbps) || 0,
      source: String(track.ext || '').replace('.', ''),
    },
  };
}

function stationJson(req) {
  const s = settings();
  const sc = s.station.shortcode;
  const base = baseUrl(req);
  const counts = hls.counts();
  const url = streamUrl(req);
  const bitrate = s.encoding.bitrateKbps;

  return {
    id: 1,
    name: s.station.name,
    shortcode: sc,
    description: s.station.description,
    frontend: 'internal',
    backend: 'internal',
    timezone: process.env.TZ || 'UTC',
    listen_url: url,
    url: s.station.url || `${base}/`,
    public_player_url: `${base}/public/${sc}`,
    is_public: true,
    requests_enabled: false,
    mounts: [
      {
        id: 1,
        name: `HLS ${bitrate}kbps AAC`,
        url,
        bitrate,
        format: 'aac',
        listeners: { total: counts.total, unique: counts.unique, current: counts.current },
        path: streamPath(sc, s.hls.mountName),
        is_default: true,
      },
    ],
    remotes: [],
    hls_enabled: true,
    hls_is_default: true,
    hls_url: url,
    hls_listeners: counts.current,
  };
}

function nowPlayingJson(req) {
  const s = settings();
  const sc = s.station.shortcode;
  const base = baseUrl(req);
  const counts = hls.counts();
  const located = schedule.locate();

  const { current, next } = located;

  const nowPlaying = current
    ? {
        sh_id: current.entry.shId,
        played_at: Math.floor(current.entry.startMs / 1000),
        duration: Number(current.entry.seconds.toFixed(2)),
        playlist: 'Main Rotation',
        streamer: '',
        is_request: false,
        song: songJson(current.track, base, sc),
        elapsed: Math.floor(current.elapsed),
        remaining: Math.floor(current.remaining),
      }
    : null;

  const playingNext =
    next && next.trackId
      ? {
          cued_at: Math.floor(next.startMs / 1000),
          played_at: Math.floor(next.startMs / 1000),
          duration: Number(next.seconds.toFixed(2)),
          playlist: 'Main Rotation',
          is_request: false,
          song: songJson(scheduleTrack(next), base, sc),
        }
      : null;

  const songHistory = schedule.history(10).map(({ entry, track }) => ({
    sh_id: entry.shId,
    played_at: Math.floor(entry.startMs / 1000),
    duration: Number(entry.seconds.toFixed(2)),
    playlist: 'Main Rotation',
    streamer: '',
    is_request: false,
    song: songJson(track, base, sc),
  }));

  return {
    station: stationJson(req),
    listeners: { total: counts.total, unique: counts.unique, current: counts.current },
    live: { is_live: false, streamer_name: '', broadcast_start: null, art: null },
    now_playing: nowPlaying,
    playing_next: playingNext,
    song_history: songHistory,
    is_online: Boolean(current),
    stream: {
      m3u8: streamUrl(req),
      segmentSeconds: s.encoding.hlsSegmentSeconds,
      windowSegments: s.playback.windowSegments,
    },
  };
}

function scheduleTrack(entry) {
  return library.getTrack(entry.trackId);
}

/* ------------------------------------------------------------------ *
 * 封面占位图
 * ------------------------------------------------------------------ */

function hashInt(value) {
  let hash = 2166136261;
  const text = String(value || '');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

function placeholderSvg(seed) {
  const hash = hashInt(seed);
  const hue = hash % 360;
  const hue2 = (hue + 46) % 360;
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" width="600" height="600">',
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">',
    `<stop offset="0%" stop-color="hsl(${hue}, 58%, 19%)"/>`,
    `<stop offset="100%" stop-color="hsl(${hue2}, 52%, 7%)"/>`,
    '</linearGradient></defs>',
    '<rect width="600" height="600" fill="url(#g)"/>',
    '<g fill="none" stroke="rgba(255,255,255,0.15)" stroke-width="1.5">',
    '<circle cx="300" cy="300" r="150"/><circle cx="300" cy="300" r="112"/><circle cx="300" cy="300" r="74"/>',
    '</g>',
    '<circle cx="300" cy="300" r="13" fill="rgba(255,255,255,0.32)"/>',
    '</svg>',
  ].join('');
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

function mount(app) {
  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Origin, Accept, Content-Type');
      res.status(204).end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/nowplaying', (req, res) => {
    res.json([nowPlayingJson(req)]);
  });

  app.get('/api/nowplaying/:sc', (req, res) => {
    if (!matchesShortcode(req.params.sc)) {
      res.status(404).json({ error: 'unknown station' });
      return;
    }
    res.json(nowPlayingJson(req));
  });

  app.get('/api/station/:sc/now_playing', (req, res) => {
    if (!matchesShortcode(req.params.sc)) {
      res.status(404).json({ error: 'unknown station' });
      return;
    }
    res.json(nowPlayingJson(req));
  });

  app.get('/api/station/:sc/history', (req, res) => {
    if (!matchesShortcode(req.params.sc)) {
      res.status(404).json({ error: 'unknown station' });
      return;
    }
    const s = settings();
    const base = baseUrl(req);
    const items = schedule.history(30).map(({ entry, track }) => ({
      sh_id: entry.shId,
      played_at: Math.floor(entry.startMs / 1000),
      duration: Number(entry.seconds.toFixed(2)),
      song: songJson(track, base, s.station.shortcode),
    }));
    res.json({ items, total: items.length });
  });

  app.get('/api/station/:sc/art/:file', artHandler);

  app.get('/api/status', (req, res) => {
    const s = settings();
    const stats = library.stats();
    const counts = hls.counts();
    res.json({
      ok: true,
      version: config.version,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      shortcode: s.station.shortcode,
      mount: s.hls.mountName,
      m3u8: streamUrl(req),
      tracks: { ready: stats.ready, pending: stats.pending, error: stats.error },
      listeners: counts.current,
      schedule: schedule.stats(),
    });
  });

  // 排期诊断：把这段 JSON 贴回来，就能定位「读秒不对 / 窗口不对」这类问题
  app.get('/api/debug/timeline', (req, res) => {
    const s = settings();
    const now = Date.now();
    const located = schedule.locate(now);
    const win = schedule.buildWindow(now, s.playback.windowSegments);
    const current = located.current;

    res.json({
      now,
      nowIso: new Date(now).toISOString(),
      station: { shortcode: s.station.shortcode, mount: s.hls.mountName },
      current: current
        ? {
            shId: current.entry.shId,
            trackId: current.entry.trackId,
            title: library.displayTitle(current.track),
            startMs: current.entry.startMs,
            startIso: new Date(current.entry.startMs).toISOString(),
            seconds: current.entry.seconds,
            elapsed: Number(current.elapsed.toFixed(2)),
            remaining: Number(current.remaining.toFixed(2)),
            startSeq: current.entry.startSeq,
            segCount: current.entry.segCount,
          }
        : null,
      next: located.next
        ? {
            trackId: located.next.trackId,
            startMs: located.next.startMs,
            seconds: located.next.seconds,
          }
        : null,
      schedule: schedule.stats(),
      window: win
        ? {
            firstSeq: win.firstSeq,
            count: win.segments.length,
            targetDuration: win.targetDuration,
            lastTrackId: win.segments[win.segments.length - 1].trackId,
            lastIndex: win.segments[win.segments.length - 1].index,
          }
        : null,
    });
  });

  app.get('/healthz', (req, res) => {
    res.type('text/plain').send('ok');
  });

  app.get('/vendor/hls.min.js', (req, res) => {
    const candidates = [];
    try {
      candidates.push(require.resolve('hls.js/dist/hls.min.js'));
    } catch {
      /* 走下面的路径兜底 */
    }
    candidates.push(path.join(config.ROOT, 'node_modules', 'hls.js', 'dist', 'hls.min.js'));
    candidates.push(path.join(config.ROOT, 'node_modules', 'hls.js', 'dist', 'hls.js'));

    const found = candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });

    if (!found) {
      res.status(404).type('text/plain').send('hls.js 未安装：请先执行 npm install');
      return;
    }
    res.type('application/javascript').setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(found);
  });
}

/**
 * 封面处理器：有真实封面就发文件，否则返回确定性渐变占位 SVG。
 * 公开站点与管理站点挂同一个处理器，管理端用相对路径即可命中（CSP img-src 'self'）。
 */
function artHandler(req, res) {
  const sc = String(req.params.sc || '');
  if (!matchesShortcode(sc)) {
    res.status(404).end();
    return;
  }

  const match = /^([A-Za-z0-9_-]{1,40})\.jpg$/.exec(String(req.params.file || ''));
  if (!match) {
    res.status(404).end();
    return;
  }

  const trackId = match[1];
  const filePath = library.artPath(trackId);
  if (fs.existsSync(filePath)) {
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.sendFile(filePath, { dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
    return;
  }

  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.send(placeholderSvg(trackId));
}

module.exports = { mount, artHandler, nowPlayingJson, stationJson, baseUrl, streamUrl, streamPath };
