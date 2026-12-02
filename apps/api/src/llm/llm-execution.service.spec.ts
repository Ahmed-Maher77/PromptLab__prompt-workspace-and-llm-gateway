import { Test, TestingModule } from '@nestjs/testing';
import { HttpException, HttpStatus, ConflictException } from '@nestjs/common';
import { LlmExecutionService, ExecuteLlmParams } from './llm-execution.service';
import { ProvidersService } from '../providers/providers.service';
import { UsageService } from '../usage/usage.service';
import { ObservabilityService } from '../observability/observability.service';
import { ModelCatalogService } from '../providers/model-catalog.service';

describe('LlmExecutionService', () => {
  let service: LlmExecutionService;
  let usageServiceMock: {
    reserveUsage: jest.Mock;
    reconcileUsage: jest.Mock;
    getUsageRecord: jest.Mock;
  };
  let observabilityServiceMock: {
    startTrace: jest.Mock;
  };
  let providersServiceMock: {
    executeChatCompletion: jest.Mock;
    estimateTokens: jest.Mock;
  };
  let modelCatalogMock: {
    calculateCost: jest.Mock;
  };

  let mockTrace: {
    traceId: string;
    startSpan: jest.Mock;
    complete: jest.Mock;
  };
  let mockSpan: {
    id: string;
    end: jest.Mock;
  };

  beforeEach(async () => {
    mockSpan = {
      id: 'span-123',
      end: jest.fn(),
    };

    mockTrace = {
      traceId: 'trace-456',
      startSpan: jest.fn().mockReturnValue(mockSpan),
      complete: jest.fn(),
    };

    usageServiceMock = {
      reserveUsage: jest.fn().mockResolvedValue({
        success: true,
        created: true,
        record: { id: 'rec-1', status: 'reserved' },
      }),
      reconcileUsage: jest.fn().mockResolvedValue({ success: true }),
      getUsageRecord: jest.fn().mockResolvedValue(null),
    };

    observabilityServiceMock = {
      startTrace: jest.fn().mockReturnValue(mockTrace),
    };

    providersServiceMock = {
      estimateTokens: jest.fn().mockReturnValue(50),
      executeChatCompletion: jest.fn().mockResolvedValue({
        success: true,
        model: 'gpt-4o-mini',
        content: 'Hello, world!',
        latencyMs: 120,
        cost: 0.000045,
        costSource: 'provider-reported',
        usage: {
          promptTokens: 40,
          completionTokens: 20,
          totalTokens: 60,
          source: 'provider-reported',
        },
      }),
    };

    modelCatalogMock = {
      calculateCost: jest.fn().mockResolvedValue({
        cost: 0.00003,
        costSource: 'catalog-estimate',
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LlmExecutionService,
        { provide: UsageService, useValue: usageServiceMock },
        { provide: ObservabilityService, useValue: observabilityServiceMock },
        { provide: ProvidersService, useValue: providersServiceMock },
        { provide: ModelCatalogService, useValue: modelCatalogMock },
      ],
    }).compile();

    service = module.get<LlmExecutionService>(LlmExecutionService);
  });

  const baseParams: ExecuteLlmParams = {
    userId: 'user-001',
    operation: 'playground.execute',
    model: 'gpt-4o-mini',
    provider: 'gateway',
    messages: [{ role: 'user', content: 'Say hello' }],
    temperature: 0.7,
    maxTokens: 500,
  };

  it('executes full pipeline: trace -> reserve -> call gateway -> reconcile -> trace complete on success', async () => {
    const result = await service.execute(baseParams);

    expect(result.success).toBe(true);
    expect(result.content).toBe('Hello, world!');
    expect(result.traceId).toBe('trace-456');
    expect(typeof result.cost).toBe('number');

    expect(observabilityServiceMock.startTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'playground.execute',
        model: 'gpt-4o-mini',
        userId: 'user-001',
      }),
    );
    expect(usageServiceMock.reserveUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-001',
        model: 'gpt-4o-mini',
        estimatedTokens: 550, // 50 (estimate) + 500 (maxTokens)
        operation: 'playground',
      }),
    );
    expect(providersServiceMock.executeChatCompletion).toHaveBeenCalled();
    expect(usageServiceMock.reconcileUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        usage: {
          promptTokens: 40,
          completionTokens: 20,
          totalTokens: 60,
          source: 'provider-reported',
        },
      }),
    );
    expect(mockTrace.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'success',
      }),
    );
  });

  it('guarantees reconcile runs when the gateway call throws an unexpected error', async () => {
    providersServiceMock.executeChatCompletion.mockRejectedValueOnce(
      new Error('Gateway crashed or socket hang up'),
    );

    await expect(service.execute(baseParams)).rejects.toThrow('Gateway crashed or socket hang up');

    // Quota was reserved before the call
    expect(usageServiceMock.reserveUsage).toHaveBeenCalled();

    // Reconcile MUST have run in finally block
    expect(usageServiceMock.reconcileUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: 'Gateway crashed or socket hang up',
        errorType: 'PROVIDER_ERROR',
      }),
    );

    // Spans and trace must have been ended
    expect(mockSpan.end).toHaveBeenCalledWith('error', expect.any(Object));
    expect(mockTrace.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        errorCode: 'EXECUTION_EXCEPTION',
      }),
    );
  });

  it('passes typed TIMEOUT errorType to reconcile when provider reports timeout', async () => {
    providersServiceMock.executeChatCompletion.mockResolvedValueOnce({
      success: false,
      model: 'gpt-4o-mini',
      latencyMs: 15000,
      errorType: 'timeout',
      errorMessage: 'Gateway timed out waiting for upstream LLM',
    });

    const result = await service.execute(baseParams);

    expect(result.success).toBe(false);
    expect(usageServiceMock.reconcileUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        errorType: 'TIMEOUT',
        error: 'Gateway timed out waiting for upstream LLM',
      }),
    );
    expect(mockTrace.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        errorCode: 'timeout',
      }),
    );
  });

  it('handles quota reservation failure (429) without attempting reconcile and marks trace rate_limited', async () => {
    usageServiceMock.reserveUsage.mockRejectedValueOnce(
      new HttpException('Monthly token quota exceeded', HttpStatus.TOO_MANY_REQUESTS),
    );

    await expect(service.execute(baseParams)).rejects.toThrow(HttpException);

    // Gateway was NOT called
    expect(providersServiceMock.executeChatCompletion).not.toHaveBeenCalled();

    // Reconcile was NOT called (no reservation was established)
    expect(usageServiceMock.reconcileUsage).not.toHaveBeenCalled();

    // Trace was completed with rate_limited
    expect(mockTrace.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'rate_limited',
        errorCode: 'RATE_LIMIT_EXCEEDED',
      }),
    );
  });

  describe('trace status and span closure', () => {
    it.each([
      ['provider_rate_limited', 429],
      ['provider_quota_error', 429],
    ])('marks the trace rate_limited when the provider returns %s', async (errorType, upstreamStatus) => {
      providersServiceMock.executeChatCompletion.mockResolvedValueOnce({
        success: false,
        model: 'gpt-4o-mini',
        latencyMs: 30,
        errorType,
        upstreamStatus,
        errorMessage: 'Upstream provider rate limit or quota exceeded',
      });

      const result = await service.execute(baseParams);

      expect(result.success).toBe(false);
      expect(usageServiceMock.reconcileUsage).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, errorType: 'RATE_LIMITED' }),
      );
      expect(mockTrace.complete).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'rate_limited', errorCode: errorType }),
      );
    });

    it('keeps other provider failures as error, not rate_limited', async () => {
      providersServiceMock.executeChatCompletion.mockResolvedValueOnce({
        success: false,
        model: 'gpt-4o-mini',
        latencyMs: 30,
        errorType: 'provider_error',
        upstreamStatus: 500,
        errorMessage: 'Upstream provider error (HTTP 500): quota service unavailable',
      });

      await service.execute(baseParams);

      expect(mockTrace.complete).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
    });

    it('ends the quota.reserve span on an idempotent replay', async () => {
      usageServiceMock.reserveUsage.mockResolvedValueOnce({
        success: true,
        created: false,
        record: {
          id: 'rec-r',
          requestId: 'replay-key-0001',
          userId: 'user-001',
          status: 'reconciled',
          responseBody: { success: true, model: 'gpt-4o-mini', content: 'cached', latencyMs: 5 },
        },
      });

      await service.execute({ ...baseParams, idempotencyKey: 'replay-key-0001' });

      expect(mockTrace.startSpan).toHaveBeenCalledWith('quota.reserve', expect.anything());
      expect(mockSpan.end).toHaveBeenCalledWith('ok', { replayed: true });
      expect(mockTrace.complete).toHaveBeenCalledTimes(1);
    });
  });

  describe('Claim-First Idempotency', () => {
    it('returns stored responseBody on replay of a reconciled request without calling provider', async () => {
      const storedResponseBody = {
        success: true,
        model: 'gpt-4o-mini',
        content: 'Original cached assistant response',
        latencyMs: 150,
        usage: {
          promptTokens: 40,
          completionTokens: 20,
          totalTokens: 60,
          source: 'provider-reported',
        },
        cost: 0.001,
        requestId: 'idemp-key-reconciled',
      };

      usageServiceMock.reserveUsage.mockResolvedValueOnce({
        success: true,
        created: false,
        record: {
          id: 'rec-1',
          requestId: 'idemp-key-reconciled',
          userId: 'user-001',
          status: 'reconciled',
          responseBody: storedResponseBody,
        },
      });

      const params: ExecuteLlmParams = {
        ...baseParams,
        idempotencyKey: 'idemp-key-reconciled',
      };

      const result = await service.execute(params);
      expect(result.success).toBe(true);
      expect(result.content).toBe('Original cached assistant response');
      expect(providersServiceMock.executeChatCompletion).not.toHaveBeenCalled();
      expect(usageServiceMock.reconcileUsage).not.toHaveBeenCalled();
      expect(mockTrace.complete).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'success',
          metadata: expect.objectContaining({ replayed: true }),
        }),
      );
    });

    it('throws 409 ConflictException (IDEMPOTENCY_RESULT_UNAVAILABLE) when reconciled record has no stored responseBody', async () => {
      usageServiceMock.reserveUsage.mockResolvedValueOnce({
        success: true,
        created: false,
        record: {
          id: 'rec-legacy',
          requestId: 'legacy-key',
          userId: 'user-001',
          status: 'reconciled',
          responseBody: null,
        },
      });

      const params: ExecuteLlmParams = {
        ...baseParams,
        idempotencyKey: 'legacy-key',
      };

      await expect(service.execute(params)).rejects.toThrow('IDEMPOTENCY_RESULT_UNAVAILABLE');
      expect(providersServiceMock.executeChatCompletion).not.toHaveBeenCalled();
    });

    it('throws 409 ConflictException (REQUEST_IN_PROGRESS) when idempotencyKey is currently reserved', async () => {
      usageServiceMock.reserveUsage.mockResolvedValueOnce({
        success: true,
        created: false,
        record: {
          id: 'rec-2',
          requestId: 'in-flight-key',
          userId: 'user-001',
          status: 'reserved',
        },
      });

      const params: ExecuteLlmParams = {
        ...baseParams,
        idempotencyKey: 'in-flight-key',
      };

      await expect(service.execute(params)).rejects.toThrow('REQUEST_IN_PROGRESS');
      expect(providersServiceMock.executeChatCompletion).not.toHaveBeenCalled();
    });

    it('throws 409 ConflictException (IDEMPOTENCY_KEY_REUSED) on retry of a failed request and prevents uncharged calls', async () => {
      usageServiceMock.reserveUsage.mockResolvedValueOnce({
        success: true,
        created: false,
        record: {
          id: 'rec-3',
          requestId: 'failed-key',
          userId: 'user-001',
          status: 'failed',
        },
      });

      const params: ExecuteLlmParams = {
        ...baseParams,
        idempotencyKey: 'failed-key',
      };

      await expect(service.execute(params)).rejects.toThrow('IDEMPOTENCY_KEY_REUSED');
      expect(providersServiceMock.executeChatCompletion).not.toHaveBeenCalled();
    });

    it('throws 409 ConflictException (IDEMPOTENCY_KEY_REUSED) on retry of a timeout-ambiguous request', async () => {
      usageServiceMock.reserveUsage.mockResolvedValueOnce({
        success: true,
        created: false,
        record: {
          id: 'rec-4',
          requestId: 'timeout-key',
          userId: 'user-001',
          status: 'timeout-ambiguous',
        },
      });

      const params: ExecuteLlmParams = {
        ...baseParams,
        idempotencyKey: 'timeout-key',
      };

      await expect(service.execute(params)).rejects.toThrow('IDEMPOTENCY_KEY_REUSED');
      expect(providersServiceMock.executeChatCompletion).not.toHaveBeenCalled();
    });

    it('scopes idempotency to the user so user B does not collide with user A', async () => {
      const sharedKey = 'client-generated-uuid-123';

      await service.execute({
        ...baseParams,
        userId: 'user-A',
        idempotencyKey: sharedKey,
      });

      expect(usageServiceMock.reserveUsage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          userId: 'user-A',
          requestId: sharedKey,
        }),
      );

      await service.execute({
        ...baseParams,
        userId: 'user-B',
        idempotencyKey: sharedKey,
      });

      expect(usageServiceMock.reserveUsage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          userId: 'user-B',
          requestId: sharedKey,
        }),
      );
    });

    it('propagates provider-reported cost when returned by providersService', async () => {
      providersServiceMock.executeChatCompletion.mockResolvedValueOnce({
        success: true,
        model: 'gpt-4o-mini',
        content: 'Hello',
        latencyMs: 100,
        cost: 0.00012,
        costSource: 'provider-reported',
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      });

      const result = await service.execute(baseParams);
      expect(result.cost).toBe(0.00012);
      expect(result.costSource).toBe('provider-reported');
      expect(modelCatalogMock.calculateCost).not.toHaveBeenCalled();
    });

    it('falls back to modelCatalog.calculateCost when provider does not report cost', async () => {
      providersServiceMock.executeChatCompletion.mockResolvedValueOnce({
        success: true,
        model: 'gpt-4o-mini',
        content: 'Hello',
        latencyMs: 100,
        cost: null,
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      });
      modelCatalogMock.calculateCost.mockResolvedValueOnce({
        cost: 0.00005,
        costSource: 'catalog-estimate',
      });

      const result = await service.execute(baseParams);
      expect(result.cost).toBe(0.00005);
      expect(result.costSource).toBe('catalog-estimate');
      expect(modelCatalogMock.calculateCost).toHaveBeenCalledWith('gpt-4o-mini', 10, 10);
    });
  });

  describe('Semantic cache, complexity routing, Promise.all fanout & tool spans', () => {
    it('serves semantic cache hits without calling gateway or reserving quota, and dispatches executeMany with Promise.all', async () => {
      const { SemanticCacheService } = require('./semantic-cache/semantic-cache.service');
      const { LocalDeterministicEmbedder } = require('./semantic-cache/local-deterministic.embedder');
      const { ModelRouterService } = require('./routing/model-router.service');

      const cache = new SemanticCacheService(new LocalDeterministicEmbedder(), {
        SEMANTIC_CACHE_ENABLED: true,
        SEMANTIC_CACHE_THRESHOLD: 0.85,
      });
      const router = new ModelRouterService({
        getCatalog: jest.fn().mockResolvedValue(
          new Map([
            [
              'gpt-4o-mini',
              {
                modelId: 'gpt-4o-mini',
                provider: 'openai',
                maxInputTokens: 128000,
                maxOutputTokens: 16384,
                inputCostPerToken: 0.00000015,
                outputCostPerToken: 0.0000006,
              },
            ],
          ]),
        ),
      } as any);

      (mockTrace as any).startToolCallSpan = jest.fn().mockReturnValue(mockSpan);
      (mockTrace as any).recordPreSpan = jest.fn();

      const svc = new LlmExecutionService(
        usageServiceMock as any,
        observabilityServiceMock as any,
        providersServiceMock as any,
        modelCatalogMock as any,
        undefined,
        cache,
        router,
      );

      const first = await svc.execute({
        ...baseParams,
        autoRoute: true,
        useSemanticCache: true,
        preSpans: [
          {
            name: 'retrieval.context',
            stage: 'retrieval',
            startTime: new Date(),
            endTime: new Date(),
          },
        ],
        toolHandlers: [{ name: 'policy_check', run: () => true }],
      });

      expect(first.cacheHit).toBe(false);
      expect(first.routingDecision?.selectedModel).toBe('gpt-4o-mini');
      expect((mockTrace as any).recordPreSpan).toHaveBeenCalled();
      expect((mockTrace as any).startToolCallSpan).toHaveBeenCalledWith('policy_check', undefined);
      expect(providersServiceMock.executeChatCompletion).toHaveBeenCalledTimes(1);

      const second = await svc.execute({
        ...baseParams,
        autoRoute: true,
        useSemanticCache: true,
      });

      expect(second.cacheHit).toBe(true);
      expect(second.cost).toBe(0);
      expect(providersServiceMock.executeChatCompletion).toHaveBeenCalledTimes(1); // cache hit skipped provider

      const batchResults = await svc.executeMany([
        { ...baseParams, messages: [{ role: 'user', content: 'Unique query A' }], useSemanticCache: false },
        { ...baseParams, messages: [{ role: 'user', content: 'Unique query B' }], useSemanticCache: false },
      ]);
      expect(batchResults).toHaveLength(2);
    });

    it('streams deltas via executeStream and reuses SemanticCacheService on repeated prompts', async () => {
      const { SemanticCacheService } = require('./semantic-cache/semantic-cache.service');
      const { LocalDeterministicEmbedder } = require('./semantic-cache/local-deterministic.embedder');
      const cache = new SemanticCacheService(new LocalDeterministicEmbedder(), {
        SEMANTIC_CACHE_ENABLED: true,
        SEMANTIC_CACHE_THRESHOLD: 0.85,
      });

      const streamProviderMock = {
        ...providersServiceMock,
        executeChatCompletionStream: jest.fn(async function* () {
          yield { type: 'delta', content: 'Streamed ', ttftMs: 12 };
          yield { type: 'delta', content: 'reply', ttftMs: 12 };
          yield {
            type: 'done',
            result: {
              success: true,
              model: 'gpt-4o-mini',
              content: 'Streamed reply',
              latencyMs: 30,
              ttftMs: 12,
              cost: 0.0001,
              costSource: 'catalog-estimate',
              usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12, source: 'provider-reported' },
            },
          };
        }),
      };

      const svc = new LlmExecutionService(
        usageServiceMock as any,
        observabilityServiceMock as any,
        streamProviderMock as any,
        modelCatalogMock as any,
        undefined,
        cache,
      );

      const firstEvents: any[] = [];
      for await (const ev of svc.executeStream({
        ...baseParams,
        messages: [{ role: 'user', content: 'Stream me a greeting' }],
        useSemanticCache: true,
      })) {
        firstEvents.push(ev);
      }

      expect(firstEvents.filter((e) => e.type === 'delta').map((e) => e.content)).toEqual([
        'Streamed ',
        'reply',
      ]);
      expect(firstEvents.find((e) => e.type === 'done')?.result.cacheHit).toBe(false);
      expect(streamProviderMock.executeChatCompletionStream).toHaveBeenCalledTimes(1);

      const cachedEvents: any[] = [];
      for await (const ev of svc.executeStream({
        ...baseParams,
        messages: [{ role: 'user', content: 'Stream me a greeting' }],
        useSemanticCache: true,
      })) {
        cachedEvents.push(ev);
      }

      expect(cachedEvents.find((e) => e.type === 'meta')?.cacheHit).toBe(true);
      expect(cachedEvents.find((e) => e.type === 'done')?.result.cacheHit).toBe(true);
      expect(streamProviderMock.executeChatCompletionStream).toHaveBeenCalledTimes(1);
    });
    describe('streaming reconciliation', () => {
      const successDone = {
        type: 'done',
        result: {
          success: true,
          model: 'gpt-4o-mini',
          content: 'Streamed reply',
          latencyMs: 30,
          cost: 0.0001,
          costSource: 'catalog-estimate',
          usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12, source: 'provider-reported' },
        },
      };
      const buildService = (providerStream: (params: any) => AsyncGenerator<any>) =>
        new LlmExecutionService(
          usageServiceMock as any,
          observabilityServiceMock as any,
          { ...providersServiceMock, executeChatCompletionStream: jest.fn(providerStream) } as any,
          modelCatalogMock as any,
        );
      const drain = async (gen: AsyncGenerator<any>) => {
        const events: any[] = [];
        for await (const ev of gen) events.push(ev);
        return events;
      };

      it('reconciles with the stored responseBody so replay of a finished stream works', async () => {
        const svc = buildService(async function* () {
          yield { type: 'delta', content: 'Streamed reply', ttftMs: 5 };
          yield successDone;
        });

        await drain(svc.executeStream({ ...baseParams, idempotencyKey: 'stream-key-1' }));

        expect(usageServiceMock.reconcileUsage).toHaveBeenCalledTimes(1);
        const arg = usageServiceMock.reconcileUsage.mock.calls[0][0];
        expect(arg.success).toBe(true);
        expect(arg.responseBody).toMatchObject({
          success: true,
          content: 'Streamed reply',
          model: 'gpt-4o-mini',
          requestId: 'stream-key-1',
          usage: { totalTokens: 12 },
        });

        // A second call with the same key replays from that body instead of hitting the provider.
        usageServiceMock.reserveUsage.mockResolvedValueOnce({
          success: true,
          created: false,
          record: { id: 'rec-1', status: 'reconciled', responseBody: arg.responseBody },
        });
        const replay = await drain(svc.executeStream({ ...baseParams, idempotencyKey: 'stream-key-1' }));
        expect(replay.find((e) => e.type === 'done')?.result).toMatchObject({
          isReplay: true,
          content: 'Streamed reply',
        });
      });

      it('logs reconcile failures instead of swallowing them', async () => {
        const svc = buildService(async function* () {
          yield successDone;
        });
        const errorSpy = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
        usageServiceMock.reconcileUsage.mockRejectedValueOnce(new Error('ledger unavailable'));

        const events = await drain(svc.executeStream({ ...baseParams, idempotencyKey: 'stream-key-2' }));

        expect(events.find((e) => e.type === 'done')).toBeDefined();
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('ledger unavailable'),
          expect.anything(),
        );
      });

      it('releases the reservation as failed when the client disconnects mid-stream', async () => {
        const controller = new AbortController();
        let upstreamSignal: AbortSignal | undefined;
        const svc = buildService(async function* (params: any) {
          upstreamSignal = params.signal;
          yield { type: 'delta', content: 'partial', ttftMs: 5 };
          yield {
            type: 'done',
            result: {
              success: false,
              model: 'gpt-4o-mini',
              latencyMs: 10,
              errorType: 'gateway_unreachable',
              errorMessage: 'This operation was aborted',
            },
          };
        });

        const gen = svc.executeStream({ ...baseParams, idempotencyKey: 'stream-key-3', signal: controller.signal });
        await gen.next(); // meta
        await gen.next(); // delta
        controller.abort(); // client went away: res 'close' fires the abort
        await gen.return(undefined); // consumer stops reading (response closed)

        expect(upstreamSignal).toBe(controller.signal);
        expect(controller.signal.aborted).toBe(true);
        expect(usageServiceMock.reconcileUsage).toHaveBeenCalledTimes(1);
        expect(usageServiceMock.reconcileUsage.mock.calls[0][0]).toMatchObject({
          success: false,
          requestId: 'stream-key-3',
          error: expect.stringContaining('Client disconnected'),
        });
      });
    });
  });
});

