import { Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';

export interface TraceSpan {
  id: string;
  parentSpanId?: string;
  name: string;
  stage?: string;
  startTime: string;
  endTime: string;
  durationMs: number;
  status: 'ok' | 'error';
  attributes: Record<string, unknown>;
}

export interface TraceEvaluationRecord {
  id: string;
  traceId: string;
  evaluator: string;
  judgeModel?: string | null;
  score: number;
  maxScore: number;
  rubric: string;
  reasoning?: string | null;
  dimensions?: Record<string, number> | null;
  createdAt: string;
}

export interface TraceRecord {
  /** Unique id of this record (used to inspect and evaluate it). */
  id: string;
  /** Request-level correlation id; several records of one request share it. */
  traceId: string;
  name: string;
  operation:
    | 'playground.execute'
    | 'comparison.slot'
    | 'conversation.turn'
    | 'compaction.preview'
    | 'gateway.request'
    | 'batch.item';
  feature?: string;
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

export interface ObservabilityMetricsResponse {
  totalTraces: number;
  stageLatencies: StageLatencyMetric[];
  featureUsage: FeatureTokenUsageMetric[];
  sloStatus: SloStatus;
  costAnomalyAlertCount: number;
  sloAlertCount: number;
}

export interface CostAnomalyAlert {
  id: string;
  timestamp: string;
  traceId: string;
  feature: string;
  model: string;
  metric: 'tokens' | 'cost_usd';
  observedValue: number;
  baselineMean: number;
  threshold: number;
  severity: 'warning' | 'critical';
  message: string;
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

export interface ObservabilityAlertsResponse {
  costAnomalies: CostAnomalyAlert[];
  sloAlerts: SloAlert[];
}

@Injectable({
  providedIn: 'root',
})
export class ObservabilityService {
  private readonly baseUrl = '/api/observability';

  constructor(private readonly http: HttpClient) {}

  getStatus(): Observable<ObservabilityStatus> {
    return this.http.get<ObservabilityStatus>(`${this.baseUrl}/status`);
  }

  getTraces(filters?: {
    status?: string;
    model?: string;
    operation?: string;
    limit?: number;
  }): Observable<TraceRecord[]> {
    let params = new HttpParams();
    if (filters?.status) params = params.set('status', filters.status);
    if (filters?.model) params = params.set('model', filters.model);
    if (filters?.operation) params = params.set('operation', filters.operation);
    if (filters?.limit) params = params.set('limit', filters.limit.toString());

    return this.http.get<TraceRecord[]>(`${this.baseUrl}/traces`, { params });
  }

  getTrace(traceId: string): Observable<TraceRecord> {
    return this.http.get<TraceRecord>(`${this.baseUrl}/traces/${traceId}`);
  }

  getMetrics(): Observable<ObservabilityMetricsResponse> {
    return this.http.get<ObservabilityMetricsResponse>(`${this.baseUrl}/metrics`);
  }

  getSlos(): Observable<SloStatus> {
    return this.http.get<SloStatus>(`${this.baseUrl}/slos`);
  }

  getAlerts(): Observable<ObservabilityAlertsResponse> {
    return this.http.get<ObservabilityAlertsResponse>(`${this.baseUrl}/alerts`);
  }

  evaluateTrace(
    traceId: string,
    payload: { score?: number; rubric?: string; reasoning?: string; prompt?: string; output?: string },
  ): Observable<TraceEvaluationRecord> {
    return this.http.post<TraceEvaluationRecord>(`${this.baseUrl}/traces/${traceId}/evaluate`, payload);
  }

  clearTraces(): Observable<{ success: boolean; message: string }> {
    return this.http.post<{ success: boolean; message: string }>(`${this.baseUrl}/clear`, {});
  }
}
