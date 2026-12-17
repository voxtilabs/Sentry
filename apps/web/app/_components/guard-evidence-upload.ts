'use client';
import { conSubidaExclusiva, leerFoto, borrarFoto } from './guard-photo-store';
import { cargarEstadoTareas } from './guard-tareas-modelo';
import { cargarEstadoRonda } from './guard-shift-state';
import { subirFotoPunto, subirFotoNovedad } from './guard-outbox';

export function subirFotoPersistida(
  apiUrl: string,
  clientEventId: string,
  serverId: string,
  anticipar?: { patrolId: string; checkpointId: string },
): Promise<boolean | undefined> {
  // Una sola subida por foto aunque la pidan dos caminos a la vez: el del
  // veredicto de la cola y el de la foto recien tomada se cruzan justo cuando la
  // señal vuelve a mitad del procesado. Ver conSubidaExclusiva.
  return conSubidaExclusiva(clientEventId, async () => {
    const guardada = await leerFoto(clientEventId);
    if (!guardada || guardada.destino === 'tarea') return undefined;
    if (anticipar && (guardada.destino !== 'escaneo' || !anticipar.checkpointId ||
      guardada.patrolId !== anticipar.patrolId || guardada.checkpointId !== anticipar.checkpointId ||
      (guardada.serverId && guardada.serverId !== serverId))) return false;
    if (!anticipar && guardada.destino === 'escaneo' && guardada.patrolId &&
      !cargarEstadoTareas(guardada.patrolId).envioSolicitado) return false;
    // Algunas fotos anteriores no incluyen el punto de captura. Si se corrigió
    // la etiqueta, el origen que conservó la reconciliación evita atribuirlas a
    // otro punto aunque ya haya terminado la ronda.
    const checkpointId = guardada.checkpointId ?? (
      guardada.destino === 'escaneo' && guardada.patrolId
        ? cargarEstadoRonda(guardada.patrolId).origenesCorregidos?.[clientEventId]
        : undefined
    );
    // Se manda la hora de CAPTURA que quedo guardada con la foto, no la de ahora:
    // esta subida puede ocurrir horas despues, al recuperar señal.
    //
    // El destino decide el endpoint: la foto de un punto cuelga del escaneo y la
    // de una novedad, del evento. El almacén guarda las dos y por eso lo dice.
    const subida = guardada.destino === 'escaneo'
      ? await subirFotoPunto(apiUrl, serverId, guardada.blob as File, guardada.takenAtDevice,
        ...(checkpointId ? [checkpointId] as const : []))
      : await subirFotoNovedad(apiUrl, serverId, guardada.blob as File, guardada.takenAtDevice);
    if (subida) await borrarFoto(clientEventId);
    return subida;
  });
}
