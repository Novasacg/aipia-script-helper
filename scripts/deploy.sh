#!/usr/bin/env bash
# 部署到生产(piaxi.fun):备份 → tar 上传 src/public(可选依赖文件) → 重启 → 冒烟检查，失败自动回滚。
#
# 用法:scripts/deploy.sh [--with-deps] [--smoke-script <本号>] [--dry-run]
#
# 凭据(不写进仓库):
#   PIA_SSH_PASS   服务器 root 密码；未设置时从 gitignored 的 CLAUDE.md 读取，绝不打印。
#   PIA_SSH_HOST   默认 192.0.2.1;PIA_SSH_PORT 默认 22;PIA_SSH_USER 默认 root。
# 冒烟检查在服务器上用 /opt/pia/.env 的 ACCESS_TOKEN(共享身份)调用 /api/me 与打开一个剧本，令牌不离开服务器。
# 绝不触碰 /opt/pia/.data(只读)。
set -euo pipefail
cd "$(dirname "$0")/.."

WITH_DEPS=0; SMOKE_ID=""; DRY=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-deps) WITH_DEPS=1 ;;
    --smoke-script) SMOKE_ID="$2"; shift ;;
    --dry-run) DRY=1 ;;
    *) echo "未知参数:$1" >&2; exit 2 ;;
  esac
  shift
done

HOST="${PIA_SSH_HOST:-192.0.2.1}"; PORT="${PIA_SSH_PORT:-22}"; USER_="${PIA_SSH_USER:-root}"
if [[ -z "${PIA_SSH_PASS:-}" && -f CLAUDE.md ]]; then
  PIA_SSH_PASS="$(grep -o '密码:`[^`]*`' CLAUDE.md | head -1 | sed -E 's/密码:`([^`]*)`/\1/')"
fi
SSH=(ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -p "$PORT" "$USER_@$HOST")
if [[ -n "${PIA_SSH_PASS:-}" ]]; then
  command -v sshpass >/dev/null || { echo "需要 sshpass(brew install sshpass)或配置 SSH 密钥" >&2; exit 2; }
  export SSHPASS="$PIA_SSH_PASS"; SSH=(sshpass -e "${SSH[@]}")
fi
remote() { "${SSH[@]}" "$@"; }

TS="$(date +%Y%m%d-%H%M%S)"
BACKUP="/opt/pia/backup-$TS"
FILES=(src public)
[[ $WITH_DEPS == 1 ]] && FILES+=(package.json package-lock.json)

echo "== 本地检查"
npm run typecheck >/dev/null
npm test >/dev/null 2>&1 || { echo "单测失败，中止部署" >&2; exit 1; }
[[ -z "$(git status --porcelain -- src public package.json package-lock.json)" ]] || { echo "src/public 有未提交改动，中止" >&2; exit 1; }
echo "提交 $(git rev-parse --short HEAD)"
[[ $DRY == 1 ]] && { echo "(dry-run)将备份到 $BACKUP 并上传:${FILES[*]}"; exit 0; }

echo "== 备份 → $BACKUP"
remote "set -e; mkdir -p '$BACKUP'; cd /opt/pia; cp -a src public package.json package-lock.json '$BACKUP'/"

echo "== 上传"
COPYFILE_DISABLE=1 tar czf - --exclude='._*' --exclude='.DS_Store' --exclude='*.bak' "${FILES[@]}" \
  | remote "set -e; cd /opt/pia; mkdir -p .deploy-$TS; tar xzf - -C .deploy-$TS; \
      find .deploy-$TS -name '._*' -delete; \
      rm -rf src public; mv .deploy-$TS/src src; mv .deploy-$TS/public public; \
      if [ -f .deploy-$TS/package.json ]; then cp .deploy-$TS/package.json .deploy-$TS/package-lock.json .; fi; \
      rm -rf .deploy-$TS; chown -R ubuntu:ubuntu src public package.json package-lock.json"
if [[ $WITH_DEPS == 1 ]]; then
  remote "cd /opt/pia && sudo -u ubuntu npm ci --omit=dev --no-audit --no-fund >/dev/null"
fi

echo "== 重启并冒烟检查"
smoke() {
  remote "SID='$SMOKE_ID' bash -s" <<'SMOKE_EOF'
set -e
cd /opt/pia
systemctl restart pia
P=$(sed -n 's/^PORT=//p' .env); P=${P:-4173}
for i in $(seq 1 30); do curl -sf -o /dev/null "http://127.0.0.1:$P/api/health" && break; sleep 1; done
fail() { echo "冒烟失败:$1"; exit 1; }
curl -sf -o /dev/null "http://127.0.0.1:$P/api/health" || fail health
curl -sfI "http://127.0.0.1:$P/" | grep -qi '^content-security-policy:' || fail "首页/CSP"
curl -sfI "http://127.0.0.1:$P/admin.html" | grep -qi '^content-security-policy:' || fail "admin CSP"
T=$(sed -n 's/^ACCESS_TOKEN=//p' .env | tr -d "\"'")
code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $T" "http://127.0.0.1:$P/api/me"); [ "$code" = 200 ] || fail "/api/me $code"
[ -n "$SID" ] || SID=$(ls .data/script | grep -v '^\._' | head -1 | sed 's/\.json$//')
code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $T" "http://127.0.0.1:$P/api/scripts/$SID"); [ "$code" = 200 ] || fail "打开剧本 $SID: $code"
code=$(curl -s -o /dev/null -w '%{http_code}' --resolve piaxi.fun:443:127.0.0.1 https://piaxi.fun/); [ "$code" = 200 ] || fail "HTTPS 首页 $code"
systemctl is-active --quiet pia || fail "服务未运行"
echo "冒烟通过(剧本 $SID)"
SMOKE_EOF
}
if ! smoke; then
  echo "== 冒烟失败，回滚到 $BACKUP" >&2
  remote "set -e; cd /opt/pia; rm -rf src public; cp -a '$BACKUP'/src '$BACKUP'/public .; cp '$BACKUP'/package.json '$BACKUP'/package-lock.json .; chown -R ubuntu:ubuntu src public package.json package-lock.json; systemctl restart pia; sleep 3; systemctl is-active pia"
  remote "journalctl -u pia -n 40 --no-pager" || true
  exit 1
fi
echo "== 完成，备份目录:$BACKUP"
