import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

import { SupportAccessService } from '../platform-data/support-access.service';
import { DATABASE_ENTITIES } from './data-source';
import {
  TenantAfterUploadInterceptor, TenantContextInterceptor, TenantUploadSlotsInterceptor,
} from './tenant-context/tenant-context.interceptor';
import { TenantContextService } from './tenant-context/tenant-context.service';
import { RuntimeDatabaseSecurity } from './runtime-security';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres',
        url: config.getOrThrow<string>('DATABASE_URL'),
        entities: DATABASE_ENTITIES,
        synchronize: false,
        migrationsRun: false,
        logging: false,
        extra: { connectionTimeoutMillis: 4_000 },
        invalidWhereValuesBehavior: {
          null: 'throw' as const,
          undefined: 'throw' as const,
        },
      }),
    }),
  ],
  providers: [
    RuntimeDatabaseSecurity,
    TenantContextService,
    SupportAccessService,
    Reflector,
    TenantContextInterceptor,
    TenantAfterUploadInterceptor,
    TenantUploadSlotsInterceptor,
    {
      provide: APP_INTERCEPTOR,
      useExisting: TenantContextInterceptor,
    },
  ],
  exports: [
    TenantContextService, TenantContextInterceptor, TenantAfterUploadInterceptor,
    TenantUploadSlotsInterceptor, SupportAccessService,
  ],
})
export class DatabaseModule {}
