'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import type { StaffCompany } from '@sentrycore/shared';
import { openStaffCompany } from './company-navigation';
import { operationError, operationRequest } from './operations-client';
import { staffCompanyLabel, staffSiteLabel } from './staff-site-labels';
import { usePublishSummaryGroups } from './supervisor-summary-groups';
import { SummaryStats } from './summary-stats';
import { formatearPorcentaje } from './stats-charts-data';
import styles from './portfolio.module.css';

interface Metrics {
  patrols: number;
  scheduled: number;
  voluntary: number;
  completed: number;
  incomplete: number;
  expired: number;
  active: number;
  waiting: number;
  reviewPending?: number;
  compliancePct: number | null;
  scans: number;
  scansNfc: number;
  scansFlagged: number;
  scansWithGps: number;
  scanGpsPct: number | null;
  avgAccuracyM: number | null;
  tasksExpected: number;
  tasksDone: number;
  tasksFailed: number;
  legacyResponses: number;
  taskPct: number | null;
}

type Scope = 'all' | 'group' | 'company' | 'site';
type Selection = { scope: Scope; scopeId?: string };
type MetricKey = 'compliancePct' | 'taskPct' | 'scanGpsPct';

interface Overview {
  range: { desde: string; hasta: string };
  selected: Selection;
  currentTenantId?: string | null;
  groups: Array<{ id: string; name: string }>;
  companies: StaffCompany[];
  totals: Metrics;
  companyMetrics: Array<Metrics & { tenantId: string }>;
  sites: Array<Metrics & { siteId: string; tenantId: string }>;
  days: Array<Metrics & { day: string }>;
}

const metricChoices: Record<MetricKey, string> = {
  compliancePct: 'Cumplimiento de rondas',
  taskPct: 'Ejecución de tareas',
  scanGpsPct: 'Escaneos con ubicación',
};

const displayScope = (scope: Selection) => scope.scopeId ? `${scope.scope}:${scope.scopeId}` : scope.scope;
const review = (row: Metrics) => row.reviewPending ?? row.incomplete + row.expired + row.waiting;
const shortDate = (date: string) => date.split('-').reverse().join('/');
const meters = (value: number | null) => value === null ? '—' : `± ${new Intl.NumberFormat('es-CL', {
  maximumFractionDigits: 1,
}).format(value)} m`;

function selectedRange(days: number) {
  const end = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Santiago' }).format(new Date());
  const start = new Date(Date.parse(end) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return { from: start, to: end };
}

export function PortfolioOverview({ apiUrl, headerScope, initialFrom, initialTo }: {
  apiUrl: string; headerScope?: string; initialFrom?: string; initialTo?: string;
}) {
  const [data, setData] = useState<Overview | null>(null);
  const [localScope, setScope] = useState('');
  const scope = headerScope ?? localScope;
  const publishGroups = usePublishSummaryGroups();
  useEffect(() => {
    if (headerScope !== undefined && data) publishGroups?.(data.groups);
  }, [headerScope, data, publishGroups]);
  const [range, setRange] = useState(() =>
    initialFrom && initialTo ? { from: initialFrom, to: initialTo } : selectedRange(30));
  const [draftRange, setDraftRange] = useState(range);
  const [metric, setMetric] = useState<MetricKey>('compliancePct');
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [scopeError, setScopeError] = useState('');
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams(range);
    const [kind, id] = scope.split(':');
    if (kind) params.set('scope', kind);
    if (id) params.set('scopeId', id);
    setLoading(true);
    setError('');
    void operationRequest<Overview>(`${apiUrl}/dashboard/portfolio?${params}`, 'GET', undefined, controller.signal)
      .then(result => { if (!controller.signal.aborted) setData(result); })
      .catch(cause => { if (!controller.signal.aborted) setError(operationError(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [apiUrl, range, scope, retry]);

  function changeRange(days: number) {
    const next = selectedRange(days);
    setDraftRange(next);
    setRange(next);
  }

  function applyRange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRange(draftRange);
  }

  async function selectScope(kind: 'site' | 'company', id: string, company: StaffCompany | undefined) {
    const value = `${kind}:${id}`;
    if (headerScope === undefined) {
      setScope(value);
      return;
    }
    if (!company || switching || value === headerScope) return;
    setSwitching(true);
    setScopeError('');
    try {
      await openStaffCompany(apiUrl, company, data?.currentTenantId ?? null, 'resumen',
        kind === 'site' ? id : undefined, kind === 'company' ? value : undefined, range);
    } catch (cause) {
      setScopeError(operationError(cause));
      setSwitching(false);
    }
  }

  const companies = data?.companies ?? [];
  const siteNames = new Map(companies.flatMap(company => {
    const name = staffCompanyLabel(company);
    return company.sites.map(site => [site.id, staffSiteLabel(name, site.name)] as const);
  }));
  const companyNames = new Map(companies.map(company => [company.tenantId, staffCompanyLabel(company)]));
  const sites = [...(data?.sites ?? [])].sort((a, b) =>
    review(b) - review(a) || (a.compliancePct ?? 101) - (b.compliancePct ?? 101));
  const byCompany = [...(data?.companyMetrics ?? [])].sort((a, b) =>
    review(b) - review(a) || (a.compliancePct ?? 101) - (b.compliancePct ?? 101));
  const points = (data?.days ?? []).map(day => ({
    bucket: day.day, patrols: day.patrols, completed: day.completed, sites: 0, compliancePct: day[metric],
  }));
  const measuredSites = sites.filter(site => site[metric] !== null).sort((a, b) => (a[metric] ?? 0) - (b[metric] ?? 0));
  const bars = measuredSites.slice(0, 10).map(site => ({
      key: site.siteId, label: siteNames.get(site.siteId) ?? 'Recinto',
      value: site[metric] ?? 0, display: formatearPorcentaje(site[metric]),
      attention: (metric === 'compliancePct' && review(site) > 0) || (metric === 'taskPct' && site.tasksDone < site.tasksExpected),
    }));
  const total = data?.totals;

  return (
    <div className={styles.overview} aria-busy={loading || switching}>
      <section className={styles.filters} aria-label="Filtros del resumen">
        {headerScope === undefined && <label>Alcance
          <select aria-label="Alcance" value={scope || (data ? displayScope(data.selected) : 'all')}
            onChange={event => setScope(event.target.value)} disabled={!data}>
            <option value="all">Todos mis recintos</option>
            {!!data?.groups.length && <optgroup label="Grupos empresariales">
              {data.groups.map(group => <option value={`group:${group.id}`} key={group.id}>{group.name}</option>)}
            </optgroup>}
            {!!companies.length && <optgroup label="Empresas">
              {companies.map(company => <option value={`company:${company.tenantId}`} key={company.tenantId}>{companyNames.get(company.tenantId)}</option>)}
            </optgroup>}
            {siteNames.size > 0 && <optgroup label="Recintos">
              {[...siteNames].map(([id, name]) => <option value={`site:${id}`} key={id}>{name}</option>)}
            </optgroup>}
          </select>
        </label>}
        <div className={styles.periodButtons} aria-label="Períodos rápidos">
          {[7, 30, 90].map(days => <button type="button" key={days} className="secondary-button"
            aria-pressed={range.from === selectedRange(days).from && range.to === selectedRange(days).to}
            onClick={() => changeRange(days)}>{days} días</button>)}
        </div>
        <form onSubmit={applyRange} className={styles.dateFilter}>
          <label>Desde<input type="date" required value={draftRange.from}
            onChange={event => setDraftRange(current => ({ ...current, from: event.target.value }))} /></label>
          <label>Hasta<input type="date" required min={draftRange.from} value={draftRange.to}
            onChange={event => setDraftRange(current => ({ ...current, to: event.target.value }))} /></label>
          <button type="submit" className="secondary-button">Aplicar</button>
        </form>
      </section>
      {scopeError && <p role="alert">{scopeError}</p>}
      {loading && <p role="status" className={styles.loadMessage}>Consultando rondas…</p>}
      {error && <div role="alert" className={styles.loadMessage}>{error} <button type="button" className="text-button"
        onClick={() => setRetry(value => value + 1)}>Reintentar</button></div>}
      {total && data && !error && !loading && <>
        <div className={styles.periodCaption}>
          {shortDate(data.range.desde)} – {shortDate(data.range.hasta)} · {sites.length} {sites.length === 1 ? 'recinto' : 'recintos'}
        </div>
        <SummaryStats blocks={[
          { type: 'Metrics', props: { items: [
            { label: 'Rondas', icon: 'route', value: total.patrols, detail: `${total.scheduled} programadas · ${total.voluntary} voluntarias` },
            { label: 'Completadas', icon: 'check', value: total.completed, detail: `${total.active} en curso · ${total.waiting} con inicio atrasado` },
            { label: 'Requieren revisión', icon: 'review', value: review(total), attention: review(total) > 0,
              detail: 'Pendientes de cierre o revisión', ...(review(total) ? { href:'#revisiones' as const } : {}) },
            { label: 'Cumplimiento', icon: 'target', value: formatearPorcentaje(total.compliancePct), detail: 'Promedio de rondas cerradas con medición' },
            { label: 'Escaneos con ubicación', icon: 'gps', value: formatearPorcentaje(total.scanGpsPct),
              detail: `${total.scansWithGps} de ${total.scans} escaneos${total.avgAccuracyM === null ? '' : ` · ${meters(total.avgAccuracyM)} de precisión media`}` },
            { label: 'Tareas ejecutadas', icon: 'tasks', value: formatearPorcentaje(total.taskPct),
              detail: `${total.tasksDone} de ${total.tasksExpected} · ${total.tasksFailed} con falla reportada` },
          ] } },
          { type: 'PatrolStates', props: { completed: total.completed, active: total.active, waiting: total.waiting,
            incomplete: total.incomplete, expired: total.expired,
            upcoming: Math.max(0, total.patrols - total.completed - total.active - total.waiting - total.incomplete - total.expired) } },
        ]} />
        {review(total)>0 && <section className={styles.summaryCard} id="revisiones" aria-label="Revisiones por recinto">
          <h2>Revisiones pendientes</h2>
          {reviewError && <p role="alert">{reviewError}</p>}
          <ul>{sites.filter(site=>review(site)>0).map(site=>{
            const company=companies.find(entry=>entry.tenantId===site.tenantId);
            return !company ? null : <li key={site.siteId}><button type="button" className="text-button"
              onClick={()=>void openStaffCompany(apiUrl,company,data.currentTenantId??null,'revisiones',site.siteId,undefined,range)
                .catch(cause=>setReviewError(operationError(cause)))}>
              {siteNames.get(site.siteId)} · {review(site)} por revisar
            </button></li>;
          })}</ul>
        </section>}
        {!sites.length ? <div className={styles.loadMessage}>
          <p>Este alcance aún no tiene recintos visibles.</p>
          <Link className="secondary-button" href={headerScope !== undefined ? '/app/supervisor?vista=recintos' : '/app/admin?vista=recintos'}>Ver recintos</Link>
        </div> : <>
          <section className={styles.analysis}>
            <div className={styles.sectionHeader}>
              <h2>Evolución y comparación</h2>
              <label>Métrica<select aria-label="Métrica" value={metric} onChange={event => setMetric(event.target.value as MetricKey)}>
                {Object.entries(metricChoices).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select></label>
            </div>
            <SummaryStats layout="charts" blocks={[
              { type: 'DailyTrend', props: { metric: metricChoices[metric], points } },
              { type: 'Ranking', props: { title: 'Comparación por recinto', scale: 100, items: bars,
                caption: `${metricChoices[metric]} · ${measuredSites.length > 10
                  ? 'Los 10 recintos con menor porcentaje' : 'De menor a mayor porcentaje'}`,
                empty: 'Sin recintos con datos para esta métrica.' } },
            ]} />
          </section>
          {byCompany.length > 1 && <section className={styles.summaryCard}>
            <h2>Por empresa</h2>
            <div className={styles.companyGrid}>{byCompany.map(company => <button type="button" className={styles.companyButton}
              key={company.tenantId} data-review={review(company)>0} disabled={switching}
              onClick={() => void selectScope('company', company.tenantId, companies.find(item => item.tenantId === company.tenantId))}>
              <strong>{companyNames.get(company.tenantId)}</strong>
              <span>Por revisar {review(company)} de {company.completed + review(company)}</span>
              <span>{formatearPorcentaje(company.compliancePct)} de cumplimiento</span>
            </button>)}</div>
          </section>}
          <section className={styles.summaryCard}>
            <h2>Detalle por recinto</h2>
            <div className={styles.tableWrapper} role="region" aria-label="Métricas por recinto" tabIndex={0}>
              <table role="table">
                <thead role="rowgroup"><tr role="row"><th scope="col">Recinto</th><th scope="col">Completadas</th><th scope="col">Incompletas</th>
                  <th scope="col">Vencidas</th><th scope="col">Cumplimiento</th><th scope="col">Escaneos</th>
                  <th scope="col">Alertas de escaneo</th><th scope="col">GPS</th><th scope="col">Tareas</th></tr></thead>
                <tbody role="rowgroup">{sites.map(site => <tr role="row" key={site.siteId}>
                  <th scope="row" role="rowheader"><button className="text-button" type="button" disabled={switching}
                    onClick={() => void selectScope('site', site.siteId, companies.find(company => company.tenantId === site.tenantId))}>
                    {siteNames.get(site.siteId)}</button></th>
                  <td role="cell" data-label="Completadas">{site.completed}</td>
                  <td role="cell" data-label="Incompletas" data-review={site.incomplete>0}>{site.incomplete}</td>
                  <td role="cell" data-label="Vencidas" data-review={site.expired>0}>{site.expired}</td>
                  <td role="cell" data-label="Cumplimiento">{formatearPorcentaje(site.compliancePct)}</td>
                  <td role="cell" data-label="Escaneos">{site.scans}<small>{site.scansNfc} NFC</small></td>
                  <td role="cell" data-label="Alertas de escaneo">{site.scansFlagged}</td>
                  <td role="cell" data-label="GPS">{formatearPorcentaje(site.scanGpsPct)}<small>{meters(site.avgAccuracyM)}</small></td>
                  <td role="cell" data-label="Tareas">{site.tasksExpected > 0 ? `${site.tasksDone}/${site.tasksExpected}` : '—'}<small>{site.tasksFailed} con falla</small></td>
                </tr>)}</tbody>
              </table>
            </div>
            {total.legacyResponses > 0 && <p className="form-note">{total.legacyResponses} respuestas históricas sin una tarea esperada identificable quedan fuera del porcentaje de ejecución.</p>}
          </section>
        </>}
      </>}
    </div>
  );
}
