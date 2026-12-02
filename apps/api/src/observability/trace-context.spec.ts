import {
  getTraceContext,
  isValidTraceId,
  parseTraceparent,
  runWithTraceContext,
} from './trace-context';

describe('trace-context helpers', () => {
  it('validates 32-hex non-zero trace IDs', () => {
    expect(isValidTraceId('4bf92f3577b34da6a3ce929d0e0e4736')).toBe(true);
    expect(isValidTraceId('00000000000000000000000000000000')).toBe(false);
    expect(isValidTraceId('not-a-trace-id')).toBe(false);
    expect(isValidTraceId(undefined)).toBe(false);
  });

  it('parses valid W3C traceparent headers and rejects malformed or all-zero ones', () => {
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      parentSpanId: '00f067aa0ba902b7',
    });
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBeNull();
    expect(parseTraceparent('invalid')).toBeNull();
  });

  it('propagates context across async boundaries via AsyncLocalStorage', async () => {
    expect(getTraceContext()).toBeUndefined();

    const observed = await runWithTraceContext(
      {
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        requestId: 'req-123',
        userAction: 'prompt.run',
      },
      async () => {
        await Promise.resolve();
        return getTraceContext();
      },
    );

    expect(observed).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      requestId: 'req-123',
      userAction: 'prompt.run',
    });
    expect(getTraceContext()).toBeUndefined();
  });
});
