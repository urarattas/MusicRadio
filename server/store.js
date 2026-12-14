'use strict';

/**
 * JSON 数据库。数据量在「几千首歌 + 几天排期」量级，单文件足够，
 * 好处是零依赖、可直接备份/迁移。写入策略：内存态 + 150ms 合并 + 原子替换。
 */

const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const logger = require('./logger');

const DB_PATH = path.join(config.dirs.data, 'db.json');

function defaultSettings() {
  return {
    station: {
      name: 'My Radio',
      shortcode: 'main',
      description: '24/7 live music, always on air',
      genre: '',
      url: '',
    },
    hls: { mountName: 'aac_hifi' },
    encoding: {
      bitrateKbps: 192,
      sampleRate: 44100,
      channels: 2,
      hlsSegmentSeconds: 4,
    },
    playback: {
      shuffle: true,
      avoidRecent: 20,
      horizonMinutes: 90,
      windowSegments: 6,
    },
    publicBaseUrl: '',
  };
}

function defaultDb() {
  return {
    version: 1,
    createdAt: Date.now(),
    settings: defaultSettings(),
    tracks: [],
    schedule: [],
    nextSeq: 0,
    nextShId: 1,
  };
}

/** 递归补齐缺失字段（新版本加的配置项自动出现） */
function fillDefaults(target, defaults) {
  for (const [key, value] of Object.entries(defaults)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) target[key] = {};
      fillDefaults(target[key], value);
    } else if (target[key] === undefined) {
      target[key] = value;
    }
  }
  return target;
}

function load() {
  let db;
  if (fs.existsSync(DB_PATH)) {
    try {
      db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    } catch (err) {
      const backup = `${DB_PATH}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(DB_PATH, backup);
      } catch {
        /* 备份失败也必须继续启动 */
      }
      logger.error(`db.json 解析失败，已备份到 ${backup}：${err.message}`);
      db = defaultDb();
    }
  } else {
    db = defaultDb();
  }

  const base = defaultDb();
  for (const key of ['version', 'createdAt']) {
    if (db[key] === undefined) db[key] = base[key];
  }
  db.settings = fillDefaults(db.settings && typeof db.settings === 'object' ? db.settings : {}, base.settings);
  if (!Array.isArray(db.tracks)) db.tracks = [];
  if (!Array.isArray(db.schedule)) db.schedule = [];
  if (!Number.isFinite(db.nextSeq)) db.nextSeq = 0;
  if (!Number.isFinite(db.nextShId)) db.nextShId = 1;
  return db;
}

const db = load();

let timer = null;
let dirty = false;

function writeNow() {
  if (!dirty) return;
  dirty = false;
  const tmp = `${DB_PATH}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_PATH);
  } catch (err) {
    dirty = true;
    logger.error('写入 db.json 失败：', err.message);
  }
}

/** 合并写：高频变更（编码进度）不会把磁盘打爆 */
function save() {
  dirty = true;
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    writeNow();
  }, 150);
  if (timer.unref) timer.unref();
}

function saveNow() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  dirty = true;
  writeNow();
}

process.on('exit', () => {
  try {
    saveNow();
  } catch {
    /* ignore */
  }
});

module.exports = {
  db,
  save,
  saveNow,
  saveSync: saveNow,
  defaultSettings,
  DB_PATH,
};
