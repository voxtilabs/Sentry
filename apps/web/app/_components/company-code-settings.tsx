'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { operationError, operationRequest } from './operations-client';

type CodeStatus = { configured: boolean; code?: string };

export function CompanyCodeSettings({ endpoint, initialCode, canRemember = true }: {
  endpoint: string; initialCode?: string; canRemember?: boolean;
}) {
  const [status, setStatus] = useState<CodeStatus | null>(initialCode ? { configured: true, code: initialCode } : null);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void operationRequest<CodeStatus>(endpoint, 'GET', undefined, controller.signal)
      .then(value => setStatus(value.code || !initialCode ? value : { ...value, code: initialCode }))
      .catch(error => { if (!controller.signal.aborted) setMessage(operationError(error)); });
    return () => controller.abort();
  }, [endpoint, initialCode]);

  async function remember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget).get('code');
    setSaving(true);
    setMessage('');
    try {
      setStatus(await operationRequest<CodeStatus>(endpoint, 'PUT', { code: String(input).toUpperCase() }));
      setMessage('Código vigente guardado.');
    } catch (error) {
      setMessage(operationError(error));
    } finally {
      setSaving(false);
    }
  }

  return <div className="company-code-settings">
    <h4>Código de acceso de la empresa</h4>
    {status?.code ? <output aria-label="Código de empresa" className="company-code-value">{status.code}</output>
      : status?.configured ? <>
        <p className="form-note">Hay un código activo. Los códigos antiguos se guardaban sin una copia que pudiera consultarse.</p>
        {canRemember && <form className="management-form" onSubmit={event => void remember(event)}>
          <label>Código vigente<input name="code" type="password" maxLength={10} minLength={10}
            pattern="[A-Za-z0-9]{10}" autoComplete="off" required /></label>
          <button type="submit" className="secondary-button" disabled={saving}>Guardar código vigente</button>
        </form>}
      </> : status ? <p className="form-note">Esta empresa aún no tiene código de acceso.</p>
      : !message && <p role="status">Consultando el código…</p>}
    {message && <p role="status">{message}</p>}
  </div>;
}
