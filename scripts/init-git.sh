#!/usr/bin/env bash
# 初始化 Git 仓库并提交（幂等，可反复执行）
#
#   ./scripts/init-git.sh
#   ./scripts/init-git.sh "feat: 自定义提交信息"
#
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -d .git ]; then
  git init -b main >/dev/null 2>&1 || {
    git init >/dev/null
    git symbolic-ref HEAD refs/heads/main 2>/dev/null || true
  }
  echo "已初始化仓库 (.git)"
fi

git add -A

if git diff --cached --quiet; then
  echo "没有需要提交的改动。"
  git log --oneline -n 3 || true
  exit 0
fi

NAME="$(git config user.name 2>/dev/null || true)"
EMAIL="$(git config user.email 2>/dev/null || true)"
MESSAGE="${1:-feat: 自建 24/7 HLS 音乐电台（播放器 + 管理控制台 + Docker）}"

git \
  -c "user.name=${NAME:-MusicRadio}" \
  -c "user.email=${EMAIL:-musicradio@localhost}" \
  commit -m "$MESSAGE"

echo
git log --oneline -n 3
