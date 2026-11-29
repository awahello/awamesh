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
| 尝试 | 结果 |
|---|---|
| 加 `fwmark 0x8000` + 独立路由表 | ❌ 把流量从"能用的代理路径"赶到"被封的 pppoe 直连"，全断 |
| `ip route ... table 100` 不带 `src` | ❌ PPPoE 源地址选择失败，包直接丢 |
| 强制所有节点走代理 | ✅ 这才是正解（`win` 在同出口能通就是证据） |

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
| 方式 | 需要 | 访问 |
|---|---|---|
| 直连 80 | `ports: "80:8080"` + 安全列表放行 | `http://域名` |
| 直连 8000 | `ports: "8000:8080"` | `http://域名:8000` |
| CF 隧道 | 配 Account ID + Token | `https://域名` |

---

### 16. 域名用 IPv6 上报，别人直连基本不通

**根因**：公网地址探测走了 IPv6 出口。
**有效修复**：强制 IPv4（`curl -4`），没有就留空。
**回归**：`节点能拉到自身角色与 forward 开关`（state 内容完整）

---

## 五、CI / 构建

### 17. Actions 里堆了 8 个运行，说好的只留 3 个

**根因**：清理任务 ①依赖 build 成功 ②先 `continue` 再计数（实际保留 4 个）③没按 workflow 过滤
**有效修复**：独立 job + REST 列表按时间倒序切 `.[3:]` 删除，不依赖 build。

---

## 六、我（助手）的流程错误 —— 必须避免

| # | 错误 | 正确做法 |
|---|---|---|
| 1 | 改默认值没评估影响面（自动切 hub 默认开 → 全网断） | 动默认值必须：写清影响、给回滚、测试钉住 |
| 2 | 改脚本不先 `sh -n`（join.sh 被改烂） | 生成脚本 → `sh -n` + `dash -n` → 才发版 |
| 3 | 只改 `CREATE TABLE` 不加 `ALTER` | 两处都写 |
| 4 | 拿打码占位符去 grep（`grep hzyf`） | 用设备名查库，不要用被遮蔽的公钥片段 |
| 5 | 只验证自己改的那一层就说"好了" | 按完整链路验证：设备 → 网络 → 接口 → 数据库 → 页面 |
| 6 | 猜着修，一次改一个变量 | 先拿证据（tcpdump / 握手 / 字节数）再改 |
| 7 | 创建时联动、删除时忘了 | 成对检查 |
| 8 | 说"已发布"但没真发（0.32.4） | 发版后立刻验证版本号 |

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
