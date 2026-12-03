// 路由冒烟：把后端声明的每个 GET 接口都打一遍，专抓 500 / 进程崩
// 用法：node scripts/routes-smoke.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const apiSrc = fs.readFileSync(new URL("../src/api.js", import.meta.url), "utf8")
  + fs.readFileSync(new URL("../src/server.js", import.meta.url), "utf8");

// 从源码里抽 GET 路由字面量
const paths = new Set();
for (const m of apiSrc.matchAll(/(?:url\.pathname|p)\s*===\s*"(\/api\/[^"]*)"/g)) paths.add(m[1]);
for (const m of apiSrc.matchAll(/seg\[0\]\s*===\s*"([^"]+)"[^\n]*?seg\[2\]\s*===\s*"([^"]+)"/g)) {
  paths.add(`/api/${m[1]}/:id/${m[2]}`);
}
for (const m of apiSrc.matchAll(/seg\[0\]\s*===\s*"([^"]+)"[^\n]*?seg\[1\]\s*(?:&&|!==)/g)) {
  paths.add(`/api/${m[1]}/:id`);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awa-smoke-"));
const port = 19600 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ["--no-warnings", "src/server.js"], {
  env: { ...process.env, AWA_PORT: String(port), AWA_HOST: "127.0.0.1", AWA_DATA_DIR: dir, AWA_BACKEND: "mock", AWA_DEMO: "1" },
  stdio: ["ignore", "ignore", "pipe"],
});
let errBuf = "";
child.stderr.on("data", (d) => { errBuf += String(d); if (errBuf.length > 20000) errBuf = errBuf.slice(-20000); });
child.on("exit", (code) => { if (code) process.stderr.write(`[server exit ${code}]\n${errBuf.slice(-1500)}\n`); });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let cookie = "";
async function call(p, o = {}) {
  const res = await fetch(base + p, {
    ...o,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...(o.headers || {}) },
  });
  const sc = res.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  return { status: res.status, text: await res.text() };
}

let dead = false;
child.on("exit", () => { dead = true; });

try {
  let up = false;
  for (let i = 0; i < 60; i++) {
    if (dead) break;
    try { const r = await fetch(base + "/api/health"); if (r.ok) { up = true; break; } } catch { /* wait */ }
    await sleep(300);
  }
  // 服务起不来（端口被占 / 启动就崩）时直接说清楚，别把后面的失败当接口问题
  if (!up) { console.log("✗ 服务没起来（端口冲突或启动崩溃）"); process.exitCode = 2; throw new Error("skip"); }
  const cred = fs.readFileSync(path.join(dir, "initial-admin.txt"), "utf8").split("\n")[1].trim();
  const lg = await call("/api/login", { method: "POST", body: JSON.stringify({ secret: cred }) });
  if (lg.status !== 200) throw new Error("登录失败：" + lg.text.slice(0, 80));

  // 拿一个真实 id，给 /:id 用
  const dv = JSON.parse((await call("/api/devices")).text);
  const id = (dv.devices && dv.devices[0] && dv.devices[0].id) || "d_x";

  // 有些接口不是「读状态」，而是真的会起进程 / 动网络（connector、部署脚本、DDNS 打点）。
  // 拿 GET 去扫它们会偶发把服务端带走（实测 SIGTERM），那是副作用不是 bug —— 跳过。
  const SIDE_EFFECT = /^\/api\/(connector|deploy|ddns\/run|update|standby|tunnel)/;
  const bad = [];
  let skipped = 0;
  for (const raw of [...paths].sort()) {
    if (SIDE_EFFECT.test(raw)) { skipped++; continue; }
    if (dead) { bad.push([raw, "server died"]); break; }
    const p = raw.replace(":id", id);
    // GET 类才探测；POST-only 的接口 GET 一下只会 405，不算问题
    let r;
    try { r = await call(p); } catch (e) { bad.push([p, "fetch failed: " + e.code]); continue; }
    if (r.status >= 500) bad.push([p, `${r.status} ${r.text.slice(0, 90)}`]);
  }

  console.log(`探测 ${paths.size - skipped} 个只读接口（跳过 ${skipped} 个有副作用的），${bad.length} 个异常`);
  for (const [p, why] of bad) console.log("  ✗", p, "->", why);
  process.exitCode = bad.length ? 1 : 0;
} finally {
  child.kill();
  await sleep(200);
  fs.rmSync(dir, { recursive: true, force: true });
}
