#!/usr/bin/env node
'use strict';

/**
 * 验收脚本：确认「播放器路径」和「m3u8 直播切片」都真的活着。
 *
 *   node scripts/smoke.js                        # 默认 http://127.0.0.1:8080
 *   node scripts/smoke.js http://192.168.1.10:8080
 *
 * 关键一步：隔 6 秒抓两次 m3u8，MEDIA-SEQUENCE 必须前进——这才是真直播，
 * 而不是一份静态播放列表。
 */

const base = (process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const results = [];

function pass(name, detail) {
  results.push({ ok: true, name, detail });
  console.log(`  \x1b[32m✓\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
}

function fail(name, detail) {
  results.push({ ok: false, name, detail });
  console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
}

async function get(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 12000);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    return { res, text };
  } finally {
    clearTimeout(timer);
  }
}

function parsePlaylist(text) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let duration = null;
  let seq = null;
  let target = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = Number(line.split(':')[1]);
    if (line.startsWith('#EXT-X-TARGETDURATION:')) target = Number(line.split(':')[1]);
    if (line.startsWith('#EXTINF:')) duration = Number.parseFloat(line.slice(8));
    else if (line && !line.startsWith('#') && duration !== null) {
      segments.push({ uri: line.trim(), duration });
      duration = null;
    }
  }
  return { segments, seq, target, lines };
}

async function main() {
  console.log(`\n音乐电台验收 · ${base}\n`);

  // 1. 健康检查
  try {
    const { res, text } = await get(`${base}/healthz`);
    if (res.ok && text.trim() === 'ok') pass('healthz', 'ok');
    else fail('healthz', `status=${res.status} body=${text.slice(0, 40)}`);
  } catch (err) {
    fail('healthz', err.message);
  }

  // 2. 元数据 API
  let payload = null;
  let m3u8 = '';
  try {
    const { res, text } = await get(`${base}/api/nowplaying`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = JSON.parse(text);
    payload = Array.isArray(data) ? data[0] : data;
    m3u8 = (payload.stream && payload.stream.m3u8) || (payload.station && payload.station.hls_url) || '';
    const np = payload.now_playing;
    pass(
      'nowplaying',
      `${payload.station.name} · 听众 ${payload.listeners.current} · 正在播 ${np ? `${np.song.artist} - ${np.song.title}` : '（空）'}`,
    );
    if (/\/hls\/[^/]+\/[^/]+\.m3u8$/.test(m3u8)) pass('m3u8 地址形态', m3u8);
    else fail('m3u8 地址形态', m3u8 || '空');
  } catch (err) {
    fail('nowplaying', err.message);
  }

  // 3. 播放列表
  let first = null;
  try {
    if (!m3u8) throw new Error('没有拿到 m3u8 地址');
    const { res, text } = await get(m3u8);
    if (!res.ok) throw new Error(`HTTP ${res.status}（曲库可能还在编码）`);
    first = parsePlaylist(text);
    if (!text.startsWith('#EXTM3U')) throw new Error('缺少 #EXTM3U');
    if (!first.segments.length) throw new Error('播放列表里没有切片');
    pass(
      'm3u8',
      `${first.segments.length} 个切片 · TARGETDURATION=${first.target} · MEDIA-SEQUENCE=${first.seq}`,
    );
  } catch (err) {
    fail('m3u8', err.message);
  }

  // 4. 第一个切片
  try {
    if (!first || !first.segments.length) throw new Error('跳过（没有播放列表）');
    const url = new URL(first.segments[0].uri, m3u8).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    const buffer = await res.arrayBuffer();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (buffer.byteLength < 188) throw new Error(`切片过小：${buffer.byteLength} 字节`);
    pass('切片可下载', `${url.split('/').slice(-2).join('/')} · ${(buffer.byteLength / 1024).toFixed(1)} KB · ${res.headers.get('content-type')}`);
  } catch (err) {
    fail('切片可下载', err.message);
  }

  // 5. 直播推进
  try {
    if (!first || first.seq === null) throw new Error('跳过（没有播放列表）');
    await new Promise((resolve) => setTimeout(resolve, 6000));
    const { res, text } = await get(m3u8);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const second = parsePlaylist(text);
    const delta = second.seq - first.seq;
    if (delta > 0) pass('直播在推进', `6 秒内 MEDIA-SEQUENCE ${first.seq} → ${second.seq}（+${delta}）`);
    else fail('直播在推进', `MEDIA-SEQUENCE 没有前进（${first.seq} → ${second.seq}）`);
  } catch (err) {
    fail('直播在推进', err.message);
  }

  // 6. 曲库状态
  try {
    const { res, text } = await get(`${base}/api/status`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const status = JSON.parse(text);
    pass('曲库', `就绪 ${status.tracks.ready} · 队列 ${status.tracks.pending} · 失败 ${status.tracks.error}`);
    if (status.tracks.ready === 0) {
      console.log('  \x1b[33m!\x1b[0m 曲库还没有就绪的歌曲，此刻播放的是占位静音音轨');
    }
  } catch (err) {
    fail('曲库', err.message);
  }

  const failed = results.filter((item) => !item.ok);
  console.log('');
  if (failed.length === 0) {
    console.log('\x1b[32m全部通过\x1b[0m：直播流可以交给任何 HLS 播放器。\n');
    process.exit(0);
  }
  console.log(`\x1b[31m${failed.length} 项未通过\x1b[0m，请检查上面的错误信息。\n`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
