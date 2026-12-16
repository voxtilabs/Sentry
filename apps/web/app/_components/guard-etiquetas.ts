import { esCodigoQrDePunto, type RutaOfflinePayload } from '../_lib/bridge/protocol';

type PuntoNativo = RutaOfflinePayload['checkpoints'][number];

/** El puente rechaza el mensaje completo si un punto contiene campos ajenos al contrato. */
export function puntoParaPuente({ id, name, position, isClosingPoint, tagUids }: PuntoNativo): PuntoNativo {
  return { id, name, position, isClosingPoint, tagUids };
}

/** La copia web para reinicios no guarda el catálogo de UID en claro. */
export async function huellaEtiqueta(patrolId: string, uid: string): Promise<string> {
  const texto = uid.trim();
  const normalizado = esCodigoQrDePunto(texto) ? texto : texto.replace(/[^0-9a-f]/gi, '').toUpperCase();
  const bytes = new TextEncoder().encode(JSON.stringify([patrolId, normalizado]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

/** El orden del recorrido no identifica la etiqueta. Solo la API confirma el escaneo. */
export async function puntoDeEtiqueta<T extends { id: string; tagHashes?: readonly string[] }>(
  patrolId: string, puntos: readonly T[], uid: string,
): Promise<T | undefined> {
  const hash = await huellaEtiqueta(patrolId, uid);
  const candidatos = puntos.filter(punto => punto.tagHashes?.includes(hash));
  return candidatos.length === 1 ? candidatos[0] : undefined;
}
