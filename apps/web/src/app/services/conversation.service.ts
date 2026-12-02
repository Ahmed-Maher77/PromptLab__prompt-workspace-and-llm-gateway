import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Observable } from 'rxjs';
import { generateIdempotencyKey } from '../utils/uuid.util';
import { retryTransientErrors } from '../utils/http-retry.util';
import { AuthService } from './auth.service';

export interface ConversationSummary {
  id: string;
  title: string;
  provider: string;
  model: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  checkpointCount: number;
  hasActiveCheckpoint: boolean;
  lastMessageSnippet: string | null;
  lastMessageRole: string | null;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  role: 'system' | 'user' | 'assistant';
  content: string;
  sequenceNumber: number;
  status?: 'complete' | 'failed';
  inputTokens?: number | null;
  outputTokens?: number | null;
  tokenUsageSource?: 'estimated' | 'provider-reported' | null;
  createdAt: string;
}

export interface ConversationCheckpoint {
  id: string;
  conversationId: string;
  summary: string;
  retainedFacts: string[];
  compactedThroughSequence: number;
  contextPolicyVersion: string;
  createdAt: string;
}

export interface ConversationDetail {
  id: string;
  title: string;
  provider: string;
  model: string;
  contextBudget?: number | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  messages: ConversationMessage[];
  checkpoints: ConversationCheckpoint[];
  activeCheckpointId?: string | null;
  activeCheckpoint: ConversationCheckpoint | null;
}

export interface CreateConversationPayload {
  title?: string;
  provider: string;
  model: string;
  systemPrompt?: string;
  contextBudget?: number;
}

export interface AssembledContextMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  source: 'system-instruction' | 'checkpoint-summary' | 'retained-message' | 'current-input';
  sequenceNumber?: number;
  estimatedTokens: number;
}

export interface ContextInspectionResult {
  model: string;
  provider: string;
  contextWindow: number | null;
  contextLimitStatus: 'known' | 'unknown';
  requestedBudget?: number | null;
  inputBudget: number;
  reservedOutputTokens: number;
  totalEstimatedInputTokens: number;
  tokenUsageSource: 'estimated';
  tokenEstimationMethod?: string;
  isCompacted: boolean;
  activeCheckpoint: {
    id: string;
    summary: string;
    retainedFacts: string[];
    compactedThroughSequence: number;
    createdAt: string;
  } | null;
  totalOriginalMessages: number;
  retainedMessagesCount: number;
  compactedMessagesCount: number;
  truncatedMessagesCount: number;
  assembledMessages: AssembledContextMessage[];
  withinBudget: boolean;
}

export interface EstimateTokensRequest {
  model: string;
  provider?: string;
  text?: string;
  messages?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
}

export interface EstimateTokensResponse {
  tokens: number;
  method: string;
}

export interface CompactionPreviewResult {
  conversationId: string;
  compactThroughSequence: number;
  messagesToCompactCount: number;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  tokenSavings: number;
  proposedSummary: string;
  proposedRetainedFacts: string[];
  providerReported: boolean;
  providerError: string | null;
  /** 'fallback' when the model failed or its reply was unusable and a deterministic summary was built instead. */
  summarySource?: 'model' | 'fallback';
  fallbackReason?: 'provider_error' | 'invalid_model_output' | null;
}

export interface ApplyCompactionPayload {
  summary: string;
  retainedFacts: string[];
  compactedThroughSequence: number;
}

export interface SendMessageResponse {
  success: boolean;
  userMessage: ConversationMessage;
  assistantMessage: ConversationMessage | null;
  latencyMs?: number;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    source: 'provider-reported' | 'estimated';
  };
  errorType?: string;
  errorMessage?: string;
  configurationHint?: string;
}

export interface ResumeResult {
  success: boolean;
  conversationId: string;
  title: string;
  model: string;
  provider: string;
  activeCheckpoint: ConversationCheckpoint | null;
  contextInspection: ContextInspectionResult;
  originalMessagesRetained: number;
  message: string;
}

export type StreamMessageEvent =
  | { type: 'meta'; traceId?: string; requestId: string; model: string; cacheHit: boolean }
  | { type: 'delta'; content: string; ttftMs?: number }
  | {
      type: 'done';
      result: {
        success: boolean;
        content?: string;
        latencyMs?: number;
        ttftMs?: number;
        traceId?: string;
        cacheHit?: boolean;
        errorMessage?: string;
      };
    }
  | { type: 'error'; error?: { code?: string; message?: string }; message?: string };

/** Error code of the synthetic event emitted when a stream closes without `done` or `error`. */
export const STREAM_INCOMPLETE_CODE = 'STREAM_INCOMPLETE';

@Injectable({
  providedIn: 'root',
})
export class ConversationService {
  private readonly baseUrl = '/api/conversations';
  private readonly authService = inject(AuthService, { optional: true });

  constructor(private readonly http: HttpClient) {}

  getConversations(pagination?: { limit?: number; offset?: number }): Observable<ConversationSummary[]> {
    let url = this.baseUrl;
    const params: string[] = [];
    if (pagination?.limit !== undefined) {
      params.push(`limit=${pagination.limit}`);
    }
    if (pagination?.offset !== undefined) {
      params.push(`offset=${pagination.offset}`);
    }
    if (params.length > 0) {
      url += `?${params.join('&')}`;
    }
    return this.http.get<ConversationSummary[]>(url);
  }

  getConversation(id: string): Observable<ConversationDetail> {
    return this.http.get<ConversationDetail>(`${this.baseUrl}/${id}`);
  }

  createConversation(payload: CreateConversationPayload): Observable<ConversationDetail> {
    return this.http.post<ConversationDetail>(this.baseUrl, payload);
  }

  deleteConversation(id: string): Observable<{ success: boolean; id: string }> {
    return this.http.delete<{ success: boolean; id: string }>(`${this.baseUrl}/${id}`);
  }

  inspectContext(id: string, proposedInput?: string): Observable<ContextInspectionResult> {
    const params = proposedInput ? `?proposedInput=${encodeURIComponent(proposedInput)}` : '';
    return this.http.get<ContextInspectionResult>(`${this.baseUrl}/${id}/context${params}`);
  }

  sendMessage(id: string, content: string, idempotencyKey?: string): Observable<SendMessageResponse> {
    const key = idempotencyKey || generateIdempotencyKey();
    const headers = new HttpHeaders({
      'Idempotency-Key': key,
    });
    return this.http
      .post<SendMessageResponse>(`${this.baseUrl}/${id}/messages`, { content }, { headers })
      .pipe(retryTransientErrors());
  }

  /**
   * Streams an assistant reply over Server-Sent Events (`POST /api/conversations/:id/messages/stream`)
   * using Fetch + ReadableStream and emits parsed meta/delta/done/error events.
   */
  sendMessageStream(
    id: string,
    content: string,
    idempotencyKey?: string,
    options?: { compressPrompt?: boolean; useSemanticCache?: boolean },
  ): Observable<StreamMessageEvent> {
    const key = idempotencyKey || generateIdempotencyKey();
    const token = this.authService?.getToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'Idempotency-Key': key,
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    return new Observable<StreamMessageEvent>((subscriber) => {
      const abortController = new AbortController();

      (async () => {
        try {
          const response = await fetch(`${this.baseUrl}/${id}/messages/stream`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              content,
              ...(options?.compressPrompt !== undefined ? { compressPrompt: options.compressPrompt } : {}),
              ...(options?.useSemanticCache !== undefined
                ? { useSemanticCache: options.useSemanticCache }
                : {}),
            }),
            signal: abortController.signal,
          });

          if (!response.ok || !response.body) {
            // Pre-stream failures (404, 400, 409 CONTEXT_BUDGET_EXCEEDED, 429 ...) arrive as problem+json.
            const text = await response.text().catch(() => response.statusText);
            let body: unknown;
            try {
              body = JSON.parse(text);
            } catch {
              body = undefined;
            }
            subscriber.error({
              status: response.status,
              error: body && typeof body === 'object' ? body : { message: text || 'Stream failed' },
            });
            return;
          }

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let sawTerminalEvent = false;

          const handleLine = (rawLine: string): boolean => {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) return false;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') return false;
            try {
              const parsed = JSON.parse(payload) as StreamMessageEvent;
              subscriber.next(parsed);
              if (parsed.type === 'done' || parsed.type === 'error') {
                sawTerminalEvent = true;
              }
              // An error event ends the stream; the server follows it with `end` only.
              return parsed.type === 'error';
            } catch {
              // ignore malformed SSE line
              return false;
            }
          };

          let stop = false;
          while (!stop) {
            const { done, value } = await reader.read();
            buffer += done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';

            for (const rawLine of lines) {
              if (handleLine(rawLine)) {
                stop = true;
                break;
              }
            }
            if (done) break;
          }
          if (stop) {
            await reader.cancel().catch(() => undefined);
          }

          if (!sawTerminalEvent) {
            // The connection closed without `done` or `error` (proxy cut, server crash, aborted upstream).
            subscriber.next({
              type: 'error',
              error: { code: STREAM_INCOMPLETE_CODE, message: 'The stream ended before the reply completed.' },
            });
          }
          subscriber.complete();
        } catch (err) {
          if (!abortController.signal.aborted) {
            subscriber.error(err);
          }
        }
      })();

      return () => abortController.abort();
    });
  }

  previewCompaction(id: string, compactThroughSequence?: number, idempotencyKey?: string): Observable<CompactionPreviewResult> {
    const key = idempotencyKey || generateIdempotencyKey();
    const headers = new HttpHeaders({
      'Idempotency-Key': key,
    });
    return this.http
      .post<CompactionPreviewResult>(`${this.baseUrl}/${id}/compact/preview`, {
        compactThroughSequence,
      }, { headers })
      .pipe(retryTransientErrors());
  }

  applyCompaction(id: string, payload: ApplyCompactionPayload): Observable<any> {
    return this.http.post(`${this.baseUrl}/${id}/compact/apply`, payload);
  }

  resume(id: string, checkpointId?: string): Observable<ResumeResult> {
    const params = checkpointId ? `?checkpointId=${encodeURIComponent(checkpointId)}` : '';
    return this.http.post<ResumeResult>(`${this.baseUrl}/${id}/resume${params}`, {});
  }

  estimateTokens(payload: EstimateTokensRequest): Observable<EstimateTokensResponse> {
    return this.http.post<EstimateTokensResponse>('/api/tokens/estimate', payload);
  }
}
