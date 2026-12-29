#!/bin/bash
# On the Proxmox node. Never write an image into root or format a device.
set -euo pipefail
umask 077
cd /var/lib/sc-vm-drive
exec 9>vm.lock
flock -n 9 || exit 0
work=/mnt/sc-vm200
export DUPLICATI_HOME=$PWD/home DUPLICATI_CLI_TELEMETRY_OPTOUT=1 DUPLICATI_DISABLE_AUTOUPDATE=true DOTNET_PROCESSOR_COUNT=2
export TMPDIR=$PWD/tmp
mkdir -m700 -p "$DUPLICATI_HOME" "$TMPDIR"
cli=$PWD/dup/usr/lib/duplicati/duplicati-cli
params=(--parameters-file="$PWD/drive.params")
test -s drive.params
test "$(df -Pm . |awk 'NR==2{print $4}')" -gt 4096
verify_vma(){
    zstd -qdc "$1" | vma verify -
}
upload(){
    local image=$1 channel=$2
    local target="googledrive://SentryCore/$channel"
    local db="--dbpath=$PWD/$channel.sqlite"
    local manifest="$image.sha256"
    if [[ "$channel" == VM200-Historico ]];then manifest="$PWD/$(basename "$image").sha256";fi
    sha256sum "$image" >"$manifest"
    "$cli" backup "$target" "$image" "$manifest" "${params[@]}" "$db" --dblock-size=192MB --blocksize=1MB \
       --zip-compression-level=0 --keep-time=30D --throttle-upload=12MB --asynchronous-upload-limit=1 --number-of-retries=7 --retry-delay=30s --retry-with-exponential-backoff=true >"$channel.upload.log" 2>&1
    "$cli" test "$target" all --version=0 --full-remote-verification=true "${params[@]}" "$db" \
       --throttle-download=16MB >"$channel.verify.log" 2>&1
    "$cli" find "$target" '*' "${params[@]}" --no-local-db=true --version=0 >"$channel.files" 2>&1
    grep -Fq "$image " "$channel.files"
    sha256sum --quiet -c "$manifest"
    cp "$manifest" "$channel.ok.tmp"
    mv "$channel.ok.tmp" "$channel.ok"
}
if [[ "${1:-}" == --historical ]];then
    old=$(find /mnt/backups-wdgreen/dump -maxdepth 1 -type f -name 'vzdump-qemu-200-*.vma.zst' |sort|tail -1)
    test -s "$old"
    log=${old%.vma.zst}.log
    test -s "$log" && grep -q 'Finished Backup of VM 200' "$log" || exit 1
    if test -s VM200-Historico.ok && cmp -s "$PWD/$(basename "$old").sha256" VM200-Historico.ok;then
        if (( $(date +%s) - $(stat -c %Y "$old") > 129600 )); then
            echo "El último VMA disponible tiene más de 36 horas. Revisar el trabajo de Proxmox." >&2
            exit 2
        fi
        exit 0
    fi
    if ! stat -c '%n %s %Y' "$old" | cmp -s - archive-check.ok;then verify_vma "$old";fi
    upload "$old" VM200-Historico
    exit 0
fi
mountpoint -q "$work"
test -s volume.uuid
test "$(findmnt -no UUID "$work")" = "$(cat volume.uuid)"
test "$(qm config 200 |grep -c '^scsi[01]:')" = 2
if qm config 200 | grep -qE '^lock:|^scsi[01]:.*backup=0';then exit 1;fi
pool_ok(){
  lvs --noheadings -o data_percent vg-ssd500/vmdata |LC_ALL=C awk -v limit="$1" 'NF==1 && $1 ~ /^[0-9.]+$/ && $1+0<limit { ok=1 } END{exit !ok}'
}
# Do not remove the only local copy of an unverified upload.
shopt -s nullglob
existing=("$work"/vzdump-qemu-200-*.vma.zst)
if (( ${#existing[@]} > 1 ));then exit 1;fi
if (( ${#existing[@]} == 1 ));then
    img=${existing[0]}
    if ! test -f VM200.ok || ! cmp -s "$img.sha256" VM200.ok;then
        verify_vma "$img"
        upload "$img" VM200
        exit 0
    fi
    # Refuse rotation if even reclaiming the old image would leave too little space.
    mib=$(du -m "$img" | cut -f1)
    (( mib + $(df -Pm "$work"|awk 'NR==2{print $4}') >= 90000 ))
    lvs --noheadings --units m --nosuffix -o lv_size,data_percent,metadata_percent vg-ssd500/vmdata |
        LC_ALL=C awk -v reclaim="$mib" 'NF==3 && $1>0 && $2>0 && $3>0 && $3<80 && $2-100*reclaim/$1<70 {ok=1} END{exit !ok}'
    # Only rotate our own previously verified copy on this dedicated volume.
    "$cli" find googledrive://SentryCore/VM200 '*' "${params[@]}" --no-local-db=true --version=0 >VM200.files.tmp 2>&1
    grep -Fq "$img " VM200.files.tmp
    grep -Fq "$img.sha256 " VM200.files.tmp
    mv VM200.files.tmp VM200.files
    sha256sum --quiet --check VM200.ok
    unlink "$img"
    unlink "$img.sha256"
    fstrim "$work"
fi
pool_ok 70
test "$(df -Pm "$work"|awk 'NR==2{print $4}')" -ge 90000
vzdump 200 --mode snapshot --compress zstd --zstd 2 --bwlimit 51200 --ionice 7 --dumpdir "$work" >capture.log 2>&1
images=("$work"/vzdump-qemu-200-*.vma.zst)
test "${#images[@]}" -eq 1
img=${images[0]}
for disk in scsi0 scsi1;do grep -q "include disk '$disk'" capture.log;done
grep -q 'Finished Backup of VM 200' capture.log
verify_vma "$img"
upload "$img" VM200
