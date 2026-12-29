"""Inventario diario por recinto, mes de origen y últimos 30 días."""

from collections import Counter
import csv
import datetime as dt
import json
import os
import shutil
from monitor import BACKUPS, FILES, STATE, database, sql, percentile


# Estimate row payload, intentionally not charging the size of shared indexes to a customer.
def inventory():
    tables = [
        "scans",
        "patrol_tracks",
        "checklist_responses",
        "scan_photos",
        "patrol_pauses",
        "patrol_reviews",
        "late_scans",
        "report_deliveries",
        "patrol_alerts",
        "mail_deliveries",
        "patrol_gps_gate",
        "report_dispatch_attempts",
    ]
    pieces = ["SELECT tenant_id,id patrol_id,pg_column_size(p) n FROM patrols p"]
    pieces += [f"SELECT tenant_id,patrol_id,pg_column_size(r) FROM {t} r" for t in tables]
    raw = sql(
        """
    SET LOCAL TIME ZONE 'America/Santiago';
    WITH sizes AS (SELECT tenant_id,patrol_id,sum(n) AS bytes FROM ("""
        + " UNION ALL ".join(pieces)
        + """) u GROUP BY 1,2),
    objects AS (
      SELECT p.tenant_id,p.site_id,p.created_at,p.id::text AS patrol, NULL::text AS photo,
             sizes.bytes AS db,0 AS visits,0 AS events
        FROM patrols p JOIN sizes ON sizes.patrol_id=p.id AND sizes.tenant_id=p.tenant_id
      UNION ALL
      SELECT p.tenant_id,p.site_id,sp.created_at,NULL,sp.storage_path,0,0,0
        FROM scan_photos sp JOIN patrols p ON (p.tenant_id,p.id)=(sp.tenant_id,sp.patrol_id)
      UNION ALL
      SELECT tenant_id,site_id,created_at,NULL,NULL,pg_column_size(v),1,0 FROM visitor_sessions v
      UNION ALL
      SELECT tenant_id,site_id,created_at,NULL,NULL,pg_column_size(f),0,1 FROM field_events f
      UNION ALL
      SELECT f.tenant_id,f.site_id,ep.created_at,NULL,ep.storage_path,pg_column_size(ep),0,0
        FROM event_photos ep JOIN field_events f ON (f.tenant_id,f.id)=(ep.tenant_id,ep.event_id)
    )
    SELECT json_build_array(t.display_name,s.name,s.id,s.is_active,t.id,
       to_char(o.created_at,'YYYY-MM'),o.created_at>=now()-interval '720 hours',
       o.patrol,o.photo,o.db,o.visits,o.events) FROM sites s
      JOIN tenants t ON t.id=s.tenant_id LEFT JOIN objects o ON (s.tenant_id,s.id)=(o.tenant_id,o.site_id);
    """
    )
    files = {
        str(f.relative_to(FILES)): f.stat().st_size
        for f in FILES.rglob("*")
        if f.is_file() and not f.is_symlink()
    }
    total = sum(files.values())
    pdfs = {}
    for path in files:
        if path.endswith(".pdf"):
            pdfs.setdefault(path.rsplit("/", 1)[0], []).append(path)
    result = {}
    for line in raw.splitlines():
        company, site, key, active, tenant, month, recent, pid, photo, size, visits, events = json.loads(
            line
        )
        item = Counter(db=size or 0, visits=visits or 0, events=events or 0)
        if pid:
            item["rounds"] = 1
            for path in pdfs.get(f"{tenant}/{pid}", []):
                item.update(pdfs=1, pdf_bytes=files.pop(path))
        if photo:
            if not files.get(photo):
                item["missing"] = 1
            else:
                item.update(photos=1, photo_bytes=files.pop(photo))

        def add(period, amount):
            result.setdefault((company, site, key, active, period), Counter()).update(amount)

        add("30d", item if recent else {})
        if month:
            add(month, item)
    rows = []
    for (company, site, key, active, period), counts in sorted(result.items()):
        total_bytes = counts["db"] + counts["pdf_bytes"] + counts["photo_bytes"]
        rows.append(
            dict(
                company=company,
                site=site,
                site_id=key,
                active=active,
                period=period,
                **{
                    k: counts[k]
                    for k in (
                        "rounds",
                        "photos",
                        "photo_bytes",
                        "pdfs",
                        "pdf_bytes",
                        "visits",
                        "events",
                        "db",
                        "missing",
                    )
                },
                total=total_bytes,
            )
        )
    return rows, total, sum(files.values())


def record():
    rows, total, other = inventory()
    disk = shutil.disk_usage("/")
    backups = sum(f.stat().st_size for f in BACKUPS.glob("*.dump"))
    dbsize = int(sql("SELECT pg_database_size(current_database());"))
    db = database()
    with db:
        db.execute(
            "INSERT OR REPLACE INTO daily VALUES(?,?,?,?,?,?,?,?)",
            (
                dt.date.today().isoformat(),
                disk.used,
                disk.free,
                dbsize,
                total,
                backups,
                other,
                json.dumps(rows),
            ),
        )
        db.execute("DELETE FROM daily WHERE day<date('now','-400 days')")
    target = STATE / "recintos.csv"
    with target.with_suffix(".tmp").open("w", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]), delimiter=";")
        w.writeheader()
        for r in rows:
            for key in ("site", "company"):
                if r[key].lstrip().startswith(("=", "+", "-", "@")):
                    r[key] = "'" + r[key]
            w.writerow(r)
    target.with_suffix(".tmp").replace(target)


def report():
    db = database()
    latest = dict(db.execute("SELECT * FROM daily ORDER BY day DESC LIMIT 1").fetchone())
    latest["report"] = json.loads(latest["report"])
    latest["history"] = [
        dict(r)
        for r in db.execute("SELECT day,used,free,db,files,backups FROM daily ORDER BY day DESC LIMIT 31")
    ]
    latest["logical_cpus"] = os.cpu_count()
    samples = [
        dict(r) for r in db.execute("SELECT * FROM samples WHERE ts>unixepoch()-2592000 ORDER BY ts")
    ]
    latest["traffic"] = []
    for name, group in [
        ("Todas", samples),
        ("Con carga", [r for r in samples if r["uploads"]]),
        ("Sin carga", [r for r in samples if r["uploads"] == 0]),
        ("Con fotos", [r for r in samples if json.loads(r["detail"]).get("traffic", {}).get("photos")]),
    ]:
        if not group:
            continue
        latest["traffic"].append(
            dict(
                name=name,
                n=len(group),
                start=group[0]["ts"],
                end=group[-1]["ts"],
                mean=sum(x["cores"] for x in group) / len(group),
                peak=max(x["peak"] for x in group),
                p95=percentile([x["cores"] for x in group]),
                api_peak=max(json.loads(x["detail"]).get("api", {}).get("peak", 0) for x in group),
                io=max(json.loads(x["detail"]).get("io_full_10s_max", 0) for x in group),
                cpu=max(x["cpu"] for x in group),
                ram=max(x["ram"] for x in group),
                requests=sum(x["requests"] or 0 for x in group),
                uploads=sum(x["uploads"] or 0 for x in group),
                photos=sum(json.loads(x["detail"]).get("traffic", {}).get("photos", 0) for x in group),
                bad_photos=sum(
                    json.loads(x["detail"]).get("traffic", {}).get("rejected", 0) for x in group
                ),
                errors=sum(x["errors"] or 0 for x in group),
            )
        )
    print(json.dumps(latest))


if __name__ == "__main__":
    import sys

    os.umask(0o077)
    if "--report" not in sys.argv:
        record()
    report()
