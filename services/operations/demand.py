"""Solo agregados. Nunca se guardan rutas, identificadores ni cuerpos."""

import collections
import datetime as dt
import json
import subprocess
import time
from monitor import APP, STATE, CONF, sql, percentile
from uuid import UUID


def observed(now):
    # Solo rondas que tuvieron actividad efectiva. No contamos toda la ventana programada.
    sites = ",".join("'" + str(UUID(s)) + "'" for s in json.loads((CONF / "reference.json").read_text()))
    aggregate = sql(f"""
    WITH signals AS (
     SELECT patrol_id,scanned_at_server ts FROM scans WHERE scanned_at_server>now()-interval '30 days'
     UNION ALL SELECT patrol_id,created_at FROM patrol_tracks WHERE created_at>now()-interval '30 days'
     UNION ALL SELECT patrol_id,created_at FROM scan_photos WHERE created_at>now()-interval '30 days'
    ), mins AS (
     SELECT date_trunc('minute',ts) stamp,count(distinct (p.site_id,p.guard_id)) qty FROM signals JOIN patrols p ON p.id=signals.patrol_id WHERE p.site_id IN ({sites}) AND ts >= p.started_at AND ts <= coalesce(p.closed_at,now())+interval '1 minute' GROUP BY 1
    ) SELECT json_build_object('parallel',max(qty),'parallel_p95',
       percentile_disc(0.95) within group(order by qty),'active_minutes',count(*)) FROM mins;""")
    result = json.loads(aggregate)
    start = now - 2 * 86400
    proc = subprocess.Popen(
        ["docker", "logs", "--since", str(start), "--until", str(now), APP + "-api-1"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    persecond = collections.Counter()
    minutes = collections.Counter()
    photos = collections.Counter()
    times = []
    seen = 0
    failures = aborts = 0
    for line in proc.stdout:
        try:
            e = json.loads(line)
            if e.get("event") not in ("request_completed", "request_aborted"):
                continue
            if not e["path"].startswith("/api/"):
                continue
            t = int(dt.datetime.fromisoformat(e["timestamp"].replace("Z", "+00:00")).timestamp())
            if not start <= t < now:
                continue
            persecond[t] += 1
            minutes[t // 60] += 1
            if e.get("method") == "POST" and e["path"].endswith("/photos"):
                photos[t // 60] += 1
            aborts += int(e["event"] == "request_aborted")
            failures += int((e.get("status_code") or 0) >= 500)
            times.append(float(e["duration_ms"]))
            seen += 1
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
    if proc.wait() != 0 or not seen:
        raise RuntimeError("No hay datos suficientes")
    result.update(
        asof=now,
        elapsed=now - min(persecond),
        requests=seen,
        burst=max(persecond.values()),
        max60=max(minutes.values()),
        p95_ms=percentile(times),
        bad=failures,
        aborts=aborts,
        photo60=max(photos.values(), default=0),
    )
    return result


if __name__ == "__main__":
    result = observed(int(time.time()))
    (STATE / "demand.tmp").write_text(json.dumps(result))
    (STATE / "demand.tmp").replace(STATE / "demand.json")
    print(result)
