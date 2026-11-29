import io, json, os, re, subprocess, sys, time, urllib.request, urllib.error, http.cookiejar, shutil

PORT = 18900
BASE = f"http://127.0.0.1:{PORT}"
DATA = "./data-e2e"
ok = []
bad = []

def step(name, fn):
    try:
        fn(); ok.append(name); print(f"PASS  {name}")
    except Exception as e:
        bad.append((name, str(e))); print(f"FAIL  {name}: {e}")

cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def call(path, data=None, method=None):
    url = BASE + path
    body = None
    headers = {}
    if data is not None:
        body = json.dumps(data).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=headers, method=method or ("POST" if data is not None else "GET"))
    try:
        with opener.open(req, timeout=15) as r:
            return r.status, json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or "{}")

shutil.rmtree(DATA, ignore_errors=True)
env = dict(os.environ, AWA_BACKEND="wg", AWA_DATA_DIR=DATA, AWA_PORT=str(PORT), AWA_PROXY_PORT="18901")
proc = subprocess.Popen(["node", "--no-warnings", "src/server.js"], env=env,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(3.5)
try:
    pw = io.open(f"{DATA}/initial-admin.txt", encoding="utf-8").read().split("\n")[1].strip()

    def t_login():
        st, j = call("/api/login", {"secret": pw})
        assert st == 200 and (j.get("authed") or j.get("ok")), j
    step("登录", t_login)

    def t_bootstrap():
        st, j = call("/api/bootstrap")
        assert st == 200 and j.get("version"), j
    step("bootstrap", t_bootstrap)

    dev = {}
    def t_create():
        st, j = call("/api/devices", {"name": "openwrt"})
        assert st == 200 and j.get("id"), j
        dev["id"] = j["id"]
    step("建设备", t_create)

    def t_deploy():
        st, j = call(f"/api/devices/{dev['id']}/deploy", {})
        assert st == 200 and "/dp/" in j.get("command", ""), j
        dev["token"] = j["token"]
    step("部署命令", t_deploy)

    def t_dp_accepts_nt():
        # nt_ 前缀也要能取到脚本
        st, _ = call(f"/api/devices/{dev['id']}/ts-command", {})
        assert st == 400, f"应提示未配置 authkey，实际 {st}"
    step("ts 未配置时报错", t_dp_accepts_nt)

    def t_hit():
        req = urllib.request.Request(BASE + "/api/join/hit", method="POST",
            data=json.dumps({"endpoint": "1.2.3.4:51820", "lan": "10.0.0.109/16", "lanip": "10.0.0.109", "ports": "8000,8089"}).encode(),
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {dev['token']}"})
        with urllib.request.urlopen(req, timeout=10) as r:
            assert r.status == 200
    step("节点上报", t_hit)

    def t_state():
        st, j = call("/api/devices")
        d = [x for x in j["devices"] if x["id"] == dev["id"]][0]
        assert d["lan_cidr"] == "10.0.0.0/16", d["lan_cidr"]
        assert d["lan_ip"] == "10.0.0.109", d["lan_ip"]
        assert d["listen_ports"] == "8000,8089", d["listen_ports"]
        assert "node" in d["roles"], d["roles"]
    step("内网/端口/角色落库", t_state)

    def t_subnets():
        st, j = call("/api/subnets")
        cidrs = [x["cidr"] for x in j["subnets"]]
        assert "10.0.0.0/16" in cidrs, cidrs
    step("网段归属", t_subnets)

    sid = {}
    def t_gateway_toggle():
        st, j = call(f"/api/devices/{dev['id']}/gateway", {"enable": True})
        assert st == 200 and "gateway" in j["roles"], j
        st2, j2 = call(f"/api/devices/{dev['id']}/gateway", {"enable": False})
        assert st2 == 200 and "gateway" not in j2["roles"], j2
    step("一键发布/撤销内网网段", t_gateway_toggle)

    def t_site():
        st, j = call("/api/sites", {"hostname": "e2e.test", "targets": "10.0.0.109:8000\n10.88.0.2:80", "mode": "standby"})
        assert st == 200 and j.get("id"), j
        sid["id"] = j["id"]
    step("建聚合入口", t_site)

    def t_site_targets():
        st, j = call("/api/sites")
        s = j["sites"][0]
        assert s["targets"][0] == "http://10.88.0.2:8000", s["targets"]  # 本机 IP 归一化成 mesh
        assert s["targets"][1] == "http://10.88.0.2:80", s["targets"]
    step("源站归一化", t_site_targets)

    def t_site_update():
        st, j = call(f"/api/sites/{sid['id']}/update", {"targets": ["10.88.0.2:80", "10.88.0.2:8000"]})
        assert st == 200 and j["targets"][0].endswith(":80"), j
    step("源站重新排序", t_site_update)

    def t_site_probe():
        st, j = call("/api/sites/probe", {})
        assert st == 200 and "results" in j, j
    step("源站探活", t_site_probe)

    def t_scan():
        st, j = call("/api/scan", {"host": "127.0.0.1", "ports": "1,18900"})
        assert st == 200 and 18900 in j["open"], j
    step("端口扫描（同步）", t_scan)

    def t_scan_full():
        st, j = call("/api/scan-full", {"host": "127.0.0.1"})
        assert st == 200 and j.get("id"), j
        jid = j["id"]
        for _ in range(40):
            time.sleep(1)
            st2, s = call(f"/api/scan-full?id={jid}")
            if s.get("state") == "done":
                assert 18900 in s["open"], "未扫到自身端口"
                return
        raise AssertionError("扫描任务未完成")
    step("全端口扫描（任务式）", t_scan_full)

    def t_peers_script():
        req = urllib.request.Request(BASE + "/api/join/peers.sh", headers={"Authorization": f"Bearer {dev['token']}"})
        with urllib.request.urlopen(req, timeout=10) as r:
            body = r.read().decode()
        assert "awa-peers" in body and "command -v wg" in body, body[:200]
        tmp = os.path.join(os.path.dirname(os.path.abspath(__file__)), "e2e-peers.sh")
        io.open(tmp, "w", encoding="utf-8", newline="\n").write(body)
        rc = subprocess.run(["sh", "-n", tmp]).returncode
        assert rc == 0, "installer 语法错误"
    step("peers 安装脚本语法", t_peers_script)

    def t_publish_guard():
        st, j = call("/api/tunnels/publish", {"hostname": "a.test", "backend": "10.0.0.109:8000"})
        assert st == 400 and "Cloudflare" in j.get("error", ""), j
    step("未配 CF 时发布被拦截", t_publish_guard)

    def t_events():
        st, j = call("/api/events")
        assert st == 200 and len(j["events"]) > 0, j
    step("事件流", t_events)

    def t_delete_site():
        st, j = call(f"/api/sites/{sid['id']}/delete", {})
        assert st == 200, j
        st2, j2 = call("/api/sites")
        assert not j2["sites"], j2
    step("删除聚合入口", t_delete_site)

    def t_relays():
        st, j = call("/api/relays")
        assert st == 200 and any(r["id"] == "r_builtin" for r in j["relays"]), j
    step("中继列表", t_relays)

    def t_overview():
        st, j = call("/api/overview")
        assert st == 200 and "tunnels" in j, j
    step("概览", t_overview)
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()
    shutil.rmtree(DATA, ignore_errors=True)

print(f"\n通过 {len(ok)} 项，失败 {len(bad)} 项")
if bad:
    for n, e in bad: print("  ✗", n, "→", e)
    sys.exit(1)
