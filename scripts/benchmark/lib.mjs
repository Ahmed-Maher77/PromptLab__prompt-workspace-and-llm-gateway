// Pure functions for the provider benchmark: scoring, aggregation, routing and cost.
// No network or file access here, so everything is covered by lib.test.mjs.

/** Lower-case, trim, and drop surrounding punctuation and quotes. */
export function normalizeLabel(text) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/^[\s"'`*.:-]+|[\s"'`*.:-]+$/g, '');
}

/** Strip ```json fences if a model added them anyway, then parse. Returns undefined on failure. */
export function parseJsonLoose(text) {
  const cleaned = String(text ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return undefined;
    try {
      return JSON.parse(match[0]);
    } catch {
      return undefined;
    }
  }
}

function valuesEqual(expected, actual) {
  if (typeof expected === 'number') {
    const n = typeof actual === 'string' ? Number(actual.replace(/,/g, '')) : actual;
    return typeof n === 'number' && Math.abs(n - expected) < 1e-6;
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((v, i) => valuesEqual(v, actual[i]))
    );
  }
  return normalizeLabel(actual) === normalizeLabel(expected);
}

/** Last number in the text, preferring an "ANSWER: <n>" line. */
export function extractFinalNumber(text) {
  const s = String(text ?? '');
  const answer = s.match(/ANSWER:\s*\$?\s*(-?[\d,]*\.?\d+)/i);
  const raw = answer ? answer[1] : (s.match(/-?[\d,]*\.?\d+/g) ?? []).pop();
  if (raw === undefined) return undefined;
  const n = Number(raw.replace(/,/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

export function countWords(text) {
  return String(text ?? '').trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Score one model output against a task's check. Returns { score: 0..1, pass: boolean, reason }.
 * JSON checks give partial credit per field; everything else is pass/fail.
 */
export function scoreOutput(check, output) {
  switch (check.kind) {
    case 'exact': {
      const pass = normalizeLabel(output) === normalizeLabel(check.expected);
      return { score: pass ? 1 : 0, pass, reason: pass ? 'match' : `expected "${check.expected}"` };
    }
    case 'choice': {
      const letter = String(output ?? '').trim().match(/^\(?([A-Da-d])\b/);
      const pass = !!letter && letter[1].toUpperCase() === check.expected;
      return { score: pass ? 1 : 0, pass, reason: pass ? 'match' : `expected ${check.expected}` };
    }
    case 'json': {
      const parsed = parseJsonLoose(output);
      if (!parsed || typeof parsed !== 'object') {
        return { score: 0, pass: false, reason: 'invalid JSON' };
      }
      const keys = Object.keys(check.expected);
      const wrong = keys.filter((k) => !valuesEqual(check.expected[k], parsed[k]));
      const score = (keys.length - wrong.length) / keys.length;
      return { score, pass: wrong.length === 0, reason: wrong.length ? `wrong: ${wrong.join(', ')}` : 'match' };
    }
    case 'number': {
      const n = extractFinalNumber(output);
      const pass = n !== undefined && Math.abs(n - check.expected) <= (check.tolerance ?? 0);
      return { score: pass ? 1 : 0, pass, reason: pass ? 'match' : `got ${n}, expected ${check.expected}` };
    }
    case 'keywords': {
      const text = String(output ?? '').toLowerCase();
      const missingAll = (check.all ?? []).filter((k) => !text.includes(k.toLowerCase()));
      const anyOk = !check.any || check.any.some((k) => text.includes(k.toLowerCase()));
      const words = countWords(output);
      const lengthOk = !check.maxWords || words <= check.maxWords;
      const parts = [missingAll.length === 0, anyOk, lengthOk];
      const score = parts.filter(Boolean).length / parts.length;
      const reasons = [];
      if (missingAll.length) reasons.push(`missing: ${missingAll.join(', ')}`);
      if (!anyOk) reasons.push(`missing one of: ${check.any.join(', ')}`);
      if (!lengthOk) reasons.push(`${words} words > ${check.maxWords}`);
      return { score, pass: score === 1, reason: reasons.join('; ') || 'match' };
    }
    default:
      throw new Error(`Unknown check kind: ${check.kind}`);
  }
}

/** Nearest-rank percentile of a numeric array (p in 0..100). */
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Group raw run records by model and task type.
 * A record: { model, taskType, ok, score, pass, latencyMs, inputTokens, outputTokens, costUsd }
 * Failed calls (ok=false) count against pass rate but not against latency/cost.
 */
export function aggregate(records) {
  const groups = new Map();
  for (const r of records) {
    const key = `${r.model}\u0000${r.taskType}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const rows = [];
  for (const [key, rs] of groups) {
    const [model, taskType] = key.split('\u0000');
    const ok = rs.filter((r) => r.ok);
    const costs = ok.map((r) => r.costUsd).filter((c) => typeof c === 'number');
    rows.push({
      model,
      taskType,
      calls: rs.length,
      errors: rs.length - ok.length,
      passRate: rs.filter((r) => r.ok && r.pass).length / rs.length,
      meanScore: rs.reduce((a, r) => a + (r.ok ? r.score : 0), 0) / rs.length,
      p50LatencyMs: percentile(ok.map((r) => r.latencyMs), 50),
      p95LatencyMs: percentile(ok.map((r) => r.latencyMs), 95),
      avgInputTokens: mean(ok.map((r) => r.inputTokens ?? 0)),
      avgOutputTokens: mean(ok.map((r) => r.outputTokens ?? 0)),
      avgCostUsd: costs.length === ok.length && ok.length ? mean(costs) : null,
    });
  }
  return rows.sort((a, b) => a.taskType.localeCompare(b.taskType) || a.model.localeCompare(b.model));
}

/**
 * Pick a model per task type: the cheapest model that meets the quality threshold and the
 * type's p95 latency budget. If none qualifies, fall back to the highest mean score.
 * Models with unknown cost only win when no priced model qualifies.
 */
export function buildRoutingMatrix(rows, taskTypes, { minPassRate = 0.9 } = {}) {
  const matrix = {};
  for (const [taskType, cfg] of Object.entries(taskTypes)) {
    const candidates = rows.filter((r) => r.taskType === taskType && r.calls > r.errors);
    const qualified = candidates.filter(
      (r) => r.passRate >= minPassRate && r.p95LatencyMs !== null && r.p95LatencyMs <= cfg.latencyBudgetMs,
    );
    const byCost = (a, b) =>
      (a.avgCostUsd ?? Number.POSITIVE_INFINITY) - (b.avgCostUsd ?? Number.POSITIVE_INFINITY) ||
      b.meanScore - a.meanScore;
    let pick;
    let reason;
    if (qualified.length) {
      pick = [...qualified].sort(byCost)[0];
      reason = `cheapest with pass rate >= ${minPassRate * 100}% and p95 <= ${cfg.latencyBudgetMs} ms`;
    } else if (candidates.length) {
      pick = [...candidates].sort((a, b) => b.meanScore - a.meanScore || byCost(a, b))[0];
      reason = 'no model met the threshold and budget; highest quality chosen';
    }
    matrix[taskType] = pick
      ? { model: pick.model, passRate: pick.passRate, p95LatencyMs: pick.p95LatencyMs, avgCostUsd: pick.avgCostUsd, reason }
      : { model: null, reason: 'no successful runs' };
  }
  return matrix;
}

/**
 * Monthly cost per strategy: every single model used for everything, plus the routed matrix.
 * Returns [{ strategy, monthlyUsd | null, meanPassRate }]. null = some cost unknown.
 */
export function monthlyCostModel(rows, taskTypes, matrix) {
  const lookup = (model, taskType) => rows.find((r) => r.model === model && r.taskType === taskType);
  const evaluate = (chooseModel) => {
    let total = 0;
    let known = true;
    const passRates = [];
    for (const [taskType, cfg] of Object.entries(taskTypes)) {
      const row = lookup(chooseModel(taskType), taskType);
      if (!row || row.avgCostUsd === null) known = false;
      else total += row.avgCostUsd * cfg.monthlyVolume;
      passRates.push(row ? row.passRate : 0);
    }
    return { monthlyUsd: known ? total : null, meanPassRate: mean(passRates) };
  };
  const models = [...new Set(rows.map((r) => r.model))].sort();
  const strategies = models.map((m) => ({ strategy: `all on ${m}`, ...evaluate(() => m) }));
  strategies.push({ strategy: 'routed (matrix)', ...evaluate((t) => matrix[t]?.model) });
  return strategies;
}

const fmtPct = (x) => (x === null || x === undefined ? 'n/a' : `${Math.round(x * 100)}%`);
const fmtMs = (x) => (x === null || x === undefined ? 'n/a' : `${Math.round(x)}`);
const fmtUsd = (x, digits = 6) => (x === null || x === undefined ? 'n/a' : `$${x.toFixed(digits)}`);

/** Render the results as a Markdown report. */
export function renderReport({ meta, rows, matrix, costModel, taskTypes }) {
  const lines = [];
  lines.push(`# Provider benchmark results — ${meta.startedAt.slice(0, 10)}`, '');
  lines.push(
    `Gateway: \`${meta.gatewayUrl}\` · Models: ${meta.models.map((m) => `\`${m}\``).join(', ')} · ` +
      `Tasks: ${meta.taskCount} across ${Object.keys(taskTypes).length} types · Repeats: ${meta.repeats} · ` +
      `Temperature: ${meta.temperature}`,
    '',
  );
  lines.push('## Results by task type', '');
  lines.push('| Task type | Model | Pass rate | Mean score | p50 ms | p95 ms | Avg in/out tokens | Avg cost / call | Errors |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of rows) {
    lines.push(
      `| ${r.taskType} | ${r.model} | ${fmtPct(r.passRate)} | ${r.meanScore.toFixed(2)} | ${fmtMs(r.p50LatencyMs)} | ` +
        `${fmtMs(r.p95LatencyMs)} | ${r.avgInputTokens === null ? 'n/a' : Math.round(r.avgInputTokens)} / ` +
        `${r.avgOutputTokens === null ? 'n/a' : Math.round(r.avgOutputTokens)} | ${fmtUsd(r.avgCostUsd)} | ${r.errors}/${r.calls} |`,
    );
  }
  lines.push('', '## Routing matrix', '');
  lines.push('| Task type | Latency budget (p95) | Monthly volume | Routed to | Pass rate | p95 ms | Why |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const [t, cfg] of Object.entries(taskTypes)) {
    const m = matrix[t];
    lines.push(
      `| ${t} | ${cfg.latencyBudgetMs} ms | ${cfg.monthlyVolume.toLocaleString('en-US')} | ${m.model ?? 'none'} | ` +
        `${fmtPct(m.passRate)} | ${fmtMs(m.p95LatencyMs)} | ${m.reason} |`,
    );
  }
  lines.push('', '## Monthly cost model', '');
  lines.push('Monthly cost = Σ (average cost per call for the chosen model × monthly volume of that task type).', '');
  lines.push('| Strategy | Monthly cost (USD) | Mean pass rate |');
  lines.push('| --- | --- | --- |');
  for (const s of [...costModel].sort((a, b) => (a.monthlyUsd ?? Infinity) - (b.monthlyUsd ?? Infinity))) {
    lines.push(`| ${s.strategy} | ${s.monthlyUsd === null ? 'n/a' : `$${s.monthlyUsd.toFixed(2)}`} | ${fmtPct(s.meanPassRate)} |`);
  }
  lines.push('');
  return lines.join('\n');
}
