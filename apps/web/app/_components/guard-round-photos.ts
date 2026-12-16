import type { FotoPendiente } from './guard-photo-store';
import type { EstadoRonda } from './guard-shift-state';
import type { EstadoTareas } from './guard-tareas-modelo';

// El almacén pertenece al teléfono. El indicador pertenece a la ronda.
// Para fotos antiguas sin patrolId necesitamos un vínculo local explícito.
export function fotosDeRonda(fotos: readonly FotoPendiente[], ronda: EstadoRonda) {
  const ids = new Set([
    ...Object.values(ronda.puntos).map(p => p.clientScanId),
    ...Object.keys(ronda.puntosDesplazados ?? {}),
    ...ronda.novedades.map(n => n.clientEventId),
  ]);
  return fotos.filter(f => f.patrolId ? f.patrolId === ronda.patrolId :
    ids.has(f.clientEventId) || (!!f.clientScanId && ids.has(f.clientScanId)));
}

export function contarFotosDeRonda(fotos: readonly FotoPendiente[], tareas: EstadoTareas) {
  const ids = new Set(fotos.map(f => f.clientEventId));
  for (const captura of [...tareas.cola, ...Object.values(tareas.borradores ?? {})]) {
    for (const foto of captura.fotos ?? []) {
      if (foto.photoId) ids.delete(foto.clientPhotoId);
      else ids.add(foto.clientPhotoId);
    }
  }
  return ids.size;
}
