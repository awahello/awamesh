import crypto from "node:crypto";
import net from "node:net";
import http from "node:http";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { secretSetting, saveSecretSetting } from "./secrets.js";
import { startConnector, stopConnector, connectorStatus } from "./connector.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cfg, log } from "./config.js";
import { api, joinPeer, peersForNode, rekeyDevice, nodeScanScript, nodeScanResult, reportPeerHealth, takeTask, taskResult, wgEntries, updateNodeEndpoint, deployConfig, splitRoutes, publicBase, relayAlive, exportBundle, probeTunnels, sampleConnections, effectiveEndpoint, ensureForwarding, selfHealTopology, probeMesh, standbyApi, standbyScript, ddnsRun, standbyKeyOk, isStandbyInstance, autoUpgradeTick } from "./api.js";
import { pruneSamples } from "./db.js";
import { startProxy, probeSites } from "./proxy.js";
import { seedIfEmpty, pruneEvents, addEvent, demoHeartbeat, clearDemo } from "./db.js";
import {
  ensureAdminCredential, verifyCredential, sessionToken, validSession,
  cookieHeader, clearCookieHeader,
} from "./auth.js";
import { backend } from "./backends/index.js";
import { securityHeaders, sameOriginOk, makeLimiter, clientIp, isHttps, inAllowList } from "./security.js";
import { db, setting } from "./db.js";
import { wg, setManaged } from "./wgsrv.js";
import { hostInCidr } from "./wg.js";
import { tcpProbe } from "./probe.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, "..", "public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function authed(req) {
  return validSession(parseCookies(req).awa_session);
}

async function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > limit) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); } catch { reject(new Error("请求体不是合法 JSON")); }
    });
    req.on("error", reject);
  });
}

function joinScript(key, _hostname, base) {
  const server = base || cfg.controlUrl || `http://${hostOfControl()}`;
  return `#!/bin/sh
# awamesh 一键接入：本地生成密钥，只把公钥交给控制台
# 用法：curl -fsSL '${server}/join.sh?key=KEY' | sh -s -- [--hostname NAME] [--iface awa0]
set -eu

SERVER="\${AWA_SERVER:-${server}}"
KEY="\${AWA_KEY:-${key}}"
HOST=""
IFACE="awa0"

while [ $# -gt 0 ]; do
  case "$1" in
    --hostname) HOST="$2"; shift 2 ;;
    --iface) IFACE="$2"; shift 2 ;;
    *) shift ;;
  esac
done

# 有些 OpenWrt 精简掉 hostname 命令，逐级兜底，别再让脚本因为取不到名字直接退出
if [ -z "$HOST" ]; then
  HOST="$(hostname 2>/dev/null || cat /proc/sys/kernel/hostname 2>/dev/null || echo node)"
fi
[ -n "$HOST" ] || HOST=node

echo "==> 1/4 检查 WireGuard 工具"
if ! command -v wg >/dev/null 2>&1; then
  if command -v apk >/dev/null 2>&1; then apk add --no-cache wireguard-tools
  elif command -v apt-get >/dev/null 2>&1; then apt-get update -qq && apt-get install -y wireguard-tools
  elif command -v dnf >/dev/null 2>&1; then dnf install -y wireguard-tools
  elif command -v yum >/dev/null 2>&1; then yum install -y wireguard-tools
  else echo "    无法自动安装，请先装 wireguard-tools 后重跑"; exit 1; fi
fi

echo "==> 2/4 本地生成密钥（私钥不出本机）"
mkdir -p /etc/wireguard
umask 077
[ -f /etc/wireguard/$IFACE.key ] || wg genkey > /etc/wireguard/$IFACE.key
PUB="$(wg pubkey < /etc/wireguard/$IFACE.key)"

echo "==> 2.5/4 探测公网地址（决定能不能和别的节点直连）"
WGPORT="$(wg show "$IFACE" listen-port 2>/dev/null || echo 51820)"
# 本机监听端口（ss 优先，OpenWrt 用 netstat），面板据此直接给出服务候选
LPORTS="$( (ss -lnt 2>/dev/null || netstat -lnt 2>/dev/null) | awk 'NR>1 {n=split($4,a,":"); if (a[n] ~ /^[0-9]+$/) print a[n]}' | sort -un | grep -v -x -e 51820 -e "$WGPORT" | tr '\n' ',' | sed 's/,$//')"
PUBIP="$(curl -4 -fsS --max-time 6 https://api.ipify.org 2>/dev/null || curl -4 -fsS --max-time 6 https://ifconfig.me 2>/dev/null || true)"
V6="$(ip -6 addr show scope global 2>/dev/null | awk '/inet6/ {split($2,a,"/"); if (a[1] !~ /^fe80/) {print a[1]; exit}}')"
ENDPOINT=""
if [ -n "$PUBIP" ]; then
  ENDPOINT="$PUBIP:$WGPORT"
elif [ -n "$V6" ]; then
  ENDPOINT="[$V6]:$WGPORT"
fi
if [ -n "$ENDPOINT" ]; then echo "    对端地址 $ENDPOINT"; else echo "    没有公网 v4/v6（或 CGNAT），流量经控制台转发"; fi

echo "==> 3/4 向控制台申请地址"
RESP="$(curl -fsS -X POST "$SERVER/api/join?format=shell" \
  -H 'Content-Type: application/json' \
  -d "{\\\"token\\\":\\\"$KEY\\\",\\\"pubkey\\\":\\\"$PUB\\\",\\\"hostname\\\":\\\"$HOST\\\",\\\"endpoint\\\":\\\"$ENDPOINT\\\",\\\"port\\\":$WGPORT}")" || {
  echo "    申请失败，通常是密钥已被使用或过期：$RESP"; exit 1; }

for kv in $RESP; do
  k="\${kv%%=*}"; v="\${kv#*=}"
  case "$k" in
    ADDRESS) ADDR="$v" ;;
    PREFIX) PREFIX="$v" ;;
    SERVERPUB) SERVERPUB="$v" ;;
    ENDPOINT) ENDPOINT="$v" ;;
    MTU) MTU="$v" ;;
    DNS) DNSV="$v" ;;
    ALLOWED) ALLOWED="$v" ;;
    NODETOKEN) NODETOKEN="$v" ;;
  esac
done

[ -n "\${ADDR:-}" ] || { echo "    控制台没有返回地址"; exit 1; }

echo "==> 4/4 写入配置并启动"
mkdir -p /etc/wireguard 2>/dev/null || true
CONF="/etc/wireguard/$IFACE.conf"
{
  echo "[Interface]"
  echo "PrivateKey = $(cat /etc/wireguard/$IFACE.key)"
  echo "Address = $ADDR/$PREFIX"
  [ -n "\${DNSV:-}" ] && echo "DNS = $DNSV"
  echo "MTU = \${MTU:-1420}"
  echo "ListenPort = 51820"
  echo
  echo "[Peer]"
  echo "PublicKey = $SERVERPUB"
  echo "Endpoint = $ENDPOINT"
  echo "AllowedIPs = $ALLOWED"
  echo "PersistentKeepalive = 25"
} > "$CONF"
chmod 600 "$CONF"

if [ -f /etc/config/network ] && command -v uci >/dev/null 2>&1; then
  # OpenWrt：走 UCI（ip-full / wg-quick 都不一定有）
  echo "    检测到 OpenWrt：用 UCI 配置 $IFACE"
  PRIV="$(sed -n 's/^PrivateKey = //p' "$CONF" | head -1)"
  PUB="$(sed -n 's/^PublicKey = //p' "$CONF" | head -1)"
  EP="$(sed -n 's/^Endpoint = //p' "$CONF" | head -1)"
  EPHOST="\${EP%:*}"; EPPORT="\${EP##*:}"
  MTUC="$(sed -n 's/^MTU = //p' "$CONF" | head -1)"
  ALLOWEDC="$(sed -n 's/^AllowedIPs = //p' "$CONF" | head -1)"

  uci -q delete network.awa0 >/dev/null 2>&1 || true
  uci -q delete network.wgawa0 >/dev/null 2>&1 || true
  uci set network.awa0=interface
  uci set network.awa0.proto='wireguard'
  uci set network.awa0.private_key="$PRIV"
  uci add_list network.awa0.addresses="$ADDR/$PREFIX"
  [ -n "$MTUC" ] && uci set network.awa0.mtu="$MTUC"

  uci set network.wgawa0=wireguard_awa0
  uci set network.wgawa0.description='awamesh'
  uci set network.wgawa0.public_key="$PUB"
  uci set network.wgawa0.endpoint_host="$EPHOST"
  uci set network.wgawa0.endpoint_port="$EPPORT"
  uci set network.wgawa0.persistent_keepalive='25'
  echo "$ALLOWEDC" | tr ',' '\n' | while read -r cidr; do
    cidr="$(echo "$cidr" | tr -d ' ')"
    [ -n "$cidr" ] && uci add_list network.wgawa0.allowed_ips="$cidr"
  done
  uci commit network

  if [ -f /etc/config/firewall ]; then
    uci -q delete firewall.awamesh >/dev/null 2>&1 || true
    uci set firewall.awamesh=zone
    uci set firewall.awamesh.name='awamesh'
    uci set firewall.awamesh.input='ACCEPT'
    uci set firewall.awamesh.output='ACCEPT'
    uci set firewall.awamesh.forward='ACCEPT'
    uci set firewall.awamesh.masq='1'
    uci set firewall.awamesh.mtu_fix='1'
    uci add_list firewall.awamesh.network='awa0'
    uci -q delete firewall.awamesh_lan >/dev/null 2>&1 || true
    uci set firewall.awamesh_lan=forwarding
    uci set firewall.awamesh_lan.src='awamesh'
    uci set firewall.awamesh_lan.dest='lan'
    uci -q delete firewall.lan_awamesh >/dev/null 2>&1 || true
    uci set firewall.lan_awamesh=forwarding
    uci set firewall.lan_awamesh.src='lan'
    uci set firewall.lan_awamesh.dest='awamesh'
    uci commit firewall
  fi

  /etc/init.d/network reload >/dev/null 2>&1 || /etc/init.d/network restart >/dev/null 2>&1 || true
  [ -x /etc/init.d/firewall ] && /etc/init.d/firewall reload >/dev/null 2>&1 || true
  sleep 3
elif command -v wg-quick >/dev/null 2>&1; then
  wg-quick down "$IFACE" 2>/dev/null || true
  wg-quick up "$IFACE"
else
  ip link del "$IFACE" 2>/dev/null || true
  ip link add dev "$IFACE" type wireguard
  # dash 不支持 <()，先落地成临时文件（Ubuntu 的 /bin/sh 是 dash）
  awk '/^\\[Peer\\]/{f=1} f' "$CONF" > /tmp/awa.peer.$$ 2>/dev/null || true
  [ -s /tmp/awa.peer.$$ ] && wg setconf "$IFACE" /tmp/awa.peer.$$ 2>/dev/null || true
  rm -f /tmp/awa.peer.$$
  ip addr add "$ADDR/$PREFIX" dev "$IFACE" 2>/dev/null || true
  ip link set mtu \${MTU:-1420} up dev "$IFACE"
  wg set "$IFACE" private-key /etc/wireguard/$IFACE.key peer "$SERVERPUB" endpoint "$ENDPOINT" allowed-ips "$ALLOWED" persistent-keepalive 25
fi

echo "==> 4.5/4 安装全网状刷新（每 60 秒同步一次对端表）"
BINDIR=/usr/local/bin
[ -d "$BINDIR" ] || { mkdir -p "$BINDIR" 2>/dev/null || true; }
[ -d "$BINDIR" ] || BINDIR=/usr/bin
[ -d "$BINDIR" ] || BINDIR=/tmp
if [ -n "\${NODETOKEN:-}" ]; then
  printf '%s' "$NODETOKEN" > /etc/wireguard/awa.token
  chmod 600 /etc/wireguard/awa.token
  cat > "$BINDIR/awa-peers" <<'PEERS'
${peersInner()}

PEERS

# 写完立刻做语法检查：脚本坏了就别装，直接报错（避免装上一个跑不起来的版本）
if ! sh -n "$BINDIR/awa-peers" 2>/tmp/awa-syntax.err; then
  echo "✗ 生成的 awa-peers 有语法错误，已中止安装：" >&2
  sed -n '1,3p' /tmp/awa-syntax.err >&2
  rm -f "$BINDIR/awa-peers"
  exit 1
fi
  if sed --version >/dev/null 2>&1; then
    sed -i "s#@@SERVER@@#$SERVER#g" "$BINDIR/awa-peers"
  else
    sed "s#@@SERVER@@#$SERVER#g" "$BINDIR/awa-peers" > /tmp/awa.peers.new && mv /tmp/awa.peers.new "$BINDIR/awa-peers"
  fi
  sed -i "s#@@SERVER@@#$SERVER#; s#@@IFACE@@#$IFACE#" "$BINDIR/awa-peers" 2>/dev/null || {
    sed -e "s#@@SERVER@@#$SERVER#" -e "s#@@IFACE@@#$IFACE#" "$BINDIR/awa-peers" > /tmp/awa.peers.new && mv /tmp/awa.peers.new "$BINDIR/awa-peers"
  }
  chmod +x "$BINDIR/awa-peers"

  if command -v systemctl >/dev/null 2>&1; then
    cat >/etc/systemd/system/awa-peers.service <<'EOF'
[Unit]
Description=awamesh mesh peer refresh
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/bin/awa-peers
EOF
    cat >/etc/systemd/system/awa-peers.timer <<'EOF'
[Unit]
Description=awamesh mesh peer refresh timer
[Timer]
OnBootSec=30s
OnUnitActiveSec=60s
[Install]
WantedBy=timers.target
EOF
    systemctl daemon-reload
    systemctl enable --now awa-peers.timer >/dev/null 2>&1 || true
    /usr/local/bin/awa-peers || true
    echo "    已安装 awa-peers.timer（每 60 秒）"
  else
    (crontab -l 2>/dev/null | grep -v awa-peers; echo "*/1 * * * * $BINDIR/awa-peers >> /var/log/awa-peers.log 2>&1") | crontab -
    /usr/local/bin/awa-peers || true
    echo "    已写入 crontab（每分钟）"
  fi
else
  echo "    控制台未返回节点凭据，跳过（只走 hub）"
fi

sleep 1
echo
echo "完成：本机 mesh 地址 $ADDR"
wg show "$IFACE" | head -12
`;
}

function hostOfControl() {
  return cfg.controlUrl.replace(/^https?:\/\//, "").replace(/\/$/, "") || `127.0.0.1:${cfg.port}`;
}

function serveStatic(res, urlPath) {
  const rel = urlPath === "/" ? "/index.html" : urlPath;
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ""));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403).end("forbidden"); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found"); return; }
    // 入口页里的 ?v=0.49.56 是写死的，浏览器会一直用缓存里的老 app.js：
    // 镜像和后端都换了，前端还是旧的 —— 表现为「网页上没有一键升级按钮」，
    // 还以为是后端没修。这里统一改写成真实版本号，版本一动浏览器就重新拉。
    if (path.basename(file) === "index.html") {
      buf = Buffer.from(String(buf).replace(/\?v=[0-9A-Za-z._-]+/g, "?v=" + cfg.version), "utf8");
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": path.basename(file) === "index.html" ? "no-store" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
    });
    res.end(buf);
  });
}

const joinRate = new Map();
// 全局兜底：后台任务的一次网络失败不该把整个面板带走 —— 面板一挂，全网就瞎了。
// 未处理的 rejection 只记日志；真正的未捕获异常记完日志后退出，
// 交给 compose 的 restart: unless-stopped 干净重启，不留下半死不活的状态。
process.on("unhandledRejection", (e) => {
  try { log("[error] 未处理的 Promise 拒绝：" + ((e && e.message) || e)); } catch { /* ignore */ }
});
process.on("uncaughtException", (e) => {
  try { log("[error] 未捕获异常，进程退出：" + ((e && e.stack) || e)); } catch { /* ignore */ }
  process.exit(1);
});

const loginLimit = makeLimiter({ windowMs: 60_000, max: 5 });   // 每 IP 每分钟 5 次失败
const apiLimit = makeLimiter({ windowMs: 60_000, max: 600 });   // 正常操作足够，挡爆破/扫描

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;

  securityHeaders(res, req);

  const ip = clientIp(req);

  // 可选 IP 白名单：AWA_ALLOW_CIDR=1.2.3.0/24,10.0.0.0/8
  if (!inAllowList(ip, cfg.allowCidr)) {
    log("[security] 拒绝来源 " + ip + "（不在 AWA_ALLOW_CIDR 内）");
    return json(res, 403, { error: "来源地址不在允许范围" });
  }

  // 登录暴力破解防护
  if (p === "/api/login" && req.method === "POST" && !loginLimit.hit(ip)) {
    const wait = loginLimit.retryAfter(ip);
    addEvent("auth", `登录被限速（${ip}，还需 ${wait}s）`);
    res.setHeader("Retry-After", String(wait));
    return json(res, 429, { error: `尝试过于频繁，请 ${wait} 秒后再试` });
  }

  // 已登录会话的写操作必须同源（挡 CSRF）
  if (p.startsWith("/api/") && req.method !== "GET" && p !== "/api/login" && p !== "/api/join" && p !== "/api/join/hit" && p !== "/api/join/rekey" && p !== "/api/join/scan-result" && p !== "/api/join/task-result" && p !== "/api/join/health" && p !== "/api/join/cands") {
    if (!sameOriginOk(req)) {
      addEvent("auth", `拒绝跨站写请求（${ip} → ${p}）`);
      return json(res, 403, { error: "跨站请求被拒绝" });
    }
  }

  if (p.startsWith("/api/") && !apiLimit.hit(ip)) {
    return json(res, 429, { error: "请求过于频繁" });
  }

  try {
    if (p === "/api/login" && req.method === "POST") {
      const body = await readBody(req);
      const stored = setting("admin_credential");
      if (!verifyCredential(body?.secret || "", stored)) {
        addEvent("auth", `登录失败（${ip}）`);
        return json(res, 401, { error: "口令不正确" });
      }
      addEvent("auth", `登录成功（${ip}）`);
      res.setHeader("Set-Cookie", cookieHeader(sessionToken(), undefined, isHttps(req) || cfg.cookieSecure));
      return json(res, 200, { ok: true });
    }

    if (p === "/api/logout" && req.method === "POST") {
      res.setHeader("Set-Cookie", clearCookieHeader(isHttps(req) || cfg.cookieSecure));
      return json(res, 200, { ok: true });
    }

    if (p === "/api/bootstrap") {
      return json(res, 200, {
        authed: authed(req),
        version: cfg.version,
        backend: backend().name,
        role: isStandbyInstance() ? "standby" : "primary",
        standbyActive: isStandbyInstance() && (() => {
          try { return fs.existsSync(`${cfg.dataDir}/standby-active`); } catch { return false; }
        })(),
        neverFailback: setting("standby_never_failback") === "1",
        demoted: setting("demoted") === "1",
        panelTunnelId: setting("panel_tunnel_id") || "",
        needsLogin: true,
      });
    }

    const binM = p.match(/^\/api\/bin\/(frps|frpc)$/);
    if (binM && req.method === "GET") {
      // 把镜像里自带的 frp 二进制直接发给节点，别人不用再去 GitHub 下载
      const tk = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const hh = crypto.createHash("SHA256").update(String(tk || "")).digest("hex");
      if (!db.prepare("SELECT id FROM devices WHERE node_token = ?").get(hh)) return json(res, 401, { error: "需要节点凭据" });
      const fsx = await import("node:fs");
      const cands = [`/usr/local/bin/${binM[1]}`, `/data/bin/${binM[1]}`];
      const found = cands.find(f => { try { return fsx.statSync(f).size > 100000; } catch { return false; } });
      if (!found) return json(res, 404, { error: "镜像里没有 frp 二进制" });
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": fsx.statSync(found).size });
      return fsx.createReadStream(found).pipe(res);
    }

    if (p === "/api/join/health" && req.method === "POST") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const raw = await readBody(req);
      return json(res, 200, await reportPeerHealth(token, raw || {}));
    }

    if (p === "/api/join/task" && req.method === "GET") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const t = takeTask(token);
      if (!t.id) return json(res, 200, { script: "" });
      res.writeHead(200, { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(t.script);
    }

    if (p === "/api/join/task-result" && req.method === "POST") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const body = await readBody(req);
      return json(res, 200, taskResult(token, body?.id, body?.output));
    }

    if (p === "/api/join/hubs" && req.method === "GET") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const hash = crypto.createHash("SHA256").update(String(token || "")).digest("hex");
      const dev = db.prepare("SELECT id FROM devices WHERE node_token = ?").get(hash);
      if (!dev) return json(res, 401, { error: "凭据无效" });
      const list = wgEntries(req.headers.host);
      const q = String(req.url || "").split("?")[1] || "";
      if (new URLSearchParams(q).get("format") === "shell") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(list.map(h => `${h.id} ${h.endpoint}`).join("\n"));
      }
      return json(res, 200, { hubs: list });
    }

    if (p === "/api/join/scan" && req.method === "GET") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const job = nodeScanScript(token);
      if (!job.jobId) return json(res, 200, { script: "" });
      const base = publicBase(req);
      const lines = [
        "#!/bin/sh",
        `# awamesh 节点代扫：${job.target}`,
        `JOB="${job.jobId}"`,
        `SERVER="${base}"`,
        `TOKEN="$(cat /etc/wireguard/awa.token 2>/dev/null)"`,
        `OPEN=""`,
        `probe() {`,
        `  if command -v nc >/dev/null 2>&1; then`,
        `    nc -z -w 1 "$1" "$2" >/dev/null 2>&1 && return 0`,
        `    nc -w 1 "$1" "$2" </dev/null >/dev/null 2>&1 && return 0`,
        `  fi`,
        `  return 1`,
        `}`,
        `for P in ${job.ports.join(" ")}; do`,
        `  probe "${job.target}" "$P" && OPEN="$OPEN$P,"`,
        `done`,
        `OPEN="$(printf '%s' "$OPEN" | sed 's/,$//')"`,
        `curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \\`,
        `  -d "{\\"jobId\\":\\"$JOB\\",\\"open\\":\\"$OPEN\\"}" "$SERVER/api/join/scan-result" >/dev/null 2>&1 || true`,
        "",
      ];
      res.writeHead(200, { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(lines.join("\n"));
    }

    if (p === "/api/join/scan-result" && req.method === "POST") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const body = await readBody(req);
      return json(res, 200, nodeScanResult(token, body?.jobId, body?.open));
    }

    if (p === "/api/join/rekey" && req.method === "POST") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const body = await readBody(req);
      return json(res, 200, await rekeyDevice(token, body?.pubkey));
    }

    if (p === "/api/join" && req.method === "POST") {
      const ip = req.socket.remoteAddress || "-";
      const t = Date.now();
      const rec = joinRate.get(ip);
      if (!rec || t > rec.reset) joinRate.set(ip, { n: 1, reset: t + 60_000 });
      else if (++rec.n > 20) return json(res, 429, { error: "请求过于频繁，请一分钟后再试" });
      const body = await readBody(req);
      const r = await joinPeer({ ...(body || {}), _host: req.headers.host || "" });
      if (url.searchParams.get("format") === "shell") {
        const lines = [
          `ADDRESS=${r.address}`, `PREFIX=${r.prefix}`, `SERVERPUB=${r.serverPub}`,
          `ENDPOINT=${r.endpoint}`, `MTU=${r.mtu}`, `DNS=${r.dns}`, `ALLOWED=${r.allowedIps}`,
          `NODETOKEN=${r.nodeToken || ""}`,
        ];
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(lines.join("\n") + "\n");
      }
      return json(res, 200, r);
    }

    if (p === "/api/tunnel/connector" && req.method === "GET") {
      return json(res, 200, connectorStatus());
    }

    if (p === "/api/tunnel/connector" && req.method === "POST") {
      const body = await readBody(req);
      const act = String(body?.action || "");
      if (act === "stop") return json(res, 200, stopConnector());
      const token = String(body?.token || "").trim() || secretSetting("cf_tunnel_token", "");
      if (!token) return json(res, 400, { error: "没有 token：先「发布到 Cloudflare」，把弹层里的 token 粘进来" });
      if (body?.token) saveSecretSetting("cf_tunnel_token", token);
      stopConnector();
      try {
        const r = await startConnector(token);
        return json(res, 200, { ...r, ...connectorStatus() });
      } catch (e) {
        return json(res, 500, { error: e.message, ...connectorStatus() });
      }
    }

    if (p === "/api/join/peers.sh" && req.method === "GET") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      // 校验凭据有效（无效就 401，节点侧会按 401 处理）
      await peersForNode(token, req.headers.host);
      res.writeHead(200, { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(peersOnlyScript(req));
    }

    if (p === "/api/join/state" && req.method === "GET") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const data = await peersForNode(token, req.headers.host);
      if (url.searchParams.get("format") !== "shell") return json(res, 200, data);

      const roles = data.self.roles || ["node"];
      // 关键：这里必须是**可执行的 shell 脚本**，节点侧是 `sh /tmp/awa.state`。
      // 之前返回的是 PEER/SELF 数据行，sh 直接报 not found，对端表从来没同步过 ——
      // 这就是"新加的设备老节点 ping 不通"的根因。
      const q = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
      const lines = [
        "#!/bin/sh",
        `IFACE="\${IFACE:-awa0}"`,
        `SELF_IP=${q(data.self.address)}`,
        `FWD=${roles.includes("gateway") || roles.includes("hub") ? 1 : 0}`,
        `command -v wg >/dev/null 2>&1 || exit 0`,
        `[ "$FWD" = 1 ] && { sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true; }`,
        `if [ "$FWD" = 1 ] && command -v iptables >/dev/null 2>&1; then`,
        `  iptables -C FORWARD -i "$IFACE" -o "$IFACE" -j ACCEPT 2>/dev/null || iptables -I FORWARD -i "$IFACE" -o "$IFACE" -j ACCEPT 2>/dev/null || true`,
        `fi`,
      ];
      if (roles.includes("hub")) {
        const mesh = String(cfg.meshCidr || "10.88.0.0/24");
        lines.push(`# hub 当第二服务端：节点之间在它这里做 SNAT，回包只认 hub`,);
        lines.push(`if command -v iptables >/dev/null 2>&1; then`);
        lines.push(`  iptables -t nat -C POSTROUTING -o "$IFACE" -s ${mesh} -d ${mesh} -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -o "$IFACE" -s ${mesh} -d ${mesh} -j MASQUERADE 2>/dev/null || true`);
        lines.push(`fi`);
      }
      lines.push(
        "# 自愈：连续 3 轮没有任何握手就重启接口（多数情况一下就恢复）",
        "HS=$(wg show \"$IFACE\" latest-handshakes 2>/dev/null | awk '{if ($2+0 > 0) n++} END {print n+0}')",
        "if [ \"${HS:-0}\" = \"0\" ]; then",
        "  N=$(( $(cat /tmp/awa.nohs 2>/dev/null || echo 0) + 1 ))",
        "  echo \"$N\" > /tmp/awa.nohs",
        "  if [ \"$N\" -ge 3 ]; then",
        "    ip link set \"$IFACE\" down 2>/dev/null; sleep 1; ip link set \"$IFACE\" up 2>/dev/null",
        "    echo \"$(date) 无握手 3 轮，已重启 $IFACE\" >> /var/log/awa-peers.log 2>/dev/null || true",
        "    echo 0 > /tmp/awa.nohs",
        "  fi",
        "else",
        "  echo 0 > /tmp/awa.nohs",
        "fi");
      // 控制台端点单独拿出来：既给下面的回切守护用，也用来回写配置文件
      const conPeer = (data.peers || []).find(x => x.name === "控制台");
      if (conPeer && conPeer.endpoint) {
        lines.push(`CONEP='${String(conPeer.endpoint).replace(/'/g, "'\\''")}'`);
      }

      // 备用入口（第二服务端）的变量必须在「下发对端」之前就定好：
      // 整段 mesh 同一时刻只能挂在一个对端上，否则内核按最近添加/最具体的规则选，
      // 会出现「两个 peer 都声称 10.88.0.0/24」——一台设备 ping 得通、另一台全丢。
      const conKey = String((data.self && data.self.consoleKey) || "");
      const fb = data.self && data.self.fallback;
      const con = (data.peers || []).find(x => x.name === "控制台") || {};
      if (fb && fb.publicKey && fb.endpoint) {
        const sq = (v) => String(v || "").replace(/'/g, "'\\''");
        lines.push(`FBPUB='${sq(fb.publicKey)}'`);
        lines.push(`FBEP='${sq(fb.endpoint)}'`);
        lines.push(`FBALLOW='${sq(fb.allowed)}'`);
        lines.push(`CONPUB='${sq(con.publicKey)}'`);
        lines.push(`CONEP='${sq(con.endpoint)}'`);
        lines.push(`CONALLOW='${sq(con.allowed)}'`);
        lines.push(`CONIP='${sq(con.address)}'`);
        lines.push(`HEALTH='${sq(data.self && data.self.healthUrl)}'`);
        // allowed 为空时不要传 allowed-ips —— 传空串等于把对端清成 (none)，回不了头
        lines.push(`setpeer() {`);
        lines.push(`  [ -n "$3" ] && wg set "$IFACE" peer "$1" allowed-ips "$3" persistent-keepalive 25 2>/dev/null || true`);
        lines.push(`  [ -n "$2" ] && wg set "$IFACE" peer "$1" endpoint "$2" 2>/dev/null || true`);
        lines.push(`}`);
        // 备用入口已经生效时，控制台那条只留自己的 /32，把整段 mesh 让给 hub
        lines.push(`CONALLOW_EFF="$CONALLOW"`);
        lines.push(`if [ -n "$FBPUB" ] && [ -n "$CONIP" ] && wg show "$IFACE" peers 2>/dev/null | grep -qx "$FBPUB"; then`);
        lines.push(`  CONALLOW_EFF="$CONIP/32"`);
        lines.push(`fi`);
      }
      for (const x of data.peers) {
        // allowed 为空绝不能下发：`wg set peer X allowed-ips ''` 会把这个对端
        // 的 AllowedIPs 清成 (none)，之后从它进来的包全被丢掉，面板上看握手还是新的
        // —— 曾经就是酱紫把 10.88.0.3 变成「能握手但 ping 不通」的。
        const allow = String(x.allowed || "").trim();
        if (!x.publicKey || !allow) continue;
        // 控制台那条在「备用入口生效」时要降成 /32，具体值由上面算好的 CONALLOW_EFF 给
        const isCon = conKey && x.publicKey === conKey && fb && fb.publicKey;
        // allowed-ips 和 endpoint 必须分成两条命令：
        // endpoint 写域名时，DNS 一失败 `wg set` 会整条拒绝 —— 连 allowed-ips 一起没生效，
        // 对端就永远停在旧值（常见是 (none)），表现为「握手正常但一个包都过不去」。
        lines.push(`wg set "$IFACE" peer ${q(x.publicKey)} allowed-ips ${isCon ? '"$CONALLOW_EFF"' : q(allow)} persistent-keepalive 25 2>/dev/null || true`);
        if (x.endpoint && x.endpoint !== "-") {
          lines.push(`wg set "$IFACE" peer ${q(x.publicKey)} endpoint ${q(x.endpoint)} 2>/dev/null || true`);
        }
      }
      // 配置文件也要跟着改：否则节点重启会用回旧 IP，直到下一轮守护修正
      lines.push(`CONF="/etc/wireguard/$IFACE.conf"`);
      lines.push(`if [ -f "$CONF" ] && [ -n "$CONEP" ]; then`);
      lines.push(`  sed -i "s|^Endpoint[[:space:]]*=.*|Endpoint = $CONEP|" "$CONF" 2>/dev/null || true`);
      lines.push(`fi`);

      // 清理控制台已经不认的 peer（吊销/删除的设备）
      // 只有确实拿到了对端列表 + 拿得到控制台自己的公钥时才清理；
      // 否则列表里可能缺「控制台」那条，清理循环会把节点唯一能回控制台的对端删掉 —— 整台从此失联（0.49.63）
      if (data.peers.length && conKey) {
        // KEEP 必须带上备用入口的公钥，否则清理循环会把刚切过去的 hub 删掉，
        // 下一轮又加回来 —— 每 60 秒抖一次，永远握不上手。
        lines.push(`KEEP="${data.peers.map(x => x.publicKey).join(" ")} ${conKey} ${fb ? fb.publicKey : ""}"`);
        lines.push(`if [ -n "$KEEP" ]; then`);
        lines.push(`  for p in $(wg show "$IFACE" peers 2>/dev/null); do`);
        lines.push(`    case " $KEEP " in *" $p "*) ;; *) wg set "$IFACE" peer "$p" remove 2>/dev/null || true ;; esac`);
        lines.push(`  done`);
        lines.push(`fi`);
      }
      // 控制台失联 → 自动切到备用入口（hub）；恢复且 HTTP 健康 → 切回。
      // 变量和 setpeer 在上面「下发对端」之前就定义好了，这里只做切换动作。
      if (fb && fb.publicKey && fb.endpoint) {
        lines.push(`if [ -n "$FBPUB" ] && [ -n "$FBEP" ] && [ -n "$CONPUB" ]; then`);
        lines.push(`  NOW=$(date +%s)`);
        lines.push(`  HS=$(wg show "$IFACE" latest-handshakes 2>/dev/null | awk -v k="$CONPUB" '$1==k{print $2}')`);
        lines.push(`  HASFB=0; wg show "$IFACE" peers 2>/dev/null | grep -qx "$FBPUB" && HASFB=1`);
        lines.push(`  if [ "$HASFB" = "0" ]; then`);
        lines.push(`    if [ -z "$HS" ] || [ "$HS" = "0" ] || [ $((NOW-HS)) -gt 300 ]; then`);
        lines.push(`      setpeer "$CONPUB" "$CONEP" "$CONIP/32"`);
        lines.push(`      setpeer "$FBPUB" "$FBEP" "$FBALLOW"`);
        lines.push(`      echo "$(date) 控制台失联，已切备用入口 $FBEP" >> /var/log/awa-peers.log 2>/dev/null || true`);
        lines.push(`    fi`);
        lines.push(`  else`);
        lines.push(`    # 切回条件只看握手，不看 HTTP：healthUrl 常被代理/防火墙干扰，`);
        lines.push(`    # 失败一次就会让备用 peer 永久留在 /24 上 —— 两条 /24 抢路由 = 50% 丢包。`);
        lines.push(`    CONFRESH=0; [ -n "$HS" ] && [ "$HS" != "0" ] && [ $((NOW-HS)) -lt 120 ] && CONFRESH=1`);
        lines.push(`    if [ "$CONFRESH" = "1" ]; then`);
        lines.push(`      wg set "$IFACE" peer "$FBPUB" remove 2>/dev/null || true`);
        lines.push(`      setpeer "$CONPUB" "$CONEP" "$CONALLOW"`);
        lines.push(`      echo "$(date) 控制台恢复，已切回" >> /var/log/awa-peers.log 2>/dev/null || true`);
        lines.push(`    else`);
        lines.push(`      # 控制台还是不通，但备用入口 180 秒都没握手 = 它是死的。`);
        lines.push(`      # 此时必须退回控制台（哪怕慢），否则节点会变成「两个对端都是死的」的孤儿。`);
        lines.push(`      FBHS=$(wg show "$IFACE" latest-handshakes 2>/dev/null | awk -v k="$FBPUB" '$1==k{print $2+0}')`);
        lines.push(`      if [ -z "$FBHS" ] || [ "$FBHS" = "0" ] || [ $((NOW-FBHS)) -gt 180 ]; then`);
        lines.push(`        wg set "$IFACE" peer "$FBPUB" remove 2>/dev/null || true`);
        lines.push(`        setpeer "$CONPUB" "$CONEP" "$CONALLOW"`);
        lines.push(`        echo "$(date) 备用入口 180 秒无握手，已退回控制台" >> /var/log/awa-peers.log 2>/dev/null || true`);
        lines.push(`      fi`);
        lines.push(`    fi`);
        lines.push(`  fi`);
        lines.push(`fi`);
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(lines.join("\n") + "\n");
    }

    if (p === "/api/join/peers" && req.method === "GET") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const data = await peersForNode(token, req.headers.host);
      if (url.searchParams.get("format") === "shell") {
        const lines = data.peers.map(x => `PEER ${x.publicKey} ${x.address}/32 ${x.endpoint || "-"} ${x.name}`);
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(lines.join("\n") + "\n");
      }
      return json(res, 200, data);
    }

    if (p === "/api/join/cands" && req.method === "GET") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const d = await peersForNode(token, req.headers.host);
      if (url.searchParams.get("debug") === "1") {
        return json(res, 200, {
          autoPath: !!(d.self && d.self.autoPath),
          candidates: (d.self && d.self.p2pCandidates) || [],
          rows: (d.self && d.self.p2pDebug) || [],
          peers: (d.peers || []).map(x => ({ name: x.name, allowed: x.allowed, endpoint: x.endpoint })),
        });
      }
      const hosts = ((d.self && d.self.p2pCandidates) || []).map(x => x.host).filter(Boolean);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(hosts.join(" ") + "\n");
    }

    if (p === "/api/join/hit" && req.method === "POST") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const body = await readBody(req);
      return json(res, 200, await updateNodeEndpoint(token, body?.endpoint, body?.port, body?.ts, body?.lan, body?.lanip, body?.ports, body?.hubRtt, body?.peerHealth, body?.p2pRtt));
    }

    const dp = p.match(/^\/dp\/((?:dp_|nt_)[a-z0-9]{8,})$/i);
    if (dp && req.method === "GET") {
      const tpl = fs.readFileSync(new URL("./assets/deploy.sh", import.meta.url), "utf8");
      const base = publicBase(req);
      const body = tpl.replace(/\r\n/g, "\n").split("@@SERVER@@").join(base).split("@@TOKEN@@").join(dp[1]);
      res.writeHead(200, { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(body);
    }

    const dpWin = p.match(/^\/dp\/((?:dp_|nt_)[a-z0-9]{8,})\/windows$/i);
    if (dpWin && req.method === "GET") {
      const tpl = fs.readFileSync(new URL("./assets/deploy.ps1", import.meta.url), "utf8");
      const base = publicBase(req);
      const body = tpl.replace(/\r\n/g, "\n").split("@@SERVER@@").join(base).split("@@TOKEN@@").join(dpWin[1]);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(body);
    }

    if (p === "/api/deploy/config" && req.method === "GET") {
      const token = url.searchParams.get("token") || "";
      if (!/^(?:dp_|nt_)[a-z0-9]{8,}$/i.test(token)) return json(res, 400, { error: "凭据格式不正确" });
      const r = deployConfig(token, req);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(r.config);
    }

    if (p === "/standby.sh") {
      const key = url.searchParams.get("key") || "";
      if (!standbyKeyOk(key)) return json(res, 401, { error: "备用凭据无效" });
      let body = "";
      try {
        body = await standbyScript(req);
      } catch (e) {
        // 让 `curl | sh` 得到一条注释而不是一堆 JSON 语法错误
        res.writeHead(200, { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(`# ${String(e.message || "无法生成备机脚本").replace(/\n/g, " ")}\necho "备机脚本未生成：${String(e.message || "").replace(/"/g, "")}" >&2\nexit 1\n`);
      }
      res.writeHead(200, { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(body);
    }

    if (p === "/join.sh") {
      const key = url.searchParams.get("key") || "";
      if (!/^awa_[a-f0-9]{8,}$/.test(key)) return json(res, 400, { error: "密钥格式不正确" });
      res.writeHead(200, { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(joinScript(key, url.searchParams.get("hostname") || "", publicBase(req)));
    }

    if (p === "/api/relay/state" && req.method === "GET") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      return json(res, 200, relayAlive(token));
    }

    if (p === "/api/health") {
      let fwd = -1;
      try { fwd = Number(fs.readFileSync("/proc/sys/net/ipv4/ip_forward", "utf8").trim()); } catch { /* ignore */ }
      // endpoint 也放出来：部署出来是 IP 时，一眼能看出是面板配置问题
      let endpoint = "";
      try { endpoint = effectiveEndpoint(req.headers.host) || ""; } catch { /* ignore */ }
      return json(res, 200, { ok: true, version: cfg.version, forward: fwd, endpoint });
    }

    // 备机互调用 token 认证，不走登录态（主控挂掉时也要能被备机拉/推）
    if (/^\/api\/(standby\/(bundle|apply|beat)|panel\/tunnel\/agent)$/.test(p)) {
      const body = req.method === "POST" ? await readBody(req) : null;
      return json(res, 200, await standbyApi(p, req, url, body));
    }

    if (p.startsWith("/api/")) {
      if (!authed(req)) return json(res, 401, { error: "未登录" });
      const body = req.method === "POST" ? await readBody(req) : null;
      const data = await api(req, res, url, body);
      return json(res, 200, data);
    }

    if (req.method === "GET") return serveStatic(res, p);
    json(res, 405, { error: "方法不允许" });
  } catch (err) {
    // 绝大多数 throw 都是「用户可修正的问题」（缺配置、参数不对），默认按 400 返回
    const code = err.status || (err.name === "TypeError" || err.name === "ReferenceError" ? 500 : 400);
    log("[error]", err.stack ? err.stack.split("\n").slice(0, 3).join(" | ") : err.message);
    json(res, code, { error: err.message || "服务端错误" });
  }
});

// 备机首次启动时库里还没有凭据：由安装脚本通过环境变量注入，保证第一次 apply 就能过
if (process.env.AWA_STANDBY_TOKEN) setting("standby_token", process.env.AWA_STANDBY_TOKEN);

if (cfg.backend === "mock") {
  // 只有显式要演示数据时才灌，避免"装完看到一堆假设备"
  if (process.env.AWA_DEMO === "1") seedIfEmpty();
} else {
  const cleared = clearDemo();
  if (cleared.devices || cleared.relays || cleared.tunnels) {
    log(`已清理演示数据：设备 ${cleared.devices} / 中继 ${cleared.relays} / 隧道 ${cleared.tunnels}`);
  }
}
ensureAdminCredential();

// 面板已发布到隧道时：重启/接管后自动接上同一条隧道。
// 关键：备机在「未接管」时绝不能连面板隧道 —— 否则用户会写进备机，
// 而备机每分钟被主控 bundle 覆盖，等于写入丢失。
if (setting("panel_tunnel_id") && setting("demoted") !== "1" && (!isStandbyInstance() || fs.existsSync(`${cfg.dataDir}/standby-active`))) {
  (async () => {
    try {
      const { cfEnabled, cfAccount, tunnelToken } = await import("./cloudflare.js");
      if (!cfEnabled()) return;
      const token = await tunnelToken(cfAccount(), setting("panel_tunnel_id"));
      if (!token) return;
      const { startConnector } = await import("./connector.js");
      await startConnector(token);
      log(`[tunnel] 面板隧道连接器已启动（${setting("panel_tunnel_host") || setting("panel_tunnel_id")}）`);
    } catch (e) {
      log("[tunnel] 面板隧道启动失败：" + e.message);
    }
  })();
}

if (cfg.backend === "mock") { demoHeartbeat(); setInterval(demoHeartbeat, 30_000).unref(); }
pruneEvents();
setInterval(pruneEvents, 6 * 3600 * 1000).unref();

// wg 模式：托管本机 WireGuard 接口，并定时读取真实状态
async function wgBoot() {
  if (cfg.backend !== "wg") return;

  // 先确保服务端密钥存在，否则会以"还没有服务端密钥"失败
  if (!setting("wg_server_priv")) {
    const { genKeypair } = await import("./wg.js");
    const kp = genKeypair();
    setting("wg_server_priv", kp.privateKey);
    setting("wg_server_pub", kp.publicKey);
    log("[wg] 已生成服务端密钥");
  }
  _wgOn = await wg.available();
  if (!_wgOn) {
    log("[wg] 容器里没有 wg 命令，保持“手动复制配置”模式（compose 加 cap_add: NET_ADMIN 并装 wireguard-tools 可自动接管）");
    return;
  }
  try {
    const subnet = setting("wg_subnet") || cfg.meshCidr;
    const serverIp = hostInCidr(subnet, 1);
    // 端口避让：AWA_WG_PORT 是显式指定，尊重；否则从 wg_port/51820 起找空闲的
    let port = Number(process.env.AWA_WG_PORT || setting("wg_port") || 51820);
    if (!process.env.AWA_WG_PORT) {
      // 容器重建时旧进程可能还没释放端口：先等它退出，别急着换端口。
      // 换端口会让节点（Endpoint 写死 :51820）全部连不上，表现为逐步掉线。
      let free = await wg.pickPort(port);
      for (let i = 0; i < 30 && free !== port; i++) {
        await new Promise(r => setTimeout(r, 1000));
        free = await wg.pickPort(port);
      }
      if (free !== port) {
        log(`[wg] 警告：UDP ${port} 持续被占用，改用 ${free}；同步把 Endpoint 改成 :${free}，节点会在下一轮配置里跟上`);
        const ep = String(setting("wg_endpoint") || "");
        if (ep) {
          const hostPart = ep.replace(/^\[/, "").replace(/\]:\d+$/, "").replace(/:\d+$/, "");
          setting("wg_endpoint", `${hostPart}:${free}`);
          log(`[wg] Endpoint 已改为 ${hostPart}:${free}`);
        }
        port = free;
      }
      setting("wg_port", port);
    }
    const bits = Number((setting("wg_subnet") || cfg.meshCidr).split("/")[1]) || 24;
    await wg.ensure(serverIp, Number(setting("wg_mtu") || cfg.mtu), port, bits);
    log(`[wg] 已接管接口 ${wg.iface}：${serverIp}/${bits} · udp ${port}`);

    // 节点之间靠控制台转发（hub 模式）：ip_forward 必须是 1，FORWARD 链也不能 DROP
    for (const k of ["/proc/sys/net/ipv4/ip_forward", "/proc/sys/net/ipv4/conf/all/forwarding"]) {
      try {
        if (fs.readFileSync(k, "utf8").trim() !== "1") fs.writeFileSync(k, "1");
      } catch { /* 下面统一打印实际值 */ }
    }
    try {
      const v = fs.readFileSync("/proc/sys/net/ipv4/ip_forward", "utf8").trim();
      log(`[wg] 节点间转发：ip_forward=${v}${v === "1" ? " ✓" : " ✗（compose 加 sysctls: { net.ipv4.ip_forward: \"1\" }）"}`);
    } catch { /* ignore */ }
    try {
      const { execFileSync } = await import("node:child_process");
      execFileSync("iptables", ["-P", "FORWARD", "ACCEPT"], { timeout: 2000 });
      // 只改策略还不够：Docker 会在 FORWARD 链头插自己的规则，包根本走不到策略那一步。
      // 必须显式放行 awa0 ↔ awa0，否则「控制台能 ping 通所有人，但节点之间全断」。
      const hasRule = () => {
        try { execFileSync("iptables", ["-C", "FORWARD", "-i", "awa0", "-o", "awa0", "-j", "ACCEPT"], { stdio: "ignore", timeout: 2000 }); return true; }
        catch { return false; }
      };
      if (!hasRule()) {
        execFileSync("iptables", ["-I", "FORWARD", "1", "-i", "awa0", "-o", "awa0", "-j", "ACCEPT"], { timeout: 2000 });
      }
      log("[wg] FORWARD 链策略：ACCEPT（已放行 awa0↔awa0）");
    } catch (e) {
      log("[wg] 设置 FORWARD 策略失败（可能没 iptables）：" + e.message);
    }

    _wgOn = true;
    setManaged(true);

    // 容器/netns 重建后接口是空的：从库里恢复历史对端，否则重启一次全网断
    const rows = db.prepare(`
      SELECT p.public_key, p.address, d.endpoint, d.routes
      FROM wg_peers p JOIN devices d ON d.id = p.device_id
      WHERE d.revoked_at IS NULL AND p.public_key IS NOT NULL AND p.public_key != ''`).all();
    let restored = 0;
    for (const r of rows) {
      try {
        await wg.addPeer(r.public_key, r.address, splitRoutes(r.routes));
        if (r.endpoint) await wg.setEndpoint(r.public_key, r.endpoint);
        restored++;
      } catch (e) {
        log(`[wg] 恢复对端失败（${r.address}）：${e.message}`);
      }
    }
    log(`[wg] 已恢复 ${restored}/${rows.length} 个历史对端`);
    setInterval(syncWgStatus, 20000).unref();
    await syncWgStatus();
  } catch (e) {
    _wgOn = false;
    setManaged(false);
    log("[wg] 接管失败，回退到手动模式：" + e.message);
    const cap = capNetAdmin();
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    log(`[wg] 运行身份：uid=${uid === null ? "?" : uid}${uid === 0 ? "（root）" : "（非 root，能力会被清空）"}`);
    log("[wg] 排查清单：");
    if (uid !== 0 && uid !== null) {
      log("[wg]   ✗ 进程不是 root：即使容器给了 privileged / NET_ADMIN，非 root 也建不了接口");
      log("[wg]     这不是 compose 的问题，是入口脚本降权了 —— 确认 AWA_WG_ENABLE 没有设成 0");
    } else if (cap === false) {
      log("[wg]   ✗ 容器实际没有 NET_ADMIN —— compose 的 cap_add 没生效");
      log("[wg]     改完 compose 必须重建容器：docker compose up -d --force-recreate（restart 不会应用新权限）");
      log("[wg]     仍然不行就临时加 privileged: true 验证，通了再回来收敛");
    } else if (cap === true) {
      log("[wg]   ✓ 容器已有 NET_ADMIN，那问题在内核：modprobe wireguard && lsmod | grep wireguard");
    } else {
      log("[wg]   1) compose 里要有 cap_add: [NET_ADMIN, SYS_MODULE]（建接口必需）");
      log("[wg]   2) 改完必须 up -d --force-recreate，restart 不会应用新权限");
    }
    log("[wg]   3) rootless Docker 里 NET_ADMIN 无效：docker info | grep -i rootless 应为 false");
    log("[wg]   4) 宿主机内核要有 wireguard 模块：modprobe wireguard && lsmod | grep wireguard");
  }
}

let _wgOn = false;

async function syncWgStatus() {
  if (!_wgOn) return;
  try {
    const peers = await wg.dump();
    const byKey = new Map(db.prepare("SELECT device_id, public_key FROM wg_peers").all().map(r => [r.public_key, r.device_id]));
    const cur = new Map(db.prepare("SELECT id, last_seen, path, endpoint, reported_endpoint FROM devices").all().map(r => [r.id, r]));
    const t = Math.floor(Date.now() / 1000);
    const upd = db.prepare("UPDATE devices SET last_seen = ?, path = ? WHERE id = ?");
    const updEp = db.prepare("UPDATE devices SET endpoint = ?, wg_port = ? WHERE id = ?");
    let changed = 0, learned = 0;
    for (const p of peers) {
      const id = byKey.get(p.publicKey);
      if (!id) continue;

      // 从内核看到的真实 source address 学习对端公网 endpoint。
      // 这比节点自己猜（公网IP + 本地监听端口）准得多：NAT 常常改写源端口。
      if (isPublicEndpoint(p.endpoint)) {
        const oldEp = cur.get(id)?.endpoint || "";
        if (oldEp !== p.endpoint) {
          const m = p.endpoint.match(/:([0-9]{1,5})$/);
          updEp.run(p.endpoint, m ? Number(m[1]) : null, id);
          if (cur.get(id)) cur.get(id).endpoint = p.endpoint;
          learned++;
        }
      }

      const seen = p.handshake || null;
      const alive = !!seen && t - seen < 180;
      const path = alive ? ((cur.get(id)?.reported_endpoint) ? "direct" : "relay") : "";
      const old = cur.get(id);
      if (old && old.last_seen === seen && old.path === path) continue; // 没变就不写库
      upd.run(seen, path, id);
      changed++;
    }
    if (changed || learned) log(`[wg] 状态更新 ${changed} 台${learned ? `，学到 ${learned} 个公网地址` : ""}`);
  } catch (e) {
    log("[wg] 状态同步失败：" + e.message);
  }
}

globalThis.__awaWgRetry = () => wgBoot();
globalThis.__awaProbeRelays = () => probeRelays();



/* ---------- Cloudflare 隧道连接器：实现移到 src/connector.js ---------- */

/** 每日把整份配置写到 data/auto-backup/，方便 rsync 到备机（保留 7 份） */
function autoBackupOnce() {
  if (process.env.AWA_AUTO_BACKUP === "0") return;
  try {
    const dir = path.join(cfg.dataDir, "auto-backup");
    fs.mkdirSync(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(dir, `awamesh-${day}.json`);
    fs.writeFileSync(file, JSON.stringify(exportBundle(), null, 2), { mode: 0o600 });
    const files = fs.readdirSync(dir).filter(f => f.endsWith(".json")).sort();
    while (files.length > 7) {
      try { fs.unlinkSync(path.join(dir, files.shift())); } catch { break; }
    }
    log(`[backup] 已写入 ${file}`);
  } catch (e) {
    log("[backup] 自动备份失败：" + e.message);
  }
}


/** 只装/修「对端同步」脚本：节点上已经有 awa.token 时用这个补，不用重装整条链路 */
function peersInner() {
  return [
    "#!/bin/sh",
    `# awa-ver: ${cfg.version}`,
    "# awamesh 节点同步脚本（OpenWrt / Debian / Alpine / 群晖都跑这一份）",
    "# 只用最基础的 sh 语法，所有外部命令都做存在性探测",
    "export PATH=\"/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH\"",
    "# 日志自轮转：超过 512KB 只留最后 200KB，避免每分钟追加把磁盘写满",
    "if [ -f /var/log/awa-peers.log ]; then",
    "  SZ=$(wc -c < /var/log/awa-peers.log 2>/dev/null || echo 0)",
    "  if [ \"$SZ\" -gt 524288 ]; then",
    "    tail -c 200000 /var/log/awa-peers.log > /tmp/awa.log.tmp 2>/dev/null && mv /tmp/awa.log.tmp /var/log/awa-peers.log",
    "  fi",
    "fi",
    "",
    "SERVER=\"@@SERVER@@\"",
    "IFACE=\"awa0\"",
    "[ -f /etc/wireguard/awa.iface ] && IFACE=\"$(cat /etc/wireguard/awa.iface)\"",
    "TOKEN=\"$(cat /etc/wireguard/awa.token 2>/dev/null)\" || exit 0",
    "[ -n \"$TOKEN\" ] || exit 0",
    "",
    "WG=\"$(command -v wg 2>/dev/null || echo wg)\"",
    "IPBIN=\"$(command -v ip 2>/dev/null || echo ip)\"",
    "CURL=\"$(command -v curl 2>/dev/null || true)\"",
    "WGET=\"$(command -v wget 2>/dev/null || true)\"",
    "",
    "# ---- 统一的 HTTP 封装：curl 优先，缺失就用 busybox wget ----",
    "http_get() {",
    "  if [ -n \"$CURL\" ]; then \"$CURL\" -fsS -H \"Authorization: Bearer $TOKEN\" \"$1\"",
    "  elif [ -n \"$WGET\" ]; then \"$WGET\" -q -O - --header=\"Authorization: Bearer $TOKEN\" \"$1\"",
    "  fi",
    "}",
    "# 自更新：控制台版本变了就请它重新生成一份本脚本。",
    "# 以前 awa-peers 只在安装时写一次，控制台改了同步逻辑，老节点永远拿不到 ——",
    "# 0.49.75 的直连候选探测就是这样「修了等于没修」。改写用临时文件 + 语法检查，",
    "# 当前进程持有旧 inode，不会被自己改坏。",
    `VER_NEW="${cfg.version}"`,
    `VER_CUR="$(sed -n 's/^# awa-ver: //p' "$0" 2>/dev/null | head -1)"`,
    "if [ -n \"$VER_NEW\" ] && [ \"$VER_CUR\" != \"$VER_NEW\" ]; then",
    "  SELF=\"$(http_get \"$SERVER/api/join/peers.sh\" 2>/dev/null || true)\"",
    "  case \"$SELF\" in",
    "    *'#!/bin/sh'*) printf '%s' \"$SELF\" | sh >/dev/null 2>&1 || true ;;",
    "  esac",
    "fi",
    "http_post() {",
    "  if [ -n \"$CURL\" ]; then",
    "    \"$CURL\" -fsS -X POST -H \"Authorization: Bearer $TOKEN\" -H \"Content-Type: application/json\" -d \"$2\" \"$1\"",
    "  elif [ -n \"$WGET\" ]; then",
    "    \"$WGET\" -q -O - --header=\"Authorization: Bearer $TOKEN\" --header=\"Content-Type: application/json\" --post-data=\"$2\" \"$1\"",
    "  fi",
    "}",
    "http_code_get() {   # 返回 http 状态码，内容写到 $2",
    "  if [ -n \"$CURL\" ]; then",
    "    \"$CURL\" -sS -o \"$2\" -w '%{http_code}' --max-time 10 -H \"Authorization: Bearer $TOKEN\" \"$1\" 2>/dev/null || echo 000",
    "  elif [ -n \"$WGET\" ]; then",
    "    if \"$WGET\" -q -O \"$2\" --header=\"Authorization: Bearer $TOKEN\" --timeout=10 \"$1\" 2>/dev/null; then echo 200; else echo 000; fi",
    "  else",
    "    echo 000",
    "  fi",
    "}",
    "",
    "# 公网地址：先用「到控制台的实际出口源地址」——本机挂了代理/VPN 时，问 ipify/ifconfig 拿到的是",
    "# 代理出口 IP，不是控制台看到的地址，会把 endpoint 记成别人的地址，控制台的包全打进黑洞（0.49.64）",
    "PUBIP=\"\"",
    "SRCHOST=\"$(printf '%s' \"$SERVER\" | sed -e 's#^[a-zA-Z]*://##' -e 's#/.*$##' -e 's#:.*$##')\"",
    "if [ -n \"$SRCHOST\" ]; then",
    "  PUBIP=\"$(\"$IPBIN\" -4 route get \"$SRCHOST\" 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p' | head -1)\"",
    "  case \"$PUBIP\" in ''|10.*|127.*|172.*|192.168.*|100.*) PUBIP=\"\" ;; esac",
    "fi",
    "if [ -z \"$PUBIP\" ] && [ -n \"$CURL\" ]; then",
    "  PUBIP=\"$(\"$CURL\" -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || \"$CURL\" -4 -fsS --max-time 5 https://ifconfig.me 2>/dev/null || true)\"",
    "  [ -n \"$PUBIP\" ] || PUBIP=\"$(\"$CURL\" -fsS --max-time 5 https://ifconfig.me 2>/dev/null || true)\"",
    "elif [ -z \"$PUBIP\" ] && [ -n \"$WGET\" ]; then",
    "  PUBIP=\"$(\"$WGET\" -q -O - --timeout=5 -4 https://api.ipify.org 2>/dev/null || true)\"",
    "fi",
    "",
    "",
    "# 内网网段：本机地址推导（排除 mesh、链路本地、容器网桥、wg/tun）",
    "LAN=\"$(\"$IPBIN\" -4 -o addr show scope global 2>/dev/null \\",
    "  | awk '$2 !~ /^(wg|tun|tailscale|docker|veth|cni|virbr|lo)/ {print $4}' \\",
    "  | grep -v '^10\\.88\\.' | grep -v '^169\\.254\\.' | tr '\\n' ',' | sed 's/,$//' || true)\"",
    "LANIP=\"$(\"$IPBIN\" -4 -o addr show scope global 2>/dev/null \\",
    "  | awk '$2 !~ /^(wg|tun|tailscale|docker|veth|cni|virbr|lo)/ {split($4,a,\"/\"); if (a[1] !~ /^10\\.88\\./ && a[1] !~ /^169\\.254\\./) printf \"%s,\", a[1]}' \\",
    "  | sed 's/,$//' || true)\"",
    "",
    "PORT=\"$(\"$WG\" show \"$IFACE\" listen-port 2>/dev/null || echo 51820)\"",
    "# 监听端口（ss 优先，OpenWrt 用 netstat）",
    "LPORTS=\"$( (ss -lnt 2>/dev/null || netstat -lnt 2>/dev/null) | awk 'NR>1 {n=split($4,a,\":\"); if (a[n] ~ /^[0-9]+$/) print a[n]}' | sort -un | grep -v -x -e 51820 -e \"${PORT:-51820}\" | tr '\\n' ',' | sed 's/,$//' || true)\"",
    "",
    "# 测到各入口的 RTT（控制台 + 各中继借出的入口），用于择优",
    "HUBS=\"$(http_get \"$SERVER/api/join/hubs?format=shell\" 2>/dev/null || true)\"",
    "RTTS=\"\"",

    "# 每个对端的握手健康：180 秒内有握手就算通；用于「逐对决定直连还是走控制台」",
    "PH=\"\"",
    "for P in $(wg show \"$IFACE\" peers 2>/dev/null); do",
    "  HS=\"$(wg show \"$IFACE\" latest-handshakes 2>/dev/null | awk -v k=\"$P\" '$1==k {print $2}')\"",
    "  NOWS=\"$(date +%s)\"",
    "  if [ -n \"$HS\" ] && [ \"$HS\" -gt 0 ] && [ $((NOWS - HS)) -lt 180 ]; then",
    "    PH=\"$PH\\\"$P\\\":1,\"",
    "  else",
    "    PH=\"$PH\\\"$P\\\":0,\"",
    "  fi",
    "done",
    "PH=\"{$(printf '%s' \"$PH\" | sed 's/,$//')}\"",
    "if [ -n \"$HUBS\" ]; then",
    "  while read -r HID HEP; do",
    "    [ -z \"$HID\" ] && continue",
    "    HIP=\"$(printf '%s' \"$HEP\" | cut -d: -f1)\"",
    "    HT=\"$(ping -c 1 -W 1 \"$HIP\" 2>/dev/null | grep -o 'time=[0-9.]*' | head -1 | cut -d= -f2)\"",
    "    [ -n \"$HT\" ] || HT=0",
    "    RTTS=\"$RTTS$HID:$HT,\"",
    "  done <<EOF",
    "$HUBS",
    "EOF",
    "  RTTS=\"$(printf '%s' \"$RTTS\" | sed 's/,$//')\"",
    "fi",
    "",
    "# 直连候选：运行时从控制台拉一份「可以试着直连谁」，本机 ping 通才上报 RTT",
    "# （通了才值得加 /32；不通就不加，避免把流量塞进黑洞）",
    "CAND=\"$(http_get \"$SERVER/api/join/cands\" 2>/dev/null || true)\"",
    "RC=\"\"",
    "if [ -n \"$CAND\" ]; then",
    "  for H in $CAND; do",
    "    T=\"$(ping -c 1 -W 1 \"$H\" 2>/dev/null | grep -o 'time=[0-9.]*' | head -1 | cut -d= -f2)\"",
    "    [ -n \"$T\" ] && RC=\"$RC$H:$T,\"",
    "  done",
    "  RC=\"$(printf '%s' \"$RC\" | sed 's/,$//')\"",
    "fi",
    "# 没有公网 IP 也照常上报：endpoint 留空，控制台会用握手源地址自动学",
    "EP=\"\"",
    "if [ -n \"$PUBIP\" ]; then EP=\"$PUBIP:${PORT:-51820}\"; fi",
    "  http_post \"$SERVER/api/join/hit\" \"{\\\"endpoint\\\":\\\"$EP\\\",\\\"ts\\\":\\\"$TSIP\\\",\\\"lan\\\":\\\"$LAN\\\",\\\"lanip\\\":\\\"$LANIP\\\",\\\"ports\\\":\\\"$LPORTS\\\",\\\"hubRtt\\\":\\\"$RTTS\\\",\\\"p2pRtt\\\":\\\"$RC\\\"}\" >/dev/null 2>&1 || true",
    "# (hit end)",
    "  printf '%s' \"$PH\" > /tmp/awa.ph.json 2>/dev/null || true",
    "  if [ -s /tmp/awa.ph.json ]; then",
    "    if [ -n \"$CURL\" ]; then",
    "      \"$CURL\" -fsS -X POST -H \"Authorization: Bearer $TOKEN\" -H 'Content-Type: application/json' --data-binary @/tmp/awa.ph.json \"$SERVER/api/join/health\" >/dev/null 2>&1 || true",
    "    elif [ -n \"$WGET\" ]; then",
    "      \"$WGET\" -q -O - --header=\"Authorization: Bearer $TOKEN\" --header=\"Content-Type: application/json\" --post-file=/tmp/awa.ph.json \"$SERVER/api/join/health\" >/dev/null 2>&1 || true",
    "    fi",
    "  fi",
    "",
    "CODE=\"$(http_code_get \"$SERVER/api/join/state?format=shell\" /tmp/awa.state)\"",
    "case \"$CODE\" in",
    "  200) ;;",
    "  401|403)",
    "# 凭据失效时**绝不自毁**：旧命令/轮换都会造成 401，之前会误删整台配置",
    "    echo \"awamesh: 凭据校验失败（401/403）——设备可能被删除或 token 已轮换\" >&2",
    "    echo \"awamesh: 请回面板用【当前】设备的「部署」重新生成命令再跑一次\" >&2",
    "    echo \"$(date) 401 unauthorized\" >> /var/log/awa-peers.log 2>/dev/null || true",
    "    exit 0",
    "    ;;",
    "  *)",
    "    echo \"$(date) state HTTP=$CODE（非 200/401，多为代理或网关拦截）\" >> /var/log/awa-peers.log 2>/dev/null || true",
    "    exit 0",
    "    ;;",
    "esac",
    "",
    "sh /tmp/awa.state >/dev/null 2>&1 || true",
    "",
    "# 顺手领一个「代扫」任务：控制台到不了的内网，让本机自己扫（如 /24 或全端口）",
    "SCANSH=\"\$(http_get \"\$SERVER/api/join/scan\" 2>/dev/null || true)\"",
    "case \"\$SCANSH\" in",
    "  *'#!/bin/sh'*) printf '%s' \"\$SCANSH\" > /tmp/awa-scan.sh; sh /tmp/awa-scan.sh >/dev/null 2>&1 || true ;;",
    "esac",
    "",
    "# 领取运维任务（一键安装等）",
    "TASKSH=\"$(http_get \"$SERVER/api/join/task\" 2>/dev/null || true)\"",
    "case \"$TASKSH\" in",
    "  *'#!/bin/sh'*)",
    "    printf '%s' \"$TASKSH\" > /tmp/awa-task.sh",
    "    TID=\"$(sed -n 's/^# awamesh-task: //p' /tmp/awa-task.sh | head -1)\"",
    "    OUT=\"$(sh /tmp/awa-task.sh 2>&1 | tail -40)\"",
    "    if [ -n \"$TID\" ]; then",
    "      SAFE=\"$(printf '%s' \"$OUT\" | sed 's/[\\\\\"|]/ /g' | tr '\\n' ';')\"",
    "      http_post \"$SERVER/api/join/task-result\" \"{\\\"id\\\":\\\"$TID\\\",\\\"output\\\":\\\"$SAFE\\\"}\" >/dev/null 2>&1 || true",
    "    fi",
    "    ;;",
    "esac",
  ].join("\n");
}

function peersOnlyScript(req) {
  const base = publicBase(req);

  return `#!/bin/sh
# awamesh 对端同步脚本安装器（不动 WireGuard 接口，只补定时任务）
set -u
SERVER="${base}"
TOKEN="$(cat /etc/wireguard/awa.token 2>/dev/null || true)"
[ -n "$TOKEN" ] || { echo "找不到 /etc/wireguard/awa.token：这台不是 awamesh 节点，或凭据已被清掉" >&2; exit 1; }

BINDIR=/usr/local/bin
[ -d "$BINDIR" ] || { mkdir -p "$BINDIR" 2>/dev/null || true; }
[ -d "$BINDIR" ] || BINDIR=/usr/bin
[ -d "$BINDIR" ] || BINDIR=/tmp

cat > "$BINDIR/awa-peers" <<'PEERS'
${peersInner()}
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
  grep -q awa-peers /etc/crontabs/root 2>/dev/null || \
    echo "*/1 * * * * $BINDIR/awa-peers >> /var/log/awa-peers.log 2>&1" >> /etc/crontabs/root
  /etc/init.d/cron enable >/dev/null 2>&1 || true
  /etc/init.d/cron restart >/dev/null 2>&1 || true
  echo "  ✓ 已写入 /etc/crontabs/root 并重启 cron（每 60 秒）"
elif command -v crontab >/dev/null 2>&1; then
  (crontab -l 2>/dev/null | grep -v awa-peers; echo "*/1 * * * * $BINDIR/awa-peers >> /var/log/awa-peers.log 2>&1") | crontab - 2>/dev/null || true
  echo "  ✓ 已写入 crontab（每 60 秒）"
fi

echo "==> 立刻跑一次"
"$BINDIR/awa-peers" >/dev/null 2>&1 || true
echo "==> 当前对端"
wg show 2>/dev/null | head -20
`;
}

/** 内置中转：控制台本身就是星型转发点，不需要额外部署 */
function ensureBuiltinRelay() {
  if (cfg.backend !== "wg") return;
  const row = db.prepare("SELECT id FROM relays WHERE id = 'r_builtin'").get();
  const t = Math.floor(Date.now() / 1000);
  if (!row) {
    db.prepare(`INSERT INTO relays(id,name,region,region_code,addr,port,visibility,quota_gb,used_gb,state,enabled,last_health,demo,kind)
                VALUES('r_builtin','本机 · 控制台','本机','local',?,0,'private',0,0,'online',1,?,0,'builtin')`)
      .run(process.env.AWA_PUBLIC_HOST || "console", t);
    addEvent("relay", "内置中转已启用：控制台自身承担转发（无需部署 DERP）");
  } else {
    db.prepare("UPDATE relays SET state = 'online', last_health = ? WHERE id = 'r_builtin'").run(t);
  }
}


/** 读 /proc/self/status 判断容器实际拿到了 NET_ADMIN（bit 12） */
function capNetAdmin() {
  try {
    const line = fs.readFileSync("/proc/self/status", "utf8").split("\n").find(l => l.startsWith("CapEff:"));
    const hex = (line || "").split(/\s+/)[1] || "0";
    return ((BigInt("0x" + hex) >> 12n) & 1n) === 1n;
  } catch {
    return null;
  }
}


/** 是否是可用于 P2P 的公网 endpoint（排除内网/回环） */
function isPublicEndpoint(ep) {
  if (!ep) return false;
  const h = ep.replace(/^\[/, "").replace(/\]:\d+$/, "").replace(/:\d+$/, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    return !/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
  }
  if (h.includes(":")) return !/^(::1|fe80|fc|fd)/i.test(h);
  return false;
}

/** 中继健康检查：TCP 连得上才算在线；状态变化写事件 */
async function probeRelays() {
  const rows = db.prepare("SELECT * FROM relays WHERE enabled = 1 AND (kind IS NULL OR kind != 'builtin')").all();
  for (const r of rows) {
    const res = await tcpProbe(r.addr, r.port || 18444, 3000).catch(() => ({ ok: false, error: "probe-error" }));
    const state = res.ok ? "online" : "offline";
    if (r.state !== state) {
      db.prepare("UPDATE relays SET state = ?, last_health = ? WHERE id = ?").run(state, Math.floor(Date.now() / 1000), r.id);
      addEvent("relay", `${r.name} ${res.ok ? "已上线（" + res.ms + " ms）" : "不可达（" + (res.error || "超时") + "）"}`);
    } else {
      db.prepare("UPDATE relays SET last_health = ? WHERE id = ?").run(Math.floor(Date.now() / 1000), r.id);
    }
  }
}

server.listen(cfg.port, cfg.host, () => {
  log(`awamesh v${cfg.version} 已启动：http://${cfg.host}:${cfg.port}`);
  log(`后端：${cfg.backend} ｜ 网段：${cfg.meshCidr} ｜ 数据目录：${cfg.dataDir}`);
  if (cfg.mode === "tiny") log("tiny 模式：事件保留 " + cfg.eventKeepDays + " 天，健康检查间隔放宽");
  wgBoot();
  ensureBuiltinRelay();
  const savedToken = secretSetting("cf_tunnel_token", "");
  if (savedToken) {
    setTimeout(() => { startConnector(savedToken).catch((e) => log("[cf] 自动启动连接器失败：" + e.message)); }, 5000).unref();
  }
  setTimeout(autoBackupOnce, 30_000).unref();
  setInterval(autoBackupOnce, 24 * 3600_000).unref();
  // 自动升级：勾了「自动升级」才会真的排队；没装宿主代理时这个 tick 直接返回
  setTimeout(() => { autoUpgradeTick().catch(() => {}); }, 120_000).unref();
  setInterval(() => { autoUpgradeTick().catch(() => {}); }, 30 * 60_000).unref();
  probeRelays().catch(() => {});
  // 每 60 秒探活一次「面板发布」的服务：主备策略靠它自动切换
  setInterval(() => { probeTunnels().catch(() => {}); }, 60_000).unref();
  // 容器重启后 ip_forward 会复位，星型转发就断了；每 60 秒自愈一次
  setInterval(() => { ensureForwarding().catch(() => {}); }, 60_000).unref();
  // 拓扑自愈：绑了 hub 却从没和它握过手的节点，自动解绑回控制台
  setInterval(() => { try { selfHealTopology(); } catch { /* ignore */ } }, 60_000).unref();
  // 互通矩阵：控制台每 60 秒 ping 一遍所有节点，供面板画图
  setInterval(() => { probeMesh().catch(() => {}); }, 60_000).unref();
  setTimeout(() => { probeMesh().catch(() => {}); }, 4000).unref();
  // 每 60 秒给每条 mesh 连接采一次样，保留 3 天（面板「连接记录」用）
  setInterval(() => { sampleConnections().catch(() => {}); }, 60_000).unref();

  // DDNS：按设置的间隔检查公网 IP 变化（默认 5 分钟）
  setInterval(() => {
    if (setting("ddns_enabled") !== "1") return;
    const every = Math.max(1, Number(setting("ddns_interval") || 5)) * 60;
    const last = Number(setting("ddns_at") || 0);
    if (last && Date.now() / 1000 - last < every) return;
    ddnsRun().catch(() => {});
  }, 60_000).unref();

  // 聚合入口（本地反代）：把多个源站合成一个域名，默认 8080
  (async () => {
    // 端口可自定义：环境变量 > 面板设置 proxy_port > 18080。
    // 默认用 18080 而不是 8080 —— 8080 被 Tomcat/Jenkins/NPM 之类占用的概率太高。
    let pport = Number(process.env.AWA_PROXY_PORT || setting("proxy_port") || 18080);
    if (pport) {
      // 被占用就自动往后找一个空闲的（写回设置，面板能看到实际端口）
      const free = (port) => new Promise((res) => {
        const s2 = net.createServer();
        s2.once("error", () => res(false));
        s2.once("listening", () => s2.close(() => res(true)));
        s2.listen(port, "0.0.0.0");
      });
      let picked = pport;
      for (let i = 0; i < 20 && !(await free(picked)); i++) picked++;
      if (picked !== pport) {
        log(`[proxy] ${pport} 被占用，改用 ${picked}`);
        setting("proxy_port", String(picked));
      }
      pport = picked;
      const { setRewriteInternal, setForceHttps, setKeepHost, setCompatMode } = await import("./proxy.js");
      setCompatMode(setting("compat_mode") === "1");
      setRewriteInternal(setting("rewrite_internal") !== "0");
      setForceHttps(setting("force_https") !== "0");
      setKeepHost(setting("keep_host") !== "0");
      startProxy(pport);

      // L4 透传：隧道"直通"模式指向这里，按 Host 选后端、原样转发字节，
      // 既能主备/负载，又不改任何内容（页面与直连源站完全一致）
      const { startL4 } = await import("./l4proxy.js");
      const l4port = Number(setting("l4_port") || 18081);
      startL4(l4port);
      log(`[l4] 透传反代监听 :${l4port}`);
      log(`[proxy] 聚合入口监听 :${pport}（面板「聚合入口」配置域名与源站）`);
    }
  })().catch((e) => log("[proxy] 启动失败：" + e.message));
  // 把需要的对外端口写给宿主机脚本（scripts/awamesh-ports.sh）
  setTimeout(() => {
    import("./api.js").then(m => m.syncExposePortsFile?.()).catch(() => {});
  }, 6000).unref();

  // 升级自愈：等反代起来后，把所有隧道站点的源站指回当前监听端口
  setTimeout(() => {
    import("./api.js").then(m => m.reconcileTunnelBackends?.())
      .then(r => { if (r && r.fixed) log(`[heal] 隧道源站已修正 ${r.fixed} 个 → ${r.want}`); })
      .catch(() => {});
  }, 8000).unref();

  setInterval(() => { probeSites().catch(() => {}); }, 60_000).unref();
  setInterval(() => { const n = pruneSamples(3); if (n) log(`[db] 清理了 ${n} 条 3 天前的连接记录`); }, 6 * 3600_000).unref();
  setInterval(() => probeRelays().catch(() => {}), 60_000).unref();
});
