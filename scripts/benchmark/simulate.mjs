// Produces a SAMPLE benchmark report without calling any real provider.
//
// Starts a local fake gateway that serves three invented models (sim-small, sim-medium,
// sim-large) with fixed quality, latency and price profiles, runs the real benchmark
// runner (run.mjs) against it, and writes the output as
// docs/benchmark/results/SAMPLE-simulated.{md,json} with a banner stating that every
// number is simulated. Its only purpose is to show the report format and how the routing
// rule and cost model behave. It says nothing about any real model.
//
// Usage: npm run benchmark:sample
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const run = promisify(execFile);
const suite = JSON.parse(await readFile(join(here, 'tasks.json'), 'utf8'));
const KEY = 'simulated-key';

// Invented profiles. accuracy = share of calls answered correctly, per task type.
// latencyMs = [base, jitter]. Prices are USD per token. outTokens = typical completion length.
export const PROFILES = {
  'sim-small': {
    accuracy: { classification: 1, extraction: 0.9, summarization: 0.9, reasoning: 0.4, 'code-review': 0.5 },
    latencyMs: [180, 120],
    price: { in: 0.1e-6, out: 0.4e-6 },
    outTokens: 40,
  },
  'sim-medium': {
    accuracy: { classification: 1, extraction: 1, summarization: 1, reasoning: 0.8, 'code-review': 0.9 },
    latencyMs: [700, 400],
    price: { in: 0.5e-6, out: 1.5e-6 },
    outTokens: 60,
  },
  'sim-large': {
    accuracy: { classification: 1, extraction: 1, summarization: 1, reasoning: 1, 'code-review': 1 },
    latencyMs: [1800, 900],
    price: { in: 3e-6, out: 15e-6 },
    outTokens: 180,
  },
};

/** The correct answer for a task, in the shape its check expects. */
function answerFor(task) {
  const c = task.check;
  switch (c.kind) {
    case 'exact':
    case 'choice':
      return c.expected;
    case 'json':
      return JSON.stringify(c.expected);
    case 'number':
      return `ANSWER: ${c.expected}`;
    case 'keywords':
      return [...(c.all ?? []), ...(c.any ? [c.any[0]] : [])].join(' ');
    default:
      return '';
  }
}

/** Deterministic value in [0, 1) from a string, so the sample is identical on every run. */
function unit(s) {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return ((h >>> 0) % 10000) / 10000;
}

function startSimGateway() {
  const calls = new Map();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${KEY}`) return res.writeHead(401).end();
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: Object.keys(PROFILES).map((id) => ({ id })) }));
    }
    if (req.url === '/model/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [] }));
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model, messages } = JSON.parse(body);
    const p = PROFILES[model];
    const task = suite.tasks.find((t) => t.user === messages[1].content);
    const key = `${model}|${task.id}`;
    const n = (calls.get(key) ?? 0) + 1;
    calls.set(key, n);

    const correct = unit(`${key}|${n}|ok`) < p.accuracy[task.type];
    await sleep(p.latencyMs[0] + unit(`${key}|${n}|lat`) * p.latencyMs[1]);

    const inTokens = Math.round(messages.reduce((s, m) => s + m.content.length, 0) / 4);
    const outTokens = p.outTokens;
    const cost = inTokens * p.price.in + outTokens * p.price.out;
    res.writeHead(200, { 'content-type': 'application/json', 'x-litellm-response-cost': String(cost) });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: correct ? answerFor(task) : 'I am not sure.' } }],
        usage: { prompt_tokens: inTokens, completion_tokens: outTokens },
      }),
    );
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const BANNER = [
  '> **SAMPLE — SIMULATED DATA.** Every number in this report comes from a local fake gateway',
  '> (`scripts/benchmark/simulate.mjs`) serving three invented models, `sim-small`, `sim-medium` and',
  '> `sim-large`, with fixed quality, latency and price profiles. No real provider was called. The report',
  '> shows the output format and how the routing rule and cost model behave; it is not a measurement',
  '> of any real model. Real runs (`npm run benchmark`) are written next to this file with a timestamp name.',
  '',
].join('\n');

async function main() {
  const server = await startSimGateway();
  const tmp = await mkdtemp(join(tmpdir(), 'bench-sample-'));
  try {
    const { port } = server.address();
    await run(
      process.execPath,
      [join(here, 'run.mjs'), '--gateway', `http://127.0.0.1:${port}`, '--models', Object.keys(PROFILES).join(','), '--repeats', '3', '--out', tmp],
      { env: { ...process.env, LITELLM_MASTER_KEY: KEY }, maxBuffer: 10 * 1024 * 1024 },
    );
    const files = await readdir(tmp);
    const md = await readFile(join(tmp, files.find((f) => f.endsWith('.md'))), 'utf8');
    const data = JSON.parse(await readFile(join(tmp, files.find((f) => f.endsWith('.json'))), 'utf8'));

    const outDir = join(root, 'docs', 'benchmark', 'results');
    await mkdir(outDir, { recursive: true });
    const report = md
      .replace(/^# Provider benchmark results — .*$/m, '# Provider benchmark results — SAMPLE (simulated)')
      .replace(/Gateway: `[^`]*`/, 'Gateway: simulated (local fake)')
      .replace(/\n/, `\n\n${BANNER}`);
    data.meta = { ...data.meta, simulated: true, gatewayUrl: 'simulated', note: 'Invented models and numbers; see scripts/benchmark/simulate.mjs' };
    await writeFile(join(outDir, 'SAMPLE-simulated.md'), report);
    await writeFile(join(outDir, 'SAMPLE-simulated.json'), JSON.stringify(data, null, 2));
    console.log('Wrote docs/benchmark/results/SAMPLE-simulated.md and .json');
  } finally {
    server.close();
    await rm(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
