import type { CSSProperties, ReactNode } from 'react';
import { IconChevronRight, IconCircleCheck, IconUserCircle } from '@tabler/icons-react';
import { headers } from 'next/headers';

import { peticionDeAppDelGuardia } from '../_lib/app-del-guardia';
import { SupervisorSummaryGroups } from './supervisor-summary-groups';
import type { ContractorScope } from './trial-company-form';
import { CompanySwitcher } from './staff-companies';
import { Brand } from './brand';
import type { MarcaDelShell } from './dashboard-shell';
import { HelpButton } from './help-button';
import { LogoutButton } from './logout-button';
import { PanelHelp, PanelLinks, PanelMenu } from './panel-menu';
import { panelNavigation, type PanelRole } from './panel-navigation';
import { SesionViva } from './sesion-viva';
import { StaffTour } from './staff-tour';
import styles from './panel-shell.module.css';

const roleNames: Record<PanelRole, string> = {
  SUPERADMIN: 'Superadministración', ADMIN: 'Administración', SUPERVISOR: 'Supervisión',
};

/** Administrative surface only. Guard markup and styles stay in DashboardShell. */
export async function PanelShell({ role, title, subtitle, children, marca, activeView, siteId, overviewScope, contractorWorkspace }: {
  role: PanelRole; title: string; subtitle: string; children: ReactNode;
  marca?: MarcaDelShell; activeView: string; siteId?: string; overviewScope?: string; contractorWorkspace?: ContractorScope | null;
}) {
  const requestHeaders = await headers();
  const web = !peticionDeAppDelGuardia(requestHeaders);
  const contractor = Boolean(contractorWorkspace);
  const group = panelNavigation(role, web, contractor).find(g => g.items.some(item => item.view === activeView));
  const item = group?.items.find(link => link.view === activeView);
  const billingOnly = role === 'ADMIN' && requestHeaders.get('x-sentrycore-billing-only') === '1';
  const webSupervisor = role === 'SUPERVISOR' && web;
  // La sesión conserva su empresa activa incluso cuando el filtro abarca varios recintos.
  const panelBrand = webSupervisor && !siteId ? undefined : marca;
  const name = contractorWorkspace?.currentName ?? panelBrand?.commercialName ?? 'SentryCore';
  const brand = <Brand nombre={panelBrand?.commercialName} logoUri={panelBrand?.logoUri} />;
  return <SupervisorSummaryGroups><StaffTour enabled={web && !billingOnly} role={role} contractor={contractor} activeView={activeView} siteId={siteId}><main className={`dashboard-shell ${styles.workspace}`} data-role={role}
    data-web-panel={web || undefined} style={panelBrand?.cssVariables as CSSProperties}>
    <SesionViva />
    <a className={styles.skipLink} href="#panel-main-content">Ir al contenido</a>
    <aside className={styles.sidebar} aria-label="Panel administrativo">
      {web ? <div className={styles.masthead}>{brand}</div> : brand}
      <PanelLinks role={role} activeView={activeView} siteId={siteId} centralSite={webSupervisor} web={web} billingOnly={billingOnly} contractor={contractor} />
      {web && !billingOnly && role !== 'SUPERADMIN' && <PanelHelp role={role} activeView={activeView} siteId={siteId} centralSite={webSupervisor} />}
      <div className={styles.account}>
        <IconUserCircle size={27} stroke={1.5} aria-hidden="true" />
        <div><strong>{name}</strong><span>{roleNames[role]}</span></div>
      </div>
    </aside>
    <section className={styles.main}>
      <header className={styles.utility}>
        <PanelMenu role={role} activeView={activeView} siteId={siteId} centralSite={webSupervisor} name={name} web={web} billingOnly={billingOnly} contractor={contractor} />
        <div className={styles.context} data-tour-topic="scope">
          {contractorWorkspace ? <strong>{contractorWorkspace.isRoot ? name : `${contractorWorkspace.rootName} / ${name}`}</strong>
            : billingOnly || (activeView === 'ronda-patron' && !webSupervisor) || role === 'SUPERADMIN' || (web && !webSupervisor && activeView === 'resumen') ? <strong>{name}</strong>
            : <CompanySwitcher role={role} activeView={activeView} siteId={siteId} webSupervisor={webSupervisor} overviewScope={overviewScope} />}
          {!web && <span>{roleNames[role]}</span>}
        </div>
        <div className={styles.actions}>
          {!web && <span className={styles.session}><IconCircleCheck size={17} stroke={1.7} aria-hidden="true" /> Sesión activa</span>}
          <HelpButton webPanel={web} />
          <LogoutButton />
        </div>
      </header>
      <div className={styles.body} id="panel-main-content" tabIndex={-1}>
        <div className={styles.heading}>
          {(!web || (item && item.label !== title)) && <div className={styles.breadcrumb} aria-label="Ubicación actual">
            <span>{web ? roleNames[role] : group?.label ?? roleNames[role]}</span>
            <IconChevronRight size={14} aria-hidden="true" />
            <span>{item?.label ?? title}</span>
          </div>}
          <h1 data-tour-main={activeView}>{title}</h1><p>{subtitle}</p>
        </div>
        <div className={styles.content} key={webSupervisor ? activeView + '/' + (siteId ?? '') : activeView}>{children}</div>
      </div>
    </section>
  </main></StaffTour></SupervisorSummaryGroups>;
}
