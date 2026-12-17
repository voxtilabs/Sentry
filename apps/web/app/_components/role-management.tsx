'use client';

import { GuardContactFields, guardContactInput, type GuardContact } from './guard-contact-fields';
import { operationRequest } from './operations-client';

import { FormEvent, useEffect, useDeferredValue, useMemo, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { SummaryStats } from './summary-stats';
import { formatearEntero } from './stats-charts-data';
import { PlatformQrSetting } from './platform-qr-setting';
import { CompanyCardSettings } from './company-card-settings';
import { IconPlus, IconX } from '@tabler/icons-react';

export interface PlatformTenant {
  id: string;
  slug: string;
  legalName: string;
  displayName: string;
  status: 'active' | 'suspended';
  planKey: string;
  planName: string;
  userLimit: number;
  siteLimit: number;
  siteCount: number;
  userCount: number;
  monthlyPatrolCount: number;
  lastPatrolAt: string | null;
}

export interface PlatformBilling {
  tenantId: string;
  displayName: string;
  activeSiteCount: number;
  activeSupervisorCount: number;
  billableUnitCount: number;
  netAmountClp: number;
  billingMonth: string;
}

export interface TenantUser {
  id: string;
  email: string | null;
  username: string | null;
  givenName: string;
  familyName: string;
  nfcCardUid?: string | null;
  role: 'ADMIN' | 'SUPERVISOR' | 'GUARDIA';
  isActive: boolean;
  siteIds: string[];
  sharedTeam?: boolean;
}

export interface TenantSite {
  id: string;
  branchName: string;
  name: string;
  address: string;
  latitude: number | null;
  longitude: number | null;
  timezone: string;
  isActive: boolean;
  checkpointCount: number;
  supervisorCount: number;
}

export interface AuthPolicy {
  maxFailedAttempts: number;
  windowSeconds: number;
  baseLockSeconds: number;
  maxLockSeconds: number;
}

export interface SecurityEvent {
  id: string;
  type: 'login_locked';
  createdAt: string;
}

export function PlatformManagement({
  tenants,
  billing,
  apiUrl,
}: {
  tenants: PlatformTenant[];
  billing: PlatformBilling[];
  apiUrl: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [generatedCodes, setGeneratedCodes] = useState<Record<string, string>>({});
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [planFilter, setPlanFilter] = useState('all');
  const deferredQuery = useDeferredValue(query.trim().toLocaleLowerCase('es'));
  const visibleTenants = useMemo(
    () =>
      tenants.filter((tenant) => {
        const matchesQuery =
          !deferredQuery ||
          tenant.displayName.toLocaleLowerCase('es').includes(deferredQuery) ||
          tenant.legalName.toLocaleLowerCase('es').includes(deferredQuery) ||
          tenant.slug.toLocaleLowerCase('es').includes(deferredQuery);
        return (
          matchesQuery &&
          (statusFilter === 'all' || tenant.status === statusFilter) &&
          (planFilter === 'all' || tenant.planKey === planFilter)
        );
      }),
    [deferredQuery, planFilter, statusFilter, tenants],
  );
  const totals = useMemo(
    () =>
      tenants.reduce(
        (result, tenant) => ({
          active: result.active + Number(tenant.status === 'active'),
          users: result.users + tenant.userCount,
          sites: result.sites + tenant.siteCount,
          patrols: result.patrols + tenant.monthlyPatrolCount,
        }),
        { active: 0, users: 0, sites: 0, patrols: 0 },
      ),
    [tenants],
  );

  const busiest = [...tenants].filter(tenant => tenant.monthlyPatrolCount > 0)
    .sort((a, b) => b.monthlyPatrolCount - a.monthlyPatrolCount || a.displayName.localeCompare(b.displayName, 'es'))
    .slice(0, 5);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setMessage(null);
    const response = await apiRequest(`${apiUrl}/platform/tenants`, 'POST', {
      slug: data.get('slug'),
      legalName: data.get('legalName'),
      displayName: data.get('displayName'),
      planKey: data.get('planKey'),
      adminEmail: data.get('adminEmail'),
      adminGivenName: data.get('adminGivenName'),
      adminFamilyName: data.get('adminFamilyName'),
      adminPassword: data.get('adminPassword'),
      ...(data.get('loginCardUid') ? { loginCardUid: data.get('loginCardUid') } : {}),
    });
    if (!response.ok) return setMessage(await responseMessage(response));
    const created = await response.json() as { id: string; companyAccessCode?: string };
    if (created.companyAccessCode) setGeneratedCodes(current => ({ ...current, [created.id]: created.companyAccessCode! }));
    form.reset();
    setMessage('Empresa y administrador creados correctamente.');
    startTransition(() => router.refresh());
  }

  async function toggle(tenant: PlatformTenant) {
    setMessage(null);
    const response = await apiRequest(
      `${apiUrl}/platform/tenants/${tenant.id}/status`,
      'PATCH',
      { status: tenant.status === 'active' ? 'suspended' : 'active' },
    );
    if (!response.ok) return setMessage(await responseMessage(response));
    startTransition(() => router.refresh());
  }

  return (
    <>
      <section id="resumen" aria-label="Estadísticas de la plataforma">
        <SummaryStats blocks={[
          { type: 'Metrics', props: { items: [
            { label: 'Empresas activas', value: totals.active, detail: `${tenants.length - totals.active} suspendidas`, icon: 'company' },
            { label: 'Usuarios', value: totals.users, detail: `${totals.sites} recintos`, icon: 'users' },
            { label: 'Rondas del mes', value: totals.patrols, detail: 'Toda la plataforma', icon: 'route' },
          ] } },
          { type: 'Ranking', props: { title: 'Actividad mensual por empresa', caption: 'Empresas con más rondas este mes',
            scale: busiest[0]?.monthlyPatrolCount ?? 0, empty: 'Sin rondas registradas este mes.',
            items: busiest.map(tenant => ({ key: tenant.id, label: tenant.displayName, value: tenant.monthlyPatrolCount,
              display: formatearEntero(tenant.monthlyPatrolCount) })) } },
        ]} />
      </section>
      <div className="panel-platform-actions">
        <button type="button" className={creating ? 'secondary-button' : 'primary-button'}
          aria-expanded={creating} aria-controls="alta" onClick={() => setCreating(!creating)}>
          {creating ? <IconX size={18} aria-hidden="true" /> : <IconPlus size={18} aria-hidden="true" />}
          {creating ? 'Cerrar formulario' : 'Nueva empresa'}
        </button>
      </div>
      <div className="management-grid panel-platform-grid">
      <section className="management-card panel-create-company" id="alta" hidden={!creating}>
        <div className="card-heading">
          <div><span className="eyebrow">Alta de empresa</span><h2>Nueva empresa</h2></div>
        </div>
        <form className="management-form" onSubmit={submit}>
          <label>Nombre visible<input name="displayName" required minLength={2} /></label>
          <label>Razón social<input name="legalName" required minLength={3} /></label>
          <label>Identificador URL<input name="slug" required pattern="[a-z0-9]+(?:-[a-z0-9]+)*" placeholder="seguridad-andina" /></label>
          <label>Plan<select name="planKey"><option value="base">Base</option><option value="pro">Pro</option></select></label>
          <label>Tarjeta de empresa (UID NFC opcional)<input name="loginCardUid" maxLength={64} autoComplete="off" placeholder="Configurable también después del alta" /></label>
          <div className="form-divider">Administrador inicial</div>
          <label>Nombre<input name="adminGivenName" required /></label>
          <label>Apellido<input name="adminFamilyName" required /></label>
          <label>Correo<input name="adminEmail" type="email" required /></label>
          <label>Clave inicial<input name="adminPassword" type="password" minLength={12} required autoComplete="new-password" /></label>
          <button className="primary-button" disabled={pending}>Crear empresa</button>
        </form>
        {message && <p className="management-message" role="status">{message}</p>}
      </section>

      <section className="management-card" id="empresas">
        <div className="card-heading">
          <div><span className="eyebrow">Plataforma</span><h2>Empresas</h2></div>
          <span className="status-pill">{visibleTenants.length} de {tenants.length}</span>
        </div>
        <div className="tenant-filters">
          <label>
            <span>Buscar</span>
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Nombre, razón social o slug" />
          </label>
          <label>
            <span>Estado</span>
            <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
              <option value="all">Todos</option><option value="active">Activos</option><option value="suspended">Suspendidos</option>
            </select>
          </label>
          <label>
            <span>Plan</span>
            <select value={planFilter} onChange={(event) => setPlanFilter(event.target.value)}>
              <option value="all">Todos</option><option value="base">Base</option><option value="pro">Pro</option>
            </select>
          </label>
        </div>
        <div className="management-list">
          {visibleTenants.map((tenant) => {
            const nearUserLimit = tenant.userCount / tenant.userLimit >= 0.8;
            const nearSiteLimit = tenant.siteCount / tenant.siteLimit >= 0.8;
            return (
            <article className="management-row" key={tenant.id}>
              <div>
                <strong>{tenant.displayName}</strong>
                <small>{tenant.slug} · Plan {tenant.planName}</small>
                <small>{tenant.userCount}/{tenant.userLimit} usuarios · {tenant.siteCount}/{tenant.siteLimit} recintos · {tenant.monthlyPatrolCount} rondas este mes</small>
                <small>Última actividad: {formatActivity(tenant.lastPatrolAt)}</small>
                {(nearUserLimit || nearSiteLimit) ? <span className="limit-warning">Cerca del límite del plan</span> : null}
              </div>
              <span className={`state-chip ${tenant.status}`}>{tenant.status === 'active' ? 'Activa' : 'Suspendida'}</span>
              <div>
                <details open={Boolean(generatedCodes[tenant.id])}><summary>Código y tarjeta de empresa</summary>
                  <CompanyCardSettings apiUrl={apiUrl} role="superadmin" tenantId={tenant.id} initialCode={generatedCodes[tenant.id]} />
                </details>
                <PlatformQrSetting apiUrl={apiUrl} tenantId={tenant.id} name={tenant.displayName} />
              </div>
              <button className="secondary-button" onClick={() => toggle(tenant)} disabled={pending}>
                {tenant.status === 'active' ? 'Suspender' : 'Reactivar'}
              </button>
            </article>
          )})}
          {!visibleTenants.length ? <div className="dashboard-empty"><strong>Sin resultados</strong><span>Ajusta la búsqueda o los filtros.</span></div> : null}
        </div>
      </section>
      </div>
      <section className="management-card management-wide" id="licencias">
        <div className="card-heading">
          <div><span className="eyebrow">Mes en curso</span><h2>Unidades facturables</h2></div>
          <span className="status-pill">{billing.reduce((sum, item) => sum + item.billableUnitCount, 0)} unidades</span>
        </div>
        <p className="section-explanation">Se cobran recintos y supervisores activos. Los guardias no generan unidades.</p>
        <div className="management-list">
          {billing.map((item) => (
            <article className="management-row billing-row" key={item.tenantId}>
              <div>
                <strong>{item.displayName}</strong>
                <small>{item.activeSiteCount} recintos + {item.activeSupervisorCount} supervisores</small>
              </div>
              <span className="billing-units">{item.billableUnitCount} unidades</span>
              <strong className="billing-amount">{formatClp(item.netAmountClp)}</strong>
            </article>
          ))}
        </div>
      </section>
    </>
  );
}

function formatActivity(value: string | null) {
  if (!value) return 'Sin rondas registradas';
  return new Intl.DateTimeFormat('es-CL', { dateStyle: 'medium' }).format(new Date(value));
}

function formatClp(value: number) {
  return new Intl.NumberFormat('es-CL', {
    style: 'currency',
    currency: 'CLP',
    maximumFractionDigits: 0,
  }).format(value);
}

export interface TenantQuota {
  planKey: string;
  planName: string;
  maxActiveGuards: number;
  activeGuardsCount: number;
  isLimitReached: boolean;
  isNearLimit: boolean;
}

export function AdminManagement({
  users,
  sites,
  authPolicy,
  securityEvents,
  quota,
  apiUrl,
  sharedTeam = false,
}: {
  users: TenantUser[];
  sites: TenantSite[];
  authPolicy: AuthPolicy;
  securityEvents: SecurityEvent[];
  quota?: TenantQuota | null;
  apiUrl: string;
  sharedTeam?: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [guardProfile, setGuardProfile] = useState<GuardContact>();
  const [createRole, setCreateRole] = useState(sharedTeam ? 'SUPERVISOR' : 'GUARDIA');
  const [guardCredentials, setGuardCredentials] = useState(false);
  const [supervisorAccess, setSupervisorAccess] = useState<'email' | 'manual'>('email');
  const [creatingUser, setCreatingUser] = useState(false);
  const creatingRef = useRef(false);
  const [createFeedback, setCreateFeedback] = useState<{ text:string; error?:boolean }>();
  useEffect(() => {
    setGuardProfile(undefined);
    const target = users.find(user => user.id === editingUserId);
    if (target?.role !== 'GUARDIA') return;
    const controller = new AbortController();
    void operationRequest<GuardContact>(`${apiUrl}/operations/guards/${target.id}`, 'GET', undefined, controller.signal)
      .then(setGuardProfile).catch(() => { if (!controller.signal.aborted) setMessage('No pudimos cargar la ficha del guardia.'); });
    return () => controller.abort();
  }, [editingUserId, apiUrl, users]);
  const [userQuery, setUserQuery] = useState('');
  const [userRole, setUserRole] = useState<'all' | TenantUser['role']>('all');
  const deferredUserQuery = useDeferredValue(userQuery.trim().toLocaleLowerCase('es'));
  const visibleUsers = useMemo(
    () => users.filter((user) => {
      const identity = `${user.givenName} ${user.familyName} ${user.email ?? ''} ${user.username ?? ''}`
        .toLocaleLowerCase('es');
      return (!deferredUserQuery || identity.includes(deferredUserQuery))
        && (userRole === 'all' || user.role === userRole);
    }),
    [deferredUserQuery, userRole, users],
  );

  const activeGuards = useMemo(
    () => users.filter((u) => u.role === 'GUARDIA' && u.isActive).length,
    [users],
  );
  const guardLimit = quota?.maxActiveGuards ?? 15;
  const planName = quota?.planName ?? 'Starter';
  const limitReached = quota?.isLimitReached ?? (activeGuards >= guardLimit);
  const nearLimit = quota?.isNearLimit ?? (guardLimit > 0 && activeGuards / guardLimit >= 0.8);


  async function createUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creatingRef.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const nfcCardUid = data.get('nfcCardUid')?.toString().trim();
    const role = data.get('role');
    const usePersonalAccess = role !== 'GUARDIA' || guardCredentials;
    const email = data.get('email')?.toString().trim().toLowerCase() || undefined;
    if (usePersonalAccess && email && users.some(user => user.email?.toLowerCase() === email)) {
      setCreateFeedback({ text:'Ese correo ya tiene acceso a esta empresa. Usa el correo de la persona que quieres agregar o elige un acceso con usuario y clave.', error:true });
      return;
    }
    creatingRef.current = true;
    setCreatingUser(true);
    setCreateFeedback(undefined);
    try {
      const response = await apiRequest(`${apiUrl}/admin/users`, 'POST', {
        ...(role === 'GUARDIA' ? guardContactInput(data) : {}),
        givenName: data.get('givenName')?.toString().trim(),
        familyName: data.get('familyName')?.toString().trim(),
        ...(usePersonalAccess ? {
          email,
          username: data.get('username')?.toString().trim() || undefined,
          password: data.get('password') || undefined,
        } : {}),
        role,
        nfcCardUid: nfcCardUid || undefined,
      });
      if (!response.ok) return setCreateFeedback({ text:await responseMessage(response), error:true });
      const result = (await response.json()) as { invitationSent: boolean };
      form.reset();
      setCreateRole('GUARDIA');
      setGuardCredentials(false);
      setSupervisorAccess('email');
      setCreateFeedback({ text: result.invitationSent
        ? 'Usuario creado. La invitación quedó en cola para enviarse a su correo.'
        : role === 'GUARDIA' && !usePersonalAccess
          ? 'Guardia creado. Asígnale un recinto para que pueda hacer rondas con el código de empresa.'
          : 'Usuario creado. Entrega la credencial por un canal seguro.' });
      startTransition(() => router.refresh());
    } catch {
      setCreateFeedback({ text:'Se interrumpió la conexión al crear el usuario. Revisa la lista antes de volver a intentarlo.', error:true });
    } finally {
      creatingRef.current = false;
      setCreatingUser(false);
    }
  }

  async function toggleUser(user: TenantUser) {
    const response = await apiRequest(`${apiUrl}/admin/users/${user.id}/active`, 'PATCH', {
      isActive: !user.isActive,
    });
    if (!response.ok) return setMessage(await responseMessage(response));
    startTransition(() => router.refresh());
  }

  async function updateUser(event: FormEvent<HTMLFormElement>, user: TenantUser) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const nextRole = data.get('role');
    const nfcCardUid = data.get('nfcCardUid')?.toString().trim();
    if (
      user.role === 'SUPERVISOR'
      && nextRole === 'GUARDIA'
      && user.siteIds.length > 0
      && !window.confirm(
        `Este cambio retirará ${user.siteIds.length} asignación(es) de recinto y cerrará sus sesiones. ¿Continuar?`,
      )
    ) return;
    setMessage(null);
    const response = await apiRequest(`${apiUrl}/admin/users/${user.id}`, 'PATCH', {
      ...(data.get('role') === 'GUARDIA' && guardProfile ? guardContactInput(data) : {}),
      givenName: data.get('givenName'),
      familyName: data.get('familyName'),
      role: data.get('role'),
      nfcCardUid: nfcCardUid ?? null,
    });
    if (!response.ok) return setMessage(await responseMessage(response));
    const result = (await response.json()) as {
      revokedSessions: number;
      removedSiteAssignments: number;
    };
    setEditingUserId(null);
    setMessage(
      result.revokedSessions || result.removedSiteAssignments
        ? `Usuario actualizado. Se cerraron ${result.revokedSessions} sesión(es) y se retiraron ${result.removedSiteAssignments} asignación(es) de recinto.`
        : 'Usuario actualizado correctamente.',
    );
    startTransition(() => router.refresh());
  }

  async function revokeUserSessions(user: TenantUser) {
    const response = await fetch(`${apiUrl}/admin/users/${user.id}/sessions`, {
      method: 'DELETE',
      credentials: 'include',
    });
    if (!response.ok) return setMessage(await responseMessage(response));
    const result = (await response.json()) as { revokedSessions: number };
    setMessage(`${result.revokedSessions} sesión(es) cerrada(s) para ${user.givenName}.`);
  }

  async function assign(user: TenantUser, siteId: string) {
    const assigned = !user.siteIds.includes(siteId);
    const response = await apiRequest(
      `${apiUrl}/admin/users/${user.id}/sites/${siteId}`,
      'PATCH',
      { assigned },
    );
    if (!response.ok) return setMessage(await responseMessage(response));
    startTransition(() => router.refresh());
  }

  async function toggleAllSites(user: TenantUser, activeSites: TenantSite[]) {
    const allAssigned = activeSites.every((site) => user.siteIds.includes(site.id));
    const targetState = !allAssigned;
    for (const site of activeSites) {
      if (user.siteIds.includes(site.id) !== targetState) {
        await apiRequest(`${apiUrl}/admin/users/${user.id}/sites/${site.id}`, 'PATCH', {
          assigned: targetState,
        });
      }
    }
    startTransition(() => router.refresh());
  }

  async function updateSecurityPolicy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const response = await apiRequest(`${apiUrl}/admin/security/policy`, 'PATCH', {
      maxFailedAttempts: Number(data.get('maxFailedAttempts')),
      windowSeconds: Number(data.get('windowMinutes')) * 60,
      baseLockSeconds: Number(data.get('baseLockMinutes')) * 60,
      maxLockSeconds: Number(data.get('maxLockMinutes')) * 60,
    });
    if (!response.ok) return setMessage(await responseMessage(response));
    setMessage('Política de acceso actualizada.');
    startTransition(() => router.refresh());
  }

  return (
    <>
      {message && <p className="management-message sticky-message" role="status">{message}</p>}
      <div className="management-grid">
        <section className="management-card">
          <div className="card-heading">
            <div>
              <span className="eyebrow">Personas · Plan {planName}</span>
              <h2>Crear usuario</h2>
            </div>
            <span className={`status-pill ${limitReached ? 'suspended' : 'active'}`}>
              {activeGuards}/{guardLimit} guardias
            </span>
          </div>
          {limitReached ? (
            <div className="quota-warning-box" role="alert" style={{
              padding: '0.75rem 1rem',
              marginBottom: '1rem',
              borderRadius: '0.375rem',
              background: '#fef2f2',
              border: '1px solid #fca5a5',
              color: '#991b1b',
              fontSize: '0.875rem',
            }}>
              <strong>Límite de guardias alcanzado ({activeGuards}/{guardLimit})</strong>
              <p style={{ margin: '0.25rem 0 0' }}>
                Has alcanzado el límite de {guardLimit} guardias activos para tu plan actual. Revisa el límite en Reglas de operación y la capacidad del plan.
              </p>
            </div>
          ) : nearLimit ? (
            <div className="quota-info-box" style={{
              padding: '0.75rem 1rem',
              marginBottom: '1rem',
              borderRadius: '0.375rem',
              background: '#fffbeb',
              border: '1px solid #fcd34d',
              color: '#92400e',
              fontSize: '0.875rem',
            }}>
              <span>Estás cerca del límite de tu plan ({activeGuards}/{guardLimit} guardias activos en Plan {planName}).</span>
            </div>
          ) : null}
          <form className="management-form" onSubmit={createUser}>
            <label>Nombre<input name="givenName" required minLength={2} maxLength={80} /></label>
            <label>Apellido<input name="familyName" required minLength={2} maxLength={80} /></label>
            <label>Rol<select name="role" value={createRole} onChange={event => setCreateRole(event.target.value)}>
              {!sharedTeam && <option value="GUARDIA">Guardia</option>}<option value="SUPERVISOR">Supervisor</option></select></label>
            {createRole === 'GUARDIA' && <GuardContactFields />}
            <label>Tarjeta NFC (código físico opcional)<input name="nfcCardUid" placeholder="Ej: 04A1B2C3D4" /></label>
            {createRole === 'GUARDIA' && <label><input type="checkbox" checked={guardCredentials}
              onChange={event => setGuardCredentials(event.target.checked)} /> Agregar credenciales personales (opcional)</label>}
            {createRole === 'GUARDIA' && guardCredentials && <>
              <label>Correo (opcional)<input name="email" type="email" /></label>
              <label>Usuario (si no tiene correo)<input name="username" minLength={4} /></label>
              <label>Clave inicial (solo sin correo)<input name="password" type="password" minLength={12} autoComplete="new-password" /></label>
            </>}
            {createRole === 'SUPERVISOR' && <>
              <label>Cómo ingresará el supervisor<select value={supervisorAccess}
                onChange={event => setSupervisorAccess(event.target.value === 'manual' ? 'manual' : 'email')}>
                <option value="email">Invitación por correo</option><option value="manual">Usuario y clave inicial</option>
              </select></label>
              {supervisorAccess === 'email' ? <label>Correo del supervisor<input name="email" type="email" required autoComplete="off" /></label>
                : <>
                  <label>Nombre de usuario<input name="username" required minLength={4} maxLength={48} autoComplete="off" /></label>
                  <label>Clave inicial<input name="password" type="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label>
                </>}
            </>}
            <button className="primary-button" disabled={pending || creatingUser}>
              {creatingUser ? 'Creando…' : createRole === 'GUARDIA' ? 'Crear guardia' : 'Crear supervisor'}
            </button>
            {createFeedback && <p className="management-message" role={createFeedback.error ? 'alert' : 'status'}>{createFeedback.text}</p>}
          </form>
        </section>
      </div>
      <section className="management-card management-wide" id="usuarios">
        <div className="card-heading">
          <div>
            <span className="eyebrow">Accesos · Plan {planName} ({activeGuards}/{guardLimit} guardias activos)</span>
            <h2>Usuarios de la empresa</h2>
          </div>
          <span className="status-pill">{visibleUsers.length} de {users.length}</span>
        </div>

        <div className="tenant-filters user-filters">
          <label>
            <span>Buscar</span>
            <input
              value={userQuery}
              onChange={(event) => setUserQuery(event.target.value)}
              placeholder="Nombre, correo, usuario o tarjeta NFC"
            />
          </label>
          <label>
            <span>Rol</span>
            <select value={userRole} onChange={(event) => setUserRole(event.target.value as typeof userRole)}>
              <option value="all">Todos</option>
              <option value="SUPERVISOR">Supervisores</option>
              <option value="GUARDIA">Guardias</option>
              <option value="ADMIN">Administradores</option>
            </select>
          </label>
        </div>
        <div className="management-list">
          {visibleUsers.map((user) => (
            <article className="management-row user-row" key={user.id}>
              {editingUserId === user.id ? (
                <form className="user-edit-form" onSubmit={(event) => updateUser(event, user)}>
                  <label>Nombre<input name="givenName" defaultValue={user.givenName} required minLength={2} /></label>
                  <label>Apellido<input name="familyName" defaultValue={user.familyName} required minLength={2} /></label>
                  {user.role === 'GUARDIA' && guardProfile && <GuardContactFields initial={guardProfile} />}
                  <label>Rol<select name="role" defaultValue={user.role}><option value="GUARDIA">Guardia</option><option value="SUPERVISOR">Supervisor</option></select></label>
                  <label>Tarjeta NFC (UID)<input name="nfcCardUid" defaultValue={user.nfcCardUid ?? ''} placeholder="Ej: 04A1B2C3D4" /></label>
                  <div className="row-actions">
                    <button className="primary-button" disabled={pending}>Guardar</button>
                    <button className="secondary-button" type="button" onClick={() => setEditingUserId(null)}>Cancelar</button>
                  </div>
                </form>
              ) : (
                <div>
                  <strong>{user.givenName} {user.familyName}</strong>
                  <small>{user.email ?? user.username} · {user.role}</small>
                  {user.nfcCardUid ? <small style={{ color: '#2563eb', fontWeight: 600 }}> · 📇 NFC: {user.nfcCardUid}</small> : null}
                </div>
              )}
              <span className={`state-chip ${user.isActive ? 'active' : 'suspended'}`}>{user.isActive ? 'Activo' : 'Inactivo'}</span>
              {user.sharedTeam ? <small>Gestionado en la cuenta contratante</small> : user.role !== 'ADMIN' ? (
                <div className="row-actions">
                  <button className="secondary-button" onClick={() => setEditingUserId(user.id)} disabled={pending || editingUserId === user.id}>Editar</button>
                  <button className="secondary-button" onClick={() => revokeUserSessions(user)} disabled={pending}>Cerrar sesiones</button>
                  <button className="secondary-button" onClick={() => toggleUser(user)} disabled={pending}>{user.isActive ? 'Desactivar' : 'Activar'}</button>
                </div>
              ) : null}
              {!user.sharedTeam && (user.role === 'SUPERVISOR' || user.role === 'GUARDIA') && (
                <div className="site-assignment">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                    <small style={{ fontWeight: 600, color: '#475569' }}>
                      {user.role === 'GUARDIA' ? 'Recintos asignados al guardia:' : 'Recintos supervisados:'}
                    </small>
                    {sites.filter((s) => s.isActive).length > 1 ? (
                      <button
                        type="button"
                        style={{ fontSize: '0.75rem', padding: '0.15rem 0.5rem', background: '#f1f5f9', border: '1px solid #cbd5e1', borderRadius: '0.25rem', cursor: 'pointer' }}
                        onClick={() => void toggleAllSites(user, sites.filter((s) => s.isActive))}
                        disabled={pending}
                      >
                        {sites.filter((s) => s.isActive).every((site) => user.siteIds.includes(site.id))
                          ? 'Desmarcar todos'
                          : 'Asignar todos los recintos'}
                      </button>
                    ) : null}
                  </div>
                  {sites.filter((site) => site.isActive).map((site) => (
                    <label key={site.id}>
                      <input type="checkbox" checked={user.siteIds.includes(site.id)} onChange={() => assign(user, site.id)} />
                      {site.name}
                    </label>
                  ))}
                </div>
              )}
            </article>
          ))}
          {!visibleUsers.length ? <div className="dashboard-empty"><strong>Sin resultados</strong><span>Ajusta la búsqueda o el filtro de rol.</span></div> : null}
        </div>
      </section>
      <section className="management-card management-wide" id="seguridad">
        <div className="card-heading">
          <div><span className="eyebrow">Protección de acceso</span><h2>Intentos y bloqueos</h2></div>
          <span className="status-pill">{securityEvents.length} alertas</span>
        </div>
        <form className="management-form security-policy-form" onSubmit={updateSecurityPolicy}>
          <label>Intentos permitidos<input name="maxFailedAttempts" type="number" min={3} max={20} defaultValue={authPolicy.maxFailedAttempts} required /></label>
          <label>Ventana (minutos)<input name="windowMinutes" type="number" min={1} max={1440} defaultValue={authPolicy.windowSeconds / 60} required /></label>
          <label>Bloqueo inicial (minutos)<input name="baseLockMinutes" type="number" min={1} max={1440} defaultValue={authPolicy.baseLockSeconds / 60} required /></label>
          <label>Bloqueo máximo (minutos)<input name="maxLockMinutes" type="number" min={1} max={10080} defaultValue={authPolicy.maxLockSeconds / 60} required /></label>
          <button className="primary-button" disabled={pending}>Guardar política</button>
        </form>
        <div className="management-list">
          {securityEvents.map((securityEvent) => (
            <article className="management-row" key={securityEvent.id}>
              <div><strong>Cuenta bloqueada por intentos fallidos</strong><small>{formatDateTime(securityEvent.createdAt)}</small></div>
              <span className="state-chip suspended">Revisar</span>
            </article>
          ))}
          {!securityEvents.length ? <div className="dashboard-empty"><strong>Sin bloqueos recientes</strong><span>No se han alcanzado los umbrales configurados.</span></div> : null}
        </div>
      </section>
    </>
  );
}

async function apiRequest(url: string, method: string, body: object) {
  return fetch(url, {
    method,
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function responseMessage(response: Response) {
  try {
    const data = (await response.json()) as { message?: string | string[] };
    return Array.isArray(data.message) ? data.message.join('. ') : data.message ?? 'No fue posible completar la operación.';
  } catch {
    return 'No fue posible completar la operación.';
  }
}

function formatDateTime(value: string) {
  return new Intl.DateTimeFormat('es-CL', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
}
