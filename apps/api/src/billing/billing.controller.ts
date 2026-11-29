import {
  Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Put, Req, StreamableFile,
  UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { AllowBillingOnly } from '../auth/decorators/billing-only.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { TenantScope } from '../auth/decorators/tenant-scope.decorator';
import type { AuthenticatedUser } from '../auth/auth.guard';
import { SkipTenantContext } from '../database/tenant-context/skip-tenant-context.decorator';
import { BillingConnectorService } from './billing-connector.service';
import { BillingService } from './billing.service';

type AuthenticatedRequest = Request & { user: AuthenticatedUser };

@Controller('billing')
@TenantScope()
@AllowBillingOnly()
@Permissions('tenant:security:manage')
@SkipTenantContext()
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  overview(@Req() req: AuthenticatedRequest) { return this.billing.overview(req.user); }

  @Put('profile')
  profile(@Req() req: AuthenticatedRequest, @Body() body: unknown) {
    return this.billing.saveProfile(req.user, body);
  }

  @Post('subscription')
  checkout(@Req() req: AuthenticatedRequest, @Body() body: unknown) {
    return this.billing.checkout(req.user, body);
  }

  @Post('subscription/sync')
  @HttpCode(200)
  async sync(@Req() req: AuthenticatedRequest) {
    await this.billing.refreshSubscription(req.user);
    return { synced: true };
  }

  @Post('subscription/cancel')
  @HttpCode(200)
  async cancel(@Req() req: AuthenticatedRequest) {
    await this.billing.cancel(req.user);
    return { cancelled: true };
  }

  @Get('documents/:id')
  @Header('Cache-Control', 'no-store')
  async document(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const file = await this.billing.document(req.user, id);
    return new StreamableFile(file.tax_pdf, {
      type: 'application/pdf',
      disposition: `attachment; filename="factura-sentrycore-${file.tax_folio}.pdf"`,
      length: file.tax_pdf.length,
    });
  }
}

@Controller('platform/billing')
@Permissions('platform:tenants:manage')
@SkipTenantContext()
export class PlatformBillingController {
  constructor(private readonly billing: BillingService, private readonly connector: BillingConnectorService) {}

  @Get('connector')
  @Header('Cache-Control', 'no-store')
  config() { return this.connector.publicStatus(); }

  @Put('connector')
  @Header('Cache-Control', 'no-store')
  saveConfig(@Req() req: AuthenticatedRequest, @Body() body: unknown) {
    return this.connector.save(req.user.sub, body);
  }

  @Get('documents')
  @Header('Cache-Control', 'no-store')
  documents(@Req() req: AuthenticatedRequest) { return this.billing.documents(req.user.sub); }

  @Post('documents/:id')
  @UseInterceptors(FileInterceptor('document', { limits: {
    fileSize: 4 * 1024 * 1024, files: 1, fields: 1, fieldSize: 32, parts: 2,
  } }))
  attach(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string,
    @Body('folio') folio: unknown, @UploadedFile() file?: { buffer: Buffer; mimetype: string }) {
    return this.billing.attach(req.user.sub, id, folio, file);
  }

  @Post('documents/:id/notify')
  notify(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.billing.notify(req.user.sub, id);
  }
}

@Controller('billing/webhooks')
@SkipTenantContext()
export class BillingWebhookController {
  constructor(private readonly billing: BillingService) {}

  @Post('mercado-pago')
  @Public()
  @HttpCode(200)
  callback(@Req() req: Request) {
    const urlId = req.query['data.id'];
    const topic = req.query.type ?? req.body?.type;
    return this.billing.webhook(typeof urlId === 'string' ? urlId : '',
      req.get('x-request-id') ?? '', req.get('x-signature') ?? '', topic);
  }
}
