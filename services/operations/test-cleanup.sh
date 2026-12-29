#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
sandbox=$(mktemp -d)
trap 'find "$sandbox" -depth -delete' EXIT
# Exercise the same EXIT hook on a disposable filesystem.
sed -n '/^src=\/dev\/shm\/sc-snapshot$/,/^export TMPDIR=/p' drive.sh |sed "s|/dev/shm/|$sandbox/|g" >"$sandbox/case.sh"
cat >>"$sandbox/case.sh" <<'CASE'
touch "$scratch/file"
rmdir "$root"
exit 3
CASE
rc=0
bash -eu "$sandbox/case.sh" || rc=$?
test "$rc" = 3
test "$(find "$sandbox" -mindepth 1 |wc -l)" = 1
