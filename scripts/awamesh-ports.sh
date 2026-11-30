#!/bin/sh
# awamesh 端口自动映射（宿主机执行）
#
# 容器无法在运行时给自己加端口映射，但可以在宿主机上把「对外端口」直接
# REDIRECT 到容器已映射的那个端口 —— 效果等价，且不用重建容器。
#
# 数据来源：容器写出的 $DATA/expose-ports.txt
#   listen=18080
#   port=80
#   port=8000
set -eu

DATA="${AWA_DATA_DIR:-/opt/awamesh/data}"
F="$DATA/expose-ports.txt"
CHAIN="AWA_PORTS"

[ -f "$F" ] || exit 0
LISTEN="$(sed -n 's/^listen=//p' "$F" | head -1)"
[ -n "${LISTEN:-}" ] || exit 0

# 自己的链，方便整体重建（不会动别人的规则）
iptables -t nat -N "$CHAIN" 2>/dev/null || true
iptables -t nat -C PREROUTING -j "$CHAIN" 2>/dev/null || iptables -t nat -I PREROUTING 1 -j "$CHAIN"
iptables -t nat -F "$CHAIN"

n=0
for p in $(sed -n 's/^port=//p' "$F"); do
  [ -n "$p" ] || continue
  [ "$p" = "$LISTEN" ] && continue
  iptables -t nat -A "$CHAIN" -p tcp --dport "$p" -j REDIRECT --to-ports "$LISTEN"
  n=$((n + 1))
done

echo "awamesh: 已把 $n 个对外端口重定向到 :$LISTEN"
