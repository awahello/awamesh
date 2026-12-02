# 给后续改动者的约定（含 AI）

## 动手前必须做

1. **先读 [`docs/INCIDENTS.md`](docs/INCIDENTS.md)** —— 里面是踩过的每一个坑，逐条对应回归断言。
   角色与互通方式看 [`docs/TOPOLOGY.md`](docs/TOPOLOGY.md)（面板「流量日志」页同口径）。
2. 改完跑 `./test-all.sh`（当前 29 条），全绿才提交。

## 不可违反的硬约束

| 约束 | 原因 |
|---|---|
| 节点只下发「控制台」一个对端 | 多个 `/32` 并存时内核按最具体路由选 peer，行为不可预测 |
| 不自动在「直连 / 控制台」之间切换 | NAT 环境必然振荡，表现为「好两分钟又断」 |
| 对端清理必须判空 | `KEEP` 为空会删光所有 peer |
| 容器启动：`ip_forward=1` + `rp_filter=0` + `FORWARD ACCEPT` + hub `MASQUERADE` | 缺一条就是「能 ping 通控制台、节点之间全丢」 |
| 生成的 shell 脚本必须 `sh -n` + `dash -n` 通过 | busybox ash 边解析边执行，语法错会让整段脚本静默中止 |
| 给已有表加列：`CREATE TABLE` 与 `ALTER TABLE` 两处都写 | 老库不会重建表 |
| 资源成对创建/清理 | 站点↔DNS/隧道、设备↔peer/token、中继↔frps |
| 401 永不自毁 | 密钥轮换/旧命令会误触发，曾导致节点把自己删干净 |
| **任何密钥/口令/数据库文件都不许进 git** | 仓库是公开的。`.diag/` 曾经把 `standby.sh`（含 AWA_SECRET、备用机 TOKEN）和 `awamesh.db` 提交进历史，删掉文件也没用——历史里还在。用 `scripts/secret-guard.sh` 做提交前扫描 |
| 提交前跑 `sh scripts/secret-guard.sh` | 拦 AKIA/ghp_/sk-/私钥/URL 带口令/长 token 赋值；命中就拒绝提交 |
| 动了 Host 头就必须同步补回响应体里的绝对地址 | 去端口的 Host 会让应用生成裸域名 URL，`:18080` 入口 CSS 502、图片被 ORB 拦（见 INCIDENTS 16.17） |
| 改反代改写逻辑先想「非标准端口访问会怎样」 | 80/443 下一切正常，换端口才暴露；`ERR_BLOCKED_BY_ORB` 不是 CORS 问题 |

## 提交信息格式

```
fix(x.y.z): 现象一句话——根因一句话
feat(x.y.z): 做了什么，为什么
test(x.y.z): 新增哪条断言
```

## 排查顺序（不要再跳步）

```
1. 设备在线吗        → /api/devices（握手或 HTTP 心跳）
2. 控制台有它的 peer 吗 → wg show awa0（用设备名查库，别 grep 打码的公钥）
3. 对端表下发对吗     → curl /api/join/state?format=shell | sh -n
4. 隧道通吗          → wg show latest-handshakes / transfer 是否增长
5. 转发通吗          → ip_forward / rp_filter / FORWARD 计数
```

拿到证据再改代码。禁止"猜一个改一个"。

## 交付格式（每次改完必须包含）

任何一次修复/新增，回复必须包含这四段，缺一不算完成：

```
1. 改了什么        —— 一句话说清根因和修法
2. 升级命令        —— 可直接复制执行
   cd /opt/awamesh && docker compose pull && docker compose up -d --force-recreate
   docker compose exec awamesh sh -c 'wget -qO- http://127.0.0.1:18443/api/health'
3. 验证命令        —— 用户执行后能自证
4. 预期输出        —— 看到什么算成功，看到什么说明还有问题
```

版本号必须真的变了才叫发布成功（发完自己确认一遍 /api/health）。

## 发布后必须核对（别再假成功）

`git push` 的输出可能因网络抖动而丢失，或代理直接 502。**推送完必须核对远端 HEAD**：

```bash
git rev-parse HEAD
GIT_TERMINAL_PROMPT=0 git ls-remote origin refs/heads/main
```

两个哈希一致才算发布成功；不一致就重试 push（本环境代理经常 502，重试几次即可）。
只有远端提交了，GitHub Actions 才会构建新镜像，用户才 pull 得到。
