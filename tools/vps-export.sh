#!/usr/bin/env bash
# New API 数据导出脚本（在 VPS 上运行）
#
# 用法：
#   bash vps-export.sh              # 只探测，不改任何东西
#   bash vps-export.sh --export     # 探测 + 导出（SQLite 会短暂停容器约 5 秒）
#
# 产物：/tmp/newapi-backup-<时间>.tar.gz
set -uo pipefail

MODE="probe"
[ "${1:-}" = "--export" ] && MODE="export"

STAMP=$(date +%Y%m%d-%H%M)
WORK="/tmp/newapi-backup-${STAMP}"
CONTAINER=""
DB_KIND="unknown"
DB_PATH=""

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

say "1. 找 New API 进程 / 容器"
if command -v docker >/dev/null 2>&1; then
  CONTAINER=$(docker ps --format '{{.Names}}\t{{.Image}}' 2>/dev/null \
    | grep -Ei 'new-?api|one-?api' | head -1 | cut -f1)
  if [ -n "$CONTAINER" ]; then
    echo "容器: $CONTAINER"
    docker ps --filter "name=$CONTAINER" --format '  镜像: {{.Image}}  状态: {{.Status}}'
  fi
fi
if [ -z "$CONTAINER" ]; then
  PID=$(pgrep -f 'new-api|one-api' | head -1 || true)
  if [ -n "$PID" ]; then
    echo "裸进程 PID: $PID"
    echo "启动命令: $(tr '\0' ' ' < /proc/$PID/cmdline 2>/dev/null | cut -c1-160)"
    echo "工作目录: $(readlink -f /proc/$PID/cwd 2>/dev/null)"
  else
    echo "未发现 docker 容器，也未发现 new-api 进程。"
  fi
fi

say "2. 判断数据库类型"
if [ -n "$CONTAINER" ]; then
  DSN=$(docker exec "$CONTAINER" sh -c 'env | grep -E "^SQL_DSN=.*" || true' 2>/dev/null | head -1)
  echo "SQL_DSN: ${DSN:-（未设置 → 使用内置 SQLite）}"
  [ -n "$DSN" ] && DB_KIND="external"
  MOUNTS=$(docker inspect "$CONTAINER" --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}' 2>/dev/null)
  [ -n "$MOUNTS" ] && { echo "挂载:"; echo "$MOUNTS"; }
else
  DSN=$(grep -hoE '^SQL_DSN=.*' /proc/$PID/environ 2>/dev/null | tr '\0' '\n' | head -1 || true)
  [ -n "${DSN:-}" ] && { echo "$DSN"; DB_KIND="external"; }
fi

if [ "$DB_KIND" != "external" ]; then
  if [ -n "$CONTAINER" ]; then
    DB_PATH=$(docker exec "$CONTAINER" sh -c 'ls -1 /data/*.db 2>/dev/null | head -1' 2>/dev/null || true)
  else
    DB_PATH=$(find / -maxdepth 6 -name 'one-api.db' -not -path '*/proc/*' 2>/dev/null | head -1)
  fi
  [ -n "$DB_PATH" ] && { echo "SQLite 文件: $DB_PATH"; DB_KIND="sqlite"; } || echo "未找到 one-api.db"
fi

say "3. 版本信息"
PORT=$( [ -n "$CONTAINER" ] && docker port "$CONTAINER" 2>/dev/null | head -1 | sed 's/.*://' || echo 3000 )
if command -v curl >/dev/null 2>&1; then
  VER=$(curl -s -m 5 "http://127.0.0.1:${PORT}/api/status" 2>/dev/null | grep -oE '"version":"[^"]*"' | head -1)
  echo "API /api/status -> ${VER:-取不到（可能端口不是 ${PORT}）}"
fi
[ -n "$CONTAINER" ] && echo "镜像标签: $(docker inspect "$CONTAINER" --format '{{.Config.Image}}')"

if [ "$MODE" != "export" ]; then
  say "探测完成（未改动任何东西）"
  echo "确认无误后再次执行： bash $0 --export"
  exit 0
fi

say "4. 导出"
mkdir -p "$WORK"
if [ "$DB_KIND" = "sqlite" ]; then
  echo "SQLite 直接拷贝。为保证一致性，会短暂停止容器（约 5 秒）。"
  if [ -n "$CONTAINER" ]; then
    docker stop "$CONTAINER" >/dev/null && echo "  已停止 $CONTAINER"
    docker cp "$CONTAINER:$DB_PATH" "$WORK/one-api.db" && echo "  已导出 one-api.db"
    docker start "$CONTAINER" >/dev/null && echo "  已重新启动"
  else
    cp -f "$DB_PATH" "$WORK/one-api.db" && echo "  已复制 $DB_PATH"
    for ext in -wal -shm; do [ -f "${DB_PATH}${ext}" ] && cp -f "${DB_PATH}${ext}" "$WORK/one-api.db${ext}"; done
  fi
elif [ "$DB_KIND" = "external" ]; then
  echo "外部数据库，请按类型执行："
  echo "  MySQL : mysqldump -u<user> -p<pwd> --single-transaction <dbname> > $WORK/newapi.sql"
  echo "  PG    : pg_dump -U <user> -d <dbname> > $WORK/newapi.sql"
  exit 1
else
  echo "没定位到数据库，无法导出。请把上面探测输出发给助手。"
  exit 1
fi

tar czf "${WORK}.tar.gz" -C "$WORK" . && echo "已打包: ${WORK}.tar.gz  ($(du -h "${WORK}.tar.gz" | cut -f1))"
say "下一步：把下面这个文件下载到本地"
echo "  scp root@<VPS_IP>:${WORK}.tar.gz D:/云服务器备份/vps-backup/"
