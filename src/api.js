import { cfg, secret as appSecret } from "./config.js";
import { db, now, setting, listRelays, listTunnels, listEvents, addEvent } from "./db.js";
import { backend } from "./backends/index.js";
import { cfApi as cf, cfEnabled, cfToken, setCfToken, cfAccount, setCfAccount, listAccounts, pingAccount, listTunnels as cfListTunnels, toRows, ensureTunnel, pickTunnel, listTunnelsRaw, publishIngress, zoneFor, pointDns, ensureDnsFor, deleteDnsFor, removeIngress, tunnelToken, listZones, purgeCacheFor } from "./cloudflare.js";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import { wg, isManaged } from "./wgsrv.js";
import { hostInCidr, clientConfig as clientConfigText } from "./wg.js";
import { secretSetting, saveSecretSetting, seal, open as unseal } from "./secrets.js";
import { startConnector, connectorStatus } from "./connector.js";
import { listSites, probeSites, proxyStatus, parseTargets, pickTarget, startProxy, stopProxy, setRewriteInternal, setForceHttps, setKeepHost, setCompatMode, healthOf } from "./proxy.js";
import { startFrps, stopFrps, frpsStatus, frpcTemplate } from "./frps.js";
import { startFrpc, stopFrpc, frpcStatus } from "./outbound.js";
import { listForwards, addForward, removeForward } from "./forward.js";

const r = (n, d = 0) => Math.round(n * 10 ** d) / 10 ** d;

/**
 * 把「需要的对外端口」写到 /data/expose-ports.txt，宿主机上的
 * awamesh-ports 定时脚本读它做 iptables REDIRECT —— 这样加站点时不用重建容器。
 */
export function syncExposePortsFile() {
  try {
    const ports = new Set();
    for (const r of db.prepare("SELECT expose, expose_port FROM sites").all()) {
      if (r.expose !== "tunnel") ports.add(Number(r.expose_port) || 80);
    }
    const listen = proxyPort();
    const body = [`listen=${listen}`, ...[...ports].sort((a, b) => a - b).map(p => `port=${p}`)].join("\n") + "\n";
    const dir = process.env.AWA_DATA_DIR || "/data";
    fs.writeFileSync(`${dir}/expose-ports.txt`, body);
  } catch { /* 写不了就算了，不影响主流程 */ }
}

/** 当前聚合入口监听端口（环境变量 > 面板设置 > 默认 18080，避开 8080 这个高冲突端口） */
export function proxyPort() {
  return Number(process.env.AWA_PROXY_PORT || setting("proxy_port") || cfg.proxyPort || 18080);
}

let ovCache = null;

/** 统一在线判定：wg 握手（last_seen）或 HTTP 上报（last_hit）任一在 180s 内即在线 */
function mergeHits(devices) {
  const hits = new Map(db.prepare("SELECT id, last_hit FROM devices").all().map(r => [r.id, r.last_hit]));
  const t = now();
  for (const d of devices || []) {
    const h = hits.get(d.id) || 0;
    d.last_hit = h || null;
    d.endpoint_stale = !h || (t - h > 3600);
    if (h && t - h < 180) {
      d.online = true;
      d.last_seen = Math.max(Number(d.last_seen || 0), h);
      if (!d.path) d.path = "http";
    }
  }
  return devices;
}

function overview(devices) {
  const online = devices.filter(d => d.online && !d.revoked_at);
  const relayPaths = online.filter(d => d.path === "relay");
  const directRatio = online.length ? Math.round(((online.length - relayPaths.length) / online.length) * 100) : 0;
  const relays = listRelays();
  const tunnels = listTunnels();
  const own = tunnels.filter(t => t.source === "awamesh");   // 只统计面板发布的，CF 手动的单独算
  const usedGb = relays.reduce((s, x) => s + (x.used_gb || 0), 0);
  const healthyTunnels = own.filter(t => t.health === "ok").length;
  const avgMs = online.filter(d => d.latency_ms).reduce((s, d) => s + d.latency_ms, 0) /
    (online.filter(d => d.latency_ms).length || 1);

  return {
    devices: {
      total: devices.length,
      online: online.length,
      relay: relayPaths.length,
      // 「在线」里有一部分只走了 HTTP 心跳、WireGuard 一次都没握上手 —— mesh 其实是断的。
      // 单独数出来，面板才不会拿 6/6 在线掩盖「整片不通」（0.49.62）
      httpOnly: online.filter(d => d.path === "http").length,
    },
    directRatio,
    usedGb,
    tunnels: { total: own.length, ok: healthyTunnels, external: tunnels.length - own.length },
    avgMs: Math.round(avgMs),
    meshCidr: cfg.meshCidr,
    relays: relays.length,
    backend: backend().name,
  };
}

/** 全功能体检：每条给 ok / warn / bad + 一句人话，概览页直接用 */
export function healthChecks(devices, req) {
  const out = [];
  const add = (key, name, level, detail) => out.push({ key, name, level, detail });
  const live = (devices || []).filter(d => !d.revoked_at);
  const online = live.filter(d => d.online);
  add("nodes", "节点",
    live.length === 0 ? "warn" : (online.length === live.length ? "ok" : (online.length ? "warn" : "bad")),
    `${online.length}/${live.length} 在线`);

  // 只走 HTTP 的设备会显示「在线」，但隧道一次都没握上手 —— 必须单独提示，否则就是假健康
  // 必须点名是哪台：只说「1 台」等于让人一台台去 ping，等于没说
  const httpOnly = online.filter(d => d.path === "http");
  add("tunnel", "隧道握手", httpOnly.length === 0 ? "ok" : "warn",
    httpOnly.length === 0
      ? "在线设备都握上手了"
      : `${httpOnly.length} 台只有 HTTP 通（面板显示在线，实际 mesh 不通）：${httpOnly.slice(0, 4).map(d => d.name).join("、")}${httpOnly.length > 4 ? ` 等 ${httpOnly.length} 台` : ""}`);

  let managed = false;
  try { managed = isManaged(); } catch { /* ignore */ }
  add("wg", "控制台 WireGuard", managed && setting("wg_server_pub") ? "ok" : "warn",
    managed ? (setting("wg_server_pub") ? "接口已托管，可作为默认服务端" : "密钥还没生成") : "未托管（只跑面板）");

  // 中继分两类：DERP（给节点做 443 兜底入口）与 frp 接入入口；内置中继就是控制台自己，不算「外部入口」
  const relays = db.prepare("SELECT * FROM relays WHERE enabled = 1").all();
  const ext = relays.filter(r => r.id !== "r_builtin" && r.kind !== "builtin");
  const derp = ext.filter(r => (r.kind || "derp") === "derp");
  const frp = ext.filter(r => (r.kind || "derp") !== "derp");
  const tNow = now();
  const derpUp = derp.filter(r => r.state === "online" || (r.last_health && tNow - r.last_health < 300)).length;
  const frpUp = frp.filter(r => r.borrow_ready && r.borrow_port).length;
  const relayLevel = ext.length === 0 ? "warn" : ((derp.length === 0 || derpUp > 0) && (frp.length === 0 || frpUp > 0) ? "ok" : "warn");
  add("relay", "中继",
    relayLevel,
    ext.length === 0
      ? "只有内置控制台入口；外部中继是可选的备用接入点"
      : [
        derp.length ? `DERP ${derpUp}/${derp.length} 在线` : "",
        frp.length ? `接入入口 ${frpUp}/${frp.length} 可用` : "",
      ].filter(Boolean).join(" · ") + (frp.length && !frpUp ? "（接入入口需装 frps 才生效）" : ""));

  const hubs = live.filter(d => String(d.roles || "").includes("hub"));
  const hubReady = hubs.filter(d => d.endpoint).length;
  add("hub", "Hub（第二服务端）",
    hubs.length === 0 ? "off" : (hubReady ? "ok" : "bad"),
    hubs.length ? `${hubReady}/${hubs.length} 有公网地址` : "未配置：控制台挂掉后数据面会中断");

  // 网段冲突：两台设备发布同一个网段时，内核只留一条路由，另一台就永远不通。
  // 这类冲突在面板上原本没有任何提示，只能靠 ping 一台台试 —— 直接做成自检项。
  const routeOwner = new Map();
  const dups = [];
  for (const dv of live) {
    for (const rt of splitRoutes(dv.routes)) {
      if (routeOwner.has(rt)) dups.push(`${rt}（${routeOwner.get(rt)} / ${dv.name}）`);
      else routeOwner.set(rt, dv.name);
    }
  }
  add("routes", "发布网段",
    dups.length ? "bad" : (routeOwner.size ? "ok" : "off"),
    dups.length
      ? `冲突：${dups.slice(0, 3).join("、")}${dups.length > 3 ? ` 等 ${dups.length} 处` : ""}`
      : (routeOwner.size ? `${routeOwner.size} 个网段，无冲突` : "没有设备发布额外网段"));

  const tunnels = db.prepare("SELECT * FROM tunnels").all().filter(t => t.source === "awamesh");
  const tunOk = tunnels.filter(t => t.health === "ok").length;
  add("tunnel", "发布服务（隧道）",
    tunnels.length === 0 ? "warn" : (tunOk === tunnels.length ? "ok" : "warn"),
    tunnels.length ? `${tunOk}/${tunnels.length} 健康 · 共 ${pubCount} 个已发布域名` : "还没有发布入口");

  let ps = { running: false, port: 0 };
  try { ps = proxyStatus() || ps; } catch { /* ignore */ }
  const sites = listSites();
  add("proxy", "聚合入口",
    ps.running ? "ok" : (sites.length ? "bad" : "warn"),
    ps.running ? `监听 :${ps.port}，${sites.length} 个站点` : "未启动");

  const sbIp = setting("standby_ip");
  const sbLast = Number(setting("standby_last") || 0);
  const sbFresh = sbLast && (now() - sbLast < 300);
  const sbVer = setting("standby_ver") || "";
  if (sbIp) add("standby", "备机",
    sbIp ? (sbFresh ? (sbVer && sbVer !== cfg.version ? "warn" : "ok") : "warn") : "off",
    sbIp
      ? `${sbIp}，心跳 ${Math.max(0, Math.round((now() - sbLast) / 60))} 分钟前${sbFresh ? "" : "（超时：备机可能已停止）"}${sbVer ? ` · v${sbVer}${sbVer !== cfg.version ? "（与本机不一致，待自动同步）" : ""}` : ""}`
      : "未配置（可选，用于自动接管）");

  const dd = ddnsStatus();
  add("ddns", "动态 IP（DDNS）",
    !dd.enabled ? "off" : (dd.ip ? "ok" : "warn"),
    dd.enabled ? (dd.ip ? `已更新到 ${dd.ip}` : "已开启，但还没成功取到公网 IP") : "未开启");

  const pubCount = db.prepare("SELECT COUNT(*) c FROM tunnels WHERE source = 'awamesh'").get().c;
  const lanCount = db.prepare("SELECT COUNT(*) c FROM devices WHERE revoked_at IS NULL AND IFNULL(lan_cidr,'') != ''").get().c;
  add("lan", "内网发布", lanCount ? "ok" : "off",
    lanCount ? `${lanCount} 个内网网段已发布到 mesh` : "未发布（可选，用于访问节点后面的 LAN）");

  const epHost = String(setting("wg_endpoint") || "").replace(/^\[/, "").split(":")[0];
  const epIsIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(epHost);
  add("routing", "自动选路",
    "ok",
    `直连 ${setting("p2p_direct") !== "0" ? "开" : "关"} · 就近 hub ${setting("autoHub") !== "0" ? "开" : "关"} · 失败自动回落控制台`);

  add("endpoint", "Endpoint 域名化",
    !epHost ? "warn" : (epIsIp ? "bad" : "ok"),
    !epHost ? "还没设置 Endpoint"
      : (epIsIp ? `现在是 IP（${epHost}）：主备切换后节点不会跟随，会断` : `使用域名 ${epHost}：切换后节点自动重连`));

  let conn = null;
  try { conn = connectorStatus(); } catch { /* ignore */ }
  const panelHost = setting("panel_tunnel_host") || "";
  add("panel", "面板入口",
    panelHost ? (conn && conn.running ? "ok" : "warn") : "off",
    panelHost
      ? (conn && conn.running ? `隧道 ${panelHost} · 连接器运行中，接管无需改 DNS` : `隧道 ${panelHost} · 连接器未运行`)
      : "走 NPM / 直连：主控挂掉后需手动把域名指向备机，才能打开面板");

  add("cf", "Cloudflare", cfReady() ? "ok" : "off",
    cfReady() ? "Token 可用" : "未配置（DNS / 隧道 / 清缓存不可用）");

  return out;
}

function groupByTag(devices) {
  const map = new Map();
  for (const d of devices) {
    const tags = d.tags.length ? d.tags : ["未分组"];
    for (const t of tags) {
      if (!map.has(t)) map.set(t, { tag: t, total: 0, online: 0 });
      const g = map.get(t);
      g.total++;
      if (d.online && !d.revoked_at) g.online++;
    }
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}


export function allocAddress(subnet) {
  const used = new Set(db.prepare("SELECT address FROM wg_peers").all().map(r => r.address));
  for (const d of db.prepare("SELECT mesh_ip FROM devices WHERE mesh_ip IS NOT NULL AND revoked_at IS NULL").all()) {
    if (d.mesh_ip) used.add(d.mesh_ip);
  }
  for (let n = 2; n < 250; n++) {
    const ip = hostInCidr(subnet, n);
    if (!used.has(ip)) return ip;
  }
  throw new Error("网段里没有可用地址了");
}

/**
 * 节点自主加入：节点本地生成密钥，只把公钥交给控制台。
 * 控制台负责分配地址、把它加进服务端接口，并返回完整配置。
 */
export async function joinPeer(body) {
  const token = String(body?.token || "").trim();
  const publicKey = String(body?.pubkey || "").trim();
  const hostname = String(body?.hostname || "node").trim().slice(0, 40) || "node";

  if (!/^awa_[a-f0-9]{16,}$/i.test(token)) throw Object.assign(new Error("密钥格式不对"), { status: 400 });
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(publicKey)) throw Object.assign(new Error("公钥格式不对"), { status: 400 });

  const hash = crypto.createHash("SHA256").update(token).digest("hex");
  const row = db.prepare("SELECT * FROM authkeys WHERE hash = ?").get(hash);
  if (!row) throw Object.assign(new Error("密钥不存在（请重新生成）"), { status: 401 });
  if (row.used_at) throw Object.assign(new Error("该密钥已被使用"), { status: 401 });
  if (row.expires_at && row.expires_at < now()) throw Object.assign(new Error("密钥已过期"), { status: 401 });

  const pf = backend().profile?.() || {};
  const subnet = pf.subnet || cfg.meshCidr;
  const address = allocAddress(subnet);
  const id = "d_" + crypto.randomBytes(5).toString("hex");
  const t = now();

  db.prepare(`INSERT INTO devices(id,name,mesh_ip,hostname,os,client_ver,tags,roles,path,latency_ms,relay,last_seen,key_fp,created_at,demo)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`)
    .run(id, hostname, address, hostname, "", "", row.tag || "", "node", "", null, null, null, publicKey, t);
  db.prepare("INSERT INTO wg_peers(device_id,private_key,public_key,address,created_at) VALUES(?,?,?,?,?)")
    .run(id, "", publicKey, address, t);
  db.prepare("UPDATE authkeys SET used_at = ? WHERE id = ?").run(t, row.id);

  // 节点上报的公网 endpoint（有则记下，用于全网状直连）
  const selfEndpoint = String(body?.endpoint || "").trim().slice(0, 120);
  const wgPort = Number(body?.port || 0) || null;
  const nodeToken = issueNodeToken(id, "nt_");
  if (selfEndpoint) {
    db.prepare("UPDATE devices SET endpoint = ?, reported_endpoint = ?, wg_port = ? WHERE id = ?")
      .run(selfEndpoint, selfEndpoint, wgPort, id);
  }

  // Endpoint 没填时，用请求 Host 兜底推导（面板域名/IP + wg 端口）
  let endpoint = pf.endpoint || "";
  if (!endpoint && body?._host) {
    const hostOnly = String(body._host).split(":")[0];
    endpoint = `${hostOnly}:${process.env.AWA_WG_PORT || 51820}`;
  }
  if (!endpoint) throw Object.assign(new Error("控制台还没填 Endpoint（设置 → WireGuard 服务端），请先填公网地址:端口"), { status: 400 });

  let applied = false;
  if (isManaged()) {
    try {
      const devRow = db.prepare("SELECT routes FROM devices WHERE id = ?").get(id);
      await wg.addPeer(publicKey, address, splitRoutes(devRow?.routes));
      if (selfEndpoint) await wg.sh("wg", ["set", wg.iface, "peer", publicKey, "endpoint", selfEndpoint]);
      applied = true;
    } catch (e) {
      addEvent("device", `加 peer 失败（${e.message}），已下发配置，需在服务端手动补一条`, id);
    }
  }
  addEvent("device", `${hostname} 通过配置加入（${address}）${applied ? "" : " · 服务端接口未接管，需手动加 peer"}`, id);

  return {
    id, name: hostname, address,
    prefix: subnet.split("/")[1] || "24",
    serverPub: pf.serverPub || setting("wg_server_pub"),
    endpoint,
    mtu: pf.mtu || 1420,
    dns: pf.dns || "",
    // 客户端要能访问「网关设备发布的网段」，所以把它们一并写进 AllowedIPs
    allowedIps: [subnet, ...new Set([
      ...(pf.lanRoutes ? pf.lanRoutes.split(",").map(x => x.trim()).filter(Boolean) : []),
      ...db.prepare("SELECT routes FROM devices WHERE revoked_at IS NULL AND IFNULL(routes,'') != ''").all()
        .flatMap(r => splitRoutes(r.routes)),
    ])].join(","),
    applied,
    nodeToken,
  };
}


/** 节点用 nodeToken 拉取全网 peer 列表，用于打全直连 */

/** 控制台自身的 WireGuard endpoint（节点把别的节点当"经控制台"时会用它） */
function hubEp(hostHeader) {
  // 顺序很重要：设置里明确写了 Endpoint（域名）就用它。
  // 之前先看 profile、再退回请求头 Host，节点用 IP 访问面板时会被下回 IP。
  const configured = String(setting("wg_endpoint") || "").trim();
  if (configured) {
    const port = process.env.AWA_WG_PORT || setting("wg_port") || 51820;
    return configured.includes(":") ? configured : `${configured}:${port}`;
  }
  try {
    const bk = backend();
    const pf = bk.profile ? (bk.profile() || {}) : {};
    const ep = String(pf.endpoint || "").trim();
    if (ep) return ep;
  } catch { /* ignore */ }
  const host = process.env.AWA_PUBLIC_HOST || String(hostHeader || "").split(":")[0] || "";
  return host ? `${host}:${process.env.AWA_WG_PORT || setting("wg_port") || 51820}` : "";
}

/** 从 endpoint 里剥出主机名（支持 `[v6]:port` / `host:port` / 裸 host） */
function hostOfEp(ep) {
  return String(ep || "").replace(/^\[/, "").replace(/\]:\d+$/, "").replace(/:\d+$/, "");
}

/**
 * 控制台自己可能被节点写成 endpoint 的主机名集合，用来判断「这条链路是不是经控制台」。
 * 多个来源都收：后端 profile、面板设置 wg_endpoint、环境变量、cfg.publicHost。
 * 抽成函数是因为 peersForNode 也要用 —— 之前那边直接引用了另一个函数里的 hubHosts，
 * 作用域外 → ReferenceError，/api/join/state 500，节点拿不到对端表（0.49.59 修）。
 */
function hubHostSet() {
  const out = new Set();
  try {
    const bk = backend();
    const pf = bk.profile ? (bk.profile() || {}) : {};
    for (const v of [pf.endpoint, setting("wg_endpoint"), process.env.AWA_PUBLIC_HOST, cfg.publicHost]) {
      const h = hostOfEp(v);
      if (h) out.add(h);
    }
  } catch { /* ignore */ }
  return out;
}

function rowMeshIp(r) {
  return r.mesh_ip && String(r.mesh_ip).includes(".");
}

/**
 * 控制台自己的 WG 公钥：优先读内核，读不到（wg 没装好 / 一时失败 / 非 Linux 开发机）
 * 就回退到库里保存的 builtin 公钥。
 * 不回退的话 state 脚本会一条对端下发都没有 —— 节点等于拿不到控制台入口。
 */
let pubKeyCache = { key: "", at: 0 };

async function consolePublicKey() {
  // 每个 state 请求最多会问两次；30 秒内复用，少 spawn 一次 wg
  if (pubKeyCache.key && Date.now() - pubKeyCache.at < 30_000) return pubKeyCache.key;
  const live = isManaged() ? await wg.selfPublicKey().catch(() => "") : "";
  if (live) { pubKeyCache = { key: live, at: Date.now() }; return live; }
  try {
    const pf = backend().profile ? (backend().profile() || {}) : {};
    if (pf.mode === "custom") return "";                 // 自定义服务端时控制台不是 WG 服务端
    const k = String(pf.builtin?.serverPub || pf.serverPub || setting("wg_server_pub") || "");
    if (k) pubKeyCache = { key: k, at: Date.now() };
    return k;
  } catch {
    return setting("wg_server_pub") || "";
  }
}

export async function peersForNode(nodeToken, hostHeader) {
  const hash = crypto.createHash("SHA256").update(String(nodeToken || "")).digest("hex");
  const self = db.prepare("SELECT * FROM devices d WHERE d.node_token = ?").get(hash);
  if (!self) throw Object.assign(new Error("节点凭据无效"), { status: 401 });
  if (self.revoked_at) throw Object.assign(new Error("该设备已吊销，请清理本机配置"), { status: 401 });

  const rows = db.prepare(`
    SELECT d.id, d.name, d.mesh_ip, d.endpoint, d.wg_port, d.routes, d.roles, d.p2p, p.public_key
    FROM devices d JOIN wg_peers p ON p.device_id = d.id
    WHERE d.revoked_at IS NULL`).all();

  // P2P 关闭（全局或单台）时，仍然下发 /32 对端，但 endpoint 一律指向控制台自己 ——
  // 这样节点上**已经装好的旧脚本**也会在下一轮把 endpoint 改对，不需要登机器重装脚本。
  // 数据流：A → 控制台 → B（控制台需要 ip_forward=1，启动时自动开）。
  const p2pGlobal = setting("p2p") === "1";   // 默认经控制台转发（最稳）；确认两台能直连再逐台开
  const hubEndpoint = self.hub_endpoint || hubEp(hostHeader);
  // 控制台自己的入口地址。「控制台」那条对端只能用这个 —— 用 hubEndpoint 会把绑了 hub 的节点
  // 指向 hub 的地址，等于让节点去跟 hub 握手却以为在跟控制台握手（0.49.60 修的）。
  const consoleEp = hubEp(hostHeader);
  // 直连判定要用到「控制台自己的主机名」，必须在下面 p2p 直连那段之前就绪
  const hubHosts = hubHostSet();

  // 关键：直连地址优先用「控制台内核当前看到的 endpoint」，而不是数据库里可能过期的记录。
  // 节点重启后 listen-port 会变，数据库里的旧端口会让所有对端打进黑洞（发得出去、收不到回包）。
  const liveEp = new Map();
  if (isManaged()) {
    try {
      const dump = await wg.dump();
      for (const p of dump) if (p.endpoint) liveEp.set(p.publicKey, p.endpoint);
    } catch { /* 读不到就用数据库的 */ }
  }

  // 多 hub（第一步）：如果这台设了 hub_id，就只跟那个 hub 建对端，
  // 其余节点由 hub 转发；hub 自己则保留所有节点，负责转发。
  const hubDev = self.hub_id ? db.prepare("SELECT * FROM devices WHERE id = ? AND revoked_at IS NULL").get(self.hub_id) : null;

  const isHubSelf = String(self.roles || "").includes("hub");
  const peers = rows
    .filter(r => {
      if (r.id === self.id) return false;
      if (hubDev) return r.id === hubDev.id;                    // 普通节点：只连自己的 hub
      if (String(self.roles || "").includes("hub")) return true; // hub：连所有节点 + 其它 hub
      return p2pGlobal && r.p2p !== 0 ? true : !!rowMeshIp(r);
    })
    .map(r => {
      const dbEp = r.endpoint
        ? (r.endpoint.includes(":") ? r.endpoint : `${r.endpoint}:${r.wg_port || 51820}`)
        : "";
      let dead = {};
      try { dead = JSON.parse(self.peer_health || "{}"); } catch { /* ignore */ }
      // 直连只有在「全局开了 + 这台允许 + 上一轮握手成功」三者都满足时才用；
      // 任何一项不满足一律走控制台（能通优先于快）。
      // 固定走控制台，不做任何「自动切直连」的尝试。
      // 之前按上一轮握手结果来回切，会出现「好两分钟又断」的抖动：
      // 切直连 → 不通 → 下一轮切回 → 又通 → 再切走…… 用户体验就是反复掉线。
      const usable = false;
      const direct = usable ? (liveEp.get(r.public_key) || dbEp) : "";
      const isMyHub = hubDev && r.id === hubDev.id;
      const meshNet = (cfg.meshCidr || "10.88.0.0/24");
      return {
        name: r.name,
        address: r.mesh_ip,
        publicKey: r.public_key,
        // 接 hub 的节点：把整个 mesh 交给 hub 转发，否则只能访问 hub 自己那一个 IP
        allowed: isMyHub
          ? [meshNet, ...splitRoutes(r.routes)].filter(Boolean).join(",")
          : allowedFor(r),
        routes: splitRoutes(r.routes),
        // hub 设备是"第二服务端"：它必须能直连到每个节点，否则转发绕回控制台，控制台一挂就断
        endpoint: isHubSelf ? (liveEp.get(r.public_key) || dbEp || "") : (direct || hubEndpoint || ""),
      };
    });

  // hub 模式：普通节点只保留「控制台」这一个对端（allowed-ips 覆盖整个 mesh）。
  // 多个 /32 对端并存时，内核会按最具体的路由选 peer，很容易出现「某几台通、某几台不通」，
  // 收敛成一个对端后行为完全确定。
  const serverPubOnly = await consolePublicKey();
  // 只有「没绑 hub」的普通节点才收敛成单控制台对端；绑了 hub 的要保留 hub 对端
  if (serverPubOnly && !String(self.roles || "").includes("hub") && !hubDev) {
    const routes = db.prepare("SELECT routes FROM devices WHERE revoked_at IS NULL AND IFNULL(routes,'') != ''").all()
      .flatMap(r => splitRoutes(r.routes));
    const allowed = [cfg.meshCidr || "10.88.0.0/24", ...new Set(routes)].join(",");
    // ── 路径选择器：直连 / 中继 / 控制台，按实测 RTT 选一条，带滞回自动切换 ──
    // WireGuard 内核只按「最具体前缀」选路，不认延迟。所以「选最优」必须在这里算：
    // 给目的地发一条 /32，endpoint 指向当前最快的入口；不想走快路径就不发 /32，
    // 流量自然落到控制台那条 /24（保底，永远在）。
    const p2pRtt = (() => { try { return JSON.parse(self.p2p_rtt || "{}"); } catch { return {}; } })();
    const failMap = (() => { try { return JSON.parse(self.peer_fail || "{}"); } catch { return {}; } })();
    const choice = (() => { try { return JSON.parse(self.path_choice || "{}"); } catch { return {}; } })();
    const tNow = Math.floor(Date.now() / 1000);
    const autoPath = setting("p2p_direct") !== "0";     // 一个开关：自动选路
    const candidates = [];
    const directPeers = [];
    const nextChoice = {};
    const dbg = [];     // 每台设备为什么进/不进候选，/api/join/cands?debug=1 直接看

    // 能承载 WireGuard 的中继：必须已经借出端口（frp UDP），否则它只是 DERP，走不了 wg
    const relayCands = db.prepare("SELECT name, addr, borrow_port FROM relays WHERE enabled = 1 AND borrow_ready = 1 AND IFNULL(borrow_port,0) > 0").all()
      .map((r) => {
        const h = hostOfEp(String(r.addr || ""));
        return { name: r.name, host: h, ep: h ? `${h}:${r.borrow_port}` : "" };
      })
      .filter((r) => r.host && r.ep);

    if (autoPath) {
      let health = {};
      try { health = JSON.parse(self.peer_health || "{}"); } catch { /* ignore */ }

      for (const r of rows) {
        if (r.id === self.id || r.p2p === 0) continue;
        const dEp = liveEp.get(r.public_key)
          || (r.endpoint ? (r.endpoint.includes(":") ? r.endpoint : `${r.endpoint}:${r.wg_port || 51820}`) : "");
        const dHost = dEp ? hostOfEp(dEp) : "";
        const usable = dHost && !hubHosts.has(dHost);
        const dRtt = usable ? Number(p2pRtt[dHost] || 0) : 0;
        const hs = Number(health[r.public_key] || 0);
        const failAt = Number(failMap[r.public_key] || 0);
        const cooling = failAt > 0 && (tNow - failAt) < 1800;   // 刚失败过，30 分钟内不再试

        // 候选路径：rtt 越小越优先；中继加 8ms 惩罚，同延迟时优先直连
        const paths = [];
        // 只有「真的握手成功过」才允许接管路由。ping 通只代表 ICMP 能到，
        // 跨境/代理/NAT 环境下 UDP 经常走另一条路（实测 91 KiB 发出去、0 B 回来）。
        // 光凭 RTT 就上 /32 = 把目标打成黑洞。
        if (usable && hs === 1) paths.push({ via: "direct", ep: dEp, rtt: dRtt || 1 });
        for (const rl of relayCands) {
          const rr = Number(p2pRtt[rl.host] || 0);
          if (rr > 0) paths.push({ via: "relay", ep: rl.ep, rtt: rr + 8, name: rl.name });
        }

        if (!paths.length) {
          // 还没测到快路径：让节点去 ping（直连主机 + 中继主机），下一轮再决定
          if (usable) candidates.push({ host: dHost, name: r.name });
          for (const rl of relayCands) candidates.push({ host: rl.host, name: rl.name });

          // 探测 peer：给候选配一条 allowed-ips 指向 RFC5737 保留地址（192.0.2.x）的对端。
          // 保活包会触发握手 —— 通了就证明这条 UDP 路真的可用；
          // 但因为 allowed-ips 是假地址，**真实流量一个都不会走它**，仍走控制台 /24。
          // 下一轮握手成功（peer_health=1）才换成真的 /32，避免「先黑洞两分钟」。
          // 不再要求「ICMP 先通」才探测：跨境线路上 ICMP 和 UDP 经常不是一条路，
          // 拿 ping 当门槛会把本来能直连的对漏掉。探测 peer 的 allowed-ips 是假地址
          // （192.0.2.x），真实流量一个都不走它，所以「试错」是零成本的。
          if (usable && hs === 0 && !cooling) {
            const oct = Number(String(r.mesh_ip || "").split(".").pop()) || 250;
            directPeers.push({
              name: `${r.name}（探测）`, address: r.mesh_ip, publicKey: r.public_key,
              allowed: `192.0.2.${oct}/32`, routes: [], endpoint: dEp, probe: true,
            });
          }
          dbg.push({ name: r.name, host: dHost, usable, hs, rtt: dRtt, why: usable ? "候选" : "无 endpoint 或指向控制台" });
          continue;
        }
        if (cooling) continue;

        paths.sort((a, b) => a.rtt - b.rtt);
        const best = paths[0];
        // 滞回：老路径还在、且没比最优慢 30ms 以上，就保持不动，避免来回抖
        let pick = best;
        const cur = choice[r.mesh_ip];
        if (cur) {
          const same = paths.find((x) => x.via === cur.via);
          if (same && best.rtt + 30 >= same.rtt) pick = same;
        }
        // 路径变了就记一条事件，面板上能看见「什么时候为什么切」
        if (cur && cur.via !== pick.via) {
          const label = { direct: "直连", relay: "中继", console: "控制台" };
          addEvent("device", `${r.name} 路径切换：${label[cur.via] || cur.via} → ${label[pick.via] || pick.via}（${Math.round(pick.rtt)}ms）`, r.id);
        }
        nextChoice[r.mesh_ip] = { via: pick.via, rtt: Math.round(pick.rtt), at: tNow };
        dbg.push({ name: r.name, host: dHost, usable, hs, rtt: dRtt, via: pick.via, why: "已选路" });
        directPeers.push({
          name: r.name, address: r.mesh_ip, publicKey: r.public_key,
          allowed: `${r.mesh_ip}/32`, routes: [], endpoint: pick.ep, via: pick.via,
        });
      }

      // 记住这轮的选择（下一轮滞回要用），限制体积
      const slim = JSON.stringify(nextChoice).slice(0, 4000);
      if (slim !== String(self.path_choice || "")) {
        try { db.prepare("UPDATE devices SET path_choice = ? WHERE id = ?").run(slim, self.id); } catch { /* ignore */ }
      }
    }


    // 备用入口（第二服务端）。必须排除「自己」：hub 节点如果把自己当备用入口，
    // 会给自己下发一条指向自己公钥的 peer（allowed = 整段 mesh），自环黑洞 ——
    // usa 那台上就出现过这种 peer。同时要求 hub 不是本机、且真的配了公网地址。
    const fb = db.prepare(`SELECT d.name, d.endpoint, d.wg_port, p.public_key
      FROM devices d JOIN wg_peers p ON p.device_id = d.id
      WHERE d.revoked_at IS NULL AND IFNULL(d.roles,'') LIKE '%hub%'
        AND d.id != ?
        AND IFNULL(d.endpoint,'') != '' AND IFNULL(p.public_key,'') != ''
      ORDER BY d.name LIMIT 1`).get(self.id);
    return {
      self: {
        name: self.name,
        address: self.mesh_ip,
        endpoint: self.endpoint || "",
        roles: String(self.roles || "node").split(",").filter(Boolean),
        routes: splitRoutes(self.routes),
        // 节点侧守护用：控制台健康检查地址 + 备用入口（hub）
        healthUrl: `${publicBase({ headers: { host: hostHeader } })}/api/health`,
        // 控制台自己的公钥。空 = 这次没取到（wg 一时读不到 / 自定义服务端），
        // 节点脚本据此决定「要不要清理对端」——取不到就绝不清，否则会把控制台对端删掉（0.49.63）
        consoleKey: serverPubOnly || "",
        // 网关发布出去的网段：节点侧必须自己 `ip route replace X dev awa0`，
        // 因为 `wg set allowed-ips` 只改加密路由，不碰内核路由表（wg-quick 才会加）。
        // 与节点自身 connected 网段重叠的发布网段不下发：
        // 例：openwrt 发布 10.0.0.0/16，而 Oracle 节点自己的内网就是 10.0.0.0/24，
        // 硬塞一条 /16 会把这些节点对同 VCN 其他子网的访问全部劫持进隧道。
        // 下发「要进隧道的网段」有三条硬规则（0.49.97 事故后定的）：
        // 1) 节点还没上报本机网段时，**一条都不下发** —— 宁可少一条路由，也不能把别人的 LAN 指进隧道；
        //    曾经就是这一步没保守，给 openwrt 自己下发了它自己的 LAN 网段，家里整个断网。
        // 2) /32 主机路由可以下发：比节点自己的 connected /24 更具体，压得过。
        // 3) 整段只要和本机任一网段重叠就跳过（会劫持对方 VCN / LAN）。
        routeNets: (() => {
          // 规则 -1（最高优先级）：网关设备一条路由都不下发。
          // 它就是流量的终点，不需要「去某个网段」的路由；而任何一条下发都可能顶掉它自己的
          // connected 路由 —— 0.49.96 就是这样把 openwrt 后面整个内网搞掉线的。
          // 判据：自己发布了网段 = 它是网关。
          if (splitRoutes(self.routes || "").length) return [];
          const mine = splitRoutes(self.local_nets || "");
          if (!mine.length) return [];           // 规则 1：未知就不动
          // 规则 0：自己发布的网段绝不能发回给自己 —— 否则它的流量会指向 awa0 再绕回自己，成环。
          // （openwrt 发布 10.0.0.109/32 时，它自己也会收到这条，然后 ping 不通自己的 LAN 设备）
          const own = new Set(splitRoutes(self.routes || ""));
          return [...new Set(routes)].filter((n) => n && n !== String(cfg.meshCidr || "10.88.0.0/24")
            && !own.has(n)
            && (n.endsWith("/32") || !mine.some((l) => netsOverlap(l, n))));
        })(),
        // 让节点自己 ping 一遍这些主机，通不通由它说了算（控制台不装探针）
        p2pCandidates: candidates,
        p2pDebug: dbg,
        autoPath,
        fallback: fb ? {
          name: fb.name,
          publicKey: fb.public_key,
          endpoint: fb.endpoint.includes(":") ? fb.endpoint : `${fb.endpoint}:${fb.wg_port || 51820}`,
          allowed,
        } : null,
      },
      peers: [
        {
          name: "控制台",
          address: String(cfg.meshCidr || "10.88.0.0/24").replace(/\.\d+\/\d+$/, ".1"),
          publicKey: serverPubOnly,
          allowed,
          routes: [],
          endpoint: consoleEp || "",
        },
        // 自动选路：每个目的地一条 /32，endpoint 由路径选择器按实测 RTT 决定（直连/中继）；
        // 没测到快路径就不发 /32，流量走控制台那条 /24
        ...directPeers,
      ],
    };
  }

  // 关键：把「控制台自己」也作为一个对端下发。
  // 否则节点同步时会把部署时写入的控制台 peer 当成"控制台不认的"删掉，从此谁也连不上控制台。
  const serverPub = await consolePublicKey();
  if (serverPub && !peers.some(x => x.publicKey === serverPub)) {
    peers.unshift({
      name: "控制台",
      address: String(cfg.meshCidr || "10.88.0.0/24").replace(/\.\d+\/\d+$/, ".1"),
      publicKey: serverPub,
      allowed: cfg.meshCidr || "10.88.0.0/24",
      routes: [],
      endpoint: consoleEp || "",
    });
  }

  return {
    self: {
      name: self.name,
      address: self.mesh_ip,
      endpoint: self.endpoint || "",
      roles: String(self.roles || "node").split(",").filter(Boolean),
      routes: splitRoutes(self.routes),
      consoleKey: serverPub || "",
    },
    peers,
  };
}

/** 节点每次刷新时顺带上报自己的 endpoint（公网 IP 可能变） */
export async function updateNodeEndpoint(nodeToken, endpoint, port, tsIp, lanCidr, lanIp, listenPorts, hubRtt, peerHealth, p2pRtt, subnets) {
  const hash = crypto.createHash("SHA256").update(String(nodeToken || "")).digest("hex");
  const self = db.prepare("SELECT * FROM devices WHERE node_token = ?").get(hash);
  if (!self) throw Object.assign(new Error("节点凭据无效"), { status: 401 });

  // 节点自报的内网网段：面板据此自动推断「哪个源站属于哪台设备」并联动网关
  if (lanCidr !== undefined) {
    const v = String(lanCidr || "").split(",").map(x => x.trim())
      .map(cidrFromAddr).filter(Boolean).slice(0, 6)
      .filter((x, i, a) => a.indexOf(x) === i).join(",");
    const before = String(self.lan_cidr || "");
    db.prepare("UPDATE devices SET lan_cidr = ? WHERE id = ?").run(v || null, self.id);
    if (before !== (v || "")) syncAutoGateways().catch(() => {});
  }

  if (subnets) {
    // 节点自己报上来的 connected 网段（ip route show scope link），
    // 用来判断「发布的网段会不会和它本机内网打架」—— 只有节点知道自己的内网。
    const clean = String(subnets).split(/[\s,]+/)
      .map((x) => x.trim())
      .filter((x) => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(x))
      .slice(0, 20);
    db.prepare("UPDATE devices SET local_nets = ? WHERE id = ?").run(clean.join(","), self.id);
  }
  if (p2pRtt) {
    // 节点上报的是 "host:rtt,host:rtt"（故意不用 JSON：省掉一层 shell 转义）
    const clean = {};
    for (const part of String(p2pRtt).split(",")) {
      const i = part.lastIndexOf(":");
      if (i <= 0) continue;
      const h = part.slice(0, i).trim();
      const v = Number(part.slice(i + 1));
      if (/^[0-9a-fA-F.:\[\]]{3,64}$/.test(h) && Number.isFinite(v) && v > 0) {
        clean[h] = Math.round(v);
      }
    }
    db.prepare("UPDATE devices SET p2p_rtt = ? WHERE id = ?").run(JSON.stringify(clean).slice(0, 4000), self.id);
  }
  if (peerHealth) {
    try {
      const obj = JSON.parse(String(peerHealth));
      db.prepare("UPDATE devices SET peer_health = ? WHERE id = ?")
        .run(JSON.stringify(obj).slice(0, 4000), self.id);
    } catch { /* 不是合法 JSON 就忽略 */ }
  }

  if (hubRtt) {
    // "relayId:rtt,console:rtt" → 选最快的入口写进设备
    const map = {};
    for (const part of String(hubRtt).split(",")) {
      const [id, v] = part.split(":");
      if (id) map[id] = Number(v) || 0;
    }
    // 自动选 hub：某个 hub 明显更快才切，避免来回抖
    try {
      let bestHub = null;
      for (const d of db.prepare("SELECT id, name, endpoint, roles FROM devices WHERE revoked_at IS NULL AND IFNULL(roles,'') LIKE '%hub%'").all()) {
        const rtt = Number(map[d.id] || 0);
        if (rtt > 0 && rtt < 150 && (!bestHub || rtt < bestHub.rtt)) bestHub = { id: d.id, rtt };
      }
      // hub 故障切换：当前 hub 连续两轮没握手 → 退回控制台
      if (self.hub_id && map && Object.keys(map).length) {
        const hubPeer = db.prepare("SELECT p.public_key FROM wg_peers p WHERE p.device_id = ?").get(self.hub_id);
        const key = hubPeer && hubPeer.public_key;
        if (key && map[key] === 0) {
          const miss = Number(self.hub_miss || 0) + 1;
          db.prepare("UPDATE devices SET hub_miss = ? WHERE id = ?").run(miss, self.id);
          if (miss >= 2) {
            db.prepare("UPDATE devices SET hub_id = NULL, hub_miss = 0 WHERE id = ?").run(self.id);
            addEvent("device", `${self.name} 的 hub 连续 2 轮无握手，已回落控制台`, self.id);
          }
        } else if (key) {
          db.prepare("UPDATE devices SET hub_miss = 0 WHERE id = ?").run(self.id);
        }
      }

      // 默认关闭。开着的话，只要某台标了 hub 的设备 RTT 比控制台低 30%，
      // 节点就会被静默绑过去 —— 而那台 hub 如果没给这个节点配 peer，
      // 节点就变成「发得出去、收不回来」的孤儿（实测 0 B received）。
      // 省几十毫秒不值得冒「整台失联」的风险，要就近接入请手动绑。
      const autoHub = setting("autoHub") === "1";
      let switchMap = {};
      try { switchMap = JSON.parse(setting("hub_switch_at") || "{}"); } catch { /* ignore */ }
      const lastSwitch = Number(switchMap[self.id] || 0);
      const consoleRtt = Number(map.console || 0) || 9999;
      if (autoHub && bestHub && bestHub.rtt < consoleRtt * 0.7 && self.hub_id !== bestHub.id
          && (now() - lastSwitch > 600)) {
        db.prepare("UPDATE devices SET hub_id = ? WHERE id = ?").run(bestHub.id, self.id);
        switchMap[self.id] = now();
        setting("hub_switch_at", JSON.stringify(switchMap).slice(0, 4000));
        addEvent("device", `${self.name} 自动接入更快的 hub（${bestHub.rtt}ms vs 控制台 ${consoleRtt}ms）`, self.id);
      }
    } catch { /* ignore */ }

    const best = pickHub(self, map, "");
    if (best) {
      db.prepare("UPDATE devices SET hub_rtt = ?, hub_endpoint = ?, hub_at = ? WHERE id = ?")
        .run(JSON.stringify(map).slice(0, 500), best.endpoint, now(), self.id);
    }
  }

  if (listenPorts !== undefined) {
    const v = String(listenPorts || "").split(",").map(x => x.trim())
      .filter(x => /^\d{1,5}$/.test(x)).slice(0, 40).join(",");
    db.prepare("UPDATE devices SET listen_ports = ? WHERE id = ?").run(v || null, self.id);
  }

  if (lanIp !== undefined) {
    const v = String(lanIp || "").split(",").map(x => x.trim())
      .filter(x => /^\d{1,3}(\.\d{1,3}){3}$/.test(x)).slice(0, 8).join(",");
    db.prepare("UPDATE devices SET lan_ip = ? WHERE id = ?").run(v || null, self.id);
  }

  if (tsIp !== undefined) {
    const v = String(tsIp || "").trim().slice(0, 60);
    db.prepare("UPDATE devices SET ts_ip = ?, ts_at = ? WHERE id = ?").run(v || null, v ? now() : null, self.id);
  }

  // 自愈：对端在控制台被误删/清空时，节点只要还能上报，就自动把它加回来
  const alive = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(self.id);
  if (alive?.public_key && isManaged()) {
    try { await wg.addPeer(alive.public_key, alive.address, splitRoutes(self.routes)); } catch { /* ignore */ }
  }

  // 只要节点能打进来，就说明它活着 —— 先把心跳记上，再处理地址。
  // （之前 endpoint 为空时直接 return，导致"没公网 IP 的节点永远显示离线"）
  db.prepare("UPDATE devices SET last_hit = ?, last_seen = ? WHERE id = ?").run(now(), now(), self.id);

  const ep = String(endpoint || "").trim().slice(0, 120);
  if (!ep) return { ok: true, changed: false };
  const epFull = ep.includes(":") ? ep : `${ep}:${Number(port) || 51820}`;

  // 关键：节点自报的地址可能是**代理出口**。如果它和控制台从内核看到的源地址不一致，
  // 绝不能拿它去覆盖 wg 的 endpoint —— 否则控制台会把包发到代理那边，
  // 出现「节点能 ping 通控制台、控制台 ping 不通节点」的单向故障。
  let learned = "";
  const peer = db.prepare("SELECT public_key FROM wg_peers WHERE device_id = ?").get(self.id);
  if (isManaged() && peer?.public_key) {
    try { learned = await wg.endpointOf(peer.public_key); } catch { learned = ""; }
  }

  const h = (v) => String(v || "").replace(/^\[/, "").replace(/\]:\d+$/, "").replace(/:\d+$/, "");
  const mismatch = !!learned && h(learned) !== h(epFull);
  let effective = mismatch ? learned : epFull;

  // 没有公网 / 不能开端口：经控制台转发（节点只需要能到控制台）
  if (self.via_ts && self.ts_ip) {
    effective = `${self.ts_ip}:51820`;
  }

  // 用户把出口地址填成了域名（DDNS）：动态 IP 每次都变，节点自报的 IP 不能把域名冲掉，
  // 内核学到的旧 IP 也不能覆盖它。域名交给 wg 每轮重新解析，IP 变了自然跟上（0.49.65）
  const curHost = String(self.endpoint || "").split(":")[0];
  const keepName = /[a-z]/i.test(curHost);
  const nameEp = keepName
    ? (String(self.endpoint).includes(":") ? self.endpoint : `${self.endpoint}:${Number(port) || self.wg_port || 51820}`)
    : "";

  db.prepare("UPDATE devices SET endpoint = ?, reported_endpoint = ?, wg_port = ?, last_hit = ?, last_seen = ? WHERE id = ?")
    .run(keepName ? self.endpoint : effective, epFull, Number(port) || null, now(), now(), self.id);

  if (isManaged() && peer?.public_key) {
    if (self.via_ts && self.ts_ip) await wg.setEndpoint(peer.public_key, `${self.ts_ip}:51820`);
    else if (keepName) await wg.setEndpoint(peer.public_key, nameEp);
    else if (!mismatch) await wg.setEndpoint(peer.public_key, epFull);
  }
  return { ok: true, changed: self.endpoint !== effective, endpoint: effective, reported: epFull, mismatch };
}




/** 生成并落库节点凭据（同时存密文，方便之后原样再展示，不用轮换） */
function issueNodeToken(deviceId, prefix = "nt_") {
  const token = prefix + crypto.randomBytes(16).toString("hex");
  db.prepare("UPDATE devices SET node_token = ?, node_token_sealed = ? WHERE id = ?")
    .run(crypto.createHash("SHA256").update(token).digest("hex"), seal(token), deviceId);
  return token;
}

/** 取回这台设备当前的凭据；没有密文副本（老数据）就新签一个 */
function currentNodeToken(dev, prefix = "nt_") {
  const sealed = dev.node_token_sealed ? unseal(dev.node_token_sealed) : "";
  const hash = crypto.createHash("SHA256").update(sealed || "-").digest("hex");
  if (sealed && hash === dev.node_token) return { token: sealed, reused: true };
  return { token: issueNodeToken(dev.id, prefix), reused: false };
}



/** 一键修复 mesh 互通：写转发开关 + 放行 FORWARD + 回读实际值 */
export async function meshHeal() {
  const fsMod = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const steps = [];
  const val = (k) => { try { return fsMod.readFileSync(k, "utf8").trim(); } catch { return "?"; } };

  for (const k of ["/proc/sys/net/ipv4/ip_forward", "/proc/sys/net/ipv4/conf/all/forwarding"]) {
    if (val(k) === "1") { steps.push(`${k} 已是 1`); continue; }
    try { fsMod.writeFileSync(k, "1"); steps.push(`${k} → ${val(k)}`); }
    catch (e) { steps.push(`${k} 写入失败：${e.message}`); }
  }

  const rules = [
    ["-P", "FORWARD", "ACCEPT"],
    ["-I", "FORWARD", "-i", "awa0", "-o", "awa0", "-j", "ACCEPT"],
  ];
  for (const r of rules) {
    try { execFileSync("iptables", r, { timeout: 3000 }); steps.push(`iptables ${r.join(" ")} ✓`); }
    catch (e) { steps.push(`iptables ${r.join(" ")} 失败：${e.message}`); }
  }

  let policy = "?";
  try {
    const out = execFileSync("iptables", ["-S", "FORWARD"], { timeout: 3000 }).toString();
    policy = out.split("\n")[0] || "?";
  } catch { policy = "?"; }

  addEvent("system", "执行 mesh 互通修复");
  return { ipForward: val("/proc/sys/net/ipv4/ip_forward"), policy, steps };
}




/** 采样一次所有节点的连接状态（endpoint / 握手 / 流量），供「连接记录」查看 */
export async function sampleConnections() {
  if (!isManaged()) return 0;
  let dump = [];
  try { dump = await wg.dump(); } catch { return 0; }

  const rows = db.prepare(`SELECT d.id, d.name, d.endpoint, d.reported_endpoint, d.via_ts, d.p2p, d.p2p_miss, d.p2p_retry_at, p.public_key
    FROM devices d JOIN wg_peers p ON p.device_id = d.id WHERE d.revoked_at IS NULL`).all();
  const t = now();
  let n = 0;
  for (const r of rows) {
    const p = dump.find(x => x.publicKey === r.public_key);
    if (!p) continue;
    const path = (p.endpoint && r.endpoint && p.endpoint.split(":")[0] === r.endpoint.split(":")[0] ? "direct" : "relay");
    db.prepare("INSERT INTO conn_samples(device_id, at, endpoint, handshake, rx, tx, path) VALUES(?,?,?,?,?,?,?)")
      .run(r.id, t, p.endpoint || "", p.handshake || 0, p.rx || 0, p.tx || 0, path);
    n++;

    // P2P 自愈：开了直连却连续 3 分钟握不上手 → 自动回落中继，避免黑洞
    if (r.p2p !== 0 && !r.via_ts) {
      const age = t - (p.handshake || 0);
      if (!p.handshake || age > 600) {
        const miss = (r.p2p_miss || 0) + 1;
        db.prepare("UPDATE devices SET p2p_miss = ? WHERE id = ?").run(miss, r.id);
        if (miss >= 3) {
          db.prepare("UPDATE devices SET p2p = 0, p2p_miss = 0, p2p_retry_at = ? WHERE id = ?").run(t, r.id);
          addEvent("device", `${r.name} 直连 3 分钟没握手，已自动回落中继`, r.id);
        }
      } else if (r.p2p_miss) {
        db.prepare("UPDATE devices SET p2p_miss = 0 WHERE id = ?").run(r.id);
      }
    } else if (r.p2p === 0 && r.endpoint && (t - (r.p2p_retry_at || 0)) > 1800) {
      // 回落后每 30 分钟重试一次直连：能直连就切回，不能就再回落
      db.prepare("UPDATE devices SET p2p = 1, p2p_miss = 0, p2p_retry_at = ? WHERE id = ?").run(t, r.id);
      addEvent("device", `${r.name} 定时重试直连`, r.id);
    }
  }
  // hub 自愈：绑的 hub 自己都握不上手（连续 3 轮）→ 解绑，回落控制台。
  // 之前只有「节点上报 hubRtt」这一条触发路径：节点脚本不上报 hubRtt，就永远卡在一个死 hub 上，
  // 表现为「整片 mesh 都不通，但面板上每台都显示在线」（0.49.61）。
  // 只在 hub 真的失联时动手，且沿用 hub_switch_at 的冷却，不做来回切。
  const hubRows = db.prepare(`SELECT d.id, d.name, p.public_key FROM devices d
    JOIN wg_peers p ON p.device_id = d.id
    WHERE d.revoked_at IS NULL AND IFNULL(d.roles,'') LIKE '%hub%'`).all();
  const deadHubs = new Map();
  for (const h of hubRows) {
    const p = dump.find(x => x.publicKey === h.public_key);
    const age = p && p.handshake ? t - p.handshake : Infinity;
    if (!p || !p.handshake || age > 180) deadHubs.set(h.id, h.name);
  }
  if (deadHubs.size) {
    const bound = db.prepare("SELECT id, name, hub_id, hub_miss FROM devices WHERE IFNULL(hub_id,'') != '' AND revoked_at IS NULL").all();
    for (const b of bound) {
      if (!deadHubs.has(b.hub_id)) continue;
      const miss = Number(b.hub_miss || 0) + 1;
      if (miss >= 3) {
        db.prepare("UPDATE devices SET hub_id = NULL, hub_miss = 0, hub_endpoint = NULL WHERE id = ?").run(b.id);
        addEvent("device", `${b.name} 的 hub（${deadHubs.get(b.hub_id)}）连续 3 轮无握手，已自动回落控制台`, b.id);
      } else {
        db.prepare("UPDATE devices SET hub_miss = ? WHERE id = ?").run(miss, b.id);
      }
    }
  }

  // 内置中继的流量 = 所有对端收发之和（控制台就是星型中心）
  if (dump.length) {
    const bytes = dump.reduce((a, p) => a + (p.rx || 0) + (p.tx || 0), 0);
    try {
      db.prepare("UPDATE relays SET used_gb = ? WHERE id = 'r_builtin'").run(Math.round((bytes / 1024 ** 3) * 100) / 100);
    } catch { /* ignore */ }
  }

  return n;
}

/** 某台设备最近的连接记录（默认 3 天） */
export function connectionHistory(deviceId, days = 3) {
  const cut = now() - days * 86400;
  const rows = db.prepare("SELECT * FROM conn_samples WHERE device_id = ? AND at >= ? ORDER BY at DESC LIMIT 600").all(deviceId, cut);
  return rows.reverse();
}

/**
 * 流量日志：把「谁 → 谁 / 走的哪条路 / 多快 / 累计多少」整理成一张人眼能看懂的表。
 *
 * 数据来源都是真实的：
 *   conn_samples  —— 每分钟采样一次 wg dump（endpoint / handshake / rx / tx / path）
 *   devices       —— 角色（node/hub/gateway/relay）、mesh 地址、上报地址
 *   wg_peers      —— 对端公钥与 allowed-ips（决定路由表）
 *   relays        —— 中继入口（borrow_ready 的才真的能用）
 *   sites/tunnels —— 聚合入口与 Cloudflare 隧道
 */
export async function trafficSnapshot(hostHeader = "") {
  const t = now();
  const devices = db.prepare(`SELECT d.*, p.public_key FROM devices d
    LEFT JOIN wg_peers p ON p.device_id = d.id
    WHERE d.revoked_at IS NULL ORDER BY d.name`).all();
  const relays = db.prepare("SELECT * FROM relays WHERE enabled = 1").all();
  const relayHosts = relays
    .map(r => ({ name: r.name, host: String(r.addr || "").split(":")[0], ready: !!r.borrow_ready }))
    .filter(r => r.host);
  const sites = db.prepare("SELECT * FROM sites ORDER BY created_at DESC").all();
  const tunnels = db.prepare("SELECT * FROM tunnels").all();
  const tunByHost = new Map(tunnels.map(x => [String(x.hostname || "").toLowerCase(), x]));

  // 实时数据：面板打开就重新读一次内核，避免只靠 60 秒前的采样
  let dump = [];
  if (isManaged()) { try { dump = await wg.dump(); } catch { /* 读不到就退回采样 */ } }
  const live = new Map(dump.map(p => [p.publicKey, p]));

  // 控制台自己的 endpoint 主机 —— 用来判断「这条链路是不是经控制台」
  // 多个来源都收：面板设置、环境变量、wg_endpoint；一个都没配时才退回采样里的 path
  const hubHosts = hubHostSet();

  const roleOf = (d) => {
    const r = String(d.roles || "node");
    if (r.includes("hub")) return "Hub";
    if (r.includes("gateway")) return "网关";
    if (r.includes("relay")) return "中继";
    return "节点";
  };

  let newestSample = 0;
  const links = devices.map((d) => {
    const [cur, prev] = db.prepare("SELECT * FROM conn_samples WHERE device_id = ? ORDER BY at DESC LIMIT 2").all(d.id);
    if (cur?.at) newestSample = Math.max(newestSample, cur.at);
    const lp = d.public_key ? live.get(d.public_key) : null;

    const rx = lp ? (lp.rx || 0) : (cur?.rx || 0);
    const tx = lp ? (lp.tx || 0) : (cur?.tx || 0);
    const dt = prev ? Math.max(1, cur.at - prev.at) : 0;
    const delta = prev ? Math.max(0, ((cur.rx || 0) + (cur.tx || 0)) - ((prev.rx || 0) + (prev.tx || 0))) : 0;
    const rate = dt ? delta / dt : 0;

    const endpoint = lp?.endpoint || cur?.endpoint || d.endpoint || d.reported_endpoint || "";
    const host = String(endpoint).split(":")[0];
    const handshake = lp?.handshake || cur?.handshake || 0;
    const age = handshake ? Math.max(0, t - handshake) : null;
    const hitAge = d.last_hit ? t - d.last_hit : null;
    const online = (age !== null && age < 180) || (hitAge !== null && hitAge < 180);

    // 方式判定：中继入口 > 直连（endpoint 不是控制台）> 经控制台
    let method = "经控制台", via = "控制台 Hub", up = "hub";
    {
      const r = relayHosts.find(x => x.host && x.host === host);
      const isHubEp = !!host && hubHosts.has(host);
      if (r && r.ready) { method = "中继"; via = r.name; up = "relay"; }
      else if (isHubEp) { method = "经控制台"; via = "控制台 Hub"; up = "hub"; }
      else if (host && hubHosts.size) { method = "直连"; via = "P2P"; up = "direct"; }
      else if (cur?.path === "direct") { method = "直连"; via = "P2P"; up = "direct"; }
      else { method = "经控制台"; via = "控制台 Hub"; up = "hub"; }
    }

    let rttMap = {};
    try { rttMap = JSON.parse(d.hub_rtt || "{}"); } catch { /* ignore */ }
    const consoleRtt = Number(rttMap.console || 0) || null;

    const health = online ? (age !== null && age < 180 ? "在线" : "心跳在线") : "离线";

    return {
      id: d.id, name: d.name, role: roleOf(d),
      meshIp: d.mesh_ip || "", endpoint, method, via, up,
      age, rx, tx, rate, handshake, health, rttMs: consoleRtt,
      lanCidr: d.lan_cidr || "", routes: splitRoutes(d.routes),
      p2p: d.p2p !== 0,
      live: !!lp,
    };
  });

  // ---- 路径表：A → B 实际经过谁 ----
  const routeRows = [];
  for (const from of links) {
    for (const to of links) {
      if (from.id === to.id) continue;
      const direct = from.up === "direct" && to.up === "direct";
      const hops = [{ name: from.name, ip: from.meshIp, kind: "src" }];
      if (from.up === "relay") hops.push({ name: from.via, kind: "relay" });
      if (direct) {
        hops.push({ name: to.name, ip: to.meshIp, kind: "dst", direct: true });
      } else {
        hops.push({ name: "控制台", ip: "10.88.0.1", kind: "hub" });
        if (to.up === "relay") hops.push({ name: to.via, kind: "relay" });
        hops.push({ name: to.name, ip: to.meshIp, kind: "dst" });
      }
      const method = direct ? "直连" : "经控制台";
      const returnHops = hops.slice().reverse().map(h => ({
        ...h,
        kind: h.kind === "src" ? "dst" : h.kind === "dst" ? "src" : h.kind,
      }));
      const estMs = direct ? null : ((from.rttMs || 0) + (to.rttMs || 0) || null);
      const reason = direct
        ? "两端都能直连，包不经任何中间节点"
        : (from.up === "relay" || to.up === "relay"
          ? "有一端是经中继接入的，回程要由控制台统一 SNAT 才认得路"
          : "固定策略：节点只跟控制台建对端，包由控制台转发并 SNAT");
      routeRows.push({
        from: from.name, fromIp: from.meshIp, to: to.name, toIp: to.meshIp,
        cidr: `${to.meshIp || "?"}/32`, nextHop: direct ? to.meshIp : "控制台",
        method, hops, returnHops, reason, estMs,
      });
    }
    // 对方发布的 LAN 网段：一律经控制台（由网关那一侧再 NAT）
    for (const to of links) {
      if (to.id === from.id) continue;
      for (const c of to.routes) {
        const hopsLan = [
          { name: from.name, ip: from.meshIp, kind: "src" },
          { name: "控制台", ip: "10.88.0.1", kind: "hub" },
          { name: to.name + "（网关）", ip: to.meshIp, kind: "gateway" },
          { name: c, kind: "lan" },
        ];
        routeRows.push({
          from: from.name, fromIp: from.meshIp, to: to.name, toIp: to.meshIp, cidr: c,
          nextHop: "控制台", method: "经控制台", hops: hopsLan,
          returnHops: hopsLan.slice().reverse().map(h => ({ ...h, kind: h.kind === "src" ? "dst" : h.kind === "dst" ? "src" : h.kind })),
          reason: "对方把内网网段发布进了 mesh，最后一段由网关自己做 NAT",
        });
      }
    }
  }

  // 备用入口：有公网地址的 hub 设备。节点侧脚本会在控制台失联 300s 后切到它。
  const fbHub = db.prepare(`SELECT d.name, d.endpoint, d.reported_endpoint, d.wg_port FROM devices d
    WHERE d.revoked_at IS NULL AND IFNULL(d.roles,'') LIKE '%hub%'
      AND (IFNULL(d.endpoint,'') != '' OR IFNULL(d.reported_endpoint,'') != '')
    ORDER BY d.name LIMIT 1`).get();
  const fbAddr = fbHub ? (fbHub.endpoint || fbHub.reported_endpoint || "") : "";
  const fallback = fbHub && fbAddr
    ? { name: fbHub.name, endpoint: fbAddr.includes(":") ? fbAddr : `${fbAddr}:${fbHub.wg_port || 51820}` }
    : null;

  // 每台设备的「接入链路」：它到底连到誰、经过什么
  const uplinks = links.map(l => ({
    from: l.name, fromIp: l.meshIp, method: l.method, via: l.via,
    endpoint: l.endpoint, age: l.age, rate: l.rate, rttMs: l.rttMs,
    fallback,
    hops: l.up === "direct"
      ? [{ name: l.name, ip: l.meshIp, kind: "src" }, { name: "目标（直连）", kind: "dst" }]
      : [
        { name: l.name, ip: l.meshIp, kind: "src" },
        ...(l.up === "relay" ? [{ name: l.via, kind: "relay" }] : []),
        { name: "控制台", ip: "10.88.0.1", kind: "hub" },
      ],
  }));

  // 设备多时路径表是 O(n²)，给个上限，避免页面卡死（保留前 400 条，按设备名排序稳定）
  if (routeRows.length > 400) routeRows.length = 400;

  // ---- 对外入口：只列 awamesh 自己创建的站点，并给出「访客 → 源站」的完整链路 ----
  const sitesOut = sites.map((s) => {
    const targets = parseTargets(s.targets);
    const tun = tunByHost.get(String(s.hostname || "").toLowerCase());
    const tunnelMode = s.expose === "tunnel";
    const hops = [{ name: "访客", kind: "user" }];
    if (tunnelMode) {
      hops.push({ name: "Cloudflare 边缘", kind: "cf" });
      hops.push({ name: s.passthrough ? "隧道 → L4 透传" : "隧道 → cloudflared", kind: "tunnel" });
    } else {
      hops.push({ name: `DNS → 本机 :${s.expose_port || 80}`, kind: "direct" });
      hops.push({ name: `聚合入口 :${proxyPort()}`, kind: "proxy" });
    }
    if (!s.passthrough) hops.push({ name: "按主备/负载选源站", kind: "proxy" });
    targets.forEach((tg) => hops.push({ name: tg, kind: "origin" }));

    const targetHealth = targets.map(tg => ({
      target: tg,
      ok: healthOf(s.id, tg),           // undefined = 还没探测过
    }));
    const anyBad = targetHealth.some(x => x.ok === false);
    const allOk = targetHealth.length > 0 && targetHealth.every(x => x.ok === true);
    const health = tun?.health === "ok" ? "ok"
      : (anyBad ? "down" : allOk ? "ok" : (tun?.health || "unknown"));

    return {
      id: s.id,
      hostname: s.hostname,
      expose: tunnelMode ? "tunnel" : "direct",
      exposePort: s.expose_port || 80,
      passthrough: !!s.passthrough,
      mode: s.mode === "standby" ? "主备" : "负载均衡",
      upstreamHost: s.upstream_host || "",
      targets,
      targetHealth,
      hops,
      tunnelBackend: tun ? tun.backend : "",
      health,
      lastCheck: tun ? tun.last_check : null,
    };
  });

  const summary = {
    total: links.length,
    direct: links.filter(l => l.method === "直连").length,
    hub: links.filter(l => l.method === "经控制台").length,
    relay: links.filter(l => l.method === "中继").length,
    rate: links.reduce((a, l) => a + l.rate, 0),
    sites: sitesOut.length,
    origins: sitesOut.reduce((a, s) => a + s.targets.length, 0),
  };

  const events = db.prepare("SELECT * FROM events ORDER BY created_at DESC LIMIT 60").all()
    .map(e => ({ at: e.created_at, kind: e.type, text: e.message, deviceId: e.device_id }));

  return {
    updatedAt: t,
    live: live.size > 0,                                  // 本次是否读到了内核实时数据
    sampledAt: newestSample || null,
    stale: newestSample ? (t - newestSample > 180) : true, // 采样超过 3 分钟＝数据不新鲜
    summary, links, uplinks, fallback, routes: routeRows, sites: sitesOut, events,
  };
}







/* 全端口扫描改成后台任务：反代（Cloudflare/nginx）有 60~100 秒上限，同步等待必 504 */
const scanJobs = new Map();

export function startScanJob(host) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(host || ""))) throw new Error("要一个 IP");
  const id = "scan_" + crypto.randomBytes(5).toString("hex");
  const job = { id, host, state: "running", open: [], done: 0, total: 65535, startedAt: now() };
  scanJobs.set(id, job);
  // 只保留最近 20 个任务
  if (scanJobs.size > 20) {
    const oldest = [...scanJobs.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
    scanJobs.delete(oldest.id);
  }
  scanHostFull(host, 160).then((r) => {
    job.state = "done";
    job.open = r.open;
    job.reachable = r.reachable;
    job.hint = r.hint || "";
    job.done = 65535;
  }).catch((e) => {
    job.state = "error";
    job.error = e.message;
  });
  return { id, host, total: 65535 };
}

export function scanJobStatus(id) {
  const job = scanJobs.get(id);
  if (!job) throw Object.assign(new Error("任务不存在或已过期"), { status: 404 });
  return { id: job.id, host: job.host, state: job.state, open: job.open, total: job.total,
    error: job.error || "", reachable: job.reachable, hint: job.hint || "" };
}



/* ---------- 节点代扫：控制台到不了的内网，让那台设备自己扫 ---------- */

export function createNodeScan(deviceId, target, ports) {
  const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId);
  if (!dev) throw new Error("设备不存在");
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(target || ""))) throw new Error("目标 IP 不对");
  const plist = [...new Set(String(ports || "").split(/[,\s]+/).map(Number).filter(n => n > 0 && n < 65536))];
  if (!plist.length) throw new Error("要有端口列表");
  const id = "scan_" + crypto.randomBytes(5).toString("hex");
  db.prepare("INSERT INTO scan_jobs(id, device_id, target, ports, status, created_at) VALUES(?,?,?,?,?,?)")
    .run(id, dev.id, target, plist.join(","), "pending", now());
  return { id, device: dev.name, target, ports: plist.length };
}

export function nodeScanScript(nodeToken) {
  const hash = crypto.createHash("SHA256").update(String(nodeToken || "")).digest("hex");
  const dev = db.prepare("SELECT * FROM devices WHERE node_token = ?").get(hash);
  if (!dev) throw Object.assign(new Error("凭据无效"), { status: 401 });
  const job = db.prepare("SELECT * FROM scan_jobs WHERE device_id = ? AND status = 'pending' ORDER BY created_at LIMIT 1").get(dev.id);
  if (!job) return { script: "" };
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job.id);
  const server = "";   // 由调用方拼
  return { jobId: job.id, target: job.target, ports: job.ports.split(",") };
}

export function nodeScanResult(nodeToken, jobId, openPorts) {
  const hash = crypto.createHash("SHA256").update(String(nodeToken || "")).digest("hex");
  const dev = db.prepare("SELECT * FROM devices WHERE node_token = ?").get(hash);
  if (!dev) throw Object.assign(new Error("凭据无效"), { status: 401 });
  const job = db.prepare("SELECT * FROM scan_jobs WHERE id = ? AND device_id = ?").get(jobId, dev.id);
  if (!job) throw new Error("任务不存在");
  const open = String(openPorts || "").split(/[,\s]+/).map(Number).filter(Boolean).sort((a, b) => a - b);
  db.prepare("UPDATE scan_jobs SET status = 'done', result = ?, done_at = ? WHERE id = ?")
    .run(open.join(","), now(), job.id);
  return { ok: true, count: open.length };
}

export function nodeScanStatus(id) {
  const job = db.prepare("SELECT * FROM scan_jobs WHERE id = ?").get(id);
  if (!job) throw Object.assign(new Error("任务不存在"), { status: 404 });
  return {
    id: job.id, target: job.target, status: job.status,
    open: job.result ? job.result.split(",").map(Number) : [],
  };
}


/* ---------- 节点任务：一键把命令下发到设备执行 ---------- */

const TASK_KINDS = new Set(["install_frps", "onboard_relay", "rekey_frpc"]);

export function enqueueTask(deviceId, title, script, kind = "install_frps") {
  if (!TASK_KINDS.has(kind)) throw new Error("不允许的任务类型：" + kind);
  const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId);
  if (!dev) throw new Error("设备不存在");
  const id = "task_" + crypto.randomBytes(5).toString("hex");
  const body = `# awamesh-task: ${id}\n${script}`;
  db.prepare("INSERT INTO node_tasks(id, device_id, title, script, kind, status, created_at) VALUES(?,?,?,?,?,?,?)")
    .run(id, dev.id, String(title || "").slice(0, 80), body, kind, "pending", now());
  addEvent("device", `已向 ${dev.name} 下发任务：${title}`, dev.id);
  return { id, device: dev.name, title };
}

export function takeTask(nodeToken) {
  const hash = crypto.createHash("SHA256").update(String(nodeToken || "")).digest("hex");
  const dev = db.prepare("SELECT * FROM devices WHERE node_token = ?").get(hash);
  if (!dev) throw Object.assign(new Error("凭据无效"), { status: 401 });
  const t = db.prepare("SELECT * FROM node_tasks WHERE device_id = ? AND status = 'pending' ORDER BY created_at LIMIT 1").get(dev.id);
  if (!t) return { script: "" };
  if (!TASK_KINDS.has(String(t.kind || ""))) {
    db.prepare("UPDATE node_tasks SET status = 'rejected', output = '任务类型不在白名单' WHERE id = ?").run(t.id);
    return { script: "" };
  }
  db.prepare("UPDATE node_tasks SET status = 'running' WHERE id = ?").run(t.id);
  return { id: t.id, title: t.title, script: t.script };
}

export function taskResult(nodeToken, id, output) {
  try {
    if (/frps 已启动|Up \d+ seconds|Status: Up/i.test(String(output || ""))) {
      const t = db.prepare("SELECT title FROM node_tasks WHERE id = ?").get(id);
      if (t && /frps/i.test(t.title || "")) {
        db.prepare("UPDATE relays SET borrow_ready = 1 WHERE IFNULL(frps_task_id,'') = ?").run(id);
      }
    }
  } catch { /* ignore */ }
  const hash = crypto.createHash("SHA256").update(String(nodeToken || "")).digest("hex");
  const dev = db.prepare("SELECT * FROM devices WHERE node_token = ?").get(hash);
  if (!dev) throw Object.assign(new Error("凭据无效"), { status: 401 });
  db.prepare("UPDATE node_tasks SET status = 'done', output = ?, done_at = ? WHERE id = ? AND device_id = ?")
    .run(String(output || "").slice(0, 4000), now(), id, dev.id);
  return { ok: true };
}

export function taskStatus(id) {
  const t = db.prepare("SELECT * FROM node_tasks WHERE id = ?").get(id);
  if (!t) throw Object.assign(new Error("任务不存在"), { status: 404 });
  return { id: t.id, title: t.title, status: t.status, output: t.output || "" };
}


/** 节点上报「每个对端是否握手成功」，用于逐对决定走直连还是走控制台 */
export async function reportPeerHealth(nodeToken, map) {
  const hash = crypto.createHash("SHA256").update(String(nodeToken || "")).digest("hex");
  const dev = db.prepare("SELECT * FROM devices WHERE node_token = ?").get(hash);
  if (!dev) throw Object.assign(new Error("凭据无效"), { status: 401 });
  const clean = {};
  for (const [k, v] of Object.entries(map || {})) {
    if (/^[A-Za-z0-9+/]{42,44}=?$/.test(k)) clean[k] = Number(v) ? 1 : 0;
  }
  db.prepare("UPDATE devices SET peer_health = ? WHERE id = ?")
    .run(JSON.stringify(clean).slice(0, 4000), dev.id);
  // 握手失败的记下时间：同一对端 30 分钟内不再强塞 /32，避免「加了不通 → 撤 → 又加」的抖动
  let fail = {};
  try { fail = JSON.parse(dev.peer_fail || "{}"); } catch { /* ignore */ }
  const nowS = Math.floor(Date.now() / 1000);
  for (const [k, v] of Object.entries(clean)) {
    if (v === 1) delete fail[k];
    else fail[k] = nowS;
  }
  db.prepare("UPDATE devices SET peer_fail = ? WHERE id = ?")
    .run(JSON.stringify(fail).slice(0, 4000), dev.id);
  return { ok: true, peers: Object.keys(clean).length };
}

/** 到某个地址的链路诊断：路由 → ping → 常见端口 TCP，一次看清楚断在哪 */
export async function pathDiag(host) {
  const { execFileSync } = await import("node:child_process");
  const net = await import("node:net");
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(host || ""))) throw new Error("要一个 IP");

  const run = (cmd, args) => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8", timeout: 6000, stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch (e) {
      return `(失败) ${(e.stdout || "") + (e.stderr || "")}`.trim().slice(0, 400);
    }
  };

  const route = run("ip", ["route", "get", host]);
  const ping = run("ping", ["-c", "2", "-W", "2", host]);

  const tcp = async (port) => new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const fin = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch { /* ignore */ } resolve({ port, ok }); };
    sock.setTimeout(1200);
    sock.once("connect", () => fin(true));
    sock.once("timeout", () => fin(false));
    sock.once("error", () => fin(false));
    sock.connect(port, host);
  });
  const ports = [22, 80, 443, 8000, 8089, 10086];
  const results = await Promise.all(ports.map(tcp));

  const loggedIn = route.includes("awa0");
  return {
    host, route, ping,
    tcp: results,
    verdict: route.startsWith("(失败)")
      ? (results.some(r => r.ok) ? "容器里没有 ip 命令（不影响使用），端口可达" : "容器缺少 ip/ping 工具，无法判断路由；端口也不通")
      : (!loggedIn
          ? "没有走 mesh 的路由：这台设备的内网网段还没发布（设备 → ⋯ → 发布内网网段）"
          : (!results.some(r => r.ok) ? "路由对了但端口全不通：检查 openwrt 防火墙是否允许 awamesh → lan 转发" : "链路正常")),
  };
}

/** 单机全端口扫描（1-65535）：找出这台机器上所有在监听的服务 */
export async function scanHostFull(host, timeoutMs = 160) {
  const net = await import("node:net");
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(host || ""))) throw new Error("要一个 IP");
  const open = [];
  let next = 1;
  const step = () => new Promise((resolve) => {
    const port = next++;
    if (port > 65535) return resolve();
    const sock = new net.Socket();
    let done = false;
    const fin = (ok) => {
      if (done) return; done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      if (ok) open.push(port);
      resolve();
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => fin(true));
    sock.once("timeout", () => fin(false));
    sock.once("error", () => fin(false));
    sock.connect(port, host);
  });
  const worker = async () => { while (next <= 65535) await step(); };
  await Promise.all(Array.from({ length: 400 }, worker));
  open.sort((a, b) => a - b);

  let reachable = open.length > 0;
  let hint = "";
  if (!reachable) {
    // 一个端口都没连上：先判断是不是"根本到不了"，而不是"真的没服务"
    try {
      const { execFileSync } = await import("node:child_process");
      execFileSync("ping", ["-c", "1", "-W", "2", host], { stdio: "ignore", timeout: 4000 });
      reachable = true;
    } catch {
      reachable = false;
      hint = "控制台到这台机器不通：如果它在内网，先在这台设备的 ⋯ 菜单里点「发布内网网段」";
    }
  }
  return { host, open, scanned: 65535, reachable, hint };
}

/** 扫整个 /24 网段找开着的服务（并发 40，超时 400ms） */
export async function scanSubnet(cidr, ports, focusIp, hostsMode) {
  const net = await import("node:net");
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\/(\d{1,2})$/.exec(String(cidr || ""));
  if (!m) throw new Error("网段格式不对，例：10.0.0.0/24");
  const bits = Number(m[2]);
  const base3 = m[1];                      // a.b.c

  // /16 这种大网段不整段扫（6 万多台）。优先扫「设备自己 IP 所在的那个 /24」，
  // 用户的服务基本都在这一段里；需要扫别的段时前端会传 focus 指定。
  let target3 = base3;
  let note = "";
  if (bits >= 31) {
    // 主机路由：只测这一台
    const only = String(cidr).split("/")[0];
    const plist = [...new Set((ports && ports.length ? ports : [22, 80, 443, 3000, 5000, 8000, 8080, 8443, 9000, 9090, 5244]).map(Number).filter(Boolean))];
    const hits = [];
    for (const pt of plist) {
      const ok = await new Promise((resolve) => {
        const sock = new net.Socket();
        let done = false;
        const fin = (v) => { if (done) return; done = true; try { sock.destroy(); } catch { /* ignore */ } resolve(v); };
        sock.setTimeout(400);
        sock.once("connect", () => fin(true));
        sock.once("timeout", () => fin(false));
        sock.once("error", () => fin(false));
        sock.connect(pt, only);
      });
      if (ok) hits.push({ host: only, port: pt });
    }
    return { cidr, scanned: cidr, scannedCount: plist.length, note: `只扫了主机 ${only}`, found: hits };
  }
  if (bits < 24) {
    const f = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(String(focusIp || ""));
    if (f && ipInCidr(String(focusIp), cidr)) {
      target3 = f[1];
      note = `${cidr} 太大，只扫了本机所在的 ${target3}.0/24`;
    } else {
      note = `${cidr} 太大，只扫了第一段 ${target3}.0/24`;
    }
  }

  const DEFAULTS = [22, 80, 81, 443, 888, 1880, 3000, 3306, 5000, 5001, 5432, 6379,
    8000, 8080, 8081, 8088, 8090, 8096, 8123, 8443, 8888, 9000, 9001, 9090, 9091,
    9443, 10000, 32400, 41399, 5244];
  // 额外端口是「追加」，不是替换
  let plist = [...new Set([...DEFAULTS, ...(ports || [])].map(Number).filter(Boolean))];
  // 254 台 × 端口数，超过 8000 个探测就砍端口，保证 30 秒内出结果（在下面 hosts 定义后执行）
  const hosts = [];
  for (let i = 1; i <= 254; i++) hosts.push(`${target3}.${i}`);

  const checkOne = (host, port, tmo) => new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const fin = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch { /* ignore */ } resolve(ok ? { host, port } : null); };
    sock.setTimeout(tmo || 700);
    sock.once("connect", () => fin(true));
    sock.once("timeout", () => fin(false));
    sock.once("error", () => fin(false));
    sock.connect(port, host);
  });

  const pool = async (tasks, limit) => {
    const out = [];
    let i = 0;
    const worker = async () => {
      while (i < tasks.length) {
        const t = tasks[i++];
        const r = await t();
        if (r) out.push(r);
      }
    };
    await Promise.all(Array.from({ length: limit }, worker));
    return out;
  };

  // 两段式：先用少量端口（700ms）找出"活着的机器"，再只对这些机器扫其余端口。
  // 这样既能提高超时（不再漏掉忙的主机），又不会因为 254×31 太慢。
  const DISCOVER = [22, 80, 443, 8000, 8080];
  const live = new Set();
  const first = await pool(hosts.flatMap(h => DISCOVER.map(p => () => checkOne(h, p))), 120);
  first.forEach(r => live.add(r.host));

  const rest = plist.filter(p => !DISCOVER.includes(p));
  const second = live.size && rest.length
    ? await pool([...live].flatMap(h => rest.map(p => () => checkOne(h, p))), 120)
    : [];

  const found = [...first, ...second].sort((a, b) =>
    (a.host < b.host ? -1 : a.host > b.host ? 1 : a.port - b.port));

  return { cidr, scanned: `${target3}.0/24`, liveHosts: live.size, ports: plist.length, note, found };
}

/** 从部署端扫某台设备（或任意内网 IP）上开着的常见端口，方便挑源站 */
export async function scanPorts(host, extraPorts = []) {
  const net = await import("node:net");
  const common = [22, 80, 81, 443, 888, 1880, 3000, 3306, 5000, 5001, 5432, 6379, 8000, 8080, 8081, 8088, 8090, 8096, 8123, 8443, 8888, 9000, 9001, 9090, 9091, 9443, 10000, 32400, 41399, 5244];
  const ports = [...new Set([...common, ...extraPorts.map(Number).filter(Boolean)])];
  const check = (port) => new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const fin = (ok) => {
      if (done) return; done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok ? port : 0);
    };
    sock.setTimeout(900);
    sock.once("connect", () => fin(true));
    sock.once("timeout", () => fin(false));
    sock.once("error", () => fin(false));
    sock.connect(port, host);
  });
  const results = await Promise.all(ports.map(check));
  return { host, open: results.filter(Boolean).sort((a, b) => a - b), scanned: ports.length };
}


/* ---------- 全自动联动：源站 IP 属于哪台设备 → 自动给它配网关 ---------- */

/** 10.0.0.109/16 → 10.0.0.0/16；已经是网络地址就原样返回 */
function cidrFromAddr(v) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(v || "").trim());
  if (!m) return "";
  const bits = Number(m[2]);
  if (bits < 8 || bits > 30) return "";                 // /31 /32 是主机路由，不是网段
  const first = ipToInt(m[1]) >>> 24;
  if (first === 100 && (ipToInt(m[1]) >>> 16 & 255) >= 64) return "";   // 100.64/10 CGNAT
  if (first === 198 && ((ipToInt(m[1]) >>> 16 & 255) === 18 || (ipToInt(m[1]) >>> 16 & 255) === 19)) return ""; // 198.18/15
  if (first >= 240) return "";                          // 240/4 保留
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  const net = (ipToInt(m[1]) & mask) >>> 0;
  return `${[(net >>> 24) & 255, (net >>> 16) & 255, (net >>> 8) & 255, net & 255].join(".")}/${bits}`;
}

function ipToInt(ip) {
  return String(ip).split(".").reduce((a, b) => (a << 8) + (Number(b) & 255), 0) >>> 0;
}

function ipInCidr(ip, cidr) {
  const [net, bitsRaw] = String(cidr).split("/");
  const bits = Number(bitsRaw);
  if (!net || !bits) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipToInt(ip) & mask) === (ipToInt(net) & mask);
}


/**
 * 升级自愈：把隧道站点的 ingress 源站重新指到「当前的监听端口」。
 * 改端口/升级后如果不跑这一步，隧道会一直指向旧端口 → 浏览器 502 Bad Gateway。
 */
export async function reconcileTunnelBackends() {
  if (!cfEnabled()) return { ok: false, reason: "没配 Cloudflare" };
  const acc = cfAccount();
  if (!acc) return { ok: false, reason: "没填 Account ID" };
  const want = `http://127.0.0.1:${proxyPort()}`;
  const rows = db.prepare("SELECT * FROM sites WHERE expose = 'tunnel' AND IFNULL(passthrough,0) = 0").all();
  let fixed = 0;
  for (const s of rows) {
    const t = db.prepare("SELECT * FROM tunnels WHERE hostname = ?").get(s.hostname);
    const m = t && /^cf_([0-9a-f-]{36})_/.exec(t.id);
    if (!m) continue;
    try {
      const cur = await cf(`/accounts/${acc}/cfd_tunnel/${m[1]}/configurations`);
      const rules = cur?.config?.ingress || [];
      const hit = rules.find(r => r.hostname === s.hostname);
      if (hit && hit.service === want) continue;
      await publishIngress(acc, m[1], s.hostname, [want]);
      db.prepare("UPDATE tunnels SET backend = ? WHERE hostname = ?").run(want, s.hostname);
      fixed++;
    } catch { /* 单条失败不影响其它 */ }
  }
  if (fixed) addEvent("site", `升级自愈：${fixed} 个隧道站点的源站已指向 ${want}`);
  return { ok: true, fixed, want };
}

/**
 * 源站地址不再自动改写。
 * 之前会把「设备自己的内网 IP」换成 mesh IP，但很多服务只监听 LAN 地址
 * （OpenWrt 上的 8000 就是），换成 mesh IP 后直接超时，表现为“主备一直用备源”。
 * 现在保留用户填的地址，只在需要时给提示，不动配置。
 */
export function normalizeTarget(host) {
  return { host, note: "" };
}


/** 当前「网段 → 设备」的实际归属（重叠时归给更宽的那个），面板扫描/提示都用它 */
export function effectiveSubnets() {
  const devs = db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL").all();
  const list = [];
  const ownedIps = [];   // 其它设备自己的地址（mesh / 内网 IP），用来判断"这个网段是不是别人的"
  for (const d of devs) {
    String(d.lan_ip || "").split(",").map(x => x.trim()).filter(Boolean).forEach(ip => ownedIps.push({ ip, deviceId: d.id, name: d.name }));
    if (d.mesh_ip) ownedIps.push({ ip: d.mesh_ip, deviceId: d.id, name: d.name });
  }

  for (const d of devs) {
    const cidrs = [...splitRoutes(d.routes), ...String(d.lan_cidr || "").split(",").map(x => x.trim())];
    for (const c of cidrs.filter(Boolean)) {
      if (!/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c)) continue;
      list.push({ cidr: c, bits: Number(c.split("/")[1]), deviceId: d.id, name: d.name, meshIp: d.mesh_ip, effective: true });
    }
  }
  list.sort((a, b) => a.bits - b.bits);
  const out = [];
  for (const c of list.filter(x => x.effective)) {
    if (out.find(x => cidrOverlap(x.cidr, c.cidr))) continue;   // 被更宽的覆盖，跳过
    if (!out.find(x => x.cidr === c.cidr)) out.push(c);
  }
  // 补充：每个 CIDR 的「实际归属」
  const all = list.filter(c => c.effective !== false).map(c => {
    const owner = out.find(x => cidrOverlap(x.cidr, c.cidr));
    return { ...c, effective: owner ? owner.cidr : c.cidr, ownerId: owner ? owner.deviceId : c.deviceId, ownerName: owner ? owner.name : c.name };
  });
  return all;
}

/** 两个网段是否重叠（任一方包含对方网络地址即算重叠） */
function cidrOverlap(a, b) {
  const [an, ab] = String(a).split("/");
  const [bn, bb] = String(b).split("/");
  const abits = Number(ab), bbits = Number(bb);
  if (!an || !bn || !abits || !bbits) return false;
  const aNet = ipToInt(an) & (abits === 0 ? 0 : (~0 << (32 - abits)) >>> 0);
  const bNet = ipToInt(bn) & (bbits === 0 ? 0 : (~0 << (32 - bbits)) >>> 0);
  const mask = Math.min(abits, bbits);
  const m = mask === 0 ? 0 : (~0 << (32 - mask)) >>> 0;
  return (aNet & m) === (bNet & m);
}

function hostOfTarget(t) {
  const s = String(t || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return s.includes(":") ? s.split(":")[0] : s;
}

/** 找出某个 IP 应该由哪台设备承载：mesh IP 直接命中，或落在它的内网网段里 */
function deviceForIp(ip) {
  const devs = db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL").all();
  const direct = devs.find(d => d.mesh_ip === ip);
  if (direct) return { dev: direct, cidr: "" };
  for (const d of devs) {
    for (const c of String(d.lan_cidr || "").split(",").map(x => x.trim()).filter(Boolean)) {
      if (ipInCidr(ip, c)) return { dev: d, cidr: c };
    }
  }
  return null;
}

/**
 * 按当前所有「聚合入口 + 发布服务」的源站，重新计算每台设备该发布哪些网段。
 * 新出现的自动加（同时补 gateway 角色），不再需要的自动撤，用户手填的网段保持不动。
 */
export async function syncAutoGateways() {
  const sites = db.prepare("SELECT targets FROM sites").all();
  const tunnels = db.prepare("SELECT backend FROM tunnels WHERE source = 'awamesh'").all();
  const targets = [
    ...sites.flatMap(s => parseTargets(s.targets)),
    ...tunnels.flatMap(t => String(t.backend || "").split(",").map(x => x.trim())),
  ].filter(Boolean);

  // 期望：cidr -> deviceId
  const want = new Map();
  for (const t of targets) {
    const ip = hostOfTarget(t);
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) continue;
    const hit = deviceForIp(ip);
    if (hit && hit.cidr) want.set(hit.cidr, hit.dev.id);
  }

  // 每台设备自报的内网网段也自动发布进 mesh（LAN 里的机器才能访问其它节点）。
  // 网段重叠时保留「更宽」的那个：例如 openwrt 的 10.0.0.0/16 会盖住云主机的 10.0.0.0/24，
  // 避免把云厂商的 VCN 网段当成 LAN 抢走路由。
  const lanCandidates = [];
  for (const d of db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL AND IFNULL(lan_cidr,'') != ''").all()) {
    const isGw = String(d.roles || "").split(",").map(x => x.trim()).includes("gateway");
    if (!isGw) continue;   // 云主机的 VCN 网段没必要发布，服务直接用 mesh IP 更直接
    for (const c of String(d.lan_cidr || "").split(",").map(x => x.trim()).filter(Boolean)) {
      const bits = Number(String(c).split("/")[1] || 32);
      lanCandidates.push({ cidr: c, devId: d.id, bits });
    }
  }
  lanCandidates.sort((a, b) => a.bits - b.bits);
  const chosen = [];
  for (const c of lanCandidates) {
    const overlap = chosen.find(x => cidrOverlap(x.cidr, c.cidr));
    if (overlap) {
      if (overlap.devId !== c.devId) {
        db.prepare("INSERT INTO events(type, device_id, message, created_at) VALUES(?,?,?,?)")
          .run("device", c.devId, `网段 ${c.cidr} 与 ${overlap.cidr} 重叠，已跳过（保留更宽的那个）`, now());
      }
      continue;
    }
    chosen.push(c);
    if (!want.has(c.cidr)) want.set(c.cidr, c.devId);
  }

  const devs = db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL").all();
  for (const d of devs) {
    const oldAuto = String(d.auto_routes || "").split(",").map(x => x.trim()).filter(Boolean);
    const newAuto = [...want.entries()].filter(([, id]) => id === d.id).map(([c]) => c);
    if (oldAuto.join(",") === newAuto.join(",")) continue;

    const manual = splitRoutes(d.routes).filter(c => !oldAuto.includes(c));
    const routes = [...new Set([...manual, ...newAuto])];
    let roles = String(d.roles || "node").split(",").map(x => x.trim()).filter(Boolean);
    if (newAuto.length && !roles.includes("gateway")) roles.push("gateway");
    if (!newAuto.length && routes.length === 0) roles = roles.filter(r => r !== "gateway");

    db.prepare("UPDATE devices SET routes = ?, roles = ?, auto_routes = ? WHERE id = ?")
      .run(routes.join(","), roles.join(","), newAuto.join(","), d.id);

    const peer = db.prepare("SELECT public_key FROM wg_peers WHERE device_id = ?").get(d.id);
    if (isManaged() && peer?.public_key) {
      try { await wg.setAllowedIps(peer.public_key, allowedFor({ ...d, routes: routes.join(",") })); } catch { /* ignore */ }
    }
    const added = newAuto.filter(c => !oldAuto.includes(c));
    const removed = oldAuto.filter(c => !newAuto.includes(c));
    if (added.length) addEvent("device", `${d.name} 自动发布网段 ${added.join(",")}`, d.id);
    if (removed.length) addEvent("device", `${d.name} 自动撤销网段 ${removed.join(",")}`, d.id);
  }
  return { devices: devs.length, routes: [...want.keys()] };
}


/** 确保容器内 ip_forward 打开（重启后会复位，星型转发全靠它） */
export async function ensureForwarding() {
  let changed = false;
  try {
    const fs = (await import("node:fs")).default;
    if (fs.readFileSync("/proc/sys/net/ipv4/ip_forward", "utf8").trim() !== "1") {
      fs.writeFileSync("/proc/sys/net/ipv4/ip_forward", "1");
      changed = true;
    }
  } catch { /* 没有权限就算了 */ }
  // 每 60 秒补一次这条：容器重启、docker 重写 FORWARD 链都可能把它冲掉，
  // 掉了的表现就是「控制台到各节点都通，节点之间全断」。
  try {
    const { execFileSync } = await import("node:child_process");
    const has = () => {
      try { execFileSync("iptables", ["-C", "FORWARD", "-i", "awa0", "-o", "awa0", "-j", "ACCEPT"], { stdio: "ignore", timeout: 2000 }); return true; }
      catch { return false; }
    };
    if (!has()) {
      execFileSync("iptables", ["-I", "FORWARD", "1", "-i", "awa0", "-o", "awa0", "-j", "ACCEPT"], { timeout: 2000 });
      changed = true;
    }
  } catch { /* 没有 iptables 就算了 */ }
  return changed;
}



/* ── 互通矩阵：控制台测自己到各节点的可达性，节点上报彼此握手，两者拼出全图 ── */
const meshPing = new Map();   // mesh_ip -> { ok, rtt, at }

/** 控制台逐个 ping 一遍（并行，2 秒超时），60 秒跑一次 */
export async function probeMesh() {
  const { exec } = await import("node:child_process");
  const devs = db.prepare("SELECT id, mesh_ip FROM devices WHERE revoked_at IS NULL AND IFNULL(mesh_ip,'') != ''").all();
  await Promise.all(devs.map((d) => new Promise((resolve) => {
    if (!d.mesh_ip) return resolve();
    exec(`ping -c 1 -W 2 ${d.mesh_ip}`, { timeout: 3500 }, (err, stdout) => {
      const m = /time=([\d.]+)/.exec(String(stdout || ""));
      meshPing.set(d.mesh_ip, { ok: !err && !!m, rtt: m ? Math.round(Number(m[1])) : 0, at: Date.now() });
      resolve();
    });
  })));
}

/** 两个 IPv4 CIDR 是否有交集（只处理 v4，够用了） */
export function netsOverlap(a, b) {
  const parse = (c) => {
    const [ip, len] = String(c).split("/");
    const n = Number(len);
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !(n >= 0 && n <= 32)) return null;
    const v = ip.split(".").reduce((acc, x) => (acc << 8) + Number(x), 0) >>> 0;
    const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
    return { net: (v & mask) >>> 0, mask, n };
  };
  const x = parse(a), y = parse(b);
  if (!x || !y) return false;
  const m = Math.min(x.n, y.n);
  const mask = m === 0 ? 0 : (0xffffffff << (32 - m)) >>> 0;
  return ((x.net & mask) >>> 0) === ((y.net & mask) >>> 0);
}

/**
 * 全网体检：把今晚踩过的坑逐条变成断言。
 * 只读 DB + 控制台自己的 wg dump，不发探测包（矩阵那边已经每 60 秒 ping 一次）。
 * 返回的每条 issue 都带 code，前端按 code 决定能不能「一键修」。
 */
export function auditFleet() {
  const issues = [];
  const mesh = String(cfg.meshCidr || "10.88.0.0/24");
  const devs = db.prepare(`SELECT d.id, d.name, d.mesh_ip, d.routes, d.peer_health, d.peer_fail,
                                  d.last_seen, d.last_hit, d.revoked_at, p.public_key, p.endpoint
                           FROM devices d LEFT JOIN wg_peers p ON p.device_id = d.id
                           WHERE d.revoked_at IS NULL ORDER BY d.mesh_ip`).all();

  let dump = [];
  try {
    const out = execFileSync("wg", ["show", "awa0", "dump"], { timeout: 3000 }).toString().trim().split("\n");
    dump = out.slice(1).filter(Boolean).map((l) => {
      const f = l.split("\t");
      return { pub: f[0], endpoint: f[2] || "", allowed: f[3] || "", hs: Number(f[4] || 0), rx: Number(f[5] || 0), tx: Number(f[6] || 0) };
    });
  } catch { /* 没有 wg 就只做 DB 检查 */ }

  const byPub = new Map(dump.map((p) => [p.pub, p]));
  const published = [...new Set(devs.flatMap((d) => splitRoutes(d.routes)))];

  // ① 死 peer：发了很多、一个字节都没回来 → 这条路是黑洞
  for (const p of dump) {
    if (p.rx === 0 && p.tx > 100 * 1024) {
      const d = devs.find((x) => x.public_key === p.pub);
      issues.push({
        code: "dead-peer", level: "error", fixable: true, pub: p.pub,
        title: `${d ? d.name : p.pub.slice(0, 12)} 的对端只发不收`,
        detail: `发出 ${Math.round(p.tx / 1024)} KiB，收到 0 B。这条路的包全部丢失。`,
        hint: "删掉它，让流量走控制台（60 秒内会重新评估）",
      });
    }
  }

  // ② 控制台的 peer 表里缺发布网段 → 转发不了（网关后面的机器不可达）
  for (const net of published) {
    if (!dump.some((p) => p.allowed.split(",").map((x) => x.trim()).includes(net))) {
      issues.push({
        code: "route-missing", level: "error", fixable: false, net,
        title: `发布的网段 ${net} 没有对应路由`,
        detail: "控制台不知道往哪转发这个网段，网关后面的机器一定不可达。",
        hint: "点设备页「同步状态」，或等 60 秒；若仍缺失，检查该设备的「发布的网段」是否保存成功",
      });
    }
  }

  // ③ 隧道不通但 HTTP 在线 —— 面板显示「在线」最容易骗人
  const nowS = Math.floor(Date.now() / 1000);
  for (const d of devs) {
    if (!d.public_key || !d.mesh_ip) continue;
    const p = byPub.get(d.public_key);
    const hs = p ? p.hs : 0;
    const httpFresh = d.last_hit && nowS - d.last_hit < 180;
    if (httpFresh && (!hs || nowS - hs > 300)) {
      issues.push({
        code: "http-only", level: "warn", fixable: false, id: d.id,
        title: `${d.name} 只有 HTTP 通，隧道没握上手`,
        detail: "面板会显示「在线」，但它的 mesh 地址 ping 不通，别的节点也到不了它。",
        hint: "常见原因：UDP 被拦 / endpoint 变了 / allowed-ips 被清空。去那台看 wg show",
      });
    }
  }

  // ③.5 发布网段与某台节点自己的内网重叠 —— 云厂商 VCN 撞车的典型场景
  for (const d of devs) {
    const local = splitRoutes(d.local_nets || "");
    if (!local.length) continue;
    for (const net of published) {
      if (net === mesh || net.endsWith("/32")) continue;   // 主机路由不受本地网段影响
      const hit = local.find((l) => netsOverlap(l, net));
      if (!hit) continue;
      issues.push({
        code: "net-vs-local", level: "warn", fixable: false, id: d.id,
        title: `${d.name} 无法访问发布网段 ${net}`,
        detail: `这台机器自己的内网是 ${hit}，与 ${net} 重叠。内核会先按本地网段走，包不会进隧道。`,
        hint: "已自动跳过：不会向它下发这条路由（避免劫持它原有的内网访问）。要访问请改网关的 LAN 网段，或用端口映射",
      });
    }
  }

  // ④ 发布网段与 mesh 自己重叠（会让节点路由指向自己）
  for (const net of published) {
    if (net === mesh) continue;
    const [na, nb] = net.split("/");
    if (mesh.startsWith(na.split(".").slice(0, 2).join(".") + ".")) {
      issues.push({
        code: "net-overlap", level: "error", fixable: false, net,
        title: `发布网段 ${net} 与 mesh ${mesh} 可能重叠`,
        detail: "重叠时节点会把 mesh 流量导进网关，形成环路。",
        hint: "换一个网段（建议 192.168.x.x）",
      });
    }
  }

  // ⑤ 同一台设备的对端表里出现两个相同前缀（今天的 50% 丢包）
  for (const d of devs) {
    const p = byPub.get(d.public_key);
    if (!p) continue;
    const list = p.allowed.split(",").map((x) => x.trim()).filter(Boolean);
    if (new Set(list).size !== list.length) {
      issues.push({
        code: "dup-allowed", level: "error", fixable: false, id: d.id,
        title: `${d.name} 的对端表里有重复前缀`,
        detail: "同一前缀两条路由，内核随机选，表现为 50% 丢包。",
        hint: "点「同步状态」重下发；仍存在请贴 wg show awa0 allowed-ips",
      });
    }
  }

  return { issues, at: nowS, devices: devs.length, peers: dump.length };
}

/** 只做「删掉死 peer」这一种自动修复，其余交给人工判断 */
export function auditFix(pub) {
  if (!/^[A-Za-z0-9+/]{42,44}=?$/.test(String(pub || ""))) throw new Error("公钥格式不对");
  try {
    execFileSync("wg", ["set", "awa0", "peer", pub, "remove"], { timeout: 3000 });
    addEvent("settings", `体检修复：删除死 peer ${pub.slice(0, 10)}…`);
    return { ok: true };
  } catch (e) {
    throw new Error("删除失败：" + e.message);
  }
}

/**
 * 控制台自己也要有「发布网段 → awa0」的内核路由，否则它转发不了：
 * dumps 里能看到 `ip route get 10.0.0.109` 走默认网关（公网），包根本没进隧道。
 * 每 60 秒 replace 一次（idempotent），顺便修复被别人清掉的情况。
 */
export async function ensureRoutes() {
  try {
    const { execFileSync } = await import("node:child_process");
    const mesh = String(cfg.meshCidr || "10.88.0.0/24");
    const nets = db.prepare("SELECT routes FROM devices WHERE revoked_at IS NULL AND IFNULL(routes,'') != ''").all()
      .flatMap((r) => splitRoutes(r.routes));
    for (const n of new Set(nets)) {
      if (!n || n === mesh) continue;
      try { execFileSync("ip", ["route", "replace", n, "dev", "awa0"], { timeout: 2000 }); } catch { /* 没有 ip 命令就算了 */ }
    }
  } catch { /* ignore */ }
}

/**
 * 矩阵：a → b 走哪条、通不通。
 * 直连只在「a 的对端表里给 b 配了 /32」且「a 报告与该公钥握手成功」时成立；
 * 其余情况只要 a、b 都能被控制台 ping 通，就走控制台转发。
 */
export function meshMatrix() {
  const devs = db.prepare(`SELECT d.id, d.name, d.mesh_ip, d.peer_health, d.path_choice, d.revoked_at,
                                  p.public_key
                           FROM devices d LEFT JOIN wg_peers p ON p.device_id = d.id
                           WHERE d.revoked_at IS NULL AND IFNULL(d.mesh_ip,'') != ''
                           ORDER BY d.mesh_ip`).all();
  const nodes = devs.map((d) => {
    const p = meshPing.get(d.mesh_ip);
    return {
      id: d.id, name: d.name, ip: d.mesh_ip, pub: d.public_key || "",
      reach: p ? (p.ok ? "ok" : "bad") : "unknown",
      rtt: p ? p.rtt : null,
      at: p ? Math.round((Date.now() - p.at) / 1000) : null,
    };
  });
  const links = [];
  for (const a of devs) {
    let health = {}, choice = {};
    try { health = JSON.parse(a.peer_health || "{}"); } catch { /* ignore */ }
    try { choice = JSON.parse(a.path_choice || "{}"); } catch { /* ignore */ }
    for (const b of devs) {
      if (a.id === b.id) continue;
      const c = choice[b.mesh_ip];
      const direct = c && c.via === "direct" && Number(health[b.public_key] || 0) === 1;
      const aOk = (meshPing.get(a.mesh_ip) || {}).ok;
      const bOk = (meshPing.get(b.mesh_ip) || {}).ok;
      links.push({
        from: a.mesh_ip, to: b.mesh_ip,
        via: direct ? "direct" : (aOk && bOk ? "hub" : "down"),
        rtt: direct ? (c.rtt || null) : null,
        // 控制台自己到这台的可达性，用来区分「全网断」和「单台断」
        fromOk: !!aOk, toOk: !!bOk,
      });
    }
  }
  return { nodes, links, at: Date.now() };
}

/**
 * 自检自修：把「绑了 hub 但其实没和 hub 握过手」的节点解绑。
 * 判定依据很硬：节点自己的 peer_health 里，hub 的公钥必须为 1。
 * 没握过手就说明这条绑定是无效的 —— 保留它等于把节点的对端表塌缩成一条死路。
 * 每 60 秒跑一次，所以就算有人手动绑错，最多一分钟就自动恢复。
 */
export function selfHealTopology() {
  let fixed = 0;
  let rows = [];
  try {
    rows = db.prepare(`SELECT id, name, hub_id, peer_health FROM devices
                       WHERE revoked_at IS NULL AND IFNULL(hub_id,'') != ''`).all();
  } catch { return 0; }
  for (const r of rows) {
    let health = {};
    try { health = JSON.parse(r.peer_health || "{}"); } catch { /* ignore */ }
    const peer = db.prepare("SELECT public_key FROM wg_peers WHERE device_id = ?").get(r.hub_id);
    const ok = peer && peer.public_key && Number(health[peer.public_key] || 0) === 1;
    if (ok) continue;
    db.prepare("UPDATE devices SET hub_id = NULL, hub_miss = 0, hub_endpoint = NULL WHERE id = ?").run(r.id);
    addEvent("device", `${r.name} 的 hub 绑定无效（从未握手），已自动解绑回控制台`, r.id);
    fixed++;
  }
  return fixed;
}

/** 一键把拓扑退回「全部经控制台」——hub 不可用时的急救开关 */
export function resetHubBinding() {
  const n = db.prepare("SELECT count(*) c FROM devices WHERE IFNULL(hub_id,'') != ''").get().c;
  db.prepare("UPDATE devices SET hub_id = NULL, hub_miss = 0, hub_endpoint = NULL WHERE IFNULL(hub_id,'') != '' OR IFNULL(hub_endpoint,'') IS NOT NULL").run();
  addEvent("device", `拓扑重置：${n} 台设备回到「经控制台」`);
  return { ok: true, cleared: n };
}

/** 当前可用的 WG 入口：控制台自己 + 各中继借出的入口 */
export function wgEntries(hostHeader) {
  const list = [];
  const base = hubEp(hostHeader);
  if (base) list.push({ id: "console", name: "控制台", endpoint: base });
  for (const r of db.prepare("SELECT * FROM relays WHERE enabled = 1 AND IFNULL(borrow_ready,0) = 1 AND IFNULL(borrow_port,0) > 0 AND IFNULL(addr,'') != ''").all()) {
    list.push({ id: r.id, name: r.name, endpoint: `${String(r.addr).split(":")[0]}:${r.borrow_port}` });
  }
  // hub 设备本身也是候选接入点（它就是 WG 服务端）
  for (const d of db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL AND IFNULL(roles,'') LIKE '%hub%'").all()) {
    const ep = String(d.endpoint || "");
    if (ep && /\./.test(ep)) list.push({ id: d.id, name: d.name + "（hub）", endpoint: ep });
  }
  return list;
}

/** 节点上报 RTT 后择优：取最快且通的那个；全不通就回落控制台 */
export function pickHub(dev, rttMap, hostHeader) {
  const entries = wgEntries(hostHeader);
  if (!entries.length) return null;
  let best = null;
  for (const e of entries) {
    const rtt = Number(rttMap[e.id] || 0);
    if (rtt > 0 && (!best || rtt < best.rtt)) best = { ...e, rtt };
  }
  const fallback = entries.find(e => e.id === "console") || entries[0];
  return best || { ...fallback, rtt: 0 };
}

/** 控制台实际下发给某台设备的「对端表」——用来在面板上看完整路由 */
export function routeTableFor(deviceId, hostHeader) {
  const self = db.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId);
  if (!self) throw new Error("设备不存在");
  const p2pGlobal = setting("p2p") === "1";
  const hub = hubEp(hostHeader);
  const rows = db.prepare(`SELECT d.id, d.name, d.mesh_ip, d.endpoint, d.reported_endpoint, d.wg_port, d.routes, d.p2p, d.via_ts, p.public_key
    FROM devices d JOIN wg_peers p ON p.device_id = d.id WHERE d.revoked_at IS NULL AND d.id != ?`).all(deviceId);

  return rows.map(r => {
    const direct = p2pGlobal && r.p2p !== 0 && r.endpoint
      ? (r.endpoint.includes(":") ? r.endpoint : `${r.endpoint}:${r.wg_port || 51820}`)
      : "";
    const ep = direct || hub;
    return {
      name: r.name,
      meshIp: r.mesh_ip,
      allowed: allowedFor(r),
      endpoint: ep,
      via: direct ? "直连" : "经控制台",
      viaNote: direct
        ? (r.endpoint === r.reported_endpoint ? "用对方自报地址" : "用控制台实测到的真实地址（对方自报可能是代理）")
        : "双方经控制台转发",
      publicKey: (r.public_key || "").slice(0, 12) + "…",
    };
  });
}

/** 清理悬空 ingress：把隧道里「数据库已经没这条」的 hostname 摘掉 */
export async function gcTunnelIngress(accountId, tunnelId, req) {
  const cur = await cf(`/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`);
  const ingress = cur?.config?.ingress || [];
  const known = new Set(db.prepare("SELECT hostname FROM tunnels").all().map(r => String(r.hostname).toLowerCase()));
  const keep = [];
  const dropped = [];
  for (const r of ingress) {
    if (!r.hostname) continue;                 // 最后那条 http_status:404 之类
    if (known.has(String(r.hostname).toLowerCase())) keep.push(r);
    else dropped.push(r.hostname);
  }
  if (!dropped.length) return { dropped: [], rules: ingress };
  await cf(`/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`, {
    method: "PUT",
    body: JSON.stringify({ config: { ingress: [...keep, { service: "http_status:404" }] } }),
  });
  addEvent("tunnel", `清理悬空 ingress：${dropped.join(", ")}`);
  return { dropped, rules: keep };
}

/** 从容器内探活每条隧道的后端（TCP 连接），把「待检查」变成真实状态 */
export async function probeTunnels() {
  const net = await import("node:net");
  // 只探活「面板发布」的：CF 手动的隧道可能跑在别的机器上，localhost 是相对那台机器的
  const rows = db.prepare("SELECT * FROM tunnels WHERE source = 'awamesh'").all();
  const t = now();
  const result = [];

  const tryOne = (backend) => new Promise((resolve) => {
    const hostport = String(backend || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    const i = hostport.lastIndexOf(":");
    if (i < 1) return resolve({ ok: false, why: "地址格式不对" });
    const host = hostport.slice(0, i).replace(/^\[|\]$/g, "");
    const port = Number(hostport.slice(i + 1));
    if (!port) return resolve({ ok: false, why: "端口不对" });
    const sock = new net.Socket();
    let done = false;
    const finish = (ok, why) => {
      if (done) return; done = true;
      try { sock.destroy(); } catch {}
      resolve({ ok, why: why || "" });
    };
    sock.setTimeout(2500);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false, "超时"));
    sock.once("error", (e) => finish(false, e.code || e.message));
    sock.connect(port, host);
  });

  const all = [];
  for (const r of rows) {
    const targets = String(r.backend || "").split(",").map(x => x.trim()).filter(Boolean);
    if (targets.length > 1 && r.mode === "standby") {
      const health = [];
      for (const t of targets) health.push({ t, ok: (await tryOne(t)).ok });
      const firstOk = health.find(h => h.ok);
      const keep = firstOk ? firstOk.t : targets[0];
      const m = /^cf_([0-9a-f-]{36})_(.+)$/.exec(r.id);
      const account = cfAccount();
      if (m && account && cfEnabled()) {
        try {
          const host = m[2];
          await publishIngress(account, m[1], host, ["http://" + keep.replace(/^https?:\/\//, "")]);
        } catch { /* ignore */ }
      }
      db.prepare("UPDATE tunnels SET health = ?, last_check = ? WHERE id = ?").run(firstOk ? "ok" : "down", now(), r.id);
      all.push({ hostname: r.hostname, backend: keep, ok: !!firstOk, why: firstOk ? `主备：切到 ${keep}` : "全部不可用" });
      continue;
    }
    const res = await tryOne(r.backend);
    db.prepare("UPDATE tunnels SET health = ?, last_check = ? WHERE id = ?")
      .run(res.ok ? "ok" : "down", t, r.id);
    result.push({ hostname: r.hostname, backend: r.backend, ok: res.ok, why: res.why });
  }
  return { checked: result.length + all.length, results: [...result, ...all], at: t };
}

/** 从容器内逐个 ping mesh 地址，并把 ip_forward 一起报出来（面板自检用） */
export async function meshSelftest() {
  const { execFile } = await import("node:child_process");
  const run = (cmd, args) => new Promise((res) => {
    execFile(cmd, args, { timeout: 3000 }, (err, so) => res(String(so || "") + (err ? String(err.message || "") : "")));
  });

  let forward = "";
  try {
    forward = (await import("node:fs")).readFileSync("/proc/sys/net/ipv4/ip_forward", "utf8").trim();
  } catch { forward = "?"; }

  const rows = db.prepare("SELECT id, name, mesh_ip FROM devices WHERE revoked_at IS NULL ORDER BY mesh_ip").all();
  const results = [];
  for (const r of rows) {
    if (!r.mesh_ip || r.mesh_ip === "10.88.0.1") { results.push({ id: r.id, name: r.name, ip: r.mesh_ip, ok: true, note: "本机" }); continue; }
    const out = await run("ping", ["-c", "2", "-W", "2", r.mesh_ip]);
    const ok = /(\d+)\s+packets received/.test(out) ? !/0 packets received/.test(out) : !/100% packet loss/.test(out);
    results.push({ id: r.id, name: r.name, ip: r.mesh_ip, ok, note: ok ? "通" : "不通" });
  }
  return { iface: wg.iface, managed: isManaged(), ipForward: forward, results };
}

/** 把 "192.168.1.0/24, 10.0.0.0/8" 解析成数组 */
export function splitRoutes(routes) {
  return String(routes || "").split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
}

/** 某台设备对其它节点呈现的 allowed-ips（mesh 地址 + 它发布的内网段） */
function allowedFor(device) {
  const list = [`${device.mesh_ip}/32`];
  for (const c of splitRoutes(device.routes)) if (c.includes("/")) list.push(c);
  return list.join(",");
}


/** WireGuard 连通性自检：判断部署端有没有公网、当前配置能不能直接跑起来 */
export async function wgCheck() {
  const bk = backend();
  const pf = (typeof bk.profile === "function") ? (bk.profile() || {}) : {};
  const endpoint = String(pf.endpoint || "").trim();
  const mode = pf.mode || "builtin";

  let publicIp = "";
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    const r = await fetch("https://api.ipify.org", { signal: ctl.signal });
    clearTimeout(t);
    if (r.ok) publicIp = (await r.text()).trim();
  } catch { /* 没有外网就留空 */ }

  const epHost = endpoint.replace(/^\[/, "").replace(/\]:\d+$/, "").replace(/:\d+$/, "");
  const epPort = (endpoint.match(/:([0-9]{1,5})$/) || [])[1] || "";
  const hostIsPublic = !!publicIp && (epHost === publicIp || endpoint.startsWith(`[${publicIp}]`));
  const hostIsPrivate = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(epHost);

  const issues = [];
  const hints = [];

  if (!endpoint) {
    issues.push("还没填 Endpoint");
    hints.push("部署端有公网：填 <公网IP>:" + (process.env.AWA_WG_PORT || setting("wg_port") || 51820) + "，或直接点「自动」让控制台推导");
    hints.push("部署端没公网：在有公网的中继机上装服务端（教程二），Endpoint 填它的地址");
  } else if (hostIsPublic) {
    hints.push("Endpoint 就是本机公网地址，部署端可以自己当服务端 ✓");
  } else if (hostIsPrivate) {
    issues.push("Endpoint 是内网地址，外部节点连不上");
    hints.push("有公网但做了端口映射：填「公网IP:映射后的端口」（不是内网地址）");
    hints.push("家里 NAS 想直接暴露：确认路由器把 UDP " + (epPort || "51820") + " 转发到这台机器");
  } else {
    hints.push("Endpoint 指向另一台机器（中继机 / OpenWrt / 手动映射地址）");
    hints.push("那台机器上必须存在对应的 WireGuard 服务端，并把每台节点的 [Peer] 加进去");
  }

  // 容器里真实监听的 UDP 端口；和 Endpoint 里的端口对不上就说明 compose 的 ports 没跟着改
  let listenPort = 0;
  if (isManaged()) {
    try { listenPort = await wg.listenPort(); } catch { listenPort = 0; }
    if (listenPort && epPort && Number(epPort) !== listenPort) {
      issues.push(`Endpoint 端口 ${epPort} 与容器实际监听 ${listenPort} 不一致`);
      hints.push(`compose 的 ports 要改成 "${listenPort}:${listenPort}/udp"，或把 Endpoint 端口改成 ${listenPort}`);
    }
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (isManaged()) {
    try {
      const fwd = fs.readFileSync("/proc/sys/net/ipv4/ip_forward", "utf8").trim();
      if (fwd !== "1") {
        issues.push("内核没有开启 ip_forward，节点之间经控制台转发会失败");
        hints.push("compose 里加 sysctls: { net.ipv4.ip_forward: \"1\" } 后 up -d --force-recreate");
      }
    } catch { /* 读不到就算了 */ }
  }

  if (!isManaged() && uid !== null && uid !== 0) {
    issues.push(`进程运行在非 root（uid=${uid}），无法获得 NET_ADMIN`);
    hints.push("容器入口默认以 root 跑；如果 compose 里写了 AWA_WG_ENABLE=0 就会降权到 node，删掉它");
  }

  if (!isManaged()) {
    issues.push("部署端没有托管 awa0 接口（缺 NET_ADMIN 或内核无 wireguard 模块），当前只能生成配置，不能自动中转");
    hints.push("compose 补 cap_add: [NET_ADMIN, SYS_MODULE] → docker compose up -d --force-recreate（restart 不生效）");
    hints.push("还不行就临时加 privileged: true 验证：sed -i 's/^    cap_add:/    privileged: true\\n    cap_add:/' docker-compose.yml");
  }

  return {
    mode,
    managed: isManaged(),
    uid,
    listenPort,
    iface: wg.iface,
    publicIp,
    endpoint,
    endpointPort: epPort,
    endpointIsSelf: hostIsPublic,
    issues,
    hints,
    ok: issues.length === 0,
  };
}


/**
 * 生成部署命令用的「对外地址」。
 * 反代/CF 后面时绝不能拼容器端口——CF 只代理 80/443/8443 等少数端口，拼 18443 必然超时。
 * 优先级：设置里的 public_url > AWA_CONTROL_URL > 请求的 X-Forwarded-* / Host
 */
export function publicBase(req) {
  const fixed = (setting("public_url") || cfg.controlUrl || "").trim();
  if (fixed) return fixed.replace(/\/+$/, "");

  const h = req?.headers || {};
  const xfProto = String(h["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const proto = xfProto || (req?.socket?.encrypted ? "https" : "http");
  const host = String(h["x-forwarded-host"] || h.host || "").trim();
  if (!host) return `http://127.0.0.1:${cfg.port}`;

  const hasPort = /:\d+$/.test(host);
  const viaProxy = !!xfProto || !!h["x-forwarded-for"] || !!h["x-forwarded-host"] || !!h["cf-connecting-ip"] || !!h["cf-ray"];

  // 反代/CF：外部已经是 443，不能再加端口
  if (viaProxy && !hasPort) return `${proto}://${host}`;
  if (hasPort) return `${proto}://${host}`;
  if (proto === "https") return `https://${host}`;
  return `http://${host}:${cfg.port}`;
}


let _updCache = { at: 0, latest: "" };

/** 检查上游版本（10 分钟缓存，失败不报错） */
export async function updateCheck() {
  const nowMs = Date.now();
  if (!_updCache.latest || nowMs - _updCache.at > 600_000) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 6000);
      const r = await fetch("https://raw.githubusercontent.com/awahello/awamesh/main/package.json", { signal: ctl.signal });
      clearTimeout(t);
      if (r.ok) {
        const j = await r.json();
        if (j && j.version) _updCache = { at: nowMs, latest: String(j.version) };
      }
    } catch { /* 离线就不提示 */ }
  }
  const latest = _updCache.latest;
  const cmp = (a, b) => {
    const pa = String(a).split(".").map(Number);
    const pb = String(b).split(".").map(Number);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
  };
  return {
    current: cfg.version,
    latest: latest || "",
    outdated: !!latest && cmp(latest, cfg.version) > 0,
    // 先落盘再执行：curl | sh 遇到连接被截断时，sh 会在半个字符串处报
    // "Unterminated quoted string"，脚本只跑了一半却看着像跑完了。
    command: "curl -fsSL -o /tmp/awamesh-upgrade.sh https://raw.githubusercontent.com/awahello/awamesh/main/upgrade.sh && sh /tmp/awamesh-upgrade.sh",
    docs: "https://github.com/awahello/awamesh#更新升级到新版本",
  };
}


/* ---------------- 一键升级 / 自动升级 ----------------
 * 容器不能自己重建自己，所以真正的升级动作交给宿主机上的一个 systemd timer：
 *   网页点「一键升级」→ 写 /data/upgrade.request
 *   宿主机 awa-upgrade.timer 每分钟看一眼 → 有请求就跑 upgrade.sh
 * 好处：不用把 docker.sock 挂进容器（那等于把 root 交出去），也不用记命令。
 */

const AGENT_MARK = () => `${cfg.dataDir}/.upgrade-agent`;
const AGENT_REQ = () => `${cfg.dataDir}/upgrade.request`;
const AGENT_LOG = () => `${cfg.dataDir}/upgrade.log`;

export const UPGRADE_AGENT_CMD =
  "curl -fsSL -o /tmp/awa-upgrade-agent.sh https://raw.githubusercontent.com/awahello/awamesh/main/scripts/awa-upgrade-agent.sh && sh /tmp/awa-upgrade-agent.sh --dir /opt/awamesh";

function readJsonFile(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

export function upgradeStatus() {
  const pending = readJsonFile(AGENT_REQ());
  let log = "";
  try {
    log = fs.readFileSync(AGENT_LOG(), "utf8").trimEnd().split("\n").slice(-12).join("\n");
  } catch { /* 还没跑过 */ }
  return {
    version: cfg.version,
    agentReady: fs.existsSync(AGENT_MARK()),
    agentCmd: UPGRADE_AGENT_CMD,
    auto: setting("auto_upgrade") === "1",
    pending: pending ? { at: pending.at, by: pending.by, from: pending.from } : null,
    log,
  };
}

export function requestUpgrade(by = "manual") {
  if (!fs.existsSync(AGENT_MARK())) {
    throw new Error("宿主机还没装升级代理：把「安装升级代理」那条命令在服务器上执行一次（只需一次）");
  }
  const cur = readJsonFile(AGENT_REQ());
  if (cur && Date.now() - Number(cur.at || 0) < 15 * 60_000) {
    throw new Error("已经有一个升级在排队或执行中，等它跑完（1~2 分钟）再点");
  }
  const payload = { at: Date.now(), by, from: cfg.version };
  fs.writeFileSync(AGENT_REQ(), JSON.stringify(payload));
  addEvent("settings", `已排队升级（${by === "auto" ? "自动" : "手动"}）：${cfg.version} → 最新版`);
  return payload;
}

/** 自动升级：每 30 分钟看一次，有新版本就排队（同一版本 6 小时内只排一次，防抖动） */
export async function autoUpgradeTick() {
  if (setting("auto_upgrade") !== "1") return;
  if (!fs.existsSync(AGENT_MARK())) return;
  if (readJsonFile(AGENT_REQ())) return;
  const u = await updateCheck();
  if (!u.outdated) return;
  const last = Number(setting("auto_upgrade_at") || 0);
  if (last && Date.now() - last < 6 * 3600_000) return;
  try {
    requestUpgrade("auto");
    setting("auto_upgrade_at", String(Date.now()));
  } catch { /* 排队失败不打扰用户 */ }
}


/** 导出配置：设备、对端、中继、隧道、接入密钥、设置（不含后端口令） */
export function exportBundle() {
  const pick = (t) => db.prepare(`SELECT * FROM ${t}`).all();
  const skip = new Set(["admin_credential", "session_epoch"]);
  const settings = {};
  for (const r of db.prepare("SELECT key, value FROM settings").all()) {
    if (!skip.has(r.key)) settings[r.key] = r.value;
  }
  return {
    app: "awamesh",
    version: cfg.version,
    exportedAt: Math.floor(Date.now() / 1000),
    note: "enc_* 与 wg-server 相关字段用 AWA_SECRET 加密，导入端必须使用同一个 AWA_SECRET 才能解开",
    settings,
    devices: pick("devices"),
    wgPeers: pick("wg_peers"),
    relays: pick("relays"),
    tunnels: pick("tunnels"),
    sites: pick("sites"),
    authkeys: pick("authkeys"),
  };
}

/** 导入配置：replace=覆盖同类数据（默认），merge=只补不覆盖 */
export function importBundle(bundle, mode = "replace") {
  if (!bundle || bundle.app !== "awamesh") throw new Error("不是 awamesh 导出的文件");
  const replace = mode !== "merge";
  const tables = { devices: bundle.devices, wg_peers: bundle.wgPeers, relays: bundle.relays, tunnels: bundle.tunnels, sites: bundle.sites, authkeys: bundle.authkeys };
  const counts = {};

  const insertRow = (table, row) => {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    if (!cols.length) return;
    const sql = `INSERT OR REPLACE INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
    try { db.prepare(sql).run(...cols.map(k => row[k])); counts[table] = (counts[table] || 0) + 1; } catch { /* 列不匹配就跳过这一行 */ }
  };

  db.exec("BEGIN");
  try {
    for (const [table, rows] of Object.entries(tables)) {
      if (!Array.isArray(rows)) continue;
      if (replace) db.prepare(`DELETE FROM ${table}`).run();
      for (const row of rows) insertRow(table, row);
    }
    if (bundle.settings && typeof bundle.settings === "object") {
      const skip = new Set(["admin_credential", "session_epoch"]); // 永不覆盖后端口令与会话纪元
      for (const [k, v] of Object.entries(bundle.settings)) {
        if (skip.has(k)) continue;
        setting(k, v);
      }
    }
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }

  addEvent("settings", `导入配置：${Object.entries(counts).map(([k, v]) => k + " " + v).join(" / ") || "仅设置"}（${replace ? "覆盖" : "合并"}）`);
  return { ok: true, mode: replace ? "replace" : "merge", counts };
}

/**
 * 只使用「用户自己在 Cloudflare 上建的隧道」，不自动创建。
 * 顺序：已保存的 > 名字 mesh > 第一条存在的。
 * 注意：如果该隧道在别的机器上还有连接器，会把请求轮询到那台机器，面板会看到别的实例。
 */
async function pickPanelTunnel(account) {
  const list = (await cf(`/accounts/${account}/cfd_tunnel?is_deleted=false&per_page=50`).catch(() => [])) || [];
  const live = list.filter(t => !t.deleted_at);
  if (!live.length) {
    throw new Error("这个账号里还没有隧道。请先在 Cloudflare Zero Trust → Networks → Tunnels 手动创建一条，再回来选择");
  }
  const saved = setting("panel_tunnel_id");
  if (saved) {
    const hit = live.find(t => t.id === saved);
    if (hit) return hit;
  }
  const named = live.find(t => /^mesh$/i.test(String(t.name || "")));
  return named || live[0];
}

/**
 * 把面板本身也发布到 Cloudflare 隧道。
 * 好处：接管时不用切 DNS——隧道 token 存在库里，备机起来后自动接同一条隧道，
 * Cloudflare 会把请求分给活着的那个连接器。
 */
function setcfReadySafe() { return cfReady(); }

/** 面板入口方式：隧道 or 直连（顺带给出隧道连接器数量，>1 说明可能回源到别的机器） */
let optsCache = { at: 0, data: null };
let modeCache = { at: 0, data: null };

export async function panelMode() {
  if (modeCache.data && Date.now() - modeCache.at < 5_000) return modeCache.data;
  const tid = setting("panel_tunnel_id");
  const host = setting("panel_tunnel_host");
  let connections = null;
  if (tid && cfReady()) {
    try {
      const conns = (await cf(`/accounts/${cfAccount()}/cfd_tunnel/${tid}/connections`)) || [];
      connections = conns.length;
    } catch { connections = null; }
  }
  let running = false;
  try { running = !!connectorStatus().running; } catch { /* ignore */ }
  const payload = {
    mode: tid ? "tunnel" : "direct",
    host: host || "",
    tunnelId: tid || "",
    tunnelName: setting("panel_tunnel_name") || "",
    connections,
    connectorRunning: running,
  };
  modeCache = { at: Date.now(), data: payload };
  return payload;
}

/** 连接器自检：二进制能不能跑、token 有没有、最近日志 */
export async function connectorDiagnose() {
  const { resolveCloudflared, connectorStatus } = await import("./connector.js");
  const out = { status: connectorStatus(), bin: "", version: "", error: "" };
  try {
    const r = await resolveCloudflared();
    out.bin = r.bin;
    out.version = r.version;
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

/** 面板入口诊断：DNS → 隧道 → 连接器，三层逐层看，指出断在哪 */
export async function panelDiagnose(req) {
  const host = String(req?.headers?.host || "").split(":")[0];
  const out = { host, dns: null, tunnel: null, local: null, hints: [] };
  try {
    const st = connectorStatus();
    out.local = { running: !!st.running, since: st.since || 0, lines: (st.lines || []).slice(-6) };
  } catch { out.local = { running: false, lines: [] }; }

  if (cfReady()) {
    try {
      const zone = await zoneFor(host);
      if (zone) {
        const list = (await cf(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(host)}`)) || [];
        const rec = list.find(r => r.name === host);
        if (rec) out.dns = { type: rec.type, content: rec.content, proxied: !!rec.proxied };
      }
    } catch { /* ignore */ }
    const tid = setting("panel_tunnel_id");
    if (tid) {
      try {
        const conns = (await cf(`/accounts/${cfAccount()}/cfd_tunnel/${tid}/connections`)) || [];
        const cfgT = await cf(`/accounts/${cfAccount()}/cfd_tunnel/${tid}/configurations`).catch(() => null);
        const entry = (cfgT?.config?.ingress || []).find(r => r.hostname === host);
        out.tunnel = {
          id: tid, host: setting("panel_tunnel_host") || "",
          connections: conns.length,
          service: entry ? String(entry.service || "") : "",
        };
      } catch { out.tunnel = { id: tid, host: setting("panel_tunnel_host") || "", connections: -1, service: "" }; }
    }
  }

  if (out.dns && out.dns.type === "CNAME" && /cfargotunnel\.com$/.test(out.dns.content) && out.tunnel && out.tunnel.connections === 0) {
    out.hints.push("域名指向隧道，但这条隧道没有连接器 → 打开会报 1033。点「启动连接器」或把 DNS 改回 A 记录");
  }
  if (out.dns && out.dns.type === "A" && !out.local?.running) {
    out.hints.push("域名走 A 记录（NPM/直连），主控挂掉后需要手动改 DNS 或改用隧道");
  }
  if (out.tunnel && out.tunnel.service && !/^(https?|tcp|ssh|rdp):\/\//i.test(out.tunnel.service)) {
    out.hints.push(`隧道路由后端是「${out.tunnel.service}」，不是合法地址 → 点「修复路由」改成 http://127.0.0.1:${cfg.port}`);
  }
  if (out.local && out.local.running === false) {
    out.hints.push("本地 cloudflared 未运行：点「启动连接器」；若仍失败，看下面的日志（常见是容器下载 cloudflared 被墙）");
  }
  if (out.tunnel && out.tunnel.connections > 1) {
    out.hints.push(`这条隧道有 ${out.tunnel.connections} 个连接器，请求会轮到其它机器（那台没有 18443 就会 502）`);
  }
  if (!out.tunnel && out.local?.running) {
    out.hints.push("本地连接器在跑，但没有保存隧道 id：点「把面板也走隧道」重新绑定");
  }
  return out;
}

export async function exposePanelViaTunnel(req, body = {}) {
  if (!cfReady()) throw new Error("先配 Cloudflare Token 与 Account ID");
  const host = String(req?.headers?.host || "").split(":")[0];
  if (!host || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) throw new Error("请用域名访问面板后再操作");
  const zone = await zoneFor(host);
  if (!zone) throw new Error(`${host} 不在已托管的 Cloudflare zone 里`);

  const account = cfAccount();
  let tun = null;
  if (body?.tunnelId) {
    const list = (await cf(`/accounts/${account}/cfd_tunnel?is_deleted=false&per_page=50`).catch(() => [])) || [];
    tun = list.find(t => t.id === body.tunnelId && !t.deleted_at) || null;
    if (!tun) throw new Error("选中的隧道不存在或已删除");
    // 复用它人的隧道会把 127.0.0.1 回源到那台机器，必须提醒
    const conns = (await cf(`/accounts/${account}/cfd_tunnel/${tun.id}/connections`).catch(() => [])) || [];
    const cfg = await cf(`/accounts/${account}/cfd_tunnel/${tun.id}/configurations`).catch(() => null);
    const others = ((cfg?.config?.ingress || []).map(r => r.hostname).filter(Boolean))
      .filter(h => h !== host);
    if (conns.length > 0 || others.length > 0) {
      addEvent("settings", `注意：隧道 ${tun.name} 已有 ${conns.length} 个连接器、${others.length} 条其它路由`);
    }
  }
  if (!tun) {
    if (!body?.tunnelId) throw new Error("请在下拉里选择你已有的隧道（不会自动创建）");
    tun = await pickPanelTunnel(account);
  }
  await publishIngress(account, tun.id, host, `http://127.0.0.1:${cfg.port}`);

  // DNS 改成指向隧道的 CNAME（橙云，由 CF 回源到隧道）
  const list = (await cf(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(host)}`)) || [];
  const old = list.find(r => r.name === host);
  if (old) await cf(`/zones/${zone.id}/dns_records/${old.id}`, { method: "DELETE" }).catch(() => {});
  await cf(`/zones/${zone.id}/dns_records`, {
    method: "POST",
    body: JSON.stringify({
      type: "CNAME", name: host,
      content: `${tun.id}.cfargotunnel.com`,
      proxied: true, ttl: 1,
    }),
  });

  const token = await tunnelToken(account, tun.id);
  setting("panel_tunnel_id", tun.id);
  setting("panel_tunnel_host", host);
  setting("panel_tunnel_name", String(tun.name || ""));
  optsCache = { at: 0, data: null }; modeCache = { at: 0, data: null };
  try { fs.writeFileSync(`${cfg.dataDir}/panel-tunnel`, "1"); } catch { /* ignore */ }
  let startErr = "";
  if (token) {
    try { await startConnector(token); } catch (e) { startErr = e.message; }
  } else {
    startErr = "取不到隧道 token（Token 权限不足）";
  }
  addEvent("settings", `面板已改走隧道：${host} → ${tun.id}${startErr ? "（连接器启动失败：" + startErr + "）" : ""}`);
  const cfg2 = await cf(`/accounts/${account}/cfd_tunnel/${tun.id}/configurations`).catch(() => null);
  const otherHosts = ((cfg2?.config?.ingress || []).map(r => r.hostname).filter(Boolean)).filter(h => h !== host);
  return {
    ok: true, host, tunnelId: tun.id, tunnelName: tun.name,
    otherHosts, connector: connectorStatus(), connectorError: startErr,
  };
}

/* ---------------- 主备高可用（B 方案）：备机热备 + 自动接管/回切 ---------------- */

const shq = (v) => `'${String(v ?? "").replace(/'/g, "'\\''")}'`;

/** 是否备机实例：新装脚本有 AWA_STANDBY=1，旧脚本只有 AWA_STANDBY_TOKEN */
export function isStandbyInstance() {
  return process.env.AWA_STANDBY === "1" || !!(process.env.AWA_STANDBY_TOKEN || "");
}

export function standbyToken(rotate = false) {
  if (rotate) setting("standby_token", "");
  let t = setting("standby_token");
  if (!t) {
    t = crypto.randomBytes(24).toString("base64url");
    setting("standby_token", t);
  }
  return t;
}

/** 定时安全比较，避免按字符提前返回泄露凭据 */
function safeEq(a, b) {
  const x = Buffer.from(String(a || ""), "utf8");
  const y = Buffer.from(String(b || ""), "utf8");
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

export function standbyKeyOk(token) {
  return safeEq(token, setting("standby_token") || "");
}

function standbyAuthorized(token) {
  if (!standbyKeyOk(token)) {
    throw Object.assign(new Error("备用凭据无效"), { status: 401 });
  }
}

/** 需要跟着主备一起切的域名：面板域名 + WireGuard 的 endpoint 域名 */
function standbyNames(hostHeader) {
  const names = new Set();
  const panel = publicBase({ headers: { host: hostHeader } }).replace(/^https?:\/\//, "").split(":")[0];
  if (panel && !/^\d+\.\d+\.\d+\.\d+$/.test(panel)) names.add(panel);
  const wg = String(setting("wg_endpoint") || "").replace(/^\[/, "").split(":")[0];
  if (wg && !/^\d+\.\d+\.\d+\.\d+$/.test(wg)) names.add(wg);
  return [...names];
}

function cfReady() {
  return !!(cfEnabled() && cfAccount());
}

/** 本机出口公网 IPv4：比 DNS 记录可靠（橙色云时记录里是 Cloudflare 的地址） */
async function publicIp() {
  for (const u of ["https://api.ipify.org", "https://ipv4.icanhazip.com"]) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(5000) });
      const v = (await r.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return v;
    } catch { /* 换下一个 */ }
  }
  return "";
}

/** 主控上取当前域名指向的 IP（给备机记「原主控地址」，回切时用） */
async function currentDnsIp(name) {
  const zone = await zoneFor(name);
  if (!zone) return "";
  const list = (await cf(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(name)}`).catch(() => [])) || [];
  const a = list.find(r => r.type === "A");
  return a ? String(a.content) : "";
}

/**
 * 生成备机一键安装脚本。
 * 备机常驻热备：容器开着、每分钟从主控拉 bundle；主控挂了它改 DNS 接管；
 * 主控恢复后它先把数据推回主控，再改回 DNS。
 */
/** 只有「主控」或「已接管且永不回切」的实例，才允许生成下一台备机的安装命令 */
function canIssueStandby() {
  if (!isStandbyInstance()) return true;                            // 主控
  const active = fs.existsSync(`${cfg.dataDir}/standby-active`);    // 正在接管
  return active && setting("standby_never_failback") === "1";       // 已转正
}

export async function standbyScript(req) {
  if (!canIssueStandby()) {
    throw Object.assign(new Error("当前是备机：要先生效接管并勾选「永不回切」，才能生成下一台备机"), { status: 400 });
  }
  const host = String(req?.headers?.host || "");
  const panel = publicBase({ headers: { host } });
  const token = standbyToken();
  const names = standbyNames(host);
  const wgName = String(setting("wg_endpoint") || "").split(":")[0];

  // 只自动切「切过去就能用」的域名：
  //   - WG 域名（mesh.*）：灰云直连，必须切
  //   - 面板域名：如果是橙云（CF → NPM → 18443），备机没有 443 证书，切过去会打不开 → 跳过并提示
  const flipNames = [];
  const skipped = [];
  // 没配 CF 就查不到代理状态：保险起见只切 WG 域名，面板域名一律跳过
  if (!cfReady()) {
    for (const n of names) (n === wgName ? flipNames : skipped).push(n);
  }
  for (const n of (cfReady() ? names : [])) {
    if (n === wgName) { flipNames.push(n); continue; }
    let rec = null;
    try {
      const z = await zoneFor(n);
      if (z) {
        const list = await cf(`/zones/${z.id}/dns_records?name=${encodeURIComponent(n)}`).catch(() => []);
        rec = (list || []).find(r => r.type === "A");
      }
    } catch { /* 查不到就按灰云处理 */ }
    if (rec && rec.proxied) skipped.push(n);
    else flipNames.push(n);
  }
  const aip = (await publicIp().catch(() => ""))
    || (names.length ? await currentDnsIp(names[0]).catch(() => "") : "");
  const zoneName = names.length ? (await zoneFor(names[0]).catch(() => null))?.name || "" : "";
  const cfOk = cfReady();
  const secret = secretRaw();

  const L = [];
  L.push("#!/bin/sh");
  L.push("# awamesh 备机一键安装：装容器 → 常驻热备 → 自动接管/回切");
  L.push("set -eu");
  L.push(`PANEL=${shq(panel)}`);
  L.push(`TOKEN=${shq(token)}`);
  L.push(`SECRET=${shq(secret)}`);
  const nameZones = [];
  for (const n of flipNames) {
    let zid = "";
    try { const z = await zoneFor(n); if (z) zid = z.id; } catch { /* ignore */ }
    nameZones.push(`${n}|${zid}`);
  }
  L.push(`NAMES=${shq(nameZones.join(","))}`);
  L.push(`A_IP=${shq(aip)}`);
  L.push(`ZONE=${shq(zoneName)}`);
  L.push(`CFTOKEN=${shq(cfOk ? cfToken() : "")}`);
  L.push(`WG_NAME=${shq(wgName)}`);
  L.push("");
  L.push('command -v docker >/dev/null 2>&1 || { echo "先装 docker"; exit 1; }');
  L.push("docker compose version >/dev/null 2>&1 || { echo \"需要 docker compose\"; exit 1; }");
  L.push("");
  L.push("# 如果本机已经在跑主控容器：先停掉它（A 恢复后被转正，要改当备机）");
  L.push('if docker ps -a --format "{{.Names}}" 2>/dev/null | grep -qx "awamesh"; then');
  L.push('  echo "检测到本机已有 awamesh 主控容器：停止它，把本机改为备机（原数据保留在 /opt/awamesh/data，可 docker start awamesh 回滚）"');
  L.push('  docker update --restart=no awamesh >/dev/null 2>&1 || true');
  L.push('  docker stop awamesh >/dev/null 2>&1 || true');
  L.push('  for i in 1 2 3 4 5 6 7 8 9 10; do');
  L.push('    ss -lun 2>/dev/null | grep -q ":51820 " || break');
  L.push('    sleep 1');
  L.push('  done');
  L.push("fi");
  L.push("");
  L.push("# 预检：51820/udp 必须是空闲的，否则容器起不来（典型：这台其实是主控）");
  L.push('if command -v ss >/dev/null 2>&1 && ss -lun 2>/dev/null | grep -q ":51820 "; then');
  L.push('  # 占用者如果就是自己的备机容器：说明已经装过，继续走更新流程，不要中止');
  L.push('  # 不依赖 docker 的端口过滤器（UDP 在不同版本行为不一致），直接看名字+端口文本');
  L.push(`  SELFHOLD=$(docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | awk '/awamesh-standby/ && /51820/ {print $1; exit}')`);
  L.push('  if [ "$SELFHOLD" = "awamesh-standby" ] || docker ps --format "{{.Names}}" 2>/dev/null | grep -qx "awamesh-standby"; then');
  L.push('    echo "检测到备机容器已在运行（端口由它自己占用），继续更新"');
  L.push('  elif docker ps --format "{{.Names}}" 2>/dev/null | grep -qx "awamesh"; then');
  L.push('    echo "这台机器已经在跑 awamesh（很可能就是主控）。备机必须换一台机器安装。" >&2');
  L.push("  else");
  L.push('    echo "51820/udp 已被占用。当前 WireGuard 监听端口：" >&2');
  L.push('    wg show all listen-port 2>/dev/null || true');
  L.push('    echo "占用 51820 的进程：" >&2');
  L.push('    (ss -lunp 2>/dev/null | grep ":51820 " || true) >&2');
  L.push('    echo "映射了 51820 的容器：" >&2');
  L.push('    docker ps --format "{{.Names}}  {{.Image}}  {{.Ports}}" 2>/dev/null | grep 51820 >&2 || true');
  L.push('    echo "如果是本机节点接口 awa0 占用：wg set awa0 listen-port 51821，并写进 /etc/config/network 或 wg conf 后重试。" >&2');
  L.push('    echo "否则换一台机器做备机。" >&2');
  L.push("    exit 1");
  L.push("  fi");
  L.push("fi");
  L.push("");
  L.push('DIR=/opt/awamesh-standby');
  L.push('mkdir -p "$DIR/data"');
  L.push('cd "$DIR"');
  L.push("");
  L.push('cat > docker-compose.yml <<YAML');
  L.push("services:");
  L.push("  awamesh:");
  L.push("    image: ghcr.io/awahello/awamesh:latest");
  L.push("    container_name: awamesh-standby");
  L.push("    cap_add: [NET_ADMIN, SYS_MODULE]");
  L.push('    sysctls: { net.ipv4.ip_forward: "1" }');
  L.push("    ports:");
  L.push('      - "18443:18443"');
  L.push('      - "51820:51820/udp"');
  L.push('      - "18080:18080"');
  L.push("    environment:");
  L.push("      - AWA_SECRET=$SECRET");
  L.push("      - AWA_PORT=18443");
  L.push("      - AWA_DATA_DIR=/data");
  L.push("      - AWA_BACKEND=wg");
  L.push("      - AWA_STANDBY_TOKEN=$TOKEN");
  L.push("      - AWA_STANDBY=1");
  L.push("    volumes:");
  L.push('      - "./data:/data"');
  L.push('    restart: "no"        # 由守护脚本控制启停，避免双活');
  L.push("YAML");
  L.push("");
  // 参数写进 env 文件；脚本本体用「带引号的 heredoc」，否则运行期变量（$ME/$CUR/$2…）
  // 会在安装时被提前展开成空值 —— 语法能过，逻辑全废。
  L.push('cat > /opt/awamesh-standby/agent.env <<ENV');
  L.push(`PANEL=${shq(panel)}`);
  L.push(`TOKEN=${shq(token)}`);
  L.push(`A_IP=${shq(aip)}`);
  L.push(`ZONE=${shq(zoneName)}`);
  L.push(`CFTOKEN=${shq(cfOk ? cfToken() : "")}`);
  L.push("ENV");
  L.push('chmod 600 /opt/awamesh-standby/agent.env');
  L.push("");
  L.push("cat > /usr/local/bin/awa-standby.sh <<'AGENT'");
  L.push("#!/bin/sh");
  L.push("set -u");
  L.push(". /opt/awamesh-standby/agent.env");
  L.push("# 防重入：cron 每分钟触发，上一轮没跑完就跳过");
  L.push("if command -v flock >/dev/null 2>&1; then");
  L.push("  exec 9>/tmp/awa-standby.lock; flock -n 9 || exit 0");
  L.push("fi");
  L.push(`DIR=/opt/awamesh-standby`);
  L.push(`AUTO_FAILBACK=1`);
  L.push(`MISS=/tmp/awa-standby.miss`);
  L.push(`HIT=/tmp/awa-standby.hit`);
  L.push("");
  L.push("log() { echo \"$(date) $*\" >> /var/log/awa-standby.log 2>/dev/null || true; }");
  L.push('up() {');
  L.push('  curl -fsS --max-time 5 "$PANEL/api/health" >/dev/null 2>&1 && return 0');
  L.push('  [ -n "$A_IP" ] && curl -fsS --max-time 5 "http://$A_IP:18443/api/health" >/dev/null 2>&1 && return 0');
  L.push("  return 1");
  L.push("}");
  L.push("me_ip() { curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || curl -4 -fsS --max-time 8 https://ifconfig.me/ip 2>/dev/null; }");
  L.push("dns_zone() {");
  L.push('  # 不写死 zone：按名字逐级尝试（a.b.com → b.com；a.b.co.uk → b.co.uk → co.uk）');
  L.push('  for Z in $(echo "$1" | cut -d. -f2-) $(echo "$1" | cut -d. -f3-); do');
  L.push('    [ -n "$Z" ] || continue');
  L.push('    R=$(curl -sS --max-time 10 "https://api.cloudflare.com/client/v4/zones?name=$Z" -H "Authorization: Bearer $CFTOKEN")');
  L.push('    ZID=$(printf \'%s\' "$R" | sed -n \'s/.*"id":"\\([a-f0-9]\\{32\\}\\)".*/\\1/p\' | head -1)');
  L.push('    [ -n "$ZID" ] && { echo "$ZID"; return 0; }');
  L.push('  done');
  L.push("  return 1");
  L.push("}");
  L.push("dns_get() {");
  L.push('  N="$1"; ZID="$2"');
  L.push('  [ -n "$ZID" ] || ZID=$(dns_zone "$N") || return 0');
  L.push('  curl -sS --max-time 10 "https://api.cloudflare.com/client/v4/zones/$ZID/dns_records?name=$N" -H "Authorization: Bearer $CFTOKEN" | sed -n \'s/.*"content":"\\([^"]*\\)".*/\\1/p\' | head -1');
  L.push("}");
  L.push("dns_set() {");
  L.push('  N="$1"; IP="$2"; ZID="$3"');
  L.push('  [ -n "$ZID" ] || ZID=$(dns_zone "$N") || { log "找不到 $N 的 zone"; return 1; }');
  L.push('  R=$(curl -sS --max-time 10 "https://api.cloudflare.com/client/v4/zones/$ZID/dns_records?name=$N" -H "Authorization: Bearer $CFTOKEN")');
  L.push('  ID=$(printf \'%s\' "$R" | sed -n \'s/.*"id":"\\([a-f0-9]\\{32\\}\\)".*/\\1/p\' | head -1)');
  L.push('  [ -n "$ID" ] || { log "找不到 $N 的记录"; return 1; }');
  L.push('  # WG 域名必须灰云（UDP 不能过 CF 代理）；面板域名保持它原本的橙/灰设置');
  L.push('  FORCE=0; [ "$N" = "$WG_NAME" ] && FORCE=1; [ "${N#mesh.}" != "$N" ] && FORCE=1');
  L.push('  if [ "$FORCE" = "1" ]; then DATA="{\\"content\\":\\"$IP\\",\\"ttl\\":60,\\"proxied\\":false}"; else DATA="{\\"content\\":\\"$IP\\",\\"ttl\\":60}"; fi');
  L.push('  curl -sS --max-time 10 -X PATCH "https://api.cloudflare.com/client/v4/zones/$ZID/dns_records/$ID" \\');
  L.push('    -H "Authorization: Bearer $CFTOKEN" -H "Content-Type: application/json" \\');
  L.push('    --data "$DATA" >/dev/null && log "DNS $N -> $IP"');
  L.push("}");
  L.push("flip() {");
  L.push('  OK=0; ALL=0');
  L.push('  for pair in $(echo "$NAMES" | tr "," " "); do');
  L.push('    n=${pair%%|*}; z=${pair#*|}; [ -n "$n" ] || continue');
  L.push('    ALL=$((ALL+1))');
  L.push('    if dns_set "$n" "$1" "$z"; then OK=$((OK+1)); fi');
  L.push("  done");
  L.push('  echo "$OK" > /tmp/awa-flip.ok');
  L.push('  [ "$OK" -gt 0 ]');
  L.push("}");
  L.push("");
  L.push('cd "$DIR" || exit 0');
  L.push("docker compose up -d >/dev/null 2>&1 || true");
  L.push("LOCAL_OK=0");
  L.push('for i in 1 2 3 4 5 6 7 8 9 10; do');
  L.push('  if curl -fsS --max-time 2 http://127.0.0.1:18443/api/health >/dev/null 2>&1; then LOCAL_OK=1; break; fi');
  L.push("  sleep 2");
  L.push("done");
  L.push('if [ "$LOCAL_OK" != "1" ]; then');
  L.push('  log "本机容器未就绪（端口冲突或镜像问题），本轮不上报、不接管"');
  L.push("fi");
  L.push('ME=$(me_ip || true)');
  L.push('FIRST=$(echo "$NAMES" | cut -d, -f1)');
  L.push('DNS_OK=0; [ -n "$CFTOKEN" ] && [ -n "$A_IP" ] && [ -n "$NAMES" ] && DNS_OK=1');
  L.push('if [ "$DNS_OK" != 1 ]; then log "未配置 Cloudflare 或缺少原地址：只同步数据，不切 DNS"; fi');
  L.push("");
  L.push("if up; then");
  L.push('  echo 0 > "$MISS"');
  L.push('  if [ -n "$ME" ] && [ "$LOCAL_OK" = "1" ]; then');
  L.push('    LVER=$(curl -fsS --max-time 3 http://127.0.0.1:18443/api/health 2>/dev/null | sed -n \'s/.*"version":"\\([^"]*\\)".*/\\1/p\' | head -1)');
  L.push('    curl -sS --max-time 5 -X POST "$PANEL/api/standby/beat?token=$TOKEN" -H "Content-Type: application/json" --data "{\\"ip\\":\\"$ME\\",\\"ok\\":true,\\"ver\\":\\"$LVER\\"}" >/dev/null 2>&1 || true');
  L.push("  fi");
  L.push('  CUR=""; [ "$DNS_OK" = 1 ] && CUR=$(dns_get "${FIRST%%|*}" "${FIRST#*|}")');
  L.push('  if [ "$DNS_OK" = 1 ] && [ -n "$ME" ] && [ "$CUR" = "$ME" ]; then');
  L.push("    # 我正在接管：不能先拉主控数据，否则会覆盖接管期间产生的新数据");
  L.push('    H=$(( $(cat "$HIT" 2>/dev/null || echo 0) + 1 )); echo "$H" > "$HIT"');
  L.push('    NF=0; curl -fsS --max-time 4 "http://127.0.0.1:18443/api/standby/agent?token=$TOKEN" 2>/dev/null | grep -q "\\"neverFailback\\":true" && NF=1');
  L.push('    if [ "$H" -ge 3 ] && [ "$NF" = "0" ] && [ "$AUTO_FAILBACK" = "1" ]; then');
  L.push('      log "主控恢复：回推数据并切回"');
  L.push('      curl -fsS --max-time 15 "http://127.0.0.1:18443/api/standby/bundle?token=$TOKEN" -o /tmp/awa.back.json 2>/dev/null && curl -fsS --max-time 20 -X POST "$PANEL/api/standby/apply?token=$TOKEN" -H "Content-Type: application/json" --data-binary @/tmp/awa.back.json >/dev/null 2>&1 || true');
  L.push('      [ -n "$A_IP" ] && curl -sS --max-time 5 -X POST "http://$A_IP:18443/api/standby/undemote?token=$TOKEN" -H "Content-Type: application/json" --data "{}" >/dev/null 2>&1 || true');
  L.push('      [ -n "$A_IP" ] && flip "$A_IP" || true');
  L.push('      rm -f "$DIR/data/standby-active" 2>/dev/null || true');
  L.push('      curl -sS --max-time 5 -X POST "http://127.0.0.1:18443/api/panel/tunnel/agent?token=$TOKEN" -H "Content-Type: application/json" --data "{\\"action\\":\\"stop\\"}" >/dev/null 2>&1 || true');
  L.push('      echo 0 > "$HIT"');
  L.push("    fi");
  L.push("  else");
  L.push('    rm -f "$HIT"');
  L.push("    # 版本对齐：主控升级后备机自动跟到同一版本（未接管时做，不影响服务）");
  L.push('    PVER=$(curl -fsS --max-time 5 "$PANEL/api/health" 2>/dev/null | sed -n \'s/.*"version":"\\([^"]*\\)".*/\\1/p\' | head -1)');
  L.push('    if [ -z "$PVER" ] && [ -n "$A_IP" ]; then');
  L.push('      PVER=$(curl -fsS --max-time 5 "http://$A_IP:18443/api/health" 2>/dev/null | sed -n \'s/.*"version":"\\([^"]*\\)".*/\\1/p\' | head -1)');
  L.push("    fi");
  L.push('    if [ -z "$PVER" ]; then log "取不到主控版本（$PANEL 与 $A_IP 都不通），跳过自动升级"; fi');
  L.push('    LVER=$(curl -fsS --max-time 3 http://127.0.0.1:18443/api/health 2>/dev/null | sed -n \'s/.*"version":"\\([^"]*\\)".*/\\1/p\' | head -1)');
  L.push('    if [ -n "$PVER" ] && [ -n "$LVER" ] && [ "$PVER" != "$LVER" ]; then');
  L.push('      log "版本不一致（主控 $PVER / 本机 $LVER），准备对齐"');
  L.push('      IMG=ghcr.io/awahello/awamesh');
  L.push('      TAG="latest"');
  L.push('      if docker pull -q "$IMG:v$PVER" >/dev/null 2>&1; then TAG="v$PVER"; fi');
  L.push('      if [ "$TAG" = "latest" ]; then docker compose pull -q >/dev/null 2>&1 || true; fi');
  L.push('      sed -i "s|image: ghcr.io/awahello/awamesh:.*|image: $IMG:$TAG|" docker-compose.yml');
  L.push('      docker compose up -d >/dev/null 2>&1 || true');
  L.push('      log "已按主控版本 $PVER 切换镜像 tag=$TAG"');
  L.push("    fi");
  L.push("    # 备机状态：拉主控数据覆盖本机（本机不产生新数据）");
  L.push('    if curl -fsS --max-time 15 "$PANEL/api/standby/bundle?token=$TOKEN" -o /tmp/awa.bundle.json 2>/dev/null; then');
  L.push('      if curl -fsS --max-time 20 -X POST "http://127.0.0.1:18443/api/standby/apply?token=$TOKEN" -H "Content-Type: application/json" --data-binary @/tmp/awa.bundle.json >/dev/null 2>&1; then');
  L.push('        date +%s > "$DIR/data/last-sync" 2>/dev/null || true');
  L.push("      fi");
  L.push("    fi");
  L.push("  fi");
  L.push("else");
  L.push('  rm -f "$HIT"');
  L.push('  M=$(( $(cat "$MISS" 2>/dev/null || echo 0) + 1 )); echo "$M" > "$MISS"');
  L.push('  if [ "$M" -ge 3 ]; then');
  L.push('    CUR=""; [ "$DNS_OK" = 1 ] && CUR=$(dns_get "${FIRST%%|*}" "${FIRST#*|}")');
  L.push('    if [ "$DNS_OK" = 1 ] && [ -n "$ME" ] && [ "$CUR" != "$ME" ] && [ "$LOCAL_OK" = "1" ]; then');
  L.push('      if [ ! -f "$DIR/data/last-sync" ]; then');
  L.push('        log "从未成功同步过主控数据，拒绝接管（否则 WG 密钥不匹配会让所有节点掉线）"');
  L.push("        exit 0");
  L.push("      fi");
  L.push('      LASTFLIP=$(cat /tmp/awa-lastflip 2>/dev/null || echo 0)');
  L.push('      if [ $(( $(date +%s) - LASTFLIP )) -lt 600 ]; then');
  L.push('        log "距上次切换不足 10 分钟，本轮不接管（防抖）"');
  L.push("        exit 0");
  L.push("      fi");
  L.push('      if flip "$ME"; then');
  L.push('        date +%s > /tmp/awa-lastflip');
  L.push('        log "主控不可用，已接管：DNS -> $ME"');
  L.push('        if [ ! -f "$DIR/data/panel-tunnel" ]; then');
  L.push('          log "提示：面板未走隧道，接管后请把 awamesh 域名也指到本机（$ME）"');
  L.push("        fi");
  L.push("      else");
  L.push('        log "接管失败：DNS 记录更新不成功（检查 Token 权限/zone），本轮不接管"');
  L.push('        exit 0');
  L.push("      fi");
  L.push('      # 只有「永不回切」才让老主控永久降级；临时接管不倒权，否则回切后老主控起不来');
  L.push('      NF0=0; curl -fsS --max-time 4 "http://127.0.0.1:18443/api/standby/agent?token=$TOKEN" 2>/dev/null | grep -q "\\"neverFailback\\":true" && NF0=1');
  L.push('      if [ "$NF0" = "1" ] && [ -n "$A_IP" ]; then');
  L.push('        curl -sS --max-time 5 -X POST "http://$A_IP:18443/api/standby/demote?token=$TOKEN" -H "Content-Type: application/json" --data "{}" >/dev/null 2>&1 || true');
  L.push("      fi");
  L.push('      touch "$DIR/data/standby-active" 2>/dev/null || true');
  L.push('      curl -sS --max-time 5 -X POST "http://127.0.0.1:18443/api/panel/tunnel/agent?token=$TOKEN" -H "Content-Type: application/json" --data "{\\"action\\":\\"start\\"}" >/dev/null 2>&1 || true');
  L.push("    fi");
  L.push("  fi");
  L.push("fi");
  L.push("AGENT");
  L.push("");
  L.push('chmod +x /usr/local/bin/awa-standby.sh');
  L.push('# 每分钟跑一次（幂等）；cron 不支持则退回后台循环');
  L.push('if command -v crontab >/dev/null 2>&1; then');
  L.push('  (crontab -l 2>/dev/null | grep -v awa-standby; echo "* * * * * /usr/local/bin/awa-standby.sh") | crontab -');
  L.push("else");
  L.push('  sed -i "/awa-standby.sh/d" /etc/rc.local 2>/dev/null || true');
  L.push('  echo "(while true; do /usr/local/bin/awa-standby.sh; sleep 60; done) &" >> /etc/rc.local 2>/dev/null || true');
  L.push("fi");
  L.push("");
  L.push("# 清掉上一次失败留下的同名容器，避免它继续占着端口");
  L.push("docker compose down --remove-orphans >/dev/null 2>&1 || true");
  L.push("docker compose up -d");
  L.push("/usr/local/bin/awa-standby.sh || true");
  L.push(`echo "备机已就绪：$DIR（每分钟同步一次，主控故障自动接管）"`);
  for (const n of skipped) {
    L.push(`echo "注意：${n} 是橙云，未加入自动切换（备机没有 443 证书）。接管后请用 备机IP:18443 或隧道访问面板"`);
  }
  return L.join("\n") + "\n";
}

/** 生成命令时把「同一把加密密钥」带给备机：AWA_SECRET 优先，否则用 data/secret.key 的内容 */
function secretRaw() {
  return String(process.env.AWA_SECRET || appSecret || "");
}

/** 导入备机数据后，让内核接口与库里的私钥 / 对端表一致（否则接管后节点握不上手） */
async function reapplyWg() {
  if (!isManaged()) return false;
  const cidr = cfg.meshCidr || "10.88.0.0/24";
  const serverIp = hostInCidr(cidr, 1);
  const bits = Number(String(cidr).split("/")[1]) || 24;
  const port = Number(setting("wg_port") || process.env.AWA_WG_PORT || 51820);
  await wg.ensure(serverIp, Number(setting("wg_mtu") || cfg.mtu), port, bits);
  const peers = db.prepare(`SELECT p.public_key, p.address, d.routes FROM wg_peers p
    JOIN devices d ON d.id = p.device_id WHERE d.revoked_at IS NULL`).all();
  for (const p of peers) {
    try { await wg.addPeer(p.public_key, p.address, splitRoutes(p.routes)); } catch { /* 单个失败不影响其它 */ }
  }
  return true;
}

/** 备机侧（以及回推时主控侧）调用的接口：凭 token 认证，不需要登录 */
export async function standbyApi(p, req, url, body) {
  const token = url.searchParams.get("token") || "";
  standbyAuthorized(token);

  if (p === "/api/standby/bundle" && req.method === "GET") {
    // 后台口令不在 exportBundle 里（备份导入不该覆盖口令），但主备必须一致，
    // 否则接管后要用备机自己的初始口令登录，用户会以为"数据丢了"。
    return { ok: true, at: now(), bundle: exportBundle(), admin: setting("admin_credential") || "" };
  }
  if (p === "/api/standby/apply" && req.method === "POST") {
    const bundle = body?.bundle || body;
    const keyBefore = setting("wg_server_priv") || "";
    const sigBefore = db.prepare("SELECT IFNULL(group_concat(device_id || ':' || public_key), '') s FROM wg_peers").get().s;
    const r = importBundle(bundle, "replace");
    // 后台口令单独带过来（见 bundle 接口注释）
    if (body?.admin) setting("admin_credential", body.admin);
    // 备机上第一次同步会带来主控的 WG 私钥；内核里的 awa0 还是备机自己那把，
    // 不重载的话节点永远握不上手 —— 换过私钥就必须重建接口并对齐对端。
    const sigAfter = db.prepare("SELECT IFNULL(group_concat(device_id || ':' || public_key), '') s FROM wg_peers").get().s;
    const keyChanged = (setting("wg_server_priv") || "") !== keyBefore;
    if (keyChanged || sigBefore !== sigAfter) {
      await reapplyWg().catch(() => {});
    }
    // 每分钟同步一次，成功不必刷事件；只在真正换了密钥时记一笔
    if (keyChanged) addEvent("settings", "备机已同步主控配置（含 WG 服务端密钥）");
    return { ok: true, ...r };
  }
  if (p === "/api/panel/tunnel/agent" && req.method === "POST") {
    const action = String(body?.action || url.searchParams.get("action") || "");
    const { startConnector, stopConnector } = await import("./connector.js");
    if (action === "start") {
      if (isStandbyInstance() && !fs.existsSync(`${cfg.dataDir}/standby-active`)) {
        return { ok: false, reason: "本机是未接管的备机，不连面板隧道" };
      }
      const token = await tunnelToken(cfAccount(), setting("panel_tunnel_id"));
      if (!token) return { ok: false, reason: "没有隧道 token" };
      await startConnector(token);
      return { ok: true, action, connector: connectorStatus() };
    }
    if (action === "stop") {
      await stopConnector();
      return { ok: true, action };
    }
    throw Object.assign(new Error("action 只能是 start / stop"), { status: 400 });
  }
  if (p === "/api/standby/undemote" && req.method === "POST") {
    setting("demoted", "0");
    try {
      if (setting("panel_tunnel_id")) {
        const token = await tunnelToken(cfAccount(), setting("panel_tunnel_id"));
        if (token) startConnector(token).catch(() => {});
      }
    } catch { /* ignore */ }
    addEvent("settings", "备机交还控制权：本机恢复为主控");
    return { ok: true, demoted: false };
  }
  if (p === "/api/standby/demote" && req.method === "POST") {
    setting("demoted", "1");
    try {
      const { stopConnector } = await import("./connector.js");
      await stopConnector();
    } catch { /* ignore */ }
    addEvent("settings", "收到备机接管通知：本机已降级，停止对外服务");
    return { ok: true, demoted: true };
  }
  if (p === "/api/standby/agent" && req.method === "GET") {
    return {
      neverFailback: setting("standby_never_failback") === "1",
      isStandby: isStandbyInstance(),
    };
  }
  if (p === "/api/standby/beat" && req.method === "POST") {
    setting("standby_ip", String(body?.ip || ""));
    if (body?.ver) setting("standby_ver", String(body.ver));
    setting("standby_last", String(now()));
    setting("standby_ok", body?.ok === true ? "1" : "0");
    return { ok: true };
  }
  throw Object.assign(new Error("未知的备用接口"), { status: 404 });
}

/** 面板里展示的主备状态 */
export function standbyStatus(req) {
  const token = setting("standby_token") || "";
  return {
    enabled: !!token,
    tokenTail: token ? token.slice(-6) : "",
    standby: (() => {
      const ip = setting("standby_ip") || "";
      const node = ip
        ? db.prepare("SELECT id, name, mesh_ip, roles, endpoint, reported_endpoint FROM devices WHERE revoked_at IS NULL").all()
          .find(d => String(d.endpoint || "").startsWith(ip) || String(d.reported_endpoint || "").startsWith(ip))
        : null;
      return {
        ip,
        last: Number(setting("standby_last") || 0) || null,
        // 心跳超过 5 分钟没更新：不再显示「容器正常」（备机可能被停了）
        ok: setting("standby_ok") === "1" && (Number(setting("standby_last") || 0) > 0)
          && (now() - Number(setting("standby_last") || 0) < 300),
        ver: setting("standby_ver") || "",
        node: node ? { id: node.id, name: node.name, meshIp: node.mesh_ip, roles: String(node.roles || "") } : null,
      };
    })(),
    names: standbyNames(String(req?.headers?.host || "")),
    cfReady: cfReady(),
    neverFailback: setting("standby_never_failback") === "1",
    demoted: setting("demoted") === "1",
    isStandby: isStandbyInstance(),
    // 接管中：守护脚本切换 DNS 到本机时会落这个标记，切回时删除
    active: isStandbyInstance() && fs.existsSync(`${cfg.dataDir}/standby-active`),
    canIssue: canIssueStandby(),
    endpoint: (() => {
      const host = String(setting("wg_endpoint") || "").replace(/^\[/, "").split(":")[0];
      return { host, isIp: /^\d{1,3}(\.\d{1,3}){3}$/.test(host) };
    })(),
  };
}

/** 建/修一条「灰云 A 记录」：返回动作，供主备与一键配置共用 */
async function ensureGreyA(name, ip) {
  const zone = await zoneFor(name);
  if (!zone) throw new Error(`${name} 不在已托管的 Cloudflare zone 里`);
  const list = (await cf(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(name)}`)) || [];
  const rec = list.find(r => r.type === "A");
  if (!rec) {
    await cf(`/zones/${zone.id}/dns_records`, {
      method: "POST",
      body: JSON.stringify({ type: "A", name, content: ip, ttl: 60, proxied: false }),
    });
    return { action: "created", zone: zone.name, ip };
  }
  const patch = {};
  if (String(rec.content) !== ip) patch.content = ip;
  if (rec.proxied) patch.proxied = false;
  if (Number(rec.ttl) !== 60) patch.ttl = 60;
  if (!Object.keys(patch).length) return { action: "unchanged", zone: zone.name, ip, changed: [] };
  await cf(`/zones/${zone.id}/dns_records/${rec.id}`, { method: "PATCH", body: JSON.stringify(patch) });
  return { action: "updated", zone: zone.name, ip, changed: Object.keys(patch) };
}

/**
 * 一键把「主备 / DDNS / Endpoint」需要的前提全配好：
 *   1) Endpoint 是 IP 或空 → 自动选 mesh.<你的主域名>:51820
 *   2) 该域名的 A 记录：没有就建，橙云就关，TTL 改 60
 *   3) 对外地址没填 → 用当前访问域名补上
 *   4) DDNS 域名没填 → 预填面板域名 + Endpoint 域名
 */
export async function autoSetup(req) {
  if (!cfReady()) throw new Error("先在 设置 → Cloudflare 填 Token 与 Account ID");
  const host = String(req?.headers?.host || "").split(":")[0];
  if (!host || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    throw new Error("请用域名访问面板后再点一键配置（IP 访问无法推导域名）");
  }
  const zone = await zoneFor(host);
  if (!zone) throw new Error(`找不到 ${host} 所在的 Cloudflare zone`);

  const steps = [];
  let epHost = String(setting("wg_endpoint") || "").replace(/^\[/, "").split(":")[0];
  if (!epHost || /^\d{1,3}(\.\d{1,3}){3}$/.test(epHost)) {
    epHost = `mesh.${zone.name}`;
    setting("wg_endpoint", `${epHost}:51820`);
    steps.push(`Endpoint → ${epHost}:51820`);
  } else {
    setting("wg_endpoint", `${epHost}:51820`);
  }

  const ip = await publicIp();
  if (!ip) throw new Error("取不到本机公网 IPv4（检查出网）");
  const r1 = await ensureGreyA(epHost, ip);
  steps.push(`${epHost} A 记录 ${r1.action === "unchanged" ? "已就绪" : r1.action}（灰云 / ${ip} / TTL 60）`);

  // 改了 Endpoint 就意味着节点要按域名重连：先确认本机能不能解析到这条记录
  let resolved = "";
  try {
    const dns = await import("node:dns");
    resolved = await dns.promises.lookup(epHost).then(x => x.address).catch(() => "");
  } catch { /* ignore */ }
  if (resolved && resolved !== ip) {
    steps.push(`提醒：本机解析 ${epHost} → ${resolved}，与公网 ${ip} 不一致（DNS 可能还在传播）`);
  }

  if (!setting("public_url")) {
    setting("public_url", `https://${host}`);
    steps.push(`对外地址 → https://${host}`);
  }
  if (!setting("ddns_names")) {
    setting("ddns_names", [host, epHost].join(","));
    steps.push(`DDNS 域名 → ${host},${epHost}`);
  }
  addEvent("settings", `一键自动配置：Endpoint ${epHost}，DNS ${r1.action}`);
  return {
    ok: true,
    endpoint: setting("wg_endpoint"),
    names: [host, epHost],
    ip,
    steps,
    ready: true,
  };
}

/**
 * 一键把主备前提补齐：Endpoint 域名的 A 记录存在、灰云（proxied=false）、指向本机当前公网 IP、TTL 60。
 * 能自动的都自动；Endpoint 还是裸 IP 时只能报错让用户先改成域名（IP 无法跟随切换）。
 */
export async function prepareStandbyDns() {
  if (!cfReady()) throw new Error("先配 Cloudflare Token 与 Account ID");
  const host = String(setting("wg_endpoint") || "").replace(/^\[/, "").split(":")[0];
  if (!host) throw new Error("还没设置 WireGuard Endpoint（设置 → WireGuard 服务端）");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    throw new Error(`Endpoint 现在是 IP（${host}）。主备切换只能靠域名：先把 Endpoint 改成域名（如 mesh.example.com:51820），再点这个按钮`);
  }
  const ip = await publicIp();
  if (!ip) throw new Error("取不到本机公网 IPv4（检查出网）");
  const r = await ensureGreyA(host, ip);
  if (r.action !== "unchanged") addEvent("settings", `${host}：A 记录 ${r.action}（灰云 / ${ip} / TTL 60）`);
  return { ok: true, host, ip, action: r.action, changed: r.changed || [] };
}

/** 生成「复制到备机执行」的那条命令 */
/** 备机空闲时兼作中继：把它对应的节点打上 relay 角色（derper/frps 仍在中继页部署） */
export function standbyAsRelay() {
  const ip = setting("standby_ip");
  if (!ip) throw new Error("备机还没上报地址，先让它在另一台机器上跑起来");
  const dev = db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL").all()
    .find(d => String(d.endpoint || "").startsWith(ip) || String(d.reported_endpoint || "").startsWith(ip));
  if (!dev) throw new Error(`没找到地址是 ${ip} 的节点；这台备机可以只做备机`);
  const roles = new Set(String(dev.roles || "node").split(",").filter(Boolean));
  roles.add("relay");
  db.prepare("UPDATE devices SET roles = ? WHERE id = ?").run([...roles].join(","), dev.id);
  addEvent("device", `${dev.name} 已标记为中继（备机空闲时兼作中继）`, dev.id);
  return { ok: true, device: { id: dev.id, name: dev.name, roles: [...roles] } };
}

export function standbyCommand(req) {
  if (!canIssueStandby()) {
    throw Object.assign(new Error("当前是备机：要先生效接管并勾选「永不回切」，才能生成下一台备机"), { status: 400 });
  }
  const base = publicBase({ headers: { host: String(req?.headers?.host || "") } });
  const token = standbyToken();
  return { command: `curl -fsSL '${base}/standby.sh?key=${token}' | sh`, url: `${base}/standby.sh?key=${token}` };
}

/* ---------------- DDNS：动态公网 IP 自动更新 A 记录 ---------------- */

export async function ddnsRun(namesOverride = "") {
  if (!cfReady()) return { ok: false, reason: "没配 Cloudflare Token / Account ID" };
  const names = String(namesOverride || setting("ddns_names") || "")
    .split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
  if (!names.length) return { ok: false, reason: "还没填要更新的域名" };

  let ip = "";
  for (const u of ["https://api.ipify.org", "https://ifconfig.me/ip", "https://ipv4.icanhazip.com"]) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(6000) });
      const v = (await r.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) { ip = v; break; }
    } catch { /* 换下一个 */ }
  }
  if (!ip) return { ok: false, reason: "取不到公网 IPv4" };

  // 备机（常驻热备）不参与 DDNS：否则它会把记录改成自己的 IP，主备互相打架
  if (isStandbyInstance() && !fs.existsSync(`${cfg.dataDir}/standby-active`)) {
    return { ok: true, skipped: true, reason: "备机待命：由主控负责 DNS", ip };
  }

  const out = [];
  for (const name of names) {
    try {
      const zone = await zoneFor(name);
      if (!zone) { out.push({ name, ok: false, reason: "不在已托管的 zone" }); continue; }
      const list = (await cf(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(name)}`)) || [];
      const rec = list.find(r => r.type === "A") || list[0];
      if (!rec) { out.push({ name, ok: false, reason: "没有 A 记录（先手动建一条）" }); continue; }
      if (String(rec.content) === ip) { out.push({ name, ok: true, changed: false, ip }); continue; }
      const wgHost = String(setting("wg_endpoint") || "").replace(/^\[/, "").split(":")[0];
      const patch = { content: ip, ttl: 60 };
      if (name === wgHost) patch.proxied = false;   // WG 必须灰云；面板域名保持原样
      await cf(`/zones/${zone.id}/dns_records/${rec.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      out.push({ name, ok: true, changed: true, ip, from: rec.content });
    } catch (e) {
      out.push({ name, ok: false, reason: e.message });
    }
  }
  const changed = out.filter(x => x.changed).length;
  setting("ddns_ip", ip);
  setting("ddns_at", String(now()));
  setting("ddns_msg", out.map(x => `${x.name}:${x.ok ? (x.changed ? "已更新" : "未变") : x.reason}`).join("; "));
  if (changed) addEvent("settings", `DDNS：${ip}（更新 ${changed} 个域名）`);
  return { ok: true, ip, changed, results: out };
}

export function ddnsStatus() {
  const sug = new Set();
  const panel = String(setting("public_url") || "").replace(/^https?:\/\//, "").split(":")[0];
  if (panel && !/^\d+\.\d+\.\d+\.\d+$/.test(panel)) sug.add(panel);
  const wg = String(setting("wg_endpoint") || "").replace(/^\[/, "").split(":")[0];
  if (wg && !/^\d+\.\d+\.\d+\.\d+$/.test(wg)) sug.add(wg);
  return {
    enabled: setting("ddns_enabled") === "1",
    names: setting("ddns_names") || [...sug].join(","),
    ip: setting("ddns_ip") || "",
    at: Number(setting("ddns_at") || 0) || null,
    msg: setting("ddns_msg") || "",
    intervalMin: Number(setting("ddns_interval") || 5),
  };
}

export function setDdns(cfgIn = {}) {
  if (cfgIn.enabled !== undefined) setting("ddns_enabled", cfgIn.enabled ? "1" : "0");
  if (cfgIn.names !== undefined) setting("ddns_names", String(cfgIn.names || "").trim());
  if (cfgIn.intervalMin !== undefined) setting("ddns_interval", String(Math.max(1, Number(cfgIn.intervalMin) || 5)));
  addEvent("settings", `DDNS ${setting("ddns_enabled") === "1" ? "开启" : "关闭"}：${setting("ddns_names") || "未填域名"}`);
  return ddnsStatus();
}

/** 有效 Endpoint：设置里的 > AWA_PUBLIC_HOST > 请求 Host 推导 */
export function effectiveEndpoint(host) {
  // 和 hubEp 保持一致：设置里写了域名就用域名。
  // 否则部署出来的 conf、state 下发全是 IP，主备切换时设备不会跟随。
  const configured = String(setting("wg_endpoint") || "").trim();
  if (configured) {
    const port = process.env.AWA_WG_PORT || setting("wg_port") || 51820;
    return configured.includes(":") ? configured : `${configured}:${port}`;
  }
  const bk = backend();
  const pf = (typeof bk.profile === "function") ? (bk.profile() || {}) : {};
  if (pf.endpoint) return String(pf.endpoint).trim();
  const raw = process.env.AWA_PUBLIC_HOST || String(host || "").split(":")[0] || "";
  const h = raw.trim();
  if (!h || h === "localhost") return "";
  return `${h}:${process.env.AWA_WG_PORT || setting("wg_port") || 51820}`;
}

/** 一键部署：签发长期部署凭据（可吊销），返回一条可直接执行的命令 */
export async function deployInfo(deviceId, req) {
  const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId);
  if (!dev) throw Object.assign(new Error("设备不存在"), { status: 404 });
  if (dev.revoked_at) throw new Error("该设备已吊销，请先删除后重新添加");
  const peer = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(deviceId);
  if (!peer) throw new Error("该设备没有密钥记录");

  const endpoint = effectiveEndpoint(req?.headers?.host || "");
  if (!endpoint) {
    throw new Error("还没填 Endpoint：设置 → WireGuard 服务端，填这台机器的公网地址:51820（或给容器加 AWA_PUBLIC_HOST）");
  }

  // 关键：不轮换。否则每次点「一键部署」都会把已经接入的节点踢成 401
  const { token, reused } = currentNodeToken(dev, "dp_");

  const base = publicBase(req);
  const command = `curl -fsSL --connect-timeout 10 '${base}/dp/${token}' | sh -s -- --iface awa0`;

  // 已经被控时顺手把对端补进本机接口（重建过容器也不会漏）
  let applied = false;
  if (isManaged()) {
    try { await wg.addPeer(peer.public_key, peer.address); applied = true; } catch { /* ignore */ }
  }

  addEvent("device", `为 ${dev.name} 生成一键部署命令${reused ? "（凭据沿用，节点无需重装）" : "（已签发新凭据）"}`, deviceId);
  return { command, endpoint, token, applied, reused, name: dev.name, address: peer.address };
}

/** 部署脚本取配置：凭 token 换完整 wg 配置 */
export function deployConfig(token, req) {
  const hash = crypto.createHash("SHA256").update(String(token || "")).digest("hex");
  const dev = db.prepare("SELECT * FROM devices WHERE node_token = ?").get(hash);
  if (!dev) throw Object.assign(new Error("部署凭据无效"), { status: 401 });
  if (dev.revoked_at) throw Object.assign(new Error("该设备已吊销"), { status: 401 });
  const peer = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(dev.id);
  // 自助加入（join.sh）的设备控制台没有私钥：不阻塞，配置里用占位符，
  // 由部署脚本从本机已有 conf 里取回私钥（取不到才报错并提示用「加入链接」）。
  const keepKey = !peer?.private_key;

  const bk = backend();
  const pf = (typeof bk.profile === "function") ? (bk.profile() || {}) : {};
  const endpoint = effectiveEndpoint(req?.headers?.host || "");
  if (!endpoint) throw Object.assign(new Error("控制台未设置 Endpoint"), { status: 400 });
  const subnet = pf.subnet || cfg.meshCidr;

  return {
    iface: "awa0",
    hostname: dev.name,
    endpoint,
    keepKey,
    config: clientConfigText({
      privateKey: keepKey ? "__KEEP_PRIVATE_KEY__" : peer.private_key,
      address: `${peer.address}/${subnet.split("/")[1] || 24}`,
      serverPubKey: pf.serverPub,
      endpoint,
      subnet,
      mtu: pf.mtu || cfg.mtu,
      dns: pf.dns || "",
      extraRoutes: pf.lanRoutes ? pf.lanRoutes.split(",").map(x => x.trim()).filter(Boolean) : [],
    }),
  };
}



/** 重新登记节点的公钥（私钥丢了/换机器时用）：凭 node_token，不需要暴露旧私钥 */
export async function rekeyDevice(nodeToken, newPub) {
  const hash = crypto.createHash("SHA256").update(String(nodeToken || "")).digest("hex");
  const dev = db.prepare("SELECT * FROM devices WHERE node_token = ?").get(hash);
  if (!dev) throw Object.assign(new Error("凭据无效"), { status: 401 });
  if (dev.revoked_at) throw Object.assign(new Error("设备已吊销"), { status: 401 });
  const peer = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(dev.id);
  if (!peer) throw new Error("这台没有对端记录");

  const pub = String(newPub || "").trim();
  if (!/^[A-Za-z0-9+/]{42,44}=?$/.test(pub)) throw new Error("公钥格式不对");

  const oldPub = peer.public_key;
  db.prepare("UPDATE wg_peers SET public_key = ? WHERE device_id = ?").run(pub, dev.id);

  if (isManaged()) {
    try { await wg.removePeer(oldPub); } catch { /* ignore */ }
    try { await wg.addPeer(pub, peer.address); } catch { /* ignore */ }
    try { await wg.setAllowedIps(pub, allowedFor(dev)); } catch { /* ignore */ }
  }
  addEvent("device", `${dev.name} 重新登记公钥（原私钥丢失）`, dev.id);
  return { ok: true, name: dev.name, address: peer.address };
}

/** 中继机自检：凭据有效且仍启用才返回，否则让那台机器卸载自己 */
export function relayAlive(token) {
  const hash = crypto.createHash("SHA256").update(String(token || "")).digest("hex");
  const row = db.prepare("SELECT * FROM relays WHERE token_hash = ?").get(hash);
  if (!row) throw Object.assign(new Error("中继凭据无效（已删除）"), { status: 401 });
  // 记录被删 → 401，机器自行卸载；只是停用 → 200 + enabled:false，机器停容器、保留配置
  return { ok: true, enabled: !!row.enabled, id: row.id, name: row.name, port: row.port };
}

/** 生成中继机的部署脚本：优先 Docker，其次 Go 安装；交互式 shell 里失败不会退出会话 */
function relayScript(relay, cfg, token, base) {
  const port = relay.port || cfg.relayPort;
  return `#!/bin/sh
# awamesh 中继节点部署（${relay.region}）
# 建议在「有公网 IP 的 Linux VPS」上执行；路由器（OpenWrt）内存与工具链都不适合跑 derper
set -u

PORT=${port}
HOSTNAME_ARG="${relay.addr}"

die() {
  echo "✗ $*" >&2
  if [ -t 0 ]; then
    echo "" >&2
    echo "（当前是交互式 shell：脚本已中止，会话保持，不会断开）" >&2
    kill -INT $$ 2>/dev/null || true
    return 1 2>/dev/null || true
  fi
  exit 1
}

echo "==> 目标：$HOSTNAME_ARG:$PORT"

# 无公网地址的机器当不了中继
case "$HOSTNAME_ARG" in
  10.*|127.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[0-1].*)
    die "这个地址是内网地址，中继必须用公网 IP 或解析到公网的域名" ;;
esac

if ! command -v docker >/dev/null 2>&1 && ! command -v go >/dev/null 2>&1; then
  die "这台机器既没有 docker 也没有 go。请换一台 Linux VPS，或先装 docker"
fi

if command -v docker >/dev/null 2>&1; then
  echo "==> 用 Docker 运行 derper（无需安装 Go）"
  docker rm -f awamesh-derp >/dev/null 2>&1 || true
  docker run -d --name awamesh-derp --restart unless-stopped \
    -p "$PORT:$PORT" -p "$PORT:$PORT/udp" \
    --entrypoint derper \
    ghcr.io/awahello/awamesh-relay:latest \
    -a ":$PORT" -stun -hostname "$HOSTNAME_ARG" || die "docker 启动失败，检查端口占用与镜像拉取"
else
  echo "==> 没有 docker，改用 Go 安装 derper"
  command -v go >/dev/null 2>&1 || die "没有 go，请先装 Go 1.22+ 或 docker"
  go install tailscale.com/cmd/derper@latest || die "go install 失败（网络或 Go 版本问题）"
  cp "$(go env GOPATH)/bin/derper" /usr/local/bin/derper || die "拷贝 derper 失败（需要 root）"

  cat >/etc/systemd/system/derper.service <<EOF
[Unit]
Description=awamesh DERP relay
After=network-online.target
[Service]
ExecStart=/usr/local/bin/derper -a :$PORT -stun -hostname=$HOSTNAME_ARG
Restart=always
LimitNOFILE=65536
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload && systemctl enable --now derper || die "systemd 启动失败"
fi

sleep 2
echo
echo "==> 自检"
if curl -fsS --max-time 5 "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then
  echo "    ✓ 本地 $PORT 可达"
else
  echo "    ! 本地 $PORT 未响应：可能还在起，或端口被占用"
fi
echo "    下一步：回面板中继页点「刷新」，状态应为在线；再点「中继地图」导出配置"
echo "    别忘了云厂商安全组放行 TCP/UDP $PORT"

# ---- 注册到控制台：控制台删除这台中继时，本机自动卸载 ----
printf '%s' "${token || ""}" > /etc/awa-relay.token
printf '%s' "${base || ""}" > /etc/awa-relay.server
chmod 600 /etc/awa-relay.token /etc/awa-relay.server

cat > /usr/local/bin/awa-relay-check <<'CHK'
#!/bin/sh
TOKEN="$(cat /etc/awa-relay.token 2>/dev/null)" || exit 0
SERVER="$(cat /etc/awa-relay.server 2>/dev/null)" || exit 0
[ -n "$TOKEN" ] && [ -n "$SERVER" ] || exit 0

CODE="$(curl -sS -o /tmp/awa-relay.state -w '%{http_code}' --max-time 8 \
  -H "Authorization: Bearer $TOKEN" "$SERVER/api/relay/state" 2>/dev/null || echo 000)"

case "$CODE" in
  200)
    : > /tmp/awa-relay.401 2>/dev/null || true
    BODY="$(cat /tmp/awa-relay.state 2>/dev/null || true)"
    case "$BODY" in
      *'"enabled":false'*)
        command -v docker >/dev/null 2>&1 && docker stop awamesh-derp >/dev/null 2>&1
        command -v systemctl >/dev/null 2>&1 && systemctl stop derper >/dev/null 2>&1
        ;;
      *'"enabled":true'*)
        command -v docker >/dev/null 2>&1 && docker start awamesh-derp >/dev/null 2>&1
        command -v systemctl >/dev/null 2>&1 && systemctl start derper >/dev/null 2>&1
        ;;
    esac
    exit 0
    ;;
  401)
    n="$(cat /tmp/awa-relay.401 2>/dev/null || echo 0)"
    n=$((n + 1))
    echo "$n" > /tmp/awa-relay.401
    if [ "$n" -lt 3 ]; then
      echo "awamesh: 中继自检收到 401（第 $n/3 次），下一轮再确认" >&2
      exit 0
    fi
    echo "awamesh: 连续 3 次 401，确认已在控制台删除，开始卸载" >&2
    if command -v docker >/dev/null 2>&1; then
      docker rm -f awamesh-derp >/dev/null 2>&1 || true
      docker image rm -f ghcr.io/awahello/awamesh-relay:latest >/dev/null 2>&1 || true
    fi
    if command -v systemctl >/dev/null 2>&1; then
      systemctl disable --now awa-relay.timer >/dev/null 2>&1 || true
      systemctl disable --now derper >/dev/null 2>&1 || true
      rm -f /etc/systemd/system/awa-relay.timer /etc/systemd/system/awa-relay.service \
            /etc/systemd/system/derper.service
      rm -f /usr/local/bin/derper
      systemctl daemon-reload >/dev/null 2>&1 || true
    fi
    command -v crontab >/dev/null 2>&1 && { crontab -l 2>/dev/null | grep -v awa-relay-check | crontab - 2>/dev/null || true; }
    rm -f /etc/awa-relay.token /etc/awa-relay.server /usr/local/bin/awa-relay-check /tmp/awa-relay.401
    echo "awamesh: 中继已卸载（容器 / systemd / 凭据全部清除）" >&2
    ;;
esac
CHK
chmod +x /usr/local/bin/awa-relay-check

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  cat >/etc/systemd/system/awa-relay.service <<'EOF'
[Unit]
Description=awamesh relay keepalive check
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/bin/awa-relay-check
EOF
  cat >/etc/systemd/system/awa-relay.timer <<'EOF'
[Unit]
Description=awamesh relay keepalive timer
[Timer]
OnBootSec=60s
OnUnitActiveSec=60s
[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable --now awa-relay.timer >/dev/null 2>&1 || true
  echo "    已安装 awa-relay.timer：控制台删除这台中继后，60 秒内自动卸载"
elif command -v crontab >/dev/null 2>&1; then
  (crontab -l 2>/dev/null | grep -v awa-relay-check; echo "*/1 * * * * /usr/local/bin/awa-relay-check >/dev/null 2>&1") | crontab - 2>/dev/null || true
  echo "    已写入 crontab：控制台删除这台中继后，60 秒内自动卸载"
fi
`;
}

/** 追踪某个站点：选哪个源站、后端真实返回什么（不经过缓存/改写） */
export async function siteTrace(siteId) {
  const { listSites, pickTarget } = await import("./proxy.js");
  const site = listSites().find(s => s.id === siteId);
  if (!site) throw Object.assign(new Error("站点不存在"), { status: 404 });
  const target = pickTarget({ ...site, targets: site.targets, mode: site.mode });
  if (!target) return { ok: false, reason: "没有源站" };
  const url = target.startsWith("http") ? target : `http://${target}`;
  const http = await import("node:http");
  const https = await import("node:https");
  const u = new URL(url);
  const lib = u.protocol === "https:" ? https : http;
  const out = await new Promise((resolve) => {
    const r = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: "/", method: "GET", timeout: 5000,
      headers: { host: site.hostname, "user-agent": "awamesh-trace", accept: "*/*" },
    }, (resp) => {
      let buf = "";
      resp.on("data", (d) => { if (buf.length < 300) buf += d.toString("utf8"); });
      resp.on("end", () => resolve({ status: resp.statusCode, headers: { server: resp.headers.server || "", "content-type": resp.headers["content-type"] || "" }, snippet: buf.replace(/\s+/g, " ").slice(0, 160) }));
    });
    r.on("timeout", () => { r.destroy(); resolve({ error: "timeout" }); });
    r.on("error", (e) => resolve({ error: e.code || e.message }));
    r.end();
  });
  // 再走一遍自己的聚合入口，看转发链路上有没有被改写坏
  const { proxyStatus } = await import("./proxy.js");
  const port = (proxyStatus() || {}).port || 18080;
  const via = await new Promise((resolve) => {
    const r = http.request({
      hostname: "127.0.0.1", port, path: "/", method: "GET", timeout: 5000,
      headers: { host: site.hostname, "user-agent": "awamesh-trace", accept: "*/*" },
    }, (resp) => {
      let n = 0, head = "";
      resp.on("data", (d) => { n += d.length; if (head.length < 200) head += d.toString("utf8"); });
      resp.on("end", () => resolve({ status: resp.statusCode, bytes: n, head: head.replace(/\s+/g, " ").slice(0, 120) }));
    });
    r.on("timeout", () => { r.destroy(); resolve({ error: "timeout" }); });
    r.on("error", (e) => resolve({ error: e.code || e.message }));
    r.end();
  });
  return { ok: true, site: site.hostname, mode: site.mode, pick: target, pickIndex: site.pickIndex, health: site.health, ...out, viaProxy: via };
}

export async function api(req, res, url, body) {
  const be = backend();
  const seg = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const method = req.method;

  if (url.pathname === "/api/health") return { ok: true, version: cfg.version };

  if (url.pathname === "/api/overview") {
    // wg show / 中继探测偶尔会慢，超过 3 秒就用上次的缓存，别让页面一直转圈
    let devices = null;
    try {
      devices = await Promise.race([
        be.devices(),
        new Promise((r) => setTimeout(() => r(null), 3000)),
      ]);
    } catch { devices = null; }
    if (devices) ovCache = mergeHits(devices);
    devices = devices || ovCache || [];
    return {
      ...overview(devices),
      checks: healthChecks(devices, req),
      groups: groupByTag(devices),
      events: listEvents(8),
      relaysList: listRelays(),
      tunnelsList: listTunnels(),
    };
  }

  // 流量日志：链路方式 + 完整路由表 + 隧道 + 近期事件，一页看全
  if (url.pathname === "/api/traffic" && method === "GET") {
    return await trafficSnapshot(req.headers.host);
  }

  // 主备 + DDNS
  if (url.pathname === "/api/standby" && method === "GET") {
    return { ...standbyStatus(req), ddns: ddnsStatus() };
  }
  if (url.pathname === "/api/standby/command" && method === "POST") {
    return standbyCommand(req);
  }
  if (url.pathname === "/api/standby/prepare-dns" && method === "POST") {
    return await prepareStandbyDns();
  }
  if (url.pathname === "/api/p2p/direct" && method === "GET") {
    return { enabled: setting("p2p_direct") !== "0" };
  }
  if (url.pathname === "/api/p2p/direct" && method === "POST") {
    const on = !!body?.enabled;
    setting("p2p_direct", on ? "1" : "0");
    addEvent("settings", on ? "已开启自动直连（失败自动回落控制台）" : "已关闭自动直连");
    return { ok: true, enabled: on };
  }
  if (url.pathname === "/api/panel/tunnel/repair" && method === "POST") {
    if (!setcfReadySafe()) throw new Error("先配 Cloudflare");
    const host = setting("panel_tunnel_host") || String(req.headers.host || "").split(":")[0];
    const tid = setting("panel_tunnel_id");
    if (!tid) throw new Error("还没绑定隧道");
    await publishIngress(cfAccount(), tid, host, `http://127.0.0.1:${cfg.port}`);
    const token = await tunnelToken(cfAccount(), tid);
    if (token) startConnector(token).catch(() => {});
    addEvent("settings", `已修复面板路由：${host} → http://127.0.0.1:${cfg.port}`);
    return { ok: true, host, service: `http://127.0.0.1:${cfg.port}`, connector: connectorStatus() };
  }
  if (url.pathname === "/api/panel/tunnel/start" && method === "POST") {
    if (!setting("panel_tunnel_id")) throw new Error("还没绑定隧道，先点「把面板也走隧道」");
    const token = await tunnelToken(cfAccount(), setting("panel_tunnel_id"));
    if (!token) throw new Error("取不到隧道 token（Token 权限不足或隧道已删）");
    startConnector(token).catch(() => {});
    return { ok: true, connector: connectorStatus() };
  }
  if (url.pathname === "/api/panel/tunnel/reset" && method === "POST") {
    try {
      const tid = setting("panel_tunnel_id");
      const host = setting("panel_tunnel_host");
      if (tid && host && cfReady()) await removeIngress(cfAccount(), tid, host);
    } catch { /* 隧道已删就忽略 */ }
    setting("panel_tunnel_id", "");
    setting("panel_tunnel_host", "");
    try { fs.unlinkSync(`${cfg.dataDir}/panel-tunnel`); } catch { /* ignore */ }
    try {
      const { stopConnector } = await import("./connector.js");
      await stopConnector();
    } catch { /* ignore */ }
    addEvent("settings", "已清除面板隧道配置（改回域名直连 / NPM）");
    return { ok: true };
  }
  if (url.pathname === "/api/panel/tunnel" && method === "POST") {
    return await exposePanelViaTunnel(req, body || {});
  }
  if (url.pathname === "/api/connector/diagnose" && method === "GET") {
    return await connectorDiagnose();
  }
  if (url.pathname === "/api/panel/mode" && method === "GET") {
    return await panelMode();
  }
  if (url.pathname === "/api/panel/diagnose" && method === "GET") {
    return await panelDiagnose(req);
  }
  if (url.pathname === "/api/panel/tunnel/options" && method === "GET") {
    if (!cfReady()) return { tunnels: [], current: setting("panel_tunnel_id") || "" };
    if (optsCache.data && Date.now() - optsCache.at < 30_000) return optsCache.data;
    const account = cfAccount();
    const list = (await cf(`/accounts/${account}/cfd_tunnel?is_deleted=false&per_page=50`).catch(() => [])) || [];
    const out = [];
    for (const t of list) {
      if (t.deleted_at) continue;
      const conns = (await cf(`/accounts/${account}/cfd_tunnel/${t.id}/connections`).catch(() => [])) || [];
      const cfgT = await cf(`/accounts/${account}/cfd_tunnel/${t.id}/configurations`).catch(() => null);
      const hosts = (cfgT?.config?.ingress || []).map(r => r.hostname).filter(Boolean);
      out.push({ id: t.id, name: t.name, connections: conns.length, hosts });
    }
    const payload = { tunnels: out, current: setting("panel_tunnel_id") || "", dedicated: "awamesh-panel" };
    optsCache = { at: Date.now(), data: payload };
    return payload;
  }
  if (url.pathname === "/api/auto/setup" && method === "POST") {
    return await autoSetup(req);
  }
  if (url.pathname === "/api/standby/never-failback" && method === "POST") {
    const on = !!body?.enabled;
    setting("standby_never_failback", on ? "1" : "0");
    addEvent("settings", on ? "已设为永不回切（接管后保持主控）" : "已恢复默认：主控恢复后自动回切");
    return { ok: true, neverFailback: on };
  }
  if (url.pathname === "/api/standby/undemote" && method === "POST") {
    setting("demoted", "0");
    addEvent("settings", "已手动恢复为主控");
    return { ok: true, demoted: false };
  }
  if (url.pathname === "/api/standby/as-relay" && method === "POST") {
    return standbyAsRelay();
  }
  if (url.pathname === "/api/standby/forget" && method === "POST") {
    for (const k of ["standby_token", "standby_ip", "standby_last", "standby_ok", "standby_ver", "standby_never_failback"]) {
      setting(k, "");
    }
    try { fs.unlinkSync(`${cfg.dataDir}/standby-active`); } catch { /* ignore */ }
    addEvent("settings", "已移除备机配置（本机继续作为主控）");
    return { ok: true };
  }
  if (url.pathname === "/api/standby/rotate" && method === "POST") {
    standbyToken(true);
    addEvent("settings", "已重置备机凭据（旧备机需要重新安装）");
    return { ok: true };
  }
  if (url.pathname === "/api/ddns" && method === "GET") return ddnsStatus();
  if (url.pathname === "/api/ddns/config" && method === "POST") return setDdns(body || {});
  if (url.pathname === "/api/ddns/run" && method === "POST") return await ddnsRun(body?.names || "");

  if (url.pathname === "/api/forward" && method === "GET") return { list: listForwards() };
  if (url.pathname === "/api/forward" && method === "POST") {
    if (body?.remove) return { list: removeForward(body.remove) };
    return { list: addForward({ port: body?.port, target: body?.target }) };
  }
  if (url.pathname === "/api/mesh/matrix" && method === "GET") return meshMatrix();
  if (url.pathname === "/api/audit" && method === "GET") return auditFleet();
  if (url.pathname === "/api/audit/fix" && method === "POST") return auditFix(body?.pub);

  if (url.pathname === "/api/devices" && method === "GET") {
    const devices = await be.devices();
    // 「在线」有两条依据：wg 握手（last_seen）或 HTTP 上报（last_hit）。
    // 只走 HTTP 的节点（UDP 被挡、NAT 后、代理出口）也应该显示在线。
    mergeHits(devices);

    const filter = url.searchParams.get("filter") || "all";
    let list = devices;
    if (filter === "online") list = devices.filter(d => d.online && !d.revoked_at);
    if (filter === "relay") list = devices.filter(d => d.path === "relay");
    if (filter === "offline") list = devices.filter(d => !d.online && !d.revoked_at);
    const q = (url.searchParams.get("q") || "").toLowerCase();
    if (q) list = list.filter(d => (d.name + d.hostname + d.mesh_ip).toLowerCase().includes(q));
    return {
      total: devices.length,
      online: devices.filter(d => d.online && !d.revoked_at).length,
      relay: devices.filter(d => d.path === "relay").length,
      devices: list,
      groups: groupByTag(devices),
    };
  }


  if (url.pathname === "/api/devices" && method === "POST") {
    if (typeof be.create !== "function") throw new Error("当前后端不支持直接创建设备（mock 请改用演示数据，或切 AWA_BACKEND=wg）");
    const r = await be.create(body?.name);
    return r;
  }


  // 改后台口令：改完所有已登录会话立即失效
  if (url.pathname === "/api/security/credential" && method === "POST") {
    const { verifyCredential, hashCredential, rotateSessions } = await import("./auth.js");
    const oldPw = String(body?.old || "");
    const next = String(body?.next || "");
    if (!verifyCredential(oldPw, setting("admin_credential"))) throw Object.assign(new Error("当前口令不正确"), { status: 401 });
    if (next.length < 10) throw new Error("新口令至少 10 位");
    if (next === oldPw) throw new Error("新口令不能和旧的一样");
    setting("admin_credential", hashCredential(next));
    rotateSessions();
    addEvent("auth", "后台口令已修改，所有会话失效");
    return { ok: true };
  }

  if (url.pathname === "/api/mesh/heal" && method === "POST") {
    return meshHeal();
  }


  // frp 服务端：让没有公网/不能开端口、甚至跑不了 WG 的设备把端口借出来

  // ---- 反向接入：控制台主动连出去（适合控制台没公网） ----
  if (url.pathname === "/api/outbound" && method === "GET") {
    return { frpc: frpcStatus(), consoleEndpoint: setting("wg_endpoint") || "" };
  }

  if (url.pathname === "/api/outbound/frpc" && method === "POST") {
    const act = String(body?.action || "");
    if (act === "stop") return stopFrpc();
    try {
      const r = await startFrpc({
        serverAddr: String(body?.serverAddr || "").trim(),
        serverPort: Number(body?.serverPort) || undefined,
        token: String(body?.token || "").trim(),
        wgPort: Number(body?.wgPort) || undefined,
        panelPort: Number(body?.panelPort) || undefined,
      });
      addEvent("settings", `frpc 连向 ${r.serverAddr}:${r.serverPort}`);
      return { ...r, ...frpcStatus() };
    } catch (e) {
      return { error: e.message, ...frpcStatus() };
    }
  }


  if (url.pathname === "/api/frp" && method === "GET") {
    return frpsStatus();
  }

  if (url.pathname === "/api/frp" && method === "POST") {
    const act = String(body?.action || "");
    if (act === "stop") return stopFrps();
    try {
      const r = await startFrps({
        port: Number(body?.port) || undefined,
        token: String(body?.token || "").trim() || undefined,
        rangeStart: Number(body?.rangeStart) || undefined,
        rangeEnd: Number(body?.rangeEnd) || undefined,
      });
      addEvent("settings", `frps 启动 · bind ${r.port}`);
      return { ...r, ...frpsStatus() };
    } catch (e) {
      return { error: e.message, ...frpsStatus() };
    }
  }

  // 设备侧 frpc 配置模板
  if (url.pathname === "/api/frp/client" && method === "GET") {
    const host = String(url.searchParams.get("host") || "").trim();
    const base = host || (effectiveEndpoint(req.headers.host || "").split(":")[0] || "");
    const cfg = frpcTemplate(base, Number(url.searchParams.get("local")) || 51820, Number(url.searchParams.get("remote")) || 51820);
    return { host: base, config: cfg };
  }

  if (seg[0] === "devices" && seg[2] === "routes" && method === "GET") {
    return { rows: routeTableFor(seg[1], req.headers.host), p2p: setting("p2p") === "1" };
  }


  // 重试直连：把自动回落过的设备重新打开 P2P，试一次
  if (seg[0] === "devices" && seg[2] === "p2p-retry" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    if (!dev.endpoint) throw new Error("这台还没有可用的公网地址，无法直连");
    db.prepare("UPDATE devices SET p2p = 1, p2p_miss = 0, p2p_retry_at = ? WHERE id = ?").run(now(), dev.id);
    if (isManaged()) {
      try { await wg.setEndpoint(db.prepare("SELECT public_key FROM wg_peers WHERE device_id = ?").get(dev.id).public_key, dev.endpoint); } catch { /* ignore */ }
    }
    addEvent("device", `${dev.name} 重试直连（目标 ${dev.endpoint}）`, dev.id);
    return { ok: true, endpoint: dev.endpoint };
  }

  // 直连诊断：从控制台看这台能不能被连、和其它设备的路径
  if (seg[0] === "devices" && seg[2] === "diag" && method === "GET") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    const peer = db.prepare("SELECT * FROM conn_samples WHERE device_id = ? ORDER BY at DESC LIMIT 1").get(dev.id);
    const others = db.prepare(`SELECT d.name, d.mesh_ip, d.endpoint FROM devices d
      WHERE d.revoked_at IS NULL AND d.id != ?`).all(dev.id);
    return {
      name: dev.name,
      p2p: dev.p2p !== 0,
      p2pMiss: dev.p2p_miss || 0,
      learned: dev.endpoint || "",
      reported: dev.reported_endpoint || "",
      mismatch: !!(dev.endpoint && dev.reported_endpoint && dev.endpoint.split(":")[0] !== dev.reported_endpoint.split(":")[0]),
      lastSample: peer || null,
      others: others.map(o => ({ name: o.name, meshIp: o.mesh_ip, endpoint: o.endpoint || "" })),
    };
  }

  if (seg[0] === "devices" && seg[2] === "history" && method === "GET") {
    return { samples: connectionHistory(seg[1], 3) };
  }


  // ---- 聚合入口：部署端做反代，把多个源站合成一个域名 ----
  if (url.pathname === "/api/mesh/reset-hub" && method === "POST") {
    return resetHubBinding();
  }


  // 聚合入口监听端口可自定义（改完立刻重启反代，不影响其它功能）
  if (url.pathname === "/api/proxy/port" && method === "POST") {
    const port = Number(body?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口要在 1-65535 之间");
    setting("proxy_port", String(port));
    try { stopProxy(); } catch { /* ignore */ }
    const ok = startProxy(port);
    if (!ok) throw new Error(`端口 ${port} 启动失败（可能被占用）`);
    const heal = await reconcileTunnelBackends().catch(() => null);
    addEvent("settings", `聚合入口监听端口改为 ${port}`);
    syncExposePortsFile();
    return { ok: true, port, healed: heal && heal.fixed ? heal.fixed : 0, backend: heal && heal.want };
  }


  // 是否改写 HTML 里的内网绝对地址（默认关；开了个别站点可能渲染异常）
  if (url.pathname === "/api/proxy/rewrite" && method === "POST") {
    const on = !!body?.enabled;
    setting("rewrite_internal", on ? "1" : "0");
    setRewriteInternal(on);
    addEvent("settings", `HTML 内网地址改写已${on ? "开启" : "关闭"}`);
    return { ok: true, enabled: on };
  }


  // https 页面里的 http://同域名 自动纠正（默认开）
  if (url.pathname === "/api/proxy/force-https" && method === "POST") {
    const on = !!body?.enabled;
    setting("force_https", on ? "1" : "0");
    setForceHttps(on);
    addEvent("settings", `混合内容纠正已${on ? "开启" : "关闭"}`);
    return { ok: true, enabled: on };
  }


  // 保留原始 Host 开关（关掉 = 老行为，用于排查模板按 Host 分支的问题）
  if (url.pathname === "/api/proxy/keep-host" && method === "POST") {
    const on = !!body?.enabled;
    setting("keep_host", on ? "1" : "0");
    setKeepHost(on);
    addEvent("settings", `保留原始 Host 已${on ? "开启" : "关闭"}`);
    return { ok: true, enabled: on };
  }


  // 兼容模式：完全按 0.38.x 的方式透传（用于对比"是不是反代改坏的"）
  if (url.pathname === "/api/proxy/compat" && method === "POST") {
    const on = !!body?.enabled;
    setting("compat_mode", on ? "1" : "0");
    setCompatMode(on);
    addEvent("settings", `兼容模式已${on ? "开启" : "关闭"}`);
    return { ok: true, enabled: on };
  }

  if (url.pathname === "/api/subnets" && method === "GET") {
    return { subnets: effectiveSubnets() };
  }

  if (url.pathname === "/api/scan" && method === "POST") {
    const dev = body?.deviceId ? db.prepare("SELECT * FROM devices WHERE id = ?").get(body.deviceId) : null;
    const host = String(body?.host || dev?.mesh_ip || "").trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) throw new Error("要一个 IP（设备 mesh 地址或内网地址）");
    return scanPorts(host, String(body?.ports || "").split(/[,\s]+/).filter(Boolean));
  }

  if (seg[0] === "tasks" && seg[1] && method === "GET") {
    return taskStatus(seg[1]);
  }

  if (url.pathname === "/api/scan/at-device" && method === "POST") {
    return createNodeScan(body?.deviceId, body?.target, body?.ports);
  }
  if (url.pathname === "/api/scan/at-device" && method === "GET") {
    return nodeScanStatus(url.searchParams.get("id") || "");
  }

  if (url.pathname === "/api/diag/path" && method === "POST") {
    return pathDiag(String(body?.host || "").trim());
  }

  if (url.pathname === "/api/scan-full" && method === "POST") {
    return startScanJob(String(body?.host || "").trim());
  }

  if (url.pathname === "/api/scan-full" && method === "GET") {
    return scanJobStatus(url.searchParams.get("id") || "");
  }

  if (url.pathname === "/api/scan-subnet" && method === "POST") {
    return scanSubnet(body?.cidr, String(body?.ports || "").split(/[,\s]+/).filter(Boolean), body?.focus);
  }

  if (/^\/api\/sites\/[^/]+\/force$/.test(url.pathname) && method === "POST") {
    const id = url.pathname.split("/")[3];
    const on = body?.on ? 1 : 0;
    db.prepare("UPDATE sites SET force_primary = ? WHERE id = ?").run(on, id);
    addEvent("site", on ? "已设为强制主源站（忽略探测结果）" : "已取消强制主源站");
    return { ok: true, on: !!on };
  }
  if (/^\/api\/sites\/[^/]+\/trace$/.test(url.pathname) && method === "GET") {
    return await siteTrace(url.pathname.split("/")[3]);
  }
  if (url.pathname === "/api/sites" && method === "GET") {
    // 回显必须和 server.js 的启动逻辑同口径（未设置时：改写开、保留 Host 开、兼容模式关）
    return { ...proxyStatus(), rewriteInternal: setting("rewrite_internal") !== "0", forceHttps: setting("force_https") !== "0", keepHost: setting("keep_host") !== "0", compatMode: setting("compat_mode") === "1", sites: listSites() };
  }

  if (url.pathname === "/api/sites" && method === "POST") {
    const hostname = String(body?.hostname || "").trim().toLowerCase();
    const rawTargets = (Array.isArray(body?.targets) ? body.targets : String(body?.targets || "").split(/[,\n]/))
      .map(x => String(x).trim()).filter(Boolean);
    if (!/^[a-z0-9.*-]+$/.test(hostname)) throw new Error("域名格式不对");
    // 指向「设备自己的内网 IP」时换成 mesh IP，避免为一个 VCN 网段配网关
    const targets = rawTargets.map(t => {
      const [h, p] = String(t).replace(/^https?:\/\//, "").split(":");
      const n = normalizeTarget(h);
      return p ? `${n.host}:${p}` : n.host;
    });
    if (!targets.length) throw new Error("至少一个源站，例：10.0.0.109:8000");
    const norm = targets.map(t => (/^https?:\/\//.test(t) ? t : "http://" + t));
    const id = "site_" + crypto.randomBytes(4).toString("hex");
    const expose = String(body?.expose || "direct") === "tunnel" ? "tunnel" : "direct";
    const exposePort = Number(body?.exposePort) > 0 ? Number(body.exposePort) : 80;
    db.prepare("INSERT INTO sites(id,hostname,targets,mode,note,created_at,expose,expose_port,upstream_host) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id, hostname, JSON.stringify(norm), body?.mode === "standby" ? "standby" : "lb",
           String(body?.note || "").slice(0, 120), now(), expose, exposePort, String(body?.upstreamHost || "").trim() || null);
    if (body?.passthrough !== undefined) {
      db.prepare("UPDATE sites SET passthrough = ? WHERE id = ?").run(body.passthrough ? 1 : 0, id);
    }
    addEvent("site", `新增聚合入口 ${hostname} → ${norm.length} 个源站`);
    syncExposePortsFile();
    const auto = await syncAutoGateways().catch(() => null);

    // 对外方式：direct = DNS A 指向本机 80（需要映射 80:8080）
    //          tunnel = 走 Cloudflare 隧道，源站固定 http://127.0.0.1:8080（不用开端口）

    let dns = { ok: false, reason: "未尝试" };
    let tunnel = null;

    if (expose === "tunnel") {
      try {
        const account = cfAccount();
        if (!account) throw new Error("先填 Cloudflare Account ID（设置 → Cloudflare）");
        const tunnelName = String(body?.tunnelName || setting("cf_tunnel_name") || "awamesh").trim();
        const tun = await pickTunnel(account, tunnelName, setting("cf_tunnel_id") || "");
        await publishIngress(account, tun.id, hostname, [`http://127.0.0.1:${proxyPort()}`]);
        const zone = await zoneFor(hostname);
        if (!zone) throw new Error(`找不到 ${hostname} 的 zone（Token 需要 Zone→DNS→Write）`);
        await pointDns(zone, hostname, tun.id);
        const token = await tunnelToken(account, tun.id);
        db.prepare(`INSERT INTO tunnels(id,name,hostname,backend,health,latency_ms,last_check,migratable)
          VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET backend=excluded.backend, name=excluded.name, last_check=excluded.last_check`)
          .run(`cf_${tun.id}_${hostname}`, `CF · ${hostname}`, hostname, `http://127.0.0.1:${proxyPort()}`, "unknown", null, now(), 0);
        try { startConnector(token); } catch { /* 已有连接器在跑 */ }
        tunnel = { ok: true, tunnelId: tun.id, backend: `http://127.0.0.1:${proxyPort()}`, access: `https://${hostname}` };
        dns = { ok: true, target: `${tun.id}.cfargotunnel.com`, zone: zone.name, viaTunnel: true };
        addEvent("site", `${hostname} 走 Cloudflare 隧道（源站 127.0.0.1:${proxyPort()}）`);
      } catch (e) {
        tunnel = { ok: false, reason: e.message };
        dns = { ok: false, reason: e.message };
      }
    } else {
      try {
        const ip = String(effectiveEndpoint("") || "").split(":")[0] || cfg.publicHost || "";
        dns = await ensureDnsFor(hostname, ip, false);
        dns.exposePort = exposePort;
        dns.compose = `      - "${exposePort}:${proxyPort()}"   # ${hostname}`;
        dns.access = exposePort === 80 ? `http://${hostname}` : `http://${hostname}:${exposePort}`;
        if (dns.ok) addEvent("site", `${hostname} DNS 已指向 ${dns.target}，对外端口 ${exposePort}`);
      } catch (e) { dns = { ok: false, reason: e.message }; }
    }

    return { ok: true, id, auto, dns, tunnel, expose };
  }




  // 设置这台设备接入哪个 hub（空 = 直接用控制台）
  if (seg[0] === "devices" && seg[2] === "hub" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    const hubId = String(body?.hubId || "").trim();
    if (hubId) {
      const hub = db.prepare("SELECT * FROM devices WHERE id = ? AND revoked_at IS NULL").get(hubId);
      if (!hub) throw new Error("hub 设备不存在");
      if (!String(hub.roles || "").includes("hub")) throw new Error("那台没有勾「hub」角色");
      if (hubId === dev.id) throw new Error("不能接到自己");
    }
    db.prepare("UPDATE devices SET hub_id = ? WHERE id = ?").run(hubId || null, dev.id);
    addEvent("device", `${dev.name} 的接入 hub 改为 ${hubId ? hubId : "控制台"}`, dev.id);
    return { ok: true, hubId: hubId || null };
  }


  // 清掉错误的出口地址：控制台一直在往一个旧地址发包，导致 0 接收
  if (seg[0] === "devices" && seg[2] === "reset-endpoint" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    const peer = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(dev.id);
    if (!peer) throw new Error("这台没有对端记录");

    // 内核里先摘掉再按「不带 endpoint」重加：之后只能靠对方主动发包让 WG 自己学到地址
    if (isManaged()) {
      try { await wg.removePeer(peer.public_key); } catch { /* ignore */ }
      try { await wg.addPeer(peer.public_key, peer.address, splitRoutes(dev.routes)); } catch { /* ignore */ }
      try { await wg.setAllowedIps(peer.public_key, allowedFor(dev)); } catch { /* ignore */ }
    }
    db.prepare("UPDATE devices SET endpoint = NULL, reported_endpoint = NULL WHERE id = ?").run(dev.id);
    addEvent("device", `${dev.name} 的出口地址已重置（等它自己上报）`, dev.id);
    return { ok: true, name: dev.name };
  }

  // 一键把「本机上报的内网网段」发布成网关（不想建站点也想让 LAN 访问 mesh 时用）
  if (seg[0] === "devices" && seg[2] === "gateway" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    const on = body?.enable !== false;
    const cidrs = splitRoutes(dev.lan_cidr || "");
    if (on && !cidrs.length) throw new Error("这台上报的内网网段是空的，没法发布");

    let roles = String(dev.roles || "node").split(",").map(x => x.trim()).filter(Boolean);
    let routes = splitRoutes(dev.routes);
    if (on) {
      if (!roles.includes("gateway")) roles.push("gateway");
      routes = [...new Set([...routes, ...cidrs])];
      db.prepare("UPDATE devices SET roles = ?, routes = ?, auto_routes = ? WHERE id = ?")
        .run(roles.join(","), routes.join(","), cidrs.join(","), dev.id);
    } else {
      roles = roles.filter(r => r !== "gateway");
      const auto = splitRoutes(dev.auto_routes || "");
      routes = routes.filter(r => !auto.includes(r));
      db.prepare("UPDATE devices SET roles = ?, routes = ?, auto_routes = '' WHERE id = ?")
        .run(roles.join(","), routes.join(","), dev.id);
    }
    const peer = db.prepare("SELECT public_key FROM wg_peers WHERE device_id = ?").get(dev.id);
    if (isManaged() && peer?.public_key) {
      try { await wg.setAllowedIps(peer.public_key, allowedFor({ ...dev, roles: roles.join(","), routes: routes.join(",") })); } catch { /* ignore */ }
    }
    addEvent("device", `${dev.name} ${on ? "发布" : "撤销"}内网网段 ${cidrs.join(",") || ""}`, dev.id);
    return { ok: true, roles, routes };
  }

  // 调整源站顺序：顺序即优先级（第一个=主，依次备1/备2…）
  if (seg[0] === "sites" && seg[2] === "update" && method === "POST") {
    const row = db.prepare("SELECT * FROM sites WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("不存在");
    const targets = (Array.isArray(body?.targets) ? body.targets : parseTargets(row.targets))
      .map(x => String(x).trim()).filter(Boolean)
      .map(t => (/^https?:\/\//.test(t) ? t : "http://" + t))
      // 和新建时一致：设备自己的内网 IP 自动换成 mesh 地址
      .map(u => {
        const m = /^(https?:\/\/)([^/:]+)(.*)$/.exec(u);
        if (!m) return u;
        const n = normalizeTarget(m[2]);
        return m[1] + n.host + m[3];
      });
    if (body?.passthrough !== undefined) {
      db.prepare("UPDATE sites SET passthrough = ? WHERE id = ?").run(body.passthrough ? 1 : 0, seg[1]);
    }
    const uh = body?.upstreamHost !== undefined ? String(body.upstreamHost || "").trim() : (row.upstream_host || "");
    db.prepare("UPDATE sites SET targets = ?, mode = ?, upstream_host = ? WHERE id = ?")
      .run(JSON.stringify(targets), body?.mode === "standby" ? "standby" : row.mode, uh || null, seg[1]);
    addEvent("site", `调整 ${row.hostname} 源站顺序（${targets.length} 个）`);

    // 换了上游域名 / 直通状态 = 源站返回的页面和资源变了。
    // 边缘缓存里可能还留着上一次（Host 不对时）生成的挑战 JSON，
    // 不清掉就会出现「CSS 请求回来一段 JSON，页面完全没样式」。
    let purged = null;
    const hostChanged = body?.upstreamHost !== undefined && (uh || "") !== (row.upstream_host || "");
    const passChanged = body?.passthrough !== undefined && (!!body.passthrough) !== !!row.passthrough;
    if (hostChanged || passChanged) {
      purged = await purgeCacheFor(row.hostname).catch(e => ({ ok: false, reason: e.message }));
      if (purged && purged.ok) addEvent("site", `已清 ${row.hostname} 的 Cloudflare 缓存`);
    }

    const auto = await syncAutoGateways().catch(() => null);
    return { ok: true, targets, auto, purged };
  }

  // 前端「强制主源站 / 追踪」两个按钮对应的接口，之前只写了前端没写后端 ——
  // 点了没反应也不报错，属于「看起来能用其实空转」的那类坑。
  if (seg[0] === "sites" && seg[2] === "force" && method === "POST") {
    const row = db.prepare("SELECT * FROM sites WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("不存在");
    const on = body?.on === 1 || body?.on === true || body?.on === "1" ? 1 : 0;
    db.prepare("UPDATE sites SET force_primary = ? WHERE id = ?").run(on, seg[1]);
    addEvent("site", `${row.hostname} ${on ? "强制主源站（忽略探测结果）" : "取消强制主源站"}`);
    return { ok: true, force_primary: on };
  }

  if (seg[0] === "sites" && seg[2] === "trace" && method === "GET") {
    const row = db.prepare("SELECT * FROM sites WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("不存在");
    const list = parseTargets(row.targets);
    const pick = pickTarget({ ...row, targets: list }) || "";
    const pickIndex = Math.max(0, list.indexOf(pick));

    // ① 直连源站：面板这台机器能不能取到
    let status = 0, snippet = "", error = "";
    try {
      const r = await fetch(pick, { signal: AbortSignal.timeout(5000) });
      status = r.status;
      snippet = (await r.text()).slice(0, 200);
    } catch (e) { error = e.message; }

    // ② 经面板聚合入口转发：走真实的反代链路（Host 用站点域名）
    let viaProxy = {};
    const pport = Number(setting("proxy_port") || 0);
    if (pport) {
      try {
        const r = await fetch(`http://127.0.0.1:${pport}/`, {
          headers: { Host: row.hostname },
          signal: AbortSignal.timeout(6000),
        });
        const t = await r.text();
        viaProxy = { status: r.status, bytes: t.length };
      } catch (e) { viaProxy = { error: e.message }; }
    }

    return { pick, pickIndex, status, snippet, error, viaProxy, mode: row.mode, forcePrimary: Number(row.force_primary || 0) === 1 };
  }

  if (seg[0] === "sites" && seg[2] === "delete" && method === "POST") {
    const row = db.prepare("SELECT * FROM sites WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("不存在");
    db.prepare("DELETE FROM sites WHERE id = ?").run(seg[1]);
    addEvent("site", `删除聚合入口 ${row.hostname}`);
    syncExposePortsFile();

    // 联动清理：DNS 记录、隧道 ingress 一起删，别留垃圾
    let dns = { ok: false, reason: "未尝试" };
    let tunnel = null;
    try {
      dns = await deleteDnsFor(row.hostname);
      if (dns.ok && dns.removed) addEvent("site", `已删除 ${row.hostname} 的 ${dns.removed} 条 DNS 记录`);
    } catch (e) { dns = { ok: false, reason: e.message }; }
    try {
      const t = db.prepare("SELECT * FROM tunnels WHERE hostname = ?").get(row.hostname);
      if (t) {
        // 真正把规则从 Cloudflare 隧道里摘掉，别只删本地记录
        let ing = { ok: false, reason: "未尝试" };
        try {
          const acc = cfAccount();
          const m = /^cf_([0-9a-f-]{36})_/.exec(t.id);
          if (acc && m) ing = await removeIngress(acc, m[1], row.hostname);
        } catch (e) { ing = { ok: false, reason: e.message }; }
        db.prepare("DELETE FROM tunnels WHERE hostname = ?").run(row.hostname);
        tunnel = ing;
        if (ing.ok && ing.removed) addEvent("site", `已从隧道移除 ${row.hostname} 的规则`);
      }
    } catch { /* ignore */ }

    const auto = await syncAutoGateways().catch(() => null);
    return { ok: true, auto, dns, tunnel };
  }


  // 自测：在容器内按 Host 头请求本地反代，判断「打不开」是反代还是端口映射/证书
  if (seg[0] === "sites" && seg[2] === "selftest" && method === "POST") {
    const row = db.prepare("SELECT * FROM sites WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("不存在");
    const port = proxyPort();
    const t0 = Date.now();
    const out = await new Promise((resolve) => {
      const req2 = http.request({ host: "127.0.0.1", port, path: "/", method: "GET", timeout: 5000,
        headers: { Host: row.hostname, "User-Agent": "awamesh-selftest" } }, (r2) => {
        let len = 0;
        r2.on("data", (c) => { len += c.length; });
        r2.on("end", () => resolve({ ok: r2.statusCode < 500, status: r2.statusCode, ms: Date.now() - t0, bytes: len }));
      });
      req2.on("timeout", () => { req2.destroy(); resolve({ ok: false, status: 0, ms: Date.now() - t0, why: "超时" }); });
      req2.on("error", (e) => resolve({ ok: false, status: 0, ms: Date.now() - t0, why: e.message }));
      req2.end();
    });
    const verdict = out.ok
      ? `反代正常（HTTP ${out.status}，${out.ms}ms，${out.bytes} 字节）——外部打不开就是端口映射或安全组的问题`
      : `反代本身失败：${out.why || "HTTP " + out.status}`;
    return { ...out, port, hostname: row.hostname, verdict };
  }


  // 把某个站点的 DNS 重新指到隧道（修 1002 / 记录冲突时用）
  if (seg[0] === "sites" && seg[2] === "repair-dns" && method === "POST") {
    const row = db.prepare("SELECT * FROM sites WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("不存在");
    if (row.expose !== "tunnel") throw new Error("这个站点是直连模式，不需要 tunnel CNAME");
    const acc = cfAccount();
    if (!acc) throw new Error("先填 Cloudflare Account ID");
    const t = db.prepare("SELECT * FROM tunnels WHERE hostname = ?").get(row.hostname);
    const m = t && /^cf_([0-9a-f-]{36})_/.exec(t.id);
    if (!m) throw new Error("找不到这个域名对应的隧道记录，先重建站点");
    const zone = await zoneFor(row.hostname);
    if (!zone) throw new Error("找不到 zone");
    const rec = await pointDns(zone, row.hostname, m[1]);
    addEvent("site", `${row.hostname} 的 DNS 已重新指向隧道`);
    return { ok: true, zone: zone.name, record: { type: rec?.type, content: rec?.content, proxied: rec?.proxied } };
  }


  // 直通模式：隧道直接指向源站（和"发布服务"同一条链路），不经本地反代
  if (seg[0] === "sites" && seg[2] === "passthrough" && method === "POST") {
    const row = db.prepare("SELECT * FROM sites WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("不存在");
    if (row.expose !== "tunnel") throw new Error("只有隧道站点需要直通");
    const on = !!body?.enabled;
    db.prepare("UPDATE sites SET passthrough = ? WHERE id = ?").run(on ? 1 : 0, row.id);

    const acc = cfAccount();
    if (!acc) throw new Error("先填 Cloudflare Account ID");
    const t = db.prepare("SELECT * FROM tunnels WHERE hostname = ?").get(row.hostname);
    const m = t && /^cf_([0-9a-f-]{36})_/.exec(t.id);
    if (!m) throw new Error("找不到这个域名的隧道记录");

    // 直通 = 走 L4 透传（按 Host 选后端、字节原样转发），既保主备又不改内容
    const backend = on
      ? `http://127.0.0.1:${Number(setting("l4_port") || 18081)}`
      : `http://127.0.0.1:${proxyPort()}`;
    await publishIngress(acc, m[1], row.hostname, [backend]);
    db.prepare("UPDATE tunnels SET backend = ? WHERE hostname = ?").run(backend, row.hostname);
    // 切链路后边缘缓存里还是旧 Host 的结果，必须清掉，否则页面继续是旧的（甚至 CSS 变 JSON）
    const purged = await purgeCacheFor(row.hostname).catch(e => ({ ok: false, reason: e.message }));
    addEvent("site", `${row.hostname} ${on ? "改为直通源站" : "改回经本地反代"}：${backend}`);
    return { ok: true, enabled: on, backend, purged };
  }

  if (url.pathname === "/api/sites/probe" && method === "POST") {
    return probeSites();
  }

  // 手动清缓存：页面「没样式 / 还是旧内容」时先点这个，不用去 CF 后台
  if (seg[0] === "sites" && seg[2] === "purge" && method === "POST") {
    const row = db.prepare("SELECT * FROM sites WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("不存在");
    try {
      const r = await purgeCacheFor(row.hostname);
      if (r.ok) addEvent("site", `${row.hostname} 的 Cloudflare 缓存已清（zone ${r.zone}）`);
      return r;
    } catch (e) {
      // 不把 CF 的原始 502 丢给前端（会变成「请求失败（HTTP 502）」这种没信息量的提示）
      return {
        ok: false,
        reason: e.message || "Cloudflare 拒绝清缓存",
        hint: "Token 需要 Zone → Cache Purge 权限；没有就先去 Cloudflare 后台 Purge Everything",
      };
    }
  }

  if (url.pathname === "/api/tunnels/gc" && method === "POST") {
    if (!cfEnabled() || !cfAccount()) throw new Error("先配好 Cloudflare Token 和 Account ID");
    const account = cfAccount();
    const tun = await pickTunnel(account, setting("cf_tunnel_name") || "awamesh", setting("cf_tunnel_id") || "");
    const r = await gcTunnelIngress(account, tun.id, req);
    return { ok: true, tunnelName: tun.name, dropped: r.dropped };
  }

  if (url.pathname === "/api/tunnels/probe" && method === "POST") {
    return probeTunnels();
  }

  if (url.pathname === "/api/wg/selftest" && method === "POST") {
    return meshSelftest();
  }

  if (url.pathname === "/api/backup/export" && method === "GET") {
    return exportBundle();
  }

  if (url.pathname === "/api/backup/import" && method === "POST") {
    return importBundle(body?.bundle || body, body?.mode === "merge" ? "merge" : "replace");
  }

  if (url.pathname === "/api/update/check" && method === "GET") {
    return updateCheck();
  }

  if (url.pathname === "/api/update/status" && method === "GET") {
    return upgradeStatus();
  }

  if (url.pathname === "/api/update/apply" && method === "POST") {
    return { ok: true, request: requestUpgrade("manual") };
  }

  if (url.pathname === "/api/update/auto" && method === "POST") {
    const on = body?.enabled === true || body?.enabled === "1";
    setting("auto_upgrade", on ? "1" : "0");
    addEvent("settings", on ? "已开启自动升级（有新版本自动排队）" : "已关闭自动升级");
    return { ok: true, auto: on };
  }

  if (url.pathname === "/api/settings/public-url" && method === "POST") {
    const v = String(body?.url || "").trim().replace(/\/+$/, "");
    if (v && !/^https?:\/\/[^\s]+$/.test(v)) throw new Error("要写成 https://域名（不要带路径）");
    setting("public_url", v);
    addEvent("settings", v ? `对外地址设为 ${v}` : "对外地址已清空（改为自动推导）");
    return { ok: true, publicUrl: v };
  }

  if (url.pathname === "/api/wg/profile" && method === "GET") {
    if (typeof be.profile !== "function") throw new Error("当前后端不是 wg");
    const { serverPriv, ...rest } = be.profile();
    return { ...rest, managed: isManaged() };
  }

  if (url.pathname === "/api/wg/profile" && method === "POST") {
    if (typeof be.profile !== "function") throw new Error("当前后端不是 wg");
    const mode = body?.mode === "custom" ? "custom" : body?.mode === "builtin" ? "builtin" : (setting("wg_mode") || "builtin");
    setting("wg_mode", mode);

    if (body?.endpoint !== undefined) {
      const ep = String(body.endpoint).trim();
      setting(mode === "custom" ? "wg_external_endpoint" : "wg_endpoint", ep);
    }
    if (body?.subnet) setting("wg_subnet", String(body.subnet).trim());
    if (body?.mtu) setting("wg_mtu", String(body.mtu));
    if (body?.dns !== undefined) setting("wg_dns", String(body.dns).trim());
    if (body?.lanRoutes !== undefined) setting("wg_lan_routes", String(body.lanRoutes).trim());
    if (mode === "custom" && body?.serverPub !== undefined) {
      const pub = String(body.serverPub).trim();
      if (!/^[A-Za-z0-9+/]{43}=?$/.test(pub)) throw new Error("服务端公钥格式不对（应为 44 字符 base64）");
      setting("wg_external_pub", pub.endsWith("=") ? pub : pub + "=");
    }
    // 默认模式：Endpoint 没填就用当前访问地址推导，做到「开箱即用」
    if (mode === "builtin" && !setting("wg_endpoint")) {
      const hostOnly = String(req.headers?.host || "").split(":")[0];
      if (hostOnly && hostOnly !== "localhost") {
        setting("wg_endpoint", `${hostOnly}:${process.env.AWA_WG_PORT || setting("wg_port") || 51820}`);
      }
    }
    // 自定义模式必须两样都齐，否则生成的客户端配置连不上
    if (mode === "custom") {
      const ep = setting("wg_external_endpoint") || "";
      const pub = setting("wg_external_pub") || "";
      if (!ep || !pub) throw new Error("自定义服务端需要同时填「Endpoint」和「服务端公钥」（OpenWrt 上 wg show 的 public key）");
    }
    if (body?.regen) {
      const { genKeypair } = await import("./wg.js");
      const kp = genKeypair();
      setting("wg_server_priv", kp.privateKey);
      setting("wg_server_pub", kp.publicKey);
      addEvent("settings", "已重新生成服务端密钥（需同步更新 WireGuard 服务端配置）");
    } else {
      addEvent("settings", "WireGuard 服务端参数已更新");
    }
    if (typeof globalThis.__awaWgRetry === "function") {
      try { await globalThis.__awaWgRetry(); } catch (e) { addEvent("settings", "重试接管 WireGuard 失败：" + e.message); }
    }
    const { serverPriv, ...rest } = be.profile();
    return { ...rest, managed: isManaged() };
  }

  if (url.pathname === "/api/wg/check" && method === "GET") {
    return wgCheck();
  }

  if (url.pathname === "/api/wg/sync" && method === "POST") {
    if (typeof be.sync !== "function") throw new Error("当前后端不是 wg");
    if (!body?.text) throw new Error("请粘贴 wg show 的输出");
    return be.sync(body.text);
  }


  if (seg[0] === "devices" && seg[2] === "config" && method === "GET") {
    const peer = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(seg[1]);
    if (!peer) throw new Error("该设备没有配置记录");
    if (!peer.private_key) {
      throw new Error("这台是节点自助加入的，私钥只存在于节点本机（这是设计如此）");
    }
    const pf = be.profile?.() || {};
    const { clientConfig } = await import("./wg.js");
    const endpoint = effectiveEndpoint(req.headers?.host || "");
    return {
      endpointSet: !!endpoint,
      clientConfig: clientConfig({
        privateKey: peer.private_key,
        address: `${peer.address}/${(pf.subnet || cfg.meshCidr).split("/")[1] || 24}`,
        serverPubKey: pf.serverPub,
        endpoint: endpoint || "<先在设置里填 Endpoint>",
        subnet: pf.subnet || cfg.meshCidr,
        mtu: pf.mtu || 1420,
        dns: pf.dns || "",
        extraRoutes: pf.lanRoutes ? pf.lanRoutes.split(",").map(x => x.trim()).filter(Boolean) : [],
      }),
    };
  }


  // 把 mesh 内某台设备的端口，经 Cloudflare 隧道发布成域名
  if (seg[0] === "devices" && seg[2] === "publish" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    if (dev.revoked_at) throw new Error("该设备已吊销");
    if (!dev.mesh_ip) throw new Error("这台还没有 mesh 地址");

    const hostname = String(body?.hostname || "").trim().toLowerCase().slice(0, 120);
    const port = Number(body?.port || 0);
    const scheme = body?.scheme === "https" ? "https" : "http";
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(hostname)) throw new Error("域名格式不对，例：nas.example.com");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口范围 1-65535");

    const backend = `${dev.mesh_ip}:${port}`;
    const exist = db.prepare("SELECT * FROM tunnels WHERE hostname = ?").get(hostname);
    if (exist) {
      db.prepare("UPDATE tunnels SET backend = ?, health = 'unknown', last_check = ?, migratable = ? WHERE id = ?")
        .run(backend, now(), 0, exist.id);
    } else {
      const id = "t_" + crypto.randomBytes(4).toString("hex");
      db.prepare(`INSERT INTO tunnels(id,name,hostname,backend,health,latency_ms,last_check,migratable,demo)
                  VALUES(?,?,?,?,?,?,?,?,0)`)
        .run(id, hostname.split(".")[0], hostname, backend, "unknown", null, now(), 0);
    }
    addEvent("tunnel", `${hostname} → ${backend}（发布自 ${dev.name}）`, dev.id);

    const ingress = `# cloudflared 的 config.yml（命名隧道）或 Dashboard → Public Hostname
ingress:
  - hostname: ${hostname}
    service: ${scheme}://${backend}
  - service: http_status:404
`;
    const command = `docker run -d --name cf-${hostname.split(".")[0]} --restart unless-stopped \
  --network host \
  cloudflare/cloudflared:latest tunnel --no-autoupdate run --token <CF_TUNNEL_TOKEN>`;

    return { ok: true, hostname, backend, ingress, command,
      note: "cloudflared 必须跑在 mesh 内的一台机器上（控制台或任意节点），用 --network host 才能看到 10.88.0.0/24" };
  }

  if (seg[0] === "devices" && seg[2] === "roles" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    const allowed = ["node", "relay", "gateway", "exit", "server", "hub"];
    const roles = (Array.isArray(body?.roles) ? body.roles : [])
      .map(r => String(r).trim()).filter(r => allowed.includes(r));
    if (!roles.includes("node")) roles.unshift("node");
    const routes = splitRoutes(body?.routes).filter(c => /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c));
    db.prepare("UPDATE devices SET roles = ?, routes = ? WHERE id = ?")
      .run(roles.join(","), routes.join(","), seg[1]);

    // 角色里勾了「中继」= 这台同时充当 DERP 节点，自动在中继页建一条对应记录，
    // 这样不用再单独"添加中继"，两边也不会对不上。
    const rid = "relay_" + dev.id;
    if (roles.includes("relay")) {
      const ep = String(dev.endpoint || "").replace(/^\[/, "").replace(/\]:\d+$/, "").replace(/:\d+$/, "");
      const addr = ep || String(dev.mesh_ip || "").replace(/\.\d+$/, ".1");
      const port = 18444;
      const exists = db.prepare("SELECT id FROM relays WHERE id = ?").get(rid);
      if (exists) {
        db.prepare("UPDATE relays SET name = ?, addr = ?, port = ?, device_id = ?, enabled = 1 WHERE id = ?")
          .run(dev.name + " · 中继", addr, port, dev.id, rid);
      } else {
        db.prepare(`INSERT INTO relays(id,name,region,region_code,addr,port,visibility,quota_gb,used_gb,state,enabled,last_health,demo,kind,device_id)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(rid, dev.name + " · 中继", "由设备兼任", "", addr, port, "public", 0, 0, "unknown", 1, null, 0, "derp", dev.id);
      }
      // 顺手把它设成 WG 入口（借出 51821/udp）并下发 frps 安装任务，做到「勾一下就自动接好」
      const borrowPort = 51821;
      const fpToken = crypto.randomBytes(12).toString("hex");
      db.prepare("UPDATE relays SET borrow_port = ?, frp_token = ? WHERE id = ?").run(borrowPort, fpToken, rid);
      if (dev.endpoint) {
        const script = [
          "#!/bin/sh",
          `PORT=${borrowPort}`,
          `SRV="${publicBase(req)}"`,
          'TOKEN="$(cat /etc/wireguard/awa.token 2>/dev/null)"',
          "mkdir -p /etc/frp",
          `printf 'bindPort = 7000\\nauth.token = "${fpToken}"\\n' > /etc/frp/frps.toml`,
          "# 优先用本机已有的 frps（镜像自带），没有就从控制台拉一份，最后才退回 docker",
          "BIN=\"$(command -v frps || true)\"",
          "if [ -z \"$BIN\" ]; then",
          "  curl -fsSL --max-time 60 -H \"Authorization: Bearer $TOKEN\" \"$SRV/api/bin/frps\" -o /usr/local/bin/frps 2>/dev/null && chmod +x /usr/local/bin/frps && BIN=/usr/local/bin/frps",
          "fi",
          "if [ -n \"$BIN\" ]; then",
          "  pkill -f 'frps -c /etc/frp' 2>/dev/null || true",
          "  nohup \"$BIN\" -c /etc/frp/frps.toml >/var/log/awa-frps.log 2>&1 &",
          "  sleep 2; pgrep -f 'frps -c /etc/frp' >/dev/null && echo \"frps 已启动（本地二进制）\" || echo 'frps 启动失败，看 /var/log/awa-frps.log'",
          "  exit 0",
          "fi",
          "command -v docker >/dev/null 2>&1 || { echo '没有 frps 也没有 docker，跳过'; exit 0; }",
          "docker rm -f awa-frps >/dev/null 2>&1 || true",
          `docker run -d --name awa-frps --restart unless-stopped -p 7000:7000 -p \${PORT}:\${PORT}/udp \\`,
          "  -v /etc/frp/frps.toml:/etc/frp/frps.toml snowdreamtech/frps:latest -c /etc/frp/frps.toml",
          "sleep 2; docker ps --filter name=awa-frps --format '{{.Status}}'",
        ].join("\n");
        const t0 = enqueueTask(dev.id, `自动安装 frps（WG 入口 ${addr}:${borrowPort}）`, script);
        db.prepare("UPDATE relays SET frps_task_id = ? WHERE id = ?").run(t0.id, rid);
      }
      addEvent("relay", `${dev.name} 兼任中继（DERP ${addr}:${port}，WG 入口 ${addr}:${borrowPort}）`, dev.id);
    } else {
      try { db.prepare("DELETE FROM relays WHERE id = ?").run(rid); } catch { /* ignore */ }
    }

    // 网段变化要同步到服务端对端的 allowed-ips，否则控制台到不了那个网段
    const peer = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(seg[1]);
    if (peer && isManaged()) {
      try { await wg.addPeer(peer.public_key, peer.address, routes); } catch { /* 接口不在就忽略 */ }
    }
    addEvent("device", `${dev.name} 角色设为 ${roles.join("+")}${routes.length ? "，发布 " + routes.join(",") : ""}`, seg[1]);
    return { ok: true, roles, routes };
  }

  if (seg[0] === "devices" && seg[2] === "deploy" && method === "POST") {
    return deployInfo(seg[1], req);
  }


  // 彻底删除设备（与吊销不同：连记录和凭据一起清掉）
  if (seg[0] === "devices" && seg[2] === "delete" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    // 只清这台设备自己的发布记录（按后端地址匹配它的 mesh IP / 内网 IP），别误删别人的
    try {
      const mine = db.prepare("SELECT hostname FROM tunnels WHERE backend LIKE ?").all(`%${dev.mesh_ip}%`);
      for (const t of mine) {
        if (!t.hostname) continue;
        try { await deleteDnsFor(t.hostname); } catch { /* ignore */ }
        db.prepare("DELETE FROM tunnels WHERE hostname = ?").run(t.hostname);
      }
    } catch { /* ignore */ }
    if (!dev) throw new Error("设备不存在");
    const peer = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(seg[1]);
    if (peer?.public_key && isManaged()) {
      try { await wg.removePeer(peer.public_key); } catch { /* 忽略 */ }
    }
    db.prepare("DELETE FROM wg_peers WHERE device_id = ?").run(seg[1]);
    db.prepare("DELETE FROM devices WHERE id = ?").run(seg[1]);
    db.prepare("DELETE FROM events WHERE device_id = ?").run(seg[1]);
    addEvent("device", `已删除设备 ${dev.name}（节点下次同步时会自动清理本机配置）`);
    return { ok: true };
  }


  // 手动卸载命令：节点离线 / 控制台地址变了导致自动清理跑不到时用

  // 单台设备的实时握手（控制台自己读 wg dump，不用登那台机器）
  if (seg[0] === "devices" && seg[2] === "status" && method === "GET") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    const peer = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(seg[1]);
    if (!peer) throw new Error("该设备没有对端记录（自助加入的需要节点先连上）");

    let row = null;
    let managed = false;
    try {
      if (isManaged()) {
        managed = true;
        const dump = await wg.dump();
        row = dump.find(p => p.publicKey === peer.public_key) || null;
      }
    } catch { /* 读取失败当作未知 */ }

    const t = now();
    const hs = row?.handshake || 0;
    return {
      managed,
      iface: wg.iface,
      found: !!row,
      endpoint: row?.endpoint || dev.endpoint || "",
      handshake: hs || null,
      handshakeAgo: hs ? t - hs : null,
      rx: row?.rx ?? null,
      tx: row?.tx ?? null,
      alive: !!hs && t - hs < 180,
      tsIp: dev.ts_ip || "",
      tsAgo: dev.ts_at ? t - dev.ts_at : null,
      hints: !managed
        ? ["控制台未托管 awa0，读不到握手状态：先解决 NET_ADMIN（见设置页检测结果）"]
        : !row
          ? ["控制台接口里没有这个对端：点一次「一键部署」重新下发，或重启容器让它从库里恢复"]
          : !hs
            ? ["从未握手：UDP 51820 到控制台不通（云安全组 / 实例 iptables / 端口映射）"]
            : [],
    };
  }


  // 修复节点凭据：token 被换掉后（或老数据没密文副本）用它把节点救回来
  if (seg[0] === "devices" && seg[2] === "token" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    const { token, reused } = currentNodeToken(dev, "nt_");
    const base = publicBase(req);
    const command = `printf '%s' '${token}' > /etc/wireguard/awa.token && chmod 600 /etc/wireguard/awa.token && ` +
      `curl -fsSL -H "Authorization: Bearer ${token}" '${base}/api/join/peers.sh' | sh`;
    addEvent("device", `为 ${dev.name} 生成凭据修复命令${reused ? "（沿用现有）" : "（已重新签发）"}`, seg[1]);
    return { token, reused, command };
  }


  // 单台开关：关掉后它只经控制台转发（对称 NAT / 代理环境用）
  if (seg[0] === "devices" && seg[2] === "p2p" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    const on = body?.enabled === undefined ? !(dev.p2p !== 0) : !!body.enabled;
    db.prepare("UPDATE devices SET p2p = ? WHERE id = ?").run(on ? 1 : 0, seg[1]);
    addEvent("device", `${dev.name} ${on ? "开启" : "关闭"} P2P 直连（60 秒内生效）`, seg[1]);
    return { ok: true, p2p: on };
  }

  if (url.pathname === "/api/settings/p2p" && method === "POST") {
    const on = body?.enabled !== false;
    setting("p2p", on ? "1" : "0");
    addEvent("settings", on ? "开启 P2P 直连" : "关闭 P2P：所有节点间流量经控制台转发");
    return { ok: true, p2p: on };
  }


  // 设备编辑：名字 / 标签 / 网段 / P2P 都在部署端改
  if (seg[0] === "devices" && seg[2] === "edit" && method === "POST") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");

    if (body?.name) {
      const name = String(body.name).trim().slice(0, 60);
      if (name) db.prepare("UPDATE devices SET name = ? WHERE id = ?").run(name, dev.id);
    }
    if (body?.tags !== undefined) {
      const tags = (Array.isArray(body.tags) ? body.tags : String(body.tags || "").split(/[,，\s]+/))
        .map(x => String(x).trim()).filter(Boolean).slice(0, 8);
      db.prepare("UPDATE devices SET tags = ? WHERE id = ?").run(tags.join(","), dev.id);
    }
    if (body?.endpoint !== undefined) {
      // 出口地址：动态 IP 的机器填 DDNS 域名，别填 IP（重播就失效）。
      // 面板之前没有这个入口，只能靠节点自报，导致「代理出口 IP / 旧 IP」没法人工纠正（0.49.66）
      const val = String(body.endpoint || "").trim();
      if (val) {
        const m = /^([a-zA-Z0-9.-]+)(?::(\d{1,5}))?$/.exec(val);
        if (!m) throw new Error("出口地址格式不对，例：nas.example.com:51820 或 1.2.3.4:51820");
        const port = Number(m[2] || dev.wg_port || 51820);
        if (port < 1 || port > 65535) throw new Error("端口不合法");
        const ep = `${m[1]}:${port}`;
        db.prepare("UPDATE devices SET endpoint = ? WHERE id = ?").run(ep, dev.id);
        const peer = db.prepare("SELECT public_key FROM wg_peers WHERE device_id = ?").get(dev.id);
        if (peer?.public_key && isManaged()) await wg.setEndpoint(peer.public_key, ep).catch(() => {});
        addEvent("device", `${dev.name} 的出口地址改为 ${ep}`, dev.id);
      } else {
        db.prepare("UPDATE devices SET endpoint = NULL WHERE id = ?").run(dev.id);
      }
    }
    if (body?.routes !== undefined) {
      const routes = splitRoutes(body.routes).filter(c => /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c));
      // 多个网关：网段不能和别的设备重叠
      for (const c of routes) {
        const clash = db.prepare("SELECT name, routes FROM devices WHERE id != ? AND revoked_at IS NULL").all()
          .find(o => splitRoutes(o.routes).includes(c));
        if (clash) throw new Error(`网段 ${c} 已被「${clash.name}」发布，多个网关的网段不能重叠`);
      }
      db.prepare("UPDATE devices SET routes = ? WHERE id = ?").run(routes.join(","), dev.id);
      const peer = db.prepare("SELECT * FROM wg_peers WHERE device_id = ?").get(dev.id);
      if (isManaged() && peer?.public_key) {
        try { await wg.setAllowedIps(peer.public_key, allowedFor({ ...dev, routes: routes.join(",") })); } catch { /* ignore */ }
      }
    }
    if (body?.p2p !== undefined) {
      db.prepare("UPDATE devices SET p2p = ? WHERE id = ?").run(body.p2p ? 1 : 0, dev.id);
    }
    if (body?.viaTs !== undefined) {
      db.prepare("UPDATE devices SET via_ts = ? WHERE id = ?").run(body.viaTs ? 1 : 0, dev.id);
    }
    addEvent("device", `更新设备配置 ${dev.name}`, dev.id);
    return { ok: true };
  }

  if (seg[0] === "devices" && seg[2] === "uninstall" && method === "GET") {
    const dev = db.prepare("SELECT * FROM devices WHERE id = ?").get(seg[1]);
    if (!dev) throw new Error("设备不存在");
    const iface = "awa0";
    const sh = [
      `wg-quick down ${iface} 2>/dev/null || ip link del ${iface} 2>/dev/null || true`,
      `rm -f /etc/wireguard/${iface}.conf /etc/wireguard/awa.token /etc/wireguard/awa.iface`,
      `systemctl disable --now awa-peers.timer 2>/dev/null || true`,
      `systemctl disable --now awa-peers.service 2>/dev/null || true`,
      `rm -f /etc/systemd/system/awa-peers.timer /etc/systemd/system/awa-peers.service`,
      `systemctl daemon-reload 2>/dev/null || true`,
      `crontab -l 2>/dev/null | grep -v awa-peers | crontab - 2>/dev/null || true`,
      `rm -f /usr/local/bin/awa-peers`,
      `echo "awamesh: 已卸载 ${iface} 与相关定时任务"`,
    ].join("\n");
    const ps = [
      '%WGP% = Join-Path $env:ProgramFiles "WireGuard\\wireguard.exe"',
      '& %WGP% /uninstalltunnelservice ' + iface,
      'Remove-Item (Join-Path $env:ProgramFiles "WireGuard\\Data\\Configurations\\' + iface + '.conf") -Force -ErrorAction SilentlyContinue',
      'Write-Host "awamesh: 已卸载 ' + iface + '"',
    ].join("\n").replace(/%WGP%/g, "$wg");
    return { shell: sh, ps, iface, name: dev.name };
  }

  if (seg[0] === "devices" && seg[2] === "rename" && method === "POST") {
    await be.rename(seg[1], body?.name);
    return { ok: true };
  }

  if (seg[0] === "devices" && seg[2] === "revoke" && method === "POST") {
    await be.revoke(seg[1]);
    return { ok: true };
  }

  if (url.pathname === "/api/relays" && method === "GET") {
    return { relays: listRelays(), relayPort: cfg.relayPort };
  }

  if (seg[0] === "relays" && seg[2] === "toggle" && method === "POST") {
    const row = db.prepare("SELECT * FROM relays WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("中继不存在");
    const enabled = body?.enabled ? 1 : 0;
    db.prepare("UPDATE relays SET enabled = ? WHERE id = ?").run(enabled, seg[1]);
    addEvent("relay", `${row.name} ${enabled ? "已启用" : "已从地图摘除"}`);
    if (enabled && typeof globalThis.__awaProbeRelays === "function") {
      globalThis.__awaProbeRelays().catch(() => {});
    }
    return { ok: true };
  }

  if (seg[0] === "relays" && seg[2] === "visibility" && method === "POST") {
    const row = db.prepare("SELECT * FROM relays WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("中继不存在");
    const vis = body?.visibility === "private" ? "private" : "public";
    db.prepare("UPDATE relays SET visibility = ? WHERE id = ?").run(vis, seg[1]);
    addEvent("relay", `${row.name} 可见性改为${vis === "private" ? "仅内网" : "公网"}`);
    return { ok: true };
  }

  if (url.pathname === "/api/tunnels" && method === "GET") {
    return { tunnels: listTunnels(), cfEnabled: cfEnabled(), tunnelName: setting("cf_tunnel_name") || setting("cf_tunnel_id") || "" };
  }



  if (url.pathname === "/api/cf/profile" && method === "GET") {
    return {
      enabled: cfEnabled(),
      tokenSet: !!cfToken(),
      tokenHint: cfToken() ? cfToken().slice(0, 4) + "…" + cfToken().slice(-4) : "",
      account: cfAccount(),
    };
  }

  if (url.pathname === "/api/cf/profile" && method === "POST") {
    if (body?.token !== undefined) {
      const t = String(body.token).trim();
      if (t && !/^[A-Za-z0-9_-]{20,}$/.test(t)) throw new Error("Token 看起来不对（应是一串不含空格的字符）");
      setCfToken(t);
      addEvent("settings", t ? "Cloudflare Token 已更新" : "Cloudflare Token 已清除");
    }
    if (body?.account !== undefined) setCfAccount(String(body.account).trim());
    return { ok: true, enabled: cfEnabled(), account: cfAccount(), tunnelName: setting("cf_tunnel_name") || "awamesh" };
  }


  if (url.pathname === "/api/cf/tunnel-name" && method === "POST") {
    const name = String(body?.name || "").trim().slice(0, 60);
    setting("cf_tunnel_name", name || "awamesh");
    addEvent("settings", `Cloudflare 隧道名改为 ${name || "awamesh"}`);
    return { ok: true, name: name || "awamesh" };
  }


  if (url.pathname === "/api/cf/tunnels" && method === "GET") {
    if (!cfEnabled() || !cfAccount()) return { tunnels: [], current: setting("cf_tunnel_id") || "" };
    const tunnels = await listTunnelsRaw(cfAccount()).catch(() => []);
    return { tunnels, current: setting("cf_tunnel_id") || "" };
  }

  if (url.pathname === "/api/cf/tunnel" && method === "POST") {
    if (!cfEnabled() || !cfAccount()) throw new Error("先配好 Cloudflare Token 和 Account ID");
    const id = String(body?.id || "").trim();
    if (!id) throw new Error("没有选隧道");
    const all = await listTunnelsRaw(cfAccount());
    const hit = all.find(t => t.id === id);
    if (!hit) throw new Error("这条隧道不在你的账户里");
    setting("cf_tunnel_id", id);
    setting("cf_tunnel_name", hit.name);

    // 换隧道后把连接器切过去（token 不同，必须重启）
    let connector = {};
    try {
      const token = await tunnelToken(cfAccount(), id);
      if (token) {
        const { stopConnector, startConnector } = await import("./connector.js");
        stopConnector();
        await startConnector(token);
        saveSecretSetting("cf_tunnel_token", token);
        connector = { started: true };
      }
    } catch (e) {
      connector = { error: e.message };
    }
    addEvent("settings", `Cloudflare 隧道切换为 ${hit.name}`);
    return { ok: true, id, name: hit.name, connector };
  }

  if (url.pathname === "/api/cf/zones" && method === "GET") {
    if (!cfEnabled()) return { zones: [], hint: "还没配 Token" };
    const zones = await listZones().catch(() => []);
    return { zones, hint: zones.length ? "" : "Token 需要 Zone → Zone → Read 才能列域名" };
  }

  if (url.pathname === "/api/cf/test" && method === "POST") {
    if (!cfEnabled()) throw new Error("还没填 Token（设置 → Cloudflare）");

    // GET /accounts 需要「Account → Account Settings → Read」；
    // 只给 Cloudflare Tunnel 权限的 Token 会返回空数组，这不是 Token 错，是权限不够列账户。
    const accounts = await listAccounts().catch(() => []);

    let account = cfAccount();
    if (accounts.length && !account) {
      account = accounts[0].id;
      setCfAccount(account);
    }
    if (!account) {
      throw Object.assign(
        new Error("这个 Token 没有「Account → Account Settings → Read」，列不出账户。请在下面「Account ID」填上那串 32 位字符串再测"),
        { status: 400 }
      );
    }

    let ping;
    try {
      ping = await pingAccount(account);
    } catch (e) {
      throw Object.assign(
        new Error(`读该账户的隧道失败：${e.message}（Token 需要 Account → Cloudflare Tunnel → Read）`),
        { status: 502 }
      );
    }

    addEvent("settings", `Cloudflare 连接正常（账户 ${account.slice(0, 8)}…，${ping.tunnels} 条隧道可读）`);
    return {
      ok: true,
      account,
      tunnelCount: ping.tunnels,
      accounts: accounts.map(a => ({ id: a.id, name: a.name })),
      canListAccounts: accounts.length > 0,
    };
  }


  // 真正把域名发布到 Cloudflare：隧道 + ingress + DNS 一次做完
  if (url.pathname === "/api/tunnels/publish" && method === "POST") {
    if (!cfEnabled()) throw Object.assign(new Error("还没配 Cloudflare Token（设置 → Cloudflare）"), { status: 400 });
    const hostname = String(body?.hostname || "").trim().toLowerCase().slice(0, 120);
    const backend = String(body?.backend || "").trim().slice(0, 120);
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(hostname)) throw new Error("域名格式不对，例：nas.example.com");
    // 支持多目标：逗号或换行分隔，例如 http://10.88.0.3:8000, http://10.88.0.4:8000
    const targets = [...new Set(String(backend)
      .split(/[,\n]/).map(x => x.trim()).filter(Boolean)
      .map(x => (/^https?:\/\//.test(x) ? x : "http://" + x))
      // 指向「设备自己的内网 IP」时换成 mesh IP，避免为一个 VCN 网段配网关
      .map(u => {
        const m2 = /^https?:\/\/([^/:]+)(:\d+)?/.exec(u);
        if (!m2) return u;
        const n = normalizeTarget(m2[1]);
        return n.note ? u.replace(m2[1], n.host) : u;
      }))];
    if (!targets.length) throw new Error("后端要写成 http://10.88.0.5:8080");
    for (const t of targets) {
      if (!/^https?:\/\/[^\s]+$/.test(t)) throw new Error(`后端地址格式不对：${t}`);
    }

    const account = cfAccount();
    if (!account) throw new Error("先填 Account ID（设置 → Cloudflare）");

    // 全站共用一个隧道：默认叫 awamesh，可在设置里改成你已有的隧道名（不会新建第二个）
    const tunnelName = String(body?.tunnelName || setting("cf_tunnel_name") || "awamesh").trim();
    const tun = await pickTunnel(account, tunnelName, setting("cf_tunnel_id") || "");
    const rules = await publishIngress(account, tun.id, hostname, targets);

    let dns = "skipped";
    let dnsError = "";
    try {
      const zone = await zoneFor(hostname);
      if (!zone) throw new Error(`找不到 ${hostname} 属于哪个 zone（Token 需要 Zone → DNS → Write）`);
      await pointDns(zone, hostname, tun.id);
      dns = "ok";
    } catch (e) {
      dns = "failed";
      dnsError = e.message;
    }

    const token = await tunnelToken(account, tun.id);
    db.prepare(`INSERT INTO tunnels(id,name,hostname,backend,health,latency_ms,last_check,migratable)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET backend=excluded.backend, name=excluded.name, last_check=excluded.last_check`)
      .run("cf_" + tun.id + "_" + hostname, tun.name, hostname, targets.map(t => t.replace(/^https?:\/\//, "")).join(", "), "unknown", null, now(), 0);
    db.prepare("UPDATE tunnels SET mode = ? WHERE id = ?").run(String(body?.mode || "lb") === "standby" ? "standby" : "lb", "cf_" + tun.id + "_" + hostname);
    db.prepare("UPDATE tunnels SET source = 'awamesh' WHERE id = ?").run("cf_" + tun.id + "_" + hostname);

    // 用内置连接器：发布即启动，不用再装第二个 cloudflared
    let connector = connectorStatus();
    const alreadyConnected = (tun.connections || []).length > 0;
    if (token && !alreadyConnected && !connector.running) {
      try {
        await startConnector(token);
        saveSecretSetting("cf_tunnel_token", token);
        connector = connectorStatus();
      } catch (e) {
        addEvent("tunnel", `连接器启动失败：${e.message}`);
      }
    }

    addEvent("tunnel", `发布 ${hostname} → ${backend}（隧道 ${tun.name}）`);
    await syncAutoGateways().catch(() => null);
    // 关键：连接器必须和控制台共享同一个网络命名空间，才看得到 10.88.0.0/24
    const command = token
      ? `docker run -d --name cf-${tun.name} --restart unless-stopped --network container:awamesh cloudflare/cloudflared:latest tunnel --no-autoupdate run --token ${token}`
      : "";
    const compose = token
      ? [
          "  cloudflared:",
          "    image: cloudflare/cloudflared:latest",
          `    container_name: cf-${tun.name}`,
          '    network_mode: "service:awamesh"',
          "    restart: unless-stopped",
          `    command: tunnel --no-autoupdate run --token ${token}`,
        ].join("\n")
      : "";
    return { ok: true, tunnelId: tun.id, tunnelName: tun.name, pickedReason: tun.pickedReason || "", hostname, backend: targets.join(", "), targets, ingress: rules, dns, dnsError, command, compose, tokenAvailable: !!token, connector };
  }

  if (url.pathname === "/api/tunnels/sync" && method === "POST") {
    if (!cfEnabled()) throw Object.assign(new Error("未配置 AWA_CF_TOKEN，无法从 Cloudflare 同步"), { status: 400 });
    const accounts = await listAccounts();
    const accountId = body?.account || url.searchParams.get("account") || cfAccount() || accounts[0]?.id;
    if (!accountId) throw new Error("没有可用的 Cloudflare 账户（Token 需要 Account:Read）");
    const items = await cfListTunnels(accountId);
    const n = toRows(items, db);
    addEvent("tunnel", `从 Cloudflare 同步 ${n} 条 ingress 记录`);
    return { ok: true, accountId, count: n };
  }

  if (url.pathname === "/api/relays/map" && method === "GET") {
    const list = listRelays().filter(r => r.enabled && r.kind !== "builtin");
    const lines = ["regions:"];
    list.forEach((r, i) => {
      const id = 900 + i;
      lines.push(`  ${id}:`);
      lines.push(`    regionid: ${id}`);
      lines.push(`    regioncode: ${r.region_code || "r" + id}`);
      lines.push(`    regionname: ${r.region}`);
      lines.push(`    nodes:`);
      lines.push(`      - name: ${id}a`);
      lines.push(`        regionid: ${id}`);
      lines.push(`        hostname: ${r.addr}`);
      lines.push(`        derpport: ${r.port}`);
      lines.push(`        stunonly: false`);
    });
    return { yaml: lines.join("\n") + "\n", count: list.length };
  }

  if (seg[0] === "relays" && seg[2] === "command" && method === "GET") {
    const r = db.prepare("SELECT * FROM relays WHERE id = ?").get(seg[1]);
    if (!r) throw new Error("中继不存在");
    if (r.kind === "builtin") throw new Error("内置中转不需要部署命令");

    const token = "rl_" + crypto.randomBytes(20).toString("hex");
    db.prepare("UPDATE relays SET token_hash = ? WHERE id = ?")
      .run(crypto.createHash("SHA256").update(token).digest("hex"), r.id);
    addEvent("relay", `为 ${r.name} 生成接入命令（重生成后旧命令失效）`);
    return { script: relayScript(r, cfg, token, publicBase(req)), relay: r };
  }

  if (url.pathname === "/api/relay/state" && method === "GET") {
    return { ok: true };
  }


  if (url.pathname === "/api/relays" && method === "POST") {
    const name = String(body?.name || "").trim().slice(0, 40);
    const region = String(body?.region || "").trim().slice(0, 20) || "自定义";
    const addr = String(body?.addr || "").trim();
    const port = Number(body?.port || cfg.relayPort);
    if (!name) throw new Error("中继名称不能为空");
    if (!addr || /\s/.test(addr)) throw new Error("地址不能为空且不能含空格");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口范围 1-65535");
    const id = "r_" + Math.random().toString(16).slice(2, 10);
    db.prepare(`INSERT INTO relays(id,name,region,region_code,addr,port,visibility,quota_gb,used_gb,state,enabled,last_health,demo)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)`)
      .run(id, name, region, region.toLowerCase().replace(/[^a-z0-9]/g, "") || "relay", addr, port,
        body?.visibility === "private" ? "private" : "public", Number(body?.quotaGb || 0), 0, "pending", 1, null);
    addEvent("relay", `新增中继 ${name}（${addr}:${port}）`);
    if (typeof globalThis.__awaProbeRelays === "function") {
      globalThis.__awaProbeRelays().catch(() => {});
    }
    return { ok: true, id };
  }



    // 一键接入：把「接入命令（DERP）」和「借它当 WG 入口」合成一个动作
    if (seg[0] === "relays" && seg[2] === "onboard" && method === "POST") {
      const row = db.prepare("SELECT * FROM relays WHERE id = ?").get(seg[1]);
      if (!row) throw new Error("中继不存在");
      const host = String(row.addr || "").split(":")[0];
      if (!host) throw new Error("这台中继没有公网地址");

      const borrowPort = Number(body?.port) || row.borrow_port || 51821;
      const token = row.frp_token || crypto.randomBytes(12).toString("hex");
      db.prepare("UPDATE relays SET borrow_port = ?, frp_token = ?, borrow_ready = 0 WHERE id = ?").run(borrowPort, token, row.id);

      // ① DERP 接入命令（和 /command 一样：签发新 token，旧命令失效）
      const rlToken = "rl_" + crypto.randomBytes(20).toString("hex");
      db.prepare("UPDATE relays SET token_hash = ? WHERE id = ?")
        .run(crypto.createHash("SHA256").update(rlToken).digest("hex"), row.id);
      const command = relayScript(row, cfg, rlToken, publicBase(req) || "");

      // ② WG 入口：有执行通道就直接下发 frps，否则给手动命令
      let task = null;
      if (row.device_id) {
        const script = [
          "#!/bin/sh",
          `PORT=${borrowPort}`,
          `SRV="${publicBase(req)}"`,
          'TOKEN="$(cat /etc/wireguard/awa.token 2>/dev/null)"',
          "mkdir -p /etc/frp",
          `printf 'bindPort = 7000\\nauth.token = "${token}"\\n' > /etc/frp/frps.toml`,
          "BIN=\"$(command -v frps || true)\"",
          "if [ -z \"$BIN\" ]; then curl -fsSL --max-time 60 -H \"Authorization: Bearer $TOKEN\" \"$SRV/api/bin/frps\" -o /usr/local/bin/frps 2>/dev/null && chmod +x /usr/local/bin/frps && BIN=/usr/local/bin/frps; fi",
          "if [ -n \"$BIN\" ]; then pkill -f 'frps -c /etc/frp' 2>/dev/null || true; nohup \"$BIN\" -c /etc/frp/frps.toml >/var/log/awa-frps.log 2>&1 & sleep 2; pgrep -f 'frps -c /etc/frp' >/dev/null && echo 'frps 已启动' || echo 'frps 启动失败，看 /var/log/awa-frps.log'; exit 0; fi",
          "echo '没有 frps 也没有 docker，跳过'",
        ].join("\n");
        task = enqueueTask(row.device_id, `接入并启用 WG 入口（UDP ${borrowPort}）`, script);
        db.prepare("UPDATE relays SET frps_task_id = ? WHERE id = ?").run(task.id, row.id);
      }

      // ③ 控制台侧 frpc —— 这里绝对不能 await。
      //    frpc 二进制不在时会去 GitHub 下 10MB，国内机器经常挂到超时，
      //    整个 /onboard 请求跟着卡住，前端连弹窗都出不来（=「一键接入没效果」）。
      //    改成同步返回状态、启动丢后台，前端刷新一次就能看到真实结果。
      const cur = frpcStatus();
      let client = { running: cur.running, pending: !cur.running };
      if (!cur.running) {
        startFrpc({ serverAddr: host, serverPort: 7000, token, wgPort: borrowPort, panelPort: Number(body?.panelPort) || 18443 })
          .then((c) => addEvent("relay", `frpc 已连向 ${c.serverAddr}:${c.serverPort}`, row.device_id || ""))
          .catch((e) => addEvent("relay", `frpc 启动失败：${e.message}`, row.device_id || ""));
      }

      addEvent("relay", `一键接入 ${row.name}：DERP + WG 入口 ${host}:${borrowPort}`, row.device_id || "");
      return { relay: row.name, command, task, client, endpoint: `${host}:${borrowPort}` };
    }

    // 借端口：控制台没有公网 IP 时，把 WG 的 UDP 51820 借到有公网的中继机上
    if (seg[0] === "relays" && seg[2] === "wg-borrow" && method === "POST") {
      const row = db.prepare("SELECT * FROM relays WHERE id = ?").get(seg[1]);
      if (!row) throw new Error("中继不存在");
      const host = String(row.addr || "").trim();
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && !host.includes(".")) {
        throw new Error("这台中继没有公网地址，先在中继节点里填 addr");
      }
      const remotePort = Number(body?.port) || 51821;
      db.prepare("UPDATE relays SET borrow_port = ? WHERE id = ?").run(remotePort, row.id);
      const fpToken = body?.frpToken ? String(body.frpToken) : crypto.randomBytes(12).toString("hex");
      const frps = [
        "# 在中继机（有公网 IP）上执行：开 frps 并放行 UDP",
        "mkdir -p /etc/frp && cat >/etc/frp/frps.toml <<'EOF'",
        `bindPort = 7000`,
        `auth.token = "${fpToken}"`,
        "EOF",
        "docker rm -f awa-frps >/dev/null 2>&1 || true",
        `docker run -d --name awa-frps --restart unless-stopped -p 7000:7000 -p ${remotePort}:${remotePort}/udp \\`,
        "  -v /etc/frp/frps.toml:/etc/frp/frps.toml snowdreamtech/frps:latest -c /etc/frp/frps.toml",
      ].join("\n");

      const frpc = [
        "# 在控制台这台机器上执行（它没有公网 IP 时用）",
        "mkdir -p /etc/frp && cat >/etc/frp/frpc.toml <<'EOF'",
        `serverAddr = "${host}"`,
        "serverPort = 7000",
        `auth.token = "${fpToken}"`,
        "",
        "[[proxies]]",
        'name = "wg"',
        'type = "udp"',
        'localIP = "127.0.0.1"',
        "localPort = 51820",
        `remotePort = ${remotePort}`,
        "EOF",
        "docker rm -f awa-frpc >/dev/null 2>&1 || true",
        "docker run -d --name awa-frpc --restart unless-stopped --network host \\",
        "  -v /etc/frp/frpc.toml:/etc/frp/frpc.toml snowdreamtech/frpc:latest -c /etc/frp/frpc.toml",
      ].join("\n");

      let task = null;
      if (body?.autoInstall && row.device_id) {
        const script = [
          "#!/bin/sh",
          `PORT=${remotePort}`,
          "command -v docker >/dev/null 2>&1 || { echo '没有 docker，装不了 frps'; exit 1; }",
          "docker rm -f awa-frps >/dev/null 2>&1 || true",
          "mkdir -p /etc/frp",
          'printf \'bindPort = 7000\\nauth.token = \"${fpToken}\"\\n\' > /etc/frp/frps.toml',
          `docker run -d --name awa-frps --restart unless-stopped -p 7000:7000 -p \${PORT}:\${PORT}/udp \\`,
          "  -v /etc/frp/frps.toml:/etc/frp/frps.toml snowdreamtech/frps:latest -c /etc/frp/frps.toml",
          "sleep 2; docker ps --filter name=awa-frps --format '{{.Status}}'",
        ].join("\n");
        task = enqueueTask(row.device_id, `安装 frps（UDP ${remotePort}）`, script);
      }

      let client = null;
      const token = body?.frpToken ? String(body.frpToken) : crypto.randomBytes(12).toString("hex");
      db.prepare("UPDATE relays SET frp_token = ? WHERE id = ?").run(token, row.id);
      if (body?.autoClient !== false) {
        try {
          client = await startFrpc({
            serverAddr: host.split(":")[0],
            serverPort: 7000,
            token,
            wgPort: remotePort,
            panelPort: Number(body?.panelPort) || 18443,
          });
        } catch (e) {
          client = { running: false, error: e.message };
        }
      }

      return {
        relay: row.name,
        client,
        task,
        endpoint: `${host}:${remotePort}`,
        frps, frpc,
        next: `然后在「设置 → WireGuard 服务端」把 Endpoint 改成 ${host}:${remotePort}，各节点同步一次即可`,
      };
    }

  if (url.pathname === "/api/relays/probe" && method === "POST") {
    if (typeof globalThis.__awaProbeRelays !== "function") throw new Error("探测未就绪");
    await globalThis.__awaProbeRelays();
    return { ok: true, relays: listRelays().map(r => ({ id: r.id, state: r.state, last_health: r.last_health })) };
  }

  if (seg[0] === "relays" && seg[2] === "delete" && method === "POST") {
    const row = db.prepare("SELECT * FROM relays WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("中继不存在");
    if (row.id === "r_builtin") throw new Error("内置中转是控制台自身，不能删除（可在设置里关闭内置中转）");
    db.prepare("DELETE FROM relays WHERE id = ?").run(seg[1]);
    addEvent("relay", `删除中继 ${row.name}`);
    return { ok: true };
  }

  if (url.pathname === "/api/tunnels" && method === "POST") {
    const hostname = String(body?.hostname || "").trim().toLowerCase().slice(0, 120);
    const backend = String(body?.backend || "").trim().slice(0, 120);
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(hostname)) throw new Error("域名格式不对，例：nas.example.com");
    if (!backend || !/^[^\s]+:\d{1,5}$/.test(backend)) throw new Error("后端写成 IP或主机:端口，例：10.88.0.5:8080");
    const id = "t_" + Math.random().toString(16).slice(2, 10);
    db.prepare(`INSERT INTO tunnels(id,name,hostname,backend,health,latency_ms,last_check,migratable,demo)
                VALUES(?,?,?,?,?,?,?,?,0)`)
      .run(id, hostname.split(".")[0], hostname, backend, "unknown", null, now(),
        /^(localhost|127\.)/.test(backend) ? 1 : 0);
    addEvent("tunnel", `新增隧道 ${hostname} → ${backend}`);
    return { ok: true, id };
  }

  if (seg[0] === "tunnels" && seg[2] === "delete" && method === "POST") {
    const row = db.prepare("SELECT * FROM tunnels WHERE id = ?").get(seg[1]);
    if (!row) throw new Error("隧道不存在");
    if (row.source !== "awamesh") {
      throw Object.assign(new Error("这条是你在 Cloudflare 后台手动建的，面板只读。请到 CF 后台删除"), { status: 400 });
    }

    // 面板建的：同时把这条 ingress 从隧道里摘掉，别留悬空规则
    let removed = false;
    let dnsRemoved = false;
    const m = /^cf_([0-9a-f-]{36})_(.+)$/.exec(row.id);
    const account = cfAccount();
    if (m && account && cfEnabled()) {
      try {
        const cur = await cf(`/accounts/${account}/cfd_tunnel/${m[1]}/configurations`);
        const ingress = (cur?.config?.ingress || []).filter(r => r.hostname !== row.hostname);
        await cf(`/accounts/${account}/cfd_tunnel/${m[1]}/configurations`, {
          method: "PUT",
          body: JSON.stringify({ config: { ingress: ingress.length ? ingress : [{ service: "http_status:404" }] } }),
        });
        removed = true;
      } catch (e) {
        addEvent("tunnel", `删除 ${row.hostname} 时改 ingress 失败：${e.message}`);
      }

      // 顺带把 DNS 记录也删掉，否则域名还指着一个没有 ingress 的隧道
      try {
        const zone = await zoneFor(row.hostname);
        if (zone) {
          const recs = await cf(`/zones/${zone.id}/dns_records?name=${row.hostname}`).catch(() => []);
          for (const r of recs || []) {
            await cf(`/zones/${zone.id}/dns_records/${r.id}`, { method: "DELETE" }).catch(() => {});
          }
          dnsRemoved = true;
        }
      } catch (e) {
        addEvent("tunnel", `删除 ${row.hostname} 时删 DNS 失败：${e.message}`);
      }
    }

    db.prepare("DELETE FROM tunnels WHERE id = ?").run(seg[1]);
    if (m && account && cfEnabled()) {
      try { await gcTunnelIngress(account, m[1], req); } catch { /* ignore */ }
    }
    addEvent("tunnel", `删除隧道 ${row.hostname}${removed ? "（已同步移除 ingress）" : ""}`);
    await syncAutoGateways().catch(() => null);
    return { ok: true, ingressRemoved: removed, dnsRemoved };
  }

  if (url.pathname === "/api/events" && method === "GET") {
    return { events: listEvents(Number(url.searchParams.get("limit") || 50)) };
  }

  if (url.pathname === "/api/keys" && method === "POST") {
    const tag = String(body?.tag || "test").slice(0, 24);
    const ttl = Math.min(Math.max(Number(body?.ttl || 1), 1), 24);
    const created = await be.createKey(tag, ttl);
    return created;
  }

  if (url.pathname === "/api/settings" && method === "GET") {
    return {
      version: cfg.version,
      mode: cfg.mode,
      backend: be.name,
      meshCidr: cfg.meshCidr,
      meshDomain: cfg.meshDomain,
      mtu: cfg.mtu,
      eventKeepDays: cfg.eventKeepDays,
      controlUrl: cfg.controlUrl,
      relayPort: cfg.relayPort,
      dataDir: cfg.dataDir,
      publicUrl: setting("public_url") || cfg.controlUrl || "",
      allowCidr: cfg.allowCidr || "",
      trustProxy: cfg.trustProxy,
      sessionDays: cfg.sessionDays,
      wgManaged: isManaged(),
      wgIface: wg.iface,
      wgPeers: db.prepare("SELECT COUNT(*) c FROM wg_peers").get().c,
    };
  }

  if (url.pathname === "/api/settings" && method === "POST") {
    if (body?.mtu) setting("mtu", String(Math.min(Math.max(Number(body.mtu), 1200), 1500)));
    if (body?.meshDomain) setting("mesh_domain", String(body.meshDomain).slice(0, 32));
    addEvent("settings", "设置已更新");
    return { ok: true };
  }

  const err = new Error("接口不存在: " + url.pathname);
  err.status = 404;
  throw err;
}
