#!/usr/bin/env bash
# Instalación operativa en el host, separada del checkout y del ciclo del compose.
set -euo pipefail
cd -- "$(dirname -- "$0")"
test "$(id -u)" -eq 0
project=${1:?Indique el nombre del compose de SentryCore}
[[ $project =~ ^[a-z0-9-]{4,100}$ ]]
for svc in api web postgres redis; do
  [[ $(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$project-$svc-1") == "$project" ]]
done
test -s /etc/credstore.encrypted/sentrycore-log-gemma.cred
if ! id sentrycore-logs >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin sentrycore-logs
fi
test "$(id -Gn sentrycore-logs)" = sentrycore-logs
test "$(id -u sentrycore-logs)" != 0
src=/opt/sentrycore-log-analyzer
cfg=/etc/sentrycore-log-analyzer
install -d -m 0755 "$src"
install -d -m 0700 "$cfg"
printf 'SC_PROJECT=%s\n' "$project" > "$cfg/source.env"
chmod 0600 "$cfg/source.env"
install -m 0644 feed.py records.py journal.py ingest.py gemma.py snapshot.sql "$src/"
install -m 0755 gemma-from-dokploy.sh "$src/"
install -m 0644 sentrycore-log-analyzer.socket sentrycore-{log-feed,log-analyzer,gemma}.service /etc/systemd/system/
install -m 0755 report.py "$src/"
ln -sfn "$src/report.py" /usr/local/sbin/sentrycore-logs
systemctl daemon-reload
units=(sentrycore-log-analyzer.socket sentrycore-log-analyzer.service sentrycore-log-feed.service sentrycore-gemma.service)
systemd-analyze verify "${units[@]}"
systemctl enable "${units[@]}"
systemctl start sentrycore-log-analyzer.socket
systemctl restart sentrycore-log-analyzer.service sentrycore-log-feed.service sentrycore-gemma.service
systemctl is-active "${units[@]}"
