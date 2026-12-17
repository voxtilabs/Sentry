import { ReviewQueue } from '../../_components/review-queue';
import Link from 'next/link';
import { ContractorHome, TrialCompanyForm, type ContractorDirectory } from '../../_components/trial-company-form';
import contractorStyles from '../../_components/contractor-workspace.module.css';
import { BillingPanel, BillingPlatformPanel } from '../../_components/billing-panel';
import { StaffSites } from '../../_components/staff-companies';
import { SupervisionAccess } from '../../_components/supervision-access';
import { PanelAutoRefresh } from '../../_components/panel-auto-refresh';
import { ReportsWorkspace } from '../../_components/reports-workspace';
import { ReportRecipients } from '../../_components/report-recipients';
import { GuardPersonnel } from '../../_components/guard-personnel';
import { GuardJourneys } from '../../_components/guard-journeys';
import { StaffGuide } from '../../_components/staff-guide';
import { ReferencePatrol } from '../../_components/reference-patrol';
import { cookies, headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

import {
  ConsentimientoAdmin,
  ConsentimientoTrabajador,
} from '../../_components/consentimiento-carga';
import { CrashReportsSummary } from '../../_components/crash-reports-summary';
import { CompanyCardSettings } from '../../_components/company-card-settings';
import { DashboardShell, type MarcaDelShell } from '../../_components/dashboard-shell';
import { EnviosPanel } from '../../_components/envios-panel';
import { FuncionesConfiguracion } from '../../_components/funciones-configuracion';
import { MarcaConfiguracion } from '../../_components/marca-configuracion';
import { marcaDelTenant } from '../../_lib/marca-del-tenant';
import { GuardHomeEntrance, type VisitsContext } from '../../_components/visits';
import { VisitsManagement } from '../../_components/visits-management';
import { huellaEtiqueta } from '../../_components/guard-etiquetas';
import { GuardHome, type GuardHomeData } from '../../_components/guard-home';
import { GuardBook } from '../../_components/guard-book';
import { GuardBottomNav } from '../../_components/guard-bottom-nav';
import { GuardPoints } from '../../_components/guard-points';
import { GuardShift } from '../../_components/guard-shift';
import { LivePatrolBoard } from '../../_components/live-patrol-board';
import { ReglasConfiguracion } from '../../_components/reglas-configuracion';
import { RouteEditor, type RouteEditorSite } from '../../_components/route-editor';
import { StatsCharts } from '../../_components/stats-charts';
import { SupervisorSchedule } from '../../_components/supervisor-schedule';
import { TareasTurnoEditor } from '../../_components/tareas-turno-editor';
import {
  AdminManagement,
  type AuthPolicy,
  type PlatformBilling,
  type PlatformTenant,
  PlatformManagement,
  type TenantQuota,
  type TenantSite,
  type TenantUser,
  type SecurityEvent,
} from '../../_components/role-management';
import { PuntosSupervisor } from '../../_components/puntos-supervisor';
import { SessionManagement, type UserSession } from '../../_components/session-management';
import { SiteManagement } from '../../_components/site-management';
import { panelViewCopy, resolvePanelView, type PanelRole } from '../../_components/panel-navigation';
import { CompanyGroups } from '../../_components/company-groups';
import { SummaryStats } from '../../_components/summary-stats';
import { formatearPorcentaje } from '../../_components/stats-charts-data';
import { PortfolioOverview } from '../../_components/portfolio-overview';
import { peticionDeAppDelGuardia } from '../../_lib/app-del-guardia';

const ROLE_CONTENT = {
  guardia: {
    role: 'GUARDIA',
  },
  supervisor: {
    role: 'SUPERVISOR',
  },
  admin: {
    role: 'ADMIN',
  },
  superadmin: {
    role: 'SUPERADMIN',
  },
} as const;

interface TenantOverview {
  scope: 'tenant' | 'assigned_sites';
  metrics: {
    sites: number;
    guards: number;
    pendingPatrols: number;
    activePatrols: number;
    completedPatrols: number;
    completedLast24h:number;incompleteLast24h:number;averageLast24h:number|null;
  };
  patrols: Array<{
    id: string;
    siteName: string;
    routeName: string;
    status: string;
    scheduledStartAt: string;
  }>;
}

export default async function RoleDashboard({
  params,
  searchParams,
}: {
  params: Promise<{ role: string }>;
  // Los filtros de las graficas viven en la URL: sin esto la barra empuja el
  // parametro y nadie lo lee.
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { role } = await params;
  const query = await searchParams;
  const content = ROLE_CONTENT[role as keyof typeof ROLE_CONTENT];
  if (!content) notFound();

  /*
   * La marca de la empresa (#117), resuelta en el servidor para TODOS los
   * roles antes del primer render: logo, nombre comercial y las variables
   * `--marca-*` que globals.css ya leia con fallback. Pedirla en el navegador
   * mostraria un instante la marca del producto — que en un white-label es el
   * cliente viendo la marca de otro.
   */
  const tema = await marcaDelTenant();
  const marca: MarcaDelShell = {
    commercialName: tema.branding.commercialName,
    logoUri: tema.branding.logoUri,
    cssVariables: tema.cssVariables,
  };

  if (role === 'guardia') {
    const guardView = resolveGuardView(firstParameter(query.vista));
    const siteId = firstParameter(query.siteId);
    const [data, sessions, visitorContext] = await Promise.all([
      loadGuardHome(siteId),
      guardView === 'sesiones' ? loadSessions() : Promise.resolve([]),
      loadVisitsContext(),
    ]);
    if (data.temporaryFailure && guardView === 'turno' && peticionDeAppDelGuardia(await headers())) {
      redirect('/ronda-sin-conexion?reanudar=1');
    }
    const subtitle = data.hasAssignment && data.patrol
      ? `Tu turno en ${data.patrol.siteName}.`
      : 'Aquí verás tu próxima tarea cuando sea asignada.';
    const copy = guardView === 'puntos'
      ? { title: 'Puntos de control', subtitle: 'Consulta el orden del recorrido antes de comenzar.' }
      : guardView === 'novedades' ? { title: 'Novedades', subtitle: 'Registra y consulta tus novedades de terreno.' }
      : guardView === 'sesiones'
        ? { title: 'Sesiones', subtitle: 'Revisa qué dispositivos tienen acceso a tu cuenta.' }
        : { title: 'Mi turno', subtitle };

    const activeRound = Boolean(data.patrol && data.patrol.status !== 'pendiente');
    const roundControls = activeRound && (guardView === 'turno' || guardView === 'novedades');
    return (
      <DashboardShell role={content.role} title={copy.title} subtitle={copy.subtitle} streamlined marca={marca} recoveryScope={data.recoveryScope}>
        {/* El aviso de geolocalizacion ENVUELVE el contenido del turno (#78):
            mientras la persona no lo haya leido, la puerta no renderiza nada
            mas. Registrar la ubicacion de un trabajador exige informarselo
            antes, y un aviso que se pasa de largo con la rueda del mouse no es
            aviso previo. */}
        {guardView === 'turno' || guardView === 'novedades' ? (
          <>
          {/* Dos pantallas, una sola montada a la vez. GuardHome es la antesala:
              resumen del turno y el boton de iniciar. GuardShift es la ronda en
              terreno — escaneo NFC, fotos, novedades, panico, sincronizacion.
              Hasta ahora la pagina montaba SIEMPRE GuardHome, asi que con la
              ronda en curso el guardia veia un boton "Escanear punto NFC" sin
              onClick: todo el modulo de terreno existia en el repo y no lo
              alcanzaba nadie.
              No se montan las dos juntas a proposito: cada una llama a
              useGuardBridge, que abre su propio cliente del puente nativo, y dos
              handshakes compiten por los mismos mensajes de escaneo. */}
          {!activeRound && guardView === 'novedades' ? <GuardBook apiUrl={publicApiUrl()} recoveryScope={data.recoveryScope} /> : (
            // Cambiar de pantalla no debe desmontar la decisión «Responder más tarde».
            // El contexto de visitas queda fuera de la ronda y aislado por guardia.
            <GuardHomeEntrance
              key={data.recoveryScope}
              recoveryScope={activeRound ? undefined : data.recoveryScope}
              apiUrl={publicApiUrl()}
              context={activeRound ? null : visitorContext}
              initialSiteId={data.selectedSiteId ?? undefined}
            >
              <ConsentimientoTrabajador apiUrl={publicApiUrl()} soloPrimerIngreso>
                {activeRound
                  ? <GuardShift data={data} apiUrl={publicApiUrl()} initialBook={guardView === 'novedades'} />
                  : <GuardHome data={data} apiUrl={publicApiUrl()} />}
              </ConsentimientoTrabajador>
            </GuardHomeEntrance>
          )}
          </>
        ) : guardView === 'puntos' ? (
          <GuardPoints data={data} />
        ) : (
          <>
            <SessionManagement sessions={sessions} apiUrl={publicApiUrl()} />
            <details className="guardia-privacidad">
              <summary>Privacidad y ubicación</summary>
              <ConsentimientoTrabajador apiUrl={publicApiUrl()} />
            </details>
          </>
        )}
        {!roundControls && <GuardBottomNav items={[
            { id: 'turno', label: 'Turno', icon: 'turno', active: guardView === 'turno', href: '?vista=turno' },
            { id: 'puntos', label: 'Puntos', icon: 'puntos', active: guardView === 'puntos', href: '?vista=puntos' },
            { id: 'sesiones', label: 'Sesiones', icon: 'sesiones', active: guardView === 'sesiones', href: '?vista=sesiones' },
            { id: 'novedad', label: 'Novedades', icon: 'novedad', active: guardView === 'novedades', href: '?vista=novedades' },
        ]} />}
      </DashboardShell>
    );
  }

  if (role === 'superadmin') {
    const view = resolvePanelView('SUPERADMIN', firstParameter(query.vista));
    const copy = panelViewCopy('SUPERADMIN', view);
    const sessions = view === 'sesiones' ? await loadSessions() : [];
    const [tenants, billing] = await Promise.all([
      view === 'resumen' || view === 'revisiones' ? loadPlatformTenants() : [],
      view === 'resumen' ? loadPlatformBilling() : [] as PlatformBilling[],
    ]);
    return (
      <DashboardShell
        role={content.role}
        title={copy.title}
        subtitle={copy.subtitle}
        marca={marca}
        activeView={view}
      >
        {view === 'revisiones' ? <ReviewQueue apiUrl={publicApiUrl()} tenants={tenants} /> : view === 'facturacion' ? <BillingPlatformPanel apiUrl={publicApiUrl()} /> : view === 'grupos' ? <CompanyGroups apiUrl={publicApiUrl()} /> : view === 'supervision' ? <SupervisionAccess apiUrl={publicApiUrl()}/> : view === 'sesiones' ? (
          <SessionManagement sessions={sessions} apiUrl={publicApiUrl()} />
        ) : (
          <PlatformManagement tenants={tenants} billing={billing} apiUrl={publicApiUrl()} />
        )}
      </DashboardShell>
    );
  }

  const isSupervisor = role === 'supervisor';
  const panelRole: PanelRole = isSupervisor ? 'SUPERVISOR' : 'ADMIN';
  const isWeb = !peticionDeAppDelGuardia(await headers());
  const directory = !isSupervisor && isWeb
    ? await authenticatedGet<ContractorDirectory>('/admin/trial-companies', { workspace: null, clients: [] })
    : null;
  const workspace = directory?.workspace ?? null;
  const view = resolvePanelView(panelRole, firstParameter(query.vista), isWeb, Boolean(workspace));
  const siteId = firstParameter(query.siteId);
  const centralSite = isSupervisor && isWeb;
  const selectedSiteId = centralSite ? siteId : undefined;
  const overviewScope = firstParameter(query.alcance);
  const webOverview = view === 'resumen' && isWeb;
  const chooseSite = <p className="form-note">Selecciona un recinto en el encabezado para trabajar en esta sección.</p>;
  const copy = webOverview
    ? { title: 'Resumen operativo', subtitle: workspace ? 'Rondas, escaneos y tareas de tus instalaciones y las de tus clientes.' : 'Rondas, calidad de los escaneos y tareas por empresa y recinto.' }
    : workspace && view === 'recintos'
      ? { title: workspace.isRoot ? 'Mis instalaciones' : 'Instalaciones del cliente',
          subtitle: 'Cada instalación tiene su código para la app, sus puntos de control y sus rondas.' }
      : workspace && view === 'personas'
        ? { title: 'Guardias y acceso', subtitle: 'Crea tu equipo y habilita a los guardias en cada instalación.' }
        : panelViewCopy(panelRole, view);
  const needsOverview = (view === 'resumen' && !webOverview) || (!isSupervisor && view === 'envios');
  const needsSites = !isSupervisor && ['personas', 'recintos', 'envios'].includes(view);

  const [overview, users, sites, sessions, authPolicy, securityEvents, routeEditorSites, quota] = await Promise.all([
    needsOverview ? loadTenantOverview() : Promise.resolve(null),
    !isSupervisor && view === 'personas' ? loadAdminUsers() : Promise.resolve([]),
    needsSites ? loadAdminSites() : Promise.resolve([]),
    view === 'sesiones' ? loadSessions() : Promise.resolve([]),
    !isSupervisor && view === 'personas' ? loadAuthPolicy() : Promise.resolve(defaultAuthPolicy()),
    !isSupervisor && view === 'personas' ? loadSecurityEvents() : Promise.resolve([]),
    isSupervisor && view === 'planificacion' ? loadRouteEditorSites() : Promise.resolve([]),
    !isSupervisor && view === 'personas' ? loadTenantQuota() : Promise.resolve(null),
  ]);

  const resumen = (
    <div className="panel-view" data-view="resumen">
      <PanelAutoRefresh />
      {!overview && <p role="alert">No pudimos consultar el resumen. Reintentaremos automáticamente.</p>}
      {overview && <SummaryStats blocks={[{ type: 'Metrics', props: { items: [
        { label: 'Recintos visibles', value: overview.metrics.sites, detail: isSupervisor ? 'Solo asignados' : 'Toda la empresa', icon: 'sites' },
        { label: 'Rondas abiertas', value: overview.metrics.activePatrols, detail: `${overview.metrics.pendingPatrols} pendientes`, icon: 'route' },
        { label: 'Guardias activos', value: overview.metrics.guards, detail: isSupervisor ? 'Asignados a tus recintos' : 'Toda la empresa', icon: 'users' },
        { label: 'Completadas · últimas 24 h', value: overview.metrics.completedLast24h, detail: `${overview.metrics.incompleteLast24h} incompletas o vencidas`, icon: 'check' },
        { label: 'Cumplimiento · últimas 24 h', value: formatearPorcentaje(overview.metrics.averageLast24h), detail: 'Rondas cerradas con datos', icon: 'target' },
      ] } }]} />}

      <section className="activity-card">
        <div className="card-heading">
          <div><span className="eyebrow">Operación real</span><h2>Rondas visibles</h2></div>
          <span className="status-pill">{overview?.patrols.length ?? 0} registradas</span>
        </div>
        {overview?.patrols.length ? (
          overview.patrols.map((patrol) => (
            <div className="activity-row" key={patrol.id}>
              <time>{formatTime(patrol.scheduledStartAt)}</time>
              <span className="event-icon neutral">→</span>
              <span>
                <strong>{patrol.routeName}</strong>
                <small>{patrol.siteName}</small>
              </span>
              <b>{statusLabel(patrol.status)}</b>
            </div>
          ))
        ) : (
          <div className="dashboard-empty">
            <strong>No hay rondas visibles</strong>
            <span>
              {isSupervisor
                ? 'Aún no hay rondas en los recintos visibles. Revisa tus asignaciones si falta algún recinto.'
                : 'Las rondas aparecerán cuando se programen para un guardia.'}
            </span>
          </div>
        )}
      </section>
    </div>
  );

  let panel;
  if (view === 'resumen') {
    panel = webOverview ? <div className="panel-view">
      {workspace && <section className="management-card">
        <div className="card-heading">
          <h2>{workspace.isRoot ? 'Organiza tu operación' : 'Operación del cliente'}</h2>
          <div className="row-actions">
            <Link className="secondary-button" href="/app/admin?vista=clientes" prefetch={false}>Ver clientes</Link>
            <Link className="secondary-button" href="/app/admin?vista=recintos" prefetch={false}>Ver instalaciones</Link>
          </div>
        </div>
      </section>}
      <PortfolioOverview contractor={Boolean(workspace)} apiUrl={publicApiUrl()} initialFrom={firstParameter(query.desde)} initialTo={firstParameter(query.hasta)} headerScope={centralSite ? (siteId ? 'site:' + siteId : overviewScope || 'all') : undefined} />
    </div> : resumen;
  } else if (view === 'clientes' && workspace && directory) {
    panel = <TrialCompanyForm apiUrl={publicApiUrl()} scope={workspace} clients={directory.clients}
      startCreating={firstParameter(query.alta) === 'cliente'} />;
  } else if (view === 'supervision') {
    panel=<SupervisionAccess apiUrl={publicApiUrl()}/>;
  } else if (isSupervisor && view === 'recintos') {
    panel=<div className="panel-view">
      <StaffSites apiUrl={publicApiUrl()} siteId={siteId}/>
      {siteId && (isWeb ? <details className="management-card">
        <summary>Acceso anterior de la empresa</summary>
        <CompanyCardSettings apiUrl={publicApiUrl()} role="supervisor" />
      </details> : <CompanyCardSettings apiUrl={publicApiUrl()} role="supervisor" />)}
    </div>;
  } else if (isSupervisor && view === 'planificacion') {
    panel = (
      <div className="panel-view" data-view="planificacion">
        {centralSite && !siteId ? chooseSite : <>
        <SupervisorSchedule apiUrl={publicApiUrl()} selectedSiteId={selectedSiteId} />
        <RouteEditor
          sites={routeEditorSites}
          selectedSiteId={selectedSiteId}
          apiUrl={publicApiUrl()}
          mapTileUrl={process.env.MAP_TILE_URL ?? null}
          mapAttribution={process.env.MAP_ATTRIBUTION ?? ''}
        />
        <TareasTurnoEditor apiUrl={publicApiUrl()} selectedSiteId={selectedSiteId} />
        </>}
      </div>
    );
  } else if (isSupervisor && view === 'terreno') {
    // #309. Los datos NO vienen de `GET /admin/sites` —que el supervisor no
    // puede leer— sino de `/supervisor/sites` y `/checkpoints/supervisor/...`,
    // que ya filtran por `supervisor_sites` en el servidor. Por eso el
    // componente se carga solo en el navegador y no recibe `sites` desde aca.
    panel = (
      <div className="panel-view" data-view="terreno">
        {centralSite && !siteId ? chooseSite : <PuntosSupervisor
          initialSiteId={siteId}
          apiUrl={publicApiUrl()}
          mapTileUrl={process.env.MAP_TILE_URL ?? null}
          mapAttribution={process.env.MAP_ATTRIBUTION ?? '© OpenStreetMap contributors'}
        />}
      </div>
    );
  } else if (isSupervisor && view === 'monitoreo') {
    panel = (
      <div className="panel-view" data-view="monitoreo">
        <LivePatrolBoard
          siteId={siteId}
          web={isWeb}
          apiUrl={publicApiUrl()}
          tileUrl={process.env.MAP_TILE_URL ?? null}
          attribution={process.env.MAP_ATTRIBUTION ?? ''}
        />
      </div>
    );
  } else if (view === 'visitas') {
    panel = <VisitsManagement key={siteId ?? "todos"} apiUrl={publicApiUrl()} initialSiteId={siteId} scopeInHeader={centralSite} />;
  } else if (view === 'informes') {
    panel = (
      <div className="panel-view" data-view="informes">
        <ReportsWorkspace key={[siteId, query.desde, query.hasta, query.estado, query.diaOperativo].join('/')}
          apiUrl={publicApiUrl()} initialSiteId={siteId} scopeInHeader={isSupervisor}
          initialFrom={firstParameter(query.desde)} initialTo={firstParameter(query.hasta)}
          initialStatus={firstParameter(query.estado)} operationalDay={firstParameter(query.diaOperativo) === 'true'} />
        <details className="management-card">
          <summary>Estadísticas y tendencias del período</summary>
          <StatsCharts role={panelRole} searchParams={query} />
        </details>
      </div>
    );
  } else if (isSupervisor && view === 'personas') {
    panel = <div className="panel-view">
      <GuardJourneys apiUrl={publicApiUrl()} siteId={selectedSiteId} />
      <GuardPersonnel canCreate apiUrl={publicApiUrl()} centralSite={centralSite} siteId={selectedSiteId} />
    </div>;
  } else if (view === 'correos') {
    panel=<div className="panel-view">{centralSite && !siteId ? chooseSite : <ReportRecipients apiUrl={publicApiUrl()} initialSiteId={isSupervisor ? siteId : undefined}/>}</div>;
  } else if (!isSupervisor && view === 'personas') {
    panel = (
      <div className="panel-view" data-view="personas">
        {workspace && !workspace.isRoot && <section className="management-card">
          <h2>Equipo de {workspace.rootName}</h2>
          <p className="form-note">Asigna guardias desde el detalle de cada instalación.</p>
          <ContractorHome scope={workspace} apiUrl={publicApiUrl()} view="personas" label="Abrir guardias y acceso de mi cuenta" />
        </section>}
        <AdminManagement
          sharedTeam={workspace?.managedClient}
          users={users}
          sites={sites}
          authPolicy={authPolicy}
          securityEvents={securityEvents}
          quota={quota}
          apiUrl={publicApiUrl()}
        />
      </div>
    );
  } else if (!isSupervisor && view === 'recintos') {
    panel = (
      <div className="panel-view" data-view="recintos">
        {!workspace && <CompanyCardSettings apiUrl={publicApiUrl()} role="admin" />}
        {workspace && !workspace.isRoot && <Link className="secondary-button" href="/app/admin?vista=clientes"
          prefetch={false}>Volver a clientes</Link>}
        <SiteManagement
          focusId={siteId}
          workspace={workspace}
          clients={directory?.clients}
          sites={sites}
          apiUrl={publicApiUrl()}
          mapTileUrl={process.env.MAP_TILE_URL ?? null}
          mapAttribution={process.env.MAP_ATTRIBUTION ?? '© OpenStreetMap contributors'}
        />
      </div>
    );
  } else if (!isSupervisor && view === 'reglas') {
    const advanced = firstParameter(query.seccion) === 'avanzada';
    panel = (
      <div className="panel-view" data-view="reglas">
        <nav className={contractorStyles.settingsNav} aria-label="Secciones de configuración">
          <Link href="?vista=reglas" className={advanced ? 'secondary-button' : 'primary-button'}
            prefetch={false} aria-current={advanced ? undefined : 'page'}>Configuración habitual</Link>
          <Link href="?vista=reglas&amp;seccion=avanzada" className={advanced ? 'primary-button' : 'secondary-button'}
            prefetch={false} aria-current={advanced ? 'page' : undefined}>Reglas avanzadas</Link>
        </nav>
        {!advanced ? <FuncionesConfiguracion apiUrl={publicApiUrl()} /> : <ReglasConfiguracion apiUrl={publicApiUrl()} />}
        {advanced && workspace?.legacyAccess && <details className="management-card">
          <summary>Acceso anterior de la empresa</summary>
          <CompanyCardSettings apiUrl={publicApiUrl()} role="admin" />
        </details>}
      </div>
    );
  } else if (!isSupervisor && view === 'marca') {
    panel = (
      <div className="panel-view" data-view="marca">
        <MarcaConfiguracion apiUrl={publicApiUrl()} />
      </div>
    );
  } else if (!isSupervisor && view === 'envios') {
    panel = (
      <div className="panel-view" data-view="envios">
        <div className="row-actions">
          <Link className="secondary-button" href="/app/admin?vista=correos">Configurar destinatarios y resúmenes</Link>
        </div>
        <EnviosPanel
          searchParams={query}
          recintos={sites}
          rondas={overview?.patrols ?? []}
        />
      </div>
    );
  } else if (!isSupervisor && view === 'facturacion') {
    panel = workspace?.managedClient ? <section className="management-card">
      <h2>Facturación de {workspace.rootName}</h2>
      <ContractorHome scope={workspace} apiUrl={publicApiUrl()} view="facturacion" label="Abrir facturación de mi cuenta" />
    </section> : <BillingPanel apiUrl={publicApiUrl()} />;
  } else if (!isSupervisor && view === 'cumplimiento') {
    panel = <div className="panel-view" data-view="cumplimiento"><ConsentimientoAdmin apiUrl={publicApiUrl()} /></div>;
  } else if (!isSupervisor && view === 'diagnostico') {
    panel = (
      <div className="panel-view" data-view="diagnostico">
        <CrashReportsSummary apiUrl={publicApiUrl()} />
      </div>
    );
  } else if (view === 'guia') {
    panel = <StaffGuide supervisor={isSupervisor} contractor={Boolean(workspace)} siteId={selectedSiteId} />;
  } else if (view === 'ronda-patron') {
    panel = <div className="panel-view" data-view="ronda-patron"><ReferencePatrol key={siteId ?? "todas"} apiUrl={publicApiUrl()} inApp={!isWeb} admin={!isSupervisor} siteId={workspace || centralSite ? siteId : undefined} /></div>;
  } else if (isSupervisor && view === 'consentimiento') {
    panel=<div className="panel-view" data-view="consentimiento"><ConsentimientoTrabajador apiUrl={publicApiUrl()} /></div>;
  } else {
    panel = <div className="panel-view" data-view="sesiones"><SessionManagement sessions={sessions} apiUrl={publicApiUrl()} /></div>;
  }

  return (
    <DashboardShell
      role={content.role}
      title={copy.title}
      subtitle={copy.subtitle}
      marca={marca}
      activeView={view}
      siteId={isSupervisor ? siteId : undefined}
      overviewScope={centralSite ? overviewScope : undefined}
      contractorWorkspace={workspace}
    >
      {/* La app solicita el aviso antes de operar en terreno. */}
      {isSupervisor && !isWeb && view !== 'consentimiento' ? (
        <ConsentimientoTrabajador apiUrl={publicApiUrl()}>{panel}</ConsentimientoTrabajador>
      ) : (
        panel
      )}
    </DashboardShell>
  );
}

function resolveGuardView(value: string | undefined): 'turno' | 'puntos' | 'sesiones' | 'novedades' {
  return value === 'puntos' || value === 'sesiones' || value === 'novedades' ? value : 'turno';
}

function firstParameter(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function publicApiUrl() {
  return process.env.NEXT_PUBLIC_API_URL ?? '/api';
}

async function loadVisitsContext(): Promise<VisitsContext | null | undefined> {
  const cookieStore = await cookies();
  const token = cookieStore.get('sentrycore_access');
  if (!token) return null;
  try {
    const response = await fetch(`${process.env.API_INTERNAL_URL ?? publicApiUrl()}/visits/guard/context`, { headers: { cookie: `sentrycore_access=${token.value}` }, cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (response.status >= 500 || response.status === 408 || response.status === 429) return undefined;
    return response.ok ? await response.json() as VisitsContext : null;
  } catch { return undefined; }
}

async function loadGuardHome(siteId?: string): Promise<GuardHomeData & { temporaryFailure?: boolean }> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get('sentrycore_access');
  if (!accessToken) return noAssignment();

  const internalApiUrl = process.env.API_INTERNAL_URL ?? publicApiUrl();
  try {
    const url = siteId
      ? `${internalApiUrl}/guard/home?siteId=${encodeURIComponent(siteId)}`
      : `${internalApiUrl}/guard/home`;
    const response = await fetch(url, {
      headers: { cookie: `sentrycore_access=${accessToken.value}` },
      cache: 'no-store', signal: AbortSignal.timeout(5000),
    });
    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      return {...noAssignment(), temporaryFailure:true};
    }
    if (!response.ok) return noAssignment();
    const data = (await response.json()) as GuardHomeData;
    const patrol = data.patrol;
    if (patrol && (patrol.status === 'en_curso' || patrol.status === 'pausada')) {
      await Promise.all(patrol.checkpoints.map(async punto => {
        punto.tagHashes = await Promise.all((punto.tagUids ?? []).map(uid => huellaEtiqueta(patrol.id, uid)));
      }));
    }
    return data;
  } catch {
    return {
      ...noAssignment(), temporaryFailure:true,
      message: 'No pudimos consultar tu ronda. Revisa la conexión e intenta nuevamente.',
    };
  }
}

async function loadTenantOverview(): Promise<TenantOverview | null> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get('sentrycore_access');
  if (!accessToken) return null;

  try {
    const response = await fetch(
      `${process.env.API_INTERNAL_URL ?? publicApiUrl()}/dashboard/tenant`,
      {
        headers: { cookie: `sentrycore_access=${accessToken.value}` },
        cache: 'no-store',
      },
    );
    if (!response.ok) return null;
    return (await response.json()) as TenantOverview;
  } catch {
    return null;
  }
}

async function authenticatedGet<T>(path: string, fallback: T): Promise<T> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get('sentrycore_access');
  if (!accessToken) return fallback;
  try {
    const response = await fetch(
      `${process.env.API_INTERNAL_URL ?? publicApiUrl()}${path}`,
      {
        headers: { cookie: `sentrycore_access=${accessToken.value}` },
        cache: 'no-store',
      },
    );
    if (!response.ok) return fallback;
    return (await response.json()) as T;
  } catch {
    return fallback;
  }
}

function loadPlatformTenants() {
  return authenticatedGet<PlatformTenant[]>('/platform/tenants', []);
}

function loadPlatformBilling() {
  return authenticatedGet<PlatformBilling[]>('/platform/tenants/billing/current', []);
}

function loadAdminUsers() {
  return authenticatedGet<TenantUser[]>('/admin/users', []);
}

function loadAdminSites() {
  return authenticatedGet<TenantSite[]>('/admin/sites', []);
}

function loadRouteEditorSites() {
  return authenticatedGet<RouteEditorSite[]>('/supervisor/route-editor/sites', []);
}

function loadSessions() {
  return authenticatedGet<UserSession[]>('/auth/sessions', []);
}

function loadAuthPolicy() {
  return authenticatedGet<AuthPolicy>('/admin/security/policy', defaultAuthPolicy());
}

function loadSecurityEvents() {
  return authenticatedGet<SecurityEvent[]>('/admin/security/events', []);
}

function loadTenantQuota() {
  return authenticatedGet<TenantQuota | null>('/admin/quota', null);
}

function defaultAuthPolicy(): AuthPolicy {
  return {
    maxFailedAttempts: 5,
    windowSeconds: 900,
    baseLockSeconds: 300,
    maxLockSeconds: 3600,
  };
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat('es-CL', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'America/Santiago',
  }).format(new Date(value));
}

function statusLabel(status: string) {
  const labels: Record<string, string> = {
    pendiente: 'Pendiente',
    en_curso: 'En curso',
    completada: 'Completada',
    incompleta: 'Incompleta',
    vencida: 'Vencida',
  };
  return labels[status] ?? 'Sin estado';
}

function noAssignment(): GuardHomeData {
  return {
    hasAssignment: false,
    message: 'Inicia sesión como guardia para consultar una asignación real.',
    synchronization: { pendingItems: 0 },
  };
}
