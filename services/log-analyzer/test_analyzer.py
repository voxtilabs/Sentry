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
        status = report.health(self.db, journal.now())
        self.assertEqual(status["patrones"], {"total": 1, "listos": 1, "pendientes": 0})
        self.assertEqual(status["senales"], {"total": 3, "con_hipotesis": 3, "pendientes": 0})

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
        retry = t - 110000 * gemma.LIMIT_PER_DAY + journal.DAY
        self.assertEqual(report.health(self.db, t)["fuentes"]["gemma"]["reintentar_desde"], report.local(retry))
        with self.db:
            journal.state(self.db, "gemma", {"limite": gemma.LIMIT_PER_DAY, "pausa": retry + 10000})
        self.assertEqual(report.health(self.db, t)["fuentes"]["gemma"]["reintentar_desde"],
                         report.local(retry + 10000))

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

        class HealthyDisk:
            f_frsize = 4096
            f_blocks = 100_000
            f_bfree = 60_000
            f_bavail = 55_000

        self_outer = self
        conn = Pipe()
        with self.db, patch.object(feed.os, "statvfs", return_value=HealthyDisk()), \
                patch.object(feed.subprocess, "run", return_value=Docker()) as docker:
            feed.inspect(conn)
            self.assertIn('index .State "Health"', docker.call_args[0][0][5])
        self.assertEqual(self.entries(todos=False), [])
        self.assertEqual(journal.state(self.db, "container_web")[1]["salud"], "none")
        Docker.stdout = b""
        Docker.stderr = ("Error: No such container: " + feed.container("api")).encode()
        with self.db, patch.object(feed.os, "statvfs", return_value=HealthyDisk()), \
                patch.object(feed.subprocess, "run", return_value=Docker()):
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

    def test_token_limit_preserves_only_complete_and_valid_replies(self):
        cases = [journal.projection(self.api(status_code=s)) for s in (500, 501, 502, 503)]
        valid = json.dumps(dict(id=1, **analysis()))
        invalid = json.dumps(dict(id=2, **{**analysis(), "verificar": "https://invalid.example"}))
        cut = "[" + valid + ", " + invalid + ', {"id":3,"hipotesis":"sin completar'
        def answer(reason, text):
            with patch.object(gemma.http.client, "HTTPSConnection") as client:
                reply = client.return_value.getresponse.return_value
                reply.status = 200
                parts = [{"thought": True, "text": "[" + valid + "]"}, {"text": text}]
                reply.read.return_value = json.dumps(dict(
                    candidates=[dict(finishReason=reason, content=dict(parts=parts))],
                    usageMetadata={"totalTokenCount": 2120})).encode()
                return gemma.request("test", cases)
        self.assertEqual(answer("MAX_TOKENS", cut), ({1: analysis()}, "limite_salida", 2120))
        self.assertEqual(answer("STOP", cut), ({}, "incompleta", 2120))
        self.assertEqual(answer("SAFETY", "[" + valid + "]"), ({}, "respuesta_interrumpida", 2120))
        self.assertEqual(answer("MAX_TOKENS", "[" + valid + "," + valid + ",")[0], {})
        self.assertEqual(answer("MAX_TOKENS", '[{"anidado":' + valid)[0], {})
        self.assertEqual(answer("MAX_TOKENS", "texto " + cut)[0], {})
        self.assertEqual(answer("STOP", '[{"id":2,' + valid[1:] + ']')[0], {})

    def test_incomplete_generation_halves_the_next_batch_and_retains_cooldown(self):
        self.add(*(self.api(status_code=s) for s in range(500, 516)))
        self.ready()
        t = journal.now()
        sizes = []
        def call(key, cases):
            sizes.append(len(cases))
            if len(sizes) <= 2:
                return {}, "incompleta" if len(sizes) == 1 else "limite_salida", 2120
            return {n+1: analysis() for n in range(len(cases))}, "ok", 150
        for dt in [0, 30000, 60001, 120001, 180002, 240003]:
            with patch.object(gemma, "now", return_value=t + dt):
                gemma.tick(self.db, "test", call)
        self.assertEqual(sizes, [4, 2, 1, 4])
        self.assertEqual(self.count("budget"), 4)
        self.assertEqual(report.health(self.db, journal.now())["patrones"]["listos"], 5)

    def test_refresh_retry_recovered_only_trusts_authenticated_source(self):
        nested = json.dumps(dict(event="guard_refresh_recovered", tenant_id=self.tenant))
        head = stamp() + " "
        line = head + json.dumps(dict(context="AuthService", message=nested, tenant_id=None))
        valid = records.logrow("api", line)
        self.assertEqual(valid["tenant"], self.tenant)
        self.add({**valid, "tenant": ""}, valid, valid)
        entry, = self.entries(empresa="Prueba")
        self.assertIn("recuperó la sesión", entry["lectura"])
        self.assertEqual(entry["recinto"], "sin atribuir")
        self.assertNotIn(self.tenant, journal.dump(journal.projection(valid)))
        other = records.logrow("api", head + json.dumps(dict(context="Otro", message=nested)))
        self.assertEqual(other["tenant"], "")
        first = uid()
        explicit = records.logrow("api", head + json.dumps(dict(context="AuthService", tenant_id=first,
                                                               message=nested)))
        self.assertEqual(explicit["tenant"], first)

    def test_distant_fixes_explain_gaps_but_do_not_count_as_in_range(self):
        gps = [dict(phase="marca", dt=0, distance=598.2), dict(phase="antes_distante", dt=-46.91, distance=21.8),
               dict(phase="despues", dt=4.24, distance=10.4)]
        row = self.row(flags=["fuera_de_radio_gps"], gps=gps, radius=50)
        self.add(row)
        self.assertEqual(journal.projection(row)["antes"], "sin_muestra")
        self.assertNotIn("46.91", journal.dump(journal.projection(row)))
        item, = self.entries()
        self.assertIn("46,91 s", item["lectura"])
        self.assertNotIn("salto aislado", item["lectura"])
        self.assertNotIn("antes", item["datos"]["gps"])
        gps[1] = dict(phase="antes", dt=-9.8, distance=26)
        self.add(self.row(flags=["fuera_de_radio_gps"], gps=gps, radius=50))
        fixed, = self.entries()
        self.assertNotIn("antes_distante", fixed["datos"]["gps"])
        self.assertIn("salto aislado", fixed["lectura"])

    def test_local_explanation_for_every_supported_signal_without_google(self):
        for code in gemma.MODEL_CODES:
            event = {"datos": {}, "evento": code, "nivel": "revisar", "origen": "api"}
            self.assertTrue(report.describe(event), code)
        self.assertEqual(report.describe({"evento": "http_ok", "datos": {}, "nivel": "contexto"}), "")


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

    def test_counters_drop_resets_and_replaced_containers(self):
        old = {"io_host_ms": ("", 12345), "cpu_api_ms": ("foo", 900), "io_postgres_ms": ("p", 8)}
        new = {"io_host_ms": ("", 62345), "cpu_api_ms": ("bar", 9001), "io_postgres_ms": ("p", 0)}
        self.assertEqual(feed.pressure.delta(old, new, 5000), {"io_host_ms": 50})
        self.assertEqual(feed.pressure.delta(old, new, 60000), {})
        with patch.object(Path, "read_bytes", return_value=b"some avg10=0.10 total=120\nfull total=11\n"):
            values = feed.pressure.totals(dict(api="a"*64, postgres="../../otro"))
        self.assertEqual(len(values), 6)
        self.assertEqual(values["io_api_ms"], ("a"*64, 120))

    def test_statistics_are_fixed_and_readonly(self):
        probe = feed.pressure
        self.assertIn(b"default_transaction_read_only = on", probe.INIT)
        self.assertIn(b"usename=current_user", probe.QUERY)
        self.assertNotIn(b"query", probe.QUERY.lower())
        sample = probe.decode(b"10000|7|3|1|0|1|1|1|1|0|0\n")
        self.assertEqual(sample["pg_activas"], 7)
        self.assertEqual(sample["pg_wal_sync"], 1)
        for raw in (b"100|1|2|3", b"100|1|2|3|4|5|6", b"100|1|2|3|4|5|email\n", b"1|2\n1|2\n"):
            with self.assertRaises(ValueError):
                probe.decode(raw)
        pg = probe.Postgres("/no/hay/docker", "test")
        with patch("subprocess.Popen", side_effect=OSError) as call:
            self.assertEqual(pg.read(), {})
            self.assertEqual(pg.read(), {})
            self.assertEqual(call.call_count, 1)

    def capture(self, at, span=5000, source="feed", **metrics):
        journal.control(self.db, dict(state="sample", source=source, at=at, span=span, metrics=metrics))

    def test_only_numbers_enter_the_pressure_report(self):
        t = journal.now()
        self.capture(t, io_host_ms=2, source="api")
        self.capture(t-60000, io_host_ms=2)
        self.capture(t, span=0, io_host_ms=2)
        self.capture(t, nombre="sensible", cpu_api_ms=True, io_postgres_ms="EMAIL", io_host_ms=9999,
                     pg_at=t, pg_activas=1)
        self.assertEqual(self.count("samples"), 0)
        self.capture(t, io_api_ms=10, io_host_ms=-7, pg_at=t, pg_activas=5, clave="secreto")
        self.capture(t, io_api_ms=1)
        self.assertEqual(self.db.execute("SELECT metrics FROM samples").fetchone()[0], '{"io_api_ms":10}')
        self.assertEqual(self.count("cases"), 0)
        self.assertEqual(self.count("events"), 0)
        check = report.health(self.db, t)["muestreo"]
        self.assertTrue(check["vigente"])
        self.assertFalse(check["esperas_pg"])
        self.assertFalse(report.health(self.db, t+25000)["muestreo"]["vigente"])

    def test_overlapping_psi_does_not_fabricate_waits_during_the_request(self):
        slow = self.api(duration_ms=8000, tenant_transaction_ms=7900, tenant_connection_wait_ms=0)
        t = slow["seen"]
        self.add(slow)
        self.assertEqual(self.entries()[0]["recursos"]["intervalos"], 0)
        pg = dict.fromkeys(feed.pressure.PG, 0)
        self.capture(t-9000, io_host_ms=4900, pg_at=t-8998, **pg)
        self.capture(t-4000, io_host_ms=200, io_api_ms=0, pg_at=t-3990, **{**pg, "pg_bloqueos": 2})
        self.capture(t+1000, io_host_ms=30, io_api_ms=30, pg_at=t+1010, **{**pg, "pg_bloqueos": 6})
        self.capture(t+6000, io_host_ms=4000, **pg)
        row, = self.entries(ficha=slow["id"][:10])
        data = row["recursos"]
        self.assertEqual(data["intervalos"], 2)
        self.assertEqual(data["presion_max_pct"], {"io_host": 4, "io_api": 0.6})
        self.assertEqual(data["instantes_pg"], 1)
        self.assertEqual(data["maximo_pg"]["pg_bloqueos"], 2)
        self.assertNotIn("pg", data["detalle"][1])
        self.assertIn("transacción 7900 ms", row["lectura"])
        self.assertNotIn("detalle", self.entries()[0]["recursos"])
        self.assertNotIn("pg_bloqueos", self.db.execute("SELECT evidence FROM cases").fetchone()[0])

    def test_rotate_samples_unless_correlated_with_an_api_problem(self):
        slow = self.api(duration_ms=8000)
        t = slow["seen"]
        self.add(slow)
        for dt in (-20000, -4000, 1000, 8000):
            self.capture(t+dt, io_host_ms=50)
        with patch("journal.now", return_value=t+1000000):
            journal.retention(self.db)
            self.assertEqual([r[0] for r in self.db.execute("SELECT at FROM samples ORDER BY at")],
                             [t-4000, t+1000])
            with patch("journal.SAMPLE_LIMIT", 1):
                journal.retention(self.db)
                self.assertEqual(self.count("samples"), 1)
            self.db.execute("DELETE FROM events")
            journal.retention(self.db)
            self.assertEqual(self.count("samples"), 0)

    def photo_pair(self):
        path = "/api/evidence/scans/" + self.scan + "/photos"
        aborted = self.api(path=path, event="request_aborted", status_code=None, duration_ms=82)
        error = records.logrow("api", stamp() + " " + json.dumps(
            dict(level="error", message="Error restringido", request_id=aborted["ref"], tenant_id=self.tenant)))
        self.add(self.row(), error, aborted)
        return path, aborted, error

    def test_photo_abort_error_and_subsequent_success_share_only_the_intended_scan(self):
        path, aborted, error = self.photo_pair()
        success = self.api(path=path, duration_ms=4800)
        success["seen"] = aborted["seen"] + 5000
        self.add(success, self.api(path=path, tenant_id=uid(), request_id=aborted["ref"]))
        for event in (aborted, error, success):
            rows = self.entries(ficha=event["id"][:12])
            self.assertEqual(len(rows), 4)
            self.assertTrue(all(e["recinto"] == "Portería" and e["punto"] == 1 for e in rows))
            self.assertNotIn(self.scan, str(rows))
            err, = (e for e in rows if e["evento"] == "error_api")
            self.assertEqual(err["datos"]["peticion_asociada"], aborted["id"][:12])
            attempt, = (e for e in rows if e["evento"] == "conexion_interrumpida")
            self.assertEqual(attempt["datos"]["otra_carga"], success["id"][:12])
            self.assertEqual(attempt["datos"]["otra_carga_ms"], 5000)
            self.assertIn("mismo archivo", attempt["lectura"])

    def test_ambiguous_or_late_request_does_not_assign_error_to_patrol(self):
        path, aborted, error = self.photo_pair()
        self.add(self.api(request_id=aborted["ref"], path="/api/guard/home"))
        err, = self.entries(codigo="error_api")
        self.assertEqual(err["recinto"], "sin atribuir")
        self.assertNotIn("peticion_asociada", err["datos"])
        self.db.execute("DELETE FROM events WHERE area='inicio'")
        error["seen"] = aborted["seen"] + 6000
        self.add(error)
        self.assertEqual(self.entries(codigo="error_api")[0]["recinto"], "sin atribuir")
        for link, status, gap, tenant in (
                (path, 500, 400, self.tenant), (path, 201, 95000, self.tenant),
                (path, 201, 3500, uid()), (path.replace(self.scan, uid()), 201, 400, self.tenant)):
            other = self.api(path=link, status_code=status, tenant_id=tenant)
            other["seen"] = aborted["seen"] + gap
            self.add(other)
        a, = self.entries(codigo="conexion_interrumpida")
        self.assertNotIn("otra_carga", a["datos"])

    def test_old_journal_readable_before_first_ingest_after_upgrade(self):
        self.add(self.api(duration_ms=4321))
        self.db.execute("DROP TABLE samples")
        self.assertFalse(report.health(self.db, journal.now())["muestreo"]["vigente"])
        row, = self.entries()
        self.assertIn("4321 ms", row["lectura"])
        self.assertNotIn("recursos", row)

    def test_nfc_bridge_and_guard_event_are_context_not_a_second_failed_point(self):
        reader = self.row(src="app", id=uid(), point=None, code="NfcBridgeError",
                          detail="timeout", at=stamp(-11800), place="ronda")
        warning = self.row(src="app", id=uid(), point=None, code="GuardScan.lector_error",
                           at=stamp(-11780), place="ronda")
        self.add(reader, warning, self.row(tenant=uid()), self.row(id=uid(), patrol=uid()),
                 self.row(method="qr", id=uid()), self.row(id=uid(), at=stamp(-13000)))
        signal, = self.entries(codigo="NfcBridgeError")
        self.assertIn("Venció la espera", signal["lectura"])
        self.assertIn("aviso_cercano", signal["datos"])
        self.assertNotIn("siguiente_nfc", signal["datos"])
        self.assertNotIn("punto", signal)
        accepted = self.row(point=3)
        self.add(accepted)
        signal, = self.entries(codigo="NfcBridgeError")
        self.assertEqual(signal["datos"]["siguiente_nfc"], accepted["id"][:12])
        self.assertEqual(signal["datos"]["siguiente_punto"], 3)
        self.assertNotIn("punto", signal)
        self.add(self.row(src="app", id=uid(), point=None, code="GuardScan.lector_error", at=stamp(-11770)))
        self.assertNotIn("aviso_cercano", self.entries(codigo="NfcBridgeError")[0]["datos"])

    def test_legacy_sample_does_not_suggest_zero_wal_waits(self):
        t = journal.now()
        before = journal.dump(dict(pg_at=t, pg_activas=1, pg_io=1))
        self.db.execute("INSERT INTO samples VALUES(?,?,?)", (t, 5000, before))
        r = report.resources(self.db, t+100, 200, series=True)
        self.assertEqual(r["maximo_pg"]["pg_io"], 1)
        self.assertNotIn("pg_wal_sync", r["maximo_pg"])

    def test_pg17_wait_event_capitalization_preserves_wal_detail(self):
        # Ejecutar los filtros reales en una tabla transitoria de recuentos.
        fields = [clause.strip().rstrip(",") for clause in feed.pressure.QUERY.decode().splitlines()
                  if "'wal" in clause.lower()]
        self.assertEqual(len(fields), 2)
        for values in (("WalSync", "WalWrite"), ("WALSync", "WALWrite")):
            query = """WITH waits(wait_event_type,wait_event) AS
                (VALUES ('IO', ?),('IO', ?),('IO', ?),('LWLock','WALWrite'),('IO','WalInitSync'))
                SELECT """ + ", ".join(fields) + " FROM waits"
            self.assertEqual(tuple(self.db.execute(query, (*values, values[0])).fetchone()), (2, 1))

    def test_unclassified_io_remains_visible_without_false_exclusions(self):
        t = journal.now()
        pg = dict.fromkeys(feed.pressure.PG, 0)
        self.capture(t-1500, pg_at=t-1500, **pg)
        self.capture(t-1000, pg_at=t-1000, **{**pg, "pg_io": 1})
        self.capture(t, pg_at=t, **{**pg, "pg_io": 2, "pg_wal_sync": 2})
        r = report.resources(self.db, t+100, 2000, series=True)
        self.assertEqual(r["maximo_pg"]["pg_io_sin_desglose"], 1)
        self.assertNotIn("pg_wal_write", r["maximo_pg"])
        self.assertNotIn("pg_wal_sync", r["detalle"][1]["pg"])
        self.assertEqual(r["maximo_pg"]["pg_wal_sync"], 2)

    def redis_mark(self, offset, message, at=None):
        when = stamp(offset) if at is None else at
        line = f"redis {when} 1:M 20 Dec 2026 04:23:10.202 * {message}"
        ingest.record(self.db, line.encode())

    def test_redis_only_keeps_safe_markers_and_pairs_success(self):
        for name in ("secret-key", "GET", "user@invalid.test", "Background saving started by pid 5 nombre"):
            self.redis_mark(-6000, name)
        self.assertEqual(self.count("redis_marks"), 0)
        self.redis_mark(-5100, "Background saving started by pid 10")
        self.redis_mark(-4800, "Asynchronous AOF fsync is taking too long. mensaje ajeno")
        self.redis_mark(-2100, "Background saving terminated with success")
        self.assertEqual(self.count("redis_marks"), 3)
        self.assertFalse(any("mensaje" in repr(tuple(t)) for t in self.db.execute("select * from redis_marks")))
        self.assertEqual(self.count("cases"), 0)
        h = report.health(self.db, journal.now())["redis_24h"]
        self.assertEqual((h["copias"], h["coincidentes"]), (1, 0))

    def test_storage_correlation_respects_completion_timing_and_scope(self):
        req = self.api(duration_ms=6100)
        self.add(req)
        self.redis_mark(-8200, "Background saving started by pid 42")
        self.redis_mark(-3500, "Asynchronous AOF fsync is taking too long (disk is busy?).")
        journal.retention(self.db)
        self.assertNotIn("copia_redis", self.entries()[0]["recursos"])
        self.redis_mark(-1200, "Background saving terminated with success")
        pg = {**dict.fromkeys(feed.pressure.PG, 0), "pg_activas": 1, "pg_wal_sync": 1, "pg_io": 1}
        self.capture(req["seen"]-4000, pg_at=req["seen"]-3999, **pg)
        self.add(self.api(duration_ms=7200, tenant_id=uid()), self.api(duration_ms=5))
        for _ in range(3):
            journal.retention(self.db)
        group, = self.entries(codigo="copia_redis_con_demora")
        self.assertEqual(group["datos"]["peticiones_lentas"], 2)
        self.assertTrue(group["datos"]["espera_wal"])
        self.assertTrue(group["datos"]["aof_lento"])
        self.assertNotIn("ronda", group)
        rows = self.entries(ficha=req["id"][:12])
        self.assertEqual(len(rows), 2)
        single, = [r for r in rows if r["ficha"] == req["id"][:12]]
        self.assertEqual(single["recursos"]["copia_redis"]["avisos_aof"], 1)
        self.assertEqual(len(self.entries(empresa="Prueba")), 2)
        projection = self.db.execute("SELECT evidence FROM cases WHERE evidence LIKE '%copia_redis_con_demora%'").fetchone()[0]
        self.assertTrue(gemma.approved(json.loads(projection)))
        self.assertNotIn("inicio", projection)
        self.assertNotIn(self.tenant, projection)
        self.assertNotIn("7200", projection)

    def test_no_false_redis_overlap_on_clock_gap_or_failed_save(self):
        self.redis_mark(-420000, "Background saving started by pid 1")
        self.redis_mark(-4000, "Background saving terminated with success")
        self.redis_mark(-3000, "Background saving started by pid 2")
        self.redis_mark(-2000, "Background saving error")
        self.redis_mark(-1000, "Background saving terminated with success")
        self.add(self.api(duration_ms=4400))
        journal.retention(self.db)
        self.assertEqual(len(self.entries(codigo="copia_redis_fallida")), 1)
        self.assertEqual(len(self.entries(codigo="copia_redis_con_demora")), 0)
        self.assertEqual(report.health(self.db, journal.now())["redis_24h"]["copias"], 0)

    def test_backfill_replays_without_duplicate_cycles(self):
        a, b = stamp(-24000), stamp(-10000)
        for _ in range(2):
            self.redis_mark(0, "Background saving started by pid 500", a)
            self.redis_mark(0, "Background saving terminated with success", b)
        self.add(self.api(duration_ms=6000))
        self.assertEqual(self.count("redis_marks"), 2)
        journal.retention(self.db)
        self.assertNotIn("copia_redis", self.entries()[0]["recursos"])
        with patch("journal.now", return_value=journal.now()+journal.KEEP+3000):
            journal.retention(self.db)
        self.assertEqual(self.count("redis_marks"), 0)

    def test_block_counters_do_not_add_lvm_to_underlying_device(self):
        probe = feed.pressure
        dev = self.path.parent / "block"
        groups = {name: self.path.parent / name for name in ("postgres", "redis")}
        for idx, root in enumerate(groups.values(), start=1):
            root.mkdir()
            (root / "io.stat").write_text(f"252:0 rbytes=7 wbytes={idx*50} rios=4\n"
                                          f"8:0 wbytes={idx*50}\n../../otro wbytes=111\n")
        for disk in ("252:0", "8:0"):
            (dev / disk / "slaves").mkdir(parents=True)
            (dev / disk / "stat").write_text("0 0 0 0 0 0 64 0 0 0 0 0 0 0 0 3 11832\n")
        with patch.object(probe, "DEVICES", dev):
            self.assertEqual(probe.disk_totals(groups), {})  # Más de un candidato.
            (dev / "252:0/slaves/sda3").touch()
            reading = probe.disk_totals(groups)
            self.assertEqual(reading, {"dispositivo": "8:0", "escritura_disco_bytes": 64*512,
                "escritura_postgres_bytes": 50, "escritura_redis_bytes": 100,
                "sincronizaciones": 3, "sincronizacion_ms": 11832})
            (dev / "8:0/stat").write_text("10 30 invalid\n")
            self.assertEqual(probe.disk_totals(groups), {})
            (groups["redis"] / "io.stat").unlink()
            self.assertEqual(probe.disk_totals(groups), {})
            self.assertEqual(probe.disk_totals({"postgres": groups["postgres"]}), {})

    def test_disk_change_reset_or_partial_sample_never_creates_a_spike(self):
        probe = feed.pressure
        before = {k: ("disk", 1000) for k in probe.DISK}
        latest = {k: ("disk", 1040) for k in probe.DISK}
        latest["sincronizacion_ms"] = ("disk", 12832)
        self.assertEqual(probe.delta(before, latest, 5000)["sincronizacion_ms"], 11832)
        for value in (("otro", 1040), ("disk", 999), ("disk", 2**60)):
            self.assertEqual(probe.delta(before, {**latest, "escritura_redis_bytes": value}, 5000), {})
        t = journal.now()
        counters = dict.fromkeys(probe.DISK, 1)
        for value in (True, 2**65, -1, "sin dato"):
            self.capture(t, **{**counters, "sincronizaciones": value})
        self.assertEqual(self.count("samples"), 0)
        self.capture(t, **counters, dispositivo="secreto")
        self.assertTrue(report.health(self.db, t)["muestreo"]["disco_compartido"])
        fields = self.db.execute("SELECT metrics FROM samples").fetchone()[0]
        self.assertEqual(json.loads(fields), counters)

    def test_redis_copy_keeps_writes_that_preceded_slow_request(self):
        req = self.api(duration_ms=5600)
        t = req["seen"]
        self.add(req)
        self.redis_mark(-19000, "Background saving started by pid 1")
        self.redis_mark(-500, "Background saving terminated with success")
        counters = {"escritura_redis_bytes": 2**27, "escritura_postgres_bytes": 512,
                    "escritura_disco_bytes": 2**27+512, "sincronizaciones": 0, "sincronizacion_ms": 0}
        self.capture(t-24000, **counters)
        self.capture(t-16000, **counters)
        self.capture(t-2100, **{**counters, "escritura_redis_bytes": 0,
                              "sincronizaciones": 1, "sincronizacion_ms": 11832})
        with patch("journal.now", return_value=t + 1000000):
            journal.retention(self.db)
        self.assertEqual(self.count("samples"), 2)
        r, = self.entries(ficha=req["id"][:12])
        ctx = r["recursos"]
        self.assertEqual(ctx["disco_compartido"]["escritura_redis_bytes"], 0)
        self.assertEqual(ctx["disco_compartido"]["intervalos"], 1)
        cycle, = self.entries(ficha=ctx["copia_redis"]["ficha"])
        disk = cycle["recursos"]["disco_compartido"]
        self.assertEqual(disk["intervalos"], 2)
        self.assertEqual(disk["muestreo_ms"], 10000)
        self.assertEqual(disk["escritura_redis_bytes"], 2**27)
        self.assertEqual(disk["sincronizacion_ms"], 11832)
        self.assertNotIn("copia_redis", cycle["recursos"])
        self.assertEqual(len(cycle["recursos"]["detalle"]), 2)
        with patch("builtins.print") as prints:
            report.print_note(cycle)
        self.assertIn("Redis 128,00 MiB", str(prints.call_args_list))
        for row in self.db.execute("SELECT evidence FROM cases"):
            self.assertTrue(gemma.approved(json.loads(row[0])))
            self.assertNotIn("escritura", row[0])
        with patch("journal.now", return_value=t+journal.KEEP+10000):
            journal.retention(self.db)
        self.assertEqual(self.count("samples"), 0)

    def test_disk_capacity_alerts_escalate_throttle_and_pass_gemma(self):
        t = journal.now()
        with patch("journal.now", return_value=t):
            journal.control(self.db, {"source": "feed", "state": "disk", "pct": 60, "free_mb": 52000, "total_mb": 131000})
        self.assertEqual(self.count("events"), 0)
        h = report.health(self.db, t + 5000)
        self.assertEqual(h["fuentes"]["disco_raiz"],
                         {"hace_s": 5, "uso_pct": 60, "libre_mb": 52000, "total_mb": 131000})

        # Cruce a >=80% emite disco_con_poco_espacio; oscilar 79% <-> 80% no genera spam.
        with patch("journal.now", return_value=t + 60_000):
            journal.control(self.db, {"source": "feed", "state": "disk", "pct": 80, "free_mb": 20000, "total_mb": 100000})
        for step, pct in enumerate((79, 80, 74, 81, 85), start=2):
            with patch("journal.now", return_value=t + step * 60_000):
                journal.control(self.db, {"source": "feed", "state": "disk", "pct": pct, "free_mb": 100000 - pct * 1000, "total_mb": 100000})
        rows = self.db.execute("SELECT code, level FROM events ORDER BY seen").fetchall()
        self.assertEqual([(r["code"], r["level"]) for r in rows], [("disco_con_poco_espacio", 2)])

        # Escalamiento inmediato a >=90% emite disco_lleno sin esperar la hora; oscilar 89% <-> 90% no duplica.
        with patch("journal.now", return_value=t + 500_000):
            journal.control(self.db, {"source": "feed", "state": "disk", "pct": 90, "free_mb": 10000, "total_mb": 100000})
        for step, pct in enumerate((89, 91, 84, 92), start=1):
            with patch("journal.now", return_value=t + 500_000 + step * 60_000):
                journal.control(self.db, {"source": "feed", "state": "disk", "pct": pct, "free_mb": 100000 - pct * 1000, "total_mb": 100000})
        rows = self.db.execute("SELECT code, level FROM events ORDER BY seen").fetchall()
        self.assertEqual([(r["code"], r["level"]) for r in rows],
                         [("disco_con_poco_espacio", 2), ("disco_lleno", 3)])

        # Tras vencer la hora de cooldown, si sigue crítico vuelve a avisar.
        with patch("journal.now", return_value=t + 500_000 + 3_600_000):
            journal.control(self.db, {"source": "feed", "state": "disk", "pct": 95, "free_mb": 5000, "total_mb": 100000})
        self.assertEqual(self.count("events"), 3)

        # Rechaza cargas inválidas o de fuentes ajenas a feed.
        with patch("journal.now", return_value=t + 500_000 + 7_200_000):
            journal.control(self.db, {"source": "api", "state": "disk", "pct": 99, "free_mb": 1, "total_mb": 100})
            journal.control(self.db, {"source": "feed", "state": "disk", "pct": 120, "free_mb": 1, "total_mb": 100})
            journal.control(self.db, {"source": "feed", "state": "disk", "pct": 95, "free_mb": 200, "total_mb": 100})
        self.assertEqual(self.count("events"), 3)

        for row in self.db.execute("SELECT evidence FROM cases"):
            self.assertTrue(gemma.approved(json.loads(row[0])))
        self.assertIn("90 %", report.describe({"evento": "disco_lleno", "datos": {"uso_pct": 93, "libre_mb": 7000}}))
        self.assertIn("80 %", report.describe({"evento": "disco_con_poco_espacio", "datos": {"uso_pct": 82, "libre_mb": 18000}}))

    def test_feed_report_disk_aligns_with_df_and_runs_before_docker_inspect(self):
        sent = []

        class Pipe:
            def sendall(self, data):
                sent.append(data.decode())

        class Ext4Reserved:
            # 100 GiB totales, 75 GiB usados, 20 GiB disponibles no-root (5 GiB reserva root):
            # df calcula 75 / (75 + 20) = 78.9% -> 79%, no (100 - 20) / 100 = 80%.
            f_frsize = 4096
            f_blocks = 100 * 262144
            f_bfree = 25 * 262144
            f_bavail = 20 * 262144

        with patch.object(feed.os, "statvfs", return_value=Ext4Reserved()), \
                patch.object(feed.subprocess, "run", side_effect=OSError("dockerd colgado")):
            with self.assertRaises(OSError):
                feed.inspect(Pipe())
        self.assertEqual(len(sent), 1)
        payload = json.loads(sent[0].split(" ", 1)[1])
        self.assertEqual(payload, {"source": "feed", "state": "disk", "pct": 79,
                                   "free_mb": 20 * 1024, "total_mb": 95 * 1024})
