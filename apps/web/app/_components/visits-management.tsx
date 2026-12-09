'use client';

import { IconSearch } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { operationError, operationRequest } from './operations-client';
import { VehicleResult, type Visit, type VisitsContext } from './visits';
import styles from './visits-management.module.css';

type HistoryVisit = Visit & { siteId: string; timezone: string };
interface History {
  visits: HistoryVisit[];
  next: string | null;
  metrics: { total: number; open: number; exited: number; vehicles: number };
}

const metrics = [
  ['total', 'Ingresos registrados'],
  ['open', 'Sin salida registrada'],
  ['exited', 'Salidas registradas'],
  ['vehicles', 'Ingresos en vehículo'],
] as const;

const number = new Intl.NumberFormat('es-CL');

function visitTime(date: string, timezone: string) {
  return new Intl.DateTimeFormat('es-CL', {
    dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23', timeZone: timezone,
  }).format(new Date(date));
}

export function VisitsManagement({ apiUrl, initialSiteId, scopeInHeader = false }: {
  apiUrl: string; initialSiteId?: string; scopeInHeader?: boolean;
}) {
  const [context, setContext] = useState<VisitsContext>();
  const [contextError, setContextError] = useState('');
  const [siteId, setSite] = useState(initialSiteId ?? '');
  const [entry, setEntry] = useState('');
  const [search, setSearch] = useState('');
  const [date, setDate] = useState('');
  const [retry, setRetry] = useState(0);
  const [page, setPage] = useState<{ key: string; previous: string[] }>();
  const [result, setResult] = useState<{ key: string; history?: History; error?: string }>();
  const endpoint = `${apiUrl}/visits/management`;
  const site = context?.sites.find(item => item.id === siteId);
  const unavailable = Boolean(context && siteId && !site);
  const scopeKey = JSON.stringify([siteId, search, date]);
  const previous = page?.key === scopeKey ? page.previous : [];
  const before = previous.at(-1);
  const resultKey = JSON.stringify([scopeKey, before, retry]);
  const current = result?.key === resultKey ? result : undefined;
  const history = current?.history;
  const searching = entry.trim() !== search;
  const hasSites = Boolean(context?.sites.length && !unavailable);
  const loading = (!context && !contextError) || (hasSites && (!current || searching));

  useEffect(() => {
    const timeout = window.setTimeout(() => setSearch(entry.trim()), 300);
    return () => window.clearTimeout(timeout);
  }, [entry]);

  useEffect(() => {
    if (context) return;
    const controller = new AbortController();
    void operationRequest<VisitsContext>(endpoint + '/context', 'GET', undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setContext(value); })
      .catch(cause => { if (!controller.signal.aborted) setContextError(operationError(cause)); });
    return () => controller.abort();
  }, [context, endpoint, retry]);

  useEffect(() => {
    if (!hasSites) return;
    const controller = new AbortController();
    void operationRequest<History>(endpoint + '/history', 'POST', {
      siteId: siteId || undefined, search: search || undefined, date: date || undefined, before,
    }, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult({ key: resultKey, history: value });
    }).catch(cause => {
      if (!controller.signal.aborted) setResult({ key: resultKey, error: operationError(cause) });
    });
    return () => controller.abort();
  }, [before, date, endpoint, hasSites, resultKey, search, siteId]);

  function retryLoad() {
    setContextError('');
    setRetry(value => value + 1);
  }

  const names = new Map(context?.sites.map(item => [item.id, item.name]));

  return <section className={`management-card ${styles.workspace}`} aria-labelledby="visits-management-title">
    <div className="card-heading"><div>
      <h2 id="visits-management-title">Historial de visitas</h2>
      <p className="form-note">{site?.name ?? (scopeInHeader ? 'Recintos autorizados de la empresa activa' : 'Todos los recintos de esta empresa')}</p>
    </div></div>
    <form className={styles.filters} data-tour-detail="visitas" role="search" aria-label="Buscar visitas" onSubmit={event => {
      event.preventDefault();
      setSearch(entry.trim());
    }}>
      <label className={styles.search}>Buscar visitas
        <span>
          <IconSearch size={19} aria-hidden="true" />
          <input type="search" value={entry} maxLength={120} placeholder="Nombre, RUN, patente o destino"
            autoComplete="off" onChange={event => setEntry(event.target.value)} disabled={!hasSites} />
        </span>
      </label>
      <label>Fecha de ingreso
        <input type="date" value={date} onChange={event => setDate(event.target.value)} disabled={!hasSites} />
      </label>
      {!scopeInHeader && <label>Recinto
        <select value={siteId} onChange={event => setSite(event.target.value)} disabled={!context?.sites.length}>
          <option value="">Todos los recintos</option>
          {unavailable && <option value={siteId} disabled>Recinto no disponible</option>}
          {context?.sites.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      {(entry || date) && <button type="button" className="secondary-button" onClick={() => {
        setEntry(''); setSearch(''); setDate(''); setPage(undefined);
      }}>Limpiar búsqueda</button>}
    </form>
    {loading && <p role="status">Consultando visitas…</p>}
    {(contextError || current?.error) && <p role="alert">
      {contextError || current?.error} <button type="button" className="text-button" onClick={retryLoad}>Reintentar</button>
    </p>}
    {unavailable && <p role="alert">El recinto seleccionado no está disponible para esta consulta. Elige otro recinto.</p>}
    {context?.sites.length === 0 && <p role="status">Todavía no hay recintos habilitados para consultar visitas.</p>}
    {history && !searching && <>
      <dl className={styles.metrics} aria-label="Métricas de visitas">
        {metrics.map(([field, label]) => <div key={field}>
          <dt>{label}</dt><dd>{number.format(history.metrics[field])}</dd>
        </div>)}
      </dl>
      <p role="status" className="form-note">
        {history.metrics.total === 1 ? '1 visita encontrada' : `${number.format(history.metrics.total)} visitas encontradas`}
        {(date || search) && ' con los filtros aplicados'}
      </p>
      {history.visits.length ? <ul className={styles.list} aria-label="Visitas registradas">
        {history.visits.map(visit => <li key={visit.id}>
          <div>
            <strong>{visit.givenNames} {visit.familyNames}</strong>
            <span>{visit.run}{visit.plate && ` · ${visit.plate}`}</span>
          </div>
          <div><strong>{names.get(visit.siteId) ?? 'Recinto'}</strong>
            {(visit.originCompany || visit.destination) && <span>{[visit.originCompany, visit.destination].filter(Boolean).join(' · ')}</span>}
          </div>
          <div><span>Ingreso</span><time dateTime={visit.enteredAt}>{visitTime(visit.enteredAt, visit.timezone)}</time></div>
          <div><span>Salida</span>{visit.exitedAt ? <time dateTime={visit.exitedAt}>{visitTime(visit.exitedAt, visit.timezone)}</time>
            : <strong>Sin salida registrada</strong>}</div>
          {visit.vehicleCheck && <details className={styles.vehicle}>
            <summary>Informe del vehículo{visit.vehicleCheck.lookupPending ? ' · En consulta' : ''}</summary>
            <VehicleResult check={visit.vehicleCheck} />
          </details>}
        </li>)}
      </ul> : <p>{date || search ? 'Prueba otro término o limpia los filtros.' : 'Los ingresos y salidas aparecerán aquí cuando se registren desde la app.'}</p>}
      {(previous.length > 0 || history.next) && <nav className="row-actions" aria-label="Páginas del historial de visitas">
        <button type="button" className="secondary-button" disabled={!previous.length}
          onClick={() => setPage({ key: scopeKey, previous: previous.slice(0, -1) })}>Más recientes</button>
        <span>Página {previous.length + 1}</span>
        <button type="button" className="secondary-button" disabled={!history.next}
          onClick={() => history.next && setPage({ key: scopeKey, previous: [...previous, history.next] })}>Más antiguas</button>
      </nav>}
    </>}
  </section>;
}
