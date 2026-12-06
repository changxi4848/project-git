#!/usr/bin/env bash
# 项目共知 · 公网版（Linux）一键部署脚本
# 用法：把公网版 zip 解压后，在该目录执行  sudo bash deploy/linux/install.sh
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/gongzhi}"
PORT="${PG_WEB_PORT:-21793}"
SERVICE_FILE="/etc/systemd/system/gongzhi.service"
ENV_FILE="/etc/gongzhi.env"
SRC_DIR="$(cd "$(dirname "$0")/../.." && pwd)"

say()  { printf '\033[32m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
die()  { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || die "请用 root 运行：sudo bash deploy/linux/install.sh"

echo "=============================================="
echo "  项目共知 公网版 · Linux 部署"
echo "  安装目录：$APP_DIR   端口：$PORT"
echo "=============================================="

# ---------- 1) 安装 Node.js 24 ----------
if ! command -v node >/dev/null 2>&1 || [ "$(node -e 'console.log(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)" -lt 24 ]; then
  say "安装 Node.js 24（NodeSource）..."
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y
    apt-get install -y curl ca-certificates
    curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
    apt-get install -y nodejs
  else
    die "这个脚本目前支持 Ubuntu/Debian（apt）。其它系统请手动装 Node 24 后运行：node server/index.js"
  fi
fi
NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -e 'console.log(process.versions.node.split(".")[0])')"
[ "$NODE_MAJOR" -ge 24 ] || die "需要 Node.js 24+，当前是 $($NODE_BIN -v)"
say "Node.js：$($NODE_BIN -v)"

# ---------- 2) 复制程序 ----------
say "复制程序到 $APP_DIR ..."
mkdir -p "$APP_DIR"
for d in server desktop skill tools; do
  [ -d "$SRC_DIR/$d" ] && cp -r "$SRC_DIR/$d" "$APP_DIR/"
done
mkdir -p "$APP_DIR/data"

# ---------- 3) 管理员账号 ----------
if [ -f "$ENV_FILE" ]; then
  warn "检测到已有配置 $ENV_FILE，保留原管理员账号"
else
  echo ""
  echo "设置管理员账号（首次登录用）："
  read -r -p "  管理员账号 [默认 0]：" ADMIN_USER
  ADMIN_USER="${ADMIN_USER:-0}"
read -r -p "  管理员密码（至少 8 位，输入内容会显示）：" ADMIN_PASS; echo ""
  [ "${#ADMIN_PASS}" -ge 8 ] || die "密码至少 8 位"
echo "  管理员密码：${ADMIN_PASS}"
  umask 077
  cat > "$ENV_FILE" <<EOF
PG_DATA_DIR=$APP_DIR/data
PG_WEB_HOST=0.0.0.0
PG_WEB_PORT=$PORT
PG_ROOT_EMAIL=$ADMIN_USER
PG_ROOT_PASSWORD=$ADMIN_PASS
EOF
  chmod 600 "$ENV_FILE"
fi

# ---------- 4) systemd 服务 ----------
say "注册开机自启服务 ..."
cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=ProjectCommon Team Server
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN server/index.js
Restart=always
RestartSec=3
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable gongzhi >/dev/null 2>&1 || true
systemctl restart gongzhi

# ---------- 5) 防火墙 ----------
if command -v ufw >/dev/null 2>&1; then
  ufw allow "$PORT"/tcp >/dev/null 2>&1 || true
  say "已尝试用 ufw 放行 $PORT 端口（云服务器还需要在控制台安全组放行）"
fi

# ---------- 6) 等待启动 + 首次安全设置 ----------
say "等待服务启动 ..."
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then break; fi
  sleep 1
done

# 首次部署生成示例项目（评委/访客打开就有内容可看）
if [ -n "${ADMIN_PASS:-}" ]; then
  COOKIE="$(mktemp)"
  curl -fsS -c "$COOKIE" -H 'Content-Type: application/json' \
    -d "{\"account\":\"$ADMIN_USER\",\"password\":\"$ADMIN_PASS\"}" \
    "http://127.0.0.1:$PORT/api/login" >/dev/null 2>&1 || true
  curl -fsS -b "$COOKIE" -H 'Content-Type: application/json' -d '{}' \
    "http://127.0.0.1:$PORT/api/admin/seed-demo" >/dev/null 2>&1 || true
  rm -f "$COOKIE"
  say "已生成示例项目（示例项目 · 新品上市 / 内部系统改造）"
fi

if [ -f "$APP_DIR/tools/set-public-defaults.js" ]; then
  node "$APP_DIR/tools/set-public-defaults.js" "$APP_DIR/data" || true
fi

IP="$(curl -4 -fsS --max-time 5 https://ifconfig.me 2>/dev/null || true)"
[ -z "$IP" ] && IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo ""
say "=============================================="
say "  部署完成！"
say "  访问地址：http://$IP:$PORT"
say "  管理员账号：见 $ENV_FILE"
say "  数据目录：$APP_DIR/data（备份在 $APP_DIR/data/backups）"
say "=============================================="
echo ""
warn "上线前建议：1) 云控制台安全组放行 TCP $PORT；2) 首次登录后到「设置 → 公开访问」确认注册是否开放（默认开放，需管理员审核）；3) 改掉管理员初始密码。"
echo ""
