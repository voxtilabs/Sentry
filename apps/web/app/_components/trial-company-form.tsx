'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type { StaffCompany } from '@sentrycore/shared';
import { openStaffCompany } from './company-navigation';
import { operationError, operationRequest } from './operations-client';

export function TrialCompanyForm({ apiUrl }: { apiUrl: string }) {
  const [allowed, setAllowed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<StaffCompany>();
  const [error, setError] = useState('');
  const endpoint = `${apiUrl}/admin/trial-companies`;

  useEffect(() => {
    const controller = new AbortController();
    void operationRequest<{ canCreate: boolean }>(endpoint, 'GET', undefined, controller.signal)
      .then(status => setAllowed(status.canCreate)).catch(() => undefined);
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

  if (!allowed) return null;

  return <details className="management-card">
    <summary>Agregar empresa a mi prueba</summary>
    <form className="management-form" onSubmit={submit}>
      <p className="form-note">Podrás crear sus recintos y usuarios con tu misma cuenta. La prueba vence en la fecha original.</p>
      <label>Nombre de la empresa<input name="displayName" required minLength={2} maxLength={100} disabled={!!created} /></label>
      <label>Razón social<input name="legalName" required minLength={3} maxLength={160} disabled={!!created} /></label>
      <button className="primary-button" disabled={busy}>{created ? 'Abrir empresa creada' : 'Crear empresa de prueba'}</button>
      {error && <p role="alert">{error}</p>}
    </form>
  </details>;
}
