// Loads the REAL `SemanticCacheService` (and the local deterministic embedder) that the API ships, so the
// benchmark measures the production cache logic and its shipped default threshold instead of a copy.
//
// The service is TypeScript, so it is read from the compiled output at `apps/api/dist`. If that output is
// missing or older than its sources, `npm run build:api` is run once automatically.
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const apiSrc = join(root, 'apps', 'api', 'src');
const apiDist = join(root, 'apps', 'api', 'dist');

const SOURCES = [
  'llm/semantic-cache/semantic-cache.service',
  'llm/semantic-cache/local-deterministic.embedder',
  'llm/semantic-cache/embedder.interface',
  'common/config/env.validation',
];

function isDistStale() {
  for (const rel of SOURCES) {
    const dist = join(apiDist, `${rel}.js`);
    if (!existsSync(dist)) return true;
    if (statSync(join(apiSrc, `${rel}.ts`)).mtimeMs > statSync(dist).mtimeMs) return true;
  }
  return false;
}

function ensureBuilt() {
  if (!isDistStale()) return;
  console.log('Compiled API output is missing or stale; running `npm run build:api` ...');
  const res = spawnSync('npm run build:api', { cwd: root, stdio: 'inherit', shell: true });
  if (res.status !== 0 || isDistStale()) {
    throw new Error('Could not build apps/api; run `npm run build:api` and retry.');
  }
}

/**
 * Creates the shipped cache with its shipped defaults (threshold from `SEMANTIC_CACHE_THRESHOLD`'s default).
 * Each task's system prompt is part of the partition key (exactly as in the API); only the last user turn is
 * compared semantically.
 */
export async function createBenchmarkCache() {
  ensureBuilt();
  const require = createRequire(import.meta.url);
  const { SemanticCacheService } = require(join(apiDist, 'llm/semantic-cache/semantic-cache.service.js'));
  const { LocalDeterministicEmbedder } = require(join(apiDist, 'llm/semantic-cache/local-deterministic.embedder.js'));
  const { validateEnvironment } = require(join(apiDist, 'common/config/env.validation.js'));

  // Shipped default for SEMANTIC_CACHE_THRESHOLD, read from the real environment validation (no override).
  const shippedThreshold = validateEnvironment({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://benchmark:benchmark@localhost:5432/benchmark',
  }).SEMANTIC_CACHE_THRESHOLD;
  const embedder = new LocalDeterministicEmbedder();
  const cache = new SemanticCacheService(embedder, {
    SEMANTIC_CACHE_ENABLED: true,
    SEMANTIC_CACHE_THRESHOLD: shippedThreshold,
  });

  const keyFor = (messages, model) =>
    cache.buildPartitionKey({ userId: 'benchmark', model, provider: 'gateway', messages });

  return {
    threshold: cache.getDefaultThreshold(),
    embedderName: embedder.name,
    /** Looks the request up; on a miss the caller decides whether to store (see `store`). */
    async lookup(messages, model = 'sim-medium') {
      const partitionKey = keyFor(messages, model);
      const result = await cache.lookup({ partitionKey, messages });
      return { hit: result.hit, similarity: result.similarity, partitionKey, content: result.entry?.content };
    },
    async store(partitionKey, messages, content, model = 'sim-medium') {
      await cache.storeResponse({
        partitionKey,
        messages,
        value: {
          content,
          model,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, source: 'estimated' },
          cost: null,
        },
      });
    },
  };
}
