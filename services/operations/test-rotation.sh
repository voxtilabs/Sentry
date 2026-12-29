#!/bin/bash
# Never trust yesterday's cached listing when rotating the only local backup.
set -euo pipefail
cd "$(dirname "$0")"
box=$(mktemp -d)
trap 'find "$box" -depth -delete' EXIT
sed -n '/^    # Only rotate/,/^    unlink "\$img"$/p' vm-drive.sh >"$box/rotate.sh"
grep -q 'unlink "\$img"' "$box/rotate.sh"
(
    cd "$box"
    img=$box/archive.vma.zst
    printf 'local data' >"$img"
    sha256sum "$img" >VM200.ok
    cp VM200.ok "$img.sha256"
    printf '%s (10 bytes)\n' "$img" "$img.sha256" >VM200.files
    cli="$box/list"
    params=()
    printf '#!/bin/bash\ncat remote\n' >list
    chmod +x list
    export img cli
    run_rotation(){ bash -eu -c 'params=(); source ./rotate.sh'; }
    # A live listing omitting the image must prevent rotation.
    printf '%s (83 bytes)\n' "$img.sha256" >remote
    if run_rotation; then exit 1; fi
    test -s "$img"
    printf '%s (10 bytes)\n' "$img" >>remote
    run_rotation
    test ! -e "$img"
)
