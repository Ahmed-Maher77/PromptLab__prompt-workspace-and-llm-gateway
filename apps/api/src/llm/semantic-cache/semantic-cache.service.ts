import { Injectable, Inject, Optional } from '@nestjs/common';
import * as crypto from 'crypto';
import { APP_CONFIG, ValidatedEnvironment } from '../../common/config/env.validation';
import { EMBEDDER_TOKEN, Embedder } from './embedder.interface';
import { LocalDeterministicEmbedder } from './local-deterministic.embedder';

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

type CacheMessage = { role: string; content: string };

export interface SemanticCacheEntryValue {
  content: string;
  model: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    source: 'provider-reported' | 'estimated';
  };
  cost: number | null;
  costSource?: 'provider-reported' | 'catalog-estimate';
}

interface CacheRecord {
  id: string;
  partitionKey: string;
  promptText: string;
  embedding: number[];
  value: SemanticCacheEntryValue;
  createdAt: number;
  lastAccessedAt: number;
}

export interface SemanticCacheLookupResult {
  hit: boolean;
  similarity: number;
  entry?: SemanticCacheEntryValue;
  embedder: string;
}

export interface SemanticCacheStats {
  enabledByDefault: boolean;
  threshold: number;
  ttlMs: number;
  maxEntries: number;
  embedder: string;
  entries: number;
  hits: number;
  misses: number;
  evictions: number;
  hitRate: number;
  tokensSaved: number;
  estimatedCostSavedUsd: number;
}

@Injectable()
export class SemanticCacheService {
  private readonly store = new Map<string, CacheRecord>();
  private readonly defaultThreshold: number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly enabledByDefault: boolean;

  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private tokensSaved = 0;
  private estimatedCostSavedUsd = 0;

  constructor(
    @Optional() @Inject(EMBEDDER_TOKEN) private readonly embedder: Embedder = new LocalDeterministicEmbedder(),
    @Optional() @Inject(APP_CONFIG) private readonly appConfig?: Partial<ValidatedEnvironment>,
  ) {
    this.enabledByDefault = appConfig?.SEMANTIC_CACHE_ENABLED ?? false;
    this.defaultThreshold = appConfig?.SEMANTIC_CACHE_THRESHOLD ?? 0.92;
    this.ttlMs = appConfig?.SEMANTIC_CACHE_TTL_MS ?? 300_000;
    this.maxEntries = appConfig?.SEMANTIC_CACHE_MAX_ENTRIES ?? 1000;
  }

  isEnabled(perCallOverride?: boolean): boolean {
    if (perCallOverride !== undefined) return perCallOverride;
    return this.enabledByDefault;
  }

  getDefaultThreshold(): number {
    return this.defaultThreshold;
  }

  /**
   * The partition key scopes a cache entry to everything that must match
   * EXACTLY for a stored answer to be reusable: tenant/user, model, provider,
   * temperature bucket, response format, maxTokens and an exact hash of every
   * message except the last user turn (system prompt, history, examples).
   * Only the last user turn is compared semantically.
   */
  buildPartitionKey(params: {
    userId: string;
    tenantId?: string;
    model: string;
    provider?: string;
    temperature?: number;
    maxTokens?: number;
    responseFormat?: { type: 'json_object' };
    messages?: CacheMessage[];
  }): string {
    const tempBucket = Math.round((params.temperature ?? 0.7) * 10) / 10;
    const fmt = params.responseFormat?.type || 'text';
    const { context } = this.splitMessages(params.messages ?? []);
    const contextHash = crypto.createHash('sha256').update(context).digest('hex').slice(0, 16);
    return [
      params.tenantId || params.userId,
      params.provider || 'gateway',
      params.model,
      tempBucket,
      fmt,
      params.maxTokens ?? 'default',
      contextHash,
    ].join(':');
  }

  serializeMessages(messages: CacheMessage[]): string {
    return messages.map((m) => `${m.role}: ${m.content.trim()}`).join('\n');
  }

  /**
   * Splits a conversation into the semantic query (the last user turn) and the
   * exact-match context (every other message, order preserved).
   */
  splitMessages(messages: CacheMessage[]): { query: string; context: string } {
    let queryIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        queryIndex = i;
        break;
      }
    }
    if (queryIndex < 0) queryIndex = messages.length - 1;
    if (queryIndex < 0) return { query: '', context: '' };
    const query = messages[queryIndex].content.trim();
    const rest = messages.filter((_, i) => i !== queryIndex);
    return { query, context: `${queryIndex}\n${this.serializeMessages(rest)}` };
  }

  async lookup(params: {
    partitionKey: string;
    messages: Array<{ role: string; content: string }>;
    threshold?: number;
  }): Promise<SemanticCacheLookupResult> {
    const now = Date.now();
    this.evictExpired(now);

    const promptText = this.splitMessages(params.messages).query;
    const queryEmbedding = await this.embedder.embed(promptText);
    const threshold = params.threshold ?? this.defaultThreshold;

    let bestRecord: CacheRecord | null = null;
    let bestSimilarity = -1;

    for (const record of this.store.values()) {
      if (record.partitionKey !== params.partitionKey) continue;
      const sim = cosineSimilarity(queryEmbedding, record.embedding);
      if (sim > bestSimilarity) {
        bestSimilarity = sim;
        bestRecord = record;
      }
    }

    if (bestRecord && bestSimilarity >= threshold) {
      bestRecord.lastAccessedAt = now;
      // Refresh LRU insertion order
      this.store.delete(bestRecord.id);
      this.store.set(bestRecord.id, bestRecord);

      this.hits += 1;
      this.tokensSaved += bestRecord.value.usage.totalTokens || 0;
      this.estimatedCostSavedUsd =
        Math.round((this.estimatedCostSavedUsd + (bestRecord.value.cost || 0)) * 1_000_000) / 1_000_000;

      return {
        hit: true,
        similarity: Math.round(bestSimilarity * 10000) / 10000,
        entry: bestRecord.value,
        embedder: this.embedder.name,
      };
    }

    this.misses += 1;
    return {
      hit: false,
      similarity: bestSimilarity > 0 ? Math.round(bestSimilarity * 10000) / 10000 : 0,
      embedder: this.embedder.name,
    };
  }

  async storeResponse(params: {
    partitionKey: string;
    messages: Array<{ role: string; content: string }>;
    value: SemanticCacheEntryValue;
  }): Promise<void> {
    const now = Date.now();
    this.evictExpired(now);

    const promptText = this.splitMessages(params.messages).query;
    const embedding = await this.embedder.embed(promptText);
    const id = crypto
      .createHash('sha256')
      .update(`${params.partitionKey}::${promptText}`)
      .digest('hex')
      .slice(0, 24);

    if (this.store.has(id)) {
      this.store.delete(id);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey) {
        this.store.delete(oldestKey);
        this.evictions += 1;
      }
    }

    this.store.set(id, {
      id,
      partitionKey: params.partitionKey,
      promptText,
      embedding,
      value: params.value,
      createdAt: now,
      lastAccessedAt: now,
    });
  }

  getStats(): SemanticCacheStats {
    const total = this.hits + this.misses;
    return {
      enabledByDefault: this.enabledByDefault,
      threshold: this.defaultThreshold,
      ttlMs: this.ttlMs,
      maxEntries: this.maxEntries,
      embedder: this.embedder.name,
      entries: this.store.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      hitRate: total > 0 ? Math.round((this.hits / total) * 10000) / 10000 : 0,
      tokensSaved: this.tokensSaved,
      estimatedCostSavedUsd: this.estimatedCostSavedUsd,
    };
  }

  clear(): void {
    this.store.clear();
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.tokensSaved = 0;
    this.estimatedCostSavedUsd = 0;
  }

  private evictExpired(now: number): void {
    for (const [id, record] of this.store.entries()) {
      if (now - record.createdAt >= this.ttlMs) {
        this.store.delete(id);
        this.evictions += 1;
      }
    }
  }
}
