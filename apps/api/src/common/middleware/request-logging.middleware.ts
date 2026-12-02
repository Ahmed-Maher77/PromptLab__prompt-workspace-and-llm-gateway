import { Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { sanitizeTelemetry } from '../../observability/redaction.util';

const logger = new Logger('HttpRequest');

/**
 * Structured request/response logging middleware.
 * Emits method, sanitized path, HTTP status, latency, requestId, traceId, and caller identity.
 */
export function requestLoggingHandler(req: Request, res: Response, next: NextFunction): void {
  const startNs = process.hrtime.bigint();

  if (typeof res.on === 'function') {
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const user = (req as Request & { user?: { id?: string; serviceName?: string } }).user;
      const traceId = (req as Request & { traceId?: string }).traceId;
      const path = sanitizeTelemetry(req.originalUrl || req.url || '/');

      const record = {
        requestId: req.id,
        traceId: traceId ?? null,
        method: req.method,
        path,
        statusCode: res.statusCode,
        latencyMs: Math.round(durationMs * 100) / 100,
        userId: user?.id ?? null,
        serviceName: user?.serviceName ?? null,
      };

      const line = JSON.stringify(record);
      if (res.statusCode >= 500) {
        logger.error(line);
      } else if (res.statusCode >= 400) {
        logger.warn(line);
      } else {
        logger.log(line);
      }
    });
  }

  next();
}
