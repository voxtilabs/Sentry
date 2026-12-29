#!/bin/bash
# Kept outside the application. Requires the encrypted restic repository and Docker.
set -euo pipefail
umask 077
export PATH=/opt/sentrycore-ops:/usr/sbin:/usr/bin:/sbin:/bin
app=compose-bypass-virtual-monitor-vg5ssj
state=/var/lib/sentrycore-ops
conf=/etc/sentrycore-ops
export RESTIC_PASSWORD_FILE=$conf/restic.key
export RESTIC_CACHE_DIR=$state/cache
export GOMAXPROCS=2
export RESTIC_REPOSITORY=$state/local
exec 9>"$state/snapshot.lock"
flock -n 9 || exit 75
base=/var/lib/docker/volumes/${app}
evidence=${base}_evidence_data/_data
redis=${base}_redis_data/_data/dump.rdb
stage=$state/stage
dok=/etc/dokploy/compose/$app/code
test -s "$RESTIC_PASSWORD_FILE"
mkdir -p "$stage"
test -d "$evidence" && test -s "$redis" || exit 1
if [ ! -f "$state/local/config" ]; then restic init; fi
[ "$(df -Pm "$state"|awk 'NR==2{print $4}')" -gt 12288 ] || exit 1
docker exec "$app-postgres-1" pg_dump -U voxia -Fc voxia >"$stage/voxia.tmp"
docker exec -i "$app-postgres-1" pg_restore --list <"$stage/voxia.tmp" >/dev/null
mv "$stage/voxia.tmp" "$stage/voxia.dump"
(cd "$stage";sha256sum voxia.dump >voxia.sha256)
# Capture a closed set of files before doing a slower offsite transfer.
restic backup --quiet --host sentrycore --tag sc-v1 "$stage" "$evidence" "$redis" "$dok/.env" "$dok/docker-compose.dokploy.yml"
id=$(restic snapshots --latest 1 --tag sc-v1 --json | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
restic check --quiet
restic dump "$id" "$stage/voxia.dump"|sha256sum |cut -d' ' -f1|cmp - <(cut -d' ' -f1 "$stage/voxia.sha256")
echo "$id" >"$state/local.ok"
if [ "${1:-}" = --test-local ];then
   /opt/sentrycore-ops/restore-test.sh "$id"
   exit 0
fi
restic forget --tag sc-v1 --keep-daily 3 --prune --quiet
/opt/sentrycore-ops/drive.sh
