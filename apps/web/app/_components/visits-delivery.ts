import { pedirApi } from './guard-outbox';
import { nuevoUuid } from './guard-storage';
import type { PuenteGuardia } from './use-guard-bridge';

type DeliveryBridge = Pick<PuenteGuardia, 'soportaVisitas' | 'encolarSync'> & { conexion: { enLinea: boolean } };
type VisitOperation =
  | { type: 'visit'; payload: Record<string, unknown> & { clientVisitId: string } }
  | { type: 'visit-exit'; clientId?: string; siteId?: string; payload: Record<string, unknown> & { visitId: string } };

// El formato anterior reenvía todo el payload al DTO de salida de la API.
// Solo la versión que sabe quitar este campo puede usarlo en su copia local.
function admiteRecintoLocal() {
  const version = typeof navigator === 'undefined' ? null
    : /SentryCoreAndroid\/(\d+)\.(\d+)\.(\d+)\b/.exec(navigator.userAgent);
  if (!version) return false;
  const [, major, minor, patch] = version.map(Number);
  return major! > 0 || minor! > 3 || (minor === 3 && patch! >= 10);
}

export type PendingVisit =
  | { kind: 'visit'; clientVisitId: string }
  | { kind: 'exit'; visitId: string; exitedAt: string };

export async function visitJson<T>(apiUrl: string, path: string, init: RequestInit = {}, timeout = 8_000): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (init.signal?.aborted) cancel();
  else init.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, timeout);
  try {
    const response = await pedirApi(apiUrl, path, { ...init, signal: controller.signal });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw Object.assign(new Error(typeof error?.message === 'string' ? error.message : 'No pudimos completar la solicitud'), { status: response.status });
    }
    return await response.json() as T;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', cancel);
  }
}

/** Solo un acuse válido o la confirmación de SQLite permiten abandonar el formulario. */
export async function deliverVisit(apiUrl: string, operation: VisitOperation, bridge: DeliveryBridge) {
  const entry = operation.type === 'visit';
  if (bridge.conexion.enLinea || !bridge.soportaVisitas) {
    try {
      const ack = await visitJson<{ id: string; replay: boolean }>(
        apiUrl, entry ? '/visits/guard' : '/visits/guard/exit',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(operation.payload) },
        4_000,
      );
      if (typeof ack?.id === 'string' && ack.id.trim() && typeof ack.replay === 'boolean'
          && (entry || ack.id === operation.payload.visitId)) return 'confirmed';
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (status && status < 500 && ![401, 408, 429].includes(status)) throw error;
    }
  }
  if (!bridge.soportaVisitas) throw new Error('No pudimos confirmar el registro. Revisa la conexión y vuelve a intentar.');
  const portalOrigin = window.location.origin;
  const at = entry ? operation.payload.enteredAt : operation.payload.exitedAt;
  const inserted = await bridge.encolarSync({
    apiUrl: new URL(apiUrl, portalOrigin).href.replace(/\/$/, ''),
    portalOrigin,
    operation: {
      type: operation.type,
      clientId: entry ? operation.payload.clientVisitId : operation.clientId ?? nuevoUuid(),
      payload: !entry && operation.siteId && admiteRecintoLocal()
        ? { ...operation.payload, _localSiteId:operation.siteId } : operation.payload,
      queuedAt: typeof at === 'string' ? at : new Date().toISOString(),
    },
  });
  if (inserted !== true) throw new Error('No se pudo confirmar el registro. Vuelve a intentarlo.');
  return 'queued';
}

type ServerVisit = { id: string; clientVisitId: string; exitedAt: string | null };

export function pendingAfterRefresh(pending: PendingVisit[], rows: ServerVisit[]) {
  return pending.filter(item => !rows.some(row => item.kind === 'visit'
    ? row.clientVisitId === item.clientVisitId
    : row.id === item.visitId && Boolean(row.exitedAt)));
}

/** El GET puede ser anterior a la salida, aun si llega después de guardarla localmente. */
export function withPendingExits<T extends ServerVisit>(rows: T[], pending: PendingVisit[]): T[] {
  if (!pending.length) return rows;
  const exits = new Map<string, string>();
  for (const item of pending) if (item.kind === 'exit') exits.set(item.visitId, item.exitedAt);
  return rows.map(row => {
    const exitedAt = exits.get(row.id);
    return !row.exitedAt && exitedAt ? { ...row, exitedAt } : row;
  });
}
