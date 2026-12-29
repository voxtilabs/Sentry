"""Compara el inventario de la base restaurada con el volumen recuperado."""

import hashlib
import json
from pathlib import Path
import sys

EXCEPTION = Path("/etc/sentrycore-ops/known-empty-photo.json")


def audit(root, rows, exception=EXCEPTION):
    root = root.resolve(strict=True)
    try:
        known = json.loads(exception.read_text())
    except FileNotFoundError:
        known = None
    count = invalid = accepted = 0
    for line in rows:
        relative, size, digest = line.rstrip("\n").split("|")
        count += 1
        f = root / relative
        if (
            not Path(relative).is_absolute()
            and f.is_relative_to(root)
            and f.resolve() == f
            and f.is_file()
        ):
            actual = f.stat().st_size
            if actual == int(size) and actual > 0:
                with f.open("rb") as stream:
                    if hashlib.file_digest(stream, "sha256").hexdigest() == digest:
                        continue
            if (
                not accepted
                and actual == 0
                and int(size) > 0
                and known == {"file": relative, "size": int(size), "digest": digest}
            ):
                accepted += 1
                continue
        invalid += 1
    return count, accepted, invalid


if __name__ == "__main__":
    total, historical, errors = audit(Path(sys.argv[1]), sys.stdin)
    print(
        "Fotos revisadas",
        total,
        "· vacía conocida",
        historical,
        "· diferencias nuevas",
        errors,
        flush=True,
    )
    if errors:
        raise SystemExit("Diferencias nuevas al verificar las fotos")
