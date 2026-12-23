'use client';

import { useEffect, useRef, useState } from 'react';
import { GuardShift, type GuardShiftData } from '../_components/guard-shift';
import {
  entranceExpiresAt, forgetOfflineRound, forgetOfflineSession,
  readEntrance, readOfflineRound, type OfflineEntrance,
} from '../_components/guard-offline-session';
import { confirmarContacto } from '../_components/guard-connectivity';
import { cierreDeResumenEnCurso } from '../_components/guard-round-finish';
import { estadoCola, sincronizar } from '../_components/guard-outbox';
import { GuardHomeEntrance } from '../_components/visits';
import { restoreSessionFromCookies } from '../_components/use-session-refresh';
import { esAppDelGuardia } from '../_lib/app-del-guardia';

const api = process.env.NEXT_PUBLIC_API_URL ?? '/api';
const lastNavigation = 'sentrycore.offline.navigation';

type GuardHome = GuardShiftData & { selectedSiteId?: string | null };

/** El documento de respaldo contiene solo código, nunca la sesión o los datos del guardia. */
export default function OfflineRound() {
  const [data, setData] = useState<GuardShiftData | null>();
  const [fromServer, setFromServer] = useState(false);
  const [entrance, setEntrance] = useState<OfflineEntrance | null>(null);
  const [retrying, setRetrying] = useState(false);
  const visiting = useRef(false);
  const retry = useRef(() => window.location.replace('/'));
  useEffect(() => {
    if (!esAppDelGuardia(navigator.userAgent)) { setData(null); return; }
    if (window.location.search !== '?reanudar=1') { window.location.replace('/app/guardia'); return; }
    let saved = readOfflineRound();
    let gate = saved ? null : readEntrance();
    setData(saved);
    setEntrance(gate);
    let stopped = false;
    let running = false;
    let attempts = 0;
    let validated = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let expires: ReturnType<typeof setTimeout> | undefined;

    function navigate(path: string) {
      if (stopped) return;
      stopped = true;
      try { sessionStorage.setItem(lastNavigation, String(Date.now())); } catch { /* Sin almacenamiento. */ }
      window.location.replace(path);
    }
    function invalidate() {
      forgetOfflineSession();
      saved = null;
      gate = null;
      setData(null);
      setFromServer(false);
      setEntrance(null);
      visiting.current = false;
    }
    function schedule() {
      if (stopped || document.hidden) return;
      clearTimeout(timer);
      timer = setTimeout(() => void validate(), Math.min(saved ? 10_000 : 30_000, 1500 * 2 ** attempts++));
    }
    function expireIfNeeded() {
      if (gate && Date.now() >= entranceExpiresAt(gate)) {
        gate = null;
        setEntrance(null);
        visiting.current = false;
      }
    }
    async function validate(manual = false) {
      expireIfNeeded();
      if (stopped || running || document.hidden) return;
      clearTimeout(timer);
      running = true;
      validated = false;
      if (manual) setRetrying(true);
      controller = new AbortController();
      const request = controller;
      const timeout = setTimeout(() => request.abort(), 12_000);
      try {
        async function portalReady(path: '/' | '/app/guardia') {
          // La API puede estar disponible antes que el portal. Impedir bucles
          // incluso con una cookie caducada, y no pisar un formulario recién abierto.
          if (visiting.current || document.hidden || stopped) return false;
          try {
            const elapsed = Date.now() - Number(sessionStorage.getItem(lastNavigation));
            if (!manual && elapsed >= 0 && elapsed < 15_000) return false;
          } catch { /* Respaldo con almacenamiento restringido. */ }
          const portal = await fetch(path, {
            method:'HEAD', credentials:'include', cache:'no-store',
            redirect:path === '/' ? 'follow' : 'error', signal:request.signal,
          });
          return portal.ok && new URL(portal.url).origin === location.origin &&
            portal.headers.get('content-type')?.includes('text/html') &&
            !stopped && !visiting.current && !document.hidden;
        }
        // Consultar directamente, incluso si Android mantiene onLine=false.
        const home = () => fetch(api + '/guard/home', {
          credentials: 'include', cache: 'no-store', signal: request.signal, redirect:'error',
        });
        let response = await home();
        if (response.status === 401) {
          const role = await restoreSessionFromCookies(api, request.signal);
          if (stopped || request.signal.aborted) return;
          if (role === 'GUARDIA') response = await home();
        }
        if (stopped) return;
        if (response.status === 401 || response.status === 403) {
          invalidate();
          if (await portalReady('/')) navigate('/');
          return;
        }
        if (!response.ok) return;
        const fresh = await response.json() as GuardHome;
        if (stopped || typeof fresh?.hasAssignment !== 'boolean' || !fresh.recoveryScope) return;
        const scope = saved?.recoveryScope ?? gate?.recoveryScope;
        if ((scope && scope !== fresh.recoveryScope) || (gate && gate.siteId !== fresh.selectedSiteId)) {
          invalidate();
        }
        confirmarContacto();
        const busy = () => saved && (cierreDeResumenEnCurso(saved.patrol?.id, saved.recoveryScope)
          || estadoCola().soloEnMemoria);
        if (saved && saved.recoveryScope === fresh.recoveryScope) {
          // Puede haber llegado la copia de Android aunque el WebView no haya
          // recibido el evento online. Reconciliar también la cola del portal.
          void sincronizar(api).catch(() => undefined);
        }
        if (busy()) return;
        if (saved && saved.patrol?.id && fresh.patrol?.id === saved.patrol.id && fresh.shift && fresh.hasAssignment) {
          // El último punto puede haber cerrado la ronda sin cerrar el flujo
          // del guardia. Conservar la instancia de React y sus tareas en edición.
          if (fresh.patrol.status !== saved.patrol.status) {
            saved = fresh;
            setData(fresh);
            setFromServer(true);
          }
          validated = true;
          attempts = 0;
          return;
        }
        if (!await portalReady('/app/guardia') || busy()) return;
        if (saved && fresh.patrol?.id !== saved.patrol?.id) forgetOfflineRound();
        navigate('/app/guardia');
      } catch { /* La evidencia local se mantiene con sus identificadores. */ }
      finally {
        running = false;
        clearTimeout(timeout);
        if (!stopped) {
          if (manual) setRetrying(false);
          if (!validated) schedule();
        }
      }
    }
    const resume = () => { attempts = 0; void validate(); };
    retry.current = () => { attempts = 0; void validate(true); };
    if (gate) expires = setTimeout(expireIfNeeded, Math.max(0, entranceExpiresAt(gate) - Date.now()));
    void validate();
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      stopped = true;
      controller?.abort();
      clearTimeout(timer);
      clearTimeout(expires);
      window.removeEventListener('online', resume);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, []);
  return <main className="dashboard-shell" data-role="GUARDIA" data-guard-offline="2">
    <section className="dashboard-content">
      {data ? <GuardShift data={data} apiUrl={api} offlineSnapshot={!fromServer} />
        : entrance ? <GuardHomeEntrance context={entrance.context} initialSiteId={entrance.siteId} apiUrl={api}
          onOpenChange={open=>{visiting.current=open;if(!open)retry.current();}}>
          <header className="guard-offline-title">
            <h1>Mi turno</h1>
            <p>{entrance.context.sites[0]?.name}</p>
            <p role="status">Sin conexión para cargar rondas. Volverás automáticamente al recuperar señal.</p>
            <button
              type="button"
              className="secondary-button"
              disabled={retrying}
              onClick={() => retry.current()}
            >
              {retrying ? 'Reintentando…' : 'Reintentar conexión'}
            </button>
          </header>
        </GuardHomeEntrance>
        : <section className="management-card guard-reconnect" role="status">
          <h2>SentryCore</h2>
          <p>{data === undefined ? 'Abriendo…' : 'Reconectando…'}</p>
          {data === null && (
            <button className="primary-button" disabled={retrying} onClick={() => retry.current()}>
              {retrying ? 'Reintentando…' : 'Reintentar'}
            </button>
          )}
        </section>}
    </section>
  </main>;
}
