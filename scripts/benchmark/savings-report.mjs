#!/usr/bin/env node
// Generates a SIMULATED cost savings report directly from the simulated benchmark data
// (`docs/benchmark/results/SAMPLE-simulated.json`) plus semantic-cache and prompt-compression measurements
// over the benchmark tasks. The cache scenario runs through the real `SemanticCacheService` at its shipped
// default threshold (see real-cache.mjs).
//
// Usage: npm run benchmark:savings
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBenchmarkCache } from './real-cache.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

function compressWhitespaceAndDuplicates(text) {
  const seen = new Set();
  return String(text ?? '')
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .filter((line) => {
      if (!line) return false;
      const key = line.toLowerCase();
      if (key.length >= 16 && seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join('\n');
}

export const BAKED_IN_ASSUMPTIONS = [
  'All prices, latencies and accuracies come from invented profiles in scripts/benchmark/simulate.mjs; nothing was measured on a real provider.',
  'The cache workload is built with repeats: each base query is followed by two near-duplicates, so at most 66.67% of queries can hit. The measured hit rate reflects that construction and the local hashing embedder, not production traffic.',
  'The post-cache monthly cost multiplies the routed cost by (1 - hit rate), i.e. it assumes production traffic repeats as often as this workload.',
  'The embedder is the local deterministic feature-hashing embedder, not a semantic model: similarity here is mostly lexical overlap.',
  'Prompt compression is measured on a synthetic transcript that deliberately contains duplicated lines, so the reduction is an upper-bound illustration.',
];

export async function generateSavingsReport(options = {}) {
  const samplePath = options.samplePath ?? join(root, 'docs', 'benchmark', 'results', 'SAMPLE-simulated.json');
  const tasksPath = options.tasksPath ?? join(here, 'tasks.json');
  const outDir = resolve(options.outDir ?? join(root, 'docs', 'benchmark', 'results'));

  const sample = JSON.parse(await readFile(samplePath, 'utf8'));
  const suite = JSON.parse(await readFile(tasksPath, 'utf8'));

  const byStrategy = Object.fromEntries(sample.costModel.map((s) => [s.strategy, s]));
  const allLarge = byStrategy['all on sim-large'];
  const allMedium = byStrategy['all on sim-medium'];
  const routed = byStrategy['routed (matrix)'];

  const routingSavingsVsLargeUsd = Number((allLarge.monthlyUsd - routed.monthlyUsd).toFixed(2));
  const routingSavingsVsLargePct = Number(
    (((allLarge.monthlyUsd - routed.monthlyUsd) / allLarge.monthlyUsd) * 100).toFixed(2),
  );

  // Replay a workload through the REAL SemanticCacheService at its shipped default threshold.
  // The workload is built with repeats on purpose: every base query is followed by two near-duplicates, so at
  // most 2/3 of the queries can ever hit. The measured rate shows how the real cache treats those variants;
  // it is not a prediction of production traffic.
  const benchCache = await createBenchmarkCache();
  const threshold = benchCache.threshold;
  const workload = [];
  for (const t of suite.tasks) {
    const variants = [t.user, t.user.replace(/\.$/, '').trim(), `${t.user} Please answer concisely`];
    for (const user of variants) {
      workload.push([
        { role: 'system', content: t.system },
        { role: 'user', content: user },
      ]);
    }
  }

  let cacheHits = 0;
  for (const messages of workload) {
    const lookup = await benchCache.lookup(messages);
    if (lookup.hit) {
      cacheHits++;
    } else {
      await benchCache.store(lookup.partitionKey, messages, 'stub answer');
    }
  }
  const maxPossibleHitRate = Number(((workload.length - suite.tasks.length) / workload.length).toFixed(4));
  const cacheHitRate = Number((cacheHits / workload.length).toFixed(4));
  const postCacheMonthlyUsd = Number((routed.monthlyUsd * (1 - cacheHitRate)).toFixed(2));

  // Measure prompt compression token savings on duplicated/verbose simulated conversation transcripts
  const rawTranscript = suite.tasks
    .map((t) => `User asked: ${t.user}   \nUser asked: ${t.user}   \nSystem rule: ${t.system}\n`)
    .join('\n\n');
  const compressedTranscript = compressWhitespaceAndDuplicates(rawTranscript);
  const rawTokens = Math.ceil(rawTranscript.length / 4);
  const compressedTokens = Math.ceil(compressedTranscript.length / 4);
  const compressionReductionPct = Number((((rawTokens - compressedTokens) / rawTokens) * 100).toFixed(2));

  const totalMonthlySavingsVsLargeUsd = Number((allLarge.monthlyUsd - postCacheMonthlyUsd).toFixed(2));
  const totalMonthlySavingsVsLargePct = Number(
    (((allLarge.monthlyUsd - postCacheMonthlyUsd) / allLarge.monthlyUsd) * 100).toFixed(2),
  );

  const reportData = {
    meta: {
      simulated: true,
      stubModelBanner: 'Generated with a deterministic stub model — not real model quality',
      generatedAt: new Date().toISOString(),
      sourceBenchmark: 'docs/benchmark/results/SAMPLE-simulated.json',
      bakedInAssumptions: BAKED_IN_ASSUMPTIONS,
    },
    baselineStrategies: {
      allOnSimLargeUsd: Number(allLarge.monthlyUsd.toFixed(2)),
      allOnSimLargePassRate: allLarge.meanPassRate,
      allOnSimMediumUsd: Number(allMedium.monthlyUsd.toFixed(2)),
      allOnSimMediumPassRate: allMedium.meanPassRate,
      routedMatrixUsd: Number(routed.monthlyUsd.toFixed(2)),
      routedMatrixPassRate: routed.meanPassRate,
    },
    routingSavings: {
      savingsVsAllLargeUsd: routingSavingsVsLargeUsd,
      savingsVsAllLargePct: routingSavingsVsLargePct,
    },
    semanticCache: {
      implementation: 'apps/api SemanticCacheService (compiled), shipped default threshold',
      embedder: benchCache.embedderName,
      threshold,
      maxPossibleHitRate,
      workloadQueries: workload.length,
      cacheHits,
      cacheHitRate,
      postCacheMonthlyUsd,
      additionalSavingsUsd: Number((routed.monthlyUsd - postCacheMonthlyUsd).toFixed(2)),
    },
    promptCompression: {
      rawTokens,
      compressedTokens,
      tokensSaved: rawTokens - compressedTokens,
      reductionPct: compressionReductionPct,
    },
    combinedMonthlySummary: {
      baselineAllLargeUsd: Number(allLarge.monthlyUsd.toFixed(2)),
      routedPlusCacheUsd: postCacheMonthlyUsd,
      totalSavingsUsd: totalMonthlySavingsVsLargeUsd,
      totalSavingsPct: totalMonthlySavingsVsLargePct,
    },
  };

  const md = [
    'Generated with a deterministic stub model — not real model quality',
    '',
    '# Simulated Cost Savings Report (SIMULATED)',
    '',
    '> **SIMULATED REPORT.** Computed programmatically from `docs/benchmark/results/SAMPLE-simulated.json`',
    '> (invented models `sim-small`, `sim-medium`, `sim-large` on `scripts/benchmark/simulate.mjs`),',
    '> plus semantic-cache (real `SemanticCacheService`) and prompt-compression measurements. No live provider was called.',
    '',
    '## 1. Complexity / Task-Type Routing Savings',
    '',
    '| Strategy | Monthly Cost (USD) | Mean Pass Rate |',
    '| :--- | :--- | :--- |',
    `| All on sim-large (unrouted baseline) | $${reportData.baselineStrategies.allOnSimLargeUsd.toFixed(2)} | ${Math.round(allLarge.meanPassRate * 100)}% |`,
    `| All on sim-medium | $${reportData.baselineStrategies.allOnSimMediumUsd.toFixed(2)} | ${Math.round(allMedium.meanPassRate * 100)}% |`,
    `| Complexity-routed matrix | $${reportData.baselineStrategies.routedMatrixUsd.toFixed(2)} | ${Math.round(routed.meanPassRate * 100)}% |`,
    '',
    `- **Routing savings vs all-large baseline:** **$${routingSavingsVsLargeUsd.toFixed(2)} / month (${routingSavingsVsLargePct}%)** at identical ${Math.round(routed.meanPassRate * 100)}% pass rate.`,
    '',
    `## 2. Semantic Cache Savings (real SemanticCacheService, shipped default threshold ${threshold})`,
    '',
    `- Implementation: the compiled API \`SemanticCacheService\` with embedder \`${benchCache.embedderName}\` at its shipped default cosine threshold **${threshold}**. Only the last user turn is compared; the system prompt is part of the exact-match partition key.`,
    `- Workload size: ${workload.length} queries (${suite.tasks.length} unique + ${workload.length - suite.tasks.length} built-in repeats/paraphrases; maximum possible hit rate ${(maxPossibleHitRate * 100).toFixed(2)}%)`,
    `- Measured cache hits: ${cacheHits} / ${workload.length} (**${(cacheHitRate * 100).toFixed(2)}%** hit rate)`,
    `- Post-cache routed monthly spend: **$${postCacheMonthlyUsd.toFixed(2)}** (additional **$${reportData.semanticCache.additionalSavingsUsd.toFixed(2)}** saved)`,
    '',
    '## 3. Prompt Compression Token Reduction',
    '',
    `- Raw transcript tokens: ${rawTokens}`,
    `- Compressed transcript tokens: ${compressedTokens}`,
    `- Token reduction: **${rawTokens - compressedTokens} tokens (${compressionReductionPct}%)**`,
    '',
    '## 4. Combined Monthly Cost Impact (SIMULATED)',
    '',
    `- Baseline (all on \`sim-large\`): **$${reportData.combinedMonthlySummary.baselineAllLargeUsd.toFixed(2)}**`,
    `- Routed + Semantic Cache: **$${reportData.combinedMonthlySummary.routedPlusCacheUsd.toFixed(2)}**`,
    `- Total simulated monthly savings: **$${totalMonthlySavingsVsLargeUsd.toFixed(2)} (${totalMonthlySavingsVsLargePct}%)**`,
    '',
    '## 5. What is baked into these numbers',
    '',
    ...BAKED_IN_ASSUMPTIONS.map((a) => `- ${a}`),
    '',
  ].join('\n');

  await mkdir(outDir, { recursive: true });
  const mdPath = join(outDir, 'cost-savings-simulated-stub.md');
  const jsonPath = join(outDir, 'cost-savings-simulated-stub.json');
  await writeFile(mdPath, md);
  await writeFile(jsonPath, JSON.stringify(reportData, null, 2));

  return { reportData, mdPath, jsonPath };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  generateSavingsReport()
    .then(({ mdPath, jsonPath }) => {
      console.log(`Wrote ${mdPath} and ${jsonPath}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
