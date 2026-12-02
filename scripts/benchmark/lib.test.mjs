import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregate,
  buildRoutingMatrix,
  extractFinalNumber,
  monthlyCostModel,
  parseJsonLoose,
  percentile,
  renderReport,
  scoreOutput,
} from './lib.mjs';

test('exact check ignores case, whitespace and trailing punctuation', () => {
  assert.equal(scoreOutput({ kind: 'exact', expected: 'billing' }, ' Billing.\n').pass, true);
  assert.equal(scoreOutput({ kind: 'exact', expected: 'billing' }, 'technical').pass, false);
});

test('choice check reads the leading letter only', () => {
  assert.equal(scoreOutput({ kind: 'choice', expected: 'B' }, 'B) SQL injection').pass, true);
  assert.equal(scoreOutput({ kind: 'choice', expected: 'B' }, '(b)').pass, true);
  assert.equal(scoreOutput({ kind: 'choice', expected: 'B' }, 'The answer is B').pass, false);
});

test('json check strips code fences and gives partial credit per field', () => {
  const check = { kind: 'json', expected: { a: 'x', total: 4050.5, list: ['K', 'M'] } };
  assert.equal(scoreOutput(check, '```json\n{"a":"x","total":"4,050.50","list":["K","M"]}\n```').pass, true);
  const partial = scoreOutput(check, '{"a":"x","total":1,"list":["K","M"]}');
  assert.equal(partial.pass, false);
  assert.ok(Math.abs(partial.score - 2 / 3) < 1e-9);
  assert.equal(scoreOutput(check, 'not json').score, 0);
  assert.deepEqual(parseJsonLoose('Here you go: {"a":1}'), { a: 1 });
});

test('number check prefers the ANSWER line and respects tolerance', () => {
  assert.equal(extractFinalNumber('2.88 per day\nANSWER: $86.40'), 86.4);
  assert.equal(extractFinalNumber('total is 1,234.5'), 1234.5);
  assert.equal(scoreOutput({ kind: 'number', expected: 40, tolerance: 0.01 }, 'ANSWER: 40').pass, true);
  assert.equal(scoreOutput({ kind: 'number', expected: 40, tolerance: 0.01 }, 'ANSWER: 41.67').pass, false);
});

test('keywords check enforces required words, one-of words and length', () => {
  const check = { kind: 'keywords', all: ['certificate'], any: ['1,800', '1800'], maxWords: 5 };
  assert.equal(scoreOutput(check, 'Certificate expired; 1800 failed').pass, true);
  const long = scoreOutput(check, 'The certificate expired and 1800 checkouts failed today');
  assert.equal(long.pass, false);
  assert.match(long.reason, /words/);
});

test('percentile uses nearest rank', () => {
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 95), 40);
  assert.equal(percentile([], 50), null);
});

const rec = (model, taskType, pass, latencyMs, costUsd, ok = true) => ({
  model,
  taskType,
  ok,
  pass,
  score: pass ? 1 : 0,
  latencyMs,
  inputTokens: 100,
  outputTokens: 10,
  costUsd,
});

const taskTypes = {
  classification: { latencyBudgetMs: 1000, monthlyVolume: 1000 },
  reasoning: { latencyBudgetMs: 5000, monthlyVolume: 100 },
};

const records = [
  // cheap model: good and fast at classification, weak at reasoning
  rec('cheap', 'classification', true, 300, 0.0001),
  rec('cheap', 'classification', true, 400, 0.0001),
  rec('cheap', 'reasoning', false, 900, 0.0002),
  rec('cheap', 'reasoning', true, 1000, 0.0002),
  // strong model: good at both, pricier, slow at classification
  rec('strong', 'classification', true, 1500, 0.002),
  rec('strong', 'classification', true, 1600, 0.002),
  rec('strong', 'reasoning', true, 3000, 0.01),
  rec('strong', 'reasoning', true, 3500, 0.01),
  // broken model: every call failed
  rec('broken', 'classification', false, 50, null, false),
];

test('aggregate counts errors against pass rate but not latency or cost', () => {
  const rows = aggregate(records);
  const broken = rows.find((r) => r.model === 'broken');
  assert.equal(broken.errors, 1);
  assert.equal(broken.passRate, 0);
  assert.equal(broken.p95LatencyMs, null);
  const cheapCls = rows.find((r) => r.model === 'cheap' && r.taskType === 'classification');
  assert.equal(cheapCls.passRate, 1);
  assert.equal(cheapCls.avgCostUsd, 0.0001);
});

test('routing picks the cheapest model that meets quality and latency', () => {
  const rows = aggregate(records);
  const matrix = buildRoutingMatrix(rows, taskTypes, { minPassRate: 0.9 });
  assert.equal(matrix.classification.model, 'cheap');
  assert.equal(matrix.reasoning.model, 'strong');
});

test('routing falls back to the highest quality when nothing qualifies', () => {
  const rows = aggregate(records);
  const matrix = buildRoutingMatrix(rows, { reasoning: { latencyBudgetMs: 100, monthlyVolume: 1 } });
  assert.equal(matrix.reasoning.model, 'strong');
  assert.match(matrix.reasoning.reason, /no model met/);
});

test('monthly cost model compares single-model strategies with the routed one', () => {
  const rows = aggregate(records);
  const matrix = buildRoutingMatrix(rows, taskTypes);
  const costs = monthlyCostModel(rows, taskTypes, matrix);
  const routed = costs.find((c) => c.strategy === 'routed (matrix)');
  const strong = costs.find((c) => c.strategy === 'all on strong');
  // routed = 1000 * 0.0001 + 100 * 0.01 = 1.1 ; all strong = 1000 * 0.002 + 100 * 0.01 = 3
  assert.ok(Math.abs(routed.monthlyUsd - 1.1) < 1e-9);
  assert.ok(Math.abs(strong.monthlyUsd - 3) < 1e-9);
  assert.equal(routed.meanPassRate, 1);
  assert.equal(costs.find((c) => c.strategy === 'all on broken').monthlyUsd, null);
});

test('report renders every section', () => {
  const rows = aggregate(records);
  const matrix = buildRoutingMatrix(rows, taskTypes);
  const md = renderReport({
    meta: { startedAt: '2026-12-02T10:00:00.000Z', gatewayUrl: 'http://x', models: ['cheap', 'strong'], repeats: 2, temperature: 0, taskCount: 4 },
    rows,
    matrix,
    costModel: monthlyCostModel(rows, taskTypes, matrix),
    taskTypes,
  });
  for (const heading of ['## Results by task type', '## Routing matrix', '## Monthly cost model']) {
    assert.ok(md.includes(heading), heading);
  }
  assert.match(md, /\| classification \| 1000 ms \| 1,000 \| cheap \|/);
});
