import { CommittedConflictException } from './committed-conflict.exception';
import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
  RequestTimeoutException,
  ServiceUnavailableException,
  SetMetadata,
  UnauthorizedException,
  UseInterceptors,
  applyDecorators,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FileInterceptor } from '@nestjs/platform-express';
import { isUUID } from 'class-validator';
import type { Request } from 'express';
import { defer, finalize, from, lastValueFrom, type Observable } from 'rxjs';
import { DataSource } from 'typeorm';
import { DEFAULT_GUARD_SITE } from '../../auth/guard-site';
import { requestLogContext } from '../../observability/request-context';

import {
  SKIP_TENANT_CONTEXT,
} from './skip-tenant-context.decorator';
import { SupportAccessService } from '../../platform-data/support-access.service';
import { TenantContextService } from './tenant-context.service';

interface AuthenticatedRequest extends Request {
  user?: {
    sub?: string;
    tenant_id?: string;
    role?: string;
    site_id?: string;
  };
}

const TENANT_AFTER_UPLOAD = Symbol('tenantAfterUpload');

function assertOpenRequest(request: Request) {
  if (request.aborted || (request.destroyed && !request.complete)) {
    throw new RequestTimeoutException('La carga se interrumpió. Vuelve a intentarlo.');
  }
}

@Injectable()
export class TenantContextInterceptor implements NestInterceptor {
  constructor(
    private readonly dataSource: DataSource,
    private readonly context: TenantContextService,
    private readonly reflector: Reflector,
    private readonly support: SupportAccessService,
  ) {}

  async intercept(
    executionContext: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    if (this.reflector.get<boolean>(TENANT_AFTER_UPLOAD, executionContext.getHandler())) {
      assertOpenRequest(executionContext.switchToHttp().getRequest<Request>());
      return next.handle();
    }
    return this.withTenant(executionContext, next);
  }

  async withTenant(
    executionContext: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_TENANT_CONTEXT, [
      executionContext.getHandler(),
      executionContext.getClass(),
    ]);

    if (skip) {
      return next.handle();
    }

    const request = executionContext.switchToHttp().getRequest<AuthenticatedRequest>();
    assertOpenRequest(request);
    const userId = request.user?.sub;
    const tenantId = request.user?.tenant_id;

    if (!userId || !isUUID(userId)) {
      throw new UnauthorizedException('Se requiere una sesion valida');
    }

    // Acceso de soporte (#109): el SUPERADMIN no tiene tenant en su sesion, pero
    // puede entrar a UNA empresa presentando una ventana de soporte vigente que
    // el mismo abrio con motivo y vencimiento. No es un bypass: RLS sigue
    // activo, y la politica lo deja ver solo ese tenant a traves de
    // app_has_audited_support_access().
    // headers[...] y no header(...): funciona igual con Express y con un
    // objeto plano, que es como lo construyen los tests.
    const supportAccessId = request.headers?.['x-support-access-id'];
    if (!tenantId && supportAccessId) {
      if (typeof supportAccessId !== 'string' || !isUUID(supportAccessId)) {
        throw new UnauthorizedException('El identificador de acceso de soporte no es valido');
      }
      const soporteTenant = await this.support.resolve(supportAccessId, userId);
      if (!soporteTenant) {
        throw new ForbiddenException('El acceso de soporte no existe, ya vencio o fue cerrado');
      }
      return from(
        this.executeInTenantTransaction(request, userId, soporteTenant, next, supportAccessId),
      );
    }

    if (!tenantId || !isUUID(tenantId)) {
      throw new UnauthorizedException('Se requiere una sesion con tenant valido');
    }

    const site = request.user?.role==='GUARDIA' ? request.user.site_id??null : undefined;
    return from(this.executeInTenantTransaction(request, userId, tenantId, next, undefined, site));
  }

  private async executeInTenantTransaction(
    request: Request,
    userId: string,
    tenantId: string,
    next: CallHandler,
    supportAccessId?: string,
    guardSiteId?: string|null,
  ): Promise<unknown> {
    const queryRunner = this.dataSource.createQueryRunner();
    const log = requestLogContext.current();
    const waitingSince = performance.now();
    try {
      await queryRunner.connect();
    } catch {
      log.tenantConnectionWaitMs = Math.round(performance.now() - waitingSince);
      throw new ServiceUnavailableException('No pudimos conectar con la base de datos. Vuelve a intentarlo.');
    }
    const acquiredAt = performance.now();
    log.tenantConnectionWaitMs = Math.round(acquiredAt - waitingSince);
    let result: unknown;

    try {
      assertOpenRequest(request);
      await queryRunner.startTransaction();
      // El tercer valor es lo que activa app_has_audited_support_access() en las
      // politicas RLS. Sin acceso de soporte va vacio y la funcion devuelve
      // false, que es el comportamiento normal.
      await queryRunner.query(
        `SELECT
          set_config('app.tenant_id', $1, true),
          set_config('app.user_id', $2, true),
          set_config('app.support_access_id', $3, true)`,
        [tenantId, userId, supportAccessId ?? ''],
      );

      // El mismo UUID ya puesto con SET LOCAL entra al AsyncLocalStorage. No
      // existe un tenant separado suministrado por RulesService o por el cliente.
      // Soporte auditado conserva el camino fail-safe: opera bajo RLS, pero no
      // comparte cache con una sesion tenant ordinaria.
      const operation = () => {
        assertOpenRequest(request);
        return lastValueFrom(next.handle());
      };
      if(guardSiteId===null) {
        const [site]=await queryRunner.manager.query<Array<{id:string}>>(DEFAULT_GUARD_SITE,[userId]);
        guardSiteId=site?.id;
      }
      result = await (supportAccessId
        ? this.context.run(queryRunner, operation)
        : guardSiteId
          ? this.context.run(queryRunner,tenantId,operation,guardSiteId)
          : this.context.run(queryRunner, tenantId, operation)
      ).catch((error: unknown) => {
        if (error instanceof CommittedConflictException) return error;
        throw error;
      });
      await queryRunner.commitTransaction();
    } catch (error) {
      try {
        if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();
      } finally {
        this.context.transactionRolledBack(queryRunner);
      }
      throw error;
    } finally {
      log.tenantTransactionMs = Math.round(performance.now() - acquiredAt);
      await queryRunner.release();
    }

    // Algunos callbacks necesitan su propia transacción. La conexión del
    // request debe volver al pool antes de esperar esos callbacks.
    await this.context.transactionCommitted(queryRunner);

    if (result instanceof CommittedConflictException) throw result;
    return result;
  }
}

@Injectable()
export class TenantAfterUploadInterceptor implements NestInterceptor {
  constructor(private readonly tenant: TenantContextInterceptor) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    return this.tenant.withTenant(context, next);
  }
}

@Injectable()
export class TenantUploadSlotsInterceptor implements NestInterceptor {
  // Limita los archivos en memoria con independencia del pool PostgreSQL.
  private active = 0;
  private readonly maxUploads = 6;

  intercept(context: ExecutionContext, next: CallHandler) {
    return defer(() => {
      assertOpenRequest(context.switchToHttp().getRequest<Request>());
      if (this.active >= this.maxUploads) {
        throw new ServiceUnavailableException('Hay varias fotos enviándose. Vuelve a intentarlo en unos segundos.');
      }
      this.active += 1;
      return defer(() => next.handle()).pipe(finalize(() => { this.active -= 1; }));
    });
  }
}

/** Recibe el archivo antes de reservar una conexión PostgreSQL. Los guards
 * se ejecutan primero y el handler conserva su contexto RLS habitual. */
export function TenantUpload(field: string, options: Parameters<typeof FileInterceptor>[1]) {
  return applyDecorators(
    SetMetadata(TENANT_AFTER_UPLOAD, true),
    UseInterceptors(TenantUploadSlotsInterceptor, FileInterceptor(field, options), TenantAfterUploadInterceptor),
  );
}
