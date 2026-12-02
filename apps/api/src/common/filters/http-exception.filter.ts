import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import { STATUS_CODES } from 'http';
import { getTraceContext } from '../../observability/trace-context';

/** RFC 9457 `title`: the standard HTTP reason phrase for the status (Node's own table). */
function getStatusTitle(status: number): string {
  return STATUS_CODES[status] ?? (status >= 500 ? 'Internal Server Error' : 'Error');
}

/**
 * Centralized exception filter standardized on RFC 9457 Problem Details.
 *
 * Guarantees:
 *  - Preserves structured exception data (code, retryAfterSeconds, resetDate, remainingTokens, etc.)
 *  - Maps Prisma error codes: P2002 -> 409 Conflict, P2025 -> 404 Not Found, P2003 -> 422 Unprocessable Entity
 *  - Sets Retry-After header for 429 Too Many Requests responses
 *  - Generates or propagates x-request-id header on responses and log entries
 *  - Logs 4xx errors as warnings and 5xx errors as errors
 *  - Preserves legacy fields (statusCode, message, path, timestamp) for backwards compatibility
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    // Generate or propagate x-request-id (reuse req.id set by middleware)
    const incomingRequestId =
      (request as any)?.id || request?.headers?.['x-request-id'];
    const requestId =
      typeof incomingRequestId === 'string' && incomingRequestId.trim()
        ? incomingRequestId.trim()
        : crypto.randomUUID();

    const traceId =
      (request as any)?.traceId ||
      getTraceContext()?.traceId ||
      (typeof request?.headers?.['x-trace-id'] === 'string'
        ? request.headers['x-trace-id'].trim()
        : undefined);

    if (typeof response?.setHeader === 'function') {
      response.setHeader('x-request-id', requestId);
      if (traceId) {
        response.setHeader('x-trace-id', traceId);
      }
      response.setHeader('Content-Type', 'application/problem+json');
    }

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Internal server error';
    let code: string | undefined;
    let title: string | undefined;
    let restExtensions: Record<string, unknown> = {};

    // 1. Prisma database errors mapping using real Prisma error instances
    if (exception instanceof Prisma.PrismaClientValidationError) {
      status = HttpStatus.BAD_REQUEST;
      title = 'Bad Request';
      code = 'VALIDATION_ERROR';
      message = 'Database validation error: check submitted fields and types.';
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      const prismaCode = exception.code;
      code = prismaCode;

      switch (prismaCode) {
        case 'P2002':
          status = HttpStatus.CONFLICT;
          title = 'Conflict';
          message =
            'A unique constraint violation occurred: a resource with these identifiers already exists.';
          break;
        case 'P2025':
          status = HttpStatus.NOT_FOUND;
          title = 'Not Found';
          message = 'The requested resource was not found.';
          break;
        case 'P2003':
          status = HttpStatus.UNPROCESSABLE_ENTITY;
          title = 'Unprocessable Entity';
          message =
            'Foreign key constraint failed: referenced entity does not exist.';
          break;
        default:
          status = HttpStatus.INTERNAL_SERVER_ERROR;
          title = 'Internal Server Error';
          message = 'An unexpected database error occurred';
          break;
      }
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
      } else if (
        exceptionResponse &&
        typeof exceptionResponse === 'object' &&
        !Array.isArray(exceptionResponse)
      ) {
        const respObj = exceptionResponse as Record<string, unknown>;
        const { message: rawMsg, statusCode: _sc, ...extra } = respObj;
        restExtensions = extra;

        if (rawMsg) {
          message = Array.isArray(rawMsg) ? rawMsg.join('; ') : String(rawMsg);
        } else if (typeof extra.error === 'string') {
          message = extra.error;
        }

        if (typeof extra.code === 'string') {
          code = extra.code;
        } else if (/^[A-Z][A-Z0-9_]+$/.test(message)) {
          code = message;
        } else if (typeof extra.error === 'string') {
          code = extra.error;
        }
      }
    } else if (exception instanceof Error) {
      const errWithStatus = exception as Error & { status?: number; statusCode?: number; type?: string };
      if (typeof errWithStatus.status === 'number' && errWithStatus.status >= 400 && errWithStatus.status < 600) {
        status = errWithStatus.status;
      } else if (typeof errWithStatus.statusCode === 'number' && errWithStatus.statusCode >= 400 && errWithStatus.statusCode < 600) {
        status = errWithStatus.statusCode;
      }
      if (errWithStatus.type === 'entity.too.large') {
        code = 'PAYLOAD_TOO_LARGE';
      }
      message =
        status === HttpStatus.INTERNAL_SERVER_ERROR
          ? 'An unexpected error occurred'
          : exception.message;
    }

    if (!title) {
      title = getStatusTitle(status);
    }

    if (!code) {
      if (status === HttpStatus.TOO_MANY_REQUESTS) {
        code = 'RATE_LIMIT_EXCEEDED';
      } else if (/^[A-Z][A-Z0-9_]+$/.test(message)) {
        code = message;
      } else if (
        typeof restExtensions.error === 'string' &&
        restExtensions.error
      ) {
        code = restExtensions.error;
      }
    }

    // Handle 429 Too Many Requests -> set Retry-After header and body field
    // (Preserve existing Retry-After header if set by Throttler)
    if (status === HttpStatus.TOO_MANY_REQUESTS) {
      const existingHeader =
        typeof response?.getHeader === 'function'
          ? response.getHeader('Retry-After')
          : undefined;

      let retryAfterSeconds: number;
      if (typeof restExtensions.retryAfterSeconds === 'number') {
        retryAfterSeconds = restExtensions.retryAfterSeconds;
      } else if (existingHeader) {
        retryAfterSeconds = parseInt(String(existingHeader), 10) || 60;
      } else {
        retryAfterSeconds = 60;
      }

      if (typeof response?.setHeader === 'function') {
        response.setHeader('Retry-After', String(retryAfterSeconds));
      }
      restExtensions.retryAfterSeconds = retryAfterSeconds;
    }

    // Structured logging: 4xx as warn, 5xx as error
    const reqMethod = request?.method ?? 'UNKNOWN';
    const reqUrl = request?.url ?? 'UNKNOWN';
    const logPrefix = `[${requestId}] [${reqMethod}] ${reqUrl} - Status: ${status}`;

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        `${logPrefix} - Error: ${exception instanceof Error ? exception.message : 'Unknown'}`,
        exception instanceof Error ? exception.stack : undefined,
      );
    } else {
      this.logger.warn(`${logPrefix} - Warning: ${message}`);
    }

    // RFC 9457 Problem Details format + legacy compatibility fields
    const typeUri =
      (typeof restExtensions.type === 'string' && restExtensions.type) ||
      'about:blank';

    // RFC 9457 reserves type/title/status/detail/instance. Extension members from an exception body
    // (e.g. Terminus health results, which carry their own `status: 'error'`) must never replace them.
    const {
      type: _reservedType,
      title: _reservedTitle,
      status: _reservedStatus,
      detail: _reservedDetail,
      instance: _reservedInstance,
      ...extensionMembers
    } = restExtensions;

    response.status(status).json({
      type: typeUri,
      title,
      status,
      detail: message,
      instance: reqUrl,
      ...(code ? { code } : {}),
      ...extensionMembers,
      // Backward-compatibility properties
      statusCode: status,
      message,
      timestamp: new Date().toISOString(),
      path: reqUrl,
      requestId,
      ...(traceId ? { traceId } : {}),
    });
  }
}
