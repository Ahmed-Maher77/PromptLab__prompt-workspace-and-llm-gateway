#!/usr/bin/env node
// Measures real wall-clock before/after p50 and p95 latencies against the local mock gateway
// (`scripts/benchmark/simulate.mjs`).
//
// Usage: npm run benchmark:latency
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { percentile } from './lib.mjs';
import { KEY, startSimGateway } from './simulate.mjs';
import { cosine, deterministicEmbed } from './savings-report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

async function callGateway(baseUrl, body) {
  const started = performance.now();
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Mock gateway HTTP ${res.status}`);
  if (body.stream) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let ttftMs = null;
    let payloadText = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        const parsed = JSON.parse(data);
        const chunk = parsed.choices?.[0]?.delta?.content ?? '';
        if (chunk) {
          if (ttftMs === null) ttftMs = performance.now() - started;
          payloadText += chunk;
        }
      }
    }
    return {
      totalMs: performance.now() - started,
      ttftMs: ttftMs ?? performance.now() - started,
      content: payloadText,
    };
  }
  const json = await res.json();
  return {
    totalMs: performance.now() - started,
    cachedTokens: json.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    content: json.choices?.[0]?.message?.content ?? '',
  };
}

function summarize(values) {
  const rounded = values.map((v) => Math.round(v * 100) / 100);
  return {
    samples: rounded.length,
    p50Ms: Math.round(percentile(rounded, 50) ?? 0),
    p95Ms: Math.round(percentile(rounded, 95) ?? 0),
    meanMs: Math.round(rounded.reduce((a, b) => a + b, 0) / Math.max(1, rounded.length)),
  };
}

export async function runLatencyBeforeAfter(options = {}) {
  const outDir = resolve(options.outDir ?? join(root, 'docs', 'benchmark', 'results'));
  const suite = JSON.parse(await readFile(join(here, 'tasks.json'), 'utf8'));
  const latencyScale = options.latencyScale ?? 0.25; // keep mock gateway realistic yet fast in CI
  const server = await startSimGateway({ latencyScale });

  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const comparisonPairs = 8;

    // 1. Comparison runs: Sequential (Before) vs Promise.all Parallel (After)
    const seqDurations = [];
    const parDurations = [];
    for (let i = 0; i < comparisonPairs; i++) {
      const t = suite.tasks[i % suite.tasks.length];
      const reqA = { model: 'sim-medium', messages: [{ role: 'system', content: t.system }, { role: 'user', content: t.user }] };
      const reqB = { model: 'sim-large', messages: [{ role: 'system', content: t.system }, { role: 'user', content: t.user }] };

      const s0 = performance.now();
      await callGateway(baseUrl, reqA);
      await callGateway(baseUrl, reqB);
      seqDurations.push(performance.now() - s0);

      const p0 = performance.now();
      await Promise.all([callGateway(baseUrl, reqA), callGateway(baseUrl, reqB)]);
      parDurations.push(performance.now() - p0);
    }

    // 2. Semantic cache: Uncached (Before) vs Cosine-threshold Cache (After, 15 queries with repeats/paraphrases)
    const uncachedDurations = [];
    const cachedDurations = [];
    const localCache = [];
    let cacheHits = 0;
    const cacheWorkload = suite.tasks.slice(0, 5).flatMap((t) => [t, t, { ...t, user: t.user.replace(/\.$/, '') }]);
    for (const t of cacheWorkload) {
      const body = { model: 'sim-medium', messages: [{ role: 'system', content: t.system }, { role: 'user', content: t.user }] };
      const uRes = await callGateway(baseUrl, body);
      uncachedDurations.push(uRes.totalMs);

      const c0 = performance.now();
      const vec = deterministicEmbed(t.user);
      const match = localCache.find((e) => cosine(vec, e.vec) >= 0.88);
      if (match) {
        cacheHits++;
        cachedDurations.push(performance.now() - c0);
      } else {
        const missRes = await callGateway(baseUrl, body);
        localCache.push({ vec, content: missRes.content });
        cachedDurations.push(performance.now() - c0);
      }
    }

    // 3. Prefix caching: Dynamic-first uncached prefix (Before) vs Stable-prefix first (After)
    const sharedPrefix = 'You are an enterprise SRE assistant following strict incident classification rules. '.repeat(6);
    const dynamicFirstDurations = [];
    const stablePrefixDurations = [];
    let prefixCachedTokensTotal = 0;
    for (let i = 0; i < 8; i++) {
      const t = suite.tasks[i % suite.tasks.length];
      const dynRes = await callGateway(baseUrl, {
        model: 'sim-medium',
        messages: [
          { role: 'system', content: `Request #${i} timestamp=${Date.now()} ${sharedPrefix}` },
          { role: 'user', content: t.user },
        ],
      });
      dynamicFirstDurations.push(dynRes.totalMs);

      const stabRes = await callGateway(baseUrl, {
        model: 'sim-medium',
        messages: [
          { role: 'system', content: sharedPrefix },
          { role: 'user', content: t.user },
        ],
      });
      stablePrefixDurations.push(stabRes.totalMs);
      prefixCachedTokensTotal += stabRes.cachedTokens ?? 0;
    }

    // 4. Streaming SSE TTFT vs Full non-streamed wait
    const nonStreamDurations = [];
    const streamTtftDurations = [];
    for (let i = 0; i < 8; i++) {
      const t = suite.tasks[i % suite.tasks.length];
      const fullRes = await callGateway(baseUrl, {
        model: 'sim-large',
        messages: [{ role: 'system', content: t.system }, { role: 'user', content: t.user }],
      });
      nonStreamDurations.push(fullRes.totalMs);

      const streamRes = await callGateway(baseUrl, {
        model: 'sim-large',
        stream: true,
        messages: [{ role: 'system', content: t.system }, { role: 'user', content: t.user }],
      });
      streamTtftDurations.push(streamRes.ttftMs);
    }

    const report = {
      meta: {
        measuredAgainst: 'local mock gateway (scripts/benchmark/simulate.mjs)',
        simulated: true,
        stubModelBanner: 'Generated with a deterministic stub model — not real model quality',
        latencyScale,
        generatedAt: new Date().toISOString(),
      },
      scenarios: [
        {
          name: 'Comparison runs (Sequential vs Promise.all)',
          before: summarize(seqDurations),
          after: summarize(parDurations),
        },
        {
          name: 'Semantic cache (Uncached vs Cosine >= 0.88)',
          before: summarize(uncachedDurations),
          after: summarize(cachedDurations),
          extra: { queries: cacheWorkload.length, cacheHits },
        },
        {
          name: 'Prefix assembly (Dynamic-first vs Stable-prefix)',
          before: summarize(dynamicFirstDurations),
          after: summarize(stablePrefixDurations),
          extra: { prefixCachedTokensTotal },
        },
        {
          name: 'Response delivery (Full JSON wait vs SSE TTFT)',
          before: summarize(nonStreamDurations),
          after: summarize(streamTtftDurations),
        },
      ],
    };

    const pctDrop = (before, after) =>
      before > 0 ? `${Math.round(((before - after) / before) * 1000) / 10}%` : '0%';

    const md = [
      'Generated with a deterministic stub model — not real model quality',
      '',
      '# Before / After Latency Report (Measured Against Local Mock Gateway)',
      '',
      '> **MEASURED AGAINST A LOCAL MOCK GATEWAY.** Every latency number below was measured over',
      `> HTTP against \`scripts/benchmark/simulate.mjs\` (latencyScale=${latencyScale}), not against live`,
      '> OpenAI/Anthropic endpoints.',
      '',
      '| Optimization | Before p50 | After p50 | p50 Reduction | Before p95 | After p95 | p95 Reduction |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      ...report.scenarios.map(
        (s) =>
          `| ${s.name} | ${s.before.p50Ms} ms | ${s.after.p50Ms} ms | ${pctDrop(s.before.p50Ms, s.after.p50Ms)} | ${s.before.p95Ms} ms | ${s.after.p95Ms} ms | ${pctDrop(s.before.p95Ms, s.after.p95Ms)} |`,
      ),
      '',
      '## Measurement Notes',
      '',
      `- Semantic cache hit count: **${cacheHits}/${cacheWorkload.length}** queries served from cache.`,
      `- Prefix-stable prompt assembly reported **${prefixCachedTokensTotal}** cached prefix tokens across ${stablePrefixDurations.length} calls.`,
      '- Streaming SSE measures Time-To-First-Token (TTFT) against full non-streamed completion wait.',
      '',
    ].join('\n');

    await mkdir(outDir, { recursive: true });
    const mdPath = join(outDir, 'latency-before-after-mock-stub.md');
    const jsonPath = join(outDir, 'latency-before-after-mock-stub.json');
    await writeFile(mdPath, md);
    await writeFile(jsonPath, JSON.stringify(report, null, 2));
    return { report, mdPath, jsonPath };
  } finally {
    server.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runLatencyBeforeAfter()
    .then(({ mdPath, jsonPath }) => {
      console.log(`Wrote ${mdPath} and ${jsonPath}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
