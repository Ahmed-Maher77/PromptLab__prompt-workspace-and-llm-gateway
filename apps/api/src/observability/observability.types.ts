export type TraceOperation =
  | 'playground.execute'
  | 'comparison.slot'
  | 'conversation.turn'
  | 'compaction.preview'
  | 'gateway.request'
  | 'batch.item';

export interface SpanEvent {
  name: string;
  timestamp: string;
  attributes?: Record<string, unknown>;
}

export interface TraceSpan {
  id: string;
  name: string;
  stage?: string;
  parentSpanId?: string;
  startTime: string;
  endTime: string;
  durationMs: number;
  status: 'ok' | 'error';
  attributes: Record<string, unknown>;
  events?: SpanEvent[];
}

export interface TraceEvaluationRecord {
  id: string;
  /** The unique trace RECORD id (TraceRecord.id) this evaluation belongs to, not the correlation trace id. */
  traceId: string;
  evaluator: string;
  judgeModel?: string | null;
  score: number;
  maxScore: number;
  rubric: string;
  reasoning?: string | null;
  dimensions?: Record<string, number> | null;
  createdBy?: string | null;
  createdAt: string;
}

export interface TraceRecord {
  /** Unique id of this record. One request can produce several records, so this is NOT the trace id. */
  id: string;
  /** 32-char hex W3C trace id: the request-level correlation id, shared by records of one request. */
  traceId: string;
  name: string;
  operation: TraceOperation;
  feature: string;
  userAction?: string;
  status: 'success' | 'error' | 'rate_limited';
  startTime: string;
  endTime: string;
  durationMs: number;
  model: string;
  provider: string;
  userId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokenUsageSource: string;
  estimatedCost: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  metadata: Record<string, unknown>;
  spans: TraceSpan[];
  evaluations?: TraceEvaluationRecord[];
}

export interface ObservabilityStatus {
  telemetryEnabled: boolean;
  otelConfigured: boolean;
  otelEndpoint: string | null;
  langfuseConfigured: boolean;
  langfuseHost: string | null;
  totalTracesRecorded: number;
  privacyRedactionActive: boolean;
  supportedTracedOperations: string[];
}

export interface StageLatencyMetric {
  stage: string;
  count: number;
  errorCount: number;
  p50Ms: number;
  p95Ms: number;
  avgMs: number;
  maxMs: number;
}

export interface FeatureTokenUsageMetric {
  feature: string;
  traceCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface CostAnomalyAlert {
  id: string;
  timestamp: string;
  traceId: string;
  feature: string;
  model: string;
  userId: string;
  metric: 'tokens' | 'cost_usd';
  observedValue: number;
  baselineMean: number;
  threshold: number;
  multiplier: number;
  severity: 'warning' | 'critical';
  message: string;
}

export interface SloStatus {
  targets: {
    p50LatencyMs: number;
    p95LatencyMs: number;
    availability: number;
  };
  observed: {
    totalRequests: number;
    availabilityDenominator: number;
    successCount: number;
    errorCount: number;
    rateLimitedCount: number;
    availability: number;
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    errorBudgetRemainingPct: number;
  };
  compliance: {
    p50Met: boolean;
    p95Met: boolean;
    availabilityMet: boolean;
    allMet: boolean;
  };
}

export interface SloAlert {
  id: string;
  timestamp: string;
  slo: 'latency_p50' | 'latency_p95' | 'availability';
  severity: 'warning' | 'critical';
  observedValue: number;
  targetValue: number;
  traceId: string;
  runbook: string;
  message: string;
}

export interface ObservabilityMetricsResponse {
  totalTraces: number;
  stageLatencies: StageLatencyMetric[];
  featureUsage: FeatureTokenUsageMetric[];
  sloStatus: SloStatus;
  costAnomalyAlertCount: number;
  sloAlertCount: number;
}
