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
# 仅保留上一版的哈希资源，已打开的页面在本次发布后仍能按需加载阅读器等模块。
if [[ -d apps/server/dist/web/assets ]]; then
  cp -a --reflink=auto apps/server/dist/web/assets "$stage/apps/server/dist/web/previous"
fi
chown -R ubuntu:ubuntu "$stage"
(cd "$stage" && sudo -u ubuntu env PATH="$(dirname "$node"):$PATH" npx --yes "$manager" install --prod --frozen-lockfile --ignore-scripts)
[[ -d $stage/node_modules && -f $stage/apps/server/dist/index.mjs ]]
# 在临时数据目录验证实际构建和目标机原生依赖。
(cd "$stage" && sudo -u ubuntu env PIA_NODE="$node" bash -euo pipefail <<'CHECK'
temp=$(mktemp -d)
DATA_DIR=$temp PORT=18479 LISTEN_HOST=127.0.0.1 "$PIA_NODE" apps/server/dist/index.mjs >"$temp/server.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; rm -rf "$temp"' EXIT
healthy=0
for i in {1..50}; do
  kill -0 "$pid"
  if curl --connect-timeout 2 --max-time 5 -fsS http://127.0.0.1:18479/api/health 2>/dev/null |
    grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
    healthy=1
    break
  fi
  sleep 0.2
done
((healthy)) || { echo "暂存服务健康检查未通过，中止发布" >&2; exit 1; }
kill -0 "$pid"
# 用真实构建验证首屏脚本与预压缩，缺少资源时在切换前中止。
curl --connect-timeout 2 --max-time 5 -fsS http://127.0.0.1:18479/ > "$temp/index.html"
for entry in login main reader-controller; do
  asset=$(grep -oE "/assets/${entry}-[a-zA-Z0-9_-]+\.js" "$temp/index.html" | head -1)
  [[ -n "$asset" ]]
  curl --connect-timeout 2 --max-time 5 -fsS -H 'Accept-Encoding: br' -D "$temp/headers" -o "$temp/body" "http://127.0.0.1:18479$asset"
  grep -qi '^content-encoding: br' "$temp/headers"
  cmp "$temp/body" "apps/server/dist/web$asset.br"
done
CHECK
)
files=(apps packages public scripts test node_modules package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json vite.config.ts playwright.config.ts README.md .gitignore .env.example RELEASE)
# 不 source 生产环境文件。用目标 Node 的解析器，只输出三个非敏感运行参数。
runtime=$("$node" --input-type=module -e '
import { parseEnv } from "node:util";
import { readFileSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
const { DATA_DIR, PORT, LISTEN_HOST } = parseEnv(readFileSync(".env", "utf8"));
const dir = realpathSync(DATA_DIR || ".data");
const port = PORT?.trim() || "4173";
const host = LISTEN_HOST?.trim() || "127.0.0.1";
if (/[\r\n]/.test(dir) || !/^\d+$/.test(port) || +port < 1 || +port > 65535 ||
    (!isIP(host) && !/^[a-z0-9][a-z0-9.-]*$/i.test(host))) {
  console.error("DATA_DIR、PORT 或 LISTEN_HOST 无效，中止发布");
  process.exit(1);
}
const target = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : isIP(host) === 6 ? `[${host}]` : host;
console.log([dir, Number(port), target].join("\n"));
')
mapfile -t params <<< "$runtime"
[[ ${#params[@]} == 3 ]]
data_dir=${params[0]}
base="http://${params[2]}:${params[1]}"
[[ -d $data_dir && $data_dir != / && $PWD != "$data_dir" && $backup != "$data_dir"/* ]]
sudo -u ubuntu test -r "$data_dir"
sudo -u ubuntu test -w "$data_dir"
sudo -u ubuntu test -x "$data_dir"
for path in "${files[@]}" src "$stage"; do
  if [[ $data_dir == "$PWD/$path" || $data_dir == "$PWD/$path/"* ]]; then
    echo "数据目录在待替换路径内，中止发布" >&2; exit 1
  fi
done
printf '%s\n' "$data_dir" > "$backup/data-path"
timer_active=0
systemctl is-active --quiet pia-tag-backfill.timer && timer_active=1
installed=()
saved=()
switched=0
restore_ok=1
restore_step() {
  local label=$1
  shift
  if "$@"; then
    echo "[回滚] 成功 $label" >&2
  else
    echo "[回滚] 失败 $label (退出码 $?)" >&2
    restore_ok=0
  fi
}
check_restored_program() {
  [[ -f package.json && -d node_modules && -f public/index.html ]] || return 1
  if grep -Fq ' --env-file=.env src/server-node.ts' "$backup/units/pia.service"; then
    [[ -s src/server-node.ts ]]
  else
    [[ -s apps/server/dist/index.mjs && -s apps/server/package.json ]]
  fi
}
rollback() {
  local status=$?
  trap - EXIT
  set +e
  if ((status != 0)); then
    echo "[回滚] 发布失败，原始退出码 $status" >&2
    if ((switched)); then
      restore_step "停止服务" systemctl stop pia
      # -T 防止目标目录仍存在时把旧目录嵌套移动进去。
      for path in "${installed[@]}"; do restore_step "撤回 $path" mv -T -- "$path" "$stage/$path"; done
      for path in "${saved[@]}"; do restore_step "恢复 $path" mv -T -- "$backup/program/$path" "$path"; done
      for unit in "${units[@]}"; do restore_step "恢复 $unit" cp -a "$backup/units/$unit" /etc/systemd/system/; done
      restore_step "重载 systemd" systemctl daemon-reload
      restore_step "检查原程序核心文件" check_restored_program
      if ((restore_ok)); then
        restore_step "启动原服务" systemctl start pia
      else
        echo "[回滚] 恢复不完整，禁止重启，请人工核对 $backup" >&2
      fi
    fi
    if ((timer_active && restore_ok)); then restore_step "恢复回填定时器" systemctl start pia-tag-backfill.timer; fi
    echo "发布中止，备份位于 $backup" >&2
  fi
  exit "$status"
}
trap rollback EXIT
if ((timer_active)); then systemctl stop pia-tag-backfill.timer; fi
if systemctl is-active --quiet pia-tag-backfill.service; then echo "回填任务执行中" >&2; exit 1; fi
switched=1
systemctl stop pia
cp -a --reflink=auto .env "$backup/"
cp -a --reflink=auto -- "$data_dir" "$backup/.data"
for path in "${files[@]}" src package-lock.json vibestart.jsonc AGENTS.md; do
  if [[ -e $path || -L $path ]]; then mv "$path" "$backup/program/"; saved+=("$path"); fi
done
for path in "${files[@]}"; do mv "$stage/$path" .; installed+=("$path"); done
for unit in "${units[@]}"; do install -m 644 "$backup/units/$unit.new" "/etc/systemd/system/$unit"; done
systemctl daemon-reload
systemctl start pia
fail() { echo "冒烟失败:$1"; exit 1; }
healthy=0
for i in {1..30}; do
  if curl --connect-timeout 2 --max-time 5 -fsS "$base/api/health" 2>/dev/null |
    grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
    healthy=1
    break
  fi
  sleep 1
done
((healthy)) || fail health
curl --connect-timeout 2 --max-time 5 -sfI "$base/" | grep -qi '^content-security-policy:' || fail "首页/CSP"
curl --connect-timeout 2 --max-time 5 -sfI "$base/admin.html" | grep -qi '^content-security-policy:' || fail "admin CSP"
# 未登录访问 /api/me 应返回 401 JSON(路由与鉴权中间件正常)
curl --connect-timeout 2 --max-time 5 -s "$base/api/me" | grep -q '"error"' || fail "/api/me 未返回 JSON"
code=$(curl --connect-timeout 2 --max-time 5 -s -o /dev/null -w '%{http_code}' "$base/api/me"); [ "$code" = 401 ] || fail "/api/me 未登录应 401,实际 $code"
code=$(curl --connect-timeout 2 --max-time 5 -s -o /dev/null -w '%{http_code}' "$base/js/main.js"); [ "$code" = 200 ] || fail "main.js $code"
# 打开剧本：服务器上没有可用于冒烟的登录令牌，用新代码以只读存储加载一部剧本(写入即报错)
if [[ -z "$SID" ]]; then
  for candidate in "$data_dir"/script/*.json; do
    [[ -f $candidate ]] || continue
    SID=$(basename "$candidate" .json)
    break
  done
fi
[[ -n $SID ]] || fail "未找到用于只读冒烟的剧本"

sudo -u ubuntu SID="$SID" DATA_DIR="$data_dir" "$node" --input-type=module -e '
const { FsStore } = await import("./apps/server/src/storage/fs-store.ts");
const { loadScript } = await import("./apps/server/src/core/script-loader.ts");
const fs = new FsStore(process.env.DATA_DIR);
const ro = { get: (k) => fs.get(k), list: (p) => fs.list(p), put: () => { throw new Error("只读冒烟不应写入"); }, delete: () => { throw new Error("只读冒烟不应删除"); } };
const doc = await loadScript(ro, process.env.SID, { migrate: false });
if (!doc || !doc.paragraphs?.length) { console.error("剧本加载失败"); process.exit(1); }
console.log("剧本", doc.id, "段落", doc.paragraphs.length);
' || fail "打开剧本 $SID"
code=$(curl --connect-timeout 2 --max-time 5 -s -o /dev/null -w '%{http_code}' --resolve piaxi.fun:443:127.0.0.1 https://piaxi.fun/); [ "$code" = 200 ] || fail "HTTPS 首页 $code"
systemctl is-active --quiet pia || fail "服务未运行"
echo "冒烟通过(剧本 $SID)"
if [[ $timer_active == 1 ]]; then systemctl start pia-tag-backfill.timer; fi
trap - EXIT
rm -rf "$stage"
echo "发布成功，备份目录 $backup"
