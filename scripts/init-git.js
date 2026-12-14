#!/usr/bin/env node
'use strict';

/**
 * 跨平台初始化仓库并提交（Windows / macOS / Linux 都能跑，不依赖 bash）。
 *
 *   node scripts/init-git.js
 *   node scripts/init-git.js "feat: 自定义提交信息"
 *
 * 幂等：仓库已存在时只做 add + commit。
 */

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_MESSAGE = 'feat: 自建 24/7 HLS 音乐电台（播放器 + 管理控制台 + Docker）';

function git(args) {
  const run = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return {
    code: run.status === null ? 1 : run.status,
    out: (run.stdout || '').trim(),
    err: (run.stderr || '').trim(),
    error: run.error,
  };
}

function main() {
  const message = process.argv.slice(2).join(' ').trim() || DEFAULT_MESSAGE;

  const version = git(['--version']);
  if (version.code !== 0) {
    console.error('找不到 git 命令，请先安装 Git 并确保在 PATH 中。');
    if (version.error) console.error(version.error.message);
    process.exit(1);
  }
  console.log(version.out);

  const inside = git(['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0) {
    let init = git(['init', '-b', 'main']);
    if (init.code !== 0) {
      init = git(['init']);
      if (init.code !== 0) {
        console.error('git init 失败：', init.err);
        process.exit(1);
      }
      git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
    }
    console.log('已初始化仓库 .git（分支 main）');
  }

  const add = git(['add', '-A']);
  if (add.code !== 0) {
    console.error('git add 失败：', add.err);
    process.exit(1);
  }

  const staged = git(['diff', '--cached', '--name-only']);
  if (!staged.out) {
    console.log('没有需要提交的改动。');
    const log = git(['log', '--oneline', '-n', '3']);
    if (log.out) console.log(log.out);
    return;
  }

  const files = staged.out.split('\n').length;
  const name = git(['config', 'user.name']).out || 'MusicRadio';
  const email = git(['config', 'user.email']).out || 'musicradio@localhost';

  const commit = git(['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-m', message]);
  if (commit.code !== 0) {
    console.error('git commit 失败：', commit.err || commit.out);
    process.exit(1);
  }

  console.log(`已提交 ${files} 个文件（user.name=${name}）`);
  console.log(git(['log', '--oneline', '-n', '3']).out);

  const residue = git(['status', '--short']);
  console.log(residue.out ? `\n仍有未提交改动：\n${residue.out}` : '\n工作区干净。');
}

main();
