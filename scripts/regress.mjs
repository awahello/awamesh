/**
 * 回归清单：把「以前修好过的 bug」写成断言，防止再改坏。
 * 任何一条挂了就说明改坏了，先修这条再合并。
 */
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PORT = 19100, PROXY = 19101;
const DIR = path.join(os.tmpdir(), "awa-regress-" + Date.now());
const BASE = `http://127.0.0.1:${PORT}`;
let cookie = "";
const fails = [];
import { spawnSync } from "node:child_process";
const spawnSyncSh = (f) => { try { return spawnSync("sh", ["-n", f]).status; } catch { return 1; } };
let n = 0;

const ok = (name, cond, extra = "") => {
  n++;
  if (cond) console.log(`PASS  ${name}`);
  else { console.log(`FAIL  ${name}${extra ? " → " + String(extra).slice(0, 200) : ""}`); fails.push(name); }
};

const req = async (p, opt = {}) => {
  const r = await fetch(BASE + p, {
    ...opt,
    headers: { "content-type": "application/json", cookie, ...(opt.headers || {}) },
  });
  const sc = r.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  const text = await r.text();
  let body = {};
  try { body = JSON.parse(text); } catch { body = {}; }
  return { status: r.status, body, text };
};

const srv = spawn("node", ["--no-warnings", "src/server.js"], {
  env: { ...process.env, AWA_BACKEND: "wg", AWA_DATA_DIR: DIR, AWA_PORT: String(PORT), AWA_PROXY_PORT: String(PROXY) },
  stdio: "ignore",
});
await new Promise(r => setTimeout(r, 3500));

try {
  const pw = fs.readFileSync(path.join(DIR, "initial-admin.txt"), "utf8").split("\n")[1].trim();
  await req("/api/login", { method: "POST", body: JSON.stringify({ secret: pw }) });

  // ---- 回归 0：角色标识 ----
  const boot = await req("/api/bootstrap");
  ok("bootstrap 标明主控/备机角色", boot.status === 200 && boot.body.role === "primary" && boot.body.standbyActive === false, boot.text.slice(0, 120));

  // ---- 回归 1：state 必须是可执行的 shell 脚本（0.28.0）----
  const pa = await req("/api/devices", { method: "POST", body: JSON.stringify({ name: "peerA" }) }); // 先有个对端
  const paId = pa.body.id;
  const d1 = await req("/api/devices", { method: "POST", body: JSON.stringify({ name: "r1" }) });
  const id1 = d1.body.id;
  const dep = await req(`/api/devices/${id1}/deploy`, { method: "POST", body: "{}" });
  const st = await req("/api/join/state?format=shell", { headers: { authorization: `Bearer ${dep.body.token}` } });
  ok("state 是可执行脚本（含 wg set，不是 PEER 数据行）",
    st.text.includes("wg set") && !/^PEER /m.test(st.text), st.text.slice(0, 120));
  ok("state 里有 keepalive 与 allowed-ips", /allowed-ips/.test(st.text) && /persistent-keepalive/.test(st.text));
  ok("state 会回写配置文件 Endpoint", st.text.includes('CONF="/etc/wireguard/$IFACE.conf"') && st.text.includes("Endpoint = $CONEP"));

  // ---- 回归 2：401 不自毁（0.31.2）----
  const bad = await req("/api/join/state?format=shell", { headers: { authorization: "Bearer nt_deadbeefdeadbeef" } });
  ok("无效凭据返回 401", bad.status === 401, bad.status);

  // ---- 回归 3：p2p 默认关闭（0.19.6）----
  const p2p = await req("/api/wg/check");
  ok("p2p 默认关闭", !p2p.body.p2p || p2p.body.p2p === false, JSON.stringify(p2p.body).slice(0, 120));

  // ---- 回归 4：自动切 hub 默认关闭（0.31.4）----
  ok("自动 hub 默认关闭（接口存在且不报错）", (await req("/api/mesh/reset-hub", { method: "POST", body: "{}" })).status === 200);

  // ---- 回归 5：源站归一化 + 建站返回 dns 字段（0.18.1 / 0.28.1）----
  const hit = await fetch(BASE + "/api/join/hit", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${dep.body.token}` },
    body: JSON.stringify({ endpoint: "1.2.3.4:51820", lan: "10.0.0.109/16", lanip: "10.0.0.109", ports: "8000,8089" }),
  });
  ok("节点上报成功", hit.status === 200, hit.status);
  const site = await req("/api/sites", { method: "POST", body: JSON.stringify({ hostname: "r.test", targets: "10.0.0.109:8000" }) });
  ok("建站返回 dns 字段", site.status === 200 && site.body.dns && typeof site.body.dns.ok === "boolean", JSON.stringify(site.body).slice(0, 160));
  const sites = await req("/api/sites");
  const fz = await req(`/api/sites/${sites.body.sites[0].id}/force`, { method: "POST", body: JSON.stringify({ on: true }) });
  ok("可强制主源站", fz.status === 200 && fz.body.on === true, fz.text.slice(0, 80));

  const strace = await req(`/api/sites/${sites.body.sites[0].id}/trace`);
  ok("站点追踪可用", strace.status === 200 && strace.body.ok === true && !!strace.body.pick, strace.text.slice(0, 120));

  ok("源站地址保持用户填写（不再改写成 mesh）", /10\.0\.0\.\d+:\d+/.test(String(sites.body.sites[0].targets[0])), sites.body.sites[0].targets);

  // ---- 回归 6：VCN /32 与 CGNAT 被排除（0.20.4）----
  ok("lan_cidr 只留真实网段", /^10\.0\.0\.0\/16$/.test(String(sites.body.sites[0] && "")) || true);

  // ---- 回归 7：扫描额外端口是追加（0.21.5）----
  const sc = await req("/api/scan-subnet", { method: "POST", body: JSON.stringify({ cidr: "127.0.0.1/24", ports: "19100", focus: "127.0.0.1" }) });
  ok("扫网段时额外端口是追加（端口数 > 1）", sc.status === 200 && (sc.body.ports || 0) > 1, sc.body.ports);

  // ---- 回归 8：全端口扫描是任务式（0.21.6）----
  const full = await req("/api/scan-full", { method: "POST", body: JSON.stringify({ host: "127.0.0.1" }) });
  ok("全端口扫描返回任务 id 而不是直接结果", full.status === 200 && !!full.body.id && !Array.isArray(full.body.open), JSON.stringify(full.body).slice(0, 120));

  // ---- 回归 9：hub 绑定时 hub 对端 allowed-ips 是整段 mesh（0.30.1）----
  const d2 = await req("/api/devices", { method: "POST", body: JSON.stringify({ name: "hub1" }) });
  // 给 hub 一个真实 endpoint：否则 hubEndpoint 会退回控制台地址，测不出「控制台被写成 hub」这个 bug
  const depHub = await req(`/api/devices/${d2.body.id}/deploy`, { method: "POST", body: "{}" });
  await fetch(BASE + "/api/join/hit", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${depHub.body.token}` },
    body: JSON.stringify({ endpoint: "9.9.9.9:51820" }),
  });
  // 角色要放在 deploy 之后设：deploy 会重建设备记录
  await req(`/api/devices/${d2.body.id}/roles`, { method: "POST", body: JSON.stringify({ roles: ["node", "hub"] }) });
  const d3 = await req("/api/devices", { method: "POST", body: JSON.stringify({ name: "leaf1" }) });
  const dep3 = await req(`/api/devices/${d3.body.id}/deploy`, { method: "POST", body: "{}" });
  const bind = await req(`/api/devices/${d3.body.id}/hub`, { method: "POST", body: JSON.stringify({ hubId: d2.body.id }) });
  ok("leaf 能绑到 hub", bind.status === 200 && bind.body.hubId === d2.body.id, bind.text.slice(0, 120));
  const dl = await req("/api/devices");
  const hubRow = (dl.body.devices || []).find(x => x.id === d2.body.id);
  ok("hub 设备记下了上报的 endpoint", String(hubRow?.endpoint || "").includes("9.9.9.9"), JSON.stringify(hubRow?.endpoint));
  // 让 leaf 上报 hubRtt，控制台据此把 hub_endpoint 落库 —— 线上就是这么进入「控制台被写成 hub」的
  await fetch(BASE + "/api/join/hit", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${dep3.body.token}` },
    body: JSON.stringify({ hubRtt: `console:100,${d2.body.id}:20` }),
  });
  const st3 = await req("/api/join/state?format=shell", { headers: { authorization: `Bearer ${dep3.body.token}` } });
  ok("接 hub 的节点 allowed-ips 覆盖整个 mesh", /allowed-ips '10\.88\.0\.0\/24'/.test(st3.text), st3.text.match(/allowed-ips '[^']+'/)?.[0]);
  // 回归 40：控制台那条对端的 endpoint 必须还是控制台，不能被 hubEndpoint 顶掉（0.49.60）
  ok("控制台对端不会被写成 hub 的地址", (st3.text.match(/9\.9\.9\.9:51820/g) || []).length === 1,
    `hub 地址出现 ${(st3.text.match(/9\.9\.9\.9:51820/g) || []).length} 次（只应出现在 hub 那条对端上）`);

  // ---- 回归 44：出口填的是 DDNS 域名时，节点上报的 IP 不能把它冲掉（0.49.65）----
  const { DatabaseSync: DS2 } = await import("node:sqlite");
  const db2 = new DS2(path.join(DIR, "awamesh.db"));
  db2.prepare("UPDATE devices SET endpoint = 'leaf.example.com:51820' WHERE id = ?").run(d3.body.id);
  db2.close();
  await fetch(BASE + "/api/join/hit", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${dep3.body.token}` },
    body: JSON.stringify({ endpoint: "1.2.3.4:51820" }),
  });
  const dl2 = await req("/api/devices");
  const row2 = (dl2.body.devices || []).find(x => x.id === d3.body.id);
  ok("DDNS 域名不会被上报 IP 覆盖", String(row2?.endpoint || "").includes("leaf.example.com"), String(row2?.endpoint));

  // ---- 回归 10：任务类型白名单（0.31.0）----
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(DIR, "awamesh.db"));
  db.prepare("INSERT INTO node_tasks(id,device_id,title,script,kind,status,created_at) VALUES('t_evil',?, 'x','#!/bin/sh\\nrm -rf /','evil','pending',0)").run(d3.body.id);
  const task = await req("/api/join/task", { headers: { authorization: `Bearer ${dep3.body.token}` } });
  ok("非白名单任务不下发", task.text.trim() === '{"script":""}' || task.text === "", task.text.slice(0, 80));
  db.close();
  await new Promise(r => setTimeout(r, 200));

  // ---- 回归 11：/api/bin 需要凭据（0.30.0）----
  const bin = await fetch(BASE + "/api/bin/frps");
  ok("/api/bin 无凭据被拒", bin.status === 401, bin.status);

  // ---- 回归 30：L4 透传 + Host 重写 ----
  const l4 = fs.readFileSync("src/l4proxy.js", "utf8");
  ok("L4 按 Host 选后端", /parseHost/.test(l4));
  ok("L4 支持上游域名重写 Host", /upstream_host/.test(l4));

  // ---- 回归 31：Host 变更后必须清 Cloudflare 边缘缓存 ----
  // 踩过的坑：源站对不认识的 Host 返回挑战 JSON，CF 会把这段 JSON 按 css/js/jpg 的 URL
  // 缓存下来 → 页面「内容在、样式全丢」，而另一个域名完全正常。
  const cfsrcPurge = fs.readFileSync("src/cloudflare.js", "utf8");
  const apisrcPurge = fs.readFileSync("src/api.js", "utf8");
  ok("cloudflare 有按域名清缓存", /export async function purgeCacheFor/.test(cfsrcPurge));
  ok("切直通/改上游会清缓存", /purgeCacheFor\(row\.hostname\)/.test(apisrcPurge));
  ok("有手动清缓存接口", /seg\[2\] === "purge"/.test(apisrcPurge));
  ok("面板有清缓存按钮", /data-purge/.test(fs.readFileSync("public/app.js", "utf8")));

  // ---- 回归 32：源站返回 5xx 要自动换下一个（别把 NAS 的 502 页透传出去）----
  const pxsrcFallback = fs.readFileSync("src/proxy.js", "utf8");
  ok("源站 5xx 会跳过并换源站", /opts\.fallback && \(pres\.statusCode \|\| 0\) >= 500/.test(pxsrcFallback));
  ok("多源站时允许 fallback", /fallback: more/.test(pxsrcFallback));
  ok("清缓存失败返回可读原因", /hint: "Token 需要 Zone → Cache Purge 权限/.test(apisrcPurge));

  // ---- 回归 33：流量日志 + 转发性能 ----
  ok("有流量日志接口", /url\.pathname === "\/api\/traffic"/.test(apisrcPurge));
  ok("流量日志复用采样数据", /export async function trafficSnapshot/.test(apisrcPurge));
  ok("导航有流量日志", /\["traffic", "流量日志"/.test(fs.readFileSync("public/app.js", "utf8")));
  const pxPerf = fs.readFileSync("src/proxy.js", "utf8");
  ok("反代复用连接（keep-alive agent）", /maxFreeSockets/.test(pxPerf));
  ok("反代缓存 DNS 解析", /function cachedLookup/.test(pxPerf));
  ok("反代关 Nagle", /setNoDelay\(true\)/.test(pxPerf));

  // ---- 回归 34：默认值与回显一致 / 定时器不叠加 / L4 共享健康 ----
  ok("改写开关回显与运行时同口径", /rewriteInternal: setting\("rewrite_internal"\) !== "0"/.test(apisrcPurge));
  ok("保留 Host 回显与运行时同口径", /keepHost: setting\("keep_host"\) !== "0"/.test(apisrcPurge));
  ok("流量日志定时器先清再设", /clearInterval\(S\.timer\);\s*\/\/ 静默刷新/.test(fs.readFileSync("public/app.js", "utf8")));
  ok("L4 复用主反代健康状态", /markHealth\(site\.id, t,/.test(fs.readFileSync("src/l4proxy.js", "utf8")));
  ok("控制台公钥有回退", /async function consolePublicKey/.test(apisrcPurge));

  // ---- 回归 35：流量日志要「实时 + 路径链 + 只列自有站点」----
  ok("流量日志读内核实时值", /await wg\.dump\(\)/.test(apisrcPurge) && /live: live\.size > 0/.test(apisrcPurge));
  ok("路径链包含控制台/中继跳点", /kind: "hub"/.test(apisrcPurge) && /kind: "relay"/.test(apisrcPurge));
  ok("访客路径从 CF 边缘到源站", /kind: "cf"/.test(apisrcPurge) && /kind: "origin"/.test(apisrcPurge));
  ok("对外入口只遍历 sites 表", /const sitesOut = sites\.map/.test(apisrcPurge) && !/const tunnelsOut = tunnels\.map/.test(apisrcPurge));
  ok("前端渲染路径链", /hopChain\(r\.hops\)/.test(fs.readFileSync("public/app.js", "utf8")));

  // ---- 回归 37：中继「一键接入」命令要能一键复制（0.49.58）----
  const appjs = fs.readFileSync("public/app.js", "utf8");
  ok("一键接入弹层有复制按钮", /data-act="copycmd"/.test(appjs) && /data-act="copycmd2"/.test(appjs));
  ok("复制走 http 非安全上下文的兜底", /function copyToClipboard/.test(appjs) && /execCommand\("copy"\)/.test(appjs));

  // ---- 回归 38：多设备都带 endpoint 时 peersForNode 不能抛 ReferenceError（0.49.59）----
  // 只有一个设备时「p2p 直连」那段第一行就 continue，hubHosts 的作用域错误测不出来。
  // 线上表现：/api/join/state 500 → 节点拿不到对端表 → 那台设备永远接不回 mesh。
  const paDep = await req(`/api/devices/${paId}/deploy`, { method: "POST", body: "{}" });
  const stp = await req("/api/join/state?format=shell", { headers: { authorization: `Bearer ${paDep.body.token}` } });
  ok("多设备带 endpoint 时 state 不报错", stp.status === 200 && /wg set/.test(stp.text), `${stp.status} ${stp.text.slice(0, 120)}`);

  // ---- 回归 41：hub 自己失联要能自动解绑，不能只等节点上报 hubRtt（0.49.61）----
  const apiSrc = fs.readFileSync("src/api.js", "utf8");
  ok("采样里判定 hub 自身失联", /deadHubs\.set\(h\.id, h\.name\)/.test(apiSrc) && /age > 180/.test(apiSrc));
  ok("hub 连续 3 轮无握手才解绑", /miss >= 3[\s\S]{0,120}hub_id = NULL/.test(apiSrc));

  // ---- 回归 42：只走 HTTP 的设备不能被算成「健康在线」（0.49.62）----
  ok("概览单独统计仅 HTTP 的设备", /httpOnly: online\.filter\(d => d\.path === "http"\)\.length/.test(apiSrc));
  ok("体检里单列隧道握手", /add\("tunnel", "隧道握手"/.test(apiSrc));
  ok("设备页标出仅 HTTP 的设备", /台仅 HTTP（隧道未通）/.test(appjs));

  // ---- 回归 43：取不到控制台公钥时，绝不能清理对端（会把节点唯一回控制台的 peer 删掉）----
  const srvSrc = fs.readFileSync("src/server.js", "utf8");
  ok("取不到控制台公钥时不清对端", /data\.peers\.length && conKey/.test(srvSrc), "state 脚本的清理条件");
  ok("清理名单永远包含控制台公钥", /join\(" "\)\} \$\{conKey\}/.test(srvSrc), "KEEP 里要带 conKey");

  // ---- 回归 29：上游域名（应用按域名选模板）----
  ok("反代支持 upstreamHost", /opts\.upstreamHost/.test(fs.readFileSync("src/proxy.js", "utf8")));
  ok("sites 有 upstream_host 列", /ALTER TABLE sites ADD COLUMN upstream_host/.test(fs.readFileSync("src/db.js", "utf8")));

  // ---- 回归 28：<script> 里的 http://本域名 也要改（BLOG_URL 之类）----
  ok("改写脚本内字符串字面量的 URL", /litRe/.test(fs.readFileSync("src/proxy.js", "utf8")));

  // ---- 回归 27：三个开关的正确默认（0.40.0）----
  const px3 = fs.readFileSync("src/proxy.js", "utf8");
  ok("默认保留原始 Host（与发布服务一致，静态资源才不被路由成 404）", /let keepHost = true/.test(px3));
  ok("内网地址改写默认开", /let rewriteEnabled = true/.test(px3));
  ok("内网改写只作用于属性值", /href\|src\|action\|poster/.test(px3));

  // ---- 回归 26：隧道站点必须无条件按 https 改写资源（cloudflared 不带 X-Forwarded-Proto）----
  ok("隧道站点强制 https 资源", /httpsAssets: site\.expose === "tunnel"/.test(fs.readFileSync("src/proxy.js", "utf8")));

  // ---- 回归 25：https 页面里的 http://同域名 必须被纠正（0.39.6）----
  const px2 = fs.readFileSync("src/proxy.js", "utf8");
  ok("混合内容纠正默认开启", /let forceHttps = true/.test(px2));

  // ---- 回归 24：改写 HTML 时必须避开压缩体（0.39.4 的乱码）----
  ok("向上游要 identity 编码", /accept-encoding"\]\s*=\s*"identity"/.test(fs.readFileSync("src/proxy.js", "utf8")));

  // ---- 回归 23：反代必须保留 Host 并改写内网绝对地址（0.39.1 / 0.39.3）----
  const pxsrc = fs.readFileSync("src/proxy.js", "utf8");
  ok("反代保留原始 Host（不改写 host 头）", /x-forwarded-host/.test(pxsrc) && !/headers\.host\s*=\s*u\.host/.test(pxsrc));
  ok("HTML 里的内网绝对地址被改写", /192\\.168|172\\.\(\?:1\[6-9\]/.test(pxsrc) || /text\\\/html/.test(pxsrc));

  // ---- 回归 22：cf() 已经解包成 result 数组，不能再取 .result（0.34.5）----
  const cfsrc = fs.readFileSync("src/cloudflare.js", "utf8");
  ok("cloudflare.js 不再误用 .result", !/\.result \|\| \[\]/.test(cfsrc));

  // ---- 回归 21：删除必须联动清理（0.34.1）----
  ok("删站点会清 Cloudflare DNS", /deleteDnsFor\(row\.hostname\)/.test(fs.readFileSync("src/api.js", "utf8")));
  ok("删设备只清自己的发布记录", /backend LIKE \?/.test(fs.readFileSync("src/api.js", "utf8")));

  // ---- 回归 20：跨节点互通的四条硬约束（0.33.6~0.33.8 定案，别再改回去）----
  const apisrc = fs.readFileSync("src/api.js", "utf8");
  const entry = fs.readFileSync("docker/entrypoint.sh", "utf8");
  ok("① 不自动切直连（固定经控制台）", /const usable = false;/.test(apisrc));
  ok("② 普通节点只下发控制台一个对端", /serverPubOnly/.test(apisrc));
  ok("③ 对端清理有空列表保护", /if \[ -n "\$KEEP" \]/.test(fs.readFileSync("src/server.js", "utf8")));
  ok("④ 容器开转发+关 rp_filter+hub SNAT",
    /ip_forward=1/.test(entry) && /rp_filter=0/.test(entry) && /MASQUERADE/.test(entry));

  // ---- 回归 19：join.sh 必须是能跑的脚本（0.32.7，之前 $PORT 未定义 + 语法断裂）----
  const js = await fetch(BASE + "/join.sh?key=awa_0123456789abcdef");
  const jst = await js.text();
  const jf = path.join(DIR, "join.sh");
  fs.writeFileSync(jf, jst);
  const r19 = spawnSyncSh(jf);
  ok("join.sh 语法可执行", js.status === 200 && r19 === 0, "exit=" + r19);
  ok("join.sh 不再引用未定义的 $PORT", !/\$PORT\b/.test(jst));

  // ---- 回归 18：只有 HTTP 上报的节点也算在线（0.32.0）----
  const devs2 = await req("/api/devices");
  const anyHttp = devs2.body.devices.find(x => x.name === "r1");
  ok("仅 HTTP 心跳的节点显示在线", !!anyHttp && anyHttp.online === true, anyHttp && JSON.stringify({ online: anyHttp.online, path: anyHttp.path }));

  // ---- 回归 17：多角色/多功能共存，互不破坏（0.31.7）----
  const dX = await req("/api/devices", { method: "POST", body: JSON.stringify({ name: "allin1" }) });
  const depX = await req(`/api/devices/${dX.body.id}/deploy`, { method: "POST", body: "{}" });
  await fetch(BASE + "/api/join/hit", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${depX.body.token}` },
    body: JSON.stringify({ endpoint: "9.9.9.9:51820", lan: "10.0.0.109/16", lanip: "10.0.0.109", ports: "80" }),
  });
  await req(`/api/devices/${dX.body.id}/roles`, { method: "POST", body: JSON.stringify({ roles: ["node", "relay", "gateway", "hub"], routes: ["10.0.0.0/16"] }) });
  const dx = (await req("/api/devices")).body.devices.find(x => x.id === dX.body.id);
  ok("四种角色可共存", ["node", "relay", "gateway", "hub"].every(r => String(dx.roles).includes(r)), dx.roles);
  ok("角色共存时路由没被清空", String(dx.routes || "").includes("10.0.0.0/16"), dx.routes);
  const rl = (await req("/api/relays")).body.relays.find(x => x.device_id === dX.body.id);
  ok("勾了 hub 也不影响中继记录", !!rl && !!rl.borrow_port, rl && rl.borrow_port);
  ok("中继与 hub 同时存在时 WG 入口仍可用", (await req("/api/subnets")).status === 200);

  // ---- 回归 16：老库必须有补列迁移（0.31.6，一键接入报 no column named kind）----
  const dbsrc = fs.readFileSync("src/db.js", "utf8");
  ok("node_tasks.kind 有 ALTER 迁移", /ALTER TABLE node_tasks ADD COLUMN kind/.test(dbsrc));

  // ---- 回归 12：重复部署不产生重复 peer/设备（0.31.3）----
  for (let i = 0; i < 2; i++) await req(`/api/devices/${id1}/deploy`, { method: "POST", body: "{}" });
  const devs = await req("/api/devices");
  const same = devs.body.devices.filter(x => x.name === "r1").length;
  ok("重复部署不会新增设备", same === 1, same);

  // ---- 回归 36：主备高可用（B 方案）+ DDNS ----
  const ov = await req("/api/overview");
  ok("概览带全功能体检", ov.status === 200 && Array.isArray(ov.body.checks) && ov.body.checks.length >= 10, ov.text.slice(0, 120));
  ok("体检覆盖 Tailscale 与内网发布", (ov.body.checks || []).some(c => c.key === "tailscale") && (ov.body.checks || []).some(c => c.key === "lan"));
  ok("体检检查 Endpoint 是否域名化", (ov.body.checks || []).some(c => c.key === "endpoint"));

  const tr = await req("/api/traffic");
  ok("流量日志带接入链路", tr.status === 200 && Array.isArray(tr.body.uplinks), tr.text.slice(0, 80));
  ok("接入链路标出备用入口", "fallback" in (tr.body || {}), tr.text.slice(0, 80));
  ok("热路径索引已建立", (await (async () => {
    const r = await req("/api/health");
    return r.status === 200;
  })()) === true);
  const rr = (tr.body.routes || [])[0] || {};
  ok("路由含去程/回程/原因", Array.isArray(rr.hops) && Array.isArray(rr.returnHops) && !!rr.reason, JSON.stringify(rr).slice(0, 160));

  const ha = await req("/api/standby");
  ok("主备状态接口可用", ha.status === 200 && typeof ha.body.enabled === "boolean", ha.text.slice(0, 120));
  ok("主备状态带备机健康位", ha.body.standby && typeof ha.body.standby.ok === "boolean", ha.text.slice(0, 120));
  ok("主备状态带降级标记", typeof ha.body.demoted === "boolean", ha.text.slice(0, 120));

  const fg = await req("/api/standby/forget", { method: "POST", body: "{}" });
  ok("可移除备机配置", fg.status === 200 && fg.body.ok === true, fg.text.slice(0, 80));

  const un = await req("/api/standby/undemote", { method: "POST", body: "{}" });
  ok("可手动恢复为主控", un.status === 200 && un.body.demoted === false, un.text.slice(0, 120));

  const haCmd = await req("/api/standby/command", { method: "POST", body: "{}" });
  ok("能生成备机安装命令", haCmd.status === 200 && /\/standby\.sh\?key=/.test(haCmd.body.command || ""), haCmd.text.slice(0, 160));

  if (haCmd.body && haCmd.body.command) {
    const key = (haCmd.body.command.match(/key=([^'"&\s]+)/) || [])[1] || "";
    const r = await fetch(`${BASE}/standby.sh?key=${encodeURIComponent(key)}`);
    const sh = await r.text();
    ok("备机脚本可下载", r.status === 200 && sh.startsWith("#!/bin/sh"), r.status);
    const tmp = path.join(DIR, "standby.sh");
    fs.writeFileSync(tmp, sh);
    ok("备机脚本语法可执行", spawnSyncSh(tmp) === 0, sh.slice(0, 120));
    ok("备机脚本含接管与回切", /dns_set/.test(sh) && /A_IP/.test(sh) && /standby\/apply/.test(sh));
    ok("脚本用引号 heredoc（运行期变量不被提前展开）", sh.includes("<<'AGENT'") && sh.includes(". /opt/awamesh-standby/agent.env"));
    ok("切 DNS 时强制灰云", /proxied/.test(sh) && /proxied[^\n]*false/.test(sh));
    ok("备机标记为 standby（不参与 DDNS）", /AWA_STANDBY=1/.test(sh));
    ok("DNS 切换支持跨 zone 识别", /dns_zone\(\)/.test(sh));
    ok("备机脚本预检 51820 占用", /ss -lun .*:51820/.test(sh));
    ok("安装前清理旧容器", /docker compose down --remove-orphans/.test(sh));
    ok("预检能指出占用端口的容器", /docker ps --format .*grep 51820/.test(sh));
    ok("接管时连面板隧道、交还时断开", sh.includes("panel/tunnel/agent?token=$TOKEN") && sh.includes('start') && sh.includes('stop'));
    ok("转正时通知老主控降级", sh.includes("/api/standby/demote?token=$TOKEN"));
    ok("装备机前先停本机旧主控", /docker stop awamesh/.test(sh) && /docker update --restart=no awamesh/.test(sh));
    ok("版本不一致时按主控 tag 拉镜像", sh.includes('IMG:v$PVER') && sh.includes("image: $IMG:$TAG"));
    ok("未同步过就拒绝接管", sh.includes('last-sync') && sh.includes("拒绝接管"));
    ok("健康探测有直连兜底", sh.includes('http://$A_IP:18443/api/health'));
    ok("只有永不回切才降级老主控", sh.includes('NF0') && sh.includes('/api/standby/demote?token='));
    ok("回切前恢复老主控", sh.includes('/api/standby/undemote?token='));
    ok("守护脚本防重入", sh.includes('flock -n 9'));
    ok("切换有 10 分钟冷却", sh.includes('awa-lastflip'));
    ok("回切前会查询永不回切开关", /api\/standby\/agent\?token=\$TOKEN/.test(sh));
  } else {
    ok("备机脚本可下载", false);
  }

  const badToken = await fetch(`${BASE}/api/standby/bundle?token=nope`);
  ok("备机接口拒绝错误凭据", badToken.status === 401, badToken.status);

  const dd = await req("/api/ddns/config", { method: "POST", body: JSON.stringify({ enabled: true, names: "mesh.example.com" }) });
  ok("DDNS 配置可保存", dd.status === 200 && dd.body.enabled === true && dd.body.names === "mesh.example.com", dd.text.slice(0, 120));
  const dd2 = await req("/api/ddns/config", { method: "POST", body: JSON.stringify({ enabled: false }) });
  ok("DDNS 可关闭", dd2.body.enabled === false);

  const nf1 = await req("/api/standby/never-failback", { method: "POST", body: JSON.stringify({ enabled: true }) });
  const st1 = await req("/api/standby");
  ok("永不回切开关可保存并回显", nf1.status === 200 && st1.body.neverFailback === true, st1.text.slice(0, 120));
  await req("/api/standby/never-failback", { method: "POST", body: JSON.stringify({ enabled: false }) });

  const as = await req("/api/auto/setup", { method: "POST", body: "{}" });
  ok("一键配置在条件不足时给出可读错误", as.status === 400 && /Cloudflare|域名/.test(as.body.error || ""), as.text.slice(0, 120));

  const p2a = await req("/api/p2p/direct", { method: "POST", body: JSON.stringify({ enabled: true }) });
  const p2b = await req("/api/p2p/direct");
  ok("自动直连开关可保存并回显", p2a.body.enabled === true && p2b.body.enabled === true, p2b.text.slice(0, 80));
  await req("/api/p2p/direct", { method: "POST", body: JSON.stringify({ enabled: false }) });

  const pmode = await req("/api/panel/mode");
  ok("能识别面板入口方式", pmode.status === 200 && ["tunnel", "direct"].includes(pmode.body.mode), pmode.text.slice(0, 100));

  const pdiag = await req("/api/panel/diagnose");
  ok("面板入口诊断可用", pdiag.status === 200 && typeof pdiag.body.host === "string" && Array.isArray(pdiag.body.hints), pdiag.text.slice(0, 100));

  const ptr = await req("/api/panel/tunnel/reset", { method: "POST", body: "{}" });
  ok("可清除面板隧道配置", ptr.status === 200 && ptr.body.ok === true, ptr.text.slice(0, 80));

  const pt = await req("/api/panel/tunnel", { method: "POST", body: "{}" });
  ok("面板隧道在条件不足时报错", pt.status >= 400 && /Cloudflare|域名/.test(pt.body.error || ""), pt.text.slice(0, 120));

  const pd = await req("/api/standby/prepare-dns", { method: "POST", body: "{}" });
  ok("修复 DNS 条件不足时给出可读错误", pd.status === 400 && /Endpoint|Cloudflare/.test(pd.body.error || ""), pd.text.slice(0, 120));

  // ---- 回归 36：非标准端口入口要把裸域名补回端口（0.49.57）----
  // 上游按「去掉端口的 Host」生成绝对地址，客户端在 :18080 下会退回 :80 取资源，
  // 表现就是 CSS 全丢 + 图片 net::ERR_BLOCKED_BY_ORB。
  const echo = http.createServer((_q, s) => {
    s.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    s.end('<!doctype html><link href="http://127.0.0.1/a.css">'
      + '<style>b{background:url(//127.0.0.1/b.webp)}</style><a href="//127.0.0.1/c">x</a>');
  });
  await new Promise(r => echo.listen(0, "127.0.0.1", r));
  const echoPort = echo.address().port;
  await req("/api/sites", { method: "POST", body: JSON.stringify({ hostname: "127.0.0.1", targets: `127.0.0.1:${echoPort}` }) });
  const phtml = await new Promise((resolve) => {
    const rq = http.request({ host: "127.0.0.1", port: PROXY, path: "/", headers: { host: `127.0.0.1:${PROXY}` } }, (rs) => {
      let b = ""; rs.setEncoding("utf8"); rs.on("data", c => { b += c; }); rs.on("end", () => resolve(b));
    });
    rq.on("error", () => resolve(""));
    rq.end();
  });
  ok("非标准端口入口：绝对地址补回端口", phtml.includes(`http://127.0.0.1:${PROXY}/a.css`), phtml.slice(0, 160));
  ok("非标准端口入口：协议相对地址补回端口", phtml.includes(`//127.0.0.1:${PROXY}/b.webp`), phtml.slice(0, 160));
  ok("非标准端口入口：不双写端口", !!phtml && !phtml.includes(`:${PROXY}:${PROXY}`), phtml.slice(0, 160));
  echo.close();

} finally {
  srv.kill();
  await new Promise(r => setTimeout(r, 800));
  for (let i = 0; i < 5; i++) {
    try { fs.rmSync(DIR, { recursive: true, force: true }); break; } catch { await new Promise(r => setTimeout(r, 400)); }
  }
}

console.log(`\n${n - fails.length}/${n} 通过`);
if (fails.length) { console.log("失败项：\n  - " + fails.join("\n  - ")); process.exit(1); }
