#!/usr/bin/env node
'use strict';

/**
 * 端到端自检（不需要 Docker，也不需要预先装依赖之外的东西）。
 *
 * 它会：语法检查全部 JS → 用临时数据目录起一份服务 → 验证公开 API / 播放器页 /
 * 管理端登录与鉴权 → 生成一段测试音频并上传 → 等编码完成 → 抓两次 m3u8 确认
 * MEDIA-SEQUENCE 真的在前进 → 下载切片 → 用 ffmpeg 真实解码 2 秒。
 *
 *   node scripts/verify-local.js
 *   node scripts/verify-local.js --keep-data     # 保留临时数据目录，便于事后排查
 *
 * 退出码 0 表示全部通过。
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'verify-data');
const PUBLIC_PORT = Number(process.env.VERIFY_PUBLIC_PORT || 18080);
const ADMIN_PORT = Number(process.env.VERIFY_ADMIN_PORT || 18081);
const PASSWORD = 'verify-pass-1234';
const KEEP = process.argv.includes('--keep-data');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

const BASE = `http://127.0.0.1:${PUBLIC_PORT}`;
const ADMIN_BASE = `http://127.0.0.1:${ADMIN_PORT}`;

const results = [];
let server = null;
let serverLog = '';

function record(ok, name, detail) {
  results.push({ ok, name, detail });
  const mark = ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    record(true, name, detail);
    return true;
  } catch (err) {
    record(false, name, err && err.message ? err.message : String(err));
    return false;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function http(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 15000);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function text(url, options) {
  const res = await http(url, options);
  return { res, body: await res.text() };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasBinary(name) {
  const probe = spawnSync(name, ['-version'], { encoding: 'utf8' });
  return probe.status === 0;
}

/* ------------------------------------------------------------------ *
 * 1. 语法检查
 * ------------------------------------------------------------------ */

function syntaxCheck() {
  const files = [
    ...fs.readdirSync(path.join(ROOT, 'server')).filter((f) => f.endsWith('.js')).map((f) => path.join('server', f)),
    path.join('web', 'public', 'app.js'),
    path.join('web', 'admin', 'admin.js'),
    path.join('scripts', 'smoke.js'),
    path.join('scripts', 'verify-local.js'),
  ];

  const broken = [];
  for (const rel of files) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const run = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' });
    if (run.status !== 0) broken.push(`${rel}: ${(run.stderr || '').trim().split('\n')[0]}`);
  }
  return { count: files.length, broken };
}

/* ------------------------------------------------------------------ *
 * 2. 起服务
 * ------------------------------------------------------------------ */

function freePortHint() {
  return `端口 ${PUBLIC_PORT}/${ADMIN_PORT} 可能被占用，可用 VERIFY_PUBLIC_PORT / VERIFY_ADMIN_PORT 覆盖`;
}

async function startServer() {
  if (fs.existsSync(DATA_DIR) && !KEEP) fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  server = spawn(process.execPath, [path.join('server', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR,
      PUBLIC_PORT: String(PUBLIC_PORT),
      ADMIN_PORT: String(ADMIN_PORT),
      ADMIN_PASSWORD: PASSWORD,
      SESSION_SECRET: 'verify-secret',
      ADMIN_ALLOW: 'loopback,private',
      LOG_LEVEL: 'info',
      TZ: 'UTC',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  server.stdout.on('data', (buf) => {
    serverLog += buf.toString();
  });
  server.stderr.on('data', (buf) => {
    serverLog += buf.toString();
  });

  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    try {
      const res = await http(`${BASE}/healthz`, { timeoutMs: 2000 });
      if (res.ok) return;
    } catch {
      /* 还没起来 */
    }
    if (server.exitCode !== null) {
      throw new Error(`服务启动即退出（code=${server.exitCode}）\n${serverLog.split('\n').slice(-15).join('\n')}`);
    }
    await sleep(400);
  }
  throw new Error(`服务 40s 内没有就绪：${freePortHint()}\n${serverLog.split('\n').slice(-15).join('\n')}`);
}

function stopServer() {
  if (!server || server.exitCode !== null) return;
  try {
    server.kill('SIGTERM');
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ *
 * 3. 管理端登录 / 上传
 * ------------------------------------------------------------------ */

function cookieFrom(res) {
  const raw = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') || ''];
  const token = raw.map((item) => String(item).split(';')[0]).find((item) => item.startsWith('mr_session='));
  return token || '';
}

async function login() {
  const res = await http(`${ADMIN_BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const cookie = cookieFrom(res);
  if (!res.ok || !cookie) throw new Error(`登录失败 HTTP ${res.status}`);
  return cookie;
}

function makeMultipart(filename, buffer, mime, field = 'files') {
  const boundary = `----musicradio${Date.now().toString(16)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { boundary, body: Buffer.concat([head, buffer, tail]) };
}

async function uploadFlac(cookie, filePath) {
  const buffer = fs.readFileSync(filePath);
  const { boundary, body } = makeMultipart(path.basename(filePath), buffer, 'audio/flac');
  const res = await http(`${ADMIN_BASE}/api/admin/upload`, {
    method: 'POST',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(body.length),
      'x-requested-with': 'fetch',
      cookie,
    },
    body,
    timeoutMs: 120000,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw new Error(`上传失败 HTTP ${res.status}`);
  if (!Array.isArray(json.added) || json.added.length !== 1) {
    throw new Error(`上传未被接受：${JSON.stringify(json.failed || json).slice(0, 300)}`);
  }
  return json.added[0];
}

async function waitEncoded(cookie, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const { res, body } = await text(`${ADMIN_BASE}/api/admin/overview`, { headers: { cookie } });
    if (res.ok) {
      last = JSON.parse(body);
      if (last.library && last.library.ready >= 1) return last;
      if (last.library && last.library.error >= 1) {
        const list = await text(`${ADMIN_BASE}/api/admin/tracks?status=error`, { headers: { cookie } });
        throw new Error(`编码失败：${list.body.slice(0, 400)}`);
      }
    }
    await sleep(1000);
  }
  throw new Error(`等待编码超时（120s），最后状态：${JSON.stringify(last && last.library)}`);
}

/* ------------------------------------------------------------------ *
 * 4. m3u8 解析
 * ------------------------------------------------------------------ */

function parsePlaylist(body) {
  const lines = body.split(/\r?\n/);
  const segments = [];
  let duration = null;
  let seq = null;
  let target = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = Number(line.split(':')[1]);
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) target = Number(line.split(':')[1]);
    else if (line.startsWith('#EXTINF:')) duration = Number.parseFloat(line.slice(8));
    else if (line && !line.startsWith('#') && duration !== null) {
      segments.push({ uri: line.trim(), duration });
      duration = null;
    }
  }
  return { segments, seq, target, body };
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

async function main() {
  console.log('\n\x1b[1m音乐电台 · 端到端自检\x1b[0m');
  console.log(`项目目录 ${ROOT}`);
  console.log(`临时数据 ${DATA_DIR}`);
  console.log(`端口 ${PUBLIC_PORT}(公开) / ${ADMIN_PORT}(管理)\n`);

  await check('语法检查（node --check）', async () => {
    const { count, broken } = syntaxCheck();
    assert(broken.length === 0, broken.join(' | '));
    return `${count} 个文件全部通过`;
  });

  const hasFfmpeg = hasBinary(FFMPEG);
  const hasFfprobe = hasBinary(FFPROBE);
  console.log(`\n  · ffmpeg ${hasFfmpeg ? '可用' : '不可用'}，ffprobe ${hasFfprobe ? '可用' : '不可用'}（${FFMPEG} / ${FFPROBE}）`);

  await check('启动服务（两个端口）', async () => {
    await startServer();
    const pub = await http(`${BASE}/healthz`);
    const adm = await http(`${ADMIN_BASE}/`);
    assert(pub.ok, `公开端口 healthz ${pub.status}`);
    assert(adm.ok, `管理端口 ${adm.status}`);
    return `${BASE} + ${ADMIN_BASE}`;
  });

  await check('播放器页面可访问', async () => {
    const { res, body } = await text(`${BASE}/`);
    assert(res.ok, `HTTP ${res.status}`);
    assert(body.includes('NOW PLAYING'), '页面里没有 NOW PLAYING');
    assert(body.includes('下一首'), '页面里没有下一首面板');
    assert(!body.includes('最近播放'), '旧的历史列表还在');
    return `${body.length} 字节`;
  });

  await check('hls.js 静态资源', async () => {
    const res = await http(`${BASE}/vendor/hls.min.js`);
    const body = await res.text();
    if (res.status === 404) throw new Error('hls.js 未安装：请先 npm install');
    assert(res.ok, `HTTP ${res.status}`);
    assert(body.length > 10000, `体积异常 ${body.length}`);
    return `${Math.round(body.length / 1024)} KB`;
  });

  let m3u8Url = '';
  await check('/api/nowplaying 结构', async () => {
    const { res, body } = await text(`${BASE}/api/nowplaying`);
    assert(res.ok, `HTTP ${res.status}`);
    const payload = JSON.parse(body)[0];
    assert(payload && payload.station, '缺少 station');
    assert(payload.station.hls_url, '缺少 hls_url');
    assert(/\/hls\/[^/]+\/[^/]+\.m3u8$/.test(payload.station.hls_url), `m3u8 地址形态不对：${payload.station.hls_url}`);
    m3u8Url = payload.station.hls_url;
    return `${payload.station.name} · ${payload.station.hls_url.replace(/^https?:\/\/[^/]+/, '')}`;
  });

  await check('m3u8 在空曲库下也合法（占位音轨）', async () => {
    assert(m3u8Url, '跳过：没有拿到 m3u8 地址');
    const res = await http(m3u8Url);
    const body = await res.text();
    if (!hasFfmpeg && res.status === 503) return 'ffmpeg 不可用，返回 503 + Retry-After（预期行为）';
    assert(res.ok, `HTTP ${res.status}：${body.slice(0, 200)}`);
    assert(body.startsWith('#EXTM3U'), '缺少 #EXTM3U');
    const parsed = parsePlaylist(body);
    assert(parsed.segments.length > 0, '播放列表没有切片');
    assert(parsed.seq !== null, '缺少 EXT-X-MEDIA-SEQUENCE');
    assert(parsed.target !== null, '缺少 EXT-X-TARGETDURATION');
    return `${parsed.segments.length} 片 · TARGET ${parsed.target}s · SEQ ${parsed.seq}`;
  });

  await check('播放器切片可下载（占位音轨）', async () => {
    const res = await http(m3u8Url);
    if (!hasFfmpeg && res.status === 503) return 'ffmpeg 不可用，跳过（503 是预期行为）';
    const parsed = parsePlaylist(await res.text());
    if (!parsed.segments.length) throw new Error('播放列表为空');
    const url = new URL(parsed.segments[0].uri, m3u8Url).toString();
    const seg = await http(url);
    const buf = await seg.arrayBuffer();
    assert(seg.ok, `HTTP ${seg.status}`);
    assert(buf.byteLength > 1000, `切片过小 ${buf.byteLength}`);
    assert(/mp2t/.test(seg.headers.get('content-type') || ''), `Content-Type 异常：${seg.headers.get('content-type')}`);
    return `${(buf.byteLength / 1024).toFixed(1)} KB · ${seg.headers.get('content-type')}`;
  });

  await check('管理端拒绝未登录访问', async () => {
    const res = await http(`${ADMIN_BASE}/api/admin/overview`);
    assert(res.status === 401, `期望 401，实际 ${res.status}`);
    return '401';
  });

  await check('管理端拒绝错误口令', async () => {
    const res = await http(`${ADMIN_BASE}/api/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert(res.status === 401, `期望 401，实际 ${res.status}`);
    return '401';
  });

  await check('管理端拒绝缺少 CSRF 头的写操作', async () => {
    const res = await http(`${ADMIN_BASE}/api/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert(res.status === 403, `期望 403，实际 ${res.status}`);
    return '403';
  });

  let cookie = '';
  await check('管理端登录', async () => {
    cookie = await login();
    const { res, body } = await text(`${ADMIN_BASE}/api/admin/overview`, { headers: { cookie } });
    assert(res.ok, `HTTP ${res.status}`);
    const data = JSON.parse(body);
    assert(data.station && data.station.m3u8, 'overview 缺少 m3u8');
    assert(data.station.m3u8.includes(String(PUBLIC_PORT)), `管理端给出的 m3u8 端口不对：${data.station.m3u8}`);
    return `登录成功，m3u8 = ${data.station.m3u8.replace(/^https?:\/\/[^/]+/, '')}`;
  });

  if (!hasFfmpeg) {
    console.log('\n  \x1b[33m!\x1b[0m 没有 ffmpeg，跳过上传与真实编码验证（Docker 镜像里自带）\n');
  } else {
    let uploaded = null;
    await check('上传 FLAC 并完成编码', async () => {
      const sample = path.join(DATA_DIR, 'sample.flac');
      const gen = spawnSync(
        FFMPEG,
        ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=24', '-c:a', 'flac', sample],
        { encoding: 'utf8' },
      );
      assert(gen.status === 0, `生成测试音频失败：${(gen.stderr || '').slice(0, 200)}`);
      uploaded = await uploadFlac(cookie, sample);
      assert(uploaded && uploaded.id, '上传返回里没有歌曲 id');
      const overview = await waitEncoded(cookie);
      const track = overview.library;
      return `id=${uploaded.id} · 就绪 ${track.ready} 首 · ${track.totalDurationSec}s`;
    });

    // 关键回归：曲库为空时排期被占位音轨铺满，新上传的歌必须能抢占，而不是排在队尾等几十分钟
    await check('新歌抢占占位排期', async () => {
      const deadline = Date.now() + 60000;
      let last = null;
      while (Date.now() < deadline) {
        const { body } = await text(`${BASE}/api/debug/timeline`);
        last = JSON.parse(body);
        if (last.current && last.current.trackId === uploaded.id) {
          return `已上播：${last.current.title} ${last.current.elapsed.toFixed(1)}/${last.current.seconds}s`;
        }
        await sleep(1000);
      }
      throw new Error(`60s 内没有切到新歌（当前 trackId=${last && last.current && last.current.trackId}）`);
    });

    await check('切歌时间线推进（MEDIA-SEQUENCE 前进）', async () => {
      // 刚起播时窗口还在增长（firstSeq 会停在 0），先等窗口填满
      let first = parsePlaylist((await text(m3u8Url)).body);
      const warmDeadline = Date.now() + 45000;
      while (Date.now() < warmDeadline && first.segments.length < 6) {
        await sleep(1000);
        first = parsePlaylist((await text(m3u8Url)).body);
      }
      // 然后轮询到 firstSeq 真的变化为止（不靠固定 sleep，避免差一点点的抖动）
      const slideDeadline = Date.now() + 30000;
      let second = first;
      while (Date.now() < slideDeadline && second.seq === first.seq) {
        await sleep(1000);
        second = parsePlaylist((await text(m3u8Url)).body);
      }
      assert(first.seq !== null && second.seq !== null, '缺少 MEDIA-SEQUENCE');
      const delta = second.seq - first.seq;
      assert(delta > 0, `MEDIA-SEQUENCE 没有前进：${first.seq} → ${second.seq}`);
      return `${first.seq} → ${second.seq}（+${delta}）`;
    });

    await check('排期诊断接口', async () => {
      const { res, body } = await text(`${BASE}/api/debug/timeline`);
      assert(res.ok, `HTTP ${res.status}`);
      const data = JSON.parse(body);
      assert(data.current, '没有正在播放的排期');
      assert(data.current.seconds > 0, `排期时长异常：${data.current.seconds}`);
      assert(data.current.elapsed >= 0 && data.current.elapsed <= data.current.seconds, `读秒越界：${data.current.elapsed}/${data.current.seconds}`);
      assert(data.window && data.window.count > 0, '窗口为空');
      return `${data.current.title} ${data.current.elapsed.toFixed(1)}/${data.current.seconds}s · 窗口 ${data.window.count} 片`;
    });

    await check('ffmpeg 真实解码 m3u8（2 秒）', async () => {
      const run = spawnSync(
        FFMPEG,
        ['-hide_banner', '-nostdin', '-loglevel', 'error', '-i', m3u8Url, '-t', '2', '-f', 'null', '-'],
        { encoding: 'utf8', timeout: 45000 },
      );
      assert(run.status === 0, `ffmpeg 解码失败：${(run.stderr || '').slice(0, 300)}`);
      return '解码 2 秒成功';
    });
  }

  /* ---------- 收尾 ---------- */

  stopServer();
  await sleep(300);

  const failed = results.filter((item) => !item.ok);
  console.log('');
  if (failed.length === 0) {
    console.log('\x1b[32m全部通过\x1b[0m');
    if (!hasFfmpeg) console.log('\x1b[33m（未覆盖真实编码链路：本机没有 ffmpeg）\x1b[0m');
    console.log('');
  } else {
    console.log(`\x1b[31m${failed.length} 项失败\x1b[0m`);
    console.log('\n----- 服务日志尾部 -----');
    console.log(serverLog.split('\n').slice(-40).join('\n'));
    console.log('------------------------\n');
  }

  if (!KEEP && fs.existsSync(DATA_DIR)) {
    try {
      fs.rmSync(DATA_DIR, { recursive: true, force: true });
    } catch {
      /* 忽略清理失败 */
    }
  }

  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  stopServer();
  console.error('\n自检中断：', err && err.stack ? err.stack : err);
  if (serverLog) {
    console.error('\n----- 服务日志尾部 -----');
    console.error(serverLog.split('\n').slice(-40).join('\n'));
  }
  process.exit(1);
});
