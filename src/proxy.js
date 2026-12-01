import http from "node:http";
import https from "node:https";
import net from "node:net";
import dns from "node:dns";
import { db } from "./db.js";

/* 聚合入口：把多个源站（可跨设备、可经网关）聚合成一个域名，按负载/主备转发 */

const state = { rr: new Map(), health: new Map(), healthMeta: new Map(), server: null, port: 0 };

/**
 * 连接复用：反代里最贵的固定开销是「每条请求都重新 TCP + TLS 握手」。
 * 开 keep-alive 后同一源站复用连接，首字节延迟和 CPU 都明显下降。
 */
const agentHttp = new http.Agent({
  keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 256, maxFreeSockets: 32, timeout: 30_000,
});
const agentHttps = new https.Agent({
  keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 256, maxFreeSockets: 32, timeout: 30_000,
  rejectUnauthorized: false,          // 内网源站常用自签证书
});

/**
 * DNS 缓存：内网域名（如 nas.lan）解析很慢，且每次请求都查一次纯属浪费。
 * 30 秒 TTL，解析失败不缓存，避免把一次抖动记成永久失败。
 */
const dnsCache = new Map();
const DNS_TTL = 30_000;
function cachedLookup(hostname, options, callback) {
  const cb = typeof options === "function" ? options : callback;
  const hit = dnsCache.get(hostname);
  const now = Date.now();
  if (hit && now - hit.at < DNS_TTL) return process.nextTick(() => cb(null, hit.address, hit.family));
  dns.lookup(hostname, options, (err, address, family) => {
    if (!err && address) dnsCache.set(hostname, { address, family, at: now });
    cb(err, address, family);
  });
}

export function parseTargets(json) {
  try {
    const arr = JSON.parse(json || "[]");
    return Array.isArray(arr) ? arr.filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function listSites() {
  return db.prepare("SELECT * FROM sites ORDER BY created_at DESC").all().map(s => ({
    ...s,
    targets: parseTargets(s.targets),
    // 每个源站最近一次探测结果：true 通 / false 不通 / null 还没探过
    health: parseTargets(s.targets).map(t => {
      const v = state.health.get(`${s.id}|${t}`);
      const meta = state.healthMeta.get(`${s.id}|${t}`) || null;
      return v === undefined ? null : v;
    }),
    healthMeta: parseTargets(s.targets).map(t => state.healthMeta.get(`${s.id}|${t}`) || null),
    // 主备模式下当前会选第几个源站（0=主）；负载均衡不显示
    pickIndex: (() => {
      if (s.mode !== "standby") return null;
      const list = parseTargets(s.targets);
      const i = list.findIndex(t => state.health.get(`${s.id}|${t}`) !== false);
      return i < 0 ? 0 : i;
    })(),
  }));
}

/** 目标列表里挑一个：lb=轮询，standby=第一个健康的 */
export function pickTarget(site) {
  const list = site.targets || [];
  if (!list.length) return null;
  if (site.mode === "standby" && Number(site.force_primary || 0) === 1) {
    return list[0];   // 强制主源站：完全忽略探测结果
  }
  if (site.mode === "standby") {
    // 失败标记只保留 20 秒：超过就重新试主源站。
    // 否则一次抖动会把流量永久压在备站上（之前“明明主是好的却一直走备”就是这个）。
    const now = Date.now();
    const usable = (t) => {
      const key = `${site.id}|${t}`;
      if (state.health.get(key) !== false) return true;
      const meta = state.healthMeta.get(key);
      return !meta || now - meta.at > 20_000;
    };
    const hit = list.find(usable);
    return hit || list[0];
  }
  const i = (state.rr.get(site.id) || 0) % list.length;
  state.rr.set(site.id, i + 1);
  return list[i];
}

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade"]);

function proxyOnce(req, res, target, body, opts = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(target.startsWith("http") ? target : `http://${target}`); }
    catch { return resolve(false); }

    const lib = u.protocol === "https:" ? https : http;

    // 关键：保留原始 Host（很多应用按 Host 生成绝对地址/校验来源），
    // 只额外补 X-Forwarded-*，不要把 Host 改成源站地址。
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP.has(k.toLowerCase())) continue;
      headers[k] = v;
    }
    if (opts.upstreamHost) {
      // 应用（Emlog 等）按 Host 决定用桌面版还是手机版模板：
      // 这里用"应用认的域名"去取，返回的 HTML 再把域名换回访问域名
      headers.host = opts.upstreamHost;
    } else if (keepHost && req.headers.host) {
      // 保留域名，但去掉非标准端口：应用按 Host 精确匹配时，`eee.akkdiy.cn:18080` 会被判成未知站点 → 404
      const raw = String(req.headers.host);
      const m = /^(\[[^\]]+\]|[^:]+)(:\d+)?$/.exec(raw);
      headers.host = m ? m[1] : raw;
    } else if (!keepHost && req.headers.host) headers.host = `${u.hostname}${u.port ? ":" + u.port : ""}`;
    headers["x-forwarded-host"] = req.headers.host || "";
    headers["x-forwarded-proto"] = req.headers["x-forwarded-proto"] || "http";
    headers["x-forwarded-for"] = (req.socket && req.socket.remoteAddress) || "";
    // 不向上游要压缩：我们要改写 HTML，压缩流没法按文本处理（0.39.3 的乱码就是它）
    if (!compatMode) headers["accept-encoding"] = "identity";
    if (body && body.length) headers["content-length"] = String(body.length);

    const basePath = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
    const isTls = u.protocol === "https:";
    const preq = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (isTls ? 443 : 80),
      path: basePath + req.url,
      method: req.method,
      headers,
      timeout: 20000,
      agent: isTls ? agentHttps : agentHttp,
      lookup: cachedLookup,
      ...(isTls ? { servername: u.hostname } : {}),
    }, (pres) => {
      // 源站自己返回 5xx（典型：同机另一个端口是 NAS 面板/旧服务，回一段它自己的 502 页）
      // 这种响应不能透传给浏览器，否则用户看到的是「Synology 502」而不是自己的站。
      // 还有下一个源站就跳过它，交给主备/轮询继续试。
      if (opts.fallback && (pres.statusCode || 0) >= 500) {
        try { pres.resume(); } catch { /* ignore */ }
        resolve(false);
        return;
      }

      const out = {};
      for (const [k, v] of Object.entries(pres.headers)) {
        if (HOP.has(k.toLowerCase())) continue;
        out[k] = v;
      }

      // 只处理 HTML 且必须是未压缩体；否则原样透传
      const ctype = String(pres.headers["content-type"] || "");
      const enc = String(pres.headers["content-encoding"] || "").toLowerCase();
      const isHtml = /text\/html|application\/xhtml/i.test(ctype);
      const plain = !enc || enc === "identity";

      // 判定"客户端看到的是 https"：X-Forwarded-Proto / CF-Visitor / 直连 TLS / 隧道站点
      const xf = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
      let cfScheme = "";
      try { cfScheme = String(JSON.parse(req.headers["cf-visitor"] || "{}").scheme || ""); } catch { /* ignore */ }
      const proto = xf || cfScheme || (req.socket && req.socket.encrypted ? "https" : "")
        || (opts.httpsAssets ? "https" : "http");
      const host = String(req.headers.host || "");

      // ① 混合内容纠正（默认开）：https 页面里的 http://同域名/ 会被浏览器拦截，
      //    Emlog / WordPress 这类应用常把站点地址写成 http，导致样式全丢。
      const needHttps = !compatMode && forceHttps && (proto === "https" || opts.httpsAssets) && host && isHtml && plain;

      // ③ 3xx 的 Location 同样要带端口，否则 /admin/ 这类跳转会把浏览器送到 :80 的默认站
      if (!compatMode && out.location) {
        const hp2 = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(host);
        if (hp2) {
          const b2 = hp2[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          out.location = String(out.location).replace(
            new RegExp(`^(https?://)${b2}(?![\\w.:-])`, "i"), `$1${hp2[1]}:${hp2[2]}`);
        }
      }

      if (compatMode || !isHtml || !plain || (!rewriteEnabled && !needHttps)) {
        res.writeHead(pres.statusCode || 502, out);
        pres.pipe(res);
        pres.on("end", () => resolve(true));
        pres.on("error", () => resolve(true));
        return;
      }

      const chunks = [];
      let size = 0;
      pres.on("data", (c) => {
        size += c.length;
        if (size <= 4 * 1024 * 1024) chunks.push(c);   // 只处理 4MB 以内的 HTML
      });
      pres.on("end", () => {
        try {
          let html = Buffer.concat(chunks).toString("utf8");
          // 上游 Host → 访问域名（把模板里写死的上游域名换回来）
          if (opts.upstreamHost && opts.upstreamHost !== host) {
            const uh = opts.upstreamHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            html = html.replace(new RegExp(`https?://${uh}`, "gi"), `${proto}://${host}`);
            html = html.replace(new RegExp(`//${uh}`, "gi"), `//${host}`);
          }
          if (needHttps) {
            // 精准改写：只动 HTML 属性值里的 http://本域名
            //   href="http://host/x"  src='http://host/x'  action=... poster=... data-src=...
            // 绝不碰 <script> 里的普通字符串，避免影响前端逻辑。
            const h = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const attrRe = new RegExp(`((?:href|src|action|poster|data-src|data-original|content)\\s*=\\s*["\'])http://${h}`, "gi");
            html = html.replace(attrRe, "$1https://" + host);
            // 关键：<script> 里的字符串字面量（BLOG_URL / STATIC_PATH 之类）
            //   BLOG_URL: 'http://域名/'  →  'https://域名/'
            // 只改「引号 + http://本域名」的形式，不碰未加引号的文本
            const litRe = new RegExp(`(["\'])http://${h}`, "gi");
            html = html.replace(litRe, "$1https://" + host);
            // 再处理 CSS 里 url(http://host/...)
            const cssRe = new RegExp(`url\\((["\']?)http://${h}`, "gi");
            html = html.replace(cssRe, "url($1https://" + host);
          }
          // ② 端口补全（默认开）：上游拿到的是「去掉端口」的 Host（见 headers.host 那段），
          //    应用据此生成的绝对地址全是不带端口的裸域名。客户端在 :18080 这类非标准端口下，
          //    浏览器会退回 :80/:443 取资源 —— 静态文件 404/502、图片被 ORB 拦
          //    （net::ERR_BLOCKED_BY_ORB），表现就是「CSS 全丢 + 侧栏一直 Loading」。
          //    这里把裸域名补回真实端口；已经带端口的 URL 由负向断言排除，不会双写。
          const hp = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(host);
          if (hp && !compatMode) {
            const bare = hp[1], port = hp[2];
            const isStd = (proto === "https" && port === "443") || (proto !== "https" && port === "80");
            if (!isStd) {
              const b = bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              // 绝对地址：href/src/content/canonical、CSS url()、JS 字符串字面量全覆盖
              html = html.replace(new RegExp(`(https?)://${b}(?![\\w.:-])`, "gi"), `$1://${bare}:${port}`);
              // 协议相对地址：background-image: url(//host/x.webp) 就是这种写法
              html = html.replace(new RegExp(`(^|[\\s"'(=])//${b}(?![\\w.:-])`, "gi"), `$1//${bare}:${port}`);
            }
          }
          if (rewriteEnabled && !compatMode) {
            // 只改属性值里的内网地址，绝不碰 <script> 里的普通字符串
            const origin = `${proto}://${host}`;
            const priv = "(?:10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}|192\\.168\\.\\d{1,3}\\.\\d{1,3})(?::\\d{1,5})?";
            const attrPriv = new RegExp(`((?:href|src|action|poster|data-src|data-original|content)\\s*=\\s*["\'])https?://${priv}`, "gi");
            html = html.replace(attrPriv, "$1" + origin);
            const cssPriv = new RegExp(`url\\((["\']?)https?://${priv}`, "gi");
            html = html.replace(cssPriv, "url($1" + origin);
          }
          const buf = Buffer.from(html, "utf8");
          delete out["content-encoding"];
          delete out["content-length"];
          out["content-length"] = String(buf.length);
          res.writeHead(pres.statusCode || 502, out);
          res.end(buf);
        } catch {
          res.writeHead(pres.statusCode || 502, out);
          res.end();
        }
        resolve(true);
      });
      pres.on("error", () => resolve(true));
    });

    preq.on("timeout", () => { preq.destroy(); resolve(false); });
    preq.on("error", () => resolve(false));
    // 小包优先：HTML/接口多为小响应，Nagle 会白白攒 40ms
    preq.on("socket", (s) => { try { s.setNoDelay(true); } catch { /* ignore */ } });
    if (body && body.length) preq.write(body);
    preq.end();
  });
}

/** http 连不上时，同主机再试 https:443（源站只开了 HTTPS 的情况很常见） */
function alternateTarget(target) {
  try {
    const u = new URL(target.startsWith("http") ? target : `http://${target}`);
    if (u.protocol !== "http:") return "";
    if (u.port && u.port !== "80") return "";
    return `https://${u.hostname}${u.pathname === "/" ? "" : u.pathname}`;
  } catch { return ""; }
}

async function handler(req, res) {
  const host = String(req.headers.host || "").split(":")[0].toLowerCase();
  const sites = listSites();
  const site = sites.find(s => s.hostname === host) || sites.find(s => s.hostname === "*");
  if (!site) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end(`awamesh 聚合入口：没有为 ${host || "(无 Host)"} 配置源站\n`);
  }

  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);

  // 逐个试源站：连不上、或者返回 5xx（NAS 自己那段 502 页）都换下一个。
  // 留够次数，避免「列表里混了一个死源站 ⇒ 一半请求是 502」。
  const attempts = Math.min(4, site.targets.length);
  const tried = new Set();
  for (let i = 0; i < attempts; i++) {
    const t = pickTarget(site);
    if (!t || tried.has(t)) break;
    tried.add(t);
    // 后面还有没试过的源站时才允许「5xx 跳过」，否则单源站要原样返回
    const more = tried.size < attempts;
    const opts = { httpsAssets: site.expose === "tunnel", upstreamHost: site.upstream_host || "", fallback: more };
    if (await proxyOnce(req, res, t, body, opts)) {
      state.health.set(`${site.id}|${t}`, true);
      return;
    }

    // 协议自适应：http 不通就试 https
    const alt = alternateTarget(t);
    if (alt && (await proxyOnce(req, res, alt, body, opts))) {
      state.health.set(`${site.id}|${t}`, true);
      return;
    }
    state.health.set(`${site.id}|${t}`, false);
  }
  res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(`awamesh 聚合入口：${site.hostname} 的所有源站都不可达\n`);
}

// HTML 内网地址改写：默认关闭。改写会重排响应体，个别站点（Halo 的 JS 内联数据）
// 会因此渲染异常，所以做成可选，默认按原样透传。
let rewriteEnabled = true;      // 内网地址改写（只改属性值，默认开）
let forceHttps = true;          // https 页面里的 http://同域名 自动纠正（默认开，风险极低）
let compatMode = false;         // 兼容模式：完全恢复 0.38.x 的透传行为（不改响应体、不动编码）
let keepHost = true;            // 保留客户端原始 Host：应用按 Host 生成资源地址，
                                // 换成源站 IP 后静态文件会被路由成 404（发布服务能用的原因就是它保留了 Host）
export function setRewriteInternal(on) { rewriteEnabled = !!on; }
export function setForceHttps(on) { forceHttps = !!on; }
export function setKeepHost(on) { keepHost = !!on; }
export function setCompatMode(on) { compatMode = !!on; }

export function startProxy(port) {
  if (state.server) return state.server;
  if (!port) return null;
  state.port = port;
  state.server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      try { res.writeHead(502); res.end("bad gateway"); } catch { /* ignore */ }
    });
  });
  state.server.on("clientError", (_e, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
  state.server.listen(port, "0.0.0.0", () => {});
  return state.server;
}

export function stopProxy() {
  try { state.server && state.server.close(); } catch { /* ignore */ }
  state.server = null;
}

/** 供 L4 透传复用同一份健康状态：主备切换才不会把死源站当健康 */
export function markHealth(siteId, target, ok) {
  state.health.set(`${siteId}|${target}`, !!ok);
  state.healthMeta.set(`${siteId}|${target}`, { ok: !!ok, at: Date.now() });
}

/** 读某个源站最近一次探测结果：undefined = 还没探过（不要当成健康） */
export function healthOf(siteId, target) {
  return state.health.get(`${siteId}|${target}`);
}

export function proxyStatus() {
  return { running: !!state.server, port: state.port, sites: listSites().length };
}

/** TCP 探活所有源站，结果记在内存里（主备切换用） */
export function probeSites() {
  const sites = listSites();
  const out = [];
  let pending = 0;

  const check = (site, target) => new Promise((resolve) => {
    let u;
    try { u = new URL(target.startsWith("http") ? target : `http://${target}`); }
    catch { return resolve(false); }
    const sock = new net.Socket();
    let done = false;
    const fin = (ok) => {
      if (done) return; done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      state.health.set(`${site.id}|${target}`, ok);
      state.healthMeta.set(`${site.id}|${target}`, { ok, at: Date.now() });
      out.push({ site: site.hostname, target, ok });
      resolve(ok);
    };
    sock.setTimeout(2500);
    sock.once("connect", () => fin(true));
    sock.once("timeout", () => fin(false));
    sock.once("error", () => fin(false));
    sock.connect(Number(u.port || (u.protocol === "https:" ? 443 : 80)), u.hostname);
  });

  return Promise.all(sites.flatMap(s => s.targets.map(t => { pending++; return check(s, t); })))
    .then(() => ({ checked: pending, results: out, health: Object.fromEntries(state.health) }));
}
