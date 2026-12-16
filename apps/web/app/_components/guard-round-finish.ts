import { forgetOfflineRound, RONDA_CERRADA_CONFIRMADA } from './guard-offline-session';
import { esperarEscaneosDeRonda, pedirApi, sincronizar } from './guard-outbox';
import { listarPendientes, fijarServerId, borrarFoto } from './guard-photo-store';
import { subirFotoPersistida } from './guard-evidence-upload';
import { cargarEstadoRonda } from './guard-shift-state';
import { cargarEstadoTareas, modificarEstadoTareas } from './guard-tareas-modelo';
import { sincronizarTareasGuardadas } from './guard-tareas-flujo';
import { conSubidasAcotadas } from './guard-upload-pool';
import { recuperarIdsParaEvidencia } from './guard-scan-recovery';

export class EvidenciaRondaPendiente extends Error {}

/** Persiste la intención antes de la red; un reinicio conserva el reintento. */
export async function enviarTareasAlTerminar(apiUrl: string, patrolId: string,
  opciones: { permitirIncompletas?: boolean } = {}): Promise<void> {
  await modificarEstadoTareas(patrolId, (estado) => ({ ...estado, envioSolicitado: true }));
  await sincronizar(apiUrl);
  const ronda = cargarEstadoRonda(patrolId);
  const idsLocales = new Set(Object.values(ronda.puntos).map((p) => p.clientScanId));
  const pendientes = await listarPendientes();
  const fotos = pendientes.filter((f) =>
    f.destino === 'escaneo' && (idsLocales.has(f.clientEventId) || f.patrolId === patrolId));
  const estadoTareas = cargarEstadoTareas(patrolId);
  const necesarios = [...fotos.filter((f) => !f.serverId).map((f) => f.clientEventId),
    ...[...estadoTareas.cola, ...Object.values(estadoTareas.borradores ?? {})]
      .filter((r) => r.clientScanId && (r.fotos?.some((f) => !f.photoId) || ('clientPhotoId' in r && r.clientPhotoId && !r.photoId)))
      .map((r) => r.clientScanId!)];
  const registros = await recuperarIdsParaEvidencia(apiUrl, patrolId, ronda.puntos, necesarios);
  const scans = new Map(Object.values(registros).map((p) => [p.clientScanId, p]));
  const resultadoFotos = await conSubidasAcotadas(fotos, async (foto) => {
    const escaneo = scans.get(foto.clientEventId);
    if (foto.checkpointId && escaneo?.checkpointId && foto.checkpointId !== escaneo.checkpointId) return null;
    const id = foto.serverId ?? escaneo?.scanId;
    if (!id) return 'Espera a que se sincronicen los puntos de la ronda.';
    await fijarServerId(foto.clientEventId, id);
    if (await subirFotoPersistida(apiUrl, foto.clientEventId, id) === false) {
      return 'La foto sigue guardada. Conéctate y vuelve a terminar la ronda para completar el envío.';
    }
    return null;
  });
  await sincronizarTareasGuardadas(apiUrl, patrolId, registros);
  if (opciones.permitirIncompletas) {
    const eventos = new Set(ronda.novedades.map(novedad => novedad.clientEventId));
    const fotosDeNovedad = pendientes.filter(foto => foto.destino === 'evento' &&
      (foto.patrolId ? foto.patrolId === patrolId : eventos.has(foto.clientEventId)));
    await conSubidasAcotadas(fotosDeNovedad, async (foto) => {
      if (foto.serverId) await subirFotoPersistida(apiUrl, foto.clientEventId, foto.serverId);
    });
  }
  const fotoPendiente = resultadoFotos.find(resultado => resultado !== null);
  if (fotoPendiente) throw new EvidenciaRondaPendiente(fotoPendiente);
  const tareas = cargarEstadoTareas(patrolId);
  if (tareas.cola.length || Object.values(tareas.borradores ?? {}).some((b) =>
    opciones.permitirIncompletas ? b.fotos.some(f => !f.photoId) : b.fotos.length)) {
    throw new EvidenciaRondaPendiente('Tus fotos y respuestas siguen guardadas. Conéctate y vuelve a terminar la ronda para completar el envío.');
  }
  if(opciones.permitirIncompletas)await conSubidasAcotadas(
    Object.values(tareas.borradores??{}).flatMap(b=>b.fotos).filter(f=>f.photoId),
    f=>borrarFoto(f.clientPhotoId));
}

function volverAlInicio(navegar: (path: string) => void) {
  forgetOfflineRound();
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(RONDA_CERRADA_CONFIRMADA));
  navegar('/app/guardia');
}

/** Confirma las marcas capturadas. Fotos y respuestas pendientes siguen su envío aparte. */
export async function cerrarRondaManualmente(apiUrl: string, patrolId: string,
  navegar: (path: string) => void, opciones: { reason?: string; freeRoam?: boolean } = {},
  pedir: typeof pedirApi = pedirApi): Promise<void> {
  await modificarEstadoTareas(patrolId, estado => ({...estado,envioSolicitado:true}));
  if (!opciones.freeRoam) await esperarEscaneosDeRonda(apiUrl, patrolId);
  const reason=opciones.reason?.trim();
  const signal = AbortSignal.timeout(15_000);
  const response=await pedir(apiUrl,`/guard/patrols/${patrolId}/${opciones.freeRoam?'free-roam/finish':'finish-early'}`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(reason?{reason}:{}),signal,
  }).catch(cause => {
    if (signal.aborted) throw new Error('La confirmación tardó demasiado. Vuelve a intentar el cierre.');
    throw cause;
  });
  if(!response.ok){
    const body=await response.json().catch(()=>null) as {message?:string}|null;
    throw Error(body?.message??'No pudimos terminar la ronda. Tu trabajo sigue guardado; vuelve a intentarlo.');
  }
  volverAlInicio(navegar);
}


/** Confirm first, then replace the document so an offline router cache cannot retain the closed round. */
export async function confirmarTerminoDeRonda(apiUrl: string, patrolId: string,
  navegar: (path: string) => void, pedir: typeof pedirApi = pedirApi): Promise<void> {
  await enviarTareasAlTerminar(apiUrl, patrolId);
  const response = await pedir(apiUrl, `/guard/patrols/${patrolId}/confirm-flow`, {
    method: 'POST', signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(typeof body?.message === 'string' ? body.message : 'No pudimos confirmar el cierre. Intenta nuevamente.');
  }
  volverAlInicio(navegar);
}
