'use strict';

/**
 * ffmpeg / ffprobe 封装。
 *
 * 核心策略：歌曲入库时**一次性**切片成 4s 的 MPEG-TS（AAC），
 * 直播时不再实时转码，而是由排期时间线拼出一份「虚拟直播」播放列表。
 * 这样 CPU 几乎为零、秒开、切片可长缓存，也不会有实时编码的抖动。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const logger = require('./logger');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

let available = null;

/* ------------------------------------------------------------------ *
 * 进程执行
 * ------------------------------------------------------------------ */

function run(bin, args, options = {}) {
  const { timeoutMs = 0, onLine = null } = options;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, timeoutMs);
      if (timer.unref) timer.unref();
    }

    child.stdout.on('data', (buf) => {
      const text = buf.toString();
      stdout += text;
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
      if (onLine) {
        for (const line of text.split('\n')) {
          if (line) onLine(line.trim());
        }
      }
    });

    child.stderr.on('data', (buf) => {
      stderr += buf.toString();
      if (stderr.length > 400_000) stderr = stderr.slice(-200_000);
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (err.code === 'ENOENT') {
        err.message = `找不到可执行文件 ${bin}，请确认已安装 ffmpeg 或在 PATH 中`;
      }
      reject(err);
    });

    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const tail = stderr.trim().split('\n').slice(-4).join(' | ');
      const err = new Error(
        `${path.basename(bin)} 退出异常 (code=${code}${signal ? `, signal=${signal}` : ''})：${tail || '无错误输出'}`,
      );
      err.code = code;
      err.stderr = stderr;
      reject(err);
    });
  });
}

/* ------------------------------------------------------------------ *
 * 探测
 * ------------------------------------------------------------------ */

async function check() {
  try {
    await run(FFMPEG, ['-version'], { timeoutMs: 20000 });
    await run(FFPROBE, ['-version'], { timeoutMs: 20000 });
    available = true;
  } catch (err) {
    available = false;
    logger.error(`ffmpeg/ffprobe 不可用：${err.message}`);
  }
  return available;
}

function isAvailable() {
  return available === true;
}

function normalizeTags(raw) {
  const tags = {};
  for (const [key, value] of Object.entries(raw || {})) {
    tags[String(key).toLowerCase()] = String(value === null || value === undefined ? '' : value);
  }
  return {
    title: tags.title || '',
    artist: tags.artist || tags.album_artist || '',
    album: tags.album || '',
    genre: tags.genre || '',
    lyrics: tags.lyrics || tags.unsyncedlyrics || tags['unsynced lyrics'] || '',
  };
}

async function probe(file) {
  const { stdout } = await run(
    FFPROBE,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    { timeoutMs: 180000 },
  );

  let json;
  try {
    json = JSON.parse(stdout);
  } catch {
    throw new Error('ffprobe 输出无法解析，文件可能已损坏');
  }

  const streams = Array.isArray(json.streams) ? json.streams : [];
  const audio = streams.find((s) => s.codec_type === 'audio');
  if (!audio) throw new Error('文件中没有可用的音频流');

  const duration =
    Number.parseFloat(json.format && json.format.duration) || Number.parseFloat(audio.duration) || 0;
  if (!(duration > 0)) throw new Error('无法读取音频时长，文件可能不完整');

  return {
    duration,
    codec: String(audio.codec_name || '').toLowerCase(),
    sampleRate: Number(audio.sample_rate) || 0,
    channels: Number(audio.channels) || 0,
    bitrateKbps: Math.round(
      (Number(json.format && json.format.bit_rate) || Number(audio.bit_rate) || 0) / 1000,
    ),
    hasArt: streams.some((s) => s.codec_type === 'video'),
    tags: normalizeTags({ ...(json.format && json.format.tags), ...audio.tags }),
  };
}

/** 提取内嵌封面（mp3 的 APIC / flac 的 picture / m4a 的 covr） */
async function extractArt(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await run(
    FFMPEG,
    [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', src,
      '-map', '0:v:0',
      '-frames:v', '1',
      '-vf', 'scale=720:-2:force_original_aspect_ratio=decrease',
      '-q:v', '4',
      dest,
    ],
    { timeoutMs: 120000 },
  );
  const stat = fs.statSync(dest);
  if (!stat.size) throw new Error('封面提取结果为空');
  return true;
}

/* ------------------------------------------------------------------ *
 * 切片编码
 * ------------------------------------------------------------------ */

function hlsArgs({ input, outDir, segmentSeconds, bitrateKbps, sampleRate, channels }) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...input,
    '-vn', '-sn', '-dn',
    '-map_metadata', '-1',
    '-c:a', 'aac',
    '-b:a', `${bitrateKbps}k`,
    '-ar', String(sampleRate),
    '-ac', String(channels),
    '-f', 'hls',
    '-hls_time', String(segmentSeconds),
    '-hls_playlist_type', 'vod',
    '-hls_list_size', '0',
    '-hls_segment_type', 'mpegts',
    '-hls_flags', 'independent_segments',
    '-hls_segment_filename', path.join(outDir, 'seg%05d.ts'),
    '-progress', 'pipe:1',
    '-nostats',
    path.join(outDir, 'track.m3u8'),
  ];
}

function parsePlaylist(text) {
  const durations = [];
  let pending = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const value = Number.parseFloat(line.slice('#EXTINF:'.length));
      pending = Number.isFinite(value) && value > 0 ? value : null;
    } else if (!line.startsWith('#') && pending !== null) {
      if (/\.ts$/i.test(line)) durations.push(Number(pending.toFixed(3)));
      pending = null;
    }
  }
  return durations;
}

function progressParser(durationSec, onProgress) {
  return (line) => {
    if (!onProgress || !(durationSec > 0)) return;
    const match = /^out_time_us=(\d+)$/.exec(line) || /^out_time_ms=(\d+)$/.exec(line);
    if (!match) return;
    const seconds = Number(match[1]) / 1e6;
    if (!Number.isFinite(seconds)) return;
    onProgress(Math.max(0, Math.min(0.99, seconds / durationSec)));
  };
}

async function encodeTrack({
  src,
  outDir,
  segmentSeconds,
  bitrateKbps,
  sampleRate,
  channels,
  durationSec,
  onProgress,
}) {
  fs.mkdirSync(outDir, { recursive: true });

  await run(
    FFMPEG,
    hlsArgs({ input: ['-i', src], outDir, segmentSeconds, bitrateKbps, sampleRate, channels }),
    { timeoutMs: 45 * 60 * 1000, onLine: progressParser(durationSec, onProgress) },
  );

  const playlistPath = path.join(outDir, 'track.m3u8');
  if (!fs.existsSync(playlistPath)) throw new Error('编码未产出播放列表');
  const durations = parsePlaylist(fs.readFileSync(playlistPath, 'utf8'));
  if (!durations.length) throw new Error('编码未产出任何切片');

  return {
    durations,
    seconds: Number(durations.reduce((a, b) => a + b, 0).toFixed(3)),
    segmentSeconds,
    bitrateKbps,
    sampleRate,
    channels,
  };
}

/** 曲库为空时的占位音轨（30s 静音），保证 m3u8 永远可用，又不会让第一首歌等太久 */
async function encodeIdle({ outDir, segmentSeconds = 4, bitrateKbps = 128 }) {
  fs.mkdirSync(outDir, { recursive: true });
  await run(
    FFMPEG,
    hlsArgs({
      input: ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '30'],
      outDir,
      segmentSeconds,
      bitrateKbps,
      sampleRate: 44100,
      channels: 2,
    }),
    { timeoutMs: 5 * 60 * 1000 },
  );

  const playlistPath = path.join(outDir, 'track.m3u8');
  const durations = parsePlaylist(fs.readFileSync(playlistPath, 'utf8'));
  if (!durations.length) throw new Error('占位音轨编码失败');
  return { durations, seconds: Number(durations.reduce((a, b) => a + b, 0).toFixed(3)), segmentSeconds, bitrateKbps };
}

module.exports = {
  check,
  isAvailable,
  probe,
  extractArt,
  encodeTrack,
  encodeIdle,
  parsePlaylist,
  run,
  FFMPEG,
  FFPROBE,
};
