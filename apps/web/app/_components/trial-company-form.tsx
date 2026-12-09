'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { openStaffCompany, switchStaffCompany } from './company-navigation';
import { operationError, operationRequest } from './operations-client';
import styles from './contractor-workspace.module.css';

export interface ContractorScope {
  rootId: string;
  currentId: string;
  rootName: string;
  rootSlug: string;
  isRoot: boolean;
  canCreate: boolean;
  managedClient: boolean;
  currentName: string;
  legacyAccess: boolean;
}

export interface ClientCompany {
  id: string;
  name: string;
  slug: string;
  archived: boolean;
  installations: number;
}

export interface ContractorDirectory {
  workspace: ContractorScope | null;
  clients: ClientCompany[];
}

export function ContractorHome({ scope, apiUrl, view = 'clientes', label, addClient = false }: {
  scope: ContractorScope; apiUrl: string; view?: string; label: string; addClient?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function open() {
    setBusy(true);
    setError('');
    try {
      const company = {
        tenantId: scope.rootId, tenantSlug: scope.rootSlug, tenantName: scope.rootName,
        role: 'ADMIN' as const, sites: [],
      };
      if (addClient) {
        await switchStaffCompany(apiUrl, company, scope.currentId);
        window.location.assign('/app/admin?vista=clientes&alta=cliente');
      } else {
        await openStaffCompany(apiUrl, company, scope.currentId, view);
      }
    } catch (cause) {
      setError(operationError(cause));
      setBusy(false);
    }
  }

  return <div>
    <button type="button" className={addClient ? "primary-button" : "secondary-button"} disabled={busy} onClick={() => void open()}>{label}</button>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function TrialCompanyForm({ apiUrl, scope, clients, startCreating = false }: {
  apiUrl: string; scope: ContractorScope; clients: ClientCompany[]; startCreating?: boolean;
}) {
  const router = useRouter();
  const [formOpen, setFormOpen] = useState(startCreating);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const endpoint = `${apiUrl}/admin/trial-companies`;

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      await action();
    } catch (cause) {
      setFeedback({ text: operationError(cause), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    await run(async () => {
      await operationRequest(endpoint, 'POST', {
        displayName: input.get('displayName'), legalName: input.get('legalName') || input.get('displayName'),
      });
      setFormOpen(false);
      setFeedback({ text: 'Cliente creado. Puedes agregar otro o abrir sus instalaciones.' });
      router.refresh();
    });
  }

  async function archive(client: ClientCompany) {
    await run(async () => {
      await operationRequest(`${endpoint}/${client.id}/active`, 'PATCH', { isActive: client.archived });
      setConfirm(null);
      setFeedback({ text: client.archived ? 'Cliente restaurado.' : 'Cliente archivado.' });
      router.refresh();
    });
  }

  function clientRow(client: ClientCompany) {
    return <li key={client.id} className={styles.clientRow}>
      <div><strong>{client.name}</strong>
        <small>{client.installations} {client.installations === 1 ? 'instalación activa' : 'instalaciones activas'}</small>
      </div>
      <div className="row-actions">
        {client.archived
          ? scope.isRoot && <button className="secondary-button" disabled={busy} onClick={() => void archive(client)}>Restaurar</button>
          : <>
            <button className="secondary-button" disabled={busy} onClick={() => void run(() => openStaffCompany(apiUrl, {
              tenantId: client.id, tenantSlug: client.slug, tenantName: client.name, role: 'ADMIN', sites: [],
            }, scope.currentId))}>Abrir instalaciones</button>
            {scope.isRoot && <button className="secondary-button" disabled={busy} onClick={() => setConfirm(client.id)}>Archivar cliente</button>}
          </>}
      </div>
      {confirm === client.id && <div className={styles.confirm}>
        <p>¿Archivar {client.name}? Su historial se conserva y podrás restaurarlo.</p>
        <div className="row-actions">
          <button className="danger-button" disabled={busy} onClick={() => void archive(client)}>Confirmar archivo</button>
          <button className="secondary-button" onClick={() => setConfirm(null)}>Cancelar</button>
        </div>
      </div>}
    </li>;
  }

  const active = clients.filter(client => !client.archived);
  const archived = clients.filter(client => client.archived);
  return <div className="panel-view">
    <section className="management-card">
      <div className="card-heading">
        <div><h2>{scope.rootName}</h2><p className="form-note">Cuenta contratante</p></div>
        <ContractorHome apiUrl={apiUrl} scope={scope} view="recintos" label="Mis instalaciones" />
      </div>
    </section>
    <section className="management-card">
      <div className="card-heading" data-tour-detail="clientes">
        <h2>Clientes</h2>
        {scope.canCreate && <button className="primary-button" aria-expanded={formOpen}
          onClick={() => setFormOpen(!formOpen)}>{formOpen ? 'Cancelar alta' : 'Agregar cliente'}</button>}
        {!scope.isRoot && <ContractorHome apiUrl={apiUrl} scope={scope} label="Agregar cliente" addClient />}
      </div>
      {scope.canCreate && formOpen && <form className={`management-form ${styles.create}`} onSubmit={submit}>
        <label>Nombre del cliente<input name="displayName" required minLength={3} maxLength={100} /></label>
        <label>Razón social (opcional)<input name="legalName" minLength={3} maxLength={160} /></label>
        <button className="primary-button" disabled={busy}>Crear cliente</button>
      </form>}
      {scope.isRoot && startCreating && !scope.canCreate && <p role="status">La cuenta contratante necesita una prueba o un plan activo para agregar clientes.</p>}
      {feedback && <p className="form-note" role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
      {active.length ? <ul className={styles.clients}>{active.map(clientRow)}</ul>
        : <p className="form-note">Agrega un cliente si administras instalaciones para otra organización.</p>}
      {archived.length > 0 && <details className={styles.archived}>
        <summary>Clientes archivados ({archived.length})</summary>
        <ul className={styles.clients}>{archived.map(clientRow)}</ul>
      </details>}
    </section>
  </div>;
}
