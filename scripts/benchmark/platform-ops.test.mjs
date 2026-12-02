import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSavingsReport } from './savings-report.mjs';
import { createBenchmarkCache } from './real-cache.mjs';
import { runLatencyBeforeAfter } from './latency-before-after.mjs';

test('benchmark cache is the real SemanticCacheService at the shipped default threshold', async () => {
  const cache = await createBenchmarkCache();
  assert.equal(cache.threshold, 0.92);
  const system = { role: 'system', content: 'You are a support agent. '.repeat(20) };
  const q = (content) => [system, { role: 'user', content }];

  const first = await cache.lookup(q('Approve the refund for order 1234.'));
  assert.equal(first.hit, false);
  await cache.store(first.partitionKey, q('Approve the refund for order 1234.'), 'approved');

  // Near-identical question: hit. Opposite question behind the same long system prompt: miss.
  assert.equal((await cache.lookup(q('Approve the refund for order 1234'))).hit, true);
  assert.equal((await cache.lookup(q('Deny the refund for order 1234.'))).hit, false);
});

test('generateSavingsReport produces SIMULATED stub report with required banner', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'savings-test-'));
  try {
    const { reportData, mdPath } = await generateSavingsReport({ outDir: tmp });
    const md = await readFile(mdPath, 'utf8');
    assert.ok(md.startsWith('Generated with a deterministic stub model — not real model quality'));
    assert.ok(md.includes('SIMULATED'));
    assert.ok(reportData.routingSavings.savingsVsAllLargeUsd > 0);
    assert.ok(reportData.promptCompression.tokensSaved > 0);
    assert.equal(reportData.semanticCache.threshold, 0.92);
    assert.ok(reportData.semanticCache.cacheHitRate <= reportData.semanticCache.maxPossibleHitRate);
    assert.ok(md.includes('What is baked into these numbers'));
    assert.ok(md.includes('built with repeats'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runLatencyBeforeAfter measures p50/p95 improvements against the local mock gateway', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'latency-test-'));
  try {
    const { report, mdPath } = await runLatencyBeforeAfter({ outDir: tmp, latencyScale: 0.05 });
    const md = await readFile(mdPath, 'utf8');
    assert.ok(md.startsWith('Generated with a deterministic stub model — not real model quality'));
    assert.ok(md.includes('MEASURED AGAINST A LOCAL MOCK GATEWAY'));
    assert.equal(report.scenarios.length, 4);
    assert.ok(md.includes('0.72'));
    assert.ok(md.includes('15%'));
    assert.ok(md.includes('built with repeats'));
    assert.equal(report.scenarios[1].extra.threshold, 0.92);
    for (const s of report.scenarios) {
      assert.ok(s.after.p50Ms <= s.before.p50Ms, `${s.name} after p50 should not exceed before p50`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
