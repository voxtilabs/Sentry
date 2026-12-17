'use client';

import { hayConexion } from './guard-connectivity';
import { PlazosRecuperacion } from './guard-recuperacion-plazos';
import { useEffect } from 'react';
import { pedirApi } from './guard-outbox';
import { sincronizarTareasGuardadas } from './guard-tareas-flujo';
import { cargarEstadoTareas, modificarEstadoTareas, recuperarCapturasTareas, rehidratarTareasDurables,
  type ItemTarea, type EstadoTareas } from './guard-tareas-modelo';
import { listarFotosDeTarea, listarPendientes } from './guard-photo-store';
import { mapaEscaneosRecuperados } from './guard-scan-recovery';
import { enviarTareasAlTerminar } from './guard-round-finish';
import { escribirJson, leerJson } from './guard-storage';

const NO_DISPONIBLE_MS = 30 * 60_000;
const MAX_NO_DISPONIBLES = 128;

function plazoLectura(signal?: AbortSignal) {
  const plazo = AbortSignal.timeout(12_000);
  if (!signal) return plazo;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, plazo]) : plazo;
}

interface OpcionesRecuperacion {
  alCerrar?: (id: string) => void;
  descartadas?: Set<string>;
  recoveryScope?: string;
  signal?: AbortSignal;
}

export async function filtrarRondasParaRecuperar(apiUrl: string, patrolIds: readonly string[], signal?: AbortSignal) {
  const propias = new Set<string>();
  const valid = patrolIds.filter(id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id));
  for (let start = 0; start < valid.length; start += 100) {
    const response = await pedirApi(apiUrl, '/checklists/patrols/recovery-scope', {
      method: 'POST',
      signal: plazoLectura(signal),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patrolIds: valid.slice(start, start + 100) }),
    });
    if (!response.ok) throw new Error('No pudimos verificar la evidencia pendiente. Intenta de nuevo.');
    const body = await response.json() as { patrolIds: string[] };
    for (const id of body.patrolIds) propias.add(id);
  }
  return propias;
}

/** También se ejecuta cuando el servidor ya no ofrece la ronda recién cerrada. */
export function tareasGuardadasConTrabajo(storage: Pick<Storage, 'length' | 'key' | 'getItem'>): EstadoTareas[] {
  const estados: EstadoTareas[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith('sentrycore.guard.tareas.v1:')) continue;
    try {
      const estado = JSON.parse(storage.getItem(key) ?? 'null') as EstadoTareas | null;
      if (!estado || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(estado.patrolId) || !Array.isArray(estado.cola)) continue;
      if (estado.cola.some((r) => r.estado === 'pendiente') ||
        Object.values(estado.borradores ?? {}).some((b) => b.fotos?.some(f=>!f.photoId))) estados.push(estado);
    } catch { /* Un registro corrupto no descarta el resto de la evidencia. */ }
  }
  return estados;
}

export async function recuperarTareasGuardadas(apiUrl: string, estados: readonly EstadoTareas[],
  activePatrolId?: string, { descartadas, recoveryScope, signal, alCerrar }: OpcionesRecuperacion = {}) {
  const sinEnviar = new Set<string>();
  const clave = recoveryScope ? `sentrycore.guard.rondas-no-disponibles.v1:${recoveryScope}` : undefined;
  const guardadas = clave ? leerJson<Record<string, number> | null>(clave, {}) : {};
  const ahora = Date.now();
  const expiraciones = new Map(Object.entries(guardadas ?? {}).filter(([, vence]) => vence > ahora));
  let cambio = false;
  try {
    const candidatas = estados.filter(({ patrolId }) =>
      patrolId !== activePatrolId && !expiraciones.has(patrolId) && !descartadas?.has(patrolId));
    const propias = clave && candidatas.length > 0
      ? await filtrarRondasParaRecuperar(apiUrl, candidatas.map(estado => estado.patrolId), signal)
      : undefined;
    for (const estado of candidatas) {
      const id = estado.patrolId;
      if (signal?.aborted) break;
      if (propias && !propias.has(id)) {
        expiraciones.set(id, Date.now() + NO_DISPONIBLE_MS);
        cambio = true;
        continue;
      }
      // El servidor valida guardia y empresa. Guardamos solo el rechazo temporal:
      // la cola queda disponible cuando entre el guardia al que le pertenece.
      try {
        const ruta = `/checklists/patrols/${encodeURIComponent(id)}/template?includeScanIds=true`;
        const r = await pedirApi(apiUrl, ruta, { signal: plazoLectura(signal) });
        if (signal?.aborted || r.status === 401) break;
        if (r.status === 403 || r.status === 404) {
          if (clave) {
            expiraciones.set(id, Date.now() + NO_DISPONIBLE_MS);
            cambio = true;
          } else {
            descartadas?.add(id);
          }
          continue;
        }
        if (!r.ok) { sinEnviar.add(id); continue; }
        const body = await r.json() as { patrolStatus?: string; template?: { items: ItemTarea[] };
          syncScans?: Array<{ clientScanId: string; scanId: string; checkpointId: string }> };
        if (signal?.aborted) break;
        if (body.template?.items) {
          const fotos = await listarFotosDeTarea(id);
          await modificarEstadoTareas(id, (actual) =>
            recuperarCapturasTareas(actual, body.template!.items, body.syncScans ?? [], fotos));
        }
        if (signal?.aborted) break;
        if (body.patrolStatus && ['completada', 'incompleta', 'vencida'].includes(body.patrolStatus)) {
          alCerrar?.(id);
          await enviarTareasAlTerminar(apiUrl, id, { permitirIncompletas: true });
        } else {
          await sincronizarTareasGuardadas(apiUrl, id, mapaEscaneosRecuperados(body.syncScans ?? []));
        }
      } catch {
        if (signal?.aborted) break;
        // El lote se reintenta por ronda. Una respuesta truncada o una lectura
        // fallida no puede impedir que las demás entreguen su evidencia.
        sinEnviar.add(id);
      }
    }
  } finally {
    if (clave && cambio) escribirJson(clave, Object.fromEntries([...expiraciones].slice(-MAX_NO_DISPONIBLES)));
  }
  return sinEnviar;
}

export function useRecuperarTareasGuardadas(apiUrl: string, activePatrolId?: string, recoveryScope?: string) {
  useEffect(() => {
    const plazos = new PlazosRecuperacion();
    const descartadas = new Set<string>();
    const controller = new AbortController();
    const { signal } = controller;
    let corriendo = false;
    const sincronizar = async () => {
      if (corriendo || signal.aborted || document.visibilityState === 'hidden' || !hayConexion()) return;
      corriendo = true;
      try {
        const durables = await rehidratarTareasDurables();
        const estados = new Map(durables.map((e) => [e.patrolId, cargarEstadoTareas(e.patrolId)]));
        for (const estado of tareasGuardadasConTrabajo(window.localStorage)) estados.set(estado.patrolId, estado);
        const fotos = new Map<string, string[]>();
        for (const f of await listarPendientes()) {
          if (!f.patrolId || f.patrolId === activePatrolId) continue;
          const ids = fotos.get(f.patrolId) ?? [];
          ids.push(f.clientEventId);
          fotos.set(f.patrolId, ids);
          if (!estados.has(f.patrolId)) estados.set(f.patrolId, cargarEstadoTareas(f.patrolId));
        }
        const firmas = new Map<string, string>();
        const candidatas = [...estados.values()].filter(e => {
          const id = e.patrolId;
          if (id === activePatrolId || (!e.cola.length && !fotos.has(id) &&
            !Object.values(e.borradores ?? {}).some(b => b.fotos?.some(f => !f.photoId)))) return false;
          // Son metadatos y respuestas en memoria, nunca los blobs de IndexedDB.
          const firma = JSON.stringify([e, fotos.get(id)?.sort()]);
          firmas.set(id, firma);
          return plazos.corresponde(id, firma);
        });
        plazos.conservar(new Set(firmas.keys()));
        await recuperarTareasGuardadas(apiUrl, candidatas, activePatrolId, {
          descartadas, recoveryScope, signal,
          alCerrar: id => plazos.cerrada(id, firmas.get(id)!),
        });
      }
      catch { /* Se conserva la cola completa y se reintenta al reconectar. */ }
      finally { corriendo = false; }
    };
    void sincronizar();
    const alVolver = () => { if (document.visibilityState === 'visible') void sincronizar(); };
    const alReconectar = () => { plazos.reiniciar(); void sincronizar(); };
    window.addEventListener('online', alReconectar);
    document.addEventListener('visibilitychange', alVolver);
    const timer = window.setInterval(() => void sincronizar(), 10_000);
    return () => {
      controller.abort(); window.clearInterval(timer);
      window.removeEventListener('online', alReconectar);
      document.removeEventListener('visibilitychange', alVolver);
    };
  }, [apiUrl, activePatrolId, recoveryScope]);
}
