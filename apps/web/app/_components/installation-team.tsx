'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { operationError, operationRequest } from './operations-client';
import styles from './contractor-workspace.module.css';

interface Guard {
  id: string;
  givenName: string;
  familyName: string;
  assigned: boolean;
}

export function InstallationTeam({ apiUrl, siteId, isRoot }: {
  apiUrl: string; siteId: string; isRoot: boolean;
}) {
  const [guards, setGuards] = useState<Guard[]>();
  const [selected, setSelected] = useState('');
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [error, setError] = useState('');
  const endpoint = `${apiUrl}/admin/sites/${siteId}/team`;

  useEffect(() => {
    const controller = new AbortController();
    void operationRequest<Guard[]>(endpoint, 'GET', undefined, controller.signal)
      .then(setGuards)
      .catch(cause => { if (!controller.signal.aborted) setError(operationError(cause)); });
    return () => controller.abort();
  }, [endpoint]);

  async function assign(id: string, assigned: boolean) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await operationRequest(`${endpoint}/${id}`, 'PATCH', { assigned });
      setGuards(current => current?.map(guard => guard.id === id ? { ...guard, assigned } : guard));
      setSelected('');
      setConfirm(undefined);
    } catch (cause) {
      setError(operationError(cause));
    } finally {
      setPending(false);
    }
  }

  const assigned = guards?.filter(guard => guard.assigned);
  const available = guards?.filter(guard => !guard.assigned);
  return <section className="management-card">
    <div className="card-heading"><h3>Guardias habilitados para iniciar turno</h3></div>
    {error && <p role="alert">{error}</p>}
    {!guards && !error && <p role="status">Cargando guardias…</p>}
    {assigned?.length ? <ul className={styles.clients}>{assigned.map(guard => <li className={styles.clientRow} key={guard.id}>
      <strong>{guard.givenName} {guard.familyName}</strong>
      {confirm === guard.id
        ? <div className="row-actions">
          <button className="danger-button" disabled={pending} onClick={() => void assign(guard.id, false)}>Confirmar retiro</button>
          <button className="secondary-button" onClick={() => setConfirm(undefined)}>Cancelar</button>
        </div>
        : <button className="secondary-button" onClick={() => setConfirm(guard.id)}>Quitar acceso</button>}
    </li>)}</ul> : guards && <p className="form-note">Aún no hay guardias asignados a esta instalación.</p>}
    {available?.length ? <form className="management-form" onSubmit={event => {
      event.preventDefault();
      if (selected) void assign(selected, true);
    }}>
      <label>Guardia<select required value={selected} onChange={event => setSelected(event.target.value)}>
        <option value="">Selecciona un guardia</option>
        {available.map(guard => <option key={guard.id} value={guard.id}>{guard.givenName} {guard.familyName}</option>)}
      </select></label>
      <button className="primary-button" disabled={!selected || pending}>Asignar a la instalación</button>
    </form> : guards && <p className="form-note">
      {isRoot ? <>Agrega más personas en <Link href="/app/admin?vista=personas" prefetch={false}>Guardias y acceso</Link>.</>
        : 'Agrega más guardias desde Guardias y acceso en tu cuenta contratante.'}
    </p>}
  </section>;
}
