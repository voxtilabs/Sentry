'use client';

import { useEffect, useState } from 'react';
import { operationError, operationRequest } from './operations-client';

interface GuardJourney {
  guardId: string;
  guardName: string;
  enteredAt: string;
  expectedExitAt: string;
  exitedAt: string | null;
  siteName: string | null;
}

const timeOfDay = new Intl.DateTimeFormat('es-CL', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Santiago',
});

function time(value: string) {
  return <time dateTime={value}>{timeOfDay.format(new Date(value))}</time>;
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
    <p>Último ingreso y salida registrada por guardia en las últimas 24 horas.</p>
    {error && <p role="alert">{error} <button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>Reintentar</button></p>}
    {!entries && !error && <p role="status">Consultando jornadas…</p>}
    {entries?.length === 0 && <p>Sin ingresos registrados en este alcance.</p>}
    {entries && entries.length > 0 && <ul aria-label="Jornadas registradas">
      {entries.map(entry => <li key={entry.guardId} className="management-row">
        <div>
          <strong>{entry.guardName}</strong>
          {entry.siteName && <small>{entry.siteName}</small>}
        </div>
        <div>
          <span>Ingreso {time(entry.enteredAt)}</span>
          {entry.exitedAt ? <small>Salida registrada {time(entry.exitedAt)}</small>
            : <small>Salida estimada {time(entry.expectedExitAt)} · Sin cierre registrado</small>}
        </div>
      </li>)}
    </ul>}
  </details>;
}
