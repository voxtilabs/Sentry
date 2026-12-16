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
  attempts: number;
}

interface Veredicto {
  clientId: string;
  status: 'aplicado' | 'duplicado' | 'rechazado';
  serverId?: string;
  reason?: string;
}

const BATCH = 200;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 60 * 60 * 1_000;

export async function encolarOperacion(payload: EncolarSyncPayload): Promise<boolean> {
  const db = await abrirBaseOperativa();
  const resultado = await db.runAsync(
    `INSERT INTO sync_queue (
       client_id, api_url, portal_origin, operation_json, queued_at, next_attempt_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(client_id) DO NOTHING`,
    payload.operation.clientId,
    payload.apiUrl.replace(/\/$/, ''),
    payload.portalOrigin,
    JSON.stringify(payload.operation),
    payload.operation.queuedAt,
    new Date().toISOString(),
  );
  return resultado.changes === 1;
}

async function enviar(
  apiUrl: string,
  portalOrigin: string,
  operaciones: readonly OperacionSyncNativa[],
  signal: AbortSignal,
): Promise<Response> {
  const pedido = () => fetch(`${apiUrl}/sync/push`, {
    method: 'POST', signal,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-SentryCore-Request': 'mobile-background',
      'X-SentryCore-Client': 'mobile',
      Origin: portalOrigin,
    },
    body: JSON.stringify({ operations: operaciones }),
  });
  let respuesta = await pedido();
  if (respuesta.status !== 401) return respuesta;
  const refresco = await fetch(`${apiUrl}/auth/refresh`, {
    method: 'POST', signal,
    credentials: 'include',
    headers: { 'X-SentryCore-Client': 'mobile', Origin: portalOrigin },
  });
  if (refresco.ok) respuesta = await pedido();
  return respuesta;
}

async function empujar(
  apiUrl: string,
  portalOrigin: string,
  operaciones: readonly OperacionSyncNativa[],
): Promise<Veredicto[]> {
  const controller = new AbortController();
  const limite = setTimeout(() => controller.abort(), 30_000);
  try {
    const respuesta = await enviar(apiUrl, portalOrigin, operaciones, controller.signal);
    if (respuesta.status === 413 && operaciones.length > 1) {
      const mitad = Math.ceil(operaciones.length / 2);
      return [
        ...await empujar(apiUrl, portalOrigin, operaciones.slice(0, mitad)),
        ...await empujar(apiUrl, portalOrigin, operaciones.slice(mitad)),
      ];
    }
    if (!respuesta.ok) throw new Error(`sync_${respuesta.status}`);
    const cuerpo = (await respuesta.json()) as { results?: Veredicto[] };
    const ids = new Set(operaciones.map(op => op.clientId));
    return (cuerpo.results ?? []).filter(item => item && ids.has(item.clientId));
  } finally {
    clearTimeout(limite);
  }
}

function proximoIntento(intentos: number): string {
  const espera = Math.min(BACKOFF_BASE_MS * 2 ** Math.min(intentos, 20), BACKOFF_MAX_MS);
  return new Date(Date.now() + espera).toISOString();
}

let sincronizacionActiva: Promise<{ procesadas: number; pendientes: number }> | undefined;

export function sincronizarCola(): Promise<{ procesadas: number; pendientes: number }> {
  sincronizacionActiva ??= ejecutarSincronizacion().finally(() => {
    sincronizacionActiva = undefined;
  });
  return sincronizacionActiva;
}

async function ejecutarSincronizacion(): Promise<{ procesadas: number; pendientes: number }> {
  const db = await abrirBaseOperativa();
  const filas = await db.getAllAsync<FilaCola>(
    `SELECT sequence, client_id, api_url, portal_origin, operation_json, attempts
     FROM sync_queue
     WHERE state = 'pendiente' AND next_attempt_at <= ?
     ORDER BY queued_at ASC, sequence ASC LIMIT ?`,
    new Date().toISOString(),
    BATCH,
  );
  if (!filas.length) return { procesadas: 0, pendientes: 0 };

  // No se adelanta una operación de otra API/entorno por sobre la cabeza de la
  // cola. Esto conserva orden incluso si un development build cambió de URL.
  const apiUrl = filas[0]?.api_url;
  const portalOrigin = filas[0]?.portal_origin;
  const lote = filas.filter((fila) =>
    fila.api_url === apiUrl && fila.portal_origin === portalOrigin);

  const operacionesValidas: OperacionSyncNativa[] = [];
  const filasCorruptas = new Set<number>();

  for (const fila of lote) {
    try {
      const op = JSON.parse(fila.operation_json) as OperacionSyncNativa;
      if (op && typeof op === 'object' && op.clientId === fila.client_id) {
        operacionesValidas.push(op);
      } else {
        filasCorruptas.add(fila.sequence);
      }
    } catch {
      filasCorruptas.add(fila.sequence);
    }
  }

  // Las transacciones exclusivas de Expo abren otra conexión sin PRAGMA key.
  // Usar sentencias atómicas sobre la conexión cifrada ya abierta. Cada acuse
  // se aplica solo a su fila original aunque la cola cambie durante el envío.
  const rechazar = (sequence: number, motivo: string) => db.runAsync(
    `UPDATE sync_queue SET state = 'rechazada', attempts = attempts + 1,
       rejection_reason = ? WHERE sequence = ? AND state = 'pendiente'`,
    motivo, sequence,
  );
  for (const sequence of filasCorruptas) await rechazar(sequence, 'operacion-json-invalida');
  if (!operacionesValidas.length) return { procesadas: 0, pendientes: 0 };

  const validas = lote.filter(fila => !filasCorruptas.has(fila.sequence));
  const aplazar = (fila: FilaCola) => db.runAsync(
    `UPDATE sync_queue SET attempts = attempts + 1, next_attempt_at = ?
       WHERE sequence = ? AND state = 'pendiente'`,
    proximoIntento(fila.attempts + 1), fila.sequence,
  );
  try {
    const veredictos = await empujar(apiUrl ?? '', portalOrigin ?? '', operacionesValidas);
    const resultados = new Map<string, Veredicto | null>();
    for (const item of veredictos) {
      if (!item || typeof item.clientId !== 'string') continue;
      resultados.set(item.clientId, resultados.has(item.clientId) ? null : item);
    }
    const confirmadas: number[] = [];
    let procesadas = 0;
    for (const fila of validas) {
      const acuse = resultados.get(fila.client_id);
      if ((acuse?.status === 'aplicado' || acuse?.status === 'duplicado')
          && typeof acuse.serverId === 'string' && acuse.serverId.trim()) {
        confirmadas.push(fila.sequence);
      } else if (acuse?.status === 'rechazado') {
        await rechazar(fila.sequence, acuse.reason ?? 'rechazada-sin-motivo');
        procesadas++;
      } else {
        // Un lote parcial no confirma ni invalida la marca que falta.
        await aplazar(fila);
      }
    }
    if (confirmadas.length) {
      const claves = confirmadas.map(() => '?').join(',');
      await db.runAsync(
        `DELETE FROM sync_queue WHERE state = 'pendiente' AND sequence IN (${claves})`,
        ...confirmadas,
      );
      procesadas += confirmadas.length;
    }
    return { procesadas, pendientes: validas.length - procesadas };
  } catch (error) {
    for (const fila of validas) await aplazar(fila);
    throw error;
  }
}

export async function borrarColaSync(): Promise<void> {
  const db = await abrirBaseOperativa();
  await db.runAsync('DELETE FROM sync_queue');
}
