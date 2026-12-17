import { forgetOfflineRound, RONDA_CERRADA_CONFIRMADA } from './guard-offline-session';
import { esSesionDeCola, esperarEscaneosDeRonda, pedirApi, sincronizar } from './guard-outbox';
import { identidadDeCola } from './guard-outbox-scope';
import { CierreRechazado, CierreSinRespuesta, completarResumen } from './guard-round-finish-retry';
import { borrarClave, escribirJson, leerJson } from './guard-storage';
import { listarPendientes, fijarServerId, borrarFoto } from './guard-photo-store';
import { subirFotoPersistida } from './guard-evidence-upload';
import { cargarEstadoRonda, type EstadoRonda, type PuntoRuta } from './guard-shift-state';
import { cargarEstadoTareas, modificarEstadoTareas } from './guard-tareas-modelo';
import { sincronizarTareasGuardadas } from './guard-tareas-flujo';
import { conSubidasAcotadas } from './guard-upload-pool';
import { recuperarIdsParaEvidencia } from './guard-scan-recovery';

export class EvidenciaRondaPendiente extends Error {}

const VIGENCIA_CIERRE = 12 * 60 * 60_000;
const claveCierre = (patrolId: string, recoveryScope: string) =>
  `sentrycore.guard.cierre-resumen.v1:${recoveryScope}:${patrolId}`;
let resumenActivo: { patrolId: string; recoveryScope: string; controller: AbortController } | undefined;

function vigente(hora: unknown): hora is number {
  if (typeof hora !== 'number' || !Number.isSafeInteger(hora)) return false;
  const edad = Date.now() - hora;
  return edad >= 0 && edad < VIGENCIA_CIERRE;
}

function horaDelCierre(patrolId: string, recoveryScope?: string) {
  if (!patrolId || !recoveryScope || !identidadDeCola(recoveryScope)) return;
  const clave = claveCierre(patrolId, recoveryScope);
  const hora = leerJson<unknown>(clave, null);
  if (hora === null) return;
  if (vigente(hora)) return hora;
  borrarClave(clave);
}

export function cierreDeResumenPendiente(patrolId: string, recoveryScope?: string) {
  return horaDelCierre(patrolId, recoveryScope) !== undefined;
}

/** Salida deliberada del guardia. Recargar el documento solo detiene el intento en memoria. */
export function cancelarCierreResumen(patrolId: string, recoveryScope?: string) {
  if (!recoveryScope || !identidadDeCola(recoveryScope)) return;
  borrarClave(claveCierre(patrolId, recoveryScope));
  if (resumenActivo?.patrolId === patrolId && resumenActivo.recoveryScope === recoveryScope) {
    resumenActivo.controller.abort();
  }
}

/** La pantalla de respaldo espera el cierre solicitado solo por este guardia y para esta ronda. */
export function cierreDeResumenEnCurso(patrolId?: string, recoveryScope?: string): boolean {
  return !!resumenActivo && !resumenActivo.controller.signal.aborted &&
    resumenActivo.patrolId === patrolId && resumenActivo.recoveryScope === recoveryScope;
}

export function resumenCompleto(estado: EstadoRonda, puntos: readonly PuntoRuta[]) {
  const { cierre } = estado;
  return !!cierre && cierre.expected > 0 && cierre.expected === puntos.length && cierre.scanned === cierre.expected &&
    !cierre.faltantes.length && puntos.every(p => estado.puntos[p.id] && estado.puntos[p.id]?.estado !== 'pendiente');
}

/** La intención pertenece a un guardia y una ronda. El controlador pertenece a la pantalla actual. */
export async function solicitarCierreResumen({ apiUrl, estado, puntos, recoveryScope, signal, navegar, alEsperar, reanudar }: {
  apiUrl: string; estado: EstadoRonda; puntos: readonly PuntoRuta[]; recoveryScope?: string;
  signal: AbortSignal; navegar: (ruta: string) => void; alEsperar: () => void; reanudar?: boolean;
}, pedir: typeof pedirApi = pedirApi) {
  const { patrolId } = estado;
  if (signal.aborted) return;
  if (!resumenCompleto(estado, puntos) || !recoveryScope || !identidadDeCola(recoveryScope)) {
    if (reanudar) return;
    return cerrarRondaManualmente(apiUrl, patrolId, navegar, {}, pedir);
  }
  if (cierreDeResumenEnCurso(patrolId, recoveryScope)) return;
  const hora = reanudar ? horaDelCierre(patrolId, recoveryScope) : Date.now();
  if (hora === undefined) return;
  if (!esSesionDeCola(recoveryScope)) throw Error('Cambió la sesión. Vuelve a revisar tu ronda.');
  // Guardar antes de la primera espera. Una reapertura no prolonga el plazo del toque.
  const clave = claveCierre(patrolId, recoveryScope);
  if (!reanudar) escribirJson(clave, hora);
  const controller = new AbortController();
  const solicitud = { patrolId, recoveryScope, controller };
  resumenActivo = solicitud;
  const desmontar = () => controller.abort();
  signal.addEventListener('abort', desmontar, { once: true });
  const expirar = () => {
    if (resumenActivo === solicitud) cancelarCierreResumen(patrolId, recoveryScope);
  };
  const temporizador = setTimeout(expirar, hora + VIGENCIA_CIERRE - Date.now());
  // Un WebView suspendido puede recibir el evento de red antes que el temporizador.
  const comprobarVigencia = () => { if (!vigente(hora)) expirar(); };
  const descartar = () => { if (resumenActivo === solicitud) borrarClave(clave); };
  try {
    await modificarEstadoTareas(patrolId, actual => ({ ...actual, envioSolicitado: true }));
    if (controller.signal.aborted) return;
    const marcas = new Set(Object.values(estado.puntos).map(p => p.clientScanId));
    await completarResumen({ patrolId, recoveryScope, signal: controller.signal, apiUrl, marcas, alEsperar, comprobarVigencia }, pedir,
      !!reanudar || !estado.cierre?.confirmado,
      protegido => enviarCierre(apiUrl, patrolId, navegar, {}, protegido, { signal: controller.signal, alConfirmar: descartar }));
  } catch (error) {
    if (error instanceof CierreRechazado) descartar();
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(temporizador);
    signal.removeEventListener('abort', desmontar);
    if (resumenActivo === solicitud) resumenActivo = undefined;
  }
}

/** Persiste la intención antes de la red; un reinicio conserva el reintento. */
export async function enviarTareasAlTerminar(apiUrl: string, patrolId: string,
  opciones: { permitirIncompletas?: boolean } = {}): Promise<void> {
  await modificarEstadoTareas(patrolId, (estado) => ({ ...estado, envioSolicitado: true }));
  await sincronizar(apiUrl);
  const ronda = cargarEstadoRonda(patrolId);
  const idsLocales = new Set(Object.values(ronda.puntos).map((p) => p.clientScanId));
  const pendientes = await listarPendientes();
  const fotos = pendientes.filter((f) =>
    f.destino === 'escaneo' && (f.patrolId ? f.patrolId === patrolId : idsLocales.has(f.clientEventId)));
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

function volverAlInicio(patrolId: string, navegar: (path: string) => void) {
  if (forgetOfflineRound(patrolId) === false) return;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(RONDA_CERRADA_CONFIRMADA));
  navegar('/app/guardia');
}

/** Confirma las marcas capturadas. Fotos y respuestas pendientes siguen su envío aparte. */
export async function cerrarRondaManualmente(apiUrl: string, patrolId: string,
  navegar: (path: string) => void, opciones: { reason?: string; freeRoam?: boolean } = {},
  pedir: typeof pedirApi = pedirApi): Promise<void> {
  await modificarEstadoTareas(patrolId, estado => ({...estado,envioSolicitado:true}));
  if (!opciones.freeRoam) await esperarEscaneosDeRonda(apiUrl, patrolId);
  await enviarCierre(apiUrl, patrolId, navegar, opciones, pedir);
}

async function enviarCierre(apiUrl: string, patrolId: string,
  navegar: (path: string) => void, opciones: { reason?: string; freeRoam?: boolean },
  pedir: typeof pedirApi, resumen?: { signal: AbortSignal; alConfirmar: () => void }): Promise<void> {
  const reason=opciones.reason?.trim();
  const signal = AbortSignal.timeout(15_000);
  const response=await pedir(apiUrl,`/guard/patrols/${patrolId}/${opciones.freeRoam?'free-roam/finish':'finish-early'}`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(reason?{reason}:{}),signal,
  }).catch(cause => {
    if (signal.aborted) throw new CierreSinRespuesta('La confirmación tardó demasiado. Vuelve a intentar el cierre.');
    throw cause;
  });
  if(!response.ok){
    const body=await response.json().catch(()=>null) as {message?:string}|null;
    // El mismo 409 llega tras perder el primer acuse y al intentar cerrar una pausa.
    if (opciones.freeRoam && response.status === 409 && body?.message === 'Este recorrido ya está cerrado') {
      const consulta = await pedir(apiUrl, `/checklists/patrols/${encodeURIComponent(patrolId)}/template?includeScanIds=true`,
        { signal: AbortSignal.timeout(8_000) }).catch(() => null);
      if (consulta?.ok) {
        const ronda = await consulta.json().catch(() => null) as { patrolId?: string; patrolStatus?: string } | null;
        if (ronda?.patrolId === patrolId && ronda.patrolStatus === 'completada') return volverAlInicio(patrolId, navegar);
      }
    }
    throw new CierreRechazado(body?.message??'No pudimos terminar la ronda. Tu trabajo sigue guardado; vuelve a intentarlo.');
  }
  // Una red cautiva también puede devolver 200, incluso tras perder el POST.
  const acuse = await response.json().catch(() => null) as { id?: string; status?: string } | null;
  if (acuse?.id !== patrolId || !['completada', 'incompleta', 'vencida'].includes(acuse.status ?? '')) {
    throw new CierreSinRespuesta('No pudimos confirmar el cierre de esta ronda. Comprueba tu conexión y vuelve a intentarlo.');
  }
  if (resumen?.signal.aborted) return;
  resumen?.alConfirmar();
  volverAlInicio(patrolId, navegar);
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
  const acuse = await response.json().catch(() => null) as { completed?: boolean } | null;
  if (acuse?.completed !== true) throw new Error('No pudimos confirmar el cierre. Intenta nuevamente.');
  volverAlInicio(patrolId, navegar);
}
