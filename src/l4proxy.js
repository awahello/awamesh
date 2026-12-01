import net from "node:net";
import { listSites, pickTarget } from "./proxy.js";

/**
 * L4 透传反代：只按 Host 选出后端，然后把 TCP 字节原样双向转发。
 * 不改头、不改体、不重写 URL —— 页面渲染与"直连源站"完全一致，
 * 同时保留主备 / 负载均衡能力（选后端复用 proxy.js 的 pickTarget）。
 */

const state = { server: null, port: 0, health: new Map() };

const MAX_HEAD = 8192;

function parseHost(buf) {
  const s = buf.toString("latin1", 0, Math.min(buf.length, MAX_HEAD));
  const m = /(?:^|\r\n)host:\s*([^\r\n]+)/i.exec(s);
  return m ? m[1].trim().toLowerCase().split(":")[0] : "";
}

function pipe(a, b) {
  a.pipe(b);
  a.on("error", () => { try { b.destroy(); } catch { /* ignore */ } });
  b.on("error", () => { try { a.destroy(); } catch { /* ignore */ } });
}

export function startL4(port) {
  if (state.server) return state.server;
  state.port = port;
  state.server = net.createServer((client) => {
    let buf = Buffer.alloc(0);
    let done = false;

    const onData = (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_HEAD || buf.includes("\r\n\r\n")) {
        done = true;
        client.removeListener("data", onData);
        client.pause();
        route(client, buf);
      }
    };
    client.on("data", onData);
    client.on("error", () => client.destroy());
    setTimeout(() => { if (!done) { done = true; client.destroy(); } }, 10000).unref();
  });
  state.server.on("error", () => { /* 端口占用等，交给上层日志 */ });
  state.server.listen(port, "0.0.0.0");
  return state.server;
}

export function stopL4() {
  try { state.server && state.server.close(); } catch { /* ignore */ }
  state.server = null;
}

async function route(client, head) {
  const host = parseHost(head);
  const sites = listSites();
  const site = sites.find((s) => s.hostname === host) || sites.find((s) => s.hostname === "*");
  if (!site) {
    client.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
    return;
  }

  const tried = new Set();
  for (let i = 0; i < Math.min(3, site.targets.length); i++) {
    const t = pickTarget(site);
    if (!t || tried.has(t)) break;
    tried.add(t);

    let u;
    try { u = new URL(t.startsWith("http") ? t : `http://${t}`); } catch { continue; }

    // 上游域名：应用按 Host 选模板时，用"它认的域名"去请求（只改请求头这一行，响应不动）
    let out = head;
    if (site.upstream_host) {
      const txt = head.toString("latin1");
      const i = txt.toLowerCase().indexOf("\r\nhost:");
      if (i >= 0) {
        const headEnd = txt.indexOf("\r\n", i + 2);
        if (headEnd > i) {
          out = Buffer.from(txt.slice(0, i) + "\r\nHost: " + site.upstream_host + txt.slice(headEnd), "latin1");
        }
      }
    }

    const ok = await new Promise((resolve) => {
      const up = net.connect({ host: u.hostname, port: Number(u.port) || 80 }, () => {
        state.health.set(`${site.id}|${t}`, true);
        // 透传场景同样要关 Nagle：否则小请求会被攒包，交互明显变慢
        try { up.setNoDelay(true); client.setNoDelay(true); } catch { /* ignore */ }
        up.write(out);
        client.pipe(up);
        up.pipe(client);
        client.resume();
        resolve(true);
      });
      up.on("error", () => { state.health.set(`${site.id}|${t}`, false); try { up.destroy(); } catch { /* ignore */ } resolve(false); });
      up.setTimeout(8000, () => { try { up.destroy(); } catch { /* ignore */ } resolve(false); });
    });
    if (ok) return;
  }

  client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
}

export function l4Status() {
  return { running: !!state.server, port: state.port };
}
