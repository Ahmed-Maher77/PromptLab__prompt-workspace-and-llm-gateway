import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cosine, deterministicEmbed, generateSavingsReport } from './savings-report.mjs';
import { runLatencyBeforeAfter } from './latency-before-after.mjs';

test('deterministicEmbed and cosine produce stable similarity scores', () => {
  const a = deterministicEmbed('Classify billing ticket');
  const b = deterministicEmbed('Classify billing ticket');
  const c = deterministicEmbed('Quantum mechanics wave equation');
  assert.ok(cosine(a, b) > 0.99);
  assert.ok(cosine(a, c) < 0.4);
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
    for (const s of report.scenarios) {
      assert.ok(s.after.p50Ms <= s.before.p50Ms, `${s.name} after p50 should not exceed before p50`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
