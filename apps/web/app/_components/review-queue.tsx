'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { operationError, operationRequest } from './operations-client';

interface Pending {
  id: string; status: 'pendiente' | 'incompleta' | 'vencida';
  siteName: string; routeName: string; guardName: string;
  scheduledStartAt: string; timezone: string; compliancePct: number | null;
}
const statuses = { pendiente: 'Pendiente de iniciar', incompleta:'Incompleta', vencida:'Vencida' };

export function ReviewQueue({ apiUrl, tenants }: { apiUrl: string; tenants: Array<{id: string; displayName: string}> }) {
  const [tenantId, setTenantId] = useState('');
  return <div className="panel-view">
    <section className="management-card">
      <label>Empresa<select value={tenantId} onChange={event => setTenantId(event.target.value)}>
        <option value="">Selecciona una empresa</option>
        {tenants.map(tenant => <option key={tenant.id} value={tenant.id}>{tenant.displayName}</option>)}
      </select></label>
    </section>
    {tenantId && <TenantReviews key={tenantId} apiUrl={apiUrl} tenantId={tenantId} />}
  </div>;
}

function TenantReviews({ apiUrl, tenantId }: { apiUrl: string; tenantId: string }) {
  const [items, setItems] = useState<Pending[]>();
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const base = `${apiUrl}/operations/reviews/${tenantId}`;

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ limit: '51', offset: String(offset) });
    setItems(undefined);
    setSelected('');
    setError('');
    void operationRequest<Pending[]>(`${base}?${params}`, 'GET', undefined, controller.signal)
      .then(next => { if (!controller.signal.aborted) { setItems(next.slice(0, 50)); setHasNext(next.length > 50); } }).catch(cause => {
        if (!controller.signal.aborted) setError(operationError(cause));
      });
    return () => controller.abort();
  }, [base,offset,revision]);

  async function close(event: FormEvent<HTMLFormElement>, item: Pending) {
    event.preventDefault();
    if (busy) return;
    const note=String(new FormData(event.currentTarget).get('note')).trim();
    setBusy(true);
    setError('');
    try {
      await operationRequest(`${base}/${item.id}`,'POST',{note});
      if (items?.length === 1 && offset > 0 && !hasNext) setOffset(offset - 50);
      else setRevision(value=>value+1);
      setSelected('');
      setMessage(item.status==='pendiente'?'Ronda cerrada como vencida.':'Revisión cerrada. Se conservó el resultado de la ronda.');
    } catch(cause) { setError(operationError(cause)); }
    finally { setBusy(false); }
  }

  return <section className="management-card" aria-label="Revisiones pendientes">
    <div className="card-heading"><h2>Revisiones pendientes</h2></div>
    {error && <p role="alert">{error} <button type="button" className="text-button" onClick={()=>setRevision(value=>value+1)}>Reintentar</button></p>}
    {message && <p role="status">{message}</p>}
    {!items && !error && <p role="status">Cargando rondas…</p>}
    {items?.length===0 && <p>No hay rondas pendientes de revisión.</p>}
    {items?.map(item=><article className="management-row" key={item.id}>
      <div>
        <strong>{item.routeName} · {item.guardName}</strong>
        <small>{item.siteName} · <time dateTime={item.scheduledStartAt}>{new Intl.DateTimeFormat('es-CL',{
          dateStyle:'short',timeStyle:'short',hourCycle:'h23',timeZone:item.timezone
        }).format(new Date(item.scheduledStartAt))}</time> · {statuses[item.status]}
          {item.compliancePct!==null && ` · ${item.compliancePct}%`}</small>
      </div>
      <div className="row-actions">
        <button type="button" className="primary-button" onClick={()=>setSelected(selected===item.id?'':item.id)}
          aria-expanded={selected===item.id}>{item.status==='pendiente'?'Cerrar ronda pendiente':'Revisar ronda'}</button>
      </div>
      {selected===item.id && <form className="management-form" onSubmit={event=>void close(event,item)}>
        <label>{item.status==='pendiente'?'Motivo del cierre':'Comentario de revisión'}<textarea name="note" required minLength={3} maxLength={300}/></label>
        <button type="submit" className="primary-button" disabled={busy}>
          {item.status==='pendiente'?'Cerrar como vencida':'Confirmar revisión'}
        </button>
      </form>}
    </article>)}
    {(offset > 0 || hasNext) && <nav className="row-actions" aria-label="Páginas de revisiones">
      <button className="secondary-button" type="button" disabled={busy || offset === 0} onClick={() => setOffset(offset - 50)}>Anteriores</button>
      <button className="secondary-button" type="button" disabled={busy || !items || !hasNext} onClick={() => setOffset(offset + 50)}>Siguientes</button>
    </nav>}
  </section>;
}
