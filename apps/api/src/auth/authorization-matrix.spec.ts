import { GuardRegistrationController } from '../admin/guard-registration.controller';
import { OperationsController } from '../operations/operations.controller';
import { ReferenceController } from '../reference/reference.controller';
import { FeedbackController } from '../feedback/feedback.controller';
import { METHOD_METADATA } from '@nestjs/common/constants';
import {
  hasPermission,
  ROLES,
  type Permission,
  type Role,
} from '@sentrycore/shared';

import { VisitsGuardController, VisitsManagementController } from '../visits/visits.controller';
import { AdminController } from '../admin/admin.controller';
import { HorarioHabilController } from '../admin/horario-habil.controller';
import { PuntosSupervisorController } from '../admin/puntos-supervisor.controller';
import { AuditController } from '../audit/audit.controller';
import { BrandingController } from '../branding/branding.controller';
import { ChecklistsController } from '../checklists/checklists.controller';
import { TareasTurnoController } from '../checklists/tareas-turno.controller';
import { EventsStreamController } from '../events-stream/events-stream.controller';
import { DashboardController } from '../dashboard/dashboard.controller';
import { GuardController } from '../guard/guard.controller';
import { HealthController } from '../health/health.controller';
import { EscalationController } from '../escalation/escalation.controller';
import { AlertasRondaController } from '../escalation/alertas-ronda.controller';
import { ConsentController } from '../consent/consent.controller';
import { EnvioInformeController } from '../reports/envio-informe.controller';
import { FeatureFlagsController } from '../rules/feature-flags.controller';
import { FeatureFlagsPlatformController } from '../rules/feature-flags-platform.controller';
import { GpsPolicyController } from '../geo/gps-policy.controller';
import { ConfigAuditController } from '../audit/config-audit.controller';
import { PlatformConfigAuditController } from '../audit/platform-config-audit.controller';
import { CrashReportsController } from '../observability/crash-reports.controller';
import { PlantillasCorreoController } from '../mail/plantillas-correo.controller';
import { RegistroEnviosController } from '../mail/registro-envios.controller';
import { RegistroEnviosProveedorController } from '../mail/registro-envios-proveedor.controller';
import { ExcelExportController } from '../reports/excel-export.controller';
import { EvidenceController } from '../evidence/evidence.controller';
import { PhotoServingController } from '../evidence/photo-serving.controller';
import { GeoController } from '../geo/geo.controller';
import { TrazaMetricasController } from '../geo/traza-metricas.controller';
import { PurgaRetencionController } from '../retention/purga-retencion.controller';
import { PlatformController } from '../platform/platform.controller';
import { CompanyGroupsController } from '../platform/company-groups.controller';
import { SupportAccessController } from '../platform-data/support-access.controller';
import { SKIP_TENANT_CONTEXT } from '../database/tenant-context/skip-tenant-context.decorator';
import { TenantDataController } from '../platform-data/tenant-data.controller';
import { ReportsController } from '../reports/reports.controller';
import { PlatformRulesController } from '../rules/platform-rules.controller';
import { RulesController } from '../rules/rules.controller';
import { StatsChartsController } from '../stats/stats-charts.controller';
import { PlatformOpsController } from '../platform-ops/platform-ops.controller';
import { PushController } from '../push/push.controller';
import { QrController } from '../qr/qr.controller';
import { SchedulingController } from '../scheduling/scheduling.controller';
import { SupervisorController } from '../supervisor/supervisor.controller';
import { SyncController } from '../sync/sync.controller';
import { AuthController } from './auth.controller';
import { IS_PUBLIC } from './decorators/public.decorator';
import { REQUIRED_PERMISSIONS } from './decorators/permissions.decorator';
import { REQUIRES_TENANT } from './decorators/tenant-scope.decorator';

type ControllerType = abstract new (...args: never[]) => unknown;

interface EndpointAuthorization {
  controller: ControllerType;
  handler: string;
  permissions?: readonly Permission[];
  roles: readonly Role[];
  tenant: boolean;
  public?: boolean;
}

const ALL_ROLES = [...ROLES];
const TENANT_ROLES = ['ADMIN', 'SUPERVISOR', 'GUARDIA'] as const;

/**
 * Inventario exhaustivo: un método HTTP nuevo que no se agregue aquí hace
 * fallar el test. Esta tabla, junto con ROLE_PERMISSIONS, es la fuente de
 * verdad ejecutable de rol × endpoint.
 */
const ENDPOINT_AUTHORIZATION: readonly EndpointAuthorization[] = [
  ...['directory', 'create', 'update', 'assign'].map(handler => secured(
    CompanyGroupsController, handler, ['platform:tenants:manage'], ['SUPERADMIN'],
  )),
  secured(DashboardController, 'portfolio', ['tenant:dashboard:read'], ['ADMIN', 'SUPERVISOR'], true),
  publicEndpoint(FeedbackController, 'submit'),
  ...['catalog','start','detail','samples','scan','finish','cancel','setup'].map(handler => secured(ReferenceController,handler,['reference:manage'],['ADMIN','SUPERVISOR'],true)),
  ...['context','list','register','exit','findExit','returningVisitor','lookup','lookupStatus','publicCheck'].map(handler => secured(VisitsGuardController,handler,['visitors:register'],['GUARDIA'],true)),
  ...['context','list','listAll','history','searchHistory'].map(handler => secured(VisitsManagementController,handler,['visitors:read'],['ADMIN','SUPERVISOR'],true)),
  publicEndpoint(AuthController, 'login'),
  publicEndpoint(AuthController, 'nfcLogin'),
  publicEndpoint(AuthController, 'companyCard'),
  publicEndpoint(AuthController, 'companyCode'),
  ...['companyCode','renewCompanyCode'].map(handler => secured(PlatformController,handler,['platform:tenants:manage'],['SUPERADMIN'])),
  ...['companyCode','renewCompanyCode','rememberCode'].map(handler => secured(AdminController,handler,['tenant:users:manage'],['ADMIN'],true)),
  ...['companyCode','renewCompanyCode','rememberCode'].map(handler => secured(SupervisorController,handler,['shifts:manage'],['SUPERVISOR'],true)),
  publicEndpoint(AuthController, 'companyPicker'),
  secured(AuthController, 'endGuardDay', ['patrols:execute'], ['GUARDIA']),
  publicEndpoint(AuthController, 'selectCompanyGuard'),
  secured(PlatformController, 'companyCard', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(PlatformController, 'setCompanyCard', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(GuardRegistrationController,'updateSite',['shifts:manage'],['SUPERVISOR'],true),
  secured(GuardRegistrationController,'createSite',['shifts:manage'],['SUPERVISOR'],true),
  secured(GuardRegistrationController,'deleteSite',['shifts:manage'],['SUPERVISOR'],true),
  secured(GuardRegistrationController,'create',['reports:read'],['ADMIN','SUPERVISOR'],true),
  secured(OperationsController, 'sites', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(OperationsController, 'recent', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(OperationsController, 'recipients', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(OperationsController, 'setRecipients', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(OperationsController, 'reviews', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(OperationsController, 'finishReview', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(OperationsController, 'guards', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(OperationsController, 'guard', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(OperationsController, 'archiveGuard', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(OperationsController, 'setGuard', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(AdminController, 'companyCard', ['tenant:users:manage'], ['ADMIN'], true),
  secured(AdminController, 'setCompanyCard', ['tenant:users:manage'], ['ADMIN'], true),
  secured(SupervisorController, 'companyCard', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'setCompanyCard', ['shifts:manage'], ['SUPERVISOR'], true),
  // Ingreso del guardia con codigo de empresa + seis digitos. Publico como el
  // resto de los ingresos: la credencial es el codigo, y su bloqueo va por
  // empresa + IP porque hasta que acierta no hay identidad.
  publicEndpoint(AuthController, 'codeLogin'),
  publicEndpoint(AuthController, 'logout'),
  publicEndpoint(AuthController, 'refresh'),
  publicEndpoint(AuthController, 'requestPasswordReset'),
  publicEndpoint(AuthController, 'completePasswordReset'),
  publicEndpoint(AuthController, 'completeInvitation'),
  secured(AuthController, 'issueHandoff', ['account:sessions:manage'], ALL_ROLES),
  publicEndpoint(AuthController, 'redeemHandoff'),
  secured(AuthController, 'session', ['account:sessions:manage'], ALL_ROLES),
  secured(AuthController, 'sessions', ['account:sessions:manage'], ALL_ROLES),
  secured(AuthController, 'revokeSession', ['account:sessions:manage'], ALL_ROLES),
  secured(AuthController, 'revokeAllSessions', ['account:sessions:manage'], ALL_ROLES),
  // The service and actor-bound SQL functions further restrict staff/owner scope.
  secured(AuthController, 'companies', ['account:sessions:manage'], ALL_ROLES),
  secured(AuthController, 'siteCodes', ['tenant:dashboard:read'], ['ADMIN','SUPERVISOR']),
  secured(AuthController, 'switchCompany', ['account:sessions:manage'], ALL_ROLES),
  secured(AuthController, 'supervisionDirectory', ['account:sessions:manage'], ALL_ROLES),
  secured(AuthController, 'setSupervisionAccess', ['account:sessions:manage'], ALL_ROLES),
  // Desbloquear a un guardia es una accion de supervision, no de cuenta propia.
  secured(AuthController, 'desbloquearAcceso', ['shifts:manage'], ['SUPERVISOR'], true),

  secured(AdminController, 'listUsers', ['tenant:users:manage'], ['ADMIN'], true),
  secured(AdminController, 'getQuota', ['tenant:users:manage'], ['ADMIN'], true),
  secured(AdminController, 'getAuthPolicy', ['tenant:security:manage'], ['ADMIN'], true),
  secured(AdminController, 'updateAuthPolicy', ['tenant:security:manage'], ['ADMIN'], true),
  secured(AdminController, 'securityEvents', ['tenant:security:manage'], ['ADMIN'], true),
  secured(AdminController, 'createUser', ['tenant:users:manage'], ['ADMIN'], true),
  secured(AdminController, 'updateUser', ['tenant:users:manage'], ['ADMIN'], true),
  secured(AdminController, 'setUserActive', ['tenant:users:manage'], ['ADMIN'], true),
  secured(AdminController, 'revokeUserSessions', ['tenant:users:manage'], ['ADMIN'], true),
  secured(AdminController, 'trialCompanyStatus', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'createTrialCompany', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'setClientActive', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'siteTeam', ['tenant:users:manage'], ['ADMIN'], true),
  secured(AdminController, 'assignWorkspaceGuard', ['tenant:users:manage'], ['ADMIN'], true),
  secured(AdminController, 'listSites', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'createSite', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'createContractorSite', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'updateSite', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'setSiteActive', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'deleteSite', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'listBusinessHours', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'replaceBusinessHours', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'listHolidays', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'replaceHolidays', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(HorarioHabilController, 'comprobarHorario', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(
    AdminController,
    'setSupervisorSite',
    ['tenant:users:manage', 'tenant:sites:manage'],
    ['ADMIN'],
    true,
  ),
  secured(AdminController, 'listCheckpoints', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'createCheckpoint', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'importCheckpoints', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'updateCheckpoint', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'setCheckpointPhoto', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'setCheckpointActive', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'listTags', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'registerTag', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'retireTag', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(AdminController, 'resolveTag', ['tenant:sites:manage'], ['ADMIN'], true),

  // Los puntos de control y sus etiquetas NFC, del lado del SUPERVISOR (#309),
  // con `checkpoints:manage`. Que estas filas digan ['SUPERVISOR'] y las de
  // arriba ['ADMIN'] es el diseño, no un descuido: los permisos se exigen con Y
  // logico y el ADMIN no tiene `checkpoints:manage`, asi que un solo juego de
  // rutas dejaria a uno de los dos fuera. El alcance por recinto no lo ve esta
  // tabla —lo comprueba PuntosSupervisorService contra supervisor_sites— y por
  // eso tiene sus propias pruebas.
  //
  // Lo que NO aparece aca tambien es diseño: no hay `setCheckpointPhoto` (el
  // override de foto apagaria la evidencia de un acceso critico), ni
  // `resolveTag` (es un mapa de los recintos ajenos), ni nada de recintos.
  secured(PuntosSupervisorController, 'listCheckpoints', ['checkpoints:manage'], ['SUPERVISOR'], true),
  secured(PuntosSupervisorController, 'createCheckpoint', ['checkpoints:manage'], ['SUPERVISOR'], true),
  secured(PuntosSupervisorController, 'importCheckpoints', ['checkpoints:manage'], ['SUPERVISOR'], true),
  secured(PuntosSupervisorController, 'updateCheckpoint', ['checkpoints:manage'], ['SUPERVISOR'], true),
  secured(PuntosSupervisorController, 'setCheckpointActive', ['checkpoints:manage'], ['SUPERVISOR'], true),
  secured(PuntosSupervisorController, 'listTags', ['checkpoints:manage'], ['SUPERVISOR'], true),
  secured(PuntosSupervisorController, 'registerTag', ['checkpoints:manage'], ['SUPERVISOR'], true),
  secured(PuntosSupervisorController, 'retireTag', ['checkpoints:manage'], ['SUPERVISOR'], true),

  secured(
    DashboardController,
    'tenantOverview',
    ['tenant:dashboard:read'],
    ['ADMIN', 'SUPERVISOR'],
    true,
  ),
  secured(GuardController, 'confirmRoundFlow', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'home', ['patrols:execute'], ['GUARDIA'], true),
  // Los DOS roles que abren la app en un telefono. Que aparezca SUPERVISOR aca
  // es el arreglo de #231: con `patrols:execute` recibia 403 y se quedaba sin
  // lector NFC en la pantalla de puntos.
  secured(
    GuardController,
    'enrollDeviceKey',
    ['device:signing-key:enroll'],
    ['ADMIN', 'SUPERVISOR', 'GUARDIA'],
    true,
  ),
  secured(GuardController, 'start', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'scan', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'scanGpsContext', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'listEvents', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'reportEvent', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'startShift', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'endShift', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'startVoluntaryPatrol', ['patrols:execute'], ['GUARDIA'], true),
  // El recorrido libre (#231) es del guardia, igual que la ronda voluntaria:
  // lo lanza y lo cierra el, no el supervisor.
  secured(GuardController, 'startFreeRoamPatrol', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'finishFreeRoamPatrol', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'pausePatrol', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'resumePatrol', ['patrols:execute'], ['GUARDIA'], true),
  secured(GuardController, 'finishPatrolEarly', ['patrols:execute'], ['GUARDIA'], true),

  secured(SupervisorController, 'listSites', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'listRoutes', ['routes:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'liveBoard', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'guardArrivals', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'routeEditorSites', ['routes:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'createRoute', ['routes:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'updateRoute', ['routes:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'setRouteActive', ['routes:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'createPatrol', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'listPatrols', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'listEvents', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'listShifts', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'listGuards', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'assignGuardNfcCard', ['shifts:manage'], ['SUPERVISOR'], true),
  // El codigo de ingreso lo reparte quien ya gestiona guardias: mismo permiso
  // que la tarjeta NFC, que es la otra credencial de bolsillo.
  secured(SupervisorController, 'asignarCodigoDeIngreso', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'quitarCodigoDeIngreso', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'weeklySchedule', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'createShift', ['shifts:manage'], ['SUPERVISOR'], true),
  // Retirar un turno del calendario: mismo permiso que crearlo.
  secured(SupervisorController, 'cambiarActivoTurno', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'assignShift', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'checkShiftConflict', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'reassignShift', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SupervisorController, 'onDutyNow', ['patrols:monitor'], ['SUPERVISOR'], true),

  secured(
    PlatformController,
    'list',
    ['platform:tenants:manage'],
    ['SUPERADMIN'],
  ),
  secured(
    PlatformController,
    'create',
    ['platform:tenants:manage'],
    ['SUPERADMIN'],
  ),
  secured(
    PlatformController,
    'billing',
    ['platform:metrics:read'],
    ['SUPERADMIN'],
  ),
  secured(
    PlatformController,
    'mailQueueStatus',
    ['platform:metrics:read'],
    ['SUPERADMIN'],
  ),
  secured(
    PlatformController,
    'updateStatus',
    ['platform:tenants:manage'],
    ['SUPERADMIN'],
  ),

  secured(ReportsController, 'patrolReport', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(ReportsController, 'siteSummary', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),

  secured(EvidenceController, 'uploadPhoto', ['patrols:execute'], ['GUARDIA'], true),
  secured(EvidenceController, 'listPatrolPhotos', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(EvidenceController, 'uploadEventPhoto', ['patrols:execute'], ['GUARDIA'], true),
  secured(EvidenceController, 'listEventPhotos', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(EvidenceController, 'issuePhotoLink', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(EvidenceController, 'verifyPhotoIntegrity', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  // Los bytes de la foto los autoriza la FIRMA del enlace, no la sesion: por eso
  // vive en su propio controlador, publico y fuera del @TenantScope() del resto
  // del modulo. Ver photo-links.ts.
  publicEndpoint(PhotoServingController, 'servePhoto'),

  secured(TenantDataController, 'pendingDeletions', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(TenantDataController, 'exportTenant', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(TenantDataController, 'scheduleDeletion', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(TenantDataController, 'cancelDeletion', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(TenantDataController, 'executeDeletion', ['platform:tenants:manage'], ['SUPERADMIN']),

  secured(SupportAccessController, 'active', ['platform:support:access'], ['SUPERADMIN']),
  secured(SupportAccessController, 'open', ['platform:support:access'], ['SUPERADMIN']),
  secured(SupportAccessController, 'close', ['platform:support:access'], ['SUPERADMIN']),

  secured(BrandingController, 'theme', ['account:sessions:manage'], ALL_ROLES),
  secured(BrandingController, 'replace', ['tenant:rules:manage'], ['ADMIN'], true),

  secured(AuditController, 'listAudit', ['tenant:audit:read'], ['ADMIN'], true),
  secured(AuditController, 'auditActions', ['tenant:audit:read'], ['ADMIN'], true),
  secured(PurgaRetencionController, 'resumen', ['tenant:audit:read'], ['ADMIN'], true),
  secured(AuditController, 'statsOverview', ['tenant:stats:read'], ['ADMIN'], true),
  secured(AuditController, 'statsTrend', ['tenant:stats:read'], ['ADMIN'], true),

  secured(EscalationController, 'getPolicies', ['tenant:security:manage'], ['ADMIN'], true),
  secured(EscalationController, 'replacePolicies', ['tenant:security:manage'], ['ADMIN'], true),
  secured(EscalationController, 'acknowledge', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(EscalationController, 'falseAlarm', ['patrols:execute'], ['GUARDIA'], true),

  secured(SyncController, 'push', ['patrols:execute'], ['GUARDIA'], true),
  secured(SyncController, 'status', ['patrols:execute'], ['GUARDIA'], true),

  secured(GeoController, 'appendTrack', ['patrols:execute'], ['GUARDIA'], true),
  secured(GeoController, 'patrolTrack', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(GeoController, 'grantConsent', ['account:sessions:manage'], ALL_ROLES),
  secured(GeoController, 'revokeConsent', ['account:sessions:manage'], ALL_ROLES),
  secured(GeoController, 'consentStatus', ['account:sessions:manage'], ALL_ROLES),

  secured(SchedulingController, 'schedulePatrols', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SchedulingController, 'preview', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SchedulingController, 'generate', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SchedulingController, 'listPatterns', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SchedulingController, 'replacePatterns', ['shifts:manage'], ['SUPERVISOR'], true),
  // Reglas recurrentes: mismo permiso que el resto del armado de turnos. Quien
  // programa el calendario es quien puede fijar una recurrencia.
  secured(SchedulingController, 'crearRecurrencia', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SchedulingController, 'listarRecurrencias', ['shifts:manage'], ['SUPERVISOR'], true),
  secured(SchedulingController, 'cambiarActivaRecurrencia', ['shifts:manage'], ['SUPERVISOR'], true),

  secured(PushController, 'registerDevice', ['account:sessions:manage'], ALL_ROLES),
  secured(PushController, 'unregisterDevice', ['account:sessions:manage'], ALL_ROLES),

  secured(QrController, 'issueCheckpointQr', ['tenant:sites:manage'], ['ADMIN'], true),
  secured(QrController, 'siteSheet', ['tenant:sites:manage'], ['ADMIN'], true),

  secured(PlatformOpsController, 'provision', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(PlatformOpsController, 'reponerAdmin', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(PlatformOpsController, 'platformMetrics', ['platform:metrics:read'], ['SUPERADMIN']),

  secured(EventsStreamController, 'stream', ['patrols:monitor'], ['SUPERVISOR'], true),

  secured(ChecklistsController, 'listTemplates', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(ChecklistsController, 'siteCatalog', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(ChecklistsController, 'getTemplate', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(ChecklistsController, 'createTemplate', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(ChecklistsController, 'updateTemplate', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(ChecklistsController, 'setTemplateActive', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(ChecklistsController, 'templateForPatrol', ['patrols:execute'], ['GUARDIA'], true),
  secured(ChecklistsController, 'recoveryScope', ['patrols:execute'], ['GUARDIA'], true),
  secured(ChecklistsController, 'submitResponses', ['patrols:execute'], ['GUARDIA'], true),

  // El editor de tareas del turno (#265) es del SUPERVISOR y va con
  // `checklists:manage`. Que estas filas digan ['SUPERVISOR'] y las de arriba
  // ['ADMIN'] es el diseño, no un descuido: los permisos se exigen con Y logico
  // y ADMIN no tiene `checklists:manage`, asi que un solo juego de rutas dejaria
  // a uno de los dos fuera. El alcance por recinto no lo ve esta tabla —lo
  // comprueba TareasTurnoService contra supervisor_sites— y por eso tiene sus
  // propias pruebas.
  secured(TareasTurnoController, 'catalogSites', ['checklists:manage'], ['SUPERVISOR'], true),
  secured(TareasTurnoController, 'listTemplates', ['checklists:manage'], ['SUPERVISOR'], true),
  secured(TareasTurnoController, 'createTemplate', ['checklists:manage'], ['SUPERVISOR'], true),
  secured(TareasTurnoController, 'getTemplate', ['checklists:manage'], ['SUPERVISOR'], true),
  secured(TareasTurnoController, 'updateTemplate', ['checklists:manage'], ['SUPERVISOR'], true),
  secured(TareasTurnoController, 'setTemplateActive', ['checklists:manage'], ['SUPERVISOR'], true),

  publicEndpoint(HealthController, 'health'),
  publicEndpoint(HealthController, 'ready'),
  secured(AlertasRondaController, 'listAlerts', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(AlertasRondaController, 'attendAlert', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(ConsentController, 'currentPolicy', ['account:sessions:manage'], ALL_ROLES),
  secured(ConsentController, 'policyDetail', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(ConsentController, 'policyHistory', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(ConsentController, 'publishPolicy', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(ConsentController, 'roster', ['tenant:audit:read'], ['ADMIN'], true),
  secured(ConsentController, 'offShiftAudit', ['tenant:audit:read'], ['ADMIN'], true),
  secured(EnvioInformeController, 'estadoEnvio', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  publicEndpoint(FeatureFlagsController, 'catalog'),
  secured(FeatureFlagsController, 'overview', ['account:sessions:manage'], ALL_ROLES),
  secured(FeatureFlagsController, 'adminView', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(FeatureFlagsController, 'updateAdminPreferences', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(FeatureFlagsPlatformController, 'updateTenantQr', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(FeatureFlagsPlatformController, 'plans', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(FeatureFlagsPlatformController, 'updatePlan', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(
    FeatureFlagsPlatformController,
    'tenantFeatures',
    ['platform:tenants:manage'],
    ['SUPERADMIN'],
  ),
  secured(
    FeatureFlagsPlatformController,
    'updateTenantFeatures',
    ['platform:tenants:manage'],
    ['SUPERADMIN'],
  ),
  secured(GpsPolicyController, 'policy', ['patrols:execute'], ['GUARDIA'], true),
  secured(GpsPolicyController, 'gpsCheck', ['patrols:execute'], ['GUARDIA'], true),
  secured(GpsPolicyController, 'reportPermission', ['patrols:execute'], ['GUARDIA'], true),
  secured(GpsPolicyController, 'patrolBattery', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(GpsPolicyController, 'siteGpsCoverage', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(TrazaMetricasController, 'patrolTrackSummary', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(TrazaMetricasController, 'siteTrackDaily', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(SyncController, 'clock', ['patrols:execute'], ['GUARDIA'], true),
  secured(SyncController, 'lateScans', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(SyncController, 'reviewLateScan', ['patrols:monitor'], ['SUPERVISOR'], true),
  secured(GuardController, 'eventAcknowledgement', ['patrols:execute'], ['GUARDIA'], true),
  secured(ConfigAuditController, 'history', ['tenant:audit:read'], ['ADMIN'], true),
  secured(ConfigAuditController, 'parameters', ['tenant:audit:read'], ['ADMIN'], true),
  secured(
    PlatformConfigAuditController,
    'platformHistory',
    ['platform:tenants:manage'],
    ['SUPERADMIN'],
  ),
  secured(
    PlatformConfigAuditController,
    'tenantHistory',
    ['platform:tenants:manage'],
    ['SUPERADMIN'],
  ),
  secured(CrashReportsController, 'reportarFalla', ['account:sessions:manage'], ALL_ROLES),
  secured(CrashReportsController, 'resumen', ['tenant:audit:read'], ['ADMIN'], true),
  secured(PlantillasCorreoController, 'verRemitente', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(PlantillasCorreoController, 'guardarRemitente', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(PlantillasCorreoController, 'vistaPrevia', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(RegistroEnviosController, 'listar', ['tenant:audit:read'], ['ADMIN'], true),
  secured(RegistroEnviosController, 'porRonda', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  // El proveedor de correo avisa el estado de entrega por webhook: no trae sesion
  // y se autentica con la firma del propio proveedor, no con un rol.
  publicEndpoint(RegistroEnviosProveedorController, 'estadoEntrega'),
  secured(ExcelExportController, 'exportarExcel', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  publicEndpoint(RulesController, 'defaults'),
  publicEndpoint(RulesController, 'catalog'),
  secured(RulesController, 'effective', ['account:sessions:manage'], ALL_ROLES),
  secured(RulesController, 'siteRules', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(RulesController, 'updateSiteRules', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(RulesController, 'checkpointRules', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(RulesController, 'updateCheckpointRules', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(PlatformRulesController, 'platformRules', ['platform:tenants:manage'], ['SUPERADMIN']),
  secured(
    PlatformRulesController,
    'updatePlatformRules',
    ['platform:tenants:manage'],
    ['SUPERADMIN'],
  ),
  secured(StatsChartsController, 'complianceBySite', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(StatsChartsController, 'evolution', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(StatsChartsController, 'missedCheckpoints', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(StatsChartsController, 'guardRanking', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(StatsChartsController, 'complianceByRoute', ['reports:read'], ['ADMIN', 'SUPERVISOR'], true),
  secured(RulesController, 'tenantRules', ['tenant:rules:manage'], ['ADMIN'], true),
  secured(RulesController, 'updateTenantRules', ['tenant:rules:manage'], ['ADMIN'], true),
] as const;

const CONTROLLERS = [
  GuardRegistrationController,
  OperationsController,
  FeedbackController,
  ReferenceController,
  VisitsGuardController,
  VisitsManagementController,
  AuthController,
  AdminController,
  HorarioHabilController,
  PuntosSupervisorController,
  DashboardController,
  GuardController,
  PlatformController,
  CompanyGroupsController,
  HealthController,
  RulesController,
  PlatformRulesController,
  StatsChartsController,
  SupervisorController,
  ReportsController,
  EvidenceController,
  ConfigAuditController,
  PlatformConfigAuditController,
  CrashReportsController,
  PlantillasCorreoController,
  RegistroEnviosController,
  RegistroEnviosProveedorController,
  ExcelExportController,
  AlertasRondaController,
  ConsentController,
  EnvioInformeController,
  FeatureFlagsController,
  FeatureFlagsPlatformController,
  GpsPolicyController,
  TrazaMetricasController,
  PhotoServingController,
  TenantDataController,
  SupportAccessController,
  AuditController,
  PurgaRetencionController,
  BrandingController,
  ChecklistsController,
  TareasTurnoController,
  EventsStreamController,
  SchedulingController,
  QrController,
  PushController,
  PlatformOpsController,
  EscalationController,
  SyncController,
  GeoController,
] as const;

describe('matriz de autorización de endpoints', () => {
  it('incluye todos los métodos HTTP, sin endpoints implícitos', () => {
    const discovered = CONTROLLERS.flatMap((controller) =>
      Object.getOwnPropertyNames(controller.prototype)
        .filter((handler) => handler !== 'constructor')
        .filter((handler) => {
          const method = controller.prototype[handler as keyof typeof controller.prototype];
          return typeof method === 'function' && Reflect.hasMetadata(METHOD_METADATA, method);
        })
        .map((handler) => endpointKey(controller, handler)),
    ).sort();
    const declared = ENDPOINT_AUTHORIZATION.map(({ controller, handler }) =>
      endpointKey(controller, handler),
    ).sort();

    expect(declared).toEqual(discovered);
  });

  it.each(ENDPOINT_AUTHORIZATION)(
    '$controller.name.$handler declara exactamente su política',
    ({ controller, handler, permissions, roles, tenant, public: isPublic }) => {
      const method = controller.prototype[handler as keyof typeof controller.prototype];
      const targets = [method, controller];
      const actualPublic = overriddenMetadata<boolean>(IS_PUBLIC, targets) ?? false;
      const actualPermissions =
        overriddenMetadata<Permission[]>(REQUIRED_PERMISSIONS, targets) ?? [];
      const actualTenant = overriddenMetadata<boolean>(REQUIRES_TENANT, targets) ?? false;
      const allowedRoles = ROLES.filter((role) =>
        actualPermissions.every((permission) => hasPermission(role, permission)),
      );

      expect(actualPublic).toBe(isPublic ?? false);
      expect(actualPermissions).toEqual(permissions ?? []);
      expect(actualTenant).toBe(tenant);
      expect(isPublic ? ALL_ROLES : allowedRoles).toEqual(roles);
      if (!isPublic) expect(actualPermissions.length).toBeGreaterThan(0);
    },
  );

  it('un endpoint SOLO de SUPERADMIN no puede exigir contexto de empresa', () => {
    /*
     * El SUPERADMIN no tiene tenant: si el interceptor global le exige uno, el
     * endpoint responde 401 al UNICO rol que puede usarlo. Le paso exactamente
     * eso al acceso de soporte auditado (#109): construido, desplegado y
     * alcanzable por nadie, hasta que alguien intento usarlo de verdad.
     *
     * La prueba mira la METADATA del decorador, no la lista declarada: lo que
     * se olvida al escribir un controlador nuevo es el decorador.
     */
    const soloSuperadmin = ENDPOINT_AUTHORIZATION.filter(
      ({ roles, public: isPublic }) => !isPublic && roles.length === 1 && roles[0] === 'SUPERADMIN',
    );
    expect(soloSuperadmin.length).toBeGreaterThan(5);

    const sinSalida = soloSuperadmin
      .filter(({ controller, handler }) => {
        const method = controller.prototype[handler as keyof typeof controller.prototype];
        return overriddenMetadata<boolean>(SKIP_TENANT_CONTEXT, [method, controller]) !== true;
      })
      .map(({ controller, handler }) => endpointKey(controller, handler));

    expect(sinSalida).toEqual([]);
  });

  it('mantiene a SUPERADMIN fuera del contexto tenant y al resto dentro', () => {
    expect(TENANT_ROLES).not.toContain('SUPERADMIN');
    for (const endpoint of ENDPOINT_AUTHORIZATION.filter(({ tenant }) => tenant)) {
      expect(endpoint.roles.every((role) => TENANT_ROLES.includes(role as never))).toBe(true);
    }
  });
});

function publicEndpoint(
  controller: ControllerType,
  handler: string,
): EndpointAuthorization {
  return { controller, handler, roles: ALL_ROLES, tenant: false, public: true };
}

function secured(
  controller: ControllerType,
  handler: string,
  permissions: readonly Permission[],
  roles: readonly Role[],
  tenant = false,
): EndpointAuthorization {
  return { controller, handler, permissions, roles, tenant };
}

function endpointKey(controller: ControllerType, handler: string): string {
  return `${controller.name}.${handler}`;
}

function overriddenMetadata<T>(key: string, targets: readonly unknown[]): T | undefined {
  for (const target of targets) {
    const value = Reflect.getMetadata(key, target as object) as T | undefined;
    if (value !== undefined) return value;
  }
  return undefined;
}
