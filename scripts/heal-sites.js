#!/usr/bin/env node
/**
 * 源站体检 + 自动修复
 * 对每个聚合入口的每个源站：抓首页 → 抽出页面引用的 js/css → 逐个请求
 * 能同时拿到「首页 + 关键 JS」的才算是好源站，排到最前（主备模式）。
 *
 * 用法（容器内）：node /tmp/heal.js
 */
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import https from "node:https";

const db = new DatabaseSync(process.env.AWA_DB || "/data/awamesh.db");

function req(url, host, redirect = 0) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url.startsWith("http") ? url : `http://${url}`); } catch { return resolve({ ok: false, status: 0, body: "" }); }
    const lib = u.protocol === "https:" ? https : http;
    const q = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search,
      method: "GET",
      headers: { Host: host || u.host, "User-Agent": "awamesh-heal", "Accept-Encoding": "identity" },
      timeout: 8000,
      rejectUnauthorized: false,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirect < 3) {
        const next = new URL(res.headers.location, url).toString();
        res.resume();
        return resolve(req(next, host, redirect + 1));
      }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => { size += c.length; if (size < 2_000_000) chunks.push(c); });
      res.on("end", () => resolve({
        ok: res.statusCode < 400,
        status: res.statusCode,
        type: String(res.headers["content-type"] || ""),
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    q.on("timeout", () => { q.destroy(); resolve({ ok: false, status: 0, body: "" }); });
    q.on("error", () => resolve({ ok: false, status: 0, body: "" }));
    q.end();
  });
}

const sites = db.prepare("SELECT * FROM sites").all();
if (!sites.length) { console.log("没有聚合入口"); process.exit(0); }

for (const s of sites) {
  const list = JSON.parse(s.targets || "[]");
  const rows = [];

  for (const t of list) {
    const base = t.replace(/\/+$/, "");
    let host = "";
    try { host = new URL(base).host; } catch { host = base; }

    const home = await req(base + "/", host);
    const refs = [...home.body.matchAll(/(?:src|href)=["']([^"']+\.(?:js|css))[^"']*["']/gi)]
      .map((m) => m[1])
      .filter((r) => !/^https?:\/\/(?!10\.|172\.|192\.168\.)/i.test(r))
      .slice(0, 4);

    let jsOk = 0, jsTotal = 0, miss = "";
    for (const r of refs) {
      // 注意 //host/path 是协议相对地址，不能拼在 base 后面（否则变成 base//host/path → 404）
      let u;
      if (/^https?:/i.test(r)) u = r;
      else if (r.startsWith("//")) u = new URL(base).protocol + r;
      else u = base + (r.startsWith("/") ? r : "/" + r);
      const res = await req(u, host);
      if (/\.js$/i.test(r)) jsTotal++;
      if (res.ok) jsOk++;
      else if (!miss) miss = r;
    }

    const good = home.ok && (refs.length === 0 || jsOk > 0);
    rows.push({ t, good, home: home.status, stat: `${jsOk}/${refs.length}`, miss });
  }

  const final = [...rows.filter((r) => r.good).map((r) => r.t), ...rows.filter((r) => !r.good).map((r) => r.t)];
  db.prepare("UPDATE sites SET targets = ?, mode = ? WHERE id = ?")
    .run(JSON.stringify(final), "standby", s.id);

  console.log(`\n=== ${s.hostname} ===`);
  for (const r of rows) {
    console.log(`  ${r.good ? " ✅" : " ❌"} ${r.t}`);
    console.log(`      首页 ${r.home} · 资源 ${r.stat}${r.miss ? " · 缺失 " + r.miss : ""}`);
  }
  console.log(`  → 主源站：${final[0] || "(无可用)"}`);
}
console.log("\n完成。已按可用性重排并设为「主备」。");
