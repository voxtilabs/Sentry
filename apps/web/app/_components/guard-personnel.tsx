'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { GuardContactFields, guardContactInput, shiftLabel, type GuardContact, type ShiftCategory } from './guard-contact-fields';
import { operationRequest, operationError, type OperationSite } from './operations-client';

interface Person {
  id: string;
  givenName: string;
  familyName: string;
  isActive: boolean;
  shiftCategory: ShiftCategory | null;
}

export function GuardPersonnel({ apiUrl, canCreate = false, centralSite = false, siteId }: {
  apiUrl: string; canCreate?: boolean; centralSite?: boolean; siteId?: string;
}) {
  const base = `${apiUrl}/operations/guards`;
  const guardsUrl = siteId ? `${base}?siteId=${encodeURIComponent(siteId)}` : base;
  const [sites, setSites] = useState<OperationSite[]>([]);
  const [guards, setGuards] = useState<Person[]>([]);
  const [selected, setSelected] = useState('');
  const [profile, setProfile] = useState<GuardContact>();
  const [query, setQuery] = useState('');
  const [shiftFilter, setShiftFilter] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!canCreate || centralSite) return;
    const controller = new AbortController();
    void operationRequest<OperationSite[]>(`${apiUrl}/operations/sites`, 'GET', undefined, controller.signal)
      .then(setSites).catch(error => { if (!controller.signal.aborted) setMessage(operationError(error)); });
    return () => controller.abort();
  }, [apiUrl, canCreate, centralSite]);

  useEffect(() => {
    const controller = new AbortController();
    void operationRequest<Person[]>(guardsUrl, 'GET', undefined, controller.signal)
      .then(setGuards).catch(error => { if (!controller.signal.aborted) setMessage(operationError(error)); });
    return () => controller.abort();
  }, [guardsUrl]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    void operationRequest<GuardContact>(`${base}/${selected}`, 'GET', undefined, controller.signal)
      .then(setProfile).catch(error => { if (!controller.signal.aborted) setMessage(operationError(error)); });
    return () => controller.abort();
  }, [base, selected]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage('');
    try { await action(); }
    catch (error) { setMessage(operationError(error)); }
    finally { setBusy(false); }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = guardContactInput(new FormData(event.currentTarget));
    await run(async () => {
      const next = await operationRequest<{ shiftCategory: ShiftCategory | null }>(`${base}/${selected}`, 'PUT', input);
      setGuards(previous => previous.map(guard => guard.id === selected ? { ...guard, shiftCategory: next.shiftCategory } : guard));
      setMessage('Ficha guardada.');
    });
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = new FormData(form);
    await run(async () => {
      await operationRequest(`${apiUrl}/personnel/guards`, 'POST', {
        givenName: input.get('givenName'), familyName: input.get('familyName'),
        siteId: siteId ?? input.get('siteId'), ...guardContactInput(input),
      });
      setGuards(await operationRequest<Person[]>(guardsUrl));
      form.reset();
      setMessage('Guardia creado. Puede ingresar con el código de empresa.');
    });
  }

  function select(id: string) {
    if (id === selected) return;
    setMessage('');
    setProfile(undefined);
    setSelected(id);
  }

  async function archive(guard: Person) {
    if (!window.confirm(`¿Dar de baja a ${guard.givenName} ${guard.familyName}? Se conservará su historial.`)) return;
    await run(async () => {
      await operationRequest(`${base}/${guard.id}`, 'DELETE');
      setGuards(previous => previous.map(item => item.id === guard.id ? { ...item, isActive: false } : item));
      setMessage('Guardia dado de baja.');
    });
  }

  const current = guards.find(guard => guard.id === selected);
  const visible = guards.filter(guard =>
    (!shiftFilter || (guard.shiftCategory ?? 'none') === shiftFilter)
    && `${guard.givenName} ${guard.familyName}`.toLocaleLowerCase('es-CL').includes(query.trim().toLocaleLowerCase('es-CL')));

  return <section className="management-card management-wide">
    <div className="card-heading"><h2 data-tour-detail="personas">Guardias de mis recintos</h2></div>
    {canCreate && centralSite && !siteId && <p>Selecciona un recinto en el encabezado para crear un guardia.</p>}
    {canCreate && (!centralSite || siteId) && <details>
      <summary>Crear guardia</summary>
      <form className="management-form" onSubmit={create}>
        <label>Nombre<input name="givenName" required minLength={2} maxLength={80} /></label>
        <label>Apellido<input name="familyName" required minLength={2} maxLength={80} /></label>
        {!centralSite && <label>Recinto<select name="siteId" required><option value="">Selecciona un recinto</option>
          {sites.map(site => <option key={site.id} value={site.id}>{site.name}</option>)}</select></label>}
        <GuardContactFields />
        <button className="primary-button" disabled={busy}>Crear guardia</button>
      </form>
    </details>}
    <div className="operations-filters">
      <label>Buscar guardia<input value={query} onChange={event => setQuery(event.target.value)} placeholder="Nombre o apellido" /></label>
      <label>Turno<select value={shiftFilter} onChange={event => setShiftFilter(event.target.value)}>
        <option value="">Todos</option><option value="dia">Día</option><option value="tarde">Tarde</option>
        <option value="noche">Noche</option><option value="none">Sin turno</option>
      </select></label>
    </div>
    <div className="operations-personnel">
      <ul>{visible.map(guard => <li key={guard.id}><button type="button"
        className={guard.id === selected ? 'secondary-button active' : 'text-button'} disabled={busy}
        onClick={() => select(guard.id)}>{guard.givenName} {guard.familyName}
        <small>{shiftLabel(guard.shiftCategory)}{guard.isActive ? '' : ' · Inactivo'}</small>
      </button></li>)}</ul>
      {current && profile && <form key={current.id} className="management-form" onSubmit={save}>
        <GuardContactFields initial={profile} />
        <div className="row-actions">
          <button className="primary-button" disabled={busy}>Guardar ficha</button>
          <button type="button" className="text-button" disabled={busy} onClick={() => select('')}>Cerrar ficha</button>
          {canCreate && current.isActive && <button type="button" className="danger-button" disabled={busy}
            onClick={() => void archive(current)}>Dar de baja</button>}
        </div>
      </form>}
    </div>
    {!visible.length && <p className="form-note">No hay guardias que coincidan con la búsqueda.</p>}
    {message && <p className="management-message" role="status">{message}</p>}
  </section>;
}
