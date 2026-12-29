#!/bin/bash
# Transfer only the explicitly inventoried old VM 200 images, one per run.
# Keep originals until a newer verified local image and verified remote copy exist.
set -euo pipefail
umask 077
cd /var/lib/sc-vm-drive
exec 8>migration.lock
flock -n 8 || exit 0
exec 9>vm.lock
flock -n 9 || exit 0
work=/mnt/sc-vm200
origin=/mnt/backups-wdgreen/dump
new_ready(){
    test -s VM200.ok || return 1
    mountpoint -q "$work" || return 1
    [[ "$(findmnt -no UUID "$work")" == "$(cat volume.uuid)" ]] || return 1
    local copies=("$work"/vzdump-qemu-200-*.vma.zst)
    [[ ${#copies[@]} == 1 && -s "${copies[0]}" && ! -L "${copies[0]}" ]] || return 1
    cmp -s VM200.ok "${copies[0]}.sha256"
}
new_ready || exit 0
test -s archive-list
test "$(df -Pm . |awk 'NR==2{print $4}')" -gt 4096
cli=$PWD/dup/usr/lib/duplicati/duplicati-cli
export DUPLICATI_HOME=$PWD/home DUPLICATI_CLI_TELEMETRY_OPTOUT=1 DUPLICATI_DISABLE_AUTOUPDATE=true DOTNET_PROCESSOR_COUNT=2 TMPDIR=$PWD/tmp
while read -r base bytes stamp;do
    [[ "$base" =~ ^vzdump-qemu-200-[0-9]{4}_[0-9]{2}_[0-9]{2}-[0-9]{2}_[0-9]{2}_[0-9]{2}\.vma\.zst$ ]] || exit 1
    file="$origin/$base"
    if ! test -e "$file" && test -s "$base.retired";then continue;fi
    [[ -f "$file" && ! -L "$file" && "$bytes" -gt 0 && "$stamp" -lt "$(stat -c %Y VM200.ok)" ]]
    test "$(stat -c '%s %Y' "$file")" = "$bytes $stamp"
    grep -q 'Finished Backup of VM 200' "${file%.vma.zst}.log"
    channel="Historico-${base%.vma.zst}"
    target="googledrive://SentryCore/$channel"
    args=(--parameters-file="$PWD/drive.params" --dbpath="$PWD/$channel.sqlite" --number-of-retries=7 --retry-delay=30s --retry-with-exponential-backoff=true)
    # The nightly job has priority. Never hold its lock during transfer.
    flock -u 9
    if ! stat -c '%n %s %Y' "$file" |cmp -s - archive-check.ok;then
        zstd -qdc "$file" |vma verify -
    fi
    sha256sum "$file" >"$base.sha256"
    "$cli" backup "$target" "$file" "$PWD/$base.sha256" "${args[@]}" --dblock-size=192MB --blocksize=1MB \
        --zip-compression-level=0 --throttle-upload=8MB --asynchronous-upload-limit=1 >"$channel.upload.log" 2>&1
    "$cli" test "$target" all --full-remote-verification=true "${args[@]}" --throttle-download=14MB >"$channel.verify.log" 2>&1
    # Read the remote file list without using the local backup database.
    "$cli" find "$target" '*' --parameters-file="$PWD/drive.params" --no-local-db=true --version=0 >"$channel.files" 2>&1
    grep -Fq "$file " "$channel.files"
    sha256sum --quiet -c "$base.sha256"
    flock -w 30 9 || exit 0
    new_ready || exit 0
    [[ -f "$file" && ! -L "$file" && "$(stat -c '%s %Y' "$file")" = "$bytes $stamp" ]]
    cp "$base.sha256" "$base.retired"
    unlink "$file"
    if [[ -f "$file.notes" && ! -L "$file.notes" ]];then mv "$file.notes" "$PWD/$base.notes";fi
    echo "Migración de respaldo antiguo verificada $base"
    exit 0
done <archive-list
echo "Todos los archivos del inventario se verificaron"
