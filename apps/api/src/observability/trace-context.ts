import { AsyncLocalStorage } from 'async_hooks';

export interface RequestTraceContext {
  traceId: string;
  requestId: string;
  parentSpanId?: string;
  userAction?: string;
  tenantId?: string;
  serviceName?: string;
  serviceKeyId?: string;
}

const traceStorage = new AsyncLocalStorage<RequestTraceContext>();

const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i;
const HEX32_REGEX = /^[0-9a-f]{32}$/i;
const ALL_ZEROS_32 = '00000000000000000000000000000000';
const ALL_ZEROS_16 = '0000000000000000';

/** Validates a 32-character non-zero W3C trace ID. */
export function isValidTraceId(value: string | undefined | null): value is string {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  return HEX32_REGEX.test(trimmed) && trimmed !== ALL_ZEROS_32;
}

/** Extracts traceId and parentSpanId from a W3C traceparent header. */
export function parseTraceparent(
  header: string | undefined | null,
): { traceId: string; parentSpanId: string } | null {
  if (!header || typeof header !== 'string') return null;
  const match = header.trim().match(TRACEPARENT_REGEX);
  if (!match) return null;
  const traceId = match[1].toLowerCase();
  const parentSpanId = match[2].toLowerCase();
  if (traceId === ALL_ZEROS_32 || parentSpanId === ALL_ZEROS_16) return null;
  return { traceId, parentSpanId };
}

/** Runs `fn` inside an AsyncLocalStorage trace context so downstream services inherit the traceId. */
export function runWithTraceContext<T>(ctx: RequestTraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

/** Returns the active request trace context, if any. */
export function getTraceContext(): RequestTraceContext | undefined {
  return traceStorage.getStore();
}
