'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { operationError, operationRequest } from './operations-client';

interface Pending {
  id: string; status: 'pendiente' | 'incompleta' | 'vencida';
  siteName: string; routeName: string; guardName: string;
  scheduledStartAt: string; timezone: string; compliancePct: number | null;
}
const statuses = { pendiente: 'Pendiente de iniciar', incompleta:'Incompleta', vencida:'Vencida' };

export function ReviewQueue({ apiUrl, siteId, from, to }: {apiUrl: string;siteId?: string;from?: string;to?:string}) {
  const [items, setItems] = useState<Pending[]>();
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  const base = `${apiUrl}/operations/reviews`;

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams();
    if (siteId) params.set('siteId',siteId);
    if (from) params.set('from',from);
    if (to) params.set('to',to);
    void operationRequest<Pending[]>(`${base}?${params}`, 'GET', undefined, controller.signal)
      .then(next => { setItems(next); setError(''); }).catch(cause => {
        if (!controller.signal.aborted) setError(operationError(cause));
      });
    return () => controller.abort();
  }, [base,siteId,from,to,revision]);

  async function close(event: FormEvent<HTMLFormElement>, item: Pending) {
    event.preventDefault();
    if (busy) return;
    const note=String(new FormData(event.currentTarget).get('note')).trim();
    setBusy(true);
    setError('');
    try {
      await operationRequest(`${base}/${item.id}`,'POST',{note});
      setItems(current=>current?.filter(row=>row.id!==item.id));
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
    {items?.length===0 && <p>No hay rondas pendientes de revisión en este período.</p>}
    {items?.map(item=><article className="management-row" key={item.id}>
      <div>
        <strong>{item.routeName} · {item.guardName}</strong>
        <small>{item.siteName} · <time dateTime={item.scheduledStartAt}>{new Intl.DateTimeFormat('es-CL',{
          dateStyle:'short',timeStyle:'short',hourCycle:'h23',timeZone:item.timezone
        }).format(new Date(item.scheduledStartAt))}</time> · {statuses[item.status]}
          {item.compliancePct!==null && ` · ${item.compliancePct}%`}</small>
      </div>
      <div className="row-actions">
        {item.status!=='pendiente' && <a className="secondary-button" href={`${apiUrl}/reports/patrols/${item.id}`} target="_blank" rel="noopener noreferrer">Ver informe</a>}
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
  </section>;
}
