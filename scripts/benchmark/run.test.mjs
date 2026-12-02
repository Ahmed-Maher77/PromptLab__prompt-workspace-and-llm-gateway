// End-to-end check of run.mjs against a local fake gateway (no real providers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const suite = JSON.parse(await readFile(join(here, 'tasks.json'), 'utf8'));

/** The "good" model returns the right answer for every task; "bad" always returns "?"; "down" fails. */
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

function startFakeGateway() {
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer test-key') {
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'good' }, { id: 'bad' }, { id: 'down' }] }));
      return;
    }
    if (req.url === '/model/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ model_name: 'bad', model_info: { input_cost_per_token: 1e-7, output_cost_per_token: 1e-7 } }] }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model, messages } = JSON.parse(body);
    if (model === 'down') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'provider unavailable' } }));
      return;
    }
    const task = suite.tasks.find((t) => t.user === messages[1].content);
    const content = model === 'good' ? answerFor(task) : '?';
    const headersOut = { 'content-type': 'application/json' };
    if (model === 'good') headersOut['x-litellm-response-cost'] = '0.001';
    res.writeHead(200, headersOut);
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 50, completion_tokens: 5 } }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('runner scores models, prices calls and writes both reports', async () => {
  const server = await startFakeGateway();
  const out = await mkdtemp(join(tmpdir(), 'bench-'));
  try {
    const { port } = server.address();
    await run(process.execPath, [join(here, 'run.mjs'), '--gateway', `http://127.0.0.1:${port}`, '--repeats', '1', '--out', out], {
      env: { ...process.env, LITELLM_MASTER_KEY: 'test-key' },
    });
    const files = await readdir(out);
    const jsonFile = files.find((f) => f.endsWith('.json'));
    assert.ok(jsonFile && files.some((f) => f.endsWith('.md')));
    const report = JSON.parse(await readFile(join(out, jsonFile), 'utf8'));

    const good = report.rows.filter((r) => r.model === 'good');
    assert.ok(good.every((r) => r.passRate === 1 && r.avgCostUsd === 0.001), 'good model passes everything at header cost');
    const bad = report.rows.filter((r) => r.model === 'bad');
    assert.ok(bad.every((r) => r.passRate === 0), 'bad model fails everything');
    assert.ok(Math.abs(bad[0].avgCostUsd - 55e-7) < 1e-12, 'bad model priced from /model/info');
    const down = report.rows.filter((r) => r.model === 'down');
    assert.ok(down.every((r) => r.errors === r.calls), 'down model recorded as errors');

    for (const type of Object.keys(suite.taskTypes)) {
      assert.equal(report.matrix[type].model, 'good', `${type} routed to the only passing model`);
    }
  } finally {
    server.close();
    await rm(out, { recursive: true, force: true });
  }
});
