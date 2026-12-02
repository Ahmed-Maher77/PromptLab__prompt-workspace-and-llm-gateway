import { LocalDeterministicEmbedder } from './local-deterministic.embedder';
import { SemanticCacheService, cosineSimilarity } from './semantic-cache.service';
import { Embedder } from './embedder.interface';

describe('SemanticCacheService', () => {
  it('computes cosine similarity accurately and deterministically', async () => {
    const embedder = new LocalDeterministicEmbedder();
    const v1 = await embedder.embed('Explain PostgreSQL ACID transactions clearly.');
    const v2 = await embedder.embed('Explain PostgreSQL ACID transactions.');
    const v3 = await embedder.embed('Bake a chocolate sourdough cake at 375 degrees.');

    expect(cosineSimilarity(v1, v1)).toBeCloseTo(1, 5);
    expect(cosineSimilarity(v1, v2)).toBeGreaterThan(0.85);
    expect(cosineSimilarity(v1, v3)).toBeLessThan(0.5);
  });

  it('hits cache above cosine threshold, isolates partitions, and tracks token/cost savings', async () => {
    const cache = new SemanticCacheService(new LocalDeterministicEmbedder(), {
      SEMANTIC_CACHE_ENABLED: true,
      SEMANTIC_CACHE_THRESHOLD: 0.85,
      SEMANTIC_CACHE_TTL_MS: 60_000,
      SEMANTIC_CACHE_MAX_ENTRIES: 50,
    });

    const partitionA = cache.buildPartitionKey({ userId: 'user-1', model: 'gpt-4o-mini' });
    const partitionB = cache.buildPartitionKey({ userId: 'user-2', model: 'gpt-4o-mini' });

    await cache.storeResponse({
      partitionKey: partitionA,
      messages: [{ role: 'user', content: 'Summarize the quarterly Kubernetes migration plan.' }],
      value: {
        content: 'Quarterly Kubernetes migration focuses on stateless services first.',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 25, completionTokens: 15, totalTokens: 40, source: 'provider-reported' },
        cost: 0.0002,
        costSource: 'provider-reported',
      },
    });

    const hit = await cache.lookup({
      partitionKey: partitionA,
      messages: [{ role: 'user', content: 'Summarize the quarterly Kubernetes migration plan' }],
    });
    expect(hit.hit).toBe(true);
    expect(hit.similarity).toBeGreaterThanOrEqual(0.85);
    expect(hit.entry?.content).toContain('Kubernetes migration');

    // Different tenant/user partition must miss
    const crossTenant = await cache.lookup({
      partitionKey: partitionB,
      messages: [{ role: 'user', content: 'Summarize the quarterly Kubernetes migration plan' }],
    });
    expect(crossTenant.hit).toBe(false);

    // Unrelated prompt must miss
    const unrelated = await cache.lookup({
      partitionKey: partitionA,
      messages: [{ role: 'user', content: 'Write a poem about autumn leaves' }],
    });
    expect(unrelated.hit).toBe(false);

    const stats = cache.getStats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(2);
    expect(stats.tokensSaved).toBe(40);
    expect(stats.estimatedCostSavedUsd).toBe(0.0002);
  });

  it('supports a custom pluggable embedder and enforces maxEntries LRU + TTL eviction', async () => {
    const customEmbedder: Embedder = {
      name: 'custom-test-embedder',
      dimensions: 2,
      embed: async (text: string) => (text.includes('alpha') ? [1, 0] : [0, 1]),
    };
    const cache = new SemanticCacheService(customEmbedder, {
      SEMANTIC_CACHE_THRESHOLD: 0.99,
      SEMANTIC_CACHE_MAX_ENTRIES: 1,
      SEMANTIC_CACHE_TTL_MS: 60_000,
    });
    const part = cache.buildPartitionKey({ userId: 'u1', model: 'm' });

    await cache.storeResponse({
      partitionKey: part,
      messages: [{ role: 'user', content: 'alpha' }],
      value: {
        content: 'A',
        model: 'm',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, source: 'estimated' },
        cost: null,
      },
    });
    await cache.storeResponse({
      partitionKey: part,
      messages: [{ role: 'user', content: 'beta' }],
      value: {
        content: 'B',
        model: 'm',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, source: 'estimated' },
        cost: null,
      },
    });

    expect(cache.getStats().entries).toBe(1);
    expect(cache.getStats().evictions).toBe(1);
    expect(cache.getStats().embedder).toBe('custom-test-embedder');
  });
  describe('last-turn embedding with exact-prefix partitioning', () => {
    const LONG_SYSTEM = `You are a support agent for ACME. ${'Follow the refund policy carefully and be polite. '.repeat(40)}`;
    const value = (content: string) => ({
      content,
      model: 'gpt-4o-mini',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, source: 'provider-reported' as const },
      cost: 0.0001,
    });
    const newCache = () =>
      new SemanticCacheService(new LocalDeterministicEmbedder(), {
        SEMANTIC_CACHE_ENABLED: true,
        SEMANTIC_CACHE_THRESHOLD: 0.92,
        SEMANTIC_CACHE_TTL_MS: 60_000,
        SEMANTIC_CACHE_MAX_ENTRIES: 50,
      });
    const msgs = (question: string, system = LONG_SYSTEM) => [
      { role: 'system', content: system },
      { role: 'user', content: question },
    ];
    const base = { userId: 'u1', model: 'gpt-4o-mini' };

    it('misses for opposite questions behind a long shared system prompt', async () => {
      const cache = newCache();
      const approve = msgs('Approve the refund for order 1234.');
      const deny = msgs('Deny the refund for order 1234.');
      await cache.storeResponse({
        partitionKey: cache.buildPartitionKey({ ...base, messages: approve }),
        messages: approve,
        value: value('Refund approved.'),
      });
      const result = await cache.lookup({
        partitionKey: cache.buildPartitionKey({ ...base, messages: deny }),
        messages: deny,
      });
      expect(result.hit).toBe(false);
    });

    it('hits for a near-identical question with an identical prefix', async () => {
      const cache = newCache();
      const first = msgs('Summarize the quarterly Kubernetes migration plan.');
      const second = msgs('Summarize the quarterly Kubernetes migration plan');
      await cache.storeResponse({
        partitionKey: cache.buildPartitionKey({ ...base, messages: first }),
        messages: first,
        value: value('Stateless services first.'),
      });
      const result = await cache.lookup({
        partitionKey: cache.buildPartitionKey({ ...base, messages: second }),
        messages: second,
      });
      expect(result.hit).toBe(true);
      expect(result.entry?.content).toBe('Stateless services first.');
    });

    it('misses when the system prompt or history differs even for the same question', async () => {
      const cache = newCache();
      const question = 'Summarize the quarterly Kubernetes migration plan.';
      const first = msgs(question);
      const other = msgs(question, `${LONG_SYSTEM} Always answer in French.`);
      await cache.storeResponse({
        partitionKey: cache.buildPartitionKey({ ...base, messages: first }),
        messages: first,
        value: value('English answer'),
      });
      const result = await cache.lookup({
        partitionKey: cache.buildPartitionKey({ ...base, messages: other }),
        messages: other,
      });
      expect(result.hit).toBe(false);
    });

    it('misses when maxTokens, provider or model differ', async () => {
      const cache = newCache();
      const messages = msgs('Summarize the quarterly Kubernetes migration plan.');
      await cache.storeResponse({
        partitionKey: cache.buildPartitionKey({ ...base, maxTokens: 256, messages }),
        messages,
        value: value('Short'),
      });
      for (const variant of [{ maxTokens: 2048 }, { provider: 'other' }, { model: 'gpt-4o' }]) {
        const result = await cache.lookup({
          partitionKey: cache.buildPartitionKey({ ...base, maxTokens: 256, ...variant, messages }),
          messages,
        });
        expect(result.hit).toBe(false);
      }
      const same = await cache.lookup({
        partitionKey: cache.buildPartitionKey({ ...base, maxTokens: 256, messages }),
        messages,
      });
      expect(same.hit).toBe(true);
    });
  });
});
