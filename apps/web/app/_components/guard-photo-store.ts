'use client';

import type { CopiaDeTarea, EstadoTareas, FotoTarea } from './guard-tareas-modelo';

/**
 * Persistencia de las fotos de evidencia que todavía no llegaron al servidor
 * (#70).
 *
 * El problema que resuelve: hasta ahora la foto de una novedad vivía en un `Map`
 * en memoria. Si el guardia cerraba el WebView antes de recuperar señal, la foto
 * se perdía —el texto no, ese ya iba a la cola persistente— y la evidencia del
 * turno quedaba incompleta sin que nadie se enterara.
 *
 * Se usa **IndexedDB y no localStorage** porque una foto pesa megas y
 * localStorage solo guarda strings de unos pocos MB: meter la foto ahí llenaría
 * la cuota y tumbaría también la cola de texto. IndexedDB guarda Blobs binarios
 * sin serializar a base64.
 *
 * En el teléfono solo se confirma una foto después de persistirla en IndexedDB.
 * Si falla el almacenamiento, se informa y se permite reintentar; no se presenta
 * una copia volátil como evidencia guardada. El Map se reserva para SSR/tests.
 *
 * Lo que NO hace: subir en segundo plano con la app **cerrada**. Eso necesita el
 * shell nativo (WorkManager + base cifrada, #71/#72) y vive en `apps/mobile`.
 * Esta pieza cubre "sobrevive al cierre/recarga del WebView y se sube al
 * reabrir o al recuperar señal".
 */

const NOMBRE_BD = 'sentrycore.guard.fotos';
const ALMACEN = 'fotos';
const VERSION_BD = 2;
const ALMACEN_TAREAS = 'tareas';

/**
 * A qué cuelga la foto, que es lo que decide el endpoint de subida:
 * `/evidence/events/:id/photos` o `/evidence/scans/:id/photos`.
 *
 * Antes solo existían las de novedad, así que un registro guardado por una
 * versión anterior no trae el campo: al leerlo se asume `'evento'`, que es lo
 * que era. Por eso tampoco sube la versión de la base — cambiar el `keyPath`
 * sería una migración, y perder fotos pendientes al actualizar es exactamente
 * lo que este almacén existe para evitar.
 */
export type DestinoFoto = 'evento' | 'escaneo' | 'tarea';

export interface VinculoFoto {
  checkpointId?: string;
  clientScanId?: string;
  itemId?: string;
}

export interface FotoPendiente extends VinculoFoto {
  /**
   * Id de cliente de la operación a la que cuelga la foto: `clientEventId` en
   * una novedad y `clientScanId` en un escaneo. El nombre quedó del primer caso
   * porque es el `keyPath` de la base ya creada en los teléfonos.
   */
  clientEventId: string;
  /** `null` hasta que la operación sincroniza y el servidor devuelve su id. */
  serverId: string | null;
  takenAtDevice: string;
  destino: DestinoFoto;
  /** Si existe, la foto de punto espera el término de esta ronda. */
  patrolId?: string;
}

interface RegistroFoto extends FotoPendiente {
  blob: Blob;
  photoId?: string;
  /** Solo local. La hora añadida a la imagen cambia sus bytes. */
  huellaOriginal?: string;
}

export type FotoTareaGuardada = FotoPendiente & { photoId?: string };

/**
 * Reparte las pendientes entre las que ya se pueden subir (tienen `serverId`) y
 * las que todavía esperan que su novedad sincronice. Es lógica pura para poder
 * probarla sin IndexedDB.
 */
export function clasificarPendientes(pendientes: readonly FotoPendiente[]): {
  listas: FotoPendiente[];
  esperando: FotoPendiente[];
} {
  const listas: FotoPendiente[] = [];
  const esperando: FotoPendiente[] = [];
  for (const foto of pendientes) {
    (foto.serverId ? listas : esperando).push(foto);
  }
  return { listas, esperando };
}

// ------------------------------------------------------- respaldo en memoria

/** Se usa solo si IndexedDB no está disponible. */
const memoria = new Map<string, RegistroFoto>();

function hayIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function abrir(): Promise<IDBDatabase> {
  return new Promise((resolver, rechazar) => {
    const solicitud = indexedDB.open(NOMBRE_BD, VERSION_BD);
    solicitud.onupgradeneeded = () => {
      const bd = solicitud.result;
      if (!bd.objectStoreNames.contains(ALMACEN)) {
        bd.createObjectStore(ALMACEN, { keyPath: 'clientEventId' });
      }
      if (!bd.objectStoreNames.contains(ALMACEN_TAREAS)) bd.createObjectStore(ALMACEN_TAREAS, { keyPath: 'patrolId' });
    };
    solicitud.onsuccess = () => resolver(solicitud.result);
    solicitud.onerror = () => rechazar(solicitud.error);
  });
}

async function conAlmacen<T>(
  modo: IDBTransactionMode,
  fn: (almacen: IDBObjectStore) => IDBRequest<T>,
  nombre = ALMACEN,
): Promise<T> {
  const bd = await abrir();
  try {
    return await new Promise<T>((resolver, rechazar) => {
      const tx = bd.transaction(nombre, modo);
      const solicitud = fn(tx.objectStore(nombre));
      let resultado!: T;
      solicitud.onsuccess = () => { resultado = solicitud.result; };
      solicitud.onerror = () => rechazar(solicitud.error);
      tx.oncomplete = () => resolver(resultado);
      tx.onabort = () => rechazar(tx.error);
      tx.onerror = () => rechazar(tx.error);
    });
  } finally {
    bd.close();
  }
}

/** La evidencia solo se confirma cuando IndexedDB hizo commit. Un error de
 * cuota/disco se propaga: memoria volátil no puede sustituir una foto durable. */
async function conRespaldo<T>(
  operacionIdb: () => Promise<T>,
  operacionMemoria: () => T,
): Promise<T> {
  if (hayIndexedDb()) return operacionIdb();
  // SSR y pruebas no tienen disco de navegador. En una app real, fallar cerrado.
  if (typeof document !== 'undefined') throw new Error('El almacenamiento local no está disponible');
  return operacionMemoria();
}

function metadatos({
  clientEventId,
  serverId,
  takenAtDevice,
  destino,
  patrolId,
  checkpointId,
  clientScanId,
  itemId,
}: RegistroFoto): FotoPendiente {
  // `destino` puede faltar en un registro escrito por la versión anterior:
  // entonces era siempre la foto de una novedad.
  return { clientEventId, serverId, takenAtDevice, destino: destino ?? 'evento', ...(patrolId ? { patrolId } : {}),
    ...(checkpointId ? { checkpointId } : {}), ...(clientScanId ? { clientScanId } : {}), ...(itemId ? { itemId } : {}) };
}

// ------------------------------------------------------------- API pública

/** Guarda (o reemplaza) una foto de evidencia todavía sin subir. */
export function guardarFoto(
  clientEventId: string,
  blob: Blob,
  takenAtDevice: string,
  serverId: string | null = null,
  destino: DestinoFoto = 'evento',
  patrolId?: string,
  vinculo?: VinculoFoto & { huellaOriginal?: string },
): Promise<void> {
  const registro: RegistroFoto = { clientEventId, blob, serverId, takenAtDevice, destino, ...(patrolId ? { patrolId } : {}), ...vinculo };
  return conRespaldo(
    async () => {
      await conAlmacen('readwrite', (almacen) => almacen.put(registro));
    },
    () => {
      memoria.set(clientEventId, registro);
    },
  );
}

function leerRegistro(id: string): Promise<RegistroFoto | undefined> {
  return conRespaldo(
    () => conAlmacen<RegistroFoto | undefined>('readonly', a => a.get(id)),
    () => memoria.get(id),
  );
}

// Comparar por bloques evita tener dos fotos de cámara completas en RAM.
const BLOQUE = 512 * 1024;
async function mismosBytes(a: Blob, b: Blob): Promise<boolean> {
  if (!a.size || a.size !== b.size) return false;
  for (let inicio = 0; inicio < a.size; inicio += BLOQUE) {
    const leer = async (foto: Blob) => new Uint8Array(await foto.slice(inicio, inicio + BLOQUE).arrayBuffer());
    const [x, y] = await Promise.all([leer(a), leer(b)]);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  }
  return true;
}

async function huellaDeSeleccion(archivo: Blob): Promise<string | undefined> {
  try {
    const crypto = globalThis.crypto?.subtle;
    if (!crypto || !archivo.size) return;
    const bloques = new Uint8Array(Math.ceil(archivo.size / BLOQUE) * 32);
    for (let inicio = 0; inicio < archivo.size; inicio += BLOQUE) {
      const bytes = await archivo.slice(inicio, inicio + BLOQUE).arrayBuffer();
      bloques.set(new Uint8Array(await crypto.digest('SHA-256', bytes)), (inicio / BLOQUE) * 32);
    }
    const hash = new Uint8Array(await crypto.digest('SHA-256', bloques));
    return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
  } catch {
    // Un WebView sin Web Crypto aún puede comparar la foto procesada.
    return;
  }
}

/** Solo se consulta el borrador de esta tarea. La imagen original nunca se guarda aparte. */
export async function prepararFotoDeTarea(archivo: Blob, previas: readonly string[], procesar: () => Promise<Blob>) {
  const huellaOriginal = await huellaDeSeleccion(archivo);
  const anteriores: Blob[] = [];
  for (const id of previas) {
    const previa = await leerRegistro(id);
    if (previa?.destino !== 'tarea') continue;
    if (huellaOriginal && huellaOriginal === previa.huellaOriginal) return;
    anteriores.push(previa.blob);
  }
  const imagen = await procesar();
  for (const previa of anteriores) if (await mismosBytes(imagen, previa)) return;
  return { imagen, huellaOriginal };
}

/** Una coincidencia del archivo original no prueba que la evidencia enviada sea igual.
 * Aquí se cotejan todos los bytes procesados y el recibo durable de la misma marca. */
export async function buscarCopiasDeTarea(
  fotos: readonly FotoTarea[],
  marca: { patrolId: string; itemId: string; checkpointId: string; clientScanId: string; scanId: string },
): Promise<CopiaDeTarea[]> {
  const validas: RegistroFoto[] = [];
  for (const foto of fotos) {
    const local = await leerRegistro(foto.clientPhotoId);
    if (local?.destino !== 'tarea' || local.patrolId !== marca.patrolId || local.itemId !== marca.itemId ||
        local.checkpointId !== marca.checkpointId || local.clientScanId !== marca.clientScanId ||
        (local.serverId && local.serverId !== marca.scanId) || (foto.photoId && foto.photoId !== local.photoId)) continue;
    validas.push(local);
  }
  const copias: CopiaDeTarea[] = [];
  for (const copia of validas) {
    if (copia.photoId) continue;
    for (const original of validas) {
      if (!original.photoId?.trim() || !(await mismosBytes(original.blob, copia.blob))) continue;
      copias.push({ itemId: marca.itemId, clientScanId: marca.clientScanId, checkpointId: marca.checkpointId,
        original: original.clientEventId, photoId: original.photoId, copia: copia.clientEventId });
      break;
    }
  }
  return copias;
}

/** Fija el id de servidor una vez que la operación sincronizó. */
export async function fijarServerId(clientEventId: string, serverId: string): Promise<void> {
  const registro = await leerRegistro(clientEventId);
  if (!registro || registro.serverId === serverId) return;
  const actualizado = { ...registro, serverId };
  await conRespaldo(
    async () => { await conAlmacen('readwrite', (almacen) => almacen.put(actualizado)); },
    () => { memoria.set(clientEventId, actualizado); },
  );
}

/** Devuelve el Blob de la foto, o `undefined` si ya no está. */
/**
 * Devuelve la foto CON su hora de captura.
 *
 * Devolver solo el blob era el bug: quien subia ponia `new Date()`, o sea la
 * hora en que hubo señal. En un producto cuyo sentido es demostrar que alguien
 * estuvo en un lugar A UNA HORA, esa diferencia no es un detalle: una ronda
 * hecha a las 03:00 y sincronizada a las 07:00 quedaba registrada a las 07:00.
 */
export function leerFoto(
  clientEventId: string,
): Promise<{ blob: Blob; takenAtDevice: string; destino: DestinoFoto; patrolId?: string; photoId?: string; serverId?: string; checkpointId?: string } | undefined> {
  const leida = (registro: RegistroFoto | undefined) =>
    registro
      ? {
          blob: registro.blob,
          takenAtDevice: registro.takenAtDevice,
          destino: registro.destino ?? ('evento' as const),
          ...(registro.patrolId ? { patrolId: registro.patrolId } : {}),
          ...(registro.photoId ? { photoId: registro.photoId } : {}),
          ...(registro.serverId ? { serverId: registro.serverId } : {}),
          ...(registro.checkpointId ? { checkpointId: registro.checkpointId } : {}),
        }
      : undefined;
  return conRespaldo(
    async () =>
      leida(await conAlmacen<RegistroFoto | undefined>('readonly', (a) => a.get(clientEventId))),
    () => leida(memoria.get(clientEventId)),
  );
}

/** Recibo duradero: se escribe antes de borrar el blob o enviar la respuesta. */
export async function anotarReciboFotoTarea(clientPhotoId: string, photoId: string): Promise<void> {
  const registro = await leerRegistro(clientPhotoId);
  if (!registro) return;
  const siguiente = { ...registro, photoId };
  await conRespaldo(async () => { await conAlmacen('readwrite', (a) => a.put(siguiente)); },
    () => { memoria.set(clientPhotoId, siguiente); });
}

/** En el caso excepcional de una copia se verifica de nuevo al recibir el acuse.
 * No borrar un archivo distinto si se reemplazó mientras viajaba la respuesta. */
export async function borrarFotoDeTareaConfirmada(foto: FotoTarea): Promise<void> {
  if (!foto.photoId) return;
  if (!foto.copias?.length) return borrarFoto(foto.clientPhotoId);
  const original = await leerRegistro(foto.clientPhotoId);
  if (original?.destino !== 'tarea' || original.photoId !== foto.photoId) return;
  for (const id of foto.copias) {
    const copia = await leerRegistro(id);
    if (copia?.destino !== 'tarea' || copia.photoId || copia.patrolId !== original.patrolId ||
        copia.itemId !== original.itemId || copia.clientScanId !== original.clientScanId ||
        copia.checkpointId !== original.checkpointId ||
        (copia.serverId && original.serverId && copia.serverId !== original.serverId)) continue;
    if (await mismosBytes(original.blob, copia.blob)) await borrarFoto(id);
  }
  await borrarFoto(foto.clientPhotoId);
}

/** Borra la foto: se llama recién cuando el servidor confirmó la subida. */
export function borrarFoto(clientEventId: string): Promise<void> {
  return conRespaldo(
    async () => {
      await conAlmacen('readwrite', (almacen) => almacen.delete(clientEventId));
    },
    () => {
      memoria.delete(clientEventId);
    },
  );
}

/**
 * Subidas en curso, por foto. La MISMA foto no se manda dos veces a la vez: si
 * dos caminos la agarran juntos, el segundo espera el desenlace del primero.
 *
 * No es teórico. Cuando el veredicto de la cola llega mientras la foto del punto
 * todavía se procesa, quedan dos caminos con el id del escaneo en la mano y los
 * dos a punto de subirla. Y el segundo POST no es inofensivo: la API rechaza con
 * 409 el sha256 repetido —imagen reusada es LA marca de fraude de evidencia—,
 * así que volvería como "no se pudo subir" y dejaría al guardia viendo «Falta la
 * foto» de una foto que el servidor sí tiene.
 */
const subidasEnCurso = new Map<string, Promise<boolean | undefined>>();

/**
 * Corre la subida de esta foto una sola vez: quien llegue mientras está en vuelo
 * recibe la misma promesa y, por lo tanto, el mismo desenlace.
 */
export function conSubidaExclusiva(
  clientEventId: string,
  subir: () => Promise<boolean | undefined>,
): Promise<boolean | undefined> {
  const enCurso = subidasEnCurso.get(clientEventId);
  if (enCurso) return enCurso;

  const subida = subir().finally(() => {
    subidasEnCurso.delete(clientEventId);
  });
  subidasEnCurso.set(clientEventId, subida);
  return subida;
}

/** Metadatos de todas las fotos pendientes, sin cargar los Blobs. */
export async function listarPendientes(): Promise<FotoPendiente[]> {
  const registros = await conRespaldo(
    () => conAlmacen<RegistroFoto[]>('readonly', a => a.getAll()),
    () => Array.from(memoria.values()),
  );
  const pendientes = registros.filter(r => !r.photoId);
  const copias = new Set<string>();
  // Solo consultar las tareas si hay archivos sin acuse junto a posibles originales.
  if (pendientes.some(r => r.destino === 'tarea') && registros.some(r => r.destino === 'tarea' && r.photoId)) {
    const recibos = new Map(registros.map(r => [r.clientEventId, r.photoId]));
    for (const estado of await leerTareasDurables()) {
      for (const r of [...estado.cola, ...Object.values(estado.borradores ?? {})]) {
        for (const f of r.fotos ?? []) {
          if (!f.photoId || recibos.get(f.clientPhotoId) !== f.photoId) continue;
          for (const id of f.copias ?? []) copias.add(id);
        }
      }
    }
  }
  return pendientes.filter(r => r.destino !== 'tarea' || !copias.has(r.clientEventId)).map(metadatos);
}

/** Incluye el acuse que pudo guardarse antes que el estado de la respuesta. */
export function listarFotosDeTarea(patrolId: string): Promise<FotoTareaGuardada[]> {
  const seleccion = (registros: RegistroFoto[]) => registros
    .filter((foto) => foto.destino === 'tarea' && (!foto.patrolId || foto.patrolId === patrolId))
    .map((foto) => ({ ...metadatos(foto), photoId: foto.photoId }));
  return conRespaldo(
    async () => seleccion(await conAlmacen<RegistroFoto[]>('readonly', (a) => a.getAll())),
    () => seleccion(Array.from(memoria.values())),
  );
}

/** Cuántas fotos quedan por subir, para mostrárselo al guardia. */
export async function contarPendientes(): Promise<number> {
  return (await listarPendientes()).length;
}

/** Solo para pruebas: vacía el respaldo en memoria entre casos. */
export function _reiniciarMemoria(): void {
  memoria.clear();
  tareasMemoria.clear();
  subidasEnCurso.clear();
}

const tareasMemoria = new Map<string, EstadoTareas>();

export function persistirTareasDurables(estado: EstadoTareas): Promise<void> {
  return conRespaldo(async () => { await conAlmacen('readwrite', (a) => a.put(estado), ALMACEN_TAREAS); },
    () => { tareasMemoria.set(estado.patrolId, JSON.parse(JSON.stringify(estado)) as EstadoTareas); });
}

export function leerTareasDurables(): Promise<EstadoTareas[]> {
  return conRespaldo(() => conAlmacen<EstadoTareas[]>('readonly', (a) => a.getAll(), ALMACEN_TAREAS),
    () => JSON.parse(JSON.stringify([...tareasMemoria.values()])) as EstadoTareas[]);
}

export function borrarTareasDurables(patrolId: string): Promise<void> {
  return conRespaldo(async () => { await conAlmacen('readwrite', (a) => a.delete(patrolId), ALMACEN_TAREAS); },
    () => { tareasMemoria.delete(patrolId); });
}
