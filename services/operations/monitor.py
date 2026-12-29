"""SentryCore. Host y cgroups v2 cada 5 s. Agregados por minuto, sin cuerpos ni rutas."""

import json
import math
from functools import lru_cache
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import time
import urllib.parse
import urllib.request

APP = "compose-bypass-virtual-monitor-vg5ssj"
STATE = Path("/var/lib/sentrycore-ops")
CONF = Path("/etc/sentrycore-ops")
VOLUMES = Path("/var/lib/docker/volumes")
BACKUPS = VOLUMES / (APP + "_backup_data") / "_data"
FILES = VOLUMES / (APP + "_evidence_data") / "_data"
ROLES = ("api", "web", "postgres", "redis", "postgres-backup", "vehicle-lookup")
GIB = 1024**3
WRITE_FAILED = Path("/run/sentrycore-health/write-failed")


def run(*cmd, data=None, timeout=15):
    return subprocess.run(
        cmd,
        input=data,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        check=True,
        text=True,
    ).stdout


def sql(query):
    return run(
        "docker",
        "exec",
        "-i",
        APP + "-postgres-1",
        "psql",
        "-XqAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "voxia",
        "voxia",
        data="BEGIN READ ONLY; SET LOCAL statement_timeout='30s';\n" + query + "\nROLLBACK;",
        timeout=40,
    )


def database():
    db = sqlite3.connect(STATE / "metrics.db", timeout=10)
    db.row_factory = sqlite3.Row
    db.executescript("""
    CREATE TABLE IF NOT EXISTS samples(
      ts INTEGER PRIMARY KEY, cpu REAL, ram REAL, disk REAL, free INTEGER,
      cores REAL, peak REAL, api REAL, rss INTEGER, requests INTEGER,
      uploads INTEGER, errors INTEGER, p95 REAL, detail TEXT);
    CREATE TABLE IF NOT EXISTS daily(
      day TEXT PRIMARY KEY, used INTEGER, free INTEGER, db INTEGER,
      files INTEGER, backups INTEGER, unmatched INTEGER, report TEXT);
    """)
    return db


def groups():
    lines = run(
        "docker", "ps", "--no-trunc", "--filter", "name=" + APP, "--format", "{{.Names}} {{.ID}}"
    ).splitlines()
    ids = dict(l.split() for l in lines)
    return {
        r: Path("/sys/fs/cgroup/system.slice/docker-" + ids[APP + "-" + r + "-1"] + ".scope")
        for r in ROLES
        if APP + "-" + r + "-1" in ids
    }


def sample(paths):
    cpu = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    mem = {l.split()[0]: int(l.split()[1]) for l in Path("/proc/meminfo").read_text().splitlines()}
    use = {}
    app_pressure = []
    use_io = float(Path("/proc/pressure/io").read_text().splitlines()[1].split()[1].split("=")[1])
    for role, path in paths.items():
        try:
            if role in ("api", "postgres", "web", "redis"):
                app_pressure.append(
                    float((path / "io.pressure").read_text().splitlines()[1].split()[1].split("=")[1])
                )
            stats = dict(l.split() for l in (path / "cpu.stat").read_text().splitlines())
            use[role] = (int(stats["usage_usec"]), int((path / "memory.current").read_text()))
        except FileNotFoundError:
            continue
    return (
        time.monotonic(),
        sum(cpu),
        cpu[3] + cpu[4],
        100 * (1 - mem["MemAvailable:"] / mem["MemTotal:"]),
        use,
        use_io,
        max(app_pressure, default=use_io),
    )


def percentile(values, p=0.95):
    return sorted(values)[max(0, math.ceil(p * len(values)) - 1)] if values else None


def traffic(start, end):
    lat, uploads, errors = [], 0, 0
    photos = []
    bad = 0
    try:
        lines = run(
            "docker", "logs", "--since", str(start), "--until", str(end), APP + "-api-1", timeout=8
        ).splitlines()
    except subprocess.SubprocessError:
        return None, None, None, None, {}
    for line in lines:
        try:
            e = json.loads(line)
            if e.get("event") != "request_completed" or not e["path"].startswith("/api/"):
                continue
            lat.append(float(e["duration_ms"]))
            errors += int(e["status_code"]) >= 500
            if e["method"] in ("POST", "PUT", "PATCH") and any(
                s in e["path"]
                for s in (
                    "/photos",
                    "/evidence",
                    "/responses",
                    "/scans",
                    "/track",
                    "/events",
                    "/photo",
                    "/upload",
                    "/sync/push",
                )
            ):
                uploads += 1
                if e["path"].startswith("/api/evidence/") and e["path"].endswith("/photos"):
                    photos.append(float(e["duration_ms"]))
                    bad += int(e["status_code"]) >= 400
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
    return (
        len(lat),
        uploads,
        errors,
        percentile(lat),
        dict(photos=len(photos), rejected=bad, photo_p95=percentile(photos)),
    )


def push(name, ok, message):
    try:
        token = json.loads((CONF / "push.json").read_text())[name]
        query = urllib.parse.urlencode({"status": "up" if ok else "down", "msg": message})
        url = "http://127.0.0.1:3011/api/push/" + token + "?" + query
        with urllib.request.urlopen(url, timeout=3) as resp:
            if not json.load(resp)["ok"]:
                raise ValueError()
    except Exception as exc:
        print("Fallo de envío a Kuma", name, type(exc).__name__, flush=True)


def recent(path, hours=30):
    return path.is_file() and 0 <= time.time() - path.stat().st_mtime < hours * 3600


@lru_cache(maxsize=1)
def verify_dump(path, mtime, checksum_mtime, hour):
    # Revalidar al cambiar el dump, el manifiesto o la hora. Evitar 200 MB/min.
    run("sh", "-c", 'cd "$1" && sha256sum --check "$2"', "_", str(BACKUPS), path.name + ".sha256")
    return True


def disk_failure():
    # Keep kernel messages local. Only a boolean goes to the notification process.
    try:
        lines = run("journalctl", "-k", "--since=-3min", "--no-pager", "-o", "cat", timeout=4)
    except (OSError, subprocess.SubprocessError):
        print("No se pudo consultar el registro del kernel", flush=True)
        return False
    return bool(re.search(
        r"\bI/O error,? (?:on )?dev(?:ice)?\b|EXT4-fs (?:error|critical)|"
        r"remounting filesystem read-only|XFS .*metadata I/O error|BTRFS error",
        lines, re.IGNORECASE,
    ))


def alerts(db):
    rows = db.execute(
        "SELECT * FROM samples WHERE ts>? ORDER BY ts DESC LIMIT 5", (time.time() - 370,)
    ).fetchall()
    if not rows:
        return
    for key, label, limit in (("cpu", "CPU", 85), ("ram", "RAM", 85), ("disk", "Disco", 90)):
        now = rows[0][key]
        high = now >= 95 or (key == "disk" and (now >= limit or rows[0]["free"] < 10 * GIB))
        high |= len(rows) == 5 and all(r[key] >= limit for r in rows)
        extra = f" · {rows[0]['free']/GIB:.1f} GiB disponibles" if key == "disk" else ""
        if key == "disk" and json.loads(rows[0]["detail"]).get("disk_fault"):
            push(label, False, "Error de almacenamiento registrado por Linux")
            continue
        push(label, not high, f"{label} {now:.1f}% · umbral {limit}%" + extra)
    dumps = sorted(BACKUPS.glob("sentrycore-*.dump"))
    good = False
    if dumps and recent(dumps[-1]):
        try:
            path = dumps[-1]
            good = verify_dump(
                path,
                path.stat().st_mtime_ns,
                path.with_suffix(".dump.sha256").stat().st_mtime_ns,
                int(time.time() // 3600),
            )
        except (OSError, subprocess.SubprocessError):
            pass
    push("Respaldo local", good, "Dump SHA-256 verificado" if good else "Falta un dump válido en 30 h")
    ok = recent(STATE / "drive.ok")
    feed = Path("/run/sentrycore-health")
    data = []
    for r in reversed(rows):
        extra = json.loads(r["detail"])
        data.append(
            dict(
                ts=r["ts"],
                cpu=r["cpu"],
                ram=r["ram"],
                disk=r["disk"],
                free=r["free"] / GIB,
                errors=r["errors"] or 0,
                p95=r["p95"] or 0,
                io=extra.get("io_app_10s_max", 0),
                disk_fault=extra.get("disk_fault", False),
                rejected=extra.get("traffic", {}).get("rejected", 0),
                drive=ok,
                copied=recent(STATE / "transport.ok"),
                local=good,
            )
        )
    tmp = feed / "summary.tmp"
    tmp.write_text(json.dumps(data))
    tmp.chmod(0o644)
    tmp.replace(feed / "summary.json")
    try:
        from scale import publish

        publish(db, feed)
    except Exception as e:
        print("Sin proyección", type(e).__name__, flush=True)
    push("Copia en Drive", ok, "Copia comprobada" if ok else "Sin snapshot verificado en 30 h")


def collect(db, steps=12):
    paths = groups()
    start = int(time.time())
    last = db.execute("SELECT max(ts) FROM samples").fetchone()[0]
    if last and 0 <= start - last <= 300:
        start = last
    samples = [sample(paths)]
    for i in range(1, steps + 1):
        time.sleep(max(0, samples[0][0] + 5 * i - time.monotonic()))
        samples.append(sample(paths))
    end = int(time.time())
    disk = shutil.disk_usage("/")
    a, b = samples[0], samples[-1]
    cpu = 100 * (1 - (b[2] - a[2]) / max(1, b[1] - a[1]))
    rates = []
    for x, y in zip(samples, samples[1:]):
        rates.append(
            {k: max(0, v[0] - x[4][k][0]) / 1e6 / (y[0] - x[0]) for k, v in y[4].items() if k in x[4]}
        )
    detail = {
        k: {
            "mean": round(sum(r.get(k, 0) for r in rates) / steps, 5),
            "peak": round(max(r.get(k, 0) for r in rates), 5),
            "bytes": v[1],
        }
        for k, v in b[4].items()
    }
    hits, uploads, errors, p95, extra = traffic(start, end)
    mem_total = sum(v[1] for v in b[4].values())
    detail["traffic"] = extra
    detail["io_app_10s_max"] = max(x[6] for x in samples)
    detail["io_full_10s_max"] = max(x[5] for x in samples)
    detail["disk_fault"] = disk_failure()
    with db:
        db.execute(
            "INSERT INTO samples VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                end,
                cpu,
                b[3],
                100 * disk.used / (disk.used + disk.free),
                disk.free,
                sum(detail[k]["mean"] for k in b[4]),
                max(sum(r.values()) for r in rates),
                detail.get("api", {}).get("mean"),
                mem_total,
                hits,
                uploads,
                errors,
                p95,
                json.dumps(detail),
            ),
        )
        db.execute("DELETE FROM samples WHERE ts<?", (end - 90 * 86400,))
    WRITE_FAILED.unlink(missing_ok=True)
    alerts(db)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        db = database()
        collect(db, steps=2)
        while True:
            collect(db)
    except sqlite3.Error as exc:
        if getattr(exc, "sqlite_errorcode", 0) & 255 in (
            sqlite3.SQLITE_FULL, sqlite3.SQLITE_IOERR, sqlite3.SQLITE_READONLY,
        ):
            # /run permanece en memoria si el volumen que guarda SQLite deja de admitir escrituras.
            WRITE_FAILED.touch()
        raise
