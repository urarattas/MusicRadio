'use strict';

/**
 * 曲库：入库、编码队列、元数据、挑选下一首。
 *
 * 编码队列串行执行（ffmpeg 单实例已能吃满一个核，并发反而抢 IO），
 * 进度通过 track.encodeProgress 暴露给管理端。
 */

const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const logger = require('./logger');
const store = require('./store');
const ffmpeg = require('./ffmpeg');
const util = require('./util');
const bus = require('./bus');

const IDLE_ID = '__idle__';

const ALLOWED_EXT = new Set([
  '.flac', '.mp3', '.m4a', '.mp4', '.aac', '.ogg', '.oga', '.opus', '.wav', '.aif', '.aiff', '.wma', '.ape', '.alac', '.mka',
]);

let idleTrack = null;
let idlePromise = null;

const queue = [];
let busy = false;
let currentJob = null;

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function artPath(trackId) {
  return path.join(config.dirs.art, `${trackId}.jpg`);
}

function deriveMeta(origName) {
  const base = path.basename(String(origName || 'Unknown'), path.extname(String(origName || '')));
  const cleaned = base.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  const withoutIndex = cleaned.replace(/^\s*\d{1,3}[\s.\-_]+/, '').trim() || cleaned;
  const match = /^(.{1,90}?)\s+[-–—]\s+(.{1,140})$/.exec(withoutIndex);
  if (match) return { artist: match[1].trim(), title: match[2].trim() };
  return { artist: '', title: withoutIndex };
}

function displayTitle(track) {
  if (!track) return '';
  if (track.title) return track.title;
  return deriveMeta(track.origName).title;
}

function displayArtist(track) {
  if (!track) return '';
  return track.artist || deriveMeta(track.origName).artist;
}

async function moveFile(from, to) {
  try {
    await fs.promises.rename(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') {
      // Windows 上 rename 覆盖已存在文件可能失败，退化为复制
      if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
    }
    await fs.promises.copyFile(from, to);
    await fs.promises.unlink(from).catch(() => {});
  }
}

/* ------------------------------------------------------------------ *
 * 占位音轨
 * ------------------------------------------------------------------ */

async function ensureIdle() {
  if (idlePromise) return idlePromise;
  idlePromise = (async () => {
    const outDir = path.join(config.dirs.encoded, IDLE_ID);
    const playlist = path.join(outDir, 'track.m3u8');

    try {
      if (fs.existsSync(playlist)) {
        const durations = ffmpeg.parsePlaylist(fs.readFileSync(playlist, 'utf8'));
        const total = durations.reduce((sum, value) => sum + value, 0);
        // 旧版本生成的 120s 长占位音轨会让第一首歌等两分钟，这里直接重建
        if (durations.length && total <= 45) {
          idleTrack = idleFrom(durations);
          return idleTrack;
        }
        fs.rmSync(outDir, { recursive: true, force: true });
      }
      if (!ffmpeg.isAvailable()) return null;
      const enc = await ffmpeg.encodeIdle({ outDir, segmentSeconds: 4, bitrateKbps: 128 });
      idleTrack = idleFrom(enc.durations, enc);
      logger.info(`占位音轨就绪：${enc.durations.length} 个切片 / ${enc.seconds}s`);
      return idleTrack;
    } catch (err) {
      logger.warn(`占位音轨生成失败：${err.message}`);
      return null;
    }
  })();
  return idlePromise;
}

function idleFrom(durations, enc) {
  const seconds = Number(durations.reduce((a, b) => a + b, 0).toFixed(3));
  return {
    id: IDLE_ID,
    origName: '',
    ext: '.m4a',
    file: null,
    size: 0,
    createdAt: 0,
    enabled: true,
    deletedAt: 0,
    title: '等待歌曲',
    artist: '',
    album: '',
    genre: '',
    lyrics: '',
    metaEdited: true,
    status: 'ready',
    error: null,
    encodeProgress: 1,
    probe: null,
    hasArt: false,
    idle: true,
    encoded: {
      durations,
      seconds,
      segmentSeconds: (enc && enc.segmentSeconds) || 4,
      bitrateKbps: (enc && enc.bitrateKbps) || 128,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 编码队列
 * ------------------------------------------------------------------ */

function enqueue(trackId) {
  if (!trackId || trackId === IDLE_ID) return;
  const track = store.db.tracks.find((t) => t.id === trackId);
  if (!track || track.deletedAt) return;
  if (track.status === 'ready') return;
  if (!queue.includes(trackId)) queue.push(trackId);
  setImmediate(pump);
}

function pump() {
  if (busy) return;
  const trackId = queue.shift();
  if (!trackId) return;
  busy = true;
  encodeOne(trackId)
    .catch((err) => logger.error(`编码任务异常：${err.message}`))
    .finally(() => {
      busy = false;
      currentJob = null;
      setImmediate(pump);
    });
}

async function encodeOne(trackId) {
  const track = store.db.tracks.find((t) => t.id === trackId);
  if (!track || track.deletedAt) return;

  if (!ffmpeg.isAvailable()) {
    track.status = 'error';
    track.error = 'ffmpeg 不可用，请检查容器内是否安装了 ffmpeg';
    store.save();
    return;
  }

  track.status = 'encoding';
  track.error = null;
  track.encodeProgress = 0;
  store.save();
  currentJob = { id: track.id, title: displayTitle(track), progress: 0 };

  const startedAt = Date.now();
  try {
    const info = await ffmpeg.probe(track.file);
    track.probe = {
      duration: Number(info.duration.toFixed(3)),
      codec: info.codec,
      sampleRate: info.sampleRate,
      channels: info.channels,
      bitrateKbps: info.bitrateKbps,
    };

    // 标签优先，但不覆盖管理员手工改过的字段
    if (!track.metaEdited) {
      if (info.tags.title) track.title = info.tags.title;
      if (info.tags.artist) track.artist = info.tags.artist;
      if (info.tags.album) track.album = info.tags.album;
      if (info.tags.genre) track.genre = info.tags.genre;
      if (info.tags.lyrics && !track.lyrics) track.lyrics = info.tags.lyrics.slice(0, 20000);
      if (!track.title) track.title = deriveMeta(track.origName).title;
      if (!track.artist) track.artist = deriveMeta(track.origName).artist;
    }

    if (info.hasArt) {
      try {
        await ffmpeg.extractArt(track.file, artPath(track.id));
        track.hasArt = true;
      } catch (err) {
        logger.warn(`封面提取失败 ${track.id}：${err.message}`);
        track.hasArt = false;
      }
    }

    const outDir = path.join(config.dirs.encoded, track.id);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });

    const encoding = store.db.settings.encoding;
    const result = await ffmpeg.encodeTrack({
      src: track.file,
      outDir,
      segmentSeconds: encoding.hlsSegmentSeconds,
      bitrateKbps: encoding.bitrateKbps,
      sampleRate: encoding.sampleRate,
      channels: encoding.channels,
      durationSec: info.duration,
      onProgress: (progress) => {
        track.encodeProgress = progress;
        if (currentJob) currentJob.progress = progress;
        store.save();
      },
    });

    track.encoded = result;
    track.status = 'ready';
    track.encodeProgress = 1;
    track.error = null;
    store.save();

    bus.emit('track-ready', track);
    logger.info(
      `编码完成：${displayTitle(track)} · ${result.durations.length} 切片 · ${result.seconds}s · 用时 ${Math.round((Date.now() - startedAt) / 1000)}s`,
    );
  } catch (err) {
    track.status = 'error';
    track.error = String(err && err.message ? err.message : err).slice(0, 500);
    track.encodeProgress = 0;
    store.save();
    logger.error(`编码失败 ${track.id} (${path.basename(track.file || '')})：${track.error}`);
  }
}

/* ------------------------------------------------------------------ *
 * 增删改查
 * ------------------------------------------------------------------ */

async function addTrackFromFile({ tmpPath, origName, sourcePath = null }) {
  const ext = path.extname(origName || tmpPath).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) throw new Error(`不支持的音频格式：${ext || '(无扩展名)'}`);

  const trackId = util.id(4);
  const dest = path.join(config.dirs.library, `${trackId}${ext}`);
  await moveFile(tmpPath, dest);

  const stat = await fs.promises.stat(dest);
  if (!stat.size) throw new Error('文件为空');

  const derived = deriveMeta(origName || path.basename(tmpPath));
  const track = {
    id: trackId,
    origName: origName || path.basename(tmpPath),
    ext,
    sourcePath,
    file: dest,
    size: stat.size,
    createdAt: Date.now(),
    enabled: true,
    deletedAt: 0,
    title: derived.title,
    artist: derived.artist,
    album: '',
    genre: '',
    lyrics: '',
    metaEdited: false,
    status: 'pending',
    error: null,
    encodeProgress: 0,
    probe: null,
    encoded: null,
    hasArt: false,
  };

  store.db.tracks.push(track);
  store.save();
  enqueue(track.id);
  bus.emit('library-changed');
  return track;
}

function allTracks({ includeDeleted = false } = {}) {
  return store.db.tracks.filter((t) => includeDeleted || !t.deletedAt);
}

function getTrack(trackId) {
  if (!trackId) return null;
  if (trackId === IDLE_ID) return idleTrack;
  return store.db.tracks.find((t) => t.id === trackId) || null;
}

function isPlayable(track) {
  return Boolean(
    track &&
      track.status === 'ready' &&
      track.enabled !== false &&
      !track.deletedAt &&
      track.encoded &&
      Array.isArray(track.encoded.durations) &&
      track.encoded.durations.length > 0,
  );
}

function playableTracks() {
  return store.db.tracks.filter(isPlayable);
}

function updateMeta(trackId, patch) {
  const track = getTrack(trackId);
  if (!track || track.id === IDLE_ID) throw new Error('歌曲不存在');

  const keys = ['title', 'artist', 'album', 'genre', 'lyrics'];
  for (const key of keys) {
    if (patch[key] === undefined) continue;
    track[key] = String(patch[key]).slice(0, key === 'lyrics' ? 40000 : 300);
  }
  if (patch.enabled !== undefined) track.enabled = Boolean(patch.enabled);
  track.metaEdited = true;
  store.save();
  bus.emit('library-changed');
  return track;
}

function retry(trackId) {
  const track = getTrack(trackId);
  if (!track || track.id === IDLE_ID) throw new Error('歌曲不存在');
  if (!track.file || !fs.existsSync(track.file)) throw new Error('源文件已丢失，请重新上传');

  // 重编码会先删掉切片目录，正在排期里的歌会导致听众瞬间 404
  const now = Date.now();
  const inRotation = store.db.schedule.some(
    (entry) => entry.trackId === trackId && entry.startMs + entry.seconds * 1000 > now - 1000,
  );
  if (track.status === 'ready' && inRotation) {
    throw new Error('这首歌还在排期里：重新编码会删掉正在下发的切片。请先在「排期」点「重建排期」再重试。');
  }

  track.status = 'pending';
  track.error = null;
  track.encodeProgress = 0;
  store.save();
  enqueue(track.id);
  return track;
}

function hardDeleteFiles(track) {
  const dir = path.join(config.dirs.encoded, track.id);
  fs.rmSync(dir, { recursive: true, force: true });
  if (track.file) fs.rmSync(track.file, { force: true });
  fs.rmSync(artPath(track.id), { force: true });
}

/**
 * 删除：若仍在排期内则软删除（等播完再清文件），否则立刻清理。
 */
function remove(trackId) {
  if (trackId === IDLE_ID) throw new Error('不能删除占位音轨');
  const index = store.db.tracks.findIndex((t) => t.id === trackId);
  if (index < 0) throw new Error('歌曲不存在');

  const track = store.db.tracks[index];
  const now = Date.now();
  const inRotation = store.db.schedule.some(
    (entry) => entry.trackId === trackId && entry.startMs + entry.seconds * 1000 > now,
  );

  if (inRotation) {
    track.deletedAt = now;
    track.enabled = false;
    store.save();
    bus.emit('library-changed');
    return { deferred: true };
  }

  store.db.schedule = store.db.schedule.filter(
    (entry) => !(entry.trackId === trackId && entry.startMs + entry.seconds * 1000 <= now - 10 * 60 * 1000),
  );
  store.db.tracks.splice(index, 1);
  hardDeleteFiles(track);
  store.save();
  bus.emit('library-changed');
  return { deferred: false };
}

/** 定期清理已软删除且不再被排期引用的歌曲 */
function purgeDeleted() {
  const pending = store.db.tracks.filter((t) => t.deletedAt);
  if (!pending.length) return;

  const now = Date.now();
  const referenced = new Set();
  for (const entry of store.db.schedule) {
    if (entry.startMs + entry.seconds * 1000 > now - 2000) referenced.add(entry.trackId);
  }

  let changed = false;
  store.db.tracks = store.db.tracks.filter((track) => {
    if (!track.deletedAt) return true;
    if (referenced.has(track.id)) return true;
    hardDeleteFiles(track);
    changed = true;
    logger.info(`清理已删除歌曲：${displayTitle(track)}`);
    return false;
  });

  if (changed) {
    store.save();
    bus.emit('library-changed');
  }
}

/* ------------------------------------------------------------------ *
 * 挑选下一首
 * ------------------------------------------------------------------ */

function pickNext(recentTrackIds) {
  const pool = playableTracks();
  if (!pool.length) return isPlayable(idleTrack) ? idleTrack : null;

  const settings = store.db.settings.playback;

  if (settings.shuffle) {
    const avoidCount = Math.max(0, Number(settings.avoidRecent) || 0);
    const recent = recentTrackIds.slice(-avoidCount);
    const avoid = new Set(recent);
    const filtered = pool.filter((t) => !avoid.has(t.id));
    const candidates = filtered.length ? filtered : pool;
    return candidates[Math.floor(Math.random() * candidates.length)];
  }

  const ordered = [...pool].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const lastId = recentTrackIds[recentTrackIds.length - 1];
  const lastIndex = ordered.findIndex((t) => t.id === lastId);
  return ordered[(lastIndex + 1) % ordered.length];
}

/* ------------------------------------------------------------------ *
 * 目录导入
 * ------------------------------------------------------------------ */

async function walk(dir, out, depth) {
  if (depth > 8 || out.length >= 5000) return;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out, depth + 1);
    else if (entry.isFile() && ALLOWED_EXT.has(path.extname(entry.name).toLowerCase())) out.push(full);
    if (out.length >= 5000) return;
  }
}

async function importFolder(targetDir) {
  const root = path.resolve(targetDir);
  const stat = await fs.promises.stat(root).catch(() => null);
  if (!stat || !stat.isDirectory()) throw new Error(`目录不存在：${root}`);

  const files = [];
  await walk(root, files, 0);

  const known = new Set(store.db.tracks.map((t) => t.sourcePath).filter(Boolean));
  const fresh = files.filter((file) => !known.has(file));
  const skipped = files.length - fresh.length;

  // 扫描同步返回，实际的复制+入库放后台，避免请求超时
  runImport(root, fresh).catch((err) => logger.error(`导入中断：${err.message}`));

  return {
    queued: fresh.length,
    skipped,
    files: fresh.slice(0, 200).map((file) => path.relative(root, file)),
    errors: [],
  };
}

async function runImport(root, files) {
  let done = 0;
  let failed = 0;
  for (const file of files) {
    try {
      const tmp = path.join(config.dirs.tmp, `${util.id(6)}${path.extname(file).toLowerCase()}`);
      await fs.promises.copyFile(file, tmp);
      await addTrackFromFile({ tmpPath: tmp, origName: path.basename(file), sourcePath: file });
      done += 1;
    } catch (err) {
      failed += 1;
      logger.warn(`导入失败 ${path.basename(file)}：${err.message}`);
    }
    if (done % 20 === 0) logger.info(`导入进度 ${done}/${files.length}`);
  }
  logger.info(`导入完成：成功 ${done}，失败 ${failed}，来源 ${root}`);
  bus.emit('library-changed');
}

/* ------------------------------------------------------------------ *
 * 序列化 / 统计
 * ------------------------------------------------------------------ */

function toJson(track, shortcode) {
  const sc = shortcode || store.db.settings.station.shortcode;
  return {
    id: track.id,
    title: displayTitle(track),
    artist: displayArtist(track),
    album: track.album || '',
    genre: track.genre || '',
    duration: track.encoded ? Number(track.encoded.seconds.toFixed(2)) : (track.probe ? track.probe.duration : 0),
    codec: (track.probe && track.probe.codec) || String(track.ext || '').replace('.', ''),
    bitrateKbps: (track.encoded && track.encoded.bitrateKbps) || (track.probe && track.probe.bitrateKbps) || 0,
    sampleRate: (track.encoded && track.encoded.sampleRate) || (track.probe && track.probe.sampleRate) || 0,
    size: track.size || 0,
    status: track.status,
    error: track.error || null,
    enabled: track.enabled !== false,
    createdAt: track.createdAt || 0,
    artUrl: `/api/station/${sc}/art/${track.id}.jpg`,
    encodeProgress: track.encodeProgress === undefined ? 0 : Number(track.encodeProgress.toFixed(3)),
    segmentCount: track.encoded ? track.encoded.durations.length : 0,
    lyrics: track.lyrics || '',
  };
}

function list({ q = '', status = '', offset = 0, limit = 50 } = {}) {
  const sc = store.db.settings.station.shortcode;
  let items = allTracks();

  const counts = { ready: 0, pending: 0, error: 0, disabled: 0 };
  for (const track of items) {
    if (track.enabled === false) counts.disabled += 1;
    if (track.status === 'ready') counts.ready += 1;
    else if (track.status === 'error') counts.error += 1;
    else counts.pending += 1;
  }

  if (q) {
    const needle = String(q).toLowerCase();
    items = items.filter((track) =>
      [track.title, track.artist, track.album, track.origName, track.genre]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle)),
    );
  }

  if (status === 'ready' || status === 'error') {
    items = items.filter((track) => track.status === status);
  } else if (status === 'pending') {
    items = items.filter((track) => track.status !== 'ready' && track.status !== 'error');
  } else if (status === 'disabled') {
    items = items.filter((track) => track.enabled === false);
  }

  const total = items.length;
  const start = Math.max(0, Number(offset) || 0);
  const size = Math.max(1, Math.min(200, Number(limit) || 50));
  return {
    items: items.slice(start, start + size).map((track) => toJson(track, sc)),
    total,
    counts,
  };
}

function stats() {
  let ready = 0;
  let pending = 0;
  let error = 0;
  let disabled = 0;
  let bytes = 0;
  let seconds = 0;

  for (const track of allTracks()) {
    if (track.enabled === false) disabled += 1;
    if (track.status === 'ready') {
      ready += 1;
      seconds += (track.encoded && track.encoded.seconds) || 0;
    } else if (track.status === 'error') error += 1;
    else pending += 1;
    bytes += track.size || 0;
  }

  return { ready, pending, error, disabled, totalDurationSec: Math.round(seconds), bytes };
}

function encoderState() {
  return {
    busy,
    queue: queue.length,
    current: currentJob ? { id: currentJob.id, title: currentJob.title, progress: Number(currentJob.progress.toFixed(3)) } : null,
  };
}

/* ------------------------------------------------------------------ *
 * 启动
 * ------------------------------------------------------------------ */

function init() {
  let requeued = 0;
  for (const track of store.db.tracks) {
    if (track.deletedAt) continue;
    if (track.status === 'ready' && !isPlayable(track)) track.status = 'pending';
    if (track.status === 'pending' || track.status === 'encoding') {
      track.status = 'pending';
      track.encodeProgress = 0;
      if (!queue.includes(track.id)) queue.push(track.id);
      requeued += 1;
    }
  }
  if (requeued) {
    logger.info(`重新入队 ${requeued} 首待编码歌曲`);
    store.save();
    setImmediate(pump);
  }
  ensureIdle().catch(() => {});
}

module.exports = {
  IDLE_ID,
  ALLOWED_EXT,
  init,
  ensureIdle,
  addTrackFromFile,
  importFolder,
  updateMeta,
  retry,
  remove,
  purgeDeleted,
  getTrack,
  isPlayable,
  playableTracks,
  pickNext,
  list,
  stats,
  toJson,
  encoderState,
  displayTitle,
  displayArtist,
  artPath,
  allTracks,
  deriveMeta,
};
