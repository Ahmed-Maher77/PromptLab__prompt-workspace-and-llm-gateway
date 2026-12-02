import { Request, Response, NextFunction } from 'express';
import * as crypto from 'crypto';
import { generateTraceId } from '../../observability/redaction.util';
import {
  isValidTraceId,
  parseTraceparent,
  runWithTraceContext,
} from '../../observability/trace-context';

declare global {
  namespace Express {
    interface Request {
      id?: string;
      traceId?: string;
      userAction?: string;
    }
  }
}

const REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
const USER_ACTION_REGEX = /^[A-Za-z0-9._:/-]{1,128}$/;

/**
 * Middleware ensuring every incoming request has an x-request-id and an end-to-end x-trace-id.
 * Propagates incoming W3C traceparent or valid x-trace-id, or creates a crypto-random 32-hex traceId.
 * Runs downstream handlers inside AsyncLocalStorage trace context so user action -> request -> trace -> completion stay linked.
 */
export function requestIdHandler(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.headers['x-request-id'];
  const trimmed = typeof incoming === 'string' ? incoming.trim() : undefined;
  const id = trimmed && REQUEST_ID_REGEX.test(trimmed) ? trimmed : crypto.randomUUID();

  const rawTraceparent = req.headers['traceparent'];
  const parsedTraceparent = parseTraceparent(
    typeof rawTraceparent === 'string' ? rawTraceparent : undefined,
  );
  const rawTraceId = req.headers['x-trace-id'];
  const headerTraceId = typeof rawTraceId === 'string' ? rawTraceId.trim().toLowerCase() : undefined;

  const traceId = parsedTraceparent
    ? parsedTraceparent.traceId
    : isValidTraceId(headerTraceId)
      ? headerTraceId
      : generateTraceId();

  const rawUserAction = req.headers['x-user-action'];
  const userAction =
    typeof rawUserAction === 'string' && USER_ACTION_REGEX.test(rawUserAction.trim())
      ? rawUserAction.trim()
      : undefined;

  req.id = id;
  req.traceId = traceId;
  if (userAction) {
    req.userAction = userAction;
  }

  if (typeof res.setHeader === 'function') {
    res.setHeader('x-request-id', id);
    res.setHeader('x-trace-id', traceId);
  }

  runWithTraceContext(
    {
      traceId,
      requestId: id,
      parentSpanId: parsedTraceparent?.parentSpanId,
      userAction,
    },
    () => next(),
  );
}

