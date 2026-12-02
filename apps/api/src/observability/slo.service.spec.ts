import { SloService } from './slo.service';
import { TraceRecord } from './observability.types';

function makeTrace(overrides: Partial<TraceRecord>): TraceRecord {
  return {
    id: 'record-1',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    name: 'Playground',
    operation: 'playground.execute',
    feature: 'prompt_studio',
    status: 'success',
    startTime: new Date().toISOString(),
    endTime: new Date().toISOString(),
    durationMs: 300,
    model: 'gpt-4o-mini',
    provider: 'openai',
    userId: 'user-1',
    inputTokens: 50,
    outputTokens: 50,
    totalTokens: 100,
    tokenUsageSource: 'provider-reported',
    estimatedCost: 0.0001,
    errorCode: null,
    errorMessage: null,
    metadata: {},
    spans: [],
    ...overrides,
  };
}

describe('SloService', () => {
  it('computes availability excluding rate_limited and checks p50/p95 latency SLO alerts', () => {
    const slo = new SloService({
      SLO_P50_LATENCY_MS: 500,
      SLO_P95_LATENCY_MS: 1000,
      SLO_AVAILABILITY_TARGET: 0.99,
    });

    const traces: TraceRecord[] = [
      makeTrace({ durationMs: 600 }),
      makeTrace({ durationMs: 700 }),
      makeTrace({ durationMs: 1200 }),
      makeTrace({ status: 'rate_limited', durationMs: 20 }),
    ];

    const status = slo.evaluate(traces);
    expect(status.observed.availability).toBe(1);
    expect(status.observed.p50LatencyMs).toBe(700);
    expect(status.observed.p95LatencyMs).toBe(1200);
    expect(status.compliance.p50Met).toBe(false);
    expect(status.compliance.p95Met).toBe(false);
    expect(status.compliance.availabilityMet).toBe(true);

    const emitted = slo.recordAndCheck(traces, traces[2]);
    expect(emitted.map((a) => a.slo)).toEqual(['latency_p50', 'latency_p95']);
    expect(slo.getAlerts().length).toBe(2);
  });

  it('emits availability alert when error rate breaches target after 5+ non-throttled traces', () => {
    const slo = new SloService({
      SLO_P50_LATENCY_MS: 2000,
      SLO_P95_LATENCY_MS: 5000,
      SLO_AVAILABILITY_TARGET: 0.99,
    });

    const errTrace = makeTrace({ status: 'error', durationMs: 100 });
    const traces: TraceRecord[] = [
      makeTrace({ durationMs: 100 }),
      makeTrace({ durationMs: 100 }),
      makeTrace({ durationMs: 100 }),
      makeTrace({ durationMs: 100 }),
      errTrace,
    ];

    const emitted = slo.recordAndCheck(traces, errTrace);
    expect(emitted.some((a) => a.slo === 'availability')).toBe(true);
  });
});
