#!/usr/bin/env bash
# 项目Git · 任意系统（Linux / macOS）内网启动脚本
# 用法：bash start.sh          （前台运行，Ctrl+C 停止）
#      bash start.sh --daemon  （后台运行，日志在 server.log，停止用 bash stop.sh）
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PG_WEB_PORT:-8787}"
HOST="${PG_WEB_HOST:-0.0.0.0}"

die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "没有找到 Node.js。请先安装 Node.js 24+（https://nodejs.org）"
MAJOR="$(node -e 'console.log(process.versions.node.split(".")[0])')"
[ "$MAJOR" -ge 24 ] || die "需要 Node.js 24+，当前是 $(node -v)。22.x 需要 --experimental-sqlite，建议直接装 24。"

if [ -f .env.local ]; then
  # shellcheck disable=SC1091
  set -a; . ./.env.local; set +a
else
  echo "首次运行：设置管理员账号（之后可用这个账号登录）"
  read -r -p "  管理员账号 [默认 0]：" ADMIN_USER
  ADMIN_USER="${ADMIN_USER:-0}"
  read -r -s -p "  管理员密码（至少 8 位）：" ADMIN_PASS; echo ""
  [ "${#ADMIN_PASS}" -ge 8 ] || die "密码至少 8 位"
  umask 077
  cat > .env.local <<EOF
PG_DATA_DIR=$(pwd)/data
PG_WEB_HOST=$HOST
PG_WEB_PORT=$PORT
PG_ROOT_EMAIL=$ADMIN_USER
PG_ROOT_PASSWORD=$ADMIN_PASS
EOF
  chmod 600 .env.local
  # shellcheck disable=SC1091
  set -a; . ./.env.local; set +a
fi

IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
[ -z "$IP" ] && IP="127.0.0.1"

if [ "${1:-}" = "--daemon" ]; then
  nohup node server/index.js >> server.log 2>&1 &
  echo "$!" > server.pid
  sleep 2
  echo "已后台启动（PID $(cat server.pid)），日志：server.log"
  echo "访问地址：http://$IP:$PORT"
  echo "停止：bash stop.sh"
  exit 0
fi

echo "=============================================="
echo "  访问地址：http://$IP:$PORT"
echo "  本机访问：http://127.0.0.1:$PORT"
echo "  数据目录：$PG_DATA_DIR"
echo "  Ctrl+C 停止"
echo "=============================================="
exec node server/index.js
