# 主备接管（B 方案）与 DDNS

> 面板「设置 → 主备接管」生成一条命令，备机执行即完成安装、热备与自动接管。
> 本文说明它到底做了什么、边界在哪、怎么验证与回滚。

## 一、整体模型

```
节点 ──(mesh.example.com:51820)──> 主控 A
                                    │  每分钟：A 提供 bundle，B 拉取并导入
                                    ▼
                                  备机 B（容器常驻、数据滞后 ≤1 分钟）
        A 连续 3 次健康检查失败 → B 把域名 A 记录切到 B_IP
        A 连续 3 次健康 → B 先把数据推回 A，再把域名切回 A_IP
```

- 备机**不是冷备**：容器一直开着，面板在 `B_IP:18443` 可访问，切换只是改 DNS。
- RPO（可能丢的数据）≈ 1 分钟；RTO（接管时间）≈ 3 分钟检测 + TTL 60 秒。
- 数据同步走 HTTP bundle（`/api/standby/bundle` → `/api/standby/apply`），不依赖 SSH / rsync，不需要开额外端口。

## 二、安装步骤

1. 主控：设置 → 对外地址填成你能访问的域名（例如 `https://awamesh.example.com`）
2. 主控：设置 → WireGuard 服务端 → Endpoint 填**域名**（例如 `mesh.example.com:51820`），DNS 必须是**灰云**
3. 主控：设置 → 主备接管 → 生成备机安装命令
4. 主控：设置 → 主备接管 → 点「检查并修复 DNS」（自动补 A 记录、关橙云、TTL 60）
5. 备机（root）：

```bash
curl -fsSL 'https://awamesh.example.com/standby.sh?key=XXXX' | sh
```

脚本会做这些事：

| 步骤 | 内容 |
|---|---|
| 目录 | `/opt/awamesh-standby`（与主控目录隔离） |
| 容器 | 同镜像，`restart: "no"`（由守护脚本控制，避免双活） |
| 密钥 | 写入与主控一致的 `AWA_SECRET`，否则库里的 CF Token 解不开 |
| 守护 | `/usr/local/bin/awa-standby.sh` + 每分钟 cron |
| 心跳 | 每分钟向主控上报自己的公网 IP（面板可见） |

## 三、守护脚本逻辑（每分钟一次，幂等）

```
主控健康？
├─ 是 → 拉 bundle 覆盖本机数据；上报 IP
│        └─ 如果当前 DNS 指向本机（我在接管）→ 连续 3 次健康后：
│             把本机数据推回主控 → DNS 切回 A_IP
└─ 否 → 连续 3 次失败 → DNS 切到本机 IP
```

关键设计：

- **防抖**：3 次连续失败才切，避免网络抖动导致来回跳
- **防丢数据**：回切前先 `bundle` 推回主控，主控拿到的是接管期间的最新数据
- **防双写**：备机平时只读（bundle 覆盖），不产生新数据；容器 `restart: no`
- **不自动回切太早**：必须连续 3 分钟健康，避免「A 刚起来又挂」

## 四、DDNS（动态公网 IP）

面板：设置 → 动态公网 IP（DDNS）

- 勾选开启，填要更新的域名（逗号分隔）
- 每 N 分钟（默认 5）检查一次公网 IPv4，变化就 PATCH Cloudflare 的 A 记录（TTL 60）
- 记录必须存在（类型 A）；脚本不负责创建

适合 OpenWrt / 家宽作为控制台或节点的场景。**WireGuard 用的那条记录必须灰云**，否则 UDP 51820 不转发。

## 五、边界与注意事项

| 事项 | 说明 |
|---|---|
| 只支持一个备机 | 多备机需要引入仲裁，暂不做 |
| 面板域名走橙云 | 切换后 CF 会回源到备机 IP，需保证备机 80/443 可被回源；更稳的做法是面板也走 Cloudflare Tunnel |
| Endpoint 用裸 IP | 切 DNS 无效，节点不会跟着走 —— 必须用域名 |
| 备机误启动两次 | 容器名固定 `awamesh-standby`，同一台机器不会起两份；不同机器各自持有独立 data |
| 凭据泄露 | `standby_token` 可一键重置（设置页），旧备机立即失效 |
| 版本不一致 | 备机镜像与主控同步拉取 `latest`；升级主控后建议在备机 `docker compose pull` 一次 |

## 六、验证清单

```bash
# 1. 主控生成命令后，备机脚本能下载且语法正确
curl -fsSL 'https://awamesh.example.com/standby.sh?key=KEY' | sh -n && echo OK

# 2. 备机在跑、数据在同步（文件时间应在 1 分钟内）
docker ps --filter name=awamesh-standby
ls -l /opt/awamesh-standby/data/awamesh.db

# 3. 面板「主备接管」里能看到备机 IP 与最后心跳

# 4. 演练接管（不真切 DNS）：手动改脚本里的 dns_set 为 echo，观察日志
tail -f /var/log/awa-standby.log
```

## 七、回滚

```bash
# 备机停掉并移除守护
crontab -l | grep -v awa-standby | crontab -
docker compose -f /opt/awamesh-standby/docker-compose.yml down
# 主控：设置 → 主备接管 → 重置备机凭据
```
