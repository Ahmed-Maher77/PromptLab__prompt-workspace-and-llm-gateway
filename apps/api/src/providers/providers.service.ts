import { Injectable, Logger, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_CONFIG, ValidatedEnvironment } from '../common/config/env.validation';
import { estimateTokens as estimateTokensUtil } from '../common/utils/token-estimator';
import { ModelCatalogService } from './model-catalog.service';
import { TokenCounterService } from '../tokens/token-counter.service';
import {
  normalizeProviderRequest,
  normalizeProviderResponse,
} from './provider-normalizer';

export interface ModelMetadata {
  id: string;
  name: string;
  provider: string;
  description?: string;
}

export interface CompletionUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  source: 'provider-reported' | 'estimated';
}

export interface CompletionResult {
  success: boolean;
  model: string;
  content?: string;
  latencyMs: number;
  usage?: CompletionUsage;
  cost?: number | null;
  costSource?: 'provider-reported' | 'catalog-estimate';
  errorType?:
    | 'provider_auth_error'
    | 'provider_quota_error'
    | 'provider_rate_limited'
    | 'gateway_unreachable'
    | 'model_error'
    | 'timeout'
    | 'invalid_request'
    | 'provider_error';
  errorMessage?: string;
  configurationHint?: string;
  upstreamStatus?: number;
  cachedTokens?: number;
  normalizationsApplied?: string[];
  fallback?: {
    used: boolean;
    primaryDeployment: string;
    activeDeployment: string;
    attempts: number;
    primaryErrorType?: string;
  };
}

export type CompletionStreamEvent =
  | { type: 'delta'; content: string; ttftMs?: number }
  | { type: 'done'; result: CompletionResult & { ttftMs?: number } };

@Injectable()
export class ProvidersService {
  private readonly logger = new Logger(ProvidersService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly appConfig: ValidatedEnvironment,
    private readonly configService: ConfigService,
    private readonly modelCatalog: ModelCatalogService,
    private readonly tokenCounter: TokenCounterService,
  ) {}

  getGatewayUrl(): string {
    return this.appConfig.LITELLM_GATEWAY_URL;
  }

  getMasterKey(): string {
    return this.appConfig.LITELLM_MASTER_KEY;
  }

  /**
   * Returns models configured in LiteLLM Proxy.
   * Handles empty model lists or gateway connection failures gracefully.
   */
  async listModels(): Promise<{ models: ModelMetadata[]; gatewayConnected: boolean; error?: string }> {
    const gatewayUrl = this.getGatewayUrl();
    const masterKey = this.getMasterKey();

    try {
      const response = await fetch(`${gatewayUrl}/v1/models`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${masterKey}`,
        },
        signal: AbortSignal.timeout(3000),
      });

      if (!response.ok) {
        throw new Error(`Gateway returned HTTP ${response.status}`);
      }

      const body = (await response.json()) as { data?: Array<{ id: string; owned_by?: string }> };
      const data = body.data || [];
      const catalog = await this.modelCatalog.getCatalog();

      const models: ModelMetadata[] = data.map((m) => {
        const entry = catalog.get(m.id.toLowerCase());
        const provider = (entry && entry.provider !== 'unknown') ? entry.provider : (m.owned_by || 'gateway');
        return {
          id: m.id,
          name: m.id,
          provider,
        };
      });

      return {
        models,
        gatewayConnected: true,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      this.logger.warn(`Failed to fetch models from LiteLLM gateway: ${msg}`);
      return {
        models: [],
        gatewayConnected: false,
        error: `LiteLLM gateway unreachable at ${gatewayUrl}: ${msg}`,
      };
    }
  }

  /**
   * Executes a chat completion via the LiteLLM Proxy OpenAI-compatible endpoint.
   * Normalizes requests/responses across providers and performs explicit same-model
   * primary-to-fallback deployment failover on retryable errors (ADR-020).
   */
  async executeChatCompletion(params: {
    model: string;
    provider?: string;
    messages: Array<{ role: string; content: string }>;
    temperature?: number;
    maxTokens?: number;
    /** Ask the model for a JSON object (OpenAI `response_format`; dropped by LiteLLM where unsupported). */
    responseFormat?: { type: 'json_object' };
    timeoutMs?: number;
    traceId?: string;
    spanId?: string;
    requestId?: string;
    fallbackDeployments?: string[];
  }): Promise<CompletionResult> {
    const primaryUrl = this.getGatewayUrl().replace(/\/$/, '');
    const configuredFallbacks = this.appConfig.LITELLM_FALLBACK_GATEWAY_URLS ?? [];
    const extraFallbacks = params.fallbackDeployments ?? [];
    const deployments = Array.from(
      new Set(
        [primaryUrl, ...extraFallbacks, ...configuredFallbacks]
          .map((u) => u.trim().replace(/\/$/, ''))
          .filter(Boolean),
      ),
    );

    const modelEntry = this.modelCatalog?.getModel
      ? await this.modelCatalog.getModel(params.model)
      : undefined;
    const providerFamily = params.provider || modelEntry?.provider;
    const normalizedReq = normalizeProviderRequest({
      model: params.model,
      provider: providerFamily,
      messages: params.messages,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
      responseFormat: params.responseFormat,
    });

    const timeoutMs = params.timeoutMs ?? this.appConfig.LLM_REQUEST_TIMEOUT_MS;
    const startedAt = Date.now();
    let lastResult: CompletionResult | undefined;
    let primaryErrorType: string | undefined;

    for (let i = 0; i < deployments.length; i++) {
      const deploymentUrl = deployments[i];
      const elapsedMs = Date.now() - startedAt;
      const remainingBudgetMs = timeoutMs - elapsedMs;
      if (remainingBudgetMs <= 50) {
        break;
      }

      const attemptResult = await this.executeSingleDeployment({
        deploymentUrl,
        requestBody: normalizedReq.body,
        originalParams: params,
        providerName: modelEntry?.provider,
        timeoutMs: remainingBudgetMs,
        normalizationsApplied: normalizedReq.normalizationsApplied,
      });

      const isFallbackAttempt = i > 0;
      if (attemptResult.success) {
        return {
          ...attemptResult,
          latencyMs: Date.now() - startedAt,
          fallback: {
            used: isFallbackAttempt,
            primaryDeployment: primaryUrl,
            activeDeployment: deploymentUrl,
            attempts: i + 1,
            ...(primaryErrorType ? { primaryErrorType } : {}),
          },
        };
      }

      lastResult = attemptResult;
      if (i === 0) {
        primaryErrorType = attemptResult.errorType;
      }

      const retryableForSameModelFallback =
        attemptResult.errorType === 'gateway_unreachable' ||
        attemptResult.errorType === 'provider_error' ||
        attemptResult.errorType === 'provider_rate_limited';

      if (!retryableForSameModelFallback || i === deployments.length - 1) {
        return {
          ...attemptResult,
          latencyMs: Date.now() - startedAt,
          fallback: {
            used: isFallbackAttempt,
            primaryDeployment: primaryUrl,
            activeDeployment: deploymentUrl,
            attempts: i + 1,
            ...(primaryErrorType ? { primaryErrorType } : {}),
          },
        };
      }

      const nextDeployment = deployments[i + 1];
      this.logger.warn(
        `Same-model failover for model="${params.model}" primary="${deploymentUrl}" -> fallback="${nextDeployment}" ` +
          `reason="${attemptResult.errorType}" requestId="${params.requestId || 'n/a'}" traceId="${params.traceId || 'n/a'}"`,
      );
    }

    return (
      lastResult ?? {
        success: false,
        model: params.model,
        latencyMs: Date.now() - startedAt,
        errorType: 'timeout',
        errorMessage: `Request timed out after ${timeoutMs}ms before fallback deployment could execute.`,
        fallback: {
          used: deployments.length > 1,
          primaryDeployment: primaryUrl,
          activeDeployment: primaryUrl,
          attempts: 1,
          ...(primaryErrorType ? { primaryErrorType } : {}),
        },
      }
    );
  }

  private async executeSingleDeployment(args: {
    deploymentUrl: string;
    requestBody: Record<string, unknown>;
    originalParams: {
      model: string;
      messages: Array<{ role: string; content: string }>;
      traceId?: string;
      spanId?: string;
      requestId?: string;
    };
    providerName?: string;
    timeoutMs: number;
    normalizationsApplied: string[];
  }): Promise<CompletionResult> {
    const startTime = Date.now();
    const { deploymentUrl, requestBody, originalParams, timeoutMs } = args;
    const masterKey = this.getMasterKey();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${masterKey}`,
    };

    if (originalParams.traceId && originalParams.spanId) {
      headers['traceparent'] = `00-${originalParams.traceId}-${originalParams.spanId}-01`;
      headers['x-litellm-trace-id'] = originalParams.traceId;
    }
    if (originalParams.requestId) {
      headers['x-request-id'] = originalParams.requestId;
    }

    try {
      const response = await fetch(`${deploymentUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const latencyMs = Date.now() - startTime;

      if (!response.ok) {
        const errorText = await response.text();
        return this.parseGatewayError(
          response.status,
          errorText,
          originalParams.model,
          latencyMs,
          args.providerName,
        );
      }

      const data = (await response.json()) as Record<string, unknown>;
      const normalizedRes = normalizeProviderResponse(data);
      const content = normalizedRes.content;
      const promptTokens =
        normalizedRes.usage.promptTokens ??
        this.tokenCounter.countMessages(originalParams.messages, originalParams.model).tokens;
      const completionTokens =
        normalizedRes.usage.completionTokens ??
        this.tokenCounter.countText(content, originalParams.model).tokens;
      const totalTokens = normalizedRes.usage.totalTokens ?? (promptTokens + completionTokens);

      const costHeader = response.headers.get('x-litellm-response-cost');
      let cost: number | null = null;
      let costSource: 'provider-reported' | 'catalog-estimate' = 'catalog-estimate';

      if (costHeader !== null && costHeader.trim() !== '') {
        const parsedCost = parseFloat(costHeader);
        if (!isNaN(parsedCost)) {
          cost = parsedCost;
          costSource = 'provider-reported';
        }
      }

      if (cost === null) {
        const calculated = await this.modelCatalog.calculateCost(
          originalParams.model,
          promptTokens,
          completionTokens,
        );
        cost = calculated.cost;
        costSource = 'catalog-estimate';
      }

      return {
        success: true,
        model: normalizedRes.model || originalParams.model,
        content,
        latencyMs,
        cost,
        costSource,
        ...(normalizedRes.usage.cachedTokens !== undefined
          ? { cachedTokens: normalizedRes.usage.cachedTokens }
          : {}),
        ...(args.normalizationsApplied.length > 0
          ? { normalizationsApplied: args.normalizationsApplied }
          : {}),
        usage: {
          promptTokens,
          completionTokens,
          totalTokens,
          source: normalizedRes.usage.totalTokens !== undefined ? 'provider-reported' : 'estimated',
        },
      };
    } catch (err: unknown) {
      const latencyMs = Date.now() - startTime;
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      const msg = err instanceof Error ? err.message : 'Unknown error';

      if (isTimeout) {
        return {
          success: false,
          model: originalParams.model,
          latencyMs,
          errorType: 'timeout',
          errorMessage: `Request timed out after ${timeoutMs}ms while awaiting response from gateway.`,
        };
      }

      return {
        success: false,
        model: originalParams.model,
        latencyMs,
        errorType: 'gateway_unreachable',
        errorMessage: `Unable to reach LiteLLM Gateway at ${deploymentUrl}: ${msg}`,
        configurationHint: 'Verify that the LiteLLM gateway service is started (`npm run start:gateway` or Docker).',
      };
    }
  }

  /**
   * Streams chat completion chunks over SSE from LiteLLM `/v1/chat/completions` (`stream: true`),
   * measuring TTFT and falling back gracefully if the gateway responds with a single JSON payload.
   */
  async *executeChatCompletionStream(params: {
    model: string;
    provider?: string;
    messages: Array<{ role: string; content: string }>;
    temperature?: number;
    maxTokens?: number;
    responseFormat?: { type: 'json_object' };
    timeoutMs?: number;
    traceId?: string;
    spanId?: string;
    requestId?: string;
    signal?: AbortSignal;
  }): AsyncGenerator<CompletionStreamEvent> {
    const startTime = Date.now();
    const gatewayUrl = this.getGatewayUrl().replace(/\/$/, '');
    const masterKey = this.getMasterKey();
    const timeoutMs = params.timeoutMs ?? this.appConfig.LLM_REQUEST_TIMEOUT_MS;

    const modelEntry = this.modelCatalog?.getModel
      ? await this.modelCatalog.getModel(params.model)
      : undefined;
    const normalizedReq = normalizeProviderRequest({
      model: params.model,
      provider: params.provider || modelEntry?.provider,
      messages: params.messages,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
      responseFormat: params.responseFormat,
      stream: true,
    });

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${masterKey}`,
      Accept: 'text/event-stream',
    };
    if (params.traceId && params.spanId) {
      headers['traceparent'] = `00-${params.traceId}-${params.spanId}-01`;
      headers['x-litellm-trace-id'] = params.traceId;
    }
    if (params.requestId) {
      headers['x-request-id'] = params.requestId;
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = params.signal
      ? AbortSignal.any([timeoutSignal, params.signal])
      : timeoutSignal;

    try {
      const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(normalizedReq.body),
        signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        const errResult = this.parseGatewayError(
          response.status,
          errorText,
          params.model,
          Date.now() - startTime,
          modelEntry?.provider,
        );
        yield { type: 'done', result: errResult };
        return;
      }

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('text/event-stream') || !response.body) {
        const data = (await response.json()) as Record<string, unknown>;
        const normalizedRes = normalizeProviderResponse(data);
        const content = normalizedRes.content;
        const ttftMs = Date.now() - startTime;
        if (content) {
          yield { type: 'delta', content, ttftMs };
        }
        const promptTokens =
          normalizedRes.usage.promptTokens ??
          this.tokenCounter.countMessages(params.messages, params.model).tokens;
        const completionTokens =
          normalizedRes.usage.completionTokens ??
          this.tokenCounter.countText(content, params.model).tokens;
        const totalTokens = normalizedRes.usage.totalTokens ?? promptTokens + completionTokens;
        const costCalc = await this.modelCatalog.calculateCost(params.model, promptTokens, completionTokens);
        yield {
          type: 'done',
          result: {
            success: true,
            model: normalizedRes.model || params.model,
            content,
            latencyMs: Date.now() - startTime,
            ttftMs,
            cost: costCalc.cost,
            costSource: costCalc.costSource,
            usage: {
              promptTokens,
              completionTokens,
              totalTokens,
              source: normalizedRes.usage.totalTokens !== undefined ? 'provider-reported' : 'estimated',
            },
          },
        };
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let accumulated = '';
      let ttftMs: number | undefined;
      let reportedModel = params.model;
      let reportedUsage: { promptTokens?: number; completionTokens?: number; totalTokens?: number } = {};
      let completedNormally = false;
      let inBandError: string | undefined;
      let malformedChunks = 0;

      while (true) {
        const { done, value } = await reader.read();
        // On end-of-stream flush any final unterminated line so a trailing "data: [DONE]" counts.
        buffer += done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true });

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            completedNormally = true;
            continue;
          }

          try {
            const parsed = JSON.parse(payload) as Record<string, unknown>;
            if (typeof parsed.model === 'string') {
              reportedModel = parsed.model;
            }
            if (parsed.error) {
              const errObj = parsed.error as Record<string, unknown> | string;
              inBandError =
                typeof errObj === 'string'
                  ? errObj
                  : typeof errObj.message === 'string'
                    ? errObj.message
                    : JSON.stringify(errObj);
              continue;
            }
            const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
            const finishReason = (choices[0] as Record<string, unknown> | undefined)?.finish_reason;
            if (typeof finishReason === 'string' && finishReason) {
              completedNormally = true;
            }
            const deltaObj = (choices[0] as Record<string, unknown> | undefined)?.delta as
              | Record<string, unknown>
              | undefined;
            const chunk = typeof deltaObj?.content === 'string' ? deltaObj.content : '';
            if (chunk) {
              if (ttftMs === undefined) {
                ttftMs = Date.now() - startTime;
              }
              accumulated += chunk;
              yield { type: 'delta', content: chunk, ttftMs };
            }
            if (parsed.usage && typeof parsed.usage === 'object') {
              const u = parsed.usage as Record<string, unknown>;
              reportedUsage = {
                promptTokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : reportedUsage.promptTokens,
                completionTokens:
                  typeof u.completion_tokens === 'number' ? u.completion_tokens : reportedUsage.completionTokens,
                totalTokens: typeof u.total_tokens === 'number' ? u.total_tokens : reportedUsage.totalTokens,
              };
            }
          } catch (parseErr) {
            malformedChunks += 1;
            this.logger.warn(
              `Malformed SSE chunk from gateway (requestId="${params.requestId || 'n/a'}"): ` +
                `${parseErr instanceof Error ? parseErr.message : String(parseErr)}; payload="${payload.slice(0, 120)}"`,
            );
          }
        }
        if (done) break;
      }

      if (inBandError || !completedNormally) {
        const reason = inBandError
          ? `Gateway reported an in-stream error: ${inBandError}`
          : `Gateway stream ended before completion (no [DONE] or finish_reason${
              malformedChunks > 0 ? `; ${malformedChunks} malformed chunk(s) skipped` : ''
            }).`;
        this.logger.warn(`${reason} requestId="${params.requestId || 'n/a'}"`);
        yield {
          type: 'done',
          result: {
            success: false,
            model: reportedModel,
            content: accumulated,
            latencyMs: Date.now() - startTime,
            ttftMs,
            errorType: 'provider_error',
            errorMessage: reason,
          },
        };
        return;
      }

      const promptTokens =
        reportedUsage.promptTokens ??
        this.tokenCounter.countMessages(params.messages, params.model).tokens;
      const completionTokens =
        reportedUsage.completionTokens ??
        this.tokenCounter.countText(accumulated, params.model).tokens;
      const totalTokens = reportedUsage.totalTokens ?? promptTokens + completionTokens;

      const costHeader = response.headers.get('x-litellm-response-cost');
      let cost: number | null = null;
      let costSource: 'provider-reported' | 'catalog-estimate' = 'catalog-estimate';
      if (costHeader && !isNaN(parseFloat(costHeader))) {
        cost = parseFloat(costHeader);
        costSource = 'provider-reported';
      } else {
        const calc = await this.modelCatalog.calculateCost(params.model, promptTokens, completionTokens);
        cost = calc.cost;
        costSource = calc.costSource;
      }

      yield {
        type: 'done',
        result: {
          success: true,
          model: reportedModel,
          content: accumulated,
          latencyMs: Date.now() - startTime,
          ttftMs,
          cost,
          costSource,
          usage: {
            promptTokens,
            completionTokens,
            totalTokens,
            source: reportedUsage.totalTokens !== undefined ? 'provider-reported' : 'estimated',
          },
        },
      };
    } catch (err: unknown) {
      const latencyMs = Date.now() - startTime;
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      yield {
        type: 'done',
        result: isTimeout
          ? {
              success: false,
              model: params.model,
              latencyMs,
              errorType: 'timeout',
              errorMessage: `Streaming request timed out after ${timeoutMs}ms.`,
            }
          : {
              success: false,
              model: params.model,
              latencyMs,
              errorType: 'gateway_unreachable',
              errorMessage: `Streaming connection to gateway failed: ${err instanceof Error ? err.message : String(err)}`,
            },
      };
    }
  }

  /**
   * Parses gateway error responses structurally into clean messages without leaking secret keys.
   * 1. Classifies by HTTP status first (401/403 -> auth, 429 -> quota, 408/504 -> timeout, 400/422 -> invalid request, 5xx -> provider error).
   * 2. Then checks structured LiteLLM error.type / error.code for non-standard responses.
   * 3. Substring matching on message text is completely eliminated.
   */
  parseGatewayError(
    status: number,
    rawBody: string,
    model: string,
    latencyMs: number,
    providerName?: string,
  ): CompletionResult {
    let errorDetail = rawBody;
    let errorCode: string | undefined;
    let errorType: string | undefined;

    try {
      const parsed = JSON.parse(rawBody);
      if (parsed?.error) {
        if (typeof parsed.error.message === 'string') {
          errorDetail = parsed.error.message;
        }
        if (typeof parsed.error.code === 'string') {
          errorCode = parsed.error.code;
        }
        if (typeof parsed.error.type === 'string') {
          errorType = parsed.error.type;
        }
      }
    } catch {
      // Use raw text
    }

    const providerLabel =
      providerName && providerName !== 'unknown' && providerName !== 'gateway'
        ? providerName === 'openai'
          ? 'OpenAI (OPENAI_API_KEY)'
          : providerName === 'anthropic'
            ? 'Anthropic (ANTHROPIC_API_KEY)'
            : providerName
        : 'configured LLM provider';

    // 1. Classification by HTTP status first
    if (status === 401 || status === 403) {
      return {
        success: false,
        model,
        latencyMs,
        upstreamStatus: status,
        errorType: 'provider_auth_error',
        errorMessage: `Upstream provider authentication failed for model "${model}".`,
        configurationHint: `Configure valid credentials for ${providerLabel} in your environment or .env file before running live calls with this model.`,
      };
    }

    if (status === 408 || status === 504) {
      return {
        success: false,
        model,
        latencyMs,
        upstreamStatus: status,
        errorType: 'timeout',
        errorMessage: `Gateway timed out (HTTP ${status}): ${errorDetail}`,
      };
    }

    if (status === 429) {
      const isQuota = errorCode === 'insufficient_quota' || errorType === 'insufficient_quota';
      if (isQuota) {
        return {
          success: false,
          model,
          latencyMs,
          upstreamStatus: status,
          errorType: 'provider_quota_error',
          errorMessage: `Upstream provider quota exceeded for model "${model}".`,
          configurationHint: `Your upstream account has run out of credits or exceeded its maximum spending quota. Please check billing or usage limits for ${providerLabel}.`,
        };
      }

      return {
        success: false,
        model,
        latencyMs,
        upstreamStatus: status,
        errorType: 'provider_rate_limited',
        errorMessage: `Upstream provider rate limit exceeded for "${model}".`,
        configurationHint: 'Rate limit exceeded. Please wait a few moments before retrying your request.',
      };
    }

    if (status === 400 || status === 422) {
      return {
        success: false,
        model,
        latencyMs,
        upstreamStatus: status,
        errorType: 'invalid_request',
        errorMessage: `Invalid request for model "${model}" (HTTP ${status}): ${errorDetail}`,
        configurationHint: 'Check model parameters, prompt formatting, or max_tokens in your request.',
      };
    }

    if (status >= 500 && status < 600) {
      return {
        success: false,
        model,
        latencyMs,
        upstreamStatus: status,
        errorType: 'provider_error',
        errorMessage: `Upstream provider error (HTTP ${status}): ${errorDetail}`,
        configurationHint: 'Upstream model provider encountered an internal error. Check provider status page or retry later.',
      };
    }

    // 2. Structured fallback for non-standard statuses (e.g. proxy wrappers)
    if (
      errorCode === 'insufficient_quota' ||
      errorCode === 'rate_limit_exceeded' ||
      errorType === 'insufficient_quota' ||
      errorType === 'rate_limit_error'
    ) {
      return {
        success: false,
        model,
        latencyMs,
        upstreamStatus: status,
        errorType: 'provider_quota_error',
        errorMessage: `Upstream provider rate limit or quota exceeded for "${model}".`,
        configurationHint: 'Check your upstream provider quota or wait a few moments before retrying.',
      };
    }

    if (
      errorCode === 'invalid_api_key' ||
      errorCode === 'authentication_error' ||
      errorType === 'authentication_error'
    ) {
      return {
        success: false,
        model,
        latencyMs,
        upstreamStatus: status,
        errorType: 'provider_auth_error',
        errorMessage: `Upstream provider authentication failed for model "${model}".`,
        configurationHint: `Configure valid credentials for ${providerLabel} in your environment or .env file before running live calls with this model.`,
      };
    }

    return {
      success: false,
      model,
      latencyMs,
      upstreamStatus: status,
      errorType: 'provider_error',
      errorMessage: `Gateway error (HTTP ${status}): ${errorDetail}`,
      configurationHint: 'Check model configuration in infra/litellm/config.yaml or server logs.',
    };
  }

  /**
   * Model-aware token estimation delegating to TokenCounterService,
   * with fallback to chars/4 if unavailable.
   */
  estimateTokens(text: string, model?: string, provider?: string): number {
    if (this.tokenCounter) {
      return this.tokenCounter.countText(text, model, provider).tokens;
    }
    return estimateTokensUtil(text);
  }
}
