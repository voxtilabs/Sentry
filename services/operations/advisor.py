"""Asistente de avisos sin credenciales de infraestructura ni acciones remotas."""

from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import http.client
import json
import math
import os
from pathlib import Path
import re
import secrets
import time

CRED = Path(os.getenv("CREDENTIALS_DIRECTORY", "/nonexistent"))
FEED = Path("/run/sentrycore-health/summary.json")
STATE = Path("/var/lib/sentrycore-advisor/state.json")
MODEL = "gemma-4-31b-it"
FLAG = Path("/run/sentrycore-ops-testing")


def banner():
    return "🚧 PROBANDO · Configuración en curso\n" if FLAG.exists() else ""


CHOICES = {"voy": ("Ya voy", 15), "trabajo": ("Resolviendo", 30), "omitir": ("Omitir 30 min", 30)}
LIMITS = {
    "cpu": ("CPU del servidor", 70, 85),
    "ram": ("Memoria usada", 75, 85),
    "disk": ("Disco casi lleno", 90, 90),
}
LABELS = {k: x[0] for k, x in LIMITS.items()}
LABELS.update(
    io="Espera de disco en SentryCore",  # Cerrar avisos pendientes de la versión anterior.
    disk_fault="Fallo de almacenamiento",
    errors="Errores HTTP 5xx",
    latency="Demora de la API",
    drive="Copia en Drive",
    local="Respaldo local",
    feed="Muestreo del servidor",
    photos="Carga de fotos",
)
FALLBACK = {
    "cpu": "Compara el uso de la API con el de los demás contenedores.",
    "ram": "Revisa la memoria disponible y los picos por contenedor.",
    "disk": "Comprueba cuánto crecieron las evidencias, las copias y los registros.",
    "disk_fault": "Comprueba el registro de errores del disco y si el sistema permite escribir.",
    "errors": "Revisa el estado de la API y los reintentos de las últimas marcas.",
    "latency": "Contrasta las consultas lentas con la cola de sincronización.",
    "drive": "Comprueba la autorización de Drive y el resultado de la última restauración.",
    "local": "Revisa el último volcado y su comprobación de integridad.",
    "feed": "Comprueba si está funcionando el recolector de métricas.",
    "photos": "Comprueba que las fotos reaparezcan en el informe tras los reintentos.",
}


def post(host, path, payload, headers=None, timeout=15):
    conn = http.client.HTTPSConnection(host, timeout=timeout)
    try:
        conn.request(
            "POST",
            path,
            json.dumps(payload).encode(),
            {"Content-Type": "application/json", **(headers or {})},
        )
        reply = conn.getresponse()
        if reply.status == 400 and host == "api.telegram.org" and path.endswith("/editMessageText"):
            reason = json.loads(reply.read(2048)).get("description", "")
            if "message is not modified" in reason or "message to edit not found" in reason:
                return {"ok": True, "result": True}
            raise ValueError("http_400")
        if reply.status != 200:
            raise ValueError("http_" + str(reply.status))
        return json.loads(reply.read(128 * 1024))
    finally:
        conn.close()


def telegram(method, **payload):
    if "text" in payload and method in ("sendMessage", "editMessageText"):
        payload["text"] = banner() + payload["text"]
    token = (CRED / "telegram").read_text().strip()
    if method not in {
        "sendMessage",
        "editMessageText",
        "answerCallbackQuery",
        "getUpdates",
        "getWebhookInfo",
        "setMyCommands",
    }:
        raise ValueError("método no autorizado")
    answer = post("api.telegram.org", "/bot" + token + "/" + method, payload, timeout=18)
    if not answer.get("ok"):
        raise ValueError("telegram")
    return answer["result"]


def evaluate(rows, now):
    result = {}
    if FEED.with_name("write-failed").is_file():
        result["disk_fault"] = (2, "El monitor no puede guardar datos en disco")
    if not rows or not 0 <= now - rows[-1]["ts"] <= 200:
        return result or {"feed": (2, "Sin medición reciente")}
    latest = rows[-1]
    if latest.get("disk_fault") is True:
        result["disk_fault"] = (2, "Linux registró errores de lectura o escritura")
    for key, (_, yellow, red) in LIMITS.items():
        n = 1 if key == "disk" else 3
        values = [row[key] for row in rows[-n:]]
        level = 2 if min(values) >= red else 1 if min(values) >= yellow else 0
        if len(values) < n:
            level = 0
        if values[-1] >= 95 or (key == "disk" and latest["free"] < 10):
            level = 2
        if level:
            desc = f"{values[-1]:.1f}%"
            if key == "disk":
                desc += f" · {latest['free']:.1f} GiB disponibles"
            result[key] = (level, desc)
    for key, field, red in [("errors", "errors", 5), ("photos", "rejected", 3)]:
        n = sum(r[field] for r in rows[-3:])
        if n >= 2:
            result[key] = (2 if n >= red else 1, f"{n} respuestas con error en las últimas tres muestras")
    if len(rows) >= 3 and min(r["p95"] for r in rows[-3:]) >= 1500:
        result["latency"] = (2 if latest["p95"] >= 4000 else 1, f"p95 de {latest['p95']:.0f} ms")
    for key in ("drive", "local"):
        if not latest[key]:
            result[key] = (2, "Sin verificación válida en 30 horas")
    if "drive" in result and latest.get("copied"):
        result["drive"] = (2, "Archivos cotejados. Falta validar la restauración")
    return result


def opinion(key, desc, level):
    prompt = (
        "Eres el analista de SentryCore. En español chileno profesional, una frase breve, natural y distinta "
        "con una pista concreta para revisar. Sin enlaces, comandos, cifras, nombres propios ni emojis. "
        "No inventes causas, resultados o acciones. Máximo ciento cincuenta caracteres. Solo una frase. "
        f"Indicador {LABELS[key]}, lectura {desc}, nivel {level}."
    )
    response = post(
        "generativelanguage.googleapis.com",
        "/v1beta/models/" + MODEL + ":generateContent",
        {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "temperature": 0.45,
                "maxOutputTokens": 260,
                "thinkingConfig": {"thinkingLevel": "minimal"},
            },
        },
        {"x-goog-api-key": (CRED / "gemma").read_text().strip()},
        timeout=42,
    )
    text = " ".join(
        p.get("text", "") for p in response["candidates"][0]["content"]["parts"] if not p.get("thought")
    ).strip()
    if not re.fullmatch(r"[a-zA-ZáéíóúñüÁÉÍÓÚÑÜ ,¿?¡!.;:()–—-]{15,180}", text) or re.search(
        r"(?i)www|http|borra|reinicia|elimina|ejecuta|desactiva|contraseña|clave|token|apaga|modifica|instala|[a-z]\.[a-z]",
        text,
    ):
        raise ValueError("respuesta no válida")
    return text


def keyboard(nonce):
    return {
        "inline_keyboard": [
            [{"text": label, "callback_data": nonce + ":" + key} for key, (label, _) in CHOICES.items()]
        ]
    }


def save(state):
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE)


def callback(q, state, chat, now, tg=telegram):
    msg = q.get("message", {})
    if str(msg.get("chat", {}).get("id")) != chat or q.get("from", {}).get("is_bot", True):
        return False
    nonce, _, choice = q.get("data", "").partition(":")
    incident = next(
        (i for i in state["alerts"].values() if i["nonce"] == nonce and i["id"] == msg.get("message_id")),
        None,
    )
    if incident is None or choice not in CHOICES:
        tg("answerCallbackQuery", callback_query_id=q["id"], text="Este aviso ya terminó.")
        return False
    label, minutes = CHOICES[choice]
    incident.update(ack=label, acktime=now, next=now + minutes * 60)
    print("Respuesta", choice, flush=True)
    tg(
        "answerCallbackQuery",
        callback_query_id=q["id"],
        text=f"Recordatorio en {minutes} minutos si persiste.",
    )
    tg(
        "editMessageText",
        chat_id=chat,
        message_id=incident["id"],
        text=incident["text"]
        + "\n\n✓ "
        + label
        + " · "
        + dt.datetime.fromtimestamp(now).strftime("%H:%M"),
        reply_markup=keyboard(nonce),
    )
    return True


def refresh(state, chat, now, rows, tg=telegram, model=None):
    active = evaluate(rows, now)
    alerts = state["alerts"]
    for k in list(alerts):
        if k not in active and "feed" not in active and rows and 0 <= now - rows[-1]["ts"] <= 200:
            item = alerts[k]
            tg(
                "editMessageText",
                chat_id=chat,
                message_id=item["id"],
                text="🟢 SentryCore · "
                + LABELS[k]
                + "\nVuelve al rango normal. "
                + dt.datetime.fromtimestamp(now).strftime("%H:%M"),
                reply_markup={"inline_keyboard": []},
            )
            del alerts[k]
    for k, (level, desc) in sorted(active.items(), key=lambda item: -item[1][0]):
        old = alerts.get(k)
        if (
            old
            and now < old["next"]
            and level <= old["level"]
            and (k != "drive" or old.get("desc") == desc)
        ):
            continue
        stamp = dt.datetime.fromtimestamp(now).strftime("%d/%m %H:%M")
        budget = state.setdefault("budget", [])
        budget[:] = [v for v in budget if now - v < 86400]
        hint = FALLBACK[k]
        origin = "Guía"
        if model and len(budget) < 24:
            budget.append(now)
            try:
                hint = model(k, desc, level)
                origin = "Gemma"
            except Exception as e:
                print("Respaldo de texto", type(e).__name__, flush=True)
        headline = "🔴 Crítico" if level == 2 else "🟠 Atención"
        text = f"{headline} · SentryCore · {stamp}\n{LABELS[k]} · {desc}\n\n{origin} · {hint}"
        nonce = secrets.token_hex(6)
        if old:
            tg(
                "editMessageText",
                chat_id=chat,
                message_id=old["id"],
                text=text,
                reply_markup=keyboard(nonce),
            )
            sent = {"message_id": old["id"]}
        else:
            sent = tg(
                "sendMessage", chat_id=chat, text=text, reply_markup=keyboard(nonce), protect_content=True
            )
        alerts[k] = dict(
            text=text,
            level=level,
            id=sent["message_id"],
            nonce=nonce,
            next=now + (21600 if k in ("drive", "local") else 3600),
            desc=desc,
            ai_due=now,
            tries=0,
        )
        print("Aviso", k, level, origin, flush=True)


def read_feed():
    try:
        rows = json.loads(FEED.read_text())
        if not isinstance(rows, list) or len(rows) > 5:
            return []
        for row in rows:
            for k in (
                "ts",
                "cpu",
                "ram",
                "disk",
                "free",
                "errors",
                "p95",
                "rejected",
                "local",
                "drive",
            ):
                if not isinstance(row[k], (int, float)) or not math.isfinite(row[k]):
                    return []
        return rows
    except (OSError, KeyError, ValueError, TypeError):
        return []


def enrich(pool, jobs, state, chat, now, tg=telegram):
    # El aviso inicial y los botones siguen disponibles si el proveedor está ocupado.
    current = state["alerts"]
    for nonce, job in list(jobs.items()):
        if not job.done():
            continue
        del jobs[nonce]
        incident = next((v for v in current.values() if v["nonce"] == nonce), None)
        if not incident or incident.get("ack") == "Omitir 30 min":
            continue
        try:
            hint = job.result()
        except Exception as exc:
            reason = (
                str(exc)
                if isinstance(exc, ValueError) and re.fullmatch("http_[0-9]{3}", str(exc))
                else type(exc).__name__
            )
            print("Gemma no disponible", reason, flush=True)
            continue
        updated = incident["text"].split("\n\n")[0] + "\n\nGemma · " + hint
        ack = ""
        if incident.get("ack"):
            ack = (
                "\n\n✓ "
                + incident["ack"]
                + " · "
                + dt.datetime.fromtimestamp(incident.get("acktime", now)).strftime("%H:%M")
            )
        tg(
            "editMessageText",
            chat_id=chat,
            message_id=incident["id"],
            text=updated + ack,
            reply_markup=keyboard(nonce),
        )
        incident.update(text=updated, done=True)
        print("Sugerencia de Gemma entregada", flush=True)
    budget = state.setdefault("budget", [])
    budget[:] = [x for x in budget if now - x < 86400]
    for key, item in current.items():
        if len(budget) >= 24 or jobs:
            break
        if item.get("done") or item.get("ack") == "Omitir 30 min" or now < item.get("ai_due", 0):
            continue
        tries = item.get("tries", 0)
        if tries >= 4:
            continue
        item.update(tries=tries + 1, ai_due=now + [120, 600, 1800, 3600][tries])
        budget.append(now)
        jobs[item["nonce"]] = pool.submit(opinion, key, item.get("desc", "Fuera de rango"), item["level"])


def metrics_text(r, count=None, details=False):
    if not r or not 0 <= time.time() - r["ts"] <= 240:
        return "Sin medición reciente. Revisa el colector."
    n = r["n"]
    disk = r["capacity"]
    monthly = r["per_month"]
    d = r.get("demand") or {}
    peak = d.get("max60", 0)
    cpu = math.floor(r["budget_rps"] * 60 * n / peak) if peak and r.get("budget_rps") else None
    if count is not None:
        if count < 1:
            return "Indica el total de recintos. Ejemplo /metricas 100"
        live = count * monthly * 3
        extra = 2 * live + r["held"]
        add = max(0, math.ceil((extra - r["margin"]) / 0.8))
        lines = [
            f"{count} recintos · 90 días",
            f"Datos nuevos ≈ {live:.1f} GB · "
            + (f"ampliar disco en {add} GB" if add else "caben con respaldo"),
        ]
        if peak:
            lines.append(f"Pico estimado ≈ {math.ceil(count*peak/n)} solicitudes/min")
        if cpu is None:
            lines.append("API en medición")
        elif count > cpu:
            lines.append("Probar carga antes de crecer a ese volumen.")
        else:
            lines.append("Dentro del margen estimado de CPU.")
    elif details:
        lines = [
            f"{r['rounds']} rondas · {n} recintos · 30 días",
            f"Por recinto en 90 días ≈ {monthly*3:.2f} GB · máximo proyectado {r['highest']*3:.2f} GB",
            f"Margen hasta 80% de disco · {max(0,r['margin']):.1f} GB. Incluye reserva para una copia en la proyección.",
            f"SentryCore · {r['mean']:.2f} núcleos en promedio de {r['cpus']} lógicos · RAM {r['ram_container']:.2f} GB",
        ]
        if r.get("photo_peak") is not None:
            lines.append(f"Pico con fotos · {r['photo_peak']:.2f} núcleos")
        if r.get("observed_days"):
            lines.append(f"Disco del servidor · {r['net']:+.2f} GB/día en {r['observed_days']} días")
        if peak:
            lines += [
                f"{round(d['elapsed']/3600)} h · {d['requests']} solicitudes · {d['bad']} errores 5xx · p95 {d['p95_ms']:.0f} ms",
                f"Picos · {d['burst']}/s · {peak}/min · {d['photo60']} fotos/min",
            ]
            if d.get("parallel"):
                lines.append(f"Máximo observado · {d['parallel']} guardias activos en un minuto")
        if cpu is not None:
            lines.append(
                f"API ≈ {r['budget_rps']:.1f} solicitudes/s al 70% de un núcleo. Estimación de {r['windows']} min con carga."
            )
    else:
        lines = [
            f"SentryCore · {n} recintos de referencia",
            f"CPU {r['cpu']:.0f}% · RAM {r['ram']:.0f}% · Disco {r['used']:.0f}%",
            f"≈ {monthly*1000:.0f} MB/mes por recinto",
            f"Disco a 90 días ≈ {disk} recintos en total",
        ]
        if cpu is not None:
            lines.append(
                f"Pico API {peak}/min · probar carga "
                + (f"antes de pasar de {cpu} recintos" if cpu >= n else "ahora")
            )
        else:
            lines.append("Tráfico en medición")
        lines.append("/metricas 100 · /detalle")
    return "\n".join(lines)


def command(msg, state, chat, now, tg=telegram):
    if str(msg.get("chat", {}).get("id")) != chat or msg.get("from", {}).get("is_bot", True):
        return
    m = re.fullmatch(
        r"/(metricas|estado|detalle)(?:@avisos_sentrycorebot)?(?:\s+([0-9]{1,6}))?",
        msg.get("text", "").strip(),
        re.I,
    )
    if not m or now - msg.get("date", now) > 120 or now - state.get("command_ts", 0) < 5:
        return
    if m[1].lower() in ("metricas", "detalle"):
        try:
            text = metrics_text(
                json.loads(FEED.with_name("scale.json").read_text()),
                int(m[2]) if m[2] else None,
                details=m[1].lower() == "detalle",
            )
        except (ValueError, KeyError, OSError):
            text = "Sin datos de capacidad recientes."
    else:
        rows = read_feed()
        active = evaluate(rows, now)
        text = "SentryCore · Estado del servidor\n"
        if rows and "feed" not in active:
            r = rows[-1]
            text += f"CPU {r['cpu']:.1f}% · RAM {r['ram']:.1f}% · Disco {r['disk']:.1f}%\n"
            text += (
                "Dump local "
                + ("verificado" if r["local"] else "pendiente")
                + " · Drive "
                + (
                    "verificado"
                    if r["drive"]
                    else "copiado, en revisión" if r.get("copied") else "pendiente"
                )
                + "\n"
            )
        text += (
            "\n".join(LABELS[k] + " · " + v[1] for k, v in active.items())
            or "Indicadores dentro de rango."
        )
    tg("sendMessage", chat_id=chat, text=text, protect_content=True)
    state["command_ts"] = now
    print("Consulta atendida", m[1].lower(), flush=True)


def main():
    chat = (CRED / "grupo").read_text().strip()
    if not re.fullmatch("-[0-9]+", chat):
        raise ValueError("grupo")
    if telegram("getWebhookInfo").get("url"):
        raise RuntimeError("Webhook ya configurado")
    telegram(
        "setMyCommands",
        scope={"type": "chat", "chat_id": chat},
        commands=[
            {"command": "metricas", "description": "Escala y recursos a 90 días. Ejemplo /metricas 150"},
            {"command": "detalle", "description": "Consumo, tráfico y picos con fotos"},
            {"command": "estado", "description": "Estado actual de los recursos y respaldos"},
        ],
    )
    state = json.loads(STATE.read_text()) if STATE.exists() else {"offset": 0, "alerts": {}}
    pool = ThreadPoolExecutor(max_workers=1)
    jobs = {}
    check = 0
    while True:
        try:
            if time.time() >= check:
                check = time.time() + 55
                refresh(state, chat, int(time.time()), read_feed())
                save(state)
            enrich(pool, jobs, state, chat, int(time.time()))
            if jobs:
                save(state)
            for upd in telegram(
                "getUpdates",
                offset=state["offset"],
                timeout=9,
                allowed_updates=["callback_query", "message"],
                limit=10,
            ):
                state["offset"] = upd["update_id"] + 1
                if "message" in upd:
                    command(upd["message"], state, chat, int(time.time()))
                if "callback_query" in upd:
                    callback(upd["callback_query"], state, chat, int(time.time()))
                save(state)
        except Exception as e:
            save(state)
            print("Reintento", type(e).__name__, flush=True)
            time.sleep(12)


if __name__ == "__main__":
    main()
