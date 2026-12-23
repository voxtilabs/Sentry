import {
  BadRequestException, Body, Controller, Get, Header, HttpCode,
  HttpException, HttpStatus, Inject, Logger, Post, Req, ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type Redis from 'ioredis';
import { z } from 'zod';
import { Public } from '../auth/decorators/public.decorator';
import { MailService } from '../auth/mail.service';
import { AUTH_REDIS, esperarRedisAuth } from '../auth/redis.provider';
import { SkipTenantContext } from '../database/tenant-context/skip-tenant-context.decorator';
import { billingPrice } from '../billing/billing-model';
import { ProvisioningEmailAlreadyRegistered, ProvisioningService } from './provisioning.service';

export const TRIAL_LANDING_ORIGIN = 'https://sentry.voxtilabs.cl';
export const TRIAL_API_PATH = '/api/public-trial';
const TURNSTILE_ACTION = 'commercial_trial';
const textField = (max: number) => z.string().trim().min(2).max(max)
  .regex(/^[^<>\p{Cc}\p{Cf}\u2028\u2029]+$/u);
const requestSchema = z.object({
  givenName: textField(80),
  familyName: textField(80),
  company: textField(100),
  email: z.string().trim().max(254).email().transform(value => value.toLowerCase()),
  sites: z.number().int().min(1).max(1000),
  extraSupervisors: z.number().int().min(0).max(1000),
  whiteLabel: z.boolean(),
  turnstileToken: z.string().min(1).max(2048),
  website: z.literal(''),
}).strict();

@Controller('public-trial')
@SkipTenantContext()
@Public()
export class CommercialTrialController {
  private readonly logger = new Logger(CommercialTrialController.name);

  constructor(
    private readonly config: ConfigService,
    private readonly provisioning: ProvisioningService,
    @Inject(AUTH_REDIS) private readonly redis: Redis,
    private readonly mail: MailService,
  ) {}

  private settings() {
    const actor = this.config.get<string>('TRIAL_PROVISION_ACTOR_ID');
    const siteKey = this.config.get<string>('TRIAL_TURNSTILE_SITE_KEY');
    const secret = this.config.get<string>('TRIAL_TURNSTILE_SECRET_KEY');
    return actor && z.string().uuid().safeParse(actor).success && siteKey && secret
      ? { actor, siteKey, secret } : null;
  }

  @Get('config')
  @Header('Cache-Control', 'no-store')
  clientConfig() {
    return { siteKey: this.settings()?.siteKey ?? null };
  }

  @Post()
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  async requestTrial(@Body() body: unknown, @Req() request: Request) {
    const settings = this.settings();
    if (!settings) throw new ServiceUnavailableException('La solicitud en línea aún no está disponible.');
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success || !request.is('application/json') || request.get('origin') !== TRIAL_LANDING_ORIGIN) {
      throw new BadRequestException('Revisa los datos del formulario.');
    }
    const input = parsed.data;
    await this.verifyTurnstile(settings.secret, input.turnstileToken);

    try {
      await esperarRedisAuth(this.redis);
      const count = Number(await this.redis.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n",
        1, 'commercial-trial:requests', 3600,
      ));
      if (count > 150) {
        throw new HttpException('Intenta nuevamente más tarde.', HttpStatus.TOO_MANY_REQUESTS);
      }
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('Intenta nuevamente en unos minutos.');
    }

    const emailHash = createHash('sha256').update(input.email).digest('hex');
    const requestLock = 'commercial-trial:email:' + emailHash;
    const owner = randomUUID();
    try {
      if (!(await this.redis.set(requestLock, owner, 'EX', 3600, 'NX'))) return { accepted: true };
      const quote = this.formatQuote(input);
      await this.provisioning.altaCompleta(settings.actor, {
        slug: 'prueba-' + randomUUID(),
        legalName: input.company,
        displayName: input.company,
        planKey: 'base',
        admin: { email: input.email, givenName: input.givenName, familyName: input.familyName },
      }, quote);
    } catch (error) {
      if (error instanceof ProvisioningEmailAlreadyRegistered) {
        try {
          // La respuesta al navegador es idéntica. Solo el dueño del correo
          // recibe orientación para usar su cuenta, sin modificar su acceso.
          const result = await this.mail.trialExistingAccount(input.email,
            `trial-existing:${emailHash}:${Math.floor(Date.now() / 3_600_000)}`);
          if (result.estado === 'encolado') return { accepted: true };
        } catch {
          this.logger.warn(JSON.stringify({ event: 'commercial_trial_notice_enqueue_failed' }));
        }
        await this.unlock(requestLock, owner);
        return { accepted: true };
      }
      await this.unlock(requestLock, owner);
      throw new ServiceUnavailableException('No pudimos tramitar la solicitud. Intenta nuevamente.');
    }
    return { accepted: true };
  }

  private async unlock(key: string, owner: string) {
    await this.redis.eval(
      "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end",
      1, key, owner,
    ).catch(() => undefined);
  }

  private async verifyTurnstile(secret: string, token: string) {
    let check: { success?: boolean; hostname?: string; action?: string };
    try {
      const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: new URLSearchParams({ secret, response: token }),
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('Siteverify no disponible');
      check = await response.json() as typeof check;
    } catch {
      throw new ServiceUnavailableException('La verificación no está disponible. Intenta nuevamente.');
    }
    if (check?.success !== true || check.hostname !== new URL(TRIAL_LANDING_ORIGIN).hostname || check.action !== TURNSTILE_ACTION) {
      throw new BadRequestException('Vuelve a completar la verificación de seguridad.');
    }
  }

  private formatQuote(input: z.infer<typeof requestSchema>): string {
    const { net, vat, total } = billingPrice(input);
    const currency = new Intl.NumberFormat('es-CL');
    return [
      `Empresa: ${input.company}`,
      `Recintos y supervisores incluidos: ${input.sites}`,
      `Supervisores adicionales: ${input.extraSupervisors}`,
      `Marca blanca: ${input.whiteLabel ? 'Sí' : 'No'}`,
      `Cotización estimada: $${currency.format(total)} CLP al mes con IVA. Neto $${currency.format(net)} e IVA $${currency.format(vat)}. La prueba es gratuita.`,
    ].join('\n');
  }
}
