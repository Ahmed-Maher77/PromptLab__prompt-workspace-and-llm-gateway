import { Injectable, Logger, Inject, Optional } from '@nestjs/common';
import { AUTH_CONFIG, ValidatedEnvironment } from '../common/config/env.validation';
import { CostAnomalyAlert, TraceRecord } from './observability.types';
import { generateSpanId } from './redaction.util';

interface BaselineWindow {
  tokens: number[];
  costs: number[];
}

/**
 * Detects anomalous token spend and USD cost spikes against a rolling per-feature baseline.
 */
@Injectable()
export class CostAnomalyService {
  private readonly logger = new Logger(CostAnomalyService.name);
  private readonly windowSize = 30;
  private readonly maxAlerts = 200;
  private readonly baselines = new Map<string, BaselineWindow>();
  private readonly alerts: CostAnomalyAlert[] = [];

  private readonly multiplier: number;
  private readonly minSamples: number;

  constructor(
    @Optional() @Inject(AUTH_CONFIG) private readonly config?: Partial<ValidatedEnvironment>,
  ) {
    this.multiplier = config?.COST_ANOMALY_MULTIPLIER ?? 3.0;
    this.minSamples = config?.COST_ANOMALY_MIN_SAMPLES ?? 5;
  }

  /**
   * Checks a completed trace against the rolling baseline for its feature, records an alert on spike,
   * and updates the rolling window.
   */
  evaluate(trace: TraceRecord): CostAnomalyAlert[] {
    const feature = trace.feature || trace.operation || 'unknown';
    const window = this.baselines.get(feature) ?? { tokens: [], costs: [] };
    const createdAlerts: CostAnomalyAlert[] = [];

    if (window.tokens.length >= this.minSamples && trace.totalTokens > 0) {
      const meanTokens = this.mean(window.tokens);
      const stdTokens = this.stdDev(window.tokens, meanTokens);
      const tokenThreshold = Math.max(meanTokens * this.multiplier, meanTokens + 2.5 * stdTokens, 500);

      if (trace.totalTokens > tokenThreshold) {
        const alert: CostAnomalyAlert = {
          id: `anom-${generateSpanId()}`,
          timestamp: new Date().toISOString(),
          traceId: trace.id,
          feature,
          model: trace.model,
          userId: trace.userId,
          metric: 'tokens',
          observedValue: trace.totalTokens,
          baselineMean: Math.round(meanTokens * 100) / 100,
          threshold: Math.round(tokenThreshold * 100) / 100,
          multiplier: this.multiplier,
          severity: trace.totalTokens > tokenThreshold * 1.5 ? 'critical' : 'warning',
          message: `Token spend spike for feature "${feature}" (${trace.totalTokens} tokens vs rolling baseline ${meanTokens.toFixed(1)}, threshold ${tokenThreshold.toFixed(1)}).`,
        };
        this.pushAlert(alert);
        createdAlerts.push(alert);
        this.logger.warn(alert.message);
      }
    }

    if (
      trace.estimatedCost !== null &&
      trace.estimatedCost !== undefined &&
      window.costs.length >= this.minSamples &&
      trace.estimatedCost > 0
    ) {
      const meanCost = this.mean(window.costs);
      const stdCost = this.stdDev(window.costs, meanCost);
      const costThreshold = Math.max(meanCost * this.multiplier, meanCost + 2.5 * stdCost, 0.005);

      if (trace.estimatedCost > costThreshold) {
        const alert: CostAnomalyAlert = {
          id: `anom-${generateSpanId()}`,
          timestamp: new Date().toISOString(),
          traceId: trace.id,
          feature,
          model: trace.model,
          userId: trace.userId,
          metric: 'cost_usd',
          observedValue: trace.estimatedCost,
          baselineMean: Math.round(meanCost * 1_000_000) / 1_000_000,
          threshold: Math.round(costThreshold * 1_000_000) / 1_000_000,
          multiplier: this.multiplier,
          severity: trace.estimatedCost > costThreshold * 1.5 ? 'critical' : 'warning',
          message: `Cost spike for feature "${feature}" ($${trace.estimatedCost.toFixed(6)} vs rolling baseline $${meanCost.toFixed(6)}, threshold $${costThreshold.toFixed(6)}).`,
        };
        this.pushAlert(alert);
        createdAlerts.push(alert);
        this.logger.warn(alert.message);
      }
    }

    // Update rolling window after evaluation so spikes don't mask themselves
    if (trace.totalTokens > 0) {
      window.tokens.push(trace.totalTokens);
      if (window.tokens.length > this.windowSize) window.tokens.shift();
    }
    if (trace.estimatedCost !== null && trace.estimatedCost !== undefined && trace.estimatedCost >= 0) {
      window.costs.push(trace.estimatedCost);
      if (window.costs.length > this.windowSize) window.costs.shift();
    }
    this.baselines.set(feature, window);

    return createdAlerts;
  }

  getAlerts(limit = 50): CostAnomalyAlert[] {
    return this.alerts.slice(0, Math.min(200, Math.max(1, limit)));
  }

  getBaselines(): Record<string, { samples: number; meanTokens: number; meanCostUsd: number }> {
    const summary: Record<string, { samples: number; meanTokens: number; meanCostUsd: number }> = {};
    for (const [feature, win] of this.baselines.entries()) {
      summary[feature] = {
        samples: win.tokens.length,
        meanTokens: win.tokens.length ? Math.round(this.mean(win.tokens) * 100) / 100 : 0,
        meanCostUsd: win.costs.length ? Math.round(this.mean(win.costs) * 1_000_000) / 1_000_000 : 0,
      };
    }
    return summary;
  }

  clear(): void {
    this.baselines.clear();
    this.alerts.length = 0;
  }

  private pushAlert(alert: CostAnomalyAlert): void {
    this.alerts.unshift(alert);
    if (this.alerts.length > this.maxAlerts) {
      this.alerts.pop();
    }
  }

  private mean(values: number[]): number {
    return values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0;
  }

  private stdDev(values: number[], mean: number): number {
    if (values.length < 2) return 0;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance);
  }
}
