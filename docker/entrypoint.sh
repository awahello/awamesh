#!/bin/sh
# 容器入口：以 root 修正数据目录属主，再降权到 node 运行
set -eu

DATA="${AWA_DATA_DIR:-/data}"

# 兜底：AWA_DATA_DIR 被写坏（含空格/换行）时回退 /data
case "$DATA" in
  *" "*|*"
"*) echo "[warn] AWA_DATA_DIR 含空白字符，已回退到 /data"; DATA=/data ;;
esac
export AWA_DATA_DIR="$DATA"

mkdir -p "$DATA"

if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$DATA" 2>/dev/null || true
  # 托管 WireGuard 接口需要 CAP_NET_ADMIN，必须是 root —— 非 root 进程的有效能力会被清空，
  # 即使容器给了 privileged / cap_add 也会报 RTNETLINK: Operation not permitted。
  # 只想跑面板不要接口：AWA_WG_ENABLE=0 降权到 node。
  # 跨节点转发必须开：节点 A → 控制台 → 节点 B 全靠它
  sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
  # hub 转发必须关掉反向路径过滤，否则「同一接口进出」的包会被内核丢掉
  sysctl -w net.ipv4.conf.all.rp_filter=0 >/dev/null 2>&1 || true
  sysctl -w net.ipv4.conf.default.rp_filter=0 >/dev/null 2>&1 || true
  for f in /proc/sys/net/ipv4/conf/*/rp_filter; do echo 0 > "$f" 2>/dev/null || true; done
  sysctl -w net.ipv4.conf.all.forwarding=1 >/dev/null 2>&1 || true
  if command -v iptables >/dev/null 2>&1; then
    iptables -C FORWARD -j ACCEPT 2>/dev/null || iptables -I FORWARD -j ACCEPT 2>/dev/null || true
    # hub 模式的关键：节点之间的流量在控制台做 SNAT（源改成控制台的 mesh IP）。
    # 这样接收方只需要回给控制台，不依赖它是否认识发送方的 /32，
    # 也不会因为对方的 allowed-ips 不全而丢回包。
    iptables -t nat -C POSTROUTING -o awa0 -s 10.88.0.0/24 -d 10.88.0.0/24 -j MASQUERADE 2>/dev/null \
      || iptables -t nat -A POSTROUTING -o awa0 -s 10.88.0.0/24 -d 10.88.0.0/24 -j MASQUERADE 2>/dev/null || true
  fi

  if [ "${AWA_WG_ENABLE:-1}" = "1" ]; then
    exec node --no-warnings src/server.js
  fi
  exec su-exec node node --no-warnings src/server.js
fi

exec node --no-warnings src/server.js
