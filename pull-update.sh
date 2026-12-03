#!/bin/bash
set -euo pipefail

PROJECT_DIR=/opt/jiangysbot
REPOSITORY_URL=https://github.com/Jiangys-Crz/jiangysbot-public.git
COMPOSE=(sudo docker compose -f compose.cloud.yaml)
BACKUP_DIR="$PROJECT_DIR/backups"
BACKUP_PREFIX=jiangysbot-data
services_stopped=false

restart_on_failure() {
  local exit_code=$?
  if [ "$services_stopped" = true ]; then
    echo "⚠️ 更新未完成，正在尝试启动服务。"
    "${COMPOSE[@]}" up -d || true
  fi
  exit "$exit_code"
}
trap restart_on_failure EXIT

cd "$PROJECT_DIR"

if git ls-files --error-unmatch app/qrcode.png >/dev/null 2>&1 && [ -f app/qrcode.png ]; then
  echo "===== 迁移旧版 NapCat 二维码缓存 ====="
  sudo mkdir -p napcat/cache
  sudo cp -a app/qrcode.png napcat/cache/qrcode.png
  git restore --worktree app/qrcode.png
fi

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "❌ 检测到已跟踪文件存在未提交修改；为避免覆盖，已取消更新。"
  git status --short
  exit 1
fi

echo "===== 设置 GitHub 更新源 ====="
git remote set-url origin "$REPOSITORY_URL"

echo "===== 停止服务并创建可恢复备份 ====="
"${COMPOSE[@]}" stop
services_stopped=true
sudo mkdir -p "$BACKUP_DIR"
backup_paths=()
for path in data napcat; do
  [ -e "$path" ] && backup_paths+=("$path")
done
if [ "${#backup_paths[@]}" -eq 0 ]; then
  echo "❌ 未找到可备份的数据目录，已取消更新。"
  exit 1
fi
stamp=$(date +%Y%m%d-%H%M%S)
backup_file="$BACKUP_DIR/$BACKUP_PREFIX-$stamp.tar.gz"
backup_temp="$BACKUP_DIR/.$BACKUP_PREFIX-$stamp.tmp"
sudo tar --create --gzip --file="$backup_temp" --directory="$PROJECT_DIR" "${backup_paths[@]}"
sudo tar --list --gzip --file="$backup_temp" >/dev/null
sudo mv "$backup_temp" "$backup_file"
echo "✅ 备份完成：$backup_file"

echo "===== 清理 7 天前的旧备份 ====="
sudo find "$BACKUP_DIR" -maxdepth 1 -type f -name "$BACKUP_PREFIX-*.tar.gz" ! -newermt '7 days ago' -print -delete

echo "===== 拉取 GitHub 最新代码 ====="
git fetch origin main
git merge --ff-only origin/main

echo "===== 校正业务数据目录权限 ====="
sudo mkdir -p data
sudo chown -R 1000:1000 data

echo "===== 重新构建JiangysBot镜像 ====="
"${COMPOSE[@]}" build jiangysbot

echo "===== 启动 JiangysBot ====="
"${COMPOSE[@]}" up -d
services_stopped=false
trap - EXIT

# 旧容器可能还在运行，例如先更新代码再运行本脚本。只停止同一项目的旧服务。
project=$(sudo docker inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' jiangysbot)
if [ -n "$project" ]; then
  legacy_container=$(sudo docker ps --quiet \
    --filter 'name=^/napcat$' \
    --filter 'label=com.docker.compose.service=napcat' \
    --filter "label=com.docker.compose.project=$project")
  if [ -n "$legacy_container" ]; then
    echo "===== 停止旧版 NapCat 服务 ====="
    sudo docker stop "$legacy_container"
  fi
fi

echo "✅ 更新完成，业务数据已备份并完整保留"
