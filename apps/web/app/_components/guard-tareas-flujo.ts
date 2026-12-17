'use client';

import { subirFotoDeTarea, enviarRespuestasDeTareas } from './guard-outbox';
import { conSubidasAcotadas } from './guard-upload-pool';
import { anotarReciboFotoTarea, borrarFotoDeTareaConfirmada, buscarCopiasDeTarea, conSubidaExclusiva, leerFoto } from './guard-photo-store';
import {
  agruparCopiasDeTarea,
  anotarFotoDeTarea,
  enviarPendientes,
  fotosDeTareaAdoptables,
  cargarEstadoTareas,
  cargarPlantillaTareas,
  modificarEstadoTareas,
  rehidratarTareasDurables,
  type CopiaDeTarea,
  type EstadoTareas,
} from './guard-tareas-modelo';

/**
 * El pegamento entre el modelo de tareas y la red (#265).
 *
 * Acá no se decide nada: QUÉ se manda, QUÉ espera foto y QUÉ se adopta lo dice
 * `guard-tareas-modelo`, que es puro y tiene pruebas. Esto solo hace la parte
 * que toca IndexedDB y `fetch`, y existe separado del componente porque lo
 * necesitan dos: el panel del punto y el arranque de la pantalla, que repara en
 * frío lo que quedó a medias en la sesión anterior.
 *
 * La foto de la tarea recorre EXACTAMENTE el mismo camino que la del punto —se
 * procesa con marca de agua, se guarda en el almacén persistente antes de tocar
 * la red y cuelga del escaneo, en `/evidence/scans/:scanId/photos`—. Lo único
 * distinto es que acá hace falta el id que devuelve el servidor: la respuesta
 * del checklist lo cita como `photoId`.
 */

/**
 * Sube la foto de una tarea desde el almacén y la borra si el servidor la
 * recibió. `photoId` es lo que la respuesta necesita para poder citarla.
 *
 * `conSubidaExclusiva` es el mismo candado de siempre: la misma foto no se manda
 * dos veces a la vez. Y no es teórico — la API rechaza con 409 el sha256
 * repetido, así que el segundo POST volvería como «no se pudo subir» de una foto
 * que el servidor sí tiene.
 */
export async function subirFotoDeTareaGuardada(
  apiUrl: string,
  clientPhotoId: string,
  scanId: string,
  checkpointId?: string,
): Promise<{ ok: boolean; photoId?: string }> {
  const subida = await conSubidaExclusiva(clientPhotoId, async () => {
    const guardada = await leerFoto(clientPhotoId);
    // `undefined` = ya no estaba: otro camino la subió y la borró.
    if (!guardada) return undefined;
    if (guardada.photoId) {
      idsDeFotoDeTarea.set(clientPhotoId, guardada.photoId);
      return true;
    }
    const punto = guardada.checkpointId ?? checkpointId;
    if (guardada.checkpointId && checkpointId && guardada.checkpointId !== checkpointId) return false;
    const escaneoGuardado = guardada.serverId && guardada.serverId !== scanId ? guardada.serverId : undefined;
    if (escaneoGuardado && !punto) return false;
    // La hora de CAPTURA que quedó con la foto, no la de ahora: esta subida
    // puede ocurrir horas después, al recuperar señal.
    const resultado = await subirFotoDeTarea(
      apiUrl,
      escaneoGuardado ?? scanId,
      guardada.blob as File,
      guardada.takenAtDevice,
      ...(punto ? [punto] as const : []),
    );
    if (!resultado.ok) return false;
    if (resultado.photoId) idsDeFotoDeTarea.set(clientPhotoId, resultado.photoId);
    if (resultado.photoId) await anotarReciboFotoTarea(clientPhotoId, resultado.photoId);
    return true;
  });

  const photoId = idsDeFotoDeTarea.get(clientPhotoId);
  // `undefined` = la foto ya no estaba. Si la subió otro camino de esta misma
  // sesión, su id quedó anotado y la respuesta igual puede citarlo.
  if (subida === undefined) return photoId ? { ok: true, photoId } : { ok: false };
  return subida && photoId ? { ok: true, photoId } : { ok: subida };
}

/**
 * El id que devolvió el servidor por cada foto de tarea, POR CLAVE de foto.
 *
 * Vive fuera de `conSubidaExclusiva` porque ese candado comparte un booleano
 * entre quienes esperan la misma subida y el id no cabe ahí. Y va en un mapa y
 * no en una variable suelta a propósito: dos tareas del mismo punto suben casi
 * a la vez, y cruzar los ids sería colgarle a una tarea la evidencia de otra.
 */
const idsDeFotoDeTarea = new Map<string, string>();

/**
 * Reparación en frío al abrir la pantalla: las fotos de tarea que quedaron sin
 * el id de su escaneo y ya lo pueden tener, según el estado de la ronda.
 */
export async function adoptarFotosDeTareas(
  apiUrl: string,
  estado: EstadoTareas,
  /**
   * Escaneos con su id de servidor. Sirven los registros de la ronda
   * (`EstadoRonda['puntos']`) y también el mapa que se arma con los veredictos
   * recién llegados: lo único que hace falta de cada uno es ese par.
   */
  registros: Readonly<Record<string, { clientScanId: string; scanId?: string; checkpointId?: string }>>,
): Promise<EstadoTareas> {
  let siguiente = estado;
  const puntosPorFoto = new Map<string, string>();
  for (const respuesta of estado.cola) {
    if (!respuesta.checkpointId) continue;
    for (const foto of respuesta.fotos ?? []) puntosPorFoto.set(foto.clientPhotoId, respuesta.checkpointId);
    if (respuesta.clientPhotoId) puntosPorFoto.set(respuesta.clientPhotoId, respuesta.checkpointId);
  }
  const plantilla = cargarPlantillaTareas(estado.patrolId);
  for (const item of plantilla?.hasChecklist ? plantilla.template.items : []) {
    if (!item.checkpointId) continue;
    for (const foto of estado.borradores?.[item.id]?.fotos ?? []) puntosPorFoto.set(foto.clientPhotoId, item.checkpointId);
  }
  const recibos = await conSubidasAcotadas(fotosDeTareaAdoptables(estado, registros), async ({ clientPhotoId, scanId }) => ({
    clientPhotoId, subida: await subirFotoDeTareaGuardada(apiUrl, clientPhotoId, scanId, puntosPorFoto.get(clientPhotoId)),
  }));
  for (const { clientPhotoId, subida } of recibos) {
    if (subida.ok && subida.photoId) {
      siguiente = anotarFotoDeTarea(siguiente, clientPhotoId, subida.photoId);
    }
  }
  return siguiente;
}

/**
 * Manda lo que la cola tenga listo. Sin señal devuelve el mismo estado: la cola
 * queda intacta y se reintenta sola en el próximo intento.
 */
export function sincronizarTareas(apiUrl: string, estado: EstadoTareas): Promise<EstadoTareas> {
  return enviarPendientes(estado, (lote) =>
    enviarRespuestasDeTareas(apiUrl, estado.patrolId, lote),
  );
}

const sincronizaciones = new Map<string, Promise<EstadoTareas>>();

async function copiasConRecibo(estado: EstadoTareas, registros: Parameters<typeof adoptarFotosDeTareas>[2]) {
  const copias: CopiaDeTarea[] = [];
  const escaneos = new Map(Object.values(registros).map(r => [r.clientScanId, r]));
  const plantilla = cargarPlantillaTareas(estado.patrolId);
  const items = plantilla?.hasChecklist ? plantilla.template.items : [];
  const borradores = Object.entries(estado.borradores ?? {}).map(([itemId, b]) =>
    ({ ...b, itemId, checkpointId: items.find(t => t.id === itemId)?.checkpointId }));
  for (const r of [...estado.cola.filter(r => r.estado === 'pendiente'), ...borradores]) {
    if (!r.clientScanId || !r.checkpointId || !r.fotos || r.fotos.length < 2 || r.fotos.every(f => f.photoId)) continue;
    const escaneo = escaneos.get(r.clientScanId);
    if (!escaneo?.scanId || (escaneo.checkpointId && escaneo.checkpointId !== r.checkpointId)) continue;
    copias.push(...await buscarCopiasDeTarea(r.fotos, {
      patrolId: estado.patrolId, itemId: r.itemId, checkpointId: r.checkpointId,
      clientScanId: r.clientScanId, scanId: escaneo.scanId,
    }));
  }
  return copias;
}

/**
 * Anticipa únicamente las fotos de tareas confirmadas, de dos en dos.
 * La respuesta y el borrado del archivo esperan al cierre. Un recibo queda
 * también en IndexedDB por si se bloquea el equipo antes de actualizar la UI.
 */
export async function anticiparFotosDeTarea(apiUrl: string, patrolId: string,
  registros: Parameters<typeof adoptarFotosDeTareas>[2]): Promise<void> {
  if (sincronizaciones.has(patrolId)) return;
  const base = cargarEstadoTareas(patrolId);
  if (base.envioSolicitado !== false) return;
  const paraSubir = { ...base, borradores: {}, cola: base.cola.filter(r => r.estado === 'pendiente') };
  let fotos = fotosDeTareaAdoptables(paraSubir, registros);
  if (!fotos.length) return;
  const puntos = new Map(paraSubir.cola.flatMap(r =>
    (r.fotos ?? []).map(f => [f.clientPhotoId, r.checkpointId ?? undefined] as const)));
  const enviar = async () => {
    let actual = base;
    const copias = await copiasConRecibo(paraSubir, registros);
    if (copias.length) {
      actual = await modificarEstadoTareas(patrolId, e => agruparCopiasDeTarea(e, copias));
      fotos = fotosDeTareaAdoptables({ ...actual, borradores: {}, cola: actual.cola.filter(r => r.estado === 'pendiente') }, registros);
    }
    // Liberar la vía de cierre en cuanto termine la pareja en curso.
    for (let i = 0; i < fotos.length; i += 2) {
      if (cargarEstadoTareas(patrolId).envioSolicitado !== false) break;
      const recibos = await Promise.all(fotos.slice(i, i + 2).map(async ({ clientPhotoId, scanId }) => {
        const { photoId } = await subirFotoDeTareaGuardada(apiUrl, clientPhotoId, scanId, puntos.get(clientPhotoId));
        return { clientPhotoId, photoId };
      }));
      if (recibos.some(r => r.photoId)) {
        actual = await modificarEstadoTareas(patrolId, reciente => {
          for (const {clientPhotoId, photoId} of recibos) {
            if (photoId) reciente = anotarFotoDeTarea(reciente, clientPhotoId, photoId);
          }
          return reciente;
        });
      }
      if (recibos.some(r => !r.photoId)) {
        const repetidas = await copiasConRecibo({ ...actual, borradores: {} }, registros);
        if (repetidas.length) actual = await modificarEstadoTareas(patrolId, e => agruparCopiasDeTarea(e, repetidas));
        break;
      }
    }
    return actual;
  };
  const trabajo = enviar().finally(() => sincronizaciones.delete(patrolId));
  sincronizaciones.set(patrolId, trabajo);
  await trabajo;
}

/** El acuse puede llegar después de la foto. No esperar al temporizador de recuperación.
 * La sincronización serializa por ronda y decide si ya corresponde enviar las respuestas.
 */
export async function alConfirmarMarcas(apiUrl: string, patrolId: string,
  registros: Parameters<typeof adoptarFotosDeTareas>[2]): Promise<void> {
  const actual = await sincronizarTareasGuardadas(apiUrl, patrolId, registros);
  if (actual.envioSolicitado === false) await anticiparFotosDeTarea(apiUrl, patrolId, registros);
}

/** Un solo envío por ronda. Relee lo capturado durante la red antes de persistir. */
export function sincronizarTareasGuardadas(apiUrl: string, patrolId: string,
  registros: Parameters<typeof adoptarFotosDeTareas>[2]): Promise<EstadoTareas> {
  const enCurso = sincronizaciones.get(patrolId);
  if (enCurso) return enCurso.then(
    () => sincronizarTareasGuardadas(apiUrl, patrolId, registros),
    () => sincronizarTareasGuardadas(apiUrl, patrolId, registros),
  );
  const promesa = (async () => {
    await rehidratarTareasDurables();
    const base = cargarEstadoTareas(patrolId);
    if (base.envioSolicitado === false) return base;
    const copias = await copiasConRecibo(base, registros);
    const adoptado = await adoptarFotosDeTareas(apiUrl, agruparCopiasDeTarea(base, copias), registros);
    // Si salieron juntas, el recibo de una pudo llegar después del rechazo de la otra.
    copias.push(...await copiasConRecibo(adoptado, registros));
    const fotos = [...adoptado.cola.flatMap((r) => r.fotos ??
      (r.clientPhotoId ? [{ clientPhotoId: r.clientPhotoId, photoId: r.photoId }] : [])),
      ...Object.values(adoptado.borradores ?? {}).flatMap((b) => b.fotos)];
    const actual = await modificarEstadoTareas(patrolId, (reciente) => {
      for (const foto of fotos) if (foto.photoId) reciente = anotarFotoDeTarea(reciente, foto.clientPhotoId, foto.photoId);
      return agruparCopiasDeTarea(reciente, copias);
    });
    if (typeof window !== 'undefined') {
      for (const r of [...actual.cola, ...Object.values(actual.borradores ?? {})]) {
        if (r.clientScanId && r.fotos?.some((f) => f.photoId)) {
          window.dispatchEvent(new CustomEvent('sentrycore:foto-tarea-subida',
            { detail: { clientScanId: r.clientScanId } }));
        }
      }
    }
    const resultado = await sincronizarTareas(apiUrl, actual);
    const siguiente = await modificarEstadoTareas(patrolId, (reciente) => {
      const enviadas = [...new Set([...reciente.enviadas, ...resultado.enviadas])];
      return { ...reciente, enviadas,
      cola: reciente.cola.filter((r) => !enviadas.includes(r.itemId)).map((r) => {
        const rechazo = resultado.cola.find((otro) => otro.itemId === r.itemId &&
          otro.respondidaAt === r.respondidaAt && otro.estado === 'rechazada');
        return rechazo ?? r;
      }) };
    });
    await conSubidasAcotadas(actual.cola.filter((r) => siguiente.enviadas.includes(r.itemId))
      .flatMap(r => r.fotos ?? (r.clientPhotoId ? [{ clientPhotoId: r.clientPhotoId, photoId: r.photoId }] : [])),
    borrarFotoDeTareaConfirmada);
    return siguiente;
  })().finally(() => sincronizaciones.delete(patrolId));
  sincronizaciones.set(patrolId, promesa);
  return promesa;
}
