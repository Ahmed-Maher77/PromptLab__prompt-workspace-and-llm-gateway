Generated with a deterministic stub model — not real model quality

# Simulated Cost Savings Report (SIMULATED)

> **SIMULATED REPORT.** Computed programmatically from `docs/benchmark/results/SAMPLE-simulated.json`
> (invented models `sim-small`, `sim-medium`, `sim-large` on `scripts/benchmark/simulate.mjs`),
> plus deterministic local semantic-cache and prompt-compression measurements. No live provider was called.

## 1. Complexity / Task-Type Routing Savings

| Strategy | Monthly Cost (USD) | Mean Pass Rate |
| :--- | :--- | :--- |
| All on sim-large (unrouted baseline) | $851.18 | 100% |
| All on sim-medium | $35.66 | 90% |
| Complexity-routed matrix | $50.78 | 100% |

- **Routing savings vs all-large baseline:** **$800.40 / month (94.03%)** at identical 100% pass rate.

## 2. Semantic Cache Savings (Cosine Threshold 0.88)

- Workload size: 30 queries (10 unique + 20 repeats/paraphrases)
- Measured cache hits: 20 / 30 (**66.67%** hit rate)
- Post-cache routed monthly spend: **$16.93** (additional **$33.85** saved)

## 3. Prompt Compression Token Reduction

- Raw transcript tokens: 1458
- Compressed transcript tokens: 828
- Token reduction: **630 tokens (43.21%)**

## 4. Combined Monthly Cost Impact (SIMULATED)

- Baseline (all on `sim-large`): **$851.18**
- Routed + Semantic Cache: **$16.93**
- Total simulated monthly savings: **$834.25 (98.01%)**
