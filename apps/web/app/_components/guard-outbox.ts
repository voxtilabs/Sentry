'use client';

import { DEFAULT_PATROL_RULES } from '@sentrycore/shared';

import { escribirJson, leerJson } from './guard-storage';
import { incidenciaRonda, pasoRonda } from './guard-scan-trace';
import { ensureFreshSession } from './use-session-refresh';
import { reflejarEnColaNativa } from './guard-native-outbox';
import { fijarServerId } from './guard-photo-store';
import { aplicarVeredictos as conciliarRonda, cargarEstadoRonda, guardarEstadoRonda } from './guard-shift-state';

/**
 * La única puerta a la API desde la pantalla del guardia (#91, #92, #94).
 *
 * Todo lo que el guardia hace pasa por acá, y por acá pasa una sola regla: lo
 * que no se pudo mandar NO se pierde ni se olvida, queda en la cola y se
 * reintenta. Las rondas ocurren en subterráneos y perímetros sin señal, así que
 * "falló la red" es una condición de trabajo normal, no un error.
 *
 * Cómo se decide entre mandar y encolar:
 *
 *   navigator.onLine === false   -> se encola sin intentar (el intento colgaría
 *                                   el botón 30 segundos por nada).
 *   la red falla (TypeError)     -> se encola: reintentar sirve.
 *   el servidor responde 401     -> se conserva para la próxima sesión válida.
 *   otro 4xx                     -> rechazo con el motivo de la API.
 *
 * La cola se envía por `POST /sync/push`, que aplica cada operación aislada y
 * devuelve un veredicto por operación: un escaneo inválido no bota a los otros
 * 39. La idempotencia es del dispositivo (`clientScanId` / `clientEventId`), así
 * que reenviar la cola completa es seguro.
 */

const CLAVE_COLA = 'sentrycore.guard.outbox.v1';
const ESPERA_BASE_MS = 2_000;
const ESPERA_MAX_MS = 60_000;

export type TipoOperacion = 'scan' | 'event';

export interface OperacionEnCola {
  clientId: string;
  type: TipoOperacion;
  patrolId?: string;
  payload: Record<string, unknown>;
  /** Hora del teléfono al encolar. Contra la del servidor da el tiempo sin señal. */
  queuedAt: string;
  intentos: number;
  estado: 'pendiente' | 'rechazada';
  motivo?: string;
}

export interface VeredictoSync {
  clientId: string;
  status: 'aplicado' | 'duplicado' | 'rechazado';
  reason?: string;
  serverId?: string;
  patrolClosed?: boolean;
  checkpointId?: string;
}

export interface EstadoCola {
  pendientes: number;
  rechazadas: OperacionEnCola[];
  sincronizando: boolean;
  ultimoEnvioAt?: string;
  /** Motivo técnico del último fallo de envío. No se muestra crudo al guardia. */
  ultimoFallo?: string;
}

export type PayloadEscaneo = {
  uid: string;
  method: 'nfc' | 'qr';
  clientScanId: string;
  scannedAt?: string;
  latitude?: number;
  longitude?: number;
  accuracyM?: number;
  deviceId?: string;
  signature?: string;
};

export type Criticidad = 'info' | 'baja' | 'media' | 'alta' | 'panico';

export type PayloadNovedad = {
  criticality: Criticidad;
  clientEventId: string;
  text?: string;
  patrolId?: string;
  reportedAt?: string;
  latitude?: number;
  longitude?: number;
  accuracyM?: number;
};

export interface RespuestaEscaneo {
  replay: boolean;
  /**
   * El punto ya tenía OTRO escaneo en esta ronda (no es el replay: ese es el
   * mismo escaneo reenviado). El registro nuevo se conserva; esto existe para
   * que la pantalla se lo DIGA al guardia, que antes repetía sin saber si el
   * primero contó.
   */
  alreadyScanned?: boolean;
  /** Hora del primer escaneo de ese punto, que es la que vale para el informe. */
  firstScannedAt?: string | null;
  alertSent: boolean;
  /** Id del escaneo en el servidor: es donde se cuelga la foto del punto. */
  scanId?: string | null;
  checkpoint: {
    id: string;
    name: string;
    kind: string;
    /**
     * Veredicto del servidor con el horario del recinto en ESTE instante. Manda
     * sobre la política que vino en `GET /guard/home`, que es una foto fija que
     * una ronda larga puede dejar vieja. `null`/ausente = no lo pudo resolver y
     * decide el teléfono.
     */
    photoRequired?: boolean | null;
  };
  anomalies: string[];
  progress: { scanned: number; expected: number; pct: number; missedCheckpointIds: string[] };
  patrol: { id: string; status: string; compliancePct: number | null };
}

export interface RespuestaNovedad {
  id?: string;
  replay: boolean;
  criticality: Criticidad;
  /** `false` = quedó registrada pero no había a quién avisar. Se dice tal cual. */
  notified: boolean;
}

export type Envio<T> =
  | { clase: 'confirmado'; respuesta: T }
  | { clase: 'encolado' }
  | { clase: 'rechazado'; mensaje: string; conservarEvidencia?: boolean };

// --------------------------------------------------------------- estado local

let cola: OperacionEnCola[] | null = null;
let sincronizando = false;
let sincronizacionActiva: Promise<void> | undefined;
let ultimoEnvioAt: string | undefined;
let ultimoFallo: string | undefined;
let fallos = 0;
let temporizador: number | null = null;
let autoSyncActivo = false;

const oyentesCola = new Set<(estado: EstadoCola) => void>();
const oyentesVeredicto = new Set<(veredictos: readonly VeredictoSync[]) => void>();

function cargar(): OperacionEnCola[] {
  cola ??= leerJson<OperacionEnCola[]>(CLAVE_COLA, []);
  return cola;
}

function guardar(siguiente: OperacionEnCola[]): boolean {
  cola = siguiente;
  const persistida = escribirJson(CLAVE_COLA, siguiente);
  notificar();
  return persistida;
}

export function estadoCola(): EstadoCola {
  const actual = cargar();
  return {
    pendientes: actual.filter((operacion) => operacion.estado === 'pendiente').length,
    rechazadas: actual.filter((operacion) => operacion.estado === 'rechazada'),
    sincronizando,
    ...(ultimoEnvioAt ? { ultimoEnvioAt } : {}),
    ...(ultimoFallo ? { ultimoFallo } : {}),
  };
}

function notificar(): void {
  const estado = estadoCola();
  for (const oyente of oyentesCola) oyente(estado);
}

/** Avisa de inmediato con el estado actual y devuelve la baja. */
export function suscribirCola(fn: (estado: EstadoCola) => void): () => void {
  oyentesCola.add(fn);
  fn(estadoCola());
  return () => {
    oyentesCola.delete(fn);
  };
}

/** Veredicto por operación de cada `POST /sync/push`, para reconciliar la ronda. */
export function suscribirVeredictos(fn: (veredictos: readonly VeredictoSync[]) => void): () => void {
  oyentesVeredicto.add(fn);
  return () => {
    oyentesVeredicto.delete(fn);
  };
}

export function encolar(operacion: {
  clientId: string;
  type: TipoOperacion;
  patrolId?: string;
  payload: Record<string, unknown>;
}, apiUrl = urlApi): void {
  if (cargar().some(item => item.clientId === operacion.clientId)) return;
  const queuedAt = new Date().toISOString();
  const persistida = guardar([
    ...cargar(),
    { ...operacion, queuedAt, intentos: 0, estado: 'pendiente' },
  ]);
  const respaldo = reflejarEnColaNativa(apiUrl, { ...operacion, queuedAt }).catch(() => false);
  if (persistida === false) {
    void respaldo.then(guardada => {
      if (!guardada && cargar().some(p => p.clientId === operacion.clientId && p.estado === 'pendiente')) {
        incidenciaRonda(apiUrl, 'memoria');
      }
    });
  }
  programar(ESPERA_BASE_MS);
}

/** Quita los avisos de operaciones rechazadas una vez que el guardia los leyó. */
export function descartarRechazadas(): void {
  guardar(cargar().filter((operacion) => operacion.estado !== 'rechazada'));
}

// ------------------------------------------------------------------ sincronía

/** La URL se fija al arrancar el auto-envío; los reintentos por timer la reusan. */
let urlApi = '/api';

function programar(ms: number): void {
  if (typeof window === 'undefined' || temporizador !== null) return;
  temporizador = window.setTimeout(() => {
    temporizador = null;
    void sincronizar(urlApi);
  }, ms);
}

function espera(): number {
  return Math.min(ESPERA_BASE_MS * 2 ** Math.max(fallos - 1, 0), ESPERA_MAX_MS);
}

/**
 * Reintento automático: al recuperar la red y al volver la pantalla al frente.
 * Un WebView en segundo plano no ejecuta timers, así que `visibilitychange` es
 * el disparador que de verdad funciona cuando el guardia vuelve a mirar.
 */
export function iniciarAutoSync(apiUrl: string): () => void {
  urlApi = apiUrl;
  if (typeof window === 'undefined' || autoSyncActivo) return () => undefined;
  autoSyncActivo = true;

  const alVolverLaRed = () => {
    fallos = 0;
    void sincronizar(apiUrl);
  };
  const alVolverAlFrente = () => {
    pasoRonda(document.visibilityState === 'visible' ? 'visible' : 'oculta');
    if (document.visibilityState === 'visible') void sincronizar(apiUrl);
  };

  window.addEventListener('online', alVolverLaRed);
  document.addEventListener('visibilitychange', alVolverAlFrente);
  void sincronizar(apiUrl);

  return () => {
    autoSyncActivo = false;
    window.removeEventListener('online', alVolverLaRed);
    document.removeEventListener('visibilitychange', alVolverAlFrente);
  };
}

export function sincronizar(apiUrl: string): Promise<void> {
  sincronizacionActiva ??= Promise.resolve().then(() => ejecutarSincronizacion(apiUrl)).finally(() => {
    sincronizacionActiva = undefined;
  });
  return sincronizacionActiva;
}

/** Un cierre puede dejar fotos pendientes, pero su porcentaje depende de los escaneos. */
export async function esperarEscaneosDeRonda(apiUrl: string, patrolId: string): Promise<void> {
  const pendientes = () => cargar().some(operacion =>
    operacion.patrolId === patrolId && operacion.type === 'scan' && operacion.estado === 'pendiente');
  if (!pendientes()) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      sincronizar(apiUrl),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 6_000); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (pendientes()) {
    throw new Error('Tus puntos siguen guardados. Espera a que se sincronicen y vuelve a terminar la ronda.');
  }
}

async function ejecutarSincronizacion(apiUrl: string): Promise<void> {
  const pendientes = cargar().filter((operacion) => operacion.estado === 'pendiente');
  if (!pendientes.length || sinRed()) return;

  sincronizando = true;
  ultimoFallo = undefined;
  notificar();
  try {
    const limite = DEFAULT_PATROL_RULES.syncMaxBatchSize;
    for (let offset = 0; offset < pendientes.length; offset += limite) {
      await empujar(apiUrl, pendientes.slice(offset, offset + limite));
    }
    fallos = 0;
    if (cargar().some(operacion => operacion.estado === 'pendiente')) programar(ESPERA_BASE_MS);
  } catch (causa) {
    fallos += 1;
    ultimoFallo = causa instanceof Error ? causa.message : 'fallo_desconocido';
    incidenciaRonda(apiUrl, 'sin_acuse', Number(/^sync_([0-9]{3})$/.exec(ultimoFallo)?.[1]));
    programar(espera());
  } finally {
    sincronizando = false;
    notificar();
  }
}

async function empujar(
  apiUrl: string,
  operaciones: readonly OperacionEnCola[],
): Promise<void> {
  const respuesta = await pedirApi(apiUrl, '/sync/push', {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceTime: new Date().toISOString(),
      operations: operaciones.map((operacion) => ({
        type: operacion.type,
        clientId: operacion.clientId,
        ...(operacion.patrolId ? { patrolId: operacion.patrolId } : {}),
        payload: operacion.payload,
        queuedAt: operacion.queuedAt,
      })),
    }),
  });

  // 413: el lote supera el máximo de la empresa (`syncMaxBatchSize`, que es una
  // regla del tenant). El tamaño no se cablea acá: se parte a la mitad hasta que
  // entre, y así sirve para cualquier valor que configure el admin.
  if (respuesta.status === 413 && operaciones.length > 1) {
    const mitad = Math.ceil(operaciones.length / 2);
    await empujar(apiUrl, operaciones.slice(0, mitad));
    await empujar(apiUrl, operaciones.slice(mitad));
    return;
  }
  if (respuesta.status === 400) {
    const error = (await respuesta.json().catch(() => null)) as { message?: unknown } | null;
    // Nest identifica la posición cuando falla la validación de una operación.
    // Los demás 400 se conservan como un fallo del lote.
    if (Array.isArray(error?.message) && error.message.length > 0) {
      const indices = error.message.map(mensaje => typeof mensaje === 'string'
        ? /^operations\.(\d+)\./.exec(mensaje)?.[1] : undefined);
      if (indices.every(indice => indice !== undefined && Number(indice) < operaciones.length)) {
        const invalidas = new Set(indices.map(Number));
        aplicarVeredictos(operaciones.filter((_, i) => invalidas.has(i)).map(({ clientId }) => ({
          clientId, status: 'rechazado', reason: 'El registro guardado tiene datos inválidos.',
        })));
        const validas = operaciones.filter((_, i) => !invalidas.has(i));
        if (validas.length) await empujar(apiUrl, validas);
        return;
      }
    }
  }
  if (!respuesta.ok) throw new Error(`sync_${respuesta.status}`);

  const cuerpo = (await respuesta.json()) as { results?: VeredictoSync[] };
  if (!Array.isArray(cuerpo?.results)) throw new Error('sync_sin_acuses');
  // Una respuesta tardía nunca puede confirmar operaciones incorporadas durante el envío.
  const porId = new Map<string, VeredictoSync | null>();
  for (const item of cuerpo.results) {
    if (!item || typeof item.clientId !== 'string') continue;
    porId.set(item.clientId, porId.has(item.clientId) ? null : item);
  }
  const veredictos: VeredictoSync[] = [];
  for (const { clientId } of operaciones) {
    const item = porId.get(clientId);
    if (!item) continue;
    if (item.status === 'rechazado') {
      veredictos.push({ clientId, status: 'rechazado',
        ...(typeof item.reason === 'string' ? { reason: item.reason } : {}) });
    } else if ((item.status === 'aplicado' || item.status === 'duplicado')
        && typeof item.serverId === 'string' && item.serverId.trim()
        && (item.checkpointId === undefined || typeof item.checkpointId === 'string')
        && (item.patrolClosed === undefined || typeof item.patrolClosed === 'boolean')) {
      veredictos.push(item);
    }
  }
  if (!veredictos.length) throw new Error('sync_sin_acuses');
  const eventos = new Set(operaciones.filter(operacion => operacion.type === 'event').map(operacion => operacion.clientId));
  // Persiste el enlace de las fotos de novedades antes de retirar el evento de la cola.
  await Promise.all(veredictos.map(async ({ clientId, serverId, status }) => {
    if (status !== 'rechazado' && serverId && eventos.has(clientId)) await fijarServerId(clientId, serverId);
  }));
  ultimoEnvioAt = new Date().toISOString();
  aplicarVeredictos(veredictos);
  pasoRonda('acuses');
  if (veredictos.some(v => v.status === 'rechazado')) incidenciaRonda(apiUrl, 'rechazo');
  if (veredictos.length !== operaciones.length) incidenciaRonda(apiUrl, 'sin_acuse');
}

function aplicarVeredictos(veredictos: readonly VeredictoSync[]): void {
  const porId = new Map(veredictos.map((veredicto) => [veredicto.clientId, veredicto]));
  const siguiente: OperacionEnCola[] = [];
  const porRonda = new Map<string, VeredictoSync[]>();

  for (const operacion of cargar()) {
    const veredicto = porId.get(operacion.clientId);
    if (!veredicto) {
      siguiente.push(operacion);
      continue;
    }
    if (operacion.patrolId) {
      const veredictosRonda = porRonda.get(operacion.patrolId) ?? [];
      veredictosRonda.push(veredicto);
      porRonda.set(operacion.patrolId, veredictosRonda);
    }
    // 'aplicado' y 'duplicado' son el mismo desenlace para el teléfono: el
    // trabajo está en el servidor y la operación sale de la cola.
    if (veredicto.status === 'rechazado') {
      siguiente.push({
        ...operacion,
        estado: 'rechazada',
        intentos: operacion.intentos + 1,
        ...(veredicto.reason ? { motivo: veredicto.reason } : {}),
      });
    }
  }
  // Los acuses pueden llegar mientras se muestra otra pantalla. Se persisten
  // antes de retirar las operaciones para que la ronda pueda recuperarlos.
  for (const [patrolId, veredictosRonda] of porRonda) {
    guardarEstadoRonda(conciliarRonda(cargarEstadoRonda(patrolId), veredictosRonda));
  }
  guardar(siguiente);
  for (const oyente of oyentesVeredicto) oyente(veredictos);
}

// -------------------------------------------------------------- envío directo

/**
 * Llamada a la API con la sesión fresca. `sentrycore_access` dura 15 minutos y una
 * ronda dura más: sin renovar antes, el escaneo del punto 5 se cae con 401.
 */
export async function pedirApi(
  apiUrl: string,
  ruta: string,
  init: RequestInit = {},
): Promise<Response> {
  // El límite de la petición incluye esperas por el bloqueo de otra pestaña.
  // Al vencer, el escaneo pasa a la cola sin cancelar la renovación compartida
  // ni emitir un segundo POST cuando por fin se libere el bloqueo.
  const signal = init.signal;
  if (!signal) {
    await ensureFreshSession(apiUrl);
  } else {
    if (signal.aborted) throw signal.reason;
    let cancelar!: () => void;
    const vencimiento = new Promise<never>((_, reject) => {
      cancelar = () => reject(signal.reason);
      signal.addEventListener('abort', cancelar, { once: true });
    });
    try {
      await Promise.race([ensureFreshSession(apiUrl), vencimiento]);
    } finally {
      signal.removeEventListener('abort', cancelar);
    }
    if (signal.aborted) throw signal.reason;
  }
  return fetch(`${apiUrl}${ruta}`, { ...init, credentials: 'include', cache: 'no-store' });
}

async function mensajeDeError(respuesta: Response, porDefecto: string): Promise<string> {
  const cuerpo = (await respuesta.json().catch(() => null)) as { message?: string } | null;
  return cuerpo?.message ?? porDefecto;
}

function sinRed(): boolean {
  return typeof navigator !== 'undefined' && !navigator.onLine;
}

export async function enviarEscaneo(
  apiUrl: string,
  patrolId: string,
  payload: PayloadEscaneo,
): Promise<Envio<RespuestaEscaneo>> {
  const encolarEste = (status?: number) => {
    if (sinRed()) pasoRonda('sin_red');
    else incidenciaRonda(apiUrl, 'sin_acuse', status);
    pasoRonda('en_cola');
    encolar({ clientId: payload.clientScanId, type: 'scan', patrolId, payload }, apiUrl);
    return { clase: 'encolado' as const };
  };
  if (sinRed()) return encolarEste();

  let respuesta: Response;
  try {
    pasoRonda('envio');
    respuesta = await pedirApi(apiUrl, `/guard/patrols/${patrolId}/scans`, {
      signal: AbortSignal.timeout(4_000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    return encolarEste();
  }

  if (respuesta.ok) {
    const dato = await respuesta.json().catch(() => null) as RespuestaEscaneo | null;
    if (!dato || dato.patrol?.id !== patrolId || typeof dato.patrol.status !== 'string'
        || typeof dato.checkpoint?.id !== 'string' || !dato.checkpoint.id
        || typeof dato.checkpoint.name !== 'string' || !Array.isArray(dato.anomalies)
        || !Array.isArray(dato.progress?.missedCheckpointIds) || !Number.isFinite(dato.progress.pct)
        || typeof dato.scanId !== 'string' || !dato.scanId) return encolarEste(respuesta.status);
    pasoRonda('confirmado');
    return { clase: 'confirmado', respuesta: dato };
  }
  if ([401, 408, 429].includes(respuesta.status) || respuesta.status >= 500) return encolarEste(respuesta.status);

  // Una página de error del proxy no es una decisión de negocio sobre el NFC.
  const error = await respuesta.json().catch(() => null) as { message?: unknown } | null;
  if (typeof error?.message === 'string' && error.message.trim()) {
    incidenciaRonda(apiUrl, 'rechazo', respuesta.status);
    return { clase: 'rechazado', mensaje: error.message };
  }
  if (Array.isArray(error?.message) && error.message.length) {
    incidenciaRonda(apiUrl, 'rechazo', respuesta.status);
    return { clase: 'rechazado', mensaje: 'La lectura tiene datos inválidos. Vuelve a escanear.' };
  }
  return encolarEste(respuesta.status);
}

export async function enviarNovedad(
  apiUrl: string,
  payload: PayloadNovedad,
): Promise<Envio<RespuestaNovedad>> {
  const encolarEsta = () => {
    encolar({
      clientId: payload.clientEventId,
      type: 'event',
      ...(payload.patrolId ? { patrolId: payload.patrolId } : {}),
      payload,
    }, apiUrl);
    return { clase: 'encolado' as const };
  };
  if (sinRed()) return encolarEsta();

  let respuesta: Response;
  try {
    respuesta = await pedirApi(apiUrl, '/guard/events', {
      method: 'POST',
      ...(payload.patrolId ? { signal: AbortSignal.timeout(15_000) } : {}),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    return encolarEsta();
  }

  if (respuesta.ok) {
    try { return { clase: 'confirmado', respuesta: (await respuesta.json()) as RespuestaNovedad }; }
    catch (error) {
      if (payload.patrolId) return encolarEsta();
      throw error;
    }
  }
  if (respuesta.status === 401) {
    if (payload.patrolId) return encolarEsta();
    return { clase: 'rechazado', mensaje: await mensajeDeError(respuesta, 'Vuelve a iniciar sesión.'), conservarEvidencia: true };
  }
  if (respuesta.status >= 500) return encolarEsta();
  return {
    clase: 'rechazado',
    mensaje: await mensajeDeError(respuesta, 'No pudimos registrar la novedad.'),
  };
}

/**
 * Foto de una novedad.
 *
 * Va en una petición aparte del reporte y no en el mismo POST: el texto pesa
 * bytes y la foto pesa megas, así que en terreno una subida cortada se llevaría
 * también el reporte, que es la parte que importa. Por eso la foto se manda
 * recién cuando el servidor devolvió el id de la novedad, y si esta segunda
 * parte falla la pantalla lo dice en vez de fingir que subió.
 */
export async function subirFotoNovedad(
  apiUrl: string,
  eventId: string,
  foto: File,
  takenAtDevice: string,
): Promise<boolean> {
  return (await subirFoto(apiUrl, `/evidence/events/${eventId}/photos`, foto, takenAtDevice)).ok;
}

/**
 * Foto de un PUNTO de la ronda: la del estado de la puerta en los accesos
 * críticos, que es el requisito del producto.
 *
 * Cuelga del escaneo y no de la ronda, así que necesita el id que devuelve el
 * servidor: `scanId` cuando el escaneo se mandó en línea, y el `serverId` del
 * veredicto de `POST /sync/push` cuando viajó en la cola. Antes de tener ese id
 * la foto espera en el almacén persistente, igual que la de una novedad.
 */
export async function subirFotoPunto(
  apiUrl: string,
  scanId: string,
  foto: File,
  takenAtDevice: string,
  checkpointId?: string,
): Promise<boolean> {
  return (await subirFoto(apiUrl, `/evidence/scans/${scanId}/photos`, foto, takenAtDevice, checkpointId)).ok;
}

/**
 * Foto de una TAREA del turno (#265). Cuelga del mismo escaneo que la foto del
 * punto —es la misma ruta, la misma cola y la misma marca de agua— pero acá sí
 * hace falta el id que devuelve el servidor: la respuesta del checklist lo lleva
 * como `photoId` y el servicio lo valida contra `scan_photos`.
 *
 * Que `subirFoto` tirara el cuerpo de la respuesta era justo lo que faltaba: la
 * foto subía y la tarea se quedaba sin poder referenciarla.
 */
export async function subirFotoDeTarea(
  apiUrl: string,
  scanId: string,
  foto: File,
  takenAtDevice: string,
  checkpointId?: string,
): Promise<SubidaDeFoto> {
  return subirFoto(apiUrl, `/evidence/scans/${scanId}/photos`, foto, takenAtDevice, checkpointId);
}

/** `photoId` solo cuando el servidor lo devolvió: sin él la tarea no puede citarla. */
export interface SubidaDeFoto {
  ok: boolean;
  photoId?: string;
}

async function subirFoto(
  apiUrl: string,
  ruta: string,
  foto: File,
  takenAtDevice: string,
  checkpointId?: string,
): Promise<SubidaDeFoto> {
  if (sinRed()) return { ok: false };
  const cuerpo = new FormData();
  cuerpo.append('foto', foto);
  // La hora de CAPTURA, que llega desde quien llama. Poner `new Date()` aca
  // registraba la hora en que hubo señal: una ronda de las 03:00 sincronizada a
  // las 07:00 quedaba con las 07:00, y eso invalida la evidencia.
  cuerpo.append('takenAtDevice', takenAtDevice);
  if (checkpointId) cuerpo.append('checkpointId', checkpointId);
  try {
    const respuesta = await pedirApi(apiUrl, ruta, { method: 'POST', body: cuerpo, signal: AbortSignal.timeout(25_000) });
    if (!respuesta.ok) return { ok: false };
    // No soltar el archivo local si el proxy respondió 200 sin el acuse de la foto.
    const cuerpoJson = (await respuesta.json().catch(() => null)) as { id?: string } | null;
    return typeof cuerpoJson?.id === 'string' && cuerpoJson.id.trim()
      ? { ok: true, photoId: cuerpoJson.id } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Las respuestas del checklist del turno.
 *
 * No pasan por `POST /sync/push` —esa cola solo acepta `scan` y `event`— sino
 * por su endpoint, y la cola es la del teléfono (`guard-tareas-modelo`).
 *
 * `undefined` significa "no llegó": la cola queda intacta y se reintenta. Vale
 * también para un 4xx, y es deliberado: el veredicto por item viene en el 200
 * —un item inválido no bota a los otros—, así que un 4xx es del lote entero y
 * tirar por eso lo que el guardia ya respondió sería perderlo sin decírselo.
 */
export async function enviarRespuestasDeTareas(
  apiUrl: string,
  patrolId: string,
  responses: readonly { itemId: string; value: string; respondedAtDevice?: string; notes?: string; photoId?: string; photoIds?: string[] }[],
): Promise<ResultadoTareaSync[] | undefined> {
  if (sinRed()) return undefined;

  let respuesta: Response;
  try {
    respuesta = await pedirApi(apiUrl, `/checklists/patrols/${patrolId}/responses`, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ responses }),
    });
  } catch {
    return undefined;
  }
  if (!respuesta.ok) return undefined;

  const cuerpo = (await respuesta.json().catch(() => null)) as {
    results?: ResultadoTareaSync[];
  } | null;
  return cuerpo?.results ?? undefined;
}

export interface ResultadoTareaSync {
  itemId: string;
  status: 'aplicado' | 'duplicado' | 'rechazado';
  reason?: string;
}

export async function marcarSalidaDeJornada(
  apiUrl: string,
): Promise<{ ok: boolean; mensaje: string }> {
  let respuesta: Response;
  try {
    respuesta = await pedirApi(apiUrl, '/guard/shift/end', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  } catch {
    return { ok: false, mensaje: 'Sin señal: intenta marcar la salida cuando tengas conexión.' };
  }

  if (respuesta.ok) return { ok: true, mensaje: 'Salida marcada.' };
  // 409 es "no tenías jornada abierta": no es un fallo que el guardia deba
  // resolver, así que no se muestra como error.
  if (respuesta.status === 409) return { ok: true, mensaje: 'Tu jornada ya estaba cerrada.' };
  return { ok: false, mensaje: await mensajeDeError(respuesta, 'No pudimos marcar la salida.') };
}
