'use client';

import { useEffect, useMemo, useState } from 'react';

import { LiveGuardMap, type LivePosition } from './live-guard-map';
import { pedirApi } from './guard-outbox';
import { startLivePolling } from './live-polling';
import { RecorridoPatrulla } from './recorrido-patrulla';

interface LivePatrol {
  id: string; siteId: string; siteName: string; routeName: string; guardName: string;
  status: 'pendiente' | 'en_curso'; scheduledStartAt: string; scheduledEndAt: string;
  startedAt: string | null; expectedCheckpoints: number; scannedCheckpoints: number;
  progressPct: number; lastCheckpointName: string | null; lastScanAt: string | null;
  gpsEnabled: boolean;
  position: null | { latitude: number; longitude: number; recordedAt: string; accuracyM: number | null;maxAccuracyM?:number|null };
}
interface LiveResponse { refreshedAt: string; pollAfterMs: number; patrols: LivePatrol[]; guardArrivals?: Array<{
  guardId:string;guardName:string;enteredAt:string;expectedExitAt?:string;exitedAt?:string|null;siteName?:string|null;
}> }

export function LivePatrolBoard({
  apiUrl,
  tileUrl,
  attribution,
  siteId,
  web = false,
}: {
  siteId?: string;
  apiUrl: string;
  tileUrl: string | null;
  attribution: string;
  web?: boolean;
}) {
  const [data, setData] = useState<LiveResponse | null>(null);
  const [error, setError] = useState('');
  const [recorridoAbierto, setRecorridoAbierto] = useState<string | null>(null);
  useEffect(() => {
    const polling=startLivePolling<LiveResponse>({
      load:async(signal)=>{
        const path=siteId ? `/supervisor/live?siteId=${encodeURIComponent(siteId)}` : '/supervisor/live';
        const response=await pedirApi(apiUrl,path,{signal});
        if(response.status===403)throw new Error('El recinto seleccionado no está asignado en la empresa activa. Elige un recinto en el encabezado.');
        if(!response.ok)throw new Error(response.status===401?'Tu sesión necesita renovarse. Vuelve a ingresar si el aviso persiste.':`No pudimos actualizar el tablero (${response.status}).`);
        return response.json() as Promise<LiveResponse>;
      },
      onData:(next)=>{setData(next);setError('');},
      onError:(cause)=>setError(cause instanceof Error ? cause.message : 'No pudimos actualizar el monitoreo.'),
      isVisible:()=>document.visibilityState !== 'hidden',
    });
    const refresh=()=>{void polling.refresh();};
    document.addEventListener('visibilitychange',refresh);window.addEventListener('online',refresh);window.addEventListener('focus',refresh);
    return()=>{polling.stop();document.removeEventListener('visibilitychange',refresh);window.removeEventListener('online',refresh);window.removeEventListener('focus',refresh);};
  },[apiUrl,siteId]);

  const patrols=useMemo(()=>(data?.patrols??[]).filter(p=>!siteId||p.siteId===siteId),[data,siteId]);
  const positions = useMemo<LivePosition[]>(() => patrols.flatMap((patrol) =>
    patrol.position ? [{ patrolId: patrol.id, guardName: patrol.guardName, siteName: patrol.siteName, ...patrol.position }] : [],
  ), [patrols]);

  return <section className="management-card management-wide live-board" id="monitoreo">
    <div className="card-heading"><div><span className="eyebrow">Actualización cada 5 segundos</span><h2>Rondas en vivo</h2></div><span className="status-pill">{patrols.filter((p) => p.status === 'en_curso').length} en curso</span></div>
    {error && <p className="live-error" role="alert">{error}</p>}
    {data?.guardArrivals?.length ? <details className="guard-arrivals" open>
      <summary>Jornadas de guardias · últimas 24 h</summary>
      <ul>{data.guardArrivals.map(entry => <li key={entry.guardId}>
        <strong>{entry.guardName}</strong>{entry.siteName ? ` · ${entry.siteName}` : ''}
        {' · Ingreso '}<time dateTime={entry.enteredAt}>{clock(entry.enteredAt)}</time>
        {entry.exitedAt ? <> · Salida registrada <time dateTime={entry.exitedAt}>{clock(entry.exitedAt)}</time></>
          : entry.expectedExitAt ? <> · Salida estimada <time dateTime={entry.expectedExitAt}>{clock(entry.expectedExitAt)}</time> · Sin cierre registrado</> : null}
      </li>)}</ul>
    </details> : null}
    {tileUrl && positions.length > 0 ? <LiveGuardMap positions={positions} tileUrl={tileUrl} attribution={attribution} /> : (
      <p className="live-map-empty">{tileUrl ? 'Aún no hay posiciones GPS para mostrar.' : 'El proveedor de mapas no está configurado. Las rondas siguen actualizándose.'}</p>
    )}
    <div className="live-grid">
      {patrols.map((patrol) => <article className="live-patrol" key={patrol.id}>
        <header><div><strong>{patrol.routeName}</strong><span>{patrol.siteName}</span></div><b className={patrol.status}>{patrol.status === 'en_curso' ? 'En curso' : 'Pendiente'}</b></header>
        <p>{patrol.guardName}</p>
        {web ? (
          <div className="live-progress" role="progressbar" aria-label="Avance de la ronda" aria-valuenow={patrol.progressPct}>
            <span style={{ transform: `scaleX(${patrol.progressPct / 100})` }} />
          </div>
        ) : (
          <div className="live-progress" aria-label={`${patrol.progressPct}% completado`}><span style={{ width: `${patrol.progressPct}%` }} /></div>
        )}
        <div className="live-progress-label"><strong>{patrol.scannedCheckpoints}/{patrol.expectedCheckpoints} puntos</strong><span>{patrol.progressPct}%</span></div>
        <small>
          {patrol.lastCheckpointName
            ? `Último: ${patrol.lastCheckpointName} · ${clock(patrol.lastScanAt)}`
            : patrol.status === 'pendiente'
              ? `Comienza ${clock(patrol.scheduledStartAt)}`
              : 'Esperando el primer escaneo'}
        </small>
        {patrol.gpsEnabled && (
          <small>
            {patrol.position
              ? `GPS ${clock(patrol.position.recordedAt)}${
                  patrol.position.accuracyM
                    ? patrol.position.accuracyM > (patrol.position.maxAccuracyM??50)
                      ? ` · ±${Math.round(patrol.position.accuracyM)} m (fuera de precisión para medir)`
                      : ` · ±${Math.round(patrol.position.accuracyM)} m`
                    : ''
                }`
              : 'GPS habilitado · Aún no se recibe una posición para esta ronda'}
          </small>
        )}
        {patrol.gpsEnabled && (
          <button
            type="button"
            className="text-button"
            aria-expanded={recorridoAbierto === patrol.id}
            onClick={() =>
              setRecorridoAbierto((abierto) => (abierto === patrol.id ? null : patrol.id))
            }
          >
            {recorridoAbierto === patrol.id ? 'Ocultar recorrido' : 'Ver recorrido'}
          </button>
        )}
        {recorridoAbierto === patrol.id && <RecorridoPatrulla live apiUrl={apiUrl} patrolId={patrol.id} tileUrl={tileUrl} attribution={attribution} />}
      </article>)}
    </div>
    {data && !error && !patrols.length && <div className="dashboard-empty"><strong>No hay rondas activas</strong><span>Las rondas pendientes o en curso aparecerán aquí automáticamente.</span></div>}
    <p className="live-refreshed" aria-live="polite">{data ? `Última actualización: ${clock(data.refreshedAt)}` : 'Conectando…'}</p>
  </section>;
}

function clock(value: string | null): string {
  if (!value) return 'sin registro';
  return new Intl.DateTimeFormat('es-CL', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'America/Santiago' }).format(new Date(value));
}
