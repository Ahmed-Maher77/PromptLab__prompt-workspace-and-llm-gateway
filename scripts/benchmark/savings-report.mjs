#!/usr/bin/env node
// Generates a SIMULATED cost savings report directly from the simulated benchmark data
// (`docs/benchmark/results/SAMPLE-simulated.json`) plus deterministic semantic-cache and
// prompt-compression measurements over the benchmark tasks.
//
// Usage: npm run benchmark:savings
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

function fnv1a32(input) {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function deterministicEmbed(text, dims = 256) {
  const vec = new Array(dims).fill(0);
  const words = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const add = (tok, w) => {
    const h = fnv1a32(tok);
    vec[h % dims] += (h & 0x80000000 ? -1 : 1) * w;
  };
  for (let i = 0; i < words.length; i++) {
    add(`w:${words[i]}`, 2);
    if (i + 1 < words.length) add(`b:${words[i]}_${words[i + 1]}`, 1.5);
    if (words[i].length >= 3) {
      for (let j = 0; j <= words[i].length - 3; j++) add(`c:${words[i].slice(j, j + 3)}`, 0.5);
    }
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  return norm > 0 ? vec.map((v) => v / norm) : vec;
}

export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d === 0 ? 0 : dot / d;
}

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

  // Measure semantic-cache hit rate over a deterministic 30-query workload (10 base + 20 near-duplicates/repeats)
  const threshold = 0.88;
  const cacheEntries = [];
  const workload = [];
  for (const t of suite.tasks) {
    workload.push(t.user);
    workload.push(t.user.replace(/\.$/, '').trim());
    workload.push(`${t.user} Please answer concisely`);
  }

  let cacheHits = 0;
  for (const query of workload) {
    const vec = deterministicEmbed(query);
    const hit = cacheEntries.some((e) => cosine(vec, e.vec) >= threshold);
    if (hit) {
      cacheHits++;
    } else {
      cacheEntries.push({ query, vec });
    }
  }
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
      threshold,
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
    '> plus deterministic local semantic-cache and prompt-compression measurements. No live provider was called.',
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
    '## 2. Semantic Cache Savings (Cosine Threshold 0.88)',
    '',
    `- Workload size: ${workload.length} queries (${suite.tasks.length} unique + ${workload.length - suite.tasks.length} repeats/paraphrases)`,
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
