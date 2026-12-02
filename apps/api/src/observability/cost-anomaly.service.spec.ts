import { CostAnomalyService } from './cost-anomaly.service';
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
    durationMs: 250,
    model: 'gpt-4o-mini',
    provider: 'openai',
    userId: 'user-1',
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    tokenUsageSource: 'provider-reported',
    estimatedCost: 0.0005,
    errorCode: null,
    errorMessage: null,
    metadata: {},
    spans: [],
    ...overrides,
  };
}

describe('CostAnomalyService', () => {
  it('learns a rolling baseline and fires alerts when token or USD spend spikes above threshold', () => {
    const service = new CostAnomalyService({
      COST_ANOMALY_MULTIPLIER: 3,
      COST_ANOMALY_MIN_SAMPLES: 5,
    });

    for (let i = 0; i < 6; i++) {
      const alerts = service.evaluate(makeTrace({ id: `trace-${i}`, totalTokens: 200, estimatedCost: 0.001 }));
      expect(alerts).toEqual([]);
    }

    const spikeAlerts = service.evaluate(
      makeTrace({ id: 'trace-spike', totalTokens: 2500, estimatedCost: 0.05 }),
    );
    expect(spikeAlerts.length).toBe(2);
    expect(spikeAlerts.map((a) => a.metric).sort()).toEqual(['cost_usd', 'tokens']);
    expect(spikeAlerts[0].baselineMean).toBeGreaterThan(0);
    expect(service.getAlerts().length).toBe(2);
    expect(service.getBaselines().prompt_studio.samples).toBe(7);
  });

  it('does not fire alerts before minimum baseline samples are collected', () => {
    const service = new CostAnomalyService({
      COST_ANOMALY_MULTIPLIER: 2,
      COST_ANOMALY_MIN_SAMPLES: 5,
    });

    for (let i = 0; i < 4; i++) {
      expect(service.evaluate(makeTrace({ totalTokens: 5000, estimatedCost: 0.5 }))).toEqual([]);
    }
    expect(service.getAlerts()).toEqual([]);
  });
});
