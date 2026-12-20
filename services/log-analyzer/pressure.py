"""Contexto local de demoras. Solo contadores del kernel y del rol de aplicación."""
import os
from pathlib import Path
import re
import select
import subprocess
import time

PERIOD = 5
MAX_SPAN = PERIOD * 4000
GROUPS = ("host", "api", "postgres", "redis")
RESOURCES = {"io": "io", "memory": "memoria", "cpu": "cpu"}
PSI = tuple(f"{k}_{group}_ms" for group in GROUPS for k in RESOURCES.values())
DEVICES = Path("/sys/dev/block")
# Se valida la muestra completa en ambos extremos del socket. Son incrementos
# del contador, no porcentajes ni tamaños totales de archivos.
DISK = {"escritura_disco_bytes": 1 << 50, "escritura_postgres_bytes": 1 << 50,
        "escritura_redis_bytes": 1 << 50, "sincronizaciones": 10**8, "sincronizacion_ms": 10**9}
PG = ("pg_activas", "pg_tx_inactivas", "pg_bloqueos", "pg_lwlock", "pg_io", "pg_tx_2s",
      "pg_io_tx_2s", "pg_wal_sync", "pg_wal_write", "pg_datafile")
# Una sola conexión, sin transacción abierta entre consultas. La hora de la
# sentencia permite excluir una respuesta que llegue fuera del intervalo.
INIT = b"""SET default_transaction_read_only = on;
SET application_name='sentrycore-log-pressure';
SET statement_timeout = '1300ms';
SET idle_session_timeout = '20s';
"""
QUERY = b"""SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint,
 count(*) FILTER (WHERE state='active'),
 count(*) FILTER (WHERE state IN ('idle in transaction','idle in transaction (aborted)')),
 count(*) FILTER (WHERE wait_event_type='Lock'),
 count(*) FILTER (WHERE wait_event_type='LWLock'),
 count(*) FILTER (WHERE wait_event_type='IO'),
 count(*) FILTER (WHERE xact_start < statement_timestamp() - interval '2 seconds'),
 count(*) FILTER (WHERE wait_event_type='IO' AND xact_start < statement_timestamp() - interval '2 seconds'),
 count(*) FILTER (WHERE wait_event_type='IO' AND lower(wait_event)='walsync'),
 count(*) FILTER (WHERE wait_event_type='IO' AND lower(wait_event)='walwrite'),
 count(*) FILTER (WHERE wait_event_type='IO' AND wait_event LIKE 'DataFile%')
 FROM pg_catalog.pg_stat_activity
 WHERE pid<>pg_backend_pid() AND usename=current_user AND datname=current_database()
 AND backend_type='client backend' AND current_setting('transaction_read_only')='on';
"""


def writes(root):
    stats = {}
    for line in (root / "io.stat").read_bytes().splitlines():
        match = re.fullmatch(rb"(\d{1,9}:\d{1,9}) .*?\bwbytes=(\d{1,20})(?: .*|)", line)
        if match:
            stats[match[1].decode("ascii")] = int(match[2])
    return stats


def disk_totals(groups):
    """Un solo dispositivo compartido. LVM y su disco cuentan los mismos bytes."""
    if set(groups) != {"postgres", "redis"}:
        return {}
    try:
        pg = writes(groups["postgres"])
        redis = writes(groups["redis"])
        shared = []
        for device in pg.keys() & redis.keys():
            disk = DEVICES / device
            if not (disk / "partition").is_file() and not any((disk / "slaves").iterdir()):
                shared.append(disk)
        if len(shared) != 1:
            return {}
        disk, = shared
        fields = (disk / "stat").read_bytes().split()
        if len(fields) < 17 or any(not n.isdigit() or len(n) > 20 for n in fields[:17]):
            return {}
        # stat usa sectores de 512 bytes, incluso si el dispositivo usa bloques de 4 KiB.
        return {"escritura_disco_bytes": int(fields[6]) * 512, "escritura_postgres_bytes": pg[disk.name],
                "escritura_redis_bytes": redis[disk.name], "sincronizaciones": int(fields[15]),
                "sincronizacion_ms": int(fields[16]), "dispositivo": disk.name}
    except OSError:
        return {}


def totals(identities):
    result = {}
    groups = {}
    for group in GROUPS:
        identity = identities.get(group, "")
        if group == "host":
            root = Path("/proc/pressure")
        elif re.fullmatch("[a-f0-9]{64}", identity):
            root = Path("/sys/fs/cgroup/system.slice") / f"docker-{identity}.scope"
            if group in ("postgres", "redis"):
                groups[group] = root
        else:
            continue
        for resource, label in RESOURCES.items():
            name = resource if group == "host" else resource + ".pressure"
            try:
                line = (root / name).read_bytes()
            except OSError:
                continue
            m = re.search(rb"^some .* total=(\d{1,20})$", line, re.MULTILINE)
            if m:
                result[f"{label}_{group}_ms"] = (identity, int(m[1]))
    disk = disk_totals(groups)
    if disk:
        # El identificador solo se usa en memoria para validar dos lecturas seguidas.
        key = (disk.pop("dispositivo"), groups["postgres"], groups["redis"])
        result.update({k: (key, v) for k, v in disk.items()})
    return result


def delta(previous, latest, span):
    """PSI some mide tiempo con alguna tarea en espera, no utilización."""
    if not 0 < span <= MAX_SPAN:
        return {}
    result = {}
    for key, (identity, current) in latest.items():
        if key not in PSI:
            continue
        if key in previous and previous[key][0] == identity:
            value = round((current - previous[key][1]) / 1000)
            if current >= previous[key][1] and 0 <= value <= span + 100:
                result[key] = min(span, value)
    disk = {k: latest[k][1] - previous[k][1] for k in DISK
            if k in previous and k in latest and latest[k][0] == previous[k][0]}
    if valid_disk(disk):
        result.update(disk)
    return result


def valid_disk(data):
    # Una sincronización que termina en esta muestra puede haber empezado antes.
    return all(type(data.get(k)) is int and 0 <= data[k] <= limit for k, limit in DISK.items())


def decode(raw):
    if not raw.endswith(b"\n"):
        raise ValueError
    cols = raw[:-1].split(b"|")
    if len(cols) != len(PG) + 1 or any(not c.isdigit() or len(c) > 14 for c in cols):
        raise ValueError
    return dict(zip(("pg_at", *PG), map(int, cols)))


class Postgres:
    def __init__(self, docker, name):
        self.args = [docker, "exec", "-i", "--user", "postgres", name, "psql", "-XqAt", "-w",
                     "-U", "sentrycore_app", "-d", "voxia", "-v", "ON_ERROR_STOP=1", "-f", "-"]
        self.next_try = 0
        self.proc = None

    def read(self):
        if time.monotonic() < self.next_try:
            return {}
        try:
            if self.proc is None:
                self.proc = subprocess.Popen(self.args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                             stderr=subprocess.DEVNULL, bufsize=0)
                self.proc.stdin.write(INIT)
            self.proc.stdin.write(QUERY)
            if not select.select([self.proc.stdout], [], [], 1.8)[0]:
                raise TimeoutError
            return decode(os.read(self.proc.stdout.fileno(), 512))
        except (OSError, subprocess.SubprocessError, ValueError):
            self.next_try = time.monotonic() + 60
            self.close()
            return {}

    def close(self):
        if self.proc is not None:
            proc, self.proc = self.proc, None
            proc.stdin.close()
            proc.stdout.close()
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=1)


def monitor(pg, identities, send):
    previous, start = {}, time.monotonic()
    while True:
        try:
            current = time.monotonic()
            span = round((current - start) * 1000)
            at = int(time.time() * 1000)
            latest = totals(identities())
            metrics = delta(previous, latest, span)
            previous, start = latest, current
            if 0 < span <= MAX_SPAN:
                metrics.update(pg.read())
                if metrics:
                    send(at, span, metrics)
        except (OSError, ValueError, subprocess.SubprocessError):
            # Sin bucle de reintentos ni bloqueo de las otras fuentes.
            pass
        time.sleep(max(1, PERIOD - (time.monotonic() - start)))
