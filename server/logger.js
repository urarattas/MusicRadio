'use strict';

/**
 * 极简日志：同时写 stdout 和内存环形缓冲（管理端 /api/admin/logs 读取）。
 * 不记录密码、Cookie 等敏感内容。
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

const config = require('./config');
const threshold = LEVELS[config.logLevel] || LEVELS.info;

const buffer = [];
const MAX = 500;

function record(level, args) {
  const msg = args
    .map((a) => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');

  const entry = { ts: Date.now(), level, msg };
  buffer.push(entry);
  if (buffer.length > MAX) buffer.shift();

  if ((LEVELS[level] || 0) < threshold) return;
  const line = `[${new Date(entry.ts).toISOString()}] ${level.toUpperCase().padEnd(5)} ${msg}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

module.exports = {
  debug: (...args) => record('debug', args),
  info: (...args) => record('info', args),
  warn: (...args) => record('warn', args),
  error: (...args) => record('error', args),
  /** 最近 n 条，按时间正序返回 */
  items(limit = 200) {
    const n = Math.max(1, Math.min(MAX, Number(limit) || 200));
    return buffer.slice(-n);
  },
};
