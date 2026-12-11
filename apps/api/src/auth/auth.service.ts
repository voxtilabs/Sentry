import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ROLES, type Role } from '@sentrycore/shared';
import { argon2id, hash, verify } from 'argon2';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type Redis from 'ioredis';

import { CodeLoginDto } from './dto/code-login.dto';
import type { SelectCompanyGuardDto } from './dto/company-card.dto';
import { lookupDeCodigo, pepperDeCodigo } from './login-code';
import { DataSource, type QueryRunner } from 'typeorm';

import { normalizarUidNfc } from '../admin/uid-nfc';
import type { LoginDto } from './dto/login.dto';
import type { NfcLoginDto } from './dto/nfc-login.dto';
import {
  createAuthActionToken,
  hashAuthActionToken,
  type AuthActionPurpose,
} from './auth-action-token';
import type { CompleteAuthActionDto } from './dto/complete-auth-action.dto';
import { MailService } from './mail.service';
import type {
  AuthenticatedSession,
  AuthIdentityRow,
  LoginResult,
} from './auth.types';
import { AUTH_REDIS } from './redis.provider';
import { CompanyContext, companyContextKey, type CompanyGuard } from './company-context';
import { companyCodeLookup, siteCodeLookup } from './company-code';
import { decryptCompanyCode } from './company-code-display';
import { DEFAULT_GUARD_SITE } from './guard-site';
import type { AuthenticatedUser } from './auth.guard';

// Hash Argon2id válido de una contraseña aleatoria que nunca se acepta.
// Obliga a ejecutar el mismo trabajo costoso cuando la identidad no existe.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=1$eqtH1eJxD2FbVVd3DgQVXg$IRTC4hC6I+G4VZcmWvPr0j5oN9UrRkLphD3k+TUn5Gs';
const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
// El portal y la cola nativa pueden renovar a la vez con la misma cookie.
// Este plazo fijo cubre el cruce entre respuestas. El duplicado no recibe tokens.
const REFRESH_OVERLAP_SECONDS = 15;
// El recibo vence con el refresh. Reintentar nunca prolonga la vida del sucesor.

function successorToken(previous: string, company: string, nonce: string): string {
  return createHmac('sha384', previous).update(`guard-refresh-v1:${company}:${nonce}`).digest('base64url');
}

interface RefreshSession {
  companyKey?: string;
  siteId?: string;
  familyId: string;
  userId: string;
  tenantId: string | null;
  role: Role;
}

interface StoredSession {
  siteId?: string;
  familyId: string;
  userId: string;
  tenantId: string | null;
  role: Role;
  device: string;
  createdAt: string;
  lastUsedAt: string;
}

interface LoginSecurityPolicy {
  maxAttempts: number;
  windowSeconds: number;
  baseLockSeconds: number;
  maxLockSeconds: number;
}

/*
 * Valores pensados para gente en terreno, no para una consola de banco.
 *
 * Los anteriores —5 intentos, bloqueo de 5 minutos que escalaba hasta 60—
 * castigaban de mas al usuario legitimo: un guardia de noche, con guantes y un
 * teclado de telefono, gasta cinco intentos sin ser un atacante. Y una hora
 * afuera con el turno empezado no es una molestia, es un turno perdido.
 *
 * Diez intentos por cuarto de hora siguen frenando la fuerza bruta —son 40 por
 * hora contra un espacio de claves enorme— y el bloqueo arranca en un minuto,
 * que basta para cortar un script sin arruinarle el turno a nadie.
 */
const DEFAULT_LOGIN_POLICY: LoginSecurityPolicy = {
  maxAttempts: 10,
  windowSeconds: 15 * 60,
  baseLockSeconds: 60,
  maxLockSeconds: 15 * 60,
};

/**
 * Politica del ingreso por codigo, mas estricta que la del resto.
 *
 * Contra una contraseña, un atacante prueba contra UNA cuenta. Contra el codigo
 * prueba contra TODAS las de la empresa a la vez: con cincuenta guardias hay
 * cincuenta codigos validos de un millon, o sea acierta uno de cada veinte mil
 * intentos en vez de uno de cada millon. Diez intentos como el resto le
 * regalarian ese margen.
 *
 * Cuatro intentos por ventana y bloqueo que arranca en cinco minutos: a un
 * guardia que se equivoca escribiendo no le arruina el turno, y a un script le
 * corta el ritmo lo suficiente como para que el ataque deje de ser practico.
 */
const POLITICA_CODIGO: LoginSecurityPolicy = {
  maxAttempts: 4,
  windowSeconds: 15 * 60,
  baseLockSeconds: 5 * 60,
  maxLockSeconds: 60 * 60,
};

/**
 * Redacta la espera en minutos: "espera 43 minutos" le dice al guardia si puede
 * quedarse esperando o tiene que llamar a su supervisor. "Espera antes de
 * volver a intentarlo" no le dice nada.
 */
function mensajeDeBloqueo(segundos: number): string {
  if (segundos <= 90) {
    return 'Demasiados intentos. Espera un minuto antes de volver a intentarlo.';
  }
  const minutos = Math.ceil(segundos / 60);
  return `Demasiados intentos. Espera ${minutos} minutos antes de volver a intentarlo.`;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly jwt: JwtService,
    @Inject(AUTH_REDIS) private readonly redis: Redis,
    private readonly mail: MailService,
  ) {}

  async requestPasswordReset(email: string, sourceIp: string): Promise<void> {
    if (this.redis.status === 'wait') await this.redis.connect();
    const identityHash = createHash('sha256').update(email).digest('hex');
    const ipHash = createHash('sha256').update(sourceIp).digest('hex');
    const allowed = await this.redis.eval(
      `
        if redis.call('EXISTS', KEYS[1]) == 1
          or redis.call('EXISTS', KEYS[2]) == 1 then
          return 0
        end
        redis.call('SET', KEYS[1], '1', 'EX', ARGV[1])
        redis.call('SET', KEYS[2], '1', 'EX', ARGV[1])
        return 1
      `,
      2,
      `auth:password-reset:identity:${identityHash}`,
      `auth:password-reset:ip:${ipHash}`,
      5 * 60,
    );
    if (Number(allowed) !== 1) return;

    const rows = await this.dataSource.query<Array<{
      user_id: string;
      email: string;
      tenant_id: string | null;
    }>>(`SELECT * FROM lookup_recovery_identity($1)`, [email]);
    const identity = rows[0];
    if (!identity) return;

    const action = createAuthActionToken(30 * 60 * 1000);
    try {
      await this.dataSource.query(
        `SELECT issue_auth_action_token($1, $2, 'password_reset', $3, $4)`,
        [identity.user_id, identity.tenant_id, action.tokenHash, action.expiresAt],
      );
      await this.mail.passwordReset(
        identity.email,
        action.token,
        identity.tenant_id,
        `password-reset:${action.tokenHash}`,
      );
    } catch {
      this.logger.error(JSON.stringify({ event: 'password_reset_delivery_failed' }));
    }
  }

  completePasswordReset(input: CompleteAuthActionDto): Promise<void> {
    return this.consumeAuthAction(input, 'password_reset');
  }

  completeInvitation(input: CompleteAuthActionDto): Promise<void> {
    return this.consumeAuthAction(input, 'invitation');
  }

  private async consumeAuthAction(
    input: CompleteAuthActionDto,
    purpose: AuthActionPurpose,
  ): Promise<void> {
    const passwordHash = await hash(input.password, {
      type: argon2id,
      memoryCost: 65_536,
      timeCost: 3,
      parallelism: 1,
    });
    const rows = await this.dataSource.query<Array<{ user_id: string | null }>>(
      `SELECT consume_auth_action_token($1, $2, $3) AS user_id`,
      [hashAuthActionToken(input.token), purpose, passwordHash],
    );
    const userId = rows[0]?.user_id;
    if (!userId) throw new BadRequestException('El enlace no es válido o ya venció');
    await this.revokeAllSessions(userId);
  }

  async login(
    input: LoginDto,
    sourceIp = 'unknown',
    device = 'Dispositivo desconocido',
  ): Promise<LoginResult> {
    const rows = await this.lookupIdentity(input.identity);
    const policy = rows[0]
      ? {
          maxAttempts: rows[0].max_failed_attempts,
          windowSeconds: rows[0].window_seconds,
          baseLockSeconds: rows[0].base_lock_seconds,
          maxLockSeconds: rows[0].max_lock_seconds,
        }
      : DEFAULT_LOGIN_POLICY;
    const identityHash = createHash('sha256').update(input.identity).digest('hex');
    const ipHash = createHash('sha256').update(sourceIp).digest('hex');
    await this.assertLoginNotLocked(identityHash, ipHash);
    const passwordHash = rows[0]?.password_hash ?? DUMMY_PASSWORD_HASH;
    const passwordIsValid = await verify(passwordHash, input.password).catch(() => false);

    if (!passwordIsValid || rows.length === 0) {
      const locked = await this.recordFailedLogin(identityHash, ipHash, policy);
      if (locked && rows[0]?.tenant_id) {
        await this.dataSource.query(
          `SELECT record_login_lock($1, $2, $3)`,
          [rows[0].tenant_id, rows[0].user_id, identityHash],
        );
      }
      if (locked > 0) {
        throw new HttpException(
          {
            // El codigo permite a la pantalla distinguir esto de una clave
            // equivocada: son dos situaciones distintas y el consejo tambien.
            code: 'DEMASIADOS_INTENTOS',
            message: mensajeDeBloqueo(locked),
            retryAfterSeconds: locked,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException('Credenciales inválidas');
    }
    await this.clearFailedLogin(identityHash);

    const activeRows = rows.filter(
      (row) => row.is_platform_role || row.tenant_status === 'active',
    );
    if (activeRows.length === 0) {
      throw new ForbiddenException({
        code: 'TENANT_SUSPENDED',
        message: 'Tu organización está suspendida. Contacta al administrador de la plataforma.',
      });
    }

    let selected = this.selectMembership(activeRows, input.tenantId, input.tenantSlug);
    if (!selected && !input.tenantId && !input.tenantSlug) {
      if (activeRows.length > 1 && activeRows.every(row => row.role_key === 'ADMIN' && row.user_id === rows[0]?.user_id)) {
        const userId = activeRows[0]!.user_id;
        const root = await this.dataSource.transaction(async manager => {
          await manager.query("SELECT set_config('app.user_id',$1,true)", [userId]);
          const [match] = await manager.query<Array<{id: string | null}>>(
            'SELECT contractor_default_login($1) AS id', [activeRows.map(row => row.tenant_id)],
          );
          return match?.id;
        });
        selected = activeRows.find(row => row.tenant_id === root);
      } else if (input.supervisorWeb) {
        selected = this.initialSupervisorMembership(activeRows, rows[0]?.user_id);
      }
    }
    this.assertTenantSlugPertenece(activeRows, input.tenantSlug, selected);
    if (!selected) {
      return {
        requiresTenantSelection: true,
        tenants: activeRows
          .filter(
            (
              row,
            ): row is AuthIdentityRow & {
              tenant_id: string;
              tenant_name: string;
              tenant_slug: string;
            } =>
              !row.is_platform_role &&
              Boolean(row.tenant_id && row.tenant_name && row.tenant_slug),
          )
          .map((row) => ({
            tenantId: row.tenant_id,
            tenantName: row.tenant_name,
            tenantSlug: row.tenant_slug,
            role: row.role_key,
          })),
      };
    }

    return this.createSession(selected, device);
  }

  /** These functions receive only the actor from the verified session, never a body user ID. */
  private async actorQuery<T>(user: AuthenticatedUser, query: string, params: unknown[] = []): Promise<T> {
    return this.dataSource.transaction(async manager => {
      await manager.query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true),set_config('app.support_access_id','',true)", [user.sub,user.tenant_id ?? '']);
      return manager.query(query, params) as Promise<T>;
    });
  }
  async staffCompanies(user: AuthenticatedUser) {
    if (user.role !== 'ADMIN' && user.role !== 'SUPERVISOR') throw new ForbiddenException('Acceso de administración o supervisión requerido.');
    const rows = await this.actorQuery<Array<{tenant_id:string;tenant_name:string;tenant_slug:string;role_key:'ADMIN'|'SUPERVISOR';sites:Array<{id:string;name:string;branchName:string}>}>>(user,'SELECT * FROM staff_company_portfolio()');
    const groups = await this.actorQuery<Array<{id: string; name: string; company_ids: string[]}>>(user, 'SELECT * FROM staff_company_groups()');
    return {currentTenantId:user.tenant_id,companies:rows.map(row=>({tenantId:row.tenant_id,tenantName:row.tenant_name,tenantSlug:row.tenant_slug,role:row.role_key,sites:row.sites})),
      groups: groups.map(group => ({ id: group.id, name: group.name, companyIds: group.company_ids }))};

  }

  async staffSiteCodes(user: AuthenticatedUser) {
    if (user.role !== 'ADMIN' && user.role !== 'SUPERVISOR') {
      throw new ForbiddenException('Acceso de administración o supervisión requerido.');
    }
    const rows = await this.actorQuery<Array<{ site_id:string; lookup:string; encrypted:Buffer }>>(
      user,'SELECT * FROM staff_guard_site_codes()',
    );
    return rows.flatMap(row=>{
      const code=decryptCompanyCode(row.encrypted,row.lookup);
      return code ? [{siteId:row.site_id,code}] : [];
    });
  }
  async switchCompany(user: AuthenticatedUser, tenantId: string, device: string) {
    const portfolio = await this.staffCompanies(user);
    const company = portfolio.companies.find(c=>c.tenantId===tenantId);
    if (!company) throw new ForbiddenException('Esta empresa no está disponible para tu cuenta.');
    const next = await this.createSession({user_id:user.sub,tenant_id:company.tenantId,role_key:company.role},device);
    // End only this browser's previous family; other devices and users stay connected.
    await this.revokeFamily(user.sid);
    return next;
  }
  async supervisionDirectory(user: AuthenticatedUser) {
    if(user.role!=='ADMIN' && user.role!=='SUPERADMIN') throw new ForbiddenException('Solo administración puede gestionar las asignaciones.');
    const [row] = await this.actorQuery<Array<{directory:unknown}>>(user,'SELECT supervision_access_directory() AS directory');
    return row?.directory;
  }
  async setSupervisionAccess(user: AuthenticatedUser, input: {tenantId:string;supervisorId:string;siteIds:string[]}) {
    if(user.role!=='ADMIN' && user.role!=='SUPERADMIN') throw new ForbiddenException('Solo administración puede gestionar las asignaciones.');
    try {await this.actorQuery(user,'SELECT set_supervision_access($1,$2,$3::uuid[])',[input.tenantId,input.supervisorId,input.siteIds]);}
    catch(error) {
      const code=(error as {driverError?:{code?:string}}).driverError?.code;
      if(code==='42501') throw new ForbiddenException('No puedes asignar este supervisor o esta empresa.');
      if(code==='22023') throw new BadRequestException('Revisa los recintos y el rol existente de esta cuenta.');
      throw error;
    }
    return this.supervisionDirectory(user);
  }

  async nfcLogin(
    input: NfcLoginDto,
    sourceIp = 'unknown',
    device = 'Dispositivo desconocido',
  ): Promise<LoginResult> {
    const cardUid = normalizarUidNfc(input.cardUid);
    const rows = await this.lookupIdentity(cardUid);
    // Solo usuarios con rol GUARDIA pueden autenticarse con tarjeta NFC
    const guardRows = rows.filter((row) => row.role_key === 'GUARDIA');

    const policy = guardRows[0]
      ? {
          maxAttempts: guardRows[0].max_failed_attempts,
          windowSeconds: guardRows[0].window_seconds,
          baseLockSeconds: guardRows[0].base_lock_seconds,
          maxLockSeconds: guardRows[0].max_lock_seconds,
        }
      : DEFAULT_LOGIN_POLICY;
    const identityHash = createHash('sha256').update(cardUid).digest('hex');
    const ipHash = createHash('sha256').update(sourceIp).digest('hex');
    await this.assertLoginNotLocked(identityHash, ipHash);

    if (guardRows.length === 0) {
      const locked = await this.recordFailedLogin(identityHash, ipHash, policy);
      if (locked > 0) {
        throw new HttpException(
          {
            // El codigo permite a la pantalla distinguir esto de una clave
            // equivocada: son dos situaciones distintas y el consejo tambien.
            code: 'DEMASIADOS_INTENTOS',
            message: mensajeDeBloqueo(locked),
            retryAfterSeconds: locked,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException('Credenciales inválidas');
    }
    /*
     * PIN OPCIONAL — el segundo factor del login por tarjeta.
     *
     * La tarjeta sola es "algo que se tiene", y un UID NFC se clona con
     * cualquier telefono: quien la consigue entra como ese guardia. El PIN es
     * "algo que se sabe" y no viaja en la tarjeta.
     *
     * Es opcional POR DISEÑO: la empresa que prioriza velocidad en la garita lo
     * deja vacio y el login sigue siendo solo tarjeta, exactamente como antes.
     * Con `nfc_pin_hash` en NULL este bloque no hace nada.
     *
     * Se verifica ANTES de `clearFailedLogin` y un PIN errado cuenta como
     * intento fallido: si no, se podria probar a fuerza bruta sin gastar nunca
     * el bloqueo que ya protege al resto del login.
     */
    const pinHash = guardRows.find((row) => row.nfc_pin_hash)?.nfc_pin_hash ?? null;
    if (pinHash) {
      // Que falte el PIN no es un fallo: es el estado en que el portal tiene
      // que pedirlo. Por eso no gasta intento.
      if (!input.pin) {
        throw new UnauthorizedException({
          code: 'NFC_PIN_REQUIRED',
          message: 'Esta tarjeta necesita PIN. Ingresalo para continuar.',
        });
      }
      const coincide = await verify(pinHash, input.pin).catch(() => false);
      if (!coincide) {
        const locked = await this.recordFailedLogin(identityHash, ipHash, policy);
        if (locked > 0) {
          throw new HttpException(
            {
              code: 'DEMASIADOS_INTENTOS',
              message: mensajeDeBloqueo(locked),
              retryAfterSeconds: locked,
            },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        throw new UnauthorizedException('Credenciales inválidas');
      }
    }

    await this.clearFailedLogin(identityHash);

    const activeRows = guardRows.filter(
      (row) => row.is_platform_role || row.tenant_status === 'active',
    );
    if (activeRows.length === 0) {
      throw new ForbiddenException({
        code: 'TENANT_SUSPENDED',
        message: 'Tu organización está suspendida. Contacta al administrador de la plataforma.',
      });
    }

    const selected = this.selectMembership(activeRows, input.tenantId, input.tenantSlug);
    this.assertTenantSlugPertenece(activeRows, input.tenantSlug, selected);
    if (!selected) {
      return {
        requiresTenantSelection: true,
        tenants: activeRows
          .filter(
            (
              row,
            ): row is AuthIdentityRow & {
              tenant_id: string;
              tenant_name: string;
              tenant_slug: string;
            } =>
              !row.is_platform_role &&
              Boolean(row.tenant_id && row.tenant_name && row.tenant_slug),
          )
          .map((row) => ({
            tenantId: row.tenant_id,
            tenantName: row.tenant_name,
            tenantSlug: row.tenant_slug,
            role: row.role_key,
          })),
      };
    }

    return this.createSession(selected, device);
  }

  /** Código de empresa: el mismo selector acotado que la tarjeta, sin sesión privilegiada. */
  async companyCode(code: string, sourceIp: string, device: string) {
    if (this.redis.status === 'wait') await this.redis.connect();
    const ipHash = createHash('sha256').update(sourceIp).digest('hex');
    const attempts = await this.redis.eval(
      `local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n`,
      1, `auth:company-code-rate:${ipHash}`,
    );
    if (Number(attempts) > 10) throw new HttpException('Demasiados intentos. Espera un minuto e inténtalo nuevamente.', HttpStatus.TOO_MANY_REQUESTS);
    let codeLookup = companyCodeLookup(code);
    let rows = await this.dataSource.query<Array<CompanyGuard & { site_id?: string }>>(
      'SELECT * FROM authenticate_company_code($1)', [codeLookup],
    );
    if (!rows?.length) {
      codeLookup=siteCodeLookup(code);
      rows=await this.dataSource.query<Array<CompanyGuard & { site_id?: string }>>('SELECT * FROM authenticate_site_code($1)',[codeLookup]);
    }
    const matched=rows?.[0];
    if (!matched) throw new UnauthorizedException('Código de empresa o recinto incorrecto o no disponible.');
    const contextToken = await new CompanyContext(this.dataSource, this.redis).issue({ codeLookup, tenantId: matched.tenant_id!,
      ...(matched.site_id ? {siteId:matched.site_id} : {}) }, device);
    return { ...await this.companyPicker(contextToken, sourceIp, device), contextToken };
  }

  /** The card authorizes a company picker, never an administrator session. */
  async companyCard(cardUid: string, sourceIp: string, device: string) {
    const uid = normalizarUidNfc(cardUid);
    if (this.redis.status === 'wait') await this.redis.connect();
    const ipHash = createHash('sha256').update(sourceIp).digest('hex');
    // Independent rate limit: a personal card can legitimately fall through
    // this endpoint on every login and must never spend its password/PIN budget.
    const attempts = await this.redis.eval(
      `local n = redis.call('INCR', KEYS[1]);
       if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end; return n`,
      1, `auth:company-card-rate:${ipHash}`,
    );
    if (Number(attempts) > 60) throw new HttpException('Espera un minuto y vuelve a acercar la tarjeta', HttpStatus.TOO_MANY_REQUESTS);
    const rows = await this.companyCardGuards(uid);
    if (!rows.length) {
      throw new UnauthorizedException('Tarjeta de empresa no reconocida o sin guardias activos');
    }
    const ticket = randomBytes(32).toString('base64url');
    const key = this.companyTicketKey(ticket);
    const contextToken = await new CompanyContext(this.dataSource, this.redis).issue({ uid, tenantId: rows[0]!.tenant_id! }, device);
    await this.redis.set(key, JSON.stringify({ contextToken, tenantId: rows[0]!.tenant_id,
      binding: this.companyTicketBinding(sourceIp, device) }), 'EX', 300);
    return { ticket, contextToken, tenantName: rows[0]!.tenant_name, tenantSlug: rows[0]!.tenant_slug,
      guards: rows.map((row) => ({ id: row.user_id, name: row.guard_name })) };
  }

  async selectCompanyGuard(input: SelectCompanyGuardDto, sourceIp: string, device: string) {
    if (this.redis.status === 'wait') await this.redis.connect();
    const key = this.companyTicketKey(input.ticket);
    const serialized = await this.redis.get(key);
    if (!serialized) throw new UnauthorizedException('Vuelve a identificar la empresa con su código o tarjeta');
    const ticket = JSON.parse(serialized) as { uid?: string; contextToken?: string; tenantId: string; binding: string };
    if (ticket.binding !== this.companyTicketBinding(sourceIp, device)) {
      throw new UnauthorizedException('Vuelve a identificar la empresa con su código o tarjeta');
    }
    // Recheck card, tenant, membership and active user at selection time.
    const selection = ticket.uid ? null : await new CompanyContext(this.dataSource, this.redis).guards(ticket.contextToken, device);
    const rows = selection?.guards ?? await this.companyCardGuards(ticket.uid!);
    const guard = rows.find((row) => row.user_id === input.guardId && row.tenant_id === ticket.tenantId);
    if (!guard) throw new UnauthorizedException('Guardia no disponible para esta empresa');
    const consumed = await this.redis.eval(
      `if redis.call('GET', KEYS[1]) == ARGV[1] then
         redis.call('DEL', KEYS[1]); return 1 end; return 0`, 1, key, serialized,
    );
    if (Number(consumed) !== 1) throw new UnauthorizedException('Vuelve a identificar la empresa con su código o tarjeta');
    return selection?.context.siteId
      ? this.createSession(guard,device,ticket.contextToken,selection.context.siteId)
      : this.createSession(guard,device,ticket.contextToken);
  }

  async companyPicker(contextToken: string | undefined, sourceIp: string, device: string) {
    if (this.redis.status === 'wait') await this.redis.connect();
    const { context, guards } = await new CompanyContext(this.dataSource, this.redis).guards(contextToken, device);
    const ticket = randomBytes(32).toString('base64url');
    await this.redis.set(this.companyTicketKey(ticket), JSON.stringify({ tenantId: context.tenantId,
      contextToken, binding: this.companyTicketBinding(sourceIp, device) }), 'EX', 300);
    return { ticket, tenantName: guards[0]!.tenant_name, tenantSlug: guards[0]!.tenant_slug,
      ...(guards[0]?.site_name ? { siteName:guards[0].site_name } : {}),
      guards: guards.map(g => ({ id: g.user_id, name: g.guard_name })) };
  }

  async endGuardDay(user: AuthenticatedUser, device: string, companyToken?: string) {
    if (user.role !== 'GUARDIA' || !user.tenant_id) throw new ForbiddenException();
    if (this.redis.status === 'wait') await this.redis.connect();
    const contexts = new CompanyContext(this.dataSource, this.redis);
    await contexts.tenantGuards(user.tenant_id, user.sub, true);
    let contextToken: string | null = null;
    if (companyToken) {
      try {
        const { context } = await contexts.guards(companyToken, device);
        if (context.tenantId === user.tenant_id) {
          contextToken = companyToken;
        }
      } catch (error) {
        // Un código renovado retira el selector anterior, pero permite terminar la jornada.
        if (!(error instanceof UnauthorizedException) && !(error instanceof ForbiddenException)) throw error;
      }
    } else {
      contextToken = await contexts.issue({ tenantId: user.tenant_id, issuerId: user.sub }, device);
    }
    await this.recordGuardExit({tenantId:user.tenant_id,userId:user.sub,familyId:user.sid});
    await this.revokeFamily(user.sid);
    return contextToken;
  }

  async revokeCompanyContext(token?: string) {
    if (this.redis.status === 'wait') await this.redis.connect();
    await new CompanyContext(this.dataSource, this.redis).revoke(token);
  }

  private companyTicketKey(ticket: string) {
    return `auth:company-card:${createHash('sha256').update(ticket).digest('hex')}`;
  }

  private companyTicketBinding(ip: string, device: string) {
    return createHash('sha256').update(JSON.stringify([ip, device])).digest('hex');
  }

  private companyCardGuards(uid: string) {
    return this.dataSource.query<Array<AuthIdentityRow & { guard_name: string }>>(
      'SELECT * FROM authenticate_company_card($1)', [uid],
    );
  }

  /**
   * Ingreso del guardia con el codigo de empresa y sus seis digitos.
   *
   * El codigo IDENTIFICA y AUTENTICA a la vez, y eso obliga a un diseño
   * distinto del resto del login:
   *
   * · No se puede probar argon2 contra cada guardia de la empresa —cincuenta
   *   hashes lentos por intento serian el ataque, no la defensa—, asi que se
   *   encuentra al guardia por `login_code_lookup`, un HMAC determinista con
   *   una clave que vive FUERA de la base, y recien ahi se verifica el hash.
   *
   * · El bloqueo por intentos no puede ser por identidad, porque hasta que el
   *   codigo acierta no hay identidad. Se cuenta por EMPRESA + IP y con menos
   *   tolerancia que el login normal: los codigos validos son tantos como
   *   guardias, asi que probar al azar acierta mucho antes que contra una
   *   contraseña.
   *
   * · Un codigo que no existe y uno que existe pero es de otra empresa dan la
   *   MISMA respuesta y gastan el mismo intento: distinguirlos convertiria el
   *   ingreso en un oraculo para saber que codigos estan en uso.
   */
  async codeLogin(
    input: CodeLoginDto,
    sourceIp = 'unknown',
    device = 'Dispositivo desconocido',
  ): Promise<LoginResult> {
    // Se cuenta por EMPRESA y no por identidad: hasta que el codigo acierta no
    // se sabe quien intenta entrar. El prefijo evita que ese contador choque
    // con el de alguien que se llame igual que el slug.
    const empresaHash = createHash('sha256')
      .update(`code-login:${input.tenantSlug}`)
      .digest('hex');
    const ipHash = createHash('sha256').update(sourceIp).digest('hex');
    await this.assertLoginNotLocked(empresaHash, ipHash);

    const politica: LoginSecurityPolicy = { ...POLITICA_CODIGO };

    /*
     * Por funcion y no por SELECT directo: `tenants` tiene FORCE ROW LEVEL
     * SECURITY y aca todavia no hay contexto de empresa, asi que la consulta
     * directa devuelve cero filas SIN error y el ingreso respondia "codigo
     * incorrecto" sin haber verificado nada.
     */
    const empresas = await this.dataSource.query<
      Array<{ tenant_id: string; tenant_status: string }>
    >(`SELECT * FROM tenant_por_codigo_de_empresa($1)`, [input.tenantSlug]);
    const empresa = empresas[0]
      ? { id: empresas[0].tenant_id, status: empresas[0].tenant_status }
      : undefined;
    if (!empresa) {
      await this.recordFailedLogin(empresaHash, ipHash, politica);
      throw new UnauthorizedException('Código incorrecto');
    }

    const lookup = lookupDeCodigo(empresa.id, input.code, pepperDeCodigo());
    const filas = await this.dataSource.query<AuthIdentityRow[]>(
      `SELECT * FROM authenticate_login_code($1, $2)`,
      [empresa.id, lookup],
    );
    const guardias = filas.filter((row) => row.role_key === 'GUARDIA');
    const guardia = guardias[0];

    if (!guardia?.login_code_hash) {
      await this.recordFailedLogin(empresaHash, ipHash, politica);
      throw new UnauthorizedException('Código incorrecto');
    }

    const coincide = await verify(guardia.login_code_hash, input.code).catch(() => false);
    if (!coincide) {
      const bloqueado = await this.recordFailedLogin(empresaHash, ipHash, politica);
      if (bloqueado > 0) {
        throw new HttpException(
          {
            code: 'DEMASIADOS_INTENTOS',
            message: mensajeDeBloqueo(bloqueado),
            retryAfterSeconds: bloqueado,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException('Código incorrecto');
    }

    await this.clearFailedLogin(empresaHash);

    if (empresa.status !== 'active') {
      throw new ForbiddenException({
        code: 'TENANT_SUSPENDED',
        message: 'Tu organización está suspendida. Contacta al administrador de la plataforma.',
      });
    }

    return this.createSession(guardia, device);
  }

  private async assertLoginNotLocked(identityHash: string, ipHash: string): Promise<void> {
    if (this.redis.status === 'wait') await this.redis.connect();
    // TTL en vez de EXISTS: cuesta lo mismo y permite decir cuantos minutos
    // faltan. Un bloqueo sin plazo es indistinguible de una cuenta rota.
    const [porIdentidad, porIp] = await Promise.all([
      this.redis.ttl(`auth:login-lock:identity:${identityHash}`),
      this.redis.ttl(`auth:login-lock:ip:${ipHash}`),
    ]);
    const restante = Math.max(porIdentidad, porIp);
    if (restante > 0) {
      throw new HttpException(
        {
          code: 'DEMASIADOS_INTENTOS',
          message: mensajeDeBloqueo(restante),
          retryAfterSeconds: restante,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Devuelve los SEGUNDOS que dura el bloqueo, o 0 si todavia no hay bloqueo.
   * Antes devolvia un booleano y el usuario recibia "revisa tus credenciales"
   * estando bloqueado: seguia probando, y cada intento escalaba el castigo
   * hasta una hora. Saber cuanto falta es lo que corta ese circulo.
   */
  private async recordFailedLogin(
    identityHash: string,
    ipHash: string,
    policy: LoginSecurityPolicy,
  ): Promise<number> {
    const now = Date.now();
    const member = `${now}:${randomUUID()}`;
    const script = `
      local now = tonumber(ARGV[1])
      local window_start = now - (tonumber(ARGV[2]) * 1000)
      for index = 1, 2 do
        redis.call('ZREMRANGEBYSCORE', KEYS[index], '-inf', window_start)
        redis.call('ZADD', KEYS[index], now, ARGV[3])
        redis.call('EXPIRE', KEYS[index], ARGV[2])
      end
      local identity_count = redis.call('ZCARD', KEYS[1])
      local ip_count = redis.call('ZCARD', KEYS[2])
      local identity_locked = 0
      if identity_count >= tonumber(ARGV[4]) then
        local level = redis.call('INCR', KEYS[5])
        redis.call('EXPIRE', KEYS[5], ARGV[6])
        local duration = math.min(
          tonumber(ARGV[5]) * math.pow(2, level - 1),
          tonumber(ARGV[6])
        )
        redis.call('SET', KEYS[3], '1', 'EX', math.floor(duration))
        redis.call('DEL', KEYS[1])
        identity_locked = 1
      end
      if ip_count >= tonumber(ARGV[4]) * 10 then
        redis.call('SET', KEYS[4], '1', 'EX', ARGV[5])
        redis.call('DEL', KEYS[2])
      end
      if identity_locked == 1 then
        return redis.call('TTL', KEYS[3])
      end
      return 0
    `;
    const locked = await this.redis.eval(
      script,
      5,
      `auth:login-attempts:identity:${identityHash}`,
      `auth:login-attempts:ip:${ipHash}`,
      `auth:login-lock:identity:${identityHash}`,
      `auth:login-lock:ip:${ipHash}`,
      `auth:login-lock-level:${identityHash}`,
      now,
      policy.windowSeconds,
      member,
      policy.maxAttempts,
      policy.baseLockSeconds,
      policy.maxLockSeconds,
    );
    // El script devuelve los segundos que faltan, o 0 si no quedo bloqueado.
    return Number(locked) > 0 ? Number(locked) : 0;
  }

  /**
   * Levanta el bloqueo por intentos fallidos de un usuario.
   *
   * Antes no habia forma de hacerlo: el contador solo se limpiaba con un login
   * exitoso, y estando bloqueado no se puede iniciar sesion. Un guardia que se
   * equivoca cinco veces al empezar el turno quedaba hasta una hora afuera con
   * su supervisor mirando sin poder ayudarlo.
   *
   * Se limpian TODAS sus formas de identificarse —correo y nombre de usuario—
   * porque el bloqueo se guarda por lo que la persona escribio, no por su id.
   */
  async desbloquearAcceso(
    userId: string,
    tenantId: string | null,
  ): Promise<{ identidadesLiberadas: number }> {
    if (this.redis.status === 'wait') await this.redis.connect();
    // `users` tiene RLS: sin fijar el tenant en la conexion la consulta vuelve
    // vacia y el desbloqueo dice haber hecho algo sin hacer nada. Se fija en
    // una transaccion propia, como el resto de los servicios que leen fuera
    // del ciclo normal de peticion.
    const filas = await this.conTenant(tenantId, (runner) =>
      runner.manager.query<Array<{ email: string | null; username: string | null }>>(
        'SELECT email, username FROM users WHERE id = $1',
        [userId],
      ),
    );
    const identidades = [filas[0]?.email, filas[0]?.username].filter(
      (valor): valor is string => typeof valor === 'string' && valor.length > 0,
    );
    if (identidades.length === 0) return { identidadesLiberadas: 0 };

    const claves = identidades.flatMap((identidad) => {
      const hash = createHash('sha256').update(identidad).digest('hex');
      return [
        `auth:login-lock:identity:${hash}`,
        `auth:login-attempts:identity:${hash}`,
        `auth:login-lock-level:${hash}`,
      ];
    });
    await this.redis.del(...claves);
    return { identidadesLiberadas: identidades.length };
  }

  /** Corre una lectura con el tenant fijado, para que RLS deje verla. */
  private async conTenant<T>(
    tenantId: string | null,
    leer: (runner: QueryRunner) => Promise<T>,
  ): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.manager.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true)`,
        [tenantId ?? ''],
      );
      const resultado = await leer(runner);
      await runner.rollbackTransaction();
      return resultado;
    } catch (error) {
      await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  private async clearFailedLogin(identityHash: string): Promise<void> {
    await this.redis.del(
      `auth:login-attempts:identity:${identityHash}`,
      `auth:login-lock-level:${identityHash}`,
    );
  }

  async logout(refreshToken?: string, companyToken?: string): Promise<void> {
    if (!refreshToken) return;
    if (this.redis.status === 'wait') await this.redis.connect();
    const refreshHash = createHash('sha256').update(refreshToken).digest('hex');
    const serialized = await this.redis.get(`auth:refresh:${refreshHash}`);
    if (!serialized) {
      if (!companyToken || !/^[\w-]{43}$/.test(companyToken)) return;
      const [receipt, family] = await this.redis.mget(
        `auth:guard-refresh-receipt:${refreshHash}`, `auth:used-refresh:${refreshHash}`,
      );
      if (family && receipt?.startsWith(`${companyContextKey(companyToken)}:`)) await this.revokeFamily(family);
      return;
    }
    try {
      const stored = JSON.parse(serialized) as RefreshSession;
      if(stored.role==='GUARDIA') await this.recordGuardExit(stored).catch(()=>{
        this.logger.warn(JSON.stringify({event:'guard_exit_not_recorded',tenant_id:stored.tenantId}));
      });
      await this.revokeFamily(stored.familyId);
    } catch {
      await this.redis.del(`auth:refresh:${refreshHash}`);
    }
  }

  async refresh(refreshToken?: string, companyToken?: string): Promise<AuthenticatedSession> {
    if (!refreshToken) throw new UnauthorizedException('Sesión inválida o expirada');
    if (this.redis.status === 'wait') await this.redis.connect();

    const refreshHash = createHash('sha256').update(refreshToken).digest('hex');
    const companyKey = companyToken && /^[\w-]{43}$/.test(companyToken) ? companyContextKey(companyToken) : '';
    // Un valor aleatorio nuevo por rotación impide derivar las rotaciones futuras.
    const nonce = randomBytes(32).toString('base64url');
    const proposed = companyKey ? successorToken(refreshToken, companyToken!, nonce) : '';
    const proposedHash = proposed && createHash('sha256').update(proposed).digest('hex');
    const consumeScript = `
      local stored = redis.call('GET', KEYS[1])
      if stored then
        local session = cjson.decode(stored)
        if redis.call('EXISTS', 'auth:revoked-family:' .. session.familyId) == 1 then
          return {'missing', ''}
        end
        if session.companyKey and (session.companyKey ~= ARGV[3] or redis.call('EXISTS', ARGV[3]) == 0) then
          return {'missing', ''}
        end
        redis.call('DEL', KEYS[1])
        redis.call('SET', KEYS[2], session.familyId, 'EX', ARGV[1])
        redis.call('SET', KEYS[3], '1', 'EX', ARGV[2])
        if session.role == 'GUARDIA' then
          local ctx = ARGV[3] ~= '' and redis.call('GET', ARGV[3])
          if ctx and cjson.decode(ctx).tenantId == session.tenantId then
            -- Registrar sucesor y recibo en la misma operación: incluso si el
            -- proceso termina antes del Set-Cookie, el teléfono puede reintentar.
            session.companyKey = ARGV[3]
            local family = 'auth:family:' .. session.familyId
            redis.call('SET', 'auth:refresh:' .. ARGV[5], cjson.encode(session), 'EX', ARGV[1])
            redis.call('SREM', family, ARGV[6])
            redis.call('SADD', family, ARGV[5])
            redis.call('EXPIRE', family, ARGV[1])
            redis.call('EXPIRE', 'auth:session:' .. session.familyId, ARGV[1])
            redis.call('EXPIRE', 'auth:user-sessions:' .. session.userId, ARGV[1])
            redis.call('SET', KEYS[4], ARGV[3] .. ':' .. ARGV[4], 'EX', ARGV[1])
            return {'bound', stored, ARGV[4]}
          end
        end
        return {'valid', stored}
      end
      local reused_family = redis.call('GET', KEYS[2])
      if reused_family then
        if redis.call('EXISTS', 'auth:revoked-family:' .. reused_family) == 1 then
          return {'missing', ''}
        end
        local receipt = redis.call('GET', KEYS[4])
        if receipt then
          local prefix = ARGV[3] .. ':'
          if ARGV[3] ~= '' and string.sub(receipt, 1, #prefix) == prefix
            and redis.call('EXISTS', ARGV[3]) == 1 then
            return {'retry', reused_family, string.sub(receipt, #prefix + 1)}
          end
          return {'overlap', ''}
        end
        if redis.call('EXISTS', KEYS[3]) == 1 then return {'overlap', ''} end
        return {'reused', reused_family}
      end
      return {'missing', ''}
    `;
    const consumed = (await this.redis.eval(
      consumeScript,
      4,
      `auth:refresh:${refreshHash}`,
      `auth:used-refresh:${refreshHash}`,
      `auth:refresh-in-progress:${refreshHash}`,
      `auth:guard-refresh-receipt:${refreshHash}`,
      REFRESH_TTL_SECONDS,
      REFRESH_OVERLAP_SECONDS,
      companyKey,
      nonce,
      proposedHash,
      refreshHash,
    )) as ['valid' | 'bound' | 'retry' | 'overlap' | 'reused' | 'missing', string, string?];

    const successor = consumed[2] && companyToken
      ? successorToken(refreshToken, companyToken, consumed[2])
      : undefined;
    if (consumed[0] === 'retry' && successor) {
      const hash = createHash('sha256').update(successor).digest('hex');
      const live = await this.redis.get(`auth:refresh:${hash}`);
      if (live) {
        const current = JSON.parse(live) as RefreshSession;
        if (current.role === 'GUARDIA' && current.familyId === consumed[1]) {
          this.logger.log(JSON.stringify({ event: 'guard_refresh_recovered', tenant_id: current.tenantId }));
          return this.sessionCredentials(current, successor);
        }
      }
    }

    if (consumed[0] === 'overlap' || consumed[0] === 'retry') {
      throw new ConflictException({
        code: 'SESSION_REFRESH_IN_PROGRESS',
        message: 'La sesión se está renovando. Intenta nuevamente en unos segundos.',
      });
    }
    if (consumed[0] === 'reused') {
      await this.revokeFamily(consumed[1]);
      this.logger.warn(JSON.stringify({ event: 'refresh_token_reuse', family_revoked: true }));
      throw new UnauthorizedException('Sesión inválida o expirada');
    }
    if (consumed[0] !== 'valid' && consumed[0] !== 'bound') {
      throw new UnauthorizedException('Sesión inválida o expirada');
    }

    let stored: RefreshSession;
    try {
      stored = JSON.parse(consumed[1]) as RefreshSession;
    } catch {
      throw new UnauthorizedException('Sesión inválida o expirada');
    }
    if (!ROLES.includes(stored.role)) {
      throw new UnauthorizedException('Sesión inválida o expirada');
    }

    if (consumed[0] === 'bound' && successor) return this.sessionCredentials(stored, successor);
    const session = await this.getStoredSession(stored.familyId);
    return this.rotateSession(stored, session);
  }

  /**
   * Reemite credenciales para una sesión que YA existe, sin volver a pedir la
   * contraseña. Lo usa el traspaso al WebView (#37): entra a la misma familia
   * que el shell, así el teléfono sigue siendo un solo dispositivo en la lista
   * de sesiones y cerrar sesión o revocarla mata a los dos a la vez.
   *
   * Falla cerrado si la sesión ya no está en Redis o si las credenciales
   * presentadas no coinciden exactamente con lo que el servidor guardó: eso es
   * lo que ata el traspaso al usuario que lo pidió.
   */
  async issueForExistingSession(claims: {
    userId: string;
    tenantId: string | null;
    role: Role;
    familyId: string;
  }): Promise<AuthenticatedSession> {
    const session = await this.getStoredSession(claims.familyId);
    if (
      !session ||
      session.userId !== claims.userId ||
      session.tenantId !== claims.tenantId ||
      session.role !== claims.role ||
      !ROLES.includes(session.role)
    ) {
      throw new UnauthorizedException('Sesión inválida o expirada');
    }

    return this.issueSession(
      {
        sub: claims.userId,
        tenant_id: claims.tenantId,
        role: claims.role,
        sid: claims.familyId,
      },
      { ...session, lastUsedAt: new Date().toISOString() },
    );
  }

  private async lookupIdentity(identity: string): Promise<AuthIdentityRow[]> {
    const rows =
      (await this.dataSource.query<AuthIdentityRow[]>(
        `SELECT * FROM authenticate_identity($1)`,
        [identity],
      )) ?? [];
    return rows.filter((row) => ROLES.includes(row.role_key));
  }

  private selectMembership(
    rows: AuthIdentityRow[],
    tenantId?: string,
    tenantSlug?: string,
  ): AuthIdentityRow | undefined {
    const platform = rows.find((row) => row.is_platform_role);
    if (platform) return platform;
    if (tenantId) return rows.find((row) => row.tenant_id === tenantId);
    if (tenantSlug) return rows.find((row) => row.tenant_slug === tenantSlug);
    return rows.length === 1 ? rows[0] : undefined;
  }

  private initialSupervisorMembership(rows: AuthIdentityRow[], authenticatedUserId?: string) {
    // The initial web company is just a starting point. The panel switches
    // between the user's authorized companies through the existing endpoint.
    if (!rows.every(row => row.role_key === 'SUPERVISOR' && row.user_id === authenticatedUserId)) {
      return undefined;
    }
    return [...rows].sort((a, b) => (a.tenant_slug ?? '').localeCompare(b.tenant_slug ?? ''))[0];
  }

  /**
   * Un codigo de empresa que no corresponde a esta cuenta NO cae en la lista
   * para elegir: se responde el error y nada mas.
   *
   * Son dos motivos distintos y los dos importan. Para el guardia, "ese codigo
   * no es el tuyo" es accionable y "elegi de esta lista" lo devuelve justo al
   * paso que el codigo venia a evitar. Y hacia afuera, listar las empresas de
   * alguien porque se adivino mal un codigo regala el mapa de clientes a quien
   * tenga una tarjeta prestada.
   */
  private assertTenantSlugPertenece(
    rows: AuthIdentityRow[],
    tenantSlug: string | undefined,
    seleccionada: AuthIdentityRow | undefined,
  ): void {
    if (!tenantSlug || seleccionada) return;
    if (rows.some((row) => row.is_platform_role)) return;
    throw new ForbiddenException({
      code: 'TENANT_CODE_MISMATCH',
      message: 'Ese código de empresa no corresponde a tu cuenta. Revísalo con tu supervisor.',
    });
  }

  async listSessions(userId: string, currentFamilyId: string) {
    if (this.redis.status === 'wait') await this.redis.connect();
    const familyIds = await this.redis.smembers(`auth:user-sessions:${userId}`);
    if (!familyIds.length) return [];
    const serialized = await this.redis.mget(
      familyIds.map((familyId) => `auth:session:${familyId}`),
    );
    const sessions = serialized.flatMap((value) => {
      if (!value) return [];
      try {
        const session = JSON.parse(value) as StoredSession;
        return [{
          id: session.familyId,
          device: session.device,
          createdAt: session.createdAt,
          lastUsedAt: session.lastUsedAt,
          current: session.familyId === currentFamilyId,
        }];
      } catch {
        return [];
      }
    });
    return sessions.toSorted((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt));
  }

  async revokeSession(userId: string, familyId: string): Promise<boolean> {
    const session = await this.getStoredSession(familyId);
    if (!session || session.userId !== userId) return false;
    await this.revokeFamily(familyId);
    return true;
  }

  async revokeAllSessions(userId: string): Promise<number> {
    if (this.redis.status === 'wait') await this.redis.connect();
    const familyIds = await this.redis.smembers(`auth:user-sessions:${userId}`);
    await Promise.all(familyIds.map((familyId) => this.revokeFamily(familyId)));
    return familyIds.length;
  }

  private async createSession(
    identity: Pick<AuthIdentityRow, 'user_id'|'tenant_id'|'role_key'>,
    device: string,
    companyToken?: string,
    siteId?: string,
  ): Promise<AuthenticatedSession> {
    // Conecta de forma diferida para que readiness pueda informar Redis caído sin
    // impedir que Nest construya el módulo.
    if (this.redis.status === 'wait') await this.redis.connect();
    const familyId = randomUUID();
    const payload = {
      sub: identity.user_id,
      tenant_id: identity.tenant_id,
      role: identity.role_key satisfies Role,
      sid: familyId,
    };
    const now = new Date().toISOString();
    if (!siteId && identity.role_key==='GUARDIA' && identity.tenant_id) {
      siteId=await this.defaultGuardSite(identity.tenant_id,identity.user_id);
    }
    const session = await this.issueSession(payload, {
      familyId,
      userId: identity.user_id,
      tenantId: identity.tenant_id,
      role: identity.role_key,
      device: device.slice(0, 180),
      createdAt: now,
      lastUsedAt: now,
      ...(siteId ? {siteId} : {}),
    }, companyToken ? companyContextKey(companyToken) : undefined);
    if (identity.role_key === 'GUARDIA' && identity.tenant_id) {
      await this.recordGuardEntrance(identity.tenant_id, identity.user_id, now, familyId, siteId).catch(error=>{
        this.logger.warn(JSON.stringify({event:'guard_entrance_not_recorded',tenant_id:identity.tenant_id,
          code:(error as {code?:string}).code}));
      });
    }
    return session;
  }

  private async defaultGuardSite(tenantId:string,userId:string) {
    return this.conTenant(tenantId,async runner=>{
      const [site]=await runner.manager.query<Array<{id:string}>>(DEFAULT_GUARD_SITE,[userId]);
      return site?.id;
    });
  }

  private async recordGuardEntrance(tenantId: string, userId: string, enteredAt: string, sessionId:string, siteId?:string) {
    return this.dataSource.transaction(async manager => {
      await manager.query("SELECT set_config('app.tenant_id',$1,true),set_config('statement_timeout','800',true)", [tenantId]);
      await manager.query(`INSERT INTO guard_login_presence(tenant_id,guard_id,entered_at,session_id,site_id) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT(tenant_id,guard_id) DO UPDATE SET entered_at=EXCLUDED.entered_at,session_id=EXCLUDED.session_id,
          site_id=EXCLUDED.site_id,exited_at=NULL WHERE guard_login_presence.entered_at<=EXCLUDED.entered_at`,
      [tenantId,userId,enteredAt,sessionId,siteId??null]);

      // The tenant-wide row keeps older servers compatible during a rollback.
      if (siteId) {
        await manager.query(`INSERT INTO guard_site_presence (tenant_id, guard_id, site_id, entered_at, session_id)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (tenant_id, guard_id, site_id) DO UPDATE SET entered_at=EXCLUDED.entered_at,
            session_id=EXCLUDED.session_id, exited_at=NULL
          WHERE guard_site_presence.entered_at<=EXCLUDED.entered_at`, [tenantId, userId, siteId, enteredAt, sessionId]);
      }
    });
  }

  private async recordGuardExit({tenantId,userId,familyId}:Pick<RefreshSession,'tenantId'|'userId'|'familyId'>) {
    if(!tenantId) return;
    await this.dataSource.transaction(async manager=>{
      await manager.query("SELECT set_config('app.tenant_id',$1,true)",[tenantId]);
      await manager.query(`UPDATE guard_login_presence SET exited_at=now()
        WHERE guard_id=$1 AND session_id=$2 AND exited_at IS NULL`,[userId,familyId]);
      await manager.query(`UPDATE guard_site_presence SET exited_at=now()
        WHERE guard_id=$1 AND session_id=$2 AND exited_at IS NULL`, [userId, familyId]);
    });
  }

  private rotateSession(
    stored: RefreshSession,
    session: StoredSession | null,
  ): Promise<AuthenticatedSession> {
    const now = new Date().toISOString();
    return this.issueSession({
      sub: stored.userId,
      tenant_id: stored.tenantId,
      role: stored.role,
      sid: stored.familyId,
    }, session
      ? { ...session, lastUsedAt: now }
      : {
          familyId: stored.familyId,
          userId: stored.userId,
          tenantId: stored.tenantId,
          role: stored.role,
          device: 'Dispositivo desconocido',
          createdAt: now,
          lastUsedAt: now,
          ...(stored.siteId ? {siteId:stored.siteId} : {}),
        });
  }

  private async issueSession(payload: {
    sub: string;
    tenant_id: string | null;
    role: Role;
    sid: string;
  }, session: StoredSession, companyKey?: string): Promise<AuthenticatedSession> {
    const refreshToken = randomBytes(48).toString('base64url');
    const refreshHash = createHash('sha256').update(refreshToken).digest('hex');

    const serialized = JSON.stringify({
        companyKey,
        familyId: payload.sid,
        userId: payload.sub,
        tenantId: payload.tenant_id,
        role: payload.role,
        siteId: session.siteId,
      });
    const familyKey = `auth:family:${payload.sid}`;
    const issueScript = `
      if redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
      redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
      redis.call('SADD', KEYS[2], ARGV[3])
      redis.call('EXPIRE', KEYS[2], ARGV[2])
      redis.call('SET', KEYS[4], ARGV[4], 'EX', ARGV[2])
      redis.call('SADD', KEYS[5], ARGV[5])
      redis.call('EXPIRE', KEYS[5], ARGV[2])
      return 1
    `;
    const issued = await this.redis.eval(
      issueScript,
      5,
      `auth:refresh:${refreshHash}`,
      familyKey,
      `auth:revoked-family:${payload.sid}`,
      `auth:session:${payload.sid}`,
      `auth:user-sessions:${payload.sub}`,
      serialized,
      REFRESH_TTL_SECONDS,
      refreshHash,
      JSON.stringify(session),
      payload.sid,
    );
    if (Number(issued) !== 1) {
      throw new UnauthorizedException('Sesión inválida o expirada');
    }

    return this.sessionCredentials(session, refreshToken);
  }

  private async sessionCredentials(session: RefreshSession, refreshToken: string): Promise<AuthenticatedSession> {
    const payload = { sub: session.userId, tenant_id: session.tenantId, role: session.role, sid: session.familyId,
      ...(session.siteId ? {site_id:session.siteId} : {}) };
    const accessToken = await this.jwt.signAsync(payload, { expiresIn: ACCESS_TTL_SECONDS });
    return {
      accessToken,
      refreshToken,
      expiresIn: ACCESS_TTL_SECONDS,
      user: {
        id: payload.sub,
        tenantId: payload.tenant_id,
        tenantName: null,
        role: payload.role,
      },
    };
  }

  private async revokeFamily(familyId: string): Promise<void> {
    const revokeScript = `
      local hashes = redis.call('SMEMBERS', KEYS[1])
      for _, hash in ipairs(hashes) do
        redis.call('DEL', 'auth:refresh:' .. hash)
      end
      local stored_session = redis.call('GET', KEYS[3])
      if stored_session then
        local session = cjson.decode(stored_session)
        redis.call('SREM', 'auth:user-sessions:' .. session.userId, ARGV[2])
      end
      redis.call('DEL', KEYS[1])
      redis.call('DEL', KEYS[3])
      redis.call('SET', KEYS[2], '1', 'EX', ARGV[1])
      return #hashes
    `;
    await this.redis.eval(
      revokeScript,
      3,
      `auth:family:${familyId}`,
      `auth:revoked-family:${familyId}`,
      `auth:session:${familyId}`,
      REFRESH_TTL_SECONDS,
      familyId,
    );
  }

  private async getStoredSession(familyId: string): Promise<StoredSession | null> {
    if (this.redis.status === 'wait') await this.redis.connect();
    const serialized = await this.redis.get(`auth:session:${familyId}`);
    if (!serialized) return null;
    try {
      return JSON.parse(serialized) as StoredSession;
    } catch {
      return null;
    }
  }
}
