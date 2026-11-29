#!/bin/sh
# awamesh 对端同步脚本安装器（不动 WireGuard 接口，只补定时任务）
set -u
SERVER="http://127.0.0.1:18900"
TOKEN="$(cat /etc/wireguard/awa.token 2>/dev/null || true)"
[ -n "$TOKEN" ] || { echo "找不到 /etc/wireguard/awa.token：这台不是 awamesh 节点，或凭据已被清掉" >&2; exit 1; }

BINDIR=/usr/local/bin
[ -d "$BINDIR" ] || { mkdir -p "$BINDIR" 2>/dev/null || true; }
[ -d "$BINDIR" ] || BINDIR=/usr/bin
[ -d "$BINDIR" ] || BINDIR=/tmp

cat > "$BINDIR/awa-peers" <<'PEERS'
#!/bin/sh
# awamesh 节点同步脚本（OpenWrt / Debian / Alpine / 群晖都跑这一份）
# 只用最基础的 sh 语法，所有外部命令都做存在性探测
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"

SERVER="@@SERVER@@"
IFACE="awa0"
[ -f /etc/wireguard/awa.iface ] && IFACE="$(cat /etc/wireguard/awa.iface)"
TOKEN="$(cat /etc/wireguard/awa.token 2>/dev/null)" || exit 0
[ -n "$TOKEN" ] || exit 0

WG="$(command -v wg 2>/dev/null || echo wg)"
IPBIN="$(command -v ip 2>/dev/null || echo ip)"
CURL="$(command -v curl 2>/dev/null || true)"
WGET="$(command -v wget 2>/dev/null || true)"

# ---- 统一的 HTTP 封装：curl 优先，缺失就用 busybox wget ----
http_get() {
  if [ -n "$CURL" ]; then "$CURL" -fsS -H "Authorization: Bearer $TOKEN" "$1"
  elif [ -n "$WGET" ]; then "$WGET" -q -O - --header="Authorization: Bearer $TOKEN" "$1"
  fi
}
http_post() {
  if [ -n "$CURL" ]; then
    "$CURL" -fsS -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d "$2" "$1"
  elif [ -n "$WGET" ]; then
    "$WGET" -q -O - --header="Authorization: Bearer $TOKEN" --header="Content-Type: application/json" --post-data="$2" "$1"
  fi
}
http_code_get() {   # 返回 http 状态码，内容写到 $2
  if [ -n "$CURL" ]; then
    "$CURL" -sS -o "$2" -w '%{http_code}' --max-time 10 -H "Authorization: Bearer $TOKEN" "$1" 2>/dev/null || echo 000
  elif [ -n "$WGET" ]; then
    if "$WGET" -q -O "$2" --header="Authorization: Bearer $TOKEN" --timeout=10 "$1" 2>/dev/null; then echo 200; else echo 000; fi
  else
    echo 000
  fi
}

# 公网地址：优先 ipify，其次 ifconfig.me，都是可选项
PUBIP=""
if [ -n "$CURL" ]; then
  PUBIP="$("$CURL" -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || "$CURL" -4 -fsS --max-time 5 https://ifconfig.me 2>/dev/null || true)"
  [ -n "$PUBIP" ] || PUBIP="$("$CURL" -fsS --max-time 5 https://ifconfig.me 2>/dev/null || true)"
elif [ -n "$WGET" ]; then
  PUBIP="$("$WGET" -q -O - --timeout=5 -4 https://api.ipify.org 2>/dev/null || true)"
fi

TSIP="$(tailscale ip -4 2>/dev/null | head -1 || true)"

# 内网网段：本机地址推导（排除 mesh、链路本地、容器网桥、wg/tun）
LAN="$("$IPBIN" -4 -o addr show scope global 2>/dev/null \
  | awk '$2 !~ /^(wg|tun|tailscale|docker|veth|cni|virbr|lo)/ {print $4}' \
  | grep -v '^10\.88\.' | grep -v '^169\.254\.' | tr '\n' ',' | sed 's/,$//' || true)"
LANIP="$("$IPBIN" -4 -o addr show scope global 2>/dev/null \
  | awk '$2 !~ /^(wg|tun|tailscale|docker|veth|cni|virbr|lo)/ {split($4,a,"/"); if (a[1] !~ /^10\.88\./ && a[1] !~ /^169\.254\./) printf "%s,", a[1]}' \
  | sed 's/,$//' || true)"

PORT="$("$WG" show "$IFACE" listen-port 2>/dev/null || echo 51820)"
# 监听端口（ss 优先，OpenWrt 用 netstat）
LPORTS="$( (ss -lnt 2>/dev/null || netstat -lnt 2>/dev/null) | awk 'NR>1 {n=split($4,a,":"); if (a[n] ~ /^[0-9]+$/) print a[n]}' | sort -un | grep -v -x -e 51820 -e "$PORT" | tr '\n' ',' | sed 's/,$//' || true)"

# 测到各入口的 RTT（控制台 + 各中继借出的入口），用于择优
HUBS="$(http_get "$SERVER/api/join/hubs?format=shell" 2>/dev/null || true)"
RTTS=""
# 每个对端的握手健康：180 秒内有握手就算通；用于「逐对决定直连还是走控制台」
PH=""
for P in $(wg show "$IFACE" peers 2>/dev/null); do
  HS="$(wg show "$IFACE" latest-handshakes 2>/dev/null | awk -v k="$P" '$1==k {print $2}')"
  NOWS="$(date +%s)"
  if [ -n "$HS" ] && [ "$HS" -gt 0 ] && [ $((NOWS - HS)) -lt 180 ]; then
    PH="$PH\"$P\":1,"
  else
    PH="$PH\"$P\":0,"
  fi
done
PH="{$(printf '%s' "$PH" | sed 's/,$//')}"
if [ -n "$HUBS" ]; then
  while read -r HID HEP; do
    [ -z "$HID" ] && continue
    HIP="$(printf '%s' "$HEP" | cut -d: -f1)"
    HT="$(ping -c 1 -W 1 "$HIP" 2>/dev/null | grep -o 'time=[0-9.]*' | head -1 | cut -d= -f2)"
    [ -n "$HT" ] || HT=0
    RTTS="$RTTS$HID:$HT,"
  done <<EOF
$HUBS
EOF
  RTTS="$(printf '%s' "$RTTS" | sed 's/,$//')"
fi

# 没有公网 IP 也照常上报：endpoint 留空，控制台会用握手源地址自动学
EP=""
if [ -n "$PUBIP" ]; then EP="$PUBIP:$PORT"; fi
  http_post "$SERVER/api/join/hit" "{\"endpoint\":\"$EP\",\"ts\":\"$TSIP\",\"lan\":\"$LAN\",\"lanip\":\"$LANIP\",\"ports\":\"$LPORTS\",\"hubRtt\":\"$RTTS\"}" >/dev/null 2>&1 || true
# (hit end)
  printf '%s' "$PH" > /tmp/awa.ph.json 2>/dev/null || true
  if [ -s /tmp/awa.ph.json ]; then
    if [ -n "$CURL" ]; then
      "$CURL" -fsS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @/tmp/awa.ph.json "$SERVER/api/join/health" >/dev/null 2>&1 || true
    elif [ -n "$WGET" ]; then
      "$WGET" -q -O - --header="Authorization: Bearer $TOKEN" --header="Content-Type: application/json" --post-file=/tmp/awa.ph.json "$SERVER/api/join/health" >/dev/null 2>&1 || true
    fi
  fi

CODE="$(http_code_get "$SERVER/api/join/state?format=shell" /tmp/awa.state)"
case "$CODE" in
  200) ;;
  401|403)
# 连续 3 次 401 才自毁，避免一次抖动/网关错误把已接入的节点清掉
    C="$(cat /tmp/awa.401 2>/dev/null || echo 0)"
    C=$((C + 1)); echo "$C" > /tmp/awa.401
    if [ "$C" -lt 3 ]; then echo "awamesh: 凭据校验失败（第 $C 次），暂不清理" >&2; exit 0; fi
    echo "awamesh: 凭据已失效（设备被删除或吊销），正在清理本机配置" >&2
    command -v wg-quick >/dev/null 2>&1 && wg-quick down "$IFACE" >/dev/null 2>&1 || true
    "$IPBIN" link del "$IFACE" >/dev/null 2>&1 || true
    rm -f "/etc/wireguard/$IFACE.conf" /etc/wireguard/awa.token /etc/wireguard/awa.iface
    if command -v systemctl >/dev/null 2>&1; then
      systemctl disable --now awa-peers.timer >/dev/null 2>&1 || true
      rm -f /etc/systemd/system/awa-peers.timer /etc/systemd/system/awa-peers.service
      systemctl daemon-reload >/dev/null 2>&1 || true
    fi
    if [ -f /etc/init.d/awa-peers ]; then
      /etc/init.d/awa-peers disable >/dev/null 2>&1 || true
      /etc/init.d/awa-peers stop >/dev/null 2>&1 || true
      rm -f /etc/init.d/awa-peers
    fi
    crontab -l 2>/dev/null | grep -v awa-peers | crontab - 2>/dev/null || true
    rm -f /usr/local/bin/awa-peers
    exit 0
    ;;
  *) exit 0 ;;
esac

sh /tmp/awa.state >/dev/null 2>&1 || true

# 顺手领一个「代扫」任务：控制台到不了的内网，让本机自己扫（如 /24 或全端口）
SCANSH="$(http_get "$SERVER/api/join/scan" 2>/dev/null || true)"
case "$SCANSH" in
  *'#!/bin/sh'*) printf '%s' "$SCANSH" > /tmp/awa-scan.sh; sh /tmp/awa-scan.sh >/dev/null 2>&1 || true ;;

# 领取运维任务（一键安装等）
TASKSH="$(http_get "$SERVER/api/join/task" 2>/dev/null || true)"
case "$TASKSH" in
  *'#!/bin/sh'*)
    printf '%s' "$TASKSH" > /tmp/awa-task.sh
    TID="$(sed -n 's/^# awamesh-task: //p' /tmp/awa-task.sh | head -1)"
    OUT="$(sh /tmp/awa-task.sh 2>&1 | tail -40)"
    if [ -n "$TID" ]; then
      SAFE="$(printf '%s' "$OUT" | sed 's/[\\"|]/ /g' | tr '\n' ';')"
      http_post "$SERVER/api/join/task-result" "{\"id\":\"$TID\",\"output\":\"$SAFE\"}" >/dev/null 2>&1 || true
    fi
    ;;
esac
esac
PEERS

# 占位符替换（用这里已知的 SERVER）
if sed --version >/dev/null 2>&1; then
  sed -i "s#@@SERVER@@#$SERVER#g" "$BINDIR/awa-peers"
else
  sed "s#@@SERVER@@#$SERVER#g" "$BINDIR/awa-peers" > "$BINDIR/awa-peers.tmp" && mv "$BINDIR/awa-peers.tmp" "$BINDIR/awa-peers"
fi
chmod +x "$BINDIR/awa-peers"

echo "  ✓ 已写入 $BINDIR/awa-peers"

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  cat >/etc/systemd/system/awa-peers.service <<EOF
[Unit]
Description=awamesh peer sync
After=network-online.target
[Service]
Type=oneshot
ExecStart=$BINDIR/awa-peers
EOF
  cat >/etc/systemd/system/awa-peers.timer <<EOF
[Unit]
Description=awamesh peer sync timer
[Timer]
OnBootSec=30s
OnUnitActiveSec=60s
[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable --now awa-peers.timer >/dev/null 2>&1 || true
  echo "  ✓ 已启用 awa-peers.timer（每 60 秒）"
elif [ -f /etc/crontabs/root ]; then
  # OpenWrt：busybox cron，配置文件是 /etc/crontabs/root
  grep -q awa-peers /etc/crontabs/root 2>/dev/null ||     echo "*/1 * * * * $BINDIR/awa-peers >/dev/null 2>&1" >> /etc/crontabs/root
  /etc/init.d/cron enable >/dev/null 2>&1 || true
  /etc/init.d/cron restart >/dev/null 2>&1 || true
  echo "  ✓ 已写入 /etc/crontabs/root 并重启 cron（每 60 秒）"
elif command -v crontab >/dev/null 2>&1; then
  (crontab -l 2>/dev/null | grep -v awa-peers; echo "*/1 * * * * $BINDIR/awa-peers >/dev/null 2>&1") | crontab - 2>/dev/null || true
  echo "  ✓ 已写入 crontab（每 60 秒）"
fi

echo "==> 立刻跑一次"
"$BINDIR/awa-peers" >/dev/null 2>&1 || true
echo "==> 当前对端"
wg show 2>/dev/null | head -20
