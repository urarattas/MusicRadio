# 初始化 Git 仓库并提交（幂等，可反复执行）
#
#   powershell -ExecutionPolicy Bypass -File .\scripts\init-git.ps1
#   powershell -ExecutionPolicy Bypass -File .\scripts\init-git.ps1 -Message "feat: 自定义提交信息"

param(
  [string]$Message = "feat: 自建 24/7 HLS 音乐电台（播放器 + 管理控制台 + Docker）"
)

$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")

if (-not (Test-Path ".git")) {
  git init -b main 2>$null
  if ($LASTEXITCODE -ne 0) { git init | Out-Null }
  Write-Host "已初始化仓库 (.git)"
}

git add -A

$staged = git diff --cached --name-only
if ([string]::IsNullOrWhiteSpace(($staged -join ""))) {
  Write-Host "没有需要提交的改动。"
  git log --oneline -n 3
  exit 0
}

$name = (git config user.name 2>$null)
$email = (git config user.email 2>$null)
if ([string]::IsNullOrWhiteSpace($name)) { $name = "MusicRadio" }
if ([string]::IsNullOrWhiteSpace($email)) { $email = "musicradio@localhost" }

git -c "user.name=$name" -c "user.email=$email" commit -m $Message

Write-Host ""
git log --oneline -n 3
