# 故障档案（每次动手前先看这里）

> 规则：**改代码前先扫一遍本文**。凡是本文列出的坑，都不允许再踩第二次。  
> 每条都对应 `scripts/regress.mjs` 里的断言，改坏了 `./test-all.sh` 会红。



---

## 一、跨节点不通（最耗时的一类）

### 1. 每台都能 ping 通控制台，但节点之间全不通

**现象**

```
openwrt → 10.88.0.1   ✅ 60ms
openwrt → 10.88.0.2   ❌ 100% 丢包
sg      → 10.88.0.1   ✅ 102ms
sg      → 10.88.0.3   ❌ 100% 丢包
```

**根因（三条叠加，必须同时满足才通）**

1. 控制台容器 `ip_forward=0` → 跨节点包到控制台后被内核直接丢弃
2. `rp_filter=1` → 包从 `awa0` 进又从 `awa0` 出，被判为伪造包丢弃
3. 没有 SNAT → 回包依赖接收方认识发送方的 `/32`，任一对端表不全就丢

**有效修复**（`docker/entrypoint.sh`，容器启动自动执行）

```sh
sysctl -w net.ipv4.ip_forward=1
for f in /proc/sys/net/ipv4/conf/*/rp_filter; do echo 0 > "$f"; done
iptables -I FORWARD -j ACCEPT
iptables -t nat -A POSTROUTING -o awa0 -s 10.88.0.0/24 -d 10.88.0.0/24 -j MASQUERADE
```

**验证**

```sh
docker compose exec -u 0 awamesh sh -c 'cat /proc/sys/net/ipv4/ip_forward; cat /proc/sys/net/ipv4/conf/all/rp_filter'
# 必须是 1 和 0
```

**回归**：`④ 容器开转发+关 rp_filter+hub SNAT`

---

### 2. 节点对端表里有 5 个 peer，出现「有的通有的不通」

**根因**：每个节点同时挂「控制台 + 4 台各一个 `/32`」。内核按**最具体路由**选 peer，  
不同 peer 的握手状态/endpoint 不一致时，行为不可预测。

**有效修复**：普通节点**只下发控制台一个对端**，`allowed-ips` = 整个 mesh + 所有已发布网段。

```js
// src/api.js peersForNode()
peers: [{ name: "控制台", publicKey: serverPub, allowed: "10.88.0.0/24,10.0.0.0/16,..." }]
```

**回归**：`② 普通节点只下发控制台一个对端`

---

### 3. 「好两分钟又断」——周期性抖动

**根因**：按"上一轮握手成功"自动切直连。NAT/代理环境里必然振荡：

```
通 → 给直连地址 → 断 → 下一轮给控制台 → 通 → 又给直连 …
```

**有效修复**：**不切**。

```js
const usable = false;   // 永远经控制台
```

**代价**：多一跳延迟。**收益**：确定性。稳定性优先于那几十毫秒。

**回归**：`① 不自动切直连`

---

### 4. 新设备加入后，老节点 ping 不通它

**根因**：`/api/join/state?format=shell` 返回的是 `PEER xxx` **数据行**，  
节点脚本却用 `sh /tmp/awa.state` 执行 → `PEER: not found` → **对端表从来没同步过**。

**有效修复**：state 必须输出**可执行的 shell 脚本**（`wg set peer ... allowed-ips ... endpoint ...`）。  
**验证**

```sh
curl -s -H "Authorization: Bearer $TOKEN" "$SERVER/api/join/state?format=shell" | sh -n && echo OK
```

**回归**：`state 是可执行脚本（含 wg set，不是 PEER 数据行）`

---

### 5. 节点把自己的控制台对端删了 → 永远握手 0

**根因**：state 结尾的清理逻辑

```sh
for p in $(wg show peers); do case " $KEEP " in *" $p "*) ;; *) wg set peer "$p" remove ;; esac; done
```

`KEEP` 里**没有控制台**（只有其它设备），于是控制台 peer 被判为"失效"删掉。  
更糟：`KEEP` 为空时会把**所有** peer 删光。

**有效修复**

1. state 里显式下发「控制台」这个对端
2. 清理前判空：`if [ -n "$KEEP" ]; then ... fi`

**回归**：`③ 对端清理有空列表保护`

---

### 6. openwrt（OpenClash 后）握手永远 0

**排查结论**：`tcpdump -i any` 能看到发出 `length 148`、收到 `length 92`（握手响应），  
但握手不完成。**不是**密钥问题（两边公钥一致）。

**踩过的错路（不要再走）**

| 尝试                                | 结果                                 |
| --------------------------------- | ---------------------------------- |
| 加 `fwmark 0x8000` + 独立路由表         | ❌ 把流量从"能用的代理路径"赶到"被封的 pppoe 直连"，全断 |
| `ip route ... table 100` 不带 `src` | ❌ PPPoE 源地址选择失败，包直接丢               |
| 强制所有节点走代理                         | ✅ 这才是正解（`win` 在同出口能通就是证据）          |

**当前策略**：节点只连控制台，控制台做 SNAT 转发。openwrt 侧不做任何特殊处理。

---

## 二、设备接入脚本

### 7. `join.sh` 报 `sh: PORT: parameter not set` / `sh: ,: not found`

**根因**：模板被编辑改烂：

```sh
grep -v -x -e 51820 -e "$PORT"   # $PORT 未定义
    "",                          # 混进一行 JS 数组字面量
if [ -z "$PUBIP" ]               # 这行被删，if/elif 断裂
```

**有效修复**：重写该段；`$PORT` → `$WGPORT` 或 `${PORT:-51820}`。  
**强制要求**：**生成任何 shell 脚本后必须 `sh -n` + `dash -n` 通过才能发版**。  
**回归**：`join.sh 语法可执行`、`join.sh 不再引用未定义的 $PORT`

---

### 8. 脚本装上但跑不起来（`line 121: syntax error`）

**根因**：`case` 分支缺 `;;`、缺 `esac`。busybox ash 边解析边执行，跑到错处整段中止，  
表现为"`awa-peers` 退出码 0、零输出、面板永远离线"。  
**有效修复**：补 `;;` / `esac`；安装器写入后 `sh -n` 校验，不通过就拒绝安装。  
**回归**：`join.sh 语法可执行`

---

### 9. 401 会把整台节点自毁

**根因**：连续 3 次 401 → 删 token、删配置、删定时任务。旧命令/密钥轮换就会触发。  
**有效修复**：**401 永不自毁**，只打印提示并 `exit 0`。  
**回归**：`无效凭据返回 401`

---

### 10. cron 那一行少一个空格 → 定时任务从不执行

**现象**：`*/1* * * * /usr/local/bin/awa-peers`（`*/1` 后面缺空格）  
**有效修复**：安装器改为**先删旧行再加新行**（`sed -i '/awa-peers/d'`），不能"有就不加"。

---

### 11. 没有公网 IP 的节点永远显示离线

**根因（两层）**

1. 上报被 `if [ -n "$PUBIP" ]` 包住，探测失败就整段跳过
2. 服务端 `if (!ep) return` 在写 `last_hit` 之前返回

**有效修复**

- 上报无条件执行，`endpoint` 允许为空
- 先写心跳再处理地址
- 「在线」= 握手 180s 内 **或** HTTP 上报 180s 内

**回归**：`仅 HTTP 心跳的节点显示在线`

---

## 三、数据与迁移

### 12. `table node_tasks has no column named kind`

**根因**：只改了 `CREATE TABLE`，老库不会重建表。  
**规则**：**给已有表加列，必须两处写**

```js
db.exec(`CREATE TABLE IF NOT EXISTS ... kind TEXT ...`);
try { db.exec("ALTER TABLE xxx ADD COLUMN kind TEXT"); } catch {}
```

**回归**：`node_tasks.kind 有 ALTER 迁移`

---

### 13. 未验证的「借用入口」被下发给所有节点

**根因**：配了 `borrow_port` 就下发，不管 frps 有没有装成功。全员 endpoint 指向死地址。  
**有效修复**：`borrow_ready` 是硬门槛，只有 frps 任务回报成功才置 1；启动时清掉未验证的。  
**回归**：`中继与 hub 同时存在时 WG 入口仍可用`

---

## 四、UI 与联动

### 14. 删了聚合入口，Cloudflare DNS 还在

**根因**：只做"创建时联动"，没做"删除时联动"。  
**有效修复**：删站点 → 同时删 DNS 记录 + 隧道记录；删设备 → 只清**它自己**的发布记录（按 mesh IP 匹配）。  
**规则**：**资源必须成对创建/清理**

```
站点 ↔ DNS 记录 / 隧道 ingress
设备 ↔ wg_peer / token / 发布记录
中继 ↔ frps 任务 / borrow_port
任务 ↔ 类型白名单
```

**回归**：`删站点会清 Cloudflare DNS`、`删设备只清自己的发布记录`

---

### 15. 域名建了聚合入口却打不开

**根因**：只做了 DNS，没解决"端口怎么进容器"。  
**三种对外方式（创建时可选）**

| 方式      | 需要                          | 访问               |
| ------- | --------------------------- | ---------------- |
| 直连 80   | `ports: "80:8080"` + 安全列表放行 | `http://域名`      |
| 直连 8000 | `ports: "8000:8080"`        | `http://域名:8000` |
| CF 隧道   | 配 Account ID + Token        | `https://域名`     |

---

### 16. 域名用 IPv6 上报，别人直连基本不通

**根因**：公网地址探测走了 IPv6 出口。  
**有效修复**：强制 IPv4（`curl -4`），没有就留空。  
**回归**：`节点能拉到自身角色与 forward 开关`（state 内容完整）

---

### 16.5 聚合入口默认用 18080，不用 8080

**原因**：8080 是冲突高发端口（Tomcat / Jenkins / Nexus / 各类面板）。
**规则**：
- 默认监听 `18080`；启动时若被占用，自动往后找空闲端口并写回设置
- 所有引用（隧道源站、自测、compose 提示）都必须用**当前设置端口**，不能硬编码 8080

### 16.6 升级后旧配置失效（隧道 502）

**现象**：升级/改监听端口后，隧道域名全部 `502 Bad Gateway`（CF 显示 Host Error）。
**根因**：隧道 ingress 的源站写死在创建时（`http://127.0.0.1:8080`），端口变了它不知道。
**修复**：启动 8 秒后自动 reconcile —— 把所有 `expose=tunnel` 站点的 ingress 指向当前端口；
改端口时也立刻执行一次。日志出现 `[heal] 隧道源站已修正 N 个` 即生效。

**原则**：**任何"创建时写进外部系统的值"，升级后都要能自愈**（ingress 源站、DNS 指向、compose 提示）。

### 16.7 反代页面"裸奔"——应用把内网地址写进了 HTML

**现象**：域名能打开，但样式/图片全丢，像没加载 CSS。
**根因**：Halo / Nextcloud 等会按自己的「站点地址」生成绝对 URL，写成 `http://10.0.0.105/...`，
浏览器访问不到内网地址。
**修复（两层）**：
1. 反代侧：把 HTML 中指向私网（10./172.16-31./192.168.）的绝对地址改写成本次请求的 `Host`（0.39.3）
2. 应用侧：把它的「站点地址 / external-url」改成对外域名（更彻底，推荐）

### 16.8 改写 HTML 时踩了 gzip——页面全是乱码

**现象**：页面变成一堆 `�` / 方块字符。
**根因**：上游返回 `content-encoding: gzip`，我们把压缩字节当 utf8 做正则替换，再带着
`content-encoding: gzip` 发回去 —— 浏览器解压的是被破坏的流。
**修复**：向上游请求 `accept-encoding: identity`；改写分支删掉 `content-encoding`；
万一上游仍返回压缩体，则原样透传不做改写。
**通用规则**：**任何要改响应体的中间件，都必须先确保拿到的是未压缩内容。**

### 16.9 别自作聪明改写响应体

**教训**：0.39.3 加了"HTML 内网地址改写"，本意是修 Halo 的裸页面，结果把页面改坏（先 gzip 乱码，
修完 gzip 仍有站点渲染异常）。
**定案**：改写默认**关闭**，作为可选开关（设置项 `rewrite_internal`）。
**规则**：**反代默认只做透传**。任何改写响应体的功能都必须默认关、可开关、有明确的适用场景。

### 16.10 HTTPS 页面里的 http 资源被浏览器拦截（混合内容）

**现象**：域名走隧道（https）打开后样式全丢，直接访问内网 IP（http）却完整。
**根因**：应用（Emlog / WordPress 等）的「站点地址」写成 `http://域名`，HTML 里全是 http 资源，
浏览器在 https 页面里直接拦截 → CSS/JS 不加载。
**修复（两层）**：
1. 反代默认开启「纠正 http→https」：只改指向**本域名**的 `http://`，外链和协议相对地址不动
2. 应用侧把站点地址改成 `https://域名`（根治）
3. 开关：聚合入口页「纠正 http→https 资源」（设置项 `force_https`）

### 16.11 cloudflared 不带 X-Forwarded-Proto

**现象**：隧道页面样式仍不全，HTML 里还是 `http://域名/...`。
**根因**：判断"客户端看到 https"只看了 `X-Forwarded-Proto`，而 cloudflared 转发给容器时是普通 http，
该头不一定存在，导致纠正逻辑不触发。
**修复**：判据改为 `X-Forwarded-Proto || CF-Visitor.scheme || 直连 TLS || 站点是隧道模式`。
隧道站点**一律**按 https 处理资源地址。

### 16.12 反代三开关的正确组合（0.40.0 定案）

| 开关 | 默认 | 为什么 |
|---|---|---|
| `keep_host` | **关**（Host 换成源站地址） | Emlog/WordPress 按 Host 判断"是不是本站"，Host 不匹配会掉模板（只出菜单、无文章） |
| `rewrite_internal` | **开**（只改属性值） | 渲染正确后，HTML 里的 `http://内网IP/...` 浏览器访问不到，要换成公网域名 |
| `force_https` | 开（只改属性值） | https 页面里的 `http://同域名` 会被浏览器拦 |

**关键**：两个改写都**只作用于 `href/src/action/poster/data-src/content` 属性和 CSS `url()`**，
绝不碰 `<script>` 里的普通字符串 —— 否则会改坏前端逻辑（0.39.3 的教训）。

### 16.13 主题 JS 里的 http 地址（BLOG_URL / STATIC_PATH）

**现象**：页面只剩菜单，DevTools 无报错或只有零散 404。
**根因**：主题在 `<script>` 里输出配置对象
`BLOG_URL: 'http://域名/'`、`STATIC_PATH: 'http://域名/usr/themes/...'`。
https 页面里这些是混合内容，浏览器拦截 → 主题 JS 初始化失败 → 布局塌掉。
**修复**：改写规则必须覆盖 **属性值 + 带引号的字符串字面量**：
```
((href|src|action|poster|data-src|content)\s*=\s*["'])http://HOST  → $1https://HOST
(["'])http://HOST                                                 → $1https://HOST
url(["']?)http://HOST                                             → url($1https://HOST
```
外链域名与未加引号的文本一律不动。

**对比方法（最快定位）**：拿一条"能正常显示"的通道（发布服务）和"不正常"的通道，
各抓一份 HTML，把域名替换成占位符后 `diff` —— 差异往往就是答案。

### 16.14 应用按域名选模板（桌面版 vs 手机版）

**现象**：同一后端，发布服务域名正常显示桌面版，聚合入口域名只出竖排菜单（手机版）。
**根因**：Emlog/handsome 主题按 `HTTP_HOST` 是否等于它配置的站点域名来决定用哪套模板。
换一个域名访问 → 走手机版 → 内容全在，但布局是另一套。
**修复**：站点增加「上游域名」字段 `sites.upstream_host`：
- 转发时把 Host 换成该域名（应用认为"这是本站"→ 桌面版）
- 返回 HTML 里再把它换回访问域名（浏览器侧仍是你自己的域名）

### 16.15 CSS 被缓存成 JSON —— 页面「内容在、样式全丢」

**现象**

- 同一个源站，`e1.akkdiy.cn` 完全正常，聚合入口 `e.akkdiy.cn` 只有文字、没有任何样式
- 两个域名的 HTML 几乎一模一样（都进了桌面版模板），只有资源加载不同

**取证（决定性一步）**

```sh
curl -sS -o /dev/null -w '%{content_type} %{size_download}\n' \
  'https://e.akkdiy.cn/usr/themes/handsome/assets/css/handsome.min.css?v=9.2.120230801501'
# application/json 340        ← 正常应为 text/css 154783
```

响应正文是挑战 JSON（`error_code` / `encrypt_type` / `key` / `nonce`），
且响应头为 `cf-cache-status: HIT`、`Age: 26335`。
加一个随机 query（`?cb=...`）后变成 `MISS`，立刻返回正确的 `text/css` 154783 字节。

**根因**

某次请求带着「应用不认识的 Host」打到源站，源站前面的反爬/WAF 返回了挑战 JSON。
Cloudflare 按**静态资源 URL** 把这条错误响应缓存下来（`Cache-Control: max-age=1` 但边缘没按它过期），
之后浏览器请求 CSS/JS/图片拿到的都是这段 JSON → 整页无样式。
换域名（`e1`）请求的是另一份缓存键，所以一切正常。

**修复（0.43.2）**

1. `cloudflare.js` 增加 `purgeCacheFor(hostname)`（`purge_cache` + `hosts`）
2. 改上游域名 / 切直通 时**自动清缓存**；另加面板「清缓存」按钮与 `POST /api/sites/:id/purge`
3. 排查顺序：**先看 Content-Type，再看模板**。`application/json` 出现在 css/js/jpg 上，就是缓存中毒

**手动兜底**（Token 没有 Cache Purge 权限时）

Cloudflare 后台 → 该域名 → Caching → Purge Everything，然后强刷（Ctrl+Shift+R）。

**规则**：**凡是「按 Host 生成内容」的入口，改了 Host 就必须清边缘缓存**。

### 16.16 源站列表里混了一个「同机别的服务」→ 一半请求是 502

**现象**：`eee.akkdiy.cn` 时好时坏，坏的时候整页是一个 **Synology 502** 页面。

**根因**：同一台 NAS 上 `10.0.0.105:8080` 是另一个服务（DSM/旧面板），它自己回 502。
聚合入口轮询到这条源站时，把它的 502 原样透传给浏览器 —— 看起来像 awamesh 挂了。

**修复（0.43.3）**

1. `proxyOnce` 增加 `fallback`：源站返回 **5xx** 时不提交响应，直接换下一个源站（连接失败同样换）
2. 最多试 4 个源站，并记录每个的健康状态（主备切换复用）
3. 只有「后面没有可试的源站」时才原样返回 5xx，单源站行为不变

**规则**：**源站列表只能放真正要发布的服务**；同机其它端口不要当备用源站填进来。


### 16.17 非标准端口入口（`:18080`）CSS 全丢 + 图片 `ERR_BLOCKED_BY_ORB`

**现象**：`http://eee.akkdiy.cn:18080` 打开是「裸奔页」——版式塌成左栏、侧栏图表全停在 `Loading...`，
Network 里几张图红字 `net::ERR_BLOCKED_BY_ORB`。同一个站用 80/443 访问完全正常。

**根因（两段叠加）**

1. 0.49.52 转发时把 Host 里的端口去掉了（`eee.akkdiy.cn:18080` → `eee.akkdiy.cn`），
   应用（Typecho / WordPress / Emlog）据此生成的**绝对地址全是不带端口的裸域名**。
2. 浏览器在 `:18080` 下解析 `http://eee.akkdiy.cn/usr/...css` 会退回 **:80**，
   而 :80 通常是 Nginx Proxy Manager 的 Default Site → 静态文件 **502**、HTML 被 **ORB** 拦。
   于是 `handsome.min.css` 进不来 → 整页无样式；`url(//host/x.webp)` 拿到 HTML → 被 ORB 丢弃。

**定位口径（别再靠猜）**

```sh
# ① 页面里到底有多少不带端口的绝对地址（大于 0 就是这个问题）
curl -s -H 'Host: eee.akkdiy.cn' http://127.0.0.1:18080/ | grep -oE 'https?://eee\.akkdiy\.cn(:\d+)?' | sort | uniq -c
# ② 裸域名在 :80 上是什么
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' -H 'Host: eee.akkdiy.cn' http://HOST/usr/themes/xxx/assets/css/x.css
# ③ 同样路径在 :18080 上是不是好的（好 → 说明后端没问题，是端口丢了）
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' -H 'Host: eee.akkdiy.cn' http://127.0.0.1:18080/usr/themes/xxx/assets/css/x.css
```

**修复（0.49.57）**：`proxyOnce` 的 HTML 改写里加「端口补全」——
客户端 Host 带非标准端口时，把 `http(s)://裸域名` 和协议相对的 `//裸域名` 补回真实端口；
`Location` 头同步补。只在端口非 80/443 时生效，已带端口的不双写，外站域名不碰。

**规则（以后不许再犯）**

- **去掉 Host 端口 ≠ 改写完成**：只要动了 `headers.host`，就必须同时补回响应体里的绝对地址，两者是一对。
- 新增/修改任何反代改写逻辑，先问一句：**这个站被非标准端口访问时会怎样**。
- 看到 `ERR_BLOCKED_BY_ORB` 先查「资源是不是打到了别的端口/别的站」，别去查 CORS。

**回归**：`非标准端口入口：绝对地址补回端口 / 协议相对地址补回端口 / 不双写端口`（起 echo 源站走真反代，不只看源码）



## 五、CI / 构建

### 17. Actions 里堆了 8 个运行，说好的只留 3 个

**根因**：清理任务 ①依赖 build 成功 ②先 `continue` 再计数（实际保留 4 个）③没按 workflow 过滤  
**有效修复**：独立 job + REST 列表按时间倒序切 `.[3:]` 删除，不依赖 build。

---

## 六、我（助手）的流程错误 —— 必须避免

| # | 错误                            | 正确做法                             |
| - | ----------------------------- | -------------------------------- |
| 1 | 改默认值没评估影响面（自动切 hub 默认开 → 全网断） | 动默认值必须：写清影响、给回滚、测试钉住             |
| 2 | 改脚本不先 `sh -n`（join.sh 被改烂）    | 生成脚本 → `sh -n` + `dash -n` → 才发版 |
| 3 | 只改 `CREATE TABLE` 不加 `ALTER`  | 两处都写                             |
| 4 | 拿打码占位符去 grep（`grep hzyf`）     | 用设备名查库，不要用被遮蔽的公钥片段               |
| 5 | 只验证自己改的那一层就说"好了"              | 按完整链路验证：设备 → 网络 → 接口 → 数据库 → 页面  |
| 6 | 猜着修，一次改一个变量                   | 先拿证据（tcpdump / 握手 / 字节数）再改       |
| 7 | 创建时联动、删除时忘了                   | 成对检查                             |
| 8 | 说"已发布"但没真发（0.32.4）            | 发版后立刻验证版本号                       |

---

## 七、每次动手前的检查清单

```
[ ] 读本文，确认要改的地方没有历史坑
[ ] 改的是不是默认值？影响谁？怎么回滚？
[ ] 生成 shell 脚本了吗？sh -n + dash -n 过了吗？
[ ] 加表字段了吗？ALTER 写了吗？
[ ] 新增资源有对应清理逻辑吗？
[ ] ./test-all.sh 全绿了吗？（当前 29 条）
[ ] 发版后确认 /api/health 版本号真的变了
```

---

## 八、稳定拓扑（当前唯一推荐形态）

```
每个节点：只连控制台一个对端（allowed-ips = 整个 mesh）
控制台  ：ip_forward=1 + rp_filter=0 + FORWARD ACCEPT + hub SNAT
策略    ：不自动切直连。永远经控制台。
在线判断：握手 180s 内 或 HTTP 上报 180s 内
```

牺牲一跳延迟，换取确定性。要直连必须先证明**双向**可达，再手动开，且不要做成自动切换。
