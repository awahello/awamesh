#!/usr/bin/env node
/**
 * 逐个体检某个站点页面引用的所有资源
 * 用法：node /tmp/check-assets.js e.akkdiy.cn
 */
import http from "node:http";
import https from "node:https";
import { DatabaseSync } from "node:sqlite";

const host = process.argv[2] || "";
if (!host) { console.log("用法: node check-assets.js <域名>"); process.exit(1); }

const db = new DatabaseSync(process.env.AWA_DB || "/data/awamesh.db");
const site = db.prepare("SELECT * FROM sites WHERE hostname = ?").get(host);
if (!site) { console.log("没有这个站点:", host); process.exit(1); }

const PORT = Number(db.prepare("SELECT value FROM settings WHERE key='proxy_port'").get()?.value || 18080);

function get(url, headers) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve({ status: 0, type: "", size: 0 }); }
    const lib = u.protocol === "https:" ? https : http;
    const q = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search, method: "GET",
      headers: { Host: headers.host, "Accept-Encoding": "identity", "User-Agent": "awamesh-check" },
      timeout: 10000, rejectUnauthorized: false,
    }, (res) => {
      let size = 0;
      res.on("data", (c) => { size += c.length; });
      res.on("end", () => resolve({ status: res.statusCode, type: String(res.headers["content-type"] || ""), size }));
    });
    q.on("timeout", () => { q.destroy(); resolve({ status: 0, type: "", size: 0 }); });
    q.on("error", () => resolve({ status: 0, type: "", size: 0 }));
    q.end();
  });
}

const page = await new Promise((resolve) => {
  const q = http.request({ hostname: "127.0.0.1", port: PORT, path: "/", method: "GET",
    headers: { Host: host, "Accept-Encoding": "identity" }, timeout: 10000 }, (res) => {
    const b = [];
    res.on("data", (c) => b.push(c));
    res.on("end", () => resolve(Buffer.concat(b).toString("utf8")));
  });
  q.on("error", () => resolve(""));
  q.on("timeout", () => { q.destroy(); resolve(""); });
  q.end();
});

if (!page) { console.log("取不到页面（反代没响应）"); process.exit(1); }

const refs = [...page.matchAll(/(?:src|href)=["']([^"']+)["']/gi)].map((m) => m[1]);
const list = [...new Set(refs)].filter((r) => /\.(js|css|woff2?|ttf|png|jpe?g|gif|svg|webp)(\?|$)/i.test(r));

console.log(`页面 ${page.length} 字节，引用资源 ${list.length} 个\n`);

let bad = 0;
for (const r of list) {
  let url;
  if (/^https?:\/\//i.test(r)) url = r.replace(/^https?:\/\/[^/]+/i, `http://127.0.0.1:${PORT}`);
  else if (r.startsWith("//")) url = `http://127.0.0.1:${PORT}${r.replace(/^\/\/[^/]+/i, "")}`;
  else if (r.startsWith("/")) url = `http://127.0.0.1:${PORT}${r}`;
  else continue;

  const res = await get(url, { host });
  const ok = res.status >= 200 && res.status < 400 && !/text\/html/i.test(res.type);
  if (!ok) bad++;
  console.log(`${ok ? "✅" : "❌"} ${String(res.status).padEnd(3)} ${(res.type || "-").slice(0, 24).padEnd(24)} ${String(res.size).padStart(8)}B  ${r.slice(0, 90)}`);
}
console.log(`\n失败 ${bad} / ${list.length}`);
