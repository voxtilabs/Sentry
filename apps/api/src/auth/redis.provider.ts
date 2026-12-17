import { ServiceUnavailableException, type FactoryProvider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export const AUTH_REDIS = Symbol('AUTH_REDIS');

export const authRedisProvider: FactoryProvider<Redis> = {
  provide: AUTH_REDIS,
  inject: [ConfigService],
  useFactory: (config: ConfigService) =>
    new Redis(config.getOrThrow<string>('REDIS_URL'), {
      enableOfflineQueue: false,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
    }),
};

const conexiones = new WeakMap<Redis, Promise<void>>();

/**
 * Con lazyConnect y sin cola, el primer comando falla mientras se abre el socket.
 * Compartimos solo la espera. Cada solicitud vuelve a comprobar su propia sesión.
 * Nunca se difiere una escritura de autenticación hasta después de responder.
 */
export async function esperarRedisAuth(redis: Redis): Promise<void> {
  if (redis.status === 'ready') return;
  const existente = conexiones.get(redis);
  if (existente) return existente;

  const espera = new Promise<void>((resolve, reject) => {
    const listo = () => finalizar(true);
    const fallo = () => finalizar(false);
    const limite = setTimeout(fallo, 2_000);
    const abriendo = redis.status === 'wait';
    function finalizar(ok: boolean) {
      clearTimeout(limite);
      if (!abriendo) {
        redis.off('ready', listo);
        redis.off('end', fallo);
      }
      if (ok) resolve();
      else reject(new ServiceUnavailableException('No pudimos comprobar tu sesión en este momento. Vuelve a intentarlo.'));
    }
    if (abriendo) {
      void redis.connect().then(listo, fallo);
    } else {
      redis.once('ready', listo);
      redis.once('end', fallo);
      if (redis.status === 'end') fallo();
    }
  }).finally(() => conexiones.delete(redis));
  conexiones.set(redis, espera);
  return espera;
}
