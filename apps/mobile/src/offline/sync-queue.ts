import { abrirBaseOperativa } from './route-store';

export interface OperacionSyncNativa {
  readonly type: 'scan' | 'event' | 'visit' | 'visit-exit';
  readonly clientId: string;
  readonly patrolId?: string;
  readonly payload: Record<string, unknown>;
  readonly queuedAt: string;
}

export interface EncolarSyncPayload {
  readonly apiUrl: string;
  readonly portalOrigin: string;
  readonly operation: OperacionSyncNativa;
}

interface FilaCola {
  sequence: number;
  client_id: string;
  api_url: string;
  portal_origin: string;
  operation_json: string;
  queued_at: string;
  attempts: number;
}

type Base = Awaited<ReturnType<typeof abrirBaseOperativa>>;
type Pendiente = FilaCola & { op: OperacionSyncNativa };
interface ContextoVisitas {
  actorId: string;
  tenantId: string;
  sites: { id: string }[];
}

interface Sesion {
  user?: { id: string; tenantId: string; role: string } | null;
}

interface Veredicto {
  clientId: string;
  status: 'aplicado' | 'duplicado' | 'rechazado';
  serverId?: string;
  reason?: string;
}

const BATCH = 200;
const MAX_RONDAS_POR_CONSULTA = 100;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_ESCANEOS_MAX_MS = 60 * 60 * 1_000;
const BACKOFF_MAX_MS = 60_000;
const ESPERA_RELEVO_MS = 5 * 60_000;

// Solo se memoriza el número de fila descartada en este proceso. Nunca se
// reutiliza una autorización ni se guarda una cookie o el perfil del guardia.
const esperaDeSesion = new Map<number, number>();

export function revisarSesionCola(): void {
  esperaDeSesion.clear();
}

function esperarSesion(fila: Pendiente): void {
  esperaDeSesion.set(fila.sequence, Date.now() + ESPERA_RELEVO_MS);
}

function esVisita(op: OperacionSyncNativa): boolean {
  return op.type === 'visit' || op.type === 'visit-exit';
}

function identificador(valor: unknown): valor is string {
  return typeof valor === 'string' && valor.trim().length > 0;
}

function conAutor(op: OperacionSyncNativa): boolean {
  return op.payload.expectedActorId !== undefined || op.payload.expectedTenantId !== undefined;
}

function rondaDe(op: OperacionSyncNativa) {
  if (op.patrolId) return op.patrolId;
  return op.type === 'event' && identificador(op.payload.patrolId) ? op.payload.patrolId : undefined;
}

function atribuible(op: OperacionSyncNativa): boolean {
  const p = op.payload;
  if (!esVisita(op) && !conAutor(op)) {
    // Antes de 0.3.10 la ronda identifica al titular en la API. Una novedad
    // sin ronda ni autor se asociaría a la última ronda del relevo.
    return identificador(rondaDe(op));
  }
  if (!identificador(p.expectedActorId) || !identificador(p.expectedTenantId)) return false;
  if (op.type === 'scan') return identificador(op.patrolId) && (p.clientScanId ?? op.clientId) === op.clientId;
  if (op.type === 'event') return (p.clientEventId ?? op.clientId) === op.clientId;
  return op.type === 'visit'
    ? p.clientVisitId === op.clientId && identificador(p.siteId)
    : identificador(p.visitId) && (p._localSiteId === undefined || identificador(p._localSiteId));
}

export async function encolarOperacion(payload: EncolarSyncPayload): Promise<boolean> {
  const op = payload.operation;
  if (!atribuible(op)) return false;
  const apiUrl = payload.apiUrl.replace(/\/$/, '');
  const operacion = JSON.stringify(op);
  const db = await abrirBaseOperativa();
  const resultado = await db.runAsync(
    `INSERT INTO sync_queue (
       client_id, api_url, portal_origin, operation_json, queued_at, next_attempt_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(client_id) DO NOTHING`,
    op.clientId,
    apiUrl,
    payload.portalOrigin,
    operacion,
    op.queuedAt,
    new Date().toISOString(),
  );
  if (resultado.changes === 1) return true;
  // El puente pudo perder la respuesta de un INSERT ya confirmado. La colisión
  // de clientId por sí sola no prueba que se guardara este mismo registro.
  const igual = await db.getFirstAsync<{ guardada: number }>(
    `SELECT 1 AS guardada FROM sync_queue WHERE client_id = ? AND state = 'pendiente'
     AND api_url = ? AND portal_origin = ? AND operation_json = ?`,
    op.clientId, apiUrl, payload.portalOrigin, operacion,
  );
  return igual?.guardada === 1;
}

function autorizada({ op }: Pendiente, contexto: unknown): boolean {
  if (!conAutor(op)) {
    const ids = (contexto as { patrolIds?: unknown } | null)?.patrolIds;
    return Array.isArray(ids) && ids.includes(rondaDe(op));
  }
  if (!esVisita(op)) {
    const user = (contexto as Sesion | null)?.user;
    return user?.role === 'GUARDIA' && op.payload.expectedActorId === user.id
      && op.payload.expectedTenantId === user.tenantId;
  }
  const sesion = contexto as ContextoVisitas;
  if (op.payload.expectedActorId !== sesion?.actorId
      || op.payload.expectedTenantId !== sesion.tenantId || !Array.isArray(sesion.sites)) return false;
  // Las salidas de 0.3.9 solo identifican la visita. En ese caso el servidor
  // resuelve el recinto con visitId y exige que esté entre los autorizados.
  const sitio = op.type === 'visit' ? op.payload.siteId : op.payload._localSiteId;
  return sesion.sites.some(s => identificador(s?.id) && (sitio === undefined || s.id === sitio));
}

function paraServidor({ op }: Pendiente): OperacionSyncNativa {
  if (op.type !== 'visit-exit') return op;
  const { _localSiteId, ...payload } = op.payload;
  return { ...op, payload };
}

// Solo los fallos del transporte se pueden adelantar al recuperar la señal.
// Un HTTP 429/5xx o un acuse incompleto conserva su espera aunque cambie la red.
class FalloDeTransporte extends Error {}

async function solicitar(url: string, opciones: RequestInit) {
  try {
    return await fetch(url, opciones);
  } catch (error) {
    throw new FalloDeTransporte(error instanceof Error ? error.message : 'sin-transporte');
  }
}

async function aplazar(db: Base, filas: Pendiente[], error?: unknown) {
  // Una caída de red no debe costar 200 escrituras síncronas en el teléfono.
  const demoras = new Map<number, number[]>();
  for (const fila of filas) {
    const maximo = fila.op.type === 'scan' ? BACKOFF_ESCANEOS_MAX_MS : BACKOFF_MAX_MS;
    const espera = Math.min(BACKOFF_BASE_MS * 2 ** Math.min(fila.attempts + 1, 20), maximo);
    const secuencias = demoras.get(espera) ?? [];
    secuencias.push(fila.sequence);
    demoras.set(espera, secuencias);
  }
  for (const [espera, secuencias] of demoras) {
    const claves = secuencias.map(() => '?').join(',');
    await db.runAsync(
      `UPDATE sync_queue SET attempts = attempts + 1, next_attempt_at = ?, retry_on_network = ?
       WHERE state = 'pendiente' AND sequence IN (${claves})`,
      new Date(Date.now() + espera).toISOString(), error instanceof FalloDeTransporte ? 1 : 0, ...secuencias,
    );
  }
}

function rechazar(db: Base, sequence: number, motivo: string) {
  return db.runAsync(
    `UPDATE sync_queue SET state = 'rechazada', attempts = attempts + 1,
       rejection_reason = ? WHERE sequence = ? AND state = 'pendiente'`,
    motivo, sequence,
  );
}

async function enviarLote(db: Base, lote: Pendiente[]): Promise<number> {
  const { api_url: apiUrl, portal_origin: origin, op } = lote[0]!;
  // Solo formatos anteriores. Comprobar titularidad con ids, sin enviar aún
  // el texto de novedades, firmas ni coordenadas de una ronda ajena.
  const patrolIds = conAutor(op) ? undefined : [...new Set(lote.map(fila => rondaDe(fila.op)))];
  if (patrolIds && patrolIds.length > MAX_RONDAS_POR_CONSULTA) return dividirLote(db, lote);
  const controller = new AbortController();
  const limite = setTimeout(() => controller.abort(), 30_000);
  const opciones = {
    signal: controller.signal, credentials: 'include',
    headers: {
      'X-SentryCore-Request': 'mobile-background',
      'X-SentryCore-Client': 'mobile',
      Origin: origin,
    },
  } as const;
  let seleccion = lote;
  const enviar = async () => {
    // El WebView comparte sus cookies con fetch. Al renovarlas o dividir un
    // lote hay que autorizar de nuevo antes de enviar las operaciones.
    const ruta = patrolIds ? '/checklists/patrols/recovery-scope'
      : esVisita(op) ? '/visits/guard/context' : '/auth/session';
    const contexto = await solicitar(apiUrl + ruta, {
      ...opciones, cache: 'no-store',
      headers: { ...opciones.headers, 'Cache-Control': 'no-store', 'Content-Type': 'application/json' },
      ...(patrolIds ? { method: 'POST', body: JSON.stringify({ patrolIds }) } : {}),
    });
    if (contexto.status === 401) return contexto;
    if (!contexto.ok) throw new Error(`contexto_sync_${contexto.status}`);
    const sesion: unknown = await contexto.json();
    seleccion = seleccion.filter(fila => {
      if (autorizada(fila, sesion)) return true;
      esperarSesion(fila);
      return false;
    });
    if (!seleccion.length) return;
    return solicitar(`${apiUrl}/sync/push`, {
      ...opciones, method: 'POST',
      headers: { ...opciones.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operations: seleccion.map(paraServidor) }),
    });
  };
  let veredictos: Veredicto[];
  try {
    let respuesta = await enviar();
    if (respuesta?.status === 401) {
      const refresco = await solicitar(`${apiUrl}/auth/refresh`, { ...opciones, method: 'POST' });
      if (refresco.ok) respuesta = await enviar();
    }
    if (!respuesta) return 0;
    // Cada mitad confirma o aplaza sus propias filas. Un fallo posterior no
    // debe volver a aplicar el backoff del lote entero sobre la primera.
    if (respuesta.status === 413 && seleccion.length > 1) return dividirLote(db, seleccion);
    if (!respuesta.ok) throw new Error(`sync_${respuesta.status}`);
    const cuerpo = await respuesta.json() as { results?: Veredicto[] };
    veredictos = Array.isArray(cuerpo?.results) ? cuerpo.results : [];
  } catch (error) {
    await aplazar(db, seleccion, error);
    throw error;
  } finally {
    clearTimeout(limite);
  }
  return aplicarAcuses(db, seleccion, veredictos);
}

async function dividirLote(db: Base, lote: Pendiente[]) {
  const mitad = Math.ceil(lote.length / 2);
  const segunda = lote.slice(mitad);
  const procesadas = await enviarLote(db, lote.slice(0, mitad)).catch(async error => {
    await aplazar(db, segunda, error);
    throw error;
  });
  return procesadas + await enviarLote(db, segunda);
}

let sincronizacionActiva: { reconexion: boolean; tarea: ReturnType<typeof ejecutarSincronizacion> } | undefined;

export function sincronizarCola(motivo?: 'reconexion'): Promise<{ procesadas: number; pendientes: number }> {
  const anterior = sincronizacionActiva;
  const reconexion = motivo === 'reconexion';
  if (anterior && (!reconexion || anterior.reconexion)) return anterior.tarea;
  // El aviso de red puede llegar antes del rechazo del fetch anterior. Esperar
  // a que ese envío escriba su resultado y agrupar avisos en una sola pasada.
  const ejecutar = () => ejecutarSincronizacion(reconexion);
  const tarea = (anterior ? anterior.tarea.then(ejecutar, ejecutar) : ejecutar()).finally(() => {
    if (sincronizacionActiva?.tarea === tarea) sincronizacionActiva = undefined;
  });
  sincronizacionActiva = { reconexion, tarea };
  return tarea;
}

async function aplicarAcuses(db: Base, filas: Pendiente[], veredictos: Veredicto[]): Promise<number> {
  // Las transacciones exclusivas de Expo abren otra conexión sin PRAGMA key.
  // Cada sentencia atómica afecta solo a las filas originales del envío.
  const resultados = new Map<string, Veredicto | null>();
  for (const item of veredictos) {
    if (!item || typeof item.clientId !== 'string') continue;
    resultados.set(item.clientId, resultados.has(item.clientId) ? null : item);
  }
  const confirmadas: number[] = [];
  const incompletas: Pendiente[] = [];
  let procesadas = 0;
  for (const fila of filas) {
    const acuse = resultados.get(fila.client_id);
    if ((acuse?.status === 'aplicado' || acuse?.status === 'duplicado')
        && identificador(acuse.serverId)
        && (fila.op.type !== 'visit-exit' || fila.op.payload.visitId === acuse.serverId)) {
      confirmadas.push(fila.sequence);
    } else if (acuse?.status === 'rechazado') {
      // La cookie también puede cambiar entre el GET y el POST. El relevo
      // no puede convertir el registro de otro turno en un rechazo definitivo.
      if (acuse.reason === 'Este registro pendiente pertenece a otra sesión'
          || (esVisita(fila.op) && acuse.reason === 'No tienes acceso a este recinto')
          || (!conAutor(fila.op) && ['La ronda asignada no existe', 'La ronda indicada no existe',
            'Dispositivo no registrado'].includes(acuse.reason ?? ''))) {
        esperarSesion(fila);
        continue;
      }
      await rechazar(db, fila.sequence, acuse.reason ?? 'rechazada-sin-motivo');
      procesadas++;
    } else {
      incompletas.push(fila);
    }
  }
  await aplazar(db, incompletas);
  if (confirmadas.length) {
    const claves = confirmadas.map(() => '?').join(',');
    const borrado = await db.runAsync(
      `DELETE FROM sync_queue WHERE state = 'pendiente' AND sequence IN (${claves})`,
      ...confirmadas,
    );
    procesadas += borrado.changes;
  }
  return procesadas;
}

async function ejecutarSincronizacion(reconexion: boolean): Promise<{ procesadas: number; pendientes: number }> {
  const db = await abrirBaseOperativa();
  const ahora = new Date().toISOString();
  if (reconexion) {
    await db.runAsync(
      `UPDATE sync_queue SET next_attempt_at = ?, retry_on_network = 0
       WHERE state = 'pendiente' AND retry_on_network = 1 AND next_attempt_at > ?`,
      ahora, ahora,
    );
  }
  const reloj = Date.now();
  for (const [sequence, plazo] of esperaDeSesion) {
    if (plazo <= reloj || plazo > reloj + ESPERA_RELEVO_MS) esperaDeSesion.delete(sequence);
  }
  let ultimo = { queued_at: '', sequence: 0 };
  let procesadas = 0;
  const fallidos = new Map<string, unknown>();
  // Avanzar por la clave de orden en vez de OFFSET. Algunas filas desaparecen
  // al recibir acuse y otras (incluso una página entera) son de otro guardia.
  for (;;) {
    const filas = await db.getAllAsync<FilaCola>(
      `SELECT sequence, client_id, api_url, portal_origin, operation_json, queued_at, attempts
       FROM sync_queue
       WHERE state = 'pendiente' AND next_attempt_at <= ? AND (queued_at, sequence) > (?, ?)
       ORDER BY queued_at ASC, sequence ASC LIMIT ?`,
      ahora, ultimo.queued_at, ultimo.sequence, BATCH,
    );
    const marcas = new Map<string, Pendiente[]>();
    const visitas = new Map<string, Pendiente[]>();
    for (const fila of filas) {
      if (esperaDeSesion.has(fila.sequence)) continue;
      let op: OperacionSyncNativa | undefined;
      try { op = JSON.parse(fila.operation_json) as OperacionSyncNativa; }
      catch { /* Una fila corrupta no impide recuperar el resto. */ }
      if (!op || op.clientId !== fila.client_id || !op.payload || typeof op.payload !== 'object'
          || !['visit', 'visit-exit', 'scan', 'event'].includes(op.type)) {
        await rechazar(db, fila.sequence, 'operacion-json-invalida');
        continue;
      }
      if (!atribuible(op)) continue;
      const clave = JSON.stringify([fila.api_url, fila.portal_origin, esVisita(op), conAutor(op)]);
      const lotes = esVisita(op) ? visitas : marcas;
      const lote = lotes.get(clave) ?? [];
      lote.push({ ...fila, op });
      lotes.set(clave, lote);
    }
    // Las marcas y las novedades se entregan sin depender del permiso de visitas.
    for (const [clave, lote] of [...marcas, ...visitas]) {
      // No adelantar la marca de cierre si falló una página anterior.
      if (fallidos.has(clave)) {
        await aplazar(db, lote, fallidos.get(clave));
        continue;
      }
      try { procesadas += await enviarLote(db, lote); }
      catch (error) { fallidos.set(clave, error); }
    }
    if (filas.length < BATCH) break;
    ultimo = filas[filas.length - 1]!;
  }
  if (fallidos.size) throw fallidos.values().next().value;
  // Incluye operaciones en espera y de otra sesión, aunque no fueran elegibles.
  const cuenta = await db.getFirstAsync<{ pendientes: number }>(
    "SELECT COUNT(*) AS pendientes FROM sync_queue WHERE state = 'pendiente'",
  );
  return { procesadas, pendientes: cuenta!.pendientes };
}
