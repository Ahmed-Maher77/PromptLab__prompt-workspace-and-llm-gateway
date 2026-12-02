#!/usr/bin/env node
// Provider benchmark: runs the same task set against several models through a LiteLLM
// gateway and writes a JSON + Markdown report with quality, latency, cost, a routing
// matrix and a monthly cost model. See docs/model-benchmark.md.
//
// Usage:
//   node scripts/benchmark/run.mjs [--models a,b,c] [--repeats 3] [--temperature 0]
//                                  [--gateway http://localhost:4001] [--min-pass 0.9]
//                                  [--out docs/benchmark/results]
// Environment: BENCHMARK_GATEWAY_URL, LITELLM_MASTER_KEY

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate, buildRoutingMatrix, monthlyCostModel, renderReport, scoreOutput } from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const gatewayUrl = String(args.gateway ?? process.env.BENCHMARK_GATEWAY_URL ?? 'http://localhost:4001').replace(/\/$/, '');
const masterKey = process.env.LITELLM_MASTER_KEY;
const repeats = Number(args.repeats ?? 3);
const temperature = Number(args.temperature ?? 0);
const minPassRate = Number(args['min-pass'] ?? 0.9);
const outDir = resolve(String(args.out ?? join(here, '..', '..', 'docs', 'benchmark', 'results')));
const timeoutMs = Number(args['timeout-ms'] ?? 60000);

if (!masterKey) {
  console.error('LITELLM_MASTER_KEY must be set (the benchmark gateway master key).');
  process.exit(1);
}
if (!Number.isInteger(repeats) || repeats < 1) {
  console.error('--repeats must be a positive integer.');
  process.exit(1);
}

const headers = { Authorization: `Bearer ${masterKey}`, 'Content-Type': 'application/json' };

async function getJson(path) {
  const res = await fetch(`${gatewayUrl}${path}`, { headers, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`${path} returned ${res.status}`);
  return res.json();
}

/** Per-token prices from the gateway, used when a response carries no cost header. */
async function loadPrices() {
  const prices = new Map();
  try {
    const info = await getJson('/model/info');
    for (const m of info.data ?? []) {
      const i = m.model_info ?? {};
      if (typeof i.input_cost_per_token === 'number' && typeof i.output_cost_per_token === 'number') {
        prices.set(m.model_name, { input: i.input_cost_per_token, output: i.output_cost_per_token });
      }
    }
  } catch (err) {
    console.warn(`Could not read /model/info (${err.message}); relying on cost headers only.`);
  }
  return prices;
}

async function listModels() {
  const data = await getJson('/v1/models');
  return (data.data ?? []).map((m) => m.id).sort();
}

async function runOnce(model, task, prices) {
  const body = {
    model,
    temperature,
    max_tokens: task.maxTokens,
    messages: [
      { role: 'system', content: task.system },
      { role: 'user', content: task.user },
    ],
  };
  const started = performance.now();
  try {
    const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = performance.now() - started;
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message = payload?.error?.message ?? `HTTP ${res.status}`;
      return { ok: false, latencyMs, error: String(message).slice(0, 200) };
    }
    const output = payload.choices?.[0]?.message?.content ?? '';
    const inputTokens = payload.usage?.prompt_tokens ?? null;
    const outputTokens = payload.usage?.completion_tokens ?? null;
    let costUsd = null;
    const header = res.headers.get('x-litellm-response-cost');
    if (header !== null && header !== '' && Number.isFinite(Number(header))) costUsd = Number(header);
    else if (prices.has(model) && inputTokens !== null && outputTokens !== null) {
      const p = prices.get(model);
      costUsd = inputTokens * p.input + outputTokens * p.output;
    }
    const verdict = scoreOutput(task.check, output);
    return { ok: true, latencyMs, inputTokens, outputTokens, costUsd, output, ...verdict };
  } catch (err) {
    return { ok: false, latencyMs: performance.now() - started, error: err.name === 'TimeoutError' ? 'timeout' : err.message };
  }
}

async function main() {
  const suite = JSON.parse(await readFile(join(here, 'tasks.json'), 'utf8'));
  const available = await listModels();
  const models = args.models ? String(args.models).split(',').map((s) => s.trim()).filter(Boolean) : available;
  const unknown = models.filter((m) => !available.includes(m));
  if (unknown.length) {
    console.error(`Not configured on the gateway: ${unknown.join(', ')}. Available: ${available.join(', ')}`);
    process.exit(1);
  }
  const prices = await loadPrices();
  const startedAt = new Date().toISOString();
  const records = [];
  const total = models.length * suite.tasks.length * repeats;
  let done = 0;

  for (const model of models) {
    for (const task of suite.tasks) {
      for (let rep = 1; rep <= repeats; rep++) {
        const r = await runOnce(model, task, prices);
        records.push({ model, taskId: task.id, taskType: task.type, repeat: rep, score: 0, pass: false, ...r });
        done++;
        const status = r.ok ? (r.pass ? 'pass' : `fail (${r.reason})`) : `error (${r.error})`;
        console.log(`[${done}/${total}] ${model} · ${task.id} #${rep}: ${status} · ${Math.round(r.latencyMs)} ms`);
      }
    }
  }

  const rows = aggregate(records);
  const matrix = buildRoutingMatrix(rows, suite.taskTypes, { minPassRate });
  const costModel = monthlyCostModel(rows, suite.taskTypes, matrix);
  const meta = { startedAt, gatewayUrl, models, repeats, temperature, minPassRate, taskCount: suite.tasks.length, suiteVersion: suite.version };

  await mkdir(outDir, { recursive: true });
  const stamp = startedAt.replace(/[:.]/g, '-');
  const jsonPath = join(outDir, `${stamp}.json`);
  const mdPath = join(outDir, `${stamp}.md`);
  await writeFile(jsonPath, JSON.stringify({ meta, rows, matrix, costModel, records }, null, 2));
  await writeFile(mdPath, renderReport({ meta, rows, matrix, costModel, taskTypes: suite.taskTypes }));
  console.log(`\nReport: ${mdPath}\nRaw data: ${jsonPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
