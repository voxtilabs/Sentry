import unittest
from unittest.mock import patch
from pathlib import Path
import tempfile
import advisor as a
import retention as r
import monitor as m


def sample(**kw):
    return dict(
        dict(
            ts=900,
            cpu=12,
            ram=30,
            disk=50,
            free=20,
            errors=0,
            rejected=0,
            io=0,
            p95=50,
            drive=True,
            local=True,
        ),
        **kw
    )


class Ops(unittest.TestCase):
    def setUp(self):
        self.out = []
        self.state = {"alerts": {}}
        self.chat = "-100"

    def tg(self, method, **kw):
        self.out.append((method, kw))
        return dict(message_id=len(self.out))

    def tick(self, now, **kw):
        a.refresh(
            self.state,
            self.chat,
            now,
            [sample(ts=now, **kw)] * 3,
            self.tg,
            lambda *args: "Consulta el uso actual.",
        )

    def test_alerts(self):
        self.tick(1000, cpu=78)
        self.tick(1010, cpu=80)
        self.assertEqual(len(self.out), 1)
        self.tick(1015, cpu=90)
        self.assertEqual(len(self.out), 2)
        self.tick(1020)
        self.assertEqual(len(self.out), 3)
        self.assertFalse(self.state["alerts"])
        self.assertEqual([x[0] for x in self.out], ["sendMessage", "editMessageText", "editMessageText"])

    def test_sustained(self):
        self.assertFalse(a.evaluate([sample(cpu=73)], 990))
        self.assertIn("feed", a.evaluate([sample()], 1200))
        self.assertIn("disk", a.evaluate([sample(free=4)], 990))

    def test_controls(self):
        for name in a.CHOICES:
            self.setUp()
            self.tick(1000, drive=False)
            item = self.state["alerts"]["drive"]
            q = {
                "message": {"chat": {"id": -100}, "message_id": item["id"]},
                "id": "c",
                "data": item["nonce"] + ":" + name,
                "from": {"is_bot": False},
            }
            self.assertFalse(a.callback(q, self.state, "-200", 1020, self.tg))
            self.assertTrue(a.callback(q, self.state, self.chat, 1020, self.tg))
            self.assertEqual(item["next"], 1020 + a.CHOICES[name][1] * 60)
            self.tick(1050, drive=False)
            self.assertEqual(len(self.out), 3)
            self.tick(item["next"] + 1, drive=False)
            self.assertEqual(len(self.out), 4)
            self.assertFalse(a.callback(q, self.state, self.chat, 1200, self.tg))

    def test_fallback(self):
        def down(*args):
            raise TimeoutError()

        a.refresh(self.state, self.chat, 1000, [sample(drive=False)], self.tg, down)
        self.assertIn("Guía", self.out[0][1]["text"])

    def test_never_local_purge(self):
        with patch.dict("os.environ", {"RESTIC_REPOSITORY": "local"}):
            with self.assertRaises(RuntimeError):
                r.apply()
        with self.assertRaises(ValueError):
            r.test(r.PROD, Path("/"), "-")

    def test_evidence_paths(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            row = {"id": str(r.uuid.uuid4()), "tenant": str(r.uuid.uuid4())}
            folder = root.joinpath(*r.ids(row))
            folder.mkdir(parents=True)
            f = folder / "informe-ronda-v6-anexo.pdf"
            f.write_bytes(b"example")
            row["files"] = r.files_for(root, row)
            f.write_bytes(b"new")
            with self.assertRaises(RuntimeError):
                r.remove_files(root, row)
            self.assertTrue(f.exists())

    def test_traffic(self):
        result = '{"event":"request_completed","method":"POST","path":"/api/evidence/scans/abc/photos","status_code":503,"duration_ms":4001}'
        with patch.object(m, "run", return_value=result):
            self.assertEqual(m.traffic(1, 2), (1, 1, 1, 4001, dict(photos=1, rejected=1, photo_p95=4001)))

    def test_short_reply(self):
        import time

        r = dict(
            ts=time.time(),
            cpu=3,
            ram=40,
            used=60,
            per_month=0.47,
            capacity=10,
            n=4,
            held=3,
            margin=26,
            demand={"max60": 220},
            budget_rps=6,
        )
        reply = a.metrics_text(r)
        self.assertLess(len(reply), 240)
        self.assertIn("de 6 recintos", reply)
        plan = a.metrics_text(r, count=100)
        self.assertIn("5500 solicitudes/min", plan)
        self.assertIn("317 GB", plan)
        self.assertNotIn("recintos", a.metrics_text(dict(r, ts=0)))
        self.assertIn("en medición", a.metrics_text(dict(r, demand={})))

    def test_untrusted_chat(self):
        a.command(
            {"chat": {"id": -200}, "from": {"is_bot": False}, "text": "/metricas"},
            self.state,
            self.chat,
            1000,
            self.tg,
        )
        self.assertFalse(self.out)

    def test_evidence_hold(self):
        import hashlib, json

        with tempfile.TemporaryDirectory() as name, patch.object(r, "HOLD", Path(name) / "hold"):
            folder = Path(name).resolve()
            f = folder / "photo.jpg"
            self.assertIsNone(r.check_hold(folder))
            data = dict(file="photo.jpg", size=5, digest=hashlib.sha256(b"photo").hexdigest())
            r.HOLD.write_text(json.dumps(data))
            with self.assertRaises(RuntimeError):
                r.check_hold(folder)
            for v in [b"", b"wrong"]:
                f.write_bytes(v)
                with self.assertRaises(RuntimeError):
                    r.check_hold(folder)
            f.write_bytes(b"photo")
            self.assertTrue(r.check_hold(folder))
            r.HOLD.write_text(json.dumps(dict(data, file="../photo.jpg")))
            with self.assertRaises(RuntimeError):
                r.check_hold(folder)

    def test_remote_restore_gate(self):
        import json

        with tempfile.TemporaryDirectory() as name, patch.dict(
            "os.environ", {"SC_VERIFIED_SOURCE": r.REMOTE}
        ), patch.object(r, "STATE", Path(name)), patch.object(
            r, "PENDING", Path(name) / "pending"
        ), patch.object(
            r, "delete"
        ) as delete:
            plan = r.STATE / "retention.json"
            plan.write_text(json.dumps({"snapshot": "new", "rows": [{}]}))
            (r.STATE / "drive.ok").write_text("old")
            with self.assertRaises(RuntimeError):
                r.apply()
            (r.STATE / "drive.ok").write_text("new")
            (r.STATE / "transport.ok").write_text("old")
            with self.assertRaises(RuntimeError):
                r.apply()
            delete.assert_not_called()
            (r.STATE / "transport.ok").write_text("new")
            delete.return_value = 1
            r.apply()
            delete.assert_called_once()
            self.assertFalse(plan.exists())

    def test_disk_and_service_are_separate(self):
        self.assertIn("purga bloqueada", a.evaluate([sample(copied=True, drive=False)], 930)["drive"][1])
        self.assertNotIn("io", a.evaluate([sample(io=1, host_io=60)] * 3, 930))
        self.assertIn("io", a.evaluate([sample(io=45)] * 2, 930))

    def test_duplicate_dump_checks(self):
        m.verify_dump.cache_clear()
        with patch.object(m, "run") as run:
            for t in [100, 100, 101]:
                self.assertTrue(m.verify_dump(Path("dump"), t, 100, 8))
            self.assertEqual(run.call_count, 2)
        m.verify_dump.cache_clear()
