#!/bin/sh
# 提交前密钥扫描：命中就拒绝提交。
#   sh scripts/secret-guard.sh           # 扫暂存区（pre-commit 用，毫秒级）
#   sh scripts/secret-guard.sh --all     # 扫全部历史（发版前用，几秒）
# 装成钩子：git config core.hooksPath .githooks
set -u

MODE="${1:-staged}"
TMP="$(git rev-parse --git-dir)/awa-guard.tmp"
trap 'rm -f "$TMP"' EXIT

# 明显是占位/示例的行，不算泄露
PLACE='change[_-]?me|your[_-]|example|placeholder|xxxx|\*\*\*|<[^>]+>|\$\{|process\.env|os\.environ|dummy|fake|sample|redacted'

PAT='AKIA[0-9A-Z]{16}'
PAT="$PAT"'|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}'
PAT="$PAT"'|AIza[0-9A-Za-z_-]{35}|sk_live_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{32,}'
PAT="$PAT"'|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[baprs]-[0-9A-Za-z-]{10,}'
PAT="$PAT"'|(token|secret|password|passwd|api[_-]?key|auth[_-]?key|access[_-]?key)[[:space:]]*[:=][[:space:]]*["'"'"'][A-Za-z0-9_.+/=~:@-]{20,}["'"'"']'
PAT="$PAT"'|https?://[^[:space:]:@/]{2,}:[^[:space:]:@/]{6,}@[A-Za-z0-9.-]+'

HITS=0

# 1) 文件名层面：密钥/数据库类文件一律不许进
if [ "$MODE" != "--all" ]; then
  BAD='(^|/)(\.env(\..*)?|id_rsa|id_ed25519|.*\.pem|.*\.key|.*\.p12|.*\.pfx|credentials\.json|secrets?\.(json|ya?ml)|.*\.db|\.gh-device\.json|\.gh-token)$'
  NAMES="$(git diff --cached --name-only 2>/dev/null | grep -iE "$BAD" || true)"
  if [ -n "$NAMES" ]; then
    echo "❌ 拒绝提交：暂存区里有密钥/数据库类文件"
    printf '%s\n' "$NAMES" | sed 's/^/   /'
    HITS=1
  fi
fi

# 2) 内容层面
if [ "$MODE" = "--all" ]; then
  git log -p --all --no-merges -U0 2>/dev/null | grep '^+' | grep -v '^+++' | sed 's/^+//' > "$TMP" || true
else
  git diff --cached --unified=0 2>/dev/null | grep '^+' | grep -v '^+++' | sed 's/^+//' > "$TMP" || true
fi

FOUND="$(grep -niE "$PAT" "$TMP" 2>/dev/null | grep -viE "$PLACE" | cut -c1-200 || true)"
if [ -n "$FOUND" ]; then
  echo "❌ 发现疑似密钥："
  printf '%s\n' "$FOUND" | sed 's/^/   /'
  HITS=1
fi

if [ "$HITS" != "0" ]; then
  echo ""
  echo "   改法：值改成占位符，或从环境变量读（process.env / \$AWA_XXX），别写死在文件里。"
  echo "   误报：把该行加进本脚本的 PLACE 正则。"
  exit 1
fi

echo "✅ 没发现密钥（扫了 $(wc -l < "$TMP" | tr -d ' ') 行）"
exit 0
