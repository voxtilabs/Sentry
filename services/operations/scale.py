"""Escala por cantidad total de recintos. No identifica guardias ni empresas."""

import datetime as dt
import json
import os
from pathlib import Path
import time

CONF = Path("/etc/sentrycore-ops")

GB = 10**9


def report(db, now, mem_total):
    row = db.execute("SELECT * FROM daily ORDER BY day DESC LIMIT 1").fetchone()
    if not row:
        return {}
    keys = set(json.loads((CONF / "reference.json").read_text()))
    raw = [r for r in json.loads(row["report"]) if r["site_id"] in keys]
    monthly = [r for r in raw if r["period"] == "30d" and r["rounds"] > 0]
    if not monthly:
        return {}
    data = db.execute(
        "SELECT ts,free,ram,disk,cpu,cores,rss,peak,requests,api,uploads,errors,p95,json_extract(detail,'$.traffic.photos') AS photos FROM samples WHERE ts>=? ORDER BY ts",
        (now - 30 * 86400,),
    ).fetchall()
    if not data:
        return {}
    last = data[-1]
    free = last["free"] / GB
    usable = free / (1 - last["disk"] / 100) if last["disk"] < 100 else 0
    total = sum(r["total"] for r in monthly) / GB
    counts = sum(r["rounds"] for r in monthly)
    photos = [r for r in data if r["photos"]]
    info = dict(
        day=row["day"],
        ts=now,
        n=len(monthly),
        rounds=counts,
        per_month=total / len(monthly),
        highest=max(r["total"] for r in monthly) / GB,
        held=sum(r["total"] for r in raw if r["period"] != "30d") / GB,
        free=free,
        margin=free - 0.2 * usable,
        used=last["disk"],
        cpus=os.cpu_count(),
        cpu=last["cpu"],
        ram=last["ram"],
        ram_gb=mem_total / GB,
        peak=max(r["peak"] for r in data),
        mean=sum(r["cores"] for r in data) / len(data),
        p95=sorted(r["cores"] for r in data)[(95 * len(data) - 1) // 100],
        sample_count=len(data),
        with_photos=len(photos),
        photo_peak=max([r["peak"] for r in photos], default=None),
        max_rss=max(r["rss"] for r in data) / GB,
        ram_container=last["rss"] / GB,
        origin=data[0]["ts"],
        window=now - data[0]["ts"],
    )
    info["capacity"] = max(
        0, int(min(info["margin"], (info["margin"] + info["held"]) / 2) / (info["per_month"] * 3))
    )
    info["observed_days"] = 0
    history = db.execute("SELECT * FROM daily ORDER BY day DESC LIMIT 31").fetchall()
    if len(history) >= 8:
        oldest = history[-1]
        days = (dt.date.fromisoformat(row["day"]) - dt.date.fromisoformat(oldest["day"])).days
        if days:
            info.update(observed_days=days, net=(row["used"] - oldest["used"]) / GB / days)
    demand = Path("/var/lib/sentrycore-ops/demand.json")
    if demand.is_file() and now - demand.stat().st_mtime < 3 * 3600:
        info["demand"] = json.loads(demand.read_text())
    # Una instancia de API. Presupuesto prudente de 0,70 CPU, no los 32 hilos del host.
    costs = []
    for prev, sample in zip(data, data[1:]):
        duration = sample["ts"] - prev["ts"]
        if (
            50 <= duration <= 75
            and (sample["requests"] or 0) >= 10
            and sample["api"]
            and sample["uploads"]
            and not sample["errors"]
            and (sample["p95"] or 0) < 1500
        ):
            costs.append(sample["api"] * duration / sample["requests"])
    if len(costs) >= 5:
        info["budget_rps"] = 0.70 / sorted(costs)[(95 * len(costs) - 1) // 100]
        info["windows"] = len(costs)
    return info


def publish(db, feed):
    mem_total = int(Path("/proc/meminfo").read_text().splitlines()[0].split()[1]) * 1024
    metrics = report(db, int(time.time()), mem_total)
    path = feed / "scale.tmp"
    path.write_text(json.dumps(metrics))
    path.chmod(0o644)
    path.replace(feed / "scale.json")
