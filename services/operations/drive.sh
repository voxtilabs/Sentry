#!/bin/bash
# Stage the verified local snapshot in memory, upload it, then read the remote version back.
set -euo pipefail
umask 077
d=/opt/sentrycore-ops
s=/var/lib/sentrycore-ops
e=/etc/sentrycore-ops
export PATH=$d:/usr/sbin:/usr/bin:/sbin:/bin
export RESTIC_PASSWORD_FILE=$e/restic.key RESTIC_REPOSITORY=$s/local RESTIC_CACHE_DIR=$s/cache
export DUPLICATI_HOME=$s/duplicati DUPLICATI_CLI_TELEMETRY_OPTOUT=1 DUPLICATI_DISABLE_AUTOUPDATE=true DOTNET_PROCESSOR_COUNT=2
export GOMAXPROCS=2
id=$(cat "$s/local.ok")
test -s "$e/dup.params"
test "$(findmnt -no FSTYPE /dev/shm)" = tmpfs
size=$(restic stats --mode restore-size --json "$id" | python3 -c 'import sys,json;print(json.load(sys.stdin)["total_size"])')
free=$(df -B1 --output=avail /dev/shm | tail -1)
mem=$(awk '/MemAvailable:/ {print $2}' /proc/meminfo)
if (( size<1 || free<2*size+1610612736 || mem*1024<2*size+4294967296 ));then
    echo "Sin memoria disponible para el ensayo aislado" >&2
    exit 1
fi
if [[ "${1:-}" == --verify-only ]];then
    exec 9>"$s/snapshot.lock"
    flock -n 9 || exit 75
    test -s "$s/manifest.tmp"
    cmp "$s/local.ok" "$s/transport.ok"
fi
src=/dev/shm/sc-snapshot
mkdir -m700 "$src"
root=
scratch=
cleanup(){
    local path
    for path in "$root" "$scratch" "$src";do
        [[ "$path" == /dev/shm/sc-restore.?????? || "$path" == /dev/shm/sc-tmp.?????? || "$path" == /dev/shm/sc-snapshot ]] || continue
        if [[ -d "$path" && ! -L "$path" ]];then find "$path" -depth -delete || echo "Revisar temporal" >&2;fi
    done
}
trap cleanup EXIT
root=$(mktemp -d /dev/shm/sc-restore.XXXXXX)
scratch=$(mktemp -d /dev/shm/sc-tmp.XXXXXX)
export TMPDIR=$scratch
cli=$d/duplicati/duplicati-cli
target=googledrive://SentryCore/Operaciones-v1
args=(--parameters-file="$e/dup.params" --dbpath="$s/operaciones.sqlite")
if [[ "${1:-}" != --verify-only ]];then
    restic restore "$id" --verify --quiet --target "$src"
    printf '%s\n' "$id" >"$src/snapshot.id"
    (cd "$src"; find . -type f -print0 |LC_ALL=C sort -z |xargs -0 sha256sum) >"$s/manifest.tmp"
    "$cli" backup "$target" "$src/" "${args[@]}" --keep-time=30D --dblock-size=64MB --blocksize=256KB --throttle-upload=6MB --asynchronous-upload-limit=1 --number-of-retries=7 --retry-delay=30s --retry-with-exponential-backoff=true >"$s/dup.log" 2>&1
fi
find "$src" -depth -delete
"$cli" restore "$target" "${args[@]}" --restore-path="$root" --version=0 --throttle-download=10MB --number-of-retries=7 --retry-delay=30s --retry-with-exponential-backoff=true >"$s/restore-drive.log" 2>&1
(cd "$root";sha256sum --check --quiet "$s/manifest.tmp")
cmp "$s/local.ok" "$root/snapshot.id"
printf '%s\n' "$id" >"$s/transport.tmp"
mv "$s/transport.tmp" "$s/transport.ok"
echo "Copia de Drive recuperada y cotejada con el origen"
"$d/restore-test.sh" "$id" "$root"
printf '%s\n' "$id" >"$s/drive.tmp"
mv "$s/drive.tmp" "$s/drive.ok"
