"""Receptor de eventos. Solo acepta la fuente local por el socket de systemd."""
import json
import os
from pathlib import Path
import selectors
import socket
import struct
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from journal import DB, connect, control, now, retention, state, store
from records import database, logrow
import storage


def record(conn, line):
    try:
        prefix, raw = line.decode("utf8", "replace").split(" ", 1)
        if prefix == "control":
            control(conn, json.loads(raw))
        elif prefix == "redis":
            store(conn, storage.capture(conn, raw, now()))
        elif prefix == "db":
            d = json.loads(raw)
            if d.get("src") != "scope":
                store(conn, database(d))
        elif prefix in ("web", "api"):
            row = logrow(prefix, raw)
            if row:
                store(conn, row)
        else:
            raise ValueError
    except (ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError, OverflowError):
        _, prior = state(conn, "lineas_invalidas")
        state(conn, "lineas_invalidas", {"total": prior.get("total", 0) + 1})


def run(server, db):
    mux = selectors.DefaultSelector()
    mux.register(server, selectors.EVENT_READ)
    maintenance = 0
    while True:
        for key, _ in mux.select(3):
            client = key.fileobj
            if client is server:
                peer, _ = server.accept()
                _, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                if uid != 0 or len(mux.get_map()) > 10:
                    peer.close()
                else:
                    mux.register(peer, selectors.EVENT_READ, bytearray())
                continue
            try:
                block = client.recv(65536)
            except ConnectionError:
                block = b""
            if not block or len(key.data) > 32768:
                mux.unregister(client)
                client.close()
                continue
            buf = key.data
            buf.extend(block)
            lines = buf.split(b"\n")
            buf[:] = lines.pop()
            with db:
                for line in lines:
                    record(db, line)
        if maintenance <= time.monotonic():
            with db:
                retention(db)
                state(db, "ingest", {"version": 1})
            maintenance = time.monotonic() + 60


if __name__ == "__main__":
    if os.getenv("LISTEN_FDS") != "1" or int(os.getenv("LISTEN_PID", 0)) != os.getpid():
        sys.exit("Se requiere el socket local de systemd.")
    os.umask(0o077)
    run(socket.socket(fileno=3), connect(DB))
