#!/usr/bin/python3 -I
"""Consulta local bajo sudo. No se abre un panel ni se emite correo."""
import argparse
import collections
from datetime import datetime, timedelta
import json
from pathlib import Path
import re
import sys
import unicodedata

sys.path.insert(0, str(Path(__file__).resolve().parent))
from journal import DB, DAY, MAX_DELAY, PG_SKEW, ZONE, connect, now, state
from pressure import DISK, GROUPS, MAX_SPAN, PG, PSI, valid_disk
from records import LEVELS, compact, uid
import storage

LABELS = Path("/etc/sentrycore-log-analyzer/places.json")


def local(t):
    return datetime.fromtimestamp(t / 1000, ZONE).isoformat(sep=" ", timespec="milliseconds") if t else "—"


def date(text):
    try:
        result = datetime.fromisoformat(text)
        if not result.tzinfo:
            result = result.replace(tzinfo=ZONE)
        return int(result.timestamp() * 1000)
    except (ValueError, OverflowError):
        raise argparse.ArgumentTypeError("Usa AAAA-MM-DD o 'AAAA-MM-DD HH:MM'.")


def fold(s):
    return "".join(c for c in unicodedata.normalize("NFD", s.casefold()) if not unicodedata.combining(c))


def has_samples(db):
    # Durante una actualización el CLI puede adelantarse al primer arranque del receptor.
    return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='samples'").fetchone()


def health(db, current):
    def status(name):
        stamp, data = state(db, name)
        return {"hace_s": (current - stamp) // 1000 if stamp else None, **data}
    active = {name: status(name) for name in ("feed", "db", "ingest", "gemma")}
    def age(n):
        return active[n]["hace_s"] is not None and -5 <= active[n]["hace_s"] < 150
    live = all(age(n) for n in ("feed", "db", "ingest")) and all(
        active["feed"].get(s) is True for s in ("api", "web"))
    metrics = db.execute("""SELECT count(*) AS total, sum(result IS NOT NULL) AS listos,
      sum(result IS NULL) AS pendientes FROM cases WHERE EXISTS
        (SELECT 1 FROM events WHERE events.pattern=cases.pattern)""").fetchone()
    count, ready = db.execute("""SELECT count(*), count(c.result) FROM events e
        LEFT JOIN cases c ON c.pattern=e.pattern WHERE e.pattern IS NOT NULL""").fetchone()
    cost = db.execute("SELECT count(*),coalesce(sum(tokens),0),min(at) FROM budget WHERE at>?",
                      (current - DAY,)).fetchone()
    counters = {k: int(metrics[k] or 0) for k in metrics.keys()}
    flags = [{"evento": s[0], "hora": local(s[1])} for s in db.execute(
        "SELECT name,at FROM state WHERE (name LIKE 'ultimo_%' OR name IN ('lineas_invalidas','recorte')) "
        "AND at>? ORDER BY at DESC", (current - DAY,))]
    containers = {s: status("container_" + s) for s in ("api", "web", "postgres", "redis")}
    for values in containers.values():
        if values.get("inicio"):
            values["inicio"] = local(values["inicio"])
    ai = active["gemma"]
    since = ai.pop("ultima", 0)
    until = ai.pop("pausa", 0)
    running_until = ai.pop("esperar_hasta", 0)
    if since:
        ai["ultima_solicitud"] = local(since)
    status_ai = "activa" if age("gemma") else "revisar"
    if ai.get("procesando") and running_until >= current:
        status_ai = "procesando"
    elif age("gemma") and counters["pendientes"] and cost[0] >= ai.get("limite", 1):
        status_ai = "cuota local"
        ai["reintentar_desde"] = local(max(until, cost[2] + DAY))
    elif age("gemma") and until > current:
        status_ai = "en espera"
        ai["reintentar_desde"] = local(until)
    elif age("gemma") and counters["pendientes"] and ai.get("resultado") != "ok":
        status_ai = "procesando" if not since else "con pendientes"
    _, backfill = state(db, "backfill")
    if backfill:
        active["carga_inicial"] = status("backfill")
    last = has_samples(db) and db.execute("SELECT * FROM samples ORDER BY at DESC LIMIT 1").fetchone()
    recent = json.loads(last["metrics"]) if last else {}
    counters_ok = {g: all(k in recent for k in PSI if k.endswith("_" + g + "_ms")) for g in GROUPS}
    sampling = {"hace_s": (current - last["at"]) // 1000 if last else None, "presion": counters_ok,
                "disco_compartido": valid_disk(recent),
                "esperas_pg": "pg_at" in recent, "vigente": bool(last and 0 <= current-last["at"] <= 20000)}
    persistence, _ = storage.analysis(db, current-DAY, current)
    persistence["lector_conectado"] = age("feed") and active["feed"].get("redis") is True
    first_api = db.execute("SELECT min(seen) FROM events WHERE source='api' AND seen>=?",
                           (current-DAY,)).fetchone()[0]
    persistence["primera_api_disponible"] = local(first_api) if first_api else None
    if "ultima_copia" in persistence:
        persistence["ultima_copia"] = local(persistence["ultima_copia"])
    disk_stamp, disk_root = state(db, "disk_root")
    if disk_root:
        active["disco_raiz"] = {
            "hace_s": (current - disk_stamp) // 1000 if disk_stamp else None,
            **{k: disk_root[k] for k in ("uso_pct", "libre_mb", "total_mb") if k in disk_root},
        }
    return {"captura": "activa" if live else "revisar", "santiago": local(current),
            "ia": status_ai, "fuentes": active, "contenedores": containers,
            "muestreo": sampling, "redis_24h": persistence,
            "patrones": counters, "senales": {"total": count, "con_hipotesis": ready, "pendientes": count-ready},
            "llamadas_24h": cost[0], "tokens_reportados_24h": cost[1],
            "cobertura": flags, "base_mib": round(db.execute("PRAGMA page_count").fetchone()[0] / 256, 2)}


def resources(db, end, duration, series=False, redis_cycle=False):
    """PSI por intervalos solapados y esperas PG solo en instantes de la petición."""
    start = end - min(storage.WINDOW if redis_cycle else MAX_DELAY, duration or 0)
    peaks, waits, intervals = {}, {}, []
    disk = collections.Counter()
    fields = ("pg_wal_sync", "pg_wal_write", "pg_datafile")
    n, observed = 0, 0
    for row in db.execute("SELECT * FROM samples WHERE at BETWEEN ? AND ? ORDER BY at",
                          (start - PG_SKEW, end + MAX_SPAN)):
        at, span = row["at"], row["span"]
        data = json.loads(row["metrics"])
        item = {}
        overlap = at > start and at - span < end
        if overlap and valid_disk(data):
            counters = {k: data[k] for k in DISK}
            item.update(fin=local(at), intervalo_ms=span, disco=counters)
            disk.update(counters)
            disk.update(intervalos=1, muestreo_ms=span)
        if overlap and any(k in data for k in PSI):
            sample = {k: data[k] for k in PSI if k in data}
            for k, value in sample.items():
                name = k.removesuffix("_ms")
                peaks[name] = max(peaks.get(name, 0), round(value * 100 / span, 2))
            n += 1
            item.update(fin=local(at), intervalo_ms=span, presion_ms=sample)
        if "pg_at" in data and start <= data["pg_at"] <= end:
            pg = {k: data[k] for k in PG if k in data}
            # Algunas versiones nombran las esperas WAL de otra forma. Si la
            # suma no explica el total, un cero de subtipo no prueba ausencia.
            unknown = pg.get("pg_io", 0) - sum(pg.get(k, 0) for k in fields)
            if unknown > 0:
                pg["pg_io_sin_desglose"] = unknown
                pg = {k: v for k, v in pg.items() if k not in fields or v}
            for k, v in pg.items():
                waits[k] = max(waits.get(k, 0), v)
            observed += 1
            item.update(hora_pg=local(data["pg_at"]), pg=pg)
        if item and series:
            intervals.append(item)
    if waits.get("pg_io_sin_desglose"):
        waits = {k: v for k, v in waits.items() if k not in fields or v}
    info = {"intervalos": n, "presion_max_pct": peaks, "instantes_pg": observed, "maximo_pg": waits}
    if disk:
        info["disco_compartido"] = dict(disk)
    if intervals:
        info["detalle"] = intervals
    copy = None if redis_cycle else storage.overlap(db, end, duration)
    if copy:
        begin, finish, delayed = copy
        info["copia_redis"] = {"inicio": local(begin), "fin": local(finish), "avisos_aof": delayed}
        cycle = storage.linked_id(begin, finish)
        if db.execute("SELECT 1 FROM events WHERE id=?", (cycle,)).fetchone():
            info["copia_redis"]["ficha"] = cycle[:12]
    return info


def gps_readout(gps):
    """Describe las distancias de la ficha. Solo la API decide si se muestra la alerta."""
    radius = gps.get("radio_configurado_m")
    if not radius:
        return "Falta el radio de referencia para comparar las mediciones."
    before, after = gps.get("antes", {}), gps.get("despues", {})
    # Las mediciones agregadas por SQL están redondeadas. Ni un tiempo igual
    # al de la marca ni una distancia en el borde sirven para asegurar el cruce.
    a = before.get("distancia_m") if (before.get("s") or 0) < 0 else None
    b = after.get("distancia_m") if (after.get("s") or 0) > 0 else None
    outside = []
    for key, label in (("antes", "anterior"), ("despues", "posterior")):
        seconds = gps.get(key + "_distante", {}).get("s")
        if seconds is not None:
            offset = f"{abs(seconds):.2f}".replace(".", ",")
            outside.append(f"La muestra {label} está a {offset} s del escaneo.")
    if outside:
        return " ".join(outside) + " El contraste necesita una muestra en los 15 s de cada lado."
    if a is None and b is None:
        return "Faltan las dos muestras vecinas para contrastar el GPS."
    if a is None or b is None:
        return "Falta la muestra " + ("anterior" if a is None else "posterior") + " para contrastar el GPS."
    mark = gps.get("marca", {}).get("distancia_m")
    if mark is None or mark < radius:
        return "La distancia de la marca no permite reproducir el aviso con el radio actual."
    if radius in (a, b, mark):
        return "Hay una medición redondeada en el límite del radio. Revisar la precisión."
    if max(a, b) < radius:
        return ("Las dos posiciones vecinas están dentro del radio. Es compatible con un salto aislado. "
                "Comprobar también los márgenes de precisión, la velocidad y la firma NFC.")
    if min(a, b) > radius:
        return "Las dos posiciones vecinas están fuera del radio. Revisar la traza y la ubicación del punto."
    return "Solo la posición " + ("anterior" if a < radius else "posterior") + " está dentro del radio."


def describe(e):
    d, code = e["datos"], e["evento"]
    if code == "guard_refresh_recovered":
        return ("El servidor reconoció un reintento de renovación y recuperó la sesión del guardia. "
                "Comprobar si hubo peticiones posteriores con error de autenticación.")
    if code in ("api_lenta", "espera_bd"):
        facts = [f"{label} {d[key]} ms" for key, label in (
            ("ms", "total"), ("espera_bd_ms", "espera por conexión"), ("transaccion_ms", "transacción"))
            if d.get(key) is not None]
        return ("Respuesta HTTP " + str(d.get("http", "sin estado")) + ". " + ", ".join(facts) +
                ". La transacción incluye el trabajo de la aplicación.")
    if d.get("peticion_asociada"):
        return ("Otra señal de la petición " + d["peticion_asociada"] + " (" + d["resultado_peticion"]
                + "). Contarla una sola vez al evaluar el impacto.")
    if code == "conexion_interrumpida":
        if d.get("otra_carga"):
            return ("Se interrumpió la carga. Luego se aceptó una foto para la misma marca. "
                    "No se puede confirmar que fuera el mismo archivo.")
        return "La conexión terminó sin respuesta completa. Verificar el reenvío y el resultado de la ronda."
    if code == "GuardScan.sin_acuse":
        if d.get("reenvio_marca") == "duplicado":
            tenths = d.get("espera_envio_decimas")
            wait = f"El aviso apareció tras {tenths // 10},{tenths % 10} s de espera. " if type(tenths) is int else ""
            return (wait + "El servidor ya tenía la marca NFC cercana al recibir su reintento. "
                    "El vínculo con el aviso es temporal.")
        if d.get("nfc_cercano_s") is not None:
            return "Faltó la confirmación. Hay un NFC firmado cercano, que podría ser otro intento."
        return "El teléfono no recibió confirmación a tiempo. Revisar marcas y sincronización."
    if code in ("NfcBridgeError", "GuardScan.lector_error"):
        note = "Venció la espera del lector." if d.get("detalle") == "timeout" else "Aviso del lector."
        if d.get("aviso_cercano"):
            note += " Otro aviso en menos de un segundo podría ser del mismo intento."
        if d.get("siguiente_nfc"):
            note += (" Después se aceptó un NFC en esta ronda. "
                     "No prueba que fuera la misma etiqueta.")
        return note
    if code in ("lectura_bd_fallida", "inspeccion_inconclusa"):
        return "El monitor no pudo consultar la fuente. Esto no demuestra una caída de la aplicación."
    if code == "copia_redis_con_demora":
        note = "Durante una copia de Redis hubo peticiones de 4 s o más."
        if d.get("espera_wal"):
            note += " PostgreSQL esperaba que el disco confirmara la escritura del registro de transacciones."
        return note + " Comprobar si el almacenamiento es compartido."
    if code == "AndroidLowMemory":
        return "Android atribuyó una salida a presión de memoria. Esto no demuestra una fuga."
    if code == "AndroidSystemExit":
        return "Salida registrada por el sistema. No fue clasificada como caída fatal."
    if code == "WebViewRendererKilled":
        return "Android terminó el proceso de renderizado del WebView. La causa requiere contraste."
    if code == "fuera_de_radio_gps":
        return "Marca aceptada con observación. " + gps_readout(d.get("gps", {}))
    if code in ("sin_fix_gps", "gps_impreciso"):
        return "Se aceptó la marca. La posición GPS faltaba o tenía precisión insuficiente."
    if code == "sync_rechazado":
        return "La operación sincronizada fue rechazada. Verificar si hubo un reintento válido."
    if code == "sync_duplicado":
        return "El servidor reconoció el reenvío de una operación que ya estaba registrada."
    if code in ("vencida", "incompleta", "cierre_sin_marcas"):
        return "Resultado de la ronda. No permite atribuir por sí solo un fallo técnico."
    if code in ("http_4xx", "http_5xx"):
        return (f"Respuesta HTTP {d.get('http', 'sin estado')}. Revisar la petición y los reintentos "
                "antes de concluir si se registró la operación.")
    if code == "GuardScan.rechazo":
        return "El teléfono informó un rechazo. Contrastar la respuesta HTTP con las marcas de la ronda."
    if code == "NfcReaderRecovered":
        return "El lector informó una recuperación. Comprobar si luego se recibió la marca NFC."
    if code == "AndroidANR":
        return "Android detectó que la app dejó de responder. Revisar la secuencia anterior y el siguiente arranque."
    if code == "marca_tardia":
        return "La marca llegó con retraso. Comparar hora de captura, recepción y estado del cierre."
    if code == "copia_redis_fallida":
        return "Redis informó que el guardado falló. Revisar el almacenamiento y la siguiente copia."
    if code == "disco_lleno":
        return (f"El disco raíz del servidor superó el 90 % de uso ({d.get('uso_pct', '?')} %, "
                f"{d.get('libre_mb', '?')} MiB libres). Liberar espacio antes de que se bloquee en solo lectura.")
    if code == "disco_con_poco_espacio":
        return (f"El disco raíz del servidor superó el 80 % de uso ({d.get('uso_pct', '?')} %, "
                f"{d.get('libre_mb', '?')} MiB libres). Revisar Docker, logs y respaldos locales.")
    if e.get("nivel") in ("aviso", "revisar", "critico"):
        return {
            "app": "Hay una señal del teléfono. Contrastar la versión, la secuencia y el estado de la ronda.",
            "api": "Aviso del servidor. Buscar el resultado de la petición y los reintentos asociados.",
            "scan": "Marca registrada con una observación. Revisar las condiciones de la lectura.",
            "mail": "Incidencia de correo. Verificar la entrega antes de reenviar.",
            "host": "Incidencia del servidor. Contrastar el estado del contenedor con sus reinicios.",
            "web": "El servidor web registró un error. Revisar el estado del servicio en ese intervalo."
        }.get(e.get("origen"), "Señal sin causa confirmada. Contrastar con el resto de la ficha.")
    return ""


# El log de error y la terminación HTTP pueden llegar en cualquier orden. Un
# identificador repetido, otra empresa o una coincidencia tardía no dan contexto.
JOIN_SCAN = """ LEFT JOIN events r ON r.id=CASE WHEN e.source='api' AND e.area='sistema'
    AND e.tenant<>'' AND e.ref<>'' AND e.patrol='' THEN
    (SELECT CASE WHEN count(*)=1 THEN min(b.id) END FROM events b
      WHERE b.ref=e.ref AND b.source='api' AND b.area<>'sistema' AND b.tenant=e.tenant
        AND b.seen BETWEEN e.seen-5000 AND e.seen+5000) END
    LEFT JOIN events s ON e.source='api' AND coalesce(r.area,e.area) IN ('foto','validar_gps')
    AND s.id=json_extract(coalesce(r.details,e.details),'$.vinculo') AND s.source='scan' AND s.tenant=e.tenant
    AND (coalesce(r.patrol,e.patrol)='' OR coalesce(r.patrol,e.patrol)=s.patrol) """


def related(db, e, details):
    link = details.pop("vinculo", None)
    if e["related_id"]:
        details.update(peticion_asociada=e["related_id"][:12], resultado_peticion=e["related_code"],
                       flujo_peticion=e["related_area"])
    if (e["code"] in ("NfcBridgeError", "GuardScan.lector_error")
            and e["tenant"] and e["ronda"] and not details.get("reloj_incierto")):
        other = db.execute("""SELECT id,at FROM events WHERE tenant=? AND patrol=? AND
            source='app' AND code IN ('NfcBridgeError','GuardScan.lector_error') AND code<>?
            AND at BETWEEN ? AND ? AND json_extract(details,'$.reloj_incierto') IS NULL LIMIT 2""",
            (e["tenant"], e["ronda"], e["code"], e["at"]-999, e["at"]+999)).fetchall()
        if len(other) == 1:
            details.update(aviso_cercano=other[0]["id"][:12], diferencia_ms=other[0]["at"]-e["at"])
        scan = db.execute("""SELECT id,at,point FROM events WHERE tenant=? AND patrol=? AND
            source='scan' AND json_extract(details,'$.metodo')='nfc' AND at>? AND
            json_extract(details,'$.reloj_incierto') IS NULL ORDER BY at LIMIT 1""",
            (e["tenant"], e["ronda"], e["at"])).fetchone()
        if scan:
            details.update(siguiente_nfc=scan["id"][:12], siguiente_punto=scan["point"],
                           siguiente_nfc_ms=scan["at"]-e["at"])
    if (e["code"] == "conexion_interrumpida" and e["area"] == "foto" and link
            and e["tenant"] and e["ronda"]):
        other = db.execute("""SELECT id,seen FROM events WHERE seen>? AND seen<=? AND
            source='api' AND tenant=? AND area='foto' AND code<>'conexion_interrumpida'
            AND json_extract(details,'$.metodo')='POST' AND json_extract(details,'$.http') BETWEEN 200 AND 299
            AND json_extract(details,'$.vinculo')=? ORDER BY seen LIMIT 1""",
            (e["seen"], e["seen"] + 90000, e["tenant"], link)).fetchone()
        if other:
            details.update(otra_carga=other["id"][:12], otra_carga_ms=other["seen"] - e["seen"])


def select_events(db, args, labels, *, group_keys=False):
    start = args.desde if args.desde is not None else now() - int(args.horas * 3600000)
    end = args.hasta if args.hasta is not None else now() + 60000
    stamp = "e.seen" if args.recepcion else "e.at"
    filters = [stamp + ">=?", stamp + "<?"]
    params = [start, end]
    if args.ficha:
        if not re.fullmatch("[0-9a-f]{8,32}", args.ficha):
            raise SystemExit("Indica al menos 8 caracteres de la referencia.")
        matches = db.execute("SELECT e.id,e.tenant,coalesce(s.patrol,r.patrol,e.patrol) patrol,e.ref FROM events e"
                             + JOIN_SCAN + "WHERE e.id LIKE ? LIMIT 2",
                             (args.ficha + "%",)).fetchall()
        if len(matches) != 1:
            raise SystemExit("Referencia inexistente o ambigua.")
        m = matches[0]
        filters, params = ["e.id=?"], [m["id"]]
        if m["tenant"] and m["patrol"]:
            filters = ["e.tenant=? AND coalesce(s.patrol,r.patrol,e.patrol)=?"]
            params = [m["tenant"], m["patrol"]]
        elif m["ref"]:
            filters = ["e.tenant=? AND e.ref=?"]
            params = [m["tenant"], m["ref"]]
    elif not args.todos:
        filters.append("e.level>=?")
        params.append(LEVELS.index(args.nivel))
    if args.codigo:
        filters.append("e.code LIKE ?")
        params.append("%" + args.codigo + "%")
    if args.version:
        filters.append("e.version=?")
        params.append(args.version)
    if args.peticion:
        if not uid(args.peticion):
            raise SystemExit("Se necesita el UUID de la petición.")
        filters.append("e.ref=?")
        params.append(args.peticion)
    sql = """SELECT e.*,coalesce(nullif(e.site,''),s.site,p.site,'') AS site_id,
        coalesce(s.patrol,r.patrol,e.patrol) AS ronda,coalesce(s.point,e.point) AS posicion,
        r.id AS related_id,r.code AS related_code,r.area AS related_area,
        c.result,c.model,c.analyzed,c.failure FROM events e""" + JOIN_SCAN + """
        LEFT JOIN events p ON e.site='' AND coalesce(r.patrol,e.patrol)<>'' AND p.source='round'
          AND p.tenant=e.tenant AND p.patrol=coalesce(r.patrol,e.patrol)
        LEFT JOIN cases c ON c.pattern=e.pattern WHERE """ + " AND ".join(filters)
    sql += " ORDER BY " + stamp + (" ASC" if args.ficha else " DESC")
    with_samples = has_samples(db)
    for e in db.execute(sql, params):
        tenant = labels.get(e["tenant"], e["tenant"][:8] or "sin atribuir")
        site = labels.get(e["site_id"], e["site_id"][:8] or "sin atribuir")
        if args.recinto and fold(args.recinto) not in fold(site):
            continue
        if args.empresa and fold(args.empresa) not in fold(tenant):
            continue
        details = json.loads(e["details"])
        related(db, e, details)
        name = details.get("lugar") or ("ronda" if e["site_id"] else "sin atribuir")
        if "inicio" in details:
            details["inicio"] = local(details["inicio"])
        item = compact(dict(ficha=e["id"][:12], hora=local(e["at"]), recibido=local(e["seen"]),
                 empresa=tenant, recinto=site, atribucion=name, punto=e["posicion"],
                 punto_temporal=bool(e["posicion"] and e["source"] == "app"), ronda=e["ronda"][:12],
                 version=e["version"], origen=e["source"], nivel=LEVELS[e["level"]],
                 evento=e["code"], flujo=e["area"], peticion=e["ref"]))
        item["datos"] = details
        if with_samples and e["source"] == "api" and e["level"] > 0 and details.get("ms") is not None:
            item["recursos"] = resources(db, e["seen"], details["ms"], series=bool(args.ficha))
        elif with_samples and e["code"] == "copia_redis_con_demora":
            item["recursos"] = resources(db, e["seen"], details["duracion_copia_ms"],
                                         series=bool(args.ficha), redis_cycle=True)
        note = describe(item)
        if note:
            item["lectura"] = note
        if e["result"]:
            item["ia"] = {**json.loads(e["result"]), "modelo": e["model"], "analizado": local(e["analyzed"])}
        elif e["pattern"]:
            item["ia"] = {"estado": e["failure"] or "pendiente"}
        if group_keys:
            item["_key"] = (e["tenant"], e["site_id"], e["pattern"], e["code"], e["area"], e["level"])
        yield item


def summarize(db, args, labels):
    """Una entrada por empresa, recinto y patrón, sin contar dos veces una fila."""
    groups = {}
    timestamp = "recibido" if args.recepcion else "hora"
    for item in select_events(db, args, labels, group_keys=True):
        key = item.pop("_key")
        if key not in groups:
            groups[key] = {k: item[k] for k in ("empresa", "recinto", "evento", "nivel", "flujo",
                          "version", "ficha", "ia", "lectura", "recursos") if k in item}
            groups[key].update(cantidad=0, ultima=item[timestamp])
        group = groups[key]
        group["cantidad"] += 1
        group["primera"] = item[timestamp]
    return sorted(groups.values(), key=lambda r: (LEVELS.index(r["nivel"]), r["cantidad"]), reverse=True)


def print_note(item):
    if "lectura" in item:
        prefix = "Lectura local de la última ficha" if "cantidad" in item else "Lectura local"
        print(" ", prefix, "·", item["lectura"])
    data = item.get("recursos")
    if data:
        copy = data.get("copia_redis")
        if copy:
            print("  Coincide con copia de Redis ·", copy["inicio"], "a", copy["fin"],
                  "· avisos de demora AOF durante la copia", copy["avisos_aof"])
            if copy.get("ficha"):
                print("  Ficha de la copia ·", copy["ficha"])
        disk = data.get("disco_compartido")
        if disk:
            def mib(group):
                return f"{disk['escritura_' + group + '_bytes']/1048576:.2f}".replace(".", ",")
            print(f"  Escrituras en {disk['intervalos']} intervalos ({disk['muestreo_ms']} ms) ·",
                  f"disco {mib('disco')} MiB · Redis {mib('redis')} MiB · PostgreSQL {mib('postgres')} MiB")
            print(f"  Sincronizaciones del disco finalizadas {disk['sincronizaciones']} ·",
                  f"tiempo acumulado {disk['sincronizacion_ms']} ms")
        if data["intervalos"]:
            peaks = ", ".join(f"{k} {v} %" for k, v in data["presion_max_pct"].items() if v > 0)
            print("  Presión máxima por intervalo ·", peaks or "sin espera medible en los contadores disponibles")
        if data["instantes_pg"]:
            print("  PostgreSQL · muestras", data["instantes_pg"], "· máximos", data["maximo_pg"])
        if data["intervalos"] or data["instantes_pg"] or disk:
            print("  Datos compartidos con otras peticiones. La coincidencia temporal no prueba la causa.")
        if not data["instantes_pg"]:
            print("  Sin medición de PostgreSQL durante el intervalo.")
    ai = item.get("ia")
    if ai and ai.get("hipotesis"):
        print(f"  Hipótesis de Gemma ({ai['confianza']})", ai["hipotesis"])
        print("  Comprobar", ai["verificar"])
    elif ai:
        reason = {"http_503_capacidad": "en espera por capacidad de Google",
                  "http_503": "proveedor temporalmente no disponible",
                  "http_429": "límite temporal del proveedor",
                  "proyeccion_local": "solo local, campos sin aprobar para el envío",
                  "tiempo_agotado": "pendiente de reintento por demora",
                  "limite_salida": "el modelo alcanzó el límite de salida, queda pendiente",
                  "respuesta_interrumpida": "respuesta interrumpida por el proveedor",
                  "incompleta": "pendiente de una respuesta válida"}
        print("  Gemma ·", reason.get(ai["estado"], ai["estado"]))


def main():
    cli = argparse.ArgumentParser(description="Registro operativo de SentryCore. Horas locales de Santiago.")
    cli.add_argument("--estado", action="store_true")
    cli.add_argument("--horas", type=float, default=24)
    cli.add_argument("--desde", type=date)
    cli.add_argument("--hasta", type=date, help="Límite final excluido")
    cli.add_argument("--recepcion", action="store_true", help="Filtrar por recepción en el servidor")
    cli.add_argument("--empresa")
    cli.add_argument("--recinto")
    cli.add_argument("--codigo")
    cli.add_argument("--version")
    view = cli.add_mutually_exclusive_group()
    view.add_argument("--ficha", help="Muestra el contexto de la ronda o de la petición")
    view.add_argument("--resumen", action="store_true", help="Agrupar por empresa, recinto y patrón")
    cli.add_argument("--peticion", help="UUID de petición. Combinar con --todos para incluir éxitos")
    cli.add_argument("--nivel", choices=LEVELS, default="aviso")
    cli.add_argument("--todos", action="store_true", help="Incluye muestras normales")
    cli.add_argument("--limite", type=int, help="Máximo de filas. 0 sin límite. Por defecto 30 o la ficha completa")
    cli.add_argument("--json", action="store_true")
    args = cli.parse_args()
    if args.limite is None:
        args.limite = 0 if args.ficha else 30
    if not 0 < args.horas <= 336 or args.limite < 0:
        cli.error("Se admiten hasta 336 horas y un límite de filas no negativo.")
    db = connect(DB, True)
    if args.estado:
        print(json.dumps(health(db, now()), indent=2, ensure_ascii=False))
        return
    labels = json.loads(LABELS.read_text()) if LABELS.exists() else {}
    counts, shown = collections.Counter(), []
    rows = summarize(db, args, labels) if args.resumen else select_events(db, args, labels)
    for item in rows:
        counts[item["evento"]] += item.get("cantidad", 1)
        if not args.limite or len(shown) < args.limite:
            shown.append(item)
    if args.json:
        key = "resumen" if args.resumen else "registros"
        print(json.dumps({"estado": health(db, now()), "conteo": counts, key: shown}, ensure_ascii=False))
        return
    h = health(db, now())
    print(f"SentryCore  ·  Santiago  ·  Captura {h['captura']}  ·  IA {h['ia']}")
    noun = "grupo" if args.resumen else "registro"
    size, total = len(shown), sum(counts.values())
    print(f"{total} {'señal' if total == 1 else 'señales'}  ·  {size} {noun}{'' if size == 1 else 's'} en pantalla")
    if total > 1:
        print("Varias señales pueden corresponder a un intento.")
    print("  ".join(f"{k} ×{v}" for k, v in counts.most_common()))
    for item in shown:
        print()
        if args.resumen:
            print(item["nivel"], "·", item["empresa"], "/", item["recinto"], "·",
                  item["evento"], "×", item["cantidad"], "·", item.get("version", "—"))
            print("  Desde", item["primera"], "hasta", item["ultima"], "· Última ficha", item["ficha"])
            print_note(item)
            continue
        print(item["hora"], "·", item["empresa"], "/", item["recinto"], "·", item["evento"],
              "·", item.get("version", "—"), "·", item["ficha"])
        if item.get("punto"):
            print("  Punto cercano por tiempo" if item["punto_temporal"] else "  Punto", item["punto"])
        print("  Recepción", item["recibido"], "·", item["flujo"], "·", item["atribucion"])
        if item.get("peticion"):
            print("  Petición", item["peticion"])
        if item["datos"]:
            print("  Datos", json.dumps(item["datos"], ensure_ascii=False))
        print_note(item)


if __name__ == "__main__":
    main()
