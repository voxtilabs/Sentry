'use client';

import { useEffect, useState } from 'react';
import { operationError, operationRequest } from './operations-client';

interface GuardJourney {
  guardId: string;
  guardName: string;
  siteId: string;
  enteredAt: string | null;
  expectedExitAt: string | null;
  exitedAt: string | null;
  siteName: string;
  timezone: string;
  lastPatrolAt: string | null;
}

function time(value: string, timeZone: string) {
  return <time dateTime={value}>{new Intl.DateTimeFormat('es-CL', {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone,
  }).format(new Date(value))}</time>;
}

export function GuardJourneys({ apiUrl, siteId }: { apiUrl: string; siteId?: string }) {
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<GuardJourney[]>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const query = siteId ? `?siteId=${encodeURIComponent(siteId)}` : '';
    setEntries(undefined);
    setError('');
    void operationRequest<GuardJourney[]>(`${apiUrl}/supervisor/jornadas${query}`, 'GET', undefined, controller.signal)
      .then(items => { if (!controller.signal.aborted) setEntries(items); })
      .catch(cause => { if (!controller.signal.aborted) setError(operationError(cause)); });
    return () => controller.abort();
  }, [apiUrl, siteId, open, attempt]);

  return <details className="management-card management-wide" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Jornadas de guardias</summary>
    <p>Ingresos, salidas y rondas iniciadas por recinto en las últimas 24 horas.</p>
    {error && <p role="alert">{error} <button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>Reintentar</button></p>}
    {!entries && !error && <p role="status">Consultando jornadas…</p>}
    {entries?.length === 0 && <p>Sin ingresos ni rondas recientes en este alcance.</p>}
    {entries && entries.length > 0 && <ul aria-label="Jornadas registradas">
      {entries.map(entry => <li key={`${entry.guardId}:${entry.siteId}`} className="management-row">
        <div>
          <strong>{entry.guardName}</strong>
          <small>{entry.siteName}</small>
        </div>
        <div>
          {entry.enteredAt ? <>
            <span>Ingreso {time(entry.enteredAt, entry.timezone)}</span>
            {entry.exitedAt
              ? <small>Salida registrada {time(entry.exitedAt, entry.timezone)}</small>
              : entry.expectedExitAt && <small>Salida estimada {time(entry.expectedExitAt, entry.timezone)} · Sin cierre registrado</small>}
          </> : <span>Sin ingreso reciente registrado</span>}
          {entry.lastPatrolAt && <small>Última ronda iniciada {time(entry.lastPatrolAt, entry.timezone)}</small>}
        </div>
      </li>)}
    </ul>}
  </details>;
}
