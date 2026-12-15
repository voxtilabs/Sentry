'use client';

import { forgetOfflineRound, RONDA_CERRADA_CONFIRMADA } from './guard-offline-session';
import { listarPendientes } from './guard-photo-store';
import { cargarEstadoRonda } from './guard-shift-state';
import { subirFotoPersistida } from './guard-evidence-upload';
import { useState } from 'react';
import { crearClientePuente } from '../_lib/bridge/web-client';
import { pedirApi, sincronizar, estadoCola } from './guard-outbox';
import { filtrarRondasParaRecuperar, recuperarTareasGuardadas } from './guard-tareas-recuperacion';
import { cargarEstadoTareas, rehidratarTareasDurables, tareasPendientesDeSubir } from './guard-tareas-modelo';

import { rondasConEvidenciaAlCerrar } from './guard-end-day-evidence';
import type { GuardHomeData } from './guard-home';

export function GuardEndDay() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [puedeDejarPendiente, setPuedeDejarPendiente] = useState(false);
  async function end(dejarPendiente = false) {
    if (busy) return;
    setBusy(true); setError(''); setPuedeDejarPendiente(false);
    const api = process.env.NEXT_PUBLIC_API_URL ?? '/api';
    try {
      if (!navigator.onLine) throw new Error('Conéctate para terminar la jornada y cambiar de guardia.');
      await sincronizar(api);
      if (estadoCola().pendientes) throw new Error('Espera a que se envíen los registros pendientes.');
      const states = rondasConEvidenciaAlCerrar(await rehidratarTareasDurables(), window.localStorage, await listarPendientes());
      const ownIds = await filtrarRondasParaRecuperar(api, [...states.keys()]);
      const rondaPorFoto = new Map<string, string>();
      const rondaPorEscaneo = new Map<string, string>();
      const cerradas = new Set<string>();
      const own: typeof states = new Map();
      for (const [id, e] of states) {
        if (!ownIds.has(id)) continue;
        const check = await pedirApi(api, `/checklists/patrols/${id}/template?includeScanIds=true`);
        if (check.status === 403 || check.status === 404) continue;
        if (!check.ok) throw new Error('No pudimos verificar la evidencia pendiente. Intenta de nuevo.');
        const body = await check.json() as { patrolStatus?: string; syncScans?: Array<{ scanId: string; clientScanId: string }> };
        if (['completada', 'incompleta', 'vencida'].includes(body.patrolStatus ?? '')) cerradas.add(id);
        for (const scan of body.syncScans ?? []) {
          rondaPorEscaneo.set(scan.scanId, id);
          rondaPorFoto.set(scan.clientScanId, id);
        }
        for (const n of cargarEstadoRonda(id).novedades) rondaPorFoto.set(n.clientEventId, id);
        own.set(id, e);
      }
      const rondaDeFoto = (foto: Awaited<ReturnType<typeof listarPendientes>>[number]) =>
        foto.patrolId ?? rondaPorFoto.get(foto.clientEventId) ?? rondaPorEscaneo.get(foto.serverId ?? '');
      for (const foto of await listarPendientes()) {
        const ronda = rondaDeFoto(foto);
        if (ronda && own.has(ronda) && foto.destino !== 'tarea' && foto.serverId) {
          await subirFotoPersistida(api, foto.clientEventId, foto.serverId);
        }
      }
      const sinEnviar = await recuperarTareasGuardadas(api, [...own.values()]);
      for (const foto of await listarPendientes()) {
        const ronda = rondaDeFoto(foto);
        if (ronda && own.has(ronda)) sinEnviar.add(ronda);
      }
      for (const id of own.keys()) {
        if (tareasPendientesDeSubir(cargarEstadoTareas(id))) sinEnviar.add(id);
      }
      if (sinEnviar.size) {
        if ([...sinEnviar].some(id => !cerradas.has(id))) {
          throw new Error('Hay evidencia pendiente de una ronda abierta. Termina la ronda antes de cambiar de guardia.');
        }
        const home = await pedirApi(api, '/guard/home');
        if (!home.ok) throw new Error('No pudimos verificar el estado de tu jornada. Intenta de nuevo.');
        const { patrol } = await home.json() as Pick<GuardHomeData, 'patrol'>;
        if (patrol?.status === 'en_curso' || patrol?.status === 'pausada') {
          throw new Error('Termina tu ronda actual antes de cambiar de guardia.');
        }
        if (!dejarPendiente) {
          setPuedeDejarPendiente(true);
          throw new Error('Queda evidencia de una ronda cerrada. Puedes terminar la jornada y el envío se reintentará cuando vuelvas a ingresar.');
        }
      }
      const response = await pedirApi(api, '/auth/guard-day/end', { method: 'POST' });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { message?: string } | null;
        throw new Error(typeof body?.message === 'string' ? body.message : 'No pudimos terminar tu jornada.');
      }
      forgetOfflineRound();
      const bridge = crearClientePuente();
      try {
        const connected = await bridge.conectar();
        if (connected.clase === 'listo') {
          bridge.detenerTraza();
          await bridge.borrarRutaOffline().catch(() => undefined);
        }
      } catch { /* El cierre ya fue confirmado: un puente lento no impide volver al selector. */ }
      finally { bridge.desconectar(); }
      window.dispatchEvent(new Event(RONDA_CERRADA_CONFIRMADA));
      window.location.replace('/?guardias=1');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No pudimos terminar tu jornada.');
      setBusy(false);
    }
  }
  return <div className="guard-end-day">
    <button className="secondary-button" type="button" disabled={busy} onClick={() => void end()}>
      {busy ? 'Finalizando…' : 'Término de Jornada'}
    </button>
    {error ? <p role="alert">{error}</p> : null}
    {puedeDejarPendiente ? (
      <button className="secondary-button" type="button" disabled={busy} onClick={() => void end(true)}>
        Terminar jornada con evidencia pendiente
      </button>
    ) : null}
  </div>;
}
