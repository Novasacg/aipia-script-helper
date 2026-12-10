#!/usr/bin/env bash
# 从 /opt/pia 在部署锁内执行。运行文件和两个 systemd 单元一起切换。
set -euo pipefail
stage=".deploy-$1"
SID=$2
manager=$3
runtime_version=$(node -p "require('./$stage/package.json').engines.node")
node="/opt/pia-runtime/node-$runtime_version/bin/node"
[[ $("$node" -v) == "v$runtime_version" ]]
backup="/var/backups/pia/$1"
install -d -m 700 /var/backups/pia "$backup" "$backup/program" "$backup/units"
units=(pia.service pia-tag-backfill.service)
for unit in "${units[@]}"; do
  file=$(systemctl show -p FragmentPath --value "$unit")
  [[ $file == "/etc/systemd/system/$unit" && -z $(systemctl show -p DropInPaths --value "$unit") ]]
  cp -a "$file" "$backup/units/"
  # 仅替换已核实的启动路径，保留用户、环境文件和定时任务参数。
  sed -E "s@^ExecStart=(/usr/bin/node|/opt/pia-runtime/node-[^/]+/bin/node) @ExecStart=$node @; s@ --env-file=.env src/server-node\.ts\$@ --env-file=.env apps/server/dist/index.mjs@; s@ --env-file=.env src/cli/@ --env-file=.env apps/server/src/cli/@" \
    "$file" > "$backup/units/$unit.new"
done
grep -Fqx "ExecStart=$node --env-file=.env apps/server/dist/index.mjs" "$backup/units/pia.service.new"
grep -Fq "ExecStart=$node --env-file=.env apps/server/src/cli/backfill-tags.ts" "$backup/units/pia-tag-backfill.service.new"
grep -Fq "ExecStart=$node --env-file=.env apps/server/src/cli/backfill-clutter.ts" "$backup/units/pia-tag-backfill.service.new"
chown -R ubuntu:ubuntu "$stage"
(cd "$stage" && sudo -u ubuntu env PATH="$(dirname "$node"):$PATH" npx --yes "$manager" install --prod --frozen-lockfile --ignore-scripts)
[[ -d $stage/node_modules && -f $stage/apps/server/dist/index.mjs ]]
# 在临时数据目录验证实际构建和目标机原生依赖。
(cd "$stage" && sudo -u ubuntu env PIA_NODE="$node" bash -euo pipefail <<'CHECK'
temp=$(mktemp -d)
DATA_DIR=$temp PORT=18479 LISTEN_HOST=127.0.0.1 "$PIA_NODE" apps/server/dist/index.mjs >"$temp/server.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; rm -rf "$temp"' EXIT
for i in {1..50}; do
  kill -0 "$pid"
  if curl -fsS -o /dev/null http://127.0.0.1:18479/api/health 2>/dev/null; then break; fi
  sleep 0.2
done
kill -0 "$pid"
curl -fsS -o /dev/null http://127.0.0.1:18479/
CHECK
)
timer_active=0
systemctl is-active --quiet pia-tag-backfill.timer && timer_active=1
installed=()
saved=()
switched=0
rollback() {
  local status=$?
  trap - EXIT
  if ((status != 0)); then
    if ((switched)); then
      systemctl stop pia || true
      for path in "${installed[@]}"; do mv "$path" "$stage/"; done
      for path in "${saved[@]}"; do mv "$backup/program/$path" .; done
      for unit in "${units[@]}"; do cp -a "$backup/units/$unit" /etc/systemd/system/; done
      systemctl daemon-reload
      systemctl start pia
    fi
    if ((timer_active)); then systemctl start pia-tag-backfill.timer; fi
    echo "发布中止，原程序仍可从 $backup 恢复" >&2
  fi
  exit "$status"
}
trap rollback EXIT
if ((timer_active)); then systemctl stop pia-tag-backfill.timer; fi
if systemctl is-active --quiet pia-tag-backfill.service; then echo "回填任务执行中" >&2; exit 1; fi
switched=1
systemctl stop pia
cp -a --reflink=auto .env .data "$backup/"
files=(apps packages public scripts test node_modules package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json vite.config.ts playwright.config.ts vibestart.jsonc README.md AGENTS.md .gitignore .env.example RELEASE)
for path in "${files[@]}" src package-lock.json; do
  if [[ -e $path || -L $path ]]; then mv "$path" "$backup/program/"; saved+=("$path"); fi
done
for path in "${files[@]}"; do mv "$stage/$path" .; installed+=("$path"); done
for unit in "${units[@]}"; do install -m 644 "$backup/units/$unit.new" "/etc/systemd/system/$unit"; done
systemctl daemon-reload
systemctl start pia
P=$(sed -n 's/^PORT=//p' .env); P=${P:-4173}
for i in $(seq 1 30); do curl -sf -o /dev/null "http://127.0.0.1:$P/api/health" && break; sleep 1; done
fail() { echo "冒烟失败:$1"; exit 1; }
curl -sf -o /dev/null "http://127.0.0.1:$P/api/health" || fail health
curl -sfI "http://127.0.0.1:$P/" | grep -qi '^content-security-policy:' || fail "首页/CSP"
curl -sfI "http://127.0.0.1:$P/admin.html" | grep -qi '^content-security-policy:' || fail "admin CSP"
# 未登录访问 /api/me 应返回 401 JSON(路由与鉴权中间件正常)
curl -s "http://127.0.0.1:$P/api/me" | grep -q '"error"' || fail "/api/me 未返回 JSON"
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$P/api/me"); [ "$code" = 401 ] || fail "/api/me 未登录应 401,实际 $code"
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$P/js/main.js"); [ "$code" = 200 ] || fail "main.js $code"
# 打开剧本：服务器上没有可用于冒烟的登录令牌，用新代码以只读存储加载一部剧本(写入即报错)
if [[ -z "$SID" ]]; then
  for candidate in .data/script/*.json; do
    [[ -f $candidate ]] || continue
    SID=$(basename "$candidate" .json)
    break
  done
fi
[[ -n $SID ]] || fail "未找到用于只读冒烟的剧本"

sudo -u ubuntu SID="$SID" "$node" --input-type=module -e '
const { FsStore } = await import("./apps/server/src/storage/fs-store.ts");
const { loadScript } = await import("./apps/server/src/core/script-loader.ts");
const fs = new FsStore(".data");
const ro = { get: (k) => fs.get(k), list: (p) => fs.list(p), put: () => { throw new Error("只读冒烟不应写入"); }, delete: () => { throw new Error("只读冒烟不应删除"); } };
const doc = await loadScript(ro, process.env.SID, { migrate: false });
if (!doc || !doc.paragraphs?.length) { console.error("剧本加载失败"); process.exit(1); }
console.log("剧本", doc.id, "段落", doc.paragraphs.length);
' || fail "打开剧本 $SID"
code=$(curl -s -o /dev/null -w '%{http_code}' --resolve piaxi.fun:443:127.0.0.1 https://piaxi.fun/); [ "$code" = 200 ] || fail "HTTPS 首页 $code"
systemctl is-active --quiet pia || fail "服务未运行"
echo "冒烟通过(剧本 $SID)"
if [[ $timer_active == 1 ]]; then systemctl start pia-tag-backfill.timer; fi
trap - EXIT
rm -rf "$stage"
echo "发布成功，备份目录 $backup"
