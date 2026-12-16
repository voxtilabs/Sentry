import { createHash } from 'node:crypto';

// Solo para recordar una decisión de interfaz después de recargar el WebView.
// La API autentica la petición de la política y sigue siendo la única que
// decide si puede registrar posiciones. El JWT nunca se pasa al cliente.
export function claveDeAviso(access: string | undefined, version: string | undefined) {
  if (!access || !version) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(access.split('.')[1] ?? '', 'base64url').toString());
    if (!payload || typeof payload !== 'object') return null;
    const { sub, tenant_id, sid, role } = payload as Record<string, unknown>;
    if (role !== 'GUARDIA' || ![sub, tenant_id, sid].every(v => typeof v === 'string' && v.length)) {
      return null;
    }
    return createHash('sha256').update(JSON.stringify([tenant_id, sub, sid, version])).digest('hex');
  } catch {
    return null;
  }
}
