"""Correlación local de guardados RDB, presión de disco y demoras de SentryCore.

El lector solo sigue la salida normal del contenedor. Sin conexión a Redis,
credenciales, MONITOR, comandos, claves o contenido de los trabajos.
"""
from bisect import bisect_right
from collections import defaultdict
import re

from records import digest, event, SLOW_API_MS, when

WINDOW = 300000
MAX_DELAY = 120000
HEADER = re.compile(r"^\d{1,12}:[MS] \d{1,2} [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d\.\d{3} [*#] ")
MESSAGES = (
    ("begin", re.compile(r"Background saving started by pid \d{1,12}$")),
    ("end", re.compile(r"Background saving terminated with success$")),
    ("error", re.compile(r"Background saving (?:error|terminated by signal \d{1,3})$")),
    ("aof", re.compile(r"Asynchronous AOF fsync is taking too long\b")),
)


def capture(conn, raw, current):
    stamp, _, line = raw.partition(" ")
    at = when(stamp)
    header = HEADER.match(line)
    if not header or at is None or not current - 14*86400000 <= at <= current+60000:
        return None
    for kind, pattern in MESSAGES:
        if pattern.match(line, header.end()):
            conn.execute("INSERT OR IGNORE INTO redis_marks VALUES (?,?)", (at, kind))
            if kind == "error":
                return event(digest("rdb-fallo", stamp), "host", at, "copia_redis_fallida", 3, area="redis")
            break
    return None


def available(db):
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='redis_marks'").fetchone()


def cycles(db, start, end):
    """Exige dos extremos del mismo guardado. Un inicio extra invalida el anterior."""
    begin, delayed = None, 0
    for stamp, kind in db.execute("""SELECT at,kind FROM redis_marks WHERE at BETWEEN ? AND ? ORDER BY at""",
                                  (start-WINDOW, end+WINDOW)):
        if kind == "begin":
            begin, delayed = stamp, 0
        elif kind == "aof":
            delayed += 1
        else:
            if (begin is not None and 0 < stamp-begin <= WINDOW and kind == "end"
                    and stamp >= start and begin <= end):
                yield begin, stamp, delayed
            begin = None


def linked_id(begin, finish):
    return digest("redis-copia", begin, finish)


def overlap(db, end, duration):
    if not available(db):
        return None
    start = end - min(duration or 0, MAX_DELAY)
    intervals = list(cycles(db, start, end))
    if len(intervals) == 1:
        return intervals[0]
    return None


def analysis(db, start, end):
    """Un aviso por guardado, aunque coincidan varias peticiones o empresas."""
    result = {"copias": 0, "copias_con_demora": 0, "peticiones_lentas": 0, "coincidentes": 0}
    if not available(db):
        return result, []
    periods = [p for p in cycles(db, start, end) if p[1] <= end]
    result["copias"] = len(periods)
    if periods:
        result["ultima_copia"] = periods[-1][1]
        result["duracion_ms"] = periods[-1][1]-periods[-1][0]
    starts = [p[0] for p in periods]
    batches = defaultdict(list)
    rows = db.execute("""SELECT seen, json_extract(details,'$.ms') AS ms FROM events
        WHERE source='api' AND level>0 AND seen BETWEEN ? AND ?
          AND json_extract(details,'$.ms')>=?""", (start, end, SLOW_API_MS))
    for seen, duration in rows:
        result["peticiones_lentas"] += 1
        i = bisect_right(starts, seen)-1
        if i >= 0 and seen-min(duration, MAX_DELAY) <= periods[i][1]:
            batches[i].append(duration)
            result["coincidentes"] += 1
    result["copias_con_demora"] = len(batches)
    signals = []
    for index, durations in batches.items():
        begin, finish, delayed = periods[index]
        wal = db.execute("""SELECT 1 FROM samples WHERE at BETWEEN ? AND ?
            AND json_extract(metrics,'$.pg_at') BETWEEN ? AND ?
            AND json_extract(metrics,'$.pg_wal_sync')>0 LIMIT 1""",
            (begin-2000, finish, begin, finish)).fetchone()
        signals.append(event(linked_id(begin, finish), "host", finish, "copia_redis_con_demora", 1,
                             area="redis", inicio=begin, duracion_copia_ms=finish-begin,
                             peticiones_lentas=len(durations), demora_maxima_ms=max(durations),
                             aof_lento=True if delayed else None, espera_wal=True if wal else None))
    return result, signals
