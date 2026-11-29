import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { BillingCapacityFilter } from './billing-capacity.filter';
import { AuthModule } from '../auth/auth.module';
import { DatabaseModule } from '../database/database.module';
import { MailModule } from '../mail/mail.module';
import { BillingController, BillingWebhookController, PlatformBillingController } from './billing.controller';
import { BillingConnectorService } from './billing-connector.service';
import { BillingService } from './billing.service';
import { MercadoPago } from './mercado-pago';

@Module({
  imports: [DatabaseModule, AuthModule, MailModule],
  controllers: [BillingController, PlatformBillingController, BillingWebhookController],
  providers: [BillingService, MercadoPago, BillingConnectorService, { provide: APP_FILTER, useClass: BillingCapacityFilter }],
})
export class BillingModule {}
