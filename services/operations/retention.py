"""Prueba sobre la restauración. Solo autoriza los mismos objetos tras verificar Drive."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import time
import uuid

from monitor import APP, FILES, STATE, run

REMOTE = "duplicati-drive"
PROD = APP + "-postgres-1"
EXPIRED = """p.status IN ('completada','incompleta','vencida')
 AND COALESCE(p.closed_at, CASE WHEN p.status='vencida' THEN p.scheduled_end_at END)<now()-interval '90 days'
 AND p.created_at<now()-interval '90 days'
 AND NOT EXISTS (SELECT FROM scan_photos sp WHERE sp.patrol_id=p.id AND sp.created_at>=now()-interval '90 days')"""
PENDING = STATE / "retention.pending"
HOLD = Path("/etc/sentrycore-ops/retention.hold")


def check_hold(root):
    try:
        raw = HOLD.read_bytes()
    except FileNotFoundError:
        return None
    record = json.loads(raw)
    relative = Path(record["file"])
    f = root / relative
    if (
        relative.is_absolute()
        or f.resolve() != f
        or not f.is_relative_to(root)
        or not f.is_file()
        or not record["size"] > 0
        or f.stat().st_size != record["size"]
    ):
        raise RuntimeError("Retención suspendida. Falta recuperar la evidencia original.")
    with f.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != record["digest"]:
            raise RuntimeError("Retención suspendida. La evidencia recuperada no coincide.")
    return hashlib.sha256(raw).hexdigest()


def query(container, stmt):
    result = run(
        "docker",
        "exec",
        "-i",
        container,
        "psql",
        "-XqAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "voxia",
        "voxia",
        data="SET lock_timeout='2s'; SET statement_timeout='25s';\n" + stmt,
        timeout=35,
    )
    return [json.loads(l) for l in result.splitlines() if l]


def ids(row):
    return str(uuid.UUID(row["tenant"])), str(uuid.UUID(row["id"]))


def files_for(root, row):
    folder = root.joinpath(*ids(row))
    if not folder.resolve().is_relative_to(root.resolve()) or folder.resolve() != folder:
        raise ValueError("Ruta ajena al volumen")
    result = {}
    for f in folder.glob("*"):
        if (
            f.is_symlink()
            or not f.is_file()
            or not re.fullmatch(
                r"(?:[0-9a-f]{64}\.jpg|informe-ronda(?:-v[0-9]+)?(?:-anexo)?\.pdf)", f.name
            )
        ):
            raise ValueError("Archivo inesperado. Revisar antes de purgar")
        with f.open("rb") as stream:
            result[f.name] = hashlib.file_digest(stream, "sha256").hexdigest()
    return result


def eligible(container):
    return query(
        container,
        f"""SELECT json_build_object('tenant',p.tenant_id,'id',p.id,
      'photos',(select count(*) from scan_photos sp where sp.patrol_id=p.id))
      FROM patrols p WHERE {EXPIRED} ORDER BY p.created_at LIMIT 200;""",
    )


def remove_files(root, row):
    folder = root.joinpath(*ids(row))
    current = files_for(root, row)
    for name, digest in current.items():
        if row["files"].get(name) != digest:
            raise RuntimeError("Evidencia cambió. Revisar")
    for name in current:
        (folder / name).unlink()
    if folder.exists():
        folder.rmdir()


def delete(container, root, row):
    tenant, pid = ids(row)
    if files_for(root, row) != row["files"]:
        raise RuntimeError("Falta una copia actualizada")
    if row["photos"] > sum(k.endswith(".jpg") for k in row["files"]):
        raise RuntimeError("Foto fuera del directorio previsto")
    if container == PROD:
        PENDING.write_text(json.dumps(row))
    result = query(
        container,
        f"""BEGIN;
        DELETE FROM patrols p WHERE p.tenant_id='{tenant}' AND p.id='{pid}' AND {EXPIRED}
         AND (SELECT count(*) FROM scan_photos WHERE patrol_id=p.id)={int(row['photos'])}
        RETURNING 1;
        COMMIT;""",
    )
    if result == [1]:
        remove_files(root, row)
    if container == PROD:
        PENDING.unlink()
    return len(result)


def test(container, folder, snapshot):
    if not re.fullmatch(r"sc-verificar-[A-Za-z0-9]{6}", container):
        raise ValueError("Se requiere el PostgreSQL de restauración aislado")
    if folder not in (
        Path("/dev/shm") / ("sc-restore." + container[-6:]),
        STATE / ("restore." + container[-6:]),
    ):
        raise ValueError("Se requiere el volumen de restauración")
    root = folder / FILES.relative_to("/")
    hold = check_hold(root) if os.environ.get("SC_VERIFIED_SOURCE") == REMOTE else None
    rows = eligible(container)
    before = query(container, "SELECT count(*) FROM field_events;SELECT count(*) FROM event_photos;")
    for row in rows:
        row["files"] = files_for(root, row)
        if delete(container, root, row) != 1:
            raise RuntimeError("Falló el ensayo de caducidad")
    if query(container, "SELECT count(*) FROM field_events;SELECT count(*) FROM event_photos;") != before:
        raise RuntimeError("Cambió el libro de novedades")
    print(
        "Ensayo aislado de retención",
        len(rows),
        "rondas y",
        sum(len(r["files"]) for r in rows),
        "archivos",
    )
    if os.environ.get("SC_VERIFIED_SOURCE") == REMOTE:
        (STATE / "retention.json").write_text(json.dumps(dict(snapshot=snapshot, rows=rows, hold=hold)))


def apply():
    if os.environ.get("SC_VERIFIED_SOURCE") != REMOTE:
        raise RuntimeError("Solo tras restauración desde Drive")
    ok = STATE / "drive.ok"
    plan = json.loads((STATE / "retention.json").read_text())
    if not 0 <= time.time() - ok.stat().st_mtime < 1800 or ok.read_text().strip() != plan["snapshot"]:
        raise RuntimeError("Copia sin verificar o desactualizada")
    transport = STATE / "transport.ok"
    if (
        transport.read_text().strip() != plan["snapshot"]
        or not 0 <= time.time() - transport.stat().st_mtime < 1800
    ):
        raise RuntimeError("Drive sin cotejo reciente")
    if check_hold(FILES) != plan.get("hold"):
        raise RuntimeError("La condición de retención cambió desde la restauración.")
    if PENDING.exists():
        row = json.loads(PENDING.read_text())
        _, pid = ids(row)
        if not query(PROD, f"SELECT 1 FROM patrols WHERE id='{pid}';"):
            remove_files(FILES, row)
        PENDING.unlink()
    total = sum(delete(PROD, FILES, row) for row in plan["rows"])
    print("Retención de 90 días aplicada", total)
    (STATE / "retention.json").unlink()


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--test", nargs=3)
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.test:
        test(args.test[0], Path(args.test[1]), args.test[2])
    else:
        apply()
