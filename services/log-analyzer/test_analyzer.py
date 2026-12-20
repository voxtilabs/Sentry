"""Ensayos sin Docker, cuentas reales, conexión a Internet ni credenciales."""
from argparse import Namespace
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

os.environ.setdefault("SC_PROJECT", "pruebas-locales")

import feed
import gemma
import ingest
import journal
import records
import report


def uid():
    return str(uuid4())


def stamp(delta=0):
    return datetime.fromtimestamp((journal.now() + delta) / 1000, timezone.utc).isoformat()


def flags(**kw):
    args = dict(desde=None, hasta=None, recepcion=False, limite=0, horas=48, ficha=None,
                todos=True, nivel="aviso", codigo=None, version=None, peticion=None, empresa=None, recinto=None)
    return Namespace(**{**args, **kw})


def analysis():
    return dict(hipotesis="Interrupción temporal del envío.", verificar="Comparar con el acuse.", confianza="baja")


class LogTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "test.sqlite3"
        self.db = journal.connect(self.path)
        self.addCleanup(self.db.close)
        self.tenant, self.site, self.round, self.scan = (uid() for _ in range(4))
        self.labels = {self.tenant: "Prueba", self.site: "Portería"}

    def add(self, *events):
        with self.db:
            for e in events:
                journal.store(self.db, e)

    def entries(self, **kw):
        return list(report.select_events(self.db, flags(**kw), self.labels))

    def row(self, **kw):
        return records.database({**dict(src="scan", id=self.scan, tenant=self.tenant, site=self.site,
                                        patrol=self.round, method="nfc", seen=stamp(), at=stamp(-130),
                                        point=1), **kw})

    def api(self, **kw):
        d = dict(event="request_completed", path="/api/guard/patrols/" + self.round + "/scans",
                 method="POST", tenant_id=self.tenant, request_id=uid(), status_code=201,
                 duration_ms=52, tenant_connection_wait_ms=4)
        return records.logrow("api", stamp() + " " + json.dumps({**d, **kw}))

    def ready(self):
        with self.db:
            self.db.execute("UPDATE cases SET due=0")

    def count(self, table):
        return self.db.execute("SELECT count(*) FROM " + table).fetchone()[0]

    def test_realistic_gps_delayed_update(self):
        sequence = [dict(phase="antes", dt=-3.46, precision=26.8, distance=6.6),
                    dict(phase="marca", dt=0, precision=2.3, distance=61.9),
                    dict(phase="despues", dt=10.74, precision=11.9, distance=12.2, arrived=11.50)]
        d = dict(flags=["fuera_de_radio_gps"], radius=30, seen=stamp(), at=stamp(-2447))
        first, last = [self.row(gps=sequence[:i], **d) for i in (2, 3)]
        self.add(first, first)
        self.assertEqual(journal.projection(first)["despues"], "sin_muestra")
        self.add(last)
        with self.db:
            journal.retention(self.db)
        self.assertEqual((self.count("events"), self.count("cases")), (1, 1))
        projection = journal.projection(last)
        self.assertEqual([projection[k] for k in ("antes", "marca", "despues")], ["dentro", "fuera", "dentro"])
        self.assertTrue(gemma.approved(projection))
        self.assertNotIn("61.9", journal.dump(projection))
        item, = self.entries(recinto="porteria", empresa="prueba")
        self.assertEqual(item["datos"]["gps"]["despues"]["llega_s"], 11.5)
        self.assertEqual(item["punto"], 1)
        self.assertEqual(item["ia"], {"estado": "pendiente"})
        self.assertEqual(self.entries(empresa="distinta"), [])

    def test_public_noise_and_server_latency(self):
        self.assertIsNone(self.api(path="/perfil?code=abc", status_code=404))
        self.assertEqual(self.api(tenant_id=None, method="GET", status_code=401,
                                  path="/api/guard/home")["level"], 0)
        self.assertEqual(self.api(status_code=403)["level"], 2)
        self.assertEqual(self.api(status_code=503)["level"], 3)
        self.assertEqual(self.api(status_code=429, method="GET")["level"], 1)
        self.assertEqual(self.api(event="request_aborted")["code"], "conexion_interrumpida")
        self.assertEqual(self.api(duration_ms=4100)["code"], "api_lenta")
        self.assertEqual(self.api(duration_ms=4100, tenant_connection_wait_ms=2500)["code"], "espera_bd")
        self.assertEqual(self.api(path="/api/geo/patrols/" + self.round + "/gps-check")["patrol"], self.round)

    def test_matching_scan_only_same_tenant(self):
        path = "/api/evidence/scans/" + self.scan + "/photos?token=foo"
        trial = self.api(path=path, status_code=413)
        alien = self.api(path=path, tenant_id=uid(), status_code=403)
        guest = self.api(path=path, tenant_id=None, status_code=401)
        different = self.api(path="/guard/patrols/" + uid() + "/scans/" + self.scan + "/gps-context")
        self.add(trial, alien, guest, different)
        self.assertEqual(self.entries(recinto="porteria"), [])
        scan = self.row()
        self.add(scan)
        for e in (trial, scan):
            rows = self.entries(ficha=e["id"][:12])
            self.assertEqual({s["ficha"] for s in rows}, {trial["id"][:12], scan["id"][:12]})
            self.assertTrue(all(s["punto"] == 1 and s["recinto"] == "Portería" for s in rows))
            self.assertNotIn("vinculo", str(rows))
        self.assertEqual(len(self.entries(recinto="Portería")), 2)
        self.assertNotIn(self.scan, str(self.entries()))
        self.assertNotIn("foo", str(self.entries()))

    def test_different_request_same_patrol_gets_context(self):
        t = self.api()
        self.add(t)
        self.assertEqual(self.entries()[0]["recinto"], "sin atribuir")
        self.add(self.row(src="round", id=self.round, point=None, code="en_curso", marked=1))
        self.assertEqual(self.entries(peticion=t["ref"])[0]["recinto"], "Portería")
        self.assertEqual(len(self.entries(ficha=t["id"][:10])), 2)
        with self.assertRaises(SystemExit):
            self.entries(peticion="1 OR 1")
        with self.assertRaises(SystemExit):
            self.entries(ficha="1%")

    def test_no_raw_log_or_private_fields(self):
        secret = "dato-super-privado"
        event = self.row(src="app", version=secret, code=secret, steps=[secret, "envio"], place=secret,
                         detail=secret, android=secret, fatal=True, email=secret)
        log = self.api(path="/api/guard/home?password=" + secret, user=secret, status_code=503,
                       error=secret, body=secret)
        web = records.logrow("web", stamp() + " TypeError: " + secret)
        self.add(event, log, web)
        self.assertNotIn(secret, "\n".join(self.db.iterdump()))
        self.assertEqual(event["level"], 3)
        self.assertEqual(event["code"], "AppError")
        self.assertEqual(event["details"]["pasos"], ["envio"])
        for e in (event, log, web):
            payload = journal.projection(e)
            self.assertTrue(gemma.approved(payload))
            for value in (self.site, self.tenant, self.round, self.scan, secret, "at", "tenant", "patrol"):
                self.assertNotIn(value, payload)
                if len(value) > 12:
                    self.assertNotIn(value, journal.dump(payload))

    def test_diagnostic_steps_and_multiple_signals(self):
        e = self.row(src="app", code="GuardScan.sin_acuse", place="ronda", version="0.3.11",
                     android="API 35", steps=["visible", "lector", "leido", "envio", "sin_acuse"],
                     near_seconds=-4.0, detail="408")
        f = self.row(src="app", id=uid(), code="NfcBridgeError", detail="timeout", near_seconds=20)
        self.add(e, f)
        row, = self.entries(version="0.3.11")
        self.assertTrue(row["punto_temporal"])
        self.assertIn("otro intento", row["lectura"])
        self.assertEqual(row["datos"]["http"], 408)
        self.assertNotIn("nfc_cercano_s", f["details"])
        self.assertEqual(self.count("events"), 2)

    def test_dedupe_occurrence_not_affected_by_model_cache(self):
        first = self.api(status_code=500)
        second = self.api(status_code=500, tenant_id=uid())
        self.add(first, second, first)
        self.assertEqual((self.count("events"), self.count("cases")), (2, 1))
        self.ready()
        def call(key, cases):
            self.assertFalse(self.db.in_transaction)
            self.assertEqual(len(cases), 1)
            self.assertNotIn(self.tenant, journal.dump(cases))
            # La captura puede continuar aunque el proveedor aún no responda.
            other = journal.connect(self.path)
            with other:
                journal.store(other, self.row())
            other.close()
            return {1: analysis()}, "ok", 331
        gemma.tick(self.db, "test", call)
        self.add(first, self.api(status_code=500))
        hits = self.entries(todos=False)
        self.assertEqual(len(hits), 3)
        self.assertTrue(all(s["ia"]["modelo"] == gemma.MODEL for s in hits))
        self.assertEqual(self.count("budget"), 1)

    def test_503_persists_queue_and_does_not_affect_observations(self):
        self.add(self.api(status_code=503))
        self.ready()
        gemma.tick(self.db, "test", lambda *a: ({}, "http_503", None))
        self.add(self.row())
        self.assertEqual(report.health(self.db, journal.now())["ia"], "en espera")
        self.assertEqual(self.entries(todos=False)[0]["ia"]["estado"], "http_503")
        later = journal.connect(self.path)
        self.addCleanup(later.close)
        gemma.tick(later, "test", lambda *a: self.fail("No respetó la pausa después del reinicio"))
        with patch.object(gemma, "now", return_value=journal.now() + 601000):
            gemma.tick(later, "test", lambda *a: ({1: analysis()}, "ok", 100))
        self.assertEqual(self.count("budget"), 2)
        self.assertEqual(self.entries(todos=False)[0]["ia"]["confianza"], "baja")
        self.assertEqual(self.count("events"), 2)

    def test_quota_is_persistent(self):
        self.add(self.api(status_code=500))
        self.ready()
        t = journal.now()
        with self.db:
            self.db.executemany("INSERT INTO budget(at) VALUES(?)",
                                [(t - 110000 * n,) for n in range(1, gemma.LIMIT_PER_DAY + 1)])
        gemma.tick(self.db, "test", lambda *a: self.fail("Sobrepasó el tope"))
        self.assertEqual(report.health(self.db, t)["ia"], "cuota local")
        self.assertEqual(self.entries()[0]["ia"]["estado"], "pendiente")

    def test_backlog_keeps_only_unanswered_cases(self):
        self.add(*(self.api(status_code=c) for c in (500, 501, 502, 503, 504, 505)))
        self.ready()
        def partial(_, cases):
            self.assertEqual(len(cases), gemma.MAX_GROUPS)
            return {1: analysis(), 3: analysis()}, "incompleta", None
        gemma.tick(self.db, "test", partial)
        self.assertEqual(report.health(self.db, journal.now())["patrones"], dict(total=6, listos=2, pendientes=4))
        self.assertEqual(len([i for i in self.entries() if i["ia"].get("estado") == "incompleta"]), 2)


    def test_late_scan_classification(self):
        for code in records.LATE:
            e = self.row(src="late", code=code, minutes=1)
            self.assertEqual(e["details"]["clase"], code)
            self.assertTrue(gemma.approved(journal.projection(e)))

    def test_older_device_clock_and_received_time(self):
        self.add(self.row(at=stamp(-2 * journal.DAY), seen=stamp(-1000)))
        self.assertEqual(self.entries(horas=1), [])
        self.assertEqual(len(self.entries(horas=1, recepcion=True)), 1)
        self.add(self.row(at=stamp(journal.DAY)))
        item, = self.entries()
        self.assertTrue(item["datos"]["reloj_incierto"])
        self.assertEqual(item["hora"], item["recibido"])
        self.assertEqual(report.date("2026-12-19 22:26:51.241"), report.date("2026-12-20T01:26:51.241+00:00"))

    def test_retention_favors_signals_and_removes_orphans(self):
        self.add(self.row(seen=stamp(-journal.KEEP - 10)), self.row(seen=stamp(120000)))
        self.assertEqual(self.count("events"), 0)
        self.add(*(self.api(status_code=c) for c in (500, 501, 200, 200)))
        with self.db, patch.object(journal, "LIMIT", 2):
            journal.retention(self.db)
        self.assertEqual(self.count("events"), 2)
        self.assertTrue(all(i["nivel"] == "critico" for i in self.entries()))
        with self.db, patch.object(journal, "now", return_value=journal.now() + journal.KEEP + 5000):
            journal.retention(self.db)
        self.assertEqual((self.count("events"), self.count("cases")), (0, 0))

    def test_projections_extra_fields_and_commands(self):
        data = journal.projection(self.api(status_code=500))
        self.assertTrue(gemma.approved(data))
        for field in ("tenant", "sitio", "operacion", "version_app", "sqlstate", "observaciones",
                      "email", "ref", "nombre", "longitude", "peticion", "foto", "pasos", "metodo"):
            d = {**data, field: "dato arbitrario"}
            self.assertFalse(gemma.approved(d))
            with self.assertRaises(ValueError):
                gemma.request("no-key", [d])
        text = json.dumps([dict(id=1, **analysis())])
        self.assertEqual(gemma.parse("~~~json" + text + "~~~", 1), {1: analysis()})
        for field in ("https://example.org", "correo@correo.invalid", "12345678912", "<script>", "A\nB\nC\nD"):
            r = dict(id=1, **analysis())
            r["hipotesis"] = field
            self.assertEqual(gemma.parse(json.dumps([r]), 1), {})
        self.assertEqual(gemma.parse("texto", 1), {})
        self.assertEqual(gemma.parse(json.dumps([dict(id=True, **analysis())]), 1), {})
        self.assertEqual(gemma.parse(json.dumps([dict(id=1, **analysis())] * 2), 1), {})

    def test_database_report_is_read_only(self):
        self.add(self.row())
        db = journal.connect(self.path, readonly=True)
        self.addCleanup(db.close)
        self.assertEqual(len(list(report.select_events(db, flags(), self.labels))), 1)
        with self.assertRaises(sqlite3.OperationalError):
            db.execute("DELETE FROM events")

    def test_log_parser_stays_alive_and_bounds_clock(self):
        with self.db:
            for raw in (b"oops", b"api notime", b"db [1]", b"db []", b"db not-json", b"control null"):
                ingest.record(self.db, raw)
            ingest.record(self.db, b"api " + stamp().encode() + b' {"event":"request_completed","path":"/api/guard/home","status_code":503}')
        self.assertTrue(journal.state(self.db, "lineas_invalidas")[1]["total"] > 0)
        self.assertEqual(self.count("events"), 1)

    def test_inspect_absent_health_is_not_downtime(self):
        class Pipe:
            def __init__(self):
                self.rows = []

            def sendall(self, data):
                self.rows.append(json.loads(data.decode().split(" ", 1)[1]))
                ingest.record(self_outer.db, data)

        class Docker:
            stderr = b""
            stdout = ("\n".join("/" + feed.container(s) + "|running|" + stamp() + "|0|false|none|id" + s
                                for s in feed.SERVICES)).encode()

        self_outer = self
        conn = Pipe()
        with self.db, patch.object(feed.subprocess, "run", return_value=Docker()) as docker:
            feed.inspect(conn)
            self.assertIn('index .State "Health"', docker.call_args[0][0][5])
        self.assertEqual(self.entries(todos=False), [])
        self.assertEqual(journal.state(self.db, "container_web")[1]["salud"], "none")
        Docker.stdout = b""
        Docker.stderr = ("Error: No such container: " + feed.container("api")).encode()
        with self.db, patch.object(feed.subprocess, "run", return_value=Docker()):
            feed.inspect(conn)
        self.assertEqual(journal.state(self.db, "container_web")[1]["estado"], "running")
        self.assertEqual(journal.state(self.db, "container_api")[1]["estado"], "missing")
        self.assertEqual(len(self.entries(codigo="inspeccion_inconclusa")), 3)

    def test_oom_is_one_incident_but_recovery_is_context(self):
        payload = dict(source="web", state="status", values=["exited", stamp(), "0", "true", "none", "web"])
        with self.db:
            journal.control(self.db, payload)
            journal.control(self.db, payload)
            journal.control(self.db, {**payload, "values": ["running", stamp(), "0", "false", "healthy", "other"]})
        self.assertEqual(self.count("events"), 2)
        hit, = self.entries(todos=False)
        self.assertEqual(hit["evento"], "contenedor_sin_memoria")
        self.assertEqual(hit["nivel"], "critico")


    def test_product_radius_reads_a_valid_value_or_marks_unknown(self):
        for value, expected in ((b"50\n", 50), (b"", None), (b"12;echo", None), (b"0", None)):
            with patch.object(feed.subprocess, "run") as docker:
                docker.return_value.returncode = 0
                docker.return_value.stdout = value
                self.assertEqual(feed.product_radius(), expected)
                self.assertEqual(docker.call_args[0][0][2:4], ["--user", "node"])
        with patch.object(feed.subprocess, "run", side_effect=OSError("sin API")):
            self.assertIsNone(feed.product_radius())

    def test_google_endpoint_and_payload(self):
        case = journal.projection(self.api(status_code=500))
        with patch.object(gemma.http.client, "HTTPSConnection") as https:
            client = https.return_value
            reply = client.getresponse.return_value
            reply.status = 503
            reply.read.return_value = b"high demand"
            self.assertEqual(gemma.request("only-test-key", [case]), ({}, "http_503_capacidad", None))
            self.assertEqual(https.call_args[0][0], "generativelanguage.googleapis.com")
            verb, path, data, headers = client.request.call_args[0]
            self.assertEqual(verb, "POST")
            self.assertEqual(path, "/v1beta/models/gemma-4-31b-it:generateContent")
            self.assertEqual(headers["x-goog-api-key"], "only-test-key")
            self.assertNotIn(b"only-test-key", data)
            self.assertNotIn(self.tenant.encode(), data)
            self.assertNotIn(self.round.encode(), data)
            client.close.assert_called_once()
            reply.status = 200
            parts = [{"thought": True, "text": "ignore [1]"}, {"text": json.dumps([dict(id=1, **analysis())])}]
            reply.read.return_value = json.dumps({"candidates": [{"content": {"parts": parts}}],
                                                  "usageMetadata": {"totalTokenCount": 50}}).encode()
            self.assertEqual(gemma.request("test", [case]), ({1: analysis()}, "ok", 50))

    def test_multiple_transient_errors_back_off_until_success(self):
        self.add(self.api(status_code=500))
        self.ready()
        when = journal.now()
        for delay in (60, 120, 240, 480):
            with patch.object(gemma, "now", return_value=when):
                gemma.tick(self.db, "fake", lambda *a: ({}, "http_503_capacidad", None))
            _, latest = journal.state(self.db, "gemma")
            self.assertEqual(latest["pausa"], when + delay * 1000)
            when += delay * 1000 + 1
        with patch.object(gemma, "now", return_value=when):
            gemma.tick(self.db, "fake", lambda *a: ({1: analysis()}, "ok", 12))
        self.assertEqual(journal.state(self.db, "gemma")[1]["fallos_seguidos"], 0)


    def test_slow_provider_does_not_hold_the_capture(self):
        self.add(*(self.api(status_code=n) for n in range(500, 509)))
        self.ready()
        def slow(key, cases):
            self.assertEqual(report.health(self.db, journal.now() + 170000)["ia"], "procesando")
            self.assertFalse(self.db.in_transaction)
            raise TimeoutError
        gemma.tick(self.db, "fake", slow)
        self.assertEqual(journal.state(self.db, "gemma")[1]["resultado"], "tiempo_agotado")
        with patch.object(gemma, "now", return_value=journal.now() + 70001):
            gemma.tick(self.db, "fake", lambda k, d: ({i+1: analysis() for i in range(len(d))}, "ok", 182))
        self.assertEqual(journal.state(self.db, "gemma")[1]["enviados"], 2)


    def test_summary_groups_by_scope_and_pattern_and_keeps_example(self):
        other = uid()
        self.labels[other] = self.labels[self.site]  # Los nombres pueden ser iguales en dos recintos.
        a = self.row(src="app", id=uid(), code="NfcBridgeError", detail="timeout", at=stamp(-6000))
        b = self.row(src="app", id=uid(), code="NfcBridgeError", detail="timeout", at=stamp(-1000))
        c = self.row(src="app", id=uid(), site=other, code="NfcBridgeError", detail="timeout")
        self.add(a, a, b, c, self.row(), self.api(status_code=500))
        groups = report.summarize(self.db, flags(todos=False), self.labels)
        self.assertEqual([r["cantidad"] for r in groups], [1, 2, 1])
        self.assertEqual(groups[0]["nivel"], "critico")
        self.assertEqual(groups[1]["ficha"], b["id"][:12])
        self.assertLess(groups[1]["primera"], groups[1]["ultima"])
        self.assertNotIn("_key", str(groups))
        self.assertNotIn(self.tenant, str(groups))


    def test_only_the_retry_of_the_matching_scan_is_attributed(self):
        row = dict(src="app", code="GuardScan.sin_acuse", wait_tenths=40, repeat="duplicado",
                   receipt_delta=-2.052, steps=["lector", "leido", "envio", "sin_acuse"])
        missing = self.row(**row)
        valid = self.row(**row, near_seconds=-4)
        self.assertNotIn("reenvio_marca", missing["details"])
        self.assertNotIn("recepcion_menos_aviso_s", missing["details"])
        self.assertEqual(valid["details"]["espera_envio_decimas"], 40)
        self.assertEqual(valid["details"]["recepcion_menos_aviso_s"], -2.052)
        small = journal.projection(valid)
        self.assertTrue(gemma.approved(small))
        self.assertEqual(small["reenvio_marca"], "duplicado")
        self.assertNotIn("recepcion_menos_aviso_s", small)
        self.assertNotIn("espera_envio_decimas", small)
        self.add(valid)
        self.assertIn("ya tenía", self.entries()[0]["lectura"])

    def test_duplicate_is_context_and_has_the_point_of_the_scan(self):
        self.add(self.row(), self.row(src="sync", id=uid(), attempts=2, code="duplicado", detail="scan"))
        self.assertEqual(self.entries(todos=False), [])
        synced, = self.entries(codigo="sync_duplicado")
        self.assertEqual(synced["punto"], 1)
        self.assertFalse(synced["punto_temporal"])
        self.assertEqual(synced["datos"]["intentos"], 2)
        self.assertIn("reenvío", synced["lectura"])

    def test_independent_gps_readout_during_provider_outage(self):
        a = dict(phase="antes", dt=-3.46, distance=6.6)
        m = dict(phase="marca", dt=0, distance=61.9)
        b = dict(phase="despues", dt=10.74, distance=12.2)
        cases = [([a, m, b], "Las dos posiciones vecinas están dentro"),
                 ([a, m], "Falta la muestra posterior"),
                 ([m, b], "Falta la muestra anterior"),
                 ([m], "Faltan las dos muestras"),
                 ([dict(a, distance=55), m, dict(b, distance=54)], "Las dos posiciones vecinas están fuera"),
                 ([dict(a, distance=72), m, b], "Solo la posición posterior está dentro"),
                 ([a, m, dict(b, distance=60)], "Solo la posición anterior está dentro"),
                 ([dict(a, dt=0), m, b], "Falta la muestra anterior"),
                 ([dict(a, distance=30), m, b], "en el límite")]
        for samples, expected in cases:
            with self.subTest(expected=expected):
                self.add(self.row(flags=["fuera_de_radio_gps"], radius=30, gps=samples))
                item, = self.entries()
                self.assertEqual(item["ia"]["estado"], "pendiente")
                self.assertIn(expected, item["lectura"])
                self.assertEqual(item["evento"], "fuera_de_radio_gps")
                self.assertNotIn("confirmado", item["lectura"])
        self.add(self.row(flags=["fuera_de_radio_gps"], gps=[a, m, b]))
        self.assertIn("radio de referencia", self.entries()[0]["lectura"])

    def test_summary_reports_the_example_separately_from_hypothesis(self):
        self.add(self.row(flags=["sin_fix_gps"]))
        self.ready()
        gemma.tick(self.db, "test", lambda *a: ({}, "http_503_capacidad", None))
        summary, = report.summarize(self.db, flags(), self.labels)
        self.assertIn("Se aceptó la marca", summary["lectura"])
        self.assertEqual(summary["ia"]["estado"], "http_503_capacidad")
        with patch("builtins.print") as prints:
            report.print_note(summary)
        self.assertIn("capacidad de Google", str(prints.call_args_list))
