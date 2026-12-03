#!/bin/sh
# 一次跑完所有回归。任何一条挂了就别合并。
set -e
echo "⚠  动手前请先读 docs/INCIDENTS.md（踩过的坑与硬约束）"
echo
echo "== 静态审计 =="
python3 scripts/audit.py
echo "== 端到端 =="
python3 scripts/e2e.py
echo "== 历史回归清单 =="
node scripts/regress.mjs
echo "== 路由冒烟（每个 GET 接口都打一遍，抓 500/崩进程）=="
node scripts/routes-smoke.mjs
echo "== 部署/安全 =="
node scripts/selftest.mjs
node scripts/deploy-test.mjs
node scripts/security-test.mjs
echo
echo "✅ 全部通过"
