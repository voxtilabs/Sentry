"""Proyección estricta de eventos técnicos. No conservar líneas de log crudas."""
from datetime import datetime
import hashlib
import json
import math
import re

UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
ID = re.compile(UUID)
VERSION = re.compile(r"\d{1,3}\.\d{1,3}\.\d{1,4}", re.ASCII)
APP = set("""AndroidJavaCrash AndroidNativeCrash AndroidInitializationFailure AndroidANR
AndroidLowMemory AndroidSystemExit NativeCrash GuardScan.sin_acuse GuardScan.lector_error
GuardScan.memoria GuardScan.rechazo NfcBridgeError NfcReaderRecovered WebViewRendererCrash
WebViewRendererKilled AppError""".split())
FLAGS = set("""fuera_de_radio_gps gps_impreciso sin_fix_gps fuera_de_turno reloj_desfasado
velocidad_imposible dispositivo_duplicado firma_dispositivo_ausente""".split())
APP_DETAILS = set("""timeout solicitud-en-pausa reinicio-lector-fallido ocupado conexion-perdida
radio-apagada desconocido resource_limit signal dependency_died unspecified""".split())
STEPS = set("""lector_error lector leido en_cola envio confirmado rechazo acuses sin_acuse
sin_red oculta visible memoria""".split())
SYSTEM = set("""alerta_evento_fallo alertas_aviso_fallo alertas_deteccion_fallo auditoria_fallo
barrido_vencidas_fallo barrido_vencidas_ronda_fallo cache_informe_escritura_fallida
cache_informe_invalidacion_fallida checklist_falla_aviso_fallo correlacion_no_guardada
crash_report_envio_fallido crash_report_no_guardado crash_report_limitado envio_informe_no_encolado
escaneo_fuera_de_ruta evidencia_no_incluida_en_informe foto_obligatoria_no_resuelta
guard_refresh_recovered informe_barrido_fallo informe_rezagada_sin_encolar
metricas_cola_correo_no_disponible politica_foto_no_resuelta purga_retencion_fallo
purga_retencion_marca_fallida push_encolado_fallo rules_cache_failure scan_sync_queue_delayed
sync_atrasado_no_guardado sync_bitacora_fallo sync_conteo_reenvios_fallo sync_medicion_reloj_fallo
tenant_after_commit_failure""".split())
SERVICES = ("api", "web", "postgres", "redis")
LATE = {"dentro_de_la_ventana", "dentro_de_gracia", "fuera_de_plazo"}
# Las rutas enviadas por Internet pueden contener secretos en cualquier segmento.
# Solo sale el nombre del flujo de esta tabla y, si está presente, el UUID de ronda.
P = "(?P<patrol>" + UUID + ")"
S = "(?P<scan>" + UUID + ")"
ROUTES = [
    (fr"guard/patrols/{P}/scans/{S}/gps-context", "validar_gps"),
    (fr"guard/patrols/{P}/scans", "marcar"),
    (fr"guard/patrols/{P}/(finish-early|confirm-flow|free-roam/finish)", "cerrar"),
    (fr"guard/patrols/{P}/(start|pause|resume)", "estado_ronda"),
    (fr"geo/patrols/{P}/track", "traza"),
    (fr"geo/patrols/{P}/(?:gps-check|track-summary|battery)", "gps"),
    (fr"checklists/patrols/{P}/responses", "respuestas"),
    (fr"checklists/patrols/{P}/template", "tareas"),
    (fr"evidence/patrols/{P}/photos", "foto"),
    (fr"evidence/scans/{S}/photos", "foto"),
    (fr"evidence/events/{UUID}/photos", "foto"),
    (fr"guard/(?:routes|sites)/{UUID}/(?:voluntary-patrol|free-roam)", "iniciar"),
    (r"guard/shift/(start|end)", "jornada"),
    (r"guard/home", "inicio"),
    (r"guard/events(?:/.*)?", "novedades"),
    (r"guard/device-signing-key", "firma"),
    (r"sync/push", "sincronizar"),
    (r"observability/crash-reports", "telemetria"),
    (r"auth/refresh", "renovar"),
    (r"auth/.*", "sesion"),
    (r"visits/guard/.*(?:vehicle|plate|patente).*", "vehiculo"),
    (r"visits/guard(?:/.*)?", "visitas"),
    (r"reports(?:/.*)?", "informe"),
    (r"geo/.*", "gps"),
    (r"guard/.*", "guardia"),
    (r"checklists/.*", "tareas"),
    (r"evidence/.*", "evidencia"),
    (r"consent/.*", "permisos"),
]
ROUTES = [(re.compile(expr), name) for expr, name in ROUTES]
MOBILE_WRITES = {"marcar", "cerrar", "iniciar", "estado_ronda", "respuestas", "foto",
                 "sincronizar", "jornada", "traza", "visitas", "vehiculo", "novedades",
                 "firma", "renovar", "evidencia", "guardia"}
CODES = ("QueryFailedError", "TypeError", "RangeError", "ReferenceError", "SyntaxError",
         "TimeoutError", "AbortError", "Error", "RedisError")
# Las cifras son umbrales diagnósticos. No intervienen en las reglas del negocio.
SLOW_API_MS = 4000
SLOW_DB_MS = 1000
LEVELS = ("contexto", "aviso", "revisar", "critico")


def digest(*fields):
    return hashlib.sha256(json.dumps(fields, sort_keys=True, separators=(",", ":")).encode()).hexdigest()[:32]


def uid(value):
    return value if isinstance(value, str) and ID.fullmatch(value) else ""


def tag(value, options, default=""):
    return value if isinstance(value, str) and value in options else default


def number(value, low=0, high=10**9):
    return value if type(value) in (int, float) and low <= value <= high and math.isfinite(value) else None


def when(value):
    if not isinstance(value, str) or len(value) > 44:
        return None
    try:
        t = datetime.fromisoformat(value)
        if t.tzinfo is not None and 2000 <= t.year < 2100:
            return int(t.timestamp() * 1000)
    except (ValueError, OverflowError):
        pass
    return None


def compact(obj):
    return {k: v for k, v in obj.items() if v is not None and v not in ("", [], {})}


def event(eid, source, seen, code, level=0, *, at=None, tenant="", site="", patrol="",
          point=None, ref="", version="", area="", **details):
    return dict(id=eid, source=source, seen=seen, at=at or seen, code=code, level=level,
                tenant=uid(tenant), site=uid(site), patrol=uid(patrol), ref=uid(ref),
                point=number(point, 1, 10000), version=version, area=area,
                details=compact(details))


def gps_info(data):
    samples = {}
    for sample in (data.get("gps") or [])[:3]:
        key = tag(sample.get("phase"), ("antes", "marca", "despues", "antes_distante", "despues_distante"))
        if key:
            limit = 60 if key.endswith("_distante") else 15
            samples[key] = compact({
                "s": number(sample.get("dt"), -limit, limit),
                "llega_s": number(sample.get("arrived"), -3600, 86400),
                "error_m": number(sample.get("precision"), 0, 5000),
                "distancia_m": number(sample.get("distance"), 0, 21000000),
            })
    radius = str(data.get("radius") or "")
    if samples and re.fullmatch(r"[0-9]{1,4}", radius):
        samples["radio_configurado_m"] = int(radius)
    return samples


def database(d):
    src, tenant, rowid = d.get("src"), uid(d.get("tenant")), uid(d.get("id"))
    seen, at = when(d.get("seen")), when(d.get("at"))
    if not tenant or not rowid or not seen:
        return None
    base = dict(eid=digest(src, tenant, rowid), source=src, tenant=tenant, site=d.get("site"),
                patrol=d.get("patrol"), seen=seen, at=at, point=d.get("point"))
    if at and (at > seen + 60000 or at < seen - 7 * 86400000):
        base.update(at=seen, reloj_incierto=True)
    if src == "app":
        code = tag(d.get("code"), APP, "AppError")
        fatal = d.get("fatal") is True
        version = d.get("version") or ""
        android = d.get("android") or ""
        detail = d.get("detail")
        near = number(d.get("near_seconds"), -12, 12)
        level = 3 if fatal or code == "AndroidANR" else 1 if code in (
            "AndroidSystemExit", "NfcReaderRecovered") else 2
        return event(**base, code=code, level=level, fatal=fatal,
                     area="movil", version=version if VERSION.fullmatch(version) else "",
                     android=android if re.fullmatch(r"(?:API )?[0-9]{1,2}(?:\.[0-9]{1,2})?", android) else "",
                     lugar=tag(d.get("place"), {"ronda", "turno", "nfc_cercano"}),
                     detalle=tag(detail, APP_DETAILS),
                     http=int(detail) if re.fullmatch(r"[1-5]\d\d", str(detail), re.ASCII) else None,
                     nfc_cercano_s=near,
                     espera_envio_decimas=number(d.get("wait_tenths"), 0, 600) if code == "GuardScan.sin_acuse" else None,
                     recepcion_menos_aviso_s=number(d.get("receipt_delta"), -86400, 604800) if near is not None else None,
                     reenvio_marca=tag(d.get("repeat"), {"duplicado", "aplicado"}) if near is not None else "",
                     pasos=[s for s in (d.get("steps") or [])[:20] if tag(s, STEPS)])
    if src == "scan":
        flags = sorted(set(tag(f, FLAGS, "otra_observacion") for f in (d.get("flags") or [])[:14]))
        code = "marca_aceptada"
        if flags:
            code = "fuera_de_radio_gps" if "fuera_de_radio_gps" in flags else flags[0]
        return event(**base, code=code, level=1 if flags else 0, area="marcar",
                     metodo=tag(d.get("method"), {"nfc", "qr"}), observaciones=flags,
                     precision_m=number(d.get("precision_m"), 0, 5000),
                     demora_ms=(seen - at) if at else None, gps=gps_info(d))
    if src == "round":
        code = tag(d.get("code"), {"incompleta", "vencida", "completada", "pausada", "en_curso"}, "otra_ronda")
        count = number(d.get("marked"))
        level = 1 if code in ("incompleta", "vencida") else 0
        if count == 0 and code in ("incompleta", "completada"):
            code, level = "cierre_sin_marcas", 2
        return event(**base, code=code, area="ronda", level=level, inicio=when(d.get("started")),
                     marcas=count, previstos=number(d.get("expected")), gps_total=number(d.get("gps")),
                     respuestas=number(d.get("answers")), fotos=number(d.get("photos")),
                     cumplimiento=number(d.get("pct"), 0, 100))
    if src == "sync":
        code = tag(d.get("code"), {"rechazado", "duplicado", "aplicado"}, "otro")
        return event(**base, code="sync_" + code, level=2 if code == "rechazado" else 0,
                     area="sincronizar", intentos=number(d.get("attempts")),
                     operacion=tag(d.get("detail"), {"scan", "photo", "event", "visit", "visit-exit", "checklist", "finish"}),
                     motivo=tag(d.get("reason"), {"sesion", "punto", "plazo", "permiso", "otro"}))
    if src == "late":
        return event(**base, code="marca_tardia", level=1, area="sincronizar",
                     minutos=number(d.get("minutes")), clase=tag(d.get("code"), LATE))
    if src == "mail":
        return event(**base, code="correo_" + tag(d.get("code"), {"fallido", "rebotado", "reclamo"}, "error"),
                     level=2, area="informe")
    return None


def route(path, tenant):
    safe = path.split("?", 1)[0].strip("/")
    for expr, name in ROUTES:
        matched = expr.fullmatch(safe.removeprefix("api/"))
        if matched:
            parts = matched.groupdict()
            # Solo enlaza filas técnicas de la misma empresa. No conservar el ID de la foto o de la marca.
            link = digest("scan", tenant, parts["scan"]) if tenant and parts.get("scan") else ""
            return name, parts.get("patrol", "") if tenant else "", link
    return "otra", "", ""


def logrow(source, raw):
    stamp, _, payload = raw.partition(" ")
    ts = when(stamp)
    if not ts:
        return None
    key = digest(source, stamp, payload)
    if source == "web":
        if re.search(r"(?:UnhandledPromiseRejection|uncaughtException|(?:Type|Range|Reference)?Error:|⨯ )", payload):
            return event(key, source, ts, "error_web", 2, area="web")
        return None
    if not payload.startswith("{"):
        return None
    d = json.loads(payload)
    if not isinstance(d, dict):
        return None
    name, ref, tenant = d.get("event"), uid(d.get("request_id")), uid(d.get("tenant_id"))
    base = dict(eid=key, source=source, seen=ts, ref=ref, tenant=tenant)
    if name in ("request_completed", "request_aborted"):
        area, patrol, scan_link = route(d.get("path") or "", tenant)
        method = tag(d.get("method"), {"GET", "POST", "PATCH", "DELETE", "PUT"})
        status = number(d.get("status_code"), 100, 599)
        duration = number(d.get("duration_ms"))
        wait = number(d.get("tenant_connection_wait_ms"))
        tx = number(d.get("tenant_transaction_ms"))
        level, code = 0, "http_ok"
        if name == "request_aborted":
            level, code = 2 if area in MOBILE_WRITES else 1, "conexion_interrumpida"
        elif not status:
            return None
        elif status >= 500:
            level, code = 3, "http_5xx"
        elif status >= 400:
            # No tratar sondeos o permisos de una ruta desconocida como incidentes del guardia.
            level = 2 if method in ("POST", "PUT", "PATCH") and area in MOBILE_WRITES else 0
            if status == 429 and area != "otra":
                level = max(level, 1)
            if method == "GET" and area in {"validar_gps","tareas","inicio"} and tenant and status not in (401, 404):
                level = max(level, 1)
            code = "http_4xx"
        elif (wait or 0) >= SLOW_DB_MS:
            level, code = 2, "espera_bd"
        elif (duration or 0) >= SLOW_API_MS:
            level, code = 1, "api_lenta"
        if area == "otra" and not level:
            return None
        return event(**base, code=code, area=area, level=level, patrol=patrol, vinculo=scan_link,
                     metodo=method, http=status, ms=duration, espera_bd_ms=wait, transaccion_ms=tx)
    msg = d.get("message")
    if not isinstance(msg, str):
        return None
    obj = {}
    if msg.startswith("{"):
        try:
            obj = json.loads(msg)
        except ValueError:
            pass
    if not isinstance(obj, dict):
        obj = {}
    label = tag(obj.get("event"), SYSTEM)
    # La renovación ocurre antes de abrir el contexto del tenant. Solo este
    # evento de AuthService identifica la empresa de la sesión ya verificada.
    if (label == "guard_refresh_recovered" and d.get("context") == "AuthService"
            and d.get("tenant_id") is None):
        base["tenant"] = uid(obj.get("tenant_id"))
    severity = d.get("level")
    if not label and severity not in ("error", "fatal", "warn"):
        return None
    if not label:
        label = "error_api" if severity != "warn" else "aviso_api"
    result = re.match(r"^([a-zA-Z]+)(?: code=([A-Z0-9]{5}))?(?: |$)", msg)
    err = tag(result[1], CODES) if result else ""
    level = 3 if severity in ("error", "fatal") else 1 if label in ("guard_refresh_recovered","aviso_api") else 2
    return event(**base, code=label, area="sistema", level=level, clase=err,
                 sqlstate=result[2] if err == "QueryFailedError" else None,
                 patrol=uid(obj.get("patrol_id")) if tenant else "",
                 pendiente=number(obj.get("pending_jobs")), retraso_s=number(obj.get("lag_seconds")))
