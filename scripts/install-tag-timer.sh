#!/usr/bin/env bash
# 在服务器上安装/更新每日标签回填定时器(以 root 运行)。幂等。
# 用法:scripts/install-tag-timer.sh        # 本机就是服务器
#      或由 deploy 机器: ssh root@server 'bash -s' < scripts/install-tag-timer.sh(需先把 unit 文件放到 /opt/pia/scripts/systemd)
set -euo pipefail
SRC_DIR="${SRC_DIR:-/opt/pia/scripts/systemd}"
install -m 0644 "$SRC_DIR/pia-tag-backfill.service" /etc/systemd/system/pia-tag-backfill.service
install -m 0644 "$SRC_DIR/pia-tag-backfill.timer" /etc/systemd/system/pia-tag-backfill.timer
systemd-analyze verify /etc/systemd/system/pia-tag-backfill.service /etc/systemd/system/pia-tag-backfill.timer
systemctl daemon-reload
systemctl enable --now pia-tag-backfill.timer
systemctl list-timers pia-tag-backfill.timer --no-pager
