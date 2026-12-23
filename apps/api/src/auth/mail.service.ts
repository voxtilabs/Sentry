import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { MailQueueService } from '../mail/mail-queue.service';
import type { ResultadoEncolado } from '../mail/mail-queue.types';

@Injectable()
export class MailService {
  constructor(
    private readonly config: ConfigService,
    private readonly queue: MailQueueService,
  ) {}

  /**
   * El retorno es `ResultadoEncolado` y ya no `unknown` (#86).
   *
   * La invitacion es el correo que se manda al crear un tenant, y los tenants
   * demo usan `@demo-andina.test`, que la cola SUPRIME. Con `unknown` el
   * llamador no tenia forma de saberlo: el alta terminaba "bien" y la
   * invitacion no existia. Devolver el resultado no obliga a nadie a mirarlo,
   * pero permite hacerlo — hoy `admin.service.ts`, `provisioning.service.ts` y
   * `auth.service.ts` lo descartan a proposito.
   */
  invitation(
    recipient: string,
    token: string,
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ResultadoEncolado> {
    const link = `${this.publicWebUrl()}/#invite=${encodeURIComponent(token)}`;
    return this.queue.enqueue(
      {
        to: recipient,
        tenantId,
        template: {
          subject: 'Activa tu acceso a SentryCore',
          text:
            `Tu organización te invitó a SentryCore.\n\n` +
            `Define tu contraseña desde este enlace, válido por 24 horas:\n${link}\n\n` +
            `Si no esperabas esta invitación, ignora el mensaje.`,
        },
        variables: {},
      },
      { idempotencyKey },
    );
  }

  trialInvitation(
    recipient: string,
    token: string,
    tenantId: string,
    idempotencyKey: string,
    quote: string,
  ): Promise<ResultadoEncolado> {
    const link = `${this.publicWebUrl()}/#invite=${encodeURIComponent(token)}`;
    return this.queue.enqueue({
      to: recipient,
      tenantId,
      template: {
        subject: 'Tu prueba de SentryCore por 5 días',
        text: `Crea tu contraseña de administrador desde este enlace:\n${link}\n\n`
          + 'El enlace y el acceso al recinto de prueba vencen cinco días después de esta solicitud. '
          + 'Desde tu cuenta puedes crear recintos, incorporar guardias y configurar rondas.\n\n'
          + `${quote}\n\nSi no hiciste esta solicitud, ignora este mensaje.`,
      },
      variables: {},
    }, { idempotencyKey });
  }

  trialExistingAccount(recipient: string, idempotencyKey: string): Promise<ResultadoEncolado> {
    const link = this.publicWebUrl();
    return this.queue.enqueue({
      to: recipient,
      tenantId: null,
      template: {
        subject: 'Tu solicitud de demo de SentryCore',
        text: 'Recibimos una solicitud de prueba con este correo. Ya hay una cuenta asociada.\n\n'
          + `Puedes ingresar a SentryCore o recuperar tu contraseña en ${link}.\n\n`
          + 'Si tienes una invitación pendiente, revisa el correo anterior. Si necesitas que la reenviemos o quieres otra demo, contacta a VoxTi Labs desde la página de SentryCore.\n\n'
          + 'Si no hiciste esta solicitud, ignora el mensaje.',
      },
      variables: {},
    }, { idempotencyKey });
  }

  /**
   * La recuperacion de contrasena responde igual exista o no la cuenta, a
   * proposito: es lo que evita enumerar usuarios. Una supresion por dominio se
   * ve igual desde fuera, asi que este retorno es para el log y las metricas
   * del servidor, nunca para la respuesta HTTP.
   */
  passwordReset(
    recipient: string,
    token: string,
    tenantId: string | null,
    idempotencyKey: string,
  ): Promise<ResultadoEncolado> {
    const link = `${this.publicWebUrl()}/#reset=${encodeURIComponent(token)}`;
    return this.queue.enqueue(
      {
        to: recipient,
        tenantId,
        template: {
          subject: 'Recupera tu acceso a SentryCore',
          text:
            `Recibimos una solicitud para cambiar tu contraseña.\n\n` +
            `Define una nueva desde este enlace, válido por 30 minutos:\n${link}\n\n` +
            `Si no fuiste tú, ignora el mensaje.`,
        },
        variables: {},
      },
      { idempotencyKey },
    );
  }

  private publicWebUrl(): string {
    return this.config.get<string>('WEB_PUBLIC_URL', 'http://localhost:3000').replace(/\/$/, '');
  }
}
