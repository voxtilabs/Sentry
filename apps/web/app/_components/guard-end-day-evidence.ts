import type { FotoPendiente } from './guard-photo-store';
import { estadoTareasInicial, type EstadoTareas } from './guard-tareas-modelo';
import { tareasGuardadasConTrabajo } from './guard-tareas-recuperacion';

export function rondasConEvidenciaAlCerrar(
  durables: readonly EstadoTareas[],
  storage: Pick<Storage, 'length' | 'key' | 'getItem'>,
  fotos: readonly FotoPendiente[],
): Map<string, EstadoTareas> {
  const sinIdentificar = fotos.some((foto) => !foto.patrolId);
  const rondas = new Map<string, EstadoTareas>();
  for (const estado of durables) {
    if (sinIdentificar || estado.cola.length || Object.values(estado.borradores ?? {})
      .some((borrador) => borrador.fotos.some((foto) => !foto.photoId))) {
      rondas.set(estado.patrolId, estado);
    }
  }
  for (const estado of tareasGuardadasConTrabajo(storage)) rondas.set(estado.patrolId, estado);
  for (const { patrolId } of fotos) {
    if (patrolId && !rondas.has(patrolId)) rondas.set(patrolId, estadoTareasInicial(patrolId));
  }
  // Una captura de una versión anterior puede necesitar los escaneos del servidor para asociarla.
  if (sinIdentificar) {
    for (let i = 0; i < storage.length; i++) {
      const id = /^sentrycore\.guard\.patrol\.v1:([0-9a-f-]{36})$/i.exec(storage.key(i) ?? '')?.[1];
      if (id && !rondas.has(id)) rondas.set(id, estadoTareasInicial(id));
    }
  }
  return rondas;
}
