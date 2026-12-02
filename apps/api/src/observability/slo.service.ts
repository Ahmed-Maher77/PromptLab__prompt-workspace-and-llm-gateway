import { Injectable, Logger, Inject, Optional } from '@nestjs/common';
import { AUTH_CONFIG, ValidatedEnvironment } from '../common/config/env.validation';
import { SloAlert, SloStatus, TraceRecord } from './observability.types';
import { generateSpanId } from './redaction.util';

/** Nearest-rank percentile helper (p in 0..100). */
export function computePercentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * Evaluates p50/p95 latency and availability SLOs over recorded traces and emits alerts on breach.
 */
@Injectable()
export class SloService {
  private readonly logger = new Logger(SloService.name);
  private readonly maxAlerts = 200;
  private readonly alerts: SloAlert[] = [];

  private readonly p50TargetMs: number;
  private readonly p95TargetMs: number;
  private readonly availabilityTarget: number;

  constructor(
    @Optional() @Inject(AUTH_CONFIG) private readonly config?: Partial<ValidatedEnvironment>,
  ) {
    this.p50TargetMs = config?.SLO_P50_LATENCY_MS ?? 1500;
    this.p95TargetMs = config?.SLO_P95_LATENCY_MS ?? 4000;
    this.availabilityTarget = config?.SLO_AVAILABILITY_TARGET ?? 0.995;
  }

  evaluate(traces: TraceRecord[]): SloStatus {
    const totalRequests = traces.length;
    const errorCount = traces.filter((t) => t.status === 'error').length;
    const rateLimitedCount = traces.filter((t) => t.status === 'rate_limited').length;
    const availabilityDenominator = totalRequests - rateLimitedCount;
    const successCount = traces.filter((t) => t.status === 'success').length;
    const availability =
      availabilityDenominator > 0 ? successCount / availabilityDenominator : 1;

    const durations = traces
      .filter((t) => t.status === 'success' && typeof t.durationMs === 'number')
      .map((t) => t.durationMs);

    const p50LatencyMs = computePercentile(durations, 50);
    const p95LatencyMs = computePercentile(durations, 95);

    const allowedErrorRate = Math.max(1e-9, 1 - this.availabilityTarget);
    const actualErrorRate = availabilityDenominator > 0 ? errorCount / availabilityDenominator : 0;
    const errorBudgetRemainingPct =
      Math.round(Math.max(0, 1 - actualErrorRate / allowedErrorRate) * 10000) / 100;

    const p50Met = p50LatencyMs === null || p50LatencyMs <= this.p50TargetMs;
    const p95Met = p95LatencyMs === null || p95LatencyMs <= this.p95TargetMs;
    const availabilityMet = availability >= this.availabilityTarget;

    return {
      targets: {
        p50LatencyMs: this.p50TargetMs,
        p95LatencyMs: this.p95TargetMs,
        availability: this.availabilityTarget,
      },
      observed: {
        totalRequests,
        availabilityDenominator,
        successCount,
        errorCount,
        rateLimitedCount,
        availability: Math.round(availability * 10000) / 10000,
        p50LatencyMs,
        p95LatencyMs,
        errorBudgetRemainingPct,
      },
      compliance: {
        p50Met,
        p95Met,
        availabilityMet,
        allMet: p50Met && p95Met && availabilityMet,
      },
    };
  }

  /**
   * Evaluates SLOs after a new trace is recorded and emits an alert when any SLO threshold breaches.
   */
  recordAndCheck(traces: TraceRecord[], latestTrace: TraceRecord): SloAlert[] {
    const status = this.evaluate(traces);
    const emitted: SloAlert[] = [];

    if (
      status.observed.p50LatencyMs !== null &&
      !status.compliance.p50Met &&
      latestTrace.durationMs > this.p50TargetMs
    ) {
      emitted.push(
        this.emitAlert({
          slo: 'latency_p50',
          severity: status.observed.p50LatencyMs > this.p50TargetMs * 1.5 ? 'critical' : 'warning',
          observedValue: status.observed.p50LatencyMs,
          targetValue: this.p50TargetMs,
          traceId: latestTrace.id,
          runbook: 'docs/knowledge/operations/gateway-runbook.md',
          message: `p50 latency SLO breached: ${status.observed.p50LatencyMs}ms > target ${this.p50TargetMs}ms.`,
        }),
      );
    }

    if (
      status.observed.p95LatencyMs !== null &&
      !status.compliance.p95Met &&
      latestTrace.durationMs > this.p95TargetMs
    ) {
      emitted.push(
        this.emitAlert({
          slo: 'latency_p95',
          severity: status.observed.p95LatencyMs > this.p95TargetMs * 1.5 ? 'critical' : 'warning',
          observedValue: status.observed.p95LatencyMs,
          targetValue: this.p95TargetMs,
          traceId: latestTrace.id,
          runbook: 'docs/knowledge/operations/gateway-runbook.md',
          message: `p95 latency SLO breached: ${status.observed.p95LatencyMs}ms > target ${this.p95TargetMs}ms.`,
        }),
      );
    }

    if (
      status.observed.availabilityDenominator >= 5 &&
      !status.compliance.availabilityMet &&
      latestTrace.status === 'error'
    ) {
      emitted.push(
        this.emitAlert({
          slo: 'availability',
          severity: status.observed.errorBudgetRemainingPct <= 0 ? 'critical' : 'warning',
          observedValue: status.observed.availability,
          targetValue: this.availabilityTarget,
          traceId: latestTrace.id,
          runbook: 'docs/knowledge/operations/tracing-runbook.md',
          message: `Availability SLO breached: ${(status.observed.availability * 100).toFixed(2)}% < target ${(this.availabilityTarget * 100).toFixed(2)}%.`,
        }),
      );
    }

    return emitted;
  }

  getAlerts(limit = 50): SloAlert[] {
    return this.alerts.slice(0, Math.min(200, Math.max(1, limit)));
  }

  clear(): void {
    this.alerts.length = 0;
  }

  private emitAlert(input: Omit<SloAlert, 'id' | 'timestamp'>): SloAlert {
    const alert: SloAlert = {
      id: `slo-${generateSpanId()}`,
      timestamp: new Date().toISOString(),
      ...input,
    };
    this.alerts.unshift(alert);
    if (this.alerts.length > this.maxAlerts) {
      this.alerts.pop();
    }
    this.logger.warn(alert.message);
    return alert;
  }
}
