import type { CreateTrialCompanyDto } from './dto/create-trial-company.dto';
import { rememberCompanyCode } from '../auth/company-code-display';
import { GuardQuotaService } from '../operations/guard-quota.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  formatQuotaExceededMessage,
  resolvePlanQuota,
} from '@sentrycore/shared';
import { argon2id, hash } from 'argon2';
import { randomBytes, randomUUID } from 'node:crypto';
import { QueryFailedError } from 'typeorm';

import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { readCompanyCard, writeCompanyCard } from '../auth/company-card-management';
import { companyCodeLookup, companyCodeStatus, newSiteAccessCode, renewCompanyCode } from '../auth/company-code';
import { createAuthActionToken } from '../auth/auth-action-token';
import { MailService } from '../auth/mail.service';
import { filasDe } from '../consent/sql-result';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';
import type { CreateCheckpointDto } from './dto/create-checkpoint.dto';
import type { CreateContractorSiteDto, CreateSiteDto } from './dto/create-site.dto';
import type { CreateTenantUserDto, UpdateTenantUserDto } from './dto/create-tenant-user.dto';

import type { ImportCheckpointRowDto } from './dto/import-checkpoints.dto';
import type { RegisterTagDto } from './dto/register-tag.dto';
import type { SiteBusinessHourDto, SiteHolidayDto } from './dto/site-calendar.dto';
import type { UpdateAuthPolicyDto } from './dto/update-auth-policy.dto';
import type { UpdateCheckpointDto } from './dto/update-checkpoint.dto';
import type { UpdateSiteDto } from './dto/update-site.dto';
import { normalizarUidDeEtiqueta, normalizarUidNfc, uidNfcValido } from './uid-nfc';

interface UserRow {
  id: string;
  email: string | null;
  username: string | null;
  given_name: string;
  family_name: string;
  nfc_card_uid?: string | null;
  role_key: 'ADMIN' | 'SUPERVISOR' | 'GUARDIA';
  is_active: boolean;
  site_ids: string[];
  workspace_shared: boolean;
}

interface SiteRow {
  id: string;
  branch_name: string;
  name: string;
  address: string;
  latitude: string | null;
  longitude: string | null;
  timezone: string;
  is_active: boolean;
  checkpoint_count: number;
  supervisor_count: number;
}

interface CheckpointRow {
  id: string;
  site_id: string;
  name: string;
  description: string | null;
  suggested_order: number;
  kind: 'normal' | 'acceso_critico';
  latitude: string | null;
  longitude: string | null;
  requires_photo: boolean | null;
  instructions: string | null;
  is_active: boolean;
}

interface TagRow {
  id: string;
  checkpoint_id: string;
  tech: 'nfc' | 'qr';
  uid: string;
  is_active: boolean;
  installed_at: string;
  replaced_at: string | null;
}

/** Un punto con el nombre de su recinto: lo que necesita el resumen de auditoria. */
export interface PuntoUbicado {
  id: string;
  name: string;
  site_id: string;
  site_name: string;
}

/**
 * Quien pide una escritura de terreno, y con que alcance (#309).
 *
 * `actorId` sale SIEMPRE de `request.user.sub` —el token—, nunca del cuerpo ni
 * de la URL, y es lo que queda en `audit_log`.
 *
 * `supervisorId` es opcional y solo lo manda el camino del SUPERVISOR: ata la
 * sentencia de escritura a `supervisor_sites`. El camino del ADMIN no lo manda
 * y opera sobre el tenant entero, que es lo que corresponde a ese rol.
 */
export interface ContextoEscritura {
  readonly actorId: string;
  readonly supervisorId?: string;
}

/**
 * El guardia de alcance, PEGADO a la sentencia que escribe (#309).
 *
 * No reemplaza al pre-chequeo (`ensureAssignedSite`): ese existe para elegir el
 * codigo HTTP —404 si el punto no existe, 403 si existe y no es suyo— y este
 * existe para que entre comprobar y escribir no quede una ventana, y para que
 * un llamador futuro que se saltee el pre-chequeo falle CERRADO en vez de
 * escribir. Si alguien "simplifica" quitando uno de los dos, quita justo el que
 * no era decorativo.
 *
 * `columnaSitio` es un literal del propio codigo (`checkpoints.site_id`), nunca
 * entrada del usuario: los valores siempre van como parametro ligado.
 */
function alcanceDelSupervisor(
  supervisorId: string | undefined,
  columnaSitio: string,
  indice: number,
): { sql: string; params: string[] } {
  if (!supervisorId) return { sql: '', params: [] };
  return {
    sql: ` AND EXISTS (SELECT 1 FROM supervisor_sites ss
            WHERE ss.site_id = ${columnaSitio} AND ss.supervisor_id = $${indice})`,
    params: [supervisorId],
  };
}

/**
 * Cero filas despues de una escritura acotada: si el alcance estaba puesto es
 * 403 (existia cuando se comprobo y dejo de ser suyo), si no es 404.
 */
function faltaLaFila(contexto: ContextoEscritura | undefined, queNoEsta: string): Error {
  return contexto?.supervisorId
    ? new ForbiddenException('No tienes este recinto asignado')
    : new NotFoundException(queNoEsta);
}

/*
 * POR QUE LLEVAN `::text` Y `::boolean` EXPLICITOS, que parecen ruido:
 *
 * Un parametro ligado que solo aparece dentro de `IS NOT NULL` o como
 * condicion de un `CASE` no le da a PostgreSQL de donde deducir su tipo, y el
 * servidor responde `42P08 could not determine data type of parameter`. La
 * sentencia es valida escrita con literales —en `psql` pasa sin quejarse— y
 * revienta solo por el protocolo extendido, que es justamente el que usa la
 * aplicacion. Asignar una tarjeta NFC dio 500 en produccion por esto.
 *
 * Van como constante, y no dentro del metodo, porque
 * `parametros-tipados.integration.spec.ts` ejecuta ESTA MISMA cadena contra
 * PostgreSQL de verdad. Un mock no puede ver este error.
 */
export const SQL_ASIGNAR_TARJETA_NFC_ADMIN =
  `UPDATE users SET nfc_card_uid = $2::text, nfc_card_assigned_at = CASE WHEN $2::text IS NOT NULL THEN now() ELSE NULL END WHERE id = $1`;

@Injectable()
export class AdminService {
  companyCard() { return readCompanyCard(this.tenantContext.manager); }
  companyCode() { return companyCodeStatus(this.tenantContext.manager); }
  rememberCode(code: string) { return rememberCompanyCode(this.tenantContext.manager, code, companyCodeLookup(code)); }
  renewCompanyCode() { return renewCompanyCode(this.tenantContext.manager); }
  setCompanyCard(cardUid: string) { return writeCompanyCard(this.tenantContext.manager, cardUid); }
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly auth: AuthService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly quotaLimits:GuardQuotaService,
  ) {}

  async listUsers() {
    const rows = await this.tenantContext.manager.query<UserRow[]>(`
      SELECT
        users.id,
        users.email,
        users.username,
        users.given_name,
        users.family_name,
        users.nfc_card_uid,
        memberships.role_key,
        memberships.workspace_shared,
        users.is_active,
        COALESCE(
          array_agg(DISTINCT supervisor_sites.site_id)
            FILTER (WHERE supervisor_sites.site_id IS NOT NULL),
          array_agg(DISTINCT guard_sites.site_id)
            FILTER (WHERE guard_sites.site_id IS NOT NULL),
          ARRAY[]::uuid[]
        ) AS site_ids
      FROM memberships
      JOIN users ON users.id = memberships.user_id
      LEFT JOIN supervisor_sites
        ON supervisor_sites.supervisor_id = users.id
       AND memberships.role_key = 'SUPERVISOR'
      LEFT JOIN guard_sites
        ON guard_sites.guard_id = users.id
       AND memberships.role_key = 'GUARDIA'
      GROUP BY users.id, memberships.role_key, memberships.workspace_shared
      ORDER BY memberships.role_key, users.given_name, users.family_name
    `);
    return rows.map((user) => ({
      id: user.id,
      email: user.email,
      username: user.username,
      givenName: user.given_name,
      familyName: user.family_name,
      nfcCardUid: user.nfc_card_uid ?? null,
      role: user.role_key,
      isActive: user.is_active,
      siteIds: user.site_ids,
      ...(user.workspace_shared ? { sharedTeam: true } : {}),
    }));
  }

  async getAuthPolicy() {
    const rows = await this.tenantContext.manager.query<Array<{
      max_failed_attempts: number;
      window_seconds: number;
      base_lock_seconds: number;
      max_lock_seconds: number;
    }>>(`
      SELECT max_failed_attempts, window_seconds, base_lock_seconds, max_lock_seconds
      FROM tenant_auth_policies
      WHERE tenant_id = app_tenant_id()
    `);
    const policy = rows[0];
    return {
      maxFailedAttempts: policy?.max_failed_attempts ?? 5,
      windowSeconds: policy?.window_seconds ?? 900,
      baseLockSeconds: policy?.base_lock_seconds ?? 300,
      maxLockSeconds: policy?.max_lock_seconds ?? 3600,
    };
  }

  async updateAuthPolicy(input: UpdateAuthPolicyDto) {
    if (input.maxLockSeconds < input.baseLockSeconds) {
      throw new BadRequestException('El bloqueo máximo no puede ser menor al inicial');
    }
    await this.tenantContext.manager.query(
      `INSERT INTO tenant_auth_policies (
        tenant_id, max_failed_attempts, window_seconds,
        base_lock_seconds, max_lock_seconds
      ) VALUES (app_tenant_id(), $1, $2, $3, $4)
      ON CONFLICT (tenant_id) DO UPDATE SET
        max_failed_attempts = EXCLUDED.max_failed_attempts,
        window_seconds = EXCLUDED.window_seconds,
        base_lock_seconds = EXCLUDED.base_lock_seconds,
        max_lock_seconds = EXCLUDED.max_lock_seconds,
        updated_at = now()`,
      [
        input.maxFailedAttempts,
        input.windowSeconds,
        input.baseLockSeconds,
        input.maxLockSeconds,
      ],
    );
    return this.getAuthPolicy();
  }

  async listSecurityEvents() {
    const rows = await this.tenantContext.manager.query<Array<{
      id: string;
      event_type: string;
      created_at: Date;
    }>>(`
      SELECT id, event_type, created_at
      FROM security_events
      ORDER BY created_at DESC
      LIMIT 50
    `);
    return rows.map((event) => ({
      id: event.id,
      type: event.event_type,
      createdAt: event.created_at,
    }));
  }

  async getTenantQuota() {
    const rows = await this.tenantContext.manager.query<Array<{
      plan_key: string | null;
      plan_name: string | null;
      user_limit: number | null;
      active_guards: string | number;
    }>>(`
      SELECT
        tenant.plan_key,
        plan.name AS plan_name,
        plan.user_limit,
        (
          SELECT count(*)::int
          FROM memberships m
          JOIN users u ON u.id = m.user_id
          WHERE m.tenant_id = tenant.id
            AND m.role_key = 'GUARDIA'
            AND u.is_active = true
        ) AS active_guards
      FROM tenants tenant
      LEFT JOIN subscription_plans plan ON plan.key = tenant.plan_key
      WHERE tenant.id = app_tenant_id()
    `);
    const row = rows[0];
    const planKey = row?.plan_key ?? 'starter';
    const planQuota = resolvePlanQuota(planKey);
    const limit = await this.quotaLimits.companyLimit(planQuota.maxActiveGuards);
    const activeGuardsCount = Number(row?.active_guards ?? 0);
    return {
      planKey,
      planName: row?.plan_name ?? planQuota.name,
      maxActiveGuards: limit,
      activeGuardsCount,
      isLimitReached: activeGuardsCount >= limit,
      isNearLimit: limit > 0 && activeGuardsCount / limit >= 0.8,
    };
  }

  async assertGuardQuotaAvailable(): Promise<void> {
    await this.quotaLimits.lock();
    const quota = await this.getTenantQuota();
    if (quota.isLimitReached) {
      const planLimit=resolvePlanQuota(quota.planKey).maxActiveGuards;
      throw new BadRequestException(quota.maxActiveGuards<planLimit?`Esta empresa alcanzó su límite configurado de ${quota.maxActiveGuards} guardias activos. El administrador puede ajustarlo en Reglas, dentro de la capacidad del plan.`:formatQuotaExceededMessage(quota.maxActiveGuards));
    }
  }

  /** Enrollment from a supervisor always creates a guard in an authorized site. */
  async createSiteGuard(input: {givenName:string;familyName:string;username:string;password:string},siteId:string){
    await this.assertGuardQuotaAvailable();
    await this.quotaLimits.site(siteId);
    const id=randomUUID(),passwordHash=await hash(input.password,{type:argon2id,memoryCost:65536,timeCost:3,parallelism:1});
    await this.tenantContext.manager.query('SELECT guard_register_in_site($1,$2,$3,$4,$5,$6)',[id,input.username,passwordHash,input.givenName,input.familyName,siteId]);
    return {id,invitationSent:false};
  }

  async createUser(input: CreateTenantUserDto) {
    const companyCodeOnly = input.role === 'GUARDIA' && !input.email && !input.username && !input.password;
    if (!companyCodeOnly && !input.email && !input.username) {
      throw new BadRequestException('Debes indicar correo o nombre de usuario');
    }
    if (!companyCodeOnly && !input.email && !input.password) {
      throw new BadRequestException('La credencial sin correo requiere una clave inicial');
    }
    if (input.role === 'GUARDIA') {
      await this.assertGuardQuotaAvailable();
    }
    const userId = randomUUID();
    const provisionalPassword = input.email || companyCodeOnly
      ? randomBytes(32).toString('base64url')
      : input.password!;
    const passwordHash = await hash(provisionalPassword, {
      type: argon2id,
      memoryCost: 65_536,
      timeCost: 3,
      parallelism: 1,
    });

    try {
      await this.tenantContext.manager.query(
        `SELECT admin_create_tenant_user($1, $2, $3, $4, $5, $6, $7)`,
        [
          userId,
          input.email?.toLowerCase() ?? null,
          companyCodeOnly ? `guard.${userId}` : input.username?.toLowerCase() ?? null,
          passwordHash,
          input.givenName,
          input.familyName,
          input.role,
        ],
      );
    } catch (error) {
      if (error instanceof QueryFailedError && error.driverError?.code === '23505') {
        throw new ConflictException('El correo o nombre de usuario ya está registrado');
      }
      throw error;
    }
    if (input.nfcCardUid) {
      const normalizedUid = normalizarUidNfc(input.nfcCardUid);
      try {
        await this.tenantContext.manager.query(
          `UPDATE users SET nfc_card_uid = $2, nfc_card_assigned_at = now() WHERE id = $1`,
          [userId, normalizedUid],
        );
      } catch (error) {
        if (error instanceof QueryFailedError && error.driverError?.code === '23505') {
          throw new ConflictException('La tarjeta NFC ya está asignada a otro usuario');
        }
        throw error;
      }
    }
    if (input.email) {
      const invitation = createAuthActionToken(24 * 60 * 60 * 1000);
      await this.tenantContext.manager.query(
        `SELECT issue_auth_action_token(
          $1, app_tenant_id(), 'invitation', $2, $3
        )`,
        [userId, invitation.tokenHash, invitation.expiresAt],
      );
      try {
        const tenantRows = await this.tenantContext.manager.query<Array<{ tenant_id: string }>>(
          `SELECT app_tenant_id() AS tenant_id`,
        );
        const tenantId = tenantRows[0]?.tenant_id;
        if (!tenantId) throw new Error('No existe tenant en el contexto actual');
        await this.mail.invitation(
          input.email.toLowerCase(),
          invitation.token,
          tenantId,
          `invitation:${invitation.tokenHash}`,
        );
      } catch {
        throw new ServiceUnavailableException(
          'No fue posible enviar la invitación. Inténtalo nuevamente.',
        );
      }
      return { id: userId, invitationSent: true };
    }
    return { id: userId, invitationSent: false };
  }

  async setUserActive(userId: string, isActive: boolean) {
    if (isActive) {
      const user = await this.tenantContext.manager.query<Array<{
        is_active: boolean;
        role_key: string;
      }>>(
        `SELECT users.is_active, memberships.role_key
         FROM users
         JOIN memberships ON memberships.user_id = users.id
         WHERE users.id = $1
           AND memberships.tenant_id = app_tenant_id() AND NOT memberships.workspace_shared`,
        [userId],
      );
      if (user[0] && !user[0].is_active && user[0].role_key === 'GUARDIA') {
        await this.assertGuardQuotaAvailable();
        await this.quotaLimits.activation(userId);
      }
    }

    /*
     * `filasDe` porque un UPDATE pelado devuelve [filas, rowCount] y no filas:
     * leido como arreglo mide 2 pase lo que pase, asi que el 404 de abajo no se
     * lanzaba nunca y desactivar al ADMIN del tenant —o a un id inventado—
     * respondia 200. Vale para todos los UPDATE/DELETE ... RETURNING de este
     * archivo.
     */
    const result = filasDe<{ id: string }>(
      await this.tenantContext.manager.query(
        `UPDATE users
         SET is_active = $2, updated_at = now()
         WHERE id = $1
           AND EXISTS (
             SELECT 1 FROM memberships
             WHERE memberships.user_id = users.id
               AND memberships.role_key IN ('SUPERVISOR', 'GUARDIA')
               AND NOT memberships.workspace_shared
           )
         RETURNING id`,
        [userId, isActive],
      ),
    );
    if (!result.length) throw new NotFoundException('Usuario administrable no encontrado');
    const revokedSessions = isActive ? 0 : await this.auth.revokeAllSessions(userId);
    return { id: userId, isActive, revokedSessions };
  }

  async updateUser(userId: string, input: UpdateTenantUserDto) {
    const current = await this.tenantContext.manager.query<Array<{
      id: string;
      role_key: 'SUPERVISOR' | 'GUARDIA';
      is_active: boolean;
    }>>(
      `SELECT users.id, memberships.role_key, users.is_active
       FROM users
       JOIN memberships ON memberships.user_id = users.id
       WHERE users.id = $1
         AND memberships.role_key IN ('SUPERVISOR', 'GUARDIA')
         AND NOT memberships.workspace_shared`,
      [userId],
    );
    const user = current[0];
    if (!user) throw new NotFoundException('Usuario administrable no encontrado');

    const roleChanged = user.role_key !== input.role;
    if (roleChanged && input.role === 'GUARDIA' && user.is_active) {
      await this.assertGuardQuotaAvailable();
    }
    let removedSiteAssignments = 0;
    if (roleChanged && input.role === 'GUARDIA') {
      // La asignacion referencia la membresia SUPERVISOR. Se retira antes de
      // cambiar el rol para no dejar recintos asignados a un guardia.
      const removed = await this.tenantContext.manager.query<Array<{ removed: number }>>(
        `WITH deleted AS (
           DELETE FROM supervisor_sites WHERE supervisor_id = $1 RETURNING 1
         )
         SELECT count(*)::int AS removed FROM deleted`,
        [userId],
      );
      removedSiteAssignments = Number(removed[0]?.removed ?? 0);
    }
    if (roleChanged) {
      await this.tenantContext.manager.query(
        `UPDATE memberships SET role_key = $2 WHERE user_id = $1`,
        [userId, input.role],
      );
    }

    if (input.nfcCardUid !== undefined) {
      const normalizedUid = input.nfcCardUid ? normalizarUidNfc(input.nfcCardUid) : null;
      try {
        await this.tenantContext.manager.query(
          SQL_ASIGNAR_TARJETA_NFC_ADMIN,
          [userId, normalizedUid],
        );
      } catch (error) {
        if (error instanceof QueryFailedError && error.driverError?.code === '23505') {
          throw new ConflictException('La tarjeta NFC ya está asignada a otro usuario');
        }
        throw error;
      }
    }

    const updated = await this.tenantContext.manager.query<Array<{
      id: string;
      given_name: string;
      family_name: string;
    }>>(
      `WITH changed AS (
         UPDATE users
         SET given_name = $2, family_name = $3, updated_at = now()
         WHERE id = $1
         RETURNING id, given_name, family_name
       )
       SELECT id, given_name, family_name FROM changed`,
      [userId, input.givenName.trim(), input.familyName.trim()],
    );
    if (!updated.length) throw new NotFoundException('Usuario administrable no encontrado');

    const revokedSessions = roleChanged ? await this.auth.revokeAllSessions(userId) : 0;
    return {
      id: userId,
      givenName: updated[0]!.given_name,
      familyName: updated[0]!.family_name,
      role: input.role,
      revokedSessions,
      removedSiteAssignments,
    };
  }

  async revokeUserSessions(userId: string) {
    const rows = await this.tenantContext.manager.query<Array<{ id: string }>>(
      `SELECT users.id
       FROM users
       JOIN memberships ON memberships.user_id = users.id
       WHERE users.id = $1
         AND memberships.role_key IN ('SUPERVISOR', 'GUARDIA')
         AND NOT memberships.workspace_shared`,
      [userId],
    );
    if (!rows.length) throw new NotFoundException('Usuario administrable no encontrado');
    return { userId, revokedSessions: await this.auth.revokeAllSessions(userId) };
  }

  async listSites() {
    const rows = await this.tenantContext.manager.query<SiteRow[]>(`
      SELECT
        sites.id,
        sites.branch_name,
        sites.name,
        sites.address,
        sites.latitude,
        sites.longitude,
        sites.timezone,
        sites.is_active,
        count(DISTINCT checkpoints.id)::integer AS checkpoint_count,
        count(DISTINCT supervisor_sites.supervisor_id)::integer AS supervisor_count
      FROM sites
      LEFT JOIN checkpoints ON checkpoints.site_id = sites.id
      LEFT JOIN supervisor_sites ON supervisor_sites.site_id = sites.id
      GROUP BY sites.id
      ORDER BY sites.is_active DESC, sites.name
    `);
    return rows.map((site) => ({
      id: site.id,
      branchName: site.branch_name,
      name: site.name,
      address: site.address,
      latitude: site.latitude === null ? null : Number(site.latitude),
      longitude: site.longitude === null ? null : Number(site.longitude),
      timezone: site.timezone,
      isActive: site.is_active,
      checkpointCount: site.checkpoint_count,
      supervisorCount: site.supervisor_count,
    }));
  }

  async trialCompanyStatus() {
    const manager = this.tenantContext.manager;
    const [workspace] = await manager.query<Array<{
      rootId: string; rootName: string; rootSlug: string; isRoot: boolean;
      canCreate: boolean; isTrial: boolean; managedClient: boolean; currentName: string; legacyAccess: boolean;
    }>>(`SELECT root_id AS "rootId",root_name AS "rootName",root_slug AS "rootSlug",is_root AS "isRoot",
      COALESCE(can_create,false) AS "canCreate",is_trial AS "isTrial",managed_client AS "managedClient",
      current_name AS "currentName",legacy_access AS "legacyAccess"
      FROM contractor_workspace()`);
    const clients = workspace
      ? await manager.query<Array<{id:string;name:string;slug:string;archived:boolean;installations:number}>>(
        'SELECT * FROM contractor_clients()')
      : [];
    return { workspace: workspace ? { ...workspace, currentId: this.tenantContext.tenantId } : null, canCreate: workspace?.canCreate ?? false, isTrial: workspace?.isTrial ?? false, clients };
  }

  async createTrialCompany(input: CreateTrialCompanyDto) {
    const id = randomUUID();
    const [result] = await this.tenantContext.manager.query<Array<{ created: boolean }>>(
      'SELECT contractor_create_workspace_client($1,$2,$3) AS created',
      [id, input.legalName, input.displayName],
    );
    if (!result?.created) throw new ForbiddenException('Agrega clientes desde tu cuenta contratante activa.');
    return { tenantId: id, tenantSlug: 'cliente-' + id, tenantName: input.displayName, role: 'ADMIN' as const, sites: [] };
  }

  async archiveClient(clientId: string, archived: boolean) {
    const [result] = await this.tenantContext.manager.query<Array<{ status: string }>>(
      'SELECT contractor_archive_client($1,$2) AS status', [clientId, archived],
    );
    if (result?.status === 'in_use') {
      throw new ConflictException('Para archivar este cliente, da de baja sus instalaciones y cierra las rondas en curso.');
    }
    if (result?.status === 'subscribed') {
      throw new ConflictException('Este cliente tiene una suscripción propia. Gestiona su suscripción antes de archivarlo.');
    }
    if (result?.status !== 'ok') throw new NotFoundException('Cliente administrable no encontrado.');
    return { id: clientId, archived };
  }

  async siteTeam(siteId: string) {
    return this.tenantContext.manager.query<Array<{
      id: string; givenName: string; familyName: string; assigned: boolean;
    }>>(`SELECT id,given_name AS "givenName",family_name AS "familyName",assigned
      FROM contractor_site_team($1)`, [siteId]);
  }

  async assignWorkspaceGuard(userId: string, siteId: string, assigned: boolean) {
    const team = await this.siteTeam(siteId);
    const guard = team.find(member => member.id === userId);
    if (!guard) throw new NotFoundException('Guardia o instalación no disponible.');
    if (guard.assigned === assigned) return { userId, siteId, assigned };
    if (assigned) {
      // La comprobación de cupo y el alta local comparten la transacción de TenantScope.
      await this.quotaLimits.lock();
      const [member] = await this.tenantContext.manager.query(`SELECT 1 FROM memberships
        WHERE tenant_id=app_tenant_id() AND user_id=$1 AND role_key='GUARDIA'`, [userId]);
      if (!member) {
        await this.assertGuardQuotaAvailable();
        const [result] = await this.tenantContext.manager.query<Array<{ added: boolean }>>(
          'SELECT contractor_add_guard($1) AS added', [userId],
        );
        if (!result?.added) throw new NotFoundException('Guardia no disponible.');
      }
    }
    if (!assigned) {
      const [round] = await this.tenantContext.manager.query(`SELECT 1 FROM patrols
        WHERE tenant_id=app_tenant_id() AND guard_id=$1 AND site_id=$2 AND status IN ('en_curso','pausada')`, [userId, siteId]);
      if (round) throw new ConflictException('Espera a que el guardia termine su ronda para quitarle acceso.');
    }
    return this.setSupervisorSite(userId, siteId, assigned);
  }

  async createContractorSite(input: CreateContractorSiteDto) {
    const manager = this.tenantContext.manager;
    const originalTenantId = this.tenantContext.tenantId;
    const [destination] = await manager.query<Array<{ id: string }>>(
      `SELECT target.id
       FROM contractor_workspace() scope
       CROSS JOIN LATERAL (
         SELECT scope.root_id AS id
         UNION ALL
         SELECT id FROM contractor_clients() WHERE NOT archived
       ) target
       WHERE target.id=$1 AND is_active_tenant_session(app_user_id(),target.id,'ADMIN')`,
      [input.companyId],
    );
    if (!destination || !originalTenantId) throw new NotFoundException('El cliente seleccionado no está disponible.');

    await manager.query("SELECT set_config('app.tenant_id',$1,true)", [destination.id]);
    const [active] = await manager.query<Array<{ id: string }>>(
      "SELECT id FROM tenants WHERE id=$1 AND status='active' FOR KEY SHARE", [destination.id],
    );
    if (!active) throw new NotFoundException('El cliente seleccionado ya no está activo.');

    const site = await this.createSite(input);
    await manager.query("SELECT set_config('app.tenant_id',$1,true)", [originalTenantId]);
    return site;
  }

  async createSite(input: CreateSiteDto, supervisorId?: string) {
    const siteId = randomUUID();
    const access = newSiteAccessCode();
    await this.tenantContext.manager.query(
      `INSERT INTO sites (
        id, tenant_id, branch_name, name, address, latitude, longitude, timezone,
        guard_access_code_hash, guard_access_code_encrypted
      ) VALUES ($1, app_tenant_id(), $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        siteId,
        input.branchName,
        input.name,
        input.address,
        input.latitude ?? null,
        input.longitude ?? null,
        input.timezone ?? 'America/Santiago',
        access.lookup,
        access.encrypted,
      ],
    );
    if (supervisorId) {
      await this.tenantContext.manager.query(
        'INSERT INTO supervisor_sites(tenant_id,supervisor_id,site_id) VALUES(app_tenant_id(),$1,$2)',
        [supervisorId, siteId],
      );
      // La creación también puede originarse en Ronda patrón.
      await this.audit.record({ actorId: supervisorId, actorLabel: 'SUPERVISOR',
        action: 'recinto.creado', entityType: 'site', entityId: siteId,
        summary: 'Recinto creado y asignado al supervisor' });
    }
    return { id: siteId };
  }

  async updateSite(siteId: string, input: UpdateSiteDto) {
    const fields: Array<[column: string, value: unknown]> = [];
    if (input.branchName !== undefined) fields.push(['branch_name', input.branchName.trim()]);
    if (input.name !== undefined) fields.push(['name', input.name.trim()]);
    if (input.address !== undefined) fields.push(['address', input.address.trim()]);
    if (input.latitude !== undefined) fields.push(['latitude', input.latitude]);
    if (input.longitude !== undefined) fields.push(['longitude', input.longitude]);
    if (input.timezone !== undefined) fields.push(['timezone', input.timezone]);
    if (!fields.length) throw new BadRequestException('Nada que actualizar');

    const sets = fields.map(([column], index) => `${column} = $${index + 2}`).join(', ');
    const rows = filasDe<{ id: string }>(
      await this.tenantContext.manager.query(
        `UPDATE sites SET ${sets} WHERE id = $1 RETURNING id`,
        [siteId, ...fields.map(([, value]) => value)],
      ),
    );
    if (!rows.length) throw new NotFoundException('Recinto no encontrado');
    return { id: siteId };
  }

  async setSiteActive(siteId: string, isActive: boolean) {
    const result = filasDe<{ id: string }>(
      await this.tenantContext.manager.query(
        `UPDATE sites SET is_active = $2 WHERE id = $1 RETURNING id`,
        [siteId, isActive],
      ),
    );
    if (!result.length) throw new NotFoundException('Recinto no encontrado');
    return { id: siteId, isActive };
  }

  /**
   * Borra un recinto, y solo si no tiene HISTORIA.
   *
   * Pedido de terreno: se creo un recinto por error y el panel solo ofrecia
   * darlo de baja, con lo cual queda para siempre en la lista de todos.
   *
   * La linea entre lo que se puede borrar y lo que no ya estaba dibujada en el
   * esquema y no se reinventa aca: `checkpoints`, `routes`, `turnos`, horarios
   * y asignaciones cuelgan con ON DELETE CASCADE porque son configuración.
   * El historial de rondas, ingresos, novedades y visitas se conserva. Bloquear el
   * recinto impide que se le agregue historial entre el conteo y el borrado.
   *
   * Se cuentan antes para poder decir CUANTAS cosas lo impiden —"tiene 12
   * rondas registradas" se entiende; "violacion de llave foranea" no— y el
   * RESTRICT queda igual como ultima linea, por si algo se crea entre la
   * cuenta y el borrado.
   */
  async deleteSite(siteId: string, contexto?: ContextoEscritura) {
    // Bloquear también la asignación impide revocarla entre el control y el borrado.
    const supervisorId = contexto?.supervisorId;
    const [sitio] = await this.tenantContext.manager.query<Array<{ id: string; name: string }>>(
      supervisorId ? `SELECT s.id, s.name FROM sites s
        JOIN supervisor_sites ss ON ss.tenant_id=s.tenant_id AND ss.site_id=s.id AND ss.supervisor_id=$2
        WHERE s.tenant_id=app_tenant_id() AND s.id=$1 AND s.is_active
          AND EXISTS (SELECT 1 FROM audit_log a WHERE a.tenant_id=s.tenant_id AND a.entity_id=s.id
            AND a.actor_id=$2 AND a.entity_type='site' AND a.action='recinto.creado')
        FOR UPDATE OF s, ss`
        : 'SELECT id, name FROM sites WHERE tenant_id=app_tenant_id() AND id=$1 FOR UPDATE',
      supervisorId ? [siteId, supervisorId] : [siteId],
    );
    if (!sitio) throw new NotFoundException('Recinto no encontrado');

    const [historia] = await this.tenantContext.manager.query<
      Array<{ rondas: string; novedades: string; visitas: string; ingresos: string }>
    >(
      `SELECT
         (SELECT count(*) FROM patrols WHERE site_id = $1) AS rondas,
         (SELECT count(*) FROM field_events WHERE site_id = $1) AS novedades,
         (SELECT count(*) FROM visitor_sessions WHERE site_id = $1) AS visitas,
         (SELECT count(*) FROM guard_site_presence WHERE site_id = $1) AS ingresos`,
      [siteId],
    );
    const rondas = Number(historia?.rondas ?? 0);
    const novedades = Number(historia?.novedades ?? 0);
    const visitas = Number(historia?.visitas ?? 0);

    const ingresos = Number(historia?.ingresos ?? 0);
    if (rondas > 0 || novedades > 0 || visitas > 0 || ingresos > 0) {
      const partes: string[] = [];
      if (rondas > 0) partes.push(`${rondas} ${rondas === 1 ? 'ronda' : 'rondas'}`);
      if (novedades > 0) {
        partes.push(`${novedades} ${novedades === 1 ? 'novedad' : 'novedades'}`);
      }
      if (visitas > 0) partes.push(`${visitas} ${visitas === 1 ? 'visita' : 'visitas'}`);
      if (ingresos > 0) partes.push(`${ingresos} ${ingresos === 1 ? 'ingreso de guardia' : 'ingresos de guardias'}`);
      throw new ConflictException(
        `No se puede eliminar "${sitio.name}": tiene ${partes.join(' y ')} en su historial. ` +
          (supervisorId ? 'Solicita la baja a tu administrador para conservar el historial.'
            : 'Dalo de baja: deja de aparecer en la app del guardia y el historial se conserva.'),
      );
    }

    try {
      // Los horarios restringen el borrado de la ruta y sus puntos restringen
      // el borrado del checkpoint. Quitar primero esas dependencias libera los NFC.
      await this.tenantContext.manager.query(`DELETE FROM shift_patterns p USING routes r
        WHERE p.tenant_id = r.tenant_id AND p.route_id = r.id AND r.site_id = $1`, [siteId]);
      await this.tenantContext.manager.query(`DELETE FROM routes WHERE site_id = $1`, [siteId]);
      await this.tenantContext.manager.query(`DELETE FROM sites WHERE id = $1`, [siteId]);
    } catch (error) {
      // El RESTRICT del esquema, por si algo nacio entre la cuenta y el borrado.
      if ((error as { code?: string })?.code === '23503') {
        throw new ConflictException(
          `No se puede eliminar "${sitio.name}" porque aún tiene registros asociados. Dalo de baja para conservarlos.`,
        );
      }
      throw error;
    }

    await this.registrar(
      contexto,
      'recinto.eliminado',
      'site',
      `Recinto "${sitio.name}" eliminado sin historial operativo`,
      siteId,
    );
    return { id: siteId, deleted: true };
  }

  async listBusinessHours(siteId: string) {
    await this.ensureSite(siteId);
    const rows = await this.tenantContext.manager.query<Array<{
      weekday: number;
      opens_at: string;
      closes_at: string;
    }>>(
      `SELECT weekday, to_char(opens_at, 'HH24:MI') AS opens_at,
              to_char(closes_at, 'HH24:MI') AS closes_at
       FROM site_business_hours
       WHERE site_id = $1
       ORDER BY weekday`,
      [siteId],
    );
    return rows.map((row) => ({
      weekday: row.weekday,
      opensAt: row.opens_at,
      closesAt: row.closes_at,
    }));
  }

  async replaceBusinessHours(siteId: string, hours: SiteBusinessHourDto[]) {
    await this.ensureSite(siteId);
    const weekdays = hours.map((hour) => hour.weekday);
    if (new Set(weekdays).size !== weekdays.length) {
      throw new BadRequestException('Cada día puede tener un solo horario');
    }
    if (hours.some((hour) => hour.opensAt === hour.closesAt)) {
      throw new BadRequestException('La apertura y el cierre no pueden ser iguales');
    }
    await this.tenantContext.manager.query(
      `DELETE FROM site_business_hours WHERE site_id = $1`,
      [siteId],
    );
    for (const hour of hours) {
      await this.tenantContext.manager.query(
        `INSERT INTO site_business_hours
          (tenant_id, site_id, weekday, opens_at, closes_at)
         VALUES (app_tenant_id(), $1, $2, $3::time, $4::time)`,
        [siteId, hour.weekday, hour.opensAt, hour.closesAt],
      );
    }
    return this.listBusinessHours(siteId);
  }

  async listHolidays(siteId: string) {
    await this.ensureSite(siteId);
    const rows = await this.tenantContext.manager.query<Array<{
      holiday_date: string;
      name: string | null;
    }>>(
      `SELECT holiday_date::text, name
       FROM site_holidays
       WHERE site_id = $1
       ORDER BY holiday_date`,
      [siteId],
    );
    return rows.map((row) => ({ date: row.holiday_date, name: row.name }));
  }

  async replaceHolidays(siteId: string, holidays: SiteHolidayDto[]) {
    await this.ensureSite(siteId);
    const dates = holidays.map((holiday) => holiday.date);
    if (new Set(dates).size !== dates.length) {
      throw new BadRequestException('Cada feriado puede aparecer una sola vez');
    }
    for (const holiday of holidays) {
      const parsed = new Date(`${holiday.date}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== holiday.date) {
        throw new BadRequestException(`La fecha ${holiday.date} no es válida`);
      }
    }
    await this.tenantContext.manager.query(`DELETE FROM site_holidays WHERE site_id = $1`, [siteId]);
    for (const holiday of holidays) {
      await this.tenantContext.manager.query(
        `INSERT INTO site_holidays (tenant_id, site_id, holiday_date, name)
         VALUES (app_tenant_id(), $1, $2::date, $3)`,
        [siteId, holiday.date, holiday.name?.trim() || null],
      );
    }
    return this.listHolidays(siteId);
  }

  async setSupervisorSite(userId: string, siteId: string, assigned: boolean) {
    const memberships = await this.tenantContext.manager.query<Array<{ role_key: 'SUPERVISOR' | 'GUARDIA' }>>(
      `SELECT role_key FROM memberships WHERE user_id = $1 AND role_key IN ('SUPERVISOR', 'GUARDIA')`,
      [userId],
    );
    const membership = memberships[0];
    if (!membership) throw new NotFoundException('Usuario administrable no encontrado');

    const table = membership.role_key === 'SUPERVISOR' ? 'supervisor_sites' : 'guard_sites';
    const idCol = membership.role_key === 'SUPERVISOR' ? 'supervisor_id' : 'guard_id';

    if (assigned) {
      if(membership.role_key==='GUARDIA')await this.quotaLimits.site(siteId,userId);
      const result = await this.tenantContext.manager.query<Array<{ site_id: string }>>(
        `INSERT INTO ${table} (tenant_id, ${idCol}, site_id)
         SELECT app_tenant_id(), membership.user_id, site.id
         FROM memberships membership
         JOIN sites site ON site.id = $2 AND site.is_active
         WHERE membership.user_id = $1
           AND membership.role_key = $3
         ON CONFLICT DO NOTHING
         RETURNING site_id`,
        [userId, siteId, membership.role_key],
      );
      if (!result.length) {
        const existing = await this.tenantContext.manager.query<Array<{ present: boolean }>>(
          `SELECT true AS present FROM ${table}
           WHERE ${idCol} = $1 AND site_id = $2`,
          [userId, siteId],
        );
        if (!existing.length) throw new NotFoundException('Usuario o recinto no encontrado');
      }
    } else {
      await this.tenantContext.manager.query(
        `DELETE FROM ${table} WHERE ${idCol} = $1 AND site_id = $2`,
        [userId, siteId],
      );
    }
    return { userId, supervisorId: userId, siteId, assigned };
  }

  /** Devuelve el nombre porque el resumen de auditoria lo necesita. */
  private async ensureSite(siteId: string): Promise<{ id: string; name: string }> {
    const site = await this.tenantContext.manager.query<Array<{ id: string; name: string }>>(
      `SELECT id, name FROM sites WHERE id = $1`,
      [siteId],
    );
    const encontrado = site[0];
    if (!encontrado) throw new NotFoundException('Recinto no encontrado');
    return encontrado;
  }

  async listCheckpoints(siteId: string) {
    await this.ensureSite(siteId);
    const rows = await this.tenantContext.manager.query<CheckpointRow[]>(
      `SELECT id, site_id, name, description, suggested_order, kind,
              latitude, longitude, requires_photo, instructions, is_active
       FROM checkpoints
       WHERE site_id = $1
       ORDER BY suggested_order, name`,
      [siteId],
    );
    return rows.map((row) => ({
      id: row.id,
      siteId: row.site_id,
      name: row.name,
      description: row.description,
      suggestedOrder: row.suggested_order,
      kind: row.kind,
      latitude: row.latitude === null ? null : Number(row.latitude),
      longitude: row.longitude === null ? null : Number(row.longitude),
      requiresPhoto: row.requires_photo,
      instructions: row.instructions,
      isActive: row.is_active,
    }));
  }

  async createCheckpoint(
    siteId: string,
    input: CreateCheckpointDto,
    contexto?: ContextoEscritura,
  ) {
    const recinto = await this.ensureSite(siteId);
    const checkpointId = randomUUID();
    // El alcance va PEGADO a la escritura, no solo en el pre-chequeo: por eso el
    // INSERT es `... SELECT ... WHERE`, que es la unica forma de que un llamador
    // futuro que se saltee `ensureAssignedSite` falle CERRADO en vez de crear el
    // punto en un recinto ajeno. Para el ADMIN el fragmento es vacio y la
    // sentencia se comporta igual que antes.
    const alcance = alcanceDelSupervisor(contexto?.supervisorId, '$2', 11);
    const creado = await this.tenantContext.manager.query<Array<{ id: string }>>(
      `INSERT INTO checkpoints (
        id, tenant_id, site_id, name, description, suggested_order, kind,
        latitude, longitude, requires_photo, instructions
      )
      SELECT $1, app_tenant_id(), $2, $3, $4, $5, $6, $7, $8, $9, $10
      WHERE EXISTS (SELECT 1 FROM sites s WHERE s.id = $2)${alcance.sql}
      RETURNING id`,
      [
        checkpointId,
        siteId,
        input.name,
        input.description ?? null,
        input.suggestedOrder ?? 0,
        input.kind ?? 'normal',
        input.latitude ?? null,
        input.longitude ?? null,
        input.requiresPhoto ?? null,
        input.instructions ?? null,
        ...alcance.params,
      ],
    );
    if (!creado.length) {
      throw new ForbiddenException('No tienes este recinto asignado');
    }
    let tagId: string | null = null;
    if (input.tagUid?.trim()) {
      const cleanUid = normalizarUidDeEtiqueta(input.tagUid, 'nfc');
      const finalUid = cleanUid.length >= 4 ? cleanUid : input.tagUid.trim();
      tagId = randomUUID();
      try {
        await this.tenantContext.manager.query(
          `INSERT INTO tags (id, tenant_id, checkpoint_id, tech, uid)
           VALUES ($1, app_tenant_id(), $2, 'nfc', $3)`,
          [tagId, checkpointId, finalUid],
        );
      } catch (error) {
        if (error instanceof QueryFailedError && error.driverError?.code === '23505') {
          throw new ConflictException('Esa etiqueta ya está registrada en otro punto');
        }
        throw error;
      }
    }
    await this.registrar(
      contexto,
      'punto.creado',
      'checkpoint',
      `Punto "${input.name}" creado en ${recinto.name}` +
        (tagId ? ' con etiqueta NFC vinculada en el alta' : ' sin etiqueta'),
      checkpointId,
    );
    return { id: checkpointId, tagId };
  }

  async importCheckpoints(
    siteId: string,
    checkpoints: ImportCheckpointRowDto[],
    contexto?: ContextoEscritura,
  ) {
    const recinto = await this.ensureSite(siteId);
    const tagUids = checkpoints
      .map((checkpoint) => {
        if (!checkpoint.tagUid?.trim()) return null;
        const clean = normalizarUidDeEtiqueta(checkpoint.tagUid, 'nfc');
        return (clean.length >= 4 ? clean : checkpoint.tagUid.trim()).toLowerCase();
      })
      .filter((uid): uid is string => Boolean(uid));
    if (new Set(tagUids).size !== tagUids.length) {
      throw new BadRequestException('El CSV repite una etiqueta NFC');
    }

    const imported: Array<{ id: string; tagId: string | null }> = [];
    for (const [index, checkpoint] of checkpoints.entries()) {
      const id = randomUUID();
      await this.tenantContext.manager.query(
        `INSERT INTO checkpoints (
          id, tenant_id, site_id, name, description, suggested_order, kind,
          latitude, longitude, requires_photo, instructions
        ) VALUES ($1, app_tenant_id(), $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          id,
          siteId,
          checkpoint.name.trim(),
          checkpoint.description?.trim() || null,
          checkpoint.suggestedOrder ?? index + 1,
          checkpoint.kind ?? 'normal',
          checkpoint.latitude ?? null,
          checkpoint.longitude ?? null,
          checkpoint.requiresPhoto ?? null,
          checkpoint.instructions?.trim() || null,
        ],
      );
      let tagId: string | null = null;
      if (checkpoint.tagUid?.trim()) {
        const cleanUid = normalizarUidDeEtiqueta(checkpoint.tagUid, 'nfc');
        const finalUid = cleanUid.length >= 4 ? cleanUid : checkpoint.tagUid.trim();
        tagId = randomUUID();
        try {
          await this.tenantContext.manager.query(
            `INSERT INTO tags (id, tenant_id, checkpoint_id, tech, uid)
             VALUES ($1, app_tenant_id(), $2, 'nfc', $3)`,
            [tagId, id, finalUid],
          );
        } catch (error) {
          if (error instanceof QueryFailedError && error.driverError?.code === '23505') {
            throw new ConflictException(
              `La etiqueta de la fila ${index + 2} ya está registrada en otro punto`,
            );
          }
          throw error;
        }
      }
      imported.push({ id, tagId });
    }
    // Una sola linea por importacion y no 500: la accion que se audita es la
    // carga masiva, y quinientas filas por CSV ahogarian el registro del tenant.
    await this.registrar(
      contexto,
      'punto.creado',
      'checkpoint',
      `${imported.length} puntos importados por CSV en ${recinto.name}` +
        ` (${imported.filter((p) => p.tagId).length} con etiqueta)`,
    );
    return { imported: imported.length, checkpoints: imported };
  }

  async updateCheckpoint(
    checkpointId: string,
    input: UpdateCheckpointDto,
    contexto?: ContextoEscritura,
  ) {
    const campos: Array<[columna: string, valor: unknown]> = [];
    if (input.name !== undefined) campos.push(['name', input.name]);
    if (input.description !== undefined) campos.push(['description', input.description]);
    if (input.kind !== undefined) campos.push(['kind', input.kind]);
    if (input.suggestedOrder !== undefined) campos.push(['suggested_order', input.suggestedOrder]);
    if (input.latitude !== undefined) campos.push(['latitude', input.latitude]);
    if (input.longitude !== undefined) campos.push(['longitude', input.longitude]);
    if (input.instructions !== undefined) campos.push(['instructions', input.instructions]);
    if (!campos.length) throw new BadRequestException('Nada que actualizar');

    const sets = campos.map(([columna], i) => `${columna} = $${i + 2}`).join(', ');
    const alcance = alcanceDelSupervisor(
      contexto?.supervisorId,
      'checkpoints.site_id',
      campos.length + 2,
    );
    const result = filasDe<{ id: string }>(
      await this.tenantContext.manager.query(
        `UPDATE checkpoints SET ${sets} WHERE id = $1${alcance.sql} RETURNING id`,
        [checkpointId, ...campos.map(([, valor]) => valor), ...alcance.params],
      ),
    );
    if (!result.length) throw faltaLaFila(contexto, 'Punto de control no encontrado');
    // Mover un punto es mover la vara del anti-fraude: si el guardia marcaba
    // anomalia por distancia, cambiar la coordenada la apaga. Por eso el resumen
    // nombra las coordenadas en vez de decir "se modifico el punto".
    await this.registrar(
      contexto,
      'punto.modificado',
      'checkpoint',
      `Punto modificado: ${campos.map(([columna]) => columna).join(', ')}` +
        (campos.some(([columna]) => columna === 'latitude' || columna === 'longitude')
          ? ' — incluye COORDENADAS'
          : ''),
      checkpointId,
    );
    return { id: checkpointId };
  }

  async setCheckpointPhoto(
    checkpointId: string,
    requiresPhoto: boolean | null,
    contexto?: ContextoEscritura,
  ) {
    const result = filasDe<{ id: string }>(
      await this.tenantContext.manager.query(
        `UPDATE checkpoints SET requires_photo = $2 WHERE id = $1 RETURNING id`,
        [checkpointId, requiresPhoto],
      ),
    );
    if (!result.length) throw new NotFoundException('Punto de control no encontrado');
    await this.registrar(
      contexto,
      'punto.modificado',
      'checkpoint',
      `Regla de FOTO del punto: ${
        requiresPhoto === null ? 'vuelve a heredar las reglas' : requiresPhoto ? 'siempre' : 'nunca'
      }`,
      checkpointId,
    );
    return { id: checkpointId, requiresPhoto };
  }

  async setCheckpointActive(
    checkpointId: string,
    isActive: boolean,
    contexto?: ContextoEscritura,
  ) {
    const alcance = alcanceDelSupervisor(contexto?.supervisorId, 'checkpoints.site_id', 3);
    const result = filasDe<{ id: string }>(
      await this.tenantContext.manager.query(
        `UPDATE checkpoints SET is_active = $2 WHERE id = $1${alcance.sql} RETURNING id`,
        [checkpointId, isActive, ...alcance.params],
      ),
    );
    if (!result.length) throw faltaLaFila(contexto, 'Punto de control no encontrado');
    // Desactivar puntos achica el denominador de computeCompliance(): es una
    // operacion legitima y por eso queda escrita con todas sus letras.
    await this.registrar(
      contexto,
      'punto.modificado',
      'checkpoint',
      isActive
        ? 'Punto REACTIVADO: vuelve a contar para el cumplimiento'
        : 'Punto DADO DE BAJA: deja de contar para el cumplimiento',
      checkpointId,
    );
    return { id: checkpointId, isActive };
  }

  /**
   * Publico porque el camino del SUPERVISOR (#309) resuelve con esto el recinto
   * de un punto ANTES de comprobar el alcance: el 404 de "no existe" —que RLS ya
   * produjo si el punto es de otra empresa— tiene que salir antes que el 403 de
   * "existe pero no es tuyo", o el 403 confirmaria que el id existe.
   */
  async ensureCheckpoint(checkpointId: string): Promise<PuntoUbicado> {
    const checkpoint = await this.tenantContext.manager.query<PuntoUbicado[]>(
      `SELECT c.id, c.name, c.site_id, s.name AS site_name
       FROM checkpoints c JOIN sites s ON s.id = c.site_id
       WHERE c.id = $1`,
      [checkpointId],
    );
    const encontrado = checkpoint[0];
    if (!encontrado) throw new NotFoundException('Punto de control no encontrado');
    return encontrado;
  }

  /** El recinto de una etiqueta, por su punto. Dos saltos: tag -> checkpoint -> site. */
  async ensureTag(tagId: string): Promise<PuntoUbicado & { tag_id: string }> {
    const filas = await this.tenantContext.manager.query<Array<PuntoUbicado & { tag_id: string }>>(
      `SELECT t.id AS tag_id, c.id, c.name, c.site_id, s.name AS site_name
       FROM tags t
       JOIN checkpoints c ON c.id = t.checkpoint_id
       JOIN sites s ON s.id = c.site_id
       WHERE t.id = $1`,
      [tagId],
    );
    const encontrada = filas[0];
    if (!encontrada) throw new NotFoundException('Etiqueta activa no encontrada');
    return encontrada;
  }

  /**
   * El nombre con el que queda el actor en `audit_log`. Se guarda por id Y por
   * texto a proposito: si el usuario se elimina despues, la fila debe seguir
   * diciendo quien fue (ver 1724598000000-CreateAuditLog).
   */
  private async etiquetaDeActor(actorId: string): Promise<string> {
    const filas = await this.tenantContext.manager.query<Array<{ label: string }>>(
      `SELECT (given_name || ' ' || family_name) AS label FROM users WHERE id = $1`,
      [actorId],
    );
    return filas[0]?.label ?? 'usuario desconocido';
  }

  /**
   * Registra la accion como ULTIMA sentencia del metodo.
   *
   * `AuditService.record` se traga sus errores, pero eso NO desaborta la
   * transaccion de PostgreSQL (CLAUDE.md, cuarta trampa): si el INSERT revienta,
   * el commit del interceptor revienta despues y el punto recien creado se
   * pierde con un 500 mudo. Por eso los nombres de columna de audit_log se
   * verifican contra la migracion, no contra el mock.
   */
  private async registrar(
    contexto: ContextoEscritura | undefined,
    accion:
      | 'punto.creado'
      | 'punto.modificado'
      | 'etiqueta.registrada'
      | 'etiqueta.retirada'
      | 'recinto.eliminado',
    entityType: 'checkpoint' | 'tag' | 'site',
    resumen: string,
    entityId?: string,
  ): Promise<void> {
    if (!contexto) return;
    await this.audit.record({
      actorId: contexto.actorId,
      actorLabel: await this.etiquetaDeActor(contexto.actorId),
      action: accion,
      entityType,
      ...(entityId === undefined ? {} : { entityId }),
      summary: resumen,
    });
  }

  async listTags(checkpointId: string) {
    await this.ensureCheckpoint(checkpointId);
    const rows = await this.tenantContext.manager.query<TagRow[]>(
      `SELECT id, checkpoint_id, tech, uid, is_active, installed_at, replaced_at
       FROM tags
       WHERE checkpoint_id = $1
       ORDER BY installed_at DESC`,
      [checkpointId],
    );
    return rows.map((row) => ({
      id: row.id,
      checkpointId: row.checkpoint_id,
      tech: row.tech,
      uid: row.uid,
      active: row.is_active,
      installedAt: row.installed_at,
      replacedAt: row.replaced_at,
    }));
  }

  async registerTag(checkpointId: string, input: RegisterTagDto, contexto?: ContextoEscritura) {
    const punto = await this.ensureCheckpoint(checkpointId);
    const tech = input.tech ?? 'nfc';
    if (tech === 'qr') {
      const [grant] = await this.tenantContext.manager.query<Array<{ enabled: boolean }>>(
        `SELECT grants @> '{"qrFallback":true}'::jsonb AS enabled
           FROM tenant_feature_grants WHERE tenant_id=app_tenant_id()`,
      );
      if (!grant?.enabled) throw new ForbiddenException('La plataforma no ha habilitado el respaldo QR para esta empresa.');
    }
    // Se normaliza a la forma que produce la app al leer el chip. Ver uid-nfc.ts:
    // sin esto, un UID pegado como `04:AA:BB:CC` se guarda con los dos puntos y
    // no coincide con ningun escaneo, nunca.
    const uid = normalizarUidDeEtiqueta(input.uid, tech);
    if (tech === 'nfc' && !uidNfcValido(uid)) {
      throw new BadRequestException(
        'El UID de una etiqueta NFC son 8, 14 o 20 caracteres hexadecimales. ' +
        'Revisa lo que copiaste del lector.',
      );
    }

    // Reemplazo con historial: si el punto ya tiene una etiqueta activa de esta
    // tecnologia, queda desactivada con su fecha. Nunca se borra una fila.
    //
    // Sin `filasDe`, `replaced[0]` era el ARREGLO de filas y `replaced[0].id`
    // undefined: `replacedTagId` salia null incluso cuando si hubo reemplazo, y
    // esa es justamente la trazabilidad de que etiqueta se retiro.
    //
    // El guardia de alcance va PEGADO a este UPDATE, que es la mitad
    // destructiva: sin el, el camino del SUPERVISOR podria dejar sin etiqueta
    // activa un punto ajeno aunque el alta siguiente fallara. Aca la tabla que
    // se escribe no tiene `site_id`, asi que el EXISTS salta tags -> checkpoints
    // -> supervisor_sites en vez de usar `alcanceDelSupervisor`.
    const alcance = contexto?.supervisorId
      ? {
          sql: ` AND EXISTS (SELECT 1 FROM checkpoints c
                   JOIN supervisor_sites ss ON ss.site_id = c.site_id
                   WHERE c.id = tags.checkpoint_id AND ss.supervisor_id = $3)`,
          params: [contexto.supervisorId],
        }
      : { sql: '', params: [] };
    const replaced = filasDe<{ id: string }>(
      await this.tenantContext.manager.query(
        `UPDATE tags SET is_active = false, replaced_at = now()
         WHERE checkpoint_id = $1 AND tech = $2 AND is_active${alcance.sql}
         RETURNING id`,
        [checkpointId, tech, ...alcance.params],
      ),
    );

    const tagId = randomUUID();
    try {
      await this.tenantContext.manager.query(
        `INSERT INTO tags (id, tenant_id, checkpoint_id, tech, uid)
         VALUES ($1, app_tenant_id(), $2, $3, $4)`,
        [tagId, checkpointId, tech, uid],
      );
    } catch (error) {
      if (error instanceof QueryFailedError && error.driverError?.code === '23505') {
        // Indice global tags_active_uid_uniq: el UID ya esta activo en algun
        // punto — de este tenant o de otro. No se revela cual.
        throw new ConflictException('Esa etiqueta ya está registrada en otro punto');
      }
      throw error;
    }
    // El REEMPLAZO es la señal, no el alta: quien re-vincula una etiqueta puede
    // simular presencia (pega una calcomanía nueva en la caseta y el punto lejano
    // queda "visitado"). Por eso el resumen nombra la etiqueta que se retiro.
    // El UID no es dato de una persona y ya es visible en GET .../tags para la
    // misma audiencia; nombres o ubicaciones de guardias no van, nunca.
    await this.registrar(
      contexto,
      'etiqueta.registrada',
      'tag',
      `Etiqueta ${tech.toUpperCase()} ${uid} vinculada a "${punto.name}" (${punto.site_name})` +
        (replaced[0]?.id ? ` — REEMPLAZA a la etiqueta ${replaced[0].id}` : ''),
      tagId,
    );
    return { id: tagId, checkpointId, tech, uid, replacedTagId: replaced[0]?.id ?? null };
  }

  async retireTag(tagId: string, contexto?: ContextoEscritura) {
    // Solo el camino del SUPERVISOR necesita saber a que punto pertenece, para
    // el resumen y para el 403; el del ADMIN opera sobre el tenant entero.
    const punto = contexto ? await this.ensureTag(tagId) : null;
    const alcance = contexto?.supervisorId
      ? {
          sql: ` AND EXISTS (SELECT 1 FROM checkpoints c
                   JOIN supervisor_sites ss ON ss.site_id = c.site_id
                   WHERE c.id = tags.checkpoint_id AND ss.supervisor_id = $2)`,
          params: [contexto.supervisorId],
        }
      : { sql: '', params: [] };
    const result = filasDe<{ id: string }>(
      await this.tenantContext.manager.query(
        `UPDATE tags SET is_active = false, replaced_at = now()
         WHERE id = $1 AND is_active${alcance.sql}
         RETURNING id`,
        [tagId, ...alcance.params],
      ),
    );
    if (!result.length) throw faltaLaFila(contexto, 'Etiqueta activa no encontrada');
    await this.registrar(
      contexto,
      'etiqueta.retirada',
      'tag',
      punto
        ? `Etiqueta retirada de "${punto.name}" (${punto.site_name})`
        : 'Etiqueta retirada',
      tagId,
    );
    return { id: tagId, active: false };
  }

  async resolveTag(uid: string) {
    // RLS limita al tenant de la sesion: la etiqueta de otra empresa
    // simplemente no resuelve, que es el comportamiento del contrato.
    const rows = await this.tenantContext.manager.query<Array<{
      tag_id: string;
      tech: 'nfc' | 'qr';
      checkpoint_id: string;
      checkpoint_name: string;
      kind: 'normal' | 'acceso_critico';
      requires_photo: boolean | null;
      instructions: string | null;
      site_id: string;
      site_name: string;
    }>>(
      `SELECT tag.id AS tag_id, tag.tech,
              checkpoint.id AS checkpoint_id, checkpoint.name AS checkpoint_name,
              checkpoint.kind, checkpoint.requires_photo, checkpoint.instructions,
              site.id AS site_id, site.name AS site_name
       FROM tags tag
       JOIN checkpoints checkpoint
         ON checkpoint.id = tag.checkpoint_id AND checkpoint.is_active
       JOIN sites site ON site.id = checkpoint.site_id AND site.is_active
       WHERE (
          tag.uid IN ($1, $2)
          OR (tag.tech = 'nfc' AND UPPER(REGEXP_REPLACE(tag.uid, '[^0-9A-Fa-f]', '', 'g')) = $2)
        ) AND tag.is_active`,
      // Dos formas porque aqui no se sabe la tecnologia: el texto tal cual (un
      // QR, `VXQ-...`) y el mismo texto normalizado como UID de NFC. Asi el
      // instalador puede pegar `04:aa:bb:cc` o `04AABBCC` y resuelve igual.
      [uid.trim(), normalizarUidNfc(uid.trim())],
    );
    const [row] = rows;
    if (!row) throw new NotFoundException('La etiqueta no resuelve a ningún punto');
    return {
      tagId: row.tag_id,
      tech: row.tech,
      checkpoint: {
        id: row.checkpoint_id,
        name: row.checkpoint_name,
        kind: row.kind,
        requiresPhoto: row.requires_photo,
        instructions: row.instructions,
      },
      site: { id: row.site_id, name: row.site_name },
    };
  }
}
