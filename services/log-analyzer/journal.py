"""Bitácora operativa local. La captura nunca depende de la respuesta de Gemma."""
import json
from pathlib import Path
import sqlite3
import time
from zoneinfo import ZoneInfo

from pressure import DISK, MAX_SPAN, PG, PSI, valid_disk
from records import compact, digest, event, number, SERVICES, tag, when
import storage

DIR = Path("/var/lib/sentrycore-log-analyzer")
DB = DIR / "registro.sqlite3"
ZONE = ZoneInfo("America/Santiago")
DAY = 86400000
KEEP = 14 * DAY
LIMIT = 90000
SAMPLE_LIMIT = 6000
MAX_DELAY = 120000
PG_SKEW = 2000
SCHEMA = """
CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cases (
  pattern TEXT PRIMARY KEY, evidence TEXT NOT NULL, priority INTEGER NOT NULL,
  first INTEGER NOT NULL, last INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  due INTEGER NOT NULL, result TEXT, model TEXT, analyzed INTEGER, failure TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, seen INTEGER NOT NULL, at INTEGER NOT NULL,
  level INTEGER NOT NULL, code TEXT NOT NULL, area TEXT NOT NULL, tenant TEXT NOT NULL,
  site TEXT NOT NULL, patrol TEXT NOT NULL, point INTEGER, ref TEXT NOT NULL, version TEXT NOT NULL,
  details TEXT NOT NULL, pattern TEXT
);
CREATE INDEX IF NOT EXISTS by_seen ON events(seen);
CREATE INDEX IF NOT EXISTS by_time ON events(at);
CREATE INDEX IF NOT EXISTS by_patrol ON events(tenant,patrol,at);
CREATE INDEX IF NOT EXISTS by_pattern ON events(pattern);
CREATE INDEX IF NOT EXISTS by_ref ON events(ref);
CREATE INDEX IF NOT EXISTS by_api_incident ON events(seen) WHERE source='api' AND level>0;
CREATE INDEX IF NOT EXISTS by_redis_delay ON events(seen) WHERE code='copia_redis_con_demora';
CREATE TABLE IF NOT EXISTS samples (at INTEGER PRIMARY KEY, span INTEGER NOT NULL, metrics TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS redis_marks (at INTEGER NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(at,kind))
  WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS budget (at INTEGER PRIMARY KEY, outcome TEXT, tokens INTEGER);
"""


def now():
    return int(time.time() * 1000)


def connect(path=DB, readonly=False):
    if readonly:
        conn = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5)
    else:
        conn = sqlite3.connect(path, timeout=5)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA busy_timeout=5000")
        conn.execute("PRAGMA wal_autocheckpoint=500")
        conn.execute("PRAGMA journal_size_limit=4194304")
        conn.execute("PRAGMA max_page_count=32768")
        conn.executescript(SCHEMA)
    conn.execute("PRAGMA trusted_schema=OFF")
    conn.row_factory = sqlite3.Row
    return conn


def dump(d):
    return json.dumps(d, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def state(conn, name, data=None):
    if data is not None:
        conn.execute("INSERT OR REPLACE INTO state VALUES(?,?,?)", (name, now(), dump(data)))
    row = conn.execute("SELECT * FROM state WHERE name=?", (name,)).fetchone()
    return (row["at"], json.loads(row["value"])) if row else (0, {})


def elapsed(ms):
    if ms is None:
        return ""
    if ms < 0:
        return "reloj_adelantado"
    if ms < 1000:
        return "menos_1s"
    if ms < 4000:
        return "1_a_4s"
    if ms < 15000:
        return "4_a_15s"
    return "15s_o_mas"


def projection(e):
    """Solo categorías cerradas y medidas relativas. Se excluyen identificadores, horas y lugares."""
    d = e["details"]
    data = dict(senal=e["code"], origen=e["source"], operacion=e["area"])
    for key in ("fatal", "http", "metodo", "motivo", "clase", "detalle", "observaciones",
                "sqlstate", "operacion", "estado", "oom", "aof_lento", "espera_wal"):
        if key in d:
            data[key] = d[key]
    for key in ("demora_ms", "ms", "espera_bd_ms", "transaccion_ms"):
        if key in d:
            data[key.removesuffix("_ms")] = elapsed(d[key])
    if e["version"]:
        data["version_app"] = e["version"]
    if e["source"] == "app":
        data["durante_ronda"] = d.get("lugar") == "ronda"
        if d.get("nfc_cercano_s") is not None:
            data["nfc_firmado_a_menos_de_12s"] = True
            if d.get("reenvio_marca"):
                data["reenvio_marca"] = d["reenvio_marca"]
        if d.get("espera_envio_decimas") is not None:
            data["espera_acuse"] = elapsed(d["espera_envio_decimas"] * 100)
        if d.get("pasos"):
            data["pasos"] = d["pasos"][-5:]
    if d.get("gps"):
        g = d["gps"]
        r = g.get("radio_configurado_m")
        for phase in ("antes", "marca", "despues"):
            dist = g.get(phase, {}).get("distancia_m")
            if dist is None:
                data[phase] = "sin_muestra"
            elif not r:
                data[phase] = "muestra"
            else:
                data[phase] = "dentro" if dist <= r else "fuera"
    if e["source"] == "round":
        data["hubo_marcas"] = bool(d.get("marcas"))
        data["hubo_fotos"] = bool(d.get("fotos"))
        data["hubo_traza"] = bool(d.get("gps_total"))
    return compact(data)


def store(conn, e):
    if not e or e["seen"] < now() - KEEP or e["seen"] > now() + 60000:
        return
    # Los lotes se solapan. La clave estable actualiza una marca si llegan más
    # evidencias mientras conserva cada incidencia individual del teléfono.
    data = dict(e, details=dump(e["details"]), pattern=None)
    if e["level"] > 0:
        projected = projection(e)
        key = digest("diagnostico-1", projected)
        data["pattern"] = key
        conn.execute("""INSERT INTO cases(pattern,evidence,priority,first,last,due) VALUES(?,?,?,?,?,?)
          ON CONFLICT(pattern) DO UPDATE SET last=max(last,excluded.last),first=min(first,excluded.first),
              priority=max(priority,excluded.priority)
          WHERE last<excluded.last OR first>excluded.first OR priority<excluded.priority""",
                     (key, dump(projected), e["level"], e["seen"], e["seen"], now() + 30000))
    conn.execute("""INSERT INTO events
      (id,source,seen,at,level,code,area,tenant,site,patrol,point,ref,version,details,pattern)
      VALUES(:id,:source,:seen,:at,:level,:code,:area,:tenant,:site,:patrol,:point,:ref,:version,:details,:pattern)
      ON CONFLICT(id) DO UPDATE SET
        tenant=CASE WHEN events.tenant='' AND events.code='guard_refresh_recovered'
                    THEN excluded.tenant ELSE events.tenant END,
        code=excluded.code,level=excluded.level,pattern=excluded.pattern,site=excluded.site,
        patrol=excluded.patrol,point=excluded.point,at=excluded.at,seen=excluded.seen,
        details=excluded.details,version=excluded.version
      WHERE events.details<>excluded.details OR events.code<>excluded.code OR events.site<>excluded.site
         OR (events.code='guard_refresh_recovered' AND events.tenant='' AND excluded.tenant<>'')
         OR events.pattern IS NOT excluded.pattern OR events.point IS NOT excluded.point
         OR events.patrol<>excluded.patrol OR events.seen<>excluded.seen""", data)


def retention(conn):
    # También se limita el volumen. Al alcanzar la reserva se descarta primero el tráfico sano.
    cutoff = now() - KEEP
    conn.execute("DELETE FROM redis_marks WHERE at<?", (cutoff,))
    conn.execute("""DELETE FROM redis_marks WHERE (at,kind) IN
       (SELECT at,kind FROM redis_marks ORDER BY at DESC LIMIT -1 OFFSET 24000)""")
    # Las fuentes llegan por separado y en cualquier orden después de un reinicio.
    # Recalcular solo dentro de la ventana de recuperación de Docker.
    _, correlated = storage.analysis(conn, now() - 2*DAY, now())
    for signal in correlated:
        store(conn, signal)
    conn.execute("DELETE FROM events WHERE seen<?", (cutoff,))
    n = conn.execute("SELECT count(*) FROM events").fetchone()[0]
    pages = conn.execute("PRAGMA page_count").fetchone()[0] - conn.execute("PRAGMA freelist_count").fetchone()[0]
    if n > LIMIT or pages > 25000:
        count = max(n - LIMIT, n // 5)
        conn.execute("""DELETE FROM events WHERE rowid IN
          (SELECT rowid FROM events ORDER BY level>0,seen LIMIT ?)""", (count,))
        state(conn, "recorte", {"cantidad": count})
    conn.execute("DELETE FROM cases WHERE NOT EXISTS(SELECT 1 FROM events WHERE events.pattern=cases.pattern)")
    conn.execute("DELETE FROM budget WHERE at<?", (cutoff,))
    # Las muestras sin incidencia son efímeras. Las demás quedan asociadas al
    # intervalo de la petición, incluso si el log llegó unos segundos después.
    conn.execute("""DELETE FROM samples WHERE at<? AND NOT EXISTS (
        SELECT 1 FROM events e WHERE e.source='api' AND e.level>0
          AND e.seen BETWEEN samples.at-samples.span AND samples.at+?+?
          AND e.seen-min(?,coalesce(json_extract(e.details,'$.ms'),0))<=samples.at+?)
        AND NOT EXISTS (
        SELECT 1 FROM events e WHERE e.code='copia_redis_con_demora'
          AND e.seen BETWEEN samples.at-samples.span AND samples.at+?
          AND json_extract(e.details,'$.inicio')<samples.at)""",
                 (now() - 900000, MAX_DELAY, PG_SKEW, MAX_DELAY, PG_SKEW, storage.WINDOW))
    conn.execute("DELETE FROM samples WHERE at IN (SELECT at FROM samples ORDER BY at DESC LIMIT -1 OFFSET ?)",
                 (SAMPLE_LIMIT,))


def sample(conn, msg):
    at, span, raw = msg.get("at"), msg.get("span"), msg.get("metrics")
    if (type(at) is not int or abs(now() - at) > 30000 or type(span) is not int
            or not 0 < span <= MAX_SPAN or not isinstance(raw, dict)):
        return
    data = {k: raw[k] for k in PSI if type(raw.get(k)) is int and 0 <= raw[k] <= span}
    if valid_disk(raw):
        data.update({k: raw[k] for k in DISK})
    # Una lectura incompleta de PostgreSQL es desconocida, nunca cero esperas.
    if (type(raw.get("pg_at")) is int and at <= raw["pg_at"] <= at + PG_SKEW
            and all(type(raw.get(k)) is int and 0 <= raw[k] <= 100000 for k in PG)):
        data.update({k: raw[k] for k in ("pg_at", *PG)})
    if data:
        conn.execute("INSERT OR IGNORE INTO samples VALUES(?,?,?)", (at, span, dump(data)))


def control(conn, msg):
    svc = tag(msg.get("source"), (*SERVICES, "feed"))
    action = tag(msg.get("state"), ("read_ok", "read_failed", "following", "reconnecting", "oversize",
                                    "status", "missing", "inspect_failed", "heartbeat", "sample", "disk"))
    if not svc or not action:
        return
    if action == "sample":
        if svc == "feed":
            sample(conn, msg)
        return
    if action == "disk":
        if svc != "feed":
            return
        pct = number(msg.get("pct"), 0, 100)
        free_mb = number(msg.get("free_mb"), 0, 10**9)
        total_mb = number(msg.get("total_mb"), 1, 10**9)
        if pct is None or free_mb is None or total_mb is None or free_mb > total_mb:
            return
        pct, free_mb, total_mb = int(pct), int(free_mb), int(total_mb)
        ts = now()
        _, prev = state(conn, "disk_root")
        prev_level = prev.get("nivel", 0)
        prev_alert = prev.get("alerta_at", 0)
        prev_alert_level = prev.get("alerta_nivel", 0)
        # Histéresis real: sube en 80%/90%, baja solo en <75%/<85% para evitar spam en bordes.
        if pct >= 90:
            code, level = "disco_lleno", 3
        elif pct >= 85 and prev_level == 3:
            code, level = "disco_lleno", 3
        elif pct >= 80:
            code, level = "disco_con_poco_espacio", 2
        elif pct >= 75 and prev_level >= 2:
            code, level = "disco_con_poco_espacio", 2
        else:
            code, level = "", 0
        alerta_at, alerta_nivel = prev_alert, prev_alert_level
        cooldown_active = prev_alert > 0 and ts - prev_alert < 3600000
        if level > 0 and ((not cooldown_active) or level > prev_alert_level):
            alerta_at, alerta_nivel = ts, level
            store(conn, event(digest("host", "disco", code, ts), "host", ts, code, level,
                              area="disco", uso_pct=pct, libre_mb=free_mb, total_mb=total_mb))
        elif not cooldown_active and level == 0:
            alerta_nivel = 0
        state(conn, "disk_root", {"uso_pct": pct, "libre_mb": free_mb, "total_mb": total_mb,
                                  "nivel": level, "alerta_at": alerta_at, "alerta_nivel": alerta_nivel})
        return
    if action == "heartbeat":
        state(conn, "feed", {s: msg.get(s) is True for s in ("api", "web", "redis")})
        return
    if action == "read_ok":
        state(conn, "db", {"rows": number(msg.get("rows")), "seconds": number(msg.get("seconds")),
                          "radio_base_m": number(msg.get("radius"), 1, 9999)})
        if msg.get("seconds") == 172800:
            state(conn, "backfill", {"horas": 48})
        return
    if action == "following":
        state(conn, "stream_" + svc, {"desde": number(msg.get("since"))})
        return
    key, ts = "container_" + svc, now()
    _, previous = state(conn, key)
    if action == "status":
        status, started, restart, oom, health, identity = msg["values"]
        value = dict(estado=tag(status, ("running", "restarting", "paused", "dead", "created", "exited"), "other"),
                     inicio=when(started), reinicios=number(int(restart)), oom=oom == "true",
                     salud=tag(health, ("starting", "healthy", "unhealthy", "none")), contenedor=digest(identity)[:12])
        state(conn, key, value)
        if previous == value:
            return
        if value["oom"] or status != "running" or health == "unhealthy":
            code, level = "contenedor_sin_memoria" if value["oom"] else "servicio_no_disponible", 3
        elif previous and previous.get("contenedor") == value["contenedor"] and (
                previous.get("inicio") != value["inicio"] or previous.get("reinicios") != value["reinicios"]):
            code, level = "reinicio_contenedor", 2
        else:
            code, level = "estado_contenedor", 0
    else:
        if action == "missing":
            if previous.get("estado") == "missing":
                return
            state(conn, key, {"estado": "missing"})
        code = {"missing": "contenedor_ausente", "inspect_failed": "inspeccion_inconclusa", "oversize": "linea_excesiva",
                "reconnecting": "reconexion_fuente", "read_failed": "lectura_bd_fallida"}[action]
        level, value = (0 if action == "reconnecting" else 2), {}
        state(conn, "ultimo_" + action + "_" + svc, {})
    store(conn, event(digest("host", svc, code, ts), "host", ts, code, level, area=svc, **value))
