"""Fuente local de alcance fijo. Es el único proceso con acceso a Docker.

Solo envía por el socket UNIX privado. No recibe comandos del analizador ni
lee credenciales, cuerpos HTTP o variables de las aplicaciones.
"""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pressure

PROJECT = os.environ["SC_PROJECT"]
SOCKET = "/run/sentrycore-log-analyzer.sock"
SNAPSHOT = Path(__file__).with_name("snapshot.sql").read_bytes()
DOCKER = "/usr/bin/docker"
SERVICES = ("api", "web", "postgres", "redis")
STREAMS = ("api", "web", "redis")
MAX_LINE = 16384
LOOKBACK = 48 * 3600
INTERVAL = 45
streams = {name: False for name in STREAMS}
identities = {}


def container(service):
    return f"{PROJECT}-{service}-1"


def connect():
    conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    conn.settimeout(15)
    conn.connect(SOCKET)
    return conn


def control(conn, **status):
    conn.sendall(b"control " + json.dumps(status).encode() + b"\n")


def sample(at, span, metrics):
    with connect() as conn:
        control(conn, source="feed", state="sample", at=at, span=span, metrics=metrics)


def relay(conn, service, since):
    # El prefijo lo decide este proceso, nunca el mensaje de Docker.
    # Los índices de tiempo se solapan por diseño al recrear un contenedor.
    args = [DOCKER, "logs", "--timestamps", "--follow", "--tail", "30000",
            "--since", str(since), container(service)]
    proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        prefix = service.encode() + b" "
        control(conn, source=service, state="following", since=since)
        streams[service] = True
        with proc.stdout as pipe:
            while True:
                raw = pipe.readline(MAX_LINE + 1)
                if not raw:
                    break
                if len(raw) > MAX_LINE:
                    while raw and not raw.endswith(b"\n"):
                        raw = pipe.readline(MAX_LINE)
                    control(conn, source=service, state="oversize")
                    continue
                if raw.endswith(b"\n"):
                    conn.sendall(prefix + raw)
        proc.wait(timeout=5)
    finally:
        streams[service] = False
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def follow(name):
    since = int(time.time()) - LOOKBACK
    while True:
        try:
            with connect() as conn:
                relay(conn, name, since)
                control(conn, source=name, state="reconnecting")
            since = int(time.time()) - 180
        except (OSError, subprocess.SubprocessError):
            since = int(time.time()) - LOOKBACK
        time.sleep(3)


def product_radius():
    # Al cambiar de contenedor se vuelve a consultar la versión desplegada.
    # Solo se devuelve la regla pública del producto. Nunca se importa código del
    # contenedor en el host ni se usa su salida como una sentencia SQL.
    try:
        p = subprocess.run([DOCKER, "exec", "--user", "node", container("api"), "node", "-e",
                            'console.log(require("@sentrycore/shared").DEFAULT_PATROL_RULES.gpsValidationRadiusM)'],
                           capture_output=True, timeout=8)
        value = p.stdout.strip()
        if p.returncode == 0 and value.isdigit() and 1 <= len(value) <= 4 and int(value) > 0:
            return int(value)
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def snapshot(conn, seconds, default_radius):
    # Ningún resultado se registra si una empresa falla a mitad de una lectura.
    p = subprocess.run([DOCKER, "exec", "-i", "--user", "postgres", container("postgres"),
                        "psql", "-XqAt", "-U", "voxia", "-d", "voxia", "-v",
                        f"seconds={seconds}", "-v", f"default_radius={default_radius or ''}",
                        "-v", "ON_ERROR_STOP=1", "-f", "-"],
                       input=SNAPSHOT, capture_output=True, timeout=24)
    if p.returncode:
        control(conn, source="postgres", state="read_failed")
        return False
    count = 0
    for line in p.stdout.split(b"\n"):
        if line:
            if len(line) > MAX_LINE:
                control(conn, source="postgres", state="oversize")
                continue
            conn.sendall(b"db " + line + b"\n")
            count += 1
    control(conn, source="postgres", state="read_ok", rows=count, seconds=seconds, radius=default_radius)
    return True


def report_disk(conn):
    try:
        st = os.statvfs("/")
        used = (st.f_blocks - st.f_bfree) * st.f_frsize
        avail = st.f_bavail * st.f_frsize
        usable = used + avail
        if usable > 0:
            used_pct = min(100, max(0, round(used * 100 / usable)))
            control(conn, source="feed", state="disk", pct=used_pct,
                    free_mb=avail // (1024 * 1024), total_mb=usable // (1024 * 1024))
    except OSError:
        pass


def inspect(conn):
    global identities
    report_disk(conn)
    form = ("{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}|{{.RestartCount}}|"
            '{{.State.OOMKilled}}|{{with (index .State "Health")}}{{.Status}}{{else}}none{{end}}|{{.Id}}')
    names = {"/" + container(service): service for service in SERVICES}
    p = subprocess.run([DOCKER, "inspect", "--type", "container", "--format", form,
                        *(n[1:] for n in names)], capture_output=True, timeout=8)
    seen = set()
    running = {}
    for row in p.stdout.decode("ascii", "ignore").splitlines():
        fields = row.split("|")
        if len(fields) == 7 and fields[0] in names:
            name = names[fields[0]]
            if name in ("api", "postgres", "redis") and fields[1] == "running":
                running[name] = fields[-1]
            seen.add(name)
            control(conn, source=name, state="status", values=fields[1:])
    # Un fallo de inspect (incluida una plantilla no compatible) no prueba una caída.
    for name in sorted(set(SERVICES) - seen):
        missing = any(b"no such" in line.lower() and container(name).encode() in line
                      for line in p.stderr.splitlines())
        control(conn, source=name, state="missing" if missing else "inspect_failed")
    control(conn, source="feed", state="heartbeat", **streams)
    identities = running
    return running.get("api")


def main():
    pg = pressure.Postgres(DOCKER, container("postgres"))
    threading.Thread(target=pressure.monitor, args=(pg, lambda: identities, sample), daemon=True).start()
    for name in STREAMS:
        threading.Thread(target=follow, args=(name,), daemon=True).start()
    last = 0
    prior, radius, refresh_after = None, None, 0
    while True:
        start = time.time()
        try:
            with connect() as conn:
                identity = inspect(conn)
                if identity and (identity != prior or (not radius and start >= refresh_after)):
                    prior, radius, refresh_after = identity, product_radius(), start + 600
                if snapshot(conn, min(LOOKBACK, max(600, int(start - last) + 300)), radius):
                    last = start
        except (OSError, subprocess.SubprocessError):
            # Nunca imprimir excepciones de psql ni fragmentos de registros.
            print("Fuente no disponible. Se retoma la ventana de lectura.", flush=True)
        time.sleep(max(2, INTERVAL - (time.time() - start)))


if __name__ == "__main__":
    main()
