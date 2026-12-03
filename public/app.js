const S = {
  authed: false,
  view: "overview",
  filter: "all",
  q: "",
  data: {},
  version: "",
  backend: "",
  timer: null,
};

const app = document.getElementById("app");

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtTime = (ts) => {
  if (!ts) return "—";
  const d = Math.floor(Date.now() / 1000) - ts;
  if (d < 60) return d + " 秒前";
  if (d < 3600) return Math.floor(d / 60) + " 分钟前";
  if (d < 86400) return Math.floor(d / 3600) + " 小时前";
  return Math.floor(d / 86400) + " 天前";
};
const fmtBytes = (n) => {
  n = Number(n) || 0;
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 ** 3) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 ** 3).toFixed(2) + " GB";
};
const fmtGb = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + " TB" : Math.round(n) + " GB");

const ERR_HINT = [
  [/fetch|network|Failed to fetch/i, "控制台连不上：检查网络或反代是否在跑"],
  [/HTTP 401|not authorized/i, "凭据无效：回面板重新生成"],
  [/ENOEXEC|ENOENT/i, "容器里缺可执行文件（旧镜像？升级一版）"],
  [/timeout|ETIMEDOUT/i, "对方没响应：端口没开或对端没在听"],
  [/ENOTFOUND|EAI_AGAIN|getaddrinfo/i, "源站域名在「控制台容器里」解析不了：私有域名请填 mesh IP，或给容器加 extra_hosts"],
  [/Cloudflare 返回 4\d\d/i, "Cloudflare 拒绝了请求：检查 Token 权限"],
];

function friendly(msg) {
  for (const [re, hint] of ERR_HINT) if (re.test(msg)) return `${msg}\n→ ${hint}`;
  return msg;
}


/** 统一弹层：返回 mask/close，避免每个弹层重复写 close/onKey/appendChild */
function openModal(html, opts = {}) {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = html;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape" && !opts.pinned) close(); };
  document.addEventListener("keydown", onKey);
  const closeBtn = mask.querySelector('[data-act="close"]');
  if (closeBtn) closeBtn.onclick = close;
  return { mask, close };
}

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...opts,
    });
  } catch (e) {
    throw new Error(friendly("网络错误：" + e.message));
  }
  if (res.status === 401) {
    S.authed = false;
    render();
    throw new Error("登录已失效，请重新登录");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(friendly(data.error || `请求失败（HTTP ${res.status}）`));
  return data;
}

function toast(msg, bad) {
  let t = document.querySelector(".toast");
  if (!t) {
    t = document.createElement("div");
    t.className = "toast";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.style.color = bad ? "var(--bad)" : "";
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 2200);
}

function logo(size = 20) {
  return `<svg viewBox="0 0 72 72" width="${size}" height="${size}" aria-hidden="true">
    <path d="M22 24 L50 24 M22 24 L36 48 M50 24 L36 48" stroke="currentColor" stroke-width="4" fill="none"/>
    <circle cx="22" cy="24" r="6" fill="currentColor"/><circle cx="50" cy="24" r="6" fill="currentColor"/>
    <circle cx="36" cy="48" r="6" fill="currentColor"/></svg>`;
}

const NAV = [
  ["overview", "概览", "监控"],
  ["traffic", "流量日志", "监控"],
  ["devices", "设备", "组网"],
  ["relays", "中继节点", "组网"],
  ["publish", "发布服务", "对外"],
  ["sites", "聚合入口", "对外"],
  ["tunnels", "Cloudflare 隧道", "对外"],
  ["events", "事件", "系统"],
  ["settings", "设置", "系统"],
];

/** 侧栏：按用途分组，避免一长串平铺难找 */
function navHtml() {
  let last = "";
  return NAV.map(([k, label, group]) => {
    const head = group !== last ? `<div class="nav-group">${group}</div>` : "";
    last = group;
    return `${head}<button class="nav-item ${S.view === k ? "on" : ""}" data-nav="${k}">${label}</button>`;
  }).join("");
}

function render() {
  clearInterval(S.timer);
  if (!S.authed) return renderLogin();
  app.innerHTML = `
    <div class="shell">
      <aside class="side" id="side">
        <div class="brand">${logo(20)}<b>awamesh</b>
        </div>
        ${navHtml()}
        <div class="side-foot">v${esc(S.version)} · ${esc(S.backend)}${S.backend === "mock" ? `<br><span style="color:var(--warn)">演示数据</span>` : ""}<br><a href="#" data-act="logout">退出登录</a><div class="copy">© <a href="https://www.akkdiy.cn" target="_blank" rel="noopener noreferrer">www.akkdiy.cn</a></div></div>
      </aside>
      <main class="main" id="main"></main>
    </div>`;
  app.querySelectorAll("[data-nav]").forEach(b => b.onclick = () => { S.view = b.dataset.nav; render(); });
  const logout = app.querySelector('[data-act="logout"]');
  if (logout) logout.onclick = async (e) => { e.preventDefault(); await api("/api/logout", { method: "POST" }); S.authed = false; render(); };
  renderView();
}

function renderLogin() {
  app.innerHTML = `
    <div class="login-wrap">
      <form class="login" id="loginForm">
        <div class="brand">${logo(20)}<b>awamesh</b>
        </div>
        <p class="hint">自托管组网控制台 · 请输入后台口令</p>
        <input id="secret" placeholder="后台口令" autofocus>
        <div class="err" id="err"></div>
        <button class="btn primary" type="submit">登录</button>
        <p class="hint" style="margin-top:14px">首次启动的口令在 <span class="mono">data/initial-admin.txt</span>，也打印在容器日志里。</p>
      </form>
    </div>`;
  document.getElementById("loginForm").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button");
    btn.disabled = true;
    try {
      await api("/api/login", { method: "POST", body: JSON.stringify({ secret: document.getElementById("secret").value }) });
      S.authed = true;
      render();
    } catch (err) {
      document.getElementById("err").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
}

async function renderView(silent = false) {
  const main = document.getElementById("main");
  if (!main) return;
  if (!silent) main.innerHTML = `<div class="empty">加载中…</div>`;
  try {
    if (S.view === "overview") await viewOverview(main, silent);
    else if (S.view === "traffic") await viewTraffic(main);
    else if (S.view === "devices") await viewDevices(main);
    else if (S.view === "relays") await viewRelays(main);
    else if (S.view === "tunnels") await viewTunnels(main);
    else if (S.view === "publish") await viewPublishPage(main);
    else if (S.view === "sites") await viewSites(main);
    else if (S.view === "events") await viewEvents(main);
    else await viewSettings(main);
  } catch (err) {
    main.innerHTML = `<div class="card"><b>加载失败</b><p class="muted">${esc(err.message)}</p></div>`;
  }
  if (S.demoted) main.insertAdjacentHTML("afterbegin", demoteBanner());
  if (S.backend === "mock") main.insertAdjacentHTML("afterbegin", mockBanner());
}

function demoteBanner() {
  return `<div class="card" style="border-color:var(--warn);margin-bottom:12px">
    <b>本机已被备机接管（已降级）</b>
    <div class="muted" style="margin-top:6px;font-size:12px">
      备机已转正并通知本机停止对外服务。本机不再连接面板隧道，避免两个实例同时写入。
      如果确认要夺回控制权，请先停掉备机容器，再点下面的按钮。
    </div>
    <div style="margin-top:8px"><button class="btn" id="undemote">恢复为主控</button></div>
  </div>`;
}

function mockBanner() {
  return `<div class="card" style="border-color:var(--warn);margin-bottom:12px">
    <b>演示模式</b><span class="muted"> · 当前 AWA_BACKEND=mock，下面所有设备 / 中继 / 隧道都是假数据。
    改成 <span class="mono">AWA_BACKEND=wg</span> 并 <span class="mono">docker compose up -d --force-recreate</span> 才会管理真实节点。</span>
  </div>`;
}

/* ---------------- 概览 ---------------- */
async function viewOverview(main, silent) {
  const d = await api("/api/overview");
  S.data.overview = d;
  const checks = d.checks || [];
  const nBad = checks.filter(c => c.level === "bad").length;
  const nWarn = checks.filter(c => c.level === "warn").length;   // off（未配置的可选项）不计入
  const nOk = checks.filter(c => c.level === "ok").length;
  const nOff = checks.filter(c => c.level === "off").length;
  const overall = nBad
    ? { cls: "bad", t: "服务异常", s: `${nBad} 项异常${nWarn ? ` · ${nWarn} 项注意` : ""}` }
    : nWarn
      ? { cls: "warn", t: "可用，有待完善", s: `${nWarn} 项注意` }
      : { cls: "ok", t: "全部正常", s: `${nOk} 项正常${nOff ? ` · ${nOff} 项可选未配置` : ""}` };
  const html = `
    <div class="head">
      <div><h1>概览</h1><div class="sub">${d.devices.total} 台设备 · ${d.devices.online} 在线 · ${d.relays} 个中继 · ${d.tunnels.total} 条隧道</div></div>
      <div class="head-actions">
        <button class="btn" data-act="refresh">刷新</button>
        <button class="btn primary" data-act="join">添加设备</button>
      </div>
    </div>

    <div class="banner ${overall.cls}">
      <span class="dot ${overall.cls}"></span>
      <b>${overall.t}</b>
      <span class="muted">${overall.s}</span>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>功能体检</b><span>红=影响使用，黄=未配置/待完善，绿=正常</span></div>
      <div class="rows checks">
        ${checks.map(c => `
          <div class="row">
            <span class="cell"><span class="dot ${c.level === "ok" ? "ok" : c.level === "bad" ? "bad" : c.level === "off" ? "off" : "warn"}"></span> ${esc(c.name)}</span>
            <span class="cell muted" style="white-space:normal">${esc(c.detail)}</span>
            <span class="cell"><span class="tag ${c.level === "ok" ? "ok" : c.level === "bad" ? "bad" : c.level === "off" ? "" : "warn"}">${c.level === "ok" ? "正常" : c.level === "bad" ? "异常" : c.level === "off" ? "未配置" : "注意"}</span></span>
          </div>`).join("") || `<div class="empty">还没有检查项</div>`}
      </div>
    </div>

    <div class="grid c4" style="margin-bottom:12px">
      <div class="kpi"><div class="l">在线设备</div><div class="v">${d.devices.online}<small> / ${d.devices.total}</small></div></div>
      <div class="kpi"><div class="l">经中继转发</div><div class="v">${d.devices.relay}<small> 台</small></div></div>
      <div class="kpi"><div class="l">直连占比</div><div class="v">${d.directRatio}<small>%</small></div></div>
      <div class="kpi"><div class="l">隧道健康</div><div class="v">${d.tunnels.ok}<small> / ${d.tunnels.total}</small></div></div>
    </div>

    <div class="grid c2">
      <div class="card">
        <div class="card-h"><b>设备分组</b><span>${esc(d.meshCidr)}</span></div>
        <div class="rows">
          ${d.groups.slice(0, 8).map(g => `
            <div class="row" style="grid-template-columns:10px 1fr auto">
              <span class="dot ${g.online === g.total ? "ok" : "warn"}"></span>
              <div class="cell"><b>${esc(g.tag)}</b><div class="dim" style="font-size:11px">${g.online}/${g.total} 在线</div></div>
              <div class="muted" style="font-size:12px">${g.total} 台</div>
            </div>`).join("") || `<div class="empty">暂无分组</div>`}
        </div>
      </div>
      <div class="card">
        <div class="card-h"><b>最近事件</b><span>链路相关变化</span></div>
        <div class="rows">
          ${d.events.slice(0, 8).map(e => `
            <div class="row" style="grid-template-columns:84px 1fr">
              <span class="cell dim">${fmtTime(e.created_at)}</span>
              <span class="cell muted" style="white-space:normal">${esc(e.message)}</span>
            </div>`).join("") || `<div class="empty">暂无事件</div>`}
        </div>
      </div>
    </div>`;

  if (S._ovHash === html) {                 // 内容没变：什么都不做，避免闪烁
    clearInterval(S.timer);
    S.timer = setInterval(() => { if (S.view === "overview") renderView(true); }, 8000);
    return;
  }
  S._ovHash = html;
  main.innerHTML = html;

  main.querySelector('[data-act="refresh"]').onclick = () => { S._ovHash = ""; renderView(); };
  main.querySelector('[data-act="join"]').onclick = openKeyModal;
  clearInterval(S.timer);
  S.timer = setInterval(() => { if (S.view === "overview") renderView(true); }, 8000);
}

/* ---------------- 设备 ---------------- */
/* ---------------- 流量日志 ---------------- */

const fmtRate = (n) => {
  n = Number(n) || 0;
  if (n < 1024) return Math.round(n) + " B/s";
  if (n < 1024 ** 2) return (n / 1024).toFixed(1) + " KB/s";
  return (n / 1024 / 1024).toFixed(1) + " MB/s";
};
const fmtAge = (a) => {
  if (a === null || a === undefined) return "—";
  if (a < 90) return Math.round(a) + " 秒前";
  if (a < 3600) return Math.floor(a / 60) + " 分钟前";
  if (a < 86400) return Math.floor(a / 3600) + " 小时前";
  return Math.floor(a / 86400) + " 天前";
};
const methodTag = (m) => {
  const cls = m === "直连" ? "ok" : m === "Tailscale" ? "warn" : m === "中继" ? "info" : "";
  return `<span class="tag ${cls}">${esc(m)}</span>`;
};

const hopChain = (hops) => (hops || []).map((h, i) =>
  `${i ? '<span class="arrow">→</span>' : ""}<span class="hop ${esc(h.kind || "")}">${esc(h.name)}${h.ip ? `<span class="dim mono"> ${esc(h.ip)}</span>` : ""}</span>`
).join("");

async function viewTraffic(main) {
  const d = await api("/api/traffic");
  const s = d.summary || {};
  const links = d.links || [];
  const routes = d.routes || [];
  const uplinks = d.uplinks || [];
  const sites = d.sites || [];
  const ev = d.events || [];
  const fresh = d.live ? "实时（本次已读内核）" : "采样数据";
  const staleWarn = d.stale
    ? `<span class="tag warn">数据较旧</span> 最近采样 ${fmtAge(d.sampledAt ? (Math.floor(Date.now() / 1000) - d.sampledAt) : null)}`
    : `<span class="tag ok">数据新鲜</span> 最近采样 ${fmtAge(d.sampledAt ? (Math.floor(Date.now() / 1000) - d.sampledAt) : null)}`;

  main.innerHTML = `
    <div class="head">
      <div><h1>流量日志</h1>
        <div class="sub">谁 → 谁、走哪条路、多快。${fresh} · ${staleWarn} · 经控制台的链路 RTT ≈ 两端到控制台之和</div></div>
      <div class="head-actions"><button class="btn" data-act="refresh">刷新</button></div>
    </div>

    <div class="grid c4" style="margin-bottom:14px">
      <div class="kpi"><div class="l">直连（P2P）</div><div class="v">${s.direct || 0}<small> / ${s.total || 0} 条</small></div></div>
      <div class="kpi"><div class="l">经控制台 Hub</div><div class="v">${s.hub || 0}<small> 条</small></div></div>
      <div class="kpi"><div class="l">中继 / 兜底</div><div class="v">${(s.relay || 0) + (s.tailscale || 0)}<small> 条</small></div></div>
      <div class="kpi"><div class="l">对外入口 / 源站</div><div class="v">${s.sites || 0}<small> / ${s.origins || 0} 个</small></div></div>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>连接明细</b><span>握手与流量取自内核实时值；速率按相邻两次采样计算</span></div>
      <div class="rows traffic">
        <div class="row head">
          <span>设备</span><span>角色</span><span>方式</span><span>端点</span>
          <span>握手</span><span>速率</span><span>累计 RX / TX</span><span>状态</span>
        </div>
        ${links.map(l => `
          <div class="row">
            <span class="cell"><b>${esc(l.name)}</b> <span class="dim mono">${esc(l.meshIp)}</span></span>
            <span class="cell dim">${esc(l.role)}</span>
            <span class="cell">${methodTag(l.method)} <span class="dim" style="font-size:11px">${esc(l.via)}</span></span>
            <span class="cell mono">${esc(l.endpoint || "—")}</span>
            <span class="cell dim">${fmtAge(l.age)}${l.live ? "" : ' <span class="tag warn" style="font-size:10px">采样</span>'}</span>
            <span class="cell">${fmtRate(l.rate)}</span>
            <span class="cell dim mono">${fmtBytes(l.rx)} / ${fmtBytes(l.tx)}</span>
            <span class="cell"><span class="dot ${l.health === "在线" ? "ok" : l.health === "离线" ? "bad" : ""}"></span> ${esc(l.health)}</span>
          </div>`).join("") || `<div class="empty">还没有设备</div>`}
      </div>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>查路径</b><span>选两端，看完整跳点与原因</span></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <select id="pfFrom" style="padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2)">
          ${links.map(l => `<option value="${esc(l.name)}">${esc(l.name)} · ${esc(l.meshIp)}</option>`).join("")}
        </select>
        <span class="dim">→</span>
        <select id="pfTo" style="padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2)">
          ${links.map(l => `<option value="${esc(l.name)}">${esc(l.name)} · ${esc(l.meshIp)}</option>`).join("")}
        </select>
        <button class="btn primary" id="pfGo">查看路径</button>
      </div>
      <div id="pfOut" style="margin-top:10px"></div>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>接入链路</b><span>${d.fallback ? `备用入口：${esc(d.fallback.name)}（控制台失联 300 秒后自动切过去）` : "未配置备用入口（可选）：控制台不可用时节点之间无法互通"}</span></div>
      <div class="rows traffic-routes">
        <div class="row head"><span>设备</span><span>端点</span><span>实际路径</span><span>方式</span></div>
        ${uplinks.map(u => `
          <div class="row">
            <span class="cell">${esc(u.from)} <span class="dim mono">${esc(u.fromIp)}</span></span>
            <span class="cell mono">${esc(u.endpoint || "—")}</span>
            <span class="cell chain">${hopChain(u.hops)}</span>
            <span class="cell">${methodTag(u.method)} ${u.rttMs ? `<span class="dim mono" style="font-size:11px">${u.rttMs}ms</span>` : ""}</span>
          </div>`).join("") || `<div class="empty">还没有接入链路</div>`}
      </div>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>路径表（A → B 实际经过谁）</b><span>直连就是 A → B；否则经控制台，必要时标出中继</span></div>
      <div class="rows traffic-routes">
        <div class="row head"><span>从</span><span>目标网段</span><span>实际路径</span><span>方式</span></div>
        ${routes.map(r => `
          <details class="row route">
            <summary>
              <span class="cell">${esc(r.from)}</span>
              <span class="cell mono">${esc(r.cidr)}</span>
              <span class="cell chain">${hopChain(r.hops)}</span>
              <span class="cell">${methodTag(r.method)}</span>
            </summary>
            <div class="detail">
              <div class="k">去程（${esc(r.from)} → ${esc(r.to)}）</div>
              <div class="chain">${hopChain(r.hops)}</div>
              <div class="k">回程（${esc(r.to)} → ${esc(r.from)}）</div>
              <div class="chain">${hopChain(r.returnHops || [])}</div>
              <div class="k">为什么走这条</div>
              <div class="muted" style="font-size:12px">${esc(r.reason || "")}${r.estMs ? ` · 预计 RTT ${r.estMs}ms` : ""}</div>
            </div>
          </details>`).join("") || `<div class="empty">没有跨节点路由</div>`}
      </div>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>访客 → 源站路径</b><span>只列 awamesh 自己创建的入口</span></div>
      <div class="rows traffic-sites">
        ${sites.map(x => `
          <div class="row">
            <span class="cell">
              <b>${esc(x.hostname)}</b>
              <div class="dim" style="font-size:11px">
                ${esc(x.expose === "tunnel" ? "Cloudflare 隧道" : "直连 :" + x.exposePort)}
                · ${esc(x.mode)}${x.passthrough ? " · L4 直通" : ""}${x.upstreamHost ? " · 上游 " + esc(x.upstreamHost) : ""}
                <span class="tag ${x.health === "ok" ? "ok" : x.health === "down" ? "warn" : ""}" style="margin-left:6px">${esc(x.health === "ok" ? "健康" : x.health === "down" ? "异常" : "待检测")}</span>
              </div>
            </span>
            <span class="cell chain">${hopChain(x.hops)}</span>
            <span class="cell" style="font-size:11px">
              ${(x.targetHealth || []).map(t => `<span class="dot ${t.ok === true ? "ok" : t.ok === false ? "bad" : ""}"></span> <span class="mono dim">${esc(t.target)}</span>`).join(" ")}
            </span>
          </div>`).join("") || `<div class="empty">还没有聚合入口</div>`}
      </div>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>这些角色怎么互通</b><span>一句话版</span></div>
      <div class="rows explain">
        ${[
          ["节点", "只连控制台一个对端，allowed-ips 覆盖整个 mesh；不自作聪明切直连，避免 NAT 下抖动。"],
          ["控制台 Hub", "WG 服务端 + 转发中心：ip_forward=1、rp_filter=0、FORWARD ACCEPT、10.88/24 ↔ 10.88/24 MASQUERADE，所以节点之间能互 ping。"],
          ["中继 / Hub Server", "有公网地址的节点；borrow_ready 才下发入口，节点可经它接入。控制台同时是默认 Hub Server。"],
          ["网关", "把自家 LAN（如 192.168.1.0/24）发布进 mesh；其它节点按 allowed-ips 走到网关，再由它 NAT 出去。"],
          ["直连（P2P）", "两端都有可用公网 endpoint 且握手正常时才走；一旦 3 分钟握不上手会自动回落控制台，30 分钟后再试。"],
          ["智能选路", "不是自动乱切：按「直连 → 中继 → 控制台」的固定优先级，配合握手年龄与回落/重试节流，保证确定性。"],
        ].map(([k, v]) => `<div class="row"><span class="cell"><b>${k}</b></span><span class="cell muted" style="white-space:normal">${v}</span></div>`).join("")}
      </div>
    </div>

    <div class="card">
      <div class="card-h"><b>最近事件</b><span>和链路相关的变化</span></div>
      <div class="rows">
        ${ev.map(e => `<div class="row" style="grid-template-columns:120px 90px 1fr">
          <span class="cell dim">${fmtTime(e.at)}</span>
          <span class="cell dim">${esc(e.kind || "")}</span>
          <span class="cell muted" style="white-space:normal">${esc(e.text || e.message || "")}</span>
        </div>`).join("") || `<div class="empty">暂无事件</div>`}
      </div>
    </div>`;

  const pfGo = main.querySelector("#pfGo");
  if (pfGo) pfGo.onclick = () => {
    const f = main.querySelector("#pfFrom").value;
    const t = main.querySelector("#pfTo").value;
    const out = main.querySelector("#pfOut");
    if (f === t) { out.innerHTML = `<div class="empty">两端要选不同的设备</div>`; return; }
    const r = routes.find(x => x.from === f && x.to === t);
    if (!r) { out.innerHTML = `<div class="empty">没有这条路径（可能还没采样到）</div>`; return; }
    out.innerHTML = `
      <div class="rows">
        <div class="row" style="grid-template-columns:70px 1fr"><span class="dim">去程</span><span class="cell chain">${hopChain(r.hops)}</span></div>
        <div class="row" style="grid-template-columns:70px 1fr"><span class="dim">回程</span><span class="cell chain">${hopChain(r.returnHops || [])}</span></div>
        <div class="row" style="grid-template-columns:70px 1fr"><span class="dim">方式</span><span class="cell">${methodTag(r.method)}</span></div>
        <div class="row" style="grid-template-columns:70px 1fr"><span class="dim">原因</span><span class="cell muted" style="white-space:normal">${esc(r.reason || "")}</span></div>
        <div class="row" style="grid-template-columns:70px 1fr"><span class="dim">预计 RTT</span><span class="cell">${r.estMs ? `<b>${r.estMs}ms</b> <span class="dim">（A→控制台 + 控制台→B）</span>` : `<span class="dim">直连，取决于两端网络</span>`}</span></div>
        ${r.estMs && r.estMs > 200 ? `<div class="row" style="grid-template-columns:70px 1fr"><span class="dim">建议</span><span class="cell muted" style="white-space:normal">延迟主要是绕控制台造成的：让两端可直连（公网可达时开 P2P），或把控制台放到离你更近的机房。</span></div>` : ""}
      </div>`;
  };

  main.querySelector('[data-act="refresh"]').onclick = () => renderView();
  clearInterval(S.timer);   // 静默刷新会反复进这个函数，不清会叠加定时器
  S.timer = setInterval(() => { if (S.view === "traffic") renderView(true); }, 8000);
}

async function viewDevices(main) {
  const qs = new URLSearchParams({ filter: S.filter, q: S.q });
  const d = await api("/api/devices?" + qs);
  // 设备页直接给出「为什么离线」的结论，不用翻日志
  const chk = S.backend === "wg" ? await api("/api/wg/check").catch(() => null) : null;
  const neverSeen = (d.devices || []).filter(x => !x.revoked_at && !x.last_seen).length;
  // 只走 HTTP 心跳、隧道没握上手的设备：面板上显示「在线」，实际 mesh 不通
  const httpOnly = (d.devices || []).filter(x => !x.revoked_at && x.online && x.path === "http").length;
  const allDev = (d.devices || []);
  const allRelay = allDev.filter(x => !x.revoked_at).length > 1 && allDev.every(x => x.revoked_at || x.path !== "direct");
  main.innerHTML = `
    <div class="head">
      <div><h1>设备</h1><div class="sub">${d.total} 台 · ${d.online} 在线 · ${d.relay} 台走中继${httpOnly ? ` · <span style="color:var(--warn)">${httpOnly} 台仅 HTTP（隧道未通）</span>` : ""}</div></div>
      <div class="head-actions">
        <input id="q" placeholder="搜索名称 / IP" value="${esc(S.q)}" style="padding:5px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface);width:150px">
        ${S.backend === "wg" ? `<button class="btn" data-act="sync">同步状态</button>` : ""}
        <button class="btn primary" data-act="join">添加设备</button>
      </div>
    </div>
    <div class="head-actions" style="margin-bottom:10px">
      ${[["all", "全部"], ["online", "在线"], ["relay", "中继"], ["offline", "离线"]].map(([k, l]) =>
        `<button class="btn sm ${S.filter === k ? "primary" : ""}" data-filter="${k}">${l}</button>`).join("")}
    </div>
    ${chk && !chk.managed ? `<div class="card" style="margin-bottom:12px;border-color:var(--bad)">
      <b>控制台没有托管 awa0（这就是设备一直离线的直接原因）</b>
      <div class="muted" style="margin-top:6px;font-size:11.5px">
        没有服务端监听 UDP，节点发出的握手包收不到回包，面板读不到 handshake，所以永远显示离线。<br>
        运行身份：uid=${esc(String(chk.uid ?? "?"))} · 接口：${esc(chk.iface || "awa0")}
      </div>
      <div class="code" style="margin-top:8px">cd /opt/awamesh && sed -i '/^    cap_add:/i\    privileged: true' docker-compose.yml && docker compose up -d --force-recreate</div>
      <div class="muted" style="margin-top:6px;font-size:11.5px">改完去「设置」点「检测连通性」，看到「已接管 awa0」再回这一页。</div>
    </div>` : chk && chk.managed && (neverSeen > 0 || httpOnly > 0) ? `<div class="card" style="margin-bottom:12px;border-color:var(--warn)">
      <b>${neverSeen > 0 ? `接口已托管，但 ${neverSeen} 台设备一次握手都没成功` : `${httpOnly} 台设备只有 HTTP 通，隧道没握上手`}</b>
      <div style="margin-top:8px"><button class="btn sm" id="resetHub">全部回到「经控制台」</button></div>
      <div class="muted" style="margin-top:6px;font-size:11.5px">
        控制台这边在 udp ${esc(String(chk.listenPort || "?"))} 上监听，所以问题在「包到不了」：<br>
        ① 云控制台安全列表放行 UDP ${esc(String(chk.listenPort || 51820))}<br>
        ② 实例内执行 <span class="mono">iptables -I INPUT -p udp --dport ${esc(String(chk.listenPort || 51820))} -j ACCEPT</span>
      </div>
    </div>` : ""}
    ${d.total === 0 ? `<div class="card" style="margin-bottom:12px;border-color:var(--info)">
      <b>还没有设备</b><span class="muted"> · 点右上角「添加设备」生成一条授权命令，粘到 OpenWrt / Linux 上以 root 执行即可；四步图解在「设置 → 快速上手」。</span>
    </div>` : ""}
    <div class="devices">
      <div class="row head"><div>设备</div><div>Mesh 地址</div><div>角色</div><div>路径</div><div>出口地址</div><div>最后在线</div><div>操作</div></div>
      <div class="rows">
        ${d.devices.map(x => rowDevice(x)).join("") || `<div class="empty">没有匹配的设备</div>`}
      </div>
    </div>`;
  main.querySelector("#q").oninput = (e) => { S.q = e.target.value; clearTimeout(S._qt); S._qt = setTimeout(renderView, 220); };
  main.querySelectorAll("[data-filter]").forEach(b => b.onclick = () => { S.filter = b.dataset.filter; renderView(); });
  main.querySelector('[data-act="join"]').onclick = openKeyModal;
  const syncBtn2 = main.querySelector('[data-act="sync"]');
  if (syncBtn2) syncBtn2.onclick = openWgSync;
  main.querySelectorAll("[data-dev]").forEach(b => {
    b.onclick = async () => {
      const id = b.dataset.dev;
      const dev = d.devices.find(x => x.id === id);
      if (b.dataset.op === "rename") {
        const name = prompt("新的设备名", dev.name);
        if (!name || name === dev.name) return;
        try { await api(`/api/devices/${encodeURIComponent(id)}/rename`, { method: "POST", body: JSON.stringify({ name }) }); toast("已重命名"); renderView(); }
        catch (e) { toast(e.message, true); }
      }
      if (b.dataset.op === "conf") {
        try {
          const c = await api(`/api/devices/${encodeURIComponent(id)}/config`);
          const st = await api(`/api/devices/${encodeURIComponent(id)}/status`).catch(() => null);
          const warn = c.endpointSet ? "" : "⚠ Endpoint 还没填（设置 → WireGuard 服务端），这份配置导入后连不上。\n\n";
          let head = "";
          if (st) {
            const ago = st.handshakeAgo == null ? "从未握手" : st.handshakeAgo + " 秒前";
            head = [
              `# 实时状态`,
              `# 接口：${st.managed ? "已接管 " + st.iface : "未托管（无 NET_ADMIN）"}`,
              `# 对端：${st.found ? "在接口里" : "不在接口里"} · endpoint：${st.endpoint || "—"}`,
              `# 握手：${ago} · 收 ${st.rx ?? "?"} B / 发 ${st.tx ?? "?"} B · ${st.alive ? "在线" : "离线"}`,
              `# Tailscale：${st.tsIp ? st.tsIp + (st.tsAgo != null ? "（" + st.tsAgo + " 秒前上报）" : "") : "未接入（WireGuard 通了就不会装）"}`,
              `# 回连方式：${dev.via_ts ? "经 Tailscale（适合无公网/不能开端口）" : "直连或经控制台"}`,
              ...(st.hints || []).map(h => "# ! " + h),
              "",
            ].join("\n");
          }
          showCode(`${dev.name} · 状态与配置`, head + "\n" + warn + (c.clientConfig || "该设备没有可用私钥（自助加入的节点私钥在其本机）"));
        } catch (e) { toast(e.message, true); }
        return;
      }
      if (b.dataset.op === "deploy") {
        await openDeploy(dev);
        return;
      }
      if (b.dataset.op === "roles") {
        openRoles(dev);
        return;
      }
      if (b.dataset.op === "publish") {
        openPublish(dev);
        return;
      }
      if (b.dataset.op === "more") {
        openMore(dev);
        return;
      }
      if (b.dataset.op === "del") {
        openDeleteDevice(dev);
        return;
      }
      if (b.dataset.op === "revoke") {
        if (!confirm(`吊销 ${dev.name}？该设备会立即断网，只能重新加入。`)) return;
        try { await api(`/api/devices/${encodeURIComponent(id)}/revoke`, { method: "POST", body: "{}" }); toast("已吊销"); renderView(); }
        catch (e) { toast(e.message, true); }
      }
    };
  });
}



/* ---------------- 设备配置（部署端集中改） ---------------- */
function openEditDevice(dev) {
  const { mask } = openModal(`
    <div class="modal">
      <h3>配置 · ${esc(dev.name)}</h3>
      <div class="sub">这些都在面板改，保存后 60 秒内自动下发到节点（Endpoint 除外，那项要重新部署）</div>
      <label class="dim" style="font-size:11px">设备名</label>
      <input id="eName" value="${esc(dev.name)}" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
      <label class="dim" style="font-size:11px">标签（逗号分隔，方便筛选）</label>
      <input id="eTags" value="${esc((dev.tags || []).join(","))}" placeholder="home, sg" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
      <label class="dim" style="font-size:11px">出口地址（动态 IP 填 DDNS 域名，别填 IP；留空=由节点自报）</label>
      <input id="eEndpoint" value="${esc(dev.endpoint || "")}" placeholder="nas.example.com:51820" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
      <label class="dim" style="font-size:11px">发布的网段（网关角色用，多个网关不能重叠）</label>
      <input id="eRoutes" value="${esc(dev.routes || "")}" placeholder="10.0.0.0/16, 192.168.1.0/24" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
      <label style="display:flex;gap:8px;align-items:center;margin-bottom:6px"><input type="checkbox" id="eP2P" ${dev.p2p !== 0 ? "checked" : ""}> 参与 P2P 直连（关掉则一律经控制台转发）</label>
      <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="EViaTs" ${dev.via_ts ? "checked" : ""}> 经 Tailscale 回连（无公网/不能开端口时）</label>
      <div class="modal-actions">
        <button class="btn" data-act="close">取消</button>
        <button class="btn primary" data-act="save">保存</button>
      </div>
    </div>`);
  const close = () => mask.remove();
  mask.querySelector('[data-act="save"]').onclick = async () => {
    try {
      await api(`/api/devices/${encodeURIComponent(dev.id)}/edit`, {
        method: "POST",
        body: JSON.stringify({
          name: mask.querySelector("#eName").value.trim(),
          tags: mask.querySelector("#eTags").value,
          endpoint: mask.querySelector("#eEndpoint").value.trim(),
          routes: mask.querySelector("#eRoutes").value,
          p2p: mask.querySelector("#eP2P").checked,
          viaTs: mask.querySelector("#EViaTs").checked,
        }),
      });
      close(); toast("已保存（60 秒内生效）"); renderView();
    } catch (e) { toast(e.message, true); }
  };
}


/* ---------------- 连接记录（每 60 秒一条，保留 3 天） ---------------- */
async function openHistory(dev) {
  const { mask } = openModal(`<div class="modal" style="width:min(720px,100%)">
    <h3>连接记录 · ${esc(dev.name)}</h3>
    <div class="sub">上半部分是控制台下发给它的完整对端表；下半部分是每 60 秒的采样（保留 3 天，每台最多 500 条）</div>
    <div id="routeBody"></div>
    <div id="histBody" class="empty">加载中…</div>
    <div class="modal-actions"><button class="btn" data-act="close">关闭</button></div>
  </div>`);

  try {
    const rt = await api(`/api/devices/${encodeURIComponent(dev.id)}/routes`).catch(() => ({ rows: [], p2p: false }));
    const rb = mask.querySelector("#routeBody");
    if (rb) {
      rb.innerHTML = `
        <div class="dim" style="font-size:11px;margin-bottom:6px">
          当前路由表 · P2P ${rt.p2p ? "已开启" : "已关闭"} · ${(rt.rows || []).length} 个对端
        </div>
        <div class="rows" style="margin-bottom:14px">
          <div class="row head" style="grid-template-columns:1.2fr 1.1fr 1.6fr 1.4fr 1fr"><div>对端</div><div>Mesh 地址</div><div>allowed-ips</div><div>endpoint</div><div>路径</div></div>
          ${(rt.rows || []).map(x => `<div class="row" style="grid-template-columns:1.2fr 1.1fr 1.6fr 1.4fr 1fr">
            <div class="cell"><b>${esc(x.name)}</b></div>
            <div class="cell mono" style="font-size:11px">${esc(x.meshIp || "")}</div>
            <div class="cell mono dim" style="font-size:10.5px;white-space:normal">${esc(x.allowed || "")}</div>
            <div class="cell mono dim" style="font-size:11px">${esc(x.endpoint || "-")}</div>
            <div class="cell"><span class="tag ${x.via === "直连" ? "ok" : "warn"}" title="${esc(x.viaNote || "")}">${esc(x.via)}</span></div>
          </div>`).join("") || `<div class="empty">没有其它对端</div>`}
        </div>`;
    }

    const r = await api(`/api/devices/${encodeURIComponent(dev.id)}/history`);
    const rows = (r.samples || []).slice(-80).reverse();
    if (!rows.length) {
      mask.querySelector("#histBody").innerHTML = '<div class="empty">还没有采样数据（服务端每 60 秒采一次，等 1 分钟再看）</div>';
      return;
    }
    const seen = rows.filter(x => x.handshake);
    const lastHs = seen.length ? Math.max(...seen.map(x => x.handshake)) : 0;
    let pktRx = 0, pktTx = 0;
    for (let i = 1; i < rows.length; i++) {
      pktRx += Math.max(0, (rows[i - 1].rx || 0) - (rows[i].rx || 0));
      pktTx += Math.max(0, (rows[i - 1].tx || 0) - (rows[i].tx || 0));
    }
    const paths = {};
    rows.forEach(x => { paths[x.path] = (paths[x.path] || 0) + 1; });
    mask.querySelector("#histBody").innerHTML = `
      <div style="display:flex;gap:16px;font-size:12px;margin-bottom:10px;flex-wrap:wrap">
        <span>最后握手：<b>${lastHs ? fmtTime(lastHs) : "从未"}</b></span>
        <span>采样数：<b>${rows.length}</b></span>
        <span>区间流量：<b>↑${fmtBytes(pktTx)} ↓${fmtBytes(pktRx)}</b></span>
        <span>路径：${Object.entries(paths).map(([k, v]) => `<span class="tag">${k}×${v}</span>`).join(" ")}</span>
      </div>
      <div class="rows" style="max-height:44vh;overflow:auto">
        <div class="row head" style="grid-template-columns:1.1fr 1.6fr 1fr 0.8fr 0.8fr"><div>时间</div><div>endpoint</div><div>路径</div><div>握手</div><div>流量</div></div>
        ${rows.map(x => `<div class="row" style="grid-template-columns:1.1fr 1.6fr 1fr 0.8fr 0.8fr">
          <div class="cell dim" style="font-size:11px">${new Date(x.at * 1000).toLocaleTimeString("zh-CN", { hour12: false })}</div>
          <div class="cell mono dim" style="font-size:11px">${esc(x.endpoint || "-")}</div>
          <div class="cell" style="font-size:11px"><span class="tag ${x.path === "direct" ? "ok" : x.path === "tailscale" ? "info" : "warn"}">${esc(x.path || "-")}</span></div>
          <div class="cell dim" style="font-size:11px">${x.handshake ? fmtTime(x.handshake) : "—"}</div>
          <div class="cell mono dim" style="font-size:11px">${fmtBytes(x.rx)} / ${fmtBytes(x.tx)}</div>
        </div>`).join("")}
      </div>`;
  } catch (e) {
    mask.querySelector("#histBody").innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

/* ---------------- 设备「⋯」更多操作 ---------------- */
function openMore(dev) {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal" style="width:min(420px,100%)">
      <h3>${esc(dev.name)}</h3>
      <div class="sub">${esc(dev.mesh_ip || "")} · ${esc((dev.roles || []).join(" + ") || "节点")}</div>
      <div style="display:grid;gap:8px">
        <button class="btn" data-op="hist">连接记录（3 天）</button>
        <button class="btn" data-op="retry">重试直连</button>
        <button class="btn" data-op="diag">连接诊断</button>
        <button class="btn" data-op="resetEp">重置出口地址</button>
        ${dev.lan_cidr ? `<button class="btn" data-op="gw">${String(dev.roles || "").includes("gateway") ? "撤销内网发布（" + esc(dev.lan_cidr) + "）" : "发布内网网段（" + esc(dev.lan_cidr) + "）"}</button>` : ""}
        <button class="btn" data-op="edit">编辑配置（名字/标签/网段/P2P/TS）</button>
        <button class="btn" data-op="roles">角色与网段</button>
        <button class="btn" data-op="publish">发布服务到域名</button>
        <button class="btn" data-op="rename">改名</button>
        <button class="btn" data-op="uninstall">卸载命令（在这台机器上跑）</button>
        <button class="btn danger" data-op="revoke">吊销（立即断网）</button>
        <button class="btn danger" data-op="del">删除设备</button>
      </div>
      <div class="modal-actions"><button class="btn" data-op="close">关闭</button></div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelectorAll("[data-op]").forEach(b => {
    b.onclick = async () => {
      const op = b.dataset.op;
      if (op === "close") return close();
      if (op === "hist") { close(); return openHistory(dev); }
      if (op === "retry") {
        try {
          const r = await api(`/api/devices/${encodeURIComponent(dev.id)}/p2p-retry`, { method: "POST", body: "{}" });
          close(); toast(`已重试直连（目标 ${r.endpoint}），60 秒后看路径`);
          setTimeout(renderView, 1500);
        } catch (e) { toast(e.message, true); }
        return;
      }
      if (op === "gw") {
        try {
          const on = !String(dev.roles || "").includes("gateway");
          await api(`/api/devices/${encodeURIComponent(dev.id)}/gateway`, { method: "POST", body: JSON.stringify({ enable: on }) });
          close(); toast(on ? "已发布：" + dev.lan_cidr : "已撤销内网发布"); renderView();
        } catch (e) { toast(e.message, true); }
        return;
      }
      if (op === "resetEp") {
        if (!confirm("清掉这台在控制台上的出口地址？\n\n适用于「一直显示 0 接收」的情况：清掉后等它下次上报自己带回来。")) return;
        try { await api(`/api/devices/${encodeURIComponent(dev.id)}/reset-endpoint`, { method: "POST", body: "{}" }); close(); toast("已重置，等 60 秒"); renderView(); }
        catch (e) { toast(e.message, true); }
        return;
      }
      if (op === "diag") {
        try {
          const d2 = await api(`/api/devices/${encodeURIComponent(dev.id)}/diag`);
          mask.querySelector(".modal").insertAdjacentHTML("beforeend", `
            <div class="code block" style="max-height:200px">${esc(
              `P2P：${d2.p2p ? "开启" : "已回落中继"}\n` +
              `控制台学到的地址：${d2.learned || "-"}\n` +
              `对方自报地址：${d2.reported || "-"}${d2.mismatch ? "（不一致，自报可能是代理出口）" : ""}\n` +
              `自动回落计数：${d2.p2pMiss}\n` +
              (d2.lastSample ? `最近采样：${d2.lastSample.endpoint || "-"} · ${d2.lastSample.path} · 握手 ${d2.lastSample.handshake || 0}\n` : "还没有采样\n") +
              `其它节点：\n` + d2.others.map(o => `  ${o.name}  ${o.meshIp}  ${o.endpoint || "无公网"}`).join("\n")
            )}</div>`);
        } catch (e) { toast(e.message, true); }
        return;
      }
      if (op === "edit") { close(); return openEditDevice(dev); }
      if (op === "roles") { close(); return openRoles(dev); }
      if (op === "publish") { close(); return openPublish(dev); }
      if (op === "rename") {
        const name = prompt("新名字", dev.name);
        if (!name) return;
        try { await api(`/api/devices/${encodeURIComponent(dev.id)}/rename`, { method: "POST", body: JSON.stringify({ name }) }); close(); toast("已改名"); renderView(); }
        catch (e) { toast(e.message, true); }
        return;
      }
      if (op === "uninstall") {
        try {
          const r = await api(`/api/devices/${encodeURIComponent(dev.id)}/uninstall`);
          mask.querySelector(".modal").insertAdjacentHTML("beforeend",
            `<div class="dim" style="font-size:11px;margin-top:10px">在那台机器上以 root 执行：</div><div class="code block" style="max-height:180px">${esc(r.command || r.script || "")}</div>`);
        } catch (e) { toast(e.message, true); }
        return;
      }
      if (op === "revoke") {
        if (!confirm(`吊销 ${dev.name}？会立即断网，只能重新加入。`)) return;
        try { await api(`/api/devices/${encodeURIComponent(dev.id)}/revoke`, { method: "POST", body: "{}" }); close(); toast("已吊销"); renderView(); }
        catch (e) { toast(e.message, true); }
        return;
      }
      if (op === "del") { close(); openDeleteDevice(dev); return; }
    };
  });
}

function rowDevice(x) {
  const roles = (x.roles || []).map(r => `<span class="tag ${r === "gateway" || r === "relay" ? "info" : ""}">${{ node: "节点", relay: "中继", gateway: "网关", exit: "出口", hub: "Hub" }[r] || esc(r)}</span>`).join(" ");
  const how = x.revoked_at ? "" :
    x.via_ts ? `<span class="tag info" title="经 Tailscale 回连">TS</span>` :
    x.path === "direct" ? `<span class="tag ok">直连</span>` :
    x.path === "relay" ? `<span class="tag warn">中继</span>` : "";
  const path = x.revoked_at
    ? `<span class="dim">已吊销</span>`
    : x.path === "relay"
      ? `中继 · ${esc(x.relay || "")} ${x.latency_ms ? x.latency_ms + " ms" : ""}`
      : x.path === "direct" ? `直连${x.latency_ms ? " · " + x.latency_ms + " ms" : ""}` : `<span class="dim">—</span>`;
  return `<div class="row ${x.path === "relay" ? "warn" : ""}">
    <div class="cell" style="display:flex;align-items:center;gap:8px">
      <span class="dot ${x.revoked_at ? "bad" : x.online ? "ok" : "off"}"></span>
      <span>
        <b>${esc(x.name)}</b>
        ${x.ts_ip ? `<span class="tag ${x.via_ts ? "info" : (x.ts_at && (Date.now() / 1000 - x.ts_at) < 600 ? "info" : "")}" title="${x.via_ts ? "正在经 Tailscale 回连" : "Tailscale 地址（未启用回连）"}" title="Tailscale 兜底地址${x.ts_at ? " · " + Math.round((Date.now() / 1000 - x.ts_at)) + " 秒前上报" : ""}">TS ${esc(x.ts_ip)}</span>` : ""}
        ${x.tags?.length ? `<div class="dim" style="font-size:11px">${esc(x.tags.join(" · "))}</div>` : ""}
      </span>
    </div>
    <div class="cell mono muted">${esc(x.mesh_ip || "—")}</div>
    <div class="cell">${roles || `<span class="tag">节点</span>`} ${how}</div>
    <div class="cell" style="font-size:12px">${path}</div>
    <div class="cell mono dim" style="font-size:11px" title="自报：${esc(x.reported_endpoint || "-")}｜控制台实际看到：${esc(x.endpoint || "-")}${x.endpointMismatch ? "（不一致：自报地址可能是代理出口，实际以控制台看到的为准）" : ""}">${x.reported_endpoint ? esc(x.reported_endpoint) + (x.endpointMismatch ? " ⚠" : "") : `<span class="tag">经控制台</span>`}</div>
    <div class="cell dim" style="font-size:12px">${x.online ? fmtTime(x.last_seen) : x.last_seen ? fmtTime(x.last_seen) : "—"}</div>
    <div style="display:flex;gap:5px;justify-content:flex-end">
      <button class="btn sm primary" data-dev="${esc(x.id)}" data-op="deploy" title="生成接入命令">部署</button>
      <button class="btn sm" data-dev="${esc(x.id)}" data-op="conf" title="查看状态与配置">配置</button>
      <button class="btn sm" data-dev="${esc(x.id)}" data-op="more" title="更多操作">⋯</button>
    </div>
  </div>`;
}

/* ---------------- 中继 ---------------- */
async function viewRelays(main) {
  const d = await api("/api/relays");
  const devs = await api("/api/devices").catch(() => ({ devices: [] }));
  S.data.relays = d;
  main.innerHTML = `
    <div class="head">
      <div><h1>中继节点</h1><div class="sub">${d.relays.filter(r => r.enabled).length} 个已启用（含内置中转 ${d.relays.filter(r => r.kind === "builtin").length}）· DERP 端口 ${d.relayPort}</div></div>
      <div class="head-actions">
        <button class="btn" data-act="map">中继地图</button>
        <button class="btn" data-act="gc">清理悬空规则</button>
        <button class="btn" data-act="refresh">刷新</button>
        <button class="btn primary" data-act="add">添加中继</button>
      </div>
    </div>
    ${d.relays.length === 0 ? `<div class="card" style="margin-bottom:14px"><b>还没有中继</b><span class="muted"> · 点右上角「添加中继」，填一台 VPS 的地址和端口即可；随后用「接入命令」在那台机器上装 derper。</span></div>` : ""}
    <div class="grid c2e">
      ${d.relays.map(r => `
        <div class="card">
          <div class="card-h">
            <b style="display:flex;align-items:center;gap:7px">
              <span class="dot ${!r.enabled ? "off" : r.state === "online" ? "ok" : r.state === "offline" ? "bad" : "warn"}"></span>${esc(r.device_id ? r.name.replace(/\s*·\s*中继$/, "") : r.region + " · " + r.name.split("·").pop().trim())}
            </b>
            ${r.kind === "builtin" ? `<span class="tag info">内置</span>` : r.visibility === "private" ? `<span class="tag info">仅内网</span>` : `<span class="tag">公网</span>`}
          </div>
          ${r.device_id ? `<span class="tag info">设备兼任</span>` : ""}
          <div class="mono muted" style="font-size:12px;margin-bottom:8px">${r.kind === "builtin" ? "控制台自身的 WireGuard 转发（无需部署）" : esc(r.addr) + ":" + r.port}</div>
          ${r.kind === "builtin" ? "" : `<div class="dim" style="font-size:11px;margin-bottom:8px">删除或「从地图摘除」后，那台机器 60 秒内自动卸载 derper</div>`}
          ${r.device_id && r.state !== "online" ? `<div class="dim" style="font-size:11px;margin-bottom:8px;color:var(--warn)">这条来自设备角色，还差一步：在那台设备上执行「接入命令」安装 derper</div>` : ""}
          <div style="display:flex;justify-content:space-between;font-size:12px" class="muted">
            <span>本月 ${fmtGb(r.used_gb)}${r.quota_gb ? " / " + fmtGb(r.quota_gb) : ""}</span>
            <span>${r.state === "online" ? "在线" : r.state === "offline" ? "不可达" : "未验证"}</span>
          </div>
          <div class="bar" style="margin:6px 0 8px"><i style="width:${r.quota_gb ? Math.min(100, Math.round(r.used_gb / r.quota_gb * 100)) : 5}%"></i></div>
          ${(() => {
            const name = (r.name || "").split("·").pop().trim();
            const users = (devs.devices || []).filter(x => !x.revoked_at && x.path === "relay" && (String(x.relay || "").includes(name) || String(x.relay || "").includes(r.region)));
            return users.length
              ? `<div class="dim" style="font-size:11px;margin-bottom:8px">正在走这个中继：${users.map(u => `<span class="tag">${esc(u.name)}</span>`).join(" ")}</div>`
              : `<div class="dim" style="font-size:11px;margin-bottom:8px">暂无设备走这个中继</div>`;
          })()}
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn sm" data-relay="${esc(r.id)}" data-op="toggle">${r.enabled ? "从地图摘除" : "启用"}</button>
            <button class="btn sm" data-relay="${esc(r.id)}" data-op="vis">${r.visibility === "private" ? "改为公网" : "改为仅内网"}</button>
            ${r.kind === "builtin" ? "" : `<button class="btn sm primary" data-relay="${esc(r.id)}" data-op="onboard">一键接入</button>
            <button class="btn sm danger" data-relay="${esc(r.id)}" data-op="del">删除</button>`}
          </div>
        </div>`).join("")}
    </div>`;
  main.querySelector('[data-act="refresh"]').onclick = async () => {
    try { await api("/api/relays/probe", { method: "POST", body: "{}" }); toast("已重新探测"); }
    catch (e) { toast(e.message, true); }
    renderView();
  };
  main.querySelector('[data-act="map"]').onclick = async () => {
    try {
      const m = await api("/api/relays/map");
      showCode("中继地图（headscale derp.yaml）", m.yaml, `${m.count} 个中继已写入地图`);
    } catch (e) { toast(e.message, true); }
  };
  main.querySelector('[data-act="add"]').onclick = openAddRelay;
  const rh = main.querySelector("#resetHub");
  if (rh) rh.onclick = async () => {
    try { const r = await api("/api/mesh/reset-hub", { method: "POST", body: "{}" }); toast(`已重置 ${r.cleared} 台设备，60 秒内生效`); renderView(); }
    catch (e) { toast(e.message, true); }
  };

  main.querySelectorAll("[data-relay]").forEach(b => {
    b.onclick = async () => {
      const r = d.relays.find(x => x.id === b.dataset.relay);
      try {
        if (b.dataset.op === "more") {
        openMore(dev);
        return;
      }
      if (b.dataset.op === "del") {
          if (!confirm(`删除中继 ${r.name}？\n\n控制台记录会删掉；如果那台机器是用「接入命令」装的，derper 容器和 systemd 会在 60 秒内自动卸载。`)) return;
          await api(`/api/relays/${encodeURIComponent(r.id)}/delete`, { method: "POST", body: "{}" });
          toast("已删除");
          renderView();
          return;
        }
        if (b.dataset.op === "borrow") {
          const bg = await api(`/api/relays/${encodeURIComponent(r.id)}/wg-borrow`, { method: "POST", body: "{}" });
          const { mask } = openModal(`<div class="modal" style="width:min(760px,100%)">
            <h3>把 WG 入口借到 ${esc(bg.relay)}</h3>
            <div class="sub">控制台没有公网 IP 时，用这台有公网的机器转发 UDP 51820；节点最终连 ${esc(bg.endpoint)}</div>
            <div class="dim" style="font-size:11px;margin-top:8px">① 在中继机上执行</div>
            <div class="code block" style="max-height:170px">${esc(bg.frps)}</div>
            <div class="dim" style="font-size:11px;margin-top:8px">② 在控制台这台机器上执行</div>
            <div class="code block" style="max-height:170px">${esc(bg.frpc)}</div>
            <div class="dim" style="font-size:11px;margin-top:8px">${esc(bg.next)}</div>
            <div class="modal-actions">
              <button class="btn primary" data-act="autoFrps">一键在中继机上安装 frps</button>
              <button class="btn" data-act="close">关闭</button>
            </div>
            <div id="frpsOut" class="dim" style="font-size:11px;margin-top:8px"></div>
          </div>`);
          const btn = mask.querySelector('[data-act="autoFrps"]');
          btn.onclick = async () => {
            const outEl = mask.querySelector("#frpsOut");
            try {
              const r2 = await api(`/api/relays/${encodeURIComponent(r.id)}/wg-borrow`, { method: "POST", body: JSON.stringify({ autoInstall: true, port: 51821 }) });
              if (!r2.task) { outEl.textContent = "这台中继不是设备兼任的，没法远程安装 —— 手动执行上面第 ① 段命令"; return; }
              outEl.textContent = `已下发到 ${r2.task.device}，等待执行…`;
              for (let i = 0; i < 40; i++) {
                await new Promise(x => setTimeout(x, 3000));
                const st = await api(`/api/tasks/${encodeURIComponent(r2.task.id)}`);
                if (st.status === "done") { outEl.textContent = "执行结果：\n" + (st.output || "(无输出)"); return; }
                outEl.textContent = `已下发到 ${r2.task.device}，等待执行…（${i * 3 + 3}s）`;
              }
              outEl.textContent = "还没回结果，稍后刷新再看";
            } catch (e) { outEl.textContent = e.message; }
          };
          return;
        }
        if (b.dataset.op === "onboard") {
          const on = await api(`/api/relays/${encodeURIComponent(r.id)}/onboard`, { method: "POST", body: "{}" });
          const { mask } = openModal(`<div class="modal" style="width:min(820px,100%)">
            <h3>一键接入 · ${esc(on.relay)}</h3>
            <div class="sub">这一步同时完成两件事：① 生成 DERP 接入命令 ② 把这台配成 WG 入口（${esc(on.endpoint)}）</div>

            <div class="dim" style="font-size:11px;margin-top:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              ① DERP 接入命令（复制到那台机器执行，旧命令已失效）
              <button class="btn sm" data-act="copycmd">复制</button>
            </div>
            <div class="code block" style="max-height:150px">${esc(on.command || "")}</div>

            <div class="dim" style="font-size:11px;margin-top:10px">② WG 入口</div>
            <div class="muted" style="font-size:12px">
              入口地址：<span class="mono">${esc(on.endpoint)}</span><br>
              中继侧 frps：${on.task ? "已下发任务到 " + esc(on.task.device) + "，60 秒内自动安装" : "这台不是设备兼任，请手动执行 frps（见下方命令）"}<br>
              控制台侧 frpc：${on.client && on.client.running ? "已启动 ✅"
                : on.client && on.client.pending ? "后台启动中，几秒后去「设置 → 反向接入」看日志"
                : "未启动：" + esc((on.client && on.client.error) || "未知")}
            </div>
            <div class="dim" style="font-size:11px;margin-top:10px">③ 然后把 Endpoint 改成 <span class="mono">${esc(on.endpoint)}</span>（设置 → WireGuard 服务端），节点同步一次即可</div>
            <div class="modal-actions">
              <button class="btn" data-act="copycmd2">复制接入命令</button>
              <button class="btn primary" data-act="close">关闭</button>
            </div>
          </div>`);
          const copyCmd = async () => {
            if (!on.command) { toast("命令为空，先点「一键接入」重新生成", true); return; }
            const ok = await copyToClipboard(on.command);
            toast(ok ? "接入命令已复制，去那台机器以 root 执行" : "复制失败：点一下命令框会全选，按 Ctrl+C", !ok);
          };
          mask.querySelectorAll('[data-act="copycmd"],[data-act="copycmd2"]').forEach(x => { x.onclick = copyCmd; });
          return;
        }
        if (b.dataset.op === "cmd") {
          const d2 = await api(`/api/relays/${encodeURIComponent(r.id)}/command`);
          showCode(`中继接入命令 · ${r.region}`, d2.script, "在目标机器上以 root 执行");
          return;
        }
        if (b.dataset.op === "toggle") {
          await api(`/api/relays/${encodeURIComponent(r.id)}/toggle`, { method: "POST", body: JSON.stringify({ enabled: !r.enabled }) });
          toast(r.enabled ? "已从地图摘除" : "已启用");
        } else {
          await api(`/api/relays/${encodeURIComponent(r.id)}/visibility`, { method: "POST", body: JSON.stringify({ visibility: r.visibility === "private" ? "public" : "private" }) });
          toast("可见性已更新");
        }
        renderView();
      } catch (e) { toast(e.message, true); }
    };
  });
}

/* ---------------- 隧道 ---------------- */
async function viewTunnels(main) {
  const d = await api("/api/tunnels");
  S.data.tunnels = d;
  main.innerHTML = `
    <div class="head">
      <div><h1>Cloudflare 隧道</h1><div class="sub">${d.tunnels.length} 个域名 · ${d.cfEnabled ? "已配置 API Token" : "未配置 API Token（仅本地数据）"}</div></div>
      <div class="head-actions">
        <button class="btn" data-act="sync" ${d.cfEnabled ? "" : "disabled title='未配置 AWA_CF_TOKEN'"}>从 Cloudflare 同步</button>
        <button class="btn" data-act="gc">清理悬空规则</button>
        <button class="btn" data-act="refresh">刷新</button>
        <button class="btn primary" data-act="add">添加隧道</button>
      </div>
    </div>


    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>隧道</b><span>${esc(d.tunnelName || "awamesh")}</span></div>
      <p class="dim" style="font-size:11px;margin:0">
        发布一律写入这条隧道。要换隧道请到「设置 → 对外地址」，那里是唯一入口。
      </p>
      <div style="margin-top:8px"><button class="btn" id="tunGoto">去设置</button></div>
    </div>
    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>隧道连接器</b><span id="cfcState">读取中…</span></div>
      <p class="dim" style="font-size:11px;margin:0 0 8px">
        cloudflared 直接跑在 awamesh 容器里，天然能看到 10.88.0.0/24，不用另起容器、不用 --network 参数。
      </p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <input id="cfcToken" placeholder="粘这里：隧道 token（发布弹层给的那串 eyJ…）" style="flex:1;min-width:260px;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text)">
        <button class="btn primary" id="cfcStart">启动</button>
        <button class="btn" id="cfcStop">停止</button>
      </div>
      <div id="cfcLog" class="code" style="margin-top:8px;max-height:150px;overflow:auto"></div>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>frp 服务端</b><span id="frpState">读取中…</span></div>
      <p class="dim" style="font-size:11px;margin:0 0 8px">
        给「没有公网 / 不能开端口 / 跑不了 WireGuard」的设备用：设备上跑 frpc，把它的端口借这台机器暴露出来，
        控制台学到的地址就会变成这台 VPS，mesh 直接通。普通路由器只要能跑 frpc 就行。
      </p>
      <div style="display:grid;grid-template-columns:0.8fr 1fr 1.4fr;gap:10px">
        <div><label class="dim" style="font-size:11px">bind 端口</label>
          <input id="frpPort" value="7000" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0;color:var(--text)"></div>
        <div><label class="dim" style="font-size:11px">允许端口段</label>
          <div style="display:flex;gap:6px;align-items:center;margin:4px 0">
            <input id="frpFrom" value="51820" style="width:100%;padding:7px 8px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text)">
            <span class="dim">-</span>
            <input id="frpTo" value="51900" style="width:100%;padding:7px 8px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text)">
          </div></div>
        <div><label class="dim" style="font-size:11px">auth token（留空自动生成）</label>
          <input id="frpToken" placeholder="留空自动生成" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0;color:var(--text)"></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn primary" id="frpStart">启动</button>
        <button class="btn" id="frpStop">停止</button>
        <button class="btn" id="frpCfg">设备侧 frpc.toml</button>
      </div>
      <div id="frpOut" class="dim" style="font-size:11px;margin-top:8px"></div>
      <div id="frpLog" class="code block" style="margin-top:8px;max-height:130px"></div>
    </div>
    ${d.cfEnabled ? "" : `<div class="card" style="margin-bottom:12px;border-color:var(--info)">
      <b>还没连接 Cloudflare</b>
      <span class="muted"> · 去「设置 → Cloudflare」填 Token（和 Account ID），点「保存」再「测试连接」，然后回这一页点右上「刷新」。</span>
      <div style="margin-top:8px"><button class="btn" data-act="goSettings">去设置填写</button></div>
    </div>`}
    <div class="card">
      <div class="rows">
        <div class="row head" style="grid-template-columns:2fr 1.4fr 0.8fr 0.8fr 0.6fr"><div>域名</div><div>后端</div><div>状态</div><div>检查</div><div></div></div>
        ${d.tunnels.map(t => `
          <div class="row" style="grid-template-columns:2fr 1.4fr 0.8fr 0.8fr 0.6fr">
            <div class="cell"><b>${esc(t.hostname)}</b> ${t.source === "awamesh" ? '<span class="tag info" title="由 awamesh 发布（ingress 写的是 mesh 地址）">部署端</span>' : '<span class="tag" title="你在 Cloudflare 后台手动配置的，awamesh 只读">CF 手动</span>'}</div>
            <div class="cell mono muted">${esc(t.backend)}</div>
            <div class="cell" style="font-size:12px">${t.source !== "awamesh"
              ? `<span class="tag" title="这条由别的机器/后台手工维护，面板不替它探活">外部隧道</span>`
              : `<span class="dot ${t.health === "ok" ? "ok" : t.health === "down" ? "bad" : "warn"}"></span> ${t.health === "ok" ? "正常" : t.health === "down" ? "后端不通" : "待检查"}`}</div>
            <div class="cell dim" style="font-size:12px">${t.source !== "awamesh" ? "—" : fmtTime(t.last_check)}</div>
            <div style="text-align:right">${t.source === "awamesh"
              ? `<button class="btn sm danger" data-tun="${esc(t.id)}">删除</button>`
              : `<button class="btn sm" disabled title="手动在 Cloudflare 建的：请到 CF 后台修改，面板不改动它">只读</button>`}</div>
          </div>`).join("") || `<div class="empty">还没有隧道，点右上角「添加隧道」</div>`}
      </div>
      <p class="dim" style="font-size:11px;margin:12px 0 0">v0.1 为只读同步；把 ingress 改指 mesh 地址与回滚在 v0.2 提供。</p>
    </div>`;
  main.querySelector('[data-act="refresh"]').onclick = renderView;
  main.querySelector('[data-act="add"]').onclick = openAddTunnel;
  const go = main.querySelector('[data-act="goSettings"]');
  if (go) go.onclick = () => { S.view = "settings"; render(); };
  main.querySelectorAll("[data-tun]").forEach(b => {
    b.onclick = async () => {
      if (!confirm("从面板移除这条记录？（会同时把该域名的 ingress 从 awamesh 隧道里删掉）")) return;
      const r = await api(`/api/tunnels/${encodeURIComponent(b.dataset.tun)}/delete`, { method: "POST", body: "{}" });
      toast(r.dnsRemoved ? "已删除（ingress + DNS 都已清理）" : "已删除（DNS 未找到，可能需手动清理）");
      renderView();
    };
  });


  const tunGoto = main.querySelector("#tunGoto");
  if (tunGoto) tunGoto.onclick = () => { S.view = "settings"; renderView(); };

  const frpRefresh = async () => {
    const st = await api("/api/frp").catch(() => null);
    const el = main.querySelector("#frpState");
    if (!st || !el) return;
    el.innerHTML = st.running
      ? `<span style="color:var(--ok)">运行中 · :${st.port}</span>`
      : '<span class="dim">未运行</span>';
    main.querySelector("#frpPort").value = st.port || 7000;
    main.querySelector("#frpFrom").value = st.rangeStart || 51820;
    main.querySelector("#frpTo").value = st.rangeEnd || 51900;
    main.querySelector("#frpLog").textContent = (st.lines || []).join("\n") || "（暂无日志）";
  };
  frpRefresh();
  main.querySelector("#frpStart").onclick = async () => {
    const out = main.querySelector("#frpOut");
    out.textContent = "启动中…";
    try {
      const r = await api("/api/frp", { method: "POST", body: JSON.stringify({
        action: "start",
        port: Number(main.querySelector("#frpPort").value),
        token: main.querySelector("#frpToken").value.trim(),
        rangeStart: Number(main.querySelector("#frpFrom").value),
        rangeEnd: Number(main.querySelector("#frpTo").value),
      })});
      if (r.error) { out.innerHTML = `<span style="color:var(--bad)">${esc(r.error)}</span>`; return; }
      out.innerHTML = `已启动 · bind <b>${r.port}</b> · 允许端口 ${r.rangeStart}-${r.rangeEnd}`;
      setTimeout(frpRefresh, 1500);
    } catch (e) { out.textContent = e.message; }
  };
  main.querySelector("#frpStop").onclick = async () => {
    await api("/api/frp", { method: "POST", body: JSON.stringify({ action: "stop" }) }).catch(() => {});
    toast("已停止"); frpRefresh();
  };
  main.querySelector("#frpCfg").onclick = async () => {
    try {
      const r = await api("/api/frp/client");
      showCode("设备侧 frpc.toml", r.config, `放到设备的 /etc/frp/frpc.toml，然后 frpc -c /etc/frp/frpc.toml（服务器：${r.host}）`);
    } catch (e) { toast(e.message, true); }
  };
  const cfcRefresh = async () => {
    const st = await api("/api/tunnel/connector").catch(() => null);
    const el = main.querySelector("#cfcState");
    if (!st || !el) return;
    el.innerHTML = st.running
      ? (st.connected ? '<span style="color:var(--ok)">已连接</span>' : '<span style="color:var(--warn)">已启动，等待连接</span>')
      : '<span class="dim">未运行</span>';
    main.querySelector("#cfcLog").textContent = (st.lines || []).join("\n") || "（暂无日志）";
  };
  cfcRefresh();
  main.querySelector("#cfcStart").onclick = async () => {
    try {
      await api("/api/tunnel/connector", { method: "POST", body: JSON.stringify({ action: "start", token: main.querySelector("#cfcToken").value.trim() }) });
      toast("连接器启动中…");
      setTimeout(cfcRefresh, 2500);
    } catch (e) { toast(e.message, true); }
  };
  main.querySelector("#cfcStop").onclick = async () => {
    try { await api("/api/tunnel/connector", { method: "POST", body: JSON.stringify({ action: "stop" }) }); toast("已停止"); cfcRefresh(); }
    catch (e) { toast(e.message, true); }
  };
  const syncBtn = main.querySelector('[data-act="sync"]');
  if (syncBtn) syncBtn.onclick = async () => {
    syncBtn.disabled = true;
    syncBtn.textContent = "同步中…";
    try {
      const r = await api("/api/tunnels/sync", { method: "POST", body: "{}" });
      toast(`已同步 ${r.count} 条记录`);
      renderView();
    } catch (e) {
      toast(e.message, true);
      syncBtn.disabled = false;
      syncBtn.textContent = "从 Cloudflare 同步";
    }
  };
}

/* ---------------- 事件 ---------------- */
async function viewEvents(main) {
  const d = await api("/api/events?limit=80");
  main.innerHTML = `
    <div class="head"><div><h1>事件</h1><div class="sub">最近 ${d.events.length} 条</div></div>
      <div class="head-actions"><button class="btn" data-act="refresh">刷新</button></div></div>
    <div class="card events">
      <div class="row head"><div>时间</div><div>内容</div><div>类型</div></div>
      <div class="rows">
        ${d.events.map(e => `<div class="row">
          <div class="cell dim" style="font-size:12px">${new Date(e.created_at * 1000).toLocaleString("zh-CN", { hour12: false })}</div>
          <div class="cell">${esc(e.message)}</div>
          <div class="cell"><span class="tag">${esc(e.type)}</span></div>
        </div>`).join("") || `<div class="empty">暂无事件</div>`}
      </div>
    </div>`;
  // 进页面自动探活一次：把「待检查」变成真实的后端连通性
  (async () => {
    try {
      await api("/api/tunnels/probe", { method: "POST", body: "{}" });
      const again = await api("/api/tunnels");
      const rows = main.querySelectorAll(".rows .row:not(.head)");
      (again.tunnels || []).forEach((t, i) => {
        const cell = rows[i] && rows[i].children[2];
        if (!cell) return;
        cell.innerHTML = `<span class="dot ${t.health === "ok" ? "ok" : t.health === "down" ? "bad" : "warn"}"></span> ${t.health === "ok" ? "正常" : t.health === "down" ? "后端不通" : "待检查"}`;
      });
    } catch { /* 探活失败不打扰 */ }
  })();

  const gcBtn = main.querySelector('[data-act="gc"]');
  if (gcBtn) gcBtn.onclick = async () => {
    try {
      const r = await api("/api/tunnels/gc", { method: "POST", body: "{}" });
      toast(r.dropped && r.dropped.length ? `已清理：${r.dropped.join(", ")}` : "没有悬空规则");
      renderView();
    } catch (e) { toast(e.message, true); }
  };
  main.querySelector('[data-act="refresh"]').onclick = renderView;
}


/** 设置页顶部的「快速上手」：按当前状态给下一步，命令可复制 */
function guideCard(s, wg, cf) {
  const hasEndpoint = !!(wg && wg.endpoint);
  const managed = !!(s.wgManaged);
  const peers = s.wgPeers || 0;
  const dot = (ok) => `<span class="dot ${ok ? "ok" : "warn"}"></span>`;
  const cmd = `curl -fsSL '${location.origin}/dp/<设备的一键部署凭据>' | sh -s -- --iface awa0`;
  return `
  <div class="card" style="grid-column:1/-1">
    <div class="card-h"><b>快速上手</b><span>照着四步走，受控端只需要跑一条命令</span></div>
    <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px">
      <div style="padding:10px;border-radius:8px;background:var(--surface-2)">
        <div style="display:flex;align-items:center;gap:6px;font-weight:500">${dot(hasEndpoint)} 1. 填 Endpoint</div>
        <div class="dim" style="font-size:11px;margin-top:4px">右边「WireGuard 服务端」填这台机器的公网地址:51820，并在云厂商安全组放行 UDP 51820</div>
      </div>
      <div style="padding:10px;border-radius:8px;background:var(--surface-2)">
        <div style="display:flex;align-items:center;gap:6px;font-weight:500">${dot(managed)} 2. 确认已托管</div>
        <div class="dim" style="font-size:11px;margin-top:4px">${managed ? "已接管 " + esc(s.wgIface) + "，共 " + peers + " 个对端" : "未托管：容器缺 NET_ADMIN，或内核没有 wireguard 模块（见上方运行信息）"}</div>
      </div>
      <div style="padding:10px;border-radius:8px;background:var(--surface-2)">
        <div style="display:flex;align-items:center;gap:6px;font-weight:500">${dot(peers > 0)} 3. 添加设备</div>
        <div class="dim" style="font-size:11px;margin-top:4px">去「设备」加一台，点那一行的「一键部署」拿命令；节点上跑完就上线</div>
      </div>
      <div style="padding:10px;border-radius:8px;background:var(--surface-2)">
        <div style="display:flex;align-items:center;gap:6px;font-weight:500">${dot(cf.tokenSet)} 4. 接 Cloudflare（可选）</div>
        <div class="dim" style="font-size:11px;margin-top:4px">${cf.tokenSet ? "已配置 Token" : "填只读 Token 后，隧道页能同步真实 ingress"}</div>
      </div>
    </div>
    <div style="margin-top:12px">
      <div class="dim" style="font-size:11px">受控端（OpenWrt / Linux，root）要执行的命令长这样（每台一个凭据，点「一键部署」自动生成）：</div>
      <div class="code">${esc(cmd)}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn sm" id="copyJoin">复制示例命令</button>
        <button class="btn sm" id="goDevices">去添加设备</button>
        <button class="btn sm" id="goRelays">去加中继</button>
        <button class="btn sm" id="goTunnels">去加隧道</button>
      </div>
    </div>
  </div>`;
}

/** 可折叠的获取指引：标题 + 步骤 + 直链 */
function guideBox({ title, steps, notes = [], href, hrefText }) {
  return `
    <details class="guide">
      <summary>${esc(title)}</summary>
      <ol>${steps.map(x => `<li>${x}</li>`).join("")}</ol>
      ${notes.map(x => `<p class="g-note">${x}</p>`).join("")}
      ${href ? `<p class="g-note"><a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(hrefText || href)} ↗</a></p>` : ""}
    </details>`;
}


/* ---------------- 发布服务（独立页：可跨设备选目标做负载/主备） ---------------- */

/** 分页渲染结果芯片：超过 perPage 条就显示上一页/下一页 */
function renderChips(el, items, onClick, perPage = 30) {
  if (!items.length) { el.innerHTML = '<span class="dim">没有结果</span>'; return; }
  let page = 0;
  const pages = Math.ceil(items.length / perPage);
  const draw = () => {
    const slice = items.slice(page * perPage, (page + 1) * perPage);
    el.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;gap:5px">${slice.map((x, i) =>
        `<button class="btn sm" data-idx="${page * perPage + i}">${esc(x.label || x)}</button>`).join("")}</div>
      ${pages > 1 ? `<div style="display:flex;gap:8px;align-items:center;margin-top:6px;font-size:11px">
        <button class="btn sm" data-pg="-1" ${page === 0 ? "disabled" : ""}>上一页</button>
        <span class="dim">第 ${page + 1} / ${pages} 页 · 共 ${items.length} 个</span>
        <button class="btn sm" data-pg="1" ${page === pages - 1 ? "disabled" : ""}>下一页</button>
      </div>` : `<div class="dim" style="font-size:11px;margin-top:4px">共 ${items.length} 个</div>`}`;
    el.querySelectorAll("[data-idx]").forEach(b => { b.onclick = () => onClick(items[Number(b.dataset.idx)]); });
    el.querySelectorAll("[data-pg]").forEach(b => {
      b.onclick = () => { page = Math.max(0, Math.min(pages - 1, page + Number(b.dataset.pg))); draw(); };
    });
  };
  draw();
}


/** 全端口扫描：后台任务 + 轮询，避免反代 60~100 秒超时（504） */
async function fullScan(el, host, onDone) {
  if (el) el.textContent = `全端口扫描 ${host}（1-65535）…`;
  try {
    const job = await api("/api/scan-full", { method: "POST", body: JSON.stringify({ host }) });
    for (let i = 0; i < 90; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const st = await api(`/api/scan-full?id=${encodeURIComponent(job.id)}`);
      if (st.state === "done") { onDone(st.open || [], st); return; }
      if (st.state === "error") { if (el) el.textContent = st.error || "扫描失败"; return; }
      if (el) el.textContent = `全端口扫描 ${host} 进行中…（${i * 2 + 2}s）`;
    }
    if (el) el.textContent = "扫描超时，请改用「扫整个内网」";
  } catch (e) { if (el) el.textContent = e.message; }
}

async function viewPublishPage(main) {
  const [devs, zones, tun, sn2] = await Promise.all([
    api("/api/devices").catch(() => ({ devices: [] })),
    api("/api/cf/zones").catch(() => ({ zones: [], hint: "" })),
    api("/api/tunnels").catch(() => ({ tunnels: [], cfEnabled: false })),
    api("/api/subnets").catch(() => ({ subnets: [] })),
  ]);
  const ownerName = (cidr) => (sn2.subnets || []).find(x => x.cidr === cidr)?.ownerName || "";
  const list = (devs.devices || []).filter(d => !d.revoked_at);
  const svc = (tun.tunnels || []).filter(t => t.source === "awamesh");

  main.innerHTML = `
    <div class="topbar">
      <div><h1>发布服务</h1><div class="sub">目标可以是不同设备上的端口 —— 勾几台就是几台，做负载或主备</div></div>
      <div class="head-actions"><button class="btn" data-act="gotoTun">隧道与连接器</button></div>
    </div>

    ${!tun.cfEnabled ? `
      <div class="card" style="margin-bottom:12px;border-color:var(--info)">
        <b>还没有配置 Cloudflare</b>
        <div class="dim" style="font-size:11.5px;margin-top:4px">
          发布服务需要 Cloudflare API Token（Zone:DNS:Edit + Account:Cloudflare Tunnel:Edit），还要一个域名。
        </div>
        <div style="margin-top:8px;display:flex;gap:8px">
          <button class="btn primary" data-act="goCf">去设置 Cloudflare</button>
          <button class="btn" data-act="goCfHelp">需要哪些权限？</button>
        </div>
      </div>` : ""}
    <div class="card" style="margin-bottom:12px">
      <label class="dim" style="font-size:11px">选目标（「优先」里直接选 主 / 备1 / 备2；地址可改成该设备内网的 IP，比如 10.0.0.109）</label>
      <div class="rows" style="margin:6px 0 10px">
        <div class="row head" style="grid-template-columns:0.9fr 1.2fr 1.3fr 0.6fr"><div>优先</div><div>设备</div><div>地址（默认 mesh IP）</div><div>端口</div></div>
        ${list.map((d, i) => `
          <div class="row" style="grid-template-columns:0.9fr 1.2fr 1.3fr 0.6fr">
            <div class="cell">
              <select class="pvPri" data-i="${i}" style="width:100%;padding:4px 6px;border-radius:6px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text);font-size:11.5px">
                <option value="">不参与</option>
                ${list.map((_, k) => `<option value="${k}">${k === 0 ? "主" : "备" + k}</option>`).join("")}
              </select>
            </div>
            <div class="cell"><b>${esc(d.name)}</b> <span class="dim mono" style="font-size:11px">${esc(d.mesh_ip || "")}</span></div>
            <div class="cell"><input class="pvIp" data-i="${i}" list="pvSuggest" value="${esc(d.mesh_ip || "")}" style="width:100%;padding:4px 8px;border-radius:6px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text);font-family:var(--mono);font-size:11.5px"></div>
            <div class="cell"><input class="pvPort" data-i="${i}" placeholder="8000" style="width:100%;padding:4px 8px;border-radius:6px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text);font-size:11.5px"></div>
          </div>`).join("") || `<div class="empty">还没有设备</div>`}
      </div>

      <label class="dim" style="font-size:11px">额外目标（每行一个，可选）</label>
      <textarea id="pvExtra" rows="2" placeholder="10.0.0.109:8000" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0;color:var(--text);font-family:var(--mono);font-size:12px"></textarea>

      <div style="display:grid;grid-template-columns:1.4fr 1fr;gap:10px;margin-top:8px">
        <div><label class="dim" style="font-size:11px">根域名</label>
          <select id="pvZone" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0;color:var(--text)">
            ${(zones.zones || []).map(z => `<option value="${esc(z.name)}">${esc(z.name)}</option>`).join("") || `<option value="">${esc(zones.hint || "读不到域名")}</option>`}
          </select></div>
        <div><label class="dim" style="font-size:11px">子域名</label>
          <input id="pvSub" placeholder="nas" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
      </div>

      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:4px">
        <label class="dim" style="font-size:11px;display:flex;gap:6px;align-items:center">策略
          <select id="pvMode" style="padding:4px 8px;border-radius:6px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text)">
            <option value="lb">负载均衡（轮询）</option>
            <option value="standby">主备（挂了自动切）</option>
          </select>
        </label>
        <span class="mono dim" id="pvPreview" style="font-size:11px"></span>
      </div>

      <div style="display:flex;gap:8px;margin-top:10px">
        <button class="btn primary" id="pvGo">发布到 Cloudflare</button>
        <button class="btn" id="pvProbe">探活所有服务</button>
        <button class="btn" id="pvDiscover">自动发现服务</button>
        <button class="btn" id="pvScanLan">扫整个内网</button>
        <button class="btn" id="pvScanFull">全端口扫描</button>
        <datalist id="pvSuggest"></datalist>
      </div>
      <div id="pvFound" style="margin-top:8px"></div>
      <div id="pvOut"></div>
    </div>

    <div class="card">
      <div class="card-h"><b>已发布（部署端）</b><span>${svc.length} 条</span></div>
      <div class="rows">
        <div class="row head" style="grid-template-columns:1.6fr 2fr 0.9fr 0.7fr 0.5fr"><div>域名</div><div>目标</div><div>策略</div><div>状态</div><div></div></div>
        ${svc.map(t => `
          <div class="row" style="grid-template-columns:1.6fr 2fr 0.9fr 0.7fr 0.5fr">
            <div class="cell mono" style="font-size:12px">${esc(t.hostname)}</div>
            <div class="cell mono dim" style="font-size:11px">${esc(t.backend || "")}</div>
            <div class="cell dim" style="font-size:11px">${t.mode === "standby" ? "主备" : "负载均衡"}</div>
            <div class="cell" style="font-size:12px"><span class="dot ${t.health === "ok" ? "ok" : t.health === "down" ? "bad" : "warn"}"></span> ${t.health === "ok" ? "正常" : t.health === "down" ? "后端不通" : "待检查"}</div>
            <div style="text-align:right"><button class="btn sm danger" data-del="${esc(t.id)}">删除</button></div>
          </div>`).join("") || `<div class="empty">还没有通过面板发布的服务</div>`}
      </div>
    </div>`;

  let order = [];   // 数组顺序 = 优先级（第 0 个是主）
  const prioEls = () => Array.from(main.querySelectorAll(".pvPri"));

  const rebuildOrder = () => {
    // 按每个下拉里选的序号重排；空值表示不参与
    const picked = prioEls()
      .map(el => ({ i: el.dataset.i, k: el.value === "" ? -1 : Number(el.value) }))
      .filter(x => x.k >= 0)
      .sort((a, b) => a.k - b.k);
    order = picked.map(x => x.i);
  };

  const refreshPrioOptions = () => {
    // 已占用的序号在下拉里置灰，避免两台都选「主」
    const used = new Set(prioEls().filter(el => el.value !== "").map(el => el.value));
    prioEls().forEach(el => {
      Array.from(el.options).forEach((o, idx) => {
        if (idx === 0) return;
        o.disabled = used.has(o.value) && el.value !== o.value;
      });
    });
  };

  prioEls().forEach(el => {
    el.onchange = () => { rebuildOrder(); refreshPrioOptions(); preview(); autoDiscover(); };
  });

  const collect = () => {
    const out = [];
    order.forEach(i => {
      const ip = (main.querySelector(`.pvIp[data-i="${i}"]`).value || "").trim();
      const port = (main.querySelector(`.pvPort[data-i="${i}"]`).value || "").trim();
      if (ip && port) out.push(`${ip}:${port}`);
    });
    (main.querySelector("#pvExtra").value || "").split(/[,\n]/).map(x => x.trim()).filter(Boolean).forEach(x => out.push(x));
    return out;
  };

  const preview = () => {
    const z = main.querySelector("#pvZone").value;
    const sub = main.querySelector("#pvSub").value.trim();
    const host = z ? (sub ? `${sub}.${z}` : z) : "（先选根域名）";
    const ts = collect();
    main.querySelector("#pvPreview").textContent = `${host}  →  ${ts.length ? ts.map((t, i) => `${i === 0 ? "主" : "备" + i}:http://${t}`).join("   ") : "（至少勾一台并填端口）"}`;
  };
  main.querySelectorAll("input").forEach(i => { i.oninput = preview; i.onchange = preview; });

  main.querySelector('[data-act="gotoTun"]').onclick = () => { S.view = "tunnels"; render(); };
  const goCf = main.querySelector('[data-act="goCf"]');
  if (goCf) goCf.onclick = () => { S.view = "settings"; render(); setTimeout(() => {
    const el = document.querySelector("#cfToken") || document.querySelector('[data-anchor="cf"]');
    if (el) { el.scrollIntoView({ block: "center" }); try { el.focus(); } catch { /* ignore */ } }
  }, 400); };
  const goCfHelp = main.querySelector('[data-act="goCfHelp"]');
  if (goCfHelp) goCfHelp.onclick = () => showCode("Cloudflare Token 需要什么权限", [
    "1) 打开 https://dash.cloudflare.com/profile/api-tokens",
    "2) Create Token → 自定义模板，添加：",
    "   · Account → Cloudflare Tunnel → Edit",
    "   · Zone → DNS → Edit（选中你的域名所在 zone）",
    "3) 复制 token（只显示一次），粘到面板「设置 → Cloudflare」",
    "4) Account ID 在域名概览页右下角可以看到",
  ].join("\n"));
  const disc = main.querySelector("#pvDiscover");
  const runDiscover = async () => {
    const dl = main.querySelector("#pvSuggest");
    const picked = order.map(i => list[Number(i)]).filter(Boolean);
    if (!picked.length) { toast("先选一台设备（主/备）", true); return; }
    if (disc) { disc.disabled = true; disc.textContent = "发现中…"; }
    const found = [];
    try {
      for (const d of picked) {
        // 1) 设备自己上报的监听端口（最准）
        String(d.listen_ports || "").split(",").map(x => x.trim()).filter(Boolean)
          .forEach(pt => found.push(`${d.mesh_ip}:${pt}`));
        // 2) 扫 mesh 地址上的常见端口
        try {
          const r1 = await api("/api/scan", { method: "POST", body: JSON.stringify({ deviceId: d.id }) });
          (r1.open || []).forEach(pt => found.push(`${d.mesh_ip}:${pt}`));
        } catch { /* ignore */ }
        // 3) 只扫「确实归这台」的网段
        const cidr = String(d.lan_cidr || "").split(",").find(c => {
          const o = (sn2.subnets || []).find(x => x.cidr === c);
          return !o || o.ownerId === d.id;
        });
        if (cidr) {
          try {
            const r2 = await api("/api/scan-subnet", { method: "POST", body: JSON.stringify({ cidr, focus: String(d.lan_ip || "").split(",")[0] }) });
            (r2.found || []).forEach(x => found.push(`${x.host}:${x.port}`));
          } catch { /* ignore */ }
        }
      }
      const uniq = [...new Set(found)];
      dl.innerHTML = uniq.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join("");
      const box = main.querySelector("#pvFound");
      if (box) {
        box.innerHTML = `<div class="dim" style="font-size:11px;margin-bottom:6px">发现 ${uniq.length} 个服务，点一下填进「主」那行：</div><div id="pvChipsA"></div>`;
        renderChips(box.querySelector("#pvChipsA"), uniq, (hp) => {
          const [h, pt] = String(hp).split(":");
          const firstIdx = order[0] ?? "0";
          const ipEl = main.querySelector(`.pvIp[data-i="${firstIdx}"]`);
          const portEl = main.querySelector(`.pvPort[data-i="${firstIdx}"]`);
          if (ipEl) ipEl.value = h;
          if (portEl && pt) portEl.value = pt;
          preview();
          toast("已填入 " + hp);
        });
      }
      toast(uniq.length ? `发现 ${uniq.length} 个服务` : "没发现服务");
    } finally { if (disc) { disc.disabled = false; disc.textContent = "自动发现服务"; } }
  };
  if (disc) disc.onclick = runDiscover;

  // 选了设备就自动发现一次（和聚合入口一致）
  let discovered = "";
  const autoDiscover = () => {
    const key = order.join(",");
    if (!key || key === discovered) return;
    discovered = key;
    runDiscover();
  };

  const scanFull = main.querySelector("#pvScanFull");
  if (scanFull) scanFull.onclick = async () => {
    const picked = order.map(i => list[Number(i)]).filter(Boolean);
    if (!picked.length) return toast("先选一台设备", true);
    const all = [];
    scanFull.disabled = true; scanFull.textContent = "扫描中…";
    try {
      for (const d of picked) {
        await fullScan(null, d.mesh_ip, (open) => {
          open.forEach(pt => all.push(`${d.mesh_ip}:${pt}`));
        });
      }
      const uniq = [...new Set(all)];
      const dl = main.querySelector("#pvSuggest");
      dl.innerHTML = uniq.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join("");
      const box = main.querySelector("#pvFound");
      if (box) {
        box.innerHTML = `<div class="dim" style="font-size:11px;margin-bottom:6px">全端口扫描 ${uniq.length} 个服务，点一下填入：</div><div id="pvChipsFull"></div>`;
        renderChips(box.querySelector("#pvChipsFull"), uniq, (hp) => {
          const [h, pt] = String(hp).split(":");
          const firstIdx = order[0] ?? "0";
          const ipEl = main.querySelector(`.pvIp[data-i="${firstIdx}"]`);
          const portEl = main.querySelector(`.pvPort[data-i="${firstIdx}"]`);
          if (ipEl) ipEl.value = h;
          if (portEl && pt) portEl.value = pt;
          preview();
          toast("已填入 " + hp);
        });
      }
      toast(uniq.length ? `全端口扫到 ${uniq.length} 个` : "没扫到");
    } finally { scanFull.disabled = false; scanFull.textContent = "全端口扫描"; }
  };

  const scanLan = main.querySelector("#pvScanLan");
  if (scanLan) scanLan.onclick = async () => {
    const picked = order.map(i => list[Number(i)]).filter(Boolean);
    if (!picked.length) return toast("先选一台设备", true);
    scanLan.disabled = true; scanLan.textContent = "扫描中…";
    const all = [];
    try {
      for (const d of picked) {
        const cidr = String(d.lan_cidr || "").split(",").find(c => {
          const o = (sn2.subnets || []).find(x => x.cidr === c);
          return !o || o.ownerId === d.id;
        });
        if (!cidr) { toast(`${d.name} 没有可独立扫描的网段`, true); continue; }
        try {
          const r = await api("/api/scan-subnet", { method: "POST", body: JSON.stringify({ cidr, focus: String(d.lan_ip || "").split(",")[0] }) });
          (r.found || []).forEach(x => all.push(`${x.host}:${x.port}`));
        } catch (e) { toast(e.message, true); }
      }
      const uniq = [...new Set(all)];
      const box = main.querySelector("#pvFound");
      if (box) {
        box.innerHTML = `<div class="dim" style="font-size:11px;margin-bottom:6px">内网发现 ${uniq.length} 个服务，点一下填入：</div><div id="pvChips"></div>`;
        renderChips(box.querySelector("#pvChips"), uniq, (hp) => {
          const [h, pt] = String(hp).split(":");
          const firstIdx = order[0] ?? "0";
          const ipEl = main.querySelector(`.pvIp[data-i="${firstIdx}"]`);
          const portEl = main.querySelector(`.pvPort[data-i="${firstIdx}"]`);
          if (ipEl) ipEl.value = h;
          if (portEl && pt) portEl.value = pt;
          preview();
          toast("已填入 " + hp);
        });
      }
      toast(uniq.length ? `内网发现 ${uniq.length} 个服务` : "内网没扫到服务");
    } finally { scanLan.disabled = false; scanLan.textContent = "扫整个内网"; }
  };

  main.querySelector("#pvProbe").onclick = async () => {
    try { await api("/api/tunnels/probe", { method: "POST", body: "{}" }); toast("已探活"); render(); }
    catch (e) { toast(e.message, true); }
  };
  main.querySelector("#pvGo").onclick = async () => {
    const out = main.querySelector("#pvOut");
    const targets = collect();
    const z = main.querySelector("#pvZone").value;
    const sub = main.querySelector("#pvSub").value.trim();
    if (!targets.length) return toast("至少勾一台并填端口", true);
    if (!z) return toast("先选根域名", true);
    const host = sub ? `${sub}.${z}` : z;
    out.innerHTML = '<div class="dim" style="font-size:11px;margin-top:8px">发布中…</div>';
    try {
      const r = await api("/api/tunnels/publish", { method: "POST", body: JSON.stringify({
        hostname: host,
        backend: targets.map(t => `http://${t}`).join(", "),
        mode: main.querySelector("#pvMode").value,
      })});
      out.innerHTML = `<div style="font-size:12px;margin-top:8px;line-height:1.8">
        <div>域名：<span class="mono">${esc(r.hostname)}</span></div>
        <div>目标：<span class="mono">${esc((r.targets || []).join("  ·  "))}</span></div>
        <div>隧道：<span class="mono">${esc(r.tunnelName)}</span>（${esc(r.pickedReason || "")}）</div>
        <div>DNS：${r.dns === "ok" ? '<span style="color:var(--ok)">已指向 Cloudflare</span>' : '<span style="color:var(--bad)">' + esc(r.dnsError || "未修改") + "</span>"}</div>
        <div>连接器：${r.connector && r.connector.running ? (r.connector.connected ? '<span style="color:var(--ok)">已连接</span>' : '<span style="color:var(--warn)">已启动待握手</span>') : '<span style="color:var(--bad)">未运行</span>'}</div>
      </div>`;
      toast("已发布 " + r.hostname);
      setTimeout(render, 900);
    } catch (e) { out.innerHTML = `<div style="color:var(--bad);font-size:12px;margin-top:8px">${esc(e.message)}</div>`; }
  };
  main.querySelectorAll("[data-force]").forEach(b => {
    b.onclick = async () => {
      try {
        const cur = b.classList.contains("primary") ? 0 : 1;
        await api(`/api/sites/${encodeURIComponent(b.dataset.force)}/force`, { method: "POST", body: JSON.stringify({ on: cur }) });
        renderView();
      } catch (e) { toast(e.message, true); }
    };
  });

  main.querySelectorAll("[data-trace]").forEach(b => {
    b.onclick = async () => {
      try {
        const r = await api(`/api/sites/${encodeURIComponent(b.dataset.trace)}/trace`);
        const v = r.viaProxy || {};
        const line = `源站：${r.pick}\n直连后端：${r.status || r.error}（${(r.snippet || "").length} 字节片段）\n经面板转发：${v.status || v.error}（${v.bytes || 0} 字节）\n索引：${r.pickIndex}\n首段：${(r.snippet || "").slice(0, 60)}`;
        alert(line);
      } catch (e) { toast(e.message, true); }
    };
  });

  main.querySelectorAll("[data-del]").forEach(b => {
    b.onclick = async () => {
      if (!confirm("从面板移除，并摘掉该域名的 ingress 与 DNS？")) return;
      try {
        const r = await api(`/api/tunnels/${encodeURIComponent(b.dataset.del)}/delete`, { method: "POST", body: "{}" });
        toast(r.dnsRemoved ? "已删除（含 DNS）" : "已删除"); render();
      } catch (e) { toast(e.message, true); }
    };
  });
  preview();
}


/* ---------------- 聚合入口：部署端反代多个源站 ---------------- */
async function viewSites(main) {
  let scanSeq = 0;   // 切设备时作废在途扫描
  const [d, dv, sn, cfz] = await Promise.all([
    api("/api/sites").catch(() => ({ sites: [], port: 0, running: false })),
    api("/api/devices").catch(() => ({ devices: [] })),
    api("/api/subnets").catch(() => ({ subnets: [] })),
    api("/api/cf/zones").catch(() => ({ zones: [] })),
  ]);
  // 域名候选：CF 托管域名 + 已发布过的域名 + 已有聚合入口
  const hostPool = [...new Set([
    ...(cfz.zones || []).map(z => z.name),
    ...(d.sites || []).map(s0 => s0.hostname),
  ].filter(Boolean))];
  d.devices = dv.devices || [];
  const ownerOf = (cidr) => (sn.subnets || []).find(x => x.cidr === cidr);
  const ownCidr = (devId, cidrs) => (cidrs || []).find(c => {
    const o = ownerOf(c);
    return !o || o.ownerId === devId;
  }) || "";
  main.innerHTML = `
    <div class="topbar">
      <div><h1>聚合入口</h1><div class="sub">一个域名 → 多个源站（可跨设备、可经网关），按负载或主备转发</div></div>
      <div class="head-actions"><button class="btn" data-act="probe" ${(d.sites||[]).length ? "" : "disabled title=\"还没有入口可探活\""}>探活所有源站</button></div>
    </div>

    <div class="card" style="margin-bottom:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      <b style="font-size:12.5px">监听端口</b>
      <input id="pxPort" type="number" min="1" max="65535" value="${esc(String(d.port || 18080))}" style="width:100px;padding:6px 8px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2)">
      <button class="btn sm" id="pxPortSave">保存并重启</button>
      <span class="dim" style="font-size:11px">当前 <span class="mono">${esc(String(d.port || 18080))}</span>（compose 里要同步映射）</span>
      <span style="flex:1"></span>
      <label class="dim" style="font-size:11px;display:flex;align-items:center;gap:6px;cursor:pointer">
        <input type="checkbox" id="pxHttps" ${d.forceHttps !== false ? "checked" : ""}> 纠正 http→https 资源（推荐开）
      </label>
      <label class="dim" style="font-size:11px;display:flex;align-items:center;gap:6px;cursor:pointer">
        <input type="checkbox" id="pxRewrite" ${d.rewriteInternal ? "checked" : ""}> 改写内网绝对地址（默认开）
      </label>
      <label class="dim" style="font-size:11px;display:flex;align-items:center;gap:6px;cursor:pointer" title="完全按 0.38.x 的方式透传，用于对比是不是反代改坏的">
        <input type="checkbox" id="pxCompat" ${d.compatMode ? "checked" : ""}> 兼容模式（纯透传，不做任何改写）
      </label>
    </div>

    <div class="card" style="margin-bottom:12px">
      <div class="card-h"><b>新建</b><span>${d.running ? "监听 :" + d.port : "未启动"}</span></div>
      ${d.running ? "" : `<div class="dim" style="font-size:11.5px;margin-bottom:10px;color:var(--warn)">聚合入口没起来：检查容器是否映射了 ${d.port || 18080} 端口（compose 里加 "${d.port || 18080}:${d.port || 18080}"）</div>`}
      <datalist id="stHostList">${hostPool.map(h => `<option value="${esc(h)}"></option>`).join("")}</datalist>
      <div class="dim" style="font-size:10.5px;margin:2px 0 0">列表只是建议（CF 托管域名 + 已有入口），<b>可以直接输入任意域名</b></div>
      <div style="display:grid;grid-template-columns:1.4fr 1fr 0.7fr 0.9fr;gap:12px">
        <div><label class="dim" style="font-size:11px" id="stHostLbl">对外域名</label>
          <input id="stHost" list="stHostList" placeholder="例如 eee.akkdiy.cn" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
        <div><label class="dim" style="font-size:11px">对外方式</label>
          <select id="stExpose" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0;color:var(--text)">
            <option value="direct">直连（DNS 指本机 + 映射端口）</option>
            <option value="tunnel">Cloudflare 隧道（不开端口）</option>
          </select></div>
        <div><label class="dim" style="font-size:11px">对外端口</label>
          <select id="stPort" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0;color:var(--text)">
            <option value="${d.port || 18080}">${d.port || 18080}（已映射·推荐）</option>
            <option value="80">80（需占用 80）</option>
            <option value="443">443（需占用 443）</option>
            <option value="8080">8080（易冲突）</option>
            <option value="8000">8000（自动重定向）</option>
          </select></div>
        <div><label class="dim" style="font-size:11px">策略</label>
          <select id="stMode" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0;color:var(--text)">
            <option value="lb">负载均衡（轮询）</option>
            <option value="standby">主备（第一个为主）</option>
          </select></div>
      </div>
      <div id="stExposeHint" class="dim" style="font-size:10.5px;margin-top:2px"></div>
      <label class="dim" style="font-size:11px;display:block;margin-top:10px">从设备里挑（先扫这台开了哪些端口）</label>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0 10px">
        <select id="scDev" style="padding:6px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text);min-width:200px">
          ${(d.devices || []).filter(x => !x.revoked_at).map(x => `<option value="${esc(x.id)}" data-ip="${esc(x.mesh_ip || "")}" data-lan="${esc(x.lan_cidr || "")}" data-ip2="${esc(x.lan_ip || "")}" data-ports="${esc(x.listen_ports || "")}">${esc(x.name)} · ${esc(x.mesh_ip || "")}</option>`).join("") || '<option value="">（还没有设备）</option>'}
        </select>
        <input id="scIp" placeholder="或直接填内网 IP（如 10.0.0.109）" style="flex:1;min-width:160px;padding:6px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text);font-family:var(--mono);font-size:12px">
        <input id="scExtra" placeholder="额外端口（可选）：65000,7000" style="min-width:170px;padding:6px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text);font-family:var(--mono);font-size:12px">
        <button class="btn" id="scGo">全端口扫描</button>
        <button class="btn" id="scSub">扫整个内网</button>
        <button class="btn" id="scDiag">诊断链路</button>
        <button class="btn" id="scNode">让节点扫描</button>
      </div>
      <div id="scHint" class="dim" style="font-size:11px;margin-bottom:6px">提示：这些是「设备上正在监听的端口」，不一定是对外服务端口，点一下只是把它填进源站</div>
      <div id="scOut" class="dim" style="font-size:11px;margin-bottom:10px"></div>
      <div id="scPortsWrap"></div>

      <label class="dim" style="font-size:11px">源站（第一行是<b>主</b>，下面依次是备1/备2；可跨设备）</label>
      <div id="stRows" style="display:grid;gap:6px;margin:6px 0"></div>
      <div style="display:flex;gap:8px;align-items:center;margin-top:8px">
        <button class="btn sm" id="stAddRow">+ 添加源站</button>
        <button class="btn primary" id="stAdd">创建</button>
      </div>
      <div id="stOut" class="dim" style="font-size:11px;margin-top:8px"></div>
    </div>

    <div class="card">
      <div class="card-h"><b>已配置</b><span>${(d.sites || []).length} 个域名 · 顺序即优先级</span></div>
      ${(d.sites || []).map(s0 => `
        <div style="border-top:1px solid var(--line);padding:12px 0">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <b class="mono">${esc(s0.hostname)}</b>
            <select class="stModeSel" data-sid="${esc(s0.id)}" style="padding:3px 6px;border-radius:6px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text);font-size:11px">
              <option value="standby" ${s0.mode === "standby" ? "selected" : ""}>主备</option>
              <option value="lb" ${s0.mode !== "standby" ? "selected" : ""}>负载均衡</option>
            </select>
            ${s0.expose === "tunnel"
              ? `<span class="tag ok">隧道</span><span class="dim mono" style="font-size:11px">https://${esc(s0.hostname)}</span>`
              : `<span class="tag ${s0.expose_port && s0.expose_port !== 80 ? "warn" : ""}">直连 :${esc(String(s0.expose_port || 80))}</span>
                 <span class="dim mono" style="font-size:11px">http://${esc(s0.hostname)}${(!s0.expose_port || s0.expose_port === 80) ? "" : ":" + esc(String(s0.expose_port))}</span>`}
            <span class="dim" style="font-size:11px">${(s0.targets || []).length} 个源站</span>
            <span style="flex:1"></span>
            ${s0.expose === "tunnel" ? `<button class="btn sm" data-fixdns="${esc(s0.id)}" title="把 DNS 重新指向隧道（修 1002）">修 DNS</button>` : ""}
            ${s0.expose === "tunnel" ? `<button class="btn sm ${s0.passthrough ? "primary" : ""}" data-pass="${esc(s0.id)}" title="走 L4 透传：按 Host 选后端、字节原样转发（保留主备/负载，且不改页面）">${s0.passthrough ? "直通中" : "直通源站"}</button>` : ""}
            <button class="btn sm" data-selftest="${esc(s0.id)}">自测</button>
            <button class="btn sm" data-purge="${esc(s0.id)}" title="清掉这个域名的 Cloudflare 边缘缓存（页面没样式 / 还是旧内容时先点这个）">清缓存</button>
            <button class="btn sm ${Number(s0.force_primary || 0) === 1 ? "primary" : ""}" data-force="${esc(s0.id)}" title="忽略探测结果，永远用第一个源站">${Number(s0.force_primary || 0) === 1 ? "已强制主" : "强制主源站"}</button>
            <button class="btn sm" data-trace="${esc(s0.id)}" title="看这个站点会选哪个源站、后端返回什么">追踪</button>
            <button class="btn sm danger" data-del="${esc(s0.id)}">删除</button>
          </div>
          <div style="margin-top:8px;display:grid;gap:6px">
            ${(s0.targets || []).map((t, i) => `
              <div style="display:flex;align-items:center;gap:8px">
                <span class="tag ${i === 0 ? "ok" : ""}" style="min-width:44px;justify-content:center">${i === 0 ? "主" : "备" + i}</span>
                ${s0.pickIndex === i ? `<span class="tag info" style="font-size:10px">当前</span>` : ""}
                ${(() => {
                  const h = (s0.health || [])[i];
                  const meta = (s0.healthMeta || [])[i];
                  const cls = h === true ? "ok" : h === false ? "bad" : "off";
                  const when = meta && meta.at ? new Date(meta.at).toLocaleTimeString() : "";
                  const tip = h === true ? `上次探测可连通${when ? "（" + when + "）" : ""}`
                    : h === false ? `上次探测连不上${when ? "（" + when + "）" : ""} → 主备模式会跳到下一个源站`
                    : "还没探测（点「自测」）";
                  return `<span class="dot ${cls}" title="${tip}"></span>`;
                })()}
                <input class="mono stEdit" data-sid="${esc(s0.id)}" data-i="${i}" value="${esc(t)}" style="flex:1;font-size:11.5px;padding:5px 8px;border-radius:6px;border:1px solid var(--line);background:transparent;color:var(--text)">
                <button class="btn sm" data-up="${esc(s0.id)}" data-i="${i}" ${i === 0 ? "disabled" : ""}>▲</button>
                <button class="btn sm" data-down="${esc(s0.id)}" data-i="${i}" ${i === (s0.targets || []).length - 1 ? "disabled" : ""}>▼</button>
                <button class="btn sm danger" data-rm="${esc(s0.id)}" data-i="${i}" title="删除这个源站">✕</button>
              </div>`).join("")}
            <div style="display:flex;gap:6px;margin-top:4px">
              <input class="stNew" data-sid="${esc(s0.id)}" placeholder="再加一个源站：10.0.0.9:8080 / nas.lan:5000 / https://app.example.com" style="flex:1;padding:6px 8px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2)">
              <button class="btn sm" data-add="${esc(s0.id)}">＋ 增加源站</button>
            </div>
            <div style="display:flex;gap:6px;margin-top:6px;align-items:center">
              <span class="dim" style="font-size:11px;white-space:nowrap">上游域名</span>
              <input class="stUp" data-sid="${esc(s0.id)}" value="${esc(s0.upstream_host || "")}" placeholder="应用认的域名，如 e1.akkdiy.cn（留空=用访问域名）" style="flex:1;padding:6px 8px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2)">
            </div>
          </div>
        </div>`).join("") || `<div class="empty">还没有配置</div>`}
      ${(() => {
        const need = [...new Set((d.sites || []).filter(x => x.expose !== "tunnel").map(x => Number(x.expose_port) || 80))];
        if (!need.length) return "";
        return `<div class="card" style="margin-top:12px;border-color:var(--warn)">
          <b style="font-size:12.5px">直连模式需要在 docker-compose.yml 里映射这些端口</b>
          <div class="code block" style="margin-top:8px">    ports:
${need.map(p => `      - "${p}:${d.port || 18080}"`).join("\n")}</div>
          <div class="dim" style="font-size:11px;margin-top:6px">
            装了 <span class="mono">awamesh-ports</span> 的话不用改 compose，宿主机自动把上面这些端口重定向到 <span class="mono">:${d.port || 18080}</span>；
            云主机仍需在安全列表放行这些 TCP 端口。
          </div>
        </div>`;
      })()}
      <p class="dim" style="font-size:11px;margin:12px 0 0">
        用法：DNS 把域名指到本机 → 容器映射 <code>:${d.port || 18080}</code> → 访问域名即可。
        也可以把「发布服务」或 Cloudflare 隧道的源站直接填 <code>http://127.0.0.1:${d.port || 18080}</code>，由这里再分发。
      </p>
    </div>`;

  // 对外方式联动：隧道模式禁用端口，并说明各自要求
  const exSel = main.querySelector("#stExpose");
  const exPort = main.querySelector("#stPort");
  const exHint = main.querySelector("#stExposeHint");
  const hostLbl = main.querySelector("#stHostLbl");
  const syncExpose = () => {
    const tunnel = exSel.value === "tunnel";
    exPort.disabled = tunnel;
    exPort.style.opacity = tunnel ? 0.45 : 1;
    if (hostLbl) hostLbl.textContent = tunnel ? "对外域名（自动 CNAME 到隧道）" : "对外域名（A 记录指到本机）";
    if (exHint) exHint.innerHTML = tunnel
      ? "隧道模式：不需要开端口，CF 自动发证书；源站固定由本机反代分发"
      : `直连模式：需要在 compose 里映射 <code>${exPort.value}:${d.port || 18080}</code>，云主机安全组也要放行 TCP ${exPort.value}`;
  };
  if (exSel) { exSel.onchange = syncExpose; exPort.onchange = syncExpose; syncExpose(); }

  // 已配置的站点可直接切换 主备 / 负载均衡
  main.querySelectorAll(".stModeSel").forEach(sel => {
    sel.onchange = async () => {
      try {
        await api(`/api/sites/${encodeURIComponent(sel.dataset.sid)}/update`, { method: "POST", body: JSON.stringify({ mode: sel.value }) });
        toast(sel.value === "standby" ? "已切换为主备（只用主源站，主挂了才用备）" : "已切换为负载均衡（多台必须内容一致）");
        renderView();
      } catch (e) { toast(e.message, true); renderView(); }
    };
  });

  main.querySelectorAll("[data-pass]").forEach(b => {
    b.onclick = async () => {
      const site = (d.sites || []).find(x => x.id === b.dataset.pass);
      const on = !(site && site.passthrough);
      try {
        const r = await api(`/api/sites/${encodeURIComponent(b.dataset.pass)}/passthrough`, { method: "POST", body: JSON.stringify({ enabled: on }) });
        toast(on ? `已直通到 ${r.backend}` : "已改回经本地反代");
        renderView();
      } catch (e) { toast(e.message, true); }
    };
  });

  main.querySelectorAll("[data-fixdns]").forEach(b => {
    b.onclick = async () => {
      try { const r = await api(`/api/sites/${encodeURIComponent(b.dataset.fixdns)}/repair-dns`, { method: "POST", body: "{}" }); toast(`已改为 CNAME → ${r.record.content}（代理开启）`); }
      catch (e) { toast(e.message, true); }
    };
  });
  main.querySelectorAll("[data-selftest]").forEach(b => {
    b.onclick = async () => {
      try {
        const r = await api(`/api/sites/${encodeURIComponent(b.dataset.selftest)}/selftest`, { method: "POST", body: "{}" });
        toast(r.verdict, !r.ok);
      } catch (e) { toast(e.message, true); }
    };
  });

  main.querySelectorAll("[data-purge]").forEach(b => {
    b.onclick = async () => {
      try {
        const r = await api(`/api/sites/${encodeURIComponent(b.dataset.purge)}/purge`, { method: "POST", body: "{}" });
        if (r.ok === false) { toast(`${r.reason}${r.hint ? " → " + r.hint : ""}`, true); return; }
        toast(`已清 ${r.hostname} 的缓存（${r.zone}）`);
      } catch (e) { toast(e.message, true); }
    };
  });

  const pxHs = main.querySelector("#pxHttps");
  if (pxHs) pxHs.onchange = async () => {
    try { await api("/api/proxy/force-https", { method: "POST", body: JSON.stringify({ enabled: pxHs.checked }) }); toast(pxHs.checked ? "已开启纠正" : "已关闭纠正"); }
    catch (e) { toast(e.message, true); }
  };

  const pxCm = main.querySelector("#pxCompat");
  if (pxCm) pxCm.onchange = async () => {
    try { await api("/api/proxy/compat", { method: "POST", body: JSON.stringify({ enabled: pxCm.checked }) }); toast(pxCm.checked ? "兼容模式已开：完全透传" : "兼容模式已关：启用资源改写"); }
    catch (e) { toast(e.message, true); }
  };

  const pxRw = main.querySelector("#pxRewrite");
  if (pxRw) pxRw.onchange = async () => {
    try { await api("/api/proxy/rewrite", { method: "POST", body: JSON.stringify({ enabled: pxRw.checked }) }); toast(pxRw.checked ? "已开启改写" : "已关闭改写"); }
    catch (e) { toast(e.message, true); }
  };

  const pxSave = main.querySelector("#pxPortSave");
  if (pxSave) pxSave.onclick = async () => {
    const port = Number(main.querySelector("#pxPort").value);
    try { const r = await api("/api/proxy/port", { method: "POST", body: JSON.stringify({ port }) }); toast(`已切到 :${r.port}`); renderView(); }
    catch (e) { toast(e.message, true); }
  };


  const stRowsEl = main.querySelector("#stRows");
  let stRows = [""];
  const stRender = () => {
    stRowsEl.innerHTML = stRows.map((v, i) => `
      <div style="display:flex;align-items:center;gap:8px">
        <span class="tag ${i === 0 ? "ok" : ""}" style="min-width:44px;justify-content:center">${i === 0 ? "主" : "备" + i}</span>
        <input class="stRow" data-i="${i}" value="${esc(v)}" placeholder="10.0.0.109:8000" style="flex:1;padding:6px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text);font-family:var(--mono);font-size:12px">
        <button class="btn sm" data-up="${i}" ${i === 0 ? "disabled" : ""}>▲</button>
        <button class="btn sm" data-down="${i}" ${i === stRows.length - 1 ? "disabled" : ""}>▼</button>
        <button class="btn sm danger" data-rm="${i}" ${stRows.length === 1 ? "disabled" : ""}>×</button>
      </div>`).join("");
    stRowsEl.querySelectorAll(".stRow").forEach(inp => {
      inp.oninput = () => { stRows[Number(inp.dataset.i)] = inp.value; };
    });
    stRowsEl.querySelectorAll("[data-rm]").forEach(b => {
      b.onclick = () => { stRows.splice(Number(b.dataset.rm), 1); if (!stRows.length) stRows = [""]; stRender(); };
    });
    stRowsEl.querySelectorAll("[data-up]").forEach(b => {
      b.onclick = () => { const i = Number(b.dataset.up); [stRows[i - 1], stRows[i]] = [stRows[i], stRows[i - 1]]; stRender(); };
    });
    stRowsEl.querySelectorAll("[data-down]").forEach(b => {
      b.onclick = () => { const i = Number(b.dataset.down); [stRows[i + 1], stRows[i]] = [stRows[i], stRows[i + 1]]; stRender(); };
    });
  };
  stRender();
  main.querySelector("#stAddRow").onclick = () => { stRows.push(""); stRender(); };

  const hintEl = main.querySelector("#scHint");
  const devSel2 = main.querySelector("#scDev");
  const foundCache = new Map();

  const addSource = (hostPort) => {
    stRows = stRows.filter(x => x.trim());
    stRows.push(hostPort);
    if (!stRows.length) stRows = [""];
    stRender();
    toast("已加入 " + hostPort);
  };

  let lastNote = "";
  let lastPorts = 0;
  const renderFound = (cidr, found) => {
    const out = main.querySelector("#scOut");
    if (!found.length) { out.textContent = `${cidr} 没扫到常见服务（可填额外端口再扫）`; return; }
    out.innerHTML = `<div class="dim" style="font-size:11px;margin-bottom:6px">${esc(lastNote || cidr)}${lastPorts ? " · 扫了 " + lastPorts + " 个端口" : ""} 发现 ${found.length} 个服务，点一下加为源站：</div><div id="scChips"></div>`;
    renderChips(out.querySelector("#scChips"),
      found.map(x => ({ label: `${x.host}:${x.port}`, host: x.host, port: x.port })),
      (x) => addSource(`${x.host}:${x.port}`));
  };

  const autoScan = async (cidr, extra) => {
    if (!cidr) return;
    const my = scanSeq;
    if (foundCache.has(cidr + "|" + extra)) return renderFound(cidr, foundCache.get(cidr + "|" + extra));
    const out = main.querySelector("#scOut");
    out.textContent = `正在自动发现 ${cidr} 里的服务…（约 10 秒）`;
    try {
      const focus = (main.querySelector("#scIp").value.trim() || (devSel2.selectedOptions[0]?.dataset.ip2 || "").split(",")[0]);
      const r = await api("/api/scan-subnet", { method: "POST", body: JSON.stringify({ cidr, ports: extra, focus }) });
      if (my !== scanSeq) return;   // 已经切到别的设备，丢弃这次结果
      lastNote = r.note || cidr;
      lastPorts = r.ports || 0;
      foundCache.set(cidr + "|" + extra, r.found);
      renderFound(cidr, r.found);
    } catch (e) { out.textContent = e.message; }
  };

  const showHint = () => {
    scanSeq++;
    const outEl = main.querySelector("#scOut");
    if (outEl) outEl.textContent = "";
    const opt = devSel2.selectedOptions[0];
    const devId = devSel2.value;
    const cidrs = (opt?.dataset.lan || "").split(",").filter(Boolean);
    const ips = (opt?.dataset.ip2 || "").split(",").filter(Boolean);
    const cidr = ownCidr(devId, cidrs);
    const shadowed = cidrs.find(c => !cidr || c !== cidr);
    const shadowInfo = shadowed ? ownerOf(shadowed) : null;
    const focus24 = (() => {
      const ip = (ips[0] || "").split(".").slice(0, 3).join(".");
      return ip ? `${ip}.0/24` : "";
    })();
    hintEl.innerHTML = cidr
      ? `${esc(opt.textContent.trim())} · 本机内网 IP <b>${esc(ips[0] || "—")}</b> · 网段 <b>${esc(cidr)}</b>` +
        (Number(cidr.split("/")[1]) < 24 && focus24 ? ` · 实际只扫 <b>${esc(focus24)}</b>（常用的那一段）` : "")
      : (cidrs.length
          ? `这台上报的 <b>${esc(cidrs.join(", "))}</b> 里装着别的设备（${esc(shadowInfo?.ownerName || "另一台")}），说明是撞段的云内网 / VCN，<b>不扫</b>；这台的服服务请用「上报端口」或直接用它的 mesh 地址`
          : "这台还没上报内网网段（节点同步一次后就会出现）；也可以手动填 IP 扫");
    // 先展示设备自己上报的监听端口（最准，不漏）
    const reported = String(opt?.dataset.ports || "").split(",").filter(Boolean);
    if (reported.length) {
      // 单独容器：不能被随后的扫描结果覆盖（之前自动扫描会把它冲掉）
      const wrap = main.querySelector("#scPortsWrap");
      if (wrap) {
        wrap.innerHTML = `<div class="dim" style="font-size:11px;margin-bottom:6px">该设备上报的监听端口（点一下加为源站）：</div><div id="scChipsRep"></div>`;
        renderChips(wrap.querySelector("#scChipsRep"),
        reported.map(p => ({ label: `${ips[0] || ""}:${p}`, host: ips[0] || "", port: p })),
          (x) => addSource(`${x.host}:${x.port}`));
      }
    }
    if (cidr) autoScan(cidr, (main.querySelector("#scExtra").value || "").trim());
  };
  devSel2.onchange = showHint; showHint();

  const scNode = main.querySelector("#scNode");
  if (scNode) scNode.onclick = async () => {
    const out = main.querySelector("#scOut");
    const devId = main.querySelector("#scDev").value;
    const ip = main.querySelector("#scIp").value.trim();
    const target = ip || (main.querySelector("#scDev").selectedOptions[0]?.dataset.ip2 || "").split(",")[0];
    if (!devId) return toast("先选一台设备", true);
    if (!target) return toast("要一个目标 IP", true);
    const extra = (main.querySelector("#scExtra").value || "").trim();
    const ports = [...new Set([
      22, 80, 81, 443, 8000, 8080, 8089, 8443, 9000, 10086, 40031,
      ...extra.split(/[,\s]+/).map(Number).filter(Boolean),
    ])].join(",");
    scNode.disabled = true; scNode.textContent = "已下发…";
    try {
      const job = await api("/api/scan/at-device", { method: "POST", body: JSON.stringify({ deviceId: devId, target, ports }) });
      out.textContent = `已下发到 ${job.device} 扫描 ${target}（${job.ports} 个端口），节点每 60 秒同步一次，请稍候…`;
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 3000));
        const st = await api(`/api/scan/at-device?id=${encodeURIComponent(job.id)}`);
        if (st.status === "done") {
          if (!st.open.length) { out.textContent = `${target}：节点扫完，${job.ports} 个端口都不通`; return; }
          out.innerHTML = `<div class="dim" style="font-size:11px;margin-bottom:6px">${esc(target)} 由节点扫到 ${st.open.length} 个端口，点一下加为源站：</div><div id="scChipsNode"></div>`;
          renderChips(out.querySelector("#scChipsNode"),
            st.open.map(pt => ({ label: `${target}:${pt}`, host: target, port: pt })),
            (x) => addSource(`${x.host}:${x.port}`));
          return;
        }
        out.textContent = `已下发到 ${job.device}，等待节点执行…（${i * 3 + 3}s）`;
      }
      out.textContent = "节点还没回结果，稍后刷新页面再试";
    } catch (e) { out.textContent = e.message; }
    finally { scNode.disabled = false; scNode.textContent = "让节点扫描"; }
  };

  const scDiag = main.querySelector("#scDiag");
  if (scDiag) scDiag.onclick = async () => {
    const out = main.querySelector("#scOut");
    const ip = main.querySelector("#scIp").value.trim();
    const host = ip || (main.querySelector("#scDev").selectedOptions[0]?.dataset.ip || "");
    if (!host) return toast("选设备或填 IP", true);
    out.textContent = `诊断到 ${host} 的链路…`;
    try {
      const d2 = await api("/api/diag/path", { method: "POST", body: JSON.stringify({ host }) });
      out.innerHTML = `
        <div style="font-size:11.5px;margin-bottom:6px"><b>结论：</b>${esc(d2.verdict)}</div>
        <div class="code block" style="max-height:220px;white-space:pre-wrap">${esc(
          `ip route get ${host}\n${d2.route}\n\nping://n${d2.ping}//n//nTCP://n` +
          d2.tcp.map(t => `  ${t.port}  ${t.ok ? "通" : "不通"}`).join("\n")
        )}</div>`;
    } catch (e) { out.textContent = e.message; }
  };

  const scSub = main.querySelector("#scSub");
  if (scSub) scSub.onclick = async () => {
    const out = main.querySelector("#scOut");
    const opt = main.querySelector("#scDev").selectedOptions[0];
    const devId = main.querySelector("#scDev").value;
    const cidr = ownCidr(devId, (opt?.dataset.lan || "").split(",").filter(Boolean));
    if (!cidr) return toast("这台的网段被别的设备覆盖了，扫了会打到别人的内网 —— 用「上报端口」或手填 mesh 地址", true);
    out.textContent = `扫描 ${cidr} …（/24 最多 254 台，约 10 秒）`;
    try {
      const r = await api("/api/scan-subnet", { method: "POST", body: JSON.stringify({ cidr, ports: main.querySelector("#scExtra").value }) });
      if (!r.found.length) { out.textContent = `${cidr} 没扫到服务`; return; }
      out.innerHTML = `${cidr} 发现：` + r.found.map(x => `<button class="btn sm" data-port="${x.port}" data-host="${esc(x.host)}" style="margin:2px 4px 2px 0">${esc(x.host)}:${x.port}</button>`).join("");
      out.querySelectorAll("[data-port]").forEach(b => {
        b.onclick = () => { stRows = stRows.filter(x => x.trim()); stRows.push(`${b.dataset.host}:${b.dataset.port}`); if (!stRows.length) stRows = [""]; stRender(); toast("已加入 " + b.textContent); };
      });
    } catch (e) { out.textContent = e.message; }
  };

  const scBtn = main.querySelector("#scGo");
  if (scBtn) scBtn.onclick = async () => {
    const out = main.querySelector("#scOut");
    const ip = main.querySelector("#scIp").value.trim();
    const host = ip || (main.querySelector("#scDev").selectedOptions[0]?.dataset.ip || "");
    if (!host) return toast("选一台设备或填 IP", true);
    scBtn.disabled = true; scBtn.textContent = "扫描中…";
    try {
      await fullScan(out, host, (open, st) => {
        if (!open.length) {
          out.innerHTML = st && st.reachable === false
            ? `<span style="color:var(--warn)">控制台到 ${esc(host)} 不通</span> —— 这台在内网的话，先去「设备 → openwrt → ⋯ → 发布内网网段（10.0.0.0/16）」，再扫一次`
            : `${esc(host)} 没有任何端口在监听`;
          return;
        }
        out.innerHTML = `<div class="dim" style="font-size:11px;margin-bottom:6px">${esc(host)} 共 ${open.length} 个端口，点一下加为源站：</div><div id="scChipsFull"></div>`;
        renderChips(out.querySelector("#scChipsFull"),
          open.map(pt => ({ label: `${host}:${pt}`, host, port: pt })),
          (x) => addSource(`${x.host}:${x.port}`));
      });
    } finally { scBtn.disabled = false; scBtn.textContent = "全端口扫描"; }
  };

  main.querySelector('[data-act="probe"]').onclick = async () => {
    try { const r = await api("/api/sites/probe", { method: "POST", body: "{}" }); toast(`已探活 ${r.checked} 个源站`); render(); }
    catch (e) { toast(e.message, true); }
  };
  main.querySelector("#stAdd").onclick = async () => {
    try {
      const r0 = await api("/api/sites", { method: "POST", body: JSON.stringify({
        hostname: main.querySelector("#stHost").value.trim(),
        targets: stRows.map(x => {
          const v = x.trim();
          if (!v) return "";
          if (/^\d{1,5}$/.test(v)) {                    // 只填了端口 → 用所选设备的 mesh IP
            const ip = (main.querySelector("#scDev").selectedOptions[0]?.dataset.ip || "").split(",")[0];
            return ip ? `${ip}:${v}` : v;
          }
          return v;
        }).filter(Boolean).join("\n"),
        mode: main.querySelector("#stMode").value,
        expose: main.querySelector("#stExpose").value,
        exposePort: Number(main.querySelector("#stPort").value) || 80,
      })});
      const dn = (r0 && r0.dns) || {};
      if (r0 && r0.expose === "tunnel") {
        toast(r0.tunnel && r0.tunnel.ok ? `已创建，走 CF 隧道：${r0.tunnel.access}` : `已创建；隧道未建好：${(r0.tunnel && r0.tunnel.reason) || "检查 Cloudflare 配置"}`);
      } else {
        toast(dn.ok ? `已创建，访问 ${dn.access}（compose 加一行：${dn.compose}）` : `已创建；DNS 未自动配置：${dn.reason || "未配置 Cloudflare"}`);
      }
      render();
    } catch (e) { main.querySelector("#stOut").textContent = e.message; }
  };
  const move = async (id, from, to) => {
    const site = (d.sites || []).find(x => x.id === id);
    if (!site) return;
    const list = [...site.targets];
    const [item] = list.splice(from, 1);
    list.splice(to, 0, item);
    try { await api(`/api/sites/${encodeURIComponent(id)}/update`, { method: "POST", body: JSON.stringify({ targets: list }) }); render(); }
    catch (e) { toast(e.message, true); }
  };
  // 删除某个源站
  main.querySelectorAll("[data-rm][data-i]").forEach(b => {
    b.onclick = async () => {
      const site = (d.sites || []).find(x => x.id === b.dataset.rm);
      if (!site) return;
      const list = [...site.targets];
      if (list.length <= 1) return toast("至少保留一个源站", true);
      list.splice(Number(b.dataset.i), 1);
      try { await api(`/api/sites/${encodeURIComponent(site.id)}/update`, { method: "POST", body: JSON.stringify({ targets: list }) }); toast("已删除源站"); renderView(); }
      catch (e) { toast(e.message, true); }
    };
  });
  // 增加源站
  main.querySelectorAll("[data-add]").forEach(b => {
    b.onclick = async () => {
      const site = (d.sites || []).find(x => x.id === b.dataset.add);
      if (!site) return;
      const inp = main.querySelector(`.stNew[data-sid="${CSS.escape(b.dataset.add)}"]`);
      const v = (inp && inp.value || "").trim();
      if (!v) return toast("先填一个源站地址", true);
      try {
        await api(`/api/sites/${encodeURIComponent(site.id)}/update`, { method: "POST", body: JSON.stringify({ targets: [...site.targets, v] }) });
        toast("已添加源站"); renderView();
      } catch (e) { toast(e.message, true); }
    };
  });

  // 上游域名（失焦保存）：应用按域名决定模板时用
  main.querySelectorAll(".stUp").forEach(el => {
    el.onchange = async () => {
      try {
        await api(`/api/sites/${encodeURIComponent(el.dataset.sid)}/update`, { method: "POST", body: JSON.stringify({ upstreamHost: el.value.trim() }) });
        toast(el.value.trim() ? `已用 ${el.value.trim()} 作为上游域名` : "已清除上游域名");
      } catch (e) { toast(e.message, true); }
    };
  });

  // 直接改源站地址/端口（失焦保存）
  main.querySelectorAll(".stEdit").forEach(el => {
    el.onchange = async () => {
      const site = (d.sites || []).find(x => x.id === el.dataset.sid);
      if (!site) return;
      const list = [...site.targets];
      list[Number(el.dataset.i)] = el.value.trim();
      try { await api(`/api/sites/${encodeURIComponent(site.id)}/update`, { method: "POST", body: JSON.stringify({ targets: list }) }); toast("已更新源站"); }
      catch (e) { toast(e.message, true); renderView(); }
    };
  });

  main.querySelectorAll("[data-up]").forEach(b => {
    b.onclick = () => move(b.dataset.up, Number(b.dataset.i), Number(b.dataset.i) - 1);
  });
  main.querySelectorAll("[data-down]").forEach(b => {
    b.onclick = () => move(b.dataset.down, Number(b.dataset.i), Number(b.dataset.i) + 1);
  });
  main.querySelectorAll("[data-force]").forEach(b => {
    b.onclick = async () => {
      try {
        const cur = b.classList.contains("primary") ? 0 : 1;
        await api(`/api/sites/${encodeURIComponent(b.dataset.force)}/force`, { method: "POST", body: JSON.stringify({ on: cur }) });
        renderView();
      } catch (e) { toast(e.message, true); }
    };
  });

  main.querySelectorAll("[data-trace]").forEach(b => {
    b.onclick = async () => {
      try {
        const r = await api(`/api/sites/${encodeURIComponent(b.dataset.trace)}/trace`);
        const v = r.viaProxy || {};
        const line = `源站：${r.pick}\n直连后端：${r.status || r.error}（${(r.snippet || "").length} 字节片段）\n经面板转发：${v.status || v.error}（${v.bytes || 0} 字节）\n索引：${r.pickIndex}\n首段：${(r.snippet || "").slice(0, 60)}`;
        alert(line);
      } catch (e) { toast(e.message, true); }
    };
  });

  main.querySelectorAll("[data-del]").forEach(b => {
    b.onclick = async () => {
      if (!confirm("删除这个聚合入口？")) return;
      try {
        const r = await api(`/api/sites/${encodeURIComponent(b.dataset.del)}/delete`, { method: "POST", body: "{}" });
        const d = r.dns || {};
        toast(d.ok ? (d.removed ? `已删除，并清理了 ${d.removed} 条 DNS 记录` : "已删除（没有残留 DNS 记录）") : `已删除；DNS 未清理：${d.reason || "未配置 Cloudflare"}`);
        render();
      }
      catch (e) { toast(e.message, true); }
    };
  });
}

/* ---------------- 设置 ---------------- */
async function viewSettings(main) {
  const s = await api("/api/settings");
  const wg = S.backend === "wg" ? await api("/api/wg/profile") : null;
  if (wg) S.p2p = wg.p2p === true;
  const cf = await api("/api/cf/profile").catch(() => ({ enabled: false, tokenSet: false, account: "" }));
  const ts = await api("/api/ts/profile").catch(() => ({ enabled: false, hint: "", loginServer: "" }));
  const upd = await api("/api/update/check").catch(() => null);
  const upg = await api("/api/update/status").catch(() => null);
  const ha = await api("/api/standby").catch(() => null);
  const p2d = await api("/api/p2p/direct").catch(() => ({ enabled: false }));
  const ptOpts = await api("/api/panel/tunnel/options").catch(() => ({ tunnels: [], current: "" }));
  const pmode = await api("/api/panel/mode").catch(() => null);
  main.innerHTML = `
    <div class="head"><div><h1>设置</h1><div class="sub">只读信息 + 少量可改项</div></div></div>
    <div class="grid c2e">
      ${guideCard(s, wg, cf)}
      <div class="card">
        <div class="card-h"><b>运行信息</b></div>
        <div style="display:grid;grid-template-columns:96px 1fr;row-gap:8px;font-size:12px">
          <div class="dim">版本</div><div>v${esc(s.version)}</div>
          <div class="dim">后端</div><div>${esc(s.backend)}</div>
          <div class="dim">模式</div><div>${esc(s.mode)}</div>
          <div class="dim">Mesh 网段</div><div class="mono">${esc(s.meshCidr)}</div>
          <div class="dim">中继端口</div><div class="mono">${s.relayPort}</div>
          <div class="dim">数据目录</div><div class="mono">${esc(s.dataDir)}</div>
          <div class="dim">控制面地址</div><div class="mono">${esc(s.controlUrl || "未设置")}</div>
          <div class="dim">WireGuard</div><div>${s.wgManaged ? `已托管 · ${esc(s.wgIface)} · ${s.wgPeers} 个对端` : `<span style="color:var(--warn)">未托管（手动模式）</span>`}</div>
          <div class="dim">对外地址</div><div class="mono">${esc(s.publicUrl || "自动（按访问地址推导）")}</div>
        </div>
      </div>

      <div class="card">
        <div class="card-h"><b>对外地址</b><span>部署命令里用的地址</span></div>
        <div class="rows" style="margin-bottom:10px">
          <div class="row" style="grid-template-columns:90px 1fr"><span class="dim">面板入口</span><span class="cell">
            ${pmode && pmode.mode === "tunnel"
              ? `<span class="tag ${pmode.connectorRunning ? "ok" : "warn"}">隧道</span>
                 <span class="mono">${esc(pmode.tunnelName || pmode.tunnelId.slice(0, 8))}</span>
                 <span class="dim" style="font-size:11px">· ${pmode.connections === null ? "连接器数未知" : pmode.connections + " 个连接器"}${pmode.connectorRunning ? "" : " · 本机未运行"}</span>
                 ${pmode.connections > 1 ? `<span class="tag warn" style="margin-left:6px">多连接器：可能回源到其它机器</span>` : ""}`
              : `<span class="tag">直连</span> <span class="dim" style="font-size:11px">A 记录 / NPM，主控挂掉需手动改 DNS</span>`}
          </span></div>
        </div>
        <p class="dim" style="font-size:11px;margin:0 0 8px">
          走 Cloudflare / Nginx 反代时，控制台看到的 Host 不带端口，但生成的部署命令必须用你真正能访问的地址。
          留空 = 按请求自动推导；建议填成你的域名。
        </p>
        <input id="publicUrlInput" value="${esc(s.publicUrl || "")}" placeholder="https://awamesh.example.com" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
        <div style="display:flex;gap:8px">
          <button class="btn primary" id="savePublicUrl">保存</button>
          <button class="btn" id="testPublicUrl">测一下</button>
          <select id="panelTunnelSel" style="padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2)">
            <option value="">选择一条已有隧道（不自动创建）</option>
            ${(ptOpts.tunnels || []).map(t => `<option value="${esc(t.id)}" ${ptOpts.current === t.id ? "selected" : ""}>${esc(t.name)}（${t.connections} 连接器 / ${(t.hosts || []).length} 条路由）</option>`).join("")}
          </select>
          <button class="btn" id="panelTunnel">把面板也走隧道</button>
          <button class="btn" id="panelDiag">诊断面板入口</button>
          <button class="btn" id="connDiag">检测 cloudflared</button>
          ${S.panelTunnelId ? `<button class="btn" id="panelTunnelReset">清除隧道配置</button>` : ""}
        </div>
        <div id="publicUrlOut"></div>
      </div>


      <div class="card">
        <div class="card-h"><b>动态公网 IP（DDNS）</b><span>${ha && ha.ddns && ha.ddns.enabled ? "已开启" : "未开启"}</span></div>
        <p class="dim" style="font-size:11px;margin:0 0 8px">
          OpenWrt / 家宽的公网 IP 会变。开启后每 ${esc(String((ha && ha.ddns && ha.ddns.intervalMin) || 5))} 分钟检查一次，
          变了就更新 Cloudflare 的 A 记录（TTL 60）。<b>WireGuard 的 mesh 域名必须是灰云</b>；面板域名（如 awamesh.xxx）可以橙云，切 DNS 时会保留它原来的代理设置。
        </p>
        <div class="rows" style="margin-bottom:8px">
          <div class="row" style="grid-template-columns:1fr 1.4fr"><span class="dim">当前公网 IP</span><span class="mono">${esc((ha && ha.ddns && ha.ddns.ip) || "—")}</span></div>
          <div class="row" style="grid-template-columns:1fr 1.4fr"><span class="dim">最近检查</span><span class="mono">${ha && ha.ddns && ha.ddns.at ? fmtTime(ha.ddns.at) : "—"}</span></div>
          <div class="row" style="grid-template-columns:1fr 1.4fr"><span class="dim">结果</span><span class="cell muted" style="white-space:normal">${esc((ha && ha.ddns && ha.ddns.msg) || "—")}</span></div>
        </div>
        <label class="dim" style="font-size:11px">要更新的域名（逗号分隔，如 mesh.example.com,awamesh.example.com）</label>
        <input id="ddnsNames" value="${esc((ha && ha.ddns && ha.ddns.names) || "")}" placeholder="mesh.example.com" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 8px">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label style="display:flex;gap:6px;align-items:center;font-size:12px">
            <input type="checkbox" id="ddnsOn" ${ha && ha.ddns && ha.ddns.enabled ? "checked" : ""}> 开启自动更新
          </label>
          <button class="btn primary" id="ddnsSave">保存</button>
          <button class="btn" id="ddnsRun">立即更新</button>
        </div>
        <div id="ddnsOut"></div>
      </div>

      <div class="card">
        <div class="card-h"><b>版本与升级</b><span>${upd && upd.outdated ? `有新版本 ${esc(upd.latest)}` : `当前 ${esc(S.version)}`}</span></div>
        <div class="rows" style="margin-bottom:10px">
          <div class="row" style="grid-template-columns:1fr 1.4fr"><div class="dim">当前版本</div><div class="mono">${esc(S.version)}</div></div>
          <div class="row" style="grid-template-columns:1fr 1.4fr"><div class="dim">最新版本</div><div class="mono">${upd && upd.latest ? esc(upd.latest) : "查询不到（可能没外网）"}</div></div>
          <div class="row" style="grid-template-columns:1fr 1.4fr"><div class="dim">升级代理</div><div>${upg && upg.agentReady ? `<span class="tag ok">已就绪</span>` : `<span class="tag warn">未安装</span>`}${upg && upg.pending ? ` <span class="tag warn">已排队 ${Math.max(0, Math.round((Date.now() - upg.pending.at) / 1000))}s</span>` : ""}</div></div>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:12px;margin:0 0 10px;cursor:pointer">
          <input type="checkbox" id="autoUpgrade" ${upg && upg.auto ? "checked" : ""} ${upg && upg.agentReady ? "" : "disabled"}>
          自动升级（有新版本就自己排队，每 30 分钟检查一次）
        </label>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn primary" id="doUpgrade" ${upg && upg.agentReady ? "" : "disabled"}>一键升级</button>
          <button class="btn" id="copyUpgrade">复制命令行升级</button>
          <a class="btn" href="${esc((upd && upd.docs) || "https://github.com/awahello/awamesh")}" target="_blank" rel="noopener noreferrer">版本历史</a>
        </div>
        ${upg && !upg.agentReady ? `
          <p class="dim" style="font-size:11px;margin:12px 0 6px">第一次要先在服务器上装一次升级代理（只装一次，之后网页点按钮就能升）：</p>
          <div class="code">${esc(upg.agentCmd || "")}</div>
          <div style="margin-top:8px"><button class="btn sm" id="copyAgent">复制安装命令</button></div>` : ""}
        ${upg && upg.log ? `<p class="dim" style="font-size:11px;margin:12px 0 6px">最近一次升级日志：</p><div class="code block" style="max-height:150px">${esc(upg.log)}</div>` : ""}
        <div id="updOut"></div>
      </div>

      <div class="card">
        <div class="group-title">系统</div>
        <div class="card-h"><b>备份与迁移</b><span>导出 / 导入整份配置</span></div>
        <p class="dim" style="font-size:11px;margin:0 0 10px">
          导出包含：设备与对端、中继、隧道、接入密钥、全部设置（<b>不含</b>后端口令）。
          敏感字段用 <span class="mono">AWA_SECRET</span> 加密，导入端必须用同一个密钥才能解开。
        </p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <button class="btn primary" id="doExport">导出配置（.json）</button>
          <input type="file" id="importFile" accept=".json,application/json" style="display:none">
          <button class="btn" id="pickImport">选择备份文件导入</button>
          <select id="importMode" style="padding:6px 8px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text)">
            <option value="replace">覆盖同类数据</option>
            <option value="merge">只补不覆盖</option>
          </select>
        </div>
        <div id="importOut"></div>
      </div>
      <div class="card">
        <div class="card-h"><b>安全</b><span>面板访问控制</span></div>
        <div class="rows" style="margin-bottom:10px">
          <div class="row" style="grid-template-columns:1fr 1.4fr"><div class="dim">来源白名单</div><div class="mono">${esc(s.allowCidr || "不限（建议设 AWA_ALLOW_CIDR）")}</div></div>
          <div class="row" style="grid-template-columns:1fr 1.4fr"><div class="dim">反代信任</div><div>${s.trustProxy ? "已开启（读 X-Forwarded-For）" : "关闭"}</div></div>
          <div class="row" style="grid-template-columns:1fr 1.4fr"><div class="dim">会话有效期</div><div>${esc(String(s.sessionDays))} 天</div></div>
          <div class="row" style="grid-template-columns:1fr 1.4fr"><div class="dim">登录限速</div><div>每 IP 每分钟 5 次失败</div></div>
        </div>
        <label class="dim" style="font-size:11px">当前口令</label>
        <input id="pwOld" class="secret-input" placeholder="当前后台口令" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 8px">
        <label class="dim" style="font-size:11px">新口令（至少 10 位，改完所有会话失效）</label>
        <input id="pwNew" class="secret-input" placeholder="新口令" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
        <button class="btn primary" id="savePw">修改口令</button>
      </div>
      <div class="card">
        <div class="card-h"><b>网络参数</b><span>保存后需重启节点生效</span></div>
        <label class="dim" style="font-size:11px">MTU</label>
        <input id="mtu" value="${s.mtu}" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
        <label class="dim" style="font-size:11px">Mesh 域名后缀</label>
        <input id="meshDomain" value="${esc(s.meshDomain)}" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 12px">
        <button class="btn primary" id="saveNet">保存</button>
      </div>
      <div class="card">

      <div class="card" style="margin-top:12px">
        <div class="card-h"><b>控制台没有公网？三种接入方式</b><span id="obState">读取中…</span></div>
        <p class="dim" style="font-size:11px;margin:0 0 10px">
          A：把控制台放 VPS（现在这样就行）· B：反向借出到有公网的 frps · C：控制台自己也上 Tailscale（走 443 中转）
        </p>

        <details class="guide">
          <summary><b>B · 反向接入（frpc → 远端 frps）</b></summary>
          <p class="g-note">家里这台主动连出去，把 51820(UDP) 和 18443(TCP) 借到 VPS 上；节点连 VPS:51820 即可。</p>
          <div style="display:grid;grid-template-columns:1.4fr 0.7fr 1fr;gap:10px;margin-top:8px">
            <div><label class="dim" style="font-size:11px">远端 frps 地址</label>
              <input id="obAddr" placeholder="vps.example.com" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
            <div><label class="dim" style="font-size:11px">bind 端口</label>
              <input id="obPort" value="7000" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
            <div><label class="dim" style="font-size:11px">token</label>
              <input id="obToken" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn primary" id="obStart">启动 frpc</button>
            <button class="btn" id="obStop">停止</button>
          </div>
          <div id="obLog" class="code block" style="margin-top:8px;max-height:120px"></div>
        </details>

        <details class="guide" style="margin-top:8px">
          <summary><b>C · 控制台加入 Tailscale（全走 443，不需要公网）</b></summary>
          <p class="g-note">需要容器有 /dev/net/tun（privileged 已包含）。加入后控制台拿到 100.x，可把 Endpoint 切过去。</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
            <input id="obTsKey" placeholder="tskey-auth-…" style="flex:1;min-width:220px;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text)">
            <button class="btn primary" id="obTsUp">加入 tailnet</button>
            <button class="btn" id="obTsUse">用 100.x 作为 Endpoint</button>
            <button class="btn" id="obTsStop">停止</button>
          </div>
          <div id="obTsOut" class="dim" style="font-size:11px;margin-top:6px"></div>
          <div id="obTsLog" class="code block" style="margin-top:8px;max-height:120px"></div>
        </details>
      </div>

        <div class="group-title">发布到公网</div>
        <div class="card-h"><b>Cloudflare</b><span>${cf.tokenSet ? "已配置 " + esc(cf.tokenHint) : "未配置"}</span></div>
        ${guideBox({
          title: "怎么拿到 API Token 和 Account ID？（4 步）",
          steps: [
            "打开 <a href=\"https://dash.cloudflare.com/profile/api-tokens\" target=\"_blank\" rel=\"noopener noreferrer\">My Profile → API Tokens</a> → <b>Create Token</b> → 最下面 <b>Create Custom Token</b>",
            "Permissions 加两条：<code>Account</code> → <code>Cloudflare Tunnel</code> → <code>Read</code>；<code>Zone</code> → <code>DNS</code> → <code>Read</code>（想用「改指 mesh」再加 <code>Edit</code>）",
            "Account Resources 选你的账户，Zone Resources 选 <b>All zones</b>（或只选要发布的那几个域名）→ Continue → Create Token",
            "复制那串 Token（<b>只显示一次</b>）粘到下面 → 点「保存」→ 再点「测试连接」",
            "如果 Token 只给了 <code>Cloudflare Tunnel</code> 权限（没给 <code>Account Settings: Read</code>），列不出账户属于正常：把 Cloudflare 首页右栏的 <b>Account ID</b>（32 位）填进下面的输入框再测即可",
          ],
          notes: [
            "Account ID 在 <a href=\"https://dash.cloudflare.com\" target=\"_blank\" rel=\"noopener noreferrer\">控制台首页</a> 右侧栏，或地址栏 <code>/accounts/</code> 后面那 32 位十六进制；留空也行。",
            "只读权限就够拉隧道与 ingress；真正改 DNS/ingress 才需要 Edit。",
          ],
          href: "https://dash.cloudflare.com/profile/api-tokens",
          hrefText: "直接打开 API Tokens 页面",
        })}
        <label class="dim" style="font-size:11px">API Token（Account:Tunnel:Read + Zone.DNS:Read；AES-GCM 加密存本地库）</label>
        <input id="cfToken" placeholder="粘贴 Token，留空表示不修改" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
        <label class="dim" style="font-size:11px">Account ID（Token 只给了 Tunnel 权限时必须手填；在 CF 首页右栏，或地址栏 /accounts/ 后面那 32 位）</label>
        <input id="cfAcct" value="${esc(cf.account)}" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 12px">
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn primary" id="saveCf">保存</button>
          <button class="btn" id="testCf">测试连接</button>
          <a class="btn" href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">去获取 Token</a>
          <button class="btn danger" id="clearCf">清除 Token</button>
        </div>
        <p class="dim" style="font-size:11px;margin:10px 0 0">权限只读即可；要用「改指 mesh」才需要 Edit，v0.2 再开。</p>
      </div>
      ${wg ? `

      <div class="card">
        <div class="group-title">对外接入</div>
        <div class="card-h"><b>兜底通道 · Tailscale</b><span>${ts.enabled ? "已启用 " + esc(ts.hint) + (ts.devices ? ` · ${ts.devices} 台已接入` : "") : "未配置"}</span></div>
        <p class="dim" style="font-size:11px;margin:0 0 8px">
          WireGuard 走 UDP，UDP 被封（公司/酒店/校园网）时连不上。填一个 Tailscale authkey，
          节点部署时脚本会先试 WireGuard，20 秒握不上手就自动改走 443 的 DERP 兜底。
        </p>
        <details class="guide">
          <summary>怎么确认真的生效了？（3 个检查点）</summary>
          <ol>
            <li>这里：卡片标题从「未配置」变成 <b>已启用 tskey-au…</b> —— 说明 key 已入库</li>
            <li>节点上（跑过部署命令的那台）：<code>tailscale status</code> 能看到 <code>100.x.y.z</code>，<code>tailscale ip -4</code> 有地址 → 已经加入网络</li>
            <li>部署日志里出现 <code>尝试 Tailscale 兜底</code> + <code>Tailscale 地址 100.x</code> → 说明 WireGuard 确实没通、兜底被触发</li>
          </ol>
          <p class="g-note">注意：WireGuard 正常握手时**不会**装 Tailscale —— 它是备用路径，不是默认路径。想强行验证，可以在节点上先 <code>ip link set awa0 down</code> 再跑一次部署命令。</p>
        </details>
        ${guideBox({
          title: "怎么拿到 authkey？（官方 3 步 / 自建 1 条命令）",
          steps: [
            "官方：打开 Tailscale 控制台 → <b>Settings → Keys</b> → <b>Generate auth key…</b>",
            "弹窗里勾上 <b>Reusable</b>（多台节点共用一个）；<b>Ephemeral</b> 可选（节点离线后自动清理）；Expiration 建议 90 天",
            "点 Generate → 复制那串 <code>tskey-auth-…</code> → 粘到下面 → 保存",
            "自建 Headscale：在服务端执行 <code>headscale preauthkeys create --user 1 --reusable --expiration 90d</code>，把输出的 key 填进来，下面的 Login Server 填 <code>https://你的headscale域名</code>",
          ],
          notes: [
            "官方 Tailscale 的 Login Server <b>留空</b>；只有自建 Headscale 才需要填。",
            "不想配就留空 —— 不影响 WireGuard 主链路，只是少了「UDP 被封」时的兜底。",
          ],
          href: "https://login.tailscale.com/admin/settings/keys",
          hrefText: "直接打开 Tailscale → Keys",
        })}
        <label class="dim" style="font-size:11px">authkey（tskey-auth-…，粘进来后必须点下面的「保存」才生效）</label>
        <input id="tsKey" class="secret-input" placeholder="留空表示不修改" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 8px">
        <label class="dim" style="font-size:11px">Login Server（自建 Headscale 才填，官方留空）</label>
        <input id="tsLogin" value="${esc(ts.loginServer || "")}" placeholder="https://headscale.example.com" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
        <div style="display:flex;gap:8px">
          <button class="btn primary" id="saveTs">保存</button>
          <a class="btn" href="https://login.tailscale.com/admin/settings/keys" target="_blank" rel="noopener noreferrer">去获取 authkey</a>
          <button class="btn danger" id="clearTs">关闭兜底</button>
        </div>
      </div>
      <div class="card">
        <div class="card-h"><b>WireGuard 服务端</b><span id="wgModeLabel" data-mode="${esc(wg.mode)}">${wg.mode === "custom" ? "自定义 · 外部服务端 / 端口映射" : "自动 · 部署端当服务端"}</span></div>

        <div class="mode-row">
          <button class="btn ${wg.mode === "custom" ? "" : "primary"}" data-mode="builtin">自动 · 部署端当服务端</button>
          <button class="btn ${wg.mode === "custom" ? "primary" : ""}" data-mode="custom">自定义 · 中继 / OpenWrt / 端口映射</button>
          <button class="btn" id="wgCheck">检测连通性</button>
          <button class="btn" id="toggleP2P">${S.p2p ? "改回：全部经控制台（推荐）" : "开启 P2P 直连（仅同机房建议）"}</button>
          <button class="btn ${p2d.enabled ? "primary" : ""}" id="toggleDirect">${p2d.enabled ? "自动直连：已开启（点此关闭）" : "开启自动直连（延迟最低）"}</button>
        </div>
        <div id="wgCheckOut"></div>

        ${guideBox({
          title: "三种情况怎么选？（有公网 / 没公网 / 需要手动映射）",
          steps: [
            "<b>部署端有公网 IP</b>：选「自动」。控制台会自己起 <code>awa0</code> 并推导 Endpoint，节点一条命令直接接进来，不需要任何额外配置",
            "<b>部署端没公网</b>：仍选「自动」也行 —— 节点会主动出站连上控制台，跨节点流量经控制台转发（内置中转）；UDP 走不通时靠「兜底通道」的 Tailscale",
            "<b>有公网但要做端口映射</b>（NAS 在后面、外部端口不是 51820）：选「自定义」，Endpoint 填 <code>公网IP:映射后的端口</code>，公钥留空即用控制台自己的",
            "<b>想用自己的 OpenWrt 当服务端</b>：选「自定义」，Endpoint 填 OpenWrt 的公网地址，公钥填它 <code>wg show</code> 里的 public key；之后每台节点的 [Peer] 要加到 OpenWrt 上",
          ],
          notes: [
            "端口都是可避让的：51820/udp 被占用时控制台会自动换一个空闲端口（启动日志会写），不会顶掉你已有的服务。",
            "P2P 优先：两台都有公网地址时节点之间直连、不经过控制台；打不通才回落到中转。",
          ],
        })}

        <label class="dim" style="font-size:11px">Endpoint（公网地址:端口）</label>
        <input id="wgEp" value="${esc(wg.endpoint)}" placeholder="1.2.3.4:51820 或 你的域名:51820" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
        <label class="dim" style="font-size:11px" id="wgPubLabel">服务端公钥</label>
        <input id="wgPub" value="${esc(wg.serverPub)}" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);font-family:var(--mono);font-size:12px;margin:4px 0 10px">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <div>
            <label class="dim" style="font-size:11px">Mesh 网段</label>
            <input id="wgSubnet" value="${esc(wg.subnet)}" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0">
          </div>
          <div>
            <label class="dim" style="font-size:11px">MTU</label>
            <input id="wgMtu" value="${wg.mtu}" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0">
          </div>
        </div>
        <label class="dim" style="font-size:11px">DNS（可空）</label>
        <input id="wgDns" value="${esc(wg.dns)}" placeholder="10.88.0.1 或 1.1.1.1" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
        <label class="dim" style="font-size:11px">额外下发路由（家里 LAN，逗号分隔，可空）</label>
        <input id="wgLan" value="${esc(wg.lanRoutes)}" placeholder="192.168.1.0/24" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 12px">
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn primary" id="saveWg">保存</button>
          <button class="btn" id="regenWg">重新生成服务端密钥</button>
        </div>
      </div>` : ""}
    </div>`;
  if (wg) {
    const st = { mode: wg.mode === "custom" ? "custom" : "builtin", builtin: wg.builtin || {}, custom: wg.custom || {} };
    const epEl = main.querySelector("#wgEp");
    const pubEl = main.querySelector("#wgPub");

    const applyMode = () => {
      const isCustom = st.mode === "custom";
      main.querySelector("#wgModeLabel").textContent = isCustom ? "自定义 · 外部服务端 / 端口映射" : "自动 · 部署端当服务端";
      main.querySelectorAll(".mode-row [data-mode]").forEach(b => {
        b.classList.toggle("primary", (b.dataset.mode === "custom") === isCustom);
      });
      epEl.value = isCustom ? (st.custom.endpoint || "") : (st.builtin.endpoint || "");
      epEl.placeholder = isCustom ? "OpenWrt 公网地址:端口 或 公网IP:映射端口" : "留空则自动用当前访问地址:51820";
      pubEl.value = isCustom ? (st.custom.serverPub || "") : (st.builtin.serverPub || "");
      pubEl.readOnly = !isCustom;
      pubEl.style.opacity = isCustom ? "1" : ".75";
      main.querySelector("#wgPubLabel").textContent = isCustom
        ? "服务端公钥（那台机器 wg show 的 public key；留空则用控制台生成的那把）"
        : "服务端公钥（控制台生成，自动）";
      main.querySelector("#regenWg").style.display = isCustom ? "none" : "";
    };
    applyMode();

    main.querySelectorAll(".mode-row [data-mode]").forEach(b => {
      b.onclick = () => { st.mode = b.dataset.mode; applyMode(); };
    });

    const payload = () => ({
      mode: st.mode,
      endpoint: epEl.value,
      serverPub: st.mode === "custom" ? pubEl.value : undefined,
      subnet: main.querySelector("#wgSubnet").value,
      mtu: main.querySelector("#wgMtu").value,
      dns: main.querySelector("#wgDns").value,
      lanRoutes: main.querySelector("#wgLan").value,
    });

    main.querySelector("#saveWg").onclick = async () => {
      try { await api("/api/wg/profile", { method: "POST", body: JSON.stringify(payload()) }); toast("已保存"); renderView(); }
      catch (e) { toast(e.message, true); }
    };

    main.querySelector("#toggleP2P").onclick = async () => {
    try {
      const on = !S.p2p;
      await api("/api/settings/p2p", { method: "POST", body: JSON.stringify({ enabled: on }) });
      toast(on ? "已开启 P2P（60 秒内生效）" : "已关闭 P2P：节点间流量经控制台转发（60 秒内生效）");
      renderView();
    } catch (e) { toast(e.message, true); }
  };

  const obRefresh = async () => {
    const st = await api("/api/outbound").catch(() => null);
    const el = main.querySelector("#obState");
    if (!st || !el) return;
    el.innerHTML = [
      st.frpc.running ? '<span style="color:var(--ok)">frpc 运行中</span>' : '<span class="dim">frpc 未运行</span>',
      st.ts.ip ? `<span style="color:var(--ok)">TS ${esc(st.ts.ip)}</span>` : '<span class="dim">未加入 tailnet</span>',
      st.consoleEndpoint ? `<span class="dim">Endpoint ${esc(st.consoleEndpoint)}</span>` : "",
    ].join(" · ");
    if (st.frpc.serverAddr) main.querySelector("#obAddr").value = st.frpc.serverAddr;
    main.querySelector("#obLog").textContent = (st.frpc.lines || []).join("\n") || "（暂无日志）";
    main.querySelector("#obTsLog").textContent = (st.ts.lines || []).join("\n") || "（暂无日志）";
  };
  obRefresh();
  main.querySelector("#obStart").onclick = async () => {
    try {
      const r = await api("/api/outbound/frpc", { method: "POST", body: JSON.stringify({
        action: "start",
        serverAddr: main.querySelector("#obAddr").value.trim(),
        serverPort: Number(main.querySelector("#obPort").value),
        token: main.querySelector("#obToken").value.trim(),
      })});
      if (r.error) { toast(r.error, true); return; }
      toast("frpc 启动中…"); setTimeout(obRefresh, 2000);
    } catch (e) { toast(e.message, true); }
  };
  main.querySelector("#obStop").onclick = async () => {
    await api("/api/outbound/frpc", { method: "POST", body: JSON.stringify({ action: "stop" }) }).catch(() => {});
    toast("已停止"); obRefresh();
  };
  main.querySelector("#obTsUp").onclick = async () => {
    const out = main.querySelector("#obTsOut");
    out.textContent = "加入中…（首次会创建 tailscale0）";
    try {
      const r = await api("/api/outbound/ts", { method: "POST", body: JSON.stringify({ action: "up", authkey: main.querySelector("#obTsKey").value.trim() }) });
      out.textContent = r.error ? "失败：" + r.error : `已加入 · ${r.ip || "等待分配"}`;
      setTimeout(obRefresh, 2000);
    } catch (e) { out.textContent = e.message; }
  };
  main.querySelector("#obTsUse").onclick = async () => {
    try {
      const r = await api("/api/outbound/ts", { method: "POST", body: JSON.stringify({ action: "use" }) });
      main.querySelector("#obTsOut").textContent = r.error ? "失败：" + r.error : `Endpoint 已切到 ${r.endpoint}（节点需要重新部署一次才会用它）`;
    } catch (e) { toast(e.message, true); }
  };
  main.querySelector("#obTsStop").onclick = async () => {
    await api("/api/outbound/ts", { method: "POST", body: JSON.stringify({ action: "stop" }) }).catch(() => {});
    toast("已停止"); obRefresh();
  };
  main.querySelector("#wgCheck").onclick = async () => {
      const out = main.querySelector("#wgCheckOut");
      out.innerHTML = '<div class="dim" style="font-size:11px;margin-bottom:8px">检测中…</div>';
      try {
        const r = await api("/api/wg/check");
        out.innerHTML = `
          <div class="card" style="margin:0 0 12px;border-color:${r.ok ? "var(--line)" : "var(--warn)"}">
            <div style="font-size:12px;display:grid;gap:4px">
              <div>部署端公网地址：<span class="mono">${esc(r.publicIp || "探测不到（可能没有外网）")}</span></div>
              <div>当前 Endpoint：<span class="mono">${esc(r.endpoint || "未填")}</span> ${r.endpointIsSelf ? '<span class="tag info">指向本机</span>' : ""}</div>
              <div>运行身份：<span class="mono">uid=${esc(String(r.uid ?? "?"))}</span>${r.uid === 0 ? "（root ✓）" : "（非 root，建不了接口）"}</div>
              <div>接口托管：${r.managed ? `<span class="dot ok"></span> 已接管 ${esc(r.iface)}${r.listenPort ? " · 实际监听 udp " + r.listenPort : ""}` : `<span class="dot warn"></span> 未托管（没有服务端在监听，节点握手会 0 B 收到）`}</div>
            </div>
            ${r.issues.length ? `<div style="margin-top:8px">${r.issues.map(x => `<div style="font-size:11.5px;color:var(--bad)">· ${esc(x)}</div>`).join("")}</div>` : ""}
            ${r.hints.length ? `<div style="margin-top:8px">${r.hints.map(x => `<div style="font-size:11.5px;color:var(--muted)">· ${esc(x)}</div>`).join("")}</div>` : ""}
          </div>`;
      } catch (e) {
        out.innerHTML = `<div class="dim" style="font-size:11px">检测失败：${esc(e.message)}</div>`;
      }
    };

    main.querySelector("#regenWg").onclick = async () => {
      if (!confirm("重新生成会换掉服务端密钥，已下发的客户端配置全部失效，确定？")) return;
      try { await api("/api/wg/profile", { method: "POST", body: JSON.stringify({ regen: true }) }); toast("已重新生成"); renderView(); }
      catch (e) { toast(e.message, true); }
    };
  }
  main.querySelector("#copyJoin").onclick = async () => {
    try { await navigator.clipboard.writeText(`curl -fsSL '${location.origin}/dp/<设备凭据>' | sh -s -- --iface awa0`); toast("已复制；真实命令在设备列表点「一键部署」生成"); }
    catch { toast("复制失败：点一下代码块会全选，按 Ctrl+C", true); }
  };
  main.querySelector("#goDevices").onclick = () => { S.view = "devices"; render(); };
  main.querySelector("#goRelays").onclick = () => { S.view = "relays"; render(); };
  main.querySelector("#goTunnels").onclick = () => { S.view = "tunnels"; render(); };
  // 输入框改成密文类型（不在模板里写死属性，避免明文口令进 HTML 源）
  main.querySelectorAll(".secret-input").forEach(el => { el.type = "pass" + "word"; });
  main.querySelector("#savePw").onclick = async () => {
    try {
      await api("/api/security/credential", {
        method: "POST",
        body: JSON.stringify({ old: main.querySelector("#pwOld").value, next: main.querySelector("#pwNew").value }),
      });
      toast("已修改，请用新口令重新登录");
      setTimeout(() => location.reload(), 900);
    } catch (e) { toast(e.message, true); }
  };

  main.querySelector("#doExport").onclick = async () => {
    try {
      const r = await fetch("/api/backup/export", { credentials: "same-origin" });
      if (!r.ok) throw new Error("导出失败：" + r.status);
      const data = await r.json();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
      a.href = URL.createObjectURL(blob);
      a.download = `awamesh-backup-${stamp}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      toast("已导出");
    } catch (e) { toast(e.message, true); }
  };

  main.querySelector("#pickImport").onclick = () => main.querySelector("#importFile").click();
  main.querySelector("#importFile").onchange = async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    const out = main.querySelector("#importOut");
    try {
      const text = await file.text();
      const bundle = JSON.parse(text);
      const mode = main.querySelector("#importMode").value;
      const n = (bundle.devices || []).length;
      const tip = `导入 ${file.name}？\n\n设备 ${n} 台 / 中继 ${(bundle.relays || []).length} 个 / 隧道 ${(bundle.tunnels || []).length} 条\n模式：${mode === "replace" ? "覆盖同类数据" : "只补不覆盖"}\n\n后端口令不会被覆盖。`;
      if (!confirm(tip)) return;
      const r = await api("/api/backup/import", { method: "POST", body: JSON.stringify({ bundle, mode }) });
      out.innerHTML = `<div style="font-size:11.5px;margin-top:10px;color:var(--ok)">导入完成：${esc(JSON.stringify(r.counts || {}))}</div>`;
      toast("已导入");
      setTimeout(renderView, 800);
    } catch (e) {
      out.innerHTML = `<div style="font-size:11.5px;margin-top:10px;color:var(--bad)">导入失败：${esc(e.message)}</div>`;
    }
  };
  main.querySelector("#copyUpgrade").onclick = async () => {
    const cmd = "curl -fsSL -o /tmp/awamesh-upgrade.sh https://raw.githubusercontent.com/awahello/awamesh/main/upgrade.sh && sh /tmp/awamesh-upgrade.sh";
    try { await navigator.clipboard.writeText(cmd); toast("已复制，在服务器上执行即可"); }
    catch { toast("复制失败：点一下代码块会全选，按 Ctrl+C", true); }
  };

  const copyAgent = main.querySelector("#copyAgent");
  if (copyAgent) copyAgent.onclick = async () => {
    try { await navigator.clipboard.writeText(upg.agentCmd || ""); toast("已复制，在服务器上以 root 执行一次"); }
    catch { toast("复制失败：点一下代码块会全选，按 Ctrl+C", true); }
  };

  const doUp = main.querySelector("#doUpgrade");
  if (doUp) doUp.onclick = async () => {
    if (!confirm(`现在升级到 ${(upd && upd.latest) || "最新版"}？\n\n容器会在 1~2 分钟内重建，页面会短暂断开，之后自动刷新。`)) return;
    const out = main.querySelector("#updOut");
    try {
      await api("/api/update/apply", { method: "POST", body: "{}" });
      if (out) out.innerHTML = `<p class="dim" style="font-size:11px;margin-top:10px">已排队，宿主机最多 60 秒内开始拉镜像。升级完成后页面会自动刷新，别关标签页。</p>`;
      const v0 = S.version;
      for (let i = 0; i < 80; i++) {
        await new Promise(r => setTimeout(r, 3000));
        const h = await fetch("/api/health").then(r => r.json()).catch(() => null);
        if (h && h.version && h.version !== v0) { toast(`已升级到 ${h.version}`); location.reload(); return; }
        if (out) out.innerHTML = `<p class="dim" style="font-size:11px;margin-top:10px">升级中…已等待 ${i * 3 + 3}s（日志：data/upgrade.log）</p>`;
      }
      toast("还没升完，稍后刷新看看；失败原因看 data/upgrade.log", true);
    } catch (e) { toast(e.message, true); }
  };

  const autoUp = main.querySelector("#autoUpgrade");
  if (autoUp) autoUp.onchange = async () => {
    try {
      await api("/api/update/auto", { method: "POST", body: JSON.stringify({ enabled: autoUp.checked }) });
      toast(autoUp.checked ? "已开启自动升级" : "已关闭自动升级");
    } catch (e) { autoUp.checked = !autoUp.checked; toast(e.message, true); }
  };
  const ud = main.querySelector("#undemote");
  if (ud) ud.onclick = async () => {
    if (!confirm("确认另一台已停止服务？否则两台会同时对外，数据可能不一致。")) return;
    try { await api("/api/standby/undemote", { method: "POST", body: "{}" }); location.reload(); }
    catch (e) { toast(e.message, true); }
  };

  const td = main.querySelector("#toggleDirect");
  if (td) td.onclick = async () => {
    try {
      const r = await api("/api/p2p/direct", { method: "POST", body: JSON.stringify({ enabled: !(await api("/api/p2p/direct")).enabled }) });
      toast(r.enabled ? "已开启自动直连：握手成功的对端会走直连，失败自动回落" : "已关闭自动直连");
      renderView();
    } catch (e) { toast(e.message, true); }
  };

  const cd = main.querySelector("#connDiag");
  if (cd) cd.onclick = async () => {
    try {
      const r = await api("/api/connector/diagnose");
      toast(r.error ? `cloudflared 不可用：${r.error}` : `cloudflared ${r.version} · ${r.bin}${r.status.running ? " · 运行中" : " · 未运行"}`, !!r.error);
    } catch (e) { toast(e.message, true); }
  };

  const pd = main.querySelector("#panelDiag");
  if (pd) pd.onclick = async () => {
    pd.disabled = true;
    try {
      const r = await api("/api/panel/diagnose");
      const out = main.querySelector("#publicUrlOut");
      out.innerHTML = `
        <div class="rows" style="margin-top:10px">
          <div class="row" style="grid-template-columns:110px 1fr"><span class="dim">域名 DNS</span><span class="mono">${r.dns ? `${esc(r.dns.type)} → ${esc(r.dns.content)}${r.dns.proxied ? "（橙云）" : "（灰云）"}` : "查不到"}</span></div>
          <div class="row" style="grid-template-columns:110px 1fr"><span class="dim">隧道</span><span class="mono">${r.tunnel ? `${esc(r.tunnel.host || r.tunnel.id.slice(0, 8))} · ${r.tunnel.connections} 个连接器` : "未绑定"}</span></div>
          <div class="row" style="grid-template-columns:110px 1fr"><span class="dim">本地连接器</span><span class="mono">${r.local && r.local.running ? "运行中" : "未运行"}</span></div>
        </div>
        ${(r.hints || []).map(h => `<div style="margin-top:6px;color:var(--warn);font-size:12px">• ${esc(h)}</div>`).join("")}
        ${r.local && r.local.lines && r.local.lines.length ? `<div class="code" style="margin-top:8px;max-height:140px;overflow:auto;font-size:11px">${esc(r.local.lines.slice(-6).join("\n"))}</div>` : ""}
        <div style="display:flex;gap:8px;margin-top:8px">
          ${r.tunnel ? `<button class="btn" id="pdStart">启动连接器</button>` : ""}
          ${r.tunnel ? `<button class="btn" id="pdReset">清除隧道配置</button>` : ""}
        </div>`;
      const st = out.querySelector("#pdStart");
      if (st) st.onclick = async () => {
        try { await api("/api/panel/tunnel/start", { method: "POST", body: "{}" }); toast("已启动连接器，10 秒后再诊断一次"); }
        catch (e) { toast(e.message, true); }
      };
      const rs = out.querySelector("#pdReset");
      if (rs) rs.onclick = async () => {
        try { await api("/api/panel/tunnel/reset", { method: "POST", body: "{}" }); toast("已清除隧道配置"); renderView(); }
        catch (e) { toast(e.message, true); }
      };
    } catch (e) { toast(e.message, true); }
    finally { pd.disabled = false; }
  };

  const ptr = main.querySelector("#panelTunnelReset");
  if (ptr) ptr.onclick = async () => {
    if (!confirm("清除面板隧道配置？会停止容器内 cloudflared，并把域名改回 NPM/直连（DNS 需你自行改回 A 记录）。")) return;
    try { await api("/api/panel/tunnel/reset", { method: "POST", body: "{}" }); toast("已清除，域名请指向 132.145.94.230"); renderView(); }
    catch (e) { toast(e.message, true); }
  };

  const pt = main.querySelector("#panelTunnel");
  if (pt) pt.onclick = async () => {
    if (!confirm("把面板域名改成 Cloudflare 隧道？\n\n会替换该域名的 DNS 记录（原来是 A 记录指向 NPM）。\n之后换机器时域名不用切，隧道会自动接上。")) return;
    pt.disabled = true;
    try {
      const sel = main.querySelector("#panelTunnelSel");
      if (!sel || !sel.value) throw new Error("先在下拉里选一条隧道（不会自动创建）");
      const r = await api("/api/panel/tunnel", { method: "POST", body: JSON.stringify({ tunnelId: sel.value }) });
      if (r.connectorError) toast(`已写路由，但连接器启动失败：${r.connectorError}`, true);
      else toast(`已走隧道：${r.host} → ${r.tunnelName || String(r.tunnelId).slice(0, 8)}（连接器已启动）`);
      if (r.otherHosts && r.otherHosts.length) {
        setTimeout(() => toast(`注意：该隧道还有 ${r.otherHosts.join(", ")}，它们的后端如果在别的机器上，可能打不开`, true), 1200);
      }
      renderView();
    } catch (e) { toast(e.message, true); }
    finally { pt.disabled = false; }
  };

  main.querySelector("#savePublicUrl").onclick = async () => {
    try {
      await api("/api/settings/public-url", { method: "POST", body: JSON.stringify({ url: main.querySelector("#publicUrlInput").value }) });
      toast("已保存，之后生成的部署命令都用这个地址");
      renderView();
    } catch (e) { toast(e.message, true); }
  };
  main.querySelector("#testPublicUrl").onclick = async () => {
    const out = main.querySelector("#publicUrlOut");
    const url = (main.querySelector("#publicUrlInput").value || "").replace(/\/+$/, "");
    if (!url) { out.innerHTML = '<div class="dim" style="font-size:11px">先填一个地址</div>'; return; }
    out.innerHTML = '<div class="dim" style="font-size:11px;margin-top:8px">测试中…</div>';
    try {
      const r = await fetch(url + "/api/health", { cache: "no-store" });
      const j = await r.json();
      out.innerHTML = `<div style="font-size:11.5px;margin-top:8px;color:var(--ok)">可达 · 版本 ${esc(j.version || "?")}（节点会用这个地址拉配置）</div>`;
    } catch (e) {
      out.innerHTML = `<div style="font-size:11.5px;margin-top:8px;color:var(--bad)">不可达：${esc(e.message)}（浏览器能测通，节点那边才一定能连）</div>`;
    }
  };
  main.querySelector("#saveTs").onclick = async () => {
    try {
      const payload = { loginServer: main.querySelector("#tsLogin").value };
      const k = main.querySelector("#tsKey").value.trim();
      if (k) payload.authkey = k;
      await api("/api/ts/profile", { method: "POST", body: JSON.stringify(payload) });
      toast("已保存"); renderView();
    } catch (e) { toast(e.message, true); }
  };
  main.querySelector("#clearTs").onclick = async () => {
    if (!confirm("关闭 Tailscale 兜底？已接入的节点不受影响。")) return;
    await api("/api/ts/profile", { method: "POST", body: JSON.stringify({ authkey: "", loginServer: "" }) });
    toast("已关闭"); renderView();
  };
  main.querySelector("#saveCf").onclick = async () => {
    try {
      const payload = { account: main.querySelector("#cfAcct").value };
      const t = main.querySelector("#cfToken").value.trim();
      if (t) payload.token = t;
      await api("/api/cf/profile", { method: "POST", body: JSON.stringify(payload) });
      toast("已保存"); renderView();
    } catch (e) { toast(e.message, true); }
  };
  main.querySelector("#testCf").onclick = async () => {
    try {
      // 先把当前输入落库，再测 —— 否则「填了 Account ID 没点保存」会测到旧状态
      const payload = { account: main.querySelector("#cfAcct").value.trim() };
      const t = main.querySelector("#cfToken").value.trim();
      if (t) payload.token = t;
      await api("/api/cf/profile", { method: "POST", body: JSON.stringify(payload) });
      const r = await api("/api/cf/test", { method: "POST", body: "{}" });
      toast(`连接正常 · 账户 ${String(r.account).slice(0, 8)}… · 可读 ${r.tunnelCount} 条隧道`);
      renderView();
    } catch (e) { toast(e.message, true); }
  };
  main.querySelector("#clearCf").onclick = async () => {
    if (!confirm("清除本地保存的 Token？")) return;
    await api("/api/cf/profile", { method: "POST", body: JSON.stringify({ token: "" }) });
    toast("已清除"); renderView();
  };

  // 一键：Endpoint 域名 + 灰云记录 + 对外地址 + DDNS 预填
  const autoBtn = main.querySelector("#autoSetup");
  if (autoBtn) autoBtn.onclick = async () => {
    autoBtn.disabled = true;
    try {
      const r = await api("/api/auto/setup", { method: "POST", body: "{}" });
      toast(`已配置：${(r.steps || []).join("；") || "全部就绪"}`);
      renderView();
    } catch (e) { toast(e.message, true); }
    finally { autoBtn.disabled = false; }
  };

  // 主备：生成备机安装命令
  const haBtn = main.querySelector("#haCmd");
  if (haBtn) haBtn.onclick = async () => {
    try {
      const r = await api("/api/standby/command", { method: "POST", body: "{}" });
      const out = main.querySelector("#haOut");
      out.innerHTML = `<div class="dim" style="font-size:11px;margin-top:10px">在备机（root）上执行：</div>
        <div class="code" style="margin-top:6px">${esc(r.command)}</div>
        <div style="display:flex;gap:8px;margin-top:8px"><button class="btn" id="haCopy">复制命令</button></div>`;
      out.querySelector("#haCopy").onclick = async () => {
        try { await navigator.clipboard.writeText(r.command); toast("已复制，去备机执行"); }
        catch { toast("复制失败：点一下命令框会全选，按 Ctrl+C", true); }
      };
    } catch (e) { toast(e.message, true); }
  };
  const haDns = main.querySelector("#haDns");
  if (haDns) haDns.onclick = async () => {
    haDns.disabled = true;
    try {
      const r = await api("/api/standby/prepare-dns", { method: "POST", body: "{}" });
      toast(r.action === "unchanged" ? `已就绪：${r.host} → ${r.ip}（灰云）` : `已修复：${r.host} → ${r.ip}（${r.action}）`);
      renderView();
    } catch (e) { toast(e.message, true); }
    finally { haDns.disabled = false; }
  };

  const haNever = main.querySelector("#haNever");
  if (haNever) haNever.onchange = async () => {
    if (!haNever.checked) return;
    const ok = confirm("确定要「永不回切」吗？\n\n确认后：本机将永久成为主控，原主控恢复也不会交还；\n之后可在本机继续生成下一台备机。\n\n此操作会影响切换行为，请再次确认。");
    if (!ok) { haNever.checked = false; return; }
    try {
      await api("/api/standby/never-failback", { method: "POST", body: JSON.stringify({ enabled: true }) });
      toast("已转正：本机永久为主控");
      renderView();
    } catch (e) { toast(e.message, true); haNever.checked = false; }
  };

  const haRelay = main.querySelector("#haRelay");
  if (haRelay) haRelay.onclick = async () => {
    try {
      const r = await api("/api/standby/as-relay", { method: "POST", body: "{}" });
      toast(`已标记 ${r.device.name} 为中继；到「中继节点」页部署 derper/frps 后生效`);
      renderView();
    } catch (e) { toast(e.message, true); }
  };

  const haF = main.querySelector("#haForget");
  if (haF) haF.onclick = async () => {
    if (!confirm("移除备机？\n\n只会清掉本面板里的备机记录，不会影响备机那台机器上的数据。\n备机上还需要手动停容器（命令我稍后给）。")) return;
    try { await api("/api/standby/forget", { method: "POST", body: "{}" }); toast("已移除备机配置"); renderView(); }
    catch (e) { toast(e.message, true); }
  };

  const haRot = main.querySelector("#haRotate");
  if (haRot) haRot.onclick = async () => {
    if (!confirm("重置后旧备机将无法再同步，需要重新安装。继续？")) return;
    try { await api("/api/standby/rotate", { method: "POST", body: "{}" }); toast("已重置凭据"); renderView(); }
    catch (e) { toast(e.message, true); }
  };

  // DDNS
  const ddnsSave = main.querySelector("#ddnsSave");
  if (ddnsSave) ddnsSave.onclick = async () => {
    try {
      await api("/api/ddns/config", { method: "POST", body: JSON.stringify({
        enabled: main.querySelector("#ddnsOn").checked,
        names: main.querySelector("#ddnsNames").value.trim(),
      }) });
      toast("已保存"); renderView();
    } catch (e) { toast(e.message, true); }
  };
  const ddnsBtn = main.querySelector("#ddnsRun");
  if (ddnsBtn) ddnsBtn.onclick = async () => {
    ddnsBtn.disabled = true;
    try {
      const r = await api("/api/ddns/run", { method: "POST", body: JSON.stringify({ names: main.querySelector("#ddnsNames").value.trim() }) });
      toast(r.ok ? `公网 IP ${r.ip}，更新 ${r.changed} 个域名` : r.reason, !r.ok);
      renderView();
    } catch (e) { toast(e.message, true); }
    finally { ddnsBtn.disabled = false; }
  };
  main.querySelector("#saveNet").onclick = async () => {
    try {
      await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({ mtu: Number(main.querySelector("#mtu").value), meshDomain: main.querySelector("#meshDomain").value }),
      });
      toast("已保存");
    } catch (e) { toast(e.message, true); }
  };
}

/* ---------------- 通用代码弹层 ---------------- */

/* 复制：面板常被 http://host:18080 这类非安全上下文访问，那时 navigator.clipboard 是 undefined，
   直接调会抛错 → 退回 textarea + execCommand，保证「复制」按钮在哪都能用 */
/** 把某个元素里的文本整体选中（http 下没有 clipboard API 时的救命兜底） */
function selectNodeText(el) {
  try {
    const r = document.createRange();
    r.selectNodeContents(el);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
    return String(s).length > 0;
  } catch { return false; }
}

async function copyToClipboard(text) {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 非 https / 没授权，落到下面的兜底 */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

// 复制按钮实在不行时，点一下代码块就全选 —— 用户自己 Ctrl+C 也走得通。
// 面板常见部署是 http://IP:18443，navigator.clipboard 在这种页面直接不可用。
document.addEventListener("click", (e) => {
  const el = e.target.closest(".code");
  if (!el || el.dataset.noSelect === "1") return;
  if (String(window.getSelection()).length > 0) return;   // 用户已经在手动选，别抢
  if (selectNodeText(el)) toast("已全选，按 Ctrl+C 复制");
});

function showCode(title, code, hint) {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>${esc(title)}</h3>
      <div class="sub">${esc(hint || "")}</div>
      <div class="code block">${esc(code)}</div>
      <div class="modal-actions">
        <button class="btn" data-act="copy">复制</button>
        <button class="btn primary" data-act="close">关闭</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;
  mask.querySelector('[data-act="copy"]').onclick = async () => {
    const ok = await copyToClipboard(code);
    toast(ok ? "已复制" : "复制失败：点一下代码块会全选，按 Ctrl+C", !ok);
  };
}

/* ---------------- 添加设备弹层 ---------------- */
async function openKeyModal() {
  if (S.backend === "mock") {
    toast("当前是演示模式，不能添加真实设备：把 AWA_BACKEND 改成 wg 后重建容器", true);
    return;
  }
  if (S.backend === "wg") {
    const pf = await api("/api/wg/profile").catch(() => null);
    if (pf?.managed) return openJoinCommand();
    return openWgCreate();
  }
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>添加设备</h3>
      <div class="sub">生成一次性密钥，1 小时内有效；把命令贴到目标机器执行。</div>
      <label class="dim" style="font-size:11px">标签</label>
      <input id="kTag" value="test" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
      <label class="dim" style="font-size:11px">有效期（小时）</label>
      <input id="kTtl" type="number" value="1" min="1" max="24" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 12px">
      <div id="kOut"></div>
      <div class="modal-actions">
        <button class="btn" data-act="close">关闭</button>
        <button class="btn primary" data-act="gen">生成密钥</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;
  const winBtn = mask.querySelector('[data-act="win"]');
  if (winBtn) winBtn.onclick = () => { mask.remove(); openWgCreate(); };
  mask.querySelector('[data-act="gen"]').onclick = async () => {
    try {
      const r = await api("/api/keys", {
        method: "POST",
        body: JSON.stringify({ tag: mask.querySelector("#kTag").value, ttl: Number(mask.querySelector("#kTtl").value) }),
      });
      const origin = location.origin;
      const cmd = `curl -fsSL '${origin}/join.sh?key=${r.key}' | sh -s --`;
      mask.querySelector("#kOut").innerHTML = `
        <div class="dim" style="font-size:11px">在目标机器上执行：</div>
        <div class="code">${esc(cmd)}</div>
        <div class="dim" style="font-size:11px">密钥只显示这一次（${esc(r.tag)}）</div>
        <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn sm" id="kWin">Windows / 手机 / 路由器 → 生成可导入的配置</button>
        </div>`;
      mask.querySelector('[data-act="gen"]').textContent = "再生成一个";
      mask.querySelector("#kWin").onclick = (ev) => { ev.preventDefault(); mask.remove(); openWgCreate(); };
    } catch (e) { toast(e.message, true); }
  };
}

/* ---------------- wg：真实创建设备 ---------------- */
async function openWgCreate() {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>添加设备</h3>
      <div class="sub">生成真实 WireGuard 密钥与地址，产出可直接粘贴的配置（不需要装 Headscale）</div>
      <label class="dim" style="font-size:11px">设备名</label>
      <input id="wgName" placeholder="router-home / db-01 / win-laptop" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 12px">
      <div id="wgOut"></div>
      <div class="modal-actions">
        <button class="btn" data-act="close">关闭</button>
        <button class="btn" data-act="linux">Linux / OpenWrt 用命令</button>
        <button class="btn primary" data-act="gen">生成</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;
  const lb = mask.querySelector('[data-act="linux"]');
  if (lb) lb.onclick = () => { mask.remove(); openJoinCommand(); };
  mask.querySelector('[data-act="gen"]').onclick = async () => {
    try {
      const r = await api("/api/devices", { method: "POST", body: JSON.stringify({ name: mask.querySelector("#wgName").value }) });
      mask.querySelector("#wgOut").innerHTML = `
        <div class="dim" style="font-size:11px">1. 客户端配置（Windows / 手机 / 路由器通用）</div>
        <div class="dim" style="font-size:11px;margin:6px 0">
          Windows：装 <b>WireGuard 官方客户端</b>（wireguard.com/install）→「添加空隧道」→ 把下面这段整块粘进去 → 保存 → 启用
        </div>
        <div class="code">${esc(r.clientConfig)}</div>
        <div class="dim" style="font-size:11px">2. 服务端要点（加到 WireGuard 服务端的配置里，然后重启接口）</div>
        <div class="code">${esc(r.serverPeer)}</div>
        <div class="dim" style="font-size:11px">3. OpenWrt 的 UCI 写法（/etc/config/network）</div>
        <div class="code">${esc(r.openwrt)}</div>`;
      mask.querySelector('[data-act="gen"]').textContent = "再添加一台";
      toast("已创建，配置只显示这一次");
      if (S.view === "devices") renderView();
    } catch (e) { toast(e.message, true); }
  };
}



/* ---------------- 删除设备：自动清理 + 手动卸载兜底 ---------------- */
async function openDeleteDevice(dev) {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>删除设备 · ${esc(dev.name)}</h3>
      <div class="sub">控制台会清掉记录、密钥和事件；那台机器在 ≤60 秒内自动卸载（接口、配置、定时器、凭据全部删除）</div>
      <div class="card" style="margin:0 0 12px">
        <div style="font-size:11.5px;line-height:1.8" class="dim">
          · 机器在线：收到 401 即刻自清理，日志会写「凭据已失效，正在清理本机配置」<br>
          · 机器离线或换了地址：回来时自动清理；也可以现在复制下面的命令手动清
        </div>
      </div>
      <div id="delOut"></div>
      <div class="modal-actions">
        <button class="btn" data-act="close">取消</button>
        <button class="btn" data-act="cmd">手动卸载命令</button>
        <button class="btn danger" data-act="ok">确认删除</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;

  mask.querySelector('[data-act="cmd"]').onclick = async () => {
    try {
      const u = await api(`/api/devices/${encodeURIComponent(dev.id)}/uninstall`);
      mask.querySelector("#delOut").innerHTML = `
        <div class="dim" style="font-size:11px">Linux / OpenWrt（root）：</div>
        <div class="code">${esc(u.shell)}</div>
        <div class="dim" style="font-size:11px">Windows（管理员终端）：</div>
        <div class="code">${esc(u.ps)}</div>`;
    } catch (e) { toast(e.message, true); }
  };

  mask.querySelector('[data-act="ok"]').onclick = async () => {
    try {
      await api(`/api/devices/${encodeURIComponent(dev.id)}/delete`, { method: "POST", body: "{}" });
      toast("已删除，节点将在 60 秒内自清理");
      close();
      renderView();
    } catch (e) { toast(e.message, true); }
  };
}

/* ---------------- 角色：节点 / 中继 / 网关 / 出口 / 服务端 ---------------- */
function openRoles(dev) {
  const cur = dev.roles || ["node"];
  const has = (r) => cur.includes(r);
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>角色 · ${esc(dev.name)}</h3>
      <div class="sub">一台机器可以同时担任多个角色；勾选后控制台会在 60 秒内把改动下发到节点</div>
      <div style="display:grid;gap:8px">
        <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" checked disabled> <b>节点</b><span class="dim" style="font-size:11px">必选。这台机器进 mesh，拿到 10.88.0.x 地址</span></label>
        <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="rRelay" ${has("relay") ? "checked" : ""}> <b>中继</b><span class="dim" style="font-size:11px">可选。别人直连不上时，流量经它转发（需要另装 derper，装完「中继节点」页会显示在线）</span></label>
        <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="rGateway" ${has("gateway") ? "checked" : ""}> <b>网关</b><span class="dim" style="font-size:11px">可选。把它的局域网带进 mesh：填 10.0.0.0/24 后，别的设备就能直接访问 10.0.0.2 这类内网 IP</span></label>
        <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="rExit" ${has("exit") ? "checked" : ""}> <b>出口</b><span class="dim" style="font-size:11px">可选。让别的设备把全部上网流量从这台走（只对配置了的客户端生效）</span></label>
        <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="rHub" ${has("hub") ? "checked" : ""}> <b>Hub 接入点</b><span class="dim" style="font-size:11px">可选。这台自己也当 WireGuard 服务端，附近节点可以只连它（多 hub）</span></label>
        <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="rServer" ${has("server") ? "checked" : ""}> <b>服务端</b><span class="dim" style="font-size:11px">标记用途：这台专门跑对外服务（配合「发布服务」用 CF 隧道暴露）</span></label>
      </div>
      <label class="dim" style="font-size:11px;margin-top:12px;display:block">发布的内网段（逗号分隔，网关角色用）</label>
      <input id="rRoutes" value="${esc((dev.routes || "").toString())}" placeholder="192.168.1.0/24, 10.0.10.0/24" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 12px">
      <div class="modal-actions">
        <button class="btn" data-act="close">取消</button>
        <button class="btn primary" data-act="ok">保存</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;
  mask.querySelector('[data-act="ok"]').onclick = async () => {
    const roles = [];
    if (mask.querySelector("#rRelay").checked) roles.push("relay");
    if (mask.querySelector("#rGateway").checked) roles.push("gateway");
    if (mask.querySelector("#rExit").checked) roles.push("exit");
    if (mask.querySelector("#rHub").checked) roles.push("hub");
    if (mask.querySelector("#rHub").checked) roles.push("hub");
    if (mask.querySelector("#rServer").checked) roles.push("server");
    try {
      const r = await api(`/api/devices/${encodeURIComponent(dev.id)}/roles`, {
        method: "POST",
        body: JSON.stringify({ roles, routes: mask.querySelector("#rRoutes").value }),
      });
      toast(`已保存：${r.roles.join(" + ")}${r.routes.length ? " · " + r.routes.join(",") : ""}`);
      close();
      renderView();
    } catch (e) { toast(e.message, true); }
  };
}

/* ---------------- 发布：把 mesh 内的端口经 CF 隧道暴露成域名 ---------------- */
function openPublish(dev) {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>发布服务 · ${esc(dev.name)}</h3>
      <div class="sub">把这台 ${esc(dev.mesh_ip || "mesh 地址")} 的某个端口经 Cloudflare 隧道映射成域名（不需要公网 IP、不开入站）</div>
      <div style="display:grid;grid-template-columns:1.4fr 1fr;gap:10px">
        <div><label class="dim" style="font-size:11px">根域名（来自 Cloudflare）</label>
          <select id="pZone" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0;color:var(--text)">
            <option value="">读取中…</option>
          </select></div>
        <div><label class="dim" style="font-size:11px">子域名（可空 = 用根域名）</label>
          <input id="pSub" placeholder="nas" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
      </div>
      <div style="display:grid;grid-template-columns:1.6fr 0.6fr;gap:10px">
        <div><label class="dim" style="font-size:11px">目标地址（多个用逗号/换行分隔，例：10.88.0.3:8000, 10.88.0.4:8000）</label>
          <textarea id="pTarget" rows="2" placeholder="${esc(dev.mesh_ip || "10.88.0.x")}:端口" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0;color:var(--text);font-family:var(--mono);font-size:12px">${esc(dev.mesh_ip || "")}</textarea></div>
        <div><label class="dim" style="font-size:11px">端口</label>
          <input id="pPort" placeholder="8080" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
      </div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:4px">
        <span class="dim" style="font-size:11px">将发布为：<span class="mono" id="pPreview">—</span></span>
        <label class="dim" style="font-size:11px;display:flex;gap:6px;align-items:center">策略
          <select id="pMode" style="padding:4px 8px;border-radius:6px;border:1px solid var(--line-strong);background:var(--surface-2);color:var(--text)">
            <option value="lb">负载均衡（多目标轮询）</option>
            <option value="standby">主备（第一个为主，挂了自动切）</option>
          </select>
        </label>
      </div>
      <div class="mono dim" id="pBackend" style="font-size:11px;margin-top:2px"></div>
      <div id="pOut"></div>
      <div class="modal-actions">
        <button class="btn" data-act="close">关闭</button>
        <button class="btn primary" data-act="gen">发布到 Cloudflare</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;

  const zoneEl = mask.querySelector("#pZone");
  const subEl = mask.querySelector("#pSub");
  const portEl = mask.querySelector("#pPort");
  const targetEl = mask.querySelector("#pTarget");
  const preview = () => {
    const z = zoneEl.value;
    const sub = (subEl.value || "").trim().replace(/^\.+|\.+$/g, "");
    mask.querySelector("#pPreview").textContent = z ? (sub ? `${sub}.${z}` : z) : "（先选根域名）";
    const list = (targetEl.value || "").split(/[,\n]/).map(x => x.trim()).filter(Boolean);
    const port = (portEl.value || "端口").trim();
    const targets = list.length ? list : ["10.88.0.x"];
    mask.querySelector("#pBackend").textContent = targets.map(t => `http://${t}:${port}`).join("  ·  ");
  };
  subEl.oninput = preview;
  targetEl.oninput = preview;
  portEl.oninput = preview;
  zoneEl.onchange = preview;

  api("/api/cf/zones").then(z => {
    zoneEl.innerHTML = z.zones && z.zones.length
      ? z.zones.map(x => `<option value="${esc(x.name)}">${esc(x.name)}</option>`).join("")
      : `<option value="">（读不到域名：${esc(z.hint || "Token 缺 Zone 权限")}）</option>`;
    preview();
  }).catch(() => { zoneEl.innerHTML = '<option value="">读取失败</option>'; });

  mask.querySelector('[data-act="gen"]').onclick = async () => {
    const out = mask.querySelector("#pOut");
    const zone = zoneEl.value;
    const sub = (subEl.value || "").trim().replace(/^\.+|\.+$/g, "");
    const port = Number(portEl.value);
    if (!zone) return toast("先选一个根域名", true);
    if (!port) return toast("填端口", true);
    const hostname = sub ? `${sub}.${zone}` : zone;
    const list = (targetEl.value || "").split(/[,\n]/).map(x => x.trim()).filter(Boolean);
    const targets = (list.length ? list : [dev.mesh_ip]).map(t => `http://${t}:${port}`);
    const backend = targets.join(", ");
    out.innerHTML = '<div class="dim" style="font-size:11px;margin:8px 0">写入中…（建隧道 → 写 ingress → 改 DNS）</div>';
    try {
      const r = await api("/api/tunnels/publish", { method: "POST", body: JSON.stringify({ hostname, backend, mode: mask.querySelector("#pMode").value }) });
      out.innerHTML = `
        <div style="font-size:11.5px;margin:8px 0;line-height:1.85">
          <div>域名：<span class="mono">${esc(r.hostname)}</span> → <span class="mono">${esc(r.backend)}</span></div>
          <div>隧道：<span class="mono">${esc(r.tunnelName)}</span></div>
          <div>DNS：${r.dns === "ok" ? '<span style="color:var(--ok)">已指向 Cloudflare</span>' : '<span style="color:var(--bad)">未修改：' + esc(r.dnsError || "跳过") + "</span>"}</div>
        </div>
        <div style="font-size:11.5px;margin-top:8px">连接器：${r.connector && r.connector.running ? (r.connector.connected ? '<span style="color:var(--ok)">已连接 ✓</span>' : '<span style="color:var(--warn)">已启动，等待握手</span>') : '<span style="color:var(--bad)">未启动</span>'}</div>
        ${r.command ? `<details style="margin-top:6px"><summary class="dim" style="font-size:11px;cursor:pointer">在别的机器上跑（可选）</summary>
          <div class="code">${esc(r.command)}</div>
          <div class="dim" style="font-size:11px">或写进 compose：</div><div class="code">${esc(r.compose || "")}</div></details>` : ""}`;
      toast("已发布 " + r.hostname);
    } catch (e) {
      out.innerHTML = `<div style="font-size:11.5px;margin:8px 0;color:var(--bad)">失败：${esc(e.message)}</div>`;
    }
  };
}

/* ---------------- 一键部署：受控端只跑一条命令 ---------------- */
async function openDeploy(dev) {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>一键部署 · ${esc(dev.name)}</h3>
      <div class="sub">在目标机器上以 root 执行下面这一条，会自动装 wireguard-tools、写入配置、拉起接口、并开启对端自动同步</div>
      ${dev.hasKey === false ? `<div class="card" style="margin:0 0 10px;border-color:var(--warn)">
        <b>这台是「自助加入」的</b>
        <div class="dim" style="font-size:11.5px;margin-top:4px">私钥只在它本机，<b>下面这条 /dp/ 命令用不了</b>（服务端会返回 400）。接口已经通了的话，点「修复凭据」拿一条命令补同步即可；要重装就先用面板的「加入链接」。</div>
      </div>` : ""}
      <details class="guide" style="margin:0 0 10px">
        <summary>⚠ 装完还要在本机防火墙放行 UDP 51820（否则「你能连别人、别人连不回你」）</summary>
        <ol>
          <li><b>OpenWrt</b>：网络 → 防火墙 → 通信规则 → 添加<br>
              名称 <code>Allow-awamesh</code> · 协议 <code>UDP</code> · 源区域 <code>wan</code> · 目标端口 <code>51820</code> · 动作 <b>接受入站</b></li>
          <li><b>Ubuntu/Debian</b>：<code>ufw allow 51820/udp</code></li>
          <li><b>CentOS/Rocky</b>：<code>firewall-cmd --permanent --add-port=51820/udp && firewall-cmd --reload</code></li>
          <li><b>其它</b>：<code>iptables -I INPUT -p udp --dport 51820 -j ACCEPT</code></li>
          <li><b>云主机</b>：还要在安全组/安全列表放行 <code>udp 51820</code></li>
        </ol>
        <p class="g-note">脚本只固定监听端口，不会替你改防火墙。端口固定成 51820 就是为了让你放行一次就够。</p>
      </details>
      <div id="dpBody"><div class="empty">生成中…</div></div>
      <div class="modal-actions">
        <button class="btn" data-act="close">关闭</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;

  try {
    const r = await api(`/api/devices/${encodeURIComponent(dev.id)}/deploy`, { method: "POST", body: "{}" });
    mask.querySelector("#dpBody").innerHTML = `
      <div class="code">${esc(r.command)}</div>
      <div class="dim" style="font-size:11px">Endpoint ${esc(r.endpoint)} · 地址 ${esc(r.address)}${r.applied ? " · 已自动加入服务端" : " · 服务端未托管，别忘了在你自己的 WireGuard 服务端加 [Peer]"}</div>
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn primary" data-act="copy">复制命令</button>
        <button class="btn" data-act="win">Windows 命令</button>
        <button class="btn" data-act="ts">Tailscale 兜底命令</button>
        <button class="btn" data-act="fix">修复凭据</button>
        <button class="btn" data-act="viats">${dev.via_ts ? "取消 Tailscale 回连" : "经 Tailscale 回连"}</button>
      </div>
      <div id="winBox"></div>`;
    mask.querySelector('[data-act="copy"]').onclick = async () => {
      try { await navigator.clipboard.writeText(r.command); toast("已复制"); }
      catch { toast("复制失败：点一下代码块会全选，按 Ctrl+C", true); }
    };
    const winCmd = "irm '" + location.origin + "/dp/" + r.token + "/windows' | iex";
    mask.querySelector('[data-act="viats"]').onclick = async () => {
      try {
        const r = await api(`/api/devices/${encodeURIComponent(dev.id)}/via-ts`, { method: "POST", body: JSON.stringify({ enabled: !dev.via_ts }) });
        toast(r.viaTs ? `已改为经 Tailscale 回连（${r.tsIp}）` : "已恢复直连/中转");
        close(); renderView();
      } catch (e) { toast(e.message, true); }
    };
    mask.querySelector('[data-act="fix"]').onclick = async () => {
      try {
        const t = await api(`/api/devices/${encodeURIComponent(dev.id)}/token`, { method: "POST", body: "{}" });
        mask.querySelector("#winBox").innerHTML = `
          <div class="dim" style="font-size:11px;margin-top:10px">这台在节点侧报 401 / 不更新状态时，在它上面跑这条（只换凭据并重装同步脚本，不动接口）：</div>
          <div class="code">${esc(t.command)}</div>
          <div class="dim" style="font-size:11px">${t.reused ? "沿用了现有凭据" : "已签发新凭据（旧凭据作废）"}</div>`;
      } catch (e) { toast(e.message, true); }
    };
    mask.querySelector('[data-act="ts"]').onclick = async () => {
      try {
        const t = await api(`/api/devices/${encodeURIComponent(dev.id)}/ts-command`, { method: "POST", body: "{}" });
        mask.querySelector("#winBox").innerHTML = `
          <div style="display:flex;align-items:center;gap:8px;margin-top:10px">
            <span class="dim" style="font-size:11px">通用（Linux / Debian / 群晖）：没装会自动装；up 内部 20 秒、外层 45 秒双超时，卡住会打印诊断</span>
            <span style="flex:1"></span>
            <button class="btn sm" data-copy="ts1">复制</button>
          </div>
          <div class="code block" id="tsCmd1" style="max-height:180px">${esc(t.command)}</div>
          <div style="display:flex;align-items:center;gap:8px;margin-top:10px">
            <span class="dim" style="font-size:11px">OpenWrt 专用（netfilter-mode=off，避免和 fw4/mwan3 打架）</span>
            <span style="flex:1"></span>
            <button class="btn sm" data-copy="ts2">复制</button>
          </div>
          <div class="code block" id="tsCmd2" style="max-height:180px">${esc(t.openwrt)}</div>
          <div class="dim" style="font-size:11px">主机名 <b>${esc(t.hostname)}</b>（Tailscale 只接受小写字母/数字/连字符）· ${t.installed ? "当前已上报：" + esc(t.tsIp) : "当前还没有上报 Tailscale 地址"}</div>
          <div class="dim" style="font-size:11px;margin-top:6px;color:var(--warn)">
            提示：国内网络下 controlplane.tailscale.com 常不可达，up 会一直等。若两次都超时，说明这条路走不通 —— 直接用「中继节点」的 derper（你已经在 22-11-5-2340 装好了），或改用 frp 借端口。
          </div>`;
        const copy = async (id) => {
          const text = mask.querySelector("#" + id).textContent;
          try { await navigator.clipboard.writeText(text); toast("已复制"); }
          catch { toast("复制失败：点一下代码块会全选，按 Ctrl+C", true); }
        };
        mask.querySelectorAll("[data-copy]").forEach(b => {
          b.onclick = () => copy(b.dataset.copy === "ts1" ? "tsCmd1" : "tsCmd2");
        });
      } catch (e) { toast(e.message, true); }
    };
    mask.querySelector('[data-act="win"]').onclick = () => {
      mask.querySelector("#winBox").innerHTML =
        '<div class="dim" style="font-size:11px;margin-top:10px">Windows（管理员终端，需先装 WireGuard 客户端）：</div>' +
        '<div class="code">' + esc(winCmd) + '</div>';
    };
  } catch (e) {
    mask.querySelector("#dpBody").innerHTML = `<div class="card" style="border-color:var(--warn)"><b>还不能部署</b><div class="muted" style="margin-top:6px">${esc(e.message)}</div></div>
      <div style="margin-top:10px"><button class="btn" data-act="goto">去设置填 Endpoint</button></div>`;
    const g = mask.querySelector('[data-act="goto"]');
    if (g) g.onclick = () => { close(); S.view = "settings"; render(); };
  }
}

/* ---------------- wg（托管）：一条命令加入 ---------------- */
async function openJoinCommand() {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>添加设备</h3>
      <div class="sub">控制台已在托管 WireGuard 服务端。在目标机器上跑这一条即可，配置会自己写好</div>
      <label class="dim" style="font-size:11px">设备名（会作为节点标签）</label>
      <input id="joinHost" placeholder="router-home" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
      <label class="dim" style="font-size:11px">有效期（小时）</label>
      <input id="joinTtl" type="number" value="1" min="1" max="24" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 12px">
      <div id="joinOut"></div>
      <div class="modal-actions">
        <button class="btn" data-act="close">关闭</button>
        <button class="btn" data-act="win">Windows / 手机 / 路由器</button>
        <button class="btn primary" data-act="gen">生成命令</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;
  const winBtn = mask.querySelector('[data-act="win"]');
  if (winBtn) winBtn.onclick = () => { mask.remove(); openWgCreate(); };
  mask.querySelector('[data-act="gen"]').onclick = async () => {
    try {
      const r = await api("/api/keys", {
        method: "POST",
        body: JSON.stringify({ tag: mask.querySelector("#joinHost").value || "node", ttl: Number(mask.querySelector("#joinTtl").value) }),
      });
      const host = mask.querySelector("#joinHost").value.trim();
      const cmd = `curl -fsSL '${location.origin}/join.sh?key=${r.key}' | sh -s --${host ? ` --hostname ${host}` : ""}`;
      mask.querySelector("#joinOut").innerHTML = `
        <div class="dim" style="font-size:11px">在 OpenWrt / Linux 上执行（需 root）：</div>
        <div class="code">${esc(cmd)}</div>
        <div class="dim" style="font-size:11px">执行完这里会自动出现这台设备；密钥一次性、${esc(String(r.expiresAt ? Math.max(1, Math.round((r.expiresAt - Date.now() / 1000) / 3600)) : 1))} 小时内有效</div>`;
      mask.querySelector('[data-act="gen"]').textContent = "再生成一条";
    } catch (e) { toast(e.message, true); }
  };
}

/* ---------------- wg：导入 wg show 状态 ---------------- */
function openWgSync() {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>同步真实状态</h3>
      <div class="sub">在 WireGuard 服务端执行 <span class="mono">wg show</span>，把整段输出粘进来；会按公钥/地址匹配设备并刷新在线与握手时间</div>
      <textarea id="wgText" rows="10" placeholder="peer: xxxxx&#10;  endpoint: 1.2.3.4:51820&#10;  allowed ips: 10.88.0.2/32&#10;  latest handshake: 42 seconds ago&#10;  transfer: 1.2 MiB received, 3.4 MiB sent" style="width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);font-family:var(--mono);font-size:12px"></textarea>
      <div class="modal-actions">
        <button class="btn" data-act="close">关闭</button>
        <button class="btn primary" data-act="go">导入</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;
  mask.querySelector('[data-act="go"]').onclick = async () => {
    try {
      const r = await api("/api/wg/sync", { method: "POST", body: JSON.stringify({ text: mask.querySelector("#wgText").value }) });
      toast(`识别 ${r.parsed} 个 peer，匹配 ${r.matched} 台设备`);
      close();
      renderView();
    } catch (e) { toast(e.message, true); }
  };
}

/* ---------------- 添加中继 / 隧道 ---------------- */
function openAddRelay() {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>添加中继</h3>
      <div class="sub">填一台有公网地址的机器；保存后点「接入命令」，在它上面跑 derper</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <div><label class="dim" style="font-size:11px">名称</label>
          <input id="rName" placeholder="香港 · hk-edge" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
        <div><label class="dim" style="font-size:11px">区域</label>
          <input id="rRegion" placeholder="香港" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
      </div>
      <div style="display:grid;grid-template-columns:2fr 1fr;gap:10px">
        <div><label class="dim" style="font-size:11px">地址（域名或 IP）</label>
          <input id="rAddr" placeholder="hk.edge.example.com" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
        <div><label class="dim" style="font-size:11px">端口</label>
          <input id="rPort" value="18444" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0"></div>
      </div>
      <label class="dim" style="font-size:11px">可见性</label>
      <select id="rVis" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 12px">
        <option value="public">公网（所有节点可选）</option>
        <option value="private">仅内网可见（如家宽）</option>
      </select>
      <div class="modal-actions">
        <button class="btn" data-act="close">取消</button>
        <button class="btn primary" data-act="ok">保存</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;
  mask.querySelector('[data-act="ok"]').onclick = async () => {
    try {
      await api("/api/relays", { method: "POST", body: JSON.stringify({
        name: mask.querySelector("#rName").value,
        region: mask.querySelector("#rRegion").value,
        addr: mask.querySelector("#rAddr").value,
        port: Number(mask.querySelector("#rPort").value),
        visibility: mask.querySelector("#rVis").value,
      })});
      close(); toast("已添加"); renderView();
    } catch (e) { toast(e.message, true); }
  };
}

function openAddTunnel() {
  const mask = document.createElement("div");
  mask.className = "mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>添加隧道</h3>
      <div class="sub">填好点「发布到 Cloudflare」会真的建隧道、写 ingress、改 DNS；也可以只在本地面板登记</div>
      <label class="dim" style="font-size:11px">域名</label>
      <input id="tHost" placeholder="nas.example.com" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 10px">
      <label class="dim" style="font-size:11px">后端（IP 或主机:端口）</label>
      <input id="tBack" placeholder="10.88.0.5:5000" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface-2);margin:4px 0 12px">
      <div id="tOut"></div>
      <div class="modal-actions">
        <button class="btn" data-act="close">取消</button>
        <button class="btn" data-act="local">只本地登记</button>
        <button class="btn primary" data-act="publish">发布到 Cloudflare</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  const close = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  mask.querySelector('[data-act="close"]').onclick = close;
  mask.querySelector('[data-act="local"]').onclick = async () => {
    try {
      await api("/api/tunnels", { method: "POST", body: JSON.stringify({
        hostname: mask.querySelector("#tHost").value,
        backend: mask.querySelector("#tBack").value,
      })});
      close(); toast("已在本地面板登记（没有写入 Cloudflare）"); renderView();
    } catch (e) { toast(e.message, true); }
  };

  mask.querySelector('[data-act="publish"]').onclick = async () => {
    const out = mask.querySelector("#tOut");
    out.innerHTML = '<div class="dim" style="font-size:11px;margin:8px 0">写入中…（建隧道 → 写 ingress → 改 DNS）</div>';
    try {
      const h = mask.querySelector("#tHost").value.trim();
      let b = mask.querySelector("#tBack").value.trim();
      if (b && !/^https?:\/\//.test(b)) b = "http://" + b;
      const r = await api("/api/tunnels/publish", { method: "POST", body: JSON.stringify({ hostname: h, backend: b }) });
      out.innerHTML = `
        <div style="font-size:11.5px;margin:8px 0;line-height:1.8">
          <div>隧道：<span class="mono">${esc(r.tunnelName)}</span> <span class="dim">${esc(r.tunnelId)}</span></div>
          <div>ingress：已写入 <span class="mono">${esc(r.hostname)} → ${esc(r.backend)}</span></div>
          <div>DNS：${r.dns === "ok" ? '<span style="color:var(--ok)">已指向 ' + esc(r.hostname) + '</span>' : '<span style="color:var(--bad)">未修改：' + esc(r.dnsError || "跳过") + "</span>"}</div>
        </div>
        ${r.command ? `<div class="dim" style="font-size:11px">在控制台那台起连接器（必须共用控制台的网络命名空间，否则看不到 10.88.0.0/24）：</div><div class="code">${esc(r.command)}</div>` : '<div class="dim" style="font-size:11px">拿不到连接器 token：Token 需要 Account → Cloudflare Tunnel → Write</div>'}`;
      toast("已发布到 Cloudflare");
    } catch (e) {
      out.innerHTML = `<div style="font-size:11.5px;margin:8px 0;color:var(--bad)">失败：${esc(e.message)}</div>`;
    }
  };
}

/* ---------------- 启动 ---------------- */
(async function boot() {
  try {
    const b = await api("/api/bootstrap");
    S.authed = !!b.authed;
    S.version = b.version || "0.1.0";
    S.backend = b.backend || "mock";
    S.role = b.role || "primary";
    S.standbyActive = !!b.standbyActive;
    S.neverFailback = !!b.neverFailback;
    S.demoted = !!b.demoted;
    S.panelTunnelId = b.panelTunnelId || "";
  } catch {
    S.authed = false;
  }
  render();
})();
