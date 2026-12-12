#!/usr/bin/env bash
# 用法：scripts/deploy.sh [--with-deps] [--smoke-script 本号] [--dry-run]
set -euo pipefail
cd "$(dirname "$0")/.."

smoke_id=""
dry=0
while (($#)); do
  case "$1" in
    --with-deps) : ;; # 每次均在暂存目录安装冻结依赖
    --smoke-script)
      [[ ${2:-} =~ ^[a-zA-Z0-9_-]+$ ]] || { echo "请提供有效的本号" >&2; exit 2; }
      smoke_id=$2; shift ;;
    --dry-run) dry=1 ;;
    *) echo "未知参数 $1" >&2; exit 2 ;;
  esac
  shift
done

for script in scripts/deploy.sh scripts/deploy-activate.sh; do bash -n "$script"; done
pnpm run typecheck
pnpm test
if [[ $dry == 0 && -n "$(git status --porcelain)" ]]; then
  echo "工作区有未提交改动，请先确认待发布版本" >&2; exit 1
fi

pnpm run build
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
revision=$(git rev-parse HEAD)
printf '%s\n' "$revision" > "$stage/RELEASE"
archive="$stage/server.tgz"
# 只发布工作区的项目文件和本次构建。数据、密钥及本机原生依赖留在各自环境。
COPYFILE_DISABLE=1 tar czf "$archive" --exclude=node_modules --exclude='.DS_Store' --exclude='._*' \
  --exclude='*.bak*' --exclude='*.log' --exclude='.env' --exclude='.env.local' \
  apps/server/{package.json,tsconfig.json,vite.config.ts,src,dist,test} packages/config \
  public scripts/{deploy.sh,deploy-activate.sh,build-web.ts,eval-ai-prob.ts} test/ui \
  package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json vite.config.ts playwright.config.ts \
  README.md .gitignore .env.example -C "$stage" RELEASE
tar tzf "$archive" > "$stage/files"
for file in apps/server/dist/index.mjs apps/server/dist/web/index.html.br apps/server/dist/web/login.html.gz apps/server/src/cli/backfill-tags.ts public/index.html scripts/deploy-activate.sh pnpm-lock.yaml RELEASE; do
  grep -Fxq "$file" "$stage/files" || { echo "发布包缺少 $file" >&2; exit 1; }
done
if grep -Ev '^\.env\.example$' "$stage/files" | grep -E '(^|/)(node_modules|package-lock\.json|server-node\.ts|\.data|\.env(\..*)?)($|/)' >&2; then
  echo "发布包含有非运行文件" >&2; exit 1
fi
if [[ $dry == 1 ]]; then
  echo "本地预演通过，发布包共 $(wc -l < "$stage/files") 个条目"
  exit 0
fi

[[ ! -f .env.deploy ]] || source ./.env.deploy
ssh_flags=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -p "${PIA_SSH_PORT:-22}" "${PIA_SSH_USER:-root}@${PIA_SSH_HOST:?请设置 PIA_SSH_HOST}")
ssh_cmd=(ssh)
if [[ -n "${PIA_SSH_PASS:-}" ]]; then
  export SSHPASS="$PIA_SSH_PASS"
  ssh_cmd=(sshpass -e ssh)
fi
remote() { "${ssh_cmd[@]}" "${ssh_flags[@]}" "$@"; }
manager=$(node -p 'require("./package.json").packageManager')
release=$(date +%Y%m%d-%H%M%S)-$$
remote "cd /opt/pia && mkdir .deploy-$release && tar xzf - -C .deploy-$release" < "$archive"
remote "cd /opt/pia && flock -n .deploy.lock bash -s -- $release '$smoke_id' $manager" < scripts/deploy-activate.sh
