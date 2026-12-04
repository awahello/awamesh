// 端口映射：把「节点访问不到的地址」通过控制台转出去。
// 场景：openwrt 的 LAN 是 10.0.0.0/16，而某些云主机自己的内网也是 10.0.0.0/24 ——
// 路由被本地网段抢先，改路由修不了（会劫持它们原有的内网访问）。
// 与其改网关网段，不如在控制台开一个口子：
//   面板配 10.88.0.1:8090 → 10.0.0.109:80
//   任意节点 curl http://10.88.0.1:8090 即可
import net from "node:net";
import { db, setting, addEvent } from "./db.js";
import { cfg } from "./config.js";

const running = new Map();   // `${port}` -> server

function meshIp() {
  // 控制台在 mesh 里固定是网段的 .1
  const base = String(cfg.meshCidr || "10.88.0.0/24").split("/")[0];
  return base.replace(/\.\d+$/, ".1") + "";
}

export function listForwards() {
  let list = [];
  try { list = JSON.parse(setting("forwards") || "[]"); } catch { list = []; }
  return list.map((f) => ({ ...f, active: running.has(String(f.port)) }));
}

function save(list) {
  setting("forwards", JSON.stringify(list).slice(0, 8000));
}

function startOne(f) {
  const port = Number(f.port);
  if (!(port > 0 && port < 65536)) return;
  if (running.has(String(port))) return;
  const [th, tp] = String(f.target).split(":");
  if (!th || !tp) return;
  const srv = net.createServer((sock) => {
    const up = net.connect({ host: th, port: Number(tp) });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
    up.pipe(sock);
    sock.pipe(up);
  });
  srv.on("error", () => { /* 端口被占等情况，别让进程挂掉 */ });
  try {
    srv.listen(port, meshIp());
    running.set(String(port), srv);
  } catch { /* ignore */ }
}

export function startForwards() {
  for (const f of listForwards()) startOne(f);
}

export function addForward({ port, target }) {
  const p = Number(port);
  if (!(p > 0 && p < 65536)) throw new Error("端口要在 1~65535");
  if (!/^[0-9a-zA-Z.\-]+:\d{1,5}$/.test(String(target || ""))) throw new Error("目标格式应为 IP:端口 或 域名:端口");
  const list = listForwards().filter((f) => Number(f.port) !== p);
  list.push({ port: p, target: String(target) });
  save(list);
  startOne({ port: p, target });
  addEvent("settings", `端口映射 ${meshIp()}:${p} → ${target}`);
  return listForwards();
}

export function removeForward(port) {
  const p = String(Number(port));
  const srv = running.get(p);
  if (srv) { try { srv.close(); } catch { /* ignore */ } running.delete(p); }
  save(listForwards().filter((f) => String(f.port) !== p));
  return listForwards();
}
