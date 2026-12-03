'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type { StaffCompany } from '@sentrycore/shared';
import { openStaffCompany } from './company-navigation';
import { operationError, operationRequest } from './operations-client';

export function TrialCompanyForm({ apiUrl }: { apiUrl: string }) {
  const [scope, setScope] = useState<{ canCreate: boolean; isTrial: boolean; clients: Array<{id:string;name:string;contractorName:string;groupName:string|null}> }>();
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<StaffCompany>();
  const [error, setError] = useState('');
  const endpoint = `${apiUrl}/admin/trial-companies`;

  useEffect(() => {
    const controller = new AbortController();
    void operationRequest<NonNullable<typeof scope>>(endpoint, 'GET', undefined, controller.signal)
      .then(setScope).catch(() => undefined);
    return () => controller.abort();
  }, [endpoint]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const input = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const company = created ?? await operationRequest<StaffCompany>(endpoint, 'POST', {
        displayName: input.get('displayName'), legalName: input.get('legalName'),
      });
      setCreated(company);
      await openStaffCompany(apiUrl, company, null);
    } catch (cause) {
      setError(operationError(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!scope || (!scope.canCreate && !scope.clients?.length)) return null;

  return <section className="management-card">
    {!!scope.clients?.length && <>
      <h2>Empresas cliente de {scope.clients[0]?.contractorName}</h2>
      <ul>{scope.clients.map(client => <li key={client.id}>{client.groupName ? `${client.groupName} · ${client.name}` : client.name}</li>)}</ul>
      <p className="form-note">Selecciona una empresa en el encabezado para administrar sus recintos y sucursales.</p>
    </>}
    {scope.canCreate && <details>
    <summary>{scope.isTrial ? 'Agregar empresa a mi prueba' : 'Agregar empresa cliente'}</summary>
    <form className="management-form" onSubmit={submit}>
      <p className="form-note">Podrás crear los recintos y usuarios de la empresa con tu misma cuenta.{scope.isTrial ? ' La prueba vence en la fecha original.' : ''}</p>
      <label>Nombre de la empresa<input name="displayName" required minLength={2} maxLength={100} disabled={!!created} /></label>
      <label>Razón social<input name="legalName" required minLength={3} maxLength={160} disabled={!!created} /></label>
      <button className="primary-button" disabled={busy}>{created ? 'Abrir empresa creada' : scope.isTrial ? 'Crear empresa de prueba' : 'Crear empresa cliente'}</button>
      {error && <p role="alert">{error}</p>}
    </form>
    </details>}
  </section>;
}
