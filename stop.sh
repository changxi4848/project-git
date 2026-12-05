#!/usr/bin/env bash
# 停止 start.sh --daemon 启动的后台服务
set -euo pipefail
cd "$(dirname "$0")"
if [ -f server.pid ]; then
  PID="$(cat server.pid)"
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    echo "已停止 PID $PID"
  else
    echo "进程 $PID 已经不在了"
  fi
  rm -f server.pid
else
  echo "没有找到 server.pid；如果是前台运行，直接 Ctrl+C"
fi
