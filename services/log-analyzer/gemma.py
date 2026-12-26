"""Análisis de patrones sin acceso a Docker, PostgreSQL, archivos de evidencia o acciones."""
import http.client
import json
import os
from pathlib import Path
import re
import signal
import ssl
import sys
import threading

sys.path.insert(0, str(Path(__file__).resolve().parent))
from journal import DAY, DB, connect, dump, now, state
from records import APP, APP_DETAILS, CODES, FLAGS, LATE, ROUTES, SERVICES, STEPS, SYSTEM, VERSION

MODEL = "gemma-4-31b-it"
HOST = "generativelanguage.googleapis.com"
LIMIT_PER_DAY = 24
MAX_GROUPS = 4
MIN_INTERVAL = 60000
NETWORK_TIMEOUT = 180
SMALLER_BATCH = {"red", "tiempo_agotado", "limite_salida", "incompleta", "respuesta_invalida"}
MODEL_CODES = APP | SYSTEM | FLAGS | set("""
otra_observacion incompleta vencida cierre_sin_marcas sync_rechazado marca_tardia
correo_fallido correo_rebotado correo_reclamo correo_error error_web http_4xx http_5xx
conexion_interrumpida espera_bd api_lenta error_api aviso_api contenedor_sin_memoria
servicio_no_disponible reinicio_contenedor contenedor_ausente inspeccion_inconclusa linea_excesiva lectura_bd_fallida
copia_redis_con_demora copia_redis_fallida disco_con_poco_espacio disco_lleno
""".split())
TERMS = {
    "senal": MODEL_CODES, "origen": set("app api web scan sync late host mail round".split()),
    "operacion": {name for _, name in ROUTES} | set(SERVICES) |
        set("otra movil sistema ronda scan photo event visit visit-exit checklist finish feed disco".split()),
    "metodo": set("GET PUT PATCH POST DELETE qr nfc".split()),
    "reenvio_marca": {"duplicado", "aplicado"},
    "clase": set(CODES) | LATE,
    "motivo": {"sesion", "punto", "plazo", "permiso", "otro"}, "detalle": APP_DETAILS,
    "estado": set("running restarting paused dead created exited other".split())
}
for field in ("demora", "espera_bd", "transaccion", "ms", "espera_acuse"):
    TERMS[field] = {"reloj_adelantado", "menos_1s", "1_a_4s", "4_a_15s", "15s_o_mas"}
for field in ("antes", "marca", "despues"):
    TERMS[field] = {"sin_muestra", "muestra", "fuera", "dentro"}


def approved(d):
    # Una dimensión nueva no sale del VPS por accidente.
    if not isinstance(d, dict) or not {"senal", "origen", "operacion"}.issubset(d):
        return False
    for k, v in d.items():
        if k in TERMS:
            ok = isinstance(v, str) and v in TERMS[k]
        elif k in ("fatal", "oom", "durante_ronda", "nfc_firmado_a_menos_de_12s",
                   "hubo_marcas", "hubo_fotos", "hubo_traza", "espera_wal", "aof_lento"):
            ok = type(v) is bool
        elif k == "http":
            ok = type(v) is int and 100 <= v <= 599
        elif k in ("pasos", "observaciones"):
            allowed = STEPS if k == "pasos" else FLAGS | {"otra_observacion"}
            ok = isinstance(v, list) and len(v) <= 14 and all(isinstance(s, str) and s in allowed for s in v)
        elif k == "version_app":
            ok = isinstance(v, str) and VERSION.fullmatch(v)
        elif k == "sqlstate":
            ok = isinstance(v, str) and re.fullmatch("[A-Z0-9]{5}", v)
        else:
            return False
        if not ok:
            return False
    return True


PROMPT = """Eres analista de soporte de una aplicación Android de rondas con WebView, NFC y sincronización diferida.
Para cada patrón independiente escribe una hipótesis técnica prudente y una verificación concreta, en español.
NFC confirmado y GPS fuera de radio son cosas distintas. Un timeout o sin_acuse no demuestra pérdida.
Un NFC cercano pertenece al mismo guardia y es solo coincidencia temporal, puede ser otro intento.
Si reenvio_marca es duplicado, el servidor reconoció el reintento de esa marca NFC cercana y ya la tenía.
La espera normal de confirmación antes de encolar el escaneo puede durar hasta cuatro segundos.
copia_redis_con_demora indica que una petición de 4 s o más coincidió con un guardado RDB.
espera_wal y aof_lento indican esperas de PostgreSQL y Redis. La coincidencia no prueba causalidad.
Una salida del sistema, un proceso WebView eliminado o un AndroidLowMemory no demuestran crash fatal ni fuga de memoria.
El estado de una ronda no prueba un defecto. Evita atribuir culpa. No inventes datos de usuario, hardware o tiempos.
No emitas órdenes, URLs, código, SQL ni acciones de reparación. Separa hechos de hipótesis. Sin datos personales.
Devuelve únicamente un arreglo JSON sin Markdown. Una entrada por id, en orden y sin repetir.
Cada objeto tiene exactamente id (entero provisto), hipotesis (máximo 180 caracteres),
verificar (máximo 150 caracteres) y confianza ("baja" o "media"). Si falta evidencia indica qué falta.
Registros técnicos independientes:
"""


def request(key, cases):
    if not cases or len(cases) > MAX_GROUPS or not all(approved(c) for c in cases):
        raise ValueError("proyeccion")
    payload = dump({"contents": [{"parts": [{"text": PROMPT + dump(
        [{"id": index, **case} for index, case in enumerate(cases, 1)])}]}],
        "generationConfig": {"temperature": 0.1, "maxOutputTokens": 1600,
                             "thinkingConfig": {"thinkingLevel": "minimal"}}})
    # Host y ruta fijos. No hay redirecciones, proxies, herramientas ni claves en la URL.
    client = http.client.HTTPSConnection(HOST, timeout=NETWORK_TIMEOUT, context=ssl.create_default_context())
    try:
        client.request("POST", "/v1beta/models/" + MODEL + ":generateContent", payload.encode(),
                       {"Content-Type": "application/json", "x-goog-api-key": key})
        reply = client.getresponse()
        if reply.status != 200:
            # No conservar el texto del error, que podría hacer eco de la solicitud.
            category = "http_" + str(reply.status)
            if reply.status == 503:
                cause = reply.read(16384).lower()
                if b"high demand" in cause or b"overloaded" in cause or b"capacity" in cause:
                    category += "_capacidad"
            return {}, category, None
        result = json.loads(reply.read(131072))
        tokens = result.get("usageMetadata", {}).get("totalTokenCount")
        tokens = tokens if type(tokens) is int else None
        candidate = result["candidates"][0]
        reason = candidate.get("finishReason")
        if reason not in (None, "STOP", "MAX_TOKENS"):
            return {}, "respuesta_interrumpida", tokens
        parts = candidate.get("content", {}).get("parts", [])
        text = "".join(p.get("text", "") for p in parts if p.get("thought") is not True)
        limited = reason == "MAX_TOKENS"
        valid = parse(text, len(cases), limited=limited)
        if len(valid) == len(cases):
            return valid, "ok", tokens
        return valid, "limite_salida" if limited else "incompleta", tokens
    finally:
        client.close()


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("campo_repetido")
    return fields


def decoded_rows(text, limited):
    """Con MAX_TOKENS conservar solo objetos JSON completos del inicio del arreglo."""
    start = text.index("[")
    decoder = json.JSONDecoder(object_pairs_hook=unique_fields)
    if not limited:
        return decoder.decode(text[start:text.rindex("]") + 1])
    if text[:start].strip().lower() not in ("", "```json", "```"):
        return []
    rows = []
    rest = text[start + 1:].lstrip()
    while rest.startswith("{"):
        try:
            row, end = decoder.raw_decode(rest)
        except json.JSONDecodeError:
            # El fragmento final se descarta. No completar ni buscar objetos interiores.
            break
        rows.append(row)
        rest = rest[end:].lstrip()
        if not rest or rest.startswith("]"):
            break
        if not rest.startswith(","):
            return []
        rest = rest[1:].lstrip()
    return rows


def parse(text, count, *, limited=False):
    try:
        result = decoded_rows(text, limited)
    except (TypeError, ValueError):
        return {}
    if not isinstance(result, list):
        return {}
    valid, taken = {}, set()
    for row in result:
        if not isinstance(row, dict):
            continue
        key = row.get("id")
        if type(key) is not int or not 1 <= key <= count:
            continue
        if key in taken:
            valid.pop(key, None)
            continue
        taken.add(key)
        if set(row) != {"id", "hipotesis", "verificar", "confianza"} or row.get("confianza") not in ("baja", "media"):
            continue
        note = {"confianza": row["confianza"]}
        for field in ("hipotesis", "verificar"):
            val = row.get(field)
            if not isinstance(val, str) or not 5 <= len(val.strip()) <= 400:
                break
            if not all(c.isprintable() for c in val) or re.search(
                r"[@<>$;{}\x60\\]|https?://|\d{7}|(?:[a-zA-Z0-9_=-]{31,})", val, re.I
            ):
                break
            note[field] = " ".join(val.split())
        if len(note) == 3:
            valid[key] = note
    return valid


def tick(db, key, call=request):
    current = now()
    with db:
        db.execute("BEGIN IMMEDIATE")
        last, used = db.execute("SELECT max(at), count(*) FROM budget WHERE at>?", (current - DAY,)).fetchone()
        _, stats = state(db, "gemma")
        stats.pop("procesando", None)
        stats.pop("esperar_hasta", None)
        state(db, "gemma", {**stats, "modelo": MODEL, "uso_24h": used, "limite": LIMIT_PER_DAY})
        if used >= LIMIT_PER_DAY or (last and current - last < MIN_INTERVAL) or stats.get("pausa", 0) > current:
            return
        # Ante un corte, reducir sucesivamente el lote sin relajar pausas ni cuota.
        batch_size = MAX_GROUPS
        if stats.get("resultado") in SMALLER_BATCH:
            batch_size = max(1, min(MAX_GROUPS, stats.get("enviados", MAX_GROUPS)) // 2)
        rows = db.execute("""SELECT pattern,evidence,attempts FROM cases c
            WHERE result IS NULL AND due<=? AND EXISTS
             (SELECT 1 FROM events e WHERE e.pattern=c.pattern)
            ORDER BY priority DESC, attempts ASC, last DESC LIMIT ?""", (current, batch_size)).fetchall()
        if not rows:
            return
        allowed = []
        for r in rows:
            if approved(json.loads(r["evidence"])):
                allowed.append(r)
            else:
                db.execute("UPDATE cases SET failure='proyeccion_local', due=? WHERE pattern=?",
                           (current + DAY, r["pattern"]))
        if not allowed:
            return
        # Reservar cuota antes del envío. Ni el reinicio ni el timeout pueden duplicarla.
        db.execute("INSERT INTO budget(at,outcome) VALUES(?, 'iniciada')", (current,))
        state(db, "gemma", {**stats, "modelo": MODEL, "uso_24h": used+1, "limite": LIMIT_PER_DAY,
                            "procesando": len(allowed), "esperar_hasta": current + 1000 * (NETWORK_TIMEOUT + 30)})
        for r in allowed:
            db.execute("UPDATE cases SET due=?,attempts=attempts+1 WHERE pattern=?",
                       (current + 600000, r["pattern"]))
    # Nunca esperar la red dentro de una transacción SQLite.
    try:
        notes, outcome, tokens = call(key, [json.loads(r["evidence"]) for r in allowed])
    except TimeoutError:
        notes, outcome, tokens = {}, "tiempo_agotado", None
    except (OSError, http.client.HTTPException):
        notes, outcome, tokens = {}, "red", None
    except (IndexError, KeyError, ValueError, TypeError, AttributeError, RecursionError):
        notes, outcome, tokens = {}, "respuesta_invalida", None
    stamp = now()
    # También se limita el proveedor entero, aunque haya otros patrones esperando.
    failures = 0 if notes else int(stats.get("fallos_seguidos", 0)) + 1
    pause = 0 if not failures else min(7200, 60 * 2 ** min(7, failures - 1))
    if outcome in ("http_429", "http_400", "http_401", "http_403", "http_404"):
        pause = max(pause, 3600)
    with db:
        db.execute("UPDATE budget SET outcome=?,tokens=? WHERE at=?", (outcome, tokens, current))
        for index, r in enumerate(allowed, 1):
            if index in notes:
                db.execute("UPDATE cases SET result=?,model=?,analyzed=?,failure=NULL WHERE pattern=?",
                           (dump(notes[index]), MODEL, stamp, r["pattern"]))
            else:
                backoff = max(pause, min(86400, 60 * (2 ** min(r["attempts"], 11))))
                db.execute("UPDATE cases SET failure=?,due=? WHERE pattern=?",
                           (outcome, stamp + backoff * 1000, r["pattern"]))
        state(db, "gemma", {"modelo": MODEL, "uso_24h": used + 1, "limite": LIMIT_PER_DAY,
                            "ultima": stamp, "resultado": outcome, "pausa": stamp + pause * 1000,
                            "fallos_seguidos": failures, "analizados": len(notes), "enviados": len(allowed)})


if __name__ == "__main__":
    os.umask(0o077)
    secret = (Path(os.environ["CREDENTIALS_DIRECTORY"]) / "gemma").read_text().strip()
    if not re.fullmatch(r"[a-zA-Z0-9._-]{20,160}", secret):
        sys.exit("No se pudo abrir la credencial de Gemma.")
    # En una actualización terminar la solicitud actual antes de cerrar. Ninguna
    # ronda ni el servicio de ingestión dependen de este apagado ordenado.
    done = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: done.set())
    database = connect(DB)
    try:
        while not done.is_set():
            tick(database, secret)
            done.wait(20)
    finally:
        database.close()
