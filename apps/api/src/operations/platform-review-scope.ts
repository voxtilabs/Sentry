import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { AuthenticatedUser } from '../auth/auth.guard';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';

@Injectable()
export class PlatformReviewScope {
  constructor(private readonly db: DataSource, private readonly context: TenantContextService) {}

  async run<T>(tenantId: string, actor: AuthenticatedUser, operation: () => Promise<T>): Promise<T> {
    if (actor.role !== 'SUPERADMIN') throw new ForbiddenException();
    const runner = this.db.createQueryRunner();
    try {
      await runner.connect();
      await runner.startTransaction();
      await runner.manager.query(
        "SELECT set_config('app.tenant_id','',true),set_config('app.user_id',$1,true),set_config('app.support_access_id','',true)",
        [actor.sub],
      );
      const [tenant] = await runner.manager.query<Array<{ id: string }>>(
        'SELECT id FROM platform_list_tenants($1) WHERE id=$2', [actor.sub, tenantId],
      );
      if (!tenant) throw new NotFoundException('Empresa no disponible.');
      await runner.manager.query("SELECT set_config('app.tenant_id',$1,true)", [tenant.id]);
      const result = await this.context.run(runner, tenant.id, operation);
      await runner.commitTransaction();
      await this.context.transactionCommitted(runner);
      return result;
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      this.context.transactionRolledBack(runner);
      throw error;
    } finally {
      await runner.release();
    }
  }
}
