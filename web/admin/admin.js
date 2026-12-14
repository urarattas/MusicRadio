'use strict';
/* =============================================================================
 * MusicRadio · 管理控制台（静态页面：无构建 / 无框架 / 无 CDN）
 *
 * 分区：0 工具 · 1 API · 2 状态 · 3 通用 UI · 4 登录 · 5 外壳
 *       6 总览 · 7 上传 · 8 曲库 · 9 排期 · 10 设置 · 11 日志 · 12 启动
 * 约定：后端字符串一律经由 textContent 落地；写请求带 X-Requested-With: fetch；
 *       任何 401 立即切回登录界面；时间格式统一 m:ss / h:mm:ss / HH:mm:ss。
 * ========================================================================== */
(function () {

  /* ------------------------------------------------------------------ 常量 */
  const API_BASE = '/api/admin'; const CSRF_HEADER = 'X-Requested-With'; const CSRF_VALUE = 'fetch'; const PAGE_SIZE = 50; const SCHEDULE_LIMIT = 30;
  const LOG_LIMIT = 200; const OVERVIEW_INTERVAL = 10000; const LOGS_INTERVAL = 5000; const SEARCH_DEBOUNCE = 400;
  const VIEWS = ['dashboard', 'upload', 'library', 'schedule', 'settings', 'logs'];
  const AUDIO_EXTENSIONS = ['flac', 'mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'aiff', 'wma'];
  const STATUS_LABEL = { ready: '就绪', pending: '待编码', encoding: '编码中', error: '编码失败', disabled: '已停用' };
  const LEVEL_CLASS = { debug: 'debug', info: 'info', warn: 'warn', warning: 'warn', error: 'error', fatal: 'error' };
  const UPLOAD_STATUS = {
    queued: ['排队中', 'badge--pending'], uploading: ['上传中', 'badge--encoding'], done: ['完成', 'badge--ready'],
    failed: ['失败', 'badge--error']
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    dashboard: ['M4 4h7v7H4z', 'M13 4h7v4h-7z', 'M13 11h7v9h-7z', 'M4 13h7v7H4z'],
    upload: ['M12 16V5', 'M7 10l5-5 5 5', 'M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3'],
    library: ['M4 7h16', 'M4 12h13', 'M4 17h9', 'M18 12v8', 'M15 15h6'], schedule: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 8v4.5l3 1.8'],
    settings: ['M4 7h8', 'M16 7h4', 'M12 4.5v5', 'M4 17h5', 'M13 17h7', 'M9 14.5v5'], logs: ['M4 6h16v12H4z', 'M8 10l2.5 2L8 14', 'M13 14h4'],
    logout: ['M10 5H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h4', 'M14 8l4 4-4 4', 'M9 12h9'], copy: ['M9 9h10v11H9z', 'M5 15V4h10'],
    pencil: ['M12 20h8', 'M16.5 4.5a2.1 2.1 0 0 1 3 3L7 20l-4 1 1-4 12.5-12.5Z'], power: ['M12 4v8', 'M7.5 6.5a7 7 0 1 0 9 0'],
    retry: ['M20 12a8 8 0 1 1-2.4-5.7', 'M20 4v4h-4'], trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13'], x: ['M6 6l12 12', 'M18 6L6 18'],
    warn: ['M12 4l9 16H3Z', 'M12 10v4', 'M12 17h.1'],
    note: ['M9 18V6l11-2v12', 'M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z', 'M20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z'],
    search: ['M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15Z', 'M16 16l4.5 4.5']
  };

  /* ------------------------------------------------------------------ 状态 */
  const state = {
    authed: false, loginBusy: false, session: null, station: { name: 'MusicRadio', shortcode: 'main' }, m3u8: '', view: 'dashboard', overviewAt: 0,
    overviewFails: 0, playingAnchor: null,
    library: { items: [], total: 0, counts: { ready: 0, pending: 0, error: 0, disabled: 0 }, offset: 0, limit: PAGE_SIZE, q: '', status: '' },
    librarySeq: 0, settings: null, logs: [], logsAt: 0, logsFails: 0, uploads: { files: [], pumping: false, seq: 0 },
    busy: { overview: false, logs: false }
  };
  const ui = {}; let settingInputs = {}; let ticker = null; let lockTimer = null; let lockRemaining = 0; let searchTimer = null;

  /* ------------------------------------------------------------- 0. 工具 */
  function $(id) { return document.getElementById(id); }
  function camel(id) {
    return id.replace(/-([a-z])/g, function (match, letter) { return letter.toUpperCase(); });
  }

  function cacheDom() {
    const ids = [
      'login-view', 'login-form', 'login-password', 'login-submit',
      'login-msg', 'app-view', 'nav', 'top-station',
      'top-onair', 'top-m3u8', 'btn-copy', 'btn-logout',
      'dash-ffmpeg-alert', 'dash-live', 'dash-art', 'dash-art-ph',
      'dash-title', 'dash-artist', 'dash-progress', 'dash-elapsed',
      'dash-duration', 'dash-next', 'dash-next-meta', 'dash-lib-total',
      'dash-ready', 'dash-pending', 'dash-error', 'dash-disabled',
      'dash-lib-duration', 'dash-enc-badge', 'dash-enc-title', 'dash-enc-progress',
      'dash-enc-percent', 'dash-enc-queue', 'dash-listeners', 'dash-unique',
      'dash-uptime', 'dash-ffmpeg-state', 'drop', 'file-input',
      'upload-list', 'upload-empty', 'upload-overall-wrap', 'upload-overall',
      'upload-overall-label', 'upload-summary', 'btn-import', 'btn-upload-clear',
      'import-result', 'lib-q', 'lib-status', 'lib-count',
      'lib-body', 'lib-empty', 'lib-prev', 'lib-next',
      'lib-range', 'btn-lib-refresh', 'sch-current', 'sch-list',
      'sch-empty', 'btn-sch-refresh', 'btn-sch-restart', 'settings-form',
      'settings-groups', 'settings-state', 'btn-settings-save', 'btn-settings-reset',
      'logs-list', 'logs-empty', 'btn-logs-refresh'
    ];
    ids.forEach(function (id) { ui[camel(id)] = $(id); });
  }
  function appendKids(node, kids) {
    if (kids === null || kids === undefined || kids === false) return;
    if (Array.isArray(kids)) { kids.forEach(function (kid) { appendKids(node, kid); }); return; }
    node.appendChild(kids instanceof Node ? kids : document.createTextNode(String(kids)));
  }
  /* 统一的建节点函数：文本只走 textContent，绝不拼接 innerHTML */

  function el(tag, props, kids) {
    const node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (key) {
        const value = props[key]; if (value === null || value === undefined || value === false) return; if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = String(value);
        else if (key === 'style') Object.keys(value).forEach(function (name) { node.style[name] = value[name]; });
        else if (typeof value === 'function' && key.slice(0, 2) === 'on') node.addEventListener(key.slice(2).toLowerCase(), value);
        else if (value === true) node.setAttribute(key, ''); else node.setAttribute(key, String(value));
      });
    }
    appendKids(node, kids); return node;
  }

  function svgIcon(name, size) {
    const svg = document.createElementNS(SVG_NS, 'svg'); const px = size || 18; svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(px)); svg.setAttribute('height', String(px)); svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.6'); svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
    (ICONS[name] || []).forEach(function (d) {
      const path = document.createElementNS(SVG_NS, 'path'); path.setAttribute('d', d); svg.appendChild(path);
    });
    return svg;
  }
  /* 把 HTML 里的 <span data-icon=...> 占位填成内联 SVG */

  function hydrateIcons() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-icon]'), function (node) {
      const name = node.getAttribute('data-icon'); if (!ICONS[name]) return;
      node.appendChild(svgIcon(name, Number(node.getAttribute('data-icon-size')) || 18)); node.removeAttribute('data-icon');
    });
  }
  function iconButton(name, label, handler, extra) {
    return el('button', { class: 'icon-btn ' + (extra || ''), type: 'button', title: label, 'aria-label': label, onclick: handler }, [svgIcon(name, 16)]);
  }
  function badge(key, detail) {
    const safe = STATUS_LABEL[key] ? key : 'pending'; const node = el('span', { class: 'badge badge--' + safe, text: STATUS_LABEL[safe] });
    if (detail) node.title = String(detail); return node;
  }

  function pad2(value) { return value < 10 ? '0' + value : String(value); }

  function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }
  /* 时长：m:ss，超过 1 小时用 h:mm:ss */
  function fmtDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0)); const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60); const rest = total % 60;
    return (hours > 0 ? hours + ':' + pad2(minutes) : String(minutes)) + ':' + pad2(rest);
  }
  function fmtUptime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0)); const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600); const minutes = Math.floor((total % 3600) / 60);
    return (days > 0 ? days + ' 天 ' : '') + pad2(hours) + ':' + pad2(minutes) + ':' + pad2(total % 60);
  }

  function fmtHours(seconds) { return ((Number(seconds) || 0) / 3600).toFixed(1) + ' 小时'; }
  function fmtBytes(bytes) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB']; let value = Number(bytes) || 0; let index = 0;
    while (value >= 1024 && index < units.length - 1) { value = value / 1024; index += 1; }
    return (index === 0 ? String(Math.round(value)) : value.toFixed(value >= 100 ? 0 : 1)) + ' ' + units[index];
  }
  function fmtClock(ms) {
    if (!ms) return '--:--:--'; const date = new Date(ms); if (Number.isNaN(date.getTime())) return '--:--:--';
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
  }
  /* 兼容 Unix 秒 / 毫秒 / ISO 字符串 */
  function toMs(value) {
    if (value === null || value === undefined || value === '') return 0; if (typeof value === 'number') return value > 1e12 ? value : value * 1000;
    const parsed = Date.parse(value); return Number.isNaN(parsed) ? 0 : parsed;
  }
  function fmtRelative(ms) {
    if (!ms) return ''; const diff = Date.now() - ms; const abs = Math.abs(diff); if (abs < 45000) return diff >= 0 ? '刚刚' : '即将';
    const suffix = diff >= 0 ? '前' : '后'; const minutes = Math.round(abs / 60000); if (minutes < 60) return minutes + ' 分钟' + suffix;
    const hours = Math.round(minutes / 60); if (hours < 24) return hours + ' 小时' + suffix; return Math.round(hours / 24) + ' 天' + suffix;
  }
  function getPath(object, path) {
    return path.split('.').reduce(function (node, key) {
      return node === null || node === undefined ? undefined : node[key];
    }, object);
  }

  function setPath(object, path, value) {
    const keys = path.split('.'); let node = object;
    keys.slice(0, -1).forEach(function (key) {
      if (typeof node[key] !== 'object' || node[key] === null) node[key] = {}; node = node[key];
    });
    node[keys[keys.length - 1]] = value;
  }
  function isHttpUrl(value) {
    return typeof value === 'string' && (value.indexOf('http://') === 0 || value.indexOf('https://') === 0);
  }
  function isAudioFile(name) {
    const dot = String(name || '').lastIndexOf('.'); return dot >= 0 && AUDIO_EXTENSIONS.indexOf(String(name).slice(dot + 1).toLowerCase()) >= 0;
  }
  /* 服务端给出的对外地址（用于拼封面等相对路径） */

  function publicBase() {
    const configured = state.settings && typeof state.settings.publicBaseUrl === 'string' ? state.settings.publicBaseUrl.trim() : '';
    if (isHttpUrl(configured)) return configured.replace(/\/+$/, '');
    if (state.m3u8) {
      try {
        const parsed = new URL(state.m3u8, location.href); if (parsed.origin && parsed.origin !== 'null') return parsed.origin;
      } catch (error) { /* 非绝对地址，忽略 */ }
    }
    return '';
  }
  function resolveMediaUrl(url) {
    if (!url || typeof url !== 'string') return '';
    if (isHttpUrl(url) || url.indexOf('//') === 0 || url.indexOf('data:') === 0) return url;
    const base = publicBase(); if (!base) return url; return base + (url.charAt(0) === '/' ? url : '/' + url);
  }

  function setArtwork(img, placeholder, url) {
    const source = resolveMediaUrl(url);
    if (!source) {
      img.hidden = true; img.removeAttribute('src'); placeholder.hidden = false; return;
    }
    if (img.getAttribute('src') === source && img.dataset.loaded === '1') {
      img.hidden = false; placeholder.hidden = true; return;
    }
    placeholder.hidden = false; img.hidden = true; img.dataset.loaded = '0';
    img.onload = function () { img.dataset.loaded = '1'; img.hidden = false; placeholder.hidden = true; };
    img.onerror = function () { img.dataset.loaded = '0'; img.hidden = true; placeholder.hidden = false; }; img.src = source;
  }

  /* ------------------------------------------------------------- 1. API 层 */

  async function request(path, options) {
    const opts = options || {}; const method = (opts.method || 'GET').toUpperCase(); const headers = { Accept: 'application/json' };
    headers[CSRF_HEADER] = CSRF_VALUE; const init = { method: method, credentials: 'same-origin', headers: headers };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body);
    }
    let response;
    try {
      response = await fetch(API_BASE + path, init);
    } catch (cause) {
      const error = new Error('无法连接管理服务，请确认 8081 端口的服务正在运行'); error.status = 0; if (opts.silent !== true) toast(error.message, 'err'); throw error;
    }
    const raw = await response.text(); let data = null;
    if (raw) {
      try { data = JSON.parse(raw); } catch (cause) { data = null; }
    }
    if (response.status === 401) {
      if (opts.authRedirect !== false) handleUnauthorized(); const unauthorized = new Error((data && data.error) || '未登录或会话已过期');
      unauthorized.status = 401; unauthorized.data = data; throw unauthorized;
    }
    if (!response.ok) {
      const failure = new Error((data && data.error) || ('请求失败（HTTP ' + response.status + '）')); failure.status = response.status;
      failure.data = data; if (opts.silent !== true) toast(failure.message, 'err'); throw failure;
    }
    return data || {};
  }

  /* --------------------------------------------------------- 3. 通用 UI */

  function toast(message, kind) {
    const host = $('toasts'); if (!host) return; while (host.children.length >= 4) host.removeChild(host.firstChild);
    const node = el('div', { class: 'toast toast--' + (kind || 'info'), role: 'status' }, [
      el('span', { class: 'toast__dot' }),
      el('span', { class: 'toast__msg', text: String(message) })
    ]);
    host.appendChild(node); let timer = null;
    const remove = function () {
      if (!node.parentNode) return; window.clearTimeout(timer); node.classList.add('is-out');
      window.setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 180);
    };
    timer = window.setTimeout(remove, kind === 'err' ? 5200 : 3200); node.addEventListener('click', remove);
  }

  async function copyText(text) {
    const value = String(text || '').trim();
    if (!value || value === '—') { toast('没有可复制的地址', 'warn'); return; }
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
      } else {
        const helper = el('textarea', { class: 'copy-helper', readonly: true }); helper.value = value; document.body.appendChild(helper);
        helper.select(); document.execCommand('copy'); document.body.removeChild(helper);
      }
      toast('已复制到剪贴板', 'ok');
    } catch (error) {
      toast('复制失败，请手动选择地址', 'err');
    }
  }

  function openModal(options) {
    const root = $('modal-root'); let closed = false; const closeButton = iconButton('x', '关闭', function () { close(); }, 'modal__close');
    const panel = el('div', { class: 'modal__panel' + (options.wide ? ' modal__panel--wide' : '') }, [
      el('header', { class: 'modal__head' }, [
        el('div', { class: 'modal__heading' }, [
          el('h2', { class: 'modal__title', text: options.title || '提示' }),
          options.subtitle ? el('p', { class: 'modal__sub', text: options.subtitle }) : null
        ]),
        closeButton
      ]),
      el('div', { class: 'modal__content' }, options.body || null),
      options.footer ? el('footer', { class: 'modal__foot' }, options.footer) : null
    ]);
    const overlay = el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title || '对话框' }, [panel]);
    root.appendChild(overlay); const previous = document.activeElement;
    const onKey = function (event) {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
    };
    document.addEventListener('keydown', onKey); overlay.addEventListener('mousedown', function (event) { if (event.target === overlay) close(); });
    function close() {
      if (closed) return; closed = true; document.removeEventListener('keydown', onKey);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay); if (previous && previous.focus) previous.focus();
      if (options.onClose) options.onClose();
    }
    window.requestAnimationFrame(function () {
      const target = options.initialFocus || panel.querySelector('input, textarea, select, button'); if (target && target.focus) target.focus();
    });
    return { close: close, panel: panel };
  }

  function confirmDialog(options) {
    return new Promise(function (resolve) {
      let settled = false; let modal = null;
      const finish = function (value) {
        if (settled) return; settled = true; if (modal) modal.close(); resolve(value);
      };
      const cancel = el('button', { class: 'btn btn--ghost', type: 'button', text: options.cancelText || '取消', onclick: function () { finish(false); } });
      const confirm = el('button', {
        class: 'btn ' + (options.danger ? 'btn--danger' : 'btn--primary'), type: 'button', text: options.confirmText || '确定',
        onclick: function () { finish(true); }
      });
      modal = openModal({
        title: options.title || '请确认', body: [el('p', { class: 'modal__text', text: options.message || '' })], footer: [cancel, confirm],
        initialFocus: confirm,
        onClose: function () { finish(false); }
      });
    });
  }

  /* ------------------------------------------------------- 4. 登录 · 会话 */
  function setLoginMsg(message, kind) {
    const text = message || ''; ui.loginMsg.textContent = text; ui.loginMsg.hidden = !text;
    ui.loginMsg.className = 'form-msg' + (kind ? ' form-msg--' + kind : '');
  }
  function setLoginBusy(busy) {
    state.loginBusy = busy; ui.loginSubmit.disabled = busy || lockRemaining > 0; ui.loginSubmit.textContent = busy ? '验证中…' : '进入控制台';
  }
  /* 429：按 retryAfter 秒数倒计时，倒计时内禁止再次提交 */

  function startLockout(seconds) {
    lockRemaining = Math.max(1, Math.ceil(Number(seconds) || 30)); if (lockTimer) window.clearInterval(lockTimer); ui.loginSubmit.disabled = true;
    ui.loginPassword.disabled = true;
    const paint = function () {
      if (lockRemaining <= 0) {
        window.clearInterval(lockTimer); lockTimer = null; ui.loginSubmit.disabled = false; ui.loginPassword.disabled = false; setLoginMsg('', '');
        ui.loginPassword.focus(); return;
      }
      setLoginMsg('尝试次数过多，请 ' + lockRemaining + ' 秒后重试', 'warn'); lockRemaining -= 1;
    };
    paint(); lockTimer = window.setInterval(paint, 1000);
  }

  async function submitLogin() {
    if (state.loginBusy || lockRemaining > 0) return; const password = ui.loginPassword.value;
    if (!password) { setLoginMsg('请输入管理密码', 'err'); ui.loginPassword.focus(); return; }
    setLoginBusy(true); setLoginMsg('', '');
    try {
      await request('/login', { method: 'POST', body: { password: password }, authRedirect: false, silent: true });
      if (!(await checkSession())) throw new Error('登录状态未能建立，请重试'); ui.loginPassword.value = ''; enterApp();
    } catch (error) {
      if (error.status === 429) {
        const wait = Math.max(1, Math.ceil(Number(error.data && error.data.retryAfter) || 30)); setLoginMsg('尝试次数过多，请 ' + wait + ' 秒后重试', 'warn');
        startLockout(wait);
      } else if (error.status === 401) {
        setLoginMsg((error.data && error.data.error) || '密码错误，请重试', 'err');
      } else {
        setLoginMsg(error.message || '登录失败，请重试', 'err');
      }
    } finally {
      setLoginBusy(false);
    }
  }

  async function checkSession() {
    try {
      const data = await request('/session', { authRedirect: false, silent: true });
      if (data && data.authenticated === true) { applySession(data); return true; }
      return false;
    } catch (error) {
      if (error.status === 401) return false; throw error;
    }
  }

  function applySession(data) {
    state.session = data || {}; const station = state.session.station || {};
    state.station = { name: station.name || 'MusicRadio', shortcode: station.shortcode || 'main' };
    state.m3u8 = typeof state.session.m3u8 === 'string' ? state.session.m3u8 : ''; ui.topStation.textContent = state.station.name;
    ui.topM3u8.textContent = state.m3u8 || '—'; document.title = state.station.name + ' · 管理控制台';
  }
  async function refreshSession() {
    try {
      const data = await request('/session', { authRedirect: false, silent: true }); if (data && data.authenticated === true) applySession(data);
    } catch (error) { /* 静默：下次轮询会再次校正 */ }
  }
  function enterApp() {
    state.authed = true; ui.loginView.hidden = true; ui.appView.hidden = false; setLoginMsg('', ''); startTicker();
    const hash = (location.hash || '').replace('#', ''); showView(VIEWS.indexOf(hash) >= 0 ? hash : 'dashboard');
  }

  function showLogin(message) {
    state.authed = false; state.busy.overview = false; state.busy.logs = false; stopTicker(); if (ui.appView) ui.appView.hidden = true;
    if (ui.loginView) ui.loginView.hidden = false; setLoginMsg(message || '', message ? 'warn' : ''); lockRemaining = 0;
    if (lockTimer) { window.clearInterval(lockTimer); lockTimer = null; }
    ui.loginPassword.disabled = false; ui.loginPassword.value = ''; setLoginBusy(false);
    window.setTimeout(function () { ui.loginPassword.focus(); }, 30);
  }
  function handleUnauthorized() {
    if (!state.authed) return; showLogin('会话已过期，请重新登录'); toast('登录状态已失效', 'warn');
  }
  async function logout() {
    try { await request('/logout', { method: 'POST', silent: true, authRedirect: false }); } catch (error) { /* 无论成败都回到登录页 */ }
    showLogin(''); toast('已退出登录', 'info');
  }

  /* ---------------------------------------------------------- 5. 外壳与轮询 */
  function setOnAir(live) {
    ui.topOnair.classList.toggle('is-live', !!live); const label = ui.topOnair.querySelector('.onair__text');
    if (label) label.textContent = live ? 'ON AIR' : '待机';
  }

  function startTicker() { if (!ticker) ticker = window.setInterval(tick, 1000); }

  function stopTicker() { if (ticker) { window.clearInterval(ticker); ticker = null; } }
  /* 10s 总览 / 5s 日志，只在对应页面可见时触发；进度条每秒本地插值 */

  function tick() {
    if (!state.authed || document.hidden) return; const now = Date.now();
    if (state.view === 'dashboard') {
      paintProgress(); if (now - state.overviewAt >= OVERVIEW_INTERVAL) loadOverview();
    } else if (state.view === 'logs' && now - state.logsAt >= LOGS_INTERVAL) {
      loadLogs();
    }
  }

  function showView(name) {
    const view = VIEWS.indexOf(name) >= 0 ? name : 'dashboard'; state.view = view;
    Array.prototype.forEach.call(document.querySelectorAll('.view'), function (node) {
      node.classList.toggle('is-active', node.getAttribute('data-view') === view);
    });
    Array.prototype.forEach.call(document.querySelectorAll('.nav__item'), function (node) {
      const active = node.getAttribute('data-view') === view; node.classList.toggle('is-active', active);
      if (active) node.setAttribute('aria-current', 'page'); else node.removeAttribute('aria-current');
    });
    if (location.hash !== '#' + view) {
      try { history.replaceState(null, '', '#' + view); } catch (error) { location.hash = view; }
    }
    window.scrollTo(0, 0);
    if (view === 'dashboard') { paintProgress(); loadOverview(); }
    else if (view === 'library') loadLibrary(); else if (view === 'schedule') loadSchedule(); else if (view === 'settings') loadSettings();
    else if (view === 'logs') loadLogs();
  }

  /* ------------------------------------------------------------- 6. 总览 */

  async function loadOverview() {
    if (!state.authed || state.busy.overview) return; state.busy.overview = true; state.overviewAt = Date.now();
    try {
      renderOverview(await request('/overview', { silent: true })); state.overviewFails = 0;
    } catch (error) {
      state.overviewFails += 1; if (state.overviewFails === 1 && error.status !== 401) toast(error.message, 'err');
      if (error.status !== 401) setOnAir(false);
    } finally {
      state.busy.overview = false;
    }
  }

  function renderOverview(data) {
    const info = data || {}; const station = info.station || {}; const playing = info.playing || {}; const library = info.library || {};
    const encoder = info.encoder || {}; const listeners = info.listeners || {};
    if (station.name) {
      state.station.name = station.name; ui.topStation.textContent = station.name; document.title = station.name + ' · 管理控制台';
    }
    if (station.shortcode) state.station.shortcode = station.shortcode;
    if (typeof station.m3u8 === 'string' && station.m3u8) {
      state.m3u8 = station.m3u8; ui.topM3u8.textContent = station.m3u8; const currentLine = $('settings-m3u8-current');
      if (currentLine) currentLine.textContent = station.m3u8;
    }
    const live = Boolean(playing.title || playing.trackId); setOnAir(live); ui.dashLive.textContent = live ? 'ON AIR' : '待机';
    ui.dashLive.className = 'badge ' + (live ? 'badge--live' : 'badge--disabled'); ui.dashTitle.textContent = playing.title || '当前没有曲目在播';
    ui.dashArtist.textContent = playing.artist || (live ? '未知歌手' : '上传歌曲并重建排期后开始播出'); ui.dashDuration.textContent = fmtDuration(playing.duration);
    setArtwork(ui.dashArt, ui.dashArtPh, playing.art);
    state.playingAnchor = { elapsed: Number(playing.elapsed) || 0, duration: Number(playing.duration) || 0, at: Date.now() }; paintProgress();
    const next = info.next || {}; ui.dashNext.textContent = next.title ? (next.artist ? next.artist + ' — ' + next.title : next.title) : '—';
    ui.dashNextMeta.textContent = next.duration ? fmtDuration(next.duration) + ' · 排期已生成' : '等待排期生成';
    ui.dashReady.textContent = String(Number(library.ready) || 0); ui.dashPending.textContent = String(Number(library.pending) || 0);
    ui.dashError.textContent = String(Number(library.error) || 0); ui.dashDisabled.textContent = String(Number(library.disabled) || 0);
    ui.dashLibDuration.textContent = fmtDuration(library.totalDurationSec);
    ui.dashLibTotal.textContent = fmtBytes(library.bytes) + ' · ' + fmtHours(library.totalDurationSec); const encoding = encoder.busy === true;
    const queue = Number(encoder.queue) || 0; const current = encoder.current || {};
    const ratio = encoding ? clamp(Number(current.progress) || 0, 0, 1) : 0;
    ui.dashEncBadge.textContent = encoding ? '编码中' : queue > 0 ? '排队 ' + queue : '空闲';
    ui.dashEncBadge.className = 'badge ' + (encoding ? 'badge--encoding' : queue > 0 ? 'badge--pending' : 'badge--disabled');
    ui.dashEncTitle.textContent = encoding ? current.title || current.id || '正在编码' : queue > 0 ? '队列中有 ' + queue + ' 个任务等待编码' : '没有正在编码的曲目';
    ui.dashEncProgress.style.width = (ratio * 100).toFixed(1) + '%'; ui.dashEncPercent.textContent = Math.round(ratio * 100) + '%';
    ui.dashEncQueue.textContent = '队列 ' + queue; ui.dashListeners.textContent = String(Number(listeners.current) || 0);
    ui.dashUnique.textContent = String(Number(listeners.unique) || 0); ui.dashUptime.textContent = fmtUptime(info.uptimeSec);
    const ffmpeg = info.ffmpeg !== false; ui.dashFfmpegState.textContent = ffmpeg ? '可用' : '不可用';
    ui.dashFfmpegState.className = 'kv__v mono ' + (ffmpeg ? 'is-ok' : 'is-err'); ui.dashFfmpegAlert.hidden = ffmpeg;
  }

  function paintProgress() {
    const anchor = state.playingAnchor; if (!anchor) return; const duration = anchor.duration > 0 ? anchor.duration : 0;
    const elapsed = clamp(anchor.elapsed + (Date.now() - anchor.at) / 1000, 0, duration || anchor.elapsed);
    ui.dashElapsed.textContent = fmtDuration(elapsed);
    ui.dashProgress.style.width = (duration > 0 ? clamp((elapsed / duration) * 100, 0, 100) : 0).toFixed(1) + '%';
  }

  /* ------------------------------------------------------------- 7. 上传 */

  function pickFiles(fileList) {
    const files = Array.prototype.slice.call(fileList || []); if (!files.length) return; const accepted = []; let rejected = 0;
    files.forEach(function (file) { if (isAudioFile(file.name)) accepted.push(file); else rejected += 1; });
    if (rejected > 0) toast('已跳过 ' + rejected + ' 个不支持的格式', 'warn'); if (!accepted.length) return;
    accepted.forEach(function (file) {
      state.uploads.seq += 1;
      state.uploads.files.push({ id: 'upload-' + state.uploads.seq, file: file, name: file.name, size: file.size || 0, status: 'queued', loaded: 0, progress: 0, error: '' });
    });
    renderUploads(); pumpUploads();
  }

  function renderUploads() {
    const list = ui.uploadList; const files = state.uploads.files; list.textContent = ''; ui.uploadEmpty.hidden = files.length > 0;
    files.forEach(function (item) {
      const meta = UPLOAD_STATUS[item.status] || ['未知', '']; const percent = item.status === 'done' ? 100 : (item.progress || 0) * 100;
      list.appendChild(el('li', { class: 'upload' }, [
        el('div', { class: 'upload__top' }, [
          el('span', { class: 'upload__name', text: item.name, title: item.name }),
          el('span', { class: 'upload__size mono', text: fmtBytes(item.size) }),
          el('span', { class: 'badge ' + meta[1], text: meta[0] })
        ]),
        el('div', { class: 'bar' }, [el('i', { class: 'bar__fill', style: { width: percent.toFixed(1) + '%' } })]),
        item.error ? el('p', { class: 'upload__msg', text: item.error }) : null
      ]));
    });
    renderUploadOverall();
  }

  function renderUploadOverall() {
    const files = state.uploads.files;
    if (!files.length) { ui.uploadOverallWrap.hidden = true; ui.uploadSummary.hidden = true; return; }
    ui.uploadOverallWrap.hidden = false; const total = files.reduce(function (sum, item) { return sum + (item.size || 0); }, 0);
    const loaded = files.reduce(function (sum, item) { return sum + (item.status === 'done' ? item.size : item.loaded || 0); }, 0);
    const percent = total > 0 ? Math.round((loaded / total) * 100) : 0; ui.uploadOverall.style.width = percent + '%';
    ui.uploadOverallLabel.textContent = percent + '%'; const done = files.filter(function (item) { return item.status === 'done'; }).length;
    const failed = files.filter(function (item) { return item.status === 'failed'; }).length;
    const active = files.some(function (item) { return item.status === 'queued' || item.status === 'uploading'; }); ui.uploadSummary.hidden = active;
    if (!active) {
      ui.uploadSummary.textContent = '成功 ' + done + ' 个 · 失败 ' + failed + ' 个' + (done > 0 ? ' · 已进入编码队列' : '');
      ui.uploadSummary.className = 'upload-summary ' + (failed > 0 ? 'is-warn' : 'is-ok');
    }
  }
  /* 单文件上传：每次 FormData 都使用同一字段名 files（绝不写成 files[]），串行发送，
     这样才能拿到真实的单文件进度，整体进度按字节加权 */

  function uploadOne(item) {
    return new Promise(function (resolve) {
      item.status = 'uploading'; item.progress = 0; item.loaded = 0; item.error = ''; renderUploads(); const xhr = new XMLHttpRequest();
      const form = new FormData(); form.append('files', item.file, item.name); xhr.open('POST', API_BASE + '/upload', true);
      xhr.withCredentials = true; xhr.setRequestHeader(CSRF_HEADER, CSRF_VALUE);
      xhr.upload.addEventListener('progress', function (event) {
        if (!event.lengthComputable) return; item.loaded = event.loaded; item.progress = event.total > 0 ? event.loaded / event.total : 0;
        renderUploads();
      });
      xhr.addEventListener('load', function () {
        let data = null;
        try { data = JSON.parse(xhr.responseText || 'null'); } catch (error) { data = null; }
        if (xhr.status === 401) {
          item.status = 'failed'; item.error = '会话已失效'; renderUploads(); handleUnauthorized(); resolve(false); return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          const failed = data && Array.isArray(data.failed) ? data.failed : []; const added = data && Array.isArray(data.added) ? data.added : [];
          if (failed.length > 0) { item.status = 'failed'; item.error = failed[0].error || '服务端拒绝了该文件'; }
          else if (added.length > 0) { item.status = 'done'; item.progress = 1; item.loaded = item.size; }
          else { item.status = 'failed'; item.error = '服务端没有返回已加入的曲目'; }
        } else {
          item.status = 'failed'; item.error = (data && data.error) || ('上传失败（HTTP ' + xhr.status + '）');
        }
        renderUploads(); resolve(item.status === 'done');
      });
      xhr.addEventListener('error', function () { item.status = 'failed'; item.error = '网络错误，上传中断'; renderUploads(); resolve(false); });
      xhr.addEventListener('abort', function () { item.status = 'failed'; item.error = '上传已取消'; renderUploads(); resolve(false); }); xhr.send(form);
    });
  }

  async function pumpUploads() {
    if (state.uploads.pumping) return; state.uploads.pumping = true; let added = 0;
    try {
      for (;;) {
        const next = state.uploads.files.filter(function (item) { return item.status === 'queued'; })[0]; if (!next) break;
        if (await uploadOne(next)) added += 1; if (!state.authed) break;
      }
    } finally {
      state.uploads.pumping = false;
    }
    if (added > 0) {
      toast('已进入编码队列', 'ok'); await loadLibrary({ silent: true }); loadOverview();
    }
  }
  function clearUploads() {
    if (state.uploads.pumping) { toast('还有文件在上传中，请稍候', 'warn'); return; }
    state.uploads.files = []; renderUploads(); renderUploadOverall();
  }

  async function importFolder() {
    ui.btnImport.disabled = true;
    try {
      const data = await request('/import-folder', { method: 'POST', body: {} }); renderImportResult(data); const queued = Number(data.queued) || 0;
      toast(queued > 0 ? '已加入队列 ' + queued + ' 个文件' : '没有发现新的音频文件', queued > 0 ? 'ok' : 'info');
      if (queued > 0) { await loadLibrary({ silent: true }); loadOverview(); }
    } catch (error) {
      renderImportResult({ error: error.message });
    } finally {
      ui.btnImport.disabled = false;
    }
  }

  function renderImportResult(data) {
    const box = ui.importResult; box.textContent = '';
    if (!data || (data.error && data.queued === undefined)) {
      box.appendChild(el('p', { class: 'empty', text: (data && data.error) || '扫描失败，请查看服务端日志。' })); return;
    }
    const files = Array.isArray(data.files) ? data.files : []; const errors = Array.isArray(data.errors) ? data.errors : [];
    box.appendChild(el('div', { class: 'kv' }, [
      el('div', { class: 'kv__row' }, [el('span', { class: 'kv__k', text: '加入队列' }), el('span', { class: 'kv__v mono', text: String(Number(data.queued) || 0) })]),
      el('div', { class: 'kv__row' }, [el('span', { class: 'kv__k', text: '已跳过' }), el('span', { class: 'kv__v mono', text: String(Number(data.skipped) || 0) })]),
      el('div', { class: 'kv__row' }, [el('span', { class: 'kv__k', text: '文件总数' }), el('span', { class: 'kv__v mono', text: String(files.length) })])
    ]));
    if (files.length > 0) {
      const list = el('ul', { class: 'file-list' });
      files.slice(0, 100).forEach(function (name) { list.appendChild(el('li', { class: 'file-list__item mono', text: String(name) })); });
      box.appendChild(list);
    }
    if (errors.length > 0) {
      const list = el('ul', { class: 'file-list file-list--err' });
      errors.forEach(function (message) { list.appendChild(el('li', { class: 'file-list__item', text: String(message) })); }); box.appendChild(list);
    }
    if (files.length === 0 && errors.length === 0) box.appendChild(el('p', { class: 'empty', text: '默认导入目录里没有可导入的音频文件。' }));
  }

  /* ------------------------------------------------------------- 8. 曲库 */

  async function loadLibrary(options) {
    const opts = options || {}; const lib = state.library; state.librarySeq += 1; const seq = state.librarySeq; const params = new URLSearchParams();
    if (lib.q) params.set('q', lib.q); if (lib.status) params.set('status', lib.status); params.set('limit', String(lib.limit));
    params.set('offset', String(lib.offset));
    try {
      const data = await request('/tracks?' + params.toString(), { silent: opts.silent === true }); if (seq !== state.librarySeq) return;
      lib.items = Array.isArray(data.items) ? data.items : []; lib.total = Number(data.total) || 0; const counts = data.counts || {};
      lib.counts = { ready: Number(counts.ready) || 0, pending: Number(counts.pending) || 0, error: Number(counts.error) || 0, disabled: Number(counts.disabled) || 0 };
      renderLibrary();
    } catch (error) { /* request 已 toast（silent 时由调用方负责） */ }
  }

  function renderLibrary() {
    const lib = state.library; ui.libBody.textContent = ''; lib.items.forEach(function (track) { ui.libBody.appendChild(renderTrackRow(track)); });
    const empty = ui.libEmpty; empty.hidden = lib.items.length > 0;
    if (!lib.items.length) {
      empty.textContent = (lib.q || lib.status)
        ? '没有匹配的曲目，试试清空搜索词或切换状态筛选。'
        : '曲库还没有歌曲。到「上传」页拖入音频文件，编码完成后这里就会出现曲目。';
    }
    ui.libCount.textContent = '共 ' + lib.total + ' 首 · 就绪 ' + lib.counts.ready + ' · 待编码 ' + lib.counts.pending + ' · 失败 ' + lib.counts.error + ' · 停用 ' + lib.counts.disabled;
    const from = lib.items.length ? lib.offset + 1 : 0; const to = Math.min(lib.offset + lib.items.length, lib.total);
    ui.libRange.textContent = from + '–' + to + ' / ' + lib.total; ui.libPrev.disabled = lib.offset <= 0;
    ui.libNext.disabled = lib.offset + lib.limit >= lib.total;
  }
  function trackSpec(track) {
    const codec = String(track.codec || '').toUpperCase(); const bitrate = Number(track.bitrateKbps) || 0;
    return (codec || '—') + (bitrate ? ' · ' + bitrate + ' kbps' : '');
  }
  /* 封面缩略图：加载失败时退回内联 SVG 占位 */

  function artNode(url, className) {
    const wrap = el('span', { class: className }); const source = resolveMediaUrl(url);
    const fallback = function () { wrap.textContent = ''; wrap.appendChild(svgIcon('note', 15)); };
    if (source) {
      const img = el('img', { src: source, alt: '', loading: 'lazy' });
      img.addEventListener('error', fallback); wrap.appendChild(img);
    } else {
      fallback();
    }
    return wrap;
  }

  function rowActions(track) {
    const actions = []; const enabled = track.enabled !== false; actions.push(iconButton('pencil', '编辑元数据', function () { openTrackEditor(track); }));
    actions.push(iconButton('power', enabled ? '停用曲目' : '启用曲目', function () { toggleTrack(track); }, enabled ? 'is-on' : ''));
    if (track.status === 'error') actions.push(iconButton('retry', '重试编码', function () { retryTrack(track); }));
    actions.push(iconButton('trash', '删除曲目', function () { deleteTrack(track); }, 'icon-btn--danger')); return actions;
  }

  function renderTrackRow(track) {
    const title = track.title || '未命名曲目';
    return el('tr', null, [
      el('td', { class: 'col-sticky' }, [el('div', { class: 'track' }, [
        artNode(track.artUrl, 'track__art'),
        el('div', { class: 'track__meta' }, [el('p', { class: 'track__title', text: title, title: title }), el('p', { class: 'track__sub', text: String(track.id || '') })])
      ])]),
      el('td', { text: track.artist || '—' }), el('td', { text: track.album || '—' }), el('td', { class: 'num', text: fmtDuration(track.duration) }),
      el('td', null, [el('span', { class: 'cell-mono', text: trackSpec(track) })]),
      el('td', null, [el('div', { class: 'badge-row' }, [badge(track.status, track.status === 'error' ? track.error : ''), track.enabled === false ? badge('disabled') : null])]),
      el('td', { class: 'num', text: fmtBytes(track.size) }),
      el('td', { class: 'col-actions' }, [el('div', { class: 'row-actions' }, rowActions(track))])
    ]);
  }

  function openTrackEditor(track) {
    const inputs = {}; const grid = el('div', { class: 'fields' });
    [['title', '标题'], ['artist', '歌手'], ['album', '专辑'], ['genre', '流派']].forEach(function (pair) {
      const input = el('input', { class: 'input', type: 'text', value: track[pair[0]] || '', autocomplete: 'off' }); inputs[pair[0]] = input;
      grid.appendChild(el('label', { class: 'field' }, [el('span', { class: 'field__label', text: pair[1] }), input]));
    });
    const lyrics = el('textarea', { class: 'input mono', rows: '8', spellcheck: 'false', placeholder: '[00:26.76]Back in black...' });
    lyrics.value = track.lyrics || '';
    const form = el('form', { class: 'modal-form' }, [
      grid,
      el('label', { class: 'field' }, [
        el('span', { class: 'field__label', text: '歌词（LRC）' }), lyrics,
        el('span', { class: 'field__hint', text: '每行一条，格式 [mm:ss.xx]歌词；留空表示没有歌词。' })
      ])
    ]);
    let modal = null;
    const save = async function () {
      const values = {
        title: inputs.title.value.trim(), artist: inputs.artist.value.trim(), album: inputs.album.value.trim(), genre: inputs.genre.value.trim(),
        lyrics: lyrics.value
      };
      if (!values.title) { inputs.title.classList.add('is-invalid'); inputs.title.focus(); toast('标题不能为空', 'warn'); return; }
      const patch = {}; Object.keys(values).forEach(function (key) { if (values[key] !== (track[key] || '')) patch[key] = values[key]; });
      if (!Object.keys(patch).length) { toast('没有改动', 'info'); modal.close(); return; }
      try {
        const data = await request('/tracks/' + encodeURIComponent(track.id), { method: 'PATCH', body: patch });
        Object.assign(track, data.track || patch); modal.close(); renderLibrary(); toast('已保存修改', 'ok');
      } catch (error) { /* request 已提示 */ }
    };
    modal = openModal({
      title: '编辑元数据', subtitle: track.title || String(track.id || ''), wide: true, body: form, initialFocus: inputs.title,
      footer: [
        el('button', { class: 'btn btn--ghost', type: 'button', text: '取消', onclick: function () { modal.close(); } }),
        el('button', { class: 'btn btn--primary', type: 'button', text: '保存', onclick: save })
      ]
    });
  }

  async function toggleTrack(track) {
    const enabled = track.enabled === false;
    try {
      const data = await request('/tracks/' + encodeURIComponent(track.id), { method: 'PATCH', body: { enabled: enabled } });
      Object.assign(track, data.track || { enabled: enabled }); renderLibrary(); toast(enabled ? '已启用曲目' : '已停用曲目', 'ok');
    } catch (error) { /* 已提示 */ }
  }

  async function retryTrack(track) {
    try {
      await request('/tracks/' + encodeURIComponent(track.id) + '/retry', { method: 'POST' }); toast('已重新加入编码队列', 'ok');
      loadLibrary({ silent: true });
    } catch (error) { /* 已提示 */ }
  }

  async function deleteTrack(track) {
    const confirmed = await confirmDialog({
      title: '删除曲目', message: '确定删除「' + (track.title || '未命名曲目') + '」？音频文件与已生成的切片会一并清理，操作不可撤销。', confirmText: '删除',
      danger: true
    });
    if (!confirmed) return;
    try {
      const data = await request('/tracks/' + encodeURIComponent(track.id), { method: 'DELETE' });
      toast(data.deferred === true ? '正在播出，已在排期结束后清理' : '已删除曲目', data.deferred === true ? 'info' : 'ok');
      if (state.library.items.length === 1 && state.library.offset > 0) state.library.offset = Math.max(0, state.library.offset - state.library.limit);
      loadLibrary({ silent: true }); loadOverview();
    } catch (error) { /* 已提示 */ }
  }

  /* ------------------------------------------------------------- 9. 排期 */
  async function loadSchedule() {
    try {
      renderSchedule(await request('/schedule?limit=' + SCHEDULE_LIMIT));
    } catch (error) { /* request 已提示 */ }
  }

  function firstDefined() {
    for (let index = 0; index < arguments.length; index += 1) {
      if (arguments[index] !== undefined && arguments[index] !== null && arguments[index] !== '') return arguments[index];
    }
    return undefined;
  }
  /* 契约只给出 Entry，未固定字段名：这里兼容 title/artist/art/duration 与几种常见时间字段 */

  function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object') return null; const song = raw.song || {};
    return {
      title: String(firstDefined(raw.title, song.title, '') || ''), artist: String(firstDefined(raw.artist, song.artist, '') || ''),
      art: String(firstDefined(raw.art, raw.artUrl, song.art, '') || ''), duration: Number(firstDefined(raw.duration, raw.seconds, song.duration, 0)) || 0,
      startsAt: toMs(firstDefined(raw.startMs, raw.startsAt, raw.startedAt, raw.playedAt, raw.played_at, raw.startAt, raw.startTime, raw.cuedAt, raw.cued_at, raw.ts))
    };
  }

  function renderSchedule(data) {
    const info = data || {}; const current = normalizeEntry(info.current);
    const upcoming = (Array.isArray(info.upcoming) ? info.upcoming : []).map(normalizeEntry).filter(Boolean); ui.schCurrent.textContent = '';
    ui.schCurrent.hidden = !current; if (current) ui.schCurrent.appendChild(renderCurrentEntry(current)); ui.schList.textContent = '';
    upcoming.forEach(function (entry, index) { ui.schList.appendChild(renderScheduleRow(entry, index + 1)); });
    ui.schEmpty.hidden = upcoming.length > 0;
    if (!upcoming.length) {
      ui.schEmpty.textContent = current
        ? '排期中暂时没有后续曲目，点击「重建排期」生成下一段。'
        : '排期为空。上传歌曲或点击「重建排期」后，这里会显示接下来的曲目。';
    }
  }

  function renderCurrentEntry(entry) {
    return el('div', { class: 'sch-now__row' }, [
      artNode(entry.art, 'sch-now__art'),
      el('div', { class: 'sch-now__main' }, [
        el('p', { class: 'sch-now__title', text: entry.title || '未命名曲目' }),
        el('p', { class: 'sch-now__sub', text: (entry.artist ? entry.artist + ' · ' : '') + '正在播出' })
      ]),
      el('div', { class: 'sch-now__time', text: fmtClock(entry.startsAt) + (entry.duration ? ' / ' + fmtDuration(entry.duration) : '') })
    ]);
  }

  function renderScheduleRow(entry, index) {
    return el('li', { class: 'sch' }, [
      el('span', { class: 'sch__idx', text: String(index) }), artNode(entry.art, 'sch__art'),
      el('div', { class: 'sch__main' }, [
        el('p', { class: 'sch__title', text: entry.title || '未命名曲目' }),
        el('p', { class: 'sch__sub', text: entry.artist || '未知歌手' })
      ]),
      el('div', { class: 'sch__time' }, [
        el('span', { text: fmtClock(entry.startsAt) }),
        el('small', { text: (entry.duration ? fmtDuration(entry.duration) : '—') + (entry.startsAt ? ' · ' + fmtRelative(entry.startsAt) : '') })
      ])
    ]);
  }

  async function restartSchedule() {
    const confirmed = await confirmDialog({
      title: '重建播出排期', message: '重建会立即按最新曲库重新生成播放顺序，并在直播流中插入不连续标记，正在收听的听众可能短暂重连。', confirmText: '重建排期',
      danger: true
    });
    if (!confirmed) return;
    try {
      await request('/schedule/restart', { method: 'POST' }); toast('排期已重建', 'ok'); await loadSchedule(); loadOverview();
    } catch (error) { /* request 已提示 */ }
  }

  /* ------------------------------------------------------------- 10. 设置 */
  const NAME_PATTERN = /^[a-z0-9_]+$/;
  const SETTINGS_SCHEMA = [
    { key: 'station', title: '站点', fields: [
      { path: 'station.name', label: '频道名称', type: 'text', required: true },
      { path: 'station.shortcode', label: 'Shortcode', type: 'text', mono: true, pattern: true, required: true, hint: '仅小写字母、数字、下划线，1–24 位' },
      { path: 'station.description', label: '频道描述', type: 'text' },
      { path: 'station.genre', label: '流派', type: 'text' },
      { path: 'station.url', label: '站点网址', type: 'text', url: true, hint: '可留空' },
      { path: 'publicBaseUrl', label: '对外基础地址', type: 'text', mono: true, url: true, hint: '例如 http://192.168.1.10:8080；用于拼接对外封面与 m3u8 地址，留空则用服务端返回值' }
    ] },
    { key: 'hls', title: 'HLS 与编码', note: '切片时长只影响之后入库的歌曲', fields: [
      { path: 'hls.mountName', label: 'HLS 挂载名', type: 'text', mono: true, pattern: true, required: true, hint: '修改后对外 m3u8 地址会随之变化' },
      { path: 'encoding.bitrateKbps', label: '码率 (kbps)', type: 'number', min: 32, max: 320, step: 8 },
      { path: 'encoding.sampleRate', label: '采样率', type: 'select', numeric: true, options: [[22050, '22050 Hz'], [32000, '32000 Hz'], [44100, '44100 Hz'], [48000, '48000 Hz']] },
      { path: 'encoding.channels', label: '声道', type: 'select', numeric: true, options: [[1, '单声道'], [2, '立体声']] },
      { path: 'encoding.hlsSegmentSeconds', label: '切片时长 (秒)', type: 'number', min: 2, max: 15, step: 1, hint: '2–15 秒' }
    ] },
    { key: 'playback', title: '播放', fields: [
      { path: 'playback.shuffle', label: '随机播放', type: 'checkbox', hint: '关闭后按曲库顺序播放' },
      { path: 'playback.avoidRecent', label: '避免重复 (首)', type: 'number', min: 0, max: 500, step: 1, hint: '0–500' },
      { path: 'playback.horizonMinutes', label: '排期视野 (分钟)', type: 'number', min: 15, max: 360, step: 5, hint: '15–360 分钟' },
      { path: 'playback.windowSegments', label: 'HLS 窗口切片数', type: 'number', min: 3, max: 12, step: 1, hint: '3–12' }
    ] }
  ];

  function toText(value) { return value === null || value === undefined ? '' : String(value).trim(); }

  function toNumber(value, fallback) { const number = Number(value); return Number.isFinite(number) ? number : fallback; }

  function normalizeSettings(raw) {
    const data = raw && typeof raw === 'object' ? raw : {}; const station = data.station || {}; const hls = data.hls || {};
    const encoding = data.encoding || {}; const playback = data.playback || {};
    return {
      station: { name: toText(station.name), shortcode: toText(station.shortcode), description: toText(station.description), genre: toText(station.genre), url: toText(station.url) },
      hls: { mountName: toText(hls.mountName) },
      encoding: { bitrateKbps: toNumber(encoding.bitrateKbps, 192), sampleRate: toNumber(encoding.sampleRate, 44100), channels: toNumber(encoding.channels, 2), hlsSegmentSeconds: toNumber(encoding.hlsSegmentSeconds, 4) },
      playback: { shuffle: playback.shuffle === true, avoidRecent: toNumber(playback.avoidRecent, 20), horizonMinutes: toNumber(playback.horizonMinutes, 90), windowSegments: toNumber(playback.windowSegments, 6) },
      publicBaseUrl: toText(data.publicBaseUrl)
    };
  }

  async function loadSettings() {
    try {
      state.settings = normalizeSettings(await request('/settings')); renderSettingsForm(state.settings);
    } catch (error) {
      if (ui.settingsGroups && !ui.settingsGroups.children.length) ui.settingsGroups.appendChild(el('p', { class: 'empty', text: '读取设置失败，请检查服务端。' }));
    }
  }

  function renderSettingsForm(settings) {
    settingInputs = {}; ui.settingsGroups.textContent = '';
    SETTINGS_SCHEMA.forEach(function (group) {
      const grid = el('div', { class: 'fields' }); group.fields.forEach(function (field) { grid.appendChild(buildSettingField(field, settings)); });
      if (group.key === 'hls') grid.appendChild(buildM3u8Block());
      ui.settingsGroups.appendChild(el('article', { class: 'panel' }, [
        el('header', { class: 'panel__head' }, [el('h2', { class: 'eyebrow', text: group.title }), group.note ? el('span', { class: 'panel__hint', text: group.note }) : null]),
        grid
      ]));
    });
    Object.keys(settingInputs).forEach(function (path) { validateSetting(settingInputs[path]); }); updateM3u8Preview(); onSettingsChanged();
  }

  function buildSettingField(field, settings) {
    const original = getPath(settings, field.path); let control = null; let wrap = null;
    if (field.type === 'checkbox') {
      control = el('input', { type: 'checkbox' }); control.checked = original === true;
      wrap = el('div', { class: 'field field--full' }, [
        el('label', { class: 'switch' }, [control, el('span', { class: 'switch__track' }), el('span', { class: 'switch__label', text: field.label })]),
        field.hint ? el('span', { class: 'field__hint', text: field.hint }) : null
      ]);
    } else {
      if (field.type === 'select') {
        control = el('select', { class: 'input' });
        (field.options || []).forEach(function (option) { control.appendChild(el('option', { value: String(option[0]), text: option[1] })); });
        control.value = String(original);
      } else {
        control = el('input', {
          class: 'input' + (field.mono ? ' mono' : ''), type: field.type === 'number' ? 'number' : 'text',
          inputmode: field.type === 'number' ? 'numeric' : null, min: field.min === undefined ? null : field.min,
          max: field.max === undefined ? null : field.max, step: field.step === undefined ? null : field.step, autocomplete: 'off',
          spellcheck: 'false'
        });
        control.value = original === null || original === undefined ? '' : String(original);
      }
      wrap = el('label', { class: 'field' + (field.full ? ' field--full' : '') }, [
        el('span', { class: 'field__label', text: field.label }), control, field.hint ? el('span', { class: 'field__hint', text: field.hint }) : null,
        el('span', { class: 'field__error' })
      ]);
    }
    const entry = { field: field, control: control, wrap: wrap, error: '' }; settingInputs[field.path] = entry;
    const onChange = function () { validateSetting(entry); onSettingsChanged(); }; control.addEventListener('input', onChange);
    control.addEventListener('change', onChange); return wrap;
  }

  function buildM3u8Block() {
    const preview = el('code', { id: 'settings-m3u8-preview', text: '—' });
    return el('div', { class: 'field field--full' }, [
      el('span', { class: 'field__label', text: 'HLS 地址' }),
      el('div', { class: 'code-line' }, [el('span', { class: 'code-line__tag', text: '当前' }), el('code', { id: 'settings-m3u8-current', text: state.m3u8 || '—' })]),
      el('div', { class: 'code-line code-line--preview' }, [el('span', { class: 'code-line__tag', text: '预览' }), preview, iconButton('copy', '复制预览地址', function () { copyText(preview.textContent); })]),
      el('span', { class: 'field__hint', text: '「当前」来自服务端；「预览」随 shortcode / mountName / 对外基础地址实时变化，保存后才会生效。' })
    ]);
  }
  function readSettingValue(field, control) {
    if (field.type === 'checkbox') return control.checked === true;
    const raw = String(control.value === null || control.value === undefined ? '' : control.value).trim();
    if (field.type === 'number') return raw === '' ? null : Number(raw); if (field.type === 'select' && field.numeric) return Number(raw); return raw;
  }

  function validateSetting(entry) {
    const field = entry.field; const value = readSettingValue(field, entry.control); let message = '';
    if (field.type === 'number') {
      if (value === null || !Number.isFinite(value)) message = '请输入数字'; else if (!Number.isInteger(value)) message = '请输入整数';
      else if (value < field.min || value > field.max) message = '取值范围 ' + field.min + '–' + field.max;
    } else if (field.type === 'text') {
      if (field.pattern && !(value.length >= 1 && value.length <= 24 && NAME_PATTERN.test(value))) message = '仅允许小写字母、数字、下划线，1–24 位';
      else if (field.required && !value) message = '不能为空';
      else if (field.url && value && !isHttpUrl(value)) message = '请输入以 http:// 或 https:// 开头的地址';
    }
    entry.error = message; entry.control.classList.toggle('is-invalid', Boolean(message));
    entry.wrap.classList.toggle('is-invalid', Boolean(message)); const slot = entry.wrap.querySelector('.field__error');
    if (slot) slot.textContent = message; return !message;
  }
  function sameValue(a, b) {
    if (a === b) return true; if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-9;
    return String(a === null || a === undefined ? '' : a) === String(b === null || b === undefined ? '' : b);
  }
  /* 只提交改动过的字段：逐叶子比较，避免整表覆盖 */

  function collectSettingsPatch() {
    const patch = {}; let dirty = false; let invalid = false;
    Object.keys(settingInputs).forEach(function (path) {
      const entry = settingInputs[path]; if (entry.error) invalid = true; const value = readSettingValue(entry.field, entry.control);
      if (!sameValue(value, getPath(state.settings || {}, path))) { setPath(patch, path, value); dirty = true; }
    });
    return { patch: patch, dirty: dirty, invalid: invalid };
  }
  function settingValue(path) {
    const entry = settingInputs[path]; return entry ? readSettingValue(entry.field, entry.control) : getPath(state.settings || {}, path);
  }

  function updateM3u8Preview() {
    const preview = $('settings-m3u8-preview'); if (!preview) return; const shortcode = String(settingValue('station.shortcode') || 'main');
    const mount = String(settingValue('hls.mountName') || '');
    const base = String(settingValue('publicBaseUrl') || publicBase() || location.origin).replace(/\/+$/, '');
    preview.textContent = mount ? base + '/hls/' + shortcode + '/' + mount + '.m3u8' : '—';
  }
  function onSettingsChanged() {
    const result = collectSettingsPatch(); ui.btnSettingsSave.disabled = !result.dirty || result.invalid;
    ui.settingsState.textContent = result.invalid ? '有字段格式不正确' : result.dirty ? '有未保存的改动' : '已与服务端同步';
    ui.settingsState.className = 'savebar__state' + (result.invalid ? ' is-err' : result.dirty ? ' is-dirty' : ''); updateM3u8Preview();
  }

  async function saveSettings() {
    const result = collectSettingsPatch();
    if (result.invalid) { toast('请先修正标红的字段', 'warn'); return; }
    if (!result.dirty) { toast('没有改动', 'info'); return; }
    ui.btnSettingsSave.disabled = true; ui.settingsState.textContent = '保存中…';
    try {
      const data = await request('/settings', { method: 'PUT', body: result.patch });
      state.settings = normalizeSettings(data.settings || state.settings); renderSettingsForm(state.settings); toast('设置已保存', 'ok');
      await refreshSession();
    } catch (error) {
      onSettingsChanged();
    }
  }

  /* ------------------------------------------------------------- 11. 日志 */

  async function loadLogs() {
    if (!state.authed || state.busy.logs) return; state.busy.logs = true; state.logsAt = Date.now();
    try {
      const data = await request('/logs?limit=' + LOG_LIMIT, { silent: true }); state.logs = Array.isArray(data.items) ? data.items : [];
      state.logsFails = 0; renderLogs();
    } catch (error) {
      state.logsFails += 1; if (state.logsFails === 1 && error.status !== 401) toast(error.message, 'err');
    } finally {
      state.busy.logs = false;
    }
  }

  function renderLogs() {
    const list = ui.logsList; const items = state.logs; list.textContent = ''; ui.logsEmpty.hidden = items.length > 0;
    items.forEach(function (item) {
      const raw = String(item.level || 'info').toLowerCase(); const level = LEVEL_CLASS[raw] || 'info'; const ts = toMs(item.ts);
      list.appendChild(el('div', { class: 'log log--' + level, title: ts ? new Date(ts).toLocaleString() : '' }, [
        el('span', { class: 'log__ts', text: fmtClock(ts) }), el('span', { class: 'log__lvl', text: raw.slice(0, 7).toUpperCase() }),
        el('span', { class: 'log__msg', text: String(item.msg === undefined || item.msg === null ? '' : item.msg) })
      ]));
    });
  }

  /* ------------------------------------------------------------- 12. 启动 */
  function on(target, event, handler) {
    const node = typeof target === 'string' ? $(target) : target; if (node) node.addEventListener(event, handler);
  }

  function bindEvents() {
    on(ui.loginForm, 'submit', function (event) { event.preventDefault(); submitLogin(); }); on(ui.btnLogout, 'click', logout);
    on(ui.btnCopy, 'click', function () { copyText(state.m3u8); });
    on(ui.nav, 'click', function (event) {
      const button = event.target.closest ? event.target.closest('[data-view]') : null; if (button) showView(button.getAttribute('data-view'));
    });
    on(window, 'hashchange', function () {
      if (!state.authed) return; const name = (location.hash || '').replace('#', '');
      if (VIEWS.indexOf(name) >= 0 && name !== state.view) showView(name);
    });
    on(document, 'visibilitychange', function () {
      if (!state.authed || document.hidden) return;
      if (state.view === 'dashboard' && Date.now() - state.overviewAt >= OVERVIEW_INTERVAL) loadOverview(); if (state.view === 'logs') loadLogs();
    });
    /* 上传：点击选择 / 键盘 / 拖拽 */
    on(ui.drop, 'click', function (event) { if (event.target !== ui.fileInput) ui.fileInput.click(); });
    on(ui.drop, 'keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); ui.fileInput.click(); }
    });
    on(ui.fileInput, 'change', function () { pickFiles(ui.fileInput.files); ui.fileInput.value = ''; });
    ['dragenter', 'dragover'].forEach(function (name) {
      on(ui.drop, name, function (event) { event.preventDefault(); ui.drop.classList.add('is-over'); });
    });
    ['dragleave', 'dragend', 'drop'].forEach(function (name) {
      on(ui.drop, name, function (event) { event.preventDefault(); ui.drop.classList.remove('is-over'); });
    });
    on(ui.drop, 'drop', function (event) { pickFiles(event.dataTransfer ? event.dataTransfer.files : null); });
    on(ui.btnImport, 'click', importFolder); on(ui.btnUploadClear, 'click', clearUploads);
    /* 曲库：400ms 防抖搜索 + 状态筛选 + 分页 */
    on(ui.libQ, 'input', function () {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(function () {
        state.library.q = ui.libQ.value.trim(); state.library.offset = 0; loadLibrary();
      }, SEARCH_DEBOUNCE);
    });
    on(ui.libStatus, 'change', function () { state.library.status = ui.libStatus.value; state.library.offset = 0; loadLibrary(); });
    on(ui.btnLibRefresh, 'click', function () { loadLibrary(); });
    on(ui.libPrev, 'click', function () { state.library.offset = Math.max(0, state.library.offset - state.library.limit); loadLibrary(); });
    on(ui.libNext, 'click', function () { state.library.offset += state.library.limit; loadLibrary(); });
    on(ui.btnSchRefresh, 'click', function () { loadSchedule(); }); on(ui.btnSchRestart, 'click', restartSchedule);
    on(ui.settingsForm, 'submit', function (event) { event.preventDefault(); saveSettings(); });
    on(ui.btnSettingsReset, 'click', function () { loadSettings(); }); on(ui.btnLogsRefresh, 'click', function () { loadLogs(); });
  }

  async function boot() {
    cacheDom(); hydrateIcons(); bindEvents();
    try {
      if (await checkSession()) enterApp(); else showLogin('');
    } catch (error) {
      showLogin('无法连接管理服务，请确认 8081 端口的服务已经启动');
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
