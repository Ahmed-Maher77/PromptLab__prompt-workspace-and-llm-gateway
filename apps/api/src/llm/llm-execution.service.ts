import { Injectable, Logger, HttpException, Optional } from '@nestjs/common';
import { ProvidersService, CompletionResult } from '../providers/providers.service';
import { ModelCatalogService } from '../providers/model-catalog.service';
import { UsageService } from '../usage/usage.service';
import {
  ObservabilityService,
  ActiveTraceContext,
  PreRecordedSpanInput,
} from '../observability/observability.service';
import { getTraceContext } from '../observability/trace-context';
import { TokenCounterService } from '../tokens/token-counter.service';
import { StoredLlmResponse } from '../usage/usage.types';
import { conflict } from '../common/utils/conflict.util';
import { toUsageOperation } from '../common/enums/usage.enums';
import { SemanticCacheService } from './semantic-cache/semantic-cache.service';
import { ModelRouterService, RoutingDecision } from './routing/model-router.service';

export type LlmOperation =
  | 'playground.execute'
  | 'comparison.slot'
  | 'conversation.turn'
  | 'compaction.preview'
  | 'gateway.request'
  | 'batch.item';

export interface ExecuteToolHandler {
  name: string;
  attributes?: Record<string, unknown>;
  run: () => Promise<unknown> | unknown;
}

export interface ExecuteLlmParams {
  userId: string;
  operation: LlmOperation;
  model: string;
  provider?: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  maxTokens?: number;
  responseFormat?: { type: 'json_object' };
  idempotencyKey?: string;
  conversationId?: string;
  metadata?: Record<string, unknown>;
  name?: string;
  feature?: string;
  tenantId?: string;
  serviceName?: string;
  serviceKeyId?: string;
  useSemanticCache?: boolean;
  semanticCacheThreshold?: number;
  autoRoute?: boolean;
  taskTypeHint?: string;
  fallbackDeployments?: string[];
  preSpans?: PreRecordedSpanInput[];
  toolHandlers?: ExecuteToolHandler[];
  onAfterCompletion?: (result: CompletionResult, trace?: ActiveTraceContext) => void;
}

export interface LlmExecutionResult extends CompletionResult {
  cost: number | null;
  costSource?: 'provider-reported' | 'catalog-estimate';
  traceId?: string;
  requestId: string;
  isReplay?: boolean;
  cacheHit?: boolean;
  cacheSimilarity?: number;
  routingDecision?: RoutingDecision;
}

export type LlmStreamEvent =
  | { type: 'meta'; traceId?: string; requestId: string; model: string; cacheHit: boolean }
  | { type: 'delta'; content: string; ttftMs?: number }
  | { type: 'done'; result: LlmExecutionResult & { ttftMs?: number } }
  | { type: 'error'; error: { code?: string; message: string; traceId?: string } };

@Injectable()
export class LlmExecutionService {
  private readonly logger = new Logger(LlmExecutionService.name);

  constructor(
    private readonly usageService: UsageService,
    private readonly observabilityService: ObservabilityService,
    private readonly providersService: ProvidersService,
    private readonly modelCatalog: ModelCatalogService,
    @Optional() private readonly tokenCounter?: TokenCounterService,
    @Optional() private readonly semanticCache?: SemanticCacheService,
    @Optional() private readonly modelRouter?: ModelRouterService,
  ) {}

  /**
   * Executes multiple independent LLM calls concurrently via Promise.all.
   */
  async executeMany(calls: ExecuteLlmParams[]): Promise<LlmExecutionResult[]> {
    return Promise.all(calls.map((c) => this.execute(c)));
  }

  /**
   * Executes multiple independent LLM calls concurrently via Promise.allSettled.
   */
  async executeManySettled(
    calls: ExecuteLlmParams[],
  ): Promise<PromiseSettledResult<LlmExecutionResult>[]> {
    return Promise.allSettled(calls.map((c) => this.execute(c)));
  }

  /**
   * Centralized execution pipeline for all LLM gateway calls.
   * Executes in strict order:
   * 1. Start distributed trace / spans (preserving ambient traceId & recording pre-spans)
   * 2. Optional complexity routing (when autoRoute is enabled)
   * 3. Optional semantic cache lookup (before reserving/charging quota)
   * 4. Reserve estimated quota via claim-first (only creator may call provider)
   * 5. Optional pre-call tool handlers (each traced with a tool.call span)
   * 6. Call the provider inside try / finally (with same-model deployment fallback)
   * 7. In finally: guaranteed usage reconciliation, semantic cache store, span closure, trace completion.
   */
  async execute(params: ExecuteLlmParams): Promise<LlmExecutionResult> {
    const ambient = getTraceContext();
    const tenantId = params.tenantId ?? ambient?.tenantId;
    const serviceName = params.serviceName ?? ambient?.serviceName;
    const serviceKeyId = params.serviceKeyId ?? ambient?.serviceKeyId;
    let effectiveModel = params.model;
    let effectiveProvider = params.provider || 'gateway';
    let routingDecision: RoutingDecision | undefined;

    const requestId =
      params.idempotencyKey ||
      `req-${params.operation.replace('.', '-')}-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const traceName = params.name || `${params.operation} (${effectiveModel})`;

    // 1. Initialize observability trace
    const trace: ActiveTraceContext | undefined = this.observabilityService.startTrace({
      name: traceName,
      operation: params.operation,
      feature: params.feature,
      model: effectiveModel,
      provider: effectiveProvider,
      userId: params.userId,
      metadata: {
        requestId,
        conversationId: params.conversationId,
        ...(tenantId ? { tenantId } : {}),
        ...(serviceName ? { serviceName } : {}),
        ...(params.metadata || {}),
      },
    });

    if (params.preSpans && trace?.recordPreSpan) {
      for (const pre of params.preSpans) {
        trace.recordPreSpan(pre);
      }
    }

    // 2. Optional cost-aware complexity routing
    if (params.autoRoute && this.modelRouter) {
      const routeSpan = trace?.startSpan('router.classify', {
        'span.stage': 'routing',
        requestedModel: params.model,
      });
      try {
        routingDecision = await this.modelRouter.selectModel({
          messages: params.messages,
          preferredModel: params.model,
          taskTypeHint: params.taskTypeHint,
        });
        effectiveModel = routingDecision.selectedModel;
        effectiveProvider = routingDecision.provider || effectiveProvider;
        routeSpan?.end('ok', {
          tier: routingDecision.tier,
          selectedModel: effectiveModel,
          score: routingDecision.score,
        });
      } catch (routeErr) {
        routeSpan?.end('error', {
          error: routeErr instanceof Error ? routeErr.message : String(routeErr),
        });
      }
    }

    // 3. Optional semantic cache lookup (only on fresh non-replayed calls)
    const cacheEnabled = this.semanticCache?.isEnabled(params.useSemanticCache) ?? false;
    const partitionKey =
      cacheEnabled && this.semanticCache
        ? this.semanticCache.buildPartitionKey({
            userId: params.userId,
            tenantId,
            model: effectiveModel,
            provider: effectiveProvider,
            temperature: params.temperature,
            maxTokens: params.maxTokens,
            responseFormat: params.responseFormat,
            messages: params.messages,
          })
        : undefined;

    if (cacheEnabled && this.semanticCache && partitionKey) {
      const cacheSpan = trace?.startSpan('semantic_cache.lookup', {
        'span.stage': 'semantic_cache',
        model: effectiveModel,
      });
      const lookup = await this.semanticCache.lookup({
        partitionKey,
        messages: params.messages,
        threshold: params.semanticCacheThreshold,
      });
      cacheSpan?.end('ok', {
        cacheHit: lookup.hit,
        similarity: lookup.similarity,
        embedder: lookup.embedder,
      });

      if (lookup.hit && lookup.entry) {
        trace?.complete({
          status: 'success',
          usage: lookup.entry.usage,
          cost: 0,
          metadata: {
            cacheHit: true,
            cacheSimilarity: lookup.similarity,
            ...(routingDecision ? { routingDecision } : {}),
          },
        });
        return {
          success: true,
          model: lookup.entry.model || effectiveModel,
          content: lookup.entry.content,
          latencyMs: 1,
          usage: lookup.entry.usage,
          cost: 0,
          costSource: lookup.entry.costSource,
          traceId: trace?.traceId,
          requestId,
          isReplay: false,
          cacheHit: true,
          cacheSimilarity: lookup.similarity,
          ...(routingDecision ? { routingDecision } : {}),
        };
      }
    }

    // Calculate prompt input token estimate across all messages using model-aware TokenCounterService
    const inputEstimate = this.tokenCounter
      ? this.tokenCounter.countMessages(params.messages, effectiveModel, effectiveProvider).tokens
      : params.messages.reduce((sum, m) => {
          const content = m.content || '';
          const tokens = this.providersService.estimateTokens(content, effectiveModel, effectiveProvider);
          return sum + (tokens || 1);
        }, 0);
    const estimatedTokens = Math.max(1, inputEstimate + (params.maxTokens || 1024));

    let reserved = false;
    let isReplay = false;
    let completionResult: CompletionResult | undefined;
    let executionError: any;
    let llmSpan: any;
    let calculatedCost: number | null = null;
    let costSource: 'provider-reported' | 'catalog-estimate' | undefined;

    const reserveSpan = trace?.startSpan('quota.reserve', {
      estimatedTokens,
      requestId,
      userId: params.userId,
    });

    try {
      // 4. Reserve quota before dispatching (claim-first)
      const reservation = await this.usageService.reserveUsage({
        requestId,
        userId: params.userId,
        model: effectiveModel,
        provider: effectiveProvider,
        estimatedTokens,
        conversationId: params.conversationId,
        operation: toUsageOperation(params.operation),
        tenantId,
        feature: params.feature,
        serviceName,
        serviceKeyId,
        traceId: trace?.traceId,
      });

      // If this call did not create the record, handle replay / in-progress
      if (reservation.created === false) {
        const existingRecord = reservation.record;
        if (!existingRecord || existingRecord.status === 'reserved' || existingRecord.status === 'reconciling') {
          throw conflict('REQUEST_IN_PROGRESS');
        }

        if (existingRecord.status === 'reconciled') {
          if (!existingRecord.responseBody) {
            throw conflict('IDEMPOTENCY_RESULT_UNAVAILABLE');
          }

          isReplay = true;
          reserveSpan?.end('ok', { replayed: true });
          const stored = existingRecord.responseBody as unknown as StoredLlmResponse;
          completionResult = {
            success: stored.success,
            content: stored.content,
            model: stored.model,
            latencyMs: stored.latencyMs,
            usage: stored.usage,
            errorMessage: stored.error,
            errorType: stored.errorType as CompletionResult['errorType'],
            cost: stored.cost ?? null,
            costSource: stored.costSource,
            upstreamStatus: stored.upstreamStatus,
          };
          calculatedCost = stored.cost ?? null;
          costSource = stored.costSource;

          return {
            success: stored.success,
            content: stored.content,
            model: stored.model,
            latencyMs: stored.latencyMs,
            usage: stored.usage,
            cost: stored.cost ?? null,
            costSource: stored.costSource,
            upstreamStatus: stored.upstreamStatus,
            traceId: trace?.traceId || stored.traceId,
            requestId,
            isReplay: true,
          };
        }

        // status === 'failed' or 'timeout-ambiguous'
        throw conflict('IDEMPOTENCY_KEY_REUSED');
      }

      reserved = true;
      reserveSpan?.end('ok');

      // 5. Optional tool handlers traced as tool.call spans
      if (params.toolHandlers && params.toolHandlers.length > 0) {
        for (const handler of params.toolHandlers) {
          const toolSpan = trace?.startToolCallSpan
            ? trace.startToolCallSpan(handler.name, handler.attributes)
            : trace?.startSpan('tool.call', { 'tool.name': handler.name, ...(handler.attributes || {}) });
          try {
            await handler.run();
            toolSpan?.end('ok');
          } catch (toolErr) {
            toolSpan?.end('error', {
              error: toolErr instanceof Error ? toolErr.message : String(toolErr),
            });
            throw toolErr;
          }
        }
      }

      // 6. Dispatch to LLM provider
      llmSpan = trace?.startSpan('litellm.chat_completion', { model: effectiveModel });
      completionResult = await this.providersService.executeChatCompletion({
        model: effectiveModel,
        provider: effectiveProvider,
        messages: params.messages,
        temperature: params.temperature,
        maxTokens: params.maxTokens,
        ...(params.responseFormat ? { responseFormat: params.responseFormat } : {}),
        ...(params.fallbackDeployments ? { fallbackDeployments: params.fallbackDeployments } : {}),
        traceId: trace?.traceId,
        spanId: llmSpan?.id,
        requestId,
      });

      llmSpan?.end(completionResult.success ? 'ok' : 'error', {
        latencyMs: completionResult.latencyMs,
        errorCode: completionResult.errorType,
        ...(completionResult.fallback?.used
          ? {
              fallbackUsed: true,
              activeDeployment: completionResult.fallback.activeDeployment,
              attempts: completionResult.fallback.attempts,
            }
          : {}),
      });

      if (params.onAfterCompletion && completionResult) {
        params.onAfterCompletion(completionResult, trace);
      }
    } catch (err: any) {
      executionError = err;
      if (!reserved) {
        reserveSpan?.end('error', { error: err?.message || String(err) });
      } else if (llmSpan) {
        llmSpan?.end('error', { error: err?.message || String(err) });
      }
      throw err;
    } finally {
      // 7. Resolve cost: prefer provider-reported cost, otherwise calculate from catalog
      if (completionResult?.cost !== undefined && completionResult?.cost !== null) {
        calculatedCost = completionResult.cost;
        costSource = completionResult.costSource || 'catalog-estimate';
      } else if (completionResult?.usage) {
        const est = await this.modelCatalog.calculateCost(
          effectiveModel,
          completionResult.usage.promptTokens || 0,
          completionResult.usage.completionTokens || 0,
        );
        calculatedCost = est.cost;
        costSource = est.costSource;
      }

      // Store successful completion in semantic cache when enabled
      if (
        cacheEnabled &&
        this.semanticCache &&
        partitionKey &&
        !isReplay &&
        completionResult?.success &&
        completionResult.content !== undefined
      ) {
        await this.semanticCache
          .storeResponse({
            partitionKey,
            messages: params.messages,
            value: {
              content: completionResult.content,
              model: completionResult.model || effectiveModel,
              usage: completionResult.usage ?? {
                promptTokens: inputEstimate,
                completionTokens: 0,
                totalTokens: inputEstimate,
                source: 'estimated',
              },
              cost: calculatedCost,
              costSource,
            },
          })
          .catch(() => undefined);
      }

      // 8. Guaranteed usage reconciliation whenever a quota reservation was established
      if (reserved) {
        const reconcileSpan = trace?.startSpan('quota.reconcile', { requestId });
        try {
          const isSuccess = completionResult ? completionResult.success : false;
          const errorMsg =
            completionResult?.errorMessage ||
            executionError?.message ||
            (executionError ? String(executionError) : undefined);
          const typedError = this.mapErrorType(completionResult?.errorType, executionError);

          const responseBody = isSuccess
            ? {
                success: true,
                model: completionResult?.model || effectiveModel,
                content: completionResult?.content || '',
                latencyMs: completionResult?.latencyMs || 0,
                usage: completionResult?.usage,
                cost: calculatedCost,
                costSource,
                upstreamStatus: completionResult?.upstreamStatus,
                traceId: trace?.traceId,
                requestId,
              }
            : {
                success: false,
                model: effectiveModel,
                latencyMs: completionResult?.latencyMs || 0,
                error: errorMsg,
                errorType: typedError,
                upstreamStatus: completionResult?.upstreamStatus,
                traceId: trace?.traceId,
                requestId,
              };

          await this.usageService.reconcileUsage({
            requestId,
            userId: params.userId,
            success: isSuccess,
            usage: completionResult?.usage,
            latencyMs: completionResult?.latencyMs,
            cost: calculatedCost,
            costSource,
            error: errorMsg,
            errorType: typedError,
            traceId: trace?.traceId,
            fallbackUsed: completionResult?.fallback?.used,
            deploymentId: completionResult?.fallback?.activeDeployment,
            responseBody,
          });
          reconcileSpan?.end('ok');
        } catch (reconcileErr: any) {
          reconcileSpan?.end('error', { error: reconcileErr?.message || String(reconcileErr) });
          this.logger.error(
            `Failed to reconcile usage for ${requestId}: ${reconcileErr?.message || reconcileErr}`,
            reconcileErr?.stack,
          );
        }
      }

      let traceStatus: 'success' | 'error' | 'rate_limited' = 'error';
      let errorCode = completionResult?.errorType || (executionError ? 'EXECUTION_EXCEPTION' : undefined);

      if (isReplay) {
        traceStatus = 'success';
        errorCode = undefined;
      } else if (completionResult?.success) {
        traceStatus = 'success';
      } else if (
        !reserved &&
        executionError instanceof HttpException &&
        executionError.getStatus() === 429
      ) {
        // Our own quota / rate limit rejected the request before any provider call.
        traceStatus = 'rate_limited';
        errorCode = 'RATE_LIMIT_EXCEEDED';
      } else if (this.mapErrorType(completionResult?.errorType) === 'RATE_LIMITED') {
        // The upstream provider rate-limited or quota-limited the call.
        traceStatus = 'rate_limited';
      }

      trace?.complete({
        status: traceStatus,
        usage: completionResult?.usage,
        cost: calculatedCost,
        errorCode,
        errorMessage: isReplay
          ? undefined
          : completionResult?.errorMessage ||
            executionError?.message ||
            (executionError ? String(executionError) : undefined),
        metadata: {
          ...(isReplay ? { replayed: true } : {}),
          ...(costSource ? { costSource } : {}),
          ...(completionResult?.upstreamStatus ? { upstreamStatus: completionResult.upstreamStatus } : {}),
          ...(completionResult?.fallback ? { fallback: completionResult.fallback } : {}),
          ...(routingDecision ? { routingDecision } : {}),
        },
      });
    }

    const finalResult: LlmExecutionResult = {
      ...completionResult!,
      cost: calculatedCost,
      costSource: costSource ?? completionResult?.costSource,
      traceId: trace?.traceId,
      requestId,
      isReplay: false,
      cacheHit: false,
      ...(routingDecision ? { routingDecision } : {}),
    };

    return finalResult;
  }

  /**
   * Streams an LLM completion over SSE while preserving semantic cache reuse,
   * two-phase quota reservation/reconciliation, and distributed tracing.
   */
  async *executeStream(
    params: ExecuteLlmParams & { signal?: AbortSignal },
  ): AsyncGenerator<LlmStreamEvent> {
    const ambient = getTraceContext();
    const tenantId = params.tenantId ?? ambient?.tenantId;
    const serviceName = params.serviceName ?? ambient?.serviceName;
    const serviceKeyId = params.serviceKeyId ?? ambient?.serviceKeyId;
    let effectiveModel = params.model;
    let effectiveProvider = params.provider || 'gateway';
    let routingDecision: RoutingDecision | undefined;

    const requestId =
      params.idempotencyKey ||
      `req-${params.operation.replace('.', '-')}-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;

    const trace = this.observabilityService.startTrace({
      name: params.name || `${params.operation} (${effectiveModel})`,
      operation: params.operation,
      feature: params.feature,
      model: effectiveModel,
      provider: effectiveProvider,
      userId: params.userId,
      metadata: { requestId, conversationId: params.conversationId, streaming: true },
    });

    if (params.preSpans && trace?.recordPreSpan) {
      for (const pre of params.preSpans) {
        trace.recordPreSpan(pre);
      }
    }

    if (params.autoRoute && this.modelRouter) {
      const routeSpan = trace?.startSpan('router.classify', { 'span.stage': 'routing' });
      routingDecision = await this.modelRouter.selectModel({
        messages: params.messages,
        preferredModel: params.model,
        taskTypeHint: params.taskTypeHint,
      });
      effectiveModel = routingDecision.selectedModel;
      effectiveProvider = routingDecision.provider || effectiveProvider;
      routeSpan?.end('ok', { selectedModel: effectiveModel, tier: routingDecision.tier });
    }

    const cacheEnabled = this.semanticCache?.isEnabled(params.useSemanticCache) ?? false;
    const partitionKey =
      cacheEnabled && this.semanticCache
        ? this.semanticCache.buildPartitionKey({
            userId: params.userId,
            tenantId,
            model: effectiveModel,
            provider: effectiveProvider,
            temperature: params.temperature,
            maxTokens: params.maxTokens,
            responseFormat: params.responseFormat,
            messages: params.messages,
          })
        : undefined;

    if (cacheEnabled && this.semanticCache && partitionKey) {
      const cacheSpan = trace?.startSpan('semantic_cache.lookup', { 'span.stage': 'semantic_cache' });
      const lookup = await this.semanticCache.lookup({
        partitionKey,
        messages: params.messages,
        threshold: params.semanticCacheThreshold,
      });
      cacheSpan?.end('ok', { cacheHit: lookup.hit, similarity: lookup.similarity });
      if (lookup.hit && lookup.entry) {
        yield {
          type: 'meta',
          traceId: trace?.traceId,
          requestId,
          model: lookup.entry.model || effectiveModel,
          cacheHit: true,
        };
        if (lookup.entry.content) {
          yield { type: 'delta', content: lookup.entry.content, ttftMs: 1 };
        }
        trace?.complete({
          status: 'success',
          usage: lookup.entry.usage,
          cost: 0,
          metadata: { cacheHit: true, streaming: true },
        });
        yield {
          type: 'done',
          result: {
            success: true,
            model: lookup.entry.model || effectiveModel,
            content: lookup.entry.content,
            latencyMs: 1,
            ttftMs: 1,
            usage: lookup.entry.usage,
            cost: 0,
            costSource: lookup.entry.costSource,
            traceId: trace?.traceId,
            requestId,
            cacheHit: true,
            cacheSimilarity: lookup.similarity,
          },
        };
        return;
      }
    }

    const inputEstimate = this.tokenCounter
      ? this.tokenCounter.countMessages(params.messages, effectiveModel, effectiveProvider).tokens
      : params.messages.reduce((sum, m) => sum + (this.providersService.estimateTokens(m.content, effectiveModel) || 1), 0);
    const estimatedTokens = Math.max(1, inputEstimate + (params.maxTokens || 1024));

    let reserved = false;
    let completionResult: (CompletionResult & { ttftMs?: number }) | undefined;
    let executionError: any;
    let llmSpan: any;
    const reserveSpan = trace?.startSpan('quota.reserve', { estimatedTokens, requestId });

    try {
      const reservation = await this.usageService.reserveUsage({
        requestId,
        userId: params.userId,
        model: effectiveModel,
        provider: effectiveProvider,
        estimatedTokens,
        conversationId: params.conversationId,
        operation: toUsageOperation(params.operation),
        tenantId,
        feature: params.feature,
        serviceName,
        serviceKeyId,
        traceId: trace?.traceId,
      });

      if (reservation.created === false) {
        const existing = reservation.record;
        if (existing?.status === 'reconciled' && existing.responseBody) {
          const stored = existing.responseBody as unknown as StoredLlmResponse;
          reserveSpan?.end('ok', { replayed: true });
          yield { type: 'meta', traceId: trace?.traceId, requestId, model: stored.model, cacheHit: false };
          if (stored.content) yield { type: 'delta', content: stored.content, ttftMs: 1 };
          trace?.complete({ status: 'success', usage: stored.usage, cost: stored.cost ?? null });
          yield {
            type: 'done',
            result: {
              success: stored.success,
              content: stored.content,
              model: stored.model,
              latencyMs: stored.latencyMs,
              usage: stored.usage,
              cost: stored.cost ?? null,
              costSource: stored.costSource,
              traceId: trace?.traceId,
              requestId,
              isReplay: true,
            },
          };
          return;
        }
        throw conflict('REQUEST_IN_PROGRESS');
      }

      reserved = true;
      reserveSpan?.end('ok');

      yield {
        type: 'meta',
        traceId: trace?.traceId,
        requestId,
        model: effectiveModel,
        cacheHit: false,
      };

      llmSpan = trace?.startSpan('litellm.chat_completion', { model: effectiveModel, streaming: true });
      for await (const ev of this.providersService.executeChatCompletionStream({
        model: effectiveModel,
        provider: effectiveProvider,
        messages: params.messages,
        temperature: params.temperature,
        maxTokens: params.maxTokens,
        responseFormat: params.responseFormat,
        traceId: trace?.traceId,
        spanId: llmSpan?.id,
        requestId,
        signal: params.signal,
      })) {
        if (ev.type === 'delta') {
          yield { type: 'delta', content: ev.content, ttftMs: ev.ttftMs };
        } else {
          completionResult = ev.result;
        }
      }

      llmSpan?.end(completionResult?.success ? 'ok' : 'error', {
        latencyMs: completionResult?.latencyMs,
        ttftMs: completionResult?.ttftMs,
        errorCode: completionResult?.errorType,
      });

      if (
        cacheEnabled &&
        this.semanticCache &&
        partitionKey &&
        completionResult?.success &&
        completionResult.content
      ) {
        await this.semanticCache
          .storeResponse({
            partitionKey,
            messages: params.messages,
            value: {
              content: completionResult.content,
              model: completionResult.model || effectiveModel,
              usage: completionResult.usage ?? {
                promptTokens: inputEstimate,
                completionTokens: 0,
                totalTokens: inputEstimate,
                source: 'estimated',
              },
              cost: completionResult.cost ?? null,
              costSource: completionResult.costSource,
            },
          })
          .catch(() => undefined);
      }

      const result: LlmExecutionResult & { ttftMs?: number } = {
        ...(completionResult ?? {
          success: false,
          model: effectiveModel,
          latencyMs: 0,
          errorType: 'provider_error',
          errorMessage: 'Stream ended without completion result.',
        }),
        cost: completionResult?.cost ?? null,
        traceId: trace?.traceId,
        requestId,
        cacheHit: false,
        ...(routingDecision ? { routingDecision } : {}),
      };
      yield { type: 'done', result };
    } catch (err: any) {
      executionError = err;
      if (!reserved) reserveSpan?.end('error', { error: err?.message || String(err) });
      else llmSpan?.end('error', { error: err?.message || String(err) });
      yield {
        type: 'error',
        error: {
          code: err?.response?.code || err?.response?.error || 'STREAM_ERROR',
          message: err?.message || String(err),
          traceId: trace?.traceId,
        },
      };
    } finally {
      if (reserved) {
        // Always release/reconcile the reservation, including when the client disconnected
        // (aborted signal) or the consumer stopped iterating before the stream finished.
        const reconcileSpan = trace?.startSpan('quota.reconcile', { requestId });
        try {
          const isSuccess = Boolean(completionResult?.success);
          const errorMsg =
            completionResult?.errorMessage ||
            executionError?.message ||
            (params.signal?.aborted ? 'Client disconnected before the stream completed.' : undefined) ||
            (!completionResult ? 'Stream ended without completion result.' : undefined);
          const typedError = this.mapErrorType(completionResult?.errorType, executionError);
          const responseBody = isSuccess
            ? {
                success: true,
                model: completionResult?.model || effectiveModel,
                content: completionResult?.content || '',
                latencyMs: completionResult?.latencyMs || 0,
                usage: completionResult?.usage,
                cost: completionResult?.cost ?? null,
                costSource: completionResult?.costSource,
                upstreamStatus: completionResult?.upstreamStatus,
                traceId: trace?.traceId,
                requestId,
              }
            : {
                success: false,
                model: effectiveModel,
                latencyMs: completionResult?.latencyMs || 0,
                error: errorMsg,
                errorType: typedError,
                upstreamStatus: completionResult?.upstreamStatus,
                traceId: trace?.traceId,
                requestId,
              };

          await this.usageService.reconcileUsage({
            requestId,
            userId: params.userId,
            success: isSuccess,
            usage: completionResult?.usage,
            latencyMs: completionResult?.latencyMs,
            cost: completionResult?.cost ?? null,
            costSource: completionResult?.costSource,
            error: errorMsg,
            errorType: typedError,
            traceId: trace?.traceId,
            responseBody,
          });
          reconcileSpan?.end('ok');
        } catch (reconcileErr: any) {
          reconcileSpan?.end('error', { error: reconcileErr?.message || String(reconcileErr) });
          this.logger.error(
            `Failed to reconcile streamed usage for ${requestId}: ${reconcileErr?.message || reconcileErr}`,
            reconcileErr?.stack,
          );
        }
      }

      trace?.complete({
        status: completionResult?.success ? 'success' : 'error',
        usage: completionResult?.usage,
        cost: completionResult?.cost ?? null,
        errorCode: completionResult?.errorType || (executionError ? 'EXECUTION_EXCEPTION' : undefined),
        errorMessage: completionResult?.errorMessage || executionError?.message,
        metadata: { streaming: true },
      });
    }
  }

  private mapErrorType(
    providerErrorType?: string,
    executionError?: any,
  ): 'TIMEOUT' | 'RATE_LIMITED' | 'AUTH_ERROR' | 'INVALID_REQUEST' | 'PROVIDER_ERROR' {
    if (
      providerErrorType === 'timeout' ||
      executionError?.name === 'TimeoutError' ||
      executionError?.code === 'ETIMEDOUT'
    ) {
      return 'TIMEOUT';
    }
    if (
      providerErrorType === 'provider_quota_error' ||
      providerErrorType === 'provider_rate_limited'
    ) {
      return 'RATE_LIMITED';
    }
    if (providerErrorType === 'provider_auth_error') {
      return 'AUTH_ERROR';
    }
    if (providerErrorType === 'invalid_request') {
      return 'INVALID_REQUEST';
    }
    return 'PROVIDER_ERROR';
  }
}
