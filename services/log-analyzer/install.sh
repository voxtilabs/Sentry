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
install -m 0644 feed.py pressure.py storage.py records.py journal.py ingest.py gemma.py snapshot.sql "$src/"
install -m 0755 gemma-from-dokploy.sh "$src/"
install -m 0644 sentrycore-log-analyzer.socket sentrycore-{log-feed,log-analyzer,gemma}.service /etc/systemd/system/
install -m 0755 report.py "$src/"
ln -sfn "$src/report.py" /usr/local/sbin/sentrycore-logs
systemctl daemon-reload
units=(sentrycore-log-analyzer.socket sentrycore-log-analyzer.service sentrycore-log-feed.service sentrycore-gemma.service)
systemd-analyze verify "${units[@]}"
systemctl enable "${units[@]}"
systemctl start sentrycore-log-analyzer.socket
start=$(date +%s%3N)
systemctl restart sentrycore-log-analyzer.service sentrycore-log-feed.service sentrycore-gemma.service
# systemd puede mostrar active antes de abrir la bitácora y aplicar su esquema.
python3 -I -B - "$src" "$start" <<'PY'
import sqlite3, sys, time
sys.path.insert(0, sys.argv[1])
import journal, report
end = time.monotonic() + 60
while time.monotonic() < end:
    try:
        db = journal.connect(journal.DB, readonly=True)
        try:
            if report.has_samples(db) and journal.state(db, "ingest")[0] >= int(sys.argv[2]):
                break
        finally:
            db.close()
    except sqlite3.OperationalError:
        pass
    time.sleep(0.5)
else:
    sys.exit("El receptor no confirmó la apertura de la bitácora. Revisar el servicio.")
PY
systemctl is-active "${units[@]}"
