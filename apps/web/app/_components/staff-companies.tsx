'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type { StaffPortfolio } from '@sentrycore/shared';
import { operationRequest, operationError } from './operations-client';
import { openStaffCompany, STAFF_COMPANY_CHANGE_KEY } from './company-navigation';
import { staffViewQuery, supervisorSiteView } from './panel-navigation';
import { useSummaryGroups } from './supervisor-summary-groups';
import { DeleteSite } from './delete-site';
import { SiteGuardCode, useSiteGuardCodes } from './site-guard-codes';
import { staffCompanyLabel, staffSiteLabel } from './staff-site-labels';

const API = process.env.NEXT_PUBLIC_API_URL ?? '/api';

type Company = StaffPortfolio['companies'][number];

function useStaffPortfolio(apiUrl: string) {
  const [data, setData] = useState<StaffPortfolio | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void operationRequest<StaffPortfolio>(`${apiUrl}/auth/companies`, 'GET', undefined, controller.signal)
      .then(setData)
      .catch(cause => { if (!controller.signal.aborted) setError(operationError(cause)); });
    return () => controller.abort();
  }, [apiUrl]);
  return { data, error, setError };
}

export function CompanySwitcher({ role, activeView, siteId, webSupervisor, overviewScope }: {
  role: 'ADMIN' | 'SUPERVISOR'; activeView: string; siteId?: string | undefined; webSupervisor: boolean; overviewScope?: string;
}) {
  const { data, error, setError } = useStaffPortfolio(API);
  const [busy, setBusy] = useState(false);
  const supervisor = role === 'SUPERVISOR';
  const currentCompany = data?.companies.find(company => company.tenantId === data.currentTenantId);
  const selectedSite = currentCompany?.sites.find(site => site.id === siteId);
  const siteView = webSupervisor ? activeView : supervisorSiteView(activeView);
  const summary = webSupervisor && activeView === 'resumen';
  const groups = useSummaryGroups();
  const currentLabel = currentCompany && (webSupervisor ? staffCompanyLabel(currentCompany) : currentCompany.tenantName);

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== STAFF_COMPANY_CHANGE_KEY || !event.newValue) return;
      // Staff tabs share their company session. An old site's URL no longer matches it.
      if (siteId) window.location.replace(staffViewQuery(webSupervisor ? activeView : 'recintos'));
      else window.location.reload();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [siteId, activeView, webSupervisor]);

  async function change(value: string) {
    if (!data || busy) return;
    if (supervisor && !value) {
      window.location.assign(staffViewQuery(siteView));
      return;
    }
    if (summary && value.startsWith('group:')) {
      window.location.assign(staffViewQuery('resumen', undefined, value));
      return;
    }
    const companyScope = summary && value.startsWith('company:');
    const company = data.companies.find(candidate => companyScope ? 'company:' + candidate.tenantId === value : supervisor
      ? candidate.sites.some(site => site.id === value)
      : candidate.tenantId === value);
    if (!company) return;

    setBusy(true);
    setError('');
    try {
      await openStaffCompany(API, company, data.currentTenantId,
        supervisor ? siteView : company.role === 'SUPERVISOR' ? 'recintos' : 'resumen',
        supervisor && !companyScope ? value : undefined, companyScope ? value : undefined);
    } catch (cause) {
      setError(operationError(cause));
      setBusy(false);
    }
  }

  return <div className="staff-company-switcher">
    {data && (supervisor ? (
      <label>Recinto
        <select aria-label="Cambiar recinto" value={siteId && !selectedSite ? 'unavailable:' + siteId : siteId || (summary ? overviewScope : '') || ''} onChange={event => void change(event.target.value)} disabled={busy}>
          <option value="">{siteView === 'recintos' || summary ? 'Todos mis recintos' : `Todos los recintos de ${currentLabel ?? 'esta empresa'}`}</option>
          {siteId && !selectedSite && <option value={'unavailable:' + siteId} disabled>Recinto fuera de la empresa activa</option>}
          {summary && groups.length > 0 && <optgroup label="Grupos empresariales">{groups.map(group =>
            <option key={group.id} value={'group:' + group.id}>{group.name}</option>)}</optgroup>}
          {summary && <optgroup label="Empresas">{data.companies.map(company =>
            <option key={company.tenantId} value={'company:' + company.tenantId}>{staffCompanyLabel(company)}</option>)}</optgroup>}
          {webSupervisor ? companySections(data.companies, data.groups).map(section => (
            <optgroup key={section.id} label={section.name}>
              {section.companies.flatMap(company => company.sites.map(site => (
                <option key={site.id} value={site.id}>{staffSiteLabel(staffCompanyLabel(company), site.name)}</option>
              )))}
            </optgroup>
          )) : data.companies.filter(company => company.sites.length > 0).map(company => (
            <optgroup key={company.tenantId} label={company.tenantName}>
              {company.sites.map(site => <option key={site.id} value={site.id}>{site.name}</option>)}
            </optgroup>
          ))}
        </select>
      </label>
    ) : data.companies.length > 1 ? (
      <label>Empresa
        <select aria-label="Cambiar empresa" value={data.currentTenantId ?? ''} onChange={event => void change(event.target.value)} disabled={busy}>
          <option value="" disabled>Selecciona una empresa</option>
          {data.companies.map(company => <option key={company.tenantId} value={company.tenantId}>{company.tenantName}</option>)}
        </select>
      </label>
    ) : currentLabel ? <strong>{currentLabel}</strong> : null)}
    {error && <p role="alert">{error}</p>}
  </div>;
}

type EditableSite = { id: string; name: string; branchName: string; address: string; createdByMe: boolean };

export function StaffSites({ apiUrl, siteId }: { apiUrl: string; siteId?: string | undefined }) {
  const { codes, codeError } = useSiteGuardCodes(apiUrl);
  const { data, error, setError } = useStaffPortfolio(apiUrl);
  const [busy, setBusy] = useState('');
  const current = data?.companies.find(company => company.tenantId === data.currentTenantId);
  const [editable, setEditable] = useState<EditableSite>();
  useEffect(() => {
    if (!siteId) return;
    const controller = new AbortController();
    void operationRequest<EditableSite[]>(`${apiUrl}/supervisor/sites`, 'GET', undefined, controller.signal)
      .then(sites => { if (!controller.signal.aborted) setEditable(sites.find(site => site.id === siteId)); })
      .catch(() => { if (!controller.signal.aborted) setError('No se pudo consultar la instalación. Actualiza la página para volver a intentarlo.'); });
    return () => controller.abort();
  }, [apiUrl, siteId, setError]);
  const companies = siteId
    ? data?.companies.filter(company => company.tenantId === data.currentTenantId && company.sites.some(site => site.id === siteId))
    : data?.companies;

  async function open(company: Company, site: string, view: string) {
    if (!data) return;
    setBusy(site);
    setError('');
    try { await openStaffCompany(apiUrl, company, data.currentTenantId, view, site); }
    catch (cause) { setError(operationError(cause)); setBusy(''); }
  }

  async function saveSite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || !current || busy) return;
    const form = new FormData(event.currentTarget);
    setError('');
    const editing = siteId && editable?.id === siteId;
    setBusy('save');
    try {
      const endpoint = `${apiUrl}/personnel/sites${editing ? '/' + siteId : ''}`;
      const site = await operationRequest<{ id: string }>(endpoint, editing ? 'PATCH' : 'POST', {
        name: String(form.get('name')).trim(), branchName: String(form.get('branchName')).trim(),
        address: String(form.get('address')).trim(),
      });
      await openStaffCompany(apiUrl, current, data.currentTenantId, 'recintos', site.id);
    } catch (cause) {
      setError(operationError(cause));
      setBusy('');
    }
  }

  return <section className="management-card management-wide staff-sites">
    <div className="card-heading"><h2>{siteId ? 'Acciones del recinto' : 'Todos mis recintos'}</h2></div>
    {error && <p role="alert">{error}</p>}
    {codeError && <p className="form-note" role="alert">No se pudieron consultar los códigos de los recintos.</p>}
    {!data && !error && <p role="status">Consultando tus recintos…</p>}
    {current?.role === 'SUPERVISOR' && (!siteId || editable?.id === siteId) && <details>
      <summary>{siteId ? 'Editar datos del recinto' : `Crear recinto en ${staffCompanyLabel(current)}`}</summary>
      <form key={siteId ?? 'new'} className="management-form" onSubmit={saveSite}>
        <label>Nombre<input name="name" required minLength={2} maxLength={120} defaultValue={siteId ? editable?.name : undefined} /></label>
        <label>Sucursal<input name="branchName" required minLength={2} maxLength={100} defaultValue={siteId ? editable?.branchName : undefined} /></label>
        <label>Dirección<input name="address" required minLength={3} maxLength={240} defaultValue={siteId ? editable?.address : undefined} /></label>
        <button className="primary-button" disabled={!!busy}>{busy === 'save' ? 'Guardando…' : siteId ? 'Guardar recinto' : 'Crear recinto'}</button>
      </form>
    </details>}
    {companies && companySections(companies, siteId ? undefined : data?.groups, true).map(section => (
      <section className="staff-company-sites" key={section.id}>
        <h3>{section.name}</h3>
        {section.companies.map(company => {
          const sites = siteId ? company.sites.filter(site => site.id === siteId) : company.sites;
          return <div key={company.tenantId}>
            {!sites.length && <p className="form-note">Sin recintos asignados.</p>}
            {sites.map(site => <article className="staff-site-row" key={site.id}>
              <div>
                <strong>{site.name}</strong><small>{section.companies.length > 1 ? staffCompanyLabel(company) : site.branchName}</small>
                <SiteGuardCode code={codes.get(site.id)} />
              </div>
              <div className="row-actions">
                {!siteId && company.role === 'SUPERVISOR' &&
                  <button type="button" className="secondary-button" disabled={!!busy} onClick={() => void open(company, site.id, 'recintos')}>Administrar</button>}
                <button type="button" className="secondary-button" disabled={!!busy} onClick={() => void open(company, site.id, 'terreno')}>Puntos y etiquetas</button>
                <button type="button" className="secondary-button" disabled={!!busy} onClick={() => void open(company, site.id, 'monitoreo')}>Seguimiento en vivo</button>
                <button type="button" className="primary-button" disabled={!!busy} onClick={() => void open(company, site.id, 'informes')}>Informes</button>
                {siteId === site.id && editable?.id === site.id && editable.createdByMe && current?.role === 'SUPERVISOR' &&
                  <DeleteSite apiUrl={apiUrl} site={editable} supervisor disabled={!!busy}
                    onDeleted={() => window.location.replace(staffViewQuery('recintos'))} />}
              </div>
            </article>)}
          </div>;
        })}
      </section>
    ))}
    {companies?.length === 0 && <p>{siteId ? 'El recinto seleccionado no está disponible en esta empresa.' : 'No hay empresas activas asignadas a tu cuenta.'}</p>}
  </section>;
}

function companySections(companies: Company[], groups: StaffPortfolio['groups'], includeEmpty = false) {
  const eligible = companies.filter(company => includeEmpty || company.sites.length > 0);
  const grouped = (groups ?? []).map(group => ({
    id: group.id, name: group.name, companies: eligible.filter(company => group.companyIds.includes(company.tenantId)),
  })).filter(group => group.companies.length > 0);
  const others = eligible.filter(company => !grouped.some(group => group.companies.includes(company)));
  return [...grouped, ...others.map(company => ({ id: company.tenantId, name: staffCompanyLabel(company), companies: [company] }))];
}
