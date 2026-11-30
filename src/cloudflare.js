import { cfg } from "./config.js";
import { secretSetting, saveSecretSetting } from "./secrets.js";
import { setting } from "./db.js";

const API = "https://api.cloudflare.com/client/v4";

/** Token 可以写在环境变量，也可以在面板里填（加密存库） */
export function cfToken() {
  return secretSetting("cf_token", cfg.cfToken);
}

export function setCfToken(token) {
  saveSecretSetting("cf_token", token || "");
}

export function cfAccount() {
  return setting("cf_account") || "";
}

export function setCfAccount(id) {
  setting("cf_account", id || "");
}

export function cfEnabled() {
  return !!cfToken();
}

async function cf(path, init = {}) {
  const token = cfToken();
  if (!token) throw Object.assign(new Error("还没填 Cloudflare API Token（设置 → Cloudflare）"), { status: 400 });
  const res = await fetch(API + path, {
    ...init,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const msg = body?.errors?.[0]?.message || `Cloudflare 返回 ${res.status}`;
    throw Object.assign(new Error(msg), { status: 502 });
  }
  return body.result;
}

/** 取账户列表（Token 需要 Account:Read） */
export async function listAccounts() {
  return cf("/accounts?per_page=50");
}

/** 直接调 Cloudflare API（内部用，导出给 api.js 复用） */
export async function cfApi(path, init) {
  return cf(path, init);
}

/**
 * 选一条隧道来用：优先「已经有连接器的」→ 再按名字找 → 最后才新建。
 * 这样你把 token 粘给某条已有隧道后，发布就直接复用那条，不会出现
 * 「awamesh 隧道非活动 / mesh 隧道健康」这种两边对不上的情况。
 */
export async function listTunnelsRaw(accountId) {
  const list = (await cf(`/accounts/${accountId}/cfd_tunnel?is_deleted=false&per_page=50`)) || [];
  return list.map(t => ({
    id: t.id,
    name: t.name,
    status: t.status || "",
    connections: (t.connections || []).length,
  }));
}

export async function pickTunnel(accountId, preferName = "awamesh", preferId = "") {
  const list = (await cf(`/accounts/${accountId}/cfd_tunnel?is_deleted=false&per_page=50`)) || [];
  if (preferId) {
    const hit = list.find(t => t.id === preferId);
    if (hit) return { ...hit, pickedReason: "指定" };
  }
  const active = list.filter(t => (t.connections || []).length > 0);
  if (active.length) return { ...active[0], pickedReason: "已连接" };
  const byName = list.find(t => t.name === preferName);
  if (byName) return { ...byName, pickedReason: "同名" };
  const created = await cf(`/accounts/${accountId}/cfd_tunnel`, {
    method: "POST",
    body: JSON.stringify({ name: preferName, config_src: "cloudflare" }),
  });
  return { ...created, pickedReason: "新建" };
}

/** 找一个同名隧道，没有就建一个（需要 Account → Cloudflare Tunnel → Write） */
export async function ensureTunnel(accountId, name = "awamesh") {
  const list = (await cf(`/accounts/${accountId}/cfd_tunnel?is_deleted=false&per_page=50`)) || [];
  const hit = list.find(t => t.name === name);
  if (hit) return hit;
  return cf(`/accounts/${accountId}/cfd_tunnel`, {
    method: "POST",
    body: JSON.stringify({ name, config_src: "cloudflare" }),
  });
}

/** 把某个域名指向 mesh 地址，写进隧道 ingress（保留其它规则，末尾补 404） */
export async function publishIngress(accountId, tunnelId, hostname, backend) {
  // backend 可以是数组：同一 hostname 写多条 → Cloudflare 侧轮询到多个 origin（负载均衡）
  const targets = Array.isArray(backend) ? backend : [backend];
  let ingress = [];
  try {
    const cur = await cf(`/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`);
    ingress = (cur?.config?.ingress || []).filter(r => r.hostname && r.hostname !== hostname);
  } catch { ingress = []; }
  const rules = [...ingress, ...targets.map(t => ({ hostname, service: t })), { service: "http_status:404" }];
  await cf(`/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`, {
    method: "PUT",
    body: JSON.stringify({ config: { ingress: rules } }),
  });
  return rules;
}

/** 从隧道里摘掉某个 hostname 的规则（删除聚合入口时联动） */
export async function removeIngress(accountId, tunnelId, hostname) {
  let ingress = [];
  try {
    const cur = await cf(`/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`);
    ingress = (cur?.config?.ingress || []);
  } catch { return { ok: false, reason: "读取隧道配置失败" }; }

  const before = ingress.length;
  const kept = ingress.filter(r => r.hostname !== hostname);
  // 必须保留结尾的兜底规则，否则 CF 会拒
  if (!kept.some(r => !r.hostname)) kept.push({ service: "http_status:404" });
  if (kept.length === before) return { ok: true, removed: 0 };

  await cf(`/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`, {
    method: "PUT",
    body: JSON.stringify({ config: { ingress: kept } }),
  });
  return { ok: true, removed: before - kept.length };
}

/** 列账户下的 zone（需要 Zone → Zone → Read） */

/** 给聚合入口自动加 DNS：把 hostname 的 A 记录指向部署端公网 IP */
export async function ensureDnsFor(hostname, ip, proxied = false) {
  if (!cfEnabled()) return { ok: false, reason: "没配 Cloudflare" };
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip || ""))) return { ok: false, reason: "没有可用的公网 IP" };

  const zones = await listZones();
  const zone = zones.find(z => hostname === z.name || hostname.endsWith("." + z.name));
  if (!zone) return { ok: false, reason: `域名 ${hostname} 不在任何已托管的 zone 里` };

  const rec = { type: "A", name: hostname, content: ip, ttl: 1, proxied: !!proxied };
  // cf() 直接返回 result 数组（不是 {result}），这里不要再用 .result
  const exist = (await cfApi(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}`)) || [];
  const hit = exist[0];
  if (hit) {
    if (hit.content === ip) return { ok: true, reused: true, zone: zone.name, target: ip };
    await cfApi(`/zones/${zone.id}/dns_records/${hit.id}`, { method: "PATCH", body: JSON.stringify(rec) });
    return { ok: true, updated: true, zone: zone.name, target: ip };
  }
  await cfApi(`/zones/${zone.id}/dns_records`, { method: "POST", body: JSON.stringify(rec) });
  return { ok: true, created: true, zone: zone.name, target: ip };
}

/** 删掉某域名在 Cloudflare 上的记录（A / CNAME 都删） */
export async function deleteDnsFor(hostname) {
  if (!cfEnabled()) return { ok: false, reason: "没配 Cloudflare" };
  const zones = await listZones();
  const zone = zones.find(z => hostname === z.name || hostname.endsWith("." + z.name));
  if (!zone) return { ok: false, reason: `域名 ${hostname} 不在已托管的 zone 里` };
  // 同样：cf() 返回的是 result 数组
  const list = (await cf(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}`)) || [];
  if (!list.length) return { ok: true, removed: 0 };
  let n = 0;
  for (const r of list) {
    await cf(`/zones/${zone.id}/dns_records/${r.id}`, { method: "DELETE" });
    n++;
  }
  return { ok: true, removed: n, zone: zone.name };
}

export async function listZones() {
  const zones = await cf("/zones?per_page=50").catch(() => []);
  return (zones || []).map(z => ({ id: z.id, name: z.name, status: z.status }));
}

/** 从最长的后缀开始找这个域名属于哪个 zone */
export async function zoneFor(hostname) {
  const parts = String(hostname).split(".");
  for (let i = 1; i < parts.length - 1; i++) {
    const cand = parts.slice(i).join(".");
    const zones = await cf(`/zones?name=${cand}`).catch(() => []);
    if (zones && zones[0]) return zones[0];
  }
  return null;
}

/**
 * 清掉某个域名的 Cloudflare 边缘缓存。
 *
 * 为什么必须有：静态资源（css/js/jpg）在边缘是「按 URL 缓存」的。
 * 如果某次请求源站返回了挑战/拦截 JSON（例如应用反爬、WAF 质询），
 * 这条错误响应会被当成 css 缓存下来，之后浏览器拿到的 CSS 就是一段 JSON，
 * 页面表现为「只有内容、没有任何样式」，而另一个域名一切正常。
 * 一旦 Host 变了（切直通 / 改上游域名），必须清一次，否则旧缓存继续生效。
 */
export async function purgeCacheFor(hostname) {
  if (!cfEnabled()) return { ok: false, reason: "没配 Cloudflare" };
  const zone = await zoneFor(hostname);
  if (!zone) return { ok: false, reason: `找不到 ${hostname} 的 zone` };
  await cf(`/zones/${zone.id}/purge_cache`, {
    method: "POST",
    body: JSON.stringify({ hosts: [hostname] }),
  });
  return { ok: true, zone: zone.name, hostname };
}

/** 把域名 CNAME 到 <tunnelId>.cfargotunnel.com 并开启代理（需要 Zone → DNS → Write） */
export async function pointDns(zone, hostname, tunnelId) {
  const target = `${tunnelId}.cfargotunnel.com`;
  const body = JSON.stringify({ type: "CNAME", name: hostname, content: target, proxied: true, ttl: 1 });
  const existing = (await cf(`/zones/${zone.id}/dns_records?name=${hostname}`).catch(() => [])) || [];
  // 关键：A 记录不能直接 PATCH 成 CNAME（CF 会拒），必须先删掉所有冲突记录再新建。
  // 之前只 PATCH，导致「原来有 A 的域名」永远切不到隧道，浏览器报 1002。
  for (const r of existing) {
    if (r.type !== "CNAME" || !String(r.content || "").includes("cfargotunnel.com")) {
      await cf(`/zones/${zone.id}/dns_records/${r.id}`, { method: "DELETE" }).catch(() => {});
    }
  }
  const keep = existing.find(r => r.type === "CNAME" && String(r.content || "").includes("cfargotunnel.com"));
  if (keep) return cf(`/zones/${zone.id}/dns_records/${keep.id}`, { method: "PATCH", body });
  return cf(`/zones/${zone.id}/dns_records`, { method: "POST", body });
}

/** 取连接器 token，给 cloudflared 用 */
export async function tunnelToken(accountId, tunnelId) {
  const r = await cf(`/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`).catch(() => null);
  return typeof r === "string" ? r : r?.token || "";
}

/** 只验证「这个 Token 能不能读这个账户的隧道」，轻量调用 */
export async function pingAccount(accountId) {
  const list = await cf(`/accounts/${accountId}/cfd_tunnel?per_page=1`);
  return { ok: true, tunnels: Array.isArray(list) ? list.length : 0 };
}

/** 取某个账户下的隧道，并展开 ingress 规则 */
export async function listTunnels(accountId) {
  const tunnels = await cf(`/accounts/${accountId}/cfd_tunnel?is_deleted=false&per_page=50`);
  const out = [];
  for (const t of tunnels) {
    let ingress = [];
    try {
      const conf = await cf(`/accounts/${accountId}/cfd_tunnel/${t.id}/configurations`);
      ingress = conf?.config?.ingress || [];
    } catch {
      /* 没有配置的隧道会报错，忽略 */
    }
    const connected = (t.connections || []).length;
    for (const rule of ingress) {
      if (!rule.hostname) continue;
      out.push({
        cfId: t.id,
        name: t.name,
        hostname: rule.hostname,
        backend: String(rule.service || "").replace(/^https?:\/\//, ""),
        connectors: connected,
        status: t.status || (connected ? "healthy" : "down"),
      });
    }
  }
  return out;
}

/**
 * 同步到本地表：只做展示（v0.1 不改 ingress）。
 * health 先按连接器数量粗判；真实后端探活需要走 mesh，放到 v0.2。
 */
export function toRows(items, db) {
  const upsert = db.prepare(`
    INSERT INTO tunnels(id, name, hostname, backend, health, latency_ms, last_check, migratable, source)
    VALUES(?,?,?,?,?,?,?,?,'cloudflare')
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, hostname=excluded.hostname, backend=excluded.backend,
      health=excluded.health, last_check=excluded.last_check
      , source=COALESCE(tunnels.source,'cloudflare')`);
  const now = Math.floor(Date.now() / 1000);
  for (const t of items) {
    upsert.run(
      "cf_" + t.cfId + "_" + t.hostname,
      t.name,
      t.hostname,
      t.backend,
      t.connectors > 0 ? "ok" : "down",
      null,
      now,
      /^localhost|^127\./.test(t.backend) ? 1 : 0
    );
  }
  return items.length;
}
