"""Retrasa el respaldo si se está patrullando o existe presión de E/S."""

from pathlib import Path
import time
from monitor import sql


def clear():
    pressure = float(Path("/proc/pressure/io").read_text().splitlines()[1].split()[1].split("=")[1])
    return (
        pressure < 5
        and sql(
            """SELECT count(*) FROM patrols p WHERE status IN ('en_curso','pausada')
     AND (started_at>now()-interval '2 hours' OR EXISTS (
      SELECT 1 FROM scans s WHERE s.patrol_id=p.id AND scanned_at_server>now()-interval '20 minutes'));"""
        ).strip()
        == "0"
    )


if __name__ == "__main__":
    for _ in range(36):
        if clear():
            break
        time.sleep(300)
    else:
        raise SystemExit("Sin ventana segura de copia en tres horas")
