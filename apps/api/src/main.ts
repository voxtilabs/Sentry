import 'reflect-metadata';

import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { BILLING_WEBHOOK_PATH } from './billing/billing-model';
import type { NextFunction, Request, Response } from 'express';
import type { CorsOptionsDelegate } from '@nestjs/common/interfaces/external/cors-options.interface';
import { TRIAL_API_PATH, TRIAL_LANDING_ORIGIN } from './platform-ops/commercial-trial.controller';

import { AppModule } from './app.module';
import { requestLogging } from './observability/request-logging.middleware';
import { StructuredLogger } from './observability/structured-logger';
import { csrfOriginProtection } from './security/csrf-origin.middleware';
import { BoundedInputPipe } from './security/bounded-input.pipe';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: new StructuredLogger(),
  });

  app.use(requestLogging);
  app.use(helmet());
  app.use(cookieParser());
  const panelOrigin = process.env.WEB_PUBLIC_URL ?? 'http://localhost:3000';
  const panelCsrf = csrfOriginProtection(panelOrigin);
  const salesCsrf = csrfOriginProtection(TRIAL_LANDING_ORIGIN);
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'POST' && req.path === BILLING_WEBHOOK_PATH) return next();
    const isTrialPost = req.path === TRIAL_API_PATH && req.method === 'POST';
    return (isTrialPost ? salesCsrf : panelCsrf)(req, res, next);
  });
  app.useGlobalPipes(
    new BoundedInputPipe(),
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.enableShutdownHooks();

  // La app movil y la web consumen esta misma API.
  const cors: CorsOptionsDelegate<Request> = (request, callback) => {
    const trial = request.path === TRIAL_API_PATH || request.path === TRIAL_API_PATH + '/config';
    callback(null, { origin: trial ? TRIAL_LANDING_ORIGIN : [panelOrigin], credentials: !trial });
  };
  app.enableCors(cors);

  app.setGlobalPrefix('api', { exclude: ['health', 'ready'] });

  const port = Number(process.env.API_PORT ?? 3001);
  await app.listen(port, '0.0.0.0');

  new Logger('bootstrap').log(`sentrycore-api escuchando en http://localhost:${port}`);
}

void bootstrap();
