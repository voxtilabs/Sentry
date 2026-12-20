#!/usr/bin/env bash
# Solo en el host de Dokploy. El valor nunca viaja como argumento o variable de entorno.
set -euo pipefail
umask 077
test "$(id -u)" -eq 0
project=${1:?Indique el nombre del compose de SentryCore}
[[ $project =~ ^[a-z0-9-]{4,100}$ ]]
dpg=$(docker ps -q --filter "name=^/dokploy-postgres\\.1\\.")
[[ $dpg =~ ^[a-f0-9]+$ ]]
dir=/etc/credstore.encrypted
if [[ ! -d $dir ]]; then install -d -m 0700 "$dir"; fi
temp=$(mktemp "$dir/.sentrycore.XXXXXXXX")
trap 'test ! -f "$temp" || unlink "$temp"' EXIT
docker exec -i "$dpg" sh -c 'exec psql -XqAt -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -v app="$1" -f -' sh "$project" <<'SQL' |
BEGIN READ ONLY;
SET LOCAL statement_timeout='3s';
SELECT a."apiKey" FROM ai a
JOIN project p ON p."organizationId"=a."organizationId"
JOIN environment e ON e."projectId"=p."projectId"
JOIN compose c ON c."environmentId"=e."environmentId"
WHERE c."appName"=:'app' AND a."isEnabled" AND a.model='models/gemma-4-31b-it'
  AND a."apiUrl" LIKE 'https://generativelanguage.googleapis.com%'
ORDER BY a."createdAt" DESC LIMIT 1;
ROLLBACK;
SQL
python3 -I -c 'import re,sys
v=sys.stdin.read().strip()
if not re.fullmatch(r"[A-Za-z0-9._-]{20,160}",v):sys.exit("No hay una clave válida de Gemma en esta organización")
sys.stdout.write(v)' |
systemd-creds encrypt --name=gemma --with-key=host - - >"$temp"
test -s "$temp"
chmod 0600 "$temp"
mv -fT "$temp" "$dir/sentrycore-log-gemma.cred"
echo "Credencial de Gemma provisionada."
