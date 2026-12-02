import {
  Injectable,
  Logger,
  Inject,
  OnApplicationShutdown,
  Optional,
  NotFoundException,
  BadRequestException,
  BadGatewayException,
  UnprocessableEntityException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import {
  context,
  Span,
  SpanStatusCode,
  trace as otelTrace,
  Tracer,
  TraceFlags,
} from '@opentelemetry/api';
import { BasicTracerProvider, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { AUTH_CONFIG, ValidatedEnvironment } from '../common/config/env.validation';
import { PrismaService } from '../prisma/prisma.service';
import { ProvidersService } from '../providers/providers.service';
import { CostAnomalyService } from './cost-anomaly.service';
import { SloService, computePercentile } from './slo.service';
import { getTraceContext, isValidTraceId } from './trace-context';
import { EvaluateTraceDto } from './dto/evaluate-trace.dto';
import {
  TraceOperation,
  TraceRecord,
  TraceSpan,
  TraceEvaluationRecord,
  ObservabilityStatus,
  StageLatencyMetric,
  FeatureTokenUsageMetric,
  ObservabilityMetricsResponse,
  SloStatus,
  CostAnomalyAlert,
  SloAlert,
} from './observability.types';
import { generateSpanId, sanitizeTelemetry } from './redaction.util';
import {
  buildExportProcessors,
  createTracerProvider,
  OTEL_SPAN_PROCESSORS,
  toSafeAttributes,
  TRACER_NAME,
} from './otel-tracing';

const DEFAULT_LANGFUSE_BASE_URL = 'http://localhost:3001'; // matches .env.example and the documented local setup

const DEFAULT_FEATURE_BY_OPERATION: Record<TraceOperation, string> = {
  'playground.execute': 'prompt_studio',
  'comparison.slot': 'model_comparison',
  'conversation.turn': 'conversations',
  'compaction.preview': 'context_compaction',
  'gateway.request': 'gateway_api',
  'batch.item': 'batch_processing',
};

export function inferSpanStage(spanName: string, attributes?: Record<string, unknown>): string {
  const explicit = attributes?.['span.stage'];
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim();
  }
  if (spanName.startsWith('retrieval.')) return 'retrieval';
  if (spanName.startsWith('tool.')) return 'tool_call';
  if (spanName.startsWith('compaction.') || spanName.startsWith('prompt.compress')) return 'compaction';
  if (spanName.startsWith('semantic_cache.')) return 'semantic_cache';
  if (spanName.startsWith('router.')) return 'routing';
  if (spanName === 'quota.reserve') return 'quota_reserve';
  if (spanName === 'quota.reconcile') return 'quota_reconcile';
  if (spanName.startsWith('litellm.')) return 'gateway_call';
  return spanName;
}

export interface PreRecordedSpanInput {
  name: string;
  stage?: string;
  startTime: Date;
  endTime: Date;
  status?: 'ok' | 'error';
  attributes?: Record<string, unknown>;
}

export interface ActiveSpan {
  id: string;
  name: string;
  startTime: Date;
  end: (status?: 'ok' | 'error', attributes?: Record<string, unknown>) => void;
}

export interface ActiveTraceContext {
  /** Request-level correlation id (W3C trace id); may be shared by several trace records. */
  traceId: string;
  /** Unique id of the record this trace produces (what getTrace / evaluations address). */
  recordId: string;
  rootSpanId: string;
  traceparent: string;
  startSpan: (name: string, attributes?: Record<string, unknown>) => ActiveSpan;
  startRetrievalSpan: (source: string, attributes?: Record<string, unknown>) => ActiveSpan;
  startToolCallSpan: (toolName: string, attributes?: Record<string, unknown>) => ActiveSpan;
  startCompactionSpan: (mode: string, attributes?: Record<string, unknown>) => ActiveSpan;
  recordPreSpan: (input: PreRecordedSpanInput) => TraceSpan;
  complete: (params: {
    status: 'success' | 'error' | 'rate_limited';
    usage?: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      source: string;
    };
    cost?: number | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    metadata?: Record<string, unknown>;
  }) => TraceRecord;
}

/**
 * Tracing built on the OpenTelemetry SDK.
 *
 * Every LLM operation is a real OTel trace (crypto-random W3C IDs). Finished spans are exported in
 * batches, off the request path, to an OTLP collector and/or Langfuse (via its OTLP endpoint).
 * The service also keeps a redacted, in-memory copy of recent traces for the Observability page.
 */
@Injectable()
export class ObservabilityService implements OnApplicationShutdown {
  private readonly logger = new Logger(ObservabilityService.name);

  // In-memory ring buffer of recent traces for developer inspection
  private readonly traceBuffer: TraceRecord[] = [];
  private readonly evaluationsByTrace = new Map<string, TraceEvaluationRecord[]>();
  private readonly maxBufferSize = 500;

  private readonly tracerProvider: BasicTracerProvider;
  private readonly tracer: Tracer;

  constructor(
    @Inject(AUTH_CONFIG) private readonly authConfig: ValidatedEnvironment,
    private readonly configService: ConfigService,
    @Optional() @Inject(OTEL_SPAN_PROCESSORS) extraProcessors?: SpanProcessor[],
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly providersService?: ProvidersService,
    @Optional() private readonly costAnomalyService?: CostAnomalyService,
    @Optional() private readonly sloService?: SloService,
  ) {
    const langfuse = this.getLangfuseConfig();
    const exporters = this.isTelemetryEnabled()
      ? buildExportProcessors({
          otlpEndpoint: this.getOtelEndpoint(),
          langfuse:
            langfuse.publicKey && langfuse.secretKey
              ? { baseUrl: langfuse.baseUrl, publicKey: langfuse.publicKey, secretKey: langfuse.secretKey }
              : null,
        })
      : [];

    this.tracerProvider = createTracerProvider({
      serviceVersion: this.authConfig?.APP_VERSION,
      processors: [...exporters, ...(extraProcessors ?? [])],
    });
    this.tracer = this.tracerProvider.getTracer(TRACER_NAME, this.authConfig?.APP_VERSION);
  }

  /** Flushes queued spans so nothing is lost on a graceful shutdown. */
  async onApplicationShutdown(): Promise<void> {
    try {
      await this.tracerProvider.shutdown();
    } catch (err) {
      this.logger.warn(`Telemetry flush on shutdown failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Exports all queued spans now. Export failures are logged, never thrown. */
  async flush(): Promise<void> {
    try {
      await this.tracerProvider.forceFlush();
    } catch (err) {
      this.logger.warn(`Telemetry export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  isTelemetryEnabled(): boolean {
    return this.authConfig?.ENABLE_TELEMETRY ?? false;
  }

  getOtelEndpoint(): string | null {
    return this.configService.get<string>('OTEL_EXPORTER_OTLP_ENDPOINT') || null;
  }

  getLangfuseConfig(): { publicKey: string | null; secretKey: string | null; baseUrl: string } {
    return {
      publicKey: this.configService.get<string>('LANGFUSE_PUBLIC_KEY') || null,
      secretKey: this.configService.get<string>('LANGFUSE_SECRET_KEY') || null,
      baseUrl:
        this.authConfig?.LANGFUSE_BASEURL ||
        this.authConfig?.LANGFUSE_HOST ||
        DEFAULT_LANGFUSE_BASE_URL,
    };
  }

  /**
   * Starts a trace for an LLM operation. The root span is an OpenTelemetry span; its IDs form the
   * W3C traceparent that is forwarded to the gateway.
   */
  startTrace(params: {
    name: string;
    operation: TraceOperation;
    model: string;
    provider: string;
    userId?: string;
    feature?: string;
    traceId?: string;
    parentSpanId?: string;
    userAction?: string;
    metadata?: Record<string, unknown>;
  }): ActiveTraceContext {
    const traceStartTime = new Date();
    const ambient = getTraceContext();
    const feature = params.feature || DEFAULT_FEATURE_BY_OPERATION[params.operation] || params.operation;
    const userAction = params.userAction || ambient?.userAction;
    const explicitTraceId = isValidTraceId(params.traceId)
      ? params.traceId.toLowerCase()
      : isValidTraceId(ambient?.traceId)
        ? ambient.traceId.toLowerCase()
        : undefined;

    const rootAttributes: Record<string, unknown> = {
      'llm.model': params.model,
      'llm.provider': params.provider,
      'operation.name': params.operation,
      'promptlab.feature': feature,
      ...(userAction ? { 'user.action': userAction } : {}),
      'gen_ai.request.model': params.model,
      'gen_ai.system': params.provider,
      ...(params.userId ? { 'user.id': params.userId } : {}),
      ...(params.metadata || {}),
    };

    const parentContext = explicitTraceId
      ? otelTrace.setSpanContext(context.active(), {
          traceId: explicitTraceId,
          spanId: params.parentSpanId || ambient?.parentSpanId || generateSpanId(),
          traceFlags: TraceFlags.SAMPLED,
          isRemote: true,
        })
      : context.active();

    const rootOtelSpan: Span = this.tracer.startSpan(
      params.name,
      {
        startTime: traceStartTime,
        attributes: toSafeAttributes(rootAttributes),
      },
      parentContext,
    );
    const rootContext = otelTrace.setSpan(parentContext, rootOtelSpan);
    const { traceId, spanId: rootSpanId } = rootOtelSpan.spanContext();
    const traceparent = `00-${traceId}-${rootSpanId}-01`;
    const recordId = randomUUID();
    const spans: TraceSpan[] = [];
    const otelSpans = new Map<string, Span>();

    // Root span created automatically
    const rootSpan: TraceSpan = {
      id: rootSpanId,
      name: params.name,
      stage: 'root',
      startTime: traceStartTime.toISOString(),
      endTime: '',
      durationMs: 0,
      status: 'ok',
      attributes: {
        'llm.model': params.model,
        'llm.provider': params.provider,
        'operation.name': params.operation,
        'promptlab.feature': feature,
        ...(userAction ? { 'user.action': userAction } : {}),
        ...(params.metadata || {}),
      },
    };
    spans.push(rootSpan);

    const endOtelSpan = (
      otelSpan: Span,
      status: 'ok' | 'error',
      endTime: Date,
      attributes: Record<string, unknown>,
    ) => {
      otelSpan.setAttributes(toSafeAttributes(attributes));
      otelSpan.setStatus({ code: status === 'ok' ? SpanStatusCode.OK : SpanStatusCode.ERROR });
      otelSpan.end(endTime);
    };

    const startSpan = (name: string, attributes?: Record<string, unknown>): ActiveSpan => {
      const spanStart = new Date();
      const stage = inferSpanStage(name, attributes);
      const attrsWithStage = { ...(attributes || {}), 'span.stage': stage };
      const otelSpan = this.tracer.startSpan(
        name,
        { startTime: spanStart, attributes: toSafeAttributes(attrsWithStage) },
        rootContext,
      );
      const spanId = otelSpan.spanContext().spanId;
      otelSpans.set(spanId, otelSpan);
      const span: TraceSpan = {
        id: spanId,
        parentSpanId: rootSpanId,
        name,
        stage,
        startTime: spanStart.toISOString(),
        endTime: '',
        durationMs: 0,
        status: 'ok',
        attributes: attrsWithStage,
      };
      spans.push(span);

      return {
        id: spanId,
        name,
        startTime: spanStart,
        end: (status = 'ok', endAttributes = {}) => {
          if (span.endTime) return; // ending twice is a no-op, as in OpenTelemetry
          const spanEnd = new Date();
          endOtelSpan(otelSpan, status, spanEnd, endAttributes);
          span.endTime = spanEnd.toISOString();
          span.durationMs = Math.max(0, spanEnd.getTime() - spanStart.getTime());
          span.status = status;
          span.attributes = { ...span.attributes, ...endAttributes };
        },
      };
    };

    const recordPreSpan = (input: PreRecordedSpanInput): TraceSpan => {
      const stage = input.stage || inferSpanStage(input.name, input.attributes);
      const attrs = { ...(input.attributes || {}), 'span.stage': stage };
      const otelSpan = this.tracer.startSpan(
        input.name,
        { startTime: input.startTime, attributes: toSafeAttributes(attrs) },
        rootContext,
      );
      const status = input.status ?? 'ok';
      endOtelSpan(otelSpan, status, input.endTime, attrs);
      const traceSpan: TraceSpan = {
        id: otelSpan.spanContext().spanId,
        parentSpanId: rootSpanId,
        name: input.name,
        stage,
        startTime: input.startTime.toISOString(),
        endTime: input.endTime.toISOString(),
        durationMs: Math.max(0, input.endTime.getTime() - input.startTime.getTime()),
        status,
        attributes: attrs,
      };
      spans.push(traceSpan);
      return traceSpan;
    };

    const complete = (completeParams: {
      status: 'success' | 'error' | 'rate_limited';
      usage?: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
        source: string;
      };
      cost?: number | null;
      errorCode?: string | null;
      errorMessage?: string | null;
      metadata?: Record<string, unknown>;
    }): TraceRecord => {
      const traceEndTime = new Date();
      const durationMs = Math.max(0, traceEndTime.getTime() - traceStartTime.getTime());

      // Never export a span without an end time. Any child span a code path forgot to
      // close (early return, unexpected throw) is closed here and flagged so the gap is visible.
      for (const span of spans) {
        if (span !== rootSpan && !span.endTime) {
          span.endTime = traceEndTime.toISOString();
          span.durationMs = Math.max(0, traceEndTime.getTime() - new Date(span.startTime).getTime());
          span.status = completeParams.status === 'success' ? 'ok' : 'error';
          span.attributes = { ...span.attributes, 'span.closed_by_trace': true };
          const otelSpan = otelSpans.get(span.id);
          if (otelSpan) endOtelSpan(otelSpan, span.status, traceEndTime, { 'span.closed_by_trace': true });
        }
      }

      rootSpan.endTime = traceEndTime.toISOString();
      rootSpan.durationMs = durationMs;
      rootSpan.status = completeParams.status === 'success' ? 'ok' : 'error';
      endOtelSpan(rootOtelSpan, rootSpan.status, traceEndTime, {
        'trace.status': completeParams.status,
        'gen_ai.usage.input_tokens': completeParams.usage?.promptTokens,
        'gen_ai.usage.output_tokens': completeParams.usage?.completionTokens,
        'llm.usage.total_tokens': completeParams.usage?.totalTokens,
        'llm.usage.source': completeParams.usage?.source,
        'llm.cost.estimated': completeParams.cost ?? undefined,
        'error.type': completeParams.errorCode || undefined,
        'error.message': completeParams.errorMessage || undefined,
        ...(completeParams.metadata || {}),
      });

      const record: TraceRecord = {
        id: recordId,
        traceId,
        name: params.name,
        operation: params.operation,
        feature,
        ...(userAction ? { userAction } : {}),
        status: completeParams.status,
        startTime: traceStartTime.toISOString(),
        endTime: traceEndTime.toISOString(),
        durationMs,
        model: params.model,
        provider: params.provider,
        userId: params.userId || 'dev-user-001',
        inputTokens: completeParams.usage?.promptTokens || 0,
        outputTokens: completeParams.usage?.completionTokens || 0,
        totalTokens: completeParams.usage?.totalTokens || 0,
        tokenUsageSource: completeParams.usage?.source || 'estimated',
        estimatedCost: completeParams.cost ?? null,
        errorCode: completeParams.errorCode || null,
        errorMessage: completeParams.errorMessage || null,
        metadata: {
          traceparent,
          rootSpanId,
          ...(ambient?.requestId ? { requestId: ambient.requestId } : {}),
          ...(userAction ? { userAction } : {}),
          ...(params.metadata || {}),
          ...(completeParams.metadata || {}),
        },
        spans,
        evaluations: this.evaluationsByTrace.get(recordId) ?? [],
      };

      this.recordTrace(record);
      return record;
    };

    return {
      traceId,
      recordId,
      rootSpanId,
      traceparent,
      startSpan,
      startRetrievalSpan: (source, attrs) =>
        startSpan(`retrieval.${source}`, { ...attrs, 'span.stage': 'retrieval', 'retrieval.source': source }),
      startToolCallSpan: (toolName, attrs) =>
        startSpan('tool.call', { ...attrs, 'span.stage': 'tool_call', 'tool.name': toolName }),
      startCompactionSpan: (mode, attrs) =>
        startSpan(`compaction.${mode}`, { ...attrs, 'span.stage': 'compaction', 'compaction.mode': mode }),
      recordPreSpan,
      complete,
    };
  }

  /**
   * Stores a redacted copy of a finished trace in the in-memory ring buffer for the UI,
   * and evaluates cost anomaly and SLO rules.
   */
  recordTrace(trace: TraceRecord): void {
    if (!this.isTelemetryEnabled()) {
      return;
    }

    const normalized: TraceRecord = {
      ...trace,
      feature: trace.feature || DEFAULT_FEATURE_BY_OPERATION[trace.operation] || trace.operation,
      evaluations: trace.evaluations ?? this.evaluationsByTrace.get(trace.id) ?? [],
    };

    // Apply strict redaction to strip API keys, bearer tokens, and secrets
    const sanitizedTrace = sanitizeTelemetry(normalized);

    // Store in ring buffer
    this.traceBuffer.unshift(sanitizedTrace);
    if (this.traceBuffer.length > this.maxBufferSize) {
      this.traceBuffer.pop();
    }

    this.costAnomalyService?.evaluate(sanitizedTrace);
    this.sloService?.recordAndCheck(this.traceBuffer, sanitizedTrace);
  }

  /**
   * Returns list of recorded traces with optional filters.
   */
  getTraces(filters?: {
    status?: string;
    model?: string;
    operation?: string;
    feature?: string;
    traceId?: string;
    limit?: number;
  }): TraceRecord[] {
    let result = [...this.traceBuffer];

    if (filters?.status && filters.status !== 'all') {
      result = result.filter((t) => t.status === filters.status);
    }
    if (filters?.model) {
      result = result.filter((t) => t.model.toLowerCase() === filters.model?.toLowerCase());
    }
    if (filters?.operation) {
      result = result.filter((t) => t.operation === filters.operation);
    }
    if (filters?.feature) {
      result = result.filter((t) => t.feature === filters.feature);
    }
    if (filters?.traceId) {
      result = result.filter((t) => t.traceId === filters.traceId?.toLowerCase());
    }

    const limit = Math.min(200, Math.max(1, filters?.limit || 50));
    return result.slice(0, limit);
  }

  /**
   * Returns one trace record by its unique record id. The request-level correlation id
   * (`traceId`) can match several records, so use getTraces({ traceId }) for that.
   */
  getTrace(recordId: string): TraceRecord | null {
    const found = this.traceBuffer.find((t) => t.id === recordId) || null;
    if (!found) return null;
    const evals = this.evaluationsByTrace.get(recordId);
    if (evals && evals.length > 0) {
      return { ...found, evaluations: evals };
    }
    return found;
  }

  /** Computes p50 and p95 latencies per pipeline stage across recorded traces. */
  getStageLatencies(traces: TraceRecord[] = this.traceBuffer): StageLatencyMetric[] {
    const byStage = new Map<string, { durations: number[]; errorCount: number }>();

    for (const trace of traces) {
      for (const span of trace.spans || []) {
        const stage = span.stage || inferSpanStage(span.name, span.attributes);
        if (stage === 'root') continue;
        const entry = byStage.get(stage) ?? { durations: [], errorCount: 0 };
        entry.durations.push(Math.max(0, span.durationMs ?? 0));
        if (span.status === 'error') {
          entry.errorCount += 1;
        }
        byStage.set(stage, entry);
      }
    }

    const rows: StageLatencyMetric[] = [];
    for (const [stage, data] of byStage.entries()) {
      const count = data.durations.length;
      const sum = data.durations.reduce((acc, d) => acc + d, 0);
      rows.push({
        stage,
        count,
        errorCount: data.errorCount,
        p50Ms: computePercentile(data.durations, 50) ?? 0,
        p95Ms: computePercentile(data.durations, 95) ?? 0,
        avgMs: count > 0 ? Math.round((sum / count) * 100) / 100 : 0,
        maxMs: count > 0 ? Math.max(...data.durations) : 0,
      });
    }

    return rows.sort((a, b) => b.count - a.count || a.stage.localeCompare(b.stage));
  }

  /** Aggregates token usage and estimated USD cost per feature across recorded traces. */
  getFeatureTokenUsage(traces: TraceRecord[] = this.traceBuffer): FeatureTokenUsageMetric[] {
    const byFeature = new Map<string, FeatureTokenUsageMetric>();

    for (const trace of traces) {
      const feature = trace.feature || DEFAULT_FEATURE_BY_OPERATION[trace.operation] || trace.operation;
      const current = byFeature.get(feature) ?? {
        feature,
        traceCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
      };
      current.traceCount += 1;
      current.inputTokens += trace.inputTokens || 0;
      current.outputTokens += trace.outputTokens || 0;
      current.totalTokens += trace.totalTokens || 0;
      current.estimatedCostUsd =
        Math.round((current.estimatedCostUsd + (trace.estimatedCost || 0)) * 1_000_000) / 1_000_000;
      byFeature.set(feature, current);
    }

    return Array.from(byFeature.values()).sort((a, b) => b.totalTokens - a.totalTokens);
  }

  getSlos(): SloStatus {
    if (this.sloService) {
      return this.sloService.evaluate(this.traceBuffer);
    }
    const fallbackSlo = new SloService(this.authConfig);
    return fallbackSlo.evaluate(this.traceBuffer);
  }

  getAlerts(): { costAnomalies: CostAnomalyAlert[]; sloAlerts: SloAlert[] } {
    return {
      costAnomalies: this.costAnomalyService?.getAlerts() ?? [],
      sloAlerts: this.sloService?.getAlerts() ?? [],
    };
  }

  getMetrics(): ObservabilityMetricsResponse {
    const alerts = this.getAlerts();
    return {
      totalTraces: this.traceBuffer.length,
      stageLatencies: this.getStageLatencies(),
      featureUsage: this.getFeatureTokenUsage(),
      sloStatus: this.getSlos(),
      costAnomalyAlertCount: alerts.costAnomalies.length,
      sloAlertCount: alerts.sloAlerts.length,
    };
  }

  /**
   * Attaches a quality evaluation score (either explicit or generated by an LLM-as-judge call)
   * to a trace in memory and persists it to PostgreSQL when available.
   */
  async evaluateTrace(
    recordId: string,
    dto: EvaluateTraceDto,
    evaluatorUserId: string,
  ): Promise<TraceEvaluationRecord> {
    const trace = this.getTrace(recordId);
    if (!trace) {
      throw new NotFoundException(`Trace with ID "${recordId}" was not found.`);
    }

    const rubric = dto.rubric || 'overall_quality';
    const maxScore = dto.maxScore ?? 5;
    let score = dto.score;
    let reasoning = dto.reasoning ?? null;
    let dimensions: Record<string, number> | null = dto.dimensions ?? null;
    let evaluator = 'manual-judge';
    let judgeModel: string | null = dto.judgeModel ?? null;

    if (score === undefined) {
      const canRunJudge = dto.runJudge !== false && this.providersService && (dto.prompt || dto.output);
      if (!canRunJudge || !this.providersService) {
        // Never fabricate a score: without an explicit score the judge must actually run.
        throw new BadRequestException(
          'Provide an explicit "score", or provide "prompt"/"output" and leave "runJudge" enabled so the LLM judge can score the trace.',
        );
      }

      const targetModel = dto.judgeModel || trace.model || 'gpt-4o-mini';
      judgeModel = targetModel;
      let judgeResult: Awaited<ReturnType<ProvidersService['executeChatCompletion']>>;
      try {
        judgeResult = await this.providersService.executeChatCompletion({
          model: targetModel,
          temperature: 0,
          maxTokens: 300,
          responseFormat: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content:
                `You are an impartial LLM quality judge. Evaluate the assistant output for rubric "${rubric}" on a 0..${maxScore} scale. ` +
                'Respond strictly as JSON: {"score": number, "reasoning": string, "dimensions": {"relevance": number, "accuracy": number, "clarity": number}}.',
            },
            {
              role: 'user',
              content: `Prompt:
${dto.prompt ?? '(not provided)'}

Output:
${dto.output ?? '(not provided)'}`,
            },
          ],
          traceId: trace.traceId,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`LLM judge call failed for trace ${recordId}: ${message}`);
        throw new BadGatewayException(`LLM judge call failed: ${message}`);
      }

      if (!judgeResult.success) {
        const message = judgeResult.errorMessage || judgeResult.errorType || 'unknown judge error';
        this.logger.warn(`LLM judge failed for trace ${recordId}: ${message}`);
        throw new BadGatewayException(`LLM judge failed: ${message}`);
      }

      const parsed = this.parseJudgeResponse(judgeResult.content, maxScore);
      if (!parsed) {
        this.logger.warn(`LLM judge returned an unparseable response for trace ${recordId}.`);
        throw new UnprocessableEntityException(
          'LLM judge returned a response that is not valid score JSON; no evaluation was stored.',
        );
      }
      score = parsed.score;
      reasoning = parsed.reasoning;
      dimensions = parsed.dimensions;
      evaluator = 'llm-judge';
    }

    const clampedScore = Math.max(0, Math.min(maxScore, Math.round(score * 100) / 100));
    let record: TraceEvaluationRecord = {
      id: `eval-${generateSpanId()}`,
      traceId: recordId,
      evaluator,
      judgeModel,
      score: clampedScore,
      maxScore,
      rubric,
      reasoning,
      dimensions,
      createdBy: evaluatorUserId,
      createdAt: new Date().toISOString(),
    };

    if (this.prisma?.traceEvaluation) {
      try {
        const saved = await this.prisma.traceEvaluation.create({
          data: {
            traceId: recordId,
            evaluator,
            judgeModel,
            score: clampedScore,
            maxScore,
            rubric,
            reasoning,
            dimensions: (dimensions ?? undefined) as any,
            createdBy: evaluatorUserId,
          },
        });
        record = {
          id: saved.id,
          traceId: saved.traceId,
          evaluator: saved.evaluator,
          judgeModel: saved.judgeModel,
          score: saved.score,
          maxScore: saved.maxScore,
          rubric: saved.rubric,
          reasoning: saved.reasoning,
          dimensions: (saved.dimensions as Record<string, number> | null) ?? null,
          createdBy: saved.createdBy,
          createdAt: saved.createdAt.toISOString(),
        };
      } catch (err) {
        // Do not hand back an unsaved record with a made-up id as if it had been persisted.
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`Could not persist trace evaluation for ${recordId} to DB: ${message}`);
        throw new ServiceUnavailableException('The evaluation could not be saved; please retry.');
      }
    }

    const existing = this.evaluationsByTrace.get(recordId) ?? [];
    existing.unshift(record);
    this.evaluationsByTrace.set(recordId, existing);
    const inBuffer = this.traceBuffer.find((t) => t.id === recordId);
    if (inBuffer) {
      inBuffer.evaluations = existing;
    }

    return sanitizeTelemetry(record);
  }

  async getTraceEvaluations(recordId: string): Promise<TraceEvaluationRecord[]> {
    if (this.prisma?.traceEvaluation) {
      try {
        const rows = await this.prisma.traceEvaluation.findMany({
          where: { traceId: recordId },
          orderBy: { createdAt: 'desc' },
        });
        if (rows.length > 0) {
          return rows.map((r) => ({
            id: r.id,
            traceId: r.traceId,
            evaluator: r.evaluator,
            judgeModel: r.judgeModel,
            score: r.score,
            maxScore: r.maxScore,
            rubric: r.rubric,
            reasoning: r.reasoning,
            dimensions: (r.dimensions as Record<string, number> | null) ?? null,
            createdBy: r.createdBy,
            createdAt: r.createdAt.toISOString(),
          }));
        }
      } catch {
        // fall back to in-memory buffer
      }
    }
    return this.evaluationsByTrace.get(recordId) ?? [];
  }

  private parseJudgeResponse(
    raw: string | undefined,
    maxScore: number,
  ): { score: number; reasoning: string | null; dimensions: Record<string, number> | null } | null {
    if (!raw) return null;
    try {
      const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      if (typeof parsed.score !== 'number' || !Number.isFinite(parsed.score)) return null;
      const score = Math.max(0, Math.min(maxScore, parsed.score));
      const reasoning = typeof parsed.reasoning === 'string' ? parsed.reasoning : null;
      const dimensions =
        parsed.dimensions && typeof parsed.dimensions === 'object' && !Array.isArray(parsed.dimensions)
          ? (parsed.dimensions as Record<string, number>)
          : null;
      return { score, reasoning, dimensions };
    } catch {
      return null;
    }
  }

  /**
   * Returns telemetry engine status and connectivity details.
   */
  getStatus(): ObservabilityStatus {
    const otelEndpoint = this.getOtelEndpoint();
    const langfuse = this.getLangfuseConfig();

    return {
      telemetryEnabled: this.isTelemetryEnabled(),
      otelConfigured: !!otelEndpoint,
      otelEndpoint,
      langfuseConfigured: !!(langfuse.publicKey && langfuse.secretKey),
      langfuseHost: langfuse.publicKey ? langfuse.baseUrl : null,
      totalTracesRecorded: this.traceBuffer.length,
      privacyRedactionActive: true,
      supportedTracedOperations: [
        'playground.execute',
        'comparison.slot',
        'conversation.turn',
        'compaction.preview',
        'gateway.request',
        'batch.item',
      ],
    };
  }

  /**
   * Clears in-memory traces for test resets.
   */
  clearTraces(): void {
    this.traceBuffer.length = 0;
    this.evaluationsByTrace.clear();
    this.costAnomalyService?.clear();
    this.sloService?.clear();
  }
}
