#!/bin/bash
set -euo pipefail
umask 077
k=compose-back-up-open-source-circuit-yra2fi-uptime-kuma-1
for field in telegram grupo; do
    col=telegramBotToken
    [[ "$field" == grupo ]] && col=telegramChatID
    dest="/etc/credstore.encrypted/sentrycore-$field.cred"
    docker exec "$k" sqlite3 -readonly /app/data/kuma.db "select json_extract(config,'$.$col') from notification where name='SentryCore · Operaciones' and active=1" |
    python3 -c 'import re,sys
s=sys.stdin.read().strip()
if not re.fullmatch(r"[0-9]+:[a-zA-Z0-9_-]{30,}" if sys.argv[1]=="telegram" else r"-[0-9]+",s):raise SystemExit(1)
sys.stdout.write(s)' "$field" |
    systemd-creds encrypt --name="$field" --with-key=host - - >"$dest.tmp"
    mv "$dest.tmp" "$dest"
done
