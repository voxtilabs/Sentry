'use client';

import { useEffect, useRef, useState } from 'react';
import { GuardShift, type GuardShiftData } from '../_components/guard-shift';
import { forgetOfflineRound, readOfflineRound } from '../_components/guard-offline-session';
import { restoreSessionFromCookies } from '../_components/use-session-refresh';
import { esAppDelGuardia } from '../_lib/app-del-guardia';

const api = process.env.NEXT_PUBLIC_API_URL ?? '/api';
const lastNavigation = 'sentrycore.offline.navigation';

/** El documento de respaldo contiene solo código, nunca la sesión o los datos del guardia. */
export default function OfflineRound() {
  const [data, setData] = useState<GuardShiftData | null>();
  const retry = useRef(() => window.location.replace('/'));
  useEffect(() => {
    if (!esAppDelGuardia(navigator.userAgent)) { setData(null); return; }
    if (window.location.search !== '?reanudar=1') { window.location.replace('/app/guardia'); return; }
    const saved = readOfflineRound();
    setData(saved);
    let stopped = false;
    let running = false;
    let attempts = 0;
    let validated = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;

    function navigate(path: string) {
      if (stopped) return;
      stopped = true;
      try { sessionStorage.setItem(lastNavigation, String(Date.now())); } catch { /* Sin almacenamiento. */ }
      window.location.replace(path);
    }
    function schedule() {
      if (stopped || document.hidden) return;
      clearTimeout(timer);
      timer = setTimeout(() => void validate(), Math.min(30_000, 2000 * 2 ** attempts++));
    }
    // navigator.onLine puede seguir en true cuando falla el DNS o se agota
    // el tiempo del portal. Comprobar la API también al volver del bloqueo.
    async function validate(manual = false) {
      if (stopped || running || document.hidden) return;
      clearTimeout(timer);
      if (!navigator.onLine && !manual) { schedule(); return; }
      running = true;
      validated = false;
      controller = new AbortController();
      const request = controller;
      const timeout = setTimeout(() => request.abort(), 12_000);
      try {
        const home = () => fetch(api + '/guard/home', {
          credentials: 'include', cache: 'no-store', signal: request.signal,
        });
        let response = await home();
        if (response.status === 401 && await restoreSessionFromCookies(api) === 'GUARDIA') response = await home();
        if (stopped) return;
        if (response.status === 401 || response.status === 403) {
          forgetOfflineRound();
          navigate('/');
          return;
        }
        if (!response.ok) return;
        const fresh = await response.json() as GuardShiftData;
        if (stopped || typeof fresh?.hasAssignment !== 'boolean') return;
        if (!saved || fresh.patrol?.id !== saved.patrol?.id || fresh.patrol?.status !== saved.patrol?.status) {
          // Si la API responde pero la página sigue caída, evitar un bucle de recargas.
          try {
            const last = Number(sessionStorage.getItem(lastNavigation));
            const elapsed = Date.now() - last;
            if (!manual && elapsed >= 0 && elapsed < 15_000) return;
          } catch { /* El respaldo funciona también con almacenamiento restringido. */ }
          if (saved) forgetOfflineRound();
          navigate('/app/guardia');
        } else {
          // No reemplazar una ronda en uso ni interrumpir la cámara o el NFC.
          validated = true;
          attempts = 0;
          return;
        }
      } catch { /* La evidencia local se mantiene con sus identificadores. */ }
      finally {
        running = false;
        clearTimeout(timeout);
        if (!stopped && !validated) schedule();
      }
    }
    const resume = () => { attempts = 0; void validate(); };
    retry.current = () => { attempts = 0; void validate(true); };
    void validate();
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      stopped = true;
      controller?.abort();
      clearTimeout(timer);
      window.removeEventListener('online', resume);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, []);
  return <main className="dashboard-shell" data-role="GUARDIA">
    <section className="dashboard-content">
      {data ? <GuardShift data={data} apiUrl={api} offlineSnapshot />
        : <section className="management-card" role="status">
          <h2>{data === undefined ? 'Abriendo ronda…' : 'Sin conexión'}</h2>
          {data === null && <><p>Para iniciar una ronda nueva o elegir un guardia, conecta el teléfono a internet.</p>
            <button className="primary-button" onClick={() => retry.current()}>Volver a conectar</button></>}
        </section>}
    </section>
  </main>;
}
