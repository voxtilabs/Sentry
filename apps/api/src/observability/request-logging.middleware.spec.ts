import { EventEmitter } from 'node:events';

import type { NextFunction, Request, Response } from 'express';

import { loggedPath, requestLogging } from './request-logging.middleware';

describe('loggedPath', () => {
  it('reemplaza el token de traspaso por un marcador', () => {
    const token = 'a'.repeat(43);
    expect(loggedPath(`/api/auth/handoff/${token}`)).toBe('/api/auth/handoff/:token');
    expect(loggedPath(`/auth/handoff/${token}`)).toBe('/auth/handoff/:token');
  });

  it('reemplaza el token de dispositivo del push (#113)', () => {
    const token = `c${'d'.repeat(150)}`;
    expect(loggedPath(`/api/push/devices/${token}`)).toBe('/api/push/devices/:token');
    expect(loggedPath(`/push/devices/${token}`)).toBe('/push/devices/:token');
  });

  it('no toca las rutas normales, ni la de emisión que no lleva token', () => {
    expect(loggedPath('/api/auth/handoff')).toBe('/api/auth/handoff');
    expect(loggedPath('/api/auth/sessions/1234')).toBe('/api/auth/sessions/1234');
    expect(loggedPath('/api/guard/home')).toBe('/api/guard/home');
    // El alta no lleva el token en la ruta: va en el cuerpo.
    expect(loggedPath('/api/push/devices')).toBe('/api/push/devices');
  });
});

describe('requestLogging', () => {
  it('no escribe el token de traspaso en el log de accesos', () => {
    const token = 'b'.repeat(43);
    const write = jest.spyOn(process.stdout, 'write').mockReturnValue(true);

    const response = Object.assign(new EventEmitter(), {
      statusCode: 303,
      writableFinished: true,
      setHeader: jest.fn(),
    });
    const request = {
      method: 'GET',
      path: `/api/auth/handoff/${token}`,
      header: () => undefined,
    } as unknown as Request;
    const next: NextFunction = jest.fn();

    try {
      requestLogging(request, response as unknown as Response, next);
      response.emit('finish');
      response.emit('close');
      expect(write).toHaveBeenCalledTimes(1);
      const line = String(write.mock.calls[0]?.[0] ?? '');
      expect(JSON.parse(line)).toMatchObject({
        event: 'request_completed',
        path: '/api/auth/handoff/:token',
        status_code: 303,
      });
      expect(line).not.toContain(token);
    } finally {
      write.mockRestore();
    }
  });

  it.each([false, true])('correlaciona una conexión interrumpida con cuerpo completo=%s', (complete) => {
    const write = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      writableFinished: false,
      setHeader: jest.fn(),
    });
    const request = {
      method: 'DELETE',
      path: '/api/push/devices/token-privado',
      header: () => 'request-id',
      user: { tenant_id: 'tenant-id' },
      complete,
    } as unknown as Request;

    try {
      requestLogging(request, response as unknown as Response, jest.fn());
      response.emit('close');
      expect(write).toHaveBeenCalledTimes(1);
      const line = String(write.mock.calls[0]?.[0] ?? '');
      expect(JSON.parse(line)).toMatchObject({
        event: 'request_aborted',
        request_id: 'request-id',
        tenant_id: 'tenant-id',
        method: 'DELETE',
        path: '/api/push/devices/:token',
        status_code: null,
        request_complete: complete,
        duration_ms: expect.any(Number),
      });
      expect(line).not.toContain('token-privado');
    } finally {
      write.mockRestore();
    }
  });
});
