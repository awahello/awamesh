# 变更记录

本项目遵循语义化版本；`0.x` 阶段内部结构可能调整，升级前请备份 `data/`。

## 0.49.0
- 概览重做：顶部总状态横幅 + 「功能体检」逐项（节点/控制台 WG/中继/Hub/隧道/聚合入口/备机/DDNS/Cloudflare），每项给正常/注意/异常与一句原因
- 流量日志路由可展开：每条路由显示去程、回程完整跳点与「为什么走这条」
- 「永不回切」只在「已接管的备机」上出现，转正后隐藏；勾选需二次确认，避免误触
- 侧栏角色标识：主控 / 备机 / 已接管 / 主控·已转正

## 0.48.3
- 修复：备机切 DNS 时只用「第一个域名所在的 zone」，面板域名与 Endpoint 域名跨 zone 时会改错地方 → 改为按名字逐级发现 zone
- 修复：`/standby.sh` 被拒时返回 400 + 脚本，`curl -f` 会把提示吞掉 → 改为 200 + 带说明的脚本（打印原因后 exit 1）
- 优化：一键配置后校验域名解析是否已指向本机公网 IP，不一致时在返回步骤里提示（DNS 传播中）
- 补充回归：DNS 跨 zone 识别

## 0.48.2
- 备机安装命令改为受控：只有「主控」或「已接管且永不回切」的实例才能生成；普通备机按钮隐藏，直接访问脚本地址返回可读错误
- `/standby.sh` 被拒绝时返回 shell 注释而不是 JSON，避免 `curl | sh` 出现语法错误

## 0.48.1
- 面板侧栏显示当前身份：`主控` / `备机` / `已接管` / `主控·已转正`
- 「永不回切」改为运行时开关：没勾时主控恢复即交还全部并退回备机；勾了则永久保持主控并可生成下一台备机
- 接管期间产生的新配置，交还前会先推回主控（不丢改动）

## 0.48.0
- 数据面兜底：勾了 `hub` 角色的设备升级为「第二服务端」——控制台给它下发各节点的真实 endpoint，并在它身上加 mesh↔mesh SNAT，可独立转发
- 节点守护：控制台连续 300 秒无握手 → 自动把对端切到备用入口（hub）；控制台 HTTP 健康恢复 → 自动切回。日志写 `/var/log/awa-peers.log`
- 备机接管后默认**回切**；新增运行时开关「永不回切」（备机面板可勾），勾选后保持主控，可继续生成下一台备机
- 修复：state 脚本拼接时数组提前闭合导致的语法错误

## 0.47.0
- 新增「一键自动配置」：自动把 Endpoint 变域名（`mesh.<主域名>:51820`）、建/修灰云 A 记录、补对外地址、预填 DDNS 域名
- 修复：备机常驻时会执行 DDNS，把记录改成备机 IP 与主控互相打架 → 备机标记 `AWA_STANDBY=1` 并跳过 DDNS
- 主备流程收敛为：点两次（一键配置 → 生成命令）+ 备机执行一次命令

## 0.46.1
- 修复：备机安装脚本用未加引号的 heredoc，安装时把 `$ME/$CUR/$2` 等运行期变量提前展开成空值
  （语法检查能过、逻辑全废）。改为「参数写 agent.env + 脚本用引号 heredoc」
- 修复：切 DNS 时未显式关闭 Cloudflare 代理，橙云会导致 UDP 51820 不通。现在 PATCH 固定 `proxied:false`
- 新增：设置页显示 Endpoint 是域名还是裸 IP，并提供「检查并修复 DNS」一键补 A 记录 / 关代理 / 改 TTL 60

## 0.46.0
- 主备接管（B 方案）内置进面板：设置 → 主备接管 → 生成一条命令，备机执行即完成安装
- 备机常驻热备：每分钟从主控拉 bundle 并导入；主控连续 3 次不可用自动把 DNS 切到备机
- 自动回切：主控连续 3 分钟健康后，备机先把数据推回主控，再切回 DNS（不丢接管期间的数据）
- 新增 DDNS：每 5 分钟检查公网 IPv4，变化时更新 Cloudflare A 记录（TTL 60），适配 OpenWrt/家宽动态 IP
- 备份 bundle 增加 `sites`（聚合入口）与 `settings`，备机接管后聚合入口配置完整
- 文档 `docs/HA.md`：模型、边界、验证、回滚

## 0.45.0
- 流量日志升级为「实时 + 路径链」：握手/端点/收发在读页面时直接读内核（`wg dump`），采样只用于算速率；
  顶部标出「数据新鲜 / 数据较旧」与最近采样时间
- 新增「路径表（A → B 实际经过谁）」：直连显示 A → B；否则显示 A → 控制台 → B，接入走中继时插入中继节点，
  发布的 LAN 网段显示 A → 控制台 → 网关 → 网段
- 新增「访客 → 源站路径」：访客 → Cloudflare 边缘 → 隧道/端口 → 聚合入口（L4 直通或反代选源站）→ 每个源站，
  并标出每个源站的探活状态
- 对外入口只列 awamesh 自己创建的站点（不再把 Cloudflare 上其它项目的 ingress 混进来）
- 侧栏按「监控 / 组网 / 对外 / 系统」分组，宽度与行距调整

## 0.44.1
- 新增「流量日志」页：连接明细（方式/端点/握手/速率/累计）、完整路由表、对外入口、角色说明、最近事件
- 反代性能：keep-alive 连接池、DNS 缓存 30s、TCP_NODELAY（反代 + L4）
- 修复：控制台公钥只从 `wg show` 读，取不到时 state 脚本一条对端都不下发 → 改为回退到库里的公钥
- 修复：`/api/sites` 回显的「改写内网地址 / 保留 Host」默认值与运行时相反，面板会误导用户
- 修复：流量日志定时器静默刷新时叠加，长时间停留会越刷越快
- 修复：L4 透传用自己的健康表，主备切换学不到死源站 → 与主反代共享
- 面板监听端口默认值统一为 18080（原来提示里混着 8080）

## 0.4.4
- 每日自动备份：启动 30 秒后与每 24 小时把整份配置写到 `data/auto-backup/awamesh-YYYY-MM-DD.json`，
  保留最近 7 份（`AWA_AUTO_BACKUP=0` 可关），方便 rsync 到备机
- README 新增「多部署端与高可用」：域名 + 冷备 / 主备共享 data / 真多活 三档对比与接管步骤

## 0.4.3
- 节点 `awa-peers` 与中继 `awa-relay-check` 的自清理改为「连续 3 次 401」才执行；
  200 清零计数，000/502/404 一律不动 —— 控制台升级、反代重启不会误删受控端配置

## 0.4.2
- OpenWrt：自动创建 `awamesh` firewall zone（input/output/forward ACCEPT + masq + mtu_fix）与两条 forwarding，
  避免「接口起来了但外面访问不到」；卸载时一并删除 zone
- 接入前检测网段冲突（已有接口占用同一 /24 时直接中止并给出改法）

## 0.4.1
- `install.sh` 重写：端口避让（TCP/UDP）、生成并复用 `AWA_SECRET`、健康检查打印版本与首次口令、
  `awa0` 未托管时给出 `privileged` 修复命令
- `deploy.sh`：OpenWrt 检测到 `uci` 时改用 UCI 写 `awa0` + `network reload`（不再需要 `ip link`）；`opkg` 装 `kmod-wireguard`
- README 架构图重画：去掉 Headscale，标注内置 WireGuard 服务端与 cloudflared 位置

## 0.4.0
- 新增备份与迁移：`GET /api/backup/export`、`POST /api/backup/import`（覆盖 / 合并），
  导出不含后端口令，敏感字段仍由 `AWA_SECRET` 加密
- 界面重新配色（深海青）：主按钮、导航选中、链接统一走 `--accent`，深浅色各一套
- 侧栏页脚与 README 加上版权 www.akkdiy.cn

## 0.3.9
- **修复**：`docker/entrypoint.sh` 里 `if [ "\${AWA_WG_ENABLE:-1}" = "1" ]` 多了反斜杠，条件恒为假，
  容器一直以 `node`(uid 1000) 运行 → 有效能力被内核清空 → `ip link add ... type wireguard` 报
  `RTNETLINK answers: Operation not permitted`，与 `cap_add` / `privileged` 无关
- 启动日志新增 `[wg] 运行身份：uid=0（root）` / `uid=1000（非 root，能力会被清空）`
- 连通性自检返回 `uid`，界面显示运行身份；非 root 时直接给出原因

## 0.3.8
- `upgrade.sh` 先跑 `docker compose config` 校验；遇到「key already defined」自动去重
  （只保留第一份 `privileged:`，原文件备份为 `docker-compose.yml.broken-*`）

## 0.3.7
- 新增 `upgrade.sh`：一条命令升级（自动找目录、备份、pull、重建、健康检查、版本对比）
- 新增 `GET /api/update/check` 与面板「版本与升级」卡片，显示当前/最新版本与升级命令

## 0.3.6
- 设备「配置」弹层显示实时握手、rx/tx、对端是否在接口里，并给出下一步提示
- 新增 `GET /api/devices/:id/status`

## 0.3.5
- 连通性自检显示容器实际监听端口；与 Endpoint 端口不一致时直接给 compose 改法

## 0.3.4
- 中继「从地图摘除」改为只 `docker stop`，配置保留；「删除」才彻底卸载
- `awa-relay.timer` 每 60 秒询问 `/api/relay/state`，按 `enabled` 停/启，凭据消失即卸载

## 0.3.3
- 面板删除设备时，节点在 60 秒内自清理（接口 / 配置 / 凭据 / 定时器）
- 删除弹层新增「手动卸载命令」（Linux/OpenWrt 与 Windows），节点离线也能清
- 中继接入命令注入凭据 + 自检定时器

## 0.3.2
- 修复反代（Cloudflare / Nginx）场景下部署命令带 `:18443` 导致 `Connection timed out`
- 新增「对外地址」（`public_url`）并可一键测可达
- 吊销/删除后 `/api/join/state` 返回 401，节点据此自清理
- 新增 `POST /api/devices/:id/delete`（连记录与事件一起清）

## 0.3.1
- WireGuard 服务端分「自动（部署端当服务端）」/「自定义（中继 / OpenWrt / 端口映射）」两种模式
- 新增 `GET /api/wg/check` 连通性自检（公网地址、Endpoint 是否指向本机、托管状态）
- 启动时 UDP bind 探测，WireGuard 端口被占用自动避让
- Cloudflare / Tailscale 卡片内置「怎么获取」教程与直达链接

## 0.3.0
- 角色可叠加：节点 / 中继 / 网关 / 出口 / 服务端；控制台改，节点 60 秒内跟随
- 新增 `GET /api/join/state` 下发期望状态（对端 allowed-ips + forward 开关）
- Windows 一键接入：`/dp/<token>/windows`
- 设备「发布」：`mesh_ip:port` 经 Cloudflare 隧道映射成域名
- Tailscale 兜底：WireGuard 20 秒未握手则自动接入 443
- 安全基线：CSP / CSRF 同源校验 / 登录限速 / API 限流 / 来源白名单 / 改口令后会话全部失效

## 0.2.2
- 节点上报公网地址时识别 CGNAT（`100.64/10`），自动退回 IPv6
- 控制台每 20 秒从内核学习对端真实 endpoint（NAT 常改写源端口）
- 区分「节点自报地址」与「内核学到的映射」，路径列不再恒显示直连

## 0.2.1
- 设备「一键部署」：`curl | sh` 一条命令，凭据内嵌，脚本自取配置
- 启动日志新增 NET_ADMIN 实测（`CapEff` bit 12），直指 `cap_add` 是否生效
- 修复启动顺序：先生成服务端密钥再接管接口

## 0.2.0
- 控制台自己作为 WireGuard 服务端（`awa0`），容器重建后从库恢复全部对端
- `wg show` 状态导入、吊销时同步移除 peer
- 中继真实探测（TCP）、中继镜像 `awamesh-relay`
- Cloudflare Token 面板配置（AES-GCM 加密落库）

## 0.1.0
- 首个可用版本：设备 / 中继 / 隧道 / 事件 / 设置，SQLite，单容器
