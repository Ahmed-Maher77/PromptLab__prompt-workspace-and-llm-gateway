import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { requestLoggingHandler } from './request-logging.middleware';

describe('requestLoggingHandler', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('logs structured request metadata with requestId, traceId, statusCode and redacted path on finish', () => {
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const res = new EventEmitter() as unknown as Response & { statusCode: number };
    res.statusCode = 200;

    const req = {
      id: 'req-abc',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      method: 'POST',
      originalUrl: '/api/prompts/run?api_key=sk-secret-1234567890',
      user: { id: 'svc-user', serviceName: 'billing-worker' },
    } as unknown as Request;

    const next: NextFunction = jest.fn();
    requestLoggingHandler(req, res, next);
    expect(next).toHaveBeenCalled();

    (res as unknown as EventEmitter).emit('finish');
    expect(logSpy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(payload.requestId).toBe('req-abc');
    expect(payload.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(payload.statusCode).toBe(200);
    expect(payload.serviceName).toBe('billing-worker');
    expect(payload.path).not.toContain('sk-secret-1234567890');
    expect(payload.latencyMs).toBeGreaterThanOrEqual(0);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('logs 429 and 500 responses at warn/error levels', () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const res429 = new EventEmitter() as unknown as Response & { statusCode: number };
    res429.statusCode = 429;
    requestLoggingHandler(
      { id: 'req-429', method: 'POST', url: '/api/prompts/run' } as unknown as Request,
      res429,
      jest.fn(),
    );
    (res429 as unknown as EventEmitter).emit('finish');
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const res500 = new EventEmitter() as unknown as Response & { statusCode: number };
    res500.statusCode = 500;
    requestLoggingHandler(
      { id: 'req-500', method: 'POST', url: '/api/prompts/run' } as unknown as Request,
      res500,
      jest.fn(),
    );
    (res500 as unknown as EventEmitter).emit('finish');
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});
