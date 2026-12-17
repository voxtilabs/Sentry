import { EventEmitter } from 'node:events';
import type Redis from 'ioredis';
import { ServiceUnavailableException } from '@nestjs/common';
import { esperarRedisAuth } from './redis.provider';

function cliente(status: string) {
  const emitter = new EventEmitter();
  const redis = Object.assign(emitter, {status, connect: jest.fn()});
  return { redis, iniciar: () => esperarRedisAuth(redis as unknown as Redis) };
}

describe('acceso a Redis al abrir y al recuperar la conexión', () => {
  afterEach(() => jest.useRealTimers());

  it('una reconexión en curso no inicia otro socket ni acumula oyentes por solicitud', async () => {
    const { redis, iniciar } = cliente('reconnecting');
    const consultas = Array.from({length: 60}, iniciar);
    expect(redis.connect).not.toHaveBeenCalled();
    expect(redis.listenerCount('ready')).toBe(1);
    expect(redis.listenerCount('end')).toBe(1);
    redis.status = 'ready';
    redis.emit('ready');
    await Promise.all(consultas);
    expect(redis.listenerCount('ready') + redis.listenerCount('end')).toEqual(0);
    await iniciar();
    expect(redis.connect).not.toHaveBeenCalled();
  });

  it('un fallo temporal devuelve 503 en dos segundos, cancela la espera y deja intentar de nuevo', async () => {
    jest.useFakeTimers();
    const { redis, iniciar } = cliente('connecting');
    const primero = expect(iniciar()).rejects.toBeInstanceOf(ServiceUnavailableException);
    jest.advanceTimersByTime(2000);
    await primero;
    expect(redis.listenerCount('ready') + redis.listenerCount('end')).toEqual(0);
    const segundo = iniciar();
    redis.status='ready';
    redis.emit('ready');
    await expect(segundo).resolves.toBeUndefined();
  });

  it('el cierre del socket finaliza la espera sin compartir el fallo con otro cliente', async () => {
    const a = cliente('connect'), b = cliente('wait');
    b.redis.connect.mockResolvedValue(undefined);
    const esperando = a.iniciar();
    await b.iniciar();
    a.redis.emit('end');
    await expect(esperando).rejects.toMatchObject({status:503});
    expect(a.redis.listenerCount('ready')+a.redis.listenerCount('end')).toBe(0);
    expect(b.redis.connect).toHaveBeenCalledTimes(1);
  });
});
