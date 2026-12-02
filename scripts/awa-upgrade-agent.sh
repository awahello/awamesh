#!/bin/sh
# awamesh 升级代理 —— 装一次，之后网页上「一键升级 / 自动升级」就能直接生效。
#
#   curl -fsSL -o /tmp/awa-upgrade-agent.sh https://raw.githubusercontent.com/awahello/awamesh/main/scripts/awa-upgrade-agent.sh && sh /tmp/awa-upgrade-agent.sh --dir /opt/awamesh
#
# 先落盘再跑：curl | sh 一旦连接被掐断，sh 会在半行处报 Unterminated quoted string，
# 看着像执行完了，其实后半段（systemd 单元）根本没写。
#
# 它做三件事：
#   1. 把 /usr/local/bin/awa-upgrade-agent 写进去（真正的执行体）
#   2. 装 systemd timer，每 60 秒看一次 <dir>/data/upgrade.request
#   3. touch <dir>/data/.upgrade-agent 作为「已就绪」标记，网页据此解锁「一键升级」按钮
#
# 为什么不在容器里直接升级：容器不能重建自己，而把 /var/run/docker.sock 挂进容器
# 等于把宿主 root 交给它。所以升级动作留在宿主，容器只负责写一个请求文件。
set -u

DIR=/opt/awamesh
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

if [ ! -f "$DIR/docker-compose.yml" ] && [ ! -f "$DIR/compose.yml" ]; then
  echo "✗ 找不到 $DIR/docker-compose.yml —— 用 --dir 指定 awamesh 部署目录" >&2
  exit 1
fi
command -v docker >/dev/null 2>&1 || { echo "✗ 宿主机没有 docker" >&2; exit 1; }
command -v systemctl >/dev/null 2>&1 || { echo "✗ 需要 systemd" >&2; exit 1; }

# ---------- 1. 执行体 ----------
cat > /usr/local/bin/awa-upgrade-agent <<AGENT
#!/bin/sh
set -u
DIR="$DIR"
REQ="\$DIR/data/upgrade.request"
LOG="\$DIR/data/upgrade.log"

[ -f "\$REQ" ] || exit 0

# 用 mkdir 当锁，不依赖 flock（最小化 Debian 上不一定有）
LOCK=/tmp/awa-upgrade.lock.d
mkdir "\$LOCK" 2>/dev/null || exit 0
trap 'rmdir "\$LOCK" 2>/dev/null' EXIT

mv "\$REQ" "\$REQ.running" 2>/dev/null || exit 0
BY=\$(sed -n 's/.*"by":"\([a-z]*\)".*/\1/p' "\$REQ.running" 2>/dev/null)

{
  echo "[\$(date '+%F %T')] 开始升级（触发：\${BY:-manual}）"
  cd "\$DIR" || exit 1
  if [ ! -f ./upgrade.sh ]; then
    echo "  本地没有 upgrade.sh，从 GitHub 取一份"
    curl -fsSL https://raw.githubusercontent.com/awahello/awamesh/main/upgrade.sh -o ./upgrade.sh 2>&1
  fi
  sh ./upgrade.sh --dir "\$DIR"
  echo "[\$(date '+%F %T')] 结束，退出码 \$?"
} >>"\$LOG" 2>&1

# 只留最近 200 行，别把 /data 撑爆
tail -n 200 "\$LOG" >"\$LOG.tmp" 2>/dev/null && mv "\$LOG.tmp" "\$LOG"
rm -f "\$REQ.running"
AGENT
chmod +x /usr/local/bin/awa-upgrade-agent

# ---------- 2. systemd ----------
[ -d /etc/systemd/system ] || { echo "✗ 没有 /etc/systemd/system，这不是 systemd 系统" >&2; exit 1; }

cat > /etc/systemd/system/awa-upgrade.service <<'EOF'
[Unit]
Description=awamesh 升级代理（执行 data/upgrade.request）
After=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/awa-upgrade-agent
EOF

cat > /etc/systemd/system/awa-upgrade.timer <<'EOF'
[Unit]
Description=每分钟检查 awamesh 升级请求

[Timer]
OnBootSec=90s
OnUnitActiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now awa-upgrade.timer

# ---------- 3. 就绪标记 ----------
mkdir -p "$DIR/data" 2>/dev/null || true
touch "$DIR/data/.upgrade-agent"

echo "✓ 升级代理已安装"
echo "  · 每 60 秒检查 $DIR/data/upgrade.request"
echo "  · 执行日志：$DIR/data/upgrade.log"
echo "  · 现在可以回网页点「一键升级」了"
echo
echo "验证：systemctl list-timers awa-upgrade.timer"
