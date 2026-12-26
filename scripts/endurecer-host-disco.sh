#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Endurecimiento anti-disco-lleno para el host Dokploy (VM 200 / 10.10.20.11).
# Idempotente. Ejecutar como root en el servidor:
#   sudo bash scripts/endurecer-host-disco.sh [--dry-run]
#
# Que hace:
#   1. Topa systemd-journald a 300 MiB (SystemKeepFree=2G, MaxRetentionSec=14day)
#      y ejecuta vacuum inmediato a 200 MiB (libera ~3.2 GiB hoy).
#   2. Configura rotacion de logs por defecto en /etc/docker/daemon.json de forma
#      atomica (respaldo + archivo temporal + fsync + replace) con json-file
#      10m x 3 comprimido, sin arrastrar log-opts incompatibles de otro driver.
#   3. Instala timer semanal systemd (sentrycore-docker-prune.timer, domingos
#      03:30 America/Santiago, Nice=19 / IOSchedulingClass=idle, sin Persistent)
#      que limpia imagenes huerfanas (sin -a) y cache BuildKit > 7 dias SIN
#      tocar imagenes etiquetadas ni volumenes.
#   4. Muestra uso actual de disco y Docker (df -h / y docker system df).
# ---------------------------------------------------------------------------
set -euo pipefail

DRY_RUN=0
if [ "$#" -gt 1 ]; then
  echo "Uso: sudo bash $0 [--dry-run]" >&2
  exit 2
elif [ "$#" -eq 1 ]; then
  case "$1" in
    --dry-run)
      DRY_RUN=1
      echo "[dry-run] Modo simulacion: no se modificara el host."
      ;;
    -h|--help)
      echo "Uso: sudo bash $0 [--dry-run]"
      exit 0
      ;;
    *)
      echo "Argumento no reconocido: $1. Uso: sudo bash $0 [--dry-run]" >&2
      exit 2
      ;;
  esac
fi

if [ "$DRY_RUN" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  echo "Ejecuta este script como root (sudo bash $0)." >&2
  exit 1
fi

echo "== 1. Limite de systemd-journald (300M max, 2G reserva, 14d retencion) =="
JOURNAL_CONF="/etc/systemd/journald.conf.d/sentrycore-size.conf"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Escribiria $JOURNAL_CONF y correria journalctl --vacuum-size=200M"
else
  mkdir -p /etc/systemd/journald.conf.d
  cat > "$JOURNAL_CONF" <<'EOF'
[Journal]
SystemMaxUse=300M
SystemKeepFree=2G
MaxRetentionSec=14day
EOF
  systemctl restart systemd-journald
  journalctl --vacuum-size=200M
fi

echo "== 2. Rotacion de logs Docker (/etc/docker/daemon.json) =="
DAEMON_JSON="/etc/docker/daemon.json"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Mezclaria atomicamente log-driver=json-file (10m x 3, compress=true) en $DAEMON_JSON"
else
  mkdir -p /etc/docker
  python3 - "$DAEMON_JSON" <<'PY'
import json, os, pathlib, shutil, sys, tempfile
path = pathlib.Path(sys.argv[1])
data = {}
if path.exists():
    raw = path.read_text(encoding="utf-8").strip()
    if raw:
        data = json.loads(raw)
    if not isinstance(data, dict):
        raise SystemExit("daemon.json no es un objeto JSON")
    backup = path.with_suffix(".json.bak")
    shutil.copy2(path, backup)

prev_driver = data.get("log-driver")
data["log-driver"] = "json-file"
if prev_driver in (None, "", "json-file") and isinstance(data.get("log-opts"), dict):
    opts = dict(data["log-opts"])
else:
    opts = {}
opts.update({"max-size": "10m", "max-file": "3", "compress": "true"})
data["log-opts"] = opts

payload = json.dumps(data, indent=2) + "\n"
fd, tmp_name = tempfile.mkstemp(prefix=".daemon.json.", dir=str(path.parent))
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(payload)
        fh.flush()
        os.fsync(fh.fileno())
    os.chmod(tmp_name, 0o644)
    os.replace(tmp_name, path)
except BaseException:
    if os.path.exists(tmp_name):
        os.unlink(tmp_name)
    raise
PY
  echo "Configuracion guardada atomicamente en $DAEMON_JSON."
  echo "Nota: SIGHUP (reload) no aplica log-driver/log-opts. En una ventana sin rondas activas,"
  echo "ejecuta 'systemctl restart docker' y recrea los contenedores para aplicar la rotacion global."
fi

echo "== 3. Timer semanal de limpieza Docker (solo imagenes huerfanas y cache BuildKit > 7 dias) =="
SERVICE_FILE="/etc/systemd/system/sentrycore-docker-prune.service"
TIMER_FILE="/etc/systemd/system/sentrycore-docker-prune.timer"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Crearia $SERVICE_FILE (sin -a, Nice=19, IOSchedulingClass=idle) y $TIMER_FILE (domingos 03:30 America/Santiago)"
else
  cat > "$SERVICE_FILE" <<'EOF'
[Unit]
Description=Limpieza semanal de imagenes huerfanas y cache BuildKit de Docker (>7 dias, sin volumenes)
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
Nice=19
IOSchedulingClass=idle
ExecStart=/usr/bin/docker image prune -f --filter until=168h
ExecStart=/usr/bin/docker builder prune -af --filter until=168h
EOF
  cat > "$TIMER_FILE" <<'EOF'
[Unit]
Description=Ejecutar limpieza semanal de Docker cada domingo a las 03:30 hora Santiago

[Timer]
OnCalendar=Sun *-*-* 03:30:00 America/Santiago
RandomizedDelaySec=15m
Persistent=false

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now sentrycore-docker-prune.timer
  systemctl list-timers --all sentrycore-docker-prune.timer --no-pager
fi

echo "== 4. Diagnostico actual de espacio =="
df -h / /srv/voxia-ssd 2>/dev/null || df -h /
if command -v docker >/dev/null 2>&1; then
  docker system df 2>/dev/null || true
fi
