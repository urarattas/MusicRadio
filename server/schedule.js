'use strict';

/**
 * 直播时间线（本项目最核心的一块）。
 *
 * 思路：不做实时转码，而是维护一条**绝对时间轴**：
 *   每条排期 = { trackId, startMs, seconds, segCount, startSeq }
 * 每次请求 m3u8 时，用当前墙钟定位到「第几条排期 / 第几个切片」，
 * 再往回取 windowSegments 个切片拼成播放列表。
 *
 * 关键不变量：
 *  1. 相邻排期首尾相接（startMs 严格等于上一条的 endMs），切歌不丢时间；
 *  2. startSeq 单调递增且永不复用（即使重建排期），保证 HLS 的 MEDIA-SEQUENCE 只往前走；
 *  3. 切片 URL 以 trackId 定位（/hls/<sc>/seg/<trackId>/<n>.ts），内容天然不可变，可长缓存。
 */

const logger = require('./logger');
const store = require('./store');
const library = require('./library');
const util = require('./util');
const bus = require('./bus');

/** 头部的排期保留 10 分钟，供最近播放与短暂重连使用 */
const RETENTION_MS = 10 * 60 * 1000;
/** 至少保留这么多条，避免历史列表空掉 */
const MIN_KEEP = 40;

let forceDiscontinuity = true;
let horizonTimer = null;
let lastHorizonAt = 0;

function entryEnd(entry) {
  return entry.startMs + entry.seconds * 1000;
}

function entries() {
  return store.db.schedule;
}

/* ------------------------------------------------------------------ *
 * 排期生成
 * ------------------------------------------------------------------ */

function append(track, startMs, discontinuity) {
  const encoded = track && track.encoded;
  if (!encoded || !Array.isArray(encoded.durations) || !encoded.durations.length) return null;
  if (!(encoded.seconds > 0)) return null;

  const entry = {
    id: util.id(4),
    shId: store.db.nextShId,
    trackId: track.id,
    startMs,
    seconds: encoded.seconds,
    segCount: encoded.durations.length,
    startSeq: store.db.nextSeq,
    discontinuity: Boolean(discontinuity),
    idle: track.id === library.IDLE_ID,
  };

  store.db.nextShId += 1;
  store.db.nextSeq += entry.segCount;
  store.db.schedule.push(entry);
  return entry;
}

function prune(now) {
  const list = store.db.schedule;
  const cutoff = now - RETENTION_MS;
  let drop = 0;
  while (drop < list.length - MIN_KEEP && entryEnd(list[drop]) < cutoff) drop += 1;
  if (drop > 0) list.splice(0, drop);
  return drop > 0;
}

/**
 * 补齐未来 horizonMinutes 的排期。可在任意时刻重复调用（幂等）。
 */
/**
 * 丢弃未来排期后，把 nextSeq 收回「最后一条保留排期的末尾」。
 * 被丢掉的条目从未出现在任何播放列表里（播放列表只含已经播到的切片），
 * 所以这些号码可以安全回收；收回来之后下一个条目的序号与前面连续，
 * 窗口 / MEDIA-SEQUENCE 就不会出现断号（断号会让窗口在切歌瞬间塌成 1 片）。
 */
function renormalizeSeq() {
  const list = store.db.schedule;
  const last = list.length ? list[list.length - 1] : null;
  const next = last ? last.startSeq + last.segCount : 0;
  if (next < store.db.nextSeq) store.db.nextSeq = next;
  return next;
}

/**
 * 曲库一旦出现可播歌曲，就把「还没播出」的占位排期整段丢掉。
 * 否则第一首歌会被排在几十分钟的占位音轨之后。
 */
function dropPendingIdle(now) {
  if (!library.playableTracks().length) return false;
  const list = store.db.schedule;
  let dropped = false;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].startMs <= now) break;
    if (list[i].idle) {
      list.splice(i, 1);
      dropped = true;
    }
  }
  if (dropped) renormalizeSeq();
  return dropped;
}

function ensureHorizon() {
  const now = Date.now();
  const settings = store.db.settings.playback;
  const horizonMs = Math.max(15, Math.min(360, Number(settings.horizonMinutes) || 90)) * 60000;
  // 只有占位音轨可用时不要排满整个 horizon，否则第一首歌会被推到几十分钟之后
  const idleHorizonMs = 4 * 60 * 1000;

  const pruned = prune(now);
  const dropped = dropPendingIdle(now);
  const changed = pruned || dropped;

  const list = store.db.schedule;
  let tail = list.length ? entryEnd(list[list.length - 1]) : now;
  let discontinuity = forceDiscontinuity;
  forceDiscontinuity = false;

  // 起播 / 续播时把时间轴往回挪一个窗口：这样第一个客户端就能拿到满窗列表，
  // 不用等 24 秒把窗口慢慢"长"出来，VLC 与 hls.js 都能更快出声。
  const prefillMs = Math.max(
    0,
    Math.min(
      40000,
      (Number(settings.windowSegments) || 6) * (Number(store.db.settings.encoding.hlsSegmentSeconds) || 4) * 1000,
    ),
  );

  if (!list.length) {
    tail = now - prefillMs;
    discontinuity = true;
  } else if (tail < now - 1500) {
    // 服务停止过 / 排期被清空：从窗口之前重新起播，并打一个不连续点
    tail = now - prefillMs;
    discontinuity = true;
  }

  let added = 0;
  const MAX_APPEND = 400;
  while (added < MAX_APPEND && tail < now + horizonMs) {
    const recent = list.slice(-60).map((entry) => entry.trackId);
    const track = library.pickNext(recent);
    if (!track) break;
    if (track.id === library.IDLE_ID && tail > now + idleHorizonMs) break;
    const entry = append(track, tail, discontinuity);
    if (!entry) break;
    discontinuity = false;
    tail = entryEnd(entry);
    added += 1;
  }

  if (added > 0 || changed) store.save();
  lastHorizonAt = now;
  return added;
}

/** 管理端「重建排期」：丢掉未播的排期，从现在重新开始 */
function restart() {
  const now = Date.now();
  // 注意：这里**不能**回收序号。被丢掉的包含「正在播的那条」，它的切片已经发给过客户端，
  // 序号必须继续往前走（宁可留空洞），否则 MEDIA-SEQUENCE 会倒退。
  store.db.schedule = store.db.schedule.filter((entry) => entryEnd(entry) <= now);
  forceDiscontinuity = true;
  store.save();
  const added = ensureHorizon();
  logger.warn(`排期已重建：保留 ${store.db.schedule.length} 条历史，新增 ${added} 条`);
  return { kept: store.db.schedule.length, added };
}

/* ------------------------------------------------------------------ *
 * 定位 / 窗口
 * ------------------------------------------------------------------ */

function locate(nowMs) {
  const now = nowMs === undefined ? Date.now() : nowMs;
  const list = store.db.schedule;

  let index = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].startMs <= now) {
      index = i;
      break;
    }
  }

  if (index < 0) {
    return { current: null, next: list[0] || null, now };
  }

  const entry = list[index];
  if (now >= entryEnd(entry)) {
    return { current: null, next: list[index + 1] || null, now };
  }

  const track = library.getTrack(entry.trackId);
  const elapsed = (now - entry.startMs) / 1000;
  return {
    current: {
      entry,
      track,
      elapsed,
      remaining: Math.max(0, entry.seconds - elapsed),
    },
    next: list[index + 1] || null,
    now,
  };
}

/** 取某条排期里前 limit 个（含）切片的时间信息 */
function rowSegments(entry, limit) {
  const track = library.getTrack(entry.trackId);
  if (!track || !track.encoded || !Array.isArray(track.encoded.durations)) return null;
  const durations = track.encoded.durations;
  if (!durations.length) return null;

  const last = Math.min(limit === Number.POSITIVE_INFINITY ? durations.length - 1 : limit, durations.length - 1);
  const out = [];
  let clock = entry.startMs;
  for (let i = 0; i <= last; i += 1) {
    out.push({
      seq: entry.startSeq + i,
      trackId: entry.trackId,
      index: i,
      duration: durations[i],
      pdtMs: clock,
      first: i === 0,
    });
    clock += durations[i] * 1000;
  }
  return out;
}

/**
 * 生成 m3u8 所需的窗口：以「当前正在播的切片」为结尾往回取 size 个。
 * 返回 null 表示当前没有任何可播内容（调用方应返回 503）。
 */
function buildWindow(nowMs, size) {
  const now = nowMs === undefined ? Date.now() : nowMs;
  const windowSize = Math.max(1, Math.min(30, Number(size) || 6));
  const list = store.db.schedule;

  let index = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].startMs <= now) {
      index = i;
      break;
    }
  }
  if (index < 0) return null;

  const current = list[index];
  const track = library.getTrack(current.trackId);
  if (!track || !track.encoded || !Array.isArray(track.encoded.durations)) return null;
  const durations = track.encoded.durations;
  if (!durations.length) return null;

  // 当前切片下标
  let segmentIndex = 0;
  let offset = 0;
  while (segmentIndex < durations.length && current.startMs + (offset + durations[segmentIndex]) * 1000 <= now) {
    offset += durations[segmentIndex];
    segmentIndex += 1;
  }
  segmentIndex = Math.min(segmentIndex, durations.length - 1);

  const collected = [];
  let cursor = index;
  while (cursor >= 0 && collected.length < windowSize) {
    const limit = cursor === index ? segmentIndex : Number.POSITIVE_INFINITY;
    const segments = rowSegments(list[cursor], limit);
    if (segments) collected.unshift(...segments);
    cursor -= 1;
  }

  const raw = collected.slice(-windowSize);
  // 只保留尾部序号连续的一段：某首歌被硬删、或正在重编码时会出现断号，
  // 宁可窗口短一点，也不把断号的播放列表发给播放器（MSN 是按位置推算的）。
  let start = raw.length - 1;
  while (start > 0 && raw[start - 1].seq + 1 === raw[start].seq) start -= 1;
  const window = raw.slice(start);
  if (!window.length) return null;

  let maxDuration = 0;
  for (const segment of window) maxDuration = Math.max(maxDuration, segment.duration);

  return {
    segments: window,
    targetDuration: Math.max(1, Math.ceil(maxDuration)),
    firstSeq: window[0].seq,
  };
}

/** 最近播放（不含当前） */
function history(limit = 10) {
  const now = Date.now();
  const list = store.db.schedule;
  const out = [];
  for (let i = list.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const entry = list[i];
    // 只统计已经播完的，正在播的那条不算历史
    if (entry.startMs + entry.seconds * 1000 > now) continue;
    const track = library.getTrack(entry.trackId);
    if (!track || entry.idle) continue;
    out.push({ entry, track });
  }
  return out;
}

/** 未来若干条 */
function upcoming(limit = 5) {
  const now = Date.now();
  const out = [];
  for (const entry of store.db.schedule) {
    if (entryEnd(entry) <= now) continue;
    const track = library.getTrack(entry.trackId);
    if (!track) continue;
    out.push({ entry, track });
    if (out.length >= limit) break;
  }
  return out;
}

/** 管理端排期视图 */
function adminView(limit = 30) {
  const now = Date.now();
  const rows = [];
  const located = locate(now);
  const list = store.db.schedule;
  const currentId = located.current ? located.current.entry.id : null;

  for (const entry of list) {
    if (entryEnd(entry) <= now && entry.id !== currentId) continue;
    const track = library.getTrack(entry.trackId);
    if (!track) continue;
    rows.push({
      id: entry.id,
      trackId: entry.trackId,
      title: entry.idle ? '（占位音轨）' : library.displayTitle(track),
      artist: entry.idle ? '' : library.displayArtist(track),
      startMs: entry.startMs,
      seconds: entry.seconds,
      current: entry.id === currentId,
      artUrl: `/api/station/${store.db.settings.station.shortcode}/art/${entry.trackId}.jpg`,
    });
    if (rows.length >= limit + 1) break;
  }

  return {
    current: rows.find((row) => row.current) || null,
    upcoming: rows.filter((row) => !row.current).slice(0, limit),
  };
}

/* ------------------------------------------------------------------ *
 * 生命周期
 * ------------------------------------------------------------------ */

function init() {
  bus.on('track-ready', () => ensureHorizon());
  bus.on('library-changed', () => ensureHorizon());

  ensureHorizon();

  if (horizonTimer) clearInterval(horizonTimer);
  horizonTimer = setInterval(() => {
    try {
      ensureHorizon();
    } catch (err) {
      logger.error(`排期生成失败：${err.message}`);
    }
  }, 5000);
  if (horizonTimer.unref) horizonTimer.unref();

  logger.info(`排期已启动：共 ${store.db.schedule.length} 条，下一次 media-sequence=${store.db.nextSeq}`);
}

function stats() {
  const now = Date.now();
  return {
    entries: store.db.schedule.length,
    nextSeq: store.db.nextSeq,
    horizonSeconds: store.db.schedule.length
      ? Math.round((entryEnd(store.db.schedule[store.db.schedule.length - 1]) - now) / 1000)
      : 0,
    lastHorizonAt,
  };
}

module.exports = {
  init,
  ensureHorizon,
  restart,
  locate,
  buildWindow,
  history,
  upcoming,
  adminView,
  entries,
  entryEnd,
  stats,
  RETENTION_MS,
};
