#!/bin/bash
set -euo pipefail
umask 077
state=/var/lib/sentrycore-ops
# Never write a second complete copy into the production filesystem.
test "$(findmnt -no FSTYPE /dev/shm)" = tmpfs
size=$(restic stats --mode restore-size --json "$1" | python3 -c 'import sys,json;print(json.load(sys.stdin)["total_size"])')
free=$(df -B1 --output=avail /dev/shm | tail -1)
mem=$(awk '/MemAvailable:/ {print $2}' /proc/meminfo)
if [[ -n "${2:-}" ]];then size=1;fi
if (( size<1 || free<size+1073741824 || mem*1024<size+3221225472 ));then
  echo "Capacidad insuficiente para verificar el snapshot en memoria" >&2
  exit 1
fi
if [[ -n "${2:-}" ]];then
    root=$2
    [[ "$root" == /dev/shm/sc-restore.?????? && ! -L "$root" && -d "$root" ]]
else
    root=$(mktemp -d /dev/shm/sc-restore.XXXXXX)
fi
name=sc-verificar-${root##*.}
cleanup(){
    docker stop -t 5 "$name" >/dev/null 2>&1 || true
    if [[ "$root" == /dev/shm/sc-restore.?????? ]]; then find "$root" -depth -delete; fi
}
trap cleanup EXIT
if [[ -z "${2:-}" ]];then
    restic restore "$1" --verify --quiet --target "$root"
else
    if [[ "${SC_VERIFIED_SOURCE:-}" == duplicati-drive ]];then
        cmp "$state/transport.ok" "$root/snapshot.id"
    else
        cmp "$state/local.ok" "$root/snapshot.id"
    fi
fi
dump=$root$state/stage
(cd "$dump" && sha256sum --check voxia.sha256)
docker run -d --rm --network none --tmpfs /var/lib/postgresql/data:rw,size=768m --memory=1g --cpus=1 --name "$name" -e POSTGRES_USER=voxia -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine >/dev/null
for i in {1..50}; do
    docker exec "$name" pg_isready -U voxia -h 127.0.0.1 >/dev/null 2>&1 && break
    sleep 1
done
docker exec "$name" psql -U voxia -X -v ON_ERROR_STOP=1 -c "CREATE ROLE voxia_app; CREATE ROLE sentrycore_app;"
docker exec -i "$name" pg_restore -U voxia -d voxia --exit-on-error --no-owner <"$dump/voxia.dump"
docker exec "$name" psql -U voxia -XAtc 'SELECT count(*) FROM patrols'
docker exec "$name" psql -U voxia -v ON_ERROR_STOP=1 -XAtc 'SELECT storage_path,size_bytes,sha256 FROM scan_photos UNION ALL SELECT storage_path,size_bytes,sha256 FROM event_photos' > "$root/photos"
python3 -c '
import sys,pathlib,hashlib
root=pathlib.Path(sys.argv[1])
invalid=0
for line in sys.stdin:
    path,size,digest=line.strip().split("|")
    f=(root/path).resolve()
    if not f.is_relative_to(root) or not f.is_file() or f.stat().st_size!=int(size) or hashlib.file_digest(f.open("rb"),"sha256").hexdigest()!=digest:
        print("Foto no recuperable",digest[:10],flush=True)
        invalid+=1
print("Fotos con diferencias",invalid)
pathlib.Path(sys.argv[2]).write_text(str(invalid))' "$root/var/lib/docker/volumes/compose-bypass-virtual-monitor-vg5ssj_evidence_data/_data" "$root/invalid" <"$root/photos"
if test -f /opt/sentrycore-ops/retention.py; then
    python3 -B /opt/sentrycore-ops/retention.py --test "$name" "$root" "$1"
fi
if [ "$(cat "$root/invalid")" != 0 ]; then
    echo "Prueba de restauración con diferencias. Sin autorización para depurar producción." >&2
    exit 3
fi
echo "Restauración íntegra"
