'use strict';

/**
 * 公开播放器。
 * 播放路径与参考站点一致：<audio> + hls.js 消费 /hls/<station>/<mount>.m3u8。
 * 元数据轮询 /api/nowplaying（AzuraCast 兼容结构），本地做进度插值。
 */

(function () {
  const $ = (id) => document.getElementById(id);

  const el = {
    audio: $('audio'),
    onair: $('onair'),
    stationName: $('stationName'),
    stationDesc: $('stationDesc'),
    listeners: $('listeners'),
    bitrate: $('bitrate'),
    clock: $('clock'),
    deck: document.querySelector('.deck'),
    art: $('art'),
    viz: $('viz'),
    trackTitle: $('trackTitle'),
    trackArtist: $('trackArtist'),
    progressFill: $('progressFill'),
    elapsed: $('elapsed'),
    duration: $('duration'),
    playBtn: $('playBtn'),
    muteBtn: $('muteBtn'),
    volume: $('volume'),
    lyricsBtn: $('lyricsBtn'),
    lyricsPanel: $('lyricsPanel'),
    lyrics: $('lyrics'),
    lyricsBadge: $('lyricsBadge'),
    streamState: $('streamState'),
    nextUp: $('nextUp'),
    nextArt: $('nextArt'),
    nextArtEmpty: $('nextArtEmpty'),
    nextTitle: $('nextTitle'),
    nextArtist: $('nextArtist'),
    nextDuration: $('nextDuration'),
    nextHint: $('nextHint'),
    nextEta: $('nextEta'),
    nextCountdown: $('nextCountdown'),
    streamUrl: $('streamUrl'),
    copyBtn: $('copyBtn'),
    cliMpv: $('cliMpv'),
    cliFfplay: $('cliFfplay'),
    livePill: $('livePill'),
    statusText: $('statusText'),
    segmentInfo: $('segmentInfo'),
    toast: $('toast'),
  };

  const state = {
    station: null,
    songId: null,
    duration: 0,
    elapsed: 0,
    elapsedAt: 0,
    lastPollAt: 0,
    playing: false,
    ready: false,
    streamUrl: '',
    hls: null,
    retries: 0,
    lyrics: [],
    lyricMode: 'none',
    activeLyric: -1,
    hasNext: false,
    toastTimer: 0,
    ctx: null,
    analyser: null,
    freq: null,
    levels: new Float32Array(64),
    raf: 0,
    online: true,
  };

  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ------------------------------------------------------------ 工具 */

  function fmtTime(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function clockLabel(unixSeconds) {
    const date = new Date((Number(unixSeconds) || 0) * 1000);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  function toast(message) {
    el.toast.textContent = message;
    el.toast.classList.add('is-visible');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.toast.classList.remove('is-visible'), 2000);
  }

  function setStatus(message, isError) {
    if (el.streamState.textContent !== message) el.streamState.textContent = message;
    el.streamState.classList.toggle('is-error', Boolean(isError));
    if (el.statusText.textContent !== message) el.statusText.textContent = message;
  }

  /* ------------------------------------------------------------ 音频图 */

  function ensureAudioGraph() {
    if (state.ctx) {
      if (state.ctx.state === 'suspended') state.ctx.resume().catch(() => {});
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      const ctx = new Ctx();
      const source = ctx.createMediaElementSource(el.audio);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.82;
      source.connect(analyser);
      analyser.connect(ctx.destination);
      state.ctx = ctx;
      state.analyser = analyser;
      state.freq = new Uint8Array(analyser.frequencyBinCount);
      // 音频一旦接入 WebAudio，上下文被挂起就会没声音，这里主动恢复一次
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    } catch (err) {
      // 拿不到频谱不影响播放
      state.analyser = null;
    }
  }

  /* ------------------------------------------------------------ 频谱 */

  function initVisualizer() {
    const canvas = el.viz;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);

    function resize() {
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width * dpr));
      const height = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      return { width, height };
    }

    function frame(timestamp) {
      state.raf = requestAnimationFrame(frame);
      if (document.hidden) return;

      const { width, height } = resize();
      ctx.clearRect(0, 0, width, height);

      const bars = Math.max(20, Math.min(64, Math.round(width / (dpr * 8))));
      if (state.levels.length !== bars) state.levels = new Float32Array(bars);

      const active = state.analyser && !el.audio.paused;
      if (active) {
        state.analyser.getByteFrequencyData(state.freq);
        const bins = state.freq.length;
        const usable = Math.floor(bins * 0.62);
        for (let i = 0; i < bars; i += 1) {
          const from = Math.floor(Math.pow(i / bars, 1.6) * usable);
          const to = Math.max(from + 1, Math.floor(Math.pow((i + 1) / bars, 1.6) * usable));
          let sum = 0;
          for (let k = from; k < to; k += 1) sum += state.freq[k];
          const value = sum / (to - from) / 255;
          state.levels[i] = Math.max(value, state.levels[i] * 0.84);
        }
      } else {
        for (let i = 0; i < bars; i += 1) {
          const wave = reduceMotion ? 0.1 : 0.085 + 0.055 * Math.sin(timestamp / 760 + i * 0.34);
          state.levels[i] = Math.max(wave, state.levels[i] * 0.9);
        }
      }

      const gap = Math.max(1, Math.round(width / bars * 0.34));
      const barWidth = Math.max(1, (width - gap * (bars - 1)) / bars);
      const gradient = ctx.createLinearGradient(0, 0, width, 0);
      gradient.addColorStop(0, 'rgba(255, 180, 87, 0.85)');
      gradient.addColorStop(0.55, 'rgba(255, 214, 160, 0.8)');
      gradient.addColorStop(1, 'rgba(78, 225, 207, 0.8)');
      ctx.fillStyle = gradient;

      for (let i = 0; i < bars; i += 1) {
        const level = Math.max(0.02, Math.min(1, state.levels[i]));
        const barHeight = Math.max(1.5 * dpr, level * height * 0.92);
        const x = i * (barWidth + gap);
        const y = height - barHeight;
        if (typeof ctx.roundRect === 'function') {
          ctx.beginPath();
          ctx.roundRect(x, y, barWidth, barHeight, Math.min(barWidth / 2, 2.5 * dpr));
          ctx.fill();
        } else {
          ctx.fillRect(x, y, barWidth, barHeight);
        }
      }
    }

    state.raf = requestAnimationFrame(frame);
  }

  /* ------------------------------------------------------------ 封面配色 */

  function sampleAccent(image) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 24;
      canvas.height = 24;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(image, 0, 0, 24, 24);
      const { data } = ctx.getImageData(0, 0, 24, 24);

      let best = null;
      let bestScore = -1;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const saturation = max === 0 ? 0 : (max - min) / max;
        const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        if (luminance < 0.08) continue;
        const score = saturation * 1.5 + Math.min(luminance, 0.65) * 0.7;
        if (score > bestScore) {
          bestScore = score;
          best = [r, g, b];
        }
      }
      if (!best) return;

      const peak = Math.max(best[0], best[1], best[2]);
      const lift = peak < 96 ? 96 - peak : 0;
      const rgb = best.map((value) => Math.min(255, Math.round(value * 1.08 + 16 + lift)));
      document.documentElement.style.setProperty('--accent', `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`);
      document.documentElement.style.setProperty('--accent-glow', `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.3)`);
    } catch (err) {
      /* 跨域或 canvas 被禁用时保持默认配色 */
    }
  }

  function setArtwork(url) {
    if (!url) return;
    const probe = new Image();
    probe.decoding = 'async';
    probe.onload = () => {
      el.art.classList.remove('is-loaded');
      el.art.src = url;
      requestAnimationFrame(() => el.art.classList.add('is-loaded'));
      sampleAccent(probe);
    };
    probe.onerror = () => {
      el.art.src = url;
      el.art.classList.add('is-loaded');
    };
    probe.src = url;
  }

  /* ------------------------------------------------------------ 播放 */

  function destroyStream() {
    if (state.hls) {
      try {
        state.hls.destroy();
      } catch (err) {
        /* ignore */
      }
      state.hls = null;
    }
    state.ready = false;
  }

  function scheduleRetry(message) {
    if (state.retries >= 6) {
      setStatus('直播流连接失败，请稍后刷新页面或更换播放器', true);
      return;
    }
    state.retries += 1;
    setStatus(message, true);
    const delay = Math.min(8000, 900 * state.retries);
    setTimeout(() => attachStream(), delay);
  }

  function attachStream() {
    const url = state.streamUrl;
    if (!url) return;

    destroyStream();
    const Hls = window.Hls;

    if (Hls && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 8,
        maxBufferLength: 30,
        backBufferLength: 30,
        manifestLoadingMaxRetry: 6,
        manifestLoadingRetryDelay: 800,
        levelLoadingMaxRetry: 6,
        fragLoadingMaxRetry: 6,
      });
      state.hls = hls;

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        state.ready = true;
        state.retries = 0;
        setStatus('直播流已就绪，点击播放键开始收听');
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data || !data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          setStatus('解码出错，正在恢复…', true);
          try {
            hls.recoverMediaError();
          } catch (err) {
            scheduleRetry('播放中断，正在重连…');
          }
          return;
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          scheduleRetry('网络中断，正在重连…');
          return;
        }
        scheduleRetry('播放出错，正在重连…');
      });

      hls.loadSource(url);
      hls.attachMedia(el.audio);
      setStatus('正在连接直播流…');
      return;
    }

    if (el.audio.canPlayType('application/vnd.apple.mpegurl')) {
      el.audio.src = url;
      state.ready = true;
      setStatus('直播流已就绪，点击播放键开始收听');
      return;
    }

    setStatus('当前浏览器不支持 HLS，请把下方地址粘贴到 VLC 收听', true);
  }

  async function togglePlay() {
    ensureAudioGraph();

    if (!state.streamUrl) {
      toast('直播流还未就绪');
      return;
    }
    if (!state.hls && !el.audio.src) {
      attachStream();
    }

    if (el.audio.paused) {
      try {
        await el.audio.play();
      } catch (err) {
        setStatus('浏览器拦截了播放，请再点一次播放键', true);
      }
    } else {
      el.audio.pause();
    }
  }

  /* ------------------------------------------------------------ 歌词 */

  function parseLrc(text) {
    const lines = [];
    if (!text) return lines;
    for (const raw of String(text).split(/\r?\n/)) {
      const tags = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
      if (!tags.length) continue;
      const content = raw.replace(/\[[^\]]*\]/g, '').trim();
      if (!content) continue;
      for (const tag of tags) {
        const minutes = Number(tag[1]);
        const seconds = Number(tag[2]);
        const fraction = tag[3] ? Number(`0.${tag[3]}`) : 0;
        lines.push({ time: minutes * 60 + seconds + fraction, text: content });
      }
    }
    lines.sort((a, b) => a.time - b.time);
    return lines;
  }

  function renderLyrics(text) {
    const container = el.lyrics;
    container.textContent = '';
    state.activeLyric = -1;
    state.lyrics = parseLrc(text);

    if (state.lyrics.length) {
      state.lyricMode = 'lrc';
      const fragment = document.createDocumentFragment();
      for (const line of state.lyrics) {
        const node = document.createElement('p');
        node.className = 'lyric-line';
        node.textContent = line.text;
        fragment.appendChild(node);
      }
      container.appendChild(fragment);
      el.lyricsBadge.textContent = `${state.lyrics.length} 行`;
      return;
    }

    const plain = String(text || '').trim();
    state.lyricMode = plain ? 'plain' : 'none';
    const node = document.createElement('p');
    node.className = plain ? 'lyric-line' : 'empty';
    node.textContent = plain || '这首歌还没有歌词。';
    container.appendChild(node);
    el.lyricsBadge.textContent = '';
  }

  function updateLyrics(elapsed) {
    if (state.lyricMode !== 'lrc') return;
    let index = -1;
    for (let i = 0; i < state.lyrics.length; i += 1) {
      if (state.lyrics[i].time <= elapsed) index = i;
      else break;
    }
    if (index === state.activeLyric) return;
    state.activeLyric = index;

    const nodes = el.lyrics.children;
    for (let i = 0; i < nodes.length; i += 1) {
      nodes[i].classList.toggle('is-active', i === index);
    }

    if (index >= 0 && !el.lyricsPanel.hidden) {
      const node = nodes[index];
      if (!node) return;
      const containerRect = el.lyrics.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      const delta = nodeRect.top - containerRect.top;
      const target = el.lyrics.scrollTop + delta - el.lyrics.clientHeight / 2 + nodeRect.height / 2;
      el.lyrics.scrollTo({ top: Math.max(0, target), behavior: reduceMotion ? 'auto' : 'smooth' });
    }
  }

  /* ------------------------------------------------------------ 渲染 */

  function updateProgress(elapsed, duration) {
    const percent = duration > 0 ? Math.max(0, Math.min(100, (elapsed / duration) * 100)) : 0;
    el.progressFill.style.width = `${percent.toFixed(2)}%`;
    el.elapsed.textContent = fmtTime(elapsed);
    el.duration.textContent = fmtTime(duration);
  }

  /** 下一首预览：封面 + 标题 + 歌手 + 时长 + 预计开播时间 */
  function renderNext(next) {
    const song = next && next.song ? next.song : null;
    state.hasNext = Boolean(song);

    if (!song) {
      el.nextArt.removeAttribute('src');
      el.nextArt.classList.add('is-empty');
      el.nextArtEmpty.textContent = '♪';
      el.nextTitle.textContent = '暂无下一首';
      el.nextArtist.textContent = '上传歌曲后自动排队';
      el.nextDuration.textContent = '—';
      el.nextHint.textContent = '等待排期';
      el.nextEta.textContent = '—';
      el.nextCountdown.style.width = '0%';
      return;
    }

    const art = song.art || '';
    if (art) {
      if (el.nextArt.getAttribute('src') !== art) el.nextArt.src = art;
      el.nextArt.classList.remove('is-empty');
      el.nextArtEmpty.textContent = '';
    } else {
      el.nextArt.removeAttribute('src');
      el.nextArt.classList.add('is-empty');
      el.nextArtEmpty.textContent = '♪';
    }

    el.nextTitle.textContent = song.title || '未知曲目';
    el.nextArtist.textContent = song.artist || '未知艺术家';
    el.nextDuration.textContent = fmtTime(next.duration);
    el.nextHint.textContent = next.played_at ? `预计 ${clockLabel(next.played_at)} 开播` : '排队中';
  }

  /** 下一首倒计时：剩余时长 + 当前曲目剩余比例条 */
  function updateNextCountdown(elapsed, duration) {
    if (!state.hasNext || !(duration > 0)) {
      el.nextEta.textContent = '—';
      el.nextCountdown.style.width = '0%';
      return;
    }
    const remaining = Math.max(0, duration - elapsed);
    el.nextEta.textContent = `${fmtTime(remaining)} 后开播`;
    el.nextCountdown.style.width = `${Math.max(0, Math.min(100, (remaining / duration) * 100)).toFixed(2)}%`;
  }

  function applyStreamUrl(url) {
    if (!url || url === state.streamUrl) return;
    state.streamUrl = url;
    el.streamUrl.textContent = url;
    el.cliMpv.textContent = `mpv "${url}"`;
    el.cliFfplay.textContent = `ffplay -i "${url}"`;
    attachStream();
  }

  function render(payload) {
    const station = payload.station || {};
    const playing = payload.now_playing;
    const next = payload.playing_next;

    if (station.name) el.stationName.textContent = station.name;
    if (station.description !== undefined) el.stationDesc.textContent = station.description || '24/7 live music';

    const listeners = payload.listeners ? payload.listeners.current : 0;
    el.listeners.textContent = String(listeners);

    const mount = station.mounts && station.mounts[0];
    if (mount) el.bitrate.textContent = `${mount.bitrate}k`;

    if (payload.stream) {
      const parts = [];
      if (payload.stream.segmentSeconds) parts.push(`切片 ${payload.stream.segmentSeconds}s`);
      if (payload.stream.windowSegments) parts.push(`窗口 ${payload.stream.windowSegments}`);
      el.segmentInfo.textContent = parts.join(' · ');
    }

    applyStreamUrl(payload.stream && payload.stream.m3u8 ? payload.stream.m3u8 : station.hls_url);

    el.onair.classList.toggle('is-off', !payload.is_online);
    el.livePill.classList.toggle('is-off', !payload.is_online);

    if (!playing || !playing.song) {
      el.trackTitle.textContent = '等待开播';
      el.trackArtist.textContent = '管理后台上传歌曲后，这里会自动开播';
      el.nextUp.textContent = '下一首 · —';
      updateProgress(0, 0);
      state.duration = 0;
      state.elapsed = 0;
      renderNext(null);
      setStatus('电台暂时没有节目，请稍后再来');
      if (state.songId !== null) {
        state.songId = null;
        renderLyrics('');
      }
      return;
    }

    const song = playing.song;
    el.trackTitle.textContent = song.title || '未知曲目';
    el.trackArtist.textContent = song.artist || '未知艺术家';

    state.duration = Number(playing.duration) || 0;
    state.elapsed = Number(playing.elapsed) || 0;
    state.elapsedAt = Date.now();

    if (song.id !== state.songId) {
      state.songId = song.id;
      setArtwork(song.art);
      renderLyrics(song.lyrics || '');
    }

    if (next && next.song) {
      const label = next.song.artist ? `${next.song.artist} - ${next.song.title}` : next.song.title;
      el.nextUp.textContent = `下一首 · ${label}`;
    } else {
      el.nextUp.textContent = '下一首 · —';
    }

    renderNext(next);

    if (state.playing) setStatus('正在直播中');
    else if (state.ready) setStatus('已连接到直播，点击播放键开始收听');
  }

  /* ------------------------------------------------------------ 轮询 */

  async function poll() {
    try {
      const res = await fetch('/api/nowplaying', {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const payload = Array.isArray(data) ? data[0] : data;
      if (!payload) throw new Error('empty payload');
      state.online = true;
      state.lastPollAt = Date.now();
      render(payload);
    } catch (err) {
      if (state.online) {
        state.online = false;
        setStatus('与服务端连接中断，正在重试…', true);
        el.livePill.classList.add('is-off');
      }
    }
  }

  /* ------------------------------------------------------------ 交互 */

  /** 上一次成功拿到元数据到现在过了多久（毫秒） */
  function dataAge() {
    return state.lastPollAt ? Date.now() - state.lastPollAt : Number.POSITIVE_INFINITY;
  }

  function tick() {
    updateClock();
    if (!state.duration) return;

    // 元数据停滞（超过 15s 没更新）就停止外推：宁可让进度条停住，
    // 也绝不能因为时间差累加而显示一个超过歌曲时长的读秒。
    const stale = dataAge() > 15000;

    let elapsed = state.elapsed;
    if (state.playing && !stale) {
      const since = Math.min(10, Math.max(0, (Date.now() - state.elapsedAt) / 1000));
      const rawLatency = state.hls && typeof state.hls.latency === 'number' ? state.hls.latency : 0;
      const latency = Math.min(30, Math.max(0, rawLatency));
      elapsed = state.elapsed + since - latency;
    }

    // 兜底夹取：无论数据多离谱，都夹在 [0, 时长] 之间
    elapsed = Math.max(0, Math.min(state.duration, elapsed));

    updateProgress(elapsed, state.duration);
    updateLyrics(elapsed);
    updateNextCountdown(elapsed, state.duration);
  }

  /** 看门狗：元数据断了就主动重连，而不是干等 setInterval */
  function watchdog() {
    if (!state.streamUrl) return;
    if (dataAge() > 15000) {
      setStatus('与服务器失去联系，正在重连…', true);
      poll();
    }
  }

  function updateClock() {
    const now = new Date();
    el.clock.textContent = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  async function copyStreamUrl() {
    const text = state.streamUrl;
    if (!text) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const helper = document.createElement('textarea');
        helper.value = text;
        helper.setAttribute('readonly', '');
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        document.execCommand('copy');
        helper.remove();
      }
      el.copyBtn.classList.add('is-done');
      el.copyBtn.textContent = '已复制';
      toast('直播地址已复制到剪贴板');
      setTimeout(() => {
        el.copyBtn.classList.remove('is-done');
        el.copyBtn.textContent = '复制';
      }, 1800);
    } catch (err) {
      toast('复制失败，请手动选择地址');
    }
  }

  function bindEvents() {
    el.playBtn.addEventListener('click', togglePlay);

    el.audio.addEventListener('play', () => {
      state.playing = true;
      el.deck.classList.add('is-playing');
      el.playBtn.setAttribute('aria-label', '暂停');
      setStatus('正在直播中');
    });

    el.audio.addEventListener('pause', () => {
      state.playing = false;
      el.deck.classList.remove('is-playing');
      el.playBtn.setAttribute('aria-label', '开始收听');
      setStatus('已暂停，点击继续收听直播');
    });

    el.audio.addEventListener('volumechange', () => {
      const muted = el.audio.muted || el.audio.volume === 0;
      el.muteBtn.classList.toggle('is-muted', muted);
      el.volume.value = String(Math.round((el.audio.muted ? 0 : el.audio.volume) * 100));
    });

    el.volume.addEventListener('input', () => {
      const value = Number(el.volume.value) / 100;
      el.audio.volume = value;
      el.audio.muted = value === 0;
    });

    el.muteBtn.addEventListener('click', () => {
      el.audio.muted = !el.audio.muted;
      if (!el.audio.muted && el.audio.volume === 0) el.audio.volume = 0.6;
    });

    el.lyricsBtn.addEventListener('click', () => {
      const willShow = el.lyricsPanel.hidden;
      el.lyricsPanel.hidden = !willShow;
      el.lyricsBtn.setAttribute('aria-pressed', String(willShow));
      if (willShow) {
        state.activeLyric = -1;
        updateLyrics(state.elapsed);
      }
    });

    el.copyBtn.addEventListener('click', copyStreamUrl);

    el.nextArt.addEventListener('error', () => {
      el.nextArt.classList.add('is-empty');
      el.nextArtEmpty.textContent = '♪';
    });

    document.addEventListener('keydown', (event) => {
      const tag = (event.target && event.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.code === 'Space') {
        event.preventDefault();
        togglePlay();
      } else if (event.key === 'm' || event.key === 'M') {
        el.audio.muted = !el.audio.muted;
      } else if (event.key === 'l' || event.key === 'L') {
        el.lyricsBtn.click();
      } else if (event.key === 'c' || event.key === 'C') {
        copyStreamUrl();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) poll();
    });
  }

  function boot() {
    el.audio.volume = 0.8;
    bindEvents();
    initVisualizer();
    updateClock();
    poll();
    setInterval(poll, 5000);
    setInterval(tick, 250);
    setInterval(watchdog, 5000);
    setInterval(updateClock, 15000);
    if (state.raf === 0) initVisualizer();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
